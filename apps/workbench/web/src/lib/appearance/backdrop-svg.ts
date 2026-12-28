/**
 * 画布背格几何纯函数：计算 SVG pattern 尺寸、偏移与缩放 LOD 淡出因子。
 * 供 `CanvasBackdrop.tsx`（主画布/预制件画布）与设置页微缩背格卡片共用，零 DOM 依赖、可直接单测。
 */
import type { ResolvedBackdrop } from "./schema.ts";

export interface BackdropViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface BackdropRenderMetrics {
  /** 单格缩放后像素步长 */
  scaledGap: number;
  /** 主格缩放后像素步长（majorEvery × scaledGap） */
  majorGap: number;
  /** tile X 偏移（[0, scaledGap)） */
  offsetX: number;
  /** tile Y 偏移（[0, scaledGap)） */
  offsetY: number;
  /** 主格 tile X 偏移 */
  majorOffsetX: number;
  /** 主格 tile Y 偏移 */
  majorOffsetY: number;
  /** 缩放 LOD 次级纹路淡出系数（0 ~ 1） */
  lodFactor: number;
  /** 自适应线宽 */
  strokeWidth: number;
}

function posMod(n: number, m: number): number {
  if (!Number.isFinite(m) || m <= 0) return 0;
  return ((n % m) + m) % m;
}

export function computeBackdropMetrics(
  backdrop: Pick<ResolvedBackdrop, "gap" | "weight" | "opacity" | "majorEvery" | "adaptiveZoomFade">,
  viewport: BackdropViewport,
  options?: { isThumbnail?: boolean },
): BackdropRenderMetrics {
  const isThumb = Boolean(options?.isThumbnail);
  const z = Math.max(0.18, Math.min(2.5, Number.isFinite(viewport.zoom) ? viewport.zoom : 1));
  const scaledGap = Math.max(6, backdrop.gap * z);
  const majorEvery = Math.max(3, Math.round(backdrop.majorEvery || 5));
  const majorGap = scaledGap * majorEvery;

  const lodFactor =
    backdrop.adaptiveZoomFade && !isThumb
      ? Math.max(0, Math.min(1, (z - 0.30) / 0.25))
      : 1;

  const strokeWidth = Math.max(
    0.55,
    backdrop.weight * (isThumb ? 0.8 : Math.min(1.2, Math.max(0.75, z))),
  );

  return {
    scaledGap,
    majorGap,
    offsetX: posMod(viewport.x, scaledGap),
    offsetY: posMod(viewport.y, scaledGap),
    majorOffsetX: posMod(viewport.x, majorGap),
    majorOffsetY: posMod(viewport.y, majorGap),
    lodFactor,
    strokeWidth,
  };
}

export function isNotebookPattern(pattern: ResolvedBackdrop["pattern"]): boolean {
  return (
    pattern === "notebook-ruled" ||
    pattern === "notebook-grid" ||
    pattern === "notebook-composition" ||
    pattern === "notebook-cornell"
  );
}

/**
 * 构建背格 SVG 渲染元数据（用于统一画布背格与无 React 环境的单测校验）。
 */
export function buildBackdropSvgData(
  backdrop: ResolvedBackdrop,
  viewport: BackdropViewport,
  prefix: string,
  options?: { isThumbnail?: boolean },
): {
  pattern: ResolvedBackdrop["pattern"];
  metrics: BackdropRenderMetrics;
  hasMajorLayer: boolean;
  patternId: string;
  majorPatternId: string;
} {
  const metrics = computeBackdropMetrics(backdrop, viewport, options);
  const hasMajorLayer =
    (backdrop.pattern === "notebook-grid" || backdrop.pattern === "blueprint") &&
    backdrop.showMajorLines;

  return {
    pattern: backdrop.pattern,
    metrics,
    hasMajorLayer,
    patternId: `${prefix}-minor-${backdrop.pattern}`,
    majorPatternId: `${prefix}-major-${backdrop.pattern}`,
  };
}
