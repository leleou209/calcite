/**
 * 外观、画布背格与软特效的统一类型契约与输入净化（纯逻辑，零 React 依赖）。
 *
 * 设计红线：
 * - 节点类型语义基色继续由 `node-kind-registry.ts` 独占，本模块绝不覆写节点角色色；
 * - 向下完全兼容 v1 `ThemePrefs`（`calcite.themePrefs.v1` 与 Electron `workbench-prefs.json`）。
 */

export type ThemeColorScheme = "light" | "dark";
export type SchemePreference = "light" | "dark" | "system";

export type ThemePresetId =
  | "sky-blue"
  | "warm-paper"
  | "cloud-gray"
  | "mist-green"
  | "midnight-ink"
  | "comfy-graphite"
  | "warm-obsidian";

export type ColorToneId =
  | "sky-calcite"
  | "parchment-terracotta"
  | "neutral-emerald"
  | "oled-obsidian"
  | "ice-whale"
  | "iris-slate"
  | "sage-mist"
  | "amber-graphite";

export type CuratedStyleId =
  | "calcite"
  | "claude"
  | "chatgpt"
  | "antigravity"
  | "deepseek"
  | "linear"
  | "notion"
  | "geek-workshop";

export type UiStyleId = "studio" | "sharp" | "glass" | "editorial" | "brutalist";
export type UiDensityId = "comfortable" | "compact";

export type BackdropPatternId =
  | "dots"
  | "notebook-ruled"
  | "notebook-grid"
  | "notebook-composition"
  | "notebook-cornell"
  | "cross"
  | "blueprint"
  | "isometric"
  | "hex"
  | "blank";

export type MarginAnchorId = "viewport" | "world";
export type FxProfileId = "full" | "balanced" | "performance" | "custom";
export type RadiusScaleId = "sharp" | "medium" | "soft";
export type ShadowDepthId = "none" | "soft" | "elevated";
export type MotionLevelId = "full" | "snappy" | "reduced";
export type BorderContrastId = "soft" | "normal" | "strong";

export const MAX_SAVED_APPEARANCE_PROFILES = 24;

export interface PaletteTokens {
  canvasBg: string;
  dotColor: string;
  topbarBg: string;
  surfaceBg: string;
  surfaceSubtle: string;
  borderColor: string;
  borderStrong: string;
  accentColor: string;
  edgeColor: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  primaryBg?: string;
  primaryFg?: string;
}

export interface ColorToneSpec {
  id: ColorToneId;
  name: string;
  nameEn: string;
  description: string;
  descriptionEn: string;
  legacyLightPresetId?: ThemePresetId;
  legacyDarkPresetId?: ThemePresetId;
  light: PaletteTokens;
  dark: PaletteTokens;
}

export interface CuratedStyleBackdropMap {
  light: BackdropPrefs;
  dark: BackdropPrefs;
}

export interface CuratedStyleFxOverrides {
  common?: SoftFxPrefs;
  light?: SoftFxPrefs;
  dark?: SoftFxPrefs;
}

export interface CuratedStyleSpec {
  id: CuratedStyleId;
  nameZh: string;
  nameEn: string;
  taglineZh: string;
  taglineEn: string;
  toneId: ColorToneId;
  emblemId: CuratedStyleId;
  recommendedScheme: ThemeColorScheme;
  uiStyle: UiStyleId;
  borderContrast?: BorderContrastId;
  recommendedDensity?: UiDensityId;
  recommendedBackdrop: CuratedStyleBackdropMap;
  fxOverrides: CuratedStyleFxOverrides;
  light?: Partial<PaletteTokens>;
  dark?: Partial<PaletteTokens>;
}

export interface ThemePreset {
  id: ThemePresetId;
  name: string;
  nameEn: string;
  description: string;
  descriptionEn: string;
  colorScheme: ThemeColorScheme;
  canvasBg: string;
  dotColor: string;
  dotSize: number;
  dotGap: number;
  topbarBg: string;
  surfaceBg: string;
  surfaceSubtle: string;
  borderColor: string;
  borderStrong: string;
  accentColor: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
}

export interface UiStyleOption {
  id: UiStyleId;
  name: string;
  nameEn: string;
  description: string;
  descriptionEn: string;
}

export interface UiDensityOption {
  id: UiDensityId;
  name: string;
  nameEn: string;
  description: string;
  descriptionEn: string;
}

export interface BackdropPrefs {
  pattern?: BackdropPatternId;
  color?: string;
  opacity?: number;
  gap?: number;
  weight?: number;
  majorEvery?: number;
  showMajorLines?: boolean;
  showMarginLine?: boolean;
  marginLineColor?: string;
  marginAnchor?: MarginAnchorId;
  adaptiveZoomFade?: boolean;
  syncSubCanvas?: boolean;
  snapToBackdropGrid?: boolean;
}

export interface ResolvedBackdrop {
  pattern: BackdropPatternId;
  color: string;
  opacity: number;
  gap: number;
  weight: number;
  majorEvery: number;
  showMajorLines: boolean;
  showMarginLine: boolean;
  marginLineColor: string;
  marginAnchor: MarginAnchorId;
  adaptiveZoomFade: boolean;
  syncSubCanvas: boolean;
  snapToBackdropGrid: boolean;
}

export interface SoftFxPrefs {
  profile?: FxProfileId;
  radiusScale?: RadiusScaleId;
  glassBlurPx?: number;
  glassAlpha?: number;
  shadowDepth?: ShadowDepthId;
  paperGrainOpacity?: number;
  canvasVignette?: number;
  selectionGlow?: boolean;
  runHaloPulse?: boolean;
  edgeFlowAnimation?: boolean;
  motionLevel?: MotionLevelId;
  autoDegradeLargeGraph?: boolean;
}

export interface ResolvedSoftFx {
  profile: FxProfileId;
  radiusScale: RadiusScaleId;
  glassBlurPx: number;
  glassAlpha: number;
  shadowDepth: ShadowDepthId;
  paperGrainOpacity: number;
  canvasVignette: number;
  selectionGlow: boolean;
  runHaloPulse: boolean;
  edgeFlowAnimation: boolean;
  motionLevel: MotionLevelId;
  autoDegradeLargeGraph: boolean;
}

export interface PaletteOverrides {
  canvasBg?: string;
  topbarBg?: string;
  surfaceBg?: string;
  accentColor?: string;
  edgeColor?: string;
  borderContrast?: BorderContrastId;
}

export interface SavedAppearanceProfile {
  id: string;
  name: string;
  createdAt: number;
  snapshot: Omit<ThemePrefs, "savedProfiles">;
}

/**
 * 统一外观偏好模型（向下兼容 v1/v2 顶层字段，新增双模色调与成型 Agent UI 风格）。
 */
export interface ThemePrefs {
  version?: 2;
  presetId: ThemePresetId;
  /** 独立双模 UI 色调 ID（切换晴日/夜晚时自动解析对应亮/暗色板）。 */
  toneId?: ColorToneId;
  /** 成型 Agent UI 风格 ID（null 表示用户已切回自定义色调组合）。 */
  curatedStyleId?: CuratedStyleId | null;
  schemePreference?: SchemePreference;
  /** 切换主题、成型风格或个性套组时是否同步联动推荐背格（默认 true）。 */
  linkBackdropOnPreset?: boolean;
  /** 当前激活的个性联动套组 ID（向下兼容旧版 UI 高亮展示）。 */
  activePersonalityId?: string;
  /** v1 兼容自定义色槽 */
  customCanvasBg?: string;
  customDotColor?: string;
  customDotSize?: number;
  customAccentColor?: string;
  uiStyle?: UiStyleId;
  density?: UiDensityId;
  /** v2 分组扩展 */
  palette?: PaletteOverrides;
  backdrop?: BackdropPrefs;
  fx?: SoftFxPrefs;
  savedProfiles?: SavedAppearanceProfile[];
}

export interface ResolvedTheme extends ThemePreset {
  toneId: ColorToneId;
  curatedStyleId: CuratedStyleId | null;
  primaryBg?: string;
  primaryFg?: string;
  uiStyle: UiStyleId;
  density: UiDensityId;
  schemePreference: SchemePreference;
  linkBackdropOnPreset: boolean;
  activePersonalityId?: string;
  edgeColor: string;
  borderContrast: BorderContrastId;
  backdrop: ResolvedBackdrop;
  fx: ResolvedSoftFx;
  savedProfiles: SavedAppearanceProfile[];
  prefs: ThemePrefs;
}

const VALID_HEX = /^#[0-9A-Fa-f]{6}$/;

const VALID_COLOR_TONES = new Set<ColorToneId>([
  "sky-calcite",
  "parchment-terracotta",
  "neutral-emerald",
  "oled-obsidian",
  "ice-whale",
  "iris-slate",
  "sage-mist",
  "amber-graphite",
]);

const VALID_CURATED_STYLES = new Set<CuratedStyleId>([
  "calcite",
  "claude",
  "chatgpt",
  "antigravity",
  "deepseek",
  "linear",
  "notion",
  "geek-workshop",
]);

const VALID_UI_STYLES = new Set<UiStyleId>([
  "studio",
  "sharp",
  "glass",
  "editorial",
  "brutalist",
]);

const VALID_BACKDROP_PATTERNS = new Set<BackdropPatternId>([
  "dots",
  "notebook-ruled",
  "notebook-grid",
  "notebook-composition",
  "notebook-cornell",
  "cross",
  "blueprint",
  "isometric",
  "hex",
  "blank",
]);

export function sanitizeHex(val: unknown): string | undefined {
  return typeof val === "string" && VALID_HEX.test(val.trim()) ? val.trim() : undefined;
}

export function clampNum(val: unknown, min: number, max: number, digits = 2): number | undefined {
  if (typeof val !== "number" || !Number.isFinite(val)) return undefined;
  const factor = Math.pow(10, digits);
  return Math.max(min, Math.min(max, Math.round(val * factor) / factor));
}

export function sanitizeDotSize(val: unknown): number | undefined {
  return clampNum(val, 0.6, 3.2, 1);
}

export function isColorToneId(val: unknown): val is ColorToneId {
  return typeof val === "string" && VALID_COLOR_TONES.has(val as ColorToneId);
}

export function sanitizeColorToneId(val: unknown): ColorToneId | undefined {
  return isColorToneId(val) ? val : undefined;
}

export function isCuratedStyleId(val: unknown): val is CuratedStyleId {
  return typeof val === "string" && VALID_CURATED_STYLES.has(val as CuratedStyleId);
}

export function sanitizeCuratedStyleId(val: unknown): CuratedStyleId | undefined {
  return isCuratedStyleId(val) ? val : undefined;
}

export function sanitizeUiStyle(val: unknown): UiStyleId | undefined {
  return typeof val === "string" && VALID_UI_STYLES.has(val as UiStyleId)
    ? (val as UiStyleId)
    : undefined;
}

export function sanitizeUiDensity(val: unknown): UiDensityId | undefined {
  return val === "comfortable" || val === "compact" ? val : undefined;
}

export function sanitizeSchemePreference(val: unknown): SchemePreference | undefined {
  return val === "light" || val === "dark" || val === "system" ? val : undefined;
}

export function sanitizeBackdropPattern(val: unknown): BackdropPatternId | undefined {
  return typeof val === "string" && VALID_BACKDROP_PATTERNS.has(val as BackdropPatternId)
    ? (val as BackdropPatternId)
    : undefined;
}

export function sanitizeMarginAnchor(val: unknown): MarginAnchorId | undefined {
  return val === "viewport" || val === "world" ? val : undefined;
}

export function sanitizeFxProfile(val: unknown): FxProfileId | undefined {
  return val === "full" || val === "balanced" || val === "performance" || val === "custom" ? val : undefined;
}

export function sanitizeRadiusScale(val: unknown): RadiusScaleId | undefined {
  return val === "sharp" || val === "medium" || val === "soft" ? val : undefined;
}

export function sanitizeShadowDepth(val: unknown): ShadowDepthId | undefined {
  return val === "none" || val === "soft" || val === "elevated" ? val : undefined;
}

export function sanitizeMotionLevel(val: unknown): MotionLevelId | undefined {
  return val === "full" || val === "snappy" || val === "reduced" ? val : undefined;
}

export function sanitizeBorderContrast(val: unknown): BorderContrastId | undefined {
  return val === "soft" || val === "normal" || val === "strong" ? val : undefined;
}

export function sanitizePaletteOverrides(raw: unknown): PaletteOverrides | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: PaletteOverrides = {};
  const canvasBg = sanitizeHex(rec.canvasBg);
  const topbarBg = sanitizeHex(rec.topbarBg);
  const surfaceBg = sanitizeHex(rec.surfaceBg);
  const accentColor = sanitizeHex(rec.accentColor);
  const edgeColor = sanitizeHex(rec.edgeColor);
  const borderContrast = sanitizeBorderContrast(rec.borderContrast);
  if (canvasBg) out.canvasBg = canvasBg;
  if (topbarBg) out.topbarBg = topbarBg;
  if (surfaceBg) out.surfaceBg = surfaceBg;
  if (accentColor) out.accentColor = accentColor;
  if (edgeColor) out.edgeColor = edgeColor;
  if (borderContrast) out.borderContrast = borderContrast;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeBackdropPrefs(raw: unknown): BackdropPrefs | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: BackdropPrefs = {};
  const pattern = sanitizeBackdropPattern(rec.pattern);
  const color = sanitizeHex(rec.color);
  const opacity = clampNum(rec.opacity, 0.12, 1.0, 2);
  const gap = clampNum(rec.gap, 14, 48, 0);
  const weight = clampNum(rec.weight, 0.6, 3.2, 1);
  const majorEvery = clampNum(rec.majorEvery, 3, 10, 0);
  const marginLineColor = sanitizeHex(rec.marginLineColor);
  const marginAnchor = sanitizeMarginAnchor(rec.marginAnchor);

  if (pattern) out.pattern = pattern;
  if (color) out.color = color;
  if (opacity !== undefined) out.opacity = opacity;
  if (gap !== undefined) out.gap = gap;
  if (weight !== undefined) out.weight = weight;
  if (majorEvery !== undefined) out.majorEvery = majorEvery;
  if (typeof rec.showMajorLines === "boolean") out.showMajorLines = rec.showMajorLines;
  if (typeof rec.showMarginLine === "boolean") out.showMarginLine = rec.showMarginLine;
  if (marginLineColor) out.marginLineColor = marginLineColor;
  if (marginAnchor) out.marginAnchor = marginAnchor;
  if (typeof rec.adaptiveZoomFade === "boolean") out.adaptiveZoomFade = rec.adaptiveZoomFade;
  if (typeof rec.syncSubCanvas === "boolean") out.syncSubCanvas = rec.syncSubCanvas;
  if (typeof rec.snapToBackdropGrid === "boolean") out.snapToBackdropGrid = rec.snapToBackdropGrid;

  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeSoftFxPrefs(raw: unknown): SoftFxPrefs | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: SoftFxPrefs = {};
  const profile = sanitizeFxProfile(rec.profile);
  const radiusScale = sanitizeRadiusScale(rec.radiusScale);
  const glassBlurPx = clampNum(rec.glassBlurPx, 0, 24, 0);
  const glassAlpha = clampNum(rec.glassAlpha, 0.65, 1.0, 2);
  const shadowDepth = sanitizeShadowDepth(rec.shadowDepth);
  const paperGrainOpacity = clampNum(rec.paperGrainOpacity, 0, 0.08, 3);
  const canvasVignette = clampNum(rec.canvasVignette, 0, 0.35, 2);
  const motionLevel = sanitizeMotionLevel(rec.motionLevel);

  if (profile) out.profile = profile;
  if (radiusScale) out.radiusScale = radiusScale;
  if (glassBlurPx !== undefined) out.glassBlurPx = glassBlurPx;
  if (glassAlpha !== undefined) out.glassAlpha = glassAlpha;
  if (shadowDepth) out.shadowDepth = shadowDepth;
  if (paperGrainOpacity !== undefined) out.paperGrainOpacity = paperGrainOpacity;
  if (canvasVignette !== undefined) out.canvasVignette = canvasVignette;
  if (typeof rec.selectionGlow === "boolean") out.selectionGlow = rec.selectionGlow;
  if (typeof rec.runHaloPulse === "boolean") out.runHaloPulse = rec.runHaloPulse;
  if (typeof rec.edgeFlowAnimation === "boolean") out.edgeFlowAnimation = rec.edgeFlowAnimation;
  if (motionLevel) out.motionLevel = motionLevel;
  if (typeof rec.autoDegradeLargeGraph === "boolean") out.autoDegradeLargeGraph = rec.autoDegradeLargeGraph;

  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeSavedProfiles(raw: unknown): SavedAppearanceProfile[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SavedAppearanceProfile[] = [];
  for (const item of raw.slice(0, MAX_SAVED_APPEARANCE_PROFILES)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim()) continue;
    if (typeof rec.name !== "string" || !rec.name.trim()) continue;
    if (!rec.snapshot || typeof rec.snapshot !== "object") continue;
    out.push({
      id: rec.id.trim().slice(0, 48),
      name: rec.name.trim().slice(0, 32),
      createdAt: typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : Date.now(),
      snapshot: rec.snapshot as Omit<ThemePrefs, "savedProfiles">,
    });
  }
  return out.length > 0 ? out : undefined;
}
