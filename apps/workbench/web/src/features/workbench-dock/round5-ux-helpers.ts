/**
 * Round 5 pure cross-pillar UX & seam helpers (zero React / DOM runtime imports so `node:test`
 * imports directly):
 * - Rich-surface hydration equivalence & conflict save-guard checks (Bugs #1 & #2);
 * - `#node` Quick Open parser & active Canvas node candidate builder;
 * - Editor <-> Canvas node file-reference extractor (`overrides.filePath` / `script.file` / `path` / `mountPath` / `references` / `sink.outputPath`);
 * - Context-aware live window title formatter (`● <file> — <project> — 方解石`);
 * - Zero-RPC Save All dirty text buffers orchestrator (skips conflicted files safely).
 */
import type { WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import type { Topology } from "../../types.ts";
import {
  editorBufferStore,
  makeEditorBufferKey,
  normalizeEditorRelPath,
  type EditorDiskConflict,
} from "./editor-buffer-store.ts";
import type { EditorDocumentEntry } from "./editor-doc-strip-state.ts";

/** Normalizes CRLF/CR line endings and strips trailing newlines for hydration/no-op comparisons. */
export function normalizeTextForHydrationCompare(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
}

/** Returns true when two document strings differ only in line endings or trailing EOF newlines. */
export function isEquivalentHydrationText(a: string, b: string): boolean {
  return a === b || normalizeTextForHydrationCompare(a) === normalizeTextForHydrationCompare(b);
}

/** Resolves whether a rich document surface save must be blocked due to an unresolved disk conflict. */
export function resolveActiveRichDiskConflict(
  docKey: string,
  stateConflict: EditorDiskConflict | null,
  trackBuffer = true,
): EditorDiskConflict | null {
  if (stateConflict) return stateConflict;
  if (!trackBuffer) return null;
  return editorBufferStore.get(docKey)?.diskConflict ?? null;
}

/** Pure decision helper for `pushRichContent` so clean hydration diffs never phantom-dirty a tab. */
export function evaluateRichContentPush(params: {
  next: string;
  currentLive: string;
  savedBaseline: string;
  currentlyDirty: boolean;
}): { skip: boolean; effectiveNext: string; nextDirty: boolean } {
  const { next, currentLive, savedBaseline, currentlyDirty } = params;
  if (
    !currentlyDirty &&
    (isEquivalentHydrationText(next, currentLive) || isEquivalentHydrationText(next, savedBaseline))
  ) {
    return { skip: true, effectiveNext: currentLive, nextDirty: false };
  }
  const nextDirty = !isEquivalentHydrationText(next, savedBaseline);
  return {
    skip: false,
    effectiveNext: nextDirty ? next : savedBaseline,
    nextDirty,
  };
}

export interface ParsedQuickOpenNodeQuery {
  mode: "nodes";
  query: string;
}

/** Parses `#node` prefix queries for UnifiedQuickOpenModal without altering existing `:line`/`@symbol`/`>cmd` modes. */
export function parseQuickOpenNodeQuery(rawInput: string): ParsedQuickOpenNodeQuery | null {
  const trimmedStart = rawInput.trimStart();
  if (!trimmedStart.startsWith("#")) return null;
  return { mode: "nodes", query: trimmedStart.slice(1).trim() };
}

export interface QuickOpenCanvasNodeItem {
  uid: string;
  label: string;
  kind: string;
  primitive: string;
  hasBreakpoint: boolean;
  searchText: string;
}

/** Extracts active Canvas nodes from the loaded topology for zero-RPC `Ctrl+P` `#node` jump. */
export function buildQuickOpenCanvasNodeItems(
  topology: Topology | null | undefined,
  breakpoints?: ReadonlySet<string>,
): QuickOpenCanvasNodeItem[] {
  if (!topology) return [];
  const items: QuickOpenCanvasNodeItem[] = [];
  for (const node of Object.values(topology.nodes ?? {})) {
    if (node.lifecycle !== "active") continue;
    const label = String(node.overrides.label || node.uid).trim() || node.uid;
    const kind = String(node.overrides.nodeClass || node.primitive || "node");
    const persona = typeof node.overrides.persona === "string" ? node.overrides.persona.slice(0, 120) : "";
    items.push({
      uid: node.uid,
      label,
      kind,
      primitive: node.primitive,
      hasBreakpoint: Boolean(breakpoints?.has(node.uid)),
      searchText: `${label} ${node.uid} ${kind} ${node.primitive} ${node.prefabId ?? ""} ${persona}`,
    });
  }
  items.sort((a, b) => a.label.localeCompare(b.label) || a.uid.localeCompare(b.uid));
  return items;
}

export interface CanvasNodeFileRef {
  uid: string;
  label: string;
  kind: string;
}

function asStringRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === "object" && val !== null && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function normalizeCandidateFileRef(raw: string, expectedAlias: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed) || trimmed.startsWith("data:")) return null;
  const mountMatch = /^mount:\/\/([^/]+)\/(.+)$/i.exec(trimmed);
  if (mountMatch) {
    const alias = (mountMatch[1] || "workspace").trim();
    if (expectedAlias && alias !== expectedAlias) return null;
    return normalizeEditorRelPath(mountMatch[2] || "");
  }
  const wsMatch = /^workspace:\/\/[^/]*\/?(.+)$/i.exec(trimmed);
  if (wsMatch) {
    if (expectedAlias && expectedAlias !== "workspace") return null;
    return normalizeEditorRelPath(wsMatch[1] || "");
  }
  return normalizeEditorRelPath(trimmed);
}

function collectNodeCandidatePaths(overrides: Record<string, unknown>): string[] {
  const out: string[] = [];
  const pushStr = (v: unknown) => {
    if (typeof v === "string" && v.trim()) out.push(v);
  };
  pushStr(overrides.filePath);
  pushStr(overrides.path);
  pushStr(overrides.mountPath);
  const script = asStringRecord(overrides.script);
  if (script) {
    pushStr(script.file);
    pushStr(script.filePath);
    pushStr(script.path);
    const sysParams = asStringRecord(script.systemParams);
    if (sysParams) {
      pushStr(sysParams.filePath);
      pushStr(sysParams.path);
      pushStr(sysParams.outputPath);
    }
  }
  if (Array.isArray(overrides.references)) {
    for (const ref of overrides.references) pushStr(ref);
  }
  const source = asStringRecord(overrides.source);
  if (source) {
    pushStr(source.filePath);
    pushStr(source.path);
    if (Array.isArray(source.attachments)) {
      for (const att of source.attachments) {
        const rec = asStringRecord(att);
        if (rec) pushStr(rec.uri);
      }
    }
  }
  const sink = asStringRecord(overrides.sink);
  if (sink) pushStr(sink.outputPath);
  const collection = asStringRecord(overrides.collection);
  if (collection) {
    pushStr(collection.outputPath);
    if (Array.isArray(collection.items)) {
      for (const item of collection.items) {
        const rec = asStringRecord(item);
        if (rec) pushStr(rec.uri);
      }
    }
  }
  const knowledge = asStringRecord(overrides.knowledge);
  if (knowledge) pushStr(knowledge.storagePath);
  const trigger = asStringRecord(overrides.trigger);
  const fileWatch = trigger ? asStringRecord(trigger.fileWatch) : null;
  if (fileWatch) pushStr(fileWatch.subpath);
  return out;
}

/** Finds all active Canvas nodes in `topology` referencing `filePath`. */
export function findCanvasNodesReferencingFile(
  topology: Topology | null | undefined,
  filePath: string | undefined,
  mountAlias = "workspace",
): CanvasNodeFileRef[] {
  if (!topology || !filePath?.trim()) return [];
  const normTarget = normalizeEditorRelPath(filePath);
  if (!normTarget) return [];
  const normTargetLower = normTarget.toLowerCase();
  const alias = mountAlias.trim() || "workspace";
  const refs: CanvasNodeFileRef[] = [];

  for (const node of Object.values(topology.nodes ?? {})) {
    if (node.lifecycle !== "active") continue;
    const overridesRec = asStringRecord(node.overrides);
    if (!overridesRec) continue;
    const candidates = collectNodeCandidatePaths(overridesRec);
    const matched = candidates.some((raw) => {
      const norm = normalizeCandidateFileRef(raw, alias);
      return Boolean(norm && (norm === normTarget || norm.toLowerCase() === normTargetLower));
    });
    if (!matched) continue;
    refs.push({
      uid: node.uid,
      label: String(node.overrides.label || node.uid).trim() || node.uid,
      kind: String(node.overrides.nodeClass || node.primitive || "node"),
    });
  }
  refs.sort((a, b) => a.label.localeCompare(b.label) || a.uid.localeCompare(b.uid));
  return refs;
}

export interface WorkbenchWindowTitleInput {
  locale: LocaleId;
  projectName?: string | null;
  activeTabKind: string | null;
  activeEditorDoc?: { title: string; dirty?: boolean } | null;
  activeGraphTitle?: string | null;
  canvasHasDraftChanges?: boolean;
  anyEditorDirty?: boolean;
}

const DIRTY_TITLE_MARKER = "\u25CF";

/** Builds a dynamic context-aware browser/Electron window title with a dirty marker prefix. */
export function formatWorkbenchWindowTitle(input: WorkbenchWindowTitleInput): string {
  const brand = input.locale === "en-US" ? "Calcite" : "方解石";
  const project = input.projectName?.trim() || "";
  const docTitle = input.activeEditorDoc?.title?.trim() || "";
  const graphTitle = input.activeGraphTitle?.trim() || "";

  let context = "";
  let isDirty = false;
  if (input.activeTabKind === "editor" && docTitle) {
    context = docTitle;
    isDirty = Boolean(input.activeEditorDoc?.dirty || input.anyEditorDirty);
  } else if ((input.activeTabKind === "canvas" || input.activeTabKind === "versions") && graphTitle) {
    context = graphTitle;
    isDirty = Boolean(input.canvasHasDraftChanges);
  } else if (docTitle && input.anyEditorDirty) {
    context = docTitle;
    isDirty = true;
  } else if (graphTitle) {
    context = graphTitle;
    isDirty = Boolean(input.canvasHasDraftChanges);
  }

  const parts: string[] = [];
  if (context) parts.push(context);
  if (project && project !== context) parts.push(project);
  if (parts.length === 0) {
    return input.locale === "en-US" ? "Calcite" : "方解石 · Calcite";
  }
  parts.push(brand);
  return `${isDirty ? `${DIRTY_TITLE_MARKER} ` : ""}${parts.join(" — ")}`;
}

export interface SaveAllDirtyDocsResult {
  savedPaths: string[];
  skippedConflictPaths: string[];
  skippedNonBufferDocs: string[];
  failed: Array<{ path: string; error: string }>;
}

/**
 * Zero-RPC Save All: iterates dirty, conflict-free text buffers in `editorBufferStore`
 * and persists each via existing `client.writeWorkspaceTextFile`.
 */
export async function saveAllDirtyEditorDocs(params: {
  docs: readonly EditorDocumentEntry[];
  client: Pick<WorkspaceIdeClient, "writeWorkspaceTextFile">;
  onDocSaved?: (relPath: string) => void;
  onDocDirtyChange?: (docId: string, dirty: boolean) => void;
}): Promise<SaveAllDirtyDocsResult> {
  const result: SaveAllDirtyDocsResult = {
    savedPaths: [],
    skippedConflictPaths: [],
    skippedNonBufferDocs: [],
    failed: [],
  };
  const seenKeys = new Set<string>();

  for (const doc of params.docs) {
    if (doc.mode !== "file" || !doc.relPath || doc.readonly) continue;
    const alias = doc.mountAlias || "workspace";
    const key = makeEditorBufferKey(alias, doc.relPath);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const entry = editorBufferStore.get(key);
    if (!entry) {
      if (doc.dirty) result.skippedNonBufferDocs.push(doc.relPath);
      continue;
    }
    if (entry.truncated || entry.content === entry.savedContent) continue;
    if (entry.diskConflict) {
      result.skippedConflictPaths.push(doc.relPath);
      continue;
    }
    try {
      await params.client.writeWorkspaceTextFile(doc.relPath, entry.content, { alias });
      editorBufferStore.markSaved(key, entry.content);
      params.onDocDirtyChange?.(doc.id, false);
      params.onDocSaved?.(doc.relPath);
      result.savedPaths.push(doc.relPath);
    } catch (err) {
      result.failed.push({
        path: doc.relPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return result;
}

export function formatSaveAllSummary(
  result: SaveAllDirtyDocsResult,
  locale: LocaleId,
): { message: string; tone: "info" | "success" | "warn" | "error" } {
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);
  const s = result.savedPaths.length;
  const c = result.skippedConflictPaths.length;
  const f = result.failed.length;
  if (f > 0) {
    return {
      message: L(
        `已保存 ${s} 份，${f} 份失败${c > 0 ? `，${c} 份存在磁盘冲突已跳过` : ""}`,
        `Saved ${s} file(s); ${f} failed${c > 0 ? `, ${c} skipped due to disk conflict` : ""}`,
      ),
      tone: "error",
    };
  }
  if (c > 0) {
    return {
      message: s > 0
        ? L(`已保存 ${s} 份，${c} 份存在磁盘冲突已跳过`, `Saved ${s} file(s); ${c} skipped due to disk conflict`)
        : L(`${c} 份文件存在磁盘冲突，请先解决冲突后再保存`, `${c} file(s) have disk conflicts; resolve before saving`),
      tone: "warn",
    };
  }
  if (s > 0) {
    return {
      message: L(`已保存全部 ${s} 份未保存文件`, `Saved all ${s} modified file(s)`),
      tone: "success",
    };
  }
  return {
    message: L("当前没有可批量保存的未保存文本文件", "No dirty text files to save"),
    tone: "info",
  };
}

export interface RectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

/**
 * Computes how many pixels from the right edge of `canvasRect` are actually occluded by open
 * `.right-drawer` elements. Drawers outside the Canvas pane (e.g. far-right global AI Drawer
 * while Canvas sits in a left split pane) yield `0` so overlays are never falsely shifted/crushed.
 */
export function computeOverlappingRightDrawerWidth(
  canvasRect: RectLike | null | undefined,
  drawerRects: readonly RectLike[],
): number {
  if (!canvasRect || canvasRect.width <= 0 || canvasRect.height <= 0) return 0;
  let maxOcclusion = 0;
  for (const dr of drawerRects) {
    if (dr.width <= 0 || dr.height <= 0) continue;
    const overlapX = Math.min(canvasRect.right, dr.right) - Math.max(canvasRect.left, dr.left);
    const overlapY = Math.min(canvasRect.bottom, dr.bottom) - Math.max(canvasRect.top, dr.top);
    if (overlapX <= 1 || overlapY <= 1) continue;
    const occlusion = Math.min(
      Math.round(canvasRect.width),
      Math.max(0, Math.round(canvasRect.right - Math.max(canvasRect.left, dr.left))),
    );
    if (occlusion > maxOcclusion) maxOcclusion = occlusion;
  }
  return maxOcclusion;
}



