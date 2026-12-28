/**
 * M4-B —— MessageFlowRuntimeV2 零 LLM 全链路集成测试。
 *
 * 覆盖红队 P0-01 / P0-02 / P0-05 / P0-07 / P1-01 / P1-05 / P1-06 / P1-19 / P1-38
 * 与任务单要求的 8 条回归。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyRuntimeError,
  type CompiledNodePlan,
  type EdgeDefV2,
  type ExecutionPlanV2,
  type ExecutorCreateContextV2,
  type ExecutorFactoryV2,
  type GraphTopologyDef,
  type NodeExecutorV2,
  type NodeInstanceDef,
  type NodeRequestV2,
  type NodeResultV2,
  type RunInvocation,
  type RuntimeEvent,
  type RuntimeStateSnapshot,
  type WorkspaceVcsPort,
} from "@calcite/contract";
import { BUILTIN_PREFABS, PrefabRegistry } from "@calcite/prefab";
import { compileGraphV2 } from "@calcite/graph";
import { SlotArchiveStore } from "@calcite/archive";
import {
  MessageFlowRuntimeV2,
  type RuntimeV2Deps,
} from "@calcite/runtime";

// ═══════════════════════════════════════════════════════════
// 夹具
// ═══════════════════════════════════════════════════════════

type Handler = (req: NodeRequestV2) => NodeResultV2 | Promise<NodeResultV2>;

class MockFactory implements ExecutorFactoryV2 {
  readonly handlers = new Map<string, Handler>();
  readonly calls = new Map<string, number>();
  readonly requests = new Map<string, NodeRequestV2[]>();
  readonly createCalls: string[] = [];

  on(uid: string, handler: Handler): void {
    this.handlers.set(uid, handler);
  }

  count(uid: string): number {
    return this.calls.get(uid) ?? 0;
  }

  requestsOf(uid: string): NodeRequestV2[] {
    return this.requests.get(uid) ?? [];
  }

  async create(node: CompiledNodePlan, _ctx: ExecutorCreateContextV2): Promise<NodeExecutorV2> {
    this.createCalls.push(node.uid);
    return {
      nodeUid: node.uid,
      execute: async (req: NodeRequestV2) => {
        this.calls.set(node.uid, (this.calls.get(node.uid) ?? 0) + 1);
        this.requests.set(node.uid, [...(this.requests.get(node.uid) ?? []), req]);
        const handler = this.handlers.get(node.uid);
        if (!handler) throw new Error(`缺少 mock 执行器：${node.uid}`);
        return handler(req);
      },
      reset: async () => undefined,
      refresh: () => undefined,
      dispose: () => undefined,
    };
  }
}

interface Harness {
  workspaceDir: string;
  prefabs: PrefabRegistry;
  archive: SlotArchiveStore;
  factory: MockFactory;
  events: RuntimeEvent[];
  makeRuntime(topology: GraphTopologyDef, opts?: Partial<RuntimeV2Deps>): MessageFlowRuntimeV2;
  cleanup(): void;
}

function makeHarness(): Harness {
  const workspaceDir = mkdtempSync(join(tmpdir(), "calcite-runtime-v2-"));
  const prefabs = new PrefabRegistry({ workspaceDir });
  prefabs.loadAll();
  const archive = new SlotArchiveStore({ workspaceDir });
  const factory = new MockFactory();
  const events: RuntimeEvent[] = [];
  return {
    workspaceDir,
    prefabs,
    archive,
    factory,
    events,
    makeRuntime(topology, opts = {}) {
      return new MessageFlowRuntimeV2({
        topology,
        prefabs,
        archive,
        executors: factory,
        now: () => 1_700_000_000_000,
        onEvent: (event) => events.push(event),
        ...opts,
      });
    },
    cleanup() {
      rmSync(workspaceDir, { recursive: true, force: true });
    },
  };
}

const PREFAB_PRIMITIVE = new Map(BUILTIN_PREFABS.map((def) => [def.id, def.primitive]));

function prefabNode(
  uid: string,
  prefabId: string,
  extra: Partial<NodeInstanceDef> = {},
): NodeInstanceDef {
  return {
    uid,
    primitive: PREFAB_PRIMITIVE.get(prefabId) ?? "worker",
    prefabId,
    syncedPrefabVersion: 1,
    overrides: {},
    lifecycle: "active",
    execMode: "active",
    ...extra,
  };
}

function edge(
  id: string,
  from: string,
  to: string,
  kind: EdgeDefV2["kind"] = "required",
  extra: Partial<EdgeDefV2> = {},
): EdgeDefV2 {
  return { id, from, to, kind, enabled: true, ...extra };
}

function topology(
  id: string,
  nodes: NodeInstanceDef[],
  edges: EdgeDefV2[],
  extra: Partial<GraphTopologyDef> = {},
): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name: id,
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((node) => [node.uid, node])),
    edges: Object.fromEntries(edges.map((item) => [item.id, item])),
    ...extra,
  };
}

function invocation(topology: GraphTopologyDef, target: RunInvocation["target"]): RunInvocation {
  return { graphId: topology.id, branchId: "main", target };
}

async function waitForEvent(
  events: RuntimeEvent[],
  type: string,
  timeoutMs = 4000,
): Promise<RuntimeEvent> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = events.find((event) => event.type === type);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`等待事件超时：${type}；已见：${events.map((event) => event.type).join(",")}`);
}

function linearTopology(id = "linear"): GraphTopologyDef {
  return topology(
    id,
    [
      prefabNode("src", "builtin:source-task"),
      prefabNode("eng", "builtin:engineer"),
      prefabNode("insp", "builtin:inspector"),
      prefabNode("snk", "builtin:sink-artifact"),
    ],
    [
      edge("e1", "src", "eng"),
      edge("e2", "eng", "insp"),
      edge("e3", "insp", "snk"),
    ],
  );
}

// ═══════════════════════════════════════════════════════════
// 1. P0-01 惰性分支 + Mute 收口
// ═══════════════════════════════════════════════════════════

test("P0-01：未命中的条件分支不执行且整跑 completed，mute 不卡死", async () => {
  const h = makeHarness();
  try {
    const graph = topology(
      "lazy",
      [
        prefabNode("src", "builtin:source-task"),
        prefabNode("router", "builtin:router", {
          overrides: {
            outputContract: {
              mode: "route",
              toolName: "judge_decision",
              routes: ["A", "B"],
            },
          },
        }),
        prefabNode("aPrep", "builtin:engineer"),
        prefabNode("bPrep", "builtin:engineer"),
        prefabNode("merge", "builtin:engineer", { overrides: { joinPolicy: "XOR" } }),
        prefabNode("muted", "builtin:engineer", { execMode: "mute" }),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [
        edge("e0", "src", "router"),
        edge("eA", "router", "aPrep", "conditional", { conditionRoute: "A" }),
        edge("eB", "router", "bPrep", "conditional", { conditionRoute: "B" }),
        edge("ea", "aPrep", "merge"),
        edge("eb", "bPrep", "merge"),
        edge("em", "merge", "snk"),
        edge("eMut", "src", "muted"),
        edge("eMut2", "muted", "snk"),
      ],
    );

    h.factory.on("router", () => ({ content: "路由选择 A", route: "A" }));
    h.factory.on("aPrep", () => ({ content: "A 分支产出" }));
    h.factory.on("merge", () => ({ content: "合流完成" }));
    h.factory.on("bPrep", () => {
      throw new Error("未命中分支绝不能执行");
    });

    const runtime = h.makeRuntime(graph);
    const report = await runtime.run(invocation(graph, { mode: "full" }));

    assert.equal(report.status, "completed");
    assert.equal(h.factory.count("aPrep"), 1);
    assert.equal(h.factory.count("bPrep"), 0, "未命中分支专属节点不得执行");
    assert.equal(h.factory.count("muted"), 0, "mute 节点不得执行");
    assert.equal(report.nodeStatuses.bPrep, "skipped");
    assert.equal(report.nodeStatuses.muted, "pruned");
    assert.equal(report.nodeStatuses.merge, "complete");
    assert.equal(report.nodeStatuses.snk, "complete");
    assert.ok(report.events.some((event) => event.type === "node_skipped" && event.nodeId === "bPrep"));
  } finally {
    h.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 2. P0-02 dirty_only 全命中 + Pin 后 replay 只重跑下游
// ═══════════════════════════════════════════════════════════

test("P0-02：dirty_only 全部命中缓存（0 次执行），Pin 后 replay 只重跑下游并保持 fresh", async () => {
  const h = makeHarness();
  try {
    const graph = linearTopology("cache");
    h.factory.on("eng", (req) => ({ content: `eng:${req.entry}` }));
    h.factory.on("insp", () => ({ content: "验收通过", verdict: "PASS" }));

    const first = await h.makeRuntime(graph).run(invocation(graph, { mode: "full" }));
    assert.equal(first.status, "completed");
    assert.equal(h.factory.count("eng"), 1);

    const second = await h.makeRuntime(graph).run(invocation(graph, { mode: "dirty_only" }));
    assert.equal(second.status, "completed");
    assert.equal(h.factory.count("eng"), 1, "第二轮必须全量命中 node_cache_hit");
    assert.equal(h.factory.count("insp"), 1);
    assert.ok(second.events.some((event) => event.type === "node_cache_hit"));

    h.archive.pinSlot(graph.id, "main", "eng", {
      payload: { content: "手工修正后的产出" },
      note: "手改 Pin",
    });

    const replay = await h.makeRuntime(graph).run(
      invocation(graph, { mode: "replay_from_node", nodeUid: "insp" }),
    );
    assert.equal(replay.status, "completed");
    assert.equal(h.factory.count("eng"), 1, "Pin 节点不得重跑");
    assert.equal(h.factory.count("insp"), 2, "下游验收必须重跑");
    const inspRequests = h.factory.requestsOf("insp");
    assert.ok(inspRequests[1].input.includes("手工修正后的产出"), "下游必须消费 Pin 载荷");

    const fourth = await h.makeRuntime(graph).run(invocation(graph, { mode: "dirty_only" }));
    assert.equal(fourth.status, "completed");
    assert.equal(h.factory.count("insp"), 2, "Pin 重跑后下游应保持 fresh，不得再次执行");
  } finally {
    h.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 3. P0-05 Pin 作为 REJECT 目标临时挂起
// ═══════════════════════════════════════════════════════════

test("P0-05：Pin 作为 REJECT 目标时本轮挂起 Pin 执行真实上游，不死循环", async () => {
  const h = makeHarness();
  try {
    const graph = linearTopology("pin-reject");
    graph.edges.r = edge("r", "insp", "eng", "reject");
    h.factory.on("eng", () => ({ content: "真实上游产出" }));
    let inspCalls = 0;
    h.factory.on("insp", () => {
      inspCalls++;
      return inspCalls === 1
        ? { content: "", verdict: "REJECT", reason: "不达标" }
        : { content: "通过", verdict: "PASS" };
    });

    h.archive.pinSlot(graph.id, "main", "eng", {
      payload: { content: "错误的 Pin 内容" },
    });

    const runtime = h.makeRuntime(graph);
    const report = await runtime.run(invocation(graph, { mode: "full" }));

    assert.equal(report.status, "completed");
    assert.equal(h.factory.count("eng"), 1, "Pin 必须被临时挂起并执行真实上游");
    assert.equal(h.factory.count("insp"), 2);
    assert.ok(
      report.events.some(
        (event) => event.type === "pin_suspended_by_reject" && event.nodeId === "eng",
      ),
    );
    const pin = h.archive.getSlotMeta(graph.id, "main", "eng").pin;
    assert.equal(pin?.pinned, true, "运行结束后原 Pin 必须保留");
  } finally {
    h.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 4. P0-07 三跳 REJECT 中间节点重置
// ═══════════════════════════════════════════════════════════

test("P0-07：3 跳 reject 中间节点 B 被成套重置并重跑", async () => {
  const h = makeHarness();
  try {
    const graph = topology(
      "multi-hop",
      [
        prefabNode("src", "builtin:source-task"),
        prefabNode("T", "builtin:engineer"),
        prefabNode("B", "builtin:engineer"),
        prefabNode("judge", "builtin:inspector"),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [
        edge("e1", "src", "T"),
        edge("e2", "T", "B"),
        edge("e3", "B", "judge"),
        edge("e4", "judge", "snk"),
        edge("r", "judge", "T", "reject"),
      ],
    );

    let tCalls = 0;
    let judgeCalls = 0;
    h.factory.on("T", () => ({ content: `T-v${++tCalls}` }));
    h.factory.on("B", (req) => ({ content: `B(${req.input.replace(/\s+/g, " ").trim()})` }));
    h.factory.on("judge", () => {
      judgeCalls++;
      return judgeCalls === 1
        ? { content: "", verdict: "REJECT", reason: "需要重做" }
        : { content: "通过", verdict: "PASS" };
    });

    const runtime = h.makeRuntime(graph);
    const report = await runtime.run(invocation(graph, { mode: "full" }));
    assert.equal(report.status, "completed");
    assert.equal(h.factory.count("T"), 2);
    assert.equal(h.factory.count("B"), 2, "中间节点 B 必须被重置并重跑");
    assert.equal(h.factory.count("judge"), 2);
    assert.equal(report.loops.judge, 1);
    const reset = report.events.find((event) => event.type === "reject_reset");
    assert.ok(reset);
    assert.deepEqual(reset.data?.chain, ["B", "T"]);
  } finally {
    h.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 5. Error Port + Retry
// ═══════════════════════════════════════════════════════════

test("Error Port：重试耗尽后走 error 边进降级节点，整跑 completed", async () => {
  const h = makeHarness();
  try {
    const graph = topology(
      "error-port",
      [
        prefabNode("src", "builtin:source-task"),
        prefabNode("flaky", "builtin:engineer", {
          overrides: {
            retry: { maxAttempts: 3, backoffMs: 0, retryOn: ["tool_error"] },
          },
        }),
        prefabNode("fallback", "builtin:engineer"),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [
        edge("e1", "src", "flaky"),
        edge("e2", "flaky", "snk"),
        edge("eErr", "flaky", "fallback", "error"),
        edge("e3", "fallback", "snk"),
      ],
    );

    h.factory.on("flaky", () => ({ content: "", error: "tool boom" }));
    h.factory.on("fallback", (req) => ({ content: `降级处理：${req.input}` }));

    const runtime = h.makeRuntime(graph);
    const report = await runtime.run(invocation(graph, { mode: "full" }));

    assert.equal(report.status, "completed");
    assert.equal(h.factory.count("flaky"), 3, "应重试 2 次后仍失败");
    assert.equal(h.factory.count("fallback"), 1);
    assert.ok(report.events.some((event) => event.type === "node_retry_scheduled"));
    assert.ok(report.events.some((event) => event.type === "node_error_routed"));
    assert.equal(report.nodeStatuses.flaky, "complete", "error 边兜底后不得炸毁整跑");
  } finally {
    h.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 6. 预算熔断 + resumeFromWait
// ═══════════════════════════════════════════════════════════

test("预算熔断：超 maxUsd 挂起，resumeFromWait 放宽后跑完", async () => {
  const h = makeHarness();
  try {
    const graph = linearTopology("budget");
    h.factory.on("eng", () => ({
      content: "昂贵产出",
      cost: {
        inputTokens: 100,
        outputTokens: 100,
        cacheReadTokens: 0,
        estimatedUsd: 1,
        durationMs: 10,
        model: "mock",
      },
    }));
    h.factory.on("insp", () => ({ content: "通过", verdict: "PASS" }));

    const runtime = h.makeRuntime(graph);
    const pending = runtime.run({
      ...invocation(graph, { mode: "full" }),
      budget: { maxUsd: 0.5 },
    });
    await waitForEvent(h.events, "budget_exceeded");
    assert.equal(runtime.getCurrentStatus(), "waiting");
    runtime.resumeFromWait({ grantExtraBudgetUsd: 10 });
    const report = await pending;
    assert.equal(report.status, "completed");
  } finally {
    h.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 7. Acceptance 防造假
// ═══════════════════════════════════════════════════════════

function acceptanceGraph(id: string): GraphTopologyDef {
  return topology(
    id,
    [
      prefabNode("src", "builtin:source-task"),
      prefabNode("eng", "builtin:engineer"),
      prefabNode("insp", "builtin:inspector", {
        overrides: {
          outputContract: {
            mode: "verdict",
            toolName: "judge_decision",
            acceptance: ["全部单测通过"],
          },
        },
      }),
      prefabNode("snk", "builtin:sink-artifact"),
    ],
    [edge("e1", "src", "eng"), edge("e2", "eng", "insp"), edge("e3", "insp", "snk")],
  );
}

test("Acceptance：逐字改写或证据不可用 → 强行剥夺 PASS", async () => {
  const h = makeHarness();
  try {
    const graph = acceptanceGraph("acceptance");
    h.factory.on("eng", () => ({ content: "实现完成" }));
    h.factory.on("insp", () => ({
      content: "我认为通过",
      verdict: "PASS",
      conditions: [{ criterion: "全部单测通过（已改写）", met: true }],
    }));

    const runtime = h.makeRuntime(graph);
    const report = await runtime.run(invocation(graph, { mode: "full" }));
    assert.equal(report.status, "failed");
    const record = h.archive.getEntry(graph.id, "main", "insp", 1)!;
    assert.equal(record.output.verdict, "REJECT");
    assert.match(String(record.output.reason), /验收核验未通过/);
  } finally {
    h.cleanup();
  }
});

test("Acceptance：真实 trace 证据 + 逐字 criterion → PASS 保留", async () => {
  const h = makeHarness();
  try {
    const graph = acceptanceGraph("acceptance-ok");
    h.factory.on("eng", () => ({ content: "实现完成" }));
    h.factory.on("insp", (req) => {
      req.hooks?.onToolTrace?.({
        traceId: "trace-1",
        runId: "",
        nodeUid: "insp",
        entry: req.entry,
        toolName: "bash",
        startedAt: 0,
        args: { command: "npm test" },
        result: "1 passed",
        exitCode: 0,
        status: "ok",
      });
      return {
        content: "通过",
        verdict: "PASS",
        conditions: [{ criterion: "全部单测通过", met: true, evidenceRef: "trace-1" }],
      };
    });

    const runtime = h.makeRuntime(graph);
    const report = await runtime.run(invocation(graph, { mode: "full" }));
    assert.equal(report.status, "completed");
    const record = h.archive.getEntry(graph.id, "main", "insp", 1)!;
    assert.equal(record.output.verdict, "PASS");
    assert.deepEqual(record.toolTraceIds, ["trace-1"]);
    // P1-05：judge PASS 向下游投递的是「所有 required 入边按 edgeId 排序 join」。
    assert.equal(record.deliveredByEdge?.e3?.content, "实现完成");
  } finally {
    h.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 8. Debug in Editor
// ═══════════════════════════════════════════════════════════

test("Debug in Editor：从失败运行 fork 调试分支并自动 Pin 全部直接上游", async () => {
  const h = makeHarness();
  try {
    const graph = linearTopology("debug");
    h.factory.on("eng", () => ({ content: "工程师产出" }));
    h.factory.on("insp", () => {
      throw new Error("验收执行崩溃");
    });

    const failed = await h.makeRuntime(graph).run(invocation(graph, { mode: "full" }));
    assert.equal(failed.status, "failed");

    const seeded = await MessageFlowRuntimeV2.seedDebugBranchFromRun({
      graphId: graph.id,
      sourceRunId: failed.runId,
      focusNodeUid: "insp",
      archive: h.archive,
      topology: graph,
      prefabs: h.prefabs,
      runCatalog: { getRunMeta: () => ({ branchId: "main" }) },
    });
    assert.deepEqual(seeded.pinnedNodeUids, ["eng"]);
    assert.notEqual(seeded.branch.id, "main");
    assert.equal(
      h.archive.getSlotMeta(graph.id, seeded.branch.id, "eng").pin?.pinned,
      true,
    );

    h.factory.handlers.set("insp", () => ({ content: "修复后通过", verdict: "PASS" }));
    const debugRun = await h.makeRuntime(graph).run({
      graphId: graph.id,
      branchId: seeded.branch.id,
      target: { mode: "run_single_node", nodeUid: "insp" },
    });
    assert.equal(debugRun.status, "completed");
    assert.equal(h.factory.count("insp"), 2, "失败一次 + 调试分支单点重跑一次");
    assert.equal(h.factory.count("eng"), 1, "上游 Pin 不应重新执行");
  } finally {
    h.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 9. pause / resume / cancel（P1-38）
// ═══════════════════════════════════════════════════════════

test("P1-38：pause 挂起后 resumeFromWait 继续跑完", async () => {
  const h = makeHarness();
  try {
    const graph = linearTopology("pause");
    h.factory.on("eng", () => ({ content: "产出" }));
    h.factory.on("insp", () => ({ content: "通过", verdict: "PASS" }));

    const runtime = h.makeRuntime(graph);
    await runtime.pause("test_pause");
    const pending = runtime.run(invocation(graph, { mode: "full" }));
    await waitForEvent(h.events, "run_paused");
    // W20-2：pause 的权威状态是 paused（waiting 只留给 Gate/预算）。
    assert.equal(runtime.getCurrentStatus(), "paused");
    runtime.resumeFromWait();
    const report = await pending;
    assert.equal(report.status, "completed");
  } finally {
    h.cleanup();
  }
});

test("cancel 终态为 cancelled 且发 run_cancelled 事件（QA-03 P1-5）", async () => {
  const h = makeHarness();
  try {
    const graph = topology(
      "cancel-flow",
      [prefabNode("src", "builtin:source-task"), prefabNode("eng", "builtin:engineer")],
      [edge("e1", "src", "eng")],
    );
    h.factory.on("eng", async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { content: "late" };
    });

    const runtime = h.makeRuntime(graph);
    const pending = runtime.run(invocation(graph, { mode: "full" }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    runtime.cancel("qa_cancel");
    const report = await pending;

    assert.equal(report.status, "cancelled");
    assert.ok(h.events.some((event) => event.type === "run_cancelled"));
    const ended = h.events.find((event) => event.type === "run_ended");
    assert.ok(ended);
    assert.equal(
      (ended!.data as { status?: string } | undefined)?.status,
      "cancelled",
    );
  } finally {
    h.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 9.5 optional 自动投递 / bypass 透传
// ═══════════════════════════════════════════════════════════

test("optional 边上游完成即自动投递，且不阻塞 Barrier", async () => {
  const h = makeHarness();
  try {
    const graph = topology(
      "optional-flow",
      [
        prefabNode("src", "builtin:source-task"),
        prefabNode("eng", "builtin:engineer"),
        prefabNode("opt", "builtin:engineer"),
        prefabNode("insp", "builtin:inspector"),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [
        edge("e1", "src", "eng"),
        edge("e2", "eng", "insp"),
        edge("e3", "src", "opt"),
        edge("eOpt", "opt", "insp", "optional"),
        edge("e4", "insp", "snk"),
      ],
    );
    h.factory.on("eng", () => ({ content: "eng-output" }));
    h.factory.on("opt", () => ({ content: "opt-output" }));
    h.factory.on("insp", () => ({ content: "通过", verdict: "PASS" }));

    const report = await h.makeRuntime(graph).run(invocation(graph, { mode: "full" }));
    assert.equal(report.status, "completed");
    assert.match(h.factory.requestsOf("insp")[0].input, /opt-output/, "optional 载荷必须自动投递");
  } finally {
    h.cleanup();
  }
});

test("bypass 节点不调执行器，聚合上游内容穿透下游", async () => {
  const h = makeHarness();
  try {
    const graph = topology(
      "bypass",
      [
        prefabNode("src", "builtin:source-task", {
          overrides: { source: { defaultContent: "任务" } },
        }),
        prefabNode("pass", "builtin:engineer", { execMode: "bypass" }),
        prefabNode("insp", "builtin:inspector"),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [edge("e1", "src", "pass"), edge("e2", "pass", "insp"), edge("e3", "insp", "snk")],
    );
    h.factory.on("pass", () => {
      throw new Error("bypass 不得调用执行器");
    });
    h.factory.on("insp", () => ({ content: "通过", verdict: "PASS" }));

    const report = await h.makeRuntime(graph).run(invocation(graph, { mode: "full" }));
    assert.equal(report.status, "completed");
    assert.equal(h.factory.count("pass"), 0);
    assert.equal(h.factory.requestsOf("insp")[0].input, "任务"); // source-task 默认内容
    const record = h.archive.getEntry(graph.id, "main", "pass", 1)!;
    assert.equal(record.status, "bypassed");
  } finally {
    h.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 10. P1-05 / P1-06：结构化投递契约
// ═══════════════════════════════════════════════════════════

test("M1-5：受管工作运行没有上游输入时，worker 仍收到订单目标与步骤 expected", async () => {
  const h = makeHarness();
  try {
    const graph = topology(
      "managed-empty-input",
      [prefabNode("reader", "builtin:reader")],
      [],
    );
    h.factory.on("reader", () => ({ content: "审计结论：已检查 apps/daemon/src" }));
    const goal = "任务目标：审计后端代码质量\n\n本步骤预期产出：带 file:line 的后端检查报告";
    const report = await h.makeRuntime(graph, { managedRun: true }).run({
      ...invocation(graph, { mode: "run_single_node", nodeUid: "reader" }),
      goal: { text: goal, source: "user_supplied" },
    });
    assert.equal(report.status, "completed");
    const request = h.factory.requestsOf("reader")[0]!;
    assert.ok(request.input.trim().length > 0, "worker 不得收到空 user message");
    assert.match(request.input, /任务目标：审计后端代码质量/);
    assert.match(request.input, /本步骤预期产出：带 file:line 的后端检查报告/);
  } finally {
    h.cleanup();
  }
});

test("P1-05/P1-06：plan_json 投递结构化 JSON，judge PASS 投递被验收产出", async () => {
  const h = makeHarness();
  try {
    const graph = topology(
      "structured",
      [
        prefabNode("src", "builtin:source-task"),
        prefabNode("planner", "builtin:planner"),
        prefabNode("judge", "builtin:inspector"),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [edge("e1", "src", "planner"), edge("e2", "planner", "judge"), edge("e3", "judge", "snk")],
    );
    const plan = ["步骤一", "步骤二"];
    h.factory.on("planner", () => ({ content: "自然语言计划", plan }));
    h.factory.on("judge", () => ({ content: "通过", verdict: "PASS" }));

    const report = await h.makeRuntime(graph).run(invocation(graph, { mode: "full" }));
    assert.equal(report.status, "completed");

    const expected = JSON.stringify(plan, null, 2);
    const plannerRecord = h.archive.getEntry(graph.id, "main", "planner", 1)!;
    assert.equal(plannerRecord.deliveredByEdge?.e2?.content, expected);
    const judgeRecord = h.archive.getEntry(graph.id, "main", "judge", 1)!;
    assert.equal(judgeRecord.inputsByEdge.e2.content, expected);
    assert.equal(judgeRecord.deliveredByEdge?.e3?.content, expected);
    assert.equal(report.outputs.snk, expected);
  } finally {
    h.cleanup();
  }
});

test("W19 契约修复：planner 首次未提交 plan，即使 maxAttempts=1 / retryOn=[] 也自动重试一次", async () => {
  const h = makeHarness();
  try {
    const graph = topology(
      "planner-repair",
      [
        prefabNode("src", "builtin:source-task"),
        prefabNode("planner", "builtin:planner"),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [edge("e1", "src", "planner"), edge("e2", "planner", "snk")],
    );
    let calls = 0;
    h.factory.on("planner", () => {
      calls += 1;
      return calls === 1
        ? { content: "我先解释思路，不提交结构化计划" }
        : { content: "结构化计划", plan: ["步骤一"] };
    });

    const report = await h.makeRuntime(graph).run(invocation(graph, { mode: "full" }));
    assert.equal(report.status, "completed");
    assert.equal(h.factory.count("planner"), 2, "契约缺失应触发一次定向修复重试");
    const requests = h.factory.requestsOf("planner");
    assert.match(requests[1]!.input, /submit_plan/, "第二次输入必须明确要求调用 submit_plan");
    assert.ok(
      report.events.some((event) => event.type === "node_retry_scheduled" && event.data?.contractRepair === true),
      "应发出 contractRepair 重试事件",
    );
  } finally {
    h.cleanup();
  }
});

test("W19 暂停检查点：同分支第二轮 state.entry 必须等于 archive 实际 entry", async () => {
  const h = makeHarness();
  try {
    const makeGraph = (content: string): GraphTopologyDef =>
      topology(
        "checkpoint-entry",
        [
          prefabNode("src", "builtin:source-task", {
            overrides: { source: { defaultContent: content } },
          }),
          prefabNode("eng", "builtin:engineer"),
          prefabNode("insp", "builtin:inspector"),
          prefabNode("snk", "builtin:sink-artifact"),
        ],
        [
          edge("e1", "src", "eng"),
          edge("e2", "eng", "insp"),
          edge("e3", "insp", "snk"),
        ],
      );
    h.factory.on("eng", (req) => ({ content: `产出(${req.input})` }));
    h.factory.on("insp", () => ({ content: "通过", verdict: "PASS" }));

    // 第一轮：建立 archive entry 1。
    const first = await h.makeRuntime(makeGraph("run-1")).run(invocation(makeGraph("run-1"), { mode: "full" }));
    assert.equal(first.status, "completed");

    // 第二轮：输入不同 → 不复用；运行时局部 entryCount 从 0 起，archive 已到 2。
    const checkpoints: RuntimeStateSnapshot[] = [];
    const secondGraph = makeGraph("run-2");
    const second = await h.makeRuntime(secondGraph, {
      onCheckpoint: (state) => checkpoints.push(state),
    }).run(invocation(secondGraph, { mode: "full" }));
    assert.equal(second.status, "completed");

    const latest = checkpoints[checkpoints.length - 1]!;
    assert.equal(latest.nodeState.eng?.entry, 2, "检查点必须跟随 archive entry，不能停在局部计数 1");
    assert.equal(latest.nodeState.src?.entry, 2, "source 的 entry 同样必须跟随 archive");
    const archiveEntries = h.archive.listEntries(secondGraph.id, "main", "eng");
    assert.equal(archiveEntries.at(-1)?.entry, 2);
  } finally {
    h.cleanup();
  }
});

test("P1-01：maxLoopCount=2 时第 2 次 REJECT 即失败（与 v1 基线一致）", async () => {
  const h = makeHarness();
  try {
    const graph = linearTopology("loop-limit");
    graph.maxLoopCount = 2;
    graph.edges.r = edge("r", "insp", "eng", "reject");
    h.factory.on("eng", () => ({ content: "产出" }));
    h.factory.on("insp", () => ({ content: "", verdict: "REJECT", reason: "不合格" }));

    const report = await h.makeRuntime(graph).run(invocation(graph, { mode: "full" }));
    assert.equal(report.status, "failed");
    assert.equal(report.loops.insp, 2);
    assert.equal(h.factory.count("insp"), 2);
  } finally {
    h.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 12. 快照失败独立归类（snapshot_failed ≠ executor_threw）
// ═══════════════════════════════════════════════════════════

test("快照失败：标记 snapshot_failed 并携带 relPath/code，Agent 不启动且不误标 executor_threw", async () => {
  const h = makeHarness();
  try {
    const graph = topology(
      "snapshot-fail",
      [
        prefabNode("src", "builtin:source-task"),
        prefabNode("eng", "builtin:engineer"),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [edge("e1", "src", "eng"), edge("e2", "eng", "snk")],
    );
    h.factory.on("eng", () => ({ content: "快照失败时绝不应执行到这里" }));

    const blockedPath = join(h.workspaceDir, "edge-profile", "LOCK");
    let captureCalls = 0;
    const vcs = {
      kind: "copy_fallback",
      supportsParallelWriteIsolation: false,
      isGitRepo: async () => false,
      captureSnapshot: async () => {
        captureCalls += 1;
        const err = new Error(`EBUSY: resource busy or locked, open '${blockedPath}'`) as NodeJS.ErrnoException;
        err.code = "EBUSY";
        err.path = blockedPath;
        throw err;
      },
      restoreSnapshot: async () => ({}),
      diffSnapshots: async () => [],
      acquireWorktree: async () => {
        throw new Error("unsupported");
      },
      mergeWorktree: async () => ({ ok: true }),
      releaseWorktree: async () => undefined,
      pruneSnapshots: async () => ({ pruned: 0 }),
    } as unknown as WorkspaceVcsPort;

    const report = await h.makeRuntime(graph, { vcs }).run(invocation(graph, { mode: "full" }));

    assert.equal(report.status, "failed");
    assert.equal(report.nodeStatuses.eng, "failed");
    assert.equal(captureCalls, 1, "运行前快照失败后不应再尝试 after 快照");
    assert.equal(h.factory.count("eng"), 0, "备份失败必须在 Agent 启动前中止");

    const failedEvent = report.events.find((event) => event.type === "node_failed" && event.nodeId === "eng");
    assert.ok(failedEvent, "必须发出 eng 的 node_failed 事件");
    assert.equal(failedEvent.data?.code, "snapshot_failed");
    const errorText = String(failedEvent.data?.error ?? "");
    assert.match(errorText, /运行前备份失败/);
    assert.match(errorText, /文件被占用/);
    assert.match(errorText, /edge-profile\/LOCK/, "错误文案必须带相对路径");
    assert.equal(
      report.events.some((event) => event.type === "node_failed" && event.data?.code === "executor_threw"),
      false,
      "快照失败不得被 guardedExecute 统一标成 executor_threw",
    );

    const classified = classifyRuntimeError(errorText, { nodeUid: "eng" });
    assert.equal(classified.code, "snapshot_failed");
    assert.match(classified.userMessage, /运行前备份失败/);
    assert.match(classified.userMessage, /edge-profile\/LOCK/);
  } finally {
    h.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 11. 编译计划辅助（rejectResetSubgraph 真实存在）
// ═══════════════════════════════════════════════════════════

test("编译计划：三跳 reject 的 rejectResetSubgraph 与运行重置一致", () => {
  const h = makeHarness();
  try {
    const graph = topology(
      "reset-plan",
      [
        prefabNode("src", "builtin:source-task"),
        prefabNode("T", "builtin:engineer"),
        prefabNode("B", "builtin:engineer"),
        prefabNode("judge", "builtin:inspector"),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [
        edge("e1", "src", "T"),
        edge("e2", "T", "B"),
        edge("e3", "B", "judge"),
        edge("e4", "judge", "snk"),
        edge("r", "judge", "T", "reject"),
      ],
    );
    const plan: ExecutionPlanV2 = compileGraphV2(graph, h.prefabs);
    assert.deepEqual(plan.rejectResetSubgraph?.r, ["B"]);
  } finally {
    h.cleanup();
  }
});

test("G23：受管运行硬预算兜底——工具轨迹超限立即中止并标记 budget_exceeded", async () => {
  const h = makeHarness();
  try {
    const graph = topology("budget-guard", [prefabNode("w", "builtin:engineer")], []);
    h.factory.on("w", async (req) => {
      for (let i = 0; i < 3; i++) {
        // 一次工具调用有 running + ok 两条轨迹；预算兜底只能按完成态计数一次。
        for (const status of ["running", "ok"] as const) {
          req.hooks?.onToolTrace?.({
            traceId: `t${i}`,
            runId: "r",
            nodeUid: "w",
            entry: 1,
            toolName: "read",
            status,
            args: {},
            ...(status === "ok" ? { endedAt: 2, durationMs: 1 } : {}),
            startedAt: 1,
          });
        }
      }
      return req.signal?.aborted
        ? { content: "", error: "budget_exhausted: outside budget" }
        : { content: "should-not-complete" };
    });
    const runtime = h.makeRuntime(graph, { limits: { maxToolCalls: 2, wrapUpMs: 1_000 } });
    const report = await runtime.run(invocation(graph, { mode: "full" }));
    assert.equal(report.status, "failed");
    assert.equal(report.finalReason, "budget_exceeded");
    assert.equal(report.budgetExhausted?.reason, "tool_calls");
    assert.equal(report.budgetExhausted?.limit, 2);
    assert.ok(report.budgetExhausted?.used >= 3);
    assert.ok(h.events.some((event) => event.type === "budget_exhausted"), "预算事件必须进入运行时间线");
  } finally {
    h.cleanup();
  }
});

test("G23：受管 run 命中缓存也必须为新 runId 落一条归档（否则对账误判 blocked）", async () => {
  const h = makeHarness();
  try {
    const graph = topology("managed-cache", [prefabNode("w", "builtin:engineer")], []);
    let executed = 0;
    h.factory.on("w", async () => {
      executed++;
      return { content: "cached-evidence" };
    });
    const target = { mode: "run_to_node" as const, nodeUid: "w" };
    const first = await h.makeRuntime(graph, { managedRun: true, runId: "run-first" })
      .run(invocation(graph, target));
    assert.equal(first.status, "completed");
    assert.equal(executed, 1);

    // 同图同输入第二次受管运行：命中缓存不重跑执行器，但必须写 run-second 的归档条目。
    const second = await h.makeRuntime(graph, { managedRun: true, runId: "run-second" })
      .run(invocation(graph, target));
    assert.equal(second.status, "completed");
    assert.equal(executed, 1, "缓存命中不得再次执行节点");
    assert.ok(second.events.some((event) => event.type === "node_cache_hit"));

    const entries = h.archive.listEntries(graph.id, "main", "w");
    assert.equal(entries.length, 2, "每个受管 runId 都必须有独立归档条目");
    assert.deepEqual(entries.map((entry) => entry.runId).sort(), ["run-first", "run-second"]);
    const reused = entries.find((entry) => entry.runId === "run-second")!;
    assert.equal(reused.status, "completed");
    assert.equal(reused.output.content, "cached-evidence");
    assert.equal(reused.cost?.estimatedUsd, 0, "缓存复用不得重复计费");
  } finally {
    h.cleanup();
  }
});

test("rework 槽位失效后 run_to_node 不得复用被拒产物", async () => {
  const h = makeHarness();
  try {
    const graph = topology("rework-cache", [prefabNode("w", "builtin:engineer")], []);
    let round = 0;
    h.factory.on("w", async () => {
      round += 1;
      return { content: round === 1 ? "被拒文本（1422B）" : "重做产物" };
    });
    const target = { mode: "run_to_node" as const, nodeUid: "w" };

    const first = await h.makeRuntime(graph, { managedRun: true, runId: "run-rejected" })
      .run(invocation(graph, target));
    assert.equal(first.status, "completed");
    assert.equal(round, 1);
    assert.equal(h.archive.getEntry(graph.id, "main", "w", 1)!.output.content, "被拒文本（1422B）");

    // 返工：撤回 latestEntry，被拒产物不得再作为缓存命中。
    const invalidated = await h.archive.invalidateSlot(graph.id, "main", "w", { reason: "rework：产物被拒" });
    assert.equal(invalidated.invalidatedEntry, 1);

    const second = await h.makeRuntime(graph, { managedRun: true, runId: "run-retry" })
      .run(invocation(graph, target));
    assert.equal(second.status, "completed");
    assert.equal(round, 2, "返工后必须重新执行节点");
    assert.equal(h.factory.count("w"), 2);
    assert.ok(!second.events.some((event) => event.type === "node_cache_hit"),
      "返工后不得命中旧产物缓存");
    const entries = h.archive.listEntries(graph.id, "main", "w");
    const retried = entries.find((entry) => entry.runId === "run-retry")!;
    assert.equal(retried.output.content, "重做产物");
  } finally {
    h.cleanup();
  }
});


test("临时调参的成果可交给下游，默认配置运行不可直接命中临时缓存", async () => {
  const h = makeHarness();
  try {
    const graph = topology("temporary-input", [prefabNode("w","builtin:engineer"),
      prefabNode("review","builtin:engineer")], [edge("in","w","review")]);
    const temporaryBase = { uid: "w", configHash: compileGraphV2(graph, h.prefabs).nodes.w!.configHash };
    const tuned = structuredClone(graph);
    tuned.nodes.w!.overrides.persona = "specialist";
    let count = 0;
    h.factory.on("w", () => ({ content: "output-" + ++count }));
    h.factory.on("review", () => ({ content: "ok" }));
    const goal = { text: "task", source: "user_supplied" as const };
    const target = { mode:"run_to_node" as const, nodeUid:"w" };
    await h.makeRuntime(tuned, {managedRun:true, temporaryBase, runId:"tuned"}).run({...invocation(tuned,target),goal});
    const result = await h.makeRuntime(graph, {managedRun:true,runId:"review"}).run({
      ...invocation(graph, { mode:"run_single_node", nodeUid:"review" }),goal,
    });
    assert.equal(result.status, "completed");
    assert.match(h.factory.requestsOf("review")[0]!.input, /output-1/);
    assert.equal(count, 1);
    await h.makeRuntime(graph, {managedRun:true,runId:"default"}).run({...invocation(graph,target),goal});
    assert.equal(count, 2);
  } finally { h.cleanup(); }
});

test("指挥官按需点名，留档仅作输入，普通工作流仍自动扇出", async () => {
  const h = makeHarness();
  try {
    const ids = ["author", "review", "design", "publish", "extra"];
    const graph = topology("pick-members", ids.map(id => prefabNode(id, "builtin:engineer")), [
      edge("ar", "author", "review"), edge("ad", "author", "design"),
      edge("rp", "review", "publish"), edge("er", "extra", "review", "optional"),
    ]);
    const calls: string[] = [];
    for (const id of ids) h.factory.on(id, () => {
      calls.push(id);
      return { content: `result-${id}` };
    });
    const pick = (nodeUid: string, mode: "run_single_node" | "run_to_node" = "run_single_node") =>
      h.makeRuntime(graph, { managedRun: true, runId: "pick-" + nodeUid }).run({
        ...invocation(graph, { mode, nodeUid }), goal: { text: "task-" + nodeUid, source: "user_supplied" },
      });
    await assert.rejects(pick("review"), /missing_upstream_slot/);
    assert.deepEqual(calls, []);
    assert.equal((await pick("author")).status, "completed");
    assert.deepEqual(calls, ["author"]);
    assert.equal((await pick("review")).status, "completed");
    assert.deepEqual(calls, ["author", "review"]);
    assert.match(h.factory.requestsOf("review")[0]!.input, /result-author/);
    assert.equal(h.archive.listEntries(graph.id, "main", "author").length, 1);
    calls.length = 0;
    assert.equal((await pick("design", "run_to_node")).status, "completed");
    assert.deepEqual(calls, ["author", "design"]);
    calls.length = 0;
    assert.equal((await h.makeRuntime(graph).run(invocation(graph, { mode: "full" }))).status, "completed");
    assert.deepEqual(calls.sort(), ids.sort());
  } finally {
    h.cleanup();
  }
});

test("A15：同节点不同 expected 不命中缓存，同 expected 才命中", async () => {
  const h = makeHarness();
  try {
    const graph = topology("managed-task-key", [prefabNode("w", "builtin:engineer")], []);
    let executed = 0;
    h.factory.on("w", async () => {
      executed++;
      return { content: `产物-${executed}` };
    });
    const target = { mode: "run_to_node" as const, nodeUid: "w" };
    const runWith = (goal: string, runId: string) =>
      h.makeRuntime(graph, { managedRun: true, runId }).run({
        ...invocation(graph, target),
        goal: { text: goal, source: "user_supplied" },
      });

    const first = await runWith("步骤 S1：检查前端源码，产出前端质量报告", "run-s1");
    assert.equal(first.status, "completed");
    assert.equal(executed, 1);

    // 同一节点、不同步骤 expected：绝不能复用 S1 的产物。
    const second = await runWith("步骤 S3：交叉复核 RPC 契约，产出交叉核验报告", "run-s3");
    assert.equal(second.status, "completed");
    assert.equal(executed, 2, "不同 expected 不得命中上一步缓存");
    assert.ok(!second.events.some((event) => event.type === "node_cache_hit"));
    assert.ok(second.events.some((event) => event.type === "node_cache_miss"),
      "任务键不一致必须显式记录 cache miss");

    // 与上一轮完全相同的 expected：允许复用，且复用条目零成本。
    const third = await runWith("步骤 S3：交叉复核 RPC 契约，产出交叉核验报告", "run-s3-again");
    assert.equal(third.status, "completed");
    assert.equal(executed, 2, "相同 expected 可命中缓存");
    assert.ok(third.events.some((event) => event.type === "node_cache_hit"));
    const entries = h.archive.listEntries(graph.id, "main", "w");
    assert.equal(entries.length, 3, "每次受管运行都必须有独立归档条目");
    assert.equal(entries.find((entry) => entry.runId === "run-s3-again")!.cost?.estimatedUsd, 0);
  } finally {
    h.cleanup();
  }
});
