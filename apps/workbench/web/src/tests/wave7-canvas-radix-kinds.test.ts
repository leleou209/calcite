/**
 * Wave 7 · Track C1 · W7-3 / W7-4 / W7-5 画布拉伸、节点分化、分类节点库与 Radix 控件。
 *
 * 覆盖：
 *  1) NODE_KIND_REGISTRY 7 原语能力矩阵（source/script/gate/sink/subgraph 绝无模型/Prompt/工具）；
 *  2) groupPrefabsByKind 6+1 中文分组；
 *  3) flow-graph 消费自定义 w/h、旧 184×92 兜底与 240×124 下限；
 *  4) CalciteFlowNode 悬浮桥 / <NodeResizer> / 内容分化静态门禁；
 *  5) FlowCanvas 分类芯片 / HTML5 拖拽 / 挂载素材落画布；
 *  6) Inspector & NodeFocusStudio 按种类渲染专属面板、零原生 <select>；
 *  7) ProviderMenu 保留 Wave 6 关键 testid，同时接入 CalciteSelect / CalciteMenu 与 CC Switch 添加弹窗。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readCanvasUnitSources,
  readEditorsAndTerminalUnitSources,
  readInspectorUnitSources,
  readModelsAndProxyUnitSources,
  readNodeUnitSources,
} from "./support/read-sources.ts";
import type { LayoutEntry, MediaAttachment, NodeInstance, Prefab, Primitive, Topology } from "../types.ts";
import {
  NODE_KIND_REGISTRY,
  PALETTE_GROUPS,
  getNodeKindSpec,
  groupKeyForPrefab,
  groupPrefabsByKind,
} from "../lib/node-kind-registry.ts";
import { buildFlowGraph, emptySummaryForPrimitive } from "../lib/flow-graph.ts";
import { InteractionStore } from "../store/interaction-store.ts";
import { computeLayeredLayout } from "../lib/auto-layout.ts";
import {
  CANVAS_NODE_H,
  CANVAS_NODE_MIN_H,
  CANVAS_NODE_MIN_W,
  CANVAS_NODE_W,
  resolveNodeSize,
} from "../lib/canvas-constants.ts";

import { resolve } from "node:path";
const read = (path: string): string => readFileSync(resolve(import.meta.dirname, path), "utf8");

const PRIMITIVES: Primitive[] = ["source", "worker", "judge", "script", "gate", "sink", "subgraph"];

function prefab(id: string, name: string, primitive: Primitive, extra: Partial<Prefab> = {}): Prefab {
  return {
    id,
    name,
    description: `${name} 的说明`,
    category: primitive,
    icon: primitive,
    primitive,
    version: 1,
    defaults: {},
    builtin: true,
    ...extra,
  };
}

function node(uid: string, primitive: Primitive, overrides: NodeInstance["overrides"] = {}, prefabId?: string): NodeInstance {
  return { uid, prefabId, primitive, overrides, lifecycle: "active", execMode: "active" };
}

function topology(nodes: NodeInstance[], edges: Topology["edges"] = {}): Topology {
  return {
    schemaVersion: 2,
    id: "g7",
    name: "Wave 7",
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((item) => [item.uid, item])),
    edges,
  };
}

function layoutOf(entries: Record<string, LayoutEntry>): Record<string, LayoutEntry> {
  return entries;
}

// ── 1. NODE_KIND_REGISTRY：7 原语能力矩阵 ─────────────────────────────

test("W7-3 NODE_KIND_REGISTRY：7 原语齐全且 groupLabel 来自 6+1 分组", () => {
  assert.deepEqual(Object.keys(NODE_KIND_REGISTRY).sort(), [...PRIMITIVES].sort());
  for (const primitive of PRIMITIVES) {
    const spec = getNodeKindSpec(primitive);
    assert.equal(spec.primitive, primitive);
    assert.ok(spec.groupLabel.length > 0, `${primitive} 缺少中文分组名`);
    assert.ok(PALETTE_GROUPS.some((group) => group.key === spec.groupKey), `${primitive} 分组 ${spec.groupKey} 未注册`);
    assert.ok(spec.color.startsWith("#"), `${primitive} 缺少主题色`);
  }
});

test("W7-3 纯非 AI 节点：source / script / gate / sink / subgraph 全部关闭模型、Persona 与工具", () => {
  for (const primitive of ["source", "script", "gate", "sink", "subgraph"] as const) {
    const spec = getNodeKindSpec(primitive);
    assert.equal(spec.showModel, false, `${primitive} 不得显示模型下拉`);
    assert.equal(spec.showPersona, false, `${primitive} 不得显示核心指令 Prompt`);
    assert.equal(spec.showTools, false, `${primitive} 不得显示工具开关`);
  }
});

test("W7-3 AI 角色：worker / judge 保留模型、Persona、工具；judge 独有验收标准", () => {
  const worker = getNodeKindSpec("worker");
  assert.equal(worker.showModel, true);
  assert.equal(worker.showPersona, true);
  assert.equal(worker.showTools, true);
  assert.equal(worker.showAcceptance, false);
  assert.equal(worker.showMountGrants, true);

  const judge = getNodeKindSpec("judge");
  assert.equal(judge.showModel, true);
  assert.equal(judge.showAcceptance, true);
  assert.equal(judge.showMountGrants, true);
});

test("W7-3 专属编辑器互斥：source / sink / script / gate 各只开自己的面板", () => {
  assert.deepEqual(
    {
      source: getNodeKindSpec("source").showSourceEditor,
      sink: getNodeKindSpec("sink").showSinkEditor,
      script: getNodeKindSpec("script").showScriptEditor,
      gate: getNodeKindSpec("gate").showGateEditor,
    },
    { source: true, sink: true, script: true, gate: true },
  );
  assert.equal(getNodeKindSpec("worker").showSourceEditor, false);
  assert.equal(getNodeKindSpec("worker").showSinkEditor, false);
  assert.equal(getNodeKindSpec("worker").showScriptEditor, false);
  assert.equal(getNodeKindSpec("worker").showGateEditor, false);
  assert.equal(getNodeKindSpec("judge").showSourceEditor, false);
});

// ── 2. 6+1 中文分组 ───────────────────────────────────────────────────

test("W7-4 PALETTE_GROUPS：9+1 中文分组顺序与名称", () => {
  assert.deepEqual(
    PALETTE_GROUPS.map((group) => group.key),
    ["management", "inputs", "knowledge", "triggers", "agents", "judges", "scripts", "control", "outputs", "custom"],
  );
  assert.deepEqual(
    PALETTE_GROUPS.map((group) => group.label),
    ["管理协助", "输入与素材", "文档与知识库", "感知与触发器", "AI 角色", "评审与分支", "脚本与工具", "流程控制", "预览与交付", "我的自定义"],
  );
});

test("W7-4 groupPrefabsByKind：按 9+1 功能分类落组、自定义进「我的自定义」、组内名称稳定排序", () => {
  const prefabs: Prefab[] = [
    prefab("builtin:ai-assistant", "AI 助手", "worker"),
    prefab("builtin:commander", "指挥官", "worker"),
    prefab("builtin:source-media", "参考图 / 媒体素材", "source"),
    prefab("builtin:source-task", "任务输入", "source"),
    prefab("builtin:source-document", "文档 / 数据文件", "source"),
    prefab("builtin:knowledge-rag", "知识检索 / RAG 库", "script", { defaults: { nodeClass: "knowledge" } }),
    prefab("builtin:assistant-listener", "AI 监听器", "worker"),
    prefab("builtin:engineer", "代码工程师", "worker"),
    prefab("builtin:judge", "质检", "judge"),
    prefab("builtin:script", "测试脚本", "script"),
    prefab("builtin:gate", "人工闸门", "gate"),
    prefab("builtin:subgraph", "子流程", "subgraph"),
    prefab("builtin:sink-preview", "画布预览卡", "sink"),
    prefab("ws:strict-review", "严格评审变体", "judge", { builtin: false }),
  ];
  const buckets = groupPrefabsByKind(prefabs);
  assert.equal(buckets.length, 10);
  const byKey = Object.fromEntries(buckets.map((bucket) => [bucket.key, bucket.prefabs.map((item) => item.id)]));
  assert.deepEqual(byKey.management, ["builtin:commander", "builtin:ai-assistant"]);
  assert.deepEqual(byKey.inputs, ["builtin:source-media", "builtin:source-task"]);
  assert.deepEqual(byKey.knowledge, ["builtin:source-document", "builtin:knowledge-rag"]);
  assert.deepEqual(byKey.triggers, ["builtin:assistant-listener"]);
  assert.deepEqual(byKey.agents, ["builtin:engineer"]);
  assert.deepEqual(byKey.judges, ["builtin:judge"]);
  assert.deepEqual(byKey.scripts, ["builtin:script"]);
  assert.deepEqual(byKey.control, ["builtin:gate", "builtin:subgraph"]);
  assert.deepEqual(byKey.outputs, ["builtin:sink-preview"]);
  assert.deepEqual(byKey.custom, ["ws:strict-review"]);
  assert.equal(groupKeyForPrefab(prefabs[2]!), "inputs");
});

test("W7-4 groupPrefabsByKind：空输入仍返回完整 10 组骨架", () => {
  const buckets = groupPrefabsByKind([]);
  assert.equal(buckets.length, 10);
  assert.ok(buckets.every((bucket) => bucket.prefabs.length === 0));
});

// ── 3. 画布尺寸：268×152 / 旧 184×92 / 下限 240×124 ──────────────────

test("W7-4 canvas-constants：默认 268×152，下限 240×124", () => {
  assert.equal(CANVAS_NODE_W, 268);
  assert.equal(CANVAS_NODE_H, 152);
  assert.equal(CANVAS_NODE_MIN_W, 240);
  assert.equal(CANVAS_NODE_MIN_H, 124);
});

test("W7-4 resolveNodeSize：旧 184×92 视作未拉伸、自定义钳制下限", () => {
  assert.deepEqual(resolveNodeSize({ w: 184, h: 92 }), { width: 268, height: 152, customSized: false });
  assert.deepEqual(resolveNodeSize({ w: 268, h: 152 }), { width: 268, height: 152, customSized: false });
  assert.deepEqual(resolveNodeSize({ w: 320, h: 210 }), { width: 320, height: 210, customSized: true });
  assert.deepEqual(resolveNodeSize({ w: 120, h: 60 }), { width: 240, height: 124, customSized: true });
  assert.deepEqual(resolveNodeSize(undefined), { width: 268, height: 152, customSized: false });
});

test("W7-4 buildFlowGraph：消费 layout 中自定义 w/h 并写入 node.style", () => {
  const graph = topology([node("n_worker", "worker", { label: "工程师" })]);
  const result = buildFlowGraph({ topology: graph, layout: layoutOf({ n_worker: { x: 40, y: 60, w: 360, h: 240 } }) });
  const item = result.nodes[0]!;
  assert.equal(item.width, 360);
  assert.equal(item.height, 240);
  assert.deepEqual(item.style, { width: 360, height: 240 });
  assert.equal(item.data.customSized, true);
  assert.equal(item.data.showModel, true);
});

test("W7-4 buildFlowGraph：旧 184×92 自动升级语义默认尺寸，过小尺寸钳制到 240×124", () => {
  const graph = topology([node("n_old", "worker", { label: "旧节点" }), node("n_small", "worker", { label: "小节点" })]);
  const result = buildFlowGraph({
    topology: graph,
    layout: {
      n_old: { x: 0, y: 0, w: 184, h: 92 },
      n_small: { x: 300, y: 0, w: 120, h: 60 },
    },
  });
  const old = result.nodes.find((item) => item.id === "n_old")!;
  assert.deepEqual(old.style, { width: 280, height: 192 });
  assert.equal(old.data.customSized, false);
  const small = result.nodes.find((item) => item.id === "n_small")!;
  assert.equal(small.style.width, 240);
  assert.ok(small.style.height >= 124, "过小高度应至少钳制到下限且完整包裹内部内容");
});

test("W7-4 buildFlowGraph：source 透出 attachments / summaryFull，且 showModel=false", () => {
  const attachments: MediaAttachment[] = [
    { id: "a1", kind: "image", uri: "mount://assets/cat.png", mimeType: "image/png", name: "cat.png" },
    { id: "a2", kind: "text", uri: "notes.md", mimeType: "text/markdown", name: "notes.md" },
  ];
  const graph = topology([
    node("n_src", "source", {
      label: "素材",
      source: { active: true, mode: "media", attachments },
    }),
  ]);
  const result = buildFlowGraph({ topology: graph });
  const src = result.nodes[0]!;
  assert.deepEqual(src.data.attachments, attachments);
  assert.equal(src.data.showModel, false);
  assert.equal(src.data.resizable, true);
  assert.ok(src.data.summaryFull.includes("cat.png"), "summaryFull 应包含素材名");
});

test("W7-4 buildFlowGraph：summaryFull 保留全文，summary 仍做 2 行截断", () => {
  const longText = "第一行说明这个节点的职责\n第二行补充边界条件\n第三行是不该出现在 summary 里的细节";
  const graph = topology([node("n_w", "worker", { label: "长文本", persona: longText })]);
  const result = buildFlowGraph({ topology: graph });
  const data = result.nodes[0]!.data;
  assert.equal(data.summaryFull, longText);
  assert.ok(data.summary.length < longText.length);
});

test("W7-4 auto-layout：一键排版保留用户自定义 w/h，未拉伸节点用新默认", () => {
  const graph = topology(
    [node("s", "source"), node("a", "worker"), node("b", "worker")],
    {
      e1: { id: "e1", from: "s", to: "a", kind: "required", enabled: true },
      e2: { id: "e2", from: "a", to: "b", kind: "required", enabled: true },
    },
  );
  const current: Record<string, LayoutEntry> = {
    s: { x: 0, y: 0, w: 184, h: 92 },
    a: { x: 300, y: 0, w: 360, h: 240 },
    b: { x: 600, y: 0, w: 268, h: 152 },
  };
  const result = computeLayeredLayout(graph, current);
  assert.deepEqual({ w: result.positions.a!.w, h: result.positions.a!.h }, { w: 360, h: 240 });
  assert.deepEqual({ w: result.positions.s!.w, h: result.positions.s!.h }, { w: 268, h: 152 });
  assert.deepEqual({ w: result.positions.b!.w, h: result.positions.b!.h }, { w: 268, h: 152 });
});

// ── 4. CalciteFlowNode 静态门禁 ──────────────────────────────────────

test("W7-4 CalciteFlowNode：悬浮桥 bottom:100% + paddingBottom 10，选中常驻且无 hover 位移", () => {
  const source = readNodeUnitSources();
  assert.match(source, /bottom:\s*"100%"/);
  assert.match(source, /paddingBottom:\s*10/);
  assert.match(source, /const quickbarVisible = \(?hovered \|\| isSelected\)?/);
  assert.match(source, /opacity: quickbarVisible \? 1 : 0/);
  assert.match(source, /pointerEvents: quickbarVisible \? "auto" : "none"/);
  assert.doesNotMatch(source, /translateY\(-1px\)/);
});

test("W7-4 CalciteFlowNode：<NodeResizer> 下限保护，宽高 100% 弹性卡片，拉伸回调写 layout", () => {
  const source = readNodeUnitSources();
  assert.match(source, /<NodeResizer/);
  assert.match(source, /isVisible=\{showResizer\}/);
  assert.match(source, /minWidth=\{isCircle \? 120 : isEllipse \? 160/);
  assert.match(source, /minHeight=\{isCircle \? 120 : isEllipse \? 80/);
  assert.match(source, /onResizeEnd=\{\(_, params\) =>\s*data\.onResizeNode\?\./);
  assert.match(source, /width:\s*"100%"/);
  assert.match(source, /height:\s*"100%"/);
  assert.match(source, /flexDirection:\s*"column"/);
});

test("W7-4 CalciteFlowNode：模型/工具仅在 showModel 时渲染，拉伸后全文可滚动", () => {
  const source = readNodeUnitSources();
  assert.match(source, /\{data\.showModel && \(/);
  assert.match(source, /className="nodrag nowheel"/);
  assert.match(source, /data-testid=\{`flow-node-attachments-/);
  assert.match(source, /getNodeKindSpec\(data\.primitive\)/);
  assert.doesNotMatch(source, /\{data\.tools\} 个工具<\/span>\s*\{data\.rounds/, "工具数不得脱离 showModel 守卫");
});

// ── 5. FlowCanvas：分类节点库 + 拖拽 + 挂载素材 ──────────────────────

test("W7-4 FlowCanvas：6+1 分组 + 搜索 + 分类芯片 + HTML5 拖拽", () => {
  const source = readCanvasUnitSources();
  assert.match(source, /groupPrefabsByKind\(prefabs\)/);
  assert.match(source, /PALETTE_GROUPS/);
  assert.match(source, /data-testid="palette-category-chip"/);
  assert.match(source, /data-group-key=\{group\.key\}/);
  assert.match(source, /application\/calcite-prefab/);
  assert.match(source, /draggable/);
  assert.match(source, /getNodeKindSpec\(prefab\.primitive\)/);
  // 节点库不再裸露英文原语 / category。
  assert.doesNotMatch(source, /prim \$\{prefab\.primitive\}/);
});

test("W7-4 FlowCanvas：点选落位走顺序避让纯函数，拖放按 client 坐标精准落位", () => {
  const source = readCanvasUnitSources();
  // W24-2 起：点选落位不再用固定对角微偏移，而是交给 `computeSequentialPalettePoint` 做顺序避让
  // （视口中心空闲就落中心，占用则向右/换行）；W24-6 起还会把视口边界传入，拒绝落到屏幕外；
  // A4 起碰撞集合先过滤 archived，并传入真实 prefab 尺寸而不是空对象估算。
  // 断言「调用契约」而不是逐字实现字符串，允许参数格式演进。
  const paletteCall = source.match(/computeSequentialPalettePoint\([\s\S]{0,220}?\);/)?.[0] ?? "";
  assert.match(paletteCall, /viewportBounds/);
  assert.doesNotMatch(paletteCall, /,\s*\{\}\s*,\s*viewportBounds/, "click-to-add 必须传真实节点尺寸，不得再用空 nodeSize 估算");
  assert.match(source, /activePlacementRects\(activeLayoutNodes, activeTopologyRef\.current\.nodes\)/);
  assert.match(source, /screenToFlowPosition\(\{ x: centerX, y: centerY \}\)/);
  assert.match(source, /screenToFlowPosition\(\{ x: event\.clientX, y: event\.clientY \}\)/);
  assert.doesNotMatch(source, /centerX \+ offset, y: centerY \+ offset/, "旧的固定对角偏移必须彻底移除");
});

test("W7-5 FlowCanvas：<NodeResizer> 结束 → layoutStore.setNodesPositions(persist: true)", () => {
  const source = readCanvasUnitSources();
  assert.match(source, /onResizeNode:/);
  assert.match(source, /layoutStore\.setNodesPositions\(/);
  assert.match(source, /w: Math\.max\(minW, Math\.round\(params\.width\)\)/);
  assert.match(source, /h: Math\.max\(minH, Math\.round\(params\.height\)\)/);
  assert.match(source, /\{ persist: true \}/);
});

test("W7-5 FlowCanvas：接收 Track C2 挂载素材 / OS 文件并建 source-media / source-text", () => {
  const source = readCanvasUnitSources();
  assert.match(source, /application\/calcite-mount-item/);
  assert.match(source, /builtin:source-media/);
  assert.match(source, /builtin:source-text/);
  assert.match(source, /assets\.import_local/);
  assert.match(source, /getPathForFile/);
  assert.match(source, /attachments: \[attachment\]/);
});

// ── 6. Inspector / NodeFocusStudio：按种类分化 + 零原生 select ────────

test("W7-5 Inspector：source / script / gate / sink 专属面板 testid 齐全", () => {
  const source = readInspectorUnitSources();
  assert.match(source, /data-testid="inspector-source-editor"/);
  assert.match(source, /data-testid="inspector-script-editor"/);
  assert.match(source, /data-testid="inspector-gate-editor"/);
  assert.match(source, /data-testid="inspector-sink-editor"/);
  assert.match(source, /data-testid="inspector-attachment-uri"/);
  assert.match(source, /data-testid="inspector-add-attachment"/);
});

test("P2 Inspector sink 面板：重新产出按钮按直接上游留档启用，且复用 run_single_node", () => {
  const source = readInspectorUnitSources();
  assert.match(source, /data-testid="inspector-sink-rerun"/);
  assert.match(source, /data-testid="inspector-sink-rerun-hint"/);
  assert.match(source, /data-testid="inspector-sink-rerun-card"/);
  assert.match(source, /hasUnreadyRequiredUpstream\(selectedNode\.uid, topology, server\.slotMetaMap\)/);
  assert.match(source, /disabled=\{!canRerun\}/);
  assert.match(source, /target:\s*\{\s*mode:\s*"run_single_node",\s*nodeUid:\s*uid\s*\}/);
  assert.match(source, /RUN_STARTED_EVENT/);
  // W12 通用 quickbar 规则保持不变：sink 仍不进 isExecutablePrimitive / 通用 run 快捷栏。
  const flowGraph = readCanvasUnitSources();
  assert.doesNotMatch(flowGraph, /primitive === "sink"[\s\S]{0,160}?id: "run"/);
  assert.match(flowGraph, /isExecutablePrimitive[\s\S]{0,160}?primitive === "worker"/);
});

test("W7-5 Inspector：AI 面板按 NODE_KIND_REGISTRY 守卫（source 不渲染模型 / Prompt / 工具）", () => {
  const source = readInspectorUnitSources();
  assert.match(source, /getNodeKindSpec\(selectedNode\.primitive\)/);
  assert.match(source, /kindSpec\.corePanel === "ai"/);
  assert.match(source, /kindSpec\.showSourceEditor && renderSourceEditor\(\)/);
  assert.match(source, /kindSpec\.showScriptEditor && renderScriptEditor\(\)/);
  assert.match(source, /kindSpec\.showGateEditor && renderGateEditor\(\)/);
  assert.match(source, /kindSpec\.showSinkEditor && renderSinkEditor\(\)/);
  assert.match(source, /kindSpec\.showMountGrants && renderMountGrants\(\)/);
  assert.match(source, /field\.path === "persona" && !kindSpec\.showPersona/);
  assert.match(source, /field\.path === "tools" \|\| field\.path === "toolMode"\) && !kindSpec\.showTools/);
});

test("W7-5 Inspector：7 处原生 <select> 全部替换为 <CalciteSelect>", () => {
  const source = readInspectorUnitSources();
  assert.doesNotMatch(source, /<select/);
  assert.match(source, /data-testid="inspector-model-select"|testId="inspector-model-select"/);
  assert.ok((source.match(/<CalciteSelect/g) ?? []).length >= 6, "Inspector 应至少接入 6 处 CalciteSelect");
  assert.match(source, /import \{ CalciteSelect \} from "(?:\.|\.\.\/\.\.\/\.\.\/components)\/CalciteUi\.tsx"/);
});

test("W7-5 NodeFocusStudio：专属编辑器 + 零原生 select + focus-model-select", () => {
  const source = readEditorsAndTerminalUnitSources();
  assert.match(source, /data-testid="focus-source-editor"/);
  assert.match(source, /data-testid="focus-script-editor"/);
  assert.match(source, /data-testid="focus-gate-editor"/);
  assert.match(source, /data-testid="focus-sink-editor"/);
  assert.match(source, /data-testid="focus-mount-grants"/);
  assert.match(source, /testId="focus-model-select"/);
  assert.match(source, /nodeKind\.showPersona &&/);
  assert.match(source, /nodeKind\.corePanel === "ai" &&/);
  assert.doesNotMatch(source, /<select/);
});

// ── 7. ProviderMenu：CC Switch 哲学 + Radix 控件 ─────────────────────

test("W7-5 ProviderMenu：主屏只留已就绪提供商 + 每卡唯一主按钮 + ⋯ 菜单", () => {
  const source = readModelsAndProxyUnitSources();
  assert.match(source, /data-testid="provider-menu"/);
  assert.match(source, /data-testid="loaded-models-summary"/);
  assert.match(source, /data-testid="loaded-models-section"/);
  assert.match(source, /data-testid="provider-catalog-section"/);
  assert.match(source, /data-testid="loaded-model-card"/);
  assert.match(source, /<CalciteMenu/);
  assert.match(source, /testId="loaded-model-more-menu"/);
  assert.match(source, /设为默认执行/);
  assert.match(source, /设为 AI 助手默认/);
  assert.match(source, /从已载入池移除/);
  assert.match(source, /readyProviders\.map/);
  assert.match(source, /data-testid="loaded-models-summary"/);
  assert.match(source, /已载入 \$\{(?:props\.)?loadedModels\.length\} 个可用模型 · 来自 \$\{(?:readyProviderIds\.size|props\.readyProviderCount)\} 家已就绪提供商/);
});

test("W7-5 ProviderMenu：醒目「+ 添加提供商」按钮 + 自动聚焦搜索弹窗", () => {
  const source = readModelsAndProxyUnitSources();
  assert.match(source, /data-testid="open-add-provider-modal"/);
  assert.match(source, /添加提供商 \/ 兼容端点/);
  assert.match(source, /data-testid="add-provider-modal"/);
  assert.match(source, /data-testid="add-provider-search"/);
  assert.match(source, /autoFocus/);
  assert.match(source, /modalProviders\.map/);
  assert.match(source, /data-testid="provider-preset-chip"/);
  assert.match(source, /data-testid="base-url-preview"/);
  assert.match(source, /data-testid="discover-remote-models-btn"/);
  assert.match(source, /data-testid="discovered-models-panel"/);
  assert.match(source, /data-testid="import-discovered-btn"/);
  for (const label of ["OpenAI 兼容中转", "DeepSeek", "硅基流动 SiliconFlow", "OpenRouter", "本地 Ollama"]) {
    assert.ok(source.includes(label), `缺少预设芯片：${label}`);
  }
});

test("W7-5 ProviderMenu：零原生 <select>，全部走 CalciteSelect；保留 Wave 6 testid", () => {
  const source = readModelsAndProxyUnitSources();
  assert.doesNotMatch(source, /<select/);
  assert.match(source, /<CalciteSelect/);
  assert.match(source, /data-testid="remove-loaded-model-btn"/);
  assert.match(source, /data-testid="provider-delete-confirm"/);
  assert.match(source, /data-testid="provider-delete-cancel"/);
  assert.match(source, /model\.set_loaded_models/);
  assert.match(source, /model\.discover_remote/);
  assert.match(source, /previewNormalizedBaseUrl/);
  assert.match(source, /formatProtocolLabel/);
  assert.doesNotMatch(source, /window\.confirm\s*\(/);
});

test("W7-5 全组零原生 <select> 残留", () => {
  const sources = [
    ["node", readNodeUnitSources()],
    ["canvas", readCanvasUnitSources()],
    ["inspector", readInspectorUnitSources()],
    ["editors", readEditorsAndTerminalUnitSources()],
    ["models", readModelsAndProxyUnitSources()],
  ] as const;
  const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  for (const [label, src] of sources) {
    assert.doesNotMatch(stripComments(src), /<select[\s>]/, `${label} 仍残留原生 select`);
  }
});

// ── 8. Round 1 QA 回归门禁 ──────────────────────────────────────────

test("W7-R1 回归：节点 zIndex 永远高于连线（选中节点不被 SVG 边拦截 NodeResizer）", () => {
  const topology: Topology = {
    schemaVersion: 2,
    id: "g_z",
    name: "zIndex",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      a: { uid: "a", primitive: "worker", overrides: { label: "A" }, lifecycle: "active", execMode: "active" },
      b: { uid: "b", primitive: "judge", overrides: { label: "B" }, lifecycle: "active", execMode: "active" },
    },
    edges: {
      e1: { id: "e1", from: "a", to: "b", kind: "required", enabled: true },
      e2: { id: "e2", from: "b", to: "a", kind: "reject", enabled: true },
    },
  };
  const { nodes, edges } = buildFlowGraph({ topology, selectedNodeUids: ["b"] });
  const maxEdgeZ = Math.max(...edges.map((e) => e.zIndex ?? 0));
  const minNodeZ = Math.min(...nodes.map((n) => n.zIndex ?? 0));
  const selectedZ = nodes.find((n) => n.id === "b")!.zIndex ?? 0;
  assert.ok(minNodeZ > maxEdgeZ, `节点 zIndex (${minNodeZ}) 必须大于边 zIndex (${maxEdgeZ})`);
  assert.ok(selectedZ > minNodeZ, `选中节点 zIndex (${selectedZ}) 应高于普通节点 (${minNodeZ})`);
});

test("W7-R1 回归：source / sink / script / gate 空摘要按原语语义分化", () => {
  assert.equal(emptySummaryForPrimitive("source"), "尚未填写素材内容或附件。");
  assert.equal(emptySummaryForPrimitive("sink"), "等待上游产物交付。");
  assert.equal(emptySummaryForPrimitive("script"), "尚未配置执行命令。");
  assert.equal(emptySummaryForPrimitive("gate"), "等待人工审批配置。");
  assert.equal(emptySummaryForPrimitive("worker"), "尚未填写节点指令。");
});

test("W7-R1 回归：InteractionStore.notify 解构脱离 this 后不抛 TypeError", () => {
  const store = new InteractionStore();
  const { notify, clearToast } = store;
  notify("已挂载 @qa-media", "success");
  assert.equal(store.getSnapshot().toast?.text, "已挂载 @qa-media");
  assert.equal(store.getSnapshot().toast?.tone, "success");
  clearToast();
  assert.equal(store.getSnapshot().toast, null);
});
