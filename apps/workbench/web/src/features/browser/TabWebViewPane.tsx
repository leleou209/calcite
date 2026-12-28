/**
 * @calcite/workbench —— Electron `<webview>` 单标签隔离宿主管道。
 */
import { createElement, useEffect, useRef } from "react";
import { isHttpUrl, type BrowserTabState } from "../../lib/browser-state-store.ts";
import { DEFAULT_BLANK_URL, type ElectronWebViewElement } from "./types.ts";

export interface TabWebViewPaneProps {
  tab: BrowserTabState;
  active: boolean;
  partition: string;
  sessionResetNonce: number;
  reloadNonce?: number;
  registerElement: (tabId: string, el: ElectronWebViewElement | null) => void;
  onReady: (tabId: string, wcId: number | undefined, el: ElectronWebViewElement, mountedSrc?: string) => void;
  onUpdateTab: (tabId: string, patch: Partial<BrowserTabState>) => void;
  onRecordVisit: (url: string, title?: string) => void;
}

export function TabWebViewPane({
  tab,
  active,
  partition,
  sessionResetNonce,
  reloadNonce = 0,
  registerElement,
  onReady,
  onUpdateTab,
  onRecordVisit,
}: TabWebViewPaneProps) {
  const elRef = useRef<ElectronWebViewElement | null>(null);
  const mountKey = `${tab.id}-${partition}-${sessionResetNonce}-${reloadNonce}`;
  const lastMountKeyRef = useRef<string>(mountKey);
  const initialSrcRef = useRef<string>(isHttpUrl(tab.url) ? tab.url : DEFAULT_BLANK_URL);
  if (lastMountKeyRef.current !== mountKey) {
    lastMountKeyRef.current = mountKey;
    initialSrcRef.current = isHttpUrl(tab.url) ? tab.url : DEFAULT_BLANK_URL;
  }
  const latestTabUrlRef = useRef<string>(tab.url);
  latestTabUrlRef.current = tab.url;
  const callbacksRef = useRef({ registerElement, onReady, onUpdateTab, onRecordVisit });
  callbacksRef.current = { registerElement, onReady, onUpdateTab, onRecordVisit };

  useEffect(() => {
    const el = elRef.current;
    if (!el) return;
    callbacksRef.current.registerElement(tab.id, el);

    const syncFlags = (): { canGoBack: boolean; canGoForward: boolean } => {
      try {
        return {
          canGoBack: Boolean(el.canGoBack?.()),
          canGoForward: Boolean(el.canGoForward?.()),
        };
      } catch {
        return { canGoBack: false, canGoForward: false };
      }
    };

    const onDomReady = (): void => {
      try {
        const wcId = el.getWebContentsId?.();
        const validWcId = typeof wcId === "number" && Number.isInteger(wcId) && wcId > 0 ? wcId : undefined;
        const liveUrl = el.getURL?.() || "";
        const liveTitle = el.getTitle?.() || "";
        const flags = syncFlags();
        callbacksRef.current.onUpdateTab(tab.id, {
          ...(validWcId !== undefined ? { webContentsId: validWcId } : {}),
          ...(isHttpUrl(liveUrl) ? { url: liveUrl } : {}),
          ...(liveTitle ? { title: liveTitle } : {}),
          ...flags,
        });
        callbacksRef.current.onReady(tab.id, validWcId, el, initialSrcRef.current);
      } catch (err) {
        console.debug("[tab-webview] dom-ready bridge sync failed:", err);
      }
    };

    const onNavigate = (event: Event): void => {
      const nextUrl = (event as Event & { url?: string }).url ?? el.getURL?.() ?? "";
      const flags = syncFlags();
      if (isHttpUrl(nextUrl)) {
        callbacksRef.current.onUpdateTab(tab.id, { url: nextUrl, loadError: null, ...flags });
        callbacksRef.current.onRecordVisit(nextUrl, el.getTitle?.() || undefined);
      } else {
        callbacksRef.current.onUpdateTab(tab.id, { loadError: null, ...flags });
      }
    };

    const onTitleUpdated = (event: Event): void => {
      const nextTitle = (event as Event & { title?: string }).title ?? el.getTitle?.() ?? "";
      if (nextTitle) {
        callbacksRef.current.onUpdateTab(tab.id, { title: nextTitle });
        const liveUrl = el.getURL?.() || "";
        if (isHttpUrl(liveUrl)) callbacksRef.current.onRecordVisit(liveUrl, nextTitle);
      }
    };

    const onStartLoading = (): void => {
      callbacksRef.current.onUpdateTab(tab.id, { loading: true, loadError: null });
    };

    const onFailLoad = (event: Event): void => {
      const failEvent = event as Event & {
        errorCode?: number;
        errorDescription?: string;
        validatedURL?: string;
        isMainFrame?: boolean;
      };
      if (failEvent.errorCode === -3 || failEvent.isMainFrame === false) return;
      callbacksRef.current.onUpdateTab(tab.id, {
        loading: false,
        loadError: {
          errorCode: failEvent.errorCode,
          errorDescription:
            failEvent.errorDescription || (typeof failEvent.errorCode === "number" ? `ERR_${failEvent.errorCode}` : ""),
          ...(failEvent.validatedURL ? { url: failEvent.validatedURL } : {}),
        },
      });
    };

    const onStopLoading = (): void => {
      try {
        const liveUrl = el.getURL?.() || "";
        const liveTitle = el.getTitle?.() || "";
        const flags = syncFlags();
        callbacksRef.current.onUpdateTab(tab.id, {
          loading: false,
          ...(isHttpUrl(liveUrl) ? { url: liveUrl } : {}),
          ...(liveTitle ? { title: liveTitle } : {}),
          ...flags,
        });
        if (isHttpUrl(liveUrl)) callbacksRef.current.onRecordVisit(liveUrl, liveTitle || undefined);
      } catch {
        callbacksRef.current.onUpdateTab(tab.id, { loading: false });
      }
    };

    const readSafeUrl = (): string => {
      try { return el.getURL?.() || ""; } catch (err) { void err; return ""; }
    };

    const onRenderProcessGone = (event: Event): void => {
      const gone = event as Event & { details?: { reason?: string }; reason?: string };
      const reason = gone.details?.reason || gone.reason || "crashed";
      const liveUrl = readSafeUrl();
      const targetUrl = isHttpUrl(liveUrl) ? liveUrl : isHttpUrl(latestTabUrlRef.current) ? latestTabUrlRef.current : undefined;
      callbacksRef.current.onUpdateTab(tab.id, {
        loading: false,
        loadError: {
          errorCode: -500,
          errorDescription: `RENDER_PROCESS_GONE (${reason})`,
          ...(targetUrl ? { url: targetUrl } : {}),
        },
      });
    };

    const onUnresponsive = (): void => {
      const liveUrl = readSafeUrl();
      const targetUrl = isHttpUrl(liveUrl) ? liveUrl : isHttpUrl(latestTabUrlRef.current) ? latestTabUrlRef.current : undefined;
      callbacksRef.current.onUpdateTab(tab.id, {
        loading: false,
        loadError: {
          errorCode: -501,
          errorDescription: "PAGE_UNRESPONSIVE",
          ...(targetUrl ? { url: targetUrl } : {}),
        },
      });
    };

    const onResponsive = (): void => {
      callbacksRef.current.onUpdateTab(tab.id, { loadError: null });
    };

    el.addEventListener("dom-ready", onDomReady);
    el.addEventListener("did-navigate", onNavigate);
    el.addEventListener("did-navigate-in-page", onNavigate);
    el.addEventListener("page-title-updated", onTitleUpdated);
    el.addEventListener("did-start-loading", onStartLoading);
    el.addEventListener("did-stop-loading", onStopLoading);
    el.addEventListener("did-fail-load", onFailLoad);
    el.addEventListener("render-process-gone", onRenderProcessGone);
    el.addEventListener("unresponsive", onUnresponsive);
    el.addEventListener("responsive", onResponsive);

    return () => {
      el.removeEventListener("dom-ready", onDomReady);
      el.removeEventListener("did-navigate", onNavigate);
      el.removeEventListener("did-navigate-in-page", onNavigate);
      el.removeEventListener("page-title-updated", onTitleUpdated);
      el.removeEventListener("did-start-loading", onStartLoading);
      el.removeEventListener("did-stop-loading", onStopLoading);
      el.removeEventListener("did-fail-load", onFailLoad);
      el.removeEventListener("render-process-gone", onRenderProcessGone);
      el.removeEventListener("unresponsive", onUnresponsive);
      el.removeEventListener("responsive", onResponsive);
      callbacksRef.current.registerElement(tab.id, null);
    };
  }, [tab.id, partition, sessionResetNonce, reloadNonce]);

  return createElement("webview", {
    key: mountKey,
    ref: elRef,
    src: initialSrcRef.current,
    partition,
    className: `browser-dock-webview ${active ? "is-active" : "is-hidden"}`,
    "data-testid": active ? "browser-dock-webview" : `browser-dock-webview-${tab.id}`,
  });
}
