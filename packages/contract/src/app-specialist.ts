/**
 * @calcite/contract —— 按应用分设独一专员与工单派发体系契约（App Specialist · 模式 4）。
 *
 * 设计核心：
 * - 每款受控应用独一专员（微信专员 / 网易云专员 / ZCode 专员 / 自定义专员），各自独立并发互不阻塞；
 * - 业务节点、指挥官、右侧 AI 助手均无需携带 63 项底层 CUA 工具与视觉上下文，只需通过轻量派单工具发工单；
 * - 安全守门交由专员自主判断：结合自身安全策略（允许目标/禁止动作/自定义准则）与现场读屏上下文，
 *   输出明确的结构化裁决 `executed` | `needs_confirmation` | `refused` | `failed`；
 * - 后端运行载体可插拔（本机 `host_cua` 立即就绪，预留 `wsl2_sandbox` / `docker_container` / `remote_worker`）。
 */

export type AppSpecialistBackendKind =
  | "host_cua"
  | "wsl2_sandbox"
  | "docker_container"
  | "remote_worker";

export type AppSpecialistChannelPref = "auto" | "l0_protocol" | "l1_uia" | "l2_vision";

export type AppSpecialistSafetyMode = "readonly" | "autonomous_guarded";

export type AppTicketPriority = "high" | "normal" | "low";

export type AppTicketMode = "read" | "write";

export type AppTicketStatus =
  | "queued"
  | "running"
  | "completed"
  | "needs_confirmation"
  | "refused"
  | "failed"
  | "cancelled";

export type AppTicketVerdict =
  | "executed"
  | "needs_confirmation"
  | "refused"
  | "failed";

export interface AppSpecialistSafetyPolicy {
  /** readonly：仅允许只读感知；autonomous_guarded：专员结合策略与现场自主判断放行/请示/拒绝。 */
  mode: AppSpecialistSafetyMode;
  /** 建议优先放行的目标白名单（供专员判断参考，如微信默认 ["文件传输助手"]）。 */
  allowedTargets: string[];
  /** 明确禁止的高风险行为清单（如转账、支付、删除记录、退出账号）。 */
  forbiddenActions: string[];
  /** 人类可编辑的自然语言安全与行为准则，直接注入专员上下文。 */
  customGuidance: string;
}

/** 虚拟副屏舞台与防打扰配置（解决窗口变位失灵、未启动报错与前景抢焦点打断打字）。 */
export interface AppSpecialistStageConfig {
  /** 是否在执行或托管时自动归一化窗口尺寸并停泊到舞台（默认 true）。 */
  enabled: boolean;
  /** 优先停泊到检测到的虚拟副屏 / 扩展副屏（无副屏时自动回落主屏固定尺寸归一化）。 */
  preferVirtualDisplay: boolean;
  /** 固定归一化窗口宽度（像素，默认 1280，确保肌肉记忆绝对/相对坐标永不变形）。 */
  targetWidth: number;
  /** 固定归一化窗口高度（像素，默认 800）。 */
  targetHeight: number;
  /** 未找到目标窗口且配置了 launchTarget 时自动拉起应用进程（默认 true）。 */
  autoLaunch: boolean;
  /** 前台写操作前的用户键鼠空闲礼让阈值（毫秒，默认 1500；0 表示不等待）。 */
  idleYieldMs: number;
  /** 写操作结束后自动归还前台焦点与物理鼠标光标原位（默认 true）。 */
  restoreCursorAndFocus: boolean;
}

export interface HostDisplayInfo {
  id: string;
  deviceName: string;
  friendlyName: string;
  isPrimary: boolean;
  isVirtual: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  workArea: { x: number; y: number; width: number; height: number };
}

export interface StagedWindowRecord {
  appId: string;
  hwnd: number;
  pid: number;
  title: string;
  displayId: string;
  onVirtualDisplay: boolean;
  origRect: { x: number; y: number; width: number; height: number };
  stagedRect: { x: number; y: number; width: number; height: number };
  stagedAt: number;
}

export interface AppSpecialistInteractInput {
  kind: "click" | "double_click" | "right_click" | "scroll" | "drag" | "type" | "hotkey";
  /** 窗口内归一化相对坐标 [0, 1]（彻底免疫窗口尺寸与位置变化）。 */
  rx?: number;
  ry?: number;
  /** 拖拽终点归一化相对坐标 [0, 1]（仅 drag）。 */
  toRx?: number;
  toRy?: number;
  /** 滚轮增量（仅 scroll；deltaY > 0 向下滚，deltaY < 0 向上滚）。 */
  deltaX?: number;
  deltaY?: number;
  text?: string;
  keys?: string;
}

export interface AppSpecialistInteractResult {
  ok: boolean;
  appId: string;
  kind: AppSpecialistInteractInput["kind"];
  detail: string;
  screenX?: number;
  screenY?: number;
  error?: string;
}

/** L0 合规高速直连通道配置（零鼠标、零抢焦点，优先于 UIA / 视觉控屏；仅使用合法标准接口）。 */
export interface AppSpecialistDirectBridgeConfig {
  /** 是否启用 L0 合规直连通道。 */
  enabled: boolean;
  /** 绑定的已启用 MCP Server ID 列表（专员执行工单时直接挂载其工具集）。 */
  mcpServerIds: string[];
  /** 应用在 Windows 注册表声明的 URL Scheme 协议头白名单（如 ["obsidian", "vscode", "orpheus"]）。 */
  urlSchemes: string[];
  /** 可选受限同源 HTTP/Webhook 基址（如 http://127.0.0.1:27123 或官方 Bot 接口）。 */
  httpBaseUrl?: string;
  /** 可选标准 CLI 命令名（供手册与无头调用参考）。 */
  cliCommand?: string;
  /** 补充直连用法说明（如 COM ProgID、常用 URL Scheme 模板、接口认证说明）。 */
  notes?: string;
}

export interface AppSpecialistProfile {
  /** 唯一应用专员标识（全系统及单图内独一，如 "wechat" / "netease" / "zcode"）。 */
  appId: string;
  displayName: string;
  displayNameEn: string;
  /** 目标进程/窗口匹配提示（如 "Weixin" / "cloudmusic" / "ZCode"）。 */
  processHint: string;
  /** 可选启动路径或 Windows AUMID。 */
  launchTarget?: string;
  /** 通道偏好：L1 纯后台 UIA 优先，或 L2 WGC 后台视觉。 */
  preferredChannel: AppSpecialistChannelPref;
  /** 底层运行载体（联动「设置 → 环境检测」）。 */
  backend: AppSpecialistBackendKind;
  /** 并发工单槽位数（宿主机单实例默认 1，未来隔离容器池可 >1）。 */
  concurrency: number;
  enabled: boolean;
  /** 关联的全局知识库（~/.calcite/vault）控制手册路径。 */
  manualVaultPath?: string;
  /** 关联的 CTRL 知识书 ID（~/.calcite/knowledge-library）。 */
  kbBookId?: string;
  /** 专员独立绑定的模型（允许 L2 视觉专员用多模态模型、L1 专员用轻量文本模型）。 */
  modelOverride?: {
    providerId?: string;
    modelId?: string;
  };
  safetyPolicy: AppSpecialistSafetyPolicy;
  /** 虚拟副屏舞台、自动拉起与键鼠空闲礼让配置。 */
  stage?: AppSpecialistStageConfig;
  /** L0 合规高速直连通道（MCP / URL Scheme / 授权 HTTP / CLI）。 */
  directBridge?: AppSpecialistDirectBridgeConfig;
  /** 是否内置预置专员（内置专员允许修改策略与停用，默认不误删）。 */
  builtin?: boolean;
  updatedAt: number;
}

export interface AppSpecialistTicketInput {
  appId: string;
  callerId: string;
  task: string;
  mode?: AppTicketMode;
  priority?: AppTicketPriority;
  targetHint?: string;
  /** 若上一单专员返回 needs_confirmation，用户确认后可带 confirmed=true 重新派单。 */
  confirmed?: boolean;
  timeoutMs?: number;
}

export interface AppSpecialistTicketEvidence {
  channel?: string;
  verified?: boolean;
  toolCalls?: number;
  learnedManualUpdate?: boolean;
  windowTitle?: string;
}

export interface AppSpecialistTicket {
  ticketId: string;
  appId: string;
  callerId: string;
  task: string;
  mode: AppTicketMode;
  priority: AppTicketPriority;
  targetHint?: string;
  confirmed: boolean;
  status: AppTicketStatus;
  verdict?: AppTicketVerdict;
  summary?: string;
  reasoning?: string;
  proposedAction?: string;
  evidence?: AppSpecialistTicketEvidence;
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
  costUsd?: number;
  timeoutMs?: number;
}

export interface AppSpecialistStats {
  totalTickets: number;
  executed: number;
  needsConfirmation: number;
  refused: number;
  failed: number;
  avgDurationMs: number;
}

export interface AppSpecialistRuntimeSnapshot {
  profile: AppSpecialistProfile;
  state: "idle" | "busy" | "paused" | "disabled" | "emergency_stopped";
  activeTicket?: AppSpecialistTicket;
  queuedTickets: AppSpecialistTicket[];
  recentTickets: AppSpecialistTicket[];
  lastStateSummary?: string;
  /** 若该专员窗口当前已停泊在虚拟副屏/标准舞台上，返回其停泊记录（拉回主屏或退出时自动清除）。 */
  stagedWindow?: StagedWindowRecord;
  stats: AppSpecialistStats;
}

export interface AppSpecialistObserveOptions {
  /** 快速纯画面帧模式（跳过 UIA 树遍历，仅抓原生清晰度 WGC 画面，用于实时画面流与接管刷新）。 */
  fast?: boolean;
  /** 是否请求 1:1 原生分辨率截图（默认 true，避免被底层压缩发糊）。 */
  nativeResolution?: boolean;
}

export interface AppSpecialistObserveResult {
  ok: boolean;
  appId: string;
  channel: "l1_uia" | "l2_vision" | "none";
  windowTitle?: string;
  pid?: number;
  windowId?: number;
  summaryText: string;
  imageDataUrl?: string;
  observedAt: number;
  error?: string;
}

export interface HostDiscoverableApp {
  id: string;
  name: string;
  launchTarget: string;
  source: "running" | "start_menu" | "app_paths";
  processName?: string;
  windowTitle?: string;
  exePath?: string;
  isRunning: boolean;
}

export interface AppSpecialistProbeInput {
  appId?: string;
  displayName?: string;
  launchTarget: string;
  processHint?: string;
  stageToVirtual?: boolean;
  targetWidth?: number;
  targetHeight?: number;
}

export interface AppSpecialistProbeResult {
  ok: boolean;
  launchTarget: string;
  launchedNewProcess: boolean;
  processName?: string;
  pid?: number;
  hwnd?: number;
  windowTitle?: string;
  staged?: StagedWindowRecord;
  recommendedChannel: AppSpecialistChannelPref;
  uiaNodeCount?: number;
  uiaSummary?: string;
  /** 试运行探测到的应用注册表 URL Scheme 协议头（L0 快车道候选）。 */
  discoveredUrlSchemes?: string[];
  /** 已启用 MCP 列表里自动匹配到的候选 MCP Server ID（L0 快车道候选）。 */
  matchedMcpServerIds?: string[];
  imageDataUrl?: string;
  detail: string;
  error?: string;
}

export interface AppSpecialistBootstrapManualInput {
  appId: string;
  displayName: string;
  processHint: string;
  launchTarget?: string;
  preferredChannel?: AppSpecialistChannelPref;
  windowTitle?: string;
  uiaSummary?: string;
  discoveredUrlSchemes?: string[];
  matchedMcpServerIds?: string[];
  imageDataUrl?: string;
  /** 是否允许 AI 安全点击一级导航标签遍历功能（严格禁发消息/删除/支付等写副作用，默认 true）。 */
  allowSafeExplore?: boolean;
}

export interface AppSpecialistBootstrapManualResult {
  ok: boolean;
  appId: string;
  manualVaultPath: string;
  manualMarkdown: string;
  recommendedChannel?: AppSpecialistChannelPref;
  suggestedAllowedTargets?: string[];
  suggestedForbiddenActions?: string[];
  suggestedGuidance?: string;
  muscleMemoryCount?: number;
  usedAi: boolean;
  detail: string;
  error?: string;
}

export interface AppSpecialistPort {
  listSnapshots(): AppSpecialistRuntimeSnapshot[];
  getSnapshot(appId: string): AppSpecialistRuntimeSnapshot | undefined;
  upsertProfile(input: Partial<AppSpecialistProfile> & { appId: string }): AppSpecialistProfile;
  deleteProfile(appId: string): boolean;
  dispatch(input: AppSpecialistTicketInput, signal?: AbortSignal): Promise<AppSpecialistTicket>;
  pause(appId: string): boolean;
  resume(appId: string): boolean;
  cancelTicket(ticketId: string): boolean;
  observe(appId: string, options?: AppSpecialistObserveOptions): Promise<AppSpecialistObserveResult>;
  listDisplays?(): Promise<{ displays: HostDisplayInfo[]; virtualDisplayCount: number; staleVirtualRegCount: number }>;
  stageWindow?(appId: string): Promise<{ ok: boolean; record?: StagedWindowRecord; detail: string; error?: string }>;
  unstageWindow?(appId: string): Promise<{ ok: boolean; restored: boolean; detail: string }>;
  unstageAll?(): Promise<{ restoredCount: number }>;
  interact?(appId: string, input: AppSpecialistInteractInput): Promise<AppSpecialistInteractResult>;
  vddStatus?(): Promise<{
    driverInstalled: boolean;
    driverRunning: boolean;
    installerPath?: string;
    installerAvailable: boolean;
    activeMounted: boolean;
    mountedDisplayIndex?: number;
    staleRegistryCount: number;
  }>;
  vddMount?(): Promise<{ ok: boolean; index?: number; detail: string; error?: string }>;
  vddUnmount?(): Promise<{ ok: boolean; unmounted: boolean; detail: string }>;
  vddInstall?(): Promise<{ ok: boolean; detail: string; error?: string }>;
  vddCleanRecords?(): Promise<{ ok: boolean; removedCount: number; detail: string; error?: string }>;
  discoverApps?(query?: string): Promise<{ apps: HostDiscoverableApp[] }>;
  probeLaunch?(input: AppSpecialistProbeInput): Promise<AppSpecialistProbeResult>;
  bootstrapManual?(input: AppSpecialistBootstrapManualInput): Promise<AppSpecialistBootstrapManualResult>;
}
