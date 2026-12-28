/**
 * Global Testbed · Suite 05 — Global High-Pressure Stress, Concurrency, Large Files,
 * External Disk Conflict, Fault Injection, Pillar Isolation & Memory/Leak Audit.
 *
 * Subtests:
 * 05.1 Backend HTTP/RPC/FS Concurrency Storm (60 parallel mixed writes/reads/LSP/Search/Git/RPC) + Fault Probes;
 * 05.2 50-Node Large Graph Canvas Render & Search Stress (exact render ms telemetry);
 * 05.3 External Disk Conflict Stress (clean external edit -> auto-reload; dirty external edit ->
 *      `ide-disk-conflict-banner` -> Keep Mine -> 2nd external edit -> Reload Disk);
 * 05.4 Frontend Fault Injection & PillarErrorBoundary Isolation (zero white-screen, zero raw ENOENT/TypeError/[object Object]);
 * 05.5 Large-File Browser Guards (3 MB minified JS + 400 KB MD + 40,000-line log);
 * 05.6 15-Tab Rapid Editor Workbench Storm + Pin + Close-Others + Close-All;
 * 05.7 Heap Delta Audit, Watchdog Zero Violations & Zero Leaked Processes.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Locator, Page } from "playwright-core";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
}

function isPidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function dismissQuickStartIfVisible(page: Page): Promise<void> {
  const guide = page.locator('[data-testid="quick-start-guide"]');
  if (await guide.waitFor({ state: "visible", timeout: 2_000 }).then(() => true).catch(() => false)) {
    await page.locator('[data-testid="quick-start-close"]').first().click();
    await guide.waitFor({ state: "hidden", timeout: 5_000 });
  }
}

async function focusAndTypeInMonaco(page: Page, container: Locator, text: string): Promise<void> {
  const monacoArea = container.locator(".monaco-editor .view-lines").first();
  const fallback = container.locator("textarea.ide-monaco-fallback").first();
  if (await monacoArea.waitFor({ state: "visible", timeout: 10_000 }).then(() => true).catch(() => false)) {
    await monacoArea.click();
    await container.locator(".monaco-editor.focused").first().waitFor({ state: "attached", timeout: 4_000 }).catch(() => {});
    await page.waitForTimeout(250);
    await page.keyboard.press("Control+End");
    await page.keyboard.type(text, { delay: 20 });
    return;
  }
  await fallback.waitFor({ state: "visible", timeout: 8_000 });
  await fallback.click();
  await page.waitForTimeout(150);
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text, { delay: 20 });
}

test(
  "Global Testbed 05: Concurrency Storm, Large-File Guard, External Disk Conflict, Fault Injection, 50-Node Graph & Leak Audit",
  { timeout: 300_000 },
  async (t) => {
    const startedAtIso = new Date().toISOString();
    const config = loadTestbedConfig({ runId: undefined });
    const daemon = await startIsolatedDaemon({ uiDistDir: DEFAULT_UI_DIST_DIR });
    const daemonPid = daemon.pid;
    let browserHandle: Awaited<ReturnType<typeof launchTestbedBrowser>> | undefined;
    let watchdog: PageWatchdog | undefined;
    let allSubtestsPassed = true;
    const notes: string[] = [];

    let stormP95 = -1;
    let nodes50RenderMs = -1;
    let heapBefore = -1;
    let heapAfter = -1;
    let heapDelta = -1;
    let leakedProcesses = -1;

    t.after(async () => {
      let traces: string[] = [];
      try {
        if (!allSubtestsPassed && browserHandle) traces = await browserHandle.saveTraceOnFailure("global-05-stress");
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "global-suite/05-global-stress-and-concurrency",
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

    const ws = daemon.workspaceDir;
    const headers = { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" };
    mkdirSync(join(ws, "stress"), { recursive: true });
    mkdirSync(join(ws, "big"), { recursive: true });

    writeFileSync(join(ws, ".gitignore"), ".calcite/\n", "utf8");
    writeFileSync(join(ws, "README.md"), "# Stress Workspace\n", "utf8");
    writeFileSync(
      join(ws, "stress", "conflict-target.ts"),
      "export const CONFLICT_REV = 'INITIAL_CONFLICT_V1';\n",
      "utf8",
    );
    execFileSync("git", ["init"], { cwd: ws, windowsHide: true });
    execFileSync("git", ["config", "user.name", "Stress"], { cwd: ws, windowsHide: true });
    execFileSync("git", ["config", "user.email", "stress@calcite.local"], { cwd: ws, windowsHide: true });
    execFileSync("git", ["add", ".gitignore", "README.md", "stress/conflict-target.ts"], { cwd: ws, windowsHide: true });
    execFileSync("git", ["commit", "-m", "stress init"], { cwd: ws, windowsHide: true });

    await runSubtest("05.1 Backend 60-req concurrency storm & fault probes", async () => {
      const stormLatencies: number[] = [];
      const stormTasks: Promise<void>[] = [];

      for (let i = 0; i < 25; i++) {
        const idx = i;
        const ext = idx % 3 === 0 ? "md" : idx % 3 === 1 ? "ts" : "json";
        const rel = `stress/file-${String(idx).padStart(2, "0")}.${ext}`;
        const body =
          ext === "md"
            ? `# Stress Doc ${idx}\n\nPayload line ${idx} — STRESS_SEARCH_TOKEN\n`
            : ext === "ts"
              ? `export const stressVal${idx}: number = ${idx * 10};\n// STRESS_SEARCH_TOKEN\n`
              : JSON.stringify({ id: idx, token: "STRESS_SEARCH_TOKEN", items: [1, 2, 3] }, null, 2);
        stormTasks.push(
          (async () => {
            const t0 = Date.now();
            const res = await fetch(`${daemon.baseUrl}/api/mounts/workspace/raw/${rel}`, {
              method: "PUT",
              headers: { authorization: `Bearer ${daemon.token}`, "content-type": "text/plain; charset=utf-8" },
              body,
            });
            stormLatencies.push(Date.now() - t0);
            assert.equal(res.status, 200, `并发写入 ${rel} 应返回 200，实得 ${res.status}`);
          })(),
        );
      }

      for (let k = 0; k < 10; k++) {
        const rev = k;
        stormTasks.push(
          (async () => {
            const t0 = Date.now();
            const res = await fetch(`${daemon.baseUrl}/api/mounts/workspace/raw/stress/hot-race.md`, {
              method: "PUT",
              headers: { authorization: `Bearer ${daemon.token}`, "content-type": "text/plain; charset=utf-8" },
              body: `# Hot Race Rev ${rev}\n\n${"line ".repeat(40)}END_REV_${rev}\n`,
            });
            stormLatencies.push(Date.now() - t0);
            assert.equal(res.status, 200, `热点并发写入 hot-race.md rev=${rev} 应返回 200，实得 ${res.status}`);
          })(),
        );
      }

      for (let j = 0; j < 25; j++) {
        const mode = j % 5;
        stormTasks.push(
          (async () => {
            const t0 = Date.now();
            if (mode === 0) {
              await daemon.rpc("workspace.list_graphs", {});
            } else if (mode === 1) {
              const res = await fetch(`${daemon.baseUrl}/api/workspace/git/status`, { headers });
              assert.equal(res.status, 200);
            } else if (mode === 2) {
              const res = await fetch(`${daemon.baseUrl}/api/workspace/files`, { headers });
              assert.equal(res.status, 200);
            } else if (mode === 3) {
              const res = await fetch(`${daemon.baseUrl}/api/workspace/search`, {
                method: "POST",
                headers,
                body: JSON.stringify({ query: "STRESS_SEARCH_TOKEN" }),
              });
              assert.equal(res.status, 200);
            } else {
              const res = await fetch(`${daemon.baseUrl}/api/lsp/diagnostics`, {
                method: "POST",
                headers,
                body: JSON.stringify({ path: "stress/file-01.ts", content: "export const x: number = 1;\n" }),
              });
              assert.equal(res.status, 200);
            }
            stormLatencies.push(Date.now() - t0);
          })(),
        );
      }

      await Promise.all(stormTasks);
      const hotContent = readFileSync(join(ws, "stress", "hot-race.md"), "utf8");
      assert.match(hotContent, /^# Hot Race Rev \d+\n\n.*END_REV_\d+\n$/s, `热点文件不应出现撕裂写入: ${hotContent.slice(0, 200)}`);
      stormP95 = p95(stormLatencies);
      notes.push(`backend60ReqP95Ms=${stormP95}`);

      const traversalRes = await fetch(`${daemon.baseUrl}/api/mounts/workspace/raw/..%2F..%2Fetc%2Fpasswd`, {
        headers: { authorization: `Bearer ${daemon.token}` },
      });
      assert.ok(traversalRes.status >= 400 && traversalRes.status < 500, `路径穿越应返回 4xx，实得 ${traversalRes.status}`);

      const missingRes = await fetch(`${daemon.baseUrl}/api/mounts/workspace/raw/stress/does-not-exist-999.ts`, {
        headers: { authorization: `Bearer ${daemon.token}` },
      });
      assert.equal(missingRes.status, 404, `不存在文件应返回 404，实得 ${missingRes.status}`);

      const malformedRpcRes = await fetch(`${daemon.baseUrl}/rpc`, {
        method: "POST",
        headers,
        body: "{not-valid-json",
      });
      assert.ok(malformedRpcRes.status >= 400 && malformedRpcRes.status < 500, `畸形 JSON RPC 应返回 4xx，实得 ${malformedRpcRes.status}`);
      notes.push("backendFaultProbes=OK");
    });

    // Seed large files & 50-node DAG before launching Chromium
    const minifiedChunk = "function f(a,b){return a+b;}var x=f(1,2);";
    writeFileSync(join(ws, "big", "minified-3mb.js"), minifiedChunk.repeat(Math.ceil((3 * 1024 * 1024) / minifiedChunk.length)), "utf8");
    writeFileSync(join(ws, "big", "huge-40k.log"), Array.from({ length: 40_000 }, (_, i) => `[INFO] 2026-12-28 line=${i} ok`).join("\n"), "utf8");
    writeFileSync(join(ws, "big", "large-400kb.md"), `# Large Markdown\n\n${"Paragraph content for large markdown stress guard.\n\n".repeat(8_000)}`, "utf8");

    const graphId = "tb-g05-stress-50";
    await daemon.rpc("workspace.create_graph", { graphId, name: "Stress 50-Node Graph", template: "blank" });
    const graphMeta = (await daemon.rpc<{ topology?: { version?: number }; graph?: { version?: number }; version?: number }>(
      "graph.load",
      { graphId },
    )) ?? {};
    const baseVersion = graphMeta.topology?.version ?? graphMeta.graph?.version ?? graphMeta.version ?? 1;

    const ops: Array<Record<string, unknown>> = [];
    const layoutNodes: Record<string, { x: number; y: number; width: number; height: number }> = {};
    for (let i = 0; i < 50; i++) {
      const uid = `n_stress_${String(i).padStart(2, "0")}`;
      if (i === 0) {
        ops.push({
          op: "instantiate_prefab",
          prefabId: "builtin:source-text",
          uid,
          overrides: { label: `Stress Node ${i}`, source: { active: true, mode: "text", defaultContent: `payload-${i}` } },
        });
      } else if (i === 49) {
        ops.push({
          op: "instantiate_prefab",
          prefabId: "builtin:sink-artifact",
          uid,
          overrides: { label: `Stress Node ${i}`, sink: { outputPath: "stress-50-out.md", format: "markdown" } },
        });
      } else {
        ops.push({
          op: "instantiate_prefab",
          prefabId: "builtin:script-test",
          uid,
          overrides: {
            label: `Stress Node ${i}`,
            script: { command: `node -e "console.log('node-${i}')"`, testFramework: "exit_code", timeoutMs: 15_000 },
          },
        });
      }
      layoutNodes[uid] = { x: (i % 10) * 320, y: Math.floor(i / 10) * 210, width: 260, height: 150 };
    }
    for (let i = 0; i < 49; i++) {
      ops.push({
        op: "add_edge",
        edge: {
          id: `e_stress_${i}`,
          from: `n_stress_${String(i).padStart(2, "0")}`,
          to: `n_stress_${String(i + 1).padStart(2, "0")}`,
          kind: "required",
          enabled: true,
        },
      });
    }
    await daemon.rpc("graph.apply", {
      graphId,
      baseVersion,
      idempotencyKey: `stress-50-nodes-${Date.now()}`,
      commitMode: "snapshot",
      message: "Seed 50-node stress DAG",
      ops,
    });
    await daemon.rpc("graph.save_layout", {
      graphId,
      layout: { schemaVersion: 1, graphId, nodes: layoutNodes, viewport: { x: 0, y: 0, zoom: 0.45 } },
    });
    notes.push(`seeded50NodeGraph=${graphId}`);

    browserHandle = await launchTestbedBrowser(config);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, { screenshotDir: config.runOutputDir });

    const readHeapMb = async (): Promise<number> =>
      page.evaluate(() => {
        const perf = (globalThis as Record<string, any>).performance;
        return perf?.memory?.usedJSHeapSize ? Math.round((perf.memory.usedJSHeapSize / 1024 / 1024) * 10) / 10 : -1;
      });

    const quickOpen = async (q: string, match: string) => {
      await page.keyboard.press("Control+p");
      const inp = page.locator('[data-testid="ide-quick-open-input"]').first();
      await inp.waitFor({ state: "visible", timeout: 8_000 });
      await inp.fill(q);
      await page.locator('[data-testid="ide-quick-open-item"]', { hasText: match }).first().click();
    };

    await runSubtest("05.2 50-Node large graph render & Ctrl+F search stress", async () => {
      const renderT0 = Date.now();
      await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 25_000 });
      await dismissQuickStartIfVisible(page);
      await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 25_000 });
      await page.waitForFunction(
        () => (globalThis as Record<string, any>).document.querySelectorAll(".react-flow__node").length >= 40,
        { timeout: 20_000 },
      );
      nodes50RenderMs = Date.now() - renderT0;
      await page.waitForLoadState("networkidle").catch(() => {});
      heapBefore = await readHeapMb();

      const nodeCount = await page.locator(".react-flow__node").count();
      assert.ok(nodeCount >= 40, `50 节点图谱渲染节点数应 >= 40，实得 ${nodeCount}`);
      await page.locator('[data-testid="canvas-search-open-btn"]').first().click();
      await page.locator('[data-testid="canvas-node-search-input"]').first().fill("Stress Node 42");
      await page.locator('[data-testid="canvas-node-search-input"]').first().press("Enter");
      await page.keyboard.press("Escape");
      notes.push(`nodes50Rendered=${nodeCount} nodes50RenderMs=${nodes50RenderMs}`);
    });

    await runSubtest("05.3 External Disk Conflict (clean auto-reload + dirty conflict banner Keep/Reload)", async () => {
      const conflictPath = join(ws, "stress", "conflict-target.ts");
      const conflictDocId = "editor:file:workspace:stress/conflict-target.ts";
      await quickOpen("stress/conflict-target.ts", "conflict-target.ts");
      const conflictSurface = page.locator('[data-testid="ide-code-document-surface"][data-file-path="stress/conflict-target.ts"]').first();
      await conflictSurface.waitFor({ state: "visible", timeout: 12_000 });
      await page.waitForFunction(
        () => (globalThis as Record<string, any>).document.body.innerText.includes("INITIAL_CONFLICT_V1"),
        { timeout: 10_000 },
      );

      // Clean external edit -> window focus -> silent auto-reload (zero conflict banner!)
      writeFileSync(conflictPath, "export const CONFLICT_REV = 'EXTERNAL_CLEAN_RELOAD_V2';\n", "utf8");
      await page.evaluate(() => {
        (globalThis as Record<string, any>).window.dispatchEvent(new Event("focus"));
      });
      await page.waitForFunction(
        () => (globalThis as Record<string, any>).document.body.innerText.includes("EXTERNAL_CLEAN_RELOAD_V2"),
        { timeout: 8_000 },
      );
      assert.equal(
        await conflictSurface.locator('[data-testid="ide-disk-conflict-banner"]').count(),
        0,
        "干净状态下外部改盘应自动热重载，不应弹出冲突条",
      );

      // Dirty local edit -> external edit -> ide-disk-conflict-banner -> Keep Mine -> 2nd external edit -> Reload Disk
      await focusAndTypeInMonaco(page, conflictSurface, "\nexport const LOCAL_DRAFT = 'LOCAL_UNSAVED_DRAFT_V3';\n");
      await page.locator(`[data-testid="editor-doc-tab-${conflictDocId}"] .editor-doc-dirty-dot`).waitFor({
        state: "visible",
        timeout: 6_000,
      });
      writeFileSync(conflictPath, "export const CONFLICT_REV = 'EXTERNAL_CONFLICT_V4';\n", "utf8");
      await page.evaluate(() => {
        (globalThis as Record<string, any>).window.dispatchEvent(new Event("focus"));
      });
      const conflictBanner = conflictSurface.locator('[data-testid="ide-disk-conflict-banner"]').first();
      await conflictBanner.waitFor({ state: "visible", timeout: 8_000 });

      await conflictSurface.locator('[data-testid="ide-disk-conflict-keep"]').first().click();
      await conflictBanner.waitFor({ state: "hidden", timeout: 6_000 });
      assert.ok(
        (await conflictSurface.innerText()).includes("LOCAL_UNSAVED_DRAFT_V3"),
        "点击保留草稿后，本地未保存修改必须保留",
      );

      writeFileSync(conflictPath, "export const CONFLICT_REV = 'EXTERNAL_RELOAD_V5';\n", "utf8");
      await page.evaluate(() => {
        (globalThis as Record<string, any>).window.dispatchEvent(new Event("focus"));
      });
      await conflictBanner.waitFor({ state: "visible", timeout: 8_000 });
      await conflictSurface.locator('[data-testid="ide-disk-conflict-reload"]').first().click();
      await conflictBanner.waitFor({ state: "hidden", timeout: 6_000 });
      await page.waitForFunction(
        () => (globalThis as Record<string, any>).document.body.innerText.includes("EXTERNAL_RELOAD_V5"),
        { timeout: 8_000 },
      );
      await page.locator(`[data-testid="editor-doc-tab-${conflictDocId}"] .editor-doc-dirty-dot`).waitFor({
        state: "hidden",
        timeout: 6_000,
      });
      notes.push("externalDiskConflict=OK");
    });

    await runSubtest("05.4 Frontend Fault Injection & PillarErrorBoundary isolation (zero raw errors)", async () => {
      await watchdog!.allowExpectedError(
        async () => {
          await page.route("**/api/workspace/git/status", (route) =>
            route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({ error: "Simulated transient git backend fault" }),
            }),
          );
          const gitRailBtn = page.locator('[data-testid="left-rail-git"]').first();
          if (await gitRailBtn.isVisible().catch(() => false)) {
            await gitRailBtn.click();
            await page.waitForTimeout(600);
          }
          await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 5_000 });
          assert.equal(
            await page.locator('[data-testid^="pillar-error-boundary-"]').count(),
            0,
            "后端 500 故障注入下，二级面板不得触发未受控渲染崩溃",
          );
          const rawHits = await watchdog!.checkRawInternalErrors();
          assert.equal(rawHits.length, 0, `故障注入下页面不应暴露裸内部错误串: ${rawHits.join("; ")}`);

          await page.unroute("**/api/workspace/git/status");
          const refreshGitBtn = page.locator('[data-testid="ide-git-refresh-btn"]').first();
          if (await refreshGitBtn.isVisible().catch(() => false)) {
            await refreshGitBtn.click();
            await page.waitForTimeout(400);
          }
        },
        { match: /HTTP 500|git\/status|Simulated transient git/i },
      );
      notes.push("faultInjectionAndPillarIsolation=OK");
    });

    await runSubtest("05.5 Large-file guards (3 MB JS + 400 KB MD + 40k-line log)", async () => {
      await quickOpen("big/minified-3mb.js", "minified-3mb.js");
      await page.locator('[data-testid="ide-large-file-banner"]').first().waitFor({ state: "visible", timeout: 12_000 });
      await quickOpen("big/large-400kb.md", "large-400kb.md");
      await page.locator('[data-testid="doc-large-preview-guard"]').first().waitFor({ state: "visible", timeout: 12_000 });
      await quickOpen("big/huge-40k.log", "huge-40k.log");
      await page.locator('[data-testid="ide-code-document-surface"][data-file-path="big/huge-40k.log"]').first().waitFor({
        state: "visible",
        timeout: 12_000,
      });
      notes.push("largeFileGuards=OK");
    });

    await runSubtest("05.6 15-Tab rapid editor storm + pin + close-others + close-all", async () => {
      for (let i = 0; i < 15; i++) {
        const ext = i % 3 === 0 ? "md" : i % 3 === 1 ? "ts" : "json";
        const fname = `file-${String(i).padStart(2, "0")}.${ext}`;
        await quickOpen(`stress/${fname}`, fname);
      }
      const openCount = await page.locator('[data-testid^="editor-doc-tab-"]').count();
      assert.ok(openCount >= 15, `快速打开后文档标签栏应至少包含 15 个标签，实得 ${openCount}`);

      const pinTarget1 = page.locator('[data-testid="editor-doc-tab-editor:file:workspace:stress/file-00.md"]').first();
      const pinTarget2 = page.locator('[data-testid="editor-doc-tab-editor:file:workspace:stress/file-01.ts"]').first();
      await pinTarget1.dblclick();
      await pinTarget2.dblclick();
      assert.equal(await pinTarget1.getAttribute("data-pinned"), "true");
      assert.equal(await pinTarget2.getAttribute("data-pinned"), "true");
      await page.locator('[data-testid="editor-doc-close-others"]').first().click();
      await page.waitForTimeout(300);
      assert.equal(await pinTarget1.count(), 1, "关闭其他标签后，已钉选标签 1 必须保留");
      assert.equal(await pinTarget2.count(), 1, "关闭其他标签后，已钉选标签 2 必须保留");
      await page.locator('[data-testid="editor-doc-close-all"]').first().click();
      await page.waitForTimeout(300);
      assert.equal(await page.locator('[data-testid^="editor-doc-tab-"]').count(), 0, "全部关闭后文档标签应清零");
      notes.push("15tabStorm=OK");
    });

    await runSubtest("05.7 Heap delta audit, Watchdog zero violations & zero leaked processes", async () => {
      heapAfter = await readHeapMb();
      heapDelta = heapBefore > 0 && heapAfter > 0 ? Math.round((heapAfter - heapBefore) * 10) / 10 : -1;
      notes.push(`heapBeforeMb=${heapBefore} heapAfterMb=${heapAfter} heapDeltaMb=${heapDelta}`);
      if (heapBefore > 0 && heapAfter > 0) {
        assert.ok(heapDelta < 450, `压力测试后堆内存增幅过大: ${heapBefore}MB -> ${heapAfter}MB (delta=${heapDelta}MB)`);
      }

      await watchdog!.assertClean({ label: "global-05-stress-final" });
      watchdog!.dispose();
      watchdog = undefined;
      await browserHandle!.close();
      browserHandle = undefined;

      await daemon.stop();
      leakedProcesses = isPidAlive(daemonPid) ? 1 : 0;
      assert.equal(leakedProcesses, 0, `压力测试结束后 Daemon PID=${daemonPid} 仍未退出（进程泄漏）`);
      notes.push(`leakedProcesses=${leakedProcesses}`);
    });

    t.diagnostic(
      `Suite 05 Benchmarks: backend60ReqP95Ms=${stormP95}ms | nodes50RenderMs=${nodes50RenderMs}ms | heapDeltaMb=${heapDelta}MB (${heapBefore}->${heapAfter}) | leakedProcesses=${leakedProcesses}`,
    );
  },
);
