/**
 * High-Fidelity `.pptx` Slide Renderer (`PptxFidelityPreview`) powered by `pptx-preview`.
 *
 * Fetches the raw `.pptx` binary via authenticated `rawUrl` and renders original PowerPoint
 * slide geometry, themes, images, shapes, tables, and charts offline.
 */
import { useEffect, useRef, useState } from "react";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";

export interface PptxFidelityPreviewProps {
  rawUrl: string;
  authToken?: string;
  reloadKey?: number;
  onFallbackToStructured?: () => void;
}

export function PptxFidelityPreview(props: PptxFidelityPreviewProps) {
  const { rawUrl, authToken, reloadKey = 0, onFallbackToStructured } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !rawUrl) return;
    let cancelled = false;
    let destroyFn: (() => void) | null = null;
    let previewInFlight = false;
    let capturedInternalError: Error | null = null;
    setLoading(true);
    setError(null);
    host.innerHTML = "";

    const headers: Record<string, string> = {};
    if (authToken) headers.Authorization = `Bearer ${authToken}`;

    // pptx-preview triggers unawaited SlideMaster.load() internally; guard against
    // floating rejections from malformed/minimal third-party decks so they surface
    // cleanly in UI state instead of crashing the page as uncaught pageerror.
    const onUnhandledRejection = (ev: PromiseRejectionEvent) => {
      if (!previewInFlight) return;
      const reason = ev.reason;
      const msg = reason instanceof Error ? reason.message : String(reason ?? "");
      const stack = reason instanceof Error ? String(reason.stack ?? "") : "";
      if (/pptx-preview|_parseDefaultTextStyle|_parseTextStyles|_parseRels|slideMaster|slideLayout/i.test(`${stack} ${msg}`)) {
        ev.preventDefault();
        capturedInternalError = reason instanceof Error ? reason : new Error(msg || "pptx-preview internal error");
        if (!cancelled) {
          setError(capturedInternalError.message);
          setLoading(false);
        }
      }
    };

    const detachGuard = () => {
      previewInFlight = false;
      if (typeof window !== "undefined") {
        window.removeEventListener("unhandledrejection", onUnhandledRejection);
      }
    };

    const run = async () => {
      const resp = await fetch(rawUrl, { headers });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = await resp.arrayBuffer();
      if (cancelled || !hostRef.current) return;
      const mod = await import("pptx-preview");
      if (cancelled || !hostRef.current) return;
      const rect = hostRef.current.getBoundingClientRect();
      const width = Math.max(480, Math.min(1200, Math.round((rect.width || 920) - 24)));
      const height = Math.round((width * 9) / 16);
      if (typeof window !== "undefined") {
        window.addEventListener("unhandledrejection", onUnhandledRejection);
      }
      previewInFlight = true;
      try {
        const previewer = mod.init(hostRef.current, { width, height });
        destroyFn = () => previewer.destroy();
        await previewer.preview(buf);
        await new Promise((resolve) => setTimeout(resolve, 0));
      } finally {
        detachGuard();
      }
      if (capturedInternalError) throw capturedInternalError;
    };

    void run()
      .then(() => {
        if (!cancelled && !capturedInternalError) setLoading(false);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
      detachGuard();
      try { destroyFn?.(); } catch (err) { console.debug("[PptxFidelityPreview] destroy skipped:", err); }
    };
  }, [rawUrl, authToken, reloadKey]);

  return (
    <div className="pptx-fidelity-stage" data-testid="pptx-fidelity-preview" data-editor-kernel="pptx-preview">
      {loading && (
        <div className="ide-empty-state">
          <UiIcon name="refresh" size={16} />
          <p className="ide-empty-desc">{L("正在以原版幻灯片版式渲染 PPT…", "Rendering high-fidelity PowerPoint slides…")}</p>
        </div>
      )}
      {error && (
        <div className="ide-empty-state">
          <UiIcon name="alert" size={18} />
          <p className="ide-empty-desc">{L(`原版幻灯片渲染失败：${error}`, `Slide fidelity render failed: ${error}`)}</p>
          {onFallbackToStructured && (
            <button type="button" className="office-chip-btn" onClick={onFallbackToStructured}>
              {L("切回结构放映", "Switch to Structural Stage")}
            </button>
          )}
        </div>
      )}
      <div ref={hostRef} className="pptx-fidelity-host" />
    </div>
  );
}
