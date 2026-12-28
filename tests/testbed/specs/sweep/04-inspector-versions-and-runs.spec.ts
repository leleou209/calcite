/**
 * Cycle 1 · Track T03 — L3 Sweep 04：检查器、真实脚本运行、底栏 5 诊断页签、History DOM 强断言、真实 Versions 入口与 F5 持久性巡检。
 *
 * 验证链路（零静默跳过、零虚构选择器）：
 * 1. 启动隔离 Daemon，注入纯脚本图 `tb-sweep04-runs` 并通过 `run.start` 完成一次带唯一目标文案的真实运行；
 * 2. 点击画布脚本节点，严格断言检查器（`inspector-panel`）打开并逐个切换检查器 Tab；
 * 3. 点击 `bottom-dock-toggle-btn` 展开 `GlobalBottomDock`，依次切换 `history` / `artifacts` / `waterfall` / `diff` / `approvals`
 *    并验证每个面板内容真实渲染；
 * 4. 切回 `console-tab-history`，**强断言** History DOM 真实呈现该 `runId`（`td[title="${runId}"]` 可见且展示运行目标，绝不日志敷衍！）；
 * 5. 通过左侧工作区边栏真实入口 `[data-testid="topbar-version-pill"]` 打开「图包与版本管理」（替代虚构的 `wb-tab-add-versions`），
 *    断言版本页真正渲染；
 * 6. TB-04 执行真实 F5 硬刷新，核验 `run.list` 与 `run.view` 持久留存该运行。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

interface RunViewLite {
  runId?: string;
  id?: string;
  graphId?: string;
  status?: string;
  error?: unknown;
}

const TERMINAL_STATUSES = new Set([
  "completed",
  "complete",
  "done",
  "succeeded",
  "failed",
  "error",
  "cancelled",
  "canceled",
  "aborted",
]);
const SUCCESS_STATUSES = new Set(["completed", "complete", "done", "succeeded"]);

function extractRuns(payload: unknown): RunViewLite[] {
  if (Array.isArray(payload)) return payload as RunViewLite[];
  if (payload && typeof payload === "object") {
    const rec = payload as { runs?: unknown; items?: unknown };
    if (Array.isArray(rec.runs)) return rec.runs as RunViewLite[];
    if (Array.isArray(rec.items)) return rec.items as RunViewLite[];
  }
  return [];
}

async function waitForRunCompletion(
  daemon: Awaited<ReturnType<typeof startIsolatedDaemon>>,
  runId: string,
  timeoutMs = 30_000,
): Promise<RunViewLite> {
  const deadline = Date.now() + timeoutMs;
  let lastView: RunViewLite = {};
  while (Date.now() < deadline) {
    const view = await daemon.rpc<RunViewLite>("run.view", { runId });
    lastView = view ?? {};
    const status = String(lastView.status ?? "").toLowerCase();
    if (TERMINAL_STATUSES.has(status)) return lastView;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`等待运行 ${runId} 终态超时（${timeoutMs}ms），最后状态：${JSON.stringify(lastView)}`);
}

test(
  "L3 sweep/04: inspector tabs, real script run, bottom dock 5 tabs, strict History DOM, real versions entry & reload",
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
          traces = await browserHandle.saveTraceOnFailure("sweep-04-inspector-runs");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "sweep/04-inspector-versions-and-runs",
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

    // 1. Seed pure script graph & execute real run via Daemon RPC
    const seeded = await seedScriptOnlyGraph(daemon, {
      graphId: "tb-sweep04-runs",
      name: "Inspector & Runs Sweep Graph",
      scriptCommand: `node -e "console.log('calcite-sweep04-ok'); process.exit(0)"`,
      outputPath: "sweep04-output.md",
    });
    notes.push(`isolated workspace=${daemon.workspaceDir}`);
    notes.push(`seeded graph=${seeded.graphId} v${seeded.version}`);

    const runGoal = "SWEEP04-INSPECTOR-RUN-GOAL";
    const started = await daemon.rpc<{ runId: string }>("run.start", {
      graphId: seeded.graphId,
      branchId: "main",
      target: { mode: "full" },
      goal: { text: runGoal, source: "user_supplied" },
      budget: { maxUsd: 1 },
    });
    assert.ok(started?.runId, "run.start 应返回有效 runId");
    const runId = started.runId;
    const finalView = await waitForRunCompletion(daemon, runId, 30_000);
    const finalStatus = String(finalView.status ?? "").toLowerCase();
    assert.ok(
      SUCCESS_STATUSES.has(finalStatus),
      `零模型纯脚本运行应成功结束，实际状态=${finalStatus}，详情=${JSON.stringify(finalView)}`,
    );
    notes.push(`completed runId=${runId} status=${finalStatus}`);

    // 2. Launch real browser & attach PageWatchdog
    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    const flowCanvas = page.locator('[data-testid="flow-canvas"]').first();
    await flowCanvas.waitFor({ state: "visible", timeout: 20_000 });
    const scriptNode = page.locator(`[data-testid="flow-node-${seeded.nodeUids.script}"]`).first();
    await scriptNode.waitFor({ state: "visible", timeout: 15_000 });

    // 3. Click canvas node -> strictly assert Inspector opens & switch all Inspector tabs
    const inspectorPanel = page.locator('[data-testid="inspector-panel"]').first();
    const openInspectorBtn = page.locator('[data-testid="canvas-open-inspector-btn"]').first();

    await watchdog.clickAndVerifyReaction(scriptNode, {
      label: "click-canvas-node-for-inspector",
      timeoutMs: 6_000,
      verify: async () =>
        (await inspectorPanel.isVisible().catch(() => false)) ||
        (await openInspectorBtn.isVisible().catch(() => false)),
    });
    if (!(await inspectorPanel.isVisible().catch(() => false))) {
      await openInspectorBtn.waitFor({ state: "visible", timeout: 5_000 });
      await watchdog.clickAndVerifyReaction(openInspectorBtn, {
        label: "open-inspector-panel-btn",
        verify: async () => inspectorPanel.isVisible().catch(() => false),
      });
    }
    assert.equal(await inspectorPanel.isVisible(), true, "点击节点后必须打开检查器面板");

    const inspectorTabs = page.locator(
      '[data-testid="inspector-tabs"] button:visible, [data-testid="inspector-tabs"] [role="tab"]:visible',
    );
    const inspTabCount = await inspectorTabs.count();
    assert.ok(inspTabCount >= 2, `检查器应至少渲染 2 个标签页，实际=${inspTabCount}`);
    for (let i = 0; i < inspTabCount; i++) {
      const tab = inspectorTabs.nth(i);
      if ((await tab.getAttribute("aria-selected")) === "true") continue;
      await watchdog.clickAndVerifyReaction(tab, {
        label: `inspector-tab-${i}`,
        timeoutMs: 5_000,
        verify: async () => (await tab.getAttribute("aria-selected")) === "true",
      });
    }
    notes.push(`inspector tabs verified=${inspTabCount}`);

    // 4. Expand GlobalBottomDock via exact bottom-dock-toggle-btn
    const dock = page.locator('[data-testid="global-bottom-dock"]').first();
    await dock.waitFor({ state: "visible", timeout: 10_000 });
    const toggleBtn = page.locator('[data-testid="bottom-dock-toggle-btn"]').first();
    await toggleBtn.waitFor({ state: "visible", timeout: 6_000 });
    if ((await toggleBtn.getAttribute("aria-expanded")) !== "true") {
      await watchdog.clickAndVerifyReaction(toggleBtn, {
        label: "expand-bottom-dock",
        verify: async () => (await toggleBtn.getAttribute("aria-expanded")) === "true",
      });
    }
    assert.equal(await toggleBtn.getAttribute("aria-expanded"), "true", "GlobalBottomDock 应处于展开态");

    // 5. Switch through all 5 target dock tabs & verify their real panes render
    const targetDockTabs: Array<{ key: string; paneSelector: string }> = [
      { key: "history", paneSelector: '[data-testid="console-pane-history"]' },
      { key: "artifacts", paneSelector: '[data-testid="console-pane-artifacts"]' },
      { key: "waterfall", paneSelector: ".console-waterfall" },
      { key: "diff", paneSelector: '[data-testid="console-pane-diff"]' },
      { key: "approvals", paneSelector: '[data-testid="console-pane-approvals"]' },
    ];
    for (const spec of targetDockTabs) {
      const tabBtn = page.locator(`[data-testid="console-tab-${spec.key}"]`).first();
      await tabBtn.waitFor({ state: "visible", timeout: 6_000 });
      await watchdog.clickAndVerifyReaction(tabBtn, {
        label: `console-tab-${spec.key}`,
        timeoutMs: 6_000,
        verify: async () =>
          (await tabBtn.getAttribute("aria-selected")) === "true" &&
          (await page.locator(spec.paneSelector).first().isVisible().catch(() => false)),
      });
    }
    notes.push(`bottom dock tabs verified=${targetDockTabs.map((x) => x.key).join(",")}`);

    // 6. Re-open history tab and STRICTLY ASSERT history DOM contains runId === true!
    const historyTab = page.locator('[data-testid="console-tab-history"]').first();
    await watchdog.clickAndVerifyReaction(historyTab, {
      label: "reopen-console-history",
      verify: async () => page.locator('[data-testid="console-pane-history"]').first().isVisible().catch(() => false),
    });
    const historyPane = page.locator('[data-testid="console-pane-history"]');
    const runCell = historyPane.locator(`td[title="${runId}"]`).first();
    await runCell.waitFor({ state: "visible", timeout: 10_000 });
    const historyDomContainsRun = await runCell.isVisible();
    assert.equal(historyDomContainsRun, true, `History DOM 必须包含本次运行 runId (${runId})，禁止静默忽略！`);
    assert.ok(
      (await historyPane.innerText()).includes(runGoal),
      `History DOM 必须展示运行目标 "${runGoal}"`,
    );
    notes.push(`history DOM contains runId === true (${runId})`);

    // 7. Open Versions tab via REAL UI entry (`left-rail-workspace` -> `topbar-version-pill`)!
    const sidebarList = page.locator('[data-testid="sidebar-graph-list"]');
    if (!(await sidebarList.isVisible().catch(() => false))) {
      await watchdog.clickAndVerifyReaction(page.locator('[data-testid="left-rail-workspace"]').first(), {
        label: "expand-left-sidebar-for-versions",
        verify: async () => sidebarList.isVisible().catch(() => false),
      });
    }
    const versionsEntry = page.locator('[data-testid="topbar-version-pill"]').first();
    await versionsEntry.waitFor({ state: "visible", timeout: 6_000 });
    await watchdog.clickAndVerifyReaction(versionsEntry, {
      label: "open-versions-tab-from-sidebar",
      timeoutMs: 10_000,
      verify: async () =>
        (await page.locator('[data-testid="versions-page"], [data-testid="graph-tab-versions"]').first().isVisible().catch(() => false)),
    });
    notes.push("versions tab opened via real left-sidebar entry (topbar-version-pill)");

    // 8. TB-04: Hard reload & verify run history persists in BOTH Bottom Console History UI DOM and Daemon RPC
    await watchdog.reloadAndVerify("sweep04-run-history-after-reload", async () => {
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
      const dockToggleAfter = page.locator('[data-testid="bottom-dock-toggle-btn"]').first();
      await dockToggleAfter.waitFor({ state: "visible", timeout: 10_000 });
      if ((await dockToggleAfter.getAttribute("aria-expanded")) !== "true") {
        await dockToggleAfter.click();
      }
      await page.locator('[data-testid="console-tab-history"]').first().click();
      const postReloadHistoryPane = page.locator('[data-testid="console-pane-history"]');
      await postReloadHistoryPane.locator(`td[title="${runId}"]`).first().waitFor({
        state: "visible",
        timeout: 12_000,
      });
      assert.ok(
        (await postReloadHistoryPane.innerText()).includes(runGoal),
        `F5 硬刷新后底部控制台 History UI 必须仍渲染运行目标 "${runGoal}"`,
      );

      const listRes = await daemon.rpc<unknown>("run.list", {});
      const runs = extractRuns(listRes);
      assert.ok(
        runs.some((r) => (r.runId ?? r.id) === runId),
        `F5 硬刷新后 run.list 未保留 ${runId}（当前共 ${runs.length} 条）`,
      );
      const persisted = await daemon.rpc<RunViewLite>("run.view", { runId });
      const persistedStatus = String(persisted?.status ?? "").toLowerCase();
      assert.ok(
        SUCCESS_STATUSES.has(persistedStatus),
        `F5 硬刷新后 run.view(${runId}) 状态异常：${persistedStatus}`,
      );
      notes.push(`post-reload UI History DOM + run.list(count=${runs.length}) + run.view(${persistedStatus}) verified`);
    });

    // 9. TB-01 / TB-02 final zero-violation check
    await watchdog.assertClean({ label: "sweep-04-final" });
    passed = true;
  },
);
