/**
 * Phase 2 · Journey 07 — Workbench UX V2 端到端链路与视觉门禁（3 核心 DeepSeek 场景 + 几何 + 暗色零刺眼白底审计）。
 *
 * 验证链路（真实隔离 Daemon + 真实 Chromium/Edge + 强阻断几何审计）：
 * 1. Blank 画布空态场景启动器（`empty-canvas-launcher`）：断言 3 张 DeepSeek 场景卡可见，采集截图 #1；
 * 2. S1 LangGraph 纯图 ReAct 回环：一键插入 → 断言 4+ 节点 & 状态黑板 `messages (append_by_id)` 抽屉可管理并新增自定义槽 →
 *    真实点击回环边（`return` edge）弹出 `edge-inspector-panel` → 修改 `maxIterations=12` 并保存（`commitMode: "draft"`）→
 *    F5 刷新后核验持久化，采集截图 #2；
 * 3. S2 文案 + 生图 → 自动视频流水线：切换 Dark 主题（零 `glareWhite` 刺眼白底审计）→ 一键插入场景 →
 *    打开生图节点属性栏验证 `inspector-upstream-binding-bar` 一键插入上游变量引用 + 检查 `canvas-run-readiness-pill` 弹窗，采集截图 #3；
 * 4. S3 监督扩散 · 自动负载均衡编队：一键插入场景 → 验证 `canvas-diffusion-hud`（指挥官数 / Worktree 副本池）→
 *    点击「作战室」打开 `MissionRoomPage` 验证 `mission-preset-supervised_diffusion` 编队预设与 `mission-prefab-tag-picker`，采集截图 #4；
 * 5. 在 1440×900 与 1200×800 下执行 `auditViewportGeometry(..., { throwOnIssues: true })` 与 `watchdog.assertClean()`。
 */
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright-core";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { auditViewportGeometry, type GeometryAuditReport } from "../../harness/geometry-audit.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

interface GraphLoadEdgeLite {
  id: string;
  kind?: string;
  returnPolicy?: { maxIterations?: number; resetMode?: string };
}

interface GraphLoadShape {
  edges?: Record<string, GraphLoadEdgeLite>;
  blackboard?: Record<string, { key: string; reducer?: string }>;
  topology?: {
    edges?: Record<string, GraphLoadEdgeLite>;
    blackboard?: Record<string, { key: string; reducer?: string }>;
  };
  graph?: {
    edges?: Record<string, GraphLoadEdgeLite>;
    blackboard?: Record<string, { key: string; reducer?: string }>;
  };
}

function extractEdges(loaded: GraphLoadShape | null | undefined): Record<string, GraphLoadEdgeLite> {
  return loaded?.topology?.edges ?? loaded?.graph?.edges ?? loaded?.edges ?? {};
}

function extractBlackboard(loaded: GraphLoadShape | null | undefined): Record<string, { key: string; reducer?: string }> {
  return loaded?.topology?.blackboard ?? loaded?.graph?.blackboard ?? loaded?.blackboard ?? {};
}

async function captureUxScreenshot(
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

async function clickReactFlowEdgeById(page: Page, edgeId: string): Promise<void> {
  const pt = await page.evaluate((targetId: string) => {
    const g = globalThis as Record<string, any>;
    const doc = g.document;
    const win = g.window;
    const edgeGroup =
      doc.querySelector(`.react-flow__edge[data-id="${targetId}"]`) ??
      doc.querySelector(`[data-testid="rf__edge-${targetId}"]`);
    if (!edgeGroup) return null;
    const path =
      edgeGroup.querySelector("path.react-flow__edge-interaction") ??
      edgeGroup.querySelector("path.react-flow__edge-path") ??
      edgeGroup.querySelector("path");
    if (!path || typeof path.getTotalLength !== "function") return null;
    const len = path.getTotalLength();
    if (!Number.isFinite(len) || len <= 0) return null;
    const ctm = path.getScreenCTM?.();
    const toScreen = (t: number) => {
      const localPt = path.getPointAtLength(len * t);
      if (!ctm) {
        const r = path.getBoundingClientRect();
        return { x: r.left + r.width * t, y: r.top + r.height * 0.5 };
      }
      return {
        x: localPt.x * ctm.a + localPt.y * ctm.c + ctm.e,
        y: localPt.x * ctm.b + localPt.y * ctm.d + ctm.f,
      };
    };
    const samples = [0.5, 0.45, 0.55, 0.35, 0.65, 0.25, 0.75, 0.2, 0.8, 0.15, 0.85];
    for (const t of samples) {
      const candidate = toScreen(t);
      if (candidate.x <= 4 || candidate.y <= 4 || candidate.x >= win.innerWidth - 4 || candidate.y >= win.innerHeight - 4) continue;
      const topEl = doc.elementFromPoint(candidate.x, candidate.y);
      const hitEdge = topEl?.closest?.(".react-flow__edge");
      if (hitEdge && hitEdge.getAttribute("data-id") === targetId) {
        return candidate;
      }
    }
    return toScreen(0.5);
  }, edgeId);

  assert.ok(pt && Number.isFinite(pt.x) && Number.isFinite(pt.y), `无法定位连线 ${edgeId} 的可点击屏幕坐标`);
  await page.mouse.click(pt.x, pt.y);
}

async function auditDarkModeZeroGlareWhite(page: Page, label: string): Promise<void> {
  const result = await page.evaluate(() => {
    const g = globalThis as Record<string, any>;
    const doc = g.document;
    const win = g.window;
    const scheme = String(doc.documentElement.dataset.colorScheme ?? "");
    const offenders: Array<{ tag: string; testId: string | null; cls: string; bg: string; w: number; h: number }> = [];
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
          cls: String(el.className ?? "").slice(0, 60),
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
  "L3 journeys/j07: UX V2 scenario launcher, LangGraph edge+blackboard, media dark mode & supervised diffusion HUD",
  { timeout: 150_000 },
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
          traces = await browserHandle.saveTraceOnFailure("j07-ux-v2-scenarios");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "journeys/j07-ux-scenarios-and-visual-audit",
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

    // Seed S1 blank graph first so it is guaranteed active on initial boot
    await daemon.rpc("workspace.create_graph", {
      graphId: "tb-ux2-s1",
      name: "S1 LangGraph ReAct Agent",
      template: "blank",
    });

    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    // ── Step 1: Empty Canvas Scenario Launcher (1440x900 Screenshot #1) ──
    const launcher = page.locator('[data-testid="empty-canvas-launcher"]').first();
    await launcher.waitFor({ state: "visible", timeout: 15_000 });
    for (const id of [
      "langgraph_react_agent",
      "copy_image_to_video",
      "supervised_diffusion_swarm",
    ]) {
      await page.locator(`[data-testid="empty-launcher-scenario-${id}"]`).first().waitFor({
        state: "visible",
        timeout: 8_000,
      });
    }
    await page.waitForTimeout(220);
    await captureUxScreenshot(page, config.runOutputDir, "ux-v2-01-empty-launcher.png");
    notes.push("Step 1 verified empty-canvas-launcher with 3 DeepSeek scenario cards");

    // ── Step 2: S1 LangGraph ReAct Loop + Blackboard Schema + Edge Inspector (Screenshot #2) ──
    await watchdog.clickAndVerifyReaction(
      page.locator('[data-testid="empty-launcher-scenario-langgraph_react_agent"]').first(),
      {
        label: "j07-insert-langgraph-react",
        timeoutMs: 12_000,
        verify: async () => (await page.locator(".react-flow__node").count()) >= 4,
      },
    );
    await page.waitForTimeout(300);

    // Open Blackboard Schema Drawer & assert messages slot + add custom slot
    const bbBtn = page.locator('[data-testid="studio-blackboard-btn"]').first();
    await bbBtn.waitFor({ state: "visible", timeout: 6_000 });
    await watchdog.clickAndVerifyReaction(bbBtn, {
      label: "j07-open-blackboard-drawer",
      verify: async () => page.locator('[data-testid="blackboard-schema-drawer"]').first().isVisible().catch(() => false),
    });
    await page.locator('[data-testid="bb-slot-item-messages"]').first().waitFor({ state: "visible", timeout: 6_000 });

    await page.locator('[data-testid="bb-slot-key-input"]').first().fill("tool_trace");
    await page.locator('[data-testid="bb-slot-title-input"]').first().fill("Tool Execution Trace");
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="bb-slot-submit-btn"]').first(), {
      label: "j07-add-custom-blackboard-slot",
      timeoutMs: 8_000,
      verify: async () => page.locator('[data-testid="bb-slot-item-tool_trace"]').first().isVisible().catch(() => false),
    });

    // Close blackboard drawer briefly so full canvas edges are unobstructed before clicking the return loop edge
    await page.locator('[data-testid="blackboard-drawer-close-btn"]').first().click();
    await page.locator('[data-testid="blackboard-schema-drawer"]').first().waitFor({ state: "hidden", timeout: 4_000 });

    // Click the return loop edge to open EdgeInspectorView
    const s1Loaded = await daemon.rpc<GraphLoadShape>("graph.load", { graphId: "tb-ux2-s1" });
    const s1Edges = extractEdges(s1Loaded);
    const returnEdge = Object.values(s1Edges).find((e) => e.kind === "return");
    assert.ok(returnEdge?.id, `LangGraph 场景应包含 return 回环边 (actual keys=${Object.keys(s1Edges).join(",")})`);

    // Fit view so all edges are clearly centered before clicking edge
    const fitBtn = page.locator('[data-testid="studio-fit-btn"], .react-flow__controls-fitview').first();
    if (await fitBtn.isVisible().catch(() => false)) {
      await fitBtn.click().catch(() => {});
      await page.waitForTimeout(260);
    }

    await clickReactFlowEdgeById(page, returnEdge.id);
    const edgeInsp = page.locator('[data-testid="edge-inspector-panel"]').first();
    await edgeInsp.waitFor({ state: "visible", timeout: 8_000 });
    await page.locator('[data-testid="edge-inspector-return-policy"]').first().waitFor({ state: "visible", timeout: 5_000 });

    const maxIterInput = page.locator('[data-testid="edge-inspector-max-iterations"]').first();
    await maxIterInput.fill("12");
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="edge-inspector-save-btn"]').first(), {
      label: "j07-save-return-edge-policy",
      timeoutMs: 8_000,
      verify: async () => {
        const reloaded = await daemon.rpc<GraphLoadShape>("graph.load", { graphId: "tb-ux2-s1" });
        const ed = extractEdges(reloaded)[returnEdge.id];
        return ed?.returnPolicy?.maxIterations === 12;
      },
    });
    // Re-open blackboard drawer alongside edge inspector for combined Screenshot #2
    await watchdog.clickAndVerifyReaction(bbBtn, {
      label: "j07-reopen-blackboard-for-shot",
      verify: async () => page.locator('[data-testid="blackboard-schema-drawer"]').first().isVisible().catch(() => false),
    });
    await page.waitForTimeout(200);
    await captureUxScreenshot(page, config.runOutputDir, "ux-v2-02-langgraph-edge-blackboard.png");

    // Close drawers & verify F5 persistence on S1
    await page.locator('[data-testid="blackboard-drawer-close-btn"]').first().click().catch(() => {});
    await page.locator('[data-testid="inspector-close-btn"]').first().click().catch(() => {});
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 20_000 });
    await page.locator(".react-flow__node").first().waitFor({ state: "visible", timeout: 15_000 });
    const afterReload = await daemon.rpc<GraphLoadShape>("graph.load", { graphId: "tb-ux2-s1" });
    const persistedEdge = extractEdges(afterReload)[returnEdge.id];
    const persistedBb = extractBlackboard(afterReload);
    assert.equal(persistedEdge?.returnPolicy?.maxIterations, 12, "F5 刷新后 returnPolicy.maxIterations=12 应持久化");
    assert.ok(persistedBb.tool_trace, "F5 刷新后自定义状态槽 tool_trace 应持久化");
    notes.push("Step 2 verified S1 LangGraph + Blackboard + EdgeInspector + F5 reload persistence");

    // ── Step 3: S2 Copywriting + Image -> Video in Dark Mode (glareWhite === 0, Screenshot #3) ──
    // Toggle Dark mode via Ctrl+K command palette ("toggle_theme") or Settings
    const canvasBox = await page.locator('[data-testid="flow-canvas"]').first().boundingBox();
    assert.ok(canvasBox, "无法获取 flow-canvas 边界");
    await page.mouse.click(canvasBox.x + 28, canvasBox.y + 28);
    await page.keyboard.press("Control+k");
    await page.locator('[data-testid="canvas-command-palette"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.locator('[data-testid="canvas-command-palette-input"]').first().fill("theme");
    await page.waitForTimeout(150);
    const themeCmd = page.locator('[data-testid="cmd-palette-item-command"][data-command-id="toggle_theme"]').first();
    await themeCmd.waitFor({ state: "visible", timeout: 5_000 });
    await watchdog.clickAndVerifyReaction(themeCmd, {
      label: "j07-toggle-dark-theme-palette",
      verify: async () =>
        (await page.evaluate(() => String((globalThis as Record<string, any>).document.documentElement.dataset.colorScheme ?? ""))) === "dark",
    });

    // Seed S2 & S3 blank graphs and refresh so they appear in "+" menu
    await daemon.rpc("workspace.create_graph", {
      graphId: "tb-ux2-s2",
      name: "S2 Copy + Image to Video",
      template: "blank",
    });
    await daemon.rpc("workspace.create_graph", {
      graphId: "tb-ux2-s3",
      name: "S3 Supervised Diffusion Squad",
      template: "blank",
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    // Open blank graph tb-ux2-s2 via "+" menu
    const tabAddBtn = page.locator('[data-testid="wb-tab-add-btn"]').first();
    await watchdog.clickAndVerifyReaction(tabAddBtn, {
      label: "j07-open-add-menu-s2",
      verify: async () => page.getByRole("menuitem", { name: "S2 Copy + Image to Video" }).first().isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.getByRole("menuitem", { name: "S2 Copy + Image to Video" }).first(), {
      label: "j07-open-graph-s2",
      timeoutMs: 10_000,
      verify: async () => page.locator('[data-testid="empty-launcher-scenario-copy_image_to_video"]').first().isVisible().catch(() => false),
    });

    // Insert Copy -> Image -> Video scenario
    await watchdog.clickAndVerifyReaction(
      page.locator('[data-testid="empty-launcher-scenario-copy_image_to_video"]').first(),
      {
        label: "j07-insert-copy-image-video",
        timeoutMs: 12_000,
        verify: async () => (await page.locator(".react-flow__node").count()) >= 4,
      },
    );
    await page.waitForTimeout(260);

    // Open Inspector on Image node to verify UpstreamBindingBar + check RunReadinessPill
    const imageNode = page.locator('[data-testid="flow-node-n_mv_image"]').first();
    await imageNode.waitFor({ state: "visible", timeout: 10_000 });
    await imageNode.dblclick();
    await page.locator('[data-testid="inspector-panel"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await page.waitForTimeout(260);
    const bindingBar = page.locator('[data-testid="inspector-upstream-binding-bar"]').first();
    await bindingBar.waitFor({ state: "visible", timeout: 6_000 });
    const firstChip = bindingBar.locator('[data-testid^="upstream-chip-"]').first();
    await firstChip.waitFor({ state: "visible", timeout: 5_000 });
    await firstChip.click();

    // Check RunReadinessPill
    const readinessPill = page.locator('[data-testid="canvas-run-readiness-pill"]').first();
    await readinessPill.waitFor({ state: "visible", timeout: 6_000 });
    await watchdog.clickAndVerifyReaction(readinessPill, {
      label: "j07-open-readiness-popover",
      verify: async () => page.locator('[data-testid="canvas-run-readiness-popover"]').first().isVisible().catch(() => false),
    });
    await page.waitForTimeout(200);
    await auditDarkModeZeroGlareWhite(page, "S2-copy-image-video-dark");
    await captureUxScreenshot(page, config.runOutputDir, "ux-v2-03-media-pipeline-dark.png");
    await page.keyboard.press("Escape");
    await page.locator('[data-testid="inspector-close-btn"]').first().click().catch(() => {});
    notes.push("Step 3 verified S2 Copy->Image->Video + UpstreamBindingBar + RunReadinessPill + Dark mode zero glareWhite");

    // ── Step 4: S3 Supervised Diffusion HUD & Mission Room (Screenshot #4) ──
    await watchdog.clickAndVerifyReaction(tabAddBtn, {
      label: "j07-open-add-menu-s3",
      verify: async () => page.getByRole("menuitem", { name: "S3 Supervised Diffusion Squad" }).first().isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.getByRole("menuitem", { name: "S3 Supervised Diffusion Squad" }).first(), {
      label: "j07-open-graph-s3",
      timeoutMs: 10_000,
      verify: async () => page.locator('[data-testid="empty-launcher-scenario-supervised_diffusion_swarm"]').first().isVisible().catch(() => false),
    });

    await watchdog.clickAndVerifyReaction(
      page.locator('[data-testid="empty-launcher-scenario-supervised_diffusion_swarm"]').first(),
      {
        label: "j07-insert-supervised-diffusion",
        timeoutMs: 12_000,
        verify: async () => page.locator('[data-testid="canvas-diffusion-hud"]').first().isVisible().catch(() => false),
      },
    );
    await page.locator('[data-testid="diffusion-hud-load"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.locator('[data-testid="diffusion-hud-worktrees"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await page.mouse.move(16, 16);
    await page.waitForTimeout(120);

    // Blocking geometry audit on canvas WITH Diffusion HUD + Readiness Pill at 1440x900 and 1200x800
    geometry = await auditViewportGeometry(
      page,
      [
        { width: 1440, height: 900, label: "desktop-1440" },
        { width: 1200, height: 800, label: "laptop-1200" },
      ],
      { throwOnIssues: true },
    );
    for (const r of geometry.results) {
      notes.push(`TB-05 ${r.viewport}: buttons=${r.buttonsChecked}, portals=${r.portalsChecked}, issues=${r.issues.length}`);
    }

    // Return to 1440x900 and jump from Diffusion HUD directly into Mission Room
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(180);
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="diffusion-hud-missions-btn"]').first(), {
      label: "j07-open-mission-room-from-hud",
      timeoutMs: 10_000,
      verify: async () => page.locator('[data-testid="mission-room-page"]').first().isVisible().catch(() => false),
    });

    // Click Supervised Diffusion Auto-Balance preset, expand Advanced Authorization & verify PrefabTagPicker
    await watchdog.clickAndVerifyReaction(
      page.locator('[data-testid="mission-preset-supervised_diffusion"]').first(),
      {
        label: "j07-select-supervised-diffusion-preset",
        verify: async () => page.locator('[data-testid="mission-formation-hint"]').first().isVisible().catch(() => false),
      },
    );
    await watchdog.clickAndVerifyReaction(
      page.locator('[data-testid="mission-launcher-advanced"] > summary').first(),
      {
        label: "j07-expand-mission-advanced-auth",
        verify: async () => page.locator('[data-testid="mission-prefab-tag-picker"]').first().isVisible().catch(() => false),
      },
    );
    const chipBtn = page.locator('[data-testid="mission-prefab-chip-builtin:media-video-compose"]').first();
    await watchdog.clickAndVerifyReaction(chipBtn, {
      label: "j07-toggle-prefab-tag-chip",
      verify: async () => (await chipBtn.getAttribute("aria-pressed")) === "true",
    });
    await page.waitForTimeout(200);
    await auditDarkModeZeroGlareWhite(page, "S3-mission-room-dark");
    await captureUxScreenshot(page, config.runOutputDir, "ux-v2-04-diffusion-mission-room.png");
    notes.push("Step 4 verified S3 DiffusionStatusHud + MissionRoom supervised_diffusion preset + PrefabTagPicker");

    await watchdog.assertClean({ label: "j07-ux-v2-final" });
    passed = true;
  },
);
