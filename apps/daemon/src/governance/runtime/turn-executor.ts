/**
 * Governance Runtime Turn Executor (Assistant Turns, Lease Heartbeat & Tool Boundary Proxy).
 *
 * Owns:
 * - `claimOfTurn` mapping `TeamTurn` -> `AssistantGovernanceClaim` (with Direct Depth-1 fields)
 * - Tool-boundary Proxy (`wrapPort`) with timeline telemetry & peer `postBoardMessage` immediate wakeup
 * - Lease heartbeat (`keepLease`) and budget upper-bound estimation (`turnBudget`)
 * - Root Assistant turn execution + Root Model Provenance recording
 * - Delegation to `executeCommanderTurn` for subordinate commanders
 */
import {
  remainingTurnMs,
  type Governance as G,
} from "@calcite/contract";
import type { AssistantGovernanceClaim, AssistantService } from "@calcite/copilot";
import { isQuotaExhaustedError } from "@calcite/node-agent";
import type {
  TeamTurn,
  TurnBudgetDecision,
  TurnBudgetInput,
} from "../host.ts";
import type { ModelCallKind } from "../budget.ts";
import { executeCommanderTurn } from "./commander-executor.ts";
import type { GovernanceEventBridge } from "./event-bridge.ts";
import type { GovernanceModelController } from "./model-fallback.ts";
import type { GovernanceQuotaGate } from "./quota-gate.ts";
import type { CommanderSessionPool } from "./session-pool.ts";
import type {
  BoardPostWakePayload,
  GovernanceRuntimeDeps,
  Team,
} from "./types.ts";

/** TeamTurn → copilot 的 AssistantGovernanceClaim（身份与端口都来自宿主领取结果）。 */
export function claimOfTurn(
  turn: TeamTurn,
  options?: {
    modelOverride?: { provider?: string; model?: string };
    turnBudgetMs?: number;
  },
): AssistantGovernanceClaim {
  let serial = 0;
  const turnExt = turn as TeamTurn & {
    missionCabinet?: unknown;
    ephemeralWorkers?: unknown;
  };
  return {
    ctx: turn.ctx,
    state: turn.state,
    readJournal: turn.readJournal,
    members: turn.members,
    teamBrief: turn.teamBrief,
    reports: turn.reports,
    children: turn.children,
    requests: turn.requests,
    messages: turn.messages,
    ...(turn.threads ? { threads: turn.threads } : {}),
    ...(turn.pendingChildThreads ? { pendingChildThreads: turn.pendingChildThreads } : {}),
    ...(turn.returnedEscalations ? { returnedEscalations: turn.returnedEscalations } : {}),
    ...(turn.mountedCabinets ? { mountedCabinets: turn.mountedCabinets } : {}),
    ...(turn.artifacts?.length ? { artifacts: turn.artifacts } : {}),
    ...(turn.boardMessages?.length ? { boardMessages: turn.boardMessages } : {}),
    ...(turnExt.missionCabinet !== undefined ? { missionCabinet: turnExt.missionCabinet } : {}),
    ...(turnExt.ephemeralWorkers !== undefined ? { ephemeralWorkers: turnExt.ephemeralWorkers } : {}),
    childReports: turn.childReports,
    port: turn.port,
    actionId: (tool, callId) => `gov:${turn.ctx.orderId}:${turn.ctx.lease}:${++serial}:${tool}:${callId}`,
    meter: turn.meter,
    ...(options?.modelOverride !== undefined ? { modelOverride: { ...options.modelOverride } } : {}),
    ...(options?.turnBudgetMs !== undefined ? { turnBudgetMs: options.turnBudgetMs } : {}),
  } as AssistantGovernanceClaim;
}

export function isOrderInactiveForExecution(order: G.Order | undefined): boolean {
  if (!order) return false;
  return (
    order.status === "cancelled" ||
    order.status === "superseded" ||
    order.status === "accepted" ||
    order.hold === "paused"
  );
}

export interface GovernanceTurnExecutorOptions {
  deps: GovernanceRuntimeDeps;
  now: () => number;
  getAssistantService: () => AssistantService | undefined;
  getThreadModelOverride: (threadId: string) => { provider?: string; model?: string } | undefined;
  abortAssistantThread: (threadId: string) => void;
  markAssistantBusy: (domain: G.Domain) => void;
  scheduleDomain: (domain: G.Domain, delayMs: number) => void;
  getTeam: (domain: G.Domain) => Promise<Team>;
  onBoardPostWake: (domain: G.Domain, payload: BoardPostWakePayload) => void;
  eventBridge: GovernanceEventBridge;
  modelController: GovernanceModelController;
  quotaGate: GovernanceQuotaGate;
  sessionPool: CommanderSessionPool;
}

export class GovernanceTurnExecutor {
  private readonly deps: GovernanceRuntimeDeps;
  private readonly now: () => number;
  private readonly getAssistantService: () => AssistantService | undefined;
  private readonly getThreadModelOverride: (threadId: string) => { provider?: string; model?: string } | undefined;
  private readonly abortAssistantThread: (threadId: string) => void;
  private readonly markAssistantBusy: (domain: G.Domain) => void;
  private readonly scheduleDomain: (domain: G.Domain, delayMs: number) => void;
  private readonly getTeam: (domain: G.Domain) => Promise<Team>;
  private readonly onBoardPostWake: (domain: G.Domain, payload: BoardPostWakePayload) => void;
  private readonly eventBridge: GovernanceEventBridge;
  private readonly modelController: GovernanceModelController;
  private readonly quotaGate: GovernanceQuotaGate;
  private readonly sessionPool: CommanderSessionPool;

  constructor(opts: GovernanceTurnExecutorOptions) {
    this.deps = opts.deps;
    this.now = opts.now;
    this.getAssistantService = opts.getAssistantService;
    this.getThreadModelOverride = opts.getThreadModelOverride;
    this.abortAssistantThread = opts.abortAssistantThread;
    this.markAssistantBusy = opts.markAssistantBusy;
    this.scheduleDomain = opts.scheduleDomain;
    this.getTeam = opts.getTeam;
    this.onBoardPostWake = opts.onBoardPostWake;
    this.eventBridge = opts.eventBridge;
    this.modelController = opts.modelController;
    this.quotaGate = opts.quotaGate;
    this.sessionPool = opts.sessionPool;
  }

  private budgetKind(input: TurnBudgetInput): ModelCallKind {
    if (input.actor.kind === "assistant") return "assistant-governance";
    if (input.order.attempt > 1) return "retry";
    return "commander";
  }

  /** 单回合运行上限：无硬截止返回技术上限；有硬截止严守 deadlineMs - now。 */
  turnBudgetFor(turn: TeamTurn): number {
    const cap = Math.max(1_000, this.deps.turnBudgetMs ?? 180_000);
    return remainingTurnMs(turn.state.order, this.now(), cap);
  }

  /** 预算先于调用：按可验证的输入字节上界 + 受限输出计算费用上界。 */
  turnBudget(input: TurnBudgetInput): TurnBudgetDecision | undefined {
    const rate = this.deps.modelRates?.({ order: input.order, actor: input.actor });
    if (rate === undefined) return undefined;
    if ("reason" in rate) return { ok: false, reason: rate.reason };
    const inputTokens = Math.max(1, input.inputBytes + 32_768);
    if (!Number.isSafeInteger(inputTokens)) {
      return { ok: false, reason: "本回合输入上界超出安全范围，无法核定费用" };
    }
    return {
      ok: true,
      callId: `model/${input.order.id}/${input.order.attempt}/${input.lease}`,
      kind: this.budgetKind(input),
      inputTokens,
      maxOutputTokens: Math.max(1, Math.floor(rate.maxOutputTokens)),
      rates: rate.rates,
    };
  }

  /** provider 未上报费用时用已核实费率与 token 数补齐实际消费（保留 token 口径）。 */
  private fillMeterFromTokens(turn: TeamTurn): void {
    const usage = turn.meter.usage;
    if (usage === undefined || turn.meter.actualMicros !== undefined) return;
    const rate = this.deps.modelRates?.({ order: turn.state.order, actor: turn.ctx.actor });
    if (rate === undefined || "reason" in rate) return;
    const micros = Math.ceil((usage.inputTokens ?? 0) * rate.rates.input +
      (usage.outputTokens ?? 0) * rate.rates.output);
    if (Number.isSafeInteger(micros) && micros >= 0) turn.meter.actualMicros = micros;
  }

  /** 跨租期续租：按调度租约的 1/3 周期续租；失败立即取消在途回合。 */
  keepLease(team: Team, turn: TeamTurn): () => void {
    const intervalMs = Math.max(100, Math.floor(team.leaseTtlMs / 3));
    const timer = setInterval(() => {
      try {
        team.renew(turn.ctx);
      } catch (err) {
        if (turn.meter.cancelSource === undefined) {
          turn.meter.cancelSource = "lease-lost";
          turn.meter.yielded = true;
        }
        this.eventBridge.onTurnEvent({
          domain: { rootGraphId: turn.ctx.actor.rootGraphId, branchId: turn.ctx.actor.branchId },
          orderId: turn.ctx.orderId,
          attempt: turn.ctx.attempt,
          lease: turn.ctx.lease,
          actor: turn.ctx.actor,
          at: this.now(),
          type: "cancel",
          source: "lease-lost:" + (err instanceof Error ? err.message.slice(0, 120) : String(err)),
        });
        this.sessionPool.cancelTurn(turn, this.abortAssistantThread);
      }
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /**
   * 工具边界观测：记录工具名、相对耗时、成功/失败与回执动作；
   * 并在指挥官调用 `postBoardMessage` 后立刻唤醒等待兄弟单 / 实时引导在途兄弟会话。
   */
  wrapPort(turn: TeamTurn): G.CommanderPort {
    const port = turn.port;
    const { orderId, attempt, lease, actor } = turn.ctx;
    const domain: G.Domain = { rootGraphId: actor.rootGraphId, branchId: actor.branchId };
    const timeline = this.eventBridge.timeline;
    const now = this.now;
    const onBoardPostWake = this.onBoardPostWake;

    const timed = <T>(name: string, call: () => Promise<T>): Promise<T> => {
      const startedAt = now();
      return call().then(
        (value) => {
          const receipt = value as { actionId?: unknown };
          const wrote = typeof receipt?.actionId === "string";
          if (wrote) turn.meter.lastAction = name;
          timeline.record(timeline.event({
            domain,
            orderId,
            attempt,
            lease,
            actor,
            type: "tool",
            tool: name,
            ok: true,
            durationMs: Math.max(0, now() - startedAt),
            wrote,
            ...(wrote ? { actionId: String(receipt.actionId) } : {}),
          }));
          if (name === "postBoardMessage" || name === "boardPost") {
            if (value && typeof value === "object") {
              onBoardPostWake(domain, value as BoardPostWakePayload);
            }
          }
          return value;
        },
        (err: unknown) => {
          timeline.record(timeline.event({
            domain,
            orderId,
            attempt,
            lease,
            actor,
            type: "tool",
            tool: name,
            ok: false,
            wrote: false,
            durationMs: Math.max(0, now() - startedAt),
            error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
          }));
          throw err;
        },
      );
    };

    return new Proxy(port, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver) as unknown;
        if (typeof property !== "string" || typeof value !== "function" || property === "then") return value;
        return (...args: unknown[]) =>
          timed(property, () => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args));
      },
    }) as G.CommanderPort;
  }

  async handleTurn(domain: G.Domain, turn: TeamTurn, team: Team): Promise<void> {
    const observed: TeamTurn = { ...turn, port: this.wrapPort(turn) };
    const activeRunId = this.sessionPool.runIdFor(observed);
    this.sessionPool.registerActiveTurn(activeRunId, observed);
    const stopLease = this.keepLease(team, observed);
    const startedAt = this.now();
    try {
      let latestOrder: G.Order | undefined = observed.state.order;
      try {
        latestOrder = team.snapshot?.()?.orders?.get(observed.ctx.orderId)?.order ?? latestOrder;
      } catch {
        /* snapshot 不可用时沿用 turn.state.order */
      }
      if (isOrderInactiveForExecution(latestOrder)) {
        observed.meter.deferred = true;
        observed.meter.deferReason = "order-inactive";
        return;
      }
      if (observed.ctx.actor.kind === "assistant") {
        await this.runAssistantTurn(domain, observed);
        return;
      }
      if (observed.ctx.actor.kind === "commander") {
        await executeCommanderTurn(
          {
            deps: this.deps,
            now: this.now,
            turnBudgetFor: (t) => this.turnBudgetFor(t),
            getThreadModelOverride: this.getThreadModelOverride,
            getTeam: this.getTeam,
            eventBridge: this.eventBridge,
            modelController: this.modelController,
            quotaGate: this.quotaGate,
            sessionPool: this.sessionPool,
          },
          domain,
          observed,
        );
        return;
      }
      throw new Error("不支持的治理端点");
    } finally {
      this.fillMeterFromTokens(observed);
      const usage = observed.meter.usage;
      this.eventBridge.onTurnEvent({
        domain,
        orderId: observed.ctx.orderId,
        attempt: observed.ctx.attempt,
        lease: observed.ctx.lease,
        actor: observed.ctx.actor,
        at: this.now(),
        type: "model",
        durationMs: Math.max(0, this.now() - startedAt),
        ...(usage?.model !== undefined ? { model: usage.model } : {}),
        ...(observed.meter.effectiveProvider !== undefined ? { effectiveProvider: observed.meter.effectiveProvider } : {}),
        ...(observed.meter.effectiveModel !== undefined ? { effectiveModel: observed.meter.effectiveModel } : {}),
        ...(observed.meter.modelSource !== undefined ? { modelSource: observed.meter.modelSource } : {}),
        ...(usage?.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
        ...(usage?.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
        ...(usage?.estimatedUsd !== undefined ? { estimatedUsd: usage.estimatedUsd } : {}),
        ...(observed.meter.actualMicros !== undefined ? { actualMicros: observed.meter.actualMicros } : {}),
        ...(observed.meter.cancelSource !== undefined ? { cancelSource: observed.meter.cancelSource } : {}),
        ...(observed.meter.lastAction !== undefined ? { lastAction: observed.meter.lastAction } : {}),
      });
      stopLease();
      this.sessionPool.deleteActiveTurn(activeRunId);
    }
  }

  private async runAssistantTurn(domain: G.Domain, turn: TeamTurn): Promise<void> {
    const actor = turn.ctx.actor;
    if (actor.kind !== "assistant") return;
    const service = this.getAssistantService();
    if (service === undefined) throw new Error("治理助手服务尚未就绪");
    if (service.isThreadBusy(actor.threadId)) {
      this.markAssistantBusy(domain);
      turn.meter.deferred = true;
      turn.meter.deferReason = "用户对话优先";
      return;
    }
    const bound = await service.ensureGovernance(actor.threadId, actor.rootGraphId, actor.branchId);
    if (!bound) return;
    const turnBudgetMs = this.turnBudgetFor(turn);
    if (turnBudgetMs <= 0) {
      turn.meter.cancelSource = "order-expired";
      return;
    }
    const modelOverride = this.getThreadModelOverride(actor.threadId);
    const quotaCtx = this.quotaGate.quotaContextForTurn(domain, turn, modelOverride);
    const cachedBlock = this.quotaGate.isCredentialQuotaBlocked(domain, quotaCtx);
    if (cachedBlock && !this.deps.availability) {
      this.quotaGate.deferForQuota(domain, turn, cachedBlock);
      return;
    }
    let awaitingProbeResult = false;
    let claimedProbeScopeId: string | undefined;
    if (this.deps.availability && quotaCtx) {
      const gate = this.deps.availability.checkQuotaGate(quotaCtx);
      if (!gate.allowed) {
        if (gate.probeNeeded && this.quotaGate.tryClaimRecoveryProbe(gate.state.scopeId)) {
          awaitingProbeResult = true;
          claimedProbeScopeId = gate.state.scopeId;
        } else {
          this.quotaGate.deferForQuota(domain, turn, gate.state);
          return;
        }
      }
    }
    try {
      await service.handleGovernanceTurn(actor.threadId, claimOfTurn(turn, {
        modelOverride,
        turnBudgetMs,
      }));
      if (!turn.meter.deferred) {
        this.modelController.recordAssistantObservedProvenance(domain, turn, modelOverride);
      }
      if (this.deps.availability && quotaCtx && !turn.meter.deferred && !turn.meter.yielded && awaitingProbeResult) {
        const afterGate = this.deps.availability.checkQuotaGate(quotaCtx);
        if (!afterGate.allowed && afterGate.state.probeInFlight !== true) {
          this.quotaGate.deferForQuota(domain, turn, afterGate.state);
          return;
        }
      }
      if (this.deps.availability && quotaCtx && !turn.meter.deferred && !turn.meter.yielded) {
        this.deps.availability.recordSuccess(quotaCtx);
      }
    } catch (err) {
      if (isQuotaExhaustedError(err)) {
        this.quotaGate.deferForQuota(domain, turn, err.state);
        return;
      }
      const errMsg = err instanceof Error ? err.message : String(err ?? "");
      if (this.deps.availability && quotaCtx) {
        if (errMsg.trimStart().startsWith("共享额度已用尽")) {
          const activeGate = this.deps.availability.checkQuotaGate(quotaCtx);
          if (!activeGate.allowed) {
            this.quotaGate.deferForQuota(domain, turn, activeGate.state);
            return;
          }
        } else {
          const obs = this.deps.availability.observeError(quotaCtx, err);
          if (obs.category === "shared_quota_exhausted") {
            const waitState = this.deps.availability.listStates().find((s) => s.scopeId === obs.sharedQuotaScopeId);
            if (waitState) {
              this.quotaGate.deferForQuota(domain, turn, waitState);
              return;
            }
          }
        }
      }
      throw err;
    } finally {
      if (claimedProbeScopeId) {
        this.quotaGate.releaseRecoveryProbe(claimedProbeScopeId);
      }
    }
    if (!this.quotaGate.isDomainQuotaBlocked(domain, await this.getTeam(domain).catch(() => undefined))) {
      this.scheduleDomain(domain, 0);
    }
  }
}
