/**
 * @calcite/daemon · U05 runs —— 室节点（Chamber）与子图（Subgraph）递归执行、最内层根因穿透与成本汇聚。
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AcceptanceVerifier, AssuranceEvaluator, ToolTraceLogger } from "@calcite/audit";
import type { ExecutionPlanV2 } from "@calcite/archive";
import {
  ResourceNotFoundError,
  assertSafeId,
  classifyRunKind,
  redactErrorSecrets,
  type BundleItem,
  type CostMetrics,
  type ExecutorFactoryV2,
  type GraphTopologyDef,
  type MediaAttachment,
  type NodeInstanceDef,
  type RunFinalReason,
  type RuntimeEvent,
  type RuntimeStateSnapshot,
  type SlotEntryRecord,
} from "@calcite/contract";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  CHAMBER_VIRTUAL_IN_PREFIX,
  CHAMBER_VIRTUAL_OUT_PREFIX,
  compileChamberForExecution,
  compileGraphV2,
  isChamberBusUid,
  isChamberNode,
  type ChamberOuterPortInput,
} from "@calcite/graph";
import {
  SubgraphNodeExecutor,
  withCabinetMounts,
  type SubgraphInvokeRequest,
  type SubgraphInvokeResult,
  type SubgraphPortOutput,
} from "@calcite/node-agent";
import { MessageFlowRuntimeV2, type RuntimeReportV2 } from "@calcite/runtime";
import { EventLog, RunMetaStore, RunStore, writeFileAtomic, type RunMetaRecord } from "@calcite/store";
import { cleanupPendingGatesForRun, makeSupervisor } from "./gate-coordinator.ts";
import { deriveGoal, preflightModelsForPlan, runtimeLimitOptions } from "./preflight-validator.ts";
import { mergeCostMetrics, sanitizeRuntimeEventSecrets, type RunControllerHost } from "./run-types.ts";
import { buildRunSummary, loadRunTopology, sumRunCost, updateRunIndex, upsertRunIndex } from "./run-view-projector.ts";
import { forwardToolTraceToParents } from "./run-lifecycle.ts";

export function wrapExecutorsForChamber(host: RunControllerHost, 
  base: ExecutorFactoryV2,
  currentDepth = 0,
): ExecutorFactoryV2 {
  const wrapper: ExecutorFactoryV2 & {
    withRunBudget?: (budget: unknown) => ExecutorFactoryV2;
  } = {
    create: async (node, ctx) => {
      if (node.primitive === "subgraph" && node.config.subgraph?.mode === "chamber") {
        return new SubgraphNodeExecutor(node, ctx, {
          runSubgraph: (req) =>
            executeSubgraph(
              host,
              req.parentRunId ?? req.runId,
              req.branchId,
              undefined,
              req,
              req.depth,
            ),
          depth: currentDepth,
        });
      }
      return base.create(node, ctx);
    },
  };
  // 运行级硬预算必须穿透室节点包装层：否则 runtime 无法把预算注入 Pi 执行器。
  const attach = (base as ExecutorFactoryV2 & {
    withRunBudget?: (budget: unknown) => ExecutorFactoryV2;
  }).withRunBudget;
  if (typeof attach === "function") {
    wrapper.withRunBudget = (budget) =>
      wrapExecutorsForChamber(host, attach.call(base, budget), currentDepth);
  }
  return wrapper;
}

/**
 * W3-2 / Stage 3：子图与室节点（Chamber）递归执行。绝不调用 host.start() / 不重复获取 WorkspaceWriteLock，
 * 在父 Run 已持有的写锁内直接跑子 MessageFlowRuntimeV2。
 */
export async function executeSubgraph(host: RunControllerHost, 
  parentRunId: string,
  parentBranchId: string,
  parentRemainingBudgetUsd: number | undefined,
  req: SubgraphInvokeRequest,
  depth: number,
): Promise<SubgraphInvokeResult> {
  if (req.mode === "chamber") {
    return executeChamber(host, parentRunId, parentBranchId, parentRemainingBudgetUsd, req, depth);
  }
  if (depth > 5) throw new Error("子图递归深度超过上限 5");
  const loaded = req.targetVersion !== undefined
    ? host.d.packageStore.loadVersion(req.targetGraphId, req.targetVersion)
    : host.d.packageStore.loadTopology(req.targetGraphId);
  if (loaded === undefined) throw new ResourceNotFoundError("graph", req.targetGraphId);

  // W21-8 / R4 P0-2：直接消费本轮实时入参（req.inputs / req.portInputs / req.input），
  // 仅当键命中子图活跃 source uid 时才映射，绝不让默认入端口 "in" 阻塞单 source 子图的隐式透传。
  const activeSources = Object.values(loaded.nodes).filter(
    (n) => n.primitive === "source" && n.lifecycle === "active",
  );
  const activeSourceUids = new Set(activeSources.map((n) => n.uid));
  const resolvedInputs: Record<string, string> = {};
  for (const [port, value] of Object.entries(req.inputs)) {
    if (activeSourceUids.has(port)) {
      resolvedInputs[port] = req.portInputs?.[value] ?? value;
    }
  }
  if (req.portInputs) {
    for (const [port, value] of Object.entries(req.portInputs)) {
      if (activeSourceUids.has(port) && !(port in resolvedInputs)) {
        resolvedInputs[port] = value;
      }
    }
  }
  if (
    Object.keys(resolvedInputs).length === 0 &&
    activeSources.length === 1 &&
    typeof req.input === "string" &&
    req.input.length > 0
  ) {
    resolvedInputs[activeSources[0]!.uid] = req.input;
  }

  // 将 resolvedInputs 映射到子图 source 节点的 defaultContent（避免 source 输出空串）。
  const subTopo: GraphTopologyDef = {
    ...loaded,
    nodes: Object.fromEntries(
      Object.entries(loaded.nodes).map(([uid, node]) => [
        uid,
        { ...node, overrides: { ...node.overrides } },
      ]),
    ),
  };
  for (const node of Object.values(subTopo.nodes)) {
    if (node.primitive !== "source") continue;
    const value = resolvedInputs[node.uid];
    if (value !== undefined && value !== "") {
      node.overrides.source = { ...(node.overrides.source ?? {}), defaultContent: value };
    }
  }
  const subPlan = compileGraphV2(subTopo, host.d.prefabs);

  const effectiveParentRunId = req.parentRunId?.trim() || parentRunId;

  // W21-8 / RT-1：mapMode 传入隔离 childBranchId 时优先按项隔离；否则沿用子图 activeBranch。
  const childBranchId =
    req.childBranchId?.trim() ||
    host.d.archive.listBranches(req.targetGraphId).activeBranchId ||
    "main";

  const parentMeta = host.findRun(effectiveParentRunId)?.metaStore.readMeta();
  let remaining = parentRemainingBudgetUsd;
  if (remaining === undefined) {
    const max = parentMeta?.budget?.maxUsd;
    if (max !== undefined) {
      const spent = sumRunCost(
        host,
        effectiveParentRunId,
        parentMeta?.graphId ?? req.graphId,
        parentBranchId,
      );
      remaining = Math.max(0, max - spent);
    }
  }

  const mapSuffix = req.mapItemIndex !== undefined ? `__m${req.mapItemIndex}` : "";
  const subRunId = `${host.nextRunId()}__sub_${req.parentNodeUid}${mapSuffix}`;
  const dir = host.runDir(req.targetGraphId, subRunId);
  mkdirSync(dir, { recursive: true });
  const runStore = new RunStore(dir, subRunId);
  const metaStore = new RunMetaStore(dir);
  writeFileAtomic(join(dir, "graph.snap.json"), JSON.stringify(subTopo, null, 2));
  const createdAt = host.now();
  const parentRun = { runId: effectiveParentRunId, nodeUid: req.parentNodeUid };
  const rootGraphId = parentMeta?.rootGraphId ?? parentMeta?.graphId ?? req.graphId;
  const meta: RunMetaRecord = {
    schemaVersion: 2,
    runId: subRunId,
    graphId: req.targetGraphId,
    graphVersion: subTopo.version,
    branchId: childBranchId,
    goal: { text: req.input, source: "user_supplied" },
    status: "running",
    ...(remaining !== undefined ? { budget: { maxUsd: remaining } } : {}),
    createdAt,
    target: { mode: "full" },
    parentRun,
    runKind: classifyRunKind({ parentRun, graphId: req.targetGraphId, runId: subRunId }),
    rootGraphId,
  };
  metaStore.writeMeta(meta);
  upsertRunIndex(host, req.targetGraphId, buildRunSummary(host, meta, 0));

  const subTools = new ToolTraceLogger(dir, { runId: subRunId });
  // 子图必须使用带深度的执行器工厂（绝不复用 subgraphDepth=0 的父工厂），确保递归深度熔断真实生效；
  // 同时包一层 chamber 拦截，确保外部子图内部包含室节点时也可正常递归执行。
  const baseExecutors = host.d.executorFactoryWithDepth?.(depth) ?? host.d.executorFactory;
  const executors = wrapExecutorsForChamber(host, baseExecutors, depth);
  const runtime = new MessageFlowRuntimeV2({
    topology: subTopo,
    prefabs: host.d.prefabs,
    archive: host.d.archive,
    executors,
    ...(host.d.attentionEvaluator ? { attentionEvaluator: host.d.attentionEvaluator } : {}),
    vcs: host.d.vcs,
    artifacts: host.d.artifacts,
    supervisor: makeSupervisor(host, subRunId, req.targetGraphId, childBranchId),
    acceptance: new AcceptanceVerifier(),
    assurance: new AssuranceEvaluator(),
    onEvent: (ev) => host.handleRuntimeEvent(subRunId, runStore, metaStore, ev),
    onToolTrace: (trace) => {
      const written = host.appendToolTrace(subTools, subRunId, trace);
      forwardToolTraceToParents(host, effectiveParentRunId, subRunId, req.parentNodeUid, {
        ...trace,
        traceId: written.id,
      });
    },
    onCheckpoint: (state: RuntimeStateSnapshot) => {
      runStore.checkpoint(state, runStore.lastSeq());
    },
    now: host.now,
    runId: subRunId,
    ...host.runtimeExportOptions(),
    ...runtimeLimitOptions(),
  });
  // 取消级联：父 signal 中止时父运行取消子运行时。
  const onAbort = (): void => {
    void runtime.cancel("subgraph_signal_aborted");
    cleanupPendingGatesForRun(host, subRunId);
  };
  req.signal?.addEventListener("abort", onAbort);
  let report: RuntimeReportV2;
  try {
    report = await runtime.run({
      graphId: req.targetGraphId,
      branchId: childBranchId,
      target: { mode: "full" },
      goal: { text: req.input, source: "user_supplied" },
      ...(remaining !== undefined ? { budget: { maxUsd: remaining } } : {}),
    });
  } catch (err) {
    const failedAt = host.now();
    metaStore.writeMeta({ ...meta, status: "failed", finalReason: "node_failed", endedAt: failedAt });
    updateRunIndex(host, subRunId, { status: "failed", updatedAt: failedAt, endedAt: failedAt });
    throw err;
  } finally {
    req.signal?.removeEventListener("abort", onAbort);
    cleanupPendingGatesForRun(host, subRunId);
  }

  const endedAt = host.now();
  const finalReason: RunFinalReason =
    report.finalReason ??
    (report.status === "completed"
      ? "ok"
      : report.status === "failed"
        ? "node_failed"
        : report.status === "cancelled"
          ? "cancelled"
          : "blocked_no_ready");
  metaStore.writeMeta({ ...meta, status: report.status, finalReason, endedAt });

  const slots: SlotEntryRecord[] = [];
  for (const uid of Object.keys(subPlan.nodes)) {
    for (const rec of host.d.archive.listEntries(req.targetGraphId, childBranchId, uid)) {
      if (rec.runId === subRunId) slots.push(rec);
    }
  }
  const byNode: Record<string, CostMetrics> = {};
  let totalUsd = 0;
  let totalTokens = 0;
  let cost: CostMetrics | undefined;
  for (const rec of slots) {
    if (!rec.cost) continue;
    byNode[rec.nodeUid] = byNode[rec.nodeUid]
      ? mergeCostMetrics(byNode[rec.nodeUid]!, rec.cost)
      : { ...rec.cost };
    cost = cost ? mergeCostMetrics(cost, rec.cost) : { ...rec.cost };
  }
  for (const m of Object.values(byNode)) {
    totalUsd += m.estimatedUsd;
    totalTokens += m.inputTokens + m.outputTokens + m.cacheReadTokens;
  }
  try {
    metaStore.writeCost({
      schemaVersion: 2,
      runId: subRunId,
      byNode,
      totalUsd,
      totalTokens,
      updatedAt: endedAt,
    });
  } catch {
    /* 成本落盘不掩盖子图结果 */
  }
  updateRunIndex(host, subRunId, {
    status: report.status,
    costUsd: totalUsd,
    updatedAt: endedAt,
    endedAt,
  });

  const outputs = report.outputs ?? {};
  const primary = Object.values(outputs).join("\n");
  let subgraphError: string | undefined;
  if (report.status !== "completed") {
    const cause = extractChildFailureCause(host, dir, subPlan, slots);
    if (cause) {
      if (cause.innerError.startsWith("室「") || cause.innerError.startsWith("子图「")) {
        subgraphError = `子图「${req.targetGraphId}」→ ${cause.innerError}`;
      } else if (cause.innerLabel) {
        subgraphError = `子图「${req.targetGraphId}」内节点「${cause.innerLabel}」失败：${cause.innerError}`;
      } else {
        subgraphError = `子图「${req.targetGraphId}」失败：${cause.innerError}`;
      }
    } else {
      subgraphError = `subgraph_${report.status}: ${finalReason}`;
    }
  }
  return {
    output: primary,
    content: primary,
    outputs,
    subRunId,
    ...(cost ? { cost } : {}),
    ...(subgraphError !== undefined ? { error: subgraphError } : {}),
  };
}

/** 从子运行（室节点/外部子图）的事件流与失败槽位提取最内层真实失败节点与错误原因（绝不吞成裸 node_failed）。 */
function extractChildFailureCause(host: RunControllerHost, 
  subRunDir: string,
  subPlan: ExecutionPlanV2,
  slots: SlotEntryRecord[],
): { innerNodeUid?: string; innerLabel?: string; innerError: string } | undefined {
  const labelOf = (uid: string | undefined): string | undefined => {
    if (!uid) return undefined;
    return subPlan.nodes[uid]?.config.label?.trim() || uid;
  };
  const isRealError = (val: unknown): val is string =>
    typeof val === "string" &&
    val.trim().length > 0 &&
    !/^(node_failed|blocked_no_ready|unknown)$/i.test(val.trim());

  let subEvents: RuntimeEvent[] = [];
  try {
    subEvents = EventLog.readFileAfter(join(subRunDir, "events.jsonl"), 0, {
      toleratePartialTail: true,
    });
  } catch {
    subEvents = [];
  }

  const failedSlotsSorted = [...slots]
    .filter((s) => s.status === "failed")
    .sort((a, b) => b.timestamp - a.timestamp || b.entry - a.entry);
  const failedSlotByUid = new Map<string, SlotEntryRecord>();
  for (const s of failedSlotsSorted) {
    if (!failedSlotByUid.has(s.nodeUid)) failedSlotByUid.set(s.nodeUid, s);
  }

  for (let i = subEvents.length - 1; i >= 0; i--) {
    const ev = subEvents[i]!;
    if (ev.type !== "node_failed" && ev.type !== "run_failed" && ev.type !== "run_ended") continue;
    const uid = ev.nodeId;
    const data = ev.data;
    const evErr =
      (isRealError(data?.error) ? data.error.trim() : undefined) ??
      (isRealError(data?.reason) ? data.reason.trim() : undefined) ??
      (isRealError(data?.message) ? data.message.trim() : undefined);
    const slotErr = uid ? failedSlotByUid.get(uid)?.output.error : undefined;
    const raw = evErr ?? (isRealError(slotErr) ? slotErr.trim() : undefined);
    if (raw) {
      return {
        ...(uid ? { innerNodeUid: uid, innerLabel: labelOf(uid) } : {}),
        innerError: redactErrorSecrets(raw),
      };
    }
  }

  for (const s of failedSlotsSorted) {
    if (isRealError(s.output.error)) {
      return {
        innerNodeUid: s.nodeUid,
        innerLabel: labelOf(s.nodeUid),
        innerError: redactErrorSecrets(s.output.error.trim()),
      };
    }
  }

  return undefined;
}

/**
 * Stage 3：室节点（Chamber / 芯片内联子图）运行期展开与递归执行。
 * - 通过 `compileChamberForExecution` 自动剪枝未引线输入引脚，仅对活跃引脚生成虚拟 source，
 *   对连向 `__chamber_out__` 的输出引脚生成虚拟 sink；
 * - 复用 `wrapExecutorsForChamber`，支持任意层级室中室嵌套（零机械深度上限）；
 * - 透传取消信号、工具留痕、成本聚合，并逐输出引脚回填 `portOutputs`（含附件与封包项）。
 */
export async function executeChamber(host: RunControllerHost, 
  parentRunId: string,
  parentBranchId: string,
  parentRemainingBudgetUsd: number | undefined,
  req: SubgraphInvokeRequest,
  depth: number,
): Promise<SubgraphInvokeResult> {
  if (!req.inlineGraph) {
    return { output: "", content: "", outputs: {}, error: "chamber_inline_graph_missing" };
  }
  const effectiveParentRunId = req.parentRunId?.trim() || parentRunId;
  const chamberUid = req.chamberUid || req.parentNodeUid;
  const compiled = compileChamberForExecution({
    chamberUid,
    inlineGraph: req.inlineGraph,
    outerPortInputs: req.outerPortInputs ?? {},
  });
  const subTopo = compiled.topology;
  const chamberGraphId = subTopo.id;
  const subPlan = compileGraphV2(subTopo, host.d.prefabs);
  // RT-1：mapMode 传入确定性隔离 childBranchId（map_<itemKey>），彻底消除并发项槽位与黑板竞态。
  const childBranchId = req.childBranchId?.trim() || parentBranchId || "main";

  const parentFound = host.findRun(effectiveParentRunId);
  const parentMeta = parentFound?.metaStore.readMeta();
  const parentTopo =
    parentFound && parentMeta ? loadRunTopology(host, parentFound.dir, parentMeta.graphId) : undefined;
  const chamberLabel =
    parentTopo?.nodes?.[chamberUid]?.overrides?.label?.trim() ||
    req.inlineGraph.name?.trim() ||
    chamberUid;
  let remaining = parentRemainingBudgetUsd;
  if (remaining === undefined) {
    const max = parentMeta?.budget?.maxUsd;
    if (max !== undefined) {
      const spent = sumRunCost(
        host,
        effectiveParentRunId,
        parentMeta?.graphId ?? req.graphId,
        parentBranchId,
      );
      remaining = Math.max(0, max - spent);
    }
  }

  const mapSuffix = req.mapItemIndex !== undefined ? `__m${req.mapItemIndex}` : "";
  const subRunId = `${host.nextRunId()}__ch_${chamberUid}${mapSuffix}`;
  const dir = host.runDir(chamberGraphId, subRunId);
  mkdirSync(dir, { recursive: true });
  const runStore = new RunStore(dir, subRunId);
  const metaStore = new RunMetaStore(dir);
  writeFileAtomic(join(dir, "graph.snap.json"), JSON.stringify(subTopo, null, 2));
  const createdAt = host.now();
  const parentRun = { runId: effectiveParentRunId, nodeUid: req.parentNodeUid };
  const rootGraphId = parentMeta?.rootGraphId ?? parentMeta?.graphId ?? req.graphId;
  const meta: RunMetaRecord = {
    schemaVersion: 2,
    runId: subRunId,
    graphId: chamberGraphId,
    graphVersion: subTopo.version,
    branchId: childBranchId,
    goal: { text: req.input, source: "user_supplied" },
    status: "running",
    ...(remaining !== undefined ? { budget: { maxUsd: remaining } } : {}),
    createdAt,
    target: { mode: "full" },
    parentRun,
    runKind: classifyRunKind({ parentRun, graphId: chamberGraphId, runId: subRunId }),
    rootGraphId,
  };
  metaStore.writeMeta(meta);
  upsertRunIndex(host, chamberGraphId, buildRunSummary(host, meta, 0));

  const subTools = new ToolTraceLogger(dir, { runId: subRunId });
  const baseExecutors = host.d.executorFactoryWithDepth?.(depth) ?? host.d.executorFactory;
  const executors = wrapExecutorsForChamber(host, baseExecutors, depth);
  const runtime = new MessageFlowRuntimeV2({
    topology: subTopo,
    prefabs: host.d.prefabs,
    archive: host.d.archive,
    executors,
    ...(host.d.attentionEvaluator ? { attentionEvaluator: host.d.attentionEvaluator } : {}),
    vcs: host.d.vcs,
    artifacts: host.d.artifacts,
    supervisor: makeSupervisor(host, subRunId, chamberGraphId, childBranchId),
    acceptance: new AcceptanceVerifier(),
    assurance: new AssuranceEvaluator(),
    onEvent: (ev) => host.handleRuntimeEvent(subRunId, runStore, metaStore, ev),
    onToolTrace: (trace) => {
      const written = host.appendToolTrace(subTools, subRunId, trace);
      forwardToolTraceToParents(host, effectiveParentRunId, subRunId, req.parentNodeUid, {
        ...trace,
        traceId: written.id,
      });
    },
    onCheckpoint: (state: RuntimeStateSnapshot) => {
      runStore.checkpoint(state, runStore.lastSeq());
    },
    now: host.now,
    runId: subRunId,
    ...host.runtimeExportOptions(),
    ...runtimeLimitOptions(),
  });

  const onAbort = (): void => {
    void runtime.cancel("chamber_signal_aborted");
    cleanupPendingGatesForRun(host, subRunId);
  };
  req.signal?.addEventListener("abort", onAbort);
  let report: RuntimeReportV2;
  try {
    report = await runtime.run({
      graphId: chamberGraphId,
      branchId: childBranchId,
      target: { mode: "full" },
      goal: { text: req.input, source: "user_supplied" },
      ...(remaining !== undefined ? { budget: { maxUsd: remaining } } : {}),
    });
  } catch (err) {
    const failedAt = host.now();
    metaStore.writeMeta({ ...meta, status: "failed", finalReason: "node_failed", endedAt: failedAt });
    updateRunIndex(host, subRunId, { status: "failed", updatedAt: failedAt, endedAt: failedAt });
    throw err;
  } finally {
    req.signal?.removeEventListener("abort", onAbort);
    cleanupPendingGatesForRun(host, subRunId);
  }

  const endedAt = host.now();
  const finalReason: RunFinalReason =
    report.finalReason ??
    (report.status === "completed"
      ? "ok"
      : report.status === "failed"
        ? "node_failed"
        : report.status === "cancelled"
          ? "cancelled"
          : "blocked_no_ready");
  metaStore.writeMeta({ ...meta, status: report.status, finalReason, endedAt });

  const slots: SlotEntryRecord[] = [];
  for (const uid of Object.keys(subPlan.nodes)) {
    for (const rec of host.d.archive.listEntries(chamberGraphId, childBranchId, uid)) {
      if (rec.runId === subRunId) slots.push(rec);
    }
  }
  const byNode: Record<string, CostMetrics> = {};
  let totalUsd = 0;
  let totalTokens = 0;
  let cost: CostMetrics | undefined;
  for (const rec of slots) {
    if (!rec.cost) continue;
    byNode[rec.nodeUid] = byNode[rec.nodeUid]
      ? mergeCostMetrics(byNode[rec.nodeUid]!, rec.cost)
      : { ...rec.cost };
    cost = cost ? mergeCostMetrics(cost, rec.cost) : { ...rec.cost };
  }
  for (const m of Object.values(byNode)) {
    totalUsd += m.estimatedUsd;
    totalTokens += m.inputTokens + m.outputTokens + m.cacheReadTokens;
  }
  try {
    metaStore.writeCost({
      schemaVersion: 2,
      runId: subRunId,
      byNode,
      totalUsd,
      totalTokens,
      updatedAt: endedAt,
    });
  } catch {
    /* 成本落盘不掩盖室节点结果 */
  }
  updateRunIndex(host, subRunId, {
    status: report.status,
    costUsd: totalUsd,
    updatedAt: endedAt,
    endedAt,
  });

  // 从子运行槽位留档（及 report.outputs 回退）按输出引脚收集多路 portOutputs。
  const outBus = req.inlineGraph.nodes["__chamber_out__"];
  const declaredOutById = new Map(
    (outBus?.overrides?.ports?.inputs ?? []).map((p) => [p.id, p]),
  );
  const portOutputs: Record<string, SubgraphPortOutput> = {};
  const allAttachmentsByUri = new Map<string, MediaAttachment>();
  const allBundleItems: BundleItem[] = [];
  const primaryParts: string[] = [];

  for (const [pinId, sinkUid] of Object.entries(compiled.outputPinSinkUids)) {
    const sinkEntries = host.d.archive
      .listEntries(chamberGraphId, childBranchId, sinkUid)
      .filter(
        (rec) =>
          rec.runId === subRunId &&
          (rec.status === "completed" || rec.status === "bypassed"),
      );
    const latestSinkRec =
      sinkEntries.length > 0 ? sinkEntries[sinkEntries.length - 1] : undefined;
    const reportContent = report.outputs?.[sinkUid];
    if (!latestSinkRec && reportContent === undefined) continue;

    const content = latestSinkRec?.output.content ?? reportContent ?? "";
    const attachments = latestSinkRec?.output.attachments;
    const bundleItems = latestSinkRec?.output.bundleItems;
    const dataType = declaredOutById.get(pinId)?.dataType;

    // 显式写入 attachments（即使为空数组），防止 runtime-v2 在多输出端口场景下回退到节点级 allAttachments 造成跨端口附件泄漏。
    portOutputs[pinId] = {
      content,
      attachments: attachments && attachments.length > 0 ? attachments : [],
      ...(dataType !== undefined ? { dataType } : {}),
      ...(bundleItems && bundleItems.length > 0 ? { bundleItems } : {}),
    };
    if (content.length > 0) primaryParts.push(content);
    if (attachments) {
      for (const att of attachments) {
        if (!allAttachmentsByUri.has(att.uri)) allAttachmentsByUri.set(att.uri, att);
      }
    }
    if (bundleItems) {
      for (const item of bundleItems) allBundleItems.push(item);
    }
  }

  const outputs = report.outputs ?? {};
  const primaryContent =
    primaryParts.length > 0
      ? primaryParts.join("\n\n")
      : Object.values(outputs).join("\n");
  const allAttachments = [...allAttachmentsByUri.values()];

  let chamberError: string | undefined;
  if (report.status !== "completed") {
    const cause = extractChildFailureCause(host, dir, subPlan, slots);
    if (cause) {
      if (cause.innerError.startsWith("室「")) {
        chamberError = `室「${chamberLabel}」→ ${cause.innerError}`;
      } else if (cause.innerLabel) {
        chamberError = `室「${chamberLabel}」内节点「${cause.innerLabel}」失败：${cause.innerError}`;
      } else {
        chamberError = `室「${chamberLabel}」失败：${cause.innerError}`;
      }
    } else {
      chamberError = `chamber_${report.status}: ${finalReason}`;
    }
  }

  return {
    output: primaryContent,
    content: primaryContent,
    outputs,
    ...(Object.keys(portOutputs).length > 0 ? { portOutputs } : {}),
    ...(allAttachments.length > 0 ? { attachments: allAttachments } : {}),
    ...(allBundleItems.length > 0 ? { bundleItems: allBundleItems } : {}),
    subRunId,
    ...(cost ? { cost } : {}),
    ...(chamberError !== undefined ? { error: chamberError } : {}),
  };
}

