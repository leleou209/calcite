/**
 * 多标签文件与媒体编辑器共享类型、主题与语言工具（迁自 WorkbenchEditorModal.tsx，U10 内部拆分）。
 */
import { EditorView } from "@codemirror/view";
import { HighlightStyle } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { markdown } from "@codemirror/lang-markdown";
import { json } from "@codemirror/lang-json";
import { tags } from "@lezer/highlight";
import { createEmptyExcalidrawScene, serializeExcalidrawFile } from "../../lib/excalidraw-codec.ts";

export type EditorLanguage = "javascript" | "python" | "markdown" | "json";
export type EditorTabKind = "code" | "image" | "video" | "audio" | "excalidraw" | "office" | "node";

export interface EditorFileOpenRequest {
  nonce: number;
  kind: EditorTabKind;
  title: string;
  alias?: string;
  relativePath?: string;
  readonly?: boolean;
  uri?: string;
  sizeBytes?: number;
  mimeType?: string;
  language?: EditorLanguage;
  content?: string;
  nodeUid?: string;
  seedImageUrl?: string;
  seedImageName?: string;
}

export interface EditorExternalTarget {
  title: string;
  content: string;
  language?: EditorLanguage;
  readonly?: boolean;
  subtitle?: string;
}

export interface EditorTab {
  id: string;
  kind: EditorTabKind;
  title: string;
  alias?: string;
  relativePath?: string;
  readonly?: boolean;
  uri?: string;
  sizeBytes?: number;
  mimeType?: string;
  language: EditorLanguage;
  content: string;
  savedContent: string;
  docRevision: number;
  loading: boolean;
  nodeUid?: string;
  nodeMode?: "script_code" | "script_command" | "source_content" | "persona";
  nodeRuntime?: string;
  mediaUrl?: string;
  seedImageUrl?: string;
  seedImageName?: string;
}

export const FILE_TYPE_TEMPLATES: Array<{
  id: string;
  label: string;
  labelEn: string;
  ext: string;
  language: EditorLanguage;
  kind?: EditorTabKind;
  starter: (name: string) => string;
}> = [
  { id: "md", label: "Markdown (.md)", labelEn: "Markdown (.md)", ext: ".md", language: "markdown", starter: (n) => `# ${n.replace(/\.[^.]+$/, "")}\n\n` },
  { id: "excalidraw", label: "Excalidraw 白板 (.excalidraw)", labelEn: "Excalidraw Board (.excalidraw)", ext: ".excalidraw", language: "json", kind: "excalidraw", starter: () => serializeExcalidrawFile(createEmptyExcalidrawScene(), "json") },
  { id: "obsidian-excalidraw", label: "Obsidian 白板 (.excalidraw.md)", labelEn: "Obsidian Board (.excalidraw.md)", ext: ".excalidraw.md", language: "markdown", kind: "excalidraw", starter: () => serializeExcalidrawFile(createEmptyExcalidrawScene(), "obsidian-md") },
  { id: "js", label: "JavaScript (.js)", labelEn: "JavaScript (.js)", ext: ".js", language: "javascript", starter: () => `// @in input:text 输入内容\n// @out output:text 处理结果\nreturn { content: inputs.text };\n` },
  { id: "py", label: "Python (.py)", labelEn: "Python (.py)", ext: ".py", language: "python", starter: () => `# @in input:text 输入内容\n# @out output:text 处理结果\nimport sys\nprint(sys.stdin.read())\n` },
  { id: "json", label: "JSON (.json)", labelEn: "JSON (.json)", ext: ".json", language: "json", starter: () => `{\n  "name": "calcite-asset"\n}\n` },
  { id: "txt", label: "纯文本 (.txt)", labelEn: "Plain Text (.txt)", ext: ".txt", language: "markdown", starter: () => `` },
];

export function detectLanguageFromName(name: string): EditorLanguage {
  const lower = name.toLowerCase();
  if (/\.(js|mjs|cjs|ts|tsx|jsx)$/.test(lower)) return "javascript";
  if (/\.py$/.test(lower)) return "python";
  if (/\.json$/.test(lower)) return "json";
  return "markdown";
}

export const calciteHighlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword], color: "var(--editor-hl-keyword)", fontWeight: "600" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--editor-hl-string)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--editor-hl-number)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "var(--text-3)", fontStyle: "italic" },
  { tag: [tags.function(tags.variableName), tags.labelName], color: "var(--editor-hl-fn)" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--editor-hl-prop)" },
  { tag: [tags.heading], color: "var(--text-1)", fontWeight: "700" },
  { tag: [tags.strong], fontWeight: "700" },
  { tag: [tags.emphasis], fontStyle: "italic" },
]);

export const calciteEditorTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--surface-1)",
    color: "var(--text-1)",
    fontSize: "13px",
    fontFamily: "var(--mono, 'Cascadia Code', 'JetBrains Mono', Consolas, monospace)",
  },
  ".cm-scroller": { overflow: "auto", lineHeight: "1.65" },
  ".cm-content": { padding: "12px 14px", caretColor: "var(--accent-solid, var(--theme-accent))" },
  ".cm-gutters": {
    backgroundColor: "var(--surface-2)",
    color: "var(--text-3)",
    borderRight: "1px solid var(--border)",
    paddingRight: "6px",
  },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--accent-solid, var(--theme-accent)) 10%, transparent)" },
  ".cm-activeLineGutter": {
    backgroundColor: "color-mix(in srgb, var(--accent-solid, var(--theme-accent)) 18%, transparent)",
    color: "var(--accent-ink)",
    fontWeight: "700",
  },
  ".cm-selectionBackground, ::selection": { backgroundColor: "color-mix(in srgb, var(--accent-solid, var(--theme-accent)) 26%, transparent) !important" },
  ".cm-cursor": { borderLeftColor: "var(--accent-solid, var(--theme-accent))", borderLeftWidth: "2px" },
  ".cm-tooltip": {
    backgroundColor: "var(--surface-1)",
    color: "var(--text-1)",
    border: "1px solid var(--border-strong)",
    borderRadius: "8px",
    boxShadow: "0 12px 28px rgba(0, 0, 0, 0.24)",
  },
  ".cm-tooltip-autocomplete ul li[aria-selected]": {
    backgroundColor: "var(--accent-soft)",
    color: "var(--text-1)",
  },
});

export function languageExtension(lang: EditorLanguage) {
  switch (lang) {
    case "javascript":
      return javascript({ typescript: true });
    case "python":
      return python();
    case "json":
      return json();
    default:
      return markdown();
  }
}

export function formatEditorBytes(size?: number): string {
  if (typeof size !== "number") return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}
