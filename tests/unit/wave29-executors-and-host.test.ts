/**
 * Wave 29 Phase 29B & 29C —— 真实子进程、真实本地静态托管/Bridge 与 0-Agent 完整应用端到端测试。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type {
  GraphTopologyDef,
  RuntimeNodeSignal,
} from "@calcite/contract";
import { SlotArchiveStore } from "@calcite/archive";
import { compileGraphV2 } from "@calcite/graph";
import {
  DefaultExecutorFactoryV2,
  WorkBrowserExecutor,
  WorkTerminalExecutor,
  startLocalAppHost,
  type WorkBrowserWindowMountRequest,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";

function withTempWorkspace(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "calcite-w29-exec-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

function isTcpPortListening(port: number): Promise<boolean> {
  return new Promise((done) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      done(ok);
    };
    sock.setTimeout(300, () => finish(false));
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

function baseGraph(overrides: Partial<GraphTopologyDef> = {}): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: "g_w29_app",
    name: "W29 App Graph",
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: {},
    edges: {},
    ...overrides,
  };
}

describe("Wave 29B · WorkTerminalExecutor (real child processes & probes)", () => {
  it("runs ordered synchronous commands and reports clean exit or step failure", async () => {
    await withTempWorkspace(async (dir) => {
      const prefabs = new PrefabRegistry({ workspaceDir: dir });
      const g = baseGraph({
        nodes: {
          term: {
            uid: "term",
            primitive: "script",
            prefabId: "builtin:work-terminal",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              workTerminal: {
                steps: [
                  { id: "s1", label: "step1", command: "node -e \"console.log('ALPHA_OK')\"", longRunning: false },
                  { id: "s2", label: "step2", command: "node -e \"console.log('BETA_OK')\"", longRunning: false },
                ],
              },
            },
          },
        },
      });
      const plan = compileGraphV2(g, prefabs);
      const exec = new WorkTerminalExecutor(plan.nodes["term"]!);
      const res = await exec.execute({
        node: plan.nodes["term"]!,
        input: "",
        entry: 1,
        blackboardSlice: {},
        cwd: dir,
      });
      assert.equal(res.error, undefined);
      assert.equal(res.exitCode, 0);
      assert.match(res.content, /ALPHA_OK/);
      assert.match(res.content, /BETA_OK/);
      assert.equal(res.signalMeta?.state, "exited");
      exec.dispose();

      // Failing step reports structured error with step label
      const gFail = baseGraph({
        nodes: {
          term: {
            uid: "term",
            primitive: "script",
            prefabId: "builtin:work-terminal",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              workTerminal: {
                steps: [
                  { id: "bad", label: "compile", command: "node -e \"console.error('BOOM'); process.exit(2)\"", longRunning: false },
                ],
              },
            },
          },
        },
      });
      const failPlan = compileGraphV2(gFail, prefabs);
      const failExec = new WorkTerminalExecutor(failPlan.nodes["term"]!);
      const failRes = await failExec.execute({
        node: failPlan.nodes["term"]!,
        input: "",
        entry: 1,
        blackboardSlice: {},
        cwd: dir,
      });
      assert.ok(failRes.error?.includes("compile"));
      assert.equal(failRes.exitCode, 2);
      failExec.dispose();
    });
  });

  it("supervises a real long-running Node HTTP server, detects readiness + stall, and kills process tree on stopService", async () => {
    await withTempWorkspace(async (dir) => {
      const serverScript = join(dir, "tiny-server.mjs");
      writeFileSync(
        serverScript,
        [
          'import { createServer } from "node:http";',
          'const s = createServer((_req, res) => { res.writeHead(200); res.end("HELLO_FROM_TERM"); });',
          's.listen(0, "127.0.0.1", () => {',
          '  const p = s.address().port;',
          '  console.log("READY_URL=http://127.0.0.1:" + p);',
          '});',
        ].join("\n"),
        "utf8",
      );

      const prefabs = new PrefabRegistry({ workspaceDir: dir });
      const g = baseGraph({
        nodes: {
          srv: {
            uid: "srv",
            primitive: "script",
            prefabId: "builtin:work-terminal",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              workTerminal: {
                steps: [
                  { id: "run", label: "server", command: "node tiny-server.mjs", longRunning: true, timeoutMs: 15_000 },
                ],
                readiness: { kind: "stdout_regex", pattern: "READY_URL=http://127\\.0\\.0\\.1:(\\d+)" },
                stallTimeoutMs: 1000,
              },
            },
          },
        },
      });

      const plan = compileGraphV2(g, prefabs);
      const exec = new WorkTerminalExecutor(plan.nodes["srv"]!);
      const signals: Array<Omit<RuntimeNodeSignal, "signalId" | "timestamp">> = [];

      const res = await exec.execute({
        node: plan.nodes["srv"]!,
        input: "",
        entry: 1,
        blackboardSlice: {},
        cwd: dir,
        hooks: {
          emitSignal: (s) => signals.push(s),
        },
      });

      try {
        assert.equal(res.error, undefined);
        assert.equal(res.sustained, true);
        const port = Number(res.signalMeta?.port);
        assert.ok(Number.isInteger(port) && port > 0, `expected valid port, got ${String(port)}`);
        assert.equal(await isTcpPortListening(port), true, "server port should be live");

        // Wait for stall watchdog (stallTimeoutMs = 1000ms)
        await new Promise((r) => setTimeout(r, 1450));
        assert.ok(
          signals.some((s) => s.kind === "stalled"),
          "expected stalled signal from watchdog",
        );

        // Stop service and verify process tree is killed & port is closed
        await exec.stopService();
        await new Promise((r) => setTimeout(r, 250));
        assert.equal(await isTcpPortListening(port), false, "port must close after stopService");
      } finally {
        await exec.stopService();
      }
    });
  });
});

describe("Wave 29C · LocalAppHostService (PathSandbox + App Bridge security)", () => {
  it("serves static files on 127.0.0.1, blocks traversal/.git, enforces Bridge token & blackboard whitelist", async () => {
    await withTempWorkspace(async (dir) => {
      const appDir = join(dir, "web");
      mkdirSync(appDir, { recursive: true });
      mkdirSync(join(dir, ".git"), { recursive: true });
      writeFileSync(join(appDir, "index.html"), "<h1>CALCITE_APP_OK</h1>", "utf8");
      writeFileSync(join(dir, ".git", "config"), "SECRET_GIT", "utf8");
      writeFileSync(join(dir, "outside.txt"), "OUTSIDE_SECRET", "utf8");

      const events: Array<{ action: string; data: unknown }> = [];
      const bb: Record<string, unknown> = { allowed_key: "initial_val", secret_key: "hidden" };

      const host = await startLocalAppHost({
        workspaceDir: dir,
        rootDir: "web",
        entryFile: "index.html",
        enableAppBridge: true,
        bridgeBlackboardKeys: ["allowed_key"],
        onBridgeEvent: (ev) => events.push(ev),
        readBlackboard: (key) => bb[key],
        writeBlackboard: (key, val) => {
          bb[key] = val;
          return { version: 2 };
        },
      });

      try {
        // 1. Serves entry HTML cleanly
        const okRes = await fetch(host.entryUrl);
        assert.equal(okRes.status, 200);
        assert.match(await okRes.text(), /CALCITE_APP_OK/);

        // 2. Blocks raw HTTP path traversal & .git (bypassing fetch client URL normalization)
        const rawGetStatus = (path: string): Promise<number> =>
          new Promise((res, rej) => {
            const req = httpRequest({ host: "127.0.0.1", port: host.port, path, method: "GET" }, (resp) => {
              resp.resume();
              res(resp.statusCode ?? 0);
            });
            req.once("error", rej);
            req.end();
          });
        assert.equal(await rawGetStatus("/%2e%2e/outside.txt"), 403);
        assert.equal(await rawGetStatus("/../.git/config"), 403);

        // 3. Rejects write method to static host
        const putRes = await fetch(host.entryUrl, { method: "PUT", body: "hack" });
        assert.equal(putRes.status, 405);

        // 4. Bridge rejects missing / wrong token
        const noAuth = await fetch(`${host.origin}/__calcite_bridge__/event`, {
          method: "POST",
          body: JSON.stringify({ action: "click" }),
        });
        assert.equal(noAuth.status, 401);

        // 5. Bridge accepts valid token & emits event
        const authHeaders = {
          Authorization: `Bearer ${host.bridgeToken}`,
          "Content-Type": "application/json",
        };
        const evRes = await fetch(`${host.origin}/__calcite_bridge__/event`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ action: "submit", data: { count: 7 } }),
        });
        assert.equal(evRes.status, 200);
        assert.deepEqual(events, [{ action: "submit", data: { count: 7 } }]);

        // 6. Bridge enforces blackboard whitelist
        const forbiddenBb = await fetch(`${host.origin}/__calcite_bridge__/blackboard/secret_key`, {
          headers: authHeaders,
        });
        assert.equal(forbiddenBb.status, 403);

        const readBb = await fetch(`${host.origin}/__calcite_bridge__/blackboard/allowed_key`, {
          headers: authHeaders,
        });
        assert.equal(readBb.status, 200);
        assert.equal(((await readBb.json()) as { value: string }).value, "initial_val");

        const writeBb = await fetch(`${host.origin}/__calcite_bridge__/blackboard/allowed_key`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ value: "updated_val" }),
        });
        assert.equal(writeBb.status, 200);
        assert.equal(bb.allowed_key, "updated_val");
      } finally {
        await host.close();
      }
      assert.equal(await isTcpPortListening(host.port), false, "host port must close cleanly");
    });
  });
});

describe("Wave 29 · End-to-End 0-Agent App (WorkTerminal -> WorkBrowser in Persistent Graph)", () => {
  it("boots a real local Node app server via WorkTerminal, mounts WorkBrowser on its port, and tears down cleanly", async () => {
    await withTempWorkspace(async (dir) => {
      writeFileSync(
        join(dir, "app-server.mjs"),
        [
          'import { createServer } from "node:http";',
          'const s = createServer((_req, res) => {',
          '  res.writeHead(200, { "Content-Type": "text/html" });',
          '  res.end("<html><body>ZERO_AGENT_APP_LIVE</body></html>");',
          '});',
          's.listen(0, "127.0.0.1", () => {',
          '  console.log("APP_READY http://127.0.0.1:" + s.address().port);',
          '});',
        ].join("\n"),
        "utf8",
      );

      const prefabs = new PrefabRegistry({ workspaceDir: dir });
      const archive = new SlotArchiveStore({ workspaceDir: dir });

      const graph = baseGraph({
        nodes: {
          backend: {
            uid: "backend",
            primitive: "script",
            prefabId: "builtin:work-terminal",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              workTerminal: {
                steps: [
                  { id: "start", label: "app", command: "node app-server.mjs", longRunning: true, timeoutMs: 15_000 },
                ],
                readiness: { kind: "stdout_regex", pattern: "APP_READY http://127\\.0\\.0\\.1:(\\d+)" },
              },
            },
          },
          frontend: {
            uid: "frontend",
            primitive: "script",
            prefabId: "builtin:work-browser",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              workBrowser: {
                displayMode: "standalone_window",
                sourceMode: "port_watch",
                lifecycleMode: "live_host",
                watchPath: "/",
              },
            },
          },
        },
        edges: {
          e1: {
            id: "e1",
            from: "backend",
            fromPort: "sustained",
            to: "frontend",
            toPort: "url",
            kind: "required",
            enabled: true,
          },
        },
      });

      const mounted: WorkBrowserWindowMountRequest[] = [];
      const unmounted: string[] = [];
      let livePort = 0;

      const factory = new DefaultExecutorFactoryV2({
        workBrowserHost: {
          async mount(req) {
            mounted.push(req);
            const u = new URL(req.url);
            livePort = Number(u.port);
            return { ok: true, tabId: `tab_${req.nodeUid}` };
          },
          async unmount(uid) {
            unmounted.push(uid);
          },
        },
      });

      const rt = new MessageFlowRuntimeV2({
        topology: graph,
        prefabs,
        archive,
        executors: factory,
        onEvent: (ev) => {
          if (ev.type === "run_sustained_idle" && mounted.length === 1) {
            void (async () => {
              // 实测挂载到的本地端口返回真实 HTML
              const res = await fetch(mounted[0]!.url);
              assert.equal(res.status, 200);
              assert.match(await res.text(), /ZERO_AGENT_APP_LIVE/);
              await rt.stopPersistentRun();
            })();
          }
        },
      });

      const report = await rt.run({
        graphId: graph.id,
        branchId: "main",
        target: { mode: "full" },
      });

      assert.equal(report.status, "completed");
      assert.equal(report.finalReason, "stopped_by_user");
      assert.equal(mounted.length, 1);
      assert.equal(mounted[0]!.displayMode, "standalone_window");
      assert.deepEqual(unmounted, ["frontend"]);

      // 确认真实后台服务器进程树与端口均已在 rt.run() 结束前异步清理完毕
      assert.ok(livePort > 0);
      assert.equal(await isTcpPortListening(livePort), false, "backend server port must be freed before run() resolves");
    });
  });

  it("auto-tears down companion sustained services when invoked with oneshotOnly: true", async () => {
    await withTempWorkspace(async (dir) => {
      writeFileSync(
        join(dir, "oneshot-srv.mjs"),
        [
          'import { createServer } from "node:http";',
          'const s = createServer((_req, res) => { res.writeHead(200); res.end("ONESHOT_SRV_OK"); });',
          's.listen(0, "127.0.0.1", () => console.log("READY http://127.0.0.1:" + s.address().port));',
        ].join("\n"),
        "utf8",
      );

      const prefabs = new PrefabRegistry({ workspaceDir: dir });
      const archive = new SlotArchiveStore({ workspaceDir: dir });
      const graph = baseGraph({
        nodes: {
          srv: {
            uid: "srv",
            primitive: "script",
            prefabId: "builtin:work-terminal",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              workTerminal: {
                steps: [{ id: "run", command: "node oneshot-srv.mjs", longRunning: true, timeoutMs: 15_000 }],
                readiness: { kind: "stdout_regex", pattern: "READY http://127\\.0\\.0\\.1:(\\d+)" },
              },
            },
          },
          check: {
            uid: "check",
            primitive: "script",
            prefabId: "builtin:work-browser",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              workBrowser: {
                displayMode: "headless",
                sourceMode: "port_watch",
                lifecycleMode: "oneshot_inspect",
                watchPath: "/",
              },
            },
          },
          out: {
            uid: "out",
            primitive: "sink",
            prefabId: "builtin:sink-preview",
            lifecycle: "active",
            execMode: "active",
            overrides: { sink: { outputPath: "check.txt", format: "raw", writeFile: false } },
          },
        },
        edges: {
          e1: { id: "e1", from: "srv", fromPort: "sustained", to: "check", toPort: "url", kind: "required", enabled: true },
          e2: { id: "e2", from: "check", fromPort: "snapshot", to: "out", kind: "required", enabled: true },
        },
      });

      const rt = new MessageFlowRuntimeV2({
        topology: graph,
        prefabs,
        archive,
        executors: new DefaultExecutorFactoryV2(),
      });
      const report = await rt.run({
        graphId: graph.id,
        branchId: "main",
        target: { mode: "full" },
        oneshotOnly: true,
      });
      assert.equal(report.status, "completed");
      assert.equal(report.finalReason, "ok");
      assert.match(report.outputs["out"] ?? "", /ONESHOT_SRV_OK/);
    });
  });

  it("supports oneshot_inspect WorkBrowser serving local file_bundle cleanly without any mode toggle", async () => {
    await withTempWorkspace(async (dir) => {
      mkdirSync(join(dir, "dist"), { recursive: true });
      writeFileSync(join(dir, "dist", "index.html"), "<title>STATIC_OK</title>", "utf8");

      const prefabs = new PrefabRegistry({ workspaceDir: dir });
      const archive = new SlotArchiveStore({ workspaceDir: dir });

      const graph = baseGraph({
        nodes: {
          preview: {
            uid: "preview",
            primitive: "script",
            prefabId: "builtin:work-browser",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              workBrowser: {
                displayMode: "headless",
                sourceMode: "file_bundle",
                lifecycleMode: "oneshot_inspect",
                entryPath: "dist/index.html",
              },
            },
          },
          out: {
            uid: "out",
            primitive: "sink",
            prefabId: "builtin:sink-preview",
            lifecycle: "active",
            execMode: "active",
            overrides: { sink: { outputPath: "snap.txt", format: "raw", writeFile: false } },
          },
        },
        edges: {
          e1: { id: "e1", from: "preview", fromPort: "snapshot", to: "out", kind: "required", enabled: true },
        },
      });

      const rt = new MessageFlowRuntimeV2({
        topology: graph,
        prefabs,
        archive,
        executors: new DefaultExecutorFactoryV2(),
      });

      const report = await rt.run({
        graphId: graph.id,
        branchId: "main",
        target: { mode: "full" },
      });

      assert.equal(report.status, "completed");
      assert.equal(report.finalReason, "ok");
      assert.match(report.outputs["out"] ?? "", /STATIC_OK/);
    });
  });
});
