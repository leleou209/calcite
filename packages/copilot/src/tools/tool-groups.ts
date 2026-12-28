/**
 * @calcite/copilot —— Wave B (AI-1) 渐进式工具分组路由（Progressive Tool-Group Routing）。
 *
 * 目标：在完整保留 70 个受控领域能力的前提下，将普通回合默认暴露给模型的活动工具从 ~70 个（~31.5 KB）
 * 瘦身到 18–19 个精简核心工具（~15–18 KB），其余 5 组专家工具按零 LLM 上下文信号自动解锁，
 * 或由模型在回合内单次调用 `activate_tool_group` 实时解锁并接入 Pi `AgentSession.setActiveToolsByName`。
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { errorResult, textResult } from "./tool-helpers.ts";

export const ASSISTANT_TOOL_GROUP_IDS = [
  "vault_kb",
  "memory_secrets",
  "automation_apps_cli",
  "vcs_chambers",
  "deep_debug",
  "subagent_team",
  "wait_hooks",
] as const;

export type AssistantToolGroupId = (typeof ASSISTANT_TOOL_GROUP_IDS)[number];

export type AssistantToolGroupMode = "full" | "progressive";

export interface ToolGroupSpec {
  id: AssistantToolGroupId;
  summary: string;
  tools: ReadonlySet<string>;
}

/** 精简核心层（始终常驻活动，覆盖 90% 建图/改图/试跑诊断/工作区查阅场景）。 */
export const ASSISTANT_CORE_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  "inspect_graph",
  "list_prefabs",
  "inspect_node",
  "get_scenario_recipe",
  "build_graph_patch",
  "validate_ops",
  "submit_proposal",
  "apply_proposal",
  "arrange_layout",
  "list_configured_models",
  "ask_clarification",
  "start_run",
  "stop_run",
  "run_and_diagnose",
  "inspect_run_bundle",
  "read_workspace_file",
  "search_workspace_files",
  "browse_directory",
  "activate_tool_group",
  "update_goal_checklist",
]);

export const ASSISTANT_TOOL_GROUPS: Readonly<Record<AssistantToolGroupId, ToolGroupSpec>> = {
  vault_kb: {
    id: "vault_kb",
    summary: "Global Vault files & Knowledge Library playbooks (vault_*, kb_*)",
    tools: new Set<string>([
      "vault_tree",
      "vault_search",
      "vault_outline",
      "vault_read",
      "vault_write",
      "vault_append",
      "vault_kv_set",
      "kb_catalog",
      "kb_open_book",
      "kb_search",
      "kb_read_entry",
      "kb_record",
    ]),
  },
  memory_secrets: {
    id: "memory_secrets",
    summary: "Assistant long-term Memory Vault & encrypted Secret Vault (assistant_memory_*, secret_vault_*)",
    tools: new Set<string>([
      "assistant_memory_list",
      "assistant_memory_search",
      "assistant_memory_save",
      "assistant_memory_delete",
      "secret_vault_list",
      "secret_vault_store",
      "secret_vault_tag",
      "secret_vault_delete",
    ]),
  },
  automation_apps_cli: {
    id: "automation_apps_cli",
    summary: "Triggers, host environment, terminal grid, MCP/CLI kits, web search, collab tables & desktop app specialists",
    tools: new Set<string>([
      "manage_triggers",
      "inspect_environment",
      "inspect_terminals",
      "manage_cli_tool_kit",
      "list_tools_and_mcp",
      "web_search",
      "collab_table_list",
      "collab_table_read",
      "collab_table_create",
      "collab_table_upsert_row",
      "app_specialist_list",
      "app_specialist_dispatch",
      "app_specialist_status",
    ]),
  },
  vcs_chambers: {
    id: "vcs_chambers",
    summary: "Chambers/subflows, node pin/reset, knowledge updates, workbench assets/branches/snapshots, mounts & media inspect",
    tools: new Set<string>([
      "edit_chamber",
      "wrap_into_chamber",
      "control_node_state",
      "start_chamber_test",
      "update_knowledge",
      "manage_workbench_assets",
      "list_workspace_graphs",
      "list_mounts",
      "read_project_context",
      "inspect_media_asset",
    ]),
  },
  deep_debug: {
    id: "deep_debug",
    summary: "Granular run history, traces, slot entries, blackboard, acceptance, run comparison, metrics & pending gates",
    tools: new Set<string>([
      "list_runs",
      "inspect_run_view",
      "inspect_tool_traces",
      "inspect_slot_entries",
      "inspect_blackboard",
      "inspect_acceptance",
      "compare_acceptance",
      "compare_runs",
      "inspect_run_metrics",
      "manage_pending_gates",
    ]),
  },
  subagent_team: {
    id: "subagent_team",
    summary: "Assistant subagents (Explore / Builder / general-purpose / custom) & external CLI Agent Team swarm orchestration",
    tools: new Set<string>([
      "list_assistant_agents",
      "spawn_subagent",
      "launch_agent_team",
      "inspect_subagent_runs",
    ]),
  },
  wait_hooks: {
    id: "wait_hooks",
    summary:
      "Multi-source reactive wait & hook group (register_wait_hook / wait_for_hooks / list_wait_hooks / cancel_wait_hook): timed sleep + concurrent file/run/subagent/terminal/trigger/local-http hook early wakeup",
    tools: new Set<string>([
      "register_wait_hook",
      "wait_for_hooks",
      "list_wait_hooks",
      "cancel_wait_hook",
    ]),
  },
};

const GROUP_SIGNAL_PATTERNS: ReadonlyArray<{ group: AssistantToolGroupId; pattern: RegExp }> = [
  {
    group: "vault_kb",
    pattern: /(?:vault|知识库|知识仓库|知识架|技能书|操机|wikilink|\bkb\b|记忆仓库)/i,
  },
  {
    group: "memory_secrets",
    pattern: /(?:记住|长期记忆|记忆库|偏好|密钥|api\s*key|secret|token|凭证|凭据|secret:\/\/)/i,
  },
  {
    group: "automation_apps_cli",
    pattern:
      /(?:触发器|trigger|cron|webhook|定时|终端|terminal|环境|docker|python|ffmpeg|\bmcp\b|cli套件|cli\s*kit|联网|搜索|web_search|协同表|数据表|专员|桌面应用|specialist)/i,
  },
  {
    group: "vcs_chambers",
    pattern:
      /(?:子流程|室节点|chamber|封装|pin|重置会话|错题本|知识节点|分支|branch|快照|snapshot|版本回滚|克隆产线|新建产线|保存预制件|挂载|mount|素材|图片|视频|音频|environment\.md)/i,
  },
  {
    group: "subagent_team",
    pattern:
      /(?:subagent|子智能体|子代理|builder|探索者|\bexplore\b|蜂群|agent\s*team|组队|改文件|修改文件|写文件|改代码|重构|修复|修改|实现|排查|报错|类型错误|编辑|代码|\bfix\b|\bbug\b|\bedit\b|\bimplement\b|\brefactor\b|\bdebug\b|claude|codex|\bpi\b)/i,
  },
  {
    group: "deep_debug",
    pattern:
      /(?:对比运行|compare|工具留痕|trace|槽位|黑板|blackboard|验收|acceptance|效率指标|metrics|耗时|闸门|gate|审批|历史运行|list_runs)/i,
  },
  {
    group: "wait_hooks",
    pattern:
      /(?:等待|休眠|监听|钩子|唤醒|多头监听|\bwait\b|\bhook\b|\bwatch\b|wait_for_hooks|register_wait_hook)/i,
  },
];

/** 零 LLM 确定性信号检测：按消息关键词、附件/选区、密钥捕获与上下文引用预激活匹配专家工具组。 */
export function detectAutoActivatedToolGroups(signals: {
  content?: string;
  hasAttachments?: boolean;
  hasSelection?: boolean;
  hasCapturedSecrets?: boolean;
  hasIdeContext?: boolean;
  isWorkspaceOnly?: boolean;
  contextRefs?: ReadonlyArray<{ nodeUid?: string; runId?: string; error?: string }>;
}): AssistantToolGroupId[] {
  const matched = new Set<AssistantToolGroupId>();
  if (signals.hasCapturedSecrets) matched.add("memory_secrets");
  if (signals.hasAttachments || signals.hasSelection) matched.add("vcs_chambers");
  if (signals.hasIdeContext || signals.isWorkspaceOnly) matched.add("subagent_team");
  if (signals.contextRefs?.some((r) => Boolean(r.runId || r.error))) {
    matched.add("deep_debug");
  }
  const text = (signals.content ?? "").trim();
  if (text.length > 0) {
    for (const rule of GROUP_SIGNAL_PATTERNS) {
      if (rule.pattern.test(text)) matched.add(rule.group);
    }
  }
  return ASSISTANT_TOOL_GROUP_IDS.filter((id) => matched.has(id));
}

export function normalizeToolGroupIds(raw: unknown): AssistantToolGroupId[] {
  if (!Array.isArray(raw)) return [];
  const valid = new Set<string>(ASSISTANT_TOOL_GROUP_IDS);
  const out: AssistantToolGroupId[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const id = typeof item === "string" ? item.trim() : "";
    if (!id || !valid.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id as AssistantToolGroupId);
  }
  return out;
}

export interface ActivateToolGroupResult {
  activatedGroups: AssistantToolGroupId[];
  alreadyActive: AssistantToolGroupId[];
  activatedTools: Array<{ name: string; description: string }>;
  unavailableTools?: string[];
  unavailableGroups?: Array<{ group: AssistantToolGroupId; reason: string }>;
}

/** 构造 `activate_tool_group` 元工具，允许模型在回合中按需解锁 7 个专家工具包。 */
export function createActivateToolGroupTool(
  onActivate: (groups: AssistantToolGroupId[]) => ActivateToolGroupResult,
): ToolDefinition {
  return defineTool({
    name: "activate_tool_group",
    label: "激活专家工具组",
    description:
      "Unlock specialist tool packs on demand for this session: vault_kb (Vault/KB), memory_secrets (Memory/Secret Vault), automation_apps_cli (Triggers/Env/Terminals/MCP/CLI/WebSearch/Tables/Apps), vcs_chambers (Chambers/Snapshots/Branches/Media/Mounts), subagent_team (Spawn Subagents / Launch Agent Team / External CLIs), deep_debug (Traces/Blackboard/Acceptance/Metrics/Gates), wait_hooks (Multi-source Hook Registration + Timed/Hook-Woken Wait).",
    parameters: Type.Object({
      groups: Type.Array(
        Type.Enum(["vault_kb", "memory_secrets", "automation_apps_cli", "vcs_chambers", "subagent_team", "deep_debug", "wait_hooks"]),
        { minItems: 1 },
      ),
    }),
    async execute(_id, params) {
      const requested = normalizeToolGroupIds(params.groups);
      if (requested.length === 0) {
        return errorResult(`groups 必须包含有效组名：${ASSISTANT_TOOL_GROUP_IDS.join(", ")}`);
      }
      const res = onActivate(requested);
      const hasUnavailable =
        (res.unavailableGroups?.length ?? 0) > 0 || (res.unavailableTools?.length ?? 0) > 0;
      const nothingUsable =
        res.activatedGroups.length === 0 &&
        res.alreadyActive.length === 0 &&
        res.activatedTools.length === 0;
      if (nothingUsable && hasUnavailable) {
        const detail = (res.unavailableGroups ?? [])
          .map((u) => `${u.group}: ${u.reason}`)
          .join("; ");
        return errorResult(
          detail || `无法激活工具组 ${requested.join(", ")}（工具未注册到当前会话：${(res.unavailableTools ?? []).join(", ")}）`,
        );
      }
      return textResult({
        ok: true,
        activatedGroups: res.activatedGroups,
        alreadyActive: res.alreadyActive,
        activatedTools: res.activatedTools,
        ...(res.unavailableTools && res.unavailableTools.length > 0
          ? { unavailableTools: res.unavailableTools }
          : {}),
        ...(res.unavailableGroups && res.unavailableGroups.length > 0
          ? { unavailableGroups: res.unavailableGroups }
          : {}),
      });
    },
  });
}

/**
 * 将完整允许工具集切分为「初始活动工具 + 延迟挂载专家工具」。
 * - `mode === "full"`：返回全部工具为活动工具，零延迟（完全向后兼容既有测试）；
 * - `mode === "progressive"`：仅初始暴露精简核心层 + 已激活专家组 + `activate_tool_group`，其余放入 `deferredTools`。
 */
export function partitionAssistantToolsByGroup(
  allTools: readonly ToolDefinition[],
  options: {
    mode: AssistantToolGroupMode;
    activeGroups?: readonly AssistantToolGroupId[];
    onActivateGroups?: (groups: AssistantToolGroupId[]) => ActivateToolGroupResult;
  },
): { activeTools: ToolDefinition[]; deferredTools: ToolDefinition[] } {
  if (options.mode !== "progressive") {
    return { activeTools: [...allTools], deferredTools: [] };
  }

  const activeGroupSet = new Set<AssistantToolGroupId>(options.activeGroups ?? []);
  const activeDeferredNames = new Set<string>();
  for (const gid of activeGroupSet) {
    for (const name of ASSISTANT_TOOL_GROUPS[gid].tools) activeDeferredNames.add(name);
  }

  const allGroupedNames = new Set<string>();
  for (const gid of ASSISTANT_TOOL_GROUP_IDS) {
    for (const name of ASSISTANT_TOOL_GROUPS[gid].tools) allGroupedNames.add(name);
  }

  const activeTools: ToolDefinition[] = [];
  const deferredTools: ToolDefinition[] = [];
  for (const tool of allTools) {
    if (
      ASSISTANT_CORE_TOOL_NAMES.has(tool.name) ||
      activeDeferredNames.has(tool.name) ||
      !allGroupedNames.has(tool.name)
    ) {
      activeTools.push(tool);
    } else {
      deferredTools.push(tool);
    }
  }

  if (deferredTools.length > 0 && !activeTools.some((t) => t.name === "activate_tool_group")) {
    const activateTool = createActivateToolGroupTool(
      options.onActivateGroups ??
        ((groups) => {
          const newlyActivated: AssistantToolGroupId[] = [];
          const alreadyActive: AssistantToolGroupId[] = [];
          const unlocked: Array<{ name: string; description: string }> = [];
          for (const g of groups) {
            if (activeGroupSet.has(g)) {
              alreadyActive.push(g);
              continue;
            }
            activeGroupSet.add(g);
            newlyActivated.push(g);
            const names = ASSISTANT_TOOL_GROUPS[g].tools;
            for (const dt of deferredTools) {
              if (names.has(dt.name)) {
                unlocked.push({ name: dt.name, description: dt.description ?? "" });
              }
            }
          }
          return { activatedGroups: newlyActivated, alreadyActive, activatedTools: unlocked };
        }),
    );
    activeTools.push(activateTool);
  }

  return { activeTools, deferredTools };
}
