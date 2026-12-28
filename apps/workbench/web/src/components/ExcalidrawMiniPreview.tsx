/**
 * Wave 15 · 零依赖 Excalidraw 画板卡片实时矢量预览器。
 *
 * 当画板节点尚无导出 PNG（如直接从 Obsidian 拖入的 `.excalidraw.md` 或 `.excalidraw` 文件）时，
 * 直接通过既有 `parseExcalidrawFile` 编解码器解析全部矢量元素并渲染轻量 `<svg>` 缩略图，
 * 彻底告别「空白占位符」；并导出纯函数 `computeExcalidrawMiniSvg` 供单测覆盖。
 */
import { useEffect, useMemo, useState } from "react";
import { UiIcon } from "./icons.tsx";
import { computeExcalidrawMiniSvg } from "../lib/excalidraw-codec.ts";

const MAX_PREVIEW_CACHE = 64;
const previewCache = new Map<string, string>();

function baseUrlWithoutVersion(rawUrl: string): string {
  const hashIdx = rawUrl.indexOf("#");
  const withoutHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const qIdx = withoutHash.indexOf("?");
  if (qIdx < 0) return withoutHash;
  const base = withoutHash.slice(0, qIdx);
  const params = new URLSearchParams(withoutHash.slice(qIdx + 1));
  params.delete("v");
  const rest = params.toString();
  return rest ? `${base}?${rest}` : base;
}

function evictStaleForUrl(url: string): void {
  const targetBase = baseUrlWithoutVersion(url);
  for (const key of previewCache.keys()) {
    if (key !== url && baseUrlWithoutVersion(key) === targetBase) {
      previewCache.delete(key);
    }
  }
}

function writePreviewCache(url: string, content: string): void {
  evictStaleForUrl(url);
  if (previewCache.has(url)) previewCache.delete(url);
  previewCache.set(url, content);
  while (previewCache.size > MAX_PREVIEW_CACHE) {
    const oldestKey = previewCache.keys().next().value;
    if (oldestKey === undefined) break;
    previewCache.delete(oldestKey);
  }
}

export interface ExcalidrawMiniPreviewProps {
  url: string;
  title: string;
  fallbackSummary?: string;
  onOpenEditor?: () => void;
}

export function ExcalidrawMiniPreview({
  url,
  title,
  fallbackSummary,
  onOpenEditor,
}: ExcalidrawMiniPreviewProps) {
  const [rawText, setRawText] = useState<string | null>(() => previewCache.get(url) ?? null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    const cached = previewCache.get(url);
    if (cached !== undefined) {
      setRawText(cached);
      setFailed(false);
      return;
    }
    evictStaleForUrl(url);
    setFailed(false);
    void fetch(url)
      .then((res) => (res.ok ? res.text() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((txt) => {
        if (!alive) return;
        writePreviewCache(url, txt);
        setRawText(txt);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [url]);

  const svgData = useMemo(() => (rawText ? computeExcalidrawMiniSvg(rawText) : null), [rawText]);

  if (svgData) {
    return (
      <div
        data-testid="board-vector-preview"
        onDoubleClick={(e) => {
          e.stopPropagation();
          onOpenEditor?.();
        }}
        style={{
          position: "relative",
          width: "100%",
          height: "100%",
          background: svgData.background,
          display: "grid",
          placeItems: "center",
          cursor: "pointer",
          overflow: "hidden",
        }}
        title={`双击在 Excalidraw 中编辑「${title}」（${svgData.shapeCount} 图形 · ${svgData.textCount} 文字）`}
      >
        <svg
          viewBox={svgData.viewBox}
          preserveAspectRatio="xMidYMid meet"
          style={{ width: "100%", height: "100%", display: "block" }}
        >
          {svgData.elements.map((el, idx) => {
            const key = el.id || `el_${idx}`;
            const x = Number(el.x ?? 0);
            const y = Number(el.y ?? 0);
            const w = Math.abs(Number(el.width ?? 0));
            const h = Math.abs(Number(el.height ?? 0));
            const stroke = typeof el.strokeColor === "string" && el.strokeColor !== "transparent" ? el.strokeColor : "var(--text-1)";
            const fill =
              typeof el.backgroundColor === "string" && el.backgroundColor !== "transparent"
                ? el.backgroundColor
                : "none";
            const sw = Math.max(1.5, Number(el.strokeWidth ?? 2));
            const opacity = typeof el.opacity === "number" ? Math.max(0.15, Math.min(1, el.opacity / 100)) : 1;

            if (el.type === "rectangle" || el.type === "frame" || el.type === "image") {
              return (
                <rect
                  key={key}
                  x={x}
                  y={y}
                  width={Math.max(4, w)}
                  height={Math.max(4, h)}
                  rx={el.type === "rectangle" ? 8 : 4}
                  fill={el.type === "image" ? "var(--surface-2)" : fill}
                  stroke={stroke}
                  strokeWidth={sw}
                  strokeDasharray={el.type === "frame" ? "8 5" : undefined}
                  opacity={opacity}
                />
              );
            }
            if (el.type === "ellipse") {
              return (
                <ellipse
                  key={key}
                  cx={x + w / 2}
                  cy={y + h / 2}
                  rx={Math.max(2, w / 2)}
                  ry={Math.max(2, h / 2)}
                  fill={fill}
                  stroke={stroke}
                  strokeWidth={sw}
                  opacity={opacity}
                />
              );
            }
            if (el.type === "diamond") {
              const cx = x + w / 2;
              const cy = y + h / 2;
              return (
                <polygon
                  key={key}
                  points={`${cx},${y} ${x + w},${cy} ${cx},${y + h} ${x},${cy}`}
                  fill={fill}
                  stroke={stroke}
                  strokeWidth={sw}
                  opacity={opacity}
                />
              );
            }
            if (el.type === "line" || el.type === "arrow" || el.type === "freedraw") {
              const rawPts = (el as unknown as { points?: unknown }).points;
              const pts: Array<[number, number]> = Array.isArray(rawPts)
                ? (rawPts as Array<[number, number]>)
                : [[0, 0], [w, h]];
              const d = pts
                .map((p, i) => `${i === 0 ? "M" : "L"} ${x + Number(p[0] ?? 0)} ${y + Number(p[1] ?? 0)}`)
                .join(" ");
              return (
                <path
                  key={key}
                  d={d}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={sw}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  opacity={opacity}
                />
              );
            }
            if (el.type === "text" && typeof el.text === "string" && el.text.trim()) {
              const fontSize = Math.max(12, Math.min(36, Number(el.fontSize ?? 18)));
              const firstLine = el.text.split(/\r?\n/)[0] ?? "";
              return (
                <text
                  key={key}
                  x={x}
                  y={y + fontSize}
                  fill={stroke}
                  fontSize={fontSize}
                  fontFamily="system-ui, sans-serif"
                  opacity={opacity}
                >
                  {firstLine.slice(0, 48)}
                </text>
              );
            }
            return null;
          })}
        </svg>
        <span
          style={{
            position: "absolute",
            right: 6,
            bottom: 6,
            fontSize: 9,
            fontWeight: 600,
            padding: "1px 6px",
            borderRadius: 999,
            background: "color-mix(in srgb, var(--surface-1) 90%, transparent)",
            border: "1px solid var(--border)",
            color: "var(--text-2)",
            pointerEvents: "none",
          }}
        >
          {svgData.shapeCount} 图形{svgData.textCount > 0 ? ` · ${svgData.textCount} 文字` : ""}
        </span>
      </div>
    );
  }

  if (fallbackSummary && fallbackSummary.trim() && fallbackSummary.trim() !== "Excalidraw 画板") {
    return (
      <div
        data-testid="board-text-preview"
        onDoubleClick={(e) => {
          e.stopPropagation();
          onOpenEditor?.();
        }}
        style={{
          width: "100%",
          height: "100%",
          padding: "10px 12px",
          background: "var(--surface-1)",
          color: "var(--text-2)",
          fontSize: 11,
          lineHeight: 1.5,
          overflow: "hidden",
          cursor: "pointer",
          display: "flex",
          flexDirection: "column",
          gap: 4,
        }}
      >
        <span style={{ fontSize: 9.5, fontWeight: 700, color: "var(--accent-ink)", display: "inline-flex", alignItems: "center", gap: 4 }}><UiIcon name="pen-tool" size={10} /> 画板语义摘要</span>
        <div style={{ whiteSpace: "pre-wrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {fallbackSummary.slice(0, 220)}
        </div>
      </div>
    );
  }

  return (
    <div
      style={{ textAlign: "center", color: "var(--text-3)", fontSize: 10.5, display: "grid", gap: 4, cursor: "pointer" }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onOpenEditor?.();
      }}
    >
      <span style={{ display: "inline-flex", color: "var(--accent-ink)" }}><UiIcon name="pen-tool" size={22} /></span>
      <span>{failed ? `画板源文件未就绪 · 双击编辑` : "双击打开 Excalidraw 画板"}</span>
    </div>
  );
}
