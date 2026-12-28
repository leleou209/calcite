/**
 * Wave F1 · 代码符号大纲（Outline）、查找所有引用（References）与安全跨文件重命名（Rename）轻量面板。
 * 抽离自 CodeDocumentSurface.tsx 以严格守住 520 行上限。
 */
import { useCallback, useMemo, useState, type MutableRefObject } from "react";
import type { WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { UiIcon } from "../../components/icons.tsx";
import type { MonacoCursorMetrics } from "../editor-kernels/MonacoCodeMount.tsx";
import { editorBufferStore } from "./editor-buffer-store.ts";

export function useCodeLspActions(opts: {
  path: string;
  client: WorkspaceIdeClient;
  disableLsp: boolean;
  effectiveReadonly: boolean;
  cursorRef: MutableRefObject<MonacoCursorMetrics>;
  contentRef: MutableRefObject<string>;
  L: (zh: string, en: string) => string;
  onJumpLine: (line: number) => void;
  onOpenFileAtLine?: (path: string, line: number) => void;
  onFileSaved?: (path: string) => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}) {
  const { path, client, disableLsp, effectiveReadonly, cursorRef, contentRef, L, onJumpLine, onOpenFileAtLine, onFileSaved, onNotify } = opts;
  const [hoverInfo, setHoverInfo] = useState<{ contents: string; line: number } | null>(null);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [symbols, setSymbols] = useState<LspSymbolView[]>([]);
  const [references, setReferences] = useState<LspReferenceView[] | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [lspBusy, setLspBusy] = useState(false);

  const handleLspHover = useCallback(async () => {
    if (disableLsp) return;
    const pos = cursorRef.current;
    setLspBusy(true);
    try {
      const res = await client.lspHover({ path, line: pos.line, column: pos.column, content: contentRef.current });
      if (res.hover?.contents) setHoverInfo({ contents: res.hover.contents, line: pos.line });
      else { setHoverInfo(null); onNotify?.(L("当前位置暂无悬停信息", "No hover info at cursor"), "info"); }
    } catch (err) { onNotify?.(err instanceof Error ? err.message : String(err), "warn"); }
    finally { setLspBusy(false); }
  }, [L, client, contentRef, cursorRef, disableLsp, onNotify, path]);

  const handleLspDefinition = useCallback(async () => {
    if (disableLsp) return;
    const pos = cursorRef.current;
    setLspBusy(true);
    try {
      const first = (await client.lspDefinition({ path, line: pos.line, column: pos.column, content: contentRef.current })).locations[0];
      if (!first) { onNotify?.(L("未找到符号定义", "No definition found at cursor"), "info"); return; }
      const normTarget = first.path.replace(/\\/g, "/");
      if (normTarget === path.replace(/\\/g, "/")) onJumpLine(first.line);
      else onOpenFileAtLine?.(normTarget, first.line);
    } catch (err) { onNotify?.(err instanceof Error ? err.message : String(err), "warn"); }
    finally { setLspBusy(false); }
  }, [L, client, contentRef, cursorRef, disableLsp, onJumpLine, onNotify, onOpenFileAtLine, path]);

  const handleToggleOutline = useCallback(async () => {
    if (disableLsp) return;
    if (outlineOpen) { setOutlineOpen(false); return; }
    setOutlineOpen(true);
    setLspBusy(true);
    try { setSymbols((await client.lspSymbols({ path, content: contentRef.current })).symbols ?? []); }
    catch { setSymbols([]); }
    finally { setLspBusy(false); }
  }, [client, contentRef, disableLsp, outlineOpen, path]);

  const handleLspReferences = useCallback(async () => {
    if (disableLsp) return;
    const pos = cursorRef.current;
    setLspBusy(true);
    try {
      const refs = (await client.lspReferences({ path, line: pos.line, column: pos.column, content: contentRef.current })).references ?? [];
      if (refs.length === 0) { setReferences(null); onNotify?.(L("未找到工作区引用", "No references found"), "info"); }
      else setReferences(refs);
    } catch (err) { onNotify?.(err instanceof Error ? err.message : String(err), "warn"); }
    finally { setLspBusy(false); }
  }, [L, client, contentRef, cursorRef, disableLsp, onNotify, path]);

  const handleConfirmRename = useCallback(async (newName: string) => {
    if (disableLsp || effectiveReadonly) return;
    const pos = cursorRef.current;
    setLspBusy(true);
    try {
      const res = await client.lspRename({ path, line: pos.line, column: pos.column, newName, content: contentRef.current, apply: true });
      setRenameOpen(false);
      if (res.appliedFiles.length > 0) {
        editorBufferStore.notifyFilesChanged(res.appliedFiles);
        onFileSaved?.(path);
        onNotify?.(L(`已跨文件安全重命名为 ${newName}（更新 ${res.appliedFiles.length} 个文件）`, `Renamed to ${newName} across ${res.appliedFiles.length} file(s)`), "success");
      } else {
        onNotify?.(L("未匹配到可重命名的引用位置", "No rename locations found"), "info");
      }
    } catch (err) { onNotify?.(err instanceof Error ? err.message : String(err), "error"); }
    finally { setLspBusy(false); }
  }, [L, client, contentRef, cursorRef, disableLsp, effectiveReadonly, onFileSaved, onNotify, path]);

  return {
    hoverInfo, setHoverInfo, outlineOpen, setOutlineOpen, symbols, references, setReferences,
    renameOpen, setRenameOpen, lspBusy,
    handleLspHover, handleLspDefinition, handleToggleOutline, handleLspReferences, handleConfirmRename,
  };
}

export interface LspSymbolView {
  name: string;
  kind: string;
  line: number;
  column: number;
  endLine: number;
  containerName?: string;
}

export interface LspReferenceView {
  path: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  preview?: string;
}

export function CodeOutlinePanel({
  symbols,
  loading,
  L,
  onJumpLine,
  onClose,
}: {
  symbols: readonly LspSymbolView[];
  loading: boolean;
  L: (zh: string, en: string) => string;
  onJumpLine: (line: number) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return symbols;
    return symbols.filter(
      (s) => s.name.toLowerCase().includes(q) || (s.containerName ?? "").toLowerCase().includes(q),
    );
  }, [symbols, query]);

  return (
    <div className="ide-lsp-hover-card" data-testid="ide-code-outline-panel" style={{ maxHeight: 260, overflow: "hidden", display: "flex", flexDirection: "column" }}>
      <div className="ide-lsp-hover-head">
        <span>{L(`代码符号大纲 (${symbols.length})`, `Document Symbols (${symbols.length})`)}</span>
        <button type="button" className="ide-icon-btn" onClick={onClose}>
          <UiIcon name="close" size={11} />
        </button>
      </div>
      <div style={{ padding: "4px 8px", borderBottom: "1px solid var(--border)" }}>
        <input
          type="text"
          className="ide-input"
          data-testid="ide-code-outline-filter"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={L("筛选函数、类、接口或标题…", "Filter functions, classes, interfaces…")}
          style={{ width: "100%", fontSize: 11 }}
        />
      </div>
      <div style={{ overflowY: "auto", maxHeight: 185, display: "flex", flexDirection: "column" }}>
        {loading ? (
          <div style={{ padding: 10, fontSize: 11, color: "var(--muted)" }}>{L("正在解析符号…", "Loading symbols…")}</div>
        ) : filtered.length === 0 ? (
          <div style={{ padding: 10, fontSize: 11, color: "var(--muted)" }}>{L("当前文件未提取到匹配符号", "No matching symbols")}</div>
        ) : (
          filtered.slice(0, 80).map((s, idx) => (
            <button
              key={`${s.name}:${s.line}:${idx}`}
              type="button"
              className="ide-lsp-diag-row"
              data-testid="ide-code-outline-item"
              onClick={() => onJumpLine(s.line)}
            >
              <span className="ide-problem-main">
                <span className="ide-count-pill">{s.kind.slice(0, 8)}</span>
                <span className="mono">{s.containerName ? `${s.containerName}.${s.name}` : s.name}</span>
              </span>
              <span className="ide-problem-loc">Ln {s.line}</span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}

export function CodeReferencesStrip({
  references,
  L,
  onOpenLocation,
  onClose,
}: {
  references: readonly LspReferenceView[];
  L: (zh: string, en: string) => string;
  onOpenLocation: (path: string, line: number) => void;
  onClose: () => void;
}) {
  return (
    <div className="ide-lsp-diag-strip" data-testid="ide-lsp-references-strip">
      <div className="ide-lsp-hover-head" style={{ padding: "4px 10px" }}>
        <span>{L(`全项目引用 (${references.length})`, `Workspace References (${references.length})`)}</span>
        <button type="button" className="ide-icon-btn" onClick={onClose}>
          <UiIcon name="close" size={11} />
        </button>
      </div>
      {references.map((ref, idx) => (
        <button
          key={`${ref.path}:${ref.line}:${ref.column}:${idx}`}
          type="button"
          className="ide-lsp-diag-row"
          data-testid="ide-lsp-reference-item"
          onClick={() => onOpenLocation(ref.path, ref.line)}
        >
          <span className="ide-problem-main">
            <UiIcon name="compass" size={11} />
            <span className="ide-problem-msg mono">{ref.preview || `${ref.path}:${ref.line}`}</span>
          </span>
          <span className="ide-problem-loc">{ref.path}:{ref.line}</span>
        </button>
      ))}
    </div>
  );
}

export function CodeRenameBar({
  initialName,
  busy,
  L,
  onConfirm,
  onCancel,
}: {
  initialName: string;
  busy: boolean;
  L: (zh: string, en: string) => string;
  onConfirm: (newName: string) => void;
  onCancel: () => void;
}) {
  const [val, setVal] = useState(initialName);
  return (
    <div className="ide-large-file-banner" data-testid="ide-lsp-rename-bar">
      <div className="ide-large-file-banner-main">
        <UiIcon name="edit" size={13} />
        <span>{L("跨文件重命名符号：", "Rename symbol across workspace:")}</span>
        <input
          type="text"
          autoFocus
          className="ide-input mono"
          data-testid="ide-lsp-rename-input"
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter" && val.trim()) onConfirm(val.trim());
            if (e.key === "Escape") onCancel();
          }}
          style={{ width: 180, fontSize: 11.5 }}
        />
      </div>
      <div className="ide-editor-toolbar">
        <button
          type="button"
          className="ide-btn-chip solid"
          data-testid="ide-lsp-rename-confirm"
          disabled={busy || !val.trim()}
          onClick={() => onConfirm(val.trim())}
        >
          <span>{busy ? L("应用中…", "Applying…") : L("应用重命名", "Apply Rename")}</span>
        </button>
        <button type="button" className="ide-btn-chip" onClick={onCancel}>
          <span>{L("取消", "Cancel")}</span>
        </button>
      </div>
    </div>
  );
}
