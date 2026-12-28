/**
 * Cycle 1 · Track T03 — L3 Journey 06：en-US 零中文泄露审计 + 暗色模式 + 分层 Escape + AI 抽屉不遮挡设置 + 三视口强阻断几何审计。
 *
 * 验证链路：
 * 1. 启动隔离 Daemon，通过 `seedDiverseShowcaseGraph` 注入 6 类英文节点展示图（Media / Text / Script / Knowledge / Gate / Delivery）；
 * 2. 在 UI 中打开设置 → 外观切换 Dark 主题（`theme-scheme-dark`），再切至使用习惯（`settings-tab-habits`）切换英文界面（`locale-btn-en-US`）；
 * 3. 在 `en-US` + Dark 模式下逐面运行 `auditTextCjkLeaks`（断言 0 处未翻译中文 UI 文案泄露！）：
 *    - 设置页（Settings）
 *    - 画布（Canvas）
 *    - 空白画布右键菜单（`canvas-context-menu[data-context-kind="pane"]`）并验证打开菜单时 `portalsChecked > 0`
 *    - 节点右键菜单（`canvas-context-menu[data-context-kind="node"]`）
 *    - 底部控制台展开态（GlobalBottomDock）
 *    - 数据与知识中心（DataKnowledgeHub）
 * 4. 分层 Escape 守卫：在画布上打开 AI 助手抽屉（`topbar-ai-btn`）→ 打开模型选择浮层（`assistant-model-switcher-btn`）→
 *    按一次 `Escape` 断言仅关闭 `assistant-model-popover` 而 `assistant-drawer` 保持打开！
 * 5. 验证设置页打开 AI 抽屉时设置页交互按钮不被遮挡（TB-05 阻塞审计）；
 * 6. 在画布页执行 3 视口强阻断 `auditViewportGeometry`（`1440×900`、`1200×800`、`390×844`，`throwOnIssues: true`），
 *    并在 `390×844` 下显式断言画布 `▶ Run` 按钮（`studio-quick-run-btn`）可见、完全在视口内且无遮挡！
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { seedDiverseShowcaseGraph } from "../../fixtures/seed-projects.ts";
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
  "L3 journeys/j06: en-US Dark zero-CJK leak audit, layered Escape, AI drawer non-occlusion & blocking 3-viewport geometry",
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
          traces = await browserHandle.saveTraceOnFailure("j06-i18n-geometry");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "journeys/j06-emergency-stop-and-i18n-geometry",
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

    // 1. Seed diverse 6-node English showcase graph (media, text, script, knowledge, gate, delivery)
    const seeded = await seedDiverseShowcaseGraph(daemon, {
      graphId: "tb-j06-showcase",
      name: "J06 Showcase Pipeline",
    });
    notes.push(`seeded diverse showcase graph=${seeded.graphId} v${seeded.version}`);

    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    // 2. Open Settings -> Appearance and switch to Dark Mode + en-US
    const tabAddBtn = page.locator('[data-testid="wb-tab-add-btn"]').first();
    await watchdog.clickAndVerifyReaction(tabAddBtn, {
      label: "j06-open-add-menu-for-settings",
      verify: async () => page.locator('[data-testid="wb-tab-add-settings"]').first().isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="wb-tab-add-settings"]').first(), {
      label: "j06-open-settings-tab",
      timeoutMs: 10_000,
      verify: async () => page.locator('[data-testid="settings-tab-appearance"]').first().isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="settings-tab-appearance"]').first(), {
      label: "j06-open-appearance-subtab",
      verify: async () => page.locator('[data-testid="theme-scheme-dark"]').first().isVisible().catch(() => false),
    });

    const darkBtn = page.locator('[data-testid="theme-scheme-dark"]').first();
    await watchdog.clickAndVerifyReaction(darkBtn, {
      label: "j06-enable-dark-mode",
      verify: async () => (await darkBtn.getAttribute("aria-pressed")) === "true",
    });
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="settings-tab-habits"]').first(), {
      label: "j06-open-habits-subtab",
      verify: async () => page.locator('[data-testid="locale-btn-en-US"]').first().isVisible().catch(() => false),
    });
    const enBtn = page.locator('[data-testid="locale-btn-en-US"]').first();
    await watchdog.clickAndVerifyReaction(enBtn, {
      label: "j06-switch-locale-en-US",
      verify: async () => (await enBtn.getAttribute("aria-pressed")) === "true",
    });
    await page.waitForTimeout(200);

    // 3. Audit Settings (en-US + Dark) for zero CJK leaks & verify AI drawer does NOT occlude Settings buttons
    await auditTextCjkLeaks(page, { label: "settings-habits-en-US" });
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="settings-tab-appearance"]').first(), {
      label: "j06-return-appearance-subtab",
      verify: async () => page.locator('[data-testid="theme-scheme-dark"]').first().isVisible().catch(() => false),
    });
    await auditTextCjkLeaks(page, { label: "settings-appearance-en-US" });
    notes.push("CJK leak audit passed on Settings Habits & Appearance (en-US)");

    // Open AI drawer while on Settings and assert Settings buttons remain unoccluded & clickable
    const aiBtn = page.locator('[data-testid="topbar-ai-btn"]').first();
    const rightDrawer = page.locator('[data-testid="ai-assistant-drawer"]').first();
    await watchdog.clickAndVerifyReaction(aiBtn, {
      label: "j06-open-ai-drawer-on-settings",
      timeoutMs: 8_000,
      verify: async () => {
        const cls = (await rightDrawer.getAttribute("class")) ?? "";
        return cls.includes("is-open");
      },
    });
    await page.locator('[data-testid="assistant-drawer"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await auditViewportGeometry(
      page,
      [{ width: 1440, height: 900, label: "settings-ai-drawer-1440" }],
      { throwOnIssues: true },
    );
    // Close AI drawer before moving to Canvas
    await watchdog.clickAndVerifyReaction(aiBtn, {
      label: "j06-close-ai-drawer-on-settings",
      timeoutMs: 6_000,
      verify: async () => {
        const cls = (await rightDrawer.getAttribute("class")) ?? "";
        return cls.includes("drawer-hidden");
      },
    });
    notes.push("verified AI drawer does not occlude Settings buttons");

    // 4. Switch to Canvas tab -> verify layered Escape inside AI Assistant model popover!
    const canvasTab = page.locator(`[data-testid="wb-tab-canvas:${seeded.graphId}"]`).first();
    await canvasTab.waitFor({ state: "visible", timeout: 8_000 });
    await watchdog.clickAndVerifyReaction(canvasTab, {
      label: "j06-switch-to-showcase-canvas",
      verify: async () => page.locator('[data-testid="flow-canvas"]').first().isVisible().catch(() => false),
    });
    await page.locator('[data-testid="flow-node-n_script"]').first().waitFor({ state: "visible", timeout: 12_000 });

    await watchdog.clickAndVerifyReaction(aiBtn, {
      label: "j06-open-ai-drawer-on-canvas",
      timeoutMs: 8_000,
      verify: async () => page.locator('[data-testid="assistant-drawer"]').first().isVisible().catch(() => false),
    });
    const modelSwitcherBtn = page.locator('[data-testid="assistant-model-switcher-btn"]').first();
    await modelSwitcherBtn.waitFor({ state: "visible", timeout: 8_000 });
    const modelPopover = page.locator('[data-testid="assistant-model-popover"]').first();
    await watchdog.clickAndVerifyReaction(modelSwitcherBtn, {
      label: "j06-open-assistant-model-popover",
      verify: async () => modelPopover.isVisible().catch(() => false),
    });

    // Press Escape ONCE: MUST close model popover while keeping AI Assistant drawer OPEN!
    await page.keyboard.press("Escape");
    await modelPopover.waitFor({ state: "hidden", timeout: 4_000 });
    assert.equal(
      await page.locator('[data-testid="assistant-drawer"]').first().isVisible(),
      true,
      "分层 Escape 违背：在模型浮层内按一次 Escape 后，AI 助手抽屉必须保持打开！",
    );
    notes.push("layered Escape verified: model popover closed while assistant drawer stayed open");

    // Close AI Assistant drawer cleanly
    await watchdog.clickAndVerifyReaction(aiBtn, {
      label: "j06-close-ai-drawer-on-canvas",
      verify: async () => {
        const cls = (await rightDrawer.getAttribute("class")) ?? "";
        return cls.includes("drawer-hidden");
      },
    });

    // 5. Audit Canvas, Pane Right-Click Menu (with portalsChecked > 0), Node Right-Click Menu, Bottom Dock & DataKnowledgeHub for ZERO CJK leaks!
    await auditTextCjkLeaks(page, { label: "canvas-en-US" });

    // Pane Right-Click Context Menu
    const flowPane = page.locator(".react-flow__pane").first();
    const paneBox = await flowPane.boundingBox();
    assert.ok(paneBox, "无法获取画布 .react-flow__pane 边界");
    await page.mouse.click(paneBox.x + 28, paneBox.y + 28, { button: "right" });
    const ctxMenu = page.locator('[data-testid="canvas-context-menu"]').first();
    await ctxMenu.waitFor({ state: "visible", timeout: 5_000 });
    await auditTextCjkLeaks(page, { label: "canvas-pane-context-menu-en-US" });
    const portalAudit = await auditViewportGeometry(
      page,
      [{ width: 1440, height: 900, label: "canvas-ctx-menu-1440" }],
      { throwOnIssues: true, allowOpenOverlayOcclusion: true },
    );
    assert.ok(
      (portalAudit.results[0]?.portalsChecked ?? 0) > 0,
      `打开画布右键菜单时 portalsChecked 应 > 0，实际=${portalAudit.results[0]?.portalsChecked}`,
    );
    await page.keyboard.press("Escape");
    await ctxMenu.waitFor({ state: "hidden", timeout: 4_000 });

    // Node Right-Click Context Menu
    await page.locator('[data-testid="flow-node-n_script"]').first().click({ button: "right" });
    await ctxMenu.waitFor({ state: "visible", timeout: 5_000 });
    await auditTextCjkLeaks(page, { label: "canvas-node-context-menu-en-US" });
    await page.keyboard.press("Escape");
    await ctxMenu.waitFor({ state: "hidden", timeout: 4_000 });

    // Bottom Dock (expanded)
    const dockToggle = page.locator('[data-testid="bottom-dock-toggle-btn"]').first();
    await dockToggle.waitFor({ state: "visible", timeout: 6_000 });
    await watchdog.clickAndVerifyReaction(dockToggle, {
      label: "j06-expand-bottom-dock-en-US",
      verify: async () => (await dockToggle.getAttribute("aria-expanded")) === "true",
    });
    await auditTextCjkLeaks(page, { label: "bottom-dock-en-US" });
    await watchdog.clickAndVerifyReaction(dockToggle, {
      label: "j06-collapse-bottom-dock-en-US",
      verify: async () => (await dockToggle.getAttribute("aria-expanded")) === "false",
    });

    // Data & Knowledge Hub
    await watchdog.clickAndVerifyReaction(tabAddBtn, {
      label: "j06-open-add-menu-for-dkh",
      verify: async () => page.locator('[data-testid="wb-tab-add-data-knowledge"]').first().isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="wb-tab-add-data-knowledge"]').first(), {
      label: "j06-open-dkh-en-US",
      timeoutMs: 10_000,
      verify: async () => page.locator('[data-testid="data-knowledge-hub"]').first().isVisible().catch(() => false),
    });
    await auditTextCjkLeaks(page, { label: "data-knowledge-hub-en-US" });
    notes.push("CJK leak audit passed across Settings, Canvas, Pane/Node Context Menus, Bottom Dock & DataKnowledgeHub");

    // Return to Canvas tab for blocking 3-viewport geometry & mobile Run button check
    await watchdog.clickAndVerifyReaction(canvasTab, {
      label: "j06-return-canvas-for-geometry",
      verify: async () => page.locator('[data-testid="flow-canvas"]').first().isVisible().catch(() => false),
    });

    // 6. BLOCKING 3-viewport geometry audit (1440×900, 1200×800, 390×844) + explicit 390px Run button check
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
        }, buttons=${r.buttonsChecked}, portals=${r.portalsChecked}, issues=${r.issues.length}`,
      );
    }

    // Explicit 390×844 Canvas Run button visibility, in-bounds & non-occlusion assertion
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    const mobileRunCheck = await page.evaluate(() => {
      const g = globalThis as Record<string, any>;
      const btn = g.document.querySelector('[data-testid="studio-quick-run-btn"]');
      if (!btn) return { found: false };
      const r = btn.getBoundingClientRect();
      const vw = g.document.documentElement.clientWidth as number;
      const vh = g.document.documentElement.clientHeight as number;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hit = g.document.elementFromPoint(cx, cy);
      return {
        found: true,
        width: Math.round(r.width),
        height: Math.round(r.height),
        left: Math.round(r.left),
        right: Math.round(r.right),
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        vw,
        vh,
        inBounds: r.left >= -1 && r.right <= vw + 1 && r.top >= -1 && r.bottom <= vh + 1 && r.width >= 20 && r.height >= 20,
        unoccluded: Boolean(hit && (hit === btn || btn.contains(hit))),
      };
    });
    assert.equal(mobileRunCheck.found, true, "390×844 视口下未找到画布运行按钮 studio-quick-run-btn");
    assert.equal(
      mobileRunCheck.inBounds,
      true,
      `390×844 视口下画布 ▶ Run 按钮被裁切或超出边界：${JSON.stringify(mobileRunCheck)}`,
    );
    assert.equal(
      mobileRunCheck.unoccluded,
      true,
      `390×844 视口下画布 ▶ Run 按钮中心点被遮挡：${JSON.stringify(mobileRunCheck)}`,
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    notes.push(`mobile 390x844 studio-quick-run-btn verified: ${JSON.stringify(mobileRunCheck)}`);

    await watchdog.assertClean({ label: "j06-final" });
    passed = true;
  },
);
