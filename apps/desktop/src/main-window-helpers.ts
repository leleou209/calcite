/**
 * @calcite/desktop —— 主窗口配置、实例参数、构建戳、崩恢复、图标与菜单辅助模块（AR-2 拆分）。
 *
 * 从 `main.ts` 拆出的纯辅助与窗口周边装配逻辑，保持 `main.ts` 为 <= 800 行的安全与生命周期核。
 */
import type {
  BrowserWindow as BrowserWindowType,
  MenuItemConstructorOptions,
  NativeImage,
} from "electron";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { classifyMainWindowNavigation, extractHttpOrigin, isAllowedSessionPermission } from "./ipc-security.ts";

export const DEFAULT_WINDOW = { width: 1440, height: 900, minWidth: 960, minHeight: 620 } as const;

/** 16×16 暖纸方解石托盘图标（PNG，保证 Windows Tray 对空图零容忍）。 */
const TRAY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAN0lEQVR4nGMQF5f6TwlmGAEGvNrMMYAGgDTDMP0NQNaMzxDaGIBNMy5DqG8APs3YDBkCSZkQBgCHA371cCOSQgAAAABJRU5ErkJggg==";

export interface BuildStamp {
  gitHead: string;
  dirty: boolean;
  builtAt: string;
  mode: string;
}

export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

export interface DisplayWorkAreaLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenApiLike {
  getAllDisplays(): Array<{ workArea: DisplayWorkAreaLike }>;
  getPrimaryDisplay(): { workArea: DisplayWorkAreaLike };
}

export interface PermissionSessionLike {
  setPermissionRequestHandler?: (
    handler:
      | ((
          webContents: { getURL?: () => string } | null,
          permission: string,
          callback: (permissionGranted: boolean) => void,
          details?: { requestingUrl?: string },
        ) => void)
      | null,
  ) => void;
  setPermissionCheckHandler?: (
    handler:
      | ((
          webContents: { getURL?: () => string } | null,
          permission: string,
          requestingOrigin: string,
          details?: { securityOrigin?: string; requestingUrl?: string },
        ) => boolean)
      | null,
  ) => void;
}

const INSTANCE_NAME_RE = /^(?!.*[. ]$)[A-Za-z0-9._-]{1,48}$/;

/**
 * 解析并严格校验 `--instance <name>` / `--instance=<name>` 参数。
 * 拒绝路径穿越、斜杠、空串或非法字符：违规立即打印错误并以退出码 2 终止，绝不创建任何目录。
 */
export function parseAndValidateInstanceArg(argv: readonly string[]): string | undefined {
  let raw: string | undefined;
  let found = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--instance") {
      found = true;
      raw = argv[i + 1];
      break;
    }
    if (arg !== undefined && arg.startsWith("--instance=")) {
      found = true;
      raw = arg.slice("--instance=".length);
      break;
    }
  }
  if (!found) return undefined;
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw === "." ||
    raw === ".." ||
    /[. ]$/.test(raw) ||
    !INSTANCE_NAME_RE.test(raw)
  ) {
    console.error(
      `[calcite-desktop] 非法的 --instance 参数：${JSON.stringify(raw)}（仅允许匹配 ${INSTANCE_NAME_RE.source} 且不可为 "." / ".."）`,
    );
    process.exit(2);
  }
  return raw;
}

export function resolveBuildStamp(opts: {
  injectedBuildStamp?: string;
  injectedDesktopBuild?: string;
  runtimeEnv: NodeJS.ProcessEnv;
  distDir: string;
  isPackaged: boolean;
}): BuildStamp {
  const raw = opts.injectedBuildStamp ?? opts.runtimeEnv.CALCITE_BUILD_STAMP;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<BuildStamp>;
      if (typeof parsed.gitHead === "string") {
        return {
          gitHead: parsed.gitHead,
          dirty: Boolean(parsed.dirty),
          builtAt: typeof parsed.builtAt === "string" ? parsed.builtAt : "unknown",
          mode: typeof parsed.mode === "string" ? parsed.mode : (opts.injectedDesktopBuild ?? "unknown"),
        };
      }
    } catch (err) {
      console.debug("[calcite-desktop] parse env buildStamp failed:", err);
    }
  }
  try {
    const stampFile = join(opts.distDir, "build-stamp.json");
    if (existsSync(stampFile)) {
      const parsed = JSON.parse(readFileSync(stampFile, "utf8")) as Partial<BuildStamp>;
      if (typeof parsed.gitHead === "string") {
        return {
          gitHead: parsed.gitHead,
          dirty: Boolean(parsed.dirty),
          builtAt: typeof parsed.builtAt === "string" ? parsed.builtAt : "unknown",
          mode: typeof parsed.mode === "string" ? parsed.mode : (opts.injectedDesktopBuild ?? "unknown"),
        };
      }
    }
  } catch (err) {
    console.debug("[calcite-desktop] read build-stamp.json failed:", err);
  }
  return {
    gitHead: "unknown",
    dirty: false,
    builtAt: "unknown",
    mode: opts.injectedDesktopBuild ?? (opts.isPackaged ? "prod" : "dev"),
  };
}

export function safeMkdir(dirPath: string): void {
  try {
    mkdirSync(dirPath, { recursive: true });
  } catch (err) {
    console.error(`[calcite-desktop] 无法创建目录 ${dirPath}：`, err);
  }
}

function isWindowVisibleInWorkArea(
  rect: { x: number; y: number; width: number; height: number },
  area: DisplayWorkAreaLike,
): boolean {
  if (area.width <= 0 || area.height <= 0) return false;
  const overlapX = Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x);
  const overlapY = Math.min(rect.y + rect.height, area.y + area.height) - Math.max(rect.y, area.y);
  const minVisibleX = Math.min(80, Math.max(1, Math.floor(area.width / 2)));
  const minVisibleY = Math.min(40, Math.max(1, Math.floor(area.height / 2)));
  const titleBarReachable = rect.y >= area.y - 20 && rect.y < area.y + area.height - minVisibleY;
  return overlapX >= minVisibleX && overlapY >= minVisibleY && titleBarReachable;
}

function centerOnWorkArea(
  width: number,
  height: number,
  maximized: boolean,
  primary: DisplayWorkAreaLike,
): WindowState {
  const clampedW = Math.min(width, Math.max(DEFAULT_WINDOW.minWidth, primary.width));
  const clampedH = Math.min(height, Math.max(DEFAULT_WINDOW.minHeight, primary.height));
  return {
    x: Math.round(primary.x + Math.max(0, (primary.width - clampedW) / 2)),
    y: Math.round(primary.y + Math.max(0, (primary.height - clampedH) / 2)),
    width: Math.round(clampedW),
    height: Math.round(clampedH),
    maximized,
  };
}

export function readWindowState(statePath: string, screenApi?: ScreenApiLike): WindowState {
  let state: WindowState = { width: DEFAULT_WINDOW.width, height: DEFAULT_WINDOW.height, maximized: false };
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as Partial<WindowState>;
    const width =
      typeof raw.width === "number" && Number.isFinite(raw.width) && raw.width >= DEFAULT_WINDOW.minWidth
        ? Math.round(raw.width)
        : DEFAULT_WINDOW.width;
    const height =
      typeof raw.height === "number" && Number.isFinite(raw.height) && raw.height >= DEFAULT_WINDOW.minHeight
        ? Math.round(raw.height)
        : DEFAULT_WINDOW.height;
    state = {
      ...(typeof raw.x === "number" && Number.isFinite(raw.x) ? { x: Math.round(raw.x) } : {}),
      ...(typeof raw.y === "number" && Number.isFinite(raw.y) ? { y: Math.round(raw.y) } : {}),
      width,
      height,
      maximized: raw.maximized === true,
    };
  } catch {
    state = { width: DEFAULT_WINDOW.width, height: DEFAULT_WINDOW.height, maximized: false };
  }

  if (screenApi && state.x !== undefined && state.y !== undefined) {
    try {
      const displays = screenApi.getAllDisplays();
      const rect = { x: state.x, y: state.y, width: state.width, height: state.height };
      const visible = displays.some((d) => d?.workArea && isWindowVisibleInWorkArea(rect, d.workArea));
      if (!visible) {
        const primary = screenApi.getPrimaryDisplay()?.workArea ?? displays[0]?.workArea;
        if (primary) {
          return centerOnWorkArea(state.width, state.height, state.maximized, primary);
        }
        return { width: state.width, height: state.height, maximized: state.maximized };
      }
    } catch {
      /* screen 不可用时回退不带坐标的默认居中 */
      return { width: state.width, height: state.height, maximized: state.maximized };
    }
  }
  return state;
}

export function writeWindowState(statePath: string, window: BrowserWindowType): void {
  try {
    if (window.isDestroyed() || window.isMinimized()) return;
    const maximized = window.isMaximized();
    const winWithNormal = window as BrowserWindowType & {
      getNormalBounds?: () => { x: number; y: number; width: number; height: number };
    };
    const bounds =
      maximized && typeof winWithNormal.getNormalBounds === "function"
        ? winWithNormal.getNormalBounds()
        : window.getBounds();
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return;
    const state: WindowState = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(DEFAULT_WINDOW.minWidth, Math.round(bounds.width)),
      height: Math.max(DEFAULT_WINDOW.minHeight, Math.round(bounds.height)),
      maximized,
    };
    safeMkdir(dirname(statePath));
    const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, statePath);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch (cleanupErr) {
        console.debug("[calcite-desktop] cleanup temp window-state failed:", cleanupErr);
      }
      throw err;
    }
  } catch (err) {
    console.error("[calcite-desktop] 保存窗口状态失败：", err);
  }
}

export function probeFreePort(port: number): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const srv = createNetServer();
    srv.unref();
    srv.once("error", () => resolveProbe(false));
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolveProbe(true));
    });
  });
}

export function readDesktopPrefsFromFile(filePath: string): Record<string, unknown> {
  try {
    if (!existsSync(filePath)) return {};
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function desktopBootSplashUrl(): string {
  const html =
    "<!doctype html><html><head><meta charset='utf-8'><title>方解石 · Calcite</title>" +
    "<style>html,body{margin:0;height:100%;background:#EAF2FB;color:#17171A;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;display:grid;place-items:center;-webkit-app-region:drag}" +
    ".wrap{display:flex;flex-direction:column;align-items:center;gap:14px}" +
    ".gem{width:28px;height:28px;border-radius:7px;background:linear-gradient(135deg,#EAB308,#F59E0B);transform:rotate(45deg);animation:p 1.2s ease-in-out infinite}" +
    ".txt{font-size:13px;letter-spacing:.02em;opacity:.72}@keyframes p{0%,100%{transform:rotate(45deg) scale(.94);opacity:.78}50%{transform:rotate(45deg) scale(1.06);opacity:1}}</style>" +
    "</head><body><div class='wrap'><div class='gem'></div><div class='txt'>正在唤醒方解石工作台…</div></div></body></html>";
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 本地引擎启动失败/超时时加载的恢复页（展示错误、日志路径与退出按钮，避免永久停留在启动闪屏）。 */
export function buildDaemonBootErrorUrl(opts: { errorMessage: string; logPath: string }): string {
  const safeErr = escapeHtml(opts.errorMessage || "未知错误");
  const safeLog = escapeHtml(opts.logPath || "");
  const html =
    "<!doctype html><html><head><meta charset='utf-8'><title>方解石 · 本地引擎启动失败</title>" +
    "<style>html,body{margin:0;height:100%;background:#0F172A;color:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;display:grid;place-items:center;-webkit-app-region:drag}" +
    ".card{max-width:560px;width:calc(100vw - 48px);padding:26px 28px;border-radius:14px;background:#1E293B;border:1px solid #334155;box-shadow:0 18px 44px rgba(0,0,0,.45);-webkit-app-region:no-drag}" +
    "h2{margin:0 0 10px;font-size:18px;color:#F8FAFC}p{margin:0 0 12px;font-size:13px;line-height:1.6;color:#CBD5E1}" +
    "pre{margin:0 0 14px;padding:10px 12px;border-radius:8px;background:#0F172A;border:1px solid #334155;color:#FCA5A5;font-size:12px;white-space:pre-wrap;word-break:break-word;max-height:180px;overflow:auto}" +
    "code{background:#0F172A;padding:2px 6px;border-radius:5px;color:#FDE68A;word-break:break-all}" +
    ".actions{display:flex;justify-content:flex-end;margin-top:16px}" +
    "button{padding:8px 16px;border-radius:8px;border:1px solid #475569;background:#EF4444;color:#FFFFFF;font-size:13px;font-weight:600;cursor:pointer}" +
    "button:hover{background:#DC2626}</style></head><body><div class='card'>" +
    "<h2>方解石本地引擎启动失败</h2>" +
    `<pre>${safeErr}</pre>` +
    `<p>详细启动日志已写入：<code>${safeLog}</code></p>` +
    "<p>请退出后排查端口占用、目录权限或磁盘空间，再重新启动方解石。</p>" +
    "<div class='actions'><button type='button' onclick='window.close()'>退出方解石</button></div>" +
    "</div></body></html>";
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/** 带清理的超时竞态辅助：超时后拒绝并附清晰错误消息，正常完成自动清理定时器。 */
export function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      rejectPromise(new Error(timeoutMessage));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      },
    );
  });
}

/** 等待冷启动闪屏窗口完成首帧可见（带上限兜底），再惰性导入重型 Daemon 包。 */
export function waitForSplashVisible(window: BrowserWindowType, fallbackMs = 150): Promise<void> {
  if (window.isDestroyed()) return Promise.resolve();
  return new Promise<void>((resolveWait) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setImmediate(resolveWait);
    };
    const timer = setTimeout(finish, Math.max(20, fallbackMs));
    timer.unref?.();
    window.once("ready-to-show", finish);
    window.once("closed", finish);
  });
}

const hardenedSessions = new WeakSet<object>();

/** 在默认 Session 或 `<webview>` 分区 Session 上安装默认拒绝权限处理器（仅本地受信任源放行剪贴板安全写入与通知）。 */
export function installSessionPermissionGuards(
  ses: PermissionSessionLike | null | undefined,
  getAllowedOrigins: () => readonly string[],
): void {
  if (!ses || typeof ses !== "object") return;
  if (hardenedSessions.has(ses)) return;
  hardenedSessions.add(ses);

  ses.setPermissionRequestHandler?.((webContents, permission, callback, details) => {
    const reqUrl = details?.requestingUrl || webContents?.getURL?.() || "";
    callback(isAllowedSessionPermission(permission, reqUrl, getAllowedOrigins()));
  });
  ses.setPermissionCheckHandler?.((webContents, permission, requestingOrigin, details) => {
    const reqUrl = requestingOrigin || details?.securityOrigin || details?.requestingUrl || webContents?.getURL?.() || "";
    return isAllowedSessionPermission(permission, reqUrl, getAllowedOrigins());
  });
}

/** 一次性在默认 Session 与内置浏览器分区上安装默认拒绝权限守卫。 */
export function installDefaultAndBrowserPermissionGuards(
  sessionApi: typeof import("electron").session,
  getAllowedOrigins: () => readonly string[],
): void {
  installSessionPermissionGuards(sessionApi.defaultSession as unknown as PermissionSessionLike, getAllowedOrigins);
  for (const part of ["persist:calcite-browser", "calcite-browser-session"]) {
    installSessionPermissionGuards(sessionApi.fromPartition(part) as unknown as PermissionSessionLike, getAllowedOrigins);
  }
}

/** 处理内置引擎启动失败/超时：写滚动日志并加载 HTML 恢复页（窗口不存在时降级错误弹窗）。 */
export function handleDaemonBootFailure(opts: {
  err: unknown;
  logFile: string;
  logError: (msg: string, err: unknown) => void;
  mainWindow: BrowserWindowType | null;
  showMainWindow: () => void;
  dialog: typeof import("electron").dialog;
}): void {
  const errMsg = opts.err instanceof Error ? opts.err.message : String(opts.err);
  opts.logError("[calcite-desktop] 本地引擎启动失败", opts.err);
  if (opts.mainWindow && !opts.mainWindow.isDestroyed()) {
    void opts.mainWindow.loadURL(buildDaemonBootErrorUrl({ errorMessage: errMsg, logPath: opts.logFile }));
    opts.showMainWindow();
  } else {
    opts.dialog.showErrorBox("方解石 · 本地引擎启动失败", `${errMsg}\n\n日志：${opts.logFile}`);
  }
}

function buildMissingWorkbenchFallbackUrl(): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(
    "<!doctype html><html><head><meta charset='utf-8'><title>方解石</title></head>" +
      "<body style='font-family:system-ui;background:#F2EFE6;color:#17171A;padding:40px'>" +
      "<h1>方解石桌面壳已启动</h1><p>尚未找到前端构建产物：请先运行 <code>pnpm --filter @calcite/workbench build</code>，或设置 CALCITE_WORKBENCH_INDEX。</p>" +
      "</body></html>",
  )}`;
}

function resolveAssetFile(
  filename: string,
  opts: { isPackaged: boolean; resourcesDir: string; repoRoot: string },
): string | null {
  const candidates = opts.isPackaged
    ? [join(opts.resourcesDir, "build", filename), join(opts.resourcesDir, filename)]
    : [join(opts.repoRoot, "apps", "desktop", "build", filename)];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export function buildAppIcon(
  nativeImage: typeof import("electron").nativeImage,
  assetOpts: { isPackaged: boolean; resourcesDir: string; repoRoot: string },
): NativeImage | undefined {
  const file = resolveAssetFile("icon.png", assetOpts) ?? resolveAssetFile("icon.ico", assetOpts);
  if (!file) return undefined;
  const img = nativeImage.createFromPath(file);
  return img.isEmpty() ? undefined : img;
}

export function buildTrayIcon(
  nativeImage: typeof import("electron").nativeImage,
  assetOpts: { isPackaged: boolean; resourcesDir: string; repoRoot: string },
): NativeImage {
  const file = resolveAssetFile("tray-icon.png", assetOpts) ?? resolveAssetFile("icon.png", assetOpts);
  if (file) {
    const loaded = nativeImage.createFromPath(file);
    if (!loaded.isEmpty()) return loaded.resize({ width: 16, height: 16 });
  }
  const svg = [
    "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"32\" height=\"32\" viewBox=\"0 0 32 32\">",
    "<rect x=\"2\" y=\"2\" width=\"28\" height=\"28\" rx=\"7\" fill=\"#17171A\"/>",
    "<path d=\"M9 21L16 8L23 21Z\" fill=\"#EAB308\"/>",
    "</svg>",
  ].join("");
  const image = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`);
  if (!image.isEmpty()) return image;
  return nativeImage.createFromDataURL(`data:image/png;base64,${TRAY_PNG_BASE64}`);
}

export function attachRendererCrashRecovery(opts: {
  window: BrowserWindowType;
  dialog: typeof import("electron").dialog;
  isPackaged: boolean;
  getIsQuitting: () => boolean;
  getReloadTarget: () => string | undefined;
}): void {
  const { window, dialog, isPackaged, getIsQuitting, getReloadTarget } = opts;
  let rendererCrashCount = 0;
  let shownCrashDialog = false;
  window.webContents.on("render-process-gone", (_event, rawDetails) => {
    const details = (rawDetails ?? {}) as { reason?: string; exitCode?: number };
    rendererCrashCount += 1;
    console.error(
      `[calcite-desktop] render-process-gone #${rendererCrashCount}: reason=${details.reason} exitCode=${details.exitCode}`,
    );
    if (getIsQuitting() || window.isDestroyed()) return;
    const reloadTarget = getReloadTarget();
    if (rendererCrashCount <= 2 && reloadTarget) {
      setTimeout(() => {
        if (!getIsQuitting() && !window.isDestroyed()) {
          console.warn(`[calcite-desktop] attempting renderer recovery #${rendererCrashCount} -> ${reloadTarget}`);
          void window.loadURL(reloadTarget);
        }
      }, 600 * rendererCrashCount);
    } else if (rendererCrashCount === 3) {
      const msg = `渲染进程异常退出（reason=${details.reason}, exitCode=${details.exitCode}）`;
      const fallbackHtml =
        "<!doctype html><html><head><meta charset='utf-8'><title>方解石 · 渲染进程恢复</title>" +
        "<style>html,body{margin:0;height:100%;background:#0F172A;color:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;display:grid;place-items:center}" +
        ".card{max-width:520px;padding:24px 28px;border-radius:14px;background:#1E293B;border:1px solid #334155;box-shadow:0 16px 40px rgba(0,0,0,.4)}" +
        "h2{margin:0 0 10px;font-size:18px}p{margin:0 0 16px;font-size:13px;line-height:1.6;color:#CBD5E1}" +
        "code{background:#0F172A;padding:2px 6px;border-radius:5px;color:#FBBF24}</style></head><body><div class='card'>" +
        `<h2>方解石渲染进程异常退出</h2><p><code>${msg}</code></p>` +
        "<p>请按 <code>Ctrl+R</code> 重试或重启方解石桌面端；若持续出现，请查看主进程终端日志。</p></div></body></html>";
      void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(fallbackHtml)}`);
    } else if (!shownCrashDialog) {
      shownCrashDialog = true;
      const hint =
        process.platform === "win32" && !isPackaged && details.exitCode === -2147483645
          ? "\n\n常见原因：开发目录位于用户桌面等私有 ACL 路径下，Windows Chromium AppContainer 沙箱无权读取 electron.exe。开发态可使用 `pnpm --dir apps/desktop start -- --no-sandbox` 启动，或将仓库移至具备标准读取权限的目录。"
          : "";
      dialog.showErrorBox(
        "方解石 · 渲染进程连续崩溃",
        `渲染进程多次异常退出（reason=${details.reason}, exitCode=${details.exitCode}）。${hint}`,
      );
    }
  });
}

export function attachWindowContextMenu(
  window: BrowserWindowType,
  Menu: typeof import("electron").Menu,
): void {
  window.webContents.on("context-menu", (_event, params) => {
    const hasSelection = Boolean(params.selectionText && params.selectionText.trim().length > 0);
    if (!params.isEditable && !hasSelection) return;
    const template: MenuItemConstructorOptions[] = [];
    if (params.isEditable) {
      template.push(
        { role: "undo", label: "撤销", enabled: params.editFlags.canUndo },
        { role: "redo", label: "重做", enabled: params.editFlags.canRedo },
        { type: "separator" },
        { role: "cut", label: "剪切", enabled: params.editFlags.canCut },
        { role: "copy", label: "复制", enabled: params.editFlags.canCopy },
        { role: "paste", label: "粘贴", enabled: params.editFlags.canPaste },
        { type: "separator" },
        { role: "selectAll", label: "全选", enabled: params.editFlags.canSelectAll },
      );
    } else if (hasSelection) {
      template.push({ role: "copy", label: "复制", enabled: params.editFlags.canCopy });
    }
    if (template.length > 0) {
      Menu.buildFromTemplate(template).popup({ window });
    }
  });
}

export function installDesktopApplicationMenu(opts: {
  Menu: typeof import("electron").Menu;
  shell: typeof import("electron").shell;
  getMainWindow: () => BrowserWindowType | null;
  showMainWindow: () => void;
  getAgentDir: () => string;
  quitApplication: () => Promise<void>;
}): void {
  const { Menu, shell, getMainWindow, showMainWindow, getAgentDir, quitApplication } = opts;
  const template: MenuItemConstructorOptions[] = [
    {
      label: "方解石",
      submenu: [
        { label: "显示工作台", accelerator: "CmdOrCtrl+Shift+O", click: () => showMainWindow() },
        {
          label: "打开数据目录",
          click: () => {
            void shell.openPath(getAgentDir());
          },
        },
        { type: "separator" },
        { label: "退出方解石", accelerator: "CmdOrCtrl+Q", click: () => void quitApplication() },
      ],
    },
    {
      label: "编辑",
      submenu: [
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        { role: "selectAll", label: "全选" },
      ],
    },
    {
      label: "视图",
      submenu: [
        // 明确接管 Ctrl+W / Ctrl+R / F11，避免浏览器默认行为把桌面壳关死。
        { label: "最小化到托盘", accelerator: "CmdOrCtrl+W", click: () => getMainWindow()?.hide() },
        { label: "重新加载工作台", accelerator: "CmdOrCtrl+R", click: () => getMainWindow()?.webContents.reload() },
        {
          label: "切换全屏",
          accelerator: "F11",
          click: () => {
            const win = getMainWindow();
            if (!win) return;
            win.setFullScreen(!win.isFullScreen());
          },
        },
        { type: "separator" },
        { role: "toggleDevTools", label: "开发者工具", accelerator: "CmdOrCtrl+Shift+I" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

export function isUnderOsTempDir(candidatePath: string): boolean {
  const norm = (p: string): string => {
    const resolved = resolve(p);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const target = norm(candidatePath);
  const sep = process.platform === "win32" ? "\\" : "/";
  for (const raw of [tmpdir(), process.env.TEMP, process.env.TMP, process.env.TMPDIR]) {
    if (!raw || !raw.trim()) continue;
    const root = norm(raw);
    const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
    if (target === root || target.startsWith(prefix)) return true;
  }
  return false;
}

export function resolveLastOpenedProjectDir(
  agentDirectory: string,
  isTempPath: (candidate: string) => boolean = isUnderOsTempDir,
): string | null {
  try {
    const raw = JSON.parse(readFileSync(join(agentDirectory, "projects.json"), "utf8")) as {
      activeProjectId?: string;
      projects?: Array<{ id?: string; path?: string; lastOpenedAt?: number }>;
    };
    const validNonTemp = (raw.projects ?? []).filter(
      (p): p is { id?: string; path: string; lastOpenedAt?: number } =>
        typeof p.path === "string" && p.path.length > 0 && existsSync(p.path) && !isTempPath(p.path),
    );
    const active = validNonTemp.find((p) => p.id === raw.activeProjectId);
    if (active?.path) return active.path;
    const latest = [...validNonTemp].sort((a, b) => (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0))[0];
    return latest?.path ?? null;
  } catch {
    return null;
  }
}

export function attachMainWindowLifecycle(opts: {
  window: BrowserWindowType;
  state: WindowState;
  shell: typeof import("electron").shell;
  windowStateFile: string;
  scheduleSave: (win: BrowserWindowType) => void;
  getIsQuitting: () => boolean;
  getAllowedOrigins?: () => readonly string[];
  shouldQuitOnClose?: () => boolean;
  onQuitRequested?: () => void;
  devUrl?: string;
  daemonUrl?: string;
  daemonPending?: boolean;
  indexHtml: string | null;
}): void {
  const { window, state, shell, windowStateFile, scheduleSave, getIsQuitting } = opts;
  window.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (isMainFrame) {
      console.error(`[calcite-desktop] did-fail-load: code=${errorCode} desc=${errorDescription} url=${validatedURL}`);
    }
  });
  window.webContents.on("will-navigate", (event, rawUrl) => {
    const allowed = opts.getAllowedOrigins
      ? opts.getAllowedOrigins()
      : [opts.daemonUrl, opts.devUrl].filter((u): u is string => typeof u === "string" && u.length > 0);
    const decision = classifyMainWindowNavigation(rawUrl, allowed);
    if (decision === "allow") return;
    (event as { preventDefault?: () => void })?.preventDefault?.();
    if (decision === "open_external" && typeof rawUrl === "string") {
      void shell.openExternal(rawUrl.trim());
    }
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) {
      void shell.openExternal(url);
    } else if (/^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/api\/mounts\/[^/]+\/preview\//i.test(url)) {
      const allowed = opts.getAllowedOrigins
        ? opts.getAllowedOrigins()
        : [opts.daemonUrl, opts.devUrl].filter((u): u is string => typeof u === "string" && u.length > 0);
      const urlOrigin = extractHttpOrigin(url);
      if (urlOrigin && allowed.some((a) => extractHttpOrigin(a) === urlOrigin)) {
        void shell.openExternal(url);
      }
    }
    return { action: "deny" };
  });
  window.once("ready-to-show", () => {
    if (state.maximized) window.maximize();
    window.show();
    window.moveTop();
    window.focus();
  });
  window.on("resize", () => scheduleSave(window));
  window.on("move", () => scheduleSave(window));
  const emitMaximizedState = (maximized: boolean): void => {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send("calcite:windowMaximizedChanged", maximized);
    }
  };
  window.on("maximize", () => {
    scheduleSave(window);
    emitMaximizedState(true);
  });
  window.on("unmaximize", () => {
    scheduleSave(window);
    emitMaximizedState(false);
  });
  window.on("close", (event) => {
    writeWindowState(windowStateFile, window);
    if (!getIsQuitting()) {
      (event as { preventDefault?: () => void }).preventDefault?.();
      if (opts.shouldQuitOnClose?.()) {
        opts.onQuitRequested?.();
        return;
      }
      window.hide();
    }
  });

  if (opts.devUrl) {
    void window.loadURL(opts.devUrl);
  } else if (opts.daemonUrl) {
    void window.loadURL(opts.daemonUrl);
  } else if (opts.daemonPending) {
    void window.loadURL(desktopBootSplashUrl());
  } else if (opts.indexHtml) {
    void window.loadFile(opts.indexHtml);
  } else {
    void window.loadURL(buildMissingWorkbenchFallbackUrl());
  }
}
