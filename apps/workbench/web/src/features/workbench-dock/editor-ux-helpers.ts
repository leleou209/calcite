/**
 * Pure editor context-bus & cursor-aware Markdown heading insertion helpers
 * (zero React / DOM runtime imports so `node:test` imports directly).
 */
import type { ActiveContextPatch } from "../../shell/workbench-context-bus.ts";
import type { EditorDocumentEntry } from "./editor-doc-strip-state.ts";
import { detectEditorSurfaceFlavor } from "./editor-tab-helpers.ts";

/**
 * Builds the `workbenchContextBus` patch for the active document in `EditorWorkbenchSurface`,
 * covering every surface flavor (code, markdown, Office/PDF, images, audio/video, binary, diff, node)
 * so AI Assistant's context chip never freezes on a previously opened file.
 */
export function buildActiveEditorDocContextPatch(doc: EditorDocumentEntry | null): ActiveContextPatch | null {
  if (!doc) return null;
  if (doc.mode === "file") {
    const relPath = (doc.relPath || doc.path || "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!relPath) return null;
    const flavor = doc.flavor ?? detectEditorSurfaceFlavor(doc.fileName || relPath);
    return {
      uri: doc.uri || `workspace://${relPath}`,
      surfaceId: `surface:${flavor}`,
      filePath: relPath,
      languageId: flavor,
    };
  }
  if (doc.mode === "diff") {
    const relPath = (doc.path || doc.relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!relPath) return null;
    return { uri: `diff://${relPath}`, surfaceId: "surface:diff-viewer", filePath: relPath, languageId: "diff" };
  }
  if (doc.mode === "node" && doc.nodeUid) {
    return { uri: `node://${doc.nodeUid}`, surfaceId: "surface:node-editor", nodeUid: doc.nodeUid, filePath: doc.title };
  }
  return null;
}

/**
 * Inserts a Markdown heading (`#`..`###`) at the active text cursor (`line` 1-based, `column` 1-based)
 * instead of appending to the bottom of the document.
 */
export function insertMarkdownHeadingAtCursor(
  content: string,
  cursor: { line: number; column: number },
  level: 1 | 2 | 3,
  label: string,
): { nextContent: string; targetLine: number } {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const headingLine = `${"#".repeat(level)} ${label}`;
  if (content.trim().length === 0) {
    return { nextContent: `${headingLine}${eol}${eol}`, targetLine: 1 };
  }
  const lines = content.split(/\r?\n/);
  const lineIdx = Math.max(0, Math.min(lines.length - 1, Math.floor(cursor.line || 1) - 1));
  const current = lines[lineIdx] ?? "";
  const colIdx = Math.max(0, Math.min(current.length, Math.floor(cursor.column || 1) - 1));

  if (current.trim().length === 0) {
    lines[lineIdx] = headingLine;
    return { nextContent: lines.join(eol), targetLine: lineIdx + 1 };
  }
  if (colIdx === 0) {
    lines.splice(lineIdx, 0, headingLine);
    return { nextContent: lines.join(eol), targetLine: lineIdx + 1 };
  }
  if (colIdx >= current.length) {
    lines.splice(lineIdx + 1, 0, headingLine);
    return { nextContent: lines.join(eol), targetLine: lineIdx + 2 };
  }
  const before = current.slice(0, colIdx).trimEnd();
  const after = current.slice(colIdx).trimStart();
  const replacement = [before, headingLine, after].filter((seg, idx) => idx === 1 || seg.length > 0);
  const headingOffset = before.length > 0 ? 1 : 0;
  lines.splice(lineIdx, 1, ...replacement);
  return { nextContent: lines.join(eol), targetLine: lineIdx + 1 + headingOffset };
}
