/**
 * PDF (.pdf) Native Reader + Direct `pdf-lib` Page/Annotation/Metadata Editor Pane (Track O2).
 *
 * View-first (`native` Chromium reader default), 2-state switch (`原版阅读 | 提取文本`),
 * trailing secondary `编辑 PDF` inspector drawer supporting page rotate/move/delete/add-page,
 * Chinese-capable text annotations & watermarks, metadata editing, Save & Save-As with live
 * cache-busted iframe reload via `/api/workspace/office/{pdf-info,edit-pdf}`.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { PdfAnnotationOp, PdfInfoResponse, PdfMetadata, PdfPageOp, WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { UiIcon } from "../../components/icons.tsx";
import { MarkdownView } from "../../components/MarkdownField.tsx";
import { buildSafeTextSpan, sha256HexSync, type SelectionCaptureInput } from "../../lib/conversation-annotations.ts";
import { notifyMountsChanged } from "../../lib/desktop-bridge.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import type { PersistedDocViewState } from "../../lib/workbench-tab-persistence.ts";
import type { ParsedOfficeDocResult } from "../../types.ts";
import { attachWindowSaveShortcut } from "../workbench-dock/editor-buffer-store.ts";
import {
  PDF_ANNOT_POSITIONS, appendCacheRev, buildPdfCopyPath, formatPdfAnnotChip, formatPdfPageOpChip, type PdfAnnotPos,
} from "./office-pane-helpers.ts";

export interface OfficePdfEditorPaneProps {
  doc: ParsedOfficeDocResult;
  title: string;
  alias?: string;
  relativePath?: string;
  assetUri?: string;
  readonly?: boolean;
  rawUrl?: string;
  client?: WorkspaceIdeClient;
  onDirtyChange?: (dirty: boolean) => void;
  persistedView?: PersistedDocViewState;
  onPersistedViewChange?: (patch: Partial<PersistedDocViewState>) => void;
  onPageCountResolved?: (pageCount: number) => void;
  onReloadDoc: () => void;
  onOpenFile?: (path: string, opts?: { mountAlias?: string }) => void;
  onFileSaved?: (path: string) => void;
  onAddSelection?: (capture: SelectionCaptureInput) => void;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

export function OfficePdfEditorPane(props: OfficePdfEditorPaneProps) {
  const {
    doc, title, alias, relativePath, assetUri, readonly, rawUrl, client, onDirtyChange,
    persistedView, onPersistedViewChange, onPageCountResolved, onReloadDoc, onOpenFile, onFileSaved, onAddSelection, onNotify,
  } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const [pdfView, setPdfViewState] = useState<"native" | "text">(() => (persistedView?.viewMode === "text" ? "text" : "native"));
  const [editOpen, setEditOpen] = useState(false);
  const [pdfRev, setPdfRev] = useState(0);
  const [info, setInfo] = useState<PdfInfoResponse | null>(null);
  const [infoLoading, setInfoLoading] = useState(false);
  const [infoError, setInfoError] = useState<string | null>(null);

  const [pageOps, setPageOps] = useState<PdfPageOp[]>([]);
  const [annotations, setAnnotations] = useState<PdfAnnotationOp[]>([]);
  const [meta, setMeta] = useState<PdfMetadata>({ title: "", author: "", subject: "", keywords: "" });
  const [metaDirty, setMetaDirty] = useState(false);

  const [annotPage, setAnnotPage] = useState(0);
  const [annotText, setAnnotText] = useState("");
  const [annotPos, setAnnotPos] = useState<PdfAnnotPos>("top-right");
  const [annotSize, setAnnotSize] = useState(14);
  const [newPageTitle, setNewPageTitle] = useState("");
  const [newPageBody, setNewPageBody] = useState("");
  const [saving, setSaving] = useState(false);
  const metaRef = useRef(meta);
  metaRef.current = meta;

  const canEdit = Boolean(client && !readonly && alias === "workspace" && relativePath);
  const effectiveRawUrl = useMemo(() => appendCacheRev(rawUrl, pdfRev), [rawUrl, pdfRev]);

  const setPdfView = (next: "native" | "text") => {
    setPdfViewState(next);
    onPersistedViewChange?.({ viewMode: next });
  };

  useEffect(() => {
    if (!editOpen || !canEdit || !client || !relativePath) return;
    let alive = true;
    setInfoLoading(true);
    setInfoError(null);
    client
      .getPdfInfo(relativePath)
      .then((res) => {
        if (!alive) return;
        setInfo(res);
        onPageCountResolved?.(res.pageCount);
        setMeta(res.metadata);
        setMetaDirty(false);
        setAnnotPage((p) => Math.min(p, Math.max(0, res.pageCount - 1)));
      })
      .catch((err) => {
        if (alive) setInfoError((err as Error).message);
      })
      .finally(() => {
        if (alive) setInfoLoading(false);
      });
    return () => { alive = false; };
  }, [editOpen, canEdit, client, relativePath, pdfRev]);

  const queueOp = (op: PdfPageOp) => setPageOps((prev) => [...prev, op]);

  const handleQueueAnnotation = () => {
    const clean = annotText.trim();
    if (!clean) return;
    setAnnotations((prev) => [...prev, { pageIndex: annotPage, text: clean, position: annotPos, fontSize: annotSize }]);
    setAnnotText("");
  };

  const handleQueueAddPage = () => {
    const lastIdx = Math.max(0, (info?.pages.length ?? 1) - 1);
    queueOp({
      op: "add_page",
      afterIndex: lastIdx,
      title: newPageTitle.trim() || L("新增内容页", "Added Page"),
      ...(newPageBody.trim() ? { body: newPageBody.trim() } : {}),
    });
    setNewPageTitle("");
    setNewPageBody("");
  };

  const pendingAnnotations: PdfAnnotationOp[] = annotText.trim()
    ? [...annotations, { pageIndex: annotPage, text: annotText.trim(), position: annotPos, fontSize: annotSize }]
    : annotations;
  const hasPendingChanges = pageOps.length > 0 || pendingAnnotations.length > 0 || metaDirty;
  const onDirtyRef = useRef(onDirtyChange);
  onDirtyRef.current = onDirtyChange;
  const paneRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => { onDirtyRef.current?.(hasPendingChanges); }, [hasPendingChanges]);
  useEffect(() => () => { onDirtyRef.current?.(false); }, []);

  const commitPdfEdits = async (saveAs: boolean) => {
    if (!canEdit || !client || !relativePath || saving) return;
    const submittedPageOps = pageOps;
    const submittedAnnotations = annotations;
    const submittedAnnotText = annotText;
    const submittedMetaDirty = metaDirty;
    const submittedMeta = meta;
    const trimmedAnnot = submittedAnnotText.trim();
    const effectiveAnnotations: PdfAnnotationOp[] = trimmedAnnot
      ? [...submittedAnnotations, { pageIndex: annotPage, text: trimmedAnnot, position: annotPos, fontSize: annotSize }]
      : submittedAnnotations;
    setSaving(true);
    try {
      const saveAsPath = saveAs ? buildPdfCopyPath(relativePath) : undefined;
      const res = await client.editPdf({
        path: relativePath,
        ...(saveAsPath ? { saveAsPath } : {}),
        ...(submittedMetaDirty ? { metadata: submittedMeta } : {}),
        ...(submittedPageOps.length > 0 ? { pageOps: submittedPageOps } : {}),
        ...(effectiveAnnotations.length > 0 ? { annotations: effectiveAnnotations } : {}),
      });
      const doneOps = new Set(submittedPageOps);
      const doneAnnots = new Set(submittedAnnotations);
      setPageOps((prev) => prev.filter((op) => !doneOps.has(op)));
      setAnnotations((prev) => prev.filter((ann) => !doneAnnots.has(ann)));
      setAnnotText((prev) => (prev === submittedAnnotText ? "" : prev));
      const metaUnchanged = metaRef.current === submittedMeta;
      if (metaUnchanged) setMetaDirty(false);
      notifyMountsChanged();
      if (saveAsPath) {
        onFileSaved?.(saveAsPath);
        onNotify(L(`已另存并打开 PDF 副本：${saveAsPath}`, `Saved and opened PDF copy: ${saveAsPath}`), "success");
        onOpenFile?.(saveAsPath, { mountAlias: "workspace" });
      } else {
        setInfo(res);
        onPageCountResolved?.(res.pageCount);
        if (metaUnchanged) setMeta(res.metadata);
        setPdfRev((r) => r + 1);
        onReloadDoc();
        onFileSaved?.(relativePath);
        onNotify(L(`已保存 PDF (${res.pageCount} 页)`, `Saved PDF (${res.pageCount} pages)`), "success");
      }
    } catch (err) {
      onNotify(L(`编辑 PDF 失败：${(err as Error).message}`, `PDF edit failed: ${(err as Error).message}`), "error");
    } finally {
      setSaving(false);
    }
  };

  const totalPages = Math.max(1, info?.pageCount ?? doc.meta.pageCount ?? 1);
  const saveShortcutRef = useRef(() => { if (hasPendingChanges && !saving) void commitPdfEdits(false); });
  saveShortcutRef.current = () => { if (hasPendingChanges && !saving) void commitPdfEdits(false); };
  useEffect(() => attachWindowSaveShortcut(() => paneRef.current, () => canEdit, () => saveShortcutRef.current()), [canEdit]);

  return (
    <div ref={paneRef} className="office-pane-body" data-testid="office-pdf-pane" data-office-view={pdfView} data-office-edit={editOpen ? "true" : "false"}>
      <div className="office-subbar">
        <div className="office-subbar-group">
          <div className="office-segmented" role="group" aria-label={L("PDF 阅读模式", "PDF Reading Mode")}>
            <button type="button" className={`office-seg-btn${pdfView === "native" ? " is-active" : ""}`} data-testid="office-pdf-mode-native" aria-pressed={pdfView === "native"} disabled={!rawUrl} onClick={() => setPdfView("native")}>
              <UiIcon name="eye" size={12} /><span>{L("原版阅读", "Native PDF")}</span>
            </button>
            <button type="button" className={`office-seg-btn${pdfView === "text" ? " is-active" : ""}`} data-testid="office-pdf-mode-text" aria-pressed={pdfView === "text"} onClick={() => setPdfView("text")}>
              <UiIcon name="file-text" size={12} /><span>{L("提取文本", "Extracted Text")}</span>
            </button>
          </div>
          {hasPendingChanges && (
            <span className="doc-pill">
              {L(`待应用 ${pageOps.length + pendingAnnotations.length + (metaDirty ? 1 : 0)} 项更改`, `${pageOps.length + pendingAnnotations.length + (metaDirty ? 1 : 0)} pending`)}
            </span>
          )}
        </div>

        <div className="office-subbar-group">
          {pdfView === "text" && onAddSelection && assetUri && doc.markdown && (
            <button
              type="button" className="office-chip-btn" data-testid="office-doc-add-selection"
              onClick={() => {
                const chosen = doc.markdown.slice(0, 800);
                const span = buildSafeTextSpan(doc.markdown, 0, chosen.length);
                if (!span) return;
                onAddSelection({
                  origin: { kind: "asset", uri: assetUri }, revision: sha256HexSync(doc.markdown),
                  target: { kind: "text", representation: "visible", span },
                  snapshot: { label: `${title} · ${L("PDF 摘录", "PDF excerpt")}`, excerpt: span.exact, images: [] },
                });
                onNotify(L("已加入会话：PDF 文本摘录", "Added PDF excerpt to conversation"), "info");
              }}
            >
              {L("摘录加入会话", "Add Excerpt")}
            </button>
          )}
          {canEdit && (
            <button type="button" className={`office-chip-btn${editOpen ? " is-active" : ""}`} data-testid="office-pdf-edit-toggle" aria-pressed={editOpen} onClick={() => setEditOpen((v) => !v)}>
              <UiIcon name="edit" size={12} /><span>{L("编辑 PDF", "Edit PDF")}</span>
            </button>
          )}
        </div>
      </div>

      <div className="office-pdf-layout">
        <div className="office-pdf-viewer-col">
          {effectiveRawUrl && (
            <iframe
              key={pdfRev}
              src={effectiveRawUrl}
              title={title}
              className={`office-pdf-iframe${pdfView !== "native" ? " is-hidden" : ""}`}
              aria-hidden={pdfView !== "native"}
              data-testid="office-pdf-iframe"
            />
          )}
          {(pdfView === "text" || !effectiveRawUrl) && (
            <div className="office-word-scroll">
              <article className="office-word-page">
                <MarkdownView content={doc.markdown} emptyText={L("无可提取文本内容", "No extracted text content")} />
              </article>
            </div>
          )}
        </div>

        {editOpen && canEdit && (
          <aside className="office-pdf-inspector" data-testid="office-pdf-editor-panel">
            <div className="office-subbar-group" style={{ justifyContent: "space-between" }}>
              <button type="button" className={`office-chip-btn${hasPendingChanges ? " is-primary" : ""}`} data-testid="office-save-pdf-btn" disabled={!hasPendingChanges || saving} onClick={() => { void commitPdfEdits(false); }}>
                <UiIcon name="save" size={11} /><span>{saving ? L("保存中...", "Saving...") : L("保存 PDF", "Save PDF")}</span>
              </button>
              <button type="button" className="office-chip-btn" data-testid="office-save-pdf-as-btn" disabled={saving} onClick={() => { void commitPdfEdits(true); }}>
                <UiIcon name="copy" size={11} /><span>{saving ? L("保存中...", "Saving...") : L("另存副本", "Save Copy")}</span>
              </button>
            </div>

            {infoLoading && <div style={{ fontSize: 11.5, color: "var(--text-2)" }}>{L("正在读取 PDF 页面结构...", "Loading PDF structure...")}</div>}
            {infoError && <div style={{ fontSize: 11.5, color: "var(--red)" }}>{infoError}</div>}

            {/* 1. Page Management */}
            <div className="office-pdf-section">
              <div className="office-pdf-section-title">
                <span>{L(`页面管理 (${info?.pages.length ?? 0} 页)`, `Pages (${info?.pages.length ?? 0})`)}</span>
                {pageOps.length > 0 && (
                  <button type="button" className="office-chip-btn" onClick={() => setPageOps([])}>
                    {L(`撤销 ${pageOps.length} 项`, `Clear ${pageOps.length}`)}
                  </button>
                )}
              </div>
              {(info?.pages ?? []).map((p) => (
                <div key={p.index} className="office-pdf-page-row">
                  <span className="mono">{L(`第 ${p.index + 1} 页`, `P${p.index + 1}`)} · {Math.round(p.width)}x{Math.round(p.height)} · {p.rotation}deg</span>
                  <div className="office-subbar-group">
                    <button type="button" className="office-chip-btn" data-testid={`office-pdf-rotate-${p.index}`} title={L("顺时针旋转 90 度", "Rotate 90 deg")} onClick={() => queueOp({ op: "rotate", pageIndex: p.index, deltaDegrees: 90 })}>
                      <UiIcon name="rotate-ccw" size={10} />
                    </button>
                    <button type="button" className="office-chip-btn" data-testid={`office-pdf-move-up-${p.index}`} disabled={p.index <= 0} onClick={() => queueOp({ op: "move", fromIndex: p.index, toIndex: p.index - 1 })}>
                      <UiIcon name="chevron-up" size={10} />
                    </button>
                    <button type="button" className="office-chip-btn" data-testid={`office-pdf-move-down-${p.index}`} disabled={p.index >= (info?.pages.length ?? 1) - 1} onClick={() => queueOp({ op: "move", fromIndex: p.index, toIndex: p.index + 1 })}>
                      <UiIcon name="chevron-down" size={10} />
                    </button>
                    <button type="button" className="office-chip-btn is-danger" data-testid={`office-pdf-delete-${p.index}`} disabled={(info?.pages.length ?? 1) <= 1} onClick={() => queueOp({ op: "delete", pageIndex: p.index })}>
                      <UiIcon name="trash" size={10} />
                    </button>
                  </div>
                </div>
              ))}
              <input type="text" className="office-field-input" placeholder={L("新页面标题（可选）", "New page title (optional)")} value={newPageTitle} onChange={(e) => setNewPageTitle(e.target.value)} />
              <input type="text" className="office-field-input" placeholder={L("新页面正文（可选）", "New page body (optional)")} value={newPageBody} onChange={(e) => setNewPageBody(e.target.value)} />
              <button type="button" className="office-chip-btn" data-testid="office-pdf-add-page" onClick={handleQueueAddPage}>
                <UiIcon name="plus" size={11} /><span>{L("插入文字页", "Insert Text Page")}</span>
              </button>
              {pageOps.length > 0 && (
                <div className="office-subbar-group" data-testid="office-pdf-op-queue">
                  {pageOps.map((op, idx) => (
                    <button key={idx} type="button" className="office-chip-btn" data-testid={`office-pdf-op-chip-${idx}`} title={L("点击移除此项操作", "Click to remove queued operation")} onClick={() => setPageOps((prev) => prev.filter((_, i) => i !== idx))}>
                      <span>{formatPdfPageOpChip(op, L)}</span><span aria-hidden="true">×</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* 2. Text Annotation / Watermark */}
            <div className="office-pdf-section">
              <div className="office-pdf-section-title">
                <span>{L("文本批注 / 水印", "Annotation / Watermark")}</span>
                {annotations.length > 0 && <span className="doc-pill">{annotations.length}</span>}
              </div>
              <div className="office-subbar-group" style={{ justifyContent: "space-between" }}>
                <span style={{ fontSize: 11, color: "var(--text-2)" }}>{L("目标页", "Page")}</span>
                <div className="office-subbar-group">
                  <button type="button" className="office-chip-btn" disabled={annotPage <= 0} onClick={() => setAnnotPage((p) => Math.max(0, p - 1))}>-</button>
                  <span className="mono" style={{ fontSize: 11 }}>{annotPage + 1} / {totalPages}</span>
                  <button type="button" className="office-chip-btn" disabled={annotPage >= totalPages - 1} onClick={() => setAnnotPage((p) => Math.min(totalPages - 1, p + 1))}>+</button>
                </div>
              </div>
              <input type="text" className="office-field-input" data-testid="office-pdf-annot-text" placeholder={L("输入中文或英文批注/水印...", "Enter annotation or watermark text...")} value={annotText} onChange={(e) => setAnnotText(e.target.value)} />
              <div className="office-subbar-group">
                {PDF_ANNOT_POSITIONS.map((pos) => (
                  <button key={pos.id} type="button" className={`office-chip-btn${annotPos === pos.id ? " is-active" : ""}`} onClick={() => setAnnotPos(pos.id)}>{L(pos.zh, pos.en)}</button>
                ))}
              </div>
              <div className="office-subbar-group" style={{ justifyContent: "space-between" }}>
                <div className="office-subbar-group">
                  <span style={{ fontSize: 11, color: "var(--text-2)" }}>{L("字号", "Size")}</span>
                  <button type="button" className="office-chip-btn" onClick={() => setAnnotSize((s) => Math.max(10, s - 2))}>-</button>
                  <span className="mono" style={{ fontSize: 11 }}>{annotSize}pt</span>
                  <button type="button" className="office-chip-btn" onClick={() => setAnnotSize((s) => Math.min(48, s + 2))}>+</button>
                </div>
                <button type="button" className="office-chip-btn" data-testid="office-pdf-annot-add" disabled={!annotText.trim()} onClick={handleQueueAnnotation}>
                  <UiIcon name="plus" size={11} /><span>{L("加入批注", "Queue Note")}</span>
                </button>
              </div>
              {annotations.length > 0 && (
                <div className="office-subbar-group" data-testid="office-pdf-annot-queue">
                  {annotations.map((ann, idx) => (
                    <button key={idx} type="button" className="office-chip-btn" data-testid={`office-pdf-annot-chip-${idx}`} title={L("点击移除此项批注", "Click to remove queued annotation")} onClick={() => setAnnotations((prev) => prev.filter((_, i) => i !== idx))}>
                      <span>{formatPdfAnnotChip(ann, L)}</span><span aria-hidden="true">×</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* 3. Document Metadata */}
            <div className="office-pdf-section">
              <div className="office-pdf-section-title"><span>{L("文档元信息", "Document Metadata")}</span></div>
              <label className="office-field-label">
                <span>{L("标题", "Title")}</span>
                <input type="text" className="office-field-input" data-testid="office-pdf-meta-title" value={meta.title} onChange={(e) => { setMeta((m) => ({ ...m, title: e.target.value })); setMetaDirty(true); }} />
              </label>
              <label className="office-field-label">
                <span>{L("作者", "Author")}</span>
                <input type="text" className="office-field-input" data-testid="office-pdf-meta-author" value={meta.author} onChange={(e) => { setMeta((m) => ({ ...m, author: e.target.value })); setMetaDirty(true); }} />
              </label>
              <label className="office-field-label">
                <span>{L("主题", "Subject")}</span>
                <input type="text" className="office-field-input" data-testid="office-pdf-meta-subject" value={meta.subject} onChange={(e) => { setMeta((m) => ({ ...m, subject: e.target.value })); setMetaDirty(true); }} />
              </label>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
