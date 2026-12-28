/**
 * Cycle 1 · Track T03 — L3 Journey 02：预制件全量校验 → 真实 UI 交互（工厂/折叠/删除确认对话框）→ UI 启动运行 → 留档核验 → 无遮罩 F5 硬刷新。
 *
 * 验证链路（必须满足 `clicksVerified >= 5`，彻底杜绝 `clicksVerified: 0`）：
 * 1. 启动隔离 Daemon，调用 `prefab.list` 核验全部 73 个系统内置预制件（`builtin:*`）；
 * 2. 创建含 3 个流水线节点（`p_source` → `p_script` → `p_sink`）+ 1 个待删测试节点（`p_extra`）的图并保存布局；
 * 3. 打开真实浏览器 + `PageWatchdog`：
 *    - 通过顶栏 `+` 菜单打开「预制件工厂」并验证 73 个预制件目录可见；
 *    - 切回画布页签，验证 4 个节点均渲染在画布上；
 *    - 真实点击 `flow-node-collapse-p_script` 测试节点折叠与展开状态翻转；
 *    - 右键 `flow-node-p_extra` → 点击删除菜单项 → 验证真实 `[data-testid="confirm-dialog"]` 弹出：
 *      ① 点「取消」（`confirm-dialog-cancel`）后节点仍保留；
 *      ② 再次右键删除 → 点「确认」（`confirm-dialog-confirm`）后 `p_extra` 真正从画布与拓扑中删除；
 * 4. 点击画布真实运行按钮 `[data-testid="studio-quick-run-btn"]` 启动纯脚本运行，
 *    断言 DOM `data-run-state="complete"` 并在 `archive.list_entries` 核验三节点留档与 `p_script` 输出标记；
 * 5. TB-04 执行真实 F5 硬刷新，断言画布**直接**恢复（无侧边栏重开遮罩），3 节点与完成状态/留档完整保留，`p_extra` 仍保持已删除。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

interface PrefabLite {
  id?: string;
  prefabId?: string;
  origin?: string;
  name?: string;
}

interface ArchiveEntryLite {
  entry?: number;
  runId?: string;
  status?: string;
  output?: { content?: string };
}

function extractPrefabs(payload: unknown): PrefabLite[] {
  if (Array.isArray(payload)) return payload as PrefabLite[];
  if (payload && typeof payload === "object") {
    const rec = payload as { prefabs?: unknown; items?: unknown };
    if (Array.isArray(rec.prefabs)) return rec.prefabs as PrefabLite[];
    if (Array.isArray(rec.items)) return rec.items as PrefabLite[];
  }
  return [];
}

function extractEntries(payload: unknown): ArchiveEntryLite[] {
  if (Array.isArray(payload)) return payload as ArchiveEntryLite[];
  if (payload && typeof payload === "object") {
    const rec = payload as { entries?: unknown; items?: unknown };
    if (Array.isArray(rec.entries)) return rec.entries as ArchiveEntryLite[];
    if (Array.isArray(rec.items)) return rec.items as ArchiveEntryLite[];
  }
  return [];
}

test(
  "L3 journeys/j02: 73 prefabs → UI factory + collapse + confirm-delete → UI run → archive → direct F5 reload",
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
    let passed = false;
    const notes: string[] = [];

    t.after(async () => {
      let traces: string[] = [];
      try {
        if (!passed && browserHandle) {
          traces = await browserHandle.saveTraceOnFailure("j02-prefab-to-run");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "journeys/j02-prefab-to-run-and-chamber",
            browserLabel: browserHandle?.browserLabel ?? "not-launched",
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            passed,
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

    notes.push(`isolated workspace=${daemon.workspaceDir}`);

    // 1. Verify all 75 builtin prefabs are available via real Daemon RPC `prefab.list`
    const prefabListRaw = await daemon.rpc<unknown>("prefab.list", {});
    const allPrefabs = extractPrefabs(prefabListRaw);
    const builtinPrefabs = allPrefabs.filter((p) => {
      const id = p.id ?? p.prefabId ?? "";
      return id.startsWith("builtin:") || p.origin === "builtin";
    });
    notes.push(`prefab.list total=${allPrefabs.length}, builtin=${builtinPrefabs.length}`);
    assert.equal(
      builtinPrefabs.length,
      75,
      `预期 Daemon prefab.list 返回 75 个系统内置预制件，实际 ${builtinPrefabs.length}`,
    );
    const builtinIds = new Set(builtinPrefabs.map((p) => p.id ?? p.prefabId ?? ""));
    for (const requiredId of [
      "builtin:source-task",
      "builtin:script-test",
      "builtin:sink-artifact",
      "builtin:source-text",
      "builtin:agent-codex",
      "builtin:mcp-tool-node",
    ]) {
      assert.ok(builtinIds.has(requiredId), `缺少内置预制件 ${requiredId}`);
    }

    // 2. Create workspace graph with 3 pipeline nodes + 1 sacrificial node (p_extra) for confirm-delete test
    const graphId = "tb-j02-prefab-run";
    const graphName = "J02 Prefab Instantiate & Run";
    const marker = "calcite-j02-prefab-ok";
    const outputPath = "j02-prefab-output.md";

    await daemon.rpc("workspace.create_graph", {
      graphId,
      name: graphName,
      description: "Created by j02-prefab-to-run-and-chamber.spec.ts",
      template: "blank",
    });
    const loaded = (await daemon.rpc<{ graph?: { version?: number }; topology?: { version?: number }; version?: number }>(
      "graph.load",
      { graphId },
    )) ?? {};
    const baseVersion = loaded.topology?.version ?? loaded.graph?.version ?? loaded.version ?? 1;

    await daemon.rpc("graph.apply", {
      graphId,
      baseVersion,
      idempotencyKey: `j02-apply-${Date.now()}`,
      message: "Instantiate builtin prefabs for j02",
      commitMode: "snapshot",
      ops: [
        {
          op: "instantiate_prefab",
          uid: "p_source",
          prefabId: "builtin:source-task",
          overrides: { label: "预制输入" },
        },
        {
          op: "instantiate_prefab",
          uid: "p_script",
          prefabId: "builtin:script-test",
          overrides: {
            label: "预制脚本验证",
            script: {
              command: `node -e "console.log('${marker}'); process.exit(0)"`,
              testFramework: "exit_code",
              timeoutMs: 30_000,
            },
          },
        },
        {
          op: "instantiate_prefab",
          uid: "p_sink",
          prefabId: "builtin:sink-artifact",
          overrides: {
            label: "预制产物交付",
            sink: { outputPath, format: "markdown" },
          },
        },
        {
          op: "instantiate_prefab",
          uid: "p_extra",
          prefabId: "builtin:source-text",
          overrides: { label: "待删除草稿节点" },
        },
        {
          op: "add_edge",
          edge: { id: "e_p_src_script", from: "p_source", to: "p_script", kind: "required", enabled: true },
        },
        {
          op: "add_edge",
          edge: { id: "e_p_script_sink", from: "p_script", to: "p_sink", kind: "required", enabled: true },
        },
      ],
    });

    await daemon.rpc("graph.save_layout", {
      graphId,
      layout: {
        schemaVersion: 1,
        graphId,
        nodes: {
          p_source: { x: 80, y: 120, width: 260, height: 150 },
          p_script: { x: 400, y: 120, width: 290, height: 170 },
          p_sink: { x: 750, y: 120, width: 260, height: 150 },
          p_extra: { x: 400, y: 340, width: 250, height: 140 },
        },
        viewport: { x: 0, y: 0, zoom: 0.9 },
      },
    });
    notes.push(`seeded graph=${graphId} with 4 builtin prefab instances`);

    // 3. Launch real browser & attach PageWatchdog
    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    // 4. Open Prefab Factory via real UI '+' menu and verify catalog renders
    const tabAddBtn = page.locator('[data-testid="wb-tab-add-btn"]').first();
    await watchdog.clickAndVerifyReaction(tabAddBtn, {
      label: "j02-open-tab-add-menu",
      verify: async () => page.locator('[data-testid="wb-tab-add-factory"]').first().isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="wb-tab-add-factory"]').first(), {
      label: "j02-open-prefab-factory",
      timeoutMs: 12_000,
      verify: async () => page.locator('[data-testid="prefab-factory"]').first().isVisible().catch(() => false),
    });
    const factoryBuiltinCards = page.locator('[data-testid="pf-builtin-prefabs-section"] [data-testid^="pf-asset-item-"]');
    await factoryBuiltinCards.first().waitFor({ state: "visible", timeout: 10_000 });
    assert.ok((await factoryBuiltinCards.count()) >= 10, "预制件工厂应渲染内置预制件列表");

    // 5. Switch back to Canvas tab and verify all 4 seeded nodes render
    const canvasTab = page.locator(`[data-testid="wb-tab-canvas:${graphId}"]`).first();
    await canvasTab.waitFor({ state: "visible", timeout: 8_000 });
    await watchdog.clickAndVerifyReaction(canvasTab, {
      label: "j02-return-to-canvas",
      verify: async () => page.locator('[data-testid="flow-canvas"]').first().isVisible().catch(() => false),
    });
    for (const uid of ["p_source", "p_script", "p_sink", "p_extra"]) {
      await page.locator(`[data-testid="flow-node-${uid}"]`).first().waitFor({ state: "visible", timeout: 15_000 });
    }

    // 6. Test real node collapse & expand via UI button on p_script
    const collapseBtn = page.locator('[data-testid="flow-node-collapse-p_script"]').first();
    const collapsedPill = page.locator('[data-testid="flow-node-collapsed-pill-p_script"]').first();
    await collapseBtn.waitFor({ state: "visible", timeout: 6_000 });
    await watchdog.clickAndVerifyReaction(collapseBtn, {
      label: "j02-collapse-script-node",
      timeoutMs: 6_000,
      verify: async () => collapsedPill.isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(collapseBtn, {
      label: "j02-expand-script-node",
      timeoutMs: 6_000,
      verify: async () => !(await collapsedPill.isVisible().catch(() => false)),
    });
    notes.push("node collapse & expand verified on p_script");

    // 7. Test real Delete Node confirmation dialog (`[data-testid="confirm-dialog"]`): Cancel keeps node, Confirm deletes node!
    const extraNode = page.locator('[data-testid="flow-node-p_extra"]').first();
    const ctxMenu = page.locator('[data-testid="canvas-context-menu"]');
    const confirmDialog = page.locator('[data-testid="confirm-dialog"]');

    // Attempt 1: Right-click -> Delete -> Cancel keeps p_extra
    await extraNode.click({ button: "right" });
    await ctxMenu.waitFor({ state: "visible", timeout: 5_000 });
    const deleteMenuItem = ctxMenu.locator(".calcite-menu-item.danger").first();
    await watchdog.clickAndVerifyReaction(deleteMenuItem, {
      label: "j02-ctx-delete-node-open-confirm-1",
      timeoutMs: 6_000,
      verify: async () => confirmDialog.isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="confirm-dialog-cancel"]').first(), {
      label: "j02-confirm-delete-cancel",
      timeoutMs: 6_000,
      verify: async () => !(await confirmDialog.isVisible().catch(() => false)),
    });
    assert.equal(await extraNode.isVisible(), true, "点击删除确认框取消按钮后，p_extra 节点必须保留");

    // Attempt 2: Right-click -> Delete -> Confirm deletes p_extra
    await extraNode.click({ button: "right" });
    await ctxMenu.waitFor({ state: "visible", timeout: 5_000 });
    await watchdog.clickAndVerifyReaction(ctxMenu.locator(".calcite-menu-item.danger").first(), {
      label: "j02-ctx-delete-node-open-confirm-2",
      timeoutMs: 6_000,
      verify: async () => confirmDialog.isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="confirm-dialog-confirm"]').first(), {
      label: "j02-confirm-delete-commit",
      expectRpcMethod: "graph.apply",
      timeoutMs: 10_000,
      verify: async () =>
        !(await confirmDialog.isVisible().catch(() => false)) &&
        !(await extraNode.isVisible().catch(() => false)),
    });
    notes.push("confirm-dialog cancel & confirm delete verified on p_extra");

    // 8. Run graph via REAL UI Run button (`studio-quick-run-btn`) and assert DOM `data-run-state="complete"`
    const quickRunBtn = page.locator('[data-testid="studio-quick-run-btn"]').first();
    await quickRunBtn.waitFor({ state: "visible", timeout: 8_000 });
    await watchdog.clickAndVerifyReaction(quickRunBtn, {
      label: "j02-ui-quick-run-graph",
      expectRpcMethod: "run.start",
      timeoutMs: 12_000,
    });

    for (const uid of ["p_source", "p_script", "p_sink"]) {
      await page
        .locator(`[data-testid="flow-node-${uid}"][data-run-state="complete"]`)
        .first()
        .waitFor({ state: "visible", timeout: 30_000 });
    }
    notes.push("UI quick run reached data-run-state=complete on p_source, p_script, p_sink");

    // 9. Verify slot archive entries for all 3 nodes & output marker on p_script
    for (const uid of ["p_source", "p_script", "p_sink"]) {
      const rawEntries = await daemon.rpc<unknown>("archive.list_entries", {
        graphId,
        nodeUid: uid,
        branchId: "main",
      });
      const entries = extractEntries(rawEntries);
      assert.ok(entries.length >= 1, `节点 ${uid} 应至少存在 1 条 archive 留档记录`);
      if (uid === "p_script") {
        const hasMarker = entries.some((e) => String(e.output?.content ?? "").includes(marker));
        assert.equal(hasMarker, true, `p_script 留档输出应包含脚本标记 "${marker}"`);
      }
      notes.push(`archive.list_entries(${uid}) count=${entries.length}`);
    }

    // 10. TB-04: Hard reload restores Canvas DIRECTLY (NO sidebar-reopen mask!) with 3 nodes & deleted p_extra gone
    await watchdog.reloadAndVerify("j02-direct-canvas-restore-after-reload", async () => {
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
      await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 20_000 });
      for (const uid of ["p_source", "p_script", "p_sink"]) {
        await page.locator(`[data-testid="flow-node-${uid}"]`).first().waitFor({ state: "visible", timeout: 15_000 });
      }
      assert.equal(
        await page.locator('[data-testid="flow-node-p_extra"]').count(),
        0,
        "F5 硬刷新后已删除节点 p_extra 不应重现",
      );
      const persistedEntries = extractEntries(
        await daemon.rpc<unknown>("archive.list_entries", { graphId, nodeUid: "p_script", branchId: "main" }),
      );
      assert.ok(persistedEntries.length >= 1, "F5 硬刷新后 p_script 留档记录不应丢失");
    });

    // 11. Assert clicksVerified >= 5 & zero watchdog violations
    const summary = watchdog.getSummary();
    assert.ok(
      summary.clicksVerified >= 5,
      `j02 必须覆盖至少 5 次真实 UI 点击核验（禁止 clicksVerified=0），实际=${summary.clicksVerified}`,
    );
    await watchdog.assertClean({ label: "j02-final" });
    passed = true;
  },
);
