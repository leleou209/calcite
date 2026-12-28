/**
 * 内置色彩主题（7 套核心基线）、8 套「色彩 × 背格」联动个性套组、
 * 10 种画布背格目录（含 4 种淡化作业本模式）以及软特效性能档位。
 */
import type {
  BackdropPatternId,
  BackdropPrefs,
  FxProfileId,
  PaletteOverrides,
  SoftFxPrefs,
  ThemeColorScheme,
  ThemePreset,
  ThemePresetId,
  UiDensityId,
  UiDensityOption,
  UiStyleId,
  UiStyleOption,
} from "./schema.ts";

export const UI_STYLE_OPTIONS: readonly UiStyleOption[] = Object.freeze([
  {
    id: "studio",
    name: "柔和工作台",
    nameEn: "Studio",
    description: "圆润 12–14px 卡片与柔和层次阴影，日常编排均衡舒适（默认）",
    descriptionEn: "Rounded 12–14px cards with soft elevation shadows for balanced everyday editing (default)",
  },
  {
    id: "sharp",
    name: "极客紧凑",
    nameEn: "Sharp",
    description: "利落 5px 工程直角与紧致边框，ComfyUI / CAD 硬核工作台质感",
    descriptionEn: "Crisp 5px technical corners and tight borders inspired by ComfyUI / CAD workbenches",
  },
  {
    id: "glass",
    name: "通透明镜",
    nameEn: "Glass",
    description: "轻盈磨砂景深与半透明悬浮壳层，画布视野更通透",
    descriptionEn: "Light frosted translucency and floating chrome for a clearer view of the canvas",
  },
  {
    id: "editorial",
    name: "人文纸本",
    nameEn: "Editorial",
    description: "无阴影平坦纸面与柔和边框，适合长时间阅读、写作与思考",
    descriptionEn: "Flat paper-like surfaces with subtle borders and calm typography for long sessions",
  },
  {
    id: "brutalist",
    name: "反重力线框",
    nameEn: "Architectural",
    description: "高对比 6px 建筑级极细线框与零阴影纯平面结构",
    descriptionEn: "High-contrast 6px architectural hairlines with crisp zero-shadow planar geometry",
  },
]);

export const UI_DENSITY_OPTIONS: readonly UiDensityOption[] = Object.freeze([
  {
    id: "comfortable",
    name: "舒适",
    nameEn: "Comfortable",
    description: "标准留白与行高，阅读与交互轻松舒展（默认）",
    descriptionEn: "Standard padding and line height for relaxed reading and editing (default)",
  },
  {
    id: "compact",
    name: "紧凑",
    nameEn: "Compact",
    description: "收紧顶栏、面板与列表间距，同屏展示更多节点与信息",
    descriptionEn: "Tighter toolbar, panel, and list spacing to fit more nodes and details on screen",
  },
]);

export const DEFAULT_UI_STYLE: UiStyleId = "studio";
export const DEFAULT_UI_DENSITY: UiDensityId = "comfortable";
export const DEFAULT_THEME_PRESET_ID: ThemePresetId = "sky-blue";

export const THEME_PRESETS: readonly ThemePreset[] = Object.freeze([
  {
    id: "sky-blue",
    name: "晴空淡蓝",
    nameEn: "Sky Blue",
    description: "淡蓝画布配清晰点阵，与琥珀金运行光环形成高对比层次",
    descriptionEn: "Soft sky-blue canvas with crisp dot grid and high-contrast amber run halos",
    colorScheme: "light",
    canvasBg: "#EAF2FB",
    dotColor: "#8FAAC8",
    dotSize: 1.9,
    dotGap: 22,
    topbarBg: "#F4F8FD",
    surfaceBg: "#FFFFFF",
    surfaceSubtle: "#F3F7FC",
    borderColor: "#D3DFEE",
    borderStrong: "#B5C7DD",
    accentColor: "#2563EB",
    textPrimary: "#17171A",
    textSecondary: "#57534E",
    textMuted: "#8C857B",
  },
  {
    id: "warm-paper",
    name: "经典暖纸",
    nameEn: "Warm Paper",
    description: "温润纸张底色与米灰点阵，适合长时间阅读与写作",
    descriptionEn: "Warm editorial paper canvas with muted sand dots for long reading and writing sessions",
    colorScheme: "light",
    canvasBg: "#F2EFE6",
    dotColor: "#BCB39E",
    dotSize: 1.85,
    dotGap: 22,
    topbarBg: "#FBFAF5",
    surfaceBg: "#FFFFFF",
    surfaceSubtle: "#FAF8F2",
    borderColor: "#E4DEC9",
    borderStrong: "#CFC6B0",
    accentColor: "#D9A400",
    textPrimary: "#17171A",
    textSecondary: "#57534E",
    textMuted: "#8C857B",
  },
  {
    id: "cloud-gray",
    name: "极简云灰",
    nameEn: "Cloud Gray",
    description: "中性冷灰极简工作台，突出多媒体与图像创作本身",
    descriptionEn: "Neutral cool-gray studio canvas that keeps focus on media and visual output",
    colorScheme: "light",
    canvasBg: "#F2F4F8",
    dotColor: "#9BA7B8",
    dotSize: 1.85,
    dotGap: 22,
    topbarBg: "#F8F9FC",
    surfaceBg: "#FFFFFF",
    surfaceSubtle: "#F4F6FA",
    borderColor: "#DCE2EC",
    borderStrong: "#C1CBD9",
    accentColor: "#3B82F6",
    textPrimary: "#17171A",
    textSecondary: "#57534E",
    textMuted: "#8C857B",
  },
  {
    id: "mist-green",
    name: "护眼雾绿",
    nameEn: "Eye-Care Mist",
    description: "柔和薄荷雾绿画布，低疲劳、层次干净",
    descriptionEn: "Gentle sage-mist canvas designed for low eye strain and clean visual hierarchy",
    colorScheme: "light",
    canvasBg: "#ECF5F0",
    dotColor: "#8CB29E",
    dotSize: 1.85,
    dotGap: 22,
    topbarBg: "#F5FAF7",
    surfaceBg: "#FFFFFF",
    surfaceSubtle: "#F2F8F4",
    borderColor: "#D0E3D8",
    borderStrong: "#B2CFC0",
    accentColor: "#059669",
    textPrimary: "#17171A",
    textSecondary: "#57534E",
    textMuted: "#8C857B",
  },
  {
    id: "midnight-ink",
    name: "深邃夜幕",
    nameEn: "Midnight Ink",
    description: "深靛蓝暗色画布配柔和冷蓝点阵，高对比护眼夜间工作台",
    descriptionEn: "Deep indigo dark canvas with cool blue dots and high-contrast night readability",
    colorScheme: "dark",
    canvasBg: "#0F172A",
    dotColor: "#334155",
    dotSize: 1.9,
    dotGap: 22,
    topbarBg: "#111B2E",
    surfaceBg: "#182338",
    surfaceSubtle: "#1E293B",
    borderColor: "#2B3A55",
    borderStrong: "#3F5172",
    accentColor: "#38BDF8",
    textPrimary: "#F1F5F9",
    textSecondary: "#CBD5E1",
    textMuted: "#94A3B8",
  },
  {
    id: "comfy-graphite",
    name: "暗黑工坊",
    nameEn: "Comfy Graphite",
    description: "ComfyUI / Blender 风格石墨深灰画布与琥珀高亮，专注图像与复杂节点图",
    descriptionEn: "ComfyUI / Blender inspired graphite canvas with amber highlights for complex graphs",
    colorScheme: "dark",
    canvasBg: "#14161A",
    dotColor: "#343944",
    dotSize: 1.85,
    dotGap: 22,
    topbarBg: "#181B20",
    surfaceBg: "#1E2228",
    surfaceSubtle: "#252A32",
    borderColor: "#313742",
    borderStrong: "#475061",
    accentColor: "#F59E0B",
    textPrimary: "#F3F4F6",
    textSecondary: "#D1D5DB",
    textMuted: "#9CA3AF",
  },
  {
    id: "warm-obsidian",
    name: "暖夜黑曜",
    nameEn: "Warm Obsidian",
    description: "温润暖炭黑夜画布与低蓝光米白字体，深夜长时间编排不刺眼",
    descriptionEn: "Warm charcoal dark canvas with low-blue-light ivory text for late-night sessions",
    colorScheme: "dark",
    canvasBg: "#191714",
    dotColor: "#3E3830",
    dotSize: 1.85,
    dotGap: 22,
    topbarBg: "#1F1C18",
    surfaceBg: "#26221D",
    surfaceSubtle: "#2F2A24",
    borderColor: "#3F382F",
    borderStrong: "#564D40",
    accentColor: "#EAB308",
    textPrimary: "#F5F2EB",
    textSecondary: "#D6CFC2",
    textMuted: "#A89F8F",
  },
]);

export interface BackdropPatternSpec {
  id: BackdropPatternId;
  group: "notebook" | "classic" | "geometry";
  name: string;
  nameEn: string;
  description: string;
  descriptionEn: string;
  hasMajor: boolean;
  defaultGap: number;
  defaultWeight: number;
  /** 淡化后的默认不透明度（浅色 / 夜间） */
  defaultOpacityLight: number;
  defaultOpacityDark: number;
}

export const BACKDROP_CATALOG: readonly BackdropPatternSpec[] = Object.freeze([
  {
    id: "dots",
    group: "classic",
    name: "方解石点阵",
    nameEn: "Calcite Dots",
    description: "方解石原生点阵渲染，清爽不抢戏（默认）",
    descriptionEn: "Native Calcite dot grid renderer for crisp everyday layout (default)",
    hasMajor: false,
    defaultGap: 22,
    defaultWeight: 1.9,
    defaultOpacityLight: 1.0,
    defaultOpacityDark: 1.0,
  },
  {
    id: "notebook-ruled",
    group: "notebook",
    name: "横线作业本",
    nameEn: "Ruled Notebook",
    description: "极淡等距水平横线，纯粹清爽的横格练习本手感",
    descriptionEn: "Soft seamless horizontal rules for clean ruled-notebook clarity",
    hasMajor: false,
    defaultGap: 28,
    defaultWeight: 1.0,
    defaultOpacityLight: 0.44,
    defaultOpacityDark: 0.24,
  },
  {
    id: "notebook-grid",
    group: "notebook",
    name: "数学方格本",
    nameEn: "Math Graph Book",
    description: "1× 轻细方格 + 每 5 格柔和大方格，兼顾纸感与对齐",
    descriptionEn: "Subtle 1x minor squares with 5x major grid lines for crisp alignment",
    hasMajor: true,
    defaultGap: 22,
    defaultWeight: 0.9,
    defaultOpacityLight: 0.42,
    defaultOpacityDark: 0.22,
  },
  {
    id: "notebook-composition",
    group: "notebook",
    name: "作文稿纸格",
    nameEn: "Composition Grid",
    description: "逐格淡方框 + 行间窄留白带，温润中文稿纸手感",
    descriptionEn: "Cell-by-cell writing squares with slim horizontal breathing bands",
    hasMajor: false,
    defaultGap: 28,
    defaultWeight: 0.9,
    defaultOpacityLight: 0.38,
    defaultOpacityDark: 0.20,
  },
  {
    id: "notebook-cornell",
    group: "notebook",
    name: "手账点线本",
    nameEn: "Dotted Rule Journal",
    description: "柔点阵搭配极轻水平引导虚线，轻量纸本手账手感",
    descriptionEn: "Gentle dot matrix paired with whisper-soft dashed guide lines",
    hasMajor: false,
    defaultGap: 24,
    defaultWeight: 1.1,
    defaultOpacityLight: 0.46,
    defaultOpacityDark: 0.26,
  },
  {
    id: "cross",
    group: "classic",
    name: "十字准星",
    nameEn: "Crosshairs",
    description: "交点极轻小 + 号，比实线透气、比圆点更具坐标感",
    descriptionEn: "Airy + markers at grid intersections for subtle precision",
    hasMajor: false,
    defaultGap: 26,
    defaultWeight: 1.1,
    defaultOpacityLight: 0.48,
    defaultOpacityDark: 0.34,
  },
  {
    id: "blueprint",
    group: "classic",
    name: "工程蓝图",
    nameEn: "Blueprint CAD",
    description: "1×/5× 毫米双层坐标网 + 交点微刻度，硬核制图气质",
    descriptionEn: "Dual-scale technical blueprint grid with corner micro ticks",
    hasMajor: true,
    defaultGap: 22,
    defaultWeight: 0.9,
    defaultOpacityLight: 0.38,
    defaultOpacityDark: 0.22,
  },
  {
    id: "isometric",
    group: "geometry",
    name: "等轴测 30°",
    nameEn: "Isometric 30°",
    description: "三向 60°/120° 淡轴测网格，适合立体空间感编排",
    descriptionEn: "Tri-directional isometric lattice for spatial flow layouts",
    hasMajor: false,
    defaultGap: 28,
    defaultWeight: 0.9,
    defaultOpacityLight: 0.34,
    defaultOpacityDark: 0.20,
  },
  {
    id: "hex",
    group: "geometry",
    name: "方解石蜂窝",
    nameEn: "Calcite Hex",
    description: "极淡六边形矿物晶格，呼应方解石晶体品牌质感",
    descriptionEn: "Whisper-soft hexagonal crystal lattice inspired by Calcite",
    hasMajor: false,
    defaultGap: 30,
    defaultWeight: 0.9,
    defaultOpacityLight: 0.34,
    defaultOpacityDark: 0.20,
  },
  {
    id: "blank",
    group: "geometry",
    name: "纯净无格",
    nameEn: "Clean Blank",
    description: "无任何背格线条，零干扰聚焦多媒体与超大型图",
    descriptionEn: "Pure distraction-free canvas with no grid lines",
    hasMajor: false,
    defaultGap: 22,
    defaultWeight: 1.0,
    defaultOpacityLight: 0.0,
    defaultOpacityDark: 0.0,
  },
]);

export interface PersonalityPack {
  id: string;
  name: string;
  nameEn: string;
  subtitle: string;
  subtitleEn: string;
  colorScheme: ThemeColorScheme;
  presetId: ThemePresetId;
  uiStyle: UiStyleId;
  palette?: PaletteOverrides;
  backdrop: BackdropPrefs;
  fx?: SoftFxPrefs;
}

/**
 * 8 套「色彩 × 背格」联动个性版本：
 * 背格默认颜色与透明度全部做了柔化淡化处理，确保主体节点始终是视觉焦点。
 */
export const PERSONALITY_PACKS: readonly PersonalityPack[] = Object.freeze([
  {
    id: "sky-dots",
    name: "晴空淡蓝 · 经典点阵",
    nameEn: "Sky Blue · Calcite Dots",
    subtitle: "原生清爽淡蓝点阵（默认基线）",
    subtitleEn: "Signature sky-blue canvas with native Calcite dots",
    colorScheme: "light",
    presetId: "sky-blue",
    uiStyle: "studio",
    backdrop: { pattern: "dots", gap: 22, weight: 1.9, opacity: 1.0 },
    fx: { paperGrainOpacity: 0.02, canvasVignette: 0.03 },
  },
  {
    id: "warm-notebook",
    name: "经典暖纸 · 横线作业本",
    nameEn: "Warm Paper · Ruled Notebook",
    subtitle: "温润纸面 + 极淡等距横线",
    subtitleEn: "Warm paper with whisper-soft horizontal rules",
    colorScheme: "light",
    presetId: "warm-paper",
    uiStyle: "studio",
    backdrop: {
      pattern: "notebook-ruled",
      color: "#A3B4C6",
      opacity: 0.44,
      gap: 28,
      weight: 1.0,
    },
    fx: { paperGrainOpacity: 0.035, canvasVignette: 0.06 },
  },
  {
    id: "mist-math",
    name: "护眼雾绿 · 数学方格本",
    nameEn: "Mist Green · Math Graph",
    subtitle: "薄荷护眼底 + 淡 1×/5× 数学格",
    subtitleEn: "Gentle sage paper with soft 1x/5x graph lines",
    colorScheme: "light",
    presetId: "mist-green",
    uiStyle: "studio",
    backdrop: {
      pattern: "notebook-grid",
      color: "#8BB09C",
      opacity: 0.40,
      gap: 22,
      weight: 0.9,
      showMajorLines: true,
    },
    fx: { paperGrainOpacity: 0.025, canvasVignette: 0.04 },
  },
  {
    id: "draft-composition",
    name: "怀旧稿纸 · 作文方格本",
    nameEn: "Ivory Draft · Composition Grid",
    subtitle: "米黄稿纸 + 极淡青绿作文格",
    subtitleEn: "Ivory manuscript paper with soft composition squares",
    colorScheme: "light",
    presetId: "warm-paper",
    uiStyle: "studio",
    palette: {
      canvasBg: "#F7F3E6",
      topbarBg: "#FCF9F0",
      surfaceBg: "#FFFDF9",
      accentColor: "#B45309",
    },
    backdrop: {
      pattern: "notebook-composition",
      color: "#7AA88D",
      opacity: 0.36,
      gap: 28,
      weight: 0.9,
    },
    fx: { paperGrainOpacity: 0.04, canvasVignette: 0.07 },
  },
  {
    id: "cloud-cornell",
    name: "极简云灰 · 手账点线本",
    nameEn: "Cloud Gray · Dotted Journal",
    subtitle: "冷灰通透壳层 + 柔点虚线手账",
    subtitleEn: "Cool neutral glass shell with dotted rule journal",
    colorScheme: "light",
    presetId: "cloud-gray",
    uiStyle: "glass",
    backdrop: {
      pattern: "notebook-cornell",
      color: "#9AA7B8",
      opacity: 0.44,
      gap: 24,
      weight: 1.1,
    },
    fx: { glassBlurPx: 14, glassAlpha: 0.76, paperGrainOpacity: 0.01, canvasVignette: 0.03 },
  },
  {
    id: "midnight-blueprint",
    name: "深邃夜幕 · 工程蓝图",
    nameEn: "Midnight Ink · Blueprint",
    subtitle: "深靛蓝夜底 + 淡冰蓝双层坐标网",
    subtitleEn: "Deep indigo night deck with whisper-soft blueprint grid",
    colorScheme: "dark",
    presetId: "midnight-ink",
    uiStyle: "sharp",
    backdrop: {
      pattern: "blueprint",
      color: "#4EA8D9",
      opacity: 0.20,
      gap: 22,
      weight: 0.9,
      showMajorLines: true,
    },
    fx: { paperGrainOpacity: 0, canvasVignette: 0.18 },
  },
  {
    id: "graphite-cross",
    name: "暗黑工坊 · 极客十字",
    nameEn: "Graphite · CAD Crosshairs",
    subtitle: "石墨深灰 + 低调交点十字准星",
    subtitleEn: "Graphite studio with subtle crosshair intersections",
    colorScheme: "dark",
    presetId: "comfy-graphite",
    uiStyle: "sharp",
    backdrop: {
      pattern: "cross",
      color: "#5C6678",
      opacity: 0.34,
      gap: 26,
      weight: 1.1,
    },
    fx: { paperGrainOpacity: 0.005, canvasVignette: 0.20 },
  },
  {
    id: "obsidian-hex",
    name: "暖夜黑曜 · 方解石晶格",
    nameEn: "Warm Obsidian · Calcite Hex",
    subtitle: "暖炭黑 + 极淡暗金六边形晶格",
    subtitleEn: "Warm obsidian night canvas with faint gold crystal hex",
    colorScheme: "dark",
    presetId: "warm-obsidian",
    uiStyle: "glass",
    backdrop: {
      pattern: "hex",
      color: "#9E8A63",
      opacity: 0.18,
      gap: 30,
      weight: 0.9,
    },
    fx: { glassBlurPx: 14, glassAlpha: 0.74, paperGrainOpacity: 0.015, canvasVignette: 0.22 },
  },
]);

export interface FxProfileSpec {
  id: Exclude<FxProfileId, "custom">;
  name: string;
  nameEn: string;
  description: string;
  descriptionEn: string;
  patch: (dark: boolean, uiStyle: UiStyleId) => SoftFxPrefs;
}

export const FX_PROFILES: readonly FxProfileSpec[] = Object.freeze<FxProfileSpec[]>([
  {
    id: "full",
    name: "完整特效",
    nameEn: "Full FX",
    description: "保留全部光环、流光边、阴影与材质细节（默认）",
    descriptionEn: "All halos, flowing edges, shadows, and surface textures enabled (default)",
    patch: (dark: boolean, uiStyle: UiStyleId): SoftFxPrefs => ({
      profile: "full",
      glassBlurPx: uiStyle === "glass" ? 14 : 0,
      glassAlpha: uiStyle === "glass" ? (dark ? 0.74 : 0.76) : 0.96,
      shadowDepth:
        uiStyle === "sharp" || uiStyle === "editorial" || uiStyle === "brutalist"
          ? "none"
          : uiStyle === "glass"
            ? "elevated"
            : "soft",
      paperGrainOpacity: dark ? 0.01 : 0.025,
      canvasVignette: dark ? 0.16 : 0.04,
      selectionGlow: true,
      runHaloPulse: true,
      edgeFlowAnimation: true,
      motionLevel: "full",
    }),
  },
  {
    id: "balanced",
    name: "轻盈均衡",
    nameEn: "Balanced",
    description: "保留核心状态反馈，降低模糊半径并关闭纸张颗粒",
    descriptionEn: "Keeps core status glow while reducing blur and disabling noise grain",
    patch: (dark: boolean, uiStyle: UiStyleId): SoftFxPrefs => ({
      profile: "balanced",
      glassBlurPx: uiStyle === "glass" ? 8 : 0,
      glassAlpha: uiStyle === "glass" ? 0.84 : 0.98,
      shadowDepth:
        uiStyle === "sharp" || uiStyle === "editorial" || uiStyle === "brutalist" ? "none" : "soft",
      paperGrainOpacity: 0,
      canvasVignette: dark ? 0.08 : 0,
      selectionGlow: true,
      runHaloPulse: true,
      edgeFlowAnimation: false,
      motionLevel: "snappy",
    }),
  },
  {
    id: "performance",
    name: "极速省电",
    nameEn: "Performance",
    description: "关闭全部模糊、颗粒、暗角与循环动画，核显超大画布最流畅",
    descriptionEn: "Disables blur, grain, vignette, and looping animations for peak frame rate",
    patch: (): SoftFxPrefs => ({
      profile: "performance",
      glassBlurPx: 0,
      glassAlpha: 1,
      shadowDepth: "none",
      paperGrainOpacity: 0,
      canvasVignette: 0,
      selectionGlow: false,
      runHaloPulse: false,
      edgeFlowAnimation: false,
      motionLevel: "reduced",
    }),
  },
]);

export function getThemePreset(id: string | undefined | null): ThemePreset {
  return THEME_PRESETS.find((p) => p.id === id) ?? THEME_PRESETS[0]!;
}

export function getBackdropSpec(id: BackdropPatternId | string | undefined | null): BackdropPatternSpec {
  return BACKDROP_CATALOG.find((item) => item.id === id) ?? BACKDROP_CATALOG[0]!;
}

export function getPersonalityPack(id: string | undefined | null): PersonalityPack | undefined {
  if (!id) return undefined;
  return PERSONALITY_PACKS.find((p) => p.id === id);
}
