/**
 * @calcite/audit —— RunViewProjector（幂等只读投影，specs/03 §4.4 / 阶段 4）
 *
 * 输入：run.json + events.jsonl（截至 lastSeq）+ tools.jsonl + cost.json + slots 记录。
 * 输出：RunView（`derived: true` 恒真、带 `asOfSeq`），另附：
 *  - `claim`：模型/节点自述结论（仅文本，不含任何证据）；
 *  - `evidenceRefs`：仅由内核关联的证据引用（模型不得写入）。
 *
 * 幂等不变量：同一输入（同一 (runId, asOfSeq)）多次 project() 输出字节级一致；
 * 无任何写盘副作用，不猜 goal（source 仅 user_supplied | unknown）。
 */
import type {
  AssuranceLevel,
  ConditionCheck,
  CostMetrics,
  RunGoal,
  RunMetaFile,
  RunView,
  RunViewAcceptance,
  RunViewArtifact,
  RunViewCostSummary,
  RunViewDecision,
  RunViewInput,
  RunViewNode,
  RunStatus,
  RuntimeNodeStatus,
  SlotEntryRecord,
  StructuredErrorInfo,
} from "@calcite/contract";
import { canonicalJson, classifyRunKind, classifyRuntimeError, redactErrorSecrets } from "@calcite/contract";
import type { ToolTraceLine } from "./tool-trace.ts";

/** events.jsonl 的事件最小集合。 */
export interface RunViewEvent {
  seq: number;
  type: string;
  nodeUid?: string;
  nodeId?: string;
  timestamp?: number;
  data?: Record<string, unknown>;
}

export interface RunViewProjectionInput {
  /** run.json（运行身份，非派生）。 */
  run: RunMetaFile;
  /** 截至 lastSeq 的事件流。 */
  events: RunViewEvent[];
  /** tools.jsonl 全量留痕。 */
  traces: ToolTraceLine[];
  /** 各节点槽位留档记录。 */
  slots: SlotEntryRecord[];
  /** cost.json（可选；缺省则由 slots 派生）。 */
  cost?: RunViewCostSummary;
  /** inspector 声明的验收清单（对 runSnapshot 逐字冻结；仅内核可提供）。 */
  declaredAcceptance?: string[];
  /** 多 judge：每个 judge 节点各自的逐字验收清单（P1-32）。 */
  acceptanceByNode?: Record<string, string[]>;
  /** W20-8：本次运行期望产出的 sink 节点 uid 列表（用于计算 sinkArtifacts / missingSink）。 */
  sinkNodeUids?: string[];
  /** 节点 UID → 可读标签映射（可选，用于组装结构化诊断 lastDiagnostic.source.nodeLabel）。 */
  nodeLabels?: Record<string, string>;
  /** 显式 lastSeq；缺省取 events 的最大 seq。 */
  lastSeq?: number;
  /** W2-5：时间旅行游标；传入时按该 seq 重构任意历史时刻投影（只读、零写盘）。 */
  asOfSeq?: number;
}

export interface RunViewClaimItem {
  nodeUid: string;
  entry: number;
  text: string;
}

/** RunView 的只读投影扩展：claim 与 evidenceRefs 严格分离。 */
export interface RunViewProjection extends RunView {
  claim: RunViewClaimItem[];
  /** evidence_refs：内核关联 ID（toolTraceId / artifact），模型不得写入。 */
  evidenceRefs: string[];
  /** P1-32：多 judge 场景下每个 judge 的独立逐字验收清单（扁平总览仍保留在 acceptance）。 */
  acceptanceByNode: Record<string, RunViewAcceptance>;
  /** P1-32：与本次运行关联的 tools.jsonl 证据摘要（按 seq 升序）。 */
  toolTraces: ToolTraceLine[];
  /** W2-5：asOfSeq 投影下由 blackboard_written 事件重建的黑板快照。 */
  blackboardAtSeq?: Record<string, { value: unknown; version: number; updatedBy?: string }>;
}

const ASSURANCE_RANK: Record<AssuranceLevel, number> = {
  recorded: 0,
  correlated: 1,
  attested: 2,
};

function maxAssurance(levels: AssuranceLevel[]): AssuranceLevel {
  let best: AssuranceLevel = "recorded";
  for (const level of levels) {
    if (ASSURANCE_RANK[level] > ASSURANCE_RANK[best]) best = level;
  }
  return best;
}

/** 留档 status → 运行时状态（rejected/bypassed 视为本轮已结束）。 */
function toRuntimeStatus(status: SlotEntryRecord["status"]): RuntimeNodeStatus {
  switch (status) {
    case "completed":
      return "complete";
    case "failed":
      return "failed";
    case "rejected":
      return "complete";
    case "bypassed":
      return "complete";
    case "waiting":
      return "waiting";
    default:
      return "idle";
  }
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const BARE_FINAL_REASON_RE =
  /^(node_failed|blocked_no_ready|chamber_failed(?::\s*node_failed)?|subgraph_failed(?::\s*node_failed)?|unknown)$/i;

interface ProjectedLastError {
  lastError?: string;
  nodeUid?: string;
  nodeLabel?: string;
}

function extractEventError(data: Record<string, unknown> | undefined): string | undefined {
  if (!data) return undefined;
  for (const key of ["error", "reason", "message"] as const) {
    const val = data[key];
    if (typeof val === "string" && val.trim().length > 0) return redactErrorSecrets(val.trim());
  }
  return undefined;
}

export class RunViewProjector {
  project(input: RunViewProjectionInput): RunViewProjection {
    const run = input.run;
    const events = [...input.events].sort((a, b) => a.seq - b.seq);
    const slots = [...input.slots].sort(
      (a, b) => a.entry - b.entry || compareStrings(a.nodeUid, b.nodeUid),
    );

    const maxEventSeq = events.length > 0 ? events[events.length - 1]!.seq : 0;
    const asOfSeq =
      input.asOfSeq ??
      Math.max(input.lastSeq ?? 0, maxEventSeq);
    const isTimeTravel = input.asOfSeq !== undefined;
    const visibleEvents = isTimeTravel ? events.filter((e) => e.seq <= (input.asOfSeq ?? 0)) : events;

    let visibleSlots = slots;
    let status: RunStatus = run.status;
    let statusOverride: Map<string, RuntimeNodeStatus> | undefined;
    let blackboardAtSeq: RunViewProjection["blackboardAtSeq"];
    if (isTimeTravel) {
      const sm = this.reconstructAtSeq(visibleEvents, slots);
      visibleSlots = sm.slots;
      status = sm.runStatus;
      statusOverride = sm.nodeStatus;
      blackboardAtSeq = sm.blackboardAtSeq;
    }

    // goal 不猜：source 原样透传（user_supplied / graph_source / context_file / environment / unknown）。
    const source: RunGoal["source"] = run.goal?.source ?? "unknown";
    const goal: RunGoal = {
      text: run.goal?.text ?? "",
      source,
    };

    const inputs = this.projectInputs(visibleSlots);
    const nodes = this.projectNodes(visibleSlots, visibleEvents, statusOverride, status);
    const decisions = this.projectDecisions(visibleSlots);
    const artifacts = this.projectArtifacts(visibleSlots);
    const acceptance = this.projectAcceptance(
      input.declaredAcceptance,
      decisions,
      input.sinkNodeUids,
      visibleSlots,
      artifacts,
    );
    const acceptanceByNode = this.projectAcceptanceByNode(
      input.declaredAcceptance,
      input.acceptanceByNode,
      decisions,
    );
    const cutoffTs = visibleEvents.length > 0 ? (visibleEvents[visibleEvents.length - 1]!.timestamp ?? 0) : 0;
    const toolTraces = this.projectToolTraces(visibleSlots, input.traces, run.runId, isTimeTravel, cutoffTs);
    // 时间旅行必须从截断槽位实时聚合；非时间旅行保持原行为（优先 cost.json）。
    const costSummary = !isTimeTravel && input.cost ? input.cost : this.deriveCost(visibleSlots);
    const claim = this.projectClaim(visibleSlots);
    const evidenceRefs = this.projectEvidenceRefs(visibleSlots, input.traces);

    // W21-R4 P2-1：只取最后一次 run_started/run_resumed 之后的 run_ended，避免重启续跑后泄漏旧 daemon_restart。
    let lastStartIdx = -1;
    for (let i = visibleEvents.length - 1; i >= 0; i--) {
      const t = visibleEvents[i]!.type;
      if (t === "run_resumed" || t === "run_started") {
        lastStartIdx = i;
        break;
      }
    }
    const tailEvents = visibleEvents.slice(lastStartIdx + 1);
    const endEvent = [...tailEvents]
      .reverse()
      .find((e) => e.type === "run_ended");
    const isTerminalStatus =
      status === "completed" ||
      status === "failed" ||
      status === "blocked" ||
      status === "cancelled" ||
      status === "interrupted";
    const finalReason = isTimeTravel
      ? (endEvent?.data?.finalReason as RunMetaFile["finalReason"] | undefined)
      : (run.finalReason ??
          (isTerminalStatus
            ? (endEvent?.data?.finalReason as RunMetaFile["finalReason"] | undefined)
            : undefined));

    const lastErrorInfo = this.projectLastError(
      nodes,
      visibleSlots,
      visibleEvents,
      tailEvents,
      status,
      finalReason,
      input.nodeLabels,
    );
    const lastError = lastErrorInfo.lastError;
    const lastDiagnostic: StructuredErrorInfo | undefined =
      status === "failed" || status === "blocked"
        ? classifyRuntimeError(lastError ?? finalReason, {
            graphId: run.graphId,
            ...(lastErrorInfo.nodeUid !== undefined ? { nodeUid: lastErrorInfo.nodeUid } : {}),
            ...(lastErrorInfo.nodeLabel !== undefined ? { nodeLabel: lastErrorInfo.nodeLabel } : {}),
          })
        : undefined;

    const activeServices = nodes.filter((n) => n.status === "sustained").map((n) => n.nodeUid);
    const view: RunViewProjection = {
      derived: true,
      runId: run.runId,
      asOfSeq,
      graphId: run.graphId,
      branchId: run.branchId,
      goal,
      status,
      ...(finalReason !== undefined ? { finalReason } : {}),
      ...(lastError !== undefined ? { lastError } : {}),
      ...(lastDiagnostic !== undefined ? { lastDiagnostic } : {}),
      inputs,
      nodes,
      decisions,
      acceptance,
      assurance: nodes.length > 0 ? maxAssurance(nodes.map((n) => n.assurance)) : "recorded",
      costSummary,
      artifacts,
      ...(activeServices.length > 0 ? { activeServices } : {}),
      claim,
      evidenceRefs,
      acceptanceByNode,
      toolTraces,
      runKind: classifyRunKind(run),
      ...(run.rootGraphId !== undefined ? { rootGraphId: run.rootGraphId } : {}),
      ...(run.chamberPath !== undefined ? { chamberPath: run.chamberPath } : {}),
      ...(run.chamberTest !== undefined ? { chamberTest: run.chamberTest } : {}),
      ...(run.parentRun !== undefined ? { parentRun: run.parentRun } : {}),
      ...(run.target !== undefined ? { target: run.target } : {}),
      ...(blackboardAtSeq !== undefined ? { blackboardAtSeq } : {}),
    };
    // P1-44：用 canonicalJson 规范化键序（并忽略 undefined），保证真字节级幂等；
    // 投影内不读取 Date.now()/随机数，时间信息只来自输入事件与留档。
    return JSON.parse(canonicalJson(view)) as RunViewProjection;
  }

  /**
   * W2-5：按 seq <= asOfSeq 的事件重构历史时刻状态。
   * 输出现有 24 类事件状态机（未知事件忽略），并过滤出截至该时刻已完成的槽位。
   */
  private reconstructAtSeq(
    events: RunViewEvent[],
    allSlots: SlotEntryRecord[],
  ): {
    slots: SlotEntryRecord[];
    nodeStatus: Map<string, RuntimeNodeStatus>;
    runStatus: RunStatus;
    blackboardAtSeq: Record<string, { value: unknown; version: number; updatedBy?: string }>;
  } {
    const nodeStatus = new Map<string, RuntimeNodeStatus>();
    const completed = new Set<string>();
    const blackboardAtSeq: Record<string, { value: unknown; version: number; updatedBy?: string }> = {};
    let runStatus: RunStatus = "running";

    for (const ev of events) {
      const uid = ev.nodeUid ?? ev.nodeId;
      const data = ev.data ?? {};
      const entry = typeof data.entry === "number" ? data.entry : undefined;
      const markDone = () => {
        if (uid === undefined) return;
        nodeStatus.set(uid, "complete");
        if (entry !== undefined) completed.add(`${uid}#${entry}`);
      };
      switch (ev.type) {
        case "run_started":
          runStatus = "running";
          break;
        case "node_started":
          if (uid !== undefined) nodeStatus.set(uid, "running");
          break;
        case "node_completed":
        case "node_rejected":
        case "node_bypassed":
        case "node_cache_hit":
        case "node_pinned_hit":
          markDone();
          break;
        case "node_sustained":
          if (uid !== undefined) {
            nodeStatus.set(uid, "sustained");
            if (entry !== undefined) completed.add(`${uid}#${entry}`);
          }
          break;
        case "node_service_stopped":
          if (uid !== undefined && nodeStatus.get(uid) === "sustained") {
            nodeStatus.set(uid, "complete");
          }
          break;
        case "run_sustained_idle":
          runStatus = "running";
          break;
        case "node_failed":
          if (uid !== undefined) nodeStatus.set(uid, "failed");
          if (uid !== undefined && entry !== undefined) completed.add(`${uid}#${entry}`);
          break;
        case "node_pruned":
          if (uid !== undefined) nodeStatus.set(uid, "pruned");
          break;
        case "node_skipped":
          if (uid !== undefined) nodeStatus.set(uid, "skipped");
          break;
        case "gate_waiting":
          if (uid !== undefined) nodeStatus.set(uid, "waiting");
          runStatus = "waiting";
          break;
        case "gate_answered":
          if (uid !== undefined) nodeStatus.set(uid, "running");
          break;
        case "budget_exceeded":
          runStatus = "waiting";
          break;
        case "run_pausing":
        case "run_paused":
          runStatus = "paused";
          break;
        case "run_resumed":
          runStatus = "running";
          break;
        case "run_cancelled":
          runStatus = "cancelled";
          break;
        case "run_ended":
          runStatus = (data.status as RunStatus) ?? runStatus;
          break;
        case "reject_reset":
        case "return_loop_triggered": {
          const resetData = ev.data as { chain?: string[]; targets?: string[]; resetChain?: string[]; resetMode?: string } | undefined;
          const targets = resetData?.chain ?? resetData?.resetChain ?? resetData?.targets;
          if (Array.isArray(targets)) {
            for (const t of targets) {
              if (typeof t !== "string") continue;
              if (ev.type === "return_loop_triggered" && resetData?.resetMode !== "cold" && nodeStatus.get(t) === "sustained") {
                continue;
              }
              nodeStatus.set(t, "idle");
            }
          }
          if ((ev.type === "reject_reset" || ev.type === "return_loop_triggered") && uid !== undefined) {
            nodeStatus.set(uid, "idle");
          }
          break;
        }
        case "blackboard_written": {
          const key = data.key;
          if (typeof key === "string" && typeof data.version === "number") {
            blackboardAtSeq[key] = { value: data.value, version: data.version, updatedBy: uid };
          }
          break;
        }
        default:
          break;
      }
    }

    const cutoffTs = events.length > 0 ? events[events.length - 1]!.timestamp ?? 0 : 0;
    const slots = allSlots.filter(
      (rec) =>
        completed.has(`${rec.nodeUid}#${rec.entry}`) || rec.timestamp <= cutoffTs,
    );
    return { slots, nodeStatus, runStatus, blackboardAtSeq };
  }

  /** P1-32：多 judge 的独立逐字验收清单。 */
  private projectAcceptanceByNode(
    declared: string[] | undefined,
    declaredByNode: Record<string, string[]> | undefined,
    decisions: RunViewDecision[],
  ): Record<string, RunViewAcceptance> {
    const checkedByNode = new Map<string, ConditionCheck[]>();
    for (const d of decisions) {
      if (d.conditions === undefined || d.conditions.length === 0) continue;
      const list = checkedByNode.get(d.nodeUid);
      if (list) list.push(...d.conditions);
      else checkedByNode.set(d.nodeUid, [...d.conditions]);
    }
    const nodeUids = new Set<string>([
      ...Object.keys(declaredByNode ?? {}),
      ...checkedByNode.keys(),
    ]);
    const out: Record<string, RunViewAcceptance> = {};
    for (const nodeUid of [...nodeUids].sort(compareStrings)) {
      const nodeDeclared = declaredByNode?.[nodeUid] ?? declared ?? [];
      const checked = checkedByNode.get(nodeUid) ?? [];
      out[nodeUid] = {
        declared: nodeDeclared,
        checked,
        unverifiable: checked.filter((c) => c.met === "unverifiable").map((c) => c.criterion),
      };
    }
    return out;
  }

  /** P1-32 + 子室/子图聚合：收集被槽位引用的本运行 tools.jsonl 证据，以及来自子室/子图运行的工具留痕（按时间与 seq 升序）。 */
  private projectToolTraces(
    slots: SlotEntryRecord[],
    traces: ToolTraceLine[],
    runId: string,
    isTimeTravel: boolean,
    cutoffTs: number,
  ): ToolTraceLine[] {
    const referenced = new Set<string>();
    const visibleNodeUids = new Set<string>();
    for (const rec of slots) {
      visibleNodeUids.add(rec.nodeUid);
      for (const id of rec.toolTraceIds) referenced.add(id);
    }
    return traces
      .filter((t) => {
        if (referenced.has(t.id)) return true;
        const isChildTrace = t.subRunId !== undefined || t.runId !== runId;
        if (!isChildTrace) return false;
        if (!isTimeTravel) return true;
        if (t.parentNodeUid !== undefined && visibleNodeUids.has(t.parentNodeUid)) return true;
        const ts = t.startedAt ?? t.endedAt;
        return ts !== undefined && ts <= cutoffTs;
      })
      .sort((a, b) => {
        const ta = a.startedAt ?? a.endedAt ?? 0;
        const tb = b.startedAt ?? b.endedAt ?? 0;
        if (ta !== tb) return ta - tb;
        return a.seq - b.seq || compareStrings(a.id, b.id);
      })
      .map((t) =>
        typeof t.error === "string" ? { ...t, error: redactErrorSecrets(t.error) } : t,
      );
  }

  /** inputs：取聚合后的首 + 末，内容全量（不截断）。 */
  private projectInputs(slots: SlotEntryRecord[]): RunViewInput[] {
    const candidates: RunViewInput[] = [];
    for (const rec of slots) {
      for (const payload of Object.values(rec.inputsByEdge)) {
        candidates.push({ nodeUid: rec.nodeUid, entry: rec.entry, content: payload.content });
      }
    }
    candidates.sort(
      (a, b) =>
        a.entry - b.entry ||
        compareStrings(a.nodeUid, b.nodeUid) ||
        compareStrings(a.content, b.content),
    );
    const deduped: RunViewInput[] = [];
    const seen = new Set<string>();
    for (const item of candidates) {
      const key = `${item.nodeUid}\u0000${item.entry}\u0000${item.content}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(item);
    }
    if (deduped.length <= 2) return deduped;
    return [deduped[0]!, deduped[deduped.length - 1]!];
  }

  private projectNodes(
    slots: SlotEntryRecord[],
    events: RunViewEvent[],
    statusOverride?: Map<string, RuntimeNodeStatus>,
    runStatus?: RunStatus,
  ): RunViewNode[] {
    const byNode = new Map<string, SlotEntryRecord[]>();
    for (const rec of slots) {
      const list = byNode.get(rec.nodeUid);
      if (list) list.push(rec);
      else byNode.set(rec.nodeUid, [rec]);
    }
    const eventStatusByNode = new Map<string, RuntimeNodeStatus>();
    const failedErrorByNode = new Map<string, string>();
    const failedEventNodes = new Set<string>();
    const sustainedEventNodes = new Set<string>();
    const stoppedServiceNodes = new Set<string>();
    const serviceMetaByNode = new Map<string, Record<string, unknown>>();
    for (const ev of events) {
      const uid = ev.nodeUid ?? ev.nodeId;
      if (!uid) continue;
      if (ev.type === "node_started") {
        eventStatusByNode.set(uid, "running");
        failedEventNodes.delete(uid);
        failedErrorByNode.delete(uid);
        sustainedEventNodes.delete(uid);
        stoppedServiceNodes.delete(uid);
      } else if (ev.type === "gate_waiting") {
        eventStatusByNode.set(uid, "waiting");
      } else if (ev.type === "gate_answered") {
        eventStatusByNode.set(uid, "running");
      } else if (ev.type === "node_failed") {
        eventStatusByNode.set(uid, "failed");
        failedEventNodes.add(uid);
        sustainedEventNodes.delete(uid);
        const msg = extractEventError(ev.data);
        if (msg !== undefined) failedErrorByNode.set(uid, msg);
      } else if (ev.type === "node_sustained") {
        eventStatusByNode.set(uid, "sustained");
        sustainedEventNodes.add(uid);
        stoppedServiceNodes.delete(uid);
        failedEventNodes.delete(uid);
        failedErrorByNode.delete(uid);
        const meta = ev.data?.meta ?? ev.data?.signalMeta;
        if (meta && typeof meta === "object" && !Array.isArray(meta)) {
          serviceMetaByNode.set(uid, meta as Record<string, unknown>);
        }
      } else if (ev.type === "node_service_stopped") {
        if (sustainedEventNodes.has(uid) || eventStatusByNode.get(uid) === "sustained") {
          eventStatusByNode.set(uid, "complete");
        }
        sustainedEventNodes.delete(uid);
        stoppedServiceNodes.add(uid);
      } else if (ev.type === "node_signal") {
        const meta = ev.data?.meta;
        if (meta && typeof meta === "object" && !Array.isArray(meta)) {
          serviceMetaByNode.set(uid, { ...(serviceMetaByNode.get(uid) ?? {}), ...(meta as Record<string, unknown>) });
        }
        if (ev.data?.kind === "exited") {
          if (sustainedEventNodes.has(uid) || eventStatusByNode.get(uid) === "sustained") {
            eventStatusByNode.set(uid, "complete");
          }
          sustainedEventNodes.delete(uid);
        }
      } else if (
        ev.type === "node_completed" ||
        ev.type === "node_rejected" ||
        ev.type === "node_bypassed" ||
        ev.type === "node_cache_hit" ||
        ev.type === "node_pinned_hit" ||
        ev.type === "node_error_routed"
      ) {
        eventStatusByNode.set(uid, "complete");
        failedEventNodes.delete(uid);
        failedErrorByNode.delete(uid);
        sustainedEventNodes.delete(uid);
      } else if (ev.type === "node_skipped") {
        eventStatusByNode.set(uid, "skipped");
      } else if (ev.type === "node_pruned") {
        // 局部运行（run_single_node / dirty_only 等）按计划排除的非目标节点不进入本轮 runView.nodes（防跨 run 串档契约）。
        if (ev.data?.reason !== "not_in_partial_plan") {
          eventStatusByNode.set(uid, "pruned");
        }
      } else if (ev.type === "reject_reset" || ev.type === "return_loop_triggered") {
        const resetData = ev.data as { chain?: string[]; targets?: string[]; resetChain?: string[]; resetMode?: string } | undefined;
        const targets = resetData?.chain ?? resetData?.resetChain ?? resetData?.targets;
        if (Array.isArray(targets)) {
          for (const t of targets) {
            if (typeof t === "string") {
              failedEventNodes.delete(t);
              failedErrorByNode.delete(t);
              if (ev.type === "reject_reset" || resetData?.resetMode === "cold" || !sustainedEventNodes.has(t)) {
                sustainedEventNodes.delete(t);
                eventStatusByNode.set(t, "idle");
              }
            }
          }
        }
        if (ev.type === "reject_reset") {
          failedEventNodes.delete(uid);
          failedErrorByNode.delete(uid);
        }
        eventStatusByNode.set(uid, "idle");
      }
    }
    // 事件里出现但尚无留档的节点（例如正在 running、waiting、skipped、sustained 或未写槽位即失败的节点）也要展示。
    for (const uid of statusOverride?.keys() ?? []) {
      if (!byNode.has(uid)) byNode.set(uid, []);
    }
    for (const uid of eventStatusByNode.keys()) {
      if (!byNode.has(uid)) byNode.set(uid, []);
    }
    for (const uid of failedEventNodes) {
      if (!byNode.has(uid)) byNode.set(uid, []);
    }
    for (const uid of sustainedEventNodes) {
      if (!byNode.has(uid)) byNode.set(uid, []);
    }
    for (const uid of stoppedServiceNodes) {
      if (!byNode.has(uid)) byNode.set(uid, []);
    }
    const isTerminalRun =
      runStatus === "completed" ||
      runStatus === "failed" ||
      runStatus === "blocked" ||
      runStatus === "cancelled" ||
      runStatus === "interrupted";
    const nodes: RunViewNode[] = [];
    for (const [nodeUid, recs] of byNode) {
      const sorted = [...recs].sort((a, b) => a.entry - b.entry);
      const latest = sorted[sorted.length - 1];
      const costUsd = sorted.reduce((sum, r) => sum + (r.cost?.estimatedUsd ?? 0), 0);
      const lastVerdict: "PASS" | "REJECT" | undefined =
        latest?.output.verdict ?? (latest?.status === "rejected" ? "REJECT" : undefined);
      const lastRoutes =
        Array.isArray(latest?.output.routes) && latest!.output.routes.length > 0
          ? latest!.output.routes
          : latest?.output.route
            ? [latest.output.route]
            : undefined;
      const lastRouteScores =
        latest?.output.routeScores && Object.keys(latest.output.routeScores).length > 0
          ? latest.output.routeScores
          : undefined;
      const lastDecisionConfidence =
        typeof latest?.output.decisionConfidence === "number"
          ? latest.output.decisionConfidence
          : undefined;
      const lastAttentionScores =
        latest?.output.attentionScores && Object.keys(latest.output.attentionScores).length > 0
          ? latest.output.attentionScores
          : undefined;
      const slotError =
        typeof latest?.output.error === "string" && latest.output.error.trim().length > 0
          ? redactErrorSecrets(latest.output.error.trim())
          : undefined;
      const evStatus = eventStatusByNode.get(nodeUid);
      const effectiveEvStatus =
        evStatus === "running" && isTerminalRun
          ? undefined
          : evStatus === "waiting" && (runStatus === "cancelled" || runStatus === "completed")
            ? undefined
            : evStatus;
      const nodeStatus: RuntimeNodeStatus =
        statusOverride?.get(nodeUid) ??
        effectiveEvStatus ??
        (sustainedEventNodes.has(nodeUid)
          ? "sustained"
          : latest
            ? toRuntimeStatus(latest.status)
            : stoppedServiceNodes.has(nodeUid)
              ? "complete"
              : failedEventNodes.has(nodeUid)
                ? "failed"
                : "idle");
      const error = nodeStatus === "running" ? undefined : (slotError ?? failedErrorByNode.get(nodeUid));
      const serviceMeta = serviceMetaByNode.get(nodeUid);
      nodes.push({
        nodeUid,
        status: nodeStatus,
        ...(lastVerdict !== undefined ? { lastVerdict } : {}),
        ...(lastRoutes !== undefined ? { lastRoutes } : {}),
        ...(lastRouteScores !== undefined ? { lastRouteScores } : {}),
        ...(lastDecisionConfidence !== undefined ? { lastDecisionConfidence } : {}),
        ...(lastAttentionScores !== undefined ? { lastAttentionScores } : {}),
        latestEntry: latest?.entry,
        assurance: sorted.length > 0 ? maxAssurance(sorted.map((r) => r.assurance)) : "recorded",
        costUsd,
        ...(error !== undefined ? { error } : {}),
        ...(serviceMeta !== undefined ? { serviceMeta } : {}),
      });
    }
    return nodes.sort((a, b) => compareStrings(a.nodeUid, b.nodeUid));
  }

  private projectLastError(
    nodes: RunViewNode[],
    slots: SlotEntryRecord[],
    events: RunViewEvent[],
    tailEvents: RunViewEvent[],
    status: RunStatus,
    finalReason: RunMetaFile["finalReason"] | undefined,
    nodeLabels?: Record<string, string>,
  ): ProjectedLastError {
    const labelOf = (uid: string | undefined): string | undefined =>
      uid !== undefined ? nodeLabels?.[uid] : undefined;

    const failedNodesByUid = new Map<string, RunViewNode>();
    for (const node of nodes) {
      if (node.status === "failed" && node.error) {
        failedNodesByUid.set(node.nodeUid, node);
      }
    }
    if (failedNodesByUid.size > 0) {
      // 优先按事件流最新 node_failed 定位最近失败节点。
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i]!;
        if (ev.type !== "node_failed") continue;
        const uid = ev.nodeUid ?? ev.nodeId;
        if (uid && failedNodesByUid.has(uid)) {
          const nodeLabel = labelOf(uid);
          return {
            lastError: failedNodesByUid.get(uid)!.error,
            nodeUid: uid,
            ...(nodeLabel !== undefined ? { nodeLabel } : {}),
          };
        }
      }
      // 其次按槽位时间戳/entry 倒序定位最新失败槽位。
      const latestFailedSlot = [...slots]
        .filter((s) => failedNodesByUid.has(s.nodeUid) && s.status === "failed")
        .sort((a, b) => b.timestamp - a.timestamp || b.entry - a.entry || compareStrings(b.nodeUid, a.nodeUid))[0];
      if (latestFailedSlot) {
        const uid = latestFailedSlot.nodeUid;
        const nodeLabel = labelOf(uid);
        return {
          lastError: failedNodesByUid.get(uid)!.error,
          nodeUid: uid,
          ...(nodeLabel !== undefined ? { nodeLabel } : {}),
        };
      }
      // 兜底：取首个含 error 的失败节点（已按 nodeUid 排序，保证确定性）。
      const first = [...failedNodesByUid.values()][0];
      if (first) {
        const nodeLabel = labelOf(first.nodeUid);
        return {
          lastError: first.error,
          nodeUid: first.nodeUid,
          ...(nodeLabel !== undefined ? { nodeLabel } : {}),
        };
      }
    }

    if (status === "failed" || status === "blocked") {
      const scanEvents = (
        list: RunViewEvent[],
        skipBare: boolean,
      ): ProjectedLastError | undefined => {
        for (let i = list.length - 1; i >= 0; i--) {
          const ev = list[i]!;
          if (ev.type !== "run_ended" && ev.type !== "run_failed" && ev.type !== "node_failed") {
            continue;
          }
          const msg = extractEventError(ev.data);
          if (msg === undefined) continue;
          if (skipBare && BARE_FINAL_REASON_RE.test(msg)) continue;
          const uid =
            ev.nodeUid ??
            ev.nodeId ??
            (typeof ev.data?.nodeUid === "string" && ev.data.nodeUid.trim().length > 0
              ? ev.data.nodeUid.trim()
              : undefined);
          const nodeLabel = labelOf(uid);
          return {
            lastError: msg,
            ...(uid !== undefined ? { nodeUid: uid } : {}),
            ...(nodeLabel !== undefined ? { nodeLabel } : {}),
          };
        }
        return undefined;
      };

      // 先从 tailEvents / events 提取真实 error/reason/message，绝不让 bare finalReason: "node_failed" 盖掉真正原因。
      const fromEvents =
        scanEvents(tailEvents, true) ??
        scanEvents(events, true) ??
        scanEvents(tailEvents, false) ??
        scanEvents(events, false);
      if (fromEvents) return fromEvents;

      const fallbackNodeUid = nodes.find((n) => n.status === "failed")?.nodeUid;
      const fallbackNodeLabel = labelOf(fallbackNodeUid);

      for (let i = tailEvents.length - 1; i >= 0; i--) {
        const ev = tailEvents[i]!;
        if (ev.type !== "run_ended" && ev.type !== "run_failed") continue;
        if (typeof ev.data?.finalReason === "string" && ev.data.finalReason.trim().length > 0) {
          const rawReason = ev.data.finalReason.trim();
          const detail = typeof ev.data?.detail === "string" ? ev.data.detail.trim() : "";
          const focusUid =
            typeof (ev.data?.focusBlock as { focusNodeUid?: unknown } | undefined)?.focusNodeUid === "string"
              ? (ev.data.focusBlock as { focusNodeUid: string }).focusNodeUid
              : fallbackNodeUid;
          const focusLabel = labelOf(focusUid);
          return {
            lastError: redactErrorSecrets(detail ? `${rawReason}: ${detail}` : rawReason),
            ...(focusUid !== undefined ? { nodeUid: focusUid } : {}),
            ...(focusLabel !== undefined ? { nodeLabel: focusLabel } : {}),
          };
        }
      }
      if (typeof finalReason === "string" && finalReason.trim().length > 0) {
        return {
          lastError: redactErrorSecrets(finalReason.trim()),
          ...(fallbackNodeUid !== undefined ? { nodeUid: fallbackNodeUid } : {}),
          ...(fallbackNodeLabel !== undefined ? { nodeLabel: fallbackNodeLabel } : {}),
        };
      }
      if (fallbackNodeUid !== undefined) {
        return {
          nodeUid: fallbackNodeUid,
          ...(fallbackNodeLabel !== undefined ? { nodeLabel: fallbackNodeLabel } : {}),
        };
      }
    }
    return {};
  }

  private projectDecisions(slots: SlotEntryRecord[]): RunViewDecision[] {
    const decisions: RunViewDecision[] = [];
    for (const rec of slots) {
      const out = rec.output;
      if (
        out.verdict === undefined &&
        out.route === undefined &&
        (out.conditions === undefined || out.conditions.length === 0)
      ) {
        continue;
      }
      const decision: RunViewDecision = { nodeUid: rec.nodeUid, entry: rec.entry };
      if (out.verdict !== undefined) decision.verdict = out.verdict;
      if (out.route !== undefined) decision.route = out.route;
      if (out.reason !== undefined) decision.reason = out.reason;
      if (out.conditions !== undefined) decision.conditions = out.conditions;
      decisions.push(decision);
    }
    return decisions.sort(
      (a, b) => compareStrings(a.nodeUid, b.nodeUid) || a.entry - b.entry,
    );
  }

  private projectAcceptance(
    declared: string[] | undefined,
    decisions: RunViewDecision[],
    sinkNodeUids?: string[],
    slots?: SlotEntryRecord[],
    artifacts?: RunViewArtifact[],
  ): RunViewAcceptance {
    const checked: ConditionCheck[] = decisions.flatMap((d) => d.conditions ?? []);
    const base: RunViewAcceptance = {
      declared: declared ?? [],
      checked,
      unverifiable: checked.filter((c) => c.met === "unverifiable").map((c) => c.criterion),
    };
    if (sinkNodeUids && sinkNodeUids.length > 0) {
      const sinkSet = new Set(sinkNodeUids);
      const completedSinkSet = new Set<string>();
      for (const rec of slots ?? []) {
        if (sinkSet.has(rec.nodeUid) && rec.status === "completed") {
          completedSinkSet.add(rec.nodeUid);
        }
      }
      base.sinkArtifacts = (artifacts ?? [])
        .filter((a) => sinkSet.has(a.producerNodeUid))
        .map((a) => a.path);
      base.missingSink = [...sinkSet]
        .filter((uid) => !completedSinkSet.has(uid))
        .sort(compareStrings);
    }
    return base;
  }

  private deriveCost(slots: SlotEntryRecord[]): RunViewCostSummary {
    const byNode: Record<string, CostMetrics> = {};
    for (const rec of slots) {
      if (!rec.cost) continue;
      const prev = byNode[rec.nodeUid];
      byNode[rec.nodeUid] = prev ? mergeCost(prev, rec.cost) : { ...rec.cost };
    }
    let totalUsd = 0;
    let totalTokens = 0;
    for (const cost of Object.values(byNode)) {
      totalUsd += cost.estimatedUsd;
      totalTokens += cost.inputTokens + cost.outputTokens + cost.cacheReadTokens;
    }
    return { totalUsd, totalTokens, byNode };
  }

  private projectArtifacts(slots: SlotEntryRecord[]): RunViewArtifact[] {
    const byKey = new Map<string, RunViewArtifact>();
    for (const rec of slots) {
      for (const artifact of rec.artifactRefs) {
        byKey.set(`${artifact.path}#${artifact.version}`, {
          path: artifact.path,
          version: artifact.version,
          producerNodeUid: artifact.producerNodeUid,
        });
      }
    }
    return [...byKey.values()].sort(
      (a, b) => compareStrings(a.path, b.path) || a.version - b.version,
    );
  }

  /** claim：仅模型自述文本（输出内容），不含证据。 */
  private projectClaim(slots: SlotEntryRecord[]): RunViewClaimItem[] {
    const claims: RunViewClaimItem[] = [];
    for (const rec of slots) {
      if (rec.output.content !== "") {
        claims.push({ nodeUid: rec.nodeUid, entry: rec.entry, text: rec.output.content });
      }
    }
    return claims.sort(
      (a, b) => compareStrings(a.nodeUid, b.nodeUid) || a.entry - b.entry,
    );
  }

  /** evidenceRefs：仅内核关联 ID（真实存在的 toolTraceId + artifact 引用）。 */
  private projectEvidenceRefs(slots: SlotEntryRecord[], traces: ToolTraceLine[]): string[] {
    const traceIds = new Set(traces.map((t) => t.id));
    const refs = new Set<string>();
    for (const rec of slots) {
      for (const id of rec.toolTraceIds) {
        if (traceIds.has(id)) refs.add(id);
      }
      for (const artifact of rec.artifactRefs) {
        refs.add(`artifact:${artifact.path}#${artifact.version}`);
      }
    }
    return [...refs].sort(compareStrings);
  }
}

function mergeCost(a: CostMetrics, b: CostMetrics): CostMetrics {
  const estimated = Boolean(a.estimated || b.estimated);
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    estimatedUsd: a.estimatedUsd + b.estimatedUsd,
    durationMs: a.durationMs + b.durationMs,
    model: b.model,
    ...(estimated ? { estimated: true } : {}),
  };
}
