/**
 * Wave 20 · W20-2：运行终态一致性回归。
 *
 * 覆盖：
 * - cancel 后 run.json / state.json / run.view / run.list 均为 cancelled，不被 report 覆盖为 blocked；
 * - failed 终态写入 state.json，并留下 node_failed + run_ended(finalReason) 事件；
 * - pause 写 paused，resume 回 running 并最终 completed，endedAt 只写一次。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutorFactoryV2, NodeResultV2 } from "@calcite/contract";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";

const TOKEN = "wave20-terminal";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function rpc(base: string, method: string, params?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { Connection: "close", "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

async function makeGraph(base: string, graphId: string): Promise<void> {
  const created = await rpc(base, "workspace.create_graph", { graphId, name: graphId });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const applied = await rpc(base, "graph.apply", {
    graphId,
    baseVersion: 1,
    idempotencyKey: `init-${graphId}`,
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
}

async function waitRun(base: string, runId: string, accepted: string[], timeoutMs = 15000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await rpc(base, "run.view", { runId });
    const status = body.result?.status;
    if (status !== undefined && accepted.includes(status)) return body.result;
    if (Date.now() > deadline) throw new Error(`run 超时：${JSON.stringify(body).slice(0, 240)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

function readRunJson(ws: string, graphId: string, runId: string, file: string): any {
  return JSON.parse(readFileSync(join(ws, ".calcite", "graphs", graphId, "runs", runId, file), "utf8"));
}

function blockingFactory(state: { release?: () => void }): ExecutorFactoryV2 {
  return {
    async create(node) {
      return {
        nodeUid: node.uid,
        async execute(req): Promise<NodeResultV2> {
          if (node.uid === "w") {
            return new Promise<NodeResultV2>((resolve) => {
              state.release = () => resolve({ content: "done" });
              req.signal?.addEventListener(
                "abort",
                () => resolve({ content: "", error: "aborted" }),
                { once: true },
              );
            });
          }
          return { content: req.input };
        },
        async reset() {},
        refresh() {},
        dispose() {},
      };
    },
  };
}

async function waitNodeRunning(base: string, runId: string, nodeUid: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { body } = await rpc(base, "run.events", { runId });
    const events = (body.result ?? []) as any[];
    if (events.some((e) => e.type === "node_started" && e.nodeId === nodeUid)) return;
    if (Date.now() > deadline) {
      throw new Error(`节点 ${nodeUid} 未进入 running：events=${JSON.stringify(events).slice(0, 800)}`);
    }
    await new Promise((r) => setTimeout(r, 30));
  }
}

test("W20-2：cancel 终态不被 report 覆盖为 blocked（run.json/state/view/list 四源一致）", async () => {
  const ws = tmp("calcite-w20-cancel-ws-");
  const agentDir = tmp("calcite-w20-cancel-agent-");
  const state: { release?: () => void } = {};
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    executorFactory: blockingFactory(state),
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await makeGraph(base, "gc");
    const started = await rpc(base, "run.start", {
      graphId: "gc",
      branchId: "main",
      goal: { text: "cancel", source: "user_supplied" },
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.result.runId;
    await waitNodeRunning(base, runId, "w");

    const cancel = await rpc(base, "run.cancel", { runId });
    assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
    const final = await waitRun(base, runId, ["cancelled"]);
    assert.equal(final.status, "cancelled");

    const meta = readRunJson(ws, "gc", runId, "run.json");
    assert.equal(meta.status, "cancelled");
    assert.equal(meta.finalReason, "cancelled");
    assert.equal(typeof meta.endedAt, "number");
    const stateFile = readRunJson(ws, "gc", runId, "state.json");
    assert.equal(stateFile.state.status, "cancelled", "终态检查点必须是 cancelled");

    const list = await rpc(base, "run.list", {});
    const item = list.body.result.find((r: any) => r.runId === runId);
    assert.equal(item.status, "cancelled");
    assert.equal(typeof item.endedAt, "number");

    // 给 .then/.finally 一点时间，确认不会被 report 的三元映射改回 blocked。
    await new Promise((r) => setTimeout(r, 250));
    const after = await rpc(base, "run.view", { runId });
    assert.equal(after.body.result.status, "cancelled");
    assert.equal(readRunJson(ws, "gc", runId, "run.json").status, "cancelled");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W20-2：failed 终态写 state.json，并留下 node_failed + run_ended(finalReason)", async () => {
  const ws = tmp("calcite-w20-failed-ws-");
  const agentDir = tmp("calcite-w20-failed-agent-");
  const factory: ExecutorFactoryV2 = {
    async create(node) {
      return {
        nodeUid: node.uid,
        async execute(req): Promise<NodeResultV2> {
          if (node.uid === "w") return { content: "", error: "boom" };
          return { content: req.input };
        },
        async reset() {},
        refresh() {},
        dispose() {},
      };
    },
  };
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    executorFactory: factory,
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await makeGraph(base, "gf");
    const started = await rpc(base, "run.start", {
      graphId: "gf",
      branchId: "main",
      goal: { text: "fail", source: "user_supplied" },
    });
    const runId = started.body.result.runId;
    const final = await waitRun(base, runId, ["failed"]);
    assert.equal(final.status, "failed");

    const meta = readRunJson(ws, "gf", runId, "run.json");
    assert.equal(meta.status, "failed");
    assert.equal(meta.finalReason, "node_failed");
    assert.equal(typeof meta.endedAt, "number");
    const stateFile = readRunJson(ws, "gf", runId, "state.json");
    assert.equal(stateFile.state.status, "failed", "failed 终态检查点不能停在 running");

    const events = await rpc(base, "run.events", { runId });
    const list = events.body.result as any[];
    assert.ok(list.some((e) => e.type === "node_failed" && e.nodeId === "w"), "缺少 node_failed 事件");
    const ended = list.find((e) => e.type === "run_ended");
    assert.ok(ended, "缺少 run_ended 事件");
    assert.equal(ended.data?.status, "failed");
    assert.equal(ended.data?.finalReason, "node_failed");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W20-2：pause 写 paused，resume 回 running 并最终 completed", async () => {
  const ws = tmp("calcite-w20-pause-ws-");
  const agentDir = tmp("calcite-w20-pause-agent-");
  const state: { release?: () => void } = {};
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    executorFactory: blockingFactory(state),
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await makeGraph(base, "gp");
    const started = await rpc(base, "run.start", {
      graphId: "gp",
      branchId: "main",
      goal: { text: "pause", source: "user_supplied" },
    });
    const runId = started.body.result.runId;
    await waitNodeRunning(base, runId, "w");

    const pause = await rpc(base, "run.pause", { runId });
    assert.equal(pause.status, 200, JSON.stringify(pause.body));
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(readRunJson(ws, "gp", runId, "run.json").status, "paused");
    // W20-2（B 回审 #1）：state.json 也必须 paused，waiting 只留给 Gate/预算。
    assert.equal(readRunJson(ws, "gp", runId, "state.json").state.status, "paused");

    const resume = await rpc(base, "run.resume", { runId });
    assert.equal(resume.status, 200, JSON.stringify(resume.body));
    assert.equal(readRunJson(ws, "gp", runId, "run.json").status, "running");
    state.release?.();

    const final = await waitRun(base, runId, ["completed", "failed", "cancelled"]);
    assert.equal(final.status, "completed");
    const meta = readRunJson(ws, "gp", runId, "run.json");
    assert.equal(meta.status, "completed");
    assert.equal(meta.finalReason, "ok");
    assert.equal(typeof meta.endedAt, "number");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
