/**
 * Unified `Ctrl+P` Quick Open & `>` Command Palette Modal (`UnifiedQuickOpenModal`).
 *
 * Supports workspace files (`file` & `file:line`), `:line` Go-to-Line with live `editorBufferStore`
 * preview, `@symbol` Open-LSP symbol jump, workspace graphs, installed Calcite Apps, and `>` commands.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { WorkspaceFileItem, WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { UiIcon, type UiIconName } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import type { GraphSummary, Topology } from "../../types.ts";
import { getCanvasBreakpointsSnapshot } from "../../units/canvas/view/canvas-debug-logic.ts";
import { DOCK_PRESET_DESCRIPTORS, type CalciteDockPreset } from "./dock-layout-helpers.ts";
import { editorBufferStore, makeEditorBufferKey } from "./editor-buffer-store.ts";
import { extractBufferLinePreview, parseQuickOpenQuery, resolveQuickOpenSymbolIcon } from "./editor-tab-context-menu.ts";
import { rankFuzzyItems } from "./line-diff.ts";
import { buildQuickOpenCanvasNodeItems, parseQuickOpenNodeQuery } from "./round5-ux-helpers.ts";
import "../../styles/05-features/calcite-dockview.css";

export { parseQuickOpenQuery };

export interface UnifiedCommandItem {
  id: string; label: string; labelEn?: string; category?: string;
  shortcut?: string; icon?: UiIconName; run: () => void | Promise<void>;
}

export interface QuickOpenAppEntry {
  appId: string; name: string; description?: string; uiEntry?: string;
}

export interface UnifiedQuickOpenModalProps {
  open: boolean;
  initialMode?: "files" | "commands" | "line" | "symbols" | "nodes";
  client: WorkspaceIdeClient;
  activeFilePath?: string;
  activeMountAlias?: string;
  topology?: Topology | null;
  graphs?: readonly GraphSummary[];
  apps?: readonly QuickOpenAppEntry[];
  commands?: readonly UnifiedCommandItem[];
  recentFilePaths?: readonly string[];
  onSelectFile: (path: string, line?: number) => void;
  onSplitSelectFile?: (path: string, line?: number) => void;
  onSelectGraph?: (graphId: string) => void;
  onSplitSelectGraph?: (graphId: string) => void;
  onSelectNode?: (nodeUid: string) => void;
  onSelectApp?: (app: QuickOpenAppEntry) => void;
  onApplyDockPreset?: (preset: CalciteDockPreset) => void;
  onClose: () => void;
}

interface QuickOpenSymbolItem {
  name: string; kind: string; line: number; column: number; endLine: number; containerName?: string;
}

type PaletteEntry =
  | { kind: "file"; id: string; title: string; subtitle: string; icon: UiIconName; path: string; line?: number; badge?: string }
  | { kind: "line"; id: string; title: string; subtitle: string; icon: UiIconName; path: string; line: number; badge?: string }
  | { kind: "symbol"; id: string; title: string; subtitle: string; icon: UiIconName; path: string; line: number; badge: string }
  | { kind: "node"; id: string; title: string; subtitle: string; icon: UiIconName; nodeUid: string; badge: string; hasBreakpoint?: boolean; searchText: string }
  | { kind: "graph"; id: string; title: string; subtitle: string; icon: UiIconName; graphId: string; badge: string }
  | { kind: "app"; id: string; title: string; subtitle: string; icon: UiIconName; app: QuickOpenAppEntry; badge: string }
  | { kind: "command"; id: string; title: string; subtitle: string; icon: UiIconName; shortcut?: string; run: () => void | Promise<void> };

function highlightIndices(text: string, indices: readonly number[]): ReactNode {
  if (indices.length === 0) return text;
  const set = new Set(indices);
  const parts: ReactNode[] = [];
  let buf = "";
  let inMatch = false;
  const flush = (key: number) => {
    if (!buf) return;
    parts.push(inMatch ? <span key={key} className="ide-quick-open-hl">{buf}</span> : <span key={key}>{buf}</span>);
    buf = "";
  };
  for (let i = 0; i < text.length; i++) {
    const matched = set.has(i);
    if (matched !== inMatch) { flush(i); inMatch = matched; }
    buf += text[i]!;
  }
  flush(text.length);
  return parts;
}

export function UnifiedQuickOpenModal(props: UnifiedQuickOpenModalProps) {
  const {
    open, initialMode = "files", client, activeFilePath, activeMountAlias = "workspace", topology,
    graphs = [], apps = [], commands = [], recentFilePaths = [],
    onSelectFile, onSplitSelectFile, onSelectGraph, onSplitSelectGraph, onSelectNode, onSelectApp, onApplyDockPreset, onClose,
  } = props;
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);

  const [rawInput, setRawInput] = useState("");
  const [files, setFiles] = useState<WorkspaceFileItem[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [symbols, setSymbols] = useState<QuickOpenSymbolItem[]>([]);
  const [loadingSymbols, setLoadingSymbols] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const nodeParsed = useMemo(() => parseQuickOpenNodeQuery(rawInput), [rawInput]);
  const parsed = useMemo(() => (nodeParsed ? null : parseQuickOpenQuery(rawInput)), [nodeParsed, rawInput]);
  const isNodeMode = Boolean(nodeParsed);
  const isCommandMode = parsed?.mode === "commands";
  const isLineMode = parsed?.mode === "line";
  const isSymbolMode = parsed?.mode === "symbols";
  const isFileMode = parsed?.mode === "files";
  const fileQuery = parsed?.mode === "files" ? parsed.query : "";
  const fileTargetLine = parsed?.mode === "files" ? parsed.line : undefined;

  useEffect(() => {
    if (!open) return;
    setRawInput(
      initialMode === "commands" ? "> " : initialMode === "line" ? ":" : initialMode === "symbols" ? "@" : initialMode === "nodes" ? "#" : "",
    );
    setActiveIndex(0);
    setLoadError(null);
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [open, initialMode]);

  useEffect(() => {
    if (!open || !isFileMode) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      setLoadingFiles(true);
      setLoadError(null);
      try {
        const res = await client.listFiles({ ...(fileQuery ? { q: fileQuery } : {}), limit: 200 });
        if (!cancelled) setFiles(res.files);
      } catch (err) {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoadingFiles(false);
      }
    }, fileQuery ? 120 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [open, isFileMode, fileQuery, client]);

  const activeBufferContent =
    open && activeFilePath && (isLineMode || isSymbolMode)
      ? editorBufferStore.get(makeEditorBufferKey(activeMountAlias, activeFilePath))?.content
      : undefined;

  useEffect(() => {
    if (!open || !isSymbolMode) return;
    if (!activeFilePath) { setSymbols([]); setLoadingSymbols(false); setLoadError(null); return; }
    let cancelled = false;
    setLoadingSymbols(true);
    setLoadError(null);
    void client.lspSymbols({ path: activeFilePath, ...(activeBufferContent !== undefined ? { content: activeBufferContent } : {}) })
      .then((res) => { if (!cancelled) setSymbols(Array.isArray(res.symbols) ? res.symbols : []); })
      .catch((err) => { if (!cancelled) { setSymbols([]); setLoadError(err instanceof Error ? err.message : String(err)); } })
      .finally(() => { if (!cancelled) setLoadingSymbols(false); });
    return () => { cancelled = true; };
  }, [open, isSymbolMode, activeFilePath, activeBufferContent, client]);

  const canvasNodeEntries = useMemo<PaletteEntry[]>(() => {
    if (!open || !topology) return [];
    const bps = getCanvasBreakpointsSnapshot(topology.id).breakpoints;
    return buildQuickOpenCanvasNodeItems(topology, bps).map((n) => ({
      kind: "node",
      id: `node:${n.uid}`,
      title: n.label,
      subtitle: `${n.uid} · ${n.kind}`,
      icon: "workflow",
      nodeUid: n.uid,
      badge: n.kind,
      hasBreakpoint: n.hasBreakpoint,
      searchText: n.searchText,
    }));
  }, [open, topology]);

  const rankedEntries = useMemo(() => {
    if (nodeParsed) {
      return rankFuzzyItems(canvasNodeEntries, nodeParsed.query, (e) => (e.kind === "node" ? e.searchText : `${e.title} ${e.subtitle}`), 100);
    }
    if (!parsed) return [];
    if (parsed.mode === "commands") {
      const presetCommands: PaletteEntry[] = onApplyDockPreset
        ? DOCK_PRESET_DESCRIPTORS.map((preset) => ({
            kind: "command", id: `dock-preset:${preset.id}`,
            title: L(`布局预设：${preset.labelZh}`, `Dock Preset: ${preset.labelEn}`),
            subtitle: L(preset.descZh, preset.descEn), icon: "layout", run: () => onApplyDockPreset(preset.id),
          }))
        : [];
      const userCommands: PaletteEntry[] = commands.map((cmd) => ({
        kind: "command", id: `cmd:${cmd.id}`, title: cmd.labelEn ? L(cmd.label, cmd.labelEn) : cmd.label,
        subtitle: cmd.category ?? L("命令", "Command"), icon: cmd.icon ?? "terminal",
        ...(cmd.shortcut ? { shortcut: cmd.shortcut } : {}), run: cmd.run,
      }));
      return rankFuzzyItems([...userCommands, ...presetCommands], parsed.query, (e) => `${e.title} ${e.subtitle}`, 80);
    }

    if (parsed.mode === "line") {
      if (!activeFilePath) return [];
      const preview = extractBufferLinePreview(activeBufferContent, parsed.line);
      if (parsed.line !== null) {
        const jumpLine = preview ? preview.targetLine : parsed.line;
        const item: PaletteEntry = {
          kind: "line", id: `goto-line:${jumpLine}`,
          title: L(`跳转到第 ${jumpLine} 行`, `Go to Line ${jumpLine}`),
          subtitle: preview ? (preview.lineText || L("(空行)", "(empty line)")) : activeFilePath,
          icon: "compass", path: activeFilePath, line: jumpLine,
          badge: preview ? `L${jumpLine}/${preview.totalLines}` : `L${jumpLine}`,
        };
        return [{ item, score: 1, indices: [] }];
      }
      if (parsed.rawDigits === "") {
        const item: PaletteEntry = {
          kind: "line", id: "goto-line:hint",
          title: L(`输入行号跳转 · ${activeFilePath}`, `Go to Line · ${activeFilePath}`),
          subtitle: preview
            ? L(`共 ${preview.totalLines} 行 — L1: ${preview.lineText || "(空行)"}`, `${preview.totalLines} lines — L1: ${preview.lineText || "(empty)"}`)
            : L("输入正整数行号，例如 :42", "Enter a line number, e.g. :42"),
          icon: "compass", path: activeFilePath, line: 1,
          badge: preview ? `1-${preview.totalLines}` : ":line",
        };
        return [{ item, score: 1, indices: [] }];
      }
      return [];
    }

    if (parsed.mode === "symbols") {
      if (!activeFilePath) return [];
      const symEntries: PaletteEntry[] = symbols.map((sym, idx) => ({
        kind: "symbol", id: `sym:${sym.name}:${sym.line}:${sym.column}:${idx}`, title: sym.name,
        subtitle: sym.containerName ? `${sym.containerName} · L${sym.line}` : `L${sym.line} · ${activeFilePath}`,
        icon: resolveQuickOpenSymbolIcon(sym.kind), path: activeFilePath, line: sym.line, badge: sym.kind,
      }));
      return rankFuzzyItems(symEntries, parsed.query, (e) => `${e.title} ${e.subtitle} ${"badge" in e && e.badge ? e.badge : ""}`, 100);
    }

    const seenPaths = new Set<string>();
    const combined: PaletteEntry[] = [];
    const lineTag = fileTargetLine ? `L${fileTargetLine}` : undefined;

    for (const recent of recentFilePaths) {
      const norm = recent.replace(/\\/g, "/");
      seenPaths.add(norm);
      combined.push({
        kind: "file", id: `file:${norm}`, title: norm.slice(norm.lastIndexOf("/") + 1) || norm, subtitle: norm,
        icon: "file-text", path: norm, ...(fileTargetLine ? { line: fileTargetLine } : {}),
        badge: lineTag ? `${L("最近", "Recent")} · ${lineTag}` : L("最近", "Recent"),
      });
    }

    for (const f of files) {
      const norm = f.path.replace(/\\/g, "/");
      if (seenPaths.has(norm)) continue;
      seenPaths.add(norm);
      combined.push({
        kind: "file", id: `file:${norm}`, title: f.name || norm.slice(norm.lastIndexOf("/") + 1), subtitle: norm,
        icon: /\.(ts|tsx|js|jsx|py|json)$/i.test(norm) ? "code" : "file-text",
        path: norm, ...(fileTargetLine ? { line: fileTargetLine } : {}), ...(lineTag ? { badge: lineTag } : {}),
      });
    }

    if (!fileTargetLine && onSelectGraph) {
      for (const g of graphs) {
        combined.push({
          kind: "graph", id: `graph:${g.graphId}`, title: g.name, subtitle: `${g.graphId} · v${g.version}`,
          icon: "workflow", graphId: g.graphId, badge: L("产线", "Graph"),
        });
      }
    }

    if (!fileTargetLine && onSelectApp) {
      for (const app of apps) {
        combined.push({
          kind: "app", id: `app:${app.appId}`, title: app.name, subtitle: app.description || app.appId,
          icon: "box", app, badge: L("应用", "App"),
        });
      }
    }

    if (!fileTargetLine && canvasNodeEntries.length > 0) {
      combined.push(...canvasNodeEntries);
    }

    return rankFuzzyItems(combined, parsed.query, (e) => (e.kind === "file" ? e.subtitle : e.kind === "node" ? e.searchText : `${e.title} ${e.subtitle}`), 100);
  }, [nodeParsed, parsed, canvasNodeEntries, activeFilePath, activeBufferContent, symbols, onApplyDockPreset, commands, fileTargetLine, recentFilePaths, files, graphs, apps, onSelectGraph, onSelectApp, L]);

  useEffect(() => { setActiveIndex(0); }, [rawInput, rankedEntries.length]);

  const executeEntry = useCallback(
    (entry: PaletteEntry | undefined, openInSplit = false) => {
      if (!entry) return;
      onClose();
      if (entry.kind === "file" || entry.kind === "line" || entry.kind === "symbol") {
        if (openInSplit && onSplitSelectFile) onSplitSelectFile(entry.path, entry.line);
        else onSelectFile(entry.path, entry.line);
      } else if (entry.kind === "graph") {
        if (openInSplit && onSplitSelectGraph) onSplitSelectGraph(entry.graphId);
        else onSelectGraph?.(entry.graphId);
      } else if (entry.kind === "node") {
        onSelectNode?.(entry.nodeUid);
        window.dispatchEvent(new CustomEvent("calcite:focus-node", { detail: { nodeUid: entry.nodeUid } }));
      } else if (entry.kind === "app") {
        onSelectApp?.(entry.app);
      } else {
        void entry.run();
      }
    },
    [onClose, onSelectFile, onSplitSelectFile, onSelectGraph, onSplitSelectGraph, onSelectNode, onSelectApp],
  );

  if (!open) return null;

  const modeIcon: UiIconName = isCommandMode ? "terminal" : isNodeMode ? "workflow" : isSymbolMode ? "braces" : isLineMode ? "compass" : "search";
  const emptyText = isCommandMode
    ? L("没有匹配的命令", "No matching commands")
    : isNodeMode
      ? (!topology ? L("当前未加载画布产线，无法检索 #节点", "Open a pipeline graph first to search #nodes") : L("当前画布没有匹配的节点", "No matching nodes in active canvas"))
      : isLineMode
        ? (!activeFilePath ? L("当前未打开工作区文件，无法按行跳转", "Open a workspace file first to jump to a line") : L("请输入有效行号，例如 :42", "Enter a valid line number, e.g. :42"))
        : isSymbolMode
          ? (!activeFilePath ? L("当前未打开工作区文件，无法检索 @符号", "Open a workspace file first to search @symbols") : L("当前文件没有匹配的符号", "No matching symbols in active file"))
          : L("没有匹配的文件、节点、产线或应用", "No matching files, nodes, graphs, or apps");

  return (
    <div
      className="ide-quick-open-backdrop"
      data-testid="ide-quick-open-modal"
      role="dialog"
      aria-modal="true"
      aria-label={L("快速打开与命令面板", "Quick Open & Command Palette")}
      onMouseDown={(ev) => { if (ev.target === ev.currentTarget) onClose(); }}
    >
      <div className="ide-quick-open-card">
        <div className="ide-quick-open-input-wrap">
          <UiIcon name={modeIcon} size={15} />
          <input
            ref={inputRef}
            type="text"
            className="ide-quick-open-input"
            data-testid="ide-quick-open-input"
            value={rawInput}
            onChange={(ev) => setRawInput(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.nativeEvent.isComposing || ev.keyCode === 229) return;
              if (ev.key === "Escape") { ev.preventDefault(); onClose(); return; }
              if (ev.key === "ArrowDown") { ev.preventDefault(); setActiveIndex((idx) => (rankedEntries.length === 0 ? 0 : (idx + 1) % rankedEntries.length)); return; }
              if (ev.key === "ArrowUp") { ev.preventDefault(); setActiveIndex((idx) => (rankedEntries.length === 0 ? 0 : (idx - 1 + rankedEntries.length) % rankedEntries.length)); return; }
              if (ev.key === "Enter") { ev.preventDefault(); executeEntry(rankedEntries[activeIndex]?.item, ev.altKey); }
            }}
            placeholder={L("搜索文件 (file:行号)、#节点、:行号、@符号 或 > 命令...", "Search files (file:line), #node, :line, @symbol, or > commands...")}
          />
          <button
            type="button"
            className="ide-btn-chip"
            data-testid="ide-quick-open-mode-toggle"
            onClick={() => { setRawInput(isCommandMode ? (parsed?.query ?? "") : `> ${isFileMode ? fileQuery : ""}`); inputRef.current?.focus(); }}
          >
            {isCommandMode ? L("文件模式", "Files") : L("命令 >", "Commands >")}
          </button>
        </div>

        {loadError && !isCommandMode && !isLineMode && !isNodeMode && (
          <div className="ide-error-strip" data-testid="ide-quick-open-error">
            <UiIcon name="alert-circle" size={13} />
            <span>{loadError}</span>
          </div>
        )}

        <div className="ide-quick-open-list" data-testid="ide-quick-open-list" role="listbox">
          {((loadingFiles && isFileMode) || (loadingSymbols && isSymbolMode)) && rankedEntries.length === 0 ? (
            <div className="ide-sidebar-meta">
              {isSymbolMode ? L("正在解析当前文件符号...", "Loading symbols for active file...") : L("正在索引工作区文件...", "Indexing workspace files...")}
            </div>
          ) : rankedEntries.length === 0 ? (
            <div className="ide-sidebar-meta" data-testid="ide-quick-open-empty">{emptyText}</div>
          ) : (
            rankedEntries.map(({ item, indices }, idx) => {
              const isActive = idx === activeIndex;
              const canSplit = (item.kind === "file" && Boolean(onSplitSelectFile)) || (item.kind === "graph" && Boolean(onSplitSelectGraph));
              return (
                <div
                  key={item.id} role="option" aria-selected={isActive} tabIndex={-1}
                  className={`ide-quick-open-item${isActive ? " active" : ""}`}
                  data-testid="ide-quick-open-item"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => executeEntry(item, false)}
                >
                  <span className="ide-quick-open-item-left">
                    <UiIcon name={item.icon} size={13} />
                    <span>{item.kind === "file" ? item.title : highlightIndices(item.title, indices.filter((i) => i < item.title.length))}</span>
                    <span className="ide-quick-open-sub">{item.kind === "file" ? highlightIndices(item.subtitle, indices) : item.subtitle}</span>
                  </span>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5, flex: "none" }}>
                    {item.kind === "node" && item.hasBreakpoint && (
                      <span className="ide-count-pill" data-testid="ide-quick-open-bp-badge" style={{ color: "var(--red)", borderColor: "var(--red)" }}>BP</span>
                    )}
                    {item.kind === "command" && item.shortcut ? (
                      <span className="ide-kbd">{item.shortcut}</span>
                    ) : "badge" in item && item.badge ? (
                      <span className="ide-count-pill">{item.badge}</span>
                    ) : null}
                    {canSplit && (
                      <button
                        type="button"
                        className="ide-icon-btn"
                        data-testid="ide-quick-open-split-btn"
                        title={L("分屏打开 (Alt+Enter)", "Open in Split View (Alt+Enter)")}
                        aria-label={L("分屏打开", "Open in Split View")}
                        onClick={(e) => { e.stopPropagation(); executeEntry(item, true); }}
                      >
                        <UiIcon name="split" size={12} />
                      </button>
                    )}
                  </span>
                </div>
              );
            })
          )}
        </div>

        <footer className="ide-quick-open-foot">
          <span>
            {isCommandMode ? L("命令与停靠预设", "Command Palette")
              : isNodeMode ? L(`共 ${rankedEntries.length} 个画布节点 (#node)`, `${rankedEntries.length} canvas node(s) (#node)`)
              : isLineMode ? L("行号跳转 (:line)", "Go to Line (:line)")
              : isSymbolMode ? L(`共 ${rankedEntries.length} 个符号 (@symbol)`, `${rankedEntries.length} symbol(s) (@symbol)`)
              : L(`共 ${rankedEntries.length} 个结果`, `${rankedEntries.length} result(s)`)}
          </span>
          <span>{L("#节点 · :行号 · @符号 · >命令 · Alt+Enter 分屏", "#node · :line · @symbol · >cmd · Alt+Enter Split")}</span>
        </footer>
      </div>
    </div>
  );
}
