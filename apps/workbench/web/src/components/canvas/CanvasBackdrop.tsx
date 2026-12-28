/**
 * 统一画布背格渲染器（CanvasBackdrop + BackdropPatternSvg）。
 *
 * 约定：
 * - `pattern === "dots"` 时直接走 React Flow 原生 `<Background variant={BackgroundVariant.Dots} />`，
 *   完整保留方解石当前原生点阵观感与性能；
 * - 作业本系列（横线 / 数学方格 / 作文稿纸 / 手账点线）与工程/几何系列（十字 / 蓝图 / 等轴测 / 蜂窝）
 *   采用单层 SVG `<pattern>` 跟随 `useViewport()` 实时平移缩放，纯净无额外红蓝修订边线。
 */
import React, { useId, useMemo } from "react";
import { Background, BackgroundVariant, useViewport } from "@xyflow/react";
import {
  buildBackdropSvgData,
  hexToRgba,
  type BackdropViewport,
  type ResolvedBackdrop,
} from "../../lib/appearance/index.ts";

export interface BackdropPatternSvgProps {
  backdrop: ResolvedBackdrop;
  viewport: BackdropViewport;
  isThumbnail?: boolean;
  className?: string;
}

/**
 * 纯 SVG 背格渲染层（不依赖 ReactFlow 上下文，可供主画布、子画布与设置页预览卡片共用）。
 */
export const BackdropPatternSvg: React.FC<BackdropPatternSvgProps> = React.memo(
  ({ backdrop, viewport, isThumbnail = false, className }) => {
    const rawId = useId();
    const prefix = useMemo(() => `cb-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`, [rawId]);

    if (backdrop.pattern === "blank") return null;

    const data = buildBackdropSvgData(backdrop, viewport, prefix, { isThumbnail });
    const { metrics, patternId, majorPatternId, hasMajorLayer } = data;
    const {
      scaledGap: g,
      majorGap: mg,
      offsetX: ox,
      offsetY: oy,
      majorOffsetX: mox,
      majorOffsetY: moy,
      lodFactor,
      strokeWidth: sw,
    } = metrics;

    const baseOp = backdrop.opacity;
    const color = backdrop.color;

    let patternNode: React.ReactNode = null;
    let majorPatternNode: React.ReactNode = null;

    if (backdrop.pattern === "dots") {
      const r = Math.max(0.65, backdrop.weight * (isThumbnail ? 0.52 : 0.62));
      patternNode = (
        <pattern id={patternId} width={g} height={g} patternUnits="userSpaceOnUse" x={ox} y={oy}>
          <circle cx={g / 2} cy={g / 2} r={r} fill={color} fillOpacity={baseOp} />
        </pattern>
      );
    } else if (backdrop.pattern === "cross") {
      const arm = Math.max(2, Math.min(5, g * 0.15));
      const c = g / 2;
      patternNode = (
        <pattern id={patternId} width={g} height={g} patternUnits="userSpaceOnUse" x={ox} y={oy}>
          <path
            d={`M ${c - arm} ${c} L ${c + arm} ${c} M ${c} ${c - arm} L ${c} ${c + arm}`}
            stroke={color}
            strokeWidth={sw}
            strokeOpacity={baseOp * (0.35 + 0.65 * lodFactor)}
            strokeLinecap="round"
          />
        </pattern>
      );
    } else if (backdrop.pattern === "notebook-ruled") {
      patternNode = (
        <pattern id={patternId} width={g} height={g} patternUnits="userSpaceOnUse" x={ox} y={oy}>
          <line
            x1={0}
            y1={g - 0.5}
            x2={g}
            y2={g - 0.5}
            stroke={color}
            strokeWidth={sw}
            strokeOpacity={baseOp * (0.4 + 0.6 * lodFactor)}
          />
        </pattern>
      );
    } else if (backdrop.pattern === "notebook-grid" || backdrop.pattern === "blueprint") {
      const minorOp = baseOp * (backdrop.pattern === "blueprint" ? 0.52 : 0.6) * (0.12 + 0.88 * lodFactor);
      const majorOp = Math.min(0.85, baseOp * (backdrop.pattern === "blueprint" ? 1.25 : 1.18));
      patternNode = (
        <pattern id={patternId} width={g} height={g} patternUnits="userSpaceOnUse" x={ox} y={oy}>
          <path
            d={`M ${g} 0 L 0 0 0 ${g}`}
            fill="none"
            stroke={color}
            strokeWidth={sw * 0.78}
            strokeOpacity={minorOp}
          />
        </pattern>
      );
      if (hasMajorLayer) {
        majorPatternNode = (
          <pattern id={majorPatternId} width={mg} height={mg} patternUnits="userSpaceOnUse" x={mox} y={moy}>
            <path
              d={`M ${mg} 0 L 0 0 0 ${mg}`}
              fill="none"
              stroke={color}
              strokeWidth={sw * 1.35}
              strokeOpacity={majorOp}
            />
            {backdrop.pattern === "blueprint" ? (
              <path
                d="M 0 0 L 5 0 M 0 0 L 0 5"
                stroke={color}
                strokeWidth={sw * 1.55}
                strokeOpacity={majorOp}
              />
            ) : null}
          </pattern>
        );
      }
    } else if (backdrop.pattern === "notebook-composition") {
      const cellW = g;
      const rowH = g * 1.32;
      const bandGap = g * 0.32;
      const cox = ((viewport.x % cellW) + cellW) % cellW;
      const coy = ((viewport.y % rowH) + rowH) % rowH;
      const op = baseOp * (0.25 + 0.75 * lodFactor);
      patternNode = (
        <pattern id={patternId} width={cellW} height={rowH} patternUnits="userSpaceOnUse" x={cox} y={coy}>
          <rect
            x={0.5}
            y={bandGap * 0.5}
            width={Math.max(1, cellW - 0.5)}
            height={g}
            fill="none"
            stroke={color}
            strokeWidth={sw * 0.9}
            strokeOpacity={op}
          />
          <line
            x1={0}
            y1={rowH - 0.5}
            x2={cellW}
            y2={rowH - 0.5}
            stroke={color}
            strokeWidth={sw * 0.65}
            strokeOpacity={op * 0.5}
          />
        </pattern>
      );
    } else if (backdrop.pattern === "notebook-cornell") {
      // 手账点线本：柔点阵 + 极轻水平虚引导线（无红蓝竖边线）
      const r = Math.max(0.65, backdrop.weight * (isThumbnail ? 0.46 : 0.52));
      const dashLen = Math.max(2, g * 0.18);
      patternNode = (
        <pattern id={patternId} width={g} height={g} patternUnits="userSpaceOnUse" x={ox} y={oy}>
          <line
            x1={0}
            y1={g - 0.5}
            x2={g}
            y2={g - 0.5}
            stroke={color}
            strokeWidth={sw * 0.65}
            strokeDasharray={`${dashLen} ${dashLen}`}
            strokeOpacity={baseOp * 0.48 * (0.25 + 0.75 * lodFactor)}
          />
          <circle cx={g / 2} cy={g - 0.5} r={r} fill={color} fillOpacity={baseOp * 0.82} />
        </pattern>
      );
    } else if (backdrop.pattern === "isometric") {
      const w = g * 1.73205;
      const h = g;
      const iox = ((viewport.x % w) + w) % w;
      const ioy = ((viewport.y % h) + h) % h;
      const op = baseOp * 0.78 * (0.2 + 0.8 * lodFactor);
      patternNode = (
        <pattern id={patternId} width={w} height={h} patternUnits="userSpaceOnUse" x={iox} y={ioy}>
          <path
            d={`M 0 ${h / 2} L ${w / 2} 0 L ${w} ${h / 2} L ${w / 2} ${h} Z M ${w / 2} 0 L ${w / 2} ${h}`}
            fill="none"
            stroke={color}
            strokeWidth={sw * 0.82}
            strokeOpacity={op}
          />
        </pattern>
      );
    } else if (backdrop.pattern === "hex") {
      const s = g * 0.64;
      const w = s * 3;
      const h = s * 1.73205;
      const hox = ((viewport.x % w) + w) % w;
      const hoy = ((viewport.y % h) + h) % h;
      const op = baseOp * 0.82 * (0.2 + 0.8 * lodFactor);
      const d = `M ${s * 0.5} 0 L ${s * 1.5} 0 L ${s * 2} ${h / 2} L ${s * 1.5} ${h} L ${s * 0.5} ${h} L 0 ${h / 2} Z M ${s * 2} ${h / 2} L ${w} ${h / 2}`;
      patternNode = (
        <pattern id={patternId} width={w} height={h} patternUnits="userSpaceOnUse" x={hox} y={hoy}>
          <path d={d} fill="none" stroke={color} strokeWidth={sw * 0.85} strokeOpacity={op} />
        </pattern>
      );
    }

    return (
      <svg
        className={className ?? "calcite-canvas-backdrop-svg"}
        aria-hidden="true"
        xmlns="http://www.w3.org/2000/svg"
      >
        <defs>
          {patternNode}
          {majorPatternNode}
        </defs>
        <rect width="100%" height="100%" fill={`url(#${patternId})`} />
        {hasMajorLayer ? <rect width="100%" height="100%" fill={`url(#${majorPatternId})`} /> : null}
      </svg>
    );
  },
);

export interface CanvasBackdropProps {
  backdrop: ResolvedBackdrop;
  /** 仅用于暗角叠加层（0 表示关闭） */
  vignetteOpacity?: number;
  dark?: boolean;
  /** 子画布若不同步，强制退回原生点阵 */
  forceNativeDots?: boolean;
}

/**
 * 挂载在 `<ReactFlow>` 内部的统一背格层。
 */
export const CanvasBackdrop: React.FC<CanvasBackdropProps> = React.memo(
  ({ backdrop, vignetteOpacity = 0, dark = false, forceNativeDots = false }) => {
    const viewport = useViewport();
    const effectivePattern = forceNativeDots ? "dots" : backdrop.pattern;

    const vignetteLayer =
      vignetteOpacity > 0.005 ? (
        <div
          className="calcite-canvas-vignette"
          aria-hidden="true"
          style={{
            background: `radial-gradient(ellipse at center, transparent 54%, ${
              dark
                ? `rgba(0, 0, 0, ${Math.min(0.6, vignetteOpacity * 1.45)})`
                : `rgba(15, 23, 42, ${Math.min(0.28, vignetteOpacity * 0.6)})`
            } 100%)`,
          }}
        />
      ) : null;

    // 明确约定：点阵沿用当前方解石原生 React Flow Dots 渲染
    if (effectivePattern === "dots") {
      const dotColor =
        backdrop.opacity >= 0.99
          ? backdrop.color
          : hexToRgba(backdrop.color, backdrop.opacity);
      return (
        <>
          <Background
            variant={BackgroundVariant.Dots}
            gap={backdrop.gap}
            size={backdrop.weight}
            color={dotColor}
          />
          {vignetteLayer}
        </>
      );
    }

    if (effectivePattern === "blank") {
      return vignetteLayer;
    }

    return (
      <>
        <BackdropPatternSvg backdrop={backdrop} viewport={viewport} />
        {vignetteLayer}
      </>
    );
  },
);
