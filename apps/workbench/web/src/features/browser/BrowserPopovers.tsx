/**
 * @calcite/workbench —— 内置浏览器浮层集合（搜索引擎切换 / 收藏编辑 / 全局书签 / 最近访问）。
 */
import type { FormEvent } from "react";
import { UiIcon } from "../../components/icons.tsx";
import type { BrowserSearchEngineId } from "../../lib/builtin-components-prefs.ts";
import {
  BROWSER_SEARCH_ENGINES,
  DEFAULT_BOOKMARK_FOLDER,
  extractDisplayHost,
  extractSiteBadgeLetter,
  formatRelativeVisitTime,
  isHttpUrl,
  type BrowserBookmark,
  type BrowserHistoryEntry,
} from "../../lib/browser-state-store.ts";
import type { ActivePopover } from "./types.ts";

export interface BrowserPopoversProps {
  L: (zh: string, en: string) => string;
  locale: "zh-CN" | "en-US";
  activePopover: ActivePopover;
  setActivePopover: (next: ActivePopover) => void;
  activeUrl: string;
  searchEngineId: BrowserSearchEngineId;
  customSearchUrlTemplate: string;
  cookieTooltip: string;
  handleSelectEngine: (nextId: BrowserSearchEngineId) => void;
  handleOpenBrowserSettings?: () => void;
  bookmarkEditTitle: string;
  setBookmarkEditTitle: (v: string) => void;
  bookmarkEditFolder: string;
  setBookmarkEditFolder: (v: string) => void;
  handleSaveBookmarkEdit: (ev: FormEvent) => void;
  handleRemoveCurrentBookmark: () => void;
  showBookmarksBar: boolean;
  onToggleBookmarksBar: () => void;
  popoverFilter: string;
  setPopoverFilter: (v: string) => void;
  filteredBookmarks: BrowserBookmark[];
  filteredHistory: BrowserHistoryEntry[];
  historyCount: number;
  navigateOmnibox: (rawTarget: string, opts?: { newTab?: boolean }) => void;
  handleSaveAsWebNode: (overrideUrl?: string) => void;
  onDeleteBookmark: (id: string) => void;
  onDeleteHistory: (id: string) => void;
  onClearHistory: () => void;
}

export function BrowserPopovers(p: BrowserPopoversProps) {
  const { L, locale, activePopover } = p;

  if (activePopover === "engine") {
    return (
      <div className="browser-dock-popover is-left" data-testid="browser-dock-engine-popover">
        <div className="browser-dock-popover-head">
          <span>{L("默认搜索引擎", "Default Search Engine")}</span>
          {p.handleOpenBrowserSettings && (
            <button
              type="button"
              className="browser-ntp-link-btn"
              onClick={() => {
                p.setActivePopover("none");
                p.handleOpenBrowserSettings?.();
              }}
            >
              {L("自定义", "Custom")}
            </button>
          )}
        </div>
        <div className="browser-dock-popover-list">
          {BROWSER_SEARCH_ENGINES.filter((item) => item.id !== "custom" || Boolean(p.customSearchUrlTemplate)).map((item) => (
            <button
              key={item.id}
              type="button"
              className={`browser-dock-popover-item ${p.searchEngineId === item.id ? "is-active" : ""}`}
              onClick={() => p.handleSelectEngine(item.id)}
            >
              <span className="browser-dock-popover-item-title">
                {locale === "en-US" ? item.nameEn : item.nameZh}
              </span>
              {p.searchEngineId === item.id && <UiIcon name="check" size={12} />}
            </button>
          ))}
        </div>
        <div className="browser-dock-popover-foot">{p.cookieTooltip}</div>
      </div>
    );
  }

  if (activePopover === "bookmark-edit" && isHttpUrl(p.activeUrl)) {
    return (
      <form
        className="browser-dock-popover is-right browser-dock-bm-edit"
        data-testid="browser-dock-bookmark-editor"
        onSubmit={p.handleSaveBookmarkEdit}
      >
        <div className="browser-dock-popover-head">
          <span>{L("编辑收藏", "Edit Bookmark")}</span>
        </div>
        <label className="browser-dock-bm-field">
          <span>{L("名称", "Title")}</span>
          <input type="text" value={p.bookmarkEditTitle} onChange={(ev) => p.setBookmarkEditTitle(ev.target.value)} autoFocus />
        </label>
        <label className="browser-dock-bm-field">
          <span>{L("分组", "Folder")}</span>
          <input
            type="text"
            value={p.bookmarkEditFolder}
            onChange={(ev) => p.setBookmarkEditFolder(ev.target.value)}
            placeholder={DEFAULT_BOOKMARK_FOLDER}
          />
        </label>
        <div className="browser-dock-bm-actions">
          <button type="button" className="btn tiny ghost" onClick={p.handleRemoveCurrentBookmark}>
            {L("移除", "Remove")}
          </button>
          <button type="submit" className="btn tiny primary">
            {L("完成", "Done")}
          </button>
        </div>
      </form>
    );
  }

  if (activePopover === "bookmarks") {
    return (
      <div className="browser-dock-popover is-right is-wide" data-testid="browser-dock-bookmarks-popover">
        <div className="browser-dock-popover-head">
          <span>{L("全局网页收藏夹", "Global Bookmarks")}</span>
          <button type="button" className="browser-ntp-link-btn" onClick={p.onToggleBookmarksBar}>
            {p.showBookmarksBar ? L("隐藏书签栏", "Hide bar") : L("显示书签栏", "Show bar")}
          </button>
        </div>
        <div className="browser-dock-popover-search">
          <UiIcon name="search" size={12} />
          <input
            type="text"
            value={p.popoverFilter}
            onChange={(ev) => p.setPopoverFilter(ev.target.value)}
            placeholder={L("筛选收藏夹…", "Filter bookmarks…")}
            autoFocus
          />
        </div>
        <div className="browser-dock-popover-list is-scroll">
          {p.filteredBookmarks.length === 0 ? (
            <div className="browser-dock-popover-empty">{L("暂无匹配的收藏站点", "No matching bookmarks")}</div>
          ) : (
            p.filteredBookmarks.map((bm) => (
              <div key={bm.id} className="browser-dock-popover-entry">
                <button
                  type="button"
                  className="browser-dock-popover-entry-main"
                  title={bm.url}
                  onClick={(ev) => p.navigateOmnibox(bm.url, { newTab: ev.ctrlKey || ev.metaKey })}
                >
                  <span className="browser-ntp-site-badge is-sm">{extractSiteBadgeLetter(bm.title, bm.url)}</span>
                  <span className="browser-dock-popover-entry-text">
                    <strong>{bm.title}</strong>
                    <span>{`${bm.folder} · ${extractDisplayHost(bm.url)}`}</span>
                  </span>
                </button>
                <div className="browser-dock-popover-entry-ops">
                  <button
                    type="button"
                    className="browser-ntp-mini-btn"
                    title={L("新标签打开", "Open in new tab")}
                    onClick={() => p.navigateOmnibox(bm.url, { newTab: true })}
                  >
                    <UiIcon name="external-link" size={11} />
                  </button>
                  <button
                    type="button"
                    className="browser-ntp-mini-btn"
                    title={L("存为画布网页节点", "Save as canvas Web Node")}
                    onClick={() => p.handleSaveAsWebNode(bm.url)}
                  >
                    <UiIcon name="plus" size={11} />
                  </button>
                  <button
                    type="button"
                    className="browser-ntp-mini-btn danger"
                    title={L("删除", "Delete")}
                    onClick={() => p.onDeleteBookmark(bm.id)}
                  >
                    <UiIcon name="trash" size={11} />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  if (activePopover === "history") {
    return (
      <div className="browser-dock-popover is-right is-wide" data-testid="browser-dock-history-popover">
        <div className="browser-dock-popover-head">
          <span>{L("最近访问", "Recently Visited")}</span>
          {p.historyCount > 0 && (
            <button type="button" className="browser-ntp-link-btn" onClick={p.onClearHistory}>
              {L("清空全部", "Clear all")}
            </button>
          )}
        </div>
        <div className="browser-dock-popover-search">
          <UiIcon name="search" size={12} />
          <input
            type="text"
            value={p.popoverFilter}
            onChange={(ev) => p.setPopoverFilter(ev.target.value)}
            placeholder={L("搜索最近访问记录…", "Search recent visits…")}
            autoFocus
          />
        </div>
        <div className="browser-dock-popover-list is-scroll">
          {p.filteredHistory.length === 0 ? (
            <div className="browser-dock-popover-empty">{L("暂无访问记录", "No recent visits")}</div>
          ) : (
            p.filteredHistory.slice(0, 40).map((item) => (
              <div key={item.id} className="browser-dock-popover-entry">
                <button
                  type="button"
                  className="browser-dock-popover-entry-main"
                  title={item.url}
                  onClick={(ev) => p.navigateOmnibox(item.url, { newTab: ev.ctrlKey || ev.metaKey })}
                >
                  <span className="browser-ntp-history-dot">
                    <UiIcon name="globe" size={11} />
                  </span>
                  <span className="browser-dock-popover-entry-text">
                    <strong>{item.title}</strong>
                    <span>{`${extractDisplayHost(item.url)} · ${formatRelativeVisitTime(item.visitedAt, locale)}`}</span>
                  </span>
                </button>
                <div className="browser-dock-popover-entry-ops">
                  <button
                    type="button"
                    className="browser-ntp-mini-btn"
                    title={L("新标签打开", "Open in new tab")}
                    onClick={() => p.navigateOmnibox(item.url, { newTab: true })}
                  >
                    <UiIcon name="external-link" size={11} />
                  </button>
                  <button
                    type="button"
                    className="browser-ntp-mini-btn danger"
                    title={L("删除记录", "Remove")}
                    onClick={() => p.onDeleteHistory(item.id)}
                  >
                    <UiIcon name="close" size={10} />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  return null;
}
