/**
 * @calcite/node-agent/desktop —— 持续视觉感知服务（DesktopPerceptionService）。
 *
 * 为每个执行环境实例维护：
 * - 独立视觉会话 ID 与递增 `frameId`；
 * - 帧缓存（FrameBuffer）与操作历史（VisualHistory）；
 * - 严格窗口作用域校验（WindowTracker，绝不偷截全屏）；
 * - 32×18 画面差异比较与稳定等待（优先走 C# 内存级 WaitForVisualStability，兼容降级到 TS 状态机）；
 * - 局部高清放大观察（inspectRegion）与历史帧回看（recallFrame）。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  DesktopBridge,
  DesktopFrame,
  DesktopScreenshotExResult,
  DesktopUiElement,
  DesktopUiElementSummary,
  DesktopVisualDiffReport,
  MediaAttachment,
  Rect,
  StabilityWaitOptions,
  VisualHistoryEntry,
} from "@calcite/contract";
import { mapScreenRectToFrame } from "./coordinate-mapper.ts";
import { FrameBuffer } from "./frame-buffer.ts";
import { compareDesktopFrames, computeContentHashFromBase64 } from "./frame-comparator.ts";
import { runStabilityDetectionLoop } from "./stability-detector.ts";
import { VisualHistory } from "./visual-history.ts";
import { normalizeWindowMeta, WindowTracker } from "./window-tracker.ts";

export interface DesktopPerceptionServiceOptions {
  envId: string;
  bridge: DesktopBridge;
  workspaceDir?: string;
  windowScope?: string;
  preferBackgroundCapture?: boolean;
  maxBufferedImages?: number;
  onAttachment?: (att: MediaAttachment) => void;
  onFrameCaptured?: (frame: DesktopFrame) => void;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

export class DesktopPerceptionService {
  readonly envId: string;
  readonly sessionId: string;
  readonly buffer: FrameBuffer;
  readonly history: VisualHistory;
  readonly tracker: WindowTracker;

  private readonly bridge: DesktopBridge;
  private readonly workspaceDir?: string;
  private readonly preferBackgroundCapture: boolean;
  private readonly onAttachment?: (att: MediaAttachment) => void;
  private readonly onFrameCaptured?: (frame: DesktopFrame) => void;
  private frameSeq = 0;

  constructor(opts: DesktopPerceptionServiceOptions) {
    this.envId = opts.envId;
    this.sessionId = `vis_${opts.envId}_${Date.now().toString(36)}`;
    this.bridge = opts.bridge;
    this.workspaceDir = opts.workspaceDir;
    this.preferBackgroundCapture = opts.preferBackgroundCapture ?? true;
    this.onAttachment = opts.onAttachment;
    this.onFrameCaptured = opts.onFrameCaptured;
    this.buffer = new FrameBuffer({
      maxImageFrames: opts.maxBufferedImages ?? 20,
      workspaceDir: opts.workspaceDir,
    });
    this.history = new VisualHistory(200);
    this.tracker = new WindowTracker(opts.bridge, opts.windowScope);
  }

  private nextFrameId(): string {
    this.frameSeq += 1;
    return `frame_${String(this.frameSeq).padStart(4, "0")}`;
  }

  private persistFrameArtifact(base64: string, prefix: string, width: number, height: number): MediaAttachment | undefined {
    if (!this.workspaceDir || !base64) return undefined;
    try {
      const safeEnv = this.envId.replace(/[^a-zA-Z0-9_-]/g, "_");
      const dir = join(this.workspaceDir, ".calcite", "desktop-shots", safeEnv);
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
        id: `desktop-shot-${ts}-${sha256.slice(0, 8)}`,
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

  private async captureRaw(opts?: {
    windowTitle?: string;
    strictWindow?: boolean;
  }): Promise<DesktopScreenshotExResult> {
    const strict = opts?.strictWindow ?? Boolean(opts?.windowTitle || this.tracker.getScope());
    if (this.bridge.screenshotEx) {
      return this.bridge.screenshotEx({
        ...(opts?.windowTitle ? { windowTitle: opts.windowTitle } : {}),
        preferBackgroundCapture: this.preferBackgroundCapture,
        strictWindow: strict,
      });
    }
    // 兼容旧版只实现 screenshot() 的 DesktopBridge 桩
    const legacy = await this.bridge.screenshot(opts?.windowTitle ? { windowTitle: opts.windowTitle } : undefined);
    if (!legacy?.base64) {
      return {
        ok: false,
        error: "empty_screenshot",
        base64: "",
        width: 0,
        height: 0,
        bounds: { x: 0, y: 0, width: 0, height: 0 },
        displayScale: 1,
        captureSource: "virtual-screen",
      };
    }
    const targetWin = opts?.windowTitle ? await this.tracker.findWindow(opts.windowTitle) : await this.tracker.findWindow();
    const bounds: Rect =
      opts?.windowTitle && targetWin
        ? { x: targetWin.x, y: targetWin.y, width: targetWin.width || legacy.width, height: targetWin.height || legacy.height }
        : { x: 0, y: 0, width: legacy.width, height: legacy.height };
    return {
      ok: true,
      base64: legacy.base64,
      width: legacy.width,
      height: legacy.height,
      mimeType: "image/png",
      bounds,
      displayScale: 1,
      captureSource: opts?.windowTitle ? "window-screen" : "virtual-screen",
      ...(targetWin ? { window: normalizeWindowMeta(targetWin) } : {}),
      ...(legacy.activeWindow ? { activeWindow: legacy.activeWindow } : {}),
      contentHash: computeContentHashFromBase64(legacy.base64),
    };
  }

  private buildFrameFromShot(
    shot: DesktopScreenshotExResult,
    prefix: string,
    extras?: {
      regionOf?: DesktopFrame["regionOf"];
      elements?: DesktopUiElementSummary[];
      baselineFrame?: DesktopFrame | null;
    },
  ): DesktopFrame {
    const frameId = this.nextFrameId();
    const att = this.persistFrameArtifact(shot.base64, `${prefix}-${frameId}`, shot.width, shot.height);
    const contentHash = shot.contentHash || computeContentHashFromBase64(shot.base64);
    const frame: DesktopFrame = {
      frameId,
      envId: this.envId,
      sessionId: this.sessionId,
      capturedAt: Date.now(),
      captureSource: shot.captureSource ?? "virtual-screen",
      ...(shot.window ? { window: normalizeWindowMeta(shot.window) } : {}),
      bounds: shot.bounds ?? { x: 0, y: 0, width: shot.width, height: shot.height },
      ...(extras?.regionOf ? { regionOf: extras.regionOf } : {}),
      displayScale: Number.isFinite(shot.displayScale) && shot.displayScale > 0 ? shot.displayScale : 1,
      image: {
        width: shot.width,
        height: shot.height,
        mimeType: shot.mimeType ?? "image/png",
        ...(att?.uri ? { artifactUri: att.uri } : {}),
        ...(att?.sizeBytes !== undefined ? { sizeBytes: att.sizeBytes } : {}),
      },
      contentHash,
      ...(shot.lumaGrid ? { lumaGrid: shot.lumaGrid } : {}),
      stability: shot.stability ?? "unknown",
      changedRegions: shot.changedRegions ?? [],
      changeRatio: shot.changeRatio ?? 0,
      ...(extras?.elements ? { elements: extras.elements } : {}),
    };

    if (extras?.baselineFrame && shot.changedRegions === undefined) {
      const diff = compareDesktopFrames(extras.baselineFrame, frame);
      frame.changedRegions = diff.changedRegions;
      frame.changeRatio = diff.changeRatio;
      frame.stability = diff.changed ? "changing" : "stable";
    }

    this.buffer.put(frame, shot.base64);
    this.onFrameCaptured?.(frame);
    return frame;
  }

  private mapUiElementsToFrame(frame: Pick<DesktopFrame, "bounds" | "image">, raw: DesktopUiElement[]): DesktopUiElementSummary[] {
    return raw.map((el, idx) => {
      const screenBounds: Rect = { x: el.x, y: el.y, width: el.width, height: el.height };
      return {
        id: `e${el.ref ?? idx + 1}`,
        role: el.controlType || "Unknown",
        name: el.name || "",
        ...(el.automationId ? { automationId: el.automationId } : {}),
        bounds: mapScreenRectToFrame(frame, screenBounds),
        screenBounds,
        enabled: Boolean(el.enabled),
        ...(el.patterns && el.patterns.length > 0 ? { patterns: el.patterns } : {}),
      };
    });
  }

  /** 获取当前环境/窗口的一帧完整视觉观测（含可选 UIA 交互控件）。 */
  async observe(opts?: {
    windowTitle?: string;
    includeElements?: boolean;
    maxElements?: number;
    maxDepth?: number;
    prefix?: string;
  }): Promise<{ ok: true; frame: DesktopFrame; imageBase64: string } | { ok: false; error: string; message: string }> {
    const resolved = await this.tracker.resolveTargetWindow(opts?.windowTitle);
    if (!resolved.ok) {
      return {
        ok: false,
        error: resolved.error ?? "window_scope_error",
        message: resolved.message ?? "Target window is unavailable or outside scope.",
      };
    }

    const strict = Boolean(opts?.windowTitle || this.tracker.getScope());
    const targetQuery = resolved.query ?? opts?.windowTitle;
    const shot = await this.captureRaw({
      ...(targetQuery ? { windowTitle: targetQuery } : {}),
      strictWindow: strict,
    });
    if (shot.ok === false || !shot.base64) {
      return {
        ok: false,
        error: shot.error ?? "capture_failed",
        message: `Failed to capture screenshot: ${shot.error ?? "empty_screenshot"}`,
      };
    }

    const prevFrame = this.buffer.getLatest()?.frame ?? null;
    const frame = this.buildFrameFromShot(shot, opts?.prefix ?? "observe", { baselineFrame: prevFrame });

    if (opts?.includeElements !== false) {
      try {
        const tree = await this.bridge.getUiTree({
          ...(targetQuery ? { windowTitle: targetQuery } : {}),
          maxElements: opts?.maxElements ?? 80,
          maxDepth: opts?.maxDepth ?? 5,
        });
        if (tree?.elements && tree.elements.length > 0) {
          frame.elements = this.mapUiElementsToFrame(frame, tree.elements);
          this.buffer.put(frame, shot.base64);
        }
      } catch {
        /* UIA 可选增强，失败不阻塞视觉帧返回 */
      }
    }

    return { ok: true, frame, imageBase64: shot.base64 };
  }

  /** 对指定历史帧的局部矩形区域做 2x–3x 高清放大观察。 */
  async inspectRegion(opts: {
    frameId: string;
    x: number;
    y: number;
    width: number;
    height: number;
    zoom?: number;
  }): Promise<{ ok: true; frame: DesktopFrame; imageBase64: string } | { ok: false; error: string; message: string }> {
    const parent = this.buffer.getMetadata(opts.frameId);
    if (!parent) {
      return {
        ok: false,
        error: "frame_not_found",
        message: `Parent frame "${opts.frameId}" was not found in FrameBuffer.`,
      };
    }

    const zoom = Math.max(1, Math.min(3, opts.zoom ?? 2));
    const cropRect: Rect = {
      x: Math.max(0, Math.round(opts.x)),
      y: Math.max(0, Math.round(opts.y)),
      width: Math.max(16, Math.round(opts.width)),
      height: Math.max(16, Math.round(opts.height)),
    };
    const targetQuery = parent.window?.handle || parent.window?.title;
    const strict = Boolean(targetQuery || this.tracker.getScope());

    if (this.bridge.captureRegion) {
      const shot = await this.bridge.captureRegion({
        ...(targetQuery ? { windowTitle: targetQuery } : {}),
        x: cropRect.x,
        y: cropRect.y,
        width: cropRect.width,
        height: cropRect.height,
        zoom,
        strictWindow: strict,
      });
      if (shot.ok === false || !shot.base64) {
        return {
          ok: false,
          error: shot.error ?? "region_capture_failed",
          message: `Failed to inspect region: ${shot.error ?? "empty_image"}`,
        };
      }
      const frame = this.buildFrameFromShot(shot, "region", {
        regionOf: { parentFrameId: parent.frameId, cropRect, zoom },
      });
      return { ok: true, frame, imageBase64: shot.base64 };
    }

    // 降级：对不支持 captureRegion 的驱动/桩，回放原帧并记录局部映射矩形
    const recalled = this.buffer.recall(opts.frameId);
    if (!recalled) {
      return { ok: false, error: "frame_bytes_unavailable", message: `Frame "${opts.frameId}" bytes unavailable.` };
    }
    const fallbackShot: DesktopScreenshotExResult = {
      ok: true,
      base64: recalled.imageBase64,
      width: parent.image.width,
      height: parent.image.height,
      mimeType: parent.image.mimeType,
      bounds: {
        x: parent.bounds.x + cropRect.x,
        y: parent.bounds.y + cropRect.y,
        width: cropRect.width,
        height: cropRect.height,
      },
      displayScale: parent.displayScale,
      captureSource: "region-crop",
      ...(parent.window ? { window: parent.window } : {}),
      contentHash: parent.contentHash,
      ...(parent.lumaGrid ? { lumaGrid: parent.lumaGrid } : {}),
    };
    const frame = this.buildFrameFromShot(fallbackShot, "region", {
      regionOf: { parentFrameId: parent.frameId, cropRect, zoom: 1 },
    });
    return { ok: true, frame, imageBase64: recalled.imageBase64 };
  }

  /** 等待画面变化并/或趋于稳定（优先调用 C# 内存级 WaitForVisualStability）。 */
  async waitForStability(opts?: {
    baselineFrame?: DesktopFrame | null;
    windowTitle?: string;
    stability?: StabilityWaitOptions;
    prefix?: string;
  }): Promise<
    | { ok: true; frame: DesktopFrame; imageBase64: string; timedOut: boolean; elapsedMs: number }
    | { ok: false; error: string; message: string }
  > {
    const resolved = await this.tracker.resolveTargetWindow(opts?.windowTitle ?? opts?.stability?.windowTitle);
    if (!resolved.ok) {
      return {
        ok: false,
        error: resolved.error ?? "window_scope_error",
        message: resolved.message ?? "Target window unavailable.",
      };
    }

    const strict = Boolean(opts?.windowTitle || opts?.stability?.windowTitle || this.tracker.getScope());
    const targetQuery = resolved.query ?? opts?.windowTitle ?? opts?.stability?.windowTitle;
    const baseline = opts?.baselineFrame ?? this.buffer.getLatest()?.frame ?? null;
    const s = opts?.stability ?? {};

    let shot: DesktopScreenshotExResult;
    if (this.bridge.waitForVisualStability) {
      shot = await this.bridge.waitForVisualStability({
        ...(targetQuery ? { windowTitle: targetQuery } : {}),
        strictWindow: strict,
        ...(baseline?.lumaGrid ? { baselineGrid: baseline.lumaGrid } : {}),
        initialDelayMs: s.initialDelayMs ?? 100,
        pollIntervalMs: s.pollIntervalMs ?? 150,
        stableFramesRequired: s.stableFramesRequired ?? 3,
        minStableDurationMs: s.minStableDurationMs ?? 300,
        timeoutMs: s.timeoutMs ?? 3000,
        requireChangeFirst: s.requireChangeFirst ?? false,
        minChangeRatio: s.minChangeRatio ?? 0.002,
      });
    } else {
      shot = await runStabilityDetectionLoop({
        capture: () =>
          this.captureRaw({
            ...(targetQuery ? { windowTitle: targetQuery } : {}),
            strictWindow: strict,
          }),
        baseline: baseline ? { contentHash: baseline.contentHash, ...(baseline.lumaGrid ? { lumaGrid: baseline.lumaGrid } : {}) } : undefined,
        options: s,
      });
    }

    if (shot.ok === false || !shot.base64) {
      return {
        ok: false,
        error: shot.error ?? "wait_stability_failed",
        message: `Visual stability wait failed: ${shot.error ?? "empty_image"}`,
      };
    }

    const frame = this.buildFrameFromShot(shot, opts?.prefix ?? "settled", { baselineFrame: baseline });
    return {
      ok: true,
      frame,
      imageBase64: shot.base64,
      timedOut: Boolean(shot.timedOut),
      elapsedMs: shot.elapsedMs ?? 0,
    };
  }

  /** 轮询等待匹配控件或窗口出现，返回最新视觉观测帧。 */
  async waitForCondition(opts: {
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
    error?: string;
  }> {
    const started = Date.now();
    if (opts.mode === "change" || opts.mode === "stable") {
      const base = opts.baselineFrameId ? this.buffer.getMetadata(opts.baselineFrameId) : this.buffer.getLatest()?.frame ?? null;
      const res = await this.waitForStability({
        baselineFrame: base,
        windowTitle: opts.stability?.windowTitle,
        stability: {
          ...opts.stability,
          requireChangeFirst: opts.mode === "change",
        },
        prefix: opts.mode === "change" ? "wait-change" : "wait-stable",
      });
      if (!res.ok) {
        return { matched: false, timedOut: false, elapsedMs: Date.now() - started, error: res.message };
      }
      return {
        matched: !res.timedOut,
        timedOut: res.timedOut,
        elapsedMs: res.elapsedMs,
        frame: res.frame,
        imageBase64: res.imageBase64,
      };
    }

    const timeoutMs = Math.max(200, Math.min(opts.stability?.timeoutMs ?? 5000, 30_000));
    const pollMs = Math.max(80, Math.min(opts.stability?.pollIntervalMs ?? 250, 2000));
    const needle = (opts.query ?? "").trim().toLowerCase();

    while (true) {
      if (opts.mode === "window") {
        const wins = await this.tracker.listAuthorizedWindows();
        const hit = needle
          ? wins.find(
              (w) =>
                w.title.toLowerCase().includes(needle) ||
                w.processName.toLowerCase().includes(needle) ||
                w.handle.toLowerCase() === needle,
            )
          : wins[0];
        if (hit) {
          const obs = await this.observe({ windowTitle: hit.handle || hit.title, prefix: "wait-window" });
          return {
            matched: true,
            timedOut: false,
            elapsedMs: Date.now() - started,
            ...(obs.ok ? { frame: obs.frame, imageBase64: obs.imageBase64 } : {}),
          };
        }
      } else if (opts.mode === "element") {
        const resolved = await this.tracker.resolveTargetWindow(opts.stability?.windowTitle);
        if (resolved.ok) {
          const tree = await this.bridge.getUiTree({
            ...(resolved.query ? { windowTitle: resolved.query } : {}),
            maxElements: 120,
            maxDepth: 6,
          });
          const hit = (tree.elements ?? []).find((el) => {
            if (!needle) return true;
            return (
              el.name.toLowerCase().includes(needle) ||
              (el.automationId ?? "").toLowerCase().includes(needle) ||
              el.controlType.toLowerCase().includes(needle)
            );
          });
          if (hit) {
            const obs = await this.observe({
              windowTitle: resolved.query,
              includeElements: true,
              prefix: "wait-element",
            });
            return {
              matched: true,
              timedOut: false,
              elapsedMs: Date.now() - started,
              ...(obs.ok ? { frame: obs.frame, imageBase64: obs.imageBase64 } : {}),
            };
          }
        }
      }

      if (Date.now() - started >= timeoutMs) {
        const obs = await this.observe({
          windowTitle: opts.stability?.windowTitle,
          includeElements: opts.mode === "element",
          prefix: "wait-timeout",
        });
        return {
          matched: false,
          timedOut: true,
          elapsedMs: Date.now() - started,
          ...(obs.ok ? { frame: obs.frame, imageBase64: obs.imageBase64 } : {}),
        };
      }
      await sleep(pollMs);
    }
  }

  compareFrames(frameIdA: string, frameIdB: string): DesktopVisualDiffReport | null {
    const a = this.buffer.getMetadata(frameIdA);
    const b = this.buffer.getMetadata(frameIdB);
    if (!a || !b) return null;
    return compareDesktopFrames(a, b);
  }

  recallFrame(frameId: string): { frame: DesktopFrame; imageBase64: string } | null {
    return this.buffer.recall(frameId);
  }

  getLatestFrame(): DesktopFrame | null {
    return this.buffer.getLatest()?.frame ?? null;
  }

  getHistory(limit = 50): VisualHistoryEntry[] {
    return this.history.list(limit);
  }
}
