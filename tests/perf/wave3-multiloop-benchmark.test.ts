/**
 * Wave 3 · Track B —— B1–B6 硬性能基准（真实引擎实测）。
 *
 * B1 调度器框架净开销 · B2 并行扇出加速比 · B3 多循环 REJECT 真实产物闭环 ·
 * B4 dirty_only 槽位复用零重复 · B5 Git 快照+回滚延迟 · B6 1000 delta 节流合并零丢包。
 *
 * 直接调用真实 @calcite/runtime(MessageFlowRuntimeV2) / @calcite/vcs(GitShadowVcs) /
 * @calcite/audit(computeRunMetrics) / @calcite/archive / @calcite/prefab / @calcite/graph。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EdgeDefV2,
  ExecutorCreateContextV2,
  ExecutorFactoryV2,
  GraphTopologyDef,
  NodeExecutorV2,
  NodeInstanceDef,
  NodeRequestV2,
  NodeResultV2,
  PartialExecTarget,
  RuntimeEvent,
} from "@calcite/contract";
import { SlotArchiveStore } from "@calcite/archive";
import { FileArtifactStore } from "@calcite/artifacts";
import { computeRunMetrics, type RunEfficiencyMetrics } from "@calcite/audit";
import { DaemonEventHub } from "@calcite/daemon";
import { compileGraphV2 } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";
import { EventLog } from "@calcite/store";
import { GitShadowVcs } from "@calcite/vcs";

const PERF_BUDGET_MULTIPLIER = (() => {
  const raw = Number(process.env.PERF_BUDGET_MULTIPLIER || 1);
  return Number.isFinite(raw) && raw > 0 ? raw : 1;
})();

const REPORT: string[] = [];
function log(line: string): void {
  REPORT.push(line);
  console.log(line);
}

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── 拓扑构造 ────────────────────────────────────────────────
function sourceNode(uid = "n_source"): NodeInstanceDef {
  return {
    uid,
    prefabId: "builtin:source-task",
    syncedPrefabVersion: 1,
    primitive: "source",
    overrides: { label: uid, source: { active: true, supply: "infinite" } },
    lifecycle: "active",
    execMode: "active",
  };
}
function sinkNode(uid = "n_sink"): NodeInstanceDef {
  return {
    uid,
    prefabId: "builtin:sink-artifact",
    syncedPrefabVersion: 1,
    primitive: "sink",
    overrides: { label: uid, sink: { outputPath: "output.md", format: "markdown" } },
    lifecycle: "active",
    execMode: "active",
  };
}
function workerNode(uid: string, overrides: Record<string, unknown> = {}): NodeInstanceDef {
  return {
    uid,
    prefabId: "builtin:engineer",
    syncedPrefabVersion: 1,
    primitive: "worker",
    overrides: {
      label: uid,
      persona: "",
      toolMode: "none",
      snapshotBeforeRun: false,
      outputContract: { mode: "text" },
      ...overrides,
    },
    lifecycle: "active",
    execMode: "active",
  };
}
function judgeNode(uid: string, overrides: Record<string, unknown> = {}): NodeInstanceDef {
  return {
    uid,
    prefabId: "builtin:inspector",
    syncedPrefabVersion: 1,
    primitive: "judge",
    overrides: {
      label: uid,
      persona: "",
      toolMode: "none",
      snapshotBeforeRun: false,
      outputContract: { mode: "verdict", toolName: "judge_decision" },
      ...overrides,
    },
    lifecycle: "active",
    execMode: "active",
  };
}
function edge(id: string, from: string, to: string, kind: EdgeDefV2["kind"] = "required", extra: Partial<EdgeDefV2> = {}): EdgeDefV2 {
  return { id, from, to, kind, enabled: true, ...extra };
}
function topologyOf(nodes: NodeInstanceDef[], edges: EdgeDefV2[], maxLoopCount = 3): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: "perf-g",
    name: "perf",
    profileTags: [],
    version: 1,
    maxLoopCount,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((n) => [n.uid, n])),
    edges: Object.fromEntries(edges.map((e) => [e.id, e])),
  };
}

interface RunResult {
  report: { status: string };
  events: RuntimeEvent[];
  metrics: RunEfficiencyMetrics;
}

async function runRuntime(
  workspaceDir: string,
  topo: GraphTopologyDef,
  factory: ExecutorFactoryV2,
  opts: { target?: PartialExecTarget; maxConcurrent?: number; artifacts?: boolean } = {},
): Promise<RunResult> {
  const events: RuntimeEvent[] = [];
  const prefabs = new PrefabRegistry({ workspaceDir });
  prefabs.loadAll();
  const archive = new SlotArchiveStore({ workspaceDir });
  const runtime = new MessageFlowRuntimeV2({
    topology: topo,
    prefabs,
    archive,
    executors: factory,
    ...(opts.artifacts ? { artifacts: new FileArtifactStore(workspaceDir) } : {}),
    onEvent: (e) => events.push(e),
    runId: "run-perf",
    maxConcurrent: opts.maxConcurrent ?? 0,
  });
  const report = await runtime.run({
    graphId: topo.id,
    branchId: "main",
    target: opts.target ?? { mode: "full" },
  });
  const metrics = computeRunMetrics("run-perf", events as unknown as Array<Record<string, unknown>>);
  return { report, events, metrics };
}

function stubFactory(
  handler: (nodeUid: string, req: NodeRequestV2, ctx: ExecutorCreateContextV2) => Promise<NodeResultV2>,
  counters?: Record<string, number>,
): ExecutorFactoryV2 {
  return {
    async create(node, ctx) {
      const executor: NodeExecutorV2 = {
        nodeUid: node.uid,
        async execute(req: NodeRequestV2): Promise<NodeResultV2> {
          if (counters) counters[node.uid] = (counters[node.uid] ?? 0) + 1;
          return handler(node.uid, req, ctx);
        },
        async reset() {},
        refresh() {},
        dispose() {},
      };
      return executor;
    },
  };
}

// ── B1 · 调度器框架净开销 ────────────────────────────────────
test("B1 · 10 节点串行 DAG 调度净开销", async () => {
  const ws = tmp("wave3-b1-");
  try {
    const nodes = [sourceNode(), ...Array.from({ length: 8 }, (_, i) => workerNode(`w${i + 1}`)), sinkNode()];
    const edges = nodes.slice(1).map((n, i) => edge(`e${i + 1}`, nodes[i]!.uid, n.uid));
    const topo = topologyOf(nodes, edges);
    const t0 = Date.now();
    const { metrics } = await runRuntime(ws, topo, stubFactory(async () => ({ content: "ok" })));
    const wall = Date.now() - t0;
    log(`B1  wall=${wall}ms totalDuration=${metrics.totalDurationMs}ms overhead=${metrics.schedulerOverheadMs}ms perNode=${(metrics.schedulerOverheadMs / 10).toFixed(3)}ms`);
    assert.ok(metrics.totalDurationMs < 500, `totalDurationMs ${metrics.totalDurationMs} < 500`);
    assert.ok(metrics.schedulerOverheadMs / 10 < 50, `overhead/10 ${metrics.schedulerOverheadMs / 10} < 50`);
    assert.ok(metrics.totalNodesExecuted >= 8, "至少 8 个执行节点");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── B2 · 并行扇出加速比 ──────────────────────────────────────
test("B2 · 4 路并行扇出加速比", async () => {
  const ws = tmp("wave3-b2-");
  try {
    const branches = ["b1", "b2", "b3", "b4"];
    const nodes = [sourceNode(), ...branches.map((b) => workerNode(b)), sinkNode()];
    const edges = [
      edge("e1", "n_source", "b1"),
      edge("e2", "n_source", "b2"),
      edge("e3", "n_source", "b3"),
      edge("e4", "n_source", "b4"),
      edge("e5", "b1", "n_sink"),
      edge("e6", "b2", "n_sink"),
      edge("e7", "b3", "n_sink"),
      edge("e8", "b4", "n_sink"),
    ];
    const topo = topologyOf(nodes, edges);
    const { metrics } = await runRuntime(ws, topo, stubFactory(async () => {
      await sleep(80);
      return { content: "ok" };
    }), { maxConcurrent: 0 });
    log(`B2  totalDuration=${metrics.totalDurationMs}ms speedup=${metrics.parallelSpeedup} unionBusy=${metrics.criticalPathMs}ms`);
    assert.ok(metrics.parallelSpeedup >= 2.2, `speedup ${metrics.parallelSpeedup} >= 2.2`);
    assert.ok(metrics.totalDurationMs < 260, `totalDuration ${metrics.totalDurationMs} < 260`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── B3 · 多循环 REJECT 真实产物闭环 ──────────────────────────
test("B3 · 2 轮 REJECT 回流 + 真实文件产物闭环", async () => {
  const ws = tmp("wave3-b3-");
  try {
    const nodes = [sourceNode(), workerNode("n_planner"), workerNode("n_engineer"), judgeNode("n_inspector"), sinkNode()];
    const edges = [
      edge("e1", "n_source", "n_planner"),
      edge("e2", "n_planner", "n_engineer"),
      edge("e3", "n_engineer", "n_inspector"),
      edge("e4", "n_inspector", "n_engineer", "reject"),
      edge("e5", "n_inspector", "n_sink"),
    ];
    const topo = topologyOf(nodes, edges, 3);
    const counters: Record<string, number> = {};
    const factory = stubFactory(async (uid, req, ctx) => {
      if (uid === "n_planner") {
        writeFileSync(join(ctx.workspaceDir, "plan.md"), "# 计划\n1. 实现除法\n2. 处理除零\n");
        return { content: "计划已提交" };
      }
      if (uid === "n_engineer") {
        const fixed = req.entry >= 3;
        writeFileSync(
          join(ctx.workspaceDir, "app.mjs"),
          fixed
            ? "export function div(a, b) {\n  if (b === 0) throw new Error('div by zero');\n  return a / b;\n}\n"
            : "export function div(a, b) { return a / b; } // BUG 除零未处理\n",
        );
        return { content: `engineer#${req.entry} fixed=${fixed}` };
      }
      if (uid === "n_inspector") {
        const raw = existsSync(join(ctx.workspaceDir, "app.mjs")) ? readFileSync(join(ctx.workspaceDir, "app.mjs"), "utf8") : "";
        if (raw.includes("BUG")) {
          return { content: "存在 BUG", verdict: "REJECT", reason: "除零未处理（BUG 标记）" };
        }
        return { content: "验收通过", verdict: "PASS" };
      }
      if (uid === "n_sink") {
        writeFileSync(join(ctx.workspaceDir, "delivery.md"), "# 交付\napp.mjs 已修复并通过验收\n");
        return { content: "已交付" };
      }
      return { content: req.input };
    }, counters);
    const { report, events, metrics } = await runRuntime(ws, topo, factory, { artifacts: true });
    const entries = new SlotArchiveStore({ workspaceDir: ws }).listEntries("perf-g", "main", "n_engineer");
    const app = readFileSync(join(ws, "app.mjs"), "utf8");
    log(`B3  status=${report.status} rejectRounds=${metrics.rejectRounds} engineerEntries=${entries.length} plannerCalls=${counters["n_planner"]} inspectorCalls=${counters["n_inspector"]}`);
    assert.equal(report.status, "completed");
    assert.ok(metrics.rejectRounds >= 1, `rejectRounds ${metrics.rejectRounds} >= 1`);
    assert.equal(metrics.rejectRounds, 2, "精确 2 轮回流");
    assert.equal(entries.length, 3, "engineer 3 轮留档");
    assert.ok(!app.includes("BUG"), "终版 app.mjs 不含 BUG");
    assert.ok(app.includes("div by zero"), "终版含除零处理");
    assert.ok(existsSync(join(ws, "plan.md")));
    assert.ok(existsSync(join(ws, "output.md")), "sink 应经 ArtifactStore 落盘 output.md");
    assert.ok(readFileSync(join(ws, "output.md"), "utf8").length > 0);
    assert.equal(events.length > 0, true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── B4 · dirty_only 局部重做零重复执行 ──────────────────────
test("B4 · dirty_only 上游槽位复用（planner 0 次重跑）", async () => {
  const ws = tmp("wave3-b4-");
  try {
    const nodes = [sourceNode(), workerNode("n_planner"), workerNode("n_engineer"), judgeNode("n_inspector"), sinkNode()];
    const edges = [
      edge("e1", "n_source", "n_planner"),
      edge("e2", "n_planner", "n_engineer"),
      edge("e3", "n_engineer", "n_inspector"),
      edge("e4", "n_inspector", "n_engineer", "reject"),
      edge("e5", "n_inspector", "n_sink"),
    ];
    const topo = topologyOf(nodes, edges, 3);
    const factory = stubFactory(async (uid, req, ctx) => {
      if (uid === "n_planner") return { content: "计划" };
      if (uid === "n_engineer") {
        writeFileSync(join(ctx.workspaceDir, "app.mjs"), "export function div(a,b){ if(b===0) throw new Error('x'); return a/b; }\n");
        return { content: "ok" };
      }
      if (uid === "n_inspector") {
        const raw = readFileSync(join(ctx.workspaceDir, "app.mjs"), "utf8");
        return raw.includes("BUG") ? { content: "REJECT", verdict: "REJECT" as const } : { content: "PASS", verdict: "PASS" as const };
      }
      return { content: "ok" };
    });
    await runRuntime(ws, topo, factory);

    // 仅改下游 inspector 配置 → 只有 inspector+sink stale。
    const nodes2 = nodes.map((n) => (n.uid === "n_inspector" ? judgeNode("n_inspector", { persona: "复检员（已改）" }) : n));
    const topo2 = topologyOf(nodes2, edges, 3);
    const counters: Record<string, number> = {};
    const factory2 = stubFactory(async (uid, req, ctx) => {
      if (uid === "n_inspector") return { content: "PASS", verdict: "PASS" as const };
      if (uid === "n_engineer") {
        writeFileSync(join(ctx.workspaceDir, "app.mjs"), "export function div(a,b){ if(b===0) throw new Error('x'); return a/b; }\n");
        return { content: "ok" };
      }
      return { content: "ok" };
    }, counters);
    const { metrics } = await runRuntime(ws, topo2, factory2, { target: { mode: "dirty_only" } });
    log(`B4  plannerCalls=${counters["n_planner"] ?? 0} engineerCalls=${counters["n_engineer"] ?? 0} cacheHitNodes=${metrics.cacheHitNodes} executed=${metrics.totalNodesExecuted}`);
    assert.equal(counters["n_planner"] ?? 0, 0, "planner 必须 100% 复用");
    assert.equal(counters["n_engineer"] ?? 0, 0, "engineer 必须 100% 复用");
    assert.ok(metrics.cacheHitNodes >= 1, `cacheHitNodes ${metrics.cacheHitNodes} >= 1`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── B5 · Git 30 文件快照 + 回滚延迟 ──────────────────────────
test("B5 · Git 30 文件工作区快照 + 回滚延迟", async () => {
  const ws = tmp("wave3-b5-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: ws, stdio: "ignore" });
  try {
    git("init", "-q");
    git("config", "user.email", "perf@localhost");
    git("config", "user.name", "perf");
    const files: string[] = [];
    for (let i = 0; i < 30; i++) {
      const p = join(ws, `f${i}.txt`);
      writeFileSync(p, `content-${i}\n`);
      files.push(p);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "init-30");
    const originals = files.map((p) => readFileSync(p, "utf8"));

    const vcs = new GitShadowVcs();
    const t0 = Date.now();
    const snap = await vcs.captureSnapshot(ws, { runId: "run-b5", nodeUid: "n1", phase: "before" });
    const tCapture = Date.now() - t0;

    for (const p of files) writeFileSync(p, "CORRUPTED\n");
    const t1 = Date.now();
    await vcs.diffSnapshots(ws, snap, snap);
    const tDiff = Date.now() - t1;

    const t2 = Date.now();
    await vcs.restoreSnapshot(ws, snap, { mode: "backup_dirty_first" });
    const tRestore = Date.now() - t2;

    const restored = files.every((p, i) => readFileSync(p, "utf8") === originals[i]);
    const status = execFileSync("git", ["status", "--short"], { cwd: ws, encoding: "utf8" }).trim();
    const b5MaxMs = Math.round(2500 * PERF_BUDGET_MULTIPLIER);
    log(`B5  capture=${tCapture}ms diff=${tDiff}ms restore=${tRestore}ms total=${tCapture + tDiff + tRestore}ms budget=${b5MaxMs}ms gitStatusEmpty=${status === ""} restored=${restored}`);
    assert.ok(restored, "还原后 30 文件字节级一致");
    assert.equal(status, "", "还原后 git status 零脏文件");
    assert.ok(tCapture < b5MaxMs, `capture ${tCapture}ms < ${b5MaxMs}ms`);
    assert.ok(tRestore < b5MaxMs, `restore ${tRestore}ms < ${b5MaxMs}ms`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ── B6 · 真实 DaemonEventHub 1000 瞬时 Delta 发布零丢包零落盘 ─────────
test("B6 · 真实 DaemonEventHub 1000 ephemeral delta 零丢包零落盘", async () => {
  const ws = tmp("wave3-b6-");
  try {
    const eventsPath = join(ws, "events.jsonl");
    const eventLog = new EventLog(eventsPath);
    const hub = new DaemonEventHub();
    const received: Array<RuntimeEvent & { ephemeral?: boolean }> = [];
    const runId = "run-b6-real-hub";

    // 预写 1 条持久事件验证 replay 与后续 ephemeral 无干扰
    eventLog.append({ type: "run_started", timestamp: Date.now(), data: { runId } });
    const unsub = hub.subscribeRun(
      runId,
      0,
      (after) => eventLog.readAfter(after, { toleratePartialTail: true }),
      (ev) => received.push(ev as RuntimeEvent & { ephemeral?: boolean }),
    );
    assert.equal(hub.runSubscriptionCount(), 1);

    const totalDeltas = 1000;
    const piece = "0123456789"; // 10 chars
    const t0 = Date.now();
    for (let i = 0; i < totalDeltas; i++) {
      hub.publishEphemeral(runId, {
        type: "node_stream_delta",
        nodeId: "n_worker",
        timestamp: t0 + i,
        data: { index: i, delta: piece },
      });
    }
    const elapsedMs = Date.now() - t0;
    unsub();

    const deltas = received.filter((ev) => ev.type === "node_stream_delta");
    const merged = deltas.map((ev) => String(ev.data?.delta ?? "")).join("");
    const persistedEvents = eventLog.readAfter(0, { toleratePartialTail: true });
    log(
      `B6  deltas=${totalDeltas} delivered=${deltas.length} mergedChars=${merged.length} elapsed=${elapsedMs}ms persisted=${persistedEvents.length} activeSubs=${hub.runSubscriptionCount()}`,
    );

    assert.equal(deltas.length, totalDeltas, "1000 条瞬时 delta 必须 100% 精确送达");
    assert.ok(deltas.every((ev) => ev.seq === 0 && ev.ephemeral === true), "所有瞬时帧必须 seq=0 且 ephemeral=true");
    assert.equal(merged.length, totalDeltas * piece.length, "合并后字符数精确 10000");
    assert.equal(merged, piece.repeat(totalDeltas), "100% 字节顺序一致");
    assert.equal(persistedEvents.length, 1, "events.jsonl 不得被 ephemeral 写入任何额外记录");
    assert.equal(hub.runSubscriptionCount(), 0, "退订后订阅计数归零，零泄漏");
    assert.ok(elapsedMs < Math.round(1500 * PERF_BUDGET_MULTIPLIER), `1000 帧直推耗时 ${elapsedMs}ms 过慢`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("汇总：打印 B1–B6 量化报表", () => {
  console.log("── Wave 3 Track B 量化报表 ──");
  for (const line of REPORT) console.log(line);
  assert.ok(REPORT.some((l) => l.startsWith("B1 ")));
  assert.ok(REPORT.some((l) => l.startsWith("B2 ")));
  assert.ok(REPORT.some((l) => l.startsWith("B3 ")));
  assert.ok(REPORT.some((l) => l.startsWith("B4 ")));
  assert.ok(REPORT.some((l) => l.startsWith("B5 ")));
  assert.ok(REPORT.some((l) => l.startsWith("B6 ")));
});
