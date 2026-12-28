/**
 * Pure state machine & file-type micro-badge resolver for the Editor's internal Document Strip
 * (zero React / DOM dependencies so Node native `node:test` imports directly).
 */
import {
  detectEditorSurfaceFlavor,
  extractEditorFileName,
  makeDiffEditorTabId,
  makeFileEditorTabId,
  makeNodeEditorTabId,
  normalizeEditorRelPath,
  type EditorTabFlavor,
} from "./editor-tab-helpers.ts";

export type EditorDocBadgeTone =
  | "ts" | "js" | "py" | "doc" | "data" | "style" | "diff" | "media" | "draw" | "node" | "plain";

export interface EditorDocBadgeSpec { label: string; tone: EditorDocBadgeTone }

export interface EditorDocumentEntry {
  id: string; mode: "file" | "diff" | "node"; title: string; subtitle?: string;
  mountAlias?: string; relPath?: string; fileName?: string; flavor?: EditorTabFlavor;
  path?: string; staged?: boolean; nodeUid?: string; line?: number; lineNonce?: number;
  uri?: string; mimeType?: string; sizeBytes?: number; readonly?: boolean; dirty?: boolean; pinned?: boolean;
}

export interface EditorDocStripState {
  docs: readonly EditorDocumentEntry[]; activeDocId: string | null; splitDocId: string | null;
}

const EXCALIDRAW_RE = /\.excalidraw(\.md)?$/i;
const SVG_RE = /\.svg$/i;
const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp|avif|ico)$/i;
const AUDIO_RE = /\.(mp3|wav|ogg|m4a|flac)$/i;
const VIDEO_RE = /\.(mp4|webm|mov|mkv)$/i;
const BINARY_RE = /\.(zip|calcite-pkg|wasm|bin|exe|dll|so|dylib|sqlite|sqlite3|db|tar|gz|tgz|bz2|xz|7z|rar|ttf|otf|woff|woff2|class|pyc|jar)$/i;
const ILLEGAL_PATH_CHARS_RE = /[<>:"|?*\x00-\x1f]/;

const EXT_BADGE_RULES: ReadonlyArray<[RegExp, EditorDocBadgeSpec]> = [
  [/\.tsx$/i, { label: "TSX", tone: "ts" }], [/\.(ts|mts|cts)$/i, { label: "TS", tone: "ts" }],
  [/\.jsx$/i, { label: "JSX", tone: "js" }], [/\.(js|mjs|cjs)$/i, { label: "JS", tone: "js" }],
  [/\.py$/i, { label: "PY", tone: "py" }], [/\.(md|mdx|markdown)$/i, { label: "MD", tone: "doc" }],
  [/\.pdf$/i, { label: "PDF", tone: "diff" }], [/\.docx$/i, { label: "DOCX", tone: "ts" }],
  [/\.(docm|dotm)$/i, { label: "DOCM", tone: "ts" }], [/\.dotx$/i, { label: "DOTX", tone: "ts" }],
  [/\.(doc|wps)$/i, { label: "DOC", tone: "ts" }], [/\.odt$/i, { label: "ODT", tone: "doc" }],
  [/\.rtf$/i, { label: "RTF", tone: "doc" }], [/\.epub$/i, { label: "EPUB", tone: "draw" }],
  [/\.mobi$/i, { label: "MOBI", tone: "draw" }], [/\.azw3?$/i, { label: "AZW3", tone: "draw" }],
  [/\.fb2$/i, { label: "FB2", tone: "draw" }], [/\.xlsx$/i, { label: "XLSX", tone: "py" }],
  [/\.pptx$/i, { label: "PPTX", tone: "diff" }], [/\.csv$/i, { label: "CSV", tone: "py" }],
  [/\.tsv$/i, { label: "TSV", tone: "py" }], [/\.(json|jsonc|json5)$/i, { label: "JSON", tone: "data" }],
  [/\.ya?ml$/i, { label: "YAML", tone: "data" }], [/\.toml$/i, { label: "TOML", tone: "data" }],
  [/\.(css|scss|less)$/i, { label: "CSS", tone: "style" }], [/\.(html?|xml)$/i, { label: "HTML", tone: "style" }],
];

export function createEmptyEditorDocStripState(): EditorDocStripState {
  return { docs: [], activeDocId: null, splitDocId: null };
}

export function createFileEditorDocEntry(input: {
  mountAlias?: string; relPath: string; fileName?: string; flavor?: EditorTabFlavor;
  line?: number; lineNonce?: number; uri?: string; mimeType?: string; sizeBytes?: number; readonly?: boolean;
}): EditorDocumentEntry {
  const mountAlias = (input.mountAlias || "workspace").trim() || "workspace";
  const relPath = normalizeEditorRelPath(input.relPath);
  const fileName = input.fileName?.trim() || extractEditorFileName(relPath) || relPath;
  const flavor = input.flavor ?? detectEditorSurfaceFlavor(fileName);
  return {
    id: makeFileEditorTabId(mountAlias, relPath),
    mode: "file",
    title: fileName,
    subtitle: mountAlias === "workspace" ? relPath : `@${mountAlias}/${relPath}`,
    mountAlias, relPath, fileName, flavor,
    ...(input.line !== undefined ? { line: input.line } : {}),
    ...(input.lineNonce !== undefined ? { lineNonce: input.lineNonce } : {}),
    ...(input.uri ? { uri: input.uri } : {}),
    ...(input.mimeType ? { mimeType: input.mimeType } : {}),
    ...(input.sizeBytes !== undefined ? { sizeBytes: input.sizeBytes } : {}),
    ...(input.readonly ? { readonly: true } : {}),
  };
}

export function createDiffEditorDocEntry(input: { path: string; staged?: boolean; title?: string }): EditorDocumentEntry {
  const normPath = normalizeEditorRelPath(input.path);
  const staged = Boolean(input.staged);
  const baseName = extractEditorFileName(normPath) || normPath;
  return {
    id: makeDiffEditorTabId(normPath, staged),
    mode: "diff",
    title: input.title?.trim() || `${baseName} · Diff`,
    subtitle: staged ? `${normPath} (staged)` : normPath,
    path: normPath,
    staged,
  };
}

export function createNodeEditorDocEntry(input: { nodeUid: string; title?: string }): EditorDocumentEntry {
  const nodeUid = input.nodeUid.trim();
  return { id: makeNodeEditorTabId(nodeUid), mode: "node", title: input.title?.trim() || nodeUid, subtitle: nodeUid, nodeUid };
}

export function resolveEditorDocBadge(
  entry: Pick<EditorDocumentEntry, "mode" | "fileName" | "relPath" | "path" | "flavor">,
): EditorDocBadgeSpec {
  if (entry.mode === "diff") return { label: "DIFF", tone: "diff" };
  if (entry.mode === "node") return { label: "NODE", tone: "node" };
  const target = normalizeEditorRelPath(entry.fileName || entry.relPath || entry.path || "").toLowerCase();
  if (entry.flavor === "excalidraw" || EXCALIDRAW_RE.test(target)) return { label: "DRAW", tone: "draw" };
  if (entry.flavor === "svg" || SVG_RE.test(target)) return { label: "SVG", tone: "style" };
  if (entry.flavor === "image" || IMAGE_RE.test(target)) return { label: "IMG", tone: "media" };
  if (AUDIO_RE.test(target)) return { label: "AUD", tone: "media" };
  if (entry.flavor === "media" || VIDEO_RE.test(target)) return { label: "VID", tone: "media" };
  for (const [re, spec] of EXT_BADGE_RULES) if (re.test(target)) return spec;
  if (entry.flavor === "pdf") return { label: "PDF", tone: "diff" };
  if (entry.flavor === "office") return { label: "DOCX", tone: "ts" };
  if (entry.flavor === "csv") return { label: "CSV", tone: "py" };
  if (entry.flavor === "markdown") return { label: "MD", tone: "doc" };
  if (entry.flavor === "structured") return { label: "JSON", tone: "data" };
  if (entry.flavor === "html") return { label: "HTML", tone: "style" };
  if (entry.flavor === "binary" || BINARY_RE.test(target)) return { label: "BIN", tone: "plain" };
  return { label: "TXT", tone: "plain" };
}

export function validateNewEditorFilePath(
  rawName: string,
): { ok: true; relPath: string } | { ok: false; reason: "empty" | "traversal" | "invalid" } {
  const norm = normalizeEditorRelPath(rawName);
  if (!norm) return { ok: false, reason: "empty" };
  const segments = norm.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return { ok: false, reason: "traversal" };
  if (segments.some((s) => ILLEGAL_PATH_CHARS_RE.test(s))) return { ok: false, reason: "invalid" };
  return { ok: true, relPath: norm };
}

function swapSplitIfTarget(state: EditorDocStripState, nextActiveId: string): string | null {
  if (state.splitDocId !== nextActiveId) return state.splitDocId;
  return state.activeDocId && state.activeDocId !== nextActiveId ? state.activeDocId : null;
}

export function openOrFocusEditorDoc(state: EditorDocStripState, incoming: EditorDocumentEntry): EditorDocStripState {
  const existingIdx = state.docs.findIndex((d) => d.id === incoming.id);
  const nextSplit = swapSplitIfTarget(state, incoming.id);
  if (existingIdx >= 0) {
    const prev = state.docs[existingIdx]!;
    const merged: EditorDocumentEntry = { ...prev, ...incoming, dirty: incoming.dirty !== undefined ? incoming.dirty : prev.dirty };
    const nextDocs = state.docs.slice();
    nextDocs[existingIdx] = merged;
    return { docs: nextDocs, activeDocId: merged.id, splitDocId: nextSplit };
  }
  return { docs: [...state.docs, incoming], activeDocId: incoming.id, splitDocId: nextSplit };
}

export function focusEditorDoc(state: EditorDocStripState, docId: string): EditorDocStripState {
  if (state.activeDocId === docId || !state.docs.some((d) => d.id === docId)) return state;
  return { ...state, activeDocId: docId, splitDocId: swapSplitIfTarget(state, docId) };
}

export function closeEditorDoc(state: EditorDocStripState, docId: string): EditorDocStripState {
  const idx = state.docs.findIndex((d) => d.id === docId);
  if (idx < 0) return state;
  const remaining = state.docs.filter((d) => d.id !== docId);
  if (remaining.length === 0) return createEmptyEditorDocStripState();
  const nextActive = state.activeDocId === docId
    ? remaining[Math.min(idx, remaining.length - 1)]!.id
    : state.activeDocId && remaining.some((d) => d.id === state.activeDocId) ? state.activeDocId : remaining[0]!.id;
  const keepSplit = remaining.length >= 2 && state.splitDocId && state.splitDocId !== docId &&
    state.splitDocId !== nextActive && remaining.some((d) => d.id === state.splitDocId);
  return { docs: remaining, activeDocId: nextActive, splitDocId: keepSplit ? state.splitDocId : null };
}

export function closeOtherEditorDocs(state: EditorDocStripState, keepId: string): EditorDocStripState {
  const keep = state.docs.find((d) => d.id === keepId);
  return keep ? { docs: state.docs.filter((d) => d.id === keepId || Boolean(d.pinned)), activeDocId: keep.id, splitDocId: null } : state;
}

export function closeRightEditorDocs(state: EditorDocStripState, pivotId: string): EditorDocStripState {
  const idx = state.docs.findIndex((d) => d.id === pivotId);
  if (idx < 0) return state;
  const remaining = state.docs.filter((d, i) => i <= idx || Boolean(d.pinned));
  const nextActive = state.activeDocId && remaining.some((d) => d.id === state.activeDocId) ? state.activeDocId : pivotId;
  const keepSplit = remaining.length >= 2 && state.splitDocId && remaining.some((d) => d.id === state.splitDocId) && state.splitDocId !== nextActive;
  return { docs: remaining, activeDocId: nextActive, splitDocId: keepSplit ? state.splitDocId : null };
}

export function togglePinEditorDoc(state: EditorDocStripState, docId: string): EditorDocStripState {
  if (!state.docs.some((d) => d.id === docId)) return state;
  const updated = state.docs.map((d) => (d.id === docId ? { ...d, pinned: !d.pinned } : d));
  return { ...state, docs: [...updated.filter((d) => d.pinned), ...updated.filter((d) => !d.pinned)] };
}

export function reorderEditorDocs(state: EditorDocStripState, fromId: string, toId: string): EditorDocStripState {
  if (fromId === toId) return state;
  const fromIdx = state.docs.findIndex((d) => d.id === fromId), toIdx = state.docs.findIndex((d) => d.id === toId);
  if (fromIdx < 0 || toIdx < 0) return state;
  const next = state.docs.slice();
  const [moved] = next.splice(fromIdx, 1);
  if (moved) next.splice(toIdx, 0, moved);
  return { ...state, docs: next };
}

export function closeAllEditorDocs(): EditorDocStripState { return createEmptyEditorDocStripState(); }

export function setEditorDocDirty(state: EditorDocStripState, docId: string, dirty: boolean): EditorDocStripState {
  const idx = state.docs.findIndex((d) => d.id === docId);
  if (idx < 0 || Boolean(state.docs[idx]!.dirty) === dirty) return state;
  const nextDocs = state.docs.slice();
  nextDocs[idx] = { ...state.docs[idx]!, dirty };
  return { ...state, docs: nextDocs };
}

export function toggleEditorDocSplit(state: EditorDocStripState, targetDocId?: string): EditorDocStripState {
  if (state.docs.length < 2 || !state.activeDocId) {
    return state.splitDocId === null ? state : { ...state, splitDocId: null };
  }
  if (targetDocId !== undefined) {
    if (targetDocId === state.activeDocId || !state.docs.some((d) => d.id === targetDocId)) return state;
    return { ...state, splitDocId: state.splitDocId === targetDocId ? null : targetDocId };
  }
  if (state.splitDocId !== null) return { ...state, splitDocId: null };
  const activeIdx = state.docs.findIndex((d) => d.id === state.activeDocId);
  const neighbor = state.docs[activeIdx >= 0 && activeIdx + 1 < state.docs.length ? activeIdx + 1 : 0]!;
  return neighbor.id === state.activeDocId ? state : { ...state, splitDocId: neighbor.id };
}

export function clearEditorDocSplit(state: EditorDocStripState): EditorDocStripState {
  return state.splitDocId === null ? state : { ...state, splitDocId: null };
}
