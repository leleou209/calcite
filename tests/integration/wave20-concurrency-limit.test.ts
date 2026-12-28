/**
 * Wave 20 · W20-7：`CALCITE_MAX_CONCURRENT` 接线集成断言。
 *
 * - 设为 1 → 同批 ready 的 w1/w2 串行；
 * - 未设置 → 0（不限）→ w1/w2 并发；
 * - 显式 env 只影响新建 runtime，不修改图。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutorFactoryV2 } from "@calcite/contract";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";

const TOKEN = "wave20-limits";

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
      { op: "instantiate_prefab", uid: "w1", prefabId: "builtin:engineer" },
      { op: "instantiate_prefab", uid: "w2", prefabId: "builtin:engineer" },
      { op: "instantiate_prefab", uid: "k", prefabId: "builtin:sink-artifact" },
      { op: "add_edge", edge: { id: "e1", from: "s", to: "w1", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e2", from: "s", to: "w2", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e3", from: "w1", to: "k", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e4", from: "w2", to: "k", kind: "required", enabled: true } },
    ],
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.result.ok, true);
}

async function waitRun(base: string, runId: string, timeoutMs = 15000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await rpc(base, "run.view", { runId });
    const status = body.result?.status;
    if (["completed", "failed", "blocked", "cancelled"].includes(status)) return body.result;
    if (Date.now() > deadline) throw new Error(`run 超时：${JSON.stringify(body).slice(0, 240)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

test("W20-7：CALCITE_MAX_CONCURRENT=1 串行，未设置时并发", async () => {
  const ws = tmp("calcite-w20-limits-ws-");
  const agentDir = tmp("calcite-w20-limits-agent-");
  const state = { active: 0, maxActive: 0 };
  const factory: ExecutorFactoryV2 = {
    async create(node) {
      return {
        nodeUid: node.uid,
        async execute(req) {
          if (node.uid === "w1" || node.uid === "w2") {
            state.active += 1;
            state.maxActive = Math.max(state.maxActive, state.active);
            await new Promise((r) => setTimeout(r, 120));
            state.active -= 1;
            return { content: `${node.uid}:${req.input}` };
          }
          return { content: req.input };
        },
        async reset() {},
        refresh() {},
        dispose() {},
      };
    },
  };
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    executorFactory: factory,
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  const previous = process.env.CALCITE_MAX_CONCURRENT;
  try {
    await makeGraph(base, "g1");
    process.env.CALCITE_MAX_CONCURRENT = "1";
    const first = await rpc(base, "run.start", {
      graphId: "g1",
      branchId: "main",
      goal: { text: "limit=1", source: "user_supplied" },
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const firstView = await waitRun(base, first.body.result.runId);
    assert.equal(firstView.status, "completed");
    assert.equal(state.maxActive, 1, "CALCITE_MAX_CONCURRENT=1 时 w1/w2 必须串行");

    state.maxActive = 0;
    state.active = 0;
    delete process.env.CALCITE_MAX_CONCURRENT;
    await makeGraph(base, "g2");
    const second = await rpc(base, "run.start", {
      graphId: "g2",
      branchId: "main",
      goal: { text: "unlimited", source: "user_supplied" },
    });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const secondView = await waitRun(base, second.body.result.runId);
    assert.equal(secondView.status, "completed");
    assert.equal(state.maxActive, 2, "未设置 CALCITE_MAX_CONCURRENT 时应并发（0=不限）");
  } finally {
    if (previous === undefined) delete process.env.CALCITE_MAX_CONCURRENT;
    else process.env.CALCITE_MAX_CONCURRENT = previous;
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
