/**
 * 内嵌多标签实时浏览器工作台（Live Browser Dock / Inline Full Page 薄壳组件）。
 * 控制器逻辑、Electron webview 宿主、浮层与 Web 降级视图已模块化至 `features/browser/`。
 */
import { useEffect, useMemo } from "react";
import "../styles/05-features/browser-dock-panel.css";
import { UiIcon } from "./icons.tsx";
import type { DaemonTransport } from "../api/transport.ts";
import { resolveBrowserPartition } from "../lib/builtin-components-prefs.ts";
import {
  extractDisplayHost,
  extractSiteBadgeLetter,
  isBlankTabUrl,
  isHttpUrl,
  removeBookmarkById,
  removeHistoryEntryById,
  toggleBookmarkPinned,
  upsertBookmark,
} from "../lib/browser-state-store.ts";
import { pickLocale, t, useLocale } from "../lib/i18n.ts";
import { BrowserNewTabPage } from "./BrowserNewTabPage.tsx";
import { DEFAULT_DOCK_WIDTH, formatLoadErrorSummary } from "../features/browser/types.ts";
import { TabWebViewPane } from "../features/browser/TabWebViewPane.tsx";
import { BrowserPopovers } from "../features/browser/BrowserPopovers.tsx";
import { BrowserWebFallback } from "../features/browser/BrowserWebFallback.tsx";
import { useBrowserDockController } from "../features/browser/useBrowserDockController.ts";

export interface BrowserDockProps {
  open: boolean;
  /** 内嵌整页模式：铺满内置组件工作台容器，隐藏侧边拖拽手柄与关闭按钮。 */
  inline?: boolean;
  initialUrl?: string;
  transport: DaemonTransport;
  onClose: () => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  onCreateWebSourceNode?: (url: string) => void;
  onOpenSettings?: () => void;
}

export function humanizePreviewError(raw: string, locale: "zh-CN" | "en-US"): string {
  const trimmed = String(raw ?? "").trim();
  if (
    !trimmed ||
    /fetch failed|econnrefused|enotfound|ehostunreach|enetunreach|eai_again|err_connection_refused|err_name_not_resolved|failed to fetch|networkerror/i.test(
      trimmed,
    )
  ) {
    return pickLocale(
      locale,
      "无法连接到目标地址（连接被拒绝或网络不可达）",
      "Could not connect to target URL (connection refused or unreachable)",
    );
  }
  if (/etimedout|timeout|timed out/i.test(trimmed)) {
    return pickLocale(
      locale,
      "请求目标地址超时，请确认地址可访问后重试",
      "Request to target URL timed out — verify connectivity and retry",
    );
  }
  return trimmed;
}

export function normalizeBrowserUrl(raw: string | undefined | null): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  if (/^(https?:\/\/|about:|file:\/\/)/i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/i.test(trimmed)) return `http://${trimmed}`;
  return `https://${trimmed}`;
}

export function BrowserDock({
  open,
  inline,
  initialUrl,
  transport,
  onClose,
  onNotify,
  onCreateWebSourceNode,
  onOpenSettings,
}: BrowserDockProps) {
  const [locale] = useLocale();
  const c = useBrowserDockController({
    open,
    inline,
    initialUrl,
    transport,
    locale,
    onNotify,
    onCreateWebSourceNode,
    onOpenSettings,
    normalizeBrowserUrl,
    humanizePreviewError,
  });
  const { L, desktop, compPrefs, activeTab, activeUrl } = c;
  const activePartition = resolveBrowserPartition(compPrefs.browser);

  // Listen to Electron <webview> target="_blank" / window.open requests -> open in new tab
  useEffect(() => {
    const bridge = typeof window !== "undefined" ? window.calciteDesktop : undefined;
    if (!bridge?.onBrowserNewTabRequest) return;
    return bridge.onBrowserNewTabRequest((payload) => {
      if (!isHttpUrl(payload.url)) return;
      c.openNewTab(payload.url, { background: Boolean(payload.background) });
    });
  }, [c.openNewTab]);

  const canSaveWebNode = isHttpUrl(activeUrl);
  const showNtp = isBlankTabUrl(activeUrl);

  const pinnedBarBookmarks = useMemo(
    () => [...c.bookmarks].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt).slice(0, inline ? 14 : 6),
    [c.bookmarks, inline],
  );
  const filteredBookmarks = useMemo(() => {
    const q = c.popoverFilter.trim().toLowerCase();
    return q ? c.bookmarks.filter((item) => item.title.toLowerCase().includes(q) || item.url.toLowerCase().includes(q) || item.folder.toLowerCase().includes(q)) : c.bookmarks;
  }, [c.bookmarks, c.popoverFilter]);
  const filteredHistory = useMemo(() => {
    const q = c.popoverFilter.trim().toLowerCase();
    return q ? c.history.filter((item) => item.title.toLowerCase().includes(q) || item.url.toLowerCase().includes(q)) : c.history;
  }, [c.history, c.popoverFilter]);

  const cookieTooltip =
    compPrefs.browser.cookiePolicy === "persistent"
      ? L("当前策略：持久化 Cookies（登录态自动保留）", "Policy: Persistent cookies (logins retained)")
      : compPrefs.browser.cookiePolicy === "session"
        ? L("当前策略：仅本次会话 Cookies（退出自动清空）", "Policy: Session-only cookies (cleared on exit)")
        : L("当前策略：无痕隔离模式（不写入 Cookies 与历史）", "Policy: Incognito mode (no cookies or history saved)");

  const aiControlledTab = useMemo(() => {
    if (!c.agentActivity.busy) return undefined;
    return typeof c.agentActivity.webContentsId === "number"
      ? c.tabs.find((item) => item.webContentsId === c.agentActivity.webContentsId)
      : activeTab;
  }, [activeTab, c.agentActivity.busy, c.agentActivity.webContentsId, c.tabs]);

  const workBrowserByTabId = useMemo(() => {
    const map = new Map<string, (typeof c.workBrowserEntries)[number]>();
    for (const entry of c.workBrowserEntries) map.set(entry.tabId, entry);
    return map;
  }, [c.workBrowserEntries]);
  const activeTabIsLiveIframe = c.isInteractiveWebIframeTab(activeTab);

  return (
    <aside
      ref={c.dockRootRef}
      className={`browser-dock ${inline ? "is-inline" : "is-side-dock"} ${open ? "" : "drawer-hidden"}`}
      data-testid="browser-dock"
      aria-label={t("browser.title", locale)}
      style={
        inline
          ? { width: "100%", maxWidth: "none", minWidth: 0, flexBasis: "100%", flex: 1, height: "100%", minHeight: 0, borderLeft: 0, boxShadow: "none" }
          : { width: c.dockWidth, flexBasis: c.dockWidth }
      }
    >
      {!inline && (
        <div
          className="pane-splitter-v left-edge"
          data-testid="splitter-browser-dock"
          title={t("browser.resizeHint", locale)}
          onDoubleClick={() => c.setDockWidth(DEFAULT_DOCK_WIDTH)}
          onPointerDown={c.handleResizeStart}
        />
      )}

      <div className="browser-dock-tabbar" data-testid="browser-dock-tabbar">
        <div className="browser-dock-tabs-scroll" role="tablist" aria-label={L("浏览器标签页", "Browser Tabs")}>
          {c.tabs.map((tab) => {
            const isActive = tab.id === activeTab.id;
            const isAiTab = Boolean(aiControlledTab && aiControlledTab.id === tab.id);
            const wbEntry = workBrowserByTabId.get(tab.id);
            const label = tab.title || wbEntry?.title || (isHttpUrl(tab.url) ? extractDisplayHost(tab.url) : L("新标签页", "New Tab"));
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={isActive}
                className={`browser-dock-tab ${isActive ? "is-active" : ""} ${isAiTab ? "is-ai-busy" : ""} ${wbEntry ? "is-work-browser" : ""}`}
                data-testid={`browser-dock-tab-${tab.id}`}
                data-work-browser={wbEntry ? "true" : undefined}
                title={tab.url ? `${label}\n${tab.url}` : label}
                onClick={() => { c.setActiveTabId(tab.id); c.setActivePopover("none"); }}
                onMouseDown={(ev) => { if (ev.button === 1) { ev.preventDefault(); c.closeTab(tab.id); } }}
              >
                <span className={`browser-dock-tab-icon ${tab.loading ? "is-spinning" : ""}`} aria-hidden="true">
                  <UiIcon name={isAiTab || wbEntry ? "sparkles" : tab.loading ? "refresh" : "globe"} size={11} />
                </span>
                <span className="browser-dock-tab-title">{label}</span>
                <button
                  type="button"
                  className="browser-dock-tab-close"
                  aria-label={L("关闭标签页", "Close tab")}
                  title={L("关闭标签页 (Ctrl+W)", "Close tab (Ctrl+W)")}
                  onClick={(ev) => { ev.stopPropagation(); c.closeTab(tab.id); }}
                >
                  <UiIcon name="close" size={9} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="browser-dock-newtab-btn"
            data-testid="browser-dock-new-tab"
            title={L("新建标签页 (Ctrl+T)", "New tab (Ctrl+T)")}
            aria-label={L("新建标签页", "New tab")}
            onClick={() => { c.openNewTab(""); setTimeout(() => c.urlInputRef.current?.focus(), 0); }}
          >
            <UiIcon name="plus" size={12} />
          </button>
        </div>

        <div className="browser-dock-tabbar-right">
          {c.agentActivity.busy && (
            <button
              type="button"
              className="browser-dock-agent-pill busy"
              data-testid="browser-dock-agent-pill"
              title={`${t("browser.agentBusy", locale)}: ${c.agentActivity.action}${c.agentActivity.detail ? ` (${c.agentActivity.detail})` : ""}`}
              onClick={() => { if (aiControlledTab) c.setActiveTabId(aiControlledTab.id); }}
            >
              <i className="browser-dock-agent-dot" aria-hidden="true" />
              <span className="browser-dock-agent-text">
                {`${t("browser.agentBusy", locale)}${c.agentActivity.action ? `: ${c.agentActivity.action}` : ""}`}
              </span>
            </button>
          )}
          <button
            type="button"
            className={`browser-dock-icon-btn browser-dock-popover-trigger ${c.activePopover === "bookmarks" ? "is-active" : ""}`}
            data-testid="browser-dock-bookmarks-btn"
            title={L("全局网页收藏夹", "Global Bookmarks")}
            aria-label={L("全局网页收藏夹", "Global Bookmarks")}
            onClick={() => { c.setPopoverFilter(""); c.setActivePopover((prev) => (prev === "bookmarks" ? "none" : "bookmarks")); }}
          >
            <UiIcon name="bookmark" size={13} />
          </button>
          <button
            type="button"
            className={`browser-dock-icon-btn browser-dock-popover-trigger ${c.activePopover === "history" ? "is-active" : ""}`}
            data-testid="browser-dock-history-btn"
            title={L("最近访问列表", "Recently Visited")}
            aria-label={L("最近访问列表", "Recently Visited")}
            onClick={() => { c.setPopoverFilter(""); c.setActivePopover((prev) => (prev === "history" ? "none" : "history")); }}
          >
            <UiIcon name="history" size={13} />
          </button>
          {c.handleOpenBrowserSettings && (
            <button
              type="button"
              className="browser-dock-icon-btn"
              data-testid="browser-dock-settings-btn"
              title={L("内置浏览器设置（搜索引擎 / Cookies）", "Browser Settings (Search Engine / Cookies)")}
              aria-label={L("内置浏览器设置", "Browser Settings")}
              onClick={c.handleOpenBrowserSettings}
            >
              <UiIcon name="settings" size={13} />
            </button>
          )}
          {!inline && (
            <button type="button" className="browser-dock-icon-btn close" data-testid="browser-dock-close" title={t("browser.close", locale)} aria-label={t("browser.close", locale)} onClick={onClose}>
              <UiIcon name="close" size={11} />
            </button>
          )}
        </div>
      </div>

      <div className="browser-dock-toolbar">
        <div className="browser-dock-nav-group">
          <button type="button" className="browser-dock-icon-btn" data-testid="browser-dock-back" title={t("browser.back", locale)} aria-label={t("browser.back", locale)} disabled={desktop ? !activeTab.canGoBack : !c.bridgeStatus?.canGoBack} onClick={c.handleBack}>
            <UiIcon name="chevron-left" size={13} />
          </button>
          <button type="button" className="browser-dock-icon-btn" data-testid="browser-dock-forward" title={t("browser.forward", locale)} aria-label={t("browser.forward", locale)} disabled={desktop ? !activeTab.canGoForward : !c.bridgeStatus?.canGoForward} onClick={c.handleForward}>
            <UiIcon name="chevron-right" size={13} />
          </button>
          <button type="button" className="browser-dock-icon-btn" data-testid="browser-dock-reload" title={activeTab.loading ? L("停止加载", "Stop") : t("browser.reload", locale)} aria-label={t("browser.reload", locale)} onClick={c.handleReload}>
            <UiIcon name={activeTab.loading ? "close" : "refresh"} size={12} />
          </button>
        </div>

        <form className={`browser-dock-omnibox ${c.omniboxFocused ? "is-focused" : ""}`} onSubmit={c.handleFormSubmit} data-testid="browser-dock-url-form">
          <button
            type="button"
            className={`browser-dock-engine-chip browser-dock-popover-trigger ${compPrefs.browser.cookiePolicy === "incognito" ? "is-incognito" : ""}`}
            data-testid="browser-dock-engine-btn"
            title={`${L("切换搜索引擎", "Switch search engine")} · ${c.activeEngine.nameZh}\n${cookieTooltip}`}
            onClick={() => c.setActivePopover((prev) => (prev === "engine" ? "none" : "engine"))}
          >
            <UiIcon name={compPrefs.browser.cookiePolicy === "incognito" ? "shield" : isHttpUrl(activeUrl) ? "lock" : "search"} size={11} />
            {inline && (
              <span className="browser-dock-engine-label">
                {compPrefs.browser.cookiePolicy === "incognito" ? L("无痕", "Private") : locale === "en-US" ? c.activeEngine.nameEn : c.activeEngine.shortLabel}
              </span>
            )}
          </button>

          <input
            ref={c.urlInputRef}
            type="text"
            className="browser-dock-url-input"
            data-testid="browser-dock-url-input"
            value={c.urlInput}
            placeholder={L(`搜索或输入网址（${c.activeEngine.shortLabel}）`, `Search or enter URL (${c.activeEngine.nameEn})`)}
            aria-label={t("browser.urlPlaceholder", locale)}
            spellCheck={false}
            autoComplete="off"
            onFocus={(ev) => { c.setOmniboxFocused(true); c.setActiveSuggestionIdx(-1); c.setActivePopover("none"); ev.currentTarget.select(); }}
            onBlur={() => { setTimeout(() => { c.setOmniboxFocused(false); c.setActiveSuggestionIdx(-1); }, 140); }}
            onChange={(event) => { c.setUrlInput(event.target.value); c.setActiveSuggestionIdx(-1); }}
            onKeyDown={c.handleOmniboxKeyDown}
          />

          {isHttpUrl(activeUrl) && (
            <button
              type="button"
              className={`browser-dock-star-btn browser-dock-popover-trigger ${c.activeBookmark ? "is-bookmarked" : ""}`}
              data-testid="browser-dock-bookmark-star"
              title={c.activeBookmark ? L("编辑或移出收藏", "Edit or remove bookmark") : L("加入全局收藏夹", "Add to global bookmarks")}
              aria-label={c.activeBookmark ? L("已收藏", "Bookmarked") : L("收藏当前网页", "Bookmark page")}
              onClick={c.handleStarClick}
            >
              <UiIcon name="star" size={13} />
            </button>
          )}

          {c.omniboxFocused && c.suggestions.length > 0 && (
            <div className="browser-dock-suggestions" data-testid="browser-dock-suggestions" role="listbox">
              {c.suggestions.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={idx === c.activeSuggestionIdx}
                  className={`browser-dock-suggestion-row ${idx === c.activeSuggestionIdx ? "is-selected" : ""}`}
                  onMouseDown={(ev) => { ev.preventDefault(); c.navigateOmnibox(item.url); c.urlInputRef.current?.blur(); }}
                >
                  <span className="browser-dock-suggestion-icon" aria-hidden="true">
                    <UiIcon name={item.kind === "bookmark" ? "star" : item.kind === "history" ? "clock" : item.kind === "search" ? "search" : "globe"} size={12} />
                  </span>
                  <span className="browser-dock-suggestion-title">{item.title}</span>
                  <span className="browser-dock-suggestion-sub">{item.subtitle}</span>
                </button>
              ))}
            </div>
          )}
        </form>

        <div className="browser-dock-util-group">
          {isHttpUrl(activeUrl) && (
            <button
              type="button"
              className="browser-dock-icon-btn"
              data-testid="browser-dock-open-external"
              title={L("在外部浏览器新标签页打开", "Open in new browser tab")}
              aria-label={L("在外部浏览器新标签页打开", "Open in new browser tab")}
              onClick={c.handleOpenExternalTab}
            >
              <UiIcon name="external-link" size={13} />
            </button>
          )}
          <button type="button" className="browser-dock-action-btn primary-soft" data-testid="browser-dock-save-node" disabled={!canSaveWebNode} title={t("browser.saveAsNode", locale)} onClick={() => c.handleSaveAsWebNode()}>
            <span aria-hidden="true" style={{ display: "inline-flex" }}><UiIcon name="plus" size={12} /></span>
            {inline && <span>{L("存为节点", "Web Node")}</span>}
          </button>
          <button type="button" className="browser-dock-icon-btn" data-testid="browser-dock-screenshot" disabled={c.screenshotBusy || showNtp} title={t("browser.screenshot", locale)} aria-label={t("browser.screenshot", locale)} onClick={() => void c.handleScreenshot()}>
            <UiIcon name="camera" size={13} />
          </button>
        </div>

        <BrowserPopovers
          L={L}
          locale={locale}
          activePopover={c.activePopover}
          setActivePopover={c.setActivePopover}
          activeUrl={activeUrl}
          searchEngineId={c.searchEngineId}
          customSearchUrlTemplate={c.customSearchUrlTemplate}
          cookieTooltip={cookieTooltip}
          handleSelectEngine={c.handleSelectEngine}
          handleOpenBrowserSettings={c.handleOpenBrowserSettings}
          bookmarkEditTitle={c.bookmarkEditTitle}
          setBookmarkEditTitle={c.setBookmarkEditTitle}
          bookmarkEditFolder={c.bookmarkEditFolder}
          setBookmarkEditFolder={c.setBookmarkEditFolder}
          handleSaveBookmarkEdit={c.handleSaveBookmarkEdit}
          handleRemoveCurrentBookmark={c.handleRemoveCurrentBookmark}
          showBookmarksBar={c.showBookmarksBar}
          onToggleBookmarksBar={() => c.updateCompPrefs((prev) => ({ ...prev, browser: { ...prev.browser, showBookmarksBar: !prev.browser.showBookmarksBar } }))}
          popoverFilter={c.popoverFilter}
          setPopoverFilter={c.setPopoverFilter}
          filteredBookmarks={filteredBookmarks}
          filteredHistory={filteredHistory}
          historyCount={c.history.length}
          navigateOmnibox={c.navigateOmnibox}
          handleSaveAsWebNode={c.handleSaveAsWebNode}
          onDeleteBookmark={(id) => c.updateBookmarks((prev) => removeBookmarkById(prev, id))}
          onDeleteHistory={(id) => c.updateHistory((prev) => removeHistoryEntryById(prev, id))}
          onClearHistory={() => c.updateHistory(() => [])}
        />
      </div>

      {c.showBookmarksBar && pinnedBarBookmarks.length > 0 && !showNtp && (
        <div className="browser-dock-bmbar" data-testid="browser-dock-bookmarks-bar">
          {pinnedBarBookmarks.map((bm) => (
            <button
              key={bm.id}
              type="button"
              className={`browser-dock-bmbar-item ${activeUrl === bm.url ? "is-current" : ""}`}
              title={`${bm.title}\n${bm.url}`}
              onClick={(ev) => c.navigateOmnibox(bm.url, { newTab: ev.ctrlKey || ev.metaKey })}
              onMouseDown={(ev) => { if (ev.button === 1) { ev.preventDefault(); c.navigateOmnibox(bm.url, { newTab: true }); } }}
            >
              <span className="browser-dock-bmbar-dot" aria-hidden="true">{extractSiteBadgeLetter(bm.title, bm.url)}</span>
              <span className="browser-dock-bmbar-label">{bm.title}</span>
            </button>
          ))}
        </div>
      )}

      {(activeTab.loading || c.previewLoading) && <div className="browser-dock-progress" aria-hidden="true" />}

      {activeTab.loadError && (
        <div className="browser-dock-load-error" data-testid="browser-dock-load-error" role="alert">
          <div className="browser-dock-load-error-text">
            <strong>
              {activeTab.loadError.errorCode === -500
                ? L("网页渲染进程已意外终止，点击重试恢复", "Renderer process crashed — click Retry to recover")
                : activeTab.loadError.errorCode === -501
                  ? L("当前网页长时间无响应，可等待恢复或点击重试", "Page became unresponsive — wait or click Retry to reload")
                  : formatLoadErrorSummary(activeTab.loadError, locale, humanizePreviewError)}
            </strong>
            {(activeTab.loadError.url || activeTab.loadError.errorDescription) && (
              <span className="mono" title={`${activeTab.loadError.errorDescription}${activeTab.loadError.url ? ` · ${activeTab.loadError.url}` : ""}`}>
                {activeTab.loadError.errorDescription}{activeTab.loadError.url ? ` · ${activeTab.loadError.url}` : ""}
              </span>
            )}
          </div>
          <div className="browser-dock-load-error-ops">
            <button type="button" className="btn tiny primary" data-testid="browser-dock-retry-load" onClick={c.handleRetryLoad}>{L("重试加载", "Retry")}</button>
            <button type="button" className="btn tiny ghost" data-testid="browser-dock-dismiss-error" aria-label={L("关闭错误提示", "Dismiss error")} title={L("关闭", "Dismiss")} onClick={() => c.updateTab(activeTab.id, { loadError: null })}>
              <UiIcon name="close" size={10} />
            </button>
          </div>
        </div>
      )}

      <div className="browser-dock-body">
        {!c.browserEnabled ? (
          <div className="browser-dock-disabled" data-testid="browser-dock-disabled">
            <div className="browser-dock-disabled-card">
              <strong>{L("内置浏览器已在设置中停用", "Built-in Browser is Disabled")}</strong>
              <span>{L("如需继续使用内嵌浏览器或调整搜索引擎与 Cookies 策略，请前往「设置 → 内置组件 → 内置浏览器」重新启用。", "Go to Settings -> Built-in Components -> Built-in Browser to re-enable it or adjust settings.")}</span>
              {c.handleOpenBrowserSettings && (
                <button type="button" className="btn small primary" onClick={c.handleOpenBrowserSettings}>{L("前往内置浏览器设置", "Open Browser Settings")}</button>
              )}
            </div>
          </div>
        ) : (
          <>
            {desktop &&
              c.tabs.map((tab, idx) => {
                if (idx !== 0 && !isHttpUrl(tab.url)) return null;
                return (
                  <TabWebViewPane
                    key={tab.id}
                    tab={tab}
                    active={tab.id === activeTab.id && !showNtp}
                    partition={c.tabPartitions[tab.id] || activePartition}
                    sessionResetNonce={c.sessionResetNonce}
                    reloadNonce={c.tabReloadNonces[tab.id] ?? 0}
                    registerElement={c.registerWebviewElement}
                    onReady={c.handleWebviewReady}
                    onUpdateTab={c.updateTab}
                    onRecordVisit={c.recordVisit}
                  />
                );
              })}

            {!desktop &&
              c.tabs.map((tab) => {
                if (!c.isInteractiveWebIframeTab(tab)) return null;
                const wbEntry = workBrowserByTabId.get(tab.id);
                const isActive = tab.id === activeTab.id && !showNtp;
                const reloadNonce = c.tabReloadNonces[tab.id] ?? 0;
                return (
                  <div
                    key={tab.id}
                    className="browser-dock-work-iframe-wrap"
                    data-testid={`browser-dock-work-pane-${tab.id}`}
                    style={{
                      display: isActive ? "flex" : "none",
                      flexDirection: "column",
                      width: "100%",
                      height: "100%",
                      flex: "1 1 auto",
                      minHeight: 0,
                    }}
                  >
                    <iframe
                      key={`${tab.id}-${reloadNonce}`}
                      src={tab.url}
                      title={tab.title || wbEntry?.title || tab.url}
                      data-testid="browser-dock-work-browser-iframe"
                      data-tab-id={tab.id}
                      data-node-uid={wbEntry?.nodeUid}
                      sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock"
                      allow="fullscreen; autoplay; gamepad; clipboard-write"
                      style={{ width: "100%", flex: "1 1 auto", minHeight: 0, border: 0 }}
                    />
                  </div>
                );
              })}

            {showNtp ? (
              <BrowserNewTabPage
                locale={locale}
                compact={!inline}
                searchEngineId={c.searchEngineId}
                customSearchUrlTemplate={c.customSearchUrlTemplate}
                bookmarks={c.bookmarks}
                history={c.history}
                onSubmitQuery={(q) => c.navigateOmnibox(q)}
                onOpenUrl={(url, opts) => c.navigateOmnibox(url, opts)}
                onChangeEngine={c.handleSelectEngine}
                onAddBookmark={(input) => { c.updateBookmarks((prev) => upsertBookmark(prev, input)); onNotify?.(L("已添加到全局收藏夹", "Added to global bookmarks"), "success"); }}
                onTogglePinBookmark={(id) => c.updateBookmarks((prev) => toggleBookmarkPinned(prev, id))}
                onDeleteBookmark={(id) => c.updateBookmarks((prev) => removeBookmarkById(prev, id))}
                onDeleteHistory={(id) => c.updateHistory((prev) => removeHistoryEntryById(prev, id))}
                onClearHistory={() => c.updateHistory(() => [])}
                onOpenSettings={c.handleOpenBrowserSettings}
              />
            ) : !desktop && !activeTabIsLiveIframe ? (
              <BrowserWebFallback
                L={L}
                locale={locale}
                bridgeStatus={c.bridgeStatus}
                statusLoading={c.statusLoading}
                refreshBridgeStatus={c.refreshBridgeStatus}
                activeUrl={activeUrl}
                activeTitle={activeTab.title}
                urlInput={c.urlInput}
                previewLoading={c.previewLoading}
                previewError={c.previewError}
                previewSnapshot={c.previewSnapshot}
                lastScreenshotDataUrl={c.lastScreenshotDataUrl}
                canSaveWebNode={canSaveWebNode}
                handleFetchPreview={() => c.handleFetchPreview()}
                handleSaveAsWebNode={() => c.handleSaveAsWebNode()}
              />
            ) : null}
          </>
        )}
      </div>
    </aside>
  );
}
