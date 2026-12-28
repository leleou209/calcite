/**
 * 纯 Web 工作台浏览器标签页（`builtin:work-browser`）闭环回归测试：
 * 1. LocalAppHostService：允许本机工作台 iframe 同源自调用（same-site + 自 origin/referer）与 frame-ancestors CSP，严防跨站窃取；
 * 2. workBrowserRegistry：懒加载竞态保底、headless 不弹页、防抖去重、热重载递增、手动关闭不回弹、run 结束清理、同源防误放行；
 * 3. WorkBrowserExecutor：无 Electron hostPort（纯 Web 模式）下正确产出 kind/title/tabId 元数据。
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { startLocalAppHost } from "../../packages/node-agent/src/local-app-host.ts";
import { WorkBrowserExecutor } from "../../packages/node-agent/src/work-browser-executor.ts";
import { createCalciteDaemon } from "../../apps/daemon/src/index.ts";
import {
  extractWorkBrowserMountFromMeta,
  isCrossOriginLoopbackWorkBrowserUrl,
  workBrowserRegistry,
} from "../../apps/workbench/web/src/lib/work-browser-registry.ts";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "calcite-wb-web-tab-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

describe("LocalAppHostService · local Workbench iframe compatibility & security", () => {
  it("adds loopback frame-ancestors CSP on HTML, allows same-site with self Referer/Origin, and still blocks cross-site/other-port theft", async () => {
    await withTempDir(async (dir) => {
      const appDir = join(dir, "app");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "index.html"), "<!doctype html><html><body>OK</body></html>", "utf8");

      const host = await startLocalAppHost({
        workspaceDir: dir,
        rootDir: appDir,
        entryFile: "index.html",
        enableAppBridge: true,
      });

      try {
        // 1. HTML 响应带 frame-ancestors 仅允许本机回环工作台嵌入
        const htmlRes = await fetch(host.entryUrl);
        assert.equal(htmlRes.status, 200);
        const csp = htmlRes.headers.get("content-security-policy") ?? "";
        assert.match(csp, /frame-ancestors 'self' http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*/);

        // 2. 本机 iframe 内请求自身 client.js（带 same-site + 指向自身的 Referer）放行
        const sameSiteSelfRes = await fetch(`${host.origin}/__calcite_bridge__/client.js`, {
          headers: {
            "Sec-Fetch-Site": "same-site",
            Referer: `${host.origin}/index.html`,
          },
        });
        assert.equal(sameSiteSelfRes.status, 200);
        assert.ok((await sameSiteSelfRes.text()).includes("window.calciteBridge"));

        // 3. 来自其它本机端口（如工作台自身）的 same-site 请求必须 403 拦截
        const sameSiteOtherPortRes = await fetch(`${host.origin}/__calcite_bridge__/client.js`, {
          headers: {
            "Sec-Fetch-Site": "same-site",
            Referer: "http://127.0.0.1:19420/",
          },
        });
        assert.equal(sameSiteOtherPortRes.status, 403);

        // 4. same-site 且缺失 Origin/Referer 必须 403 拦截
        const sameSiteNoRefRes = await fetch(`${host.origin}/__calcite_bridge__/client.js`, {
          headers: { "Sec-Fetch-Site": "same-site" },
        });
        assert.equal(sameSiteNoRefRes.status, 403);

        // 5. cross-site 与外站 Referer 仍严格 403
        const crossSiteRes = await fetch(`${host.origin}/__calcite_bridge__/client.js`, {
          headers: { "Sec-Fetch-Site": "cross-site", Referer: `${host.origin}/index.html` },
        });
        assert.equal(crossSiteRes.status, 403);

        const evilRefRes = await fetch(`${host.origin}/__calcite_bridge__/client.js`, {
          headers: { Referer: "https://evil.example/steal.html" },
        });
        assert.equal(evilRefRes.status, 403);
      } finally {
        await host.close();
      }
    });
  });
});

describe("workBrowserRegistry · pure Web Workbench tab lifecycle", () => {
  it("preserves mounts before UI subscribes, skips headless, suppresses view-sync reopen after user close, and cleans up on run end", () => {
    workBrowserRegistry.reset();
    try {
      // 1. headless 绝不自动弹出前台标签页
      assert.equal(
        extractWorkBrowserMountFromMeta({
          runId: "run-1",
          nodeUid: "verify",
          meta: { kind: "work_browser", displayMode: "headless", url: "http://127.0.0.1:51234/index.html" },
        }),
        null,
      );

      // 2. 非 work_browser（如 work_terminal）不会被误提取
      assert.equal(
        extractWorkBrowserMountFromMeta({
          runId: "run-1",
          nodeUid: "term_1",
          meta: { port: 4173, url: "http://127.0.0.1:4173" },
        }),
        null,
      );

      // 3. 在 BrowserDock 尚未挂载订阅前就先 mount，后续订阅/读取仍完整保留（根治懒加载竞态）
      const req = extractWorkBrowserMountFromMeta({
        runId: "run-1",
        nodeUid: "ui_host",
        meta: {
          kind: "work_browser",
          displayMode: "dock_tab",
          url: "http://127.0.0.1:51234/index.html",
          title: "交互界面",
          partition: "persist:calcite-work-browser-ui_host",
        },
      });
      assert.ok(req);
      const first = workBrowserRegistry.mount(req);
      assert.equal(first.opened, true);
      assert.equal(first.entry?.tabId, "work-browser:ui_host");
      assert.equal(first.entry?.reloadSeq, 1);
      assert.equal(workBrowserRegistry.list().length, 1);

      // 4. 短时间同 URL 重复挂载（如 IPC+SSE 双通道）合并且不触发二次刷新
      const dup = workBrowserRegistry.mount(req);
      assert.equal(dup.opened, false);
      assert.equal(dup.entry?.reloadSeq, 1);

      // 5. 显式 reload 递增 reloadSeq
      const reloaded = workBrowserRegistry.reload("ui_host");
      assert.equal(reloaded?.reloadSeq, 2);

      // 6. 用户手动关闭后，fromViewSync 同步不再自动重新弹出
      const removed = workBrowserRegistry.unmount("work-browser:ui_host", { dismissedByUser: true });
      assert.equal(removed?.nodeUid, "ui_host");
      assert.equal(workBrowserRegistry.list().length, 0);
      const viewSyncAttempt = workBrowserRegistry.mount({ ...req, fromViewSync: true });
      assert.equal(viewSyncAttempt.entry, null);
      assert.equal(workBrowserRegistry.list().length, 0);

      // 7. 显式再次执行挂载可重新打开，且 clearForRun 仅清理对应 runId
      workBrowserRegistry.mount(req);
      workBrowserRegistry.mount({
        runId: "run-2",
        nodeUid: "other_ui",
        url: "http://127.0.0.1:51235/index.html",
      });
      assert.equal(workBrowserRegistry.list().length, 2);
      const cleared = workBrowserRegistry.clearForRun("run-1");
      assert.deepEqual(cleared, ["work-browser:ui_host"]);
      assert.deepEqual(workBrowserRegistry.list().map((e) => e.nodeUid), ["other_ui"]);
    } finally {
      workBrowserRegistry.reset();
    }
  });

  it("isCrossOriginLoopbackWorkBrowserUrl allows distinct loopback ports and blocks Workbench self-origin and external origins", () => {
    assert.equal(
      isCrossOriginLoopbackWorkBrowserUrl("http://127.0.0.1:54321/index.html", "http://127.0.0.1:19420"),
      true,
    );
    assert.equal(
      isCrossOriginLoopbackWorkBrowserUrl("http://localhost:54321/app", "http://127.0.0.1:19420"),
      true,
    );
    // 同源（同端口）严禁赋予 allow-same-origin
    assert.equal(
      isCrossOriginLoopbackWorkBrowserUrl("http://127.0.0.1:19420/api/mounts/ws/preview/a.html", "http://127.0.0.1:19420"),
      false,
    );
    // 外网域名不属于回环地址
    assert.equal(
      isCrossOriginLoopbackWorkBrowserUrl("https://example.com/", "http://127.0.0.1:19420"),
      false,
    );
  });
});

describe("WorkBrowserExecutor · pure Web mode metadata", () => {
  it("emits kind/title/tabId in signalMeta without Electron hostPort", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "index.html"), "<!doctype html><html><body>WEB_TAB</body></html>", "utf8");
      const exec = new WorkBrowserExecutor({
        uid: "ui_panel",
        prefabId: "builtin:work-browser",
        config: {
          label: "实时交互面板",
          workBrowser: {
            displayMode: "dock_tab",
            sourceMode: "file_bundle",
            lifecycleMode: "live_host",
            entryPath: "index.html",
            enableAppBridge: true,
          },
        },
        incomingEdges: [],
        outgoingEdges: [],
        requiredIncoming: [],
        optionalIncoming: [],
        errorIncoming: [],
        errorOutgoing: [],
        conditionalOutgoing: {},
        returnIncoming: [],
        returnOutgoing: [],
        isGate: false,
        isSink: false,
      } as any);

      try {
        const res = await exec.execute({
          runId: "run-web-meta",
          nodeUid: "ui_panel",
          cwd: dir,
          input: "",
          portInputs: {},
          blackboardSlice: {},
        } as any);
        assert.equal(res.sustained, true);
        assert.equal(res.signalMeta?.kind, "work_browser");
        assert.equal(res.signalMeta?.title, "实时交互面板");
        assert.equal(res.signalMeta?.tabId, "work-browser:ui_panel");
        assert.equal(res.signalMeta?.displayMode, "dock_tab");
        assert.match(String(res.signalMeta?.url ?? ""), /^http:\/\/127\.0\.0\.1:\d+\/index\.html$/);
      } finally {
        await exec.stopService();
      }
    });
  });

  it("does not prematurely trigger events-port downstream on startup, fails fast on node_failed, and recovers on next invoke", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "index.html"), "<!doctype html><html><body>OK</body></html>", "utf8");
      const daemon = await createCalciteDaemon({
        workspaceDir: dir,
        agentDir: join(dir, "agent"),
        port: 0,
        modelService: null,
        governancePump: false,
        triggerAutoStart: false,
        startProxyGateway: false,
        warmUpCapabilities: false,
        testIsolated: true,
      });

      const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        const res = await daemon.router.dispatch({ id: 1, method, params });
        if ("error" in res) throw new Error(`RPC ${method} failed: ${res.error.message}`);
        return res.result as T;
      };

      try {
        const graphId = "g-wb-events-recover";
        await rpc("workspace.create_graph", { graphId, name: "WB Events Recover" });
        await rpc("graph.apply", {
          graphId,
          baseVersion: 1,
          idempotencyKey: "wb-events-recover-1",
          ops: [
            {
              op: "instantiate_prefab",
              uid: "ui_host",
              prefabId: "builtin:work-browser",
              overrides: {
                label: "UI",
                workBrowser: {
                  displayMode: "dock_tab",
                  sourceMode: "file_bundle",
                  lifecycleMode: "live_host",
                  entryPath: "index.html",
                  enableAppBridge: true,
                },
              },
            },
            {
              op: "instantiate_prefab",
              uid: "worker",
              prefabId: "builtin:script-js",
              overrides: {
                label: "Worker",
                script: {
                  mode: "inline_js",
                  code: `
                    let payload = String(input || "");
                    try { const p = JSON.parse(payload); payload = String(p.data ?? ""); } catch {}
                    if (payload === "boom") throw new Error("intentional_boom");
                    return "OK:" + payload;
                  `,
                },
              },
            },
            {
              op: "add_edge",
              edge: { id: "e1", from: "ui_host", fromPort: "events", to: "worker", toPort: "in", kind: "required", enabled: true },
            },
          ],
        });

        const { runId } = await rpc<{ runId: string }>("run.start", {
          graphId,
          branchId: "main",
          target: { mode: "full" },
        });

        // 等待 ui_host 进入 sustained，拿到 url 与 bridgeToken
        let url = "";
        let token = "";
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          const view = await rpc<{ nodes: Array<{ nodeUid: string; status: string; latestEntry?: number; serviceMeta?: Record<string, unknown> }> }>(
            "run.view",
            { runId },
          );
          const uiNode = view.nodes.find((n) => n.nodeUid === "ui_host");
          if (uiNode?.status === "sustained" && typeof uiNode.serviceMeta?.url === "string") {
            url = uiNode.serviceMeta.url;
            token = String(uiNode.serviceMeta.bridgeToken ?? "");
            // 关键断言：worker 绝不能在启动期被空/URL 载荷提前误触发！
            const workerNode = view.nodes.find((n) => n.nodeUid === "worker");
            assert.ok(
              !workerNode || (workerNode.status === "idle" && workerNode.latestEntry === undefined),
              `events 端口下游在用户未交互前不应启动，实际=${JSON.stringify(workerNode)}`,
            );
            break;
          }
          await new Promise((r) => setTimeout(r, 80));
        }
        assert.ok(url && token, "work-browser should enter sustained with url and bridgeToken");
        const origin = new URL(url).origin;

        // 1. 触发一次失败输入：应在远小于 timeoutMs（10s）内快速返回 500 failed，绝不挂到超时！
        const t0 = Date.now();
        const failRes = await fetch(`${origin}/__calcite_bridge__/invoke`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": token, Origin: origin },
          body: JSON.stringify({ action: "submit", input: "boom", mode: "sync", timeoutMs: 10_000, responseNodeUid: "worker" }),
        });
        const elapsedMs = Date.now() - t0;
        assert.equal(failRes.status, 500);
        const failJson = (await failRes.json()) as Record<string, unknown>;
        assert.equal(failJson.ok, false);
        assert.equal(failJson.status, "failed");
        assert.ok(elapsedMs < 5_000, `node_failed 应毫秒/秒级快速失败而非挂死到超时，实际耗时=${elapsedMs}ms`);

        // 2. 下一次正常交互输入：failed 下游应自动恢复并正常返回结果！
        const okRes = await fetch(`${origin}/__calcite_bridge__/invoke`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": token, Origin: origin },
          body: JSON.stringify({ action: "submit", input: "recover", mode: "sync", timeoutMs: 10_000, responseNodeUid: "worker" }),
        });
        assert.equal(okRes.status, 200);
        const okJson = (await okRes.json()) as Record<string, unknown>;
        assert.equal(okJson.ok, true);
        assert.equal(okJson.output, "OK:recover");

        await rpc("run.stop", { runId });
      } finally {
        await daemon.close("test_end");
      }
    });
  });
});
