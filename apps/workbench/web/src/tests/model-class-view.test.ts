import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  readAssistantUnitSources,
  readModelsAndProxyUnitSources,
  readWorkbenchPagesSources,
} from "./support/read-sources.ts";
import type { ModelCatalogItem, ProviderSummary } from "../types.ts";
import {
  buildModelClassMap,
  compareModelsByClassification,
  countModelClassFilters,
  effectiveTier,
  matchesModelClassFilter,
  modelClassKey,
  modelOptionSuffix,
} from "../lib/model-class-view.ts";
import { defaultGeneralModelMeta, inferSpecialModelCategory, sortModelsByPrefs, type GeneralModelMeta } from "../lib/model-settings-prefs.ts";
import { groupSelectableAssistantModels, resolveEffectiveAssistantModel } from "../lib/assistant-hud-logic.ts";
import { groupModelsByProvider } from "../components/wave3-ui-logic.ts";

const webRoot = resolve(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

function model(providerId: string, id: string, extra: Partial<ModelCatalogItem> = {}): ModelCatalogItem {
  return { providerId, id, name: id, reasoning: false, contextWindow: 128000, maxTokens: 8192, configured: true, loaded: true, ...extra };
}

const provider = (id: string, name: string): ProviderSummary =>
  ({ id, name, kind: "builtin", configured: true, enabledModelIds: [], modelCount: 0 }) as unknown as ProviderSummary;

const CATALOG: ModelCatalogItem[] = [
  model("deepseek", "deepseek-v3.2"),
  model("deepseek", "deepseek-v4-pro"),
  model("openai", "gpt-4o"),
  model("openai", "gpt-5"),
  model("openai", "gpt-5-mini"),
  model("anthropic", "claude-3-5-sonnet-20241022"),
  model("anthropic", "claude-sonnet-4-5"),
];

test("模型分类视图：缺少 daemon 分类时前端用同一算法补算；daemon 已下发时以其为准", () => {
  const map = buildModelClassMap(CATALOG);
  assert.equal(map.get(modelClassKey("openai", "gpt-5"))!.status, "recommended");
  assert.equal(map.get(modelClassKey("openai", "gpt-4o"))!.status, "legacy");
  assert.equal(map.get(modelClassKey("deepseek", "deepseek-v3.2"))!.status, "legacy");

  const served = model("p", "mystery-model", {
    classification: { family: "x", familyLabel: "X", generation: "9", genNumber: 900, tier: "flagship", modality: "chat", status: "recommended", recommended: true, snapshot: false, tags: [] },
  });
  const mapServed = buildModelClassMap([served]);
  assert.equal(mapServed.get(modelClassKey("p", "mystery-model"))!.generation, "9");
});

test("分类感知排序：推荐在前、较旧沉底；用户手动档位与排序权重优先于自动识别", () => {
  const map = buildModelClassMap(CATALOG);
  const sorted = [...CATALOG].sort((a, b) => compareModelsByClassification(a, b, map)).map((m) => m.id);
  assert.equal(sorted[0], "gpt-5");
  const recommendedIds = ["gpt-5", "deepseek-v4-pro", "claude-sonnet-4-5", "gpt-5-mini"];
  const legacyIds = ["gpt-4o", "deepseek-v3.2", "claude-3-5-sonnet-20241022"];
  assert.ok(
    Math.max(...recommendedIds.map((id) => sorted.indexOf(id))) < Math.min(...legacyIds.map((id) => sorted.indexOf(id))),
    "所有推荐模型都排在所有较旧模型之前",
  );
  assert.ok(sorted.indexOf("gpt-4o") > sorted.indexOf("gpt-5-mini"), "较旧的 gpt-4o 排在推荐模型之后");
  assert.ok(sorted.indexOf("deepseek-v3.2") > sorted.indexOf("deepseek-v4-pro"));

  const meta: Record<string, GeneralModelMeta> = {
    [modelClassKey("openai", "gpt-4o")]: { ...defaultGeneralModelMeta(), sortOrder: 10 },
  };
  const pinned = sortModelsByPrefs(CATALOG, meta, map).map((m) => m.id);
  assert.equal(pinned[0], "gpt-4o", "用户手动置顶仍然最优先");

  assert.deepEqual(effectiveTier("flagship", "fast"), { tier: "fast", source: "manual" });
  assert.deepEqual(effectiveTier("flagship", "unclassified"), { tier: "flagship", source: "auto" });
  assert.deepEqual(effectiveTier(undefined, undefined), { tier: "unclassified", source: "auto" });
});

test("助手默认模型兜底取到“最该用的”：分组与组内排序都按分类，而不是字母序第一个老模型", () => {
  const providers = [provider("anthropic", "Anthropic"), provider("deepseek", "DeepSeek"), provider("openai", "OpenAI")];
  const groups = groupSelectableAssistantModels(CATALOG, providers, null);
  assert.equal(groups[0]!.providerId, "openai", "最佳模型所在厂商排第一，而不是按字母序的 Anthropic");
  assert.equal(groups[0]!.models[0]!.id, "gpt-5");
  const anthropic = groups.find((g) => g.providerId === "anthropic")!;
  assert.equal(anthropic.models[0]!.id, "claude-sonnet-4-5");
  const effective = resolveEffectiveAssistantModel(null, groups, CATALOG, providers);
  assert.equal(effective?.modelId, "gpt-5");
});

test("节点 / 聚焦工作室的模型下拉：分组内排序并带“旗舰 · 推荐 / 较旧”后缀", () => {
  const groups = groupModelsByProvider(CATALOG, { openai: "OpenAI", anthropic: "Anthropic", deepseek: "DeepSeek" });
  const openai = groups.find((g) => g.providerId === "openai")!;
  assert.equal(openai.models[0]!.id, "gpt-5");
  assert.equal(modelOptionSuffix(openai.models[0]!.classification, "zh-CN"), " · 旗舰 · 推荐");
  const legacy = openai.models.find((m) => m.id === "gpt-4o")!;
  assert.match(modelOptionSuffix(legacy.classification, "zh-CN"), /较旧/);
  assert.match(modelOptionSuffix(openai.models[0]!.classification, "en-US"), /Flagship · Recommended/);
  assert.equal(modelOptionSuffix(undefined, "zh-CN"), "");
});

test("分类过滤与计数：全部 / 推荐 / 档位 / 较旧", () => {
  const map = buildModelClassMap(CATALOG);
  const counts = countModelClassFilters(CATALOG, map);
  assert.equal(counts.all, CATALOG.length);
  assert.equal(counts.legacy, 3, "gpt-4o、claude-3.5-sonnet、deepseek-v3.2");
  assert.ok(counts.recommended >= 4);
  assert.ok(counts.flagship >= 2 && counts.fast >= 1 && counts.balanced >= 1);
  const view = map.get(modelClassKey("openai", "gpt-4o"));
  assert.equal(matchesModelClassFilter("legacy", view), true);
  assert.equal(matchesModelClassFilter("recommended", view), false);
  assert.equal(matchesModelClassFilter("fast", view, "fast"), true, "手动档位参与筛选");
});

test("特殊模态识别委托给共享分类模块，行为不变", () => {
  assert.equal(inferSpecialModelCategory("gpt-image-1"), "image");
  assert.equal(inferSpecialModelCategory("whisper-1"), "audio");
  assert.equal(inferSpecialModelCategory("text-embedding-3-small"), null, "向量模型不是特殊生成模态");
  assert.equal(inferSpecialModelCategory("claude-sonnet-4-5"), null);
});

test("UI 接线门禁：已载入模型池有分类过滤与徽章；设置页有自动识别面板；助手选择器与默认模型选取按分类", () => {
  const menu = readModelsAndProxyUnitSources();
  assert.match(menu, /<ModelClassFilterBar value=\{(?:props\.)?classFilter\}/);
  assert.match(menu, /<ModelClassBadges\s+view=\{classMap\.get\(modelClassKey\(model\.providerId, model\.id\)\)\}/);
  assert.match(menu, /sortModelsByPrefs\(providerModelsFor\(provider, models\), props\.modelMetaMap \?\? \{\}, classMap\)/);
  assert.match(menu, /GroupClassSummary/);
  const workspace = read("components/ModelSettingsWorkspace.tsx");
  assert.match(workspace, /data-testid="model-auto-class-panel"/);
  assert.match(workspace, /沿用自动识别/);
  const drawer = readAssistantUnitSources();
  assert.match(drawer, /<ModelClassBadges view=\{modelClassMap\.get\(modelClassKey\(group\.providerId, m\.id\)\)\} compact \/>/);
  const pages = readWorkbenchPagesSources();
  assert.match(pages, /compareModelsByClassification\(a, b, classMap\)/);
  const reexport = read("lib/model-classification.ts");
  assert.match(reexport, /packages\/contract\/src\/model-classification\.ts/);
  const css = read("styles/model-class.css");
  assert.match(css, /\.mc-badge\s*\{[^}]*display:\s*inline-flex;[^}]*align-self:\s*flex-start;[^}]*white-space:\s*nowrap;/);
  assert.match(css, /\.model-row-legacy\s*\{/);
});

test("排名数据接线门禁：AA 徽章 + 署名链接 + 设置面板（Key 只走 RPC、输入框为 password）+ 按智能指数排序", () => {
  const badges = read("components/ModelClassBadges.tsx");
  assert.match(badges, /data-testid="model-aa-badge"/);
  const menu = readModelsAndProxyUnitSources();
  assert.match(menu, /data-testid="model-ranking-attribution"/);
  assert.match(menu, /https:\/\/artificialanalysis\.ai\//);
  const panel = read("components/ModelRankingsPanel.tsx");
  assert.match(panel, /transport\.rpc<RankingsStatus>\("model\.rankings", params\)/);
  assert.match(panel, /type="password"/);
  assert.match(panel, /data-testid="model-rankings-attribution"/);
  assert.doesNotMatch(panel, /localStorage|sessionStorage/, "Key 不得落在浏览器存储里");
  const workspace = read("components/ModelSettingsWorkspace.tsx");
  assert.match(workspace, /<ModelRankingsPanel transport=\{transport\}/);
});

test("有 AA 智能指数时排序按分数从高到低（跨家族可比），无分数的模型回退到档位 / 世代", () => {
  const view = (intelligence: number | undefined, tier: "flagship" | "fast" = "flagship") => ({
    family: "x", familyLabel: "X", generation: "1", genNumber: 100, tier, modality: "chat" as const, status: "recommended" as const, recommended: true, snapshot: false, tags: [] as never[],
    ...(intelligence !== undefined ? { ranking: { intelligence, rank: 1, total: 10, matchedName: "n", matchedSlug: "s", creator: "c", match: "exact" as const } } : {}),
  });
  const map = new Map([
    [modelClassKey("p", "fast-but-smart"), view(70, "fast")],
    [modelClassKey("p", "flagship-lower"), view(50, "flagship")],
    [modelClassKey("p", "unranked-flagship"), view(undefined, "flagship")],
  ]);
  const items = ["unranked-flagship", "flagship-lower", "fast-but-smart"].map((id) => ({ providerId: "p", id, name: id }));
  const sorted = [...items].sort((a, b) => compareModelsByClassification(a, b, map)).map((m) => m.id);
  assert.deepEqual(sorted.slice(0, 2), ["fast-but-smart", "flagship-lower"]);
});
