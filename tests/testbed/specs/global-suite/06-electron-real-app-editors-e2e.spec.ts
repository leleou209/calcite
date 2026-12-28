/**
 * Global Testbed · Suite 06 — Real Electron Desktop App End-to-End Editors & Disk Persistence Audit.
 *
 * Strictly follows `tests/testbed/specs/desktop/electron-desktop-smoke.spec.ts` isolation contract:
 * 06.1 Isolated temp workspace/agentDir/instanceName + Real Electron launch + preload IPC bridge check;
 * 06.2 `docs/electron-md.md`: edit & Save in Rich (Tiptap button) + Source (Monaco Ctrl+S) + disk bytes;
 * 06.3 `src/electron-code.ts`: edit & Ctrl+S save in Monaco + disk bytes;
 * 06.4 `data/electron-cfg.json`: Format & Save in Structured Data + disk bytes;
 * 06.5 `data/electron-tbl.csv`: inline cell edit & Save in CSV Table + disk bytes;
 * 06.6 Electron `webRequest.onBeforeSendHeaders` auth count, Watchdog zero violations, zero fatal stderr & clean quit (0 leaked processes).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { _electron as electron, type Locator, type Page } from "playwright-core";
import { shouldStripHostEnvKey } from "../../harness/daemon-sandbox.ts";
import { attachPageWatchdog, type PageWatchdog, type WatchdogSummary } from "../../harness/page-watchdog.ts";
import { createRunId, DEFAULT_RUNS_ROOT_DIR, loadTestbedConfig, REPO_ROOT } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

const ELECTRON_FATAL_STDERR_PATTERNS: readonly RegExp[] = [
  /\bUnhandledPromiseRejection\b/i,
  /\bERR_UNHANDLED_REJECTION\b/,
  /\bUnhandled\s+promise\s+rejection\b/i,
  /\buncaughtException\b/i,
  /\bUncaught\s+Exception\b/i,
  /\bFATAL ERROR\b/,
  /\bDEP0190\b/,
];

function getNewestTsMtimeMs(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, getNewestTsMtimeMs(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      newest = Math.max(newest, statSync(full).mtimeMs);
    }
  }
  return newest;
}

function killPidTree(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      /* process may already have exited */
    }
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    /* ignore */
  }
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

function resolveInstanceUserDataDir(instanceName: string): string {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    return join(appData, "@calcite", `desktop-${instanceName}`);
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "@calcite", `desktop-${instanceName}`);
  }
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdg, "@calcite", `desktop-${instanceName}`);
}

async function removeDirWithRetry(dir: string, attempts = 8): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    try {
      if (!existsSync(dir)) return;
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 150 * (i + 1)));
    }
  }
}

async function waitForPidExit(pid: number | undefined, timeoutMs = 8_000): Promise<boolean> {
  if (!pid) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return !isPidAlive(pid);
}

async function openFileViaQuickOpen(page: Page, query: string, expectedMatch?: string): Promise<void> {
  await page.keyboard.press("Control+p");
  const input = page.locator('[data-testid="ide-quick-open-input"]').first();
  await input.waitFor({ state: "visible", timeout: 8_000 });
  await input.fill(query);
  const item = page.locator('[data-testid="ide-quick-open-item"]', { hasText: expectedMatch ?? query }).first();
  await item.waitFor({ state: "visible", timeout: 8_000 });
  await item.click();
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

async function assertTabDirtyState(page: Page, docId: string, expectedDirty: boolean, label: string): Promise<void> {
  const dot = page.locator(`[data-testid="editor-doc-tab-${docId}"] .editor-doc-dirty-dot`);
  if (expectedDirty) {
    await dot.waitFor({ state: "visible", timeout: 6_000 });
  } else {
    await dot.waitFor({ state: "hidden", timeout: 6_000 });
    await page.waitForTimeout(400);
    assert.equal(await dot.count(), 0, `[${label}] 保存后脏标记红点不应反弹出现（docId=${docId}）`);
  }
}

async function waitForDiskContent(
  filePath: string,
  matcher: (content: string) => boolean,
  label: string,
  timeoutMs = 8_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      last = readFileSync(filePath, "utf8");
      if (matcher(last)) return last;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.fail(`[${label}] 磁盘文件未在 ${timeoutMs}ms 内落盘期望内容 (${filePath})。\n实际内容:\n${last.slice(0, 600)}`);
}

test(
  "Global Testbed 06: Real Electron App Editors E2E (MD Rich+Source, TS Ctrl+S, JSON, CSV, Disk Bytes & Clean Quit)",
  { timeout: 180_000 },
  async (t) => {
    const desktopDir = join(REPO_ROOT, "apps/desktop");
    const electronPkgDir = join(desktopDir, "node_modules/electron");
    const electronExe =
      process.platform === "win32"
        ? join(electronPkgDir, "dist/electron.exe")
        : process.platform === "darwin"
          ? join(electronPkgDir, "dist/Electron.app/Contents/MacOS/Electron")
          : join(electronPkgDir, "dist/electron");
    const mainMjs = join(desktopDir, "dist/main.mjs");
    const preloadCjs = join(desktopDir, "dist/preload.cjs");

    assert.ok(existsSync(electronPkgDir), `缺少 Electron 依赖目录：${electronPkgDir}`);
    assert.ok(existsSync(electronExe), `缺少 Electron 可执行文件：${electronExe}`);

    const srcDir = join(desktopDir, "src");
    const distMissing = !existsSync(mainMjs) || !existsSync(preloadCjs);
    const distStale =
      !distMissing &&
      getNewestTsMtimeMs(srcDir) > Math.min(statSync(mainMjs).mtimeMs, statSync(preloadCjs).mtimeMs);
    if (distMissing || distStale) {
      const buildRes =
        process.platform === "win32"
          ? spawnSync("cmd.exe", ["/d", "/s", "/c", "pnpm --dir apps/desktop build"], {
              cwd: REPO_ROOT,
              stdio: "inherit",
            })
          : spawnSync("pnpm", ["--dir", "apps/desktop", "build"], {
              cwd: REPO_ROOT,
              stdio: "inherit",
            });
      if (buildRes.error) throw buildRes.error;
      assert.equal(buildRes.status, 0, `pnpm --dir apps/desktop build 失败（exitCode=${buildRes.status}）`);
    }
    assert.ok(existsSync(mainMjs), `缺少 Electron 主进程产物：${mainMjs}`);
    assert.ok(existsSync(preloadCjs), `缺少 Electron preload 产物：${preloadCjs}`);

    if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      t.skip("Headless Linux environment without DISPLAY/WAYLAND_DISPLAY");
      return;
    }

    const startedAtIso = new Date().toISOString();
    const runId = createRunId("electron-g06");
    const runOutputDir = join(DEFAULT_RUNS_ROOT_DIR, runId);
    const config = loadTestbedConfig({ runId, runOutputDir });
    const tmpRoot = mkdtempSync(join(tmpdir(), "calcite-tb-electron-g06-"));
    const tmpWs = join(tmpRoot, "workspace");
    const tmpAgent = join(tmpRoot, "agent");
    mkdirSync(join(tmpWs, "docs"), { recursive: true });
    mkdirSync(join(tmpWs, "src"), { recursive: true });
    mkdirSync(join(tmpWs, "data"), { recursive: true });
    mkdirSync(tmpAgent, { recursive: true });

    const mdFile = join(tmpWs, "docs", "electron-md.md");
    const tsFile = join(tmpWs, "src", "electron-code.ts");
    const jsonFile = join(tmpWs, "data", "electron-cfg.json");
    const csvFile = join(tmpWs, "data", "electron-tbl.csv");

    writeFileSync(mdFile, "# Electron E2E Markdown\n\nInitial electron body.\n", "utf8");
    writeFileSync(tsFile, "export function electronAdd(a: number, b: number): number {\n  return a + b;\n}\n", "utf8");
    writeFileSync(jsonFile, '{"app":"calcite-desktop","version":1,"flags":{"e2e":true}}', "utf8");
    writeFileSync(csvFile, "id,name,status\n1,RowOne,pending\n2,RowTwo,ready\n", "utf8");

    const instanceName = `tb-g06-${Date.now()}`;
    const instanceUserDataDir = resolveInstanceUserDataDir(instanceName);

    let electronApp: Awaited<ReturnType<typeof electron.launch>> | undefined;
    let watchdog: PageWatchdog | undefined;
    let finalWatchdogSummary: WatchdogSummary | undefined;
    let launchedPid: number | undefined;
    let daemonOrigin: string | undefined;
    let allSubtestsPassed = true;
    const notes: string[] = [];

    t.after(async () => {
      try {
        const summary = watchdog?.getSummary() ?? finalWatchdogSummary;
        if (summary) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "global-suite/06-electron-real-app-editors-e2e",
            browserLabel: "electron",
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            passed: allSubtestsPassed,
            watchdog: summary,
            notes,
          });
        }
        watchdog?.dispose();
        if (electronApp) {
          await Promise.race([
            electronApp.close().catch(() => {}),
            new Promise((r) => setTimeout(r, 6_000)),
          ]);
        }
      } finally {
        killPidTree(launchedPid);
        await removeDirWithRetry(tmpRoot);
        await removeDirWithRetry(instanceUserDataDir);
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

    const launchEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string" && !shouldStripHostEnvKey(k)) {
        launchEnv[k] = v;
      }
    }
    launchEnv.CALCITE_WORKSPACE = tmpWs;
    launchEnv.CALCITE_AGENT_DIR = tmpAgent;
    launchEnv.CALCITE_DAEMON_SOURCE = "0";

    electronApp = await electron.launch({
      executablePath: electronExe,
      args: [
        desktopDir,
        "--instance",
        instanceName,
        "--workspace",
        tmpWs,
        "--disable-gpu-sandbox",
        "--no-sandbox",
      ],
      env: launchEnv,
      timeout: 30_000,
    });
    const electronProc = electronApp.process();
    launchedPid = electronProc?.pid;
    assert.ok(launchedPid && launchedPid > 0, "Electron 主进程 PID 应有效");

    let electronStderr = "";
    let electronStderrRemainder = "";
    const electronStderrLines: string[] = [];
    electronProc?.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      electronStderr += text;
      electronStderrRemainder += text;
      const parts = electronStderrRemainder.split(/\r?\n/);
      electronStderrRemainder = parts.pop() ?? "";
      for (const line of parts) electronStderrLines.push(line);
    });

    const assertNoElectronFatalStderr = (): void => {
      if (electronStderrRemainder.length > 0) {
        electronStderrLines.push(electronStderrRemainder);
        electronStderrRemainder = "";
      }
      const matched = ELECTRON_FATAL_STDERR_PATTERNS.filter((re) => re.test(electronStderr));
      if (matched.length > 0) {
        const relevant = electronStderrLines
          .filter((line) => ELECTRON_FATAL_STDERR_PATTERNS.some((re) => re.test(line)))
          .slice(0, 10)
          .join("\n");
        assert.fail(
          `Electron 主进程 stderr 检测到致命崩溃标记（${matched.map((r) => r.source).join(", ")}）：\n${relevant || electronStderr.slice(0, 800)}`,
        );
      }
    };

    const win = await electronApp.firstWindow({ timeout: 25_000 });
    watchdog = attachPageWatchdog(win, { screenshotDir: config.runOutputDir });

    let rawPut200Count = 0;
    win.on("response", (res) => {
      if (res.request().method() === "PUT" && res.url().includes("/api/mounts/workspace/raw/") && res.status() === 200) {
        rawPut200Count++;
      }
    });

    await runSubtest("06.1 Electron launch, in-process Daemon /health & preload IPC ready", async () => {
      let healthOk = false;
      let currentUrl = win.url();
      const healthDeadline = Date.now() + 25_000;
      while (Date.now() < healthDeadline) {
        currentUrl = win.url();
        if (/^http:\/\/127\.0\.0\.1:\d+/.test(currentUrl)) {
          const origin = new URL(currentUrl).origin;
          try {
            const res = await fetch(`${origin}/health`);
            if (res.ok) {
              const body = (await res.json()) as { ok?: boolean };
              if (body.ok) {
                healthOk = true;
                daemonOrigin = origin;
                break;
              }
            }
          } catch {
            /* daemon still warming up */
          }
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.equal(healthOk, true, `Electron 进程内 Daemon /health 未在超时内就绪（最后 URL=${currentUrl}）`);

      await win.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 25_000 });
      await win.waitForLoadState("networkidle").catch(() => {});

      const guideModal = win.locator('[data-testid="quick-start-guide"]');
      if (await guideModal.waitFor({ state: "visible", timeout: 2_500 }).then(() => true).catch(() => false)) {
        await win.locator('[data-testid="quick-start-close"]').first().click();
        await guideModal.waitFor({ state: "hidden", timeout: 5_000 });
      }

      const isDesktop = await win.evaluate(() => Boolean((globalThis as Record<string, any>).window?.calciteDesktop?.isDesktop));
      assert.equal(isDesktop, true, "渲染层必须运行在真实 Electron window.calciteDesktop 环境中");
    });

    await runSubtest("06.2 docs/electron-md.md — Rich Save + Source Ctrl+S Save & disk bytes", async () => {
      await openFileViaQuickOpen(win, "docs/electron-md.md", "electron-md.md");
      const mdDocId = "editor:file:workspace:docs/electron-md.md";
      const mdSurface = win.locator('[data-testid="markdown-document-surface"]').first();
      await mdSurface.waitFor({ state: "visible", timeout: 15_000 });

      await mdSurface.locator('[data-testid="md-mode-rich"]').first().click();
      const tiptapProse = mdSurface.locator('[data-testid="tiptap-rich-editor"] .ProseMirror').first();
      await tiptapProse.waitFor({ state: "visible", timeout: 12_000 });
      await tiptapProse.click();
      await win.keyboard.press("Control+End");
      await win.keyboard.type(" ElectronRichSavedOK", { delay: 10 });
      await assertTabDirtyState(win, mdDocId, true, "Electron-MD-Rich-dirty");

      await mdSurface.locator('[data-testid="md-rich-save-btn"]').first().click();
      await waitForDiskContent(mdFile, (s) => s.includes("ElectronRichSavedOK"), "Electron-MD-Rich-Save");

      let richDirtyCleanErr: unknown;
      try {
        await assertTabDirtyState(win, mdDocId, false, "Electron-MD-Rich-clean");
      } catch (err) {
        richDirtyCleanErr = err;
      }

      // Still verify Source mode Ctrl+S save works regardless of Rich dirty-dot bug
      await mdSurface.locator('[data-testid="md-mode-source"]').first().click();
      await focusAndTypeInMonaco(win, mdSurface, "\nElectronSourceCtrlSOK");
      await win.keyboard.press("Control+s");
      const mdFinalDisk = await waitForDiskContent(
        mdFile,
        (s) => s.includes("ElectronRichSavedOK") && s.includes("ElectronSourceCtrlSOK"),
        "Electron-MD-Source-CtrlS",
      );
      await assertTabDirtyState(win, mdDocId, false, "Electron-MD-Source-clean");
      notes.push(`mdDiskBytes=${Buffer.byteLength(mdFinalDisk, "utf8")}`);
      if (richDirtyCleanErr) throw richDirtyCleanErr;
    });

    await runSubtest("06.3 src/electron-code.ts — Monaco edit, live window title & Ctrl+S Save & disk bytes", async () => {
      await openFileViaQuickOpen(win, "src/electron-code.ts", "electron-code.ts");
      const tsDocId = "editor:file:workspace:src/electron-code.ts";
      const codeSurface = win.locator('[data-testid="ide-code-document-surface"][data-file-path="src/electron-code.ts"]').first();
      await codeSurface.waitFor({ state: "visible", timeout: 15_000 });
      await win.waitForFunction(
        () => {
          const title = String((globalThis as Record<string, any>).document.title ?? "");
          return title.includes("electron-code.ts") && !title.includes("\u25CF");
        },
        { timeout: 8_000 },
      );
      await focusAndTypeInMonaco(win, codeSurface, "\nexport const ELECTRON_CODE_SAVED = 2026;\n");
      await assertTabDirtyState(win, tsDocId, true, "Electron-TS-dirty");
      await win.waitForFunction(
        () => {
          const title = String((globalThis as Record<string, any>).document.title ?? "");
          return title.includes("electron-code.ts") && title.includes("\u25CF");
        },
        { timeout: 8_000 },
      );
      await win.keyboard.press("Control+s");
      const tsFinalDisk = await waitForDiskContent(
        tsFile,
        (s) => s.includes("ELECTRON_CODE_SAVED = 2026"),
        "Electron-TS-CtrlS",
      );
      await assertTabDirtyState(win, tsDocId, false, "Electron-TS-clean");
      await win.waitForFunction(
        () => {
          const title = String((globalThis as Record<string, any>).document.title ?? "");
          return title.includes("electron-code.ts") && !title.includes("\u25CF");
        },
        { timeout: 8_000 },
      );
      notes.push(`tsDiskBytes=${Buffer.byteLength(tsFinalDisk, "utf8")} liveWindowTitle=OK`);
    });

    await runSubtest("06.4 data/electron-cfg.json — Format + Save & disk bytes", async () => {
      await openFileViaQuickOpen(win, "data/electron-cfg.json", "electron-cfg.json");
      const jsonDocId = "editor:file:workspace:data/electron-cfg.json";
      const sdSurface = win.locator('[data-testid="structured-data-surface"]').first();
      await sdSurface.waitFor({ state: "visible", timeout: 15_000 });
      await sdSurface.locator('[data-testid="sd-format-btn"]').first().click();
      await assertTabDirtyState(win, jsonDocId, true, "Electron-JSON-dirty");
      const sdSaveBtn = sdSurface.locator('[data-testid="sd-save-btn"]').first();
      if (await sdSaveBtn.isVisible().catch(() => false)) {
        await sdSaveBtn.click();
      } else {
        await win.keyboard.press("Control+s");
      }
      const jsonFinalDisk = await waitForDiskContent(
        jsonFile,
        (s) => s.includes('\n  "app": "calcite-desktop"'),
        "Electron-JSON-Save",
      );
      await assertTabDirtyState(win, jsonDocId, false, "Electron-JSON-clean");
      notes.push(`jsonDiskBytes=${Buffer.byteLength(jsonFinalDisk, "utf8")}`);
    });

    await runSubtest("06.5 data/electron-tbl.csv — Table inline cell edit + Save & disk bytes", async () => {
      await openFileViaQuickOpen(win, "data/electron-tbl.csv", "electron-tbl.csv");
      const csvDocId = "editor:file:workspace:data/electron-tbl.csv";
      const csvSurface = win.locator('[data-testid="csv-table-document-surface"]').first();
      await csvSurface.waitFor({ state: "visible", timeout: 15_000 });
      await csvSurface.locator('[data-testid="csv-data-table"] tbody tr').first().locator("td").nth(2).click();
      const cellInput = csvSurface.locator('[data-testid="csv-cell-input"]').first();
      await cellInput.waitFor({ state: "visible", timeout: 5_000 });
      await cellInput.fill("ElectronRowEdited");
      await cellInput.press("Enter");
      await assertTabDirtyState(win, csvDocId, true, "Electron-CSV-dirty");
      await csvSurface.locator('[data-testid="csv-save-btn"]').first().click();
      const csvFinalDisk = await waitForDiskContent(
        csvFile,
        (s) => s.includes("ElectronRowEdited"),
        "Electron-CSV-Save",
      );
      await assertTabDirtyState(win, csvDocId, false, "Electron-CSV-clean");
      notes.push(`csvDiskBytes=${Buffer.byteLength(csvFinalDisk, "utf8")}`);
    });

    await runSubtest("06.6 Electron auth PUT count, Watchdog clean, zero fatal stderr & clean quit (0 leaked processes)", async () => {
      assert.ok(rawPut200Count >= 5, `Electron 内全部 5 次真实文件保存应经 webRequest 鉴权返回 200，实得 ${rawPut200Count}`);
      notes.push(`electronAuthPut200=${rawPut200Count}`);

      await watchdog!.assertClean({ label: "electron-g06-editors-final" });
      finalWatchdogSummary = watchdog!.getSummary();
      watchdog!.dispose();
      watchdog = undefined;
      assertNoElectronFatalStderr();

      await electronApp!
        .evaluate(({ app }) => {
          app.quit();
        })
        .catch(() => {});
      await Promise.race([
        electronApp!.close(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("electronApp.close() 超时（15s）")), 15_000)),
      ]);
      electronApp = undefined;

      const exitedCleanly = await waitForPidExit(launchedPid, 8_000);
      if (!exitedCleanly) killPidTree(launchedPid);
      assert.equal(exitedCleanly, true, `Electron 退出后仍残留进程 PID=${launchedPid}`);
      assertNoElectronFatalStderr();
      const dep0190Hits = (electronStderr.match(/\bDEP0190\b/g) ?? []).length;
      assert.equal(dep0190Hits, 0, `[R5 Bug #5] 真实 Electron 启动与运行期间 stderr 必须 0 次 DEP0190，实得 ${dep0190Hits}`);

      if (daemonOrigin) {
        let daemonStillListening = false;
        try {
          const res = await fetch(`${daemonOrigin}/health`, { signal: AbortSignal.timeout(1_500) });
          daemonStillListening = res.ok;
        } catch {
          daemonStillListening = false;
        }
        assert.equal(daemonStillListening, false, `Electron 退出后内嵌 Daemon (${daemonOrigin}) 仍在监听`);
      }

      notes.push(`pid=${launchedPid} origin=${daemonOrigin} leakedProcesses=0 stderrFatal=0 dep0190=0`);
    });

    t.diagnostic(`Suite 06 Electron E2E summary: ${notes.join(" | ")}`);
  },
);
