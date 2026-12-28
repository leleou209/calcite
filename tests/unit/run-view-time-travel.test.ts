/** W2-5：RunViewProjector 时间旅行投影单元测试。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalJson, type RunMetaFile, type SlotEntryRecord } from "@calcite/contract";
import { RunViewProjector, type RunViewEvent } from "@calcite/audit";

const meta: RunMetaFile = {
  schemaVersion: 2,
  runId: "r1",
  graphId: "g",
  graphVersion: 1,
  branchId: "main",
  goal: { text: "时间旅行", source: "user_supplied" },
  status: "completed",
  createdAt: 1,
  endedAt: 9,
};

function rec(partial: Partial<SlotEntryRecord> & { nodeUid: string; entry: number }): SlotEntryRecord {
  return {
    runId: "r1",
    branchId: "main",
    timestamp: partial.entry * 10,
    status: "completed",
    inputsByEdge: {},
    blackboardReadVersions: {},
    inputHash: "in",
    configHash: "cfg",
    output: { content: `out-${partial.nodeUid}-${partial.entry}` },
    artifactRefs: [],
    toolTraceIds: [],
    assurance: "recorded",
    ...partial,
  };
}

const slots: SlotEntryRecord[] = [
  rec({ nodeUid: "src", entry: 1, cost: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, estimatedUsd: 0, durationMs: 1, model: "m" } }),
  rec({
    nodeUid: "eng",
    entry: 1,
    status: "rejected",
    timestamp: 40,
    output: { content: "被拒", verdict: "REJECT", route: "fail", reason: "不行" },
    cost: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, estimatedUsd: 0.1, durationMs: 1, model: "m" },
    toolTraceIds: ["t1"],
  }),
  rec({
    nodeUid: "eng",
    entry: 2,
    timestamp: 60,
    output: { content: "通过", verdict: "PASS", route: "pass" },
    cost: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, estimatedUsd: 0.2, durationMs: 1, model: "m" },
    toolTraceIds: ["t2"],
  }),
];

const events: RunViewEvent[] = [
  { seq: 1, type: "run_started", timestamp: 1, data: { graphId: "g", branchId: "main" } },
  { seq: 2, type: "node_completed", nodeId: "src", timestamp: 10, data: { entry: 1 } },
  { seq: 3, type: "node_started", nodeId: "eng", timestamp: 20, data: { entry: 1 } },
  { seq: 4, type: "node_rejected", nodeId: "eng", timestamp: 40, data: { entry: 1, reason: "不行" } },
  { seq: 5, type: "node_started", nodeId: "eng", timestamp: 50, data: { entry: 2 } },
  { seq: 6, type: "node_completed", nodeId: "eng", timestamp: 60, data: { entry: 2 } },
  { seq: 7, type: "artifact_written", nodeId: "eng", timestamp: 65, data: { path: "out.md", version: 1 } },
  { seq: 8, type: "blackboard_written", nodeId: "eng", timestamp: 70, data: { key: "spec", value: { v: 1 }, version: 1 } },
  { seq: 9, type: "run_ended", timestamp: 90, data: { status: "completed" } },
];

const traces = [
  { id: "t1", seq: 1, nodeUid: "eng", tool: "bash", status: "ok" },
  { id: "t2", seq: 2, nodeUid: "eng", tool: "bash", status: "ok" },
] as never;

function project(asOfSeq?: number) {
  return new RunViewProjector().project({
    run: meta,
    events,
    traces,
    slots,
    ...(asOfSeq !== undefined ? { asOfSeq } : {}),
  });
}

test("asOfSeq=4：REJECT 轮精确可见，eng 状态 complete / latestEntry=1 / 截断费用", () => {
  const view = project(4);
  const eng = view.nodes.find((n) => n.nodeUid === "eng")!;
  assert.equal(eng.status, "complete");
  assert.equal(eng.latestEntry, 1);
  assert.equal(eng.costUsd, 0.1);
  assert.ok(Math.abs(view.costSummary.totalUsd - 0.1) < 1e-9);
  assert.equal(view.status, "running", "run_ended 之前为 running");
  assert.deepEqual(view.blackboardAtSeq, {});
});

test("asOfSeq=5：eng 正在跑 #2，但费用只累计已完成的 #1", () => {
  const view = project(5);
  const eng = view.nodes.find((n) => n.nodeUid === "eng")!;
  assert.equal(eng.status, "running");
  assert.equal(eng.latestEntry, 1);
  assert.equal(eng.costUsd, 0.1);
});

test("asOfSeq=6：#2 完成后累计费用与最新 entry 正确", () => {
  const view = project(6);
  const eng = view.nodes.find((n) => n.nodeUid === "eng")!;
  assert.equal(eng.status, "complete");
  assert.equal(eng.latestEntry, 2);
  assert.ok(Math.abs(eng.costUsd - 0.3) < 1e-9);
  assert.ok(Math.abs(view.costSummary.totalUsd - 0.3) < 1e-9);
});

test("asOfSeq 工具轨迹按完成槽位截断", () => {
  const early = project(4);
  assert.deepEqual(early.toolTraces.map((t) => t.id), ["t1"]);
  const late = project(6);
  assert.deepEqual(late.toolTraces.map((t) => t.id), ["t1", "t2"]);
});

test("blackboard_written 事件重建 blackboardAtSeq 切片", () => {
  const before = project(7);
  assert.deepEqual(before.blackboardAtSeq, {});
  const after = project(8);
  assert.deepEqual(after.blackboardAtSeq, { spec: { value: { v: 1 }, version: 1, updatedBy: "eng" } });
});

test("时间旅行字节级幂等（canonicalJson 两次一致）", () => {
  const a = canonicalJson(project(5));
  const b = canonicalJson(project(5));
  assert.equal(a, b);
});

test("非时间旅行路径保持原行为（优先 cost.json、run.status）", () => {
  const view = new RunViewProjector().project({
    run: meta,
    events,
    traces,
    slots,
    cost: { totalUsd: 9.9, totalTokens: 99, byNode: {} },
    lastSeq: 9,
  });
  assert.equal(view.status, "completed");
  assert.equal(view.costSummary.totalUsd, 9.9);
  assert.equal(view.blackboardAtSeq, undefined);
  assert.equal(view.asOfSeq, 9);
});

test("实时模式（不传 asOfSeq）：运行中/等待中/循环重跑/跳过节点必须保留权威状态，不得被旧槽位或缺失槽位洗白", () => {
  const liveRun: RunMetaFile = { ...meta, status: "running", endedAt: undefined };
  const projector = new RunViewProjector();

  // 1) 首轮刚启动且尚未写入 slot：必须出现在 view.nodes 且为 running；局部运行计划外 node_pruned(not_in_partial_plan) 不得投影
  const firstStart = projector.project({
    run: liveRun,
    events: [
      { seq: 1, type: "run_started", timestamp: 1 },
      { seq: 2, type: "node_started", nodeId: "worker_a", timestamp: 10, data: { entry: 1 } },
      { seq: 3, type: "node_skipped", nodeId: "branch_b", timestamp: 11 },
      { seq: 4, type: "node_pruned", nodeId: "muted_c", timestamp: 12, data: { reason: "mute" } },
      { seq: 5, type: "node_pruned", nodeId: "outside_d", timestamp: 13, data: { reason: "not_in_partial_plan" } },
    ],
    traces: [],
    slots: [],
  });
  assert.equal(firstStart.nodes.find((n) => n.nodeUid === "worker_a")?.status, "running");
  assert.equal(firstStart.nodes.find((n) => n.nodeUid === "branch_b")?.status, "skipped");
  assert.equal(firstStart.nodes.find((n) => n.nodeUid === "muted_c")?.status, "pruned");
  assert.equal(firstStart.nodes.find((n) => n.nodeUid === "outside_d"), undefined);

  // 2) 循环第 2 轮已发 node_started，但磁盘只有第 1 轮 completed 槽位：仍必须为 running 而非旧 complete
  const round2Running = projector.project({
    run: liveRun,
    events: [
      { seq: 1, type: "run_started", timestamp: 1 },
      { seq: 2, type: "node_started", nodeId: "eng", timestamp: 10, data: { entry: 1 } },
      { seq: 3, type: "node_completed", nodeId: "eng", timestamp: 20, data: { entry: 1 } },
      { seq: 4, type: "reject_reset", nodeId: "judge", timestamp: 30, data: { chain: ["eng"] } },
      { seq: 5, type: "node_started", nodeId: "eng", timestamp: 40, data: { entry: 2 } },
    ],
    traces: [],
    slots: [rec({ nodeUid: "eng", entry: 1, status: "completed", timestamp: 20 })],
  });
  assert.equal(round2Running.nodes.find((n) => n.nodeUid === "eng")?.status, "running");
  assert.equal(round2Running.nodes.find((n) => n.nodeUid === "judge")?.status, "idle");

  // 3) 人工闸门等待 → 回答继续运行
  const gateWait = projector.project({
    run: { ...liveRun, status: "waiting" },
    events: [
      { seq: 1, type: "run_started", timestamp: 1 },
      { seq: 2, type: "node_started", nodeId: "gate_1", timestamp: 10, data: { entry: 1 } },
      { seq: 3, type: "gate_waiting", nodeId: "gate_1", timestamp: 15, data: { entry: 1 } },
    ],
    traces: [],
    slots: [],
  });
  assert.equal(gateWait.nodes.find((n) => n.nodeUid === "gate_1")?.status, "waiting");

  const gateResumed = projector.project({
    run: liveRun,
    events: [
      { seq: 1, type: "run_started", timestamp: 1 },
      { seq: 2, type: "node_started", nodeId: "gate_1", timestamp: 10, data: { entry: 1 } },
      { seq: 3, type: "gate_waiting", nodeId: "gate_1", timestamp: 15, data: { entry: 1 } },
      { seq: 4, type: "gate_answered", nodeId: "gate_1", timestamp: 25, data: { entry: 1 } },
    ],
    traces: [],
    slots: [],
  });
  assert.equal(gateResumed.nodes.find((n) => n.nodeUid === "gate_1")?.status, "running");

  // 4) 中途取消的终态运行，不应把被中断节点永久卡在 running
  const cancelled = projector.project({
    run: { ...meta, status: "cancelled" },
    events: [
      { seq: 1, type: "run_started", timestamp: 1 },
      { seq: 2, type: "node_started", nodeId: "worker_a", timestamp: 10, data: { entry: 1 } },
      { seq: 3, type: "run_cancelled", timestamp: 20 },
      { seq: 4, type: "run_ended", timestamp: 21, data: { status: "cancelled" } },
    ],
    traces: [],
    slots: [],
  });
  assert.equal(cancelled.nodes.find((n) => n.nodeUid === "worker_a")?.status, "idle");
});
