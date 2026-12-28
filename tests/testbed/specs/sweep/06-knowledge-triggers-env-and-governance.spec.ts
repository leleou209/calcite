/**
 * Cycle 1 · Track T03 — L3 Sweep 06：全站 7 个域/内置工具页签（含 editor / terminal）、AG-12 常驻底栏与真实治理抽屉严格巡检。
 *
 * 验证链路（零静默跳过、严禁 `governance-unsupported` 回退）：
 * 1. 启动隔离 Daemon，注入宿主纯脚本图 `tb-sweep06-host`；
 * 2. 通过顶栏 `+` 菜单依次打开全部 7 个域与内置工具页签：
 *    - `data-knowledge` (`wb-tab-add-data-knowledge`)
 *    - `triggers` (`wb-tab-add-triggers`)
 *    - `editor` (`wb-tab-add-editor`)
 *    - `terminal` (`wb-tab-add-terminal`)
 *    - `browser` (`wb-tab-add-browser`)
 *    - `desktop` (`wb-tab-add-desktop`)
 *    - `app-specialists` (`wb-tab-add-app-specialists`)
 *    对每一个页签严格断言：① 根视图正常渲染 ② `[data-testid="global-bottom-dock"]` 持续常驻可见（AG-12）③ 零 ErrorBoundary；
 * 3. 切回画布页签，点击 `topbar-ai-btn` 打开右侧栏，显式等待懒加载的 `[data-testid="dock-tab-governance"]` 可见后点击切换，
 *    **强断言** `[data-testid="governance-panel"]` 正常渲染且 `[data-testid="governance-unsupported"]` 不得出现！
 * 4. TB-01 / TB-02 终审零违背。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

interface DomainTabCheck {
  kind: string;
  menuTestId: string;
  expectedRootSelector: string;
}

const DOMAIN_TABS: DomainTabCheck[] = [
  {
    kind: "data-knowledge",
    menuTestId: "wb-tab-add-data-knowledge",
    expectedRootSelector: '[data-testid="data-knowledge-hub"]',
  },
  {
    kind: "triggers",
    menuTestId: "wb-tab-add-triggers",
    expectedRootSelector: '[data-testid="triggers-hub-page"]',
  },
  {
    kind: "editor",
    menuTestId: "wb-tab-add-editor",
    expectedRootSelector: '[data-testid="builtin-tab-editor"]',
  },
  {
    kind: "terminal",
    menuTestId: "wb-tab-add-terminal",
    expectedRootSelector: '[data-testid="builtin-tab-terminal"]',
  },
  {
    kind: "browser",
    menuTestId: "wb-tab-add-browser",
    expectedRootSelector: '[data-testid="builtin-tab-browser"], [data-testid="browser-dock"]',
  },
  {
    kind: "desktop",
    menuTestId: "wb-tab-add-desktop",
    expectedRootSelector: '[data-testid="builtin-tab-desktop"], [data-testid="environment-monitor-panel"]',
  },
  {
    kind: "app-specialists",
    menuTestId: "wb-tab-add-app-specialists",
    expectedRootSelector: '[data-testid="builtin-tab-app-specialists"], [data-testid="app-specialists-hub"]',
  },
];

test(
  "L3 sweep/06: data-knowledge, triggers, editor, terminal, browser, desktop, app-specialists, AG-12 dock & real governance panel",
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
          traces = await browserHandle.saveTraceOnFailure("sweep-06-domain-governance");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "sweep/06-knowledge-triggers-env-and-governance",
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

    const seeded = await seedScriptOnlyGraph(daemon, {
      graphId: "tb-sweep06-host",
      name: "Sweep 06 Domain Tabs Host",
    });
    notes.push(`seeded graph=${seeded.graphId} v${seeded.version}`);

    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    const dock = page.locator('[data-testid="global-bottom-dock"]').first();
    await dock.waitFor({ state: "visible", timeout: 10_000 });

    const tabAddBtn = page.locator('[data-testid="wb-tab-add-btn"]').first();
    await tabAddBtn.waitFor({ state: "visible", timeout: 8_000 });

    // 1. Open and strictly verify all 7 domain & builtin tool tabs (including editor & terminal)
    for (const spec of DOMAIN_TABS) {
      await watchdog.clickAndVerifyReaction(tabAddBtn, {
        label: `open-add-menu-for-${spec.kind}`,
        verify: async () => page.locator(`[data-testid="${spec.menuTestId}"]`).first().isVisible().catch(() => false),
      });
      const menuItem = page.locator(`[data-testid="${spec.menuTestId}"]`).first();
      await menuItem.waitFor({ state: "visible", timeout: 5_000 });
      await watchdog.clickAndVerifyReaction(menuItem, {
        label: `open-domain-tab-${spec.kind}`,
        timeoutMs: 12_000,
        verify: async () => page.locator(spec.expectedRootSelector).first().isVisible().catch(() => false),
      });
      await page.waitForTimeout(180);

      // AG-12 full-site invariant: GlobalBottomDock MUST stay visible across every single domain tab
      assert.equal(
        await dock.isVisible(),
        true,
        `AG-12 违背：切换到页签 "${spec.kind}" 后 global-bottom-dock 不可见`,
      );

      // Immediate ErrorBoundary check
      const ebHits = await watchdog.checkErrorBoundary();
      assert.equal(ebHits.length, 0, `页签 "${spec.kind}" 触发了 React ErrorBoundary`);
      notes.push(`verified tab=${spec.kind} (root visible, global-bottom-dock persistent)`);
    }

    // 2. Return to Canvas tab so Governance domain binds to active graph & branch
    const canvasTab = page.locator(`[data-testid="wb-tab-canvas:${seeded.graphId}"]`).first();
    await canvasTab.waitFor({ state: "visible", timeout: 8_000 });
    await watchdog.clickAndVerifyReaction(canvasTab, {
      label: "return-canvas-for-governance",
      verify: async () => page.locator('[data-testid="flow-canvas"]').first().isVisible().catch(() => false),
    });

    // 3. Open Right Dock via topbar-ai-btn, WAIT for lazy AssistantDrawer -> dock-tab-governance, and strictly assert real GovernancePanel!
    const aiBtn = page.locator('[data-testid="topbar-ai-btn"]').first();
    await aiBtn.waitFor({ state: "visible", timeout: 6_000 });
    await watchdog.clickAndVerifyReaction(aiBtn, {
      label: "open-right-dock-for-governance",
      timeoutMs: 10_000,
      verify: async () => page.locator('[data-testid="assistant-drawer"]').first().isVisible().catch(() => false),
    });

    const govTab = page.locator('[data-testid="dock-tab-governance"]').first();
    await govTab.waitFor({ state: "visible", timeout: 10_000 });
    const govPanel = page.locator('[data-testid="governance-panel"]').first();
    await watchdog.clickAndVerifyReaction(govTab, {
      label: "switch-right-dock-to-governance",
      timeoutMs: 12_000,
      verify: async () => govPanel.isVisible().catch(() => false),
    });

    assert.equal(await govPanel.isVisible(), true, "点击 dock-tab-governance 后 governance-panel 必须真正渲染");
    // Strictly BAN `governance-unsupported` fallback!
    assert.equal(
      await page.locator('[data-testid="governance-unsupported"]').count(),
      0,
      "禁止出现 governance-unsupported 降级横幅：真实隔离 Daemon 必须完整支持治理面板！",
    );
    notes.push("lazy dock-tab-governance waited & real governance-panel rendered (zero governance-unsupported)");

    await watchdog.assertClean({ label: "sweep-06-final" });
    passed = true;
  },
);
