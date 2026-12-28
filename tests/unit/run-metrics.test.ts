/** @calcite/audit 执行效率指标引擎单元测试（Wave 3 / W3-5）。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeRunMetrics, type NodeTimingSpan } from "@calcite/audit";

type Ev = {
  [key: string]: unknown;
  seq: number;
  type: string;
  nodeId?: string;
  timestamp: number;
  data?: Record<string, unknown>;
};

let seq = 0;
function ev(type: string, timestamp: number, nodeId?: string, data?: Record<string, unknown>): Ev {
  seq += 1;
  return { seq, type, nodeId, timestamp, data };
}

function resetSeq(): void {
  seq = 0;
}

function span(nodeUid: string, entry: number, start: number, end: number, status: NodeTimingSpan["status"] = "done"): Ev[] {
  const out: Ev[] = [ev("node_started", start, nodeUid, { entry })];
  if (status === "done") out.push(ev("node_completed", end, nodeUid, { entry }));
  else if (status === "failed") out.push(ev("node_failed", end, nodeUid, { entry }));
  else if (status === "skipped") out.push(ev("node_skipped", end, nodeUid, { entry, reason: "x" }));
  return out;
}

test("空事件：全零指标且合法默认", () => {
  resetSeq();
  const m = computeRunMetrics("run-empty", []);
  assert.equal(m.runId, "run-empty");
  assert.equal(m.totalDurationMs, 0);
  assert.equal(m.criticalPathMs, 0);
  assert.equal(m.schedulerOverheadMs, 0);
  assert.equal(m.parallelSpeedup, 1);
  assert.equal(m.totalNodesExecuted, 0);
  assert.equal(m.cacheHitNodes, 0);
  assert.equal(m.spans.length, 0);
});

test("串行链：union busy = 总时长，overhead = 0，加速比 = 1", () => {
  resetSeq();
  const events: Ev[] = [ev("run_started", 1000)];
  events.push(...span("a", 1, 1000, 1100));
  events.push(...span("b", 1, 1100, 1200));
  events.push(...span("c", 1, 1200, 1300));
  events.push(ev("run_ended", 1300, undefined, { status: "completed" }));
  const m = computeRunMetrics("run-serial", events);
  assert.equal(m.totalDurationMs, 300);
  assert.equal(m.criticalPathMs, 300);
  assert.equal(m.schedulerOverheadMs, 0);
  assert.equal(m.parallelSpeedup, 1);
  assert.equal(m.totalNodesExecuted, 3);
  assert.equal(m.spans.map((s) => s.nodeUid).join(","), "a,b,c");
});

test("并行 4 路：加速比 >= 4，union busy 接近单支耗时", () => {
  resetSeq();
  const events: Ev[] = [ev("run_started", 0)];
  for (const uid of ["b1", "b2", "b3", "b4"]) events.push(...span(uid, 1, 0, 80));
  events.push(...span("sink", 1, 80, 80));
  events.push(ev("run_ended", 80, undefined, { status: "completed" }));
  const m = computeRunMetrics("run-par", events);
  assert.equal(m.totalDurationMs, 80);
  assert.equal(m.criticalPathMs, 80, "重叠区间并集 = 80ms");
  assert.equal(m.schedulerOverheadMs, 0);
  assert.equal(m.parallelSpeedup, 4, "4×80 / 80 = 4");
  assert.ok(m.parallelSpeedup >= 2.2);
});

test("REJECT 多轮回流：node_rejected 计数精确", () => {
  resetSeq();
  const events: Ev[] = [ev("run_started", 0)];
  events.push(ev("node_started", 0, "inspector", { entry: 1 }), ev("node_rejected", 50, "inspector", { entry: 1, reason: "r1" }));
  events.push(ev("node_started", 50, "engineer", { entry: 2 }), ev("node_completed", 120, "engineer", { entry: 2 }));
  events.push(ev("node_started", 120, "inspector", { entry: 2 }), ev("node_rejected", 170, "inspector", { entry: 2, reason: "r2" }));
  events.push(ev("node_started", 170, "engineer", { entry: 3 }), ev("node_completed", 240, "engineer", { entry: 3 }));
  events.push(ev("node_started", 240, "inspector", { entry: 3 }), ev("node_completed", 290, "inspector", { entry: 3 }));
  events.push(ev("run_ended", 290, undefined, { status: "completed" }));
  const m = computeRunMetrics("run-reject", events);
  assert.equal(m.rejectRounds, 2);
  const inspectorSpans = m.spans.filter((s) => s.nodeUid === "inspector");
  assert.equal(inspectorSpans.length, 3);
});

test("cachedNodeUids：补 0ms cached span，计入 cacheHitNodes 且不计入执行数", () => {
  resetSeq();
  const events: Ev[] = [ev("run_started", 0), ...span("worker", 1, 0, 60), ev("run_ended", 60, undefined, { status: "completed" })];
  const m = computeRunMetrics("run-cache", events, { cachedNodeUids: ["planner", "reader"] });
  assert.equal(m.cacheHitNodes, 2);
  assert.equal(m.totalNodesExecuted, 1, "cached 不计入执行数");
  const cached = m.spans.filter((s) => s.status === "cached");
  assert.equal(cached.length, 2);
  assert.ok(cached.every((s) => s.durationMs === 0));
  assert.deepEqual(cached.map((s) => s.nodeUid).sort(), ["planner", "reader"]);
});

test("cacheReadRatio 与 schedulerOverheadMs 区间并集精确性", () => {
  resetSeq();
  // 总时长 1000；活跃区间 [0,100] 与 [200,300]，中间 100ms 空隙 + 尾部 700ms。
  const events: Ev[] = [
    ev("run_started", 0),
    ...span("a", 1, 0, 100),
    ...span("b", 1, 200, 300),
    ev("run_ended", 1000, undefined, { status: "completed" }),
  ];
  const m = computeRunMetrics("run-overhead", events, {
    slots: [
      { nodeUid: "a", entry: 1, cost: { inputTokens: 800, outputTokens: 200, cacheReadTokens: 200, estimatedUsd: 0.1 } },
      { nodeUid: "b", entry: 1, cost: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 300, estimatedUsd: 0.2 } },
    ],
  });
  assert.equal(m.criticalPathMs, 200, "[0,100]∪[200,300] = 200ms");
  assert.equal(m.schedulerOverheadMs, 800, "1000 - 200 = 800ms 纯调度空隙");
  assert.equal(m.totalCostUsd, 0.3);
  assert.equal(m.totalTokens, 800 + 200 + 100 + 50);
  // cacheRead / (tokensIn + cacheRead) = 500 / (900 + 500)
  assert.equal(m.cacheReadRatio, 0.3571);
});

test("node_cache_hit 事件：累加 savedUsd 且 durationMs = 0", () => {
  resetSeq();
  const events: Ev[] = [
    ev("run_started", 0),
    ev("node_cache_hit", 10, "worker", { entry: 3, savedUsd: 0.42 }),
    ev("run_ended", 10, undefined, { status: "completed" }),
  ];
  const m = computeRunMetrics("run-hit", events);
  assert.equal(m.cacheHitNodes, 1);
  assert.equal(m.savedUsdEstimate, 0.42);
  assert.equal(m.spans[0]?.status, "cached");
  assert.equal(m.spans[0]?.durationMs, 0);
});

test("run_started 缺失（前置校验提前失败）：耗时按首个事件兜底，不产生 57 年假时长", () => {
  resetSeq();
  const FAIL_AT = 1_770_000_000_000;
  // 真实事故形态：run 在 run_started 之前就因前置校验失败结束，事件里只有 run_ended。
  const events: Ev[] = [
    ev("run_ended", FAIL_AT + 3, undefined, { status: "failed", reason: "preflight_failed" }),
  ];
  const m = computeRunMetrics("run-preflight-fail", events);
  assert.equal(m.totalDurationMs, 0, "单事件 run：起点=终点，耗时为 0 而非 1.77e12");
  assert.equal(m.schedulerOverheadMs, 0);
  assert.equal(m.parallelSpeedup, 1);

  // 有 run_started、但它的合法时间戳恰好是 0 时，必须照常算出真实耗时（0 ≠ 缺失）。
  resetSeq();
  const zeroStart: Ev[] = [
    ev("run_started", 0),
    ...span("worker", 1, 0, 120),
    ev("run_ended", 120, undefined, { status: "completed" }),
  ];
  const m2 = computeRunMetrics("run-zero-start", zeroStart);
  assert.equal(m2.totalDurationMs, 120, "timestamp=0 是合法起点");
  assert.equal(m2.criticalPathMs, 120);
  assert.equal(m2.schedulerOverheadMs, 0);
});
