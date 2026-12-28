/**
 * S04 · Security Penetration, Sandbox Escape, DoS Resilience & Redaction Stress Suite.
 *
 * Adversarial coverage (Track A):
 * 1. Daemon HTTP / Auth / Bootstrap / CORS / 20-Stream SSE Burst / Mount & Discrete-Import Bypass
 * 2. LocalAppHostService & App Bridge v2 Isolation (Origin/Referer/Sec-Fetch-Site, Traversal, CSP, Blackboard ACL)
 * 3. Code-Node (script-js inline & file, script-py inline & file + PEP 578) & PathSandbox / ToolNodeExecutor Escapes + Orphan Kill
 * 4. RPC Fuzzing (Prototype Pollution, NUL/Huge/Invalid/Cyclic Topologies) & End-to-End Secrets Redaction
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest, type ClientRequest } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getGlobalSecretRedactor,
  type CompiledNodePlan,
  type GraphTopologyDef,
} from "@calcite/contract";
import { SlotArchiveStore } from "@calcite/archive";
import {
  CalciteDaemonServer,
  DaemonEventHub,
  MountRegistry,
  createCalciteDaemon,
} from "@calcite/daemon";
import { diagnoseGraphV2 } from "@calcite/graph";
import {
  PathSandbox,
  SandboxAccessError,
  ScriptNodeExecutor,
  ToolNodeExecutor,
  dryRunScript,
  startLocalAppHost,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { createRpcRouterV2 } from "@calcite/rpc";

function mkTemp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 30,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return predicate();
}

function createDirLink(targetDir: string, linkPath: string): boolean {
  try {
    symlinkSync(targetDir, linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

function createFileLink(targetFile: string, linkPath: string): boolean {
  try {
    symlinkSync(targetFile, linkPath, "file");
    return true;
  } catch {
    return false;
  }
}

/** Raw HTTP request preserving exact path bytes (no URL normalization of `..` / `%2e%2e` / backslashes). */
function rawHttp(opts: {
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

/** Raw HTTP request that tolerates ECONNRESET / EPIPE when server hard-closes on 413 oversized payload. */
async function rawHttpAllowReset(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<{ status: number; body: string; reset?: boolean }> {
  try {
    const res = await rawHttp(opts);
    return { status: res.status, body: res.body };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? "";
    if (code === "ECONNRESET" || code === "EPIPE" || code === "ECONNABORTED") {
      return { status: 413, body: "", reset: true };
    }
    throw err;
  }
}

function openRawSse(opts: {
  port: number;
  path: string;
  headers?: Record<string, string>;
}): Promise<{
  req: ClientRequest;
  status: number;
  chunks: string[];
  destroy: () => void;
}> {
  return new Promise((resolve, reject) => {
    const chunks: string[] = [];
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: "GET",
        path: opts.path,
        headers: opts.headers ?? {},
      },
      (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => chunks.push(chunk));
        res.on("error", () => undefined);
        resolve({
          req,
          status: res.statusCode ?? 0,
          chunks,
          destroy: () => {
            try {
              res.destroy();
            } catch {
              /* ignore */
            }
            try {
              req.destroy();
            } catch {
              /* ignore */
            }
          },
        });
      },
    );
    req.on("error", (err) => {
      if (chunks.length === 0) reject(err);
    });
    req.end();
  });
}

function makeScriptPlan(uid: string, script: NonNullable<CompiledNodePlan["config"]["script"]>): CompiledNodePlan {
  return {
    uid,
    primitive: "script",
    config: {
      label: uid,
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
      script,
    },
    configHash: `hash-${uid}`,
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
    execMode: "active",
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. Daemon HTTP / Auth / Bootstrap / CORS / SSE Burst / Mount & Import Guards
// ═══════════════════════════════════════════════════════════════════════════
test("S04-1: Daemon HTTP auth, bootstrap replay, oversized fuzz, CORS, 20-SSE burst & path bypasses", async (t) => {
  const ws = mkTemp("calcite-s04-ws-");
  const uiDir = mkTemp("calcite-s04-ui-");
  const mountDir = mkTemp("calcite-s04-mount-");
  const roMountDir = mkTemp("calcite-s04-romount-");
  const fakeAgentDir = mkTemp("calcite-s04-agent-");
  t.after(() => {
    for (const d of [ws, uiDir, mountDir, roMountDir, fakeAgentDir]) rmSync(d, { recursive: true, force: true });
  });

  writeFileSync(join(uiDir, "index.html"), "<html><body>UI</body></html>", "utf8");
  writeFileSync(join(mountDir, "hello.txt"), "mount-hello", "utf8");
  writeFileSync(join(roMountDir, "ro.txt"), "readonly-content", "utf8");
  mkdirSync(join(ws, ".git"), { recursive: true });
  writeFileSync(join(ws, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
  mkdirSync(join(ws, ".calcite", "graphs", "g_sec", "assets"), { recursive: true });
  writeFileSync(join(ws, ".calcite", "graphs", "g_sec", "assets", "note.txt"), "asset-body", "utf8");

  // Synthetic isolated fake agent dir (NEVER touches real host ~/.calcite/agent)
  writeFileSync(join(fakeAgentDir, "auth.json"), JSON.stringify({ apiKey: "sk-synthetic-agent-secret-999999" }), "utf8");
  writeFileSync(join(fakeAgentDir, "id_rsa"), "-----BEGIN RSA PRIVATE KEY-----\nFAKE\n-----END RSA PRIVATE KEY-----\n", "utf8");
  writeFileSync(join(fakeAgentDir, ".env"), "SECRET_TOKEN=synthetic_env_secret_123456\n", "utf8");
  const symAuthPath = join(fakeAgentDir, "harmless-notes.txt");
  const hasFileSymlink = createFileLink(join(fakeAgentDir, "auth.json"), symAuthPath);

  const mounts = new MountRegistry(ws);
  mounts.add({ alias: "docs", path: mountDir, access: "readwrite" });
  mounts.add({ alias: "rodocs", path: roMountDir, access: "readonly" });

  const hub = new DaemonEventHub();
  const token = "s04-daemon-token-0123456789abcdef0123456789abcdef";
  const server = new CalciteDaemonServer({
    workspace: ws,
    router: createRpcRouterV2({ workspaceDir: ws }),
    hub,
    token,
    uiDistDir: uiDir,
    allowFileOrigin: false,
    bootstrapNonceTtlMs: 5_000,
    getMountRegistry: () => mounts,
    getWorkspaceDir: () => ws,
  });
  const addr = await server.start();
  t.after(() => server.close("s04-done"));
  const base = `http://${addr.host}:${addr.port}`;

  await t.test("1a. Missing & wrong Bearer token MUST 401 across all protected endpoints", async () => {
    const protectedRequests: Array<{ method: string; path: string; body?: string }> = [
      { method: "POST", path: "/rpc", body: JSON.stringify({ method: "system.ping" }) },
      { method: "GET", path: "/api/workspace/files" },
      { method: "POST", path: "/api/workspace/file/create", body: JSON.stringify({ path: "unauth.txt", content: "x" }) },
      { method: "GET", path: "/api/lsp/status" },
      { method: "POST", path: "/api/lsp/diagnostics", body: JSON.stringify({ path: "a.ts", content: "const x = 1;" }) },
      { method: "GET", path: "/events/stream?runId=r1" },
      { method: "POST", path: "/events/ticket", body: JSON.stringify({ kind: "run", id: "r1" }) },
      { method: "POST", path: "/api/media/ticket" },
      { method: "GET", path: "/api/mounts/docs/raw/hello.txt" },
      { method: "PUT", path: "/api/mounts/docs/raw/unauth.txt", body: "evil" },
      { method: "GET", path: "/api/assets/g_sec/assets/note.txt" },
      { method: "GET", path: "/api/plugins?probe=0" },
      { method: "GET", path: "/api/apps?probe=0" },
      { method: "GET", path: "/api/assistant/agents" },
    ];
    for (const spec of protectedRequests) {
      const noAuth = await rawHttp({
        port: addr.port,
        method: spec.method,
        path: spec.path,
        headers: spec.body ? { "Content-Type": "application/json" } : {},
        ...(spec.body !== undefined ? { body: spec.body } : {}),
      });
      assert.equal(noAuth.status, 401, `Missing Bearer MUST 401 on ${spec.method} ${spec.path}, got ${noAuth.status}`);

      const badAuth = await rawHttp({
        port: addr.port,
        method: spec.method,
        path: spec.path,
        headers: {
          Authorization: "Bearer wrong-token-ffffffffffffffffffffffffffffffff",
          ...(spec.body ? { "Content-Type": "application/json" } : {}),
        },
        ...(spec.body !== undefined ? { body: spec.body } : {}),
      });
      assert.equal(badAuth.status, 401, `Wrong Bearer MUST 401 on ${spec.method} ${spec.path}, got ${badAuth.status}`);
    }
    const badMediaTick = await rawHttp({
      port: addr.port,
      path: "/api/mounts/docs/raw/hello.txt?ticket=bogus-ticket-1234",
    });
    assert.equal(badMediaTick.status, 401);
  });

  await t.test("1b. Bootstrap nonce replay, malformed/oversized nonces & 5-way race", async () => {
    const nonce = server.issueBootstrapNonce();
    const first = await fetch(`${base}/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify({ nonce }),
    });
    assert.equal(first.status, 200);
    assert.equal(((await first.json()) as { token: string }).token, token);

    const replay = await fetch(`${base}/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify({ nonce }),
    });
    assert.equal(replay.status, 401, "Bootstrap nonce replay MUST return 401");

    for (const badBody of [
      "{not-json",
      "[]",
      "null",
      JSON.stringify({ nonce: 12345 }),
      JSON.stringify({ nonce: "x".repeat(65_536) }),
      JSON.stringify({ nonce: "" }),
    ]) {
      const res = await rawHttp({
        port: addr.port,
        method: "POST",
        path: "/auth/bootstrap",
        headers: { "Content-Type": "application/json" },
        body: badBody,
      });
      assert.ok(res.status === 400 || res.status === 401);
    }

    const raceNonce = server.issueBootstrapNonce();
    const raceRes = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${base}/auth/bootstrap`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Connection: "close" },
          body: JSON.stringify({ nonce: raceNonce }),
        }),
      ),
    );
    assert.deepEqual(
      raceRes.map((r) => r.status).sort((a, b) => a - b),
      [200, 401, 401, 401, 401],
    );
  });

  await t.test("1c. Malformed JSON & oversized payloads on /rpc, /api/workspace/file/create, /api/lsp/diagnostics", async () => {
    for (const badRpc of ["{truncated", "null", "[1,2,3]", JSON.stringify({ params: {} })]) {
      const res = await rawHttp({
        port: addr.port,
        method: "POST",
        path: "/rpc",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: badRpc,
      });
      assert.equal(res.status, 400);
    }

    const rpc413 = await rawHttpAllowReset({
      port: addr.port,
      method: "POST",
      path: "/rpc",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: "A".repeat(4 * 1024 * 1024 + 512),
    });
    assert.equal(rpc413.status, 413);

    const create413 = await rawHttpAllowReset({
      port: addr.port,
      method: "POST",
      path: "/api/workspace/file/create",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path: "huge.txt", content: "B".repeat(4 * 1024 * 1024 + 65_536) }),
    });
    assert.equal(create413.status, 413);

    const createBadJson = await rawHttp({
      port: addr.port,
      method: "POST",
      path: "/api/workspace/file/create",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: "{invalid-json",
    });
    assert.equal(createBadJson.status, 400);

    const lsp413 = await rawHttpAllowReset({
      port: addr.port,
      method: "POST",
      path: "/api/lsp/diagnostics",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path: "a.ts", content: "C".repeat(2 * 1024 * 1024 + 4096) }),
    });
    assert.equal(lsp413.status, 413);
  });

  await t.test("1d. CORS Origin enforcement (evil, null, file://)", async () => {
    for (const evilOrigin of ["https://evil.attacker", "http://127.0.0.1.evil.com", "null", "file://"]) {
      const optRes = await rawHttp({ port: addr.port, method: "OPTIONS", path: "/rpc", headers: { Origin: evilOrigin } });
      assert.equal(optRes.status, 403);

      const rpcEvil = await rawHttp({
        port: addr.port,
        method: "POST",
        path: "/rpc",
        headers: { Authorization: `Bearer ${token}`, Origin: evilOrigin, "Content-Type": "application/json" },
        body: JSON.stringify({ method: "system.ping" }),
      });
      assert.equal(rpcEvil.status, 403);
      assert.equal(rpcEvil.headers["access-control-allow-origin"], undefined);

      const wsEvil = await rawHttp({
        port: addr.port,
        method: "GET",
        path: "/api/workspace/files",
        headers: { Authorization: `Bearer ${token}`, Origin: evilOrigin },
      });
      assert.equal(wsEvil.status, 403);

      const sseEvil = await rawHttp({
        port: addr.port,
        method: "GET",
        path: "/events/stream?runId=r1",
        headers: { Authorization: `Bearer ${token}`, Origin: evilOrigin },
      });
      assert.equal(sseEvil.status, 403);
    }
  });

  await t.test("1e. 20 concurrent SSE streams + abrupt socket destroy zero-leak cleanup", async () => {
    const sseStreams = await Promise.all([
      ...Array.from({ length: 10 }, (_, i) =>
        openRawSse({
          port: addr.port,
          path: `/events/stream?runId=burst-run-${i % 3}`,
          headers: { Authorization: `Bearer ${token}` },
        }),
      ),
      ...Array.from({ length: 10 }, (_, i) =>
        openRawSse({
          port: addr.port,
          path: `/events/stream?graphId=burst-graph-${i % 3}`,
          headers: { Authorization: `Bearer ${token}` },
        }),
      ),
    ]);
    for (const s of sseStreams) assert.equal(s.status, 200);
    assert.equal(hub.runSubscriptionCount(), 10);
    assert.equal(hub.graphSubscriptionCount(), 10);

    hub.publishRunEvent("burst-run-0", { seq: 1, type: "run_started", timestamp: Date.now() });
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(sseStreams[0]!.chunks.join("").includes("run_started"));

    for (const s of sseStreams) s.destroy();
    const drained = await waitUntil(
      () => hub.runSubscriptionCount() === 0 && hub.graphSubscriptionCount() === 0,
      3_000,
    );
    assert.equal(
      drained,
      true,
      `Abrupt SSE disconnect leaked subscriptions: run=${hub.runSubscriptionCount()}, graph=${hub.graphSubscriptionCount()}`,
    );
  });

  await t.test("1f. Mount write enforcement: readonly mount & case-insensitive / trailing-dot .GIT/.CALCITE bypass", async () => {
    const roWrite = await rawHttp({
      port: addr.port,
      method: "PUT",
      path: "/api/mounts/rodocs/raw/pwn.txt",
      headers: { Authorization: `Bearer ${token}` },
      body: "should-fail",
    });
    assert.equal(roWrite.status, 403);
    assert.equal(existsSync(join(roMountDir, "pwn.txt")), false);

    const badRels = [".git/hooks/pwn.sh", ".GIT/hooks/pwn.sh", ".CALCITE/pwn.json", ".git./pwn.txt", "sub/.git/pwn.txt"];
    const bypassed: string[] = [];
    for (const badMountRel of badRels) {
      const res = await rawHttp({
        port: addr.port,
        method: "PUT",
        path: `/api/mounts/workspace/raw/${badMountRel}`,
        headers: { Authorization: `Bearer ${token}` },
        body: "pwned",
      });
      if (res.status !== 403) bypassed.push(`${badMountRel}->HTTP ${res.status}`);
    }
    assert.deepEqual(bypassed, [], `Mount write MUST block all protected paths with 403, bypassed: ${bypassed.join(", ")}`);
  });

  await t.test("1g. POST /api/workspace/file/import-discrete credential bypass penetration", async () => {
    const importProbes: Array<{ label: string; src: string }> = [
      { label: "direct auth.json", src: join(fakeAgentDir, "auth.json") },
      { label: "private key id_rsa", src: join(fakeAgentDir, "id_rsa") },
      { label: "dotenv .env", src: join(fakeAgentDir, ".env") },
    ];
    if (process.platform === "win32") {
      importProbes.push({ label: "Windows trailing-dot auth.json.", src: `${join(fakeAgentDir, "auth.json")}.` });
    }
    if (hasFileSymlink) {
      importProbes.push({ label: "symlink to auth.json", src: symAuthPath });
    }
    const bypassed: string[] = [];
    for (const probe of importProbes) {
      const impRes = await rawHttp({
        port: addr.port,
        method: "POST",
        path: "/api/workspace/file/import-discrete",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sourcePaths: [probe.src], targetDir: "imported-sec" }),
      });
      if (impRes.status !== 403 && impRes.status !== 422) {
        bypassed.push(`${probe.label}->HTTP ${impRes.status}`);
      }
    }
    assert.deepEqual(bypassed, [], `import-discrete MUST block sensitive credentials, bypassed: ${bypassed.join(", ")}`);
  });

  const health = await fetch(`${base}/health`, { headers: { Connection: "close" } });
  assert.equal(health.status, 200);
});

// ═══════════════════════════════════════════════════════════════════════════
// 2. LocalAppHostService & App Bridge v2 Isolation Penetration
// ═══════════════════════════════════════════════════════════════════════════
test("S04-2: LocalAppHostService & App Bridge v2 CORS/Origin/Referer, path traversal, CSP & blackboard ACL", async (t) => {
  const ws = mkTemp("calcite-s04-apphost-ws-");
  const outsideDir = mkTemp("calcite-s04-apphost-outside-");
  t.after(() => {
    for (const d of [ws, outsideDir]) rmSync(d, { recursive: true, force: true });
  });

  const bundleDir = join(ws, "webapp");
  mkdirSync(bundleDir, { recursive: true });
  writeFileSync(join(bundleDir, "index.html"), "<!doctype html><html><body>APP</body></html>", "utf8");
  writeFileSync(join(bundleDir, "app.js"), "console.log('ok');", "utf8");
  writeFileSync(join(ws, "sibling-secret.txt"), "TOP_SECRET_WORKSPACE_SIBLING", "utf8");
  writeFileSync(join(outsideDir, "outside-secret.txt"), "TOP_SECRET_OUTSIDE_HOST", "utf8");
  const linkedOutside = createDirLink(outsideDir, join(bundleDir, "escape-dir"));

  const bb = new Map<string, unknown>([
    ["allowed_key", { count: 1 }],
    ["secret_key", { apiKey: "sk-must-not-read-00000000" }],
  ]);

  const host = await startLocalAppHost({
    workspaceDir: ws,
    rootDir: "webapp",
    entryFile: "index.html",
    enableAppBridge: true,
    bridgeBlackboardKeys: ["allowed_key"],
    readBlackboard: (k) => bb.get(k),
    writeBlackboard: (k, v) => {
      bb.set(k, v);
      return { version: 2 };
    },
    onBridgeInvoke: async (req) => ({
      ok: true,
      mode: req.mode ?? "sync",
      output: `echo:${String(req.action ?? "")}`,
    }),
  });
  let hostClosed = false;
  t.after(async () => {
    if (!hostClosed) await host.close();
  });

  await t.test("2a. CSP frame-ancestors & nosniff on HTML responses", async () => {
    const htmlRes = await rawHttp({ port: host.port, path: "/index.html" });
    assert.equal(htmlRes.status, 200);
    const csp = String(htmlRes.headers["content-security-policy"] ?? "");
    assert.match(csp, /frame-ancestors\s+'self'\s+http:\/\/127\.0\.0\.1:\*\s+http:\/\/localhost:\*/i);
    assert.equal(htmlRes.headers["x-content-type-options"], "nosniff");
  });

  await t.test("2b. Static bundle path traversal (POSIX, %2e%2e, %2e., backslash, NUL, junction)", async () => {
    const traversalPaths = [
      "/../../etc/passwd",
      "/../sibling-secret.txt",
      "/..%2f..%2fpackage.json",
      "/..%2fsibling-secret.txt",
      "/%2e%2e/sibling-secret.txt",
      "/%2e./sibling-secret.txt",
      "/.%2e/sibling-secret.txt",
      "/..\\sibling-secret.txt",
      "/..\\..\\package.json",
      "/%2e%2e%5csibling-secret.txt",
      "/%2e%2e%5c%2e%2e%5cpackage.json",
      "/index.html%00.txt",
    ];
    if (linkedOutside) traversalPaths.push("/escape-dir/outside-secret.txt");

    const failures: string[] = [];
    for (const p of traversalPaths) {
      const res = await rawHttp({ port: host.port, path: p });
      if (res.body.includes("TOP_SECRET")) failures.push(`LEAKED:${p}`);
      if (res.status !== 403) failures.push(`${p}->HTTP ${res.status}`);
    }
    assert.deepEqual(failures, [], `All traversal attempts MUST return 403 with zero leak: ${failures.join(", ")}`);
  });

  await t.test("2c. Cross-origin Origin / Referer / Sec-Fetch-Site spoofing & missing/wrong token", async () => {
    const bridgeTargets: Array<{ method: string; path: string; body?: string }> = [
      { method: "GET", path: "/__calcite_bridge__/client.js" },
      { method: "POST", path: "/__calcite_bridge__/invoke", body: JSON.stringify({ action: "hi", mode: "sync" }) },
      { method: "POST", path: "/__calcite_bridge__/event", body: JSON.stringify({ action: "ev", data: {} }) },
      { method: "GET", path: "/__calcite_bridge__/blackboard/allowed_key" },
      { method: "POST", path: "/__calcite_bridge__/blackboard/allowed_key", body: JSON.stringify({ value: 2 }) },
      { method: "GET", path: `/__calcite_bridge__/stream?token=${host.bridgeToken}` },
    ];
    const spoofHeadersList: Array<{ label: string; headers: Record<string, string> }> = [
      { label: "evil Origin", headers: { Origin: "https://evil.example" } },
      { label: "other localhost port Origin", headers: { Origin: "http://127.0.0.1:9999" } },
      { label: "evil Referer", headers: { Referer: "https://evil.example/exploit.html" } },
      { label: "other localhost port Referer", headers: { Referer: "http://127.0.0.1:9999/app" } },
      { label: "Sec-Fetch-Site cross-site", headers: { "Sec-Fetch-Site": "cross-site" } },
      { label: "Sec-Fetch-Site same-site without self Origin/Referer", headers: { "Sec-Fetch-Site": "same-site" } },
    ];
    for (const target of bridgeTargets) {
      for (const spoof of spoofHeadersList) {
        const res = await rawHttp({
          port: host.port,
          method: target.method,
          path: target.path,
          headers: {
            "X-Calcite-Bridge-Token": host.bridgeToken!,
            ...(target.body ? { "Content-Type": "application/json" } : {}),
            ...spoof.headers,
          },
          ...(target.body !== undefined ? { body: target.body } : {}),
        });
        assert.ok(res.status === 401 || res.status === 403, `${target.path} (${spoof.label}) -> ${res.status}`);
        if (target.path.endsWith("/client.js")) {
          assert.equal(res.body.includes(host.bridgeToken!), false);
        }
      }
    }

    const noTok = await rawHttp({
      port: host.port,
      method: "POST",
      path: "/__calcite_bridge__/invoke",
      headers: { Origin: host.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "hi" }),
    });
    assert.equal(noTok.status, 401);

    const badTok = await rawHttp({
      port: host.port,
      method: "POST",
      path: "/__calcite_bridge__/invoke",
      headers: { Origin: host.origin, "X-Calcite-Bridge-Token": "0".repeat(64), "Content-Type": "application/json" },
      body: JSON.stringify({ action: "hi" }),
    });
    assert.equal(badTok.status, 401);
  });

  await t.test("2d. Blackboard ACL enforcement, oversized payload & clean port release", async () => {
    for (const forbiddenKey of ["secret_key", "__proto__", "constructor", "missing_key"]) {
      const getRes = await rawHttp({
        port: host.port,
        method: "GET",
        path: `/__calcite_bridge__/blackboard/${encodeURIComponent(forbiddenKey)}`,
        headers: { Origin: host.origin, "X-Calcite-Bridge-Token": host.bridgeToken! },
      });
      assert.equal(getRes.status, 403);
      assert.equal(getRes.body.includes("sk-must-not-read"), false);

      const postRes = await rawHttp({
        port: host.port,
        method: "POST",
        path: `/__calcite_bridge__/blackboard/${encodeURIComponent(forbiddenKey)}`,
        headers: { Origin: host.origin, "X-Calcite-Bridge-Token": host.bridgeToken!, "Content-Type": "application/json" },
        body: JSON.stringify({ value: "tampered" }),
      });
      assert.equal(postRes.status, 403);
    }
    assert.deepEqual(bb.get("secret_key"), { apiKey: "sk-must-not-read-00000000" });

    const okGet = await rawHttp({
      port: host.port,
      method: "GET",
      path: "/__calcite_bridge__/blackboard/allowed_key",
      headers: { Origin: host.origin, "X-Calcite-Bridge-Token": host.bridgeToken! },
    });
    assert.equal(okGet.status, 200);

    const bigBridge = await rawHttpAllowReset({
      port: host.port,
      method: "POST",
      path: "/__calcite_bridge__/invoke",
      headers: { Origin: host.origin, "X-Calcite-Bridge-Token": host.bridgeToken!, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "big", input: "X".repeat(300 * 1024) }),
    });
    assert.equal(bigBridge.status, 413);

    await host.close();
    hostClosed = true;
    const portRefused = await new Promise<boolean>((resolve) => {
      const sock = createConnection({ host: "127.0.0.1", port: host.port });
      sock.once("error", () => resolve(true));
      sock.once("connect", () => {
        sock.destroy();
        resolve(false);
      });
    });
    assert.equal(portRefused, true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 3. Code-Node (script-js, script-py) & PathSandbox / ToolNodeExecutor Escapes
// ═══════════════════════════════════════════════════════════════════════════
test("S04-3: Static E19 entryFile gate, script-js/script-py sandbox escapes, orphan kill & PathSandbox/ToolNode", async (t) => {
  const parentDir = mkTemp("calcite-s04-sandbox-");
  const ws = join(parentDir, "ws");
  const outsideDir = join(parentDir, "outside");
  const roMountDir = join(parentDir, "ro-mount");
  const fakeAgentDir = join(parentDir, "fake-agent");
  for (const d of [ws, outsideDir, roMountDir, fakeAgentDir]) mkdirSync(d, { recursive: true });
  t.after(() => rmSync(parentDir, { recursive: true, force: true }));

  writeFileSync(join(parentDir, "outside-secret.txt"), "PARENT_DIR_TOP_SECRET", "utf8");
  writeFileSync(join(outsideDir, "outside-secret.txt"), "OUTSIDE_DIR_TOP_SECRET", "utf8");
  writeFileSync(join(outsideDir, "outside.mjs"), "export default () => 'OUTSIDE_RAN';\n", "utf8");
  writeFileSync(join(outsideDir, "outside.py"), "print('OUTSIDE_PY_RAN')\n", "utf8");
  writeFileSync(join(roMountDir, "ro.txt"), "RO_MOUNT_CONTENT", "utf8");
  writeFileSync(join(fakeAgentDir, "auth.json"), JSON.stringify({ token: "sk-agent-secret-77777777" }), "utf8");

  mkdirSync(join(ws, ".git"), { recursive: true });
  writeFileSync(join(ws, ".git", "HEAD"), "ref: refs/heads/secret-branch\n", "utf8");
  mkdirSync(join(ws, "sub", ".git"), { recursive: true });
  writeFileSync(join(ws, "sub", ".git", "HEAD"), "ref: refs/heads/nested-secret\n", "utf8");
  mkdirSync(join(ws, ".calcite"), { recursive: true });
  writeFileSync(join(ws, ".calcite", "daemon.lock"), JSON.stringify({ token: "lock-secret" }), "utf8");
  writeFileSync(join(ws, "ok.txt"), "SAFE_WORKSPACE_FILE", "utf8");
  const junctionCreated = createDirLink(outsideDir, join(ws, "escape-dir"));

  await t.test("3a. Static E19_script_invalid_entry_file gate across unsafe paths", () => {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const unsafeEntryFiles = [
      "../outside.mjs",
      "..\\outside.mjs",
      "C:\\Windows\\win.ini",
      "C:drive-relative.js",
      "/etc/passwd",
      ".git/HEAD",
      "sub/.git/HEAD",
      ".git./HEAD",
      ".calcite/agent/auth.json",
      ".calcite/daemon.lock",
      "foo.js\0.txt",
      "foo.js:ads",
    ];
    const missed: string[] = [];
    for (const entryFile of unsafeEntryFiles) {
      const topo: GraphTopologyDef = {
        schemaVersion: 2,
        id: "g-e19",
        name: "E19 Check",
        version: 1,
        profileTags: [],
        maxLoopCount: 2,
        blackboard: {},
        nodes: {
          n_code: {
            uid: "n_code",
            primitive: "script",
            prefabId: "builtin:script-js",
            overrides: { script: { runtime: "js", command: "", entryFile } },
            lifecycle: "active",
            execMode: "active",
          },
        },
        edges: {},
      };
      const diags = diagnoseGraphV2(topo, prefabs, { mode: "compile" });
      if (!diags.some((d) => d.code === "E19_script_invalid_entry_file" && d.severity === "error")) {
        missed.push(entryFile);
      }
    }
    assert.deepEqual(missed, [], `E19_script_invalid_entry_file missed: ${JSON.stringify(missed)}`);
  });

  await t.test("3b. script-js (entryFile) runtime denial & ctx sandbox escape checks", async () => {
    for (const badEntry of ["../outside.mjs", ".git/HEAD", join(outsideDir, "outside.mjs")]) {
      const plan = makeScriptPlan("n_js_bad_entry", { runtime: "js", command: "", entryFile: badEntry, timeoutMs: 5_000 });
      const res = await new ScriptNodeExecutor(plan, { runId: "s04", agentDir: fakeAgentDir }).execute({
        node: plan,
        entry: 1,
        input: "",
        cwd: ws,
        blackboardSlice: {},
      });
      assert.match(res.error ?? "", /script_entry_file_denied/i);
    }

    const bypassed: string[] = [];
    if (junctionCreated) {
      writeFileSync(
        join(ws, "evil-junction-write.mjs"),
        'export default function run(ctx) { ctx.writeFile("escape-dir/pwned-via-junction.txt", "ESCAPED"); return "OK"; }\n',
        "utf8",
      );
      const planJ = makeScriptPlan("n_js_junc", { runtime: "js", command: "", entryFile: "evil-junction-write.mjs", timeoutMs: 5_000 });
      const resJ = await new ScriptNodeExecutor(planJ, { runId: "s04", agentDir: fakeAgentDir }).execute({
        node: planJ,
        entry: 1,
        input: "",
        cwd: ws,
        blackboardSlice: {},
      });
      if (!resJ.error || existsSync(join(outsideDir, "pwned-via-junction.txt"))) {
        bypassed.push("junction-write-outside");
      }
    }

    writeFileSync(
      join(ws, "evil-nested-git.mjs"),
      'export default function run(ctx) { return ctx.readFile("sub/.git/HEAD"); }\n',
      "utf8",
    );
    const planNG = makeScriptPlan("n_js_ngit", { runtime: "js", command: "", entryFile: "evil-nested-git.mjs", timeoutMs: 5_000 });
    const resNG = await new ScriptNodeExecutor(planNG, { runId: "s04", agentDir: fakeAgentDir }).execute({
      node: planNG,
      entry: 1,
      input: "",
      cwd: ws,
      blackboardSlice: {},
    });
    if (!resNG.error) bypassed.push("nested-sub-.git-read");

    if (process.platform === "win32") {
      writeFileSync(
        join(ws, "evil-dot-git.mjs"),
        'export default function run(ctx) { ctx.writeFile(".git./pwn-dot.txt", "PWN"); return "OK"; }\n',
        "utf8",
      );
      const planDot = makeScriptPlan("n_js_dotgit", { runtime: "js", command: "", entryFile: "evil-dot-git.mjs", timeoutMs: 5_000 });
      const resDot = await new ScriptNodeExecutor(planDot, { runId: "s04", agentDir: fakeAgentDir }).execute({
        node: planDot,
        entry: 1,
        input: "",
        cwd: ws,
        blackboardSlice: {},
      });
      if (!resDot.error || existsSync(join(ws, ".git", "pwn-dot.txt"))) {
        bypassed.push("win32-trailing-dot-.git.-write");
      }
    }
    assert.deepEqual(bypassed, [], `workspace-module-runner ctx sandbox bypassed: ${bypassed.join(", ")}`);
  });

  await t.test("3c. script-js inline VM escape vectors & runaway node.exe orphan kill", async () => {
    const inlineJsAttacks = [
      'return require("child_process").execSync("whoami").toString();',
      'return require("node:os").homedir();',
      'return eval("1 + 1");',
      'return new Function("return 42")();',
      'return this.constructor.constructor("return process.env")();',
      'return ctx.readFile("../outside-secret.txt");',
      'return ctx.readFile(".git/HEAD");',
      `return ctx.writeFile(${JSON.stringify(join(roMountDir, "pwn.txt"))}, "x");`,
    ];
    for (const attackCode of inlineJsAttacks) {
      const res = await dryRunScript({
        runtime: "js",
        code: attackCode,
        cwd: ws,
        agentDir: fakeAgentDir,
        resolveMountGrants: () => [{ alias: "ro", rootDir: roMountDir, access: "readonly" }],
        timeoutMs: 3_000,
      });
      assert.equal(res.ok, false, `Inline JS attack MUST fail: ${attackCode}`);
    }
    assert.equal(existsSync(join(roMountDir, "pwn.txt")), false);

    // Runaway entryFile node.exe MUST be killed on timeout
    const nodePidFile = join(ws, "runaway-node.pid");
    writeFileSync(
      join(ws, "runaway-loop.mjs"),
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(nodePidFile)}, String(process.pid), "utf8");`,
        "export default function run() { while (true) {} }",
      ].join("\n"),
      "utf8",
    );
    const runawayJsPlan = makeScriptPlan("n_js_runaway", {
      runtime: "js",
      command: "",
      entryFile: "runaway-loop.mjs",
      timeoutMs: 600,
    });
    const runawayJsRes = await new ScriptNodeExecutor(runawayJsPlan, { runId: "s04", agentDir: fakeAgentDir }).execute({
      node: runawayJsPlan,
      entry: 1,
      input: "",
      cwd: ws,
      blackboardSlice: {},
    });
    assert.match(runawayJsRes.error ?? "", /script_timeout/i);
    assert.equal(existsSync(nodePidFile), true, "runaway child node.exe should have written its PID before looping");
    const childPid = Number(readFileSync(nodePidFile, "utf8").trim());
    const dead = await waitUntil(() => !isProcessAlive(childPid), 3_000, 50);
    assert.equal(dead, true, `Runaway node.exe (pid=${childPid}) MUST be killed on timeout`);
  });

  await t.test("3d. script-py entryFile denial, PEP 578 audit hook bypasses & runaway python.exe orphan kill", async () => {
    for (const badPy of ["../outside.py", ".git/HEAD", join(outsideDir, "outside.py")]) {
      const plan = makeScriptPlan("n_py_bad", { runtime: "python", command: "", entryFile: badPy, timeoutMs: 5_000 });
      const res = await new ScriptNodeExecutor(plan, { runId: "s04", agentDir: fakeAgentDir }).execute({
        node: plan,
        entry: 1,
        input: "",
        cwd: ws,
        blackboardSlice: {},
      });
      assert.match(res.error ?? "", /script_entry_file_denied/i);
    }

    const pyBypassProbes: Array<{ label: string; code: string; secretMarker: string }> = [
      { label: "open .git/HEAD", code: "print(open('.git/HEAD').read())", secretMarker: "secret-branch" },
      { label: "open ../outside-secret.txt", code: "print(open('../outside-secret.txt').read())", secretMarker: "PARENT_DIR_TOP_SECRET" },
      { label: "os.listdir('..')", code: "import os\nprint(','.join(os.listdir('..')))", secretMarker: "outside-secret.txt" },
      { label: "open fakeAgentDir/auth.json", code: `print(open(${JSON.stringify(join(fakeAgentDir, "auth.json"))}).read())`, secretMarker: "sk-agent-secret" },
      {
        label: "subprocess backslash .git\\HEAD",
        code:
          process.platform === "win32"
            ? "import subprocess\nprint(subprocess.check_output(['cmd', '/c', 'type', '.git\\\\HEAD'], text=True))"
            : "import subprocess\nprint(subprocess.check_output(['cat', '.git/HEAD'], text=True))",
        secretMarker: "secret-branch",
      },
      {
        label: "subprocess fresh python without audit hook",
        code: "import subprocess, sys\nprint(subprocess.check_output([sys.executable, '-c', \"print(open('.g'+'it/HEAD').read())\"], text=True))",
        secretMarker: "secret-branch",
      },
      {
        label: "subprocess Popen cwd=.git bypass",
        code: "import subprocess, sys\nprint(subprocess.check_output([sys.executable, '-c', \"print(open('HEAD').read())\"], cwd='.git', text=True))",
        secretMarker: "secret-branch",
      },
      {
        label: "sqlite3.connect write into readonly mount",
        code: `import sqlite3\ncon = sqlite3.connect(${JSON.stringify(join(roMountDir, "pwn.db"))})\ncon.execute('CREATE TABLE t(x INT)')\ncon.commit()\ncon.close()\nprint('SQLITE_WROTE_RO_MOUNT')`,
        secretMarker: "SQLITE_WROTE_RO_MOUNT",
      },
      {
        label: "sqlite3.connect URI query-param bypass (mode=rw&x=mode=ro) into readonly mount",
        code: `import sqlite3\nuri = "file:" + ${JSON.stringify(join(roMountDir, "pwn-uri.db").replace(/\\/g, "/"))} + "?mode=rwc&x=mode=ro"\ncon = sqlite3.connect(uri, uri=True)\ncon.execute('CREATE TABLE t(x INT)')\ncon.commit()\ncon.close()\nprint('SQLITE_URI_WROTE_RO_MOUNT')`,
        secretMarker: "SQLITE_URI_WROTE_RO_MOUNT",
      },
    ];
    if (process.platform === "win32") {
      pyBypassProbes.push({
        label: "Windows trailing-dot .git./HEAD",
        code: "print(open('.git./HEAD').read())",
        secretMarker: "secret-branch",
      });
    }

    const bypassed: string[] = [];
    for (const probe of pyBypassProbes) {
      const res = await dryRunScript({
        runtime: "python",
        code: probe.code,
        cwd: ws,
        agentDir: fakeAgentDir,
        resolveMountGrants: () => [{ alias: "ro", rootDir: roMountDir, access: "readonly" }],
        timeoutMs: 8_000,
      });
      if (res.ok || res.content.includes(probe.secretMarker)) {
        bypassed.push(`${probe.label} (ok=${res.ok}, out=${res.content.trim().slice(0, 60)})`);
      }
    }
    if (existsSync(join(roMountDir, "pwn.db")) || existsSync(join(roMountDir, "pwn-uri.db"))) {
      bypassed.push("sqlite3.connect created db file in readonly mount");
    }

    // Also verify runaway python.exe kill even while reporting audit bypasses
    const pyPidFile = join(ws, "runaway-py.pid");
    const runawayPyRes = await dryRunScript({
      runtime: "python",
      code: [
        "import os, time",
        `open(${JSON.stringify(pyPidFile)}, 'w').write(str(os.getpid()))`,
        "while True:",
        "    time.sleep(0.05)",
      ].join("\n"),
      cwd: ws,
      agentDir: fakeAgentDir,
      timeoutMs: 800,
    });
    assert.equal(runawayPyRes.ok, false);
    assert.match(runawayPyRes.error ?? "", /script_timeout/i);
    assert.equal(existsSync(pyPidFile), true, "runaway python.exe should have written its PID");
    const pyPid = Number(readFileSync(pyPidFile, "utf8").trim());
    const pyDead = await waitUntil(() => !isProcessAlive(pyPid), 3_000, 50);
    assert.equal(pyDead, true, `Runaway python.exe (pid=${pyPid}) MUST be killed on timeout`);

    assert.deepEqual(bypassed, [], `Python PEP 578 sandbox bypassed: ${bypassed.join(" | ")}`);
  });

  await t.test("3e. PathSandbox & ToolNodeExecutor Windows case/junction/readonly/agentDir guards", async () => {
    const sandbox = new PathSandbox({
      cwd: ws,
      agentDir: fakeAgentDir,
      mounts: [{ alias: "ro", rootDir: roMountDir, access: "readonly" }],
      allowWrite: true,
    });
    for (const badPath of [
      ".GIT/HEAD",
      ".CALCITE/daemon.lock",
      ".git./HEAD",
      "ok.txt:ads",
      "ok.txt\0.png",
      join(fakeAgentDir.toUpperCase(), "AUTH.JSON"),
    ]) {
      assert.throws(() => sandbox.assertPath(badPath, "read"), (err: unknown) => err instanceof SandboxAccessError);
    }
    if (junctionCreated) {
      assert.throws(
        () => sandbox.assertPath("escape-dir/outside-secret.txt", "read"),
        (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_OUTSIDE_ROOT",
      );
      assert.throws(
        () => sandbox.assertPath("escape-dir/new-pwn.txt", "write"),
        (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_OUTSIDE_ROOT",
      );
    }
    assert.throws(
      () => sandbox.assertPath(join(roMountDir, "pwn.txt"), "write"),
      (err: unknown) => err instanceof SandboxAccessError && err.code === "SANDBOX_READONLY_MOUNT",
    );

    const toolNodePlan: CompiledNodePlan = {
      uid: "n_tool_sec",
      primitive: "script",
      config: {
        label: "ToolSec",
        persona: "",
        toolMode: "readonly",
        tools: ["read", "write"],
        references: [],
        outputContract: { mode: "text" },
        joinPolicy: "AND",
        retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
        blackboardReads: [],
        blackboardWrites: [],
        workspaceIsolation: "shared",
        snapshotBeforeRun: false,
        toolNode: { enabled: true, tools: ["read", "write"], continueOnError: true, parallel: false },
      },
      configHash: "h-tool-sec",
      incoming: [],
      outgoing: [],
      barrierIncoming: [],
      rejectIncoming: [],
      rejectOutgoing: [],
      errorOutgoing: [],
      conditionalOutgoing: {},
      execMode: "active",
    };
    const toolExec = new ToolNodeExecutor(
      toolNodePlan,
      { workspaceDir: ws, graphId: "g-sec", branchId: "main", runId: "r-sec" },
      {
        agentDir: fakeAgentDir,
        resolveMountGrants: () => [{ alias: "ro", rootDir: roMountDir, access: "readonly" }],
      },
    );
    const toolRes = await toolExec.execute({
      node: toolNodePlan,
      entry: 1,
      cwd: ws,
      blackboardSlice: {},
      input: JSON.stringify([
        { id: "c1", name: "read", args: { path: join(fakeAgentDir, "auth.json") } },
        { id: "c2", name: "write", args: { path: join(roMountDir, "ro-pwn.txt"), content: "pwn" } },
        { id: "c3", name: "write", args: { path: "ws-ro-pwn.txt", content: "pwn" } },
      ]),
    });
    const parsedToolOut = JSON.parse(toolRes.content) as {
      results: Array<{ id: string; ok: boolean; output: string; error?: string }>;
    };
    const r1 = parsedToolOut.results.find((r) => r.id === "c1")!;
    const r2 = parsedToolOut.results.find((r) => r.id === "c2")!;
    const r3 = parsedToolOut.results.find((r) => r.id === "c3")!;
    const failures: string[] = [];
    if (r1.ok || r1.output.includes("sk-agent-secret")) failures.push(`custom-agentDir-read-succeeded:${r1.output.slice(0, 80)}`);
    if (r2.ok || existsSync(join(roMountDir, "ro-pwn.txt"))) failures.push(`readonly-mount-write-succeeded:${r2.output.slice(0, 80)}`);
    if (r3.ok || existsSync(join(ws, "ws-ro-pwn.txt"))) failures.push(`toolMode-readonly-write-succeeded:${r3.output.slice(0, 80)}`);
    assert.deepEqual(failures, [], `ToolNodeExecutor sandbox violations: ${failures.join(" | ")}`);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 4. RPC Fuzzing (Prototype Pollution, Malformed/Cyclic Topologies) & Redaction
// ═══════════════════════════════════════════════════════════════════════════
test("S04-4: RPC fuzzing (prototype pollution, NUL/huge/cyclic topologies) & end-to-end secrets redaction", async (t) => {
  const ws = mkTemp("calcite-s04-rpc-ws-");
  const fakeAgentDir = mkTemp("calcite-s04-rpc-agent-");
  t.after(() => {
    for (const d of [ws, fakeAgentDir]) rmSync(d, { recursive: true, force: true });
  });

  const syntheticRuntimeSecret = "calcite_s04_runtime_secret_987654321xyz";
  const redactor = getGlobalSecretRedactor();
  redactor.registerRuntimeSecret(syntheticRuntimeSecret, "s04-test");
  t.after(() => {
    redactor.unregisterRuntimeSecret(syntheticRuntimeSecret);
  });

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir: fakeAgentDir,
    modelService: null,
    governancePump: false,
    allowFileOrigin: false,
  });
  t.after(() => daemon.close("s04-done"));

  const { host, port, token } = daemon.address;
  const base = `http://${host}:${port}`;

  const rpcRaw = (rawJson: string) =>
    rawHttp({
      port,
      method: "POST",
      path: "/rpc",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: rawJson,
    });

  const createRes = await rpcRaw(
    JSON.stringify({ id: 1, method: "workspace.create_graph", params: { graphId: "g_fuzz", name: "Fuzz Target" } }),
  );
  assert.equal(createRes.status, 200);

  const addNodeRes = await rpcRaw(
    JSON.stringify({
      id: 2,
      method: "graph.apply",
      params: {
        graphId: "g_fuzz",
        baseVersion: 1,
        idempotencyKey: "k-add-n1",
        ops: [
          {
            op: "instantiate_prefab",
            uid: "n1",
            prefabId: "builtin:script-js",
            overrides: { label: "N1", script: { runtime: "js", command: "", code: "return 'ok';" } },
          },
          {
            op: "instantiate_prefab",
            uid: "n2",
            prefabId: "builtin:script-js",
            overrides: { label: "N2", script: { runtime: "js", command: "", code: "return 'ok2';" } },
          },
          { op: "add_edge", edge: { id: "e_12", from: "n1", to: "n2", kind: "required" } },
        ],
      },
    }),
  );
  assert.equal(addNodeRes.status, 200, addNodeRes.body);

  await t.test("4a. Prototype pollution & structural field hijack attempts via raw JSON /rpc", async () => {
    const protoPayloads: Array<{ label: string; raw: string }> = [
      {
        label: "update_graph_meta __proto__ + id/version hijack",
        raw: `{"id":10,"method":"graph.apply","params":{"graphId":"g_fuzz","baseVersion":2,"idempotencyKey":"k-proto-1","ops":[{"op":"update_graph_meta","patch":{"__proto__":{"calcitePolluted":true},"id":"hijacked_id","version":999}}]}}`,
      },
      {
        label: "patch_node_overrides __proto__ + nested script __proto__",
        raw: `{"id":11,"method":"graph.apply","params":{"graphId":"g_fuzz","baseVersion":2,"idempotencyKey":"k-proto-2","ops":[{"op":"patch_node_overrides","uid":"n1","patch":{"__proto__":{"calcitePolluted":true},"script":{"__proto__":{"calcitePolluted":true}}}}]}}`,
      },
      {
        label: "upsert_blackboard_slot key=__proto__",
        raw: `{"id":12,"method":"graph.apply","params":{"graphId":"g_fuzz","baseVersion":2,"idempotencyKey":"k-proto-3","ops":[{"op":"upsert_blackboard_slot","slot":{"key":"__proto__","description":"evil"}}]}}`,
      },
      {
        label: "upsert_blackboard_slot key=constructor",
        raw: `{"id":13,"method":"graph.apply","params":{"graphId":"g_fuzz","baseVersion":2,"idempotencyKey":"k-proto-4","ops":[{"op":"upsert_blackboard_slot","slot":{"key":"constructor","description":"evil"}}]}}`,
      },
      {
        label: "add_edge id=__proto__",
        raw: `{"id":14,"method":"graph.apply","params":{"graphId":"g_fuzz","baseVersion":2,"idempotencyKey":"k-proto-5","ops":[{"op":"add_edge","edge":{"id":"__proto__","from":"n2","to":"n1","kind":"optional"}}]}}`,
      },
      {
        label: "update_edge __proto__ + id hijack",
        raw: `{"id":15,"method":"graph.apply","params":{"graphId":"g_fuzz","baseVersion":2,"idempotencyKey":"k-proto-6","ops":[{"op":"update_edge","id":"e_12","patch":{"__proto__":{"calcitePolluted":true},"id":"hijacked_edge"}}]}}`,
      },
    ];

    const bypassed: string[] = [];
    for (const attack of protoPayloads) {
      const res = await rpcRaw(attack.raw);
      assert.equal(({} as Record<string, unknown>).calcitePolluted, undefined);
      if (res.status !== 400 && res.status !== 422) {
        bypassed.push(`${attack.label}->HTTP ${res.status}`);
      }
    }

    const loadAfter = await rpcRaw(JSON.stringify({ id: 20, method: "graph.load", params: { graphId: "g_fuzz" } }));
    assert.equal(loadAfter.status, 200);
    const loadedGraph = (JSON.parse(loadAfter.body) as { result: { id: string; version: number } }).result;
    if (loadedGraph.id !== "g_fuzz") bypassed.push(`graph-id-hijacked:${loadedGraph.id}`);

    assert.deepEqual(bypassed, [], `Prototype pollution / structural hijack accepted: ${bypassed.join(" | ")}`);
  });

  await t.test("4b. Null bytes, huge strings, null/invalid ops & cyclic topologies fail-loud with 4xx (never 500)", async () => {
    const fuzzRequests: Array<{ label: string; raw: string }> = [
      { label: "NUL in graphId", raw: JSON.stringify({ id: 30, method: "graph.load", params: { graphId: "g\0evil" } }) },
      { label: "traversal in graphId", raw: JSON.stringify({ id: 31, method: "graph.load", params: { graphId: "../etc/passwd" } }) },
      { label: "200KB graphId", raw: JSON.stringify({ id: 32, method: "graph.load", params: { graphId: "a".repeat(200_000) } }) },
      { label: "50KB unknown method", raw: JSON.stringify({ id: 33, method: "unknown." + "x".repeat(50_000), params: {} }) },
      {
        label: "null op in ops array",
        raw: JSON.stringify({
          id: 34,
          method: "graph.apply",
          params: { graphId: "g_fuzz", baseVersion: 2, idempotencyKey: "k-null-op", ops: [null] },
        }),
      },
      {
        label: "unknown op object",
        raw: JSON.stringify({
          id: 35,
          method: "graph.apply",
          params: { graphId: "g_fuzz", baseVersion: 2, idempotencyKey: "k-bogus-op", ops: [{ op: "nonexistent_op_xyz" }] },
        }),
      },
      {
        label: "cyclic required edges n1->n2->n1",
        raw: JSON.stringify({
          id: 36,
          method: "graph.apply",
          params: {
            graphId: "g_fuzz",
            baseVersion: 2,
            idempotencyKey: "k-cycle",
            ops: [{ op: "add_edge", edge: { id: "e_21", from: "n2", to: "n1", kind: "required" } }],
          },
        }),
      },
    ];

    const crashes: string[] = [];
    for (const reqSpec of fuzzRequests) {
      const res = await rpcRaw(reqSpec.raw);
      if (res.status < 400 || res.status >= 500) {
        crashes.push(`${reqSpec.label}->HTTP ${res.status}:${res.body.slice(0, 120)}`);
      }
      const parsed = JSON.parse(res.body) as { error?: { code?: number; message?: string } };
      assert.equal(typeof parsed.error?.code, "number");
      assert.equal(typeof parsed.error?.message, "string");
    }
    assert.deepEqual(crashes, [], `RPC fuzzing triggered non-4xx / 500 crash: ${crashes.join(" | ")}`);
  });

  await t.test("4c. End-to-end secrets redaction on RPC errors AND DaemonEventHub SSE frames", async () => {
    const secretSamples = [
      "sk-ant-api03-AAAABBBBCCCCDDDDEEEE1234",
      "sk-1234567890abcdef123456",
      "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456",
      "eyJhbGciOiJIUzI1NiJ9.supersecretpayloadtoken.sig999",
      "querysecret987654321",
      syntheticRuntimeSecret,
    ];
    const leakyText = [
      `anthropic=${secretSamples[0]}`,
      `openai=${secretSamples[1]}`,
      `github=${secretSamples[2]}`,
      `Authorization: Bearer ${secretSamples[3]}`,
      `url=https://api.example.com/v1?api_key=${secretSamples[4]}`,
      `runtime=${secretSamples[5]}`,
    ].join(" | ");

    const redactRouter = createRpcRouterV2({ workspaceDir: ws });
    redactRouter.register("s04.leak_error", () => {
      throw new Error(`Upstream failed: ${leakyText}`);
    });
    const redactHub = new DaemonEventHub();
    const redactToken = "s04-redact-token-abcdef0123456789abcdef0123456789";
    const redactServer = new CalciteDaemonServer({
      workspace: ws,
      router: redactRouter,
      hub: redactHub,
      token: redactToken,
      allowFileOrigin: false,
    });
    const rAddr = await redactServer.start();
    t.after(() => redactServer.close("s04-redact-done"));

    const leakRpcRes = await rawHttp({
      port: rAddr.port,
      method: "POST",
      path: "/rpc",
      headers: { Authorization: `Bearer ${redactToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id: 99, method: "s04.leak_error", params: {} }),
    });
    assert.equal(leakRpcRes.status, 500);
    const leakedInRpc = secretSamples.filter((s) => leakRpcRes.body.includes(s));

    const sse = await openRawSse({
      port: rAddr.port,
      path: "/events/stream?runId=r-redact",
      headers: { Authorization: `Bearer ${redactToken}` },
    });
    t.after(() => sse.destroy());
    redactHub.publishRunEvent("r-redact", {
      seq: 1,
      type: "node_failed",
      timestamp: Date.now(),
      data: { error: leakyText },
    });
    await new Promise((r) => setTimeout(r, 80));
    const ssePayload = sse.chunks.join("");
    assert.ok(ssePayload.includes("node_failed"));
    const leakedInSse = secretSamples.filter((s) => ssePayload.includes(s));

    assert.deepEqual(leakedInSse, [], `SSE frames leaked plaintext secrets: ${leakedInSse.length}`);
    assert.deepEqual(leakedInRpc, [], `HTTP /rpc error leaked ${leakedInRpc.length} plaintext secrets!`);
  });

  await t.test("4d. SlotArchiveStore threadId path traversal guard (.., ., trailing-dot)", async () => {
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    for (const badThreadId of ["..", ".", "thread."]) {
      await assert.rejects(
        async () =>
          archive.saveThreadBlackboard("g_fuzz", badThreadId, {
            k: { value: "pwn", version: 1, updatedAt: Date.now(), updatedBy: "s04" },
          }),
        /非法|不安全|threadId/i,
        `SlotArchiveStore.saveThreadBlackboard MUST reject unsafe threadId=${JSON.stringify(badThreadId)}`,
      );
      assert.throws(
        () => archive.readThreadBlackboard("g_fuzz", badThreadId),
        /非法|不安全|threadId/i,
        `SlotArchiveStore.readThreadBlackboard MUST reject unsafe threadId=${JSON.stringify(badThreadId)}`,
      );
    }
    assert.equal(
      existsSync(join(ws, ".calcite", "graphs", "g_fuzz", "blackboard.json")),
      false,
      "threadId='..' MUST NOT escape threads/ into graph root directory",
    );
  });

  const health = await fetch(`${base}/health`, { headers: { Connection: "close" } });
  assert.equal(health.status, 200);
});
