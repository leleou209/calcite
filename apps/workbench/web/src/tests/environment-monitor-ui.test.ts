/**
 * 运行室「执行环境监视中心」与设置页电脑操控策略同步静态门禁测试。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readWorkbenchPagesSources, readWorkbenchShellSources } from "./support/read-sources.ts";

const WEB_SRC = resolve(import.meta.dirname, "..");

test("EnvironmentMonitorPanel satisfies UI gates and is wired into RunRoomHub, Shell & App", () => {
  const monitorSrc = readFileSync(resolve(WEB_SRC, "components/EnvironmentMonitorPanel.tsx"), "utf8");
  const pagesSrc = readWorkbenchPagesSources();
  const shellSrc = readWorkbenchShellSources();
  const appSrc = readWorkbenchShellSources();
  const compSrc = readFileSync(resolve(WEB_SRC, "components/BuiltinComponentsWorkspace.tsx"), "utf8");

  // 1. RunRoomHub exposes 5th tab "environments", and App routes environments directly into desktop tab
  assert.match(pagesSrc, /data-testid="runroom-tab-environments"/);
  assert.match(pagesSrc, /<EnvironmentMonitorPanel/);
  assert.match(shellSrc, /testId:\s*"topbar-desktop-env-btn"/);
  assert.match(appSrc, /sub === "environments"[\s\S]*?openKindTab\("desktop"\)/);
  assert.match(appSrc, /<EnvironmentMonitorPanel/);

  // 2. EnvironmentMonitorPanel wires env.* RPCs
  for (const rpcName of ["env.list", "env.observe", "env.pause", "env.resume", "env.takeover", "env.release_takeover", "env.dispose"]) {
    assert.ok(monitorSrc.includes(rpcName), `EnvironmentMonitorPanel missing RPC ${rpcName}`);
  }

  // 3. Settings -> Built-in Components syncs visibility, mouse pause, and multiInstance to Daemon
  assert.match(compSrc, /executionVisibility:\s*nextVis/);
  assert.match(compSrc, /pauseOnUserMouseMove:\s*checked/);
  assert.match(compSrc, /multiInstance:\s*nextMi/);

  // 4. Strict UI standards: zero native select, zero hardcoded pure white/black hex, zero emoji
  assert.doesNotMatch(monitorSrc, /<select[\s>]/i);
  assert.doesNotMatch(monitorSrc, /#(?:fff|ffffff|000|000000)\b/i);
  assert.doesNotMatch(monitorSrc, /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
});
