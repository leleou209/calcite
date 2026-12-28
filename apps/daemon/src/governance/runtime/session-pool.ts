/**
 * Governance Runtime Commander Session Pool, Abort Controllers & Steer Inbox.
 *
 * Owns:
 * - Persistent commander executor cache (`retainedExecutors`) keyed by orderId / sessionKey
 * - In-flight turn registration (`pendingTurns`, `activeTurns`, `activeControllers`)
 * - Immediate order cancellation (`cancelOrders`, `cancelTurn`)
 * - Live & queued mid-flight steering (`steerLiveSession`, `queueSteer`, `drainPendingSteers`)
 * - `governanceTurn(...)` handoff assembly for `DefaultExecutorFactoryV2`
 */
import {
  canonicalJson,
  sha256Hex,
  type CompiledNodePlan,
  type ExecutorCreateContextV2,
  type Governance as G,
  type NodeRequestV2,
} from "@calcite/contract";
import type { GovernanceTurnWithSession, ModelConfigPair } from "@calcite/node-agent";
import {
  disposeGovernanceSession,
  steerGovernanceSession,
} from "@calcite/node-agent";
import { acceptedRefs } from "../order.ts";
import type { TeamTurn, TurnTimelineEvent } from "../host.ts";
import type {
  GovernanceSteerDirective,
  PendingTurn,
  RetainedCommanderExecutor,
} from "./types.ts";

export class CommanderSessionPool {
  private readonly now: () => number;
  private readonly pendingTurns = new Map<string, PendingTurn>();
  private readonly activeTurns = new Map<string, TeamTurn>();
  private readonly activeControllers = new Map<string, Set<AbortController>>();
  private readonly retainedExecutors = new Map<string, RetainedCommanderExecutor>();
  private readonly pendingSteers = new Map<string, GovernanceSteerDirective[]>();
  private steerSeq = 0;

  constructor(now: () => number) {
    this.now = now;
  }

  /** SW-2：为 `(domain, orderId, attempt)` 派生唯一的指挥官会话键。 */
  sessionKeyFor(domain: G.Domain, orderId: string, attempt: number): string {
    const domainHash = sha256Hex(canonicalJson([domain.rootGraphId, domain.branchId])).slice(0, 16);
    return `gov:${domainHash}:${orderId}:a${attempt}`;
  }

  runIdFor(turn: TeamTurn): string {
    return `run-gov-${sha256Hex(canonicalJson([
      turn.ctx.actor.rootGraphId,
      turn.ctx.actor.branchId,
      turn.ctx.orderId,
      turn.ctx.attempt,
      turn.ctx.lease,
    ])).slice(0, 40)}`;
  }

  // ── Pending / Active Turns & Abort Controllers ──

  registerPendingTurn(runId: string, pending: PendingTurn): void {
    this.pendingTurns.set(runId, pending);
  }

  deletePendingTurn(runId: string): void {
    this.pendingTurns.delete(runId);
  }

  registerActiveTurn(runId: string, turn: TeamTurn): void {
    this.activeTurns.set(runId, turn);
  }

  deleteActiveTurn(runId: string): void {
    this.activeTurns.delete(runId);
  }

  activeTurnOrderIds(): Set<string> {
    return new Set([...this.activeTurns.values()].map((t) => t.ctx.orderId));
  }

  addAbortController(orderId: string, ctrl: AbortController): void {
    let set = this.activeControllers.get(orderId);
    if (!set) {
      set = new Set();
      this.activeControllers.set(orderId, set);
    }
    set.add(ctrl);
  }

  removeAbortController(orderId: string, ctrl: AbortController): void {
    const set = this.activeControllers.get(orderId);
    if (!set) return;
    set.delete(ctrl);
    if (set.size === 0) this.activeControllers.delete(orderId);
  }

  /**
   * 执行器工厂在真正开回合时调用：只认本运行时刚登记的 runId，
   * 普通用户运行的指挥官节点不会误领治理回合。
   */
  consumeGovernanceTurn(
    input: {
      node: CompiledNodePlan;
      ctx: ExecutorCreateContextV2;
      request: NodeRequestV2;
    },
    getThreadModelOverride: (threadId: string) => ModelConfigPair | undefined,
  ): GovernanceTurnWithSession | undefined {
    const pending = this.pendingTurns.get(input.ctx.runId);
    if (pending === undefined || pending.consumed) return undefined;
    const actor = pending.turn.ctx.actor;
    if (actor.kind !== "commander" || actor.nodeUid !== input.node.uid) return undefined;
    pending.consumed = true;
    const issuer = pending.turn.state.order.issuer;
    const modelOverride = pending.resolvedModelOverride ?? pending.rootModelOverride ??
      (issuer.kind === "assistant" ? getThreadModelOverride(issuer.threadId) : undefined);
    const acceptedWork = acceptedRefs(
      pending.turn.state,
      (orderId) => pending.turn.children.find((child) => child.id === orderId)?.activeReportId,
    );
    const turnExt = pending.turn as TeamTurn & {
      missionCabinet?: unknown;
      ephemeralWorkers?: unknown;
    };
    return {
      port: pending.turn.port,
      readJournal: pending.turn.readJournal,
      teamBrief: pending.turn.teamBrief,
      ctx: pending.turn.ctx,
      inbox: pending.turn.messages.map((message) => message.id),
      messages: pending.turn.messages,
      ...(pending.turn.threads ? { threads: pending.turn.threads } : {}),
      ...(pending.turn.pendingChildThreads ? { pendingChildThreads: pending.turn.pendingChildThreads } : {}),
      ...(pending.turn.returnedEscalations ? { returnedEscalations: pending.turn.returnedEscalations } : {}),
      ...(pending.turn.mountedCabinets ? { mountedCabinets: pending.turn.mountedCabinets } : {}),
      ...(pending.turn.boardMessages ? { boardMessages: pending.turn.boardMessages } : {}),
      ...(turnExt.missionCabinet !== undefined ? { missionCabinet: turnExt.missionCabinet } : {}),
      ...(turnExt.ephemeralWorkers !== undefined ? { ephemeralWorkers: turnExt.ephemeralWorkers } : {}),
      ...(pending.turn.requests ? { requests: pending.turn.requests } : {}),
      ...(pending.turn.children ? { children: pending.turn.children } : {}),
      ...(pending.turn.reports ? { reports: pending.turn.reports } : {}),
      snapshot: {
        order: pending.turn.state.order,
        goals: pending.turn.state.goals,
        handoff: pending.turn.state.handoff,
        steps: pending.turn.state.steps,
      },
      acceptedWork,
      artifacts: pending.turn.artifacts,
      childReports: pending.turn.childReports,
      ...(modelOverride !== undefined ? { modelOverride } : {}),
      ...(pending.sessionKey !== undefined ? { sessionKey: pending.sessionKey } : {}),
      requestTimeoutMs: 90_000,
    } as GovernanceTurnWithSession;
  }

  // ── Persistent Commander Executor Cache ──

  getRetainedExecutor(orderId: string): RetainedCommanderExecutor | undefined {
    return this.retainedExecutors.get(orderId);
  }

  setRetainedExecutor(orderId: string, record: RetainedCommanderExecutor): void {
    this.retainedExecutors.set(orderId, record);
  }

  disposeRetainedExecutor(orderId: string): void {
    const retained = this.retainedExecutors.get(orderId);
    if (!retained) return;
    this.retainedExecutors.delete(orderId);
    try {
      const maybeDisposeGov = (
        retained.executor as { disposeGovernanceSession?: (key?: string) => boolean }
      ).disposeGovernanceSession;
      if (typeof maybeDisposeGov === "function") {
        maybeDisposeGov.call(retained.executor, retained.sessionKey);
      } else {
        disposeGovernanceSession(retained.sessionKey);
      }
    } catch {
      /* ignore */
    }
    try {
      retained.executor.dispose();
    } catch {
      /* ignore */
    }
  }

  pruneRetainedExecutors(
    orders: ReadonlyMap<string, G.OrderWrite>,
    isInactive: (order: G.Order | undefined) => boolean,
  ): void {
    for (const [orderId, retained] of [...this.retainedExecutors.entries()]) {
      const order = orders.get(orderId)?.order;
      if (!order) continue;
      if (isInactive(order) || order.attempt !== retained.attempt) {
        this.disposeRetainedExecutor(orderId);
        if (order.status === "accepted" || order.status === "cancelled" || order.status === "superseded") {
          this.pendingSteers.delete(orderId);
        }
      }
    }
  }

  // ── Mid-Flight Cancellation ──

  cancelTurn(turn: TeamTurn, abortAssistantThread: (threadId: string) => void): void {
    const actor = turn.ctx.actor;
    if (actor.kind === "assistant") {
      try {
        abortAssistantThread(actor.threadId);
      } catch {
        /* 取消失败不能覆盖回合结果 */
      }
    }
    const controllers = this.activeControllers.get(turn.ctx.orderId);
    if (controllers) {
      for (const ctrl of controllers) ctrl.abort();
    }
    const retainedRunId = this.retainedExecutors.get(turn.ctx.orderId)?.runId;
    const pending =
      this.pendingTurns.get(this.runIdFor(turn)) ??
      (retainedRunId !== undefined ? this.pendingTurns.get(retainedRunId) : undefined);
    pending?.abort?.();
  }

  /** SW-1：即时中止指定订单集合的全部在途指挥官、临时工人与助手治理回合。 */
  cancelOrders(
    orderIds: readonly string[],
    source: string,
    onTurnEvent: (event: TurnTimelineEvent) => void,
    abortAssistantThread: (threadId: string) => void,
  ): number {
    if (!orderIds.length) return 0;
    const idSet = new Set(orderIds);
    let cancelled = 0;
    for (const orderId of idSet) {
      const controllers = this.activeControllers.get(orderId);
      if (!controllers) continue;
      for (const ctrl of controllers) {
        if (!ctrl.signal.aborted) {
          ctrl.abort();
          cancelled += 1;
        }
      }
    }
    for (const turn of this.activeTurns.values()) {
      if (!idSet.has(turn.ctx.orderId)) continue;
      if (turn.meter.cancelSource === undefined) {
        turn.meter.cancelSource = source;
      }
      onTurnEvent({
        domain: { rootGraphId: turn.ctx.actor.rootGraphId, branchId: turn.ctx.actor.branchId },
        orderId: turn.ctx.orderId,
        attempt: turn.ctx.attempt,
        lease: turn.ctx.lease,
        actor: turn.ctx.actor,
        at: this.now(),
        type: "cancel",
        source,
      });
      const pending = this.pendingTurns.get(this.runIdFor(turn));
      if (pending?.abort) {
        pending.abort();
      } else {
        this.cancelTurn(turn, abortAssistantThread);
        cancelled += 1;
      }
    }
    return cancelled;
  }

  // ── Live & Queued Steering ──

  /** 尝试向在途指挥官会话实时注入引导/看板消息；若不在途则返回 false。 */
  steerLiveSession(
    domain: G.Domain,
    orderId: string,
    attempt: number,
    formattedMessage: string,
  ): boolean {
    const sessionKey = this.sessionKeyFor(domain, orderId, attempt);
    const retained = this.retainedExecutors.get(orderId);
    if (retained && retained.sessionKey === sessionKey) {
      const maybeSteer = (
        retained.executor as { steerGovernanceSession?: (key: string, text: string) => boolean }
      ).steerGovernanceSession;
      if (typeof maybeSteer === "function") {
        if (maybeSteer.call(retained.executor, sessionKey, formattedMessage)) return true;
      }
    }
    return steerGovernanceSession(sessionKey, formattedMessage);
  }

  queueSteer(orderId: string, message: string, sender: string, at: number): {
    directive: GovernanceSteerDirective;
    queuedCount: number;
  } {
    const queue = this.pendingSteers.get(orderId) ?? [];
    const directive: GovernanceSteerDirective = {
      id: sha256Hex(canonicalJson([orderId, at, ++this.steerSeq, message])).slice(0, 16),
      orderId,
      message,
      sender,
      at,
    };
    queue.push(directive);
    if (queue.length > 20) queue.splice(0, queue.length - 20);
    this.pendingSteers.set(orderId, queue);
    return { directive, queuedCount: queue.length };
  }

  drainPendingSteers(orderId: string): GovernanceSteerDirective[] {
    const queued = this.pendingSteers.get(orderId);
    if (!queued || queued.length === 0) return [];
    this.pendingSteers.delete(orderId);
    return queued;
  }

  restorePendingSteers(orderId: string, steers: readonly GovernanceSteerDirective[]): void {
    if (!steers.length) return;
    const existing = this.pendingSteers.get(orderId) ?? [];
    this.pendingSteers.set(orderId, [...steers, ...existing].slice(-20));
  }

  peekPendingSteers(orderId: string): readonly GovernanceSteerDirective[] {
    return [...(this.pendingSteers.get(orderId) ?? [])];
  }

  clearPendingSteers(orderId: string): void {
    this.pendingSteers.delete(orderId);
  }

  closeAll(
    onTurnEvent: (event: TurnTimelineEvent) => void,
    abortAssistantThread: (threadId: string) => void,
  ): void {
    for (const turn of this.activeTurns.values()) {
      onTurnEvent({
        domain: { rootGraphId: turn.ctx.actor.rootGraphId, branchId: turn.ctx.actor.branchId },
        orderId: turn.ctx.orderId,
        attempt: turn.ctx.attempt,
        lease: turn.ctx.lease,
        actor: turn.ctx.actor,
        at: this.now(),
        type: "cancel",
        source: "script-end",
      });
      this.cancelTurn(turn, abortAssistantThread);
    }
    for (const controllers of this.activeControllers.values()) {
      for (const ctrl of controllers) ctrl.abort();
    }
    this.activeControllers.clear();
    this.activeTurns.clear();
    for (const orderId of [...this.retainedExecutors.keys()]) {
      this.disposeRetainedExecutor(orderId);
    }
    this.pendingSteers.clear();
    this.pendingTurns.clear();
  }
}
