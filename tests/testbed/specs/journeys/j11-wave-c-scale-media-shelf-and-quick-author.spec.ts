/**
 * Wave C (Track 6) · L3 Journey j11:
 * Verifies:
 * 1. Entry JS bundle stays strictly < 1,100 KB and `RunMediaGalleryPane` + `QuickAuthorView` are separate lazy chunks;
 * 2. UX-3 Cross-Tab Subgraph Clipboard (`Ctrl+C` / `Ctrl+V` across graph tabs preserves remapped nodes & internal edges);
 * 3. UX-3 Semantic Canvas Filter Lens (dims non-matching nodes without mutating topology) + Dock Undo/Redo buttons;
 * 4. UX-5 Unified Run Media Gallery Shelf (filter chips, 2-item A/B Compare, 1-click Pin as Reference Node) in Dark Mode (glareWhite === 0);
 * 5. UX-5 Prefab Factory defaults to Guided Quick Author (`ws:*`/`user:*` scope toggle, zero native select controls) and toggles cleanly to Shape Studio;
 * 6. Blocking TB-05 viewport geometry audit at 1440x900 & 1200x800 + PageWatchdog 0 violations.
 */
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";
import type { Page } from "playwright-core";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { auditViewportGeometry, type GeometryAuditReport } from "../../harness/geometry-audit.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

const BRAIN_SCREENSHOT_DIR = process.env.CALCITE_BRAIN_SCREENSHOT_DIR?.trim() || "";

function crc32Bytes(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 4, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32Bytes(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crcBuf]);
}

function buildSolidGradientPng(width: number, height: number, rgbA: [number, number, number], rgbB: [number, number, number]): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    const ty = y / Math.max(1, height - 1);
    for (let x = 0; x < width; x++) {
      const tx = x / Math.max(1, width - 1);
      const mix = (tx * 0.65 + ty * 0.35);
      const px = rowOff + 1 + x * 3;
      raw[px] = Math.round(rgbA[0] * (1 - mix) + rgbB[0] * mix);
      raw[px + 1] = Math.round(rgbA[1] * (1 - mix) + rgbB[1] * mix);
      raw[px + 2] = Math.round(rgbA[2] * (1 - mix) + rgbB[2] * mix);
    }
  }
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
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

async function captureWaveCScreenshot(
  page: { screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown> },
  runOutputDir: string,
  filename: string,
): Promise<string> {
  const outPath = join(runOutputDir, filename);
  await page.screenshot({ path: outPath, fullPage: false });
  if (BRAIN_SCREENSHOT_DIR) {
    mkdirSync(BRAIN_SCREENSHOT_DIR, { recursive: true });
    copyFileSync(outPath, join(BRAIN_SCREENSHOT_DIR, filename));
  }
  return outPath;
}

function assertWaveCBundleAndLazyChunks(): { entryName: string; entryKb: number; mediaChunk: string; quickAuthorChunk: string } {
  const indexHtmlPath = join(DEFAULT_UI_DIST_DIR, "index.html");
  assert.ok(existsSync(indexHtmlPath), `缺少构建产物：${indexHtmlPath}`);
  const html = readFileSync(indexHtmlPath, "utf8");
  const match = html.match(/src="\/assets\/(index-[^"]+\.js)"/);
  assert.ok(match?.[1], "index.html 中未找到入口 index-*.js");
  const entryName = match[1];
  const assetsDir = join(DEFAULT_UI_DIST_DIR, "assets");
  const entryBytes = statSync(join(assetsDir, entryName)).size;
  const entryKb = Math.round((entryBytes / 1024) * 100) / 100;
  assert.ok(entryKb < 1100, `入口 JS ${entryName} (${entryKb} KB) 超出 1,100 KB 门禁`);

  const files = readdirSync(assetsDir);
  const mediaChunk = files.find((f) => /^RunMediaGalleryPane-.*\.js$/.test(f));
  const quickAuthorChunk = files.find((f) => /^QuickAuthorView-.*\.js$/.test(f));
  assert.ok(mediaChunk, "RunMediaGalleryPane 必须独立懒加载分块");
  assert.ok(quickAuthorChunk, "QuickAuthorView 必须独立懒加载分块");
  return { entryName, entryKb, mediaChunk, quickAuthorChunk };
}

async function runGraphAndWaitDone(
  daemon: Awaited<ReturnType<typeof startIsolatedDaemon>>,
  graphId: string,
  goal: string,
): Promise<string> {
  const started = await daemon.rpc<{ runId: string }>("run.start", { graphId, mode: "full", goal });
  assert.ok(started?.runId, `启动图 ${graphId} 运行失败`);
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const view = await daemon.rpc<{ status?: string; artifacts?: unknown[] }>("run.view", { runId: started.runId });
    if (view?.status === "completed") return started.runId;
    if (view?.status === "failed" || view?.status === "cancelled" || view?.status === "blocked") {
      throw new Error(`Seeded run ${started.runId} ended with status=${view.status}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for run ${started.runId}`);
}

test("L3 journeys/j11: Wave C Cross-Tab Clipboard, Filter Lens, Run Media Gallery Shelf & Prefab Quick Author", { timeout: 150_000 }, async (t) => {
  const bundle = assertWaveCBundleAndLazyChunks();

  const startedAtIso = new Date().toISOString();
  const config = loadTestbedConfig({ runId: undefined });
  const daemon = await startIsolatedDaemon({ uiDistDir: DEFAULT_UI_DIST_DIR });
  let browserHandle: Awaited<ReturnType<typeof launchTestbedBrowser>> | undefined;
  let watchdog: PageWatchdog | undefined;
  let geometry: GeometryAuditReport | undefined;
  let passed = false;
  const notes: string[] = [
    `entry=${bundle.entryName} (${bundle.entryKb} KB < 1100 KB)`,
    `lazy=${bundle.mediaChunk}, ${bundle.quickAuthorChunk}`,
  ];

  t.after(async () => {
    let traces: string[] = [];
    try {
      if (!passed && browserHandle) {
        traces = await browserHandle.saveTraceOnFailure("j11-wave-c");
      }
      if (watchdog) {
        writeReleaseGateSummary({
          runId: config.runId,
          runOutputDir: config.runOutputDir,
          suite: "journeys/j11-wave-c-scale-media-shelf-and-quick-author",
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

  // 1. Seed 2 deterministic graphs producing real PNG media artifacts for RunMediaGalleryPane
  const graphA = await seedScriptOnlyGraph(daemon, {
    graphId: "tb-j11-src",
    name: "Wave C Source Pipeline",
    outputPath: "media/scene-a.png",
    scriptCommand: `node -e "console.log('scene-a-ready'); process.exit(0)"`,
  });
  const graphC = await seedScriptOnlyGraph(daemon, {
    graphId: "tb-j11-media-b",
    name: "Wave C Media B",
    outputPath: "media/scene-b.png",
    scriptCommand: `node -e "console.log('scene-b-ready'); process.exit(0)"`,
  });
  // Blank target graph for cross-tab subgraph copy/paste
  await daemon.rpc("workspace.create_graph", {
    graphId: "tb-j11-dst",
    name: "Wave C Paste Target",
    description: "Empty target for cross-tab clipboard paste",
    template: "blank",
  });

  // Run both graphs via real Daemon RPC so real completed RunViews + artifact paths exist,
  // then write real binary PNG thumbnails to the artifact paths (served as image/png by Daemon mounts).
  const runA = await runGraphAndWaitDone(daemon, graphA.graphId, "Generate Scene A preview");
  const runB = await runGraphAndWaitDone(daemon, graphC.graphId, "Generate Scene B preview");
  mkdirSync(join(daemon.workspaceDir, "media"), { recursive: true });
  writeFileSync(join(daemon.workspaceDir, "media", "scene-a.png"), buildSolidGradientPng(240, 135, [20, 48, 86], [56, 189, 248]));
  writeFileSync(join(daemon.workspaceDir, "media", "scene-b.png"), buildSolidGradientPng(240, 135, [42, 26, 74], [245, 158, 11]));
  notes.push(`seeded runs=${runA}, ${runB}`);

  // Add an unwired bypassed agent node on graphA so Filter Lens tests agent + bypassed + unwired
  const loadedA = (await daemon.rpc<{ topology?: { version?: number }; version?: number }>("graph.load", {
    graphId: graphA.graphId,
  })) ?? {};
  const verA = loadedA.topology?.version ?? loadedA.version ?? graphA.version;
  await daemon.rpc("graph.apply", {
    graphId: graphA.graphId,
    baseVersion: verA,
    idempotencyKey: `j11-add-agent-${Date.now()}`,
    commitMode: "snapshot",
    message: "Add bypassed agent node for lens check",
    ops: [
      {
        op: "add_custom_node",
        uid: "n_bypassed_agent",
        primitive: "worker",
        config: { label: "Bypassed Story Agent", persona: "Draft copy" },
      },
      { op: "set_node_exec_mode", uid: "n_bypassed_agent", execMode: "bypass" },
    ],
  });

  // 2. Launch browser & open workbench
  browserHandle = await launchTestbedBrowser(config);
  const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
  watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

  await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
  await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
  await page.waitForLoadState("networkidle").catch(() => {});

  // Ensure graphA is open via Left Sidebar -> Workspace graph list
  const graphAItem = page.locator(`[data-testid="sidebar-graph-item-${graphA.graphId}"]`).first();
  if (!(await graphAItem.isVisible().catch(() => false))) {
    await page.locator('[data-testid="left-rail-workspace"]').first().click();
    await graphAItem.waitFor({ state: "visible", timeout: 10_000 });
  }
  await graphAItem.click();
  await page.locator('[data-testid="flow-node-n_script"]').first().waitFor({ state: "visible", timeout: 15_000 });

  // 3. UX-3 Cross-Tab Subgraph Copy (Ctrl+A -> Ctrl+C) -> Paste into blank graphB (Ctrl+V)
  const flowCanvas = page.locator('[data-testid="flow-canvas"]').first();
  const box = await flowCanvas.boundingBox();
  assert.ok(box, "无法获取 flow-canvas 边界");
  // Click clear right-hand canvas pane (never under the left sidebar)
  await page.mouse.click(box.x + box.width - 80, box.y + 80);
  await page.waitForTimeout(150);
  await page.keyboard.press("Control+a");
  await page.locator('[data-testid="multiselect-action-bar"]').first().waitFor({ state: "visible", timeout: 5_000 });
  await page.keyboard.press("Control+c");
  await page.waitForTimeout(150);

  const clipSummary = await page.evaluate(() => {
    const raw = (globalThis as Record<string, any>).localStorage.getItem("calcite.subgraphClipboard.v1");
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return { nodes: parsed.nodes?.length ?? 0, edges: parsed.internalEdges?.length ?? 0 };
  });
  assert.ok(clipSummary && clipSummary.nodes >= 4 && clipSummary.edges >= 2, `剪贴板应保存 >=4 节点和 >=2 内部连线，实得: ${JSON.stringify(clipSummary)}`);

  // Open blank target graphB tab and paste
  const graphBItem = page.locator('[data-testid="sidebar-graph-item-tb-j11-dst"]').first();
  if (!(await graphBItem.isVisible().catch(() => false))) {
    await page.locator('[data-testid="left-rail-workspace"]').first().click();
    await graphBItem.waitFor({ state: "visible", timeout: 10_000 });
  }
  await graphBItem.click();
  await page.locator('[data-testid="wb-tab-canvas:tb-j11-dst"]').first().waitFor({ state: "visible", timeout: 10_000 });
  // Wait until blank graphB actually loads (0 nodes on canvas) before pasting!
  await page.waitForFunction(
    () => (globalThis as Record<string, any>).document.querySelectorAll(".react-flow__node").length === 0,
    undefined,
    { timeout: 10_000 },
  );
  const dstBox = await flowCanvas.boundingBox();
  assert.ok(dstBox, "无法获取目标画布边界");
  await page.mouse.click(dstBox.x + dstBox.width - 80, dstBox.y + 80);
  await page.waitForTimeout(150);
  await page.keyboard.press("Control+v");
  await page.waitForFunction(
    () => (globalThis as Record<string, any>).document.querySelectorAll(".react-flow__node").length >= 4,
    undefined,
    { timeout: 10_000 },
  );

  const dstGraph = await daemon.rpc<{
    topology?: { nodes?: Record<string, unknown>; edges?: Record<string, unknown> };
    graph?: { nodes?: Record<string, unknown>; edges?: Record<string, unknown> };
    nodes?: Record<string, unknown>;
    edges?: Record<string, unknown>;
  }>(
    "graph.load",
    { graphId: "tb-j11-dst" },
  );
  const dstTopo = dstGraph?.topology ?? dstGraph?.graph ?? dstGraph;
  const dstNodeCount = Object.keys(dstTopo?.nodes ?? {}).length;
  const dstEdgeCount = Object.keys(dstTopo?.edges ?? {}).length;
  assert.ok(dstNodeCount >= 4 && dstEdgeCount >= 2, `跨页签粘贴应持久化 >=4 节点及 >=2 内部连线，实得 nodes=${dstNodeCount}, edges=${dstEdgeCount}`);
  notes.push(`cross-tab paste verified: nodes=${dstNodeCount}, edges=${dstEdgeCount}`);

  // 4. Return to graphA, switch to Dark Mode, verify UX-3 Filter Lens + Undo/Redo dock + UX-5 Run Media Gallery Shelf
  await page.locator(`[data-testid="wb-tab-canvas:${graphA.graphId}"]`).first().click();
  await page.locator('[data-testid="flow-node-n_bypassed_agent"]').first().waitFor({ state: "visible", timeout: 10_000 });

  // Switch theme to Dark Mode via real Ctrl+K command palette toggle_theme
  const boxForTheme = await flowCanvas.boundingBox();
  assert.ok(boxForTheme, "无法获取 flow-canvas 边界");
  await page.mouse.click(boxForTheme.x + boxForTheme.width - 80, boxForTheme.y + 80);
  await page.keyboard.press("Control+k");
  await page.locator('[data-testid="canvas-command-palette-input"]').first().fill("theme");
  await page.waitForTimeout(120);
  await watchdog.clickAndVerifyReaction(
    page.locator('[data-testid="cmd-palette-item-command"][data-command-id="toggle_theme"]').first(),
    {
      label: "j11-toggle-dark-mode",
      verify: async () =>
        (await page.evaluate(() => String((globalThis as Record<string, any>).document.documentElement.dataset.colorScheme ?? ""))) === "dark",
    },
  );
  await page.waitForTimeout(180);

  // Verify Undo/Redo dock buttons and open Semantic Filter Lens
  assert.equal(await page.locator('[data-testid="studio-undo-btn"]').first().isVisible(), true);
  assert.equal(await page.locator('[data-testid="studio-redo-btn"]').first().isVisible(), true);

  await watchdog.clickAndVerifyReaction(page.locator('[data-testid="studio-lens-toggle-btn"]').first(), {
    label: "j11-open-filter-lens-bar",
    verify: async () => page.locator('[data-testid="canvas-filter-lens-bar"]').first().isVisible().catch(() => false),
  });
  const countBeforeLens = await page.locator(".react-flow__node").count();
  await watchdog.clickAndVerifyReaction(page.locator('[data-testid="canvas-lens-chip-bypassed"]').first(), {
    label: "j11-select-bypassed-lens",
    verify: async () => (await page.locator(".react-flow__node.is-lens-dimmed").count()) >= 3,
  });
  assert.equal(await page.locator(".react-flow__node").count(), countBeforeLens, "语义滤镜不得增删拓扑节点");
  notes.push("filter lens dimming & dock undo/redo verified");

  // Open Resources -> Run Media Shelf tab, verify A/B Compare in Dark Mode & capture Screenshot #1
  const runMediaTabBtn = page.locator('[data-testid="resource-view-runs"]').first();
  if (!(await runMediaTabBtn.isVisible().catch(() => false))) {
    await page.locator('[data-testid="left-rail-resources"]').first().click();
    await runMediaTabBtn.waitFor({ state: "visible", timeout: 10_000 });
  }
  await watchdog.clickAndVerifyReaction(runMediaTabBtn, {
    label: "j11-open-run-media-shelf",
    timeoutMs: 12_000,
    verify: async () => page.locator('[data-testid="media-shelf-card-1"]').first().isVisible().catch(() => false),
  });

  await page.locator('[data-testid="media-shelf-compare-btn-0"]').first().click();
  await watchdog.clickAndVerifyReaction(page.locator('[data-testid="media-shelf-compare-btn-1"]').first(), {
    label: "j11-media-shelf-ab-compare",
    verify: async () => page.locator('[data-testid="media-shelf-ab-compare"]').first().isVisible().catch(() => false),
  });
  // Wait for real PNG thumbnails to finish decoding cleanly (naturalWidth > 0)
  await page.waitForFunction(
    () => {
      const imgs = Array.from((globalThis as Record<string, any>).document.querySelectorAll("img.wc-media-thumb"));
      return imgs.length >= 2 && imgs.every((img: any) => img.complete && img.naturalWidth > 0);
    },
    undefined,
    { timeout: 10_000 },
  );

  await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
  await page.mouse.move(16, 16);
  await page.waitForTimeout(180);
  await auditDarkModeZeroGlareWhite(page, "WaveC-FilterLens-MediaShelf-Dark");
  await captureWaveCScreenshot(page, config.runOutputDir, "wave-c-01-filter-lens-media-shelf-dark.png");

  // Click 1-click "Pin as Reference Node" -> verify a real node is added to canvas
  const nodesBeforePin = await page.locator(".react-flow__node").count();
  await page.locator('[data-testid="media-shelf-pin-btn-0"]').first().click();
  await page.waitForFunction(
    (prev: number) => (globalThis as Record<string, any>).document.querySelectorAll(".react-flow__node").length > prev,
    nodesBeforePin,
    { timeout: 10_000 },
  );
  notes.push("run media shelf A/B compare & 1-click Pin as Reference Node verified");

  // Collapse overlay Left Sidebar and fit view cleanly before canvas viewport geometry audit
  const collapseSidebarBtn = page.locator('[data-testid="left-sidebar-collapse-btn"]').first();
  if (await collapseSidebarBtn.isVisible().catch(() => false)) {
    await collapseSidebarBtn.click();
    await page.waitForTimeout(150);
  }
  const fitBtn = page.locator('button[aria-label="适配视图"], button[aria-label="Fit View"]').first();
  if (await fitBtn.isVisible().catch(() => false)) {
    await fitBtn.click();
    await page.waitForTimeout(320);
  }

  // Geometry audit on Canvas + Filter Lens + Undo/Redo dock at 1440x900 & 1200x800
  geometry = await auditViewportGeometry(
    page,
    [
      { width: 1440, height: 900, label: "desktop-1440-wave-c-canvas-shelf" },
      { width: 1200, height: 800, label: "laptop-1200-wave-c-canvas-shelf" },
    ],
    { throwOnIssues: true },
  );
  await page.setViewportSize({ width: 1440, height: 900 });

  // 5. UX-5 Prefab Factory defaults to Guided Quick Author & toggles cleanly to Shape Studio
  // Switch back to crisp Light theme via real Ctrl+K toggle_theme for Screenshot #2 contrast variety
  const boxForLight = await flowCanvas.boundingBox();
  if (boxForLight) {
    await page.mouse.click(boxForLight.x + boxForLight.width - 80, boxForLight.y + 80);
    await page.keyboard.press("Control+k");
    await page.locator('[data-testid="canvas-command-palette-input"]').first().fill("theme");
    await page.waitForTimeout(120);
    await watchdog.clickAndVerifyReaction(
      page.locator('[data-testid="cmd-palette-item-command"][data-command-id="toggle_theme"]').first(),
      {
        label: "j11-toggle-light-mode",
        verify: async () =>
          (await page.evaluate(() => String((globalThis as Record<string, any>).document.documentElement.dataset.colorScheme ?? ""))) === "light",
      },
    );
  }
  await page.waitForTimeout(150);

  const tabAddBtn = page.locator('[data-testid="wb-tab-add-btn"]').first();
  await watchdog.clickAndVerifyReaction(tabAddBtn, {
    label: "j11-open-tab-add-for-factory",
    verify: async () => page.locator('[data-testid="wb-tab-add-factory"]').first().isVisible().catch(() => false),
  });
  await watchdog.clickAndVerifyReaction(page.locator('[data-testid="wb-tab-add-factory"]').first(), {
    label: "j11-open-prefab-factory",
    timeoutMs: 12_000,
    verify: async () => page.locator('[data-testid="pf-quick-author-view"]').first().isVisible().catch(() => false),
  });

  // Verify default mode is Quick Author, zero native select controls, and ws:* -> user:* scope toggle works
  assert.equal(await page.locator('[data-testid="pf-mode-quick-btn"]').first().getAttribute("aria-selected"), "true");
  assert.equal(await page.locator('[data-testid="pf-quick-author-view"] select').count(), 0, "Quick Author 不得存在原生 select");

  await watchdog.clickAndVerifyReaction(page.locator('[data-testid="qa-scope-user"]').first(), {
    label: "j11-qa-switch-user-scope",
    verify: async () =>
      ((await page.locator('[data-testid="qa-prefab-id-preview"]').first().textContent()) ?? "").startsWith("user:"),
  });

  await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
  await page.mouse.move(16, 16);
  await page.waitForTimeout(180);
  await captureWaveCScreenshot(page, config.runOutputDir, "wave-c-02-quick-author-prefab.png");

  // Toggle cleanly into full Shape Studio
  await watchdog.clickAndVerifyReaction(page.locator('[data-testid="pf-mode-studio-btn"]').first(), {
    label: "j11-toggle-shape-studio",
    verify: async () => page.locator('[data-testid="pf-inspector"]').first().isVisible().catch(() => false),
  });
  notes.push("Prefab Factory Quick Author default + user:* scope + Shape Studio toggle verified");

  await auditViewportGeometry(
    page,
    [
      { width: 1440, height: 900, label: "desktop-1440-wave-c-factory" },
      { width: 1200, height: 800, label: "laptop-1200-wave-c-factory" },
    ],
    { throwOnIssues: true },
  );

  await watchdog.assertClean({ label: "j11-wave-c-final" });
  passed = true;
});
