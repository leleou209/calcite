/**
 * Tiptap v3 (ProseMirror + Official `@tiptap/markdown`) WYSIWYG Rich Markdown Editor.
 *
 * Shared mature rich-text kernel for both Markdown (`.md`) and Word (`.docx` / `.odt` / `.rtf`):
 * - Typora/Notion-style live formatted editing (headings, bold/italic/strike/code, lists,
 *   interactive task checkboxes, visual tables with row/column controls, blockquotes, code blocks);
 * - Lossless bidirectional GFM Markdown parsing & serialization via `@tiptap/markdown`;
 * - `Ctrl+S` save hook and zero hardcoded hex colors (100% Calcite CSS tokens).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { TableKit } from "@tiptap/extension-table";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { Image } from "@tiptap/extension-image";
import { Placeholder } from "@tiptap/extensions";
import { Markdown } from "@tiptap/markdown";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { EditorContextMenu, type EditorContextMenuItem } from "./EditorContextMenu.tsx";
import { dispatchAssistantPrompt } from "./editor-ai-events.ts";
import { isEquivalentHydrationText } from "../workbench-dock/round5-ux-helpers.ts";

export interface TiptapInsertHeadingRequest {
  level: 1 | 2 | 3;
  label: string;
  nonce: number;
}

export interface TiptapRichMarkdownEditorProps {
  value: string;
  readOnly?: boolean;
  placeholder?: string;
  testId?: string;
  insertHeadingRequest?: TiptapInsertHeadingRequest | null;
  onInsertHeadingHandled?: (nonce: number) => void;
  onChange: (nextMarkdown: string) => void;
  onSave?: () => void;
}

const INTRA_WORD_ESCAPED_UNDERSCORE_RE = /(?<=[A-Za-z0-9])\\_(?=[A-Za-z0-9])/g;

function unescapeInlineOutsideCode(line: string): string {
  if (!line.includes("\\_")) return line;
  if (!line.includes("`")) return line.replace(INTRA_WORD_ESCAPED_UNDERSCORE_RE, "_");
  let out = "";
  let i = 0;
  let plainStart = 0;
  while (i < line.length) {
    if (line[i] !== "`") { i++; continue; }
    let tickEnd = i;
    while (tickEnd < line.length && line[tickEnd] === "`") tickEnd++;
    const ticks = tickEnd - i;
    let j = tickEnd;
    let closeStart = -1;
    while (j < line.length) {
      if (line[j] !== "`") { j++; continue; }
      let runEnd = j;
      while (runEnd < line.length && line[runEnd] === "`") runEnd++;
      if (runEnd - j === ticks) { closeStart = j; break; }
      j = runEnd;
    }
    if (closeStart >= 0) {
      out += line.slice(plainStart, i).replace(INTRA_WORD_ESCAPED_UNDERSCORE_RE, "_");
      const spanEnd = closeStart + ticks;
      out += line.slice(i, spanEnd);
      i = spanEnd;
      plainStart = spanEnd;
    } else {
      i = tickEnd;
    }
  }
  out += line.slice(plainStart).replace(INTRA_WORD_ESCAPED_UNDERSCORE_RE, "_");
  return out;
}

/** Strips Tiptap's spurious `\_` escaping inside technical identifiers outside code fences & backticks. */
export function unescapeIntraWordUnderscores(md: string): string {
  if (!md.includes("\\_")) return md;
  const parts = md.split(/(\r?\n)/);
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  for (let idx = 0; idx < parts.length; idx += 2) {
    const line = parts[idx]!;
    if (fenceChar) {
      if (new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`).test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (openMatch) {
      const marker = openMatch[1]!;
      const ch = marker[0] as "`" | "~";
      if (ch === "~" || !line.slice(openMatch[0].length).includes("`")) {
        fenceChar = ch;
        fenceLen = marker.length;
        continue;
      }
    }
    parts[idx] = unescapeInlineOutsideCode(line);
  }
  return parts.join("");
}

export function TiptapRichMarkdownEditor(props: TiptapRichMarkdownEditorProps) {
  const { value, readOnly = false, placeholder, testId = "tiptap-rich-editor", insertHeadingRequest, onInsertHeadingHandled, onChange, onSave } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const onInsertHeadingHandledRef = useRef(onInsertHeadingHandled);
  onInsertHeadingHandledRef.current = onInsertHeadingHandled;
  const lastEmittedRef = useRef<string>(value);
  const lastValuePropRef = useRef<string>(value);
  const hydratingRef = useRef<boolean>(true);
  const hydratedSerializedRef = useRef<string | null>(null);
  const lastInsertHeadingNonceRef = useRef<number>(0);
  const [ctxMenu, setCtxMenu] = useState<{ open: boolean; x: number; y: number }>({ open: false, x: 0, y: 0 });

  const editor = useEditor({
    extensions: [
      StarterKit,
      TableKit.configure({ table: { resizable: false } }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Image.configure({ inline: false, allowBase64: true }),
      Placeholder.configure({
        placeholder: placeholder || L("在此直接带格式编辑文档（支持 # 标题、- [ ] 待办、表格与代码块）…", "Write rich formatted Markdown directly…"),
      }),
      Markdown.configure({ markedOptions: { gfm: true, breaks: false } }),
    ],
    content: value,
    contentType: "markdown",
    editable: !readOnly,
    editorProps: {
      handleKeyDown: (_view, event) => {
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
          event.preventDefault();
          event.stopPropagation();
          onSaveRef.current?.();
          return true;
        }
        return false;
      },
    },
    onCreate: ({ editor: ed }) => {
      try {
        hydratedSerializedRef.current = unescapeIntraWordUnderscores(ed.getMarkdown());
      } catch (err) {
        console.debug("[Tiptap] onCreate baseline snapshot fallback:", err);
        hydratedSerializedRef.current = ed.getText();
      }
      hydratingRef.current = false;
    },
    onUpdate: ({ editor: ed, transaction }) => {
      if (hydratingRef.current || !transaction.docChanged) return;
      let md: string;
      try {
        md = unescapeIntraWordUnderscores(ed.getMarkdown());
      } catch (err) {
        console.debug("[Tiptap] getMarkdown fallback to plain text:", err);
        md = ed.getText();
      }
      if (
        isEquivalentHydrationText(md, lastEmittedRef.current) ||
        (hydratedSerializedRef.current !== null && isEquivalentHydrationText(md, hydratedSerializedRef.current))
      ) {
        return;
      }
      hydratedSerializedRef.current = null;
      lastEmittedRef.current = md;
      onChangeRef.current(md);
    },
  });

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!readOnly);
  }, [editor, readOnly]);

  useEffect(() => {
    if (!editor || readOnly || !insertHeadingRequest) return;
    if (insertHeadingRequest.nonce <= lastInsertHeadingNonceRef.current) return;
    lastInsertHeadingNonceRef.current = insertHeadingRequest.nonce;
    const { level, label, nonce } = insertHeadingRequest;
    const headingNode = { type: "heading", attrs: { level }, content: [{ type: "text", text: label }] };
    const { $from, empty } = editor.state.selection;
    if ($from.depth === 1 && $from.parent.isTextblock && $from.parent.textContent.trim().length === 0 && empty) {
      const startPos = $from.start();
      editor.chain().focus().setHeading({ level }).insertContentAt(startPos, label).setTextSelection({ from: startPos, to: startPos + label.length }).run();
      onInsertHeadingHandledRef.current?.(nonce);
      return;
    }
    if ($from.depth === 1 && $from.parentOffset === 0) {
      const insertPos = $from.before(1);
      editor.chain().focus().insertContentAt(insertPos, headingNode).setTextSelection({ from: insertPos + 1, to: insertPos + 1 + label.length }).run();
      onInsertHeadingHandledRef.current?.(nonce);
      return;
    }
    if ($from.depth >= 1 && ($from.depth > 1 || $from.parentOffset >= $from.parent.content.size)) {
      const insertPos = $from.after(1);
      editor.chain().focus().insertContentAt(insertPos, headingNode).setTextSelection({ from: insertPos + 1, to: insertPos + 1 + label.length }).run();
      onInsertHeadingHandledRef.current?.(nonce);
      return;
    }
    // Mid-paragraph cursor: split block cleanly so trailing paragraph text stays a paragraph and is never absorbed into the heading.
    editor.chain().focus().splitBlock().run();
    const afterSplit = editor.state.selection.$from;
    const insertPos = afterSplit.depth >= 1 ? afterSplit.before(1) : Math.max(0, afterSplit.pos);
    editor.chain().focus().insertContentAt(insertPos, headingNode).setTextSelection({ from: insertPos + 1, to: insertPos + 1 + label.length }).run();
    onInsertHeadingHandledRef.current?.(nonce);
  }, [editor, readOnly, insertHeadingRequest]);

  useEffect(() => {
    if (!editor) return;
    if (value === lastValuePropRef.current || isEquivalentHydrationText(value, lastEmittedRef.current)) {
      lastValuePropRef.current = value;
      return;
    }
    lastValuePropRef.current = value;
    lastEmittedRef.current = value;
    hydratingRef.current = true;
    try {
      editor.commands.setContent(value, { contentType: "markdown", emitUpdate: false });
      hydratedSerializedRef.current = unescapeIntraWordUnderscores(editor.getMarkdown());
    } catch (err) {
      console.debug("[Tiptap] markdown setContent fallback:", err);
      editor.commands.setContent(value, { emitUpdate: false });
      hydratedSerializedRef.current = editor.getText();
    } finally {
      hydratingRef.current = false;
    }
  }, [editor, value]);

  const inTable = editor ? editor.isActive("table") : false;

  const menuItems = useMemo<EditorContextMenuItem[]>(() => {
    if (!editor) return [];
    const selText = () => editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to, "\n");
    const hasSel = !editor.state.selection.empty;
    return [
      {
        id: "ai-polish",
        label: L("AI 润色选中文本", "AI: Polish Selection"),
        icon: "sparkles",
        accent: true,
        onSelect: () => {
          const txt = (hasSel ? selText() : value).slice(0, 2400);
          dispatchAssistantPrompt(L(`请润色并提升以下文档段落的清晰度与表达：\n\n${txt}`, `Please polish and improve clarity of this document excerpt:\n\n${txt}`));
        },
      },
      {
        id: "ai-summarize",
        label: L("AI 提炼要点摘要", "AI: Summarize Key Points"),
        icon: "wand",
        onSelect: () => {
          const txt = (hasSel ? selText() : value).slice(0, 2400);
          dispatchAssistantPrompt(L(`请将以下文档提炼为 3–5 条精炼要点：\n\n${txt}`, `Summarize the following text into 3–5 key bullet points:\n\n${txt}`));
        },
      },
      { kind: "separator", id: "sep-ai" },
      { id: "copy", label: L("复制", "Copy"), icon: "copy", shortcut: "Ctrl+C", disabled: !hasSel, onSelect: () => { void navigator.clipboard?.writeText(selText()).catch((err) => console.debug("[Tiptap] copy failed:", err)); } },
      { id: "cut", label: L("剪切", "Cut"), icon: "minus", shortcut: "Ctrl+X", disabled: readOnly || !hasSel, onSelect: () => { void navigator.clipboard?.writeText(selText()).catch((err) => console.debug("[Tiptap] cut failed:", err)); editor.chain().focus().deleteSelection().run(); } },
      { id: "paste", label: L("粘贴", "Paste"), icon: "clipboard", shortcut: "Ctrl+V", disabled: readOnly, onSelect: () => { void navigator.clipboard?.readText().then((t) => { if (t) editor.chain().focus().insertContent(t).run(); }).catch((err) => console.debug("[Tiptap] paste failed:", err)); } },
      { id: "select-all", label: L("全选", "Select All"), icon: "check", shortcut: "Ctrl+A", onSelect: () => editor.chain().focus().selectAll().run() },
      { kind: "separator", id: "sep-fmt" },
      { id: "bold", label: L("加粗", "Bold"), icon: "edit", shortcut: "Ctrl+B", disabled: readOnly, onSelect: () => editor.chain().focus().toggleBold().run() },
      { id: "code", label: L("行内代码", "Inline Code"), icon: "code", disabled: readOnly, onSelect: () => editor.chain().focus().toggleCode().run() },
      { id: "task", label: L("待办清单", "Task List"), icon: "check-circle", disabled: readOnly, onSelect: () => editor.chain().focus().toggleTaskList().run() },
      { id: "table", label: L("插入 3×3 表格", "Insert Table"), icon: "grid", disabled: readOnly, onSelect: () => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
      ...(inTable ? [
        { kind: "separator" as const, id: "sep-tbl" },
        { id: "tbl-row", label: L("表格下方加行", "Add Row Below"), icon: "plus" as const, disabled: readOnly, onSelect: () => editor.chain().focus().addRowAfter().run() },
        { id: "tbl-col", label: L("表格右侧加列", "Add Column Right"), icon: "plus" as const, disabled: readOnly, onSelect: () => editor.chain().focus().addColumnAfter().run() },
        { id: "tbl-del", label: L("删除当前表格", "Delete Table"), icon: "trash" as const, danger: true, disabled: readOnly, onSelect: () => editor.chain().focus().deleteTable().run() },
      ] : []),
    ];
  }, [editor, L, readOnly, inTable, ctxMenu.open]);

  if (!editor) {
    return (
      <div className="tiptap-shell" data-testid={testId} data-editor-kernel="tiptap">
        <div className="ide-empty-state">
          <UiIcon name="refresh" size={16} />
          <p className="ide-empty-desc">{L("正在初始化富文本编辑内核…", "Initializing Tiptap rich editor…")}</p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="tiptap-shell"
      data-testid={testId}
      data-editor-kernel="tiptap"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "s") {
          e.preventDefault();
          e.stopPropagation();
          onSaveRef.current?.();
        }
      }}
    >
      {!readOnly && (
        <div className="tiptap-toolbar" data-testid="tiptap-format-toolbar" role="toolbar" aria-label={L("富文本格式工具栏", "Rich Format Toolbar")}>
          <button type="button" className={`tiptap-tb-btn${editor.isActive("heading", { level: 1 }) ? " is-active" : ""}`} title="H1" onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}>H1</button>
          <button type="button" className={`tiptap-tb-btn${editor.isActive("heading", { level: 2 }) ? " is-active" : ""}`} title="H2" onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}>H2</button>
          <button type="button" className={`tiptap-tb-btn${editor.isActive("heading", { level: 3 }) ? " is-active" : ""}`} title="H3" onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}>H3</button>
          <span className="tiptap-tb-sep" />
          <button type="button" className={`tiptap-tb-btn${editor.isActive("bold") ? " is-active" : ""}`} title={L("加粗 (Ctrl+B)", "Bold")} onClick={() => editor.chain().focus().toggleBold().run()}><strong>B</strong></button>
          <button type="button" className={`tiptap-tb-btn${editor.isActive("italic") ? " is-active" : ""}`} title={L("斜体 (Ctrl+I)", "Italic")} onClick={() => editor.chain().focus().toggleItalic().run()}><em>I</em></button>
          <button type="button" className={`tiptap-tb-btn${editor.isActive("strike") ? " is-active" : ""}`} title={L("删除线", "Strike")} onClick={() => editor.chain().focus().toggleStrike().run()}><s>S</s></button>
          <button type="button" className={`tiptap-tb-btn mono${editor.isActive("code") ? " is-active" : ""}`} title={L("行内代码", "Inline Code")} onClick={() => editor.chain().focus().toggleCode().run()}>{"<>"}</button>
          <span className="tiptap-tb-sep" />
          <button type="button" className={`tiptap-tb-btn${editor.isActive("bulletList") ? " is-active" : ""}`} title={L("无序列表", "Bullet List")} onClick={() => editor.chain().focus().toggleBulletList().run()}>{L("列表", "List")}</button>
          <button type="button" className={`tiptap-tb-btn${editor.isActive("orderedList") ? " is-active" : ""}`} title={L("有序列表", "Ordered List")} onClick={() => editor.chain().focus().toggleOrderedList().run()}>1.</button>
          <button type="button" className={`tiptap-tb-btn${editor.isActive("taskList") ? " is-active" : ""}`} title={L("待办勾选框", "Task List")} onClick={() => editor.chain().focus().toggleTaskList().run()}><UiIcon name="check-circle" size={12} /><span>{L("待办", "Task")}</span></button>
          <span className="tiptap-tb-sep" />
          <button type="button" className={`tiptap-tb-btn${editor.isActive("blockquote") ? " is-active" : ""}`} title={L("引用块", "Quote")} onClick={() => editor.chain().focus().toggleBlockquote().run()}>{L("引用", "Quote")}</button>
          <button type="button" className={`tiptap-tb-btn${editor.isActive("codeBlock") ? " is-active" : ""}`} title={L("代码块", "Code Block")} onClick={() => editor.chain().focus().toggleCodeBlock().run()}>{L("代码块", "Code")}</button>
          <button type="button" className="tiptap-tb-btn" title={L("分割线", "Divider")} onClick={() => editor.chain().focus().setHorizontalRule().run()}>—</button>
          <span className="tiptap-tb-sep" />
          <button type="button" className="tiptap-tb-btn" title={L("插入 3×3 表格", "Insert Table")} onClick={() => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}>{L("表格", "Table")}</button>
          {inTable && (
            <>
              <button type="button" className="tiptap-tb-btn" title={L("下方加行", "Add Row")} onClick={() => editor.chain().focus().addRowAfter().run()}>+{L("行", "Row")}</button>
              <button type="button" className="tiptap-tb-btn" title={L("右侧加列", "Add Col")} onClick={() => editor.chain().focus().addColumnAfter().run()}>+{L("列", "Col")}</button>
              <button type="button" className="tiptap-tb-btn" title={L("删除表格", "Delete Table")} onClick={() => editor.chain().focus().deleteTable().run()}>{L("删表", "Del")}</button>
            </>
          )}
          <span className="tiptap-tb-sep" />
          <button type="button" className="tiptap-tb-btn" title={L("撤销 (Ctrl+Z)", "Undo")} disabled={!editor.can().undo()} onClick={() => editor.chain().focus().undo().run()}><UiIcon name="rotate-ccw" size={12} /></button>
          <button type="button" className="tiptap-tb-btn" title={L("重做 (Ctrl+Y)", "Redo")} disabled={!editor.can().redo()} onClick={() => editor.chain().focus().redo().run()}><UiIcon name="refresh" size={12} /></button>
          <span className="kernel-status-pill mono" style={{ marginLeft: "auto" }}>Tiptap</span>
        </div>
      )}
      <div
        className="tiptap-scroll"
        onContextMenu={(e) => {
          e.preventDefault();
          setCtxMenu({ open: true, x: e.clientX, y: e.clientY });
        }}
      >
        <EditorContent editor={editor} className="tiptap-editor-content" />
      </div>
      <EditorContextMenu open={ctxMenu.open} x={ctxMenu.x} y={ctxMenu.y} items={menuItems} onClose={() => setCtxMenu((p) => ({ ...p, open: false }))} testId="tiptap-context-menu" />
    </div>
  );
}
