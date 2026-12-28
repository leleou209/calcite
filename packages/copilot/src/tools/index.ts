/**
 * @calcite/copilot —— 受控工具组统一注册出口。
 *
 * 从 tools.ts 拆分而来（U06 · AG-06）。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { buildCopilotTools, CORE_DEFAULT_KEYS, listPrefabCatalogEntry, type PrefabCatalogEntry } from "./asset-and-prefab.tools.ts";
import { buildAutomationAndRuntimeTools } from "./automation-and-runtime.tools.ts";
import { buildCliAndAppExtraTools } from "./cli-and-app.tools.ts";
import { buildGraphBatchTools, enrichDiagnosticsWithHints, type EnrichedGraphDiagnostic } from "./graph-batch.tools.ts";
import { buildMemoryAndSecretsTools } from "./memory-and-secrets.tools.ts";
import { buildSubagentTeamTools } from "./subagent-team.tools.ts";
import {
  buildGraphProposalTools,
  createPrepareSubmitProposalLayout,
} from "./graph-proposal.tools.ts";
import { buildMediaAndSelectionTools } from "./media-and-selection.tools.ts";
import { buildRunAndDebugTools } from "./run-and-debug.tools.ts";
import {
  ASSISTANT_CORE_TOOL_NAMES,
  ASSISTANT_TOOL_GROUP_IDS,
  ASSISTANT_TOOL_GROUPS,
  createActivateToolGroupTool,
  detectAutoActivatedToolGroups,
  normalizeToolGroupIds,
  partitionAssistantToolsByGroup,
  type ActivateToolGroupResult,
  type AssistantToolGroupId,
  type AssistantToolGroupMode,
  type ToolGroupSpec,
} from "./tool-groups.ts";
import {
  ASSISTANT_EXTRA_TOOL_NAMES,
  ASSISTANT_SUBMIT_LAYOUT_RULE,
  ASSISTANT_TOOL_NAMES,
  ASSISTANT_WRITE_OR_EXEC_TOOLS,
  assertAssistantToolAllowlist,
  assertCopilotToolAllowlist,
  assertSubagentWorkspaceToolAllowlist,
  COPILOT_TOOL_NAMES,
  CopilotSecurityError,
  InMemoryProposalSink,
  isValidGraphOps,
  proposalNeedsLayout,
  SUBAGENT_WORKSPACE_TOOL_NAMES,
  VAULT_ASSISTANT_TOOL_NAMES,
  withSuggestedPrefabs,
  type AssistantClarification,
  type AssistantClarificationSink,
  type AssistantInspectPorts,
  type AssistantPermissionTier,
  type AssistantToolDeps,
  type AssistantToolName,
  type BuildCopilotToolsOptions,
  type CopilotToolDeps,
  type CopilotToolName,
  type ListConfiguredModelsOptions,
  type ProposalSink,
} from "./tool-helpers.ts";

/** 构造助手受控工具集（顺序严格等于 ASSISTANT_TOOL_NAMES，带运行期权限分层强制校验）。 */
export function buildAssistantTools(deps: AssistantToolDeps): ToolDefinition[] {
  const permissionTier: AssistantPermissionTier = deps.permissionTier ?? "copilot";
  const prepareSubmitProposalLayout = createPrepareSubmitProposalLayout(deps, permissionTier);

  const base = buildCopilotTools(
    {
      graphId: deps.graphId,
      store: deps.store,
      prefabs: deps.prefabs,
      sink: deps.sink,
      nextProposalId: deps.nextProposalId,
      now: deps.now,
    },
    {
      submitProposalDescriptionSuffix: `\n${ASSISTANT_SUBMIT_LAYOUT_RULE}本工具在可访问排版端口时还会以幂等方式为新增/缺失节点补齐分层坐标（仅补缺失 layout 条目，绝不覆盖用户手动调整的布局）。`,
      ...(deps.governanceBound
        ? {
            submitProposalDisabledReason:
              "治理绑定会话禁止直接提交提案：结构变更必须通过 governance_organize 提交受限意图，由治理内核授权后经效果通道落图",
          }
        : {}),
      prepareSubmitProposal: prepareSubmitProposalLayout,
    },
  );

  const runDebug = buildRunAndDebugTools(deps, permissionTier);
  const media = buildMediaAndSelectionTools(deps);
  const graph = buildGraphProposalTools(deps, permissionTier);
  const includeBatch =
    deps.includeBatchGraphTools === true ||
    deps.inspect?.inspectRunBundle !== undefined ||
    deps.inspect?.runAndDiagnose !== undefined;
  const extraTools = [
    ...(includeBatch ? buildGraphBatchTools(deps, permissionTier, prepareSubmitProposalLayout) : []),
    ...buildCliAndAppExtraTools(deps, permissionTier),
    ...buildAutomationAndRuntimeTools(deps, permissionTier),
    ...buildMemoryAndSecretsTools(deps, permissionTier),
    ...buildSubagentTeamTools(deps, permissionTier),
  ];

  const baseTools: ToolDefinition[] = [
    base[0]!,
    base[1]!,
    base[2]!,
    base[3]!,
    runDebug.listRuns,
    runDebug.inspectRunView,
    runDebug.inspectToolTraces,
    runDebug.inspectSlotEntries,
    runDebug.inspectBlackboard,
    runDebug.listConfiguredModels,
    runDebug.askClarification,
    media.listWorkspaceGraphs,
    media.listMounts,
    media.browseDirectory,
    media.readWorkspaceFile,
    media.searchWorkspaceFiles,
    media.readProjectContext,
    runDebug.startRun,
    runDebug.stopRun,
    runDebug.inspectAcceptance,
    runDebug.compareAcceptance,
    graph.applyProposal,
    graph.editChamber,
    graph.wrapIntoChamber,
    graph.arrangeLayout,
    graph.controlNodeState,
    runDebug.startChamberTest,
    media.inspectMediaAsset,
    runDebug.compareRuns,
    runDebug.inspectRunMetrics,
    graph.updateKnowledge,
    graph.manageWorkbenchAssets,
    graph.listToolsAndMcp,
    graph.managePendingGates,
  ];

  const fullTools = extraTools.length > 0 ? [...baseTools, ...extraTools] : baseTools;
  if (deps.toolGroupMode === "progressive") {
    return partitionAssistantToolsByGroup(fullTools, {
      mode: "progressive",
      ...(deps.activeToolGroups ? { activeGroups: deps.activeToolGroups } : {}),
      ...(deps.onActivateToolGroups ? { onActivateGroups: deps.onActivateToolGroups } : {}),
    }).activeTools;
  }
  return fullTools;
}

/** 构造助手受控工具集并按 toolGroupMode 拆分为初始活动工具与可按需解锁的延迟专家工具。 */
export function buildAssistantToolsWithDeferred(deps: AssistantToolDeps): {
  activeTools: ToolDefinition[];
  deferredTools: ToolDefinition[];
  allTools: ToolDefinition[];
} {
  const fullTools = buildAssistantTools({ ...deps, toolGroupMode: "full" });
  const { activeTools, deferredTools } = partitionAssistantToolsByGroup(fullTools, {
    mode: deps.toolGroupMode ?? "full",
    ...(deps.activeToolGroups ? { activeGroups: deps.activeToolGroups } : {}),
    ...(deps.onActivateToolGroups ? { onActivateGroups: deps.onActivateToolGroups } : {}),
  });
  return { activeTools, deferredTools, allTools: fullTools };
}

export {
  ASSISTANT_CORE_TOOL_NAMES,
  ASSISTANT_EXTRA_TOOL_NAMES,
  ASSISTANT_SUBMIT_LAYOUT_RULE,
  ASSISTANT_TOOL_GROUP_IDS,
  ASSISTANT_TOOL_GROUPS,
  ASSISTANT_TOOL_NAMES,
  ASSISTANT_WRITE_OR_EXEC_TOOLS,
  assertAssistantToolAllowlist,
  assertCopilotToolAllowlist,
  assertSubagentWorkspaceToolAllowlist,
  buildCopilotTools,
  buildGraphBatchTools,
  COPILOT_TOOL_NAMES,
  CORE_DEFAULT_KEYS,
  CopilotSecurityError,
  createActivateToolGroupTool,
  detectAutoActivatedToolGroups,
  enrichDiagnosticsWithHints,
  InMemoryProposalSink,
  isValidGraphOps,
  listPrefabCatalogEntry,
  normalizeToolGroupIds,
  partitionAssistantToolsByGroup,
  proposalNeedsLayout,
  SUBAGENT_WORKSPACE_TOOL_NAMES,
  VAULT_ASSISTANT_TOOL_NAMES,
  withSuggestedPrefabs,
  type ActivateToolGroupResult,
  type AssistantClarification,
  type AssistantClarificationSink,
  type AssistantInspectPorts,
  type AssistantPermissionTier,
  type AssistantToolDeps,
  type AssistantToolGroupId,
  type AssistantToolGroupMode,
  type AssistantToolName,
  type BuildCopilotToolsOptions,
  type CopilotToolDeps,
  type CopilotToolName,
  type EnrichedGraphDiagnostic,
  type ListConfiguredModelsOptions,
  type PrefabCatalogEntry,
  type ToolGroupSpec,
  type ProposalSink,
};
