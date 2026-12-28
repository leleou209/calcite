/**
 * Sandboxed Live HTML5 Preview Session & Stage (`HtmlLivePreviewStage`).
 *
 * Runs interactive HTML/JS/Canvas/WebGL/ES-Module pages from the daemon's read-only
 * path-scoped ticket endpoint (`/api/mounts/:alias/preview/:ticket/<relPath>`) inside
 * an opaque-origin `<iframe sandbox="allow-scripts ...">` (NEVER `allow-same-origin`),
 * while preserving strict `sandbox=""` static `srcDoc` mode for plain static markup.
 */
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildMountPreviewUrl } from "../../api/client/helpers.ts";
import type { WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import {
  HTML_LIVE_ALLOW,
  HTML_LIVE_SANDBOX,
  detectInteractiveHtml,
  type HtmlPreviewRuntimeError,
} from "./html-preview-helpers.ts";

export { HTML_LIVE_ALLOW, HTML_LIVE_SANDBOX, detectInteractiveHtml, type HtmlPreviewRuntimeError };

const MAX_RUNTIME_ERRORS = 20;
const DRAFT_SYNC_DEBOUNCE_MS = 320;
const MAX_DRAFT_SYNC_CHARS = 900 * 1024;

export interface UseHtmlPreviewSessionOptions {
  enabled: boolean;
  path: string;
  mountAlias: string;
  liveContent: string;
  dirty: boolean;
  baseUrl?: string;
  mediaTicket?: string;
  client: WorkspaceIdeClient;
}

export interface HtmlPreviewSession {
  hasInteractiveHtml: boolean;
  scriptsEnabled: boolean;
  liveIframeUrl: string;
  externalBrowserUrl: string;
  ticketError: string | null;
  reloadNonce: number;
  runtimeErrors: HtmlPreviewRuntimeError[];
  errorsOpen: boolean;
  iframeRef: RefObject<HTMLIFrameElement>;
  toggleScriptsMode: () => void;
  setStaticMode: () => void;
  reload: () => void;
  retryTicket: () => void;
  toggleErrorsOpen: () => void;
  clearErrors: () => void;
  openInBuiltinBrowser: () => void;
  openExternalBrowser: () => void;
}

export function useHtmlPreviewSession(opts: UseHtmlPreviewSessionOptions): HtmlPreviewSession {
  const { enabled, path, mountAlias, liveContent, dirty, baseUrl, mediaTicket, client } = opts;
  const docKey = `${mountAlias}:${path}`;
  const hasInteractiveHtml = useMemo(() => (enabled ? detectInteractiveHtml(liveContent) : false), [enabled, liveContent]);

  const [userPref, setUserPref] = useState<boolean | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [diskRev, setDiskRev] = useState(0);
  const [ticketState, setTicketState] = useState<{ ticket: string; expiresAt: number } | null>(null);
  const [ticketError, setTicketError] = useState<string | null>(null);
  const [ticketAttempt, setTicketAttempt] = useState(0);
  const [draftId, setDraftId] = useState<string | null>(null);
  const [runtimeErrors, setRuntimeErrors] = useState<HtmlPreviewRuntimeError[]>([]);
  const [errorsOpen, setErrorsOpen] = useState(false);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const prevDocKeyRef = useRef(docKey);
  const lastCleanContentRef = useRef<string | null>(null);

  const scriptsEnabled = enabled && (userPref ?? hasInteractiveHtml);

  useEffect(() => {
    if (prevDocKeyRef.current === docKey) return;
    prevDocKeyRef.current = docKey;
    lastCleanContentRef.current = null;
    setUserPref(null);
    setDraftId(null);
    setDiskRev(0);
    setRuntimeErrors([]);
    setErrorsOpen(false);
  }, [docKey]);

  // Issue a 30-minute read-only preview ticket whenever live HTML preview is active.
  useEffect(() => {
    if (!scriptsEnabled) return;
    const now = Date.now();
    if (ticketState && ticketState.expiresAt - now > 90_000) return;
    let cancelled = false;
    setTicketError(null);
    client
      .issueMediaTicket("preview")
      .then((res) => {
        if (cancelled) return;
        setTicketState({ ticket: res.ticket, expiresAt: res.expiresAt });
        setTicketError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        if (mediaTicket) {
          setTicketState({ ticket: mediaTicket, expiresAt: Date.now() + 4 * 60_000 });
          setTicketError(null);
        } else {
          setTicketError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [scriptsEnabled, client, mediaTicket, ticketState, ticketAttempt]);

  // Auto-reload preview when disk content changes externally (e.g. AI assistant edits index.html).
  useEffect(() => {
    if (!scriptsEnabled) return;
    if (dirty) return;
    if (!liveContent) return;
    if (lastCleanContentRef.current === null) {
      lastCleanContentRef.current = liveContent;
      return;
    }
    if (lastCleanContentRef.current !== liveContent) {
      lastCleanContentRef.current = liveContent;
      setDraftId(null);
      setDiskRev((r) => r + 1);
    }
  }, [scriptsEnabled, dirty, liveContent]);

  // Debounce-sync unsaved HTML edits in Split Mode to ephemeral daemon draft cache (zero disk writes).
  useEffect(() => {
    if (!scriptsEnabled) return;
    if (!dirty) {
      setDraftId(null);
      return;
    }
    if (liveContent.length > MAX_DRAFT_SYNC_CHARS) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      client
        .saveHtmlPreviewDraft(mountAlias, { path, content: liveContent })
        .then((res) => {
          if (!cancelled) setDraftId(res.draftId);
        })
        .catch((err) => {
          console.debug("[HtmlLivePreviewStage] preview-draft sync skipped:", err);
        });
    }, DRAFT_SYNC_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [scriptsEnabled, dirty, liveContent, mountAlias, path, client]);

  const effectiveBaseUrl = baseUrl || client.getBaseUrl();
  const activeTicket = ticketState?.ticket || "";
  const versionToken = `${reloadNonce}-${diskRev}`;

  const liveIframeUrl = useMemo(() => {
    if (!scriptsEnabled || !activeTicket || !path) return "";
    try {
      return buildMountPreviewUrl(effectiveBaseUrl, mountAlias, activeTicket, path, {
        shim: true,
        ...(draftId ? { draftId } : {}),
        v: versionToken,
      });
    } catch (err) {
      console.debug("[HtmlLivePreviewStage] build live preview URL failed:", err);
      return "";
    }
  }, [scriptsEnabled, activeTicket, effectiveBaseUrl, mountAlias, path, draftId, versionToken]);

  const externalBrowserUrl = useMemo(() => {
    if (!enabled || !activeTicket || !path) return "";
    try {
      const relOrAbs = buildMountPreviewUrl(effectiveBaseUrl, mountAlias, activeTicket, path, {
        ...(draftId ? { draftId } : {}),
      });
      if (/^https?:\/\//i.test(relOrAbs)) return relOrAbs;
      return typeof window !== "undefined" ? new URL(relOrAbs, window.location.href).href : relOrAbs;
    } catch (err) {
      console.debug("[HtmlLivePreviewStage] build external URL failed:", err);
      return "";
    }
  }, [enabled, activeTicket, effectiveBaseUrl, mountAlias, path, draftId]);

  // Clear runtime errors whenever the preview reloads or navigates.
  useEffect(() => {
    setRuntimeErrors([]);
  }, [liveIframeUrl, scriptsEnabled]);

  // Collect runtime errors forwarded from the `?shim=1` error bridge inside the sandboxed iframe.
  useEffect(() => {
    if (!scriptsEnabled) return;
    const onMessage = (ev: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || ev.source !== win) return;
      const data = ev.data as Record<string, unknown> | null;
      if (!data || data.type !== "calcite:html-preview:error") return;
      const msg = typeof data.message === "string" && data.message.trim() ? data.message.trim() : "Runtime error";
      const line = typeof data.line === "number" && Number.isFinite(data.line) && data.line > 0 ? data.line : undefined;
      const col = typeof data.col === "number" && Number.isFinite(data.col) && data.col > 0 ? data.col : undefined;
      const source = typeof data.source === "string" && data.source.trim() ? data.source.trim() : undefined;
      setRuntimeErrors((prev) => {
        if (prev.length >= MAX_RUNTIME_ERRORS) return prev;
        if (prev.some((e) => e.message === msg && e.line === line)) return prev;
        return [...prev, { message: msg, ...(source ? { source } : {}), ...(line ? { line } : {}), ...(col ? { col } : {}) }];
      });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [scriptsEnabled]);

  const toggleScriptsMode = useCallback(() => {
    setUserPref((prev) => !(prev ?? hasInteractiveHtml));
    setRuntimeErrors([]);
    setErrorsOpen(false);
  }, [hasInteractiveHtml]);

  const setStaticMode = useCallback(() => {
    setUserPref(false);
    setRuntimeErrors([]);
    setErrorsOpen(false);
  }, []);

  const reload = useCallback(() => {
    setRuntimeErrors([]);
    setReloadNonce((n) => n + 1);
    if (ticketState && ticketState.expiresAt - Date.now() < 5 * 60_000) {
      setTicketState(null);
      setTicketAttempt((a) => a + 1);
    }
  }, [ticketState]);

  const retryTicket = useCallback(() => {
    setTicketState(null);
    setTicketError(null);
    setTicketAttempt((a) => a + 1);
  }, []);

  const openInBuiltinBrowser = useCallback(() => {
    if (!externalBrowserUrl) return;
    try {
      const target = new URL(externalBrowserUrl);
      target.searchParams.set("v", String(Date.now()));
      window.dispatchEvent(new CustomEvent("calcite:open-browser", { detail: { url: target.href, mode: "tab" } }));
    } catch (err) {
      console.debug("[HtmlLivePreviewStage] parse externalBrowserUrl failed, falling back:", err);
      window.dispatchEvent(new CustomEvent("calcite:open-browser", { detail: { url: externalBrowserUrl, mode: "tab" } }));
    }
  }, [externalBrowserUrl]);

  const openExternalBrowser = useCallback(() => {
    if (!externalBrowserUrl) return;
    window.open(externalBrowserUrl, "_blank", "noopener,noreferrer");
  }, [externalBrowserUrl]);

  return {
    hasInteractiveHtml,
    scriptsEnabled,
    liveIframeUrl,
    externalBrowserUrl,
    ticketError,
    reloadNonce,
    runtimeErrors,
    errorsOpen,
    iframeRef,
    toggleScriptsMode,
    setStaticMode,
    reload,
    retryTicket,
    toggleErrorsOpen: () => setErrorsOpen((v) => !v),
    clearErrors: () => {
      setRuntimeErrors([]);
      setErrorsOpen(false);
    },
    openInBuiltinBrowser,
    openExternalBrowser,
  };
}

export interface HtmlLivePreviewStageProps {
  path: string;
  iframeWidth: string;
  sanitizedHtmlSrcDoc: string;
  session: HtmlPreviewSession;
}

export function HtmlLivePreviewStage(props: HtmlLivePreviewStageProps) {
  const { path, iframeWidth, sanitizedHtmlSrcDoc, session } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  return (
    <div className="doc-html-stage-wrap">
      <div className="doc-html-stage" data-testid="vm-html-preview-stage">
        {!session.scriptsEnabled ? (
          <iframe
            key="html-static"
            className="doc-html-sandbox-frame"
            data-testid="vm-html-iframe"
            data-html-mode="static"
            sandbox=""
            title={path}
            srcDoc={sanitizedHtmlSrcDoc}
            style={{ width: iframeWidth }}
          />
        ) : session.liveIframeUrl ? (
          <iframe
            ref={session.iframeRef}
            key={`html-live-${session.reloadNonce}`}
            className="doc-html-sandbox-frame"
            data-testid="vm-html-iframe"
            data-html-mode="live"
            sandbox={HTML_LIVE_SANDBOX}
            allow={HTML_LIVE_ALLOW}
            referrerPolicy="no-referrer"
            title={path}
            src={session.liveIframeUrl}
            style={{ width: iframeWidth }}
          />
        ) : session.ticketError ? (
          <div className="doc-large-preview-guard" data-testid="vm-html-preview-error">
            <div className="doc-large-preview-guard-head">
              <UiIcon name="alert-circle" size={14} />
              <span>{L(`无法初始化实时预览沙箱：${session.ticketError}`, `Failed to initialize live preview sandbox: ${session.ticketError}`)}</span>
            </div>
            <div className="doc-toolbar-group">
              <button type="button" className="ide-btn-chip" onClick={session.retryTicket}>{L("重试", "Retry")}</button>
              <button type="button" className="ide-btn-chip" onClick={session.setStaticMode}>{L("切回静态预览", "Switch to Static")}</button>
            </div>
          </div>
        ) : (
          <div className="doc-html-loading" data-testid="vm-html-preview-loading">
            <UiIcon name="refresh" size={16} />
            <span>{L("正在初始化安全沙箱预览...", "Initializing sandboxed live preview...")}</span>
          </div>
        )}
      </div>

      {session.scriptsEnabled && session.errorsOpen && session.runtimeErrors.length > 0 && (
        <div className="doc-html-error-drawer" data-testid="vm-html-error-drawer">
          <div className="doc-html-error-head">
            <span>{L(`页面脚本错误 (${session.runtimeErrors.length})`, `Page Script Errors (${session.runtimeErrors.length})`)}</span>
            <button type="button" className="ide-btn-chip" onClick={session.clearErrors}>
              <UiIcon name="close" size={11} />
              <span>{L("清空", "Clear")}</span>
            </button>
          </div>
          <div className="doc-html-error-list">
            {session.runtimeErrors.map((err, idx) => (
              <div key={`${idx}-${err.message}`} className="doc-html-error-row">
                <UiIcon name="alert-circle" size={12} />
                <span>{err.message}</span>
                {err.line ? <em className="doc-html-error-loc">L{err.line}{err.col ? `:${err.col}` : ""}</em> : null}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
