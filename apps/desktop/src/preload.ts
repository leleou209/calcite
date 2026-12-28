/**
 * Wave 7 · W7-7 Electron preload（sandbox 安全边界）。
 *
 * 只通过 contextBridge 暴露 5 个白名单 IPC + Electron 32+ `webUtils.getPathForFile`，
 * 绝不泄漏 ipcRenderer/require/process 给页面。
 */
import { contextBridge, ipcRenderer, webUtils } from "electron";

interface PickDirectoryOptions {
  title?: string;
  defaultPath?: string;
}

interface PickFilesOptions {
  title?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
}

const calciteDesktop = {
  isDesktop: true as const,
  platform: process.platform as "win32" | "darwin" | "linux",

  /** 主进程内存里的内置 Daemon 连接（0 秒免 Token 直连）。 */
  getDaemonConnection: (): Promise<{ baseUrl: string; token: string }> =>
    ipcRenderer.invoke("calcite:getConnection") as Promise<{ baseUrl: string; token: string }>,

  /** 桌面端直连 RPC：经由 Electron IPC 直达主进程 router.dispatch，不占 HTTP/1.1 连接池。 */
  rpc: (
    method: string,
    params?: unknown,
  ): Promise<
    | { ok: true; result: unknown }
    | { ok: false; error: { code: number; message: string; httpStatus?: number; data?: Record<string, unknown> } }
  > =>
    ipcRenderer.invoke("calcite:rpc", method, params) as Promise<
      | { ok: true; result: unknown }
      | { ok: false; error: { code: number; message: string; httpStatus?: number; data?: Record<string, unknown> } }
    >,

  /** 桌面端直连事件流订阅：直挂主进程 DaemonEventHub（零 SSE 连接数占用）。 */
  subOpen: (req: {
    subId: string;
    kind: "run" | "graph" | "assistant" | "terminal";
    id: string;
    afterSeq?: number;
  }): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("calcite:subOpen", req) as Promise<{ ok: boolean; error?: string }>,

  subClose: (subId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("calcite:subClose", subId) as Promise<{ ok: boolean }>,

  onSubEvent: (cb: (msg: { subId: string; payload: unknown }) => void): (() => void) => {
    if (typeof cb !== "function") return () => undefined;
    const listener = (_event: unknown, rawMsg: unknown): void => {
      if (!rawMsg || typeof rawMsg !== "object") return;
      const obj = rawMsg as { subId?: unknown; payload?: unknown };
      if (typeof obj.subId !== "string" || !obj.subId) return;
      cb({ subId: obj.subId, payload: obj.payload });
    };
    ipcRenderer.on("calcite:subEvent", listener);
    return () => {
      ipcRenderer.removeListener("calcite:subEvent", listener);
    };
  },

  pickDirectory: (opts?: PickDirectoryOptions): Promise<string | null> =>
    ipcRenderer.invoke("calcite:pickDirectory", opts) as Promise<string | null>,

  pickFiles: (opts?: PickFilesOptions): Promise<string[]> =>
    ipcRenderer.invoke("calcite:pickFiles", opts) as Promise<string[]>,

  /** Electron 32+：OS 拖放文件的真实绝对路径（零拷贝，不走 File.path 兼容层）。 */
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),

  revealInFolder: (fullPath: string): Promise<boolean> =>
    ipcRenderer.invoke("calcite:revealInFolder", fullPath) as Promise<boolean>,

  openPath: (fullPath: string): Promise<boolean> =>
    ipcRenderer.invoke("calcite:openPath", fullPath) as Promise<boolean>,

  notify: (opts: { title: string; body: string }): Promise<boolean> =>
    ipcRenderer.invoke("calcite:notify", opts) as Promise<boolean>,

  readPrefs: (): Promise<Record<string, unknown>> =>
    ipcRenderer.invoke("calcite:readPrefs") as Promise<Record<string, unknown>>,

  writePref: (key: string, value: unknown): Promise<boolean> =>
    ipcRenderer.invoke("calcite:writePref", key, value) as Promise<boolean>,

  readClipboardText: (): Promise<string> =>
    ipcRenderer.invoke("calcite:clipboardReadText") as Promise<string>,

  writeClipboardText: (text: string): Promise<boolean> =>
    ipcRenderer.invoke("calcite:clipboardWriteText", text) as Promise<boolean>,

  readClipboardImage: (): Promise<{
    dataBase64: string;
    mimeType: string;
    width: number;
    height: number;
    byteSize: number;
  } | null> =>
    ipcRenderer.invoke("calcite:clipboardReadImage") as Promise<{
      dataBase64: string;
      mimeType: string;
      width: number;
      height: number;
      byteSize: number;
    } | null>,

  windowMinimize: (): Promise<void> =>
    ipcRenderer.invoke("calcite:windowMinimize") as Promise<void>,

  windowToggleMaximize: (): Promise<boolean> =>
    ipcRenderer.invoke("calcite:windowToggleMaximize") as Promise<boolean>,

  windowClose: (): Promise<void> =>
    ipcRenderer.invoke("calcite:windowClose") as Promise<void>,

  windowIsMaximized: (): Promise<boolean> =>
    ipcRenderer.invoke("calcite:windowIsMaximized") as Promise<boolean>,

  onWindowMaximizedChange: (cb: (maximized: boolean) => void): (() => void) => {
    if (typeof cb !== "function") return () => undefined;
    const listener = (_event: unknown, maximized: unknown): void => {
      cb(Boolean(maximized));
    };
    ipcRenderer.on("calcite:windowMaximizedChanged", listener);
    return () => {
      ipcRenderer.removeListener("calcite:windowMaximizedChanged", listener);
    };
  },

  registerBrowserWebContents: (webContentsId: number): Promise<boolean> =>
    ipcRenderer.invoke("calcite:browserRegisterWebContents", webContentsId) as Promise<boolean>,

  unregisterBrowserWebContents: (webContentsId?: number): Promise<boolean> =>
    ipcRenderer.invoke("calcite:browserUnregisterWebContents", webContentsId) as Promise<boolean>,

  desktopEmergencyStop: (reason?: string): Promise<boolean> =>
    ipcRenderer.invoke("calcite:desktopEmergencyStop", reason) as Promise<boolean>,

  clearBrowserSessionData: (partition?: string): Promise<boolean> =>
    ipcRenderer.invoke("calcite:browserClearSession", partition) as Promise<boolean>,

  onBrowserOpenRequest: (cb: (payload: { url?: string }) => void): (() => void) => {
    if (typeof cb !== "function") return () => undefined;
    const listener = (_event: unknown, rawPayload: unknown): void => {
      const obj = rawPayload && typeof rawPayload === "object" ? (rawPayload as { url?: unknown }) : {};
      cb(typeof obj.url === "string" ? { url: obj.url } : {});
    };
    ipcRenderer.on("calcite:browserOpenRequest", listener);
    return () => {
      ipcRenderer.removeListener("calcite:browserOpenRequest", listener);
    };
  },

  onWorkBrowserMount: (
    cb: (payload: { nodeUid: string; tabId: string; url: string; title?: string; partition?: string }) => void,
  ): (() => void) => {
    if (typeof cb !== "function") return () => undefined;
    const listener = (_event: unknown, rawPayload: unknown): void => {
      if (!rawPayload || typeof rawPayload !== "object") return;
      const obj = rawPayload as Record<string, unknown>;
      if (typeof obj.nodeUid !== "string" || typeof obj.url !== "string") return;
      cb({
        nodeUid: obj.nodeUid,
        tabId: typeof obj.tabId === "string" ? obj.tabId : `work-browser:${obj.nodeUid}`,
        url: obj.url,
        ...(typeof obj.title === "string" ? { title: obj.title } : {}),
        ...(typeof obj.partition === "string" ? { partition: obj.partition } : {}),
      });
    };
    ipcRenderer.on("calcite:workBrowserMount", listener);
    return () => {
      ipcRenderer.removeListener("calcite:workBrowserMount", listener);
    };
  },

  onWorkBrowserUnmount: (cb: (payload: { nodeUid: string; tabId: string }) => void): (() => void) => {
    if (typeof cb !== "function") return () => undefined;
    const listener = (_event: unknown, rawPayload: unknown): void => {
      if (!rawPayload || typeof rawPayload !== "object") return;
      const obj = rawPayload as Record<string, unknown>;
      if (typeof obj.nodeUid !== "string") return;
      cb({
        nodeUid: obj.nodeUid,
        tabId: typeof obj.tabId === "string" ? obj.tabId : `work-browser:${obj.nodeUid}`,
      });
    };
    ipcRenderer.on("calcite:workBrowserUnmount", listener);
    return () => {
      ipcRenderer.removeListener("calcite:workBrowserUnmount", listener);
    };
  },

  onWorkBrowserReload: (cb: (payload: { nodeUid: string; tabId: string; url?: string }) => void): (() => void) => {
    if (typeof cb !== "function") return () => undefined;
    const listener = (_event: unknown, rawPayload: unknown): void => {
      if (!rawPayload || typeof rawPayload !== "object") return;
      const obj = rawPayload as Record<string, unknown>;
      if (typeof obj.nodeUid !== "string") return;
      cb({
        nodeUid: obj.nodeUid,
        tabId: typeof obj.tabId === "string" ? obj.tabId : `work-browser:${obj.nodeUid}`,
        ...(typeof obj.url === "string" ? { url: obj.url } : {}),
      });
    };
    ipcRenderer.on("calcite:workBrowserReload", listener);
    return () => {
      ipcRenderer.removeListener("calcite:workBrowserReload", listener);
    };
  },

  onBrowserNewTabRequest: (
    cb: (payload: { url: string; background?: boolean; sourceWebContentsId?: number }) => void,
  ): (() => void) => {
    if (typeof cb !== "function") return () => undefined;
    const listener = (_event: unknown, rawPayload: unknown): void => {
      if (!rawPayload || typeof rawPayload !== "object") return;
      const obj = rawPayload as Record<string, unknown>;
      if (typeof obj.url !== "string" || !obj.url.trim()) return;
      cb({
        url: obj.url.trim(),
        background: Boolean(obj.background),
        ...(typeof obj.sourceWebContentsId === "number" ? { sourceWebContentsId: obj.sourceWebContentsId } : {}),
      });
    };
    ipcRenderer.on("calcite:browserNewTabRequest", listener);
    return () => {
      ipcRenderer.removeListener("calcite:browserNewTabRequest", listener);
    };
  },

  onBrowserAgentActivity: (
    cb: (payload: { action: string; detail?: string; url?: string; webContentsId?: number; busy: boolean }) => void,
  ): (() => void) => {
    if (typeof cb !== "function") return () => undefined;
    const listener = (_event: unknown, rawPayload: unknown): void => {
      if (!rawPayload || typeof rawPayload !== "object") return;
      const obj = rawPayload as Record<string, unknown>;
      cb({
        action: typeof obj.action === "string" ? obj.action : "unknown",
        ...(typeof obj.detail === "string" ? { detail: obj.detail } : {}),
        ...(typeof obj.url === "string" ? { url: obj.url } : {}),
        ...(typeof obj.webContentsId === "number" ? { webContentsId: obj.webContentsId } : {}),
        busy: Boolean(obj.busy),
      });
    };
    ipcRenderer.on("calcite:browserAgentActivity", listener);
    return () => {
      ipcRenderer.removeListener("calcite:browserAgentActivity", listener);
    };
  },

  onDesktopEmergencyStop: (cb: (payload: { reason: string; at: number }) => void): (() => void) => {
    if (typeof cb !== "function") return () => undefined;
    const listener = (_event: unknown, rawPayload: unknown): void => {
      const obj = rawPayload && typeof rawPayload === "object" ? (rawPayload as Record<string, unknown>) : {};
      cb({
        reason: typeof obj.reason === "string" ? obj.reason : "emergency-stop",
        at: typeof obj.at === "number" ? obj.at : Date.now(),
      });
    };
    ipcRenderer.on("calcite:desktopEmergencyStop", listener);
    return () => {
      ipcRenderer.removeListener("calcite:desktopEmergencyStop", listener);
    };
  },

  consumePendingDeepLink: (): Promise<{ kind: "graph" | "run" | "mission"; id: string; branchId?: string } | null> =>
    ipcRenderer.invoke("calcite:consumePendingDeepLink") as Promise<{
      kind: "graph" | "run" | "mission";
      id: string;
      branchId?: string;
    } | null>,

  onDeepLink: (
    cb: (payload: { kind: "graph" | "run" | "mission"; id: string; branchId?: string }) => void,
  ): (() => void) => {
    if (typeof cb !== "function") return () => undefined;
    const listener = (_event: unknown, rawPayload: unknown): void => {
      if (!rawPayload || typeof rawPayload !== "object") return;
      const obj = rawPayload as Record<string, unknown>;
      if (
        (obj.kind !== "graph" && obj.kind !== "run" && obj.kind !== "mission") ||
        typeof obj.id !== "string" ||
        !obj.id
      ) {
        return;
      }
      cb({
        kind: obj.kind,
        id: obj.id,
        ...(typeof obj.branchId === "string" ? { branchId: obj.branchId } : {}),
      });
    };
    ipcRenderer.on("calcite:deepLink", listener);
    return () => {
      ipcRenderer.removeListener("calcite:deepLink", listener);
    };
  },
};

contextBridge.exposeInMainWorld("calciteDesktop", calciteDesktop);
