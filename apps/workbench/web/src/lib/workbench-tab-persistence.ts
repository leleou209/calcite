/**
 * Unified Project-Scoped Workbench Session & Document View-State Persistence Store (Track P1).
 *
 * Pure TypeScript (zero React / DOM dependencies so Node native `node:test` imports directly).
 */
import { createEmptyEditorDocStripState, type EditorDocStripState, type EditorDocumentEntry } from "../features/workbench-dock/editor-doc-strip-state.ts";
import type { EditorTabFlavor } from "../features/workbench-dock/editor-tab-helpers.ts";
import type { TopLevelDockPaneEntry, TopLevelDockState, TopLevelSplitDirection } from "../features/workbench-dock/top-level-dock-state.ts";
import type { DataKnowledgeSubtab } from "../shell/tab-page-registry.ts";
import { createEmptyTabState, migratePersistedTabState, type PersistedTabStateInput, type WorkbenchTabState } from "./workbench-tabs.ts";

export const WORKBENCH_SESSION_STORAGE_PREFIX = "calcite.workbench.session.v1::";
export const LEGACY_TABS_STORAGE_PREFIX = "calcite.workbench.tabs.v1::";
export const LEGACY_LEFT_SIDEBAR_OPEN_KEY = "calcite.leftSidebar.open";
export const DATA_KNOWLEDGE_SUBTAB_STORAGE_KEY = "calcite.dataKnowledge.activeSubtab.v1";
export const CALCITE_DKH_SUBTAB_EVENT = "calcite:dkh-subtab-change";
export const MAX_PERSISTED_DOC_VIEWS = 128;

export interface StorageLike { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem?(key: string): void }

export interface PersistedDocViewState {
  viewMode?: string; tocOpen?: boolean; zoom?: number; viewport?: "fluid" | "desktop" | "mobile";
  sheetIdx?: number; sortCol?: number | null; sortDir?: "asc" | "desc";
  expandedDepth?: number; scrollTop?: number; updatedAt?: number;
}

export type PersistedSidebarBookmark = "workspace" | "resources" | "search" | "scm";
export interface PersistedSidebarState { open: boolean; bookmark: PersistedSidebarBookmark }

export interface PersistedWorkbenchSession {
  version: 1;
  topbar: WorkbenchTabState;
  topLevelDock?: TopLevelDockState;
  editorDocs: EditorDocStripState;
  docViews: Record<string, PersistedDocViewState>;
  leftSidebar?: PersistedSidebarState;
  dataKnowledgeSubtab?: DataKnowledgeSubtab;
}

const VALID_FLAVORS = new Set<EditorTabFlavor>([
  "code", "markdown", "structured", "csv", "svg", "html", "office", "pdf", "image", "media", "excalidraw", "binary",
]);
const VALID_SPLIT_DIRS = new Set<TopLevelSplitDirection>(["right", "below", "left", "above"]);
const VALID_BOOKMARKS = new Set<PersistedSidebarBookmark>(["workspace", "resources", "search", "scm"]);
const VALID_VIEWPORTS = new Set<"fluid" | "desktop" | "mobile">(["fluid", "desktop", "mobile"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const normScope = (s: string): string => (s || "default").trim() || "default";

function getSafeStorage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit;
  try { return typeof localStorage !== "undefined" ? localStorage : null; } catch (err) { void err; return null; }
}

export function workbenchSessionStorageKey(scopeKey: string): string { return `${WORKBENCH_SESSION_STORAGE_PREFIX}${normScope(scopeKey)}`; }

export function normalizeDataKnowledgeSubtab(raw: unknown): DataKnowledgeSubtab | undefined {
  if (raw === "overview" || raw === "vault" || raw === "library" || raw === "tables") return raw;
  return raw === "knowledge" ? "library" : raw === "resources" ? "vault" : undefined;
}
export function readPersistedDataKnowledgeSubtab(storage?: StorageLike | null): DataKnowledgeSubtab | undefined {
  const store = getSafeStorage(storage);
  if (!store) return undefined;
  try { return normalizeDataKnowledgeSubtab(store.getItem(DATA_KNOWLEDGE_SUBTAB_STORAGE_KEY)); }
  catch (err) { console.debug("[workbench-persistence] read dkh subtab skipped:", err); return undefined; }
}
export function writePersistedDataKnowledgeSubtab(subtab: DataKnowledgeSubtab | string, storage?: StorageLike | null): DataKnowledgeSubtab | undefined {
  const normalized = normalizeDataKnowledgeSubtab(subtab);
  if (!normalized) return undefined;
  try { getSafeStorage(storage)?.setItem(DATA_KNOWLEDGE_SUBTAB_STORAGE_KEY, normalized); }
  catch (err) { console.debug("[workbench-persistence] write dkh subtab skipped:", err); }
  return normalized;
}

export function sanitizePersistedDocView(raw: unknown): PersistedDocViewState | null {
  if (!isRecord(raw)) return null;
  const out: PersistedDocViewState = {};
  if (typeof raw.viewMode === "string" && raw.viewMode.trim() && raw.viewMode.trim().length <= 32) out.viewMode = raw.viewMode.trim();
  if (typeof raw.tocOpen === "boolean") out.tocOpen = raw.tocOpen;
  if (typeof raw.zoom === "number" && Number.isFinite(raw.zoom)) out.zoom = Math.max(25, Math.min(400, Math.round(raw.zoom)));
  if (typeof raw.viewport === "string" && VALID_VIEWPORTS.has(raw.viewport as "fluid" | "desktop" | "mobile")) {
    out.viewport = raw.viewport as "fluid" | "desktop" | "mobile";
  }
  if (typeof raw.sheetIdx === "number" && Number.isFinite(raw.sheetIdx) && raw.sheetIdx >= 0) out.sheetIdx = Math.floor(raw.sheetIdx);
  if (raw.sortCol === null) out.sortCol = null;
  else if (typeof raw.sortCol === "number" && Number.isFinite(raw.sortCol) && raw.sortCol >= 0) out.sortCol = Math.floor(raw.sortCol);
  if (raw.sortDir === "asc" || raw.sortDir === "desc") out.sortDir = raw.sortDir;
  if (typeof raw.expandedDepth === "number" && Number.isFinite(raw.expandedDepth) && raw.expandedDepth >= 0) {
    out.expandedDepth = Math.min(16, Math.floor(raw.expandedDepth));
  }
  if (typeof raw.scrollTop === "number" && Number.isFinite(raw.scrollTop) && raw.scrollTop >= 0) out.scrollTop = Math.round(raw.scrollTop);
  if (typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) && raw.updatedAt >= 0) out.updatedAt = Math.floor(raw.updatedAt);
  return Object.keys(out).length > 0 ? out : null;
}

export function sanitizePersistedEditorDocs(raw: unknown): EditorDocStripState {
  if (!isRecord(raw) || !Array.isArray(raw.docs)) return createEmptyEditorDocStripState();
  const seen = new Set<string>();
  const docs: EditorDocumentEntry[] = [];
  for (const item of raw.docs) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue;
    const id = item.id.trim();
    if (seen.has(id) || (item.mode !== "file" && item.mode !== "diff" && item.mode !== "node")) continue;
    seen.add(id);
    docs.push({
      id,
      mode: item.mode,
      title: typeof item.title === "string" && item.title.trim() ? item.title.trim() : id,
      ...(typeof item.subtitle === "string" ? { subtitle: item.subtitle } : {}),
      ...(typeof item.mountAlias === "string" ? { mountAlias: item.mountAlias } : {}),
      ...(typeof item.relPath === "string" ? { relPath: item.relPath } : {}),
      ...(typeof item.fileName === "string" ? { fileName: item.fileName } : {}),
      ...(typeof item.flavor === "string" && VALID_FLAVORS.has(item.flavor as EditorTabFlavor) ? { flavor: item.flavor as EditorTabFlavor } : {}),
      ...(typeof item.path === "string" ? { path: item.path } : {}),
      ...(typeof item.staged === "boolean" ? { staged: item.staged } : {}),
      ...(typeof item.nodeUid === "string" ? { nodeUid: item.nodeUid } : {}),
      ...(typeof item.line === "number" && Number.isFinite(item.line) && item.line > 0 ? { line: Math.floor(item.line) } : {}),
      ...(typeof item.uri === "string" ? { uri: item.uri } : {}),
      ...(typeof item.mimeType === "string" ? { mimeType: item.mimeType } : {}),
      ...(typeof item.sizeBytes === "number" && Number.isFinite(item.sizeBytes) && item.sizeBytes >= 0 ? { sizeBytes: item.sizeBytes } : {}),
      ...(item.readonly === true ? { readonly: true } : {}),
    });
  }
  if (docs.length === 0) return createEmptyEditorDocStripState();
  const activeDocId = typeof raw.activeDocId === "string" && seen.has(raw.activeDocId) ? raw.activeDocId : docs[0]!.id;
  const splitDocId = docs.length >= 2 && typeof raw.splitDocId === "string" && seen.has(raw.splitDocId) && raw.splitDocId !== activeDocId
    ? raw.splitDocId
    : null;
  return { docs, activeDocId, splitDocId };
}

export function sanitizePersistedTopLevelDock(raw: unknown, validTabIds: readonly string[]): TopLevelDockState | undefined {
  if (!isRecord(raw) || raw.active !== true || !Array.isArray(raw.panes)) return undefined;
  const validSet = new Set(validTabIds);
  const seen = new Set<string>();
  const panes: TopLevelDockPaneEntry[] = [];
  for (const item of raw.panes) {
    if (!isRecord(item) || typeof item.tabId !== "string") continue;
    const tabId = item.tabId.trim();
    if (!tabId || !validSet.has(tabId) || seen.has(tabId)) continue;
    seen.add(tabId);
    const direction = typeof item.direction === "string" && VALID_SPLIT_DIRS.has(item.direction as TopLevelSplitDirection)
      ? (item.direction as TopLevelSplitDirection) : undefined;
    const anchorTabId = typeof item.anchorTabId === "string" && validSet.has(item.anchorTabId) && item.anchorTabId !== tabId
      ? item.anchorTabId : undefined;
    panes.push({ tabId, ...(direction ? { direction } : {}), ...(anchorTabId ? { anchorTabId } : {}) });
  }
  if (panes.length < 2) return undefined;
  const focusedTabId = typeof raw.focusedTabId === "string" && seen.has(raw.focusedTabId) ? raw.focusedTabId : panes[0]!.tabId;
  return { active: true, panes, focusedTabId };
}

function capDocViewsLru(views: Record<string, PersistedDocViewState>): Record<string, PersistedDocViewState> {
  const entries = Object.entries(views);
  if (entries.length <= MAX_PERSISTED_DOC_VIEWS) return views;
  entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0));
  return Object.fromEntries(entries.slice(0, MAX_PERSISTED_DOC_VIEWS));
}

function sanitizeDocViewsMap(raw: unknown): Record<string, PersistedDocViewState> {
  if (!isRecord(raw)) return {};
  const next: Record<string, PersistedDocViewState> = {};
  for (const [docId, val] of Object.entries(raw)) {
    const cleanId = docId.trim();
    const sanitized = cleanId ? sanitizePersistedDocView(val) : null;
    if (sanitized) next[cleanId] = sanitized;
  }
  return capDocViewsLru(next);
}

export function patchPersistedDocView(
  docViews: Record<string, PersistedDocViewState>,
  docId: string,
  patch: Partial<PersistedDocViewState>,
  now = Date.now(),
): Record<string, PersistedDocViewState> {
  const cleanId = docId.trim();
  const cleanPatch = cleanId ? sanitizePersistedDocView(patch) : null;
  if (!cleanId || !cleanPatch) return docViews;
  const merged: PersistedDocViewState = { ...(docViews[cleanId] ?? {}), ...cleanPatch, updatedAt: Math.max(0, Math.floor(now)) };
  if (cleanPatch.sortCol === null) delete merged.sortDir;
  return capDocViewsLru({ ...docViews, [cleanId]: merged });
}

export function migrateDocViewOnRename(
  docViews: Record<string, PersistedDocViewState>,
  oldDocId: string,
  newDocId: string,
): Record<string, PersistedDocViewState> {
  const from = oldDocId.trim();
  const to = newDocId.trim();
  if (!from || !to || from === to || !docViews[from]) return docViews;
  const next = { ...docViews, [to]: { ...docViews[from]!, ...(docViews[to] ?? {}) } };
  delete next[from];
  return next;
}

function sanitizeSidebar(raw: unknown): PersistedSidebarState | undefined {
  if (!isRecord(raw) || typeof raw.open !== "boolean") return undefined;
  const bookmark: PersistedSidebarBookmark =
    typeof raw.bookmark === "string" && VALID_BOOKMARKS.has(raw.bookmark as PersistedSidebarBookmark)
      ? (raw.bookmark as PersistedSidebarBookmark) : "workspace";
  return { open: raw.open, bookmark };
}

function readLegacySession(scopeKey: string, store: StorageLike): PersistedWorkbenchSession {
  let topbar = createEmptyTabState();
  try {
    const rawTabs = store.getItem(`${LEGACY_TABS_STORAGE_PREFIX}${normScope(scopeKey)}`);
    if (rawTabs) topbar = migratePersistedTabState(JSON.parse(rawTabs) as PersistedTabStateInput);
  } catch (err) { void err; }
  let leftSidebar: PersistedSidebarState | undefined;
  try {
    const rawOpen = store.getItem(LEGACY_LEFT_SIDEBAR_OPEN_KEY);
    if (rawOpen === "1" || rawOpen === "true") leftSidebar = { open: true, bookmark: "workspace" };
    else if (rawOpen === "0" || rawOpen === "false") leftSidebar = { open: false, bookmark: "workspace" };
  } catch (err) { void err; }
  return { version: 1, topbar, editorDocs: createEmptyEditorDocStripState(), docViews: {}, ...(leftSidebar ? { leftSidebar } : {}) };
}

export function readPersistedWorkbenchSession(scopeKey: string, storage?: StorageLike | null): PersistedWorkbenchSession {
  const store = getSafeStorage(storage);
  if (!store) return { version: 1, topbar: createEmptyTabState(), editorDocs: createEmptyEditorDocStripState(), docViews: {} };
  try {
    const raw = store.getItem(workbenchSessionStorageKey(scopeKey));
    const parsed = raw ? JSON.parse(raw) : null;
    if (!isRecord(parsed)) return readLegacySession(scopeKey, store);
    const topbar = migratePersistedTabState(parsed.topbar as PersistedTabStateInput | undefined);
    const topLevelDock = sanitizePersistedTopLevelDock(parsed.topLevelDock, topbar.tabs.map((t) => t.id));
    const leftSidebar = sanitizeSidebar(parsed.leftSidebar);
    const dataKnowledgeSubtab = normalizeDataKnowledgeSubtab(parsed.dataKnowledgeSubtab);
    return {
      version: 1,
      topbar,
      ...(topLevelDock ? { topLevelDock } : {}),
      editorDocs: sanitizePersistedEditorDocs(parsed.editorDocs),
      docViews: sanitizeDocViewsMap(parsed.docViews),
      ...(leftSidebar ? { leftSidebar } : {}),
      ...(dataKnowledgeSubtab ? { dataKnowledgeSubtab } : {}),
    };
  } catch (err) {
    void err;
    return readLegacySession(scopeKey, store);
  }
}

export function writePersistedWorkbenchSession(
  scopeKey: string,
  session: PersistedWorkbenchSession,
  storage?: StorageLike | null,
): void {
  const store = getSafeStorage(storage);
  if (!store) return;
  const scope = normScope(scopeKey);
  const topbar: WorkbenchTabState = {
    tabs: session.topbar.tabs.map(({ id, kind, title, graphId, params }) => ({
      id, kind, title, ...(graphId ? { graphId } : {}), ...(params && Object.keys(params).length > 0 ? { params } : {}),
    })),
    activeTabId: session.topbar.activeTabId,
    ...(session.topbar.tabs.length === 0 && session.topbar.explicitEmpty ? { explicitEmpty: true } : {}),
  };
  const topLevelDock = sanitizePersistedTopLevelDock(session.topLevelDock, topbar.tabs.map((t) => t.id));
  const leftSidebar = sanitizeSidebar(session.leftSidebar);
  const dataKnowledgeSubtab = normalizeDataKnowledgeSubtab(session.dataKnowledgeSubtab);
  const payload: PersistedWorkbenchSession = {
    version: 1,
    topbar,
    ...(topLevelDock ? { topLevelDock } : {}),
    editorDocs: sanitizePersistedEditorDocs(session.editorDocs),
    docViews: sanitizeDocViewsMap(session.docViews),
    ...(leftSidebar ? { leftSidebar } : {}),
    ...(dataKnowledgeSubtab ? { dataKnowledgeSubtab } : {}),
  };
  try {
    store.setItem(workbenchSessionStorageKey(scope), JSON.stringify(payload));
    store.setItem(`${LEGACY_TABS_STORAGE_PREFIX}${scope}`, JSON.stringify(topbar));
    if (leftSidebar) store.setItem(LEGACY_LEFT_SIDEBAR_OPEN_KEY, leftSidebar.open ? "1" : "0");
  } catch (err) { void err; }
}
