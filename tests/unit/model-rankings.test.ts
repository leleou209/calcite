import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildRankingIndex,
  judgeRankingLegacy,
  matchModelRanking,
  normalizeModelKey,
  parseArtificialAnalysisPage,
  type ModelRankingSnapshot,
} from "../../packages/contract/src/model-rankings.ts";
import { classifyModelCatalog, selectModelsForAssistant } from "../../packages/contract/src/model-classification.ts";

/** 形状取自官方 OpenAPI（/api/v2/language/models/free）的示例；其余条目为测试用虚构数据。 */
const PAGE = {
  tier: "free",
  intelligence_index_version: 5,
  pagination: { page: 1, page_size: 200, total_pages: 1, has_more: false },
  data: [
    {
      id: "cd684ea4",
      name: "GLM-5.3 (Max)",
      slug: "glm-5-3",
      release_date: "2026-08-18",
      model_creator: { id: "z", name: "Z AI", color: "#1c7ff8" },
      evaluations: { artificial_analysis_intelligence_index: 32, artificial_analysis_coding_index: null },
      pricing: { price_1m_input_tokens: 1.4, price_1m_output_tokens: 4.4 },
    },
    { id: "a1", name: "Zenith Pro (high)", slug: "zenith-pro-high", release_date: "2026-07-01", model_creator: { name: "Zenith" }, evaluations: { artificial_analysis_intelligence_index: 60 }, pricing: { price_1m_output_tokens: 20 } },
    { id: "a2", name: "Zenith Pro (low)", slug: "zenith-pro-low", release_date: "2026-07-01", model_creator: { name: "Zenith" }, evaluations: { artificial_analysis_intelligence_index: 48 }, pricing: { price_1m_output_tokens: 20 } },
    { id: "a3", name: "Zenith Pro Mini", slug: "zenith-pro-mini", release_date: "2026-07-01", model_creator: { name: "Zenith" }, evaluations: { artificial_analysis_intelligence_index: 35 }, pricing: { price_1m_output_tokens: 2 } },
    // 同厂商的上一代：发布早 ≥60 天、分低 ≥8、价格相近 → 被取代
    { id: "a0", name: "Zenith 1", slug: "zenith-1", release_date: "2026-01-10", model_creator: { name: "Zenith" }, evaluations: { artificial_analysis_intelligence_index: 44 }, pricing: { price_1m_output_tokens: 18 } },
    // 同厂商上一代的便宜轻量款：取代者价格是它的 10 倍 → 不算被取代
    { id: "a9", name: "Zenith 1 Mini", slug: "zenith-1-mini", release_date: "2026-01-10", model_creator: { name: "Zenith" }, evaluations: { artificial_analysis_intelligence_index: 30 }, pricing: { price_1m_output_tokens: 1.5 } },
    // 发布已满 12 个月（相对数据里最新发布日期 2026-08-18）
    { id: "o1", name: "Omega 2", slug: "omega-2", release_date: "2025-05-01", model_creator: { name: "Omega" }, evaluations: { artificial_analysis_intelligence_index: 38 }, pricing: { price_1m_output_tokens: 10 } },
    // 名称不带括号的推理变体：只能靠 slug 的 -thinking 后缀对齐
    { id: "z3", name: "Zeta 3 Thinking", slug: "zeta-3-thinking", release_date: "2026-08-02", model_creator: { name: "Zeta" }, evaluations: { artificial_analysis_intelligence_index: 51 }, pricing: { price_1m_output_tokens: 12 } },
    { id: "n1", name: "Unscored", slug: "unscored", release_date: "2026-08-01", model_creator: { name: "Nu" }, evaluations: { artificial_analysis_intelligence_index: null } },
    { name: "缺 slug", evaluations: {} },
  ],
};

function snapshot(): ModelRankingSnapshot {
  const parsed = parseArtificialAnalysisPage(PAGE);
  return { source: "artificialanalysis", fetchedAt: 0, indexVersion: parsed.indexVersion, entries: parsed.entries };
}

test("解析 AA 免费接口：取 id/slug/名称/厂商/发布日期/智能指数/单价，跳过无效条目，读取分页与指数版本", () => {
  const parsed = parseArtificialAnalysisPage(PAGE);
  assert.equal(parsed.indexVersion, 5);
  assert.equal(parsed.hasMore, false);
  assert.equal(parsed.entries.length, 9, "缺 slug 与 name 的条目被跳过");
  const glm = parsed.entries.find((e) => e.slug === "glm-5-3")!;
  assert.deepEqual(
    { creator: glm.creator, releaseDate: glm.releaseDate, intelligence: glm.intelligence, priceOutput: glm.priceOutput },
    { creator: "Z AI", releaseDate: "2026-08-18", intelligence: 32, priceOutput: 4.4 },
  );
  assert.equal(parsed.entries.find((e) => e.slug === "unscored")!.intelligence, null, "null = 未测评，不是 0");
  assert.throws(() => parseArtificialAnalysisPage({ nope: true }), /缺少 data/);
});

test("ID 归一：厂商前缀 / 日期快照 / 点号 / 括号变体后缀", () => {
  assert.equal(normalizeModelKey("anthropic/claude-opus-4.5"), "claude-opus-4-5");
  assert.equal(normalizeModelKey("claude-opus-4-5-20251101"), "claude-opus-4-5");
  assert.equal(normalizeModelKey("GLM-5.3 (Max)"), "glm-5-3");
  assert.equal(normalizeModelKey("gpt-4-0613"), "gpt-4");
  assert.equal(normalizeModelKey("qwen3-235b-a22b-instruct-2507"), "qwen3-235b-a22b-instruct");
});

test("匹配：精确优先；推理强度变体取最高分；不会把 pro 误配成 pro-mini；名次来自全部已测评模型", () => {
  const index = buildRankingIndex(snapshot());
  const glm = matchModelRanking({ id: "glm-5.3" }, index)!;
  assert.equal(glm.match, "exact");
  assert.equal(glm.intelligence, 32);

  const zenith = matchModelRanking({ id: "zenith-pro" }, index)!;
  assert.equal(zenith.match, "exact", "名称括号里的 (high)/(low) 被归一掉，两条都对上，取最高分");
  assert.equal(zenith.intelligence, 60);
  assert.equal(zenith.rank, 1);
  assert.equal(zenith.total, 8, "仅统计有分数的模型");

  const zeta = matchModelRanking({ id: "zeta-3" }, index)!;
  assert.equal(zeta.match, "variant", "只对上 -thinking 变体");
  assert.equal(zeta.intelligence, 51);

  const mini = matchModelRanking({ id: "zenith-pro-mini" }, index)!;
  assert.equal(mini.match, "exact");
  assert.equal(mini.intelligence, 35);

  assert.equal(matchModelRanking({ id: "zenith" }, index), undefined, "zenith 不应匹配 zenith-1 / zenith-pro");
  assert.equal(matchModelRanking({ id: "totally-unknown" }, index), undefined);
  const unscored = matchModelRanking({ id: "unscored" }, index)!;
  assert.equal(unscored.intelligence, null, "未纳入最新评分的条目仍保留匹配以提供发布日期与取代判定");
  assert.equal(unscored.rank, null);
  assert.equal(unscored.releaseDate, "2026-08-01");
});

test("基于排名的较旧判定：发布满 12 个月；被同厂商更新 + 更强 + 价格相近的模型取代；便宜轻量款不被旗舰“碾压”", () => {
  const index = buildRankingIndex(snapshot());
  const verdict = (id: string) => judgeRankingLegacy(matchModelRanking({ id }, index)!, index);

  const aged = verdict("omega-2");
  assert.equal(aged.legacy, true);
  assert.equal(aged.retired, true, "发布满 12 个月在 AA 表中确认失效");
  assert.match(aged.reason!, /已 15 个月/);
  assert.match(aged.reason!, /不建议使用/);

  const superseded = verdict("zenith-1");
  assert.equal(superseded.legacy, true);
  assert.match(superseded.supersededByName!, /Zenith Pro/);
  assert.match(superseded.reason!, /智能指数 44 → 60/);

  assert.equal(verdict("zenith-1-mini").legacy, false, "取代者价格是它的 10 倍，不算取代");
  assert.equal(verdict("zenith-pro").legacy, false, "最新旗舰不是旧模型");
  assert.equal(verdict("glm-5.3").legacy, false);
});

test("分类 + 排名：提供排名快照后，较旧由客观数据判定，AI 选型按智能指数排序并附带分数与名次", () => {
  const rankings = snapshot();
  const items = [
    { providerId: "p", id: "zenith-1", name: "zenith-1", loaded: true },
    { providerId: "p", id: "zenith-pro", name: "zenith-pro", loaded: true },
    { providerId: "p", id: "glm-5.3", name: "glm-5.3", loaded: true },
    { providerId: "p", id: "omega-2", name: "omega-2", loaded: true },
    { providerId: "p", id: "unknown-model-9", name: "unknown-model-9", loaded: true },
  ];
  const classified = classifyModelCatalog(items, { rankings });
  const by = (id: string) => classified.find((c) => c.id === id)!.classification;
  assert.equal(by("zenith-1").status, "legacy");
  assert.equal(by("omega-2").status, "deprecated", "发布满 12 个月在 AA 表确认失效 → deprecated（不建议使用）");
  assert.equal(by("omega-2").notRecommended, true);
  assert.equal(by("zenith-pro").ranking?.intelligence, 60);
  assert.equal(by("unknown-model-9").ranking, undefined, "未匹配的模型保持名称规则的结论");

  const result = selectModelsForAssistant(items, { rankings });
  assert.deepEqual(result.models.map((m) => m.modelId).slice(0, 2), ["zenith-pro", "glm-5.3"], "智能指数 60 排在 32 前面");
  assert.equal(result.models[0]!.intelligence, 60);
  assert.equal(result.models[0]!.rank, 1);
  assert.ok(!result.models.some((m) => m.modelId === "zenith-1" || m.modelId === "omega-2"), "排名判定为较旧的默认隐藏");
  assert.equal(result.hiddenLegacyCount, 2);

  const without = selectModelsForAssistant(items);
  assert.ok(without.models.some((m) => m.modelId === "omega-2"), "没有排名数据时回退到名称规则，行为与之前一致");
});

test("实测命名与未评分历史条目：Claude 档位/版本互换、显式日期快照锁死、有分变体优先、未评分旧款与未定价开源小款边界", () => {
  const realShape = parseArtificialAnalysisPage({
    tier: "free",
    intelligence_index_version: 5,
    pagination: { page: 1, page_size: 200, total_pages: 1, has_more: false },
    data: [
      // Claude 版本号在档位前
      { id: "c1", name: "Claude 4.5 Sonnet (Reasoning)", slug: "claude-4-5-sonnet-thinking", release_date: "2025-09-29", model_creator: { name: "Anthropic" }, evaluations: { artificial_analysis_intelligence_index: null }, pricing: { price_1m_output_tokens: 15 } },
      { id: "c2", name: "Claude Sonnet 5.5 (Max)", slug: "claude-sonnet-5-5", release_date: "2026-09-28", model_creator: { name: "Anthropic" }, evaluations: { artificial_analysis_intelligence_index: 55 }, pricing: { price_1m_output_tokens: 10 } },
      // 同名新旧日期快照（0424 未评分，0813 有评分）
      { id: "d1", name: "DeepSeek V4 Pro 0424 (Max)", slug: "deepseek-v4-pro-0424", release_date: "2026-04-24", model_creator: { name: "DeepSeek" }, evaluations: { artificial_analysis_intelligence_index: null }, pricing: { price_1m_output_tokens: 3.2 } },
      { id: "d2", name: "DeepSeek V4 Pro 0813 (Max)", slug: "deepseek-v4-pro", release_date: "2026-08-13", model_creator: { name: "DeepSeek" }, evaluations: { artificial_analysis_intelligence_index: 23 }, pricing: { price_1m_output_tokens: 3.96 } },
      { id: "d3", name: "DeepSeek V4.1 Flash 1214 (Max)", slug: "deepseek-v4-1-flash", release_date: "2026-12-14", model_creator: { name: "DeepSeek" }, evaluations: { artificial_analysis_intelligence_index: 41 }, pricing: { price_1m_output_tokens: 1.2 } },
      // 便宜但在 AA v5 全部评测分已被清空的旧款（07-31，同厂商已有 12-14 新评分模型 → AA 确认失效）
      { id: "d4", name: "DeepSeek V4 Flash 0731 (Max)", slug: "deepseek-v4-flash", release_date: "2026-07-31", model_creator: { name: "DeepSeek" }, evaluations: { artificial_analysis_intelligence_index: null }, pricing: { price_1m_output_tokens: 0.28 } },
      // 刚发布 <30 天尚未出分的新模型 → 不可误判失效
      { id: "n1", name: "Fresh Code 2.1", slug: "fresh-code-2-1", release_date: "2026-12-10", model_creator: { name: "NewLab" }, evaluations: { artificial_analysis_intelligence_index: null }, pricing: { price_1m_output_tokens: null } },
      // 有其它 AA 垂类评分的模型 → 不可误判为 AA 清空评测
      { id: "v1", name: "Granite 4.2 30B", slug: "granite-4-2-30b", release_date: "2026-08-25", model_creator: { name: "IBM" }, evaluations: { artificial_analysis_intelligence_index: null, artificial_analysis_finance_and_accounting_index: 16 }, pricing: { price_1m_output_tokens: null } },
      // 精确 slug 未评分但推理变体有评分
      { id: "g1", name: "Grok 4.6 (High)", slug: "grok-4-6", release_date: "2026-08-12", model_creator: { name: "xAI" }, evaluations: { artificial_analysis_intelligence_index: null }, pricing: { price_1m_output_tokens: 6 } },
      { id: "g2", name: "Grok 4.6 (Xhigh)", slug: "grok-4-6-xhigh", release_date: "2026-08-12", model_creator: { name: "xAI" }, evaluations: { artificial_analysis_intelligence_index: 31 }, pricing: { price_1m_output_tokens: 6 } },
      // 未定价的有分小开源模型（priceOutput=null），不应被高价云端 API 旗舰误判取代
      { id: "o1", name: "Gemma 4 12B (Reasoning)", slug: "gemma-4-12b", release_date: "2026-06-03", model_creator: { name: "Google" }, evaluations: { artificial_analysis_intelligence_index: 3 }, pricing: { price_1m_output_tokens: null } },
      { id: "o2", name: "Gemini 4 Neon (Xhigh)", slug: "gemini-4-neon", release_date: "2026-11-18", model_creator: { name: "Google" }, evaluations: { artificial_analysis_intelligence_index: 62 }, pricing: { price_1m_output_tokens: 15 } },
    ],
  });
  const snap: ModelRankingSnapshot = { source: "artificialanalysis", fetchedAt: 0, indexVersion: 5, entries: realShape.entries };
  const index = buildRankingIndex(snap);

  const claude45 = matchModelRanking({ id: "claude-sonnet-4-5" }, index)!;
  assert.equal(claude45.matchedSlug, "claude-4-5-sonnet-thinking");
  assert.equal(judgeRankingLegacy(claude45, index).retired, true, "发布于 2025-09-29，满 12 个月 AA 确认失效");

  const pinnedOld = matchModelRanking({ id: "deepseek-v4-pro-0424" }, index)!;
  assert.equal(pinnedOld.matchedSlug, "deepseek-v4-pro-0424", "显式点名旧日期快照不借用新版分数");
  assert.equal(pinnedOld.intelligence, null);
  assert.equal(judgeRankingLegacy(pinnedOld, index).retired, true, "AA 清空评测且同厂商有新评分模型 → 确认失效");

  const dsFlashOld = matchModelRanking({ id: "deepseek-v4-flash" }, index)!;
  assert.equal(judgeRankingLegacy(dsFlashOld, index).retired, true, "即便便宜，AA 清空全部评测且同厂商有新评分模型也确认失效");

  const fresh = matchModelRanking({ id: "fresh-code-2-1" }, index)!;
  assert.equal(judgeRankingLegacy(fresh, index).legacy, false, "刚发布 <30 天待测新模型不误判失效");

  const vertical = matchModelRanking({ id: "granite-4-2-30b" }, index)!;
  assert.equal(judgeRankingLegacy(vertical, index).legacy, false, "仍有 AA 垂类评分的模型不误判失效");

  const dsPro = matchModelRanking({ id: "deepseek-v4-pro" }, index)!;
  assert.equal(dsPro.intelligence, 23);
  assert.equal(judgeRankingLegacy(dsPro, index).legacy, true, "被同厂商更新更强更便宜的 V4.1 Flash 取代");
  assert.equal(judgeRankingLegacy(dsPro, index).retired, false, "仍有 v5 评分，属于较旧而非清榜失效");

  const grok46 = matchModelRanking({ id: "grok-4.6" }, index)!;
  assert.equal(grok46.intelligence, 31, "有分变体优先于未评分的精确 slug");

  const gemma = matchModelRanking({ id: "gemma-4-12b" }, index)!;
  assert.equal(judgeRankingLegacy(gemma, index).legacy, false, "未定价开源小模型不被高价 API 旗舰误判取代");

  // 兜底优先级：只有 legacy + AA 失效模型时，先只回退 legacy，绝不把 AA 失效模型放进兜底清单
  const mixedFallback = selectModelsForAssistant(
    [
      { providerId: "p", id: "deepseek-v4-pro", name: "deepseek-v4-pro", loaded: true },
      { providerId: "p", id: "deepseek-v4-flash", name: "deepseek-v4-flash", loaded: true },
    ],
    { rankings: snap },
  );
  assert.deepEqual(mixedFallback.models.map((m) => m.modelId), ["deepseek-v4-pro"]);
  assert.equal(mixedFallback.hiddenLegacyCount, 1, "AA 确认失效的 deepseek-v4-flash 仍被排除");

  // 全部是 AA 失效模型时：每项标记 notRecommended=true，并在 guidance 明确禁止静默使用
  const allRetired = selectModelsForAssistant(
    [{ providerId: "p", id: "deepseek-v4-flash", name: "deepseek-v4-flash", loaded: true }],
    { rankings: snap },
  );
  assert.equal(allRetired.models[0]!.status, "deprecated");
  assert.equal(allRetired.models[0]!.notRecommended, true);
  assert.match(allRetired.guidance, /均不建议使用/);
});
