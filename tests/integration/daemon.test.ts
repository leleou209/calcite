/** @calcite/daemon 真实本地 HTTP + SSE 集成测试。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GraphConflictError,
  GraphValidationError,
  ResourceNotFoundError,
  type RuntimeEvent,
} from "@calcite/contract";
import { createRpcRouterV2, RPC_V2_METHODS } from "@calcite/rpc";
import {
  CalciteDaemonServer,
  DaemonEventHub,
  WorkspaceWriteLock,
  createCalciteDaemon,
  type CalciteDaemon,
  type DaemonServerOptions,
} from "@calcite/daemon";
import type { ExecutorFactoryV2 } from "@calcite/contract";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-daemon-"));
}

const TOKEN = "unit-test-token";

interface TestServer {
  ws: string;
  hub: DaemonEventHub;
  router: ReturnType<typeof createRpcRouterV2>;
  server: CalciteDaemonServer;
  base: string;
}

async function startTestServer(
  overrides: Partial<DaemonServerOptions> = {},
  hub = new DaemonEventHub(),
): Promise<TestServer> {
  const ws = tmp();
  const modelStub = {
    listProviders: () => [],
    listModels: () => [],
    setProviderKey: () => ({}),
    removeProviderKey: () => ({}),
    upsertCustomProvider: () => ({}),
    deleteCustomProvider: () => ({}),
    testConnection: () => ({}),
    setDefaults: () => ({}),
  };
  const router = createRpcRouterV2({ workspaceDir: ws, version: "test-1.0.0", model: modelStub as never, systemGc: (() => ({})) as never });
  const server = new CalciteDaemonServer({
    workspace: ws,
    port: 0,
    token: TOKEN,
    router,
    hub,
    heartbeatMs: 25,
    version: "test-1.0.0",
    ...overrides,
  });
  const addr = await server.start();
  return { ws, hub, router, server, base: `http://127.0.0.1:${addr.port}` };
}

async function rpc(
  base: string,
  token: string,
  method: string,
  params?: unknown,
  origin?: string,
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { Connection: "close", "Content-Type": "application/json", Authorization: `Bearer ${token}` };
  if (origin !== undefined) headers.Origin = origin;
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers,
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

async function readSseSeqs(
  url: string,
  maxSeq: number,
  timeoutMs = 4000,
): Promise<number[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    assert.equal(res.status, 200, `SSE 连接应 200，实际 ${res.status}`);
    assert.ok(res.body, "SSE 应有 body");
    const reader = (res.body as any).getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const decoder = new TextDecoder();
    let buf = "";
    const seqs: number[] = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const ev = JSON.parse(line.slice(6)) as RuntimeEvent;
        seqs.push(ev.seq);
        if (ev.seq >= maxSeq) return seqs;
      }
    }
    return seqs;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

test("鉴权：无 Token / 错 Token → 401；非法外部 Origin → 403；/health 免 token", async () => {
  const { server, base, ws } = await startTestServer();
  try {
    const noAuth = await fetch(`${base}/rpc`, {
      method: "POST",
      headers: { Connection: "close", "Content-Type": "application/json" },
      body: JSON.stringify({ id: 1, method: "system.ping" }),
    });
    assert.equal(noAuth.status, 401);

    const badAuth = await rpc(base, "wrong-token", "system.ping");
    assert.equal(badAuth.status, 401);

    const evilOrigin = await rpc(base, TOKEN, "system.ping", undefined, "https://evil.example");
    assert.equal(evilOrigin.status, 403);

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as { ok: boolean; pid: number; version: string };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.pid, process.pid);
    assert.equal(healthBody.version, "test-1.0.0");
  } finally {
    await server.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("POST /rpc：system.ping / list_methods 与 409/422/404 精确 HTTP 状态映射", async () => {
  const { server, base, router, ws } = await startTestServer();
  try {
    // 未注册额外方法时，list_methods 必须恰好等于 RPC_V2_METHODS（253 个规范方法）。
    const ping = await rpc(base, TOKEN, "system.ping");
    assert.equal(ping.status, 200);
    assert.equal(ping.body.result, "pong");

    const methods = await rpc(base, TOKEN, "system.list_methods");
    assert.equal(methods.status, 200);
    assert.deepEqual(methods.body.result, RPC_V2_METHODS);
    assert.equal(methods.body.result.length, 253);
    for (const method of [
      "governance.start", "governance.view", "governance.control", "governance.review",
      "governance.request", "governance.resolve", "governance.policy", "governance.action",
    ]) {
      assert.ok(methods.body.result.includes(method), `缺少治理方法：${method}`);
    }

    router
      .register("test.conflict", () => { throw new GraphConflictError("g", 1, 2); })
      .register("test.validation", () => { throw new GraphValidationError("g", [{ code: "E1", severity: "error", message: "x" }]); })
      .register("test.notfound", () => { throw new ResourceNotFoundError("graph", "g"); });

    const conflict = await rpc(base, TOKEN, "test.conflict");
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, -32009);
    assert.equal(conflict.body.error.data.domainCode, "GRAPH_VERSION_CONFLICT");

    const validation = await rpc(base, TOKEN, "test.validation");
    assert.equal(validation.status, 422);
    assert.equal(validation.body.error.code, -32022);

    const notfound = await rpc(base, TOKEN, "test.notfound");
    assert.equal(notfound.status, 404);
    assert.equal(notfound.body.error.code, -32004);
  } finally {
    await server.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("SSE 零丢包零重复（P1-28）：回放期间并发推送 5/6/7，客户端严格收到 [3,4,5,6,7]", async () => {
  const ws = tmp();
  const hub = new DaemonEventHub();
  const router = createRpcRouterV2({ workspaceDir: ws });
  const server = new CalciteDaemonServer({
    workspace: ws,
    port: 0,
    token: TOKEN,
    router,
    hub,
    heartbeatMs: 25,
    eventsAfter: (runId, afterSeq) => {
      if (runId !== "r1" || afterSeq !== 2) return [];
      // 回放期间并发推送：5 与磁盘重复，6/7 为新事件。
      hub.publishRunEvent("r1", { seq: 5, type: "x", timestamp: 5 });
      hub.publishRunEvent("r1", { seq: 6, type: "x", timestamp: 6 });
      hub.publishRunEvent("r1", { seq: 7, type: "x", timestamp: 7 });
      return [
        { seq: 3, type: "x", timestamp: 3 },
        { seq: 4, type: "x", timestamp: 4 },
        { seq: 5, type: "x", timestamp: 5 },
      ];
    },
  });
  await server.start();
  const base = `http://127.0.0.1:${server.address.port}`;
  try {
    // 用一次性 ticket 建立 SSE（避免长期 token 暴露在 URL）。
    const ticketRes = await fetch(`${base}/sse-ticket`, {
      method: "POST",
      headers: { Connection: "close", "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ kind: "run", id: "r1" }),
    });
    assert.equal(ticketRes.status, 200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    const seqs = await readSseSeqs(`${base}/events/stream?runId=r1&afterSeq=2&ticket=${ticket}`, 7);
    assert.deepEqual(seqs, [3, 4, 5, 6, 7], "绝不丢 6、绝不重复 5");

    // ticket 一次性：复用应 403。
    const reuse = await fetch(`${base}/events/stream?runId=r1&afterSeq=2&ticket=${ticket}`);
    assert.equal(reuse.status, 403);
  } finally {
    await server.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("SSE 无鉴权 → 401", async () => {
  const { server, base, ws } = await startTestServer();
  try {
    const res = await fetch(`${base}/events/stream?runId=r1&afterSeq=0`);
    assert.equal(res.status, 401);
  } finally {
    await server.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("WorkspaceWriteLock（P1-30）：同分支重入拒绝 + 跨分支共用工作区串行 + worktree 放行", async () => {
  const lock = new WorkspaceWriteLock();
  const releaseMain = await lock.acquire("g1:main");
  assert.deepEqual(lock.activeKeys(), ["g1:main"]);
  await assert.rejects(lock.acquire("g1:main"), /P1-30/);

  let devAcquired = false;
  const pendingDev = lock.acquire("g1:dev").then((rel) => {
    devAcquired = true;
    return rel;
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(devAcquired, false, "跨分支写共用主工作区应排队等待");

  releaseMain();
  const releaseDev = await pendingDev;
  assert.equal(devAcquired, true);
  assert.deepEqual(lock.activeKeys(), ["g1:dev"]);
  releaseDev();
  assert.deepEqual(lock.activeKeys(), []);

  // worktree 隔离：可与主工作区并行放行。
  const releaseA = await lock.acquire("g2:main");
  const releaseB = await lock.acquire("g2:dev", { usesWorktree: true });
  assert.deepEqual(lock.activeKeys(), ["g2:dev", "g2:main"]);
  releaseA();
  releaseB();
  assert.deepEqual(lock.activeKeys(), []);
});

test("WorkspaceWriteLock 读写锁：只读共享、写者独占、新读者为排队写者让路", async () => {
  const lock = new WorkspaceWriteLock();
  const readA = await lock.acquire("g:main", { mode: "read" });
  const readB = await lock.acquire("g:main", { mode: "read" });
  assert.deepEqual(lock.activeKeys(), ["g:main"], "同分支两个读者必须可同时持有");

  let writerAcquired = false;
  const pendingWriter = lock.acquire("g:main").then((release) => {
    writerAcquired = true;
    return release;
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(writerAcquired, false, "写锁必须等待全部读者退出");

  let lateReaderAcquired = false;
  const pendingReader = lock.acquire("g:main", { mode: "read" }).then((release) => {
    lateReaderAcquired = true;
    return release;
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(lateReaderAcquired, false, "排队写者必须阻止新读者插队");

  readA();
  readB();
  const releaseWriter = await pendingWriter;
  assert.equal(writerAcquired, true);
  assert.deepEqual(lock.activeKeys(), ["g:main"]);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(lateReaderAcquired, false, "写者持有期间读者必须继续等待");

  releaseWriter();
  const releaseLateReader = await pendingReader;
  assert.equal(lateReaderAcquired, true);
  releaseLateReader();
  assert.deepEqual(lock.activeKeys(), []);
});

test("close()：暂停活跃运行（5s 护栏）→ 断开 SSE → 删除 daemon.lock", async () => {
  const paused: string[] = [];
  const ws = tmp();
  const router = createRpcRouterV2({ workspaceDir: ws });
  const server = new CalciteDaemonServer({
    workspace: ws,
    port: 0,
    token: TOKEN,
    router,
    activeRunIds: () => ["r1", "r2"],
    onPauseRun: (runId) => {
      paused.push(runId);
    },
  });
  await server.start();
  const base = `http://127.0.0.1:${server.address.port}`;
  const sse = await fetch(`${base}/events/stream?graphId=g1`, {
    headers: { Connection: "close", Authorization: `Bearer ${TOKEN}` },
  });
  const reader = (sse.body as any).getReader() as ReadableStreamDefaultReader<Uint8Array>;
  assert.equal(server.lockFileExists, true);

  await server.close("test");
  assert.deepEqual(paused, ["r1", "r2"]);
  assert.equal(server.lockFileExists, false);

  const result = await Promise.race([
    (async () => {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return { done: true };
      }
    })(),
    new Promise<{ done: true }>((resolve) => setTimeout(() => resolve({ done: true }), 1000)),
  ]);
  assert.equal(result.done, true, "SSE 连接应被服务端关闭");
  rmSync(ws, { recursive: true, force: true });
});

test("契约回归（修复 B）：CORS 预检 / create_graph 安全+防重名 / blackboard 任意值 / get_slot SlotMeta / run.list costUsd / prefab.apply 生效", async () => {
  const ws = tmp();
  const factory: ExecutorFactoryV2 = {
    async create(node) {
      return {
        nodeUid: node.uid,
        async execute(req) {
          return { content: req.input === "" ? node.uid : req.input };
        },
        async reset() {},
        refresh() {},
        dispose() {},
      };
    },
  };
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: TOKEN,
    executorFactory: factory,
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  const H = { Connection: "close", "content-type": "application/json", authorization: `Bearer ${TOKEN}` };
  const post = async (path: string, body: unknown, extra: Record<string, string> = {}): Promise<{ status: number; body: any; headers: Record<string, string> }> => {
    const r = await fetch(base + path, { method: "POST", headers: { ...H, ...extra }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null), headers: Object.fromEntries(r.headers) };
  };
  const rpc = (method: string, params?: unknown) => post("/rpc", { jsonrpc: "2.0", id: 1, method, params });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  try {
    // 1. CORS：OPTIONS 预检 204 + 回显白名单 origin；非法 origin 403；实际响应带 ACAO。
    const opt = await fetch(`${base}/rpc`, {
      method: "OPTIONS",
      headers: { Connection: "close", origin: "http://127.0.0.1:5173", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" },
    });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get("access-control-allow-origin"), "http://127.0.0.1:5173");
    assert.equal(opt.headers.get("access-control-allow-methods"), "GET, POST, PUT, OPTIONS");
    assert.equal(opt.headers.get("access-control-allow-headers"), "Authorization, Content-Type");
    const evil = await fetch(`${base}/rpc`, { method: "OPTIONS", headers: { origin: "https://evil.example" } });
    assert.equal(evil.status, 403);
    const withOrigin = await rpc("system.ping", {});
    assert.equal(withOrigin.headers["access-control-allow-origin"], undefined, "无 Origin 时不注入");
    const allowed = await post("/rpc", { jsonrpc: "2.0", id: 1, method: "system.ping", params: {} }, { origin: "http://127.0.0.1:5173" });
    assert.equal(allowed.headers["access-control-allow-origin"], "http://127.0.0.1:5173");
    assert.equal(allowed.body.result, "pong");

    // 2. create_graph：不安全文件组件 400；重名 409 ALREADY_EXISTS；首版时间戳 > 0。
    assert.equal((await rpc("workspace.create_graph", { graphId: "CON", name: "x" })).status, 400);
    assert.equal((await rpc("workspace.create_graph", { graphId: "ws:eng", name: "x" })).status, 400);
    assert.equal((await rpc("workspace.create_graph", { graphId: "a<b", name: "x" })).status, 400);
    assert.equal((await rpc("workspace.create_graph", { graphId: "g1", name: "G1" })).status, 200);
    const dup = await rpc("workspace.create_graph", { graphId: "g1", name: "G1b" });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.data.domainCode, "ALREADY_EXISTS");
    const versions = await rpc("graph.versions", { graphId: "g1" });
    assert.ok(versions.body.result[0].timestamp > 0, "首版时间戳必须为真实 Date.now()");

    // 3. blackboard.write 允许字符串/数字/null（W20-6：RPC 写入需命中已声明槽位）。
    const loaded = await rpc("graph.load", { graphId: "g1" });
    const slotApply = await rpc("graph.apply", {
      graphId: "g1",
      baseVersion: loaded.body.result?.version ?? 1,
      idempotencyKey: "bb-slots",
      ops: [
        { op: "upsert_blackboard_slot", slot: { key: "doc", title: "doc", valueType: "markdown" } },
        { op: "upsert_blackboard_slot", slot: { key: "count", title: "count", valueType: "json" } },
        { op: "upsert_blackboard_slot", slot: { key: "empty", title: "empty", valueType: "json" } },
      ],
    });
    assert.equal(slotApply.status, 200, JSON.stringify(slotApply.body));
    assert.equal((await rpc("blackboard.write", { graphId: "g1", key: "doc", value: "hello" })).status, 200);
    assert.equal((await rpc("blackboard.write", { graphId: "g1", key: "count", value: 42 })).status, 200);
    assert.equal((await rpc("blackboard.write", { graphId: "g1", key: "empty", value: null })).status, 200);
    const board = await rpc("blackboard.read", { graphId: "g1" });
    assert.equal(board.body.result.doc.value, "hello");
    assert.equal(board.body.result.count.value, 42);
    assert.equal(board.body.result.empty.value, null);

    // 4. archive.get_slot 返回合法 SlotMeta（不存在也 200，绝不 undefined）。
    const slot = await rpc("archive.get_slot", { graphId: "g1", nodeUid: "nope" });
    assert.equal(slot.status, 200);
    assert.deepEqual(slot.body.result, { nodeUid: "nope", latestEntry: null, entryCount: 0, latestRecord: null });

    // 5. 建图 + 跑通 + run.list 含 costUsd/goal 且按 createdAt 降序。
    const apply = await rpc("graph.apply", {
      graphId: "g1",
      baseVersion: (await rpc("graph.load", { graphId: "g1" })).body.result.version,
      idempotencyKey: "k-init",
      ops: [
        { op: "instantiate_prefab", uid: "s", prefabId: "builtin:source-task" },
        { op: "instantiate_prefab", uid: "w", prefabId: "builtin:engineer" },
        { op: "instantiate_prefab", uid: "k", prefabId: "builtin:sink-artifact" },
        { op: "add_edge", edge: { id: "e1", from: "s", to: "w", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e2", from: "w", to: "k", kind: "required", enabled: true } },
      ] as any,
    });
    assert.equal(apply.status, 200, JSON.stringify(apply.body));
    const start = await rpc("run.start", { graphId: "g1", branchId: "main", goal: { text: "回归目标", source: "user_supplied" } });
    const runId = start.body.result.runId as string;
    for (let i = 0; i < 100; i++) {
      const v = await rpc("run.view", { runId });
      if (["completed", "failed", "blocked", "cancelled"].includes(v.body.result.status)) break;
      await sleep(50);
    }
    const list = await rpc("run.list", {});
    assert.equal(list.status, 200);
    const items = list.body.result as Array<Record<string, any>>;
    const item = items.find((r) => r.runId === runId);
    assert.ok(item, "run.list 必须含该运行");
    assert.equal(typeof item.costUsd, "number");
    assert.equal(item.goal, "回归目标");
    assert.ok(item.updatedAt >= item.createdAt);
    for (let i = 1; i < items.length; i++) assert.ok(items[i - 1].createdAt >= items[i].createdAt, "按 createdAt 降序");

    // 6. prefab.apply_from_instance 真实修改 defaults；preview_apply 非空。
    const saved = await rpc("prefab.save", {
      prefab: { id: "ws:t1", name: "T1", description: "d", category: "custom", icon: "x", primitive: "worker", defaults: { label: "旧", persona: "" } },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const applied = await rpc("prefab.apply_from_instance", { prefabId: "ws:t1", overrides: { label: "新" } });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    const got = await rpc("prefab.get", { prefabId: "ws:t1" });
    assert.equal(got.body.result.defaults.label, "新", "apply 必须真实改 defaults");

    const topo = (await rpc("graph.load", { graphId: "g1" })).body.result;
    const addInst = await rpc("graph.apply", {
      graphId: "g1",
      baseVersion: topo.version,
      idempotencyKey: "k2",
      ops: [
        { op: "instantiate_prefab", uid: "t", prefabId: "ws:t1" },
        { op: "add_edge", edge: { id: "e3", from: "w", to: "t", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e4", from: "t", to: "k", kind: "required", enabled: true } },
      ] as any,
    });
    assert.equal(addInst.status, 200, JSON.stringify(addInst.body));
    const preview = await rpc("prefab.preview_apply", { prefabId: "ws:t1", overrides: { label: "再" } });
    assert.equal(preview.status, 200);
    assert.ok(Array.isArray(preview.body.result) && preview.body.result.length >= 1, "preview 必须列出受影响实例");
  } finally {
    await daemon.close("test").catch(() => undefined);
    rmSync(ws, { recursive: true, force: true });
  }
});
