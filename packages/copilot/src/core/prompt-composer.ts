/**
 * @calcite/copilot/core —— 渐进披露系统提示组装、工具结果摘要、用量提取与 OpenUI 部件物化。
 *
 * 从 assistant-service.ts 拆分而来（U06 · AG-06）。
 */
import { redactSecrets, summarizeSelectionForHistory, type Governance as G } from "@calcite/contract";
import { evaluateOpenUi, extractOpenUiSegments, summarizeUiArtifact } from "@calcite/openui";
import type { AssistantMessage, AssistantPart, AssistantRollingSummary } from "../assistant-store.ts";
import { GRAPH_OP_SPEC_BRIEF } from "../context.ts";
import type { AssistantGovernanceActiveRoot } from "../governance-tools.ts";
import type { CopilotHistoryMessage } from "../service.ts";
import type { AssistantPermissionTier } from "../tools.ts";
import type {
  AppliedOutcome,
  AssistantAttachmentRef,
  AssistantContextRef,
  AssistantTurnUsage,
  IdeEditorContext,
} from "./assistant-types.ts";
import { describePermissionTier } from "./permission-tiers.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

export function summarizeArgs(args: unknown): string | undefined {
  if (args === undefined) return undefined;
  const text = typeof args === "string" ? args : safeStringify(args);
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

export function renderGovernanceBindingPrompt(
  phase: "intake" | "dispatch" = "dispatch",
  activeRoots?: readonly AssistantGovernanceActiveRoot[],
): string {
  if (phase === "intake") {
    return [
      "当前是用户对话。你可以直接答复，也可以组织协作。已有任务的进度或补充要求可用 governance_view 核对，避免重复开单。",
      ...(activeRoots && activeRoots.length > 0
        ? [
            `当前存在活跃根任务：${activeRoots
              .map(
                (root) =>
                  `${root.orderId}（${root.status}，rev ${root.revision}，目标：${root.objective.slice(0, 120)}）`,
              )
              .join("；")}。` +
              "若用户是在补充或变更需求，优先调用 governance_revise_root 将新需求追加到现有根任务；" +
              "如确需替换旧任务，用 governance_start 的 supersedeRoot 或 governance_stop_root 显式停止/取代旧根任务；禁止静默并行开第二个根任务。",
          ]
        : []),
      "需要并行分工、独立复核或后台持续交付时，用 governance_start 提交目标和验收标准。只读分析也可以委派，保留用户的读写边界。自己复读不能作为独立复核。",
      "本轮不能直接改图或启动节点。开单成功后告知用户已受理，宿主会自动调度后续工作，无需等待用户再次发言。",
    ].join("\n");
  }
  return [
    "当前是已领取的治理回合。身份和版本由宿主提供，改图用 governance_organize，不能直接写图或执行节点。",
    "没有可推进事项时结束回合，不轮询。子报告或决定到达时宿主会唤醒你。",
  ].join("\n");
}

function summarizeHistoryForGovernanceTurn(history: AssistantMessage[]): string {
  if (history.length === 0) return "";
  const compactEntry = (m: AssistantMessage): string => {
    const cleaned = m.content
      .replace(/GOVERNANCE_TURN_STATE_BEGIN[\s\S]*?GOVERNANCE_TURN_STATE_END/g, "[历史状态块已省略]")
      .replace(/(?:手册：|范式[12]:)[^\n]*/g, "")
      .replace(/\s+/g, " ")
      .trim();
    const short = cleaned.length > 200 ? `${cleaned.slice(0, 200)}…` : cleaned;
    const selectionTag = m.selection ? ` ${summarizeSelectionForHistory(m.selection)}` : "";
    return `${m.role === "user" ? "用户" : "助手"}: ${short}${selectionTag}`;
  };
  const firstUser = history.find((m) => m.role === "user" && !m.content.includes("GOVERNANCE_TURN_STATE_BEGIN"));
  const tail = history.slice(-4);
  const picked = firstUser && !tail.includes(firstUser) ? [firstUser, ...tail] : tail;
  return picked.map(compactEntry).join("\n");
}

export const DEFAULT_MAX_RECENT_HISTORY_MESSAGES = 20;
export const DEFAULT_KEEP_RECENT_HISTORY_MESSAGES = 12;
const MAX_ROLLING_SUMMARY_CHARS = 2_200;
const MAX_HISTORY_ASSISTANT_CHARS = 2_400;

/** 为历史助手消息生成紧凑单行工具/提案留痕面包屑（保真又不浪费 Token）。 */
export function formatAssistantHistoryBreadcrumb(msg: AssistantMessage): string {
  const segments: string[] = [];
  if (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
    const names = msg.toolCalls
      .slice(0, 6)
      .map((tc) => `${tc.tool}${tc.isError ? "(err)" : ""}`);
    const extra = msg.toolCalls.length > 6 ? `+${msg.toolCalls.length - 6}` : "";
    segments.push(`工具: ${names.join(", ")}${extra}`);
  }
  if (msg.proposal?.id) {
    const appliedTag = msg.proposalApplied
      ? msg.proposalApplied.minor
        ? "已草稿应用"
        : `已应用 v${msg.proposalApplied.version}`
      : "待应用";
    const summary = (msg.proposal.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
    segments.push(`提案 ${msg.proposal.id}(${appliedTag}, ${msg.proposal.ops.length} ops): ${summary}`);
  }
  if (msg.error) {
    segments.push(`错误: ${msg.error.replace(/\s+/g, " ").trim().slice(0, 80)}`);
  }
  if (segments.length === 0) return "";
  const joined = `[${segments.join(" | ")}]`;
  return joined.length > 320 ? `${joined.slice(0, 319)}…]` : joined;
}

/** 确定性零 LLM 滚动摘要：按增量批次折叠超窗历史，保留初始目标、已落地提案与关键请求。 */
export function buildDeterministicRollingSummary(
  messages: readonly AssistantMessage[],
  previous?: AssistantRollingSummary,
  now: () => number = () => Date.now(),
  keepRecentMessages = DEFAULT_KEEP_RECENT_HISTORY_MESSAGES,
): AssistantRollingSummary {
  const safeKeep = Math.max(2, Math.floor(keepRecentMessages));
  const targetCount = Math.max(previous?.compactedCount ?? 0, Math.max(0, messages.length - safeKeep));
  const startIdx = Math.min(previous?.compactedCount ?? 0, targetCount);
  const newSlice = messages.slice(startIdx, targetCount);

  const lines: string[] = [];
  if (previous?.text && previous.text.trim()) {
    lines.push(...previous.text.split("\n").map((l) => l.trim()).filter(Boolean));
  } else {
    const firstUser = messages.find((m) => m.role === "user" && !m.content.includes("GOVERNANCE_TURN_STATE_BEGIN"));
    if (firstUser) {
      const clean = firstUser.content.replace(/\s+/g, " ").trim().slice(0, 180);
      lines.push(`- 初始目标: ${clean}`);
    }
  }

  for (const m of newSlice) {
    if (m.content.includes("GOVERNANCE_TURN_STATE_BEGIN")) continue;
    const clean = m.content.replace(/\s+/g, " ").trim();
    if (m.role === "user") {
      const selTag = m.selection ? ` ${summarizeSelectionForHistory(m.selection)}` : "";
      if (clean || selTag) {
        const snippet = clean.length > 130 ? `${clean.slice(0, 130)}…` : clean;
        const entry = `- 用户: ${snippet}${selTag}`.trim();
        if (!lines.includes(entry)) lines.push(entry);
      }
    } else {
      const crumb = formatAssistantHistoryBreadcrumb(m);
      if (m.proposal?.id || m.proposalApplied || m.error) {
        lines.push(`- 助手里程碑: ${crumb}`);
      } else if (clean) {
        const snippet = clean.length > 110 ? `${clean.slice(0, 110)}…` : clean;
        lines.push(`- 助手结论: ${snippet}${crumb ? ` ${crumb}` : ""}`);
      }
    }
  }

  // 有界裁剪：始终保留第 1 条初始目标与最新里程碑，避免无界膨胀
  while (lines.join("\n").length > MAX_ROLLING_SUMMARY_CHARS && lines.length > 3) {
    lines.splice(1, 1);
  }
  const text = lines.join("\n").slice(0, MAX_ROLLING_SUMMARY_CHARS);
  return {
    compactedCount: targetCount,
    text,
    updatedAt: now(),
  };
}

/**
 * 将持久化会话历史转换为严格交替的结构化多轮消息（写入 Pi SessionManager，而非拼进 systemPrompt）。
 * 含滚动摘要承接对与工具/提案面包屑，严禁将历史 selection excerpt 原文注入对话前缀。
 */
export function buildStructuredHistoryMessages(input: {
  messages: readonly AssistantMessage[];
  rollingSummary?: AssistantRollingSummary;
  keepRecentMessages?: number;
}): CopilotHistoryMessage[] {
  const out: CopilotHistoryMessage[] = [];
  const summary = input.rollingSummary;
  if (summary && summary.text.trim().length > 0 && summary.compactedCount > 0) {
    out.push({
      role: "user",
      content: `[早期对话滚动摘要（已压缩前 ${summary.compactedCount} 条消息）]\n${summary.text}`,
      timestamp: summary.updatedAt,
    });
    out.push({
      role: "assistant",
      content: "已承接早期目标、已落地版本与历史决策，继续当前协作。",
      timestamp: summary.updatedAt,
    });
  }

  const startIdx =
    summary && summary.compactedCount > 0
      ? Math.min(summary.compactedCount, input.messages.length)
      : Math.max(0, input.messages.length - Math.max(2, input.keepRecentMessages ?? DEFAULT_MAX_RECENT_HISTORY_MESSAGES));
  const tail = input.messages.slice(startIdx);

  const pushMerged = (role: "user" | "assistant", content: string, timestamp: number): void => {
    const trimmed = content.trim();
    if (!trimmed) return;
    const prev = out[out.length - 1];
    if (prev && prev.role === role) {
      prev.content = `${prev.content}\n\n${trimmed}`;
      prev.timestamp = timestamp;
    } else {
      out.push({ role, content: trimmed, timestamp });
    }
  };

  for (const m of tail) {
    if (m.role === "user") {
      const selTag = m.selection ? ` ${summarizeSelectionForHistory(m.selection)}` : "";
      const text = `${m.content.trim()}${selTag}`.trim();
      pushMerged("user", text, m.createdAt);
    } else {
      const raw = m.content.trim();
      const clipped =
        raw.length > MAX_HISTORY_ASSISTANT_CHARS
          ? `${raw.slice(0, MAX_HISTORY_ASSISTANT_CHARS)}…[已截断]`
          : raw;
      const crumb = formatAssistantHistoryBreadcrumb(m);
      const text = [clipped, crumb].filter(Boolean).join("\n");
      pushMerged("assistant", text, m.createdAt);
    }
  }

  // 保证最新历史末尾不是悬空的 user（即将追加的新一轮也是 user），防止严格交替校验报错
  if (out.length > 0 && out[out.length - 1]!.role === "user") {
    out.push({
      role: "assistant",
      content: "（上一轮未产生文本回复，已继续。）",
      timestamp: out[out.length - 1]!.timestamp,
    });
  }
  return out;
}

const MAX_IDE_SELECTION_CHARS = 3_000;
const MAX_IDE_DIAGNOSTICS = 10;
const MAX_IDE_DIAG_MSG_CHARS = 300;

function formatIdeEditorContextBlock(raw: IdeEditorContext | undefined): string {
  if (!raw || typeof raw !== "object") return "";
  const filePath = typeof raw.filePath === "string" ? raw.filePath.trim() : "";
  const languageId = typeof raw.languageId === "string" ? raw.languageId.trim() : "";
  const startLine =
    typeof raw.startLine === "number" && Number.isFinite(raw.startLine) && raw.startLine >= 1
      ? Math.floor(raw.startLine)
      : undefined;
  const endLine =
    typeof raw.endLine === "number" && Number.isFinite(raw.endLine) && raw.endLine >= 1
      ? Math.floor(raw.endLine)
      : undefined;
  const rawSel = typeof raw.selectionText === "string" ? raw.selectionText : "";
  const safeSel = rawSel.trim().length > 0 ? redactSecrets(rawSel) : "";
  const clippedSel =
    safeSel.length > MAX_IDE_SELECTION_CHARS
      ? `${safeSel.slice(0, MAX_IDE_SELECTION_CHARS)}…[已截断，原长 ${safeSel.length} 字符]`
      : safeSel;
  const rawDiags = Array.isArray(raw.diagnostics) ? raw.diagnostics : [];
  const diags = rawDiags
    .filter((d): d is NonNullable<IdeEditorContext["diagnostics"]>[number] =>
      Boolean(d && typeof d === "object" && typeof d.message === "string" && d.message.trim().length > 0),
    )
    .slice(0, MAX_IDE_DIAGNOSTICS)
    .map((d) => {
      const sev = typeof d.severity === "string" && d.severity.trim() ? d.severity.trim() : "error";
      const lineStr =
        typeof d.line === "number" && Number.isFinite(d.line) && d.line >= 1 ? `L${Math.floor(d.line)}` : "";
      const msg = redactSecrets(d.message.replace(/\s+/g, " ").trim()).slice(0, MAX_IDE_DIAG_MSG_CHARS);
      return `  - [${sev}${lineStr ? ` ${lineStr}` : ""}] ${msg}`;
    });

  if (!filePath && !clippedSel && diags.length === 0) return "";
  const lines: string[] = [];
  const headerParts = [
    filePath || "(未命名编辑器)",
    languageId ? `lang=${languageId}` : "",
    startLine !== undefined ? (endLine !== undefined && endLine !== startLine ? `L${startLine}-L${endLine}` : `L${startLine}`) : "",
  ].filter(Boolean);
  lines.push(`IDE 活动编辑器上下文：${headerParts.join(" · ")}`);
  if (clippedSel) {
    lines.push(`选区代码：\n\`\`\`${languageId}\n${clippedSel}\n\`\`\``);
  }
  if (diags.length > 0) {
    const omitted = rawDiags.length > diags.length ? `（另省略 ${rawDiags.length - diags.length} 条）` : "";
    lines.push(`当前文件诊断（${diags.length} 条${omitted}）：\n${diags.join("\n")}`);
  }
  return lines.join("\n");
}

/**
 * AI-3 动态回合上下文信封：将每回合易变状态（L1 画布摘要、选中节点/运行引用、IDE 活动编辑器上下文、工作区产线列表等）
 * 封装到最新一轮 user 消息前，彻底隔离静态 systemPrompt，保住 DeepSeek KV 前缀缓存。
 */
export function renderAssistantTurnEnvelope(input: {
  graphDigest?: string;
  contextRefs?: AssistantContextRef[];
  ideEditorContext?: IdeEditorContext;
  activeGoalContext?: string;
  workspaceGraphs?: Array<{ graphId: string; name: string }>;
  environmentExcerpt?: string;
  attachments?: AssistantAttachmentRef[];
  userContent: string;
}): string {
  const blocks: string[] = [];
  if (input.graphDigest?.trim()) blocks.push(input.graphDigest.trim());
  const ideBlock = formatIdeEditorContextBlock(input.ideEditorContext);
  if (ideBlock) blocks.push(ideBlock);
  if (input.activeGoalContext?.trim()) blocks.push(input.activeGoalContext.trim());
  if (Array.isArray(input.workspaceGraphs) && input.workspaceGraphs.length > 0) {
    blocks.push(
      `工作区全部产线（${input.workspaceGraphs.length}）：${input.workspaceGraphs
        .map((g) => `${g.graphId}(${g.name})`)
        .join(", ")}`,
    );
  }
  if (input.environmentExcerpt?.trim()) {
    blocks.push(`项目环境摘要（environment.md）：\n${input.environmentExcerpt.trim()}`);
  }
  if (Array.isArray(input.contextRefs) && input.contextRefs.length > 0) {
    blocks.push(`上下文引用：${JSON.stringify(input.contextRefs)}`);
  }
  if (Array.isArray(input.attachments) && input.attachments.length > 0) {
    blocks.push(
      `本轮附带多模态附件（${input.attachments.length} 项，可用 inspect_media_asset 检查）：${input.attachments
        .map((a) => `${a.name ?? a.uri} [${a.uri}${a.mimeType ? ` · ${a.mimeType}` : ""}]`)
        .join("；")}`,
    );
  }
  if (blocks.length === 0) return input.userContent;
  return `<turn_context>\n${blocks.join("\n\n")}\n</turn_context>\n\n${input.userContent}`;
}

export function renderAssistantSystemPrompt(input: {
  graphId: string;
  history: AssistantMessage[];
  contextRefs?: AssistantContextRef[];
  permissionTier?: AssistantPermissionTier;
  attachments?: AssistantAttachmentRef[];
  governance?: string;
  toolNames?: string[];
  governanceBound?: boolean;
  /** 自主治理后台回合（dispatch）：剥离聊天 OpenUI 指南与历史状态块，压缩静态上下文。 */
  governanceTurn?: boolean;
  readOnlySelectionDiscussion?: boolean;
  /** Phase 2：零往返 L1 当前画布紧凑摘要（直接单测调用兼容；AssistantService 会将其下沉至 turn envelope 保 KV 缓存）。 */
  graphDigest?: string;
  /** AI-3：历史标注脱敏索引标签（仅当线程曾包含 selection 标注时传入，绝不含 excerpt 原文）。 */
  selectionHistoryTags?: string[];
  /** AI-3：仅渲染静态工作区路径与挂载（将易变 graphs/environmentExcerpt 下沉至 turn envelope）。 */
  staticWorkspaceOnly?: boolean;
  memoryDigest?: string;
  secretVaultSummary?: string;
  workspaceSnapshot?: {
    workspaceDir: string;
    graphs: Array<{ graphId: string; name: string }>;
    mounts: Array<{ alias: string; label: string; kind: string; access: string }>;
    environmentExcerpt?: string;
  };
}): string {
  const permissionTier: AssistantPermissionTier = input.permissionTier ?? "copilot";
  const hasTool = (name: string) => input.toolNames?.includes(name) ?? false;
  const discovery = [
    hasTool("inspect_graph") && "`inspect_graph` 一次读取全图拓扑、解析端口、配置摘要、黑板与编译诊断",
    hasTool("get_scenario_recipe") && "`get_scenario_recipe` 查 3 大目标场景建图配方（LangGraph / 图文视频 / 监督扩散）",
    hasTool("build_graph_patch") && "`build_graph_patch` 用简写 nodes + connect 一步编译、校验、自动排版并提交提案",
    hasTool("run_and_diagnose") && "`run_and_diagnose` 一步发起有界试跑、等待终态/闸门并直接返回聚合诊断（自主模式可在最多 2 轮内建图→应用→试跑→自修复）",
    hasTool("inspect_run_bundle") && "`inspect_run_bundle` 一次聚合查看运行状态、失败节点、产物摘要、报错留痕与指标建议",
    hasTool("activate_tool_group") &&
      "`activate_tool_group` 按需激活 7 组专家工具包（vault_kb / memory_secrets / automation_apps_cli / vcs_chambers / subagent_team / deep_debug / wait_hooks）",
    hasTool("list_prefabs") &&
      "`list_prefabs({ prefabId })` 或 `list_prefabs({ prefabIds })` 批量查看 18 类一等节点（含 work_terminal/work_browser/flow_loop、LangGraph 单步大脑 builtin:agent-llm-step / 工具节点 builtin:tool-node / 状态归并 builtin:state-reducer、外部编码 Agent 插件 builtin:agent-codex（支持监督扩散 `pool:codex`）/ 0-LLM MCP 工具节点 builtin:mcp-tool-node、视频合成 builtin:media-video-compose / 配音 builtin:media-audio、chamber Map-Reduce、trigger/collection 及 wiring 如 builtin:wiring-relay-in）与 Node v2 参数槽位的端口和配置",
    hasTool("list_tools_and_mcp") && "`list_tools_and_mcp` 查工具目录（含内置/MCP/CLI 套件）",
    hasTool("web_search") &&
      "`web_search` 通过已启用的内置 Web Search API（默认 Tavily，可在扩展与 MCP 自由配置）实时联网搜索资料",
    hasTool("manage_cli_tool_kit") &&
      "`manage_cli_tool_kit` 探测/注册/测试应用 CLI 工具套件（支持 CLI-Anything 风格封装入库）",
    hasTool("manage_triggers") && "`manage_triggers` 查看/创建/调试定时、文件监听与 Webhook 触发器",
    hasTool("inspect_environment") && "`inspect_environment` 检测本机能力与运行环境状态",
    hasTool("inspect_terminals") && "`inspect_terminals` 只读查看工作台终端网格会话与输出",
    hasTool("vault_search") && "`vault_search` 查知识仓库",
    hasTool("kb_search") && "`kb_search` 查操机技能书",
    hasTool("assistant_memory_search") && "`assistant_memory_search` / `assistant_memory_save` 查/写助手全局记忆库",
    hasTool("secret_vault_list") && "`secret_vault_list` / `secret_vault_store` / `secret_vault_tag` 管全局加密密钥库（仅脱敏元数据）",
    hasTool("collab_table_list") && "`collab_table_list` 查项目协同数据表",
    hasTool("app_specialist_list") && "`app_specialist_list` 查桌面应用专员与派单",
    hasTool("update_goal_checklist") &&
      "`update_goal_checklist` 维护「Goal（大方向）→ Plan 表（含 planDoc 计划书/需求解析 + 多组 Plan）→ Step（原子步骤）」三级分解，连接实际工具动作与大目标",
    (hasTool("register_wait_hook") || hasTool("wait_for_hooks")) &&
      "`register_wait_hook` / `wait_for_hooks` / `list_wait_hooks` / `cancel_wait_hook`（wait_hooks 工具组）：多头并发监听 6 类本地事件（file_change / run_status / subagent_done / terminal_output / trigger_fired / http_health）并进入零 Token 定时等待，任一 Hook 条件激发即立刻主动结束等待并唤醒继续推进",
    hasTool("governance_view") && "`governance_view` 查任务/留言板或用 capabilitiesQuery 查能力",
    hasTool("governance_board_post") && "`governance_board_post` 向团队留言板发帖与 @点名唤醒",
    hasTool("governance_steer") && "`governance_steer` 向运行中指挥官发送中途纠偏",
  ].filter(Boolean);
  const tierSummary = describePermissionTier(permissionTier, input.readOnlySelectionDiscussion);
  const attachmentsSection =
    Array.isArray(input.attachments) && input.attachments.length > 0
      ? `本轮附带多模态附件（${input.attachments.length} 项，可用 inspect_media_asset 检查）：${input.attachments
          .map((a) => `${a.name ?? a.uri} [${a.uri}${a.mimeType ? ` · ${a.mimeType}` : ""}]`)
          .join("；")}`
      : "";
  const historyText = input.governanceTurn
    ? summarizeHistoryForGovernanceTurn(input.history)
    : input.history
        .slice(-10)
        .map((m) => {
          // §7.3：带标注的历史消息绝不把历史 excerpt 原文升格进 systemPrompt，仅投影脱敏元数据标签。
          const selectionTag = m.selection ? ` ${summarizeSelectionForHistory(m.selection)}` : "";
          return `${m.role === "user" ? "用户" : "助手"}: ${m.content}${selectionTag}`;
        })
        .join("\n");
  const ws = input.workspaceSnapshot;
  const wsSection = ws
    ? input.governanceTurn
      ? `工作区：${ws.workspaceDir}（产线 ${input.graphId}）`
      : [
          `工作区路径：${ws.workspaceDir}`,
          !input.staticWorkspaceOnly
            ? `工作区全部产线（${ws.graphs.length}）：${ws.graphs.map((g) => `${g.graphId}(${g.name})`).join(", ") || "无"}`
            : "",
          `已挂载目录：@workspace(主工作区)${ws.mounts.length > 0 ? ", " + ws.mounts.map((m) => `@${m.alias}(${m.label}/${m.access})`).join(", ") : ""}`,
          !input.staticWorkspaceOnly && ws.environmentExcerpt
            ? `项目环境摘要（environment.md）：\n${ws.environmentExcerpt}`
            : "",
        ]
          .filter(Boolean)
          .join("\n")
    : "";
  const selectionIndexSection =
    Array.isArray(input.selectionHistoryTags) && input.selectionHistoryTags.length > 0
      ? `历史标注索引：${input.selectionHistoryTags.join("；")}`
      : "";
  if (input.governanceTurn) {
    return [
      "你是 Calcite 自主治理根助手，负责协调分工与综合交付。",
      input.governance ? `治理契约：\n${input.governance}` : "",
      wsSection,
      historyText ? `近期摘要：\n${historyText}` : "",
      "当前任务见本轮消息状态块；按需使用治理工具与只读/知识架工具，不具备直接写盘/bash 权限。",
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  return [
    input.governanceBound
      ? "你是 Calcite 助手，负责理解用户目标、协调分工和综合交付。"
      : "你是 Calcite 全工作区感知 AI 助手（多轮持久化副驾驶）。你可以查阅工作区与已挂载目录，排查运行、对比指标、整理画布与产线，并在需要时通过受控工具提交图变更。",
    `当前打开产线：${input.graphId}`,
    input.graphDigest ? input.graphDigest : "",
    input.governance ? `节点治理契约（系统注入，必须遵守）：\n${input.governance}` : "",
    `当前权限层级：${tierSummary}`,
    attachmentsSection,
    wsSection,
    input.memoryDigest ? input.memoryDigest : "",
    input.secretVaultSummary ? input.secretVaultSummary : "",
    "项目文件布局：图定义在 `.calcite/graphs/<graphId>/graph.json`（优先用 `inspect_graph` 读取解析态，勿反复 read_workspace_file + 逐节点 inspect_node）；运行留档在 `.calcite/runs`、产物在 `.calcite/artifacts`；项目级 `environment.md` 位于 `.calcite/environment.md`。",
    input.contextRefs && input.contextRefs.length > 0
      ? `上下文引用：${JSON.stringify(input.contextRefs)}`
      : "",
    historyText ? `近期对话：\n${historyText}` : "",
    selectionIndexSection,
    input.governanceBound
      ? "当前任务以本轮消息为准。常用工具按需使用，分工和查阅范围由你决定。"
      : [
          "当前任务以本轮用户消息、选区上下文与近期对话为准。常用工具：inspect_graph、list_prefabs、get_scenario_recipe、build_graph_patch、validate_ops、apply_proposal、arrange_layout、run_and_diagnose、inspect_run_bundle、read_workspace_file、search_workspace_files；其余工具定义见本回合请求。",
          hasTool("build_graph_patch") || hasTool("submit_proposal") ? GRAPH_OP_SPEC_BRIEF : "",
          hasTool("run_and_diagnose")
            ? "自主闭环指引：在自主/全自主模式下交付新流程时，可按 `build_graph_patch -> apply_proposal -> run_and_diagnose` 端到端验证并最多自修复 2 轮，确认跑通后再汇报结果。"
            : "",
        ]
          .filter(Boolean)
          .join("\n"),
    discovery.length ? `可展开入口：${discovery.join("；")}。` : "",
    "与用户沟通风格：优先使用节点可读名称与自然中文表达（如「XX 节点的第 N 轮产物」），避免把原始内部字段名或机器 ID 直接堆砌给用户。",
    "结构化卡片（可选）：仅当用户需要对比表格/指标卡/可视化清单时，可输出闭合的 ```openui 代码块（使用 Stack/Card/Metric/DataTable/Badge/Markdown 声明式语法，根赋值 `root = ...`）；普通问答直接输出 Markdown。",
    "Goal → Plan → Step 三级分解与 wait/hook 协作纪律：(1) `/plan` 产出正式计划书（`planDoc`）+ 下属多组 Step；`/goal` 创建 Goal 并激发防停滞持续循环，由你自行编写需求解析说明（`planDoc`）与多组 Plan 表（每组细分多条 Step）持续落实——Plan 间无需停等用户插手，每步实际动作与验证都锚定到对应 Step 并同步 `update_goal_checklist`；(2) 在 `/goal` 或异步多步任务中若需等待产线运行、子智能体、文件生成、终端构建、既有触发器或本机端口就绪，优先调用 `wait_hooks` 工具组（`register_wait_hook` 多头挂载条件 + `wait_for_hooks` 定时兜底/Hook 激发提前唤醒），避免半途停滞或空转轮询；(3) 面对宽泛高歧义需求先对齐交付形态，绝不错套无关模板；用户追问、质疑或报错是对当前目标的纠偏，应在原 Goal 树上修正方向/重开步骤，普通单轮闲聊无需建目标。",
    "安全红线：不具备任意文件写盘（write/edit）、shell 执行（bash）或任意 MCP 直接调用权限；一切写操作必须通过受控领域工具并服从当前权限层级约束。",
    input.governanceBound
      ? ""
      : "仅当用户明确要求改图时才调用 build_graph_patch / submit_proposal 或写类工具；纯问答/诊断轮次正常结束即可。",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function unwrapToolResult(result: unknown): { text: string; payload: unknown } {
  if (isRecord(result) && Array.isArray(result.content)) {
    const firstText = (result.content as unknown[]).find(
      (c): c is { type: "text"; text: string } =>
        isRecord(c) && c.type === "text" && typeof c.text === "string",
    );
    const text = firstText?.text ?? "";
    if (text.length === 0) return { text, payload: undefined };
    try {
      return { text, payload: JSON.parse(text) as unknown };
    } catch {
      return { text, payload: undefined };
    }
  }
  const text = typeof result === "string" ? result : safeStringify(result);
  try {
    return { text, payload: JSON.parse(text) as unknown };
  } catch {
    return { text, payload: undefined };
  }
}

export function summarizeToolResult(tool: string, result: unknown, isError = false): string {
  const { text, payload } = unwrapToolResult(result);
  if (isError || text.startsWith("ERROR:")) {
    const reason = oneLine(text.replace(/^ERROR:\s*/, ""));
    return `错误：${reason.length > 90 ? `${reason.slice(0, 90)}…` : reason}`;
  }
  const obj = isRecord(payload) ? payload : undefined;
  const arr = Array.isArray(payload) ? payload : undefined;
  const count = Array.isArray(obj?.errors) ? (obj!.errors as unknown[]).length : 0;
  const warn = Array.isArray(obj?.warnings) ? (obj!.warnings as unknown[]).length : 0;
  const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
  switch (tool) {
    case "list_prefabs":
      if (arr) return `${arr.length} 个预制件`;
      if (Array.isArray(obj?.manuals)) return `批量预制件手册 · ${(obj!.manuals as unknown[]).length} 项`;
      if (typeof obj?.id === "string") {
        return [obj.id, typeof obj.name === "string" ? obj.name : undefined].filter(Boolean).join(" · ");
      }
      return "预制件目录";
    case "inspect_node": {
      if (!obj) return "节点配置";
      if (Array.isArray(obj.nodes)) return `批量节点配置 · ${(obj.nodes as unknown[]).length} 个节点`;
      const pathPrefix =
        Array.isArray(obj.chamberPath) && obj.chamberPath.length > 0
          ? `${(obj.chamberPath as unknown[]).map(String).join("/")}/`
          : "";
      const head = typeof obj.uid === "string" ? `${pathPrefix}${obj.uid}` : undefined;
      return [head, obj.prefabId].filter((v) => typeof v === "string").join(" · ") || "节点配置";
    }
    case "inspect_graph": {
      const nc = num(obj?.nodeCount);
      const ec = num(obj?.edgeCount);
      const diag = isRecord(obj?.diagnostics) ? obj!.diagnostics : undefined;
      const errCnt = Array.isArray(diag?.errors) ? (diag!.errors as unknown[]).length : 0;
      return `全图快照 · ${nc ?? "?"} 节点 / ${ec ?? "?"} 边${errCnt > 0 ? ` · ${errCnt} 错` : ""}`;
    }
    case "inspect_run_bundle": {
      if (obj?.hasRun === false) return "尚无运行记录";
      const rid = typeof obj?.runId === "string" ? obj.runId : "";
      const st = typeof obj?.status === "string" ? obj.status : "";
      const failed = Array.isArray(obj?.failedNodes) ? (obj!.failedNodes as unknown[]).length : 0;
      return `聚合诊断 ${rid}${st ? ` · ${st}` : ""}${failed > 0 ? ` · ${failed} 失败` : ""}`.trim();
    }
    case "activate_tool_group": {
      const groups = Array.isArray(obj?.activatedGroups) ? (obj!.activatedGroups as unknown[]).map(String) : [];
      const tools = Array.isArray(obj?.activatedTools) ? (obj!.activatedTools as unknown[]).length : 0;
      const unavailable = Array.isArray(obj?.unavailableGroups) ? (obj!.unavailableGroups as Array<{ group?: string }>) : [];
      if (groups.length > 0) {
        return `已激活工具组 ${groups.join(", ")}（+${tools} 个工具）`;
      }
      if (unavailable.length > 0) {
        return `工具组不可用：${unavailable.map((u) => u.group ?? "").filter(Boolean).join(", ")}`;
      }
      return "目标工具组已处于激活态";
    }
    case "update_goal_checklist": {
      const kindLabel = obj?.kind === "plan" ? "计划书" : "三级目标树";
      const planProg = typeof obj?.planProgress === "string" ? `Plan ${obj.planProgress}` : "";
      const stepProg = typeof obj?.progress === "string" ? `Step ${obj.progress}` : "";
      const st = typeof obj?.status === "string" ? obj.status : "";
      const stZh =
        st === "awaiting_approval"
          ? "待确认"
          : st === "completed"
            ? "已完成"
            : st === "waiting"
              ? "监听等待中"
              : st === "paused"
                ? "已暂停"
                : st === "running"
                  ? "推进中"
                  : st;
      return [kindLabel, planProg, stepProg, stZh].filter(Boolean).join(" · ") || "已更新 Goal → Plan → Step";
    }
    case "register_wait_hook": {
      const hk = isRecord(obj?.hook) ? obj!.hook : undefined;
      return hk ? `已挂监听钩子 ${String(hk.label ?? hk.target ?? hk.kind ?? "")}` : "已注册等待监听钩子";
    }
    case "wait_for_hooks": {
      const wokeBy = typeof obj?.wokeBy === "string" ? obj.wokeBy : "";
      const waitedMs = num(obj?.waitedMs);
      const sec = waitedMs !== undefined ? `${(waitedMs / 1000).toFixed(1)}s` : "";
      const trig = Array.isArray(obj?.triggeredHooks) ? (obj!.triggeredHooks as unknown[]).length : 0;
      const cause =
        wokeBy === "hook"
          ? `Hook 激发唤醒（命中 ${trig} 项）`
          : wokeBy === "manual_wake"
            ? "手动立即唤醒"
            : wokeBy === "aborted"
              ? "等待中止"
              : "定时等待到期";
      return [cause, sec].filter(Boolean).join(" · ");
    }
    case "list_wait_hooks": {
      const armed = num(obj?.armed);
      const total = num(obj?.total);
      return `等待钩子 · 待触发 ${armed ?? 0}/${total ?? 0}`;
    }
    case "cancel_wait_hook": {
      const cancelled = Array.isArray(obj?.cancelledIds) ? (obj!.cancelledIds as unknown[]).length : 0;
      return `已取消 ${cancelled} 个监听钩子`;
    }
    case "run_and_diagnose": {
      const rid = typeof obj?.runId === "string" ? obj.runId : "";
      const st = typeof obj?.status === "string" ? obj.status : "";
      const bundle = isRecord(obj?.bundle) ? obj!.bundle : undefined;
      const failed = Array.isArray(bundle?.failedNodes) ? (bundle!.failedNodes as unknown[]).length : 0;
      const suffix =
        obj?.timedOut === true
          ? " · 超时"
          : obj?.aborted === true
            ? " · 已中止"
            : obj?.waitingForGate === true
              ? " · 待人工闸门"
              : failed > 0
                ? ` · ${failed} 失败`
                : "";
      return `试跑诊断 ${rid}${st ? ` · ${st}` : ""}${suffix}`.trim();
    }
    case "get_scenario_recipe":
      return typeof obj?.id === "string" ? `场景配方 · ${obj.id}` : "场景配方目录";
    case "build_graph_patch": {
      if (obj?.ok === false) return `建图校验失败 · ${count} error / ${warn} warning`;
      const pid = typeof obj?.proposalId === "string" ? obj.proposalId : "";
      const opsCnt = num(obj?.opsCount);
      return pid
        ? `一步建图提案 ${pid}${opsCnt !== undefined ? ` · ${opsCnt} ops` : ""}`
        : `建图校验通过${opsCnt !== undefined ? ` · ${opsCnt} ops` : ""}`;
    }
    case "validate_ops":
      return `${obj?.ok === true ? "校验通过" : "校验失败"} · ${count} error / ${warn} warning`;
    case "submit_proposal":
      return typeof obj?.proposalId === "string" ? `提案 ${obj.proposalId}` : "提案已入队";
    case "list_runs":
      return arr ? `${arr.length} 次运行` : "运行列表";
    case "inspect_run_view":
      return obj
        ? [obj.runId, obj.state ?? obj.status].filter((v) => typeof v === "string").join(" · ") || "运行详情"
        : "运行详情";
    case "inspect_tool_traces":
      return arr ? `${arr.length} 条工具留痕` : "工具留痕";
    case "inspect_slot_entries":
      if (arr) return `${arr.length} 条槽位记录`;
      if (Array.isArray(obj?.outputs)) return `${(obj!.outputs as unknown[]).length} 个节点产出`;
      return "槽位记录";
    case "inspect_blackboard":
      if (typeof obj?.slotCount === "number") return `${obj.slotCount} 个槽`;
      return arr ? `${arr.length} 个槽` : obj ? `${Object.keys(obj).length} 个槽` : "黑板";
    case "list_configured_models": {
      if (arr) return `${arr.length} 个已配模型`;
      const models = Array.isArray(obj?.models) ? (obj!.models as unknown[]) : undefined;
      if (!models) return "模型列表";
      const hidden =
        typeof obj?.hiddenLegacyCount === "number" && obj.hiddenLegacyCount > 0
          ? `，已隐藏 ${obj.hiddenLegacyCount} 个较旧模型`
          : "";
      return `${models.length} 个可选模型${hidden}`;
    }
    case "list_workspace_graphs":
      if (!arr) return "产线目录";
      if (arr.length === 1 && isRecord(arr[0])) {
        const g = arr[0] as Record<string, unknown>;
        return `${g.graphId} · v${String(g.version ?? "?")} · ${String(g.nodeCount ?? "?")} 节点`;
      }
      return `${arr.length} 条产线`;
    case "list_mounts":
      return Array.isArray(obj?.mounts) ? `${obj!.mounts.length} 个挂载` : "挂载列表";
    case "browse_directory":
      return Array.isArray(obj?.entries) ? `${obj!.entries.length} 项` : "目录清单";
    case "read_workspace_file": {
      if (obj?.outOfRange === true) return `行号越界 · 共 ${String(obj.totalLines ?? "?")} 行`;
      const total = num(obj?.totalLines);
      const start = num(obj?.startLine);
      const end = num(obj?.endLine);
      return total !== undefined ? `第 ${start ?? "?"}-${end ?? "?"} / ${total} 行` : "文件内容";
    }
    case "search_workspace_files": {
      const hitCount =
        num(obj?.matchCount) ??
        (Array.isArray(obj?.matches) ? (obj!.matches as unknown[]).length : undefined) ??
        (arr ? arr.length : undefined);
      return hitCount !== undefined ? `${hitCount} 处命中` : "检索结果";
    }
    case "read_project_context":
      return obj?.exists === true ? `已读取 ${String(obj.file ?? "")}`.trim() : "文件不存在";
    case "start_run":
      return typeof obj?.runId === "string" ? `已启动 ${obj.runId}` : "已发起运行";
    case "stop_run":
      return "已中止运行";
    case "inspect_acceptance":
    case "compare_acceptance": {
      if (obj?.verdict === "no_criteria") return "无验收标准（未配置 acceptance）";
      if (obj?.verdict === "not_run") return "尚未运行（无验收记录）";
      if (obj?.verdict === "unverifiable") return "无法核验";
      const passed = Array.isArray(obj?.passed) ? (obj!.passed as unknown[]).length : undefined;
      const failed = Array.isArray(obj?.failed) ? (obj!.failed as unknown[]).length : undefined;
      const head = obj?.ok === true ? "验收通过" : "验收未通过";
      return `${head}${passed !== undefined ? ` · ${passed} 通过` : ""}${failed !== undefined ? ` / ${failed} 未通过` : ""}`;
    }
    case "apply_proposal":
      return typeof obj?.version === "number" ? `已落盘 v${obj.version}` : "已落盘";
    case "ask_clarification":
      return "已提交澄清卡";
    case "edit_chamber": {
      const pathText = Array.isArray(obj?.chamberPath) ? (obj!.chamberPath as unknown[]).map(String).join("/") : "";
      const nodes = num(obj?.innerNodeCount);
      return `已编辑子流程 ${pathText}${nodes !== undefined ? ` · ${nodes} 个内部节点` : ""}`.trim();
    }
    case "wrap_into_chamber": {
      const uid = typeof obj?.chamberUid === "string" ? obj.chamberUid : "";
      const cnt = num(obj?.wrappedCount);
      return `已封装子流程 ${uid}${cnt !== undefined ? ` · ${cnt} 个节点` : ""}`.trim();
    }
    case "arrange_layout": {
      const act = typeof obj?.action === "string" ? obj.action : "布局";
      const cnt = num(obj?.updatedNodeCount);
      return `已更新画布布局（${act}${cnt !== undefined ? ` · ${cnt} 节点` : ""}）`;
    }
    case "control_node_state": {
      const act = typeof obj?.action === "string" ? obj.action : "状态控制";
      const uid = typeof obj?.nodeUid === "string" ? obj.nodeUid : "";
      return `节点 ${uid} · ${act}`.trim();
    }
    case "start_chamber_test":
      return typeof obj?.runId === "string" ? `已启动子流程试跑 ${obj.runId}` : "已发起子流程试跑";
    case "inspect_media_asset": {
      if (obj?.exists === false) return "素材不存在";
      const kind = typeof obj?.kind === "string" ? obj.kind : "素材";
      const size = num(obj?.sizeBytes);
      const dims =
        num(obj?.width) !== undefined && num(obj?.height) !== undefined
          ? ` · ${obj!.width}×${obj!.height}`
          : "";
      return `${kind}${dims}${size !== undefined ? ` · ${size} B` : ""}`;
    }
    case "compare_runs": {
      const delta = num(obj?.costDeltaUsd);
      const changed = num(obj?.changedNodeCount);
      return `运行对比${changed !== undefined ? ` · ${changed} 节点变化` : ""}${delta !== undefined ? ` · 费用差 ${delta >= 0 ? "+" : ""}$${delta}` : ""}`;
    }
    case "inspect_run_metrics": {
      if (obj?.hasRun === false) return "尚无运行指标";
      const ms = num(obj?.totalDurationMs);
      const hints = Array.isArray(obj?.hints) ? (obj!.hints as unknown[]).length : 0;
      return `效率指标${ms !== undefined ? ` · ${ms}ms` : ""} · ${hints} 条建议`;
    }
    case "update_knowledge": {
      const target = obj?.target === "environment_md" ? "environment.md" : `知识节点 ${String(obj?.nodeUid ?? "")}`;
      return `已沉淀至 ${target}`.trim();
    }
    case "manage_workbench_assets": {
      const act = typeof obj?.action === "string" ? obj.action : "资产操作";
      if (act === "diff_versions") {
        const added = Array.isArray(obj?.addedNodes) ? (obj!.addedNodes as unknown[]).length : 0;
        const removed = Array.isArray(obj?.removedNodes) ? (obj!.removedNodes as unknown[]).length : 0;
        const mod = Array.isArray(obj?.modifiedNodes) ? (obj!.modifiedNodes as unknown[]).length : 0;
        return `版本对比 · +${added} -${removed} ~${mod} 节点`;
      }
      if (act === "list_versions") {
        const cnt = Array.isArray(obj?.versions) ? (obj!.versions as unknown[]).length : 0;
        return `版本列表 · ${cnt} 个版本`;
      }
      if (act === "list_branches") {
        const cnt = Array.isArray(obj?.branches) ? (obj!.branches as unknown[]).length : 0;
        return `分支列表 · ${cnt} 个分支`;
      }
      if (act === "fork_branch") {
        const bid = typeof obj?.branchId === "string" ? obj.branchId : "";
        return bid ? `已拉出分支 · ${bid}` : "已拉出分支";
      }
      if (act === "diff_branch") {
        return "分支对比完成";
      }
      if (act === "restore_version") {
        return typeof obj?.targetVersion === "number" ? `已恢复至 v${obj.targetVersion}` : "已恢复历史版本";
      }
      if (typeof obj?.version === "number") return `${act} · v${obj.version}`;
      if (typeof obj?.graphId === "string") return `${act} · ${obj.graphId}`;
      if (typeof obj?.id === "string") return `${act} · ${obj.id}`;
      return `资产操作 · ${act}`;
    }
    case "manage_triggers": {
      const act = typeof obj?.action === "string" ? obj.action : "触发器";
      if (act === "list") {
        const items = Array.isArray(obj?.items) ? (obj!.items as unknown[]).length : undefined;
        return items !== undefined ? `触发器列表 · ${items} 项` : "触发器列表";
      }
      if (act === "history") {
        const cnt = Array.isArray(obj?.records) ? (obj!.records as unknown[]).length : 0;
        return `触发历史 · ${cnt} 条`;
      }
      if (act === "preview_cron") {
        const cnt = Array.isArray(obj?.nextFires) ? (obj!.nextFires as unknown[]).length : undefined;
        return cnt !== undefined ? `Cron 预览 · 下 ${cnt} 次` : "Cron 预览";
      }
      return `自动化触发器 · ${act}`;
    }
    case "inspect_environment": {
      const scope = typeof obj?.scope === "string" ? obj.scope : "all";
      return `环境与能力检测（${scope}）`;
    }
    case "inspect_terminals": {
      const act = typeof obj?.action === "string" ? obj.action : "list";
      if (act === "list") {
        const cnt = Array.isArray(obj?.sessions) ? (obj!.sessions as unknown[]).length : 0;
        return `终端会话 · ${cnt} 个`;
      }
      const sid = typeof obj?.sessionId === "string" ? obj.sessionId : "";
      return sid ? `终端回放 · ${sid}` : "终端回放";
    }
    case "vault_tree":
      return num(obj?.totalFiles) !== undefined ? `记忆仓库 · ${obj!.totalFiles} 个文件` : "记忆仓库目录";
    case "vault_search":
      return num(obj?.count) !== undefined ? `记忆检索 · ${obj!.count} 处命中` : "记忆检索";
    case "vault_outline":
      return "记忆文件大纲";
    case "vault_read":
      return "已读取记忆文件";
    case "vault_write":
    case "vault_append":
    case "vault_kv_set":
      return "已写入全局记忆";
    case "kb_catalog":
      return Array.isArray(obj?.books) ? `操机技能书 · ${(obj!.books as unknown[]).length} 本` : "操机技能书目录";
    case "kb_open_book":
      return "已翻开技能书目录";
    case "kb_search":
      return Array.isArray(obj?.hits) ? `技能书检索 · ${(obj!.hits as unknown[]).length} 条` : "技能书检索";
    case "kb_read_entry":
      return "已读取技能书条目";
    case "kb_record":
      return "已沉淀操机技能";
    case "collab_table_list":
      return Array.isArray(obj?.tables) ? `项目协同表 · ${(obj!.tables as unknown[]).length} 张` : "项目协同表列表";
    case "collab_table_read":
      return "已读取协同数据表";
    case "collab_table_create":
      return "已新建协同数据表";
    case "collab_table_upsert_row":
      return "已更新协同表记录";
    case "app_specialist_list":
      return Array.isArray(obj?.specialists) ? `应用专员 · ${(obj!.specialists as unknown[]).length} 位` : "应用专员列表";
    case "app_specialist_dispatch":
      return "已向应用专员派单";
    case "app_specialist_status":
      return typeof obj?.state === "string" ? `应用专员 · ${obj.state}` : "应用专员状态";
    case "secret_vault_list":
      return num(obj?.count) !== undefined ? `全局密钥库 · ${obj!.count} 条` : "全局密钥库列表";
    case "secret_vault_store": {
      const entry = isRecord(obj?.entry) ? obj!.entry : undefined;
      const name = typeof entry?.name === "string" ? entry.name : "";
      const masked = typeof entry?.maskedValue === "string" ? entry.maskedValue : "";
      return name ? `已安全入库密钥 · ${name}${masked ? ` (${masked})` : ""}` : "已安全入库密钥";
    }
    case "secret_vault_tag": {
      const entry = isRecord(obj?.entry) ? obj!.entry : undefined;
      const name = typeof entry?.name === "string" ? entry.name : "";
      return name ? `已更新密钥标注 · ${name}` : "已更新密钥标注";
    }
    case "secret_vault_delete":
      return obj?.deleted === true ? "已删除密钥条目" : "未找到待删密钥";
    case "assistant_memory_list":
      return num(obj?.count) !== undefined ? `助手记忆库 · ${obj!.count} 条` : "助手记忆库列表";
    case "assistant_memory_search":
      return num(obj?.count) !== undefined ? `检索助手记忆 · ${obj!.count} 条命中` : "检索助手记忆";
    case "assistant_memory_save": {
      const item = isRecord(obj?.item) ? obj!.item : undefined;
      const title = typeof item?.title === "string" ? item.title : "";
      return title ? `已记住 · ${title}` : "已保存助手记忆";
    }
    case "assistant_memory_delete":
      return obj?.deleted === true ? "已删除助手记忆" : "未找到待删记忆";
    case "list_tools_and_mcp": {
      const mcpCount = Array.isArray(obj?.mcpServers) ? (obj!.mcpServers as unknown[]).length : 0;
      const cliCount = Array.isArray(obj?.cliToolKits) ? (obj!.cliToolKits as unknown[]).length : 0;
      const builtinCount = Array.isArray(obj?.builtinTools) ? (obj!.builtinTools as unknown[]).length : 0;
      return `${mcpCount} 个 MCP · ${cliCount} 个 CLI 套件 · ${builtinCount} 个内置工具`;
    }
    case "manage_cli_tool_kit": {
      const act = typeof obj?.action === "string" ? obj.action : "CLI 套件";
      const name = typeof obj?.name === "string" ? obj.name : typeof obj?.id === "string" ? obj.id : "";
      return name ? `CLI 套件 · ${act} (${name})` : `CLI 套件 · ${act}`;
    }
    case "manage_pending_gates": {
      if (Array.isArray(obj?.gates)) return `${(obj!.gates as unknown[]).length} 个待处理闸门`;
      const act = typeof obj?.action === "string" ? obj.action : "闸门处理";
      return `闸门处理 · ${act}`;
    }
    case "governance_start":
      return typeof obj?.orderId === "string" ? `已开治理单 ${obj.orderId}` : "已发起治理任务单";
    case "governance_view": {
      const orders = Array.isArray(obj?.orders) ? (obj!.orders as unknown[]).length : undefined;
      const reqs = Array.isArray(obj?.requests) ? (obj!.requests as unknown[]).length : undefined;
      return orders !== undefined ? `治理视图 · ${orders} 单${reqs !== undefined ? ` / ${reqs} 申请` : ""}` : "治理全局视图";
    }
    case "governance_plan":
      return "已更新治理阶段计划";
    case "governance_delegate":
      return typeof obj?.orderId === "string" ? `已委派子单 ${obj.orderId}` : "已委派子指挥官任务";
    case "governance_organize":
      return "已提交组织架构提案";
    case "governance_decide":
      return typeof obj?.decision === "string" ? `治理决定 · ${obj.decision}` : "已审批治理申请";
    case "governance_sign":
      return typeof obj?.verdict === "string" ? `验收签收 · ${obj.verdict}` : "已签收验收报告";
    case "governance_report":
      return "已提交治理根报告";
    case "governance_request":
      return "已向用户请示决策";
    case "governance_revise_root":
      return "已追加修订根任务需求";
    case "governance_stop_root":
      return "已停止/取代根任务";
    case "governance_dispatch_batch":
      return num(obj?.count) !== undefined ? `批量派工 · ${obj!.count} 项动作` : "已完成批量派工";
    case "governance_board_post": {
      const res = isRecord(obj?.result) ? obj!.result : obj;
      const woken = Array.isArray(res?.wokenOrderIds) ? (res!.wokenOrderIds as unknown[]).length : 0;
      return woken > 0 ? `已发留言板 · 唤醒 ${woken} 个指挥官` : "已发布团队留言板消息";
    }
    case "governance_steer": {
      const res = isRecord(obj?.result) ? obj!.result : obj;
      const mode = typeof res?.delivered === "string" ? res.delivered : "";
      return mode === "live" ? "已实时注入中途纠偏" : "已入队中途纠偏";
    }
    default: {
      const line = oneLine(text);
      return line.length > 80 ? `${line.slice(0, 80)}…` : line || "完成";
    }
  }
}

export function readAppliedOutcome(tool: string, result: unknown, isError = false): AppliedOutcome | undefined {
  if (tool !== "apply_proposal" || isError) return undefined;
  const { payload } = unwrapToolResult(result);
  if (!isRecord(payload)) return undefined;
  if (typeof payload.version !== "number" || !Number.isFinite(payload.version)) return undefined;
  const proposalId =
    typeof payload.proposalId === "string" && payload.proposalId.length > 0 ? payload.proposalId : undefined;
  return {
    version: payload.version,
    minor: payload.minor === true,
    ...(proposalId !== undefined ? { proposalId } : {}),
  };
}

export function readAppliedVersion(tool: string, result: unknown, isError = false): number | undefined {
  return readAppliedOutcome(tool, result, isError)?.version;
}

export function renderVerifiedCosts(
  full: G.View,
  scoped: { balances: readonly { orderId: string }[] },
): string {
  const extra = full as G.View & {
    modelBalances?: Array<{
      orderId: string;
      governanceAvailable: number;
      modelReserved: number;
      modelUnknown: number;
      modelSpent: number;
      modelTransferred?: number;
      modelOverrun?: number;
      modelAvailable: number;
    }>;
  };
  const visible = new Set(scoped.balances.map((balance) => balance.orderId));
  const rows = (extra.modelBalances ?? []).filter((row) => visible.has(row.orderId));
  if (rows.length === 0) return "";
  const lines = rows.map(
    (row) =>
      `- ${row.orderId}: 订单可用 ${row.governanceAvailable}；模型已核实消费 ${row.modelSpent}` +
      (row.modelTransferred ? `（其中会话转入 ${row.modelTransferred}）` : "") +
      `；模型预留未结算 ${row.modelReserved}；模型未核实 ${row.modelUnknown}` +
      (row.modelOverrun ? `；超预留已记录未重复计费 ${row.modelOverrun}` : "") +
      `；可再调用 ${row.modelAvailable}（微美元）`,
  );
  return [
    "",
    "【已核实费用】只可引用以下数字；预留与未核实金额不是消费，未列出的模型回执视为未核实。",
    ...lines,
  ].join("\n");
}

export function actualMicrosForUsage(
  usage: AssistantTurnUsage,
  rates?: { input: number; output: number },
): number | undefined {
  if (typeof usage.estimatedUsd === "number" && Number.isFinite(usage.estimatedUsd) && usage.estimatedUsd > 0) {
    return Math.max(0, Math.ceil(usage.estimatedUsd * 1e6));
  }
  if (rates === undefined) return undefined;
  const micros = (usage.inputTokens + usage.cacheReadTokens) * rates.input + usage.outputTokens * rates.output;
  const rounded = Math.ceil(micros);
  return Number.isSafeInteger(rounded) && rounded >= 0 ? rounded : undefined;
}

export function usageFromSessionEvent(raw: unknown):
  | {
      input: number;
      output: number;
      cacheRead: number;
      estimatedUsd: number;
      model?: string;
      messageId?: string;
    }
  | undefined {
  if (!isRecord(raw) || raw.type !== "message_end") return undefined;
  const message = isRecord(raw.message) ? raw.message : undefined;
  if (message === undefined || message.role !== "assistant") return undefined;
  const usage = isRecord(message.usage)
    ? message.usage
    : isRecord(raw.usage)
      ? raw.usage
      : undefined;
  if (usage === undefined) return undefined;
  const finite = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const input = finite(usage.input ?? usage.inputTokens);
  const output = finite(usage.output ?? usage.outputTokens);
  const cacheRead = finite(usage.cacheRead ?? usage.cacheReadTokens);
  const cost = isRecord(usage.cost) ? finite(usage.cost.total) : 0;
  if (input + output + cacheRead === 0 && cost === 0) return undefined;
  const model =
    typeof message.model === "string" && message.model.trim()
      ? message.model
      : typeof usage.model === "string" && usage.model.trim()
        ? usage.model
        : undefined;
  const messageId = typeof message.id === "string" && message.id.trim() ? message.id : undefined;
  return {
    input,
    output,
    cacheRead,
    estimatedUsd: cost,
    ...(model ? { model } : {}),
    ...(messageId ? { messageId } : {}),
  };
}

export function materializeOpenUiParts(parts: AssistantPart[], now = Date.now()): AssistantPart[] {
  const out: AssistantPart[] = [];
  for (const part of parts) {
    if (part.type !== "text" || !part.text.includes("```openui")) {
      out.push(part);
      continue;
    }
    const segs = extractOpenUiSegments(part.text);
    if (!segs.some((s) => s.kind === "openui")) {
      out.push(part);
      continue;
    }
    for (const seg of segs) {
      if (seg.kind === "markdown") {
        if (seg.text.trim().length > 0) out.push({ type: "text", text: seg.text });
        continue;
      }
      const dsl = seg.dsl.trim();
      const evaluated = dsl.length > 0 ? evaluateOpenUi(dsl) : null;
      const hasFatalError = evaluated?.diagnostics.some((d) => d.severity === "error") ?? true;
      if (seg.closed && evaluated?.root && !hasFatalError) {
        const artifact = {
          format: "openui-v1" as const,
          dsl,
          meta: { kind: "assistant" as const, generatedAt: now },
        };
        out.push({
          type: "ui",
          artifact: {
            ...artifact,
            summaryText: summarizeUiArtifact(artifact),
          },
        });
      } else {
        out.push({ type: "text", text: `\`\`\`openui\n${seg.dsl}\n\`\`\`` });
      }
    }
  }
  return out;
}
