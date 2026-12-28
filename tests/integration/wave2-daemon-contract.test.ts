/** Wave 2 Track A：Daemon HTTP 契约集成测试（restore_version / rebind / Variant / run.view asOfSeq）。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExecutorCreateContextV2,
  ExecutorFactoryV2,
  NodeExecutorV2,
  NodeRequestV2,
  NodeResultV2,
} from "@calcite/contract";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";

const TOKEN = "wave2-track-a";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-wave2-a-"));
}

function makeExecutorFactory(): ExecutorFactoryV2 {
  return {
    async create(_node, _ctx): Promise<NodeExecutorV2> {
      return {
        nodeUid: _node.uid,
        async execute(req: NodeRequestV2): Promise<NodeResultV2> {
          if (req.node.uid === "eng") {
            return {
              content: "工程产出",
              cost: {
                inputTokens: 10,
                outputTokens: 5,
                cacheReadTokens: 0,
                estimatedUsd: 0.5,
                durationMs: 3,
                model: "mock",
              },
            };
          }
          return { content: req.input === "" ? req.node.uid : req.input };
        },
        async reset(): Promise<void> {},
        refresh(): void {},
        dispose(): void {},
      };
    },
  };
}

async function rpc(base: string, method: string, params?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { Connection: "close", "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

async function waitRunView(base: string, runId: string, timeoutMs = 15000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await rpc(base, "run.view", { runId });
    if (body.result && ["completed", "failed", "blocked", "cancelled"].includes(body.result.status)) {
      return body.result;
    }
    if (Date.now() > deadline) throw new Error(`run.view 超时：${JSON.stringify(body).slice(0, 200)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

async function makeGraph(base: string, graphId: string): Promise<void> {
  const created = await rpc(base, "workspace.create_graph", { graphId, name: graphId });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const applied = await rpc(base, "graph.apply", {
    graphId,
    baseVersion: 1,
    idempotencyKey: `init-${graphId}`,
    ops: [
      { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
      { op: "instantiate_prefab", uid: "eng", prefabId: "builtin:engineer" },
      { op: "instantiate_prefab", uid: "snk", prefabId: "builtin:sink-artifact" },
      { op: "add_edge", edge: { id: "e1", from: "src", to: "eng", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e2", from: "eng", to: "snk", kind: "required", enabled: true } },
    ],
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.result.ok, true);
}

test("graph.restore_version：第 85 方法（restore_version）、409 冲突、成功恢复并广播 graph_version_bumped", async () => {
  const ws = tmp();
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: TOKEN,
    executorFactory: makeExecutorFactory(),
    version: "wave2",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const methods = await rpc(base, "system.list_methods");
    assert.equal(methods.status, 200);
    assert.ok(methods.body.result.includes("graph.restore_version"));
    assert.equal(methods.body.result.length, 253);

    await makeGraph(base, "g");
    const bumped: any[] = [];
    const close = daemon.eventHub.subscribeGraph("g", (ev) => bumped.push(ev));

    const conflict = await rpc(base, "graph.restore_version", {
      graphId: "g",
      baseVersion: 1,
      targetVersion: 1,
      idempotencyKey: "r-conflict",
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.data.domainCode, "GRAPH_VERSION_CONFLICT");

    const ok = await rpc(base, "graph.restore_version", {
      graphId: "g",
      baseVersion: 2,
      targetVersion: 1,
      idempotencyKey: "r-ok",
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.result.ok, true);
    assert.equal(ok.body.result.restoredFrom, 1);
    assert.equal(ok.body.result.version, 3);

    const graphs = await rpc(base, "workspace.list_graphs", {});
    const entry = graphs.body.result.find((g: any) => g.graphId === "g");
    assert.equal(entry.version, 3, "catalog 版本同步");

    assert.ok(bumped.some((ev) => ev.type === "graph_version_bumped" && ev.data?.restoredFrom === 1));
    close();
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("graph.apply：落盘后 workspace.list_graphs 版本同步（助手 list_workspace_graphs 不滞后于 graph.json）", async () => {
  const ws = tmp();
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: TOKEN,
    executorFactory: makeExecutorFactory(),
    version: "wave2",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await makeGraph(base, "g");
    const first = await rpc(base, "workspace.list_graphs", {});
    const firstEntry = first.body.result.find((g: any) => g.graphId === "g");
    assert.equal(firstEntry.version, 2, "graph.apply 成功后 Catalog 版本必须同步（旧实现停留在 1）");

    const applied = await rpc(base, "graph.apply", {
      graphId: "g",
      baseVersion: 2,
      idempotencyKey: "bump-version",
      ops: [{ op: "instantiate_prefab", uid: "extra", prefabId: "builtin:source-task" }],
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.result.ok, true);

    const again = await rpc(base, "workspace.list_graphs", {});
    const entry = again.body.result.find((g: any) => g.graphId === "g");
    assert.equal(entry.version, 3, "第二次 graph.apply 后 Catalog 版本继续同步");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("prefab.save_from_instance：真 Variant 增量存盘并跨 Daemon 重启持久", async () => {
  const ws = tmp();
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: TOKEN,
    executorFactory: makeExecutorFactory(),
    version: "wave2",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const save = await rpc(base, "prefab.save", {
      prefab: {
        id: "ws:base",
        name: "基础",
        description: "基础件",
        icon: "box",
        primitive: "worker",
        category: "custom",
        defaults: { label: "基础", persona: "base-persona", toolMode: "readonly", tools: ["read"] },
      },
    });
    assert.equal(save.status, 200, JSON.stringify(save.body));

    const variant = await rpc(base, "prefab.save_from_instance", {
      prefabId: "ws:base",
      overrides: { persona: "variant-persona" },
      newPrefabId: "ws:variant-a",
      name: "变体 A",
      asVariant: true,
    });
    assert.equal(variant.status, 200, JSON.stringify(variant.body));
    assert.equal(variant.body.result.id, "ws:variant-a");
    assert.equal(variant.body.result.extendsPrefabId, "ws:base");

    const bad = await rpc(base, "prefab.save_from_instance", {
      prefabId: "ws:base",
      newPrefabId: "bad-id",
    });
    assert.equal(bad.status, 400);

    const dup = await rpc(base, "prefab.save_from_instance", {
      prefabId: "ws:base",
      newPrefabId: "ws:variant-a",
    });
    assert.equal(dup.status, 409);
  } finally {
    await daemon.close("test");
  }

  // 重启后仍在。
  const daemon2 = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: TOKEN,
    executorFactory: makeExecutorFactory(),
    version: "wave2",
  });
  try {
    const got = await rpc(`http://127.0.0.1:${daemon2.address.port}`, "prefab.get", { prefabId: "ws:variant-a" });
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.equal(got.body.result.extendsPrefabId, "ws:base");
  } finally {
    await daemon2.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("prefab.apply_from_instance(graphId+nodeUid)：升级预制件并原子 rebind 清理蓝条", async () => {
  const ws = tmp();
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: TOKEN,
    executorFactory: makeExecutorFactory(),
    version: "wave2",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await rpc(base, "prefab.save", {
      prefab: {
        id: "ws:apply-base",
        name: "应用基础",
        description: "用于 apply",
        icon: "box",
        primitive: "worker",
        category: "custom",
        defaults: { label: "应用基础", persona: "old", toolMode: "readonly", tools: ["read"] },
      },
    });
    await rpc(base, "workspace.create_graph", { graphId: "ga", name: "GA" });
    const applied = await rpc(base, "graph.apply", {
      graphId: "ga",
      baseVersion: 1,
      idempotencyKey: "ga-init",
      ops: [
        { op: "instantiate_prefab", uid: "eng", prefabId: "ws:apply-base", overrides: { persona: "自定义" } },
      ],
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));

    const res = await rpc(base, "prefab.apply_from_instance", {
      prefabId: "ws:apply-base",
      overrides: { persona: "自定义" },
      graphId: "ga",
      nodeUid: "eng",
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.result.updatedPrefab.version, 2);
    assert.equal(res.body.result.syncedGraphVersion, 3, "create=v1 + init=v2 + rebind=v3");

    const loaded = await rpc(base, "graph.load", { graphId: "ga" });
    const node = loaded.body.result.nodes.eng;
    assert.equal(node.prefabId, "ws:apply-base");
    assert.equal(node.syncedPrefabVersion, 2);
    assert.equal(node.overrides.persona, undefined, "已吸收进预制件的 overrides 被清理");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("graph.apply rebind_node_prefab：端到端重绑与跨原语 422", async () => {
  const ws = tmp();
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: TOKEN,
    executorFactory: makeExecutorFactory(),
    version: "wave2",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await rpc(base, "prefab.save", {
      prefab: {
        id: "ws:worker-v",
        name: "工位变体",
        description: "v",
        icon: "box",
        primitive: "worker",
        category: "custom",
        defaults: { label: "工位变体", persona: "p", toolMode: "readonly", tools: ["read"] },
      },
    });
    await makeGraph(base, "gr");
    const ok = await rpc(base, "graph.apply", {
      graphId: "gr",
      baseVersion: 2,
      idempotencyKey: "rebind-ok",
      ops: [{ op: "rebind_node_prefab", uid: "eng", prefabId: "ws:worker-v" }],
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const loaded = await rpc(base, "graph.load", { graphId: "gr" });
    assert.equal(loaded.body.result.nodes.eng.prefabId, "ws:worker-v");

    const bad = await rpc(base, "graph.apply", {
      graphId: "gr",
      baseVersion: 3,
      idempotencyKey: "rebind-bad",
      ops: [{ op: "rebind_node_prefab", uid: "eng", prefabId: "builtin:inspector" }],
    });
    assert.equal(bad.status, 422);
    assert.equal(bad.body.error.data.domainCode, "GRAPH_VALIDATION_FAILED");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("run.view(asOfSeq)：HTTP 时间旅行截断费用与运行态", async () => {
  const ws = tmp();
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: TOKEN,
    executorFactory: makeExecutorFactory(),
    version: "wave2",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await makeGraph(base, "gt");
    const started = await rpc(base, "run.start", { graphId: "gt", branchId: "main", goal: { text: "时间旅行", source: "user_supplied" } });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.result.runId;
    const final = await waitRunView(base, runId);
    assert.equal(final.status, "completed");

    const events = await rpc(base, "run.events", { runId });
    const engCompleted = events.body.result.find(
      (e: any) => e.type === "node_completed" && e.nodeId === "eng",
    );
    assert.ok(engCompleted, "应有 eng 完成事件");

    const before = await rpc(base, "run.view", { runId, asOfSeq: engCompleted.seq - 1 });
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.equal(before.body.result.status, "running");
    const engBefore = before.body.result.nodes.find((n: any) => n.nodeUid === "eng");
    assert.equal(engBefore.status, "running");
    assert.ok(before.body.result.costSummary.totalUsd < 0.5, "完成前费用被截断");

    const after = await rpc(base, "run.view", { runId, asOfSeq: engCompleted.seq });
    const engAfter = after.body.result.nodes.find((n: any) => n.nodeUid === "eng");
    assert.equal(engAfter.status, "complete");
    assert.ok(Math.abs(after.body.result.costSummary.totalUsd - 0.5) < 1e-9);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("run.view：同一分支第二次运行不得把上一轮槽位冒充本轮产出（跨 run 串档）", async () => {
  const ws = tmp();
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: TOKEN,
    executorFactory: makeExecutorFactory(),
    version: "wave2",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await makeGraph(base, "gx");

    // run-1：完整执行，eng 产出 $0.5。
    const first = await rpc(base, "run.start", {
      graphId: "gx",
      branchId: "main",
      goal: { text: "first", source: "user_supplied" },
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const firstView = await waitRunView(base, first.body.result.runId);
    assert.equal(firstView.status, "completed");
    const eng1 = firstView.nodes.find((n: any) => n.nodeUid === "eng");
    assert.equal(eng1.status, "complete");
    assert.equal(eng1.latestEntry, 1);
    assert.ok(Math.abs(eng1.costUsd - 0.5) < 1e-9);

    // run-2：只跑 src，eng 从未启动；视图不得复用 run-1 的 complete / 成本。
    const second = await rpc(base, "run.start", {
      graphId: "gx",
      branchId: "main",
      target: { mode: "run_single_node", nodeUid: "src" },
      goal: { text: "second", source: "user_supplied" },
    });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const secondView = await waitRunView(base, second.body.result.runId);
    const eng2 = secondView.nodes.find((n: any) => n.nodeUid === "eng");
    // run-2 未执行 eng：项目视图不投射该节点；绝不能出现 run-1 的 complete/$0.5。
    assert.equal(eng2, undefined, "run-2 视图不得携带 run-1 的 eng 槽位");
    assert.ok(secondView.costSummary.totalUsd < 0.5, "run-2 总成本不得包含 run-1 的 $0.5");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("启动校准：workspace.json 落后于 graph.json 时 list_graphs 自动回归磁盘版本/名称", async () => {
  const ws = tmp();
  // 模拟历史提案落盘：graph.json 已 v4，但 workspace.json 停留在 v1/旧名。
  const stale = {
    schemaVersion: 2,
    graphs: {
      g: { graphId: "g", name: "旧名", profileTags: [], version: 1, dir: "g", updatedAt: 1 },
    },
    createdAt: 1,
    updatedAt: 1,
  };
  mkdirSync(join(ws, ".calcite", "graphs", "g"), { recursive: true });
  writeFileSync(join(ws, ".calcite", "workspace.json"), JSON.stringify(stale), "utf8");
  writeFileSync(
    join(ws, ".calcite", "graphs", "g", "graph.json"),
    JSON.stringify({ id: "g", name: "新名", version: 4, nodes: {}, edges: {}, blackboard: {} }),
    "utf8",
  );

  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: TOKEN,
    executorFactory: makeExecutorFactory(),
    version: "wave2",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const graphs = await rpc(base, "workspace.list_graphs", {});
    const entry = graphs.body.result.find((g: any) => g.graphId === "g");
    assert.equal(entry.version, 4, "启动后 Catalog 版本必须回归 graph.json");
    assert.equal(entry.name, "新名", "启动后 Catalog 名称必须回归 graph.json");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("archive.list_entries：不存在的 nodeUid 必须 404，不得静默返回空数组", async () => {
  const ws = tmp();
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: TOKEN,
    executorFactory: makeExecutorFactory(),
    version: "wave2",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await makeGraph(base, "g");
    const ghost = await rpc(base, "archive.list_entries", { graphId: "g", nodeUid: "n_ghost_777" });
    assert.equal(ghost.status, 404, JSON.stringify(ghost.body));

    const real = await rpc(base, "archive.list_entries", { graphId: "g", nodeUid: "eng" });
    assert.equal(real.status, 200, JSON.stringify(real.body));
    assert.deepEqual(real.body.result, []);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("graph.apply：成功后广播 graph_version_bumped（助手落盘后工作台不再停留在旧版本）", async () => {
  const ws = tmp();
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: TOKEN,
    executorFactory: makeExecutorFactory(),
    version: "wave2",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await makeGraph(base, "g"); // create_graph v1 → apply v2
    const bumped: any[] = [];
    const close = daemon.eventHub.subscribeGraph("g", (ev) => bumped.push(ev));

    const applied = await rpc(base, "graph.apply", {
      graphId: "g",
      baseVersion: 2,
      idempotencyKey: "broadcast-apply",
      ops: [{ op: "instantiate_prefab", uid: "extra2", prefabId: "builtin:source-task" }],
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.result.ok, true);

    const versionEvent = bumped.find((ev) => ev.type === "graph_version_bumped");
    assert.ok(versionEvent, `graph.apply 必须广播 graph_version_bumped，实际：${JSON.stringify(bumped)}`);
    assert.equal(versionEvent.data.version, 3, "广播的版本应与落盘版本一致");
    close();
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("graph.apply mode=minor：就地生效、版本号不变、不产生新版本快照", async () => {
  const ws = tmp();
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: TOKEN,
    executorFactory: makeExecutorFactory(),
    version: "wave2",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await makeGraph(base, "g"); // v2
    const minor = await rpc(base, "graph.apply", {
      graphId: "g",
      baseVersion: 2,
      idempotencyKey: "minor-1",
      mode: "minor",
      message: "AI 小变化",
      ops: [{ op: "patch_node_overrides", uid: "eng", patch: { title: "小变化" } }],
    });
    assert.equal(minor.status, 200, JSON.stringify(minor.body));
    assert.equal(minor.body.result.ok, true);
    assert.equal(minor.body.result.version, 2, "minor 不得推进版本号");
    assert.equal(minor.body.result.minor, true);

    const loaded = await rpc(base, "graph.load", { graphId: "g" });
    assert.equal(loaded.body.result.version, 2);
    assert.equal(loaded.body.result.nodes.eng.overrides.title, "小变化");

    const versions = await rpc(base, "graph.versions", { graphId: "g" });
    assert.deepEqual(versions.body.result.map((v: any) => v.version), [1, 2], "不得新增版本条目");

    const listed = await rpc(base, "workspace.list_graphs", {});
    assert.equal(listed.body.result.find((g: any) => g.graphId === "g").version, 2, "catalog 版本不变");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});
