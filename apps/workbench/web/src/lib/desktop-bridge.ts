/**
 * Wave 7 · W7-7 Desktop Bridge（Electron 薄壳能力探测桥）。
 *
 * 浏览器里所有能力都优雅降级为 `null` / no-op，绝不抛错；
 * Electron 壳通过 `preload.ts` 以 contextBridge 暴露 `window.calciteDesktop`。
 *
 * 本模块同时提供 ResourceDrawer 与 FlowCanvas 共用的纯函数：
 * - 原生 HTML5 拖拽载荷（`application/calcite-mount-item`）的构造与解析；
 * - `mount://alias/rel` 的相对路径安全校验与编码。
 */
import type { MountTreeEntry } from "../types.ts";

export type DesktopIpcRpcResponse =
  | { ok: true; result: unknown }
  | {
      ok: false;
      error: {
        code: number;
        message: string;
        httpStatus?: number;
        data?: Record<string, unknown>;
      };
    };

export type DesktopIpcSubKind = "run" | "graph" | "assistant" | "terminal";

export interface DesktopIpcSubOpenRequest {
  subId: string;
  kind: DesktopIpcSubKind;
  id: string;
  afterSeq?: number;
}

export interface DesktopIpcSubEventMessage {
  subId: string;
  payload: unknown;
}

export interface CalciteDesktopBridge {
  readonly isDesktop: true;
  readonly platform: "win32" | "darwin" | "linux";
  getDaemonConnection(): Promise<{ baseUrl: string; token: string }>;
  /** 桌面端直连 IPC 通道（主进程内直达 Daemon router & eventHub，不占 HTTP/SSE 套接字）。 */
  rpc?: (method: string, params?: unknown) => Promise<DesktopIpcRpcResponse>;
  subOpen?: (req: DesktopIpcSubOpenRequest) => Promise<{ ok: boolean; error?: string }>;
  subClose?: (subId: string) => Promise<{ ok: boolean }>;
  onSubEvent?: (cb: (msg: DesktopIpcSubEventMessage) => void) => () => void;
  pickDirectory(opts?: { title?: string; defaultPath?: string }): Promise<string | null>;
  pickFiles(opts?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }): Promise<string[]>;
  getPathForFile(file: File): string;
  revealInFolder(fullPath: string): Promise<void>;
  openPath?: (fullPath: string) => Promise<boolean>;
  notify(opts: { title: string; body: string }): void;
  /** Wave 9 · 跨重启持久化桌面偏好（~/.calcite/agent/workbench-prefs.json）。 */
  readPrefs?: () => Promise<Record<string, unknown>>;
  writePref?: (key: string, value: unknown) => Promise<boolean>;
  /** 原生剪贴板直读/直写（右键菜单粘贴无需触发浏览器权限弹窗）。 */
  readClipboardText?: () => Promise<string>;
  writeClipboardText?: (text: string) => Promise<boolean>;
  readClipboardImage?: () => Promise<ClipboardImagePayload | null>;
  /** 自定义顶栏窗口控制（最小化 / 最大化切换 / 关闭到托盘 / 状态同步）。 */
  windowMinimize?: () => Promise<void>;
  windowToggleMaximize?: () => Promise<boolean>;
  windowClose?: () => Promise<void>;
  windowIsMaximized?: () => Promise<boolean>;
  onWindowMaximizedChange?: (cb: (maximized: boolean) => void) => () => void;
  /** 内嵌 WebView 浏览器桥接与桌面控制全局急停。 */
  registerBrowserWebContents?: (webContentsId: number) => Promise<boolean>;
  unregisterBrowserWebContents?: (webContentsId?: number) => Promise<boolean>;
  clearBrowserSessionData?: (partition?: string) => Promise<boolean>;
  desktopEmergencyStop?: (reason?: string) => Promise<boolean>;
  onBrowserOpenRequest?: (cb: (payload: { url?: string }) => void) => () => void;
  onWorkBrowserMount?: (
    cb: (payload: { nodeUid: string; tabId: string; url: string; title?: string; partition?: string }) => void,
  ) => () => void;
  onWorkBrowserUnmount?: (cb: (payload: { nodeUid: string; tabId: string }) => void) => () => void;
  onWorkBrowserReload?: (cb: (payload: { nodeUid: string; tabId: string; url?: string }) => void) => () => void;
  onBrowserNewTabRequest?: (
    cb: (payload: { url: string; background?: boolean; sourceWebContentsId?: number }) => void,
  ) => () => void;
  onBrowserAgentActivity?: (
    cb: (payload: { action: string; detail?: string; url?: string; webContentsId?: number; busy: boolean }) => void,
  ) => () => void;
  onDesktopEmergencyStop?: (cb: (payload: { reason: string; at: number }) => void) => () => void;
}

declare global {
  interface Window {
    /** Electron preload 注入；浏览器中恒为 undefined。 */
    calciteDesktop?: CalciteDesktopBridge;
  }
}

/** ResourceDrawer → FlowCanvas 的原生拖拽 MIME 类型（Track C1 落位时读取）。 */
export const MOUNT_DRAG_MIME = "application/calcite-mount-item";

/**
 * 与 FlowCanvas `createSourceFromPayload` 完全对齐的附件种类。
 * - `kind`：画布据此选择 `builtin:source-media` / `builtin:source-text`；
 * - `entryKind`：保留资源树语义（目录 / 文件），供节点卡显示与授权判断；
 * - `mediaKind`：原始媒体分类（image/video/audio/text/other）。
 */
export interface MountDragItem {
  alias: string;
  uri: string;
  name: string;
  kind: "image" | "video" | "audio" | "text" | "file";
  entryKind: "dir" | "file";
  mediaKind?: "image" | "video" | "audio" | "text" | "other";
  mimeType?: string;
}

function currentWindow(): Window | null {
  return typeof window === "undefined" ? null : window;
}

/** 浏览器返回 null；Electron 壳内返回已实现全部白名单方法的桥。 */
export function getDesktopBridge(): CalciteDesktopBridge | null {
  const win = currentWindow();
  const candidate = win?.calciteDesktop as Partial<CalciteDesktopBridge> | undefined;
  if (!candidate || candidate.isDesktop !== true) return null;
  if (typeof candidate.getDaemonConnection !== "function") return null;
  if (typeof candidate.pickDirectory !== "function") return null;
  if (typeof candidate.pickFiles !== "function") return null;
  if (typeof candidate.getPathForFile !== "function") return null;
  if (typeof candidate.revealInFolder !== "function") return null;
  if (typeof candidate.notify !== "function") return null;
  if (!["win32", "darwin", "linux"].includes(candidate.platform as string)) return null;
  return candidate as CalciteDesktopBridge;
}

export function isDesktopApp(): boolean {
  return getDesktopBridge() !== null;
}

export type DirectDesktopIpcBridge = CalciteDesktopBridge & {
  rpc: NonNullable<CalciteDesktopBridge["rpc"]>;
  subOpen: NonNullable<CalciteDesktopBridge["subOpen"]>;
  subClose: NonNullable<CalciteDesktopBridge["subClose"]>;
  onSubEvent: NonNullable<CalciteDesktopBridge["onSubEvent"]>;
};

/** 检测当前 Electron preload 是否具备主进程直连 IPC（RPC + EventHub 流）。 */
export function hasDirectDesktopIpc(bridge: CalciteDesktopBridge | null | undefined): bridge is DirectDesktopIpcBridge {
  return Boolean(
    bridge &&
      typeof bridge.rpc === "function" &&
      typeof bridge.subOpen === "function" &&
      typeof bridge.subClose === "function" &&
      typeof bridge.onSubEvent === "function",
  );
}

/** 桌面端弹出原生目录选择器；Web 端返回 null（调用方保留路径输入框）。 */
export async function pickLocalDirectory(opts?: { title?: string; defaultPath?: string }): Promise<string | null> {
  const bridge = getDesktopBridge();
  if (!bridge) return null;
  try {
    const picked = await bridge.pickDirectory(opts);
    return typeof picked === "string" && picked.trim() ? picked : null;
  } catch (err) {
    console.debug("[desktop-bridge] pickDirectory failed:", err);
    return null;
  }
}

/** 桌面端弹出原生多文件选择器（离散单文件/多文件导入）；Web 端返回 null（由调用方走 <input type="file">）。 */
export async function pickLocalFiles(opts?: {
  title?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
}): Promise<string[] | null> {
  const bridge = getDesktopBridge();
  if (!bridge) return null;
  try {
    const picked = await bridge.pickFiles(opts);
    if (!Array.isArray(picked)) return [];
    return picked.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  } catch (err) {
    console.debug("[desktop-bridge] pickFiles failed:", err);
    return null;
  }
}

/** 桌面端在资源管理器中定位文件；Web 端 no-op。 */
export async function revealLocalPath(fullPath: string): Promise<void> {
  const bridge = getDesktopBridge();
  if (!bridge || !fullPath) return;
  try {
    await bridge.revealInFolder(fullPath);
  } catch (err) {
    console.debug("[desktop-bridge] revealInFolder failed:", err);
  }
}

/** W14：桌面端调用本机默认应用打开 Word / PPT / Excel / PDF 等文件。 */
export async function openLocalPath(fullPath: string): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (!bridge?.openPath || !fullPath) return false;
  try {
    return await bridge.openPath(fullPath);
  } catch {
    return false;
  }
}

/**
 * OS 拖放文件 → 真实绝对路径（Electron 32+ `webUtils.getPathForFile`）。
 * Web 端 / 旧 Electron 一律返回 null，由调用方走 File API 降级。
 */
export function getDroppedFilePath(file: unknown): string | null {
  const bridge = getDesktopBridge();
  if (!bridge || !file) return null;
  try {
    const path = bridge.getPathForFile(file as File);
    return typeof path === "string" && path.trim() ? path : null;
  } catch {
    return null;
  }
}

/** 桌面端最小化窗口；Web 端 no-op。 */
export async function windowMinimize(): Promise<void> {
  const bridge = getDesktopBridge();
  if (!bridge?.windowMinimize) return;
  try {
    await bridge.windowMinimize();
  } catch (err) {
    console.debug("[desktop-bridge] windowMinimize failed:", err);
  }
}

/** 桌面端切换最大化/还原窗口并返回当前最大化态；Web 端返回 false。 */
export async function windowToggleMaximize(): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (!bridge?.windowToggleMaximize) return false;
  try {
    return Boolean(await bridge.windowToggleMaximize());
  } catch {
    return false;
  }
}

/** 桌面端关闭窗口（默认最小化到托盘）；Web 端 no-op。 */
export async function windowClose(): Promise<void> {
  const bridge = getDesktopBridge();
  if (!bridge?.windowClose) return;
  try {
    await bridge.windowClose();
  } catch (err) {
    console.debug("[desktop-bridge] windowClose failed:", err);
  }
}

/** 查询桌面窗口是否最大化；Web 端返回 false。 */
export async function windowIsMaximized(): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (!bridge?.windowIsMaximized) return false;
  try {
    return Boolean(await bridge.windowIsMaximized());
  } catch {
    return false;
  }
}

/** 订阅桌面窗口最大化状态变化，返回取消订阅函数；Web 端返回 no-op。 */
export function subscribeWindowMaximized(cb: (maximized: boolean) => void): () => void {
  const bridge = getDesktopBridge();
  if (!bridge?.onWindowMaximizedChange || typeof cb !== "function") return () => undefined;
  try {
    return bridge.onWindowMaximizedChange(cb);
  } catch {
    return () => undefined;
  }
}

/** 桌面端读取持久化偏好字典；Web 端返回空对象。 */
export async function readDesktopPrefs(): Promise<Record<string, unknown>> {
  const bridge = getDesktopBridge();
  if (!bridge?.readPrefs) return {};
  try {
    const prefs = await bridge.readPrefs();
    return prefs && typeof prefs === "object" && !Array.isArray(prefs) ? prefs : {};
  } catch {
    return {};
  }
}

/** 桌面端写入持久化偏好键值；Web 端返回 false。 */
export async function writeDesktopPref(key: string, value: unknown): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (!bridge?.writePref || !key) return false;
  try {
    return Boolean(await bridge.writePref(key, value));
  } catch {
    return false;
  }
}

export interface ClipboardImagePayload {
  dataBase64: string;
  mimeType: string;
  width?: number;
  height?: number;
  byteSize: number;
}

/** 读取系统剪贴板图片：Electron 优先走主进程原生 clipboard.readImage，Web 回退到 navigator.clipboard.read()。 */
export async function readSystemClipboardImage(): Promise<ClipboardImagePayload | null> {
  const bridge = getDesktopBridge();
  if (bridge?.readClipboardImage) {
    try {
      const img = await bridge.readClipboardImage();
      if (img && typeof img.dataBase64 === "string" && img.dataBase64.length > 0) {
        return img;
      }
    } catch (err) {
      console.debug("[desktop-bridge] readClipboardImage fallback:", err);
    }
  }
  if (typeof navigator !== "undefined" && typeof navigator.clipboard?.read === "function") {
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imageType = item.types.find((t) =>
          t === "image/png" || t === "image/jpeg" || t === "image/webp" || t === "image/gif",
        );
        if (!imageType) continue;
        const blob = await item.getType(imageType);
        const buf = await blob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = "";
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
        }
        return {
          dataBase64: btoa(binary),
          mimeType: imageType,
          byteSize: bytes.length,
        };
      }
    } catch {
      return null;
    }
  }
  return null;
}

/** 读取系统剪贴板纯文本：Electron 优先走主进程原生 clipboard，Web 回退到 navigator.clipboard。 */
export async function readSystemClipboardText(): Promise<string | null> {
  const bridge = getDesktopBridge();
  if (bridge?.readClipboardText) {
    try {
      const text = await bridge.readClipboardText();
      return typeof text === "string" ? text : "";
    } catch (err) {
      console.debug("[desktop-bridge] readClipboardImage fallback:", err);
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      return null;
    }
  }
  return null;
}

/** 写入系统剪贴板纯文本：Electron 优先走主进程原生 clipboard，Web 回退到 navigator.clipboard / execCommand。 */
export async function writeSystemClipboardText(text: string): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (bridge?.writeClipboardText) {
    try {
      return Boolean(await bridge.writeClipboardText(text));
    } catch (err) {
      console.debug("[desktop-bridge] readClipboardImage fallback:", err);
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      console.debug("[desktop-bridge] writeClipboardText execCommand fallback:", err);
    }
  }
  if (typeof document !== "undefined") {
    try {
      const a = document.createElement("textarea");
      a.value = text;
      a.style.position = "fixed";
      a.style.opacity = "0";
      document.body.appendChild(a);
      a.select();
      const ok = document.execCommand("copy");
      a.remove();
      return ok;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * 桌面端启动时回填 `themePrefs` 到 localStorage 与 document 根节点，
 * 使跨重启后的自定义画布主题与配色即时生效。
 */
export async function hydrateDesktopPrefs(): Promise<void> {
  const prefs = await readDesktopPrefs();
  const rawBookmarks = prefs.browserBookmarks;
  if (Array.isArray(rawBookmarks)) {
    try {
      const browserMod = await import("./browser-state-store.ts");
      if (browserMod.readBrowserBookmarks().length === 0 && rawBookmarks.length > 0) {
        browserMod.writeBrowserBookmarks(browserMod.normalizeBookmarks(rawBookmarks), { skipDesktopMirror: true });
      }
    } catch (err) {
      console.debug("[desktop-bridge] hydrate bookmarks failed:", err);
    }
  }
  const rawHistory = prefs.browserHistory;
  if (Array.isArray(rawHistory)) {
    try {
      const browserMod = await import("./browser-state-store.ts");
      if (browserMod.readBrowserHistory().length === 0 && rawHistory.length > 0) {
        browserMod.writeBrowserHistory(browserMod.normalizeHistory(rawHistory), { skipDesktopMirror: true });
      }
    } catch (err) {
      console.debug("[desktop-bridge] hydrate history failed:", err);
    }
  }
  const rawTheme = prefs.themePrefs;
  if (!rawTheme || typeof rawTheme !== "object" || Array.isArray(rawTheme)) return;
  try {
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem("calcite.themePrefs.v1", JSON.stringify(rawTheme));
      } catch (err) {
        console.debug("[desktop-bridge] persist themePrefs to localStorage failed:", err);
      }
    }
    const themeMod = await import("./theme-prefs.ts");
    const resolved = themeMod.resolveTheme(themeMod.readThemePrefs());
    themeMod.applyThemeToDocument(resolved);
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new CustomEvent(themeMod.CALCITE_THEME_CHANGED_EVENT, { detail: resolved }));
    }
  } catch (err) {
    console.debug("[desktop-bridge] hydrate themePrefs failed:", err);
  }
}

// ═══════════════════════════════════════════════════════════════════════
// 纯函数：mount:// URI 安全与拖拽载荷（可被 node --test 直接单测）
// ═══════════════════════════════════════════════════════════════════════

export const MOUNT_ALIAS_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const WINDOWS_RESERVED_ALIAS = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Wave 7：挂载列表变更事件，供 ResourceDrawer 通知 Inspector / NodeFocusStudio 实时刷新。 */
export const CALCITE_MOUNTS_CHANGED_EVENT = "calcite:mounts-changed";

export function notifyMountsChanged(): void {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(CALCITE_MOUNTS_CHANGED_EVENT));
  }
}

/** 知识库文档/书柜变更事件，供资源栏入库后通知知识库自动刷新。 */
export const CALCITE_VAULT_CHANGED_EVENT = "calcite:vault-changed";

export function notifyVaultChanged(): void {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(CALCITE_VAULT_CHANGED_EVENT));
  }
}

export function isValidMountAlias(alias: string): boolean {
  return MOUNT_ALIAS_PATTERN.test(alias) && !WINDOWS_RESERVED_ALIAS.test(alias);
}

/**
 * 与后端 MountRegistry 同口径的轻量前置校验：拦截 `..`、绝对路径、NUL、Windows ADS `:`。
 * 只做 UI 侧早失败，真正权威校验永远在 Daemon（四层防逃逸）。
 */
export function isSafeMountRelativePath(relativePath: string): boolean {
  const raw = String(relativePath ?? "");
  if (raw.includes("\0")) return false;
  const normalized = raw.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return false;
  for (const segment of normalized.split("/")) {
    if (segment === ".." || segment === ".") return false;
    if (segment.includes(":")) return false;
  }
  return true;
}

/** `@alias/path` / `mount://alias/path` 统一归一为 `mount://alias/path`。 */
export function toMountUri(alias: string, relativePath: string): string {
  if (alias !== "workspace" && !isValidMountAlias(alias)) throw new Error(`非法挂载别名：${alias}`);
  if (!isSafeMountRelativePath(relativePath)) throw new Error(`非法挂载相对路径：${relativePath}`);
  const rel = relativePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return rel ? `mount://${alias}/${rel}` : `mount://${alias}`;
}

export function buildMountDragPayload(
  alias: string,
  entry: Pick<MountTreeEntry, "name" | "relativePath" | "kind" | "mediaKind" | "mimeType">,
): MountDragItem {
  const mediaKind = entry.kind === "file" ? entry.mediaKind : undefined;
  const kind = entry.kind === "dir"
    ? "text"
    : mediaKind === "image" || mediaKind === "video" || mediaKind === "audio"
      ? mediaKind
      : mediaKind === "text"
        ? "text"
        : mediaKind === "other"
          ? "file"
          : mediaKindOfMime(entry.mimeType, entry.name) === "text"
            ? "text"
            : "file";
  const item: MountDragItem = {
    alias,
    uri: toMountUri(alias, entry.relativePath),
    name: entry.name,
    kind,
    entryKind: entry.kind,
    ...(mediaKind ? { mediaKind } : {}),
    ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
  };
  return item;
}

export function serializeMountDragItem(alias: string, entry: Pick<MountTreeEntry, "name" | "relativePath" | "kind" | "mediaKind" | "mimeType">): string {
  return JSON.stringify(buildMountDragPayload(alias, entry));
}

/** FlowCanvas `onDrop` 侧解析：非法载荷一律返回 null，不抛错。 */
export function parseMountDragItem(raw: string | null | undefined): MountDragItem | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<MountDragItem>;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.alias !== "string" || !isValidMountAlias(parsed.alias)) return null;
    if (typeof parsed.uri !== "string" || (parsed.uri !== `mount://${parsed.alias}` && !parsed.uri.startsWith(`mount://${parsed.alias}/`))) {
      return null;
    }
    if (typeof parsed.name !== "string" || !parsed.name) return null;
    if (!["image", "video", "audio", "text", "file"].includes(parsed.kind as string)) return null;
    const entryKind = parsed.entryKind === "dir" ? "dir" : "file";
    return {
      alias: parsed.alias,
      uri: parsed.uri,
      name: parsed.name,
      kind: parsed.kind as MountDragItem["kind"],
      entryKind,
      ...(parsed.mediaKind ? { mediaKind: parsed.mediaKind } : {}),
      ...(parsed.mimeType ? { mimeType: parsed.mimeType } : {}),
    };
  } catch {
    return null;
  }
}

/** 媒体扩展名 → `MediaAttachmentKind`（供资源抽屉与本地导入共用）。 */
export function mediaKindOfMime(mimeType: string | undefined, fileName = ""): "image" | "video" | "audio" | "text" | "other" {
  const mime = (mimeType ?? "").toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/typescript"
  ) {
    return "text";
  }
  const ext = fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"].includes(ext)) return "image";
  if (["mp4", "webm", "mov", "mkv", "avi"].includes(ext)) return "video";
  if (["mp3", "wav", "ogg", "flac", "m4a"].includes(ext)) return "audio";
  if (["md", "txt", "json", "yaml", "yml", "toml", "ts", "tsx", "js", "jsx", "css", "html", "py", "rs", "go", "java", "sh"].includes(ext)) {
    return "text";
  }
  return "other";
}
