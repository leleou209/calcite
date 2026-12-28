/**
 * Wave B · Journey 09 — UX-2（端到端 Time-Travel 回放联动 Canvas/Inspector/BottomConsole
 * + 一键从第 N 步复跑 + 可搜索/按状态筛选/2次运行一键对比的运行历史）
 * 与 UX-4（冷启动首屏入口 JS Bundle `< 1,100 KB` 门禁）端到端实机与视觉审计。
 */
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright-core";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { auditViewportGeometry, type GeometryAuditReport } from "../../harness/geometry-audit.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

interface RunViewLite {
  runId?: string;
  status?: string;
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

async function captureWaveBScreenshot(
  page: Page,
  runOutputDir: string,
  filename: string,
): Promise<string> {
  mkdirSync(runOutputDir, { recursive: true });
  const outPath = join(runOutputDir, filename);
  await page.screenshot({ path: outPath, fullPage: false });
  const brainDir = process.env.CALCITE_BRAIN_SCREENSHOT_DIR?.trim();
  if (brainDir) {
    mkdirSync(brainDir, { recursive: true });
    copyFileSync(outPath, join(brainDir, filename));
  }
  return outPath;
}

async function auditDarkModeZeroGlareWhite(page: Page, label: string): Promise<void> {
  const result = await page.evaluate(() => {
    const g = globalThis as Record<string, any>;
    const doc = g.document;
    const win = g.window;
    const scheme = String(doc.documentElement.dataset.colorScheme ?? "");
    const offenders: Array<{ tag: string; testId: string | null; bg: string; w: number; h: number }> = [];
    const nodes = doc.querySelectorAll("div, section, aside, header, main, nav, button, input, textarea, [role='dialog']");
    for (const el of nodes) {
      const style = win.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") < 0.1) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 48 || rect.height < 24) continue;
      if (rect.bottom < 0 || rect.right < 0 || rect.top > win.innerHeight || rect.left > win.innerWidth) continue;
      const m = style.backgroundColor.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!m) continue;
      const r = Number(m[1]);
      const gr = Number(m[2]);
      const b = Number(m[3]);
      const a = m[4] !== undefined ? Number(m[4]) : 1;
      if (a >= 0.85 && r >= 242 && gr >= 242 && b >= 242) {
        offenders.push({
          tag: el.tagName.toLowerCase(),
          testId: el.getAttribute("data-testid"),
          bg: style.backgroundColor,
          w: Math.round(rect.width),
          h: Math.round(rect.height),
        });
      }
    }
    return { scheme, offenders };
  });

  assert.equal(result.scheme, "dark", `[${label}] html[data-color-scheme] 必须为 dark`);
  assert.equal(
    result.offenders.length,
    0,
    `[${label}] 暗色模式存在 glareWhite 刺眼白底元素: ${JSON.stringify(result.offenders.slice(0, 5))}`,
  );
}

test(
  "L3 journeys/j09: Wave B UX-4 Cold-Boot Bundle Gate (<1100KB) & UX-2 Time-Travel Sync + Searchable/Comparable Run History",
  { timeout: 150_000 },
  async (t) => {
    const indexHtmlPath = join(DEFAULT_UI_DIST_DIR, "index.html");
    assert.ok(existsSync(indexHtmlPath), `缺少已构建工作台产物：${indexHtmlPath}`);

    // ── Part 0 (UX-4): Verify Cold-Boot Entry JS Bundle < 1,100 KB ──
    const indexHtml = readFileSync(indexHtmlPath, "utf8");
    const entryMatch = indexHtml.match(/<script[^>]+src="\/?(assets\/index-[^"]+\.js)"/i);
    assert.ok(entryMatch?.[1], `无法从 dist/index.html 解析入口 JS 文件名: ${indexHtml}`);
    const entryJsPath = join(DEFAULT_UI_DIST_DIR, entryMatch[1]);
    assert.ok(existsSync(entryJsPath), `入口 JS 文件不存在: ${entryJsPath}`);
    const entryJsBytes = statSync(entryJsPath).size;
    const entryJsKb = +(entryJsBytes / 1024).toFixed(1);
    assert.ok(
      entryJsBytes < 1_100 * 1024,
      `UX-4 门禁失败：入口 JS ${entryMatch[1]} 为 ${entryJsKb} KB (${entryJsBytes} bytes)，超过 1,100 KB 上限！`,
    );

    const startedAtIso = new Date().toISOString();
    const config = loadTestbedConfig({ runId: undefined });
    const daemon = await startIsolatedDaemon({ uiDistDir: DEFAULT_UI_DIST_DIR });
    let browserHandle: Awaited<ReturnType<typeof launchTestbedBrowser>> | undefined;
    let watchdog: PageWatchdog | undefined;
    let geometry: GeometryAuditReport | undefined;
    let passed = false;
    const notes: string[] = [`entryJs=${entryMatch[1]} (${entryJsKb} KB)`];

    t.after(async () => {
      let traces: string[] = [];
      try {
        if (!passed && browserHandle) {
          traces = await browserHandle.saveTraceOnFailure("j09-wave-b-timetravel-bundle");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "journeys/j09-wave-b-timetravel-livepeek-and-bundle",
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

    // ── Seed Deterministic Pure-Script Graph + 2 Runs (1 succeeded, 1 failed) ──
    const seeded = await seedScriptOnlyGraph(daemon, {
      graphId: "tb-j09-wave-b",
      name: "Wave B TimeTravel Pipeline",
      scriptCommand: `node -e "console.log('wave-b-alpha-output'); process.exit(0)"`,
      outputPath: "wave-b-alpha.md",
    });

    const goalAlpha = "ALPHA-SEARCH-TARGET";
    const started1 = await daemon.rpc<{ runId: string }>("run.start", {
      graphId: seeded.graphId,
      branchId: "main",
      target: { mode: "full" },
      goal: { text: goalAlpha, source: "user_supplied" },
      budget: { maxUsd: 1 },
    });
    assert.ok(started1?.runId, "R1 run.start 应返回有效 runId");
    const run1Id = started1.runId;
    const view1 = await waitForRunCompletion(daemon, run1Id, 30_000);
    assert.ok(
      SUCCESS_STATUSES.has(String(view1.status ?? "").toLowerCase()),
      `R1 应成功完成，实际=${JSON.stringify(view1)}`,
    );

    // Execute a second succeeded run so timeline scrubber has fresh events on active run & Run History has 2 comparable runs
    const goalBeta = "BETA-COMPARE-RUN";
    const started2 = await daemon.rpc<{ runId: string }>("run.start", {
      graphId: seeded.graphId,
      branchId: "main",
      target: { mode: "full" },
      goal: { text: goalBeta, source: "user_supplied" },
      budget: { maxUsd: 1 },
    });
    assert.ok(started2?.runId, "R2 run.start 应返回有效 runId");
    const run2Id = started2.runId;
    const view2 = await waitForRunCompletion(daemon, run2Id, 30_000);
    assert.ok(
      SUCCESS_STATUSES.has(String(view2.status ?? "").toLowerCase()),
      `R2 应成功完成，实际=${JSON.stringify(view2)}`,
    );
    notes.push(`run1=${run1Id}`, `run2=${run2Id}`);

    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 20_000 });
    await page.locator(".react-flow__node").first().waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    // ── Part A (UX-2): End-to-End Time-Travel Sync (Canvas + Inspector + BottomConsole + Replay Button) ──
    const scrubber = page.locator('[data-testid="timeline-scrubber"]').first();
    await scrubber.waitFor({ state: "visible", timeout: 15_000 });

    // Step backward twice into historical replay mode
    const stepBackBtn = page.locator('[data-testid="scrubber-step-back"]').first();
    await watchdog.clickAndVerifyReaction(stepBackBtn, {
      label: "j09-scrubber-step-back-1",
      verify: async () =>
        page.locator('[data-testid="scrubber-replay-from-step-btn"]').first().isVisible().catch(() => false),
    });
    await stepBackBtn.click();
    await page.waitForTimeout(220);

    // Verify Replay-From-Step button is visible in TimelineScrubber
    await page.locator('[data-testid="scrubber-replay-from-step-btn"]').first().waitFor({ state: "visible", timeout: 5_000 });

    // Open BottomConsole and verify synchronized Time-Travel banner in Step Outputs
    const dockToggle = page.locator('[data-testid="bottom-dock-toggle-btn"]').first();
    await watchdog.clickAndVerifyReaction(dockToggle, {
      label: "j09-open-bottom-console-timetravel",
      verify: async () =>
        page.locator('[data-testid="console-timetravel-banner"]').first().isVisible().catch(() => false),
    });

    // Double-click a node on canvas to open Inspector and verify synchronized `.timetravel-banner`
    const firstNode = page.locator(".react-flow__node").first();
    await firstNode.dblclick();
    await page.locator('[data-testid="inspector-panel"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="inspector-timetravel-banner"]').first().waitFor({ state: "visible", timeout: 10_000 });

    // Also switch Inspector to slots tab via banner CTA and confirm `.timetravel-banner` inside NodeRunResultSection
    const viewSlotsBtn = page.locator('[data-testid="inspector-timetravel-view-slots-btn"]').first();
    if (await viewSlotsBtn.isVisible().catch(() => false)) {
      await viewSlotsBtn.click();
      await page.waitForTimeout(180);
    }
    const bannerCount = await page.locator('[data-testid="inspector-panel"] .timetravel-banner').count();
    assert.ok(bannerCount >= 1, "Inspector 内必须渲染 .timetravel-banner 时间旅行横幅");

    // Blocking geometry audit at 1440x900 with Time-Travel Scrubber + Inspector + BottomConsole all open
    await page.mouse.move(16, 16);
    await page.waitForTimeout(150);
    await captureWaveBScreenshot(page, config.runOutputDir, "wave-b-01-timetravel-inspector.png");

    geometry = await auditViewportGeometry(
      page,
      [{ width: 1440, height: 900, label: "desktop-1440-timetravel" }],
      { throwOnIssues: true },
    );

    // Close Inspector and verify 1200x800 laptop viewport with Scrubber + BottomConsole Time-Travel active
    await page.locator('[data-testid="inspector-close-btn"]').first().click();
    await page.waitForTimeout(180);
    await page.mouse.move(16, 16);
    await auditViewportGeometry(
      page,
      [{ width: 1200, height: 800, label: "laptop-1200-timetravel" }],
      { throwOnIssues: true },
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(150);

    // Return to Live via Console Time-Travel button and verify banners disappear cleanly
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="console-timetravel-live-btn"]').first(), {
      label: "j09-exit-timetravel-to-live",
      verify: async () =>
        !(await page.locator('[data-testid="console-timetravel-banner"]').first().isVisible().catch(() => false)),
    });

    // ── Part B (UX-2): Dark Mode + Searchable & 2-Click Comparable Run History ──
    const canvasBox = await page.locator('[data-testid="flow-canvas"]').first().boundingBox();
    assert.ok(canvasBox, "无法获取 flow-canvas 边界");
    await page.mouse.click(canvasBox.x + 24, canvasBox.y + 24);
    await page.keyboard.press("Control+k");
    await page.locator('[data-testid="canvas-command-palette-input"]').first().fill("theme");
    await page.waitForTimeout(120);
    await watchdog.clickAndVerifyReaction(
      page.locator('[data-testid="cmd-palette-item-command"][data-command-id="toggle_theme"]').first(),
      {
        label: "j09-toggle-dark-mode",
        verify: async () =>
          (await page.evaluate(() => String((globalThis as Record<string, any>).document.documentElement.dataset.colorScheme ?? ""))) === "dark",
      },
    );

    // Open History tab in BottomConsole
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="console-tab-history"]').first(), {
      label: "j09-open-history-tab",
      verify: async () =>
        page.locator('[data-testid="history-search-input"]').first().isVisible().catch(() => false),
    });

    // Verify both runs are visible initially
    await page.locator(`tr[data-run-id="${run1Id}"]`).first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator(`tr[data-run-id="${run2Id}"]`).first().waitFor({ state: "visible", timeout: 10_000 });

    // Keyword search narrows strictly to ALPHA run
    const searchInput = page.locator('[data-testid="history-search-input"]').first();
    await searchInput.fill("ALPHA-SEARCH");
    await page.waitForTimeout(150);
    assert.equal(await page.locator(`tr[data-run-id="${run1Id}"]`).count(), 1, "搜索 ALPHA-SEARCH 后应显示 R1");
    assert.equal(await page.locator(`tr[data-run-id="${run2Id}"]`).count(), 0, "搜索 ALPHA-SEARCH 后应隐藏 R2");

    // Clear search restores both runs
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="history-search-clear-btn"]').first(), {
      label: "j09-clear-history-search",
      verify: async () => (await page.locator(`tr[data-run-id="${run2Id}"]`).count()) === 1,
    });

    // Status filter chips: succeeded shows both, failed shows empty state with reset CTA
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="history-status-failed"]').first(), {
      label: "j09-filter-status-failed",
      verify: async () =>
        page.locator('[data-testid="history-reset-filters-btn"]').first().isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="history-status-succeeded"]').first(), {
      label: "j09-filter-status-succeeded",
      verify: async () => (await page.locator(`tr[data-run-id="${run1Id}"]`).count()) === 1,
    });

    // Check both runs for comparison & audit Dark Mode zero glareWhite + capture Screenshot #2
    await page.locator(`[data-testid="history-compare-check-${run1Id}"]`).first().check();
    await page.locator(`[data-testid="history-compare-check-${run2Id}"]`).first().check();
    // Ensure scroll container sits at top and transient theme toast has faded so every filter & row is clearly visible
    await page.evaluate(() => {
      const g = globalThis as Record<string, any>;
      const body = g.document.querySelector(".console-body");
      if (body) body.scrollTop = 0;
    });
    await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
    await page.waitForTimeout(150);
    await page.mouse.move(16, 16);
    await auditDarkModeZeroGlareWhite(page, "WaveB-RunHistory-Dark");
    await captureWaveBScreenshot(page, config.runOutputDir, "wave-b-02-run-history-search-dark.png");

    // Blocking geometry audit in Dark Mode at 1440x900 & 1200x800
    await auditViewportGeometry(
      page,
      [
        { width: 1440, height: 900, label: "desktop-1440-history-dark" },
        { width: 1200, height: 800, label: "laptop-1200-history-dark" },
      ],
      { throwOnIssues: true },
    );
    await page.setViewportSize({ width: 1440, height: 900 });

    // Click "Compare Selected (2/2)" and verify immediate jump into diff tab with side-by-side summary rendered!
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="history-compare-selected-btn"]').first(), {
      label: "j09-compare-two-selected-runs",
      timeoutMs: 12_000,
      verify: async () =>
        page.locator('[data-testid="run-compare-summary"]').first().isVisible().catch(() => false),
    });

    await watchdog.assertClean({ label: "j09-wave-b-final" });
    passed = true;
  },
);
