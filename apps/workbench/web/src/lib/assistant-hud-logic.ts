/**
 * AI 助手新版菜单栏与伸展 HUD 纯逻辑兼容门面（透明重导出 features/assistant/*）。
 *
 * U06 单元化拆分：实际实现位于 ../features/assistant/{hud-helpers,proposal-wave-helpers}.ts。
 */
export {
  ASSISTANT_PERMISSION_TIERS,
  computeAssistantSessionMetrics,
  estimateTextTokens,
  extractAssistantChangeHistory,
  extractAssistantGoalHistory,
  getAssistantTierMeta,
  groupSelectableAssistantModels,
  resolveEffectiveAssistantModel,
  type AssistantChangeHistory,
  type AssistantChangeRecord,
  type AssistantGoalActiveSummary,
  type AssistantGoalHistory,
  type AssistantGoalItem,
  type AssistantGoalTreePlan,
  type AssistantGoalTreeStep,
  type AssistantModelProviderGroup,
  type AssistantPermissionTierMeta,
  type AssistantSessionMetrics,
  type AssistantTierIconName,
  type EffectiveAssistantModel,
} from "../features/assistant/hud-helpers.ts";

export {
  buildProposalEffectPreview,
  groupPartsIntoWaves,
  summarizeToolWave,
  type AssistantToolPart,
  type GroupedAssistantSegment,
  type ProposalEffectPreview,
  type ProposalFieldDiffItem,
  type ProposalFlowAfterItem,
  type ProposalNodeAfterItem,
  type ToolWaveSummary,
} from "../features/assistant/proposal-wave-helpers.ts";
