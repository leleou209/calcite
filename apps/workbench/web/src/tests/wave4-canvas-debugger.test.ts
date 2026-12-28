/**
 * Wave 4 · Track C2：画布一键运行 / 节点实时遥测 / 连线箭头与标签降噪 /
 * 多循环 Round Diff / 持久化工具留痕 / 可交互宽屏瀑布的纯函数单测。
 *
 * 只导入 .ts 纯逻辑（Node 测试不加载 .tsx），覆盖门禁要求的
 * 行级 Diff、箭头终点缩进几何、REQUIRED 标签显隐、节点遥测摘要、
 * run.tools → ToolCallTraceItem 映射与瀑布交互辅助函数。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { EdgeDef, LayoutEntry, NodeTimingSpan, SlotEntry } from "../types.ts";
import {
  DIFF_MAX_LCS_CELLS,
  FOCUS_NODE_EVENT,
  buildRoundComparison,
  computeLineDiff,
  focusNodeDetail,
  formatElapsedSeconds,
  mapPersistedToolTraces,
  nextWaterfallExpand,
  nodeTelemetrySummary,
  shouldShowEdgeLabel,
  waterfallRowMeta,
  type PersistedToolTrace,
} from "../components/wave3-ui-logic.ts";
import {
  ARROW_INSET_PX,
  ARROW_MARKER_KINDS,
  arrowMarkerGeometry,
  computeEdgeGeometry,
  markerEndForEdge,
} from "../lib/edge-routing.ts";

// ── 测试夹具 ──────────────────────────────────────────────────────────

function box(x: number, y: number, w = 184, h = 92): LayoutEntry {
  return { x, y, w, h };
}

function edge(partial: Partial<EdgeDef> & Pick<EdgeDef, "id" | "from" | "to">): EdgeDef {
  return { kind: "required", enabled: true, ...partial };
}

function slot(partial: Partial<SlotEntry> & Pick<SlotEntry, "entry">): SlotEntry {
  return {
    status: "completed",
    timestamp: 1_700_000_000_000,
    inputsByEdge: {},
    output: { content: "" },
    assurance: "recorded",
    toolTraceIds: [],
    ...partial,
  };
}

// ── 1. computeLineDiff：行级 LCS ───────────────────────────────────────

test("computeLineDiff：完全相同的文本全部标记为 same", () => {
  const rows = computeLineDiff("alpha\nbeta\ngamma", "alpha\nbeta\ngamma");
  assert.equal(rows.length, 3);
  assert.ok(rows.every((row) => row.kind === "same"));
});

test("computeLineDiff：新增行标记为 add，旧行保持 same", () => {
  const rows = computeLineDiff("alpha\nbeta", "alpha\nbeta\ngamma");
  assert.deepEqual(rows.map((row) => [row.kind, row.text]), [
    ["same", "alpha"],
    ["same", "beta"],
    ["add", "gamma"],
  ]);
});

test("computeLineDiff：删除行标记为 del，且不误删相邻行", () => {
  const rows = computeLineDiff("alpha\nbeta\ngamma", "alpha\ngamma");
  assert.deepEqual(rows.map((row) => [row.kind, row.text]), [
    ["same", "alpha"],
    ["del", "beta"],
    ["same", "gamma"],
  ]);
});

test("computeLineDiff：替换行先 del 后 add，保留两侧上下文", () => {
  const rows = computeLineDiff("a\nb\nc", "a\nB\nc");
  assert.deepEqual(rows.map((row) => [row.kind, row.text]), [
    ["same", "a"],
    ["del", "b"],
    ["add", "B"],
    ["same", "c"],
  ]);
});

test("computeLineDiff：CRLF 归一化且空文本/尾部换行不产生幻影空行", () => {
  const rows = computeLineDiff("", "x\r\ny\n");
  assert.deepEqual(rows.map((row) => [row.kind, row.text]), [
    ["add", "x"],
    ["add", "y"],
  ]);
});

test("computeLineDiff：超出 LCS 安全上限时退化为前缀/后缀 + 整段替换", () => {
  const total = Math.ceil(Math.sqrt(DIFF_MAX_LCS_CELLS)) + 200; // 单侧行数平方必超上限
  const oldLines = Array.from({ length: total }, (_, index) => `line-${index}`);
  const newLines = oldLines.slice();
  newLines[Math.floor(total / 2)] = "line-CHANGED";
  const rows = computeLineDiff(oldLines.join("\n"), newLines.join("\n"));
  assert.equal(rows.filter((row) => row.kind === "del").length, 1);
  assert.equal(rows.filter((row) => row.kind === "add").length, 1);
  // 公共前缀/后缀完整保留，不丢行。
  assert.equal(rows.length, total + 1);
});

// ── 2. 箭头终点缩进几何 ───────────────────────────────────────────────

test("arrowMarkerGeometry：尖端相对路径终点沿切线回缩 4–6px", () => {
  const geo = arrowMarkerGeometry();
  assert.ok(ARROW_INSET_PX >= 4 && ARROW_INSET_PX <= 6);
  assert.equal(geo.refY, 0);
  // marker 参考点比尖端右移 inset → 尖端落在路径终点前 inset px。
  assert.equal(geo.refX - geo.tipX, ARROW_INSET_PX);
  // 越界入参被夹紧到 4–6px，绝不把箭头扎进卡片。
  assert.equal(arrowMarkerGeometry(0).refX - arrowMarkerGeometry(0).tipX, 4);
  assert.equal(arrowMarkerGeometry(99).refX - arrowMarkerGeometry(99).tipX, 6);
});

test("computeEdgeGeometry：前向边仍精确落在目标端口，箭头回缩由 marker 参考点保证", () => {
  const boxes = { a: box(100, 100), b: box(420, 260) };
  const e = edge({ id: "e1", from: "a", to: "b" });
  const geo = computeEdgeGeometry(e, [e], (uid) => boxes[uid as keyof typeof boxes]!);
  assert.equal(geo.routedOutside, false);
  // 路径终点 = 目标卡片左边缘端口中心（x=420, y=306）。
  assert.match(geo.d, / 420 306$/);
  const arrow = arrowMarkerGeometry();
  assert.equal(420 - (arrow.refX - arrow.tipX), 415);
});

test("markerEndForEdge：live 黄箭头优先，REJECT 红 / CONDITIONAL 蓝 / 常规灰", () => {
  assert.equal(markerEndForEdge("required"), "url(#calcite-arrow)");
  assert.equal(markerEndForEdge("conditional"), "url(#calcite-arrow-blue)");
  assert.equal(markerEndForEdge("reject"), "url(#calcite-arrow-reject)");
  assert.equal(markerEndForEdge("error"), "url(#calcite-arrow-error)");
  assert.equal(markerEndForEdge("required", true), "url(#calcite-arrow-live)");
  assert.ok(ARROW_MARKER_KINDS.some((marker) => marker.id === "calcite-arrow-live" && marker.fill === "#f5c451"));
});

// ── 3. 智能 REQUIRED 标签显隐策略 ─────────────────────────────────────

test("shouldShowEdgeLabel：普通 required 无自定义 label 默认降噪隐藏", () => {
  const e = edge({ id: "e1", from: "a", to: "b" });
  assert.equal(shouldShowEdgeLabel(e, {}), false);
  assert.equal(shouldShowEdgeLabel(e, { selectedNodeUids: ["c"] }), false);
});

test("shouldShowEdgeLabel：悬停边或选中边时浮显", () => {
  const e = edge({ id: "e1", from: "a", to: "b" });
  assert.equal(shouldShowEdgeLabel(e, { hoveredEdgeId: "e1" }), true);
  assert.equal(shouldShowEdgeLabel(e, { selectedEdgeId: "e1" }), true);
});

test("shouldShowEdgeLabel：悬停/选中关联端点节点时浮显", () => {
  const e = edge({ id: "e1", from: "a", to: "b" });
  assert.equal(shouldShowEdgeLabel(e, { hoveredNodeUid: "a" }), true);
  assert.equal(shouldShowEdgeLabel(e, { selectedNodeUids: ["b"] }), true);
});

test("shouldShowEdgeLabel：REJECT / CONDITIONAL / 自定义 label 永远常显", () => {
  assert.equal(shouldShowEdgeLabel(edge({ id: "r", from: "a", to: "b", kind: "reject" }), {}), true);
  assert.equal(shouldShowEdgeLabel(edge({ id: "c", from: "a", to: "b", kind: "conditional" }), {}), true);
  assert.equal(shouldShowEdgeLabel(edge({ id: "l", from: "a", to: "b", label: "retry" }), {}), true);
});

// ── 4. 节点实时遥测摘要 ───────────────────────────────────────────────

test("nodeTelemetrySummary：running 节点输出秒表 + 轮次 + 最新活跃工具", () => {
  const summary = nodeTelemetrySummary({
    status: "running",
    entry: 2,
    elapsedMs: 4_234,
    toolCalls: [
      { toolName: "read", status: "finished", startedAt: 1 },
      { toolName: "bash", status: "running", startedAt: 2 },
      { toolName: "write", status: "finished", startedAt: 3 },
    ],
  });
  assert.equal(summary.visible, true);
  assert.equal(summary.elapsedLabel, "4.2s");
  assert.equal(summary.loopLabel, "#02");
  assert.equal(summary.activeTool, "bash");
});

test("nodeTelemetrySummary：仅有 entry>1 的历史轮次显示 #02 但不显示秒表", () => {
  const summary = nodeTelemetrySummary({ status: "complete", entry: 3 });
  assert.equal(summary.visible, true);
  assert.equal(summary.loopLabel, "#03");
  assert.equal(summary.elapsedLabel, "");
  assert.equal(summary.activeTool, null);
});

test("nodeTelemetrySummary：idle 且首轮时整行隐藏；startedAt 兜底计时可用", () => {
  assert.equal(nodeTelemetrySummary({ status: "idle", entry: 1 }).visible, false);
  const timed = nodeTelemetrySummary({ status: "running", entry: 1, startedAt: 1_000, now: 61_000 });
  assert.equal(timed.elapsedLabel, "1m00s");
  assert.equal(formatElapsedSeconds(0), "0.0s");
  assert.equal(formatElapsedSeconds(4_200), "4.2s");
});

// ── 5. 持久化 run.tools → ToolCallTraceItem ──────────────────────────

test("mapPersistedToolTraces：同 id 的 start/end 两行合并为一条完整条目", () => {
  const traces: PersistedToolTrace[] = [
    {
      id: "t1",
      nodeUid: "n1",
      phase: "start",
      tool: "bash",
      status: "running",
      startedAt: 1_000,
      summary: "npm test",
      args: { command: "npm test" },
    },
    {
      id: "t1",
      nodeUid: "n1",
      phase: "end",
      tool: "bash",
      status: "ok",
      startedAt: 1_000,
      endedAt: 1_120,
      durationMs: 120,
      result: { stdout: "8 passing" },
    },
  ];
  const items = mapPersistedToolTraces(traces, "n1");
  assert.equal(items.length, 1);
  assert.equal(items[0]!.traceId, "t1");
  assert.equal(items[0]!.toolName, "bash");
  assert.equal(items[0]!.status, "finished");
  assert.equal(items[0]!.argsSummary, "npm test");
  assert.equal(items[0]!.durationMs, 120);
  assert.equal(items[0]!.startedAt, 1_000);
  assert.match(items[0]!.resultPreview ?? "", /8 passing/);
});

test("mapPersistedToolTraces：按节点过滤、错误状态映射并从旧到新排序", () => {
  const traces: PersistedToolTrace[] = [
    { id: "t2", nodeUid: "n2", tool: "write", status: "error", startedAt: 2_000, summary: "写入失败" },
    { id: "t1", nodeUid: "n1", tool: "read", status: "ok", startedAt: 1_000, summary: "读取" },
    { id: "t3", nodeUid: "n1", tool: "grep", status: "running", startedAt: 3_000 },
  ];
  const items = mapPersistedToolTraces(traces, "n1");
  assert.deepEqual(items.map((item) => item.toolName), ["read", "grep"]);
  assert.equal(items[0]!.status, "finished");
  assert.equal(items[1]!.status, "running");
  assert.deepEqual(mapPersistedToolTraces(null), []);
});

// ── 6. Round Diff 结构化对比 ──────────────────────────────────────────

test("buildRoundComparison：汇总状态/verdict/耗时/费用与验收条款变化", () => {
  const left = slot({
    entry: 1,
    status: "rejected",
    output: {
      content: "草案",
      verdict: "REJECT",
      reason: "端口校验缺失",
      conditions: [
        { criterion: "端口校验已实现", met: false },
        { criterion: "旧条款", met: true },
      ],
    },
    cost: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, estimatedUsd: 0.02, durationMs: 1_000, model: "m" },
  });
  const right = slot({
    entry: 2,
    status: "completed",
    output: {
      content: "终稿",
      verdict: "PASS",
      conditions: [
        { criterion: "端口校验已实现", met: true },
        { criterion: "新增条款", met: true },
      ],
    },
    cost: { inputTokens: 12, outputTokens: 6, cacheReadTokens: 0, estimatedUsd: 0.03, durationMs: 800, model: "m" },
  });
  const cmp = buildRoundComparison(left, right);
  assert.equal(cmp.leftEntry, 1);
  assert.equal(cmp.rightEntry, 2);
  assert.equal(cmp.statusChanged, true);
  assert.equal(cmp.verdictFrom, "REJECT");
  assert.equal(cmp.verdictTo, "PASS");
  assert.equal(cmp.verdictChanged, true);
  assert.equal(cmp.durationDeltaMs, -200);
  assert.ok(Math.abs((cmp.costDeltaUsd ?? 0) - 0.01) < 1e-9);
  assert.deepEqual(cmp.conditions.map((change) => [change.criterion, change.kind]), [
    ["端口校验已实现", "changed"],
    ["旧条款", "removed"],
    ["新增条款", "added"],
  ]);
  assert.deepEqual(cmp.rejectReasons, ["端口校验缺失"]);
});

// ── 7. 瀑布交互辅助函数 ───────────────────────────────────────────────

test("瀑布交互辅助：聚焦事件载荷、宽屏开关翻转与完整行 meta", () => {
  const span: NodeTimingSpan = {
    nodeUid: "n-engineer",
    entry: 2,
    kind: "worker",
    startedAt: 100,
    finishedAt: 1_100,
    durationMs: 1_000,
    status: "done",
    costUsd: 0.1234,
    tokensIn: 900,
    tokensOut: 300,
    cacheReadTokens: 100,
  };
  assert.deepEqual(focusNodeDetail(span), { nodeUid: "n-engineer" });
  assert.equal(FOCUS_NODE_EVENT, "calcite:focus-node");
  assert.equal(nextWaterfallExpand(false), true);
  assert.equal(nextWaterfallExpand(true), false);
  assert.deepEqual(waterfallRowMeta(span), {
    duration: "1.00s",
    status: "done",
    tokens: "1200 tok",
    cost: "$0.123",
  });
});
