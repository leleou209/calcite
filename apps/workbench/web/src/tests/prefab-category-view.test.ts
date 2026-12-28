/** 预制件工厂「分类可视化」：纯函数行为 + 组件接线契约。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  readPrefabFactoryUnitSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import type { Prefab } from "../types.ts";
import {
  PREFAB_CATEGORY_COLORS,
  PREFAB_CATEGORY_KEYS,
  buildCategoryBuckets,
  buildCategoryChips,
  categoryKeyForPrefab,
  countPrefabsByCategory,
  matchesCategoryFilter,
  originOfPrefab,
  resolvePrefabCategory,
} from "../lib/prefab-category-view.ts";
import { PALETTE_GROUPS, NODE_CLASS_REGISTRY, getNodeClassSpec, groupPrefabsByKind } from "../lib/node-kind-registry.ts";

const make = (over: Partial<Prefab> & Pick<Prefab, "id" | "primitive">): Prefab => ({
  name: over.id,
  description: "",
  category: "custom",
  icon: "agent",
  version: 1,
  defaults: {},
  builtin: true,
  ...over,
});

const worker = make({ id: "builtin:worker", name: "写作者", primitive: "worker" });
const source = make({ id: "builtin:source", name: "素材", primitive: "source" });
const judge = make({ id: "builtin:judge", name: "验收", primitive: "judge" });
const image = make({
  id: "builtin:image",
  name: "绘图",
  primitive: "worker",
  defaults: { mediaGen: { kind: "image" } } as Prefab["defaults"],
});
const chamber = make({
  id: "ws:chamber",
  name: "芯片",
  primitive: "subgraph",
  builtin: false,
  assetKind: "chamber",
  defaults: { subgraph: { mode: "chamber" } } as Prefab["defaults"],
});
const pack = make({ id: "ws:pack", name: "组合包", primitive: "worker", builtin: false, assetKind: "pack" });
const customAgent = make({ id: "ws:agent", name: "我的角色", primitive: "worker", builtin: false });

test("分类 key 与节点大类注册表同源（不发明第二套分类）", () => {
  assert.deepEqual(
    [...PREFAB_CATEGORY_KEYS],
    PALETTE_GROUPS.filter((g) => g.key !== "custom").map((g) => g.key),
  );
  for (const prefab of [worker, source, judge, image]) {
    const cls = resolvePrefabCategory(prefab).nodeClass;
    assert.equal(categoryKeyForPrefab(prefab), getNodeClassSpec(cls).groupKey);
  }
  assert.equal(categoryKeyForPrefab(worker), "agents");
  assert.equal(categoryKeyForPrefab(source), "inputs");
  assert.equal(categoryKeyForPrefab(judge), "judges");
  assert.equal(categoryKeyForPrefab(chamber), "control");
  assert.equal(categoryKeyForPrefab(make({ id: "builtin:ai-assistant", primitive: "worker" })), "management");
  assert.equal(categoryKeyForPrefab(make({ id: "builtin:commander", primitive: "worker" })), "management");
  assert.equal(categoryKeyForPrefab(make({ id: "builtin:assistant-spec", primitive: "worker" })), "management");
  assert.equal(categoryKeyForPrefab(make({ id: "builtin:planner", primitive: "worker" })), "management");
  assert.equal(categoryKeyForPrefab(make({ id: "builtin:assistant-controller", primitive: "worker" })), "management");
  assert.equal(categoryKeyForPrefab(make({ id: "builtin:source-document", primitive: "source" })), "knowledge");
  assert.equal(categoryKeyForPrefab(make({ id: "builtin:document-basket", primitive: "script" })), "knowledge");
  assert.equal(categoryKeyForPrefab(make({ id: "builtin:collab-table", primitive: "source" })), "knowledge");
  assert.equal(categoryKeyForPrefab(make({ id: "builtin:knowledge-library", primitive: "script", defaults: { nodeClass: "knowledge" } })), "knowledge");
  assert.equal(categoryKeyForPrefab(make({ id: "builtin:assistant-listener", primitive: "worker" })), "triggers");
  for (const key of PREFAB_CATEGORY_KEYS) assert.match(PREFAB_CATEGORY_COLORS[key], /^#[0-9A-F]{6}$/i);
});

test("内置模板的分类与左侧栏 groupPrefabsByKind 完全一致", () => {
  const all = [worker, source, judge, image, chamber];
  const sidebar = groupPrefabsByKind(all.filter((p) => p.builtin));
  for (const group of sidebar) {
    for (const p of group.prefabs) assert.equal(categoryKeyForPrefab(p), group.key);
  }
});

test("自定义预制件保持功能分类，来源另标；节点包归流程控制", () => {
  const view = resolvePrefabCategory(customAgent, "zh-CN");
  assert.equal(view.groupKey, "agents");
  assert.equal(view.groupLabel, "AI 角色");
  assert.equal(view.origin, "custom");
  assert.equal(originOfPrefab(worker), "builtin");
  assert.equal(resolvePrefabCategory(pack).groupKey, "control");
  assert.equal(resolvePrefabCategory(pack).showClassBadge, false);
  assert.equal(resolvePrefabCategory(pack).assetKind, "pack");
});

test("节点大类与分组名不同时才展示大类徽章；英文走 i18n", () => {
  const img = resolvePrefabCategory(image, "zh-CN");
  assert.equal(img.nodeClass, "media_image");
  assert.equal(img.groupKey, "agents");
  assert.equal(img.showClassBadge, true);
  assert.equal(img.classShortTag, NODE_CLASS_REGISTRY.media_image.shortTag);
  assert.equal(img.classColor, NODE_CLASS_REGISTRY.media_image.color);
  // 「AI 角色」大类与「AI 角色」分组同名 → 不重复
  assert.equal(resolvePrefabCategory(worker, "zh-CN").showClassBadge, false);
  const en = resolvePrefabCategory(image, "en-US");
  assert.notEqual(en.groupLabel, img.groupLabel);
  assert.ok(/[A-Za-z]/.test(en.groupLabel));
});

test("分桶：顺序固定、空分组默认丢弃、组内按名称排序且保留全部成员", () => {
  const list = [judge, worker, source, customAgent, chamber, pack, image];
  const buckets = buildCategoryBuckets(list, "zh-CN");
  assert.deepEqual(
    buckets.map((b) => b.key),
    ["inputs", "agents", "judges", "control"],
  );
  assert.equal(buckets.reduce((n, b) => n + b.count, 0), list.length);
  const agents = buckets.find((b) => b.key === "agents")!;
  assert.equal(agents.count, agents.prefabs.length);
  const names = agents.prefabs.map((p) => p.name);
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, "zh-Hans-CN")));
  assert.equal(buildCategoryBuckets([], "zh-CN").length, 0);
  assert.equal(buildCategoryBuckets([], "zh-CN", { includeEmpty: true }).length, PREFAB_CATEGORY_KEYS.length);
});

test("计数与筛选芯片：全部 = 各分组之和，筛选与搜索结果组合正确", () => {
  const list = [worker, source, judge, image, chamber, pack, customAgent];
  const counts = countPrefabsByCategory(list);
  assert.equal(counts.all, list.length);
  assert.equal(
    Object.values(counts.byCategory).reduce((a, b) => a + b, 0),
    counts.all,
  );
  assert.equal(counts.byCategory.agents, 3);
  assert.equal(counts.byCategory.control, 2);
  const chips = buildCategoryChips(counts, "zh-CN");
  assert.deepEqual(
    chips.map((c) => c.id),
    ["all", ...PREFAB_CATEGORY_KEYS],
  );
  assert.equal(chips[0].label, "全部");
  assert.equal(chips[0].color, null);
  assert.equal(chips.find((c) => c.id === "outputs")!.count, 0);
  assert.equal(buildCategoryChips(counts, "en-US")[0].label, "All");

  const searched = list.filter((p) => p.name.includes("角色"));
  assert.equal(searched.filter((p) => matchesCategoryFilter(p, "agents")).length, 1);
  assert.equal(searched.filter((p) => matchesCategoryFilter(p, "control")).length, 0);
  assert.equal(list.filter((p) => matchesCategoryFilter(p, "all")).length, list.length);
});

test("PrefabFactory 已接入分类徽章 / 分组标题 / 分类下拉筛选 / 详情头，且遵守 UI 规范", () => {
  const src = readPrefabFactoryUnitSources();
  const css = readWorkbenchStylesBundle();
  assert.match(src, /from "\.\.\/(?:\.\.\/)?lib\/prefab-category-view\.ts"/);
  assert.match(src, /data-testid="pf-category-select"/);
  assert.match(src, /data-testid="pf-category-badge"/);
  assert.match(src, /data-testid="pf-detail-category"/);
  assert.match(src, /renderCategorizedItems\(myPrefabs, "mine"\)/);
  assert.match(src, /renderCategorizedItems\(builtinPrefabs, "builtin"\)/);
  assert.match(src, /aria-expanded=\{!collapsed\}/);
  assert.match(src, /aria-label=\{pickLocale\(locale, `分类：/);
  // 徽章 / 胶囊必须 inline-flex + align-self:flex-start + nowrap
  const styleSource = src.includes(".pf-cat-badge") ? src : css;
  const badgeCss = styleSource.match(/\.pf-cat-badge,\s*\.pf-class-badge,\s*\.pf-origin-badge\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(badgeCss, /display:\s*inline-flex/);
  assert.match(badgeCss, /align-self:\s*flex-start/);
  assert.match(badgeCss, /white-space:\s*nowrap/);
});
