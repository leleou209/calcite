/**
 * Wave 20 · W20-5：goal 推导（UI → daemon → 规划上下文）回归。
 *
 * 覆盖四优先级：显式入参（字符串/对象）→ 主 source 节点 defaultContent →
 * graph context/goal.md → unknown；并把目标注入 planner 的输入前缀。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutorFactoryV2, NodeRequestV2 } from "@calcite/contract";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";

const TOKEN = "wave20-goal";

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

function recordingFactory(requests: Array<{ uid: string; input: string }>): ExecutorFactoryV2 {
  return {
    async create(node) {
      return {
        nodeUid: node.uid,
        async execute(req: NodeRequestV2) {
          requests.push({ uid: node.uid, input: req.input });
          if (node.uid === "planner") return { content: "计划", plan: ["步骤一"] };
          return { content: req.input };
        },
        async reset() {},
        refresh() {},
        dispose() {},
      };
    },
  };
}

async function makeGraph(base: string, graphId: string, sourceContent: string): Promise<void> {
  const created = await rpc(base, "workspace.create_graph", { graphId, name: graphId });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const applied = await rpc(base, "graph.apply", {
    graphId,
    baseVersion: 1,
    idempotencyKey: `init-${graphId}`,
    ops: [
      {
        op: "instantiate_prefab",
        uid: "s",
        prefabId: "builtin:source-task",
        overrides: { source: { defaultContent: sourceContent } },
      },
      { op: "instantiate_prefab", uid: "planner", prefabId: "builtin:planner" },
      { op: "instantiate_prefab", uid: "k", prefabId: "builtin:sink-artifact" },
      { op: "add_edge", edge: { id: "e1", from: "s", to: "planner", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e2", from: "planner", to: "k", kind: "required", enabled: true } },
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

async function readRunGoal(ws: string, graphId: string, runId: string): Promise<any> {
  return JSON.parse(
    readFileSync(join(ws, ".calcite", "graphs", graphId, "runs", runId, "run.json"), "utf8"),
  ).goal;
}

async function withDaemon(
  fn: (ctx: { ws: string; base: string; requests: Array<{ uid: string; input: string }> }) => Promise<void>,
): Promise<void> {
  const ws = tmp("calcite-w20-goal-ws-");
  const agentDir = tmp("calcite-w20-goal-agent-");
  const requests: Array<{ uid: string; input: string }> = [];
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    executorFactory: recordingFactory(requests),
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await fn({ ws, base, requests });
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
}

test("W20-5：无 goal 入参 → graph_source（首个 source.defaultContent）", async () => {
  await withDaemon(async ({ ws, base, requests }) => {
    await makeGraph(base, "gg", "graph goal text");
    const started = await rpc(base, "run.start", { graphId: "gg", branchId: "main" });
    const runId = started.body.result.runId;
    const final = await waitRun(base, runId);
    assert.equal(final.status, "completed");
    const goal = await readRunGoal(ws, "gg", runId);
    assert.equal(goal.text, "graph goal text");
    assert.equal(goal.source, "graph_source");
    assert.equal(goal.derivedFrom, "s");
    const planner = requests.find((r) => r.uid === "planner");
    assert.ok(planner?.input.includes("graph goal text"), "planner 必须拿到目标内容");
  });
});

test("W20-5：字符串 goal → user_supplied，并注入 planner 目标前缀", async () => {
  await withDaemon(async ({ ws, base, requests }) => {
    await makeGraph(base, "gu", "payload text");
    const started = await rpc(base, "run.start", {
      graphId: "gu",
      branchId: "main",
      goal: "explicit user goal",
    });
    const runId = started.body.result.runId;
    const final = await waitRun(base, runId);
    assert.equal(final.status, "completed");
    const goal = await readRunGoal(ws, "gu", runId);
    assert.equal(goal.text, "explicit user goal");
    assert.equal(goal.source, "user_supplied");
    const planner = requests.find((r) => r.uid === "planner");
    assert.ok(planner?.input.includes("[本轮目标 · user_supplied]"), "planner 输入缺少目标前缀");
    assert.ok(planner?.input.includes("explicit user goal"));
  });
});

test("W20-5：source 为空时回落 context/goal.md → context_file", async () => {
  await withDaemon(async ({ ws, base, requests }) => {
    await makeGraph(base, "gc", "");
    mkdirSync(join(ws, ".calcite", "graphs", "gc", "context"), { recursive: true });
    writeFileSync(join(ws, ".calcite", "graphs", "gc", "context", "goal.md"), "context goal text\n", "utf8");
    const started = await rpc(base, "run.start", { graphId: "gc", branchId: "main" });
    const runId = started.body.result.runId;
    const final = await waitRun(base, runId);
    assert.equal(final.status, "completed");
    const goal = await readRunGoal(ws, "gc", runId);
    assert.equal(goal.text, "context goal text");
    assert.equal(goal.source, "context_file");
    const planner = requests.find((r) => r.uid === "planner");
    assert.ok(planner?.input.includes("[本轮目标 · context_file]"));
    assert.ok(planner?.input.includes("context goal text"));
  });
});

test("W20-5：source/context 全空 → unknown，且不伪造目标", async () => {
  await withDaemon(async ({ ws, base }) => {
    await makeGraph(base, "gn", "");
    const started = await rpc(base, "run.start", { graphId: "gn", branchId: "main" });
    const runId = started.body.result.runId;
    const final = await waitRun(base, runId);
    assert.equal(final.status, "completed");
    const goal = await readRunGoal(ws, "gn", runId);
    assert.equal(goal.text, "");
    assert.equal(goal.source, "unknown");
  });
});

test("W20-5：非法 goal 类型 → 422，不创建 run", async () => {
  await withDaemon(async ({ base }) => {
    await makeGraph(base, "gi", "payload");
    const bad = await rpc(base, "run.start", { graphId: "gi", branchId: "main", goal: 123 });
    assert.equal(bad.status, 422, JSON.stringify(bad.body));
    const list = await rpc(base, "run.list", {});
    assert.ok((list.body.result ?? []).filter((r: any) => r.graphId === "gi").length === 0);
  });
});
