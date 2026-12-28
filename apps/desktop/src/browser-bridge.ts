/**
 * Electron 内嵌 WebView 浏览器桥接实现（主进程薄门面，AR-2 拆分）。
 *
 * 通过 Electron `webContents.fromId(guestWebContentsId)` 直接操控渲染进程中
 * `<webview>` 对应的 guest WebContents，向 Daemon 与 Node-Agent 暴露统一的
 * `@calcite/contract` `BrowserBridge` 协议；DOM 脚本构建与动作编排分别拆至
 * `./browser-bridge-scripts.ts` 与 `./browser-bridge-actions.ts`。
 */
import { createRequire } from "node:module";
import type {
  BrowserActionResult,
  BrowserBridge,
  BrowserInteractiveElement,
  BrowserPageState,
  BrowserSnapshotResult,
} from "@calcite/contract";
import {
  DEFAULT_ENSURE_OPEN_TIMEOUT_MS,
  DEFAULT_SNAPSHOT_MAX_CHARS,
  DEFAULT_SNAPSHOT_MAX_ELEMENTS,
  DEFAULT_SNAPSHOT_MAX_LINKS,
  buildSnapshotScript,
  clamp,
} from "./browser-bridge-scripts.ts";
import {
  executeBrowserClick,
  executeBrowserEvaluate,
  executeBrowserHistoryNav,
  executeBrowserNavigate,
  executeBrowserScroll,
  executeBrowserSelect,
  executeBrowserType,
  executeBrowserWait,
  readCanGoBack,
  readCanGoForward,
  type BrowserBridgeActionHost,
} from "./browser-bridge-actions.ts";

// 与 main.ts 保持一致：通过 createRequire("electron") 加载内置模块，避免 Electron 33–44 ESM loader 崩溃。
const _require = createRequire(import.meta.url);

export interface GuestNavigationHistoryLike {
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
}

export interface GuestNativeImageLike {
  toPNG(): Buffer;
  getSize(): { width: number; height: number };
}

export interface GuestWebContentsLike {
  readonly id?: number;
  isDestroyed(): boolean;
  getURL(): string;
  getTitle(): string;
  isLoading(): boolean;
  loadURL(url: string): Promise<void>;
  executeJavaScript<T = unknown>(code: string, userGesture?: boolean): Promise<T>;
  capturePage(): Promise<GuestNativeImageLike>;
  reload(): void;
  readonly navigationHistory?: GuestNavigationHistoryLike;
  canGoBack?(): boolean;
  canGoForward?(): boolean;
  goBack?(): void;
  goForward?(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface WebContentsLookup {
  fromId(id: number): GuestWebContentsLike | undefined;
}

export interface BrowserAgentActivityEvent {
  action: string;
  detail?: string;
  url?: string;
  webContentsId?: number;
  busy: boolean;
}

export interface ElectronWebViewBridgeOptions {
  webContentsApi?: WebContentsLookup;
}

function defaultWebContentsLookup(): WebContentsLookup {
  const electron = _require("electron") as typeof import("electron");
  return {
    fromId: (id: number) => electron.webContents.fromId(id) as unknown as GuestWebContentsLike | undefined,
  };
}

export class ElectronWebViewBridge implements BrowserBridge {
  private readonly customWebContentsApi: WebContentsLookup | null;
  private cachedElectronWebContents: WebContentsLookup | null = null;
  private guestId: number | null = null;
  private openPanelRequester: ((opts?: { url?: string }) => void) | null = null;
  private activityNotifier: ((ev: BrowserAgentActivityEvent) => void) | null = null;
  private attachWaiters: Array<() => void> = [];
  private readonly actionHost: BrowserBridgeActionHost;

  constructor(opts?: ElectronWebViewBridgeOptions) {
    this.customWebContentsApi = opts?.webContentsApi ?? null;
    this.actionHost = {
      getGuest: () => this.getGuest(),
      ensureOpen: (openOpts) => this.ensureOpen(openOpts),
      withActivity: (action, detail, fn) => this.withActivity(action, detail, fn),
      waitForLoadEvent: (guest, loadEvent, timeoutMs, trigger, alsoAcceptInPage) =>
        this.waitForLoadEvent(guest, loadEvent, timeoutMs, trigger, alsoAcceptInPage),
    };
  }

  private lookupGuest(id: number): GuestWebContentsLike | undefined {
    const api = this.customWebContentsApi ?? (this.cachedElectronWebContents ??= defaultWebContentsLookup());
    return api.fromId(id);
  }

  private getGuest(): GuestWebContentsLike | null {
    if (this.guestId === null) return null;
    const wc = this.lookupGuest(this.guestId);
    if (!wc || wc.isDestroyed()) {
      this.guestId = null;
      return null;
    }
    return wc;
  }

  private emitActivity(ev: BrowserAgentActivityEvent): void {
    if (!this.activityNotifier) return;
    try {
      this.activityNotifier(ev);
    } catch {
      /* 渲染进程通知异常绝不阻断工具调用 */
    }
  }

  private async withActivity<T>(action: string, detail: string | undefined, fn: () => Promise<T>): Promise<T> {
    const beforeGuest = this.getGuest();
    const beforeUrl = beforeGuest?.getURL();
    const beforeWcId = this.guestId ?? beforeGuest?.id;
    this.emitActivity({
      action,
      ...(detail ? { detail } : {}),
      ...(beforeUrl ? { url: beforeUrl } : {}),
      ...(typeof beforeWcId === "number" ? { webContentsId: beforeWcId } : {}),
      busy: true,
    });
    try {
      return await fn();
    } finally {
      const afterGuest = this.getGuest();
      const afterUrl = afterGuest?.getURL() ?? beforeUrl;
      const afterWcId = this.guestId ?? afterGuest?.id ?? beforeWcId;
      this.emitActivity({
        action,
        ...(detail ? { detail } : {}),
        ...(afterUrl ? { url: afterUrl } : {}),
        ...(typeof afterWcId === "number" ? { webContentsId: afterWcId } : {}),
        busy: false,
      });
    }
  }

  registerGuest(webContentsId: number): void {
    if (typeof webContentsId !== "number" || !Number.isInteger(webContentsId) || webContentsId <= 0) {
      return;
    }
    this.guestId = webContentsId;
    const wc = this.lookupGuest(webContentsId);
    if (wc && !wc.isDestroyed()) {
      wc.once("destroyed", () => {
        if (this.guestId === webContentsId) {
          this.guestId = null;
        }
      });
    }
    const waiters = this.attachWaiters.splice(0, this.attachWaiters.length);
    for (const wake of waiters) {
      wake();
    }
  }

  unregisterGuest(webContentsId?: number): void {
    if (webContentsId === undefined || this.guestId === webContentsId) {
      this.guestId = null;
    }
  }

  setOpenPanelRequester(fn: (opts?: { url?: string }) => void): void {
    this.openPanelRequester = fn;
  }

  setActivityNotifier(fn: (ev: BrowserAgentActivityEvent) => void): void {
    this.activityNotifier = fn;
  }

  async ensureOpen(opts?: { url?: string }): Promise<boolean> {
    if (this.getGuest()) return true;
    try {
      this.openPanelRequester?.(opts);
    } catch {
      /* ignore requester error */
    }
    if (this.getGuest()) return true;

    const deadline = Date.now() + DEFAULT_ENSURE_OPEN_TIMEOUT_MS;
    return await new Promise<boolean>((resolveOpen) => {
      let finished = false;
      const finish = (ok: boolean): void => {
        if (finished) return;
        finished = true;
        clearInterval(poller);
        clearTimeout(timer);
        const idx = this.attachWaiters.indexOf(onAttach);
        if (idx >= 0) this.attachWaiters.splice(idx, 1);
        resolveOpen(ok);
      };
      const onAttach = (): void => {
        if (this.getGuest()) finish(true);
      };
      this.attachWaiters.push(onAttach);
      const poller = setInterval(() => {
        if (this.getGuest()) finish(true);
        else if (Date.now() >= deadline) finish(false);
      }, 100);
      const timer = setTimeout(() => {
        finish(Boolean(this.getGuest()));
      }, DEFAULT_ENSURE_OPEN_TIMEOUT_MS);
    });
  }

  async getState(): Promise<BrowserPageState> {
    const guest = this.getGuest();
    if (!guest) {
      return {
        attached: false,
        url: "",
        title: "",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      };
    }
    return {
      attached: true,
      url: guest.getURL() || "",
      title: guest.getTitle() || "",
      loading: Boolean(guest.isLoading()),
      canGoBack: readCanGoBack(guest),
      canGoForward: readCanGoForward(guest),
    };
  }

  private waitForLoadEvent(
    guest: GuestWebContentsLike,
    loadEvent: "did-finish-load" | "dom-ready",
    timeoutMs: number,
    trigger: () => Promise<void> | void,
    alsoAcceptInPage = false,
  ): Promise<{ ok: boolean; error?: string }> {
    return new Promise((resolveLoad) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        guest.removeListener(loadEvent, onFinish);
        if (alsoAcceptInPage) {
          guest.removeListener("did-navigate-in-page", onFinish);
        }
        guest.removeListener("did-fail-load", onFail);
        guest.removeListener("destroyed", onDestroyed);
      };
      const finish = (result: { ok: boolean; error?: string }): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveLoad(result);
      };
      const onFinish = (): void => {
        finish({ ok: true });
      };
      const onFail = (
        _ev: unknown,
        errorCode: unknown,
        errorDescription: unknown,
        _validatedUrl: unknown,
        isMainFrame: unknown,
      ): void => {
        // ERR_ABORTED (-3) 常见于正常重定向，子帧失败不阻断主页面加载
        if (errorCode === -3 || isMainFrame === false) return;
        const desc =
          typeof errorDescription === "string" && errorDescription
            ? errorDescription
            : `code=${String(errorCode)}`;
        finish({ ok: false, error: `页面加载失败：${desc}` });
      };
      const onDestroyed = (): void => {
        finish({ ok: false, error: "内嵌浏览器视图已关闭。" });
      };

      const timer = setTimeout(() => {
        finish({ ok: false, error: `页面加载超时（${timeoutMs}ms）` });
      }, timeoutMs);

      guest.on(loadEvent, onFinish);
      if (alsoAcceptInPage) {
        guest.on("did-navigate-in-page", onFinish);
      }
      guest.on("did-fail-load", onFail);
      guest.on("destroyed", onDestroyed);

      Promise.resolve()
        .then(() => trigger())
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          // Electron loadURL 在 301/302 重定向时会抛 ERR_ABORTED (-3)，交给 did-finish-load 收敛
          if (/ERR_ABORTED|\(-3\)/.test(msg)) return;
          finish({ ok: false, error: msg });
        });
    });
  }

  navigate(
    url: string,
    opts?: { waitUntil?: "load" | "domcontentloaded"; timeoutMs?: number },
  ): Promise<BrowserActionResult> {
    return executeBrowserNavigate(this.actionHost, url, opts);
  }

  async snapshot(opts?: { maxChars?: number; maxElements?: number }): Promise<BrowserSnapshotResult> {
    return await this.withActivity("snapshot", undefined, async () => {
      if (!this.getGuest()) {
        await this.ensureOpen();
      }
      const guest = this.getGuest();
      if (!guest) {
        throw new Error("内嵌浏览器未附加页面，请先打开网页后再抓取快照。");
      }
      const maxChars = clamp(opts?.maxChars ?? DEFAULT_SNAPSHOT_MAX_CHARS, 1_000, 120_000);
      const maxElements = clamp(opts?.maxElements ?? DEFAULT_SNAPSHOT_MAX_ELEMENTS, 10, 300);
      const script = buildSnapshotScript(maxChars, maxElements, DEFAULT_SNAPSHOT_MAX_LINKS);
      const raw = await guest.executeJavaScript<BrowserSnapshotResult>(script, false);
      const elements: BrowserInteractiveElement[] = Array.isArray(raw?.elements) ? raw.elements : [];
      const links: Array<{ text: string; href: string }> = Array.isArray(raw?.links) ? raw.links : [];
      return {
        url: raw?.url || guest.getURL() || "",
        title: raw?.title || guest.getTitle() || "",
        markdown: typeof raw?.markdown === "string" ? raw.markdown : "",
        elements,
        links,
        capturedAt: typeof raw?.capturedAt === "number" ? raw.capturedAt : Date.now(),
      };
    });
  }

  async screenshot(
    _opts?: { fullPage?: boolean },
  ): Promise<{ base64: string; url: string; title: string; width?: number; height?: number }> {
    return await this.withActivity("screenshot", undefined, async () => {
      const guest = this.getGuest();
      if (!guest) {
        throw new Error("内嵌浏览器未附加页面，无法截屏。");
      }
      const image = await guest.capturePage();
      const png = image.toPNG();
      const size = image.getSize();
      return {
        base64: png.toString("base64"),
        url: guest.getURL() || "",
        title: guest.getTitle() || "",
        width: size.width,
        height: size.height,
      };
    });
  }

  click(target: { ref?: number; selector?: string; text?: string }): Promise<BrowserActionResult> {
    return executeBrowserClick(this.actionHost, target);
  }

  type(target: {
    ref?: number;
    selector?: string;
    text: string;
    clear?: boolean;
    pressEnter?: boolean;
  }): Promise<BrowserActionResult> {
    return executeBrowserType(this.actionHost, target);
  }

  select(target: { ref?: number; selector?: string; value: string }): Promise<BrowserActionResult> {
    return executeBrowserSelect(this.actionHost, target);
  }

  scroll(opts: { direction?: "up" | "down" | "top" | "bottom"; amount?: number; ref?: number }): Promise<BrowserActionResult> {
    return executeBrowserScroll(this.actionHost, opts);
  }

  wait(opts: { ms?: number; selector?: string; text?: string; timeoutMs?: number }): Promise<BrowserActionResult> {
    return executeBrowserWait(this.actionHost, opts);
  }

  evaluate(script: string): Promise<BrowserActionResult> {
    return executeBrowserEvaluate(this.actionHost, script);
  }

  goBack(): Promise<BrowserActionResult> {
    return executeBrowserHistoryNav(this.actionHost, "goBack");
  }

  goForward(): Promise<BrowserActionResult> {
    return executeBrowserHistoryNav(this.actionHost, "goForward");
  }

  reload(): Promise<BrowserActionResult> {
    return executeBrowserHistoryNav(this.actionHost, "reload");
  }
}
