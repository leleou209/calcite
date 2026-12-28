import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createAssistantInspectPorts } from "@calcite/daemon";
import { summarizeToolResult } from "@calcite/copilot";

const root = resolve(import.meta.dirname, "..", "..");
const read = (rel: string): string => readFileSync(resolve(root, rel), "utf8");
const readTree = (relDir: string): string => {
  const out: string[] = [];
  const walk = (curr: string): void => {
    for (const entry of readdirSync(curr, { withFileTypes: true })) {
      const full = join(curr, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) out.push(readFileSync(full, "utf8"));
    }
  };
  walk(resolve(root, relDir));
  return out.join("\n");
};

function item(providerId: string, id: string, extra: Record<string, unknown> = {}) {
  return { providerId, id, name: id, reasoning: false, contextWindow: 128000, maxTokens: 8192, configured: true, loaded: true, ...extra };
}

function portsFor(models: unknown[], modelServiceEnabled = true) {
  const controller = { modelListModels: async () => models, listGraphs: () => [] };
  return createAssistantInspectPorts({
    workspaceDir: "/ws",
    controller: controller as never,
    mounts: { list: () => [] } as never,
    prefabs: {} as never,
    modelServiceEnabled,
    readers: { readWorkspaceFile: () => ({}), searchWorkspaceFiles: () => ({}) },
  });
}

test("AI 助手 list_configured_models：真实端口返回已排序、已标注、默认不含老模型的清单", async () => {
  const ports = portsFor([
    item("deepseek", "deepseek-v3.2"),
    item("deepseek", "deepseek-v4-pro"),
    item("openai", "gpt-4o"),
    item("openai", "gpt-5"),
    item("anthropic", "claude-3-5-sonnet-20241022"),
    item("openai", "gpt-image-1"),
  ]);
  const result = (await ports.listConfiguredModels()) as {
    guidance: string;
    models: Array<{ modelId: string; status: string; tier: string }>;
    hiddenLegacyCount: number;
  };
  const ids = result.models.map((m) => m.modelId);
  assert.ok(ids.includes("gpt-5") && ids.includes("deepseek-v4-pro"));
  assert.ok(!ids.includes("gpt-4o") && !ids.includes("deepseek-v3.2") && !ids.includes("claude-3-5-sonnet-20241022"), "老模型默认隐藏");
  assert.ok(!ids.includes("gpt-image-1"), "绘画模型不混进对话清单");
  assert.equal(result.hiddenLegacyCount, 3);
  assert.equal(result.models[0]!.status, "recommended");
  assert.match(result.guidance, /recommended/);

  const withLegacy = (await ports.listConfiguredModels({ includeLegacy: true })) as { models: Array<{ modelId: string }> };
  assert.ok(withLegacy.models.some((m) => m.modelId === "gpt-4o"));

  const images = (await ports.listConfiguredModels({ modality: "image" })) as { models: Array<{ modelId: string }> };
  assert.deepEqual(images.models.map((m) => m.modelId), ["gpt-image-1"]);
});

test("模型服务未启用时 list_configured_models 返回空清单而不是抛错", async () => {
  const ports = portsFor([], false);
  const result = (await ports.listConfiguredModels()) as { models: unknown[] };
  assert.deepEqual(result.models, []);
});

test("工具卡片摘要兼容新旧契约：数组 / { models, hiddenLegacyCount }", () => {
  const wrap = (payload: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(payload) }], details: {} });
  assert.equal(summarizeToolResult("list_configured_models", wrap(new Array(5).fill({}))), "5 个已配模型");
  assert.equal(
    summarizeToolResult("list_configured_models", wrap({ guidance: "", models: new Array(4).fill({}), hiddenLegacyCount: 6 })),
    "4 个可选模型，已隐藏 6 个较旧模型",
  );
});

test("接线门禁：model.list_models 附带分类；节点自动选模型改为分类择优；助手提示词含选模型铁律", () => {
  const service = read("packages/node-agent/src/model-service.ts");
  assert.match(service, /private classifyWorld\(\)/);
  assert.match(service, /classification: classified\.get\(`\$\{pid\}::\$\{m\.id\}`\)!/);
  assert.match(service, /const best = pickBestModel\(pool, "general", this\.rankings\.getSnapshot\(\)\) \?\? pool\[0\];/);
  assert.doesNotMatch(service, /models\.find\(\(m\) => loadedIds\.includes\(m\.id\)\) \?\? models\[0\]/, "不得再取“第一个已配 Provider 的第一个模型”");
  const context = read("packages/copilot/src/context.ts");
  assert.match(context, /模型选择铁律/);
  assert.match(context, /严禁选择 legacy \/ deprecated/);
  const tools = `${read("packages/copilot/src/tools.ts")}\n${readTree("packages/copilot/src/tools")}`;
  assert.match(tools, /includeLegacy: Type\.Optional\(Type\.Boolean\(\)\)/);
  const ports = `${read("apps/daemon/src/assistant-ports.ts")}\n${readTree("apps/daemon/src/modules/assistant")}`;
  assert.match(ports, /selectModelsForAssistant\(raw, \{ \.\.\.\(options \?\? \{\}\), rankings \}\)/);
});

test("排名数据接线门禁：model.rankings 已在 RPC / bootstrap / 控制器 / 助手端口贯通，Key 不经前端存储", () => {
  const rpc = `${read("packages/rpc/src/methods-v2.ts")}\n${readTree("packages/rpc/src/modules")}`;
  assert.match(rpc, /(?:\.register\("model\.rankings"|"model\.rankings":\s*\{)/);
  assert.match(rpc, /"model\.set_loaded_models"[\s\S]*?"model\.rankings"/);
  const bootstrap = read("apps/daemon/src/bootstrap.ts");
  assert.match(bootstrap, /rankings: \(input\) => modelService\.rankingsAction\(input\)/);
  const service = read("packages/node-agent/src/model-service.ts");
  assert.match(service, /classifyModelCatalog\(all, \{ rankings \}\)/);
  assert.match(service, /pickBestModel\(pool, "general", this\.rankings\.getSnapshot\(\)\)/);
  const ports = `${read("apps/daemon/src/assistant-ports.ts")}\n${readTree("apps/daemon/src/modules/assistant")}`;
  assert.match(ports, /controller\.modelRankingSnapshot\(\)/);
  const rankingService = read("packages/node-agent/src/model-rankings-service.ts");
  assert.match(rankingService, /mode\?: number|0o600/);
  assert.match(rankingService, /split\(apiKey\)\.join\("\*\*\*"\)/, "错误文本里的 Key 必须被抹掉");
});
