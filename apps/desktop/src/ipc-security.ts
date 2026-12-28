/**
 * @calcite/desktop —— 主进程白名单 IPC 安全校验器（纯 TS 模块，零 Electron 运行时依赖，可独立单测）。
 *
 * 覆盖四类高危边界：
 * 1. `isTrustedMainFrame`：验证 IPC 调用来自受信任的主窗口顶层 Frame，拒绝内嵌 `<webview>` 与子 `<iframe>`；
 * 2. `validateSafeOpenPath`：拦截 UNC 网络路径、空字节、高危可执行后缀、符号链接逃逸与允许根外越界访问；
 * 3. `validatePrefWrite`：拦截原型链污染键（`__proto__`/`constructor`/`prototype`）、非法键名与超大负载；
 * 4. `validateBrowserPartition`：白名单限定内置浏览器分区，杜绝清理主窗口默认 Session 或任意分区。
 */
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";

export interface IpcInvokeEventLike {
  sender?: { id?: number; isDestroyed?: () => boolean } | null;
  senderFrame?: unknown;
}

export interface TrustedMainFrameOptions {
  /** 可选白名单源列表（如 `[daemon.current?.baseUrl, process.env.CALCITE_DEV_URL]`）；传入时同时校验 `senderFrame.url` 同源。 */
  allowedOrigins?: readonly string[];
}

export interface MainWindowLike {
  isDestroyed?: () => boolean;
  webContents?: {
    id?: number;
    isDestroyed?: () => boolean;
    mainFrame?: unknown;
  } | null;
}

export const DANGEROUS_OPEN_EXTENSIONS: ReadonlySet<string> = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".ps1",
  ".vbs",
  ".vbe",
  ".msi",
  ".msp",
  ".scr",
  ".com",
  ".pif",
  ".hta",
  ".wsf",
  ".wsh",
  ".jse",
  ".reg",
  ".lnk",
  ".cpl",
  ".msc",
  ".js",
  ".mjs",
  ".cjs",
  ".url",
  ".scf",
  ".jar",
  ".chm",
  ".sct",
  ".inf",
  ".appref-ms",
  ".application",
  ".diagcab",
  ".iso",
  ".img",
  ".vhd",
  ".vhdx",
  ".settingcontent-ms",
  ".library-ms",
  ".searchconnector-ms",
  ".psm1",
  ".psd1",
  ".sh",
  ".py",
  ".pyw",
  ".app",
  ".command",
  ".dmg",
  ".pkg",
  ".desktop",
]);

export const FORBIDDEN_PREF_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export const DEFAULT_MAX_PREF_BYTES = 64 * 1024; // 64 KiB
export const DEFAULT_MAX_PREF_STORE_KEYS = 256;
export const DEFAULT_MAX_PREF_STORE_BYTES = 1024 * 1024; // 1 MiB
const PREF_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/;

const EXACT_ALLOWED_BROWSER_PARTITIONS: ReadonlySet<string> = new Set([
  "persist:calcite-browser",
  "calcite-browser-session",
]);
const ALLOWED_PERSIST_PARTITION_RE = /^persist:calcite-browser-[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_WORK_BROWSER_PARTITION_RE = /^persist:calcite-work-browser-[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_EPHEMERAL_PARTITION_RE = /^calcite-browser-(?:session|incognito)-[a-zA-Z0-9_-]{1,64}$/;

export const ALLOWED_LOCAL_PERMISSIONS: ReadonlySet<string> = new Set([
  "clipboard-sanitized-write",
  "notifications",
]);

/** 从 HTTP(S) URL 提取标准化 origin；非 HTTP(S) 或非法 URL 返回 `null`。 */
export function extractHttpOrigin(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** 仅允许来自主窗口顶层 Frame（mainFrame）的受信任 IPC 调用；传入 `allowedOrigins` 时进一步校验同源。 */
export function isTrustedMainFrame(
  event: IpcInvokeEventLike | null | undefined,
  mainWindow: MainWindowLike | null | undefined,
  opts?: TrustedMainFrameOptions,
): boolean {
  if (!event || !mainWindow) return false;
  if (mainWindow.isDestroyed?.()) return false;
  const wc = mainWindow.webContents;
  if (!wc || wc.isDestroyed?.()) return false;
  if (!event.sender || event.sender !== wc) return false;
  if (!event.senderFrame || !wc.mainFrame) return false;
  if (event.senderFrame !== wc.mainFrame) return false;

  if (opts?.allowedOrigins !== undefined) {
    const allowed = new Set<string>();
    for (const candidate of opts.allowedOrigins) {
      const origin = extractHttpOrigin(candidate);
      if (origin) allowed.add(origin);
    }
    if (allowed.size === 0) return false;
    const frameUrl =
      typeof event.senderFrame === "object" && event.senderFrame !== null
        ? (event.senderFrame as { url?: unknown }).url
        : undefined;
    const senderOrigin = extractHttpOrigin(frameUrl);
    if (!senderOrigin || !allowed.has(senderOrigin)) return false;
  }
  return true;
}

export type MainWindowNavigationDecision = "allow" | "open_external" | "deny";

/** 主窗口 `will-navigate` 守卫：仅放行 `about:blank`、`data:text/html` 与受信任本地源；外部 `http(s)` 转交系统浏览器，其余一律拦截。 */
export function classifyMainWindowNavigation(
  rawUrl: unknown,
  allowedOrigins: readonly string[],
): MainWindowNavigationDecision {
  if (typeof rawUrl !== "string") return "deny";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "deny";
  if (trimmed === "about:blank") return "allow";
  if (/^data:text\/html(?:[;,]|$)/i.test(trimmed)) return "allow";

  const targetOrigin = extractHttpOrigin(trimmed);
  if (!targetOrigin) return "deny";
  for (const candidate of allowedOrigins) {
    if (extractHttpOrigin(candidate) === targetOrigin) {
      return "allow";
    }
  }
  return "open_external";
}

/** `<webview>` `will-navigate` 守卫：严格仅允许 `http:` / `https:` 与 `about:blank`。 */
export function isAllowedWebviewNavigation(rawUrl: unknown): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed === "about:blank") return true;
  return extractHttpOrigin(trimmed) !== null;
}

/** Electron Session 权限默认拒绝白名单：仅允许受信任本地源使用 `clipboard-sanitized-write` 与 `notifications`。 */
export function isAllowedSessionPermission(
  permission: unknown,
  requestingUrlOrOrigin: unknown,
  allowedOrigins: readonly string[],
): boolean {
  if (typeof permission !== "string" || !ALLOWED_LOCAL_PERMISSIONS.has(permission)) {
    return false;
  }
  const reqOrigin = extractHttpOrigin(requestingUrlOrOrigin);
  if (!reqOrigin) return false;
  for (const candidate of allowedOrigins) {
    if (extractHttpOrigin(candidate) === reqOrigin) return true;
  }
  return false;
}

function normalizeForContainment(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

function isWithinRoot(candidatePath: string, rootPath: string): boolean {
  const target = normalizeForContainment(candidatePath);
  const root = normalizeForContainment(rootPath);
  if (target === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target.startsWith(prefix);
}

function hasWindowsAdsColon(p: string): boolean {
  if (process.platform !== "win32") return false;
  return p.replace(/^[a-zA-Z]:/, "").includes(":");
}

function findDangerousExtension(filePath: string): string | null {
  const cleanedName = basename(filePath).replace(/[. ]+$/, "");
  const ext = extname(cleanedName).toLowerCase();
  return ext && DANGEROUS_OPEN_EXTENSIONS.has(ext) ? ext : null;
}

function resolveRealOrAncestor(targetPath: string): string | null {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    return realpathSync(abs);
  }
  let cursor = abs;
  while (!existsSync(cursor)) {
    try {
      if (lstatSync(cursor).isSymbolicLink()) {
        return null;
      }
    } catch {
      /* ENOENT / ENOTDIR — ancestor does not exist yet */
    }
    const parent = dirname(cursor);
    if (parent === cursor) return abs;
    cursor = parent;
  }
  const realAncestor = realpathSync(cursor);
  const tail = relative(cursor, abs);
  return tail ? resolve(realAncestor, tail) : realAncestor;
}

export interface ValidateSafeOpenPathOptions {
  /** `revealInFolder` 仅高亮不执行时可放行可执行扩展名；`openPath` 必须保持 false（默认）。 */
  allowExecutables?: boolean;
}

export type SafeOpenPathResult =
  | { ok: true; resolvedPath: string }
  | { ok: false; reason: string };

/**
 * 校验 `openPath` / `revealInFolder` 目标路径：
 * - 拒绝空串、非字符串、空字节、URI scheme 与 UNC/设备路径（`\\...`、`//...`）；
 * - 拒绝高危可执行扩展名（剥离 Windows 尾随空格与点号后大小写不敏感比对）；
 * - 严格限制在 `allowedRoots`（活跃工作区 / agentDir / tempDir）以内并校验 realpath 防符号链接逃逸。
 */
export function validateSafeOpenPath(
  rawPath: unknown,
  allowedRoots: readonly string[],
  opts: ValidateSafeOpenPathOptions = {},
): SafeOpenPathResult {
  if (typeof rawPath !== "string") {
    return { ok: false, reason: "path_not_string" };
  }
  if (rawPath.includes("\0")) {
    return { ok: false, reason: "null_byte_forbidden" };
  }
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    return { ok: false, reason: "control_char_forbidden" };
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "path_empty" };
  }
  if (/^(?:\\\\|\/\/)/.test(trimmed)) {
    return { ok: false, reason: "unc_path_forbidden" };
  }
  // 拒绝 URI 协议头（如 file:// / ms-msdt:），保留 Windows 盘符（如 C:\）
  if (!/^[a-zA-Z]:[\\/]/.test(trimmed) && /^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(trimmed)) {
    return { ok: false, reason: "uri_scheme_forbidden" };
  }
  if (hasWindowsAdsColon(trimmed)) {
    return { ok: false, reason: "ads_forbidden" };
  }
  if (!isAbsolute(trimmed)) {
    return { ok: false, reason: "relative_path_forbidden" };
  }

  const resolvedPath = resolve(trimmed);
  if (/^(?:\\\\|\/\/)/.test(resolvedPath)) {
    return { ok: false, reason: "unc_path_forbidden" };
  }
  if (hasWindowsAdsColon(resolvedPath)) {
    return { ok: false, reason: "ads_forbidden" };
  }

  if (opts.allowExecutables !== true) {
    const ext = findDangerousExtension(resolvedPath);
    if (ext) {
      return { ok: false, reason: `dangerous_extension:${ext}` };
    }
  }

  const validRoots = allowedRoots
    .filter((r): r is string => typeof r === "string" && r.trim().length > 0 && !r.includes("\0"))
    .map((r) => resolve(r));
  if (validRoots.length === 0) {
    return { ok: false, reason: "no_allowed_roots" };
  }

  const lexicalMatch = validRoots.some((root) => isWithinRoot(resolvedPath, root));
  if (!lexicalMatch) {
    return { ok: false, reason: "outside_allowed_roots" };
  }

  let realTarget: string | null;
  try {
    realTarget = resolveRealOrAncestor(resolvedPath);
  } catch {
    return { ok: false, reason: "realpath_failed" };
  }
  if (realTarget === null) {
    return { ok: false, reason: "dangling_symlink_forbidden" };
  }
  if (/[\u0000-\u001f\u007f]/.test(realTarget)) {
    return { ok: false, reason: "control_char_forbidden" };
  }
  if (hasWindowsAdsColon(realTarget)) {
    return { ok: false, reason: "ads_forbidden" };
  }
  if (opts.allowExecutables !== true) {
    const realExt = findDangerousExtension(realTarget);
    if (realExt) {
      return { ok: false, reason: `dangerous_extension:${realExt}` };
    }
  }

  const realMatch = validRoots.some((root) => {
    try {
      const realRoot = resolveRealOrAncestor(root);
      return realRoot !== null && isWithinRoot(realTarget, realRoot);
    } catch {
      return false;
    }
  });
  if (!realMatch) {
    return { ok: false, reason: "symlink_escape_forbidden" };
  }

  return { ok: true, resolvedPath: realTarget };
}

function containsForbiddenPrototypeKey(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): boolean {
  if (value === null || typeof value !== "object") return false;
  if (depth > 64) return true;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsForbiddenPrototypeKey(item, seen, depth + 1)) return true;
    }
    return false;
  }
  for (const k of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PREF_KEYS.has(k) || FORBIDDEN_PREF_KEYS.has(k.toLowerCase())) {
      return true;
    }
    if (containsForbiddenPrototypeKey((value as Record<string, unknown>)[k], seen, depth + 1)) {
      return true;
    }
  }
  return false;
}

export type PrefWriteValidationResult =
  | { ok: true; key: string; serializedBytes: number }
  | { ok: false; reason: string };

/** 校验桌面偏好写入：防原型链污染（含嵌套对象）、键名白名单正则与最大字节上限（默认 64 KiB）。 */
export function validatePrefWrite(
  key: unknown,
  value: unknown,
  maxBytes: number = DEFAULT_MAX_PREF_BYTES,
): PrefWriteValidationResult {
  if (typeof key !== "string" || key.length === 0) {
    return { ok: false, reason: "invalid_pref_key" };
  }
  if (FORBIDDEN_PREF_KEYS.has(key) || FORBIDDEN_PREF_KEYS.has(key.toLowerCase())) {
    return { ok: false, reason: "forbidden_prototype_key" };
  }
  if (!PREF_KEY_RE.test(key)) {
    return { ok: false, reason: "invalid_pref_key_format" };
  }
  if (value === undefined) {
    return { ok: false, reason: "undefined_pref_value" };
  }
  if (containsForbiddenPrototypeKey(value)) {
    return { ok: false, reason: "forbidden_prototype_key" };
  }
  let serialized: string;
  try {
    const out = JSON.stringify(value);
    if (typeof out !== "string") {
      return { ok: false, reason: "unserializable_pref_value" };
    }
    serialized = out;
  } catch {
    return { ok: false, reason: "unserializable_pref_value" };
  }
  const serializedBytes = Buffer.byteLength(serialized, "utf8");
  if (serializedBytes > maxBytes) {
    return { ok: false, reason: "pref_value_too_large" };
  }
  return { ok: true, key, serializedBytes };
}

export type PrefsStoreLimitsResult =
  | { ok: true; keyCount: number; serializedBytes: number }
  | { ok: false; reason: string };

/** 校验桌面偏好整库上限（默认最多 256 个键且总 JSON 不超过 1 MiB），防止磁盘/内存 DoS。 */
export function validatePrefsStoreLimits(
  prefsObj: unknown,
  maxKeys: number = DEFAULT_MAX_PREF_STORE_KEYS,
  maxBytes: number = DEFAULT_MAX_PREF_STORE_BYTES,
): PrefsStoreLimitsResult {
  if (prefsObj === null || typeof prefsObj !== "object" || Array.isArray(prefsObj)) {
    return { ok: false, reason: "invalid_prefs_store" };
  }
  const keys = Object.keys(prefsObj as Record<string, unknown>);
  if (keys.length > maxKeys) {
    return { ok: false, reason: "pref_store_too_many_keys" };
  }
  let serialized: string;
  try {
    const out = JSON.stringify(prefsObj, null, 2);
    if (typeof out !== "string") {
      return { ok: false, reason: "unserializable_prefs_store" };
    }
    serialized = out;
  } catch {
    return { ok: false, reason: "unserializable_prefs_store" };
  }
  const serializedBytes = Buffer.byteLength(serialized, "utf8");
  if (serializedBytes > maxBytes) {
    return { ok: false, reason: "pref_store_too_large" };
  }
  return { ok: true, keyCount: keys.length, serializedBytes };
}

export type BrowserPartitionValidationResult =
  | { ok: true; partition: string }
  | { ok: false; reason: string };

/** 校验内置浏览器分区名，仅放行 BrowserDock 专属分区白名单。 */
export function validateBrowserPartition(partition: unknown): BrowserPartitionValidationResult {
  if (typeof partition !== "string") {
    return { ok: false, reason: "partition_not_string" };
  }
  if (partition.length === 0 || partition !== partition.trim()) {
    return { ok: false, reason: "partition_invalid_whitespace" };
  }
  if (
    EXACT_ALLOWED_BROWSER_PARTITIONS.has(partition) ||
    ALLOWED_PERSIST_PARTITION_RE.test(partition) ||
    ALLOWED_WORK_BROWSER_PARTITION_RE.test(partition) ||
    ALLOWED_EPHEMERAL_PARTITION_RE.test(partition)
  ) {
    return { ok: true, partition };
  }
  return { ok: false, reason: "partition_not_allowed" };
}
