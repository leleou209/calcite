/**
 * Global Testbed · Suite 02 — Graph Canvas Studio, Live Execution & Wave F2 Debugger.
 *
 * Exercises REAL Graph Canvas features end-to-end against a real isolated Daemon + Chromium:
 * 02.1 Seed & initial real 2-step script pipeline run (`run.start` + `run.view` + archive entries);
 * 02.2 Round 2 `canvas-nodes-drawer` non-interception over `canvas-power-toolbar` + Wave F2 `Ctrl+F` Canvas Node Search bar;
 * 02.3 Wave F2 / Round 2 Visual Group Frames & Sticky Notes (add, edit title/body, explicit drag/resize handles move & resize cleanly, delete extra sticky);
 * 02.4 Wave F2 / Round 2 Selected-Edge Live Data Peek card displaying real upstream archive output without Inspector occlusion;
 * 02.4b Round 2 Pipeline Execution Trace Drawer (`canvas-trace-btn` -> `canvas-trace-drawer`) displaying real upstream outputs;
 * 02.5 Wave F2 Editable Mock Pin modal (`archive.pin` & `archive.unpin`) persisting & clearing real pinned slot data;
 * 02.6 Wave F2 / Round 2 Node Breakpoint toggle rendering `[data-testid="node-breakpoint-badge"]` directly on the node card + REAL Live Script Run hitting breakpoint on `n_script_2`
 *      -> `canvas-breakpoint-banner` appears & badge enters paused state -> click `canvas-breakpoint-resume-btn` -> banner hides, run completes & clearing BP removes badge;
 * 02.7 Snapshot save (`graph.snapshot`), Version/Branch list, Bundle Export/Import roundtrip (`workspace.export_graph`/`import_graph`);
 * 02.8 Real F5 Hard Reload verifying Visual Group title & Sticky Note title/body persistence + zero TB-01..TB-04 violations.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright-core";
import { startIsolatedDaemon, type IsolatedDaemonHandle } from "../../harness/daemon-sandbox.ts";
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

async function seedTwoStepDebuggerGraph(daemon: IsolatedDaemonHandle, graphId: string): Promise<void> {
  await daemon.rpc("workspace.create_graph", {
    graphId,
    name: "Canvas Debugger 2-Step Pipeline",
    description: "Deterministic 2-step script pipeline for live breakpoint pause/resume, edge peek & mock pin",
    template: "blank",
  });

  const loaded = (await daemon.rpc<{ topology?: { version?: number }; graph?: { version?: number }; version?: number }>(
    "graph.load",
    { graphId },
  )) ?? {};
  const baseVersion = loaded.topology?.version ?? loaded.graph?.version ?? loaded.version ?? 1;

  await daemon.rpc("graph.apply", {
    graphId,
    baseVersion,
    idempotencyKey: `seed-g02-dbg-${Date.now()}`,
    commitMode: "snapshot",
    message: "Seed 2-step deterministic debugger pipeline",
    ops: [
      {
        op: "instantiate_prefab",
        uid: "n_source",
        prefabId: "builtin:source-task",
        overrides: {
          label: "Debug Source Input",
          source: { defaultContent: "CANVAS_DEBUG_UPSTREAM_PAYLOAD" },
        },
      },
      {
        op: "instantiate_prefab",
        uid: "n_script_1",
        prefabId: "builtin:script-test",
        overrides: {
          label: "Step One Script",
          script: {
            command: `node -e "setTimeout(() => { console.log('STEP1_LIVE_OUTPUT_OK'); process.exit(0); }, 1000)"`,
            testFramework: "exit_code",
            timeoutMs: 30_000,
          },
        },
      },
      {
        op: "instantiate_prefab",
        uid: "n_script_2",
        prefabId: "builtin:script-test",
        overrides: {
          label: "Step Two Script",
          script: {
            command: `node -e "setTimeout(() => { console.log('STEP2_LIVE_OUTPUT_OK'); process.exit(0); }, 1200)"`,
            testFramework: "exit_code",
            timeoutMs: 30_000,
          },
        },
      },
      {
        op: "instantiate_prefab",
        uid: "n_sink",
        prefabId: "builtin:sink-artifact",
        overrides: {
          label: "Debug Final Sink",
          sink: { outputPath: "canvas-debug-output.md", format: "markdown" },
        },
      },
      {
        op: "add_edge",
        edge: { id: "e_src_s1", from: "n_source", to: "n_script_1", kind: "required", enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e_s1_s2", from: "n_script_1", to: "n_script_2", kind: "required", enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e_s2_sink", from: "n_script_2", to: "n_sink", kind: "required", enabled: true },
      },
    ],
  });

  await daemon.rpc("graph.save_layout", {
    graphId,
    layout: {
      schemaVersion: 1,
      graphId,
      nodes: {
        n_source: { x: 40, y: 420, width: 250, height: 150 },
        n_script_1: { x: 360, y: 420, width: 260, height: 160 },
        n_script_2: { x: 690, y: 420, width: 260, height: 160 },
        n_sink: { x: 1020, y: 420, width: 250, height: 150 },
      },
      viewport: { x: 20, y: 20, zoom: 0.85 },
    },
  });
}

async function waitForRunTerminal(
  daemon: IsolatedDaemonHandle,
  runId: string,
  timeoutMs = 30_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let status = "running";
  while (Date.now() < deadline) {
    const rv = await daemon.rpc<{ status?: string; run?: { status?: string } }>("run.view", { runId });
    status = rv.status ?? rv.run?.status ?? "running";
    if (status === "succeeded" || status === "completed" || status === "failed" || status === "cancelled") {
      return status;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return status;
}

test(
  "Global Testbed 02: Graph Canvas Search, Visual Groups/Stickies, Live Breakpoint Pause+Resume, Edge Peek & Mock Pin/Unpin",
  { timeout: 240_000 },
  async (t) => {
    const startedAtIso = new Date().toISOString();
    const config = loadTestbedConfig({ runId: undefined });
    const daemon = await startIsolatedDaemon({ uiDistDir: DEFAULT_UI_DIST_DIR });
    let browserHandle: Awaited<ReturnType<typeof launchTestbedBrowser>> | undefined;
    let watchdog: PageWatchdog | undefined;
    let allSubtestsPassed = true;
    const notes: string[] = [];

    t.after(async () => {
      let traces: string[] = [];
      try {
        if (!allSubtestsPassed && browserHandle) {
          traces = await browserHandle.saveTraceOnFailure("global-02-canvas-debugger");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "global-suite/02-canvas-debugger-and-pipeline-exec",
            browserLabel: browserHandle?.browserLabel ?? "not-launched",
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            passed: allSubtestsPassed,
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

    const graphId = "tb-g02-canvas-debug";
    const editedGroupTitle = "Phase 0 Visual Group Title";
    const editedStickyTitle = "Debug Sticky Header";
    const editedStickyBody = "PERSISTED_STICKY_BODY_ACROSS_F5";

    await seedTwoStepDebuggerGraph(daemon, graphId);
    notes.push(`graph=${graphId} nodes=4 edges=3`);

    browserHandle = await launchTestbedBrowser(config);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    const powerBar = page.locator('[data-testid="canvas-power-toolbar"]').first();
    const searchBar = page.locator('[data-testid="canvas-node-search-bar"]').first();
    const searchInput = searchBar.locator('[data-testid="canvas-node-search-input"]').first();

    const selectNodeViaSearch = async (query: string) => {
      await powerBar.locator('[data-testid="canvas-search-open-btn"]').first().click();
      await searchBar.waitFor({ state: "visible", timeout: 6_000 });
      await searchInput.fill(query);
      await searchInput.press("Enter");
      await page.keyboard.press("Escape");
      await searchBar.waitFor({ state: "hidden", timeout: 5_000 });
    };

    const dragHandleBy = async (
      handle: ReturnType<Page["locator"]>,
      dx: number,
      dy: number,
      label: string,
    ): Promise<void> => {
      await handle.waitFor({ state: "visible", timeout: 6_000 });
      const box = await handle.boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0, `${label} 应有有效可见边界盒`);
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx + dx, cy + dy, { steps: 6 });
      await page.mouse.up();
    };

    const runSubtest = async (name: string, fn: () => Promise<void>) => {
      await t.test(name, async () => {
        try {
          await fn();
        } catch (err) {
          allSubtestsPassed = false;
          throw err;
        }
      });
    };

    await runSubtest("02.1 Initial real 2-step script run & canvas mount", async () => {
      const startedRun = await daemon.rpc<{ runId: string }>("run.start", {
        graphId,
        target: { mode: "full" },
      });
      assert.ok(startedRun.runId, "run.start 应返回有效 runId");
      const initStatus = await waitForRunTerminal(daemon, startedRun.runId, 30_000);
      assert.ok(
        initStatus === "succeeded" || initStatus === "completed",
        `初始真实图谱试跑应成功完成，实得 status=${initStatus}`,
      );
      const step1Entries = await daemon.rpc<Array<{ output?: { content?: string } }>>("archive.list_entries", {
        graphId,
        nodeUid: "n_script_1",
      });
      assert.ok(Array.isArray(step1Entries) && step1Entries.length >= 1, "archive.list_entries 应返回 n_script_1 留档数组");
      assert.ok(
        String(step1Entries[step1Entries.length - 1]?.output?.content ?? "").includes("STEP1_LIVE_OUTPUT_OK"),
        "n_script_1 留档输出应包含 STEP1_LIVE_OUTPUT_OK",
      );
      const sinkEntries = await daemon.rpc<Array<{ output?: { content?: string } }>>("archive.list_entries", {
        graphId,
        nodeUid: "n_sink",
      });
      assert.ok(Array.isArray(sinkEntries) && sinkEntries.length >= 1, "archive.list_entries 应返回 n_sink 留档数组");
      notes.push(`initialRun=${startedRun.runId} status=${initStatus}`);

      await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
      await dismissQuickStartIfVisible(page);
      await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 20_000 });
      await page.locator(".react-flow__node").first().waitFor({ state: "visible", timeout: 15_000 });
      await page.waitForLoadState("networkidle").catch(() => {});

      const renderedNodes = await page.locator(".react-flow__node").count();
      assert.ok(renderedNodes >= 4, `画布应渲染全部 4 个节点，实得 ${renderedNodes}`);
      await powerBar.waitFor({ state: "visible", timeout: 8_000 });
    });

    await runSubtest("02.2 Nodes Drawer non-interception over Power Toolbar + Canvas Node Search bar", async () => {
      const nodesDrawerBtn = page.locator('[data-testid="canvas-nodes-drawer-btn"]').first();
      const nodesDrawer = page.locator('[data-testid="canvas-nodes-drawer"]').first();
      await nodesDrawerBtn.waitFor({ state: "visible", timeout: 8_000 });
      await nodesDrawerBtn.click();
      await nodesDrawer.waitFor({ state: "visible", timeout: 6_000 });

      const drawerBox = await nodesDrawer.boundingBox();
      const powerBarBox = await powerBar.boundingBox();
      assert.ok(drawerBox && powerBarBox, "canvas-nodes-drawer 与 canvas-power-toolbar 均应有有效边界盒");
      assert.ok(
        drawerBox.y + drawerBox.height <= powerBarBox.y + 1,
        `canvas-nodes-drawer 底边 (${Math.round(drawerBox.y + drawerBox.height)}) 不得覆盖 canvas-power-toolbar 顶边 (${Math.round(powerBarBox.y)})`,
      );

      // Real non-force click on power toolbar while canvas-nodes-drawer is open (verifies zero click interception)
      await powerBar.locator('[data-testid="canvas-search-open-btn"]').first().click();
      await searchBar.waitFor({ state: "visible", timeout: 6_000 });
      await searchInput.fill("Step One");
      await page.waitForFunction(() => {
        const bar = (globalThis as Record<string, any>).document.querySelector('[data-testid="canvas-node-search-bar"]');
        return Boolean(bar && bar.textContent?.includes("1/1"));
      }, { timeout: 5_000 });
      await searchInput.press("Enter");
      await page.keyboard.press("Escape");
      await searchBar.waitFor({ state: "hidden", timeout: 5_000 });

      await page.locator('[data-testid="canvas-nodes-drawer-close"]').first().click();
      await nodesDrawer.waitFor({ state: "hidden", timeout: 5_000 });
      notes.push("nodes-drawer-no-intercept+canvas-search=OK");
    });

    await runSubtest("02.3 Visual Group Frame & Sticky Note edit, drag/resize handles & delete", async () => {
      await powerBar.locator('[data-testid="canvas-add-group-btn"]').first().click();
      const groupCard = page.locator('[data-testid="canvas-annotation-group"]').first();
      await groupCard.waitFor({ state: "visible", timeout: 6_000 });
      await groupCard.locator("input.canvas-annot-title").first().fill(editedGroupTitle);

      const groupDragHandle = groupCard.locator('[data-testid="canvas-annot-drag-handle"]').first();
      const groupResizeHandle = groupCard.locator('[data-testid="canvas-annot-resize-handle"]').first();
      const groupBeforeDrag = await groupCard.boundingBox();
      assert.ok(groupBeforeDrag, "Group Frame 拖拽前应有边界盒");
      await dragHandleBy(groupDragHandle, 64, 32, "Group Frame drag handle");
      const groupAfterDrag = await groupCard.boundingBox();
      assert.ok(
        groupAfterDrag && groupAfterDrag.x > groupBeforeDrag.x + 20 && groupAfterDrag.y > groupBeforeDrag.y + 12,
        `Group Frame 拖拽手柄应平滑移动卡片（前=${JSON.stringify(groupBeforeDrag)}，后=${JSON.stringify(groupAfterDrag)}）`,
      );
      await dragHandleBy(groupResizeHandle, 72, 44, "Group Frame resize handle");
      const groupAfterResize = await groupCard.boundingBox();
      assert.ok(
        groupAfterResize &&
          groupAfterResize.width > groupAfterDrag.width + 20 &&
          groupAfterResize.height > groupAfterDrag.height + 15,
        `Group Frame 拉伸手柄应平滑放大尺寸（前=${JSON.stringify(groupAfterDrag)}，后=${JSON.stringify(groupAfterResize)}）`,
      );

      await powerBar.locator('[data-testid="canvas-add-sticky-btn"]').first().click();
      const stickyCard = page.locator('[data-testid="canvas-annotation-sticky"]').first();
      await stickyCard.waitFor({ state: "visible", timeout: 6_000 });
      await stickyCard.locator("input.canvas-annot-title").first().fill(editedStickyTitle);
      await stickyCard.locator("textarea.canvas-annot-body").first().fill(editedStickyBody);

      const stickyDragHandle = stickyCard.locator('[data-testid="canvas-annot-drag-handle"]').first();
      const stickyResizeHandle = stickyCard.locator('[data-testid="canvas-annot-resize-handle"]').first();
      const stickyBeforeDrag = await stickyCard.boundingBox();
      assert.ok(stickyBeforeDrag, "Sticky Note 拖拽前应有边界盒");
      await dragHandleBy(stickyDragHandle, 70, 36, "Sticky Note drag handle");
      const stickyAfterDrag = await stickyCard.boundingBox();
      assert.ok(
        stickyAfterDrag && stickyAfterDrag.x > stickyBeforeDrag.x + 20 && stickyAfterDrag.y > stickyBeforeDrag.y + 12,
        `Sticky Note 拖拽手柄应平滑移动便签（前=${JSON.stringify(stickyBeforeDrag)}，后=${JSON.stringify(stickyAfterDrag)}）`,
      );
      await dragHandleBy(stickyResizeHandle, 64, 44, "Sticky Note resize handle");
      const stickyAfterResize = await stickyCard.boundingBox();
      assert.ok(
        stickyAfterResize &&
          stickyAfterResize.width > stickyAfterDrag.width + 20 &&
          stickyAfterResize.height > stickyAfterDrag.height + 15,
        `Sticky Note 拉伸手柄应平滑放大尺寸（前=${JSON.stringify(stickyAfterDrag)}，后=${JSON.stringify(stickyAfterResize)}）`,
      );

      await powerBar.locator('[data-testid="canvas-add-sticky-btn"]').first().click();
      assert.equal(await page.locator('[data-testid="canvas-annotation-sticky"]').count(), 2, "应存在 2 张便签");
      await page
        .locator('[data-testid="canvas-annotation-sticky"]')
        .nth(1)
        .locator('button[title*="删除"], button[title*="Delete"]')
        .first()
        .click();
      assert.equal(await page.locator('[data-testid="canvas-annotation-sticky"]').count(), 1, "删除后应剩余 1 张便签");
      notes.push("canvas-groups-stickies-drag-resize-edit-delete=OK");
    });

    await runSubtest("02.4 Selected-Edge Live Data Peek displays real upstream output", async () => {
      const targetEdgePath = page
        .locator('[data-testid="rf__edge-e_s1_s2"] path.react-flow__edge-interaction, .react-flow__edge[data-id="e_s1_s2"] path')
        .first();
      await targetEdgePath.waitFor({ state: "attached", timeout: 8_000 });
      await targetEdgePath.click({ force: true });
      const peekCard = page.locator('[data-testid="canvas-edge-peek-card"]').first();
      await peekCard.waitFor({ state: "visible", timeout: 8_000 });
      await page.waitForTimeout(600);
      const peekBody = (await peekCard.locator(".canvas-edge-peek-body").first().textContent()) ?? "";
      assert.ok(
        peekBody.includes("STEP1_LIVE_OUTPUT_OK"),
        `选中连线 e_s1_s2 后 Edge Data Peek 应展示上游 n_script_1 的真实输出 STEP1_LIVE_OUTPUT_OK，实得："${peekBody.slice(0, 240)}"`,
      );
      const edgeInspector = page.locator('[data-testid="edge-inspector-panel"]').first();
      if (await edgeInspector.isVisible().catch(() => false)) {
        const peekBox = await peekCard.boundingBox();
        const inspBox = await edgeInspector.boundingBox();
        assert.ok(
          peekBox && inspBox && peekBox.x + peekBox.width <= inspBox.x + 2,
          `Edge Data Peek 应在右侧 Edge Inspector 展开时自动左移避让（peek=${JSON.stringify(peekBox)}，insp=${JSON.stringify(inspBox)}）`,
        );
      }
      notes.push("edge-data-peek-real-payload=OK");
    });

    await runSubtest("02.4b Pipeline Execution Trace Drawer displays real upstream outputs", async () => {
      const traceBtn = powerBar.locator('[data-testid="canvas-trace-btn"]').first();
      await traceBtn.waitFor({ state: "visible", timeout: 8_000 });
      await traceBtn.click();

      const traceDrawer = page.locator('[data-testid="canvas-trace-drawer"]').first();
      await traceDrawer.waitFor({ state: "visible", timeout: 8_000 });

      const step1Card = traceDrawer.locator('[data-testid="canvas-trace-step-n_script_1"]').first();
      const step2Card = traceDrawer.locator('[data-testid="canvas-trace-step-n_script_2"]').first();
      await step1Card.waitFor({ state: "visible", timeout: 8_000 });
      await step2Card.waitFor({ state: "visible", timeout: 8_000 });

      await page.waitForFunction(() => {
        const doc = (globalThis as Record<string, any>).document;
        const s1 = doc.querySelector('[data-testid="canvas-trace-step-n_script_1"]');
        const s2 = doc.querySelector('[data-testid="canvas-trace-step-n_script_2"]');
        return Boolean(
          s1 && s1.textContent?.includes("STEP1_LIVE_OUTPUT_OK") &&
          s2 && s2.textContent?.includes("STEP2_LIVE_OUTPUT_OK"),
        );
      }, { timeout: 8_000 });

      await traceDrawer.locator('[data-testid="canvas-trace-close-btn"]').first().click();
      await traceDrawer.waitFor({ state: "hidden", timeout: 5_000 });
      notes.push("canvas-trace-drawer-real-upstream=OK");
    });

    await runSubtest("02.4c Round 5 Ctrl+P #node Jump, Split [Canvas | Editor] Inspector Clearance & Output Pill Height", async () => {
      // UX Win 1: Ctrl+P `#` prefix lists active Canvas nodes and selecting one focuses it on Canvas
      await page.keyboard.press("Control+p");
      const quickOpenInput = page.locator('[data-testid="ide-quick-open-input"]').first();
      await quickOpenInput.waitFor({ state: "visible", timeout: 8_000 });
      await quickOpenInput.fill("#");
      await page.waitForFunction(() => {
        const items = (globalThis as Record<string, any>).document.querySelectorAll('[data-testid="ide-quick-open-item"]');
        return items.length >= 4;
      }, { timeout: 6_000 });
      await quickOpenInput.fill("#Step Two");
      const stepTwoOption = page.locator('[data-testid="ide-quick-open-item"]', { hasText: "Step Two Script" }).first();
      await stepTwoOption.waitFor({ state: "visible", timeout: 6_000 });
      await stepTwoOption.click();
      await page.locator('[data-testid="ide-quick-open-modal"]').waitFor({ state: "hidden", timeout: 6_000 });
      await page.waitForFunction(() => {
        const nodeEl = (globalThis as Record<string, any>).document.querySelector('.react-flow__node[data-id="n_script_2"]');
        return Boolean(nodeEl && nodeEl.classList.contains("selected"));
      }, { timeout: 6_000 });

      // Bug #3: Split [Canvas | 编辑器] with Inspector open -> canvas-trace-btn clickable with ZERO pointer interception/occlusion
      await page.locator('[data-testid="wb-tab-add-btn"]').first().click();
      const splitPresetBtn = page.locator('[data-testid="dock-preset-canvas-editor"]').first();
      await splitPresetBtn.waitFor({ state: "visible", timeout: 6_000 });
      await splitPresetBtn.click();
      await page.locator('[data-testid="wb-tabbar"][data-split-active="true"]').first().waitFor({ state: "visible", timeout: 8_000 });
      await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 8_000 });
      await page.locator('[data-testid="builtin-tab-editor"]').first().waitFor({ state: "visible", timeout: 8_000 });

      // Open Inspector inside the split Canvas pane
      const rightDrawer = page.locator('[data-testid="right-drawer"].is-open').first();
      if (!(await rightDrawer.isVisible().catch(() => false))) {
        const openInspBtn = page.locator('[data-testid="canvas-open-inspector-btn"]').first();
        if (await openInspBtn.isVisible().catch(() => false)) {
          await openInspBtn.click();
        } else {
          await selectNodeViaSearch("Step Two Script");
          await page.locator('[data-testid="canvas-open-inspector-btn"]').first().click();
        }
      }
      await rightDrawer.waitFor({ state: "visible", timeout: 8_000 });
      await page.waitForTimeout(300);

      // Real non-force click on canvas-trace-btn while Split + Inspector are both open (proves ZERO occlusion/interception)
      const splitTraceBtn = page.locator('[data-testid="canvas-trace-btn"]').first();
      await splitTraceBtn.waitFor({ state: "visible", timeout: 8_000 });
      await splitTraceBtn.click();
      const splitTraceDrawer = page.locator('[data-testid="canvas-trace-drawer"]').first();
      await splitTraceDrawer.waitFor({ state: "visible", timeout: 8_000 });
      await splitTraceDrawer.locator('[data-testid="canvas-trace-close-btn"]').first().click();
      await splitTraceDrawer.waitFor({ state: "hidden", timeout: 5_000 });

      // Bug #4: Verify rendered flow-node-view-output-* pills have boundingBox().height >= 12 even in Split Canvas
      const outputPills = page.locator('[data-testid^="flow-node-view-output-"]');
      const pillCount = await outputPills.count();
      let checkedPills = 0;
      for (let i = 0; i < pillCount; i++) {
        const pill = outputPills.nth(i);
        if (!(await pill.isVisible().catch(() => false))) continue;
        const box = await pill.boundingBox();
        assert.ok(
          box && box.height >= 12,
          `[R5 Bug #4] flow-node-view-output-* 胶囊高度必须 >= 12px（避免分屏缩放塌陷），实得 ${JSON.stringify(box)}`,
        );
        checkedPills += 1;
      }
      assert.ok(checkedPills >= 1, "[R5 Bug #4] 运行完成后分屏画布中应至少渲染 1 个可见 flow-node-view-output-* 胶囊");

      // Restore single-pane view cleanly so subsequent debugger subtests proceed unaffected
      await page.locator('[data-testid="tabbar-unsplit-btn"]').first().click();
      await page.waitForFunction(() => {
        const bar = (globalThis as Record<string, any>).document.querySelector('[data-testid="wb-tabbar"]');
        return Boolean(bar && bar.getAttribute("data-split-active") !== "true");
      }, { timeout: 8_000 });
      notes.push(`r5-ctrlp-node+split-trace-clearance+outputPills=${checkedPills}`);
    });

    await runSubtest("02.5 Editable Mock Pin (archive.pin) + Unpin (archive.unpin)", async () => {
      await selectNodeViaSearch("Step One Script");
      const pinBtn = powerBar.locator('[data-testid="canvas-mock-pin-btn"]').first();
      await pinBtn.waitFor({ state: "visible", timeout: 8_000 });
      await pinBtn.click();
      const pinModal = page.locator('[data-testid="canvas-mock-pin-modal"]').first();
      await pinModal.waitFor({ state: "visible", timeout: 8_000 });
      const pinTextarea = page.locator('[data-testid="canvas-mock-pin-textarea"]').first();
      await pinTextarea.waitFor({ state: "visible", timeout: 8_000 });
      await page.waitForTimeout(400);
      const prefilledVal = await pinTextarea.inputValue();
      notes.push(`mockPinPrefilled=${prefilledVal.includes("STEP1_LIVE_OUTPUT_OK")}`);

      await pinTextarea.fill("MOCK_PINNED_OUTPUT_FROM_TESTBED");
      await page.locator('[data-testid="canvas-mock-pin-save-btn"]').first().click();
      await pinModal.waitFor({ state: "hidden", timeout: 8_000 });

      const slotAfterPin = await daemon.rpc<{
        pin?: { pinned?: boolean; payload?: { content?: string } };
      }>("archive.get_slot", { graphId, nodeUid: "n_script_1" });
      assert.equal(
        slotAfterPin.pin?.pinned,
        true,
        `Mock Pin 应持久化到 Daemon archive.get_slot（实得 ${JSON.stringify(slotAfterPin.pin)}）`,
      );
      assert.equal(
        slotAfterPin.pin?.payload?.content,
        "MOCK_PINNED_OUTPUT_FROM_TESTBED",
        "Mock Pin 持久化负载应与弹窗输入完全一致",
      );

      await pinBtn.click();
      await pinModal.waitFor({ state: "visible", timeout: 8_000 });
      const unpinBtn = pinModal.locator("button", { hasText: /解除固定|Unpin/ }).first();
      await unpinBtn.waitFor({ state: "visible", timeout: 5_000 });
      await unpinBtn.click();
      await pinModal.waitFor({ state: "hidden", timeout: 8_000 });

      const slotAfterUnpin = await daemon.rpc<{
        pin?: { pinned?: boolean };
      }>("archive.get_slot", { graphId, nodeUid: "n_script_1" });
      assert.ok(
        !slotAfterUnpin.pin?.pinned,
        `archive.unpin 后节点不应再处于 pinned 状态（实得 ${JSON.stringify(slotAfterUnpin.pin)}）`,
      );
      notes.push("mockPin+unpin=OK");
    });

    await runSubtest("02.6 On-node Breakpoint Badge + Live Breakpoint Pause & Resume during real 2-step script run", async () => {
      await selectNodeViaSearch("Step Two Script");
      const node2Card = page.locator('.react-flow__node[data-id="n_script_2"]').first();
      const node2BpBadge = node2Card.locator('[data-testid="node-breakpoint-badge"]').first();
      await node2Card.waitFor({ state: "visible", timeout: 8_000 });
      assert.equal(await node2BpBadge.count(), 0, "未设断点前节点卡上不应显示 node-breakpoint-badge");

      const bpBtn = powerBar.locator('[data-testid="canvas-breakpoint-toggle-btn"]').first();
      await bpBtn.waitFor({ state: "visible", timeout: 8_000 });
      await bpBtn.click();
      await page.waitForFunction(() => {
        const b = (globalThis as Record<string, any>).document.querySelector('[data-testid="canvas-breakpoint-toggle-btn"]');
        return Boolean(b && b.className.includes("is-danger"));
      }, { timeout: 5_000 });

      await node2BpBadge.waitFor({ state: "visible", timeout: 5_000 });
      const bpBadgeText = (await node2BpBadge.textContent()) ?? "";
      assert.ok(bpBadgeText.includes("BP"), `设断点后节点卡徽章应显示 BP，实得 "${bpBadgeText}"`);
      assert.equal(await node2BpBadge.getAttribute("data-paused"), "false", "运行命中前徽章 data-paused 应为 false");

      const runsBeforeLive = await daemon.rpc<Array<{ runId: string }>>("run.list", {});
      const beforeIds = new Set((Array.isArray(runsBeforeLive) ? runsBeforeLive : []).map((r) => r.runId));

      try {
        const quickRunBtn = page.locator('[data-testid="studio-quick-run-btn"]').first();
        const bottomRunBtn = page.locator('[data-testid="bottom-dock-run-btn"]').first();
        if (await quickRunBtn.isVisible().catch(() => false)) {
          await quickRunBtn.click();
        } else {
          await bottomRunBtn.waitFor({ state: "visible", timeout: 8_000 });
          await bottomRunBtn.click();
        }

        const bpBanner = page.locator('[data-testid="canvas-breakpoint-banner"]').first();
        await bpBanner.waitFor({ state: "visible", timeout: 15_000 });
        const bannerText = (await bpBanner.textContent()) ?? "";
        assert.ok(
          bannerText.includes("Step Two Script") || bannerText.includes("n_script_2"),
          `断点暂停条应标识 Step Two Script，实得 "${bannerText}"`,
        );
        await page.waitForFunction(() => {
          const el = (globalThis as Record<string, any>).document.querySelector(
            '.react-flow__node[data-id="n_script_2"] [data-testid="node-breakpoint-badge"]',
          );
          return Boolean(el && el.getAttribute("data-paused") === "true");
        }, { timeout: 5_000 });

        const resumeBtn = page.locator('[data-testid="canvas-breakpoint-resume-btn"]').first();
        await resumeBtn.waitFor({ state: "visible", timeout: 5_000 });
        await resumeBtn.click();

        // Wait for live run completion first so we can diagnose banner-stuck vs run-stuck clearly
        let liveRunId: string | undefined;
        const findDeadline = Date.now() + 8_000;
        while (Date.now() < findDeadline && !liveRunId) {
          const list = await daemon.rpc<Array<{ runId: string }>>("run.list", {});
          const newest = (Array.isArray(list) ? list : []).find((r) => !beforeIds.has(r.runId));
          if (newest) liveRunId = newest.runId;
          else await new Promise((r) => setTimeout(r, 200));
        }
        assert.ok(liveRunId, "点击画布运行按钮应创建新的真实 live run");
        const liveFinalStatus = await waitForRunTerminal(daemon, liveRunId, 30_000);
        assert.ok(
          liveFinalStatus === "succeeded" || liveFinalStatus === "completed",
          `断点放行后 live run 应成功完成，实得 status=${liveFinalStatus}`,
        );

        // Verify breakpoint banner actually cleared after clicking Resume!
        await bpBanner.waitFor({ state: "hidden", timeout: 6_000 });

        // Clear breakpoint and verify on-node badge disappears cleanly
        await selectNodeViaSearch("Step Two Script");
        await bpBtn.click();
        await node2BpBadge.waitFor({ state: "hidden", timeout: 5_000 });
        notes.push(`onNodeBpBadge+liveBreakpointPauseResume=OK runId=${liveRunId} finalStatus=${liveFinalStatus}`);
      } finally {
        await selectNodeViaSearch("Step Two Script").catch(() => {});
        const isStillSet = await page
          .evaluate(() => {
            const b = (globalThis as Record<string, any>).document.querySelector('[data-testid="canvas-breakpoint-toggle-btn"]');
            return Boolean(b && b.className.includes("is-danger"));
          })
          .catch(() => false);
        if (isStillSet) await bpBtn.click().catch(() => {});
      }
    });

    await runSubtest("02.7 Snapshot, Versions/Branches & Bundle Export/Import roundtrip", async () => {
      const snap = await daemon.rpc<Record<string, unknown>>("graph.snapshot", {
        graphId,
        message: "Suite 02 verified snapshot",
        idempotencyKey: `g02-snap-${Date.now()}`,
      });
      assert.ok(snap && typeof snap === "object", "graph.snapshot 应成功返回快照结果");
      const versions = await daemon.rpc<unknown>("graph.versions", { graphId });
      assert.ok(versions, "graph.versions 应返回版本列表");
      const branches = await daemon.rpc<unknown>("branch.list", { graphId });
      assert.ok(branches, "branch.list 应返回分支列表");

      const exported = await daemon.rpc<Record<string, unknown>>("workspace.export_graph", {
        graphId,
        includePrefabs: true,
        redactSecrets: true,
        portable: true,
      });
      assert.ok(exported && typeof exported === "object", "workspace.export_graph 应返回完整导出的包体");
      const imported = await daemon.rpc<{ graphId?: string; id?: string; graph?: { id?: string } }>(
        "workspace.import_graph",
        {
          bundle: exported,
          graphId: "tb-g02-imported-roundtrip",
          name: "Imported Canvas Debugger Roundtrip",
        },
      );
      const importedId = imported.graphId ?? imported.id ?? imported.graph?.id;
      assert.equal(importedId, "tb-g02-imported-roundtrip", "workspace.import_graph 应完整往返导入新图");
      notes.push("snapshot+versions+branches+bundleRoundtrip=OK");
    });

    await runSubtest("02.8 F5 Hard Reload persistence & Watchdog zero violations", async () => {
      await watchdog!.reloadAndVerify("global-02-canvas-reload", async () => {
        await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 20_000 });
        const reloadedGroup = page.locator('[data-testid="canvas-annotation-group"]').first();
        await reloadedGroup.waitFor({ state: "visible", timeout: 10_000 });
        assert.equal(
          await reloadedGroup.locator("input.canvas-annot-title").first().inputValue(),
          editedGroupTitle,
          "F5 刷新后分组框标题必须持久化",
        );
        const reloadedSticky = page.locator('[data-testid="canvas-annotation-sticky"]').first();
        await reloadedSticky.waitFor({ state: "visible", timeout: 10_000 });
        assert.equal(
          await reloadedSticky.locator("input.canvas-annot-title").first().inputValue(),
          editedStickyTitle,
          "F5 刷新后便签标题必须持久化",
        );
        assert.equal(
          await reloadedSticky.locator("textarea.canvas-annot-body").first().inputValue(),
          editedStickyBody,
          "F5 刷新后便签正文必须持久化",
        );
      });
      await watchdog!.assertClean({ label: "global-02-canvas-final" });
      notes.push("f5ReloadAndWatchdog=OK");
    });

    t.diagnostic(`Suite 02 summary: ${notes.join(" | ")}`);
  },
);
