/**
 * VS Code Monaco Diff Editor Mount (`MonacoDiffMount`).
 *
 * Provides authentic VS Code Side-by-Side & Inline Unified diffing with full 45+ language
 * syntax highlighting, collapsible unchanged regions (`hideUnchangedRegions`), and dynamic Calcite theming.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type * as Monaco from "monaco-editor";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { EditorContextMenu, type EditorContextMenuItem } from "./EditorContextMenu.tsx";
import { dispatchAssistantPrompt } from "./editor-ai-events.ts";
import { detectMonacoLanguage, loadMonacoKernel, MONACO_DEFAULT_FONT_SIZE, MONACO_DEFAULT_LINE_HEIGHT, MONACO_FONT_FAMILY, syncMonacoCalciteTheme } from "./monaco-kernel.ts";

export interface MonacoDiffMountProps {
  path: string;
  original: string;
  modified: string;
  mode: "split" | "unified";
  changesOnly: boolean;
}

export function MonacoDiffMount(props: MonacoDiffMountProps) {
  const { path, original, modified, mode, changesOnly } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const diffRef = useRef<Monaco.editor.IStandaloneDiffEditor | null>(null);
  const origModelRef = useRef<Monaco.editor.ITextModel | null>(null);
  const modModelRef = useRef<Monaco.editor.ITextModel | null>(null);
  const [fallback, setFallback] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ open: boolean; x: number; y: number }>({ open: false, x: 0, y: 0 });

  const language = detectMonacoLanguage(path);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (typeof Worker === "undefined") {
      setFallback(true);
      return;
    }
    let disposed = false;
    let resizeObs: ResizeObserver | null = null;

    void loadMonacoKernel()
      .then((monaco) => {
        if (disposed || !hostRef.current) return;
        const themeName = syncMonacoCalciteTheme(monaco);
        const origModel = monaco.editor.createModel(original, language);
        const modModel = monaco.editor.createModel(modified, language);
        origModelRef.current = origModel;
        modModelRef.current = modModel;

        const diffEditor = monaco.editor.createDiffEditor(hostRef.current, {
          theme: themeName,
          readOnly: true,
          originalEditable: false,
          renderGutterMenu: false,
          contextmenu: false,
          automaticLayout: true,
          renderSideBySide: mode === "split",
          hideUnchangedRegions: { enabled: changesOnly },
          scrollBeyondLastLine: false,
          minimap: { enabled: false },
          fontSize: MONACO_DEFAULT_FONT_SIZE,
          lineHeight: MONACO_DEFAULT_LINE_HEIGHT,
          fontFamily: MONACO_FONT_FAMILY,
          fontLigatures: true,
        });
        diffEditor.setModel({ original: origModel, modified: modModel });
        diffRef.current = diffEditor;
        const bindCtx = (ed: Monaco.editor.IStandaloneCodeEditor) => {
          ed.onContextMenu((e) => {
            e.event.preventDefault();
            e.event.stopPropagation();
            setCtxMenu({ open: true, x: e.event.posx, y: e.event.posy });
          });
        };
        bindCtx(diffEditor.getOriginalEditor());
        bindCtx(diffEditor.getModifiedEditor());

        if (typeof ResizeObserver !== "undefined") {
          resizeObs = new ResizeObserver(() => diffEditor.layout());
          resizeObs.observe(hostRef.current);
        }
      })
      .catch(() => {
        if (!disposed) setFallback(true);
      });

    return () => {
      disposed = true;
      resizeObs?.disconnect();
      try { diffRef.current?.setModel(null); } catch (err) { console.debug("[MonacoDiffMount] setModel(null) skipped:", err); }
      try { diffRef.current?.dispose(); } catch (err) { console.debug("[MonacoDiffMount] dispose skipped:", err); }
      diffRef.current = null;
      origModelRef.current?.dispose();
      origModelRef.current = null;
      modModelRef.current?.dispose();
      modModelRef.current = null;
    };
  }, [path, language]);

  useEffect(() => {
    if (origModelRef.current && origModelRef.current.getValue() !== original) {
      origModelRef.current.setValue(original);
    }
    if (modModelRef.current && modModelRef.current.getValue() !== modified) {
      modModelRef.current.setValue(modified);
    }
  }, [original, modified]);

  useEffect(() => {
    diffRef.current?.updateOptions({
      renderSideBySide: mode === "split",
      hideUnchangedRegions: { enabled: changesOnly },
    });
  }, [mode, changesOnly]);

  const menuItems = useMemo<EditorContextMenuItem[]>(() => {
    const activeEd = () => diffRef.current?.getModifiedEditor() ?? diffRef.current?.getOriginalEditor();
    return [
      {
        id: "ai-review-diff",
        label: L("AI 审查此文件 Diff", "AI: Review This Diff"),
        icon: "sparkles",
        accent: true,
        onSelect: () =>
          dispatchAssistantPrompt(
            L(
              `请重点审查文件 \`${path}\` 的本次改动，指出潜在 Bug、回归风险和可精简之处。`,
              `Please review the diff for \`${path}\` and highlight bugs, regressions, or improvements.`,
            ),
          ),
      },
      {
        id: "ai-commit-msg",
        label: L("AI 生成提交信息", "AI: Draft Commit Message"),
        icon: "git-branch",
        onSelect: () =>
          dispatchAssistantPrompt(
            L(
              `请根据文件 \`${path}\` 的 Diff 改动生成一条规范的 Conventional Commit 提交说明（标题 + 要点）。`,
              `Draft a concise Conventional Commit message summarizing the diff in \`${path}\`.`,
            ),
          ),
      },
      { kind: "separator", id: "sep-ai" },
      {
        id: "copy",
        label: L("复制选中内容", "Copy Selection"),
        icon: "copy",
        shortcut: "Ctrl+C",
        onSelect: () => {
          const ed = activeEd();
          const m = ed?.getModel();
          const sel = ed?.getSelection();
          if (!m || !sel) return;
          const txt = sel.isEmpty() ? m.getLineContent(sel.positionLineNumber) : m.getValueInRange(sel);
          void navigator.clipboard?.writeText(txt).catch((err) => console.debug("[MonacoDiffMount] copy failed:", err));
        },
      },
      { id: "find", label: L("在对比中查找", "Find in Diff"), icon: "search", shortcut: "Ctrl+F", onSelect: () => activeEd()?.trigger("calcite-ctx", "actions.find", null) },
      { kind: "separator", id: "sep-1" },
      { id: "palette", label: L("命令面板", "Command Palette"), icon: "terminal", shortcut: "F1", onSelect: () => activeEd()?.trigger("calcite-ctx", "editor.action.quickCommand", null) },
    ];
  }, [L]);

  if (fallback) {
    return (
      <pre className="ide-monaco-diff-fallback mono">
        {`--- ${path}\n+++ ${path}\n${modified.slice(0, 4000)}`}
      </pre>
    );
  }

  return (
    <>
      <div
        ref={hostRef}
        className="ide-monaco-diff-host"
        data-testid={mode === "split" ? "ide-diff-split-body" : "ide-diff-unified-body"}
        data-editor-kernel="monaco-diff"
      />
      <EditorContextMenu open={ctxMenu.open} x={ctxMenu.x} y={ctxMenu.y} items={menuItems} onClose={() => setCtxMenu((p) => ({ ...p, open: false }))} testId="monaco-diff-context-menu" />
    </>
  );
}
