/**
 * Pure helpers for Editor Document Strip right-click context menus and Quick Open query parsing
 * (`:line`, `file:line`, `@symbol`, `>command`). Zero React/DOM runtime imports so `node:test`
 * unit suites can import directly.
 */
import type { UiIconName } from "../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import type { EditorContextMenuItem } from "../editor-kernels/EditorContextMenu.tsx";
import type { EditorDocumentEntry } from "./editor-doc-strip-state.ts";

export interface BuildEditorDocTabContextMenuParams {
  doc: EditorDocumentEntry;
  docs: readonly EditorDocumentEntry[];
  activeDocId: string | null;
  splitDocId: string | null;
  locale: LocaleId;
  onTogglePin?: (docId: string) => void;
  onToggleSplit?: (targetDocId?: string) => void;
  onOpenDiff?: (path: string) => void;
  onCopyRelativePath?: (relPath: string) => void;
  onCloseDoc: (docId: string) => void;
  onCloseOtherDocs?: (keepId: string) => void;
  onCloseRightDocs?: (pivotId: string) => void;
  onCloseAllDocs?: () => void;
}

export function selectClosableOtherDocs(
  docs: readonly EditorDocumentEntry[],
  keepId: string,
): EditorDocumentEntry[] {
  return docs.filter((d) => d.id !== keepId && !d.pinned);
}

export function selectClosableRightDocs(
  docs: readonly EditorDocumentEntry[],
  pivotId: string,
): EditorDocumentEntry[] {
  const idx = docs.findIndex((d) => d.id === pivotId);
  if (idx < 0) return [];
  return docs.filter((d, i) => i > idx && !d.pinned);
}

export function buildEditorDocTabContextMenuItems(
  params: BuildEditorDocTabContextMenuParams,
): EditorContextMenuItem[] {
  const {
    doc,
    docs,
    activeDocId,
    splitDocId,
    locale,
    onTogglePin,
    onToggleSplit,
    onOpenDiff,
    onCopyRelativePath,
    onCloseDoc,
    onCloseOtherDocs,
    onCloseRightDocs,
    onCloseAllDocs,
  } = params;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const relPath = doc.relPath || doc.path || "";
  const isThisSplit = splitDocId === doc.id || (doc.id === activeDocId && Boolean(splitDocId));
  const closableOthers = selectClosableOtherDocs(docs, doc.id);
  const closableRight = selectClosableRightDocs(docs, doc.id);

  const items: EditorContextMenuItem[] = [
    {
      id: "toggle-pin",
      label: doc.pinned ? L("取消钉选页签", "Unpin Tab") : L("钉选页签", "Pin Tab"),
      icon: "pin",
      disabled: !onTogglePin,
      onSelect: () => onTogglePin?.(doc.id),
    },
    {
      id: "split-compare",
      label: isThisSplit ? L("关闭并排对比", "Exit Split Compare") : L("并排对比", "Split Compare"),
      icon: "split",
      disabled: !onToggleSplit || docs.length < 2,
      onSelect: () => (doc.id === activeDocId ? onToggleSplit?.() : onToggleSplit?.(doc.id)),
    },
  ];

  if (doc.mode === "file" && doc.relPath) {
    const filePath = doc.relPath;
    items.push({
      id: "view-git-diff",
      label: L("查看 Git 差异", "View Git Diff"),
      icon: "git-branch",
      disabled: !onOpenDiff,
      onSelect: () => onOpenDiff?.(filePath),
    });
  }

  if (relPath) {
    items.push({
      id: "copy-rel-path",
      label: L("复制相对路径", "Copy Relative Path"),
      icon: "copy",
      disabled: !onCopyRelativePath,
      onSelect: () => onCopyRelativePath?.(relPath),
    });
  }

  items.push(
    { kind: "separator", id: "sep-close" },
    {
      id: "close",
      label: L("关闭", "Close"),
      icon: "close",
      onSelect: () => onCloseDoc(doc.id),
    },
    {
      id: "close-others",
      label: L("关闭其他", "Close Others"),
      disabled: !onCloseOtherDocs || closableOthers.length === 0,
      onSelect: () => onCloseOtherDocs?.(doc.id),
    },
    {
      id: "close-right",
      label: L("关闭右侧", "Close to the Right"),
      disabled: !onCloseRightDocs || closableRight.length === 0,
      onSelect: () => onCloseRightDocs?.(doc.id),
    },
    {
      id: "close-all",
      label: L("全部关闭", "Close All"),
      icon: "x-circle",
      danger: true,
      disabled: !onCloseAllDocs || docs.length === 0,
      onSelect: () => onCloseAllDocs?.(),
    },
  );

  return items;
}

export async function copyRelativePathToClipboard(relPath: string): Promise<boolean> {
  if (!relPath || typeof navigator === "undefined" || !navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(relPath);
    return true;
  } catch (err) {
    console.debug("[EditorTabContextMenu] clipboard write failed:", err);
    return false;
  }
}

export type ParsedQuickOpenQuery =
  | { mode: "commands"; query: string }
  | { mode: "line"; line: number | null; column?: number; rawDigits: string }
  | { mode: "symbols"; query: string }
  | { mode: "files"; query: string; line?: number; column?: number };

export function parseQuickOpenQuery(rawInput: string): ParsedQuickOpenQuery {
  const trimmedStart = rawInput.trimStart();
  if (trimmedStart.startsWith(">")) {
    return { mode: "commands", query: trimmedStart.slice(1).trim() };
  }
  if (trimmedStart.startsWith("@")) {
    return { mode: "symbols", query: trimmedStart.slice(1).trim() };
  }
  if (trimmedStart.startsWith(":")) {
    const body = trimmedStart.slice(1).trim();
    const m = /^(\d+)(?::(\d+))?$/.exec(body);
    if (!m) return { mode: "line", line: null, rawDigits: body };
    const parsedLine = Math.max(1, Number.parseInt(m[1]!, 10));
    const parsedCol = m[2] ? Math.max(1, Number.parseInt(m[2], 10)) : undefined;
    return {
      mode: "line",
      line: Number.isFinite(parsedLine) ? parsedLine : null,
      ...(parsedCol !== undefined && Number.isFinite(parsedCol) ? { column: parsedCol } : {}),
      rawDigits: body,
    };
  }
  const trimmed = trimmedStart.trim();
  const fileLineMatch = /^(.+?):(\d*)(?::(\d*))?$/.exec(trimmed);
  if (fileLineMatch) {
    const filePart = fileLineMatch[1]!.trim();
    const lineDigits = fileLineMatch[2] ?? "";
    const colDigits = fileLineMatch[3] ?? "";
    const line = lineDigits ? Math.max(1, Number.parseInt(lineDigits, 10)) : undefined;
    const column = colDigits ? Math.max(1, Number.parseInt(colDigits, 10)) : undefined;
    return {
      mode: "files",
      query: filePart,
      ...(line !== undefined && Number.isFinite(line) ? { line } : {}),
      ...(column !== undefined && Number.isFinite(column) ? { column } : {}),
    };
  }
  return { mode: "files", query: trimmed };
}

export interface BufferLinePreview {
  totalLines: number;
  targetLine: number;
  lineText: string;
  clamped: boolean;
}

export function extractBufferLinePreview(
  content: string | undefined,
  requestedLine: number | null,
): BufferLinePreview | null {
  if (content === undefined) return null;
  const lines = content.split(/\r?\n/);
  const totalLines = Math.max(1, lines.length);
  const targetLine = Math.min(totalLines, Math.max(1, requestedLine ?? 1));
  const rawLine = (lines[targetLine - 1] ?? "").trim();
  return {
    totalLines,
    targetLine,
    lineText: rawLine.length > 120 ? `${rawLine.slice(0, 120)}...` : rawLine,
    clamped: requestedLine !== null && requestedLine > totalLines,
  };
}

export function resolveQuickOpenSymbolIcon(kind: string): UiIconName {
  const lower = kind.toLowerCase();
  if (lower === "function" || lower === "method" || lower === "constructor") return "code";
  if (lower === "class" || lower === "interface" || lower === "struct" || lower === "enum" || lower === "type") return "box";
  if (lower === "heading" || lower === "section" || lower === "markdown") return "file-text";
  if (lower === "property" || lower === "field" || lower === "key" || lower === "variable" || lower === "constant") return "braces";
  return "tag";
}
