/**
 * 8 套成型 Agent UI 风格纯矢量品牌/风格徽章（零硬编码黑白十六进制色值、零 emoji、多实例 ID 隔离）。
 * `calcite` 直接复用自适应矢量 `<CalciteMark tile={false} />`。
 */
import React, { useId } from "react";
import type { CuratedStyleId } from "../../lib/appearance/index.ts";
import { CalciteMark } from "../icons.tsx";

export interface CuratedStyleLogoProps {
  styleId: CuratedStyleId;
  size?: number;
  accentColor: string;
  inkColor: string;
  canvasBg: string;
  surfaceBg: string;
  dark: boolean;
}

export const CURATED_STYLE_LOGO_IDS: readonly CuratedStyleId[] = Object.freeze([
  "calcite",
  "claude",
  "chatgpt",
  "antigravity",
  "deepseek",
  "linear",
  "notion",
  "geek-workshop",
]);

export const CuratedStyleLogo: React.FC<CuratedStyleLogoProps> = ({
  styleId,
  size = 32,
  accentColor,
  inkColor,
  canvasBg,
  surfaceBg,
  dark,
}) => {
  const rawUid = useId();
  const clipId = `curated-logo-${styleId}-${rawUid.replace(/[^a-zA-Z0-9_-]/g, "")}`;

  if (styleId === "calcite") {
    return (
      <CalciteMark
        size={size}
        tile={false}
        decorative
        palette={{
          bg: canvasBg,
          surface: surfaceBg,
          accent: accentColor,
          dark,
        }}
      />
    );
  }

  switch (styleId) {
    case "claude":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 32 32"
          fill="none"
          aria-hidden="true"
          focusable="false"
          data-curated-emblem="claude"
        >
          {/* 8-ray warm editorial sunburst asterisk */}
          <g stroke={accentColor} strokeWidth="2.3" strokeLinecap="round">
            <line x1="16" y1="4.5" x2="16" y2="11.5" />
            <line x1="16" y1="20.5" x2="16" y2="27.5" />
            <line x1="4.5" y1="16" x2="11.5" y2="16" />
            <line x1="20.5" y1="16" x2="27.5" y2="16" />
            <line x1="7.8" y1="7.8" x2="12.7" y2="12.7" />
            <line x1="19.3" y1="19.3" x2="24.2" y2="24.2" />
            <line x1="24.2" y1="7.8" x2="19.3" y2="12.7" />
            <line x1="12.7" y1="19.3" x2="7.8" y2="24.2" />
          </g>
          <circle cx="16" cy="16" r="2.2" fill={accentColor} />
        </svg>
      );

    case "chatgpt":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 32 32"
          fill="none"
          aria-hidden="true"
          focusable="false"
          data-curated-emblem="chatgpt"
        >
          {/* Minimal 6-petal interwoven geometric knot ring */}
          <g stroke={inkColor} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M16 5.2 C19.5 5.2 21.8 7.6 21.8 10.6 C21.8 13.6 19.2 15.8 16 15.8" />
            <path d="M25.4 10.6 C27.1 13.6 26.2 16.9 23.6 18.4 C21.0 19.9 17.8 18.8 16 15.8" />
            <path d="M25.4 21.4 C23.6 24.4 20.3 25.3 17.7 23.8 C15.1 22.3 14.3 18.9 16 15.8" />
            <path d="M16 26.8 C12.5 26.8 10.2 24.4 10.2 21.4 C10.2 18.4 12.8 16.2 16 16.2" />
            <path d="M6.6 21.4 C4.9 18.4 5.8 15.1 8.4 13.6 C11.0 12.1 14.2 13.2 16 16.2" />
            <path d="M6.6 10.6 C8.4 7.6 11.7 6.7 14.3 8.2 C16.9 9.7 17.7 13.1 16 16.2" />
          </g>
          <circle cx="16" cy="16" r="2.1" fill={accentColor} />
        </svg>
      );

    case "antigravity":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 32 32"
          fill="none"
          aria-hidden="true"
          focusable="false"
          data-curated-emblem="antigravity"
        >
          {/* Floating inverted-gravity delta prism with orbiting horizon arc */}
          <path
            d="M5.5 22.5 C10.2 18.6 21.8 18.6 26.5 22.5"
            stroke={accentColor}
            strokeWidth="1.7"
            strokeLinecap="round"
            opacity="0.9"
          />
          <path
            d="M16 5.5 L25 23.5 L16 18.5 L7 23.5 Z"
            stroke={inkColor}
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          <circle cx="16" cy="13.2" r="2" fill={accentColor} />
        </svg>
      );

    case "deepseek":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 32 32"
          fill="none"
          aria-hidden="true"
          focusable="false"
          data-curated-emblem="deepseek"
        >
          {/* Geometric whale-fin wave crest & sonar arc */}
          <path
            d="M5.5 19.5 C9 11.5 18 8 25.5 11.5 C21.5 14 21 18.5 25 22 C19.5 24 11 24 5.5 19.5 Z"
            fill={accentColor}
            fillOpacity="0.18"
            stroke={accentColor}
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          <path
            d="M11 16.5 C13.8 13.5 18.2 13.2 21 15.2"
            stroke={inkColor}
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <path
            d="M8.5 24.8 C13 26.8 19.5 26.8 24 24.5"
            stroke={accentColor}
            strokeWidth="1.6"
            strokeLinecap="round"
            opacity="0.72"
          />
          <circle cx="13.5" cy="16.5" r="1.4" fill={accentColor} />
        </svg>
      );

    case "linear":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 32 32"
          fill="none"
          aria-hidden="true"
          focusable="false"
          data-curated-emblem="linear"
        >
          {/* Diagonal striped precision orbit circle */}
          <defs>
            <clipPath id={clipId}>
              <circle cx="16" cy="16" r="10.5" />
            </clipPath>
          </defs>
          <circle cx="16" cy="16" r="10.5" stroke={accentColor} strokeWidth="1.9" />
          <g clipPath={`url(#${clipId})`} stroke={accentColor} strokeLinecap="round">
            <line x1="6" y1="21" x2="17" y2="10" strokeWidth="2.4" />
            <line x1="9" y1="25" x2="21.5" y2="12.5" strokeWidth="2.4" opacity="0.82" />
            <line x1="13" y1="28" x2="25.5" y2="15.5" strokeWidth="2.4" opacity="0.58" />
          </g>
        </svg>
      );

    case "notion":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 32 32"
          fill="none"
          aria-hidden="true"
          focusable="false"
          data-curated-emblem="notion"
        >
          {/* Minimal isometric journal cube-page with crisp N monogram */}
          <rect
            x="6.5"
            y="6.5"
            width="19"
            height="19"
            rx="3.5"
            stroke={inkColor}
            strokeWidth="1.8"
          />
          <path
            d="M11.5 21 V11 L20.5 21 V11"
            stroke={inkColor}
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="22.5" cy="9.5" r="1.6" fill={accentColor} />
        </svg>
      );

    case "geek-workshop":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 32 32"
          fill="none"
          aria-hidden="true"
          focusable="false"
          data-curated-emblem="geek-workshop"
        >
          {/* Precision hex-bolt & CAD technical bracket */}
          <polygon
            points="16,5 25.5,10.5 25.5,21.5 16,27 6.5,21.5 6.5,10.5"
            stroke={inkColor}
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <polyline
            points="12.5,13 9.5,16 12.5,19"
            stroke={accentColor}
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <polyline
            points="19.5,13 22.5,16 19.5,19"
            stroke={accentColor}
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <line x1="17.2" y1="12" x2="14.8" y2="20" stroke={accentColor} strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
  }
};
