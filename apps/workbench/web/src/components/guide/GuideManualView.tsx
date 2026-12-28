/**
 * 使用手册页签 1（「使用说明」）专业三栏文档阅读器：
 * - 左栏：全文检索（支持命中摘要）+ 五大功能大类总览 + 17 章分组导航；
 * - 中栏：五大类卡片总览 / 完整 GFM Markdown 说明书正文（多级标题、对照表格、分步教程、代码块、提示块、结构示意图）；
 * - 右栏（宽屏）：自动解析的本页大纲（On This Page TOC），点击平滑滚动定位。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useLocale } from "../../lib/i18n.ts";
import { IconClose, UiIcon } from "../icons.tsx";
import {
  GUIDE_MANUAL_CATEGORIES,
  GUIDE_MANUAL_CHAPTERS,
  type GuideJumpTarget,
  type GuideManualChapter,
  type GuideManualChapterId,
} from "../quick-start-guide-content.ts";
import { ManualDiagramSlot } from "./ManualDiagramSlot.tsx";
import {
  extractManualHeadings,
  extractSearchSnippet,
  getManualMarkdown,
  getManualSearchHaystack,
  makeHeadingAnchorId,
} from "./manual-docs-loader.ts";

const REMARK_PLUGINS = [remarkGfm];

export interface GuideManualViewProps {
  L: (zh: string, en: string) => string;
  selectedChapter: GuideManualChapterId;
  onSelectChapter: (chapter: GuideManualChapterId) => void;
  canJump: (target: GuideJumpTarget) => boolean;
  onJump: (target: GuideJumpTarget) => void;
}

function chapterMatchesQuery(chapter: GuideManualChapter, q: string): boolean {
  if (!q) return true;
  const meta = [
    chapter.navZh,
    chapter.navEn,
    chapter.titleZh,
    chapter.titleEn,
    chapter.summaryZh,
    chapter.summaryEn,
    chapter.entryZh,
    chapter.entryEn,
  ]
    .join("\n")
    .toLowerCase();
  if (meta.includes(q)) return true;
  return getManualSearchHaystack(chapter.id).includes(q);
}

function ManualMarkdownArticle({ markdown }: { markdown: string }) {
  let headingSeq = 0;
  return (
    <div className="qsg-doc-prose" data-testid="guide-manual-markdown">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        components={{
          h2: ({ children }: { children?: ReactNode }) => {
            const id = makeHeadingAnchorId(headingSeq++);
            return <h2 id={id}>{children}</h2>;
          },
          h3: ({ children }: { children?: ReactNode }) => {
            const id = makeHeadingAnchorId(headingSeq++);
            return <h3 id={id}>{children}</h3>;
          },
          table: ({ children }: { children?: ReactNode }) => (
            <div className="qsg-doc-table-wrap">
              <table>{children}</table>
            </div>
          ),
          a: ({ href, children }: { href?: string; children?: ReactNode }) => (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          ),
        }}
      >
        {markdown}
      </ReactMarkdown>
    </div>
  );
}

export function GuideManualView({
  L,
  selectedChapter,
  onSelectChapter,
  canJump,
  onJump,
}: GuideManualViewProps) {
  const [locale] = useLocale();
  const [manualQuery, setManualQuery] = useState("");
  const [activeHeadingId, setActiveHeadingId] = useState<string>("");
  const manualBodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (manualBodyRef.current) {
      manualBodyRef.current.scrollTop = 0;
    }
    setActiveHeadingId("");
  }, [selectedChapter]);

  const queryNorm = manualQuery.trim().toLowerCase();
  const chapterIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    GUIDE_MANUAL_CHAPTERS.forEach((ch, idx) => map.set(ch.id, idx + 1));
    return map;
  }, []);

  const filteredGroups = useMemo(
    () =>
      GUIDE_MANUAL_CATEGORIES.map((category) => ({
        category,
        chapters: GUIDE_MANUAL_CHAPTERS.filter(
          (ch) => ch.categoryId === category.id && chapterMatchesQuery(ch, queryNorm),
        ),
      })).filter((group) => group.chapters.length > 0),
    [queryNorm],
  );

  const activeChapterIdx =
    selectedChapter === "overview"
      ? -1
      : GUIDE_MANUAL_CHAPTERS.findIndex((ch) => ch.id === selectedChapter);
  const activeChapter = activeChapterIdx >= 0 ? GUIDE_MANUAL_CHAPTERS[activeChapterIdx]! : null;
  const activeCategory = activeChapter
    ? GUIDE_MANUAL_CATEGORIES.find((cat) => cat.id === activeChapter.categoryId) ?? null
    : null;
  const prevChapter = activeChapterIdx > 0 ? GUIDE_MANUAL_CHAPTERS[activeChapterIdx - 1]! : null;
  const nextChapter =
    activeChapterIdx >= 0 && activeChapterIdx < GUIDE_MANUAL_CHAPTERS.length - 1
      ? GUIDE_MANUAL_CHAPTERS[activeChapterIdx + 1]!
      : null;

  const activeMarkdown = useMemo(
    () => (activeChapter ? getManualMarkdown(activeChapter.id, locale) : ""),
    [activeChapter, locale],
  );

  const tocHeadings = useMemo(
    () => (activeMarkdown ? extractManualHeadings(activeMarkdown) : []),
    [activeMarkdown],
  );

  const scrollToHeading = (headingId: string): void => {
    const container = manualBodyRef.current;
    if (!container) return;
    const target = container.querySelector<HTMLElement>(`#${headingId}`);
    if (!target) return;
    setActiveHeadingId(headingId);
    target.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <div className={`qsg-manual-layout ${activeChapter && tocHeadings.length > 0 ? "has-toc" : ""}`} data-testid="guide-manual-panel">
      <aside className="qsg-manual-sidebar">
        <div className="qsg-manual-search-wrap">
          <span className="qsg-manual-search-icon" aria-hidden="true">
            <UiIcon name="search" size={12} />
          </span>
          <input
            type="text"
            className="qsg-manual-search"
            data-testid="guide-manual-search"
            value={manualQuery}
            onChange={(e) => setManualQuery(e.target.value)}
            placeholder={L("全文搜索功能、参数或快捷键…", "Full-text search features or keys…")}
            aria-label={L("搜索使用手册", "Search manual")}
          />
          {manualQuery && (
            <button
              type="button"
              className="qsg-manual-search-clear"
              onClick={() => setManualQuery("")}
              aria-label={L("清空搜索", "Clear search")}
            >
              <IconClose size={11} />
            </button>
          )}
        </div>

        <nav className="qsg-manual-nav" aria-label={L("使用说明目录", "Manual chapters")}>
          <button
            type="button"
            className={`qsg-manual-nav-btn is-overview ${selectedChapter === "overview" ? "active" : ""}`}
            data-testid="guide-manual-chapter-overview"
            aria-current={selectedChapter === "overview" ? "page" : undefined}
            onClick={() => onSelectChapter("overview")}
          >
            <span className="qsg-manual-nav-icon" aria-hidden="true">
              <UiIcon name="grid" size={13} />
            </span>
            <span className="qsg-manual-nav-label">{L("五大功能大类总览", "All 5 Feature Groups")}</span>
            <span className="qsg-manual-nav-count">{GUIDE_MANUAL_CHAPTERS.length}</span>
          </button>

          {filteredGroups.length === 0 ? (
            <p className="qsg-manual-empty">
              {L("未找到匹配内容，请换个关键词。", "No matching manual content.")}
            </p>
          ) : (
            filteredGroups.map(({ category, chapters }, groupIdx) => (
              <div key={category.id} className={`qsg-manual-cat-group ${groupIdx === 0 ? "is-first" : ""}`}>
                <div className="qsg-manual-cat-label">
                  <span className="qsg-manual-cat-icon" aria-hidden="true">
                    <UiIcon name={category.icon} size={12} />
                  </span>
                  <span>{L(category.titleZh, category.titleEn)}</span>
                </div>
                <div className="qsg-manual-cat-items">
                  {chapters.map((chapter) => {
                    const isActive = selectedChapter === chapter.id;
                    const num = chapterIndexMap.get(chapter.id) ?? 0;
                    const snippet = queryNorm
                      ? extractSearchSnippet(getManualMarkdown(chapter.id, locale), queryNorm)
                      : null;
                    return (
                      <button
                        key={chapter.id}
                        type="button"
                        className={`qsg-manual-nav-btn ${isActive ? "active" : ""} ${snippet ? "has-snippet" : ""}`}
                        data-testid={`guide-manual-chapter-${chapter.id}`}
                        aria-current={isActive ? "page" : undefined}
                        onClick={() => onSelectChapter(chapter.id)}
                      >
                        <div className="qsg-manual-nav-row">
                          <span className="qsg-manual-nav-num">{String(num).padStart(2, "0")}</span>
                          <span className="qsg-manual-nav-icon" aria-hidden="true">
                            <UiIcon name={chapter.icon} size={12} />
                          </span>
                          <span className="qsg-manual-nav-label">{L(chapter.navZh, chapter.navEn)}</span>
                        </div>
                        {snippet && <span className="qsg-manual-nav-snippet">{snippet}</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </nav>
      </aside>

      <article className="qsg-manual-content" ref={manualBodyRef}>
        <div className="qsg-manual-content-inner">
          {!activeChapter ? (
            <div className="qsg-overview-wrap" data-testid="guide-manual-overview">
              <div className="qsg-manual-hero">
                <div className="qsg-manual-hero-head">
                  <span className="qsg-manual-hero-icon" aria-hidden="true">
                    <UiIcon name="book-open" size={16} />
                  </span>
                  <div className="qsg-manual-hero-text">
                    <h3 className="qsg-manual-chapter-title">
                      {L(
                        `方解石完整产品说明书：${GUIDE_MANUAL_CATEGORIES.length} 大类 · ${GUIDE_MANUAL_CHAPTERS.length} 章详解`,
                        `Calcite Complete User Manual: ${GUIDE_MANUAL_CATEGORIES.length} Groups · ${GUIDE_MANUAL_CHAPTERS.length} Chapters`,
                      )}
                    </h3>
                    <p className="qsg-manual-chapter-summary">
                      {L(
                        "每章均包含「定位与适用场景、界面区域对照表、标准操作步骤、参数与模式详解、安全边界与常见问题排查」。点击任意模块立即阅读，或点右上角全屏图标展开宽幅阅读。",
                        "Each chapter provides positioning, UI reference tables, step-by-step workflows, parameter guides, guardrails, and troubleshooting. Click any module to read.",
                      )}
                    </p>
                  </div>
                </div>
              </div>

              <div className="qsg-overview-list">
                {(filteredGroups.length > 0
                  ? filteredGroups
                  : GUIDE_MANUAL_CATEGORIES.map((category) => ({
                      category,
                      chapters: GUIDE_MANUAL_CHAPTERS.filter((ch) => ch.categoryId === category.id),
                    }))
                ).map(({ category, chapters }) => (
                  <section
                    key={category.id}
                    className="qsg-cat-card"
                    data-testid={`guide-category-${category.id}`}
                  >
                    <div className="qsg-cat-card-head">
                      <span className="qsg-cat-card-icon" aria-hidden="true">
                        <UiIcon name={category.icon} size={14} />
                      </span>
                      <div className="qsg-cat-card-meta">
                        <h4 className="qsg-cat-card-title">{L(category.titleZh, category.titleEn)}</h4>
                        <p className="qsg-cat-card-summary">{L(category.summaryZh, category.summaryEn)}</p>
                      </div>
                      <span className="qsg-cat-card-count">
                        {L(`${chapters.length} 章`, `${chapters.length}`)}
                      </span>
                    </div>
                    <div className="qsg-cat-modules">
                      {chapters.map((chapter) => {
                        const num = chapterIndexMap.get(chapter.id) ?? 0;
                        return (
                          <button
                            key={chapter.id}
                            type="button"
                            className="qsg-cat-module-btn"
                            data-testid={`guide-overview-open-${chapter.id}`}
                            onClick={() => onSelectChapter(chapter.id)}
                          >
                            <div className="qsg-cat-module-top">
                              <span className="qsg-cat-module-num">{String(num).padStart(2, "0")}</span>
                              <UiIcon name={chapter.icon} size={13} />
                              <span className="qsg-cat-module-name">{L(chapter.navZh, chapter.navEn)}</span>
                            </div>
                            <p className="qsg-cat-module-desc">{L(chapter.summaryZh, chapter.summaryEn)}</p>
                          </button>
                        );
                      })}
                    </div>
                  </section>
                ))}
              </div>
            </div>
          ) : (
            <>
              <div className="qsg-manual-top-row">
                <div className="qsg-manual-breadcrumb">
                  <button
                    type="button"
                    className="qsg-crumb-link"
                    onClick={() => onSelectChapter("overview")}
                  >
                    {L("五大功能大类", "All Categories")}
                  </button>
                  <span className="qsg-readiness-sep" aria-hidden="true">/</span>
                  {activeCategory && (
                    <span className="qsg-crumb-cat">{L(activeCategory.titleZh, activeCategory.titleEn)}</span>
                  )}
                </div>
                <div className="qsg-manual-actions">
                  {activeChapter.actions
                    .filter((action) => canJump(action.target))
                    .map((action) => (
                      <button
                        key={`${activeChapter.id}-${action.target}`}
                        type="button"
                        className={`qsg-act ${action.primary ? "primary" : ""}`}
                        data-testid={`guide-manual-action-${action.target}`}
                        onClick={() => onJump(action.target)}
                      >
                        {L(action.labelZh, action.labelEn)}
                      </button>
                    ))}
                </div>
              </div>

              <header className="qsg-manual-doc-header">
                <div className="qsg-manual-hero-head">
                  <span className="qsg-manual-hero-icon" aria-hidden="true">
                    <UiIcon name={activeChapter.icon} size={16} />
                  </span>
                  <div className="qsg-manual-hero-text">
                    <h3 className="qsg-manual-doc-title">
                      {L(activeChapter.titleZh, activeChapter.titleEn)}
                    </h3>
                    <p className="qsg-manual-doc-lead">
                      {L(activeChapter.summaryZh, activeChapter.summaryEn)}
                    </p>
                  </div>
                </div>
                <div className="qsg-manual-entry-bar">
                  <span className="qsg-manual-entry-tag">{L("界面入口", "Where to open")}</span>
                  <span className="qsg-manual-entry-text">
                    {L(activeChapter.entryZh, activeChapter.entryEn)}
                  </span>
                </div>
              </header>

              <ManualDiagramSlot chapterId={activeChapter.id} L={L} />

              <ManualMarkdownArticle markdown={activeMarkdown} />

              <div className="qsg-manual-bottom-bar">
                <div className="qsg-manual-pager">
                  {prevChapter ? (
                    <button
                      type="button"
                      className="qsg-act"
                      onClick={() => onSelectChapter(prevChapter.id)}
                    >
                      <UiIcon name="chevron-left" size={11} />
                      {L(`上一章：${prevChapter.navZh}`, `Prev: ${prevChapter.navEn}`)}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="qsg-act"
                      onClick={() => onSelectChapter("overview")}
                    >
                      <UiIcon name="chevron-left" size={11} />
                      {L("返回五大功能大类", "Back to Overview")}
                    </button>
                  )}
                </div>
                <div className="qsg-manual-pager">
                  {nextChapter && (
                    <button
                      type="button"
                      className="qsg-act primary"
                      onClick={() => onSelectChapter(nextChapter.id)}
                    >
                      {L(`下一章：${nextChapter.navZh}`, `Next: ${nextChapter.navEn}`)}
                      <UiIcon name="chevron-right" size={11} />
                    </button>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </article>

      {activeChapter && tocHeadings.length > 0 && (
        <aside className="qsg-manual-toc" aria-label={L("本页大纲", "On this page")} data-testid="guide-manual-toc">
          <div className="qsg-manual-toc-title">{L("本页目录", "On This Page")}</div>
          <nav className="qsg-manual-toc-list">
            {tocHeadings.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`qsg-manual-toc-btn level-${item.level} ${activeHeadingId === item.id ? "active" : ""}`}
                onClick={() => scrollToHeading(item.id)}
              >
                {item.text}
              </button>
            ))}
          </nav>
        </aside>
      )}
    </div>
  );
}
