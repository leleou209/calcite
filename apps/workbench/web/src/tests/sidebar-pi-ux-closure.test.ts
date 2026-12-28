/**
 * Track S3 · Sidebar / Pi UX Closure 单元测试与防回归门禁：
 * 1) classifyModelMediaCapability：精准区分生图 / 生视频 / 仅对话模型（视觉输入 gpt-4o 不误判为生图）；
 * 2) 过时文案与硬编码路径清零：AssistantDrawer 无「设置 → 基础与模型」、ProviderMenu/Pages 无「请在下方『可选提供商』」、SettingsPage 动态展示实际 agentDir；
 * 3) 多模态能力提示与 JS 沙箱变量提示（input / inputs / text / ctx）门禁；
 * 4) .calcite.json 工作流包导入/导出 UI 门禁 + DemoDaemon & DaemonClient 端到端闭环验证；
 * 5) 全量零原生 <select> 门禁。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  readAssistantUnitSources,
  readInspectorUnitSources,
  readModelsAndProxyUnitSources,
  readPrefabFactoryUnitSources,
  readWorkbenchPagesSources,
} from "./support/read-sources.ts";
import ts from "typescript";
import { DemoDaemon } from "../api/demo-daemon.ts";
import { DaemonClient } from "../api/daemon-client.ts";
import type { Topology } from "../types.ts";

function transpileSlice<T>(source: string, startMarker: string, endMarker: string): T {
  const startIdx = source.indexOf(startMarker);
  const endIdx = source.indexOf(endMarker, startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, `无法定位代码段: ${startMarker} .. ${endMarker}`);
  const slice = source.slice(startIdx, endIdx);
  const transpiled = ts.transpileModule(slice, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      strict: true,
    },
  });
  const exportsObj: Record<string, unknown> = {};
  const fn = new Function("exports", transpiled.outputText);
  fn(exportsObj);
  return exportsObj as unknown as T;
}

const inspectorSource = readInspectorUnitSources();
const assistantDrawerSource = readAssistantUnitSources();
const providerMenuSource = readModelsAndProxyUnitSources();
const pagesSource = readWorkbenchPagesSources();
const prefabFactorySource = readPrefabFactoryUnitSources();

const mediaCapHelpers = transpileSlice<{
  classifyModelMediaCapability: (
    modelId: string,
    providerId?: string,
    inputModalities?: readonly string[],
  ) => "image" | "video" | "chat";
}>(
  inspectorSource,
  "export type ModelMediaCapability",
  "export const TEST_FRAMEWORK_OPTIONS",
);

// ── 1. classifyModelMediaCapability ─────────────────────────────────────────

test("S3-1 classifyModelMediaCapability：精准识别生图模型", () => {
  const { classifyModelMediaCapability } = mediaCapHelpers;
  const imageModels = [
    ["dall-e-3", "openai"],
    ["gpt-image-1", "openai"],
    ["imagen-3.0-generate-002", "google"],
    ["gemini-2.5-flash-image", "google"],
    ["gemini-3-pro-image", "google"],
    ["black-forest-labs/FLUX.1-schnell", "siliconflow"],
    ["flux-pro-1.1", "openrouter"],
    ["sdxl-turbo", "custom"],
    ["stabilityai/stable-diffusion-xl-base-1.0", "siliconflow"],
    ["ideogram-v3", "custom"],
    ["recraft-v3", "custom"],
    ["Kwai-Kolors/Kolors", "siliconflow"],
    ["qwen-image", "dashscope"],
    ["wanx2.1-t2i-turbo", "dashscope"],
    ["cogview-4", "zhipu"],
    ["doubao-seedream-3-0-t2i", "volcengine"],
    // C5：MOSS-Image 此前被误判为纯对话模型。
    ["OpenMOSS-Team/MOSS-Image", "siliconflow"],
    ["moss-image", "custom"],
    ["moss", "siliconflow"],
  ] as const;

  for (const [modelId, providerId] of imageModels) {
    assert.equal(
      classifyModelMediaCapability(modelId, providerId),
      "image",
      `模型 ${modelId} (${providerId}) 应被识别为 image`,
    );
  }
});

test("S3-1 classifyModelMediaCapability：精准识别生视频模型", () => {
  const { classifyModelMediaCapability } = mediaCapHelpers;
  const videoModels = [
    ["veo-2.0-generate-001", "google"],
    ["veo-3", "google"],
    ["sora-2", "openai"],
    ["kling-v2-master", "custom"],
    ["runway-gen3-alpha", "runway"],
    ["luma-ray-2", "luma"],
    ["minimax-video-01", "minimax"],
    ["wan-video-2.1", "dashscope"],
    ["wan2.1-t2v-14b", "siliconflow"],
    ["doubao-seedance-1-0", "volcengine"],
  ] as const;

  for (const [modelId, providerId] of videoModels) {
    assert.equal(
      classifyModelMediaCapability(modelId, providerId),
      "video",
      `模型 ${modelId} (${providerId}) 应被识别为 video`,
    );
  }
});

test("S3-1 classifyModelMediaCapability：普通对话与视觉理解 LLM 严格归类为 chat", () => {
  const { classifyModelMediaCapability } = mediaCapHelpers;
  const chatModels: Array<[string, string, string[]?]> = [
    ["deepseek-chat", "deepseek", ["text"]],
    ["deepseek-reasoner", "deepseek", ["text"]],
    ["claude-sonnet-4", "anthropic", ["text", "image"]],
    ["claude-3-5-sonnet-20241022", "anthropic", ["text", "image"]],
    ["gpt-4o", "openai", ["text", "image"]],
    ["gpt-4.1-mini", "openai", ["text", "image"]],
    ["qwen-plus", "dashscope", ["text"]],
    ["qwen2.5-vl-72b", "dashscope", ["text", "image"]],
    ["gemini-2.5-pro", "google", ["text", "image"]],
  ];

  for (const [modelId, providerId, inputModalities] of chatModels) {
    assert.equal(
      classifyModelMediaCapability(modelId, providerId, inputModalities),
      "chat",
      `对话模型 ${modelId} 不应误判为生图/生视频`,
    );
  }
});

// ── 2. 过时文案与硬编码路径防回归门禁 ────────────────────────────────────────

test("S3-2 过时文案清零：AssistantDrawer 与 ProviderMenu/Pages 文案准确一致", () => {
  assert.doesNotMatch(assistantDrawerSource, /设置 → 基础与模型/, "AssistantDrawer 不得残留过时的「设置 → 基础与模型」");
  assert.match(assistantDrawerSource, /设置 → 模型与路由/);

  assert.doesNotMatch(providerMenuSource, /请在下方『可选提供商』/, "ProviderMenu 不得残留过时的「请在下方『可选提供商』」");
  assert.doesNotMatch(pagesSource, /请在下方『可选提供商』/, "Pages 不得残留过时的「请在下方『可选提供商』」");
  assert.match(providerMenuSource, /\+ 添加提供商 \/ 兼容端点/);
  assert.match(providerMenuSource, /\+ Add Provider \/ Compatible Endpoint/);
});

test("S3-3 SettingsPage 展示真实 agentDir，且 OnboardingChecklist 支持 hidden 隐藏", () => {
  assert.match(pagesSource, /data-testid="settings-agent-dir"/);
  assert.doesNotMatch(
    pagesSource,
    /<span className="mono">~\/\.calcite\/agent<\/span>/,
    "SettingsPage 不得硬编码 ~/.calcite/agent 文本节点",
  );
  assert.match(pagesSource, /agentDir\?\.trim\(\)\s*\|\|\s*"~\/\.calcite\/agent"/);
  assert.match(pagesSource, /export function OnboardingChecklist\([\s\S]*?hidden\?:\s*boolean/);
  assert.match(pagesSource, /calcite\.quickstart\.open/);
});

// ── 3. 多模态能力提示与 JS 沙箱变量提示 ──────────────────────────────────────

test("S3-4 Inspector 多模态能力标签/提示与 JS 沙箱变量说明（Inspector + PrefabFactory）", () => {
  assert.match(inspectorSource, /data-testid="media-model-capability-hint"/);
  assert.match(inspectorSource, /data-testid="media-model-open-settings-btn"/);
  assert.match(inspectorSource, /\[生图\]/);
  assert.match(inspectorSource, /\[生视频\]/);
  assert.match(inspectorSource, /\[仅对话 · 不可生图\]/);
  assert.match(inspectorSource, /input \/ inputs \/ text \/ ctx/);
  assert.match(prefabFactorySource, /input \/ inputs \/ text \/ ctx/);
});

// ── 4. .calcite.json 导入/导出 UI 与零原生 <select> 门禁 ─────────────────────

test("S3-5 Pages.tsx 具备 .calcite.json 导入/导出入口，且所有目标组件零原生 <select>", () => {
  assert.match(pagesSource, /data-testid="export-graph-bundle-btn"/);
  assert.match(pagesSource, /data-testid="import-graph-bundle-btn"/);
  assert.match(pagesSource, /workspace\.export_graph/);
  assert.match(pagesSource, /workspace\.import_graph/);
  assert.match(pagesSource, /portable:\s*true/);
  assert.match(pagesSource, /accept="\.json,\.calcite\.json"/);

  for (const [name, src] of [
    ["AssistantDrawer.tsx", assistantDrawerSource],
    ["Pages.tsx", pagesSource],
    ["ProviderMenu.tsx", providerMenuSource],
    ["Inspector.tsx", inspectorSource],
    ["PrefabFactory.tsx", prefabFactorySource],
  ] as const) {
    assert.doesNotMatch(src, /<select[\s>]/i, `${name} 不得包含原生 <select>`);
  }
});

// ── 5. DemoDaemon & DaemonClient 导出/导入工作流包闭环测试 ────────────────────

test("S3-6 DemoDaemon workspace.export_graph / import_graph 便携脱敏与安全剥离闭环", async () => {
  const daemon = new DemoDaemon();
  const created = await daemon.rpc<{ graphId: string }>("workspace.create_graph", {
    graphId: "s3-bundle-src",
    name: "多模态审核流",
  });
  const loaded = await daemon.rpc<{ graph: Topology }>("graph.load", { graphId: created.graphId });

  // 写入一个带外部挂载授权的自定义节点
  await daemon.rpc("graph.apply", {
    graphId: created.graphId,
    baseVersion: loaded.graph.version,
    idempotencyKey: "s3-add-node",
    ops: [
      {
        op: "add_custom_node",
        uid: "n_secret",
        primitive: "worker",
        config: {
          label: "带授权节点",
          mountGrants: [{ alias: "external-repo", access: "ro" }],
          source: { mode: "files", filePath: "C:\\Users\\alice\\secret.txt" },
        },
      },
    ],
  });

  const exported = await daemon.rpc<{
    portable: boolean;
    graph: Topology;
    sanitized?: { strippedMountGrants?: number; strippedPaths?: number };
  }>("workspace.export_graph", { graphId: created.graphId, portable: true });

  assert.equal(exported.portable, true);
  assert.equal(exported.sanitized?.strippedMountGrants, 1);
  assert.equal(exported.sanitized?.strippedPaths, 1);
  assert.equal((exported.graph.nodes.n_secret?.overrides as Record<string, unknown>)?.mountGrants, undefined);

  // 构造含外部挂载授权的待导入包，确认导入时会强制剥离并给出安全警告
  const bundleWithGrant = {
    ...exported,
    graph: {
      ...exported.graph,
      nodes: {
        ...exported.graph.nodes,
        n_secret: {
          ...exported.graph.nodes.n_secret!,
          overrides: {
            ...exported.graph.nodes.n_secret!.overrides,
            mountGrants: [{ alias: "host-root", access: "rw" }],
          },
        },
      },
    },
  };

  const imported = await daemon.rpc<{
    graphId: string;
    name: string;
    strippedMountGrants?: number;
    warnings?: string[];
  }>("workspace.import_graph", { bundle: bundleWithGrant });

  assert.ok(imported.graphId && imported.graphId !== created.graphId);
  assert.equal(imported.name, "多模态审核流");
  assert.equal(imported.strippedMountGrants, 1);
  assert.ok((imported.warnings?.length ?? 0) > 0);
});

test("S3-7 DaemonClient exportGraph / importGraph RPC 包装参数精准转发", async () => {
  const calls: Array<{ method: string; params: unknown }> = [];
  const client = new DaemonClient({
    baseUrl: "http://127.0.0.1:19420",
    token: "test-token",
    fetchImpl: async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown };
      calls.push({ method: req.method, params: req.params });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          jsonrpc: "2.0",
          id: 1,
          result: req.method === "workspace.export_graph"
            ? { graph: { id: "g1", name: "G1", nodes: {}, edges: {} }, portable: true }
            : { graphId: "g1-imported", name: "G1", version: 1, importedCustomPrefabs: 0, strippedMountGrants: 0 },
        }),
        text: async () => "",
      };
    },
  });

  await client.exportGraph("g1", { portable: true });
  await client.importGraph({ bundle: { graph: { id: "g1", nodes: {}, edges: {} } }, name: "G1" });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { method: "workspace.export_graph", params: { graphId: "g1", portable: true } });
  assert.deepEqual(calls[1], {
    method: "workspace.import_graph",
    params: { bundle: { graph: { id: "g1", nodes: {}, edges: {} } }, name: "G1" },
  });
});
