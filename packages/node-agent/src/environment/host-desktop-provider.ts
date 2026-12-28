/**
 * @calcite/node-agent/environment —— 宿主机桌面环境提供者（HostDesktopProvider）。
 *
 * 将现有 `DesktopBridge`（WindowsDesktopDriver 或测试桩）包装为统一的 `ExecutionEnvironment`：
 * - `inputLockKey: "host:win32-input"`：多个共享宿主机物理键鼠的 Agent 自动串行互斥；
 * - 每个实例拥有独立的 `DesktopPerceptionService`（帧缓存 + 历史）与 `ActionFeedbackRunner`；
 * - 支持 `executionVisibility` 与 `pauseOnUserMouseMove` 实时策略。
 */
import type {
  CreateEnvironmentRequest,
  DesktopBridge,
  DesktopControlSettings,
  DesktopEnvironmentAction,
  DesktopFrame,
  DesktopVisualDiffReport,
  EnvironmentDescriptor,
  EnvironmentExecuteResult,
  EnvironmentObserveResult,
  EnvironmentProvider,
  EnvironmentWaitResult,
  ExecutionEnvironment,
  MediaAttachment,
  StabilityWaitOptions,
  VisualHistoryEntry,
} from "@calcite/contract";
import { ActionFeedbackRunner } from "../desktop/action-feedback.ts";
import { DesktopPerceptionService } from "../desktop/perception-service.ts";

export const HOST_WIN32_INPUT_LOCK_KEY = "host:win32-input";

export interface HostDesktopProviderOptions {
  bridge: DesktopBridge;
  getSettings: () => DesktopControlSettings;
  defaultWorkspaceDir?: string;
  onAttachment?: (att: MediaAttachment) => void;
  onFrameCaptured?: (envId: string, frame: DesktopFrame) => void;
}

class HostDesktopEnvironment implements ExecutionEnvironment {
  readonly descriptor: EnvironmentDescriptor;
  private readonly perception: DesktopPerceptionService;
  private readonly feedbackRunner: ActionFeedbackRunner;
  private readonly bridge: DesktopBridge;

  constructor(
    descriptor: EnvironmentDescriptor,
    bridge: DesktopBridge,
    getSettings: () => DesktopControlSettings,
    onAttachment?: (att: MediaAttachment) => void,
    onFrameCaptured?: (envId: string, frame: DesktopFrame) => void,
  ) {
    this.descriptor = descriptor;
    this.bridge = bridge;
    this.perception = new DesktopPerceptionService({
      envId: descriptor.id,
      bridge,
      workspaceDir: descriptor.workspaceDir,
      windowScope: descriptor.windowScope,
      preferBackgroundCapture: getSettings().executionVisibility !== "foreground_hud",
      onAttachment,
      onFrameCaptured: (frame) => {
        this.descriptor.latestFrameId = frame.frameId;
        if (frame.image.artifactUri) this.descriptor.latestArtifactUri = frame.image.artifactUri;
        this.descriptor.updatedAt = Date.now();
        onFrameCaptured?.(descriptor.id, frame);
      },
    });
    this.feedbackRunner = new ActionFeedbackRunner({
      envId: descriptor.id,
      bridge,
      perception: this.perception,
      getSettings,
      windowScope: descriptor.windowScope,
    });
  }

  async start(): Promise<void> {
    this.descriptor.status = "ready";
    this.descriptor.updatedAt = Date.now();
  }

  async observe(opts?: {
    windowTitle?: string;
    includeElements?: boolean;
    maxElements?: number;
    maxDepth?: number;
  }): Promise<EnvironmentObserveResult> {
    this.descriptor.currentActivity = `Observing ${opts?.windowTitle || this.descriptor.windowScope || "desktop"}`;
    const res = await this.perception.observe(opts);
    if (!res.ok) {
      throw new Error(res.message);
    }
    return { frame: res.frame, imageBase64: res.imageBase64 };
  }

  async inspectRegion(opts: {
    frameId: string;
    x: number;
    y: number;
    width: number;
    height: number;
    zoom?: number;
  }): Promise<EnvironmentObserveResult> {
    this.descriptor.currentActivity = `Inspecting region of ${opts.frameId}`;
    const res = await this.perception.inspectRegion(opts);
    if (!res.ok) {
      throw new Error(res.message);
    }
    return { frame: res.frame, imageBase64: res.imageBase64 };
  }

  async compareFrames(frameIdA: string, frameIdB: string): Promise<DesktopVisualDiffReport | null> {
    return this.perception.compareFrames(frameIdA, frameIdB);
  }

  async execute(action: DesktopEnvironmentAction): Promise<EnvironmentExecuteResult> {
    if (this.descriptor.status === "paused" || this.descriptor.status === "takeover") {
      return {
        feedback: {
          ok: false,
          actionExecuted: false,
          envId: this.descriptor.id,
          tool: `desktop_${action.type}`,
          visualChanged: false,
          changeRatio: 0,
          changedRegions: [],
          stability: "unknown",
          windowChanged: false,
          elapsedMs: 0,
          error: this.descriptor.status === "takeover" ? "environment_in_human_takeover" : "environment_paused",
          message:
            this.descriptor.status === "takeover"
              ? "Environment is currently under human takeover."
              : "Environment is paused. Resume before sending actions.",
        },
      };
    }

    this.descriptor.status = "running";
    this.descriptor.currentActivity = `Executing ${action.type}`;
    this.descriptor.updatedAt = Date.now();
    try {
      const res = await this.feedbackRunner.execute(action);
      this.descriptor.status = res.feedback.pausedByUserMouse ? "paused" : "ready";
      this.descriptor.updatedAt = Date.now();
      return res;
    } catch (err) {
      this.descriptor.status = "error";
      this.descriptor.lastError = err instanceof Error ? err.message : String(err);
      this.descriptor.updatedAt = Date.now();
      throw err;
    }
  }

  async waitFor(opts: {
    mode: "change" | "stable" | "element" | "window";
    query?: string;
    baselineFrameId?: string;
    stability?: StabilityWaitOptions;
  }): Promise<EnvironmentWaitResult> {
    this.descriptor.currentActivity = `Waiting for ${opts.mode}`;
    const res = await this.perception.waitForCondition(opts);
    return {
      matched: res.matched,
      timedOut: res.timedOut,
      elapsedMs: res.elapsedMs,
      ...(res.frame ? { frame: res.frame } : {}),
      ...(res.imageBase64 ? { imageBase64: res.imageBase64 } : {}),
    };
  }

  async recallFrame(frameId: string): Promise<EnvironmentObserveResult | null> {
    return this.perception.recallFrame(frameId);
  }

  getHistory(limit = 50): VisualHistoryEntry[] {
    return this.perception.getHistory(limit);
  }

  getLatestFrame(): DesktopFrame | null {
    return this.perception.getLatestFrame();
  }

  async pause(reason?: string): Promise<void> {
    this.descriptor.status = "paused";
    this.descriptor.currentActivity = reason ? `Paused: ${reason}` : "Paused";
    this.descriptor.updatedAt = Date.now();
  }

  async resume(): Promise<void> {
    this.feedbackRunner.resetCursorTracking();
    this.descriptor.status = "ready";
    this.descriptor.currentActivity = "Ready";
    this.descriptor.updatedAt = Date.now();
  }

  async enterTakeover(reason?: string): Promise<void> {
    this.descriptor.status = "takeover";
    this.descriptor.currentActivity = reason ? `Human takeover: ${reason}` : "Human takeover";
    this.descriptor.updatedAt = Date.now();
  }

  async releaseTakeover(): Promise<void> {
    this.feedbackRunner.resetCursorTracking();
    this.descriptor.status = "ready";
    this.descriptor.currentActivity = "Ready";
    this.descriptor.updatedAt = Date.now();
  }

  async stop(): Promise<void> {
    this.descriptor.status = "stopping";
    this.descriptor.updatedAt = Date.now();
  }

  async dispose(): Promise<void> {
    this.perception.buffer.clear();
    this.descriptor.status = "disposed";
    this.descriptor.updatedAt = Date.now();
  }

  getBridge(): DesktopBridge {
    return this.bridge;
  }
}

export class HostDesktopProvider implements EnvironmentProvider {
  readonly kind = "host" as const;
  private readonly opts: HostDesktopProviderOptions;

  constructor(opts: HostDesktopProviderOptions) {
    this.opts = opts;
  }

  async create(req: CreateEnvironmentRequest): Promise<ExecutionEnvironment> {
    const id = req.id?.trim() || `host_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const now = Date.now();
    const status = this.opts.bridge.getStatus();
    const descriptor: EnvironmentDescriptor = {
      id,
      name: req.name?.trim() || "宿主机桌面环境",
      kind: "host",
      status: "creating",
      inputLockKey: HOST_WIN32_INPUT_LOCK_KEY,
      capabilities: {
        screenshot: status.supported,
        backgroundCapture: status.supported,
        backgroundInput: status.supported,
        independentInput: false,
        accessibilityTree: status.supported,
        terminal: false,
        filesystem: true,
        gpu: true,
        snapshot: false,
      },
      ...(req.ownerAgentId ? { ownerAgentId: req.ownerAgentId } : {}),
      ...(req.runId ? { runId: req.runId } : {}),
      workspaceDir: req.workspaceDir ?? this.opts.defaultWorkspaceDir,
      ...(req.windowScope ? { windowScope: req.windowScope } : {}),
      authorizedObservers: [...new Set(req.authorizedObservers ?? [])],
      createdAt: now,
      updatedAt: now,
      currentActivity: "Idle",
    };

    const env = new HostDesktopEnvironment(
      descriptor,
      this.opts.bridge,
      this.opts.getSettings,
      this.opts.onAttachment,
      this.opts.onFrameCaptured,
    );
    await env.start();
    return env;
  }
}
