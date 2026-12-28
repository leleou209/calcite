/**
 * 模型设置扩展偏好与持久化（零第三方依赖，可被 Node 原生单测直接导入）：
 * 1. 一般模型管理：单模型自定义请求头、思考等级覆写、能力水平标注、自定义分类标签与排序权重；
 * 2. 特殊模型管理：绘画 / 音乐 / 3D 生成 / 语音与识别 四大分类目录、本地模型导入与专属默认参数。
 */
import type { ModelCatalogItem } from "../types.ts";
import { inferModelModality } from "./model-classification.ts";
import { compareModelsByClassification, type ModelClassMap } from "./model-class-view.ts";

export type ModelSettingsSubpage = "general-models" | "providers" | "special-models";

export type ModelTierLevel = "unclassified" | "flagship" | "balanced" | "fast" | "reasoning";

export interface ModelHeaderEntry {
  key: string;
  value: string;
}

export interface GeneralModelMeta {
  /** 模型水平档位：旗舰 / 主力 / 高速 / 推理 / 未分类。 */
  tier: ModelTierLevel;
  /** 分类标签，如 ["编程", "长文本", "视觉"]。 */
  tags: string[];
  /** 排序权重（数值越小越靠前，默认 1000）。 */
  sortOrder: number;
  /** 单模型默认思考等级覆写（inherit 表示跟随全局）。 */
  thinkingOverride: "inherit" | "off" | "low" | "medium" | "high";
  /** 自定义请求头（如 X-Title / HTTP-Referer / 组织路由头）。 */
  headers: ModelHeaderEntry[];
  updatedAt: number;
}

export type SpecialModelCategory = "image" | "music" | "3d" | "audio";

export interface SpecialModelParams {
  // 绘画模型
  aspectRatio?: string;
  steps?: number;
  quality?: "standard" | "hd" | "ultra";
  maxImages?: number;
  // 音乐模型
  durationSec?: number;
  instrumental?: boolean;
  audioFormat?: "mp3" | "wav" | "flac";
  stylePrefix?: string;
  // 3D 生成
  meshFormat?: "glb" | "obj" | "fbx";
  polyCount?: "low" | "medium" | "high";
  pbrTextures?: boolean;
  // 语音与识别
  voice?: string;
  language?: string;
  speed?: number;
  timestamps?: boolean;
  // 通用载入配置
  timeoutSec?: number;
}

export interface SpecialModelEntry {
  /** 唯一标识：`<providerId>::<modelId>` 或 `local::<slug>`。 */
  key: string;
  id: string;
  name: string;
  category: SpecialModelCategory;
  providerId: string;
  providerName: string;
  source: "cloud" | "local" | "recommended";
  enabled: boolean;
  endpointUrl?: string;
  localPath?: string;
  descriptionZh?: string;
  descriptionEn?: string;
  params: SpecialModelParams;
}

export interface ModelSettingsPrefsSnapshot {
  schemaVersion: 1;
  activeSubpage: ModelSettingsSubpage;
  generalMeta: Record<string, GeneralModelMeta>;
  customSpecialModels: SpecialModelEntry[];
  specialOverrides: Record<string, { enabled?: boolean; params?: SpecialModelParams; providerId?: string }>;
  /** 手动覆写模型归属：将未自动识别的模型标为特殊模型，或将误判的特殊模型移回一般模型（"general"）。 */
  categoryOverrides: Record<string, SpecialModelCategory | "general">;
}

const STORAGE_KEY = "calcite.modelSettingsPrefs.v1";

export const MODEL_TIER_OPTIONS: ReadonlyArray<{
  value: ModelTierLevel;
  labelZh: string;
  labelEn: string;
  tagClass: string;
}> = [
  { value: "flagship", labelZh: "旗舰主力 (S)", labelEn: "Flagship (S)", tagClass: "yellow" },
  { value: "reasoning", labelZh: "深度推理 (R)", labelEn: "Reasoning (R)", tagClass: "yellow" },
  { value: "balanced", labelZh: "均衡主力 (A)", labelEn: "Balanced (A)", tagClass: "green" },
  { value: "fast", labelZh: "高速轻量 (F)", labelEn: "Fast / Lite (F)", tagClass: "" },
  { value: "unclassified", labelZh: "未分级", labelEn: "Unclassified", tagClass: "" },
];

export const PRESET_MODEL_TAGS: ReadonlyArray<{ zh: string; en: string }> = [
  { zh: "编程", en: "Coding" },
  { zh: "架构规划", en: "Planning" },
  { zh: "视觉多模态", en: "Vision" },
  { zh: "长上下文", en: "Long Context" },
  { zh: "写作润色", en: "Writing" },
  { zh: "高性价比", en: "Cost-Effective" },
];

export const SPECIAL_CATEGORY_META: ReadonlyArray<{
  id: SpecialModelCategory;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}> = [
  {
    id: "image",
    labelZh: "绘画模型",
    labelEn: "Image Gen",
    descZh: "文生图、图生图、局部重绘与风格控制模型",
    descEn: "Text-to-image, image-to-image, and visual generation models",
  },
  {
    id: "music",
    labelZh: "音乐模型",
    labelEn: "Music Gen",
    descZh: "人声歌曲、配乐与伴奏生成模型",
    descEn: "Song, BGM, and instrumental generation models",
  },
  {
    id: "3d",
    labelZh: "3D 生成",
    labelEn: "3D Gen",
    descZh: "文生 3D / 图生 3D 网格与 PBR 材质生成模型",
    descEn: "Text/image-to-3D mesh and PBR texture generation models",
  },
  {
    id: "audio",
    labelZh: "语音与识别",
    labelEn: "Speech & ASR",
    descZh: "语音合成 (TTS)、语音克隆与语音转文字 (ASR)",
    descEn: "Text-to-speech (TTS), voice cloning, and speech recognition (ASR)",
  },
];

export function defaultGeneralModelMeta(): GeneralModelMeta {
  return {
    tier: "unclassified",
    tags: [],
    sortOrder: 1000,
    thinkingOverride: "inherit",
    headers: [],
    updatedAt: 0,
  };
}

export function defaultParamsForCategory(category: SpecialModelCategory): SpecialModelParams {
  switch (category) {
    case "image":
      return { aspectRatio: "1:1", steps: 28, quality: "hd", maxImages: 1, timeoutSec: 120 };
    case "music":
      return { durationSec: 60, instrumental: false, audioFormat: "mp3", stylePrefix: "", timeoutSec: 180 };
    case "3d":
      return { meshFormat: "glb", polyCount: "medium", pbrTextures: true, timeoutSec: 240 };
    case "audio":
      return { voice: "alloy", language: "zh-CN", speed: 1.0, timestamps: true, timeoutSec: 90 };
  }
}

export function modelMetaKey(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`;
}

export const SPECIAL_CATEGORY_BADGE: Readonly<
  Record<SpecialModelCategory, { shortZh: string; shortEn: string; fullZh: string; fullEn: string }>
> = {
  image: { shortZh: "绘画", shortEn: "Image", fullZh: "绘画模型", fullEn: "Image Gen" },
  music: { shortZh: "音乐", shortEn: "Music", fullZh: "音乐模型", fullEn: "Music Gen" },
  "3d": { shortZh: "3D", shortEn: "3D", fullZh: "3D 生成", fullEn: "3D Gen" },
  audio: { shortZh: "语音", shortEn: "Speech", fullZh: "语音与识别", fullEn: "Speech & ASR" },
};

/** 启发式识别模型目录中归属特殊模态（绘画 / 音乐 / 3D / 语音）的模型（与 daemon 同一份识别规则，见 model-classification.ts）。 */
export function inferSpecialModelCategory(modelId: string, modelName = ""): SpecialModelCategory | null {
  const modality = inferModelModality(modelId, modelName);
  return modality === "image" || modality === "music" || modality === "3d" || modality === "audio" ? modality : null;
}
/** 结合用户手动覆写与自动启发式，解析某模型是否属于特殊模态分类。 */
export function resolveModelSpecialCategory(
  providerId: string,
  modelId: string,
  modelName = "",
  prefs?: Pick<ModelSettingsPrefsSnapshot, "categoryOverrides"> | null,
): SpecialModelCategory | null {
  const override = prefs?.categoryOverrides?.[modelMetaKey(providerId, modelId)];
  if (override === "general") return null;
  if (override === "image" || override === "music" || override === "3d" || override === "audio") {
    return override;
  }
  return inferSpecialModelCategory(modelId, modelName);
}

/** 内置主流特殊模型推荐目录（即便尚未导入本地模型，也提供完整分类模板与默认参数）。 */
export const BUILTIN_SPECIAL_MODEL_SEEDS: ReadonlyArray<Omit<SpecialModelEntry, "params">> = [
  {
    key: "google::imagen-4.0-generate-001",
    id: "imagen-4.0-generate-001",
    name: "Google Imagen 4",
    category: "image",
    providerId: "google",
    providerName: "Google",
    source: "recommended",
    enabled: false,
    descriptionZh: "Google 高保真文生图与精准文字排版绘画模型",
    descriptionEn: "High-fidelity Google text-to-image model with crisp typography",
  },
  {
    key: "openai::gpt-image-1",
    id: "gpt-image-1",
    name: "OpenAI GPT Image 1",
    category: "image",
    providerId: "openai",
    providerName: "OpenAI",
    source: "recommended",
    enabled: false,
    descriptionZh: "原生多模态理解与精确指令遵循图像生成模型",
    descriptionEn: "Multimodal native image generation and editing model",
  },
  {
    key: "siliconflow::black-forest-labs/FLUX.1-dev",
    id: "black-forest-labs/FLUX.1-dev",
    name: "FLUX.1 Dev",
    category: "image",
    providerId: "siliconflow",
    providerName: "SiliconFlow",
    source: "recommended",
    enabled: false,
    descriptionZh: "开源旗舰扩散绘画模型，兼顾构图与写实质感",
    descriptionEn: "Open-weights flagship diffusion image model",
  },
  {
    key: "google::lyria-2",
    id: "lyria-2",
    name: "Google Lyria 2",
    category: "music",
    providerId: "google",
    providerName: "Google",
    source: "recommended",
    enabled: false,
    descriptionZh: "高质量器乐配乐与音乐片段生成模型",
    descriptionEn: "High-fidelity instrumental and soundtrack generation model",
  },
  {
    key: "custom-music::suno-v4",
    id: "suno-v4",
    name: "Suno v4 (API Relay)",
    category: "music",
    providerId: "custom-music",
    providerName: "Music Relay",
    source: "recommended",
    enabled: false,
    descriptionZh: "支持词曲人声完整歌曲生成（可配兼容中转）",
    descriptionEn: "Full vocal & lyrics song generation via compatible relay",
  },
  {
    key: "custom-3d::tripo-v2.5",
    id: "tripo-v2.5",
    name: "Tripo3D v2.5",
    category: "3d",
    providerId: "custom-3d",
    providerName: "Tripo3D",
    source: "recommended",
    enabled: false,
    descriptionZh: "图生 3D / 文生 3D 模型，直接导出 PBR GLB 网格",
    descriptionEn: "Image/text-to-3D mesh generator exporting PBR GLB assets",
  },
  {
    key: "custom-3d::hunyuan3d-2",
    id: "hunyuan3d-2",
    name: "Hunyuan3D 2.0",
    category: "3d",
    providerId: "custom-3d",
    providerName: "Hunyuan3D",
    source: "recommended",
    enabled: false,
    descriptionZh: "高几何精度开源 3D 生成模型（支持本地部署）",
    descriptionEn: "High-detail open 3D mesh & texture generation (local-ready)",
  },
  {
    key: "openai::gpt-4o-transcribe",
    id: "gpt-4o-transcribe",
    name: "GPT-4o Transcribe (ASR)",
    category: "audio",
    providerId: "openai",
    providerName: "OpenAI",
    source: "recommended",
    enabled: false,
    descriptionZh: "高精度多语种语音转文字与时间戳识别",
    descriptionEn: "High-accuracy multilingual speech-to-text transcription",
  },
  {
    key: "openai::gpt-4o-mini-tts",
    id: "gpt-4o-mini-tts",
    name: "GPT-4o mini TTS",
    category: "audio",
    providerId: "openai",
    providerName: "OpenAI",
    source: "recommended",
    enabled: false,
    descriptionZh: "可控语气与多音色自然语音合成模型",
    descriptionEn: "Expressive controllable text-to-speech synthesis",
  },
];

export function defaultModelSettingsPrefs(): ModelSettingsPrefsSnapshot {
  return {
    schemaVersion: 1,
    activeSubpage: "general-models",
    generalMeta: {},
    customSpecialModels: [],
    specialOverrides: {},
    categoryOverrides: {},
  };
}

export function readModelSettingsPrefs(): ModelSettingsPrefsSnapshot {
  if (typeof window === "undefined" || !window.localStorage) {
    return defaultModelSettingsPrefs();
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultModelSettingsPrefs();
    const parsed = JSON.parse(raw) as Partial<ModelSettingsPrefsSnapshot>;
    const sub = parsed.activeSubpage;
    const activeSubpage: ModelSettingsSubpage =
      sub === "general-models" || sub === "providers" || sub === "special-models" ? sub : "general-models";
    return {
      schemaVersion: 1,
      activeSubpage,
      generalMeta: parsed.generalMeta && typeof parsed.generalMeta === "object" ? parsed.generalMeta : {},
      customSpecialModels: Array.isArray(parsed.customSpecialModels) ? parsed.customSpecialModels : [],
      specialOverrides: parsed.specialOverrides && typeof parsed.specialOverrides === "object" ? parsed.specialOverrides : {},
      categoryOverrides: parsed.categoryOverrides && typeof parsed.categoryOverrides === "object" ? parsed.categoryOverrides : {},
    };
  } catch {
    return defaultModelSettingsPrefs();
  }
}

export function writeModelSettingsPrefs(next: ModelSettingsPrefsSnapshot): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch (err) {
    console.debug("[model-settings-prefs] persist prefs failed:", err);
  }
}

/**
 * 按用户标注的 sortOrder + 模型水平档位对模型列表进行稳定排序。
 * 传入 classMap（自动分类）时改用“推荐 > 当前 > 预览 > 较旧 > 已弃用 → 档位 → 世代新”的分类感知排序，
 * 用户手动档位仍优先于自动识别；未传 classMap 保持旧行为（仅按手动标注）。
 */
export function sortModelsByPrefs<T extends { providerId: string; id: string; name: string }>(
  list: readonly T[],
  metaMap: Readonly<Record<string, GeneralModelMeta>>,
  classMap?: ModelClassMap,
): T[] {
  if (classMap) {
    return [...list].sort((a, b) =>
      compareModelsByClassification(a, b, classMap, {
        sortOrder: (m) => metaMap[modelMetaKey(m.providerId, m.id)]?.sortOrder,
        tier: (m) => metaMap[modelMetaKey(m.providerId, m.id)]?.tier,
      }),
    );
  }
  const tierRank: Record<ModelTierLevel, number> = {
    flagship: 1,
    reasoning: 2,
    balanced: 3,
    fast: 4,
    unclassified: 5,
  };
  return [...list].sort((a, b) => {
    const ma = metaMap[modelMetaKey(a.providerId, a.id)];
    const mb = metaMap[modelMetaKey(b.providerId, b.id)];
    const oa = ma?.sortOrder ?? 1000;
    const ob = mb?.sortOrder ?? 1000;
    if (oa !== ob) return oa - ob;
    const ta = tierRank[ma?.tier ?? "unclassified"];
    const tb = tierRank[mb?.tier ?? "unclassified"];
    if (ta !== tb) return ta - tb;
    return a.name.localeCompare(b.name);
  });
}

/** 合并目录探测到的云端特殊模型 + 推荐种子 + 用户导入的本地/自定义特殊模型。 */
export function mergeSpecialModelsCatalog(
  catalogModels: readonly ModelCatalogItem[],
  providerNameMap: Readonly<Record<string, string>>,
  prefs: ModelSettingsPrefsSnapshot,
): SpecialModelEntry[] {
  const byKey = new Map<string, SpecialModelEntry>();

  // 1. 先合并当前运行态目录中识别出的特殊模态模型（尊重用户手动归属覆写）
  for (const m of catalogModels) {
    const cat = resolveModelSpecialCategory(m.providerId, m.id, m.name, prefs);
    if (!cat) continue;
    const key = modelMetaKey(m.providerId, m.id);
    const ov = prefs.specialOverrides[key];
    byKey.set(key, {
      key,
      id: m.id,
      name: m.name,
      category: cat,
      providerId: ov?.providerId ?? m.providerId,
      providerName: providerNameMap[ov?.providerId ?? m.providerId] ?? m.providerId,
      source: "cloud",
      enabled: ov?.enabled ?? (m.configured && m.loaded !== false),
      params: { ...defaultParamsForCategory(cat), ...(ov?.params ?? {}) },
    });
  }

  // 2. 补充推荐目录（不覆盖已存在的云端真实模型）
  for (const seed of BUILTIN_SPECIAL_MODEL_SEEDS) {
    if (byKey.has(seed.key)) continue;
    const ov = prefs.specialOverrides[seed.key];
    byKey.set(seed.key, {
      ...seed,
      providerId: ov?.providerId ?? seed.providerId,
      providerName: providerNameMap[ov?.providerId ?? seed.providerId] ?? seed.providerName,
      enabled: ov?.enabled ?? seed.enabled,
      params: { ...defaultParamsForCategory(seed.category), ...(ov?.params ?? {}) },
    });
  }

  // 3. 合并用户手动导入的本地/自定义特殊模型
  for (const custom of prefs.customSpecialModels) {
    const ov = prefs.specialOverrides[custom.key];
    byKey.set(custom.key, {
      ...custom,
      providerId: ov?.providerId ?? custom.providerId,
      providerName: providerNameMap[ov?.providerId ?? custom.providerId] ?? custom.providerName,
      enabled: ov?.enabled ?? custom.enabled,
      params: { ...defaultParamsForCategory(custom.category), ...custom.params, ...(ov?.params ?? {}) },
    });
  }

  return [...byKey.values()];
}
