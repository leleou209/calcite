/**
 * Wave 29 · Daemon / RPC / Audit RunViewProjector / ElectronWorkBrowserHost 全链路验证。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { RunViewProjector } from "@calcite/audit";
import type { RunMetaFile } from "@calcite/contract";
import { createCalciteDaemon } from "../../apps/daemon/src/index.ts";
import {
  ElectronWorkBrowserHost,
  normalizeWorkBrowserPartition,
  validateWorkBrowserHttpUrl,
  type WorkBrowserWindowLike,
} from "../../apps/desktop/src/work-browser-host.ts";
import type { WorkBrowserWindowMountRequest } from "@calcite/node-agent";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "calcite-w29-daemon-"));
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

async function waitUntil(
  check: () => Promise<boolean> | boolean,
  timeoutMs = 8_000,
  intervalMs = 80,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

describe("Wave 29 · RunViewProjector sustained & return_loop projection", () => {
  it("projects node_sustained, activeServices, serviceMeta, node_service_stopped, and time-travel", () => {
    const projector = new RunViewProjector();
    const run: RunMetaFile = {
      schemaVersion: 2,
      runId: "run-w29-1",
      graphId: "g-app",
      graphVersion: 1,
      branchId: "main",
      goal: { text: "boot app", source: "user_supplied" },
      status: "running",
      createdAt: 1000,
    };

    const events = [
      { seq: 1, type: "run_started", timestamp: 1000 },
      { seq: 2, type: "node_started", nodeId: "backend", timestamp: 1010 },
      {
        seq: 3,
        type: "node_sustained",
        nodeId: "backend",
        timestamp: 1050,
        data: { entry: 1, signalMeta: { port: 4173, url: "http://127.0.0.1:4173" } },
      },
      { seq: 4, type: "run_sustained_idle", timestamp: 1060, data: { activeServices: ["backend"] } },
      { seq: 5, type: "node_service_stopped", nodeId: "backend", timestamp: 2000, data: { reason: "stopped_by_user" } },
      { seq: 6, type: "run_ended", timestamp: 2010, data: { status: "completed", finalReason: "stopped_by_user" } },
    ];

    // 时间旅行到 seq=4：backend 必须处于 sustained，且 activeServices 包含 backend
    const liveView = projector.project({
      run,
      events,
      traces: [],
      slots: [],
      asOfSeq: 4,
    });
    assert.equal(liveView.status, "running");
    assert.deepEqual(liveView.activeServices, ["backend"]);
    const liveBackend = liveView.nodes.find((n) => n.nodeUid === "backend");
    assert.equal(liveBackend?.status, "sustained");
    assert.equal(liveBackend?.serviceMeta?.port, 4173);

    // 终态投影（seq=6）：backend 已转为 complete，activeServices 消失
    const doneView = projector.project({
      run: { ...run, status: "completed", finalReason: "stopped_by_user", endedAt: 2010 },
      events,
      traces: [],
      slots: [],
    });
    assert.equal(doneView.status, "completed");
    assert.equal(doneView.finalReason, "stopped_by_user");
    assert.equal(doneView.activeServices, undefined);
    assert.equal(doneView.nodes.find((n) => n.nodeUid === "backend")?.status, "complete");
  });
});

describe("Wave 29 · Daemon & RPC sustained lifecycle (run.stop / run.emit_signal / daemon.close)", () => {
  it("runs a real 0-Agent app via RPC, exposes activeServices in run.view, and stops gracefully via run.stop", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(
        join(dir, "live-app.mjs"),
        [
          'import { createServer } from "node:http";',
          'const s = createServer((_req, res) => { res.writeHead(200); res.end("DAEMON_W29_OK"); });',
          's.listen(0, "127.0.0.1", () => console.log("READY http://127.0.0.1:" + s.address().port));',
        ].join("\n"),
        "utf8",
      );

      const mounted: WorkBrowserWindowMountRequest[] = [];
      const unmounted: string[] = [];
      let livePort = 0;

      const daemon = await createCalciteDaemon({
        workspaceDir: dir,
        port: 0,
        modelService: null,
        governancePump: false,
        triggerAutoStart: false,
        testIsolated: true,
        workBrowserHost: {
          async mount(req) {
            mounted.push(req);
            livePort = Number(new URL(req.url).port);
            return { ok: true, tabId: `tab:${req.nodeUid}` };
          },
          async unmount(uid) {
            unmounted.push(uid);
          },
        },
      });

      try {
        const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
          const res = await daemon.router.dispatch({ id: 1, method, params });
          if ("error" in res) {
            throw new Error(`RPC ${method} failed: ${res.error.message}`);
          }
          return res.result as T;
        };

        await rpc("workspace.create_graph", { graphId: "g-live-rpc", name: "Live RPC App" });
        await rpc("graph.apply", {
          graphId: "g-live-rpc",
          baseVersion: 1,
          idempotencyKey: "w29-live-rpc-1",
          ops: [
            {
              op: "instantiate_prefab",
              uid: "backend",
              prefabId: "builtin:work-terminal",
              overrides: {
                workTerminal: {
                  steps: [
                    { id: "s1", label: "srv", command: "node live-app.mjs", longRunning: true, timeoutMs: 15_000 },
                  ],
                  readiness: { kind: "stdout_regex", pattern: "READY http://127\\.0\\.0\\.1:(\\d+)" },
                },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "frontend",
              prefabId: "builtin:work-browser",
              overrides: {
                workBrowser: {
                  displayMode: "standalone_window",
                  sourceMode: "port_watch",
                  lifecycleMode: "live_host",
                  watchPath: "/",
                },
              },
            },
            {
              op: "add_edge",
              edge: {
                id: "e1",
                from: "backend",
                fromPort: "sustained",
                to: "frontend",
                toPort: "url",
                kind: "required",
                enabled: true,
              },
            },
          ],
        });

        const { runId } = await rpc<{ runId: string }>("run.start", {
          graphId: "g-live-rpc",
          branchId: "main",
          target: { mode: "full" },
        });

        const ready = await waitUntil(() => mounted.length === 1 && livePort > 0, 10_000);
        assert.equal(ready, true, "work_browser should mount on backend live port");

        // run.view 必须看到 sustained 节点与 activeServices
        const viewReady = await waitUntil(async () => {
          const v = await rpc<{ activeServices?: string[] }>("run.view", { runId });
          return Array.isArray(v.activeServices) && v.activeServices.includes("backend") && v.activeServices.includes("frontend");
        }, 5_000);
        assert.equal(viewReady, true, "run.view should expose activeServices");

        // run.emit_signal 注入外部信号不抛错
        const sigRes = await rpc<{ ok: boolean }>("run.emit_signal", {
          runId,
          nodeUid: "frontend",
          kind: "heartbeat",
          content: "ui_ping",
        });
        assert.equal(sigRes.ok, true);

        // run.stop 优雅停机：终态 completed / stopped_by_user，卸载宿主，释放端口
        const stopRes = await rpc<{ ok: boolean; stopped: boolean }>("run.stop", { runId });
        assert.equal(stopRes.ok, true);
        assert.equal(stopRes.stopped, true);

        const finalView = await rpc<{ status: string; finalReason?: string; activeServices?: string[] }>("run.view", { runId });
        assert.equal(finalView.status, "completed");
        assert.equal(finalView.finalReason, "stopped_by_user");
        assert.equal(finalView.activeServices, undefined);
        assert.deepEqual(unmounted, ["frontend"]);
        assert.equal(await isTcpPortListening(livePort), false, "live port must be freed after run.stop");
      } finally {
        await daemon.close("test_end");
      }
    });
  });

  it("cleanly stops sustained services and frees ports on daemon.close() with zero orphan processes", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(
        join(dir, "srv-close.mjs"),
        [
          'import { createServer } from "node:http";',
          'const s = createServer((_req, res) => { res.writeHead(200); res.end("CLOSE_OK"); });',
          's.listen(0, "127.0.0.1", () => console.log("READY http://127.0.0.1:" + s.address().port));',
        ].join("\n"),
        "utf8",
      );

      let livePort = 0;
      const daemon = await createCalciteDaemon({
        workspaceDir: dir,
        port: 0,
        modelService: null,
        governancePump: false,
        triggerAutoStart: false,
        testIsolated: true,
      });

      let closed = false;
      try {
        const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
          const res = await daemon.router.dispatch({ id: 1, method, params });
          if ("error" in res) throw new Error(res.error.message);
          return res.result as T;
        };

        await rpc("workspace.create_graph", { graphId: "g-close-test", name: "Close Test" });
        await rpc("graph.apply", {
          graphId: "g-close-test",
          baseVersion: 1,
          idempotencyKey: "w29-close-test-1",
          ops: [
            {
              op: "instantiate_prefab",
              uid: "srv",
              prefabId: "builtin:work-terminal",
              overrides: {
                workTerminal: {
                  steps: [
                    { id: "s1", label: "srv", command: "node srv-close.mjs", longRunning: true, timeoutMs: 15_000 },
                  ],
                  readiness: { kind: "stdout_regex", pattern: "READY http://127\\.0\\.0\\.1:(\\d+)" },
                },
              },
            },
          ],
        });

        const { runId } = await rpc<{ runId: string }>("run.start", {
          graphId: "g-close-test",
          branchId: "main",
          target: { mode: "full" },
        });

        const ready = await waitUntil(async () => {
          const v = await rpc<{ nodes: Array<{ nodeUid: string; status: string; serviceMeta?: { port?: number } }> }>("run.view", { runId });
          const node = v.nodes.find((n) => n.nodeUid === "srv");
          if (node?.status === "sustained" && typeof node.serviceMeta?.port === "number") {
            livePort = node.serviceMeta.port;
            return true;
          }
          return false;
        }, 10_000);
        assert.equal(ready, true, "srv should enter sustained with port");
        assert.equal(await isTcpPortListening(livePort), true);

        // 直接关闭 daemon：必须自动优雅停机常驻进程并释放端口
        closed = true;
        await daemon.close("desktop-quit");
        assert.equal(await isTcpPortListening(livePort), false, "daemon.close must tear down sustained child process tree");
      } finally {
        if (!closed) await daemon.close("test_cleanup");
      }
    });
  });
});

describe("Wave 29 · ElectronWorkBrowserHost security & display modes", () => {
  it("enforces http/https whitelist, isolated partitions, dock_tab IPC, standalone/headless windows, and disposeAll", async () => {
    assert.equal(validateWorkBrowserHttpUrl("file:///etc/passwd").ok, false);
    assert.equal(validateWorkBrowserHttpUrl("javascript:alert(1)").ok, false);
    assert.equal(validateWorkBrowserHttpUrl("http://127.0.0.1:4173/").ok, true);
    assert.match(normalizeWorkBrowserPartition("default", "wb_1"), /^persist:calcite-work-browser-/);

    const createdWindows: Array<{ opts: { title: string; show: boolean; partition: string }; win: WorkBrowserWindowLike; closed: boolean; loaded: string[]; listeners: Record<string, Array<() => void>> }> = [];
    const ipcEvents: Array<{ channel: string; payload: Record<string, unknown> }> = [];
    const closedUids: string[] = [];

    const host = new ElectronWorkBrowserHost({
      createWindow: (opts) => {
        const record = {
          opts,
          closed: false,
          loaded: [] as string[],
          listeners: {} as Record<string, Array<() => void>>,
          win: null as unknown as WorkBrowserWindowLike,
        };
        const win: WorkBrowserWindowLike = {
          isDestroyed: () => record.closed,
          loadURL: async (url) => { record.loaded.push(url); },
          show: () => {},
          focus: () => {},
          close: () => {
            if (record.closed) return;
            record.closed = true;
            for (const fn of record.listeners.closed ?? []) fn();
          },
          destroy: () => {
            if (record.closed) return;
            record.closed = true;
            for (const fn of record.listeners.closed ?? []) fn();
          },
          webContents: {
            isDestroyed: () => record.closed,
            reload: () => {},
            executeJavaScript: async <T>() => ({ title: "Demo App", text: "Hello Calcite" } as unknown as T),
          },
          on: (ev, fn) => {
            record.listeners[ev] ??= [];
            record.listeners[ev]!.push(fn as () => void);
          },
        };
        record.win = win;
        createdWindows.push(record);
        return win;
      },
      sendToMainWindow: (channel, payload) => {
        ipcEvents.push({ channel, payload });
        return true;
      },
      onWindowClosed: (uid) => {
        closedUids.push(uid);
      },
    });

    // 1. 拒绝 file://
    const rejected = await host.mount({
      nodeUid: "bad",
      displayMode: "standalone_window",
      url: "file:///C:/Windows/win.ini",
      partition: "persist:calcite-work-browser-bad",
    });
    assert.equal(rejected.ok, false);

    // 2. dock_tab 经由白名单 IPC 挂载与卸载
    const tabRes = await host.mount({
      nodeUid: "tab_node",
      displayMode: "dock_tab",
      url: "http://127.0.0.1:4173/",
      title: "My App",
      partition: "persist:calcite-work-browser-tab_node",
    });
    assert.equal(tabRes.ok, true);
    assert.equal(ipcEvents[0]?.channel, "calcite:workBrowserMount");
    await host.reload("tab_node");
    assert.equal(ipcEvents[1]?.channel, "calcite:workBrowserReload");

    // 3. standalone_window & headless
    const winRes = await host.mount({
      nodeUid: "win_node",
      displayMode: "standalone_window",
      url: "http://127.0.0.1:4173/app",
      partition: "custom",
    });
    assert.equal(winRes.ok, true);
    assert.equal(createdWindows[0]?.opts.show, true);
    assert.match(createdWindows[0]!.opts.partition, /^persist:calcite-work-browser-/);
    const snap = await host.snapshot("win_node");
    assert.equal(snap?.title, "Demo App");

    const headRes = await host.mount({
      nodeUid: "head_node",
      displayMode: "headless",
      url: "http://127.0.0.1:4173/check",
      partition: "persist:calcite-work-browser-head_node",
    });
    assert.equal(headRes.ok, true);
    assert.equal(createdWindows[1]?.opts.show, false);

    // 模拟用户手动关窗触发回调
    createdWindows[0]!.win.close();
    assert.deepEqual(closedUids, ["win_node"]);

    // disposeAll 回收全部剩余窗口与 dock_tab
    await host.disposeAll();
    assert.deepEqual(host.listMountedNodeUids(), []);
    assert.equal(createdWindows[1]?.closed, true);
    assert.ok(ipcEvents.some((e) => e.channel === "calcite:workBrowserUnmount"));
  });
});

describe("Wave 29 · Cross-run persistent blackboard (persistAcrossRuns) + live App Bridge", () => {
  it("persists App Bridge writes across run.stop, archive.clear_all, and restart while clearing ephemeral slots", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "index.html"), "<html><body>BRIDGE_APP</body></html>", "utf8");

      let currentUrl = "";
      let currentToken = "";

      const daemon = await createCalciteDaemon({
        workspaceDir: dir,
        port: 0,
        modelService: null,
        governancePump: false,
        triggerAutoStart: false,
        testIsolated: true,
        workBrowserHost: {
          async mount(req) {
            currentUrl = req.url;
            return { ok: true, tabId: `tab:${req.nodeUid}` };
          },
          async unmount() {},
        },
      });

      try {
        const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
          const res = await daemon.router.dispatch({ id: 1, method, params });
          if ("error" in res) throw new Error(`RPC ${method} failed: ${res.error.message}`);
          return res.result as T;
        };

        await rpc("workspace.create_graph", { graphId: "g-persist-bb", name: "Persist BB App" });
        await rpc("graph.apply", {
          graphId: "g-persist-bb",
          baseVersion: 1,
          idempotencyKey: "w29-bb-init-1",
          ops: [
            {
              op: "upsert_blackboard_slot",
              slot: {
                key: "app_notes",
                title: "App Notes",
                valueType: "json",
                initialValue: { count: 1 },
                persistAcrossRuns: true,
              },
            },
            {
              op: "upsert_blackboard_slot",
              slot: {
                key: "temp_flag",
                title: "Temp Flag",
                valueType: "json",
                initialValue: { ephemeral: true },
                persistAcrossRuns: false,
              },
            },
            {
              op: "instantiate_prefab",
              uid: "app",
              prefabId: "builtin:work-browser",
              overrides: {
                workBrowser: {
                  displayMode: "dock_tab",
                  sourceMode: "file_bundle",
                  lifecycleMode: "live_host",
                  entryPath: "index.html",
                  enableAppBridge: true,
                  bridgeBlackboardKeys: ["app_notes", "temp_flag"],
                },
              },
            },
          ],
        });

        // ── Run #1：启动、读取种子值、经由 App Bridge 写入新值并实时读回 ──
        const r1 = await rpc<{ runId: string }>("run.start", {
          graphId: "g-persist-bb",
          branchId: "main",
          target: { mode: "full" },
        });
        const ready1 = await waitUntil(async () => {
          const v = await rpc<{ nodes: Array<{ nodeUid: string; status: string; serviceMeta?: { bridgeToken?: string } }> }>("run.view", { runId: r1.runId });
          const appNode = v.nodes.find((n) => n.nodeUid === "app");
          if (appNode?.status === "sustained" && typeof appNode.serviceMeta?.bridgeToken === "string") {
            currentToken = appNode.serviceMeta.bridgeToken;
            return true;
          }
          return false;
        }, 8_000);
        assert.equal(ready1, true, "Run #1 work_browser should enter sustained with bridgeToken");

        const origin = new URL(currentUrl).origin;
        const read1 = await fetch(`${origin}/__calcite_bridge__/blackboard/app_notes`, {
          headers: { "X-Calcite-Bridge-Token": currentToken },
        });
        assert.equal(read1.status, 200);
        assert.deepEqual((await read1.json() as { value: unknown }).value, { count: 1 });

        const write1 = await fetch(`${origin}/__calcite_bridge__/blackboard/app_notes`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Calcite-Bridge-Token": currentToken,
            Origin: origin,
          },
          body: JSON.stringify({ value: { count: 42 } }),
        });
        assert.equal(write1.status, 200);

        // 同一运行内实时读回必须立刻拿到 { count: 42 }（绝非启动期静态快照）
        const readLive = await fetch(`${origin}/__calcite_bridge__/blackboard/app_notes`, {
          headers: { "X-Calcite-Bridge-Token": currentToken },
        });
        assert.deepEqual((await readLive.json() as { value: unknown }).value, { count: 42 });

        // 同时写入普通非持久槽位
        const writeTemp = await fetch(`${origin}/__calcite_bridge__/blackboard/temp_flag`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Calcite-Bridge-Token": currentToken,
            Origin: origin,
          },
          body: JSON.stringify({ value: { ephemeral: "modified" } }),
        });
        assert.equal(writeTemp.status, 200);

        // 停机 + 清空运行留档（archive.clear_all 必须保留 persistAcrossRuns=true 的 app_notes，清空 temp_flag）
        await rpc("run.stop", { runId: r1.runId });
        await rpc("archive.clear_all", { graphId: "g-persist-bb", branchId: "main" });

        // ── Run #2：重启应用后，持久黑板仍保持 { count: 42 }，临时槽位恢复种子值 ──
        currentToken = "";
        const r2 = await rpc<{ runId: string }>("run.start", {
          graphId: "g-persist-bb",
          branchId: "main",
          target: { mode: "full" },
        });
        const ready2 = await waitUntil(async () => {
          const v = await rpc<{ nodes: Array<{ nodeUid: string; status: string; serviceMeta?: { bridgeToken?: string } }> }>("run.view", { runId: r2.runId });
          const appNode = v.nodes.find((n) => n.nodeUid === "app");
          if (appNode?.status === "sustained" && typeof appNode.serviceMeta?.bridgeToken === "string") {
            currentToken = appNode.serviceMeta.bridgeToken;
            return true;
          }
          return false;
        }, 8_000);
        assert.equal(ready2, true, "Run #2 work_browser should restart cleanly");

        const origin2 = new URL(currentUrl).origin;
        const read2Persist = await fetch(`${origin2}/__calcite_bridge__/blackboard/app_notes`, {
          headers: { "X-Calcite-Bridge-Token": currentToken },
        });
        assert.deepEqual(
          (await read2Persist.json() as { value: unknown }).value,
          { count: 42 },
          "persistAcrossRuns=true slot must survive run.stop + archive.clear_all + restart",
        );

        const read2Temp = await fetch(`${origin2}/__calcite_bridge__/blackboard/temp_flag`, {
          headers: { "X-Calcite-Bridge-Token": currentToken },
        });
        assert.deepEqual(
          (await read2Temp.json() as { value: unknown }).value,
          { ephemeral: true },
          "non-persistent slot should reset to initialValue after clear_all",
        );

        await rpc("run.stop", { runId: r2.runId });
      } finally {
        await daemon.close("test_end");
      }
    });
  });
});
