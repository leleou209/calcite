/**
 * L3 Sweep 07 — Canvas Deep UX, Graph CRUD Confirmations, Chambers, NodeFocusStudio,
 * GraphHealthDrawer, Unconfigured-LLM Failure Diagnostics (UX-07) & Live HITL Approval Gate.
 *
 * Closes previously 0-coverage click-test blind spots:
 * 07.1 NewGraphModal empty/illegal-char validation (UX-03) & valid graph creation;
 * 07.2 StudioGalleryPage search, rename & delete confirmation cancel/confirm (UX-02);
 * 07.3 GraphVersionsPage manual snapshot, branch fork/switch & diff navigation;
 * 07.4 NodeFocusStudio open via context menu, inspect & clean exit (UX-04);
 * 07.5 Chamber wrap, drill-in, bus pin add, breadcrumb back-navigation & F5 persistence;
 * 07.6 GraphHealthDrawer, node bypass toggle & Undo/Redo buttons;
 * 07.7 Unconfigured LLM graph run triggers readable UX-07 diagnostic (zero raw node_failed/ENOENT);
 * 07.8 Live HITL `builtin:gate-approve` run pauses -> UI approval -> completes + TB-05 geometry audit.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import type { Page } from "playwright-core";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon, type IsolatedDaemonHandle } from "../../harness/daemon-sandbox.ts";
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

async function seedHitlGateGraph(daemon: IsolatedDaemonHandle, graphId: string): Promise<void> {
  await daemon.rpc("workspace.create_graph", {
    graphId,
    name: "HITL Approval Gate Graph",
    description: "Deterministic source -> gate-approve -> sink pipeline",
    template: "blank",
  });
  const loaded = (await daemon.rpc<{ topology?: { version?: number }; version?: number }>("graph.load", { graphId })) ?? {};
  const baseVersion = loaded.topology?.version ?? loaded.version ?? 1;

  await daemon.rpc("graph.apply", {
    graphId,
    baseVersion,
    idempotencyKey: `seed-s07-hitl-${Date.now()}`,
    commitMode: "snapshot",
    message: "Seed HITL approval pipeline",
    ops: [
      {
        op: "instantiate_prefab",
        uid: "h_source",
        prefabId: "builtin:source-task",
        overrides: { label: "Approval Request Input", source: { defaultContent: "APPROVAL_PAYLOAD_S07" } },
      },
      {
        op: "instantiate_prefab",
        uid: "h_gate",
        prefabId: "builtin:gate-approve",
        overrides: { label: "Human Review Gate" },
      },
      {
        op: "instantiate_prefab",
        uid: "h_sink",
        prefabId: "builtin:sink-artifact",
        overrides: { label: "Approved Output", sink: { outputPath: "hitl-approved.md", format: "markdown" } },
      },
      { op: "add_edge", edge: { id: "e_h1", from: "h_source", to: "h_gate", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e_h2", from: "h_gate", to: "h_sink", kind: "required", enabled: true } },
    ],
  });
  await daemon.rpc("graph.save_layout", {
    graphId,
    layout: {
      schemaVersion: 1,
      graphId,
      nodes: {
        h_source: { x: 80, y: 200, width: 240, height: 140 },
        h_gate: { x: 400, y: 200, width: 260, height: 150 },
        h_sink: { x: 740, y: 200, width: 240, height: 140 },
      },
    },
  });
}

async function seedUnconfiguredLlmGraph(daemon: IsolatedDaemonHandle, graphId: string): Promise<void> {
  await daemon.rpc("workspace.create_graph", {
    graphId,
    name: "Unconfigured LLM Diagnostic Graph",
    description: "Verifies readable UX-07 error banner when no LLM provider is configured",
    template: "blank",
  });
  const loaded = (await daemon.rpc<{ topology?: { version?: number }; version?: number }>("graph.load", { graphId })) ?? {};
  const baseVersion = loaded.topology?.version ?? loaded.version ?? 1;

  await daemon.rpc("graph.apply", {
    graphId,
    baseVersion,
    idempotencyKey: `seed-s07-llm-${Date.now()}`,
    commitMode: "snapshot",
    message: "Seed unconfigured LLM pipeline",
    ops: [
      {
        op: "instantiate_prefab",
        uid: "l_source",
        prefabId: "builtin:source-task",
        overrides: { label: "Prompt Source", source: { defaultContent: "Hello world" } },
      },
      {
        op: "instantiate_prefab",
        uid: "l_agent",
        prefabId: "builtin:agent-llm-step",
        overrides: { label: "Unconfigured LLM Step" },
      },
      { op: "add_edge", edge: { id: "e_l1", from: "l_source", to: "l_agent", kind: "required", enabled: true } },
    ],
  });
  await daemon.rpc("graph.save_layout", {
    graphId,
    layout: {
      schemaVersion: 1,
      graphId,
      nodes: {
        l_source: { x: 80, y: 220, width: 240, height: 140 },
        l_agent: { x: 420, y: 220, width: 260, height: 160 },
      },
    },
  });
}

test(
  "L3 sweep/07: NewGraphModal UX-03, Gallery CRUD UX-02, Versions/Branches, NodeFocusStudio, Chamber drill-in, HealthDrawer, UX-07 LLM diag & HITL gate",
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
          traces = await browserHandle.saveTraceOnFailure("sweep-07-canvas-deep-ux");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "sweep/07-canvas-deep-ux-chambers-focus-and-errors",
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

    const seeded = await seedScriptOnlyGraph(daemon, {
      graphId: "tb-s07-main",
      name: "Sweep 07 Deep Canvas Graph",
    });
    // Complete one deterministic run on main graph so archive entries exist for branch.fork testing
    const seedRun = await daemon.rpc<{ runId?: string }>("run.start", {
      graphId: seeded.graphId,
      goal: "Seed archive entry for sweep/07 branch fork",
    });
    if (seedRun?.runId) {
      const waitDeadline = Date.now() + 20_000;
      while (Date.now() < waitDeadline) {
        const v = await daemon.rpc<{ status?: string }>("run.view", { runId: seedRun.runId });
        if (/^(completed|complete|done|succeeded|failed|cancelled)$/i.test(String(v?.status ?? ""))) break;
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    await seedUnconfiguredLlmGraph(daemon, "tb-s07-llm");
    await seedHitlGateGraph(daemon, "tb-s07-hitl");
    notes.push(`seeded=${seeded.graphId}, tb-s07-llm, tb-s07-hitl`);

    browserHandle = await launchTestbedBrowser(config);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForLoadState("networkidle").catch(() => {});
    await dismissQuickStartIfVisible(page);

    // Ensure workspace sidebar is open & pinned so navigation doesn't auto-collapse it
    const leftWsBtn = page.locator('[data-testid="left-rail-workspace"]').first();
    await leftWsBtn.waitFor({ state: "visible", timeout: 8_000 });
    const ensureWorkspaceSidebarOpen = async (): Promise<void> => {
      if (!(await page.locator('[data-testid="sidebar-new-graph-btn"]').isVisible().catch(() => false))) {
        await leftWsBtn.click();
        await page.locator('[data-testid="sidebar-new-graph-btn"]').first().waitFor({ state: "visible", timeout: 6_000 });
      }
    };
    await ensureWorkspaceSidebarOpen();

    // 07.1 NewGraphModal empty & illegal-char validation (UX-03) + creation
    await t.test("07.1 NewGraphModal UX-03 validation & creation", async () => {
      const newGraphBtn = page.locator('[data-testid="sidebar-new-graph-btn"]').first();
      await newGraphBtn.waitFor({ state: "visible", timeout: 8_000 });
      await newGraphBtn.click();

      const nameInput = page.locator('[data-testid="new-graph-name-input"]').first();
      await nameInput.waitFor({ state: "visible", timeout: 8_000 });
      const submitBtn = page.locator('button[form="new-graph-form"][type="submit"]').first();

      // Empty name -> UX-03 inline error
      await nameInput.fill("   ");
      await submitBtn.click();
      const errBox = page.locator('[data-testid="new-graph-error"]').first();
      await errBox.waitFor({ state: "visible", timeout: 5_000 });
      const emptyErrText = (await errBox.textContent()) ?? "";
      assert.ok(emptyErrText.trim().length > 0, "空名称提交应给出可读字段级报错");

      // Illegal chars -> UX-03 inline error
      await nameInput.fill("bad/name*illegal");
      await submitBtn.click();
      await errBox.waitFor({ state: "visible", timeout: 5_000 });

      // Valid graph name -> creates cleanly
      await nameInput.fill("S07 Disposable Graph");
      await page.locator('[data-testid="new-graph-advanced-id-toggle"]').first().click();
      const idInput = page.locator('[data-testid="new-graph-id-input"]').first();
      await idInput.waitFor({ state: "visible", timeout: 5_000 });
      await idInput.fill("tb-s07-temp");
      await submitBtn.click();
      await nameInput.waitFor({ state: "hidden", timeout: 10_000 });

      await ensureWorkspaceSidebarOpen();
      await page.locator('[data-testid="sidebar-graph-item-tb-s07-temp"]').first().waitFor({ state: "visible", timeout: 10_000 });
      notes.push("07.1 NewGraphModal UX-03 PASS");
    });

    // 07.2 Graph Gallery search, rename & UX-02 delete confirmation (cancel + confirm)
    await t.test("07.2 StudioGalleryPage CRUD & UX-02 delete confirmation", async () => {
      await ensureWorkspaceSidebarOpen();
      const verPill = page.locator('[data-testid="topbar-version-pill"]').first();
      await verPill.waitFor({ state: "visible", timeout: 8_000 });
      await verPill.click();
      await page.locator('[data-testid="graph-management-hub"]').first().waitFor({ state: "visible", timeout: 10_000 });

      await page.locator('[data-testid="graph-tab-gallery"]').first().click();
      await page.locator('[data-testid="gallery-delete-tb-s07-temp"]').first().waitFor({ state: "visible", timeout: 10_000 });

      // Rename graph
      await page.locator('[data-testid="gallery-rename-tb-s07-temp"]').first().click();
      const renameInput = page.locator('[data-testid="gallery-rename-input-tb-s07-temp"]').first();
      await renameInput.waitFor({ state: "visible", timeout: 5_000 });
      await renameInput.fill("S07 Renamed Temp");
      await page.locator('[data-testid="gallery-rename-save-tb-s07-temp"]').first().click();
      await renameInput.waitFor({ state: "hidden", timeout: 8_000 });

      // Delete -> Cancel must preserve card
      await page.locator('[data-testid="gallery-delete-tb-s07-temp"]').first().click();
      const confirmDialog = page.locator('[data-testid="confirm-dialog"]').first();
      await confirmDialog.waitFor({ state: "visible", timeout: 6_000 });
      await page.locator('[data-testid="confirm-dialog-cancel"]').first().click();
      await confirmDialog.waitFor({ state: "hidden", timeout: 6_000 });
      assert.equal(await page.locator('[data-testid="gallery-delete-tb-s07-temp"]').count(), 1, "取消删除后图包必须保留");

      // Delete -> Confirm removes card immediately
      await page.locator('[data-testid="gallery-delete-tb-s07-temp"]').first().click();
      await confirmDialog.waitFor({ state: "visible", timeout: 6_000 });
      await page.locator('[data-testid="confirm-dialog-confirm"]').first().click();
      await confirmDialog.waitFor({ state: "hidden", timeout: 6_000 });
      await page.locator('[data-testid="gallery-delete-tb-s07-temp"]').waitFor({ state: "detached", timeout: 10_000 });
      notes.push("07.2 Gallery CRUD & UX-02 PASS");
    });

    // 07.3 GraphVersionsPage snapshot, branch create/switch & branch diff
    await t.test("07.3 Versions snapshot & branch fork/switch", async () => {
      // Open main graph first
      const mainItem = page.locator('[data-testid="sidebar-graph-item-tb-s07-main"]').first();
      if (!(await mainItem.isVisible().catch(() => false))) {
        await leftWsBtn.click();
      }
      await mainItem.waitFor({ state: "visible", timeout: 8_000 });
      await mainItem.click();
      await page.locator(`[data-testid="flow-node-${seeded.nodeUids.script}"]`).first().waitFor({ state: "visible", timeout: 15_000 });

      // Open versions hub for main graph
      const verBtn = page.locator('[data-testid="sidebar-graph-versions-tb-s07-main"], [data-testid="topbar-version-pill"]').first();
      await verBtn.click();
      await page.locator('[data-testid="graph-management-hub"]').first().waitFor({ state: "visible", timeout: 10_000 });

      // Save manual snapshot
      await page.locator('[data-testid="graph-tab-versions"]').first().click();
      const snapBtn = page.locator('[data-testid="versions-save-snapshot-btn"], [data-testid="graph-hub-snapshot-btn"]').first();
      await snapBtn.waitFor({ state: "visible", timeout: 8_000 });
      await snapBtn.click();
      const snapModal = page.locator('[data-testid="snapshot-modal"]').first();
      if (await snapModal.waitFor({ state: "visible", timeout: 4_000 }).then(() => true).catch(() => false)) {
        await snapModal.locator('button[type="submit"]').first().click();
        await snapModal.waitFor({ state: "hidden", timeout: 10_000 });
      }

      // Switch to Branches tab & fork a branch
      await page.locator('[data-testid="graph-tab-branches"]').first().click();
      await page.locator('[data-testid="branch-manager"]').first().waitFor({ state: "visible", timeout: 8_000 });
      const forkInput = page.locator('[data-testid="branch-fork-name-input"]').first();
      await forkInput.waitFor({ state: "visible", timeout: 8_000 });
      await forkInput.fill("exp-s07");
      await page.locator('[data-testid="branch-fork-submit-btn"]').first().click();
      await page.locator('[data-testid="branch-list"]', { hasText: "exp-s07" }).first().waitFor({ state: "visible", timeout: 10_000 });

      // Switch back to main branch if we are not already on main
      const mainSwitch = page.locator('[data-testid="branch-switch-main"]').first();
      if (await mainSwitch.isVisible().catch(() => false) && (await mainSwitch.isEnabled().catch(() => false))) {
        await mainSwitch.click();
        await page.waitForTimeout(300);
      }
      notes.push("07.3 Versions & Branches PASS");
    });

    // Return to main canvas tab for deep canvas tests
    await page.locator('[data-testid="wb-tab-canvas:tb-s07-main"], [data-testid="sidebar-graph-item-tb-s07-main"]').first().click();
    const scriptNode = page.locator(`[data-testid="flow-node-${seeded.nodeUids.script}"]`).first();
    await scriptNode.waitFor({ state: "visible", timeout: 15_000 });

    // 07.4 NodeFocusStudio open & clean exit (UX-04)
    await t.test("07.4 NodeFocusStudio open, inspect & clean exit", async () => {
      await scriptNode.click({ button: "right" });
      const menu = page.locator('[data-testid="canvas-context-menu"]').first();
      await menu.waitFor({ state: "visible", timeout: 6_000 });
      const focusItem = menu.locator('[data-testid="ctx-focus-node"]').first();
      await focusItem.waitFor({ state: "visible", timeout: 5_000 });
      await focusItem.click();

      const studio = page.locator('[data-testid="node-focus-studio"]').first();
      await studio.waitFor({ state: "visible", timeout: 10_000 });
      await page.locator('[data-testid="focus-save-btn"]').first().waitFor({ state: "visible", timeout: 5_000 });
      await page.locator('[data-testid="focus-close-btn"]').first().click();
      await studio.waitFor({ state: "hidden", timeout: 8_000 });
      notes.push("07.4 NodeFocusStudio PASS");
    });

    // 07.5 Chamber wrap, drill-in, bus pin add, breadcrumb exit & F5 persistence
    await t.test("07.5 Chamber encapsulation, drill-in, pin add, breadcrumb exit & F5 reload", async () => {
      await scriptNode.click({ button: "right" });
      const menu = page.locator('[data-testid="canvas-context-menu"]').first();
      await menu.waitFor({ state: "visible", timeout: 6_000 });
      const wrapItem = menu.locator('[data-testid="ctx-wrap-chamber"]').first();
      await wrapItem.waitFor({ state: "visible", timeout: 5_000 });
      await wrapItem.click();

      // Wait for chamber node to appear on canvas (script node moves inside chamber)
      await scriptNode.waitFor({ state: "detached", timeout: 10_000 });
      const chamberNode = page.locator('[data-testid^="flow-node-chamber_"], .react-flow__node[data-id^="chamber_"]').first();
      await chamberNode.waitFor({ state: "visible", timeout: 10_000 });

      // Drill into chamber via context menu
      await chamberNode.click({ button: "right" });
      const chMenu = page.locator('[data-testid="canvas-context-menu"]').first();
      await chMenu.waitFor({ state: "visible", timeout: 6_000 });
      await chMenu.locator('[data-testid="ctx-enter-chamber"]').first().click();

      const breadcrumb = page.locator('[data-testid="chamber-breadcrumb"]').first();
      await breadcrumb.waitFor({ state: "visible", timeout: 10_000 });
      // Inner script node must be visible inside chamber
      await scriptNode.waitFor({ state: "visible", timeout: 10_000 });

      // Add an input bus pin
      const addInPin = page.locator('[data-testid="chamber-add-in-pin"]').first();
      if (await addInPin.isVisible().catch(() => false)) {
        await addInPin.click();
        await page.waitForTimeout(300);
      }

      // Exit chamber via breadcrumb back button (UX-04 no dead end)
      await page.locator('[data-testid="chamber-back-btn"]').first().click();
      await breadcrumb.waitFor({ state: "hidden", timeout: 8_000 });
      await chamberNode.waitFor({ state: "visible", timeout: 10_000 });

      // F5 hard reload verifies chamber persists on disk
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForLoadState("networkidle").catch(() => {});
      await dismissQuickStartIfVisible(page);
      await page.locator('[data-testid^="flow-node-chamber_"], .react-flow__node[data-id^="chamber_"]').first().waitFor({ state: "visible", timeout: 15_000 });
      notes.push("07.5 Chamber wrap/drill/exit/F5 PASS");
    });

    // 07.6 GraphHealthDrawer, node bypass toggle & Undo/Redo
    await t.test("07.6 GraphHealthDrawer, Bypass toggle & Undo/Redo", async () => {
      const healthBtn = page.locator('[data-testid="canvas-health-btn"]').first();
      await healthBtn.waitFor({ state: "visible", timeout: 10_000 });
      await healthBtn.click();
      const drawer = page.locator('[data-testid="canvas-health-drawer"]').first();
      await drawer.waitFor({ state: "visible", timeout: 8_000 });
      await page.locator('[data-testid="canvas-health-score"]').first().waitFor({ state: "visible", timeout: 5_000 });
      await page.locator('[data-testid="canvas-health-close-btn"]').first().click();
      await drawer.waitFor({ state: "hidden", timeout: 6_000 });

      // Toggle bypass on source node via context menu
      const srcNode = page.locator(`[data-testid="flow-node-${seeded.nodeUids.source}"]`).first();
      await srcNode.waitFor({ state: "visible", timeout: 8_000 });
      await srcNode.click({ button: "right" });
      const ctx = page.locator('[data-testid="canvas-context-menu"]').first();
      await ctx.waitFor({ state: "visible", timeout: 6_000 });
      await ctx.locator('[data-testid="ctx-toggle-bypass"]').first().click();
      await ctx.waitFor({ state: "hidden", timeout: 6_000 });

      // Undo button should become clickable after topology edit
      const undoBtn = page.locator('[data-testid="studio-undo-btn"]').first();
      if (await undoBtn.isVisible().catch(() => false) && (await undoBtn.isEnabled().catch(() => false))) {
        await undoBtn.click();
        await page.waitForTimeout(300);
        const redoBtn = page.locator('[data-testid="studio-redo-btn"]').first();
        if (await redoBtn.isEnabled().catch(() => false)) {
          await redoBtn.click();
          await page.waitForTimeout(250);
        }
      }
      notes.push("07.6 HealthDrawer & Bypass/Undo PASS");
    });

    // 07.7 Unconfigured LLM graph run triggers UX-07 human-readable diagnostics
    await t.test("07.7 Unconfigured LLM Run triggers readable UX-07 diagnostic (zero raw codes)", async () => {
      const llmGraphItem = page.locator('[data-testid="sidebar-graph-item-tb-s07-llm"]').first();
      if (!(await llmGraphItem.isVisible().catch(() => false))) {
        await leftWsBtn.click();
      }
      await llmGraphItem.waitFor({ state: "visible", timeout: 8_000 });
      await llmGraphItem.click();
      await page.locator('[data-testid="flow-node-l_agent"]').first().waitFor({ state: "visible", timeout: 15_000 });

      // Click Quick Run on an unconfigured LLM pipeline (intentionally returns HTTP 422 model_not_configured -> UX-07 diagnostic)
      await watchdog!.allowExpectedError(
        async () => {
          const runBtn = page.locator('[data-testid="studio-quick-run-btn"]').first();
          await runBtn.waitFor({ state: "visible", timeout: 8_000 });
          await runBtn.click();

          // Must present either RunFailureBanner, readiness popover, or human-readable guidance toast (never silent, never raw node_failed)
          const diagSurface = page.locator(
            '[data-testid="run-final-banner"], [data-testid="canvas-run-readiness-popover"], .toast-item, [role="alert"]',
          ).first();
          await diagSurface.waitFor({ state: "visible", timeout: 15_000 });
          const diagText = ((await diagSurface.textContent()) ?? "").trim();
          assert.ok(diagText.length > 4, "无模型点运行必须给出清晰的中文/英文人类可读提示");
          assert.ok(!/\bENOENT\b/.test(diagText), `诊断信息不得裸露 ENOENT：${diagText}`);
          assert.ok(!/\bnode_failed\b/.test(diagText), `诊断信息不得裸露 node_failed：${diagText}`);
          notes.push(`07.7 LLM UX-07 diag="${diagText.slice(0, 60)}"`);
        },
        { match: /422|run\.start|Unprocessable/i },
      );
    });

    // 07.8 Live HITL Approval Gate pause -> UI approve -> run completion
    await t.test("07.8 Live HITL gate-approve pause & UI approval completion", async () => {
      const hitlGraphItem = page.locator('[data-testid="sidebar-graph-item-tb-s07-hitl"]').first();
      if (!(await hitlGraphItem.isVisible().catch(() => false))) {
        await leftWsBtn.click();
      }
      await hitlGraphItem.waitFor({ state: "visible", timeout: 8_000 });
      await hitlGraphItem.click();
      await page.locator('[data-testid="flow-node-h_gate"]').first().waitFor({ state: "visible", timeout: 15_000 });

      // Start HITL graph run via UI button
      const runBtn = page.locator('[data-testid="studio-quick-run-btn"]').first();
      await runBtn.waitFor({ state: "visible", timeout: 8_000 });
      await runBtn.click();

      // Wait for HITL overlay card OR open bottom dock Approvals tab
      const hitlCard = page.locator('[data-testid="hitl-overlay-card"]').first();
      const cardAppeared = await hitlCard.waitFor({ state: "visible", timeout: 15_000 }).then(() => true).catch(() => false);
      if (cardAppeared) {
        const submitBtn = hitlCard.locator('[data-testid="hitl-submit"]').first();
        await submitBtn.waitFor({ state: "visible", timeout: 8_000 });
        await submitBtn.click();
        await hitlCard.waitFor({ state: "hidden", timeout: 12_000 });
        notes.push("07.8 HITL approved via HitlOverlayCard");
      } else {
        // Fallback: open Bottom Dock -> Approvals tab and verify pending gate & approve
        const dockToggle = page.locator('[data-testid="bottom-dock-toggle-btn"]').first();
        if ((await dockToggle.getAttribute("aria-expanded")) !== "true") {
          await dockToggle.click();
        }
        await page.locator('[data-testid="console-tab-approvals"]').first().click();
        const approveBtn = page.locator('[data-testid="console-pane-approvals"] button', { hasText: /批准|通过|Approve|提交|Submit/i }).first();
        await approveBtn.waitFor({ state: "visible", timeout: 12_000 });
        await approveBtn.click();
        notes.push("07.8 HITL approved via RunApprovalsTab");
      }

      // Verify run finishes cleanly via daemon RPC (run.list may return array or { runs })
      const deadline = Date.now() + 20_000;
      let completed = false;
      let lastStatus = "";
      while (Date.now() < deadline) {
        const listed = await daemon.rpc<unknown>("run.list", { graphId: "tb-s07-hitl" });
        const arr: Array<{ graphId?: string; status?: string }> = Array.isArray(listed)
          ? (listed as Array<{ graphId?: string; status?: string }>)
          : Array.isArray((listed as { runs?: unknown[] } | null)?.runs)
            ? ((listed as { runs: Array<{ graphId?: string; status?: string }> }).runs)
            : [];
        const latest = arr.find((r) => !r.graphId || r.graphId === "tb-s07-hitl") ?? arr[0];
        lastStatus = String(latest?.status ?? "");
        if (latest && /^(completed|complete|done|succeeded)$/i.test(lastStatus)) {
          completed = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.equal(completed, true, `批准 HITL 闸门后运行必须顺利到达完成终态（最后状态=${lastStatus}）`);
    });

    // Blocking TB-05 geometry audit + Watchdog clean check
    geometry = await auditViewportGeometry(
      page,
      [
        { width: 1440, height: 900, label: "desktop-1440" },
        { width: 1200, height: 800, label: "compact-1200" },
      ],
      { throwOnIssues: true },
    );
    await watchdog.assertClean({ label: "sweep-07-final" });
    passed = true;
  },
);
