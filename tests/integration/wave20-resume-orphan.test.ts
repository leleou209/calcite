/**
 * Wave 20 · W20-3：孤儿 run 自愈 + 重启后续跑回归。
 *
 * 覆盖：
 * - 启动时孤立 running / 无闸门 waiting → interrupted + endedAt + finalReason=daemon_restart；
 * - 进程重启后 run.resume 走磁盘检查点重建，完成后落 completed / endedAt；
 * - 未知 run 仍 404（不静默）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutorFactoryV2 } from "@calcite/contract";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";

const TOKEN = "wave20-resume";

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

function mockFactory(): ExecutorFactoryV2 {
  return {
    async create(node) {
      return {
        nodeUid: node.uid,
        async execute(req) {
          return { content: `resumed:${req.input}` };
        },
        async reset() {},
        refresh() {},
        dispose() {},
      };
    },
  };
}

async function startDaemon(ws: string, agentDir: string): Promise<CalciteDaemon> {
  return createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    executorFactory: mockFactory(),
    version: "wave20",
  });
}

function writeRunJson(ws: string, graphId: string, runId: string, data: unknown): void {
  const dir = join(ws, ".calcite", "graphs", graphId, "runs", runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.json"), JSON.stringify(data, null, 2), "utf8");
}

async function waitStatus(base: string, runId: string, accepted: string[], timeoutMs = 15000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await rpc(base, "run.view", { runId });
    const status = body.result?.status;
    if (status !== undefined && accepted.includes(status)) return body.result;
    if (Date.now() > deadline) throw new Error(`run 超时：${JSON.stringify(body).slice(0, 240)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("W20-3：孤立 running / 无闸门 waiting 在启动时收敛为 interrupted + endedAt", async () => {
  const ws = tmp("calcite-w20-orphan-ws-");
  const agentDir = tmp("calcite-w20-orphan-agent-");
  writeRunJson(ws, "g1", "r1", {
    schemaVersion: 2,
    runId: "r1",
    graphId: "g1",
    graphVersion: 1,
    branchId: "main",
    goal: { text: "orphan", source: "user_supplied" },
    status: "running",
    createdAt: 1,
  });
  writeRunJson(ws, "g1", "r2", {
    schemaVersion: 2,
    runId: "r2",
    graphId: "g1",
    graphVersion: 1,
    branchId: "main",
    goal: { text: "waiting", source: "user_supplied" },
    status: "waiting",
    createdAt: 1,
  });
  const daemon = await startDaemon(ws, agentDir);
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const list = await rpc(base, "run.list", {});
    for (const runId of ["r1", "r2"]) {
      const item = list.body.result.find((r: any) => r.runId === runId);
      assert.equal(item.status, "interrupted", `${runId} 应收敛为 interrupted`);
      assert.equal(typeof item.endedAt, "number", `${runId} 必须补 endedAt`);
      const meta = JSON.parse(
        readFileSync(join(ws, ".calcite", "graphs", "g1", "runs", runId, "run.json"), "utf8"),
      );
      assert.equal(meta.status, "interrupted");
      assert.equal(meta.finalReason, "daemon_restart");
      assert.equal(typeof meta.endedAt, "number");
    }
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W20-3：重启后 run.resume 走磁盘检查点重建并落 completed", async () => {
  const ws = tmp("calcite-w20-resume-ws-");
  const agentDir = tmp("calcite-w20-resume-agent-");
  const graphId = "g-resume";

  // 1) 先用一次 daemon 创建真实 graph.json（避免手写节点配置）。
  const first = await startDaemon(ws, agentDir);
  const firstBase = `http://127.0.0.1:${first.address.port}`;
  try {
    await rpc(firstBase, "workspace.create_graph", { graphId, name: graphId });
    const applied = await rpc(firstBase, "graph.apply", {
      graphId,
      baseVersion: 1,
      idempotencyKey: "init-resume",
      ops: [
        { op: "instantiate_prefab", uid: "s", prefabId: "builtin:source-task" },
        { op: "instantiate_prefab", uid: "w", prefabId: "builtin:engineer" },
        { op: "instantiate_prefab", uid: "k", prefabId: "builtin:sink-artifact" },
        { op: "add_edge", edge: { id: "e1", from: "s", to: "w", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e2", from: "w", to: "k", kind: "required", enabled: true } },
      ],
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
  } finally {
    await first.close("test");
  }

  // 2) 模拟崩溃现场：run.json interrupted + graph.snap + state checkpoint。
  const runId = "r-resume";
  const runDir = join(ws, ".calcite", "graphs", graphId, "runs", runId);
  mkdirSync(runDir, { recursive: true });
  const topology = readFileSync(join(ws, ".calcite", "graphs", graphId, "graph.json"), "utf8");
  writeFileSync(join(runDir, "graph.snap.json"), topology, "utf8");
  const oldEndedAt = Date.now() - 5_000;
  writeFileSync(
    join(runDir, "run.json"),
    JSON.stringify(
      {
        schemaVersion: 2,
        runId,
        graphId,
        graphVersion: 1,
        branchId: "main",
        goal: { text: "resume me", source: "user_supplied" },
        status: "interrupted",
        createdAt: oldEndedAt - 10_000,
        endedAt: oldEndedAt,
        finalReason: "daemon_restart",
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    join(runDir, "state.json"),
    JSON.stringify(
      {
        seq: 2,
        timestamp: 1,
        state: {
          status: "running",
          nodeState: {
            s: { state: "complete", entry: 1, rejectCount: 0, pending: {}, forceReady: false },
          },
          loops: {},
          outputs: { s: "task-from-checkpoint" },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  // 3) 新 daemon（无 ActiveRun）→ run.resume 必须走磁盘重建。
  const daemon = await startDaemon(ws, agentDir);
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const resume = await rpc(base, "run.resume", { runId });
    assert.equal(resume.status, 200, JSON.stringify(resume.body));
    const final = await waitStatus(base, runId, ["completed", "failed", "blocked"]);
    assert.equal(final.status, "completed");

    const meta = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    assert.equal(meta.status, "completed");
    assert.equal(meta.finalReason, "ok");
    assert.equal(typeof meta.endedAt, "number");
    assert.ok(meta.endedAt > oldEndedAt, "resume 后 endedAt 必须刷新为本次终态时间");
    const cp = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8"));
    assert.equal(cp.state.status, "completed", "重建完成后检查点必须落 completed");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W20-3：未知 run 的 resume 仍返回 404（不静默）", async () => {
  const ws = tmp("calcite-w20-resume404-ws-");
  const agentDir = tmp("calcite-w20-resume404-agent-");
  const daemon = await startDaemon(ws, agentDir);
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const missing = await rpc(base, "run.resume", { runId: "run-ghost" });
    assert.equal(missing.status, 404, JSON.stringify(missing.body));
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
