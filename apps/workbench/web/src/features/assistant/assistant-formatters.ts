/**
 * U06 assistant —— 公共类型、工具标签映射、错误人性化转译与格式化纯函数。
 *
 * 从 components/AssistantDrawer.tsx 拆分而来（U06 · AG-06）。
 * 零硬编码 hex 颜色、零内联样式标签。
 */
import type {
  AssistantClarification,
  AssistantMessage,
  AssistantPart,
  AssistantPermissionTier,
  AssistantToolTrace,
  DaemonTransport,
} from "../../api/transport.ts";
import type { InteractionStore } from "../../store/interaction-store.ts";
import type { ServerTruthState } from "../../store/server-truth.ts";
import type { CopilotProposal, MountTreeEntry, Topology } from "../../types.ts";
import type { RightDockMode } from "../../components/RightDockModeSlider.tsx";
import type {
  LocateResult,
  SelectionDraftController,
  SelectionRef,
  SelectionScope,
} from "../annotations/index.ts";
import { pickLocale, readLocale, type LocaleId } from "../../lib/i18n.ts";
import type { AssistantSubagentView, ExternalCliEntryView } from "./assistant-agents-api.ts";

export interface AssistantDrawerProps {
  /** 是否处于可见展开态（常驻 keep-alive 抽屉隐藏时传 false，避免窃取全局 Escape；缺省为 true）。 */
  open?: boolean;
  server: ServerTruthState;
  topology: Topology | null;
  transport: DaemonTransport;
  authToken?: string;
  interactionStore: InteractionStore;
  onRefresh: () => Promise<void>;
  /** 可选：提案应用/撤销直接通知工作台记录本地拓扑撤销栈。 */
  onTopologyApplied?: (graph: Topology, meta?: { hash?: string; draft?: boolean }) => void;
  /** 收到 `prefill` 时自动填入输入框（画布「✦ 调优」入口）。 */
  prefill?: string;
  onPrefillConsumed?: () => void;
  /** 从 AI 助手节点跳转：直接打开指定侧边栏会话。 */
  requestedThreadId?: string | null;
  onRequestedThreadConsumed?: () => void;
  /** G22：把当前侧边栏会话同步给 App，治理面板开单必须绑定真实会话。 */
  onThreadChange?: (threadId: string | null) => void;
  /** 会话标注：共享草稿控制器与当前作用域 + 原处回跳回调。 */
  draftController?: SelectionDraftController;
  annotationScope?: SelectionScope;
  onRevealSelection?: (item: SelectionRef) => Promise<LocateResult> | LocateResult;
  /** 右侧统一抽屉的 AI 助手 / 治理滑块切换。 */
  dockMode?: RightDockMode;
  onSwitchDockMode?: (mode: RightDockMode) => void;
  onClose?: () => void;
  /** 打开「设置」标签页（模型与路由）。 */
  onOpenSettings?: () => void;
  /** 右侧统一 24px 作用域条展示用上下文元数据。 */
  projectName?: string;
  activeGraphName?: string | null;
  activeBranchName?: string | null;
  /** 助手子智能体/外置 CLI 目录刷新版本号（来自右侧配置台修改后通知）。 */
  agentCatalogTick?: number;
  /** 来自右侧配置台的实时子智能体目录快照（变更后 0ms 同步前台切换器）。 */
  syncedAssistantAgents?: readonly AssistantSubagentView[] | null;
  /** 来自右侧配置台的实时外置 CLI 目录快照。 */
  syncedExternalClis?: readonly ExternalCliEntryView[] | null;
  /** 点击子智能体变更文件芯片或聊天 path:line 引用时直接在编辑器中打开。 */
  onOpenWorkspaceFile?: (relPath: string, line?: number) => void;
  /** 在编辑器中打开对应文件的 Git Diff 审查视图。 */
  onOpenWorkspaceDiff?: (relPath: string, staged?: boolean) => void;
  /** `/mission` 升格或目标条跳转打开指挥部（Mission Room）。 */
  onOpenMissionRoom?: () => void;
}

export interface LiveTurn {
  streaming: boolean;
  turnId: string | null;
  content: string;
  thinking: string;
  tools: AssistantToolTrace[];
  parts: AssistantPart[];
  proposal?: CopilotProposal;
  clarification?: AssistantClarification;
  error?: string;
  domainCode?: string;
}

export const EMPTY_LIVE: LiveTurn = {
  streaming: false,
  turnId: null,
  content: "",
  thinking: "",
  tools: [],
  parts: [],
};

export const QUICK_PROMPTS = [
  {
    icon: "search",
    label: "一键排障",
    labelEn: "Diagnose Run",
    prompt: "请用 inspect_run_view / inspect_tool_traces / inspect_slot_entries / compare_acceptance 对最近一次运行做完整证据链排障，定位根因并给出最小修复提案。",
    promptEn: "Use inspect_run_view / inspect_tool_traces / inspect_slot_entries / compare_acceptance to diagnose the latest run, pinpoint the root cause, and propose a minimal fix.",
  },
  {
    icon: "zap",
    label: "效率体检",
    labelEn: "Efficiency Audit",
    prompt: "请用 inspect_run_metrics 分析最近一次运行的耗时瓶颈、缓存命中率与返工率，给出可落地的降本提速建议。",
    promptEn: "Use inspect_run_metrics to analyze latency bottlenecks, cache hit rate, and rework rate of the latest run, and suggest concrete cost/speed optimizations.",
  },
  {
    icon: "layout",
    label: "整理画布",
    labelEn: "Arrange Canvas",
    prompt: "请帮我检查当前画布结构，使用 arrange_layout 自动整理布局并按阶段划分清晰分组。",
    promptEn: "Inspect the current canvas structure, run arrange_layout to tidy the layout, and organize nodes into clear phase groups.",
  },
  {
    icon: "flask",
    label: "试跑验证",
    labelEn: "Trial Run",
    prompt: "请先列出简要计划，再用小额试跑验证当前产线或子流程，结合工具留痕与产出检查是否达标。",
    promptEn: "Outline a brief plan, run a small trial of the current pipeline or subflow, and verify the outputs and tool traces against expectations.",
  },
] as const;

export const TIER_HINT_COPY: Readonly<Record<AssistantPermissionTier, { zh: string; en: string }>> = {
  readonly: {
    zh: "只读顾问：仅查阅、诊断与给提案，绝不改图或发起运行",
    en: "Read-only advisor: inspect, diagnose, and submit proposals without editing the graph or starting runs",
  },
  copilot: {
    zh: "半自动副驾驶（推荐）：草稿改图、排版与试跑，关键操作需你确认",
    en: "Copilot (Recommended): draft edits, layout, and trial runs with confirmation for key actions",
  },
  autonomous: {
    zh: "自主实验模式：在预算上限内自动试跑与迭代修复，不污染正式产物",
    en: "Autonomous lab mode: iterate trial runs and fixes within budget without touching production artifacts",
  },
  bypass: {
    zh: "全自主免确认模式：端到端直写改图、试跑、资产与审批流转",
    en: "Full autonomous bypass: auto-executes edits, runs, assets, and approvals without prompts",
  },
  autorder: {
    zh: "监督扩散模式：根协调者开单委派指挥官、审核组织提案与签收验收",
    en: "Supervision diffusion mode: root coordinator delegating commanders and signing acceptance",
  },
};

export const TIER_TEST_IDS: Readonly<Record<AssistantPermissionTier, string>> = {
  readonly: "assistant-tier-readonly",
  copilot: "assistant-tier-copilot",
  autonomous: "assistant-tier-autonomous",
  bypass: "assistant-tier-bypass",
  autorder: "assistant-tier-autorder",
};

export const MAX_ASSISTANT_ATTACHMENTS = 4;

export const GATE_REVIEW_PROMPT =
  '请调用 manage_pending_gates(action="list") 读取当前待审批闸门，汇总待审内容、上游依据与风险点，给出批准或打回建议。';

export const GATE_REVIEW_PROMPT_EN =
  'Call manage_pending_gates(action="list") to inspect pending approval gates, summarize upstream evidence and risks, and recommend approve or reject.';

export const PROPOSAL_CONFLICT_RE = /版本冲突|GRAPH_VERSION_CONFLICT|op_invalid|重复|already/i;

const ASSISTANT_TOOL_LABELS: Readonly<Record<string, string>> = {
  list_prefabs: "查询预制件库",
  inspect_node: "查看节点配置",
  validate_ops: "校验图变更",
  submit_proposal: "提交改图提案",
  list_runs: "查看运行列表",
  inspect_run_view: "查看运行详情",
  inspect_tool_traces: "核查工具留痕",
  inspect_slot_entries: "查看节点产出",
  inspect_blackboard: "查看共享黑板",
  list_configured_models: "查看可用模型",
  ask_clarification: "向你澄清确认",
  list_workspace_graphs: "查看项目产线",
  list_mounts: "查看外部目录",
  browse_directory: "浏览目录结构",
  read_workspace_file: "读取工作区文件",
  search_workspace_files: "检索工作区文件",
  read_project_context: "读取项目上下文",
  start_run: "发起试运行",
  stop_run: "中止运行",
  inspect_acceptance: "查看验收标准",
  compare_acceptance: "逐条比对验收",
  apply_proposal: "应用草稿变更",
  edit_chamber: "编辑子流程",
  wrap_into_chamber: "封装为子流程",
  arrange_layout: "整理画布布局",
  control_node_state: "节点状态控制",
  start_chamber_test: "子流程试跑",
  inspect_media_asset: "查看媒体素材",
  compare_runs: "对比两次运行",
  inspect_run_metrics: "运行效率体检",
  update_knowledge: "沉淀知识/错题",
  manage_workbench_assets: "产线/预制件/版本管理",
  list_tools_and_mcp: "查看工具与 MCP",
  manage_cli_tool_kit: "管理应用 CLI 套件",
  manage_pending_gates: "人工审批闸门",
  governance_start: "发起治理任务单",
  governance_view: "查看治理全局视图",
  governance_plan: "提交治理计划",
  governance_delegate: "委派子指挥官任务",
  governance_organize: "提交组织架构提案",
  governance_decide: "审批治理申请",
  governance_sign: "签收验收报告",
  governance_report: "提交根任务报告",
  governance_request: "向你请示决策",
  governance_revise_root: "修订根任务需求",
  governance_stop_root: "停止或取代根任务",
  governance_dispatch_batch: "复合批量派工",
  governance_board_post: "发布团队留言板消息",
  governance_steer: "发送中途纠偏",
  vault_tree: "浏览记忆仓库目录",
  vault_search: "检索记忆仓库",
  vault_outline: "查看记忆大纲与双链",
  vault_read: "读取记忆仓库文件",
  vault_write: "写入全局记忆",
  vault_append: "追加全局记忆/行",
  vault_kv_set: "读写全局键值",
  kb_catalog: "浏览操机技能书",
  kb_open_book: "翻看技能书目录",
  kb_search: "检索操机技能书",
  kb_read_entry: "读取技能书条目",
  kb_record: "记录操机技能",
  collab_table_list: "列出项目协同表",
  collab_table_read: "读取项目协同表",
  collab_table_create: "新建项目协同表",
  collab_table_upsert_row: "写入协同表记录",
  app_specialist_list: "查看桌面应用专员",
  app_specialist_dispatch: "向应用专员派单",
  app_specialist_status: "查询应用专员状态",
  manage_triggers: "管理自动化触发器",
  inspect_environment: "检测本机能力与运行环境",
  inspect_terminals: "只读查看终端会话",
  secret_vault_list: "查看全局密钥库",
  secret_vault_store: "自动标注并储存密钥",
  secret_vault_tag: "更新密钥标注与标签",
  secret_vault_delete: "删除全局密钥",
  assistant_memory_list: "查看助手记忆库",
  assistant_memory_search: "检索助手记忆库",
  assistant_memory_save: "写入助手长期记忆",
  assistant_memory_delete: "删除助手记忆",
  update_goal_checklist: "更新 Goal / Plan / Step 计划表",
  register_wait_hook: "注册多头等待监听钩子",
  wait_for_hooks: "定时等待与 Hook 监听唤醒",
  list_wait_hooks: "查看当前等待监听钩子",
  cancel_wait_hook: "取消等待监听钩子",
  list_assistant_agents: "查看可用子智能体目录",
  spawn_subagent: "委派助手子智能体",
  launch_agent_team: "拉起助手蜂群协作",
  inspect_subagent_runs: "查看子智能体进度",
};

const ASSISTANT_TOOL_LABELS_EN: Readonly<Record<string, string>> = {
  list_prefabs: "List Prefabs",
  inspect_node: "Inspect Node",
  validate_ops: "Validate Graph Ops",
  submit_proposal: "Submit Proposal",
  list_runs: "List Runs",
  inspect_run_view: "Inspect Run",
  inspect_tool_traces: "Inspect Tool Traces",
  inspect_slot_entries: "Inspect Outputs",
  inspect_blackboard: "Inspect Blackboard",
  list_configured_models: "List Models",
  ask_clarification: "Ask Clarification",
  list_workspace_graphs: "List Pipelines",
  list_mounts: "List Mounts",
  browse_directory: "Browse Directory",
  read_workspace_file: "Read File",
  search_workspace_files: "Search Files",
  read_project_context: "Read Project Context",
  start_run: "Start Trial Run",
  stop_run: "Stop Run",
  inspect_acceptance: "Inspect Criteria",
  compare_acceptance: "Compare Criteria",
  apply_proposal: "Apply Draft Changes",
  edit_chamber: "Edit Subflow",
  wrap_into_chamber: "Wrap into Subflow",
  arrange_layout: "Arrange Layout",
  control_node_state: "Control Node State",
  start_chamber_test: "Run Subflow Test",
  inspect_media_asset: "Inspect Media Asset",
  compare_runs: "Compare Runs",
  inspect_run_metrics: "Inspect Run Metrics",
  update_knowledge: "Update Knowledge",
  manage_workbench_assets: "Manage Pipelines / Prefabs / Versions",
  list_tools_and_mcp: "List Tools & MCP",
  manage_cli_tool_kit: "Manage App CLI Kit",
  manage_pending_gates: "Pending Approvals",
  governance_start: "Start Governance Order",
  governance_view: "View Governance State",
  governance_plan: "Submit Governance Plan",
  governance_delegate: "Delegate Sub-Order",
  governance_organize: "Propose Org Structure",
  governance_decide: "Decide Governance Request",
  governance_sign: "Sign Acceptance Report",
  governance_report: "Submit Root Report",
  governance_request: "Ask User Decision",
  governance_revise_root: "Revise Root Order",
  governance_stop_root: "Stop or Supersede Root Order",
  governance_dispatch_batch: "Batch Dispatch Actions",
  governance_board_post: "Post to Mission Board",
  governance_steer: "Steer Active Commander",
  vault_tree: "Browse Vault Tree",
  vault_search: "Search Vault",
  vault_outline: "Inspect Vault Outline",
  vault_read: "Read Vault File",
  vault_write: "Write Vault Memory",
  vault_append: "Append Vault Note/Row",
  vault_kv_set: "Set Vault KV",
  kb_catalog: "Browse Playbooks",
  kb_open_book: "Open Playbook TOC",
  kb_search: "Search Playbooks",
  kb_read_entry: "Read Playbook Entry",
  kb_record: "Record Playbook",
  collab_table_list: "List Project Tables",
  collab_table_read: "Read Project Table",
  collab_table_create: "Create Project Table",
  collab_table_upsert_row: "Upsert Table Row",
  app_specialist_list: "List App Specialists",
  app_specialist_dispatch: "Dispatch App Specialist",
  app_specialist_status: "Inspect Specialist Status",
  manage_triggers: "Manage Automation Triggers",
  inspect_environment: "Inspect System & Environments",
  inspect_terminals: "Inspect Terminal Sessions",
  secret_vault_list: "List Global Secret Vault",
  secret_vault_store: "Annotate & Store Secret",
  secret_vault_tag: "Update Secret Tags",
  secret_vault_delete: "Delete Vault Secret",
  assistant_memory_list: "List Assistant Memory",
  assistant_memory_search: "Search Assistant Memory",
  assistant_memory_save: "Save Assistant Memory",
  assistant_memory_delete: "Delete Assistant Memory",
  update_goal_checklist: "Update Goal / Plan / Step Table",
  register_wait_hook: "Register Wait Hook",
  wait_for_hooks: "Wait for Hooks / Timer",
  list_wait_hooks: "List Wait Hooks",
  cancel_wait_hook: "Cancel Wait Hook",
  list_assistant_agents: "List Subagents & CLIs",
  spawn_subagent: "Spawn Subagent",
  launch_agent_team: "Launch Agent Team",
  inspect_subagent_runs: "Inspect Subagent Runs",
};

export function formatAssistantToolName(toolName: string): string {
  if (readLocale() === "en-US") return ASSISTANT_TOOL_LABELS_EN[toolName] ?? toolName;
  return ASSISTANT_TOOL_LABELS[toolName] ?? toolName;
}

export interface HumanizedAssistantError {
  title: string;
  detail: string;
  suggestSettings: boolean;
}

export function humanizeAssistantError(raw: string, domainCode?: string): HumanizedAssistantError {
  const text = String(raw ?? "").trim();
  const combined = `${domainCode ?? ""} ${text}`;

  if (domainCode === "MODEL_NOT_CONFIGURED" || /MODEL_NOT_CONFIGURED|未配置.*模型|尚未配置可用模型/i.test(combined)) {
    return {
      title: "尚未配置可用模型",
      detail: "请先在「设置 → 模型与路由」添加服务商并载入至少一个可用模型。",
      suggestSettings: true,
    };
  }
  if (/(?:\b401\b|\b403\b|unauthorized|forbidden|invalid.?api.?key|api\s*key|authentication|鉴权失败|密钥)/i.test(combined)) {
    return {
      title: "模型服务鉴权失败",
      detail: "API 密钥无效、已过期或无权限，请在「设置 → 模型与路由」核对密钥与服务商配置。",
      suggestSettings: true,
    };
  }
  if (/(?:ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|fetch failed|Connection error|socket hang up|getaddrinfo|network)/i.test(combined)) {
    return {
      title: "无法连接模型服务",
      detail: "请检查网络状态，或在「设置 → 模型与路由」核对模型地址与密钥配置。",
      suggestSettings: true,
    };
  }
  return {
    title: "助手暂时无法完成回复",
    detail: "本次请求执行中断，可点击「重试发送」再试一次，或展开下方技术详情排查原因。",
    suggestSettings: false,
  };
}

export function localizeHumanizedAssistantError(
  base: HumanizedAssistantError,
  locale: LocaleId,
): HumanizedAssistantError {
  if (locale !== "en-US") return base;
  if (base.title === "尚未配置可用模型") {
    return {
      title: "No Model Configured",
      detail: "Add a provider and load at least one model under Settings → Models & Routing.",
      suggestSettings: true,
    };
  }
  if (base.title === "模型服务鉴权失败") {
    return {
      title: "Model Authentication Failed",
      detail: "API key is invalid, expired, or unauthorized. Verify your provider settings under Settings → Models & Routing.",
      suggestSettings: true,
    };
  }
  if (base.title === "无法连接模型服务") {
    return {
      title: "Cannot Reach Model Service",
      detail: "Check your network connection or verify the endpoint URL and API key under Settings → Models & Routing.",
      suggestSettings: true,
    };
  }
  return {
    title: "Assistant Could Not Complete Reply",
    detail: "This request was interrupted. Click Retry to try again, or expand Technical Details below.",
    suggestSettings: base.suggestSettings,
  };
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|svg|avif)$/i;

export function inferImageMime(nameOrUri: string): string {
  const lower = nameOrUri.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".bmp")) return "image/bmp";
  if (lower.endsWith(".avif")) return "image/avif";
  return "image/jpeg";
}

export function isImageTreeEntry(entry: MountTreeEntry): boolean {
  if (entry.kind !== "file") return false;
  if (entry.mediaKind === "image") return true;
  if (entry.mimeType?.startsWith("image/")) return true;
  return IMAGE_EXT_RE.test(entry.name);
}

export function opTag(op: Record<string, unknown>, locale: LocaleId = "zh-CN"): { label: string; tone: "add" | "mod" | "del" } {
  const kind = String(op.op ?? "");
  if (kind.startsWith("delete") || kind === "archive_node") return { label: pickLocale(locale, "删除", "Del"), tone: "del" };
  if (kind.startsWith("add") || kind === "instantiate_prefab" || kind === "add_custom_node" || kind === "restore_node") {
    return { label: pickLocale(locale, "新增", "Add"), tone: "add" };
  }
  return { label: pickLocale(locale, "修改", "Edit"), tone: "mod" };
}

export function summarizeOp(op: Record<string, unknown>, locale: LocaleId = "zh-CN"): string {
  const kind = String(op.op ?? "unknown");
  const uid = String(op.uid ?? "");
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  if (kind === "instantiate_prefab") {
    const ov = (op.overrides ?? {}) as Record<string, unknown>;
    const label = typeof ov.label === "string" && ov.label.trim() ? ov.label.trim() : String(op.prefabId ?? L("预制件", "Prefab"));
    return L(`新建节点 · ${label}${uid ? ` (${uid})` : ""}`, `Add node · ${label}${uid ? ` (${uid})` : ""}`);
  }
  if (kind === "add_custom_node") {
    const cfg = (op.config ?? {}) as Record<string, unknown>;
    const label = typeof cfg.label === "string" && cfg.label.trim() ? cfg.label.trim() : uid || String(op.primitive ?? "");
    return L(`新建自定义节点 · ${label}`, `Add custom node · ${label}`);
  }
  if (kind === "patch_node_overrides") {
    const patch = (op.patch ?? {}) as Record<string, unknown>;
    const keys = Object.keys(patch);
    return L(
      `调整节点配置 · ${uid}${keys.length > 0 ? `（${keys.slice(0, 4).join("、")}${keys.length > 4 ? " 等" : ""}）` : ""}`,
      `Update node · ${uid}${keys.length > 0 ? ` (${keys.slice(0, 4).join(", ")}${keys.length > 4 ? ", …" : ""})` : ""}`,
    );
  }
  if (kind === "add_edge") {
    const edge = (op.edge ?? {}) as Record<string, unknown>;
    const fp = typeof edge.fromPort === "string" && edge.fromPort.trim() ? `.${edge.fromPort.trim()}` : "";
    const tp = typeof edge.toPort === "string" && edge.toPort.trim() ? `.${edge.toPort.trim()}` : "";
    return L(`新增连线 · ${String(edge.from ?? "?")}${fp} → ${String(edge.to ?? "?")}${tp}`, `Add edge · ${String(edge.from ?? "?")}${fp} → ${String(edge.to ?? "?")}${tp}`);
  }
  if (kind === "update_edge") return L(`修改连线 · ${String(op.id ?? "")}`, `Update edge · ${String(op.id ?? "")}`);
  if (kind === "delete_edge") return L(`删除连线 · ${String(op.id ?? "")}`, `Delete edge · ${String(op.id ?? "")}`);
  if (kind === "set_node_exec_mode") return L(`切换运行状态 · ${uid} → ${String(op.execMode ?? "active")}`, `Set exec mode · ${uid} → ${String(op.execMode ?? "active")}`);
  if (kind === "archive_node") return L(`归档节点 · ${uid}`, `Archive node · ${uid}`);
  if (kind === "restore_node") return L(`恢复节点 · ${uid}`, `Restore node · ${uid}`);
  if (kind === "purge_node_hard") return L(`永久删除节点 · ${uid}`, `Permanently delete node · ${uid}`);
  if (kind === "rebind_node_prefab") return L(`切换预制件 · ${uid} → ${String(op.prefabId ?? "解绑为自定义")}`, `Rebind prefab · ${uid} → ${String(op.prefabId ?? "Unpack custom")}`);
  if (kind === "group_to_subgraph") return L(`封装为子流程 · ${String(op.newGraphId ?? "")}`, `Group to subflow · ${String(op.newGraphId ?? "")}`);
  if (kind === "upsert_blackboard_slot") {
    const slot = (op.slot ?? {}) as Record<string, unknown>;
    return L(`写入共享黑板 · ${String(slot.title ?? slot.key ?? "")}`, `Upsert shared var · ${String(slot.title ?? slot.key ?? "")}`);
  }
  if (kind === "delete_blackboard_slot") return L(`删除共享黑板 · ${String(op.key ?? "")}`, `Delete shared var · ${String(op.key ?? "")}`);
  if (kind === "update_graph_meta") return L("修改产线信息", "Update pipeline metadata");
  return kind;
}

export type AssistantContextTarget =
  | {
      kind: "message";
      x: number;
      y: number;
      role: "user" | "assistant";
      messageId: string;
      markdown: string;
      plainText: string;
      selectedText?: string;
    }
  | {
      kind: "proposal";
      x: number;
      y: number;
      proposal: CopilotProposal;
      messageId: string;
      isPreviewing: boolean;
      canApply: boolean;
    }
  | {
      kind: "composer";
      x: number;
      y: number;
      hasSelection: boolean;
      selectionStart: number;
      selectionEnd: number;
      hasInput: boolean;
      hasPastedDocs: boolean;
    }
  | {
      kind: "drawer";
      x: number;
      y: number;
    };

export function extractMessageMarkdown(message: AssistantMessage): string {
  if (message.parts && message.parts.length > 0) {
    const textParts = message.parts
      .filter((part): part is { type: "text"; text: string } => part.type === "text" && part.text.trim().length > 0)
      .map((part) => part.text);
    if (textParts.length > 0) return textParts.join("\n\n");
  }
  return message.content ?? "";
}

export function markdownToPlainText(md: string): string {
  return md
    .replace(/```[^\n]*\n([\s\S]*?)```/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function formatQuoteBlock(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const clipped = trimmed.length > 600 ? `${trimmed.slice(0, 600)}…` : trimmed;
  return clipped
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
}

export function formatProposalSummaryText(proposal: CopilotProposal, locale: LocaleId = "zh-CN"): string {
  const lines = [proposal.summary || pickLocale(locale, "变更提案", "Change Proposal")];
  for (const op of proposal.ops ?? []) {
    lines.push(`- [${opTag(op, locale).label}] ${summarizeOp(op, locale)}`);
  }
  return lines.join("\n");
}

export function formatConversationTranscript(messages: readonly AssistantMessage[], locale: LocaleId = "zh-CN"): string {
  return messages
    .map((msg) => {
      const who = msg.role === "user" ? pickLocale(locale, "用户", "User") : pickLocale(locale, "AI 助手", "AI Assistant");
      const body = extractMessageMarkdown(msg).trim();
      const proposalPart = msg.proposal ? `\n\n${formatProposalSummaryText(msg.proposal, locale)}` : "";
      return `### ${who}\n${body}${proposalPart}`;
    })
    .join("\n\n---\n\n");
}

export function proposalPreviewKey(proposal: CopilotProposal, fallbackId?: string): string {
  return proposal.id || fallbackId || proposal.summary;
}
