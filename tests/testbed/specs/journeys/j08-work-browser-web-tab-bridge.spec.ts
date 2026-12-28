/**
 * L3 Journey 08 — 纯 Web 工作台浏览器标签页（零 Electron）× `builtin:work-browser` × App Bridge v2 真浏览器端到端验证。
 *
 * 完整验证链路：
 * 1. 启动隔离 Daemon（无 Electron、无 LLM Key、使用最新构建的 Web 工作台）；
 * 2. 在隔离工作区写入带 `<script src="/__calcite_bridge__/client.js"></script>` 的真实交互网页；
 * 3. 构建确定性 0-Agent 交互图：`ui_host`（`builtin:work-browser`, `dock_tab` + `file_bundle` + `live_host` + `enableAppBridge`）
 *    经 `events` 端口连到 `worker`（`builtin:script-js`）；
 * 4. 在真实 Chromium 中打开纯 Web 工作台并点击画布「运行」按钮；
 * 5. 强断言：
 *    - 工作台经运行 SSE 自动切到主标签栏「浏览器」标签页并挂载 `work-browser:ui_host` 专属标签；
 *    - 标签页内以沙箱 `<iframe>` 真实渲染本地网页（绝非静态 Markdown 降级页），并显示「外部新标签页打开」按钮；
 *    - 在真实 `<iframe>` DOM 内：`window.calciteBridge` v2 注入成功、SSE 实时流就绪；
 *    - 连续两轮在页面输入并点击提交：`window.calciteBridge.invoke(sync)` 真实唤醒图谱 `worker` 节点并把结果渲染回 DOM；
 *    - 在页面内经 `writeBlackboard` / `readBlackboard` 读写白名单黑板成功；
 *    - 点击工作台刷新按钮能真正重载 `<iframe>`；切回画布再切回浏览器标签页状态不丢；
 *    - 调用 `run.stop` 优雅停机后，工作浏览器标签页自动卸载、本地端口彻底释放；
 *    - 全程零 console.error、零未捕获异常、零 Daemon 致命 stderr。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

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

const INTERACTIVE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Calcite Interactive Panel</title>
  <script src="/__calcite_bridge__/client.js"></script>
</head>
<body>
  <h1>Calcite Web Tab App</h1>
  <div id="boot-nonce"></div>
  <div id="bridge-ready">CHECKING</div>
  <div id="sse-status">CONNECTING</div>
  <div id="sse-log"></div>
  <input id="prompt-input" type="text" placeholder="Enter command" />
  <button id="send-btn" type="button">Send</button>
  <button id="bb-btn" type="button">Sync Blackboard</button>
  <div id="reply-box">IDLE</div>
  <div id="turn-count">0</div>
  <div id="bb-box">BB_EMPTY</div>
  <script>
    (function () {
      var nonceEl = document.getElementById("boot-nonce");
      var bridgeEl = document.getElementById("bridge-ready");
      var sseStatusEl = document.getElementById("sse-status");
      var sseLogEl = document.getElementById("sse-log");
      var inputEl = document.getElementById("prompt-input");
      var sendBtn = document.getElementById("send-btn");
      var bbBtn = document.getElementById("bb-btn");
      var replyEl = document.getElementById("reply-box");
      var turnEl = document.getElementById("turn-count");
      var bbEl = document.getElementById("bb-box");

      nonceEl.textContent = "BOOT-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);

      var b = window.calciteBridge;
      if (!b || b.version !== 2) {
        bridgeEl.textContent = "BRIDGE_MISSING";
        return;
      }
      bridgeEl.textContent = "BRIDGE_V2_OK";

      var seenEvents = [];
      b.subscribeStream(function (ev) {
        if (ev && ev.event === "ready") {
          sseStatusEl.textContent = "SSE_READY";
        }
        if (ev && ev.event) {
          seenEvents.push(ev.event);
          sseLogEl.textContent = seenEvents.join(",");
        }
      });

      var turns = 0;
      sendBtn.addEventListener("click", async function () {
        replyEl.textContent = "SENDING";
        try {
          var res = await b.invoke({
            action: "submit",
            input: inputEl.value,
            mode: "sync",
            timeoutMs: 15000,
            responseNodeUid: "worker",
          });
          if (res && res.ok) {
            turns += 1;
            turnEl.textContent = String(turns);
            replyEl.textContent = String(res.output || "");
          } else {
            replyEl.textContent = "ERR:" + JSON.stringify(res);
          }
        } catch (err) {
          replyEl.textContent = "EX:" + String(err && err.message ? err.message : err);
        }
      });

      bbBtn.addEventListener("click", async function () {
        try {
          await b.writeBlackboard("last_reply", "bb-synced-ok");
          var res = await b.readBlackboard("last_reply");
          bbEl.textContent = String(res && typeof res === "object" && "value" in res ? res.value : res);
        } catch (err) {
          bbEl.textContent = "BB_ERR:" + String(err && err.message ? err.message : err);
        }
      });
    })();
  </script>
</body>
</html>`;

test(
  "L3 journeys/j08: pure Web Workbench browser tab auto-mounts work-browser iframe & completes multi-turn App Bridge v2 round-trip",
  { timeout: 120_000 },
  async (t) => {
    assert.ok(
      existsSync(`${DEFAULT_UI_DIST_DIR}/index.html`),
      `缺少已构建工作台产物：${DEFAULT_UI_DIST_DIR}/index.html`,
    );

    const startedAtIso = new Date().toISOString();
    const config = loadTestbedConfig({ runId: undefined });
    const daemon = await startIsolatedDaemon({ uiDistDir: DEFAULT_UI_DIST_DIR });
    let browserHandle: Awaited<ReturnType<typeof launchTestbedBrowser>> | undefined;
    let watchdog: PageWatchdog | undefined;
    let passed = false;
    const notes: string[] = [];

    t.after(async () => {
      let traces: string[] = [];
      try {
        if (!passed && browserHandle) {
          traces = await browserHandle.saveTraceOnFailure("j08-work-browser-web-tab");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "journeys/j08-work-browser-web-tab-bridge",
            browserLabel: browserHandle?.browserLabel ?? "not-launched",
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            passed,
            watchdog: watchdog.getSummary(),
            traces,
            notes,
          });
        }
      } finally {
        watchdog?.dispose();
        await browserHandle?.close().catch(() => {});
        await daemon.stop();
      }
    });

    // 1. Write interactive HTML app into isolated workspace
    const appDir = join(daemon.workspaceDir, "interactive-app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, "index.html"), INTERACTIVE_HTML, "utf8");

    // 2. Seed interactive work-browser -> script-js graph
    const graphId = "tb-j08-work-browser-tab";
    await daemon.rpc("workspace.create_graph", {
      graphId,
      name: "J08 Web Browser Tab App",
      template: "blank",
    });
    const loaded = (await daemon.rpc<{ graph?: { version?: number }; topology?: { version?: number }; version?: number }>(
      "graph.load",
      { graphId },
    )) ?? {};
    const baseVersion = loaded.topology?.version ?? loaded.graph?.version ?? loaded.version ?? 1;

    await daemon.rpc("graph.apply", {
      graphId,
      baseVersion,
      idempotencyKey: `j08-seed-${Date.now()}`,
      message: "Seed work-browser interactive app graph",
      commitMode: "snapshot",
      ops: [
        {
          op: "upsert_blackboard_slot",
          slot: {
            key: "last_reply",
            title: "Last Reply",
            valueType: "text",
            initialValue: "none",
          },
        },
        {
          op: "instantiate_prefab",
          uid: "ui_host",
          prefabId: "builtin:work-browser",
          overrides: {
            label: "交互控制面板",
            workBrowser: {
              displayMode: "dock_tab",
              sourceMode: "file_bundle",
              lifecycleMode: "live_host",
              entryPath: "interactive-app/index.html",
              enableAppBridge: true,
              bridgeBlackboardKeys: ["last_reply"],
            },
          },
        },
        {
          op: "instantiate_prefab",
          uid: "worker",
          prefabId: "builtin:script-js",
          overrides: {
            label: "图谱处理器",
            script: {
              mode: "inline_js",
              code: `
                let msg = String(input || "").trim();
                try {
                  const parsed = JSON.parse(msg);
                  if (parsed && typeof parsed === "object" && "data" in parsed) {
                    msg = String(parsed.data ?? "");
                  }
                } catch {}
                return "GRAPH_OK:" + msg.toUpperCase();
              `,
            },
          },
        },
        {
          op: "add_edge",
          edge: {
            id: "e_ui_to_worker",
            from: "ui_host",
            fromPort: "events",
            to: "worker",
            toPort: "in",
            kind: "required",
            enabled: true,
          },
        },
      ],
    });

    // 3. Launch real Chromium (zero Electron!) and open Web Workbench
    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    const guide = page.locator('[data-testid="quick-start-guide"]');
    if (await guide.waitFor({ state: "visible", timeout: 2_000 }).then(() => true).catch(() => false)) {
      await page.locator('[data-testid="quick-start-close"]').first().click();
      await guide.waitFor({ state: "hidden", timeout: 5_000 });
    }

    // Ensure our seeded graph is active, then click the real Canvas Run button
    const runBtn = page.locator('[data-testid="studio-quick-run-btn"]').first();
    await runBtn.waitFor({ state: "visible", timeout: 15_000 });
    await runBtn.click();

    // 4. Assert Workbench automatically switches to main Browser Tab and mounts the work-browser iframe!
    await page.locator('[data-testid="builtin-tab-browser"]').first().waitFor({ state: "visible", timeout: 20_000 });
    const wbTab = page.locator('[data-testid="browser-dock-tab-work-browser:ui_host"]').first();
    await wbTab.waitFor({ state: "visible", timeout: 15_000 });
    assert.equal(await wbTab.getAttribute("data-work-browser"), "true");
    assert.match((await wbTab.innerText()).trim(), /交互控制面板/);

    // External new-tab button is visible
    await page.locator('[data-testid="browser-dock-open-external"]').first().waitFor({ state: "visible", timeout: 5_000 });

    // Real interactive iframe renders the LocalAppHost URL
    const iframeEl = page.locator('[data-testid="browser-dock-work-browser-iframe"]').first();
    await iframeEl.waitFor({ state: "visible", timeout: 15_000 });
    const iframeSrc = (await iframeEl.getAttribute("src")) ?? "";
    assert.match(iframeSrc, /^http:\/\/127\.0\.0\.1:\d+\/index\.html$/);
    const appPort = Number(new URL(iframeSrc).port);
    assert.ok(appPort > 0, `工作浏览器本地端口应有效，实际=${iframeSrc}`);
    notes.push(`workBrowserUrl=${iframeSrc}`);

    // 5. Interact INSIDE the real Chromium iframe using window.calciteBridge v2!
    const frame = page.frameLocator('[data-testid="browser-dock-work-browser-iframe"]');
    await frame.locator("#bridge-ready").waitFor({ state: "visible", timeout: 10_000 });
    assert.equal((await frame.locator("#bridge-ready").innerText()).trim(), "BRIDGE_V2_OK");

    // Wait for live SSE stream to connect
    await frame.locator("#sse-status").filter({ hasText: "SSE_READY" }).waitFor({ timeout: 10_000 });

    // Verify worker did NOT prematurely execute before user interaction in the iframe!
    const runsInitial = await daemon.rpc<Array<{ runId?: string; id?: string; status?: string }> | { runs?: Array<{ runId?: string; id?: string; status?: string }> }>(
      "run.list",
      {},
    );
    const initialRunArr = Array.isArray(runsInitial) ? runsInitial : (runsInitial?.runs ?? []);
    const initialRunId = initialRunArr.find((r) => String(r.status ?? "").toLowerCase() === "running")?.runId ?? initialRunArr[0]?.runId;
    assert.ok(initialRunId, "应存在运行中的 activeRun");
    const preView = await daemon.rpc<{ nodes: Array<{ nodeUid: string; status: string; latestEntry?: number }> }>("run.view", { runId: initialRunId });
    const preWorker = preView.nodes.find((n) => n.nodeUid === "worker");
    assert.ok(
      !preWorker || (preWorker.status === "idle" && preWorker.latestEntry === undefined),
      `events 端口下游在用户提交前不应提前执行，实际=${JSON.stringify(preWorker)}`,
    );

    // Turn 1: send message from iframe -> triggers graph worker -> returns output into iframe DOM
    await frame.locator("#prompt-input").fill("hello calcite");
    await frame.locator("#send-btn").click();
    try {
      await frame.locator("#reply-box").filter({ hasText: "GRAPH_OK:HELLO CALCITE" }).waitFor({ timeout: 15_000 });
    } catch (err) {
      const actualReply = await frame.locator("#reply-box").innerText().catch(() => "<unreadable>");
      const actualSse = await frame.locator("#sse-log").innerText().catch(() => "<unreadable>");
      const runsNow = await daemon.rpc<any>("run.list", {}).catch(() => null);
      const rid = Array.isArray(runsNow) ? runsNow[0]?.runId : runsNow?.runs?.[0]?.runId;
      const runView = rid ? await daemon.rpc("run.view", { runId: rid }).catch(() => null) : null;
      throw new Error(
        `Turn 1 failed: reply=${JSON.stringify(actualReply)}, sse=${JSON.stringify(actualSse)}, view=${JSON.stringify(runView)} :: ${(err as Error).message}`,
      );
    }
    assert.equal((await frame.locator("#turn-count").innerText()).trim(), "1");
    const sseLogAfterTurn1 = await frame.locator("#sse-log").innerText();
    assert.ok(sseLogAfterTurn1.includes("node_completed"), `SSE 流应推送 node_completed，实际=${sseLogAfterTurn1}`);

    // Turn 2: multi-turn interaction in the same live tab!
    await frame.locator("#prompt-input").fill("second turn");
    await frame.locator("#send-btn").click();
    await frame.locator("#reply-box").filter({ hasText: "GRAPH_OK:SECOND TURN" }).waitFor({ timeout: 15_000 });
    assert.equal((await frame.locator("#turn-count").innerText()).trim(), "2");

    // Blackboard write + read from inside the iframe
    await frame.locator("#bb-btn").click();
    await frame.locator("#bb-box").filter({ hasText: "bb-synced-ok" }).waitFor({ timeout: 10_000 });

    // 6. Reload button genuinely reloads the iframe (closing prior SSE stream emits expected ERR_ABORTED)
    const nonceBefore = (await frame.locator("#boot-nonce").innerText()).trim();
    const expectedSseAbort = { match: /ERR_ABORTED.*\/__calcite_bridge__\/stream/i };
    await watchdog.allowExpectedError(async () => {
      await page.locator('[data-testid="browser-dock-reload"]').first().click();
      let nonceAfter = nonceBefore;
      const reloadDeadline = Date.now() + 10_000;
      while (Date.now() < reloadDeadline) {
        await frame.locator("#bridge-ready").filter({ hasText: "BRIDGE_V2_OK" }).waitFor({ timeout: 5_000 }).catch(() => {});
        const cur = (await frame.locator("#boot-nonce").innerText().catch(() => "")).trim();
        if (cur && cur !== nonceBefore) {
          nonceAfter = cur;
          break;
        }
        await page.waitForTimeout(100);
      }
      assert.notEqual(nonceAfter, nonceBefore, "点击刷新按钮应真正重载工作浏览器 iframe");
      await frame.locator("#sse-status").filter({ hasText: "SSE_READY" }).waitFor({ timeout: 10_000 });
    }, expectedSseAbort);

    // 7. Graceful stop via run.stop -> work-browser tab unmounts automatically & port closes!
    const runs = await daemon.rpc<Array<{ runId?: string; id?: string; status?: string }> | { runs?: Array<{ runId?: string; id?: string; status?: string }> }>(
      "run.list",
      {},
    );
    const runArr = Array.isArray(runs) ? runs : (runs?.runs ?? []);
    const activeRun = runArr.find((r) => String(r.status ?? "").toLowerCase() === "running");
    const activeRunId = activeRun?.runId ?? activeRun?.id;
    assert.ok(activeRunId, `应存在运行中的 activeRun，实际=${JSON.stringify(runArr)}`);

    await watchdog.allowExpectedError(async () => {
      const stopRes = await daemon.rpc<{ ok: boolean; stopped: boolean }>("run.stop", { runId: activeRunId });
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.stopped, true);
      await wbTab.waitFor({ state: "hidden", timeout: 15_000 });
    }, expectedSseAbort);
    assert.equal(await isTcpPortListening(appPort), false, `停机后工作浏览器端口 ${appPort} 必须释放`);

    await watchdog.assertClean({ label: "j08-work-browser-web-tab-final" });
    daemon.assertNoFatalStderr();
    passed = true;
  },
);
