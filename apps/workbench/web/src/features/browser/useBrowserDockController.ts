/**
 * @calcite/workbench —— 内置浏览器工作台核心状态与 Electron/Daemon 桥接控制器 hook。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { DaemonTransport } from "../../api/transport.ts";
import { startPaneResizeDrag } from "../../lib/pane-resize-drag.ts";
import type { WebSourceSnapshot } from "../../types.ts";
import { isDesktopApp } from "../../lib/desktop-bridge.ts";
import {
  resolveBrowserPartition,
  type BrowserSearchEngineId,
} from "../../lib/builtin-components-prefs.ts";
import { useBuiltinComponentsPrefs } from "../../lib/use-builtin-components-prefs.ts";
import {
  DEFAULT_BOOKMARK_FOLDER,
  MAX_BROWSER_TABS,
  buildOmniboxSuggestions,
  closeBrowserTabInList,
  createBrowserTab,
  extractDisplayHost,
  findBookmarkByUrl,
  isBlankTabUrl,
  isHttpUrl,
  recordHistoryVisit,
  removeBookmarkById,
  resolveOmniboxInput,
  resolveSearchEngine,
  upsertBookmark,
  type BrowserTabState,
  type OmniboxSuggestion,
} from "../../lib/browser-state-store.ts";
import { useBrowserBookmarks, useBrowserHistory } from "../../lib/use-browser-state.ts";
import {
  isCrossOriginLoopbackWorkBrowserUrl,
  workBrowserRegistry,
  type WorkBrowserTabEntry,
} from "../../lib/work-browser-registry.ts";
import { pickLocale, t } from "../../lib/i18n.ts";
import {
  clampBrowserDockWidth,
  DEFAULT_DOCK_WIDTH,
  type ActivePopover,
  type AgentActivityState,
  type BrowserStatusPayload,
  type ElectronWebViewElement,
  type WebFetchPreviewResponse,
} from "./types.ts";

export interface UseBrowserDockControllerParams {
  open: boolean;
  inline?: boolean;
  initialUrl?: string;
  transport: DaemonTransport;
  locale: "zh-CN" | "en-US";
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  onCreateWebSourceNode?: (url: string) => void;
  onOpenSettings?: () => void;
  normalizeBrowserUrl: (raw: string | undefined | null) => string;
  humanizePreviewError: (raw: string, locale: "zh-CN" | "en-US") => string;
}

export function useBrowserDockController(p: UseBrowserDockControllerParams) {
  const { open, inline, initialUrl, transport, locale, onNotify, onCreateWebSourceNode, onOpenSettings } = p;
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const desktop = isDesktopApp();
  const [compPrefs, updateCompPrefs] = useBuiltinComponentsPrefs();
  const [bookmarks, updateBookmarks] = useBrowserBookmarks();
  const [history, updateHistory] = useBrowserHistory();

  const browserEnabled = compPrefs.browser.enabled;
  const activePartition = resolveBrowserPartition(compPrefs.browser);
  const sessionResetNonce = compPrefs.browser.sessionResetNonce;
  const searchEngineId = compPrefs.browser.searchEngineId;
  const customSearchUrlTemplate = compPrefs.browser.customSearchUrlTemplate;
  const showBookmarksBar = compPrefs.browser.showBookmarksBar;
  const activeEngine = useMemo(
    () => resolveSearchEngine({ searchEngineId, customSearchUrlTemplate }),
    [searchEngineId, customSearchUrlTemplate],
  );

  const initialTabUrl = useMemo(() => {
    const candidate = initialUrl || compPrefs.browser.defaultHomeUrl;
    const normalized = p.normalizeBrowserUrl(candidate);
    return isBlankTabUrl(normalized) ? "" : normalized;
  }, [initialUrl, compPrefs.browser.defaultHomeUrl, p.normalizeBrowserUrl]);

  const [workBrowserEntries, setWorkBrowserEntries] = useState<readonly WorkBrowserTabEntry[]>(
    () => workBrowserRegistry.list(),
  );
  const [tabs, setTabs] = useState<BrowserTabState[]>(() => {
    const activeWb = workBrowserRegistry.list();
    if (activeWb.length > 0) {
      return activeWb.map((entry) => ({
        ...createBrowserTab(entry.url),
        id: entry.tabId,
        title: entry.title || entry.nodeUid,
      }));
    }
    return [createBrowserTab(initialTabUrl)];
  });
  const [tabPartitions, setTabPartitions] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const entry of workBrowserRegistry.list()) {
      if (entry.partition) initial[entry.tabId] = entry.partition;
    }
    return initial;
  });
  const [tabReloadNonces, setTabReloadNonces] = useState<Record<string, number>>({});
  const [activeTabId, setActiveTabId] = useState<string>(() => {
    const activeWb = workBrowserRegistry.list();
    if (activeWb.length > 0) return activeWb[activeWb.length - 1]!.tabId;
    return tabs[0]!.id;
  });
  const [dockWidth, setDockWidth] = useState<number>(DEFAULT_DOCK_WIDTH);
  const [urlInput, setUrlInput] = useState<string>(() => {
    const activeWb = workBrowserRegistry.list();
    if (activeWb.length > 0) return activeWb[activeWb.length - 1]!.url;
    return initialTabUrl;
  });
  const [omniboxFocused, setOmniboxFocused] = useState<boolean>(false);
  const [activeSuggestionIdx, setActiveSuggestionIdx] = useState<number>(-1);
  const [activePopover, setActivePopover] = useState<ActivePopover>("none");
  const [popoverFilter, setPopoverFilter] = useState<string>("");
  const [bookmarkEditTitle, setBookmarkEditTitle] = useState<string>("");
  const [bookmarkEditFolder, setBookmarkEditFolder] = useState<string>(DEFAULT_BOOKMARK_FOLDER);
  const [agentActivity, setAgentActivity] = useState<AgentActivityState>({ busy: false, action: "" });

  const [bridgeStatus, setBridgeStatus] = useState<BrowserStatusPayload | null>(null);
  const [statusLoading, setStatusLoading] = useState<boolean>(false);
  const [previewLoading, setPreviewLoading] = useState<boolean>(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewSnapshot, setPreviewSnapshot] = useState<WebSourceSnapshot | null>(null);
  const [screenshotBusy, setScreenshotBusy] = useState<boolean>(false);
  const [lastScreenshotDataUrl, setLastScreenshotDataUrl] = useState<string | null>(null);

  const dockRootRef = useRef<HTMLElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const webviewMapRef = useRef<Map<string, ElectronWebViewElement>>(new Map());
  const readyTabsRef = useRef<Set<string>>(new Set());
  const pendingUrlByTabRef = useRef<Map<string, string>>(new Map());
  const registeredWcIdRef = useRef<number | undefined>(undefined);
  const syncedWorkBrowserSeqRef = useRef<Map<string, number>>(
    new Map(workBrowserRegistry.list().map((entry) => [entry.tabId, entry.reloadSeq])),
  );
  const lastAppliedInitialUrlRef = useRef<string>(initialTabUrl);
  const tabsRef = useRef<BrowserTabState[]>(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef<string>(activeTabId);
  activeTabIdRef.current = activeTabId;
  const agentBusyRef = useRef<boolean>(false);
  agentBusyRef.current = agentActivity.busy;

  const activeTab = useMemo(
    () => tabs.find((item) => item.id === activeTabId) ?? tabs[0]!,
    [tabs, activeTabId],
  );

  useEffect(() => {
    if (!omniboxFocused) setUrlInput(activeTab.url || "");
  }, [activeTab.id, activeTab.url, omniboxFocused]);

  useEffect(() => {
    if (activePopover === "none") return;
    const onPointerDown = (ev: MouseEvent): void => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest(".browser-dock-popover, .browser-dock-popover-trigger")) return;
      setActivePopover("none");
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [activePopover]);

  useEffect(() => {
    readyTabsRef.current.clear();
    registeredWcIdRef.current = undefined;
  }, [activePartition, sessionResetNonce]);

  const syncBridgeToTab = useCallback(
    (tabId: string, force = false): void => {
      if (!desktop || !browserEnabled) return;
      if (agentBusyRef.current && !force) return;
      const target = tabsRef.current.find((item) => item.id === tabId);
      const wcId = target?.webContentsId;
      if (typeof wcId === "number" && wcId > 0 && wcId !== registeredWcIdRef.current) {
        registeredWcIdRef.current = wcId;
        void window.calciteDesktop?.registerBrowserWebContents?.(wcId);
      }
    },
    [desktop, browserEnabled],
  );

  useEffect(() => {
    syncBridgeToTab(activeTab.id);
  }, [activeTab.id, activeTab.webContentsId, agentActivity.busy, syncBridgeToTab]);

  useEffect(() => {
    if (!desktop || !browserEnabled) {
      const prev = registeredWcIdRef.current;
      registeredWcIdRef.current = undefined;
      if (prev) void window.calciteDesktop?.unregisterBrowserWebContents?.(prev);
      return;
    }
    return () => {
      const prev = registeredWcIdRef.current;
      registeredWcIdRef.current = undefined;
      if (prev) void window.calciteDesktop?.unregisterBrowserWebContents?.(prev);
    };
  }, [desktop, browserEnabled]);

  const updateTab = useCallback((tabId: string, patch: Partial<BrowserTabState>): void => {
    setTabs((prev) => prev.map((item) => (item.id === tabId ? { ...item, ...patch } : item)));
  }, []);

  const recordVisit = useCallback(
    (url: string, title?: string): void => {
      if (!isHttpUrl(url) || compPrefs.browser.cookiePolicy === "incognito") return;
      updateHistory((prev) => recordHistoryVisit(prev, { url, title }));
    },
    [compPrefs.browser.cookiePolicy, updateHistory],
  );

  const registerWebviewElement = useCallback((tabId: string, el: ElectronWebViewElement | null): void => {
    if (el) webviewMapRef.current.set(tabId, el);
    else {
      webviewMapRef.current.delete(tabId);
      readyTabsRef.current.delete(tabId);
    }
  }, []);

  const handleWebviewReady = useCallback(
    (tabId: string, wcId: number | undefined, el: ElectronWebViewElement, mountedSrc?: string): void => {
      readyTabsRef.current.add(tabId);
      if (
        typeof wcId === "number" &&
        wcId > 0 &&
        (tabId === activeTabIdRef.current || registeredWcIdRef.current === undefined) &&
        !agentBusyRef.current
      ) {
        registeredWcIdRef.current = wcId;
        void window.calciteDesktop?.registerBrowserWebContents?.(wcId);
      }
      const queued = pendingUrlByTabRef.current.get(tabId);
      if (queued) {
        pendingUrlByTabRef.current.delete(tabId);
        const liveUrl = el.getURL?.() || "";
        if (queued !== mountedSrc && queued !== liveUrl) {
          void Promise.resolve(el.loadURL?.(queued)).catch(() => undefined);
        }
      }
    },
    [],
  );

  const loadUrlInTab = useCallback(
    (tabId: string, targetUrl: string): void => {
      const clean = isBlankTabUrl(targetUrl) ? "" : targetUrl.trim();
      updateTab(tabId, { url: clean, loadError: null, ...(clean ? {} : { title: "", loading: false }) });
      if (tabId === activeTabIdRef.current) {
        setUrlInput(clean);
        setPreviewError(null);
      }
      if (!desktop || !clean) return;
      const el = webviewMapRef.current.get(tabId);
      if (el && readyTabsRef.current.has(tabId) && typeof el.loadURL === "function") {
        try { void Promise.resolve(el.loadURL(clean)).catch(() => undefined); } catch (err) { console.debug("[browser-dock] webview loadURL failed:", err); }
      } else if (el) {
        pendingUrlByTabRef.current.set(tabId, clean);
      }
    },
    [desktop, updateTab],
  );

  const openNewTab = useCallback(
    (url = "", opts?: { background?: boolean }): string => {
      const cleanUrl = isBlankTabUrl(url) ? "" : url.trim();
      if (tabsRef.current.length >= MAX_BROWSER_TABS) {
        onNotify?.(L(`最多同时保留 ${MAX_BROWSER_TABS} 个标签页，请先关闭闲置标签。`, `Up to ${MAX_BROWSER_TABS} tabs allowed. Close a tab first.`), "warn");
        if (cleanUrl && !opts?.background) loadUrlInTab(activeTabIdRef.current, cleanUrl);
        return activeTabIdRef.current;
      }
      const created = createBrowserTab(cleanUrl);
      setTabs((prev) => [...prev, created]);
      if (!opts?.background) {
        setActiveTabId(created.id);
        setUrlInput(cleanUrl);
        setActivePopover("none");
      }
      return created.id;
    },
    [L, loadUrlInTab, onNotify],
  );

  const closeTab = useCallback((closingId: string, opts?: { fromHostUnmount?: boolean }): void => {
    const closing = tabsRef.current.find((item) => item.id === closingId);
    if (!opts?.fromHostUnmount) {
      const removedWb = workBrowserRegistry.unmount(closingId, { dismissedByUser: true });
      syncedWorkBrowserSeqRef.current.delete(closingId);
      if (removedWb?.runId && removedWb?.nodeUid) {
        void transport
          .rpc("run.emit_signal", {
            runId: removedWb.runId,
            nodeUid: removedWb.nodeUid,
            kind: "exited",
            route: "closed",
            content: "用户已手动关闭工作台浏览器标签页",
            meta: { reason: "tab_closed_by_user", tabId: closingId },
          })
          .catch(() => undefined);
      }
    }
    if (closing?.webContentsId && closing.webContentsId === registeredWcIdRef.current) {
      registeredWcIdRef.current = undefined;
      void window.calciteDesktop?.unregisterBrowserWebContents?.(closing.webContentsId);
    }
    pendingUrlByTabRef.current.delete(closingId);
    readyTabsRef.current.delete(closingId);
    webviewMapRef.current.delete(closingId);
    setTabPartitions((prev) => {
      if (!(closingId in prev)) return prev;
      const nextMap = { ...prev };
      delete nextMap[closingId];
      return nextMap;
    });
    setTabReloadNonces((prev) => {
      if (!(closingId in prev)) return prev;
      const nextMap = { ...prev };
      delete nextMap[closingId];
      return nextMap;
    });
    const next = closeBrowserTabInList(tabsRef.current, activeTabIdRef.current, closingId);
    setTabs(next.tabs);
    setActiveTabId(next.activeTabId);
    setUrlInput(next.tabs.find((item) => item.id === next.activeTabId)?.url || "");
  }, [transport]);

  useEffect(() => {
    const syncFromRegistry = (): void => {
      const entries = workBrowserRegistry.list();
      setWorkBrowserEntries(entries);
      const activeIds = new Set(entries.map((e) => e.tabId));

      for (const entry of entries) {
        if (entry.partition) {
          setTabPartitions((prev) => (prev[entry.tabId] === entry.partition ? prev : { ...prev, [entry.tabId]: entry.partition! }));
        }
        const prevSeq = syncedWorkBrowserSeqRef.current.get(entry.tabId);
        const existingTab = tabsRef.current.find((tItem) => tItem.id === entry.tabId);
        if (!existingTab) {
          const created: BrowserTabState = {
            ...createBrowserTab(entry.url),
            id: entry.tabId,
            title: entry.title || entry.nodeUid,
          };
          setTabs((prev) => {
            if (prev.some((tItem) => tItem.id === entry.tabId)) return prev;
            if (
              prev.length === 1 &&
              isBlankTabUrl(prev[0]!.url) &&
              !prev[0]!.id.startsWith("work-browser:")
            ) {
              return [created];
            }
            return [...prev, created];
          });
          setActiveTabId(entry.tabId);
          setUrlInput(entry.url);
          setActivePopover("none");
          syncedWorkBrowserSeqRef.current.set(entry.tabId, entry.reloadSeq);
        } else if (prevSeq !== entry.reloadSeq) {
          syncedWorkBrowserSeqRef.current.set(entry.tabId, entry.reloadSeq);
          setActiveTabId(entry.tabId);
          setUrlInput(entry.url);
          updateTab(entry.tabId, {
            url: entry.url,
            ...(entry.title ? { title: entry.title } : {}),
            loadError: null,
          });
          if (desktop) {
            const el = webviewMapRef.current.get(entry.tabId);
            if (existingTab.url === entry.url && el && readyTabsRef.current.has(entry.tabId) && typeof el.reload === "function") {
              try {
                el.reload();
              } catch {
                loadUrlInTab(entry.tabId, entry.url);
              }
            } else {
              loadUrlInTab(entry.tabId, entry.url);
            }
          } else {
            setTabReloadNonces((prev) => ({ ...prev, [entry.tabId]: (prev[entry.tabId] ?? 0) + 1 }));
          }
        }
      }

      for (const prevTabId of [...syncedWorkBrowserSeqRef.current.keys()]) {
        if (!activeIds.has(prevTabId)) {
          syncedWorkBrowserSeqRef.current.delete(prevTabId);
          if (tabsRef.current.some((tItem) => tItem.id === prevTabId)) {
            closeTab(prevTabId, { fromHostUnmount: true });
          }
        }
      }
    };

    syncFromRegistry();
    return workBrowserRegistry.subscribe(syncFromRegistry);
  }, [closeTab, desktop, loadUrlInTab, updateTab]);

  useEffect(() => {
    const onMount = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ nodeUid?: string; tabId?: string; url?: string; title?: string; partition?: string; runId?: string }>).detail;
      if (!detail?.url) return;
      const tabId = detail.tabId || (detail.nodeUid ? `work-browser:${detail.nodeUid}` : "");
      if (!tabId) return;
      const cleanUrl = detail.url.trim();
      const customPartition = typeof detail.partition === "string" && detail.partition.trim() ? detail.partition.trim() : undefined;
      workBrowserRegistry.mount({
        nodeUid: detail.nodeUid || tabId.replace(/^work-browser:/, ""),
        tabId,
        url: cleanUrl,
        ...(detail.title ? { title: detail.title } : {}),
        ...(customPartition ? { partition: customPartition } : {}),
        ...(detail.runId ? { runId: detail.runId } : {}),
      });
    };
    const onUnmount = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ nodeUid?: string; tabId?: string }>).detail;
      const tabId = detail?.tabId || (detail?.nodeUid ? `work-browser:${detail.nodeUid}` : "");
      if (!tabId) return;
      workBrowserRegistry.unmount(tabId);
    };
    const onReload = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ nodeUid?: string; tabId?: string; url?: string }>).detail;
      const tabId = detail?.tabId || (detail?.nodeUid ? `work-browser:${detail.nodeUid}` : "");
      if (!tabId) return;
      if (workBrowserRegistry.reload(tabId, detail?.url)) return;
      const el = webviewMapRef.current.get(tabId);
      if (el && readyTabsRef.current.has(tabId) && typeof el.reload === "function") {
        try {
          el.reload();
        } catch (err) {
          if (detail?.url) loadUrlInTab(tabId, detail.url);
          else onNotify?.(err instanceof Error ? err.message : String(err), "warn");
        }
      } else if (detail?.url) {
        loadUrlInTab(tabId, detail.url);
      }
    };
    window.addEventListener("calcite:work-browser-mount", onMount);
    window.addEventListener("calcite:work-browser-unmount", onUnmount);
    window.addEventListener("calcite:work-browser-reload", onReload);
    return () => {
      window.removeEventListener("calcite:work-browser-mount", onMount);
      window.removeEventListener("calcite:work-browser-unmount", onUnmount);
      window.removeEventListener("calcite:work-browser-reload", onReload);
    };
  }, [loadUrlInTab, onNotify]);

  useEffect(() => {
    const bridge = typeof window !== "undefined" ? window.calciteDesktop : undefined;
    if (!bridge?.onBrowserAgentActivity) return;
    return bridge.onBrowserAgentActivity((payload) => {
      setAgentActivity({
        busy: Boolean(payload.busy),
        action: payload.action || "",
        ...(payload.detail ? { detail: payload.detail } : {}),
        ...(payload.url ? { url: payload.url } : {}),
        ...(typeof payload.webContentsId === "number" ? { webContentsId: payload.webContentsId } : {}),
      });
      if (payload.url && !desktop) {
        updateTab(activeTabIdRef.current, { url: payload.url });
        setUrlInput(payload.url);
      }
    });
  }, [desktop, updateTab]);

  const refreshBridgeStatus = useCallback(async (): Promise<void> => {
    if (desktop) return;
    setStatusLoading(true);
    try {
      const res = await transport.rpc<BrowserStatusPayload>("browser.status", {});
      if (res && typeof res === "object") {
        setBridgeStatus(res);
        updateTab(activeTabIdRef.current, {
          canGoBack: Boolean(res.canGoBack),
          canGoForward: Boolean(res.canGoForward),
          ...(res.url && !activeTab.url ? { url: res.url } : {}),
          ...(res.title && !activeTab.title ? { title: res.title } : {}),
        });
      }
    } catch {
      setBridgeStatus(null);
    } finally {
      setStatusLoading(false);
    }
  }, [activeTab.title, activeTab.url, desktop, transport, updateTab]);

  useEffect(() => {
    if (!open || desktop) return;
    void refreshBridgeStatus();
  }, [open, desktop, refreshBridgeStatus]);

  const handleFetchPreview = useCallback(
    async (explicitUrl?: string): Promise<void> => {
      const resolved = resolveOmniboxInput(explicitUrl ?? urlInput ?? activeTab.url, { searchEngineId, customSearchUrlTemplate });
      if (!isHttpUrl(resolved.url)) {
        setPreviewError(t("browser.invalidUrl", locale));
        onNotify?.(t("browser.invalidUrl", locale), "warn");
        return;
      }
      const target = resolved.url;
      setUrlInput(target);
      updateTab(activeTabIdRef.current, { url: target });
      setPreviewLoading(true);
      setPreviewError(null);
      try {
        const res = await transport.rpc<WebFetchPreviewResponse | WebSourceSnapshot>("web.fetch_preview", {
          url: target, fetchMode: "fast", maxChars: 12000,
        });
        const snap = res && typeof res === "object" && "snapshot" in res && res.snapshot ? res.snapshot : (res as WebSourceSnapshot | null);
        if (snap && typeof snap === "object" && typeof snap.markdown === "string") {
          setPreviewSnapshot(snap);
          const finalUrl = snap.finalUrl || target;
          updateTab(activeTabIdRef.current, { url: finalUrl, ...(snap.title ? { title: snap.title } : {}) });
          setUrlInput(finalUrl);
          recordVisit(finalUrl, snap.title || undefined);
        } else {
          setPreviewError(L("未返回有效网页正文", "No preview content returned"));
        }
      } catch (err) {
        const msg = p.humanizePreviewError(err instanceof Error ? err.message : String(err), locale);
        setPreviewError(msg);
        onNotify?.(msg, "error");
      } finally {
        setPreviewLoading(false);
      }
    },
    [L, activeTab.url, customSearchUrlTemplate, locale, onNotify, p, recordVisit, searchEngineId, transport, updateTab, urlInput],
  );

  const navigateOmnibox = useCallback(
    (rawTarget: string, opts?: { newTab?: boolean }): void => {
      const resolved = resolveOmniboxInput(rawTarget, { searchEngineId, customSearchUrlTemplate });
      setOmniboxFocused(false);
      setActiveSuggestionIdx(-1);
      setActivePopover("none");
      if (resolved.kind === "blank") {
        if (opts?.newTab) openNewTab("");
        else loadUrlInTab(activeTabIdRef.current, "");
        return;
      }
      if (opts?.newTab) {
        openNewTab(resolved.url);
        if (!desktop) void handleFetchPreview(resolved.url);
        return;
      }
      if (desktop) loadUrlInTab(activeTabIdRef.current, resolved.url);
      else void handleFetchPreview(resolved.url);
    },
    [customSearchUrlTemplate, desktop, handleFetchPreview, loadUrlInTab, openNewTab, searchEngineId],
  );

  useEffect(() => {
    const normalized = p.normalizeBrowserUrl(initialUrl);
    if (!normalized || isBlankTabUrl(normalized) || normalized === lastAppliedInitialUrlRef.current) return;
    lastAppliedInitialUrlRef.current = normalized;
    const matched = tabsRef.current.find((item) => item.url === normalized);
    if (matched) {
      setActiveTabId(matched.id);
      return;
    }
    const cur = tabsRef.current.find((item) => item.id === activeTabIdRef.current);
    if (!cur || isBlankTabUrl(cur.url)) loadUrlInTab(activeTabIdRef.current, normalized);
    else if (cur.url !== normalized) openNewTab(normalized);
  }, [initialUrl, loadUrlInTab, openNewTab, p]);

  useEffect(() => {
    if (!open || !browserEnabled) return;
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (!(ev.ctrlKey || ev.metaKey)) return;
      const root = dockRootRef.current;
      const focusedInside = Boolean(root && document.activeElement && root.contains(document.activeElement));
      if (!inline && !focusedInside) return;
      const key = ev.key.toLowerCase();
      if (key === "t") { ev.preventDefault(); openNewTab(""); setTimeout(() => urlInputRef.current?.focus(), 0); }
      else if (key === "l") { ev.preventDefault(); urlInputRef.current?.focus(); urlInputRef.current?.select(); }
      else if (key === "w" && (inline || tabsRef.current.length > 1)) { ev.preventDefault(); closeTab(activeTabIdRef.current); }
      else if (key === "r" && focusedInside) { ev.preventDefault(); webviewMapRef.current.get(activeTabIdRef.current)?.reload?.(); }
      else if (ev.key === "Tab" && tabsRef.current.length > 1) {
        ev.preventDefault();
        const list = tabsRef.current;
        const curIdx = list.findIndex((item) => item.id === activeTabIdRef.current);
        setActiveTabId(list[(curIdx + (ev.shiftKey ? -1 : 1) + list.length) % list.length]!.id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [browserEnabled, closeTab, inline, open, openNewTab]);

  const suggestions = useMemo<OmniboxSuggestion[]>(() => {
    if (!omniboxFocused) return [];
    return buildOmniboxSuggestions(urlInput, bookmarks, history, { searchEngineId, customSearchUrlTemplate }, locale, 8);
  }, [bookmarks, customSearchUrlTemplate, history, locale, omniboxFocused, searchEngineId, urlInput]);

  const handleFormSubmit = (event: FormEvent): void => {
    event.preventDefault();
    navigateOmnibox(activeSuggestionIdx >= 0 && suggestions[activeSuggestionIdx] ? suggestions[activeSuggestionIdx]!.url : urlInput);
    urlInputRef.current?.blur();
  };

  const handleOmniboxKeyDown = (ev: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (ev.key === "ArrowDown" && suggestions.length > 0) { ev.preventDefault(); setActiveSuggestionIdx((prev) => (prev + 1) % suggestions.length); }
    else if (ev.key === "ArrowUp" && suggestions.length > 0) { ev.preventDefault(); setActiveSuggestionIdx((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1)); }
    else if (ev.key === "Escape") { setOmniboxFocused(false); setActiveSuggestionIdx(-1); setUrlInput(activeTab.url || ""); urlInputRef.current?.blur(); }
  };

  const handleBack = (): void => {
    if (desktop) { const el = webviewMapRef.current.get(activeTab.id); if (el?.canGoBack?.()) el.goBack?.(); return; }
    void transport.rpc("browser.action", { action: "back" }).then(() => refreshBridgeStatus()).catch(() => undefined);
  };
  const handleForward = (): void => {
    if (desktop) { const el = webviewMapRef.current.get(activeTab.id); if (el?.canGoForward?.()) el.goForward?.(); return; }
    void transport.rpc("browser.action", { action: "forward" }).then(() => refreshBridgeStatus()).catch(() => undefined);
  };
  const isInteractiveWebIframeTab = useCallback(
    (tab: BrowserTabState): boolean =>
      !desktop &&
      isHttpUrl(tab.url) &&
      (Boolean(workBrowserRegistry.get(tab.id)) || isCrossOriginLoopbackWorkBrowserUrl(tab.url)),
    [desktop],
  );

  const handleReload = (): void => {
    updateTab(activeTab.id, { loadError: null });
    if (desktop) {
      const el = webviewMapRef.current.get(activeTab.id);
      if (el && readyTabsRef.current.has(activeTab.id)) { if (activeTab.loading && typeof el.stop === "function") el.stop(); else el.reload?.(); }
      return;
    }
    if (isInteractiveWebIframeTab(activeTab)) {
      setTabReloadNonces((prev) => ({ ...prev, [activeTab.id]: (prev[activeTab.id] ?? 0) + 1 }));
      return;
    }
    if (isHttpUrl(urlInput || activeTab.url)) void handleFetchPreview(urlInput || activeTab.url);
    else void refreshBridgeStatus();
  };
  const handleRetryLoad = (): void => {
    const errCode = activeTab.loadError?.errorCode;
    const retryTarget = activeTab.loadError?.url || activeTab.url || urlInput;
    updateTab(activeTab.id, { loadError: null, ...(isHttpUrl(retryTarget) ? { url: retryTarget } : {}) });
    if (desktop) {
      if (errCode === -500 || errCode === -501) {
        readyTabsRef.current.delete(activeTab.id);
        setTabReloadNonces((prev) => ({ ...prev, [activeTab.id]: (prev[activeTab.id] ?? 0) + 1 }));
        return;
      }
      if (isHttpUrl(retryTarget)) loadUrlInTab(activeTab.id, retryTarget);
      else webviewMapRef.current.get(activeTab.id)?.reload?.();
      return;
    }
    if (isInteractiveWebIframeTab(activeTab)) {
      setTabReloadNonces((prev) => ({ ...prev, [activeTab.id]: (prev[activeTab.id] ?? 0) + 1 }));
      return;
    }
    if (isHttpUrl(retryTarget)) void handleFetchPreview(retryTarget);
  };
  const handleOpenExternalTab = (): void => {
    const target = activeTab.url || p.normalizeBrowserUrl(urlInput);
    if (!isHttpUrl(target)) {
      onNotify?.(t("browser.invalidUrl", locale), "warn");
      return;
    }
    if (typeof window !== "undefined") {
      window.open(target, "_blank", "noopener,noreferrer");
    }
  };
  const handleSaveAsWebNode = (overrideUrl?: string): void => {
    const effective = overrideUrl ?? (activeTab.url || p.normalizeBrowserUrl(urlInput));
    if (!isHttpUrl(effective)) { onNotify?.(t("browser.invalidUrl", locale), "warn"); return; }
    if (onCreateWebSourceNode) onCreateWebSourceNode(effective);
    else onNotify?.(t("browser.savedNodeToast", locale), "info");
  };
  const handleScreenshot = async (): Promise<void> => {
    if (screenshotBusy) return;
    setScreenshotBusy(true);
    try {
      const res = await transport.rpc<{ base64?: string; screenshotBase64?: string }>("browser.action", { action: "screenshot" });
      const b64 = res?.base64 ?? res?.screenshotBase64;
      if (typeof b64 === "string" && b64.length > 0) {
        setLastScreenshotDataUrl(b64.startsWith("data:") ? b64 : `data:image/png;base64,${b64}`);
        onNotify?.(t("browser.screenshotSaved", locale), "success");
      } else onNotify?.(t("browser.screenshotSaved", locale), "info");
    } catch (err) {
      const detail = err instanceof Error ? err.message : "";
      onNotify?.(detail ? `${t("browser.screenshotUnavailable", locale)} (${detail})` : t("browser.screenshotUnavailable", locale), "warn");
    } finally { setScreenshotBusy(false); }
  };
  const handleResizeStart = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const startW = dockWidth;
    startPaneResizeDrag(event, {
      onMove: ({ dx }) => setDockWidth(clampBrowserDockWidth(startW - dx)),
    });
  };
  const handleSelectEngine = (nextId: BrowserSearchEngineId): void => {
    updateCompPrefs((prev) => ({ ...prev, browser: { ...prev.browser, searchEngineId: nextId } }));
    setActivePopover("none");
  };
  const handleOpenBrowserSettings = onOpenSettings
    ? (): void => { updateCompPrefs((prev) => ({ ...prev, activeSubpage: "browser" })); onOpenSettings(); }
    : undefined;

  const activeUrl = activeTab.url || "";
  const activeBookmark = useMemo(() => findBookmarkByUrl(bookmarks, activeUrl), [bookmarks, activeUrl]);
  const handleStarClick = (): void => {
    if (!isHttpUrl(activeUrl)) { onNotify?.(L("打开网页后即可一键收藏", "Open a webpage first to bookmark it"), "info"); return; }
    if (activeBookmark) {
      setBookmarkEditTitle(activeBookmark.title);
      setBookmarkEditFolder(activeBookmark.folder);
      setActivePopover((prev) => (prev === "bookmark-edit" ? "none" : "bookmark-edit"));
    } else {
      const nextTitle = activeTab.title || extractDisplayHost(activeUrl);
      updateBookmarks((prev) => upsertBookmark(prev, { url: activeUrl, title: nextTitle, folder: DEFAULT_BOOKMARK_FOLDER, pinned: true }));
      setBookmarkEditTitle(nextTitle);
      setBookmarkEditFolder(DEFAULT_BOOKMARK_FOLDER);
      setActivePopover("bookmark-edit");
      onNotify?.(L("已加入全局网页收藏夹", "Added to global bookmarks"), "success");
    }
  };
  const handleSaveBookmarkEdit = (ev: FormEvent): void => {
    ev.preventDefault();
    if (!isHttpUrl(activeUrl)) return;
    updateBookmarks((prev) =>
      upsertBookmark(prev, {
        ...(activeBookmark ? { id: activeBookmark.id, pinned: activeBookmark.pinned } : { pinned: true }),
        url: activeUrl,
        title: bookmarkEditTitle.trim() || extractDisplayHost(activeUrl),
        folder: bookmarkEditFolder.trim() || DEFAULT_BOOKMARK_FOLDER,
      }),
    );
    setActivePopover("none");
  };
  const handleRemoveCurrentBookmark = (): void => {
    if (!activeBookmark) return;
    updateBookmarks((prev) => removeBookmarkById(prev, activeBookmark.id));
    setActivePopover("none");
    onNotify?.(L("已移出收藏夹", "Removed from bookmarks"), "info");
  };

  return {
    L, desktop, compPrefs, updateCompPrefs, bookmarks, updateBookmarks, history, updateHistory,
    browserEnabled, activePartition, sessionResetNonce, searchEngineId, customSearchUrlTemplate,
    showBookmarksBar, activeEngine, workBrowserEntries, tabs, tabPartitions, tabReloadNonces, activeTab, setActiveTabId, dockWidth, setDockWidth,
    urlInput, setUrlInput, omniboxFocused, setOmniboxFocused, activeSuggestionIdx, setActiveSuggestionIdx,
    activePopover, setActivePopover, popoverFilter, setPopoverFilter, bookmarkEditTitle, setBookmarkEditTitle,
    bookmarkEditFolder, setBookmarkEditFolder, agentActivity, bridgeStatus, statusLoading, previewLoading,
    previewError, previewSnapshot, screenshotBusy, lastScreenshotDataUrl, dockRootRef, urlInputRef,
    updateTab, recordVisit, registerWebviewElement, handleWebviewReady, openNewTab, closeTab,
    refreshBridgeStatus, handleFetchPreview, navigateOmnibox, suggestions, handleFormSubmit,
    handleOmniboxKeyDown, handleBack, handleForward, handleReload, handleRetryLoad, handleOpenExternalTab,
    isInteractiveWebIframeTab, handleSaveAsWebNode,
    handleScreenshot, handleResizeStart, handleSelectEngine, handleOpenBrowserSettings, activeUrl,
    activeBookmark, handleStarClick, handleSaveBookmarkEdit, handleRemoveCurrentBookmark,
  };
}
