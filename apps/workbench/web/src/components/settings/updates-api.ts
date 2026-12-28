/**
 * 前端在线更新与版本管理客户端（对接 Daemon `/api/updates/*`）。
 */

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
  platform: string;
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

export interface UpdateInstallResponse {
  ok: boolean;
  launched?: boolean;
  willQuit?: boolean;
  filePath?: string;
  detail?: string;
  error?: string;
}

export interface UpdateCleanupResponse {
  ok: boolean;
  mode: UpdateCleanupMode;
  removedCount: number;
  freedBytes: number;
  removedFiles: string[];
  state: AppUpdateState;
}

function normalizeBase(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

function makeHeaders(authToken?: string, json = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (json) headers["Content-Type"] = "application/json";
  const tok = authToken?.trim();
  if (tok) headers.Authorization = `Bearer ${tok}`;
  return headers;
}

async function requestUpdateJson<T>(
  baseUrl: string,
  path: string,
  opts: { method: "GET" | "POST"; authToken?: string; body?: Record<string, unknown>; signal?: AbortSignal },
): Promise<T> {
  const base = normalizeBase(baseUrl);
  if (!base) throw new Error("未连接到本地引擎服务");
  const res = await fetch(`${base}${path}`, {
    method: opts.method,
    headers: makeHeaders(opts.authToken, opts.method === "POST"),
    ...(opts.method === "POST" ? { body: JSON.stringify(opts.body ?? {}) } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || data.ok === false) {
    const detail =
      typeof data.detail === "string" && data.detail
        ? data.detail
        : typeof data.error === "string" && data.error
          ? data.error
          : `HTTP ${res.status}`;
    throw new Error(detail);
  }
  return data as T;
}

export async function fetchUpdateState(
  baseUrl: string,
  authToken?: string,
  signal?: AbortSignal,
): Promise<AppUpdateState> {
  const res = await requestUpdateJson<{ ok: true; state: AppUpdateState }>(baseUrl, "/api/updates/state", {
    method: "GET",
    authToken,
    signal,
  });
  return res.state;
}

export async function checkForUpdates(
  baseUrl: string,
  authToken?: string,
  input?: { force?: boolean; channel?: UpdateChannel },
): Promise<AppUpdateState> {
  const res = await requestUpdateJson<{ ok: true; state: AppUpdateState }>(baseUrl, "/api/updates/check", {
    method: "POST",
    authToken,
    body: { ...(input ?? {}) },
  });
  return res.state;
}

export async function saveUpdaterConfig(
  baseUrl: string,
  authToken: string | undefined,
  patch: Partial<AppUpdateConfig>,
): Promise<AppUpdateState> {
  const res = await requestUpdateJson<{ ok: true; state: AppUpdateState }>(baseUrl, "/api/updates/config", {
    method: "POST",
    authToken,
    body: patch as Record<string, unknown>,
  });
  return res.state;
}

export async function startUpdateDownload(
  baseUrl: string,
  authToken: string | undefined,
  input: { version: string; assetKind?: UpdateAssetKind },
): Promise<{ started: boolean; reused: boolean; state: AppUpdateState }> {
  return requestUpdateJson<{ ok: true; started: boolean; reused: boolean; state: AppUpdateState }>(
    baseUrl,
    "/api/updates/download",
    {
      method: "POST",
      authToken,
      body: input as Record<string, unknown>,
    },
  );
}

export async function cancelUpdateDownload(baseUrl: string, authToken?: string): Promise<AppUpdateState> {
  const res = await requestUpdateJson<{ ok: true; state: AppUpdateState }>(baseUrl, "/api/updates/cancel", {
    method: "POST",
    authToken,
    body: {},
  });
  return res.state;
}

export async function installUpdatePackage(
  baseUrl: string,
  authToken: string | undefined,
  input: { fileName: string; quitAfterLaunch?: boolean },
): Promise<UpdateInstallResponse> {
  return requestUpdateJson<UpdateInstallResponse>(baseUrl, "/api/updates/install", {
    method: "POST",
    authToken,
    body: input as Record<string, unknown>,
  });
}

export async function cleanupUpdatePackages(
  baseUrl: string,
  authToken: string | undefined,
  input: { mode: UpdateCleanupMode; fileName?: string },
): Promise<UpdateCleanupResponse> {
  return requestUpdateJson<UpdateCleanupResponse>(baseUrl, "/api/updates/cleanup", {
    method: "POST",
    authToken,
    body: input as Record<string, unknown>,
  });
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${idx === 0 ? Math.round(value) : value.toFixed(value >= 100 ? 0 : 1)} ${units[idx]}`;
}

export function formatDownloadSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "—";
  return `${formatFileSize(bytesPerSec)}/s`;
}

export function formatTimestamp(ts: number | string | null | undefined, locale: "zh-CN" | "en-US"): string {
  if (!ts) return locale === "en-US" ? "Never" : "尚未检查";
  const d = typeof ts === "number" ? new Date(ts) : new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toLocaleString(locale === "en-US" ? "en-US" : "zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}
