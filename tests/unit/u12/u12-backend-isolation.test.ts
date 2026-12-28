/**
 * U12 后端模块化与隔离契约单元测试：
 * 1. `desktop-driver.ts` 行数门禁（<= 1,200 行）与拆分后 `POWERSHELL_BOOTSTRAP` 完整性；
 * 2. `browser-tools.ts` 隔离浏览器桥工厂（`createIsolatedBrowserBridge`）按 `sessionKey` 独立路由且向后兼容；
 * 3. `execution-environment-manager.ts` 全局急停熔断总线：多订阅扇出、幂等防重广播、取消订阅与解除恢复。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_DESKTOP_CONTROL_SETTINGS, type BrowserBridge, type DesktopBridge } from "@calcite/contract";
import { buildBrowserTools } from "../../../packages/node-agent/src/browser-tools.ts";
import {
  POWERSHELL_BOOTSTRAP,
  READY_MARKER,
  RESULT_PREFIX,
} from "../../../packages/node-agent/src/desktop/driver-helpers.ts";
import { createDaemonEnvironmentManager } from "../../../apps/daemon/src/execution-environment-manager.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

function makeStubBrowserBridge(label: string): BrowserBridge & { visited: string[] } {
  const visited: string[] = [];
  return {
    visited,
    async getState() {
      return { attached: true, url: visited.at(-1) ?? "about:blank", title: label, loading: false, canGoBack: false, canGoForward: false };
    },
    async navigate(url) {
      visited.push(url);
      return { ok: true, action: "navigate", url, title: `${label}:${url}` };
    },
    async snapshot() {
      return {
        url: visited.at(-1) ?? "about:blank",
        title: label,
        markdown: label,
        elements: [],
        links: [],
        capturedAt: Date.now(),
      };
    },
    async screenshot() {
      return { base64: "", width: 1, height: 1, url: visited.at(-1) ?? "about:blank", title: label };
    },
    async click() { return { ok: true, action: "click" }; },
    async type() { return { ok: true, action: "type" }; },
    async select() { return { ok: true, action: "select" }; },
    async scroll() { return { ok: true, action: "scroll" }; },
    async wait() { return { ok: true, action: "wait" }; },
    async evaluate() { return { ok: true, action: "eval", result: label }; },
  };
}

function makeStubDesktopBridge(): DesktopBridge {
  const emptyBounds = { x: 0, y: 0, width: 0, height: 0 };
  return {
    getStatus: () => ({
      platform: process.platform,
      supported: false,
      enabled: false,
      emergencyStopped: false,
      killSwitchHint: "Ctrl+Shift+Alt+X",
    }),
    emergencyStop: () => {},
    resetEmergencyStop: () => {},
    async listWindows() { return []; },
    async focusWindow() { return { ok: false, error: "stub" }; },
    async getUiTree() { return { window: null, elements: [] }; },
    async invokeElement() { return { ok: false, error: "stub" }; },
    async screenshot() { return { ok: false, base64: "", width: 0, height: 0, error: "stub" }; },
    async screenshotEx() {
      return { ok: false, base64: "", width: 0, height: 0, bounds: emptyBounds, displayScale: 1, captureSource: "window-screen", error: "stub" };
    },
    async captureRegion() {
      return { ok: false, base64: "", width: 0, height: 0, bounds: emptyBounds, displayScale: 1, captureSource: "window-screen", error: "stub" };
    },
    async click() { return { ok: false, error: "stub" }; },
    async drag() { return { ok: false, error: "stub" }; },
    async typeText() { return { ok: false, error: "stub" }; },
    async hotkey() { return { ok: false, error: "stub" }; },
    async scroll() { return { ok: false, error: "stub" }; },
    async clipboardRead() { return ""; },
    async clipboardWrite() { return { ok: true }; },
    async launchApp() { return { ok: false, error: "stub" }; },
  };
}

test("desktop-driver.ts stays <= 1,200 lines and preserves full POWERSHELL_BOOTSTRAP", () => {
  const driverSrc = readFileSync(path.join(REPO_ROOT, "packages/node-agent/src/desktop-driver.ts"), "utf8");
  const lines = driverSrc.split(/\r?\n/).length;
  assert.ok(lines <= 1200, `desktop-driver.ts has ${lines} lines (limit: 1200)`);
  assert.match(driverSrc, /export function createWindowsDesktopDriver/);
  assert.ok(POWERSHELL_BOOTSTRAP.includes("public static class CalciteDesktopNative"));
  assert.ok(POWERSHELL_BOOTSTRAP.includes("CaptureScreenshotEx"));
  assert.ok(POWERSHELL_BOOTSTRAP.includes("function Invoke-CalciteDesktopCmd"));
  assert.ok(POWERSHELL_BOOTSTRAP.includes(READY_MARKER));
  assert.ok(POWERSHELL_BOOTSTRAP.includes(RESULT_PREFIX));
});

test("browser-tools supports isolated per-session bridges via createIsolatedBrowserBridge", async () => {
  const ws = mkdtempSync(path.join(tmpdir(), "calcite-u12-browser-"));
  try {
    const createdBySession = new Map<string, ReturnType<typeof makeStubBrowserBridge>>();
    const provider = {
      async createIsolatedBrowserBridge(scope: { runId?: string; nodeUid?: string; sessionKey: string }) {
        const bridge = makeStubBrowserBridge(scope.sessionKey);
        createdBySession.set(scope.sessionKey, bridge);
        return bridge;
      },
    };

    const toolsA = buildBrowserTools({
      workspaceDir: ws,
      allowedToolIds: ["browser_navigate"],
      contextProvider: provider,
      isolatedScope: { runId: "r1", nodeUid: "n1", sessionKey: "session-a" },
    });
    const toolsB = buildBrowserTools({
      workspaceDir: ws,
      allowedToolIds: ["browser_navigate"],
      contextProvider: provider,
      isolatedScope: { runId: "r1", nodeUid: "n2", sessionKey: "session-b" },
    });

    await toolsA[0]!.execute("call-a", { url: "https://example.com/a" }, undefined, undefined, undefined as never);
    await toolsB[0]!.execute("call-b", { url: "https://example.com/b" }, undefined, undefined, undefined as never);

    assert.deepEqual(createdBySession.get("session-a")?.visited, ["https://example.com/a"]);
    assert.deepEqual(createdBySession.get("session-b")?.visited, ["https://example.com/b"]);
    assert.equal(createdBySession.size, 2);

    // Backwards compatibility: direct bridge still works without contextProvider
    const fallback = makeStubBrowserBridge("legacy");
    const legacyTools = buildBrowserTools({
      workspaceDir: ws,
      allowedToolIds: ["browser_navigate"],
      bridge: fallback,
    });
    await legacyTools[0]!.execute("call-legacy", { url: "https://example.com/legacy" }, undefined, undefined, undefined as never);
    assert.deepEqual(fallback.visited, ["https://example.com/legacy"]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("execution-environment-manager emergency stop bus is idempotent and fans out cleanly", async () => {
  const ws = mkdtempSync(path.join(tmpdir(), "calcite-u12-env-"));
  try {
    const handle = createDaemonEnvironmentManager({
      desktopDriver: makeStubDesktopBridge(),
      getDesktopSettings: () => ({ ...DEFAULT_DESKTOP_CONTROL_SETTINGS }),
      getWorkspaceDir: () => ws,
    });

    const eventsA: Array<{ active: boolean; reason: string }> = [];
    const eventsB: Array<{ active: boolean; reason: string }> = [];
    const unsubA = handle.subscribeEmergencyStop((e) => eventsA.push({ active: e.active, reason: e.reason }));
    handle.subscribeEmergencyStop(() => {
      throw new Error("boom listener must not block peers");
    });
    handle.subscribeEmergencyStop((e) => eventsB.push({ active: e.active, reason: e.reason }));

    assert.equal(handle.isGlobalEmergencyStopped(), false);
    await handle.triggerGlobalEmergencyStop("hotkey");
    await handle.triggerGlobalEmergencyStop("duplicate-call");

    assert.equal(handle.isGlobalEmergencyStopped(), true);
    assert.equal(handle.manager.isEmergencyStopped(), true);
    assert.deepEqual(eventsA, [{ active: true, reason: "hotkey" }]);
    assert.deepEqual(eventsB, [{ active: true, reason: "hotkey" }]);

    unsubA();
    await handle.resetGlobalEmergencyStop();
    await handle.resetGlobalEmergencyStop();

    assert.equal(handle.isGlobalEmergencyStopped(), false);
    assert.equal(eventsA.length, 1);
    assert.deepEqual(eventsB, [
      { active: true, reason: "hotkey" },
      { active: false, reason: "reset" },
    ]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
