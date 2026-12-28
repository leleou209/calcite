/** 单元测试：node.reset_session RPC 与 layout.json（collapsed / groups）原样持久化。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SlotArchiveStore } from "@calcite/archive";
import type { GraphLayoutDef } from "@calcite/contract";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";
import { resolveSlotSessionDir } from "@calcite/node-agent";
import { RPC_V2_METHODS } from "@calcite/rpc";

const TOKEN = "node-reset-session-test";

function tmp(prefix = "calcite-reset-sess-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function rpc(base: string, method: string, params?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { Connection: "close", "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

test("RPC_V2_METHODS 包含 node.reset_session 且总数为 241", () => {
  assert.equal(RPC_V2_METHODS.length, 253);
  assert.ok(RPC_V2_METHODS.includes("node.reset_session"));
  for (const method of [
    "governance.start", "governance.view", "governance.control", "governance.review",
    "governance.request", "governance.resolve", "governance.policy", "governance.action",
  ]) {
    assert.ok(RPC_V2_METHODS.includes(method), `缺少治理方法：${method}`);
  }
});

test("node.reset_session 仅清除目标节点持久化会话文件，保留 graph.json 节点与槽位归档，且第二次调用幂等", async () => {
  const ws = tmp();
  const agentDir = tmp("calcite-reset-agent-");
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    version: "test-reset-session",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const graphId = "g-reset";
    const created = await rpc(base, "workspace.create_graph", { graphId, name: "Reset Session Test" });
    assert.equal(created.status, 200, JSON.stringify(created.body));

    const applied = await rpc(base, "graph.apply", {
      graphId,
      baseVersion: 1,
      idempotencyKey: "add-two-nodes",
      ops: [
        {
          op: "add_custom_node",
          uid: "n1",
          primitive: "worker",
          config: { label: "Worker 1", persona: "p1", session: { persistent: true } },
        },
        {
          op: "add_custom_node",
          uid: "n2",
          primitive: "worker",
          config: { label: "Worker 2", persona: "p2", session: { persistent: true } },
        },
      ],
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));

    // 在 n1 和 n2 的槽位会话目录写入真实会话文件
    const n1SessionDir = resolveSlotSessionDir(ws, graphId, "main", "n1");
    const n2SessionDir = resolveSlotSessionDir(ws, graphId, "main", "n2");
    mkdirSync(join(n1SessionDir, "nested"), { recursive: true });
    writeFileSync(join(n1SessionDir, "session-001.jsonl"), '{"type":"session"}\n', "utf8");
    writeFileSync(join(n1SessionDir, "nested", "state.json"), '{"turn":2}\n', "utf8");
    mkdirSync(n2SessionDir, { recursive: true });
    writeFileSync(join(n2SessionDir, "session-001.jsonl"), '{"type":"session","node":"n2"}\n', "utf8");

    // 为 n1 写入一条槽位归档记录，确认重置会话绝不删除历史归档
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const entry = await archive.recordEntry(graphId, "main", {
      runId: "run-1",
      branchId: "main",
      nodeUid: "n1",
      timestamp: Date.now(),
      status: "completed",
      inputsByEdge: {},
      blackboardReadVersions: {},
      inputHash: "in-hash-1",
      configHash: "cfg-hash-1",
      output: { content: "archived-output-v1" },
      artifactRefs: [],
      toolTraceIds: [],
      assurance: "recorded",
    });
    assert.equal(entry.entry, 1);

    // 第一次调用 node.reset_session
    const reset1 = await rpc(base, "node.reset_session", { graphId, nodeUid: "n1" });
    assert.equal(reset1.status, 200, JSON.stringify(reset1.body));
    assert.deepEqual(reset1.body.result, {
      ok: true,
      nodeUid: "n1",
      branchId: "main",
      clearedFiles: 2,
    });

    // n1 会话目录已清空，n2 会话目录完好无损
    assert.equal(existsSync(n1SessionDir), false);
    assert.equal(existsSync(join(n2SessionDir, "session-001.jsonl")), true);

    // graph.json 中 n1 节点配置原样保留
    const loadedGraph = await rpc(base, "graph.load", { graphId });
    assert.equal(loadedGraph.status, 200);
    assert.equal(loadedGraph.body.result.nodes.n1?.overrides?.label, "Worker 1");

    // n1 槽位归档条目完全保留
    const entries = await rpc(base, "archive.list_entries", { graphId, nodeUid: "n1" });
    assert.equal(entries.status, 200, JSON.stringify(entries.body));
    assert.equal(entries.body.result.length, 1);
    assert.equal(entries.body.result[0].output.content, "archived-output-v1");

    // 第二次调用 node.reset_session 幂等返回 clearedFiles: 0
    const reset2 = await rpc(base, "node.reset_session", { graphId, nodeUid: "n1" });
    assert.equal(reset2.status, 200, JSON.stringify(reset2.body));
    assert.deepEqual(reset2.body.result, {
      ok: true,
      nodeUid: "n1",
      branchId: "main",
      clearedFiles: 0,
    });
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("node.reset_session 参数校验与资源不存在错误处理", async () => {
  const ws = tmp();
  const agentDir = tmp("calcite-reset-agent-");
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await rpc(base, "workspace.create_graph", { graphId: "g-valid", name: "Valid Graph" });

    // 空字符串 / 路径穿越 → 400 INVALID_PARAMS
    const emptyGraph = await rpc(base, "node.reset_session", { graphId: "", nodeUid: "n1" });
    assert.equal(emptyGraph.status, 400);
    assert.equal(emptyGraph.body.error.code, -32602);

    const traversalNode = await rpc(base, "node.reset_session", { graphId: "g-valid", nodeUid: "../evil" });
    assert.equal(traversalNode.status, 400);
    assert.equal(traversalNode.body.error.code, -32602);

    // 图不存在 → 404 RESOURCE_NOT_FOUND
    const missingGraph = await rpc(base, "node.reset_session", { graphId: "no-such-graph", nodeUid: "n1" });
    assert.equal(missingGraph.status, 404);
    assert.equal(missingGraph.body.error.code, -32004);
    assert.equal(missingGraph.body.error.data.domainCode, "RESOURCE_NOT_FOUND");

    // 节点不存在 → 404 RESOURCE_NOT_FOUND
    const missingNode = await rpc(base, "node.reset_session", { graphId: "g-valid", nodeUid: "no-such-node" });
    assert.equal(missingNode.status, 404);
    assert.equal(missingNode.body.error.code, -32004);
    assert.equal(missingNode.body.error.data.domainCode, "RESOURCE_NOT_FOUND");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("layout.json 保存与读取原样保留 NodeLayoutEntry.collapsed 与 GraphLayoutDef.groups", async () => {
  const ws = tmp();
  const agentDir = tmp("calcite-layout-agent-");
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const graphId = "g-layout";
    await rpc(base, "workspace.create_graph", { graphId, name: "Layout Preservation" });

    const layout: GraphLayoutDef = {
      schemaVersion: 1,
      graphId,
      nodes: {
        n1: { x: 100, y: 120, w: 280, h: 160, collapsed: true },
        n2: { x: 480, y: 120, w: 280, h: 160, collapsed: false },
      },
      groups: {
        grp1: {
          id: "grp1",
          label: "调研分组",
          rect: { x: 60, y: 80, w: 760, h: 260 },
          color: "#3b82f6",
        },
      },
      viewport: { tx: 12, ty: -8, scale: 1.15 },
    };

    const saved = await rpc(base, "graph.save_layout", { graphId, layout });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));

    const loaded = await rpc(base, "graph.load_layout", { graphId });
    assert.equal(loaded.status, 200, JSON.stringify(loaded.body));
    assert.deepEqual(loaded.body.result, layout);
    assert.equal(loaded.body.result.nodes.n1.collapsed, true);
    assert.equal(loaded.body.result.nodes.n2.collapsed, false);
    assert.deepEqual(loaded.body.result.groups, layout.groups);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
