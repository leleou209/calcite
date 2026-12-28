/**
 * Stage K0 · Journey 10 — Calcite Workbench Kernel v2, Unified Calcite App Center
 * (`/api/apps`, `/api/apps/trust`, `app-center-mcp-separation-notice`, `builtin-app-toggle-*`),
 * Strict App vs MCP Separation (`mcp-import-config-btn` -> `/api/mcp/import-config`),
 * Codex External-Agent Inspector, Reactive Editor Context & `< 1,100 KB` Entry Bundle Gate.
 */
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright-core";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { auditViewportGeometry, type GeometryAuditReport } from "../../harness/geometry-audit.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

async function captureK0Screenshot(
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

function buildIdeUrl(
  uiUrl: string,
  embedMode: "canvas" | "assistant" | "missions" | "full",
  graphId: string,
  daemonUrl: string,
  token: string,
): string {
  const url = new URL(uiUrl);
  url.searchParams.set("ideHost", "vscode");
  url.searchParams.set("embedMode", embedMode);
  url.searchParams.set("graphId", graphId);
  url.searchParams.set("daemonUrl", daemonUrl);
  url.searchParams.set("token", token);
  return url.toString();
}

test(
  "L3 journeys/j10: Stage K0 Calcite App Center, Strict App/MCP Separation, Codex Inspector & <1100KB Bundle Gate",
  { timeout: 150_000 },
  async (t) => {
    const indexHtmlPath = join(DEFAULT_UI_DIST_DIR, "index.html");
    assert.ok(existsSync(indexHtmlPath), `缺少已构建工作台产物：${indexHtmlPath}`);

    // ── Part 0: Verify Cold-Boot Entry JS Bundle STILL < 1,100 KB ──
    const indexHtml = readFileSync(indexHtmlPath, "utf8");
    const entryMatch = indexHtml.match(/<script[^>]+src="\/?(assets\/index-[^"]+\.js)"/i);
    assert.ok(entryMatch?.[1], `无法从 dist/index.html 解析入口 JS 文件名: ${indexHtml}`);
    const entryJsPath = join(DEFAULT_UI_DIST_DIR, entryMatch[1]);
    assert.ok(existsSync(entryJsPath), `入口 JS 文件不存在: ${entryJsPath}`);
    const entryJsBytes = statSync(entryJsPath).size;
    const entryJsKb = +(entryJsBytes / 1024).toFixed(1);
    assert.ok(
      entryJsBytes < 1_100 * 1024,
      `K0 门禁失败：入口 JS ${entryMatch[1]} 为 ${entryJsKb} KB (${entryJsBytes} bytes)，超过 1,100 KB 上限！`,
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
          traces = await browserHandle.saveTraceOnFailure("j10-k0-app-center-and-mcp");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "journeys/j10-stage1-ide-fusion-and-plugins",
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

    // Seed workspace graph + `.calcite/apps/demo-storyboard/calcite-app.json` + `.vscode/mcp.json`
    const seeded = await seedScriptOnlyGraph(daemon, {
      graphId: "tb-j10-k0-apps",
      name: "Stage K0 App Center Graph",
      scriptCommand: `node -e "console.log('k0-ok'); process.exit(0)"`,
      outputPath: "k0-out.md",
    });
    const customAppDir = join(daemon.workspaceDir, ".calcite", "apps", "demo-storyboard");
    mkdirSync(customAppDir, { recursive: true });
    writeFileSync(
      join(customAppDir, "calcite-app.json"),
      JSON.stringify(
        {
          id: "workspace:demo-storyboard",
          name: "Storyboard Composer",
          version: "2.0.0",
          apiVersion: "2",
          kind: "workspace",
          category: "editor",
          detachable: true,
          description: "Workspace-authored storyboard editor app (Calcite App Spec v2)",
          descriptionZh: "工作区自制分镜编辑器应用（Calcite App Spec v2）",
          permissions: ["ui:surface", "fs:read"],
          requiresMcp: ["calcite-docs-mcp"],
        },
        null,
        2,
      ),
      "utf8",
    );
    const vscodeDir = join(daemon.workspaceDir, ".vscode");
    mkdirSync(vscodeDir, { recursive: true });
    writeFileSync(
      join(vscodeDir, "mcp.json"),
      JSON.stringify(
        {
          servers: {
            "calcite-docs-mcp": {
              type: "stdio",
              command: "node",
              args: ["-e", "process.exit(0)"],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // Seed a real `builtin:agent-codex` node onto the graph so Inspector verifies Codex runtime config
    const loadedBefore = (await daemon.rpc<{
      graph?: { version?: number };
      topology?: { version?: number };
      version?: number;
    }>("graph.load", { graphId: seeded.graphId })) ?? {};
    const baseVersion =
      loadedBefore.topology?.version ?? loadedBefore.graph?.version ?? loadedBefore.version ?? seeded.version;
    const prefabsRes = await daemon.rpc<Array<{ id: string }>>("prefab.list", {}).catch(() => []);
    const hasCodexPrefab = Array.isArray(prefabsRes) && prefabsRes.some((p) => p.id === "builtin:agent-codex");
    const codexOp = hasCodexPrefab
      ? {
          op: "instantiate_prefab",
          prefabId: "builtin:agent-codex",
          uid: "n_codex_worker",
          overrides: { label: "Codex Worker" },
        }
      : {
          op: "add_custom_node",
          uid: "n_codex_worker",
          primitive: "worker",
          config: {
            label: "Codex Worker",
            externalAgent: {
              enabled: true,
              pluginId: "builtin:codex-agent",
              runtimeId: "codex",
              protocol: "codex-jsonl",
              command: "codex",
              sandboxMode: "workspace-write",
              timeoutMs: 300000,
            },
          },
        };
    await daemon.rpc("graph.apply", {
      graphId: seeded.graphId,
      baseVersion,
      idempotencyKey: `j10-add-codex-${Date.now()}`,
      commitMode: "snapshot",
      message: "Seed Codex worker node for Stage K0 verification",
      ops: [codexOp],
    });
    notes.push(`hasCodexPrefab=${hasCodexPrefab}`);

    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    await page.addInitScript(() => {
      const g = globalThis as Record<string, any>;
      g.__IDE_OUTBOX__ = [];
      g.acquireVsCodeApi = () => ({
        postMessage(msg: unknown) {
          g.__IDE_OUTBOX__.push(msg);
        },
      });
    });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    // ── Part A: Focused Canvas & Codex Inspector Verification (Zero Native Dropdowns, Dark Mode) ──
    const canvasEmbedUrl = buildIdeUrl(daemon.uiUrl, "canvas", seeded.graphId, daemon.baseUrl, daemon.token);
    await page.goto(canvasEmbedUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="ide-embed-canvas-root"]').first().waitFor({ state: "visible", timeout: 20_000 });
    await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 20_000 });
    await page.locator(".react-flow__node").first().waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    await page.evaluate(() => {
      const win = (globalThis as Record<string, any>).window;
      win.postMessage({ type: "calcite:host:theme_change", scheme: "dark" }, "*");
      win.postMessage({ type: "calcite:host:focus_node", nodeUid: "n_codex_worker" }, "*");
    });
    await page.locator('[data-testid="inspector-external-agent-card"]').first().waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await page.locator('[data-testid="inspector-external-agent-card"] select').count(),
      0,
      "Codex Inspector 不得存在原生下拉框",
    );
    await auditDarkModeZeroGlareWhite(page, "K0-CodexInspector-Dark");

    // ── Part B: Unified Calcite App Center (`GET /api/apps`, `POST /api/apps/trust`, Built-in Catalog, Dark Screenshot) ──
    await page.evaluate(() => (globalThis as Record<string, any>).document.fonts?.ready).catch(() => {});
    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    // Switch to Dark Mode via persisted appearance theme before opening App Center
    await page.evaluate(() => {
      const doc = (globalThis as Record<string, any>).document;
      doc.documentElement.dataset.colorScheme = "dark";
    });

    await page.locator('[data-testid="left-rail-settings-btn"]').first().click();
    const appsTab = page.locator('[data-testid="settings-tab-plugins"]').first();
    await appsTab.waitFor({ state: "visible", timeout: 10_000 });
    await watchdog.clickAndVerifyReaction(appsTab, {
      label: "j10-open-calcite-app-center",
      verify: async () =>
        page.locator('[data-testid="plugin-manager-panel"]').first().isVisible().catch(() => false),
    });

    // Strict separation check: separation notice present, ZERO MCP import button inside App Center
    await page.locator('[data-testid="app-center-mcp-separation-notice"]').first().waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await page.locator('[data-testid="plugin-import-vscode-mcp-btn"]').count(),
      0,
      "App Center 中不得再混入 MCP 导入按钮",
    );

    // Discovered apps: official Codex Agent + workspace Calcite App Spec v2 app with `requiresMcp`
    await page.locator('[data-testid="plugin-card-builtin:codex-agent"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="plugin-card-workspace:demo-storyboard"]').first().waitFor({ state: "visible", timeout: 10_000 });
    assert.ok(
      ((await page.locator('[data-testid="app-spec-badge-workspace:demo-storyboard"]').textContent()) ?? "").includes("Spec v2"),
      "自制应用必须标记 Spec v2",
    );
    assert.ok(
      ((await page.locator('[data-testid="app-requires-mcp-workspace:demo-storyboard"]').textContent()) ?? "").includes("calcite-docs-mcp"),
      "自制应用必须展示 requiresMcp 依赖徽章",
    );

    // Toggle trust via `POST /api/apps/trust`
    const trustBtn = page.locator('[data-testid="plugin-trust-toggle-builtin:codex-agent"]').first();
    const beforePressed = await trustBtn.getAttribute("aria-pressed");
    await watchdog.clickAndVerifyReaction(trustBtn, {
      label: "j10-toggle-codex-trust",
      verify: async () => (await trustBtn.getAttribute("aria-pressed")) !== beforePressed,
    });

    // Built-in detachable catalog verification: core badge + detachable toggle + filter pills
    await page.locator('[data-testid="builtin-app-core-badge-builtin:flow-canvas"]').first().waitFor({ state: "visible", timeout: 10_000 });
    const browserToggle = page.locator('[data-testid="builtin-app-toggle-builtin:browser"]').first();
    await browserToggle.waitFor({ state: "visible", timeout: 10_000 });
    const beforeBrowserChecked = await browserToggle.isChecked();
    await browserToggle.click();
    assert.notEqual(await browserToggle.isChecked(), beforeBrowserChecked, "内置应用开关必须即时响应");
    // Restore checked state & scroll back to top so screenshot shows tabs, MCP separation banner, Spec v2 apps, filter pills & built-in grid
    await browserToggle.click();
    await page.evaluate(() => {
      const doc = (globalThis as Record<string, any>).document;
      for (const el of doc.querySelectorAll("*")) {
        if (el && typeof el.scrollTop === "number" && el.scrollTop > 0) el.scrollTop = 0;
      }
      (globalThis as Record<string, any>).window.scrollTo?.(0, 0);
    });
    await page.locator('[data-testid="settings-tab-plugins"]').first().scrollIntoViewIfNeeded();

    await page.locator(".toast").waitFor({ state: "hidden", timeout: 4_000 }).catch(() => {});
    await page.mouse.move(16, 16);
    await page.waitForTimeout(180);
    await auditDarkModeZeroGlareWhite(page, "K0-AppCenter-Dark");
    await captureK0Screenshot(page, config.runOutputDir, "k0-app-center-dark.png");

    geometry = await auditViewportGeometry(
      page,
      [
        { width: 1440, height: 900, label: "desktop-1440-k0-app-center" },
        { width: 1200, height: 800, label: "laptop-1200-k0-app-center" },
      ],
      { throwOnIssues: true },
    );
    await page.setViewportSize({ width: 1440, height: 900 });

    // ── Part C: Jump from App Center Separation Banner -> Tools & MCP -> `POST /api/mcp/import-config` ──
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="app-center-open-mcp-btn"]').first(), {
      label: "j10-jump-to-tools-mcp",
      verify: async () =>
        page.locator('[data-testid="mcp-import-config-btn"]').first().isVisible().catch(() => false),
    });

    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="mcp-import-config-btn"]').first(), {
      label: "j10-import-mcp-config",
      verify: async () =>
        page.locator('[data-testid="mcp-import-config-result"]').first().isVisible().catch(() => false),
    });
    const importText = (await page.locator('[data-testid="mcp-import-config-result"]').first().textContent()) ?? "";
    assert.ok(importText.includes("1"), `导入工作区 MCP 配置应显示导入 1 个服务，实得: ${importText}`);
    await page.locator('[data-testid="mcp-card-calcite-docs-mcp"]').first().waitFor({ state: "visible", timeout: 10_000 });

    await auditViewportGeometry(
      page,
      [
        { width: 1440, height: 900, label: "desktop-1440-k0-tools-mcp" },
        { width: 1200, height: 800, label: "laptop-1200-k0-tools-mcp" },
      ],
      { throwOnIssues: true },
    );

    await watchdog.assertClean({ label: "j10-k0-final" });
    passed = true;
  },
);
