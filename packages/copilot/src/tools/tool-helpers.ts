/**
 * @calcite/copilot —— 受控工具公共契约、安全白名单与辅助函数。
 *
 * 从 tools.ts 拆分而来（U06 · AG-06）。
 */
import { Type } from "typebox";
import { Value } from "typebox/value";
import type {
  AppSpecialistPort,
  CopilotProposal,
  GraphOp,
  GraphTopologyDef,
  KnowledgeLibraryPort,
  NodePrefabDef,
  VaultPort,
} from "@calcite/contract";
import type { GraphPackageStore } from "@calcite/graph";
import type { LayoutViewport, PrefabRegistry } from "@calcite/prefab";

/** P0-06：Copilot 唯一允许的工具名白名单。 */
export const COPILOT_TOOL_NAMES = [
  "list_prefabs",
  "inspect_node",
  "validate_ops",
  "submit_proposal",
] as const;

export type CopilotToolName = (typeof COPILOT_TOOL_NAMES)[number];

/** 工具越权（安全红线）异常。 */
export class CopilotSecurityError extends Error {
  readonly code = "COPILOT_TOOL_ALLOWLIST_VIOLATION";
  constructor(message: string) {
    super(message);
    this.name = "CopilotSecurityError";
  }
}

/** P0-06 硬断言：活动工具名必须严格是 COPILOT_TOOL_NAMES 子集。 */
export function assertCopilotToolAllowlist(activeToolNames: string[]): void {
  const allowed = new Set<string>(COPILOT_TOOL_NAMES);
  const forbidden = activeToolNames.filter((name) => !allowed.has(name));
  if (forbidden.length > 0) {
    throw new CopilotSecurityError(
      `Copilot 会话出现越权工具：${forbidden.join(", ")}；仅允许 ${COPILOT_TOOL_NAMES.join(", ")}`,
    );
  }
}

/** 提案内存 sink（submit_proposal / build_graph_patch 的出口，支持按 proposalId 回查免重发 ops）。 */
export interface ProposalSink {
  submit(proposal: CopilotProposal): void;
  latest(): CopilotProposal | undefined;
  getById?(proposalId: string): CopilotProposal | undefined;
  list?(): CopilotProposal[];
}

export class InMemoryProposalSink implements ProposalSink {
  private readonly items: CopilotProposal[] = [];

  submit(proposal: CopilotProposal): void {
    this.items.push(proposal);
  }

  latest(): CopilotProposal | undefined {
    return this.items[this.items.length - 1];
  }

  getById(proposalId: string): CopilotProposal | undefined {
    for (let i = this.items.length - 1; i >= 0; i -= 1) {
      if (this.items[i]!.id === proposalId) return this.items[i]!;
    }
    return undefined;
  }

  list(): CopilotProposal[] {
    return [...this.items];
  }
}

export interface CopilotToolDeps {
  graphId: string;
  store: GraphPackageStore;
  prefabs: PrefabRegistry;
  sink: ProposalSink;
  /** 提案 id 生成器（测试确定性）。 */
  nextProposalId?: () => string;
  /** 时钟（测试确定性）。 */
  now?: () => number;
}

/**
 * P1-37：内存覆盖 PrefabRegistry 视图。
 * 直接委托 PrefabRegistry.withOverlay（复制 Map，绝不写盘）。
 */
export function withSuggestedPrefabs(
  base: PrefabRegistry,
  suggested: NodePrefabDef[],
): PrefabRegistry {
  return base.withOverlay(suggested);
}

/** 规整提案携带的新建预制件（版本/内置标记/默认值）。 */
export function normalizeSuggested(def: NodePrefabDef): NodePrefabDef {
  return {
    ...def,
    version: Number.isInteger(def.version) && (def.version as number) > 0 ? (def.version as number) : 1,
    builtin: false,
    defaults: def.defaults ?? {},
  };
}

export function textResult(payload: unknown): { content: { type: "text"; text: string }[]; details: {} } {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], details: {} };
}

export function errorResult(message: string): { content: { type: "text"; text: string }[]; details: {} } {
  return { content: [{ type: "text", text: `ERROR: ${message}` }], details: {} };
}

export function unavailable(port: string): string {
  return `未接入 ${port} 端口（Daemon 未注入 AssistantInspectPorts），无法执行该操作。`;
}

// ── GraphOp 精确 schema（P0：真 LLM 曾 45 次盲猜 type/action/kind 全报 op_invalid） ──
const jsonObject = Type.Record(Type.String(), Type.Unknown());
export const graphOpSchema = Type.Union([
  Type.Object({
    op: Type.Literal("instantiate_prefab"),
    uid: Type.Optional(Type.String()),
    prefabId: Type.String(),
    overrides: Type.Optional(jsonObject),
  }),
  Type.Object({
    op: Type.Literal("add_custom_node"),
    uid: Type.Optional(Type.String()),
    primitive: Type.Union([
      Type.Literal("source"), Type.Literal("worker"), Type.Literal("judge"),
      Type.Literal("script"), Type.Literal("gate"), Type.Literal("sink"), Type.Literal("subgraph"),
    ]),
    config: jsonObject,
  }),
  Type.Object({
    op: Type.Literal("patch_node_overrides"),
    uid: Type.String(),
    patch: jsonObject,
    unsetFields: Type.Optional(Type.Array(Type.String())),
  }),
  Type.Object({
    op: Type.Literal("set_node_exec_mode"),
    uid: Type.String(),
    execMode: Type.Union([Type.Literal("active"), Type.Literal("bypass"), Type.Literal("mute")]),
  }),
  Type.Object({
    op: Type.Literal("archive_node"),
    uid: Type.String(),
    reason: Type.Optional(Type.String()),
  }),
  Type.Object({ op: Type.Literal("restore_node"), uid: Type.String() }),
  Type.Object({
    op: Type.Literal("purge_node_hard"),
    uid: Type.String(),
    confirmUid: Type.String(),
  }),
  Type.Object({
    op: Type.Literal("add_edge"),
    edge: Type.Object({
      id: Type.String(),
      from: Type.String(),
      to: Type.String(),
      fromPort: Type.Optional(Type.String()),
      toPort: Type.Optional(Type.String()),
      kind: Type.Union([
        Type.Literal("required"), Type.Literal("conditional"), Type.Literal("optional"),
        Type.Literal("reject"), Type.Literal("error"), Type.Literal("return"),
      ]),
      conditionRoute: Type.Optional(Type.String()),
      label: Type.Optional(Type.String()),
      enabled: Type.Optional(Type.Boolean()),
      returnPolicy: Type.Optional(
        Type.Object({
          resetMode: Type.Union([Type.Literal("warm"), Type.Literal("cold")]),
          maxIterations: Type.Optional(Type.Number()),
          cooldownMs: Type.Optional(Type.Number()),
          continuous: Type.Optional(Type.Boolean()),
        }),
      ),
    }),
  }),
  Type.Object({
    op: Type.Literal("update_edge"),
    id: Type.String(),
    patch: jsonObject,
  }),
  Type.Object({ op: Type.Literal("delete_edge"), id: Type.String() }),
  Type.Object({
    op: Type.Literal("upsert_blackboard_slot"),
    slot: Type.Object({
      key: Type.String(),
      title: Type.String(),
      valueType: Type.Union([
        Type.Literal("markdown"),
        Type.Literal("json"),
        Type.Literal("file_list"),
        Type.Literal("messages"),
      ]),
      reducer: Type.Optional(
        Type.Union([
          Type.Literal("replace"),
          Type.Literal("append"),
          Type.Literal("append_by_id"),
          Type.Literal("merge_shallow"),
        ]),
      ),
      description: Type.Optional(Type.String()),
      initialValue: Type.Optional(Type.Unknown()),
      persistAcrossRuns: Type.Optional(Type.Boolean()),
    }),
  }),
  Type.Object({ op: Type.Literal("delete_blackboard_slot"), key: Type.String() }),
  Type.Object({ op: Type.Literal("update_graph_meta"), patch: jsonObject }),
  Type.Object({
    op: Type.Literal("group_to_subgraph"),
    nodeUids: Type.Array(Type.String()),
    newGraphId: Type.String(),
    subgraphNodeUid: Type.Optional(Type.String()),
  }),
  Type.Object({
    op: Type.Literal("rebind_node_prefab"),
    uid: Type.String(),
    prefabId: Type.Optional(Type.String()),
    clearMatchingOverrides: Type.Optional(Type.Boolean()),
  }),
]);

/**
 * LLM 工具入参专用扁平 GraphOp Schema（~850B vs 15-way anyOf Union ~4500B）：
 * 消除 validate_ops / submit_proposal / edit_chamber 3 次重复 4.5KB union 膨胀，且显著提升 DeepSeek 等模型
 * OpenAI-compatible function calling 的稳定性；严格运行时结构校验仍由 `isValidGraphOps` 与 `GraphEditor` 守门。
 */
export const graphOpToolParamSchema = Type.Object({
  op: Type.Enum([
    "instantiate_prefab",
    "add_custom_node",
    "patch_node_overrides",
    "set_node_exec_mode",
    "archive_node",
    "restore_node",
    "purge_node_hard",
    "add_edge",
    "update_edge",
    "delete_edge",
    "upsert_blackboard_slot",
    "delete_blackboard_slot",
    "update_graph_meta",
    "group_to_subgraph",
    "rebind_node_prefab",
  ]),
  uid: Type.Optional(Type.String()),
  prefabId: Type.Optional(Type.String()),
  overrides: Type.Optional(jsonObject),
  primitive: Type.Optional(Type.String()),
  config: Type.Optional(jsonObject),
  patch: Type.Optional(jsonObject),
  unsetFields: Type.Optional(Type.Array(Type.String())),
  execMode: Type.Optional(Type.String()),
  reason: Type.Optional(Type.String()),
  confirmUid: Type.Optional(Type.String()),
  edge: Type.Optional(jsonObject),
  id: Type.Optional(Type.String()),
  slot: Type.Optional(jsonObject),
  key: Type.Optional(Type.String()),
  nodeUids: Type.Optional(Type.Array(Type.String())),
  newGraphId: Type.Optional(Type.String()),
  subgraphNodeUid: Type.Optional(Type.String()),
  clearMatchingOverrides: Type.Optional(Type.Boolean()),
});

/** 供内核/测试在不含 typebox 依赖的上下文里校验 GraphOp[]。 */
export function isValidGraphOps(value: unknown): value is GraphOp[] {
  return Value.Check(Type.Array(graphOpSchema), value);
}

/** 供助手专用 submit_proposal 注入的扩展钩子（Copilot 4 工具保持原语义）。 */
export interface BuildCopilotToolsOptions {
  /** 追加到 submit_proposal 工具描述末尾的硬规则（仅助手工具集使用）。 */
  submitProposalDescriptionSuffix?: string;
  /**
   * 治理绑定会话禁止提交提案：即使工具被宿主漏装进会话，execute 也必须拒绝。
   * 未绑定的普通助手会话不传，保持既有语义。
   */
  submitProposalDisabledReason?: string;
  /**
   * 提交前准备（例如：按模拟拓扑为新增节点补分层排版坐标）。
   * 返回值会并入 submit_proposal 的工具结果；抛错不会阻断提案提交。
   */
  prepareSubmitProposal?: (
    proposal: CopilotProposal,
  ) => Promise<Record<string, unknown> | undefined>;
}

/** 助手运行期权限分层：只读 / 副驾驶（默认）/ 自主 / 全自主（免确认）/ 监督扩散（根治理）。 */
export type AssistantPermissionTier = "readonly" | "copilot" | "autonomous" | "bypass" | "autorder";

export const READONLY_BLOCK_MESSAGE =
  "当前为「只读顾问」模式，禁止执行写操作或发起运行；如需执行请切换到「副驾驶」「自主」「全自主」或「监督扩散」模式";

/** 助手 submit_proposal 的排版硬规则（系统提示 + 工具描述共用口径；明确区分既有节点重排与新增节点自动排版，消除无效 round-trip）。 */
export const ASSISTANT_SUBMIT_LAYOUT_RULE =
  '建图排版硬规则：画布按执行顺序从左到右分层排布（上游在左、下游在右），避免节点重叠。对既有已落盘节点的重排/分组，提交前必须先调用 arrange_layout（action="auto_layout"）；对提案中尚未落盘的新增节点，submit_proposal / build_graph_patch 会自动基于模拟拓扑调用 arrange_layout(onlyMissing=true) 补齐缺失坐标（不覆盖用户手摆位置），无需先对未落盘节点单独调用 arrange_layout。';

/** 提案是否会改变节点/连线结构（纯 overrides / 黑板 / 元数据变更无需排版）。 */
export function proposalNeedsLayout(ops: GraphOp[]): boolean {
  return ops.some((op) =>
    op.op === "instantiate_prefab" ||
    op.op === "add_custom_node" ||
    op.op === "add_edge" ||
    op.op === "update_edge" ||
    op.op === "restore_node" ||
    op.op === "group_to_subgraph" ||
    op.op === "rebind_node_prefab",
  );
}

export const ASSISTANT_TOOL_NAMES = [
  // 已有 4 个
  "list_prefabs",
  "inspect_node",
  "validate_ops",
  "submit_proposal",
  // 新增 7 个（只读 / 内存预演 / 提问）
  "list_runs",
  "inspect_run_view",
  "inspect_tool_traces",
  "inspect_slot_entries",
  "inspect_blackboard",
  "list_configured_models",
  "ask_clarification",
  // Wave 11 · 全工作区与外部挂载目录只读感知工具（严守 P0-06 零写盘红线）
  "list_workspace_graphs",
  "list_mounts",
  "browse_directory",
  "read_workspace_file",
  "search_workspace_files",
  "read_project_context",
  // P0 · 试运行 / 验收 / 提案落地闭环
  "start_run",
  "stop_run",
  "inspect_acceptance",
  "compare_acceptance",
  "apply_proposal",
  // L1–L4 · 室节点编辑 / 封装 / 视觉排布 / 节点态控制 / 室试跑 / 多模态资产 / 运行对比与指标 / 知识沉淀 / 资产与闸门治理
  "edit_chamber",
  "wrap_into_chamber",
  "arrange_layout",
  "control_node_state",
  "start_chamber_test",
  "inspect_media_asset",
  "compare_runs",
  "inspect_run_metrics",
  "update_knowledge",
  "manage_workbench_assets",
  "list_tools_and_mcp",
  "manage_pending_gates",
] as const;

export type AssistantToolName = (typeof ASSISTANT_TOOL_NAMES)[number];

/** 纯工作区无产线模式（`__workspace__`）下过滤掉的图谱专属工具集合。 */
export const WORKSPACE_GRAPH_ONLY_TOOLS: ReadonlySet<string> = new Set<string>([
  "inspect_graph", "inspect_node", "validate_ops", "submit_proposal", "build_graph_patch", "apply_proposal",
  "start_run", "stop_run", "run_and_diagnose", "edit_chamber", "wrap_into_chamber", "arrange_layout",
  "control_node_state", "start_chamber_test", "inspect_acceptance", "compare_acceptance", "compare_runs",
  "inspect_run_metrics", "inspect_run_view", "inspect_tool_traces", "inspect_slot_entries", "inspect_blackboard",
  "list_runs", "manage_pending_gates",
]);

/** 具备写操作或执行能力的助手工具集合（readonly 模式下硬拦截；diff_versions / list 只读子动作除外）。 */
export const ASSISTANT_WRITE_OR_EXEC_TOOLS: ReadonlySet<AssistantToolName> = new Set<AssistantToolName>([
  "apply_proposal",
  "start_run",
  "stop_run",
  "edit_chamber",
  "wrap_into_chamber",
  "arrange_layout",
  "control_node_state",
  "start_chamber_test",
  "update_knowledge",
  "manage_workbench_assets",
  "manage_pending_gates",
]);

export const VAULT_ASSISTANT_TOOL_NAMES = new Set<string>([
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
  "collab_table_list",
  "collab_table_read",
  "collab_table_create",
  "collab_table_upsert_row",
  "app_specialist_list",
  "app_specialist_dispatch",
  "app_specialist_status",
  "manage_cli_tool_kit",
  "manage_triggers",
  "inspect_environment",
  "inspect_terminals",
  "secret_vault_list",
  "secret_vault_store",
  "secret_vault_tag",
  "secret_vault_delete",
  "assistant_memory_list",
  "assistant_memory_search",
  "assistant_memory_save",
  "assistant_memory_delete",
  "web_search",
  // Phase 2 · 批量感知 / 场景配方 / 一步建图与运行聚合诊断工具（低认知负荷）
  "inspect_graph",
  "inspect_run_bundle",
  "get_scenario_recipe",
  "build_graph_patch",
  // Wave A (AI-2) · 一步发起试跑、等待终态/闸门并直接返回聚合诊断（闭环自修复）
  "run_and_diagnose",
  // Wave B (AI-1) · 渐进式工具分组按需激活元工具
  "activate_tool_group",
  // 助手侧子智能体（Subagent）与蜂群（Agent Team）编排工具（仅限调用已注册目录）
  "list_assistant_agents",
  "spawn_subagent",
  "launch_agent_team",
  "inspect_subagent_runs",
  // Wave E · /goal 长程自治目标步骤清单工具与 wait/hook 多头监听工具组
  "update_goal_checklist",
  "register_wait_hook",
  "wait_for_hooks",
  "list_wait_hooks",
  "cancel_wait_hook",
]);

/** 仅允许在助手侧子智能体（Subagent）隔离会话中挂载的受控工作区工具白名单（严禁挂载给前台 AI 助手本体）。 */
export const SUBAGENT_WORKSPACE_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  "subagent_list_dir",
  "subagent_read_file",
  "subagent_search_files",
  "subagent_file_stat",
  "subagent_write_file",
  "subagent_edit_file",
  "subagent_run_command",
]);

export function assertSubagentWorkspaceToolAllowlist(activeToolNames: string[]): void {
  const forbidden = activeToolNames.filter((name) => !SUBAGENT_WORKSPACE_TOOL_NAMES.has(name));
  if (forbidden.length > 0) {
    throw new CopilotSecurityError(
      `子智能体会话出现越权工具：${forbidden.join(", ")}；仅允许 ${[...SUBAGENT_WORKSPACE_TOOL_NAMES].join(", ")}`,
    );
  }
}

/** 助手按端口条件挂载的扩展生态工具名白名单（VAULT_ASSISTANT_TOOL_NAMES 的语义别名）。 */
export const ASSISTANT_EXTRA_TOOL_NAMES: ReadonlySet<string> = VAULT_ASSISTANT_TOOL_NAMES;

/**
 * 助手会话工具白名单硬断言（绝不含 write/edit/bash）。
 * 治理工具按 `governance_` 前缀放行；全局记忆仓库工具按 VAULT_ASSISTANT_TOOL_NAMES 白名单放行。
 */
export function assertAssistantToolAllowlist(
  activeToolNames: string[],
  options: { allowGovernanceTools?: boolean } = {},
): void {
  const allowed = new Set<string>(ASSISTANT_TOOL_NAMES);
  const allowGovernanceTools = options.allowGovernanceTools !== false;
  const forbidden = activeToolNames.filter(
    (name) =>
      !allowed.has(name) &&
      !VAULT_ASSISTANT_TOOL_NAMES.has(name) &&
      !(allowGovernanceTools && name.startsWith("governance_")),
  );
  if (forbidden.length > 0) {
    throw new CopilotSecurityError(
      `助手会话出现越权工具：${forbidden.join(", ")}；仅允许 ${ASSISTANT_TOOL_NAMES.join(", ")}`,
    );
  }
}

/** `list_configured_models` 的可选筛选（与 @calcite/contract 的 ModelSelectionOptions 同形，避免 copilot 反向依赖实现）。 */
export interface ListConfiguredModelsOptions {
  purpose?: "general" | "reasoning" | "fast";
  modality?: "chat" | "image" | "video" | "music" | "3d" | "audio" | "embedding";
  includeLegacy?: boolean;
}

/** 只读诊断与全工作区感知端口（由 Daemon 注入；未接入时工具安全返回提示）。 */
export interface AssistantInspectPorts {
  listRuns(graphId: string): unknown;
  runView(graphId: string, runId: string): unknown;
  runTools(graphId: string, runId: string): unknown;
  listEntries(graphId: string, nodeUid?: string, runId?: string): unknown;
  readBlackboard(graphId: string, branchId?: string, threadId?: string): unknown;
  listConfiguredModels(options?: ListConfiguredModelsOptions): unknown;
  /** Phase 2：单次聚合读取一次运行的全部诊断面（状态/报错/节点产出摘录/失败留痕/黑板/指标/验收）。 */
  inspectRunBundle?: (input: {
    graphId: string;
    runId?: string;
    threadId?: string;
    nodeUids?: string[];
    failedOnly?: boolean;
    maxOutputChars?: number;
    includeTraces?: boolean;
    includeBlackboard?: boolean;
    includeMetrics?: boolean;
  }) => unknown;
  /** Wave A (AI-2)：一步发起有界试跑（或室沙箱试跑）、等待终态/暂停/闸门并直接返回聚合诊断包（支持 AbortSignal）。 */
  runAndDiagnose?: (input: {
    graphId: string;
    branchId?: string;
    budgetUsd?: number;
    timeoutMs?: number;
    focusNodeUid?: string;
    threadId?: string;
    forkFromCheckpointId?: string;
    statePatch?: Record<string, unknown>;
    chamberPath?: string[];
    chamberInputs?: Record<string, string>;
    failedOnly?: boolean;
    maxOutputChars?: number;
    signal?: AbortSignal;
  }) => unknown;
  /** Wave 11 · 全工作区与外部挂载目录只读感知端口（可选，向后兼容旧测试）。 */
  listWorkspaceGraphs?: () => unknown;
  listMounts?: () => unknown;
  browseDirectory?: (input: { alias: string; subPath?: string; depth?: number; mediaOnly?: boolean }) => unknown;
  readWorkspaceFile?: (input: { alias: string; relativePath: string; startLine?: number; endLine?: number; maxBytes?: number }) => unknown;
  searchWorkspaceFiles?: (input: { alias?: string; query: string; subPath?: string; maxMatches?: number }) => unknown;
  readProjectContext?: (input: { scope: "project" | "node"; graphId?: string; nodeUid?: string; file: string }) => unknown;
  workspaceSnapshot?: () => {
    workspaceDir: string;
    graphs: Array<{ graphId: string; name: string }>;
    mounts: Array<{ alias: string; label: string; kind: string; access: string }>;
    environmentExcerpt?: string;
  };
  /** P0 + W30 + Wave A：发起试运行（小额预算、可中止；支持 threadId/forkFromCheckpointId/statePatch 及可选 waitForCompletion）。 */
  startRun?: (input: {
    graphId: string;
    branchId?: string;
    budgetUsd?: number;
    focusNodeUid?: string;
    threadId?: string;
    forkFromCheckpointId?: string;
    statePatch?: Record<string, unknown>;
    waitForCompletion?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  }) => unknown;
  /** P0：中止运行。 */
  stopRun?: (runId: string) => unknown;
  /** P0：读取节点验收标准与最近/指定运行的验收核验。 */
  inspectAcceptance?: (input: { graphId: string; nodeUid?: string; runId?: string }) => unknown;
  /** P0：把产出/判定与验收标准逐条比对。 */
  compareAcceptance?: (input: { graphId: string; nodeUid?: string; runId?: string }) => unknown;
  /** P0：提案落盘（必须 confirm=true 或 autonomous 模式）。 */
  applyProposal?: (input: { graphId: string; proposal: unknown; confirm: boolean }) => unknown;
  /** L1：编辑任意嵌套深度的室节点内部小图（草稿模式）。 */
  editChamber?: (input: { graphId: string; chamberPath: string[]; ops: GraphOp[]; confirm: boolean }) => unknown;
  /** L1：把选中节点圈选封装为室节点（草稿模式 + 布局同步）。 */
  wrapIntoChamber?: (input: {
    graphId: string;
    nodeUids: string[];
    chamberUid: string;
    chamberLabel?: string;
    confirm: boolean;
  }) => unknown;
  /** L1：纯视觉画布排布（不推进逻辑版本号）。 */
  arrangeLayout?: (input: {
    graphId: string;
    action: "auto_layout" | "set_node_presentation" | "upsert_group" | "remove_group" | "collapse_nodes";
    nodeUids?: string[];
    nodeUid?: string;
    orientation?: 0 | 90 | 180 | 270;
    collapsed?: boolean;
    groupId?: string;
    groupLabel?: string;
    groupColor?: string;
    proposedTopology?: GraphTopologyDef;
    onlyMissing?: boolean;
    viewport?: LayoutViewport;
  }) => unknown;
  /** L1：节点状态控制（重置会话 / Pin·Unpin 产物 / 挂载素材）。 */
  controlNodeState?: (input: {
    graphId: string;
    action: "reset_session" | "pin_output" | "unpin_output" | "attach_asset";
    nodeUid: string;
    branchId?: string;
    entry?: number;
    assetUri?: string;
    assetName?: string;
    confirm?: boolean;
  }) => unknown;
  /** L1 + Wave A：对指定室节点发起独立沙箱试跑（runKind: "chamber_test"，budgetUsd <= 5，可选 waitForCompletion）。 */
  startChamberTest?: (input: {
    graphId: string;
    chamberPath: string[];
    chamberInputs?: Record<string, string>;
    budgetUsd?: number;
    branchId?: string;
    waitForCompletion?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  }) => unknown;
  /** L1 多模态：安全检查工作区/图内/挂载目录的多模态素材元数据与受限预览。 */
  inspectMediaAsset?: (input: { graphId: string; uri: string; includeBase64Preview?: boolean }) => unknown;
  /** 多模态直传：安全读取工作区/图内/挂载图片为 base64（供支持视觉的模型直接看图）。 */
  loadImageAttachment?: (input: {
    graphId: string;
    uri: string;
    mimeType?: string;
  }) => { data: string; mimeType: string } | null;
  /** L2：对比同图两次运行的节点状态/判定/成本/耗时/产物与验收差异。 */
  compareRuns?: (input: { graphId: string; runIdA: string; runIdB: string }) => unknown;
  /** L2：查看运行效率指标（含最慢节点排行与自动优化建议）。 */
  inspectRunMetrics?: (input: { graphId: string; runId?: string }) => unknown;
  /** L2：沉淀知识条目到知识库节点或项目 .calcite/environment.md。 */
  updateKnowledge?: (input: {
    graphId: string;
    target: "knowledge_node" | "environment_md";
    nodeUid?: string;
    title: string;
    content: string;
    avoidRule?: string;
    tags?: string[];
    confirm: boolean;
  }) => unknown;
  /** L3：工作台资产与分支/版本管理（版本列表/对比/恢复、分支列表/拉分支/对比、快照、新建/克隆图包、另存预制件）。 */
  manageWorkbenchAssets?: (input: {
    graphId: string;
    action:
      | "create_graph"
      | "clone_graph"
      | "save_prefab_from_node"
      | "create_snapshot"
      | "diff_versions"
      | "list_versions"
      | "restore_version"
      | "list_branches"
      | "fork_branch"
      | "diff_branch";
    targetGraphId?: string;
    name?: string;
    nodeUid?: string;
    prefabId?: string;
    message?: string;
    versionA?: number;
    versionB?: number;
    targetVersion?: number;
    fromBranchId?: string;
    atNodeUid?: string;
    branchA?: string;
    branchB?: string;
    confirm?: boolean;
  }) => unknown;
  /** L3：只读列出已安装 MCP 服务器摘要、CLI 工具套件与内置工具目录（严禁泄露 env/headers 凭据）。 */
  listToolsAndMcp?: () => unknown;
  /** 管理「设置 → 工具仓库 → CLI」应用 CLI 工具套件。 */
  manageCliToolKit?: (input: {
    action: "list" | "probe" | "upsert" | "test" | "toggle" | "remove";
    id?: string;
    enabled?: boolean;
    kit?: Record<string, unknown>;
    timeoutMs?: number;
  }) => Promise<unknown> | unknown;
  /** L3 + W30：查看或审批当前图的待处理人工闸门、节点级 interrupt 断点与预算追加请求。 */
  managePendingGates?: (input: {
    graphId: string;
    action: "list" | "approve" | "reject" | "route" | "grant_budget";
    gateId?: string;
    reason?: string;
    route?: string;
    editedPayload?: string;
    editedState?: Record<string, unknown>;
    extraBudgetUsd?: number;
    confirm?: boolean;
  }) => unknown;
  /** 全局 Obsidian 式多格式记忆知识仓库（md / csv / txt / kv）。 */
  vault?: VaultPort;
  /** 全局操机技能书端口（供主会话查阅与整理技能书）。 */
  knowledgeLibrary?: KnowledgeLibraryPort;
  /** 按应用分设的独一应用专员派单端口。 */
  appSpecialists?: AppSpecialistPort;
  /** 当前项目协同数据表读写端口。 */
  collabTable?: {
    list: () => unknown;
    get: (tableId: string) => unknown;
    create?: (input: {
      id?: string;
      name: string;
      description?: string;
      columns?: Array<{
        id?: string;
        name: string;
        type?: "text" | "status" | "tag" | "owner" | "number" | "link" | "check";
        options?: string[];
      }>;
    }) => Promise<unknown> | unknown;
    upsertRow: (input: {
      tableId: string;
      rowId?: string;
      cells: Record<string, string | number | boolean>;
      updatedBy?: string;
    }) => Promise<unknown> | unknown;
  };
  /** U11 / W28：自动化触发器管理端口（定时调度 / 文件监听 / 本地 Webhook）。 */
  triggers?: {
    list: (opts?: { includeEmptyGraphs?: boolean; includeEmptyAssistant?: boolean }) => unknown;
    get: (triggerId: string) => unknown;
    create: (input: Record<string, unknown>) => Promise<unknown> | unknown;
    update: (triggerId: string, patch: Record<string, unknown>) => Promise<unknown> | unknown;
    delete: (triggerId: string) => Promise<unknown> | unknown;
    toggle: (triggerId: string, enabled: boolean) => Promise<unknown> | unknown;
    fireNow: (triggerId: string, input?: { payload?: string; dryRun?: boolean }) => Promise<unknown> | unknown;
    history: (filter?: { triggerId?: string; unitId?: string; limit?: number }) => unknown;
    previewCron: (input: { cron: string; timezone?: string; count?: number }) => unknown;
  };
  /** U12：系统环境能力自检与托管执行环境只读观测端口。 */
  environment?: {
    capabilities: (opts?: { refresh?: boolean }) => Promise<unknown> | unknown;
    listEnvironments: () => Promise<unknown> | unknown;
  };
  /** U10：工作台终端网格只读观测端口（绝不写入终端或执行命令）。 */
  terminals?: {
    list: () => unknown;
    read: (sessionId: string, afterSeq?: number) => unknown;
  };
  /** 助手内置全局加密密钥库端口（仅暴露脱敏元数据、入库、标注与删除，绝不向 LLM 暴露 reveal 明文）。 */
  secretVault?: import("../vault/index.ts").AssistantSecretVaultStore;
  /** 助手内置全局记忆库端口（偏好/铁律/事实/流程/项目备忘）。 */
  assistantMemory?: import("../vault/index.ts").AssistantMemoryStore;
  /** 助手侧子智能体与蜂群运行时端口（前台仅读，写操作只能委托给受控子智能体/外置 CLI）。 */
  subagents?: import("../subagents/index.ts").AssistantSubagentRuntime;
  /** 内置可配置 Web Search MCP（默认 Tavily，可自由切换 Brave/Serper/Exa/自定义 API）只读联网搜索端口。 */
  webSearch?: (input: {
    query: string;
    max_results?: number;
    search_depth?: "basic" | "advanced";
    topic?: "general" | "news";
    include_answer?: boolean;
    include_raw_content?: boolean;
    include_domains?: string[];
    exclude_domains?: string[];
    time_range?: "day" | "week" | "month" | "year";
  }) => Promise<string> | string;
}

export interface AssistantClarification {
  question: string;
  options: string[];
  allowFreeText?: boolean;
}

export interface AssistantClarificationSink {
  submit(value: AssistantClarification): void;
}

export interface AssistantToolDeps {
  graphId: string;
  store: GraphPackageStore;
  prefabs: PrefabRegistry;
  sink: ProposalSink;
  inspect?: AssistantInspectPorts;
  clarification?: AssistantClarificationSink;
  /** 运行期权限分层（默认 "copilot"）。 */
  permissionTier?: AssistantPermissionTier;
  /** 治理绑定会话：submit_proposal 即使被宿主漏装也必须拒绝（纵深防御）。 */
  governanceBound?: boolean;
  /** Phase 2：显式开启批量图工具（inspect_graph / get_scenario_recipe / build_graph_patch）。 */
  includeBatchGraphTools?: boolean;
  /** Phase 2：按 proposalId 跨回合回查已提交提案，使 apply_proposal 无需重发 ops[]。 */
  resolveProposalById?: (proposalId: string) => CopilotProposal | undefined;
  /** Wave B (AI-5)：当前工作区路径（用于项目作用域记忆读写隔离）。 */
  workspaceDir?: string;
  /** Wave B (AI-1)：工具挂载模式（"full" 兼容旧行为；"progressive" 精简核心 + activate_tool_group 按需激活）。 */
  toolGroupMode?: import("./tool-groups.ts").AssistantToolGroupMode;
  /** Wave B (AI-1)：渐进模式下本回合已激活的专家工具组集合。 */
  activeToolGroups?: readonly import("./tool-groups.ts").AssistantToolGroupId[];
  /** Wave B (AI-1)：模型调用 activate_tool_group 时的宿主动态激活回调。 */
  onActivateToolGroups?: (
    groups: import("./tool-groups.ts").AssistantToolGroupId[],
  ) => import("./tool-groups.ts").ActivateToolGroupResult;
  nextProposalId?: () => string;
  now?: () => number;
}
