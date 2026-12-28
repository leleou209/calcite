import {
  canonicalDeepEqual,
  canonicalJson,
  sha256Hex,
  type Governance as G,
} from "@calcite/contract";
import {
  authorityDigest,
  createScopeKernel,
  GraphOpError,
  memberAddress,
  type GraphEditor,
} from "@calcite/graph";
import { openEffects, graphRef, type ApplyChecked, type ApplyOutcome, type EffectCode } from "../effects.ts";
import {
  EphemeralWorkerPool,
  type EphemeralWorkerPatch,
  type EphemeralWorkerRecord,
  type EphemeralWorkerSpawnSpec,
} from "../ephemeral-pool.ts";
import {
  getMissionCabinetView,
  isMissionVaultRef,
  readMissionVault,
  rootOrderIdFor,
  updateMissionVault,
  type MissionCabinetView,
  type MissionVaultReadResult,
  type MissionVaultUpdateInput,
  type MissionVaultUpdateResult,
} from "../mission-vault.ts";
import { isBudgetedOrder } from "../order.ts";
import { ancestorExpired, checkAncestors, effectivePolicy, openStore } from "../store.ts";
import { Scheduler } from "../scheduler.ts";
import { createHostControl } from "./host-control.ts";
import {
  createHostEphemeralRuns,
  resolveUpstreamWorktreeRunIds,
} from "./host-ephemeral-runs.ts";
import { createHostMutations } from "./host-mutations.ts";
import { createHostPrearranged } from "./host-prearranged.ts";
import { createHostQueries } from "./host-queries.ts";
import { createHostRecovery } from "./host-recovery.ts";
import { createHostTurnRunner } from "./host-turn-runner.ts";
import type { GovernanceWorktreePool } from "../worktree-pool.ts";
import type {
  AmendOrderInput,
  AmendOrderResult,
  EphemeralStepExecutor,
  HostRuntimeContext,
  TeamTurn,
  Workspace,
} from "./host-types.ts";

export type { HostCommanderPort } from "../commander-port.ts";
export {
  EphemeralWorkerPool,
  type EphemeralWorkerPatch,
  type EphemeralWorkerRecord,
  type EphemeralWorkerSpawnSpec,
  type MissionCabinetView,
  type MissionVaultReadResult,
  type MissionVaultUpdateInput,
  type MissionVaultUpdateResult,
};

export type {
  AmendOrderActor,
  AmendOrderInput,
  AmendOrderResult,
  EphemeralManagedRun,
  EphemeralStepExecutionInput,
  EphemeralStepExecutionResult,
  EphemeralStepExecutor,
  EphemeralStepSpec,
  GovernanceChangedEvent,
  GovernanceSignReceipt,
  OrderCostMeter,
  OrderLeaseDiffBreakdown,
  OrderModelProvenance,
  OrdersAbortedEvent,
  OrderWorktreeDiffSummary,
  OrderWorktreeLandResult,
  PostBoardMessageInput,
  PostBoardMessageResult,
  TeamTurn,
  TurnBudgetDecision,
  TurnBudgetInput,
  TurnMeter,
  TurnTimelineEvent,
  WorktreeConflictPreview,
  WorktreeDiffReport,
  WorktreeDiscardHostResult,
  WorktreeLandHostResult,
  WorktreeLandMode,
  WorktreeLandOptions,
} from "./host-types.ts";

const TERMINAL_ORDER_STATUSES: ReadonlySet<string> = new Set([
  "accepted",
  "cancelled",
  "superseded",
  "completed",
  "failed",
  "stopped",
]);

export async function openTeam(workspace: Workspace, scope: G.Domain, now = workspace.now ?? Date.now) {
  const domain = { rootGraphId: scope.rootGraphId, branchId: scope.branchId };
  const { rootGraphId: graphId, branchId } = domain;
  const { controller, packageStore, prefabs, archive } = workspace;
  const scheduler = new Scheduler(workspace.schedulerTtlMs ?? 60_000);
  let closed = false;

  function revision(): G.Revision {
    const graph = packageStore.loadTopology(graphId);
    const info = packageStore.getRevisionInfo(graphId);
    if (!graph || !info) throw new Error("工作图已不存在，请重新选择");
    return { ...info, authorityHash: authorityDigest(graph, prefabs) };
  }

  function topology() {
    const graph = packageStore.loadTopology(graphId);
    if (!graph) throw new Error("工作图已不存在，请重新选择");
    return graph;
  }

  let recovering = false;
  const store = await openStore(workspace.workspaceDir, domain, (actor) => {
    if (!(recovering && actor.kind === "system")) assertOpen();
    if (actor.kind === "turn") scheduler.assertLive(actor.ctx, now());
  });

  function policyFor(orderId: string): G.Policy | undefined {
    const s = store.snapshot();
    const order = s.orders.get(orderId)?.order;
    if (!order) return undefined;
    const current = effectivePolicy(s, orderId);
    return current && current.revision === order.policyRevision ? current : undefined;
  }

  const policySource: NonNullable<Workspace["policy"]> = workspace.policy ??
    ((ctx, scopeBatch) => {
      const current = policyFor(ctx.orderId);
      return current && current.revision === scopeBatch.policyRevision ? current : undefined;
    });

  function canUseVault(actor: G.Endpoint, ref: string) {
    if (actor.kind === "assistant") return true;
    const s = store.snapshot();
    const domainRootIds = new Set<string>();
    for (const write of s.orders.values()) {
      if (!write.order.parent) domainRootIds.add(write.order.id);
    }
    if (domainRootIds.size > 0 && isMissionVaultRef(workspace.vault, ref, domainRootIds)) {
      return true;
    }
    const node = packageStore.loadTopology(graphId)?.nodes[actor.nodeUid];
    const config = node && prefabs.resolveInstance(node);
    return !!config && ((config.toolMode !== "none" && config.knowledgeAccess?.vault !== "off") ||
      !!config.cabinetMounts?.some((id) => ref === "cabinetId://" + id));
  }

  const kernel = createScopeKernel({
    canMountCabinet: (actor, ref) => canUseVault(actor, ref) &&
      !!workspace.vault?.listTree().cabinets?.some((c) => ref === "cabinetId://" + c.id),
    prefabs,
    policy: policySource,
    limits: (ctx) => {
      const order = store.snapshot().orders.get(ctx.orderId)?.order;
      return order ? { maxNodes: order.limits.maxNodes, maxDepth: order.limits.maxDepth } : undefined;
    },
    incarnationOf: (key) => sha256Hex(canonicalJson([memberAddress(key)])),
    referenceFor: (key, inc, rev) => sha256Hex(canonicalJson([inc, memberAddress(key), rev])),
  });

  let pinned = revision();
  let index = kernel.derive(domain, topology(), pinned);
  let pendingRebase: G.Revision | undefined;

  function rebase(next: G.Revision) {
    const graph = topology();
    const info = packageStore.getRevisionInfo(graphId);
    if (!info) throw new Error("工作图已不存在，请重新选择");
    const current: G.Revision = { ...info, authorityHash: authorityDigest(graph, prefabs) };
    if (!canonicalDeepEqual(current, next)) {
      throw new Error("工作图在提交后又发生变化，请重新核对成员和授权");
    }
    pinned = current;
    index = kernel.derive(domain, graph, pinned);
    pendingRebase = undefined;
  }

  function pendingGraphEffectAt(rev: G.Revision): boolean {
    const s = store.snapshot();
    for (const effect of s.effects.values()) {
      if (effect.kind === "graph" && !s.results.has(effect.effectId) &&
          canonicalDeepEqual(effect.batch.expected, rev)) return true;
    }
    return false;
  }

  function assertOpen() {
    if (closed) throw new Error("管理会话已关闭");
    const current = revision();
    if (canonicalDeepEqual(pinned, current)) return;
    if (pendingRebase !== undefined && canonicalDeepEqual(pendingRebase, current)) return;
    if (pendingGraphEffectAt(pinned)) throw new Error("工作图已变化，请重新核对成员和授权");
    pinned = current;
    index = kernel.derive(domain, topology(), pinned);
    pendingRebase = undefined;
  }

  const applyChecked: ApplyChecked = async (scopeBatch, verify, ops) => {
    let result: Awaited<ReturnType<GraphEditor["apply"]>>;
    try {
      result = await workspace.editor.apply(graphId, {
        baseVersion: scopeBatch.expected.version,
        ops: [...ops],
        mode: "minor",
        expectedMinorSeq: scopeBatch.expected.minorSeq,
        expectedHash: scopeBatch.expected.hash,
        idempotencyKey: scopeBatch.actionId,
        message: "监督扩散 · 组织变更",
      }, (input) => {
        if (input.replay || input.current === undefined) return;
        try {
          verify(input.current);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          const code = (err as { code?: unknown } | undefined)?.code;
          throw new GraphOpError("governance", reason, typeof code === "string" ? code : "trusted_check_failed");
        }
      });
    } catch (err) {
      try { pendingRebase = revision(); } catch { /* ignore */ }
      return {
        state: "unknown",
        reason: "图提交结果无法确认：" + (err instanceof Error ? err.message : String(err)),
        code: "ambiguous",
      } satisfies ApplyOutcome;
    }
    if (!result.ok) {
      if (result.code === 409) return { state: "failed", reason: result.message, code: "conflict" };
      const codes = result.diagnostics.map((d) => d.code);
      const code: EffectCode = codes.includes("stale_preview") ? "stale_preview"
        : codes.includes("conflict") ? "conflict"
        : codes.includes("trusted_check_failed") ? "unauthorized" : "validation";
      return { state: "failed", reason: result.message, code };
    }
    const graph = packageStore.loadTopology(graphId);
    const info = packageStore.getRevisionInfo(graphId);
    if (!graph || !info) {
      try { pendingRebase = revision(); } catch { /* ignore */ }
      return { state: "unknown", reason: "图提交后无法读取修订信息，请人工核对", code: "ambiguous" };
    }
    const nextRevision: G.Revision = { ...info, authorityHash: authorityDigest(graph, prefabs) };
    pendingRebase = nextRevision;
    return { state: "committed", ref: graphRef(domain, nextRevision), digest: result.hash ?? info.hash, revision: nextRevision };
  };

  const effects = openEffects({
    domain,
    store,
    graph: {
      load: () => packageStore.loadTopology(graphId),
      revision,
      idem: (actionId) => packageStore.readIdempotency(graphId, actionId),
    },
    derive: kernel.derive,
    authorize: kernel.authorize,
    applyChecked,
    rebase,
    now,
  });

  function userBase(orderId: string, expectedRevision: number, idempotencyKey: string) {
    if (!idempotencyKey.trim()) throw new Error("缺少幂等键");
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error("缺少期望修订");
    const current = store.snapshot().orders.get(orderId);
    if (!current) throw new Error("找不到目标任务");
    if (current.order.revision !== expectedRevision) throw new Error("任务已变化，请刷新后再操作");
    return current;
  }

  let queriesApi!: ReturnType<typeof createHostQueries>;

  const runs = controller.managedRuns((req) => {
    assertOpen();
    const s = store.snapshot();
    const write = s.orders.get(req.orderId);
    const order = write?.order;
    const effect = s.effects.get(req.actionId);
    if (
      effect?.kind !== "run" || !canonicalDeepEqual(req, effect.request) || !order || order.status !== "running" ||
      (order.hold && order.hold !== "waiting") || order.attempt !== req.attempt ||
      order.policyRevision !== req.policyRevision || ancestorExpired(s, order.id, now()) !== undefined
    ) {
      throw new Error("执行授权已过期");
    }
    checkAncestors(s, order.id);
    const budgeted = isBudgetedOrder(order) && s.ledger.accounts.has(order.id);
    const hold = budgeted ? s.ledger.reservations.get(req.actionId) : undefined;
    if (budgeted && (!hold?.remaining || hold.accountId !== order.id)) throw new Error("执行预算未预留");
    const step = write?.steps.find((item) => item.id === req.stepId);
    const expected = step?.expected.trim();
    const inputs = step?.needs.flatMap((id) => {
      const prior = write?.steps.find((item) => item.id === id && item.status === "accepted");
      if (!prior) return [];
      const ref = prior.execution?.kind === "run" ? prior.execution.runId
        : prior.execution?.kind === "child" ? s.orders.get(prior.execution.orderId)?.order.activeReportId : undefined;
      return [`${id} ${prior.expected}${ref ? `（成果引用 ${ref}）` : ""}`];
    });
    const currentPolicy = policyFor(order.id);
    const rootOrderId = rootOrderIdFor(s.orders, order.id);
    const missionView = getMissionCabinetView(workspace.vault, rootOrderId, { writable: false });
    const constraintsSection = missionView?.constraintsExcerpt
      ? `权威约束卡片（${missionView.folderPath}/constraints.md，只读）：\n${missionView.constraintsExcerpt}`
      : "";
    const { upstreamRunIds, orderIds } = resolveUpstreamWorktreeRunIds(s, order.id, req.stepId, workspace.worktreePool);
    const grant = {
      ...(req.references?.length ? { taskMaterials: queriesApi.resolveReferences(s, write!, req.references) } : {}),
      allowedUids: new Set(
        queriesApi.members(order.assignee).filter((m) => !m.commanderId && !m.key.chamberPath.length).map((m) => m.key.nodeUid),
      ),
      allowedPrefabIds: new Set(currentPolicy?.allowedPrefabIds ?? []),
      goal: expected || req.guidance || constraintsSection
        ? [
            expected ? `本步骤预期产出：${expected}` : "",
            req.guidance ? `指挥官本轮指导：${req.guidance}` : "",
            constraintsSection,
            `任务目标：${order.objective}`,
            inputs?.length ? `已验收的前置工作：\n${inputs.join("\n")}` : "",
          ].filter(Boolean).join("\n\n")
        : order.objective,
      maxParallel: order.limits.parallelism > 1 ? order.limits.parallelism : undefined,
      ...(upstreamRunIds.length > 0 ? { upstreamRunIds, orderIds } : {}),
    };
    return grant;
  });

  const ephemeralPool = new EphemeralWorkerPool({ now });

  const runtimeCtx: HostRuntimeContext = {
    workspace,
    domain,
    graphId,
    branchId,
    controller,
    packageStore,
    prefabs,
    archive,
    scheduler,
    store,
    kernel,
    effects,
    runs,
    now,
    policySource,
    assertOpen,
    revision,
    topology,
    policyFor,
    canUseVault,
    getIndex: () => index,
    setRecovering: (value) => { recovering = value; },
    userBase,
    ephemeralPool,
  };

  const prearranged = createHostPrearranged(runtimeCtx);
  runtimeCtx.invalidatePrearranged = prearranged.invalidatePrearranged;

  function gcTerminalOrders(reason = "order-terminal"): number {
    const s = store.snapshot();
    let retired = 0;
    for (const [orderId, write] of s.orders) {
      if (TERMINAL_ORDER_STATUSES.has(write.order.status)) {
        retired += ephemeralPool.gcOrder(orderId, reason).length;
      }
    }
    return retired;
  }

  queriesApi = createHostQueries(runtimeCtx, { ephemeralPool });
  const ephemeralRuns = createHostEphemeralRuns(runtimeCtx, queriesApi, ephemeralPool);
  const recovery = createHostRecovery(runtimeCtx, queriesApi, ephemeralRuns);
  const controlApi = createHostControl(runtimeCtx, queriesApi);
  const mutations = createHostMutations(runtimeCtx, queriesApi, controlApi);

  const activeOrderIds = new Set<string>();
  const turnRunner = createHostTurnRunner({
    ctx: runtimeCtx,
    queries: queriesApi,
    recovery,
    mutations,
    prearranged,
    ephemeralPool,
    activeOrderIds,
    gcTerminalOrders,
  });

  let claimSerial: Promise<unknown> = Promise.resolve();
  const serializeClaim = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = claimSerial.then(fn, fn);
    claimSerial = next.then(() => undefined, () => undefined);
    return next;
  };

  function readOrderMissionVault(input: { orderId: string; file?: string }): MissionVaultReadResult {
    assertOpen();
    if (!workspace.vault) throw new Error("当前工作区未启用知识仓库（Vault）");
    const s = store.snapshot();
    if (!s.orders.has(input.orderId)) throw new Error(`找不到目标任务：${input.orderId}`);
    const rootOrderId = rootOrderIdFor(s.orders, input.orderId);
    const rootOrder = s.orders.get(rootOrderId)?.order;
    return readMissionVault(workspace.vault, {
      rootOrderId,
      ...(input.file !== undefined ? { file: input.file } : {}),
      ...(rootOrder ? { order: rootOrder } : {}),
      graphId,
      branchId,
      nowMs: now(),
    });
  }

  function updateOrderMissionVault(input: MissionVaultUpdateInput & { orderId: string }): MissionVaultUpdateResult {
    assertOpen();
    if (!workspace.vault) throw new Error("当前工作区未启用知识仓库（Vault）");
    const s = store.snapshot();
    if (!s.orders.has(input.orderId)) throw new Error(`找不到目标任务：${input.orderId}`);
    const rootOrderId = rootOrderIdFor(s.orders, input.orderId);
    const rootOrder = s.orders.get(rootOrderId)?.order;
    return updateMissionVault(workspace.vault, {
      ...input,
      rootOrderId,
      ...(rootOrder ? { order: rootOrder } : {}),
      graphId,
      branchId,
      nowMs: now(),
    });
  }

  const team = {
    snapshot: store.snapshot,
    effects,
    ephemeralPool,
    spawnEphemeralWorker(spec: EphemeralWorkerSpawnSpec): EphemeralWorkerRecord {
      assertOpen();
      const order = store.snapshot().orders.get(spec.orderId)?.order;
      if (!order) throw new Error(`找不到目标任务：${spec.orderId}`);
      if (TERMINAL_ORDER_STATUSES.has(order.status)) {
        throw new Error(`任务 ${spec.orderId} 已处于终态（${order.status}），不能继续派生临时工人`);
      }
      const orderCap = spec.maxOrderWorkers !== undefined
        ? Math.min(spec.maxOrderWorkers, order.limits.maxNodes)
        : order.limits.maxNodes;
      return ephemeralPool.spawn({ ...spec, maxOrderWorkers: orderCap });
    },
    updateEphemeralWorker(workerId: string, patch: EphemeralWorkerPatch): EphemeralWorkerRecord {
      assertOpen();
      return ephemeralPool.updateStatus(workerId, patch);
    },
    retireEphemeralWorker(workerId: string, reason?: string): EphemeralWorkerRecord {
      assertOpen();
      return ephemeralPool.retire(workerId, reason);
    },
    listEphemeralWorkers(orderId?: string): EphemeralWorkerRecord[] {
      assertOpen();
      return ephemeralPool.list(orderId);
    },
    leaseTtlMs: scheduler.ttlMs,
    close() {
      closed = true;
      ephemeralRuns.clear();
      ephemeralPool.clear();
      scheduler.revokeAll();
      effects.close();
      store.close();
    },
    async recover() { await recovery.reconcile(); },
    issue: mutations.issue,
    reviewRoot(issuer: G.Endpoint, ruling: G.Ruling) {
      const receipt = mutations.reviewRoot(issuer, ruling);
      prearranged.evaluateAllPrearranged();
      gcTerminalOrders("review-root");
      return receipt;
    },
    start(threadId: string, input: Parameters<typeof mutations.start>[1]) {
      const started = mutations.start(threadId, input);
      gcTerminalOrders("order-superseded");
      return started;
    },
    activeRoots: mutations.activeRoots,
    amendRoot(threadId: string, input: Parameters<typeof mutations.amendRoot>[1]) {
      const receipt = mutations.amendRoot(threadId, input);
      prearranged.evaluatePrearranged(input.orderId);
      return receipt;
    },
    stopRoot(threadId: string, input: Parameters<typeof mutations.stopRoot>[1]) {
      const receipt = mutations.stopRoot(threadId, input);
      gcTerminalOrders("root-stop");
      return receipt;
    },
    view: queriesApi.view,
    control(sessionRef: string, m: Parameters<typeof controlApi.control>[1]) {
      const receipt = controlApi.control(sessionRef, m);
      gcTerminalOrders(`control-${m.action}`);
      return receipt;
    },
    userPolicy(sessionRef: string, m: Parameters<typeof mutations.userPolicy>[1]) {
      const receipt = mutations.userPolicy(sessionRef, m);
      prearranged.evaluateAllPrearranged();
      return receipt;
    },
    userReview(sessionRef: string, m: Parameters<typeof mutations.userReview>[1]) {
      const receipt = mutations.userReview(sessionRef, m);
      prearranged.evaluateAllPrearranged();
      gcTerminalOrders("user-review");
      return receipt;
    },
    userResolve: mutations.userResolve,
    userRequest: mutations.userRequest,
    postBoardMessage: mutations.postBoardMessage,
    amendOrder(input: AmendOrderInput): AmendOrderResult {
      const result = mutations.amendOrder(input);
      prearranged.evaluatePrearranged(input.orderId);
      return result;
    },
    landWorktree: mutations.landWorktree,
    discardWorktree: mutations.discardWorktree,
    collectOrderWorktreeSummary: mutations.collectOrderWorktreeSummary,
    collectWorktreeDiff: mutations.collectWorktreeDiff,
    landOrderWorktrees: mutations.landOrderWorktrees,
    readMissionVault: readOrderMissionVault,
    updateMissionVault: updateOrderMissionVault,
    renew: controlApi.renew,
    reconcileModelCall: controlApi.reconcileModelCall,
    modelCallRecords: controlApi.modelCallRecords,
    unknownModelCalls: controlApi.unknownModelCalls,
    registerPrearranged: prearranged.registerPrearranged,
    invalidatePrearranged: prearranged.invalidatePrearranged,
    evaluatePrearranged: prearranged.evaluatePrearranged,
    evaluateAllPrearranged: prearranged.evaluateAllPrearranged,
    async runUntilIdle(decide: (turn: TeamTurn) => Promise<void>, signal?: AbortSignal): Promise<number> {
      let turns = 0;
      while (!closed) {
        signal?.throwIfAborted();
        const count = await team.dispatch(decide);
        turns += count;
        if (!count) {
          const state = store.snapshot();
          if (
            ![...state.effects.keys()].some((id) => !state.results.has(id)) &&
            ![...state.orders.values()].some(
              (w) => w.order.status === "running" && !w.order.hold && w.steps.some((s) => s.status === "review"),
            )
          ) {
            break;
          }
        }
      }
      return turns;
    },
    async dispatch(decide: (turn: TeamTurn) => Promise<void>, limit = 1, options?: { wake?: boolean }): Promise<number> {
      const { runnableClaims, pendingRun } = await serializeClaim(async () => {
        const pending = await recovery.reconcile();
        prearranged.evaluateAllPrearranged();
        const rawClaims = scheduler.claimReady(store, now(), limit, { wake: options?.wake === true });
        const runnable: G.Claim[] = [];
        const maxParallel = Math.max(1, limit);
        for (const claim of rawClaims) {
          if (runnable.length >= maxParallel || activeOrderIds.has(claim.ctx.orderId)) {
            scheduler.release(claim.ctx);
            continue;
          }
          activeOrderIds.add(claim.ctx.orderId);
          runnable.push(claim);
        }
        return { runnableClaims: runnable, pendingRun: pending };
      });

      if (runnableClaims.length > 0) {
        const settled = await Promise.allSettled(
          runnableClaims.map((claim) => turnRunner.executeClaim(claim, decide)),
        );
        const rejected = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
        if (rejected) throw rejected.reason;
        return runnableClaims.length;
      }

      if (pendingRun && activeOrderIds.size === 0) {
        let waitTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const waitPromise = ephemeralRuns.hasRunning(pendingRun)
            ? ephemeralRuns.waitForRun(pendingRun).catch(() => undefined)
            : controller.waitForManagedRun(pendingRun).catch(() => undefined);
          await Promise.race([
            waitPromise,
            new Promise<void>((resolve) => {
              waitTimer = setTimeout(resolve, 250);
              waitTimer.unref?.();
            }),
          ]);
        } finally {
          if (waitTimer !== undefined) clearTimeout(waitTimer);
        }
        await serializeClaim(() => recovery.reconcile());
      }
      return 0;
    },
  };
  return team;
}

export class TeamRegistry {
  private readonly open = new Map<string, ReturnType<typeof openTeam>>();
  private closed = false;
  private readonly workspace: Workspace;
  constructor(workspace: Workspace) { this.workspace = workspace; }

  /** G22 / SW-1+: 由治理运行时注入模型账本、时间线、即时中止、模型来源、看板通知与临时工人执行器。 */
  setBudgeting(
    config: Pick<
      Workspace,
      "modelCalls" | "turnBudget" | "onTurnEvent" | "onOrdersAborted" | "orderModelProvenance" | "onGovernanceChanged" | "executeEphemeralStep"
    >,
  ): void {
    if (config.modelCalls !== undefined) this.workspace.modelCalls = config.modelCalls;
    if (config.turnBudget !== undefined) this.workspace.turnBudget = config.turnBudget;
    if (config.onTurnEvent !== undefined) this.workspace.onTurnEvent = config.onTurnEvent;
    if (config.onOrdersAborted !== undefined) this.workspace.onOrdersAborted = config.onOrdersAborted;
    if (config.orderModelProvenance !== undefined) this.workspace.orderModelProvenance = config.orderModelProvenance;
    if (config.onGovernanceChanged !== undefined) this.workspace.onGovernanceChanged = config.onGovernanceChanged;
    if (config.executeEphemeralStep !== undefined) this.workspace.executeEphemeralStep = config.executeEphemeralStep;
  }

  /** Dedicated setter for `@runtime-slim` ephemeral worker executor hook. */
  setEphemeralExecutor(executor: EphemeralStepExecutor | undefined): void {
    this.workspace.executeEphemeralStep = executor;
  }

  setWorktreePool(pool: GovernanceWorktreePool | undefined, acquireMainWriteLock?: () => Promise<() => void>): void {
    this.workspace.worktreePool = pool;
    if (acquireMainWriteLock !== undefined) this.workspace.acquireMainWriteLock = acquireMainWriteLock;
  }
  getWorktreePool(): GovernanceWorktreePool | undefined { return this.workspace.worktreePool; }
  forDomain(domain: G.Domain) {
    if (this.closed) throw new Error("工作区已切换，请重新连接");
    const key = canonicalJson([domain.rootGraphId, domain.branchId]);
    const existing = this.open.get(key);
    if (existing) return existing;
    const pending = openTeam(this.workspace, domain);
    this.open.set(key, pending);
    pending.catch(() => this.open.delete(key));
    return pending;
  }
  async close() {
    this.closed = true;
    const teams = await Promise.allSettled(this.open.values());
    for (const t of teams) if (t.status === "fulfilled") t.value.close();
    this.open.clear();
    if (this.workspace.worktreePool) {
      await this.workspace.worktreePool.cleanupOnWorkspaceSwitch().catch(() => undefined);
    }
  }
}
