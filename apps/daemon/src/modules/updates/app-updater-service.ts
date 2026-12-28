/**
 * @calcite/daemon —— 在线更新与版本管理服务（AppUpdaterService）。
 *
 * 能力覆盖：
 * 1. **版本检测与发行版目录**：对接 GitHub Releases（自动沿用本机/智能网络代理 + 支持镜像前缀 + ETag 缓存防限流），
 *    提供标准 SemVer 比较、多版本更新日志浏览与安装模式识别（installed / portable / dev）；
 * 2. **断点安全的流式下载与 SHA-256 强制校验**：写入受控 `<agentDir>/updates/*.part`，边下边算 SHA-256，
 *    对齐 `SHA256SUMS.txt` 或 GitHub Asset `digest`，校验失败立刻删临时文件并报错，已校验同版本自动秒复用；
 * 3. **受控安装启动**：严格限定文件位于 `<agentDir>/updates/` 且通过后缀/路径穿越校验，调用桌面宿主拉起安装器并优雅退出释放锁；
 * 4. **安装包缓存盘点与清理**：列出所有已下载安装包与 `.part` 临时文件，计算可释放空间，支持单文件删除、
 *    智能清理旧版与临时文件（`outdated`：删除 `.part` 与 `<= currentVersion` 的包，保留可升级的新版）及清空全部（`all`）。
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";

export type UpdateChannel = "stable" | "prerelease";
export type UpdateInstallMode = "installed" | "portable" | "dev";
export type UpdateAssetKind = "installer" | "portable";
export type UpdateCleanupMode = "outdated" | "all" | "file";

export interface UpdateAssetInfo {
  kind: UpdateAssetKind;
  name: string;
  sizeBytes: number;
  downloadUrl: string;
  sha256?: string;
}

export interface UpdateReleaseInfo {
  version: string;
  tagName: string;
  name: string;
  publishedAt: string;
  prerelease: boolean;
  htmlUrl: string;
  body: string;
  isCurrent: boolean;
  isNewer: boolean;
  assets: UpdateAssetInfo[];
  checksumsUrl?: string;
  recommendedAssetKind: UpdateAssetKind;
}

export interface UpdateDownloadProgress {
  status: "idle" | "downloading" | "verifying" | "ready" | "error" | "cancelled";
  version?: string;
  assetKind?: UpdateAssetKind;
  fileName?: string;
  filePath?: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  expectedSha256?: string;
  actualSha256?: string;
  verified?: boolean;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface CachedInstallerPackage {
  fileName: string;
  filePath: string;
  version: string | null;
  assetKind: UpdateAssetKind | "temp";
  sizeBytes: number;
  modifiedAt: number;
  sha256?: string;
  verified: boolean;
  isOlderOrEqualToCurrent: boolean;
  isNewerThanCurrent: boolean;
  activeDownload: boolean;
}

export interface UpdatePackageInventory {
  updatesDir: string;
  items: CachedInstallerPackage[];
  totalBytes: number;
  reclaimableBytes: number;
  outdatedCount: number;
  tempCount: number;
}

export interface AppUpdateConfig {
  channel: UpdateChannel;
  autoCheck: boolean;
  autoCleanupAfterInstall: boolean;
  mirrorPrefix: string;
}

export interface AppUpdateState {
  currentVersion: string;
  installMode: UpdateInstallMode;
  platform: NodeJS.Platform;
  arch: string;
  repo: string;
  buildStamp?: Record<string, unknown>;
  config: AppUpdateConfig;
  checking: boolean;
  lastCheckedAt: number | null;
  lastError: string | null;
  hasUpdate: boolean;
  latest: UpdateReleaseInfo | null;
  releases: UpdateReleaseInfo[];
  download: UpdateDownloadProgress;
  packages: UpdatePackageInventory;
  lastAutoCleanup?: {
    at: number;
    removedCount: number;
    freedBytes: number;
  } | null;
}

export interface LaunchInstallerResult {
  ok: boolean;
  launched: boolean;
  willQuit: boolean;
  filePath: string;
  detail: string;
  error?: string;
}

export interface UpdateCleanupResult {
  ok: boolean;
  mode: UpdateCleanupMode;
  removedCount: number;
  freedBytes: number;
  removedFiles: string[];
  state: AppUpdateState;
}

export interface AppUpdaterServiceOptions {
  agentDir: string;
  currentVersion?: string;
  installMode?: UpdateInstallMode;
  repo?: string;
  apiBaseUrl?: string;
  buildStamp?: Record<string, unknown>;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchImpl?: typeof fetch;
  runWithNetworkContext?: <T>(fn: () => Promise<T>) => Promise<T>;
  onLaunchInstaller?: (req: {
    filePath: string;
    fileName: string;
    assetKind: UpdateAssetKind;
    quitAfterLaunch: boolean;
  }) => Promise<{ ok: boolean; willQuit?: boolean; detail?: string; error?: string }>;
  now?: () => number;
}

interface PersistedFileMeta {
  version: string;
  assetKind: UpdateAssetKind;
  sha256: string;
  verified: boolean;
  downloadedAt: number;
}

interface PersistedUpdaterState {
  schemaVersion: 1;
  config: AppUpdateConfig;
  etag?: string;
  lastCheckedAt?: number | null;
  releases?: UpdateReleaseInfo[];
  files?: Record<string, PersistedFileMeta>;
  pendingCleanupAfterInstall?: {
    fileName: string;
    targetVersion: string;
    launchedAt: number;
  } | null;
  lastAutoCleanup?: {
    at: number;
    removedCount: number;
    freedBytes: number;
  } | null;
}

const DEFAULT_REPO = "leleou209/calcite";
const DEFAULT_API_BASE = "https://api.github.com";
const STATE_FILE_NAME = "updater-state.json";
const ALLOWED_INSTALLER_EXTS = new Set([".exe", ".msi", ".dmg", ".appimage", ".zip"]);
const SAFE_FILE_NAME_RE = /^[A-Za-z0-9._-]+$/;

/** 规范化 SemVer 字符串（去前导 v/V），非法返回 null。 */
export function parseSemver(raw: string): {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
} | null {
  const cleaned = raw.trim().replace(/^v/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".").filter(Boolean) : [],
  };
}

/** 标准 SemVer 比较：a > b 返回 1，a < b 返回 -1，相等返回 0。 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return a.localeCompare(b);
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const maxLen = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const segA = aPre[i];
    const segB = bPre[i];
    if (segA === undefined) return -1;
    if (segB === undefined) return 1;
    const numA = /^\d+$/.test(segA) ? Number(segA) : null;
    const numB = /^\d+$/.test(segB) ? Number(segB) : null;
    if (numA !== null && numB !== null) {
      if (numA !== numB) return numA > numB ? 1 : -1;
    } else if (numA !== null) {
      return -1;
    } else if (numB !== null) {
      return 1;
    } else if (segA !== segB) {
      return segA > segB ? 1 : -1;
    }
  }
  return 0;
}

/** 解析 `SHA256SUMS.txt` 文本为 `filename -> lowerSha256` 映射。 */
export function parseSha256Sums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line);
    if (m) {
      map.set(basename(m[2]!.trim()), m[1]!.toLowerCase());
    }
  }
  return map;
}

/** 从安装包文件名推断版本号与安装类型（`calcite-desktop-1.2.3-x64.exe` / `-portable.exe`）。 */
export function inferPackageInfoFromName(fileName: string): {
  version: string | null;
  assetKind: UpdateAssetKind | "temp";
} {
  if (fileName.endsWith(".part")) {
    const base = fileName.slice(0, -".part".length);
    const inner = inferPackageInfoFromName(base);
    return { version: inner.version, assetKind: "temp" };
  }
  const lower = fileName.toLowerCase();
  const assetKind: UpdateAssetKind = lower.includes("portable") ? "portable" : "installer";
  const withoutExt = fileName.replace(/\.(exe|msi|dmg|appimage|zip)$/i, "");
  const withoutArchSuffix = withoutExt.replace(/(?:-(?:x64|arm64|ia32|win32|win|mac|linux|portable|setup))+$/i, "");
  const m = /(\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?)$/i.exec(withoutArchSuffix) ?? /(\d+\.\d+\.\d+)/.exec(withoutArchSuffix);
  const version = m ? m[1]! : null;
  return { version, assetKind };
}

/** 校验并规范化安全镜像前缀（仅允许空字符串或 https:// / http://127.0.0.1 等合法前缀）。 */
export function normalizeMirrorPrefix(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
      throw new Error("镜像前缀仅支持 https://（或本机 http://127.0.0.1 测试地址）");
    }
    return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : "无效的镜像前缀 URL");
  }
}

function applyMirrorPrefix(downloadUrl: string, mirrorPrefix: string): string {
  if (!mirrorPrefix) return downloadUrl;
  if (!/^https:\/\/github\.com\//i.test(downloadUrl)) return downloadUrl;
  return `${mirrorPrefix}${downloadUrl}`;
}

function normalizeGitHubDigest(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const m = /^sha256:([0-9a-f]{64})$/i.exec(raw.trim());
  return m ? m[1]!.toLowerCase() : undefined;
}

function isSafeDownloadUrl(raw: string, allowedOrigin?: string): boolean {
  try {
    const u = new URL(raw);
    if (allowedOrigin && u.origin === allowedOrigin) return true;
    const isLoopback = u.hostname === "127.0.0.1" || u.hostname === "localhost";
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:" && isLoopback) return true;
    return false;
  } catch {
    return false;
  }
}

function sanitizeFileName(raw: string): string {
  const base = basename(raw.trim());
  if (!base || base !== raw.trim() || base === "." || base === ".." || !SAFE_FILE_NAME_RE.test(base)) {
    throw new Error(`非法安装包文件名：${raw}`);
  }
  const lowerExt = extname(base).toLowerCase();
  if (!ALLOWED_INSTALLER_EXTS.has(lowerExt) && !base.toLowerCase().endsWith(".part")) {
    throw new Error(`不支持的安装包扩展名：${base}`);
  }
  return base;
}

function isStrictlyInsideDir(rootDir: string, candidatePath: string): boolean {
  const absRoot = existsSync(rootDir) ? realpathSync(rootDir) : resolve(rootDir);
  const absCand = resolve(candidatePath);
  const rel = relative(absRoot, absCand);
  if (!rel || rel.startsWith("..") || rel.includes("..\\") || rel.includes("../")) return false;
  if (existsSync(absCand)) {
    const st = lstatSync(absCand);
    if (st.isSymbolicLink()) return false;
    const realCand = realpathSync(absCand);
    const realRel = relative(absRoot, realCand);
    if (!realRel || realRel.startsWith("..")) return false;
  }
  return true;
}

function sha256FileSync(filePath: string): string {
  const h = createHash("sha256");
  h.update(readFileSync(filePath));
  return h.digest("hex");
}

function defaultCurrentVersion(): string {
  const envVer = process.env.CALCITE_APP_VERSION?.trim();
  if (envVer && parseSemver(envVer)) return envVer.replace(/^v/i, "");
  const candidates = [
    resolve(process.cwd(), "apps", "desktop", "package.json"),
    resolve(process.cwd(), "package.json"),
  ];
  for (const p of candidates) {
    try {
      if (!existsSync(p)) continue;
      const pkg = JSON.parse(readFileSync(p, "utf8")) as { version?: unknown };
      if (typeof pkg.version === "string" && parseSemver(pkg.version) && pkg.version !== "0.0.0") {
        return pkg.version.trim().replace(/^v/i, "");
      }
    } catch {
      // 忽略无效 package.json，继续尝试下一候选路径
    }
  }
  return "0.0.0";
}

function defaultInstallMode(): UpdateInstallMode {
  if (process.env.PORTABLE_EXECUTABLE_DIR?.trim()) return "portable";
  if (process.env.CALCITE_DESKTOP_BUILD === "prod") return "installed";
  return "dev";
}

function formatFriendlyNetworkError(err: unknown, status?: number): string {
  if (status === 403) {
    return "GitHub Releases 访问受限（可能触发了匿名速率限制），请在「网络与代理」检查代理设置或稍后重试。";
  }
  if (status === 404) {
    return "未找到远端发行版仓库或 Release 列表，请确认仓库地址与网络连通性。";
  }
  if (status && status >= 500) {
    return `远端更新服务器暂时不可用（HTTP ${status}），请稍后重试。`;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/abort/i.test(msg)) return "更新操作已取消。";
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|network|socket/i.test(msg)) {
    return `无法连接更新服务器（${msg}）。如当前网络无法直连 GitHub，请在「设置 → 网络与代理」开启系统代理，或填写更新镜像前缀。`;
  }
  return msg || "检查或下载更新失败，请稍后重试。";
}

interface GitHubAssetWire {
  name?: unknown;
  size?: unknown;
  browser_download_url?: unknown;
  digest?: unknown;
}

interface GitHubReleaseWire {
  tag_name?: unknown;
  name?: unknown;
  published_at?: unknown;
  created_at?: unknown;
  prerelease?: unknown;
  draft?: unknown;
  html_url?: unknown;
  body?: unknown;
  assets?: unknown;
}

export class AppUpdaterService {
  readonly updatesDir: string;
  private readonly statePath: string;
  private readonly currentVersion: string;
  private readonly installMode: UpdateInstallMode;
  private readonly repo: string;
  private readonly apiBaseUrl: string;
  private readonly buildStamp?: Record<string, unknown>;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly fetchImpl: typeof fetch;
  private readonly runWithNetworkContext: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly onLaunchInstaller?: AppUpdaterServiceOptions["onLaunchInstaller"];
  private readonly now: () => number;

  private persisted: PersistedUpdaterState;
  private checking = false;
  private lastError: string | null = null;
  private downloadState: UpdateDownloadProgress = {
    status: "idle",
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0,
    speedBytesPerSec: 0,
  };
  private activeAbort: AbortController | null = null;
  private activeDownloadFileName: string | null = null;

  constructor(opts: AppUpdaterServiceOptions) {
    this.updatesDir = resolve(opts.agentDir, "updates");
    this.statePath = join(this.updatesDir, STATE_FILE_NAME);
    this.currentVersion = (opts.currentVersion?.trim() || defaultCurrentVersion()).replace(/^v/i, "");
    this.installMode = opts.installMode ?? defaultInstallMode();
    this.repo = (opts.repo ?? process.env.CALCITE_UPDATE_REPO ?? DEFAULT_REPO).trim() || DEFAULT_REPO;
    this.apiBaseUrl = (opts.apiBaseUrl ?? process.env.CALCITE_UPDATE_API_BASE ?? DEFAULT_API_BASE).replace(/\/+$/, "");
    this.buildStamp = opts.buildStamp;
    this.platform = opts.platform ?? process.platform;
    this.arch = opts.arch ?? process.arch;
    this.fetchImpl = opts.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.runWithNetworkContext = opts.runWithNetworkContext ?? ((fn) => fn());
    this.onLaunchInstaller = opts.onLaunchInstaller;
    this.now = opts.now ?? (() => Date.now());

    mkdirSync(this.updatesDir, { recursive: true });
    this.persisted = this.loadPersistedState();
    this.runStartupAutoCleanupIfEligible();
  }

  private defaultConfig(): AppUpdateConfig {
    return {
      channel: "stable",
      autoCheck: true,
      autoCleanupAfterInstall: true,
      mirrorPrefix: "",
    };
  }

  private loadPersistedState(): PersistedUpdaterState {
    const fallback: PersistedUpdaterState = {
      schemaVersion: 1,
      config: this.defaultConfig(),
      lastCheckedAt: null,
      releases: [],
      files: {},
      pendingCleanupAfterInstall: null,
      lastAutoCleanup: null,
    };
    if (!existsSync(this.statePath)) return fallback;
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, "utf8")) as Partial<PersistedUpdaterState>;
      const rawCfg = parsed.config ?? ({} as Partial<AppUpdateConfig>);
      const channel: UpdateChannel = rawCfg.channel === "prerelease" ? "prerelease" : "stable";
      let mirrorPrefix = "";
      try {
        mirrorPrefix = normalizeMirrorPrefix(rawCfg.mirrorPrefix ?? "");
      } catch {
        mirrorPrefix = "";
      }
      return {
        schemaVersion: 1,
        config: {
          channel,
          autoCheck: rawCfg.autoCheck !== false,
          autoCleanupAfterInstall: rawCfg.autoCleanupAfterInstall !== false,
          mirrorPrefix,
        },
        etag: typeof parsed.etag === "string" ? parsed.etag : undefined,
        lastCheckedAt: typeof parsed.lastCheckedAt === "number" ? parsed.lastCheckedAt : null,
        releases: Array.isArray(parsed.releases) ? parsed.releases : [],
        files: parsed.files && typeof parsed.files === "object" ? parsed.files : {},
        pendingCleanupAfterInstall: parsed.pendingCleanupAfterInstall ?? null,
        lastAutoCleanup: parsed.lastAutoCleanup ?? null,
      };
    } catch {
      return fallback;
    }
  }

  private savePersistedState(): void {
    mkdirSync(this.updatesDir, { recursive: true });
    const tmp = `${this.statePath}.${process.pid}.${this.now()}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(this.persisted, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, this.statePath);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore temp cleanup error
      }
      throw err;
    }
  }

  /** 若上次启动过安装器且当前版本已成功升级到位，自动清理该已安装旧包与孤儿 `.part`。 */
  private runStartupAutoCleanupIfEligible(): void {
    if (!this.persisted.config.autoCleanupAfterInstall) return;
    const pending = this.persisted.pendingCleanupAfterInstall;
    if (!pending) return;
    if (compareSemver(this.currentVersion, pending.targetVersion) < 0) return;

    let removedCount = 0;
    let freedBytes = 0;
    const candidateNames = new Set<string>([pending.fileName]);
    try {
      for (const name of readdirSync(this.updatesDir)) {
        if (name.endsWith(".part")) candidateNames.add(name);
      }
    } catch {
      // ignore scan errors
    }

    for (const name of candidateNames) {
      try {
        const safeName = sanitizeFileName(name);
        const full = join(this.updatesDir, safeName);
        if (!existsSync(full) || !isStrictlyInsideDir(this.updatesDir, full)) continue;
        const st = statSync(full);
        if (!st.isFile()) continue;
        unlinkSync(full);
        removedCount += 1;
        freedBytes += st.size;
        if (this.persisted.files) delete this.persisted.files[safeName];
      } catch {
        // skip individual locked/invalid files
      }
    }

    this.persisted.pendingCleanupAfterInstall = null;
    if (removedCount > 0) {
      this.persisted.lastAutoCleanup = { at: this.now(), removedCount, freedBytes };
    }
    this.savePersistedState();
  }

  private recommendedAssetKind(): UpdateAssetKind {
    return this.installMode === "portable" ? "portable" : "installer";
  }

  private normalizeReleasesForCurrent(rawList: UpdateReleaseInfo[]): UpdateReleaseInfo[] {
    const channel = this.persisted.config.channel;
    const recommended = this.recommendedAssetKind();
    return rawList
      .filter((r) => channel === "prerelease" || !r.prerelease)
      .map((r) => {
        const cmp = compareSemver(r.version, this.currentVersion);
        return {
          ...r,
          isCurrent: cmp === 0,
          isNewer: cmp > 0,
          recommendedAssetKind: recommended,
        };
      })
      .sort((a, b) => compareSemver(b.version, a.version));
  }

  private parseGitHubReleases(raw: unknown): UpdateReleaseInfo[] {
    if (!Array.isArray(raw)) return [];
    const recommended = this.recommendedAssetKind();
    const out: UpdateReleaseInfo[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const rel = item as GitHubReleaseWire;
      if (rel.draft === true) continue;
      const tagName = typeof rel.tag_name === "string" ? rel.tag_name.trim() : "";
      if (!tagName) continue;
      const version = tagName.replace(/^v/i, "");
      if (!parseSemver(version)) continue;

      const rawAssets = Array.isArray(rel.assets) ? rel.assets : [];
      const assets: UpdateAssetInfo[] = [];
      let checksumsUrl: string | undefined;

      for (const rawAsset of rawAssets) {
        if (!rawAsset || typeof rawAsset !== "object") continue;
        const a = rawAsset as GitHubAssetWire;
        const name = typeof a.name === "string" ? a.name.trim() : "";
        const url = typeof a.browser_download_url === "string" ? a.browser_download_url.trim() : "";
        const sizeBytes = typeof a.size === "number" && Number.isFinite(a.size) ? a.size : 0;
        if (!name || !url) continue;
        const lower = name.toLowerCase();
        if (lower === "sha256sums.txt") {
          checksumsUrl = url;
          continue;
        }
        if (lower.endsWith(".blockmap") || lower === "latest.yml") continue;
        const ext = extname(lower);
        if (!ALLOWED_INSTALLER_EXTS.has(ext)) continue;
        const kind: UpdateAssetKind = lower.includes("portable") ? "portable" : "installer";
        const digest = normalizeGitHubDigest(a.digest);
        assets.push({
          kind,
          name,
          sizeBytes,
          downloadUrl: url,
          ...(digest ? { sha256: digest } : {}),
        });
      }

      const cmp = compareSemver(version, this.currentVersion);
      out.push({
        version,
        tagName,
        name: typeof rel.name === "string" && rel.name.trim() ? rel.name.trim() : tagName,
        publishedAt:
          typeof rel.published_at === "string" && rel.published_at
            ? rel.published_at
            : typeof rel.created_at === "string"
              ? rel.created_at
              : "",
        prerelease: Boolean(rel.prerelease),
        htmlUrl:
          typeof rel.html_url === "string" && rel.html_url.trim()
            ? rel.html_url.trim()
            : `https://github.com/${this.repo}/releases/tag/${encodeURIComponent(tagName)}`,
        body: typeof rel.body === "string" ? rel.body : "",
        isCurrent: cmp === 0,
        isNewer: cmp > 0,
        assets,
        ...(checksumsUrl ? { checksumsUrl } : {}),
        recommendedAssetKind: recommended,
      });
    }
    return out.sort((a, b) => compareSemver(b.version, a.version));
  }

  /** 扫描 `<agentDir>/updates/`，盘点全部已下载安装包与临时 `.part` 文件。 */
  scanPackages(): UpdatePackageInventory {
    mkdirSync(this.updatesDir, { recursive: true });
    const items: CachedInstallerPackage[] = [];
    let totalBytes = 0;
    let reclaimableBytes = 0;
    let outdatedCount = 0;
    let tempCount = 0;

    let names: string[] = [];
    try {
      names = readdirSync(this.updatesDir);
    } catch {
      names = [];
    }

    for (const name of names) {
      if (name === STATE_FILE_NAME || name.endsWith(".tmp")) continue;
      const lower = name.toLowerCase();
      const isPart = lower.endsWith(".part");
      const ext = extname(lower);
      if (!isPart && !ALLOWED_INSTALLER_EXTS.has(ext)) continue;

      const fullPath = join(this.updatesDir, name);
      if (!isStrictlyInsideDir(this.updatesDir, fullPath)) continue;
      let st;
      try {
        st = statSync(fullPath);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;

      const meta = this.persisted.files?.[name];
      const inferred = inferPackageInfoFromName(name);
      const version = meta?.version ?? inferred.version;
      const assetKind: UpdateAssetKind | "temp" = isPart ? "temp" : (meta?.assetKind ?? inferred.assetKind);
      const activeDownload =
        this.activeDownloadFileName !== null &&
        (name === this.activeDownloadFileName || name === `${this.activeDownloadFileName}.part`);

      const cmp = version ? compareSemver(version, this.currentVersion) : null;
      const isOlderOrEqualToCurrent = !isPart && cmp !== null && cmp <= 0;
      const isNewerThanCurrent = !isPart && cmp !== null && cmp > 0;

      totalBytes += st.size;
      if (isPart) {
        tempCount += 1;
        if (!activeDownload) reclaimableBytes += st.size;
      } else if (isOlderOrEqualToCurrent) {
        outdatedCount += 1;
        if (!activeDownload) reclaimableBytes += st.size;
      }

      items.push({
        fileName: name,
        filePath: fullPath,
        version,
        assetKind,
        sizeBytes: st.size,
        modifiedAt: Math.round(st.mtimeMs),
        ...(meta?.sha256 ? { sha256: meta.sha256 } : {}),
        verified: Boolean(meta?.verified),
        isOlderOrEqualToCurrent,
        isNewerThanCurrent,
        activeDownload,
      });
    }

    items.sort((a, b) => {
      if (a.assetKind === "temp" && b.assetKind !== "temp") return 1;
      if (b.assetKind === "temp" && a.assetKind !== "temp") return -1;
      if (a.version && b.version) {
        const cmp = compareSemver(b.version, a.version);
        if (cmp !== 0) return cmp;
      }
      return b.modifiedAt - a.modifiedAt;
    });

    return {
      updatesDir: this.updatesDir,
      items,
      totalBytes,
      reclaimableBytes,
      outdatedCount,
      tempCount,
    };
  }

  getState(): AppUpdateState {
    const releases = this.normalizeReleasesForCurrent(this.persisted.releases ?? []);
    const latest = releases[0] ?? null;
    const hasUpdate = Boolean(latest && latest.isNewer);
    return {
      currentVersion: this.currentVersion,
      installMode: this.installMode,
      platform: this.platform,
      arch: this.arch,
      repo: this.repo,
      ...(this.buildStamp ? { buildStamp: this.buildStamp } : {}),
      config: { ...this.persisted.config },
      checking: this.checking,
      lastCheckedAt: this.persisted.lastCheckedAt ?? null,
      lastError: this.lastError,
      hasUpdate,
      latest,
      releases,
      download: { ...this.downloadState },
      packages: this.scanPackages(),
      lastAutoCleanup: this.persisted.lastAutoCleanup ?? null,
    };
  }

  setConfig(patch: Partial<AppUpdateConfig>): AppUpdateState {
    const next: AppUpdateConfig = { ...this.persisted.config };
    if (patch.channel === "stable" || patch.channel === "prerelease") {
      next.channel = patch.channel;
    }
    if (typeof patch.autoCheck === "boolean") {
      next.autoCheck = patch.autoCheck;
    }
    if (typeof patch.autoCleanupAfterInstall === "boolean") {
      next.autoCleanupAfterInstall = patch.autoCleanupAfterInstall;
    }
    if (patch.mirrorPrefix !== undefined) {
      next.mirrorPrefix = normalizeMirrorPrefix(patch.mirrorPrefix);
    }
    this.persisted.config = next;
    this.savePersistedState();
    return this.getState();
  }

  async checkUpdates(opts?: { force?: boolean; channel?: UpdateChannel }): Promise<AppUpdateState> {
    if (opts?.channel === "stable" || opts?.channel === "prerelease") {
      this.persisted.config.channel = opts.channel;
      this.savePersistedState();
    }
    if (this.checking) return this.getState();

    this.checking = true;
    this.lastError = null;
    const releasesUrl = `${this.apiBaseUrl}/repos/${this.repo}/releases?per_page=15`;
    try {
      const headers: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "User-Agent": `Calcite/${this.currentVersion}`,
      };
      if (!opts?.force && this.persisted.etag) {
        headers["If-None-Match"] = this.persisted.etag;
      }

      const res = await this.runWithNetworkContext(() =>
        this.fetchImpl(releasesUrl, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(20_000),
        }),
      );

      if (res.status === 304) {
        this.persisted.lastCheckedAt = this.now();
        this.savePersistedState();
        return this.getState();
      }
      if (!res.ok) {
        this.lastError = formatFriendlyNetworkError(new Error(`HTTP ${res.status}`), res.status);
        return this.getState();
      }

      const json = (await res.json()) as unknown;
      const parsed = this.parseGitHubReleases(json);
      const nextEtag = res.headers.get("etag") ?? undefined;
      this.persisted.releases = parsed;
      this.persisted.lastCheckedAt = this.now();
      if (nextEtag) this.persisted.etag = nextEtag;
      this.savePersistedState();
      return this.getState();
    } catch (err) {
      this.lastError = formatFriendlyNetworkError(err);
      return this.getState();
    } finally {
      this.checking = false;
    }
  }

  private async resolveExpectedSha256(
    release: UpdateReleaseInfo,
    asset: UpdateAssetInfo,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (asset.sha256) return asset.sha256.toLowerCase();
    if (!release.checksumsUrl) return undefined;
    const targetUrl = applyMirrorPrefix(release.checksumsUrl, this.persisted.config.mirrorPrefix);
    const allowedOrigin = new URL(this.apiBaseUrl).origin;
    if (!isSafeDownloadUrl(targetUrl, allowedOrigin)) return undefined;
    try {
      const res = await this.runWithNetworkContext(() =>
        this.fetchImpl(targetUrl, {
          method: "GET",
          headers: { "User-Agent": `Calcite/${this.currentVersion}` },
          signal,
        }),
      );
      if (!res.ok) return undefined;
      const text = await res.text();
      return parseSha256Sums(text).get(asset.name);
    } catch {
      return undefined;
    }
  }

  /** 启动指定版本安装包的流式下载与 SHA-256 校验（若本地已有已校验同包则直接秒复用）。 */
  async startDownload(input: {
    version: string;
    assetKind?: UpdateAssetKind;
  }): Promise<{ started: boolean; reused: boolean; state: AppUpdateState }> {
    if (this.downloadState.status === "downloading" || this.downloadState.status === "verifying") {
      throw new Error("当前已有更新包正在下载，请等待完成或先取消当前下载。");
    }

    const wantedVersion = input.version.trim().replace(/^v/i, "");
    const releases = this.normalizeReleasesForCurrent(this.persisted.releases ?? []);
    const release = releases.find((r) => r.version === wantedVersion || r.tagName === input.version.trim());
    if (!release) {
      throw new Error(`未在发行版列表中找到版本 ${input.version}，请先点击「检查更新」。`);
    }

    const preferredKind: UpdateAssetKind = input.assetKind ?? this.recommendedAssetKind();
    const asset =
      release.assets.find((a) => a.kind === preferredKind) ??
      release.assets[0];
    if (!asset) {
      throw new Error(`版本 v${release.version} 未附带适配当前平台的安装包产物。`);
    }

    const safeFileName = sanitizeFileName(asset.name);
    const destPath = join(this.updatesDir, safeFileName);
    if (!isStrictlyInsideDir(this.updatesDir, destPath)) {
      throw new Error("目标保存路径超出受控更新目录边界。");
    }

    // 检查是否已有完整且校验通过的本地缓存包
    if (existsSync(destPath)) {
      const st = statSync(destPath);
      if (st.isFile() && (asset.sizeBytes <= 0 || st.size === asset.sizeBytes)) {
        const existingSha = sha256FileSync(destPath);
        const expected = asset.sha256?.toLowerCase() ?? this.persisted.files?.[safeFileName]?.sha256?.toLowerCase();
        if (!expected || expected === existingSha) {
          this.persisted.files ??= {};
          this.persisted.files[safeFileName] = {
            version: release.version,
            assetKind: asset.kind,
            sha256: existingSha,
            verified: Boolean(expected),
            downloadedAt: this.now(),
          };
          this.savePersistedState();
          this.downloadState = {
            status: "ready",
            version: release.version,
            assetKind: asset.kind,
            fileName: safeFileName,
            filePath: destPath,
            downloadedBytes: st.size,
            totalBytes: st.size,
            percent: 100,
            speedBytesPerSec: 0,
            ...(expected ? { expectedSha256: expected } : {}),
            actualSha256: existingSha,
            verified: Boolean(expected),
            startedAt: this.now(),
            finishedAt: this.now(),
          };
          return { started: false, reused: true, state: this.getState() };
        }
      }
    }

    const controller = new AbortController();
    this.activeAbort = controller;
    this.activeDownloadFileName = safeFileName;
    const startedAt = this.now();
    this.downloadState = {
      status: "downloading",
      version: release.version,
      assetKind: asset.kind,
      fileName: safeFileName,
      filePath: destPath,
      downloadedBytes: 0,
      totalBytes: asset.sizeBytes,
      percent: 0,
      speedBytesPerSec: 0,
      ...(asset.sha256 ? { expectedSha256: asset.sha256 } : {}),
      verified: false,
      startedAt,
    };

    void this.runDownloadTask(release, asset, safeFileName, destPath, controller);
    return { started: true, reused: false, state: this.getState() };
  }

  private async runDownloadTask(
    release: UpdateReleaseInfo,
    asset: UpdateAssetInfo,
    safeFileName: string,
    destPath: string,
    controller: AbortController,
  ): Promise<void> {
    const partPath = `${destPath}.part`;
    let writer: ReturnType<typeof createWriteStream> | null = null;
    try {
      mkdirSync(this.updatesDir, { recursive: true });
      const expectedSha = await this.resolveExpectedSha256(release, asset, controller.signal);
      if (expectedSha) {
        this.downloadState.expectedSha256 = expectedSha;
      }

      const downloadUrl = applyMirrorPrefix(asset.downloadUrl, this.persisted.config.mirrorPrefix);
      const allowedOrigin = new URL(this.apiBaseUrl).origin;
      if (!isSafeDownloadUrl(downloadUrl, allowedOrigin)) {
        throw new Error(`不安全的下载地址协议：${downloadUrl}`);
      }

      const res = await this.runWithNetworkContext(() =>
        this.fetchImpl(downloadUrl, {
          method: "GET",
          headers: { "User-Agent": `Calcite/${this.currentVersion}` },
          redirect: "follow",
          signal: controller.signal,
        }),
      );
      if (!res.ok || !res.body) {
        throw new Error(formatFriendlyNetworkError(new Error(`HTTP ${res.status}`), res.status));
      }

      const contentLengthHeader = Number(res.headers.get("content-length") ?? "0");
      const totalBytes =
        Number.isFinite(contentLengthHeader) && contentLengthHeader > 0
          ? contentLengthHeader
          : asset.sizeBytes;
      this.downloadState.totalBytes = totalBytes;

      const hash = createHash("sha256");
      writer = createWriteStream(partPath, { flags: "w", mode: 0o600 });
      const reader = res.body.getReader();
      let downloadedBytes = 0;
      let sampleAt = this.now();
      let sampleBytes = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        hash.update(buf);
        if (!writer.write(buf)) {
          await new Promise<void>((resolveDrain, rejectDrain) => {
            writer!.once("drain", resolveDrain);
            writer!.once("error", rejectDrain);
          });
        }
        downloadedBytes += buf.byteLength;
        const nowMs = this.now();
        const elapsed = nowMs - sampleAt;
        if (elapsed >= 250) {
          const speed = Math.round(((downloadedBytes - sampleBytes) * 1000) / Math.max(1, elapsed));
          this.downloadState.speedBytesPerSec = speed;
          sampleAt = nowMs;
          sampleBytes = downloadedBytes;
        }
        this.downloadState.downloadedBytes = downloadedBytes;
        this.downloadState.percent =
          totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
      }

      await new Promise<void>((resolveEnd, rejectEnd) => {
        writer!.once("finish", resolveEnd);
        writer!.once("error", rejectEnd);
        writer!.end();
      });
      writer = null;

      this.downloadState.status = "verifying";
      const actualSha = hash.digest("hex").toLowerCase();
      this.downloadState.actualSha256 = actualSha;

      if (expectedSha && actualSha !== expectedSha) {
        try {
          unlinkSync(partPath);
        } catch {
          // ignore
        }
        throw new Error(
          `安装包 SHA-256 校验不匹配（期望 ${expectedSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…），已自动丢弃损坏或被篡改的临时文件。`,
        );
      }

      renameSync(partPath, destPath);
      const verified = Boolean(expectedSha);
      this.persisted.files ??= {};
      this.persisted.files[safeFileName] = {
        version: release.version,
        assetKind: asset.kind,
        sha256: actualSha,
        verified,
        downloadedAt: this.now(),
      };
      this.savePersistedState();

      this.downloadState = {
        ...this.downloadState,
        status: "ready",
        downloadedBytes,
        totalBytes: totalBytes || downloadedBytes,
        percent: 100,
        speedBytesPerSec: 0,
        actualSha256: actualSha,
        verified,
        filePath: destPath,
        finishedAt: this.now(),
      };
    } catch (err) {
      if (writer) {
        try {
          writer.destroy();
        } catch {
          // ignore
        }
      }
      try {
        if (existsSync(partPath)) unlinkSync(partPath);
      } catch {
        // ignore
      }
      if (controller.signal.aborted) {
        this.downloadState = {
          ...this.downloadState,
          status: "cancelled",
          speedBytesPerSec: 0,
          error: "已取消下载并清理临时文件。",
          finishedAt: this.now(),
        };
      } else {
        this.downloadState = {
          ...this.downloadState,
          status: "error",
          speedBytesPerSec: 0,
          error: formatFriendlyNetworkError(err),
          finishedAt: this.now(),
        };
      }
    } finally {
      if (this.activeAbort === controller) {
        this.activeAbort = null;
        this.activeDownloadFileName = null;
      }
    }
  }

  cancelDownload(): AppUpdateState {
    if (this.activeAbort) {
      const target = this.activeDownloadFileName;
      this.activeAbort.abort();
      this.activeAbort = null;
      this.activeDownloadFileName = null;
      if (target) {
        const partPath = join(this.updatesDir, `${target}.part`);
        try {
          if (existsSync(partPath) && isStrictlyInsideDir(this.updatesDir, partPath)) {
            unlinkSync(partPath);
          }
        } catch {
          // ignore if writer is still closing; runDownloadTask finally/catch also unlinks it
        }
      }
      this.downloadState = {
        ...this.downloadState,
        status: "cancelled",
        speedBytesPerSec: 0,
        error: "已取消下载并清理临时文件。",
        finishedAt: this.now(),
      };
    }
    return this.getState();
  }

  /** 校验并拉起已下载安装包（仅允许 `<agentDir>/updates/` 内合法安装包）。 */
  async installPackage(input: {
    fileName: string;
    quitAfterLaunch?: boolean;
  }): Promise<LaunchInstallerResult> {
    const safeName = sanitizeFileName(input.fileName);
    if (safeName.toLowerCase().endsWith(".part")) {
      throw new Error("不能启动未下载完成的 .part 临时文件。");
    }
    const fullPath = join(this.updatesDir, safeName);
    if (!isStrictlyInsideDir(this.updatesDir, fullPath) || !existsSync(fullPath)) {
      throw new Error(`未找到安装包：${safeName}`);
    }
    const st = statSync(fullPath);
    if (!st.isFile() || st.size <= 0) {
      throw new Error(`安装包文件异常或为空：${safeName}`);
    }

    const meta = this.persisted.files?.[safeName];
    if (meta?.sha256) {
      const actual = sha256FileSync(fullPath);
      if (actual !== meta.sha256.toLowerCase()) {
        throw new Error("安装前复检 SHA-256 失败：磁盘文件已被修改或损坏，请删除后重新下载。");
      }
    }

    const inferred = inferPackageInfoFromName(safeName);
    const assetKind: UpdateAssetKind =
      meta?.assetKind ?? (inferred.assetKind === "portable" ? "portable" : "installer");
    const targetVersion = meta?.version ?? inferred.version ?? "";
    const quitAfterLaunch =
      input.quitAfterLaunch !== undefined
        ? Boolean(input.quitAfterLaunch)
        : assetKind === "installer" && this.installMode === "installed";

    if (this.persisted.config.autoCleanupAfterInstall && targetVersion) {
      this.persisted.pendingCleanupAfterInstall = {
        fileName: safeName,
        targetVersion,
        launchedAt: this.now(),
      };
      this.savePersistedState();
    }

    if (this.onLaunchInstaller) {
      const res = await this.onLaunchInstaller({
        filePath: fullPath,
        fileName: safeName,
        assetKind,
        quitAfterLaunch,
      });
      return {
        ok: res.ok,
        launched: res.ok,
        willQuit: Boolean(res.willQuit),
        filePath: fullPath,
        detail:
          res.detail ??
          (res.ok
            ? res.willQuit
              ? `已启动安装包 ${safeName}，方解石即将自动退出以便完成覆盖升级。`
              : `已启动 ${safeName}。`
            : `启动安装包失败：${res.error ?? "未知错误"}`),
        ...(res.error ? { error: res.error } : {}),
      };
    }

    // 独立 Daemon 回退：在 Windows 上分离进程拉起安装包，不阻塞当前进程
    if (this.platform === "win32") {
      const child = spawn(fullPath, [], {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
      child.unref();
      return {
        ok: true,
        launched: true,
        willQuit: false,
        filePath: fullPath,
        detail: `已拉起安装程序 ${safeName}，请按安装向导完成更新。`,
      };
    }

    return {
      ok: false,
      launched: false,
      willQuit: false,
      filePath: fullPath,
      detail: `安装包已就绪（${fullPath}），请在当前操作系统中手动打开安装。`,
      error: "manual_install_required",
    };
  }

  /** 清理已下载的安装包与 `.part` 临时文件（`outdated` | `all` | `file`）。 */
  cleanupPackages(input?: { mode?: UpdateCleanupMode; fileName?: string }): UpdateCleanupResult {
    const mode: UpdateCleanupMode =
      input?.mode === "all" || input?.mode === "file" ? input.mode : "outdated";
    const removedFiles: string[] = [];
    let freedBytes = 0;

    const tryRemove = (fileName: string): void => {
      const safeName = sanitizeFileName(fileName);
      if (
        this.activeDownloadFileName &&
        (safeName === this.activeDownloadFileName || safeName === `${this.activeDownloadFileName}.part`)
      ) {
        return;
      }
      const fullPath = join(this.updatesDir, safeName);
      if (!isStrictlyInsideDir(this.updatesDir, fullPath) || !existsSync(fullPath)) return;
      const st = statSync(fullPath);
      if (!st.isFile()) return;
      unlinkSync(fullPath);
      removedFiles.push(safeName);
      freedBytes += st.size;
      if (this.persisted.files) delete this.persisted.files[safeName];
      if (this.downloadState.fileName === safeName && this.downloadState.status === "ready") {
        this.downloadState = {
          status: "idle",
          downloadedBytes: 0,
          totalBytes: 0,
          percent: 0,
          speedBytesPerSec: 0,
        };
      }
    };

    if (mode === "file") {
      if (!input?.fileName?.trim()) {
        throw new Error("按单文件清理时必须提供 fileName。");
      }
      tryRemove(input.fileName);
    } else {
      const inv = this.scanPackages();
      for (const item of inv.items) {
        if (item.activeDownload) continue;
        if (mode === "all") {
          tryRemove(item.fileName);
        } else if (item.assetKind === "temp" || item.isOlderOrEqualToCurrent) {
          tryRemove(item.fileName);
        }
      }
    }

    if (removedFiles.length > 0) {
      this.savePersistedState();
    }

    return {
      ok: true,
      mode,
      removedCount: removedFiles.length,
      freedBytes,
      removedFiles,
      state: this.getState(),
    };
  }

  dispose(): void {
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
      this.activeDownloadFileName = null;
    }
  }
}
