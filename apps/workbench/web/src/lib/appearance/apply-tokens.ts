/**
 * 将解析后的全站外观（壳层配色 + 形态圆角 + 密度 + 软特效 + 动态 Logo 渐变 Token）
 * 一次性同步到 document 根节点。
 */
import {
  reapplyActiveThemePackToDocument,
  registerBaseThemeRestorer,
} from "../appearance-theme.ts";
import { contrastInkForHex, hexToRgba, isDarkTheme } from "./resolver.ts";
import type { RadiusScaleId, ResolvedTheme, ShadowDepthId } from "./schema.ts";

let lastAppliedBaseTheme: ResolvedTheme | null = null;
registerBaseThemeRestorer(() => {
  if (lastAppliedBaseTheme) applyThemeToDocument(lastAppliedBaseTheme);
});

function radiusTokens(scale: RadiusScaleId): { panel: string; card: string; control: string; chip: string } {
  if (scale === "sharp") {
    return { panel: "5px", card: "5px", control: "4px", chip: "3px" };
  }
  if (scale === "medium") {
    return { panel: "9px", card: "9px", control: "7px", chip: "5px" };
  }
  return { panel: "12px", card: "12px", control: "8px", chip: "6px" };
}

function shadowTokens(depth: ShadowDepthId, dark: boolean): { card: string; hover: string; float: string } {
  if (depth === "none") {
    return {
      card: "none",
      hover: dark ? "0 2px 8px rgba(0, 0, 0, 0.24)" : "0 2px 8px rgba(23, 23, 26, 0.08)",
      float: dark ? "0 4px 12px rgba(0, 0, 0, 0.30)" : "0 4px 12px rgba(15, 23, 42, 0.08)",
    };
  }
  if (depth === "elevated") {
    return {
      card: dark
        ? "0 10px 26px rgba(0, 0, 0, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.06)"
        : "0 8px 24px rgba(15, 23, 42, 0.10), inset 0 1px 0 rgba(255, 255, 255, 0.36)",
      hover: dark ? "0 16px 38px rgba(0, 0, 0, 0.56)" : "0 14px 32px rgba(15, 23, 42, 0.14)",
      float: dark ? "0 14px 36px rgba(0, 0, 0, 0.48)" : "0 12px 30px rgba(15, 23, 42, 0.12)",
    };
  }
  return {
    card: dark
      ? "0 3px 12px rgba(0, 0, 0, 0.30), 0 1px 2px rgba(0, 0, 0, 0.24)"
      : "0 2px 8px rgba(23, 23, 26, 0.05), 0 1px 2px rgba(23, 23, 26, 0.04)",
    hover: dark ? "0 12px 28px rgba(0, 0, 0, 0.46)" : "0 10px 26px rgba(23, 23, 26, 0.10)",
    float: dark ? "0 10px 26px rgba(0, 0, 0, 0.42)" : "0 8px 22px rgba(15, 23, 42, 0.10)",
  };
}

export interface LogoGradientVars {
  "--calcite-logo-tile-1": string;
  "--calcite-logo-tile-2": string;
  "--calcite-logo-rim": string;
  "--calcite-logo-stop-1": string;
  "--calcite-logo-stop-2": string;
  "--calcite-logo-stop-3": string;
  "--calcite-logo-core-1": string;
  "--calcite-logo-core-2": string;
  "--calcite-logo-ridge": string;
}

/**
 * 基于 OKLAB `color-mix()` 计算主题响应式方解石晶体 Logo 渐变变量：
 * - 浅色模式维持深色矿石底块 + 高对比晶面；
 * - 夜间模式（含 `#000000` 纯黑 OLED）使用提升亮度的底块与边框高光，避免融入纯黑且零 glareWhite。
 */
export function computeLogoGradientVars(dark: boolean): LogoGradientVars {
  if (dark) {
    return {
      "--calcite-logo-tile-1": "color-mix(in oklab, var(--surface-2) 84%, var(--accent) 16%)",
      "--calcite-logo-tile-2": "color-mix(in oklab, var(--calcite-canvas-bg) 78%, var(--surface-1) 22%)",
      "--calcite-logo-rim": "color-mix(in oklab, var(--accent) 68%, #FFE7A8 32%)",
      "--calcite-logo-stop-1": "color-mix(in oklab, #F1F5F9 72%, var(--accent) 28%)",
      "--calcite-logo-stop-2": "color-mix(in oklab, var(--accent) 54%, #F7DF9E 46%)",
      "--calcite-logo-stop-3": "color-mix(in oklab, var(--accent) 70%, var(--surface-2) 30%)",
      "--calcite-logo-core-1": "color-mix(in oklab, var(--accent) 26%, var(--surface-1) 74%)",
      "--calcite-logo-core-2": "color-mix(in oklab, var(--calcite-canvas-bg) 82%, var(--accent) 18%)",
      "--calcite-logo-ridge": "color-mix(in oklab, #F1F5F9 82%, var(--accent) 18%)",
    };
  }
  return {
    "--calcite-logo-tile-1": "color-mix(in oklab, var(--text-1) 88%, var(--accent) 12%)",
    "--calcite-logo-tile-2": "color-mix(in oklab, var(--text-1) 96%, var(--calcite-canvas-bg) 4%)",
    "--calcite-logo-rim": "color-mix(in oklab, var(--accent) 52%, #F5D98E 48%)",
    "--calcite-logo-stop-1": "color-mix(in oklab, #FFFBF0 78%, var(--accent) 22%)",
    "--calcite-logo-stop-2": "color-mix(in oklab, #F3D487 58%, var(--accent) 42%)",
    "--calcite-logo-stop-3": "color-mix(in oklab, var(--accent) 62%, #9A7228 38%)",
    "--calcite-logo-core-1": "color-mix(in oklab, var(--accent) 34%, #2B2418 66%)",
    "--calcite-logo-core-2": "color-mix(in oklab, var(--calcite-canvas-bg) 14%, #12100E 86%)",
    "--calcite-logo-ridge": "color-mix(in oklab, #FFFDF8 76%, var(--accent) 24%)",
  };
}

export function applyThemeToDocument(theme: ResolvedTheme): void {
  lastAppliedBaseTheme = theme;
  if (typeof document === "undefined") return;

  const root = document.documentElement;
  const dark = isDarkTheme(theme);
  const surfaceHover = dark
    ? `color-mix(in oklab, ${theme.textPrimary} 8%, ${theme.surfaceSubtle})`
    : `color-mix(in oklab, ${theme.textPrimary} 5.5%, ${theme.surfaceSubtle})`;
  const line2 = `color-mix(in oklab, ${theme.borderColor} ${dark ? 62 : 55}%, ${theme.surfaceBg})`;
  const floatBg = hexToRgba(theme.surfaceBg, 0.92);
  const warnInk = dark ? "#FCD34D" : "#9A5B00";
  const primaryBg = theme.primaryBg ?? (dark ? theme.accentColor : "#17171A");
  const primaryFg = theme.primaryFg ?? (dark ? contrastInkForHex(primaryBg) : "#FFFDF9");
  const accentOnSolid = contrastInkForHex(theme.accentColor);

  const radii = radiusTokens(theme.fx.radiusScale);
  const shadows = shadowTokens(theme.fx.shadowDepth, dark);
  const borderColor =
    theme.borderContrast === "strong"
      ? theme.borderStrong
      : theme.borderContrast === "soft"
        ? hexToRgba(theme.borderColor, dark ? 0.55 : 0.65)
        : theme.borderColor;
  const motionScale = theme.fx.motionLevel === "reduced" ? "0" : theme.fx.motionLevel === "snappy" ? "0.55" : "1";

  // 根 dataset（保留全部旧属性，新增双模色调与成型风格属性）
  root.dataset.theme = theme.id;
  root.dataset.tone = theme.toneId;
  if (theme.curatedStyleId) {
    root.dataset.curatedStyle = theme.curatedStyleId;
  } else {
    delete root.dataset.curatedStyle;
  }
  root.dataset.colorScheme = theme.colorScheme;
  root.dataset.uiStyle = theme.uiStyle;
  root.dataset.density = theme.density;
  root.dataset.backdrop = theme.backdrop.pattern;
  root.dataset.fxProfile = theme.fx.profile;
  root.dataset.fxRadius = theme.fx.radiusScale;
  root.dataset.fxShadow = theme.fx.shadowDepth;
  root.dataset.fxGlass = theme.fx.glassBlurPx > 0 ? "on" : "off";
  root.dataset.fxGlow = theme.fx.selectionGlow ? "on" : "off";
  root.dataset.fxHalo = theme.fx.runHaloPulse ? "on" : "off";
  root.dataset.fxEdgeFlow = theme.fx.edgeFlowAnimation ? "on" : "off";
  root.dataset.fxMotion = theme.fx.motionLevel;
  root.style.colorScheme = theme.colorScheme;

  // 核心色彩变量（完整保留 v1 变量名）
  root.style.setProperty("--calcite-canvas-bg", theme.canvasBg);
  root.style.setProperty("--calcite-dot-color", theme.dotColor);
  root.style.setProperty("--calcite-canvas-dot", theme.dotColor);
  root.style.setProperty("--canvas-bg", theme.canvasBg);
  root.style.setProperty("--canvas-dot", theme.dotColor);
  root.style.setProperty("--calcite-topbar-bg", theme.topbarBg);
  root.style.setProperty("--topbar-bg", theme.topbarBg);
  root.style.setProperty("--drawer-bg", theme.topbarBg);
  root.style.setProperty("--console-bg", theme.topbarBg);
  root.style.setProperty("--shell-bg", theme.canvasBg);
  root.style.setProperty("--surface-0", theme.canvasBg);
  root.style.setProperty("--surface-1", theme.surfaceBg);
  root.style.setProperty("--surface-2", theme.surfaceSubtle);
  root.style.setProperty("--surface-hover", surfaceHover);
  root.style.setProperty("--border", borderColor);
  root.style.setProperty("--border-strong", theme.borderStrong);
  root.style.setProperty("--text-1", theme.textPrimary);
  root.style.setProperty("--text-2", theme.textSecondary);
  root.style.setProperty("--text-3", theme.textMuted);
  root.style.setProperty("--edge-default", theme.edgeColor);
  root.style.setProperty("--node-bg", theme.surfaceBg);
  root.style.setProperty("--node-border", borderColor);
  root.style.setProperty("--node-border-hover", theme.borderStrong);
  root.style.setProperty("--node-text-1", theme.textPrimary);
  root.style.setProperty("--node-text-2", theme.textSecondary);
  root.style.setProperty("--node-chip-bg", theme.surfaceSubtle);
  root.style.setProperty("--node-chip-border", borderColor);
  root.style.setProperty("--node-preview-bg", dark ? theme.topbarBg : theme.surfaceSubtle);
  root.style.setProperty("--node-divider", borderColor);
  root.style.setProperty("--float-bg", floatBg);
  root.style.setProperty("--float-border", borderColor);
  root.style.setProperty("--float-fg", theme.textPrimary);
  root.style.setProperty("--float-muted", theme.textMuted);
  root.style.setProperty("--float-hover", surfaceHover);
  root.style.setProperty("--paper", theme.canvasBg);
  root.style.setProperty("--paper-2", theme.topbarBg);
  root.style.setProperty("--white", theme.surfaceBg);
  root.style.setProperty("--ink", theme.textPrimary);
  root.style.setProperty("--ink-2", theme.textSecondary);
  root.style.setProperty("--ink-3", theme.textMuted);
  root.style.setProperty("--line", borderColor);
  root.style.setProperty("--line-2", line2);
  root.style.setProperty("--gray-1", theme.textMuted);
  root.style.setProperty("--gray-2", theme.borderStrong);
  root.style.setProperty("--gray-3", theme.textSecondary);
  root.style.setProperty("--pill-bg", theme.surfaceSubtle);
  root.style.setProperty("--theme-accent", theme.accentColor);
  root.style.setProperty("--accent", theme.accentColor);
  root.style.setProperty("--accent-solid", theme.accentColor);
  root.style.setProperty("--accent-on-solid", accentOnSolid);
  root.style.setProperty("--warn-ink", warnInk);
  root.style.setProperty(
    "--accent-soft",
    `color-mix(in oklab, ${theme.accentColor} ${dark ? 18 : 13}%, ${theme.surfaceBg})`,
  );
  root.style.setProperty(
    "--accent-border",
    `color-mix(in oklab, ${theme.accentColor} ${dark ? 48 : 42}%, ${borderColor})`,
  );
  root.style.setProperty(
    "--accent-ink",
    dark
      ? `color-mix(in oklab, ${theme.accentColor} 58%, ${theme.textPrimary})`
      : `color-mix(in oklab, ${theme.accentColor} 78%, ${theme.textPrimary})`,
  );
  root.style.setProperty("--accent-glow", hexToRgba(theme.accentColor, dark ? 0.28 : 0.22));
  root.style.setProperty("--primary-bg", primaryBg);
  root.style.setProperty("--primary-fg", primaryFg);

  // 动态主题响应式方解石晶体 Logo 渐变变量（OKLAB color-mix）
  const logoVars = computeLogoGradientVars(dark);
  for (const [cssVar, value] of Object.entries(logoVars)) {
    root.style.setProperty(cssVar, value);
  }

  // v2 软特效与形态 Token
  root.style.setProperty("--ui-radius-panel", radii.panel);
  root.style.setProperty("--ui-radius-card", radii.card);
  root.style.setProperty("--ui-radius-control", radii.control);
  root.style.setProperty("--ui-radius-chip", radii.chip);
  root.style.setProperty("--node-shadow", shadows.card);
  root.style.setProperty("--node-shadow-hover", shadows.hover);
  root.style.setProperty("--fx-shadow-float", shadows.float);
  root.style.setProperty("--fx-glass-blur", `${theme.fx.glassBlurPx}px`);
  root.style.setProperty("--fx-glass-alpha", `${Math.round(theme.fx.glassAlpha * 100)}%`);
  root.style.setProperty("--fx-grain-opacity", String(theme.fx.paperGrainOpacity));
  root.style.setProperty("--fx-vignette-opacity", String(theme.fx.canvasVignette));
  root.style.setProperty("--fx-motion-scale", motionScale);

  // Re-apply active Spec v2 Theme Pack overlay (if persisted in localStorage) on boot/reload
  reapplyActiveThemePackToDocument();
}
