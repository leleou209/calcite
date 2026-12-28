/**
 * 模型分类的“展示 + 排序”层：把 daemon 写入的 `item.classification`（缺失时前端用同一算法兜底）
 * 与用户在设置页的手动标注合并，得到每个模型最终展示给人看、也给排序用的结论。
 * 纯函数，零 React 依赖，可被 Node 原生单测直接导入。
 */
import type { ModelCatalogItem } from "../types.ts";
import {
  MODEL_AUTO_TAG_LABEL_EN,
  MODEL_AUTO_TAG_LABEL_ZH,
  MODEL_MODALITY_LABEL_EN,
  MODEL_MODALITY_LABEL_ZH,
  MODEL_STATUS_LABEL_EN,
  MODEL_STATUS_LABEL_ZH,
  MODEL_TIER_LABEL_EN,
  MODEL_TIER_LABEL_ZH,
  classifyModelCatalog,
  type ModelClassificationView,
  type ModelStatus,
  type ModelTier,
} from "./model-classification.ts";

export type ModelClassMap = ReadonlyMap<string, ModelClassificationView>;

export function modelClassKey(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`;
}

/**
 * 为整张模型目录建立 `providerId::modelId → 分类` 映射：优先用 daemon 下发的 classification，
 * 缺失的（Demo / 旧版 daemon）由前端用同一算法在“整张目录”上补算，保证世代对比的宇宙一致。
 */
export function buildModelClassMap(models: readonly ModelCatalogItem[]): ModelClassMap {
  const map = new Map<string, ModelClassificationView>();
  const missing = models.some((m) => m.classification === undefined);
  const computed = missing ? classifyModelCatalog(models) : [];
  for (const item of models) {
    const view = item.classification ?? computed.find((c) => c.providerId === item.providerId && c.id === item.id)?.classification;
    if (view) map.set(modelClassKey(item.providerId, item.id), view);
  }
  return map;
}

const STATUS_RANK: Record<ModelStatus, number> = { recommended: 0, current: 1, preview: 2, legacy: 3, deprecated: 4 };
const TIER_RANK: Record<ModelTier, number> = { flagship: 0, reasoning: 1, balanced: 2, fast: 3, unclassified: 4 };

export function modelStatusRank(status: ModelStatus | undefined): number {
  return status === undefined ? 1 : STATUS_RANK[status];
}

export function modelTierRank(tier: ModelTier | undefined): number {
  return tier === undefined ? 4 : TIER_RANK[tier];
}

/** 用户手动档位优先；手动为「未分级 / 沿用自动识别」时采用自动识别。 */
export function effectiveTier(auto: ModelTier | undefined, manual: string | undefined): { tier: ModelTier; source: "manual" | "auto" } {
  if (manual && manual !== "unclassified" && manual in TIER_RANK) return { tier: manual as ModelTier, source: "manual" };
  return { tier: auto ?? "unclassified", source: "auto" };
}

export function isLegacyStatus(status: ModelStatus | undefined): boolean {
  return status === "legacy" || status === "deprecated";
}

export type ModelClassFilter = "all" | "recommended" | "flagship" | "reasoning" | "balanced" | "fast" | "legacy";

export const MODEL_CLASS_FILTERS: ReadonlyArray<{ id: ModelClassFilter; zh: string; en: string }> = [
  { id: "all", zh: "全部", en: "All" },
  { id: "recommended", zh: "推荐", en: "Recommended" },
  { id: "flagship", zh: "旗舰", en: "Flagship" },
  { id: "reasoning", zh: "推理", en: "Reasoning" },
  { id: "balanced", zh: "均衡", en: "Balanced" },
  { id: "fast", zh: "高速", en: "Fast" },
  { id: "legacy", zh: "较旧 / 不建议", en: "Legacy / Retired" },
];

export function matchesModelClassFilter(
  filter: ModelClassFilter,
  view: ModelClassificationView | undefined,
  manualTier?: string,
): boolean {
  if (filter === "all") return true;
  if (filter === "recommended") return view?.status === "recommended";
  if (filter === "legacy") return isLegacyStatus(view?.status);
  return effectiveTier(view?.tier, manualTier).tier === filter;
}

/** 各过滤项的计数（用于芯片上的数字）。 */
export function countModelClassFilters<T extends { providerId: string; id: string }>(
  items: readonly T[],
  classMap: ModelClassMap,
  manualTierOf?: (item: T) => string | undefined,
): Record<ModelClassFilter, number> {
  const counts: Record<ModelClassFilter, number> = { all: items.length, recommended: 0, flagship: 0, reasoning: 0, balanced: 0, fast: 0, legacy: 0 };
  for (const item of items) {
    const view = classMap.get(modelClassKey(item.providerId, item.id));
    if (view?.status === "recommended") counts.recommended += 1;
    if (isLegacyStatus(view?.status)) counts.legacy += 1;
    const tier = effectiveTier(view?.tier, manualTierOf?.(item)).tier;
    if (tier !== "unclassified") counts[tier] += 1;
  }
  return counts;
}

export interface ModelClassLabels {
  tier: string;
  status: string;
  modality: string;
  generation: string;
  family: string;
  tags: string[];
}

export function modelClassLabels(view: ModelClassificationView, locale: string | undefined, tier: ModelTier = view.tier): ModelClassLabels {
  const en = locale === "en-US";
  return {
    tier: (en ? MODEL_TIER_LABEL_EN : MODEL_TIER_LABEL_ZH)[tier],
    status: (en ? MODEL_STATUS_LABEL_EN : MODEL_STATUS_LABEL_ZH)[view.status],
    modality: (en ? MODEL_MODALITY_LABEL_EN : MODEL_MODALITY_LABEL_ZH)[view.modality],
    generation: view.generation,
    family: view.familyLabel,
    tags: view.tags.map((tag) => (en ? MODEL_AUTO_TAG_LABEL_EN : MODEL_AUTO_TAG_LABEL_ZH)[tag]),
  };
}

/** 下拉选项后缀：` · 旗舰 · 推荐` / ` · 均衡 · 较旧`（当前状态不显示，未分级档位不显示）。 */
export function modelOptionSuffix(view: ModelClassificationView | undefined, locale: string | undefined, manualTier?: string): string {
  if (!view) return "";
  const { tier } = effectiveTier(view.tier, manualTier);
  const labels = modelClassLabels(view, locale, tier);
  const parts: string[] = [];
  if (tier !== "unclassified") parts.push(labels.tier);
  if (view.status !== "current") parts.push(labels.status);
  return parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
}

/**
 * 分类感知排序比较器：用户手动 sortOrder 优先 → 推荐 > 当前 > 预览 > 较旧 > 已弃用 → AA 智能指数（有则高者在前）→ 档位（旗舰在前）→ 世代新 → 名称。
 * 供设置页模型池、助手模型选择器与“自动选默认模型”共用，保证“排第一的就是最该用的”。
 */
export function compareModelsByClassification(
  a: { providerId: string; id: string; name: string },
  b: { providerId: string; id: string; name: string },
  classMap: ModelClassMap,
  manual?: { sortOrder?: (m: { providerId: string; id: string }) => number | undefined; tier?: (m: { providerId: string; id: string }) => string | undefined },
): number {
  const oa = manual?.sortOrder?.(a) ?? 1000;
  const ob = manual?.sortOrder?.(b) ?? 1000;
  if (oa !== ob) return oa - ob;
  const va = classMap.get(modelClassKey(a.providerId, a.id));
  const vb = classMap.get(modelClassKey(b.providerId, b.id));
  const sa = modelStatusRank(va?.status);
  const sb = modelStatusRank(vb?.status);
  if (sa !== sb) return sa - sb;
  // 有 Artificial Analysis 智能指数时直接按分数从高到低（跨家族可比，比“旗舰 / 均衡”这类名称推断更客观）。
  const ia = va?.ranking?.intelligence ?? null;
  const ib = vb?.ranking?.intelligence ?? null;
  if (ia !== null && ib !== null && ia !== ib) return ib - ia;
  const ta = modelTierRank(effectiveTier(va?.tier, manual?.tier?.(a)).tier);
  const tb = modelTierRank(effectiveTier(vb?.tier, manual?.tier?.(b)).tier);
  if (ta !== tb) return ta - tb;
  const ga = va?.genNumber ?? 0;
  const gb = vb?.genNumber ?? 0;
  if (ga !== gb) return gb - ga;
  return a.name.localeCompare(b.name);
}
