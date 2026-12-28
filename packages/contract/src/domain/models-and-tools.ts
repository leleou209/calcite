/**
 * @calcite/contract domain module — models-and-tools
 * Pure types and pure functions (zero Node/DOM/React runtime dependencies).
 */
import type { ModelClassificationView } from "../model-classification.ts";

/** 工具风险等级（仅给人看的安全标签与权限策略，不发给 LLM）。 */
export type ToolRiskLevel = "readonly" | "write" | "exec" | "browser" | "system";

/** 工具分类（文件 / 执行 / 办公 / 记忆仓库 / 知识图书馆 / 图流程 / 人工 / 浏览器 / 桌面操控）。 */
export type ToolCategory =
  | "file"
  | "exec"
  | "office"
  | "vault"
  | "knowledge"
  | "graph"
  | "human"
  | "browser"
  | "desktop";

/** 节点级知识库 / 记忆仓库工具套件访问策略。 */
export type NodeKnowledgeAccessMode = "readwrite" | "readonly" | "off";

/**
 * 节点级全局记忆仓库（Vault）与全局知识图书馆（KB）工具套件显式控制。
 * 缺省时向后兼容：跟随节点 `toolMode`（`none` 关闭，`readonly` 只读，其余可读写）。
 */
export interface NodeKnowledgeAccessConfig {
  /** 全局记忆与文件柜仓库工具组（vault_tree / vault_search / vault_outline / vault_read / vault_write / vault_append / vault_kv_set）。 */
  vault?: NodeKnowledgeAccessMode;
  /** 全局知识图书馆工具组（kb_catalog / kb_open_book / kb_search / kb_read_entry / kb_record 及操机节点的 kb_click_anchor / kb_run_recipe）。 */
  knowledgeLibrary?: NodeKnowledgeAccessMode;
}

/** 给人类看的工具注释（多语言/中文友好，永不发送给 LLM，0 Token）。 */
export interface ToolHumanAnnotation {
  summary: string;
  summaryEn?: string;
  notes?: string;
  riskLevel: ToolRiskLevel;
  examples?: string[];
}

/** 工具双通道用户自定义覆盖（落 ~/.calcite/agent/tools-mcp.json，区分给人看的注释与给 AI 看的提示词）。 */
export interface ToolMetadataOverride {
  /** 给人类看的自定义备注/说明（绝不注入模型）。 */
  humanNote?: string;
  /** 给 AI 模型看的自定义工具提示词（覆盖内置/远端默认 description）。 */
  aiPrompt?: string;
}

/** 全局电脑控制安全护栏设置（默认关闭，需人工显式开启）。 */
export interface DesktopControlSettings {
  enabled: boolean;
  /** 默认窗口作用域锁（进程名或窗口标题关键词，空表示不限但仍受节点级约束）。 */
  defaultWindowScope?: string;
  /** 单次运行默认最大操控步数上限（默认 30）。 */
  defaultMaxSteps: number;
  /** 每步操控前/后自动截屏留痕（默认 true）。 */
  captureEveryStep: boolean;
  /** 急停提示（如 Ctrl+Shift+Alt+X 或鼠标甩到屏幕左上角 (0,0)）。 */
  killSwitchHint?: string;
  /** 窗口显隐与防干扰策略（与「设置 → 内置组件」同步）。 */
  executionVisibility?: "background_preferred" | "foreground_hud" | "foreground_confirm";
  /** 检测到人类主动移动鼠标时自动暂停操控。 */
  pauseOnUserMouseMove?: boolean;
  /** 多实例隔离测试预算策略。 */
  multiInstance?: {
    enabled: boolean;
    maxConcurrentInstances: number;
    isolationMode: "shared_desktop" | "isolated_windows" | "virtual_desktop";
    autoCleanupTestWindows: boolean;
  };
}

/** 节点级浏览器控制安全与会话策略。 */
export interface BrowserNodeConfig {
  /** 初始打开的目标 URL（可选）。 */
  startUrl?: string;
  /** 允许访问的域名白名单（留空表示不限制，支持后缀匹配如 example.com）。 */
  allowedDomains?: string[];
  /** 禁止访问的域名黑名单。 */
  blockedDomains?: string[];
  /** 遇到登录/支付/提交等敏感动作时暂停并提示人工接管（默认 true）。 */
  requireHumanOnSensitive?: boolean;
  /** 是否在每次操控后自动附带截图留痕（默认 false，由 browser_screenshot 按需抓）。 */
  autoScreenshot?: boolean;
}

/** 节点级电脑控制（CUA）安全护栏策略。 */
export interface DesktopNodeConfig {
  /** 窗口作用域锁（仅允许操控标题或进程名匹配此规则的窗口）。 */
  windowScope?: string;
  /** 本节点单次执行最大键鼠操控步数上限（默认 30）。 */
  maxSteps?: number;
  /** 每次操控是否自动截屏保存证据（默认 true）。 */
  captureEveryStep?: boolean;
  /** 是否允许启动新应用程序（默认 false）。 */
  allowLaunchApp?: boolean;
}

/** Electron 内嵌 WebView 浏览器桥接协议（主进程实现，Daemon 与 Node-Agent 透明消费）。 */
export interface BrowserInteractiveElement {
  ref: number;
  tag: string;
  role?: string;
  text: string;
  placeholder?: string;
  href?: string;
  type?: string;
  disabled?: boolean;
  rect?: { x: number; y: number; width: number; height: number };
}

export interface BrowserPageState {
  attached: boolean;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface BrowserSnapshotResult {
  url: string;
  title: string;
  markdown: string;
  elements: BrowserInteractiveElement[];
  links: Array<{ text: string; href: string }>;
  capturedAt: number;
}

export interface BrowserActionResult {
  ok: boolean;
  action: string;
  url?: string;
  title?: string;
  text?: string;
  markdown?: string;
  elements?: BrowserInteractiveElement[];
  links?: Array<{ text: string; href: string }>;
  /** PNG base64（不含 data:image/png;base64, 前缀）。 */
  screenshotBase64?: string;
  value?: unknown;
  error?: string;
}

export interface BrowserBridge {
  getState(): Promise<BrowserPageState>;
  ensureOpen?(opts?: { url?: string }): Promise<boolean>;
  navigate(url: string, opts?: { waitUntil?: "load" | "domcontentloaded"; timeoutMs?: number }): Promise<BrowserActionResult>;
  snapshot(opts?: { maxChars?: number; maxElements?: number }): Promise<BrowserSnapshotResult>;
  screenshot(opts?: { fullPage?: boolean }): Promise<{ base64: string; url: string; title: string; width?: number; height?: number }>;
  click(target: { ref?: number; selector?: string; text?: string }): Promise<BrowserActionResult>;
  type(target: { ref?: number; selector?: string; text: string; clear?: boolean; pressEnter?: boolean }): Promise<BrowserActionResult>;
  select(target: { ref?: number; selector?: string; value: string }): Promise<BrowserActionResult>;
  scroll(opts: { direction?: "up" | "down" | "top" | "bottom"; amount?: number; ref?: number }): Promise<BrowserActionResult>;
  wait(opts: { ms?: number; selector?: string; text?: string; timeoutMs?: number }): Promise<BrowserActionResult>;
  evaluate(script: string): Promise<BrowserActionResult>;
  goBack?(): Promise<BrowserActionResult>;
  goForward?(): Promise<BrowserActionResult>;
  reload?(): Promise<BrowserActionResult>;
}

/** Windows/桌面 CUA 控制桥接协议（由 node-agent desktop-driver 实现）。 */
export interface DesktopWindowInfo {
  handle: string;
  pid: number;
  processName: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  isForeground: boolean;
  isMinimized: boolean;
}

export interface DesktopUiElement {
  ref: number;
  name: string;
  controlType: string;
  automationId?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  enabled: boolean;
  /** 可选：Windows UIA 支持的无焦点控件模式（invoke / value / selection / toggle）。 */
  patterns?: Array<"invoke" | "value" | "selection" | "toggle">;
}

export interface DesktopControlStatus {
  platform: string;
  supported: boolean;
  enabled: boolean;
  emergencyStopped: boolean;
  emergencyStopReason?: string;
  activeWindowScope?: string;
  killSwitchHint: string;
}

export interface DesktopBridge {
  getStatus(): DesktopControlStatus;
  emergencyStop(reason?: string): void;
  resetEmergencyStop(): void;
  listWindows(): Promise<DesktopWindowInfo[]>;
  getUiTree(opts?: { windowTitle?: string; maxElements?: number; maxDepth?: number }): Promise<{ window: DesktopWindowInfo | null; elements: DesktopUiElement[] }>;
  screenshot(opts?: { windowTitle?: string }): Promise<{ base64: string; width: number; height: number; activeWindow?: string }>;
  focusWindow(query: string): Promise<{ ok: boolean; window?: DesktopWindowInfo; error?: string }>;
  click(opts: { x: number; y: number; button?: "left" | "right" | "middle"; clicks?: number }): Promise<{ ok: boolean; error?: string }>;
  drag(opts: { fromX: number; fromY: number; toX: number; toY: number; durationMs?: number }): Promise<{ ok: boolean; error?: string }>;
  typeText(text: string): Promise<{ ok: boolean; error?: string }>;
  hotkey(keys: string[]): Promise<{ ok: boolean; error?: string }>;
  scroll(opts: { delta: number; x?: number; y?: number }): Promise<{ ok: boolean; error?: string }>;
  launchApp(target: string, args?: string[]): Promise<{ ok: boolean; pid?: number; error?: string }>;
  clipboardRead(): Promise<string>;
  clipboardWrite(text: string): Promise<{ ok: boolean }>;
  /** 扩展能力（W1–W3 持续视觉感知与高精度捕获；旧桩可省略自动平滑降级）。 */
  screenshotEx?(opts?: {
    windowTitle?: string;
    preferBackgroundCapture?: boolean;
    strictWindow?: boolean;
  }): Promise<import("../desktop-perception.ts").DesktopScreenshotExResult>;
  captureRegion?(opts: {
    windowTitle?: string;
    x: number;
    y: number;
    width: number;
    height: number;
    zoom?: number;
    strictWindow?: boolean;
  }): Promise<import("../desktop-perception.ts").DesktopScreenshotExResult>;
  waitForVisualStability?(opts?: {
    windowTitle?: string;
    strictWindow?: boolean;
    baselineGrid?: number[];
    initialDelayMs?: number;
    pollIntervalMs?: number;
    stableFramesRequired?: number;
    minStableDurationMs?: number;
    timeoutMs?: number;
    requireChangeFirst?: boolean;
    minChangeRatio?: number;
  }): Promise<import("../desktop-perception.ts").DesktopScreenshotExResult>;
  invokeElement?(opts: {
    windowTitle?: string;
    name?: string;
    automationId?: string;
    controlType?: string;
    action: "invoke" | "toggle" | "select" | "set_value";
    value?: string;
  }): Promise<{ ok: boolean; patternUsed?: "invoke" | "value" | "selection" | "toggle"; error?: string }>;
  getCursorPosition?(): Promise<{ x: number; y: number } | null>;
}

/** W14：MCP 服务器暴露的工具元数据（支持人类注释与 AI 提示词双通道覆写）。 */
export interface McpToolInfo {
  name: string;
  description?: string;
  /** 给人类看的自定义注释（UI 展示，永不发送给 LLM）。 */
  humanNote?: string;
  /** 给 AI 模型看的自定义提示词覆写（若设置则替代原始 description 发给 LLM）。 */
  aiPromptOverride?: string;
}

/** 内置 Web Search MCP 预设服务商（默认 tavily，可自由配置任意搜索 API）。 */
export type WebSearchProviderPreset = "tavily" | "brave" | "serper" | "exa" | "custom";

/** 内置 Web Search MCP 鉴权注入方式。 */
export type WebSearchAuthMode = "auto" | "bearer" | "body_api_key" | "header";

/** 内置 Web Search API 配置（apiKey 仅保存于本机 0600 tools-mcp.json，前端回显仅提供脱敏预览）。 */
export interface WebSearchMcpConfig {
  provider: WebSearchProviderPreset;
  endpoint: string;
  apiKey?: string;
  /** 仅用于展示的脱敏预览（由服务端计算）。 */
  apiKeyMask?: string;
  /** 仅用于展示：服务端是否已保存非空 API Key。 */
  hasApiKey?: boolean;
  /** 保存时显式清空已存密钥。 */
  clearApiKey?: boolean;
  authMode?: WebSearchAuthMode;
  authHeaderName?: string;
  defaultMaxResults?: number;
  searchDepth?: "basic" | "advanced";
  includeAnswer?: boolean;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

/** 进程内内置 MCP 类型标识。 */
export type BuiltinMcpKind = "web_search";

/** W14：工具与 MCP 仓库条目（落 ~/.calcite/agent/tools-mcp.json，0600）。 */
export interface McpServerConfig {
  id: string;
  name: string;
  transport: "stdio" | "http" | "sse" | "builtin";
  builtinKind?: BuiltinMcpKind;
  webSearch?: WebSearchMcpConfig;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  description?: string;
  /** 给人类看的服务器级备注（仅 UI 展示）。 */
  humanNote?: string;
  /** 按工具名保存的双通道覆写（humanNote 给人类看，aiPrompt 给模型看）。 */
  toolOverrides?: Record<string, ToolMetadataOverride>;
  enabled: boolean;
  cachedTools?: McpToolInfo[];
  lastCheckedAt?: number;
  lastStatus?: "ok" | "error";
  lastError?: string;
}

/** CLI 应用工具套件中的单个声明/探测子命令规范。 */
export interface CliToolCommandSpec {
  /** 子命令/工具标识（如 "render" / "convert" / "status"）。 */
  name: string;
  /** 简短说明（人类摘要 / 默认描述）。 */
  description?: string;
  /** 固定前置子命令参数（如 ["render", "--json"]）。 */
  subcommandArgs?: string[];
  /** 给模型看的用法与参数示例。 */
  usage?: string;
  /** 标记为只读安全命令（toolMode=readonly 时保留）。 */
  readOnly?: boolean;
  /** 给人类看的自定义备注（仅 UI 展示，0 Token）。 */
  humanNote?: string;
  /** 给 AI 模型看的自定义提示词覆写。 */
  aiPromptOverride?: string;
  /** 生效的 AI 提示词（由注册表拼装下发）。 */
  effectiveAiPrompt?: string;
  /** 估算 Token 数。 */
  estimatedTokens?: number;
}

/** 应用 CLI 工具套件条目（与 MCP 服务器平级落盘于 ~/.calcite/agent/tools-mcp.json，可被任意节点并发装载）。 */
export interface CliToolKitConfig {
  id: string;
  /** 套件名称（如 "FFmpeg 音视频套件" / "Blender CLI" / "GIMP CLI-Anything"）。 */
  name: string;
  /** 所属套件分类（如 "音视频" / "图像设计" / "办公文档" / "开发工具"）。 */
  category?: string;
  /** 可执行命令名或绝对路径（如 "ffmpeg" / "python" / "cli-anything-gimp"）。 */
  command: string;
  /** 每次执行固定前置参数（如 ["-m", "cli_anything_gimp"]）。 */
  baseArgs?: string[];
  /** 可选默认工作目录（缺省取当前运行节点工作区 cwd）。 */
  cwd?: string;
  /** 可选环境变量（严禁在只读摘要中泄漏）。 */
  env?: Record<string, string>;
  /** 关联的本机应用安装路径或源码路径（供助手协助分析与构建 CLI Harness）。 */
  appPath?: string;
  /** 套件简介。 */
  description?: string;
  /** 人类备注（仅 UI 展示，不注入模型）。 */
  humanNote?: string;
  /** AI 操作规范 / SKILL.md 摘要（注入挂载该套件的节点工具描述）。 */
  skillPrompt?: string;
  /** 若 CLI 支持结构化输出，指定 JSON 标志（如 "--json"）。 */
  jsonFlag?: string;
  /** 单次命令超时（毫秒，默认 60000，上限 300000）。 */
  timeoutMs?: number;
  /** 禁止的高危参数片段黑名单。 */
  forbiddenArgs?: string[];
  /** 是否暴露受控通用执行工具 cli__<id>__run（默认 true）。 */
  allowFreeArgs?: boolean;
  /** 声明或探测发现的子命令工具列表。 */
  commands?: CliToolCommandSpec[];
  /** 按子命令名保存的双通道元数据覆写。 */
  toolOverrides?: Record<string, ToolMetadataOverride>;
  /** 来源：manual（手动加入）/ assistant（助手协助构建）/ cli-anything（外部导入）。 */
  source?: "manual" | "assistant" | "cli-anything";
  enabled: boolean;
  lastCheckedAt?: number;
  lastStatus?: "ok" | "error";
  lastVersion?: string;
  lastHelpExcerpt?: string;
  lastError?: string;
}


// ═══════════════════════════════════════════════════════════
// Wave 3 · 内置 Pi Provider / 模型目录与默认路由（W3-1/W3-2）
// ═══════════════════════════════════════════════════════════

export type CustomProviderApi =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export interface CustomModelInput {
  id: string;
  name?: string;
  reasoning?: boolean;
  /** W7-1：输入模态；缺省视为 ["text", "image"]（方便中转站多模态测试）。 */
  input?: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
  cacheReadCostPerMillion?: number;
}

export interface UpsertCustomProviderInput {
  providerId: string;
  name: string;
  api: CustomProviderApi;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  models: CustomModelInput[];
}

export interface ProviderSummary {
  id: string;
  name: string;
  kind: "builtin" | "custom";
  api?: string;
  baseUrl?: string;
  configured: boolean;
  authSource?: "stored" | "runtime" | "environment" | "fallback" | "models_json_key" | "models_json_command";
  /** 当前生效凭证类型：API Key 或 OAuth 账号订阅。 */
  authType?: "api_key" | "oauth";
  /** 是否支持 API Key 认证。 */
  supportsApiKey?: boolean;
  /** 是否支持 OAuth 账号订阅登录。 */
  supportsOAuth?: boolean;
  /** OAuth 订阅渠道展示标签（如 "OpenAI (ChatGPT Plus/Pro)"）。 */
  oauthLabel?: string;
  /** 是否属于订阅账号渠道。 */
  isSubscription?: boolean;
  /** 脱敏账号/项目提示（如 `acct_***1234` 或 `project: my-proj`）。 */
  accountHint?: string;
  keyMask?: string;
  modelCount: number;
  sampleModelIds: string[];
  featured: boolean;
}

export interface ModelCatalogItem {
  providerId: string;
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  configured: boolean;
  /** W7-1：输入模态（Vision 能力标注）。 */
  input?: Array<"text" | "image">;
  /**
   * CH-C（C-P2-01）：该模型单次图像请求最多可生成的张数。
   * 缺省 = 未知模型，不设上限；目前 `OpenMOSS-Team/MOSS-Image` 声明为 1。
   */
  maxImagesPerRequest?: number;
  /**
   * 自动分类：家族 / 世代 / 档位 / 模态 / 状态（推荐、当前、预览、较旧、已弃用）/ 能力标签。
   * 由 daemon 在整个内置注册表上做世代对比后写入；用户在设置页的手动标注优先于它。
   */
  classification?: ModelClassificationView;
}

export interface ModelDefaultsConfig {
  schemaVersion: 1;
  defaultProviderId?: string;
  defaultModelId?: string;
  copilotProviderId?: string;
  copilotModelId?: string;
  thinkingLevel?: "off" | "low" | "medium" | "high";
}

export interface ConnectionTestResult {
  ok: boolean;
  providerId: string;
  modelId: string;
  latencyMs: number;
  replyPreview?: string;
  error?: string;
  /** 本次连通测试实际使用的网络链路。 */
  routeUsed?: "direct" | "proxy";
  /** 若走代理，脱敏后的代理地址（不含凭据）。 */
  proxyUrl?: string;
  /** 链路决策原因。 */
  routeReason?: string;
}

// ═══════════════════════════════════════════════════════════
// 账号订阅渠道（ChatGPT / Gemini / Claude）与网络代理智能分流
// ═══════════════════════════════════════════════════════════

export interface AccountChannelAuthMethod {
  id: string;
  kind: "oauth_browser" | "oauth_device" | "oauth_copy_code" | "cli_import" | "token_paste" | "api_key";
  labelZh: string;
  labelEn: string;
  descriptionZh: string;
  descriptionEn: string;
  /** 对应底层 providerId（如 ChatGPT 的 codex 与 openai，或 Gemini 的 cli 与 google）。 */
  providerId: string;
  /** 传给 model.oauth_start 的 method 字段（仅 OAuth 类）。 */
  oauthMethod?: string;
  /** 可选外部获取/授权指南链接。 */
  guideUrl?: string;
}

export interface CliAuthDetection {
  providerId: string;
  available: boolean;
  sourceLabel: string;
  sourcePath: string;
  hint?: string;
}

export interface AccountChannelInfo {
  /** 渠道分组 ID：`chatgpt` | `gemini` | `claude`。 */
  id: "chatgpt" | "gemini" | "claude";
  titleZh: string;
  titleEn: string;
  tierLabelZh: string;
  tierLabelEn: string;
  summaryZh: string;
  summaryEn: string;
  /** 主订阅 providerId（用于登录态/测速/快速跳转）。 */
  primaryProviderId: string;
  /** 关联的所有 providerId（如 ChatGPT 关联 openai-codex + openai）。 */
  relatedProviderIds: string[];
  configured: boolean;
  authType?: "api_key" | "oauth";
  accountHint?: string;
  /** 订阅对应的代表性模型列表（来源于实时 ModelRuntime 目录）。 */
  models: Array<{
    providerId: string;
    id: string;
    name: string;
    contextWindow: number;
    reasoning: boolean;
  }>;
  /** 支持的认证与获取方式。 */
  methods: AccountChannelAuthMethod[];
  /** 获取步骤说明（双语）。 */
  acquisitionStepsZh: string[];
  acquisitionStepsEn: string[];
  /** 本机 CLI 登录态探测（绝不含明文 token）。 */
  cliDetection?: CliAuthDetection;
}

export interface OAuthLoginPromptSnapshot {
  type: "text" | "secret" | "select" | "manual_code";
  message: string;
  placeholder?: string;
  options?: Array<{ id: string; label: string; description?: string }>;
}

export interface OAuthLoginSessionSnapshot {
  sessionId: string;
  providerId: string;
  status: "pending" | "waiting_auth" | "waiting_input" | "exchanging" | "succeeded" | "failed" | "cancelled";
  authUrl?: string;
  instructions?: string;
  deviceCode?: {
    userCode: string;
    verificationUri: string;
    intervalSeconds?: number;
    expiresInSeconds?: number;
  };
  pendingPrompt?: OAuthLoginPromptSnapshot;
  statusMessage?: string;
  error?: string;
  accountHint?: string;
  startedAt: number;
  updatedAt: number;
}

export type ProxyGlobalMode = "smart" | "system" | "custom" | "builtin" | "direct";
export type ChannelRouteMode = "auto" | "direct" | "proxy";

export interface ProxyScopeConfig {
  /** 模型对话、Agent 执行、媒体生成与订阅 OAuth（Daemon 内 fetch）。 */
  models: boolean;
  /** 内置浏览器（仅限 Electron WebView 独立分区 persist:calcite-browser）。 */
  browser: boolean;
  /** 内置工作区终端（注入本地回环网关环境变量）。 */
  terminal: boolean;
  /** 工作流脚本节点、Agent bash 工具与本地 stdio MCP 子进程。 */
  scripts: boolean;
}

export interface HostTunSnapshot {
  /** 宿主机是否检测到活跃 TUN 虚拟网卡（如 v2rayN TUN / Clash TUN / Wintun）。 */
  active: boolean;
  /** 命中的虚拟网卡名称列表。 */
  interfaces: string[];
  detectedAt: number;
  detail?: string;
}

export interface LocalProxyGatewaySnapshot {
  running: boolean;
  /** 仅本机回环地址，例如 `http://127.0.0.1:54321`（绝不监听 0.0.0.0）。 */
  url?: string;
  port?: number;
  error?: string;
}

export interface BuiltinTunnelCoreStatus {
  installed: boolean;
  binaryPath?: string;
  source?: "managed" | "custom" | "detected";
  version?: string;
  running: boolean;
  /** 内置核心监听的回环上游代理地址（已脱敏）。 */
  proxyUrl?: string;
  /** 因检测到本机活跃 TUN 且开启了自动退让，内置核心已暂挂避免双层套娃。 */
  yieldedByTun: boolean;
  error?: string;
  /** 自动扫描发现的本机候选核心路径（如 v2rayN bin/mihomo/mihomo.exe）。 */
  detectedCandidates?: string[];
}

export interface ProxySubscriptionSummary {
  id: string;
  name: string;
  /** 脱敏后的订阅链接（隐藏 token/query 参数）。 */
  urlMasked: string;
  nodeCount: number;
  updatedAt?: number;
  lastError?: string;
  format?: "clash_yaml" | "uri_list";
}

export interface ProxyTunnelNode {
  name: string;
  type: string;
  server?: string;
  port?: number;
  subscriptionId: string;
  latencyMs?: number;
  reachable?: boolean;
  testedAt?: number;
}

export interface BuiltinTunnelState {
  core: BuiltinTunnelCoreStatus;
  subscriptions: ProxySubscriptionSummary[];
  activeSubscriptionId?: string;
  nodes: ProxyTunnelNode[];
  activeNodeName?: string;
  selectionMode: "manual" | "auto_fastest";
}

export interface NetworkProxyRule {
  /** providerId（如 `openai`）或 `providerId/modelId`（如 `openrouter/claude-sonnet-4-6`）或域名（如 `*.googleapis.com`）。 */
  target: string;
  scope: "provider" | "model" | "host";
  route: ChannelRouteMode;
  note?: string;
  updatedAt: number;
}

export interface SystemProxySnapshot {
  enabled: boolean;
  proxyUrl?: string;
  httpProxy?: string;
  httpsProxy?: string;
  socksProxy?: string;
  bypassList: string[];
  pacUrl?: string;
  source: "windows_registry" | "env" | "macos_scutil" | "manual" | "none";
  detectedAt: number;
  error?: string;
}

export interface SpeedProbeRouteResult {
  reachable: boolean;
  latencyMs?: number;
  statusCode?: number;
  error?: string;
}

export interface ChannelSpeedProbeResult {
  providerId: string;
  modelId?: string;
  endpointUrl: string;
  host: string;
  probedAt: number;
  direct: SpeedProbeRouteResult;
  proxy?: SpeedProbeRouteResult;
  recommendedRoute: "direct" | "proxy";
  reason: string;
}

export interface NetworkProxyConfig {
  schemaVersion: 1;
  followSystemProxy: boolean;
  mode: ProxyGlobalMode;
  customProxyUrl?: string;
  bypassHosts: string[];
  rules: NetworkProxyRule[];
  smartLatencyDeltaMs: number;
  probeCache: Record<string, ChannelSpeedProbeResult>;
  /** 应用级内部作用域开关（默认全开；严格不包含外部桌面应用操控 CUA）。 */
  scopes?: ProxyScopeConfig;
  /** 检测到本机已开 TUN（如 v2rayN TUN / Clash TUN）时自动退让防套娃，默认 true。 */
  autoYieldOnTun?: boolean;
  /** 内置代理模式是否同步启用国内外智能分流（国内渠道直连、海外走内置隧道），默认 true。 */
  builtinSmartRouting?: boolean;
  /** 可选：用户手动指定的外置代理核心路径（如借用本机 v2rayN 的 mihomo.exe）。 */
  builtinCorePath?: string;
}

export interface EffectiveChannelRoute {
  providerId: string;
  providerName: string;
  endpointUrl?: string;
  host?: string;
  /** 手动规则（无手动覆盖时为 auto）。 */
  manualRoute: ChannelRouteMode;
  /** 当前最终生效的链路。 */
  effectiveRoute: "direct" | "proxy";
  /** 最终使用的代理地址（脱敏，直连时为空）。 */
  proxyUrl?: string;
  /** 决策来源标签。 */
  decisionSource:
    | "local_bypass"
    | "manual_model_rule"
    | "manual_provider_rule"
    | "manual_host_rule"
    | "global_direct"
    | "global_proxy"
    | "smart_probe"
    | "smart_domestic_direct"
    | "smart_overseas_proxy"
    | "tun_yield_direct"
    | "no_active_proxy";
  /** 可读原因说明。 */
  reason: string;
  /** 最近一次双路测速结果（如有）。 */
  probe?: ChannelSpeedProbeResult;
}

export interface NetworkProxyState {
  config: NetworkProxyConfig;
  systemProxy: SystemProxySnapshot;
  /** 当前活跃可用上游代理地址（考虑模式 / 内置隧道 / 系统代理 / 自定义代理，已脱敏）。 */
  activeProxyUrl?: string;
  /** 各主要/已配置提供商的实时生效分流状态。 */
  channels: EffectiveChannelRoute[];
  /** 宿主机 TUN 虚拟网卡冲突探测结果。 */
  tun?: HostTunSnapshot;
  /** 方解石应用级本地回环转发网关状态（供内置终端 / 浏览器 / 脚本统一接入）。 */
  gateway?: LocalProxyGatewaySnapshot;
  /** 内置订阅代理核心与节点状态（需加装外置组件 mihomo）。 */
  builtinTunnel?: BuiltinTunnelState;
}
