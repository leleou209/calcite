/**
 * 8 套零重叠成型 Agent UI 风格注册表（每套原生支持完整白天 / 夜间双模解析）。
 */
import { getColorTone } from "./color-tones.ts";
import type {
  BackdropPrefs,
  CuratedStyleId,
  CuratedStyleSpec,
  PaletteTokens,
  SoftFxPrefs,
  ThemeColorScheme,
} from "./schema.ts";

export const CURATED_UI_STYLES: readonly CuratedStyleSpec[] = Object.freeze([
  {
    id: "calcite",
    nameZh: "方解石原生",
    nameEn: "Calcite Native",
    taglineZh: "矿物晶体原生基线",
    taglineEn: "Signature crystal baseline",
    toneId: "sky-calcite",
    emblemId: "calcite",
    recommendedScheme: "light",
    uiStyle: "studio",
    borderContrast: "normal",
    recommendedBackdrop: {
      light: { pattern: "dots", gap: 22, weight: 1.9, opacity: 1.0 },
      dark: { pattern: "hex", gap: 30, weight: 0.9, opacity: 0.18 },
    },
    fxOverrides: {
      common: { radiusScale: "soft", shadowDepth: "soft", glassBlurPx: 0 },
      light: { paperGrainOpacity: 0.02, canvasVignette: 0.03 },
      dark: { paperGrainOpacity: 0.01, canvasVignette: 0.14 },
    },
  },
  {
    id: "claude",
    nameZh: "Claude 暖纸",
    nameEn: "Claude Editorial",
    taglineZh: "暖羊皮纸与陶釉人文",
    taglineEn: "Warm parchment & terracotta",
    toneId: "parchment-terracotta",
    emblemId: "claude",
    recommendedScheme: "light",
    uiStyle: "editorial",
    borderContrast: "soft",
    recommendedBackdrop: {
      light: { pattern: "notebook-ruled", gap: 28, weight: 1.0, opacity: 0.36 },
      dark: { pattern: "notebook-ruled", gap: 28, weight: 1.0, opacity: 0.20 },
    },
    fxOverrides: {
      common: { radiusScale: "soft", shadowDepth: "none", glassBlurPx: 0 },
      light: { paperGrainOpacity: 0.032, canvasVignette: 0.05 },
      dark: { paperGrainOpacity: 0.015, canvasVignette: 0.12 },
    },
  },
  {
    id: "chatgpt",
    nameZh: "ChatGPT 明净",
    nameEn: "ChatGPT Crisp",
    taglineZh: "极简纯白与中性石墨",
    taglineEn: "Pure white & neutral graphite",
    toneId: "neutral-emerald",
    emblemId: "chatgpt",
    recommendedScheme: "light",
    uiStyle: "studio",
    borderContrast: "soft",
    recommendedBackdrop: {
      light: { pattern: "dots", gap: 24, weight: 1.4, opacity: 0.65 },
      dark: { pattern: "dots", gap: 24, weight: 1.4, opacity: 0.55 },
    },
    fxOverrides: {
      common: {
        radiusScale: "soft",
        shadowDepth: "soft",
        glassBlurPx: 0,
        paperGrainOpacity: 0,
        canvasVignette: 0,
      },
    },
    light: {
      primaryBg: "#0D0D0D",
      primaryFg: "#FFFFFF",
    },
    dark: {
      primaryBg: "#ECECEC",
      primaryFg: "#171717",
    },
  },
  {
    id: "antigravity",
    nameZh: "Antigravity 反重力",
    nameEn: "Antigravity OLED",
    taglineZh: "纯黑 OLED 与冷光极细线",
    taglineEn: "Pure OLED black & crisp hairlines",
    toneId: "oled-obsidian",
    emblemId: "antigravity",
    recommendedScheme: "dark",
    uiStyle: "brutalist",
    borderContrast: "strong",
    recommendedBackdrop: {
      light: { pattern: "cross", gap: 26, weight: 1.0, opacity: 0.42 },
      dark: { pattern: "cross", gap: 26, weight: 1.0, opacity: 0.30 },
    },
    fxOverrides: {
      common: {
        radiusScale: "sharp",
        shadowDepth: "none",
        glassBlurPx: 0,
        paperGrainOpacity: 0,
        canvasVignette: 0,
      },
    },
  },
  {
    id: "deepseek",
    nameZh: "DeepSeek 蓝白",
    nameEn: "DeepSeek Clarity",
    taglineZh: "冰白与鲸蓝高清晰对比",
    taglineEn: "Ice-white & whale-blue clarity",
    toneId: "ice-whale",
    emblemId: "deepseek",
    recommendedScheme: "light",
    uiStyle: "studio",
    borderContrast: "normal",
    recommendedBackdrop: {
      light: { pattern: "dots", gap: 22, weight: 1.7, opacity: 0.85 },
      dark: { pattern: "dots", gap: 22, weight: 1.7, opacity: 0.85 },
    },
    fxOverrides: {
      common: {
        radiusScale: "medium",
        shadowDepth: "soft",
        glassBlurPx: 0,
        paperGrainOpacity: 0,
      },
      light: { canvasVignette: 0.02 },
      dark: { canvasVignette: 0.12 },
    },
  },
  {
    id: "linear",
    nameZh: "Linear 星轨",
    nameEn: "Linear Orbit",
    taglineZh: "半透磨砂与精准星轨",
    taglineEn: "Frosted glass & luminous precision",
    toneId: "iris-slate",
    emblemId: "linear",
    recommendedScheme: "dark",
    uiStyle: "glass",
    borderContrast: "normal",
    recommendedBackdrop: {
      light: { pattern: "dots", gap: 24, weight: 1.4, opacity: 0.72 },
      dark: { pattern: "dots", gap: 24, weight: 1.4, opacity: 0.72 },
    },
    fxOverrides: {
      common: {
        radiusScale: "medium",
        shadowDepth: "elevated",
        glassBlurPx: 14,
        paperGrainOpacity: 0,
      },
      light: { glassAlpha: 0.78, canvasVignette: 0.02 },
      dark: { glassAlpha: 0.74, canvasVignette: 0.16 },
    },
  },
  {
    id: "notion",
    nameZh: "Notion 纸墨",
    nameEn: "Notion Journal",
    taglineZh: "素笺手账与温润墨金",
    taglineEn: "Ivory paper & ink journal",
    toneId: "parchment-terracotta",
    emblemId: "notion",
    recommendedScheme: "light",
    uiStyle: "editorial",
    borderContrast: "normal",
    recommendedBackdrop: {
      light: { pattern: "notebook-cornell", gap: 24, weight: 1.1, opacity: 0.42 },
      dark: { pattern: "notebook-cornell", gap: 24, weight: 1.1, opacity: 0.24 },
    },
    fxOverrides: {
      common: { radiusScale: "medium", shadowDepth: "none", glassBlurPx: 0 },
      light: { paperGrainOpacity: 0.025, canvasVignette: 0.04 },
      dark: { paperGrainOpacity: 0.01, canvasVignette: 0.10 },
    },
    light: {
      canvasBg: "#F7F6F3",
      topbarBg: "#FBFBFA",
      surfaceBg: "#FFFFFF",
      surfaceSubtle: "#F1F0EC",
      borderColor: "#E3E2DD",
      borderStrong: "#C9C7BF",
      accentColor: "#B7791F",
      dotColor: "#B8B5AA",
      textPrimary: "#37352F",
      textSecondary: "#5C5951",
      textMuted: "#78756C",
    },
    dark: {
      canvasBg: "#191919",
      topbarBg: "#141414",
      surfaceBg: "#202020",
      surfaceSubtle: "#282828",
      borderColor: "#363636",
      borderStrong: "#4C4C4C",
      accentColor: "#D69E2E",
      dotColor: "#454545",
      textPrimary: "#EBEAE6",
      textSecondary: "#BFBDB6",
      textMuted: "#96938B",
    },
  },
  {
    id: "geek-workshop",
    nameZh: "极客工坊",
    nameEn: "Geek Workshop",
    taglineZh: "工程蓝图与石墨琥珀",
    taglineEn: "Blueprint CAD & carbon amber",
    toneId: "amber-graphite",
    emblemId: "geek-workshop",
    recommendedScheme: "dark",
    uiStyle: "sharp",
    borderContrast: "strong",
    recommendedDensity: "compact",
    recommendedBackdrop: {
      light: { pattern: "blueprint", gap: 22, weight: 0.9, opacity: 0.34, showMajorLines: true },
      dark: { pattern: "blueprint", gap: 22, weight: 0.9, opacity: 0.20, showMajorLines: true },
    },
    fxOverrides: {
      common: {
        radiusScale: "sharp",
        shadowDepth: "none",
        glassBlurPx: 0,
        paperGrainOpacity: 0,
      },
      light: { canvasVignette: 0 },
      dark: { canvasVignette: 0.18 },
    },
  },
]);

export function getCuratedStyle(id: string | undefined | null): CuratedStyleSpec | undefined {
  if (!id) return undefined;
  return CURATED_UI_STYLES.find((style) => style.id === id);
}

export function resolveCuratedStylePalette(
  styleId: CuratedStyleId,
  scheme: ThemeColorScheme,
): PaletteTokens {
  const style = getCuratedStyle(styleId) ?? CURATED_UI_STYLES[0]!;
  const tone = getColorTone(style.toneId);
  const base = scheme === "dark" ? tone.dark : tone.light;
  const overrides = scheme === "dark" ? style.dark : style.light;
  return overrides ? { ...base, ...overrides } : { ...base };
}

export function resolveCuratedStyleBackdrop(
  styleId: CuratedStyleId,
  scheme: ThemeColorScheme,
): BackdropPrefs {
  const style = getCuratedStyle(styleId) ?? CURATED_UI_STYLES[0]!;
  return scheme === "dark"
    ? { ...style.recommendedBackdrop.dark }
    : { ...style.recommendedBackdrop.light };
}

export function resolveCuratedStyleFx(
  styleId: CuratedStyleId,
  scheme: ThemeColorScheme,
): SoftFxPrefs {
  const style = getCuratedStyle(styleId) ?? CURATED_UI_STYLES[0]!;
  return {
    ...(style.fxOverrides.common ?? {}),
    ...(scheme === "dark" ? style.fxOverrides.dark : style.fxOverrides.light),
  };
}
