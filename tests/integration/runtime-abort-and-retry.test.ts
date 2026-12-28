/**
 * MessageFlowRuntimeV2 重试退避 / 错误类型选择性 / 中途取消（含退避休眠中断与执行中 Abort）
 * 以及 DaemonRunController `run.cancel` 端到端清理集成测试。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SlotArchiveStore } from "@calcite/archive";
import type {
  ExecutorFactoryV2,
  GraphTopologyDef,
  NodeExecutorV2,
  NodeResultV2,
  RetryErrorKind,
  RuntimeEvent,
} from "@calcite/contract";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeSimpleTopology(retry: {
  maxAttempts: number;
  backoffMs: number;
  retryOn: RetryErrorKind[];
}): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: "retry-abort-graph",
    name: "Retry Abort Graph",
    version: 1,
    profileTags: [],
    maxLoopCount: 2,
    blackboard: {},
    nodes: {
      src: {
        uid: "src",
        prefabId: "builtin:source-task",
        primitive: "source",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "Source", source: { active: true, defaultContent: "seed" } },
      },
      worker: {
        uid: "worker",
        prefabId: "builtin:engineer",
        primitive: "worker",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "Worker",
          toolMode: "none",
          snapshotBeforeRun: false,
          outputContract: { mode: "text" },
          retry,
        },
      },
      out: {
        uid: "out",
        prefabId: "builtin:sink-artifact",
        primitive: "sink",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "Out" },
      },
    },
    edges: {
      e1: { id: "e1", from: "src", to: "worker", kind: "required", enabled: true },
      e2: { id: "e2", from: "worker", to: "out", kind: "required", enabled: true },
    },
  };
}

function createRuntimeFixtures(ws: string): { prefabs: PrefabRegistry; archive: SlotArchiveStore } {
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const archive = new SlotArchiveStore({ workspaceDir: ws });
  return { prefabs, archive };
}

test("MessageFlowRuntimeV2: 匹配 retryOn 的错误按指数退避重试直至成功", async () => {
  const ws = makeTempDir("calcite-rt-retry-ok-");
  try {
    const { prefabs, archive } = createRuntimeFixtures(ws);
    const topology = makeSimpleTopology({
      maxAttempts: 3,
      backoffMs: 25,
      retryOn: ["rate_limit"],
    });

    let attempts = 0;
    const events: RuntimeEvent[] = [];
    const executors: ExecutorFactoryV2 = {
      async create(node): Promise<NodeExecutorV2> {
        return {
          nodeUid: node.uid,
          async execute(): Promise<NodeResultV2> {
            attempts++;
            if (attempts < 3) {
              return { content: "", error: `HTTP 429 rate limit exceeded (attempt ${attempts})` };
            }
            return { content: "recovered-on-attempt-3" };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };

    const runtime = new MessageFlowRuntimeV2({
      topology,
      prefabs,
      archive,
      executors,
      onEvent: (ev) => events.push(ev),
    });

    const report = await runtime.run({
      graphId: topology.id,
      branchId: "main",
      target: { mode: "full" },
      goal: { text: "retry me", source: "user_supplied" },
    });

    assert.equal(report.status, "completed");
    assert.equal(attempts, 3);
    assert.equal(report.outputs.out, "recovered-on-attempt-3");

    const retryEvents = events.filter((e) => e.type === "node_retry_scheduled" && e.nodeId === "worker");
    assert.equal(retryEvents.length, 2);
    assert.equal(retryEvents[0]!.data?.errKind, "rate_limit");
    assert.equal(retryEvents[0]!.data?.delayMs, 25);
    assert.equal(retryEvents[1]!.data?.errKind, "rate_limit");
    assert.equal(retryEvents[1]!.data?.delayMs, 50);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("MessageFlowRuntimeV2: 不匹配 retryOn 的错误类型立即失败不重试", async () => {
  const ws = makeTempDir("calcite-rt-retry-selective-");
  try {
    const { prefabs, archive } = createRuntimeFixtures(ws);
    const topology = makeSimpleTopology({
      maxAttempts: 3,
      backoffMs: 20,
      retryOn: ["rate_limit"],
    });

    let attempts = 0;
    const events: RuntimeEvent[] = [];
    const executors: ExecutorFactoryV2 = {
      async create(node): Promise<NodeExecutorV2> {
        return {
          nodeUid: node.uid,
          async execute(): Promise<NodeResultV2> {
            attempts++;
            return { content: "", error: "ENOENT: file permission error" };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };

    const runtime = new MessageFlowRuntimeV2({
      topology,
      prefabs,
      archive,
      executors,
      onEvent: (ev) => events.push(ev),
    });

    const report = await runtime.run({
      graphId: topology.id,
      branchId: "main",
      target: { mode: "full" },
      goal: { text: "no retry", source: "user_supplied" },
    });

    assert.equal(report.status, "failed");
    assert.equal(attempts, 1, "tool_error 不在 retryOn=['rate_limit'] 内，绝不应重试");
    assert.equal(events.filter((e) => e.type === "node_retry_scheduled").length, 0);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("MessageFlowRuntimeV2: 重试退避休眠期间 cancel 立即唤醒中止，不空等退避时长", async () => {
  const ws = makeTempDir("calcite-rt-abort-backoff-");
  try {
    const { prefabs, archive } = createRuntimeFixtures(ws);
    const topology = makeSimpleTopology({
      maxAttempts: 3,
      backoffMs: 10_000,
      retryOn: ["timeout"],
    });

    let attempts = 0;
    let runtimeRef!: MessageFlowRuntimeV2;
    const executors: ExecutorFactoryV2 = {
      async create(node): Promise<NodeExecutorV2> {
        return {
          nodeUid: node.uid,
          async execute(): Promise<NodeResultV2> {
            attempts++;
            return { content: "", error: "ETIMEDOUT upstream timed out" };
          },
          async reset() {},
          refresh() {},
          dispose() {},
        };
      },
    };

    runtimeRef = new MessageFlowRuntimeV2({
      topology,
      prefabs,
      archive,
      executors,
      onEvent: (ev) => {
        if (ev.type === "node_retry_scheduled" && ev.nodeId === "worker") {
          setTimeout(() => {
            void runtimeRef.cancel("abort-during-backoff");
          }, 20);
        }
      },
    });

    const startedAt = Date.now();
    const report = await runtimeRef.run({
      graphId: topology.id,
      branchId: "main",
      target: { mode: "full" },
      goal: { text: "abort backoff", source: "user_supplied" },
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(report.status, "cancelled");
    assert.equal(attempts, 1, "退避期间取消后绝不再发起第 2 次尝试");
    assert.ok(elapsedMs < 2000, `cancel 应立即中断 10s 退避休眠，实际耗时 ${elapsedMs}ms`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("MessageFlowRuntimeV2: 节点执行中 cancel 触发 req.signal.aborted 并调用 executor.dispose()", async () => {
  const ws = makeTempDir("calcite-rt-abort-inflight-");
  try {
    const { prefabs, archive } = createRuntimeFixtures(ws);
    const topology = makeSimpleTopology({
      maxAttempts: 2,
      backoffMs: 10,
      retryOn: ["timeout", "tool_error"],
    });

    let sawAbort = false;
    let disposed = false;
    let markExecuting!: () => void;
    const executingReady = new Promise<void>((r) => {
      markExecuting = r;
    });

    const executors: ExecutorFactoryV2 = {
      async create(node): Promise<NodeExecutorV2> {
        return {
          nodeUid: node.uid,
          async execute(req): Promise<NodeResultV2> {
            markExecuting();
            return new Promise<NodeResultV2>((resolve) => {
              const fallback = setTimeout(() => resolve({ content: "too-late" }), 5000);
              req.signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(fallback);
                  sawAbort = true;
                  resolve({ content: "", error: "aborted-by-signal" });
                },
                { once: true },
              );
            });
          },
          async reset() {},
          refresh() {},
          dispose() {
            disposed = true;
          },
        };
      },
    };

    const runtime = new MessageFlowRuntimeV2({
      topology,
      prefabs,
      archive,
      executors,
    });

    const runPromise = runtime.run({
      graphId: topology.id,
      branchId: "main",
      target: { mode: "full" },
      goal: { text: "abort in flight", source: "user_supplied" },
    });

    await executingReady;
    await runtime.cancel("abort-in-flight");
    const report = await runPromise;

    assert.equal(sawAbort, true, "cancel 必须触发节点请求的 AbortSignal");
    assert.equal(report.status, "cancelled");
    assert.equal(disposed, true, "运行取消结束后必须调用 executor.dispose() 释放资源");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("DaemonRunController run.cancel: 端到端取消清理活跃运行、释放门控并安全关闭 Daemon", async () => {
  const ws = makeTempDir("calcite-daemon-cancel-ws-");
  const agentDir = makeTempDir("calcite-daemon-cancel-agent-");
  const token = "cancel-test-token";

  let markStarted!: () => void;
  const workerStarted = new Promise<void>((r) => {
    markStarted = r;
  });
  let workerDisposed = false;

  const executors: ExecutorFactoryV2 = {
    async create(node): Promise<NodeExecutorV2> {
      return {
        nodeUid: node.uid,
        async execute(req): Promise<NodeResultV2> {
          if (node.uid === "w") {
            markStarted();
            return new Promise<NodeResultV2>((resolve) => {
              const t = setTimeout(() => resolve({ content: "timeout-fallback" }), 10_000);
              req.signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(t);
                  resolve({ content: "", error: "cancelled" });
                },
                { once: true },
              );
            });
          }
          return { content: req.input };
        },
        async reset() {},
        refresh() {},
        dispose() {
          if (node.uid === "w") workerDisposed = true;
        },
      };
    },
  };

  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token,
    executorFactory: executors,
    modelService: null,
    governancePump: false,
    triggerAutoStart: false,
    testIsolated: true,
  });

  const base = `http://127.0.0.1:${daemon.address.port}`;
  async function rpc(method: string, params: Record<string, unknown> = {}) {
    const res = await fetch(`${base}/rpc`, {
      method: "POST",
      headers: {
        Connection: "close",
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ id: 1, method, params }),
    });
    return { status: res.status, body: (await res.json()) as any };
  }

  try {
    const created = await rpc("workspace.create_graph", { graphId: "cancel-e2e", name: "Cancel E2E" });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const applied = await rpc("graph.apply", {
      graphId: "cancel-e2e",
      baseVersion: 1,
      idempotencyKey: "init-cancel-e2e",
      ops: [
        { op: "instantiate_prefab", uid: "s", prefabId: "builtin:source-task" },
        { op: "instantiate_prefab", uid: "w", prefabId: "builtin:engineer" },
        { op: "instantiate_prefab", uid: "k", prefabId: "builtin:sink-artifact" },
        { op: "add_edge", edge: { id: "e1", from: "s", to: "w", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e2", from: "w", to: "k", kind: "required", enabled: true } },
      ],
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.result.ok, true);

    const startRes = await rpc("run.start", {
      graphId: "cancel-e2e",
      branchId: "main",
      goal: { text: "cancel e2e run", source: "user_supplied" },
    });
    assert.equal(startRes.status, 200, JSON.stringify(startRes.body));
    const runId = startRes.body.result.runId as string;

    await workerStarted;
    assert.equal(daemon.controller.hasActiveRuns(), true, "运行进行中 hasActiveRuns 必须为 true");

    const cancelRes = await rpc("run.cancel", { runId });
    assert.equal(cancelRes.status, 200, JSON.stringify(cancelRes.body));

    // 等待 controller 清理 activeRuns
    const deadline = Date.now() + 5000;
    while (daemon.controller.hasActiveRuns() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(daemon.controller.hasActiveRuns(), false, "run.cancel 后 activeRuns 必须清理为空");
    assert.equal(daemon.controller.pendingGates().length, 0);
    assert.equal(workerDisposed, true, "节点执行器应在取消清理阶段被 dispose");

    const view = await rpc("run.view", { runId });
    assert.equal(view.body.result.status, "cancelled");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
