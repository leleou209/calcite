/**
 * Track A：Unity [SerializeField] / ComfyUI 风格调值菜单（exposedControls + paramValues）
 * 覆盖 PrefabRegistry 按键合并/差异/推回、param-interpolation 绑定与插值、原型污染防护、
 * 零污染保证，以及 MessageFlowRuntimeV2 端到端执行接入。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CompiledNodePlan,
  ExecutorFactoryV2,
  ExposedControlDef,
  GraphTopologyDef,
  NodeConfig,
  NodeInstanceDef,
} from "@calcite/contract";
import { SlotArchiveStore } from "@calcite/archive";
import { PrefabRegistry } from "@calcite/prefab";
import {
  MessageFlowRuntimeV2,
  applyExposedParamsToConfig,
  interpolateParamTemplates,
  resolveEffectiveParamValues,
} from "@calcite/runtime";

function makeBaseConfig(patch: Partial<NodeConfig> = {}): NodeConfig {
  return {
    label: "测试节点",
    persona: "你是一位专注 {{domain}} 的资深工程师，保留 {{unknown_var}}",
    toolMode: "readonly",
    tools: ["read"],
    references: [],
    outputContract: { mode: "text" },
    joinPolicy: "AND",
    retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
    blackboardReads: [],
    blackboardWrites: [],
    workspaceIsolation: "shared",
    snapshotBeforeRun: false,
    ...patch,
  };
}

function makeChamberInlineGraph(): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: "ch_media_studio",
    name: "视觉出图室",
    profileTags: [],
    version: 1,
    maxLoopCount: 2,
    blackboard: {},
    nodes: {
      __chamber_in__: {
        uid: "__chamber_in__",
        primitive: "source",
        overrides: { label: "入口总排", toolMode: "none" },
        lifecycle: "active",
        execMode: "active",
      },
      img1: {
        uid: "img1",
        primitive: "worker",
        overrides: {
          label: "生图工位",
          persona: "视觉设计师",
          mediaGen: { kind: "image", aspectRatio: "1:1", count: 1, prompt: "原始画作" },
          exposedControls: [
            {
              key: "ratio",
              label: "画幅",
              type: "select",
              bindPath: "mediaGen.aspectRatio",
              defaultValue: "1:1",
            },
          ],
          paramValues: { ratio: "1:1", style: "watercolor" },
        },
        lifecycle: "active",
        execMode: "active",
      },
      w1: {
        uid: "w1",
        primitive: "worker",
        overrides: { label: "文案工位", persona: "默认文案" },
        lifecycle: "active",
        execMode: "active",
      },
      __chamber_out__: {
        uid: "__chamber_out__",
        primitive: "sink",
        overrides: { label: "出口总排", toolMode: "none" },
        lifecycle: "active",
        execMode: "active",
      },
    },
    edges: {
      e1: { id: "e1", from: "__chamber_in__", to: "img1", kind: "required", enabled: true },
      e2: { id: "e2", from: "img1", to: "w1", kind: "required", enabled: true },
      e3: { id: "e3", from: "w1", to: "__chamber_out__", kind: "required", enabled: true },
    },
  };
}

// ═══════════════════════════════════════════════════════════
// 1. PrefabRegistry：paramValues 按键合并 + undefined 局部清除 + diffOverrides + applyOverridesToPrefab
// ═══════════════════════════════════════════════════════════

test("PrefabRegistry: defaults.paramValues + variant + instance overrides 按键合并、局部还原与 diffOverrides", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-exposed-prefab-"));
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();

    const baseControls: ExposedControlDef[] = [
      {
        key: "aspectRatio",
        label: "画幅比例",
        type: "select",
        bindPath: "mediaGen.aspectRatio",
        defaultValue: "16:9",
        options: [
          { value: "16:9", label: "16:9 横屏" },
          { value: "9:16", label: "9:16 竖屏" },
          { value: "1:1", label: "1:1 方图" },
        ],
      },
      {
        key: "count",
        label: "生成张数",
        type: "slider",
        bindPath: "mediaGen.count",
        defaultValue: 2,
        min: 1,
        max: 8,
        step: 1,
        unit: "张",
      },
      {
        key: "seed",
        label: "随机种子",
        type: "seed",
        bindPath: "mediaGen.seed",
        defaultValue: 42,
      },
    ];

    prefabs.save({
      id: "ws:poster-maker",
      name: "海报工位",
      description: "带 ComfyUI 调值菜单的绘图预制件",
      category: "agent",
      icon: "image",
      primitive: "worker",
      defaults: {
        label: "海报工位",
        persona: "海报视觉设计",
        mediaGen: { kind: "image", prompt: "赛博城市 {{mood}}" },
        exposedControls: baseControls,
        paramValues: { aspectRatio: "16:9", count: 2, seed: 42 },
      },
    });

    // Variant 仅覆写部分 paramValues 键，保留基类其余键与 exposedControls
    prefabs.save({
      id: "ws:poster-maker-vertical",
      name: "竖版海报变体",
      description: "继承海报工位并调整默认画幅",
      category: "agent",
      icon: "image",
      primitive: "worker",
      extendsPrefabId: "ws:poster-maker",
      defaults: {
        paramValues: { aspectRatio: "9:16" },
      },
    });

    // 1) 实例仅覆写 count：应保留 variant 的 aspectRatio="9:16" 和 base 的 seed=42
    const inst: NodeInstanceDef = {
      uid: "n1",
      prefabId: "ws:poster-maker-vertical",
      primitive: "worker",
      overrides: {
        paramValues: { count: 4 },
      },
      lifecycle: "active",
      execMode: "active",
    };

    const resolved = prefabs.resolveInstance(inst);
    assert.deepEqual(resolved.paramValues, {
      aspectRatio: "9:16",
      count: 4,
      seed: 42,
    });
    assert.equal(resolved.exposedControls?.length, 3);

    // 2) 实例将单个参数设为 undefined：仅移除该键，保留其余合并参数
    const instUnset: NodeInstanceDef = {
      ...inst,
      overrides: {
        paramValues: {
          seed: undefined as unknown as number,
          count: 6,
        },
      },
    };
    const resolvedUnset = prefabs.resolveInstance(instUnset);
    assert.deepEqual(resolvedUnset.paramValues, {
      aspectRatio: "9:16",
      count: 6,
    });
    assert.equal(Object.prototype.hasOwnProperty.call(resolvedUnset.paramValues, "seed"), false);

    // 3) diffOverrides：改回与预制件相同的值不产生假差异
    const sameProbe: NodeInstanceDef = {
      ...inst,
      overrides: { paramValues: { aspectRatio: "9:16", count: 2 } },
    };
    assert.deepEqual(prefabs.diffOverrides(sameProbe), []);

    // 改单个参数时产生精准 paramValues diff（包含合并后的完整对象视图）
    const diffs = prefabs.diffOverrides(inst);
    assert.equal(diffs.length, 1);
    assert.equal(diffs[0]!.field, "paramValues");
    assert.deepEqual(diffs[0]!.prefabValue, { aspectRatio: "9:16", count: 2, seed: 42 });
    assert.deepEqual(diffs[0]!.instanceValue, { aspectRatio: "9:16", count: 4, seed: 42 });

    // 4) applyOverridesToPrefab 推回 paramValues：按键合并而非整对象覆盖
    const { updatedPrefab, updatedInstance } = prefabs.applyOverridesToPrefab(inst, ["paramValues"]);
    assert.deepEqual(updatedPrefab.defaults.paramValues, { aspectRatio: "9:16", count: 4 });
    assert.equal(updatedInstance.overrides.paramValues, undefined);

    // 5) exposedControls 保持数组整值覆盖语义
    const customControlsInst: NodeInstanceDef = {
      ...inst,
      overrides: {
        exposedControls: [
          { key: "onlyOne", label: "仅一项", type: "text", defaultValue: "ok" },
        ],
      },
    };
    assert.equal(prefabs.resolveInstance(customControlsInst).exposedControls?.length, 1);
    assert.equal(prefabs.resolveInstance(customControlsInst).exposedControls?.[0]?.key, "onlyOne");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// 2. applyExposedParamsToConfig：bindPath、chamber 绑定与 {{key}} 插值
// ═══════════════════════════════════════════════════════════

test("applyExposedParamsToConfig: bindPath 绑定、模板插值与保留未知占位符", () => {
  const original = makeBaseConfig({
    persona: "负责 {{ domain }} 设计；严禁破坏 {{keep_me}} 与 {{ input }}",
    thinkingLevel: "low",
    mediaGen: {
      kind: "image",
      prompt: "绘制 {{style}} 风格主视觉，分辨率 {{ res }}，保留 {{externalVar}}",
      negativePrompt: "避免 {{ bad_element }}",
      aspectRatio: "1:1",
      count: 1,
    },
    verifier: {
      mode: "ai_verify",
      quotaLoop: { enabled: true, targetCount: 1, maxRounds: 3 },
    },
    script: {
      runtime: "command",
      command: "echo {{domain}} {{strict}} {{missing}}",
      code: "const n = {{batchSize}}; // {{untouched}}",
    },
    source: {
      defaultContent: "目标领域：{{domain}} / {{rawPlaceholder}}",
    },
    exposedControls: [
      { key: "domain", label: "领域", type: "text", defaultValue: "游戏美术" },
      { key: "style", label: "风格", type: "text", defaultValue: "赛博朋克" },
      { key: "res", label: "分辨率", type: "select", bindPath: "mediaGen.resolution", defaultValue: "2K" },
      { key: "ratio", label: "画幅", type: "select", bindPath: "mediaGen.aspectRatio", defaultValue: "4:3" },
      { key: "batchSize", label: "生成数", type: "number", bindPath: "mediaGen.count", defaultValue: 2 },
      { key: "quotaTarget", label: "达标配额", type: "number", bindPath: "verifier.quotaLoop.targetCount", defaultValue: 3 },
      { key: "thinking", label: "思考深度", type: "select", bindPath: "thinkingLevel", defaultValue: "high" },
      { key: "strict", label: "严格模式", type: "boolean", defaultValue: false },
      { key: "bad_element", label: "负面词", type: "text", defaultValue: "模糊水印" },
    ],
    paramValues: {
      ratio: "16:9",
      batchSize: 4,
      quotaTarget: 5,
      strict: true,
    },
  });

  // 也测试动态 source.prompt 字段
  (original.source as unknown as Record<string, unknown>).prompt = "来源提示词：{{ style }} / {{unknown}}";

  const beforeSnapshot = structuredClone(original);
  const applied = applyExposedParamsToConfig(original);

  // 零污染保证：原 config 完全未改动
  assert.deepEqual(original, beforeSnapshot);
  assert.notEqual(applied, original);

  // bindPath 生效
  assert.equal(applied.mediaGen?.aspectRatio, "16:9");
  assert.equal(applied.mediaGen?.count, 4);
  assert.equal(applied.mediaGen?.resolution, "2K");
  assert.equal(applied.verifier?.quotaLoop?.targetCount, 5);
  // thinkingLevel 未在 paramValues 中显式指定，但 bindPath 读取到了原值 "low"（优先于 defaultValue "high"）
  assert.equal(applied.thinkingLevel, "low");

  // {{key}} 与 {{ key }} 模板插值生效，未知占位符完整保留
  assert.equal(applied.persona, "负责 游戏美术 设计；严禁破坏 {{keep_me}} 与 {{ input }}");
  assert.equal(applied.mediaGen?.prompt, "绘制 赛博朋克 风格主视觉，分辨率 2K，保留 {{externalVar}}");
  assert.equal(applied.mediaGen?.negativePrompt, "避免 模糊水印");
  assert.equal(applied.script?.command, "echo 游戏美术 true {{missing}}");
  assert.equal(applied.script?.code, "const n = 4; // {{untouched}}");
  assert.equal(applied.source?.defaultContent, "目标领域：游戏美术 / {{rawPlaceholder}}");
  assert.equal(
    (applied.source as unknown as Record<string, unknown>).prompt,
    "来源提示词：赛博朋克 / {{unknown}}",
  );

  // 解析后的 paramValues 已注入克隆配置
  assert.deepEqual(applied.paramValues, {
    domain: "游戏美术",
    style: "赛博朋克",
    res: "2K",
    ratio: "16:9",
    batchSize: 4,
    quotaTarget: 5,
    thinking: "low",
    strict: true,
    bad_element: "模糊水印",
  });
});

test("applyExposedParamsToConfig: persona bindPath 直接覆写且支持二次插值", () => {
  const cfg = makeBaseConfig({
    persona: "旧人设",
    exposedControls: [
      { key: "role", label: "角色", type: "text", defaultValue: "架构师" },
      {
        key: "customPersona",
        label: "人设模板",
        type: "textarea",
        bindPath: "persona",
        defaultValue: "你是首席{{role}}",
      },
    ],
    paramValues: {
      customPersona: "你是精通图形学的{{ role }}",
    },
  });

  const applied = applyExposedParamsToConfig(cfg);
  assert.equal(applied.persona, "你是精通图形学的架构师");
  assert.equal(cfg.persona, "旧人设");
});

test("applyExposedParamsToConfig: chamber:<innerUid>:<fieldPath> 绑定与内部 paramValues 同步", () => {
  const inlineGraph = makeChamberInlineGraph();
  const chamberConfig = makeBaseConfig({
    label: "视觉出图室",
    toolMode: "none",
    tools: [],
    subgraph: {
      mode: "chamber",
      targetGraphId: "ch_media_studio",
      inputMap: { __chamber_in__: "in" },
      outputMap: { __chamber_out__: "out" },
      inlineGraph,
    },
    exposedControls: [
      {
        key: "outerRatio",
        label: "外露画幅",
        type: "select",
        bindPath: "chamber:img1:mediaGen.aspectRatio",
        defaultValue: "16:9",
      },
      {
        key: "outerStyle",
        label: "外露风格参数",
        type: "text",
        bindPath: "chamber:img1:paramValues.style",
        defaultValue: "oil_painting",
      },
      {
        key: "writerPersona",
        label: "内部文案人设",
        type: "textarea",
        bindPath: "chamber:w1:persona",
        defaultValue: "资深广告文案",
      },
    ],
    paramValues: {
      outerRatio: "9:16",
      outerStyle: "ink_wash",
      writerPersona: "极简主义文案总监",
    },
  });

  const beforeInlineSnapshot = structuredClone(inlineGraph);
  const applied = applyExposedParamsToConfig(chamberConfig);

  // 原始 chamber inlineGraph 绝不被污染
  assert.deepEqual(chamberConfig.subgraph?.inlineGraph, beforeInlineSnapshot);

  // 内部节点 overrides 被准确写入
  const appliedImg1 = applied.subgraph?.inlineGraph?.nodes.img1;
  const appliedW1 = applied.subgraph?.inlineGraph?.nodes.w1;
  assert.equal(appliedImg1?.overrides.mediaGen?.aspectRatio, "9:16");
  // img1 自身有 exposedControl.bindPath === "mediaGen.aspectRatio" (key="ratio")，应同步更新避免二次覆盖
  assert.equal(appliedImg1?.overrides.paramValues?.ratio, "9:16");
  // chamber:img1:paramValues.style 直接合并到 img1.overrides.paramValues
  assert.equal(appliedImg1?.overrides.paramValues?.style, "ink_wash");
  // chamber:w1:persona 更新 w1.overrides.persona 且不无端创建 w1.overrides.paramValues
  assert.equal(appliedW1?.overrides.persona, "极简主义文案总监");
  assert.equal(appliedW1?.overrides.paramValues, undefined);
});

// ═══════════════════════════════════════════════════════════
// 3. 零开销快路径、模板边界与原型链污染防护
// ═══════════════════════════════════════════════════════════

test("fast-path: 无 exposedControls 且无 paramValues 时原样返回同一引用", () => {
  const plain = makeBaseConfig();
  const result = applyExposedParamsToConfig(plain);
  assert.equal(result, plain);
});

test("interpolateParamTemplates: 支持 falsy 标量 (0 / false / 空串) 且拦截原型键", () => {
  const out = interpolateParamTemplates(
    "seed={{seed}}, flag={{ flag }}, empty=[{{empty}}], proto={{__proto__}}, ctor={{constructor}}, miss={{nope}}",
    { seed: 0, flag: false, empty: "" },
  );
  assert.equal(
    out,
    "seed=0, flag=false, empty=[], proto={{__proto__}}, ctor={{constructor}}, miss={{nope}}",
  );
});

test("security: 原型链污染路径 (__proto__ / constructor / prototype) 全部被拒绝且不污染 Object.prototype", () => {
  const malicious = makeBaseConfig({
    subgraph: {
      mode: "chamber",
      targetGraphId: "ch_sec",
      inputMap: {},
      outputMap: {},
      inlineGraph: makeChamberInlineGraph(),
    },
    exposedControls: [
      { key: "p1", label: "p1", type: "text", bindPath: "__proto__.polluted", defaultValue: "evil" },
      { key: "p2", label: "p2", type: "text", bindPath: "constructor.prototype.polluted2", defaultValue: "evil" },
      { key: "p3", label: "p3", type: "text", bindPath: "mediaGen.__proto__.polluted3", defaultValue: "evil" },
      { key: "p4", label: "p4", type: "text", bindPath: "prototype.polluted4", defaultValue: "evil" },
      { key: "p5", label: "p5", type: "text", bindPath: "chamber:__proto__:persona", defaultValue: "evil" },
      { key: "p6", label: "p6", type: "text", bindPath: "chamber:w1:__proto__.polluted5", defaultValue: "evil" },
      { key: "p7", label: "p7", type: "text", bindPath: "chamber:w1:paramValues.__proto__", defaultValue: "evil" },
      { key: "__proto__", label: "badKey", type: "text", defaultValue: "evil" },
    ],
    paramValues: {
      p1: "evil",
      p2: "evil",
      p3: "evil",
      p4: "evil",
      p5: "evil",
      p6: "evil",
      p7: "evil",
    },
  });

  const applied = applyExposedParamsToConfig(malicious);

  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(({} as Record<string, unknown>).polluted2, undefined);
  assert.equal(({} as Record<string, unknown>).polluted3, undefined);
  assert.equal(({} as Record<string, unknown>).polluted4, undefined);
  assert.equal(({} as Record<string, unknown>).polluted5, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(applied.paramValues ?? {}, "__proto__"), false);

  const effective = resolveEffectiveParamValues(malicious);
  assert.equal(Object.prototype.hasOwnProperty.call(effective, "__proto__"), false);
});

// ═══════════════════════════════════════════════════════════
// 4. MessageFlowRuntimeV2 端到端集成：执行时应用调值参数且不污染 Topology
// ═══════════════════════════════════════════════════════════

test("MessageFlowRuntimeV2: 运行时自动应用 exposedControls / paramValues 且不修改原拓扑", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-exposed-rt-"));
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const archive = new SlotArchiveStore({ workspaceDir: ws });

    const topology: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g_exposed_rt",
      name: "调值运行时测试图",
      profileTags: [],
      version: 1,
      maxLoopCount: 2,
      blackboard: {},
      nodes: {
        src: {
          uid: "src",
          prefabId: "builtin:source-task",
          primitive: "source",
          overrides: {
            label: "输入源",
            source: { defaultContent: "请按 {{tone}} 语气生成主题：{{topic}}" },
            exposedControls: [
              { key: "tone", label: "语气", type: "text", defaultValue: "专业" },
              { key: "topic", label: "主题", type: "text", defaultValue: "方解石工作流" },
            ],
            paramValues: { tone: "硬核极客" },
          },
          lifecycle: "active",
          execMode: "active",
        },
        gen: {
          uid: "gen",
          prefabId: "builtin:engineer",
          primitive: "worker",
          overrides: {
            label: "创作工位",
            persona: "风格={{style}}，保留={{keepVar}}",
            mediaGen: { kind: "image", prompt: "主画面：{{style}}", aspectRatio: "1:1", count: 1 },
            exposedControls: [
              { key: "style", label: "视觉风格", type: "text", defaultValue: "极简几何" },
              { key: "ratio", label: "画幅", type: "select", bindPath: "mediaGen.aspectRatio", defaultValue: "16:9" },
              { key: "count", label: "张数", type: "slider", bindPath: "mediaGen.count", defaultValue: 3 },
            ],
            paramValues: { ratio: "21:9", count: 4 },
          },
          lifecycle: "active",
          execMode: "active",
        },
        snk: {
          uid: "snk",
          prefabId: "builtin:sink-artifact",
          primitive: "sink",
          overrides: { label: "交付汇", sink: { writeFile: false } },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: { id: "e1", from: "src", to: "gen", kind: "required", enabled: true },
        e2: { id: "e2", from: "gen", to: "snk", kind: "required", enabled: true },
      },
    };

    const topologyBefore = structuredClone(topology);
    let capturedPlan: CompiledNodePlan | undefined;
    let capturedInput = "";

    const executors: ExecutorFactoryV2 = {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(req) {
            capturedPlan = req.node;
            capturedInput = req.input;
            return {
              content: `ok:${req.node.config.mediaGen?.aspectRatio}:${req.node.config.mediaGen?.count}:${req.node.config.persona}`,
            };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };

    const runtime = new MessageFlowRuntimeV2({ topology, prefabs, archive, executors });
    const report = await runtime.run({
      graphId: "g_exposed_rt",
      branchId: "main",
      target: { mode: "full" },
    });

    assert.equal(report.status, "completed");
    assert.equal(capturedInput, "请按 硬核极客 语气生成主题：方解石工作流");
    assert.equal(capturedPlan?.config.mediaGen?.aspectRatio, "21:9");
    assert.equal(capturedPlan?.config.mediaGen?.count, 4);
    assert.equal(capturedPlan?.config.mediaGen?.prompt, "主画面：极简几何");
    assert.equal(capturedPlan?.config.persona, "风格=极简几何，保留={{keepVar}}");
    assert.deepEqual(capturedPlan?.config.paramValues, {
      style: "极简几何",
      ratio: "21:9",
      count: 4,
    });
    assert.equal(report.outputs.snk, "ok:21:9:4:风格=极简几何，保留={{keepVar}}");

    // 原始 Topology 与 overrides 100% 未被运行时篡改
    assert.deepEqual(topology, topologyBefore);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
