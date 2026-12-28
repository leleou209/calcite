/**
 * Dedicated E-Book Reader Studio Pane (`OfficeEbookReaderPane`, Track D2).
 *
 * Supports `.epub`, `.mobi`, `.azw3`, `.azw`, and `.fb2` with chapter TOC sidebar,
 * live chapter search, adjustable font size (`12..22px`), DRM protection notice card,
 * one-click convert to editable `.docx`, and persisted chapter/font progress.
 */
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { UiIcon } from "../../components/icons.tsx";
import { MarkdownView } from "../../components/MarkdownField.tsx";
import { SearchInput } from "../../components/SearchInput.tsx";
import { buildSafeTextSpan, sha256HexSync, type SelectionCaptureInput } from "../../lib/conversation-annotations.ts";
import { notifyMountsChanged } from "../../lib/desktop-bridge.ts";
import { estimateReadingMetrics } from "../../lib/document-studio-helpers.ts";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import type { PersistedDocViewState } from "../../lib/workbench-tab-persistence.ts";
import type { ParsedOfficeDocResult } from "../../types.ts";
import { deriveDocxSiblingPath } from "./office-pane-helpers.ts";

const LazyEpubFidelityReader = lazy(() =>
  import("../editor-kernels/EpubFidelityReader.tsx").then((m) => ({ default: m.EpubFidelityReader })),
);

export interface OfficeEbookReaderPaneProps {
  doc: ParsedOfficeDocResult;
  title: string;
  alias?: string;
  relativePath?: string;
  assetUri?: string;
  rawUrl?: string;
  authToken?: string;
  client?: WorkspaceIdeClient;
  persistedView?: PersistedDocViewState;
  onPersistedViewChange?: (patch: Partial<PersistedDocViewState>) => void;
  onOpenFile?: (path: string, opts?: { mountAlias?: string }) => void;
  onFileSaved?: (path: string) => void;
  onOpenExternal?: () => void;
  onAddSelection?: (capture: SelectionCaptureInput) => void;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

interface BookChapter {
  idx: number;
  title: string;
  body: string;
}

function decodeFontSizeFromZoom(zoom: number | undefined): number {
  if (typeof zoom !== "number" || !Number.isFinite(zoom)) return 15;
  if (zoom >= 12 && zoom <= 22) return Math.round(zoom);
  if (zoom >= 60 && zoom <= 200) return Math.max(12, Math.min(22, Math.round((zoom / 100) * 15)));
  return 15;
}

function encodeFontSizeToZoom(px: number): number {
  return Math.round((Math.max(12, Math.min(22, px)) / 15) * 100);
}

export function OfficeEbookReaderPane(props: OfficeEbookReaderPaneProps) {
  const {
    doc, title, alias, relativePath, assetUri, rawUrl, authToken, client, persistedView,
    onPersistedViewChange, onOpenFile, onFileSaved, onOpenExternal, onAddSelection, onNotify,
  } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const canFidelityEpub = Boolean(rawUrl && !doc.bookMeta?.drmProtected && /\.epub$/i.test(relativePath || title));
  const [fidelityEpub, setFidelityEpub] = useState<boolean>(canFidelityEpub);

  const chapters = useMemo<BookChapter[]>(() => {
    if (doc.pages && doc.pages.length > 0) {
      return doc.pages.map((p, idx) => ({
        idx,
        title: (p.title ?? "").trim() || L(`第 ${idx + 1} 章`, `Chapter ${idx + 1}`),
        body: p.text ?? "",
      }));
    }
    return [{ idx: 0, title: doc.title || title, body: doc.markdown ?? "" }];
  }, [doc, title, locale]);

  const [tocOpen, setTocOpen] = useState(true);
  const [chapterIdx, setChapterIdxState] = useState<number>(() => {
    const saved = typeof persistedView?.sheetIdx === "number" && persistedView.sheetIdx >= 0 ? Math.floor(persistedView.sheetIdx) : 0;
    return Math.min(saved, Math.max(0, chapters.length - 1));
  });
  const [fontSize, setFontSizeState] = useState<number>(() => decodeFontSizeFromZoom(persistedView?.zoom));
  const [searchQuery, setSearchQuery] = useState("");
  const [converting, setConverting] = useState(false);
  const readerScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const saved = typeof persistedView?.sheetIdx === "number" && persistedView.sheetIdx >= 0 ? Math.floor(persistedView.sheetIdx) : 0;
    setChapterIdxState(Math.min(saved, Math.max(0, chapters.length - 1)));
    setFontSizeState(decodeFontSizeFromZoom(persistedView?.zoom));
  }, [relativePath, chapters.length]);

  const safeIdx = Math.min(chapterIdx, Math.max(0, chapters.length - 1));
  const activeChapter = chapters[safeIdx]!;
  const isDrm = Boolean(doc.bookMeta?.drmProtected);

  const setChapterIdx = (next: number) => {
    const clamped = Math.max(0, Math.min(chapters.length - 1, next));
    setChapterIdxState(clamped);
    onPersistedViewChange?.({ sheetIdx: clamped });
    if (readerScrollRef.current) readerScrollRef.current.scrollTop = 0;
  };

  const stepFontSize = (delta: -1 | 1) => {
    const next = Math.max(12, Math.min(22, fontSize + delta));
    setFontSizeState(next);
    onPersistedViewChange?.({ zoom: encodeFontSizeToZoom(next) });
  };

  const filteredChapters = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return chapters;
    return chapters.filter((c) => c.title.toLowerCase().includes(q) || c.body.toLowerCase().includes(q));
  }, [chapters, searchQuery]);

  const handleConvertToDocx = async () => {
    if (!client || converting || isDrm) return;
    setConverting(true);
    try {
      let targetPath = alias === "workspace"
        ? deriveDocxSiblingPath(relativePath, title)
        : `extracted/${deriveDocxSiblingPath(title, title).split("/").pop() || "ebook.docx"}`;
      try {
        const stem = targetPath.replace(/\.docx$/i, "");
        const stemBase = stem.split("/").pop() || stem;
        const listing = await client.listFiles({ q: stemBase, limit: 200 });
        const existing = new Set((listing.files ?? []).map((f) => f.path.replace(/\\/g, "/").toLowerCase()));
        if (existing.has(targetPath.toLowerCase())) {
          let seq = 1;
          while (existing.has(`${stem}-${seq}.docx`.toLowerCase()) && seq < 100) seq += 1;
          targetPath = `${stem}-${seq}.docx`;
        }
      } catch (err) {
        console.debug("[OfficeEbookReaderPane] listFiles collision check skipped:", err);
      }
      await client.saveOfficeDocx({ path: targetPath, markdown: doc.markdown || activeChapter.body, title: doc.title || title });
      notifyMountsChanged();
      onFileSaved?.(targetPath);
      onNotify(L(`已转换并打开 ${targetPath}`, `Converted and opened ${targetPath}`), "success");
      onOpenFile?.(targetPath, { mountAlias: "workspace" });
    } catch (err) {
      onNotify(L(`转为 .docx 失败：${(err as Error).message}`, `Convert to .docx failed: ${(err as Error).message}`), "error");
    } finally {
      setConverting(false);
    }
  };

  const handleAddSelection = () => {
    if (!onAddSelection || !assetUri || !activeChapter.body) return;
    const sel = typeof window !== "undefined" ? window.getSelection()?.toString().trim() : "";
    const chosen = sel || activeChapter.body.slice(0, 800);
    const idx = activeChapter.body.indexOf(chosen);
    const span = buildSafeTextSpan(activeChapter.body, Math.max(0, idx), Math.max(0, idx) + chosen.length);
    if (!span) return;
    onAddSelection({
      origin: { kind: "asset", uri: assetUri },
      revision: sha256HexSync(`${safeIdx}:${activeChapter.title}:${activeChapter.body}`),
      target: { kind: "text", representation: "visible", span },
      snapshot: { label: `${doc.title || title} · ${activeChapter.title}`, excerpt: span.exact, images: [] },
    });
    onNotify(L(`已加入会话：${activeChapter.title}`, `Added excerpt from ${activeChapter.title}`), "info");
  };

  const metaParts = [doc.bookMeta?.author, doc.bookMeta?.language, doc.bookMeta?.publisher].filter(Boolean);
  const reading = useMemo(() => (isDrm ? { minutes: 0 } : estimateReadingMetrics(activeChapter.body)), [activeChapter.body, isDrm]);

  return (
    <div className="office-pane-body" data-testid="office-ebook-pane" data-ebook-chapter={safeIdx}>
      <div className="office-subbar">
        <div className="office-subbar-group">
          {canFidelityEpub && (
            <button type="button" className={`office-chip-btn${fidelityEpub ? " is-active" : ""}`} data-testid="ebook-fidelity-toggle" onClick={() => setFidelityEpub((v) => !v)}>
              <UiIcon name="book-open" size={12} /><span>{fidelityEpub ? L("原版图文", "Original EPUB") : L("章节精读", "Chapters")}</span>
            </button>
          )}
          {!fidelityEpub && (
            <button type="button" className={`office-chip-btn${tocOpen ? " is-active" : ""}`} data-testid="ebook-toc-toggle" aria-expanded={tocOpen} onClick={() => setTocOpen((v) => !v)}>
              <UiIcon name="book-open" size={12} /><span>{L(`目录 (${chapters.length} 章)`, `TOC (${chapters.length})`)}</span>
            </button>
          )}
          <span className="doc-pill" data-testid="ebook-meta-pill" title={metaParts.join(" · ") || doc.title || title}>
            {doc.title || title}{metaParts.length > 0 ? ` · ${metaParts.join(" · ")}` : ""}
          </span>
          {reading.minutes > 0 && (
            <span className="doc-pill" data-testid="ebook-reading-time">
              <UiIcon name="clock" size={11} /><span>{L(`约 ${reading.minutes} 分钟`, `~${reading.minutes} min read`)}</span>
            </span>
          )}
        </div>

        <div className="office-subbar-group">
          {!fidelityEpub && (
            <SearchInput value={searchQuery} onChange={setSearchQuery} placeholder={L("检索章节内容...", "Search chapters...")} ariaLabel={L("检索章节内容", "Search chapters")} testId="ebook-search-input" clearTestId="ebook-search-clear" style={{ width: 155 }} />
          )}
          <button type="button" className="office-chip-btn" data-testid="ebook-font-dec" aria-label={L("缩小字号", "Decrease font size")} disabled={fontSize <= 12} onClick={() => stepFontSize(-1)}>A-</button>
          <span className="mono subtle" style={{ fontSize: 11 }}>{fontSize}px</span>
          <button type="button" className="office-chip-btn" data-testid="ebook-font-inc" aria-label={L("放大字号", "Increase font size")} disabled={fontSize >= 22} onClick={() => stepFontSize(1)}>A+</button>
          {onAddSelection && assetUri && !isDrm && (
            <button type="button" className="office-chip-btn" data-testid="office-doc-add-selection" onClick={handleAddSelection}><span>{L("摘录加入会话", "Add Excerpt")}</span></button>
          )}
          {client && !isDrm && (
            <button type="button" className="office-chip-btn is-primary" data-testid="ebook-convert-docx-btn" disabled={converting} onClick={() => { void handleConvertToDocx(); }}>
              <UiIcon name="file-text" size={11} /><span>{converting ? L("转换中...", "Converting...") : L("转为 .docx", "Convert to .docx")}</span>
            </button>
          )}
        </div>
      </div>

      {isDrm ? (
        <div className="office-ebook-drm-wrap">
          <div className="office-ebook-drm-card" data-testid="ebook-drm-notice">
            <UiIcon name="lock" size={22} />
            <h3>{doc.title || title}</h3>
            <p>
              {doc.readOnlyReason ||
                L(
                  "检测到该电子书受 DRM 数字版权加密保护，方解石不会破解加密内容。您可以使用本机授权阅读器打开阅读。",
                  "This e-book is DRM-protected. Calcite will not bypass encryption; open it with your authorized desktop reader.",
                )}
            </p>
            {metaParts.length > 0 && <span className="doc-pill">{metaParts.join(" · ")}</span>}
            {doc.absPath && onOpenExternal && (
              <button type="button" className="office-chip-btn is-primary" onClick={onOpenExternal}>
                <UiIcon name="external-link" size={12} />
                <span>{L("用本机软件打开", "Open with System Reader")}</span>
              </button>
            )}
          </div>
        </div>
      ) : fidelityEpub && canFidelityEpub && rawUrl ? (
        <Suspense fallback={<div className="ide-empty-state"><UiIcon name="refresh" size={16} /><p className="ide-empty-desc">{L("正在加载 epubjs 阅读引擎…", "Loading epubjs reader…")}</p></div>}>
          <LazyEpubFidelityReader rawUrl={rawUrl} authToken={authToken} fontSize={fontSize} onFallbackToChapterView={() => setFidelityEpub(false)} />
        </Suspense>
      ) : (
        <div className="office-ebook-layout">
          {tocOpen && (
            <aside className="office-ebook-toc" aria-label={L("电子书章节目录", "Book Chapters")}>
              <div className="office-ebook-toc-list" data-testid="ebook-toc-list">
                {filteredChapters.length === 0 ? (
                  <div className="office-ebook-toc-empty">{L("未匹配到章节", "No matching chapters")}</div>
                ) : (
                  filteredChapters.map((ch) => (
                    <button
                      key={ch.idx}
                      type="button"
                      className={`office-ebook-toc-item${ch.idx === safeIdx ? " is-active" : ""}`}
                      data-testid={`ebook-toc-item-${ch.idx}`}
                      onClick={() => setChapterIdx(ch.idx)}
                    >
                      <span className="office-ebook-toc-idx">{ch.idx + 1}</span>
                      <span className="office-ebook-toc-title">{ch.title}</span>
                    </button>
                  ))
                )}
              </div>
            </aside>
          )}

          <div className="office-ebook-reader-col">
            <div ref={readerScrollRef} className="office-ebook-scroll">
              <article className="office-ebook-page" style={{ fontSize: `${fontSize}px` }}>
                <header className="office-ebook-chapter-head">
                  <span className="mono subtle" style={{ fontSize: 11 }}>
                    {L(`第 ${safeIdx + 1} / ${chapters.length} 章`, `Chapter ${safeIdx + 1} of ${chapters.length}`)}
                  </span>
                  <h2>{activeChapter.title}</h2>
                </header>
                <MarkdownView
                  content={activeChapter.body}
                  emptyText={L("本章无正文内容", "Empty chapter")}
                  style={{ fontSize: `${fontSize}px`, lineHeight: 1.78 }}
                />
              </article>
            </div>

            <footer className="office-ebook-footer">
              <button
                type="button"
                className="office-chip-btn"
                data-testid="ebook-prev-chapter"
                disabled={safeIdx <= 0}
                onClick={() => setChapterIdx(safeIdx - 1)}
              >
                <UiIcon name="chevron-left" size={12} />
                <span>{L("上一章", "Previous")}</span>
              </button>
              <span className="mono subtle" style={{ fontSize: 11.5 }}>
                {L(`第 ${safeIdx + 1} / ${chapters.length} 章`, `Chapter ${safeIdx + 1} / ${chapters.length}`)}
              </span>
              <button
                type="button"
                className="office-chip-btn"
                data-testid="ebook-next-chapter"
                disabled={safeIdx >= chapters.length - 1}
                onClick={() => setChapterIdx(safeIdx + 1)}
              >
                <span>{L("下一章", "Next")}</span>
                <UiIcon name="chevron-right" size={12} />
              </button>
            </footer>
          </div>
        </div>
      )}
    </div>
  );
}
