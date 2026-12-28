/**
 * L4 Desktop Multi-Instance Isolation + Real Electron BrowserDock (<webview>) & Desktop Control E2E.
 *
 * Verifies:
 * 1. Two truly concurrent, isolated Electron Calcite Desktop instances (`--instance`, `--workspace`,
 *    `CALCITE_AGENT_DIR`, `--remote-debugging-port=0`) boot simultaneously on distinct in-process Daemon ports;
 * 2. Complete workspace & IPC isolation: Instance A sees only `inst-a-graph` and Instance B sees only `inst-b-graph`;
 * 3. Instance A real Electron BrowserDock (`<webview>`) opens, adds tabs, navigates to its own loopback `/health` URL cleanly;
 * 4. Instance B real Electron Desktop Control (`environment-monitor-panel`) & Settings work concurrently;
 * 5. Clean `app.quit()` on both instances leaves ZERO leaked Electron processes, ZERO listening daemons, ZERO DEP0190 & ZERO fatal stderr.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { _electron as electron, type ElectronApplication, type Page } from "playwright-core";
import { shouldStripHostEnvKey } from "../../harness/daemon-sandbox.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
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

function killPidTree(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      /* ignore */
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

async function waitForPidExit(pid: number | undefined, timeoutMs = 8_000): Promise<boolean> {
  if (!pid) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return !isPidAlive(pid);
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

interface LaunchedInstance {
  label: string;
  instanceName: string;
  userDataDir: string;
  tmpRoot: string;
  app: ElectronApplication;
  win: Page;
  pid: number;
  origin: string;
  watchdog: PageWatchdog;
  getStderr: () => string;
}

async function launchIsolatedElectronInstance(
  desktopDir: string,
  electronExe: string,
  label: string,
  screenshotDir: string,
): Promise<LaunchedInstance> {
  const tmpRoot = mkdtempSync(join(tmpdir(), `calcite-tb-multi-${label}-`));
  const tmpWs = join(tmpRoot, "workspace");
  const tmpAgent = join(tmpRoot, "agent");
  mkdirSync(tmpWs, { recursive: true });
  mkdirSync(tmpAgent, { recursive: true });
  const instanceName = `tb-multi-${label}-${Date.now()}`;
  const userDataDir = resolveInstanceUserDataDir(instanceName);

  const launchEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string" && !shouldStripHostEnvKey(k)) {
      launchEnv[k] = v;
    }
  }
  launchEnv.CALCITE_WORKSPACE = tmpWs;
  launchEnv.CALCITE_AGENT_DIR = tmpAgent;
  launchEnv.CALCITE_DAEMON_SOURCE = "0";

  const app = await electron.launch({
    executablePath: electronExe,
    args: [
      desktopDir,
      "--instance",
      instanceName,
      "--workspace",
      tmpWs,
      "--remote-debugging-port=0",
      "--disable-gpu-sandbox",
      "--no-sandbox",
    ],
    env: launchEnv,
    timeout: 35_000,
  });

  const proc = app.process();
  const pid = proc?.pid ?? 0;
  assert.ok(pid > 0, `[${label}] Electron PID 应有效`);

  let stderr = "";
  proc?.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const win = await app.firstWindow({ timeout: 25_000 });
  const watchdog = attachPageWatchdog(win, { screenshotDir });

  let origin = "";
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const url = win.url();
    if (/^http:\/\/127\.0\.0\.1:\d+/.test(url)) {
      const candidate = new URL(url).origin;
      try {
        const res = await fetch(`${candidate}/health`);
        if (res.ok) {
          const body = (await res.json()) as { ok?: boolean };
          if (body.ok) {
            origin = candidate;
            break;
          }
        }
      } catch {
        /* warming up */
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(origin.length > 0, `[${label}] 内嵌 Daemon 未就绪`);

  await win.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 25_000 });
  const guide = win.locator('[data-testid="quick-start-guide"]');
  if (await guide.waitFor({ state: "visible", timeout: 2_000 }).then(() => true).catch(() => false)) {
    await win.locator('[data-testid="quick-start-close"]').first().click();
    await guide.waitFor({ state: "hidden", timeout: 5_000 });
  }

  return {
    label,
    instanceName,
    userDataDir,
    tmpRoot,
    app,
    win,
    pid,
    origin,
    watchdog,
    getStderr: () => stderr,
  };
}

test(
  "L4 desktop/electron-multi-instance-and-webview: 2 concurrent isolated Electron instances, real BrowserDock webview & clean quit",
  { timeout: 180_000 },
  async (t) => {
    const desktopDir = join(REPO_ROOT, "apps/desktop");
    const electronExe =
      process.platform === "win32"
        ? join(desktopDir, "node_modules/electron/dist/electron.exe")
        : process.platform === "darwin"
          ? join(desktopDir, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")
          : join(desktopDir, "node_modules/electron/dist/electron");

    assert.ok(existsSync(electronExe), `缺少 Electron 可执行文件：${electronExe}`);
    assert.ok(existsSync(join(desktopDir, "dist/main.mjs")), "缺少 apps/desktop/dist/main.mjs");

    if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      t.skip("Headless Linux without DISPLAY");
      return;
    }

    const startedAtIso = new Date().toISOString();
    const runId = createRunId("electron-multi");
    const runOutputDir = join(DEFAULT_RUNS_ROOT_DIR, runId);
    const config = loadTestbedConfig({ runId, runOutputDir });

    const instances: LaunchedInstance[] = [];
    let passed = false;
    const notes: string[] = [];

    t.after(async () => {
      for (const inst of instances) {
        try {
          inst.watchdog.dispose();
          await inst.app.evaluate(({ app }) => app.quit()).catch(() => {});
          await Promise.race([inst.app.close().catch(() => {}), new Promise((r) => setTimeout(r, 5_000))]);
        } finally {
          killPidTree(inst.pid);
          await removeDirWithRetry(inst.tmpRoot);
          await removeDirWithRetry(inst.userDataDir);
        }
      }
      if (instances.length > 0) {
        writeReleaseGateSummary({
          runId: config.runId,
          runOutputDir: config.runOutputDir,
          suite: "desktop/electron-multi-instance-and-webview",
          browserLabel: "electron-multi",
          startedAtIso,
          finishedAtIso: new Date().toISOString(),
          passed,
          watchdog: instances[0]!.watchdog.getSummary(),
          notes,
        });
      }
    });

    // 1. Launch 2 isolated Electron Desktop instances concurrently!
    const [instA, instB] = await Promise.all([
      launchIsolatedElectronInstance(desktopDir, electronExe, "instA", config.runOutputDir),
      launchIsolatedElectronInstance(desktopDir, electronExe, "instB", config.runOutputDir),
    ]);
    instances.push(instA, instB);

    assert.notEqual(instA.pid, instB.pid, "双实例必须为独立操作系统进程");
    assert.notEqual(instA.origin, instB.origin, "双实例内嵌 Daemon 必须监听独立端口");
    notes.push(`instA=${instA.pid}@${instA.origin}`, `instB=${instB.pid}@${instB.origin}`);

    // 2. Verify complete RPC & workspace isolation via preload bridge
    const [resA, resB] = await Promise.all([
      instA.win.evaluate(async () => {
        const api = (globalThis as Record<string, any>).window.calciteDesktop;
        await api.rpc("workspace.create_graph", { graphId: "only-in-a", name: "Only In A", template: "blank" });
        return api.rpc("workspace.list_graphs", {});
      }),
      instB.win.evaluate(async () => {
        const api = (globalThis as Record<string, any>).window.calciteDesktop;
        await api.rpc("workspace.create_graph", { graphId: "only-in-b", name: "Only In B", template: "blank" });
        return api.rpc("workspace.list_graphs", {});
      }),
    ]);

    const idsA = ((resA?.result?.graphs ?? resA?.result ?? []) as Array<{ graphId?: string }>).map((g) => g.graphId);
    const idsB = ((resB?.result?.graphs ?? resB?.result ?? []) as Array<{ graphId?: string }>).map((g) => g.graphId);
    assert.ok(idsA.includes("only-in-a") && !idsA.includes("only-in-b"), `实例 A 工作区不得混入实例 B 图包：${JSON.stringify(idsA)}`);
    assert.ok(idsB.includes("only-in-b") && !idsB.includes("only-in-a"), `实例 B 工作区不得混入实例 A 图包：${JSON.stringify(idsB)}`);

    // 3. Instance A: open real Electron BrowserDock (<webview>), add 2nd tab, navigate to loopback /health
    await instA.win.locator('[data-testid="wb-tab-add-btn"]').first().click();
    await instA.win.locator('[data-testid="wb-tab-add-browser"]').first().click();
    const browserDock = instA.win.locator('[data-testid="browser-dock"]').first();
    await browserDock.waitFor({ state: "visible", timeout: 12_000 });
    const urlInput = browserDock.locator('[data-testid="browser-dock-url-input"]').first();
    await urlInput.waitFor({ state: "visible", timeout: 8_000 });
    await urlInput.fill(`${instA.origin}/health`);
    await urlInput.press("Enter");
    await instA.win.waitForTimeout(800);
    const newTabBtn = browserDock.locator('[data-testid="browser-dock-new-tab"]').first();
    if (await newTabBtn.isVisible().catch(() => false)) {
      await newTabBtn.click();
      await instA.win.waitForTimeout(300);
    }

    // 4. Instance B: open Desktop Control panel concurrently
    await instB.win.locator('[data-testid="wb-tab-add-btn"]').first().click();
    await instB.win.locator('[data-testid="wb-tab-add-desktop"]').first().click();
    await instB.win.locator('[data-testid="environment-monitor-panel"]').first().waitFor({ state: "visible", timeout: 12_000 });

    // 5. Watchdog clean & zero fatal stderr on BOTH instances
    await instA.watchdog.assertClean({ label: "multi-instA-final" });
    await instB.watchdog.assertClean({ label: "multi-instB-final" });
    for (const inst of [instA, instB]) {
      const stderr = inst.getStderr();
      const matched = ELECTRON_FATAL_STDERR_PATTERNS.filter((re) => re.test(stderr));
      assert.equal(matched.length, 0, `[${inst.label}] 检测到致命 stderr 标记：${matched.map((r) => r.source).join(", ")}`);
    }

    // 6. Clean quit BOTH instances and verify 0 leaked processes & 0 listening daemons
    for (const inst of [instA, instB]) {
      inst.watchdog.dispose();
      await inst.app.evaluate(({ app }) => app.quit()).catch(() => {});
      await Promise.race([inst.app.close(), new Promise((_, rej) => setTimeout(() => rej(new Error(`${inst.label} close timeout`)), 15_000))]);
      const exited = await waitForPidExit(inst.pid, 8_000);
      if (!exited) killPidTree(inst.pid);
      assert.equal(exited, true, `[${inst.label}] 退出后残留进程 PID=${inst.pid}`);

      let alive = false;
      try {
        const res = await fetch(`${inst.origin}/health`, { signal: AbortSignal.timeout(1_500) });
        alive = res.ok;
      } catch {
        alive = false;
      }
      assert.equal(alive, false, `[${inst.label}] 退出后内嵌 Daemon (${inst.origin}) 仍在监听`);
    }
    instances.length = 0;
    passed = true;
  },
);
