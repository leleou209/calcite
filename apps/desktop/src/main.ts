/**
 * Wave 7 · W7-7 / W7-8 方解石全屏桌面工作台（Electron 极薄壳，AR-2 模块化精简）。
 *
 * Wave 17 去 daemon 化 + 冷启动拆分：主进程薄壳 `dist/main.mjs` 先显示启动闪屏，
 * 再按需惰性加载 `dist/daemon-bundle.mjs`（或开发态 `apps/daemon/src/index.ts`），
 * 窗口辅助、托盘/链接、IPC 动作与滚动日志分别拆至独立模块，保持本文件 <= 800 行。
 */
import * as nodeModule from "node:module";
import type { BrowserWindow as BrowserWindowType, IpcMainInvokeEvent, MenuItemConstructorOptions, Tray as TrayType } from "electron";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { CalciteDaemon } from "@calcite/daemon";
import { ElectronWebViewBridge } from "./browser-bridge.ts";
import { isAllowedWebviewNavigation, isTrustedMainFrame, validateBrowserPartition, validatePrefsStoreLimits, validatePrefWrite } from "./ipc-security.ts";
import { createDesktopLogger, type DesktopLogger } from "./main-logger.ts";
import {
  attachMainWindowLifecycle, attachRendererCrashRecovery, attachWindowContextMenu, buildAppIcon, buildTrayIcon,
  handleDaemonBootFailure, installDefaultAndBrowserPermissionGuards, installDesktopApplicationMenu,
  installSessionPermissionGuards, isUnderOsTempDir, parseAndValidateInstanceArg, probeFreePort, raceWithTimeout,
  readDesktopPrefsFromFile, readWindowState, resolveBuildStamp, resolveLastOpenedProjectDir, safeMkdir,
  waitForSplashVisible, writeWindowState, type PermissionSessionLike, type ScreenApiLike,
} from "./main-window-helpers.ts";
import {
  assertDaemonRuntimeExports, createDeepLinkQueue, createWorkBrowserHostForMain, loadBundledDaemonRuntime,
  registerCalciteProtocolClient, registerEmergencyStopShortcut, syncBrowserProxyPartitions, type DaemonRuntimeModule,
} from "./main-tray-and-links.ts";
import {
  createEnabledMountsReader, createIpcSubRegistry, handleClearBrowserSession, handleClipboardReadImage,
  handleClipboardReadText, handleClipboardWriteText, handleDesktopNotify, handleOpenPath, handlePickDirectory,
  handlePickFiles, handleRevealInFolder, triggerDesktopEmergencyStopImpl,
} from "./main-ipc-helpers.ts";

// 启用 Node/Electron V8 字节码编译缓存，加速二次冷启动（低版本运行时安全跳过）。
try {
  (nodeModule as { enableCompileCache?: () => unknown }).enableCompileCache?.();
} catch (err) {
  console.debug("[calcite-desktop] enableCompileCache skipped:", err);
}

// Electron 33–44 统一通过 createRequire("electron") 加载内置模块。
const _require = nodeModule.createRequire(import.meta.url);
const {
  app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, Notification, screen, session, shell, Tray, webContents,
} = _require("electron") as typeof import("electron") & { screen: ScreenApiLike };

const REPO_ROOT = resolve(__dirname, "../../..");
const DEFAULT_WINDOW = { width: 1440, height: 900, minWidth: 960, minHeight: 620 } as const;
const PREFERRED_DESKTOP_PORT = 19421;
const DAEMON_BOOT_TIMEOUT_MS = 45_000;
const DESKTOP_EMERGENCY_STOP_SHORTCUT = "CommandOrControl+Shift+Alt+X";

export interface DaemonConnection {
  baseUrl: string;
  token: string;
}

const activeInstanceName = parseAndValidateInstanceArg(process.argv);
const INJECTED_DESKTOP_BUILD = process.env.CALCITE_DESKTOP_BUILD;
const INJECTED_BUILD_STAMP = process.env.CALCITE_BUILD_STAMP;
const runtimeEnv: NodeJS.ProcessEnv = process.env;
if (INJECTED_DESKTOP_BUILD && !runtimeEnv.CALCITE_DESKTOP_BUILD) runtimeEnv.CALCITE_DESKTOP_BUILD = INJECTED_DESKTOP_BUILD;
if (INJECTED_BUILD_STAMP && !runtimeEnv.CALCITE_BUILD_STAMP) runtimeEnv.CALCITE_BUILD_STAMP = INJECTED_BUILD_STAMP;

const BUILD_STAMP = resolveBuildStamp({
  injectedBuildStamp: INJECTED_BUILD_STAMP,
  injectedDesktopBuild: INJECTED_DESKTOP_BUILD,
  runtimeEnv,
  distDir: __dirname,
  isPackaged: app.isPackaged,
});
let daemonSourceFallback = false;

/** 默认工作区：优先 --workspace → CALCITE_WORKSPACE → 上次打开的有效非临时项目 → ~/CalciteProjects/default。 */
function defaultWorkspaceDir(): string {
  const wsIdx = process.argv.indexOf("--workspace");
  const cliWs = wsIdx >= 0 ? process.argv[wsIdx + 1]?.trim() : undefined;
  if (cliWs && existsSync(cliWs)) return resolve(cliWs);
  const override = process.env.CALCITE_WORKSPACE?.trim();
  if (override && existsSync(override)) return resolve(override);
  const lastOpened = resolveLastOpenedProjectDir(agentDir(), isUnderOsTempDir);
  if (lastOpened) return lastOpened;
  return join(homedir(), "CalciteProjects", "default");
}

function agentDir(): string {
  const override = process.env.CALCITE_AGENT_DIR?.trim();
  if (override) return resolve(override);
  if (activeInstanceName) return join(app.getPath("userData"), "agent");
  return join(homedir(), ".calcite", "agent");
}

function windowStatePath(): string {
  return join(agentDir(), "window-state.json");
}

function prefsFilePath(): string {
  return join(agentDir(), "workbench-prefs.json");
}

function resourcesPath(): string {
  return (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? REPO_ROOT;
}

/** 前端构建产物：打包 resources/workbench/index.html，开发态 apps/workbench/dist。 */
export function resolveWorkbenchIndex(): string | null {
  const override = process.env.CALCITE_WORKBENCH_INDEX;
  if (override && existsSync(override)) return override;
  const candidate = app.isPackaged
    ? join(resourcesPath(), "workbench", "index.html")
    : join(REPO_ROOT, "apps", "workbench", "dist", "index.html");
  return existsSync(candidate) ? candidate : null;
}

function writeDesktopPref(key: string, value: unknown): boolean {
  const check = validatePrefWrite(key, value);
  if (!check.ok) return false;
  try {
    const current = readDesktopPrefsFromFile(prefsFilePath());
    const next: Record<string, unknown> = Object.assign(Object.create(null) as Record<string, unknown>, current);
    next[check.key] = value;
    const limitsCheck = validatePrefsStoreLimits(next);
    if (!limitsCheck.ok) return false;
    safeMkdir(agentDir());
    const target = prefsFilePath();
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, target);
    } catch (err) {
      try { rmSync(tmp, { force: true }); } catch (cleanupErr) { console.debug("[calcite-desktop] cleanup temp prefs failed:", cleanupErr); }
      throw err;
    }
    return true;
  } catch {
    return false;
  }
}

const enabledMountsReader = createEnabledMountsReader();

function allowedOpenRoots(): string[] {
  const roots = new Set<string>();
  const activeWs = daemon.currentDaemon?.workspaceDir;
  const effectiveWs = typeof activeWs === "string" && activeWs.trim() ? resolve(activeWs) : resolve(defaultWorkspaceDir());
  roots.add(effectiveWs);
  roots.add(resolve(defaultWorkspaceDir()));
  for (const mountPath of enabledMountsReader.getEnabledMountPaths(effectiveWs)) roots.add(mountPath);
  roots.add(resolve(agentDir()));
  roots.add(resolve(tmpdir()));
  return [...roots];
}

function trustedLocalOrigins(): string[] {
  const origins: string[] = [];
  if (daemon.current?.baseUrl) origins.push(daemon.current.baseUrl);
  if (process.env.CALCITE_DEV_URL) origins.push(process.env.CALCITE_DEV_URL);
  return origins;
}

function installLocalAuthInterceptor(connection: DaemonConnection): void {
  const base = connection.baseUrl.replace(/\/+$/, "");
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: [`${base}/api/*`, `${base}/events/*`] },
    (details, callback) => {
      const headers = { ...details.requestHeaders };
      const reqOrigin = headers.Origin ?? headers.origin;
      const frame = (details as { frame?: { origin?: string; url?: string } }).frame;
      const frameUrl = frame?.url ?? "";
      // 严禁向沙箱预览 iframe / 自定义 App iframe 发出的请求注入主 Bearer Token
      const isSandboxedOrigin =
        reqOrigin === "null" ||
        frame?.origin === "null" ||
        /\/api\/mounts\/[^/]+\/preview\//.test(details.url) ||
        /\/api\/mounts\/[^/]+\/preview\//.test(frameUrl) ||
        /\/api\/apps\/[^/]+\/ui\//.test(frameUrl);
      if (!isSandboxedOrigin && !headers.Authorization && !headers.authorization) {
        headers.Authorization = `Bearer ${connection.token}`;
      }
      callback({ requestHeaders: headers });
    },
  );
}

let daemonRuntimePromise: Promise<DaemonRuntimeModule> | null = null;

function resolveDaemonRuntime(): Promise<DaemonRuntimeModule> {
  if (app.isPackaged || process.env.CALCITE_DAEMON_SOURCE === "0") {
    daemonRuntimePromise ??= loadBundledDaemonRuntime(__dirname).catch((err) => {
      daemonRuntimePromise = null;
      throw err;
    });
    return daemonRuntimePromise;
  }
  daemonRuntimePromise ??= (async (): Promise<DaemonRuntimeModule> => {
    try {
      const sourceUrl = pathToFileURL(resolve(REPO_ROOT, "apps", "daemon", "src", "index.ts")).href;
      const mod = (await import(/* webpackIgnore: true */ sourceUrl)) as Partial<DaemonRuntimeModule>;
      const verified = assertDaemonRuntimeExports(mod, "apps/daemon/src/index.ts");
      console.log("[calcite-desktop] 使用 apps/daemon/src 源码进程内托管（无需重建 daemon bundle）");
      return verified;
    } catch (err) {
      daemonSourceFallback = true;
      process.env["CALCITE_DAEMON_SOURCE_FALLBACK"] = "1";
      const detail = err instanceof Error ? err.stack ?? err.message : String(err);
      console.warn(
        `[calcite-desktop][WARN] 源码 Daemon 加载失败，已回落内置打包版 | daemonSourceFallback=${daemonSourceFallback} | buildStamp=${JSON.stringify(BUILD_STAMP)} | error=${detail}`,
      );
      return loadBundledDaemonRuntime(__dirname);
    }
  })().catch((err) => {
    daemonRuntimePromise = null;
    throw err;
  });
  return daemonRuntimePromise;
}

class InProcessDaemonHost {
  private starting: Promise<DaemonConnection> | null = null;
  private connection: DaemonConnection | null = null;
  private daemon: CalciteDaemon | null = null;
  private stopping = false;

  get current(): DaemonConnection | null {
    return this.connection;
  }

  get currentDaemon(): CalciteDaemon | null {
    return this.daemon;
  }

  ensureConnection(): Promise<DaemonConnection> {
    if (this.connection) return Promise.resolve(this.connection);
    if (this.starting) return this.starting;
    this.starting = this.startInternal().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startInternal(): Promise<DaemonConnection> {
    const workspace = defaultWorkspaceDir();
    const agent = agentDir();
    safeMkdir(workspace);
    safeMkdir(agent);
    const indexPath = resolveWorkbenchIndex();
    const uiDist = indexPath ? dirname(indexPath) : undefined;
    const t0 = Date.now();
    const [preferredFree, daemonRuntime] = await Promise.all([
      activeInstanceName ? Promise.resolve(false) : probeFreePort(PREFERRED_DESKTOP_PORT),
      resolveDaemonRuntime(),
    ]);
    console.log(`[calcite-desktop] daemon runtime ready in ${Date.now() - t0}ms (workspace=${workspace})`);
    const token = daemonRuntime.loadOrCreatePersistentToken(agent, false);
    if (!runtimeEnv.CALCITE_DESKTOP_BUILD) {
      runtimeEnv.CALCITE_DESKTOP_BUILD = app.isPackaged ? "prod" : "dev";
    }
    const installMode = !app.isPackaged
      ? "dev"
      : process.env.PORTABLE_EXECUTABLE_DIR?.trim()
        ? "portable"
        : "installed";
    const start = async (port: number): Promise<CalciteDaemon> =>
      daemonRuntime.createCalciteDaemon({
        workspaceDir: workspace,
        agentDir: agent,
        host: "127.0.0.1",
        port,
        token,
        version: app.getVersion(),
        installMode,
        allowFileOrigin: false,
        browserBridge,
        workBrowserHost,
        buildStamp: { ...BUILD_STAMP, sourceFallback: daemonSourceFallback },
        ...(uiDist ? { uiDistDir: uiDist } : {}),
        onBrowserProxyChange: (target) => syncBrowserProxyPartitions(session, target),
        onLaunchUpdateInstaller: async ({ filePath, fileName, assetKind, quitAfterLaunch }) => {
          try {
            const errMsg = await shell.openPath(filePath);
            if (errMsg) {
              return { ok: false, willQuit: false, error: errMsg, detail: `无法启动安装包 ${fileName}：${errMsg}` };
            }
            const shouldQuit = Boolean(quitAfterLaunch && app.isPackaged && assetKind === "installer");
            if (shouldQuit) {
              setTimeout(() => {
                void quitApplication();
              }, 700);
            }
            return {
              ok: true,
              willQuit: shouldQuit,
              detail: shouldQuit
                ? `已启动安装包 ${fileName}，方解石即将自动退出以便完成覆盖升级。`
                : `已启动安装包 ${fileName}，请按向导完成更新。`,
            };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return { ok: false, willQuit: false, error: msg, detail: `启动安装包失败：${msg}` };
          }
        },
      });

    let created: CalciteDaemon;
    try {
      created = await start(preferredFree ? PREFERRED_DESKTOP_PORT : 0);
    } catch (err) {
      if (!preferredFree || !/EADDRINUSE/.test((err as Error).message)) throw err;
      created = await start(0);
    }

    this.daemon = created;
    console.log(`[calcite-desktop] daemon listening at http://${created.address.host}:${created.address.port} in ${Date.now() - t0}ms`);
    const connection: DaemonConnection = {
      baseUrl: `http://${created.address.host}:${created.address.port}`,
      token: created.address.token,
    };
    this.connection = connection;
    return connection;
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    const daemon = this.daemon;
    this.daemon = null;
    this.connection = null;
    if (!daemon) return;
    try {
      await Promise.race([
        daemon.close("desktop-quit"),
        new Promise<void>((resolveTimer) => setTimeout(resolveTimer, 8_000)),
      ]);
    } catch (err) {
      console.error("[calcite-desktop] 关闭内置引擎失败：", err);
    }
  }
}

const browserBridge = new ElectronWebViewBridge();
const daemon = new InProcessDaemonHost();
let desktopLogger: DesktopLogger | null = null;
let mainWindow: BrowserWindowType | null = null;
let tray: TrayType | null = null;
let isQuitting = false;
let quitStarted = false;
let daemonBootFailed = false;
let windowStateTimer: ReturnType<typeof setTimeout> | null = null;
let ipcRpcSeq = 0;
let refreshTrayMenu: (() => void) | null = null;
const ipcSubs = createIpcSubRegistry();
const deepLinkQueue = createDeepLinkQueue(() => mainWindow);
const workBrowserHost = createWorkBrowserHostForMain({
  getMainWindow: () => mainWindow,
  getActiveDaemon: () => daemon.currentDaemon,
});

function ensureDesktopLogger(): DesktopLogger {
  if (desktopLogger) return desktopLogger;
  desktopLogger = createDesktopLogger({ agentDir: agentDir() });
  desktopLogger.installGlobalHooks({ interceptConsole: true });
  return desktopLogger;
}

function cleanupIpcSubsForWebContents(webContentsId: number): void {
  ipcSubs.cleanupForWebContents(webContentsId);
}

function cleanupAllIpcSubs(): void {
  ipcSubs.cleanupAll();
}

browserBridge.setOpenPanelRequester((opts) => {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send("calcite:browserOpenRequest", opts ?? {});
  }
});
browserBridge.setActivityNotifier((ev) => {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send("calcite:browserAgentActivity", ev);
  }
});

function triggerDesktopEmergencyStop(reason: string, showNotification = false): boolean {
  return triggerDesktopEmergencyStopImpl({
    activeDaemon: daemon.currentDaemon,
    mainWindow,
    Notification,
    reason,
    showNotification,
  });
}

function scheduleWindowStateSave(window: BrowserWindowType): void {
  if (windowStateTimer) clearTimeout(windowStateTimer);
  windowStateTimer = setTimeout(() => writeWindowState(windowStatePath(), window), 300);
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createMainWindow(opts: { daemonPending?: boolean } = {}): BrowserWindowType {
  const state = readWindowState(windowStatePath(), screen);
  const icon = buildAppIcon(nativeImage, { isPackaged: app.isPackaged, resourcesDir: resourcesPath(), repoRoot: REPO_ROOT });
  const window = new BrowserWindow({
    ...(state.x !== undefined ? { x: state.x } : {}),
    ...(state.y !== undefined ? { y: state.y } : {}),
    width: state.width,
    height: state.height,
    minWidth: DEFAULT_WINDOW.minWidth,
    minHeight: DEFAULT_WINDOW.minHeight,
    title: "方解石 · Calcite",
    ...(icon ? { icon } : {}),
    backgroundColor: "#EAF2FB",
    titleBarStyle: "hidden",
    show: false,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
    },
  });
  window.setMenuBarVisibility(false);
  const mainWebContentsId = window.webContents.id;
  window.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) cleanupIpcSubsForWebContents(mainWebContentsId);
  });
  window.webContents.on("did-finish-load", () => {
    if (/^https?:\/\//i.test(window.webContents.getURL())) deepLinkQueue.markRendererReady(window);
  });
  window.webContents.once("destroyed", () => cleanupIpcSubsForWebContents(mainWebContentsId));

  attachRendererCrashRecovery({
    window,
    dialog,
    isPackaged: app.isPackaged,
    getIsQuitting: () => isQuitting,
    getReloadTarget: () => process.env.CALCITE_DEV_URL || daemon.current?.baseUrl,
  });
  attachWindowContextMenu(window, Menu);
  window.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    delete webPreferences.preload;
    delete (webPreferences as { preloadURL?: string }).preloadURL;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;

    const partitionCheck = validateBrowserPartition(params?.partition);
    if (!partitionCheck.ok) {
      console.warn(`[calcite-desktop] 已拦截非法或缺失的 webview partition：${JSON.stringify(params?.partition)}`);
      event.preventDefault();
      return;
    }
    const src = typeof params?.src === "string" ? params.src.trim() : "";
    if (src !== "about:blank" && !/^https?:\/\//i.test(src)) {
      console.warn(`[calcite-desktop] 已拦截非法 webview URL：${JSON.stringify(src)}`);
      event.preventDefault();
    }
  });
  attachMainWindowLifecycle({
    window,
    state,
    shell,
    windowStateFile: windowStatePath(),
    scheduleSave: scheduleWindowStateSave,
    getIsQuitting: () => isQuitting,
    getAllowedOrigins: trustedLocalOrigins,
    shouldQuitOnClose: () => daemonBootFailed,
    onQuitRequested: () => void quitApplication(),
    devUrl: process.env.CALCITE_DEV_URL,
    daemonUrl: daemon.current?.baseUrl,
    daemonPending: opts.daemonPending,
    indexHtml: resolveWorkbenchIndex(),
  });
  return window;
}

function installTray(): void {
  tray = new Tray(buildTrayIcon(nativeImage, { isPackaged: app.isPackaged, resourcesDir: resourcesPath(), repoRoot: REPO_ROOT }));
  tray.setToolTip("方解石 · Calcite");
  const refreshMenu = (): void => {
    const connection = daemon.current;
    const template: MenuItemConstructorOptions[] = [
      { label: "显示工作台", click: () => showMainWindow() },
      { label: connection ? "方解石本地引擎 · 运行中" : "方解石本地引擎 · 启动中…", enabled: false },
      { label: "打开数据目录", click: () => void shell.openPath(agentDir()) },
      { type: "separator" },
      { label: "退出方解石", click: () => void quitApplication() },
    ];
    tray?.setContextMenu(Menu.buildFromTemplate(template));
  };
  refreshTrayMenu = refreshMenu;
  refreshMenu();
  setTimeout(refreshMenu, 1_500);
  tray.on("click", () => showMainWindow());
  tray.on("double-click", () => showMainWindow());
}

function registerIpcHandlers(): void {
  const handleTrusted = <TArgs extends unknown[], TRes>(
    channel: string,
    handler: (event: IpcMainInvokeEvent, ...args: TArgs) => TRes,
  ): void => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!isTrustedMainFrame(event, mainWindow, { allowedOrigins: trustedLocalOrigins() })) {
        throw new Error(`Untrusted IPC sender rejected for channel "${channel}"`);
      }
      return handler(event, ...(args as TArgs));
    });
  };

  handleTrusted("calcite:getConnection", async () => {
    const connection = await daemon.ensureConnection();
    return { baseUrl: connection.baseUrl, token: connection.token };
  });

  handleTrusted("calcite:rpc", async (_event, method: unknown, params: unknown) => {
    if (typeof method !== "string" || method.trim().length === 0) {
      return { ok: false, error: { code: -32600, message: "method_required", httpStatus: 400, data: { domainCode: "INVALID_PARAMS" } } };
    }
    await daemon.ensureConnection();
    const activeDaemon = daemon.currentDaemon;
    if (!activeDaemon) {
      return { ok: false, error: { code: -32000, message: "本地内置引擎未就绪", httpStatus: 503, data: { domainCode: "DAEMON_UNAVAILABLE" } } };
    }
    const rpcRes = await activeDaemon.router.dispatch({
      id: ++ipcRpcSeq,
      method,
      params: params === undefined ? {} : params,
    });
    return "error" in rpcRes ? { ok: false, error: rpcRes.error } : { ok: true, result: rpcRes.result };
  });

  // 保持 calcite:subEvent 订阅帧推送通道与主进程安全退订对齐
  handleTrusted("calcite:subOpen", async (event, rawReq: unknown) => {
    const req = (rawReq ?? {}) as { subId?: unknown; kind?: unknown; id?: unknown; afterSeq?: unknown };
    const subId = typeof req.subId === "string" && req.subId.trim().length > 0 ? req.subId.trim() : "";
    const kind = req.kind;
    const id = typeof req.id === "string" ? req.id : "";
    const afterSeq = typeof req.afterSeq === "number" && Number.isFinite(req.afterSeq) ? req.afterSeq : 0;
    if (!subId || !id || (kind !== "run" && kind !== "graph" && kind !== "assistant" && kind !== "terminal")) {
      return { ok: false, error: "invalid_sub_request" };
    }
    await daemon.ensureConnection();
    const activeDaemon = daemon.currentDaemon;
    if (!activeDaemon || event.sender.isDestroyed()) return { ok: false, error: "daemon_unavailable" };
    return ipcSubs.replace(event.sender, subId, (sendFrame) => {
      if (kind === "run") return activeDaemon.eventHub.subscribeRun(id, afterSeq, (after) => activeDaemon.controller.eventsAfter(id, after), sendFrame);
      if (kind === "graph") return activeDaemon.eventHub.subscribeGraph(id, sendFrame);
      if (kind === "assistant") return activeDaemon.eventHub.subscribeAssistant(id, sendFrame);
      if (id === "*") return activeDaemon.eventHub.subscribeAllTerminals(sendFrame);
      const replay = activeDaemon.getTerminalReplay?.(id);
      if (replay && replay.rawBuffer.length > 0) {
        sendFrame({ type: "replay", sessionId: id, seq: replay.rawSeq, data: replay.rawBuffer, timestamp: Date.now() });
      }
      return activeDaemon.eventHub.subscribeTerminal(id, sendFrame);
    });
  });

  handleTrusted("calcite:subClose", (event, rawSubId: unknown) => ipcSubs.close(event.sender.id, rawSubId));
  handleTrusted("calcite:pickDirectory", (_e, opts) => handlePickDirectory(dialog, mainWindow, defaultWorkspaceDir(), opts));
  handleTrusted("calcite:pickFiles", (_e, opts) => handlePickFiles(dialog, mainWindow, opts));
  handleTrusted("calcite:revealInFolder", (_e, fullPath) => handleRevealInFolder(shell, allowedOpenRoots(), fullPath));
  handleTrusted("calcite:openPath", (_e, fullPath) => handleOpenPath(shell, allowedOpenRoots(), fullPath));
  handleTrusted("calcite:notify", (_e, opts) => handleDesktopNotify(Notification, opts));
  handleTrusted("calcite:readPrefs", () => readDesktopPrefsFromFile(prefsFilePath()));
  handleTrusted("calcite:writePref", (_e, key: unknown, value: unknown) => {
    const check = validatePrefWrite(key, value);
    return check.ok ? writeDesktopPref(check.key, value) : false;
  });
  handleTrusted("calcite:clipboardReadText", () => handleClipboardReadText(clipboard));
  handleTrusted("calcite:clipboardWriteText", (_e, rawText: unknown) => handleClipboardWriteText(clipboard, rawText));
  handleTrusted("calcite:clipboardReadImage", () => handleClipboardReadImage(clipboard));
  handleTrusted("calcite:consumePendingDeepLink", () => deepLinkQueue.consumePending());
  handleTrusted("calcite:windowMinimize", (event) => { BrowserWindow.fromWebContents(event.sender)?.minimize(); });
  handleTrusted("calcite:windowToggleMaximize", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });
  handleTrusted("calcite:windowClose", (event) => { BrowserWindow.fromWebContents(event.sender)?.close(); });
  handleTrusted("calcite:windowIsMaximized", (event) => BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false);
  handleTrusted("calcite:browserRegisterWebContents", (_event, rawId: unknown) => {
    if (typeof rawId !== "number" || !Number.isInteger(rawId) || rawId <= 0) return false;
    const guest = webContents.fromId(rawId);
    if (!guest || guest.isDestroyed() || guest.getType() !== "webview") return false;
    browserBridge.registerGuest(rawId);
    return true;
  });
  handleTrusted("calcite:browserUnregisterWebContents", (_event, rawId: unknown) => {
    browserBridge.unregisterGuest(typeof rawId === "number" && Number.isInteger(rawId) && rawId > 0 ? rawId : undefined);
    return true;
  });
  handleTrusted("calcite:desktopEmergencyStop", (_event, rawReason: unknown) =>
    triggerDesktopEmergencyStop(typeof rawReason === "string" && rawReason.trim() ? rawReason.trim() : "ui-button", false),
  );
  handleTrusted("calcite:browserClearSession", (_event, rawPartition: unknown) => handleClearBrowserSession(session, rawPartition));
}

async function quitApplication(): Promise<void> {
  if (quitStarted) return;
  quitStarted = true;
  isQuitting = true;
  if (windowStateTimer) clearTimeout(windowStateTimer);
  if (mainWindow && !mainWindow.isDestroyed()) {
    writeWindowState(windowStatePath(), mainWindow);
    try { mainWindow.destroy(); } catch (err) { console.debug("[calcite-desktop] destroy mainWindow during quit failed:", err); }
    mainWindow = null;
  }
  try { globalShortcut.unregisterAll(); } catch (err) { console.debug("[calcite-desktop] unregisterAll shortcuts during quit failed:", err); }
  try {
    cleanupAllIpcSubs();
    await Promise.race([workBrowserHost.disposeAll().catch(() => undefined), new Promise<void>((r) => setTimeout(r, 2_000))]);
    await daemon.stop();
  } finally {
    tray?.destroy();
    tray = null;
    app.exit(0);
  }
}

async function bootstrap(): Promise<void> {
  app.setName("方解石");
  app.setAppUserModelId("com.calcite.workbench");
  safeMkdir(agentDir());
  const logger = ensureDesktopLogger();
  registerCalciteProtocolClient(app, activeInstanceName !== undefined);
  deepLinkQueue.enqueueFromArgv(process.argv);
  console.log(`[calcite-desktop] buildStamp=${JSON.stringify(BUILD_STAMP)}${activeInstanceName ? ` instance=${activeInstanceName}` : ""}`);
  installDefaultAndBrowserPermissionGuards(session, trustedLocalOrigins);
  registerIpcHandlers();
  installDesktopApplicationMenu({ Menu, shell, getMainWindow: () => mainWindow, showMainWindow, getAgentDir: agentDir, quitApplication });

  mainWindow = createMainWindow({ daemonPending: true });
  installTray();
  mainWindow.on("closed", () => {
    browserBridge.unregisterGuest();
    mainWindow = null;
  });
  registerEmergencyStopShortcut(globalShortcut, DESKTOP_EMERGENCY_STOP_SHORTCUT, () => triggerDesktopEmergencyStop("global-shortcut", true));

  // 先让闪屏窗口完成首帧可见，再惰性导入 17MB Daemon 包，缩短用户可感知冷启动时间。
  if (!process.env.CALCITE_DEV_URL) await waitForSplashVisible(mainWindow, 150);
  const bootTimeoutMs = Number(process.env.CALCITE_DAEMON_BOOT_TIMEOUT_MS) > 0
    ? Number(process.env.CALCITE_DAEMON_BOOT_TIMEOUT_MS)
    : DAEMON_BOOT_TIMEOUT_MS;
  try {
    const connection = await raceWithTimeout(
      daemon.ensureConnection(),
      bootTimeoutMs,
      `本地内置引擎启动超时（>${Math.round(bootTimeoutMs / 1000)}s）`,
    );
    installLocalAuthInterceptor(connection);
    refreshTrayMenu?.();
    if (!process.env.CALCITE_DEV_URL && mainWindow && !mainWindow.isDestroyed()) void mainWindow.loadURL(connection.baseUrl);
  } catch (err) {
    daemonBootFailed = true;
    handleDaemonBootFailure({ err, logFile: logger.logFile, logError: (m, e) => logger.error(m, e), mainWindow, showMainWindow, dialog });
  }
}

if (activeInstanceName !== undefined) {
  const instanceUserData = join(app.getPath("appData"), "@calcite", `desktop-${activeInstanceName}`);
  safeMkdir(instanceUserData);
  app.setPath("userData", instanceUserData);
} else {
  // 确保全新 Windows 环境（%APPDATA%\@calcite 尚不存在）在请求单实例锁前就已创建 userData 目录，
  // 避免 Chromium process_singleton_win 报 0x3 找不到路径而静默退出。
  safeMkdir(app.getPath("userData"));
}

app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("enable-zero-copy");
app.commandLine.appendSwitch("enable-accelerated-2d-canvas");

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("child-process-gone", (_event, details) => {
    console.error(`[calcite-desktop] child-process-gone: type=${details.type} reason=${details.reason} exitCode=${details.exitCode} serviceName=${details.serviceName ?? ""}`);
  });
  app.on("web-contents-created", (_event, contents) => {
    if (contents.getType() !== "webview") return;
    const guestSession = (contents as unknown as { session?: PermissionSessionLike }).session;
    installSessionPermissionGuards(guestSession, trustedLocalOrigins);
    contents.on("will-navigate", (navEvent, nextUrl) => {
      if (!isAllowedWebviewNavigation(nextUrl)) (navEvent as { preventDefault?: () => void })?.preventDefault?.();
    });
    contents.setWindowOpenHandler(({ url, disposition }) => {
      const trimmed = typeof url === "string" ? url.trim() : "";
      if (/^https?:\/\//i.test(trimmed) && mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send("calcite:browserNewTabRequest", { url: trimmed, background: disposition === "background-tab", sourceWebContentsId: contents.id });
      }
      return { action: "deny" };
    });
  });
  app.on("activate", () => {
    if (mainWindow && !mainWindow.isDestroyed()) showMainWindow();
    else if (!isQuitting) {
      mainWindow = createMainWindow({ daemonPending: daemon.current === null });
      mainWindow.on("closed", () => { browserBridge.unregisterGuest(); mainWindow = null; });
    }
  });
  app.on("open-url", (event, url) => {
    (event as { preventDefault?: () => void }).preventDefault?.();
    showMainWindow();
    deepLinkQueue.enqueueRawUrl(url);
  });
  app.on("second-instance", (_event, argv) => {
    showMainWindow();
    if (Array.isArray(argv)) deepLinkQueue.enqueueFromArgv(argv as string[]);
  });
  app.on("window-all-closed", () => undefined);
  app.on("will-quit", () => {
    try { globalShortcut.unregisterAll(); } catch (err) { console.debug("[calcite-desktop] unregisterAll on will-quit failed:", err); }
  });
  app.on("before-quit", (event) => {
    if (isQuitting) return;
    (event as { preventDefault?: () => void }).preventDefault?.();
    void quitApplication();
  });
  void app.whenReady().then(bootstrap);
}
