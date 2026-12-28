/**
 * Stage K2 Sandboxed Self-Authored Calcite App Surface (`CustomAppDocumentSurface`).
 */
import { useEffect, useRef, useState } from "react";
import type { WorkspaceIdeClient } from "../../api/workspace-ide-client.ts";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";
import { workbenchKernel, type ActiveContextSnapshot } from "../../shell/workbench-kernel.ts";
import { normalizeAppUiEntry } from "../plugins/plugin-manager-helpers.ts";
import "../../styles/05-features/calcite-dockview.css";

export interface CustomAppDocumentSurfaceProps {
  appId: string;
  title: string;
  uiUrl?: string;
  uiEntry?: string;
  client?: WorkspaceIdeClient;
  onOpenResource?: (uri: string) => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

const readColorScheme = (): "dark" | "light" =>
  typeof document !== "undefined" && document.documentElement.dataset.colorScheme === "dark" ? "dark" : "light";

function normalizeResolvedAppUiUrl(rawUrl: string): string {
  return rawUrl.replace(/(\/api\/apps\/[^/]+\/ui\/)ui\/+/i, "$1");
}

/** Sandboxed `<iframe sandbox="allow-scripts">` host for Stage K2 user-authored Calcite Apps. */
export function CustomAppDocumentSurface(props: CustomAppDocumentSurfaceProps) {
  const { appId, title, uiUrl, uiEntry = "index.html", client, onOpenResource, onNotify } = props;
  const normalizedEntry = normalizeAppUiEntry(uiEntry);
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [resolvedUrl, setResolvedUrl] = useState(uiUrl ? normalizeResolvedAppUiUrl(uiUrl) : "");
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (uiUrl) {
      setResolvedUrl(normalizeResolvedAppUiUrl(uiUrl));
      setError(null);
      return;
    }
    if (!client) {
      setError(pickLocale(locale, "未连接本地服务，无法签发应用界面票据", "Daemon unavailable for app UI ticket"));
      return;
    }
    let cancelled = false;
    client
      .issueAppUiTicket(appId)
      .then((res) => {
        if (!cancelled) {
          setResolvedUrl(normalizeResolvedAppUiUrl(client.buildAppUiUrl(appId, normalizedEntry, res.ticket)));
          setError(null);
        }
      })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); });
    return () => { cancelled = true; };
  }, [appId, uiUrl, normalizedEntry, client, locale]);

  const postToIframe = (payload: Record<string, unknown>) => {
    iframeRef.current?.contentWindow?.postMessage(payload, "*");
  };

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (!iframeRef.current?.contentWindow || ev.source !== iframeRef.current.contentWindow) return;
      const data = ev.data as Record<string, unknown> | null;
      if (!data || typeof data.type !== "string" || !data.type.startsWith("calcite:app:")) return;
      if (data.type === "calcite:app:ready") {
        setReady(true);
        postToIframe({ type: "calcite:host:init", appId, scheme: readColorScheme(), activeContext: workbenchKernel.getActiveContext() });
      } else if (data.type === "calcite:app:open_resource" && typeof data.uri === "string") {
        onOpenResource?.(data.uri);
      } else if (data.type === "calcite:app:notify" && typeof data.message === "string") {
        const tone = data.tone === "success" || data.tone === "warn" || data.tone === "error" ? data.tone : "info";
        onNotify?.(data.message, tone);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [appId, onOpenResource, onNotify]);

  useEffect(() => {
    const offCtx = workbenchKernel.subscribeActiveContext((snap: ActiveContextSnapshot | null) => {
      postToIframe({ type: "calcite:host:context", activeContext: snap });
    });
    const observer =
      typeof MutationObserver !== "undefined" && typeof document !== "undefined"
        ? new MutationObserver(() => postToIframe({ type: "calcite:host:theme", scheme: readColorScheme() }))
        : null;
    if (observer && typeof document !== "undefined") {
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-color-scheme"] });
    }
    return () => { offCtx(); observer?.disconnect(); };
  }, []);

  return (
    <section className="ide-editor-pane" data-testid="ide-custom-app-surface" data-app-id={appId}>
      <div className="ide-breadcrumb-bar">
        <div className="ide-breadcrumb-path">
          <UiIcon name="box" size={12} />
          <span className="ide-breadcrumb-seg is-last">{title}</span>
          <span className="ide-tab-badge">{appId}</span>
        </div>
        <span className="ide-count-pill">{ready ? L("沙箱已就绪", "Sandboxed Ready") : L("沙箱加载中", "Loading")}</span>
      </div>
      {error ? (
        <div className="ide-error-strip" data-testid="ide-custom-app-error">
          <UiIcon name="alert-circle" size={13} />
          <span>{error}</span>
        </div>
      ) : resolvedUrl ? (
        <iframe ref={iframeRef} className="ide-custom-app-frame" data-testid="ide-custom-app-frame" title={title} src={resolvedUrl} sandbox="allow-scripts" referrerPolicy="no-referrer" />
      ) : (
        <div className="ide-empty-state">
          <UiIcon name="refresh" size={18} />
          <p className="ide-empty-desc">{L("正在准备安全沙箱...", "Preparing app sandbox...")}</p>
        </div>
      )}
    </section>
  );
}
