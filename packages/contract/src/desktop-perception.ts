/**
 * @calcite/contract —— 持续视觉感知与动作反馈闭环契约（纯类型，零运行时依赖）。
 *
 * 对应设计文档：docs/desktop-perception-and-environments/00-architecture-and-contracts.md
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type FrameStability = "changing" | "stable" | "unknown";

export type CaptureSourceKind =
  | "window-print"
  | "window-screen"
  | "virtual-screen"
  | "region-crop"
  | "browser"
  | "app-rpc"
  | "remote";

export type DesktopUiPattern = "invoke" | "value" | "selection" | "toggle";

export interface DesktopFrameWindowMeta {
  handle: string;
  title: string;
  processName: string;
  processId: number;
  isForeground: boolean;
  isMinimized: boolean;
}

export interface DesktopFrameImageMeta {
  /** 图像像素宽度（已缩放/裁剪后的实际像素）。 */
  width: number;
  /** 图像像素高度。 */
  height: number;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  /** 落盘后的工作区相对 Artifact URI（供审计与回看）。 */
  artifactUri?: string;
  sizeBytes?: number;
}

export interface DesktopUiElementSummary {
  /** 本帧内稳定短引用 ID（如 "e1", "e12"），供 desktop_click_element 直接引用。 */
  id: string;
  role: string;
  name: string;
  automationId?: string;
  /** 相对于本帧图像的边界框。 */
  bounds: Rect;
  /** 屏幕绝对边界框。 */
  screenBounds: Rect;
  enabled: boolean;
  /** 支持的无焦点后台控件模式。 */
  patterns?: DesktopUiPattern[];
}

/**
 * 视觉帧完整时空与坐标映射元数据；
 * 图像二进制字节由 FrameBuffer 单独持有，避免元数据序列化膨胀。
 */
export interface DesktopFrame {
  frameId: string;
  envId: string;
  sessionId: string;
  capturedAt: number;
  captureSource: CaptureSourceKind;
  window?: DesktopFrameWindowMeta;
  /** 本帧在目标桌面/显示器坐标系中的物理矩形（用于精确坐标反算）。 */
  bounds: Rect;
  /** 若本帧为局部放大观测，记录其相对于父帧的裁剪区域与放大倍率。 */
  regionOf?: {
    parentFrameId: string;
    cropRect: Rect;
    zoom: number;
  };
  /** 目标显示器的 DPI 缩放比（如 1.0 / 1.25 / 1.5 / 2.0）。 */
  displayScale: number;
  image: DesktopFrameImageMeta;
  /** 32×18 灰度块快速内容签名。 */
  contentHash: string;
  /** 32×18 灰度均值网格（长度 576，供本地差异比较，可选省略以减小传输体积）。 */
  lumaGrid?: number[];
  stability: FrameStability;
  /** 相对上一参考帧发生显著变化的矩形区域列表（坐标相对于本帧图像）。 */
  changedRegions: Rect[];
  /** 变化像素块占比（0..1）。 */
  changeRatio: number;
  /** 可选：与本帧同步采集的 UIA / DOM 交互控件摘要。 */
  elements?: DesktopUiElementSummary[];
}

export interface StabilityWaitOptions {
  /** 动作执行后首次采样延迟（默认 100ms）。 */
  initialDelayMs?: number;
  /** 活跃轮询间隔（默认 150ms）。 */
  pollIntervalMs?: number;
  /** 连续多少帧无显著变化视为稳定（默认 3）。 */
  stableFramesRequired?: number;
  /** 至少持续稳定的时间（默认 300ms）。 */
  minStableDurationMs?: number;
  /** 等待超时（默认 3000ms；长任务由 Agent 指定）。 */
  timeoutMs?: number;
  /** 是否要求先观察到一次变化再等待稳定（wait_for_change 为 true）。 */
  requireChangeFirst?: boolean;
  /** 忽略变化占比阈值（默认 0.002，用于屏蔽光标闪烁与时钟）。 */
  minChangeRatio?: number;
  /** 目标窗口标题/句柄（严格约束捕获范围）。 */
  windowTitle?: string;
}

export interface DesktopVisualDiffReport {
  frameIdA: string;
  frameIdB: string;
  changed: boolean;
  changeRatio: number;
  changedBlocks: number;
  totalBlocks: number;
  changedRegions: Rect[];
  windowChanged: boolean;
}

/**
 * 严格区分三类状态：
 * 1. actionExecuted：底层输入确实已执行；
 * 2. visualChanged / stability：本地感知层观测到的画面变化与稳定状态；
 * 3. 目标是否达成：交由模型结合返回的最新画面自行判断。
 */
export interface ActionFeedbackResult {
  ok: boolean;
  actionExecuted: boolean;
  envId: string;
  tool: string;
  beforeFrameId?: string;
  afterFrameId?: string;
  visualChanged: boolean;
  changeRatio: number;
  changedRegions: Rect[];
  stability: FrameStability;
  windowChanged: boolean;
  timedOut?: boolean;
  pausedByUserMouse?: boolean;
  staleFrameRejected?: boolean;
  usedUiaPattern?: DesktopUiPattern;
  mappedPoint?: { x: number; y: number };
  elapsedMs: number;
  error?: string;
  message?: string;
}

export interface VisualHistoryEntry {
  seq: number;
  timestamp: number;
  envId: string;
  tool: string;
  summary: string;
  beforeFrameId?: string;
  afterFrameId?: string;
  visualChanged: boolean;
  changeRatio: number;
  changedRegions: Rect[];
  stability: FrameStability;
  ok: boolean;
  error?: string;
}

/** 扩展截屏结果（供原生驱动与 EnvironmentProvider 返回完整坐标与差异元数据）。 */
export interface DesktopScreenshotExResult {
  ok?: boolean;
  error?: string;
  base64: string;
  width: number;
  height: number;
  mimeType?: "image/png" | "image/jpeg" | "image/webp";
  bounds: Rect;
  displayScale: number;
  captureSource: CaptureSourceKind;
  window?: DesktopFrameWindowMeta;
  activeWindow?: string;
  contentHash?: string;
  lumaGrid?: number[];
  changedRegions?: Rect[];
  changeRatio?: number;
  stability?: FrameStability;
  timedOut?: boolean;
  elapsedMs?: number;
}
