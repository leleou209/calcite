/**
 * 预制件工厂「分类可视化」纯函数：分类解析、分桶、计数与筛选。
 *
 * 单一事实源：分类一律来自 `node-kind-registry.ts`（PALETTE_GROUPS / NODE_CLASS_REGISTRY /
 * NODE_KIND_REGISTRY），本文件不发明第二套分类，只做「预制件 → 展示用分类信息」的视图映射。
 *
 * 与左侧栏「节点」页签的差异（有意为之）：
 *   侧栏把用户另存的模板统一塞进「我的自定义」分组；工厂页本身已用「我的预制件 / 系统原件库」
 *   两个区块区分来源，所以这里的分类永远是**功能分类**（6 个功能分组），来源另用 `origin` 标记，
 *   这样一个自定义的 AI 角色在工厂里依然显示为「AI 角色」，而不是一个看不出用途的「我的自定义」。
 */
import type { NodeClassId, Prefab, PrefabAssetKind } from "../types.ts";
import { localizeNodeClass, localizePaletteGroup, type LocaleId } from "./i18n.ts";
import {
  PALETTE_GROUPS,
  getNodeClassSpec,
  resolveNodeClass,
  resolvePrefabFunctionalGroupKey,
  type NodePaletteGroupKey,
} from "./node-kind-registry.ts";

/** 功能分类 key：即 NodePaletteGroupKey 去掉「custom」（来源标记不是功能分类）。 */
export type PrefabCategoryKey = Exclude<NodePaletteGroupKey, "custom">;

export type PrefabOrigin = "builtin" | "custom";

/** 工厂页分类筛选芯片取值：全部 + 9 个功能分组。 */
export type PrefabCategoryFilter = "all" | PrefabCategoryKey;

const FALLBACK_GROUP_COLOR = "#64748B";

/** 功能分组 → 主色：直接读取 PALETTE_GROUPS 单一事实源颜色。 */
export const PREFAB_CATEGORY_COLORS: Readonly<Record<PrefabCategoryKey, string>> = (() => {
  const out = {} as Record<PrefabCategoryKey, string>;
  for (const group of PALETTE_GROUPS) {
    if (group.key === "custom") continue;
    out[group.key] = group.color || FALLBACK_GROUP_COLOR;
  }
  return Object.freeze(out);
})();

/** 展示顺序即 PALETTE_GROUPS 顺序（去掉「我的自定义」）。 */
export const PREFAB_CATEGORY_KEYS: readonly PrefabCategoryKey[] = Object.freeze(
  PALETTE_GROUPS.filter((g) => g.key !== "custom").map((g) => g.key as PrefabCategoryKey),
);

/** 与工厂页 / 画布一致的资产形态判定（纯函数副本，避免本文件依赖 2900 行的 prefab-factory-logic）。 */
function assetKindOf(prefab: Prefab): PrefabAssetKind {
  if (prefab.assetKind === "pack" || Boolean(prefab.pack)) return "pack";
  if (
    prefab.assetKind === "chamber" ||
    (prefab.primitive === "subgraph" && prefab.defaults?.subgraph?.mode === "chamber")
  ) {
    return "chamber";
  }
  return "node";
}

/** 节点大类：预制室一律按 chamber 处理（与工厂页 nodeClass 计算一致）。 */
function nodeClassOf(prefab: Prefab): NodeClassId {
  return assetKindOf(prefab) === "chamber" ? "chamber" : resolveNodeClass(prefab.primitive, prefab.defaults);
}

export function originOfPrefab(prefab: Pick<Prefab, "id" | "builtin">): PrefabOrigin {
  return prefab.builtin || prefab.id.startsWith("builtin:") ? "builtin" : "custom";
}

/**
 * 预制件的功能分类 key（委托单一事实源 `resolvePrefabFunctionalGroupKey`）。
 * 节点包归「流程控制」，管理协助 / 文档与知识库 / 感知与触发器与左侧栏严格一致。
 */
export function categoryKeyForPrefab(prefab: Prefab): PrefabCategoryKey {
  return resolvePrefabFunctionalGroupKey(prefab);
}

export interface PrefabCategoryView {
  groupKey: PrefabCategoryKey;
  groupLabel: string;
  /** 分组主色（徽章 / 圆点 / 芯片）。 */
  color: string;
  nodeClass: NodeClassId;
  classLabel: string;
  classShortTag: string;
  classColor: string;
  /** 节点大类名与分组名不同（如「绘图节点」属于「AI 角色」）时才需要额外展示大类徽章。 */
  showClassBadge: boolean;
  origin: PrefabOrigin;
  assetKind: PrefabAssetKind;
}

function localizedClass(nodeClass: NodeClassId, locale: LocaleId): { label: string; shortTag: string } {
  const spec = getNodeClassSpec(nodeClass);
  if (locale === "en-US") {
    const en = localizeNodeClass(nodeClass, locale);
    return { label: en, shortTag: en };
  }
  return { label: spec.label, shortTag: spec.shortTag };
}

/** 解析一个预制件用于展示的分类信息（分组、颜色、节点大类、来源）。 */
export function resolvePrefabCategory(prefab: Prefab, locale: LocaleId = "zh-CN"): PrefabCategoryView {
  const assetKind = assetKindOf(prefab);
  const groupKey = categoryKeyForPrefab(prefab);
  const nodeClass = nodeClassOf(prefab);
  const spec = getNodeClassSpec(nodeClass);
  const cls = localizedClass(nodeClass, locale);
  const groupLabel = localizePaletteGroup(groupKey, locale);
  return {
    groupKey,
    groupLabel,
    color: PREFAB_CATEGORY_COLORS[groupKey],
    nodeClass,
    classLabel: cls.label,
    classShortTag: cls.shortTag,
    classColor: spec.color,
    // 节点包没有独立大类（占位 worker），其形态已有「节点包」徽章，不再重复展示「AI 角色」大类。
    showClassBadge: assetKind !== "pack" && cls.shortTag !== groupLabel && cls.label !== groupLabel,
    origin: originOfPrefab(prefab),
    assetKind,
  };
}

export interface PrefabCategoryBucket {
  key: PrefabCategoryKey;
  label: string;
  description: string;
  color: string;
  count: number;
  prefabs: Prefab[];
}

/** 按功能分组分桶（顺序固定、组内按名称排序）；`includeEmpty=false` 时丢弃空分组。 */
export function buildCategoryBuckets(
  prefabs: readonly Prefab[],
  locale: LocaleId = "zh-CN",
  options: { includeEmpty?: boolean; nameOf?: (prefab: Prefab) => string } = {},
): PrefabCategoryBucket[] {
  const nameOf = options.nameOf ?? ((p: Prefab) => p.name);
  const map = new Map<PrefabCategoryKey, Prefab[]>(PREFAB_CATEGORY_KEYS.map((k) => [k, []]));
  for (const prefab of prefabs) map.get(categoryKeyForPrefab(prefab))?.push(prefab);
  const buckets = PALETTE_GROUPS.filter((g) => g.key !== "custom").map((group) => {
    const key = group.key as PrefabCategoryKey;
    const list = [...(map.get(key) ?? [])].sort(
      (a, b) => nameOf(a).localeCompare(nameOf(b), "zh-Hans-CN") || a.id.localeCompare(b.id),
    );
    return {
      key,
      label: localizePaletteGroup(key, locale),
      description: group.description,
      color: PREFAB_CATEGORY_COLORS[key],
      count: list.length,
      prefabs: list,
    };
  });
  return options.includeEmpty ? buckets : buckets.filter((b) => b.count > 0);
}

export interface PrefabCategoryCounts {
  all: number;
  byCategory: Record<PrefabCategoryKey, number>;
}

/** 分类筛选芯片的计数（「全部」+ 每个功能分组）。 */
export function countPrefabsByCategory(prefabs: readonly Prefab[]): PrefabCategoryCounts {
  const byCategory = Object.fromEntries(PREFAB_CATEGORY_KEYS.map((k) => [k, 0])) as Record<
    PrefabCategoryKey,
    number
  >;
  for (const prefab of prefabs) byCategory[categoryKeyForPrefab(prefab)] += 1;
  return { all: prefabs.length, byCategory };
}

export interface PrefabCategoryChip {
  id: PrefabCategoryFilter;
  label: string;
  count: number;
  /** 「全部」无专属颜色。 */
  color: string | null;
}

/** 分类筛选芯片列表：全部 + 6 个功能分组（始终全部列出，计数为 0 的也保留以便导航）。 */
export function buildCategoryChips(
  counts: PrefabCategoryCounts,
  locale: LocaleId = "zh-CN",
): PrefabCategoryChip[] {
  return [
    { id: "all", label: locale === "en-US" ? "All" : "全部", count: counts.all, color: null },
    ...PREFAB_CATEGORY_KEYS.map((key) => ({
      id: key as PrefabCategoryFilter,
      label: localizePaletteGroup(key, locale),
      count: counts.byCategory[key],
      color: PREFAB_CATEGORY_COLORS[key],
    })),
  ];
}

export function matchesCategoryFilter(prefab: Prefab, filter: PrefabCategoryFilter): boolean {
  return filter === "all" || categoryKeyForPrefab(prefab) === filter;
}
