/**
 * G22 · 治理运行时接线（精简 Facade / 编排层）。
 *
 * 职责拆分为高内聚子模块（`apps/daemon/src/governance/runtime/`）：
 * - `types.ts` — 公共与内部契约类型
 * - `event-bridge.ts` — 脱敏时间线、图 SSE 流式转发与停滞看门狗
 * - `model-fallback.ts` — 指挥官/根助手/临时工人模型解析、来源归因与凭据级配额熔断
 * - `session-pool.ts` — 持久化指挥官会话池、AbortController 中止与中途引导收件箱
 * - `turn-executor.ts` — 助手/指挥官回合执行、租约续期与工具边界观测
 * - `turn-pump.ts` — 每域串行调度泵、启动恢复与 Peer Board 唤醒
 * - `ephemeral-executor.ts` — 临时 Swarm 工人执行器（零画布节点变更 + 叠加工作树 + 只读知识架）
 *
 * 保持 100% 既有导出符号与对外行为兼容。
 */
import { join } from "node:path";
import type {
  CompiledNodePlan,
  ExecutorCreateContextV2,
  Governance as G,
  NodeRequestV2,
} from "@calcite/contract";
import type {
  AssistantGovernanceClaim,
  AssistantGovernanceDispatchResult,
  AssistantGovernanceHost,
  AssistantService,
} from "@calcite/copilot";
import type {
  GovernanceTurnWithSession,
  QuotaContext,
  SharedQuotaWaitState,
} from "@calcite/node-agent";
import type { GovernanceChangedEvent, OrdersAbortedEvent } from "./governance/host/host-types.ts";
import type { TeamTurn } from "./governance/host.ts";
import type { ModelCallUsage } from "./governance/budget.ts";
import { GovernanceEventBridge } from "./governance/runtime/event-bridge.ts";
import { EphemeralWorkerExecutor } from "./governance/runtime/ephemeral-executor.ts";
import { GovernanceModelController } from "./governance/runtime/model-fallback.ts";
import { GovernanceQuotaGate } from "./governance/runtime/quota-gate.ts";
import { CommanderSessionPool } from "./governance/runtime/session-pool.ts";
import { claimOfTurn, GovernanceTurnExecutor } from "./governance/runtime/turn-executor.ts";
import { GovernanceTurnPump } from "./governance/runtime/turn-pump.ts";
import type {
  BoardPostWakePayload,
  EphemeralStepExecutionRequest,
  EphemeralStepExecutionResult,
  GovernanceRuntimeDeps,
  GovernanceSteerDirective,
  GovernanceSteerInput,
  GovernanceSteerResult,
  GovernanceStreamEvent,
  StalledSubtreeReport,
  Team,
  TurnTimelineEntry,
} from "./governance/runtime/types.ts";

export { claimOfTurn };
export type {
  BoardPostWakePayload,
  EphemeralMissionCabinetMount,
  EphemeralStepExecutionRequest,
  EphemeralStepExecutionResult,
  EphemeralStepSpec,
  EphemeralWorktreeDiffLike,
  EphemeralWorktreeLeaseLike,
  EphemeralWorktreePoolPort,
  GovernanceFallbackModelSpec,
  GovernanceModelRate,
  GovernanceRuntimeDeps,
  GovernanceSteerDirective,
  GovernanceSteerInput,
  GovernanceSteerResult,
  GovernanceStreamEvent,
  StalledSubtreeReport,
  TurnTimelineEntry,
} from "./governance/runtime/types.ts";

export class GovernanceRuntime {
  private readonly deps: GovernanceRuntimeDeps;
  private readonly eventBridge: GovernanceEventBridge;
  private readonly modelController: GovernanceModelController;
  private readonly quotaGate: GovernanceQuotaGate;
  private readonly sessionPool: CommanderSessionPool;
  private readonly turnExecutor: GovernanceTurnExecutor;
  private readonly turnPump: GovernanceTurnPump;
  private readonly ephemeralExecutor: EphemeralWorkerExecutor;
  private assistantService: AssistantService | undefined;

  constructor(deps: GovernanceRuntimeDeps) {
    this.deps = deps;
    const enabled = deps.enabled !== false;
    const assistantBusyBackoffMs = Math.max(250, Math.min(1_000, deps.assistantBusyBackoffMs ?? 500));
    const now = deps.now ?? (() => Date.now());
    const timelineDir = deps.timelineDir ?? join(deps.workspaceDir(), ".calcite", "governance", "timeline");

    this.eventBridge = new GovernanceEventBridge({
      timelineDir,
      now,
      onGovernanceStreamEvent: deps.onGovernanceStreamEvent,
    });
    this.sessionPool = new CommanderSessionPool(now);
    this.modelController = new GovernanceModelController({
      deps,
      getThreadModelOverride: (threadId) => this.modelForThread(threadId),
    });
    this.quotaGate = new GovernanceQuotaGate({
      deps,
      now,
      isStopped: () => this.turnPump.stopped,
      isEnabled: () => this.turnPump.enabled,
      getThreadModelOverride: (threadId) => this.modelForThread(threadId),
      clearAssistantBusy: (domain) => this.turnPump.clearAssistantBusy(domain),
      onQuotaWake: (domain) => this.wake(domain),
      onTurnEvent: (event) => this.eventBridge.onTurnEvent(event),
      modelController: this.modelController,
    });
    this.turnExecutor = new GovernanceTurnExecutor({
      deps,
      now,
      getAssistantService: () => this.assistantService ?? this.deps.assistant(),
      getThreadModelOverride: (threadId) => this.modelForThread(threadId),
      abortAssistantThread: (threadId) => this.abortAssistantThread(threadId),
      markAssistantBusy: (domain) => this.turnPump.markAssistantBusy(domain),
      scheduleDomain: (domain, delayMs) => this.turnPump.scheduleDomain(domain, delayMs),
      getTeam: (domain) => this.turnPump.team(domain),
      onBoardPostWake: (domain, payload) => this.notifyBoardMessagePosted(domain, payload),
      eventBridge: this.eventBridge,
      modelController: this.modelController,
      quotaGate: this.quotaGate,
      sessionPool: this.sessionPool,
    });
    this.turnPump = new GovernanceTurnPump({
      deps,
      enabled,
      assistantBusyBackoffMs,
      now,
      getAssistantService: () => this.assistantService ?? this.deps.assistant(),
      handleTurn: (domain, turn, team) => this.handleTurn(domain, turn, team),
      report: (err, context) => this.report(err, context),
      eventBridge: this.eventBridge,
      quotaGate: this.quotaGate,
      sessionPool: this.sessionPool,
    });
    this.ephemeralExecutor = new EphemeralWorkerExecutor({
      deps,
      now,
      eventBridge: this.eventBridge,
      modelController: this.modelController,
      sessionPool: this.sessionPool,
    });

    const teams = deps.teams();
    teams.setBudgeting({
      ...(deps.modelCalls !== undefined ? { modelCalls: deps.modelCalls } : {}),
      ...(deps.modelRates !== undefined ? { turnBudget: (input) => this.turnExecutor.turnBudget(input) } : {}),
      onTurnEvent: (event) => this.eventBridge.onTurnEvent(event),
      onOrdersAborted: (event) => this.handleOrdersAborted(event),
      orderModelProvenance: (order) => this.modelController.provenanceForOrder(order),
      onGovernanceChanged: (event) => this.handleHostGovernanceChanged(event),
      executeEphemeralStep: (req) => this.executeEphemeralStep(req),
    });
  }

  private handleHostGovernanceChanged(ev: GovernanceChangedEvent): void {
    const domain: G.Domain = { rootGraphId: ev.rootGraphId, branchId: ev.branchId };
    if (ev.boardMessageId || (ev.wokenOrderIds && ev.wokenOrderIds.length > 0)) {
      this.notifyBoardMessagePosted(domain, {
        wokenOrderIds: ev.wokenOrderIds,
        seq: ev.seq,
        message: ev.boardMessageId ? { id: ev.boardMessageId } : undefined,
      });
      return;
    }
    this.wake(domain);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private modelForThread(threadId: string): { provider?: string; model?: string } | undefined {
    const service = this.assistantService ?? this.deps.assistant();
    try {
      return service?.threadModelOverride(threadId);
    } catch {
      return undefined;
    }
  }

  private abortAssistantThread(threadId: string): void {
    const service = this.assistantService ?? this.deps.assistant();
    if (service !== undefined) service.abortTurn(threadId);
  }

  /** SW-1：即时中止指定订单集合的全部在途指挥官、临时工人与助手治理回合。 */
  cancelOrders(orderIds: readonly string[], source = "order-control"): number {
    return this.sessionPool.cancelOrders(
      orderIds,
      source,
      (ev) => this.eventBridge.onTurnEvent(ev),
      (threadId) => this.abortAssistantThread(threadId),
    );
  }

  private handleOrdersAborted(event: OrdersAbortedEvent): void {
    this.cancelOrders(event.orderIds, `control:${event.action}`);
    for (const orderId of event.orderIds) {
      this.sessionPool.disposeRetainedExecutor(orderId);
      if (event.action === "stop") {
        this.sessionPool.clearPendingSteers(orderId);
      }
    }
    if (event.runIds.length > 0 && (event.action === "stop" || event.action === "pause")) {
      try {
        this.deps.onCancelManagedRuns?.(event);
      } catch (err) {
        this.report(err, `cancel-runs:${event.action}`);
      }
    }
  }

  /** SW-2：挂载图 SSE 瞬时流式事件转发器（幂等覆盖单槽，不产生重复扇出）。 */
  setStreamForwarder(forwarder: ((event: GovernanceStreamEvent) => void) | undefined): void {
    this.eventBridge.setStreamForwarder(forwarder);
  }

  /** SW-2：发送瞬时指挥官/临时工人流式与告警事件到图 SSE 通道（绝不写入 commits.jsonl）。 */
  emitStreamEvent(event: GovernanceStreamEvent): void {
    this.eventBridge.emitStreamEvent(event);
  }

  /** SW-2：为 `(domain, orderId, attempt)` 派生唯一的指挥官会话键。 */
  sessionKeyFor(domain: G.Domain, orderId: string, attempt: number): string {
    return this.sessionPool.sessionKeyFor(domain, orderId, attempt);
  }

  /** SW-2：只读查询指定订单尚未消费的中途引导队列。 */
  peekPendingSteers(orderId: string): readonly GovernanceSteerDirective[] {
    return this.sessionPool.peekPendingSteers(orderId);
  }

  /** SW-2：向指定订单发送中途引导（在途则实时注入，否则入队并立即唤醒调度泵）。 */
  async steerOrder(input: GovernanceSteerInput): Promise<GovernanceSteerResult> {
    const message = typeof input.message === "string" ? input.message.trim() : "";
    if (!message) throw new Error("引导内容不能为空");
    const domain: G.Domain = { rootGraphId: input.rootGraphId, branchId: input.branchId };
    const team = await this.turnPump.team(domain);
    const write = team.snapshot().orders.get(input.orderId);
    if (!write) throw new Error(`任务不存在：${input.orderId}`);
    if (["accepted", "cancelled", "superseded"].includes(write.order.status)) {
      throw new Error(`任务已结束，无法发送中途引导：${input.orderId}`);
    }
    const at = this.now();
    const sender = input.sender?.trim() || "user";
    const formatted = `[中途引导 (${sender})]: ${message}`;

    const steeredLive = this.sessionPool.steerLiveSession(domain, input.orderId, write.order.attempt, formatted);
    if (steeredLive) {
      this.eventBridge.onTurnEvent({
        domain,
        orderId: input.orderId,
        attempt: write.order.attempt,
        lease: 0,
        actor: write.order.assignee,
        at,
        type: "tool",
        tool: "steer",
        ok: true,
        durationMs: 0,
        wrote: false,
        actionId: "steer:live",
      });
      return {
        orderId: input.orderId,
        delivered: "live",
        queuedCount: this.sessionPool.peekPendingSteers(input.orderId).length,
        at,
      };
    }

    const { queuedCount } = this.sessionPool.queueSteer(input.orderId, message, sender, at);
    this.eventBridge.onTurnEvent({
      domain,
      orderId: input.orderId,
      attempt: write.order.attempt,
      lease: 0,
      actor: write.order.assignee,
      at,
      type: "tool",
      tool: "steer",
      ok: true,
      durationMs: 0,
      wrote: false,
      actionId: "steer:queued",
    });
    this.turnPump.wake(domain);
    return {
      orderId: input.orderId,
      delivered: "queued",
      queuedCount,
      at,
    };
  }

  /** Peer Board 唤醒入口：立即唤醒目标域调度并实时引导在途兄弟会话。 */
  notifyBoardMessagePosted(domain: G.Domain, payload: BoardPostWakePayload): void {
    this.turnPump.handleBoardPostWake(domain, payload);
  }

  /** 执行临时 Swarm 工人步骤（无需修改持久画布图，支持只读任务知识架与叠加工作树）。 */
  executeEphemeralStep(req: EphemeralStepExecutionRequest): Promise<EphemeralStepExecutionResult> {
    return this.ephemeralExecutor.execute(req);
  }

  /** SW-2：轻量级停滞子树扫描。 */
  detectStalledSubtrees(nowMs = this.now(), thresholdMs = 300_000): Promise<StalledSubtreeReport[]> {
    return this.eventBridge.detectStalledSubtrees(
      this.turnPump.entries,
      this.sessionPool.activeTurnOrderIds(),
      nowMs,
      thresholdMs,
    );
  }

  /** SW-1：只读时间线查询。 */
  readTimeline(input: {
    rootGraphId: string;
    branchId: string;
    orderId?: string;
    limit?: number;
  }): TurnTimelineEntry[] {
    return this.eventBridge.readTimeline(input);
  }

  timelinePath(domain: G.Domain): string {
    return this.eventBridge.timelinePath(domain);
  }

  attachAssistant(service: AssistantService | undefined): void {
    this.assistantService = service;
  }

  /** SW-2：按 (providerId, credentialFingerprint) 检查指定凭据是否处于共享额度熔断。 */
  isCredentialQuotaBlocked(domain: G.Domain, quotaCtx: QuotaContext | undefined): SharedQuotaWaitState | undefined {
    return this.quotaGate.isCredentialQuotaBlocked(domain, quotaCtx);
  }

  /** SW-2：列出该域当前处于熔断态的凭据配额快照。 */
  getBlockedQuotaScopes(domain: G.Domain): SharedQuotaWaitState[] {
    return this.quotaGate.getBlockedQuotaScopes(domain);
  }

  /** Pi 指挥官回合提供者（注入 DefaultExecutorFactoryV2.governanceTurn）。 */
  governanceTurn(input: {
    node: CompiledNodePlan;
    ctx: ExecutorCreateContextV2;
    request: NodeRequestV2;
  }): GovernanceTurnWithSession | undefined {
    return this.sessionPool.consumeGovernanceTurn(input, (threadId) => this.modelForThread(threadId));
  }

  async start(): Promise<void> {
    await this.turnPump.start();
  }

  async close(): Promise<void> {
    this.turnPump.close();
    this.sessionPool.closeAll(
      (ev) => this.eventBridge.onTurnEvent(ev),
      (threadId) => this.abortAssistantThread(threadId),
    );
    this.eventBridge.clear();
    this.quotaGate.clearAllQuota();
  }

  wake(domain?: G.Domain): void {
    this.turnPump.wake(domain);
  }

  teamFor(domain: G.Domain): Promise<Team> {
    return this.turnPump.team(domain);
  }

  async reconcileModelCall(
    domain: G.Domain,
    input: { callId: string; actualMicros?: number; usage?: ModelCallUsage; reason?: string },
  ) {
    const team = await this.turnPump.team(domain);
    return team.reconcileModelCall(input);
  }

  // ── 测试兼容内部委托（供既有单元测试调用）──

  private pump(domain: G.Domain, forceWake = false): Promise<number> {
    return this.turnPump.pump(domain, forceWake);
  }

  private handleTurn(domain: G.Domain, turn: TeamTurn, team: Team): Promise<void> {
    return this.turnExecutor.handleTurn(domain, turn, team);
  }

  // ── 助手治理宿主（AssistantGovernanceConfig.host 的实现）──

  assistantHost(threadId: string, domain: G.Domain): AssistantGovernanceHost {
    if (typeof threadId !== "string" || threadId.trim().length === 0) {
      throw new Error("治理绑定缺少助手会话");
    }
    const boundDomain: G.Domain = { rootGraphId: domain.rootGraphId, branchId: domain.branchId };
    const endpoint: G.Endpoint = { ...boundDomain, kind: "assistant", threadId };
    return {
      domain: boundDomain,
      endpoint,
      start: async (input) => {
        const team = await this.turnPump.team(boundDomain);
        const result = team.start(threadId, input);
        this.turnPump.afterCommit(boundDomain, team);
        this.wake(boundDomain);
        return result;
      },
      view: async (input) => {
        const team = await this.turnPump.team(boundDomain);
        return team.view(input ?? {});
      },
      listActiveRoots: async () => {
        const team = await this.turnPump.team(boundDomain);
        return team.activeRoots(threadId);
      },
      reviseRoot: async (input) => {
        const team = await this.turnPump.team(boundDomain);
        const receipt = team.amendRoot(threadId, input);
        this.turnPump.afterCommit(boundDomain, team);
        this.wake(boundDomain);
        return receipt;
      },
      stopRoot: async (input) => {
        const team = await this.turnPump.team(boundDomain);
        const receipt = team.stopRoot(threadId, input);
        this.turnPump.afterCommit(boundDomain, team);
        this.wake(boundDomain);
        return receipt;
      },
      postBoardMessage: async (input) => {
        const team = await this.turnPump.team(boundDomain);
        const result = team.postBoardMessage({
          rootGraphId: boundDomain.rootGraphId,
          branchId: boundDomain.branchId,
          ...(input.orderId !== undefined ? { orderId: input.orderId } : {}),
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          body: input.body,
          ...(input.mentions !== undefined ? { mentions: input.mentions } : {}),
          ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
          from: { kind: "coordinator", id: threadId, label: "AI 助手" },
          idempotencyKey: input.idempotencyKey,
        });
        this.turnPump.afterCommit(boundDomain, team);
        this.notifyBoardMessagePosted(boundDomain, result);
        return result;
      },
      steerOrder: async (input) =>
        this.steerOrder({
          rootGraphId: boundDomain.rootGraphId,
          branchId: boundDomain.branchId,
          orderId: input.orderId,
          message: input.message,
          sender: `assistant:${threadId}`,
        }),
      reviewRoot: async (ruling) => {
        const team = await this.turnPump.team(boundDomain);
        const receipt = team.reviewRoot(endpoint, ruling);
        this.turnPump.afterCommit(boundDomain, team);
        this.wake(boundDomain);
        return receipt;
      },
      authorizeStart: (policy) => this.authorizeStart(policy),
      dispatch: (handler) => this.dispatchAssistant(boundDomain, threadId, handler),
    };
  }

  private dispatchAssistant(
    domain: G.Domain,
    threadId: string,
    handler: (claim: AssistantGovernanceClaim) => Promise<void>,
  ): Promise<AssistantGovernanceDispatchResult> {
    const service = this.assistantService ?? this.deps.assistant();
    if (service?.isThreadBusy(threadId) === true) {
      this.turnPump.markAssistantBusy(domain);
      return Promise.resolve({ claimed: 0, handled: 0 });
    }
    return this.turnPump.enqueue(domain, async () => {
      const team = await this.turnPump.team(domain);
      let claimed = 0;
      let handled = 0;
      try {
        await team.dispatch(async (turn) => {
          claimed++;
          const observed: TeamTurn = { ...turn, port: this.turnExecutor.wrapPort(turn) };
          const runId = this.sessionPool.runIdFor(observed);
          this.sessionPool.registerActiveTurn(runId, observed);
          const stopLease = this.turnExecutor.keepLease(team, observed);
          try {
            if (turn.ctx.actor.kind === "assistant" && turn.ctx.actor.threadId === threadId) {
              handled++;
              const threadOverride = this.modelForThread(threadId);
              await handler(claimOfTurn(observed, {
                modelOverride: threadOverride,
                turnBudgetMs: this.turnExecutor.turnBudgetFor(turn),
              }));
              if (!observed.meter.deferred) {
                this.modelController.recordAssistantObservedProvenance(domain, observed, threadOverride);
              }
              return;
            }
            await this.handleTurn(domain, observed, team);
          } finally {
            stopLease();
            this.sessionPool.deleteActiveTurn(runId);
          }
        }, 1);
      } finally {
        this.turnPump.afterCycle(domain, team, claimed);
      }
      return { claimed, handled };
    });
  }

  private creatablePrefabIds(): Set<string> {
    return new Set(
      this.deps.prefabs().list({})
        .filter((def) =>
          def.assetKind !== "pack" &&
          def.assetKind !== "chamber" &&
          def.defaults.subgraph?.mode !== "chamber" &&
          def.defaults.authority?.role !== "assistant" &&
          def.defaults.sharedNode === undefined &&
          def.defaults.assistantProxy === undefined)
        .map((def) => def.id),
    );
  }

  private authorizeStart(policy: Omit<G.Policy, "revision">): void {
    const allowed = this.creatablePrefabIds();
    if (!Array.isArray(policy.allowedPrefabIds) || policy.allowedPrefabIds.length === 0) {
      throw new Error("开单策略必须至少允许一项可创建能力");
    }
    for (const prefabId of policy.allowedPrefabIds) {
      if (!allowed.has(prefabId)) {
        throw new Error(`开单策略包含不可授予的能力：${prefabId}`);
      }
    }
  }

  private report(error: unknown, context: string): void {
    if (process.env.CALCITE_TEST_TRACE === "1") {
      console.error(`[governance-runtime] ${context}:`, error);
    }
    this.deps.onError?.(error, context);
  }
}
