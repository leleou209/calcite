/**
 * Cycle 1 · Track T03 — L3 Sweep 01：顶栏、多标签页开/切/关、侧边栏、快速入门与项目管理严格巡检（零静默跳过）。
 *
 * 验证链路：
 * 1. 启动隔离 Daemon，注入纯脚本图 `tb-shell-tabs`；
 * 2. 打开真实浏览器 + `PageWatchdog`，通过顶栏 `+` 菜单依次打开 `editor` 与 `factory` 工具页签，
 *    严格断言 `afterTabs > beforeTabs`（彻底修复 `>=` 伪断言漏洞）；
 * 3. 在多个页签间切换并断言 `aria-selected="true"`，随后真实点击关闭按钮 `wb-tab-close-factory` 断言页签数严格减 1；
 * 4. 逐一点击左侧活动栏书签（`left-rail-resources` / `left-rail-nodes` / `left-rail-workspace`）并断言真实反应；
 * 5. 严格打开并关闭 `QuickStartGuide`（`topbar-guide-btn` → `quick-start-guide` → `quick-start-close`）；
 * 6. 严格打开 `ProjectModal`（`topbar-project-btn`），切换 `project-tab-environment` / `project-tab-workspace` 后 `Escape` 关闭；
 * 7. TB-04 执行真实 F5 硬刷新，验证页签恢复与 seeded 图持久存活；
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

test("L3 sweep/01: shell topbar, strict multi-tab open/switch/close, left rail, project modal, reload & blocking TB-05", { timeout: 90_000 }, async (t) => {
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
        traces = await browserHandle.saveTraceOnFailure("sweep-01-shell-tabs");
      }
      if (watchdog) {
        writeReleaseGateSummary({
          runId: config.runId,
          runOutputDir: config.runOutputDir,
          suite: "sweep/01-shell-tabs-and-projects",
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

  // 1. Seed pure script graph via isolated Daemon RPC
  const seeded = await seedScriptOnlyGraph(daemon, {
    graphId: "tb-shell-tabs",
    name: "Shell Tabs Audit Graph",
  });
  notes.push(`isolated workspace=${daemon.workspaceDir}`);
  notes.push(`seeded graph=${seeded.graphId} v${seeded.version}`);

  // 2. Launch real browser & attach watchdog
  browserHandle = await launchTestbedBrowser(config);
  notes.push(`browser=${browserHandle.browserLabel}`);
  const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
  watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

  // 3. Boot workbench via bootstrap nonce URL
  await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
  const topbar = page.locator('[data-testid="app-topbar"]');
  await topbar.waitFor({ state: "visible", timeout: 20_000 });
  await page.waitForLoadState("networkidle").catch(() => {});

  const tabAddBtn = page.locator('[data-testid="wb-tab-add-btn"]').first();
  await tabAddBtn.waitFor({ state: "visible", timeout: 8_000 });
  const tabLocator = page.locator('[data-testid="wb-tabbar"] [role="tab"]');

  // 4. Open Editor & Factory tabs via '+' menu, strictly asserting afterTabs > beforeTabs!
  const beforeEditorTabs = await tabLocator.count();
  assert.ok(beforeEditorTabs >= 1, `初始应至少已打开 1 个画布页签，实际=${beforeEditorTabs}`);

  await watchdog.clickAndVerifyReaction(tabAddBtn, {
    label: "open-wb-tab-add-menu-1",
    verify: async () => page.locator('[data-testid="wb-tab-add-editor"]').first().isVisible().catch(() => false),
  });
  await watchdog.clickAndVerifyReaction(page.locator('[data-testid="wb-tab-add-editor"]').first(), {
    label: "open-editor-tab-from-add-menu",
    timeoutMs: 10_000,
    verify: async () => (await tabLocator.count()) > beforeEditorTabs,
  });
  const afterEditorTabs = await tabLocator.count();
  assert.equal(afterEditorTabs, beforeEditorTabs + 1, `打开编辑器后页签数应严格 +1（${beforeEditorTabs} -> ${afterEditorTabs}）`);

  await watchdog.clickAndVerifyReaction(tabAddBtn, {
    label: "open-wb-tab-add-menu-2",
    verify: async () => page.locator('[data-testid="wb-tab-add-factory"]').first().isVisible().catch(() => false),
  });
  await watchdog.clickAndVerifyReaction(page.locator('[data-testid="wb-tab-add-factory"]').first(), {
    label: "open-factory-tab-from-add-menu",
    timeoutMs: 10_000,
    verify: async () => (await tabLocator.count()) > afterEditorTabs,
  });
  const afterFactoryTabs = await tabLocator.count();
  assert.equal(afterFactoryTabs, afterEditorTabs + 1, `打开预制件工厂后页签数应严格 +1（${afterEditorTabs} -> ${afterFactoryTabs}）`);
  notes.push(`tab open count progression: ${beforeEditorTabs} -> ${afterEditorTabs} -> ${afterFactoryTabs}`);

  // 5. Switch across open tabs verifying aria-selected="true"
  const openTabCount = await tabLocator.count();
  assert.ok(openTabCount >= 3, `此时应至少打开 3 个页签，实际=${openTabCount}`);
  for (let i = 0; i < 3; i++) {
    const tab = tabLocator.nth(i);
    if ((await tab.getAttribute("aria-selected")) === "true") continue;
    await watchdog.clickAndVerifyReaction(tab, {
      label: `switch-wb-tab-${i}`,
      verify: async () => (await tab.getAttribute("aria-selected")) === "true",
    });
  }

  // 6. Close the Factory tab via real close button and assert tab count decreases by 1
  const factoryTab = page.locator('[data-testid="wb-tab-factory"]').first();
  await factoryTab.hover();
  const factoryCloseBtn = page.locator('[data-testid="wb-tab-close-factory"]').first();
  await factoryCloseBtn.waitFor({ state: "visible", timeout: 4_000 });
  const tabsBeforeClose = await tabLocator.count();
  await watchdog.clickAndVerifyReaction(factoryCloseBtn, {
    label: "close-factory-tab",
    verify: async () => (await tabLocator.count()) === tabsBeforeClose - 1,
  });
  assert.equal(await factoryTab.count(), 0, "关闭后 wb-tab-factory 应从标签栏移除");
  notes.push(`real tab close verified: ${tabsBeforeClose} -> ${await tabLocator.count()}`);

  // Return to canvas tab so canvas & sidebar interactions are clean
  const canvasTab = page.locator(`[data-testid="wb-tab-canvas:${seeded.graphId}"]`).first();
  if ((await canvasTab.getAttribute("aria-selected")) !== "true") {
    await watchdog.clickAndVerifyReaction(canvasTab, {
      label: "select-canvas-tab",
      verify: async () => (await canvasTab.getAttribute("aria-selected")) === "true",
    });
  }

  // 7. Strictly test universal 4-bookmark Push left rail (workspace -> resources -> search -> scm -> workspace) + Canvas-exclusive Nodes drawer
  assert.equal(await page.locator('[data-testid="left-rail-nodes"]').count(), 0, "全局左侧栏不得包含画布专属的节点书签");
  const railButtons = [
    { bookmark: "workspace", selector: '[data-testid="left-rail-workspace"]', label: "left-rail-workspace-1" },
    { bookmark: "resources", selector: '[data-testid="left-rail-resources"]', label: "left-rail-resources" },
    { bookmark: "search", selector: '[data-testid="left-rail-search"]', label: "left-rail-search" },
    { bookmark: "scm", selector: '[data-testid="left-rail-scm"]', label: "left-rail-scm" },
    { bookmark: "workspace", selector: '[data-testid="left-rail-workspace"]', label: "left-rail-workspace-2" },
  ] as const;
  for (const item of railButtons) {
    const loc = page.locator(item.selector).first();
    await loc.waitFor({ state: "visible", timeout: 6_000 });
    await watchdog.clickAndVerifyReaction(loc, {
      label: item.label,
      timeoutMs: 5_000,
      verify: async () =>
        (await loc.getAttribute("aria-pressed")) === "true" &&
        (await page.locator(`[data-testid="left-pane-${item.bookmark}"]`).first().isVisible().catch(() => false)),
    });
  }
  await page.locator('[data-testid="sidebar-graph-list"]').first().waitFor({ state: "visible", timeout: 6_000 });

  // Verify Canvas-exclusive Node Library Drawer opens & closes cleanly inside Canvas
  const canvasNodesBtn = page.locator('[data-testid="canvas-nodes-drawer-btn"]').first();
  await canvasNodesBtn.waitFor({ state: "visible", timeout: 6_000 });
  await watchdog.clickAndVerifyReaction(canvasNodesBtn, {
    label: "open-canvas-nodes-drawer",
    verify: async () => page.locator('[data-testid="canvas-nodes-drawer"]').first().isVisible().catch(() => false),
  });
  await watchdog.clickAndVerifyReaction(page.locator('[data-testid="canvas-nodes-drawer-close"]').first(), {
    label: "close-canvas-nodes-drawer",
    verify: async () => !(await page.locator('[data-testid="canvas-nodes-drawer"]').first().isVisible().catch(() => false)),
  });
  notes.push("left push rail (workspace, resources, search, scm) + canvas internal nodes drawer strictly verified");

  // 8. Strictly open & close QuickStartGuide
  const guideBtn = page.locator('[data-testid="topbar-guide-btn"]').first();
  await guideBtn.waitFor({ state: "visible", timeout: 6_000 });
  const guideDialog = page.locator('[data-testid="quick-start-guide"]');
  await watchdog.clickAndVerifyReaction(guideBtn, {
    label: "open-quick-start-guide",
    verify: async () => guideDialog.isVisible().catch(() => false),
  });
  const guideClose = page.locator('[data-testid="quick-start-close"]').first();
  await guideClose.waitFor({ state: "visible", timeout: 4_000 });
  await watchdog.clickAndVerifyReaction(guideClose, {
    label: "close-quick-start-guide",
    verify: async () => !(await guideDialog.isVisible().catch(() => false)),
  });
  notes.push("quick-start-guide open/close strictly verified");

  // 9. Strictly open ProjectModal, switch environment/workspace tabs, and close via Escape
  const projectModal = page.locator('[data-testid="project-modal"]');
  const projectBtn = page.locator('[data-testid="topbar-project-btn"]').first();
  await projectBtn.waitFor({ state: "visible", timeout: 6_000 });
  await watchdog.clickAndVerifyReaction(projectBtn, {
    label: "open-project-modal-sidebar",
    verify: async () => projectModal.isVisible().catch(() => false),
  });

  await watchdog.clickAndVerifyReaction(page.locator('[data-testid="project-tab-environment"]').first(), {
    label: "project-modal-switch-env-tab",
    verify: async () => page.locator('[data-testid="project-environment-panel"]').isVisible().catch(() => false),
  });
  await watchdog.clickAndVerifyReaction(page.locator('[data-testid="project-tab-workspace"]').first(), {
    label: "project-modal-switch-workspace-tab",
    verify: async () => page.locator('[data-testid="project-list"]').isVisible().catch(() => false),
  });
  await page.keyboard.press("Escape");
  await projectModal.waitFor({ state: "hidden", timeout: 5_000 });
  notes.push("project-modal open/tab-switch/close strictly verified");

  // 9b. While Left Push Sidebar is OPEN, verify TRUE Push Layout (ZERO occlusion: mainContent.left >= sidebar.right - 2) + Canvas/Bottom Docks!
  const pushGeometry = await page.evaluate(() => {
    const g = globalThis as Record<string, any>;
    const sidebarEl = g.document.querySelector('[data-testid="left-workspace-sidebar"]');
    const mainEl = g.document.querySelector('.app-main-content');
    if (!sidebarEl || !mainEl) return null;
    const s = sidebarEl.getBoundingClientRect();
    const m = mainEl.getBoundingClientRect();
    return { sidebarRight: Math.round(s.right), mainLeft: Math.round(m.left), sidebarWidth: Math.round(s.width) };
  });
  assert.ok(pushGeometry && pushGeometry.sidebarWidth > 180, `展开的左侧 Push 侧栏应具真实宽度，实得=${JSON.stringify(pushGeometry)}`);
  assert.ok(
    pushGeometry.mainLeft >= pushGeometry.sidebarRight - 2,
    `挤压式左侧栏不得遮挡主内容区（mainLeft=${pushGeometry.mainLeft} 应 >= sidebarRight-2=${pushGeometry.sidebarRight - 2}）`,
  );
  await auditViewportGeometry(
    page,
    [{ width: 1440, height: 900, label: "left-drawer-open-docks-1440" }],
    {
      throwOnIssues: true,
      buttonSelectors: [
        '[data-testid="canvas-floating-dock"] button',
        '[data-testid="bottom-dock-toggle-btn"]',
      ],
    },
  );
  // Collapse Left Workspace Drawer via real collapse button so full Canvas + all nodes are audited below
  const leftCollapseBtn = page.locator('[data-testid="left-sidebar-collapse-btn"]').first();
  await leftCollapseBtn.waitFor({ state: "visible", timeout: 4_000 });
  await watchdog.clickAndVerifyReaction(leftCollapseBtn, {
    label: "collapse-left-workspace-sidebar",
    verify: async () =>
      (await page.locator('[data-testid="left-workspace-sidebar"]').first().getAttribute("data-open")) === "false",
  });
  notes.push("left drawer open-dock non-occlusion + collapse button strictly verified");

  // 10. TB-04: Hard reload & verify tabs + workspace + seeded graph persist
  const expectedTabCountAfterReload = await tabLocator.count();
  await watchdog.reloadAndVerify("shell-tabs-after-reload", async () => {
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.locator(`[data-testid="wb-tab-canvas:${seeded.graphId}"]`).first().waitFor({ state: "visible", timeout: 15_000 });
    await page.locator('[data-testid="wb-tab-editor"]').first().waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await tabLocator.count(), expectedTabCountAfterReload, "F5 硬刷新后已打开的标签页数量应与刷新前一致");
    assert.equal(await page.locator('[data-testid="wb-tab-factory"]').count(), 0, "F5 硬刷新后已关闭的预制件工厂页签不得复活");
    const listed = await daemon.rpc<{ graphs?: Array<{ id?: string; graphId?: string }> }>("workspace.list_graphs", {});
    const items = Array.isArray(listed) ? listed : (listed.graphs ?? []);
    assert.ok(
      items.some((g) => (g.id ?? g.graphId) === seeded.graphId),
      `F5 硬刷新后 Daemon 未保留图 ${seeded.graphId}`,
    );
  });

  // 11. TB-05: BLOCKING viewport geometry audit across 1440×900 & 1200×800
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

  // 12. TB-01 / TB-02 zero silent errors assertion
  await watchdog.assertClean({ label: "sweep-01-final" });
  passed = true;
});
