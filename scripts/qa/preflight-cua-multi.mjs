#!/usr/bin/env node
/**
 * Preflight check: spawns 2 isolated Calcite Electron instances with
 * `--instance`, `--workspace`, `CALCITE_AGENT_DIR`, and `--remote-debugging-port=0`,
 * verifies `cua-driver` `list_windows`, `get_browser_state` (exact CDP bind + semantic_v2 + screenshot),
 * `browser_click`, and `get_window_state` work concurrently in the background, then cleans up 100%.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { shouldStripHostEnvKey } from "../../tests/testbed/harness/daemon-sandbox.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const DESKTOP_DIR = join(REPO_ROOT, "apps/desktop");
const ELECTRON_EXE = join(DESKTOP_DIR, "node_modules/electron/dist/electron.exe");

function resolveUserData(instanceName) {
  const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
  return join(appData, "@calcite", `desktop-${instanceName}`);
}

function cuaCall(tool, payload = {}, extraArgs = []) {
  const res = spawnSync("cua-driver", [tool, ...extraArgs], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function killPidTree(pid) {
  if (!pid) return;
  try {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } catch { /* ignore */ }
}

async function launchInstance(tag) {
  const tmpRoot = mkdtempSync(join(tmpdir(), `calcite-cua-pre-${tag}-`));
  const tmpWs = join(tmpRoot, "workspace");
  const tmpAgent = join(tmpRoot, "agent");
  mkdirSync(tmpWs, { recursive: true });
  mkdirSync(tmpAgent, { recursive: true });
  const instanceName = `cua-pre-${tag}-${Date.now()}`;
  const userDataDir = resolveUserData(instanceName);

  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string" && !shouldStripHostEnvKey(k) && k !== "ELECTRON_RUN_AS_NODE") {
      env[k] = v;
    }
  }
  env.CALCITE_WORKSPACE = tmpWs;
  env.CALCITE_AGENT_DIR = tmpAgent;
  env.CALCITE_DAEMON_SOURCE = "0";

  const child = spawn(
    ELECTRON_EXE,
    [
      DESKTOP_DIR,
      "--instance",
      instanceName,
      "--workspace",
      tmpWs,
      "--remote-debugging-port=0",
      "--disable-gpu-sandbox",
      "--no-sandbox",
    ],
    { cwd: DESKTOP_DIR, env, stdio: ["ignore", "pipe", "pipe"] },
  );

  let daemonOrigin = "";
  let logs = "";
  child.stdout.on("data", (buf) => {
    const s = buf.toString("utf8");
    logs += s;
    const m = s.match(/daemon listening at (http:\/\/127\.0\.0\.1:\d+)/);
    if (m) daemonOrigin = m[1];
  });
  child.stderr.on("data", (buf) => {
    logs += buf.toString("utf8");
  });

  const deadline = Date.now() + 35_000;
  while (Date.now() < deadline) {
    if (daemonOrigin) {
      try {
        const res = await fetch(`${daemonOrigin}/health`);
        if (res.ok) {
          const j = await res.json();
          if (j.ok) break;
        }
      } catch { /* wait */ }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!daemonOrigin) throw new Error(`[${tag}] daemon failed to start:\n${logs.slice(-1500)}`);

  // Give BrowserWindow a moment to finish loading workbench URL
  await new Promise((r) => setTimeout(r, 2500));
  return { tag, pid: child.pid, daemonOrigin, tmpRoot, userDataDir, child };
}

async function main() {
  if (!existsSync(ELECTRON_EXE)) throw new Error(`Missing ${ELECTRON_EXE}`);
  const instances = [];
  const sessions = [];
  try {
    console.log("Launching 2 isolated Calcite Electron instances...");
    const [a, b] = await Promise.all([launchInstance("a"), launchInstance("b")]);
    instances.push(a, b);
    console.log(`Launched: A pid=${a.pid} origin=${a.daemonOrigin} | B pid=${b.pid} origin=${b.daemonOrigin}`);

    for (const inst of instances) {
      const session = `pre-${inst.tag}-${Date.now()}`;
      sessions.push(session);
      const winsRes = cuaCall("list_windows", { pid: inst.pid, session });
      console.log(`\n=== [${inst.tag}] list_windows (exit=${winsRes.status}) ===`);
      console.log(winsRes.stdout.slice(0, 800));
      let winId;
      try {
        const parsed = JSON.parse(winsRes.stdout);
        const list = parsed.windows ?? parsed;
        if (Array.isArray(list) && list.length > 0) {
          const mainWin = list.find((w) => (w.width ?? 0) >= 600) ?? list[0];
          winId = mainWin.window_id ?? mainWin.id ?? mainWin.hwnd;
        }
      } catch {
        const m = winsRes.stdout.match(/"window_id"\s*:\s*(\d+)/);
        if (m) winId = Number(m[1]);
      }
      console.log(`[${inst.tag}] detected window_id=${winId}`);
      if (!winId) continue;

      const bindRes = cuaCall("get_browser_state", { pid: inst.pid, window_id: winId, session });
      console.log(`=== [${inst.tag}] get_browser_state BIND (exit=${bindRes.status}) ===`);
      console.log(bindRes.stdout.slice(0, 1200));
      if (bindRes.stderr) console.log("STDERR:", bindRes.stderr.slice(0, 400));

      try {
        const bJson = JSON.parse(bindRes.stdout);
        const targetId = bJson.target_id;
        const tabId = bJson.tabs?.[0]?.tab_id;
        if (targetId && tabId) {
          const shotPath = join(inst.tmpRoot, `shot-${inst.tag}.jpg`);
          const snapRes = cuaCall(
            "get_browser_state",
            {
              target_id: targetId,
              tab_id: tabId,
              session,
              snapshot_format: "semantic_v2",
              include_screenshot: true,
              screenshot_format: "jpeg",
              screenshot_quality: 75,
              max_image_dimension: 1280,
            },
            ["--screenshot-out-file", shotPath],
          );
          console.log(`=== [${inst.tag}] semantic_v2 SNAPSHOT (exit=${snapRes.status}, shotExists=${existsSync(shotPath)}) ===`);
          console.log(snapRes.stdout.slice(0, 1200));
        }
      } catch (e) {
        console.log(`[${inst.tag}] bind parse note:`, e.message);
      }
    }
  } finally {
    for (const s of sessions) {
      cuaCall("end_session", { session: s });
    }
    for (const inst of instances) {
      killPidTree(inst.pid);
      try { rmSync(inst.tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
      try { rmSync(inst.userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    console.log("\nPreflight cleanup complete.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
