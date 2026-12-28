/**
 * Runtime lifecycle coordinator for ephemeral worker steps (`EphemeralManagedRun`).
 *
 * Bridges `host-recovery.ts` (`reconcile`) with `Workspace.executeEphemeralStep`:
 * - Resolves `upstreamRunIds` from `step.needs` + active unlanded worktree leases
 * - Mounts read-only Mission Knowledge Rack & live `constraints.md` excerpt
 * - Executes ephemeral worker without mutating `GraphTopologyDef`
 * - Persists output into `SlotArchiveStore` under `nodeUid = workerId` (so `reviewStep` / `report` / proofs work identically)
 * - Updates `EphemeralWorkerPool` status and notifies `onGovernanceChanged` on completion.
 */
import { canonicalJson, sha256Hex, type Governance as G, type SlotEntryRecord } from "@calcite/contract";
import {
  ephemeralStatePathFor,
  type EphemeralWorkerPool,
  type PersistedEphemeralRunRecord,
} from "../ephemeral-pool.ts";
import { actionRunId, collectSubtreeOrderIds, resolveUpstreamWorktreeRuns } from "../managed-run.ts";
import type { UpstreamArtifactSeed, VerificationEvidence } from "../mechanical-assurance.ts";
import { getMissionCabinetView, rootOrderIdFor } from "../mission-vault.ts";
import type { Projection } from "../store.ts";
import type { GovernanceWorktreePool } from "../worktree-pool.ts";
import type {
  EphemeralManagedRun,
  EphemeralStepExecutionInput,
  EphemeralStepExecutionResult,
  HostQueriesApi,
  HostRuntimeContext,
} from "./host-types.ts";

export function isEphemeralRunRequest(req: G.ManagedRun): req is EphemeralManagedRun & {
  ephemeral: NonNullable<EphemeralManagedRun["ephemeral"]>;
} {
  const ext = req as EphemeralManagedRun;
  return Boolean(ext.ephemeral && typeof ext.ephemeral.workerId === "string" && ext.ephemeral.workerId.trim());
}

/**
 * Resolve unlanded upstream worktree `runId`s for `(orderId, stepId)` using `@worktree-stack`'s
 * canonical transitive dependency + same-order resolver.
 */
export function resolveUpstreamWorktreeRunIds(
  snapshot: Pick<Projection, "orders">,
  orderId: string,
  stepId: string,
  pool: GovernanceWorktreePool | undefined,
): { upstreamRunIds: string[]; orderIds: string[] } {
  return resolveUpstreamWorktreeRuns(snapshot, orderId, stepId, pool);
}

interface EphemeralRunRecord {
  runId: string;
  effectId: string;
  workerId: string;
  state: "running" | "ended";
  promise: Promise<void>;
  result?: EphemeralStepExecutionResult;
  error?: string;
}

export interface ReconcileInterruptedEphemeralResult {
  promotedToEnded: PersistedEphemeralRunRecord[];
  markedInterrupted: PersistedEphemeralRunRecord[];
  resetWorkers: number;
}

/**
 * GV-3: Reconcile persisted ephemeral run records loaded from `ephemeral-state.json` after boot/crash.
 * - Any run still marked `"running"` that already wrote a slot archive entry is promoted to `"ended"`.
 * - Any run still marked `"running"` with no archived entry is marked `"interrupted"` so `lookup()`
 *   reports `"unknown"` instead of `"not_started"`, preventing blind duplicate worker respawning.
 */
export function reconcileInterruptedEphemeralRuns(input: {
  ephemeralPool: EphemeralWorkerPool;
  archivedEntryExists: (workerId: string, runId: string) => boolean;
  now: () => number;
}): ReconcileInterruptedEphemeralResult {
  const { ephemeralPool, archivedEntryExists, now } = input;
  const promotedToEnded: PersistedEphemeralRunRecord[] = [];
  const markedInterrupted: PersistedEphemeralRunRecord[] = [];
  const ts = now();

  for (const run of ephemeralPool.listPersistedRuns()) {
    if (run.state !== "running") continue;
    if (archivedEntryExists(run.workerId, run.runId)) {
      const updated = ephemeralPool.recordRun({
        ...run,
        state: "ended",
        updatedAt: ts,
        endedAt: ts,
      });
      const worker = ephemeralPool.get(run.workerId);
      if (worker && worker.status !== "retired") {
        ephemeralPool.updateStatus(run.workerId, { status: "done", currentTool: null });
      }
      promotedToEnded.push(updated);
    } else {
      const updated = ephemeralPool.recordRun({
        ...run,
        state: "interrupted",
        updatedAt: ts,
        endedAt: ts,
        error: "interrupted_by_crash",
      });
      const worker = ephemeralPool.get(run.workerId);
      if (worker && worker.status === "working") {
        ephemeralPool.updateStatus(run.workerId, { status: "idle", currentTool: null });
      }
      markedInterrupted.push(updated);
    }
  }

  const resetWorkers = ephemeralPool.reconcileInterruptedWorkers().length;
  return { promotedToEnded, markedInterrupted, resetWorkers };
}

export interface HostEphemeralRunsApi {
  lookup(req: EphemeralManagedRun): G.RunLookup;
  start(
    req: EphemeralManagedRun & { ephemeral: NonNullable<EphemeralManagedRun["ephemeral"]> },
    current: G.OrderWrite,
    step: G.Step,
  ): Promise<{ runId: string; snapshotHash: string }>;
  waitForRun(runId: string): Promise<void>;
  hasRunning(runId: string): boolean;
  reconciledInterrupted(): readonly PersistedEphemeralRunRecord[];
  readonly stateFilePath?: string;
  clear(): void;
}

export function createHostEphemeralRuns(
  ctx: HostRuntimeContext,
  queries: HostQueriesApi,
  ephemeralPool: EphemeralWorkerPool,
): HostEphemeralRunsApi {
  const { workspace, domain, graphId, branchId, archive, prefabs, store, now, policyFor } = ctx;
  const byActionId = new Map<string, EphemeralRunRecord>();
  const byRunId = new Map<string, EphemeralRunRecord>();
  const interruptedByActionId = new Map<string, PersistedEphemeralRunRecord>();

  function archivedEntryExists(workerId: string, runId: string): boolean {
    try {
      return archive.listEntries(graphId, branchId, workerId).some((e) => e.runId === runId);
    } catch {
      return false;
    }
  }

  const stateFilePath = workspace.workspaceDir?.trim()
    ? ephemeralStatePathFor(workspace.workspaceDir, domain)
    : undefined;
  if (stateFilePath) {
    ephemeralPool.attachPersistence(stateFilePath);
    const reconciled = reconcileInterruptedEphemeralRuns({
      ephemeralPool,
      archivedEntryExists,
      now,
    });
    for (const run of reconciled.markedInterrupted) {
      interruptedByActionId.set(run.effectId, run);
    }
    for (const run of ephemeralPool.listPersistedRuns()) {
      if (run.state === "interrupted" && !interruptedByActionId.has(run.effectId)) {
        interruptedByActionId.set(run.effectId, run);
      }
    }
  }

  function lookup(req: EphemeralManagedRun): G.RunLookup {
    const runId = actionRunId(domain, req.actionId);
    const live = byActionId.get(req.actionId);
    if (live) {
      return {
        state: live.state,
        runId: live.runId,
        snapshotHash: sha256Hex(canonicalJson([req.actionId, live.workerId])),
      };
    }
    const workerId = req.ephemeral?.workerId ?? req.target.nodeUid;
    if (workerId && archivedEntryExists(workerId, runId)) {
      return {
        state: "ended",
        runId,
        snapshotHash: sha256Hex(canonicalJson([req.actionId, workerId])),
      };
    }
    const interrupted = interruptedByActionId.get(req.actionId) ?? ephemeralPool.getPersistedRun(req.actionId);
    if (interrupted && interrupted.state === "interrupted") {
      return {
        state: "unknown",
        reason: `临时工人运行 ${interrupted.runId}（worker=${interrupted.workerId}）在进程重启前中断，已从 ephemeral-state.json 恢复对账以避免重复派生`,
      };
    }
    return { state: "not_started" };
  }

  function isWritablePrefab(prefabId: string): boolean {
    const def = prefabs.get(prefabId);
    const toolMode = String(def?.defaults?.toolMode ?? "");
    if (toolMode === "readwrite" || toolMode === "read_write" || toolMode === "full") return true;
    if (toolMode === "readonly" || toolMode === "read_only" || toolMode === "none") return false;
    return prefabId === "builtin:engineer" || prefabId.includes("engineer") || prefabId.includes("coder");
  }

  async function persistArchiveEntry(
    req: EphemeralManagedRun & { ephemeral: NonNullable<EphemeralManagedRun["ephemeral"]> },
    runId: string,
    res: EphemeralStepExecutionResult,
  ): Promise<void> {
    const workerId = req.ephemeral.workerId;
    if (archivedEntryExists(workerId, runId)) return;
    const content = typeof res.output?.content === "string"
      ? res.output.content
      : res.error
        ? `Error: ${res.error}`
        : canonicalJson(res.output ?? {});
    const cost: SlotEntryRecord["cost"] = res.cost
      ? {
          inputTokens: Math.max(0, Math.floor(res.cost.inputTokens ?? 0)),
          outputTokens: Math.max(0, Math.floor(res.cost.outputTokens ?? 0)),
          cacheReadTokens: Math.max(0, Math.floor(res.cost.cacheReadTokens ?? 0)),
          estimatedUsd: Number.isFinite(res.cost.estimatedUsd) ? Math.max(0, res.cost.estimatedUsd!) : 0,
          durationMs: Math.max(0, Math.floor(res.cost.durationMs ?? 0)),
          model: res.cost.model?.trim() || req.ephemeral.model || "unknown",
        }
      : undefined;
    const verificationEvidence: VerificationEvidence | undefined =
      res.verificationEvidence ??
      (res.diffSummary
        ? {
            diffSummary: {
              filesChanged: [...res.diffSummary.filesChanged],
              insertions: res.diffSummary.insertions,
              deletions: res.diffSummary.deletions,
              summary: res.diffSummary.summary,
              hasChanges: res.diffSummary.hasChanges,
            },
            ...(res.assurance ? { assurance: res.assurance } : {}),
            ...(res.toolTraceIds ? { toolTraceCount: res.toolTraceIds.length } : {}),
          }
        : undefined);
    const rawOut = res.output ?? {};
    const existingSpec =
      rawOut.spec && typeof rawOut.spec === "object" && !Array.isArray(rawOut.spec)
        ? (rawOut.spec as Record<string, unknown>)
        : undefined;
    const mergedSpec =
      existingSpec || verificationEvidence
        ? { ...(existingSpec ?? {}), ...(verificationEvidence ? { verificationEvidence } : {}) }
        : undefined;
    const toolTraceIds = res.toolTraceIds ? [...res.toolTraceIds] : [];
    const artifactRefs = res.artifactRefs ? [...res.artifactRefs] : [];
    const assurance = res.assurance ?? (toolTraceIds.length > 0 || artifactRefs.length > 0 ? "correlated" : "recorded");
    await archive.recordEntry(graphId, branchId, {
      runId,
      branchId,
      nodeUid: workerId,
      timestamp: now(),
      status: res.status === "completed" ? "completed" : "failed",
      inputsByEdge: {},
      blackboardReadVersions: {},
      inputHash: sha256Hex(canonicalJson([req.orderId, req.stepId, req.guidance ?? ""])),
      configHash: sha256Hex(canonicalJson(req.ephemeral)),
      output: {
        ...rawOut,
        content,
        ...(mergedSpec ? { spec: mergedSpec } : {}),
      },
      artifactRefs,
      toolTraceIds,
      assurance,
      ...(cost ? { cost } : {}),
      ...(res.error ? { error: res.error } : {}),
    });
  }

  async function start(
    req: EphemeralManagedRun & { ephemeral: NonNullable<EphemeralManagedRun["ephemeral"]> },
    current: G.OrderWrite,
    step: G.Step,
  ): Promise<{ runId: string; snapshotHash: string }> {
    const executor = workspace.executeEphemeralStep;
    if (!executor) {
      throw new Error("当前运行环境未挂载临时工人执行器（executeEphemeralStep），无法运行临时工人步骤");
    }
    const existing = byActionId.get(req.actionId);
    const snapshotHash = sha256Hex(canonicalJson([req.actionId, req.ephemeral.workerId]));
    if (existing) return { runId: existing.runId, snapshotHash };

    const s = store.snapshot();
    const runId = actionRunId(domain, req.actionId);
    const workerId = req.ephemeral.workerId;
    const rootOrderId = rootOrderIdFor(s.orders, current.order.id);
    const missionView = getMissionCabinetView(workspace.vault, rootOrderId, { writable: false });
    const policy = policyFor(current.order.id);
    const allowedPrefabIds = new Set(policy?.allowedPrefabIds ?? []);
    if (!allowedPrefabIds.has(req.ephemeral.prefabId)) {
      throw new Error(`临时工人预制件「${req.ephemeral.prefabId}」未在当前订单生效策略白名单内`);
    }

    const { upstreamRunIds } = resolveUpstreamWorktreeRunIds(s, current.order.id, step.id, workspace.worktreePool);
    const upstreamArtifacts: UpstreamArtifactSeed[] = [];
    const seenArtifactPath = new Set<string>();
    for (const needId of step.needs) {
      const prior = current.steps.find((item) => item.id === needId && item.status === "accepted");
      if (prior?.execution?.kind !== "run" || !("nodeUid" in prior.assignee)) continue;
      const priorRunId = prior.execution.runId;
      const priorUid = prior.assignee.nodeUid;
      let priorEntry: SlotEntryRecord | undefined;
      try {
        priorEntry = archive.listEntries(graphId, branchId, priorUid).findLast((e) => e.runId === priorRunId);
      } catch {
        priorEntry = undefined;
      }
      const writtenAt = priorEntry?.timestamp ?? 0;
      for (const ar of priorEntry?.artifactRefs ?? []) {
        if (seenArtifactPath.has(ar.path)) continue;
        seenArtifactPath.add(ar.path);
        upstreamArtifacts.push({ path: ar.path, version: ar.version, producerNodeUid: ar.producerNodeUid, writtenAt });
      }
      const lease = workspace.worktreePool?.getLease(priorRunId);
      for (const f of lease?.filesChanged ?? []) {
        if (seenArtifactPath.has(f)) continue;
        seenArtifactPath.add(f);
        upstreamArtifacts.push({ path: f, version: 1, producerNodeUid: priorUid, writtenAt: writtenAt || lease?.createdAt || 0 });
      }
    }
    const taskMaterials = req.references?.length ? queries.resolveReferences(s, current, req.references) : undefined;
    const expected = step.expected.trim();
    const inputs = step.needs.flatMap((id) => {
      const prior = current.steps.find((item) => item.id === id && item.status === "accepted");
      if (!prior) return [];
      const ref = prior.execution?.kind === "run"
        ? prior.execution.runId
        : prior.execution?.kind === "child"
          ? s.orders.get(prior.execution.orderId)?.order.activeReportId
          : undefined;
      return [`${id} ${prior.expected}${ref ? `（成果引用 ${ref}）` : ""}`];
    });
    const constraintsBlock = missionView?.constraintsExcerpt
      ? `权威约束卡片（${missionView.folderPath}/constraints.md，只读）：\n${missionView.constraintsExcerpt}`
      : missionView
        ? `任务知识架（只读）：${missionView.folderPath}/（brief.md / contracts.md / constraints.md）`
        : "";
    const goal = [
      expected ? `本步骤预期产出：${expected}` : "",
      req.guidance ? `指挥官本轮指导：${req.guidance}` : "",
      req.ephemeral.ownedPaths?.length ? `独占修改路径边界（仅允许修改这些路径）：${req.ephemeral.ownedPaths.join(", ")}` : "",
      constraintsBlock,
      `任务目标：${current.order.objective}`,
      inputs.length ? `已验收的前置工作：\n${inputs.join("\n")}` : "",
    ].filter(Boolean).join("\n\n");

    const writable = isWritablePrefab(req.ephemeral.prefabId);
    const workerRec = ephemeralPool.get(workerId);
    if (workerRec && workerRec.status !== "retired") {
      ephemeralPool.updateStatus(workerId, { status: "working", stepId: step.id });
    } else {
      ephemeralPool.upsertForStep({
        workerId,
        orderId: current.order.id,
        stepId: step.id,
        prefabId: req.ephemeral.prefabId,
        label: req.ephemeral.label,
        ...(req.ephemeral.model ? { model: req.ephemeral.model } : {}),
        ...(req.ephemeral.provider ? { provider: req.ephemeral.provider } : {}),
        ...(req.ephemeral.ownedPaths ? { ownedPaths: req.ephemeral.ownedPaths } : {}),
        status: "working",
        maxOrderWorkers: current.order.limits.maxNodes,
      });
    }

    const execInput: EphemeralStepExecutionInput = {
      domain,
      orderId: current.order.id,
      stepId: step.id,
      attempt: req.attempt,
      actionId: req.actionId,
      runId,
      workerId,
      spec: { ...req.ephemeral },
      goal,
      ...(req.guidance ? { guidance: req.guidance } : {}),
      ...(taskMaterials?.length ? { taskMaterials } : {}),
      ...(missionView
        ? {
            missionCabinet: {
              cabinetId: missionView.cabinetId,
              cabinetRef: missionView.cabinetRef,
              folderPath: missionView.folderPath,
              writable: false as const,
            },
          }
        : {}),
      writable,
      upstreamRunIds,
      ...(upstreamArtifacts.length > 0 ? { upstreamArtifacts } : {}),
      ...(workspace.worktreePool ? { worktreePool: workspace.worktreePool } : {}),
      ephemeralPool,
      allowedPrefabIds,
    };

    const startedAt = now();
    ephemeralPool.recordRun({
      runId,
      effectId: req.actionId,
      orderId: current.order.id,
      stepId: step.id,
      workerId,
      prefabId: req.ephemeral.prefabId,
      label: req.ephemeral.label,
      state: "running",
      startedAt,
      updatedAt: startedAt,
    });
    interruptedByActionId.delete(req.actionId);

    const record: EphemeralRunRecord = {
      runId,
      effectId: req.actionId,
      workerId,
      state: "running",
      promise: Promise.resolve(),
    };

    record.promise = (async () => {
      let res: EphemeralStepExecutionResult;
      try {
        res = await executor(execInput);
      } catch (err) {
        res = {
          status: "failed",
          runId,
          output: { content: "" },
          error: err instanceof Error ? err.message : String(err),
        };
      }
      record.result = res;
      if (res.error) record.error = res.error;
      try {
        await persistArchiveEntry(req, runId, res);
      } catch {
        /* archive write error surfaced via missing entry in reconcile */
      }
      try {
        const liveWorker = ephemeralPool.get(workerId);
        if (liveWorker && liveWorker.status !== "retired") {
          ephemeralPool.updateStatus(workerId, {
            status: res.status === "completed" ? "done" : "idle",
            currentTool: null,
            ...(res.worktreePath ? { worktreePath: res.worktreePath } : {}),
          });
        }
      } catch {
        /* ignore if already retired */
      }
      const endedAt = now();
      ephemeralPool.recordRun({
        runId,
        effectId: req.actionId,
        orderId: current.order.id,
        stepId: step.id,
        workerId,
        prefabId: req.ephemeral.prefabId,
        label: req.ephemeral.label,
        state: "ended",
        startedAt,
        updatedAt: endedAt,
        endedAt,
        ...(res.worktreePath ? { worktreePath: res.worktreePath } : {}),
        ...(res.error ? { error: res.error } : {}),
      });
      if (workspace.worktreePool && (res.worktreeRunId || workspace.worktreePool.getLease(runId))) {
        const leaseRunId = res.worktreeRunId ?? runId;
        if (res.status === "completed") workspace.worktreePool.markCompleted(leaseRunId);
        const snapNow = store.snapshot();
        const subtreeIds = collectSubtreeOrderIds(snapNow, rootOrderIdFor(snapNow.orders, current.order.id));
        await workspace.worktreePool.collectOrderDiffSummary(subtreeIds).catch(() => undefined);
      }
      record.state = "ended";
      try {
        const snap = store.snapshot();
        workspace.onGovernanceChanged?.({
          rootGraphId: domain.rootGraphId,
          branchId: domain.branchId,
          seq: snap.receipts.size,
          orderId: current.order.id,
          revision: snap.orders.get(current.order.id)?.order.revision ?? current.order.revision,
        });
      } catch {
        /* ignore notification errors */
      }
    })();

    byActionId.set(req.actionId, record);
    byRunId.set(runId, record);
    return { runId, snapshotHash };
  }

  async function waitForRun(runId: string): Promise<void> {
    const rec = byRunId.get(runId);
    if (rec) await rec.promise;
  }

  function hasRunning(runId: string): boolean {
    return byRunId.get(runId)?.state === "running";
  }

  function reconciledInterrupted(): readonly PersistedEphemeralRunRecord[] {
    return [...interruptedByActionId.values()].map((r) => structuredClone(r));
  }

  function clear(): void {
    byActionId.clear();
    byRunId.clear();
    interruptedByActionId.clear();
  }

  return {
    lookup,
    start,
    waitForRun,
    hasRunning,
    reconciledInterrupted,
    ...(stateFilePath ? { stateFilePath } : {}),
    clear,
  };
}
