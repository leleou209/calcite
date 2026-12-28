# 00 · 总体架构与核心契约

本文定义方解石「执行环境管理层」与「持续视觉感知控制层」的总体分层架构、公共 TypeScript 契约，以及与现网 `DesktopBridge`、`BrowserBridge` 和 `apps/daemon/src/bootstrap.ts` 的兼容接入方案。

---

## 一、六层感知控制 + 执行环境总览

```mermaid
flowchart TB
  Sup["监督 Agent（只读观测 / 验收）"] --> EEM["执行环境管理器 ExecutionEnvironmentManager"]
  Act["执行 Agent（开发 / 美术 / 测试 / 操机）"] --> Pi["Pi 1.10.0 Agent Loop（含视觉记忆裁剪）"]
  Pi <--> Model["多模态决策模型（DeepSeek V4.1 Flash 等）"]
  Pi <--> Tools["统一工具层（desktop_* / browser_* / env_*）"]
  Tools --> EEM

  EEM --> Lease["按 inputLockKey 租约调度"]
  EEM --> Budget["资源预算与生命周期管理"]
  EEM --> Obs["授权观察者总线（Frame / History 共享）"]

  EEM --> Env1["Env 01 · HostDesktopProvider"]
  EEM --> Env2["Env 02 · BrowserContextProvider"]
  EEM --> Env3["Env 03 · ApplicationInstanceProvider"]
  EEM --> Env4["Env 04 · Docker / Hyper-V / Remote Provider"]

  Env1 --> P1["PerceptionService 01（FrameBuffer + Diff + Stability）"]
  Env2 --> P2["PerceptionService 02（独立页面视觉帧）"]
```

### 六大职责分层

| 层级 | 职责 | 技术落点 |
|---|---|---|
| **1. 智能决策层** | 看图、空间定位、规划、动作纠错与目标达成判断 | DeepSeek V4.1 Flash（及任意支持 `image` 输入的模型） |
| **2. Agent 运行层** | 工具循环、上下文管理、旧视觉帧无损裁剪 | 现有 Pi 1.10.0 (`@earendil-works/pi-coding-agent` / `pi-ai`) |
| **3. 统一工具层** | 向模型暴露环境绑定的感知 / 动作 / 等待工具，直接返回 `ImageContent` | `packages/node-agent/src/desktop-tools.ts` |
| **4. 执行环境管理层** | 环境创建/派生/销毁、能力声明、按 `inputLockKey` 租约分配、观测权限控制 | `packages/contract/src/execution-environment.ts`、`apps/daemon/src/execution-environment-manager.ts` |
| **5. 持续视觉感知层** | 窗口捕获、UIA 控件树、C# 内存级差异与稳定检测、坐标换算、局部高清放大、帧缓存 | `packages/node-agent/src/desktop/*` + `desktop-driver.ts` |
| **6. 动作执行与驱动层** | 鼠标键盘、UIA Control Patterns、窗口管理、BrowserContext、应用 RPC、容器/VM Worker | 各 `EnvironmentProvider` 实现 |

---

## 二、核心公共契约（`packages/contract/src/`）

所有公共类型统一收敛在两个新增契约文件中，并在 `packages/contract/src/index.ts` 导出，避免调用方各自发明同义字段：
- `packages/contract/src/desktop-perception.ts`（帧、差异、稳定、定位与视觉记忆契约）
- `packages/contract/src/execution-environment.ts`（执行环境、能力声明、租约与提供者契约）

### 2.1 持续视觉感知契约（`desktop-perception.ts`）

```ts
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type FrameStability = "changing" | "stable" | "unknown";

export type CaptureSourceKind = "window-print" | "window-screen" | "virtual-screen" | "region-crop" | "browser" | "app-rpc" | "remote";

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

/**
 * 每一帧画面必须携带完整时空与坐标映射元数据；
 * 原始图像字节（Buffer / base64）由 FrameBuffer 单独持有，避免元数据序列化膨胀。
 */
export interface DesktopFrame {
  frameId: string;
  envId: string;
  sessionId: string;
  capturedAt: number;
  captureSource: CaptureSourceKind;
  window?: DesktopFrameWindowMeta;
  /** 本帧在目标桌面/显示器坐标系中的物理逻辑矩形（用于精确坐标反算）。 */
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
  /** 32×18 灰度块快速内容签名（供本地 O(1) 变更检测）。 */
  contentHash: string;
  stability: FrameStability;
  /** 相对上一参考帧发生显著变化的矩形区域列表（坐标相对于本帧图像）。 */
  changedRegions: Rect[];
  /** 变化像素块占比（0..1）。 */
  changeRatio: number;
  /** 可选：与本帧同步采集的 UIA / DOM 交互控件摘要。 */
  elements?: DesktopUiElementSummary[];
}

export interface DesktopUiElementSummary {
  /** 本帧内稳定的短引用 ID（如 "e1", "e12"），供 desktop_click_element 直接引用。 */
  id: string;
  role: string;
  name: string;
  automationId?: string;
  /** 相对于本帧图像的边界框。 */
  bounds: Rect;
  /** 屏幕绝对边界框。 */
  screenBounds: Rect;
  enabled: boolean;
  /** 支持的后台无焦点操作模式（Invoke / Value / Selection / Toggle）。 */
  patterns?: Array<"invoke" | "value" | "selection" | "toggle">;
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
  /** 是否要求先观察到一次变化再等待稳定（默认 false，仅在 wait_for_change 为 true）。 */
  requireChangeFirst?: boolean;
  /** 忽略变化占比阈值（默认 0.002，用于屏蔽光标闪烁与时钟）。 */
  minChangeRatio?: number;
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
  elapsedMs: number;
  error?: string;
  message?: string;
}
```

### 2.2 执行环境契约（`execution-environment.ts`）

```ts
export type ExecutionEnvironmentKind =
  | "host"
  | "application"
  | "browser"
  | "hidden-desktop"
  | "container"
  | "virtual-machine"
  | "remote";

export type ExecutionEnvironmentStatus =
  | "creating"
  | "ready"
  | "running"
  | "paused"
  | "takeover"
  | "stopping"
  | "disposed"
  | "error";

export interface EnvironmentCapabilities {
  screenshot: boolean;
  backgroundCapture: boolean;
  backgroundInput: boolean;
  /** 是否拥有不与宿主机用户鼠标/键盘冲突的独立输入通道。 */
  independentInput: boolean;
  accessibilityTree: boolean;
  terminal: boolean;
  filesystem: boolean;
  gpu: boolean;
  snapshot: boolean;
}

export interface EnvironmentResourceLimits {
  maxMemoryMb?: number;
  maxCpuCores?: number;
  maxStepsPerRun?: number;
  autoCleanupOnDispose?: boolean;
}

export interface EnvironmentDescriptor {
  id: string;
  name: string;
  kind: ExecutionEnvironmentKind;
  status: ExecutionEnvironmentStatus;
  /**
   * 输入互斥资源键：
   * - 宿主机物理键鼠共享 "host:win32-input"（多 Agent 自动串行排队）；
   * - 独立 BrowserContext / Container / VM / App-RPC 使用 "env:<envId>"（天然真并行）。
   */
  inputLockKey: string;
  capabilities: EnvironmentCapabilities;
  /** 绑定归属（运行 ID / 节点 UID / 指挥官 ID）。 */
  ownerAgentId?: string;
  runId?: string;
  workspaceDir?: string;
  /** 窗口作用域锁（宿主机或应用环境适用）。 */
  windowScope?: string;
  /** 允许只读观察本环境画面的监督者 ID 集合。 */
  authorizedObservers: string[];
  createdAt: number;
  updatedAt: number;
  lastError?: string;
}

export interface EnvironmentLease {
  leaseId: string;
  envId: string;
  inputLockKey: string;
  holderAgentId: string;
  mode: "write" | "observe";
  acquiredAt: number;
  expiresAt: number;
}

export interface ExecutionEnvironment {
  readonly descriptor: EnvironmentDescriptor;
  start(): Promise<void>;
  observe(opts?: {
    windowTitle?: string;
    includeElements?: boolean;
    maxElements?: number;
  }): Promise<{ frame: DesktopFrame; imageBase64: string }>;
  inspectRegion(opts: {
    frameId: string;
    x: number;
    y: number;
    width: number;
    height: number;
    zoom?: number;
  }): Promise<{ frame: DesktopFrame; imageBase64: string }>;
  execute(action: DesktopEnvironmentAction): Promise<{
    feedback: ActionFeedbackResult;
    afterFrame?: DesktopFrame;
    afterImageBase64?: string;
  }>;
  waitFor(opts: {
    mode: "change" | "stable" | "element" | "window";
    query?: string;
    baselineFrameId?: string;
    stability?: StabilityWaitOptions;
  }): Promise<{
    matched: boolean;
    timedOut: boolean;
    elapsedMs: number;
    frame?: DesktopFrame;
    imageBase64?: string;
  }>;
  recallFrame(frameId: string): Promise<{ frame: DesktopFrame; imageBase64: string } | null>;
  pause(reason?: string): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
}
```

---

## 三、与现有代码的兼容与演进边界

### 3.1 保留现有 `DesktopBridge` 与 `BrowserBridge` 零破坏兼容
- 现有 [v2-types.ts](../../packages/contract/src/v2-types.ts) 中的 `DesktopBridge` 保持向后兼容，仅以**可选扩展方法**方式平滑增强（如 `screenshotEx`、`waitForStableCapture`、`cropRegion`、`invokeElement`、`getCursorState`）；旧测试与非 Windows 降级桩零破坏。
- `HostDesktopProvider` 直接包装现有 `createWindowsDesktopDriver`，把单机桌面能力无缝接入 `ExecutionEnvironment`。
- `BrowserContextProvider` 同时支持包装现有 Electron `<webview>` `BrowserBridge`（单交互实例）以及多上下文 Playwright `BrowserContext`（并发隔离实例）。

### 3.2 与 `apps/daemon/src/bootstrap.ts` 的最小接入点
- 当前 [bootstrap.ts:209-213](../../apps/daemon/src/bootstrap.ts#L209-L213) 仅创建单个 `browserBridge` 与 `desktopDriver`。
- 在阶段二落地时，在 `bootstrap.ts` 中只增加一个轻量 `environmentManager = createExecutionEnvironmentManager(...)` 并注册默认的 `HostDesktopProvider`（复用 `desktopDriver`）和 `BrowserContextProvider`，向 `DesktopToolsContext` 注入 `environmentManager` 与默认 `envId`（未显式指定时回退到 `"host-default"`）。
- 所有现有 RPC（`desktop.status`、`desktop.emergency_stop`、`desktop.reset_stop`、`tools.update_desktop_settings`）继续工作，同时全局急停会一键广播熔断 `ExecutionEnvironmentManager` 下的全部活跃租约。

### 3.3 与「监督扩散」开发主干的并行隔离约定
- **零冲突原则**：阶段二（P0/P1）优先在新增独立目录（`packages/contract/src/desktop-perception.ts`、`packages/contract/src/execution-environment.ts`、`packages/node-agent/src/desktop/*`、`packages/node-agent/src/environment/*`）和 `desktop-driver.ts` / `desktop-tools.ts` 内完成全部能力与单元测试；
- 对监督扩散主干活跃文件（`pi-executor-v2.ts`、`run-controller.ts`、`bootstrap.ts`）仅做最小接口对接点预留，避免大面积合并冲突。
