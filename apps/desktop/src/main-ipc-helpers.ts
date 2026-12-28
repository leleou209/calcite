/**
 * @calcite/desktop —— 主进程白名单 IPC 动作实现模块（AR-2 拆分）。
 *
 * 收敛文件/目录选择器、路径安全打开、通知、剪贴板读写、浏览器分区清理与桌面急停动作，
 * 由 `main.ts` 的受信任通道声明层薄转发调用，保持全部安全边界不变。
 */
import type { BrowserWindow as BrowserWindowType, NativeImage } from "electron";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { CalciteDaemon } from "@calcite/daemon";
import { validateBrowserPartition, validateSafeOpenPath } from "./ipc-security.ts";

export interface EnabledMountsCache {
  getEnabledMountPaths(workspaceDir: string | undefined | null): string[];
  clear(): void;
}

interface MountCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  paths: string[];
}

const MAX_MOUNT_CACHE_WORKSPACES = 16;

/** 带 mtime/size 缓存的 `<workspaceDir>/.calcite/mounts.json` 启用挂载根读取器（供 `allowedOpenRoots()` 复用）。 */
export function createEnabledMountsReader(): EnabledMountsCache {
  const cache = new Map<string, MountCacheEntry>();

  return {
    getEnabledMountPaths(workspaceDir: string | undefined | null): string[] {
      if (typeof workspaceDir !== "string" || !workspaceDir.trim()) return [];
      const mountsFile = join(resolve(workspaceDir.trim()), ".calcite", "mounts.json");
      let st: { mtimeMs: number; ctimeMs: number; size: number };
      try {
        st = statSync(mountsFile);
      } catch {
        cache.delete(mountsFile);
        return [];
      }
      const cached = cache.get(mountsFile);
      if (
        cached &&
        cached.mtimeMs === st.mtimeMs &&
        cached.ctimeMs === st.ctimeMs &&
        cached.size === st.size
      ) {
        return [...cached.paths];
      }
      const paths = new Set<string>();
      try {
        const parsed = JSON.parse(readFileSync(mountsFile, "utf8")) as { mounts?: unknown };
        if (parsed && typeof parsed === "object" && Array.isArray(parsed.mounts)) {
          for (const raw of parsed.mounts) {
            if (!raw || typeof raw !== "object") continue;
            const entry = raw as { enabled?: unknown; path?: unknown };
            if (entry.enabled !== true || typeof entry.path !== "string") continue;
            const trimmed = entry.path.trim();
            if (!trimmed || trimmed.includes("\0") || /^(?:\\\\|\/\/)/.test(trimmed) || !isAbsolute(trimmed)) {
              continue;
            }
            paths.add(resolve(trimmed));
          }
        }
      } catch {
        cache.delete(mountsFile);
        return [];
      }
      const list = [...paths];
      if (cache.size >= MAX_MOUNT_CACHE_WORKSPACES && !cache.has(mountsFile)) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
      cache.set(mountsFile, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, paths: list });
      return [...list];
    },
    clear(): void {
      cache.clear();
    },
  };
}

export async function handlePickDirectory(
  dialog: typeof import("electron").dialog,
  mainWindow: BrowserWindowType | null,
  defaultWorkspace: string,
  rawOptions: unknown,
): Promise<string | null> {
  const options = (rawOptions ?? {}) as { title?: string; defaultPath?: string };
  const dialogOpts = {
    ...(options.title ? { title: options.title } : { title: "选择文件夹" }),
    ...(options.defaultPath ? { defaultPath: options.defaultPath } : { defaultPath: defaultWorkspace }),
    properties: ["openDirectory", "createDirectory"] as Array<"openDirectory" | "createDirectory">,
  };
  const result = mainWindow
    ? await dialog.showOpenDialog(mainWindow, dialogOpts)
    : await dialog.showOpenDialog(dialogOpts);
  return result.canceled ? null : result.filePaths[0] ?? null;
}

export async function handlePickFiles(
  dialog: typeof import("electron").dialog,
  mainWindow: BrowserWindowType | null,
  rawOptions: unknown,
): Promise<string[]> {
  const options = (rawOptions ?? {}) as {
    title?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  };
  const fileOpts = {
    ...(options.title ? { title: options.title } : { title: "选择文件" }),
    properties: ["openFile", "multiSelections"] as Array<"openFile" | "multiSelections">,
    ...(Array.isArray(options.filters)
      ? { filters: options.filters.filter((f) => f && typeof f.name === "string" && Array.isArray(f.extensions)) }
      : {}),
  };
  const result = mainWindow
    ? await dialog.showOpenDialog(mainWindow, fileOpts)
    : await dialog.showOpenDialog(fileOpts);
  return result.canceled ? [] : result.filePaths;
}

export function handleRevealInFolder(
  shell: typeof import("electron").shell,
  allowedRoots: string[],
  fullPath: unknown,
): boolean {
  const check = validateSafeOpenPath(fullPath, allowedRoots, { allowExecutables: true });
  if (!check.ok) return false;
  shell.showItemInFolder(check.resolvedPath);
  return true;
}

export async function handleOpenPath(
  shell: typeof import("electron").shell,
  allowedRoots: string[],
  fullPath: unknown,
): Promise<boolean> {
  const check = validateSafeOpenPath(fullPath, allowedRoots);
  if (!check.ok) return false;
  const err = await shell.openPath(check.resolvedPath);
  return err === "";
}

export function handleDesktopNotify(
  Notification: typeof import("electron").Notification,
  rawOptions: unknown,
): boolean {
  const options = (rawOptions ?? {}) as { title?: string; body?: string };
  if (!Notification.isSupported()) return false;
  new Notification({
    title: typeof options.title === "string" ? options.title : "方解石",
    body: typeof options.body === "string" ? options.body : "",
  }).show();
  return true;
}

export async function handleClipboardReadText(clipboard: typeof import("electron").clipboard): Promise<string> {
  try {
    return await clipboard.readText();
  } catch {
    return "";
  }
}

export function handleClipboardWriteText(
  clipboard: typeof import("electron").clipboard,
  rawText: unknown,
): boolean {
  if (typeof rawText !== "string") return false;
  try {
    clipboard.writeText(rawText);
    return true;
  } catch {
    return false;
  }
}

export function handleClipboardReadImage(clipboard: typeof import("electron").clipboard): {
  dataBase64: string;
  mimeType: string;
  width: number;
  height: number;
  byteSize: number;
} | null {
  try {
    const readImage = (clipboard as unknown as { readImage?: () => NativeImage }).readImage;
    if (typeof readImage !== "function") return null;
    const img = readImage.call(clipboard);
    if (!img || img.isEmpty()) return null;
    const origSize = img.getSize();
    let target = img;
    const maxEdge = 2560;
    if (origSize.width > maxEdge || origSize.height > maxEdge) {
      const scale = maxEdge / Math.max(origSize.width, origSize.height);
      target = img.resize({
        width: Math.max(1, Math.round(origSize.width * scale)),
        height: Math.max(1, Math.round(origSize.height * scale)),
      });
    }
    const pngBuf = target.toPNG();
    if (!pngBuf || pngBuf.length === 0 || pngBuf.length > 12 * 1024 * 1024) return null;
    const finalSize = target.getSize();
    return {
      dataBase64: pngBuf.toString("base64"),
      mimeType: "image/png",
      width: finalSize.width,
      height: finalSize.height,
      byteSize: pngBuf.length,
    };
  } catch {
    return null;
  }
}

export async function handleClearBrowserSession(
  sessionApi: typeof import("electron").session,
  rawPartition: unknown,
): Promise<boolean> {
  const partitions = new Set<string>([
    "persist:calcite-browser",
    "calcite-browser-session",
  ]);
  if (rawPartition !== undefined && rawPartition !== null) {
    const check = validateBrowserPartition(rawPartition);
    if (!check.ok) return false;
    partitions.add(check.partition);
  }
  for (const part of partitions) {
    try {
      const ses = sessionApi.fromPartition(part);
      await ses.clearStorageData();
      await ses.clearCache();
    } catch (err) {
      console.debug("[calcite-desktop] clearBrowserSession partition skipped:", part, err);
    }
  }
  return true;
}

export function triggerDesktopEmergencyStopImpl(opts: {
  activeDaemon: CalciteDaemon | null;
  mainWindow: BrowserWindowType | null;
  Notification: typeof import("electron").Notification;
  reason: string;
  showNotification: boolean;
}): boolean {
  const normalizedReason = opts.reason.trim() || "emergency-stop";
  const at = Date.now();
  try {
    const daemonWithStop = opts.activeDaemon as
      | (CalciteDaemon & { emergencyStopDesktop?: (stopReason?: string) => void })
      | null;
    daemonWithStop?.emergencyStopDesktop?.(normalizedReason);
  } catch (err) {
    console.error("[calcite-desktop] 触发桌面急停失败：", err);
  }
  if (opts.showNotification && opts.Notification.isSupported()) {
    try {
      new opts.Notification({
        title: "方解石 · 电脑控制已急停",
        body: `已立即中止 AI 桌面键鼠操控（${normalizedReason}）`,
      }).show();
    } catch (err) {
      console.debug("[calcite-desktop] emergency stop notification skipped:", err);
    }
  }
  if (opts.mainWindow && !opts.mainWindow.isDestroyed() && !opts.mainWindow.webContents.isDestroyed()) {
    opts.mainWindow.webContents.send("calcite:desktopEmergencyStop", { reason: normalizedReason, at });
  }
  return true;
}

export interface IpcSubSenderLike {
  id: number;
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
}

export interface IpcSubRegistry {
  cleanupForWebContents(webContentsId: number): void;
  cleanupAll(): void;
  replace(sender: IpcSubSenderLike, subId: string, subscribe: (sendFrame: (payload: unknown) => void) => (() => void) | undefined): { ok: boolean; error?: string };
  close(webContentsId: number, rawSubId: unknown): { ok: boolean };
}

export function createIpcSubRegistry(): IpcSubRegistry {
  const byContents = new Map<number, Map<string, () => void>>();

  const cleanupForWebContents = (webContentsId: number): void => {
    const subs = byContents.get(webContentsId);
    if (!subs) return;
    byContents.delete(webContentsId);
    for (const unsub of subs.values()) {
      try {
        unsub();
      } catch (err) {
        console.debug("[calcite-desktop] ipc sub cleanup unsub failed:", err);
      }
    }
  };

  return {
    cleanupForWebContents,
    cleanupAll: () => {
      for (const wcId of [...byContents.keys()]) cleanupForWebContents(wcId);
    },
    replace: (sender, subId, subscribe) => {
      const wcId = sender.id;
      let subs = byContents.get(wcId);
      if (!subs) {
        subs = new Map<string, () => void>();
        byContents.set(wcId, subs);
      }
      const prev = subs.get(subId);
      if (prev) {
        subs.delete(subId);
        try {
          prev();
        } catch (err) {
          console.debug("[calcite-desktop] ipc sub replace unsub failed:", err);
        }
      }
      let unsub: (() => void) | undefined;
      const sendFrame = (payload: unknown): void => {
        if (sender.isDestroyed()) {
          unsub?.();
          byContents.get(wcId)?.delete(subId);
          return;
        }
        try {
          sender.send("calcite:subEvent", { subId, payload });
        } catch {
          unsub?.();
          byContents.get(wcId)?.delete(subId);
        }
      };
      unsub = subscribe(sendFrame);
      if (unsub) {
        if (sender.isDestroyed()) {
          unsub();
          return { ok: false, error: "sender_destroyed" };
        }
        subs.set(subId, unsub);
      }
      return { ok: true };
    },
    close: (webContentsId, rawSubId) => {
      const subId = typeof rawSubId === "string" ? rawSubId : "";
      if (!subId) return { ok: false };
      const subs = byContents.get(webContentsId);
      const unsub = subs?.get(subId);
      if (unsub) {
        subs!.delete(subId);
        if (subs!.size === 0) byContents.delete(webContentsId);
        try {
          unsub();
        } catch (err) {
          console.debug("[calcite-desktop] ipc sub close unsub failed:", err);
        }
      }
      return { ok: true };
    },
  };
}
