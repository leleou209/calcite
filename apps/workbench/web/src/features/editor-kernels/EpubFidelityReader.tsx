/**
 * High-Fidelity EPUB E-Book Reader (`EpubFidelityReader`) powered by `epubjs`.
 *
 * Fetches the raw `.epub` archive via authenticated `rawUrl` and renders original book
 * typography, CSS styles, embedded illustrations, interactive TOC, and page navigation offline.
 */
import { useEffect, useRef, useState } from "react";
import type { Book, NavItem, Rendition } from "epubjs";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";

export interface EpubFidelityReaderProps {
  rawUrl: string;
  authToken?: string;
  fontSize: number;
  onFallbackToChapterView?: () => void;
}

function applyCalciteEpubTheme(rendition: Rendition, fontSize: number): void {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return;
  const cs = getComputedStyle(document.documentElement);
  const bg = cs.getPropertyValue("--surface-1").trim() || "transparent";
  const fg = cs.getPropertyValue("--text-1").trim() || "inherit";
  const accent = cs.getPropertyValue("--accent-solid").trim() || "inherit";
  rendition.themes.default({
    body: {
      background: `${bg} !important`,
      color: `${fg} !important`,
      "font-family": "'EF Sans', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif !important",
      "line-height": "1.8 !important",
      padding: "12px 24px !important",
    },
    "p, li, div, span": { color: `${fg} !important` },
    a: { color: `${accent} !important` },
    img: { "max-width": "100% !important", height: "auto !important" },
  });
  rendition.themes.fontSize(`${fontSize}px`);
}

export function EpubFidelityReader(props: EpubFidelityReaderProps) {
  const { rawUrl, authToken, fontSize, onFallbackToChapterView } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const renditionRef = useRef<Rendition | null>(null);
  const [toc, setToc] = useState<NavItem[]>([]);
  const [tocOpen, setTocOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !rawUrl) return;
    let cancelled = false;
    let book: Book | null = null;
    setLoading(true);
    setError(null);
    host.innerHTML = "";

    const headers: Record<string, string> = {};
    if (authToken) headers.Authorization = `Bearer ${authToken}`;

    const run = async () => {
      const resp = await fetch(rawUrl, { headers });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = await resp.arrayBuffer();
      if (cancelled || !hostRef.current) return;
      const mod = await import("epubjs");
      const ePubFactory = mod.default;
      if (cancelled || !hostRef.current) return;
      book = ePubFactory(buf);
      const rendition = book.renderTo(hostRef.current, {
        width: "100%",
        height: "100%",
        spread: "none",
      });
      renditionRef.current = rendition;
      applyCalciteEpubTheme(rendition, fontSize);
      await rendition.display();
      const nav = await book.loaded.navigation;
      if (!cancelled) {
        setToc(nav?.toc ?? []);
        setLoading(false);
      }
    };

    const themeObs =
      typeof document !== "undefined" && typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            if (renditionRef.current) applyCalciteEpubTheme(renditionRef.current, fontSize);
          })
        : null;
    themeObs?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-color-scheme", "data-theme"] });

    void run().catch((err) => {
      if (!cancelled) {
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    });

    return () => {
      cancelled = true;
      themeObs?.disconnect();
      renditionRef.current = null;
      try { book?.destroy(); } catch (err) { console.debug("[EpubFidelityReader] destroy skipped:", err); }
    };
  }, [rawUrl, authToken]);

  useEffect(() => {
    try { renditionRef.current?.themes.fontSize(`${fontSize}px`); } catch (err) { console.debug("[EpubFidelityReader] fontSize skipped:", err); }
  }, [fontSize]);

  return (
    <div className="epub-fidelity-stage" data-testid="epub-fidelity-reader" data-editor-kernel="epubjs">
      <div className="epub-fidelity-bar">
        <div className="office-subbar-group">
          {toc.length > 0 && (
            <button type="button" className={`office-chip-btn${tocOpen ? " is-active" : ""}`} onClick={() => setTocOpen((v) => !v)}>
              <UiIcon name="book-open" size={11} /><span>{L(`原书目录 (${toc.length})`, `Book TOC (${toc.length})`)}</span>
            </button>
          )}
          <span className="kernel-status-pill mono">epubjs</span>
        </div>
        <div className="office-subbar-group">
          <button type="button" className="office-chip-btn" onClick={() => { void renditionRef.current?.prev(); }}>
            <UiIcon name="chevron-left" size={11} /><span>{L("上一页", "Prev")}</span>
          </button>
          <button type="button" className="office-chip-btn" onClick={() => { void renditionRef.current?.next(); }}>
            <span>{L("下一页", "Next")}</span><UiIcon name="chevron-right" size={11} />
          </button>
        </div>
      </div>

      {loading && (
        <div className="ide-empty-state">
          <UiIcon name="refresh" size={16} />
          <p className="ide-empty-desc">{L("正在以原版图文排版加载 EPUB…", "Loading high-fidelity EPUB layout…")}</p>
        </div>
      )}
      {error && (
        <div className="ide-empty-state">
          <UiIcon name="alert" size={18} />
          <p className="ide-empty-desc">{L(`原版 EPUB 渲染失败：${error}`, `EPUB render failed: ${error}`)}</p>
          {onFallbackToChapterView && (
            <button type="button" className="office-chip-btn" onClick={onFallbackToChapterView}>
              {L("切回章节精读", "Switch to Chapter View")}
            </button>
          )}
        </div>
      )}

      <div className="office-ebook-layout" style={{ flex: 1, minHeight: 0 }}>
        {tocOpen && toc.length > 0 && (
          <aside className="office-ebook-toc">
            <div className="office-ebook-toc-list">
              {toc.map((item, idx) => (
                <button
                  key={`${item.href}-${idx}`}
                  type="button"
                  className="office-ebook-toc-item"
                  onClick={() => { void renditionRef.current?.display(item.href); }}
                >
                  <span className="office-ebook-toc-idx">{idx + 1}</span>
                  <span className="office-ebook-toc-title">{item.label.trim()}</span>
                </button>
              ))}
            </div>
          </aside>
        )}
        <div ref={hostRef} className="epub-fidelity-host" />
      </div>
    </div>
  );
}
