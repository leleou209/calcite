/**
 * L3 Journey 09 — 真实 Chromium 端到端验证「用图组成全栈应用」：
 * 1. 工作区内构建多文件 TypeScript 代码模块（nodes/shared.ts + nodes/auth.ts + nodes/orders.ts + node_modules/demo-calc-lib）；
 * 2. 在真实 Web 工作台打开画布，点选 `orders` 代码节点 → 在 Inspector 中验证 `entryFile = nodes/orders.ts` →
 *    点击「</> 在代码编辑器打开」真实拉起 Monaco 编辑器并验证后台 TypeScript LSP 跨文件解析与跳转定义；
 * 3. 点击运行 → 工作台自动切换至主标签栏「浏览器」标签页并挂载前端 WebApp `<iframe>`；
 * 4. 在真实 `<iframe>` 中连续提交两笔订单 → 驱动 `auth.ts` → `orders.ts`（跨文件 import `./auth.ts` + `./shared.ts` + `demo-calc-lib`）
 *    两轮均正常算价回包并更新黑板；
 * 5. `run.stop` 优雅停机后标签页自动卸载、端口释放，全程零 console.error / 零未捕获异常。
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

const ORDER_APP_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Graph Order App</title>
  <script src="/__calcite_bridge__/client.js"></script>
</head>
<body>
  <h1>Graph Order WebApp</h1>
  <div id="status">BOOTING</div>
  <input id="item-input" value="Latte" />
  <input id="qty-input" value="2" />
  <input id="price-input" value="25.5" />
  <button id="submit-order" type="button">Submit Order</button>
  <div id="invoice-out">NONE</div>
  <div id="order-turns">0</div>
  <script>
    (function () {
      var statusEl = document.getElementById("status");
      var outEl = document.getElementById("invoice-out");
      var turnsEl = document.getElementById("order-turns");
      var b = window.calciteBridge;
      if (!b || b.version !== 2) { statusEl.textContent = "NO_BRIDGE"; return; }
      b.subscribeStream(function (ev) {
        if (ev && ev.event === "ready") statusEl.textContent = "APP_READY";
      });
      var turns = 0;
      document.getElementById("submit-order").addEventListener("click", async function () {
        outEl.textContent = "SUBMITTING";
        try {
          var res = await b.invoke({
            action: "order",
            input: {
              token: "vip-2026",
              item: document.getElementById("item-input").value,
              qty: Number(document.getElementById("qty-input").value),
              price: Number(document.getElementById("price-input").value),
            },
            mode: "sync",
            timeoutMs: 15000,
            responseNodeUid: "orders",
          });
          if (res && res.ok) {
            turns += 1;
            turnsEl.textContent = String(turns);
            outEl.textContent = String(res.output || "");
          } else {
            outEl.textContent = "ERR:" + JSON.stringify(res);
          }
        } catch (err) {
          outEl.textContent = "EX:" + String(err && err.message ? err.message : err);
        }
      });
    })();
  </script>
</body>
</html>`;

test(
  "L3 journeys/j09: file-backed TS module nodes (sibling import + node_modules + Monaco/LSP) wired to WebApp browser tab",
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
          traces = await browserHandle.saveTraceOnFailure("j09-graph-app-modules");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "journeys/j09-graph-app-modules-and-langgraph-tab",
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

    // 1. Seed real multi-file TypeScript project + node_modules library + WebApp HTML
    const ws = daemon.workspaceDir;
    writeFileSync(join(ws, "package.json"), JSON.stringify({ name: "j09-order-app", type: "module" }), "utf8");
    writeFileSync(
      join(ws, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          allowImportingTsExtensions: true,
          noEmit: true,
          strict: true,
        },
      }),
      "utf8",
    );
    const pkgDir = join(ws, "node_modules", "demo-calc-lib");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "demo-calc-lib", version: "1.0.0", type: "module", exports: "./index.js" }), "utf8");
    writeFileSync(join(pkgDir, "index.js"), "export function computeTotal(q, p) { return Math.round(q * p * 100) / 100; }\n", "utf8");
    writeFileSync(join(pkgDir, "index.d.ts"), "export declare function computeTotal(q: number, p: number): number;\n", "utf8");

    const nodesDir = join(ws, "nodes");
    mkdirSync(nodesDir, { recursive: true });
    writeFileSync(
      join(nodesDir, "shared.ts"),
      `export interface OrderPayload { token: string; item: string; qty: number; price: number; }\n` +
        `export function formatMoney(n: number): string { return "CNY " + n.toFixed(2); }\n`,
      "utf8",
    );
    writeFileSync(
      join(nodesDir, "auth.ts"),
      `import type { OrderPayload } from "./shared.ts";\n` +
        `export function verifyToken(t: string): boolean { return t === "vip-2026"; }\n` +
        `export default async function run(ctx: { input: unknown }) {\n` +
        `  const raw = typeof ctx.input === "string" ? JSON.parse(ctx.input) : ctx.input;\n` +
        `  const order = (raw && typeof raw === "object" && "data" in raw ? raw.data : raw) as OrderPayload;\n` +
        `  if (!verifyToken(order.token)) throw new Error("unauthorized");\n` +
        `  return { content: JSON.stringify({ ...order, verified: true }) };\n` +
        `}\n`,
      "utf8",
    );
    writeFileSync(
      join(nodesDir, "orders.ts"),
      `import { computeTotal } from "demo-calc-lib";\n` +
        `import { verifyToken } from "./auth.ts";\n` +
        `import { formatMoney, type OrderPayload } from "./shared.ts";\n` +
        `export async function handleOrder(ctx: { input: unknown }) {\n` +
        `  const order = (typeof ctx.input === "string" ? JSON.parse(ctx.input) : ctx.input) as OrderPayload & { verified?: boolean };\n` +
        `  if (!order.verified || !verifyToken(order.token)) throw new Error("unverified");\n` +
        `  return "INVOICE:" + order.item + ":" + formatMoney(computeTotal(order.qty, order.price));\n` +
        `}\n`,
      "utf8",
    );

    const appDir = join(ws, "app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, "index.html"), ORDER_APP_HTML, "utf8");

    // 2. Seed graph connecting WebApp -> auth.ts -> orders.ts
    const graphId = "tb-j09-graph-app";
    await daemon.rpc("workspace.create_graph", { graphId, name: "J09 Graph Modules App", template: "blank" });
    const loaded = (await daemon.rpc<{ graph?: { version?: number }; topology?: { version?: number }; version?: number }>("graph.load", { graphId })) ?? {};
    const baseVersion = loaded.topology?.version ?? loaded.graph?.version ?? loaded.version ?? 1;
    await daemon.rpc("graph.apply", {
      graphId,
      baseVersion,
      idempotencyKey: `j09-seed-${Date.now()}`,
      message: "Seed file-backed TS module graph app",
      commitMode: "snapshot",
      ops: [
        {
          op: "instantiate_prefab",
          uid: "ui_host",
          prefabId: "builtin:work-browser",
          overrides: {
            label: "订单工作台",
            workBrowser: {
              displayMode: "dock_tab",
              sourceMode: "file_bundle",
              lifecycleMode: "live_host",
              entryPath: "app/index.html",
              enableAppBridge: true,
            },
          },
        },
        {
          op: "instantiate_prefab",
          uid: "auth",
          prefabId: "builtin:script-js",
          overrides: { label: "鉴权节点", script: { runtime: "js", command: "", entryFile: "nodes/auth.ts" } },
        },
        {
          op: "instantiate_prefab",
          uid: "orders",
          prefabId: "builtin:script-js",
          overrides: { label: "订单计价节点", script: { runtime: "js", command: "", entryFile: "nodes/orders.ts", exportName: "handleOrder" } },
        },
        {
          op: "add_edge",
          edge: { id: "e1", from: "ui_host", fromPort: "events", to: "auth", toPort: "in", kind: "required", enabled: true },
        },
        {
          op: "add_edge",
          edge: { id: "e2", from: "auth", fromPort: "out", to: "orders", toPort: "in", kind: "required", enabled: true },
        },
      ],
    });

    // 3. Verify live Daemon HTTP LSP endpoint resolves cross-file TS definition for nodes/orders.ts -> nodes/auth.ts
    const lspDefRes = await fetch(`${daemon.baseUrl}/api/lsp/definition`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${daemon.token}` },
      body: JSON.stringify({ path: "nodes/orders.ts", line: 2, column: 12 }),
    });
    assert.equal(lspDefRes.status, 200);
    const lspDefJson = (await lspDefRes.json()) as { locations?: Array<{ path: string }> };
    assert.ok(
      lspDefJson.locations?.some((loc) => loc.path.replace(/\\/g, "/").endsWith("nodes/auth.ts")),
      `Daemon /api/lsp/definition 应解析到 nodes/auth.ts，实际=${JSON.stringify(lspDefJson)}`,
    );

    // 4. Open real Chromium Web Workbench, verify node -> Monaco Code Editor opening, then run & interact!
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

    // Double-click `orders` node on canvas -> open Inspector -> click `</> 在代码编辑器打开` -> Monaco opens nodes/orders.ts!
    const ordersNodeCard = page.locator('[data-id="orders"]').first();
    await ordersNodeCard.waitFor({ state: "visible", timeout: 15_000 });
    await ordersNodeCard.dblclick();
    const entryInput = page.locator('[data-testid="inspector-script-entry-file"]').first();
    await entryInput.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await entryInput.inputValue(), "nodes/orders.ts");

    await page.locator('[data-testid="inspector-open-script-file-editor"]').first().click();
    await page.locator('[data-testid="editor-workbench-surface"], [data-testid="monaco-code-mount"], .monaco-editor').first().waitFor({ state: "visible", timeout: 15_000 });
    notes.push("opened nodes/orders.ts in Monaco code editor from node Inspector");

    // Switch back to Canvas tab and click Run!
    const canvasTab = page.locator('[data-testid^="wb-tab-"]').filter({ hasText: "J09 Graph Modules App" }).first();
    await canvasTab.click();
    const runBtn = page.locator('[data-testid="studio-quick-run-btn"]').first();
    await runBtn.waitFor({ state: "visible", timeout: 10_000 });
    await runBtn.click();

    // 5. Workbench auto-opens main Browser Tab with Order WebApp iframe
    await page.locator('[data-testid="builtin-tab-browser"]').first().waitFor({ state: "visible", timeout: 20_000 });
    const wbTab = page.locator('[data-testid="browser-dock-tab-work-browser:ui_host"]').first();
    await wbTab.waitFor({ state: "visible", timeout: 15_000 });

    const iframeEl = page.locator('[data-testid="browser-dock-work-browser-iframe"]').first();
    await iframeEl.waitFor({ state: "visible", timeout: 15_000 });
    const iframeSrc = (await iframeEl.getAttribute("src")) ?? "";
    const appPort = Number(new URL(iframeSrc).port);
    assert.ok(appPort > 0);

    const frame = page.frameLocator('[data-testid="browser-dock-work-browser-iframe"]');
    await frame.locator("#status").filter({ hasText: "APP_READY" }).waitFor({ timeout: 10_000 });

    // Order Turn 1: Latte x 2 @ 25.5 = CNY 51.00
    await frame.locator("#submit-order").click();
    await frame.locator("#invoice-out").filter({ hasText: "INVOICE:Latte:CNY 51.00" }).waitFor({ timeout: 15_000 });
    assert.equal((await frame.locator("#order-turns").innerText()).trim(), "1");

    // Order Turn 2: Matcha x 4 @ 19.25 = CNY 77.00 (proves multi-hop auth.ts -> orders.ts reruns cleanly!)
    await frame.locator("#item-input").fill("Matcha");
    await frame.locator("#qty-input").fill("4");
    await frame.locator("#price-input").fill("19.25");
    await frame.locator("#submit-order").click();
    await frame.locator("#invoice-out").filter({ hasText: "INVOICE:Matcha:CNY 77.00" }).waitFor({ timeout: 15_000 });
    assert.equal((await frame.locator("#order-turns").innerText()).trim(), "2");

    // 6. Clean stop -> tab unmounts & port frees
    const runs = await daemon.rpc<Array<{ runId?: string; id?: string; status?: string }> | { runs?: Array<{ runId?: string; id?: string; status?: string }> }>("run.list", {});
    const runArr = Array.isArray(runs) ? runs : (runs?.runs ?? []);
    const activeRunId = runArr.find((r) => String(r.status ?? "").toLowerCase() === "running")?.runId ?? runArr[0]?.runId;
    assert.ok(activeRunId);

    await watchdog.allowExpectedError(async () => {
      await daemon.rpc("run.stop", { runId: activeRunId });
      await wbTab.waitFor({ state: "hidden", timeout: 15_000 });
    }, { match: /ERR_ABORTED.*\/__calcite_bridge__\/stream/i });
    assert.equal(await isTcpPortListening(appPort), false);

    await watchdog.assertClean({ label: "j09-graph-app-final" });
    daemon.assertNoFatalStderr();
    passed = true;
  },
);
