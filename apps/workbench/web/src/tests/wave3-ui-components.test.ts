/**
 * Wave 3 · Track C2：三栏聚焦工作室 / 实时流 / 效率瀑布 / Copilot 两段审阅 /
 * 分组框 / 语义缩放 LOD 的纯函数与状态逻辑单测（>= 12 条）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  EdgeDef,
  ModelCatalogItem,
  NodeInstance,
  NodeTimingSpan,
  RunEfficiencyMetrics,
  Topology,
} from "../types.ts";
import {
  GROUP_PADDING,
  LOD_ENTER_SCALE,
  LOD_EXIT_SCALE,
  MIN_SPAN_WIDTH_PCT,
  adjacentNodeUid,
  buildEfficiencyKpis,
  canApplyCopilotOps,
  computeGroupRect,
  connectionBannerFor,
  dirtyGuardDecision,
  filterSelectedOps,
  formatDurationMs,
  groupModelsByProvider,
  hasConfiguredModel,
  initialCopilotReview,
  isModelNotConfiguredError,
  lodCompactForScale,
  nextLodCompact,
  nodesInsideGroup,
  opsBlockedByUnsavedPrefabs,
  pauseCapsuleFor,
  spanBarGeometry,
  summarizeGraphOp,
  topologyOrder,
  waterfallWindow,
} from "../components/wave3-ui-logic.ts";

// ── 测试夹具 ──────────────────────────────────────────────────────────

function span(partial: Partial<NodeTimingSpan> & { nodeUid: string; startedAt: number; finishedAt: number }): NodeTimingSpan {
  return {
    entry: 1,
    kind: "worker",
    durationMs: Math.max(0, partial.finishedAt - partial.startedAt),
    status: "done",
    costUsd: 0.01,
    tokensIn: 100,
    tokensOut: 50,
    cacheReadTokens: 0,
    ...partial,
  };
}

function metrics(overrides: Partial<RunEfficiencyMetrics> = {}): RunEfficiencyMetrics {
  return {
    runId: "run-c2-demo",
    totalDurationMs: 12_500,
    criticalPathMs: 10_000,
    parallelSpeedup: 1.85,
    schedulerOverheadMs: 2_500,
    totalNodesExecuted: 5,
    cacheHitNodes: 3,
    savedUsdEstimate: 0.042,
    rejectRounds: 2,
    totalCostUsd: 0.31,
    totalTokens: 9_000,
    cacheReadRatio: 0.375,
    spans: [],
    ...overrides,
  };
}

function node(uid: string): NodeInstance {
  return { uid, primitive: "worker", overrides: {}, lifecycle: "active", execMode: "active" };
}

/** ── 1. LOD 迟滞状态机 ─────────────────────────────────────────── */

test("LOD：scale < 0.48 进入紧凑态，> 0.50 才退出（0.02 死区防抖）", () => {
  // 进入：必须严格小于 0.48。
  assert.equal(nextLodCompact(0.47, false), true);
  assert.equal(nextLodCompact(0.48, false), false);
  assert.equal(nextLodCompact(0.40, false), true);
  // 退出：已在紧凑态时，<= 0.50 都保持，严格大于才恢复。
  assert.equal(nextLodCompact(0.48, true), true);
  assert.equal(nextLodCompact(0.49, true), true);
  assert.equal(nextLodCompact(0.50, true), true);
  assert.equal(nextLodCompact(0.51, true), false);
  assert.equal(nextLodCompact(1.0, true), false);
  // 常量与纯函数首帧判定一致。
  assert.equal(LOD_ENTER_SCALE, 0.48);
  assert.equal(LOD_EXIT_SCALE, 0.5);
  assert.equal(lodCompactForScale(0.3), true);
  assert.equal(lodCompactForScale(0.9), false);
});

test("LOD：临界来回缩放不跳闪（0.47→0.49→0.51 序列只有一次翻转）", () => {
  let state = false;
  const trace: boolean[] = [];
  for (const scale of [0.47, 0.48, 0.49, 0.495, 0.5, 0.49, 0.505, 0.499, 0.51]) {
    state = nextLodCompact(scale, state);
    trace.push(state);
  }
  // 到 0.505 才退出一次，随后 0.499 处于死区不回到紧凑。
  assert.deepEqual(trace, [true, true, true, true, true, true, false, false, false]);
});

// ── 2. 效率瀑布图坐标 ───────────────────────────────────────────

test("EfficiencyWaterfall：时间窗口取并集，空数组安全归零", () => {
  assert.deepEqual(waterfallWindow([]), { start: 0, end: 0, totalMs: 0 });
  const spans = [
    span({ nodeUid: "a", startedAt: 1000, finishedAt: 1400 }),
    span({ nodeUid: "b", startedAt: 1300, finishedAt: 1600 }),
    span({ nodeUid: "c", startedAt: 300, finishedAt: 500 }),
  ];
  assert.deepEqual(waterfallWindow(spans), { start: 300, end: 1600, totalMs: 1300 });
});

test("EfficiencyWaterfall：百分比坐标按 [startedAt, finishedAt] 相对绘制并夹紧 0..100", () => {
  const window = { start: 1000, end: 2000, totalMs: 1000 };
  const middle = spanBarGeometry(window, span({ nodeUid: "m", startedAt: 1250, finishedAt: 1750 }));
  assert.deepEqual(middle, { leftPct: 25, widthPct: 50 });
  const head = spanBarGeometry(window, span({ nodeUid: "h", startedAt: 1000, finishedAt: 1100 }));
  assert.deepEqual(head, { leftPct: 0, widthPct: 10 });
  const tail = spanBarGeometry(window, span({ nodeUid: "t", startedAt: 1900, finishedAt: 2000 }));
  assert.equal(tail.leftPct, 90);
  assert.equal(tail.widthPct, 10);
  // 越界与 0ms cached span 至少有可悬停宽度。
  const cached = spanBarGeometry(window, span({ nodeUid: "c", startedAt: 1500, finishedAt: 1500, status: "cached" }));
  assert.equal(cached.leftPct, 50);
  assert.equal(cached.widthPct, MIN_SPAN_WIDTH_PCT);
  // 零窗口不产生 NaN。
  assert.deepEqual(spanBarGeometry({ start: 0, end: 0, totalMs: 0 }, spans0()), { leftPct: 0, widthPct: 100 });
});

function spans0(): NodeTimingSpan {
  return span({ nodeUid: "z", startedAt: 0, finishedAt: 0 });
}

test("EfficiencyWaterfall：8 项 KPI 文案与格式化精确", () => {
  assert.equal(formatDurationMs(0), "0ms");
  assert.equal(formatDurationMs(999), "999ms");
  assert.equal(formatDurationMs(1500), "1.50s");
  assert.equal(formatDurationMs(65_000), "1m05s");
  const kpis = buildEfficiencyKpis(metrics());
  assert.equal(kpis.length, 8);
  assert.deepEqual(kpis.map((kpi) => kpi.key), ["wall", "critical", "speedup", "overhead", "cache", "saved", "reject", "cacheRate"]);
  assert.equal(kpis.find((kpi) => kpi.key === "wall")!.value, "12.50s");
  assert.equal(kpis.find((kpi) => kpi.key === "speedup")!.value, "1.85×");
  assert.equal(kpis.find((kpi) => kpi.key === "saved")!.value, "$0.042");
  assert.equal(kpis.find((kpi) => kpi.key === "cacheRate")!.value, "37.5%");
});

// ── 3. Copilot 两段式审阅 ────────────────────────────────────────

const ops = [
  { op: "instantiate_prefab", uid: "n_test", prefabId: "ws:test-script" },
  { op: "add_edge", edge: { id: "e_x", from: "n_engineer", to: "n_test", kind: "required" } },
  { op: "patch_node_overrides", uid: "n_inspector", patch: { outputContract: { mode: "verdict" } } },
];
const prefabs = [{ id: "ws:test-script" }];

test("CopilotReviewCard：有 suggestedPrefabs 必进 Step 1，默认 op/prefab 全选", () => {
  const draft = initialCopilotReview(ops, prefabs);
  assert.equal(draft.stage, "confirm_prefabs");
  assert.deepEqual(draft.selectedOpIndices, [0, 1, 2]);
  assert.deepEqual(draft.selectedPrefabIds, ["ws:test-script"]);
  assert.deepEqual(draft.savedPrefabIds, []);
  // 无建议预制件 → 直接 Step 2。
  assert.equal(initialCopilotReview(ops, []).stage, "confirm_ops");
});

test("CopilotReviewCard：未越过 Step 1 不允许应用；勾选 0 条亦不允许", () => {
  const draft = initialCopilotReview(ops, prefabs);
  assert.equal(canApplyCopilotOps(draft), false);
  const step2 = { ...draft, stage: "confirm_ops" as const };
  assert.equal(canApplyCopilotOps(step2), true);
  assert.equal(canApplyCopilotOps({ ...step2, selectedOpIndices: [] }), false);
});

test("CopilotReviewCard：取消勾选精确过滤提交子集，顺序保持原索引", () => {
  const selected = filterSelectedOps(ops, [0, 2]);
  assert.equal(selected.length, 2);
  assert.equal(selected[0]!.op, "instantiate_prefab");
  assert.equal(selected[1]!.op, "patch_node_overrides");
  assert.deepEqual(filterSelectedOps(ops, new Set<number>()), []);
});

test("CopilotReviewCard：跳过预制件会自动定位依赖它的 instantiate_prefab op", () => {
  const blocked = opsBlockedByUnsavedPrefabs(ops, ["ws:test-script"], []);
  assert.deepEqual(blocked, [0]);
  assert.deepEqual(opsBlockedByUnsavedPrefabs(ops, ["ws:test-script"], ["ws:test-script"]), []);
  // 非建议预制件（内置）绝不误伤。
  const builtinOps = [{ op: "instantiate_prefab", prefabId: "builtin:engineer" }];
  assert.deepEqual(opsBlockedByUnsavedPrefabs(builtinOps, ["ws:test-script"], []), []);
});

test("CopilotReviewCard：GraphOp 中文摘要可读且带符号语义", () => {
  assert.equal(summarizeGraphOp({ op: "instantiate_prefab", uid: "n_a", prefabId: "builtin:engineer", overrides: { label: "工程师" } }), "+ 新建节点 工程师 (n_a)");
  assert.equal(summarizeGraphOp(ops[1]!), "+ 连线 n_engineer → n_test (required)");
  assert.equal(
    summarizeGraphOp({
      op: "add_edge",
      edge: { id: "e_p", from: "src_img", fromPort: "required", to: "draw_1", toPort: "ref_image", kind: "required" },
    }),
    "+ 连线 src_img.required → draw_1.ref_image (required)",
  );
  assert.match(summarizeGraphOp(ops[2]!), /^~ 修改配置 n_inspector \(outputContract\)$/);
  assert.equal(summarizeGraphOp({ op: "delete_edge", id: "e4" }), "- 删边 e4");
});

// ── 4. 聚焦工作室导航与脏守卫 ────────────────────────────────────

function topo(): Pick<Topology, "nodes" | "edges"> {
  return {
    nodes: { n_source: node("n_source"), n_planner: node("n_planner"), n_engineer: node("n_engineer"), n_sink: node("n_sink"), n_orphan: node("n_orphan") },
    edges: {
      e1: { id: "e1", from: "n_source", to: "n_planner", kind: "required", enabled: true },
      e2: { id: "e2", from: "n_planner", to: "n_engineer", kind: "required", enabled: true },
      e3: { id: "e3", from: "n_engineer", to: "n_sink", kind: "required", enabled: true },
      // reject 回流不得制造环、不得影响拓扑序。
      e4: { id: "e4", from: "n_sink", to: "n_engineer", kind: "reject", enabled: true },
      e5: { id: "e5", from: "n_engineer", to: "n_sink", kind: "required", enabled: false },
    },
  };
}

test("NodeFocusStudio：拓扑序忽略 reject/disabled 边，孤儿节点补尾且稳定", () => {
  const order = topologyOrder(topo());
  assert.deepEqual(order, ["n_source", "n_planner", "n_engineer", "n_sink", "n_orphan"]);
  assert.deepEqual(order, topologyOrder(topo()));
  // 禁止 reject 原路成环。
  const cyclicEdges: Record<string, EdgeDef> = {
    e1: { id: "e1", from: "a", to: "b", kind: "required", enabled: true },
    e2: { id: "e2", from: "b", to: "a", kind: "required", enabled: true },
  };
  const cyclic = { nodes: { a: node("a"), b: node("b") }, edges: cyclicEdges };
  const cycleOrder = topologyOrder(cyclic);
  assert.equal(cycleOrder.length, 2);
  assert.deepEqual(new Set(cycleOrder), new Set(["a", "b"]));
});

test("NodeFocusStudio：Alt+←/→ 相邻节点导航边界不回绕", () => {
  const order = ["a", "b", "c"];
  assert.equal(adjacentNodeUid(order, "a", 1), "b");
  assert.equal(adjacentNodeUid(order, "b", -1), "a");
  assert.equal(adjacentNodeUid(order, "a", -1), null);
  assert.equal(adjacentNodeUid(order, "c", 1), null);
  assert.equal(adjacentNodeUid(order, null, 1), "a");
  assert.equal(adjacentNodeUid(order, "missing", 1), "a");
});

test("NodeFocusStudio：脏草稿关闭/切节点都必须先确认，干净态直接通过", () => {
  assert.equal(dirtyGuardDecision("close", true), "confirm");
  assert.equal(dirtyGuardDecision("navigate", true), "confirm");
  assert.equal(dirtyGuardDecision("close", false), "proceed");
  assert.equal(dirtyGuardDecision("navigate", false), "proceed");
});

// ── 5. 分组框几何 ───────────────────────────────────────────────

test("GraphCanvas：分组框包围盒外扩 padding，空选择返回 null", () => {
  const boxes = {
    a: { x: 100, y: 100, w: 176, h: 92 },
    b: { x: 400, y: 260, w: 176, h: 92 },
  };
  const rect = computeGroupRect(boxes, ["a", "b"]);
  assert.deepEqual(rect, {
    x: 100 - GROUP_PADDING.left,
    y: 100 - GROUP_PADDING.top,
    w: 300 + 176 + GROUP_PADDING.left + GROUP_PADDING.right,
    h: 160 + 92 + GROUP_PADDING.top + GROUP_PADDING.bottom,
  });
  assert.equal(computeGroupRect(boxes, []), null);
  assert.equal(computeGroupRect(boxes, ["missing"]), null);
});

test("GraphCanvas：拖动分组标题只平移中心落在框内的节点，删框不删节点", () => {
  const rect = { x: 0, y: 0, w: 500, h: 300 };
  const boxes = {
    inside: { x: 100, y: 100, w: 176, h: 92 },
    edgeCenterInside: { x: 400, y: 200, w: 176, h: 92 }, // 中心 488,246 仍在框内
    outside: { x: 600, y: 400, w: 176, h: 92 },
    straddling: { x: 440, y: 120, w: 176, h: 92 }, // 中心 528 > 500
  };
  assert.deepEqual(nodesInsideGroup(rect, boxes), ["inside", "edgeCenterInside"]);
});

// ── 6. 模型目录联动 ─────────────────────────────────────────────

function model(providerId: string, id: string, configured: boolean): ModelCatalogItem {
  return { providerId, id, name: id.toUpperCase(), reasoning: false, contextWindow: 128_000, maxTokens: 8_192, configured };
}

test("Inspector：模型按 providerId 分组、已配优先、未配组仍可手动选择", () => {
  const groups = groupModelsByProvider(
    [model("openai", "gpt", false), model("anthropic", "claude", true), model("anthropic", "claude-haiku", false)],
    { anthropic: "Anthropic", openai: "OpenAI" },
  );
  assert.deepEqual(groups.map((group) => group.providerId), ["anthropic", "openai"]);
  assert.equal(groups[0]!.configured, true);
  assert.equal(groups[0]!.providerName, "Anthropic");
  assert.equal(groups[0]!.models.length, 2);
  assert.equal(groups[1]!.configured, false);
  assert.equal(hasConfiguredModel([model("x", "y", false)]), false);
  assert.equal(hasConfiguredModel([model("x", "y", true)]), true);
});

// ── 7. 暂停 / 连接自愈 / 422 引导 ────────────────────────────────

test("GraphCanvas：PAUSE 胶囊 pausing→paused→idle 状态机文案与按钮守卫", () => {
  const pausing = pauseCapsuleFor("pausing", "running");
  assert.match(pausing.label, /PAUSING/);
  assert.equal(pausing.disablePause, true);
  assert.equal(pausing.highlightResume, false);
  const paused = pauseCapsuleFor("paused", "waiting");
  assert.match(paused.label, /PAUSED/);
  assert.equal(paused.highlightResume, true);
  assert.equal(paused.disablePause, true);
  const idle = pauseCapsuleFor("idle", "running");
  assert.equal(idle.label, "RUNNING");
  assert.equal(idle.disablePause, false);
  assert.equal(idle.highlightResume, false);
});

test("Shell：reconnecting / auth_failed 横幅文案，connected/demo 不显示", () => {
  const reconnecting = connectionBannerFor("reconnecting");
  assert.ok(reconnecting);
  assert.equal(reconnecting!.tone, "info");
  assert.match(reconnecting!.title, /重连/);
  const auth = connectionBannerFor("auth_failed");
  assert.ok(auth);
  assert.equal(auth!.tone, "warn");
  assert.match(auth!.title, /401/);
  assert.match(auth!.detail, /热重连/);
  assert.equal(connectionBannerFor("connected"), null);
  assert.equal(connectionBannerFor("demo"), null);
});

test("App：422 / MODEL_NOT_CONFIGURED 多种错误载荷都能触发配置引导", () => {
  assert.equal(isModelNotConfiguredError({ domainCode: "MODEL_NOT_CONFIGURED", httpStatus: 422, message: "缺少模型" }), true);
  assert.equal(isModelNotConfiguredError({ httpStatus: 422, message: "MODEL_NOT_CONFIGURED: n_engineer" }), true);
  assert.equal(isModelNotConfiguredError({ httpStatus: 422, message: "节点模型尚未配置，请前往设置" }), true);
  assert.equal(isModelNotConfiguredError({ data: { domainCode: "MODEL_NOT_CONFIGURED" } }), true);
  assert.equal(isModelNotConfiguredError(new Error("nothing")), false);
  assert.equal(isModelNotConfiguredError({ httpStatus: 409, message: "版本冲突" }), false);
  assert.equal(isModelNotConfiguredError(null), false);
});
