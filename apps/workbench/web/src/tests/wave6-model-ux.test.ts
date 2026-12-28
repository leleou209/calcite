/**
 * Wave 6 · Track C1 · W6-4 / W6-5 模型中心与节点 Markdown 真源纯逻辑 + 静态门禁。
 *
 * 覆盖用户实机指出的 3 处痛点：
 *  1) 节点下拉混入未写 Key 的海量模型 → `filterLoadedModels` 唯一口径；
 *  2) 添加模型缺 OpenAI 兼容中文说明 / URL 格式转换 → `formatProtocolLabel` + `previewNormalizedBaseUrl`；
 *  3) 未区分「已载入模型」与「可选提供商」→ ProviderMenu 双区静态门禁；
 *  4) Inspector「Markdown 真源」页签静态门禁。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readCanvasUnitSources,
  readEditorsAndTerminalUnitSources,
  readInspectorUnitSources,
  readModelsAndProxyUnitSources,
  readWorkbenchPagesSources,
  readWorkbenchShellSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import { resolve } from "node:path";
import {
  OPENAI_COMPAT_PROTOCOL_LABEL,
  filterLoadedModels,
  formatProtocolLabel,
  previewNormalizedBaseUrl,
  type LoadedModelCatalogItem,
} from "../components/wave3-ui-logic.ts";

const read = (path: string): string => readFileSync(resolve(import.meta.dirname, path), "utf8");

function model(
  overrides: Partial<LoadedModelCatalogItem> & Pick<LoadedModelCatalogItem, "providerId" | "id">,
): LoadedModelCatalogItem {
  return {
    name: overrides.id,
    reasoning: false,
    contextWindow: 128000,
    maxTokens: 8192,
    configured: true,
    ...overrides,
  };
}

// ── 1. filterLoadedModels：唯一口径 ─────────────────────────────────

test("W6-4 filterLoadedModels：已配 Key 且 loaded 为 true/undefined 的模型保留", () => {
  const models = [
    model({ providerId: "deepseek", id: "deepseek-chat", loaded: true }),
    model({ providerId: "deepseek", id: "deepseek-reasoner" }),
  ];
  const loaded = filterLoadedModels(models);
  assert.deepEqual(loaded.map((item) => item.id), ["deepseek-chat", "deepseek-reasoner"]);
});

test("W6-4 filterLoadedModels：未写 Key 的模型（configured=false）全部剔除", () => {
  const models = [
    model({ providerId: "openai", id: "gpt-5.1", configured: false }),
    model({ providerId: "anthropic", id: "claude-opus-5", configured: false }),
    model({ providerId: "deepseek", id: "deepseek-chat", configured: true }),
  ];
  const loaded = filterLoadedModels(models);
  assert.deepEqual(loaded.map((item) => item.id), ["deepseek-chat"]);
});

test("W6-4 filterLoadedModels：已配 Key 但显式 loaded=false 的模型剔除", () => {
  const models = [
    model({ providerId: "deepseek", id: "on", loaded: true }),
    model({ providerId: "deepseek", id: "off", loaded: false }),
    model({ providerId: "deepseek", id: "default" }),
  ];
  assert.deepEqual(filterLoadedModels(models).map((item) => item.id), ["on", "default"]);
});

test("W6-4 filterLoadedModels：1700 个内置模型未配 Key 时已载入池为 0", () => {
  const catalog = Array.from({ length: 1700 }, (_, index) =>
    model({ providerId: `builtin-${index % 20}`, id: `model-${index}`, configured: false }),
  );
  catalog.push(model({ providerId: "ollama-local", id: "qwen2.5-coder:14b", loaded: true }));
  const loaded = filterLoadedModels(catalog);
  assert.equal(loaded.length, 1, "节点下拉只能看到唯一真正可用的本地模型");
  assert.equal(loaded[0]!.id, "qwen2.5-coder:14b");
});

// ── 2. formatProtocolLabel：协议中文标签 ───────────────────────────

test("W6-4 formatProtocolLabel：OpenAI 兼容含中文说明与 openai-compatible 别名", () => {
  assert.equal(formatProtocolLabel("openai-completions"), OPENAI_COMPAT_PROTOCOL_LABEL);
  assert.equal(formatProtocolLabel("openai-compatible"), OPENAI_COMPAT_PROTOCOL_LABEL);
  assert.match(formatProtocolLabel("openai-compatible"), /OpenAI 兼容格式/);
  assert.match(formatProtocolLabel("openai-compatible"), /Chat Completions/);
  assert.match(formatProtocolLabel("openai-compatible"), /Ollama/);
});

test("W6-4 formatProtocolLabel：Responses / Anthropic / Gemini 均有清晰中文", () => {
  assert.equal(formatProtocolLabel("openai-responses"), "OpenAI Responses API（新版响应协议）");
  assert.equal(formatProtocolLabel("anthropic-messages"), "Anthropic Messages 格式（Claude 官方/中转）");
  assert.equal(formatProtocolLabel("google-generative-ai"), "Google Gemini 格式");
  assert.equal(formatProtocolLabel(undefined), OPENAI_COMPAT_PROTOCOL_LABEL);
});

// ── 3. previewNormalizedBaseUrl：URL 规整预览 ──────────────────────

test("W6-4 previewNormalizedBaseUrl：剥离 /chat/completions 并给出中文提示", () => {
  const preview = previewNormalizedBaseUrl("https://api.deepseek.com/v1/chat/completions", "openai-completions");
  assert.equal(preview.baseUrl, "https://api.deepseek.com/v1");
  assert.equal(preview.changed, true);
  assert.match(preview.hint ?? "", /自动移除路径后缀/);
  assert.match(preview.hint ?? "", /保存与拉取时将自动规整/);
});

test("W6-4 previewNormalizedBaseUrl：剥离 /models 与 /responses /messages", () => {
  assert.equal(previewNormalizedBaseUrl("https://api.x.com/v1/models", "openai-completions").baseUrl, "https://api.x.com/v1");
  assert.equal(previewNormalizedBaseUrl("https://api.openai.com/v1/responses", "openai-responses").baseUrl, "https://api.openai.com/v1");
  assert.equal(previewNormalizedBaseUrl("https://api.anthropic.com/v1/messages", "anthropic-messages").baseUrl, "https://api.anthropic.com/v1");
});

test("W6-4 previewNormalizedBaseUrl：裸域名对 OpenAI 兼容协议补 /v1，Anthropic 保持裸域", () => {
  const openai = previewNormalizedBaseUrl("https://api.deepseek.com", "openai-completions");
  assert.equal(openai.baseUrl, "https://api.deepseek.com/v1");
  assert.equal(openai.changed, true);
  assert.match(openai.hint ?? "", /补全 \/v1/);

  // 未显式传协议时按默认 OpenAI 兼容格式处理（协议下拉首项）。
  assert.equal(previewNormalizedBaseUrl("https://api.deepseek.com").baseUrl, "https://api.deepseek.com/v1");

  const anthropic = previewNormalizedBaseUrl("https://api.anthropic.com", "anthropic-messages");
  assert.equal(anthropic.baseUrl, "https://api.anthropic.com");
  assert.equal(anthropic.changed, false);
});

test("W6-4 previewNormalizedBaseUrl：/paas/v4 等非端点路径完整保留", () => {
  const preview = previewNormalizedBaseUrl("https://open.bigmodel.cn/api/paas/v4/", "openai-compatible");
  assert.equal(preview.baseUrl, "https://open.bigmodel.cn/api/paas/v4");
  assert.equal(preview.changed, true);
  assert.equal(previewNormalizedBaseUrl("https://open.bigmodel.cn/api/paas/v4", "openai-compatible").baseUrl, "https://open.bigmodel.cn/api/paas/v4");
});

test("W6-4 previewNormalizedBaseUrl：空输入安全返回", () => {
  assert.deepEqual(previewNormalizedBaseUrl("   ", "openai-completions"), { baseUrl: "", changed: false });
});

// ── 4. 静态门禁：ProviderMenu 双区 / OpenAI 兼容向导 ────────────────

test("W6-4 ProviderMenu：已载入池与可选提供商双区分离 + 精确摘要", () => {
  const source = readModelsAndProxyUnitSources();
  assert.match(source, /data-testid="provider-menu"/);
  assert.match(source, /data-testid="loaded-models-section"/);
  assert.match(source, /data-testid="provider-catalog-section"/);
  assert.match(source, /data-testid="loaded-models-summary"/);
  assert.match(source, /已载入 \$\{(?:props\.)?loadedModels\.length\} 个可用模型 · 来自 \$\{(?:readyProviderIds\.size|props\.readyProviderCount)\} 家已就绪提供商/);
  assert.match(source, /filterLoadedModels/);
  assert.match(source, /还没有载入任何可用模型/);
  assert.match(source, /model\.set_loaded_models/);
  assert.match(source, /从已载入池移除/);
});

test("W6-4 ProviderMenu：5 预设 + 中文协议 + URL 预览 + 拉取 /models", () => {
  const source = readModelsAndProxyUnitSources();
  for (const label of ["OpenAI 兼容中转", "DeepSeek", "硅基流动 SiliconFlow", "OpenRouter", "本地 Ollama"]) {
    assert.ok(source.includes(label), `缺少预设芯片：${label}`);
  }
  assert.match(source, /data-testid="discover-remote-models-btn"/);
  assert.match(source, /model\.discover_remote/);
  assert.match(source, /formatProtocolLabel/);
  assert.match(source, /previewNormalizedBaseUrl/);
  assert.match(source, /data-testid="base-url-preview"/);
  assert.match(source, /data-testid="remove-loaded-model-btn"/);
  assert.doesNotMatch(source, /window\.confirm\s*\(/);
  assert.doesNotMatch(source, /（未配）/);
});

// ── 5. 静态门禁：Inspector / NodeFocusStudio 严格过滤 + Markdown ──

test("W6-5 Inspector：模型下拉只列 filterLoadedModels，并明确「已载入」口径", () => {
  const source = readInspectorUnitSources();
  assert.match(source, /filterLoadedModels\(server\.models\)/);
  assert.match(source, /groupModelsByProvider\(\s*loadedModels/);
  assert.match(source, /已载入 \{loadedModels\.length\} 个可用模型/);
  assert.match(source, /当前绑定（未载入）/);
  assert.match(source, /data-testid="inspector-go-load-models"/);
  assert.match(source, /前往设置载入模型/);
  assert.doesNotMatch(source, /（未配）/);
  // 绝不能再把全量目录直接传给分组函数。
  assert.doesNotMatch(source, /groupModelsByProvider\(\s*server\.models/);
});

test("W6-5 / W10 Inspector：模型筛选严格只列已载入，且精简为设置/输出 2-Tab 并提供大窗编辑器入口", () => {
  const source = readInspectorUnitSources();
  assert.match(source, /data-testid="inspector-tabs"/);
  assert.match(source, /data-testid="inspector-open-editor-btn"/);
  assert.match(source, /"context\.read"/);
  assert.match(source, /"context\.write"/);
  assert.doesNotMatch(source, /window\.confirm\s*\(/);
});

test("W6-5 NodeFocusStudio：节点模型选择器同样严格只列已载入模型", () => {
  const source = readEditorsAndTerminalUnitSources();
  assert.match(source, /filterLoadedModels\(server\.models\)/);
  assert.match(source, /groupModelsByProvider\(loadedModels/);
  assert.match(source, /已载入 \{loadedModelCount\} 个可用模型/);
  assert.match(source, /当前绑定（未载入）/);
  assert.match(source, /前往设置载入模型/);
  assert.doesNotMatch(source, /（未配）/);
  assert.doesNotMatch(source, /groupModelsByProvider\(\s*server\.models/);
});

test("W6 Stage 4 回归防线：Settings KERNEL/ROUTING 严格只列已载入提供商与模型", () => {
  const source = readWorkbenchPagesSources();
  assert.match(source, /import \{ filterLoadedModels \} from "(?:\.|\.\.\/\.\.\/components)\/wave3-ui-logic\.ts"/);
  assert.match(source, /data-testid="routing-default-provider"/);
  assert.match(source, /readyProviderList\.map/);
  assert.match(source, /onModelsSyncedRef\.current\?\.\(nextProviders, nextModels\)/);
  // 防无限渲染循环：loadModelConfig 绝不能把 onModelsSynced 放进依赖数组。
  assert.match(source, /setModelError\(`模型目录加载失败[\s\S]*?\},\s*\[props\.transport\]\);/);
  const appSource = readWorkbenchShellSources();
  assert.match(appSource, /const handleModelsSynced = useCallback\(/);
  assert.match(appSource, /onModelsSynced=\{handleModelsSynced\}/);
});

test("W6 / W10 Stage 4 回归防线：1440px 顶栏防裁切 + 节点属性栏需显式打开（单击/拖拽不误弹出）+ 项目切换自动关闭弹窗", () => {
  const css = readWorkbenchStylesBundle();
  assert.match(css, /justify-content:\s*safe center/);
  assert.match(css, /@media \(max-width:\s*1580px\)/);

  const appSource = readWorkbenchShellSources();
  assert.match(appSource, /const \[inspectorOpen, setInspectorOpen\] = useState\(false\);/);
  assert.match(appSource, /const openInspector = useCallback\(/);
  assert.match(appSource, /if \(inspectorOpen && interactionState\.selectedNodeUid\)/);
  assert.match(appSource, /const inspectorVisible = !assistantOpen && !governanceOpen(?: && !assistantContextOpen)? && inspectorOpen && Boolean\(inspNode\);/);
  assert.doesNotMatch(appSource, /if \(!interactionState\.selectedNodeUid\) return;\s*setAssistantOpen\(false\)/);

  const canvasSource = readCanvasUnitSources();
  assert.match(canvasSource, /onNodeDoubleClick=\{\(_, node\) =>/);
  assert.match(canvasSource, /data-testid="canvas-open-inspector-btn"/);

  const ctxSource = read("../components/CanvasContextMenu.tsx");
  assert.match(ctxSource, /data-testid="ctx-open-inspector"/);

  const modalSource = readWorkbenchShellSources();
  assert.match(modalSource, /whiteSpace:\s*"nowrap"/);
});
