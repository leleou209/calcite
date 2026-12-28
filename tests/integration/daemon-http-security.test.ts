/**
 * Cycle 1 · Track B01 — Daemon HTTP/SSE 安全、写锁并发与 EventHub 隔离回归测试。
 *
 * 覆盖：
 * 1. SSE 跨 kind 票据拒绝（403 ticket_kind_mismatch）与一次性消费防重放；
 * 2. serveFileRange 缺失文件 404 不崩溃、非法 Range 416、合法 Range 206、流读异常容错；
 * 3. serveStatic `%2e%2e` 路径穿越拒绝（403）与符号链接逃逸拦截（403）；
 * 4. GET /api/mounts/:alias/raw/* 与 GET /api/assets/:graphId/* 的 Origin 白名单拦截（403）；
 * 5. /auth/bootstrap、/events/ticket 与 PUT /api/mounts/* 超大体积返回 413；
 * 6. /auth/bootstrap nonce 过期与并发双兑竞态（精确 1 次 200 + 1 次 401）；
 * 7. loadOrCreatePersistentToken 缺失/损坏回落与轮换；
 * 8. WorkspaceWriteLock worktree 幂等双释放与同 key 并发 refcount；
 * 9. DaemonEventHub 回放期 ephemeral 保序缓冲、订阅者异常隔离与断开清零。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeEvent } from "@calcite/contract";
import { createRpcRouterV2 } from "@calcite/rpc";
import {
  CalciteDaemonServer,
  DaemonEventHub,
  MountRegistry,
  WorkspaceWriteLock,
  loadOrCreatePersistentToken,
} from "@calcite/daemon";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 原始 HTTP 请求（不规范化 URL 中的 `/%2e%2e/` 序列，可直测路由解码防线）。 */
function rawHttpRequest(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: { Connection: "close", ...(opts.headers ?? {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

test("Daemon HTTP 安全：SSE 跨 kind 票据 403、Origin 拦截 mounts/assets、Range 416/206/404 与 413 限流", async (t) => {
  const ws = tmp("calcite-http-sec-ws-");
  const uiDir = tmp("calcite-http-sec-ui-");
  const outsideDir = tmp("calcite-http-sec-outside-");
  const mountDir = tmp("calcite-http-sec-mount-");
  t.after(() => {
    for (const d of [ws, uiDir, outsideDir, mountDir]) rmSync(d, { recursive: true, force: true });
  });

  writeFileSync(join(uiDir, "index.html"), "<html><body>OK</body></html>", "utf8");
  writeFileSync(join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE_STATIC_ROOT", "utf8");
  writeFileSync(join(mountDir, "sample.txt"), "0123456789ABCDEF", "utf8");

  // 图谱资产文件
  const assetDir = join(ws, ".calcite", "graphs", "g_sec", "assets");
  mkdirSync(assetDir, { recursive: true });
  writeFileSync(join(assetDir, "note.txt"), "GRAPH_ASSET_BYTES", "utf8");

  // 在 uiDir 内放置指向 outsideDir 的符号链接（如当前权限允许）
  let symlinkCreated = false;
  try {
    symlinkSync(join(outsideDir, "secret.txt"), join(uiDir, "escape-link.txt"), "file");
    symlinkCreated = true;
  } catch {
    /* 非管理员 Windows 环境可能拒绝创建文件符号链接，降级测试目录联接 */
    try {
      symlinkSync(outsideDir, join(uiDir, "escape-dir"), process.platform === "win32" ? "junction" : "dir");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
  }

  const mounts = new MountRegistry(ws);
  mounts.add({ alias: "docs", path: mountDir, access: "readwrite" });

  const hub = new DaemonEventHub();
  const token = "sec-test-token-0123456789abcdef";
  const server = new CalciteDaemonServer({
    workspace: ws,
    router: createRpcRouterV2({ workspaceDir: ws }),
    hub,
    token,
    uiDistDir: uiDir,
    allowFileOrigin: false,
    bootstrapNonceTtlMs: 60,
    getMountRegistry: () => mounts,
    getWorkspaceDir: () => ws,
  });
  const addr = await server.start();
  t.after(() => server.close("test-done"));
  const base = `http://${addr.host}:${addr.port}`;

  // 1) SSE 跨 kind 票据必须返回 403 ticket_kind_mismatch（即使 id 相同）
  const issueTicket = async (kind: string, id: string): Promise<string> => {
    const res = await fetch(`${base}/events/ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify({ kind, id }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { ticket: string };
    return json.ticket;
  };

  const runTicket = await issueTicket("run", "same-id-1");
  const crossGraph = await fetch(`${base}/events/stream?graphId=same-id-1&ticket=${runTicket}`, {
    headers: { Connection: "close" },
  });
  assert.equal(crossGraph.status, 403);
  const crossGraphBody = (await crossGraph.json()) as { error: string };
  assert.equal(crossGraphBody.error, "ticket_kind_mismatch");

  // 同一票据不可二次复用（即使换回正确 kind）
  const replayRes = await fetch(`${base}/events/stream?runId=same-id-1&ticket=${runTicket}`, {
    headers: { Connection: "close" },
  });
  assert.equal(replayRes.status, 403);
  assert.equal(((await replayRes.json()) as { error: string }).error, "invalid_ticket");

  const assistantTicket = await issueTicket("assistant", "th-1");
  const crossTerm = await fetch(`${base}/events/stream?terminalSessionId=th-1&ticket=${assistantTicket}`, {
    headers: { Connection: "close" },
  });
  assert.equal(crossTerm.status, 403);
  assert.equal(((await crossTerm.json()) as { error: string }).error, "ticket_kind_mismatch");

  // 2) serveFileRange：合法 206、非法 Range 416、缺失文件 404 不崩溃
  const rangeOk = await fetch(`${base}/api/mounts/docs/raw/sample.txt`, {
    headers: { Authorization: `Bearer ${token}`, Range: "bytes=0-3", Connection: "close" },
  });
  assert.equal(rangeOk.status, 206);
  assert.equal(await rangeOk.text(), "0123");

  const rangeBad = await fetch(`${base}/api/mounts/docs/raw/sample.txt`, {
    headers: { Authorization: `Bearer ${token}`, Range: "bytes=999-1000", Connection: "close" },
  });
  assert.equal(rangeBad.status, 416);

  const rangeEmpty = await fetch(`${base}/api/mounts/docs/raw/sample.txt`, {
    headers: { Authorization: `Bearer ${token}`, Range: "bytes=-", Connection: "close" },
  });
  assert.equal(rangeEmpty.status, 416);

  const missingFile = await fetch(`${base}/api/mounts/docs/raw/does-not-exist.txt`, {
    headers: { Authorization: `Bearer ${token}`, Connection: "close" },
  });
  assert.equal(missingFile.status, 404);

  // 3) checkOrigin 拦截 mounts & assets 跨源请求，放行同源与无 Origin 请求
  const evilMount = await fetch(`${base}/api/mounts/docs/raw/sample.txt`, {
    headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example", Connection: "close" },
  });
  assert.equal(evilMount.status, 403);

  const evilAsset = await fetch(`${base}/api/assets/g_sec/assets/note.txt`, {
    headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example", Connection: "close" },
  });
  assert.equal(evilAsset.status, 403);

  const okMountOrigin = await fetch(`${base}/api/mounts/docs/raw/sample.txt`, {
    headers: { Authorization: `Bearer ${token}`, Origin: base, Connection: "close" },
  });
  assert.equal(okMountOrigin.status, 200);
  assert.equal(await okMountOrigin.text(), "0123456789ABCDEF");

  const okAssetNoOrigin = await fetch(`${base}/api/assets/g_sec/assets/note.txt`, {
    headers: { Authorization: `Bearer ${token}`, Connection: "close" },
  });
  assert.equal(okAssetNoOrigin.status, 200);
  assert.equal(await okAssetNoOrigin.text(), "GRAPH_ASSET_BYTES");

  // 4) serveStatic `%2e%2e` 穿越拦截与符号链接逃逸拒绝
  for (const badPath of ["/%2e%2e/secret.txt", "/%2e%2e%5csecret.txt", "/assets/%2e%2e/%2e%2e/secret.txt", "/%00index.html"]) {
    const travRes = await rawHttpRequest({ port: addr.port, path: badPath });
    assert.equal(travRes.status, 403, `serveStatic 必须返回 403 拦截穿越路径 ${badPath}，实际 ${travRes.status}`);
    assert.equal(travRes.body.includes("TOP_SECRET"), false);
  }
  if (symlinkCreated) {
    const symPath = await rawHttpRequest({
      port: addr.port,
      path: existsOrDir(join(uiDir, "escape-link.txt")) ? "/escape-link.txt" : "/escape-dir/secret.txt",
    });
    assert.equal(symPath.status, 403, "serveStatic 必须拒绝指向静态根目录外的符号链接");
    assert.equal(symPath.body.includes("TOP_SECRET"), false);
  }

  // 5) 413 Payload Too Large：/auth/bootstrap, /events/ticket, PUT /api/mounts/*
  const over4MiB = "a".repeat(4 * 1024 * 1024 + 128);
  const boot413 = await rawHttpRequest({
    port: addr.port,
    method: "POST",
    path: "/auth/bootstrap",
    headers: { "Content-Type": "application/json" },
    body: over4MiB,
  });
  assert.equal(boot413.status, 413, `/auth/bootstrap 超大载荷应返回 413，实际 ${boot413.status}`);

  const ticket413 = await rawHttpRequest({
    port: addr.port,
    method: "POST",
    path: "/events/ticket",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: over4MiB,
  });
  assert.equal(ticket413.status, 413, `/events/ticket 超大载荷应返回 413，实际 ${ticket413.status}`);

  const over20MiB = Buffer.alloc(20 * 1024 * 1024 + 128, 0x41);
  const upload413 = await rawHttpRequest({
    port: addr.port,
    method: "PUT",
    path: "/api/mounts/docs/raw/huge.bin",
    headers: { Authorization: `Bearer ${token}` },
    body: over20MiB,
  });
  assert.equal(upload413.status, 413, `PUT /api/mounts/* 超 20MiB 应返回 413，实际 ${upload413.status}`);

  // 6) /auth/bootstrap nonce 过期 + 并发双兑竞态
  const expiredNonce = server.issueBootstrapNonce();
  await new Promise((r) => setTimeout(r, 90));
  const expRes = await fetch(`${base}/auth/bootstrap`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Connection: "close" },
    body: JSON.stringify({ nonce: expiredNonce }),
  });
  assert.equal(expRes.status, 401, "过期 bootstrap nonce 必须返回 401");

  const raceNonce = server.issueBootstrapNonce();
  const [rA, rB] = await Promise.all([
    fetch(`${base}/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify({ nonce: raceNonce }),
    }),
    fetch(`${base}/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify({ nonce: raceNonce }),
    }),
  ]);
  const statuses = [rA.status, rB.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 401], "并发双兑同一 bootstrap nonce 只能精确成功一次");

  // 健康检查确认全套攻击后服务器依然存活
  const health = await fetch(`${base}/health`, { headers: { Connection: "close" } });
  assert.equal(health.status, 200);
});

function existsOrDir(p: string): boolean {
  try {
    readFileSync(p);
    return true;
  } catch {
    return false;
  }
}

test("loadOrCreatePersistentToken：缺失生成、有效复用、损坏回落重建与 rotate 轮换", () => {
  const dir = tmp("calcite-token-test-");
  try {
    const t1 = loadOrCreatePersistentToken(dir, false);
    assert.match(t1, /^[a-f0-9]{64}$/);

    // 有效复用
    const t2 = loadOrCreatePersistentToken(dir, false);
    assert.equal(t2, t1);

    // 损坏/短串回落重建
    writeFileSync(join(dir, "daemon.token"), "corrupt-short!", "utf8");
    const t3 = loadOrCreatePersistentToken(dir, false);
    assert.match(t3, /^[a-f0-9]{64}$/);
    assert.notEqual(t3, t1);

    // rotate=true 强制轮换
    const t4 = loadOrCreatePersistentToken(dir, true);
    assert.match(t4, /^[a-f0-9]{64}$/);
    assert.notEqual(t4, t3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkspaceWriteLock：usesWorktree 幂等双释放与同 key 并发 refcount 精确维护", async () => {
  const lock = new WorkspaceWriteLock();

  // 1. 两个并发 worktree 写者持同一 key（queue: true），refcount=2
  const rel1 = await lock.acquire("g1:main", { mode: "write", usesWorktree: true, queue: true });
  const rel2 = await lock.acquire("g1:main", { mode: "write", usesWorktree: true, queue: true });
  assert.deepEqual(lock.activeKeys(), ["g1:main"]);

  // 重复释放 rel1 必须幂等，绝不能误把 rel2 的活跃写者记录或 reservation 扣掉
  rel1();
  rel1();
  assert.deepEqual(lock.activeKeys(), ["g1:main"], "rel1 双释放后 rel2 仍持锁，key 必须保持活跃");

  // 此时不带 queue 的同 key 写申请必须仍然被 P1-30 拒绝（证明 rel2 的 reservation 未被破坏）
  await assert.rejects(
    () => lock.acquire("g1:main", { mode: "write" }),
    /P1-30/,
  );

  // 释放 rel2 后 key 完全清空
  rel2();
  rel2();
  assert.deepEqual(lock.activeKeys(), []);
});

test("DaemonEventHub：回放期 ephemeral 保序缓冲、订阅者异常隔离与退订清零", () => {
  const hub = new DaemonEventHub();
  const seenGood: Array<RuntimeEvent & { ephemeral?: boolean }> = [];

  // 1) 回放期间发布 ephemeral 与 live run 事件：必须严格排在磁盘历史之后，绝不插队
  const unsub1 = hub.subscribeRun(
    "r-order",
    0,
    () => {
      // 模拟磁盘回放过程中并发产生瞬时 delta 与新持久事件
      hub.publishEphemeral("r-order", {
        type: "node_stream_delta",
        nodeId: "n1",
        timestamp: 200,
        data: { delta: "live-chunk" },
      });
      hub.publishRunEvent("r-order", { seq: 3, type: "node_completed", timestamp: 201 });
      return [
        { seq: 1, type: "run_started", timestamp: 100 },
        { seq: 2, type: "node_started", timestamp: 150 },
      ];
    },
    (ev) => seenGood.push(ev as RuntimeEvent & { ephemeral?: boolean }),
  );
  assert.deepEqual(
    seenGood.map((e) => `${e.seq}:${e.type}`),
    ["1:run_started", "2:node_started", "0:node_stream_delta", "3:node_completed"],
    "ephemeral 事件必须缓冲至磁盘历史回放完成后按序排出",
  );

  // 2) 故障订阅者抛异常绝不阻断其余订阅者扇出
  const unsubBadRun = hub.subscribeRun(
    "r-order",
    3,
    () => [],
    () => {
      throw new Error("broken SSE socket");
    },
  );
  const healthyEvents: RuntimeEvent[] = [];
  const unsubHealthy = hub.subscribeRun(
    "r-order",
    3,
    () => [],
    (ev) => healthyEvents.push(ev),
  );

  hub.publishRunEvent("r-order", { seq: 4, type: "node_progress", timestamp: 300 });
  hub.publishEphemeral("r-order", { type: "node_stream_delta", timestamp: 301, data: { delta: "ok" } });
  assert.equal(healthyEvents.length, 2, "坏订阅者抛错不得中断健康订阅者接收 run/ephemeral 帧");

  // 图级 / 助手 / 终端 / 触发器通道同样隔离坏订阅者
  const graphOk: RuntimeEvent[] = [];
  const unsubBadG = hub.subscribeGraph("g-iso", () => { throw new Error("boom-g"); });
  const unsubGoodG = hub.subscribeGraph("g-iso", (ev) => graphOk.push(ev));
  hub.publishGraphEvent("g-iso", { seq: 1, type: "graph_version_bumped", timestamp: 1 });
  assert.equal(graphOk.length, 1);

  const asstOk: Record<string, unknown>[] = [];
  const unsubBadA = hub.subscribeAssistant("th-iso", () => { throw new Error("boom-a"); });
  const unsubGoodA = hub.subscribeAssistant("th-iso", (f) => asstOk.push(f));
  hub.publishAssistantEvent("th-iso", { type: "delta", text: "hi" });
  assert.equal(asstOk.length, 1);

  const termOk: Record<string, unknown>[] = [];
  const unsubBadT = hub.subscribeTerminal("s-iso", () => { throw new Error("boom-t"); });
  const unsubGoodT = hub.subscribeTerminal("s-iso", (f) => termOk.push(f));
  hub.publishTerminalEvent("s-iso", { type: "data", data: "ls" });
  assert.equal(termOk.length, 1);

  // 3) 全部退订后计数严格归零
  unsub1();
  unsubBadRun();
  unsubHealthy();
  unsubBadG();
  unsubGoodG();
  unsubBadA();
  unsubGoodA();
  unsubBadT();
  unsubGoodT();
  assert.equal(hub.runSubscriptionCount(), 0);
  assert.equal(hub.graphSubscriptionCount(), 0);

  // 4) 回放排空期间若 writeFrame 重入触发新事件，while 循环必须全部排空绝不静默丢失
  const reentrantSeen: number[] = [];
  let triggeredReentrant = false;
  const unsubRe = hub.subscribeRun(
    "r-reentrant",
    0,
    () => {
      hub.publishRunEvent("r-reentrant", { seq: 2, type: "node_started", timestamp: 2 });
      return [{ seq: 1, type: "run_started", timestamp: 1 }];
    },
    (ev) => {
      reentrantSeen.push(ev.seq);
      if (ev.seq === 2 && !triggeredReentrant) {
        triggeredReentrant = true;
        hub.publishRunEvent("r-reentrant", { seq: 3, type: "node_completed", timestamp: 3 });
      }
    },
  );
  assert.deepEqual(reentrantSeen, [1, 2, 3], "排空阶段重入写入的事件必须被 while 循环完整排空");
  unsubRe();
  assert.equal(hub.runSubscriptionCount(), 0);
});

/** 通过原始 TCP 套接字发送畸形 Host 头，验证服务端优雅回 400 而不崩溃。 */
function rawTcpRequest(port: number, rawHttp: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host: "127.0.0.1", port }, () => {
      sock.write(rawHttp);
    });
    const chunks: Buffer[] = [];
    sock.on("data", (c: Buffer) => chunks.push(c));
    sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    sock.on("error", reject);
  });
}

test("Cycle 2 Daemon HTTP 安全：null JSON 载荷、畸形 Host、ADS 拦截、/api/assets 符号链接防逃逸、SSE 异常清理与中断 Range 流释放", async (t) => {
  const ws = tmp("calcite-c2-http-ws-");
  const uiDir = tmp("calcite-c2-http-ui-");
  const mountDir = tmp("calcite-c2-http-mount-");
  t.after(() => {
    for (const d of [ws, uiDir, mountDir]) rmSync(d, { recursive: true, force: true });
  });

  writeFileSync(join(uiDir, "index.html"), "<html><body>OK</body></html>", "utf8");
  mkdirSync(join(ws, "assets"), { recursive: true });
  writeFileSync(join(ws, "assets", "legit.txt"), "LEGIT_WORKSPACE_ASSET", "utf8");
  writeFileSync(join(ws, "top-secret.txt"), "WORKSPACE_SECRET_OUTSIDE_ASSETS", "utf8");

  // 大文件用于测试 Range 客户端中途断开时服务端句柄及时销毁
  const bigFile = join(mountDir, "big-stream.bin");
  writeFileSync(bigFile, Buffer.alloc(2 * 1024 * 1024, 0x5a));

  const mounts = new MountRegistry(ws);
  mounts.add({ alias: "docs", path: mountDir, access: "readwrite" });

  const token = "c2-sec-token-0123456789abcdef";
  const server = new CalciteDaemonServer({
    workspace: ws,
    router: createRpcRouterV2({ workspaceDir: ws }),
    token,
    uiDistDir: uiDir,
    allowFileOrigin: false,
    getMountRegistry: () => mounts,
    getWorkspaceDir: () => ws,
    eventsAfter: (runId) => {
      if (runId === "boom-run") throw new Error("disk replay exploded");
      return [];
    },
  });
  const addr = await server.start();
  t.after(() => server.close("c2-test-done"));
  const base = `http://${addr.host}:${addr.port}`;

  // 1) POST /auth/bootstrap 传 null / [] / 原始值 必须返回 400 bad_json，绝不抛 TypeError 崩溃进程
  for (const body of ["null", "[]", '"str"', "123"]) {
    const res = await fetch(`${base}/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Connection: "close" },
      body,
    });
    assert.equal(res.status, 400, `/auth/bootstrap body=${body} 必须回 400`);
    assert.equal(((await res.json()) as { error: string }).error, "bad_json");
  }

  // 2) POST /rpc 与 POST /events/ticket 传 null / [] 必须返回 400 bad_json
  for (const endpoint of ["/rpc", "/events/ticket"]) {
    for (const body of ["null", "[]"]) {
      const res = await fetch(`${base}${endpoint}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Connection: "close",
        },
        body,
      });
      assert.equal(res.status, 400, `${endpoint} body=${body} 必须回 400`);
      assert.equal(((await res.json()) as { error: string }).error, "bad_json");
    }
  }

  // 3) 畸形 Host 头（触发 new URL 异常）必须返回 400 invalid_url 且守护进程存活
  const badHostRaw = await rawTcpRequest(
    addr.port,
    "GET /health HTTP/1.1\r\nHost: 127.0.0.1:notaport\r\nConnection: close\r\n\r\n",
  );
  assert.match(badHostRaw, /^HTTP\/1\.1 400 /);
  assert.match(badHostRaw, /invalid_url/);

  // 4) serveStatic 拦截 Windows ADS 冒号（明文与编码）
  for (const adsPath of ["/index.html::$DATA", "/index.html%3a%3a$DATA"]) {
    const adsRes = await rawHttpRequest({ port: addr.port, path: adsPath });
    assert.equal(adsRes.status, 403, `serveStatic 必须返回 403 拦截 ADS 路径 ${adsPath}`);
  }

  // 5) /api/assets/:graphId/assets/* 符号链接逃逸到 .calcite/daemon.lock（含目录联接与文件符号链接）绝不可返回 200
  const calciteDir = join(ws, ".calcite");
  const lockFile = join(calciteDir, "daemon.lock");
  assert.ok(readFileSync(lockFile, "utf8").includes(token));

  // 目录联接（Windows 非管理员同样可建）
  let dirLinkOk = false;
  try {
    symlinkSync(calciteDir, join(ws, "assets", "calcite-link"), process.platform === "win32" ? "junction" : "dir");
    dirLinkOk = true;
  } catch {
    dirLinkOk = false;
  }
  assert.equal(dirLinkOk, true, "测试环境必须能建立 assets/calcite-link 联接以复现逃逸");

  const escapeDirRes = await fetch(`${base}/api/assets/g_any/assets/calcite-link/daemon.lock`, {
    headers: { Authorization: `Bearer ${token}`, Connection: "close" },
  });
  assert.ok(
    escapeDirRes.status === 403 || escapeDirRes.status === 404,
    `/api/assets 目录联接逃逸到 daemon.lock 必须返回 403/404，实际 ${escapeDirRes.status}`,
  );
  const escapeDirBody = await escapeDirRes.text();
  assert.equal(escapeDirBody.includes(token), false, "绝不可泄露 daemon.lock 中的鉴权 token");

  // 文件符号链接（若系统权限允许则一并验证）
  try {
    symlinkSync(lockFile, join(ws, "assets", "lock-file-link.txt"), "file");
    const escapeFileRes = await fetch(`${base}/api/assets/g_any/assets/lock-file-link.txt`, {
      headers: { Authorization: `Bearer ${token}`, Connection: "close" },
    });
    assert.ok(
      escapeFileRes.status === 403 || escapeFileRes.status === 404,
      `/api/assets 文件符号链接逃逸必须返回 403/404，实际 ${escapeFileRes.status}`,
    );
    assert.equal((await escapeFileRes.text()).includes(token), false);
  } catch {
    /* 非管理员 Windows 环境可能拒绝创建文件符号链接，已由目录联接覆盖 */
  }

  // 合法 workspace/assets 内普通文件仍正常放行 200
  const legitRes = await fetch(`${base}/api/assets/g_any/assets/legit.txt`, {
    headers: { Authorization: `Bearer ${token}`, Connection: "close" },
  });
  assert.equal(legitRes.status, 200);
  assert.equal(await legitRes.text(), "LEGIT_WORKSPACE_ASSET");

  // 6) SSE 订阅阶段 eventsAfter 抛错：优雅结束响应并清理心跳，不崩溃守护进程
  const boomSse = await fetch(`${base}/events/stream?runId=boom-run`, {
    headers: { Authorization: `Bearer ${token}`, Connection: "close" },
  });
  assert.equal(boomSse.status, 200);
  await boomSse.text(); // 响应应立即结束而非挂死

  // 7) 中途断开的 Range 流清理：客户端收到首包即销毁连接，服务端释放文件句柄且健康存活
  await new Promise<void>((resolveAbort, rejectAbort) => {
    const req = httpRequest(
      {
        host: addr.host,
        port: addr.port,
        method: "GET",
        path: "/api/mounts/docs/raw/big-stream.bin",
        headers: {
          Authorization: `Bearer ${token}`,
          Range: "bytes=0-2097151",
          Connection: "close",
        },
      },
      (res) => {
        assert.equal(res.statusCode, 206);
        res.once("data", () => {
          req.destroy();
          resolveAbort();
        });
      },
    );
    req.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ECONNRESET") resolveAbort();
      else rejectAbort(err);
    });
    req.end();
  });
  // 给事件循环短暂时间触发 res close -> stream.destroy()，验证文件可正常删除（无 FD 泄漏）
  await new Promise((r) => setTimeout(r, 80));
  rmSync(bigFile, { force: true });

  // 所有攻击与异常后守护进程必须仍然 200 存活
  const health = await fetch(`${base}/health`, { headers: { Connection: "close" } });
  assert.equal(health.status, 200);
});

test("Daemon HTML 沙箱预览端点：路径票据加载相对资源/ESM/Origin:null、草稿实时渲染与越界/敏感文件拦截", async (t) => {
  const ws = tmp("calcite-html-preview-ws-");
  const outsideDir = tmp("calcite-html-preview-out-");
  t.after(() => {
    for (const d of [ws, outsideDir]) rmSync(d, { recursive: true, force: true });
  });

  mkdirSync(join(ws, "game"), { recursive: true });
  mkdirSync(join(ws, ".git"), { recursive: true });
  writeFileSync(join(ws, "game", "index.html"), "<!doctype html><html><head><title>G</title></head><body><script type=\"module\" src=\"./main.mjs\"></script></body></html>", "utf8");
  writeFileSync(join(ws, "game", "main.mjs"), "export const OK = 42;\n", "utf8");
  writeFileSync(join(ws, "game", "engine.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  writeFileSync(join(ws, ".env"), "SECRET_KEY=top-secret-env\n", "utf8");
  writeFileSync(join(ws, "game", ".env.local"), "SECRET_LOCAL=top-secret-local\n", "utf8");
  writeFileSync(join(ws, ".git", "config"), "[core]\n", "utf8");
  writeFileSync(join(outsideDir, "outside.txt"), "OUTSIDE_SECRET", "utf8");

  const mounts = new MountRegistry(ws);
  const token = "html-preview-token-0123456789abcd";
  const server = new CalciteDaemonServer({
    workspace: ws,
    router: createRpcRouterV2({ workspaceDir: ws }),
    token,
    allowFileOrigin: false,
    getMountRegistry: () => mounts,
    getWorkspaceDir: () => ws,
  });
  const addr = await server.start();
  t.after(() => server.close("test-done"));
  const base = `http://${addr.host}:${addr.port}`;

  // 1) 签发 preview 作用域只读票据（至少 30 分钟有效期）
  const ticketRes = await fetch(`${base}/api/media/ticket?scope=preview`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Connection: "close" },
  });
  assert.equal(ticketRes.status, 200);
  const ticketJson = (await ticketRes.json()) as { ticket: string; ttlMs: number };
  assert.ok(ticketJson.ticket.length >= 32);
  assert.ok(ticketJson.ttlMs >= 30 * 60_000, `preview ticket TTL 应 >= 30 分钟，实际 ${ticketJson.ttlMs}`);

  // 2) 未带 shim 时返回原始字节；带 ?shim=1 时保留 <!doctype html> 首位并注入运行时垫片
  const rawHtmlRes = await fetch(`${base}/api/mounts/workspace/preview/${ticketJson.ticket}/game/index.html`, {
    headers: { Connection: "close" },
  });
  assert.equal(rawHtmlRes.status, 200);
  assert.equal(rawHtmlRes.headers.get("access-control-allow-origin"), "*");
  assert.match(rawHtmlRes.headers.get("content-security-policy") ?? "", /frame-ancestors/);
  assert.equal(rawHtmlRes.headers.get("x-frame-options"), null);
  const rawHtml = await rawHtmlRes.text();
  assert.equal(rawHtml.includes("data-calcite-preview-shim"), false);

  const shimHtmlRes = await fetch(`${base}/api/mounts/workspace/preview/${ticketJson.ticket}/game/index.html?shim=1`, {
    headers: { Connection: "close" },
  });
  assert.equal(shimHtmlRes.status, 200);
  const shimHtml = await shimHtmlRes.text();
  assert.ok(shimHtml.startsWith("<!doctype html>"), "注入 shim 后必须保留 <!doctype html> 防止进入 Quirks Mode");
  assert.ok(shimHtml.includes("data-calcite-preview-shim"), "应注入 storage/error 沙箱垫片");

  // 3) 沙箱不透明 Origin: null 读取相对 ES 模块与 WASM 正常 200，OPTIONS 预检 204
  const esmRes = await fetch(`${base}/api/mounts/workspace/preview/${ticketJson.ticket}/game/main.mjs`, {
    headers: { Origin: "null", Connection: "close" },
  });
  assert.equal(esmRes.status, 200);
  assert.match(esmRes.headers.get("content-type") ?? "", /text\/javascript/i);
  assert.equal(esmRes.headers.get("access-control-allow-origin"), "*");
  assert.equal(await esmRes.text(), "export const OK = 42;\n");

  const wasmRes = await fetch(`${base}/api/mounts/workspace/preview/${ticketJson.ticket}/game/engine.wasm`, {
    headers: { Origin: "null", Connection: "close" },
  });
  assert.equal(wasmRes.status, 200);
  assert.equal(wasmRes.headers.get("content-type"), "application/wasm");

  const optRes = await rawHttpRequest({
    port: addr.port,
    method: "OPTIONS",
    path: `/api/mounts/workspace/preview/${ticketJson.ticket}/game/main.mjs`,
    headers: { Origin: "null" },
  });
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers["access-control-allow-origin"], "*");

  // 4) 安全防线：无效票据 401、恶意 Origin 403、敏感文件 (.env/.calcite/.git) & 穿越路径拦截
  const badTicketRes = await fetch(`${base}/api/mounts/workspace/preview/deadbeef00000000/game/index.html`, {
    headers: { Connection: "close" },
  });
  assert.equal(badTicketRes.status, 401);

  const evilOriginRes = await fetch(`${base}/api/mounts/workspace/preview/${ticketJson.ticket}/game/index.html`, {
    headers: { Origin: "https://evil.example", Connection: "close" },
  });
  assert.equal(evilOriginRes.status, 403);

  for (const blockedPath of [
    `.env`,
    `game/.env.local`,
    `.calcite/daemon.lock`,
    `.git/config`,
    `%2e%2e/outside.txt`,
  ]) {
    const blockedRes = await rawHttpRequest({
      port: addr.port,
      path: `/api/mounts/workspace/preview/${ticketJson.ticket}/${blockedPath}`,
    });
    assert.ok(
      blockedRes.status === 400 || blockedRes.status === 403,
      `预览端点必须拒绝受保护/穿越路径 ${blockedPath}，实际 ${blockedRes.status}`,
    );
    assert.equal(blockedRes.body.includes("top-secret"), false);
    assert.equal(blockedRes.body.includes("OUTSIDE_SECRET"), false);
  }

  // 5) 未保存草稿端点：需 Bearer 鉴权，草稿仅对匹配路径生效且支持 ?shim=1
  const draftUnauth = await fetch(`${base}/api/mounts/workspace/preview-draft`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Connection: "close" },
    body: JSON.stringify({ path: "game/index.html", content: "<h1>Unauth</h1>" }),
  });
  assert.equal(draftUnauth.status, 401);

  const draftRes = await fetch(`${base}/api/mounts/workspace/preview-draft`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Connection: "close" },
    body: JSON.stringify({ path: "game/index.html", content: "<!doctype html><html><head></head><body><h1>LIVE_DRAFT_V2</h1></body></html>" }),
  });
  assert.equal(draftRes.status, 200);
  const { draftId } = (await draftRes.json()) as { draftId: string };
  assert.ok(draftId.length >= 16);

  const liveDraftHtml = await fetch(
    `${base}/api/mounts/workspace/preview/${ticketJson.ticket}/game/index.html?shim=1&draft=${draftId}`,
    { headers: { Connection: "close" } },
  );
  assert.equal(liveDraftHtml.status, 200);
  const liveDraftText = await liveDraftHtml.text();
  assert.ok(liveDraftText.includes("LIVE_DRAFT_V2"));
  assert.ok(liveDraftText.includes("data-calcite-preview-shim"));

  // 路径不匹配时绝不回显其他文件的草稿
  const wrongPathRes = await fetch(
    `${base}/api/mounts/workspace/preview/${ticketJson.ticket}/game/main.mjs?draft=${draftId}`,
    { headers: { Connection: "close" } },
  );
  assert.equal(wrongPathRes.status, 200);
  assert.equal(await wrongPathRes.text(), "export const OK = 42;\n");
});
