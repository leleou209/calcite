/**
 * Lazy-loaded Mermaid Vector Diagram Renderer for Markdown Preview (Track M1).
 *
 * Dynamically imports `mermaid` ONLY when a Markdown document actually contains a
 * fenced `mermaid` block, keeping cold-boot entry bundle strictly `< 1,100 KiB`.
 * Renders sanitized SVGs via DOMParser + `replaceChildren(importNode)` without raw HTML injection.
 */
import { useEffect, useId, useRef, useState } from "react";
import { UiIcon } from "./icons.tsx";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { normalizeBoxDrawingText, sanitizeSvgMarkupString } from "../lib/markdown-code-helpers.ts";

export interface MermaidDiagramBlockProps {
  code: string;
}

type MermaidModule = typeof import("mermaid")["default"];
type MermaidRenderState = "loading" | "ready" | "error";

let cachedMermaidPromise: Promise<MermaidModule> | null = null;
function loadMermaid(): Promise<MermaidModule> {
  if (!cachedMermaidPromise) {
    cachedMermaidPromise = import("mermaid").then((m) => m.default);
  }
  return cachedMermaidPromise;
}

function readIsDarkTheme(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-color-scheme") === "dark";
}

function mountSanitizedSvg(container: HTMLDivElement, cleanSvg: string): boolean {
  if (typeof DOMParser === "undefined" || typeof document === "undefined") return false;
  const doc = new DOMParser().parseFromString(cleanSvg, "image/svg+xml");
  if (doc.querySelector("parsererror")) return false;
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== "svg") return false;
  for (const bad of Array.from(root.querySelectorAll("script"))) bad.remove();
  for (const el of Array.from(root.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      if (/^on/i.test(attr.name) || (/href$/i.test(attr.name) && /^\s*javascript:/i.test(attr.value))) {
        el.removeAttribute(attr.name);
      }
    }
  }
  container.replaceChildren(document.importNode(root, true));
  return true;
}

const ZOOM_STEPS = [50, 75, 100, 125, 150, 175, 200];

export function MermaidDiagramBlock({ code }: MermaidDiagramBlockProps) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const rawId = useId().replace(/[^a-zA-Z0-9]/g, "");
  const normalizedCode = normalizeBoxDrawingText(code);

  const [isDark, setIsDark] = useState<boolean>(readIsDarkTheme);
  const [renderState, setRenderState] = useState<MermaidRenderState>("loading");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [zoom, setZoom] = useState(100);
  const [copied, setCopied] = useState(false);
  const [svgRev, setSvgRev] = useState(0);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const lastValidSvgRef = useRef<string | null>(null);
  const seqRef = useRef(0);
  const hasRenderedOnceRef = useRef(false);

  // React cleanly to live Dark <-> Light theme toggles
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const sync = () => setIsDark(readIsDarkTheme());
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-color-scheme"] });
    return () => obs.disconnect();
  }, []);

  // Debounced async Mermaid render (immediate on first mount, 180ms while editing)
  useEffect(() => {
    let cancelled = false;
    const trimmed = normalizedCode.trim();
    if (!trimmed) {
      lastValidSvgRef.current = null;
      setRenderState("error");
      setErrorMsg(L("空的 Mermaid 图表定义", "Empty Mermaid diagram definition"));
      return;
    }

    const delayMs = hasRenderedOnceRef.current ? 180 : 0;
    const timer = setTimeout(() => {
      void (async () => {
        const renderId = `calcite_mmd_${rawId}_${++seqRef.current}`;
        try {
          const mermaid = await loadMermaid();
          if (cancelled) return;
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            suppressErrorRendering: true,
            theme: isDark ? "dark" : "default",
            flowchart: { useMaxWidth: true },
            sequence: { useMaxWidth: true },
          });
          const res = await mermaid.render(renderId, trimmed);
          if (cancelled) return;
          const cleanSvg = sanitizeSvgMarkupString(res.svg);
          lastValidSvgRef.current = cleanSvg;
          hasRenderedOnceRef.current = true;
          setErrorMsg(null);
          setRenderState("ready");
          setSvgRev((r) => r + 1);
        } catch (err) {
          if (cancelled) return;
          if (typeof document !== "undefined") document.getElementById(`d${renderId}`)?.remove();
          const msg = err instanceof Error ? err.message : String(err);
          setErrorMsg(msg);
          setRenderState(lastValidSvgRef.current ? "ready" : "error");
        }
      })();
    }, delayMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [normalizedCode, isDark, rawId]);

  // Mount or re-mount cached SVG cleanly whenever stage becomes visible or SVG updates
  useEffect(() => {
    if (showSource || !stageRef.current || !lastValidSvgRef.current) return;
    mountSanitizedSvg(stageRef.current, lastValidSvgRef.current);
  }, [showSource, svgRev]);

  const stepZoom = (delta: -1 | 1) => {
    setZoom((prev) => {
      const idx = ZOOM_STEPS.findIndex((z) => z >= prev);
      const base = idx < 0 ? ZOOM_STEPS.length - 1 : idx;
      return ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, base + delta))]!;
    });
  };

  const handleCopy = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(normalizedCode).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }).catch((err) => {
        console.debug("[MermaidDiagramBlock] clipboard copy skipped:", err);
      });
    }
  };

  const effectiveState = showSource ? "source" : renderState;

  return (
    <div
      className="calcite-md-mermaid-card"
      data-testid="md-mermaid-block"
      data-mermaid-state={effectiveState}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="calcite-md-mermaid-head">
        <div className="calcite-md-mermaid-group">
          <span className="calcite-md-mermaid-badge">MERMAID</span>
          {errorMsg && lastValidSvgRef.current && !showSource && (
            <span className="calcite-md-mermaid-warn" data-testid="md-mermaid-warn" title={errorMsg}>
              <UiIcon name="alert" size={11} />
              <span>{L("语法编辑中（保留上次图表）", "Editing syntax (showing last valid diagram)")}</span>
            </span>
          )}
        </div>

        <div className="calcite-md-mermaid-group">
          {!showSource && renderState === "ready" && (
            <>
              <button type="button" className="calcite-md-mermaid-btn" aria-label={L("缩小图表", "Zoom out")} onClick={() => stepZoom(-1)}>
                <UiIcon name="zoom-out" size={11} />
              </button>
              <button type="button" className="calcite-md-mermaid-btn" onClick={() => setZoom(100)}>
                <span>{zoom}%</span>
              </button>
              <button type="button" className="calcite-md-mermaid-btn" aria-label={L("放大图表", "Zoom in")} onClick={() => stepZoom(1)}>
                <UiIcon name="zoom-in" size={11} />
              </button>
            </>
          )}
          <button
            type="button"
            className={`calcite-md-mermaid-btn${showSource ? " is-active" : ""}`}
            data-testid="md-mermaid-toggle-source"
            onClick={() => setShowSource((v) => !v)}
          >
            <UiIcon name={showSource ? "eye" : "code"} size={11} />
            <span>{showSource ? L("图表", "Diagram") : L("源码", "Source")}</span>
          </button>
          <button type="button" className="calcite-md-mermaid-btn" data-testid="md-mermaid-copy" onClick={handleCopy}>
            <UiIcon name={copied ? "check" : "copy"} size={11} />
            <span>{copied ? L("已复制", "Copied") : L("复制源码", "Copy")}</span>
          </button>
        </div>
      </div>

      {showSource ? (
        <pre className="calcite-md-mermaid-source">
          <code>{normalizedCode}</code>
        </pre>
      ) : renderState === "error" && !lastValidSvgRef.current ? (
        <div className="calcite-md-mermaid-error">
          <div className="calcite-md-mermaid-error-banner">
            <UiIcon name="alert-circle" size={13} />
            <span>{L("Mermaid 语法解析失败：", "Mermaid syntax error: ")}{errorMsg}</span>
          </div>
          <pre className="calcite-md-mermaid-source">
            <code>{normalizedCode}</code>
          </pre>
        </div>
      ) : (
        <div className="calcite-md-mermaid-stage">
          {renderState === "loading" && !lastValidSvgRef.current && (
            <div className="calcite-md-mermaid-loading">
              <UiIcon name="refresh" size={14} />
              <span>{L("正在渲染 Mermaid 图表...", "Rendering Mermaid diagram...")}</span>
            </div>
          )}
          <div
            ref={stageRef}
            className="calcite-md-mermaid-svg-host"
            style={zoom !== 100 ? { transform: `scale(${zoom / 100})`, transformOrigin: "top center" } : undefined}
          />
        </div>
      )}
    </div>
  );
}
