/**
 * Rich Lazy Markdown Document Surface (`MarkdownDocumentSurface`).
 *
 * Provides Preview / WYSIWYG Rich Edit (Tiptap v3) / Source (Monaco) / Split 4-mode authoring,
 * clickable TOC outline, HTML export, and workspace-relative image resolution.
 */
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildMountRawUrl } from "../../api/client/helpers.ts";
import { UiIcon } from "../../components/icons.tsx";
import { MarkdownView } from "../../components/MarkdownField.tsx";
import { buildStandaloneExportHtml, estimateReadingMetrics } from "../../lib/document-studio-helpers.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { inspectTextMetrics, RICH_PREVIEW_MAX_BYTES } from "../../lib/large-file-guard.ts";
import type { PersistedDocViewState } from "../../lib/workbench-tab-persistence.ts";
import { workbenchContextBus } from "../../shell/workbench-context-bus.ts";
import { CodeDocumentSurface, type CodeDocumentSurfaceProps } from "./CodeDocumentSurface.tsx";
import type { MonacoCursorMetrics } from "../editor-kernels/MonacoCodeMount.tsx";
import type { TiptapInsertHeadingRequest } from "../editor-kernels/TiptapRichMarkdownEditor.tsx";
import { extractMarkdownHeadings, resolveRelativeWorkspacePath } from "./document-format-parsers.ts";
import { RichDiskConflictBanner } from "./RichDiskConflictBanner.tsx";
import { insertMarkdownHeadingAtCursor } from "./editor-ux-helpers.ts";
import { useRichDocumentSurface } from "./useRichDocumentSurface.ts";
import "../../styles/05-features/document-surfaces.css";

const LazyTiptapRichMarkdownEditor = lazy(() =>
  import("../editor-kernels/TiptapRichMarkdownEditor.tsx").then((m) => ({ default: m.TiptapRichMarkdownEditor })),
);

export type MarkdownViewMode = "split" | "preview" | "rich" | "source";

export interface MarkdownDocumentSurfaceProps extends CodeDocumentSurfaceProps {
  baseUrl?: string;
  mediaTicket?: string;
  initialView?: MarkdownViewMode;
  persistedView?: PersistedDocViewState;
  onPersistedViewChange?: (patch: Partial<PersistedDocViewState>) => void;
}

function resolveMdViewMode(raw: string | undefined, fallback: MarkdownViewMode): MarkdownViewMode {
  return raw === "split" || raw === "preview" || raw === "rich" || raw === "source" ? raw : fallback;
}

export function MarkdownDocumentSurface(props: MarkdownDocumentSurfaceProps) {
  const { baseUrl, mediaTicket, initialView = "preview", persistedView, onPersistedViewChange, ...codeProps } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const [mode, setModeState] = useState<MarkdownViewMode>(() => resolveMdViewMode(persistedView?.viewMode, initialView));
  const [tocOpen, setTocOpenState] = useState<boolean>(() => Boolean(persistedView?.tocOpen));
  const [jumpTarget, setJumpTarget] = useState<{ line: number; nonce: number } | null>(null);
  const [richInsertHeadingReq, setRichInsertHeadingReq] = useState<TiptapInsertHeadingRequest | null>(null);
  const sourceCursorRef = useRef<{ line: number; column: number }>({ line: 1, column: 1 });
  const handleSourceCursorMetrics = useCallback((m: MonacoCursorMetrics) => {
    sourceCursorRef.current = { line: m.line, column: m.column };
  }, []);
  const {
    surfaceRef, liveContent, liveContentRef, syncState: richSync, dirty, diskConflict, saving: richSaving,
    handleContentChange, handleDirtyChange, pushRichContent: handleRichChange, resolveDiskConflict, handleSave: handleRichSave,
  } = useRichDocumentSurface({
    codeProps,
    saveSuccessMessage: L("已保存 Markdown 文档", "Saved Markdown document"),
  });
  const previewRef = useRef<HTMLDivElement | null>(null);
  const richRef = useRef<HTMLDivElement | null>(null);
  const previewScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restoredScrollPathRef = useRef<string | null>(null);
  const onPersistRef = useRef(onPersistedViewChange);
  onPersistRef.current = onPersistedViewChange;

  const setMode = (next: MarkdownViewMode) => { setModeState(next); onPersistRef.current?.({ viewMode: next }); };
  const toggleToc = () => { const next = !tocOpen; setTocOpenState(next); onPersistRef.current?.({ tocOpen: next }); };

  useEffect(() => {
    restoredScrollPathRef.current = null;
    if (!codeProps.suppressContextPublish && (mode === "preview" || mode === "rich")) {
      workbenchContextBus.publish({ uri: `workspace://${codeProps.path.replace(/^\/+/, "")}`, surfaceId: "surface:markdown-editor", filePath: codeProps.path, languageId: "markdown" });
    }
  }, [codeProps.path, codeProps.suppressContextPublish, mode]);

  useEffect(() => {
    const savedScrollTop = persistedView?.scrollTop;
    if (mode !== "preview" || !liveContent || typeof savedScrollTop !== "number" || savedScrollTop <= 0 || restoredScrollPathRef.current === codeProps.path) return;
    const el = previewScrollRef.current;
    if (!el) return;
    restoredScrollPathRef.current = codeProps.path;
    requestAnimationFrame(() => { if (previewScrollRef.current) previewScrollRef.current.scrollTop = savedScrollTop; });
  }, [codeProps.path, liveContent, mode, persistedView?.scrollTop]);

  useEffect(() => () => { if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current); }, []);

  const handlePreviewScroll = () => {
    const el = previewScrollRef.current;
    if (!el || !onPersistRef.current) return;
    const top = Math.round(el.scrollTop);
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = setTimeout(() => { onPersistRef.current?.({ scrollTop: top }); }, 120);
  };

  const tooLargeForPreview = liveContent.length > RICH_PREVIEW_MAX_BYTES;
  const headings = useMemo(() => (tooLargeForPreview ? [] : extractMarkdownHeadings(liveContent)), [liveContent, tooLargeForPreview]);
  const lineCount = useMemo(() => inspectTextMetrics(liveContent).lineCount, [liveContent]);
  const reading = useMemo(() => estimateReadingMetrics(liveContent), [liveContent]);
  const charCount = liveContent.length;

  const handleExportHtml = () => {
    const fileTitle = codeProps.path.split("/").pop() || "document.md";
    const isDark = typeof document !== "undefined" && document.documentElement.dataset.colorScheme === "dark";
    const html = buildStandaloneExportHtml({ title: fileTitle.replace(/\.[^.]+$/, ""), rawMarkdown: liveContent, scheme: isDark ? "dark" : "light" });
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${fileTitle.replace(/\.[^.]+$/, "")}.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    codeProps.onNotify?.(L(`已导出独立 HTML：${a.download}`, `Exported standalone HTML: ${a.download}`), "success");
  };

  const resolveWorkspaceImg = useCallback(
    (rawSrc: string): string | null | undefined => {
      const rel = resolveRelativeWorkspacePath(codeProps.path, rawSrc);
      if (!rel) return undefined;
      try { return buildMountRawUrl(baseUrl || codeProps.client.getBaseUrl(), codeProps.mountAlias || "workspace", rel, mediaTicket); }
      catch (err) { console.debug("[MarkdownDocumentSurface] image resolve skipped:", err); return undefined; }
    },
    [baseUrl, codeProps.client, codeProps.mountAlias, codeProps.path, mediaTicket],
  );

  const handleQuickInsertHeading = (level: 1 | 2 | 3) => {
    if (codeProps.readonly) return;
    const label = level === 1 ? L("新一级标题", "New Heading 1") : level === 2 ? L("新二级标题", "New Heading 2") : L("新三级标题", "New Heading 3");
    if (mode === "rich" && !tooLargeForPreview) {
      setRichInsertHeadingReq((prev) => ({ level, label, nonce: (prev?.nonce ?? 0) + 1 }));
      return;
    }
    if (mode === "source" || mode === "split") {
      const inserted = insertMarkdownHeadingAtCursor(liveContentRef.current, sourceCursorRef.current, level, label);
      handleRichChange(inserted.nextContent);
      setJumpTarget((prev) => ({ line: inserted.targetLine, nonce: (prev?.nonce ?? 0) + 1 }));
      return;
    }
    const lineCountNow = Math.max(1, liveContentRef.current.split(/\r?\n/).length);
    const inserted = insertMarkdownHeadingAtCursor(liveContentRef.current, { line: lineCountNow, column: 999_999 }, level, label);
    handleRichChange(inserted.nextContent);
    if (mode === "preview") setMode("rich");
  };

  const handleTocClick = (line: number, text: string) => {
    setJumpTarget((prev) => ({ line, nonce: (prev?.nonce ?? 0) + 1 }));
    const root = mode === "rich" ? richRef.current : previewRef.current;
    if (root) {
      for (const el of Array.from(root.querySelectorAll("h1, h2, h3, h4, h5, h6"))) {
        if ((el.textContent ?? "").trim() === text.trim()) { el.scrollIntoView({ behavior: "smooth", block: "start" }); break; }
      }
    }
  };

  const effectiveTargetLine = jumpTarget?.line ?? codeProps.targetLine;
  const effectiveTargetNonce = jumpTarget ? 10_000 + jumpTarget.nonce : codeProps.targetNonce;

  return (
    <div ref={surfaceRef} className="doc-surface doc-md-surface" data-testid="markdown-document-surface" data-md-view={mode} data-md-heading-count={headings.length}>
      <div className="doc-toolbar">
        <div className="doc-toolbar-group">
          <div className="doc-segmented" role="group" aria-label={L("Markdown 视图模式", "Markdown View Mode")}>
            <button type="button" className={`doc-seg-btn${mode === "preview" ? " is-active" : ""}`} data-testid="md-mode-preview" aria-pressed={mode === "preview"} onClick={() => setMode("preview")}><UiIcon name="eye" size={12} /><span>{L("预览", "Preview")}</span></button>
            <button type="button" className={`doc-seg-btn${mode === "rich" ? " is-active" : ""}`} data-testid="md-mode-rich" aria-pressed={mode === "rich"} onClick={() => setMode("rich")}><UiIcon name="edit" size={12} /><span>{L("富文本", "Rich")}</span></button>
            <button type="button" className={`doc-seg-btn${mode === "source" ? " is-active" : ""}`} data-testid="md-mode-source" aria-pressed={mode === "source"} onClick={() => setMode("source")}><UiIcon name="code" size={12} /><span>{L("源码", "Source")}</span></button>
          </div>
          <button type="button" className={`ide-btn-chip${tocOpen ? " accent" : ""}`} data-testid="md-toc-toggle" aria-expanded={tocOpen} onClick={toggleToc}><UiIcon name="layers" size={12} /><span>{L("目录", "TOC")}</span><span className="ide-count-pill">{headings.length}</span></button>
          {(mode === "rich" || (mode === "preview" && dirty)) && !codeProps.readonly && (
            <button type="button" className={`ide-btn-chip${dirty ? " solid" : ""}`} data-testid="md-rich-save-btn" disabled={!dirty || richSaving} onClick={() => { void handleRichSave(); }}>
              <UiIcon name="save" size={12} /><span>{richSaving ? L("保存中...", "Saving...") : dirty ? L("保存 (Ctrl+S)", "Save (Ctrl+S)") : L("已保存", "Saved")}</span>
            </button>
          )}
        </div>

        <div className="doc-toolbar-group">
          <span className="doc-pill" data-testid="md-reading-time">
            <UiIcon name="clock" size={11} /><span>{reading.minutes > 0 ? L(`约 ${reading.minutes} 分钟`, `~${reading.minutes} min read`) : L("0 分钟", "0 min")}</span>
          </span>
          <span className="doc-pill">{L(`${lineCount} 行 · ${charCount} 字符`, `${lineCount} lines · ${charCount} chars`)}</span>
          <button type="button" className="ide-btn-chip" data-testid="md-export-html-btn" onClick={handleExportHtml}>
            <UiIcon name="download" size={12} /><span>{L("导出 HTML", "Export HTML")}</span>
          </button>
          <button type="button" className={`ide-btn-chip${mode === "split" ? " accent" : ""}`} data-testid="md-mode-split" aria-pressed={mode === "split"} onClick={() => setMode(mode === "split" ? "preview" : "split")}>
            <UiIcon name="split" size={12} /><span>{L("分栏模式", "Split Mode")}</span>
          </button>
        </div>
      </div>

      <RichDiskConflictBanner
        conflict={diskConflict}
        visible={mode !== "source"}
        onReloadDisk={() => resolveDiskConflict("reload")}
        onKeepDraft={() => resolveDiskConflict("keep")}
        onSwitchToSource={() => setMode("source")}
      />

      <div className="doc-body">
        {tocOpen && (
          <aside className="doc-md-toc" aria-label={L("文档目录", "Document Outline")}>
            <div className="doc-md-toc-head doc-md-toc-head-row">
              <span>{L("章节目录", "Outline")}</span>
              {!codeProps.readonly && (
                <span className="doc-md-toc-quick-group">
                  <button type="button" className="doc-md-toc-quick-btn" data-testid="md-toc-add-h1" title={L("在当前光标处插入一级标题", "Insert H1 at Cursor")} onMouseDown={(e) => e.preventDefault()} onClick={() => handleQuickInsertHeading(1)}>+H1</button>
                  <button type="button" className="doc-md-toc-quick-btn" data-testid="md-toc-add-h2" title={L("在当前光标处插入二级标题", "Insert H2 at Cursor")} onMouseDown={(e) => e.preventDefault()} onClick={() => handleQuickInsertHeading(2)}>+H2</button>
                  <button type="button" className="doc-md-toc-quick-btn" data-testid="md-toc-add-h3" title={L("在当前光标处插入三级标题", "Insert H3 at Cursor")} onMouseDown={(e) => e.preventDefault()} onClick={() => handleQuickInsertHeading(3)}>+H3</button>
                </span>
              )}
            </div>
            <div className="doc-md-toc-list" data-testid="md-toc-list">
              {headings.length === 0 ? (
                <div className="doc-md-toc-empty">
                  <span>{L("暂无标题", "No headings")}</span>
                  {!codeProps.readonly && (
                    <button type="button" className="ide-btn-chip accent" data-testid="md-toc-empty-add-h1" onMouseDown={(e) => e.preventDefault()} onClick={() => handleQuickInsertHeading(1)}>
                      <UiIcon name="plus" size={11} /><span>{L("创建一级标题", "Add Heading")}</span>
                    </button>
                  )}
                </div>
              ) : (
                headings.map((h) => (
                  <button key={`${h.slug}-${h.line}`} type="button" className="doc-md-toc-item" style={{ paddingLeft: `${8 + (h.level - 1) * 10}px` }} title={`H${h.level} · Ln ${h.line}: ${h.text}`} onClick={() => handleTocClick(h.line, h.text)}>
                    <span className="doc-md-toc-text">{h.text}</span><span className="doc-md-toc-ln">L{h.line}</span>
                  </button>
                ))
              )}
            </div>
          </aside>
        )}

        <div className={mode === "split" ? "doc-split-grid" : "doc-pane"}>
          {(mode === "preview" || mode === "split") && (
            <div ref={previewRef} className="doc-pane" data-testid="md-preview-pane">
              <div ref={previewScrollRef} className="doc-md-preview-scroll" onScroll={handlePreviewScroll}>
                <div className="doc-md-preview-inner">
                  {tooLargeForPreview ? (
                    <div className="doc-large-preview-guard" data-testid="doc-large-preview-guard">
                      <div className="doc-large-preview-guard-head">
                        <UiIcon name="alert" size={14} />
                        <span>{L("文件超过 256 KB，已自动暂停富视图渲染以防卡顿，请切换「源码」查看", "File exceeds 256 KB; rich preview paused. Switch to Source view.")}</span>
                      </div>
                      <button type="button" className="ide-btn-chip" onClick={() => setMode("source")}>{L("切换至源码", "Switch to Source")}</button>
                    </div>
                  ) : (
                    <MarkdownView content={liveContent} resolveImageSrc={resolveWorkspaceImg} emptyText={L("暂无 Markdown 内容", "Empty Markdown document")} />
                  )}
                </div>
              </div>
            </div>
          )}

          {mode === "rich" && (
            <div ref={richRef} className="doc-pane" data-testid="md-rich-pane">
              {tooLargeForPreview ? (
                <div className="doc-large-preview-guard" data-testid="doc-large-preview-guard">
                  <div className="doc-large-preview-guard-head">
                    <UiIcon name="alert" size={14} />
                    <span>{L("文件超过 256 KB，富文本模式已保护性暂停，请使用「源码」编辑", "File exceeds 256 KB; rich WYSIWYG paused. Use Source mode.")}</span>
                  </div>
                  <button type="button" className="ide-btn-chip" onClick={() => setMode("source")}>{L("切换至源码", "Switch to Source")}</button>
                </div>
              ) : (
                <Suspense fallback={<div className="ide-empty-state"><UiIcon name="refresh" size={16} /><p className="ide-empty-desc">{L("正在加载 Tiptap 富文本内核…", "Loading Tiptap WYSIWYG…")}</p></div>}>
                  <LazyTiptapRichMarkdownEditor
                    value={liveContent}
                    readOnly={Boolean(codeProps.readonly)}
                    insertHeadingRequest={richInsertHeadingReq}
                    onInsertHeadingHandled={(handledNonce) => {
                      setRichInsertHeadingReq((prev) => (prev && prev.nonce <= handledNonce ? null : prev));
                    }}
                    onChange={handleRichChange}
                    onSave={() => { void handleRichSave(); }}
                  />
                </Suspense>
              )}
            </div>
          )}

          <div className={mode === "preview" || mode === "rich" ? "doc-pane-hidden" : `doc-pane${mode === "split" ? " has-left-border" : ""}`}>
            <CodeDocumentSurface {...codeProps} suppressContextPublish={Boolean(codeProps.suppressContextPublish) || mode === "preview" || mode === "rich"} externalSync={richSync ?? codeProps.externalSync} targetLine={effectiveTargetLine} targetNonce={effectiveTargetNonce} onDirtyChange={handleDirtyChange} onContentChange={handleContentChange} onCursorMetricsChange={handleSourceCursorMetrics} />
          </div>
        </div>
      </div>
    </div>
  );
}
