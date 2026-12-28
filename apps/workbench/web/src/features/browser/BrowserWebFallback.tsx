/**
 * @calcite/workbench —— 内置浏览器 Web 预览端降级视图（`web.fetch_preview` + 截屏卡片）。
 */
import type { WebSourceSnapshot } from "../../types.ts";
import { isHttpUrl } from "../../lib/browser-state-store.ts";
import { t } from "../../lib/i18n.ts";
import { MarkdownView } from "../../components/MarkdownField.tsx";
import type { BrowserStatusPayload } from "./types.ts";

export interface BrowserWebFallbackProps {
  L: (zh: string, en: string) => string;
  locale: "zh-CN" | "en-US";
  bridgeStatus: BrowserStatusPayload | null;
  statusLoading: boolean;
  refreshBridgeStatus: () => Promise<void>;
  activeUrl: string;
  activeTitle: string;
  urlInput: string;
  previewLoading: boolean;
  previewError: string | null;
  previewSnapshot: WebSourceSnapshot | null;
  lastScreenshotDataUrl: string | null;
  canSaveWebNode: boolean;
  handleFetchPreview: () => Promise<void>;
  handleSaveAsWebNode: () => void;
}

export function BrowserWebFallback(p: BrowserWebFallbackProps) {
  const { L, locale, bridgeStatus, previewSnapshot } = p;
  const isLocalMountPreview = /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/api\/mounts\/[^/]+\/preview\//i.test(p.activeUrl);
  if (isLocalMountPreview) {
    let iframeSrc = p.activeUrl;
    try {
      const parsed = new URL(p.activeUrl);
      if (!parsed.searchParams.has("shim")) parsed.searchParams.set("shim", "1");
      iframeSrc = parsed.href;
    } catch (err) {
      console.debug("[BrowserWebFallback] preview URL parse skipped:", err);
    }
    return (
      <div className="browser-dock-fallback" data-testid="browser-dock-local-preview" style={{ padding: 0, height: "100%", display: "flex", flexDirection: "column" }}>
        <iframe
          src={iframeSrc}
          title={p.activeTitle || p.activeUrl}
          data-testid="browser-dock-local-preview-iframe"
          sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock"
          allow="fullscreen; autoplay; gamepad; clipboard-write"
          referrerPolicy="no-referrer"
          style={{ width: "100%", flex: "1 1 auto", minHeight: 0, border: 0 }}
        />
      </div>
    );
  }
  return (
    <div className="browser-dock-fallback" data-testid="browser-dock-fallback">
      <div className="browser-dock-fallback-head">
        <div className="browser-dock-status-row">
          <span
            className={`browser-dock-status-pill ${bridgeStatus?.attached ? "attached" : "standalone"}`}
            data-testid="browser-dock-bridge-status"
          >
            <i aria-hidden="true" />
            {bridgeStatus?.attached ? t("browser.statusConnected", locale) : t("browser.statusStandalone", locale)}
          </span>
          <button
            type="button"
            className="btn tiny"
            disabled={p.statusLoading}
            onClick={() => void p.refreshBridgeStatus()}
          >
            {t("browser.refreshStatus", locale)}
          </button>
        </div>
        <div className="browser-dock-fallback-url mono">{p.activeUrl || "—"}</div>
        {p.activeTitle && <div className="browser-dock-fallback-title">{p.activeTitle}</div>}
        <div className="browser-dock-fallback-actions">
          <button
            type="button"
            className="btn small primary"
            data-testid="browser-dock-fetch-preview"
            disabled={p.previewLoading || !isHttpUrl(p.urlInput || p.activeUrl)}
            onClick={() => void p.handleFetchPreview()}
          >
            {p.previewLoading ? t("browser.fetchingPreview", locale) : t("browser.fetchPreview", locale)}
          </button>
          {p.canSaveWebNode && (
            <button type="button" className="btn small" onClick={() => p.handleSaveAsWebNode()}>
              {t("browser.saveAsNode", locale)}
            </button>
          )}
        </div>
      </div>

      {p.previewError && (
        <div className="mcp-error-box" role="alert">
          {p.previewError}
        </div>
      )}

      {p.lastScreenshotDataUrl && (
        <div className="browser-dock-shot-wrap">
          <img src={p.lastScreenshotDataUrl} alt={t("browser.screenshot", locale)} className="browser-dock-shot-img" />
        </div>
      )}

      {previewSnapshot ? (
        <div className="browser-dock-preview-card" data-testid="browser-dock-preview-card">
          <div className="browser-dock-preview-head">
            <strong className="browser-dock-preview-title">
              {previewSnapshot.title || previewSnapshot.url}
            </strong>
            <span className="browser-dock-preview-meta mono">
              {previewSnapshot.fetchModeUsed} · {previewSnapshot.charCount ?? previewSnapshot.markdown.length}{" "}
              {L("字", "chars")}
            </span>
          </div>
          <div className="browser-dock-preview-body">
            <MarkdownView content={previewSnapshot.markdown} compact />
          </div>
        </div>
      ) : (
        <div className="browser-dock-empty-hint">{t("browser.noPreviewYet", locale)}</div>
      )}
    </div>
  );
}
