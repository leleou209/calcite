/**
 * Progressive tool-group activation helper extracted from `assistant-service.ts` (AG-06 modular budget).
 */
import {
  ASSISTANT_TOOL_GROUPS,
  type AssistantToolGroupId,
} from "../tools.ts";
import type { CopilotSession } from "../service.ts";

export interface ToolGroupActivationResult {
  activatedGroups: AssistantToolGroupId[];
  alreadyActive: AssistantToolGroupId[];
  activatedTools: Array<{ name: string; description: string }>;
  unavailableTools?: string[];
  unavailableGroups?: Array<{ group: AssistantToolGroupId; reason: string }>;
}

export function activateAssistantToolGroups<
  T extends { name: string; description?: string },
>(params: {
  groups: readonly AssistantToolGroupId[];
  allEligibleAssistantTools: readonly T[];
  stickyGroups: Set<AssistantToolGroupId>;
  liveSessionRef: CopilotSession | undefined;
}): ToolGroupActivationResult {
  const { groups, allEligibleAssistantTools, stickyGroups, liveSessionRef } = params;
  const activatedGroups: AssistantToolGroupId[] = [];
  const alreadyActive: AssistantToolGroupId[] = [];
  const unavailableTools: string[] = [];
  const unavailableGroups: Array<{ group: AssistantToolGroupId; reason: string }> = [];
  const candidateTools: T[] = [];
  const candidateGroups = new Map<AssistantToolGroupId, T[]>();
  const activeBefore = new Set(liveSessionRef?.getActiveToolNames() ?? []);

  for (const g of groups) {
    const groupToolNames = ASSISTANT_TOOL_GROUPS[g].tools;
    const eligible = allEligibleAssistantTools.filter((tool) => groupToolNames.has(tool.name));
    if (eligible.length === 0) {
      unavailableGroups.push({
        group: g,
        reason: "当前会话模式（如只读/治理/未挂载端口）不包含该工具组",
      });
      continue;
    }
    const allActiveNow =
      liveSessionRef !== undefined && eligible.every((tool) => activeBefore.has(tool.name));
    if (stickyGroups.has(g) && (liveSessionRef === undefined || allActiveNow)) {
      alreadyActive.push(g);
      continue;
    }
    candidateGroups.set(g, eligible);
    for (const tool of eligible) candidateTools.push(tool);
  }

  const candidateNames = [...new Set(candidateTools.map((t) => t.name))];
  const activeAfterList =
    candidateNames.length > 0 && liveSessionRef?.activateTools
      ? liveSessionRef.activateTools(candidateNames)
      : undefined;
  const activeAfterSet = activeAfterList ? new Set(activeAfterList) : null;

  const activatedTools: Array<{ name: string; description: string }> = [];
  const seenActivated = new Set<string>();
  for (const [g, eligible] of candidateGroups.entries()) {
    const confirmed = eligible.filter((tool) => !activeAfterSet || activeAfterSet.has(tool.name));
    const missing = eligible.filter((tool) => activeAfterSet !== null && !activeAfterSet.has(tool.name));
    for (const m of missing) {
      if (!unavailableTools.includes(m.name)) unavailableTools.push(m.name);
    }
    if (confirmed.length > 0) {
      stickyGroups.add(g);
      activatedGroups.push(g);
      for (const tool of confirmed) {
        if (seenActivated.has(tool.name)) continue;
        seenActivated.add(tool.name);
        activatedTools.push({ name: tool.name, description: tool.description ?? "" });
      }
    } else {
      unavailableGroups.push({
        group: g,
        reason: `底层会话未能激活该组工具（未注册到工具池：${missing.map((m) => m.name).join(", ")}）`,
      });
    }
  }
  return {
    activatedGroups,
    alreadyActive,
    activatedTools,
    ...(unavailableTools.length > 0 ? { unavailableTools } : {}),
    ...(unavailableGroups.length > 0 ? { unavailableGroups } : {}),
  };
}
