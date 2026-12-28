/** Wave 4 Track A：Daemon 同源托管 / 引导码 / 批量槽位 / 内存 RunCatalog / 重启恢复 / system.gc。 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutorFactoryV2 } from "@calcite/contract";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";

const TOKEN = "wave4-track-a";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeUI(dist: string): void {
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "index.html"), "<html><body>calcite-workbench</body></html>", "utf8");
  writeFileSync(join(dist, "assets", "app.js"), "console.log('wb');\n", "utf8");
  writeFileSync(join(dist, "assets", "app.css"), "body{margin:0}\n", "utf8");
}

async function rpc(base: string, method: string, params?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { Connection: "close", "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

async function startDaemon(opts: {
  workspace: string;
  agentDir: string;
  uiDist?: string;
  executorFactory?: ExecutorFactoryV2;
  port?: number;
}): Promise<CalciteDaemon> {
  return createCalciteDaemon({
    workspaceDir: opts.workspace,
    agentDir: opts.agentDir,
    token: TOKEN,
    port: opts.port ?? 0,
    ...(opts.uiDist ? { uiDistDir: opts.uiDist } : {}),
    ...(opts.executorFactory ? { executorFactory: opts.executorFactory } : {}),
    version: "wave4",
  });
}

async function waitRun(base: string, runId: string, timeoutMs = 15000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await rpc(base, "run.view", { runId });
    if (body.result && ["completed", "failed", "blocked", "cancelled"].includes(body.result.status)) return body.result;
    if (Date.now() > deadline) throw new Error(`run 超时：${JSON.stringify(body).slice(0, 200)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function mockFactory(): ExecutorFactoryV2 {
  return {
    async create() {
      return {
        nodeUid: "mock",
        async execute(req) {
          return { content: req.input };
        },
        async reset() {},
        refresh() {},
        dispose() {},
      };
    },
  };
}

function minimalTopology(graphId: string, name: string, nodes: Array<[string, string]>, edges: Array<[string, string, string]>): any {
  const nodeMap: Record<string, any> = {};
  for (const [uid, prim] of nodes) {
    nodeMap[uid] = {
      uid,
      primitive: prim,
      overrides: {},
      lifecycle: "active",
      execMode: "active",
      config: {
        label: uid,
        persona: "",
        toolMode: prim === "gate" ? "none" : prim === "sink" || prim === "source" ? "none" : "readonly",
        tools: [],
        references: [],
        outputContract: { mode: "text" },
        joinPolicy: "AND",
        retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
        blackboardReads: [],
        blackboardWrites: [],
        workspaceIsolation: "shared",
        snapshotBeforeRun: false,
        ...(prim === "gate" ? { gate: { allowEditPayload: true, options: ["approve", "reject"] } } : {}),
      },
    };
  }
  const edgeMap: Record<string, any> = {};
  edges.forEach(([id, from, to]) => {
    edgeMap[id] = { id, from, to, kind: "required", enabled: true };
  });
  return {
    schemaVersion: 2,
    id: graphId,
    name,
    profileTags: ["qa"],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: nodeMap,
    edges: edgeMap,
  };
}

test("W4-1：同源静态托管 + 路径穿越防护", async () => {
  const ws = tmp("calcite-w4a-static-");
  const agentDir = tmp("calcite-w4a-agent-");
  const ui = tmp("calcite-w4a-ui-");
  writeUI(ui);
  const daemon = await startDaemon({ workspace: ws, agentDir, uiDist: provider(ui) });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /calcite-workbench/);
    const js = await fetch(`${base}/assets/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get("content-type") ?? "", /javascript/);
    const missing = await fetch(`${base}/assets/missing.js`);
    assert.equal(missing.status, 404);
    // 路径穿越不得读到 UI 之外文件
    // 路径穿越不得读到 UI 目录之外的文件内容
    const outside = join(ws, "outside-secret.txt");
    writeFileSync(outside, "TOP-SECRET", "utf8");
    const trav = await fetch(`${base}/../outside-secret.txt`);
    assert.ok(!(await trav.text()).includes("TOP-SECRET"), "不得读取 UI 目录之外文件");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(ui, { recursive: true, force: true });
  }
});

function provider(p: string): string { return p; }

test("W4-1：SPA 回退与静态资源 MIME", async () => {
  const ws = tmp("calcite-w4a-spa-");
  const agentDir = tmp("calcite-w4a-agent-");
  const ui = tmp("calcite-w4a-ui-");
  writeUI(ui);
  writeFileSync(join(ui, "assets", "app.svg"), "<svg/>", "utf8");
  const daemon = await startDaemon({ workspace: ws, agentDir, uiDist: ui });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const route = await fetch(`${base}/studio/whatever`);
    assert.equal(route.status, 200);
    assert.match(await route.text(), /calcite-workbench/);
    const css = await fetch(`${base}/assets/app.css`);
    assert.match(css.headers.get("content-type") ?? "", /css/);
    const svg = await fetch(`${base}/assets/app.svg`);
    assert.match(svg.headers.get("content-type") ?? "", /svg/);
    const unknown = await fetch(`${base}/nope`);
    assert.equal(unknown.status, 200, "未知非 API GET 回退 index.html");
    assert.match(await unknown.text(), /calcite-workbench/);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(ui, { recursive: true, force: true });
  }
});

test("W4-1：POST /auth/bootstrap 一次性换 Token", async () => {
  const ws = tmp("calcite-w4a-auth-");
  const agentDir = tmp("calcite-w4a-agent-");
  const daemon = await startDaemon({ workspace: ws, agentDir });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const nonce = daemon.server.issueBootstrapNonce();
    const ok = await fetch(`${base}/auth/bootstrap`, {
      method: "POST",
      headers: { Connection: "close", "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ nonce }),
    });
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as any;
    assert.equal(body.token, TOKEN);
    assert.equal(body.baseUrl, base);
    const replay = await fetch(`${base}/auth/bootstrap`, {
      method: "POST",
      headers: { Connection: "close", "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ nonce }),
    });
    assert.equal(replay.status, 401);
    const bad = await fetch(`${base}/auth/bootstrap`, {
      method: "POST",
      headers: { Connection: "close", "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ nonce: "nope" }),
    });
    assert.equal(bad.status, 401);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W4-1：bootstrap nonce 过期失效（TTL 注入）", async () => {
  const ws = tmp("calcite-w4a-ttl-");
  const agentDir = tmp("calcite-w4a-agent-");
  const { CalciteDaemonServer } = await import("@calcite/daemon");
  const { createRpcRouterV2 } = await import("@calcite/rpc");
  const router = createRpcRouterV2({ workspaceDir: ws });
  const server = new CalciteDaemonServer({ workspace: ws, router, token: TOKEN, bootstrapNonceTtlMs: 40 });
  await server.start();
  try {
    const nonce = server.issueBootstrapNonce();
    await new Promise((r) => setTimeout(r, 80));
    const res = await fetch(`http://127.0.0.1:${server.address.port}/auth/bootstrap`, {
      method: "POST",
      headers: { Connection: "close", "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ nonce }),
    });
    assert.equal(res.status, 401);
  } finally {
    await server.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W4-2：archive.get_slots_batch 批量返回 SlotMeta", async () => {
  const ws = tmp("calcite-w4a-batch-");
  const agentDir = tmp("calcite-w4a-agent-");
  const daemon = await startDaemon({ workspace: ws, agentDir, executorFactory: mockFactory() });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await rpc(base, "workspace.create_graph", { graphId: "gb", name: "GB" });
    await rpc(base, "graph.apply", {
      graphId: "gb",
      baseVersion: 1,
      idempotencyKey: "gb-init",
      ops: [
        { op: "instantiate_prefab", uid: "a", prefabId: "builtin:engineer" },
        { op: "instantiate_prefab", uid: "b", prefabId: "builtin:reader" },
        { op: "add_edge", edge: { id: "e", from: "a", to: "b", kind: "required", enabled: true } },
      ],
    });
    const all = await rpc(base, "archive.get_slots_batch", { graphId: "gb" });
    assert.equal(all.status, 200);
    assert.ok(all.body.result.slots.a);
    assert.ok(all.body.result.slots.b);
    assert.equal(all.body.result.slots.a.nodeUid, "a");
    const filtered = await rpc(base, "archive.get_slots_batch", { graphId: "gb", nodeUids: ["a"] });
    assert.deepEqual(Object.keys(filtered.body.result.slots), ["a"]);
    const missing = await rpc(base, "archive.get_slots_batch", { graphId: "nope" });
    assert.equal(missing.status, 404);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W4-2：RunCatalog 内存索引包含新建运行", async () => {
  const ws = tmp("calcite-w4a-index-");
  const agentDir = tmp("calcite-w4a-agent-");
  const daemon = await startDaemon({ workspace: ws, agentDir, executorFactory: mockFactory() });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await rpc(base, "workspace.create_graph", { graphId: "gi", name: "GI" });
    await rpc(base, "graph.apply", {
      graphId: "gi",
      baseVersion: 1,
      idempotencyKey: "gi-init",
      ops: [
        { op: "instantiate_prefab", uid: "s", prefabId: "builtin:source-task" },
        { op: "instantiate_prefab", uid: "k", prefabId: "builtin:sink-artifact" },
        { op: "add_edge", edge: { id: "e", from: "s", to: "k", kind: "required", enabled: true } },
      ],
    });
    const started = await rpc(base, "run.start", { graphId: "gi", branchId: "main" });
    const runId = started.body.result.runId;
    const list = await rpc(base, "run.list", {});
    assert.ok(list.body.result.some((r: any) => r.runId === runId), "内存索引应包含新运行");
    await waitRun(base, runId);
    const list2 = await rpc(base, "run.list", {});
    const item = list2.body.result.find((r: any) => r.runId === runId);
    assert.equal(item.status, "completed");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W4-3 / W20-3：启动把孤立 running 与无闸门 waiting 标为 interrupted", async () => {
  const ws = tmp("calcite-w4a-recon-");
  const agentDir = tmp("calcite-w4a-agent-");
  mkdirSync(join(ws, ".calcite", "graphs", "g", "runs", "run-orphan"), { recursive: true });
  writeFileSync(
    join(ws, ".calcite", "graphs", "g", "runs", "run-orphan", "run.json"),
    JSON.stringify({
      schemaVersion: 2,
      runId: "run-orphan",
      graphId: "g",
      graphVersion: 1,
      branchId: "main",
      goal: { text: "x", source: "user_supplied" },
      status: "running",
      createdAt: Date.now(),
    }),
    "utf8",
  );
  mkdirSync(join(ws, ".calcite", "graphs", "g", "runs", "run-wait"), { recursive: true });
  writeFileSync(
    join(ws, ".calcite", "graphs", "g", "runs", "run-wait", "run.json"),
    JSON.stringify({
      schemaVersion: 2,
      runId: "run-wait",
      graphId: "g",
      graphVersion: 1,
      branchId: "main",
      goal: { text: "x", source: "user_supplied" },
      status: "waiting",
      createdAt: Date.now(),
    }),
    "utf8",
  );
  const daemon = await startDaemon({ workspace: ws, agentDir });
  try {
    // bootstrap 已执行 reconcileOnBoot；直接查列表状态。
    const list = await rpc(`http://127.0.0.1:${daemon.address.port}`, "run.list", {});
    const orphan = list.body.result.find((r: any) => r.runId === "run-orphan");
    const waiting = list.body.result.find((r: any) => r.runId === "run-wait");
    assert.equal(orphan.status, "interrupted");
    // W20-3：无 pending 闸门的 waiting（RPC 暂停/预算挂起）在重启后同样收敛为 interrupted；
    // 有 pending 闸门的 waiting 才会保留（由 wave20-resume-orphan 覆盖）。
    assert.equal(waiting.status, "interrupted");
    assert.ok(typeof waiting.endedAt === "number", "interrupted 必须补 endedAt");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W4-3：system.gc 清理孤立快照与过期 .trash", async () => {
  const ws = tmp("calcite-w4a-gc-");
  const agentDir = tmp("calcite-w4a-agent-");
  const daemon = await startDaemon({ workspace: ws, agentDir, executorFactory: mockFactory() });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    // 活跃快照应保留：构造引用该快照的槽位留档
    const snap = await (daemon.controller as any).d.vcs.captureSnapshot(ws, { runId: "r", nodeUid: "n", phase: "before" });
    const gcSlot = join(ws, ".calcite", "graphs", "gc", "archive", "branches", "main", "slots", "n");
    mkdirSync(join(gcSlot, "entries"), { recursive: true });
    writeFileSync(join(gcSlot, "meta.json"), JSON.stringify({ nodeUid: "n", nextEntry: 2, latestEntry: 1 }), "utf8");
    writeFileSync(join(gcSlot, "entries", "0001.json"), JSON.stringify({ entry: 1, branchId: "main", nodeUid: "n", workspaceSnapAfter: snap }), "utf8");
    const dry = await rpc(base, "system.gc", { dryRun: true });
    assert.equal(dry.status, 200);
    assert.ok(dry.body.result.keptSnapshots >= 1);
    const real = await rpc(base, "system.gc", { maxTrashAgeMs: 0, dryRun: false });
    assert.equal(real.status, 200);
    assert.ok(real.body.result.keptSnapshots >= 1, "活跃快照不得被清");
    // 过期 .trash 目录应被清理
    const trash = join(ws, ".calcite", "graphs", "g", "archive", "branches", "main", "slots", "n", ".trash", "old");
    mkdirSync(trash, { recursive: true });
    writeFileSync(join(trash, "x"), "x", "utf8");
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(trash, old, old);
    const real2 = await rpc(base, "system.gc", { maxTrashAgeMs: 1000, dryRun: false });
    assert.equal(real2.body.result.prunedTrashDirs, 1);
    assert.equal(existsSync(trash), false);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W4-3：Daemon 重启后 answer_gate 唤醒 waiting 运行", async () => {
  const ws = tmp("calcite-w4a-gate-");
  const agentDir = tmp("calcite-w4a-agent-");
  const topology = minimalTopology("gg", "闸门图", [["s", "source"], ["g", "gate"], ["k", "sink"]], [["e1", "s", "g"], ["e2", "g", "k"]]);
  mkdirSync(join(ws, ".calcite", "graphs", "gg"), { recursive: true });
  writeFileSync(join(ws, ".calcite", "graphs", "gg", "graph.json"), JSON.stringify(topology), "utf8");
  mkdirSync(join(ws, ".calcite", "graphs", "gg", "archive", "branches", "main"), { recursive: true });
  const daemon1 = await startDaemon({ workspace: ws, agentDir });
  const base1 = `http://127.0.0.1:${daemon1.address.port}`;
  try {
    const started = await rpc(base1, "run.start", { graphId: "gg", branchId: "main" });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.result.runId;
    // 闸门挂起：等待出现待处理闸门（run.view 在挂起期间仍可能显示 running）
    let pending: any;
    for (let i = 0; i < 150; i++) {
      const r = await rpc(base1, "supervise.pending", {});
      if (r.body.result.length >= 1) { pending = r; break; }
      await new Promise((r2) => setTimeout(r2, 100));
    }
    assert.ok(pending, "应有待处理闸门");
    const gateId = pending.body.result[0].id ?? pending.body.result[0].gateId;
    // W21-3：真实模拟进程重启（不调用 cancel，否则合法取消会清理僵尸闸门并拒绝复活）。
    await daemon1.close("test");
    const daemon2 = await startDaemon({ workspace: ws, agentDir });
    try {
      const base2 = `http://127.0.0.1:${daemon2.address.port}`;
      const pend2 = await rpc(base2, "supervise.pending", {});
      assert.ok(pend2.body.result.length >= 1, "重启后待处理闸门应仍在盘上");
      const gid = pend2.body.result[0].id ?? pend2.body.result[0].gateId ?? gateId;
      const ans2 = await rpc(base2, "supervise.answer_gate", { gateId: gid, action: "approve" });
      assert.equal(ans2.status, 200, JSON.stringify(ans2.body));
      // W21-3：重启后单次应答即可幂等回放裁决并运行至 completed，不再重复弹窗。
      let finalStatus = "unknown";
      for (let i = 0; i < 80; i++) {
        const v = await rpc(base2, "run.view", { runId });
        finalStatus = v.body.result?.status ?? finalStatus;
        if (["completed", "failed", "blocked"].includes(finalStatus)) break;
        await new Promise((r2) => setTimeout(r2, 100));
      }
      assert.equal(finalStatus, "completed", `重启应答闸门后应幂等续跑完成，实际：${finalStatus}`);
      assert.equal(ans2.status, 200, "重启后应答闸门应成功唤醒");
    } finally {
      await (daemon2.controller as any).cancel(runId).catch(() => {});
      await daemon2.close("test");
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W4-3：resumeRun 透明重建（未知/缺失运行不静默）", async () => {
  const ws = tmp("calcite-w4a-resume-");
  const agentDir = tmp("calcite-w4a-agent-");
  const daemon = await startDaemon({ workspace: ws, agentDir });
  try {
    await assert.rejects(() => daemon.controller.resumeRun("run-ghost"), /资源不存在|RESOURCE_NOT_FOUND/);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W4 Stage 4 回归：先 run.list 预热空索引后再 run.start，新运行立即入索引且 sink 产物落入 run.view.artifacts", async () => {
  const ws = tmp("calcite-w4-s4-reg-");
  const agentDir = tmp("calcite-w4-s4-agent-");
  const daemon = await startDaemon({ workspace: ws, agentDir, executorFactory: mockFactory() });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    // 先调用一次 run.list（模拟前端首屏 bootstrap 预热空的内存 runIndex）。
    const before = await rpc(base, "run.list", {});
    assert.deepEqual(before.body.result, []);

    await rpc(base, "workspace.create_graph", { graphId: "gs4", name: "Stage4 回归图" });
    await rpc(base, "graph.apply", {
      graphId: "gs4",
      baseVersion: 1,
      idempotencyKey: "s4-k1",
      ops: [
        { op: "instantiate_prefab", uid: "s", prefabId: "builtin:source-task" },
        { op: "instantiate_prefab", uid: "k", prefabId: "builtin:sink-artifact", overrides: { sink: { outputPath: "artifacts/delivery.md" } } },
        { op: "add_edge", edge: { id: "e", from: "s", to: "k", kind: "required", enabled: true } },
      ],
    });
    const started = await rpc(base, "run.start", {
      graphId: "gs4",
      branchId: "main",
      goal: { text: "stage4 regression", source: "user_supplied" },
    });
    const runId = started.body.result.runId;

    // 紧接着查 run.list，必须立即看到新运行（不能被空 runIndex 静默吞掉）。
    const during = await rpc(base, "run.list", {});
    assert.ok(during.body.result.some((r: any) => r.runId === runId), "新启动的 Run 必须立即写入 runIndex");

    await waitRun(base, runId);
    const viewRes = await rpc(base, "run.view", { runId });
    assert.equal(viewRes.body.result.status, "completed");
    assert.ok(
      viewRes.body.result.artifacts.some((a: any) => a.path === "artifacts/delivery.md" && a.producerNodeUid === "k"),
      "sink 写入的产物必须落入 SlotEntryRecord.artifactRefs 并投影进 run.view.artifacts",
    );
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
