/**
 * @calcite/node-agent —— Windows 桌面操控底层驱动（Win32 P/Invoke + System.Drawing + UI Automation）。
 *
 * 架构与安全护栏：
 * - Windows (`win32`) 下懒启动常驻温热 PowerShell Worker（`powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command -`），
 *   加载 `CalciteDesktopNative`（User32 P/Invoke + System.Drawing 截屏 + UIAutomationClient 控件树），
 *   通过行分隔 Base64 JSON 协议通信，避免每次操作冷启动开销。
 * - 每次写/操控类动作（click / drag / typeText / hotkey / scroll / focusWindow / launchApp）执行前强制三重校验：
 *   1. `opts.getSettings().enabled === true`；
 *   2. `!emergencyStopped`；
 *   3. PowerShell Worker 实时活检 Failsafe：鼠标位于屏幕左上角 `(x <= 2 && y <= 2)` 或按下 `Ctrl+Shift+Alt+X` 时，
 *      立即触发 `emergencyStop("failsafe-triggered")` 并中止操作。
 * - 非 Windows 平台平滑返回 `supported: false` 的安全占位实现。
 * - 闲置时自动 `.unref()` 子进程与流句柄，并提供 `dispose()`，绝不挂起测试或主进程退出。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { getProcessSupervisor } from "./process-supervisor.ts";
import {
  DEFAULT_DESKTOP_CONTROL_SETTINGS,
  type DesktopBridge,
  type DesktopControlSettings,
  type DesktopControlStatus,
  type DesktopScreenshotExResult,
  type DesktopUiElement,
  type DesktopWindowInfo,
} from "@calcite/contract";

export interface WindowsDesktopDriverOptions {
  getSettings: () => DesktopControlSettings;
  onEmergencyStop?: (reason: string) => void;
}

export type DisposableDesktopBridge = DesktopBridge & {
  dispose(): void;
};


import {
  POWERSHELL_BOOTSTRAP,
  READY_MARKER,
  RESULT_PREFIX,
  WORKER_TIMEOUT_MS,
  refStream,
  unrefStream,
  type WorkerRequest,
  type WorkerResponse,
} from "./desktop/driver-helpers.ts";

class WarmPowerShellDesktopWorker {
  private child: ChildProcess | null = null;
  private readyPromise: Promise<void> | null = null;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((err: Error) => void) | null = null;
  private stdoutBuf = "";
  private stderrTail = "";
  private nextId = 1;
  private disposed = false;
  private readonly pending = new Map<
    number,
    {
      resolve: (res: WorkerResponse) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private setIdleUnref(): void {
    if (!this.child || this.pending.size > 0) return;
    this.child.unref();
    unrefStream(this.child.stdin);
    unrefStream(this.child.stdout);
    unrefStream(this.child.stderr);
  }

  private setActiveRef(): void {
    if (!this.child) return;
    this.child.ref();
    refStream(this.child.stdin);
    refStream(this.child.stdout);
    refStream(this.child.stderr);
  }

  private ensureStarted(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error("Windows desktop driver has been disposed."));
    }
    if (this.readyPromise && this.child && this.child.exitCode === null) {
      return this.readyPromise;
    }

    this.stdoutBuf = "";
    this.stderrTail = "";
    const child = spawn(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"],
      {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.child = child;
    getProcessSupervisor().register(child, {
      kind: "desktop-driver",
      label: "win32-desktop-ps",
    });

    this.readyPromise = new Promise<void>((resolve, reject) => {
      const initTimer = setTimeout(() => {
        const tail = this.stderrTail.trim() ? `: ${this.stderrTail.trim().slice(0, 300)}` : "";
        reject(new Error(`Windows desktop PowerShell worker startup timeout${tail}`));
      }, 20_000);
      initTimer.unref?.();

      this.readyResolve = () => {
        clearTimeout(initTimer);
        resolve();
      };
      this.readyReject = (err: Error) => {
        clearTimeout(initTimer);
        reject(err);
      };
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (this.stderrTail.length < 4096) {
        this.stderrTail += chunk.toString("utf8");
      }
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString("utf8");
      const lines = this.stdoutBuf.split(/\r?\n/);
      this.stdoutBuf = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line === READY_MARKER) {
          this.readyResolve?.();
          this.readyResolve = null;
          this.readyReject = null;
          this.setIdleUnref();
          continue;
        }
        if (line.startsWith(RESULT_PREFIX)) {
          const jsonText = line.slice(RESULT_PREFIX.length);
          let parsed: WorkerResponse;
          try {
            parsed = JSON.parse(jsonText) as WorkerResponse;
          } catch {
            continue;
          }
          const entry = this.pending.get(parsed.id);
          if (!entry) continue;
          this.pending.delete(parsed.id);
          clearTimeout(entry.timer);
          entry.resolve(parsed);
          this.setIdleUnref();
        }
      }
    });

    const onCrash = (reason: string): void => {
      const err = new Error(reason);
      if (this.readyReject) {
        this.readyReject(err);
        this.readyResolve = null;
        this.readyReject = null;
      }
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(err);
        this.pending.delete(id);
      }
      this.child = null;
      this.readyPromise = null;
    };

    child.on("error", (err) => {
      onCrash(`Windows desktop PowerShell worker error: ${err.message}`);
    });
    child.on("exit", (code) => {
      const tail = this.stderrTail.trim() ? `: ${this.stderrTail.trim().slice(0, 240)}` : "";
      onCrash(`Windows desktop PowerShell worker exited (code=${code ?? "null"})${tail}`);
    });

    try {
      child.stdin?.write(`${POWERSHELL_BOOTSTRAP}\n\n`);
    } catch (err) {
      onCrash(`Failed to write bootstrap to PowerShell worker: ${(err as Error).message}`);
    }

    return this.readyPromise;
  }

  async call(op: string, params: Record<string, unknown> = {}, mutating = false): Promise<WorkerResponse> {
    await this.ensureStarted();
    if (!this.child || !this.child.stdin || this.child.exitCode !== null) {
      throw new Error("Windows desktop PowerShell worker is not running.");
    }
    const id = this.nextId++;
    const payload: WorkerRequest = { id, op, mutating, params };
    const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");

    this.setActiveRef();
    return new Promise<WorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.setIdleUnref();
        reject(new Error(`Desktop command "${op}" timed out after ${WORKER_TIMEOUT_MS}ms`));
      }, WORKER_TIMEOUT_MS);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child!.stdin!.write(`Invoke-CalciteDesktopCmd '${b64}'\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        this.setIdleUnref();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    this.child = null;
    this.readyPromise = null;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Windows desktop driver disposed."));
      this.pending.delete(id);
    }
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    if (child.pid !== undefined && child.exitCode === null) {
      getProcessSupervisor().killSync(child, "SIGKILL");
    }
  }
}

/**
 * 创建 Windows 桌面控制桥接驱动（非 Windows 平台返回 `supported: false` 占位实现）。
 */
export function createWindowsDesktopDriver(opts: WindowsDesktopDriverOptions): DisposableDesktopBridge {
  let emergencyStopped = false;
  let emergencyStopReason: string | undefined;

  const getKillSwitchHint = (): string =>
    opts.getSettings().killSwitchHint?.trim() ||
    DEFAULT_DESKTOP_CONTROL_SETTINGS.killSwitchHint ||
    "Ctrl+Shift+Alt+X 或将鼠标移至屏幕左上角 (0,0)";

  const getStatus = (): DesktopControlStatus => {
    const settings = opts.getSettings();
    return {
      platform: process.platform,
      supported: process.platform === "win32",
      enabled: settings.enabled === true,
      emergencyStopped,
      ...(emergencyStopReason ? { emergencyStopReason } : {}),
      ...(settings.defaultWindowScope?.trim() ? { activeWindowScope: settings.defaultWindowScope.trim() } : {}),
      killSwitchHint: getKillSwitchHint(),
    };
  };

  const emergencyStop = (reason = "manual"): void => {
    emergencyStopped = true;
    emergencyStopReason = reason;
    opts.onEmergencyStop?.(reason);
  };

  const resetEmergencyStop = (): void => {
    emergencyStopped = false;
    emergencyStopReason = undefined;
  };

  if (process.platform !== "win32") {
    const unsupportedErr = `Desktop control driver is only supported on Windows (current platform: ${process.platform}).`;
    return {
      getStatus,
      emergencyStop,
      resetEmergencyStop,
      async listWindows() {
        return [];
      },
      async getUiTree() {
        return { window: null, elements: [] };
      },
      async screenshot() {
        throw new Error(unsupportedErr);
      },
      async focusWindow() {
        return { ok: false, error: unsupportedErr };
      },
      async click() {
        return { ok: false, error: unsupportedErr };
      },
      async drag() {
        return { ok: false, error: unsupportedErr };
      },
      async typeText() {
        return { ok: false, error: unsupportedErr };
      },
      async hotkey() {
        return { ok: false, error: unsupportedErr };
      },
      async scroll() {
        return { ok: false, error: unsupportedErr };
      },
      async launchApp() {
        return { ok: false, error: unsupportedErr };
      },
      async clipboardRead() {
        throw new Error(unsupportedErr);
      },
      async clipboardWrite() {
        return { ok: false };
      },
      dispose() {},
    };
  }

  const worker = new WarmPowerShellDesktopWorker();

  const checkMutatingGuard = (): string | null => {
    const settings = opts.getSettings();
    if (settings.enabled !== true) {
      return "Desktop control is disabled in settings. Enable desktop control before performing mutating actions.";
    }
    if (emergencyStopped) {
      return `Desktop control is halted by emergency stop (${emergencyStopReason ?? "manual"}). Reset emergency stop to resume.`;
    }
    return null;
  };

  const runMutating = async (
    op: string,
    params: Record<string, unknown>,
  ): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> => {
    const guardError = checkMutatingGuard();
    if (guardError) {
      return { ok: false, error: guardError };
    }
    try {
      const res = await worker.call(op, params, true);
      if (res.failsafe) {
        emergencyStop(`failsafe-triggered:${res.failsafe}`);
        return {
          ok: false,
          error: `Emergency stop triggered (${res.failsafe}). Action "${op}" aborted.`,
        };
      }
      if (!res.ok) {
        return { ok: false, error: res.error || `Desktop action "${op}" failed.` };
      }
      const data =
        res.data && typeof res.data === "object" && !Array.isArray(res.data)
          ? (res.data as Record<string, unknown>)
          : {};
      if (data.ok === false) {
        return { ok: false, error: String(data.error ?? `Desktop action "${op}" failed.`), data };
      }
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  return {
    getStatus,
    emergencyStop,
    resetEmergencyStop,

    async listWindows(): Promise<DesktopWindowInfo[]> {
      const res = await worker.call("listWindows", {}, false);
      if (!res.ok) {
        throw new Error(res.error || "Failed to list desktop windows");
      }
      if (!Array.isArray(res.data)) {
        return res.data && typeof res.data === "object" ? [res.data as DesktopWindowInfo] : [];
      }
      return res.data as DesktopWindowInfo[];
    },

    async getUiTree(treeOpts): Promise<{ window: DesktopWindowInfo | null; elements: DesktopUiElement[] }> {
      const res = await worker.call(
        "getUiTree",
        {
          ...(treeOpts?.windowTitle ? { windowTitle: treeOpts.windowTitle } : {}),
          ...(treeOpts?.maxElements !== undefined ? { maxElements: treeOpts.maxElements } : {}),
          ...(treeOpts?.maxDepth !== undefined ? { maxDepth: treeOpts.maxDepth } : {}),
        },
        false,
      );
      if (!res.ok) {
        throw new Error(res.error || "Failed to inspect UI Automation tree");
      }
      const data = (res.data ?? {}) as { window?: DesktopWindowInfo | null; elements?: DesktopUiElement[] | DesktopUiElement };
      const rawEls = data.elements;
      const elements = Array.isArray(rawEls) ? rawEls : rawEls ? [rawEls] : [];
      return {
        window: data.window ?? null,
        elements,
      };
    },

    async screenshot(shotOpts): Promise<{ base64: string; width: number; height: number; activeWindow?: string }> {
      const res = await worker.call(
        "screenshot",
        {
          ...(shotOpts?.windowTitle ? { windowTitle: shotOpts.windowTitle } : {}),
        },
        false,
      );
      if (!res.ok) {
        throw new Error(res.error || "Failed to capture desktop screenshot");
      }
      const data = (res.data ?? {}) as {
        ok?: boolean;
        error?: string;
        base64?: string;
        width?: number;
        height?: number;
        activeWindow?: string;
      };
      if (data.ok === false) {
        throw new Error(data.error || "Failed to capture target window screenshot");
      }
      return {
        base64: String(data.base64 ?? ""),
        width: Number(data.width ?? 0),
        height: Number(data.height ?? 0),
        ...(data.activeWindow ? { activeWindow: data.activeWindow } : {}),
      };
    },

    async screenshotEx(shotOpts): Promise<DesktopScreenshotExResult> {
      const res = await worker.call(
        "screenshotEx",
        {
          ...(shotOpts?.windowTitle ? { windowTitle: shotOpts.windowTitle } : {}),
          ...(shotOpts?.preferBackgroundCapture !== undefined
            ? { preferBackgroundCapture: shotOpts.preferBackgroundCapture }
            : {}),
          ...(shotOpts?.strictWindow !== undefined ? { strictWindow: shotOpts.strictWindow } : {}),
        },
        false,
      );
      if (!res.ok) {
        return {
          ok: false,
          error: res.error || "Failed to capture screenshot",
          base64: "",
          width: 0,
          height: 0,
          bounds: { x: 0, y: 0, width: 0, height: 0 },
          displayScale: 1,
          captureSource: "virtual-screen",
        };
      }
      const data = (res.data ?? {}) as Partial<DesktopScreenshotExResult>;
      if (data.ok === false) {
        return {
          ok: false,
          error: data.error || "window_not_found",
          base64: "",
          width: 0,
          height: 0,
          bounds: { x: 0, y: 0, width: 0, height: 0 },
          displayScale: 1,
          captureSource: "virtual-screen",
        };
      }
      return {
        ok: true,
        base64: String(data.base64 ?? ""),
        width: Number(data.width ?? 0),
        height: Number(data.height ?? 0),
        mimeType: "image/png",
        bounds: data.bounds ?? { x: 0, y: 0, width: Number(data.width ?? 0), height: Number(data.height ?? 0) },
        displayScale: Number(data.displayScale ?? 1),
        captureSource: data.captureSource ?? "virtual-screen",
        ...(data.window ? { window: data.window } : {}),
        ...(data.activeWindow ? { activeWindow: data.activeWindow } : {}),
        ...(data.contentHash ? { contentHash: data.contentHash } : {}),
        ...(Array.isArray(data.lumaGrid) ? { lumaGrid: data.lumaGrid } : {}),
      };
    },

    async captureRegion(regionOpts): Promise<DesktopScreenshotExResult> {
      const res = await worker.call(
        "captureRegion",
        {
          ...(regionOpts.windowTitle ? { windowTitle: regionOpts.windowTitle } : {}),
          x: Math.round(regionOpts.x),
          y: Math.round(regionOpts.y),
          width: Math.round(regionOpts.width),
          height: Math.round(regionOpts.height),
          zoom: regionOpts.zoom ?? 2,
          ...(regionOpts.strictWindow !== undefined ? { strictWindow: regionOpts.strictWindow } : {}),
        },
        false,
      );
      if (!res.ok) {
        return {
          ok: false,
          error: res.error || "Failed to capture region",
          base64: "",
          width: 0,
          height: 0,
          bounds: { x: 0, y: 0, width: 0, height: 0 },
          displayScale: 1,
          captureSource: "region-crop",
        };
      }
      const data = (res.data ?? {}) as Partial<DesktopScreenshotExResult>;
      if (data.ok === false) {
        return {
          ok: false,
          error: data.error || "region_capture_failed",
          base64: "",
          width: 0,
          height: 0,
          bounds: { x: 0, y: 0, width: 0, height: 0 },
          displayScale: 1,
          captureSource: "region-crop",
        };
      }
      return {
        ok: true,
        base64: String(data.base64 ?? ""),
        width: Number(data.width ?? 0),
        height: Number(data.height ?? 0),
        mimeType: "image/png",
        bounds: data.bounds ?? { x: regionOpts.x, y: regionOpts.y, width: regionOpts.width, height: regionOpts.height },
        displayScale: Number(data.displayScale ?? 1),
        captureSource: "region-crop",
        ...(data.window ? { window: data.window } : {}),
        ...(data.activeWindow ? { activeWindow: data.activeWindow } : {}),
        ...(data.contentHash ? { contentHash: data.contentHash } : {}),
        ...(Array.isArray(data.lumaGrid) ? { lumaGrid: data.lumaGrid } : {}),
      };
    },

    async waitForVisualStability(waitOpts): Promise<DesktopScreenshotExResult> {
      const res = await worker.call(
        "waitForVisualStability",
        {
          ...(waitOpts?.windowTitle ? { windowTitle: waitOpts.windowTitle } : {}),
          ...(waitOpts?.strictWindow !== undefined ? { strictWindow: waitOpts.strictWindow } : {}),
          ...(waitOpts?.baselineGrid ? { baselineGrid: waitOpts.baselineGrid } : {}),
          ...(waitOpts?.initialDelayMs !== undefined ? { initialDelayMs: waitOpts.initialDelayMs } : {}),
          ...(waitOpts?.pollIntervalMs !== undefined ? { pollIntervalMs: waitOpts.pollIntervalMs } : {}),
          ...(waitOpts?.stableFramesRequired !== undefined ? { stableFramesRequired: waitOpts.stableFramesRequired } : {}),
          ...(waitOpts?.minStableDurationMs !== undefined ? { minStableDurationMs: waitOpts.minStableDurationMs } : {}),
          ...(waitOpts?.timeoutMs !== undefined ? { timeoutMs: waitOpts.timeoutMs } : {}),
          ...(waitOpts?.requireChangeFirst !== undefined ? { requireChangeFirst: waitOpts.requireChangeFirst } : {}),
          ...(waitOpts?.minChangeRatio !== undefined ? { minChangeRatio: waitOpts.minChangeRatio } : {}),
        },
        false,
      );
      if (!res.ok) {
        return {
          ok: false,
          error: res.error || "wait_stability_failed",
          base64: "",
          width: 0,
          height: 0,
          bounds: { x: 0, y: 0, width: 0, height: 0 },
          displayScale: 1,
          captureSource: "virtual-screen",
        };
      }
      const data = (res.data ?? {}) as Partial<DesktopScreenshotExResult>;
      if (data.ok === false) {
        return {
          ok: false,
          error: data.error || "wait_stability_failed",
          base64: "",
          width: 0,
          height: 0,
          bounds: { x: 0, y: 0, width: 0, height: 0 },
          displayScale: 1,
          captureSource: "virtual-screen",
          ...(data.elapsedMs !== undefined ? { elapsedMs: data.elapsedMs } : {}),
        };
      }
      return {
        ok: true,
        base64: String(data.base64 ?? ""),
        width: Number(data.width ?? 0),
        height: Number(data.height ?? 0),
        mimeType: "image/png",
        bounds: data.bounds ?? { x: 0, y: 0, width: Number(data.width ?? 0), height: Number(data.height ?? 0) },
        displayScale: Number(data.displayScale ?? 1),
        captureSource: data.captureSource ?? "virtual-screen",
        ...(data.window ? { window: data.window } : {}),
        ...(data.activeWindow ? { activeWindow: data.activeWindow } : {}),
        ...(data.contentHash ? { contentHash: data.contentHash } : {}),
        ...(Array.isArray(data.lumaGrid) ? { lumaGrid: data.lumaGrid } : {}),
        ...(Array.isArray(data.changedRegions) ? { changedRegions: data.changedRegions } : {}),
        ...(typeof data.changeRatio === "number" ? { changeRatio: data.changeRatio } : {}),
        ...(data.stability ? { stability: data.stability } : {}),
        ...(typeof data.timedOut === "boolean" ? { timedOut: data.timedOut } : {}),
        ...(typeof data.elapsedMs === "number" ? { elapsedMs: data.elapsedMs } : {}),
      };
    },

    async invokeElement(invokeOpts): Promise<{ ok: boolean; patternUsed?: "invoke" | "value" | "selection" | "toggle"; error?: string }> {
      const res = await runMutating("invokeElement", {
        ...(invokeOpts.windowTitle ? { windowTitle: invokeOpts.windowTitle } : {}),
        ...(invokeOpts.name ? { name: invokeOpts.name } : {}),
        ...(invokeOpts.automationId ? { automationId: invokeOpts.automationId } : {}),
        ...(invokeOpts.controlType ? { controlType: invokeOpts.controlType } : {}),
        action: invokeOpts.action,
        ...(invokeOpts.value !== undefined ? { value: invokeOpts.value } : {}),
      });
      if (!res.ok) return { ok: false, error: res.error };
      const pat = res.data?.patternUsed as "invoke" | "value" | "selection" | "toggle" | undefined;
      return { ok: true, ...(pat ? { patternUsed: pat } : {}) };
    },

    async getCursorPosition(): Promise<{ x: number; y: number } | null> {
      try {
        const res = await worker.call("getCursorPosition", {}, false);
        if (!res.ok || !res.data || typeof res.data !== "object") return null;
        const d = res.data as { x?: number; y?: number };
        if (typeof d.x === "number" && typeof d.y === "number") {
          return { x: d.x, y: d.y };
        }
        return null;
      } catch {
        return null;
      }
    },

    async focusWindow(query: string): Promise<{ ok: boolean; window?: DesktopWindowInfo; error?: string }> {
      const res = await runMutating("focusWindow", { query });
      if (!res.ok) return { ok: false, error: res.error };
      return {
        ok: true,
        ...(res.data?.window ? { window: res.data.window as DesktopWindowInfo } : {}),
      };
    },

    async click(clickOpts): Promise<{ ok: boolean; error?: string }> {
      const res = await runMutating("click", {
        x: Math.round(clickOpts.x),
        y: Math.round(clickOpts.y),
        button: clickOpts.button ?? "left",
        clicks: clickOpts.clicks ?? 1,
      });
      return res.ok ? { ok: true } : { ok: false, error: res.error };
    },

    async drag(dragOpts): Promise<{ ok: boolean; error?: string }> {
      const res = await runMutating("drag", {
        fromX: Math.round(dragOpts.fromX),
        fromY: Math.round(dragOpts.fromY),
        toX: Math.round(dragOpts.toX),
        toY: Math.round(dragOpts.toY),
        durationMs: dragOpts.durationMs ?? 250,
      });
      return res.ok ? { ok: true } : { ok: false, error: res.error };
    },

    async typeText(text: string): Promise<{ ok: boolean; error?: string }> {
      const res = await runMutating("typeText", { text });
      return res.ok ? { ok: true } : { ok: false, error: res.error };
    },

    async hotkey(keys: string[]): Promise<{ ok: boolean; error?: string }> {
      const res = await runMutating("hotkey", { keys });
      return res.ok ? { ok: true } : { ok: false, error: res.error };
    },

    async scroll(scrollOpts): Promise<{ ok: boolean; error?: string }> {
      const res = await runMutating("scroll", {
        delta: Math.round(scrollOpts.delta),
        ...(scrollOpts.x !== undefined ? { x: Math.round(scrollOpts.x) } : {}),
        ...(scrollOpts.y !== undefined ? { y: Math.round(scrollOpts.y) } : {}),
      });
      return res.ok ? { ok: true } : { ok: false, error: res.error };
    },

    async launchApp(target: string, args?: string[]): Promise<{ ok: boolean; pid?: number; error?: string }> {
      const res = await runMutating("launchApp", {
        target,
        ...(args && args.length > 0 ? { args } : {}),
      });
      if (!res.ok) return { ok: false, error: res.error };
      const pid = typeof res.data?.pid === "number" ? res.data.pid : undefined;
      return { ok: true, ...(pid !== undefined ? { pid } : {}) };
    },

    async clipboardRead(): Promise<string> {
      const guardError = checkMutatingGuard();
      if (guardError) throw new Error(guardError);
      const res = await worker.call("clipboardRead", {}, false);
      if (!res.ok) throw new Error(res.error || "Failed to read clipboard");
      const data = (res.data ?? {}) as { text?: string };
      return String(data.text ?? "");
    },

    async clipboardWrite(text: string): Promise<{ ok: boolean }> {
      const res = await runMutating("clipboardWrite", { text });
      return { ok: res.ok };
    },

    dispose(): void {
      worker.dispose();
    },
  };
}
