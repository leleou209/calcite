/**
 * Stage 0B / D-29 · Cycle 1 T03 全栈 L3 最小冒烟测试（真实隔离 Daemon + 真实无头浏览器，零死选择器）。
 *
 * 验证链路：
 * 1. 拉起真实隔离 Daemon（临时 --workspace 与 --agent-dir，零碰宿主机 ~/.calcite/agent）；
 * 2. 通过真实 RPC 注入零 LLM 依赖的纯脚本图（source → script → sink）；
 * 3. 启动本机真实 Chrome/Edge 打开工作台 `uiUrl`（一次性 bootstrap nonce 换 Token）并开启 Playwright Tracing；
 * 4. 常驻 PageWatchdog（TB-01 / TB-02）验证零白屏、零 ErrorBoundary、零未捕获异常、零裸错误串；
 * 5. TB-03 真实点击可见交互控件：打开 `+` 菜单 → 打开设置页签 → 打开数据知识库页签 → 切回画布页签 →
 *    点击画布真实 `studio-quick-run-btn` 启动纯脚本图运行并在 UI DOM 中断言节点完成态 (`data-run-state="complete"`)；
 * 6. TB-04 执行真实 `page.reload()` 并核验工作台顶栏、画布与节点在 UI DOM 及 Daemon 中均完整恢复；
 * 7. TB-05 在 1440×900 与 1200×800 下执行严格阻断几何审计（`throwOnIssues: true`）；
 * 8. 写入汇总报告（失败时落盘 Playwright `.trace.zip`）并完整清理临时目录与进程。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { auditViewportGeometry, type GeometryAuditReport } from "../../harness/geometry-audit.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

test("L3 baseline smoke: isolated Daemon + real UI clicks + UI script run + F5 reload + blocking TB-05", { timeout: 90_000 }, async (t) => {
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
        traces = await browserHandle.saveTraceOnFailure("smoke-00-baseline");
      }
      if (watchdog) {
        writeReleaseGateSummary({
          runId: config.runId,
          runOutputDir: config.runOutputDir,
          suite: "smoke/00-baseline-smoke",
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

  // 1. Daemon 健康检查与临时目录隔离验证
  const health = await daemon.health();
  assert.equal(health.ok, true);
  notes.push(`isolated workspace=${daemon.workspaceDir}`);
  notes.push(`isolated agentDir=${daemon.agentDir}`);

  // 2. 通过真实 RPC 创建纯脚本图（零 LLM Key）
  const seeded = await seedScriptOnlyGraph(daemon, {
    graphId: "tb-baseline-smoke",
    name: "Baseline Smoke Script Graph",
  });
  const listed = await daemon.rpc<{ graphs?: Array<{ id?: string; graphId?: string }> }>("workspace.list_graphs", {});
  const graphItems = Array.isArray(listed) ? listed : (listed.graphs ?? []);
  assert.ok(
    graphItems.some((g) => (g.id ?? g.graphId) === seeded.graphId),
    `workspace.list_graphs 未包含 seeded 图 ${seeded.graphId}`,
  );
  notes.push(`seeded graph=${seeded.graphId} v${seeded.version}`);

  // 3. 启动真实无头 Chrome / Edge 并挂载 PageWatchdog
  browserHandle = await launchTestbedBrowser(config);
  notes.push(`browser=${browserHandle.browserLabel}`);
  const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
  watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

  // 4. 打开隔离 Daemon 引导 URL（一次性 bootstrap nonce 换 Token）
  await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
  const topbar = page.locator('[data-testid="app-topbar"]');
  await topbar.waitFor({ state: "visible", timeout: 20_000 });
  await page.waitForLoadState("networkidle").catch(() => {});

  const testIdCount = await page.locator("[data-testid]").count();
  assert.ok(testIdCount > 0, "工作台未渲染任何 data-testid 控件");
  const bodyInitial = await page.evaluate(() => String((globalThis as Record<string, any>).document.body?.innerText ?? "").trim());
  assert.ok(bodyInitial.length > 0, "工作台 body 文本为空（疑似白屏）");
  notes.push(`initial data-testid count=${testIdCount}`);

  // 确认画布与 seeded 节点已渲染
  const flowCanvas = page.locator('[data-testid="flow-canvas"]').first();
  await flowCanvas.waitFor({ state: "visible", timeout: 15_000 });
  await page.locator(`[data-testid="flow-node-${seeded.nodeUids.script}"]`).first().waitFor({ state: "visible", timeout: 15_000 });

  // 5. TB-03：真实点击顶栏 `+` 菜单 → 打开设置 → 打开数据知识库 → 切回画布
  const tabAddBtn = page.locator('[data-testid="wb-tab-add-btn"]').first();
  await tabAddBtn.waitFor({ state: "visible", timeout: 8_000 });

  await watchdog.clickAndVerifyReaction(tabAddBtn, {
    label: "open-add-menu-for-settings",
    verify: async () => page.locator('[data-testid="wb-tab-add-settings"]').first().isVisible().catch(() => false),
  });
  await watchdog.clickAndVerifyReaction(page.locator('[data-testid="wb-tab-add-settings"]').first(), {
    label: "open-settings-tab",
    timeoutMs: 10_000,
    verify: async () => page.locator('[data-testid="settings-tab-models"]').first().isVisible().catch(() => false),
  });

  await watchdog.clickAndVerifyReaction(tabAddBtn, {
    label: "open-add-menu-for-dkh",
    verify: async () => page.locator('[data-testid="wb-tab-add-data-knowledge"]').first().isVisible().catch(() => false),
  });
  await watchdog.clickAndVerifyReaction(page.locator('[data-testid="wb-tab-add-data-knowledge"]').first(), {
    label: "open-data-knowledge-tab",
    timeoutMs: 10_000,
    verify: async () => page.locator('[data-testid="data-knowledge-hub"]').first().isVisible().catch(() => false),
  });

  const canvasTab = page.locator(`[data-testid="wb-tab-canvas:${seeded.graphId}"]`).first();
  await canvasTab.waitFor({ state: "visible", timeout: 8_000 });
  await watchdog.clickAndVerifyReaction(canvasTab, {
    label: "return-to-canvas-tab",
    timeoutMs: 8_000,
    verify: async () =>
      (await canvasTab.getAttribute("aria-selected")) === "true" &&
      (await flowCanvas.isVisible().catch(() => false)),
  });

  // 6. 通过画布真实运行按钮 `studio-quick-run-btn` 执行纯脚本图并验证 UI DOM 完成态
  const quickRunBtn = page.locator('[data-testid="studio-quick-run-btn"]').first();
  await quickRunBtn.waitFor({ state: "visible", timeout: 8_000 });
  await watchdog.clickAndVerifyReaction(quickRunBtn, {
    label: "canvas-quick-run-script-graph",
    expectRpcMethod: "run.start",
    timeoutMs: 12_000,
  });

  await page
    .locator(`[data-testid="flow-node-${seeded.nodeUids.script}"][data-run-state="complete"]`)
    .first()
    .waitFor({ state: "visible", timeout: 30_000 });
  await page
    .locator(`[data-testid="flow-node-${seeded.nodeUids.sink}"][data-run-state="complete"]`)
    .first()
    .waitFor({ state: "visible", timeout: 30_000 });
  notes.push("real UI studio-quick-run-btn completed with DOM data-run-state=complete on n_script & n_sink");

  // 7. TB-04：执行真实 F5 硬刷新并核验工作台画布与节点在 UI DOM 中直接恢复 + Daemon 持久保留
  await watchdog.reloadAndVerify("workbench-after-seed-and-run", async () => {
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 20_000 });
    await page.locator(`[data-testid="flow-node-${seeded.nodeUids.script}"]`).first().waitFor({ state: "visible", timeout: 15_000 });
    await page.locator(`[data-testid="flow-node-${seeded.nodeUids.sink}"]`).first().waitFor({ state: "visible", timeout: 15_000 });
    const persisted = await daemon.rpc<{ graphs?: Array<{ id?: string; graphId?: string }> }>("workspace.list_graphs", {});
    const items = Array.isArray(persisted) ? persisted : (persisted.graphs ?? []);
    assert.ok(
      items.some((g) => (g.id ?? g.graphId) === seeded.graphId),
      "F5 硬刷新后 seeded 图未从 Daemon 持久化列表恢复",
    );
  });

  // 8. TB-05：严格阻断多视口几何与遮挡审计（1440×900 & 1200×800）
  geometry = await auditViewportGeometry(
    page,
    [
      { width: 1440, height: 900, label: "desktop-1440" },
      { width: 1200, height: 800, label: "laptop-1200" },
    ],
    { throwOnIssues: true },
  );
  for (const r of geometry.results) {
    notes.push(
      `TB-05 ${r.viewport}: scroll=${r.scrollWidth}/${r.clientWidth}, topbar=${r.topbarScrollWidth ?? "n/a"}/${
        r.topbarClientWidth ?? "n/a"
      }, buttons=${r.buttonsChecked}, images=${r.imagesChecked}, issues=${r.issues.length}`,
    );
  }

  // 9. TB-01 / TB-02 终审零静默异常
  assert.ok(watchdog.getSummary().clicksVerified >= 6, `预期至少完成 6 次真实点击核验，实际 ${watchdog.getSummary().clicksVerified}`);
  await watchdog.assertClean({ label: "baseline-smoke-final" });
  passed = true;
});
