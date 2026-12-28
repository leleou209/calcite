/**
 * Governance Runtime Credential-Scoped Quota Circuit Breaker.
 *
 * Isolates shared quota exhaustion strictly by `(domain, providerId, accountId, credentialFingerprint)`
 * so an exhausted provider on Commander A never freezes a sibling Commander B running on a healthy
 * provider, while merging recovery timers per scope.
 */
import type { Governance as G } from "@calcite/contract";
import {
  defaultQuotaScopeId,
  type ModelConfigPair,
  type QuotaContext,
  type SharedQuotaWaitState,
} from "@calcite/node-agent";
import { compiledNodeForTurn } from "../model-rate.ts";
import type { TeamTurn, TurnTimelineEvent } from "../host.ts";
import { domainKey, type GovernanceModelController } from "./model-fallback.ts";
import type { GovernanceRuntimeDeps, ScopedQuotaBlock, Team } from "./types.ts";

export function quotaBlockKeyFor(
  domain: G.Domain,
  scope: {
    scopeId?: string;
    providerId?: string;
    accountId?: string;
    credentialFingerprint?: string;
  },
): string {
  const dKey = domainKey(domain);
  const provider = scope.providerId?.trim().toLowerCase() ?? "";
  if (provider) {
    const scopeId = defaultQuotaScopeId({
      providerId: provider,
      ...(scope.accountId ? { accountId: scope.accountId } : {}),
      ...(scope.credentialFingerprint ? { credentialFingerprint: scope.credentialFingerprint } : {}),
    });
    return `${dKey}::${scopeId}`;
  }
  if (scope.scopeId?.trim()) return `${dKey}::${scope.scopeId.trim()}`;
  return `${dKey}::unknown`;
}

export interface GovernanceQuotaGateOptions {
  deps: GovernanceRuntimeDeps;
  now: () => number;
  isStopped: () => boolean;
  isEnabled: () => boolean;
  getThreadModelOverride: (threadId: string) => ModelConfigPair | undefined;
  clearAssistantBusy: (domain: G.Domain) => void;
  onQuotaWake: (domain: G.Domain) => void;
  onTurnEvent: (event: TurnTimelineEvent) => void;
  modelController: GovernanceModelController;
}

export class GovernanceQuotaGate {
  private readonly deps: GovernanceRuntimeDeps;
  private readonly now: () => number;
  private readonly isStopped: () => boolean;
  private readonly isEnabled: () => boolean;
  private readonly getThreadModelOverride: (threadId: string) => ModelConfigPair | undefined;
  private readonly clearAssistantBusy: (domain: G.Domain) => void;
  private readonly onQuotaWake: (domain: G.Domain) => void;
  private readonly onTurnEvent: (event: TurnTimelineEvent) => void;
  private readonly modelController: GovernanceModelController;

  /** SW-2：凭据级共享额度熔断表（domainKey::scopeId → ScopedQuotaBlock）。 */
  private readonly quotaBlocked = new Map<string, ScopedQuotaBlock>();
  /** SW-2：按凭据范围合并的单一恢复定时器（blockKey → timer）。 */
  private readonly quotaTimers = new Map<string, { resetAtMs: number; timer: ReturnType<typeof setTimeout> }>();
  /** 单一恢复探针回合租约（scopeId → in-flight）：防止并发兄弟指挥官同时穿过 pre-check 惊群。 */
  private readonly activeProbeScopes = new Set<string>();
  /** 因探针在飞而暂缓的域（scopeId → domainKey → domain），探针结束后统一唤醒。 */
  private readonly probeWaiters = new Map<string, Map<string, G.Domain>>();

  constructor(opts: GovernanceQuotaGateOptions) {
    this.deps = opts.deps;
    this.now = opts.now;
    this.isStopped = opts.isStopped;
    this.isEnabled = opts.isEnabled;
    this.getThreadModelOverride = opts.getThreadModelOverride;
    this.clearAssistantBusy = opts.clearAssistantBusy;
    this.onQuotaWake = opts.onQuotaWake;
    this.onTurnEvent = opts.onTurnEvent;
    this.modelController = opts.modelController;
  }

  clearQuotaTimer(blockKey: string): void {
    const existing = this.quotaTimers.get(blockKey);
    if (existing) {
      clearTimeout(existing.timer);
      this.quotaTimers.delete(blockKey);
    }
  }

  tryClaimRecoveryProbe(scopeId: string): boolean {
    if (this.activeProbeScopes.has(scopeId)) return false;
    this.activeProbeScopes.add(scopeId);
    return true;
  }

  releaseRecoveryProbe(scopeId: string): void {
    if (!this.activeProbeScopes.delete(scopeId)) return;
    const waiters = this.probeWaiters.get(scopeId);
    this.probeWaiters.delete(scopeId);
    if (!waiters || this.isStopped() || !this.isEnabled()) return;
    const stillBlocked = this.deps.availability?.listStates().find((s) => s.scopeId === scopeId);
    if (stillBlocked && (stillBlocked.resetAtMs === undefined || stillBlocked.resetAtMs > this.now())) {
      return;
    }
    for (const dom of waiters.values()) {
      const bKey = quotaBlockKeyFor(dom, { scopeId });
      this.quotaBlocked.delete(bKey);
      this.clearQuotaTimer(bKey);
      this.onQuotaWake(dom);
    }
  }

  scheduleQuotaWake(domain: G.Domain, blockKey: string, resetAtMs: number | undefined, scopeId?: string): void {
    if (this.isStopped() || !this.isEnabled() || resetAtMs === undefined) {
      this.clearQuotaTimer(blockKey);
      return;
    }
    const now = this.now();
    // 探针已到点且在飞时，挂载到探针完成回调而非 0ms 空转定时器。
    if (resetAtMs <= now && scopeId && this.activeProbeScopes.has(scopeId)) {
      this.clearQuotaTimer(blockKey);
      let doms = this.probeWaiters.get(scopeId);
      if (!doms) {
        doms = new Map();
        this.probeWaiters.set(scopeId, doms);
      }
      doms.set(domainKey(domain), { ...domain });
      return;
    }
    const existing = this.quotaTimers.get(blockKey);
    if (existing && existing.resetAtMs === resetAtMs) return;
    this.clearQuotaTimer(blockKey);
    const delayMs = Math.max(0, resetAtMs - now);
    const timer = setTimeout(() => {
      this.quotaTimers.delete(blockKey);
      if (this.isStopped() || !this.isEnabled()) return;
      this.quotaBlocked.delete(blockKey);
      this.onQuotaWake(domain);
    }, delayMs);
    timer.unref?.();
    this.quotaTimers.set(blockKey, { resetAtMs, timer });
  }

  markQuotaBlocked(domain: G.Domain, state: SharedQuotaWaitState): void {
    const blockKey = quotaBlockKeyFor(domain, state);
    this.quotaBlocked.set(blockKey, { domain: { ...domain }, blockKey, state });
    this.clearAssistantBusy(domain);
    this.scheduleQuotaWake(domain, blockKey, state.resetAtMs, state.scopeId);
  }

  private refreshScopedQuotaBlock(blockKey: string): SharedQuotaWaitState | undefined {
    const blocked = this.quotaBlocked.get(blockKey);
    if (!blocked) return undefined;
    const availability = this.deps.availability;
    if (availability) {
      const fresh = availability.listStates().find((s) => s.scopeId === blocked.state.scopeId);
      if (!fresh) {
        this.quotaBlocked.delete(blockKey);
        this.clearQuotaTimer(blockKey);
        return undefined;
      }
      blocked.state = fresh;
      if (fresh.resetAtMs !== undefined && this.now() >= fresh.resetAtMs) {
        this.quotaBlocked.delete(blockKey);
        this.clearQuotaTimer(blockKey);
        return undefined;
      }
      this.scheduleQuotaWake(blocked.domain, blockKey, fresh.resetAtMs);
      return fresh;
    }
    if (blocked.state.resetAtMs !== undefined && this.now() >= blocked.state.resetAtMs) {
      this.quotaBlocked.delete(blockKey);
      this.clearQuotaTimer(blockKey);
      return undefined;
    }
    this.scheduleQuotaWake(blocked.domain, blockKey, blocked.state.resetAtMs);
    return blocked.state;
  }

  isCredentialQuotaBlocked(domain: G.Domain, quotaCtx: QuotaContext | undefined): SharedQuotaWaitState | undefined {
    if (!quotaCtx?.providerId?.trim()) return undefined;
    const blockKey = quotaBlockKeyFor(domain, quotaCtx);
    return this.refreshScopedQuotaBlock(blockKey);
  }

  getBlockedQuotaScopes(domain: G.Domain): SharedQuotaWaitState[] {
    const prefix = `${domainKey(domain)}::`;
    const active: SharedQuotaWaitState[] = [];
    for (const blockKey of [...this.quotaBlocked.keys()]) {
      if (!blockKey.startsWith(prefix)) continue;
      const fresh = this.refreshScopedQuotaBlock(blockKey);
      if (fresh) active.push(fresh);
    }
    return active;
  }

  private resolveOrderQuotaContext(domain: G.Domain, order: G.Order): QuotaContext | undefined {
    const custom = this.deps.resolveQuotaContext?.({ domain, order, actor: order.assignee });
    if (custom?.providerId && custom.providerId.trim()) return custom;
    if (order.assignee.kind === "assistant") {
      const override = this.getThreadModelOverride(order.assignee.threadId);
      if (override?.provider?.trim()) {
        return {
          providerId: override.provider.trim(),
          ...(override.model?.trim() ? { modelId: override.model.trim() } : {}),
        };
      }
      return undefined;
    }
    try {
      const topology = this.deps.packageStore().loadTopology(domain.rootGraphId);
      if (!topology) return undefined;
      const resolution = compiledNodeForTurn(topology, order.assignee.nodeUid, this.deps.prefabs());
      if (!resolution.ok) return undefined;
      const rootOverride = order.issuer.kind === "assistant"
        ? this.getThreadModelOverride(order.issuer.threadId)
        : undefined;
      const resolved = this.modelController.resolveCommanderTurnModel(
        topology,
        order.assignee.nodeUid,
        resolution.node.config,
        rootOverride,
      );
      if (!resolved.effectiveProvider) return undefined;
      return {
        providerId: resolved.effectiveProvider,
        ...(resolved.effectiveModel ? { modelId: resolved.effectiveModel } : {}),
      };
    } catch {
      return undefined;
    }
  }

  /** 仅当域内全部可调度订单均落在已熔断凭据上时才暂停该域轮询。 */
  isDomainQuotaBlocked(domain: G.Domain, team?: Team): boolean {
    const activeBlocks = this.getBlockedQuotaScopes(domain);
    if (activeBlocks.length === 0) return false;
    if (!team) return false;
    try {
      const orders = team.snapshot?.()?.orders;
      if (!orders || typeof orders.values !== "function") return true;
      let runnableCount = 0;
      for (const write of orders.values()) {
        const order = write?.order;
        if (!order) continue;
        if (order.status !== "issued" && order.status !== "running") continue;
        if (order.hold === "paused" || order.hold === "blocked" || order.hold === "budget") continue;
        runnableCount++;
        const ctx = this.resolveOrderQuotaContext(domain, order);
        if (!ctx) return false;
        if (!this.isCredentialQuotaBlocked(domain, ctx)) return false;
      }
      return runnableCount > 0;
    } catch {
      return false;
    }
  }

  quotaContextForTurn(
    domain: G.Domain,
    turn: TeamTurn,
    modelOverride?: { provider?: string; model?: string },
  ): QuotaContext | undefined {
    const custom = this.deps.resolveQuotaContext?.({
      domain,
      order: turn.state.order,
      actor: turn.ctx.actor,
    });
    const overrideProvider = modelOverride?.provider?.trim();
    const overrideModel = modelOverride?.model?.trim();
    if (overrideProvider && custom?.providerId && custom.providerId.trim().toLowerCase() !== overrideProvider.toLowerCase()) {
      return {
        providerId: overrideProvider,
        ...(overrideModel ? { modelId: overrideModel } : {}),
      };
    }
    if (custom?.providerId && custom.providerId.trim()) {
      return {
        ...custom,
        ...(overrideModel ? { modelId: overrideModel } : {}),
      };
    }
    if (!overrideProvider) return undefined;
    return {
      providerId: overrideProvider,
      ...(overrideModel ? { modelId: overrideModel } : {}),
    };
  }

  deferForQuota(domain: G.Domain, turn: TeamTurn, state: SharedQuotaWaitState): void {
    turn.meter.deferred = true;
    turn.meter.deferReason = "shared_quota_exhausted";
    this.markQuotaBlocked(domain, state);
    this.onTurnEvent({
      domain,
      orderId: turn.ctx.orderId,
      attempt: turn.ctx.attempt,
      lease: turn.ctx.lease,
      actor: turn.ctx.actor,
      at: this.now(),
      type: "cancel",
      source: `shared-quota-wait:${state.scopeId}`,
    });
  }

  clearAllQuota(): void {
    for (const key of [...this.quotaTimers.keys()]) {
      this.clearQuotaTimer(key);
    }
    this.quotaBlocked.clear();
    this.activeProbeScopes.clear();
    this.probeWaiters.clear();
  }
}
