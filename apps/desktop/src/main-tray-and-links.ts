/**
 * @calcite/desktop —— `calcite://` 深度链接白名单解析与安全分发、浏览器代理分区同步（AR-2）。
 *
 * 严格限定仅接受：
 * - `calcite://graph/<id>[?branch=<branchId>]`
 * - `calcite://run/<id>`
 * - `calcite://mission/<id>[?branch=<branchId>]`
 * 拒绝任意路径穿越、控制字符、未知路由或外部 URL，绝不执行任意代码。
 */
import type { BrowserWindow as BrowserWindowType } from "electron";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { BrowserBridge } from "@calcite/contract";
import type { CalciteDaemon, CalciteDaemonOptions } from "@calcite/daemon";
import { ElectronWorkBrowserHost } from "./work-browser-host.ts";

export type CalciteDeepLinkKind = "graph" | "run" | "mission";

export interface CalciteDeepLinkTarget {
  kind: CalciteDeepLinkKind;
  id: string;
  branchId?: string;
}

const ALLOWED_DEEP_LINK_KINDS: ReadonlySet<string> = new Set(["graph", "run", "mission"]);
const SAFE_DEEP_LINK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_BRANCH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * 纯函数解析并白名单消毒 `calcite://` 深度链接（零 Electron 依赖，支持独立单测）。
 * 非法协议、未知路由、路径穿越或超长/危险 ID 一律返回 `null`。
 */
export function parseCalciteDeepLink(rawUrl: unknown): CalciteDeepLinkTarget | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;
  if (/[\x00-\x1f\x7f\s\\]/.test(trimmed)) return null;
  if (!/^calcite:\/\//i.test(trimmed)) return null;
  // 拒绝原始 URL 中的路径穿越段与编码斜杠/点号，防止 WHATWG URL 解析前静默归一化
  if (/(?:^|\/)\.\.?(?:\/|\?|#|$)|%(?:2e|2f|5c)/i.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol.toLowerCase() !== "calcite:") return null;
  if (parsed.username || parsed.password || parsed.port) return null;

  // 支持 `calcite://graph/<id>`（host=graph, pathname=/<id>）与 `calcite:///graph/<id>` 两种形态
  const segments: string[] = [];
  if (parsed.hostname) {
    segments.push(parsed.hostname.toLowerCase());
  }
  const rawPathSegments = parsed.pathname.split("/").filter((seg) => seg.length > 0);
  for (const seg of rawPathSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return null;
    }
    segments.push(decoded);
  }

  if (segments.length !== 2) return null;
  const [rawKind, rawId] = segments;
  if (!rawKind || !rawId || !ALLOWED_DEEP_LINK_KINDS.has(rawKind)) return null;
  if (!SAFE_DEEP_LINK_ID_RE.test(rawId) || rawId.includes("..")) return null;

  const kind = rawKind as CalciteDeepLinkKind;
  let branchId: string | undefined;
  if (kind === "graph" || kind === "mission") {
    const rawBranch = parsed.searchParams.get("branchId") ?? parsed.searchParams.get("branch");
    if (rawBranch !== null) {
      const cleanBranch = rawBranch.trim();
      if (!SAFE_BRANCH_ID_RE.test(cleanBranch) || cleanBranch.includes("..")) return null;
      branchId = cleanBranch;
    }
  }

  return {
    kind,
    id: rawId,
    ...(branchId ? { branchId } : {}),
  };
}

/** 从进程启动参数或 `second-instance` argv 中提取首个合法 `calcite://` 深度链接。 */
export function extractDeepLinkFromArgv(argv: readonly string[]): CalciteDeepLinkTarget | null {
  for (const arg of argv) {
    if (typeof arg !== "string" || !/^calcite:\/\//i.test(arg.trim())) continue;
    const parsed = parseCalciteDeepLink(arg);
    if (parsed) return parsed;
  }
  return null;
}

export interface DeepLinkQueue {
  enqueueRawUrl(rawUrl: unknown): CalciteDeepLinkTarget | null;
  enqueueFromArgv(argv: readonly string[]): CalciteDeepLinkTarget | null;
  markRendererReady(window: BrowserWindowType): void;
  consumePending(): CalciteDeepLinkTarget | null;
}

/** 管理 `calcite://` 深度链接的冷启动缓冲与热态安全推送（仅推送至受信任主窗口）。 */
export function createDeepLinkQueue(getMainWindow: () => BrowserWindowType | null): DeepLinkQueue {
  let pending: CalciteDeepLinkTarget | null = null;
  let rendererReady = false;

  const deliver = (target: CalciteDeepLinkTarget): void => {
    const win = getMainWindow();
    if (rendererReady && win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send("calcite:deepLink", target);
      return;
    }
    pending = target;
  };

  return {
    enqueueRawUrl(rawUrl: unknown): CalciteDeepLinkTarget | null {
      const target = parseCalciteDeepLink(rawUrl);
      if (!target) return null;
      deliver(target);
      return target;
    },
    enqueueFromArgv(argv: readonly string[]): CalciteDeepLinkTarget | null {
      const target = extractDeepLinkFromArgv(argv);
      if (!target) return null;
      deliver(target);
      return target;
    },
    markRendererReady(window: BrowserWindowType): void {
      rendererReady = true;
      if (pending && !window.isDestroyed() && !window.webContents.isDestroyed()) {
        const next = pending;
        pending = null;
        window.webContents.send("calcite:deepLink", next);
      }
    },
    consumePending(): CalciteDeepLinkTarget | null {
      const next = pending;
      pending = null;
      return next;
    },
  };
}

/** 仅为默认非便携实例注册 `calcite://` 协议处理器（隔离测试与便携版跳过，绝不污染宿主机注册表）。 */
export function registerCalciteProtocolClient(
  appApi: { setAsDefaultProtocolClient?: (protocol: string, path?: string, args?: string[]) => boolean },
  isIsolatedInstance: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (
    isIsolatedInstance ||
    Boolean(env.PORTABLE_EXECUTABLE_DIR?.trim()) ||
    typeof appApi.setAsDefaultProtocolClient !== "function"
  ) {
    return false;
  }
  try {
    if (process.defaultApp && process.argv.length >= 2 && process.argv[1]) {
      return appApi.setAsDefaultProtocolClient("calcite", process.execPath, [resolve(process.argv[1])]);
    }
    return appApi.setAsDefaultProtocolClient("calcite");
  } catch (err) {
    console.warn("[calcite-desktop] 注册 calcite:// 协议失败：", err);
    return false;
  }
}

/** 严格仅同步内置浏览器独立分区代理，绝不触碰主窗口 defaultSession 或宿主机浏览器。 */
export function syncBrowserProxyPartitions(
  sessionApi: typeof import("electron").session,
  target: { mode?: string; proxyRules?: string; proxyBypassRules?: string },
): void {
  const partitions = ["persist:calcite-browser", "calcite-browser-session"];
  for (const part of partitions) {
    try {
      const ses = sessionApi.fromPartition(part);
      if (target.mode === "gateway" && target.proxyRules) {
        void ses.setProxy({
          mode: "fixed_servers",
          proxyRules: target.proxyRules,
          proxyBypassRules: target.proxyBypassRules ?? "<local>;localhost;127.0.0.1;[::1]",
        });
      } else if (target.mode === "direct") {
        void ses.setProxy({ mode: "direct" });
      } else {
        void ses.setProxy({ mode: "system" });
      }
    } catch (err) {
      console.debug("[calcite-desktop] syncBrowserProxyPartitions skipped:", part, err);
    }
  }
}

export type DesktopDaemonOptions = CalciteDaemonOptions & {
  allowFileOrigin?: boolean;
  browserBridge?: BrowserBridge;
};

export interface DaemonRuntimeModule {
  createCalciteDaemon: (opts: DesktopDaemonOptions) => Promise<CalciteDaemon>;
  loadOrCreatePersistentToken: (agentDirectory: string, ephemeral?: boolean) => string;
}

/** 校验已加载 Daemon 模块导出，并提供生产包 `dist/daemon-bundle.mjs` 惰性加载器。 */
export function assertDaemonRuntimeExports(mod: Partial<DaemonRuntimeModule>, label: string): DaemonRuntimeModule {
  if (typeof mod.createCalciteDaemon !== "function" || typeof mod.loadOrCreatePersistentToken !== "function") {
    throw new Error(`${label} 缺少 createCalciteDaemon 或 loadOrCreatePersistentToken 导出`);
  }
  return mod as DaemonRuntimeModule;
}

export async function loadBundledDaemonRuntime(distDir: string): Promise<DaemonRuntimeModule> {
  const bundleUrl = pathToFileURL(resolve(distDir, "daemon-bundle.mjs")).href;
  const mod = (await import(/* webpackIgnore: true */ bundleUrl)) as Partial<DaemonRuntimeModule>;
  return assertDaemonRuntimeExports(mod, "dist/daemon-bundle.mjs");
}

/** 注册全局桌面急停快捷键（占用/异常仅打告警不阻断启动）。 */
export function registerEmergencyStopShortcut(
  globalShortcutApi: typeof import("electron").globalShortcut,
  accelerator: string,
  onTrigger: () => void,
): void {
  try {
    if (!globalShortcutApi.register(accelerator, onTrigger)) {
      console.warn(`[calcite-desktop] 全局急停快捷键注册失败（可能被其他程序占用）：${accelerator}`);
    }
  } catch (err) {
    console.warn("[calcite-desktop] 注册全局急停快捷键异常：", err);
  }
}

export function createWorkBrowserHostForMain(opts: {
  getMainWindow: () => BrowserWindowType | null;
  getActiveDaemon: () => CalciteDaemon | null;
}): ElectronWorkBrowserHost {
  return new ElectronWorkBrowserHost({
    sendToMainWindow: (channel, payload) => {
      const win = opts.getMainWindow();
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(channel, payload);
        return true;
      }
      return false;
    },
    onWindowClosed: (nodeUid) => {
      const activeDaemon = opts.getActiveDaemon();
      if (!activeDaemon) return;
      for (const runId of activeDaemon.controller.listActiveRunIds()) {
        try {
          activeDaemon.controller.emitSignal(runId, {
            nodeUid,
            kind: "exited",
            route: "closed",
            content: "用户已手动关闭独立工作浏览器窗口",
            meta: { reason: "window_closed_by_user" },
          });
        } catch (err) {
          console.debug("[calcite-desktop] emitSignal on closed work-browser skipped:", runId, err);
        }
      }
    },
  });
}
