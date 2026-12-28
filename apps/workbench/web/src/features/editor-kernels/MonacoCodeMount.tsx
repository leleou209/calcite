/**
 * VS Code Monaco Code Editor Mount (`MonacoCodeMount`).
 *
 * Wraps the genuine offline Monaco Editor kernel with:
 * - Minimap, Multi-Cursor, VS Code Find/Replace, Bracket Pair Colorization, Folding, Command Palette (`F1`);
 * - Zero-teardown completion/save/hover/definition ref bridges (topology & LSP updates never recreate editor);
 * - Live Open LSP diagnostic squiggles (`setModelMarkers`);
 * - Clean graceful fallback when Web Workers are unavailable (e.g. headless DOM tests).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type * as Monaco from "monaco-editor";
import type { LspDiagnosticItem } from "../../api/workspace-ide-client.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { EditorContextMenu, type EditorContextMenuItem } from "./EditorContextMenu.tsx";
import { dispatchAssistantPrompt } from "./editor-ai-events.ts";
import { loadMonacoKernel, MONACO_FONT_FAMILY, syncMonacoCalciteTheme } from "./monaco-kernel.ts";

export interface MonacoCursorMetrics {
  line: number;
  column: number;
  startLine: number;
  endLine: number;
  selectedText: string;
  wordAtCursor?: string;
  lineCount: number;
}

export interface MonacoCompletionCandidate {
  label: string;
  kind?: string;
  detail?: string;
  insertText?: string;
}

export interface MonacoCodeMountProps {
  path: string;
  value: string;
  language: string;
  readOnly: boolean;
  tabSize: number;
  insertSpaces: boolean;
  wordWrap: boolean;
  fontSize: number;
  showMinimap?: boolean;
  disableHeavyFeatures: boolean;
  diagnostics: readonly LspDiagnosticItem[];
  targetLine?: number;
  targetNonce?: number;
  externalSync?: { content: string; rev: number };
  onChange: (nextValue: string) => void;
  onCursorChange: (metrics: MonacoCursorMetrics) => void;
  onSave: () => void;
  onLspHover: () => void;
  onLspDefinition: () => void;
  onLspReferences?: () => void;
  onLspRename?: () => void;
  onToggleOutline?: () => void;
  onSendToAssistant?: () => void;
  onRequestHover?: (req: { line: number; column: number; content: string }) => Promise<string | null>;
  onRequestDefinition?: (req: { line: number; column: number; content: string }) => Promise<{ path: string; line: number; column: number } | null>;
  onRequestCompletions?: (req: {
    line: number;
    column: number;
    lineTextBefore: string;
    content: string;
  }) => Promise<MonacoCompletionCandidate[]>;
}

function mapCompletionKind(monaco: typeof Monaco, kind?: string): Monaco.languages.CompletionItemKind {
  switch ((kind ?? "").toLowerCase()) {
    case "function":
    case "method":
      return monaco.languages.CompletionItemKind.Function;
    case "variable":
      return monaco.languages.CompletionItemKind.Variable;
    case "constant":
      return monaco.languages.CompletionItemKind.Constant;
    case "property":
    case "field":
      return monaco.languages.CompletionItemKind.Property;
    case "class":
      return monaco.languages.CompletionItemKind.Class;
    case "interface":
      return monaco.languages.CompletionItemKind.Interface;
    case "keyword":
      return monaco.languages.CompletionItemKind.Keyword;
    case "module":
      return monaco.languages.CompletionItemKind.Module;
    default:
      return monaco.languages.CompletionItemKind.Text;
  }
}

function readEditorMetrics(editor: Monaco.editor.IStandaloneCodeEditor): MonacoCursorMetrics {
  const model = editor.getModel();
  const sel = editor.getSelection();
  const pos = editor.getPosition();
  const line = pos?.lineNumber ?? 1;
  const column = pos?.column ?? 1;
  const startLine = sel?.startLineNumber ?? line;
  const endLine = sel?.endLineNumber ?? line;
  const selectedText = model && sel && !sel.isEmpty() ? model.getValueInRange(sel) : "";
  const wordAtCursor = pos ? model?.getWordAtPosition(pos)?.word ?? "" : "";
  return { line, column, startLine, endLine, selectedText, wordAtCursor, lineCount: model?.getLineCount() ?? 1 };
}

export function MonacoCodeMount(props: MonacoCodeMountProps) {
  const {
    path, value, language, readOnly, tabSize, insertSpaces, wordWrap, fontSize, showMinimap = true,
    disableHeavyFeatures, diagnostics, targetLine, targetNonce, externalSync,
    onChange, onCursorChange, onSave, onLspHover, onLspDefinition, onLspReferences, onLspRename, onToggleOutline, onSendToAssistant,
    onRequestHover, onRequestDefinition, onRequestCompletions,
  } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const monacoRef = useRef<typeof Monaco | null>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelRef = useRef<Monaco.editor.ITextModel | null>(null);
  const suppressChangeRef = useRef(false);
  const lastExternalRevRef = useRef<number | null>(null);
  const pendingEmitsRef = useRef<string[]>([]);
  const initialValueRef = useRef(value);
  initialValueRef.current = value;

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onCursorRef = useRef(onCursorChange);
  onCursorRef.current = onCursorChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const onHoverRef = useRef(onLspHover);
  onHoverRef.current = onLspHover;
  const onDefRef = useRef(onLspDefinition);
  onDefRef.current = onLspDefinition;
  const onRefsRef = useRef(onLspReferences);
  onRefsRef.current = onLspReferences;
  const onRenameRef = useRef(onLspRename);
  onRenameRef.current = onLspRename;
  const onOutlineRef = useRef(onToggleOutline);
  onOutlineRef.current = onToggleOutline;
  const onSendAiRef = useRef(onSendToAssistant);
  onSendAiRef.current = onSendToAssistant;
  const hoverReqRef = useRef(onRequestHover);
  hoverReqRef.current = onRequestHover;
  const defReqRef = useRef(onRequestDefinition);
  defReqRef.current = onRequestDefinition;
  const completionRef = useRef(onRequestCompletions);
  completionRef.current = onRequestCompletions;

  const [fallbackMode, setFallbackMode] = useState(false);
  const [wideEnoughForMinimap, setWideEnoughForMinimap] = useState(true);
  const [ctxMenu, setCtxMenu] = useState<{ open: boolean; x: number; y: number }>({ open: false, x: 0, y: 0 });
  const effectiveMinimap = showMinimap && !disableHeavyFeatures && wideEnoughForMinimap;
  const effectiveMinimapRef = useRef(effectiveMinimap);
  effectiveMinimapRef.current = effectiveMinimap;

  // Mount Monaco once per path/language/heavy-feature tier (never torn down by completions/topology!)
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (typeof Worker === "undefined") {
      setFallbackMode(true);
      return;
    }
    let disposed = false;
    let completionDisp: Monaco.IDisposable | null = null;
    let hoverDisp: Monaco.IDisposable | null = null;
    let defDisp: Monaco.IDisposable | null = null;
    let resizeObs: ResizeObserver | null = null;

    void loadMonacoKernel()
      .then((monaco) => {
        if (disposed || !hostRef.current) return;
        monacoRef.current = monaco;
        const themeName = syncMonacoCalciteTheme(monaco);
        const effLang = disableHeavyFeatures ? "plaintext" : language;
        const model = monaco.editor.createModel(initialValueRef.current, effLang);
        model.updateOptions({ tabSize, insertSpaces });
        modelRef.current = model;

        const editor = monaco.editor.create(hostRef.current, {
          model,
          theme: themeName,
          readOnly,
          contextmenu: false,
          fontSize,
          lineHeight: Math.round(fontSize * 1.6),
          fontFamily: MONACO_FONT_FAMILY,
          fontLigatures: true,
          mouseWheelZoom: true,
          tabSize,
          insertSpaces,
          wordWrap: wordWrap ? "on" : "off",
          automaticLayout: true,
          minimap: {
            enabled: effectiveMinimapRef.current && hostRef.current.clientWidth >= 680,
            side: "right",
            size: "proportional",
            maxColumn: 80,
            scale: 1,
            renderCharacters: false,
            showSlider: "mouseover",
          },
          bracketPairColorization: { enabled: !disableHeavyFeatures },
          folding: !disableHeavyFeatures,
          smoothScrolling: true,
          cursorBlinking: "smooth",
          cursorSmoothCaretAnimation: "on",
          multiCursorModifier: "alt",
          renderLineHighlight: "all",
          scrollBeyondLastLine: false,
          padding: { top: 10, bottom: 16 },
          scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
        });
        editorRef.current = editor;
        editor.onContextMenu((e) => {
          e.event.preventDefault();
          e.event.stopPropagation();
          setCtxMenu({ open: true, x: e.event.posx, y: e.event.posy });
        });

        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => onSaveRef.current());
        editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyK, () => onHoverRef.current());
        editor.addCommand(monaco.KeyCode.F12, () => onDefRef.current());
        editor.addCommand(monaco.KeyMod.Shift | monaco.KeyCode.F12, () => onRefsRef.current?.());
        editor.addCommand(monaco.KeyCode.F2, () => onRenameRef.current?.());
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyO, () => onOutlineRef.current?.());

        editor.onDidChangeModelContent(() => {
          if (suppressChangeRef.current) return;
          const nextVal = model.getValue();
          pendingEmitsRef.current.push(nextVal);
          if (pendingEmitsRef.current.length > 32) pendingEmitsRef.current.shift();
          onChangeRef.current(nextVal); onCursorRef.current(readEditorMetrics(editor));
        });
        editor.onDidChangeCursorSelection(() => {
          onCursorRef.current(readEditorMetrics(editor));
        });

        if (!disableHeavyFeatures) {
          completionDisp = monaco.languages.registerCompletionItemProvider(effLang, {
            triggerCharacters: effLang === "markdown" || effLang === "plaintext" ? ["{", "$", "#"] : ["{", ".", "$"],
            provideCompletionItems: async (m, position) => {
              if (m !== modelRef.current || !completionRef.current) return { suggestions: [] };
              const lineTextBefore = m.getLineContent(position.lineNumber).slice(0, position.column - 1);
              const items = await completionRef.current({
                line: position.lineNumber,
                column: position.column,
                lineTextBefore,
                content: m.getValue(),
              });
              const varMatch = /\{\{[a-zA-Z0-9_.-]*$/.exec(lineTextBefore);
              const word = m.getWordUntilPosition(position);
              const range = varMatch
                ? {
                    startLineNumber: position.lineNumber,
                    endLineNumber: position.lineNumber,
                    startColumn: position.column - varMatch[0].length,
                    endColumn: position.column,
                  }
                : {
                    startLineNumber: position.lineNumber,
                    endLineNumber: position.lineNumber,
                    startColumn: word.startColumn,
                    endColumn: word.endColumn,
                  };
              return {
                suggestions: items.map((it) => ({
                  label: it.label,
                  kind: mapCompletionKind(monaco, it.kind),
                  insertText: it.insertText ?? it.label,
                  ...(it.detail ? { detail: it.detail } : {}),
                  range,
                })),
              };
            },
          });
          hoverDisp = monaco.languages.registerHoverProvider(effLang, {
            provideHover: async (m, position) => {
              if (m !== modelRef.current || !hoverReqRef.current) return null;
              const text = await hoverReqRef.current({ line: position.lineNumber, column: position.column, content: m.getValue() });
              return text ? { contents: [{ value: text }] } : null;
            },
          });
          defDisp = monaco.languages.registerDefinitionProvider(effLang, {
            provideDefinition: async (m, position) => {
              if (m !== modelRef.current || !defReqRef.current) return null;
              const loc = await defReqRef.current({ line: position.lineNumber, column: position.column, content: m.getValue() });
              if (!loc) return null;
              return { uri: m.uri, range: { startLineNumber: loc.line, startColumn: loc.column, endLineNumber: loc.line, endColumn: loc.column } };
            },
          });
        }

        if (typeof ResizeObserver !== "undefined") {
          setWideEnoughForMinimap(hostRef.current.clientWidth >= 680);
          resizeObs = new ResizeObserver((entries) => {
            const w = entries[0]?.contentRect.width ?? hostRef.current?.clientWidth ?? 800;
            setWideEnoughForMinimap(w >= 680);
            editor.layout();
          });
          resizeObs.observe(hostRef.current);
        }

        onCursorRef.current(readEditorMetrics(editor));
        if (targetLine && targetLine > 0) {
          const safeLn = Math.max(1, Math.min(model.getLineCount(), Math.floor(targetLine)));
          editor.revealLineInCenter(safeLn);
          editor.setPosition({ lineNumber: safeLn, column: 1 });
        }
      })
      .catch(() => {
        if (!disposed) setFallbackMode(true);
      });

    return () => {
      disposed = true;
      resizeObs?.disconnect();
      completionDisp?.dispose();
      hoverDisp?.dispose();
      defDisp?.dispose();
      try { editorRef.current?.setModel(null); } catch (err) { console.debug("[MonacoCodeMount] setModel(null) skipped:", err); }
      try { editorRef.current?.dispose(); } catch (err) { console.debug("[MonacoCodeMount] dispose skipped:", err); }
      editorRef.current = null;
      modelRef.current?.dispose();
      modelRef.current = null;
    };
  }, [path, language, disableHeavyFeatures]);

  // Live option updates without tearing down editor state
  useEffect(() => {
    editorRef.current?.updateOptions({
      readOnly,
      fontSize,
      lineHeight: Math.round(fontSize * 1.6),
      wordWrap: wordWrap ? "on" : "off",
      minimap: { enabled: effectiveMinimap },
    });
    modelRef.current?.updateOptions({ tabSize, insertSpaces });
  }, [readOnly, fontSize, wordWrap, tabSize, insertSpaces, effectiveMinimap]);

  // External content sync (e.g. from Markdown WYSIWYG or CSV Table)
  useEffect(() => {
    if (!externalSync || externalSync.rev === lastExternalRevRef.current) return;
    lastExternalRevRef.current = externalSync.rev;
    const model = modelRef.current;
    if (!model || model.getValue() === externalSync.content) return;
    pendingEmitsRef.current.length = 0;
    suppressChangeRef.current = true;
    try {
      model.setValue(externalSync.content);
    } finally {
      suppressChangeRef.current = false;
    }
  }, [externalSync]);

  // Sync external `value` updates (disk auto-reload, conflict reload, AI insert, external markSaved)
  useEffect(() => {
    const emitIdx = pendingEmitsRef.current.indexOf(value);
    if (emitIdx >= 0) { pendingEmitsRef.current.splice(0, emitIdx + 1); return; }
    pendingEmitsRef.current.length = 0;
    const model = modelRef.current;
    if (!model || suppressChangeRef.current || value === model.getValue()) return;
    const editor = editorRef.current;
    const prevPos = editor?.getPosition() ?? null;
    suppressChangeRef.current = true;
    try {
      const needsEolReset = (model.getEOL() === "\r\n") !== value.includes("\r\n");
      if (needsEolReset) model.setValue(value);
      else model.pushEditOperations([], [{ range: model.getFullModelRange(), text: value }], () => null);
      if (prevPos && editor) {
        const lineNumber = Math.min(prevPos.lineNumber, model.getLineCount());
        editor.setPosition({ lineNumber, column: Math.min(prevPos.column, model.getLineMaxColumn(lineNumber)) });
      }
    } finally {
      suppressChangeRef.current = false;
    }
  }, [value]);

  // Jump to line on targetLine/targetNonce changes
  useEffect(() => {
    const editor = editorRef.current;
    const model = modelRef.current;
    if (!editor || !model || !targetLine || targetLine <= 0) return;
    const safeLn = Math.max(1, Math.min(model.getLineCount(), Math.floor(targetLine)));
    editor.revealLineInCenter(safeLn);
    editor.setPosition({ lineNumber: safeLn, column: 1 });
    editor.focus();
  }, [targetLine, targetNonce]);

  // Live Open LSP diagnostic squiggles in Monaco
  useEffect(() => {
    const monaco = monacoRef.current;
    const model = modelRef.current;
    if (!monaco || !model) return;
    const markers: Monaco.editor.IMarkerData[] = diagnostics.map((d) => {
      const ln = Math.max(1, Math.min(model.getLineCount(), d.line || 1));
      const col = Math.max(1, d.column || 1);
      return {
        severity:
          d.severity === "error"
            ? monaco.MarkerSeverity.Error
            : d.severity === "warn"
              ? monaco.MarkerSeverity.Warning
              : monaco.MarkerSeverity.Info,
        message: d.message,
        startLineNumber: ln,
        startColumn: col,
        endLineNumber: ln,
        endColumn: Math.min(model.getLineMaxColumn(ln), col + 8),
        ...(d.code ? { code: d.code } : {}),
      };
    });
    monaco.editor.setModelMarkers(model, "calcite-lsp", markers);
  }, [diagnostics]);

  const menuItems = useMemo<EditorContextMenuItem[]>(() => {
    const runAction = (id: string) => {
      const ed = editorRef.current;
      if (!ed) return;
      ed.focus();
      ed.trigger("calcite-ctx", id, null);
    };
    const copySel = () => {
      const ed = editorRef.current;
      const m = ed?.getModel();
      const sel = ed?.getSelection();
      if (!ed || !m || !sel) return;
      const txt = sel.isEmpty() ? m.getLineContent(sel.positionLineNumber) : m.getValueInRange(sel);
      void navigator.clipboard?.writeText(txt).catch((err) => console.debug("[MonacoCodeMount] copy failed:", err));
    };
    const cutSel = () => {
      const ed = editorRef.current;
      const m = ed?.getModel();
      const sel = ed?.getSelection();
      if (!ed || !m || !sel || readOnly || sel.isEmpty()) return;
      const txt = m.getValueInRange(sel);
      void navigator.clipboard?.writeText(txt).catch((err) => console.debug("[MonacoCodeMount] cut failed:", err));
      ed.executeEdits("calcite-ctx", [{ range: sel, text: "", forceMoveMarkers: true }]);
      ed.focus();
    };
    const pasteAt = () => {
      const ed = editorRef.current;
      const sel = ed?.getSelection();
      if (!ed || !sel || readOnly) return;
      void navigator.clipboard?.readText().then((txt) => {
        if (!txt) return;
        ed.executeEdits("calcite-ctx", [{ range: sel, text: txt, forceMoveMarkers: true }]);
        ed.focus();
      }).catch((err) => console.debug("[MonacoCodeMount] paste failed:", err));
    };
    const selectAll = () => {
      const ed = editorRef.current;
      const m = ed?.getModel();
      if (!ed || !m) return;
      ed.setSelection(m.getFullModelRange());
      ed.focus();
    };
    const getSnippet = () => {
      const ed = editorRef.current;
      const m = ed?.getModel();
      const sel = ed?.getSelection();
      if (!m) return { range: "", text: "" };
      if (sel && !sel.isEmpty()) {
        return { range: `L${sel.startLineNumber}-L${sel.endLineNumber}`, text: m.getValueInRange(sel).slice(0, 2400) };
      }
      const line = sel?.positionLineNumber ?? 1;
      const start = Math.max(1, line - 15);
      const end = Math.min(m.getLineCount(), line + 15);
      return { range: `L${start}-L${end}`, text: m.getValueInRange({ startLineNumber: start, startColumn: 1, endLineNumber: end, endColumn: m.getLineMaxColumn(end) }).slice(0, 2400) };
    };
    const sendAiAction = (zhAction: string, enAction: string) => {
      const { range, text } = getSnippet();
      dispatchAssistantPrompt(`${L(zhAction, enAction)}（${path} ${range}）：\n\`\`\`${language}\n${text}\n\`\`\``);
    };
    const hasSel = Boolean(editorRef.current?.getSelection() && !editorRef.current.getSelection()!.isEmpty());
    return [
      ...(onSendAiRef.current ? [{ id: "send-ai", label: L("发给 AI 助手", "Send to AI Assistant"), icon: "sparkles" as const, accent: true, onSelect: () => onSendAiRef.current?.() }] : []),
      { id: "ai-explain", label: L("AI 解释此代码", "AI: Explain Code"), icon: "sparkles", accent: true, onSelect: () => sendAiAction("请解释以下代码的逻辑与边界条件", "Please explain the logic and edge cases of this code") },
      { id: "ai-fix", label: L("AI 修复 / 优化问题", "AI: Fix or Optimize"), icon: "wand", onSelect: () => sendAiAction("请排查并修复以下代码的潜在 Bug 或 LSP 报错", "Please diagnose and fix bugs or LSP diagnostics in this code") },
      { id: "ai-refactor", label: L("AI 重构并补测试", "AI: Refactor & Add Tests"), icon: "flask", onSelect: () => sendAiAction("请给出以下代码的重构方案并补充关键单元测试", "Please propose a refactor and unit tests for this code") },
      { kind: "separator", id: "sep-ai" },
      { id: "lsp-def", label: L("跳至定义", "Go to Definition"), icon: "compass", shortcut: "F12", disabled: disableHeavyFeatures, onSelect: () => onDefRef.current() },
      { id: "lsp-refs", label: L("查找所有引用", "Find All References"), icon: "search", shortcut: "Shift+F12", disabled: disableHeavyFeatures || !onRefsRef.current, onSelect: () => onRefsRef.current?.() },
      { id: "lsp-rename", label: L("跨文件重命名符号", "Rename Symbol"), icon: "edit", shortcut: "F2", disabled: readOnly || disableHeavyFeatures || !onRenameRef.current, onSelect: () => onRenameRef.current?.() },
      { id: "lsp-outline", label: L("符号大纲", "Document Symbols"), icon: "layers", shortcut: "Ctrl+Shift+O", disabled: disableHeavyFeatures || !onOutlineRef.current, onSelect: () => onOutlineRef.current?.() },
      { id: "lsp-hover", label: L("类型悬停", "Type Hover"), icon: "info", shortcut: "Alt+K", disabled: disableHeavyFeatures, onSelect: () => onHoverRef.current() },
      { kind: "separator", id: "sep-1" },
      { id: "cut", label: L("剪切", "Cut"), icon: "minus", shortcut: "Ctrl+X", disabled: readOnly || !hasSel, onSelect: cutSel },
      { id: "copy", label: L("复制", "Copy"), icon: "copy", shortcut: "Ctrl+C", onSelect: copySel },
      { id: "paste", label: L("粘贴", "Paste"), icon: "clipboard", shortcut: "Ctrl+V", disabled: readOnly, onSelect: pasteAt },
      { id: "select-all", label: L("全选", "Select All"), icon: "check", shortcut: "Ctrl+A", onSelect: selectAll },
      { kind: "separator", id: "sep-2" },
      { id: "change-all", label: L("修改所有匹配项", "Change All Occurrences"), icon: "edit", shortcut: "Ctrl+F2", disabled: readOnly, onSelect: () => runAction("editor.action.changeAll") },
      { id: "find-replace", label: L("查找与替换", "Find & Replace"), icon: "search", shortcut: "Ctrl+H", onSelect: () => runAction("editor.action.startFindReplaceAction") },
      { id: "comment", label: L("切换行注释", "Toggle Line Comment"), icon: "code", shortcut: "Ctrl+/", disabled: readOnly, onSelect: () => runAction("editor.action.commentLine") },
      { id: "format", label: L("格式化文档", "Format Document"), icon: "sliders", shortcut: "Shift+Alt+F", disabled: readOnly || disableHeavyFeatures, onSelect: () => runAction("editor.action.formatDocument") },
      { kind: "separator", id: "sep-3" },
      { id: "palette", label: L("命令面板", "Command Palette"), icon: "terminal", shortcut: "F1", onSelect: () => runAction("editor.action.quickCommand") },
    ];
  }, [L, readOnly, disableHeavyFeatures, ctxMenu.open]);

  if (fallbackMode) {
    return <textarea className="ide-monaco-fallback mono" data-testid="ide-codemirror-host" value={value} readOnly={readOnly} onChange={(e) => onChange(e.target.value)} onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "s") { e.preventDefault(); onSaveRef.current(); } }} />;
  }

  return (
    <>
      <div ref={hostRef} className="ide-monaco-host ide-codemirror-host" data-testid="ide-codemirror-host" data-editor-kernel="monaco" />
      <EditorContextMenu open={ctxMenu.open} x={ctxMenu.x} y={ctxMenu.y} items={menuItems} onClose={() => setCtxMenu((p) => ({ ...p, open: false }))} testId="monaco-context-menu" />
    </>
  );
}
