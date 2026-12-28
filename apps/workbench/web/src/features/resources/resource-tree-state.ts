/**
 * 资源引入器纯函数与状态持久化工具（迁自 ResourceDrawer.tsx，U09 内部拆分）。
 */
import type { MountEntry, MountKind, MountTreeEntry } from "../../types.ts";
import type { LocaleId } from "../../lib/i18n.ts";

export type ResourceView = "tree" | "media" | "runs";
export type ResourceTypeFilter = "all" | "image" | "video" | "audio" | "script" | "text";
export type ResourceSortMode = "mtime" | "name" | "size";

export const MOUNT_KIND_META: Record<
  MountKind,
  { icon: "git" | "image" | "text" | "folder"; label: string; labelEn: string }
> = {
  repo: { icon: "git", label: "代码仓库", labelEn: "Code Repo" },
  media: { icon: "image", label: "素材库", labelEn: "Media" },
  docs: { icon: "text", label: "文档库", labelEn: "Docs" },
  folder: { icon: "folder", label: "普通目录", labelEn: "Folder" },
};

export const WORKSPACE_MOUNT: MountEntry = {
  alias: "workspace",
  label: "主工作区",
  path: "",
  kind: "folder",
  access: "readwrite",
  enabled: true,
  addedAt: 0,
  exists: true,
  isGitRepo: false,
};

export const FILTER_OPTIONS: Array<{
  id: ResourceTypeFilter;
  label: string;
  labelEn: string;
  icon: "archive" | "image" | "video" | "audio" | "code" | "text";
}> = [
  { id: "all", label: "全部", labelEn: "All", icon: "archive" },
  { id: "image", label: "图片", labelEn: "Images", icon: "image" },
  { id: "video", label: "视频", labelEn: "Videos", icon: "video" },
  { id: "audio", label: "音频", labelEn: "Audio", icon: "audio" },
  { id: "script", label: "脚本", labelEn: "Scripts", icon: "code" },
  { id: "text", label: "文档", labelEn: "Docs", icon: "text" },
];

export const SCRIPT_EXT_RE = /\.(js|mjs|cjs|ts|tsx|py|ps1|sh)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico|heic|heif|tiff?|jfif)$/i;
const VIDEO_EXT_RE = /\.(mp4|webm|mov|mkv|avi|m4v)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|ogg|m4a|flac|aac)$/i;

/** 统一解析文件条目媒体类型：优先后端 mediaKind，其次 mimeType，最后按文件名后缀兜底。 */
export function resolveEntryMediaKind(
  entry: Pick<MountTreeEntry, "kind" | "name" | "mediaKind" | "mimeType">,
): NonNullable<MountTreeEntry["mediaKind"]> {
  if (
    entry.mediaKind === "image" ||
    entry.mediaKind === "video" ||
    entry.mediaKind === "audio" ||
    entry.mediaKind === "text"
  ) {
    return entry.mediaKind;
  }
  const mime = (entry.mimeType ?? "").toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("text/") || mime === "application/json" || mime === "application/xml") return "text";
  if (IMAGE_EXT_RE.test(entry.name)) return "image";
  if (VIDEO_EXT_RE.test(entry.name)) return "video";
  if (AUDIO_EXT_RE.test(entry.name)) return "audio";
  return entry.mediaKind ?? "other";
}

export const RESOURCE_DRAWER_TREE_STATE_PREFIX = "calcite.resourceDrawer.treeState.v1::";

export interface ResourceDrawerTreeState {
  expandedRoots: Record<string, boolean>;
  expandedDirs: Record<string, boolean>;
}

export interface ResourceTreeStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function getSafeLocalStorage(): ResourceTreeStorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function normalizeRelativeDirPath(relativePath: string): string {
  return relativePath.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

export function createEmptyResourceDrawerTreeState(): ResourceDrawerTreeState {
  return { expandedRoots: {}, expandedDirs: {} };
}

export function normalizeResourceDrawerScopeKey(workspaceDir?: string, refreshKey?: string): string {
  const raw = (workspaceDir ?? "").trim() || (refreshKey ?? "").trim();
  if (!raw) return "default";
  const slashes = raw.replace(/\\/g, "/");
  if (/^\/+$/.test(slashes)) return "/";
  const trimmed = slashes.replace(/\/+$/, "");
  return trimmed || "default";
}

export function resourceDrawerTreeStorageKey(workspaceDir?: string, refreshKey?: string): string {
  return `${RESOURCE_DRAWER_TREE_STATE_PREFIX}${normalizeResourceDrawerScopeKey(workspaceDir, refreshKey)}`;
}

export function resourceDirStateKey(alias: string, relativePath: string): string {
  return `${alias}::${normalizeRelativeDirPath(relativePath)}`;
}

export function parseResourceDirStateKey(key: string): { alias: string; relativePath: string } | null {
  const doubleIdx = key.indexOf("::");
  let alias = "";
  let rawPath = "";
  if (doubleIdx > 0) {
    alias = key.slice(0, doubleIdx).trim();
    rawPath = key.slice(doubleIdx + 2);
  } else {
    const singleIdx = key.indexOf(":");
    if (singleIdx <= 0) return null;
    alias = key.slice(0, singleIdx).trim();
    rawPath = key.slice(singleIdx + 1);
  }
  const relativePath = normalizeRelativeDirPath(rawPath);
  if (!alias || !relativePath) return null;
  return { alias, relativePath };
}

function sanitizeResourceDrawerTreeState(raw: unknown): ResourceDrawerTreeState {
  const clean = createEmptyResourceDrawerTreeState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return clean;
  const obj = raw as Record<string, unknown>;
  if (obj.expandedRoots && typeof obj.expandedRoots === "object" && !Array.isArray(obj.expandedRoots)) {
    for (const [alias, open] of Object.entries(obj.expandedRoots as Record<string, unknown>)) {
      const trimmed = alias.trim();
      if (trimmed && typeof open === "boolean") {
        clean.expandedRoots[trimmed] = open;
      }
    }
  }
  if (obj.expandedDirs && typeof obj.expandedDirs === "object" && !Array.isArray(obj.expandedDirs)) {
    for (const [key, open] of Object.entries(obj.expandedDirs as Record<string, unknown>)) {
      if (typeof open !== "boolean") continue;
      const parsed = parseResourceDirStateKey(key);
      if (parsed) {
        clean.expandedDirs[resourceDirStateKey(parsed.alias, parsed.relativePath)] = open;
      }
    }
  }
  return clean;
}

function resolveStorageKeyArg(scopeOrStorageKey: string): string {
  if (scopeOrStorageKey.startsWith(RESOURCE_DRAWER_TREE_STATE_PREFIX)) {
    const suffix = scopeOrStorageKey.slice(RESOURCE_DRAWER_TREE_STATE_PREFIX.length);
    return resourceDrawerTreeStorageKey(suffix);
  }
  return resourceDrawerTreeStorageKey(scopeOrStorageKey);
}

export function loadResourceDrawerTreeState(
  scopeKey: string,
  storage?: ResourceTreeStorageLike | null,
): ResourceDrawerTreeState {
  const store = storage === undefined ? getSafeLocalStorage() : storage;
  if (!store) return createEmptyResourceDrawerTreeState();
  try {
    const raw = store.getItem(resolveStorageKeyArg(scopeKey));
    if (!raw) return createEmptyResourceDrawerTreeState();
    return sanitizeResourceDrawerTreeState(JSON.parse(raw));
  } catch {
    return createEmptyResourceDrawerTreeState();
  }
}

export function saveResourceDrawerTreeState(
  scopeKey: string,
  state: ResourceDrawerTreeState,
  storage?: ResourceTreeStorageLike | null,
): void {
  const store = storage === undefined ? getSafeLocalStorage() : storage;
  if (!store) return;
  try {
    const clean = sanitizeResourceDrawerTreeState(state);
    store.setItem(resolveStorageKeyArg(scopeKey), JSON.stringify(clean));
  } catch (err) {
    console.debug("[resource-tree] persist drawer tree state failed:", err);
  }
}

export function pruneResourceDrawerTreeState(
  state: ResourceDrawerTreeState,
  validAliases: Iterable<string>,
): { state: ResourceDrawerTreeState; pruned: boolean } {
  const validSet = new Set(validAliases);
  const next = createEmptyResourceDrawerTreeState();
  let pruned = false;
  for (const [alias, open] of Object.entries(state.expandedRoots)) {
    if (typeof open !== "boolean") {
      pruned = true;
      continue;
    }
    if (validSet.has(alias)) {
      next.expandedRoots[alias] = open;
    } else {
      pruned = true;
    }
  }
  for (const [key, open] of Object.entries(state.expandedDirs)) {
    if (typeof open !== "boolean") {
      pruned = true;
      continue;
    }
    const parsed = parseResourceDirStateKey(key);
    if (parsed && validSet.has(parsed.alias)) {
      const normalizedKey = resourceDirStateKey(parsed.alias, parsed.relativePath);
      next.expandedDirs[normalizedKey] = open;
      if (normalizedKey !== key) pruned = true;
    } else {
      pruned = true;
    }
  }
  return { state: next, pruned };
}

export function hydrateResourceDrawerTreeState(
  scopeKey: string,
  validAliases: Iterable<string>,
  storage?: ResourceTreeStorageLike | null,
): { state: ResourceDrawerTreeState; pruned: boolean } {
  const loaded = loadResourceDrawerTreeState(scopeKey, storage);
  return pruneResourceDrawerTreeState(loaded, validAliases);
}

export function toggleResourceRootState(
  state: ResourceDrawerTreeState,
  alias: string,
): ResourceDrawerTreeState {
  const nextOpen = state.expandedRoots[alias] !== true;
  return {
    expandedRoots: { ...state.expandedRoots, [alias]: nextOpen },
    expandedDirs: { ...state.expandedDirs },
  };
}

export function setResourceRootExpanded(
  state: ResourceDrawerTreeState,
  alias: string,
  open: boolean,
): ResourceDrawerTreeState {
  return {
    expandedRoots: { ...state.expandedRoots, [alias]: open },
    expandedDirs: { ...state.expandedDirs },
  };
}

export function toggleResourceDirState(
  state: ResourceDrawerTreeState,
  alias: string,
  relativePath: string,
): ResourceDrawerTreeState {
  const key = resourceDirStateKey(alias, relativePath);
  const nextOpen = state.expandedDirs[key] !== true;
  return {
    expandedRoots: { ...state.expandedRoots },
    expandedDirs: { ...state.expandedDirs, [key]: nextOpen },
  };
}

export function collectOpenSubpathsForAlias(
  state: ResourceDrawerTreeState,
  alias: string,
  parentRelativePath?: string,
): string[] {
  const parentPrefix = parentRelativePath ? `${normalizeRelativeDirPath(parentRelativePath)}/` : "";
  const seen = new Set<string>();
  const result: string[] = [];
  for (const [key, open] of Object.entries(state.expandedDirs)) {
    if (open !== true) continue;
    const parsed = parseResourceDirStateKey(key);
    if (!parsed || parsed.alias !== alias) continue;
    if (parentPrefix && !parsed.relativePath.startsWith(parentPrefix)) continue;
    if (seen.has(parsed.relativePath)) continue;
    seen.add(parsed.relativePath);
    result.push(parsed.relativePath);
  }
  return result;
}

export function collectTreeTargetsToLoad(
  state: ResourceDrawerTreeState,
  validAliases: Iterable<string>,
): Array<{ alias: string; subPath: string }> {
  const validList = Array.from(new Set(validAliases));
  const validSet = new Set(validList);
  const targets: Array<{ alias: string; subPath: string }> = [];
  const seen = new Set<string>();
  const pushTarget = (alias: string, subPath: string): void => {
    const id = `${alias}::${subPath}`;
    if (seen.has(id)) return;
    seen.add(id);
    targets.push({ alias, subPath });
  };
  for (const alias of validList) {
    if (state.expandedRoots[alias] === true) {
      pushTarget(alias, "");
    }
  }
  for (const [key, open] of Object.entries(state.expandedDirs)) {
    if (open !== true) continue;
    const parsed = parseResourceDirStateKey(key);
    if (!parsed || !validSet.has(parsed.alias)) continue;
    if (state.expandedRoots[parsed.alias] !== true) continue;
    pushTarget(parsed.alias, parsed.relativePath);
  }
  return targets;
}

const MKDIR_ILLEGAL_CHARS_RE = /[:*?"<>|]/;

/** P1-7：工作区新建文件夹名称校验纯函数（空名、路径穿越 `..`、前导斜杠与系统非法字符）。 */
export function validateMkdirName(raw: string): { ok: true; normalized: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "文件夹名称不能为空" };
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.includes("..") ||
    MKDIR_ILLEGAL_CHARS_RE.test(trimmed)
  ) {
    return { ok: false, error: '文件夹名称不能包含 .. 或 : * ? " < > | 等非法字符' };
  }
  return { ok: true, normalized: trimmed };
}

export function aliasOfPath(path: string): string {
  const base = path.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() ?? "mount";
  return base.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "mount";
}

export function entryKey(alias: string, relativePath: string): string {
  return `${alias}:${relativePath}`;
}

export function cacheKey(alias: string, subPath: string, depth: number, mediaOnly: boolean): string {
  return `${alias}|${subPath}|${depth}|${mediaOnly ? "media" : "all"}`;
}

export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err && (err as { message?: unknown }).message !== undefined) {
    return String((err as { message?: unknown }).message);
  }
  return String(err);
}

export function isMethodMissing(err: unknown): boolean {
  const e = err as { code?: number; domainCode?: string; httpStatus?: number };
  return e?.code === -32601 || e?.domainCode === "METHOD_NOT_FOUND" || e?.httpStatus === 404;
}

export function matchesFilter(entry: MountTreeEntry, filter: ResourceTypeFilter): boolean {
  if (entry.kind === "dir" || filter === "all") return true;
  const resolvedKind = resolveEntryMediaKind(entry);
  if (filter === "script") return SCRIPT_EXT_RE.test(entry.name);
  if (filter === "text") return resolvedKind === "text" && !SCRIPT_EXT_RE.test(entry.name);
  return resolvedKind === filter;
}

export function sortEntries(entries: MountTreeEntry[], mode: ResourceSortMode): MountTreeEntry[] {
  return [...entries].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    if (mode === "mtime") {
      const diff = (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0);
      if (diff !== 0) return diff;
    } else if (mode === "size") {
      const diff = (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0);
      if (diff !== 0) return diff;
    }
    return a.name.localeCompare(b.name, "zh-CN", { numeric: true });
  });
}

export function parentFolderOf(relativePath: string): string {
  const norm = relativePath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return idx > 0 ? norm.slice(0, idx) : "";
}

const RESOURCE_DRAWER_COLLAPSED_KEY = "calcite.resourceDrawer.collapsed.v1";

export function readResourceDrawerCollapsed(fallback: boolean): boolean {
  try {
    if (typeof localStorage === "undefined") return fallback;
    const raw = localStorage.getItem(RESOURCE_DRAWER_COLLAPSED_KEY);
    if (raw === "0") return false;
    if (raw === "1") return true;
  } catch (err) {
    console.debug("[resource-tree] read collapsed state failed:", err);
  }
  return fallback;
}

export function writeResourceDrawerCollapsed(collapsed: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(RESOURCE_DRAWER_COLLAPSED_KEY, collapsed ? "1" : "0");
    }
  } catch (err) {
    console.debug("[resource-tree] persist collapsed state failed:", err);
  }
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

export type MountDisplayInput = Pick<MountEntry, "alias" | "label" | "path" | "kind"> & {
  name?: string;
  isFile?: boolean;
};

export interface MountDisplayMeta {
  /** Real folder basename (or explicit custom external mount name) shown as primary title. */
  displayName: string;
  /** Semantic nature badge ("项目目录" / "Project Root", "外部目录" / "External Mount", or "单文件" / "File"). */
  natureLabel: string;
  /** Full disk location path (empty when mount path is unavailable). */
  locationPath: string;
  /** Parsed directory/file basename from `mount.path`. */
  folderBaseName: string;
  /** Compact mount alias tag (`@workspace`, `@assets`, ...). */
  aliasTag: string;
  /** Whether this mount is the active project workspace root. */
  isWorkspace: boolean;
}

const GENERIC_MOUNT_LABELS = new Set([
  "项目目录",
  "主工作区",
  "当前工作区",
  "外部目录",
  "外部挂载",
  "workspace",
  "project dir",
  "project root",
  "external mount",
]);

/** Extract the final directory or file basename from Windows or POSIX disk paths. */
export function extractMountBaseName(rawPath: string | undefined): string {
  const trimmed = (rawPath ?? "").trim();
  if (!trimmed) return "";
  if (/^[\\/]+$/.test(trimmed)) return "/";
  const stripped = trimmed.replace(/[\\/]+$/, "");
  if (!stripped) return "/";
  const parts = stripped.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : stripped;
}

/** Resolve primary folder name, nature badge, and full disk location for a Resource Explorer mount card. */
export function resolveMountDisplayMeta(mount: MountDisplayInput, locale: LocaleId): MountDisplayMeta {
  const isWorkspace = mount.alias === "workspace";
  const isEn = locale === "en-US";
  const locationPath = (mount.path ?? "").trim();
  const folderBaseName = extractMountBaseName(locationPath);
  const rawLabel = (mount.name || mount.label || "").trim();
  const isGenericLabel = !rawLabel || GENERIC_MOUNT_LABELS.has(rawLabel.toLowerCase());

  const natureLabel = isWorkspace
    ? isEn
      ? "Project Root"
      : "项目目录"
    : mount.isFile
      ? isEn
        ? "File"
        : "单文件"
      : isEn
        ? "External Mount"
        : "外部目录";

  let displayName: string;
  if (isWorkspace) {
    displayName = folderBaseName || (!isGenericLabel ? rawLabel : isEn ? "Workspace" : "工作区");
  } else if (!isGenericLabel && rawLabel !== mount.alias) {
    displayName = rawLabel;
  } else {
    displayName = folderBaseName || rawLabel || mount.alias;
  }

  return {
    displayName,
    natureLabel,
    locationPath,
    folderBaseName,
    aliasTag: `@${mount.alias}`,
    isWorkspace,
  };
}
