/**
 * @calcite/runtime v2 —— 检查点无损恢复循环（v1/v2 快照兼容）。
 */
import {
  redactErrorSecrets,
  type ExecutionPlanV2,
  type MediaAttachment,
  type PartialExecPlan,
  type PendingPayloadSnapshot,
  type RunFinalReason,
  type RunInvocation,
  type RuntimeNodeStatus,
  type RuntimeStateSnapshot,
  type StaleState,
} from "@calcite/contract";
import { StalenessEngine } from "@calcite/archive";
import { compileGraphV2 } from "@calcite/graph";
import {
  drainPendingSignals,
  hasActiveSustainedNodes,
  listSustainedUids,
  stopCompanionSustainedServices,
} from "./persistent-loop.ts";
import { collectReady, finalizeUndemanded, initializeNodes, resolveFinalOutcome } from "./scheduler-loop.ts";
import {
  RunExecutionBudget,
  type NodeRT,
  type RuntimeReportV2,
  type RuntimeV2Host,
} from "./types.ts";
import { executeBatch } from "./worktree-batch.ts";

function toRuntimeStatus(state: "idle" | "running" | "complete" | "failed"): RuntimeNodeStatus {
  if (state === "complete") return "complete";
  if (state === "failed") return "failed";
  if (state === "running") return "running";
  return "idle";
}

export async function resumeFromCheckpointImpl(
host: RuntimeV2Host,
  inv: RunInvocation,
  checkpoint: RuntimeStateSnapshot & { seq?: number },
): Promise<RuntimeReportV2> {
  if (host.started) throw new Error("MessageFlowRuntimeV2 实例只能运行一次");
  host.started = true;
  host.graphId = inv.graphId;
  host.branchId = inv.branchId;
  host.runGoal = inv.goal;
  host.triggerContext = inv.triggerContext;
  host.runId = host.deps.runId ?? `resume-${host.now().toString(36)}`;
  host.plan = host.applyExposedParamsToPlan(
    compileGraphV2(host.deps.topology, host.deps.prefabs),
  );
  if (host.plan.graphId !== inv.graphId) throw new Error("恢复图与运行图不一致");

  // W21-1：恢复预算累计、起始时间与续跑追加额度。
  host.budget = inv.budget ?? host.plan.defaultBudget;
  if (checkpoint.budget) {
    host.totalUsd = Number.isFinite(checkpoint.budget.totalUsd) ? checkpoint.budget.totalUsd : 0;
    host.totalTokens = Number.isFinite(checkpoint.budget.totalTokens) ? checkpoint.budget.totalTokens : 0;
    host.extraBudgetUsd = Number.isFinite(checkpoint.budget.extraBudgetUsd)
      ? checkpoint.budget.extraBudgetUsd
      : 0;
    host.runStartedAt =
      typeof checkpoint.budget.startedAt === "number" && checkpoint.budget.startedAt > 0
        ? checkpoint.budget.startedAt
        : host.now();
    host.accumulatedActiveMs =
      typeof checkpoint.budget.elapsedMs === "number" && Number.isFinite(checkpoint.budget.elapsedMs) && checkpoint.budget.elapsedMs >= 0
        ? checkpoint.budget.elapsedMs
        : 0;
    host.extraDurationMs =
      typeof checkpoint.budget.extraDurationMs === "number" && Number.isFinite(checkpoint.budget.extraDurationMs) && checkpoint.budget.extraDurationMs >= 0
        ? checkpoint.budget.extraDurationMs
        : 0;
    host.extraTotalTokens =
      typeof checkpoint.budget.extraTotalTokens === "number" && Number.isFinite(checkpoint.budget.extraTotalTokens) && checkpoint.budget.extraTotalTokens >= 0
        ? checkpoint.budget.extraTotalTokens
        : 0;
  } else {
    host.runStartedAt = host.now();
    host.accumulatedActiveMs = 0;
    host.extraDurationMs = 0;
    host.extraTotalTokens = 0;
  }
  // W21-R4 P1-3：重启续跑本身代表人工批准继续，若上次正因 maxDurationMs/maxTotalTokens 熔断，自动按当前值+原上限放宽一轮。
  if (host.budget?.maxDurationMs !== undefined) {
    const limit = host.budget.maxDurationMs + host.extraDurationMs;
    if (host.accumulatedActiveMs > limit) {
      host.extraDurationMs = host.accumulatedActiveMs - host.budget.maxDurationMs + host.budget.maxDurationMs;
    }
  }
  if (host.budget?.maxTotalTokens !== undefined) {
    const limit = host.budget.maxTotalTokens + host.extraTotalTokens;
    if (host.totalTokens > limit) {
      host.extraTotalTokens = host.totalTokens - host.budget.maxTotalTokens + host.budget.maxTotalTokens;
    }
  }
  host.activeSegmentStartedAt = host.now();
  const resumeLimits = host.deps.limits;
  const resumeBudget = new RunExecutionBudget({
    ...(resumeLimits?.maxToolCalls !== undefined ? { maxToolCalls: resumeLimits.maxToolCalls } : {}),
    ...(resumeLimits?.maxWallClockMs !== undefined ? { maxWallClockMs: resumeLimits.maxWallClockMs } : {}),
    ...(resumeLimits?.wrapUpMs !== undefined ? { wrapUpMs: resumeLimits.wrapUpMs } : {}),
    now: host.now,
    startedAt: host.now(),
  });
  host.runBudget = resumeBudget.enabled ? resumeBudget : undefined;
  host.budgetEventEmitted = false;
  host.budgetedExecutors = host.attachRunBudget(host.deps.executors);
  host.armRunBudgetBackstop();
  if (inv.grantExtraBudgetUsd !== undefined) {
    if (!Number.isFinite(inv.grantExtraBudgetUsd) || inv.grantExtraBudgetUsd < 0) {
      throw new Error(`grantExtraBudgetUsd 必须是非负有限数：${String(inv.grantExtraBudgetUsd)}`);
    }
    host.extraBudgetUsd += inv.grantExtraBudgetUsd;
  }

  const prefabVersions: Record<string, number> = {};
  for (const node of Object.values(host.plan.nodes)) {
    if (node.prefabId === undefined) continue;
    const prefab = host.deps.prefabs.get(node.prefabId);
    if (prefab !== undefined) prefabVersions[node.prefabId] = prefab.version;
  }
  host.staleness = StalenessEngine.evaluate(host.plan, host.archive, host.graphId, host.branchId, { prefabVersions });

  const savedPartial = checkpoint.partialPlan as PartialExecPlan | undefined;
  if (
    savedPartial &&
    typeof savedPartial === "object" &&
    Array.isArray(savedPartial.nodesToExecute) &&
    Array.isArray(savedPartial.nodesReusedFromSlot) &&
    Array.isArray(savedPartial.nodesPruned)
  ) {
    host.partial = savedPartial;
  } else {
    host.partial = StalenessEngine.planPartialExecution(
      host.plan,
      host.staleness,
      host.partialTargetForRun(inv.target),
      host.archive,
      host.graphId,
      host.branchId,
    );
  }
  host.reconcileTaskCache();
  host.seq = typeof checkpoint.seq === "number" ? checkpoint.seq : 0;
  if (checkpoint.returnCounts && typeof checkpoint.returnCounts === "object") {
    for (const [edgeId, count] of Object.entries(checkpoint.returnCounts)) {
      if (typeof count === "number" && Number.isFinite(count) && count >= 0) {
        host.returnCounts[edgeId] = Math.floor(count);
      }
    }
  }

  // W21-1：修复 host.outputs 未恢复的 Bug（此前仅赋值给局部变量）。
  host.outputs = { ...(checkpoint.outputs ?? {}) };
  const nodeOutputs = checkpoint.nodeOutputs ?? {};
  const prunedSet = new Set(host.partial.nodesPruned);
  const reuseSet = new Set(host.partial.nodesReusedFromSlot);
  const executeSet = new Set(host.partial.nodesToExecute);
  const exclusive = new Set<string>();
  for (const list of Object.values(host.plan.exclusiveBranchNodes)) {
    for (const uid of list) exclusive.add(uid);
  }

  for (const uid of host.plan.topoOrder) {
    const node = host.plan.nodes[uid];
    if (!node) continue;
    const ns = checkpoint.nodeState?.[uid];
    const rawStatus: RuntimeNodeStatus =
      ns?.runtimeStatus ??
      (ns ? toRuntimeStatus(ns.state) : prunedSet.has(uid) ? "pruned" : "idle");
    // 崩溃时在途的 running / waiting 归一化为 idle 以重新调度（Gate 节点通过 W21-3 幂等回放裁决）。
    let status: RuntimeNodeStatus =
      rawStatus === "running" || rawStatus === "waiting" ? "idle" : rawStatus;
    if (ns?.runtimeStatus === undefined && prunedSet.has(uid) && status === "idle") {
      status = "pruned";
    }

    let demanded: boolean;
    if (typeof ns?.demanded === "boolean") {
      demanded = ns.demanded;
    } else {
      // N-1 旧检查点兼容推断：严禁使用 ns.state !== "idle"（会把未执行下游全部饿死）。
      const inRun = executeSet.has(uid) || reuseSet.has(uid);
      const errorOnlyIncoming =
        node.incoming.length > 0 &&
        node.incoming.every((edgeId) => host.plan.edges[edgeId]?.kind === "error");
      const hasArrivedPending = ns !== undefined && Object.keys(ns.pending ?? {}).length > 0;
      const isExclusiveUnreached =
        exclusive.has(uid) && status === "idle" && !hasArrivedPending && !reuseSet.has(uid);
      const isErrorOnlyUnreached = errorOnlyIncoming && status === "idle" && !hasArrivedPending;
      demanded =
        inRun &&
        status !== "pruned" &&
        status !== "skipped" &&
        !isExclusiveUnreached &&
        !isErrorOnlyUnreached;
    }
    if (status === "pruned") demanded = false;

    // 未完成/崩溃在途节点的 entryCount 须收敛至留档已完成序号，确保重启重进同槽位 entry 严格对齐（供 W21-3 Gate 幂等回放）。
    const priorArchiveEntry = host.archive.getSlotMeta(host.graphId, host.branchId, uid).latestEntry ?? 0;
    const restoredEntryCount =
      status === "idle" ? Math.min(ns?.entry ?? 0, priorArchiveEntry) : (ns?.entry ?? 0);

    const savedExecutorState =
      ns?.executorState !== undefined
        ? structuredClone(ns.executorState)
        : checkpoint.executorStates?.[uid] !== undefined
          ? structuredClone(checkpoint.executorStates[uid])
          : undefined;
    const rt: NodeRT = {
      plan: node,
      status,
      pending: new Map(),
      deadIncoming: new Set(ns?.deadIncoming ?? []),
      demanded,
      forceReady: ns?.forceReady === true,
      rejectCount: ns?.rejectCount ?? 0,
      lastRejectReason: ns?.lastRejectReason,
      lastOriginalInput: ns?.lastOriginalInput ?? "",
      lastProducedOutput: ns?.lastProducedOutput ?? nodeOutputs[uid] ?? host.outputs[uid],
      pinSuspended: ns?.pinSuspended === true,
      suppliedEdges: { ...(ns?.suppliedEdges ?? {}) },
      entryCount: restoredEntryCount,
      quotaAccepted: [],
      ...(savedExecutorState !== undefined
        ? { executorState: savedExecutorState, pendingExecutorRestore: structuredClone(savedExecutorState) }
        : {}),
    };
    if (ns?.pendingPayloads && Object.keys(ns.pendingPayloads).length > 0) {
      for (const [edgeId, payload] of Object.entries(ns.pendingPayloads)) {
        const edge = host.plan.edges[edgeId];
        if (!edge) continue;
        rt.pending.set(edgeId, {
          fromNodeUid: payload.fromNodeUid ?? edge.from,
          fromEntry: typeof payload.fromEntry === "number" ? payload.fromEntry : 0,
          edgeKind: payload.edgeKind ?? edge.kind,
          content: payload.content,
          ...(Array.isArray(payload.attachments) && payload.attachments.length > 0
            ? { attachments: payload.attachments as MediaAttachment[] }
            : {}),
        });
      }
    } else if (ns?.pending) {
      for (const [edgeId, content] of Object.entries(ns.pending)) {
        const edge = host.plan.edges[edgeId];
        if (!edge) continue;
        rt.pending.set(edgeId, {
          fromNodeUid: edge.from,
          fromEntry: host.nodes.get(edge.from)?.entryCount ?? 0,
          edgeKind: edge.kind,
          content,
        });
      }
    }
    host.nodes.set(uid, rt);
  }

  // N-1 旧快照未保存 deadIncoming 时，补齐 pruned/skipped 节点的死边传播。
  if (checkpoint.checkpointVersion !== 2) {
    for (const rt of host.nodes.values()) {
      if (rt.status === "pruned" || rt.status === "skipped") {
        host.propagateDead(rt);
      }
    }
  }

  // 用已完成上游产出补齐待投递边（崩溃前已投递但旧快照未记录的情况；优先读取 nodeOutputs / lastProducedOutput）。
  for (const uid of host.plan.topoOrder) {
    const rt = host.nodes.get(uid);
    if (!rt || rt.status !== "idle") continue;
    // v2 无损检查点对已进入过或由 return 强制唤醒的节点已精确记录待投递载荷，禁止重复回灌已消费上游。
    if (checkpoint.checkpointVersion === 2 && (rt.forceReady || rt.entryCount > 0)) continue;
    for (const edgeId of host.plan.nodes[uid]!.incoming) {
      const edge = host.plan.edges[edgeId];
      if (!edge || !edge.enabled || edge.kind === "reject" || edge.kind === "error" || edge.kind === "return") {
        continue;
      }
      if (rt.deadIncoming.has(edgeId) || rt.pending.has(edgeId)) continue;
      // v2 无损检查点已精确保存所有条件边载荷；避免误把未命中/已重置的 conditional 边重新投递。
      if (edge.kind === "conditional" && (checkpoint.checkpointVersion === 2 || !rt.demanded)) continue;
      const fromRt = host.nodes.get(edge.from);
      if (!fromRt || fromRt.status !== "complete") continue;
      const content = nodeOutputs[edge.from] ?? fromRt.lastProducedOutput ?? host.outputs[edge.from];
      if (content !== undefined) {
        rt.pending.set(edgeId, {
          fromNodeUid: edge.from,
          fromEntry: fromRt.entryCount,
          edgeKind: edge.kind,
          content,
        });
      }
    }
  }

  host.status = "running";
  host.events.length = 0;
  host.emit("run_resumed", undefined, undefined, {
    runId: host.runId,
    seq: host.seq,
    ...(inv.grantExtraBudgetUsd !== undefined && inv.grantExtraBudgetUsd > 0
      ? { grantExtraBudgetUsd: inv.grantExtraBudgetUsd }
      : {}),
  });
  host.flushTaskKeyDemotions();
  if (inv.grantExtraBudgetUsd !== undefined && inv.grantExtraBudgetUsd > 0) {
    host.publishCheckpoint("running");
  }

  const oneshotOnly = inv.oneshotOnly === true || host.deps.managedRun === true;
  const hasContinuousEdge = Object.values(host.plan.edges).some(
    (e) => e.enabled && e.kind === "return" && e.returnPolicy?.continuous === true,
  );
  const maxSteps = host.effectiveMaxSteps;
  let guard = 0;
  while (!host.cancelled) {
    const canStayAlive =
      !oneshotOnly && (hasActiveSustainedNodes(host) || hasContinuousEdge);
    if (!canStayAlive && guard >= maxSteps) break;
    guard += 1;
    await host.awaitPauseIfNeeded();
    if (host.cancelled) break;
    await drainPendingSignals(host);
    if (host.cancelled) break;
    const ready = collectReady(host);
    if (ready.length > 0) {
      const limit = host.deps.scheduler?.limit ?? host.deps.maxConcurrent ?? 0;
      const batch = limit > 0 ? ready.slice(0, limit) : ready;
      await executeBatch(host, batch);
      host.publishCheckpoint();
      if (host.getCurrentStatus() === "failed" && !hasActiveSustainedNodes(host)) break;
      continue;
    }
    if (host.signalQueue.length > 0) continue;
    const sustainedActive = hasActiveSustainedNodes(host);
    if ((!oneshotOnly && sustainedActive) || host.hasPendingCooldownTimers()) {
      if (!oneshotOnly && sustainedActive) {
        host.emit("run_sustained_idle", undefined, undefined, {
          activeServices: listSustainedUids(host),
        });
      }
      await host.waitForNextSignal();
      continue;
    }
    break;
  }

  host.clearCooldownTimers();
  await stopCompanionSustainedServices(
    host,
    host.cancelled ? (host.cancelReason ?? "cancelled") : "run_completed",
  );

  finalizeUndemanded(host);
  const outcome = resolveFinalOutcome(host);
  const finalStatus = outcome.status;
  host.status = finalStatus;
  const exhaustion = host.runBudget?.exhausted();
  const budgetOutcome = exhaustion
    ? {
        ...exhaustion,
        action: (finalStatus === "completed" ? "wrapped_up" : "failed") as "wrapped_up" | "failed",
      }
    : undefined;
  if (budgetOutcome) {
    // 先前的 "stopped" 事件只表示已熔断；终态再写一条带最终处置（收束成功/失败）的事件。
    host.budgetEventEmitted = false;
    host.emitBudgetExhausted(budgetOutcome.action, exhaustion!);
  }
  const finalReason: RunFinalReason =
    budgetOutcome?.action === "failed" && outcome.finalReason === "node_failed"
      ? "budget_exceeded"
      : outcome.finalReason;
  host.clearRunBudgetBackstop();
  host.emit("run_ended", undefined, undefined, {
    status: finalStatus,
    finalReason,
    demandedSinks: outcome.demandedSinks,
    completedSinks: outcome.completedSinks,
    runId: host.runId,
    ...(budgetOutcome ? { budgetExhausted: budgetOutcome } : {}),
  });
  // W20-2：终态检查点与 run_ended 同步，避免 state.json 停在 running。
  host.publishCheckpoint();
  for (const executor of host.executors.values()) {
    try { executor.dispose(); } catch { /* ignore */ }
  }
  host.executors.clear();
  return {
    graphId: host.plan.graphId,
    status: finalStatus,
    finalReason,
    demandedSinks: outcome.demandedSinks,
    completedSinks: outcome.completedSinks,
    events: host.events.slice(),
    outputs: { ...host.outputs },
    loops: Object.fromEntries([...host.nodes].map(([uid, rt]) => [uid, rt.rejectCount])),
    runId: host.runId,
    branchId: host.branchId,
    nodeStatuses: host.getNodeStatuses(),
    partialPlan: host.partial,
    staleness: host.staleness,
    ...(budgetOutcome ? { budgetExhausted: budgetOutcome } : {}),
  };
}

export function buildCheckpointSnapshot(
  params: {
    nodes: Map<string, NodeRT>;
    status: RuntimeStateSnapshot["status"];
    outputs: Record<string, string>;
    totalUsd: number;
    totalTokens: number;
    extraBudgetUsd: number;
    runStartedAt: number;
    elapsedMs: number;
    extraDurationMs: number;
    extraTotalTokens?: number;
    partial: PartialExecPlan;
    returnCounts: Record<string, number>;
  },
): RuntimeStateSnapshot {
  const nodeState: RuntimeStateSnapshot["nodeState"] = {};
  const nodeOutputs: Record<string, string> = {};
  const executorStates: Record<string, unknown> = {};
  for (const [uid, rt] of params.nodes) {
    const state: RuntimeStateSnapshot["nodeState"][string]["state"] =
      rt.status === "complete"
        ? "complete"
        : rt.status === "failed"
          ? "failed"
          : rt.status === "running"
            ? "running"
            : "idle";
    const pendingPayloads: Record<string, PendingPayloadSnapshot> = {};
    for (const [edgeId, payload] of rt.pending) {
      pendingPayloads[edgeId] = {
        fromNodeUid: payload.fromNodeUid,
        fromEntry: payload.fromEntry,
        edgeKind: payload.edgeKind,
        content: payload.content,
        ...(payload.attachments && payload.attachments.length > 0
          ? { attachments: payload.attachments }
          : {}),
      };
    }
    if (rt.lastProducedOutput !== undefined) {
      nodeOutputs[uid] = rt.lastProducedOutput;
    }
    const clonedExecState =
      rt.executorState !== undefined ? structuredClone(rt.executorState) : undefined;
    if (clonedExecState !== undefined) {
      executorStates[uid] = clonedExecState;
    }
    nodeState[uid] = {
      state,
      runtimeStatus: rt.status,
      demanded: rt.demanded,
      entry: rt.entryCount,
      rejectCount: rt.rejectCount,
      pending: Object.fromEntries(
        [...rt.pending].map(([edgeId, payload]) => [edgeId, payload.content]),
      ),
      pendingPayloads,
      deadIncoming: [...rt.deadIncoming],
      forceReady: rt.forceReady,
      ...(rt.lastRejectReason !== undefined ? { lastRejectReason: rt.lastRejectReason } : {}),
      ...(rt.lastOriginalInput.length > 0 ? { lastOriginalInput: rt.lastOriginalInput } : {}),
      ...(rt.lastProducedOutput !== undefined ? { lastProducedOutput: rt.lastProducedOutput } : {}),
      pinSuspended: rt.pinSuspended,
      suppliedEdges: { ...rt.suppliedEdges },
      ...(clonedExecState !== undefined ? { executorState: clonedExecState } : {}),
    };
  }
  return {
    checkpointVersion: 2,
    status: params.status,
    nodeState,
    loops: Object.fromEntries([...params.nodes].map(([uid, rt]) => [uid, rt.rejectCount])),
    outputs: { ...params.outputs },
    budget: {
      totalUsd: params.totalUsd,
      totalTokens: params.totalTokens,
      extraBudgetUsd: params.extraBudgetUsd,
      startedAt: params.runStartedAt,
      elapsedMs: params.elapsedMs,
      ...(params.extraDurationMs > 0 ? { extraDurationMs: params.extraDurationMs } : {}),
      ...(typeof params.extraTotalTokens === "number" && params.extraTotalTokens > 0
        ? { extraTotalTokens: params.extraTotalTokens }
        : {}),
    },
    partialPlan: params.partial,
    nodeOutputs,
    ...(Object.keys(params.returnCounts).length > 0 ? { returnCounts: { ...params.returnCounts } } : {}),
    ...(Object.keys(executorStates).length > 0 ? { executorStates } : {}),
  };
}

const REDACTED_EVENT_TYPES = new Set([
  "node_failed",
  "run_failed",
  "run_ended",
  "node_error_routed",
  "vcs_worktree_unavailable",
  "node_rejected",
]);

export function redactRuntimeEventData(
  type: string,
  data?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!data || !REDACTED_EVENT_TYPES.has(type)) return data;
  let changed = false;
  let cloned: Record<string, unknown> | undefined;
  for (const key of ["error", "reason", "message"] as const) {
    const val = data[key];
    if (typeof val === "string") {
      const redacted = redactErrorSecrets(val);
      if (redacted !== val) {
        if (!cloned) cloned = { ...data };
        cloned[key] = redacted;
        changed = true;
      }
    }
  }
  return changed && cloned ? cloned : data;
}

/** 降级任务缓存键失配的复用节点及其复用下游，防止跨步骤串档命中。 */
export function demoteMismatchedReuseNodes(
  plan: ExecutionPlanV2,
  partial: PartialExecPlan,
  staleness: Record<string, StaleState>,
  shouldDemote: (uid: string) => boolean,
): Set<string> {
  const reuse = new Set(partial.nodesReusedFromSlot);
  const execute = new Set(partial.nodesToExecute);
  const pruned = new Set(partial.nodesPruned);
  const demoted = new Set<string>();
  const demote = (uid: string): void => {
    if (!reuse.has(uid) || staleness[uid]?.status === "pinned") return;
    reuse.delete(uid);
    if (!pruned.has(uid)) execute.add(uid);
    demoted.add(uid);
  };
  for (const uid of [...reuse]) {
    if (shouldDemote(uid)) demote(uid);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const uid of [...reuse]) {
      const incoming = plan.nodes[uid]?.incoming ?? [];
      if (!incoming.some((edgeId) => {
        const from = plan.edges[edgeId]?.from;
        return from !== undefined && demoted.has(from);
      })) continue;
      demote(uid);
      changed = true;
    }
  }
  if (demoted.size > 0) {
    partial.nodesToExecute = plan.topoOrder.filter((uid) => execute.has(uid) && !pruned.has(uid));
    partial.nodesReusedFromSlot = plan.topoOrder.filter((uid) => reuse.has(uid));
  }
  return demoted;
}
