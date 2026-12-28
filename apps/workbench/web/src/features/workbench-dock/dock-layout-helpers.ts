/**
 * Pure Dockview layout, panel-ID, preset, ResourceUri routing, and editable-target helpers
 * (zero React / CSS / DOM runtime deps so Node unit tests execute directly).
 */
import { buildResourceUri, parseResourceUri, workbenchKernel } from "../../shell/workbench-kernel.ts";

export type CalciteDockSurfaceKind =
  | "canvas" | "code" | "diff" | "image" | "media" | "excalidraw" | "terminal" | "browser" | "custom-app";

export type CalciteDockPreset = "canvas-only" | "canvas-code-split" | "tri-pane-studio" | "reset";
export type TopLevelSplitPresetId = "canvas-editor" | "editor-dkh" | "canvas-terminal";

export interface TopLevelSplitPresetDescriptor {
  readonly id: TopLevelSplitPresetId;
  readonly testId: string;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly primaryKind: "canvas" | "editor";
  readonly secondaryKind: "editor" | "data-knowledge" | "terminal";
  readonly direction: "right" | "below";
}

export const TOP_LEVEL_SPLIT_PRESETS: readonly TopLevelSplitPresetDescriptor[] = Object.freeze([
  { id: "canvas-editor", testId: "dock-preset-canvas-editor", labelZh: "画布 | 编辑器", labelEn: "Canvas | Editor", primaryKind: "canvas", secondaryKind: "editor", direction: "right" },
  { id: "editor-dkh", testId: "dock-preset-editor-dkh", labelZh: "编辑器 | 数据与知识", labelEn: "Editor | Data & Knowledge", primaryKind: "editor", secondaryKind: "data-knowledge", direction: "right" },
  { id: "canvas-terminal", testId: "dock-preset-canvas-terminal", labelZh: "画布 | 终端", labelEn: "Canvas | Terminal", primaryKind: "canvas", secondaryKind: "terminal", direction: "right" },
]);

export const CALCITE_TOP_DOCK_ACTION_EVENT = "calcite:top-dock-action";

export type TopLevelDockActionDetail =
  | { action: "swap" }
  | { action: "flip" }
  | { action: "cycle"; delta?: 1 | -1 }
  | { action: "preset"; presetId: TopLevelSplitPresetId };

export function dispatchTopLevelDockAction(detail: TopLevelDockActionDetail): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<TopLevelDockActionDetail>(CALCITE_TOP_DOCK_ACTION_EVENT, { detail }));
  }
}

/** Shared editable-target guard for global tabbar & dock keyboard shortcuts (Node-safe). */
export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: string; isContentEditable?: boolean; closest?: (sel: string) => unknown };
  if (el.isContentEditable) return true;
  const tag = (el.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (typeof el.closest === "function" && el.closest(".cm-editor, .cm-content, .xterm")) return true;
  return false;
}

export function normalizeWorkspaceRelPath(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/^\/+/, "");
}

export function workspacePathBasename(path: string): string {
  const norm = normalizeWorkspaceRelPath(path);
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export function preferredPrefabForWorkspacePath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".py")) return "builtin:script-py";
  if (/\.(js|mjs|cjs|ts|tsx)$/.test(lower)) return "builtin:script-js";
  return "builtin:source-text";
}

export function pickDockPartnerTabId(openTabIds: readonly string[], excludeTabId: string): string | null {
  return openTabIds.find((id) => id !== excludeTabId && id.startsWith("canvas:")) ?? openTabIds.find((id) => id !== excludeTabId) ?? null;
}

export const CONTEXT_MENU_SCROLL_GRACE_MS = 150;
const HORIZONTAL_STRIP_SCROLLER_SELECTOR =
  ".calcite-hstrip-scroller, .doc-strip-scroll, .editor-doc-strip-tabs, .editor-doc-strip-scroll-shell, .wb-tabbar-strip, .wb-tabbar-scroll-shell, .dv-tabs-container";
const HORIZONTAL_STRIP_CLASS_RE =
  /\b(calcite-hstrip-scroller|doc-strip-scroll|editor-doc-strip-tabs|editor-doc-strip-scroll-shell|wb-tabbar-strip|wb-tabbar-scroll-shell|dv-tabs-container)\b/;

/** Prevents horizontal strip scroll ticks or opening-grace ticks from auto-dismissing context menus. */
export function shouldIgnoreContextMenuScroll(args: {
  target: EventTarget | null; openedAt: number; now: number; graceMs?: number;
}): boolean {
  if (args.now - args.openedAt < (args.graceMs ?? CONTEXT_MENU_SCROLL_GRACE_MS)) return true;
  const target = args.target as { closest?: (sel: string) => unknown; className?: unknown } | null;
  if (!target || typeof target !== "object") return false;
  if (typeof target.closest === "function" && target.closest(HORIZONTAL_STRIP_SCROLLER_SELECTOR)) return true;
  return typeof target.className === "string" && HORIZONTAL_STRIP_CLASS_RE.test(target.className);
}

export interface CalciteDockPanelParams {
  surfaceKind: CalciteDockSurfaceKind;
  uri?: string; path?: string; mountAlias?: string; title?: string;
  targetLine?: number; targetNonce?: number; staged?: boolean;
  original?: string; modified?: string; isBinary?: boolean;
  additions?: number; deletions?: number; diffSource?: "git" | "worktree";
  orderId?: string; branchName?: string; mediaUrl?: string; mimeType?: string;
  sizeBytes?: number; appId?: string; uiUrl?: string; uiEntry?: string; nodeUid?: string;
}

export interface DockPresetDescriptor {
  id: CalciteDockPreset; labelZh: string; labelEn: string; descZh: string; descEn: string;
}

export const DOCK_PRESET_DESCRIPTORS: readonly DockPresetDescriptor[] = Object.freeze([
  { id: "canvas-only", labelZh: "纯画布", labelEn: "Canvas Only", descZh: "全屏聚焦 DAG 节点流画布", descEn: "Full-width DAG FlowCanvas focus" },
  { id: "canvas-code-split", labelZh: "画布 + 代码分屏", labelEn: "Canvas + Code Split", descZh: "左侧画布，右侧自由停靠代码与差异编辑器", descEn: "Left FlowCanvas with right dockable Code & Diff editor" },
  { id: "tri-pane-studio", labelZh: "三窗格工作室", labelEn: "Tri-Pane Studio", descZh: "左画布、右上代码编辑器、右下真终端", descEn: "Left FlowCanvas, top-right Code Editor, bottom-right Terminal" },
  { id: "reset", labelZh: "重置布局", labelEn: "Reset Layout", descZh: "清除当前项目保存的停靠布局并恢复默认", descEn: "Clear persisted docking layout for the current project" },
]);

export const CALCITE_DOCK_LAYOUT_STORAGE_PREFIX = "calcite.dockview.layout.v1:";
export const DOCK_CANVAS_PANEL_ID = "dock:canvas";
export const DOCK_TERMINAL_PANEL_ID = "dock:terminal";
export const DOCK_BROWSER_PANEL_ID = "dock:browser";

function normalizePanelKey(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+/, "").trim();
}

export function makeDockPanelId(surfaceKind: CalciteDockSurfaceKind, key?: string): string {
  if (surfaceKind === "canvas") return DOCK_CANVAS_PANEL_ID;
  if (surfaceKind === "terminal" && !key) return DOCK_TERMINAL_PANEL_ID;
  if (surfaceKind === "browser" && !key) return DOCK_BROWSER_PANEL_ID;
  return `dock:${surfaceKind}:${normalizePanelKey(key ?? "default") || "default"}`;
}

export function buildDockLayoutStorageKey(projectId?: string | null): string {
  return `${CALCITE_DOCK_LAYOUT_STORAGE_PREFIX}${(projectId ?? "default").trim() || "default"}`;
}

export function readPersistedDockLayout(projectId?: string | null): unknown | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(buildDockLayoutStorageKey(projectId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (err) {
    console.debug("[CalciteDock] Failed to read persisted layout:", err);
    return null;
  }
}

export function writePersistedDockLayout(projectId: string | null | undefined, serialized: unknown): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(buildDockLayoutStorageKey(projectId), JSON.stringify(serialized));
  } catch (err) {
    console.debug("[CalciteDock] Failed to persist layout:", err);
  }
}

export function clearPersistedDockLayout(projectId?: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(buildDockLayoutStorageKey(projectId));
  } catch (err) {
    console.debug("[CalciteDock] Failed to clear persisted layout:", err);
  }
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|svg|ico|avif)$/i;
const MEDIA_EXT_RE = /\.(mp4|webm|mov|mkv|mp3|wav|ogg|flac|m4a)$/i;
const EXCALIDRAW_EXT_RE = /\.excalidraw(\.md)?$/i;

export interface ResolvedDockResourceTarget {
  surfaceKind: CalciteDockSurfaceKind; uri: string; path: string; title: string;
  appId?: string; staged?: boolean; diffSource?: "git" | "worktree"; orderId?: string;
}

export interface OpenDiffPanelOptions {
  path: string; title?: string; staged?: boolean; diffSource?: "git" | "worktree";
  orderId?: string; branchName?: string; original?: string; modified?: string;
  isBinary?: boolean; additions?: number; deletions?: number;
}

export interface CalciteDockLayoutSummary {
  groupCount: number; panelCount: number; activePanelId: string | null; panelIds: string[];
}

export interface CalciteDockController {
  openResource(uri: string, opts?: { title?: string; line?: number; mountAlias?: string; mimeType?: string; position?: "right" | "below" | "within" }): string | null;
  openCodeFile(path: string, opts?: { line?: number; mountAlias?: string; title?: string; position?: "right" | "below" | "within" }): string;
  openDiff(opts: OpenDiffPanelOptions): string;
  openCustomApp(appId: string, title: string, uiUrl?: string, uiEntry?: string): string;
  openSurface(kind: CalciteDockSurfaceKind, title?: string, params?: Partial<CalciteDockPanelParams>, position?: "right" | "below" | "within"): string;
  applyPreset(preset: CalciteDockPreset): void;
  focusPanel(panelId: string): boolean;
  closePanel(panelId: string): void;
  getLayoutSummary(): CalciteDockLayoutSummary;
}

/** Resolves any Calcite `ResourceUri` (or plain workspace-relative path) into a Dockview surface target. */
export function inferDockSurfaceFromUri(rawUriOrPath: string, mimeType?: string): ResolvedDockResourceTarget {
  const trimmed = rawUriOrPath.trim();
  const parsed = parseResourceUri(trimmed);
  const uri = parsed ? parsed.raw : buildResourceUri({ scheme: "workspace", path: trimmed.replace(/\\/g, "/").replace(/^\/+/, "") });
  const effectiveParsed = parsed ?? parseResourceUri(uri);
  const relPath = effectiveParsed?.path ?? trimmed.replace(/\\/g, "/").replace(/^\/+/, "");
  const baseName = relPath.split("/").filter(Boolean).pop() || effectiveParsed?.authority || trimmed;

  if (effectiveParsed?.scheme === "git-diff") {
    return {
      surfaceKind: "diff", uri, path: relPath, title: `${baseName} (Diff)`,
      staged: effectiveParsed.query.staged === "1" || effectiveParsed.query.staged === "true", diffSource: "git",
    };
  }
  if (effectiveParsed?.scheme === "worktree") {
    return {
      surfaceKind: "diff", uri, path: relPath, title: `${baseName} (Worktree)`,
      staged: false, diffSource: "worktree", ...(effectiveParsed.query.orderId ? { orderId: effectiveParsed.query.orderId } : {}),
    };
  }
  if (effectiveParsed?.scheme === "terminal") return { surfaceKind: "terminal", uri, path: relPath, title: baseName || "Terminal" };
  if (effectiveParsed?.scheme === "browser") return { surfaceKind: "browser", uri, path: relPath, title: baseName || "Browser" };
  if (effectiveParsed?.scheme === "app") {
    const appId = effectiveParsed.authority || relPath.split("/")[0] || "custom-app";
    return { surfaceKind: "custom-app", uri, path: relPath, title: appId, appId };
  }
  if (effectiveParsed?.scheme === "graph") return { surfaceKind: "canvas", uri, path: relPath, title: baseName || "Canvas" };

  const handler = workbenchKernel.resolveHandler(uri, mimeType ? { mimeType } : undefined);
  if (handler) {
    if (handler.appId === "builtin:excalidraw-board" || handler.surfaceId.includes("excalidraw")) return { surfaceKind: "excalidraw", uri, path: relPath, title: baseName };
    if (handler.appId === "builtin:image-studio" || handler.surfaceId.includes("image")) return { surfaceKind: "image", uri, path: relPath, title: baseName };
    if (handler.appId === "builtin:media-player" || handler.surfaceId.includes("media")) return { surfaceKind: "media", uri, path: relPath, title: baseName };
    if (handler.appId === "builtin:diff-viewer" || handler.surfaceId.includes("diff")) return { surfaceKind: "diff", uri, path: relPath, title: `${baseName} (Diff)`, diffSource: "git" };
    if (handler.appId === "builtin:code-editor" || handler.surfaceId.includes("code")) return { surfaceKind: "code", uri, path: relPath, title: baseName };
    if (!handler.appId.startsWith("builtin:")) return { surfaceKind: "custom-app", uri, path: relPath, title: baseName, appId: handler.appId };
  }

  if (EXCALIDRAW_EXT_RE.test(relPath)) return { surfaceKind: "excalidraw", uri, path: relPath, title: baseName };
  if (IMAGE_EXT_RE.test(relPath) || mimeType?.startsWith("image/")) return { surfaceKind: "image", uri, path: relPath, title: baseName };
  if (MEDIA_EXT_RE.test(relPath) || mimeType?.startsWith("video/") || mimeType?.startsWith("audio/")) {
    return { surfaceKind: "media", uri, path: relPath, title: baseName };
  }
  return { surfaceKind: "code", uri, path: relPath, title: baseName };
}
