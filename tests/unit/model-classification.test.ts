import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyModel,
  classifyModelCatalog,
  inferModelModality,
  selectModelsForAssistant,
  type ModelClassificationInput,
} from "../../packages/contract/src/model-classification.ts";

const m = (id: string, extra: Partial<ModelClassificationInput> = {}): ModelClassificationInput => ({
  providerId: "p",
  id,
  name: id,
  ...extra,
});

test("家族 / 世代 / 档位：主流命名都能解析（含 3-5、4.5、v3.2、k2、o3 等写法）", () => {
  const cases: Array<[string, { family: string; gen: string; tier: string }]> = [
    ["claude-opus-4-5-20251101", { family: "claude-opus", gen: "4.5", tier: "flagship" }],
    ["claude-opus-4-20250514", { family: "claude-opus", gen: "4", tier: "flagship" }],
    ["claude-sonnet-4-5", { family: "claude-sonnet", gen: "4.5", tier: "balanced" }],
    ["claude-3-5-haiku-latest", { family: "claude-haiku", gen: "3.5", tier: "fast" }],
    ["anthropic/claude-3.7-sonnet", { family: "claude-sonnet", gen: "3.7", tier: "balanced" }],
    ["gpt-5", { family: "gpt", gen: "5", tier: "flagship" }],
    ["gpt-5.1-mini", { family: "gpt", gen: "5.1", tier: "fast" }],
    ["gpt-4o-mini", { family: "gpt", gen: "4", tier: "fast" }],
    ["gpt-4.1", { family: "gpt", gen: "4.1", tier: "flagship" }],
    ["o3", { family: "openai-o", gen: "3", tier: "reasoning" }],
    ["o4-mini", { family: "openai-o", gen: "4", tier: "reasoning" }],
    ["gemini-2.5-pro", { family: "gemini", gen: "2.5", tier: "flagship" }],
    ["gemini-2.5-flash-lite", { family: "gemini", gen: "2.5", tier: "fast" }],
    ["gemini-3-pro-preview", { family: "gemini", gen: "3", tier: "flagship" }],
    ["deepseek-v4-pro", { family: "deepseek", gen: "4", tier: "flagship" }],
    ["deepseek-v4-flash", { family: "deepseek", gen: "4", tier: "fast" }],
    ["deepseek-v3.2", { family: "deepseek", gen: "3.2", tier: "flagship" }],
    ["deepseek-r1", { family: "deepseek", gen: "1", tier: "reasoning" }],
    ["qwen3-max", { family: "qwen", gen: "3", tier: "flagship" }],
    ["qwen2.5-72b-instruct", { family: "qwen", gen: "2.5", tier: "balanced" }],
    ["qwen3-235b-a22b-instruct-2507", { family: "qwen", gen: "3", tier: "flagship" }],
    ["kimi-k2-thinking", { family: "kimi", gen: "2", tier: "reasoning" }],
    ["glm-4.5-air", { family: "glm", gen: "4.5", tier: "fast" }],
    ["glm-4.6", { family: "glm", gen: "4.6", tier: "flagship" }],
    ["grok-4", { family: "grok", gen: "4", tier: "flagship" }],
    ["grok-3-mini", { family: "grok", gen: "3", tier: "fast" }],
    ["llama-3.3-70b-instruct", { family: "llama", gen: "3.3", tier: "balanced" }],
    ["llama-4-maverick", { family: "llama", gen: "4", tier: "flagship" }],
    ["minimax-m2", { family: "minimax", gen: "2", tier: "flagship" }],
  ];
  for (const [id, expect] of cases) {
    const c = classifyModel(m(id));
    assert.equal(c.family, expect.family, `${id} family`);
    assert.equal(c.generation, expect.gen, `${id} generation`);
    assert.equal(c.tier, expect.tier, `${id} tier`);
  }
});

test("别名 / 无版本号模型：恒视为当前，不参与世代对比", () => {
  for (const id of ["deepseek-chat", "deepseek-reasoner", "gemini-flash-latest", "mistral-large-latest"]) {
    const c = classifyModel(m(id));
    assert.equal(c.alias, true, id);
    assert.equal(c.lifecycle, "current", id);
  }
  assert.equal(classifyModel(m("deepseek-reasoner")).tier, "reasoning");
});

test("静态较旧 / 弃用：GPT-3.5、早期 GPT-4、Claude 3.x、Gemini 1.x、Llama 3.0、PaLM", () => {
  const status = (id: string): string => classifyModel(m(id)).lifecycle;
  assert.equal(status("gpt-3.5-turbo"), "deprecated");
  assert.equal(status("gpt-4-turbo"), "legacy");
  assert.equal(status("gpt-4-0613"), "legacy");
  assert.equal(status("claude-3-5-sonnet-20241022"), "legacy");
  assert.equal(status("claude-2.1"), "deprecated");
  assert.equal(status("gemini-1.5-pro"), "deprecated");
  assert.equal(status("llama-3-70b"), "legacy");
  assert.equal(status("text-bison-001"), "deprecated");
  assert.equal(status("gpt-5"), "current");
  assert.equal(status("gemini-3-pro-preview"), "preview");
});

test("模态识别：绘画 / 音乐 / 3D / 语音 / 向量不会被当成对话模型", () => {
  assert.equal(inferModelModality("gpt-image-1"), "image");
  assert.equal(inferModelModality("whisper-large-v3"), "audio");
  assert.equal(inferModelModality("text-embedding-3-large"), "embedding");
  assert.equal(inferModelModality("claude-sonnet-4-5"), "chat");
  assert.equal(classifyModel(m("imagen-4.0-generate-001")).tier, "unclassified");
});

test("目录对比：同家族同档位出现更新世代 → 旧的标为较旧并指向新的；每条线只推荐最新稳定版", () => {
  const out = classifyModelCatalog([
    m("claude-opus-4-1"),
    m("claude-opus-4-5"),
    m("claude-sonnet-4-5"),
    m("gpt-4o"),
    m("gpt-4o-mini"),
    m("gpt-5"),
    m("gpt-5-mini"),
    m("deepseek-v3.2"),
    m("deepseek-v4-pro"),
    m("deepseek-v4-flash"),
    m("deepseek-r1"),
  ]);
  const by = (id: string) => out.find((x) => x.id === id)!.classification;
  assert.equal(by("claude-opus-4-5").status, "recommended");
  assert.equal(by("claude-opus-4-1").status, "legacy");
  assert.equal(by("claude-opus-4-1").supersededBy, "claude-opus-4-5");
  assert.equal(by("claude-sonnet-4-5").status, "recommended", "不同档位互不取代");
  assert.equal(by("gpt-5").status, "recommended");
  assert.equal(by("gpt-4o").status, "legacy");
  assert.equal(by("gpt-4o-mini").status, "legacy");
  assert.equal(by("gpt-5-mini").status, "recommended");
  assert.equal(by("deepseek-v4-pro").status, "recommended");
  assert.equal(by("deepseek-v3.2").status, "legacy");
  assert.equal(by("deepseek-v4-flash").status, "recommended");
  assert.equal(by("deepseek-r1").status, "legacy", "R1 落后一个大版本以上");
});

test("预览版不取代稳定版：gemini-3-pro-preview 存在时 gemini-2.5-pro 仍是推荐", () => {
  const out = classifyModelCatalog([m("gemini-2.5-pro"), m("gemini-3-pro-preview"), m("gemini-2.5-flash")]);
  const by = (id: string) => out.find((x) => x.id === id)!.classification;
  assert.equal(by("gemini-2.5-pro").status, "recommended");
  assert.equal(by("gemini-3-pro-preview").status, "preview");
  assert.equal(by("gemini-2.5-flash").status, "recommended");
});

test("o 系列被 GPT-5 取代；只配了 o 系列时则不被误杀", () => {
  const withGpt5 = classifyModelCatalog([m("o3"), m("gpt-5")]);
  assert.equal(withGpt5.find((x) => x.id === "o3")!.classification.status, "legacy");
  const only = classifyModelCatalog([m("o3")]);
  assert.equal(only[0]!.classification.status, "recommended");
});

test("同世代快照：优先不带日期的别名，其次更新的日期", () => {
  const out = classifyModelCatalog([m("mistral-large-2407"), m("mistral-large-2411")]);
  assert.equal(out.find((x) => x.id === "mistral-large-2411")!.classification.recommended, true);
  assert.equal(out.find((x) => x.id === "mistral-large-2407")!.classification.recommended, false);
});

test("AI 选型：默认隐藏较旧 / 已弃用，推荐在前；includeLegacy 可见；全是老模型时退回完整清单", () => {
  const items = [
    { ...m("gpt-4o"), loaded: true },
    { ...m("gpt-5"), loaded: true },
    { ...m("gpt-5-mini"), loaded: true },
    { ...m("claude-3-5-sonnet-20241022"), loaded: true },
    { ...m("claude-sonnet-4-5"), loaded: true },
    { ...m("gpt-image-1"), loaded: true },
    { ...m("o3"), loaded: false },
  ];
  const result = selectModelsForAssistant(items);
  const ids = result.models.map((x) => x.modelId);
  assert.deepEqual(ids, ["gpt-5", "claude-sonnet-4-5", "gpt-5-mini"], "flagship 优先、再 balanced、再 fast；绘画模型与未载入模型不在对话清单里");
  assert.ok(result.models.every((x) => x.status === "recommended"));
  assert.equal(result.hiddenLegacyCount, 2);
  assert.match(result.guidance, /recommended/);

  const withLegacy = selectModelsForAssistant(items, { includeLegacy: true });
  assert.ok(withLegacy.models.some((x) => x.modelId === "gpt-4o" && x.status === "legacy"));
  assert.ok(withLegacy.models.findIndex((x) => x.modelId === "gpt-5") < withLegacy.models.findIndex((x) => x.modelId === "gpt-4o"));

  const fast = selectModelsForAssistant(items, { purpose: "fast" });
  assert.equal(fast.models[0]!.modelId, "gpt-5-mini");

  // “可用相对”：用户没配 gpt-5 时，gpt-4o 不算被取代，仍可选；只有静态较旧的 claude-3.5 被隐藏。
  const availability = selectModelsForAssistant([{ ...m("gpt-4o"), loaded: true }, { ...m("claude-3-5-haiku-20241022"), loaded: true }, { ...m("gpt-5"), loaded: false }]);
  assert.deepEqual(availability.models.map((x) => x.modelId), ["gpt-4o"]);
  assert.equal(availability.hiddenLegacyCount, 1);

  // 全部都是静态较旧 / 弃用：不能返回空清单，退回完整清单并提示接入新模型。
  const onlyOld = selectModelsForAssistant([{ ...m("gpt-4-turbo"), loaded: true }, { ...m("claude-3-5-haiku-20241022"), loaded: true }]);
  assert.equal(onlyOld.models.length, 2);
  assert.match(onlyOld.guidance, /全部较旧/);

  const images = selectModelsForAssistant(items, { modality: "image" });
  assert.deepEqual(images.models.map((x) => x.modelId), ["gpt-image-1"]);
});

test("自动标签：编程 / 视觉 / 长上下文 / 高性价比", () => {
  const coder = classifyModel(m("qwen3-coder-plus", { contextWindow: 1_000_000, cost: { output: 5 } }));
  assert.ok(coder.tags.includes("coding"));
  assert.ok(coder.tags.includes("long-context"));
  const cheap = classifyModel(m("gpt-5-mini", { cost: { output: 1.6 } }));
  assert.ok(cheap.tags.includes("cost-effective"));
  assert.ok(!classifyModel(m("gpt-4-turbo", { cost: { output: 1 } })).tags.includes("cost-effective"), "较旧模型不标高性价比");
});
