/**
 * L3 Sweep 08 — Commit 0820851 E2E Regressions (AI Editor Context Chip + Active Resources Rail +
 * Markdown Rich Cursor Heading Insertion), Excalidraw Surface, Settings Deep Sub-Panels
 * (NetworkProxy 4 Tabs / ModelRankings / AccountChannels / AddProviderModal / CliToolKits),
 * AppSpecialistsHub, Desktop EnvironmentMonitorPanel & QuickStartGuide 3-Tab Manual.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright-core";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { auditViewportGeometry, type GeometryAuditReport } from "../../harness/geometry-audit.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

async function dismissQuickStartIfVisible(page: Page): Promise<void> {
  const guide = page.locator('[data-testid="quick-start-guide"]');
  if (await guide.waitFor({ state: "visible", timeout: 2_000 }).then(() => true).catch(() => false)) {
    await page.locator('[data-testid="quick-start-close"]').first().click();
    await guide.waitFor({ state: "hidden", timeout: 5_000 });
  }
}

async function openFileViaQuickOpen(page: Page, query: string, expectedMatch?: string): Promise<void> {
  await page.keyboard.press("Control+p");
  const input = page.locator('[data-testid="ide-quick-open-input"]').first();
  await input.waitFor({ state: "visible", timeout: 8_000 });
  await input.fill(query);
  const item = page.locator('[data-testid="ide-quick-open-item"]', { hasText: expectedMatch ?? query }).first();
  await item.waitFor({ state: "visible", timeout: 8_000 });
  await item.click();
}

test(
  "L3 sweep/08: Commit 0820851 E2E (AI Context Chip, Resources Rail, MD Cursor Heading), Excalidraw, Settings Deep Subnavs, Specialists, Desktop & Guide Manual",
  { timeout: 240_000 },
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
          traces = await browserHandle.saveTraceOnFailure("sweep-08-settings-deep-and-0820851");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "sweep/08-settings-deep-specialists-editors-and-commit0820851",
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

    await seedScriptOnlyGraph(daemon, { graphId: "tb-s08-host", name: "Sweep 08 Host Graph" });
    mkdirSync(join(daemon.workspaceDir, "docs", "live-game"), { recursive: true });
    mkdirSync(join(daemon.workspaceDir, "src"), { recursive: true });
    mkdirSync(join(daemon.workspaceDir, "boards"), { recursive: true });
    const mdFile = join(daemon.workspaceDir, "docs", "heading-cursor.md");
    const tsFile = join(daemon.workspaceDir, "src", "chip-target.ts");
    const excalidrawFile = join(daemon.workspaceDir, "boards", "arch-sketch.excalidraw");
    const htmlFile = join(daemon.workspaceDir, "docs", "game-preview.html");
    writeFileSync(mdFile, "# Intro\n\nParagraph alpha.\n\nParagraph beta.\n", "utf8");
    writeFileSync(tsFile, "export const CHIP_SYNC = 42;\n", "utf8");
    writeFileSync(
      htmlFile,
      "<!doctype html><html><body style=\"margin:0;background:#0a0a0c;color:#e5e7eb;height:100vh;\"><h1>HTML Game Preview</h1></body></html>",
      "utf8",
    );
    writeFileSync(
      join(daemon.workspaceDir, "docs", "live-game", "style.css"),
      "html,body{margin:0;height:100%;background:rgb(16, 32, 48);color:#f8fafc;font-family:sans-serif;}#hud{padding:12px;font-weight:700;}",
      "utf8",
    );
    writeFileSync(
      join(daemon.workspaceDir, "docs", "live-game", "data.json"),
      JSON.stringify({ levelStatus: "LEVEL_OK" }),
      "utf8",
    );
    writeFileSync(
      join(daemon.workspaceDir, "docs", "live-game", "game.js"),
      [
        "localStorage.setItem('calcite_game_score', '999');",
        "const saved = localStorage.getItem('calcite_game_score');",
        "const res = await fetch('./data.json');",
        "const data = await res.json();",
        "const c = document.getElementById('stage');",
        "const ctx = c.getContext('2d');",
        "ctx.fillStyle = '#22c55e';",
        "ctx.fillRect(0, 0, c.width, c.height);",
        "c.dataset.rendered = '1';",
        "document.getElementById('hud').textContent = `CANVAS_GAME_LIVE:${saved}:${data.levelStatus}`;",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(daemon.workspaceDir, "docs", "live-game", "index.html"),
      [
        "<!doctype html>",
        "<html><head><meta charset=\"utf-8\"><link rel=\"stylesheet\" href=\"./style.css\"></head>",
        "<body><div id=\"hud\">BOOTING</div><canvas id=\"stage\" width=\"160\" height=\"90\"></canvas>",
        "<script type=\"module\" src=\"./game.js\"></script></body></html>",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      excalidrawFile,
      JSON.stringify({ type: "excalidraw", version: 2, source: "calcite-test", elements: [], appState: {} }, null, 2),
      "utf8",
    );

    browserHandle = await launchTestbedBrowser(config);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, {
      screenshotDir: config.runOutputDir,
      ignoreConsolePatterns: [
        // Playwright's own addInitScript is intentionally blocked inside VisualMarkupDocumentSurface's strict <iframe sandbox="" srcDoc>.
        /Blocked script execution in 'about:srcdoc' because the document's frame is sandboxed/i,
      ],
    });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForLoadState("networkidle").catch(() => {});
    await dismissQuickStartIfVisible(page);

    // 08.1 Commit 0820851 E2E: AI Editor Context Chip sync/clear, Resources rail active highlight, MD cursor heading insert
    await t.test("08.1 Commit 0820851: AI Editor Context Chip sync/clear, Resources rail & MD cursor heading", async () => {
      // Open AI Assistant Drawer first so we can watch the context chip react in real time
      await page.locator('[data-testid="topbar-ai-btn"]').first().click();
      await page.locator('[data-testid="assistant-drawer"]').first().waitFor({ state: "visible", timeout: 10_000 });

      // Open docs/heading-cursor.md via Quick Open
      await openFileViaQuickOpen(page, "docs/heading-cursor.md", "heading-cursor.md");
      const mdSurface = page.locator('[data-testid="markdown-document-surface"]').first();
      await mdSurface.waitFor({ state: "visible", timeout: 15_000 });

      // Verify AI Editor Context Chip synced to heading-cursor.md
      const ctxChip = page.locator('[data-testid="assistant-ide-editor-context-chip"]').first();
      await ctxChip.waitFor({ state: "visible", timeout: 8_000 });
      assert.match((await ctxChip.textContent()) ?? "", /heading-cursor\.md/, "打开 MD 文件后 AI 上下文胶囊应同步显示 heading-cursor.md");

      // Switch to Rich mode, open TOC, insert H2 at cursor & verify content preserved and saved
      await mdSurface.locator('[data-testid="md-mode-rich"]').first().click();
      const prose = mdSurface.locator('[data-testid="tiptap-rich-editor"] .ProseMirror').first();
      await prose.waitFor({ state: "visible", timeout: 12_000 });
      await prose.click();
      const tocToggle = mdSurface.locator('[data-testid="md-toc-toggle"]').first();
      if (!(await mdSurface.locator('[data-testid="md-toc-add-h2"]').isVisible().catch(() => false))) {
        await tocToggle.click();
      }
      const addH2 = mdSurface.locator('[data-testid="md-toc-add-h2"]').first();
      await addH2.waitFor({ state: "visible", timeout: 6_000 });
      await addH2.click();
      await page.keyboard.type("Inserted Heading S08", { delay: 10 });
      await mdSurface.locator('[data-testid="md-rich-save-btn"]').first().click();

      const deadline = Date.now() + 8_000;
      let mdDisk = "";
      while (Date.now() < deadline) {
        mdDisk = readFileSync(mdFile, "utf8");
        if (mdDisk.includes("Inserted Heading S08")) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      assert.ok(mdDisk.includes("Inserted Heading S08"), "Rich 模式光标插入 H2 后落盘内容应包含新标题");
      assert.ok(mdDisk.includes("Paragraph alpha."), "插入标题后原有段落内容不得丢失");

      // Switch to src/chip-target.ts -> Context Chip must switch to chip-target.ts
      await openFileViaQuickOpen(page, "src/chip-target.ts", "chip-target.ts");
      await page.locator('[data-testid="ide-code-document-surface"][data-file-path="src/chip-target.ts"]').first().waitFor({ state: "visible", timeout: 12_000 });
      await page.waitForFunction(
        () => ((globalThis as Record<string, any>).document.querySelector('[data-testid="assistant-ide-editor-context-chip"]')?.textContent ?? "").includes("chip-target.ts"),
        { timeout: 8_000 },
      );

      // Verify Resources rail button highlights cleanly when clicked
      const resRail = page.locator('[data-testid="left-rail-resources"]').first();
      await resRail.click();
      await page.locator('[data-testid="left-pane-resources"]').first().waitFor({ state: "visible", timeout: 8_000 });
      const resActive =
        (await resRail.getAttribute("aria-pressed")) === "true" ||
        (await resRail.getAttribute("aria-selected")) === "true" ||
        ((await resRail.getAttribute("class")) ?? "").includes("active");
      assert.equal(resActive, true, "激活资源树后 left-rail-resources 必须呈现高亮激活态");

      // Close both open editor document tabs -> AI Editor Context Chip must clear!
      for (const closeBtnSel of [
        '[data-testid="editor-doc-close-editor:file:workspace:src/chip-target.ts"]',
        '[data-testid="editor-doc-close-editor:file:workspace:docs/heading-cursor.md"]',
      ]) {
        const closeBtn = page.locator(closeBtnSel).first();
        if (await closeBtn.isVisible().catch(() => false)) {
          await closeBtn.click();
          await page.waitForTimeout(200);
        }
      }
      await ctxChip.waitFor({ state: "detached", timeout: 8_000 });

      // Close AI drawer
      await page.locator('[data-testid="topbar-ai-btn"]').first().click();
      notes.push("08.1 Commit 0820851 E2E PASS");
    });

    // 08.2 Excalidraw Surface open
    await t.test("08.2 Excalidraw surface open & render", async () => {
      await openFileViaQuickOpen(page, "boards/arch-sketch.excalidraw", "arch-sketch.excalidraw");
      const exSurface = page.locator('[data-testid="editor-excalidraw-pane"], [data-testid="editor-excalidraw-disabled"]').first();
      await exSurface.waitFor({ state: "visible", timeout: 15_000 });
      notes.push("08.2 Excalidraw surface PASS");
    });

    // 08.2b HTML Preview iframe <-> AI Assistant splitter drag never locks cursor or sticks on mouseup over iframe
    await t.test("08.2b HTML preview iframe vs AI drawer splitter drag releases cleanly", async () => {
      await openFileViaQuickOpen(page, "docs/game-preview.html", "game-preview.html");
      const htmlIframe = page.locator('[data-testid="vm-html-iframe"]').first();
      await htmlIframe.waitFor({ state: "visible", timeout: 12_000 });

      // Open AI Assistant drawer alongside HTML preview
      const aiDrawer = page.locator('[data-testid="ai-assistant-drawer"]').first();
      if (!(await aiDrawer.evaluate((el) => el.classList.contains("is-open")).catch(() => false))) {
        await page.locator('[data-testid="topbar-ai-btn"]').first().click();
      }
      await page.locator('[data-testid="assistant-drawer"]').first().waitFor({ state: "visible", timeout: 10_000 });
      await page.waitForTimeout(260);

      const splitter = page.locator('[data-testid="splitter-assistant-drawer"]').first();
      await splitter.waitFor({ state: "visible", timeout: 8_000 });
      const beforeWidth = (await aiDrawer.boundingBox())!.width;
      const sBox = (await splitter.boundingBox())!;
      const startX = sBox.x + sBox.width / 2;
      const startY = sBox.y + sBox.height / 2;

      // Press on splitter and drag 120px LEFT directly across the HTML preview <iframe>
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(startX - 120, startY, { steps: 10 });

      // While dragging over the iframe, embedded iframe MUST have pointer-events: none and resizing flag active
      const duringDrag = await page.evaluate(() => {
        const doc = (globalThis as Record<string, any>).document;
        const win = (globalThis as Record<string, any>).window;
        const iframe = doc.querySelector('[data-testid="vm-html-iframe"]');
        return {
          paneResizing: doc.documentElement.dataset.paneResizing ?? null,
          cursorLock: doc.documentElement.getAttribute("data-cursor-lock"),
          iframePointerEvents: iframe ? win.getComputedStyle(iframe).pointerEvents : null,
        };
      });
      assert.equal(duringDrag.paneResizing, "true", `拖拽分割条期间 html[data-pane-resizing] 必须为 true: ${JSON.stringify(duringDrag)}`);
      assert.equal(duringDrag.iframePointerEvents, "none", `拖拽分割条经过 HTML iframe 时必须临时禁用 iframe pointer-events: ${JSON.stringify(duringDrag)}`);

      // Release mouse button directly on top of the HTML preview <iframe>
      await page.mouse.up();
      await page.waitForTimeout(120);

      const afterDropWidth = (await aiDrawer.boundingBox())!.width;
      assert.ok(
        afterDropWidth >= beforeWidth + 80,
        `向 HTML 预览区左拖分割条后右侧栏宽度应平滑增大: before=${Math.round(beforeWidth)}, after=${Math.round(afterDropWidth)}`,
      );

      const afterRelease = await page.evaluate(() => {
        const doc = (globalThis as Record<string, any>).document;
        const win = (globalThis as Record<string, any>).window;
        const iframe = doc.querySelector('[data-testid="vm-html-iframe"]');
        const drawer = doc.querySelector('[data-testid="ai-assistant-drawer"]');
        return {
          paneResizing: doc.documentElement.dataset.paneResizing ?? null,
          cursorLock: doc.documentElement.getAttribute("data-cursor-lock"),
          drawerResizingClass: Boolean(drawer?.classList.contains("is-resizing")),
          iframePointerEvents: iframe ? win.getComputedStyle(iframe).pointerEvents : null,
        };
      });
      assert.equal(afterRelease.paneResizing, null, `在 iframe 上方松开鼠标后必须清除 data-pane-resizing: ${JSON.stringify(afterRelease)}`);
      assert.equal(afterRelease.cursorLock, null, `在 iframe 上方松开鼠标后必须解除指针锁定: ${JSON.stringify(afterRelease)}`);
      assert.equal(afterRelease.drawerResizingClass, false, `松开鼠标后右侧栏不得停留在 is-resizing 锁定态: ${JSON.stringify(afterRelease)}`);
      assert.notEqual(afterRelease.iframePointerEvents, "none", `松开鼠标后 HTML iframe 应恢复正常交互: ${JSON.stringify(afterRelease)}`);

      // Move mouse back right WITHOUT pressing button -> drawer width must stay completely stable (zero stuck drag!)
      await page.mouse.move(startX + 160, startY, { steps: 6 });
      await page.waitForTimeout(120);
      const widthAfterFreeMove = (await aiDrawer.boundingBox())!.width;
      assert.ok(
        Math.abs(widthAfterFreeMove - afterDropWidth) <= 2,
        `松手后自由移动鼠标不得继续拖动分割栏: afterDrop=${Math.round(afterDropWidth)}, afterFreeMove=${Math.round(widthAfterFreeMove)}`,
      );

      // Double-click splitter to reset width & close AI drawer cleanly
      await splitter.dblclick();
      await page.locator('[data-testid="topbar-ai-btn"]').first().click();
      notes.push("08.2b HTML iframe splitter drag release PASS");
    });

    // 08.2c Multi-file interactive HTML5 Canvas + ES Module + localStorage + fetch game runs live inside opaque-origin sandbox
    await t.test("08.2c Interactive multi-file HTML5 Canvas/ESM game renders live in sandboxed preview", async () => {
      await openFileViaQuickOpen(page, "docs/live-game/index.html", "index.html");
      const liveSurface = page.locator('[data-testid="visual-markup-surface"][data-vm-kind="html"]').first();
      await liveSurface.waitFor({ state: "visible", timeout: 12_000 });
      const liveIframe = liveSurface.locator('[data-testid="vm-html-iframe"][data-html-mode="live"]').first();
      await liveIframe.waitFor({ state: "visible", timeout: 12_000 });

      const sandboxAttr = (await liveIframe.getAttribute("sandbox")) ?? "";
      assert.ok(sandboxAttr.includes("allow-scripts"), `实时 HTML 预览必须开启 allow-scripts，实际 sandbox=${JSON.stringify(sandboxAttr)}`);
      assert.equal(sandboxAttr.includes("allow-same-origin"), false, `实时 HTML 预览严禁包含 allow-same-origin，实际 sandbox=${JSON.stringify(sandboxAttr)}`);

      const frame = page.frameLocator('[data-testid="vm-html-iframe"][data-html-mode="live"]').first();
      await frame.locator("#hud").waitFor({ state: "visible", timeout: 10_000 });
      await page.waitForFunction(() => {
        const iframe = (globalThis as Record<string, any>).document.querySelector('[data-testid="vm-html-iframe"][data-html-mode="live"]');
        return Boolean(iframe && iframe.getAttribute("src")?.includes("/api/mounts/workspace/preview/"));
      }, { timeout: 8_000 });

      // Wait for ES module + localStorage shim + fetch('./data.json') + Canvas draw to finish inside iframe
      await frame.locator("#hud", { hasText: "CANVAS_GAME_LIVE:999:LEVEL_OK" }).waitFor({ state: "visible", timeout: 10_000 });
      const renderedCanvas = await frame.locator("#stage").getAttribute("data-rendered");
      assert.equal(renderedCanvas, "1", "Canvas 2D 渲染脚本必须执行完成");
      const bgColor = await frame.locator("body").evaluate((el) => (globalThis as Record<string, any>).window.getComputedStyle(el).backgroundColor);
      assert.equal(bgColor, "rgb(16, 32, 48)", "相对路径 ./style.css 样式表必须加载生效");

      // Toggle down to strict static preview (sandbox=""), then toggle back to live
      const toggleBtn = liveSurface.locator('[data-testid="vm-html-scripts-toggle"]').first();
      await toggleBtn.click();
      const staticIframe = liveSurface.locator('[data-testid="vm-html-iframe"][data-html-mode="static"]').first();
      await staticIframe.waitFor({ state: "visible", timeout: 8_000 });
      assert.equal(await staticIframe.getAttribute("sandbox"), "", "切回静态预览后必须严格恢复 sandbox=\"\"");

      await toggleBtn.click();
      await liveSurface.locator('[data-testid="vm-html-iframe"][data-html-mode="live"]').first().waitFor({ state: "visible", timeout: 8_000 });
      await frame.locator("#hud", { hasText: "CANVAS_GAME_LIVE:999:LEVEL_OK" }).waitFor({ state: "visible", timeout: 10_000 });

      // Click "内置浏览器" to open the exact running HTML5 game inside Calcite's Built-in Browser tab
      await liveSurface.locator('[data-testid="vm-html-open-builtin-browser-btn"]').first().click();
      const builtinBrowserHost = page.locator('[data-testid="builtin-tab-browser"]').first();
      await builtinBrowserHost.waitFor({ state: "visible", timeout: 12_000 });
      const browserPreviewFrame = page.frameLocator('[data-testid="browser-dock-local-preview-iframe"]').first();
      await browserPreviewFrame.locator("#hud", { hasText: "CANVAS_GAME_LIVE:999:LEVEL_OK" }).waitFor({ state: "visible", timeout: 10_000 });
      notes.push("08.2c Multi-file interactive HTML5 Canvas/ESM live preview + Built-in Browser handoff PASS");
    });

    // 08.3 Settings Deep Sub-Panels (Models 3 subnavs + Rankings + AccountChannels + AddProviderModal + NetworkProxy 4 subnavs + Tools 3 subnavs + CliToolKits)
    await t.test("08.3 Settings deep sub-panels (Models/Rankings/Accounts, Network 4 tabs, Tools/CLI Kits)", async () => {
      await page.locator('[data-testid="left-rail-settings-btn"]').first().click();
      await page.locator('[data-testid="settings-tab-models"]').first().waitFor({ state: "visible", timeout: 10_000 });

      // Models: general-models -> ModelRankingsPanel; providers -> ProviderMenu + AccountChannelsSection + AddProviderModal; special-models
      await page.locator('[data-testid="settings-tab-models"]').first().click();
      await page.locator('[data-testid="settings-subnav-item-general-models"]').first().click();
      await page.locator('[data-testid="general-models-subtop"]').first().waitFor({ state: "visible", timeout: 8_000 });
      await page.locator('[data-testid="model-rankings-panel"]').first().waitFor({ state: "visible", timeout: 8_000 });

      await page.locator('[data-testid="settings-subnav-item-providers"]').first().click();
      await page.locator('[data-testid="provider-menu"]').first().waitFor({ state: "visible", timeout: 8_000 });
      await page.locator('[data-testid="account-channels-section"]').first().waitFor({ state: "visible", timeout: 8_000 });

      // Open AddProviderModal, search "deepseek", verify filtered rows, then Escape close
      await page.locator('[data-testid="open-add-provider-modal"]').first().click();
      const addProvModal = page.locator('[data-testid="add-provider-modal"]').first();
      await addProvModal.waitFor({ state: "visible", timeout: 8_000 });
      const provSearch = addProvModal.locator('[data-testid="add-provider-search"]').first();
      await provSearch.fill("deepseek");
      assert.ok((await addProvModal.locator('[data-testid="add-provider-row"]').count()) >= 1, "搜索 deepseek 应至少匹配 1 家厂商");
      await page.keyboard.press("Escape");
      await addProvModal.waitFor({ state: "hidden", timeout: 6_000 });

      await page.locator('[data-testid="settings-subnav-item-special-models"]').first().click();
      await page.waitForTimeout(250);

      // Network Proxy: all 4 subnav tabs (builtin / models / builtins / custom)
      await page.locator('[data-testid="settings-tab-network"]').first().click();
      const proxyPanel = page.locator('[data-testid="network-proxy-panel"]').first();
      await proxyPanel.waitFor({ state: "visible", timeout: 10_000 });
      for (const subId of ["builtin", "models", "builtins", "custom"] as const) {
        const subBtn = proxyPanel.locator(`[data-testid="settings-subnav-item-${subId}"]`).first();
        await subBtn.waitFor({ state: "visible", timeout: 6_000 });
        await subBtn.click();
        assert.equal(await subBtn.getAttribute("aria-selected"), "true", `网络代理子页 ${subId} 应处于选中态`);
      }

      // Tools & MCP: builtin / mcp / cli (CliToolKitsPane)
      await page.locator('[data-testid="settings-tab-tools"]').first().click();
      const toolsCenter = page.locator('[data-testid="tools-mcp-center"]').first();
      await toolsCenter.waitFor({ state: "visible", timeout: 10_000 });
      for (const subId of ["builtin", "mcp", "cli"] as const) {
        const subBtn = toolsCenter.locator(`[data-testid="settings-subnav-item-${subId}"]`).first();
        await subBtn.waitFor({ state: "visible", timeout: 6_000 });
        await subBtn.click();
        assert.equal(await subBtn.getAttribute("aria-selected"), "true", `工具中心子页 ${subId} 应处于选中态`);
      }
      await page.locator('[data-testid="cli-kits-list"]').first().waitFor({ state: "visible", timeout: 8_000 });
      notes.push("08.3 Settings deep sub-panels PASS");
    });

    // 08.4 AppSpecialistsHub + EnvironmentMonitorPanel (Desktop Control & Emergency Stop)
    await t.test("08.4 AppSpecialistsHub & Desktop EnvironmentMonitorPanel", async () => {
      const tabAddBtn = page.locator('[data-testid="wb-tab-add-btn"]').first();
      await tabAddBtn.click();
      await page.locator('[data-testid="wb-tab-add-app-specialists"]').first().click();
      await page.locator('[data-testid="app-specialists-hub"]').first().waitFor({ state: "visible", timeout: 10_000 });

      await tabAddBtn.click();
      await page.locator('[data-testid="wb-tab-add-desktop"]').first().click();
      const envPanel = page.locator('[data-testid="environment-monitor-panel"]').first();
      await envPanel.waitFor({ state: "visible", timeout: 10_000 });
      const refreshBtn = envPanel.locator('[data-testid="env-monitor-refresh-btn"]').first();
      if (await refreshBtn.isVisible().catch(() => false)) {
        await refreshBtn.click();
        await page.waitForTimeout(250);
      }
      const estopBtn = envPanel.locator('[data-testid="env-monitor-estop-btn"]').first();
      if (await estopBtn.isVisible().catch(() => false)) {
        await estopBtn.click();
        await page.waitForTimeout(300);
        // Reset emergency stop if toggle/reset button appears so state stays clean
        const resetBtn = envPanel.locator('[data-testid="env-monitor-estop-btn"], [data-testid="desktop-reset-stop-btn"]').first();
        if (await resetBtn.isVisible().catch(() => false)) {
          await resetBtn.click();
          await page.waitForTimeout(250);
        }
      }
      notes.push("08.4 AppSpecialists & Desktop Control PASS");
    });

    // 08.5 QuickStartGuide 3 tabs + GuideManualView search & Escape close
    await t.test("08.5 QuickStartGuide 3 tabs & GuideManualView search", async () => {
      await page.locator('[data-testid="topbar-guide-btn"]').first().click();
      const guide = page.locator('[data-testid="quick-start-guide"]').first();
      await guide.waitFor({ state: "visible", timeout: 8_000 });

      // Manual tab & search
      await guide.locator('[data-testid="guide-tab-manual"]').first().click();
      await guide.locator('[data-testid="guide-manual-panel"]').first().waitFor({ state: "visible", timeout: 8_000 });
      const searchInput = guide.locator('[data-testid="guide-manual-search"]').first();
      if (await searchInput.isVisible().catch(() => false)) {
        await searchInput.fill("画布");
        await page.waitForTimeout(200);
        await searchInput.fill("");
      }

      // Architecture tab
      await guide.locator('[data-testid="guide-tab-architecture"]').first().click();
      await guide.locator('[data-testid="guide-architecture-tree"]').first().waitFor({ state: "visible", timeout: 8_000 });

      // Shortcuts tab
      await guide.locator('[data-testid="guide-tab-shortcuts"]').first().click();
      await guide.locator('[data-testid="guide-shortcuts-panel"]').first().waitFor({ state: "visible", timeout: 8_000 });

      // Escape closes guide cleanly
      await page.keyboard.press("Escape");
      await guide.waitFor({ state: "hidden", timeout: 6_000 });
      notes.push("08.5 QuickStartGuide Manual PASS");
    });

    geometry = await auditViewportGeometry(
      page,
      [
        { width: 1440, height: 900, label: "desktop-1440" },
        { width: 1200, height: 800, label: "compact-1200" },
      ],
      { throwOnIssues: true },
    );
    await watchdog.assertClean({ label: "sweep-08-final" });
    passed = true;
  },
);
