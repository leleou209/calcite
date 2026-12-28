/**
 * Wave A · Journey 08 — UX-1（15秒快速配置 DeepSeek + 媒体/FFmpeg/local_tts 就绪检查）
 * 与 AI-2 前端（AI 提案按项勾选级联依赖 + 应用前内联模型/提示词/预算微调）端到端实机与视觉审计。
 */
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright-core";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { auditViewportGeometry, type GeometryAuditReport } from "../../harness/geometry-audit.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

interface LoadedNodeLite {
  uid: string;
  overrides?: {
    model?: string;
    persona?: string;
    budget?: { maxUsd?: number };
  };
}

interface LoadedGraphLite {
  nodes?: Record<string, LoadedNodeLite>;
  edges?: Record<string, { id: string; from: string; to: string }>;
  topology?: {
    nodes?: Record<string, LoadedNodeLite>;
    edges?: Record<string, { id: string; from: string; to: string }>;
  };
  graph?: {
    nodes?: Record<string, LoadedNodeLite>;
    edges?: Record<string, { id: string; from: string; to: string }>;
  };
}

function extractNodes(loaded: LoadedGraphLite | null | undefined): Record<string, LoadedNodeLite> {
  return loaded?.topology?.nodes ?? loaded?.graph?.nodes ?? loaded?.nodes ?? {};
}

function extractEdges(loaded: LoadedGraphLite | null | undefined): Record<string, { id: string; from: string; to: string }> {
  return loaded?.topology?.edges ?? loaded?.graph?.edges ?? loaded?.edges ?? {};
}

async function captureWaveAScreenshot(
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
  "L3 journeys/j08: Wave A UX-1 Quick Connect Drawer (Light/Dark + Geometry) & AI-2 Selective-Op Proposal Co-Editing",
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
          traces = await browserHandle.saveTraceOnFailure("j08-wave-a-onboarding-coedit");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "journeys/j08-wave-a-onboarding-and-coedit",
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

    const graphId = "tb-wave-a-ux1";
    await daemon.rpc("workspace.create_graph", {
      graphId,
      name: "Wave A Quick Connect & Co-Edit",
      template: "blank",
    });

    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    // ── Part A: UX-1 Quick Connect Setup Drawer (Light + Dark + Geometry Audit) ──
    const emptyQcBtn = page.locator('[data-testid="empty-launcher-quick-connect-btn"]').first();
    await emptyQcBtn.waitFor({ state: "visible", timeout: 15_000 });
    await watchdog.clickAndVerifyReaction(emptyQcBtn, {
      label: "j08-open-quick-connect-from-empty",
      verify: async () => page.locator('[data-testid="quick-connect-drawer"]').first().isVisible().catch(() => false),
    });

    for (const tid of [
      "quick-connect-mode-deepseek",
      "quick-connect-mode-siliconflow",
      "quick-connect-mode-ollama-local",
      "quick-connect-media-image",
      "quick-connect-media-video",
      "quick-connect-media-tts",
    ]) {
      await page.locator(`[data-testid="${tid}"]`).first().waitFor({ state: "visible", timeout: 5_000 });
    }

    // Empty submit shows inline validation alert cleanly
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="quick-connect-submit-btn"]').first(), {
      label: "j08-qc-empty-key-validation",
      verify: async () => page.locator('[data-testid="quick-connect-result-banner"][role="alert"]').first().isVisible().catch(() => false),
    });

    // Toggle quick image provider form
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="quick-connect-toggle-image-form-btn"]').first(), {
      label: "j08-qc-toggle-image-form",
      verify: async () => page.locator('[data-testid="quick-connect-image-form"]').first().isVisible().catch(() => false),
    });

    // Blocking geometry audit on open QuickConnect drawer at 1440x900 & 1200x800
    geometry = await auditViewportGeometry(
      page,
      [
        { width: 1440, height: 900, label: "desktop-1440-qc" },
        { width: 1200, height: 800, label: "laptop-1200-qc" },
      ],
      { throwOnIssues: true, allowOpenOverlayOcclusion: true },
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(150);

    // Launch LangGraph ReAct scenario directly from QuickConnect Drawer
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="quick-connect-launch-langgraph_react_agent"]').first(), {
      label: "j08-qc-launch-langgraph",
      timeoutMs: 12_000,
      verify: async () => (await page.locator(".react-flow__node").count()) >= 4,
    });

    // Switch to Dark Mode via Ctrl+K and reopen Quick Connect via RunReadinessPill
    const canvasBox = await page.locator('[data-testid="flow-canvas"]').first().boundingBox();
    assert.ok(canvasBox, "无法获取 flow-canvas 边界");
    await page.mouse.click(canvasBox.x + 24, canvasBox.y + 24);
    await page.keyboard.press("Control+k");
    await page.locator('[data-testid="canvas-command-palette-input"]').first().fill("theme");
    await page.waitForTimeout(120);
    await watchdog.clickAndVerifyReaction(
      page.locator('[data-testid="cmd-palette-item-command"][data-command-id="toggle_theme"]').first(),
      {
        label: "j08-toggle-dark-mode",
        verify: async () =>
          (await page.evaluate(() => String((globalThis as Record<string, any>).document.documentElement.dataset.colorScheme ?? ""))) === "dark",
      },
    );

    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="canvas-run-readiness-pill"]').first(), {
      label: "j08-open-readiness-pill",
      verify: async () => page.locator('[data-testid="readiness-quick-connect-btn"]').first().isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="readiness-quick-connect-btn"]').first(), {
      label: "j08-open-qc-from-readiness-dark",
      verify: async () => page.locator('[data-testid="quick-connect-drawer"]').first().isVisible().catch(() => false),
    });
    await page.waitForTimeout(200);
    await auditDarkModeZeroGlareWhite(page, "WaveA-QuickConnect-Dark");
    await captureWaveAScreenshot(page, config.runOutputDir, "wave-a-01-quick-connect-dark.png");
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="quick-connect-close-btn"]').first(), {
      label: "j08-close-quick-connect",
      verify: async () => !(await page.locator('[data-testid="quick-connect-drawer"]').first().isVisible().catch(() => false)),
    });
    // Strict blocking geometry audit with drawer closed at 1440x900 & 1200x800
    await page.mouse.move(16, 16);
    await auditViewportGeometry(
      page,
      [
        { width: 1440, height: 900, label: "desktop-1440-canvas" },
        { width: 1200, height: 800, label: "laptop-1200-canvas" },
      ],
      { throwOnIssues: true },
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(150);
    notes.push("Part A verified UX-1 QuickConnectSetupDrawer (Light/Dark, glareWhite=0, geometry audit, readiness entry)");

    // ── Part B: AI-2 Frontend Selective-Op Proposal Co-Editing ──
    const thread = await daemon.rpc<{ threadId: string }>("assistant.create_thread", {
      graphId,
      title: "Wave A Selective Proposal Co-Edit",
    });
    assert.ok(thread?.threadId, "assistant.create_thread 应返回有效 threadId");
    const msgFile = join(
      daemon.workspaceDir,
      ".calcite",
      "graphs",
      graphId,
      "assistant",
      "threads",
      thread.threadId,
      "messages.jsonl",
    );
    const now = Date.now();
    const seededProposal = {
      id: "prop-wave-a-coedit",
      summary: "追加润色文案节点与可选终审节点，并接入当前 LangGraph 产物输出。",
      ops: [
        {
          op: "instantiate_prefab",
          uid: "n_wave_a_polish",
          prefabId: "builtin:agent",
          overrides: {
            label: "润色文案专员",
            model: "deepseek-v4-pro",
            persona: "将最终结果提炼为清晰的中文执行摘要。",
          },
        },
        {
          op: "instantiate_prefab",
          uid: "n_wave_a_optional_qa",
          prefabId: "builtin:inspector",
          overrides: {
            label: "可选合规复核",
            model: "deepseek-v4-pro",
          },
        },
        {
          op: "add_edge",
          edge: {
            id: "e_wave_a_1",
            from: "n_lg_brain",
            to: "n_wave_a_polish",
            kind: "optional",
            enabled: true,
          },
        },
        {
          op: "add_edge",
          edge: {
            id: "e_wave_a_2",
            from: "n_wave_a_polish",
            to: "n_wave_a_optional_qa",
            kind: "required",
            enabled: true,
          },
        },
      ],
      diagnostics: [],
    };
    const lines = [
      JSON.stringify({
        id: "msg-user-1",
        role: "user",
        content: "帮我补一个润色专员和可选合规复核节点。",
        createdAt: now - 2000,
      }),
      JSON.stringify({
        id: "msg-asst-1",
        role: "assistant",
        content: "已为你生成 4 项增量变更提案，可在应用前按需取消不需要的步骤或微调节点模型与预算。",
        createdAt: now - 1000,
        proposal: seededProposal,
      }),
    ];
    appendFileSync(msgFile, `${lines.join("\n")}\n`, "utf8");

    // Open AI Assistant drawer -> verify selective proposal card loads
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="topbar-ai-btn"]').first(), {
      label: "j08-open-assistant-drawer",
      timeoutMs: 10_000,
      verify: async () => page.locator('[data-testid="assistant-proposal-card"]').first().isVisible().catch(() => false),
    });

    const opsSummary = page.locator('[data-testid="proposal-ops-details"] > summary').first();
    await watchdog.clickAndVerifyReaction(opsSummary, {
      label: "j08-expand-proposal-ops",
      verify: async () => page.locator('[data-testid="proposal-op-checkbox-1"]').first().isVisible().catch(() => false),
    });

    // Uncheck optional QA node (op 1) -> dependency cascade dims & unchecks edge (op 3)
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="proposal-op-checkbox-1"]').first(), {
      label: "j08-uncheck-optional-qa-op",
      verify: async () => page.locator('[data-testid="proposal-op-dep-badge-3"]').first().isVisible().catch(() => false),
    });
    const applyBtn = page.locator('[data-testid="assistant-apply-btn"]').first();
    assert.match(await applyBtn.innerText(), /2\/4/, "取消勾选依赖节点后，应用按钮应显示 2/4 项");

    // Open inline quick-edit on op 0 -> switch model to deepseek-flash + set budget 0.6
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="proposal-op-edit-btn-0"]').first(), {
      label: "j08-open-inline-param-edit",
      verify: async () => page.locator('[data-testid="proposal-op-edit-panel-0"]').first().isVisible().catch(() => false),
    });
    await page.locator('[data-testid="proposal-op-model-chip-0-deepseek-flash"]').first().click();
    await page.locator('[data-testid="proposal-op-budget-input-0"]').first().fill("0.6");
    await page.waitForTimeout(180);
    await auditDarkModeZeroGlareWhite(page, "WaveA-SelectiveProposal-Dark");
    await captureWaveAScreenshot(page, config.runOutputDir, "wave-a-02-selective-proposal.png");

    // Apply selected 2/4 ops and verify exact graph state in Daemon
    await watchdog.clickAndVerifyReaction(applyBtn, {
      label: "j08-apply-selective-proposal",
      timeoutMs: 10_000,
      verify: async () => {
        const loaded = await daemon.rpc<LoadedGraphLite>("graph.load", { graphId });
        const nodes = extractNodes(loaded);
        return Boolean(nodes.n_wave_a_polish);
      },
    });

    const finalLoaded = await daemon.rpc<LoadedGraphLite>("graph.load", { graphId });
    const finalNodes = extractNodes(finalLoaded);
    const finalEdges = extractEdges(finalLoaded);
    assert.ok(finalNodes.n_wave_a_polish, "勾选的 n_wave_a_polish 应已落盘");
    assert.equal(finalNodes.n_wave_a_polish?.overrides?.model, "deepseek-flash", "内联覆盖的模型 deepseek-flash 应生效");
    assert.equal(finalNodes.n_wave_a_polish?.overrides?.budget?.maxUsd, 0.6, "内联覆盖的预算 0.6 应生效");
    assert.equal(finalNodes.n_wave_a_optional_qa, undefined, "取消勾选的 n_wave_a_optional_qa 不得写入图");
    assert.ok(Object.values(finalEdges).some((e) => e.to === "n_wave_a_polish"), "保留的边应已写入图");
    assert.equal(
      Object.values(finalEdges).some((e) => e.to === "n_wave_a_optional_qa"),
      false,
      "级联取消的边不得写入图",
    );
    notes.push("Part B verified AI-2 selective-op checkboxes, dependency cascade, inline model/budget override & exact graph.apply");

    await watchdog.assertClean({ label: "j08-wave-a-final" });
    passed = true;
  },
);
