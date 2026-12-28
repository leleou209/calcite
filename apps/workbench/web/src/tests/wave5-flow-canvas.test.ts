/**
 * Wave 5 · Track C2 · `@xyflow/react` 统一画布纯逻辑与静态门禁。
 *
 * 覆盖：
 *  1) `sourceHandle → edge.kind` 映射（pass / reject / error / required）；
 *  2) 拓扑 → XYFlow Nodes / Edges 转换（含 AI 提案绿增 / 琥珀改 / 红删 Diff）；
 *  3) `HitlOverlayCard` 问题 / 闸门负载构造与挂起请求挑选；
 *  4) `ProviderMenu` 零 `window.confirm`、暖纸明镜与 Markdown 接入静态门禁。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readCanvasUnitSources,
  readEditorsAndTerminalUnitSources,
  readModelsAndProxyUnitSources,
  readWorkbenchPagesSources,
} from "./support/read-sources.ts";
import type {
  CopilotProposal,
  EdgeDef,
  GateRequest,
  NodeInstance,
  Prefab,
  RunView,
  Topology,
} from "../types.ts";
import {
  buildFlowGraph,
  buildHitlPayload,
  classifyGateKind,
  edgeKindForSourceHandle,
  handlesForNode,
  pickPendingGate,
  runStateLabel,
  sourceHandleForEdge,
  sourceHandleForEdgeKind,
} from "../lib/flow-graph.ts";

import { resolve } from "node:path";
const read = (path: string): string => readFileSync(resolve(import.meta.dirname, path), "utf8");

function node(
  uid: string,
  primitive: NodeInstance["primitive"],
  overrides: NodeInstance["overrides"] = {},
  prefabId?: string,
  lifecycle: NodeInstance["lifecycle"] = "active",
): NodeInstance {
  return { uid, prefabId, primitive, overrides, lifecycle, execMode: "active" };
}

function edge(id: string, from: string, to: string, kind: EdgeDef["kind"], extra: Partial<EdgeDef> = {}): EdgeDef {
  return { id, from, to, kind, enabled: true, ...extra };
}

function topo(nodes: NodeInstance[], edges: EdgeDef[], id = "g1"): Topology {
  return {
    schemaVersion: 2,
    id,
    name: "测试图",
    profileTags: [],
    version: 3,
    maxLoopCount: 5,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((item) => [item.uid, item])),
    edges: Object.fromEntries(edges.map((item) => [item.id, item])),
  };
}

function runView(nodes: Array<{ nodeUid: string; status: RunView["nodes"][number]["status"] }>, runId = "run-1"): RunView {
  return {
    derived: true,
    runId,
    asOfSeq: 12,
    graphId: "g1",
    branchId: "main",
    goal: { text: "跑通", source: "user_supplied" },
    status: "running",
    inputs: [],
    nodes: nodes.map((item) => ({ nodeUid: item.nodeUid, status: item.status })),
    decisions: [],
    acceptance: { declared: [], checked: [], unverifiable: [] },
    assurance: "recorded",
    costSummary: { totalUsd: 0.01, totalTokens: 10, byNode: {} },
    artifacts: [],
  };
}

function gate(partial: Partial<GateRequest> & { id: string }): GateRequest {
  return {
    graphId: "g1",
    runId: "run-1",
    branchId: "main",
    nodeUid: "n_assistant",
    prompt: "请确认需求范围",
    currentPayload: "先做 IPv4，再补 IPv6",
    options: ["先做 IPv4", "先做 IPv6"],
    allowEditPayload: true,
    requestedAt: 1,
    ...partial,
  } as GateRequest;
}

const PREFABS: Prefab[] = [
  {
    id: "builtin:assistant-spec",
    name: "需求助手",
    description: "访谈并澄清需求",
    category: "assistant",
    icon: "spark",
    primitive: "worker",
    version: 1,
    defaults: { label: "需求助手", model: "claude-opus-5", persona: "向用户提出澄清问题\n并把答案整理成规格说明" },
    builtin: true,
  },
  {
    id: "builtin:judge",
    name: "质检",
    description: "审查产出",
    category: "judge",
    icon: "shield",
    primitive: "judge",
    version: 1,
    defaults: { label: "质检" },
    builtin: true,
  },
];

// ── 1. sourceHandle → edge.kind ─────────────────────────────────────

test("W5-5 edgeKindForSourceHandle：pass / required / reject / error / 空值全部映射正确", () => {
  assert.equal(edgeKindForSourceHandle("pass"), "required");
  assert.equal(edgeKindForSourceHandle("required"), "required");
  assert.equal(edgeKindForSourceHandle("reject"), "reject");
  assert.equal(edgeKindForSourceHandle("error"), "error");
  assert.equal(edgeKindForSourceHandle(null), "required");
  assert.equal(edgeKindForSourceHandle(undefined), "required");
  assert.equal(edgeKindForSourceHandle("unknown-handle"), "required");
  assert.equal(sourceHandleForEdgeKind("reject"), "reject");
  assert.equal(sourceHandleForEdgeKind("error"), "error");
  assert.equal(sourceHandleForEdgeKind("required"), "required");
});

test("W5-5 sourceHandleForEdge：judge 走 pass/reject/error，普通节点走 required/error", () => {
  assert.equal(sourceHandleForEdge({ kind: "required" }, "judge"), "pass");
  assert.equal(sourceHandleForEdge({ kind: "reject" }, "judge"), "reject");
  assert.equal(sourceHandleForEdge({ kind: "error" }, "judge"), "error");
  assert.equal(sourceHandleForEdge({ kind: "reject" }, "worker"), "error");
  assert.equal(sourceHandleForEdge({ kind: "required" }, "worker"), "required");
});

// ── 2. 具名多端口 ───────────────────────────────────────────────────

test("W5-5 handlesForNode：judge 三出口具名、sink 无出口、source 无入口", () => {
  const judge = handlesForNode(node("j", "judge"), "judge");
  assert.deepEqual(judge.sources.map((item) => item.id), ["pass", "reject", "error"]);
  assert.equal(judge.sources[0]!.label, "通过");
  assert.equal(judge.sources[1]!.label, "打回重做");
  assert.deepEqual(judge.targets.map((item) => item.id), ["in"]);

  const worker = handlesForNode(node("w", "worker"), "worker");
  assert.deepEqual(worker.sources.map((item) => item.id), ["required", "error"]);
  assert.deepEqual(worker.targets.map((item) => item.id), ["in"]);

  const sink = handlesForNode(node("s", "sink"), "sink");
  assert.equal(sink.sources.length, 0);
  assert.equal(sink.targets.length, 1);

  const source = handlesForNode(node("src", "source"), "source");
  assert.equal(source.targets.length, 0);
  assert.equal(source.sources.length, 1);
});

// ── 3. 拓扑 → XYFlow ────────────────────────────────────────────────

test("W5-5 buildFlowGraph：激活节点转换、布局坐标、judge 具名出口与运行态标签", () => {
  const topology = topo(
    [
      node("n_src", "source", { label: "输入" }),
      node("n_judge", "judge", { label: "质检", model: "claude-sonnet-5-5" }, "builtin:judge"),
      node("n_worker", "worker", { label: "工程师" }),
      node("n_old", "worker", { label: "已归档" }, undefined, "archived"),
    ],
    [
      edge("e1", "n_src", "n_judge", "required"),
      edge("e2", "n_judge", "n_worker", "reject"),
      edge("e3", "n_src", "n_worker", "required", { enabled: false }),
    ],
  );
  const layout = {
    n_src: { x: 40, y: 80, w: 268, h: 152 },
    n_judge: { x: 380, y: 80, w: 268, h: 152 },
    n_worker: { x: 720, y: 80, w: 268, h: 152 },
  };
  const result = buildFlowGraph({
    topology,
    prefabs: PREFABS,
    layout,
    runView: runView([{ nodeUid: "n_judge", status: "running" }, { nodeUid: "n_worker", status: "running" }]),
  });

  assert.deepEqual(result.nodes.map((item) => item.id), ["n_judge", "n_src", "n_worker"].sort());
  assert.ok(!result.nodes.some((item) => item.id === "n_old"));
  const src = result.nodes.find((item) => item.id === "n_src")!;
  assert.deepEqual(src.position, { x: 40, y: 80 });
  const judge = result.nodes.find((item) => item.id === "n_judge")!;
  assert.equal(judge.data.category, "judge");
  assert.equal(judge.data.statusLabel, "运行中…");
  assert.equal(judge.data.runState, "running");
  assert.equal(judge.data.model, "claude-sonnet-5-5");

  assert.equal(result.edges.length, 2);
  const passEdge = result.edges.find((item) => item.id === "e1")!;
  assert.equal(passEdge.sourceHandle, "required");
  const rejectEdge = result.edges.find((item) => item.id === "e2")!;
  assert.equal(rejectEdge.sourceHandle, "reject");
  assert.equal(rejectEdge.label, "打回重做");
  assert.equal(rejectEdge.data.reject, true);
  assert.equal(rejectEdge.animated, true);
});

// ── 4. AI 提案画布 Diff ─────────────────────────────────────────────

test("W5-5 buildFlowGraph：AI 提案绿增 / 琥珀改 / 红删与幽灵边", () => {
  const topology = topo(
    [
      node("n_src", "source", { label: "输入" }),
      node("n_worker", "worker", { label: "工程师" }),
    ],
    [edge("e1", "n_src", "n_worker", "required")],
  );
  const preview: CopilotProposal = {
    id: "p1",
    summary: "插入需求助手并调整工程师",
    ops: [
      { op: "instantiate_prefab", prefabId: "builtin:assistant-spec", uid: "n_assistant" },
      { op: "patch_node_overrides", uid: "n_worker", patch: { model: "claude-opus-5" } },
      { op: "archive_node", uid: "n_src", reason: "合并入口" },
      { op: "add_edge", edge: { id: "e_new", from: "n_assistant", to: "n_worker", kind: "required", enabled: true } },
    ],
    diagnostics: [],
  };
  const result = buildFlowGraph({ topology, prefabs: PREFABS, preview });

  const added = result.nodes.find((item) => item.id === "n_assistant")!;
  assert.equal(added.data.diffState, "added");
  assert.equal(added.data.statusLabel, "+ 新增");
  assert.equal(added.data.category, "assistant");
  assert.match(added.className ?? "", /diff-added/);

  const modified = result.nodes.find((item) => item.id === "n_worker")!;
  assert.equal(modified.data.diffState, "modified");
  assert.equal(modified.data.statusLabel, "~ 已修改");
  assert.equal(modified.data.model, "claude-opus-5");

  const deleted = result.nodes.find((item) => item.id === "n_src")!;
  assert.equal(deleted.data.diffState, "deleted");
  assert.equal(deleted.data.statusLabel, "− 待删除");

  const ghostEdge = result.edges.find((item) => item.id === "e_new")!;
  assert.equal(ghostEdge.data.diffState, "added");
  assert.match(ghostEdge.label ?? "", /新增/);
  assert.equal(ghostEdge.animated, true);
  assert.match(ghostEdge.className ?? "", /diff-added/);
});

test("W5-5 runStateLabel：就绪 / 运行中 / 等待确认 / 完成 / 失败", () => {
  assert.equal(runStateLabel("ready"), "就绪");
  assert.equal(runStateLabel("running"), "运行中…");
  assert.equal(runStateLabel("waiting"), "等待确认");
  assert.equal(runStateLabel("complete"), "已完成");
  assert.equal(runStateLabel("failed"), "失败");
  assert.equal(runStateLabel("ready", "added"), "+ 新增");
});

// ── 5. HITL 负载 ────────────────────────────────────────────────────

test("W5-6 buildHitlPayload：需求助手提问保留推荐选项与上下文摘要", () => {
  const question = gate({
    id: "q_1",
    kind: "question",
    nodeUid: "n_assistant",
    prompt: "先支持 IPv4 还是 IPv6？",
    currentPayload: "需求：为 portcheck 补齐非法端口用例。".repeat(30),
    options: ["先做 IPv4", "先做 IPv6"],
  } as Partial<GateRequest> & { id: string });
  assert.equal(classifyGateKind(question), "question");
  const payload = buildHitlPayload(question, { nodeLabel: "需求助手" });
  assert.equal(payload.kind, "question");
  assert.equal(payload.nodeLabel, "需求助手");
  assert.equal(payload.recommendedOption, "先做 IPv4");
  assert.deepEqual(payload.options, ["先做 IPv4", "先做 IPv6"]);
  assert.equal(payload.allowEditPayload, true);
  assert.ok(payload.contextSummary.length <= 261);
  assert.ok(payload.contextSummary.endsWith("…"));
});

test("W5-6 buildHitlPayload：人工闸门保留可编辑负载与批准语义", () => {
  const approval = gate({
    id: "gate_7",
    kind: "gate",
    prompt: "批准落盘 delivery.md？",
    currentPayload: "# delivery\n内容",
    options: ["approve", "reject"],
    allowEditPayload: false,
  } as Partial<GateRequest> & { id: string });
  assert.equal(classifyGateKind(approval), "gate");
  const payload = buildHitlPayload(approval);
  assert.equal(payload.kind, "gate");
  assert.equal(payload.currentPayload, "# delivery\n内容");
  assert.equal(payload.allowEditPayload, false);
  assert.equal(payload.contextSummary, "# delivery\n内容");
});

test("W5-6 pickPendingGate：优先当前 Run，其次当前图，忽略已答复闸门", () => {
  const gates = [
    gate({ id: "g-old", runId: "run-old" }),
    gate({ id: "g-run", runId: "run-2" }),
    gate({ id: "g-done", runId: "run-2", status: "answered" }),
  ];
  assert.equal(pickPendingGate(gates, { runId: "run-2", graphId: "g1" })?.id, "g-run");
  assert.equal(pickPendingGate(gates, { runId: "run-3", graphId: "g1" })?.id, "g-run");
  assert.equal(pickPendingGate(gates, { runId: "run-x", graphId: "other" }), null);
  assert.equal(pickPendingGate([], { graphId: "g1" }), null);
});

// ── 6. 静态门禁：暖纸明镜 / Markdown / 零 window.confirm ───────────

test("W5-6 ProviderMenu：零 window.confirm，改为内联二次确认", () => {
  const source = readModelsAndProxyUnitSources();
  assert.doesNotMatch(source, /window\.confirm\s*\(/);
  assert.match(source, /provider-delete-confirm/);
  assert.match(source, /provider-delete-cancel/);
  assert.match(source, /确认删除/);
});

test("W5-6 暖纸明镜与 Markdown：FocusStudio / LiveStreamPanel / Pages 接入", () => {
  const focus = readEditorsAndTerminalUnitSources();
  assert.match(focus, /assistant\.draft_field/);
  assert.match(focus, /focus-ai-persona/);
  assert.match(focus, /focus-ai-acceptance/);
  assert.match(focus, /focus-ai-adopt/);
  assert.match(focus, /FOCUS_WARM_CSS/);
  assert.match(read("../styles/05-features/editors-and-focus.css"), /#E4DEC9/);

  const stream = read("../components/LiveStreamPanel.tsx");
  assert.match(stream, /react-markdown/);
  assert.match(stream, /remark-gfm/);
  assert.match(stream, /stream-markdown/);

  const pages = readWorkbenchPagesSources();
  assert.match(pages, /assistant_to_delivery/);
  assert.match(pages, /empty-assistant-template-btn/);
  assert.match(pages, /gallery-assistant-template-btn/);
  assert.match(pages, /artifact-md-render/);
  assert.match(pages, /artifact-md-source/);
  assert.match(pages, /ReactMarkdown/);
  assert.doesNotMatch(pages, /武装放置/);
  assert.doesNotMatch(pages, /0600 落盘/);
  assert.doesNotMatch(pages, /不可变版本流/);
});

test("W5-5 FlowCanvas：导出统一画布契约与挂起浮卡", () => {
  const source = readCanvasUnitSources();
  assert.match(source, /data-testid="flow-canvas"/);
  assert.match(source, /<CanvasBackdrop/);
  const backdropSrc = read("../components/canvas/CanvasBackdrop.tsx");
  assert.match(backdropSrc, /BackgroundVariant\.Dots/);
  assert.match(source, /<MiniMap/);
  assert.match(source, /studio-quick-run-btn/);
  assert.match(source, /onOpenAssistant\?:/);
  assert.match(source, /onAnswerGate\?:/);
  assert.match(source, /HitlOverlayCard/);

  const hitl = read("../components/HitlOverlayCard.tsx");
  assert.match(hitl, /data-testid="hitl-overlay-card"/);
  assert.match(hitl, /ASK HUMAN/);
  assert.match(hitl, /提交并续跑/);
});
