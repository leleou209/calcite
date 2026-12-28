import type { Governance } from "@calcite/contract";
import type { UiIconName } from "../../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import { interaction } from "../../../store/index.ts";
import type { ModelCatalogItem, ModelDefaultsConfig } from "../../../types.ts";

export type MissionFormationPresetId =
  | "supervised_diffusion"
  | "lightweight_parallel"
  | "standard_layered"
  | "multi_research";

export type MissionFormationMode = "ephemeral" | "layered" | "readonly";

export interface MissionFormationPreset {
  id: MissionFormationPresetId;
  icon: UiIconName;
  label: string;
  tagline: string;
  guidanceHint: string;
  formationMode: MissionFormationMode;
  allowCreation: boolean;
  allowDelegation: boolean;
  humanFinalReview: boolean;
  allowedPrefabs: string;
  criteriaText: string;
  limits: Governance.Limits;
}

export function getMissionFormationPresets(locale: LocaleId): MissionFormationPreset[] {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  return [
    {
      id: "supervised_diffusion",
      icon: "activity",
      label: L("监督扩散 · 自动负载均衡", "Supervised Diffusion · Auto-Balance"),
      tagline: L(
        "DeepSeek V4 Pro 指挥官 + DeepSeek Flash 动态并发工兵池 + 自动验收返工",
        "DeepSeek V4 Pro Commander + DeepSeek Flash auto-balanced worker pool + auto-verify",
      ),
      guidanceHint: L(
        "已套用监督扩散（自动负载均衡）：指挥官优先使用 deepseek-v4-pro 拆分任务，工兵与核查自动按负载分派至空闲节点或临时副本池（deepseek-flash），支持自动验收与熔断背压。",
        "Supervised Diffusion applied: Commander (deepseek-v4-pro) fans out tasks across idle static workers or ephemeral burst worktrees (deepseek-flash) with auto-verify and backpressure.",
      ),
      formationMode: "layered",
      allowCreation: true,
      allowDelegation: true,
      humanFinalReview: true,
      allowedPrefabs: "builtin:commander, builtin:engineer, builtin:inspector, builtin:reader, builtin:agent-llm-step, builtin:tool-node",
      criteriaText: L(
        "负载均衡子任务全部通过自动质检\n独立工作副本 Diff 已审阅无冲突\n汇总报告包含完整验证证据",
        "All load-balanced subtasks pass auto-verification\nIsolated worktree diffs reviewed with zero conflicts\nSummary report cites complete verification evidence",
      ),
      limits: {
        costMicros: 0,
        maxNodes: 12,
        maxDepth: 3,
        parallelism: 4,
        maxAttempts: 3,
        maxIdleTurns: 6,
      },
    },
    {
      id: "lightweight_parallel",
      icon: "zap",
      label: L("轻量并发组", "Lightweight Parallel"),
      tagline: L(
        "扁平临时工人：2 编码 + 1 验证，不改永久画布，最快启动",
        "Flat ephemeral workers: 2 engineers + 1 verifier, zero canvas edits, fastest launch",
      ),
      guidanceHint: L(
        "已套用轻量并发组：优先临时工人扁平并发（2 编码 + 1 验证），不改永久画布，仍可自由微调下方配置。",
        "Lightweight Parallel applied: flat ephemeral workers (2 engineers + 1 verifier), no permanent canvas edits; all fields remain editable.",
      ),
      formationMode: "ephemeral",
      allowCreation: false,
      allowDelegation: false,
      humanFinalReview: true,
      allowedPrefabs: "builtin:engineer, builtin:inspector, builtin:reader",
      criteriaText: L(
        "单测全部通过\n临时工作区 Diff 已复核\n不新增永久画布节点",
        "All unit tests pass\nIsolated worktree diff reviewed\nNo persistent canvas nodes added",
      ),
      limits: {
        costMicros: 0,
        maxNodes: 4,
        maxDepth: 1,
        parallelism: 3,
        maxAttempts: 2,
        maxIdleTurns: 4,
      },
    },
    {
      id: "standard_layered",
      icon: "layers",
      label: L("标准分层团", "Standard Layered"),
      tagline: L(
        "指挥官 + 自动任务知识架契约 + 专岗工人 + 独立验收",
        "Commander + auto Mission Knowledge Rack contracts + specialists + independent QA",
      ),
      guidanceHint: L(
        "已套用标准分层团：启用指挥官分层委派与自动任务知识架（brief/contracts/constraints）共享契约，独立验收。",
        "Standard Layered applied: commander delegation with auto Mission Knowledge Rack contracts and independent verification.",
      ),
      formationMode: "layered",
      allowCreation: true,
      allowDelegation: true,
      humanFinalReview: true,
      allowedPrefabs: "builtin:commander, builtin:engineer, builtin:inspector, builtin:reader",
      criteriaText: L(
        "契约与约束已同步至任务知识架\n全部测试通过\n文件 Diff 已复核",
        "Contracts & constraints synced in Mission Knowledge Rack\nAll tests pass\nFile diff reviewed",
      ),
      limits: {
        costMicros: 0,
        maxNodes: 10,
        maxDepth: 3,
        parallelism: 4,
        maxAttempts: 3,
        maxIdleTurns: 6,
      },
    },
    {
      id: "multi_research",
      icon: "search",
      label: L("多路调研组", "Multi-Track Research"),
      tagline: L(
        "多路只读并行调研 + 综合报告，零写风险",
        "Parallel read-only research tracks + synthesis report, zero write risk",
      ),
      guidanceHint: L(
        "已套用多路调研组：仅授权只读与核查能力并发调研，汇总带引用综合报告，零源码写入风险。",
        "Multi-Track Research applied: parallel read-only investigators delivering a cited synthesis report with zero workspace writes.",
      ),
      formationMode: "readonly",
      allowCreation: false,
      allowDelegation: true,
      humanFinalReview: true,
      allowedPrefabs: "builtin:commander, builtin:reader, builtin:inspector",
      criteriaText: L(
        "多路调研结论均附文件或来源引用\n输出结构化综合报告\n零源码修改",
        "Every finding cites file or source references\nStructured synthesis report delivered\nZero workspace edits",
      ),
      limits: {
        costMicros: 0,
        maxNodes: 6,
        maxDepth: 2,
        parallelism: 4,
        maxAttempts: 2,
        maxIdleTurns: 4,
      },
    },
  ];
}

export interface CommanderDefaultConfig {
  providerId?: string;
  modelId?: string;
  provider?: string;
  model?: string;
}

export type ExtendedModelDefaults = ModelDefaultsConfig & {
  commanderDefault?: CommanderDefaultConfig | null;
};

export interface RoleModelSlot {
  role: "commander" | "engineer" | "verifier";
  roleLabel: string;
  tierGuidance: string;
  resolvedLabel: string;
  sourceLabel: string;
  isUnset: boolean;
}

export interface RoleModelGuidanceSummary {
  slots: RoleModelSlot[];
  commanderDefaultUnset: boolean;
}

function formatModelPair(
  providerId: string | undefined,
  modelId: string | undefined,
  models: readonly ModelCatalogItem[],
): string | null {
  const m = modelId?.trim();
  const p = providerId?.trim();
  if (!m) return null;
  const hit = models.find((item) => item.id === m && (!p || item.providerId === p));
  if (hit) return hit.name || `${hit.providerId}/${hit.id}`;
  return p ? `${p}/${m}` : m;
}

function readCommanderDefault(
  defaults: ExtendedModelDefaults | null | undefined,
): { providerId?: string; modelId?: string } | null {
  const raw = defaults?.commanderDefault;
  if (!raw || typeof raw !== "object") return null;
  const providerId =
    typeof raw.providerId === "string" && raw.providerId.trim()
      ? raw.providerId.trim()
      : typeof raw.provider === "string" && raw.provider.trim()
        ? raw.provider.trim()
        : undefined;
  const modelId =
    typeof raw.modelId === "string" && raw.modelId.trim()
      ? raw.modelId.trim()
      : typeof raw.model === "string" && raw.model.trim()
        ? raw.model.trim()
        : undefined;
  if (!modelId) return null;
  return { ...(providerId ? { providerId } : {}), modelId };
}

export function resolveRoleModelGuidance(
  defaultsInput: ModelDefaultsConfig | ExtendedModelDefaults | null | undefined,
  models: readonly ModelCatalogItem[],
  locale: LocaleId,
): RoleModelGuidanceSummary {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const defaults = (defaultsInput ?? {}) as ExtendedModelDefaults;
  const loaded = models.filter((m) => m.configured && m.loaded !== false);

  const cmdDef = readCommanderDefault(defaults);
  const defaultExec = formatModelPair(defaults.defaultProviderId, defaults.defaultModelId, models);
  const copilotExec = formatModelPair(defaults.copilotProviderId, defaults.copilotModelId, models);
  const firstLoaded = loaded[0] ? loaded[0].name || `${loaded[0].providerId}/${loaded[0].id}` : null;

  const deepseekPro = loaded.find((m) => /deepseek-v4-pro/i.test(m.id));
  const deepseekFlash = loaded.find((m) => /deepseek-flash/i.test(m.id));

  const commanderResolved =
    (cmdDef ? formatModelPair(cmdDef.providerId, cmdDef.modelId, models) : null) ??
    (deepseekPro ? deepseekPro.name || `${deepseekPro.providerId}/${deepseekPro.id}` : null) ??
    copilotExec ??
    defaultExec ??
    firstLoaded;
  const commanderDefaultUnset = !cmdDef && !deepseekPro;

  const fastLoaded =
    deepseekFlash ??
    loaded.find(
      (m) =>
        /flash|mini|haiku|lite|fast|nano|small/i.test(`${m.id} ${m.name}`) &&
        m.id !== defaults.defaultModelId,
    );
  const verifierResolved =
    (fastLoaded ? fastLoaded.name || `${fastLoaded.providerId}/${fastLoaded.id}` : null) ??
    defaultExec ??
    firstLoaded;

  const engineerResolved =
    (deepseekFlash ? deepseekFlash.name || `${deepseekFlash.providerId}/${deepseekFlash.id}` : null) ??
    defaultExec ??
    firstLoaded;

  const unsetLabel = L("未配置", "Unset");

  const slots: RoleModelSlot[] = [
    {
      role: "commander",
      roleLabel: L("指挥官", "Commander"),
      tierGuidance: L("推理稳健型（推荐 deepseek-v4-pro）", "Reasoning-strong tier (deepseek-v4-pro)"),
      resolvedLabel: commanderResolved ?? unsetLabel,
      sourceLabel: cmdDef
        ? L("指挥官默认", "Commander default")
        : deepseekPro
          ? L("内置 DeepSeek", "Built-in DeepSeek")
          : commanderResolved
            ? L("回退默认模型", "Fallback default")
            : unsetLabel,
      isUnset: commanderDefaultUnset,
    },
    {
      role: "engineer",
      roleLabel: L("工程师", "Engineer"),
      tierGuidance: L("高速并发型（推荐 deepseek-flash）", "Fast parallel tier (deepseek-flash)"),
      resolvedLabel: engineerResolved ?? unsetLabel,
      sourceLabel: deepseekFlash
        ? L("内置 DeepSeek", "Built-in DeepSeek")
        : defaultExec
          ? L("默认执行", "Default exec")
          : engineerResolved
            ? L("已载入", "Loaded")
            : unsetLabel,
      isUnset: !engineerResolved,
    },
    {
      role: "verifier",
      roleLabel: L("核查员", "Verifier"),
      tierGuidance: L("高性价比核查型（推荐 deepseek-flash）", "Fast read-only verifier (deepseek-flash)"),
      resolvedLabel: verifierResolved ?? unsetLabel,
      sourceLabel: fastLoaded
        ? L("轻量候选", "Fast tier")
        : verifierResolved
          ? L("跟随默认", "Follows default")
          : unsetLabel,
      isUnset: !verifierResolved,
    },
  ];

  return { slots, commanderDefaultUnset };
}

export function openModelSettingsPage(onOpenSettings?: () => void): void {
  if (onOpenSettings) {
    onOpenSettings();
    return;
  }
  interaction.setSection("settings", "connection");
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("calcite:settings-tab", { detail: { tab: "models" } }));
  }
}
