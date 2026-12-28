/**
 * Wave 14 + Dual-Channel Tool Metadata & Desktop Control Guardrails · 设置内「工具与 MCP 仓库」（与模型配置中心平级）。
 *
 * - 顶部提供「内置电脑控制安全护栏（Desktop Control）」卡片（总开关默认 OFF、窗口作用域锁、步数上限、每步截屏留痕与一键急停）；
 * - 展示所有已配置的 MCP 服务器（stdio / HTTP / SSE）、启停开关、测试连接并发现工具列表，支持单工具双通道编辑器；
 * - 展示按类目分组的内置系统工具目录（风险徽章 + 人类摘要 + Token 估算 + 内联双通道编辑器：人类注释 vs AI 调用提示词）。
 */
import type { DaemonTransport } from "../../api/transport.ts";
import type {
  BuiltinMcpKind,
  CliToolCommandSpec,
  CliToolKitConfig,
  DesktopControlSettings,
  DesktopControlStatus,
  McpServerConfig,
  McpToolInfo,
  ToolCategory,
  ToolHumanAnnotation,
  ToolMetadataOverride,
  ToolRiskLevel,
  WebSearchAuthMode,
  WebSearchMcpConfig,
  WebSearchProviderPreset,
} from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { type CliAssistGoal, type ToolsSourceTab } from "../../lib/cli-tools-helper.ts";

export interface BuiltinToolItem {
  id: string;
  name: string;
  category: ToolCategory | string;
  description: string;
  annotation?: ToolHumanAnnotation;
  aiPrompt?: string;
  humanNote?: string;
  aiPromptOverride?: string;
  effectiveAiPrompt?: string;
  estimatedTokens?: number;
}

export interface McpPresetItem {
  id: string;
  name: string;
  transport: "stdio" | "http" | "sse" | "builtin";
  builtinKind?: BuiltinMcpKind;
  webSearch?: WebSearchMcpConfig;
  command?: string;
  args?: string[];
  url?: string;
  description: string;
  category: string;
}

export const WEB_SEARCH_PROVIDER_DEFAULTS: Readonly<Record<WebSearchProviderPreset, string>> = Object.freeze({
  tavily: "https://api.tavily.com/search",
  brave: "https://api.search.brave.com/res/v1/web/search",
  serper: "https://google.serper.dev/search",
  exa: "https://api.exa.ai/search",
  custom: "",
});

export interface ToolsListResponse {
  builtinTools: BuiltinToolItem[];
  presets: McpPresetItem[];
  mcpServers: McpServerConfig[];
  cliToolKits?: CliToolKitConfig[];
  toolMetadataOverrides?: Record<string, ToolMetadataOverride>;
  desktopControl?: DesktopControlSettings;
}

/** 与后端 `@calcite/contract` `HostDiscoverableApp` 对齐的可发现本机应用结构。 */
export interface HostDiscoverableAppItem {
  id: string;
  name: string;
  launchTarget?: string;
  source?: string;
  processName?: string;
  windowTitle?: string;
  exePath?: string;
  isRunning?: boolean;
}

export interface DualEditorTarget {
  toolKey: string;
  sourceKind: ToolsSourceTab;
  title: string;
  serverId?: string;
  toolName?: string;
  builtinSummary?: string;
  builtinNotes?: string;
  defaultAiPrompt: string;
  humanNote: string;
  aiPrompt: string;
}

export const DEFAULT_DESKTOP_SETTINGS: DesktopControlSettings = {
  enabled: false,
  defaultWindowScope: "",
  defaultMaxSteps: 30,
  captureEveryStep: true,
  killSwitchHint: "Ctrl+Shift+Alt+X 或将鼠标移至屏幕左上角 (0,0)",
};

export const CATEGORY_ORDER: ReadonlyArray<{ key: string; label: string; labelEn: string }> = [
  { key: "file", label: "文件读写", labelEn: "File I/O" },
  { key: "exec", label: "终端执行", labelEn: "Shell & Exec" },
  { key: "office", label: "办公文档", labelEn: "Office & Docs" },
  { key: "vault", label: "记忆仓库（Vault）", labelEn: "Memory Vault" },
  { key: "knowledge", label: "知识图书馆（KB）", labelEn: "Knowledge Library (KB)" },
  { key: "graph", label: "图流程", labelEn: "Graph & Workflow" },
  { key: "human", label: "人工协同", labelEn: "Human-in-the-Loop" },
  { key: "browser", label: "内置浏览器", labelEn: "Embedded Browser" },
  { key: "desktop", label: "内置电脑控制", labelEn: "Desktop Control" },
];

export const RISK_BADGE_META: Record<ToolRiskLevel, { label: string; labelEn: string; color: string }> = {
  readonly: { label: "只读", labelEn: "Read-only", color: "var(--ok, var(--green))" },
  write: { label: "写入", labelEn: "Write", color: "var(--blue)" },
  exec: { label: "执行", labelEn: "Exec", color: "var(--warn, var(--accent-solid))" },
  browser: { label: "浏览器", labelEn: "Browser", color: "var(--violet)" },
  system: { label: "系统高危", labelEn: "System High-Risk", color: "var(--danger, var(--red))" },
};

export const BUILTIN_TOOL_EN_META: Readonly<Record<string, { name: string; summary: string; notes: string }>> = Object.freeze({
  read: {
    name: "read · Read File",
    summary: "Read text or source files within the workspace or mounted directories",
    notes: "Read-only safe operation; ideal for code analysis, config inspection, and reading docs.",
  },
  write: {
    name: "write · Write File",
    summary: "Create or overwrite a file in the workspace",
    notes: "Overwrites the entire file; prefer edit for targeted partial changes.",
  },
  edit: {
    name: "edit · Exact Edit",
    summary: "Apply exact snippet replacements to an existing file",
    notes: "Requires matching exact source snippets to avoid accidental full-file overwrites.",
  },
  grep: {
    name: "grep · Text Search",
    summary: "Search workspace files by keyword or regular expression",
    notes: "Read-only safe operation; respects workspace sandbox and ignore rules.",
  },
  find: {
    name: "find · Find Files",
    summary: "Find files by glob pattern across workspace directories",
    notes: "Read-only safe operation for quickly exploring directory structure and filenames.",
  },
  ls: {
    name: "ls · List Directory",
    summary: "List direct entries of a directory",
    notes: "Read-only safe operation listing immediate children of the target directory.",
  },
  bash: {
    name: "bash · Shell Command",
    summary: "Run shell commands for builds, tests, or scripts inside the workspace",
    notes: "Executes commands in the workspace; automatically stripped for read-only nodes.",
  },
  office_parse: {
    name: "office_parse · Office Parser",
    summary: "Extract structured text and tables from PDF/Word/PPT/Excel/CSV",
    notes: "Read-only local document parser supporting workspace paths and mount:// URIs.",
  },
  ask_human: {
    name: "ask_human · Ask Human",
    summary: "Pause execution and ask the human operator for confirmation or input",
    notes: "Best for login/payment confirmation, key product decisions, or clarifying requirements.",
  },
  submit_plan: {
    name: "submit_plan · Submit Plan",
    summary: "Submit structured task plan and acceptance items",
    notes: "Used by planning nodes to emit structured plans for reliable downstream consumption.",
  },
  judge_decision: {
    name: "judge_decision · Judge Verdict",
    summary: "Emit structured PASS/REJECT/ROUTE verdict with evidence",
    notes: "Used by verifier, compare, and router nodes to drive conditional branches or rework loops.",
  },
  browser_navigate: {
    name: "browser_navigate · Navigate URL",
    summary: "Navigate the embedded live browser panel to a target URL",
    notes: "Respects node domain allow/block lists; renders live in the desktop browser dock for instant takeover.",
  },
  browser_snapshot: {
    name: "browser_snapshot · Page Snapshot",
    summary: "Extract clean page Markdown and numbered interactive DOM elements",
    notes: "Preferred for perceiving pages accurately with minimal tokens before calling click/type by ref.",
  },
  browser_screenshot: {
    name: "browser_screenshot · Page Screenshot",
    summary: "Capture a PNG screenshot of the embedded browser page as an image artifact",
    notes: "Saves screenshots to the workspace and forwards them as image artifacts to downstream nodes.",
  },
  browser_click: {
    name: "browser_click · Click Element",
    summary: "Click a page element by snapshot ref, CSS selector, or visible text",
    notes: "Prefer numeric refs from browser_snapshot; sensitive actions prompt human confirmation when enabled.",
  },
  browser_type: {
    name: "browser_type · Type Text",
    summary: "Type text into an input/textarea by ref or selector",
    notes: "Supports clearing existing text (clear=true) and pressing Enter after typing.",
  },
  browser_select: {
    name: "browser_select · Select Option",
    summary: "Select an option value in a dropdown menu",
    notes: "Locates the dropdown by ref or CSS selector and dispatches a change event.",
  },
  browser_scroll: {
    name: "browser_scroll · Scroll Page",
    summary: "Scroll the browser viewport up, down, top, or bottom",
    notes: "Re-run browser_snapshot after scrolling lazy-loaded lists to discover new elements.",
  },
  browser_wait: {
    name: "browser_wait · Wait Ready",
    summary: "Wait for a duration, CSS selector, or visible text in the browser",
    notes: "Useful for async loading, filter updates, and SPA route transitions.",
  },
  browser_eval: {
    name: "browser_eval · Evaluate JS",
    summary: "Evaluate a JS expression in the embedded page to extract structured data",
    notes: "Recommended for read-only data extraction (tables/lists/metadata) without mutating page state.",
  },
  desktop_list_windows: {
    name: "desktop_list_windows · List Windows",
    summary: "List visible desktop windows with process name, title, and bounds",
    notes: "Read-only discovery; inspect windows first to verify targets and window scope lock.",
  },
  desktop_ui_tree: {
    name: "desktop_ui_tree · Inspect UI Tree",
    summary: "Inspect Windows UI Automation accessibility tree of the target window",
    notes: "Preferred over blind coordinate clicks: returns exact control names, AutomationIds, and bounds.",
  },
  desktop_screenshot: {
    name: "desktop_screenshot · Desktop Screenshot",
    summary: "Capture a PNG screenshot of the screen or a specific window",
    notes: "Saves as a workspace image artifact; pair with desktop_ui_tree for visual verification.",
  },
  desktop_focus_window: {
    name: "desktop_focus_window · Focus Window",
    summary: "Restore and bring a matching desktop window to the foreground",
    notes: "Restricted by node window scope lock; cannot focus windows outside the allowed scope.",
  },
  desktop_click: {
    name: "desktop_click · Mouse Click",
    summary: "Click at screen coordinates (left/right/middle, single or double)",
    notes: "High-risk system action: requires master switch enabled; guarded by window scope, step limit, and kill switch.",
  },
  desktop_type: {
    name: "desktop_type · Keyboard Type",
    summary: "Type Unicode text into the focused desktop control",
    notes: "High-risk system action: verifies the foreground window matches the configured window scope lock.",
  },
  desktop_hotkey: {
    name: "desktop_hotkey · Send Hotkey",
    summary: "Send a keyboard shortcut chord to the active window",
    notes: "High-risk system action: guarded by window scope lock and emergency kill switch.",
  },
  desktop_scroll: {
    name: "desktop_scroll · Mouse Scroll",
    summary: "Scroll the mouse wheel at the current or given screen position",
    notes: "Positive values scroll up; negative values scroll down.",
  },
  desktop_drag: {
    name: "desktop_drag · Mouse Drag",
    summary: "Drag with the left mouse button from (fromX, fromY) to (toX, toY)",
    notes: "High-risk system action suitable for sliders, list reordering, and dragging windows.",
  },
  desktop_launch_app: {
    name: "desktop_launch_app · Launch App",
    summary: "Launch a local desktop application (requires allowLaunchApp=true)",
    notes: "Disabled by default; only permitted when Allow Launching Apps is enabled in node guardrails.",
  },
  desktop_clipboard: {
    name: "desktop_clipboard · Clipboard I/O",
    summary: "Read or write plain text from/to the OS clipboard",
    notes: "Guarded by the desktop control master switch.",
  },
});

export const MCP_PRESET_EN_META: Readonly<Record<string, { name: string; category: string; description: string }>> = Object.freeze({
  "web-search": {
    name: "Web Search API (Tavily / Configurable)",
    category: "Web Search",
    description: "Built-in zero-process Web Search MCP (defaults to Tavily; freely configurable for Brave, Serper, Exa, or custom search APIs)",
  },
  filesystem: {
    name: "Filesystem",
    category: "Local Files",
    description: "Read and write files safely within allowed workspace directories",
  },
  playwright: {
    name: "Playwright Browser Automation",
    category: "Browser",
    description: "Drive a real browser for screenshots, clicks, and end-to-end page automation",
  },
  fetch: {
    name: "Fetch Web Scraper",
    category: "Web Scraping",
    description: "Fetch web pages and convert them into clean Markdown for downstream models",
  },
  github: {
    name: "GitHub Repos & PRs",
    category: "Dev Collaboration",
    description: "Query issues, pull requests, code search, and repo status (requires GITHUB_PERSONAL_ACCESS_TOKEN)",
  },
  context7: {
    name: "Context7 Live Docs",
    category: "Documentation",
    description: "Fetch up-to-date official documentation and code examples for open-source libraries",
  },
  sqlite: {
    name: "SQLite Local Database",
    category: "Data Storage",
    description: "Run structured SQL queries and lightweight local data analysis",
  },
  memory: {
    name: "Knowledge Graph Memory",
    category: "Memory",
    description: "Cross-session entity-relation knowledge graph memory store",
  },
  "sequential-thinking": {
    name: "Sequential Thinking",
    category: "Reasoning",
    description: "Multi-step hypothesis validation and structured step-by-step reasoning",
  },
  "cua-driver": {
    name: "CUA Driver Headless Control",
    category: "App Control",
    description: "Headless desktop application control via accessibility tree, screenshots, and pointer/keyboard actions",
  },
  cua_driver: {
    name: "CUA Driver Headless Control",
    category: "App Control",
    description: "Headless desktop application control via accessibility tree, screenshots, and pointer/keyboard actions",
  },
});

const MCP_CATEGORY_EN_MAP: Readonly<Record<string, string>> = Object.freeze({
  "联网搜索": "Web Search",
  "本地文件": "Local Files",
  "浏览器": "Browser",
  "网页抓取": "Web Scraping",
  "开发协作": "Dev Collaboration",
  "文档检索": "Documentation",
  "数据存储": "Data Storage",
  "记忆存储": "Memory",
  "推理辅助": "Reasoning",
  "应用操控": "App Control",
  "桌面操控": "Desktop Control",
});

export function localizeMcpServerName(name: string, locale: LocaleId): string {
  if (locale !== "en-US") return name;
  if (name === "CUA Driver 桌面无头操控" || name === "CUA Driver 无头桌面驱动") {
    return "CUA Driver Headless Control";
  }
  return name;
}

export function localizeBuiltinTool(tool: BuiltinToolItem, locale: LocaleId): { name: string; summary: string; notes?: string } {
  if (locale !== "en-US") {
    return {
      name: tool.name,
      summary: tool.annotation?.summary || tool.description,
      notes: tool.annotation?.notes,
    };
  }
  const en = BUILTIN_TOOL_EN_META[tool.id];
  const fallbackName = tool.id || tool.name.split("·")[0]?.trim() || tool.name;
  const fallbackSummary = tool.annotation?.summaryEn || tool.aiPrompt || tool.description;
  return {
    name: en?.name ?? fallbackName,
    summary: en?.summary ?? fallbackSummary,
    notes: en?.notes,
  };
}

export function localizeMcpPreset(preset: McpPresetItem, locale: LocaleId): { name: string; category: string; description: string } {
  if (locale !== "en-US") {
    return { name: preset.name, category: preset.category, description: preset.description };
  }
  const en = MCP_PRESET_EN_META[preset.id];
  if (en) return en;
  return {
    name: localizeMcpServerName(preset.name, locale),
    category: MCP_CATEGORY_EN_MAP[preset.category] ?? preset.category,
    description: preset.description.includes("CUA Driver") && /[\u4e00-\u9fff]/.test(preset.description)
      ? "Headless desktop application control via accessibility tree, screenshots, and pointer/keyboard actions"
      : preset.description,
  };
}

/** 粗略估算给 AI 的提示词 Token 消耗（与后端 estimatePromptTokens 算法一致）。 */
export function estimatePromptTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii * 1.5));
}

export function inferRiskLevel(tool: BuiltinToolItem): ToolRiskLevel {
  if (tool.annotation?.riskLevel) return tool.annotation.riskLevel;
  if (tool.category === "desktop") return "system";
  if (tool.category === "browser") return "browser";
  if (tool.category === "exec") return "exec";
  if (tool.id === "write" || tool.id === "edit") return "write";
  return "readonly";
}


export function splitMcpArgs(raw: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) out.push(current);
  return out.filter((s) => s.length > 0);
}

/** 将参数数组格式化为可编辑字符串（含空格的参数自动加引号）。 */
export function formatMcpArgs(args: readonly string[]): string {
  return args.map((arg) => (/\s/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg)).join(" ");
}

/** 将 MCP 探测底层错误（ENOENT / ENOTFOUND / fetch failed 等）转为自然双语说明，同时保留原始详情。 */
export function humanizeMcpError(raw: string, locale?: LocaleId): { summary: string; detail: string } {
  const detail = raw.trim();
  if (/ENOENT|spawn\s+\S+\s+ENOENT|command not found|not recognized as an internal or external command/i.test(detail)) {
    return {
      summary: pickLocale(
        locale,
        "未找到本地启动命令，请确认已安装对应程序（如 npx / uvx / python）或检查命令路径。",
        "Local launch command not found. Verify the executable (e.g. npx / uvx / python) is installed and on PATH.",
      ),
      detail,
    };
  }
  if (/ENOTFOUND|getaddrinfo/i.test(detail)) {
    return {
      summary: pickLocale(
        locale,
        "无法解析服务器域名，请检查网络连接或服务地址是否拼写正确。",
        "Unable to resolve server hostname. Check your network connection or server URL.",
      ),
      detail,
    };
  }
  if (/fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|network/i.test(detail)) {
    return {
      summary: pickLocale(
        locale,
        "无法连接到 MCP 服务，请确认目标服务已启动且地址可访问。",
        "Unable to connect to the MCP server. Verify the server is running and reachable.",
      ),
      detail,
    };
  }
  if (/timeout|ETIMEDOUT|aborted/i.test(detail)) {
    return {
      summary: pickLocale(
        locale,
        "连接 MCP 服务超时，请检查服务响应状态或网络代理配置。",
        "Connection to the MCP server timed out. Check server health or proxy settings.",
      ),
      detail,
    };
  }
  return {
    summary: pickLocale(
      locale,
      "连接 MCP 服务失败，请检查配置参数或服务运行状态。",
      "Failed to connect to the MCP server. Check configuration parameters or server status.",
    ),
    detail,
  };
}

export const CALCITE_MCP_CHANGED_EVENT = "calcite:mcp-changed";

export function notifyMcpChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CALCITE_MCP_CHANGED_EVENT));
  }
}

export async function importWorkspaceMcpConfigFile(opts: {
  baseUrl?: string;
  authToken?: string;
  locale: LocaleId;
  path?: string;
}): Promise<{ ok: boolean; count: number; message: string }> {
  const trimmedBase = (opts.baseUrl || "").trim().replace(/\/+$/, "");
  const apiBase =
    trimmedBase ||
    (typeof window !== "undefined" && window.location?.origin ? window.location.origin : "http://127.0.0.1:19420");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.authToken?.trim()) headers.Authorization = `Bearer ${opts.authToken.trim()}`;
  const res = await fetch(`${apiBase}/api/mcp/import-config`, {
    method: "POST",
    headers,
    body: JSON.stringify({ path: opts.path || ".vscode/mcp.json", apply: true }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    appliedCount?: number;
    importedCount?: number;
    servers?: unknown[];
    error?: string;
  };
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  const count = body.appliedCount ?? body.importedCount ?? body.servers?.length ?? 0;
  return {
    ok: true,
    count,
    message: pickLocale(
      opts.locale,
      `已从工作区 MCP 配置文件导入 ${count} 个 MCP 服务器`,
      `Imported ${count} MCP server(s) from workspace MCP config file`,
    ),
  };
}

export interface ToolsMcpMenuProps {
  transport: DaemonTransport;
  baseUrl?: string;
  authToken?: string;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  /** 从 CLI 套件向导点击「让助手协助」时，唤起右侧应用助手并预填结构化提示词。 */
  onOpenAssistant?: (prefill?: string) => void;
}

export const CLI_CATEGORY_SUGGESTIONS: ReadonlyArray<{ zh: string; en: string }> = [
  { zh: "音视频处理", en: "Audio & Video" },
  { zh: "图像与设计", en: "Image & Design" },
  { zh: "3D 与渲染", en: "3D & Rendering" },
  { zh: "办公文档", en: "Office & Docs" },
  { zh: "开发与构建", en: "Dev & Build" },
  { zh: "数据与网络", en: "Data & Network" },
];


export interface McpFormState {
  id: string;
  name: string;
  transport: "stdio" | "http" | "sse" | "builtin";
  command: string;
  argsText: string;
  url: string;
  description: string;
  webSearchProvider: WebSearchProviderPreset;
  webSearchEndpoint: string;
  webSearchApiKey: string;
  webSearchApiKeyMask?: string;
  webSearchHasApiKey?: boolean;
  webSearchClearApiKey?: boolean;
  webSearchAuthMode: WebSearchAuthMode;
  webSearchAuthHeaderName: string;
  webSearchMaxResults: number;
  webSearchDepth: "basic" | "advanced";
  webSearchIncludeAnswer: boolean;
}

export function emptyMcpForm(transport: McpFormState["transport"] = "stdio"): McpFormState {
  return {
    id: "",
    name: "",
    transport,
    command: "npx",
    argsText: "",
    url: "",
    description: "",
    webSearchProvider: "tavily",
    webSearchEndpoint: WEB_SEARCH_PROVIDER_DEFAULTS.tavily,
    webSearchApiKey: "",
    webSearchApiKeyMask: undefined,
    webSearchHasApiKey: false,
    webSearchClearApiKey: false,
    webSearchAuthMode: "auto",
    webSearchAuthHeaderName: "",
    webSearchMaxResults: 5,
    webSearchDepth: "basic",
    webSearchIncludeAnswer: true,
  };
}

export interface CliFormState {
  id: string;
  name: string;
  category: string;
  command: string;
  baseArgsText: string;
  appPath: string;
  jsonFlag: string;
  forbiddenArgsText: string;
  commandsText: string;
  skillPrompt: string;
  description: string;
  allowFreeArgs: boolean;
}

export interface CliAssistFormState {
  appName: string;
  appPath: string;
  commandHint: string;
  category: string;
  goal: CliAssistGoal;
  extraNotes: string;
}

export function groupBuiltinToolsByCategory(
  tools: readonly BuiltinToolItem[],
): Array<{ key: string; label: string; labelEn: string; items: BuiltinToolItem[] }> {
  const buckets = new Map<string, BuiltinToolItem[]>();
  for (const item of tools) {
    const key = item.category || "other";
    const list = buckets.get(key) ?? [];
    list.push(item);
    buckets.set(key, list);
  }
  const ordered: Array<{ key: string; label: string; labelEn: string; items: BuiltinToolItem[] }> = [];
  for (const cat of CATEGORY_ORDER) {
    const items = buckets.get(cat.key);
    if (items && items.length > 0) {
      ordered.push({ ...cat, items });
      buckets.delete(cat.key);
    }
  }
  for (const [key, items] of buckets.entries()) {
    ordered.push({ key, label: key, labelEn: key, items });
  }
  return ordered;
}
