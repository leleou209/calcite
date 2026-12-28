/**
 * 纯逻辑主题解析、色彩工具、v1/v2 迁移、双模色调/成型风格构建与本地化辅助。
 */
import type { LocaleId } from "../i18n.ts";
import {
  COLOR_TONES,
  DEFAULT_COLOR_TONE_ID,
  getColorTone,
  getLegacyPresetForTone,
  getToneForLegacyPreset,
} from "./color-tones.ts";
import {
  CURATED_UI_STYLES,
  getCuratedStyle,
  resolveCuratedStyleBackdrop,
  resolveCuratedStyleFx,
  resolveCuratedStylePalette,
} from "./curated-styles.ts";
import {
  BACKDROP_CATALOG,
  DEFAULT_THEME_PRESET_ID,
  DEFAULT_UI_DENSITY,
  DEFAULT_UI_STYLE,
  FX_PROFILES,
  PERSONALITY_PACKS,
  THEME_PRESETS,
  UI_DENSITY_OPTIONS,
  UI_STYLE_OPTIONS,
  getBackdropSpec,
  getPersonalityPack,
  getThemePreset,
  type BackdropPatternSpec,
  type PersonalityPack,
} from "./presets.ts";
import {
  sanitizeBackdropPattern,
  sanitizeBackdropPrefs,
  sanitizeBorderContrast,
  sanitizeColorToneId,
  sanitizeCuratedStyleId,
  sanitizeDotSize,
  sanitizeHex,
  sanitizePaletteOverrides,
  sanitizeSavedProfiles,
  sanitizeSchemePreference,
  sanitizeSoftFxPrefs,
  sanitizeUiDensity,
  sanitizeUiStyle,
  type BackdropPatternId,
  type BorderContrastId,
  type ColorToneId,
  type ColorToneSpec,
  type CuratedStyleId,
  type CuratedStyleSpec,
  type PaletteTokens,
  type RadiusScaleId,
  type ResolvedBackdrop,
  type ResolvedSoftFx,
  type ResolvedTheme,
  type SchemePreference,
  type ShadowDepthId,
  type ThemeColorScheme,
  type ThemePrefs,
  type ThemePreset,
  type ThemePresetId,
  type UiDensityId,
  type UiDensityOption,
  type UiStyleId,
  type UiStyleOption,
} from "./schema.ts";

export interface BuildCuratedStyleOptions {
  linkBackdrop?: boolean;
  applyRecommendedScheme?: boolean;
}

export function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return hex;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}

export function contrastInkForHex(hex: string): string {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return "#0B1120";
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.42 ? "#0B1120" : "#F8FAFC";
}

export function isDarkTheme(
  theme: Pick<ThemePreset, "colorScheme"> | { colorScheme?: ThemeColorScheme } | null | undefined,
): boolean {
  return theme?.colorScheme === "dark";
}

export function detectSystemDarkScheme(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch (err) {
    void err;
    return false;
  }
}

export function resolveColorScheme(
  preference: SchemePreference | undefined,
  fallback: ThemeColorScheme,
): ThemeColorScheme {
  if (preference === "light" || preference === "dark") return preference;
  if (preference === "system") return detectSystemDarkScheme() ? "dark" : "light";
  return fallback;
}

export function defaultRadiusForStyle(uiStyle: UiStyleId): RadiusScaleId {
  if (uiStyle === "sharp" || uiStyle === "brutalist") return "sharp";
  if (uiStyle === "editorial") return "medium";
  return "soft";
}

export function defaultShadowForStyle(uiStyle: UiStyleId): ShadowDepthId {
  if (uiStyle === "sharp" || uiStyle === "editorial" || uiStyle === "brutalist") return "none";
  if (uiStyle === "glass") return "elevated";
  return "soft";
}

export function resolveBackdrop(
  base: ThemePreset,
  prefs: ThemePrefs,
  dotColor: string,
  dotSize: number,
  curatedStyle?: CuratedStyleSpec,
): ResolvedBackdrop {
  const dark = base.colorScheme === "dark";
  const raw = sanitizeBackdropPrefs(prefs.backdrop);
  const linkBackdrop = prefs.linkBackdropOnPreset ?? true;
  const curatedBackdrop =
    curatedStyle && linkBackdrop
      ? resolveCuratedStyleBackdrop(curatedStyle.id, base.colorScheme)
      : undefined;

  const pattern: BackdropPatternId =
    sanitizeBackdropPattern(raw?.pattern) ??
    sanitizeBackdropPattern(curatedBackdrop?.pattern) ??
    "dots";
  const spec = getBackdropSpec(pattern);
  const defaultOpacity = dark ? spec.defaultOpacityDark : spec.defaultOpacityLight;
  const useCuratedMetrics = Boolean(curatedBackdrop && (!raw?.pattern || raw.pattern === curatedBackdrop.pattern));

  return {
    pattern,
    color: raw?.color ?? (useCuratedMetrics ? curatedBackdrop?.color : undefined) ?? dotColor,
    opacity: raw?.opacity ?? (useCuratedMetrics ? curatedBackdrop?.opacity : undefined) ?? defaultOpacity,
    gap:
      raw?.gap ??
      (useCuratedMetrics ? curatedBackdrop?.gap : undefined) ??
      (pattern === "dots" ? base.dotGap : spec.defaultGap),
    weight:
      raw?.weight ??
      (useCuratedMetrics ? curatedBackdrop?.weight : undefined) ??
      (pattern === "dots" ? dotSize : spec.defaultWeight),
    majorEvery: raw?.majorEvery ?? (useCuratedMetrics ? curatedBackdrop?.majorEvery : undefined) ?? 5,
    showMajorLines:
      raw?.showMajorLines ?? (useCuratedMetrics ? curatedBackdrop?.showMajorLines : undefined) ?? true,
    showMarginLine: false,
    marginLineColor: "",
    marginAnchor: raw?.marginAnchor ?? "viewport",
    adaptiveZoomFade: raw?.adaptiveZoomFade ?? true,
    syncSubCanvas: raw?.syncSubCanvas ?? true,
    snapToBackdropGrid: raw?.snapToBackdropGrid ?? false,
  };
}

export function resolveSoftFx(
  base: ThemePreset,
  uiStyle: UiStyleId,
  prefs: ThemePrefs,
  curatedStyle?: CuratedStyleSpec,
): ResolvedSoftFx {
  const dark = base.colorScheme === "dark";
  const raw = sanitizeSoftFxPrefs(prefs.fx);
  const profile = raw?.profile ?? "full";
  const profileSpec = FX_PROFILES.find((item) => item.id === profile);
  const baseDefaults = profileSpec ? profileSpec.patch(dark, uiStyle) : FX_PROFILES[0]!.patch(dark, uiStyle);
  const curatedFx =
    curatedStyle && profile !== "performance" && profile !== "balanced"
      ? resolveCuratedStyleFx(curatedStyle.id, base.colorScheme)
      : undefined;
  const defaults = curatedFx ? { ...baseDefaults, ...curatedFx } : baseDefaults;

  return {
    profile,
    radiusScale: raw?.radiusScale ?? defaults.radiusScale ?? defaultRadiusForStyle(uiStyle),
    glassBlurPx: raw?.glassBlurPx ?? defaults.glassBlurPx ?? (uiStyle === "glass" ? 14 : 0),
    glassAlpha: raw?.glassAlpha ?? defaults.glassAlpha ?? (uiStyle === "glass" ? (dark ? 0.74 : 0.76) : 0.96),
    shadowDepth: raw?.shadowDepth ?? defaults.shadowDepth ?? defaultShadowForStyle(uiStyle),
    paperGrainOpacity: raw?.paperGrainOpacity ?? defaults.paperGrainOpacity ?? (dark ? 0.01 : 0.025),
    canvasVignette: raw?.canvasVignette ?? defaults.canvasVignette ?? (dark ? 0.14 : 0),
    selectionGlow: raw?.selectionGlow ?? defaults.selectionGlow ?? true,
    runHaloPulse: raw?.runHaloPulse ?? defaults.runHaloPulse ?? true,
    edgeFlowAnimation: raw?.edgeFlowAnimation ?? defaults.edgeFlowAnimation ?? true,
    motionLevel: raw?.motionLevel ?? defaults.motionLevel ?? "full",
    autoDegradeLargeGraph: raw?.autoDegradeLargeGraph ?? true,
  };
}

/**
 * 清洗并规范化任意来自 localStorage / Electron / JSON 导入的主题偏好（自动兼容 v1 / v2）。
 */
export function sanitizeThemePrefs(raw: unknown): ThemePrefs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      version: 2,
      presetId: DEFAULT_THEME_PRESET_ID,
      uiStyle: DEFAULT_UI_STYLE,
      density: DEFAULT_UI_DENSITY,
      linkBackdropOnPreset: true,
    };
  }
  const rec = raw as Record<string, unknown>;
  const preset = getThemePreset(typeof rec.presetId === "string" ? rec.presetId : DEFAULT_THEME_PRESET_ID);
  const toneId = sanitizeColorToneId(rec.toneId);
  const curatedStyleId =
    rec.curatedStyleId === null ? null : sanitizeCuratedStyleId(rec.curatedStyleId);
  const uiStyle = sanitizeUiStyle(rec.uiStyle);
  const density = sanitizeUiDensity(rec.density);
  const schemePreference = sanitizeSchemePreference(rec.schemePreference);
  const customCanvasBg = sanitizeHex(rec.customCanvasBg);
  const customDotColor = sanitizeHex(rec.customDotColor);
  const customDotSize = sanitizeDotSize(rec.customDotSize);
  const customAccentColor = sanitizeHex(rec.customAccentColor);
  const palette = sanitizePaletteOverrides(rec.palette);
  const backdrop = sanitizeBackdropPrefs(rec.backdrop);
  const fx = sanitizeSoftFxPrefs(rec.fx);
  const savedProfiles = sanitizeSavedProfiles(rec.savedProfiles);
  const activePersonalityId =
    typeof rec.activePersonalityId === "string" && getPersonalityPack(rec.activePersonalityId)
      ? rec.activePersonalityId
      : undefined;

  return {
    version: 2,
    presetId: preset.id,
    ...(toneId ? { toneId } : {}),
    ...(curatedStyleId !== undefined ? { curatedStyleId } : {}),
    ...(schemePreference ? { schemePreference } : {}),
    ...(typeof rec.linkBackdropOnPreset === "boolean" ? { linkBackdropOnPreset: rec.linkBackdropOnPreset } : {}),
    ...(activePersonalityId ? { activePersonalityId } : {}),
    ...(customCanvasBg ? { customCanvasBg } : {}),
    ...(customDotColor ? { customDotColor } : {}),
    ...(customDotSize !== undefined ? { customDotSize } : {}),
    ...(customAccentColor ? { customAccentColor } : {}),
    ...(uiStyle ? { uiStyle } : {}),
    ...(density ? { density } : {}),
    ...(palette ? { palette } : {}),
    ...(backdrop ? { backdrop } : {}),
    ...(fx ? { fx } : {}),
    ...(savedProfiles ? { savedProfiles } : {}),
  };
}

function presetFromDualMode(
  presetId: ThemePresetId,
  name: string,
  nameEn: string,
  description: string,
  descriptionEn: string,
  colorScheme: ThemeColorScheme,
  tokens: PaletteTokens,
): ThemePreset {
  return {
    id: presetId,
    name,
    nameEn,
    description,
    descriptionEn,
    colorScheme,
    canvasBg: tokens.canvasBg,
    dotColor: tokens.dotColor,
    dotSize: 1.9,
    dotGap: 22,
    topbarBg: tokens.topbarBg,
    surfaceBg: tokens.surfaceBg,
    surfaceSubtle: tokens.surfaceSubtle,
    borderColor: tokens.borderColor,
    borderStrong: tokens.borderStrong,
    accentColor: tokens.accentColor,
    textPrimary: tokens.textPrimary,
    textSecondary: tokens.textSecondary,
    textMuted: tokens.textMuted,
  };
}

export function resolveTheme(prefs: ThemePrefs): ResolvedTheme {
  const clean = sanitizeThemePrefs(prefs);
  const legacyPreset = getThemePreset(clean.presetId);
  const curatedStyle = clean.curatedStyleId ? getCuratedStyle(clean.curatedStyleId) : undefined;
  const toneId: ColorToneId =
    clean.toneId ?? curatedStyle?.toneId ?? getToneForLegacyPreset(clean.presetId) ?? DEFAULT_COLOR_TONE_ID;
  const tone = getColorTone(toneId);
  const fallbackScheme = curatedStyle?.recommendedScheme ?? legacyPreset.colorScheme;
  const targetScheme = resolveColorScheme(clean.schemePreference, fallbackScheme);

  let base: ThemePreset;
  let baseEdgeColor: string;
  let primaryBg: string | undefined;
  let primaryFg: string | undefined;

  if (curatedStyle) {
    const tokens = resolveCuratedStylePalette(curatedStyle.id, targetScheme);
    base = presetFromDualMode(
      getLegacyPresetForTone(toneId, targetScheme),
      curatedStyle.nameZh,
      curatedStyle.nameEn,
      curatedStyle.taglineZh,
      curatedStyle.taglineEn,
      targetScheme,
      tokens,
    );
    baseEdgeColor = tokens.edgeColor;
    primaryBg = tokens.primaryBg;
    primaryFg = tokens.primaryFg;
  } else if (clean.toneId || targetScheme !== legacyPreset.colorScheme) {
    const tokens = targetScheme === "dark" ? tone.dark : tone.light;
    base = presetFromDualMode(
      getLegacyPresetForTone(toneId, targetScheme),
      tone.name,
      tone.nameEn,
      tone.description,
      tone.descriptionEn,
      targetScheme,
      tokens,
    );
    baseEdgeColor = tokens.edgeColor;
    primaryBg = tokens.primaryBg;
    primaryFg = tokens.primaryFg;
  } else {
    base = legacyPreset;
    baseEdgeColor = legacyPreset.colorScheme === "dark" ? "#64748B" : "#B6AFA0";
  }

  const uiStyle = sanitizeUiStyle(clean.uiStyle) ?? curatedStyle?.uiStyle ?? DEFAULT_UI_STYLE;
  const density = sanitizeUiDensity(clean.density) ?? DEFAULT_UI_DENSITY;
  const palette = clean.palette ?? {};

  const canvasBg = palette.canvasBg ?? clean.customCanvasBg ?? base.canvasBg;
  const topbarBg = palette.topbarBg ?? base.topbarBg;
  const surfaceBg = palette.surfaceBg ?? base.surfaceBg;
  const dotColor = clean.backdrop?.color ?? clean.customDotColor ?? base.dotColor;
  const dotSize =
    clean.customDotSize ??
    (clean.backdrop?.pattern === "dots" ? clean.backdrop.weight : undefined) ??
    base.dotSize;
  const accentColor = palette.accentColor ?? clean.customAccentColor ?? base.accentColor;
  const borderContrast: BorderContrastId =
    sanitizeBorderContrast(palette.borderContrast) ?? curatedStyle?.borderContrast ?? "normal";
  const edgeColor = palette.edgeColor ?? baseEdgeColor;

  const backdrop = resolveBackdrop(base, clean, dotColor, dotSize, curatedStyle);
  const fx = resolveSoftFx(base, uiStyle, clean, curatedStyle);
  const schemePreference = clean.schemePreference ?? base.colorScheme;
  const linkBackdropOnPreset = clean.linkBackdropOnPreset ?? true;

  return {
    ...base,
    toneId,
    curatedStyleId: curatedStyle?.id ?? null,
    ...(primaryBg ? { primaryBg } : {}),
    ...(primaryFg ? { primaryFg } : {}),
    canvasBg,
    topbarBg,
    surfaceBg,
    dotColor,
    dotSize,
    dotGap: backdrop.gap,
    accentColor,
    edgeColor,
    borderContrast,
    uiStyle,
    density,
    schemePreference,
    linkBackdropOnPreset,
    activePersonalityId: clean.activePersonalityId,
    backdrop,
    fx,
    savedProfiles: clean.savedProfiles ?? [],
    prefs: {
      ...clean,
      presetId: clean.presetId,
      toneId,
      curatedStyleId: curatedStyle?.id ?? null,
      uiStyle,
      density,
    },
  };
}

/**
 * 从 8 套成型 Agent UI 风格生成下一份完整 `ThemePrefs`（保留用户已保存皮肤与通用行为开关）。
 */
export function buildPrefsFromCuratedStyle(
  currentPrefs: ThemePrefs,
  styleId: CuratedStyleId,
  options?: BuildCuratedStyleOptions,
): ThemePrefs {
  const style = getCuratedStyle(styleId) ?? CURATED_UI_STYLES[0]!;
  const linkBackdrop = options?.linkBackdrop ?? currentPrefs.linkBackdropOnPreset ?? true;
  const applyRecommendedScheme = options?.applyRecommendedScheme ?? true;
  const currentResolved = resolveTheme(currentPrefs);

  const schemePreference: SchemePreference = applyRecommendedScheme
    ? style.recommendedScheme
    : (currentPrefs.schemePreference ?? currentResolved.colorScheme);
  const effectiveScheme = resolveColorScheme(schemePreference, style.recommendedScheme);

  const preservedBackdropBehavior = currentPrefs.backdrop
    ? {
        ...(currentPrefs.backdrop.adaptiveZoomFade !== undefined
          ? { adaptiveZoomFade: currentPrefs.backdrop.adaptiveZoomFade }
          : {}),
        ...(currentPrefs.backdrop.syncSubCanvas !== undefined
          ? { syncSubCanvas: currentPrefs.backdrop.syncSubCanvas }
          : {}),
        ...(currentPrefs.backdrop.snapToBackdropGrid !== undefined
          ? { snapToBackdropGrid: currentPrefs.backdrop.snapToBackdropGrid }
          : {}),
      }
    : undefined;

  const preservedFxBehavior = currentPrefs.fx
    ? {
        ...(currentPrefs.fx.autoDegradeLargeGraph !== undefined
          ? { autoDegradeLargeGraph: currentPrefs.fx.autoDegradeLargeGraph }
          : {}),
        ...(currentPrefs.fx.motionLevel !== undefined ? { motionLevel: currentPrefs.fx.motionLevel } : {}),
      }
    : undefined;

  const next: ThemePrefs = {
    version: 2,
    presetId: getLegacyPresetForTone(style.toneId, effectiveScheme),
    toneId: style.toneId,
    curatedStyleId: style.id,
    schemePreference,
    linkBackdropOnPreset: linkBackdrop,
    uiStyle: style.uiStyle,
    density: currentPrefs.density ?? DEFAULT_UI_DENSITY,
    ...(style.borderContrast && style.borderContrast !== "normal"
      ? { palette: { borderContrast: style.borderContrast } }
      : {}),
    ...(currentPrefs.savedProfiles ? { savedProfiles: currentPrefs.savedProfiles } : {}),
  };

  if (linkBackdrop) {
    if (preservedBackdropBehavior && Object.keys(preservedBackdropBehavior).length > 0) {
      next.backdrop = preservedBackdropBehavior;
    }
  } else if (currentPrefs.backdrop) {
    const { color: _omitColor, ...restBackdrop } = currentPrefs.backdrop;
    if (Object.keys(restBackdrop).length > 0) {
      next.backdrop = restBackdrop;
    }
  }

  if (preservedFxBehavior && Object.keys(preservedFxBehavior).length > 0) {
    next.fx = preservedFxBehavior;
  }

  return next;
}

/**
 * 从 8 套独立双模 UI 色调生成下一份 `ThemePrefs`（保持当前明暗模式、组件风格、背格与软特效）。
 */
export function buildPrefsFromColorTone(currentPrefs: ThemePrefs, toneId: ColorToneId): ThemePrefs {
  const tone = getColorTone(toneId);
  const currentResolved = resolveTheme(currentPrefs);
  const schemePreference: SchemePreference = currentPrefs.schemePreference ?? currentResolved.colorScheme;
  const effectiveScheme = resolveColorScheme(schemePreference, currentResolved.colorScheme);

  const nextBackdrop = currentPrefs.backdrop
    ? (() => {
        const { color: _omitColor, ...rest } = currentPrefs.backdrop;
        return Object.keys(rest).length > 0 ? rest : undefined;
      })()
    : undefined;

  const nextPalette = currentPrefs.palette?.borderContrast
    ? { borderContrast: currentPrefs.palette.borderContrast }
    : undefined;

  return {
    version: 2,
    presetId: getLegacyPresetForTone(tone.id, effectiveScheme),
    toneId: tone.id,
    curatedStyleId: null,
    schemePreference,
    linkBackdropOnPreset: currentPrefs.linkBackdropOnPreset ?? true,
    uiStyle: currentPrefs.uiStyle ?? currentResolved.uiStyle,
    density: currentPrefs.density ?? currentResolved.density,
    ...(nextPalette ? { palette: nextPalette } : {}),
    ...(nextBackdrop ? { backdrop: nextBackdrop } : {}),
    ...(currentPrefs.fx ? { fx: { ...currentPrefs.fx } } : {}),
    ...(currentPrefs.savedProfiles ? { savedProfiles: currentPrefs.savedProfiles } : {}),
  };
}

/** 根据选中的个性联动套组生成下一份完整 `ThemePrefs`（保留用户已保存皮肤与偏好开关）。 */
export function buildPrefsFromPersonalityPack(
  pack: PersonalityPack,
  current: ThemePrefs,
  linkBackdrop: boolean,
): ThemePrefs {
  const nextBase: ThemePrefs = {
    version: 2,
    presetId: pack.presetId,
    schemePreference: pack.colorScheme,
    linkBackdropOnPreset: linkBackdrop,
    activePersonalityId: pack.id,
    curatedStyleId: null,
    uiStyle: pack.uiStyle,
    density: current.density ?? DEFAULT_UI_DENSITY,
    ...(pack.palette ? { palette: { ...pack.palette } } : {}),
    ...(current.savedProfiles ? { savedProfiles: current.savedProfiles } : {}),
  };

  if (linkBackdrop) {
    nextBase.backdrop = {
      ...pack.backdrop,
      adaptiveZoomFade: current.backdrop?.adaptiveZoomFade ?? true,
      syncSubCanvas: current.backdrop?.syncSubCanvas ?? true,
      snapToBackdropGrid: current.backdrop?.snapToBackdropGrid ?? false,
    };
    if (pack.fx) {
      nextBase.fx = {
        ...(current.fx?.profile === "performance" ? current.fx : {}),
        ...pack.fx,
        autoDegradeLargeGraph: current.fx?.autoDegradeLargeGraph ?? true,
      };
    }
  } else {
    if (current.backdrop) nextBase.backdrop = { ...current.backdrop, color: undefined };
    if (current.fx) nextBase.fx = { ...current.fx };
  }

  return nextBase;
}

export function localizeColorTone(
  tone: ColorToneSpec | ColorToneId,
  locale?: LocaleId,
): { name: string; description: string } {
  const item = typeof tone === "string" ? getColorTone(tone) : tone;
  if (locale === "en-US") {
    return { name: item.nameEn || item.name, description: item.descriptionEn || item.description };
  }
  return { name: item.name, description: item.description };
}

export function localizeCuratedStyle(
  style: CuratedStyleSpec | CuratedStyleId,
  locale?: LocaleId,
): { name: string; tagline: string } {
  const item =
    typeof style === "string" ? (getCuratedStyle(style) ?? CURATED_UI_STYLES[0]!) : style;
  if (locale === "en-US") {
    return { name: item.nameEn || item.nameZh, tagline: item.taglineEn || item.taglineZh };
  }
  return { name: item.nameZh, tagline: item.taglineZh };
}

export function localizeUiStyle(
  style: UiStyleOption | UiStyleId,
  locale?: LocaleId,
): { name: string; description: string } {
  const item =
    typeof style === "string"
      ? (UI_STYLE_OPTIONS.find((opt) => opt.id === style) ?? UI_STYLE_OPTIONS[0]!)
      : style;
  if (locale === "en-US") {
    return { name: item.nameEn || item.name, description: item.descriptionEn || item.description };
  }
  return { name: item.name, description: item.description };
}

export function localizeDensity(
  density: UiDensityOption | UiDensityId,
  locale?: LocaleId,
): { name: string; description: string } {
  const item =
    typeof density === "string"
      ? (UI_DENSITY_OPTIONS.find((opt) => opt.id === density) ?? UI_DENSITY_OPTIONS[0]!)
      : density;
  if (locale === "en-US") {
    return { name: item.nameEn || item.name, description: item.descriptionEn || item.description };
  }
  return { name: item.name, description: item.description };
}

export function localizeBackdropSpec(
  spec: BackdropPatternSpec | BackdropPatternId,
  locale?: LocaleId,
): { name: string; description: string } {
  const item = typeof spec === "string" ? getBackdropSpec(spec) : spec;
  if (locale === "en-US") {
    return { name: item.nameEn, description: item.descriptionEn };
  }
  return { name: item.name, description: item.description };
}

export { BACKDROP_CATALOG, COLOR_TONES, CURATED_UI_STYLES, PERSONALITY_PACKS };
