/**
 * @calcite/daemon/modules/assistant —— 运行查询、验收比对、效率指标与室沙箱试跑端口。
 *
 * 从 assistant-ports.ts 拆分而来（U06 · AG-06）。
 */
import { SlotArchiveStore } from "@calcite/archive";
import type { RunEfficiencyMetrics } from "@calcite/audit";
import { ResourceNotFoundError, selectModelsForAssistant } from "@calcite/contract";
import type { AssistantInspectPorts } from "@calcite/copilot";
import { GraphPackageStore, desugarWiringTopology } from "@calcite/graph";
import type { PrefabRegistry } from "@calcite/prefab";
import type { DaemonRunController } from "../../run-controller.ts";

interface FocusBlockDiagnosis {
  focusNodeUid: string;
  reason: "upstream_pruned_by_partial_plan";
  missingUpstreams: string[];
  missingEdges: Array<{ id?: string; from: string; fromPort?: string; to: string; toPort?: string; kind: string }>;
  error: string;
  nextHint: string;
}

function formatFocusEdgeList(
  edges: ReadonlyArray<{ from: string; fromPort?: string; to: string; toPort?: string }>,
  missingUpstreams: readonly string[],
): string {
  if (edges.length > 0) {
    return edges
      .map((e) => `${e.from}${e.fromPort ? `.${e.fromPort}` : ""} → ${e.to}${e.toPort ? `.${e.toPort}` : ""}`)
      .join("、");
  }
  return missingUpstreams.join("、");
}

function buildFocusBlockDiagnosis(
  focusNodeUid: string,
  missingUpstreams: string[],
  missingEdges: FocusBlockDiagnosis["missingEdges"],
): FocusBlockDiagnosis {
  const edgeDesc = formatFocusEdgeList(missingEdges, missingUpstreams);
  const upList = missingUpstreams.join("、");
  return {
    focusNodeUid,
    reason: "upstream_pruned_by_partial_plan",
    missingUpstreams,
    missingEdges,
    error: `blocked_no_sink_output: 节点 "${focusNodeUid}" 的输入依赖上游 ${edgeDesc}（无可用新鲜缓存，且聚焦试跑不会执行上游节点），导致 "${focusNodeUid}" 及下游均被跳过。`,
    nextHint: `节点 "${focusNodeUid}" 的输入依赖上游 ${edgeDesc}（${upList}），focusNodeUid 聚焦试跑仅复用上游已有新鲜缓存、不会执行上游节点。请改用独立/低成本触发源、先运行上游产生缓存，或去掉 focusNodeUid 整体运行（无需盲目修图重跑）。`,
  };
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function extractDeclaredAcceptance(cfg: Record<string, unknown>): string[] {
  const oc = cfg.outputContract;
  if (oc && typeof oc === "object" && !Array.isArray(oc)) {
    const acc = (oc as Record<string, unknown>).acceptance;
    if (Array.isArray(acc)) return acc.map((a) => String(a));
  }
  if (Array.isArray(cfg.acceptance)) return cfg.acceptance.map((a) => String(a));
  return [];
}

const SETTLED_RUN_STATUSES = new Set<string>([
  "completed",
  "failed",
  "cancelled",
  "paused",
  "waiting",
  "blocked",
  "stopped_by_user",
  "interrupted",
]);

interface WaitRunResult {
  status: string;
  timedOut: boolean;
  aborted: boolean;
  error?: string;
}

function clampWaitTimeoutMs(raw?: number): number {
  const n = raw === undefined ? 60_000 : Number(raw);
  if (!Number.isFinite(n)) return 60_000;
  return Math.max(500, Math.min(120_000, Math.round(n)));
}

function readControllerRunStatus(
  controller: DaemonRunController,
  graphId: string,
  runId: string,
): { status?: string; error?: string } | undefined {
  try {
    const found = controller
      .runList()
      .find((r) => r.runId === runId && (r.graphId === graphId || r.rootGraphId === graphId || !r.graphId));
    if (!found) return undefined;
    const rec = found as unknown as Record<string, unknown>;
    return {
      ...(typeof rec.status === "string" ? { status: rec.status } : {}),
      ...(typeof rec.error === "string" ? { error: rec.error } : {}),
    };
  } catch {
    return undefined;
  }
}

export function createRunAndAcceptancePorts(
  controller: DaemonRunController,
  prefabs: PrefabRegistry,
  modelServiceEnabled: boolean,
  workspaceDir?: string,
): Pick<
  AssistantInspectPorts,
  | "listRuns"
  | "runView"
  | "runTools"
  | "listEntries"
  | "readBlackboard"
  | "listConfiguredModels"
  | "inspectRunBundle"
  | "runAndDiagnose"
  | "startRun"
  | "stopRun"
  | "inspectAcceptance"
  | "compareAcceptance"
  | "startChamberTest"
  | "compareRuns"
  | "inspectRunMetrics"
> {
  const assertRunInGraph = (graphId: string, runId: string): void => {
    const found = controller.runList().find((r) => r.runId === runId);
    if (found !== undefined && found.graphId !== graphId && found.rootGraphId !== graphId) {
      throw new ResourceNotFoundError("run", runId);
    }
  };

  const loadRunViewForGraph = async (graphId: string, runId: string) => {
    assertRunInGraph(graphId, runId);
    const view = await controller.view(runId);
    if (
      view &&
      typeof view === "object" &&
      "graphId" in view &&
      (view as { graphId?: unknown }).graphId !== undefined &&
      (view as { graphId?: unknown }).graphId !== graphId &&
      (view as { rootGraphId?: unknown }).rootGraphId !== graphId
    ) {
      throw new ResourceNotFoundError("run", runId);
    }
    return view;
  };

  const waitForRunSettlement = async (
    graphId: string,
    runId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WaitRunResult> => {
    if (signal?.aborted) {
      return { status: "aborted", timedOut: false, aborted: true };
    }
    const cappedTimeoutMs = clampWaitTimeoutMs(timeoutMs);
    return await new Promise<WaitRunResult>((resolve) => {
      let done = false;
      let unsub: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let poller: ReturnType<typeof setInterval> | undefined;

      const finish = (result: WaitRunResult): void => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        if (poller !== undefined) clearInterval(poller);
        if (unsub) {
          try {
            unsub();
          } catch {
            /* ignore */
          }
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        resolve(result);
      };

      const onAbort = (): void => {
        if (typeof controller.cancel === "function") {
          void Promise.resolve(controller.cancel(runId)).catch(() => undefined);
        }
        finish({ status: "aborted", timedOut: false, aborted: true });
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (typeof controller.subscribeRunLifecycle === "function") {
        unsub = controller.subscribeRunLifecycle((info) => {
          if (info.runId !== runId) return;
          if (SETTLED_RUN_STATUSES.has(info.status)) {
            finish({
              status: info.status,
              timedOut: false,
              aborted: false,
              ...(info.error ? { error: info.error } : {}),
            });
          }
        });
      }

      const checkNow = async (): Promise<void> => {
        if (done) return;
        const listed = readControllerRunStatus(controller, graphId, runId);
        if (listed?.status && SETTLED_RUN_STATUSES.has(listed.status)) {
          finish({
            status: listed.status,
            timedOut: false,
            aborted: false,
            ...(listed.error ? { error: listed.error } : {}),
          });
          return;
        }
        try {
          const view = await loadRunViewForGraph(graphId, runId);
          const status = typeof view?.status === "string" ? view.status : undefined;
          if (status && SETTLED_RUN_STATUSES.has(status)) {
            finish({ status, timedOut: false, aborted: false });
          }
        } catch {
          /* ignore transient view poll errors while running */
        }
      };

      timer = setTimeout(() => {
        const listed = readControllerRunStatus(controller, graphId, runId);
        finish({
          status: listed?.status ?? "running",
          timedOut: true,
          aborted: false,
        });
      }, cappedTimeoutMs);
      timer.unref?.();

      poller = setInterval(() => {
        void checkNow();
      }, 150);
      poller.unref?.();

      void checkNow();
    });
  };

  const diagnoseFocusBlockedRun = (params: {
    graphId: string;
    runId: string;
    focusNodeUid?: string;
    effectiveStatus?: string;
    finalReason?: string;
    viewNodes?: ReadonlyArray<{ nodeUid: string; status: string }>;
  }): FocusBlockDiagnosis | undefined => {
    const isBlockedNoSink =
      params.effectiveStatus === "blocked" || params.finalReason === "blocked_no_sink_output";
    if (!isBlockedNoSink) return undefined;

    // 1. 优先读取运行时 run_ended / node_skipped 事件中的精确 focusBlock 证据
    try {
      const evs = typeof controller.events === "function" ? controller.events(params.runId) : [];
      if (Array.isArray(evs) && evs.length > 0) {
        for (let i = evs.length - 1; i >= 0; i -= 1) {
          const ev = evs[i];
          if (ev?.type !== "run_ended") continue;
          const fb = ev.data?.focusBlock as
            | {
                focusNodeUid?: unknown;
                missingUpstreams?: unknown;
                missingEdges?: unknown;
              }
            | undefined;
          if (fb && typeof fb.focusNodeUid === "string" && Array.isArray(fb.missingUpstreams) && fb.missingUpstreams.length > 0) {
            const upstreams = fb.missingUpstreams.filter((x): x is string => typeof x === "string");
            const edges = Array.isArray(fb.missingEdges)
              ? (fb.missingEdges as FocusBlockDiagnosis["missingEdges"])
              : [];
            if (upstreams.length > 0) {
              return buildFocusBlockDiagnosis(fb.focusNodeUid, upstreams, edges);
            }
          }
          break;
        }
        if (params.focusNodeUid) {
          const skippedFocus = [...evs]
            .reverse()
            .find((ev) => ev?.type === "node_skipped" && ev.nodeId === params.focusNodeUid);
          if (
            skippedFocus?.data?.reason === "upstream_pruned_by_partial_plan" &&
            Array.isArray(skippedFocus.data?.missingUpstreams)
          ) {
            const upstreams = (skippedFocus.data.missingUpstreams as unknown[]).filter(
              (x): x is string => typeof x === "string",
            );
            if (upstreams.length > 0) {
              return buildFocusBlockDiagnosis(params.focusNodeUid, upstreams, []);
            }
          }
        }
      }
    } catch {
      /* ignore event read errors and fall back to topology check */
    }

    // 2. 兜底：结合图拓扑 + 节点状态分析被跳过焦点节点的未执行必选入边上游
    const focusUid = params.focusNodeUid?.trim();
    if (!focusUid) return undefined;
    const statusByNode = new Map<string, string>();
    for (const n of params.viewNodes ?? []) {
      if (n?.nodeUid) statusByNode.set(n.nodeUid, n.status);
    }
    const focusStatus = statusByNode.get(focusUid);
    if (focusStatus && focusStatus !== "skipped" && focusStatus !== "pruned" && focusStatus !== "idle") {
      return undefined;
    }

    if (workspaceDir) {
      try {
        const rawTopo = new GraphPackageStore(workspaceDir).loadTopology(params.graphId);
        if (rawTopo) {
          const topo = desugarWiringTopology(rawTopo, prefabs).topology;
          const incomingBarrierEdges = Object.values(topo.edges)
            .filter(
              (e) =>
                e.enabled &&
                e.to === focusUid &&
                (e.kind === "required" || e.kind === "conditional"),
            )
            .filter((e) => {
              const st = statusByNode.get(e.from);
              return !st || st === "skipped" || st === "pruned" || st === "idle";
            })
            .map((e) => ({
              id: e.id,
              from: e.from,
              ...(e.fromPort ? { fromPort: e.fromPort } : {}),
              to: e.to,
              ...(e.toPort ? { toPort: e.toPort } : {}),
              kind: e.kind,
            }));
          const missingUpstreams = [...new Set(incomingBarrierEdges.map((e) => e.from))];
          if (missingUpstreams.length > 0) {
            return buildFocusBlockDiagnosis(focusUid, missingUpstreams, incomingBarrierEdges);
          }
        }
      } catch {
        /* ignore fallback topology read errors */
      }
    }
    return undefined;
  };

  const inspectRunBundle: NonNullable<AssistantInspectPorts["inspectRunBundle"]> = async (input) => {
    const graphRuns = controller
      .runList()
      .filter((r) => r.graphId === input.graphId || r.rootGraphId === input.graphId)
      .sort((a, b) => Number(b.createdAt ?? b.startedAt ?? 0) - Number(a.createdAt ?? a.startedAt ?? 0));
    const targetRunId = input.runId?.trim() || (graphRuns[0]?.runId as string | undefined);
    if (!targetRunId) {
      return {
        hasRun: false,
        graphId: input.graphId,
        runId: null,
        failedNodes: [],
        nodes: [],
        hints: ["当前图尚无运行记录"],
      };
    }
    const view = await loadRunViewForGraph(input.graphId, targetRunId);
    const maxOutputChars = Math.max(100, Math.min(8_000, Math.round(input.maxOutputChars ?? 800)));
    const filterSet =
      Array.isArray(input.nodeUids) && input.nodeUids.length > 0
        ? new Set(input.nodeUids.map((u) => u.trim()).filter(Boolean))
        : null;
    const failedOnly = input.failedOnly === true;

    let outputsByNode = new Map<
      string,
      { content?: string; attachments?: unknown[]; error?: string; verdict?: string; route?: string }
    >();
    try {
      const rawOutputs = controller.listRunOutputs(input.graphId, targetRunId) as {
        outputs?: Array<{
          nodeUid: string;
          content?: string;
          attachments?: unknown[];
          error?: string;
          verdict?: string;
          route?: string;
        }>;
      };
      for (const item of rawOutputs?.outputs ?? []) {
        if (item?.nodeUid) outputsByNode.set(item.nodeUid, item);
      }
    } catch {
      /* 输出汇总不可用时不阻断主视图 */
    }

    const includeTraces = input.includeTraces !== false;
    const tracesByNode = new Map<string, Array<Record<string, unknown>>>();
    if (includeTraces) {
      try {
        const allTraces = controller.tools(targetRunId) as unknown as Array<Record<string, unknown>>;
        for (const tr of Array.isArray(allTraces) ? allTraces : []) {
          const uid = typeof tr.nodeUid === "string" ? tr.nodeUid : "";
          if (!uid) continue;
          if (tr.status !== "error" && !tr.error && failedOnly) continue;
          const bucket = tracesByNode.get(uid) ?? [];
          if (bucket.length < 8) {
            bucket.push({
              tool: tr.toolName ?? tr.tool,
              status: tr.status,
              ...(tr.durationMs !== undefined ? { durationMs: tr.durationMs } : {}),
              ...(tr.error ? { error: String(tr.error).slice(0, 300) } : {}),
              ...(tr.resultPreview ? { preview: String(tr.resultPreview).slice(0, 200) } : {}),
            });
            tracesByNode.set(uid, bucket);
          }
        }
      } catch {
        /* ignore */
      }
    }

    const viewNodes = Array.isArray(view?.nodes) ? view.nodes : [];
    const failedNodes = viewNodes
      .filter((n) => n.status === "failed" || n.lastVerdict === "REJECT")
      .map((n) => n.nodeUid);

    const nodes = viewNodes
      .filter((n) => {
        if (filterSet && !filterSet.has(n.nodeUid)) return false;
        if (failedOnly) {
          return n.status === "failed" || n.lastVerdict === "REJECT";
        }
        return true;
      })
      .map((n) => {
        const out = outputsByNode.get(n.nodeUid);
        const rawContent = typeof out?.content === "string" ? out.content : "";
        const outputExcerpt =
          rawContent.length > maxOutputChars
            ? `${rawContent.slice(0, maxOutputChars)}…[+${rawContent.length - maxOutputChars} chars]`
            : rawContent;
        const traces = tracesByNode.get(n.nodeUid);
        const errTraces = traces?.filter((t) => t.status === "error" || t.error);
        const rawErr =
          (n as { error?: unknown }).error ??
          (n as { lastError?: unknown }).lastError ??
          out?.error;
        return {
          nodeUid: n.nodeUid,
          status: n.status,
          ...(n.lastVerdict ? { verdict: n.lastVerdict } : out?.verdict ? { verdict: out.verdict } : {}),
          ...(out?.route ? { route: out.route } : {}),
          ...(rawErr ? { error: String(rawErr).slice(0, 500) } : {}),
          ...(typeof n.costUsd === "number" ? { costUsd: round4(n.costUsd) } : {}),
          ...(outputExcerpt ? { outputExcerpt } : {}),
          ...(Array.isArray(out?.attachments) && out!.attachments.length > 0
            ? { attachments: out!.attachments }
            : {}),
          ...(errTraces && errTraces.length > 0
            ? { failedTraces: errTraces }
            : traces && traces.length > 0 && !failedOnly
              ? { recentTraces: traces.slice(-3) }
              : {}),
        };
      });

    let metricsSummary: Record<string, unknown> | undefined;
    if (input.includeMetrics !== false) {
      try {
        const m = controller.runMetrics(targetRunId) as RunEfficiencyMetrics;
        if (m && typeof m === "object") {
          const topSlowest = [...(m.spans ?? [])]
            .sort((a, b) => b.durationMs - a.durationMs)
            .slice(0, 3)
            .map((s) => ({ nodeUid: s.nodeUid, durationMs: s.durationMs, status: s.status }));
          metricsSummary = {
            totalDurationMs: m.totalDurationMs,
            parallelSpeedup: m.parallelSpeedup,
            cacheReadRatio: m.cacheReadRatio,
            rejectRounds: m.rejectRounds,
            topSlowest,
          };
        }
      } catch {
        /* ignore */
      }
    }

    let blackboardSummary: Record<string, unknown> | undefined;
    if (input.includeBlackboard !== false) {
      try {
        const bbRaw = (
          input.threadId?.trim() && workspaceDir
            ? new SlotArchiveStore({ workspaceDir }).readThreadBlackboard(input.graphId, input.threadId.trim())
            : controller.blackboardRead(input.graphId)
        ) as Record<string, { value?: unknown; version?: number }> | undefined;
        if (bbRaw && typeof bbRaw === "object") {
          const summary: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(bbRaw)) {
            const val = v && typeof v === "object" && "value" in v ? v.value : v;
            if (Array.isArray(val)) {
              summary[k] = {
                version: v?.version,
                type: "array",
                length: val.length,
                tail: val.slice(-2),
              };
            } else if (typeof val === "string") {
              summary[k] = {
                version: v?.version,
                type: "string",
                length: val.length,
                excerpt: val.length > 260 ? `${val.slice(0, 260)}…` : val,
              };
            } else {
              const s = JSON.stringify(val ?? null);
              summary[k] = {
                version: v?.version,
                excerpt: s.length > 260 ? `${s.slice(0, 260)}…` : s,
              };
            }
          }
          if (Object.keys(summary).length > 0) blackboardSummary = summary;
        }
      } catch {
        /* ignore */
      }
    }

    const acc = view?.acceptance;
    const acceptanceSummary = acc
      ? {
          declaredCount: acc.declared?.length ?? 0,
          passedCount: (acc.checked ?? []).filter((c) => c.met === true).length,
          failed: (acc.checked ?? []).filter((c) => c.met === false).map((c) => c.criterion),
          unverifiable: acc.unverifiable ?? [],
        }
      : undefined;

    const viewTarget = view?.target as { mode?: string; nodeUid?: string } | undefined;
    const focusFromTarget =
      viewTarget && (viewTarget.mode === "replay_from_node" || viewTarget.mode === "run_single_node")
        ? viewTarget.nodeUid
        : undefined;
    const focusBlockDiagnosis = diagnoseFocusBlockedRun({
      graphId: input.graphId,
      runId: targetRunId,
      ...(focusFromTarget ? { focusNodeUid: focusFromTarget } : {}),
      effectiveStatus: view?.status,
      ...(view?.finalReason ? { finalReason: view.finalReason } : {}),
      viewNodes: viewNodes.map((n) => ({ nodeUid: n.nodeUid, status: n.status })),
    });

    return {
      hasRun: true,
      graphId: input.graphId,
      runId: targetRunId,
      ...(input.threadId?.trim() ? { threadId: input.threadId.trim() } : {}),
      status: view?.status ?? "unknown",
      ...(view?.finalReason ? { finalReason: view.finalReason } : {}),
      ...(view?.lastError ? { lastError: view.lastError } : {}),
      totalCostUsd: round4(view?.costSummary?.totalUsd ?? 0),
      failedNodes,
      nodeCount: viewNodes.length,
      nodes,
      ...(focusBlockDiagnosis ? { focusBlockDiagnosis, hints: [focusBlockDiagnosis.nextHint] } : {}),
      ...(blackboardSummary ? { blackboard: blackboardSummary } : {}),
      ...(metricsSummary ? { metrics: metricsSummary } : {}),
      ...(acceptanceSummary ? { acceptance: acceptanceSummary } : {}),
    };
  };

  return {
    listRuns: (graphId) => controller.runList().filter((r) => r.graphId === graphId),
    runView: (graphId, runId) => loadRunViewForGraph(graphId, runId),
    runTools: (graphId, runId) => {
      assertRunInGraph(graphId, runId);
      return controller.tools(runId);
    },
    listEntries: (graphId, nodeUid, runId) => {
      if (runId !== undefined && runId.length > 0) {
        return controller.listRunOutputs(graphId, runId, nodeUid);
      }
      if (nodeUid === undefined || nodeUid.length === 0) {
        throw new Error("请提供 nodeUid 或 runId");
      }
      return controller.archiveListEntries(graphId, nodeUid);
    },
    readBlackboard: (graphId, branchId, threadId) => {
      if (threadId && threadId.trim() && workspaceDir) {
        return new SlotArchiveStore({ workspaceDir }).readThreadBlackboard(graphId, threadId.trim());
      }
      return controller.blackboardRead(graphId, branchId);
    },
    inspectRunBundle,
    runAndDiagnose: async (input) => {
      const startedAt = Date.now();
      const budgetUsd = Math.max(0.01, Math.min(5, Number(input.budgetUsd ?? 1)));
      const timeoutMs = clampWaitTimeoutMs(input.timeoutMs);
      if (input.signal?.aborted) {
        return {
          ok: false,
          runId: null,
          status: "aborted",
          timedOut: false,
          aborted: true,
          waitingForGate: false,
          durationMs: 0,
          bundle: null,
        };
      }
      const isChamber = Array.isArray(input.chamberPath) && input.chamberPath.length > 0;
      const started = await controller.start({
        graphId: input.graphId,
        ...(input.branchId ? { branchId: input.branchId } : {}),
        budget: { maxUsd: budgetUsd },
        runKind: isChamber ? "chamber_test" : "trial",
        ...(isChamber
          ? {
              chamberPath: input.chamberPath,
              ...(input.chamberInputs ? { chamberInputs: input.chamberInputs } : {}),
            }
          : {
              ...(input.focusNodeUid ? { target: { mode: "replay_from_node", nodeUid: input.focusNodeUid } } : {}),
              ...(input.threadId ? { threadId: input.threadId } : {}),
              ...(input.forkFromCheckpointId ? { forkFromCheckpointId: input.forkFromCheckpointId } : {}),
              ...(input.statePatch ? { statePatch: input.statePatch } : {}),
            }),
      });
      const wait = await waitForRunSettlement(input.graphId, started.runId, timeoutMs, input.signal);
      let bundle: Record<string, unknown> | null = null;
      try {
        bundle = (await inspectRunBundle({
          graphId: input.graphId,
          runId: started.runId,
          ...(input.threadId ? { threadId: input.threadId } : {}),
          ...(input.failedOnly !== undefined ? { failedOnly: input.failedOnly } : {}),
          ...(input.maxOutputChars !== undefined ? { maxOutputChars: input.maxOutputChars } : {}),
        })) as Record<string, unknown>;
      } catch {
        bundle = null;
      }
      const effectiveStatus =
        wait.aborted
          ? "aborted"
          : typeof bundle?.status === "string" && bundle.status !== "unknown"
            ? bundle.status
            : wait.status;
      const waitingForGate = effectiveStatus === "waiting" || effectiveStatus === "paused";
      const failedCount = Array.isArray(bundle?.failedNodes) ? (bundle!.failedNodes as unknown[]).length : 0;
      const ok = !wait.timedOut && !wait.aborted && effectiveStatus === "completed" && failedCount === 0;
      const bundleNodes = Array.isArray(bundle?.nodes)
        ? (bundle!.nodes as Array<{ nodeUid?: string; status?: string }>)
            .filter((n): n is { nodeUid: string; status: string } => typeof n?.nodeUid === "string" && typeof n?.status === "string")
        : [];
      const bundleFocusDiag = bundle?.focusBlockDiagnosis as FocusBlockDiagnosis | undefined;
      const focusBlockDiagnosis =
        bundleFocusDiag ??
        diagnoseFocusBlockedRun({
          graphId: input.graphId,
          runId: started.runId,
          ...(input.focusNodeUid ? { focusNodeUid: input.focusNodeUid } : {}),
          effectiveStatus,
          ...(typeof bundle?.finalReason === "string"
            ? { finalReason: bundle.finalReason }
            : wait.error
              ? { finalReason: wait.error }
              : {}),
          viewNodes: bundleNodes,
        });
      const effectiveError = focusBlockDiagnosis?.error ?? wait.error;
      const isBlockedNoSink =
        effectiveStatus === "blocked" &&
        failedCount === 0 &&
        (wait.error === "blocked_no_sink_output" ||
          bundle?.finalReason === "blocked_no_sink_output" ||
          focusBlockDiagnosis !== undefined);
      const nextHint = ok
        ? "Run completed with 0 failed nodes."
        : wait.aborted
          ? "Run wait was aborted by cancellation signal."
          : wait.timedOut
            ? `Run still ${effectiveStatus} after ${timeoutMs}ms; use inspect_run_bundle({ runId: "${started.runId}" }) or stop_run.`
            : waitingForGate
              ? "Run paused at human gate; use manage_pending_gates or inform the user to review."
              : focusBlockDiagnosis
                ? focusBlockDiagnosis.nextHint
                : isBlockedNoSink
                  ? `Run blocked (${effectiveError || "blocked_no_sink_output"}) with 0 failed nodes; all downstream sinks were skipped (unmatched conditional route, muted upstream, or partial-plan pruned upstream). Inspect skipped nodes and incoming edges before patching.`
                  : "Run failed; inspect bundle.nodes[].error/failedTraces, patch via build_graph_patch/apply_proposal, and re-run (max 2 self-heal iterations).";
      return {
        ok,
        runId: started.runId,
        status: effectiveStatus,
        timedOut: wait.timedOut,
        aborted: wait.aborted,
        waitingForGate,
        durationMs: Date.now() - startedAt,
        ...(effectiveError ? { error: effectiveError } : {}),
        ...(focusBlockDiagnosis ? { focusBlockDiagnosis } : {}),
        bundle,
        nextHint,
      };
    },
    listConfiguredModels: async (options) => {
      if (!modelServiceEnabled) {
        return { guidance: "未启用内置模型服务，没有可选模型。", models: [], hiddenLegacyCount: 0 };
      }
      const raw = (await controller.modelListModels(undefined, true)) as Parameters<typeof selectModelsForAssistant>[0];
      const rankings = typeof controller.modelRankingSnapshot === "function" ? controller.modelRankingSnapshot() : null;
      return selectModelsForAssistant(raw, { ...(options ?? {}), rankings });
    },
    startRun: async (input) => {
      const started = await controller.start({
        graphId: input.graphId,
        ...(input.branchId ? { branchId: input.branchId } : {}),
        budget: { maxUsd: input.budgetUsd ?? 1 },
        runKind: "trial",
        ...(input.focusNodeUid ? { target: { mode: "replay_from_node", nodeUid: input.focusNodeUid } } : {}),
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.forkFromCheckpointId ? { forkFromCheckpointId: input.forkFromCheckpointId } : {}),
        ...(input.statePatch ? { statePatch: input.statePatch } : {}),
      });
      if (input.waitForCompletion !== true) return started;
      const wait = await waitForRunSettlement(
        input.graphId,
        started.runId,
        clampWaitTimeoutMs(input.timeoutMs),
        input.signal,
      );
      const focusBlockDiagnosis =
        !wait.aborted && !wait.timedOut && input.focusNodeUid
          ? diagnoseFocusBlockedRun({
              graphId: input.graphId,
              runId: started.runId,
              focusNodeUid: input.focusNodeUid,
              effectiveStatus: wait.status,
              ...(wait.error ? { finalReason: wait.error } : {}),
            })
          : undefined;
      const effectiveError = focusBlockDiagnosis?.error ?? wait.error;
      return {
        ...started,
        status: wait.status,
        timedOut: wait.timedOut,
        aborted: wait.aborted,
        ...(effectiveError ? { error: effectiveError } : {}),
        ...(focusBlockDiagnosis ? { focusBlockDiagnosis, nextHint: focusBlockDiagnosis.nextHint } : {}),
      };
    },
    stopRun: (runId) => controller.cancel(runId),
    inspectAcceptance: async (input) => {
      const topology = controller.graphLoad(input.graphId);
      if (input.nodeUid !== undefined && topology.nodes?.[input.nodeUid] === undefined) {
        throw new ResourceNotFoundError("node", input.nodeUid);
      }
      const targetNodes = input.nodeUid ? [topology.nodes[input.nodeUid]!] : Object.values(topology.nodes ?? {});
      const declaredSet = new Set<string>();
      for (const node of targetNodes) {
        try {
          const cfg = prefabs.resolveInstance(node) as unknown as Record<string, unknown>;
          for (const crit of extractDeclaredAcceptance(cfg)) declaredSet.add(crit);
        } catch {
          /* 解析失败则跳过 */
        }
      }
      const declared = [...declaredSet];
      const runs = controller.runList().filter((r) => r.graphId === input.graphId);
      const runId = input.runId ?? (runs[0]?.runId as string | undefined);
      const view = runId ? await loadRunViewForGraph(input.graphId, runId) : undefined;
      const decisions = (view?.decisions ?? []).filter((d) => !input.nodeUid || d.nodeUid === input.nodeUid);
      const nodeAcceptance = input.nodeUid ? (view?.acceptanceByNode?.[input.nodeUid] ?? null) : (view?.acceptance ?? null);
      const hasCriteria = declared.length > 0;
      const verdict: "no_criteria" | "evaluated" | "not_run" = !hasCriteria ? "no_criteria" : runId ? "evaluated" : "not_run";
      return {
        graphId: input.graphId,
        nodeUid: input.nodeUid ?? null,
        runId: runId ?? null,
        hasCriteria,
        verdict,
        declared,
        decisions,
        acceptance: nodeAcceptance,
      };
    },
    compareAcceptance: async (input) => {
      const topology = controller.graphLoad(input.graphId);
      if (input.nodeUid !== undefined && topology.nodes?.[input.nodeUid] === undefined) {
        throw new ResourceNotFoundError("node", input.nodeUid);
      }
      const targetNodes = input.nodeUid ? [topology.nodes[input.nodeUid]!] : Object.values(topology.nodes ?? {});
      const declaredSet = new Set<string>();
      for (const node of targetNodes) {
        try {
          const cfg = prefabs.resolveInstance(node) as unknown as Record<string, unknown>;
          for (const crit of extractDeclaredAcceptance(cfg)) declaredSet.add(crit);
        } catch {
          /* 解析失败则跳过 */
        }
      }
      const declared = [...declaredSet];
      const runs = controller.runList().filter((r) => r.graphId === input.graphId);
      const runId = input.runId ?? (runs[0]?.runId as string | undefined);
      const view = runId ? await loadRunViewForGraph(input.graphId, runId) : undefined;
      const decisions = (view?.decisions ?? []).filter((d) => !input.nodeUid || d.nodeUid === input.nodeUid);
      const checked = (() => {
        if (!input.nodeUid) return view?.acceptance?.checked ?? [];
        const byNode = view?.acceptanceByNode?.[input.nodeUid]?.checked;
        if (Array.isArray(byNode) && byNode.length > 0) return byNode;
        const fromDecisions = decisions.flatMap((d) => d.conditions ?? []);
        if (fromDecisions.length > 0) return fromDecisions;
        if (declaredSet.size > 0) {
          return (view?.acceptance?.checked ?? []).filter((c) => declaredSet.has(c.criterion));
        }
        return [];
      })();
      const passed = checked.filter((c) => c.met === true);
      const passedSet = new Set(passed.map((c) => c.criterion));
      const failed = checked.filter((c) => c.met === false);
      const unverifiable = input.nodeUid
        ? checked.filter((c) => c.met === "unverifiable").map((c) => c.criterion)
        : (view?.acceptance?.unverifiable ?? checked.filter((c) => c.met === "unverifiable").map((c) => c.criterion));
      const rejected = decisions.filter((d) => d.verdict === "REJECT");
      const hasCriteria = declared.length > 0;
      const verdict: "passed" | "failed" | "no_criteria" | "not_run" | "unverifiable" =
        failed.length > 0 || rejected.length > 0
          ? "failed"
          : !hasCriteria
            ? "no_criteria"
            : !runId
              ? "not_run"
              : unverifiable.length > 0
                ? "unverifiable"
                : declared.every((c) => passedSet.has(c))
                  ? "passed"
                  : "failed";
      const ok = verdict === "passed";
      return {
        ok,
        verdict,
        hasCriteria,
        passedAcceptance: ok,
        runId: runId ?? null,
        declared,
        passed: [...passedSet],
        failed: failed.map((c) => ({ criterion: c.criterion, evidenceRef: c.evidenceRef })),
        unverifiable,
        rejectedDecisions: rejected.map((d) => ({ nodeUid: d.nodeUid, reason: d.reason })),
      };
    },
    startChamberTest: async (input) => {
      const started = await controller.start({
        graphId: input.graphId,
        chamberPath: input.chamberPath,
        ...(input.chamberInputs ? { chamberInputs: input.chamberInputs } : {}),
        budget: { maxUsd: input.budgetUsd ?? 1 },
        runKind: "chamber_test",
        ...(input.branchId ? { branchId: input.branchId } : {}),
      });
      if (input.waitForCompletion !== true) return started;
      const wait = await waitForRunSettlement(
        input.graphId,
        started.runId,
        clampWaitTimeoutMs(input.timeoutMs),
        input.signal,
      );
      return {
        ...started,
        status: wait.status,
        timedOut: wait.timedOut,
        aborted: wait.aborted,
        ...(wait.error ? { error: wait.error } : {}),
      };
    },
    compareRuns: async (input) => {
      const [viewA, viewB] = await Promise.all([
        loadRunViewForGraph(input.graphId, input.runIdA),
        loadRunViewForGraph(input.graphId, input.runIdB),
      ]);
      const safeDuration = (runId: string): number => {
        try {
          const m = controller.runMetrics(runId) as RunEfficiencyMetrics;
          return typeof m?.totalDurationMs === "number" ? m.totalDurationMs : 0;
        } catch {
          return 0;
        }
      };
      const durationMsA = safeDuration(input.runIdA);
      const durationMsB = safeDuration(input.runIdB);

      const mapA = new Map((viewA.nodes ?? []).map((n) => [n.nodeUid, n]));
      const mapB = new Map((viewB.nodes ?? []).map((n) => [n.nodeUid, n]));
      const allUids = [...new Set([...mapA.keys(), ...mapB.keys()])].sort();

      const nodeComparisons = allUids.map((uid) => {
        const a = mapA.get(uid);
        const b = mapB.get(uid);
        const costA = a?.costUsd ?? 0;
        const costB = b?.costUsd ?? 0;
        const changed =
          a?.status !== b?.status || a?.lastVerdict !== b?.lastVerdict || Math.abs(costB - costA) > 1e-6;
        return {
          nodeUid: uid,
          statusA: a?.status ?? null,
          statusB: b?.status ?? null,
          verdictA: a?.lastVerdict ?? null,
          verdictB: b?.lastVerdict ?? null,
          costUsdA: round4(costA),
          costUsdB: round4(costB),
          costDeltaUsd: round4(costB - costA),
          changed,
        };
      });

      const totalCostA = viewA.costSummary?.totalUsd ?? 0;
      const totalCostB = viewB.costSummary?.totalUsd ?? 0;
      const artifactCountA = (viewA.artifacts ?? []).length;
      const artifactCountB = (viewB.artifacts ?? []).length;

      const summarizeAcc = (acc: typeof viewA.acceptance) => {
        const declaredCount = acc?.declared?.length ?? 0;
        const passedCount = (acc?.checked ?? []).filter((c) => c.met === true).length;
        const failedCount = (acc?.checked ?? []).filter((c) => c.met === false).length;
        const allPassed = declaredCount > 0 && failedCount === 0 && passedCount >= declaredCount;
        return { declaredCount, passedCount, failedCount, allPassed };
      };
      const acceptanceA = summarizeAcc(viewA.acceptance);
      const acceptanceB = summarizeAcc(viewB.acceptance);

      return {
        graphId: input.graphId,
        runIdA: input.runIdA,
        runIdB: input.runIdB,
        statusA: viewA.status,
        statusB: viewB.status,
        totalCostUsdA: round4(totalCostA),
        totalCostUsdB: round4(totalCostB),
        costDeltaUsd: round4(totalCostB - totalCostA),
        durationMsA,
        durationMsB,
        durationDeltaMs: durationMsB - durationMsA,
        artifactCountA,
        artifactCountB,
        artifactCountDelta: artifactCountB - artifactCountA,
        acceptanceA,
        acceptanceB,
        acceptanceChanged: acceptanceA.allPassed !== acceptanceB.allPassed || acceptanceA.passedCount !== acceptanceB.passedCount,
        changedNodeCount: nodeComparisons.filter((n) => n.changed).length,
        nodes: nodeComparisons,
      };
    },
    inspectRunMetrics: async (input) => {
      const graphRuns = controller
        .runList()
        .filter((r) => r.graphId === input.graphId || r.rootGraphId === input.graphId)
        .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0));
      const targetRunId = input.runId ?? (graphRuns[0]?.runId as string | undefined);
      if (!targetRunId) {
        return {
          graphId: input.graphId,
          runId: null,
          hasRun: false,
          topSlowestNodes: [],
          hints: ["当前图尚无运行记录"],
        };
      }
      await loadRunViewForGraph(input.graphId, targetRunId);
      const metrics = controller.runMetrics(targetRunId) as RunEfficiencyMetrics;
      const topSlowestNodes = [...(metrics.spans ?? [])]
        .sort((a, b) => b.durationMs - a.durationMs)
        .slice(0, 5)
        .map((s) => ({
          nodeUid: s.nodeUid,
          entry: s.entry,
          kind: s.kind,
          durationMs: s.durationMs,
          costUsd: s.costUsd,
          status: s.status,
        }));

      const hints: string[] = [];
      if (metrics.rejectRounds >= 2) {
        hints.push(
          `检测到 ${metrics.rejectRounds} 轮打回（REJECT），建议收紧上游节点提示词或将常见失误沉淀为知识节点 avoidRule`,
        );
      }
      if (metrics.totalTokens > 0 && metrics.cacheReadRatio < 0.2) {
        hints.push(
          `提示词缓存命中率偏低（${Math.round(metrics.cacheReadRatio * 100)}%），建议稳定节点 system prompt 与共享上下文前缀`,
        );
      }
      if (metrics.totalNodesExecuted >= 3 && metrics.parallelSpeedup <= 1.15 && metrics.totalDurationMs > 0) {
        hints.push(
          `并行加速比仅 ${metrics.parallelSpeedup}x（存在串行瓶颈），可检查无数据依赖的节点并改为并行分支`,
        );
      }
      const slowest = topSlowestNodes[0];
      if (slowest && metrics.totalDurationMs > 0 && slowest.durationMs / metrics.totalDurationMs >= 0.6) {
        const pct = Math.round((slowest.durationMs / metrics.totalDurationMs) * 100);
        hints.push(`节点 ${slowest.nodeUid} 占总耗时 ${pct}%（${slowest.durationMs}ms），是当前关键路径主瓶颈`);
      }

      return {
        ...metrics,
        graphId: input.graphId,
        hasRun: true,
        topSlowestNodes,
        hints,
      };
    },
  };
}
