/**
 * Wave 29 · Electron 实机工作浏览器宿主端口（`WorkBrowserHostPort`）。
 *
 * 将 `work_browser` 节点安全挂载到真实 Electron 载体：
 * - `standalone_window`：独立沙箱 `BrowserWindow`（`sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, 零 preload）；
 * - `headless`：隐藏 `BrowserWindow`（`show: false`），支持真实 Chromium DOM 渲染与 `snapshot()`；
 * - `dock_tab`：通过主窗口白名单 IPC（`calcite:workBrowserMount / Unmount / Reload`）在内置浏览器面板开辟/回收节点专属标签页。
 *
 * 安全红线：
 * - 仅放行 `http://` 与 `https://`（严禁 `file://`、`javascript:`、`data:`）；
 * - 按 `persist:calcite-work-browser-<safeId>` 隔离 Chromium partition，绝不复用主窗口 `defaultSession`；
 * - 网页零 Electron/Node IPC 权限，应用回写一律经本地同源 HTTP App Bridge 完成。
 */
import { createRequire } from "node:module";
import type {
  WorkBrowserHostPort,
  WorkBrowserWindowMountRequest,
} from "@calcite/node-agent";

const _require = createRequire(import.meta.url);

export interface WorkBrowserWindowLike {
  isDestroyed(): boolean;
  loadURL(url: string): Promise<void>;
  show(): void;
  focus(): void;
  close(): void;
  destroy(): void;
  setTitle?(title: string): void;
  webContents: {
    isDestroyed(): boolean;
    reload(): void;
    executeJavaScript<T = unknown>(code: string, userGesture?: boolean): Promise<T>;
    on?(event: string, listener: (...args: unknown[]) => void): unknown;
    setWindowOpenHandler?(handler: (details: { url: string }) => { action: "allow" | "deny" }): void;
  };
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface ElectronWorkBrowserHostOptions {
  /** 测试/自定义注入窗口工厂；缺省使用 Electron `BrowserWindow`。 */
  createWindow?: (opts: {
    title: string;
    show: boolean;
    partition: string;
    width: number;
    height: number;
  }) => WorkBrowserWindowLike;
  /** 向主渲染窗口派发 `dock_tab` 挂载/卸载/重载 IPC 事件。 */
  sendToMainWindow?: (channel: string, payload: Record<string, unknown>) => boolean;
  /** 当用户手动关闭某个独立应用窗口时的可选回调（可用于向运行中图发射退出信号）。 */
  onWindowClosed?: (nodeUid: string) => void;
}

interface MountedEntry {
  nodeUid: string;
  displayMode: WorkBrowserWindowMountRequest["displayMode"];
  url: string;
  title: string;
  partition: string;
  tabId: string;
  window?: WorkBrowserWindowLike;
}

const SAFE_PARTITION_RE = /^[a-zA-Z0-9._:-]{1,96}$/;

export function normalizeWorkBrowserPartition(raw: string | undefined, nodeUid: string): string {
  const cleanedUid = nodeUid.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48) || "node";
  const fallback = `persist:calcite-work-browser-${cleanedUid}`;
  if (!raw || !raw.trim()) return fallback;
  const trimmed = raw.trim();
  if (!SAFE_PARTITION_RE.test(trimmed)) return fallback;
  if (!trimmed.startsWith("persist:calcite-work-browser-") && !trimmed.startsWith("calcite-work-browser-")) {
    return `persist:calcite-work-browser-${trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48)}`;
  }
  return trimmed;
}

export function validateWorkBrowserHttpUrl(rawUrl: string): { ok: true; href: string } | { ok: false; error: string } {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) return { ok: false, error: "工作浏览器 URL 不能为空。" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `无效的工作浏览器 URL：${trimmed}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: `工作浏览器仅允许 http:// 或 https:// 协议，已拒绝：${parsed.protocol}` };
  }
  return { ok: true, href: parsed.href };
}

function defaultCreateWindow(opts: {
  title: string;
  show: boolean;
  partition: string;
  width: number;
  height: number;
}): WorkBrowserWindowLike {
  const electron = _require("electron") as typeof import("electron");
  const win = new electron.BrowserWindow({
    width: opts.width,
    height: opts.height,
    minWidth: 480,
    minHeight: 360,
    show: opts.show,
    title: opts.title,
    autoHideMenuBar: true,
    webPreferences: {
      partition: opts.partition,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });
  return win as unknown as WorkBrowserWindowLike;
}

export class ElectronWorkBrowserHost implements WorkBrowserHostPort {
  private readonly entries = new Map<string, MountedEntry>();
  private readonly createWindowFn: NonNullable<ElectronWorkBrowserHostOptions["createWindow"]>;
  private readonly sendToMainWindowFn: ElectronWorkBrowserHostOptions["sendToMainWindow"];
  private readonly onWindowClosedFn: ElectronWorkBrowserHostOptions["onWindowClosed"];

  constructor(opts: ElectronWorkBrowserHostOptions = {}) {
    this.createWindowFn = opts.createWindow ?? defaultCreateWindow;
    this.sendToMainWindowFn = opts.sendToMainWindow;
    this.onWindowClosedFn = opts.onWindowClosed;
  }

  async mount(req: WorkBrowserWindowMountRequest): Promise<{ ok: boolean; tabId?: string; error?: string }> {
    const check = validateWorkBrowserHttpUrl(req.url);
    if (!check.ok) {
      return { ok: false, error: check.error };
    }
    const safeUrl = check.href;
    const partition = normalizeWorkBrowserPartition(req.partition, req.nodeUid);
    const title = (req.title?.trim() || `方解石应用 · ${req.nodeUid}`).slice(0, 120);
    const tabId = `work-browser:${req.nodeUid}`;

    const existing = this.entries.get(req.nodeUid);
    // 若同节点以同模式已挂载且窗口仍存活，直接导航复用而不重复弹窗
    if (existing && existing.displayMode === req.displayMode && existing.window && !existing.window.isDestroyed()) {
      existing.url = safeUrl;
      existing.title = title;
      existing.window.setTitle?.(title);
      await existing.window.loadURL(safeUrl);
      if (req.displayMode === "standalone_window") {
        existing.window.show();
        existing.window.focus();
      }
      return { ok: true, tabId };
    }

    // 切换模式或旧窗口已失效：先卸载旧宿主
    if (existing) {
      await this.unmount(req.nodeUid);
    }

    if (req.displayMode === "dock_tab") {
      const sent = this.sendToMainWindowFn?.("calcite:workBrowserMount", {
        nodeUid: req.nodeUid,
        tabId,
        url: safeUrl,
        title,
        partition,
      });
      this.entries.set(req.nodeUid, {
        nodeUid: req.nodeUid,
        displayMode: "dock_tab",
        url: safeUrl,
        title,
        partition,
        tabId,
      });
      return { ok: true, tabId, ...(sent === false ? { error: "主窗口尚未就绪，已登记标签页状态" } : {}) };
    }

    // standalone_window / headless：创建沙箱隔离 BrowserWindow
    const win = this.createWindowFn({
      title,
      show: req.displayMode === "standalone_window",
      partition,
      width: 1120,
      height: 760,
    });

    // 安全护栏：拦截非 http(s) 导航与弹窗
    win.webContents.on?.("will-navigate", (ev: unknown, nextUrl: unknown) => {
      if (typeof nextUrl !== "string" || !validateWorkBrowserHttpUrl(nextUrl).ok) {
        (ev as { preventDefault?: () => void })?.preventDefault?.();
      }
    });
    win.webContents.setWindowOpenHandler?.(({ url }) => {
      return validateWorkBrowserHttpUrl(url).ok ? { action: "allow" } : { action: "deny" };
    });

    const entry: MountedEntry = {
      nodeUid: req.nodeUid,
      displayMode: req.displayMode,
      url: safeUrl,
      title,
      partition,
      tabId,
      window: win,
    };
    this.entries.set(req.nodeUid, entry);

    win.on("closed", () => {
      if (this.entries.get(req.nodeUid) === entry) {
        this.entries.delete(req.nodeUid);
        this.onWindowClosedFn?.(req.nodeUid);
      }
    });

    await win.loadURL(safeUrl);
    if (req.displayMode === "standalone_window" && !win.isDestroyed()) {
      win.show();
    }
    return { ok: true, tabId };
  }

  async unmount(nodeUid: string): Promise<void> {
    const entry = this.entries.get(nodeUid);
    if (!entry) return;
    this.entries.delete(nodeUid);

    if (entry.displayMode === "dock_tab") {
      this.sendToMainWindowFn?.("calcite:workBrowserUnmount", {
        nodeUid: entry.nodeUid,
        tabId: entry.tabId,
      });
      return;
    }

    const win = entry.window;
    if (win && !win.isDestroyed()) {
      try {
        win.destroy();
      } catch {
        try {
          win.close();
        } catch {
          /* ignore */
        }
      }
    }
  }

  async reload(nodeUid: string): Promise<void> {
    const entry = this.entries.get(nodeUid);
    if (!entry) return;
    if (entry.displayMode === "dock_tab") {
      this.sendToMainWindowFn?.("calcite:workBrowserReload", {
        nodeUid: entry.nodeUid,
        tabId: entry.tabId,
        url: entry.url,
      });
      return;
    }
    if (entry.window && !entry.window.isDestroyed() && !entry.window.webContents.isDestroyed()) {
      entry.window.webContents.reload();
    }
  }

  async snapshot(nodeUid: string): Promise<{ title?: string; text?: string } | undefined> {
    const entry = this.entries.get(nodeUid);
    if (!entry?.window || entry.window.isDestroyed() || entry.window.webContents.isDestroyed()) {
      return undefined;
    }
    try {
      const res = await entry.window.webContents.executeJavaScript<{ title?: string; text?: string }>(
        `(() => ({ title: String(document.title || ""), text: String(document.body?.innerText || "").slice(0, 12000) }))()`,
        false,
      );
      if (res && typeof res === "object") return res;
    } catch {
      /* ignore snapshot failure */
    }
    return undefined;
  }

  listMountedNodeUids(): string[] {
    return [...this.entries.keys()];
  }

  async disposeAll(): Promise<void> {
    const uids = [...this.entries.keys()];
    for (const uid of uids) {
      await this.unmount(uid);
    }
  }
}
