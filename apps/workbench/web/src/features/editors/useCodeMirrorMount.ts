/**
 * CodeMirror 6 挂载与变量自动补全 Hook（迁自 WorkbenchEditorModal.tsx，U10）。
 */
import { useCallback, useEffect, type MutableRefObject } from "react";
import { EditorState } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  syntaxHighlighting,
} from "@codemirror/language";
import { autocompletion, completionKeymap, type CompletionContext } from "@codemirror/autocomplete";
import { searchKeymap } from "@codemirror/search";
import type { Topology } from "../../types.ts";
import {
  calciteEditorTheme,
  calciteHighlight,
  languageExtension,
  type EditorTab,
} from "./editor-modal-types.ts";

export function useCodeMirrorMount(params: {
  open: boolean;
  enabled: boolean;
  codeMarkdownEnabled: boolean;
  lineNumbers: boolean;
  codeFolding: boolean;
  wordWrap: boolean;
  variableAutocomplete: boolean;
  tabSize: number;
  fontSize: number;
  newFileOpen: boolean;
  isCodeTab: boolean;
  activeTab: EditorTab | null;
  topology: Topology | null;
  L: (zh: string, en: string) => string;
  hostRef: MutableRefObject<HTMLDivElement | null>;
  viewRef: MutableRefObject<EditorView | null>;
  saveRef: MutableRefObject<(() => Promise<void>) | null>;
  setTabs: (updater: (prev: EditorTab[]) => EditorTab[]) => void;
}) {
  const {
    open,
    enabled,
    codeMarkdownEnabled,
    lineNumbers: showLineNumbers,
    codeFolding,
    wordWrap,
    variableAutocomplete,
    tabSize,
    fontSize,
    newFileOpen,
    isCodeTab,
    activeTab,
    topology,
    L,
    hostRef,
    viewRef,
    saveRef,
    setTabs,
  } = params;

  const variableCompletion = useCallback(
    (context: CompletionContext) => {
      const match = context.matchBefore(/\{\{[a-zA-Z0-9_.-]*/);
      if (!match || !topology) return null;
      const options: Array<{ label: string; type: string; detail: string }> = [];
      for (const node of Object.values(topology.nodes)) {
        if (node.lifecycle !== "active") continue;
        const label = String(node.overrides.label ?? node.uid);
        options.push({
          label: `{{${node.uid}.output}}`,
          type: "variable",
          detail: L(`${label} 主输出`, `${label} main output`),
        });
        for (const port of node.overrides.ports?.outputs ?? []) {
          options.push({
            label: `{{${node.uid}.${port.id}}}`,
            type: "property",
            detail: `${label} · ${port.label} (${port.dataType})`,
          });
        }
      }
      for (const key of Object.keys(topology.blackboard ?? {})) {
        options.push({
          label: `{{blackboard.${key}}}`,
          type: "constant",
          detail: L("共享黑板", "Shared Variable"),
        });
      }
      return { from: match.from, options };
    },
    [L, topology],
  );

  useEffect(() => {
    if (!open || !enabled || !codeMarkdownEnabled || newFileOpen || !isCodeTab || !activeTab || activeTab.loading || !hostRef.current) {
      return;
    }
    viewRef.current?.destroy();
    const targetId = activeTab.id;
    const state = EditorState.create({
      doc: activeTab.content,
      extensions: [
        ...(showLineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : []),
        highlightActiveLine(),
        history(),
        drawSelection(),
        ...(codeFolding ? [foldGutter()] : []),
        bracketMatching(),
        syntaxHighlighting(calciteHighlight),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        languageExtension(activeTab.language),
        ...(variableAutocomplete ? [autocompletion({ override: [variableCompletion] })] : []),
        ...(wordWrap ? [EditorView.lineWrapping] : []),
        EditorState.tabSize.of(tabSize),
        calciteEditorTheme,
        EditorView.theme({ "&": { fontSize: `${fontSize}px` } }),
        EditorState.readOnly.of(Boolean(activeTab.readonly)),
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              void saveRef.current?.();
              return true;
            },
          },
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
          ...foldKeymap,
          ...completionKeymap,
          ...searchKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const nextDoc = update.state.doc.toString();
            setTabs((prev) => prev.map((t) => (t.id === targetId ? { ...t, content: nextDoc } : t)));
          }
        }),
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    open,
    enabled,
    codeMarkdownEnabled,
    showLineNumbers,
    codeFolding,
    wordWrap,
    variableAutocomplete,
    tabSize,
    fontSize,
    newFileOpen,
    isCodeTab,
    activeTab?.id,
    activeTab?.language,
    activeTab?.readonly,
    activeTab?.loading,
    activeTab?.docRevision,
  ]);
}
