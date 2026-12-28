/**
 * 内置浏览器起始页 / 新标签页（New Tab Page）。
 *
 * 替代裸 `about:blank`，集中承载：
 * 1. 中央搜索框（复用全局默认搜索引擎并支持快速切换）；
 * 2. 全局网页收藏夹卡片网格（置顶优先，支持快速新增、取消置顶、删除与存为画布节点）；
 * 3. 最近访问列表（去重时间倒序，支持当前页打开、新标签打开、单条删除与清空）。
 */
import { useState, type FormEvent } from "react";
import { UiIcon } from "./icons.tsx";
import type { BrowserSearchEngineId } from "../lib/builtin-components-prefs.ts";
import {
  BROWSER_SEARCH_ENGINES,
  DEFAULT_BOOKMARK_FOLDER,
  extractDisplayHost,
  extractSiteBadgeLetter,
  formatRelativeVisitTime,
  resolveSearchEngine,
  type BrowserBookmark,
  type BrowserHistoryEntry,
} from "../lib/browser-state-store.ts";
import { pickLocale } from "../lib/i18n.ts";

export interface BrowserNewTabPageProps {
  locale: "zh-CN" | "en-US";
  compact?: boolean;
  searchEngineId: BrowserSearchEngineId;
  customSearchUrlTemplate: string;
  bookmarks: readonly BrowserBookmark[];
  history: readonly BrowserHistoryEntry[];
  onSubmitQuery: (rawInput: string) => void;
  onOpenUrl: (url: string, opts?: { newTab?: boolean }) => void;
  onChangeEngine: (engineId: BrowserSearchEngineId) => void;
  onAddBookmark: (input: { title: string; url: string; folder?: string; pinned?: boolean }) => void;
  onTogglePinBookmark: (id: string) => void;
  onDeleteBookmark: (id: string) => void;
  onDeleteHistory: (id: string) => void;
  onClearHistory: () => void;
  onOpenSettings?: () => void;
}

export function BrowserNewTabPage({
  locale,
  compact,
  searchEngineId,
  customSearchUrlTemplate,
  bookmarks,
  history,
  onSubmitQuery,
  onOpenUrl,
  onChangeEngine,
  onAddBookmark,
  onTogglePinBookmark,
  onDeleteBookmark,
  onDeleteHistory,
  onClearHistory,
  onOpenSettings,
}: BrowserNewTabPageProps) {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [query, setQuery] = useState("");
  const [addingBookmark, setAddingBookmark] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftUrl, setDraftUrl] = useState("");
  const [draftFolder, setDraftFolder] = useState(DEFAULT_BOOKMARK_FOLDER);

  const activeEngine = resolveSearchEngine({ searchEngineId, customSearchUrlTemplate });
  const visibleBookmarks = [...bookmarks]
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
    .slice(0, compact ? 8 : 12);
  const recentHistory = history.slice(0, compact ? 8 : 12);

  const handleSearchSubmit = (ev: FormEvent): void => {
    ev.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    onSubmitQuery(trimmed);
    setQuery("");
  };

  const handleAddBookmarkSubmit = (ev: FormEvent): void => {
    ev.preventDefault();
    const rawUrl = draftUrl.trim();
    if (!rawUrl) return;
    const normalized = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    onAddBookmark({
      title: draftTitle.trim() || extractDisplayHost(normalized),
      url: normalized,
      folder: draftFolder.trim() || DEFAULT_BOOKMARK_FOLDER,
      pinned: true,
    });
    setDraftTitle("");
    setDraftUrl("");
    setAddingBookmark(false);
  };

  return (
    <div
      className={`browser-ntp ${compact ? "is-compact" : ""}`}
      data-testid="browser-ntp"
    >
      <div className="browser-ntp-inner">
        {/* Central Search Box */}
        <section className="browser-ntp-hero">
          <form className="browser-ntp-search" onSubmit={handleSearchSubmit} data-testid="browser-ntp-search-form">
            <span className="browser-ntp-search-icon" aria-hidden="true">
              <UiIcon name="search" size={15} />
            </span>
            <input
              type="text"
              className="browser-ntp-search-input"
              data-testid="browser-ntp-search-input"
              value={query}
              onChange={(ev) => setQuery(ev.target.value)}
              placeholder={L(
                `使用 ${activeEngine.nameZh} 搜索，或直接输入网址…`,
                `Search with ${activeEngine.nameEn}, or enter a URL…`,
              )}
              spellCheck={false}
              autoComplete="off"
            />
            {query.trim() && (
              <button
                type="submit"
                className="browser-ntp-search-go"
                aria-label={L("搜索", "Search")}
              >
                <UiIcon name="chevron-right" size={14} />
              </button>
            )}
          </form>

          <div className="browser-ntp-engine-pills" role="group" aria-label={L("默认搜索引擎", "Default Search Engine")}>
            {BROWSER_SEARCH_ENGINES.filter((item) => item.id !== "custom" || Boolean(customSearchUrlTemplate)).map((item) => {
              const isSelected = searchEngineId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`browser-ntp-engine-pill ${isSelected ? "is-active" : ""}`}
                  data-testid={`browser-ntp-engine-${item.id}`}
                  onClick={() => onChangeEngine(item.id)}
                >
                  {locale === "en-US" ? item.nameEn : item.shortLabel}
                </button>
              );
            })}
            {onOpenSettings && (
              <button
                type="button"
                className="browser-ntp-engine-pill is-ghost"
                title={L("配置搜索引擎与浏览器设置", "Configure search engine and browser settings")}
                onClick={onOpenSettings}
              >
                <UiIcon name="settings" size={11} />
                <span>{L("引擎设置", "Engine")}</span>
              </button>
            )}
          </div>
        </section>

        {/* Global Bookmarks */}
        <section className="browser-ntp-section" data-testid="browser-ntp-bookmarks">
          <div className="browser-ntp-section-head">
            <div className="browser-ntp-section-title">
              <UiIcon name="bookmark" size={13} />
              <span>{L("全局收藏夹", "Global Bookmarks")}</span>
              {bookmarks.length > 0 && <span className="browser-ntp-count">{bookmarks.length}</span>}
            </div>
            <button
              type="button"
              className="browser-ntp-link-btn"
              data-testid="browser-ntp-add-bookmark-btn"
              onClick={() => setAddingBookmark((prev) => !prev)}
            >
              <UiIcon name={addingBookmark ? "close" : "plus"} size={11} />
              <span>{addingBookmark ? L("取消", "Cancel") : L("添加网址", "Add site")}</span>
            </button>
          </div>

          {addingBookmark && (
            <form className="browser-ntp-add-form" onSubmit={handleAddBookmarkSubmit} data-testid="browser-ntp-add-bookmark-form">
              <input
                type="text"
                className="browser-ntp-add-input"
                value={draftTitle}
                onChange={(ev) => setDraftTitle(ev.target.value)}
                placeholder={L("名称（可选）", "Title (optional)")}
              />
              <input
                type="text"
                className="browser-ntp-add-input is-url"
                value={draftUrl}
                onChange={(ev) => setDraftUrl(ev.target.value)}
                placeholder="https://example.com"
                required
              />
              <input
                type="text"
                className="browser-ntp-add-input is-folder"
                value={draftFolder}
                onChange={(ev) => setDraftFolder(ev.target.value)}
                placeholder={L("分组", "Folder")}
              />
              <button type="submit" className="btn tiny primary">
                {L("保存", "Save")}
              </button>
            </form>
          )}

          {visibleBookmarks.length > 0 ? (
            <div className="browser-ntp-bookmark-grid">
              {visibleBookmarks.map((bm) => (
                <div key={bm.id} className="browser-ntp-bookmark-card" data-testid={`browser-ntp-bm-${bm.id}`}>
                  <button
                    type="button"
                    className="browser-ntp-bookmark-main"
                    title={`${bm.title}\n${bm.url}`}
                    onClick={(ev) => onOpenUrl(bm.url, { newTab: ev.ctrlKey || ev.metaKey })}
                  >
                    <span className="browser-ntp-site-badge" aria-hidden="true">
                      {extractSiteBadgeLetter(bm.title, bm.url)}
                    </span>
                    <span className="browser-ntp-bookmark-meta">
                      <span className="browser-ntp-bookmark-title">{bm.title}</span>
                      <span className="browser-ntp-bookmark-host">{extractDisplayHost(bm.url)}</span>
                    </span>
                  </button>
                  <div className="browser-ntp-card-actions">
                    <button
                      type="button"
                      className={`browser-ntp-mini-btn ${bm.pinned ? "is-active" : ""}`}
                      title={bm.pinned ? L("取消置顶", "Unpin") : L("置顶", "Pin")}
                      aria-label={bm.pinned ? L("取消置顶", "Unpin") : L("置顶", "Pin")}
                      onClick={() => onTogglePinBookmark(bm.id)}
                    >
                      <UiIcon name="pin" size={11} />
                    </button>
                    <button
                      type="button"
                      className="browser-ntp-mini-btn danger"
                      title={L("删除收藏", "Remove bookmark")}
                      aria-label={L("删除收藏", "Remove bookmark")}
                      onClick={() => onDeleteBookmark(bm.id)}
                    >
                      <UiIcon name="close" size={10} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="browser-ntp-empty">
              {L(
                "尚未收藏常用站点。浏览网页时点击地址栏右侧星标，或点右上角「添加网址」即可全局保存。",
                "No bookmarks yet. Click the star in the address bar while browsing or use Add site above.",
              )}
            </div>
          )}
        </section>

        {/* Recent History */}
        <section className="browser-ntp-section" data-testid="browser-ntp-history">
          <div className="browser-ntp-section-head">
            <div className="browser-ntp-section-title">
              <UiIcon name="history" size={13} />
              <span>{L("最近访问", "Recently Visited")}</span>
              {history.length > 0 && <span className="browser-ntp-count">{history.length}</span>}
            </div>
            {history.length > 0 && (
              <button
                type="button"
                className="browser-ntp-link-btn"
                data-testid="browser-ntp-clear-history"
                onClick={onClearHistory}
              >
                <UiIcon name="trash" size={11} />
                <span>{L("清空记录", "Clear")}</span>
              </button>
            )}
          </div>

          {recentHistory.length > 0 ? (
            <div className="browser-ntp-history-list">
              {recentHistory.map((item) => (
                <div key={item.id} className="browser-ntp-history-row" data-testid={`browser-ntp-hist-${item.id}`}>
                  <button
                    type="button"
                    className="browser-ntp-history-main"
                    title={item.url}
                    onClick={(ev) => onOpenUrl(item.url, { newTab: ev.ctrlKey || ev.metaKey })}
                  >
                    <span className="browser-ntp-history-dot" aria-hidden="true">
                      <UiIcon name="globe" size={12} />
                    </span>
                    <span className="browser-ntp-history-title">{item.title}</span>
                    <span className="browser-ntp-history-host">{extractDisplayHost(item.url)}</span>
                    <span className="browser-ntp-history-time">
                      {formatRelativeVisitTime(item.visitedAt, locale)}
                    </span>
                  </button>
                  <div className="browser-ntp-row-actions">
                    <button
                      type="button"
                      className="browser-ntp-mini-btn"
                      title={L("在新标签页打开", "Open in new tab")}
                      aria-label={L("在新标签页打开", "Open in new tab")}
                      onClick={() => onOpenUrl(item.url, { newTab: true })}
                    >
                      <UiIcon name="external-link" size={11} />
                    </button>
                    <button
                      type="button"
                      className="browser-ntp-mini-btn danger"
                      title={L("移出最近访问", "Remove from history")}
                      aria-label={L("移出最近访问", "Remove from history")}
                      onClick={() => onDeleteHistory(item.id)}
                    >
                      <UiIcon name="close" size={10} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="browser-ntp-empty">
              {L("暂无最近访问记录，输入网址或关键词开始浏览。", "No recent visits yet. Search or enter a URL above to begin.")}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
