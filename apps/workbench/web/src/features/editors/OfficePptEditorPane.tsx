/**
 * PowerPoint (.pptx) 16:9 Presentation Viewer & Direct Slide Editor Pane (Track O2).
 *
 * View-first: Left 16:9 filmstrip + centered 16:9 slide stage + prev/next + grid overview toggle +
 * selectable slide objects & speaker notes, plus toggleable Slide Editor with add/move/delete
 * slides and direct `.pptx` OOXML write-back via `/api/workspace/office/save-pptx`.
 */
import { Suspense, lazy, useEffect, useRef, useState } from "react";
import type { WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { UiIcon } from "../../components/icons.tsx";
import { buildSafeTextSpan, sha256HexSync, type SelectionCaptureInput } from "../../lib/conversation-annotations.ts";
import { notifyMountsChanged } from "../../lib/desktop-bridge.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import type { ParsedOfficeDocResult } from "../../types.ts";
import { attachWindowSaveShortcut } from "../workbench-dock/editor-buffer-store.ts";
import { isEditableEventTarget, pptObjectKindLabel } from "./office-pane-helpers.ts";

const LazyPptxFidelityPreview = lazy(() =>
  import("../editor-kernels/PptxFidelityPreview.tsx").then((m) => ({ default: m.PptxFidelityPreview })),
);

export interface OfficePptEditorPaneProps {
  doc: ParsedOfficeDocResult;
  title: string;
  alias?: string;
  relativePath?: string;
  assetUri?: string;
  rawUrl?: string;
  authToken?: string;
  readonly?: boolean;
  client?: WorkspaceIdeClient;
  onDirtyChange?: (dirty: boolean) => void;
  onDocUpdated: (nextDoc: ParsedOfficeDocResult) => void;
  onFileSaved?: (path: string) => void;
  onAddSelection?: (capture: SelectionCaptureInput) => void;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

type ParsedSlide = NonNullable<ParsedOfficeDocResult["pages"]>[number];

interface SlideDraft {
  title: string;
  text: string;
  notes: string;
  origIndex: number;
  part?: string;
  objects?: ParsedSlide["objects"];
  warnings?: string[];
}

function cloneSlides(doc: ParsedOfficeDocResult): SlideDraft[] {
  const pages = doc.pages && doc.pages.length > 0 ? doc.pages : [{ index: 1, title: doc.title, text: doc.markdown || "" }];
  return pages.map((s, idx) => ({
    title: s.title ?? `Slide ${idx + 1}`, text: s.text ?? "", notes: s.notes ?? "",
    origIndex: s.displayIndex ?? s.index ?? idx + 1, part: s.part, objects: s.objects, warnings: s.warnings,
  }));
}

export function OfficePptEditorPane(props: OfficePptEditorPaneProps) {
  const { doc, title, alias, relativePath, assetUri, rawUrl, authToken, readonly, client, onDirtyChange, onDocUpdated, onFileSaved, onAddSelection, onNotify } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const [slides, setSlides] = useState<SlideDraft[]>(() => cloneSlides(doc));
  const [activeIdx, setActiveIdx] = useState(0);
  const [gridView, setGridView] = useState(false);
  const [fidelityMode, setFidelityMode] = useState<boolean>(false);
  const [fidelityRev, setFidelityRev] = useState(0);
  const [editMode, setEditMode] = useState(false);
  const [notesOpen, setNotesOpen] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const slidesRef = useRef(slides); slidesRef.current = slides;
  const dirtyRef = useRef(dirty); dirtyRef.current = dirty;
  const paneRef = useRef<HTMLDivElement | null>(null);
  const onDirtyRef = useRef(onDirtyChange);
  onDirtyRef.current = onDirtyChange;
  useEffect(() => { onDirtyRef.current?.(dirty); }, [dirty]);
  useEffect(() => () => { onDirtyRef.current?.(false); }, []);

  useEffect(() => {
    const next = cloneSlides(doc);
    slidesRef.current = next;
    setSlides(next);
    setActiveIdx((prev) => Math.min(prev, Math.max(0, next.length - 1)));
    dirtyRef.current = false;
    setDirty(false);
  }, [doc, relativePath]);

  const safeIdx = Math.min(activeIdx, Math.max(0, slides.length - 1));
  const current = slides[safeIdx]!;
  const canSave = Boolean(client && !readonly && alias === "workspace" && relativePath);

  const updateCurrent = (patch: Partial<Pick<SlideDraft, "title" | "text" | "notes">>) => {
    const next = slidesRef.current.map((s, idx) => (idx === safeIdx ? { ...s, ...patch } : s));
    slidesRef.current = next;
    setSlides(next);
    dirtyRef.current = true;
    setDirty(true);
  };

  const handleAddSlide = () => {
    const cur = slidesRef.current;
    const insertAt = safeIdx + 1;
    const nextSlide: SlideDraft = { title: L(`新幻灯片 ${cur.length + 1}`, `Slide ${cur.length + 1}`), text: L("在此输入要点内容", "Add bullet points here"), notes: "", origIndex: cur.length + 1 };
    const next = [...cur.slice(0, insertAt), nextSlide, ...cur.slice(insertAt)];
    slidesRef.current = next; dirtyRef.current = true;
    setSlides(next); setActiveIdx(insertAt); setDirty(true);
  };

  const handleDuplicateSlide = () => {
    const cur = slidesRef.current;
    const src = cur[safeIdx];
    if (!src) return;
    const insertAt = safeIdx + 1;
    const copy: SlideDraft = { ...src, title: `${src.title} (${L("副本", "Copy")})`, origIndex: cur.length + 1 };
    const next = [...cur.slice(0, insertAt), copy, ...cur.slice(insertAt)];
    slidesRef.current = next; dirtyRef.current = true;
    setSlides(next); setActiveIdx(insertAt); setDirty(true);
  };

  const handleMoveSlide = (delta: -1 | 1) => {
    const target = safeIdx + delta;
    if (target < 0 || target >= slidesRef.current.length) return;
    const copy = slidesRef.current.slice();
    const [moved] = copy.splice(safeIdx, 1);
    copy.splice(target, 0, moved!);
    slidesRef.current = copy; dirtyRef.current = true;
    setSlides(copy); setActiveIdx(target); setDirty(true);
  };

  const handleDeleteSlide = () => {
    if (slidesRef.current.length <= 1) return;
    const next = slidesRef.current.filter((_, idx) => idx !== safeIdx);
    slidesRef.current = next; dirtyRef.current = true;
    setSlides(next); setActiveIdx(Math.max(0, safeIdx - 1)); setDirty(true);
  };

  const handleSave = async () => {
    if (!canSave || !client || !relativePath || saving) return;
    setSaving(true);
    try {
      const res = await client.saveOfficePptx({
        path: relativePath,
        title,
        slides: slidesRef.current.map((s) => ({ title: s.title, text: s.text, ...(s.notes.trim() ? { notes: s.notes } : {}) })),
      });
      dirtyRef.current = false;
      setDirty(false);
      setFidelityRev((r) => r + 1);
      onDocUpdated(res.parsed);
      notifyMountsChanged();
      onFileSaved?.(relativePath);
      onNotify(L(`已保存演示文稿 ${title}`, `Saved presentation ${title}`), "success");
    } catch (err) {
      onNotify(L(`保存 .pptx 失败：${(err as Error).message}`, `Failed to save .pptx: ${(err as Error).message}`), "error");
    } finally {
      setSaving(false);
    }
  };

  const renderSlideMetaAndObjects = (slide: SlideDraft, pageNum: number) => {
    const slidePart = slide.part ?? `ppt/slides/slide${pageNum}.xml`;
    const pageRevision = sha256HexSync(JSON.stringify({ part: slidePart, title: slide.title, text: slide.text, objects: slide.objects }));
    return (
      <>
        {slide.objects && slide.objects.length > 0 && (
          <div className="office-ppt-meta-box" data-testid={`office-ppt-objects-${pageNum}`}>
            <span style={{ fontSize: 11, color: "var(--text-3)", fontWeight: 600 }}>
              {L(`本页元素（列表选择 · ${slide.objects.length} 项）`, `Slide Elements (${slide.objects.length})`)}
            </span>
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {slide.objects.map((obj) => {
                const pathKey = obj.shapePath.join("/");
                const kLabel = pptObjectKindLabel(obj.kind, L);
                const noImgHint = obj.kind === "picture" && !obj.text ? L("（仅有对象名称，未附构图）", " (name only)") : "";
                return (
                  <button
                    key={pathKey} type="button" className="office-chip-btn"
                    style={{ justifyContent: "space-between", height: "auto", padding: "5px 8px" }}
                    data-testid={`office-ppt-obj-${pageNum}-${pathKey}`} disabled={!onAddSelection || !assetUri}
                    onClick={() => {
                      if (!onAddSelection || !assetUri) return;
                      const span = obj.text ? buildSafeTextSpan(obj.text, 0, obj.text.length) ?? undefined : undefined;
                      onAddSelection({
                        origin: { kind: "asset", uri: assetUri }, revision: pageRevision,
                        target: { kind: "slideObject", part: slidePart, page: pageNum, shapePath: obj.shapePath, objectType: obj.kind, ...(obj.bounds ? { bounds: obj.bounds } : {}), ...(span ? { span } : {}) },
                        snapshot: { label: `${title} · ${L(`第 ${pageNum} 页`, `Slide ${pageNum}`)} · ${kLabel} ${obj.name}`, excerpt: obj.text || `${kLabel}「${obj.name}」${noImgHint}`, images: [] },
                      });
                      onNotify(L(`已加入会话：第 ${pageNum} 页 ${kLabel}「${obj.name}」`, `Added slide ${pageNum} ${kLabel}`), "info");
                    }}
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      <b>[{kLabel}]</b> {obj.name}{obj.text ? ` — ${obj.text.replace(/\s+/g, " ").slice(0, 32)}` : noImgHint}
                    </span>
                    <span className="mono subtle" style={{ fontSize: 10 }}>#{pathKey}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {slide.notes && (
          <div className="office-ppt-meta-box">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
              <button type="button" className="office-chip-btn" onClick={() => setNotesOpen((v) => !v)}>
                <UiIcon name={notesOpen ? "chevron-down" : "chevron-right"} size={10} />
                <span>{L("演讲者备注", "Speaker Notes")}</span>
              </button>
              {onAddSelection && assetUri && (
                <button
                  type="button" className="office-chip-btn" data-testid={`office-ppt-add-notes-${pageNum}`}
                  onClick={() => {
                    const span = buildSafeTextSpan(slide.notes, 0, slide.notes.length);
                    if (!span) return;
                    onAddSelection({
                      origin: { kind: "asset", uri: assetUri }, revision: pageRevision,
                      target: { kind: "slideText", part: slidePart, page: pageNum, block: "notes", span },
                      snapshot: { label: `${title} · ${L(`第 ${pageNum} 页 · 演讲者备注`, `Slide ${pageNum} Notes`)}`, excerpt: slide.notes, images: [] },
                    });
                    onNotify(L(`已加入会话：第 ${pageNum} 页演讲者备注`, `Added slide ${pageNum} notes`), "info");
                  }}
                >
                  {L("备注加入会话", "Add Notes")}
                </button>
              )}
            </div>
            {notesOpen && <div style={{ fontSize: 11.5, color: "var(--text-2)", whiteSpace: "pre-wrap" }}>{slide.notes}</div>}
          </div>
        )}
      </>
    );
  };

  const saveShortcutRef = useRef(() => { if (dirtyRef.current) void handleSave(); });
  saveShortcutRef.current = () => { if (dirtyRef.current) void handleSave(); };
  useEffect(() => attachWindowSaveShortcut(() => paneRef.current, () => canSave, () => saveShortcutRef.current()), [canSave]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (isEditableEventTarget(e.target)) return;
      const pane = paneRef.current;
      if (!pane || pane.offsetParent === null) return;
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && activeEl !== document.body && !pane.contains(activeEl)) return;
      e.preventDefault();
      setActiveIdx((i) => (e.key === "ArrowLeft" ? Math.max(0, i - 1) : Math.min(slidesRef.current.length - 1, i + 1)));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div ref={paneRef} className="office-pane-body" data-testid="office-ppt-pane" data-office-edit={editMode ? "true" : "false"}>
      <div className="office-subbar">
        <div className="office-subbar-group">
          <button type="button" className="office-chip-btn" disabled={safeIdx <= 0} aria-label={L("上一页", "Previous Slide")} onClick={() => setActiveIdx((i) => Math.max(0, i - 1))}><UiIcon name="chevron-left" size={11} /></button>
          <span className="doc-pill">{safeIdx + 1} / {slides.length}</span>
          <button type="button" className="office-chip-btn" disabled={safeIdx >= slides.length - 1} aria-label={L("下一页", "Next Slide")} onClick={() => setActiveIdx((i) => Math.min(slides.length - 1, i + 1))}><UiIcon name="chevron-right" size={11} /></button>
          {rawUrl && (
            <button type="button" className={`office-chip-btn${fidelityMode && !gridView && !editMode ? " is-active" : ""}`} data-testid="office-ppt-fidelity-toggle" onClick={() => { setFidelityMode((v) => !v); setGridView(false); setEditMode(false); }}>
              <UiIcon name="presentation" size={11} /><span>{fidelityMode ? L("原版幻灯片", "Original Slides") : L("结构视图", "Structured")}</span>
            </button>
          )}
          <button type="button" className={`office-chip-btn${gridView ? " is-active" : ""}`} data-testid="office-ppt-grid-toggle" aria-pressed={gridView} onClick={() => { setGridView((v) => !v); setFidelityMode(false); }}>
            <UiIcon name={gridView ? "presentation" : "grid"} size={11} /><span>{gridView ? L("单页放映", "Single Slide") : L("网格总览", "Grid View")}</span>
          </button>
        </div>

        <div className="office-subbar-group">
          {canSave && (
            <>
              <button type="button" className="office-chip-btn" data-testid="office-ppt-dup-slide" onClick={() => { handleDuplicateSlide(); setFidelityMode(false); }}>
                <UiIcon name="copy" size={11} /><span>{L("复制当前页", "Duplicate Slide")}</span>
              </button>
              <button type="button" className={`office-chip-btn${editMode ? " is-active" : ""}`} data-testid="office-ppt-edit-toggle" aria-pressed={editMode} onClick={() => { setEditMode((v) => !v); setGridView(false); setFidelityMode(false); }}>
                <UiIcon name="edit" size={11} /><span>{editMode ? L("收起编辑", "Done Editing") : L("编辑幻灯片", "Edit Slides")}</span>
              </button>
              <button type="button" className={`office-chip-btn${dirty ? " is-primary" : ""}`} data-testid="office-save-pptx-btn" disabled={!dirty || saving} onClick={() => { void handleSave(); }}>
                <UiIcon name="save" size={11} /><span>{saving ? L("保存中...", "Saving...") : dirty ? L("保存 .pptx", "Save .pptx") : L("已保存", "Saved")}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {fidelityMode && rawUrl && !gridView && !editMode ? (
        <Suspense fallback={<div className="ide-empty-state"><UiIcon name="refresh" size={16} /><p className="ide-empty-desc">{L("正在加载 pptx-preview 引擎…", "Loading pptx-preview…")}</p></div>}>
          <LazyPptxFidelityPreview rawUrl={rawUrl} authToken={authToken} reloadKey={fidelityRev} onFallbackToStructured={() => setFidelityMode(false)} />
        </Suspense>
      ) : gridView ? (
        <div className="office-ppt-grid">
          {slides.map((slide, idx) => (
            <article
              key={`${slide.origIndex}-${idx}`} className="office-ppt-meta-box"
              data-testid={`office-ppt-slide-${idx + 1}`} style={{ width: "auto", cursor: "pointer" }}
              onClick={() => { setActiveIdx(idx); setGridView(false); }}
            >
              <span className="office-ppt-thumb-num">{L(`第 ${idx + 1} 页`, `Slide ${idx + 1}`)}</span>
              <strong style={{ fontSize: 13.5 }}>{slide.title}</strong>
              <pre className="office-ppt-stage-body" style={{ fontSize: 11.5 }}>{slide.text || L("（本页无正文文本）", "(No body text)")}</pre>
            </article>
          ))}
        </div>
      ) : (
        <div className="office-ppt-layout">
          <aside className="office-ppt-filmstrip" aria-label={L("幻灯片缩略图", "Slide Filmstrip")}>
            {slides.map((s, idx) => (
              <button key={`${s.origIndex}-${idx}`} type="button" className={`office-ppt-thumb${idx === safeIdx ? " is-active" : ""}`} data-testid={`office-ppt-thumb-${idx + 1}`} onClick={() => setActiveIdx(idx)}>
                <span className="office-ppt-thumb-num">{idx + 1}</span>
                <span className="office-ppt-thumb-title">{s.title || L(`第 ${idx + 1} 页`, `Slide ${idx + 1}`)}</span>
                <span className="office-ppt-thumb-body">{s.text}</span>
              </button>
            ))}
            {canSave && (
              <button type="button" className="office-chip-btn" data-testid="office-ppt-add-slide" onClick={() => { handleAddSlide(); setEditMode(true); setFidelityMode(false); }}>
                <UiIcon name="plus" size={11} /><span>{L("新建幻灯片", "New Slide")}</span>
              </button>
            )}
          </aside>

          <div className="office-ppt-stage-scroll">
            <article className="office-ppt-stage-card" data-testid={`office-ppt-slide-${safeIdx + 1}`}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }} data-testid="office-ppt-stage">
                <span className="doc-pill">{L(`第 ${safeIdx + 1} 页`, `Slide ${safeIdx + 1}`)}</span>
                {onAddSelection && assetUri && (
                  <button
                    type="button" className="office-chip-btn" data-testid={`office-ppt-add-text-${safeIdx + 1}`}
                    onClick={() => {
                      const body = current.text || current.title || "";
                      const span = buildSafeTextSpan(body, 0, body.length);
                      if (!span) return;
                      const slidePart = current.part ?? `ppt/slides/slide${safeIdx + 1}.xml`;
                      onAddSelection({
                        origin: { kind: "asset", uri: assetUri },
                        revision: sha256HexSync(`${slidePart}:${current.title}:${body}`),
                        target: { kind: "slideText", part: slidePart, page: safeIdx + 1, block: "body", span },
                        snapshot: { label: `${title} · ${L(`第 ${safeIdx + 1} 页 · 摘录`, `Slide ${safeIdx + 1}`)}`, excerpt: body, images: [] },
                      });
                      onNotify(L(`已加入会话：第 ${safeIdx + 1} 页摘录`, `Added slide ${safeIdx + 1} excerpt`), "info");
                    }}
                  >
                    {L("摘录加入会话", "Add Excerpt")}
                  </button>
                )}
              </div>
              <h2 className="office-ppt-stage-title">{current.title || L("未命名幻灯片", "Untitled Slide")}</h2>
              <pre className="office-ppt-stage-body">{current.text || L("（本页无正文文本）", "(No body text)")}</pre>
            </article>
            {renderSlideMetaAndObjects(current, safeIdx + 1)}
          </div>

          {editMode && (
            <aside className="office-ppt-editor-col" data-testid="office-ppt-editor-panel">
              <div className="office-subbar-group" style={{ justifyContent: "space-between" }}>
                <strong style={{ fontSize: 12 }}>{L(`编辑第 ${safeIdx + 1} 页`, `Edit Slide ${safeIdx + 1}`)}</strong>
                <div className="office-subbar-group">
                  <button type="button" className="office-chip-btn" data-testid="office-ppt-move-up" disabled={safeIdx <= 0} onClick={() => handleMoveSlide(-1)}>{L("上移", "Up")}</button>
                  <button type="button" className="office-chip-btn" data-testid="office-ppt-move-down" disabled={safeIdx >= slides.length - 1} onClick={() => handleMoveSlide(1)}>{L("下移", "Down")}</button>
                  <button type="button" className="office-chip-btn is-danger" data-testid="office-ppt-del-slide" disabled={slides.length <= 1} onClick={handleDeleteSlide}><UiIcon name="trash" size={11} /></button>
                </div>
              </div>
              <label className="office-field-label">
                <span>{L("幻灯片标题", "Slide Title")}</span>
                <input type="text" className="office-field-input" data-testid="office-ppt-edit-title" value={current.title} onChange={(e) => updateCurrent({ title: e.target.value })} />
              </label>
              <label className="office-field-label">
                <span>{L("正文与要点（每行一条）", "Body & Bullets (one per line)")}</span>
                <textarea className="office-field-textarea" style={{ minHeight: 150 }} data-testid="office-ppt-edit-body" value={current.text} onChange={(e) => updateCurrent({ text: e.target.value })} />
              </label>
              <label className="office-field-label">
                <span>{L("演讲者备注", "Speaker Notes")}</span>
                <textarea className="office-field-textarea" data-testid="office-ppt-edit-notes" value={current.notes} onChange={(e) => updateCurrent({ notes: e.target.value })} />
              </label>
            </aside>
          )}
        </div>
      )}
    </div>
  );
}
