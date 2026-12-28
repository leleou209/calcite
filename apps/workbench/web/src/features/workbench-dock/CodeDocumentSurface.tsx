/**
 * Unified VS Code Monaco Editor Document Handler (`builtin:code-editor`) with Open-Standard LSP.
 *
 * Powered by the offline Monaco Editor kernel (`MonacoCodeMount`): 45+ syntax languages,
 * Minimap, Multi-Cursor, Find/Replace, Bracket Pair Colorization, Folding, and Command Palette (`F1`),
 * wired directly to Calcite's Open LSP (`Alt+K` Hover, `F12` Go-to-Definition, `Ctrl+Space` Completions,
 * live diagnostic squiggles), Large-File Safety Guard, and AI Selection Action Bar.
 */
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import type { LspDiagnosticItem, WorkspaceEditorConfig, WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { DEFAULT_TEXT_READ_BYTES, EXPANDED_TEXT_READ_BYTES, evaluateLargeFileGuard, formatGuardByteSize } from "../../lib/large-file-guard.ts";
import { buildResourceUri, workbenchKernel } from "../../shell/workbench-kernel.ts";
import type { Topology } from "../../types.ts";
import { detectMonacoLanguage } from "../editor-kernels/monaco-language.ts";
import type { MonacoCompletionCandidate, MonacoCursorMetrics } from "../editor-kernels/MonacoCodeMount.tsx";
import { attachWindowSaveShortcut, makeEditorBufferKey } from "./editor-buffer-store.ts";
import { CodeOutlinePanel, CodeReferencesStrip, CodeRenameBar, useCodeLspActions } from "./CodeLspToolsPanels.tsx";
import { useCodeDocumentBuffer } from "./useCodeDocumentBuffer.ts";
import "../../styles/05-features/calcite-dockview.css";

const LazyMonacoCodeMount = lazy(() =>
  import("../editor-kernels/MonacoCodeMount.tsx").then((m) => ({ default: m.MonacoCodeMount })),
);

export interface CodeSelectionPayload { filePath: string; startLine: number; endLine: number; text: string }
export interface CodeInsertFilePayload { path: string; contentExcerpt: string }

export interface CodeDocumentSurfaceProps {
  path: string;
  mountAlias?: string;
  initialContent?: string;
  readonly?: boolean;
  targetLine?: number;
  targetNonce?: number;
  client: WorkspaceIdeClient;
  transport?: DaemonTransport;
  editorConfig?: Partial<WorkspaceEditorConfig>;
  topology?: Topology | null;
  fontSize?: number;
  onDirtyChange?: (dirty: boolean) => void;
  onContentChange?: (nextContent: string) => void;
  onCursorMetricsChange?: (metrics: MonacoCursorMetrics) => void;
  suppressContextPublish?: boolean;
  externalSync?: { content: string; rev: number };
  onFileSaved?: (path: string) => void;
  onOpenFileAtLine?: (path: string, line: number) => void;
  onOpenDiffForFile?: (path: string) => void;
  onSendSelectionToAssistant?: (payload: CodeSelectionPayload) => void;
  onInsertFileToCanvas?: (payload: CodeInsertFilePayload) => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

const INIT_CURSOR: MonacoCursorMetrics = { line: 1, column: 1, startLine: 1, endLine: 1, selectedText: "", wordAtCursor: "", lineCount: 1 };

export function CodeDocumentSurface(props: CodeDocumentSurfaceProps) {
  const {
    path, mountAlias = "workspace", initialContent, readonly = false, targetLine, targetNonce,
    client, transport, editorConfig, topology, fontSize = 14, onDirtyChange, onContentChange, onCursorMetricsChange,
    suppressContextPublish = false, externalSync, onFileSaved,
    onOpenFileAtLine, onOpenDiffForFile, onSendSelectionToAssistant, onInsertFileToCanvas, onNotify,
  } = props;

  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const language = detectMonacoLanguage(path);
  const tabSize = Math.max(2, Math.min(8, editorConfig?.tabSize ?? 2));
  const wordWrap = (editorConfig?.wordWrap ?? "on") === "on";
  const insertSpaces = editorConfig?.insertSpaces ?? true;

  const docKey = makeEditorBufferKey(mountAlias, path);
  const [expandedDocKey, setExpandedDocKey] = useState<string | null>(null);
  const [cursor, setCursor] = useState<MonacoCursorMetrics>(INIT_CURSOR);
  const [lspDiagnostics, setLspDiagnostics] = useState<LspDiagnosticItem[]>([]);
  const [lspProvider, setLspProvider] = useState("");
  const [diagDrawerOpen, setDiagDrawerOpen] = useState(false);
  const [showMinimap, setShowMinimap] = useState(true);
  const [liveFontSize, setLiveFontSize] = useState(fontSize);
  const [internalJump, setInternalJump] = useState<{ line: number; nonce: number } | null>(null);
  useEffect(() => { setLiveFontSize(fontSize); }, [fontSize]);
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;
  const onCursorMetricsRef = useRef(onCursorMetricsChange);
  onCursorMetricsRef.current = onCursorMetricsChange;
  const handleCursorChange = useCallback((m: MonacoCursorMetrics) => { setCursor(m); onCursorMetricsRef.current?.(m); }, []);

  const readLimitBytes = expandedDocKey === docKey ? EXPANDED_TEXT_READ_BYTES : DEFAULT_TEXT_READ_BYTES;
  const buf = useCodeDocumentBuffer({
    path, mountAlias, initialContent, maxBytes: readLimitBytes, expandedDocKey,
    effectiveReadonly: readonly,
    client, transport, externalSync, cursorRef, L, onDirtyChange, onContentChange, onFileSaved, onNotify,
  });
  const { content, setContent, savedContent, fileMeta, diskConflict, loading, saving, error, autoSaveEnabled, toggleAutoSave, contentRef, handleSave, resolveDiskConflict } = buf;
  const guard = useMemo(
    () => evaluateLargeFileGuard({ content, sizeBytes: fileMeta.sizeBytes, truncated: fileMeta.truncated }),
    [content, fileMeta.sizeBytes, fileMeta.truncated],
  );
  const effectiveReadonly = readonly || guard.forceReadonly;
  const effectiveWordWrap = wordWrap && !guard.disableWordWrap;
  const dirty = !guard.forceReadonly && content !== savedContent;
  const surfaceRef = useRef<HTMLElement | null>(null);
  const saveShortcutRef = useRef(() => { if (dirty) void handleSave(); });
  saveShortcutRef.current = () => { if (dirty) void handleSave(); };
  useEffect(() => attachWindowSaveShortcut(() => surfaceRef.current, () => !effectiveReadonly, () => saveShortcutRef.current()), [effectiveReadonly]);
  const onDirtyRef = useRef(onDirtyChange);
  onDirtyRef.current = onDirtyChange;
  useEffect(() => { onDirtyRef.current?.(dirty); }, [dirty]);

  const {
    hoverInfo, setHoverInfo, outlineOpen, setOutlineOpen, symbols, references, setReferences,
    renameOpen, setRenameOpen, lspBusy,
    handleLspHover, handleLspDefinition, handleToggleOutline, handleLspReferences, handleConfirmRename,
  } = useCodeLspActions({
    path, client, disableLsp: guard.disableLsp, effectiveReadonly, cursorRef, contentRef, L,
    onJumpLine: (line) => setInternalJump((p) => ({ line, nonce: (p?.nonce ?? 0) + 1 })),
    onOpenFileAtLine, onFileSaved, onNotify,
  });

  const completionSource = useCallback(
    async (req: { line: number; column: number; lineTextBefore: string; content: string }): Promise<MonacoCompletionCandidate[]> => {
      if (guard.disableLsp) return [];
      if (/\{\{[a-zA-Z0-9_.-]*$/.test(req.lineTextBefore) && topology) {
        const options: MonacoCompletionCandidate[] = [];
        for (const node of Object.values(topology.nodes)) {
          if (node.lifecycle !== "active") continue;
          const label = String(node.overrides.label ?? node.uid);
          options.push({ label: `{{${node.uid}.output}}`, kind: "variable", detail: L(`${label} 主输出`, `${label} main output`) });
          for (const port of node.overrides.ports?.outputs ?? []) {
            options.push({ label: `{{${node.uid}.${port.id}}}`, kind: "property", detail: `${label} · ${port.label || port.id}` });
          }
        }
        for (const key of Object.keys(topology.blackboard ?? {})) {
          options.push({ label: `{{blackboard.${key}}}`, kind: "constant", detail: L("共享黑板", "Shared Blackboard") });
        }
        return options;
      }
      try {
        const res = await client.lspCompletions({ path, line: req.line, column: req.column, content: req.content });
        return (res.items ?? []).map((item) => ({
          label: item.label,
          kind: item.kind,
          ...(item.detail ? { detail: item.detail } : {}),
          ...(item.insertText ? { insertText: item.insertText } : {}),
        }));
      } catch {
        return [];
      }
    },
    [guard.disableLsp, client, path, topology, L],
  );
  const completionSourceRef = useRef(completionSource);
  completionSourceRef.current = completionSource;
  const stableCompletionRequest = useCallback(
    (req: { line: number; column: number; lineTextBefore: string; content: string }) => completionSourceRef.current(req),
    [],
  );
  const hoverProviderRef = useRef<((req: { line: number; column: number; content: string }) => Promise<string | null>) | null>(null);
  hoverProviderRef.current = async (req) => {
    if (guard.disableLsp) return null;
    try { return (await client.lspHover({ path, line: req.line, column: req.column, content: req.content })).hover?.contents ?? null; } catch { return null; }
  };
  const defProviderRef = useRef<((req: { line: number; column: number; content: string }) => Promise<{ path: string; line: number; column: number } | null>) | null>(null);
  defProviderRef.current = async (req) => {
    if (guard.disableLsp) return null;
    try {
      const first = (await client.lspDefinition({ path, line: req.line, column: req.column, content: req.content })).locations[0];
      if (!first) return null;
      const normTarget = first.path.replace(/\\/g, "/");
      if (normTarget === path.replace(/\\/g, "/")) return { path: normTarget, line: first.line, column: first.column || 1 };
      onOpenFileAtLine?.(normTarget, first.line);
      return null;
    } catch { return null; }
  };
  const stableHoverRequest = useCallback((req: { line: number; column: number; content: string }) => hoverProviderRef.current?.(req) ?? Promise.resolve(null), []);
  const stableDefRequest = useCallback((req: { line: number; column: number; content: string }) => defProviderRef.current?.(req) ?? Promise.resolve(null), []);

  useEffect(() => () => { if (!suppressContextPublish && workbenchKernel.getActiveContext()?.filePath === path) workbenchKernel.publishActiveContext({ diagnostics: [] }); }, [path, suppressContextPublish]);

  useEffect(() => {
    if (loading || guard.disableLsp) {
      if (guard.disableLsp) {
        setLspDiagnostics([]); setLspProvider("");
        if (!suppressContextPublish) {
          workbenchKernel.publishActiveContext({ uri: buildResourceUri({ scheme: "workspace", path }), surfaceId: "surface:code-editor", filePath: path, languageId: language, diagnostics: [] });
        }
      }
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await client.lspDiagnostics({ path, content });
        if (cancelled) return;
        setLspDiagnostics(res.diagnostics ?? []);
        setLspProvider(res.provider ?? "");
        if (!suppressContextPublish) {
          workbenchKernel.publishActiveContext({
            uri: buildResourceUri({ scheme: "workspace", path }),
            surfaceId: "surface:code-editor",
            filePath: path,
            languageId: language,
            diagnostics: (res.diagnostics ?? []).map((d) => ({ severity: d.severity, message: d.message, ...(d.code ? { code: d.code } : {}), filePath: path, line: d.line })),
          });
        }
      } catch (err) {
        if (!cancelled) console.debug("[CodeDocumentSurface] LSP diagnostics unavailable:", err);
      }
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [client, path, content, language, loading, guard.disableLsp, suppressContextPublish]);

  useEffect(() => {
    if (loading || suppressContextPublish) return;
    workbenchKernel.publishActiveContext({
      uri: buildResourceUri({ scheme: "workspace", path }),
      surfaceId: "surface:code-editor",
      filePath: path,
      languageId: language,
      selectionText: cursor.selectedText.slice(0, 2_000),
      selectionRange: { startLine: cursor.startLine, endLine: cursor.endLine },
    });
  }, [path, language, loading, suppressContextPublish, cursor.startLine, cursor.endLine, cursor.selectedText]);

  const handleSendToAssistant = () => {
    if (!onSendSelectionToAssistant) return;
    const hasSel = cursor.selectedText.trim().length > 0;
    const totalLines = Math.max(1, cursor.lineCount || guard.lineCount);
    onSendSelectionToAssistant({
      filePath: path,
      startLine: hasSel ? cursor.startLine : 1,
      endLine: hasSel ? cursor.endLine : Math.min(totalLines, 80),
      text: hasSel ? cursor.selectedText : content.slice(0, 2_400),
    });
  };
  const handleInsertToCanvas = () => {
    onInsertFileToCanvas?.({ path, contentExcerpt: (cursor.selectedText.trim() || content).slice(0, 1_200) });
  };

  const segments = path.replace(/\\/g, "/").split("/").filter(Boolean);
  const hasSelection = cursor.selectedText.trim().length > 0;
  const errCount = lspDiagnostics.filter((d) => d.severity === "error").length;
  const warnCount = lspDiagnostics.filter((d) => d.severity === "warn").length;
  const effectiveTargetLine = internalJump?.line ?? targetLine;
  const effectiveTargetNonce = internalJump ? 50_000 + internalJump.nonce : targetNonce;

  return (
    <section ref={surfaceRef} className="ide-editor-pane" data-testid="ide-code-document-surface" data-file-path={path}>
      <div className="ide-breadcrumb-bar" data-testid="ide-editor-breadcrumb">
        <div className="ide-breadcrumb-path" title={path}>
          <UiIcon name="code" size={12} />
          {segments.map((seg, idx) => (
            <span key={`${seg}_${idx}`} className="ide-breadcrumb-path">
              {idx > 0 && <span className="ide-breadcrumb-sep">/</span>}
              <span className={`ide-breadcrumb-seg${idx === segments.length - 1 ? " is-last" : ""}`}>{seg}</span>
            </span>
          ))}
          {dirty && <span className="ide-tab-dirty-dot" title={L("有未保存修改", "Unsaved changes")} />}
        </div>

        <div className="ide-editor-toolbar">
          <button
            type="button" className={`ide-btn-chip${dirty ? " solid" : ""}`} data-testid="ide-editor-save-btn"
            disabled={!dirty || saving || effectiveReadonly} onClick={() => { void handleSave(); }}
          >
            <UiIcon name="save" size={12} />
            <span>{guard.forceReadonly ? L("只读预览", "Read-only") : saving ? L("保存中...", "Saving...") : dirty ? L("保存 (Ctrl+S)", "Save (Ctrl+S)") : L("已保存", "Saved")}</span>
          </button>
          <button type="button" className="ide-btn-chip" data-testid="ide-lsp-hover-btn" disabled={loading || lspBusy || guard.disableLsp} title={L("类型悬停 (Alt+K)", "LSP Hover (Alt+K)")} onClick={() => { void handleLspHover(); }}>
            <UiIcon name="info" size={12} /><span>{L("悬停", "Hover")}</span>
          </button>
          <button type="button" className="ide-btn-chip" data-testid="ide-lsp-definition-btn" disabled={loading || lspBusy || guard.disableLsp} title={L("跳至定义 (F12)", "Go to Definition (F12)")} onClick={() => { void handleLspDefinition(); }}>
            <UiIcon name="compass" size={12} /><span>{L("定义", "Def")}</span>
          </button>
          <button type="button" className={`ide-btn-chip${outlineOpen ? " accent" : ""}`} data-testid="ide-lsp-outline-btn" disabled={loading || guard.disableLsp} title={L("符号大纲 (Ctrl+Shift+O)", "Symbols Outline (Ctrl+Shift+O)")} onClick={() => { void handleToggleOutline(); }}>
            <UiIcon name="layers" size={12} /><span>{L("大纲", "Outline")}</span>
          </button>
          {onSendSelectionToAssistant && (
            <button type="button" className="ide-btn-chip accent" data-testid="ide-editor-send-ai-btn" onClick={handleSendToAssistant}>
              <UiIcon name="sparkles" size={12} /><span>{L("发给 AI 助手", "Send to AI")}</span>
            </button>
          )}
          {onInsertFileToCanvas && (
            <button type="button" className="ide-btn-chip" data-testid="ide-editor-insert-canvas-btn" onClick={handleInsertToCanvas}>
              <UiIcon name="workflow" size={12} /><span>{L("插入画布节点", "Add to Canvas")}</span>
            </button>
          )}
          {onOpenDiffForFile && (
            <button type="button" className="ide-btn-chip" data-testid="ide-editor-view-diff-btn" onClick={() => onOpenDiffForFile(path)}>
              <UiIcon name="git-branch" size={12} /><span>{L("查看 Diff", "View Diff")}</span>
            </button>
          )}
        </div>
      </div>

      {!loading && guard.tier !== "normal" && (
        <div className="ide-large-file-banner" data-testid="ide-large-file-banner" data-guard-tier={guard.tier}>
          <div className="ide-large-file-banner-main">
            <span className="ide-large-file-banner-icon"><UiIcon name="alert" size={13} /></span>
            <span>
              {guard.isTruncated
                ? L(`大文件安全截断（总计 ${formatGuardByteSize(guard.sizeBytes)}，当前只读加载前 ${formatGuardByteSize(readLimitBytes)}）：已关闭语法高亮、小地图、LSP 与写入保护`, `Large file truncated (${formatGuardByteSize(guard.sizeBytes)} total; read-only preview of first ${formatGuardByteSize(readLimitBytes)}): syntax, minimap, LSP & save locked`)
                : L(`大文件性能模式（${formatGuardByteSize(guard.sizeBytes)}${guard.isLongLine ? ` · 最长行 ${guard.maxLineLength} 字符` : ""}）：已暂停语法高亮、小地图与 LSP 以防卡顿`, `Large-file performance mode (${formatGuardByteSize(guard.sizeBytes)}${guard.isLongLine ? ` · max line ${guard.maxLineLength} chars` : ""}): syntax, minimap & LSP paused`)}
            </span>
          </div>
          {guard.isTruncated && readLimitBytes < EXPANDED_TEXT_READ_BYTES && (
            <button type="button" className="ide-btn-chip" data-testid="ide-large-file-expand-btn" onClick={() => setExpandedDocKey(docKey)}>
              <span>{L("加载至 2 MB (只读)", "Load up to 2 MB (Read-only)")}</span>
            </button>
          )}
        </div>
      )}

      {diskConflict && (
        <div className="ide-large-file-banner" data-testid="ide-disk-conflict-banner" role="alert">
          <div className="ide-large-file-banner-main">
            <span className="ide-large-file-banner-icon"><UiIcon name="alert" size={13} /></span>
            <span>{L("磁盘文件已被外部修改，请选择处理方式以免覆盖：", "File changed externally on disk while you have unsaved edits:")}</span>
          </div>
          <div className="ide-editor-toolbar">
            <button type="button" className="ide-btn-chip solid" data-testid="ide-disk-conflict-reload" onClick={() => resolveDiskConflict("reload")}><span>{L("加载磁盘最新版", "Reload Disk")}</span></button>
            <button type="button" className="ide-btn-chip" data-testid="ide-disk-conflict-keep" onClick={() => resolveDiskConflict("keep")}><span>{L("保留我的草稿", "Keep Mine")}</span></button>
            {onOpenDiffForFile && <button type="button" className="ide-btn-chip" onClick={() => onOpenDiffForFile(path)}><span>{L("查看 Diff", "Compare")}</span></button>}
          </div>
        </div>
      )}

      {renameOpen && (
        <CodeRenameBar initialName={cursor.selectedText.trim() || cursor.wordAtCursor || ""} busy={lspBusy} L={L} onConfirm={(n) => void handleConfirmRename(n)} onCancel={() => setRenameOpen(false)} />
      )}

      {error && (
        <div className="ide-error-strip" data-testid="ide-editor-save-error">
          <UiIcon name="alert-circle" size={13} /><span>{error}</span>
        </div>
      )}

      <div className="ide-editor-stage">
        {outlineOpen && (
          <CodeOutlinePanel symbols={symbols} loading={lspBusy} L={L} onJumpLine={(ln) => setInternalJump((p) => ({ line: ln, nonce: (p?.nonce ?? 0) + 1 }))} onClose={() => setOutlineOpen(false)} />
        )}

        {hoverInfo && (
          <div className="ide-lsp-hover-card" data-testid="ide-lsp-hover-card">
            <div className="ide-lsp-hover-head">
              <span>{L(`LSP 悬停 · 第 ${hoverInfo.line} 行`, `LSP Hover · Ln ${hoverInfo.line}`)}</span>
              <button type="button" className="ide-icon-btn" onClick={() => setHoverInfo(null)}><UiIcon name="close" size={11} /></button>
            </div>
            <pre className="ide-lsp-hover-body">{hoverInfo.contents}</pre>
          </div>
        )}

        {hasSelection && (onSendSelectionToAssistant || onInsertFileToCanvas || onOpenDiffForFile) && (
          <div className="ide-selection-bar" data-testid="ide-selection-action-bar">
            <span className="ide-selection-range">Ln {cursor.startLine}{cursor.endLine !== cursor.startLine ? `-${cursor.endLine}` : ""}</span>
            {onSendSelectionToAssistant && (
              <button type="button" className="ide-btn-chip accent" data-testid="ide-selection-send-ai" onClick={handleSendToAssistant}>
                <UiIcon name="sparkles" size={11} /><span>{L("发给 AI 助手", "Send to AI")}</span>
              </button>
            )}
            {onInsertFileToCanvas && (
              <button type="button" className="ide-btn-chip" data-testid="ide-selection-insert-canvas" onClick={handleInsertToCanvas}>
                <UiIcon name="workflow" size={11} /><span>{L("插入画布节点", "Add to Canvas")}</span>
              </button>
            )}
            {onOpenDiffForFile && (
              <button type="button" className="ide-btn-chip" data-testid="ide-selection-view-diff" onClick={() => onOpenDiffForFile(path)}>
                <UiIcon name="git-branch" size={11} /><span>{L("查看 Diff", "View Diff")}</span>
              </button>
            )}
          </div>
        )}

        {loading ? (
          <div className="ide-empty-state" data-testid="ide-editor-loading">
            <UiIcon name="refresh" size={18} />
            <p className="ide-empty-desc">{L("正在读取工作区文件...", "Loading workspace file...")}</p>
          </div>
        ) : (
          <Suspense fallback={<div className="ide-empty-state"><UiIcon name="refresh" size={16} /><p className="ide-empty-desc">{L("正在加载 Monaco 编辑内核…", "Loading Monaco Editor…")}</p></div>}>
            <LazyMonacoCodeMount
              path={path}
              value={content}
              language={language}
              readOnly={effectiveReadonly}
              tabSize={tabSize}
              insertSpaces={insertSpaces}
              wordWrap={effectiveWordWrap}
              fontSize={liveFontSize}
              showMinimap={showMinimap}
              disableHeavyFeatures={guard.disableSyntax}
              diagnostics={lspDiagnostics}
              targetLine={effectiveTargetLine}
              targetNonce={effectiveTargetNonce}
              externalSync={externalSync}
              onChange={setContent}
              onCursorChange={handleCursorChange}
              onSave={() => { void handleSave(); }}
              onLspHover={() => { void handleLspHover(); }}
              onLspDefinition={() => { void handleLspDefinition(); }}
              onLspReferences={() => { void handleLspReferences(); }}
              onLspRename={() => { if (!effectiveReadonly && !guard.disableLsp) setRenameOpen(true); }}
              onToggleOutline={() => { void handleToggleOutline(); }}
              onSendToAssistant={onSendSelectionToAssistant ? handleSendToAssistant : undefined}
              onRequestHover={stableHoverRequest}
              onRequestDefinition={stableDefRequest}
              onRequestCompletions={stableCompletionRequest}
            />
          </Suspense>
        )}
      </div>

      {references && references.length > 0 && (
        <CodeReferencesStrip
          references={references}
          L={L}
          onOpenLocation={(p, ln) => {
            if (p.replace(/\\/g, "/") === path.replace(/\\/g, "/")) setInternalJump((prev) => ({ line: ln, nonce: (prev?.nonce ?? 0) + 1 }));
            else onOpenFileAtLine?.(p, ln);
          }}
          onClose={() => setReferences(null)}
        />
      )}

      {diagDrawerOpen && lspDiagnostics.length > 0 && (
        <div className="ide-lsp-diag-strip" data-testid="ide-lsp-diagnostics-strip">
          {lspDiagnostics.map((d, idx) => (
            <button
              key={`${d.line}:${d.column}:${idx}`}
              type="button"
              className="ide-lsp-diag-row"
              data-testid="ide-lsp-diagnostic-item"
              onClick={() => setInternalJump((p) => ({ line: d.line, nonce: (p?.nonce ?? 0) + 1 }))}
            >
              <span className="ide-problem-main">
                <span className={d.severity === "error" ? "ide-problem-sev-error" : "ide-problem-sev-warning"}>
                  <UiIcon name={d.severity === "error" ? "x-circle" : "alert"} size={12} />
                </span>
                <span className="ide-problem-msg">{d.message}</span>
                {d.code && <span className="ide-count-pill">{d.code}</span>}
              </span>
              <span className="ide-problem-loc">Ln {d.line}:{d.column}</span>
            </button>
          ))}
        </div>
      )}

      <footer className="ide-editor-footer" data-testid="ide-editor-footer">
        <div className="ide-editor-footer-group">
          <span>Ln {cursor.line}, Col {cursor.column}</span>
          {guard.disableLsp ? (
            <span className="ide-count-pill" data-testid="ide-lsp-paused-pill">{L("大文件 · LSP 已暂停", "Large file · LSP paused")}</span>
          ) : (
            <button type="button" className="ide-btn-chip" data-testid="ide-lsp-diagnostics-badge" onClick={() => setDiagDrawerOpen((v) => !v)}>
              <span className={errCount > 0 ? "ide-lsp-badge-err" : ""}>{errCount}E</span>
              <span className={warnCount > 0 ? "ide-lsp-badge-warn" : ""}>{warnCount}W</span>
              {lspProvider && <span className="ide-footer-lsp-provider">· {lspProvider}</span>}
            </button>
          )}
        </div>
        <div className="ide-editor-footer-group">
          <button
            type="button"
            className={`ide-btn-chip ide-footer-compact-hide${autoSaveEnabled ? " accent" : ""}`}
            data-testid="ide-autosave-toggle"
            title={L("开启后停止输入 1.2 秒自动保存（冲突/大文件只读态自动暂停）", "Auto-save 1.2s after edits")}
            onClick={toggleAutoSave}
          >
            <span>{autoSaveEnabled ? L("自动保存:开", "AutoSave:On") : L("自动保存", "AutoSave")}</span>
          </button>
          <button
            type="button"
            className={`ide-btn-chip ide-footer-optional${showMinimap ? " accent" : ""}`}
            data-testid="ide-minimap-toggle"
            title={L("切换右侧缩略图（窄屏自动隐藏）", "Toggle Minimap (auto-hides on narrow panes)")}
            onClick={() => setShowMinimap((v) => !v)}
          >
            <span>{L("小地图", "Minimap")}</span>
          </button>
          <span className="ide-font-stepper ide-footer-secondary" data-testid="ide-font-size-stepper">
            <button type="button" className="ide-btn-chip" aria-label={L("缩小字号", "Decrease font size")} disabled={liveFontSize <= 11} onClick={() => setLiveFontSize((s) => Math.max(11, s - 1))}>A-</button>
            <span className="mono">{liveFontSize}px</span>
            <button type="button" className="ide-btn-chip" aria-label={L("放大字号", "Increase font size")} disabled={liveFontSize >= 24} onClick={() => setLiveFontSize((s) => Math.min(24, s + 1))}>A+</button>
          </span>
          <span className="ide-footer-optional">{insertSpaces ? `Spaces: ${tabSize}` : `Tab: ${tabSize}`}</span>
          <span className="ide-footer-optional">{effectiveWordWrap ? L("自动换行", "Wrap") : L("不换行", "No Wrap")}</span>
          <span className="ide-footer-compact-hide">{language.toUpperCase()}</span>
        </div>
      </footer>
    </section>
  );
}
