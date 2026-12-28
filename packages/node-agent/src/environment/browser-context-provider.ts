/**
 * @calcite/node-agent/environment —— 隔离浏览器上下文环境提供者（BrowserContextProvider）。
 *
 * W5 多实例并发隔离首选后端：
 * - 每个实例拥有独立 `inputLockKey: "env:<envId>"`，支持多个 Agent 零冲突并行操作不同网页；
 * - 继承「设置 → 内置组件 → 内置浏览器」的 Cookies 策略（persistent / session / incognito）；
 * - 支持通过外部工厂注入真实 Playwright BrowserContext 或 Electron 独立隐藏 WebView，
 *   未提供工厂时可复用传入的 `BrowserBridge` 适配器并保持完整感知/帧缓存/历史闭环。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ActionFeedbackResult,
  BrowserBridge,
  CreateEnvironmentRequest,
  DesktopEnvironmentAction,
  DesktopFrame,
  DesktopUiElementSummary,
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
import { FrameBuffer } from "../desktop/frame-buffer.ts";
import { compareDesktopFrames, computeContentHashFromBase64 } from "../desktop/frame-comparator.ts";
import { runStabilityDetectionLoop } from "../desktop/stability-detector.ts";
import { VisualHistory } from "../desktop/visual-history.ts";

export interface BrowserContextProviderOptions {
  /** 可选工厂：为每个新环境创建独立隔离的 BrowserBridge（如 Playwright BrowserContext / 隐藏 Electron WebView）。 */
  createBridge?: (req: CreateEnvironmentRequest & { envId: string; partition: string }) => Promise<BrowserBridge & { dispose?: () => Promise<void> | void }>;
  /** 缺省单实例回退桥（如现有 Electron BrowserDock 的 BrowserBridge）。 */
  fallbackBridge?: BrowserBridge;
  defaultWorkspaceDir?: string;
  onAttachment?: (att: MediaAttachment) => void;
  onFrameCaptured?: (envId: string, frame: DesktopFrame) => void;
}

function resolveBrowserContextPartition(envId: string, policy: "persistent" | "session" | "incognito" = "session"): string {
  const safe = envId.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (policy === "persistent") return `persist:calcite-env-${safe}`;
  if (policy === "incognito") return `calcite-env-incognito-${safe}-${Date.now().toString(36)}`;
  return `calcite-env-session-${safe}`;
}

class IsolatedBrowserEnvironment implements ExecutionEnvironment {
  readonly descriptor: EnvironmentDescriptor;
  private readonly bridge: BrowserBridge & { dispose?: () => Promise<void> | void };
  private readonly ownsBridge: boolean;
  private readonly buffer: FrameBuffer;
  private readonly history = new VisualHistory(200);
  private readonly onAttachment?: (att: MediaAttachment) => void;
  private readonly onFrameCaptured?: (envId: string, frame: DesktopFrame) => void;
  private readonly sessionId: string;
  private frameSeq = 0;

  constructor(
    descriptor: EnvironmentDescriptor,
    bridge: BrowserBridge & { dispose?: () => Promise<void> | void },
    ownsBridge: boolean,
    onAttachment?: (att: MediaAttachment) => void,
    onFrameCaptured?: (envId: string, frame: DesktopFrame) => void,
  ) {
    this.descriptor = descriptor;
    this.bridge = bridge;
    this.ownsBridge = ownsBridge;
    this.sessionId = `bvis_${descriptor.id}_${Date.now().toString(36)}`;
    this.buffer = new FrameBuffer({
      maxImageFrames: 20,
      workspaceDir: descriptor.workspaceDir,
    });
    this.onAttachment = onAttachment;
    this.onFrameCaptured = onFrameCaptured;
  }

  private nextFrameId(): string {
    this.frameSeq += 1;
    return `bframe_${String(this.frameSeq).padStart(4, "0")}`;
  }

  private persistArtifact(base64: string, prefix: string, width: number, height: number): MediaAttachment | undefined {
    const ws = this.descriptor.workspaceDir;
    if (!ws || !base64) return undefined;
    try {
      const safeEnv = this.descriptor.id.replace(/[^a-zA-Z0-9_-]/g, "_");
      const dir = join(ws, ".calcite", "desktop-shots", safeEnv);
      mkdirSync(dir, { recursive: true });
      const ts = Date.now();
      let fileName = `${prefix}-${ts}.png`;
      let absPath = join(dir, fileName);
      let seq = 1;
      while (existsSync(absPath)) {
        fileName = `${prefix}-${ts}-${seq++}.png`;
        absPath = join(dir, fileName);
      }
      const buf = Buffer.from(base64, "base64");
      writeFileSync(absPath, buf);
      const sha256 = createHash("sha256").update(buf).digest("hex");
      const relUri = `.calcite/desktop-shots/${safeEnv}/${fileName}`;
      const att: MediaAttachment = {
        id: `browser-shot-${ts}-${sha256.slice(0, 8)}`,
        kind: "image",
        uri: relUri,
        mimeType: "image/png",
        name: fileName,
        sha256,
        sizeBytes: buf.length,
        width,
        height,
      };
      this.onAttachment?.(att);
      return att;
    } catch {
      return undefined;
    }
  }

  private async captureBrowserFrame(prefix: string, includeElements = true): Promise<EnvironmentObserveResult> {
    const shot = await this.bridge.screenshot({ fullPage: false });
    const width = shot.width ?? 1280;
    const height = shot.height ?? 720;
    const frameId = this.nextFrameId();
    const att = this.persistArtifact(shot.base64, `${prefix}-${frameId}`, width, height);
    const contentHash = computeContentHashFromBase64(shot.base64);

    let elements: DesktopUiElementSummary[] | undefined;
    if (includeElements) {
      try {
        const snap = await this.bridge.snapshot({ maxChars: 4000, maxElements: 60 });
        if (snap?.elements && snap.elements.length > 0) {
          elements = snap.elements.map((el) => {
            const r = el.rect ?? { x: 0, y: 0, width: 1, height: 1 };
            return {
              id: `e${el.ref}`,
              role: el.role || el.tag || "element",
              name: el.text || el.placeholder || el.href || "",
              bounds: { x: r.x, y: r.y, width: Math.max(1, r.width), height: Math.max(1, r.height) },
              screenBounds: { x: r.x, y: r.y, width: Math.max(1, r.width), height: Math.max(1, r.height) },
              enabled: !el.disabled,
              patterns: ["invoke"],
            };
          });
        }
      } catch {
        /* snapshot 失败不阻塞截图 */
      }
    }

    const prev = this.buffer.getLatest()?.frame ?? null;
    const frame: DesktopFrame = {
      frameId,
      envId: this.descriptor.id,
      sessionId: this.sessionId,
      capturedAt: Date.now(),
      captureSource: "browser",
      window: {
        handle: `browser:${this.descriptor.id}`,
        title: shot.title || shot.url || this.descriptor.name,
        processName: "browser-context",
        processId: 0,
        isForeground: true,
        isMinimized: false,
      },
      bounds: { x: 0, y: 0, width, height },
      displayScale: 1,
      image: {
        width,
        height,
        mimeType: "image/png",
        ...(att?.uri ? { artifactUri: att.uri } : {}),
        ...(att?.sizeBytes !== undefined ? { sizeBytes: att.sizeBytes } : {}),
      },
      contentHash,
      stability: "stable",
      changedRegions: [],
      changeRatio: 0,
      ...(elements ? { elements } : {}),
    };

    if (prev) {
      const diff = compareDesktopFrames(prev, frame);
      frame.changedRegions = diff.changedRegions;
      frame.changeRatio = diff.changeRatio;
    }

    this.buffer.put(frame, shot.base64);
    this.descriptor.latestFrameId = frame.frameId;
    if (frame.image.artifactUri) this.descriptor.latestArtifactUri = frame.image.artifactUri;
    this.descriptor.updatedAt = Date.now();
    this.onFrameCaptured?.(this.descriptor.id, frame);
    return { frame, imageBase64: shot.base64 };
  }

  async start(): Promise<void> {
    this.descriptor.status = "ready";
    this.descriptor.updatedAt = Date.now();
  }

  async observe(opts?: { includeElements?: boolean }): Promise<EnvironmentObserveResult> {
    this.descriptor.currentActivity = "Observing browser context";
    return this.captureBrowserFrame("browser-observe", opts?.includeElements !== false);
  }

  async inspectRegion(opts: {
    frameId: string;
    x: number;
    y: number;
    width: number;
    height: number;
    zoom?: number;
  }): Promise<EnvironmentObserveResult> {
    const recalled = this.buffer.recall(opts.frameId);
    if (!recalled) throw new Error(`Frame "${opts.frameId}" not found.`);
    return recalled;
  }

  async compareFrames(frameIdA: string, frameIdB: string): Promise<DesktopVisualDiffReport | null> {
    const a = this.buffer.getMetadata(frameIdA);
    const b = this.buffer.getMetadata(frameIdB);
    if (!a || !b) return null;
    return compareDesktopFrames(a, b);
  }

  async execute(action: DesktopEnvironmentAction): Promise<EnvironmentExecuteResult> {
    const started = Date.now();
    const tool = `browser_${action.type}`;
    if (this.descriptor.status === "paused" || this.descriptor.status === "takeover") {
      return {
        feedback: {
          ok: false,
          actionExecuted: false,
          envId: this.descriptor.id,
          tool,
          visualChanged: false,
          changeRatio: 0,
          changedRegions: [],
          stability: "unknown",
          windowChanged: false,
          elapsedMs: 0,
          error: this.descriptor.status === "takeover" ? "environment_in_human_takeover" : "environment_paused",
          message: "Browser environment is paused or under human takeover.",
        },
      };
    }

    const beforeFrame =
      ("frameId" in action && action.frameId ? this.buffer.getMetadata(action.frameId) : null) ??
      this.buffer.getLatest()?.frame ??
      null;

    this.descriptor.status = "running";
    this.descriptor.currentActivity = `Browser ${action.type}`;
    this.descriptor.updatedAt = Date.now();

    let ok = false;
    let errMsg: string | undefined;
    try {
      if (action.type === "navigate") {
        const res = await this.bridge.navigate(action.url);
        ok = res.ok;
        errMsg = res.error;
      } else if (action.type === "click_element") {
        const refNum = Number(action.elementId.replace(/^e/i, ""));
        const el = beforeFrame?.elements?.find((e) => e.id === action.elementId);
        const res = await this.bridge.click({
          ...(Number.isFinite(refNum) && refNum > 0 ? { ref: refNum } : {}),
          ...(el?.automationId ? { selector: el.automationId } : {}),
          ...(el?.name ? { text: el.name } : {}),
        });
        ok = res.ok;
        errMsg = res.error;
      } else if (action.type === "type") {
        const refNum = action.elementId ? Number(action.elementId.replace(/^e/i, "")) : undefined;
        const res = await this.bridge.type({
          ...(refNum && Number.isFinite(refNum) ? { ref: refNum } : {}),
          text: action.text,
          pressEnter: action.pressEnter,
        });
        ok = res.ok;
        errMsg = res.error;
      } else if (action.type === "scroll") {
        const res = await this.bridge.scroll({
          direction: action.delta >= 0 ? "up" : "down",
          amount: Math.abs(action.delta) * 120,
        });
        ok = res.ok;
        errMsg = res.error;
      } else if (action.type === "click") {
        const res = await this.bridge.evaluate(
          `(() => { const el = document.elementFromPoint(${Math.round(action.x)}, ${Math.round(action.y)}); if (!el) return false; el.click(); return true; })()`,
        );
        ok = res.ok;
        errMsg = res.error;
      } else {
        ok = false;
        errMsg = `Action "${action.type}" is not supported by BrowserContextProvider.`;
      }
    } catch (err) {
      ok = false;
      errMsg = err instanceof Error ? err.message : String(err);
    }

    this.descriptor.status = "ready";
    this.descriptor.updatedAt = Date.now();

    if (!ok) {
      const feedback: ActionFeedbackResult = {
        ok: false,
        actionExecuted: false,
        envId: this.descriptor.id,
        tool,
        beforeFrameId: beforeFrame?.frameId,
        visualChanged: false,
        changeRatio: 0,
        changedRegions: [],
        stability: "unknown",
        windowChanged: false,
        elapsedMs: Date.now() - started,
        error: errMsg ?? "browser_action_failed",
        message: errMsg ?? "Browser action failed.",
      };
      this.history.record({
        timestamp: Date.now(),
        envId: this.descriptor.id,
        tool,
        summary: `${action.type} failed`,
        beforeFrameId: beforeFrame?.frameId,
        visualChanged: false,
        changeRatio: 0,
        changedRegions: [],
        stability: "unknown",
        ok: false,
        error: feedback.error,
      });
      return { feedback };
    }

    const after = await this.captureBrowserFrame(`after-${action.type}`, true);
    const diff = beforeFrame ? compareDesktopFrames(beforeFrame, after.frame) : null;
    const feedback: ActionFeedbackResult = {
      ok: true,
      actionExecuted: true,
      envId: this.descriptor.id,
      tool,
      beforeFrameId: beforeFrame?.frameId,
      afterFrameId: after.frame.frameId,
      visualChanged: diff ? diff.changed : true,
      changeRatio: diff ? diff.changeRatio : 0,
      changedRegions: diff ? diff.changedRegions : [],
      stability: after.frame.stability,
      windowChanged: diff ? diff.windowChanged : false,
      elapsedMs: Date.now() - started,
    };

    this.history.record({
      timestamp: Date.now(),
      envId: this.descriptor.id,
      tool,
      summary: action.type === "navigate" ? `navigate(${action.url})` : action.type,
      beforeFrameId: beforeFrame?.frameId,
      afterFrameId: after.frame.frameId,
      visualChanged: feedback.visualChanged,
      changeRatio: feedback.changeRatio,
      changedRegions: feedback.changedRegions,
      stability: feedback.stability,
      ok: true,
    });

    return { feedback, afterFrame: after.frame, afterImageBase64: after.imageBase64 };
  }

  async waitFor(opts: {
    mode: "change" | "stable" | "element" | "window";
    query?: string;
    baselineFrameId?: string;
    stability?: StabilityWaitOptions;
  }): Promise<EnvironmentWaitResult> {
    const started = Date.now();
    if (opts.mode === "element" && opts.query) {
      const waitRes = await this.bridge.wait({
        text: opts.query,
        timeoutMs: opts.stability?.timeoutMs ?? 4000,
      });
      const obs = await this.captureBrowserFrame("wait-element", true);
      return {
        matched: waitRes.ok,
        timedOut: !waitRes.ok,
        elapsedMs: Date.now() - started,
        frame: obs.frame,
        imageBase64: obs.imageBase64,
      };
    }

    const base = opts.baselineFrameId ? this.buffer.getMetadata(opts.baselineFrameId) : this.buffer.getLatest()?.frame ?? null;
    const settled = await runStabilityDetectionLoop({
      capture: async () => {
        const s = await this.bridge.screenshot({ fullPage: false });
        return {
          ok: true,
          base64: s.base64,
          width: s.width ?? 1280,
          height: s.height ?? 720,
          bounds: { x: 0, y: 0, width: s.width ?? 1280, height: s.height ?? 720 },
          displayScale: 1,
          captureSource: "browser",
          contentHash: computeContentHashFromBase64(s.base64),
        };
      },
      baseline: base ? { contentHash: base.contentHash } : undefined,
      options: {
        ...opts.stability,
        requireChangeFirst: opts.mode === "change",
      },
    });
    const obs = await this.captureBrowserFrame("wait-settled", true);
    return {
      matched: !settled.timedOut,
      timedOut: Boolean(settled.timedOut),
      elapsedMs: settled.elapsedMs ?? Date.now() - started,
      frame: obs.frame,
      imageBase64: obs.imageBase64,
    };
  }

  async recallFrame(frameId: string): Promise<EnvironmentObserveResult | null> {
    return this.buffer.recall(frameId);
  }

  getHistory(limit = 50): VisualHistoryEntry[] {
    return this.history.list(limit);
  }

  getLatestFrame(): DesktopFrame | null {
    return this.buffer.getLatest()?.frame ?? null;
  }

  async pause(reason?: string): Promise<void> {
    this.descriptor.status = "paused";
    this.descriptor.currentActivity = reason ? `Paused: ${reason}` : "Paused";
    this.descriptor.updatedAt = Date.now();
  }

  async resume(): Promise<void> {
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
    this.descriptor.status = "ready";
    this.descriptor.currentActivity = "Ready";
    this.descriptor.updatedAt = Date.now();
  }

  async stop(): Promise<void> {
    this.descriptor.status = "stopping";
    this.descriptor.updatedAt = Date.now();
  }

  async dispose(): Promise<void> {
    this.buffer.clear();
    if (this.ownsBridge && this.bridge.dispose) {
      await this.bridge.dispose();
    }
    this.descriptor.status = "disposed";
    this.descriptor.updatedAt = Date.now();
  }
}

export class BrowserContextProvider implements EnvironmentProvider {
  readonly kind = "browser" as const;
  private readonly opts: BrowserContextProviderOptions;

  constructor(opts: BrowserContextProviderOptions) {
    this.opts = opts;
  }

  async create(req: CreateEnvironmentRequest): Promise<ExecutionEnvironment> {
    const id = req.id?.trim() || `browser_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const partition = resolveBrowserContextPartition(id, req.cookiePolicy ?? "session");
    let bridge: (BrowserBridge & { dispose?: () => Promise<void> | void }) | undefined;
    let ownsBridge = false;

    if (this.opts.createBridge) {
      bridge = await this.opts.createBridge({ ...req, envId: id, partition });
      ownsBridge = true;
    } else if (this.opts.fallbackBridge) {
      bridge = this.opts.fallbackBridge;
      ownsBridge = false;
    } else {
      throw new Error("BrowserContextProvider requires either createBridge factory or fallbackBridge.");
    }

    const now = Date.now();
    const descriptor: EnvironmentDescriptor = {
      id,
      name: req.name?.trim() || `浏览器隔离上下文 (${id.slice(-4)})`,
      kind: "browser",
      status: "creating",
      // 独立工厂创建的上下文拥有独立输入锁（真并行）；共享 fallbackBridge 时复用共享浏览器锁
      inputLockKey: ownsBridge ? `env:${id}` : "browser:shared-dock",
      capabilities: {
        screenshot: true,
        backgroundCapture: true,
        backgroundInput: true,
        independentInput: ownsBridge,
        accessibilityTree: true,
        terminal: false,
        filesystem: false,
        gpu: false,
        snapshot: false,
      },
      ...(req.ownerAgentId ? { ownerAgentId: req.ownerAgentId } : {}),
      ...(req.runId ? { runId: req.runId } : {}),
      workspaceDir: req.workspaceDir ?? this.opts.defaultWorkspaceDir,
      authorizedObservers: [...new Set(req.authorizedObservers ?? [])],
      createdAt: now,
      updatedAt: now,
      currentActivity: req.initialUrl ? `Ready (${req.initialUrl})` : "Ready",
    };

    const env = new IsolatedBrowserEnvironment(
      descriptor,
      bridge,
      ownsBridge,
      this.opts.onAttachment,
      this.opts.onFrameCaptured,
    );
    await env.start();
    if (req.initialUrl) {
      await bridge.navigate(req.initialUrl).catch(() => undefined);
    }
    return env;
  }
}
