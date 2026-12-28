/**
 * Cycle 1 · Track T03 — L3 Sweep 02：GlobalBottomDock 展开/收起、`Ctrl+J`、7 页签真实面板内容与跨多页签 AG-12 持久化严格巡检。
 *
 * 验证链路（零静默跳过、使用精确 `bottom-dock-toggle-btn` 选择器）：
 * 1. 启动隔离 Daemon，注入纯脚本图 `tb-bottom-dock`；
 * 2. 打开真实浏览器 + `PageWatchdog`，等待 `[data-testid="global-bottom-dock"]` 与 `[data-testid="bottom-dock-toggle-btn"]` 可见；
 * 3. 验证点击 `bottom-dock-toggle-btn` 展开与收起（`aria-expanded` 两次翻转）及 `Control+j` 快捷键翻转；
 * 4. 依次点击全部 7 个控制台页签（`vars` / `live` / `waterfall` / `history` / `artifacts` / `diff` / `approvals`），
 *    不仅验证 `aria-selected="true"`，还严格断言每个页签对应的真实内容面板成功挂载渲染；
 * 5. 按 `Control+j` 收起为 28px 常驻底条（`bottom-dock-collapsed-strip`），随后依次切换至
 *    `editor`、`data-knowledge`、`factory` 并返回 `canvas`，每一步均严格断言 `global-bottom-dock` 持续可见（AG-12）。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

const CONSOLE_TAB_CHECKS: Array<{ id: string; contentSelector: string }> = [
  { id: "vars", contentSelector: ".console-vars" },
  { id: "live", contentSelector: ".console-live" },
  { id: "waterfall", contentSelector: ".console-waterfall" },
  { id: "history", contentSelector: '[data-testid="console-pane-history"]' },
  { id: "artifacts", contentSelector: '[data-testid="console-pane-artifacts"]' },
  { id: "diff", contentSelector: '[data-testid="console-pane-diff"]' },
  { id: "approvals", contentSelector: '[data-testid="console-pane-approvals"]' },
];

test("L3 sweep/02: global bottom dock toggle, Ctrl+J, all 7 tab contents & multi-tab AG-12 persistence", { timeout: 90_000 }, async (t) => {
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
        traces = await browserHandle.saveTraceOnFailure("sweep-02-bottom-dock");
      }
      if (watchdog) {
        writeReleaseGateSummary({
          runId: config.runId,
          runOutputDir: config.runOutputDir,
          suite: "sweep/02-global-bottom-dock",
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

  // 1. Seed pure script graph
  const seeded = await seedScriptOnlyGraph(daemon, {
    graphId: "tb-bottom-dock",
    name: "Bottom Dock Audit Graph",
  });
  notes.push(`seeded graph=${seeded.graphId} v${seeded.version}`);

  // 2. Launch real browser & attach watchdog
  browserHandle = await launchTestbedBrowser(config);
  notes.push(`browser=${browserHandle.browserLabel}`);
  const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
  watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

  // 3. Boot workbench & wait directly for GlobalBottomDock and its exact toggle button
  await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
  await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
  await page.waitForLoadState("networkidle").catch(() => {});

  const dock = page.locator('[data-testid="global-bottom-dock"]').first();
  await dock.waitFor({ state: "visible", timeout: 15_000 });

  const toggleBtn = page.locator('[data-testid="bottom-dock-toggle-btn"]').first();
  await toggleBtn.waitFor({ state: "visible", timeout: 8_000 });
  const initialExpanded = (await toggleBtn.getAttribute("aria-expanded")) ?? "false";
  notes.push(`initial aria-expanded=${initialExpanded}`);

  // 4. Click exact bottom-dock-toggle-btn twice (flip & flip back)
  await watchdog.clickAndVerifyReaction(toggleBtn, {
    label: "bottom-dock-toggle-first",
    verify: async () => (await toggleBtn.getAttribute("aria-expanded")) !== initialExpanded,
  });
  assert.notEqual(await toggleBtn.getAttribute("aria-expanded"), initialExpanded, "首次点击 bottom-dock-toggle-btn 应翻转 aria-expanded");

  await watchdog.clickAndVerifyReaction(toggleBtn, {
    label: "bottom-dock-toggle-second",
    verify: async () => (await toggleBtn.getAttribute("aria-expanded")) === initialExpanded,
  });

  // 5. Press Control+j shortcut to toggle dock (blur active button without clicking topbar-project-anchor at x≈120)
  const beforeCtrlJ = await toggleBtn.getAttribute("aria-expanded");
  await page.evaluate(() => {
    const el = (globalThis as Record<string, any>).document?.activeElement;
    if (el && typeof el.blur === "function") el.blur();
  });
  await page.keyboard.press("Control+j");
  await page.waitForTimeout(200);
  const afterCtrlJ = await toggleBtn.getAttribute("aria-expanded");
  assert.notEqual(afterCtrlJ, beforeCtrlJ, "Ctrl+J 应翻转全局底部控制台展开/折叠状态");
  notes.push(`Control+j toggled dock: ${beforeCtrlJ} -> ${afterCtrlJ}`);

  // Ensure dock is expanded before checking all 7 tabs
  if ((await toggleBtn.getAttribute("aria-expanded")) !== "true") {
    await watchdog.clickAndVerifyReaction(toggleBtn, {
      label: "expand-dock-for-7-tabs",
      verify: async () => (await toggleBtn.getAttribute("aria-expanded")) === "true",
    });
  }

  // 6. Click ALL 7 bottom console tabs and assert BOTH aria-selected AND real panel content mount!
  for (const spec of CONSOLE_TAB_CHECKS) {
    const tabBtn = page.locator(`[data-testid="console-tab-${spec.id}"]`).first();
    await tabBtn.waitFor({ state: "visible", timeout: 6_000 });
    const contentLoc = page.locator(spec.contentSelector).first();
    if ((await tabBtn.getAttribute("aria-selected")) !== "true") {
      await watchdog.clickAndVerifyReaction(tabBtn, {
        label: `switch-console-tab-${spec.id}`,
        timeoutMs: 6_000,
        verify: async () =>
          (await tabBtn.getAttribute("aria-selected")) === "true" &&
          (await contentLoc.isVisible().catch(() => false)),
      });
    } else {
      await contentLoc.waitFor({ state: "visible", timeout: 6_000 });
    }
    const panelText = (await contentLoc.innerText().catch(() => "")).trim();
    assert.ok(panelText.length > 0, `底部控制台页签 "${spec.id}" 面板渲染内容不应为空`);
  }
  notes.push(`all ${CONSOLE_TAB_CHECKS.length} bottom dock tabs & real panel contents verified`);

  // 7. Collapse to 28px persistent strip & verify AG-12 persistence across MULTIPLE workbench tabs
  await page.keyboard.press("Control+j");
  await page.locator('[data-testid="bottom-dock-collapsed-strip"]').waitFor({ state: "visible", timeout: 5_000 });

  const tabAddBtn = page.locator('[data-testid="wb-tab-add-btn"]').first();
  const multiTabs: Array<{ menuTestId: string; rootSelector: string; label: string }> = [
    { menuTestId: "wb-tab-add-editor", rootSelector: '[data-testid="builtin-tab-editor"]', label: "editor" },
    { menuTestId: "wb-tab-add-data-knowledge", rootSelector: '[data-testid="data-knowledge-hub"]', label: "data-knowledge" },
    { menuTestId: "wb-tab-add-factory", rootSelector: '[data-testid="prefab-factory"]', label: "factory" },
  ];

  for (const tabSpec of multiTabs) {
    await watchdog.clickAndVerifyReaction(tabAddBtn, {
      label: `open-add-menu-for-${tabSpec.label}`,
      verify: async () => page.locator(`[data-testid="${tabSpec.menuTestId}"]`).first().isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.locator(`[data-testid="${tabSpec.menuTestId}"]`).first(), {
      label: `open-tab-for-ag12-${tabSpec.label}`,
      timeoutMs: 12_000,
      verify: async () => page.locator(tabSpec.rootSelector).first().isVisible().catch(() => false),
    });
    assert.equal(
      await dock.isVisible(),
      true,
      `AG-12 违背：切换至 "${tabSpec.label}" 页签后 global-bottom-dock 不可见`,
    );
    assert.equal(
      await page.locator('[data-testid="bottom-dock-collapsed-strip"]').isVisible(),
      true,
      `AG-12 违背：切换至 "${tabSpec.label}" 页签后底栏折叠态未持久保持`,
    );
  }

  // Return to canvas tab and verify dock still persists
  const canvasTab = page.locator(`[data-testid="wb-tab-canvas:${seeded.graphId}"]`).first();
  await watchdog.clickAndVerifyReaction(canvasTab, {
    label: "return-canvas-verify-ag12",
    verify: async () => page.locator('[data-testid="flow-canvas"]').first().isVisible().catch(() => false),
  });
  assert.equal(await dock.isVisible(), true, "AG-12 违背：切回画布后 global-bottom-dock 不可见");
  notes.push("AG-12 verified across editor, data-knowledge, factory, and canvas tabs");

  // 8. TB-01 / TB-02 zero silent errors check
  await watchdog.assertClean({ label: "sweep-02-final" });
  passed = true;
});
