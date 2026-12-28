/**
 * Governance Runtime Commander Turn Runner.
 *
 * Extracted from `turn-executor.ts` so every runtime module stays lean (<= 500 lines).
 * Handles commander node compilation, root override inheritance, persistent session reuse,
 * ordered model fallback, streaming SSE hooks, timeout yield, and provenance recording.
 */
import type { ExecutorCreateContextV2, Governance as G } from "@calcite/contract";
import {
  isQuotaExhaustedError,
  type SharedQuotaWaitState,
} from "@calcite/node-agent";
import { compiledNodeForTurn } from "../model-rate.ts";
import type { TeamTurn } from "../host.ts";
import type { GovernanceEventBridge } from "./event-bridge.ts";
import {
  isRateLimitOrQuotaErrorText,
  toDelegationModelSource,
  type GovernanceModelController,
} from "./model-fallback.ts";
import type { GovernanceQuotaGate } from "./quota-gate.ts";
import type { CommanderSessionPool } from "./session-pool.ts";
import type { GovernanceRuntimeDeps, PendingTurn, Team } from "./types.ts";

export interface CommanderTurnRunnerDeps {
  deps: GovernanceRuntimeDeps;
  now: () => number;
  turnBudgetFor: (turn: TeamTurn) => number;
  getThreadModelOverride: (threadId: string) => { provider?: string; model?: string } | undefined;
  getTeam: (domain: G.Domain) => Promise<Team>;
  eventBridge: GovernanceEventBridge;
  modelController: GovernanceModelController;
  quotaGate: GovernanceQuotaGate;
  sessionPool: CommanderSessionPool;
}

async function traceRootModelOverride(
  runner: CommanderTurnRunnerDeps,
  domain: G.Domain,
  order: G.Order,
): Promise<{ provider?: string; model?: string } | undefined> {
  try {
    const team = await runner.getTeam(domain);
    const snap = team.snapshot();
    let cursor: G.Order | undefined = order;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      if (cursor.issuer.kind === "assistant") {
        return runner.getThreadModelOverride(cursor.issuer.threadId);
      }
      cursor = cursor.parent ? snap.orders.get(cursor.parent.orderId)?.order : undefined;
    }
  } catch {
    /* 追溯失败时退回直属 issuer 解析 */
  }
  return undefined;
}

export async function executeCommanderTurn(
  runner: CommanderTurnRunnerDeps,
  domain: G.Domain,
  turn: TeamTurn,
): Promise<void> {
  const actor = turn.ctx.actor;
  if (actor.kind !== "commander") return;
  if (actor.chamberPath.length > 0) {
    throw new Error("M1 暂不支持室内指挥官的治理回合，请在顶层辖区处理");
  }
  const topology = runner.deps.packageStore().loadTopology(domain.rootGraphId);
  if (topology === undefined) throw new Error("工作图已不存在，无法运行治理回合");
  const resolution = compiledNodeForTurn(topology, actor.nodeUid, runner.deps.prefabs());
  if (!resolution.ok) throw new Error(`治理任务端点不可用：${resolution.reason}`);
  const missionCabinetId = (turn as TeamTurn & { missionCabinet?: { cabinetId?: string } })
    .missionCabinet?.cabinetId?.trim() || undefined;
  const node = missionCabinetId
    ? {
        ...resolution.node,
        config: {
          ...resolution.node.config,
          cabinetMounts: [...new Set([...(resolution.node.config.cabinetMounts ?? []), missionCabinetId])],
        },
      }
    : resolution.node;
  if (node.config.authority?.role !== "commander") {
    throw new Error(`治理任务端点不是指挥官节点：${actor.nodeUid}`);
  }

  const rootModelOverride = await traceRootModelOverride(runner, domain, turn.state.order);
  const resolvedCommanderModel = runner.modelController.resolveCommanderTurnModel(
    topology,
    actor.nodeUid,
    node.config,
    rootModelOverride,
  );
  const primaryOverride = resolvedCommanderModel.modelOverride;
  const fallbacks = runner.modelController.resolveCommanderFallbackCandidates(
    domain,
    turn,
    topology,
    node,
    primaryOverride,
  );
  const candidates: Array<{
    override: { provider?: string; model?: string } | undefined;
    label: string;
  }> = [
    {
      override: primaryOverride,
      label: `${resolvedCommanderModel.effectiveProvider ?? primaryOverride?.provider ?? "default"}/${resolvedCommanderModel.effectiveModel ?? primaryOverride?.model ?? "default"}`,
    },
    ...fallbacks.map((fb) => ({
      override: fb,
      label: `${fb.provider ?? "default"}/${fb.model ?? "default"}`,
    })),
  ];

  const sessionKey = runner.sessionPool.sessionKeyFor(domain, turn.ctx.orderId, turn.ctx.attempt);
  const existingRetained = runner.sessionPool.getRetainedExecutor(turn.ctx.orderId);
  if (
    existingRetained &&
    (existingRetained.sessionKey !== sessionKey ||
      existingRetained.actorUid !== node.uid ||
      existingRetained.missionCabinetId !== missionCabinetId)
  ) {
    runner.sessionPool.disposeRetainedExecutor(turn.ctx.orderId);
  }

  const limit = runner.turnBudgetFor(turn);
  if (limit <= 0) {
    turn.meter.cancelSource = "order-expired";
    return;
  }

  let lastQuotaWaitState: SharedQuotaWaitState | undefined;
  let lastError: string | undefined;

  for (let candIdx = 0; candIdx < candidates.length; candIdx++) {
    const candidate = candidates[candIdx]!;
    const activeOverride = candidate.override;
    const activeProvider = activeOverride?.provider ?? (candIdx === 0 ? resolvedCommanderModel.effectiveProvider : undefined);
    const activeModel = activeOverride?.model ?? (candIdx === 0 ? resolvedCommanderModel.effectiveModel : undefined);
    if (activeProvider) turn.meter.effectiveProvider = activeProvider;
    if (activeModel) turn.meter.effectiveModel = activeModel;
    turn.meter.modelSource = candIdx === 0 ? resolvedCommanderModel.modelSource : "fallback";

    const quotaCtx = runner.quotaGate.quotaContextForTurn(
      domain,
      turn,
      activeOverride ?? (candIdx === 0 ? rootModelOverride : undefined),
    );
    let preBlockedState: SharedQuotaWaitState | undefined;
    let claimedProbeScopeId: string | undefined;
    if (candIdx === 0 && resolvedCommanderModel.availability &&
        !resolvedCommanderModel.availability.allowed &&
        !resolvedCommanderModel.availability.probeNeeded) {
      preBlockedState = resolvedCommanderModel.availability.state;
    }
    if (!preBlockedState && runner.deps.availability && quotaCtx) {
      const gate = runner.deps.availability.checkQuotaGate(quotaCtx);
      if (!gate.allowed) {
        if (gate.probeNeeded && runner.quotaGate.tryClaimRecoveryProbe(gate.state.scopeId)) {
          claimedProbeScopeId = gate.state.scopeId;
        } else {
          preBlockedState = gate.state;
        }
      }
    }
    if (!preBlockedState && !claimedProbeScopeId) {
      preBlockedState = runner.quotaGate.isCredentialQuotaBlocked(domain, quotaCtx);
    }
    if (preBlockedState) {
      lastQuotaWaitState = preBlockedState;
      if (candIdx + 1 < candidates.length) {
        const nextCand = candidates[candIdx + 1]!;
        runner.eventBridge.onTurnEvent({
          domain,
          orderId: turn.ctx.orderId,
          attempt: turn.ctx.attempt,
          lease: turn.ctx.lease,
          actor: turn.ctx.actor,
          at: runner.now(),
          type: "tool",
          tool: "model-fallback",
          ok: true,
          durationMs: 0,
          wrote: false,
          actionId: `${candidate.label}->${nextCand.label}`,
          error: `quota-blocked:${preBlockedState.scopeId}`,
        });
        continue;
      }
      runner.quotaGate.deferForQuota(domain, turn, preBlockedState);
      return;
    }

    if (candIdx > 0) {
      runner.sessionPool.disposeRetainedExecutor(turn.ctx.orderId);
    }

    const retained = runner.sessionPool.getRetainedExecutor(turn.ctx.orderId);
    const reusingRetained =
      retained !== undefined &&
      retained.sessionKey === sessionKey &&
      retained.actorUid === node.uid &&
      retained.missionCabinetId === missionCabinetId;
    const runId = reusingRetained ? retained.runId : runner.sessionPool.runIdFor(turn);

    const pending: PendingTurn = {
      turn,
      consumed: false,
      sessionKey,
      ...(rootModelOverride ? { rootModelOverride } : {}),
      ...(activeOverride ? { resolvedModelOverride: activeOverride } : {}),
    };
    const abort = new AbortController();
    runner.sessionPool.addAbortController(turn.ctx.orderId, abort);
    pending.abort = () => abort.abort();
    runner.sessionPool.registerPendingTurn(runId, pending);

    const ctx: ExecutorCreateContextV2 = {
      workspaceDir: runner.deps.workspaceDir(),
      graphId: domain.rootGraphId,
      runId,
      branchId: domain.branchId,
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (turn.meter.cancelSource === undefined) turn.meter.cancelSource = "turn-timeout";
      abort.abort();
    }, limit);
    timer.unref?.();

    const startedAt = runner.now();
    runner.eventBridge.onTurnEvent({
      domain,
      orderId: turn.ctx.orderId,
      attempt: turn.ctx.attempt,
      lease: turn.ctx.lease,
      actor: turn.ctx.actor,
      at: startedAt,
      type: "tool",
      tool: "pi-turn",
      ok: true,
      durationMs: 0,
      wrote: false,
    });
    runner.eventBridge.emitStreamEvent({
      type: "governance_turn_started",
      data: {
        rootGraphId: domain.rootGraphId,
        branchId: domain.branchId,
        orderId: turn.ctx.orderId,
        actor: turn.ctx.actor,
        attempt: turn.ctx.attempt,
        model: activeModel ?? node.config.model ?? null,
        provider: activeProvider ?? node.config.provider ?? null,
        at: startedAt,
      },
    });

    const streamHooks = runner.eventBridge.createCommanderStreamHooks(domain, turn.ctx.orderId, turn.ctx.actor);
    const steers = runner.sessionPool.drainPendingSteers(turn.ctx.orderId);
    const inputParts: string[] = [];
    if (steers.length > 0) {
      inputParts.push(
        "【中途引导指令（请在本回合优先响应）】\n" +
        steers.map((s) => `- [${s.sender}] ${s.message}`).join("\n"),
      );
    }
    if (turn.referenceIssues?.length) {
      inputParts.push(
        "Unavailable references. Request replacements or select valid references explicitly: " +
        JSON.stringify(turn.referenceIssues),
      );
    }

    let outcome = "ok";
    let shouldDisposeExecutor = false;
    let retryNextCandidate = false;
    try {
      const executor = reusingRetained
        ? retained.executor
        : await runner.deps.executorFactory().create(node, ctx);
      if (!reusingRetained && executor) {
        runner.sessionPool.setRetainedExecutor(turn.ctx.orderId, {
          sessionKey,
          runId,
          actorUid: node.uid,
          orderId: turn.ctx.orderId,
          attempt: turn.ctx.attempt,
          ...(missionCabinetId ? { missionCabinetId } : {}),
          executor,
        });
      }
      const result = await executor.execute({
        node,
        ...(turn.taskMaterials ? { taskMaterials: turn.taskMaterials } : {}),
        input: inputParts.join("\n\n"),
        entry: 1,
        blackboardSlice: {},
        cwd: ctx.workspaceDir,
        signal: abort.signal,
        hooks: streamHooks,
      });
      if (result.cost !== undefined && Number.isFinite(result.cost.estimatedUsd)) {
        if (result.cost.estimatedUsd > 0) {
          turn.meter.actualMicros = Math.max(0, Math.ceil(result.cost.estimatedUsd * 1e6));
        }
        turn.meter.usage = {
          inputTokens: result.cost.inputTokens,
          outputTokens: result.cost.outputTokens,
          cacheReadTokens: result.cost.cacheReadTokens,
          estimatedUsd: result.cost.estimatedUsd,
          ...(typeof result.cost.model === "string" ? { model: result.cost.model } : {}),
        };
        if (typeof result.cost.model === "string" && result.cost.model.trim()) {
          turn.meter.effectiveModel = result.cost.model.trim();
        }
      }
      if (turn.meter.effectiveProvider || turn.meter.effectiveModel) {
        runner.modelController.recordObservedProvenance(turn.ctx.orderId, {
          effectiveProvider: turn.meter.effectiveProvider ?? null,
          effectiveModel: turn.meter.effectiveModel ?? null,
          modelSource: toDelegationModelSource(
            candIdx === 0 ? resolvedCommanderModel.modelSource : "default",
          ),
          modelIsExpectedOnly: false,
        });
      }
      if (result.error !== undefined && result.error.length > 0) {
        shouldDisposeExecutor = true;
        if (result.error.startsWith("request_timeout")) {
          turn.meter.cancelSource = "request-timeout";
          outcome = "timeout";
        } else if (result.error === "aborted" && turn.meter.cancelSource === undefined) {
          turn.meter.cancelSource = "turn-cancel";
          outcome = "aborted";
        } else {
          outcome = timedOut ? "timeout" : "error";
        }
        const afterState = await runner.getTeam(domain);
        const order = afterState.snapshot().orders.get(turn.ctx.orderId)?.order;
        const wrote = turn.meter.lastAction !== undefined ||
          (order !== undefined && order.revision !== turn.ctx.revision);
        if ((timedOut || turn.meter.cancelSource !== undefined) && wrote) {
          turn.meter.yielded = true;
          outcome = "yielded";
          runner.eventBridge.onTurnEvent({
            domain,
            orderId: turn.ctx.orderId,
            attempt: turn.ctx.attempt,
            lease: turn.ctx.lease,
            actor: turn.ctx.actor,
            at: runner.now(),
            type: "cancel",
            source: (timedOut ? "turn-timeout" : turn.meter.cancelSource ?? "cancel") + ":yield-with-progress",
          });
          return;
        }

        let quotaState: SharedQuotaWaitState | undefined;
        let isRateLimited = false;
        if (isQuotaExhaustedError(result.error)) {
          quotaState = result.error.state;
        } else if (result.error.trimStart().startsWith("共享额度已用尽")) {
          if (runner.deps.availability && quotaCtx) {
            const activeGate = runner.deps.availability.checkQuotaGate(quotaCtx);
            if (!activeGate.allowed) quotaState = activeGate.state;
          }
        } else if (runner.deps.availability && quotaCtx) {
          const obs = runner.deps.availability.observeError(quotaCtx, result.error);
          if (obs.category === "shared_quota_exhausted") {
            quotaState = runner.deps.availability.listStates().find((s) => s.scopeId === obs.sharedQuotaScopeId);
          } else if (obs.category === "transient_rate_limit") {
            isRateLimited = true;
          }
        }
        if (!isRateLimited && isRateLimitOrQuotaErrorText(result.error)) {
          isRateLimited = true;
        }
        if (quotaState) {
          runner.quotaGate.markQuotaBlocked(domain, quotaState);
          lastQuotaWaitState = quotaState;
        }

        if (!wrote && (quotaState !== undefined || isRateLimited) && candIdx + 1 < candidates.length) {
          const nextCand = candidates[candIdx + 1]!;
          outcome = "fallback";
          retryNextCandidate = true;
          runner.sessionPool.restorePendingSteers(turn.ctx.orderId, steers);
          runner.eventBridge.onTurnEvent({
            domain,
            orderId: turn.ctx.orderId,
            attempt: turn.ctx.attempt,
            lease: turn.ctx.lease,
            actor: turn.ctx.actor,
            at: runner.now(),
            type: "tool",
            tool: "model-fallback",
            ok: true,
            durationMs: Math.max(0, runner.now() - startedAt),
            wrote: false,
            actionId: `${candidate.label}->${nextCand.label}`,
            error: result.error.slice(0, 160),
          });
          continue;
        }

        if (quotaState) {
          outcome = "deferred";
          runner.sessionPool.restorePendingSteers(turn.ctx.orderId, steers);
          runner.quotaGate.deferForQuota(domain, turn, quotaState);
          return;
        }
        lastError = result.error;
        throw new Error(result.error);
      }
      if (!pending.consumed) {
        shouldDisposeExecutor = true;
        outcome = "error";
        runner.sessionPool.restorePendingSteers(turn.ctx.orderId, steers);
        throw new Error("治理回合没有被执行器领取，请检查指挥官节点与治理工具");
      }
      if (runner.deps.availability && quotaCtx && !turn.meter.yielded) {
        runner.deps.availability.recordSuccess(quotaCtx);
      }
      turn.meter.lastAction = turn.meter.lastAction ?? "pi-turn";
      return;
    } catch (err) {
      shouldDisposeExecutor = true;
      if (outcome === "ok") outcome = timedOut ? "timeout" : "error";
      if (!pending.consumed) runner.sessionPool.restorePendingSteers(turn.ctx.orderId, steers);
      throw err;
    } finally {
      clearTimeout(timer);
      if (claimedProbeScopeId) {
        runner.quotaGate.releaseRecoveryProbe(claimedProbeScopeId);
      }
      runner.sessionPool.deletePendingTurn(runId);
      runner.sessionPool.removeAbortController(turn.ctx.orderId, abort);
      const finishedAt = runner.now();
      const elapsed = Math.max(0, finishedAt - startedAt);
      runner.eventBridge.onTurnEvent({
        domain,
        orderId: turn.ctx.orderId,
        attempt: turn.ctx.attempt,
        lease: turn.ctx.lease,
        actor: turn.ctx.actor,
        at: finishedAt,
        type: "tool",
        tool: "pi-turn-result",
        ok: !timedOut && outcome !== "error" && outcome !== "aborted",
        durationMs: elapsed,
        wrote: turn.meter.lastAction !== undefined,
        ...(timedOut ? { error: "回合到达时限" } : {}),
      });
      runner.eventBridge.emitStreamEvent({
        type: "governance_turn_finished",
        data: {
          rootGraphId: domain.rootGraphId,
          branchId: domain.branchId,
          orderId: turn.ctx.orderId,
          actor: turn.ctx.actor,
          outcome,
          inputTokens: turn.meter.usage?.inputTokens ?? 0,
          outputTokens: turn.meter.usage?.outputTokens ?? 0,
          estimatedUsd: turn.meter.usage?.estimatedUsd ?? 0,
          durationMs: elapsed,
          at: finishedAt,
        },
      });
      if (shouldDisposeExecutor || retryNextCandidate) {
        runner.sessionPool.disposeRetainedExecutor(turn.ctx.orderId);
      }
    }
  }

  if (lastQuotaWaitState) {
    runner.quotaGate.deferForQuota(domain, turn, lastQuotaWaitState);
    return;
  }
  if (lastError) throw new Error(lastError);
}
