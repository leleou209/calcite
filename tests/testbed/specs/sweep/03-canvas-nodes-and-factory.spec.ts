/**
 * Cycle 1 · Track T03 — L3 Sweep 03：画布节点、检查器强断言、节点折叠与右键菜单、Ctrl+K IME 命令面板、预制件工厂与无遮罩 F5 硬刷新巡检。
 *
 * 验证链路（零静默跳过、强阻断几何审计）：
 * 1. 启动隔离 Daemon，注入 3 节点纯脚本图 `tb-canvas-factory`；
 * 2. 等待画布与全部 3 个 seeded 节点渲染；
 * 3. 点击 `flow-node-n_script`，严格断言检查器（`inspector-panel`）真正打开并逐个切换检查器 Tab；
 * 4. 真实测试节点折叠/展开（`flow-node-collapse-n_script` → `flow-node-collapsed-pill-n_script`）及节点右键菜单（`canvas-context-menu`）；
 * 5. 在画布上按 `Control+k` 严格断言 `canvas-command-palette` 弹出，过滤搜索 `"script"`，派发真实中文 IME 组合事件
 *    （`compositionstart` → `Enter`/`Delete` keyCode=229 → `compositionend`），断言无崩溃且不误删节点，按 `Escape` 收起；
 * 6. 通过顶栏 `+` 菜单打开 `预制件工厂`（`prefab-factory`），严格点击全部 4 个形态筛选、分类筛选芯片与内置预制件卡片，随后切回画布；
 * 7. TB-04 执行真实 `page.reload()`，**移除侧边栏重开遮罩**，断言画布与 3 个节点直接恢复；
 * 8. TB-05 在 1440×900 与 1200×800 下执行严格阻断几何审计（`throwOnIssues: true`）。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { auditViewportGeometry, type GeometryAuditReport } from "../../harness/geometry-audit.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

test("L3 sweep/03: canvas nodes, strict inspector, collapse/context-menu, Ctrl+K IME, prefab factory & direct F5 reload", { timeout: 120_000 }, async (t) => {
  assert.ok(
    existsSync(`${DEFAULT_UI_DIST_DIR}/index.html`),
    `缺少已构建工作台产物：${DEFAULT_UI_DIST_DIR}/index.html`,
  );

  const startedAtIso = new Date().toISOString();
  const config = loadTestbedConfig({ runId: undefined });
  const daemon = await startIsolatedDaemon({ uiDistDir: DEFAULT_UI_DIST_DIR });
  let browserHandle: Awaited<ReturnType<typeof launchTestbedBrowser>> | undefined;
  let watchdog: PageWatchdog | undefined;
  let geometry: GeometryAuditReport | undefined;
  let passed = false;
  const notes: string[] = [];

  t.after(async () => {
    let traces: string[] = [];
    try {
      if (!passed && browserHandle) {
        traces = await browserHandle.saveTraceOnFailure("sweep-03-canvas-factory");
      }
      if (watchdog) {
        writeReleaseGateSummary({
          runId: config.runId,
          runOutputDir: config.runOutputDir,
          suite: "sweep/03-canvas-nodes-and-factory",
          browserLabel: browserHandle?.browserLabel ?? "not-launched",
          startedAtIso,
          finishedAtIso: new Date().toISOString(),
          passed,
          watchdog: watchdog.getSummary(),
          geometry,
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

  // 1. Seed deterministic 3-node script graph (n_source -> n_script -> n_sink)
  const seeded = await seedScriptOnlyGraph(daemon, {
    graphId: "tb-canvas-factory",
    name: "Canvas Nodes & Factory Sweep",
  });
  notes.push(`isolated workspace=${daemon.workspaceDir}`);
  notes.push(`seeded graph=${seeded.graphId} v${seeded.version}`);

  // 2. Launch real Chrome/Edge & attach watchdog
  browserHandle = await launchTestbedBrowser(config);
  notes.push(`browser=${browserHandle.browserLabel}`);
  const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
  watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

  // 3. Boot workbench & wait directly for React Flow canvas & all 3 seeded nodes
  await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
  await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
  await page.waitForLoadState("networkidle").catch(() => {});

  const flowCanvas = page.locator('[data-testid="flow-canvas"]').first();
  await flowCanvas.waitFor({ state: "visible", timeout: 20_000 });
  const rfNodes = page.locator(".react-flow__node");
  await rfNodes.first().waitFor({ state: "visible", timeout: 15_000 });
  const initialNodeCount = await rfNodes.count();
  assert.ok(initialNodeCount >= 3, `预期画布至少渲染 3 个 seeded 节点，实际 ${initialNodeCount}`);

  // 4. Click n_script and STRICTLY assert Inspector opens and switches tabs
  const targetNode = page.locator(`[data-testid="flow-node-${seeded.nodeUids.script}"]`).first();
  await targetNode.waitFor({ state: "visible", timeout: 10_000 });
  const inspectorPanel = page.locator('[data-testid="inspector-panel"]').first();
  const openInspectorBtn = page.locator('[data-testid="canvas-open-inspector-btn"]').first();

  await watchdog.clickAndVerifyReaction(targetNode, {
    label: "select-script-node-on-canvas",
    timeoutMs: 6_000,
    verify: async () =>
      (await inspectorPanel.isVisible().catch(() => false)) ||
      (await openInspectorBtn.isVisible().catch(() => false)),
  });

  if (!(await inspectorPanel.isVisible().catch(() => false))) {
    await openInspectorBtn.waitFor({ state: "visible", timeout: 5_000 });
    await watchdog.clickAndVerifyReaction(openInspectorBtn, {
      label: "open-inspector-panel",
      timeoutMs: 6_000,
      verify: async () => inspectorPanel.isVisible().catch(() => false),
    });
  }
  assert.equal(await inspectorPanel.isVisible(), true, "点击节点后检查器面板 inspector-panel 必须真正打开可见");

  const inspectorTabs = page.locator(
    '[data-testid="inspector-tabs"] button:visible, [data-testid="inspector-tabs"] [role="tab"]:visible',
  );
  const inspTabCount = await inspectorTabs.count();
  assert.ok(inspTabCount >= 2, `检查器应至少渲染 2 个标签页，实际=${inspTabCount}`);
  for (let i = 0; i < Math.min(inspTabCount, 4); i++) {
    const tab = inspectorTabs.nth(i);
    if ((await tab.getAttribute("aria-selected")) === "true") continue;
    await watchdog.clickAndVerifyReaction(tab, {
      label: `inspector-tab-${i}`,
      timeoutMs: 5_000,
      verify: async () => (await tab.getAttribute("aria-selected")) === "true",
    });
  }
  notes.push(`inspector opened & tabs verified (${inspTabCount})`);

  // Close inspector strictly so canvas nodes & context menu have full room
  const inspCloseBtn = page.locator('[data-testid="inspector-close-btn"]').first();
  await inspCloseBtn.waitFor({ state: "visible", timeout: 5_000 });
  await watchdog.clickAndVerifyReaction(inspCloseBtn, {
    label: "close-inspector-panel",
    verify: async () => !(await inspectorPanel.isVisible().catch(() => false)),
  });
  assert.equal(await inspectorPanel.isVisible().catch(() => false), false, "点击关闭按钮后检查器面板应已关闭");

  // 5. Real node collapse/expand & right-click context menu on n_script
  const collapseBtn = page.locator(`[data-testid="flow-node-collapse-${seeded.nodeUids.script}"]`).first();
  const collapsedPill = page.locator(`[data-testid="flow-node-collapsed-pill-${seeded.nodeUids.script}"]`).first();
  await collapseBtn.waitFor({ state: "visible", timeout: 6_000 });
  await watchdog.clickAndVerifyReaction(collapseBtn, {
    label: "collapse-script-node",
    verify: async () => collapsedPill.isVisible().catch(() => false),
  });
  await watchdog.clickAndVerifyReaction(collapseBtn, {
    label: "expand-script-node",
    verify: async () => !(await collapsedPill.isVisible().catch(() => false)),
  });

  await targetNode.click({ button: "right" });
  const ctxMenu = page.locator('[data-testid="canvas-context-menu"]').first();
  await ctxMenu.waitFor({ state: "visible", timeout: 5_000 });
  assert.equal(await ctxMenu.getAttribute("data-context-kind"), "node", "右键节点应打开 node 类型上下文菜单");
  await page.keyboard.press("Escape");
  await ctxMenu.waitFor({ state: "hidden", timeout: 4_000 });
  notes.push("node collapse/expand & right-click context menu verified");

  // 6. Strictly assert Control+k opens CanvasCommandPalette, search filters, and Chinese IME composition never crashes/deletes
  const canvasBox = await flowCanvas.boundingBox();
  assert.ok(canvasBox, "无法获取 flow-canvas 边界");
  await page.mouse.click(canvasBox.x + 24, canvasBox.y + 24);
  await page.waitForTimeout(120);
  await page.keyboard.press("Control+k");
  const palette = page.locator('[data-testid="canvas-command-palette"]');
  await palette.waitFor({ state: "visible", timeout: 6_000 });

  const paletteInput = page.locator('[data-testid="canvas-command-palette-input"]');
  await paletteInput.waitFor({ state: "visible", timeout: 4_000 });
  await paletteInput.fill("script");
  await page.waitForTimeout(150);
  const filteredCount = await page.locator('[data-testid^="cmd-palette-item-"]').count();
  assert.ok(filteredCount > 0, `命令面板搜索 "script" 应至少匹配 1 项，实际=${filteredCount}`);

  const imeResult = await page.evaluate(() => {
    const g = globalThis as Record<string, any>;
    const input = g.document.querySelector('[data-testid="canvas-command-palette-input"]');
    if (!input) return { ok: false, reason: "input-missing" };
    input.focus();
    const CompEvent = g.CompositionEvent ?? g.Event;
    const dispatchComp = (type: string, data: string): void => {
      try {
        input.dispatchEvent(new CompEvent(type, { bubbles: true, cancelable: true, data }));
      } catch {
        input.dispatchEvent(new g.Event(type, { bubbles: true, cancelable: true }));
      }
    };
    const KeyEvent = g.KeyboardEvent ?? g.Event;
    dispatchComp("compositionstart", "");
    dispatchComp("compositionupdate", "jiao");
    input.dispatchEvent(new KeyEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyEvent("keydown", { key: "Delete", keyCode: 229, bubbles: true, cancelable: true }));
    dispatchComp("compositionupdate", "脚本");
    dispatchComp("compositionend", "脚本");
    return { ok: true, value: String(input.value ?? "") };
  });
  assert.equal(imeResult.ok, true, "应在命令面板输入框上完成中文 IME 组合事件派发");
  assert.equal(await palette.isVisible(), true, "IME 组词期间 Enter/Delete 不应销毁命令面板");

  await page.keyboard.press("Escape");
  await palette.waitFor({ state: "hidden", timeout: 4_000 });
  assert.equal(await rfNodes.count(), initialNodeCount, "IME 组词及 Escape 关闭后画布节点数量不得变化");
  notes.push(`command-palette & IME verified (filtered="script" => ${filteredCount})`);

  // 7. Open Prefab Factory via topbar '+' menu and test all morphology filters, category chips & card selection strictly
  const tabAddBtn = page.locator('[data-testid="wb-tab-add-btn"]').first();
  await watchdog.clickAndVerifyReaction(tabAddBtn, {
    label: "open-wb-tab-add-menu-for-factory",
    verify: async () => page.locator('[data-testid="wb-tab-add-factory"]').first().isVisible().catch(() => false),
  });
  const factoryRoot = page.locator('[data-testid="prefab-factory"]');
  await watchdog.clickAndVerifyReaction(page.locator('[data-testid="wb-tab-add-factory"]').first(), {
    label: "open-prefab-factory-tab",
    timeoutMs: 12_000,
    verify: async () => factoryRoot.isVisible().catch(() => false),
  });

  // Verify kind dropdown (`pf-filter-select`) and category dropdown (`pf-category-select`) strictly
  const kindSelect = page.locator('[data-testid="pf-filter-select"]').first();
  await kindSelect.waitFor({ state: "visible", timeout: 5_000 });
  for (const kindVal of ["node", "chamber", "pack", "all"] as const) {
    await watchdog.clickAndVerifyReaction(kindSelect, {
      label: `pf-filter-open-${kindVal}`,
      timeoutMs: 4_000,
      verify: async () => page.locator(`[data-option-value="${kindVal}"]`).first().isVisible().catch(() => false),
    });
    const opt = page.locator(`[data-option-value="${kindVal}"]`).first();
    await watchdog.clickAndVerifyReaction(opt, {
      label: `pf-filter-pick-${kindVal}`,
      timeoutMs: 4_000,
      verify: async () => (await kindSelect.getAttribute("data-value")) === kindVal,
    });
  }

  const catSelect = page.locator('[data-testid="pf-category-select"]').first();
  await catSelect.waitFor({ state: "visible", timeout: 5_000 });
  const openSelectOptions = page.locator('.calcite-select-content [role="option"]');
  await watchdog.clickAndVerifyReaction(catSelect, {
    label: "pf-category-open",
    timeoutMs: 4_000,
    verify: async () => (await openSelectOptions.count()) >= 3,
  });
  const secondCatVal = await openSelectOptions.nth(1).getAttribute("data-option-value");
  assert.ok(secondCatVal && secondCatVal !== "all", "分类下拉应至少包含 1 个具体分类");
  await watchdog.clickAndVerifyReaction(openSelectOptions.nth(1), {
    label: `pf-category-pick-${secondCatVal}`,
    timeoutMs: 4_000,
    verify: async () => (await catSelect.getAttribute("data-value")) === secondCatVal,
  });
  // Reset back to all categories
  await watchdog.clickAndVerifyReaction(catSelect, {
    label: "pf-category-reopen-reset",
    timeoutMs: 4_000,
    verify: async () => page.locator('.calcite-select-content [data-option-value="all"]').first().isVisible().catch(() => false),
  });
  await watchdog.clickAndVerifyReaction(page.locator('.calcite-select-content [data-option-value="all"]').first(), {
    label: "pf-category-reset-all",
    timeoutMs: 4_000,
    verify: async () => (await catSelect.getAttribute("data-value")) === "all",
  });

  const prefabCards = page.locator('[data-testid="pf-builtin-prefabs-section"] [data-testid^="pf-asset-item-"]:visible');
  await prefabCards.first().waitFor({ state: "visible", timeout: 6_000 });
  const firstPrefabCard = prefabCards.first();
  await watchdog.clickAndVerifyReaction(firstPrefabCard, {
    label: "pf-select-first-builtin-card",
    timeoutMs: 5_000,
    verify: async () => ((await firstPrefabCard.getAttribute("class")) ?? "").split(/\s+/).includes("is-selected"),
  });
  notes.push(`prefab factory filters & cards verified (visible cards=${await prefabCards.count()})`);

  // Switch back to the canvas tab strictly
  const canvasTab = page.locator(`[data-testid="wb-tab-canvas:${seeded.graphId}"]`).first();
  await canvasTab.waitFor({ state: "visible", timeout: 6_000 });
  await watchdog.clickAndVerifyReaction(canvasTab, {
    label: "return-to-canvas-tab",
    verify: async () =>
      (await canvasTab.getAttribute("aria-selected")) === "true" &&
      (await flowCanvas.isVisible().catch(() => false)),
  });

  // 8. TB-04: Hard reload restores Canvas DIRECTLY (NO sidebar-reopen mask!)
  await watchdog.reloadAndVerify("canvas-nodes-direct-restore-after-reload", async () => {
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 20_000 });
    await page.locator(".react-flow__node").first().waitFor({ state: "visible", timeout: 15_000 });
    const reloadNodeCount = await page.locator(".react-flow__node").count();
    assert.ok(reloadNodeCount >= 3, `F5 硬刷新后画布应直接恢复至少 3 个节点，实际 ${reloadNodeCount}`);
    notes.push(`post-reload direct canvas restore verified: nodes=${reloadNodeCount}`);
  });

  // 9. TB-05: BLOCKING geometry audit across 1440×900 & 1200×800
  geometry = await auditViewportGeometry(
    page,
    [
      { width: 1440, height: 900, label: "desktop-1440" },
      { width: 1200, height: 800, label: "laptop-1200" },
    ],
    { throwOnIssues: true },
  );
  for (const r of geometry.results) {
    notes.push(
      `TB-05 ${r.viewport}: scroll=${r.scrollWidth}/${r.clientWidth}, topbar=${r.topbarScrollWidth ?? "n/a"}/${
        r.topbarClientWidth ?? "n/a"
      }, buttons=${r.buttonsChecked}, issues=${r.issues.length}`,
    );
  }

  // 10. TB-01 / TB-02 zero silent errors assertion
  await watchdog.assertClean({ label: "sweep-03-final" });
  passed = true;
});
