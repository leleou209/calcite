/**
 * U07#commander-default · 指挥官默认模型单源解析器（独立功能提案）。
 *
 * 核心规则（严格对齐 U07-models-accounts-and-network.md#commander-default）：
 * 1. `commanderDefault` 默认为 `null`（"沿用原有设置"），保留 100% 既有根助手 `modelOverride` 继承链；
 * 2. 启用 `commanderDefault` 后：
 *    - 只有指挥官节点上 `selectionSource === "user_explicit"` 的显式配置才优先于 `commanderDefault`；
 *    - 预制件默认值（`prefab_default`）、自动填充值（`auto_filled`）及来源未知（`unknown`/缺省）绝不冒充用户指定；
 *    - `rootAssistantOverride` 不再覆写指挥官，根助手切换模型只影响助手自身；
 *    - 普通工作节点（`worker` / `node`）保持自身解析链路，不受 `commanderDefault` 影响；
 * 3. 推荐排序变化绝不会改写用户保存的 `commanderDefault`；
 * 4. 所有成功结果均附带 `ProviderAvailabilityService.checkQuotaGate`（CB-02 / F-01）可用性快照，
 *    额度耗尽或不可用时绝不静默切换付费模型。
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelDefaultsConfig } from "@calcite/contract";
import type { QuotaGateResult } from "../availability/index.ts";

export interface CommanderDefaultSelection {
  providerId: string;
  modelId: string;
}

export interface ExtendedModelDefaultsConfig extends ModelDefaultsConfig {
  /** 指挥官默认模型：null/undefined 表示「沿用原有设置」。 */
  commanderDefault?: CommanderDefaultSelection | null;
}

export type GovernanceModelRole = "commander" | "assistant" | "worker" | "node";

export type ModelSelectionSource = "user_explicit" | "prefab_default" | "auto_filled" | "unknown";

export type GovernanceResolvedSource =
  | "commander_explicit"
  | "commander_default"
  | "root_assistant_override"
  | "node_explicit"
  | "default";

export interface ModelConfigPair {
  provider?: string;
  model?: string;
}

export interface GovernanceModelResolutionParams {
  role: GovernanceModelRole;
  /** 节点自身配置的模型（可为空）。 */
  explicit?: ModelConfigPair;
  /** 节点模型配置来源（默认 "unknown"；仅 "user_explicit" 可覆写 commanderDefault）。 */
  selectionSource?: ModelSelectionSource;
  /** 根助手线程模型覆盖（沿用原有设置时优先于指挥官节点配置）。 */
  rootAssistantOverride?: ModelConfigPair | null;
  /** 用户显式保存的指挥官默认模型（null/undefined = 沿用原有设置）。 */
  commanderDefault?: CommanderDefaultSelection | null;
}

export interface GovernanceModelResolutionSuccess {
  ok: true;
  providerId: string;
  modelId: string;
  model: Model<Api>;
  source: GovernanceResolvedSource;
  availability?: QuotaGateResult;
}

export interface GovernanceModelResolutionFailure {
  ok: false;
  code: "MODEL_NOT_CONFIGURED" | "MODEL_NOT_FOUND";
  reason: string;
  providerId?: string;
  modelId?: string;
  source?: GovernanceResolvedSource;
}

export type GovernanceModelResolutionResult =
  | GovernanceModelResolutionSuccess
  | GovernanceModelResolutionFailure;

export interface BaseResolveSuccess {
  ok: true;
  providerId: string;
  modelId: string;
  model: Model<Api>;
  availability?: QuotaGateResult;
}

export interface BaseResolveFailure {
  ok: false;
  code: "MODEL_NOT_CONFIGURED" | "MODEL_NOT_FOUND";
  reason: string;
  providerId?: string;
  modelId?: string;
}

export type BaseResolveResult = BaseResolveSuccess | BaseResolveFailure;

export interface AmbiguousCommanderNodeInput {
  nodeId: string;
  label?: string;
  role?: string;
  provider?: string;
  model?: string;
  selectionSource?: ModelSelectionSource;
}

export interface AmbiguousCommanderNodeReport {
  nodeId: string;
  label?: string;
  provider?: string;
  model?: string;
  selectionSource: "unknown";
  reason: string;
}

function hasModelPair(pair?: ModelConfigPair | null): pair is ModelConfigPair {
  if (!pair) return false;
  return Boolean(pair.provider?.trim() || pair.model?.trim());
}

/** 规范化用户提交的指挥官默认模型；null/undefined 表示恢复「沿用原有设置」。 */
export function normalizeCommanderDefault(
  selection: CommanderDefaultSelection | null | undefined,
): CommanderDefaultSelection | null {
  if (selection === null || selection === undefined) return null;
  const providerId = typeof selection.providerId === "string" ? selection.providerId.trim() : "";
  const modelId = typeof selection.modelId === "string" ? selection.modelId.trim() : "";
  if (!providerId || !modelId) {
    throw new Error("指挥官默认模型必须同时指定 providerId 与 modelId（传 null 可恢复沿用原有设置）");
  }
  return { providerId, modelId };
}

/**
 * 启用独立指挥官默认前，扫描配置了模型但来源不可辨的指挥官节点，
 * 供前端向用户展示受影响节点并确认哪些保留为显式指定。
 */
export function detectAmbiguousCommanderNodes(
  nodes: readonly AmbiguousCommanderNodeInput[],
): AmbiguousCommanderNodeReport[] {
  const affected: AmbiguousCommanderNodeReport[] = [];
  for (const node of nodes) {
    if (node.role !== undefined && node.role !== "commander") continue;
    const hasConfiguredModel = Boolean(node.provider?.trim() || node.model?.trim());
    if (!hasConfiguredModel) continue;
    const source = node.selectionSource;
    if (source === "user_explicit" || source === "prefab_default" || source === "auto_filled") {
      continue;
    }
    affected.push({
      nodeId: node.nodeId,
      ...(node.label !== undefined ? { label: node.label } : {}),
      ...(node.provider?.trim() ? { provider: node.provider.trim() } : {}),
      ...(node.model?.trim() ? { model: node.model.trim() } : {}),
      selectionSource: "unknown",
      reason: "模型配置来源未知：启用指挥官默认模型前，请确认是否保留为该节点显式指定",
    });
  }
  return affected;
}

/**
 * 单源解析：治理角色（commander / assistant / worker / node）统一由此函数裁决。
 */
export function resolveModelForGovernanceRoleWithResolver(
  params: GovernanceModelResolutionParams,
  resolveBase: (config: ModelConfigPair, role: "node" | "copilot") => BaseResolveResult,
): GovernanceModelResolutionResult {
  const toResult = (
    res: BaseResolveResult,
    source: GovernanceResolvedSource,
  ): GovernanceModelResolutionResult => {
    if (!res.ok) {
      return { ...res, source };
    }
    return {
      ok: true,
      providerId: res.providerId,
      modelId: res.modelId,
      model: res.model,
      source,
      ...(res.availability ? { availability: res.availability } : {}),
    };
  };

  if (params.role === "assistant") {
    if (hasModelPair(params.explicit)) {
      return toResult(resolveBase(params.explicit, "copilot"), "node_explicit");
    }
    if (hasModelPair(params.rootAssistantOverride)) {
      return toResult(resolveBase(params.rootAssistantOverride, "copilot"), "root_assistant_override");
    }
    return toResult(resolveBase({}, "copilot"), "default");
  }

  if (params.role === "worker" || params.role === "node") {
    if (hasModelPair(params.explicit)) {
      return toResult(resolveBase(params.explicit, "node"), "node_explicit");
    }
    return toResult(resolveBase({}, "node"), "default");
  }

  // role === "commander"
  const commanderDefault = params.commanderDefault ?? null;

  // 模式 A：未启用独立默认（null）-> 沿用原有设置（根助手覆盖优先）。
  if (!commanderDefault) {
    if (hasModelPair(params.rootAssistantOverride)) {
      return toResult(
        resolveBase(params.rootAssistantOverride, "node"),
        "root_assistant_override",
      );
    }
    if (hasModelPair(params.explicit)) {
      return toResult(resolveBase(params.explicit, "node"), "node_explicit");
    }
    return toResult(resolveBase({}, "node"), "default");
  }

  // 模式 B：已启用独立指挥官默认 -> 仅 user_explicit 可覆写，prefab_default / auto_filled / unknown 均不可冒充。
  if (params.selectionSource === "user_explicit" && hasModelPair(params.explicit)) {
    return toResult(resolveBase(params.explicit, "node"), "commander_explicit");
  }

  return toResult(
    resolveBase({ provider: commanderDefault.providerId, model: commanderDefault.modelId }, "node"),
    "commander_default",
  );
}
