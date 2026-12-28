/**
 * @calcite/contract —— 统一执行环境管理层契约（Execution Environment Manager）。
 *
 * 对应设计文档：docs/desktop-perception-and-environments/00-architecture-and-contracts.md & 02-multi-environment-isolation.md
 *
 * 设计铁律：
 * - 上层 Agent 无需关心底层是宿主机窗口、隔离 BrowserContext、应用 RPC、Docker 还是 Hyper-V VM；
 * - 通过 `inputLockKey` 统一串行与真并行调度（同键串行互斥，异键天然并发）；
 * - 通过 `authorizedObservers` 实现监督 Agent 只读共享观测而不抢占输入租约。
 */
import type {
  ActionFeedbackResult,
  DesktopFrame,
  DesktopVisualDiffReport,
  StabilityWaitOptions,
  VisualHistoryEntry,
} from "./desktop-perception.ts";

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
  /** 当前摘要状态（供运行室监视中心展示）。 */
  currentActivity?: string;
  latestFrameId?: string;
  latestArtifactUri?: string;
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

export type DesktopEnvironmentAction =
  | {
      type: "click";
      frameId?: string;
      x: number;
      y: number;
      button?: "left" | "right" | "middle";
      clicks?: number;
      windowTitle?: string;
      allowStaleFrame?: boolean;
      stability?: StabilityWaitOptions;
    }
  | {
      type: "click_element";
      frameId: string;
      elementId: string;
      button?: "left" | "right" | "middle";
      clicks?: number;
      allowStaleFrame?: boolean;
      stability?: StabilityWaitOptions;
    }
  | {
      type: "type";
      text: string;
      frameId?: string;
      elementId?: string;
      pressEnter?: boolean;
      windowTitle?: string;
      stability?: StabilityWaitOptions;
    }
  | {
      type: "hotkey";
      keys: string[];
      frameId?: string;
      windowTitle?: string;
      stability?: StabilityWaitOptions;
    }
  | {
      type: "drag";
      frameId?: string;
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      durationMs?: number;
      windowTitle?: string;
      allowStaleFrame?: boolean;
      stability?: StabilityWaitOptions;
    }
  | {
      type: "scroll";
      delta: number;
      frameId?: string;
      x?: number;
      y?: number;
      windowTitle?: string;
      stability?: StabilityWaitOptions;
    }
  | {
      type: "focus_window";
      query: string;
      stability?: StabilityWaitOptions;
    }
  | {
      type: "navigate";
      url: string;
      stability?: StabilityWaitOptions;
    };

export interface EnvironmentObserveResult {
  frame: DesktopFrame;
  imageBase64: string;
}

export interface EnvironmentExecuteResult {
  feedback: ActionFeedbackResult;
  afterFrame?: DesktopFrame;
  afterImageBase64?: string;
}

export interface EnvironmentWaitResult {
  matched: boolean;
  timedOut: boolean;
  elapsedMs: number;
  frame?: DesktopFrame;
  imageBase64?: string;
}

export interface ExecutionEnvironment {
  readonly descriptor: EnvironmentDescriptor;
  start(): Promise<void>;
  observe(opts?: {
    windowTitle?: string;
    includeElements?: boolean;
    maxElements?: number;
    maxDepth?: number;
  }): Promise<EnvironmentObserveResult>;
  inspectRegion(opts: {
    frameId: string;
    x: number;
    y: number;
    width: number;
    height: number;
    zoom?: number;
  }): Promise<EnvironmentObserveResult>;
  compareFrames(frameIdA: string, frameIdB: string): Promise<DesktopVisualDiffReport | null>;
  execute(action: DesktopEnvironmentAction): Promise<EnvironmentExecuteResult>;
  waitFor(opts: {
    mode: "change" | "stable" | "element" | "window";
    query?: string;
    baselineFrameId?: string;
    stability?: StabilityWaitOptions;
  }): Promise<EnvironmentWaitResult>;
  recallFrame(frameId: string): Promise<EnvironmentObserveResult | null>;
  getHistory(limit?: number): VisualHistoryEntry[];
  getLatestFrame(): DesktopFrame | null;
  pause(reason?: string): Promise<void>;
  resume(): Promise<void>;
  enterTakeover(reason?: string): Promise<void>;
  releaseTakeover(): Promise<void>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
}

export interface CreateEnvironmentRequest {
  id?: string;
  name?: string;
  kind: ExecutionEnvironmentKind;
  ownerAgentId?: string;
  runId?: string;
  workspaceDir?: string;
  windowScope?: string;
  authorizedObservers?: string[];
  initialUrl?: string;
  cookiePolicy?: "persistent" | "session" | "incognito";
  limits?: EnvironmentResourceLimits;
}

export interface EnvironmentProvider {
  readonly kind: ExecutionEnvironmentKind;
  create(req: CreateEnvironmentRequest): Promise<ExecutionEnvironment>;
}

export interface EnvironmentSnapshotSummary {
  descriptor: EnvironmentDescriptor;
  activeLease?: EnvironmentLease;
  waitingLeasesCount: number;
  frameCount: number;
  historyCount: number;
  latestFrame?: DesktopFrame;
}
