/**
 * High-Fidelity `.docx` Original Layout Renderer (`DocxFidelityPreview`) powered by `docx-preview`.
 *
 * Fetches the raw `.docx` binary via authenticated `rawUrl` and renders original Word pages,
 * typography, tables, embedded images, headers, and footers without lossy Markdown extraction.
 */
import { useEffect, useRef, useState } from "react";
import { UiIcon } from "../../components/icons.tsx";
import { pickLocale, useLocale } from "../../lib/i18n.ts";

export interface DocxFidelityPreviewProps {
  rawUrl: string;
  authToken?: string;
  reloadKey?: number;
  onFallbackToEditorial?: () => void;
}

export function DocxFidelityPreview(props: DocxFidelityPreviewProps) {
  const { rawUrl, authToken, reloadKey = 0, onFallbackToEditorial } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !rawUrl) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    host.innerHTML = "";

    const headers: Record<string, string> = {};
    if (authToken) headers.Authorization = `Bearer ${authToken}`;

    const run = async () => {
      const resp = await fetch(rawUrl, { headers });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = await resp.arrayBuffer();
      if (cancelled || !hostRef.current) return;
      const mod = await import("docx-preview");
      if (cancelled || !hostRef.current) return;
      await mod.renderAsync(buf, hostRef.current, undefined, {
        inWrapper: true,
        ignoreWidth: false,
        ignoreHeight: false,
        breakPages: true,
        renderHeaders: true,
        renderFooters: true,
        renderFootnotes: true,
        useBase64URL: true,
        className: "docx",
      });
    };

    void run()
      .then(() => {
        if (!cancelled) setLoading(false);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [rawUrl, authToken, reloadKey]);

  return (
    <div className="docx-fidelity-scroll" data-testid="docx-fidelity-preview" data-editor-kernel="docx-preview">
      {loading && (
        <div className="ide-empty-state">
          <UiIcon name="refresh" size={16} />
          <p className="ide-empty-desc">{L("正在以原版 Word 排版渲染文档…", "Rendering high-fidelity Word layout…")}</p>
        </div>
      )}
      {error && (
        <div className="ide-empty-state">
          <UiIcon name="alert" size={18} />
          <p className="ide-empty-desc">{L(`原版排版渲染失败：${error}`, `Fidelity render failed: ${error}`)}</p>
          {onFallbackToEditorial && (
            <button type="button" className="office-chip-btn" onClick={onFallbackToEditorial}>
              {L("切回结构化阅读", "Switch to Structural View")}
            </button>
          )}
        </div>
      )}
      <div ref={hostRef} className="docx-fidelity-host" />
    </div>
  );
}
