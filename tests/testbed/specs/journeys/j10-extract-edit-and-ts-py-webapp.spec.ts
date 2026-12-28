/**
 * L3 Journey 10 — 实操测试 1 + 2：
 * 1. 内联代码节点 → 真实点击 Inspector「转为工作区文件并编辑」自动生成 `nodes/_calcite-node.d.ts` + `nodes/pricing.ts` 并在 Monaco 打开；
 * 2. 运行跨语言全栈图应用：浏览器标签页 WebApp → TS 模块（`nodes/pricing.ts`）→ Python 模块（`nodes/scorer.py` import 兄弟 `nodes/py_score.py`）→ 回显前端并写黑板；
 * 3. 在 WebApp 常驻运行不停机的情况下，切到 Monaco 编辑器实时修改 `nodes/pricing.ts`（改为 import `demo-calc-lib` + `./shared.ts` 并换算 V2 规则）并 Ctrl+S 保存 →
 *    验证磁盘落盘、脏点清零、TS LSP 零报错 → 切回浏览器标签页再次点击提交，**立刻生效返回 V2 新逻辑结果**！
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

const POLYGLOT_APP_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>TS + Python Polyglot Graph App</title>
  <script src="/__calcite_bridge__/client.js"></script>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; background: #0f172a; color: #e2e8f0; }
    .card { max-width: 640px; padding: 20px; border-radius: 12px; background: #1e293b; border: 1px solid #334155; }
    .row { display: flex; gap: 10px; margin: 12px 0; }
    input { flex: 1; padding: 8px 10px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; }
    button { padding: 8px 16px; border-radius: 8px; border: 0; background: #38bdf8; color: #0f172a; font-weight: 600; cursor: pointer; }
    pre { padding: 12px; border-radius: 8px; background: #020617; color: #7dd3fc; overflow: auto; }
  </style>
</head>
<body>
  <div class="card">
    <h2>TS + Python 跨语言图应用实操面板</h2>
    <div id="app-status">BOOTING</div>
    <div class="row">
      <input id="item" value="Espresso" />
      <input id="qty" value="3" />
      <input id="price" value="20" />
      <button id="run-order" type="button">提交计算</button>
    </div>
    <pre id="result-box">IDLE</pre>
    <div id="bb-grade">GRADE_NONE</div>
  </div>
  <script>
    (function () {
      var statusEl = document.getElementById("app-status");
      var resultEl = document.getElementById("result-box");
      var gradeEl = document.getElementById("bb-grade");
      var b = window.calciteBridge;
      if (!b || b.version !== 2) { statusEl.textContent = "NO_BRIDGE"; return; }
      b.subscribeStream(function (ev) {
        if (ev && ev.event === "ready") statusEl.textContent = "POLYGLOT_READY";
      });
      document.getElementById("run-order").addEventListener("click", async function () {
        resultEl.textContent = "RUNNING";
        try {
          var res = await b.invoke({
            action: "quote",
            input: {
              item: document.getElementById("item").value,
              qty: Number(document.getElementById("qty").value),
              price: Number(document.getElementById("price").value),
            },
            mode: "sync",
            timeoutMs: 20000,
            responseNodeUid: "scorer",
          });
          if (res && res.ok) {
            resultEl.textContent = String(res.output || "");
            var bb = await b.readBlackboard("last_grade");
            gradeEl.textContent = String(bb && typeof bb === "object" && "value" in bb ? bb.value : bb);
          } else {
            resultEl.textContent = "ERR:" + JSON.stringify(res);
          }
        } catch (err) {
          resultEl.textContent = "EX:" + String(err && err.message ? err.message : err);
        }
      });
    })();
  </script>
</body>
</html>`;

test(
  "L3 journeys/j10: extract inline script to file, live-edit in Monaco + Ctrl+S, and run TS+Python polyglot WebApp",
  { timeout: 150_000 },
  async (t) => {
    assert.ok(existsSync(`${DEFAULT_UI_DIST_DIR}/index.html`), `缺少工作台产物：${DEFAULT_UI_DIST_DIR}/index.html`);

    const startedAtIso = new Date().toISOString();
    const config = loadTestbedConfig({ runId: undefined });
    const daemon = await startIsolatedDaemon({ uiDistDir: DEFAULT_UI_DIST_DIR });
    let browserHandle: Awaited<ReturnType<typeof launchTestbedBrowser>> | undefined;
    let watchdog: PageWatchdog | undefined;
    let passed = false;
    const notes: string[] = [];
    const screenshotOutDir = process.env.CALCITE_PRACTICAL_SHOT_DIR || config.runOutputDir;
    mkdirSync(screenshotOutDir, { recursive: true });

    t.after(async () => {
      let traces: string[] = [];
      try {
        if (!passed && browserHandle) {
          traces = await browserHandle.saveTraceOnFailure("j10-polyglot-monaco");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "journeys/j10-extract-edit-and-ts-py-webapp",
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

    // 1. 准备真实跨语言工作区：node_modules 第三方包 + TS 共享库 + Python 兄弟模块 + WebApp
    const ws = daemon.workspaceDir;
    writeFileSync(join(ws, "package.json"), JSON.stringify({ name: "j10-polyglot", type: "module" }), "utf8");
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
    writeFileSync(join(pkgDir, "index.js"), "export function discountedTotal(qty, price, rate) { return Math.round(qty * price * rate * 100) / 100; }\n", "utf8");
    writeFileSync(join(pkgDir, "index.d.ts"), "export declare function discountedTotal(qty: number, price: number, rate: number): number;\n", "utf8");

    const nodesDir = join(ws, "nodes");
    mkdirSync(nodesDir, { recursive: true });
    writeFileSync(
      join(nodesDir, "shared.ts"),
      `export function formatCny(amount: number): string { return "CNY " + amount.toFixed(2); }\n`,
      "utf8",
    );
    // Python 兄弟模块 + Python 入口模块
    writeFileSync(
      join(nodesDir, "py_score.py"),
      [
        "def grade_amount(amount: float) -> str:",
        "    if amount >= 50:",
        "        return 'VIP_GOLD'",
        "    return 'STANDARD_SILVER'",
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(nodesDir, "scorer.py"),
      [
        "import json",
        "from py_score import grade_amount",
        "",
        "def score_order(inputs: dict):",
        "    raw = str(inputs.get('text', '')).strip()",
        "    obj = json.loads(raw)",
        "    grade = grade_amount(float(obj.get('total', 0)))",
        "    summary = f\"{obj.get('tag')}|{obj.get('item')}|{obj.get('formatted')}|PY_GRADE:{grade}\"",
        "    return {'content': summary, 'statePatch': {'last_grade': grade}}",
      ].join("\n") + "\n",
      "utf8",
    );

    const appDir = join(ws, "app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, "index.html"), POLYGLOT_APP_HTML, "utf8");

    // 2. 建图：pricing 初始为内联 JS（没有 entryFile！），连到 Python 文件模块 scorer
    const graphId = "tb-j10-polyglot-app";
    await daemon.rpc("workspace.create_graph", { graphId, name: "J10 Polyglot App", template: "blank" });
    const loaded = (await daemon.rpc<{ graph?: { version?: number }; topology?: { version?: number }; version?: number }>("graph.load", { graphId })) ?? {};
    const baseVersion = loaded.topology?.version ?? loaded.graph?.version ?? loaded.version ?? 1;

    await daemon.rpc("graph.apply", {
      graphId,
      baseVersion,
      idempotencyKey: `j10-seed-${Date.now()}`,
      message: "Seed inline JS + file-backed Python polyglot WebApp",
      commitMode: "snapshot",
      ops: [
        {
          op: "upsert_blackboard_slot",
          slot: { key: "last_grade", title: "Python 评级", valueType: "text", initialValue: "" },
        },
        {
          op: "instantiate_prefab",
          uid: "ui_host",
          prefabId: "builtin:work-browser",
          overrides: {
            label: "跨语言报价台",
            workBrowser: {
              displayMode: "dock_tab",
              sourceMode: "file_bundle",
              lifecycleMode: "live_host",
              entryPath: "app/index.html",
              enableAppBridge: true,
              bridgeBlackboardKeys: ["last_grade"],
            },
          },
        },
        {
          op: "instantiate_prefab",
          uid: "pricing",
          prefabId: "builtin:script-js",
          overrides: {
            label: "TS 计价节点",
            script: {
              runtime: "js",
              command: "",
              code: [
                "const env = typeof input === 'string' ? JSON.parse(input) : input;",
                "const d = env && env.data ? env.data : env;",
                "const total = Number(d.qty) * Number(d.price);",
                "return JSON.stringify({ tag: 'V1_INLINE', item: d.item, total, formatted: 'CNY ' + total.toFixed(2) });",
              ].join("\n"),
            },
          },
        },
        {
          op: "instantiate_prefab",
          uid: "scorer",
          prefabId: "builtin:script-py",
          overrides: {
            label: "Python 评级节点",
            blackboardWrites: ["last_grade"],
            script: {
              runtime: "python",
              command: "",
              entryFile: "nodes/scorer.py",
              exportName: "score_order",
            },
          },
        },
        {
          op: "add_edge",
          edge: { id: "e1", from: "ui_host", fromPort: "events", to: "pricing", toPort: "in", kind: "required", enabled: true },
        },
        {
          op: "add_edge",
          edge: { id: "e2", from: "pricing", fromPort: "out", to: "scorer", toPort: "in", kind: "required", enabled: true },
        },
      ],
    });

    // 3. 打开真实 Chromium Web 工作台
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

    // 4. 实操 1：双击内联节点 `pricing` -> 点击「转为工作区文件并编辑」-> 验证落盘 & Monaco 打开！
    const pricingCard = page.locator('[data-id="pricing"]').first();
    await pricingCard.waitFor({ state: "visible", timeout: 15_000 });
    await pricingCard.dblclick();

    const extractBtn = page.locator('[data-testid="inspector-extract-script-file"]').first();
    await extractBtn.waitFor({ state: "visible", timeout: 10_000 });
    await extractBtn.click();

    // 等待 Monaco 编辑器真正打开生成的 nodes/pricing.ts
    const monacoArea = page.locator(".monaco-editor .view-lines").first();
    await monacoArea.waitFor({ state: "visible", timeout: 15_000 });

    // 强断言磁盘已自动生成类型存根与模块文件
    const dtsPath = join(ws, "nodes", "_calcite-node.d.ts");
    const pricingPath = join(ws, "nodes", "pricing.ts");
    assert.equal(existsSync(dtsPath), true, "应自动生成 nodes/_calcite-node.d.ts 类型存根");
    assert.equal(existsSync(pricingPath), true, "应自动生成 nodes/pricing.ts 模块文件");
    assert.ok(readFileSync(pricingPath, "utf8").includes("V1_INLINE"), "提取的文件应保留原内联代码逻辑");
    notes.push("extracted inline pricing node -> nodes/pricing.ts + _calcite-node.d.ts and opened in Monaco");

    // 5. 切回画布运行 -> 自动打开主标签栏「浏览器」标签页 -> 实测 V1（TS -> Python 跨语言！）
    const canvasTab = page.locator('[data-testid^="wb-tab-"]').filter({ hasText: "J10 Polyglot App" }).first();
    await canvasTab.click();
    await page.locator('[data-testid="studio-quick-run-btn"]').first().click();

    await page.locator('[data-testid="builtin-tab-browser"]').first().waitFor({ state: "visible", timeout: 20_000 });
    const wbTab = page.locator('[data-testid="browser-dock-tab-work-browser:ui_host"]').first();
    await wbTab.waitFor({ state: "visible", timeout: 15_000 });
    const iframeEl = page.locator('[data-testid="browser-dock-work-browser-iframe"]').first();
    await iframeEl.waitFor({ state: "visible", timeout: 15_000 });
    const appPort = Number(new URL((await iframeEl.getAttribute("src")) ?? "").port);
    assert.ok(appPort > 0);

    const frame = page.frameLocator('[data-testid="browser-dock-work-browser-iframe"]');
    await frame.locator("#app-status").filter({ hasText: "POLYGLOT_READY" }).waitFor({ timeout: 10_000 });

    // V1 首次提交：3 * 20 = 60 -> VIP_GOLD
    await frame.locator("#run-order").click();
    await frame.locator("#result-box").filter({ hasText: "V1_INLINE|Espresso|CNY 60.00|PY_GRADE:VIP_GOLD" }).waitFor({ timeout: 20_000 });
    assert.equal((await frame.locator("#bb-grade").innerText()).trim(), "VIP_GOLD");

    // 6. 不停机！切回 Monaco 编辑器，把 nodes/pricing.ts 现场改成导入 node_modules(demo-calc-lib) + 兄弟 ./shared.ts 的 V2 打折逻辑并保存！
    const editorTab = page.locator('[data-testid="wb-tab-editor"]').first();
    await watchdog.allowExpectedError(async () => {
      await editorTab.click();
      await monacoArea.waitFor({ state: "visible", timeout: 10_000 });
    }, { match: /ERR_ABORTED.*\/__calcite_bridge__\/stream/i });

    const v2Code = [
      `import { discountedTotal } from "demo-calc-lib";`,
      `import { formatCny } from "./shared.ts";`,
      `import type { CalciteNodeContext } from "./_calcite-node.d.ts";`,
      ``,
      `export default async function run(ctx: CalciteNodeContext) {`,
      `  const env = typeof ctx.input === "string" ? JSON.parse(ctx.input) : ctx.input;`,
      `  const d = (env && typeof env === "object" && "data" in env ? (env as { data: Record<string, unknown> }).data : env) as Record<string, unknown>;`,
      `  const total = discountedTotal(Number(d.qty), Number(d.price), 0.7);`,
      `  return JSON.stringify({ tag: "V2_MONACO_HOT", item: String(d.item), total, formatted: formatCny(total) });`,
      `}`,
      ``,
    ].join("\n");

    // 通过 Monaco 真实聚焦 + 全选覆盖 + Ctrl+S 落盘保存
    await monacoArea.click();
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(v2Code);
    await page.waitForTimeout(300);
    await page.keyboard.press("Control+s");

    const saveBtn = page.locator('[data-testid="ide-editor-save-btn"]').first();

    // 等待磁盘文件内容更新为 V2_MONACO_HOT
    const saveDeadline = Date.now() + 8_000;
    while (Date.now() < saveDeadline) {
      if (readFileSync(pricingPath, "utf8").includes("V2_MONACO_HOT")) break;
      if (!(await saveBtn.isDisabled().catch(() => true))) {
        await saveBtn.click().catch(() => {});
      }
      await page.waitForTimeout(150);
    }
    assert.ok(readFileSync(pricingPath, "utf8").includes("V2_MONACO_HOT"), "Monaco Ctrl+S 保存必须将 V2_MONACO_HOT 写入磁盘");

    // 校验后端 TS LSP 对刚保存的跨文件 + node_modules 代码零报错！
    const lspDiagRes = await fetch(`${daemon.baseUrl}/api/lsp/diagnostics`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${daemon.token}` },
      body: JSON.stringify({ path: "nodes/pricing.ts" }),
    });
    assert.equal(lspDiagRes.status, 200);
    const lspDiagJson = (await lspDiagRes.json()) as { diagnostics?: Array<{ severity: string; message: string }> };
    const tsErrors = (lspDiagJson.diagnostics ?? []).filter((d) => d.severity === "error");
    assert.equal(tsErrors.length, 0, `刚保存的 nodes/pricing.ts 应零 TS LSP 错误，实际=${JSON.stringify(tsErrors)}`);
    await page.screenshot({ path: join(screenshotOutDir, "practical-1-monaco-edited.png") });

    // 7. 切回主标签栏「浏览器」标签页（图仍在常驻运行！），再点提交 -> 立刻跑出 V2 7折（3 * 20 * 0.7 = 42 -> STANDARD_SILVER）！
    const browserMainTab = page.locator('[data-testid="wb-tab-browser"]').first();
    await browserMainTab.click();
    await frame.locator("#run-order").waitFor({ state: "visible", timeout: 10_000 });
    await frame.locator("#run-order").click();
    await frame.locator("#result-box").filter({ hasText: "V2_MONACO_HOT|Espresso|CNY 42.00|PY_GRADE:STANDARD_SILVER" }).waitFor({ timeout: 20_000 });
    assert.equal((await frame.locator("#bb-grade").innerText()).trim(), "STANDARD_SILVER");
    await page.screenshot({ path: join(screenshotOutDir, "practical-2-polyglot-webapp-v2.png") });
    notes.push("Monaco Ctrl+S hot edit took effect immediately on live TS->Python WebApp (V1 VIP_GOLD -> V2 STANDARD_SILVER)");

    // 8. 优雅停机 & 清理验证
    const runs = await daemon.rpc<Array<{ runId?: string; id?: string; status?: string }> | { runs?: Array<{ runId?: string; id?: string; status?: string }> }>("run.list", {});
    const runArr = Array.isArray(runs) ? runs : (runs?.runs ?? []);
    const activeRunId = runArr.find((r) => String(r.status ?? "").toLowerCase() === "running")?.runId ?? runArr[0]?.runId;
    assert.ok(activeRunId);

    await watchdog.allowExpectedError(async () => {
      await daemon.rpc("run.stop", { runId: activeRunId });
      await wbTab.waitFor({ state: "hidden", timeout: 15_000 });
    }, { match: /ERR_ABORTED.*\/__calcite_bridge__\/stream/i });
    assert.equal(await isTcpPortListening(appPort), false);

    await watchdog.assertClean({ label: "j10-polyglot-final" });
    daemon.assertNoFatalStderr();
    passed = true;
  },
);
