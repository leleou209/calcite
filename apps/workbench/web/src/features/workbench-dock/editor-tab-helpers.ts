/**
 * Pure multi-open top-level Editor Tab ID builders, parameter codecs, and surface flavor detector
 * (zero React / DOM dependencies so Node native `node:test` imports directly).
 */

export type EditorTabFlavor =
  | "code" | "markdown" | "structured" | "csv" | "svg" | "html"
  | "office" | "pdf" | "image" | "media" | "excalidraw" | "binary";

export type ParsedEditorTabDescriptor =
  | {
      mode: "file"; mountAlias: string; relPath: string; fileName: string; flavor: EditorTabFlavor;
      line?: number; lineNonce?: number; uri?: string; mimeType?: string; sizeBytes?: number; readonly?: boolean;
    }
  | { mode: "diff"; path: string; staged: boolean; title: string }
  | { mode: "node"; nodeUid: string; title: string }
  | { mode: "welcome" };

const EXCALIDRAW_RE = /\.excalidraw(\.md)?$/i;
const SVG_RE = /\.svg$/i;
const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp|avif|ico)$/i;
const MEDIA_RE = /\.(mp4|webm|mov|mkv|mp3|wav|ogg|m4a|flac)$/i;
const PDF_RE = /\.pdf$/i;
const OFFICE_RE = /\.(docx|doc|docm|dotx|dotm|odt|rtf|wps|xlsx|pptx|epub|mobi|azw3|azw|fb2)$/i;
const CSV_RE = /\.(csv|tsv)$/i;
const MARKDOWN_RE = /\.(md|mdx|markdown)$/i;
const STRUCTURED_RE = /\.(json|jsonc|json5|ya?ml|toml)$/i;
const HTML_RE = /\.html?$/i;
const BINARY_RE = /\.(zip|calcite-pkg|wasm|bin|exe|dll|so|dylib|sqlite|sqlite3|db|tar|gz|tgz|bz2|xz|7z|rar|ttf|otf|woff|woff2|class|pyc|jar)$/i;
const VALID_FLAVORS = new Set<string>([
  "code", "markdown", "structured", "csv", "svg", "html",
  "office", "pdf", "image", "media", "excalidraw", "binary",
]);

export function normalizeEditorRelPath(rawPath: string): string {
  return String(rawPath ?? "").replace(/\\/g, "/").replace(/^(\.\/|\/)+/, "").trim();
}

export function extractEditorFileName(relPath: string): string {
  const norm = normalizeEditorRelPath(relPath);
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export function detectEditorSurfaceFlavor(fileNameOrPath: string): EditorTabFlavor {
  const lower = normalizeEditorRelPath(fileNameOrPath).toLowerCase();
  if (EXCALIDRAW_RE.test(lower)) return "excalidraw";
  if (SVG_RE.test(lower)) return "svg";
  if (IMAGE_RE.test(lower)) return "image";
  if (MEDIA_RE.test(lower)) return "media";
  if (PDF_RE.test(lower)) return "pdf";
  if (OFFICE_RE.test(lower)) return "office";
  if (CSV_RE.test(lower)) return "csv";
  if (MARKDOWN_RE.test(lower)) return "markdown";
  if (STRUCTURED_RE.test(lower)) return "structured";
  if (HTML_RE.test(lower)) return "html";
  if (BINARY_RE.test(lower)) return "binary";
  return "code";
}

export function makeFileEditorTabId(mountAlias: string, relPath: string): string {
  const alias = (mountAlias || "workspace").trim() || "workspace";
  return `editor:file:${alias}:${normalizeEditorRelPath(relPath)}`;
}

export function makeDiffEditorTabId(path: string, staged: boolean): string {
  return `editor:diff:${staged ? "s" : "u"}:${normalizeEditorRelPath(path)}`;
}

export function makeNodeEditorTabId(nodeUid: string): string {
  return `editor:node:${String(nodeUid).trim()}`;
}

export interface BuildFileEditorTabParamsInput {
  mountAlias?: string; relPath: string; fileName?: string; flavor?: EditorTabFlavor;
  line?: number; lineNonce?: number; uri?: string; mimeType?: string; sizeBytes?: number; readonly?: boolean;
}

export function buildFileEditorTabParams(input: BuildFileEditorTabParamsInput): Record<string, string> {
  const mountAlias = (input.mountAlias || "workspace").trim() || "workspace";
  const relPath = normalizeEditorRelPath(input.relPath);
  const fileName = input.fileName?.trim() || extractEditorFileName(relPath) || relPath;
  const flavor = input.flavor ?? detectEditorSurfaceFlavor(fileName);
  const params: Record<string, string> = { editorMode: "file", mountAlias, relPath, fileName, flavor };
  if (typeof input.line === "number" && Number.isFinite(input.line) && input.line > 0) params.line = String(Math.floor(input.line));
  if (typeof input.lineNonce === "number" && Number.isFinite(input.lineNonce)) params.lineNonce = String(Math.floor(input.lineNonce));
  if (input.uri) params.uri = input.uri;
  if (input.mimeType) params.mimeType = input.mimeType;
  if (typeof input.sizeBytes === "number" && Number.isFinite(input.sizeBytes)) params.sizeBytes = String(Math.max(0, Math.floor(input.sizeBytes)));
  if (input.readonly) params.readonly = "1";
  return params;
}

export function buildDiffEditorTabParams(input: { path: string; staged?: boolean; title?: string }): Record<string, string> {
  const norm = normalizeEditorRelPath(input.path);
  const baseName = extractEditorFileName(norm) || norm;
  return {
    editorMode: "diff",
    path: norm,
    staged: input.staged ? "1" : "0",
    title: input.title?.trim() || `${baseName} · Diff`,
  };
}

export function buildNodeEditorTabParams(input: { nodeUid: string; title?: string }): Record<string, string> {
  const nodeUid = input.nodeUid.trim();
  return { editorMode: "node", nodeUid, title: input.title?.trim() || nodeUid };
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function splitPrefixedPair(id: string, prefix: string): [string, string] | null {
  if (!id.startsWith(prefix)) return null;
  const rest = id.slice(prefix.length);
  const idx = rest.indexOf(":");
  return idx > 0 ? [rest.slice(0, idx), rest.slice(idx + 1)] : null;
}

export function parseEditorTabParams(tab: {
  id: string; title?: string; params?: Record<string, string>;
}): ParsedEditorTabDescriptor {
  const p = tab.params ?? {};
  const mode = p.editorMode;

  if (mode === "file" || (!mode && tab.id.startsWith("editor:file:"))) {
    const pair = splitPrefixedPair(tab.id, "editor:file:");
    const cleanRel = normalizeEditorRelPath(p.relPath || pair?.[1] || "");
    if (!cleanRel) return { mode: "welcome" };
    const mountAlias = (p.mountAlias || pair?.[0] || "workspace").trim() || "workspace";
    const fileName = p.fileName?.trim() || extractEditorFileName(cleanRel) || tab.title?.trim() || cleanRel;
    const flavor: EditorTabFlavor =
      p.flavor && VALID_FLAVORS.has(p.flavor) ? (p.flavor as EditorTabFlavor) : detectEditorSurfaceFlavor(fileName);
    const line = parsePositiveInt(p.line);
    const lineNonce = parsePositiveInt(p.lineNonce);
    const sizeBytes = p.sizeBytes !== undefined && Number.isFinite(Number(p.sizeBytes)) ? Number(p.sizeBytes) : undefined;
    return {
      mode: "file", mountAlias, relPath: cleanRel, fileName, flavor,
      ...(line !== undefined ? { line } : {}),
      ...(lineNonce !== undefined ? { lineNonce } : {}),
      ...(p.uri ? { uri: p.uri } : {}),
      ...(p.mimeType ? { mimeType: p.mimeType } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      ...(p.readonly === "1" ? { readonly: true } : {}),
    };
  }

  if (mode === "diff" || (!mode && tab.id.startsWith("editor:diff:"))) {
    const pair = splitPrefixedPair(tab.id, "editor:diff:");
    const cleanPath = normalizeEditorRelPath(p.path || pair?.[1] || "");
    if (!cleanPath) return { mode: "welcome" };
    const staged = p.staged !== undefined ? p.staged === "1" || p.staged === "true" : pair?.[0] === "s";
    const baseName = extractEditorFileName(cleanPath) || cleanPath;
    return { mode: "diff", path: cleanPath, staged, title: p.title?.trim() || tab.title?.trim() || `${baseName} · Diff` };
  }

  if (mode === "node" || (!mode && tab.id.startsWith("editor:node:"))) {
    const nodeUid = (p.nodeUid ?? (tab.id.startsWith("editor:node:") ? tab.id.slice("editor:node:".length) : "")).trim();
    if (!nodeUid) return { mode: "welcome" };
    return { mode: "node", nodeUid, title: p.title?.trim() || tab.title?.trim() || nodeUid };
  }

  return { mode: "welcome" };
}
