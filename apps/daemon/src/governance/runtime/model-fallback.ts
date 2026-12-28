/**
 * Governance Runtime Model Resolution, Ordered Fallbacks & Observed Provenance.
 *
 * Owns:
 * - Commander, Root Assistant, and Ephemeral Worker model resolution
 * - Observed model provenance tracking (eliminating `effectiveModel: null` on root & commanders)
 * - Ordered `fallbackModels` candidate compilation
 */
import {
  canonicalJson,
  type CompiledNodePlan,
  type Governance as G,
  type GraphTopologyDef,
  type NodeConfig,
} from "@calcite/contract";
import type {
  GovernanceModelResolutionParams,
  GovernanceModelResolutionResult,
  GovernanceResolvedSource,
  ModelConfigPair,
  ModelSelectionSource,
} from "@calcite/node-agent";
import {
  resolveModelForGovernanceRoleWithResolver,
  type BaseResolveResult,
} from "../../../../../packages/node-agent/src/models-and-network/commander-model-resolver.ts";
import { compiledNodeForTurn } from "../model-rate.ts";
import type { DelegationModelSource } from "../delegation-brief.ts";
import type { OrderModelProvenance } from "../host/host-types.ts";
import type { TeamTurn } from "../host.ts";
import type { GovernanceRuntimeDeps } from "./types.ts";

export function domainKey(domain: G.Domain): string {
  return canonicalJson([domain.rootGraphId, domain.branchId]);
}

export function normalizeFallbackSpec(
  raw: unknown,
  defaultProvider?: string,
): { provider?: string; model: string } | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const slash = trimmed.indexOf("/");
    if (slash > 0 && slash < trimmed.length - 1) {
      return { provider: trimmed.slice(0, slash).trim(), model: trimmed.slice(slash + 1).trim() };
    }
    return { ...(defaultProvider ? { provider: defaultProvider } : {}), model: trimmed };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const providerRaw = typeof rec.provider === "string"
    ? rec.provider.trim()
    : typeof rec.providerId === "string"
      ? rec.providerId.trim()
      : "";
  const modelRaw = typeof rec.model === "string"
    ? rec.model.trim()
    : typeof rec.modelId === "string"
      ? rec.modelId.trim()
      : "";
  if (!modelRaw) return undefined;
  const provider = providerRaw || defaultProvider;
  return { ...(provider ? { provider } : {}), model: modelRaw };
}

export function isRateLimitOrQuotaErrorText(text: string): boolean {
  return (
    text.startsWith("共享额度已用尽") ||
    /\b429\b|rate[_\s-]?limit|too many requests|quota[_\s-]?exhausted|insufficient[_\s-]?quota/i.test(text)
  );
}

export function toDelegationModelSource(source: GovernanceResolvedSource | undefined): DelegationModelSource {
  switch (source) {
    case "commander_explicit":
    case "node_explicit":
      return "explicit";
    case "commander_default":
      return "commander_default";
    case "root_assistant_override":
      return "inherited";
    default:
      return "unknown";
  }
}

export function extractNodeSelectionSource(
  topology: GraphTopologyDef | undefined,
  nodeUid: string,
  config: NodeConfig,
): { explicit?: ModelConfigPair; selectionSource: ModelSelectionSource } {
  const instance = topology?.nodes[nodeUid];
  const overrides = instance?.overrides as Record<string, unknown> | undefined;
  const overrideProvider = typeof overrides?.provider === "string" && overrides.provider.trim()
    ? overrides.provider.trim()
    : undefined;
  const overrideModel = typeof overrides?.model === "string" && overrides.model.trim()
    ? overrides.model.trim()
    : undefined;
  const provider = overrideProvider ?? (config.provider?.trim() || undefined);
  const model = overrideModel ?? (config.model?.trim() || undefined);
  const explicit = (provider || model)
    ? { ...(provider ? { provider } : {}), ...(model ? { model } : {}) }
    : undefined;
  const rawSource = overrides?.selectionSource ?? overrides?.modelSelectionSource;
  let selectionSource: ModelSelectionSource;
  if (
    rawSource === "user_explicit" ||
    rawSource === "prefab_default" ||
    rawSource === "auto_filled" ||
    rawSource === "unknown"
  ) {
    selectionSource = rawSource;
  } else if (overrideProvider || overrideModel) {
    selectionSource = "unknown";
  } else if (explicit) {
    selectionSource = "prefab_default";
  } else {
    selectionSource = "unknown";
  }
  return { ...(explicit ? { explicit } : {}), selectionSource };
}

export function passthroughBaseResolver(config: ModelConfigPair): BaseResolveResult {
  const providerId = config.provider?.trim() ?? "";
  const modelId = config.model?.trim() ?? "";
  if (!providerId && !modelId) {
    return { ok: false, code: "MODEL_NOT_CONFIGURED", reason: "default" };
  }
  return {
    ok: true,
    providerId,
    modelId,
    model: { id: modelId, provider: providerId } as unknown as Extract<BaseResolveResult, { ok: true }>["model"],
  };
}

export interface GovernanceModelControllerOptions {
  deps: GovernanceRuntimeDeps;
  getThreadModelOverride: (threadId: string) => ModelConfigPair | undefined;
}

export class GovernanceModelController {
  private readonly deps: GovernanceRuntimeDeps;
  private readonly getThreadModelOverride: (threadId: string) => ModelConfigPair | undefined;

  /** SW-1 / U13：记录每个订单已观测到的实际模型来源（含根助手与各级指挥官）。 */
  private readonly observedModelProvenance = new Map<string, OrderModelProvenance>();

  constructor(opts: GovernanceModelControllerOptions) {
    this.deps = opts.deps;
    this.getThreadModelOverride = opts.getThreadModelOverride;
  }

  recordObservedProvenance(orderId: string, provenance: OrderModelProvenance): void {
    this.observedModelProvenance.set(orderId, { ...provenance });
  }

  /** 解析根助手治理回合的模型来源（支持显式线程覆盖、resolveGovernanceModel 与 resolveQuotaContext）。 */
  resolveAssistantTurnModel(
    domain: G.Domain,
    order: G.Order | undefined,
    actor: Extract<G.Endpoint, { kind: "assistant" }>,
    threadOverride?: ModelConfigPair,
  ): {
    effectiveProvider?: string;
    effectiveModel?: string;
    modelSource: GovernanceResolvedSource;
    delegationSource: DelegationModelSource;
  } {
    const cleanOverride = threadOverride && (threadOverride.provider?.trim() || threadOverride.model?.trim())
      ? {
          ...(threadOverride.provider?.trim() ? { provider: threadOverride.provider.trim() } : {}),
          ...(threadOverride.model?.trim() ? { model: threadOverride.model.trim() } : {}),
        }
      : undefined;

    const params: GovernanceModelResolutionParams = {
      role: "assistant",
      ...(cleanOverride ? { explicit: cleanOverride } : {}),
    };
    const resolved = this.deps.resolveGovernanceModel
      ? this.deps.resolveGovernanceModel(params)
      : resolveModelForGovernanceRoleWithResolver(params, passthroughBaseResolver);

    let effectiveProvider: string | undefined;
    let effectiveModel: string | undefined;
    let modelSource: GovernanceResolvedSource = cleanOverride ? "node_explicit" : "default";

    if (resolved.ok) {
      effectiveProvider = resolved.providerId.trim() || undefined;
      effectiveModel = resolved.modelId.trim() || undefined;
      modelSource = resolved.source;
    } else if (cleanOverride) {
      effectiveProvider = cleanOverride.provider;
      effectiveModel = cleanOverride.model;
      modelSource = "node_explicit";
    }

    if (!effectiveProvider || !effectiveModel) {
      const quotaCtx = this.deps.resolveQuotaContext?.({ domain, ...(order ? { order } : {}), actor });
      if (!effectiveProvider && quotaCtx?.providerId?.trim()) {
        effectiveProvider = quotaCtx.providerId.trim();
      }
      if (!effectiveModel && quotaCtx?.modelId?.trim()) {
        effectiveModel = quotaCtx.modelId.trim();
      }
    }

    return {
      ...(effectiveProvider ? { effectiveProvider } : {}),
      ...(effectiveModel ? { effectiveModel } : {}),
      modelSource,
      delegationSource: toDelegationModelSource(modelSource),
    };
  }

  /**
   * 根助手治理回合完成后，把实际生效的 provider / model / source 写入
   * `turn.meter` 与 `observedModelProvenance`，消除 `delegationAuditByOrder` 根单 `effectiveModel: null`。
   */
  recordAssistantObservedProvenance(
    domain: G.Domain,
    turn: TeamTurn,
    threadOverride?: ModelConfigPair,
  ): void {
    const actor = turn.ctx.actor;
    if (actor.kind !== "assistant") return;
    const resolved = this.resolveAssistantTurnModel(domain, turn.state.order, actor, threadOverride);
    const rawUsageModel = typeof turn.meter.usage?.model === "string"
      ? turn.meter.usage.model.trim()
      : "";
    let usageProvider: string | undefined;
    let usageModel: string | undefined;
    if (rawUsageModel) {
      const slash = rawUsageModel.indexOf("/");
      if (slash > 0 && slash < rawUsageModel.length - 1 && !resolved.effectiveProvider && !threadOverride?.provider) {
        usageProvider = rawUsageModel.slice(0, slash).trim() || undefined;
        usageModel = rawUsageModel.slice(slash + 1).trim() || undefined;
      } else {
        usageModel = rawUsageModel;
      }
    }

    const effectiveProvider =
      turn.meter.effectiveProvider?.trim() ||
      usageProvider ||
      resolved.effectiveProvider ||
      threadOverride?.provider?.trim() ||
      undefined;
    const effectiveModel =
      usageModel ||
      turn.meter.effectiveModel?.trim() ||
      resolved.effectiveModel ||
      threadOverride?.model?.trim() ||
      undefined;

    if (effectiveProvider) turn.meter.effectiveProvider = effectiveProvider;
    if (effectiveModel) turn.meter.effectiveModel = effectiveModel;
    if (!turn.meter.modelSource) turn.meter.modelSource = resolved.modelSource;

    if (effectiveProvider || effectiveModel) {
      this.observedModelProvenance.set(turn.ctx.orderId, {
        effectiveProvider: effectiveProvider ?? null,
        effectiveModel: effectiveModel ?? null,
        modelSource: resolved.delegationSource,
        modelIsExpectedOnly: false,
      });
    }
  }

  /** SW-1 / U07：按 commander-model-resolver 单源规则解析指挥官回合模型。 */
  resolveCommanderTurnModel(
    topology: GraphTopologyDef | undefined,
    nodeUid: string,
    config: NodeConfig,
    rootAssistantOverride: ModelConfigPair | undefined,
  ): {
    modelOverride?: { provider?: string; model?: string };
    effectiveProvider?: string;
    effectiveModel?: string;
    modelSource: GovernanceResolvedSource;
    availability?: Extract<GovernanceModelResolutionResult, { ok: true }>["availability"];
  } {
    const { explicit, selectionSource } = extractNodeSelectionSource(topology, nodeUid, config);
    const commanderDefault = this.deps.getCommanderDefault?.() ?? null;
    const params: GovernanceModelResolutionParams = {
      role: "commander",
      ...(explicit ? { explicit } : {}),
      selectionSource,
      rootAssistantOverride: rootAssistantOverride ?? null,
      commanderDefault,
    };
    const resolved = this.deps.resolveGovernanceModel
      ? this.deps.resolveGovernanceModel(params)
      : resolveModelForGovernanceRoleWithResolver(params, passthroughBaseResolver);

    if (resolved.ok) {
      const effectiveProvider = resolved.providerId.trim() || undefined;
      const effectiveModel = resolved.modelId.trim() || undefined;
      const modelOverride = (effectiveProvider || effectiveModel)
        ? { ...(effectiveProvider ? { provider: effectiveProvider } : {}), ...(effectiveModel ? { model: effectiveModel } : {}) }
        : undefined;
      return {
        ...(modelOverride ? { modelOverride } : {}),
        ...(effectiveProvider ? { effectiveProvider } : {}),
        ...(effectiveModel ? { effectiveModel } : {}),
        modelSource: resolved.source,
        ...(resolved.availability ? { availability: resolved.availability } : {}),
      };
    }

    const fallback = resolveModelForGovernanceRoleWithResolver(params, passthroughBaseResolver);
    if (fallback.ok) {
      const effectiveProvider = fallback.providerId.trim() || undefined;
      const effectiveModel = fallback.modelId.trim() || undefined;
      const modelOverride = (effectiveProvider || effectiveModel)
        ? { ...(effectiveProvider ? { provider: effectiveProvider } : {}), ...(effectiveModel ? { model: effectiveModel } : {}) }
        : undefined;
      return {
        ...(modelOverride ? { modelOverride } : {}),
        ...(effectiveProvider ? { effectiveProvider } : {}),
        ...(effectiveModel ? { effectiveModel } : {}),
        modelSource: fallback.source,
      };
    }
    return { modelSource: resolved.source ?? "default" };
  }

  /** 解析临时工人模型覆盖（优先显式 model/provider，次选工作节点默认）。 */
  resolveEphemeralWorkerModel(
    explicit: ModelConfigPair | undefined,
    config: NodeConfig,
  ): {
    modelOverride?: { provider?: string; model?: string };
    effectiveProvider?: string;
    effectiveModel?: string;
    modelSource: GovernanceResolvedSource;
  } {
    const pair: ModelConfigPair | undefined =
      explicit?.provider?.trim() || explicit?.model?.trim()
        ? {
            ...(explicit.provider?.trim() ? { provider: explicit.provider.trim() } : {}),
            ...(explicit.model?.trim() ? { model: explicit.model.trim() } : {}),
          }
        : config.provider?.trim() || config.model?.trim()
          ? {
              ...(config.provider?.trim() ? { provider: config.provider.trim() } : {}),
              ...(config.model?.trim() ? { model: config.model.trim() } : {}),
            }
          : undefined;
    const params: GovernanceModelResolutionParams = {
      role: "worker",
      ...(pair ? { explicit: pair } : {}),
    };
    const resolved = this.deps.resolveGovernanceModel
      ? this.deps.resolveGovernanceModel(params)
      : resolveModelForGovernanceRoleWithResolver(params, passthroughBaseResolver);

    if (resolved.ok) {
      const effectiveProvider = resolved.providerId.trim() || undefined;
      const effectiveModel = resolved.modelId.trim() || undefined;
      const modelOverride = (effectiveProvider || effectiveModel)
        ? { ...(effectiveProvider ? { provider: effectiveProvider } : {}), ...(effectiveModel ? { model: effectiveModel } : {}) }
        : undefined;
      return {
        ...(modelOverride ? { modelOverride } : {}),
        ...(effectiveProvider ? { effectiveProvider } : {}),
        ...(effectiveModel ? { effectiveModel } : {}),
        modelSource: resolved.source,
      };
    }
    if (pair) {
      return {
        modelOverride: { ...pair },
        ...(pair.provider ? { effectiveProvider: pair.provider } : {}),
        ...(pair.model ? { effectiveModel: pair.model } : {}),
        modelSource: "node_explicit",
      };
    }
    return { modelSource: "default" };
  }

  resolveCommanderFallbackCandidates(
    domain: G.Domain,
    turn: TeamTurn,
    topology: GraphTopologyDef,
    node: CompiledNodePlan,
    primaryOverride: { provider?: string; model?: string } | undefined,
  ): Array<{ provider?: string; model?: string }> {
    const rawList: unknown[] = [];
    const nodeOverrides = topology.nodes[node.uid]?.overrides as Record<string, unknown> | undefined;
    if (Array.isArray(nodeOverrides?.fallbackModels)) rawList.push(...nodeOverrides.fallbackModels);
    const cfgFallbacks = (node.config as { fallbackModels?: unknown }).fallbackModels;
    if (Array.isArray(cfgFallbacks)) rawList.push(...cfgFallbacks);
    const commanderFallbacks = (node.config.commander as { fallbackModels?: unknown } | undefined)?.fallbackModels;
    if (Array.isArray(commanderFallbacks)) rawList.push(...commanderFallbacks);
    const depFallbacks = typeof this.deps.fallbackModels === "function"
      ? this.deps.fallbackModels({ domain, order: turn.state.order, actor: turn.ctx.actor, node })
      : this.deps.fallbackModels;
    if (Array.isArray(depFallbacks)) rawList.push(...depFallbacks);

    const seen = new Set<string>();
    const keyOf = (pair?: { provider?: string; model?: string }) =>
      `${(pair?.provider ?? "").trim().toLowerCase()}::${(pair?.model ?? "").trim()}`;
    if (primaryOverride) seen.add(keyOf(primaryOverride));

    const out: Array<{ provider?: string; model?: string }> = [];
    for (const entry of rawList) {
      const normalized = normalizeFallbackSpec(entry, primaryOverride?.provider);
      if (!normalized) continue;
      const k = keyOf(normalized);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(normalized);
    }
    return out;
  }

  provenanceForOrder(order: G.Order): OrderModelProvenance | undefined {
    const confirmed = this.observedModelProvenance.get(order.id);
    if (confirmed) return { ...confirmed };
    if (order.assignee.kind === "assistant") {
      try {
        const domain: G.Domain = {
          rootGraphId: order.assignee.rootGraphId,
          branchId: order.assignee.branchId,
        };
        const threadOverride = this.getThreadModelOverride(order.assignee.threadId);
        const expected = this.resolveAssistantTurnModel(domain, order, order.assignee, threadOverride);
        if (!expected.effectiveProvider && !expected.effectiveModel) return undefined;
        return {
          effectiveProvider: expected.effectiveProvider ?? null,
          effectiveModel: expected.effectiveModel ?? null,
          modelSource: expected.delegationSource,
          modelIsExpectedOnly: true,
        };
      } catch {
        return undefined;
      }
    }
    if (order.assignee.kind !== "commander") return undefined;
    try {
      const topology = this.deps.packageStore().loadTopology(order.assignee.rootGraphId);
      if (!topology) return undefined;
      const resolution = compiledNodeForTurn(topology, order.assignee.nodeUid, this.deps.prefabs());
      if (!resolution.ok) return undefined;
      const rootOverride = order.issuer.kind === "assistant"
        ? this.getThreadModelOverride(order.issuer.threadId)
        : undefined;
      const expected = this.resolveCommanderTurnModel(
        topology,
        order.assignee.nodeUid,
        resolution.node.config,
        rootOverride,
      );
      if (!expected.effectiveProvider && !expected.effectiveModel) return undefined;
      return {
        effectiveProvider: expected.effectiveProvider ?? null,
        effectiveModel: expected.effectiveModel ?? null,
        modelSource: toDelegationModelSource(expected.modelSource),
        modelIsExpectedOnly: true,
      };
    } catch {
      return undefined;
    }
  }
}
