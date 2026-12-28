/**
 * Cycle 1 · Track T03 — L3 Sweep 05：AI 助手抽屉 + 模型浮层分层 Escape 守卫 + 全量设置子导航 + 暗亮/中英切换与 CJK 审计 + 三视口强阻断几何巡检。
 *
 * 验证链路（零静默跳过、`throwOnIssues: true`）：
 * 1. 启动隔离 Daemon，注入纯脚本图 `tb-sweep05-host`（保证画布与 AI 助手活动图就绪）；
 * 2. 点击顶栏 `topbar-ai-btn` 打开 AI 助手抽屉，等待 `assistant-drawer` 可见；
 *    打开模型浮层（`assistant-model-switcher-btn` → `assistant-model-popover`），
 *    按一次 `Escape` 断言浮层关闭但抽屉保持打开，再点击 `topbar-ai-btn` 关闭抽屉；
 * 3. 通过顶栏 `+` 菜单打开 `settings`（`wb-tab-add-settings`）页签；
 * 4. 严格切换全部 7 个设置子导航项（`models` / `network` / `tools` / `components` / `environment` / `appearance` / `habits`）；
 * 5. 在外观页严格切换暗亮主题（`theme-scheme-dark` → `theme-scheme-light`），再在「习惯与快捷键」页切换中英文（`locale-btn-en-US` → CJK 零泄露审计含快捷键子页 → `locale-btn-zh-CN`）；
 * 6. 在 `1440×900`、`1200×800` 与 `390×844` 三视口执行严格阻断 `auditViewportGeometry`（`throwOnIssues: true`）；
 * 7. TB-01 / TB-02 终审零违背。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import {
  auditTextCjkLeaks,
  auditViewportGeometry,
  type GeometryAuditReport,
} from "../../harness/geometry-audit.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

test(
  "L3 sweep/05: assistant drawer + model popover Escape guard, all 7 settings tabs, theme/i18n & blocking 3-viewport geometry",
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
    let geometry: GeometryAuditReport | undefined;
    let passed = false;
    const notes: string[] = [];

    t.after(async () => {
      let traces: string[] = [];
      try {
        if (!passed && browserHandle) {
          traces = await browserHandle.saveTraceOnFailure("sweep-05-assistant-settings");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "sweep/05-assistant-settings-theme-and-viewports",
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

    await seedScriptOnlyGraph(daemon, {
      graphId: "tb-sweep05-host",
      name: "Sweep 05 Host Graph",
      labels: { source: "Input", script: "Script", sink: "Delivery" },
    });

    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    // 1. Open AI Assistant drawer + test model popover layered Escape guard + close cleanly
    const aiBtn = page.locator('[data-testid="topbar-ai-btn"]').first();
    await aiBtn.waitFor({ state: "visible", timeout: 8_000 });
    const rightDrawer = page.locator('[data-testid="ai-assistant-drawer"]').first();
    const assistantDrawer = page.locator('[data-testid="assistant-drawer"]').first();

    await watchdog.clickAndVerifyReaction(aiBtn, {
      label: "open-assistant-drawer",
      timeoutMs: 10_000,
      verify: async () => assistantDrawer.isVisible().catch(() => false),
    });

    const modelSwitcherBtn = page.locator('[data-testid="assistant-model-switcher-btn"]').first();
    await modelSwitcherBtn.waitFor({ state: "visible", timeout: 8_000 });
    const modelPopover = page.locator('[data-testid="assistant-model-popover"]').first();
    await watchdog.clickAndVerifyReaction(modelSwitcherBtn, {
      label: "open-assistant-model-popover",
      verify: async () => modelPopover.isVisible().catch(() => false),
    });

    // Press Escape once: closes model popover, drawer MUST remain open!
    await page.keyboard.press("Escape");
    await modelPopover.waitFor({ state: "hidden", timeout: 4_000 });
    assert.equal(await assistantDrawer.isVisible(), true, "按一次 Escape 关闭模型浮层后，AI 助手抽屉必须保持打开");

    await watchdog.clickAndVerifyReaction(aiBtn, {
      label: "close-assistant-drawer",
      timeoutMs: 6_000,
      verify: async () => ((await rightDrawer.getAttribute("class")) ?? "").includes("drawer-hidden"),
    });
    notes.push("assistant drawer open, model popover Escape guard & close verified");

    // 2. Open Settings tab via topbar '+' menu (`wb-tab-add-settings`)
    const tabAddBtn = page.locator('[data-testid="wb-tab-add-btn"]').first();
    await watchdog.clickAndVerifyReaction(tabAddBtn, {
      label: "open-add-menu-for-settings",
      verify: async () => page.locator('[data-testid="wb-tab-add-settings"]').first().isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="wb-tab-add-settings"]').first(), {
      label: "open-settings-tab",
      timeoutMs: 10_000,
      verify: async () => page.locator('[data-testid="settings-tab-models"]').first().isVisible().catch(() => false),
    });

    // 3. Strictly click ALL 7 settings subnav items (zero skips!)
    const subnavOrder = [
      "settings-tab-network",
      "settings-tab-tools",
      "settings-tab-components",
      "settings-tab-environment",
      "settings-tab-models",
      "settings-tab-habits",
      "settings-tab-appearance",
    ] as const;
    for (const id of subnavOrder) {
      const btn = page.locator(`[data-testid="${id}"]`).first();
      await btn.waitFor({ state: "visible", timeout: 6_000 });
      await watchdog.clickAndVerifyReaction(btn, {
        label: `click-${id}`,
        timeoutMs: 5_000,
        verify: async () => (await btn.getAttribute("aria-selected")) === "true",
      });
    }
    notes.push(`all ${subnavOrder.length} settings subnav tabs verified`);

    // 4. Strictly toggle theme (dark -> light) on Appearance, then language (en-US -> audit CJK -> zh-CN) on Habits & Shortcuts
    const darkBtn = page.locator('[data-testid="theme-scheme-dark"]').first();
    const lightBtn = page.locator('[data-testid="theme-scheme-light"]').first();
    await darkBtn.waitFor({ state: "visible", timeout: 6_000 });
    await watchdog.clickAndVerifyReaction(darkBtn, {
      label: "toggle-theme-dark",
      verify: async () => (await darkBtn.getAttribute("aria-pressed")) === "true",
    });
    assert.equal(
      await page.evaluate(() => String((globalThis as Record<string, any>).document.documentElement.dataset.colorScheme ?? "")),
      "dark",
      "切换暗色模式后 html[data-color-scheme] 应为 dark",
    );

    await watchdog.clickAndVerifyReaction(lightBtn, {
      label: "toggle-theme-light",
      verify: async () => (await lightBtn.getAttribute("aria-pressed")) === "true",
    });
    notes.push("theme dark/light toggle verified");

    // Navigate to Habits & Shortcuts tab where language & wheel habits live
    const habitsTabBtn = page.locator('[data-testid="settings-tab-habits"]').first();
    await watchdog.clickAndVerifyReaction(habitsTabBtn, {
      label: "open-habits-tab-for-locale",
      timeoutMs: 5_000,
      verify: async () => (await habitsTabBtn.getAttribute("aria-selected")) === "true",
    });

    const enBtn = page.locator('[data-testid="locale-btn-en-US"]').first();
    const zhBtn = page.locator('[data-testid="locale-btn-zh-CN"]').first();
    await enBtn.waitFor({ state: "visible", timeout: 6_000 });
    await watchdog.clickAndVerifyReaction(enBtn, {
      label: "toggle-locale-en-US",
      verify: async () => (await enBtn.getAttribute("aria-pressed")) === "true",
    });
    await page.waitForTimeout(150);
    await auditTextCjkLeaks(page, { label: "sweep05-settings-habits-en-US" });

    // Also audit Shortcuts subpage in en-US
    const shortcutsSubBtn = page.locator('[data-testid="settings-subnav-item-shortcuts"]').first();
    await watchdog.clickAndVerifyReaction(shortcutsSubBtn, {
      label: "open-habits-shortcuts-subpage",
      timeoutMs: 5_000,
      verify: async () => (await shortcutsSubBtn.getAttribute("aria-selected")) === "true",
    });
    await page.waitForTimeout(150);
    await auditTextCjkLeaks(page, { label: "sweep05-settings-shortcuts-en-US" });

    const habitsSubBtn = page.locator('[data-testid="settings-subnav-item-habits"]').first();
    await watchdog.clickAndVerifyReaction(habitsSubBtn, {
      label: "return-habits-language-subpage",
      timeoutMs: 5_000,
      verify: async () => (await habitsSubBtn.getAttribute("aria-selected")) === "true",
    });

    await watchdog.clickAndVerifyReaction(zhBtn, {
      label: "toggle-locale-zh-CN",
      verify: async () => (await zhBtn.getAttribute("aria-pressed")) === "true",
    });
    notes.push("locale en-US (with zero-CJK audit on Habits & Shortcuts) & zh-CN toggle verified");

    // 5. TB-05: BLOCKING 3-viewport geometry audit (1440x900, 1200x800, 390x844)
    geometry = await auditViewportGeometry(
      page,
      [
        { width: 1440, height: 900, label: "desktop-1440" },
        { width: 1200, height: 800, label: "laptop-1200" },
        { width: 390, height: 844, label: "mobile-390" },
      ],
      { throwOnIssues: true },
    );
    for (const r of geometry.results) {
      notes.push(
        `TB-05 ${r.viewport}: scroll=${r.scrollWidth}/${r.clientWidth}, topbar=${r.topbarScrollWidth ?? "n/a"}/${
          r.topbarClientWidth ?? "n/a"
        }, portals=${r.portalsChecked}, buttons=${r.buttonsChecked}, issues=${r.issues.length}`,
      );
    }

    // 6. TB-01 / TB-02 zero silent errors assertion
    await watchdog.assertClean({ label: "sweep-05-final" });
    passed = true;
  },
);
