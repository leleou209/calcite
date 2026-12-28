/**
 * 方解石矢量品牌图形：自适应当前背景与主题色调的倾斜方解石菱面体晶体。
 *
 * 几何轮廓忠实保留桌面端权威图标 `calcite-icon.png` 的倾斜透明冰洲石菱面体造型
 * （六面光学折射切面 + 双折射内核 + 晶棱高光 + 可选圆角底板），
 * 所有渐变色阶由 `brand-logo.css` 中的 `--calcite-logo-*` CSS 变量实时驱动，
 * 随画布背景、主题色调与明暗模式无感联动。
 */
import { useId, type CSSProperties } from "react";
import type { IconProps } from "./base.tsx";
import "../../styles/brand-logo.css";

export interface CalciteLogoPalette {
  /** 预览画布/背景色 */
  bg?: string;
  /** 预览面板表面色 */
  surface?: string;
  /** 预览主题强调色 */
  accent?: string;
  /** 是否以夜间模式计算预览对比度 */
  dark?: boolean;
}

export interface BrandMarkProps extends IconProps {
  /** 是否渲染圆角方砖底板（默认 true；传入 false 时仅渲染悬浮晶体）。 */
  tile?: boolean;
  /** 自定义无障碍标签（独立图标模式下生效，默认 "Calcite"）。 */
  label?: string;
  /** 纯装饰模式（与文字标识并排时设为 true，输出 aria-hidden="true"）。 */
  decorative?: boolean;
  /** 可选局部调色盘预览（通过作用域 CSS 变量预览特定风格下的自适应晶体）。 */
  palette?: CalciteLogoPalette;
}

interface BrandLogoCssVars extends CSSProperties {
  "--calcite-logo-in-bg"?: string;
  "--calcite-logo-in-surface"?: string;
  "--calcite-logo-in-accent"?: string;
}

export function CalciteMark({
  size = 24,
  tile = true,
  label,
  decorative = false,
  palette,
  className,
  style,
  ...rest
}: BrandMarkProps) {
  const rawId = useId();
  const uid = `calcite-mark-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const idTile = `${uid}-tile`;
  const idRim = `${uid}-rim`;
  const idApex = `${uid}-apex`;
  const idBody = `${uid}-body`;
  const idMid = `${uid}-mid`;
  const idCore = `${uid}-core`;
  const idRidge = `${uid}-ridge`;

  const hasCustomPalette = Boolean(
    palette &&
      (palette.bg !== undefined ||
        palette.surface !== undefined ||
        palette.accent !== undefined ||
        palette.dark !== undefined),
  );

  const mergedStyle: BrandLogoCssVars = {
    width: size,
    height: size,
    ...style,
  };

  if (palette?.bg) mergedStyle["--calcite-logo-in-bg"] = palette.bg;
  if (palette?.surface) mergedStyle["--calcite-logo-in-surface"] = palette.surface;
  if (palette?.accent) mergedStyle["--calcite-logo-in-accent"] = palette.accent;

  const isHidden =
    decorative ||
    rest["aria-hidden"] === true ||
    rest["aria-hidden"] === "true";

  const {
    "aria-hidden": _ignoredAriaHidden,
    "aria-label": incomingAriaLabel,
    role: incomingRole,
    ...svgRest
  } = rest;

  const resolvedLabel = label ?? incomingAriaLabel ?? "Calcite";
  const resolvedClassName = className ? `calcite-mark-svg ${className}` : "calcite-mark-svg";
  const paletteScheme =
    palette?.dark === true ? "dark" : palette?.dark === false ? "light" : undefined;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      width={size}
      height={size}
      fill="none"
      focusable="false"
      className={resolvedClassName}
      style={mergedStyle}
      data-calcite-mark="vector"
      data-tile={tile ? "on" : "off"}
      data-logo-custom={hasCustomPalette ? "true" : undefined}
      data-logo-scheme={paletteScheme}
      role={isHidden ? undefined : (incomingRole ?? "img")}
      aria-label={isHidden ? undefined : resolvedLabel}
      aria-hidden={isHidden ? "true" : undefined}
      {...svgRest}
    >
      <defs>
        {tile && (
          <>
            <linearGradient id={idTile} x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="var(--calcite-logo-tile-1)" />
              <stop offset="100%" stopColor="var(--calcite-logo-tile-2)" />
            </linearGradient>
            <linearGradient id={idRim} x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="var(--calcite-logo-rim)" stopOpacity="0.95" />
              <stop offset="50%" stopColor="var(--calcite-logo-stop-3)" stopOpacity="0.45" />
              <stop offset="100%" stopColor="var(--calcite-logo-rim)" stopOpacity="0.88" />
            </linearGradient>
          </>
        )}
        <linearGradient id={idApex} x1="16" y1="10" x2="46" y2="54" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--calcite-logo-stop-1)" />
          <stop offset="100%" stopColor="var(--calcite-logo-stop-2)" />
        </linearGradient>
        <linearGradient id={idBody} x1="18" y1="12" x2="48" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--calcite-logo-stop-1)" stopOpacity="0.92" />
          <stop offset="52%" stopColor="var(--calcite-logo-stop-2)" />
          <stop offset="100%" stopColor="var(--calcite-logo-stop-3)" />
        </linearGradient>
        <linearGradient id={idMid} x1="20" y1="22" x2="48" y2="54" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--calcite-logo-stop-2)" />
          <stop offset="100%" stopColor="var(--calcite-logo-stop-3)" />
        </linearGradient>
        <linearGradient id={idCore} x1="24" y1="18" x2="40" y2="46" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--calcite-logo-core-1)" />
          <stop offset="100%" stopColor="var(--calcite-logo-core-2)" />
        </linearGradient>
        <linearGradient id={idRidge} x1="16" y1="8" x2="48" y2="56" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--calcite-logo-ridge)" stopOpacity="0.96" />
          <stop offset="52%" stopColor="var(--calcite-logo-stop-2)" stopOpacity="0.68" />
          <stop offset="100%" stopColor="var(--calcite-logo-ridge)" stopOpacity="0.88" />
        </linearGradient>
      </defs>

      {tile && (
        <>
          <rect
            data-part="tile"
            x="2"
            y="2"
            width="60"
            height="60"
            rx="15"
            fill={`url(#${idTile})`}
            stroke={`url(#${idRim})`}
            strokeWidth="1.5"
          />
          <rect
            data-part="tile-bevel"
            x="4.5"
            y="4.5"
            width="55"
            height="55"
            rx="12.5"
            fill="none"
            stroke="var(--calcite-logo-ridge)"
            strokeOpacity="0.14"
            strokeWidth="0.85"
          />
        </>
      )}

      <g
        data-part="crystal"
        transform={tile ? undefined : "translate(32 32) scale(1.18) translate(-32 -32)"}
      >
        {/* 6 Optical Crystal Facets (Tilted Rhombohedron) */}
        <path
          data-facet="left-upper"
          d="M32 8 L17 22 L24 27 L34 17 Z"
          fill={`url(#${idApex})`}
        />
        <path
          data-facet="right-upper"
          d="M32 8 L49 24 L42 29 L34 17 Z"
          fill={`url(#${idBody})`}
          fillOpacity="0.88"
        />
        <path
          data-facet="left-lower"
          d="M17 22 L15 40 L23 36 L24 27 Z"
          fill={`url(#${idBody})`}
          fillOpacity="0.78"
        />
        <path
          data-facet="right-lower"
          d="M49 24 L47 42 L39 38 L42 29 Z"
          fill={`url(#${idMid})`}
        />
        <path
          data-facet="bottom-left"
          d="M15 40 L32 56 L30 46 L23 36 Z"
          fill={`url(#${idMid})`}
          fillOpacity="0.85"
        />
        <path
          data-facet="bottom-right"
          d="M47 42 L32 56 L30 46 L39 38 Z"
          fill={`url(#${idApex})`}
          fillOpacity="0.76"
        />

        {/* Inner Double-Refraction Core */}
        <path
          data-part="core"
          d="M34 17 L42 29 L39 38 L30 46 L23 36 L24 27 Z"
          fill={`url(#${idCore})`}
        />
        <path
          data-part="refraction"
          d="M34 17 L39 38 L30 46 L24 27 Z"
          fill={`url(#${idBody})`}
          fillOpacity="0.2"
        />

        {/* Outer Silhouette & Internal Cleavage Ridges */}
        <path
          data-part="contour"
          d="M32 8 L17 22 L15 40 L32 56 L47 42 L49 24 Z"
          fill="none"
          stroke={`url(#${idRidge})`}
          strokeWidth="1.15"
          strokeLinejoin="round"
        />
        <path
          data-part="ridges"
          d="M32 8 L34 17 M34 17 L24 27 L23 36 L30 46 L32 56 M34 17 L42 29 L39 38 L30 46 M17 22 L24 27 M49 24 L42 29 M15 40 L23 36 M47 42 L39 38"
          fill="none"
          stroke="var(--calcite-logo-ridge)"
          strokeOpacity="0.82"
          strokeWidth="1.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          data-part="glint"
          d="M32 8 L34 17 L24 27"
          fill="none"
          stroke="var(--calcite-logo-ridge)"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    </svg>
  );
}

export function CalciteWordmark({ size = 16 }: { size?: number }) {
  return (
    <span className="calcite-wordmark">
      <b className="calcite-wordmark-zh" style={{ fontSize: size }}>
        方解石
      </b>
      <span
        className="calcite-wordmark-en"
        style={{ fontSize: Math.max(7, size * 0.52) }}
      >
        CALCITE
      </span>
    </span>
  );
}

export interface CalciteLogoProps {
  size?: number;
  wordmark?: boolean;
  tile?: boolean;
  palette?: CalciteLogoPalette;
  className?: string;
  style?: CSSProperties;
}

export function CalciteLogo({
  size = 24,
  wordmark = true,
  tile = true,
  palette,
  className,
  style,
}: CalciteLogoProps) {
  const lockupClass = className ? `calcite-logo-lockup ${className}` : "calcite-logo-lockup";
  return (
    <span className={lockupClass} style={style}>
      <CalciteMark size={size} tile={tile} palette={palette} decorative={wordmark} />
      {wordmark && <CalciteWordmark size={Math.max(13, size * 0.62)} />}
    </span>
  );
}
