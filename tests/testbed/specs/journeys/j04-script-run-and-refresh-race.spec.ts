/**
 * Cycle 1 · Track T03 — L3 Journey 04：零模型纯脚本双运行 + 真实 `run.view` 手动刷新竞态 + 底栏 History DOM 强断言 + F5 持久化验证。
 *
 * 验证链路：
 * 1. 启动隔离 Daemon（临时 --workspace 与 --agent-dir，零 LLM Key），注入纯脚本图 `tb-j04-script-run`；
 * 2. 连续执行 2 次不同产物的真实纯脚本运行：
 *    - R1：目标 `"J04-RUN-ALPHA-GOAL"`，产物 `j04-r1-artifact.md`；
 *    - 通过 `patch_node_overrides` 变更输出路径后执行 R2：目标 `"J04-RUN-BETA-GOAL"`，产物 `j04-r2-artifact.md`；
 * 3. 打开真实浏览器 + `PageWatchdog`，真实点击 `[data-testid="bottom-dock-toggle-btn"]` 展开 `GlobalBottomDock`；
 * 4. 点击 `console-tab-history`，**强断言** History DOM 真实呈现 `run1Id` 与 `run2Id`（`td[title="${runId}"]` 可见且目标文本匹配，绝不日志敷衍！）；
 * 5. 真实 `page.route("**\/rpc")` 确定性手动屏障（`lateR1Gate` / `releaseLateR1`）手动刷新竞态：
 *    - 切至 `console-tab-artifacts`，通过 `artifact-run-select` 选中 R1 并确认 `j04-r1-artifact.md` 加载完成；
 *    - 使用手动屏障阻塞下一次 `run.view(runId === R1)`，放行 R2；
 *    - 点击「刷新」按钮等待 R1 进在途后，在下拉框切至 R2 并验证 `j04-r2-artifact.md` 已渲染且 `r1FinishedFlag === false`（可证明乱序！）；
 *    - 释放屏障等待迟到的 R1 响应落回后，强断言 UI 仍停留在 R2（迟到 R1 绝不覆盖 R2！）；
 * 6. TB-03 双击重入防护：拦截 `run.start` 注入 250ms 延迟，调用 `watchdog.doubleClickReentryGuard` 验证双击 `studio-quick-run-btn` 仅发出恰好 1 次 `run.start`；
 * 7. TB-04 执行真实 F5 硬刷新，断言 History DOM 与 Daemon `run.list` / `run.view` 均持久保留运行记录。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

interface RunViewLite {
  runId?: string;
  id?: string;
  graphId?: string;
  status?: string;
  error?: unknown;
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

function extractRuns(payload: unknown): RunViewLite[] {
  if (Array.isArray(payload)) return payload as RunViewLite[];
  if (payload && typeof payload === "object") {
    const rec = payload as { runs?: unknown; items?: unknown };
    if (Array.isArray(rec.runs)) return rec.runs as RunViewLite[];
    if (Array.isArray(rec.items)) return rec.items as RunViewLite[];
  }
  return [];
}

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
    if (TERMINAL_STATUSES.has(status)) {
      return lastView;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`等待运行 ${runId} 终态超时（${timeoutMs}ms），最后状态：${JSON.stringify(lastView)}`);
}

test(
  "L3 journeys/j04: model-free dual script runs, real run.view manual-refresh race, History DOM assertion & F5 reload",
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
          traces = await browserHandle.saveTraceOnFailure("j04-refresh-race");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "journeys/j04-script-run-and-refresh-race",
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

    // 1. Seed pure script graph & execute Run R1 (artifact: j04-r1-artifact.md)
    const seeded = await seedScriptOnlyGraph(daemon, {
      graphId: "tb-j04-script-run",
      name: "J04 Model-Free Script Run",
      scriptCommand: `node -e "console.log('calcite-j04-r1-ok'); process.exit(0)"`,
      outputPath: "j04-r1-artifact.md",
    });
    notes.push(`isolated workspace=${daemon.workspaceDir}`);

    const goal1 = "J04-RUN-ALPHA-GOAL";
    const started1 = await daemon.rpc<{ runId: string }>("run.start", {
      graphId: seeded.graphId,
      branchId: "main",
      target: { mode: "full" },
      goal: { text: goal1, source: "user_supplied" },
      budget: { maxUsd: 1 },
    });
    assert.ok(started1?.runId, "R1 run.start 应返回有效 runId");
    const run1Id = started1.runId;
    const finalView1 = await waitForRunCompletion(daemon, run1Id, 30_000);
    assert.ok(
      SUCCESS_STATUSES.has(String(finalView1.status ?? "").toLowerCase()),
      `R1 纯脚本运行应成功结束，实际=${JSON.stringify(finalView1)}`,
    );

    // 2. Patch sink outputPath & script marker, then execute Run R2 (artifact: j04-r2-artifact.md)
    const loaded = (await daemon.rpc<{ graph?: { version?: number }; topology?: { version?: number }; version?: number }>(
      "graph.load",
      { graphId: seeded.graphId },
    )) ?? {};
    const curVersion = loaded.topology?.version ?? loaded.graph?.version ?? loaded.version ?? seeded.version;
    await daemon.rpc("graph.apply", {
      graphId: seeded.graphId,
      baseVersion: curVersion,
      idempotencyKey: `j04-patch-r2-${Date.now()}`,
      message: "Switch output path for R2 race test",
      commitMode: "snapshot",
      ops: [
        {
          op: "patch_node_overrides",
          uid: "n_script",
          patch: {
            script: {
              command: `node -e "console.log('calcite-j04-r2-ok'); process.exit(0)"`,
              testFramework: "exit_code",
              timeoutMs: 30_000,
            },
          },
        },
        {
          op: "patch_node_overrides",
          uid: "n_sink",
          patch: {
            sink: { outputPath: "j04-r2-artifact.md", format: "markdown" },
          },
        },
      ],
    });

    const goal2 = "J04-RUN-BETA-GOAL";
    const started2 = await daemon.rpc<{ runId: string }>("run.start", {
      graphId: seeded.graphId,
      branchId: "main",
      target: { mode: "full" },
      goal: { text: goal2, source: "user_supplied" },
      budget: { maxUsd: 1 },
    });
    assert.ok(started2?.runId, "R2 run.start 应返回有效 runId");
    const run2Id = started2.runId;
    const finalView2 = await waitForRunCompletion(daemon, run2Id, 30_000);
    assert.ok(
      SUCCESS_STATUSES.has(String(finalView2.status ?? "").toLowerCase()),
      `R2 纯脚本运行应成功结束，实际=${JSON.stringify(finalView2)}`,
    );
    notes.push(`completed R1=${run1Id} & R2=${run2Id}`);

    // 3. Open real Chrome & expand GlobalBottomDock via real UI click
    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    const toggleBtn = page.locator('[data-testid="bottom-dock-toggle-btn"]').first();
    await toggleBtn.waitFor({ state: "visible", timeout: 10_000 });
    if ((await toggleBtn.getAttribute("aria-expanded")) !== "true") {
      await watchdog.clickAndVerifyReaction(toggleBtn, {
        label: "j04-expand-bottom-dock",
        verify: async () => (await toggleBtn.getAttribute("aria-expanded")) === "true",
      });
    }
    assert.equal(await toggleBtn.getAttribute("aria-expanded"), "true", "GlobalBottomDock 应已展开");

    // 4. Open History tab and ASSERT both run1Id & run2Id appear in History DOM!
    const historyTab = page.locator('[data-testid="console-tab-history"]').first();
    await historyTab.waitFor({ state: "visible", timeout: 8_000 });
    await watchdog.clickAndVerifyReaction(historyTab, {
      label: "j04-open-console-history",
      timeoutMs: 8_000,
      verify: async () => page.locator('[data-testid="console-pane-history"]').first().isVisible().catch(() => false),
    });

    const historyPane = page.locator('[data-testid="console-pane-history"]');
    await historyPane.locator(`td[title="${run1Id}"]`).first().waitFor({ state: "visible", timeout: 10_000 });
    await historyPane.locator(`td[title="${run2Id}"]`).first().waitFor({ state: "visible", timeout: 10_000 });
    const historyDomCheck = await historyPane.evaluate(
      (el: any, ids: { r1: string; r2: string; g1: string; g2: string }) => {
        const text = String(el.innerText ?? "");
        const hasR1Cell = Boolean(el.querySelector(`td[title="${ids.r1}"]`));
        const hasR2Cell = Boolean(el.querySelector(`td[title="${ids.r2}"]`));
        return {
          hasR1Cell,
          hasR2Cell,
          hasGoal1: text.includes(ids.g1),
          hasGoal2: text.includes(ids.g2),
        };
      },
      { r1: run1Id, r2: run2Id, g1: goal1, g2: goal2 },
    );
    assert.equal(historyDomCheck.hasR1Cell, true, `History DOM 必须包含 run1Id (${run1Id})`);
    assert.equal(historyDomCheck.hasR2Cell, true, `History DOM 必须包含 run2Id (${run2Id})`);
    assert.equal(historyDomCheck.hasGoal1, true, `History DOM 必须展示 R1 目标 "${goal1}"`);
    assert.equal(historyDomCheck.hasGoal2, true, `History DOM 必须展示 R2 目标 "${goal2}"`);
    notes.push("history DOM contains run1Id & run2Id === true");

    // 5. Real `page.route` delayed `run.view` manual-refresh race on Artifacts tab!
    const artifactsTab = page.locator('[data-testid="console-tab-artifacts"]').first();
    await watchdog.clickAndVerifyReaction(artifactsTab, {
      label: "j04-open-console-artifacts",
      timeoutMs: 8_000,
      verify: async () => page.locator('[data-testid="artifacts-explorer"]').first().isVisible().catch(() => false),
    });

    const runSelect = page.locator('[data-testid="artifact-run-select"]').first();
    const artifactList = page.locator('[data-testid="artifact-file-list"]').first();
    await runSelect.waitFor({ state: "visible", timeout: 8_000 });

    // Select R1 first and wait for R1's artifact filename (`j04-r1-artifact.md`) to load
    await runSelect.click();
    await page.locator(`[data-option-value="${run1Id}"]`).first().click();
    await page.waitForFunction(
      () => {
        const g = globalThis as Record<string, any>;
        const el = g.document.querySelector('[data-testid="artifact-file-list"]');
        return Boolean(el && String(el.innerText ?? "").includes("j04-r1-artifact.md"));
      },
      undefined,
      { timeout: 10_000 },
    );

    // Install route interceptor holding the NEXT `run.view` for R1 behind a deterministic barrier while passing R2 immediately
    let delayedR1Hit = false;
    let r1FinishedFlag = false;
    let resolveR1Started: (() => void) | undefined;
    let releaseLateR1: (() => void) | undefined;
    let resolveR1Finished: (() => void) | undefined;
    const r1Started = new Promise<void>((r) => {
      resolveR1Started = r;
    });
    const lateR1Gate = new Promise<void>((r) => {
      releaseLateR1 = r;
    });
    const r1Finished = new Promise<void>((r) => {
      resolveR1Finished = r;
    });

    const raceRouteHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]): Promise<void> => {
      const req = route.request();
      if (req.method() === "POST" && !delayedR1Hit) {
        try {
          const body = JSON.parse(req.postData() ?? "{}") as { method?: string; params?: { runId?: string } };
          if (body.method === "run.view" && body.params?.runId === run1Id) {
            delayedR1Hit = true;
            resolveR1Started?.();
            await lateR1Gate;
            try {
              await route.continue();
            } finally {
              r1FinishedFlag = true;
              resolveR1Finished?.();
            }
            return;
          }
        } catch {
          /* ignore */
        }
      }
      await route.continue();
    };
    await page.route("**/rpc", raceRouteHandler);

    try {
      // Click manual Refresh on R1 (starts held R1 `run.view`), wait deterministically for it to enter flight!
      const refreshBtn = page
        .locator('[data-testid="artifacts-explorer"] button')
        .filter({ hasText: /刷新|Refresh/i })
        .first();
      await refreshBtn.waitFor({ state: "visible", timeout: 5_000 });
      await refreshBtn.click();
      await Promise.race([
        r1Started,
        new Promise((_, rej) => setTimeout(() => rej(new Error("等待 R1 手动刷新 run.view 进入在途超时")), 5_000)),
      ]);
      assert.equal(delayedR1Hit, true, "应成功触发并阻塞 R1 的手动刷新 run.view 请求");

      // Switch selector to R2 while R1 is held at the barrier
      await runSelect.click();
      await page.locator(`[data-option-value="${run2Id}"]`).first().click();

      // Wait for R2 artifact (`j04-r2-artifact.md`) to render in DOM
      await page.waitForFunction(
        () => {
          const g = globalThis as Record<string, any>;
          const el = g.document.querySelector('[data-testid="artifact-file-list"]');
          return Boolean(el && String(el.innerText ?? "").includes("j04-r2-artifact.md"));
        },
        undefined,
        { timeout: 10_000 },
      );

      // Provably out-of-order: R2 already rendered while R1 is STILL blocked at the barrier!
      assert.equal(
        r1FinishedFlag,
        false,
        "R2 产物已渲染时，迟到的 R1 run.view 必须仍未放行（确定性乱序屏障）",
      );

      // Release the barrier so late R1 finishes AFTER R2 rendered, then settle and assert R2 was NEVER overwritten!
      releaseLateR1?.();
      await Promise.race([
        r1Finished,
        new Promise((_, rej) => setTimeout(() => rej(new Error("释放屏障后等待迟到 R1 run.view 完成超时")), 5_000)),
      ]);
      assert.equal(r1FinishedFlag, true, "释放屏障后迟到的 R1 run.view 应已完成放行");
      await page.waitForTimeout(300);

      const artifactListTextAfterLateR1 = await artifactList.innerText();
      assert.ok(
        artifactListTextAfterLateR1.includes("j04-r2-artifact.md"),
        `迟到的 R1 run.view 响应绝不可覆盖当前选中的 R2 产物视图，实际文本：${artifactListTextAfterLateR1}`,
      );
      assert.ok(
        !artifactListTextAfterLateR1.includes("j04-r1-artifact.md"),
        `迟到的 R1 产物不应渗入 R2 视图，实际文本：${artifactListTextAfterLateR1}`,
      );
    } finally {
      releaseLateR1?.();
      await page.unroute("**/rpc", raceRouteHandler).catch(() => {});
    }
    notes.push("manual-refresh run.view deterministic barrier race verified: late R1 response did not overwrite R2 in UI");

    // 5b. TB-03 doubleClickReentryGuard on studio-quick-run-btn (verifies strictly 1 `run.start` fires on rapid double-click)
    if ((await toggleBtn.getAttribute("aria-expanded")) === "true") {
      await watchdog.clickAndVerifyReaction(toggleBtn, {
        label: "j04-collapse-bottom-dock-for-quick-run-guard",
        verify: async () => (await toggleBtn.getAttribute("aria-expanded")) === "false",
      });
    }
    const quickRunBtn = page.locator('[data-testid="studio-quick-run-btn"]').first();
    await quickRunBtn.waitFor({ state: "visible", timeout: 8_000 });
    let runStartRpcCount = 0;
    const runStartDelayRoute = async (route: Parameters<Parameters<typeof page.route>[1]>[0]): Promise<void> => {
      const req = route.request();
      if (req.method() === "POST") {
        try {
          const body = JSON.parse(req.postData() ?? "{}") as { method?: string };
          if (body.method === "run.start") {
            runStartRpcCount++;
            await new Promise((r) => setTimeout(r, 250));
          }
        } catch {
          /* ignore */
        }
      }
      await route.continue();
    };
    await page.route("**/rpc", runStartDelayRoute);
    try {
      await watchdog.doubleClickReentryGuard(quickRunBtn, {
        label: "j04-studio-quick-run-reentry-guard",
        countWrites: () => runStartRpcCount,
        maxWrites: 1,
        settleMs: 500,
        expectDisabledDuringFlight: true,
      });
    } finally {
      await page.unroute("**/rpc", runStartDelayRoute).catch(() => {});
    }
    assert.equal(runStartRpcCount, 1, `双击画布快速运行按钮必须触发恰好 1 次 run.start，实际=${runStartRpcCount}`);

    // Wait for the UI-triggered run (R3) to register in run.list (bounded poll prevents --concurrency=4 race)
    let triggeredRunId: string | undefined;
    const listDeadline = Date.now() + 5_000;
    while (Date.now() < listDeadline) {
      const runsAfterQuickRun = extractRuns(await daemon.rpc<unknown>("run.list", {}));
      const triggeredRun = runsAfterQuickRun.find((r) => {
        const id = r.runId ?? r.id;
        return Boolean(id && id !== run1Id && id !== run2Id);
      });
      triggeredRunId = triggeredRun?.runId ?? triggeredRun?.id;
      if (triggeredRunId) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(triggeredRunId, "双击 studio-quick-run-btn 应创建 1 条新的真实运行记录");
    const finalView3 = await waitForRunCompletion(daemon, triggeredRunId, 30_000);
    assert.ok(
      SUCCESS_STATUSES.has(String(finalView3.status ?? "").toLowerCase()),
      `UI 触发的 R3 纯脚本运行应成功结束，实际=${JSON.stringify(finalView3)}`,
    );
    notes.push(`studio-quick-run-btn doubleClickReentryGuard verified: run.start count=1, runId=${triggeredRunId}`);

    // 6. TB-04: Real hard reload & verify run history persists in UI DOM and Daemon RPC
    await watchdog.reloadAndVerify("j04-run-persistence-after-reload", async () => {
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
      const dockToggleAfter = page.locator('[data-testid="bottom-dock-toggle-btn"]').first();
      await dockToggleAfter.waitFor({ state: "visible", timeout: 10_000 });
      if ((await dockToggleAfter.getAttribute("aria-expanded")) !== "true") {
        await dockToggleAfter.click();
      }
      await page.locator('[data-testid="console-tab-history"]').first().click();
      await page.locator(`[data-testid="console-pane-history"] td[title="${run2Id}"]`).first().waitFor({
        state: "visible",
        timeout: 12_000,
      });

      const listRes = await daemon.rpc<unknown>("run.list", {});
      const runs = extractRuns(listRes);
      assert.ok(runs.some((r) => (r.runId ?? r.id) === run1Id), `F5 硬刷新后 run.list 未保留 ${run1Id}`);
      assert.ok(runs.some((r) => (r.runId ?? r.id) === run2Id), `F5 硬刷新后 run.list 未保留 ${run2Id}`);
      const persistedView = await daemon.rpc<RunViewLite>("run.view", { runId: run2Id });
      assert.ok(
        SUCCESS_STATUSES.has(String(persistedView?.status ?? "").toLowerCase()),
        `F5 硬刷新后 run.view(${run2Id}) 状态异常`,
      );
      notes.push(`post-reload verified: run.list count=${runs.length}, History DOM shows ${run2Id}`);
    });

    await watchdog.assertClean({ label: "j04-final" });
    passed = true;
  },
);
