/**
 * Cycle 1 · Track T03 — Layer 4 Electron Desktop True End-to-End Smoke Verification.
 *
 * 验证链路（零静默跳过、零宿主机隔离泄露）：
 * 1. 静态制品检查：确认 `apps/desktop/node_modules/electron`、`dist/main.mjs` 与 `dist/preload.cjs` 存在；
 * 2. 安全沙箱契约检查：审计 `apps/desktop/src/main.ts` 与 `preload.ts`，确保
 *    `will-attach-webview`、`delete webPreferences.preload`、`nodeIntegration = false`、
 *    `contextIsolation = true`、`sandbox = true` 与 `contextBridge.exposeInMainWorld("calciteDesktop"` 均完整存在；
 * 3. 启动前预创建隔离 `tmpWs` 与 `tmpAgent`（彻底消除 `defaultWorkspaceDir` 回落宿主机 `~/CalciteProjects/default` 漏洞），
 *    并在 `t.after()` 中清理 `tmpRoot` 及 `%APPDATA%\@calcite\desktop-<instanceName>`；
 * 4. 仅在无头 Linux（`linux && !DISPLAY && !WAYLAND_DISPLAY`）启动前显式 `t.skip`，严禁吞掉启动或崩溃错误；
 * 5. 启动真实 Electron 窗口并挂载 `PageWatchdog`，等待 `[data-testid="app-topbar"]` 与非空工作台 DOM 渲染；
 * 6. 在渲染进程内调用真实 `window.calciteDesktop` preload IPC：
 *    `getDaemonConnection()`、`rpc("workspace.list_graphs", {})`、`writePref`+`readPrefs` 往返、`windowIsMaximized()`；
 * 7. 在真实 Electron 窗口内点击真实顶栏/页签控件，校验 `watchdog.assertClean()`；
 * 8. 优雅关闭 Electron 并核验零残留 Electron / Daemon 进程。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { _electron as electron } from "playwright-core";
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

test(
  "L4 desktop/electron-desktop-smoke: binary, sandbox contract, real Electron UI, preload IPC & clean exit",
  { timeout: 120_000 },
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
    const mainTs = join(desktopDir, "src/main.ts");
    const preloadTs = join(desktopDir, "src/preload.ts");

    // 1. Verify Electron binary & desktop build artifacts (never touch apps/workbench)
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
      if (buildRes.error) {
        throw buildRes.error;
      }
      assert.equal(buildRes.status, 0, `pnpm --dir apps/desktop build 失败（exitCode=${buildRes.status}）`);
    }
    assert.ok(existsSync(mainMjs), `缺少 Electron 主进程产物：${mainMjs}`);
    assert.ok(existsSync(preloadCjs), `缺少 Electron preload 产物：${preloadCjs}`);

    // 2. Static security sandbox contract audit on main.ts & preload.ts
    const mainSrc = readFileSync(mainTs, "utf8");
    const preloadSrc = readFileSync(preloadTs, "utf8");

    assert.match(mainSrc, /will-attach-webview/, "main.ts 必须监听 will-attach-webview");
    assert.match(mainSrc, /delete\s+webPreferences\.preload/, "main.ts 必须剥离 webview 的 preload");
    assert.match(mainSrc, /webPreferences\.nodeIntegration\s*=\s*false/, "main.ts 必须强制 webview nodeIntegration = false");
    assert.match(mainSrc, /webPreferences\.contextIsolation\s*=\s*true/, "main.ts 必须强制 webview contextIsolation = true");
    assert.match(mainSrc, /webPreferences\.sandbox\s*=\s*true/, "main.ts 必须强制 webview sandbox = true");
    assert.match(
      preloadSrc,
      /contextBridge\.exposeInMainWorld\(\s*["']calciteDesktop["']/,
      "preload.ts 必须通过 contextBridge 暴露白名单 calciteDesktop API",
    );
    assert.ok(
      !/exposeInMainWorld\([^)]*ipcRenderer/.test(preloadSrc),
      "preload.ts 严禁直接向渲染层泄漏 ipcRenderer",
    );

    // 3. Explicit pre-launch check for headless Linux ONLY (never swallow launch crashes!)
    if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      t.skip("Headless Linux environment without DISPLAY/WAYLAND_DISPLAY (static build + sandbox contract verified)");
      return;
    }

    // 4. Create isolated temp workspace & agentDir BEFORE launching Electron (prevents ~/CalciteProjects/default leak!)
    // Pass explicit runOutputDir (lazy creation via writeReleaseGateSummary / failure screenshots) so no empty run-* dir is left behind!
    const startedAtIso = new Date().toISOString();
    const runId = createRunId("electron");
    const runOutputDir = join(DEFAULT_RUNS_ROOT_DIR, runId);
    const config = loadTestbedConfig({ runId, runOutputDir });
    const tmpRoot = mkdtempSync(join(tmpdir(), "calcite-tb-electron-"));
    const tmpWs = join(tmpRoot, "workspace");
    const tmpAgent = join(tmpRoot, "agent");
    mkdirSync(tmpWs, { recursive: true });
    mkdirSync(tmpAgent, { recursive: true });
    const instanceName = `tb-smoke-${Date.now()}`;
    const instanceUserDataDir = resolveInstanceUserDataDir(instanceName);

    let electronApp: Awaited<ReturnType<typeof electron.launch>> | undefined;
    let watchdog: PageWatchdog | undefined;
    let finalWatchdogSummary: WatchdogSummary | undefined;
    let launchedPid: number | undefined;
    let daemonOrigin: string | undefined;
    let passed = false;
    const notes: string[] = [];

    t.after(async () => {
      try {
        const summary = watchdog?.getSummary() ?? finalWatchdogSummary;
        if (summary) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "desktop/electron-desktop-smoke",
            browserLabel: "electron",
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            passed,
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

    const launchEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string" && !shouldStripHostEnvKey(k)) {
        launchEnv[k] = v;
      }
    }
    launchEnv.CALCITE_WORKSPACE = tmpWs;
    launchEnv.CALCITE_AGENT_DIR = tmpAgent;
    launchEnv.CALCITE_DAEMON_SOURCE = "0";

    // 5. Launch real Electron shell (zero crash swallowing!) & attach stderr fatal-crash listener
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
      for (const line of parts) {
        electronStderrLines.push(line);
      }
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

    // Wait for Electron BrowserWindow to navigate from boot screen to in-process HTTP daemon origin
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

    // 6. Wait for real workbench UI (`app-topbar` + non-empty DOM) inside Electron
    await win.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 25_000 });
    await win.waitForLoadState("networkidle").catch(() => {});

    const domStats = await win.evaluate(() => {
      const g = globalThis as Record<string, any>;
      return {
        bodyLen: String(g.document.body?.innerText ?? "").trim().length,
        testIdCount: g.document.querySelectorAll("[data-testid]").length as number,
      };
    });
    assert.ok(domStats.bodyLen > 0, "Electron 工作台渲染内容为空（疑似白屏）");
    assert.ok(domStats.testIdCount >= 5, `Electron 工作台渲染控件不足：${domStats.testIdCount}`);

    // Dismiss QuickStartGuide if auto-opened on empty workspace
    const guideModal = win.locator('[data-testid="quick-start-guide"]');
    if (await guideModal.waitFor({ state: "visible", timeout: 2_000 }).then(() => true).catch(() => false)) {
      await watchdog.clickAndVerifyReaction(win.locator('[data-testid="quick-start-close"]').first(), {
        label: "electron-dismiss-quick-start",
        verify: async () => !(await guideModal.isVisible().catch(() => false)),
      });
    }

    // 7. Invoke REAL `window.calciteDesktop` preload IPC methods from inside the renderer
    const prefKey = `tb_l4_pref_${Date.now()}`;
    const prefVal = `verified-${instanceName}`;
    const ipcCheck = await win.evaluate(
      async ({ key, val }) => {
        const g = globalThis as Record<string, any>;
        const api = g.window?.calciteDesktop;
        if (!api || api.isDesktop !== true) {
          return { ok: false, reason: "missing calciteDesktop preload bridge" };
        }
        const conn = await api.getDaemonConnection();
        const rpcRes = await api.rpc("workspace.list_graphs", {});
        const wrote = await api.writePref(key, val);
        const prefs = await api.readPrefs();
        const maximized = await api.windowIsMaximized();
        return {
          ok: true,
          platform: api.platform,
          baseUrl: conn?.baseUrl,
          hasToken: typeof conn?.token === "string" && conn.token.length > 0,
          rpcOk: rpcRes?.ok === true,
          wrote,
          readBack: prefs?.[key],
          maximizedType: typeof maximized,
        };
      },
      { key: prefKey, val: prefVal },
    );

    assert.equal(ipcCheck.ok, true, `Electron preload IPC 检查失败：${JSON.stringify(ipcCheck)}`);
    assert.match(String(ipcCheck.baseUrl ?? ""), /^http:\/\/127\.0\.0\.1:\d+/, "getDaemonConnection 应返回本机回环 URL");
    assert.equal(ipcCheck.hasToken, true, "getDaemonConnection 应返回非空 token");
    assert.equal(ipcCheck.rpcOk, true, "window.calciteDesktop.rpc('workspace.list_graphs') 应返回 ok: true");
    assert.equal(ipcCheck.wrote, true, "window.calciteDesktop.writePref 应返回 true");
    assert.equal(ipcCheck.readBack, prefVal, "window.calciteDesktop.readPrefs 应读回刚刚写入的偏好值");
    assert.equal(ipcCheck.maximizedType, "boolean", "window.calciteDesktop.windowIsMaximized 应返回布尔值");

    // 8. Click a real workbench tab/button inside Electron & verify reaction
    const tabAddBtn = win.locator('[data-testid="wb-tab-add-btn"]').first();
    await tabAddBtn.waitFor({ state: "visible", timeout: 8_000 });
    await watchdog.clickAndVerifyReaction(tabAddBtn, {
      label: "electron-open-tab-add-menu",
      verify: async () => win.locator('[data-testid="wb-tab-add-settings"]').first().isVisible().catch(() => false),
    });
    await watchdog.clickAndVerifyReaction(win.locator('[data-testid="wb-tab-add-settings"]').first(), {
      label: "electron-open-settings-tab",
      timeoutMs: 10_000,
      verify: async () => win.locator('[data-testid="settings-tab-models"]').first().isVisible().catch(() => false),
    });

    // 9. Zero watchdog violations inside Electron BrowserWindow & zero fatal stderr markers
    await watchdog.assertClean({ label: "electron-l4-final" });
    finalWatchdogSummary = watchdog.getSummary();
    watchdog.dispose();
    watchdog = undefined;
    assertNoElectronFatalStderr();

    // 10. Clean exit & verify ZERO leftover Electron / in-process Daemon process
    // Note: Calcite Desktop minimizes window-close to tray unless app.quit() is triggered.
    await electronApp.evaluate(({ app }) => {
      app.quit();
    }).catch(() => {});
    await Promise.race([
      electronApp.close(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("electronApp.close() 超时（15s）")), 15_000)),
    ]);
    electronApp = undefined;

    const exitedCleanly = await waitForPidExit(launchedPid, 8_000);
    if (!exitedCleanly) {
      killPidTree(launchedPid);
    }
    assert.equal(exitedCleanly, true, `Electron 退出后仍残留进程 PID=${launchedPid}`);
    assertNoElectronFatalStderr();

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

    notes.push(`pid=${launchedPid}, origin=${daemonOrigin}, testIds=${domStats.testIdCount}, ipc=verified, stderrFatal=0`);
    passed = true;
    t.diagnostic(
      `Electron L4 smoke passed: pid=${launchedPid}, origin=${daemonOrigin}, testIds=${domStats.testIdCount}, ipc=verified`,
    );
  },
);
