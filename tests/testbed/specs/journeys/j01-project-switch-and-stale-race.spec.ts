/**
 * Cycle 1 · Track T03 — L3 Journey 01：双项目隔离切换、真实在途写竞态（stale-save race）、非法路径报错与 F5 持久性验证。
 *
 * 验证链路：
 * 1. 使用 `seedDualProjectWorkspaces` 创建 2 个隔离临时项目目录（均含真实 `environment.md` 与 `README.md`）；
 * 2. 通过 `project.open` 注册 Project A（`shared-flow` + `proj-a-only`）与 Project B（`shared-flow` + `proj-b-only`），切回 A 并验证 RPC 严格隔离；
 * 3. 打开真实浏览器 + `PageWatchdog`，展开左侧工作区栏，断言浏览器 DOM 显示 `proj-a-only`；
 * 4. 真实 Stale-Save 竞态：使用 `page.route("**\/rpc")` + 确定性手动屏障（`lateWriteGate` / `releaseLateWrite`）
 *    精准阻塞 Project A 的写入请求，在写入可证明仍在途期间通过 `ProjectModal` 切换至 Project B，
 *    断言 `project.switch` 完成后 `writeFinishedFlag === false`，再手动释放屏障等待迟到写收敛后断言：
 *    - 浏览器 DOM 已刷新为 Project B 图清单（`proj-b-only` 可见、`proj-a-only` 消失）；
 *    - Project B 工作区未受 Project A 迟到写污染；
 * 5. 非法项目路径内联报错：在 `ProjectModal` 的「打开已有目录」表单输入不存在路径并提交，
 *    断言 `[data-testid="project-modal-error"]` 呈现清晰内联错误且无裸崩溃；
 * 6. TB-04 执行真实 `page.reload()`，断言 UI DOM 与 Daemon RPC 均停留在 Project B 且图清单隔离完好。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import type { Request as PwRequest } from "playwright-core";
import { seedDualProjectWorkspaces, seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

interface GraphListItem {
  id?: string;
  graphId?: string;
  name?: string;
}

interface ProjectListResult {
  activeProjectId?: string;
  activeWorkspaceDir?: string;
  projects?: Array<{ id?: string; projectId?: string; name: string; path: string }>;
}

function getProjId(p: { id?: string; projectId?: string }): string {
  return p.id ?? p.projectId ?? "";
}

function extractGraphIds(payload: unknown): string[] {
  const items: GraphListItem[] = Array.isArray(payload)
    ? (payload as GraphListItem[])
    : ((payload as { graphs?: GraphListItem[] } | null)?.graphs ?? []);
  return items.map((g) => g.id ?? g.graphId ?? "").filter(Boolean);
}

function normPath(p: string | undefined): string {
  return p ? resolve(p).toLowerCase().replace(/\\/g, "/") : "";
}

test(
  "L3 journeys/j01: dual project isolation, real stale-save race, invalid path error & UI reload persistence",
  { timeout: 120_000 },
  async (t) => {
    assert.ok(
      existsSync(`${DEFAULT_UI_DIST_DIR}/index.html`),
      `缺少已构建工作台产物：${DEFAULT_UI_DIST_DIR}/index.html`,
    );

    const startedAtIso = new Date().toISOString();
    const config = loadTestbedConfig({ runId: undefined });
    const dual = seedDualProjectWorkspaces("shared-flow");
    assert.ok(existsSync(join(dual.projectADir, "environment.md")), "Project A 应已生成 environment.md");
    assert.ok(existsSync(join(dual.projectBDir, "environment.md")), "Project B 应已生成 environment.md");

    const daemon = await startIsolatedDaemon({
      uiDistDir: DEFAULT_UI_DIST_DIR,
      workspaceDir: dual.projectADir,
    });
    let browserHandle: Awaited<ReturnType<typeof launchTestbedBrowser>> | undefined;
    let watchdog: PageWatchdog | undefined;
    let passed = false;
    const notes: string[] = [];

    t.after(async () => {
      let traces: string[] = [];
      try {
        if (!passed && browserHandle) {
          traces = await browserHandle.saveTraceOnFailure("j01-project-switch");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "journeys/j01-project-switch-and-stale-race",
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
        dual.cleanup();
      }
    });

    // 1. Open Project A & seed shared-flow + proj-a-only
    await daemon.rpc("project.open", { path: dual.projectADir, name: "TB Project Alpha" });
    await seedScriptOnlyGraph(daemon, { graphId: dual.sharedGraphId, name: "Alpha Shared Flow" });
    await seedScriptOnlyGraph(daemon, { graphId: "proj-a-only", name: "Alpha Exclusive Graph" });

    // 2. Open Project B & seed shared-flow + proj-b-only
    await daemon.rpc("project.open", { path: dual.projectBDir, name: "TB Project Beta" });
    await seedScriptOnlyGraph(daemon, { graphId: dual.sharedGraphId, name: "Beta Shared Flow" });
    await seedScriptOnlyGraph(daemon, { graphId: "proj-b-only", name: "Beta Exclusive Graph" });

    const projList = await daemon.rpc<ProjectListResult>("project.list", {});
    const projects = projList.projects ?? [];
    const projA = projects.find((p) => normPath(p.path) === normPath(dual.projectADir));
    const projB = projects.find((p) => normPath(p.path) === normPath(dual.projectBDir));
    assert.ok(projA && projB, `project.list 应同时包含 Project A 与 Project B，实际=${JSON.stringify(projects)}`);
    const projAId = getProjId(projA);
    const projBId = getProjId(projB);
    assert.ok(projAId && projBId, `项目 ID 不得为空: A=${projAId}, B=${projBId}`);
    notes.push(`projA=${projAId}, projB=${projBId}`);

    // 3. Verify RPC workspace.list_graphs isolation on switch B -> A
    const bGraphs = extractGraphIds(await daemon.rpc("workspace.list_graphs", {}));
    assert.ok(bGraphs.includes(dual.sharedGraphId), "Project B 应包含 shared-flow");
    assert.ok(bGraphs.includes("proj-b-only"), "Project B 应包含 proj-b-only");
    assert.ok(!bGraphs.includes("proj-a-only"), "Project B 不应泄露 proj-a-only");

    await daemon.rpc("project.switch", { projectId: projAId });
    const aGraphs = extractGraphIds(await daemon.rpc("workspace.list_graphs", {}));
    assert.ok(aGraphs.includes(dual.sharedGraphId), "Project A 应包含 shared-flow");
    assert.ok(aGraphs.includes("proj-a-only"), "Project A 应包含 proj-a-only");
    assert.ok(!aGraphs.includes("proj-b-only"), "Project A 不应泄露 proj-b-only");
    notes.push(`RPC graph isolation verified: A=[${aGraphs.join(",")}], B=[${bGraphs.join(",")}]`);

    // 4. Open real Chrome & open Left Workspace Sidebar so graph list & Project button are visible
    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForLoadState("networkidle").catch(() => {});

    // Expand Left Workspace Sidebar deterministically via left-rail-workspace
    const sidebarList = page.locator('[data-testid="sidebar-graph-list"]');
    if (!(await sidebarList.isVisible().catch(() => false))) {
      await watchdog.clickAndVerifyReaction(page.locator('[data-testid="left-rail-workspace"]').first(), {
        label: "j01-expand-left-workspace-sidebar",
        verify: async () => sidebarList.isVisible().catch(() => false),
      });
    }
    await page.locator('[data-testid="sidebar-graph-item-proj-a-only"]').waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await page.locator('[data-testid="sidebar-graph-item-proj-b-only"]').isVisible().catch(() => false),
      false,
      "处于 Project A 时浏览器 DOM 不应出现 proj-b-only",
    );

    // Open proj-a-only canvas so we can trigger a real Project A write (layout save)
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="sidebar-graph-item-proj-a-only"]').first(), {
      label: "j01-open-proj-a-canvas",
      timeoutMs: 10_000,
      verify: async () => page.locator('[data-testid="flow-node-n_script"]').first().isVisible().catch(() => false),
    });

    // 5. Real Stale-Save Race: deterministically hold Project A write behind a manual barrier while switching to Project B in UI
    let delayedOneWrite = false;
    let writeFinishedFlag = false;
    let heldReq: PwRequest | null = null;
    let resolveWriteStarted: (() => void) | undefined;
    let releaseLateWrite: (() => void) | undefined;
    let resolveWriteFinished: (() => void) | undefined;
    const writeStarted = new Promise<void>((r) => {
      resolveWriteStarted = r;
    });
    const lateWriteGate = new Promise<void>((r) => {
      releaseLateWrite = r;
    });
    const writeFinished = new Promise<void>((r) => {
      resolveWriteFinished = r;
    });

    const staleRouteHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]): Promise<void> => {
      const req = route.request();
      if (req.method() === "POST" && !delayedOneWrite) {
        try {
          const body = JSON.parse(req.postData() ?? "{}") as { method?: string };
          if (body.method === "graph.save_layout" || body.method === "graph.apply") {
            delayedOneWrite = true;
            heldReq = req;
            resolveWriteStarted?.();
            await lateWriteGate;
            try {
              await route.continue();
            } finally {
              writeFinishedFlag = true;
              resolveWriteFinished?.();
            }
            return;
          }
        } catch {
          /* non-JSON */
        }
      }
      await route.continue();
    };
    await page.route("**/rpc", staleRouteHandler);

    const projectModal = page.locator('[data-testid="project-modal"]');
    try {
      await watchdog.allowExpectedError(
        async () => {
          // Trigger a real Project A write by clicking Auto Layout on Canvas floating dock
          const autoLayoutBtn = page
            .locator('[data-testid="canvas-floating-dock"] button[aria-label*="排版"], [data-testid="canvas-floating-dock"] button[aria-label*="Auto Layout"]')
            .first();
          await autoLayoutBtn.waitFor({ state: "visible", timeout: 6_000 });
          await autoLayoutBtn.click();

          // Wait for the held Project A write to enter flight (fallback: collapse node to trigger layout save)
          const startedInTime = await Promise.race([
            writeStarted.then(() => true),
            new Promise<boolean>((r) => setTimeout(() => r(false), 2_000)),
          ]);
          if (!startedInTime) {
            const collapseBtn = page.locator('[data-testid="flow-node-collapse-n_script"]').first();
            await collapseBtn.click();
            await Promise.race([writeStarted, new Promise((r) => setTimeout(r, 2_000))]);
          }
          assert.equal(delayedOneWrite, true, "应成功拦截到 Project A 的在途写入 RPC（graph.save_layout / graph.apply）");

          // Immediately switch to Project B in UI while Project A's write is held at the deterministic barrier!
          const projectBtn = page.locator('[data-testid="topbar-project-btn"]').first();
          if (!(await projectBtn.isVisible().catch(() => false))) {
            await watchdog.clickAndVerifyReaction(page.locator('[data-testid="left-rail-workspace"]').first(), {
              label: "j01-open-sidebar-for-project-switch",
              verify: async () => projectBtn.isVisible().catch(() => false),
            });
          }
          await watchdog.clickAndVerifyReaction(projectBtn, {
            label: "j01-open-project-modal",
            verify: async () => projectModal.isVisible().catch(() => false),
          });
          const switchToBBtn = page.locator(`[data-testid="project-switch-${projBId}"]`).first();
          await switchToBBtn.waitFor({ state: "visible", timeout: 6_000 });
          await watchdog.clickAndVerifyReaction(switchToBBtn, {
            label: "j01-switch-to-project-b-during-inflight-write",
            expectRpcMethod: "project.switch",
            timeoutMs: 12_000,
            verify: async () => !(await projectModal.isVisible().catch(() => false)),
          });

          // Provably in-flight: Project A write MUST still be blocked AFTER project.switch completed!
          assert.equal(
            writeFinishedFlag,
            false,
            "project.switch 完成后，Project A 被拦截的写入请求必须仍处于在途阻塞状态（确定性竞态屏障）",
          );

          // Now release the barrier so the stale Project A write lands AFTER switching to Project B
          releaseLateWrite?.();
          await Promise.race([
            writeFinished,
            new Promise((_, rej) => setTimeout(() => rej(new Error("释放屏障后等待 Project A 迟到写落回超时")), 5_000)),
          ]);
          assert.equal(writeFinishedFlag, true, "释放屏障后 Project A 迟到写应已完成放行");
          // Deterministically wait for Chromium to receive the real daemon HTTP response (404/error) inside allowExpectedError
          await Promise.race([
            heldReq?.response().catch(() => null),
            new Promise((r) => setTimeout(r, 8_000)),
          ]);
          await page.waitForTimeout(120);
        },
        { match: /proj-a-only|graph\.save_layout|graph\.apply|not found|404/i },
      );
    } finally {
      releaseLateWrite?.();
      await page.unroute("**/rpc", staleRouteHandler).catch(() => {});
    }

    // Assert Browser DOM cleanly shows Project B's graph list (and NOT Project A's)
    if (!(await sidebarList.isVisible().catch(() => false))) {
      await watchdog.clickAndVerifyReaction(page.locator('[data-testid="left-rail-workspace"]').first(), {
        label: "j01-reopen-sidebar-after-switch",
        verify: async () => sidebarList.isVisible().catch(() => false),
      });
    }
    await page.locator('[data-testid="sidebar-graph-item-proj-b-only"]').waitFor({ state: "visible", timeout: 12_000 });
    assert.equal(
      await page.locator('[data-testid="sidebar-graph-item-proj-a-only"]').isVisible().catch(() => false),
      false,
      "切至 Project B 且 Project A 迟到写落回后，浏览器 DOM 不得回显 proj-a-only",
    );
    const bGraphsAfterRace = extractGraphIds(await daemon.rpc("workspace.list_graphs", {}));
    assert.ok(bGraphsAfterRace.includes("proj-b-only"), "竞态后 Project B 必须保留 proj-b-only");
    assert.ok(!bGraphsAfterRace.includes("proj-a-only"), "竞态后 Project B 不得被 Project A 迟到写污染");
    notes.push("stale-save race verified: late Project A write did not corrupt Project B UI or workspace");

    // 6. Invalid project path inline error inside ProjectModal
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="topbar-project-btn"]').first(), {
      label: "j01-open-project-modal-for-invalid-path",
      verify: async () => projectModal.isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(page.locator('[data-testid="project-mode-open"]').first(), {
      label: "j01-switch-to-open-folder-mode",
      verify: async () => page.locator('[data-testid="project-open-path"]').isVisible().catch(() => false),
    });
    await page.locator('[data-testid="project-open-path"]').fill("Z:/__calcite_nonexistent_testbed__/missing-ws");
    const createCheckbox = page.locator('[data-testid="project-open-create"]');
    if (await createCheckbox.isChecked()) {
      await createCheckbox.uncheck();
    }
    const modalError = page.locator('[data-testid="project-modal-error"]');
    await watchdog.allowExpectedError(
      async () => {
        await watchdog.clickAndVerifyReaction(page.locator('[data-testid="project-open-submit"]').first(), {
          label: "j01-submit-invalid-project-path",
          timeoutMs: 8_000,
          verify: async () => modalError.isVisible().catch(() => false),
        });
      },
      { match: /project\.open|400|404|不存在|not exist|does not exist|invalid|ENOENT/i, requireMatch: true },
    );
    const errText = (await modalError.innerText()).trim();
    assert.ok(errText.length > 0, "非法项目路径提交后 project-modal-error 应展示非空错误说明");
    notes.push(`invalid project path inline error verified: "${errText.slice(0, 80)}"`);

    await page.keyboard.press("Escape");
    await projectModal.waitFor({ state: "hidden", timeout: 5_000 });

    // 7. TB-04: F5 reload stays on Project B in BOTH UI DOM and Daemon RPC
    await watchdog.reloadAndVerify("j01-active-project-b-after-reload", async () => {
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
      if (!(await page.locator('[data-testid="sidebar-graph-list"]').isVisible().catch(() => false))) {
        await page.locator('[data-testid="left-rail-workspace"]').first().click();
      }
      await page.locator('[data-testid="sidebar-graph-item-proj-b-only"]').waitFor({ state: "visible", timeout: 15_000 });
      assert.equal(
        await page.locator('[data-testid="sidebar-graph-item-proj-a-only"]').isVisible().catch(() => false),
        false,
        "F5 硬刷新后浏览器 DOM 不应泄露 proj-a-only",
      );
      const afterList = await daemon.rpc<ProjectListResult>("project.list", {});
      assert.equal(
        afterList.activeProjectId,
        projBId,
        `F5 硬刷新后活跃项目应保持在 Project B (${projBId})，实际=${afterList.activeProjectId}`,
      );
      const afterGraphs = extractGraphIds(await daemon.rpc("workspace.list_graphs", {}));
      assert.ok(afterGraphs.includes("proj-b-only"), "刷新后 Daemon 应仍看到 proj-b-only");
      assert.ok(!afterGraphs.includes("proj-a-only"), "刷新后 Daemon 不得泄露 proj-a-only");
      notes.push(`post-reload activeProjectId=${afterList.activeProjectId}, graphs=[${afterGraphs.join(",")}]`);
    });

    await watchdog.assertClean({ label: "j01-final" });
    passed = true;
  },
);
