/** Wave 3 Track A：Daemon HTTP 契约集成（93 方法 / model 域 / 模板 / run.metrics / 子图防死锁 / ephemeral）。 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphOp, RuntimeEvent } from "@calcite/contract";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";

const TOKEN = "wave3-track-a";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-wave3-daemon-"));
}

async function rpc(base: string, method: string, params?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { Connection: "close", "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

async function waitRun(base: string, runId: string, timeoutMs = 15000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await rpc(base, "run.view", { runId });
    if (body.result && ["completed", "failed", "blocked", "cancelled"].includes(body.result.status)) {
      return body.result;
    }
    if (Date.now() > deadline) throw new Error(`run 超时：${JSON.stringify(body).slice(0, 200)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

async function scriptGraph(base: string, graphId: string): Promise<void> {
  await rpc(base, "workspace.create_graph", { graphId, name: graphId });
  const res = await rpc(base, "graph.apply", {
    graphId,
    baseVersion: 1,
    idempotencyKey: `init-${graphId}`,
    ops: [
      { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
      {
        op: "instantiate_prefab",
        uid: "scr",
        prefabId: "builtin:script-test",
        overrides: { script: { command: "node -e \"process.exit(0)\"", testFramework: "npm_test" } },
      },
      { op: "instantiate_prefab", uid: "snk", prefabId: "builtin:sink-artifact" },
      { op: "add_edge", edge: { id: "e1", from: "src", to: "scr", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e2", from: "scr", to: "snk", kind: "required", enabled: true } },
    ],
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

test("11 域 93 方法：model.* 注册 + system.info 扩展", async () => {
  const ws = tmp();
  const agentDir = tmp();
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    version: "wave3",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const methods = await rpc(base, "system.list_methods");
    assert.equal(methods.body.result.length, 253);
    for (const name of [
      "model.list_providers",
      "model.list_models",
      "model.set_provider_key",
      "model.remove_provider_key",
      "model.upsert_custom_provider",
      "model.delete_custom_provider",
      "model.test_connection",
      "model.set_defaults",
      "run.metrics",
    ]) {
      assert.ok(methods.body.result.includes(name), `缺少 ${name}`);
    }
    const info = await rpc(base, "system.info");
    assert.equal(info.body.result.agentDir, agentDir);
    assert.equal(typeof info.body.result.configuredProviders, "number");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("model 域：自定义 Provider + 密钥脱敏 + models.json 零明文", async () => {
  const ws = tmp();
  const agentDir = tmp();
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir, port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const upsert = await rpc(base, "model.upsert_custom_provider", {
      providerId: "acme",
      name: "Acme",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "sk-test-secret-9999",
      models: [{ id: "coder-x", name: "Coder X" }],
    });
    assert.equal(upsert.status, 200, JSON.stringify(upsert.body));
    assert.equal(upsert.body.result.kind, "custom");
    assert.ok(!JSON.stringify(upsert.body.result).includes("sk-test-secret-9999"));

    const providers = await rpc(base, "model.list_providers");
    const p = providers.body.result.find((x: any) => x.id === "acme");
    assert.equal(p.configured, true);
    assert.equal(p.keyMask, "sk-t***9999");

    const modelsText = await rpc(base, "model.list_models", { providerId: "acme" });
    assert.equal(modelsText.body.result.length, 1);
    assert.equal(modelsText.body.result[0].id, "coder-x");
    const { readFileSync } = await import("node:fs");
    assert.ok(!readFileSync(join(agentDir, "models.json"), "utf8").includes("sk-test-secret-9999"));

    const key = await rpc(base, "model.set_provider_key", { providerId: "acme", apiKey: "sk-second-1234" });
    assert.equal(key.body.result.keyMask, "sk-s***1234");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("workspace.create_graph(template) + group_to_subgraph Catalog 同步", async () => {
  const ws = tmp();
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir: tmp(), port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const bad = await rpc(base, "workspace.create_graph", { graphId: "bad", name: "bad", template: "nope" });
    assert.equal(bad.status, 400);

    const created = await rpc(base, "workspace.create_graph", {
      graphId: "tpl",
      name: "多循环",
      template: "multi_loop_dev",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const loaded = await rpc(base, "graph.load", { graphId: "tpl" });
    assert.equal(Object.keys(loaded.body.result.nodes).length, 5);
    const layout = await rpc(base, "graph.load_layout", { graphId: "tpl" });
    assert.equal(layout.body.result.nodes.n_engineer.w, 300);

    // group_to_subgraph 后子图立即可见
    await rpc(base, "workspace.create_graph", { graphId: "parent", name: "父图" });
    await rpc(base, "graph.apply", {
      graphId: "parent",
      baseVersion: 1,
      idempotencyKey: "p-init",
      ops: [
        { op: "instantiate_prefab", uid: "a", prefabId: "builtin:engineer" },
        { op: "instantiate_prefab", uid: "b", prefabId: "builtin:reader" },
      ],
    });
    const grouped = await rpc(base, "graph.apply", {
      graphId: "parent",
      baseVersion: 2,
      idempotencyKey: "p-group",
      ops: [{ op: "group_to_subgraph", nodeUids: ["a", "b"], newGraphId: "sub-1" } as GraphOp],
    });
    assert.equal(grouped.status, 200, JSON.stringify(grouped.body));
    const graphs = await rpc(base, "workspace.list_graphs", {});
    assert.ok(graphs.body.result.some((g: any) => g.graphId === "sub-1"), "子图立即注册到 Catalog");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("run.metrics + executeSubgraph 防死锁 + 深度上限", async () => {
  const ws = tmp();
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir: tmp(), port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    // 子图：source -> script -> sink
    await rpc(base, "workspace.create_graph", { graphId: "child", name: "子图" });
    await rpc(base, "graph.apply", {
      graphId: "child",
      baseVersion: 1,
      idempotencyKey: "c-init",
      ops: [
        { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
        {
          op: "instantiate_prefab",
          uid: "scr",
          prefabId: "builtin:script-test",
          overrides: { script: { command: "node -e \"process.exit(0)\"" } },
        },
        { op: "instantiate_prefab", uid: "snk", prefabId: "builtin:sink-artifact" },
        { op: "add_edge", edge: { id: "e1", from: "src", to: "scr", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e2", from: "scr", to: "snk", kind: "required", enabled: true } },
      ],
    });
    // 父图：source -> subgraph -> sink
    await rpc(base, "workspace.create_graph", { graphId: "parent", name: "父图" });
    await rpc(base, "graph.apply", {
      graphId: "parent",
      baseVersion: 1,
      idempotencyKey: "p-init",
      ops: [
        { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
        {
          op: "add_custom_node",
          uid: "sub",
          primitive: "subgraph",
          config: {
            label: "子图",
            persona: "",
            toolMode: "none",
            tools: [],
            references: [],
            outputContract: { mode: "text" },
            joinPolicy: "AND",
            retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
            blackboardReads: [],
            blackboardWrites: [],
            workspaceIsolation: "shared",
            snapshotBeforeRun: false,
            subgraph: { targetGraphId: "child", targetVersion: 1, inputMap: {}, outputMap: {} },
          },
        },
        { op: "instantiate_prefab", uid: "snk", prefabId: "builtin:sink-artifact" },
        { op: "add_edge", edge: { id: "e1", from: "src", to: "sub", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e2", from: "sub", to: "snk", kind: "required", enabled: true } },
      ],
    });

    const started = await rpc(base, "run.start", { graphId: "parent", branchId: "main" });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.result.runId;
    const view = await waitRun(base, runId);
    assert.equal(view.status, "completed");

    const childEntries = await rpc(base, "archive.list_entries", { graphId: "child", nodeUid: "scr" });
    assert.ok(Array.isArray(childEntries.body.result), "子图已实际执行");

    await assert.rejects(
      () => daemon.controller.executeSubgraph(
        runId,
        "main",
        undefined,
        {
          runId,
          graphId: "parent",
          branchId: "main",
          parentNodeUid: "sub",
          targetGraphId: "child",
          targetVersion: 1,
          depth: 6,
          input: "x",
          inputs: {},
          cwd: ws,
        },
        6,
      ),
      /子图递归深度超过上限 5/,
    );

    // run.metrics 正常返回
    const metrics = await rpc(base, "run.metrics", { runId });
    assert.equal(metrics.status, 200, JSON.stringify(metrics.body));
    assert.equal(metrics.body.result.runId, runId);
    assert.ok(Array.isArray(metrics.body.result.spans));
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("ephemeral 流式事件：seq=0 直达，不污染持久化事件流", async () => {
  const ws = tmp();
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir: tmp(), port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const runId = "run-ephemeral-test";
    const frames: Array<RuntimeEvent & { ephemeral?: boolean }> = [];
    const close = daemon.eventHub.subscribeRun(runId, 0, () => [], (ev) => frames.push(ev as any));

    daemon.eventHub.publishEphemeral(runId, {
      type: "node_stream_delta",
      nodeId: "n1",
      timestamp: Date.now(),
      data: { nodeUid: "n1", entry: 1, channel: "text", delta: "hi", elapsedMs: 1 },
    });
    close();
    assert.equal(frames.length, 1);
    assert.equal(frames[0].seq, 0);
    assert.equal((frames[0] as any).ephemeral, true);

    // 持久化事件流不含瞬时事件
    const controller = daemon.controller as any;
    const persisted = controller.eventsAfter(runId, 0);
    assert.ok(!persisted.some((e: any) => e.type === "node_stream_delta"));
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("run.metrics 未知 run → 404", async () => {
  const ws = tmp();
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir: tmp(), port: 0, token: TOKEN });
  try {
    const res = await rpc(`http://127.0.0.1:${daemon.address.port}`, "run.metrics", { runId: "run-nope" });
    assert.equal(res.status, 404);
    assert.equal(res.body.error.data.domainCode, "RESOURCE_NOT_FOUND");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("model 域：未知 provider 404 / 空 Key 400", async () => {
  const ws = tmp();
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir: tmp(), port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const missing = await rpc(base, "model.remove_provider_key", { providerId: "ghost" });
    assert.equal(missing.status, 404);
    const empty = await rpc(base, "model.set_provider_key", { providerId: "openai", apiKey: "  " });
    assert.equal(empty.status, 400);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("workspace.create_graph(parallel_review) 模板落地", async () => {
  const ws = tmp();
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir: tmp(), port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const created = await rpc(base, "workspace.create_graph", {
      graphId: "par",
      name: "并行评审",
      template: "parallel_review",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const loaded = await rpc(base, "graph.load", { graphId: "par" });
    assert.equal(Object.keys(loaded.body.result.nodes).length, 5);
    assert.equal(loaded.body.result.nodes.n_inspector.overrides.joinPolicy, "AND");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("ephemeral：多帧直达且在退订后不再推送（零泄漏）", async () => {
  const ws = tmp();
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir: tmp(), port: 0, token: TOKEN });
  try {
    const runId = "run-ephemeral-multi";
    const frames: any[] = [];
    const close = daemon.eventHub.subscribeRun(runId, 0, () => [], (ev) => frames.push(ev));
    daemon.eventHub.publishEphemeral(runId, {
      type: "node_stream_delta",
      nodeId: "n1",
      timestamp: Date.now(),
      data: { delta: "a" },
    });
    daemon.eventHub.publishEphemeral(runId, {
      type: "tool_call_started",
      nodeId: "n1",
      timestamp: Date.now(),
      data: { toolName: "read" },
    });
    assert.equal(frames.length, 2);
    assert.ok(frames.every((f) => f.seq === 0 && f.ephemeral === true));
    close();
    assert.equal(daemon.eventHub.runSubscriptionCount(), 0);
    daemon.eventHub.publishEphemeral(runId, {
      type: "node_stream_delta",
      nodeId: "n1",
      timestamp: Date.now(),
      data: { delta: "b" },
    });
    assert.equal(frames.length, 2, "退订后不得再推送");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});
