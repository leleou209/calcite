/**
 * Stage B (Track 3) · 统一 5 态流水线执行视觉 / 暖中性静息边框 / AI 会话重置 /
 * ComfyUI 风格内联直改 / 单行折叠 / 阶段分组框 / 实时流水线进度胶囊 回归测试与静态门禁。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readCanvasUnitSources,
  readInspectorUnitSources,
  readNodeUnitSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import { resolve } from "node:path";
import type { EdgeDef, NodeInstance, RunView, Topology } from "../types.ts";
import {
  buildFlowGraph,
  edgeFlowStateFor,
  FLOW_NODE_COLLAPSED_HEIGHT,
  quickbarActionsForNode,
} from "../lib/flow-graph.ts";
import { InteractionStore } from "../store/interaction-store.ts";
import { LayoutStore } from "../store/layout-store.ts";
import { applyOptimisticRunEventToView, ServerTruthStore } from "../store/server-truth.ts";

const webSrc = resolve(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

function makeNode(
  uid: string,
  primitive: NodeInstance["primitive"],
  overrides: NodeInstance["overrides"] = {},
): NodeInstance {
  return { uid, primitive, overrides, lifecycle: "active", execMode: "active" };
}

function makeEdge(
  id: string,
  from: string,
  to: string,
  kind: EdgeDef["kind"] = "required",
): EdgeDef {
  return { id, from, to, kind, enabled: true };
}

function makeTopology(nodes: NodeInstance[], edges: EdgeDef[] = []): Topology {
  return {
    schemaVersion: 2,
    id: "g_exec_stage_b",
    name: "Stage B Pipeline",
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((n) => [n.uid, n])),
    edges: Object.fromEntries(edges.map((e) => [e.id, e])),
  };
}

function makeRunView(
  status: RunView["status"],
  nodes: RunView["nodes"],
  runId = "run-stage-b",
): RunView {
  return {
    derived: true,
    runId,
    asOfSeq: 10,
    graphId: "g_exec_stage_b",
    branchId: "main",
    goal: { text: "验证 5 态流水线", source: "user_supplied" },
    status,
    inputs: [],
    nodes,
    decisions: [],
    acceptance: { declared: [], checked: [], unverifiable: [] },
    assurance: "recorded",
    costSummary: { totalUsd: 0, totalTokens: 0, byNode: {} },
    artifacts: [],
  };
}

test("5 态流水线 edgeFlowStateFor 与 buildFlowGraph：flowing 仅出现在运行中节点入边，其余精确区分 traversed/blocked/failed/pending/skipped", () => {
  const topology = makeTopology(
    [
      makeNode("n_src", "source", { label: "素材输入" }),
      makeNode("n_writer", "worker", { label: "文案生成" }),
      makeNode("n_judge", "judge", { label: "质检" }),
      makeNode("n_gate", "gate", { label: "人工确认" }),
      makeNode("n_sink", "sink", { label: "最终交付" }),
      makeNode("n_skip", "worker", { label: "备用分支" }),
    ],
    [
      makeEdge("e_src_writer", "n_src", "n_writer"),
      makeEdge("e_writer_judge", "n_writer", "n_judge"),
      makeEdge("e_judge_gate", "n_judge", "n_gate"),
      makeEdge("e_gate_sink", "n_gate", "n_sink"),
      makeEdge("e_judge_reject", "n_judge", "n_writer", "reject"),
    ],
  );

  // 场景 A：n_src complete → n_writer running → n_judge idle（尚未触达）
  const runA = makeRunView("running", [
    { nodeUid: "n_src", status: "complete" },
    { nodeUid: "n_writer", status: "running" },
    { nodeUid: "n_judge", status: "idle" },
    { nodeUid: "n_gate", status: "idle" },
    { nodeUid: "n_sink", status: "idle" },
    { nodeUid: "n_skip", status: "skipped" },
  ]);
  const builtA = buildFlowGraph({ topology, runView: runA });
  const nodeMapA = Object.fromEntries(builtA.nodes.map((n) => [n.id, n]));
  const edgeMapA = Object.fromEntries(builtA.edges.map((e) => [e.id, e]));

  assert.equal(nodeMapA.n_src!.data.runState, "complete");
  assert.equal(nodeMapA.n_writer!.data.runState, "running");
  assert.equal(nodeMapA.n_judge!.data.runState, "pending");
  assert.equal(nodeMapA.n_skip!.data.runState, "skipped");
  assert.match(nodeMapA.n_writer!.className ?? "", /run-running/);
  assert.match(nodeMapA.n_judge!.className ?? "", /run-pending/);
  assert.match(nodeMapA.n_skip!.className ?? "", /run-skipped/);

  // 只有正在供料给 running 节点的入边是 flowing，下游出边必须是 pending（绝不提前发光）
  assert.equal(edgeMapA.e_src_writer!.data.flowState, "flowing");
  assert.equal(edgeMapA.e_src_writer!.animated, true);
  assert.match(edgeMapA.e_src_writer!.className ?? "", /edge-flow-flowing/);
  assert.equal(edgeMapA.e_writer_judge!.data.flowState, "pending");
  assert.equal(edgeMapA.e_writer_judge!.animated, false);
  assert.match(edgeMapA.e_writer_judge!.className ?? "", /edge-flow-pending/);

  // 场景 B：n_src/n_writer/n_judge complete（PASS） → n_gate waiting → n_sink idle
  const runB = makeRunView("waiting", [
    { nodeUid: "n_src", status: "complete" },
    { nodeUid: "n_writer", status: "complete" },
    { nodeUid: "n_judge", status: "complete", lastVerdict: "PASS" },
    { nodeUid: "n_gate", status: "waiting" },
    { nodeUid: "n_sink", status: "idle" },
  ]);
  assert.equal(edgeFlowStateFor({ from: "n_src", to: "n_writer" }, runB), "traversed");
  assert.equal(edgeFlowStateFor({ from: "n_writer", to: "n_judge" }, runB), "traversed");
  assert.equal(edgeFlowStateFor({ from: "n_judge", to: "n_gate" }, runB), "blocked");
  assert.equal(edgeFlowStateFor({ from: "n_gate", to: "n_sink" }, runB), "pending");

  // 场景 C：质检 REJECT 或源节点 failed → failed 边
  const runC = makeRunView("running", [
    { nodeUid: "n_writer", status: "failed" },
    { nodeUid: "n_judge", status: "complete", lastVerdict: "REJECT" },
  ]);
  assert.equal(edgeFlowStateFor({ from: "n_writer", to: "n_judge" }, runC), "failed");
  assert.equal(edgeFlowStateFor({ from: "n_judge", to: "n_writer", kind: "reject" }, runC), "failed");
  assert.equal(edgeFlowStateFor({ from: "n_src", to: "n_writer" }, null), "idle");
});

test("InteractionStore 隔离实时流通道：appendStreamDelta 仅通知流订阅者，绝不触发主 subscribe() 引发画布重渲染", () => {
  const store = new InteractionStore();
  let mainHits = 0;
  let allStreamHits = 0;
  let nodeAHits = 0;
  let nodeBHits = 0;

  const unsubMain = store.subscribe(() => { mainHits += 1; });
  const unsubAll = store.subscribeStreams(() => { allStreamHits += 1; });
  const unsubA = store.subscribeNodeStream("n_a", () => { nodeAHits += 1; });
  const unsubB = store.subscribeNodeStream("n_b", () => { nodeBHits += 1; });

  store.appendStreamDelta({ nodeUid: "n_a", channel: "text", delta: "第一段输出" });
  store.appendStreamDelta({ nodeUid: "n_a", channel: "text", delta: "第二段输出" });

  assert.equal(mainHits, 0, "appendStreamDelta 严禁触发主 subscribe()，消除 120ms 全局画布闪烁");
  assert.equal(allStreamHits, 2);
  assert.equal(nodeAHits, 2);
  assert.equal(nodeBHits, 0, "非目标节点 n_b 不得收到 n_a 的流式通知");
  assert.equal(store.getNodeLiveStream("n_a")?.text, "第一段输出第二段输出");
  assert.equal(store.getLiveStreamsSnapshot().n_a?.text, "第一段输出第二段输出");

  unsubMain();
  unsubAll();
  unsubA();
  unsubB();
});

test("ServerTruthStore.batchRunSync 单次通知 + patchActiveRunNodeStatus 0ms 乐观更新", () => {
  const store = new ServerTruthStore();
  let notifyCount = 0;
  const unsub = store.subscribe(() => { notifyCount += 1; });

  const initialRun = makeRunView("running", [
    { nodeUid: "n_1", status: "idle" },
    { nodeUid: "n_2", status: "idle" },
  ]);
  store.batchRunSync({
    runView: initialRun,
    pendingGates: [],
    staleness: {},
    blackboard: {},
    runSummaries: [],
    slotMetaMap: {},
  });
  assert.equal(notifyCount, 1, "batchRunSync 必须将多字段同步合并为单次通知");

  store.patchActiveRunNodeStatus("run-stage-b", "n_1", "running");
  assert.equal(notifyCount, 2);
  assert.equal(
    store.getSnapshot().activeRunView?.nodes.find((n) => n.nodeUid === "n_1")?.status,
    "running",
  );

  // 重复补丁相同状态应零通知（幂等）
  store.patchActiveRunNodeStatus("run-stage-b", "n_1", "running");
  assert.equal(notifyCount, 2);

  store.patchActiveRunNodeStatus("run-stage-b", "n_1", "complete", { lastVerdict: "PASS" });
  const patchedNode = store.getSnapshot().activeRunView?.nodes.find((n) => n.nodeUid === "n_1");
  assert.equal(patchedNode?.status, "complete");
  assert.equal(patchedNode?.lastVerdict, "PASS");

  unsub();
});

test("collapsed: true 保持节点宽度并平滑折叠至顶栏高度（FLOW_NODE_COLLAPSED_HEIGHT）& LayoutStore 分组 CRUD", () => {
  const topology = makeTopology([
    makeNode("n_a", "worker", { label: "分析员" }),
    makeNode("n_b", "worker", { label: "撰写员" }),
    makeNode("n_multi", "worker", {
      label: "多端口路由",
      ports: {
        inputs: [{ id: "in", label: "输入", dataType: "any" }],
        outputs: [
          { id: "out_a", label: "分支 A", dataType: "text" },
          { id: "out_b", label: "分支 B", dataType: "text" },
          { id: "out_c", label: "分支 C", dataType: "text" },
          { id: "out_d", label: "分支 D", dataType: "text" },
        ],
      },
    }),
  ]);
  const built = buildFlowGraph({
    topology,
    layout: {
      n_a: { x: 100, y: 100, w: 320, h: 240, collapsed: true },
      n_b: { x: 500, y: 100, w: 280, h: 192 },
      n_multi: { x: 900, y: 100, w: 280, h: 200, collapsed: true },
    },
  });
  const nodeA = built.nodes.find((n) => n.id === "n_a")!;
  assert.equal(nodeA.width, 320, "折叠时应保持原节点宽度，避免横向突变");
  assert.equal(nodeA.height, FLOW_NODE_COLLAPSED_HEIGHT);
  assert.equal(nodeA.style.height, FLOW_NODE_COLLAPSED_HEIGHT);
  assert.equal(nodeA.data.collapsed, true);
  assert.match(nodeA.className ?? "", /is-collapsed/);

  const nodeMulti = built.nodes.find((n) => n.id === "n_multi")!;
  assert.ok(
    nodeMulti.height > FLOW_NODE_COLLAPSED_HEIGHT,
    "4 输出端口折叠时应自动留出纵向空间避免端口挤出圆角",
  );

  const flowNodeSrc = readNodeUnitSources();
  assert.doesNotMatch(
    flowNodeSrc,
    /borderRadius:\s*isCollapsed\s*\?\s*12\s*:\s*classBorderRadius/,
    "折叠态不得覆盖节点大类圆角（classBorderRadius）",
  );
  assert.match(
    flowNodeSrc,
    /className="calcite-node-header"\s+data-testid=\{isCollapsed \? `flow-node-collapsed-pill-\$\{data\.uid\}` : undefined\}/,
    "折叠态与展开态必须共用同一 .calcite-node-header 顶栏骨架与顶部色带",
  );
  assert.match(flowNodeSrc, /<NodeChevronIcon collapsed=\{isCollapsed\} \/>/);

  const stylesSrc = readWorkbenchStylesBundle();
  assert.doesNotMatch(
    stylesSrc,
    /\[data-node-class="(?:resource|knowledge)"\][^\{]*:not\(\.is-collapsed\)/,
    "resource 与 knowledge 节点折叠时应保留标志性左侧边条/书脊特征",
  );

  const layoutStore = new LayoutStore({ debounceMs: 5000 });
  layoutStore.applyLayout({
    schemaVersion: 1,
    graphId: "g_exec_stage_b",
    nodes: {
      n_a: { x: 100, y: 100, w: 280, h: 180 },
      n_b: { x: 520, y: 100, w: 280, h: 180 },
    },
  });

  // setNodePresentation 折叠/展开
  layoutStore.setNodePresentation("n_a", { collapsed: true }, { persist: false });
  assert.equal(layoutStore.getSnapshot().nodes.n_a?.collapsed, true);
  layoutStore.setNodePresentation("n_a", { collapsed: false }, { persist: false });
  assert.equal(layoutStore.getSnapshot().nodes.n_a?.collapsed, undefined);

  // upsertGroup / moveGroupWithNodes / removeGroup（删除分组保留框内节点）
  layoutStore.upsertGroup(
    {
      id: "grp_1",
      label: "Step 1 · 输入素材",
      color: "#2563EB",
      rect: { x: 60, y: 60, w: 360, h: 260 },
    },
    { persist: false },
  );
  assert.equal(layoutStore.getSnapshot().groups.grp_1?.label, "Step 1 · 输入素材");

  layoutStore.moveGroupWithNodes("grp_1", 50, -20, ["n_a"], { persist: false });
  assert.deepEqual(layoutStore.getSnapshot().groups.grp_1?.rect, { x: 110, y: 40, w: 360, h: 260 });
  assert.equal(layoutStore.getSnapshot().nodes.n_a?.x, 150);
  assert.equal(layoutStore.getSnapshot().nodes.n_a?.y, 80);
  assert.equal(layoutStore.getSnapshot().nodes.n_b?.x, 520, "框外节点不得随分组移动");

  layoutStore.removeGroup("grp_1", { persist: false });
  assert.equal(layoutStore.getSnapshot().groups.grp_1, undefined);
  assert.ok(layoutStore.getSnapshot().nodes.n_a, "取消分组绝不能删除框内节点");
});

test("Quickbar reset_session 语义守卫：仅 agent 与非对比台 verifier 展示重置对话", () => {
  const agentIds = quickbarActionsForNode({
    primitive: "worker",
    shape: "card",
    nodeClass: "agent",
  }).map((a) => a.id);
  assert.ok(agentIds.includes("reset_session"));

  const aiVerifyIds = quickbarActionsForNode({
    primitive: "judge",
    shape: "card",
    nodeClass: "verifier",
    verifierMode: "ai_verify",
  }).map((a) => a.id);
  assert.ok(aiVerifyIds.includes("reset_session"));

  const compareIds = quickbarActionsForNode({
    primitive: "judge",
    shape: "card",
    nodeClass: "verifier",
    verifierMode: "compare_picker",
  }).map((a) => a.id);
  assert.equal(compareIds.includes("reset_session"), false);

  const imgIds = quickbarActionsForNode({
    primitive: "worker",
    shape: "card",
    nodeClass: "media_image",
  }).map((a) => a.id);
  assert.equal(imgIds.includes("reset_session"), false);
});

test("静态结构门禁：零彩虹 !important 边框、统一 5 态执行环、零 polygon、reset_session/内联控件/折叠/分组/进度胶囊完整接线", () => {
  const css = readWorkbenchStylesBundle();
  // 1) 零 clip-path: polygon
  assert.doesNotMatch(css, /clip-path:\s*polygon/i);
  // 2) .calcite-node[data-node-class=...] 块内禁止彩虹 !important border-color
  const perClassBlocks = css.match(/\.calcite-node\[data-node-class="[^"]+"\][^{]*\{[^}]*\}/g) ?? [];
  assert.ok(perClassBlocks.length >= 11, "应保留 11 个一等节点类选择器");
  for (const block of perClassBlocks) {
    assert.doesNotMatch(block, /border-color:[^;]*!important/, `禁止彩虹 !important border-color: ${block}`);
    assert.doesNotMatch(block, /box-shadow:[^;]*!important/, `禁止彩虹 !important box-shadow: ${block}`);
  }
  // 3) 统一 5 态执行环与新视觉组件样式
  assert.match(css, /\.react-flow__node\.run-running\s+\.calcite-flow-node-card/);
  assert.match(css, /\.react-flow__node\.run-complete\s+\.calcite-flow-node-card/);
  assert.match(css, /\.react-flow__node\.run-waiting\s+\.calcite-flow-node-card/);
  assert.match(css, /\.react-flow__node\.run-failed\s+\.calcite-flow-node-card/);
  assert.match(css, /\.react-flow__node\.run-pending\s+\.calcite-flow-node-card/);
  assert.match(css, /\.calcite-node-progress-bar/);
  assert.match(css, /\.calcite-inline-widget/);
  assert.match(css, /\.calcite-group-frame/);

  // 4) CalciteFlowNode：LiveNodeMiniTicker / node-progress / 折叠 / 4 类内联直改 / reset_session
  const flowNode = readNodeUnitSources();
  assert.match(flowNode, /useNodeLiveStream/);
  assert.match(flowNode, /function LiveNodeMiniTicker/);
  assert.match(flowNode, /node-progress-\$\{data\.uid\}/);
  assert.match(flowNode, /flow-node-collapse-\$\{data\.uid\}/);
  assert.match(flowNode, /inline-source-text-\$\{data\.uid\}/);
  assert.match(flowNode, /inline-media-controls-\$\{data\.uid\}/);
  assert.match(flowNode, /inline-video-controls-\$\{data\.uid\}/);
  assert.match(flowNode, /inline-delivery-controls-\$\{data\.uid\}/);
  assert.match(flowNode, /case "reset_session":/);

  // 5) FlowCanvas：5 态边 / node.reset_session / calciteGroup / moveGroupWithNodes / canvas-pipeline-progress
  const flowCanvas = readCanvasUnitSources();
  assert.match(flowCanvas, /node\.reset_session/);
  assert.match(flowCanvas, /calciteGroup/);
  assert.match(flowCanvas, /layoutStore\.moveGroupWithNodes/);
  assert.match(flowCanvas, /layoutStore\.upsertGroup/);
  assert.match(flowCanvas, /layoutStore\.removeGroup/);
  assert.match(flowCanvas, /data-testid="canvas-pipeline-progress"/);
  assert.match(flowCanvas, /edge-flow-flowing/);
  assert.match(flowCanvas, /edge-flow-traversed/);
  assert.match(flowCanvas, /edge-flow-blocked/);
  assert.match(flowCanvas, /edge-flow-failed/);
  assert.match(flowCanvas, /edge-flow-pending/);

  // 6) ContextMenu & Inspector：reset_session + collapse + create_group
  const ctxMenu = read("components/CanvasContextMenu.tsx");
  assert.match(ctxMenu, /data-testid="ctx-reset-session"/);
  assert.match(ctxMenu, /data-testid="ctx-toggle-collapse"/);
  assert.match(ctxMenu, /data-testid="ctx-create-group"/);

  const inspector = readInspectorUnitSources();
  assert.match(inspector, /data-testid="inspector-reset-session-btn"/);
  assert.match(inspector, /"node\.reset_session"/);
});

test("实时运行态变色回归：乐观事件流归约（含 sustained / loop reset）、v2 几何运行态琥珀金配色与布线数组遍历", () => {
  const baseView: RunView = {
    derived: true,
    runId: "run_live_color",
    asOfSeq: 1,
    graphId: "g_live",
    branchId: "main",
    goal: { text: "测试", source: "user_supplied" },
    status: "running",
    inputs: [],
    nodes: [{ nodeUid: "svc", status: "sustained", latestEntry: 1, assurance: "recorded", costUsd: 0 }],
    decisions: [],
    acceptance: { declared: [], checked: [], unverifiable: [] },
    assurance: "recorded",
    costSummary: { totalUsd: 0, totalTokens: 0, byNode: {} },
    artifacts: [],
  };

  let v = applyOptimisticRunEventToView(baseView, { seq: 2, type: "node_started", nodeId: "w1", timestamp: 10 });
  assert.equal(v.nodes.find((n) => n.nodeUid === "w1")?.status, "running");

  v = applyOptimisticRunEventToView(v, { seq: 3, type: "gate_waiting", nodeId: "g1", timestamp: 20 });
  assert.equal(v.nodes.find((n) => n.nodeUid === "g1")?.status, "waiting");
  assert.equal(v.status, "waiting");

  v = applyOptimisticRunEventToView(v, { seq: 4, type: "gate_answered", nodeId: "g1", timestamp: 30 });
  assert.equal(v.nodes.find((n) => n.nodeUid === "g1")?.status, "running");
  assert.equal(v.status, "running");

  // warm return 回环复位时，保留 sustained 服务节点，仅重置逻辑节点与回环源
  v = applyOptimisticRunEventToView(v, {
    seq: 5,
    type: "return_loop_triggered",
    nodeId: "goback",
    timestamp: 40,
    data: { chain: ["svc", "w1"], resetMode: "warm" },
  });
  assert.equal(v.nodes.find((n) => n.nodeUid === "svc")?.status, "sustained");
  assert.equal(v.nodes.find((n) => n.nodeUid === "w1")?.status, "idle");
  assert.equal(v.nodes.find((n) => n.nodeUid === "goback")?.status, "idle");

  // v2 几何卡运行态使用琥珀金语义变量（--yellow），且修复 sustained 类名与布线节点数组遍历
  const geoCss = read("styles/04d-node-v2-geometry.css");
  assert.match(geoCss, /\.calcite-node-geo-svg\.pass-shaded\.state-running\s+\.calcite-geo-stroke[\s\S]*?var\(--yellow\)/);
  assert.match(geoCss, /\.calcite-node-geo-svg\.pass-shaded\.state-running\s+\.calcite-geo-fill[\s\S]*?var\(--yellow\)/);
  assert.match(geoCss, /\.calcite-node\[data-run-state="running"\]\s+\.calcite-node-header[\s\S]*?var\(--yellow\)/);
  assert.match(geoCss, /\.calcite-geo-shimmer[\s\S]*?stroke:\s*var\(--yellow\)/);

  const persistCss = read("styles/05-features/persistent-app-nodes.css");
  assert.match(persistCss, /\.calcite-node-geo-svg\.state-sustained\s+\.calcite-geo-stroke/);
  assert.doesNotMatch(persistCss, /\.node-geo-outline/);

  const chamberStateSrc = read("units/canvas/view/useCanvasChamberState.ts");
  assert.doesNotMatch(chamberStateSrc, /Object\.entries\(effectiveRunView\.nodes\)/);
});
