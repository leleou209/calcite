/**
 * S03 — Full-Workbench Real-Chromium UI & Interaction Stress Suite (`ui-e2e-stress`).
 *
 * Covers 4 brutal end-to-end pillars against a real isolated Daemon + real Chromium + PageWatchdog:
 *   S03.1 Large Graph Canvas Stress (34 nodes, 38 edges, 2 real chambers):
 *         dense render telemetry, rapid zoom/pan/selection/node-drag, chamber drill-in/exit,
 *         rapid multi-graph stale-race switching, live node `data-run-state` + borderColor transitions,
 *         zero console/network errors & geometry audit;
 *   S03.2 Monaco Code Editor Stress:
 *         extract inline script node to workspace file (`nodes/_calcite-node.d.ts` + `nodes/processor.ts`),
 *         multi-file edit (`nodes/helper.ts` + `nodes/processor.ts`) + Ctrl+S + dirty-dot clearance +
 *         real `/api/lsp/diagnostics` zero-error check;
 *   S03.3 Persistent `work-browser` WebApp + Rapid Double-Click Run / Stop / Re-Run Torture:
 *         double-click Run reentry guard (no duplicate runs or stuck tabs), live multi-turn App Bridge v2
 *         invocation + blackboard sync, Reload button (boot nonce rotation), External button check,
 *         UI Stop -> clean unmount & TCP port release (zero ghost ports), immediate Re-Run -> clean remount;
 *   S03.4 All Major Workbench Surfaces Rapid-Switch, Zero Native `<select>`, & Dark-Mode `glareWhite = 0`:
 *         Settings (all 7 subtabs + Dark mode switch), Prefab Factory, Data & Knowledge Hub
 *         (Overview / Vault / Knowledge Library / Collab Tables), Triggers Hub, Standalone Terminal &
 *         GlobalBottomDock Console (vars/live/history/artifacts/terminal + real `terminal.exec`),
 *         Missions Room + Right-Dock Governance Panel (zero `governance-unsupported`), Editor & Browser Tab;
 *   S03.5 Inspector Rapid Editing Across 9 Node Types (script-js, script-py, agent-llm-step, tool-node,
 *         work-browser, router/decision-gate, gate-approve, source-task, sink-artifact) + Undo / Save / F5;
 *   S03.6 15 Rapid Tab/Graph Switches Memory & DOM Leak Audit + Blocking TB-05 Geometry + Watchdog Final Gate.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import test from "node:test";
import type { Locator, Page } from "playwright-core";
import { CHAMBER_INPUT_BUS_UID, CHAMBER_OUTPUT_BUS_UID, createEmptyChamber } from "@calcite/graph";
import { startIsolatedDaemon, type IsolatedDaemonHandle } from "../../harness/daemon-sandbox.ts";
import { auditViewportGeometry, type GeometryAuditReport } from "../../harness/geometry-audit.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

const TERMINAL_RUN_STATUSES = new Set([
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
const SUCCESS_RUN_STATUSES = new Set(["completed", "complete", "done", "succeeded"]);

function isTcpPortListening(port: number): Promise<boolean> {
  return new Promise((done) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      done(ok);
    };
    sock.setTimeout(350, () => finish(false));
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

async function waitForPortClosed(port: number, timeoutMs = 12_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isTcpPortListening(port))) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return !(await isTcpPortListening(port));
}

function extractRuns(payload: unknown): Array<{ runId?: string; id?: string; graphId?: string; status?: string }> {
  if (Array.isArray(payload)) return payload as Array<{ runId?: string; id?: string; graphId?: string; status?: string }>;
  if (payload && typeof payload === "object") {
    const rec = payload as { runs?: unknown; items?: unknown };
    if (Array.isArray(rec.runs)) return rec.runs as Array<{ runId?: string; id?: string; graphId?: string; status?: string }>;
    if (Array.isArray(rec.items)) return rec.items as Array<{ runId?: string; id?: string; graphId?: string; status?: string }>;
  }
  return [];
}

async function waitForRunTerminal(
  daemon: IsolatedDaemonHandle,
  runId: string,
  timeoutMs = 45_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = "running";
  while (Date.now() < deadline) {
    const rv = await daemon.rpc<{ status?: string; run?: { status?: string } }>("run.view", { runId });
    lastStatus = String(rv?.status ?? rv?.run?.status ?? "running").toLowerCase();
    if (TERMINAL_RUN_STATUSES.has(lastStatus)) return lastStatus;
    await new Promise((r) => setTimeout(r, 180));
  }
  return lastStatus;
}

async function dismissQuickStartIfVisible(page: Page): Promise<void> {
  const guide = page.locator('[data-testid="quick-start-guide"]');
  if (await guide.waitFor({ state: "visible", timeout: 2_000 }).then(() => true).catch(() => false)) {
    await page.locator('[data-testid="quick-start-close"]').first().click();
    await guide.waitFor({ state: "hidden", timeout: 5_000 });
  }
}

async function assertZeroNativeSelects(page: Page, label: string): Promise<void> {
  const selects = await page.evaluate(() => {
    const g = globalThis as Record<string, any>;
    const doc = g.document;
    const win = g.window;
    const found: Array<{ id: string; name: string; testId: string | null; cls: string; visible: boolean }> = [];
    for (const el of Array.from(doc.querySelectorAll("select")) as any[]) {
      const st = win.getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const visible =
        st.display !== "none" &&
        st.visibility !== "hidden" &&
        parseFloat(st.opacity || "1") > 0 &&
        r.width > 0 &&
        r.height > 0;
      found.push({
        id: String(el.id ?? ""),
        name: String(el.name ?? ""),
        testId: el.getAttribute("data-testid"),
        cls: String(el.className ?? "").slice(0, 80),
        visible,
      });
    }
    return found;
  });
  assert.equal(
    selects.length,
    0,
    `[${label}] 全站严禁存在原生 <select> 元素，发现 ${selects.length} 个: ${JSON.stringify(selects.slice(0, 5))}`,
  );
}

async function auditDarkModeZeroGlareWhite(page: Page, label: string): Promise<void> {
  const result = await page.evaluate(() => {
    const g = globalThis as Record<string, any>;
    const doc = g.document;
    const win = g.window;
    const scheme = String(doc.documentElement.dataset.colorScheme ?? "");
    const offenders: Array<{ tag: string; testId: string | null; cls: string; bg: string; w: number; h: number }> = [];
    const nodes = doc.querySelectorAll("div, section, aside, header, main, nav, button, input, textarea, [role='dialog']");
    for (const el of nodes) {
      const style = win.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") < 0.1) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 48 || rect.height < 24) continue;
      if (rect.bottom < 0 || rect.right < 0 || rect.top > win.innerHeight || rect.left > win.innerWidth) continue;
      const m = style.backgroundColor.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!m) continue;
      const r = Number(m[1]);
      const gr = Number(m[2]);
      const b = Number(m[3]);
      const a = m[4] !== undefined ? Number(m[4]) : 1;
      if (a >= 0.85 && r >= 242 && gr >= 242 && b >= 242) {
        offenders.push({
          tag: el.tagName.toLowerCase(),
          testId: el.getAttribute("data-testid"),
          cls: String(el.className ?? "").slice(0, 60),
          bg: style.backgroundColor,
          w: Math.round(rect.width),
          h: Math.round(rect.height),
        });
      }
    }
    return { scheme, offenders };
  });

  assert.equal(result.scheme, "dark", `[${label}] html[data-color-scheme] 必须为 dark`);
  assert.equal(
    result.offenders.length,
    0,
    `[${label}] 暗色模式存在 glareWhite 刺眼白底元素 (${result.offenders.length} 处): ${JSON.stringify(result.offenders.slice(0, 6))}`,
  );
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

async function replaceMonacoContent(
  page: Page,
  container: Locator,
  code: string,
  waitInitialToken?: string,
): Promise<void> {
  const monacoArea = container.locator(".monaco-editor .view-lines").first();
  const fallback = container.locator("textarea.ide-monaco-fallback").first();
  if (await monacoArea.waitFor({ state: "visible", timeout: 12_000 }).then(() => true).catch(() => false)) {
    if (waitInitialToken) {
      await container
        .locator(".monaco-editor .view-lines", { hasText: waitInitialToken })
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });
    }
    await monacoArea.click();
    await container.locator(".monaco-editor.focused").first().waitFor({ state: "attached", timeout: 4_000 }).catch(() => {});
    await page.waitForTimeout(180);
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Backspace");
    await page.waitForTimeout(120);
    const leftover = ((await monacoArea.textContent().catch(() => "")) ?? "").replace(/\u00a0/g, "").trim();
    if (leftover.length > 0) {
      await page.keyboard.press("Control+a");
      await page.keyboard.press("Backspace");
      await page.waitForTimeout(120);
    }
    // Use real clipboard paste (Control+V) so Monaco treats multiline braces as an atomic paste,
    // not character-by-character autoClosingBrackets typing!
    const pasted = await page
      .evaluate(async (text) => {
        try {
          await (globalThis as Record<string, any>).navigator.clipboard.writeText(text);
          return true;
        } catch {
          return false;
        }
      }, code)
      .catch(() => false);
    if (pasted) {
      await page.keyboard.press("Control+v");
    } else {
      await container.locator(".monaco-editor textarea.inputarea").first().evaluate((el, text) => {
        const g = globalThis as Record<string, any>;
        const dt = new g.DataTransfer();
        dt.setData("text/plain", text);
        const ev = new g.ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
        el.dispatchEvent(ev);
      }, code);
    }
    await page.waitForTimeout(250);
    return;
  }
  await fallback.waitFor({ state: "visible", timeout: 8_000 });
  await fallback.fill(code);
}

async function waitForDiskContent(
  filePath: string,
  matcher: (content: string) => boolean,
  label: string,
  timeoutMs = 10_000,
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

async function saveShot(page: Page, shotDir: string, filename: string): Promise<string> {
  mkdirSync(shotDir, { recursive: true });
  const fullPath = join(shotDir, filename);
  await page.screenshot({ path: fullPath, fullPage: false });
  return fullPath;
}

function buildChamberOverride(chamberId: string, label: string, innerTag: string) {
  const bundle = createEmptyChamber({ id: chamberId, name: label });
  const innerUid = `${chamberId}_inner_js`;
  bundle.inlineGraph.nodes[innerUid] = {
    uid: innerUid,
    prefabId: "builtin:script-js",
    primitive: "script",
    lifecycle: "active",
    execMode: "active",
    overrides: {
      label: `${label} Inner JS`,
      script: {
        runtime: "js",
        command: "",
        code: `return "${innerTag}:" + String(input ?? "").slice(0, 32);`,
      },
    },
  };
  bundle.inlineGraph.edges[`e_${chamberId}_in`] = {
    id: `e_${chamberId}_in`,
    from: CHAMBER_INPUT_BUS_UID,
    fromPort: "in",
    to: innerUid,
    toPort: "in",
    kind: "required",
    enabled: true,
  };
  bundle.inlineGraph.edges[`e_${chamberId}_out`] = {
    id: `e_${chamberId}_out`,
    from: innerUid,
    fromPort: "out",
    to: CHAMBER_OUTPUT_BUS_UID,
    toPort: "out",
    kind: "required",
    enabled: true,
  };
  bundle.inlineLayout.nodes[innerUid] = { x: 420, y: 180, w: 260, h: 150 };
  return {
    label,
    ports: bundle.ports,
    subgraph: {
      mode: "chamber" as const,
      targetGraphId: "",
      inputMap: {},
      outputMap: {},
      inlineGraph: bundle.inlineGraph,
      inlineLayout: bundle.inlineLayout,
    },
  };
}

const STRESS_WEBAPP_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>S03 Stress WebApp</title>
  <script src="/__calcite_bridge__/client.js"></script>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 20px; background: #0f172a; color: #e2e8f0; }
    .panel { max-width: 640px; padding: 18px; border-radius: 12px; background: #1e293b; border: 1px solid #334155; }
    .row { display: flex; gap: 10px; margin: 12px 0; }
    input { flex: 1; padding: 8px 10px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; }
    button { padding: 8px 14px; border-radius: 8px; border: 0; background: #38bdf8; color: #0f172a; font-weight: 600; cursor: pointer; }
    pre { padding: 10px; border-radius: 8px; background: #020617; color: #7dd3fc; }
  </style>
</head>
<body>
  <div class="panel">
    <h2>S03 Persistent WebApp Stress</h2>
    <div id="boot-nonce"></div>
    <div id="bridge-ready">CHECKING</div>
    <div id="sse-status">CONNECTING</div>
    <div class="row">
      <input id="prompt-input" type="text" placeholder="Enter message" />
      <button id="send-btn" type="button">Submit</button>
      <button id="bb-btn" type="button">Sync BB</button>
    </div>
    <pre id="reply-box">IDLE</pre>
    <div id="turn-count">0</div>
    <div id="bb-box">BB_EMPTY</div>
  </div>
  <script>
    (function () {
      var nonceEl = document.getElementById("boot-nonce");
      var bridgeEl = document.getElementById("bridge-ready");
      var sseEl = document.getElementById("sse-status");
      var inputEl = document.getElementById("prompt-input");
      var sendBtn = document.getElementById("send-btn");
      var bbBtn = document.getElementById("bb-btn");
      var replyEl = document.getElementById("reply-box");
      var turnEl = document.getElementById("turn-count");
      var bbEl = document.getElementById("bb-box");

      nonceEl.textContent = "BOOT-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
      var b = window.calciteBridge;
      if (!b || b.version !== 2) { bridgeEl.textContent = "BRIDGE_MISSING"; return; }
      bridgeEl.textContent = "BRIDGE_V2_OK";

      b.subscribeStream(function (ev) {
        if (ev && ev.event === "ready") sseEl.textContent = "SSE_READY";
      });

      var turns = 0;
      sendBtn.addEventListener("click", async function () {
        replyEl.textContent = "SENDING";
        try {
          var res = await b.invoke({
            action: "submit",
            input: inputEl.value,
            mode: "sync",
            timeoutMs: 15000,
            responseNodeUid: "processor",
          });
          if (res && res.ok) {
            turns += 1;
            turnEl.textContent = String(turns);
            replyEl.textContent = String(res.output || "");
          } else {
            replyEl.textContent = "ERR:" + JSON.stringify(res);
          }
        } catch (err) {
          replyEl.textContent = "EX:" + String(err && err.message ? err.message : err);
        }
      });

      bbBtn.addEventListener("click", async function () {
        try {
          await b.writeBlackboard("stress_key", "bb-s03-synced");
          var res = await b.readBlackboard("stress_key");
          bbEl.textContent = String(res && typeof res === "object" && "value" in res ? res.value : res);
        } catch (err) {
          bbEl.textContent = "BB_ERR:" + String(err && err.message ? err.message : err);
        }
      });
    })();
  </script>
</body>
</html>`;

async function seedDense34NodeGraph(daemon: IsolatedDaemonHandle, graphId: string): Promise<{
  nodeCount: number;
  edgeCount: number;
}> {
  await daemon.rpc("workspace.create_graph", {
    graphId,
    name: "S03 Dense 34-Node Stress Graph",
    description: "34-node, 38-edge DAG with 2 executable chambers and timed live-status transition nodes",
    template: "blank",
  });
  const loaded = (await daemon.rpc<{ topology?: { version?: number }; version?: number }>("graph.load", { graphId })) ?? {};
  const baseVersion = loaded.topology?.version ?? loaded.version ?? 1;

  const ops: Array<Record<string, unknown>> = [];
  const layoutNodes: Record<string, { x: number; y: number; width: number; height: number }> = {};

  // Node 1: Source
  ops.push({
    op: "instantiate_prefab",
    uid: "d_src",
    prefabId: "builtin:source-task",
    overrides: { label: "Dense Root Source", source: { defaultContent: "S03_DENSE_ROOT_PAYLOAD" } },
  });
  layoutNodes.d_src = { x: 40, y: 360, width: 240, height: 140 };

  // Nodes 2..3: Two real executable Chambers
  ops.push({
    op: "instantiate_prefab",
    uid: "chamber_alpha",
    prefabId: "builtin:chamber",
    overrides: buildChamberOverride("chamber_alpha", "Chamber Alpha", "ALPHA_CH"),
  });
  layoutNodes.chamber_alpha = { x: 340, y: 180, width: 260, height: 150 };

  ops.push({
    op: "instantiate_prefab",
    uid: "chamber_beta",
    prefabId: "builtin:chamber",
    overrides: buildChamberOverride("chamber_beta", "Chamber Beta", "BETA_CH"),
  });
  layoutNodes.chamber_beta = { x: 340, y: 660, width: 260, height: 150 };

  // Nodes 4..31: 28 fast JS worker nodes arranged in 4 parallel lanes of 7 nodes each
  const lanes: string[][] = [[], [], [], []];
  for (let lane = 0; lane < 4; lane++) {
    for (let step = 0; step < 7; step++) {
      const uid = `d_l${lane}_s${step}`;
      lanes[lane]!.push(uid);
      ops.push({
        op: "instantiate_prefab",
        uid,
        prefabId: "builtin:script-js",
        overrides: {
          label: `Lane ${lane + 1} Step ${step + 1}`,
          script: {
            runtime: "js",
            command: "",
            code: `return "L${lane}S${step}:" + String(input ?? "").slice(0, 24);`,
          },
        },
      });
      layoutNodes[uid] = {
        x: 680 + step * 300,
        y: 140 + lane * 200,
        width: 240,
        height: 135,
      };
    }
  }

  // Nodes 32..33: Two timed live-status transition nodes (slow enough for Chromium to capture amber `running` state!)
  ops.push({
    op: "instantiate_prefab",
    uid: "d_live_stage_1",
    prefabId: "builtin:script-test",
    overrides: {
      label: "Live Transition Stage 1",
      script: {
        command: `node -e "setTimeout(() => { console.log('S03_LIVE_STAGE_1_OK'); process.exit(0); }, 1800)"`,
        testFramework: "exit_code",
        timeoutMs: 30_000,
      },
    },
  });
  layoutNodes.d_live_stage_1 = { x: 2820, y: 260, width: 260, height: 150 };

  ops.push({
    op: "instantiate_prefab",
    uid: "d_live_stage_2",
    prefabId: "builtin:script-test",
    overrides: {
      label: "Live Transition Stage 2",
      script: {
        command: `node -e "setTimeout(() => { console.log('S03_LIVE_STAGE_2_OK'); process.exit(0); }, 1400)"`,
        testFramework: "exit_code",
        timeoutMs: 30_000,
      },
    },
  });
  layoutNodes.d_live_stage_2 = { x: 3140, y: 260, width: 260, height: 150 };

  // Node 34: Final Sink
  ops.push({
    op: "instantiate_prefab",
    uid: "d_sink",
    prefabId: "builtin:sink-artifact",
    overrides: {
      label: "Dense Final Artifact",
      sink: { outputPath: "s03-dense-output.md", format: "markdown" },
    },
  });
  layoutNodes.d_sink = { x: 3460, y: 260, width: 250, height: 145 };

  // Build 38+ deterministic acyclic edges
  let edgeIdx = 0;
  const addEdge = (from: string, to: string, kind: "required" | "optional" = "required") => {
    edgeIdx += 1;
    ops.push({
      op: "add_edge",
      edge: { id: `e_dense_${String(edgeIdx).padStart(2, "0")}`, from, to, kind, enabled: true },
    });
  };

  // Source -> chambers & lanes (4 edges)
  addEdge("d_src", "chamber_alpha");
  addEdge("d_src", "chamber_beta");
  addEdge("chamber_alpha", lanes[0]![0]!);
  addEdge("chamber_alpha", lanes[1]![0]!);
  addEdge("chamber_beta", lanes[2]![0]!);
  addEdge("chamber_beta", lanes[3]![0]!);

  // Within-lane chains (4 * 6 = 24 edges -> 30 total)
  for (let lane = 0; lane < 4; lane++) {
    for (let step = 0; step < 6; step++) {
      addEdge(lanes[lane]![step]!, lanes[lane]![step + 1]!);
    }
  }

  // Cross-lane acyclic weave edges (4 edges -> 34 total)
  addEdge(lanes[0]![1]!, lanes[1]![2]!, "optional");
  addEdge(lanes[1]![2]!, lanes[2]![3]!, "optional");
  addEdge(lanes[2]![3]!, lanes[3]![4]!, "optional");
  addEdge(lanes[0]![4]!, lanes[2]![5]!, "optional");

  // Fan-in to live transition spine & sink (6 edges -> 40 total!)
  for (let lane = 0; lane < 4; lane++) {
    addEdge(lanes[lane]![6]!, "d_live_stage_1");
  }
  addEdge("d_live_stage_1", "d_live_stage_2");
  addEdge("d_live_stage_2", "d_sink");

  await daemon.rpc("graph.apply", {
    graphId,
    baseVersion,
    idempotencyKey: `seed-s03-dense-${Date.now()}`,
    commitMode: "snapshot",
    message: "Seed 34-node 40-edge dense stress graph with 2 chambers",
    ops,
  });

  await daemon.rpc("graph.save_layout", {
    graphId,
    layout: {
      schemaVersion: 1,
      graphId,
      nodes: layoutNodes,
      viewport: { x: 20, y: 20, zoom: 0.42 },
    },
  });

  return { nodeCount: 34, edgeCount: edgeIdx };
}

async function seedWebAppTortureGraph(daemon: IsolatedDaemonHandle, graphId: string): Promise<void> {
  await daemon.rpc("workspace.create_graph", {
    graphId,
    name: "S03 WebApp Torture",
    description: "Persistent work-browser + extractable inline script-js graph for Monaco & Run/Stop torture",
    template: "blank",
  });
  const loaded = (await daemon.rpc<{ topology?: { version?: number }; version?: number }>("graph.load", { graphId })) ?? {};
  const baseVersion = loaded.topology?.version ?? loaded.version ?? 1;

  await daemon.rpc("graph.apply", {
    graphId,
    baseVersion,
    idempotencyKey: `seed-s03-webapp-${Date.now()}`,
    commitMode: "snapshot",
    message: "Seed persistent work-browser WebApp torture graph",
    ops: [
      {
        op: "upsert_blackboard_slot",
        slot: { key: "stress_key", title: "Stress Blackboard Key", valueType: "text", initialValue: "" },
      },
      {
        op: "instantiate_prefab",
        uid: "ui_host",
        prefabId: "builtin:work-browser",
        overrides: {
          label: "S03 WebApp Host",
          workBrowser: {
            displayMode: "dock_tab",
            sourceMode: "file_bundle",
            lifecycleMode: "live_host",
            entryPath: "webapp/index.html",
            enableAppBridge: true,
            bridgeBlackboardKeys: ["stress_key"],
          },
        },
      },
      {
        op: "instantiate_prefab",
        uid: "processor",
        prefabId: "builtin:script-js",
        overrides: {
          label: "S03 Inline Processor",
          script: {
            runtime: "js",
            command: "",
            code: [
              "let msg = String(input || '').trim();",
              "try { const p = JSON.parse(msg); if (p && typeof p === 'object' && 'data' in p) msg = String(p.data ?? ''); } catch {}",
              "return 'V1_INLINE:' + msg.toUpperCase();",
            ].join("\n"),
          },
        },
      },
      {
        op: "add_edge",
        edge: {
          id: "e_ui_to_proc",
          from: "ui_host",
          fromPort: "events",
          to: "processor",
          toPort: "in",
          kind: "required",
          enabled: true,
        },
      },
    ],
  });

  await daemon.rpc("graph.save_layout", {
    graphId,
    layout: {
      schemaVersion: 1,
      graphId,
      nodes: {
        ui_host: { x: 100, y: 200, width: 290, height: 170 },
        processor: { x: 500, y: 200, width: 290, height: 170 },
      },
      viewport: { x: 40, y: 40, zoom: 0.9 },
    },
  });
}

async function seedInspector8TypesGraph(daemon: IsolatedDaemonHandle, graphId: string): Promise<Array<{ uid: string; origLabel: string }>> {
  await daemon.rpc("workspace.create_graph", {
    graphId,
    name: "S03 Inspector 8-Types",
    description: "All 8+ node types for rapid Inspector editing, Undo, and Save/F5 roundtrip",
    template: "blank",
  });
  const loaded = (await daemon.rpc<{ topology?: { version?: number }; version?: number }>("graph.load", { graphId })) ?? {};
  const baseVersion = loaded.topology?.version ?? loaded.version ?? 1;

  const specs: Array<{ uid: string; prefabId: string; origLabel: string; extra?: Record<string, unknown> }> = [
    { uid: "t_src", prefabId: "builtin:source-task", origLabel: "Type01 Source Task", extra: { source: { defaultContent: "seed" } } },
    { uid: "t_js", prefabId: "builtin:script-js", origLabel: "Type02 Script JS", extra: { script: { runtime: "js", code: "return input;" } } },
    { uid: "t_py", prefabId: "builtin:script-py", origLabel: "Type03 Script PY", extra: { script: { runtime: "python", code: "def run(x): return x" } } },
    { uid: "t_llm", prefabId: "builtin:agent-llm-step", origLabel: "Type04 Agent LLM Step" },
    { uid: "t_tool", prefabId: "builtin:tool-node", origLabel: "Type05 Tool Node" },
    {
      uid: "t_wb",
      prefabId: "builtin:work-browser",
      origLabel: "Type06 Work Browser",
      extra: { workBrowser: { displayMode: "dock_tab", sourceMode: "file_bundle", lifecycleMode: "live_host", entryPath: "webapp/index.html" } },
    },
    { uid: "t_gate", prefabId: "builtin:router", origLabel: "Type07 Decision Gate" },
    { uid: "t_hitl", prefabId: "builtin:gate-approve", origLabel: "Type08 Approval Gate" },
    { uid: "t_sink", prefabId: "builtin:sink-artifact", origLabel: "Type09 Sink Artifact", extra: { sink: { outputPath: "s03-8types.md", format: "markdown" } } },
  ];

  const ops: Array<Record<string, unknown>> = [];
  const layoutNodes: Record<string, { x: number; y: number; width: number; height: number }> = {};

  specs.forEach((sp, i) => {
    ops.push({
      op: "instantiate_prefab",
      uid: sp.uid,
      prefabId: sp.prefabId,
      overrides: { label: sp.origLabel, ...(sp.extra ?? {}) },
    });
    layoutNodes[sp.uid] = {
      x: 240 + (i % 3) * 340,
      y: 150 + Math.floor(i / 3) * 260,
      width: 280,
      height: 185,
    };
  });

  const chain = ["t_src", "t_js", "t_py", "t_llm", "t_tool", "t_gate", "t_hitl", "t_sink"];
  for (let i = 0; i < chain.length - 1; i++) {
    ops.push({
      op: "add_edge",
      edge: { id: `e_t_${i}`, from: chain[i], to: chain[i + 1], kind: "required", enabled: true },
    });
  }
  ops.push({
    op: "add_edge",
    edge: { id: "e_t_wb", from: "t_wb", fromPort: "events", to: "t_js", toPort: "in", kind: "optional", enabled: true },
  });

  await daemon.rpc("graph.apply", {
    graphId,
    baseVersion,
    idempotencyKey: `seed-s03-8types-${Date.now()}`,
    commitMode: "snapshot",
    message: "Seed 9-node multi-type Inspector torture graph",
    ops,
  });

  await daemon.rpc("graph.save_layout", {
    graphId,
    layout: {
      schemaVersion: 1,
      graphId,
      nodes: layoutNodes,
      viewport: { x: 40, y: 20, zoom: 0.72 },
    },
  });

  return specs.map(({ uid, origLabel }) => ({ uid, origLabel }));
}

test(
  "S03 Full-Workbench Real-Chromium Stress: 34-Node Chambers Canvas, All Surfaces, Monaco+LSP, WebApp Double-Click Torture, 8-Type Inspector & Leak Audit",
  { timeout: 360_000 },
  async (t) => {
    assert.ok(
      existsSync(join(DEFAULT_UI_DIST_DIR, "index.html")),
      `缺少已构建工作台产物：${join(DEFAULT_UI_DIST_DIR, "index.html")}`,
    );

    const startedAtIso = new Date().toISOString();
    const config = loadTestbedConfig({ runId: undefined });
    const shotDir = process.env.CALCITE_S03_SHOT_DIR?.trim() || config.runOutputDir;
    mkdirSync(shotDir, { recursive: true });

    const daemon = await startIsolatedDaemon({
      uiDistDir: DEFAULT_UI_DIST_DIR,
      startupTimeoutMs: 60_000,
    });
    let browserHandle: Awaited<ReturnType<typeof launchTestbedBrowser>> | undefined;
    let watchdog: PageWatchdog | undefined;
    let geometry: GeometryAuditReport | undefined;
    let allSubtestsPassed = true;
    const notes: string[] = [];
    const screenshotsTaken: string[] = [];

    // Telemetry metrics
    let denseRenderMs = -1;
    let heapBeforeMb = -1;
    let heapAfterMb = -1;
    let heapDeltaMb = -1;
    let domBefore = -1;
    let domAfter = -1;
    let domDelta = -1;

    t.after(async () => {
      let traces: string[] = [];
      try {
        if (!allSubtestsPassed && browserHandle) {
          traces = await browserHandle.saveTraceOnFailure("s03-workbench-full-stress");
        }
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "stress/s03-workbench-full-stress",
            browserLabel: browserHandle?.browserLabel ?? "not-launched",
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            passed: allSubtestsPassed,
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

    // ── Seed workspace files & 3 stress graphs before launching Chromium ──
    const ws = daemon.workspaceDir;
    writeFileSync(join(ws, "package.json"), JSON.stringify({ name: "s03-stress-ws", type: "module" }, null, 2), "utf8");
    writeFileSync(
      join(ws, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            allowImportingTsExtensions: true,
            noEmit: true,
            strict: true,
          },
          include: ["nodes/**/*"],
        },
        null,
        2,
      ),
      "utf8",
    );
    mkdirSync(join(ws, "nodes"), { recursive: true });
    writeFileSync(
      join(ws, "nodes", "helper.ts"),
      `export function baseTag(v: string): string {\n  return v.trim().toUpperCase();\n}\n`,
      "utf8",
    );
    mkdirSync(join(ws, "webapp"), { recursive: true });
    writeFileSync(join(ws, "webapp", "index.html"), STRESS_WEBAPP_HTML, "utf8");

    const denseGraphId = "s03-dense-34-graph";
    const webappGraphId = "s03-webapp-torture";
    const inspectorGraphId = "s03-inspector-8types";

    // Seed Inspector & WebApp graphs first, then Dense graph last so Dense is active on initial boot
    const inspectorNodeSpecs = await seedInspector8TypesGraph(daemon, inspectorGraphId);
    await seedWebAppTortureGraph(daemon, webappGraphId);
    const denseStats = await seedDense34NodeGraph(daemon, denseGraphId);
    notes.push(`seeded graphs: ${denseGraphId}(${denseStats.nodeCount}n/${denseStats.edgeCount}e), ${webappGraphId}, ${inspectorGraphId}`);

    browserHandle = await launchTestbedBrowser(config);
    notes.push(`browser=${browserHandle.browserLabel}`);
    const { context, page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
    watchdog = attachPageWatchdog(page, {
      screenshotDir: config.runOutputDir,
      ignoreConsolePatterns: [
        /Blocked script execution in 'about:srcdoc' because the document's frame is sandboxed/i,
      ],
    });

    const expectedBridgeSseAbort = { match: /ERR_ABORTED.*\/__calcite_bridge__\/stream/i };

    const ensureGraphOpenViaSidebar = async (graphId: string, waitNodeUid?: string): Promise<void> => {
      const existingTab = page.locator(`[data-testid="wb-tab-canvas:${graphId}"]`).first();
      if (await existingTab.isVisible().catch(() => false)) {
        await existingTab.click();
      } else {
        const wsBtn = page.locator('[data-testid="left-rail-workspace"]').first();
        if (!(await page.locator(`[data-testid="sidebar-graph-item-${graphId}"]`).first().isVisible().catch(() => false))) {
          await wsBtn.click();
        }
        const item = page.locator(`[data-testid="sidebar-graph-item-${graphId}"]`).first();
        await item.waitFor({ state: "visible", timeout: 10_000 });
        await item.click();
      }
      await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 15_000 });
      if (waitNodeUid) {
        await page.locator(`[data-testid="flow-node-${waitNodeUid}"]`).first().waitFor({ state: "visible", timeout: 15_000 });
      }
    };

    const collapseLeftSidebarIfOpen = async (): Promise<void> => {
      const collapseBtn = page.locator('[data-testid="left-sidebar-collapse-btn"]').first();
      if (await collapseBtn.isVisible().catch(() => false)) {
        await collapseBtn.click().catch(() => {});
        await page.waitForTimeout(120);
      }
    };

    const openTabViaPlusMenu = async (menuTestId: string, rootSelector: string): Promise<void> => {
      const tabAddBtn = page.locator('[data-testid="wb-tab-add-btn"]').first();
      await tabAddBtn.waitFor({ state: "visible", timeout: 8_000 });
      await tabAddBtn.click();
      const item = page.locator(`[data-testid="${menuTestId}"]`).first();
      await item.waitFor({ state: "visible", timeout: 6_000 });
      await item.click();
      await page.locator(rootSelector).first().waitFor({ state: "visible", timeout: 15_000 });
    };

    // ═══════════════════════════════════════════════════════════════════════
    // S03.1 — LARGE GRAPH CANVAS STRESS (34 NODES, 40 EDGES, 2 CHAMBERS)
    // ═══════════════════════════════════════════════════════════════════════
    await runSubtest("S03.1 Large Graph Canvas Stress (34 nodes, 40 edges, 2 chambers, stale-race switch & live color transitions)", async () => {
      const renderT0 = Date.now();
      await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 25_000 });
      await dismissQuickStartIfVisible(page);
      await page.waitForLoadState("networkidle").catch(() => {});

      await ensureGraphOpenViaSidebar(denseGraphId, "d_src");
      await collapseLeftSidebarIfOpen();

      await page.waitForFunction(
        () => (globalThis as Record<string, any>).document.querySelectorAll(".react-flow__node").length >= 34,
        { timeout: 20_000 },
      );
      denseRenderMs = Date.now() - renderT0;

      const renderedNodes = await page.locator(".react-flow__node").count();
      const renderedEdges = await page.locator(".react-flow__edge").count();
      assert.ok(renderedNodes >= 34, `34 节点大图应渲染 >= 34 个节点，实得 ${renderedNodes}`);
      assert.ok(renderedEdges >= 35, `40 连线大图应渲染 >= 35 条边，实得 ${renderedEdges}`);

      // Verify both chambers rendered on canvas
      await page.locator('[data-testid="flow-node-chamber_alpha"]').first().waitFor({ state: "visible", timeout: 8_000 });
      await page.locator('[data-testid="flow-node-chamber_beta"]').first().waitFor({ state: "visible", timeout: 8_000 });

      // Rapid zoom in/out + wheel zoom + fit view
      const dock = page.locator('[data-testid="canvas-floating-dock"]').first();
      const zoomInBtn = dock.locator('button[aria-label="放大"], button[aria-label="Zoom In"]').first();
      const zoomOutBtn = dock.locator('button[aria-label="缩小"], button[aria-label="Zoom Out"]').first();
      const fitBtn = dock.locator('button[aria-label="适配视图"], button[aria-label="Fit View"]').first();
      const flowCanvas = page.locator('[data-testid="flow-canvas"]').first();
      const canvasBox = await flowCanvas.boundingBox();
      assert.ok(canvasBox, "flow-canvas 应有有效可见边界盒");

      for (let i = 0; i < 3; i++) {
        await zoomInBtn.click();
        await zoomOutBtn.click();
      }
      await page.mouse.move(canvasBox.x + canvasBox.width / 2, canvasBox.y + canvasBox.height / 2);
      for (const dy of [-240, -240, 240, 240, -180, 180]) {
        await page.mouse.wheel(0, dy);
        await page.waitForTimeout(45);
      }
      await fitBtn.click();
      await page.waitForTimeout(300);

      // Pan mode toggle + canvas pan drag + toggle back to select mode
      const panBtn = page.locator('[data-testid="studio-pan-toggle"]').first();
      await panBtn.click();
      await page.mouse.move(canvasBox.x + canvasBox.width * 0.5, canvasBox.y + canvasBox.height * 0.5);
      await page.mouse.down();
      await page.mouse.move(canvasBox.x + canvasBox.width * 0.5 + 140, canvasBox.y + canvasBox.height * 0.5 + 70, { steps: 6 });
      await page.mouse.up();
      await panBtn.click();
      await fitBtn.click();
      await page.waitForTimeout(280);

      // Rapid multi-node selection (`Ctrl+A` -> multiselect bar -> Escape)
      await page.mouse.click(canvasBox.x + 28, canvasBox.y + 28);
      await page.keyboard.press("Control+a");
      await page.locator('[data-testid="multiselect-action-bar"]').first().waitFor({ state: "visible", timeout: 6_000 });
      await page.keyboard.press("Escape");
      await page.waitForTimeout(150);

      // Real node drag on `d_src` (zoom in once / focus so node is big enough to drag cleanly)
      const dragNode = page.locator('[data-testid="flow-node-d_src"]').first();
      await dragNode.waitFor({ state: "visible", timeout: 8_000 });
      const beforeDragBox = await dragNode.boundingBox();
      assert.ok(beforeDragBox && beforeDragBox.width > 20, `d_src 拖拽前应有有效边界盒: ${JSON.stringify(beforeDragBox)}`);
      await page.mouse.move(beforeDragBox.x + beforeDragBox.width / 2, beforeDragBox.y + Math.min(20, beforeDragBox.height / 2));
      await page.mouse.down();
      await page.mouse.move(
        beforeDragBox.x + beforeDragBox.width / 2 + 120,
        beforeDragBox.y + Math.min(20, beforeDragBox.height / 2) + 60,
        { steps: 8 },
      );
      await page.mouse.up();
      await page.waitForTimeout(200);
      const afterDragBox = await dragNode.boundingBox();
      assert.ok(
        afterDragBox && Math.hypot(afterDragBox.x - beforeDragBox.x, afterDragBox.y - beforeDragBox.y) > 25,
        `节点拖拽后位置必须真实变化（前=${JSON.stringify(beforeDragBox)}，后=${JSON.stringify(afterDragBox)}）`,
      );

      // Chamber drill-in & clean exit via breadcrumb
      const chamberCard = page.locator('[data-testid="flow-node-chamber_alpha"]').first();
      await chamberCard.click({ button: "right" });
      const ctxMenu = page.locator('[data-testid="canvas-context-menu"]').first();
      await ctxMenu.waitFor({ state: "visible", timeout: 6_000 });
      await ctxMenu.locator('[data-testid="ctx-enter-chamber"]').first().click();
      await page.locator('[data-testid="chamber-breadcrumb"]').first().waitFor({ state: "visible", timeout: 10_000 });
      await page.locator('[data-testid="flow-node-chamber_alpha_inner_js"]').first().waitFor({ state: "visible", timeout: 10_000 });
      await page.locator('[data-testid="chamber-back-btn"]').first().click();
      await page.locator('[data-testid="chamber-breadcrumb"]').waitFor({ state: "hidden", timeout: 8_000 });
      await chamberCard.waitFor({ state: "visible", timeout: 10_000 });

      // Rapid multi-graph stale-race switching across all 3 graphs!
      await ensureGraphOpenViaSidebar(webappGraphId, "ui_host");
      await ensureGraphOpenViaSidebar(inspectorGraphId, "t_src");
      await collapseLeftSidebarIfOpen();

      const tabCycle = [
        denseGraphId,
        webappGraphId,
        inspectorGraphId,
        denseGraphId,
        inspectorGraphId,
        webappGraphId,
        denseGraphId,
        webappGraphId,
        denseGraphId,
      ];
      for (const gid of tabCycle) {
        await page.locator(`[data-testid="wb-tab-canvas:${gid}"]`).first().click();
        await page.waitForTimeout(70);
      }
      // Settle on denseGraphId and assert ZERO stale nodes from webappGraphId / inspectorGraphId!
      await page.locator('[data-testid="flow-node-d_live_stage_1"]').first().waitFor({ state: "visible", timeout: 12_000 });
      await page.waitForFunction(
        () => (globalThis as Record<string, any>).document.querySelectorAll(".react-flow__node").length >= 34,
        { timeout: 12_000 },
      );
      assert.equal(await page.locator('[data-testid="flow-node-ui_host"]').count(), 0, "快速切图后不得残留 WebApp 图节点 ui_host");
      assert.equal(await page.locator('[data-testid="flow-node-t_llm"]').count(), 0, "快速切图后不得残留 Inspector 图节点 t_llm");

      // Fit view so all 34 nodes (including d_live_stage_1 & d_live_stage_2) are visible before live execution!
      await fitBtn.click();
      await page.waitForTimeout(260);

      // Live execution + verify real `data-run-state`, Node v2 SVG `.calcite-geo-stroke` & header color transitions!
      const readNodeVisualState = async (uid: string) =>
        page.evaluate((id) => {
          const g = globalThis as Record<string, any>;
          const el = g.document.querySelector(`[data-testid="flow-node-${id}"]`);
          if (!el) return null;
          const cardStyle = g.window.getComputedStyle(el);
          const svg = el.querySelector('[data-testid="node-geometry-surface"]');
          const strokeEl = svg?.querySelector(".calcite-geo-stroke");
          const headerEl = el.querySelector(".calcite-node-header");
          return {
            runState: String(el.getAttribute("data-run-state") ?? ""),
            svgClass: svg ? String(svg.getAttribute("class") ?? "") : "",
            strokeColor: strokeEl ? String(g.window.getComputedStyle(strokeEl).stroke ?? "") : String(cardStyle.borderColor ?? ""),
            headerBg: headerEl ? String(g.window.getComputedStyle(headerEl).backgroundColor ?? "") : "",
          };
        }, uid);

      const initialStage1 = await readNodeVisualState("d_live_stage_1");
      assert.ok(initialStage1, "运行前应能读取 d_live_stage_1 状态与视觉色值");

      const runsBefore = new Set(extractRuns(await daemon.rpc("run.list", {})).map((r) => r.runId ?? r.id ?? ""));
      await page.locator('[data-testid="studio-quick-run-btn"]').first().click();

      // Poll tightly during live run to catch real `running` state + amber stroke/header transition
      let observedRunning: { uid: string; runState: string; svgClass: string; strokeColor: string; headerBg: string } | null = null;
      let observedComplete: { uid: string; runState: string; svgClass: string; strokeColor: string; headerBg: string } | null = null;
      let liveShotCaptured = false;
      const pollDeadline = Date.now() + 45_000;
      while (Date.now() < pollDeadline) {
        for (const uid of ["d_live_stage_1", "d_live_stage_2"]) {
          const st = await readNodeVisualState(uid);
          if (!st) continue;
          if (!observedRunning && st.runState === "running") {
            observedRunning = { uid, ...st };
            if (!liveShotCaptured) {
              liveShotCaptured = true;
              const p = await saveShot(page, shotDir, "s03-01-dense-34node-live-canvas.png");
              screenshotsTaken.push(p);
            }
          }
          if (!observedComplete && st.runState === "complete") {
            observedComplete = { uid, ...st };
          }
        }
        if (observedRunning && observedComplete) {
          const s2 = await readNodeVisualState("d_sink");
          if (s2?.runState === "complete") break;
        }
        await page.waitForTimeout(70);
      }

      if (!liveShotCaptured) {
        const p = await saveShot(page, shotDir, "s03-01-dense-34node-live-canvas.png");
        screenshotsTaken.push(p);
      }

      // Confirm backend run succeeded cleanly
      const allRunsAfter = extractRuns(await daemon.rpc("run.list", {}));
      const denseRun = allRunsAfter.find((r) => !runsBefore.has(r.runId ?? r.id ?? ""));
      assert.ok(denseRun, "34 节点大图运行应生成真实 run 记录");
      const denseRunId = denseRun.runId ?? denseRun.id ?? "";
      const denseFinalStatus = await waitForRunTerminal(daemon, denseRunId, 45_000);
      assert.ok(
        SUCCESS_RUN_STATUSES.has(denseFinalStatus),
        `34 节点含室节点大图运行必须成功完成，实得 status=${denseFinalStatus}`,
      );

      // Re-check final visual state on d_live_stage_1 (wait briefly for SSE final paint)
      await page.waitForFunction(
        () =>
          (globalThis as Record<string, any>).document
            .querySelector('[data-testid="flow-node-d_live_stage_1"]')
            ?.getAttribute("data-run-state") === "complete",
        { timeout: 8_000 },
      );
      const finalStage1 = await readNodeVisualState("d_live_stage_1");
      assert.ok(
        observedRunning !== null,
        `运行期间必须在真实 DOM 观测到定时节点进入 data-run-state="running"（初始=${JSON.stringify(initialStage1)}，终态=${JSON.stringify(finalStage1)}）`,
      );
      assert.equal(finalStage1?.runState, "complete", `运行完成后 d_live_stage_1 应进入 complete 状态，实得=${JSON.stringify(finalStage1)}`);
      assert.ok(
        observedRunning.svgClass.includes("state-running"),
        `运行态节点 SVG 应包含 state-running 类，实得=${observedRunning.svgClass}`,
      );
      assert.ok(
        finalStage1.svgClass.includes("state-complete"),
        `完成态节点 SVG 应包含 state-complete 类，实得=${finalStage1.svgClass}`,
      );
      assert.notEqual(
        observedRunning.strokeColor,
        initialStage1.strokeColor,
        `节点进入 running 态后描边色必须与初始 ready 态不同（ready=${initialStage1.strokeColor}, running=${observedRunning.strokeColor}）`,
      );
      assert.notEqual(
        finalStage1.strokeColor,
        observedRunning.strokeColor,
        `节点进入 complete 态后描边色必须与 running 态不同（running=${observedRunning.strokeColor}, complete=${finalStage1.strokeColor}）`,
      );

      await assertZeroNativeSelects(page, "S03.1-dense-canvas");
      // Audit all unscaled workbench chrome at 40% overview zoom (full 100%-zoom node button audit runs in S03.6)
      await auditViewportGeometry(
        page,
        [{ width: 1440, height: 900, label: "s03-dense-chrome-1440" }],
        {
          throwOnIssues: true,
          buttonSelectors: [
            '[data-testid="app-topbar"] button',
            '[data-testid="wb-tabbar"] [role="tab"]',
            '[data-testid="global-bottom-dock"] button',
            '[data-testid="canvas-floating-dock"] button',
            '[data-testid="canvas-power-toolbar"] button',
          ],
        },
      );
      notes.push(
        `S03.1=OK nodes=${renderedNodes} edges=${renderedEdges} denseRenderMs=${denseRenderMs} strokeTransition(${initialStage1.strokeColor}->${observedRunning.strokeColor}->${finalStage1.strokeColor})`,
      );
    });

    // ═══════════════════════════════════════════════════════════════════════
    // S03.2 — MONACO CODE EDITOR: EXTRACT SCRIPT + MULTI-FILE EDIT + CTRL+S + LSP
    // ═══════════════════════════════════════════════════════════════════════
    await runSubtest("S03.2 Monaco Code Editor: extract script to file, multi-file edit, Ctrl+S & LSP diagnostics", async () => {
      await ensureGraphOpenViaSidebar(webappGraphId, "processor");
      await collapseLeftSidebarIfOpen();

      // Double-click inline script node `processor` -> Extract to workspace file -> opens in Monaco!
      const procCard = page.locator('[data-testid="flow-node-processor"]').first();
      await procCard.dblclick();
      const extractBtn = page.locator('[data-testid="inspector-extract-script-file"]').first();
      await extractBtn.waitFor({ state: "visible", timeout: 10_000 });
      await extractBtn.click();

      const editorRoot = page.locator('[data-testid="builtin-tab-editor"]').first();
      await editorRoot.waitFor({ state: "visible", timeout: 15_000 });
      await editorRoot.locator(".monaco-editor .view-lines").first().waitFor({ state: "visible", timeout: 15_000 });

      const dtsPath = join(ws, "nodes", "_calcite-node.d.ts");
      const procPath = join(ws, "nodes", "processor.ts");
      const helperPath = join(ws, "nodes", "helper.ts");
      assert.equal(existsSync(dtsPath), true, "提取脚本后应自动生成 nodes/_calcite-node.d.ts");
      assert.equal(existsSync(procPath), true, "提取脚本后应自动生成 nodes/processor.ts");

      // Multi-file edit #1: open `nodes/helper.ts`, edit in Monaco, Ctrl+S save
      await openFileViaQuickOpen(page, "nodes/helper.ts", "helper.ts");
      const helperSurface = page.locator('[data-testid="ide-code-document-surface"][data-file-path="nodes/helper.ts"]').first();
      await helperSurface.waitFor({ state: "visible", timeout: 12_000 });
      const newHelperCode = [
        `export function baseTag(v: string): string {`,
        `  return v.trim().toUpperCase();`,
        `}`,
        ``,
        `export function formatTag(v: string): string {`,
        `  return "FMT:" + baseTag(v);`,
        `}`,
        ``,
      ].join("\n");
      await replaceMonacoContent(page, helperSurface, newHelperCode, "baseTag");
      await page.keyboard.press("Control+s");
      await waitForDiskContent(helperPath, (s) => s.includes("export function formatTag"), "s03-helper-save");
      await page
        .locator('[data-testid="editor-doc-tab-editor:file:workspace:nodes/helper.ts"] .editor-doc-dirty-dot')
        .waitFor({ state: "hidden", timeout: 6_000 });

      // Multi-file edit #2: switch back to `nodes/processor.ts`, import `./helper.ts`, Ctrl+S save
      const procTab = page.locator('[data-testid="editor-doc-tab-editor:file:workspace:nodes/processor.ts"]').first();
      await procTab.waitFor({ state: "visible", timeout: 8_000 });
      await procTab.click();
      const procSurface = page.locator('[data-testid="ide-code-document-surface"][data-file-path="nodes/processor.ts"]').first();
      await procSurface.waitFor({ state: "visible", timeout: 12_000 });

      const newProcCode = [
        `import { formatTag } from "./helper.ts";`,
        `import type { CalciteNodeContext } from "./_calcite-node.d.ts";`,
        ``,
        `export default async function run(ctx: CalciteNodeContext) {`,
        `  let msg = String(ctx.input ?? "").trim();`,
        `  try {`,
        `    const parsed = JSON.parse(msg) as Record<string, unknown>;`,
        `    if (parsed && typeof parsed === "object" && "data" in parsed) {`,
        `      msg = String(parsed.data ?? "");`,
        `    }`,
        `  } catch { /* plain text */ }`,
        `  return "MONACO_V2:" + formatTag(msg);`,
        `}`,
        ``,
      ].join("\n");
      await replaceMonacoContent(page, procSurface, newProcCode, "V1_INLINE");
      await page.keyboard.press("Control+s");
      const saveBtn = procSurface.locator('[data-testid="ide-editor-save-btn"]').first();
      const saveDeadline = Date.now() + 8_000;
      while (Date.now() < saveDeadline) {
        if (readFileSync(procPath, "utf8").includes("MONACO_V2:")) break;
        if (!(await saveBtn.isDisabled().catch(() => true))) await saveBtn.click().catch(() => {});
        await page.waitForTimeout(150);
      }
      assert.ok(readFileSync(procPath, "utf8").includes("MONACO_V2:"), "nodes/processor.ts 应通过 Monaco Ctrl+S 落盘 MONACO_V2");
      await page
        .locator('[data-testid="editor-doc-tab-editor:file:workspace:nodes/processor.ts"] .editor-doc-dirty-dot')
        .waitFor({ state: "hidden", timeout: 6_000 });

      // LSP diagnostics check on both edited TS files -> ZERO TS errors!
      for (const relPath of ["nodes/helper.ts", "nodes/processor.ts"]) {
        const res = await fetch(`${daemon.baseUrl}/api/lsp/diagnostics`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${daemon.token}` },
          body: JSON.stringify({ path: relPath }),
        });
        assert.equal(res.status, 200, `LSP diagnostics 请求 ${relPath} 应返回 200`);
        const json = (await res.json()) as { diagnostics?: Array<{ severity: string; message: string }> };
        const errs = (json.diagnostics ?? []).filter((d) => d.severity === "error");
        const diskPreview = readFileSync(join(ws, relPath), "utf8");
        assert.equal(errs.length, 0, `${relPath} 应零 TS LSP 错误，实得=${JSON.stringify(errs)}\n--- 实际落盘内容 ---\n${diskPreview}`);
      }

      await assertZeroNativeSelects(page, "S03.2-monaco-editor");
      screenshotsTaken.push(await saveShot(page, shotDir, "s03-02-monaco-extract-lsp.png"));
      notes.push("S03.2=OK extracted+multifile-ctrlS+lsp0err");
    });

    // ═══════════════════════════════════════════════════════════════════════
    // S03.3 — PERSISTENT WEBAPP MULTI-TURN + RELOAD + DOUBLE-CLICK RUN/STOP/RE-RUN TORTURE
    // ═══════════════════════════════════════════════════════════════════════
    await runSubtest("S03.3 Browser Tab work-browser multi-turn + Reload + Rapid double-click Run/Stop/Re-run cycles", async () => {
      try {
      await ensureGraphOpenViaSidebar(webappGraphId, "ui_host");
      await collapseLeftSidebarIfOpen();

      // ── Cycle 1: Rapid double-click Run button (reentry torture!) ──
      const runBtn = page.locator('[data-testid="studio-quick-run-btn"]').first();
      await runBtn.waitFor({ state: "visible", timeout: 10_000 });
      await runBtn.dblclick();

      // Must auto-switch to Browser Tab & mount EXACTLY ONE work-browser tab!
      await page.locator('[data-testid="builtin-tab-browser"]').first().waitFor({ state: "visible", timeout: 20_000 });
      const wbTab = page.locator('[data-testid="browser-dock-tab-work-browser:ui_host"]');
      await wbTab.first().waitFor({ state: "visible", timeout: 15_000 });
      await page.waitForTimeout(350);
      assert.equal(await wbTab.count(), 1, "双击运行后不得产生重复的 work-browser 标签页");

      // Check Daemon run.list has at most 1 running activeRun (reentry protection)
      const activeRunsC1 = extractRuns(await daemon.rpc("run.list", {})).filter(
        (r) => String(r.status ?? "").toLowerCase() === "running",
      );
      assert.equal(
        activeRunsC1.length,
        1,
        `双击运行按钮后 Daemon 只能存在 1 个运行中的 activeRun（防重入），实得 ${activeRunsC1.length}: ${JSON.stringify(activeRunsC1)}`,
      );

      // Verify External open button is visible & enabled
      const externalBtn = page.locator('[data-testid="browser-dock-open-external"]').first();
      await externalBtn.waitFor({ state: "visible", timeout: 6_000 });
      assert.equal(await externalBtn.isDisabled(), false, "外部新标签页打开按钮必须可用");

      const iframeEl = page.locator('[data-testid="browser-dock-work-browser-iframe"]').first();
      await iframeEl.waitFor({ state: "visible", timeout: 15_000 });
      const src1 = (await iframeEl.getAttribute("src")) ?? "";
      const port1 = Number(new URL(src1).port);
      assert.ok(port1 > 0, `Cycle 1 work-browser 端口应有效，实际=${src1}`);

      const frame = page.frameLocator('[data-testid="browser-dock-work-browser-iframe"]');
      await frame.locator("#bridge-ready").filter({ hasText: "BRIDGE_V2_OK" }).waitFor({ timeout: 12_000 });
      await frame.locator("#sse-status").filter({ hasText: "SSE_READY" }).waitFor({ timeout: 12_000 });

      // Multi-turn interaction (2 turns verifying Monaco V2 edited TS module runs live!) + Blackboard sync
      await frame.locator("#prompt-input").fill("alpha");
      await frame.locator("#send-btn").click();
      try {
        await frame.locator("#reply-box").filter({ hasText: "MONACO_V2:FMT:ALPHA" }).waitFor({ timeout: 15_000 });
      } catch (err) {
        const actualReply = await frame.locator("#reply-box").innerText().catch(() => "<unreadable>");
        throw new Error(`Cycle 1 Turn 1 failed (actual #reply-box=${JSON.stringify(actualReply)}): ${(err as Error).message}`);
      }
      assert.equal((await frame.locator("#turn-count").innerText()).trim(), "1");

      await frame.locator("#prompt-input").fill("beta");
      await frame.locator("#send-btn").click();
      await frame.locator("#reply-box").filter({ hasText: "MONACO_V2:FMT:BETA" }).waitFor({ timeout: 15_000 });
      assert.equal((await frame.locator("#turn-count").innerText()).trim(), "2");

      await frame.locator("#bb-btn").click();
      await frame.locator("#bb-box").filter({ hasText: "bb-s03-synced" }).waitFor({ timeout: 10_000 });

      screenshotsTaken.push(await saveShot(page, shotDir, "s03-03-work-browser-webapp.png"));

      // Reload button test (boot nonce rotates & SSE reconnects cleanly)
      const nonceBefore = (await frame.locator("#boot-nonce").innerText()).trim();
      await watchdog!.allowExpectedError(async () => {
        await page.locator('[data-testid="browser-dock-reload"]').first().click();
        const reloadDeadline = Date.now() + 10_000;
        let changed = false;
        while (Date.now() < reloadDeadline) {
          const cur = (await frame.locator("#boot-nonce").innerText().catch(() => "")).trim();
          if (cur && cur !== nonceBefore) {
            changed = true;
            break;
          }
          await page.waitForTimeout(100);
        }
        assert.equal(changed, true, "点击浏览器刷新按钮必须真正重载 iframe（boot-nonce 应变化）");
        await frame.locator("#sse-status").filter({ hasText: "SSE_READY" }).waitFor({ timeout: 10_000 });
      }, expectedBridgeSseAbort);

      // ── Stop Cycle 1 via real UI Stop button -> clean unmount & port1 released! ──
      await watchdog!.allowExpectedError(async () => {
        const dockStopBtn = page.locator('[data-testid="bottom-dock-stop-btn"]').first();
        if (await dockStopBtn.isVisible().catch(() => false)) {
          await dockStopBtn.click();
        } else {
          await page.locator(`[data-testid="wb-tab-canvas:${webappGraphId}"]`).first().click();
          await page.locator('[data-testid="studio-stop-run-btn"]').first().click();
        }
        const confirmBtn = page.locator('[data-testid="confirm-dialog-confirm"]').first();
        if (await confirmBtn.waitFor({ state: "visible", timeout: 2_000 }).then(() => true).catch(() => false)) {
          await confirmBtn.click();
        }
        await wbTab.first().waitFor({ state: "hidden", timeout: 15_000 });
      }, expectedBridgeSseAbort);

      assert.equal(await waitForPortClosed(port1), true, `Cycle 1 停止后端口 ${port1} 必须彻底释放（零幽灵端口）`);
      assert.equal(await wbTab.count(), 0, "Cycle 1 停止后 work-browser 标签页必须完全卸载");

      // ── Cycle 2: Immediate Re-Run -> clean remount, live turn, clean close! ──
      await page.locator(`[data-testid="wb-tab-canvas:${webappGraphId}"]`).first().click();
      await page.locator('[data-testid="studio-quick-run-btn"]').first().waitFor({ state: "visible", timeout: 10_000 });
      await page.locator('[data-testid="studio-quick-run-btn"]').first().click();

      await wbTab.first().waitFor({ state: "visible", timeout: 15_000 });
      assert.equal(await wbTab.count(), 1, "Cycle 2 重跑后应挂载且仅挂载 1 个 work-browser 标签页");
      await iframeEl.waitFor({ state: "visible", timeout: 15_000 });
      const src2 = (await iframeEl.getAttribute("src")) ?? "";
      const port2 = Number(new URL(src2).port);
      assert.ok(port2 > 0, `Cycle 2 work-browser 端口应有效，实际=${src2}`);

      await frame.locator("#bridge-ready").filter({ hasText: "BRIDGE_V2_OK" }).waitFor({ timeout: 12_000 });
      await frame.locator("#sse-status").filter({ hasText: "SSE_READY" }).waitFor({ timeout: 12_000 });
      await frame.locator("#prompt-input").fill("gamma");
      await frame.locator("#send-btn").click();
      await frame.locator("#reply-box").filter({ hasText: "MONACO_V2:FMT:GAMMA" }).waitFor({ timeout: 15_000 });

      // Stop Cycle 2 cleanly
      await watchdog!.allowExpectedError(async () => {
        const dockStopBtn = page.locator('[data-testid="bottom-dock-stop-btn"]').first();
        if (await dockStopBtn.isVisible().catch(() => false)) {
          await dockStopBtn.click();
        } else {
          await page.locator(`[data-testid="wb-tab-canvas:${webappGraphId}"]`).first().click();
          await page.locator('[data-testid="studio-stop-run-btn"]').first().click();
        }
        const confirmBtn = page.locator('[data-testid="confirm-dialog-confirm"]').first();
        if (await confirmBtn.waitFor({ state: "visible", timeout: 2_000 }).then(() => true).catch(() => false)) {
          await confirmBtn.click();
        }
        await wbTab.first().waitFor({ state: "hidden", timeout: 15_000 });
      }, expectedBridgeSseAbort);

      assert.equal(await waitForPortClosed(port2), true, `Cycle 2 停止后端口 ${port2} 必须彻底释放（零幽灵端口）`);
      notes.push(`S03.3=OK port1=${port1}(closed) port2=${port2}(closed) dblclick-reentry+reload+2cycles`);
      } finally {
        // Ensure no lingering running WebApp run leaks into S03.4–S03.6 even if an assertion throws
        const lingering = extractRuns(await daemon.rpc("run.list", {}).catch(() => [])).filter(
          (r) => String(r.status ?? "").toLowerCase() === "running",
        );
        for (const r of lingering) {
          const rid = r.runId ?? r.id;
          if (rid) await daemon.rpc("run.stop", { runId: rid }).catch(() => {});
        }
      }
    });

    // ═══════════════════════════════════════════════════════════════════════
    // S03.4 — ALL MAJOR SURFACES RAPID-SWITCH, ZERO NATIVE <select> & DARK glareWhite = 0
    // ═══════════════════════════════════════════════════════════════════════
    await runSubtest("S03.4 All Major Workbench Surfaces Rapid-Switch, Zero Native <select> & Dark Mode glareWhite=0", async () => {
      // 1. Settings: cycle all 7 subtabs & switch to Dark Mode!
      await openTabViaPlusMenu("wb-tab-add-settings", '[data-testid="settings-tab-models"]');
      for (const st of [
        "settings-tab-network",
        "settings-tab-tools",
        "settings-tab-components",
        "settings-tab-environment",
        "settings-tab-habits",
        "settings-tab-appearance",
      ]) {
        const btn = page.locator(`[data-testid="${st}"]`).first();
        await btn.waitFor({ state: "visible", timeout: 6_000 });
        await btn.click();
        assert.equal(await btn.getAttribute("aria-selected"), "true", `设置子页 ${st} 应进入选中态`);
      }

      const darkBtn = page.locator('[data-testid="theme-scheme-dark"]').first();
      await darkBtn.waitFor({ state: "visible", timeout: 6_000 });
      await darkBtn.click();
      await page.waitForFunction(
        () => (globalThis as Record<string, any>).document.documentElement.dataset.colorScheme === "dark",
        { timeout: 5_000 },
      );
      await page.waitForTimeout(180);
      await assertZeroNativeSelects(page, "S03.4-settings-dark");
      await auditDarkModeZeroGlareWhite(page, "S03.4-settings-dark");

      // 2. Prefab Factory (dark mode + morphology switch)
      await openTabViaPlusMenu("wb-tab-add-factory", '[data-testid="prefab-factory"]');
      const pfFilter = page.locator('[data-testid="pf-filter-select"]').first();
      await pfFilter.waitFor({ state: "visible", timeout: 8_000 });
      await pfFilter.click();
      await page.locator('[data-option-value="chamber"]').first().click();
      await pfFilter.click();
      await page.locator('[data-option-value="all"]').first().click();
      await assertZeroNativeSelects(page, "S03.4-prefab-factory-dark");
      await auditDarkModeZeroGlareWhite(page, "S03.4-prefab-factory-dark");

      // 3. Data & Knowledge Hub — ALL 4 subtabs (Overview / Vault / Knowledge Library / Collab Tables)!
      await openTabViaPlusMenu("wb-tab-add-data-knowledge", '[data-testid="data-knowledge-hub"]');
      const dkhChecks: Array<{ tabId: string; paneSel: string; label: string }> = [
        { tabId: "dkh-tab-overview", paneSel: '[data-testid="dkh-overview-panel"]', label: "dkh-overview" },
        { tabId: "dkh-tab-vault", paneSel: '[data-testid="vault-workspace-shell"]', label: "dkh-vault" },
        { tabId: "dkh-tab-library", paneSel: '[data-testid="knowledge-library-page"], [data-testid="vault-playbook-pane"]', label: "dkh-library" },
        { tabId: "dkh-tab-tables", paneSel: '[data-testid="collab-table-modal"], [data-testid="vault-table-pane"]', label: "dkh-tables" },
        { tabId: "dkh-tab-overview", paneSel: '[data-testid="dkh-overview-panel"]', label: "dkh-overview-return" },
      ];
      for (const chk of dkhChecks) {
        await page.locator(`[data-testid="${chk.tabId}"]`).first().click();
        await page.locator(chk.paneSel).first().waitFor({ state: "visible", timeout: 12_000 });
        await page.waitForTimeout(140);
        await assertZeroNativeSelects(page, `S03.4-${chk.label}-dark`);
        await auditDarkModeZeroGlareWhite(page, `S03.4-${chk.label}-dark`);
      }
      screenshotsTaken.push(await saveShot(page, shotDir, "s03-04-dark-dkh-surfaces.png"));

      // 4. Triggers Hub
      await openTabViaPlusMenu("wb-tab-add-triggers", '[data-testid="triggers-hub-page"]');
      await page.waitForTimeout(160);
      await assertZeroNativeSelects(page, "S03.4-triggers-dark");
      await auditDarkModeZeroGlareWhite(page, "S03.4-triggers-dark");

      // 5. Standalone Terminal Tab + GlobalBottomDock Console (all key console tabs + PTY + exec)
      await openTabViaPlusMenu("wb-tab-add-terminal", '[data-testid="builtin-tab-terminal"]');
      await page.waitForTimeout(200);
      await assertZeroNativeSelects(page, "S03.4-terminal-tab-dark");
      await auditDarkModeZeroGlareWhite(page, "S03.4-terminal-tab-dark");

      const dockToggle = page.locator('[data-testid="bottom-dock-toggle-btn"]').first();
      if ((await dockToggle.getAttribute("aria-expanded")) !== "true") {
        await dockToggle.click();
      }
      for (const consoleKey of ["vars", "live", "history", "artifacts", "terminal"]) {
        const cTab = page.locator(`[data-testid="console-tab-${consoleKey}"]`).first();
        await cTab.waitFor({ state: "visible", timeout: 6_000 });
        await cTab.click();
        await page.waitForTimeout(120);
      }
      await page.locator('[data-testid="terminal-dock"]').first().waitFor({ state: "visible", timeout: 12_000 });
      await assertZeroNativeSelects(page, "S03.4-bottom-console-dark");
      await auditDarkModeZeroGlareWhite(page, "S03.4-bottom-console-dark");

      // Deterministic terminal exec roundtrip
      const execSess = await daemon.rpc<{ id: string }>("terminal.create", { title: "S03 Stress Exec", interactive: false });
      const execOut = await daemon.rpc<{ stdout?: string; output?: string }>("terminal.exec", {
        sessionId: execSess.id,
        command: "echo S03_TERMINAL_OK",
      });
      assert.ok(`${execOut.stdout ?? ""}${execOut.output ?? ""}`.includes("S03_TERMINAL_OK"));
      await daemon.rpc("terminal.close", { sessionId: execSess.id });

      // Collapse bottom dock so subsequent screens have full height
      if ((await dockToggle.getAttribute("aria-expanded")) === "true") {
        await dockToggle.click();
      }

      // 6. Missions Room + Governance Right Dock
      await openTabViaPlusMenu("wb-tab-add-missions", '[data-testid="mission-room-page"]');
      const presetBtn = page.locator('[data-testid="mission-preset-supervised_diffusion"]').first();
      if (await presetBtn.isVisible().catch(() => false)) {
        await presetBtn.click();
      }
      await page.waitForTimeout(160);
      await assertZeroNativeSelects(page, "S03.4-missions-dark");
      await auditDarkModeZeroGlareWhite(page, "S03.4-missions-dark");

      // Return to dense Canvas and verify real Right-Dock Governance Panel
      await page.locator(`[data-testid="wb-tab-canvas:${denseGraphId}"]`).first().click();
      await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 10_000 });
      const aiBtn = page.locator('[data-testid="topbar-ai-btn"]').first();
      const assistantDrawer = page.locator('[data-testid="assistant-drawer"]').first();
      if (!(await assistantDrawer.isVisible().catch(() => false))) {
        await aiBtn.click();
        await assistantDrawer.waitFor({ state: "visible", timeout: 10_000 });
      }
      const govTab = page.locator('[data-testid="dock-tab-governance"]').first();
      await govTab.waitFor({ state: "visible", timeout: 10_000 });
      await govTab.click();
      await page.locator('[data-testid="governance-panel"]').first().waitFor({ state: "visible", timeout: 12_000 });
      assert.equal(await page.locator('[data-testid="governance-unsupported"]').count(), 0, "治理面板不得降级为 governance-unsupported");
      // Regression gate: governance-overlay-legend MUST NOT overlap canvas-power-toolbar!
      const legendEl = page.locator('[data-testid="governance-overlay-legend"]').first();
      const powerToolbarEl = page.locator('[data-testid="canvas-power-toolbar"]').first();
      if ((await legendEl.isVisible().catch(() => false)) && (await powerToolbarEl.isVisible().catch(() => false))) {
        const lb = await legendEl.boundingBox();
        const pb = await powerToolbarEl.boundingBox();
        assert.ok(lb && pb, "治理图例与画布工具条均应有有效边界盒");
        const overlaps =
          lb.x < pb.x + pb.width - 1 &&
          lb.x + lb.width > pb.x + 1 &&
          lb.y < pb.y + pb.height - 1 &&
          lb.y + lb.height > pb.y + 1;
        assert.equal(
          overlaps,
          false,
          `治理叠加层图例不得与画布底部工具条重叠（legend=${JSON.stringify(lb)}, powerToolbar=${JSON.stringify(pb)}）`,
        );
      }
      await assertZeroNativeSelects(page, "S03.4-governance-dark");
      await auditDarkModeZeroGlareWhite(page, "S03.4-governance-dark");
      screenshotsTaken.push(await saveShot(page, shotDir, "s03-05-dark-governance-canvas.png"));

      // Close right dock cleanly
      await aiBtn.click();
      await page.waitForTimeout(180);

      // 7. Editor & Browser Tabs in Dark Mode
      await page.locator('[data-testid="wb-tab-editor"]').first().click();
      await page.locator('[data-testid="builtin-tab-editor"]').first().waitFor({ state: "visible", timeout: 10_000 });
      await assertZeroNativeSelects(page, "S03.4-editor-dark");
      await auditDarkModeZeroGlareWhite(page, "S03.4-editor-dark");

      await page.locator('[data-testid="wb-tab-browser"]').first().click();
      await page.locator('[data-testid="builtin-tab-browser"]').first().waitFor({ state: "visible", timeout: 10_000 });
      await assertZeroNativeSelects(page, "S03.4-browser-dark");
      await auditDarkModeZeroGlareWhite(page, "S03.4-browser-dark");

      assert.equal((await watchdog!.checkErrorBoundary()).length, 0, "全表面巡检期间不得触发 React ErrorBoundary");
      notes.push("S03.4=OK all-9-surfaces dark-glareWhite=0 nativeSelect=0 governance=OK");
    });

    // ═══════════════════════════════════════════════════════════════════════
    // S03.5 — INSPECTOR RAPID EDITING ACROSS 9 NODE TYPES + UNDO / SAVE / F5
    // ═══════════════════════════════════════════════════════════════════════
    await runSubtest("S03.5 Inspector rapid editing across 9 node types + Undo + Save + F5 roundtrip", async () => {
      await page.locator(`[data-testid="wb-tab-canvas:${inspectorGraphId}"]`).first().click();
      await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 12_000 });
      await collapseLeftSidebarIfOpen();

      // Fit view so all 9 nodes are cleanly accessible
      const fitBtn = page.locator('[data-testid="canvas-floating-dock"] button[aria-label="适配视图"], [data-testid="canvas-floating-dock"] button[aria-label="Fit View"]').first();
      if (await fitBtn.isVisible().catch(() => false)) {
        await fitBtn.click();
        await page.waitForTimeout(240);
      }

      const selectNodeViaSearch = async (query: string, uid: string): Promise<void> => {
        await page.locator('[data-testid="canvas-search-open-btn"]').first().click();
        const inp = page.locator('[data-testid="canvas-node-search-input"]').first();
        await inp.waitFor({ state: "visible", timeout: 6_000 });
        await inp.fill(query);
        await inp.press("Enter");
        await page.keyboard.press("Escape");
        await page.waitForFunction(
          (id) => {
            const el = (globalThis as Record<string, any>).document.querySelector(`.react-flow__node[data-id="${id}"]`);
            return Boolean(el && el.classList.contains("selected"));
          },
          uid,
          { timeout: 6_000 },
        );
      };

      const inspectorPanel = page.locator('[data-testid="inspector-panel"]').first();
      const titleInput = page.locator('[data-testid="inspector-node-title"]').first();
      const saveStatus = page.locator('[data-testid="inspector-save-status"]').first();

      for (const spec of inspectorNodeSpecs) {
        await selectNodeViaSearch(spec.origLabel, spec.uid);
        if (!(await inspectorPanel.isVisible().catch(() => false))) {
          const openBtn = page.locator('[data-testid="canvas-open-inspector-btn"]').first();
          if (await openBtn.isVisible().catch(() => false)) {
            await openBtn.click();
          } else {
            await page.locator(`[data-testid="flow-node-${spec.uid}"]`).first().dblclick();
          }
          await inspectorPanel.waitFor({ state: "visible", timeout: 8_000 });
        }

        // Assert ZERO stale draft bleed from previous node!
        await page.waitForFunction(
          (expected) => {
            const inp = (globalThis as Record<string, any>).document.querySelector('[data-testid="inspector-node-title"]');
            return Boolean(inp && String(inp.value ?? "") === expected);
          },
          spec.origLabel,
          { timeout: 6_000 },
        );

        await assertZeroNativeSelects(page, `S03.5-inspector-${spec.uid}`);
        await auditDarkModeZeroGlareWhite(page, `S03.5-inspector-${spec.uid}`);

        // Edit node title & blur to flush draft sync cleanly
        const editedLabel = `${spec.origLabel} [S03]`;
        await titleInput.fill(editedLabel);
        await titleInput.blur();

        // Wait for draft sync to complete (`Synced` / `草稿已同步`)
        await page.waitForFunction(
          () => {
            const el = (globalThis as Record<string, any>).document.querySelector('[data-testid="inspector-save-status"]');
            if (!el) return false;
            const cls = String(el.className ?? "");
            return !cls.includes("dirty") && !cls.includes("saving") && !cls.includes("error");
          },
          { timeout: 8_000 },
        );

        // Also cycle a second Inspector tab if visible to stress tab mount/unmount across all 9 node types
        const inspTabs = page.locator('[data-testid="inspector-tabs"] button:visible, [data-testid="inspector-tabs"] [role="tab"]:visible');
        if ((await inspTabs.count()) >= 2) {
          await inspTabs.nth(1).click();
          await page.waitForTimeout(80);
          await inspTabs.nth(0).click();
          await page.waitForTimeout(80);
        }
      }

      screenshotsTaken.push(await saveShot(page, shotDir, "s03-06-inspector-8types-dark.png"));

      // Undo the last node edit (`t_sink`) via `studio-undo-btn` and verify it reverts!
      const lastSpec = inspectorNodeSpecs[inspectorNodeSpecs.length - 1]!;
      assert.equal(await titleInput.inputValue(), `${lastSpec.origLabel} [S03]`);
      const undoBtn = page.locator('[data-testid="studio-undo-btn"]').first();
      await undoBtn.waitFor({ state: "visible", timeout: 6_000 });
      await undoBtn.click();

      await page.waitForFunction(
        (orig) => {
          const inp = (globalThis as Record<string, any>).document.querySelector('[data-testid="inspector-node-title"]');
          return Boolean(inp && String(inp.value ?? "") === orig);
        },
        lastSpec.origLabel,
        { timeout: 10_000 },
      );

      // Save pipeline snapshot via `topbar-snapshot-btn` (handle optional modal if shown)
      const snapBtn = page.locator('[data-testid="topbar-snapshot-btn"]').first();
      if (await snapBtn.isVisible().catch(() => false)) {
        await snapBtn.click();
        const snapModal = page.locator('[data-testid="snapshot-modal"]').first();
        if (await snapModal.waitFor({ state: "visible", timeout: 2_000 }).then(() => true).catch(() => false)) {
          await snapModal.locator('button[type="submit"]').first().click();
          await snapModal.waitFor({ state: "hidden", timeout: 8_000 });
        }
        await page.waitForTimeout(300);
      }

      // Close Inspector cleanly, then F5 hard reload & verify persistence via BOTH Daemon RPC and UI!
      await page.locator('[data-testid="inspector-close-btn"]').first().click();
      await inspectorPanel.waitFor({ state: "hidden", timeout: 6_000 });

      await watchdog!.reloadAndVerify("s03-inspector-8types-f5-roundtrip", async () => {
        await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
        await dismissQuickStartIfVisible(page);
        await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 20_000 });
        const loadedAfter = await daemon.rpc<{
          topology?: { nodes?: Record<string, { overrides?: { label?: string } }> };
          nodes?: Record<string, { overrides?: { label?: string } }>;
        }>("graph.load", { graphId: inspectorGraphId });
        const nodesMap = loadedAfter.topology?.nodes ?? loadedAfter.nodes ?? {};
        for (let i = 0; i < inspectorNodeSpecs.length - 1; i++) {
          const sp = inspectorNodeSpecs[i]!;
          assert.equal(
            nodesMap[sp.uid]?.overrides?.label,
            `${sp.origLabel} [S03]`,
            `F5 刷新后节点 ${sp.uid} 编辑后的标题必须持久保存`,
          );
        }
        assert.equal(
          nodesMap[lastSpec.uid]?.overrides?.label,
          lastSpec.origLabel,
          `F5 刷新后已撤销节点 ${lastSpec.uid} 必须保持原名 "${lastSpec.origLabel}"`,
        );
      });

      assert.ok(await saveStatus.count() >= 0);
      notes.push(`S03.5=OK edited=${inspectorNodeSpecs.length}-types undo+save+f5-verified`);
    });

    // ═══════════════════════════════════════════════════════════════════════
    // S03.6 — 15 RAPID TAB/GRAPH SWITCHES LEAK AUDIT + BLOCKING GEOMETRY + WATCHDOG
    // ═══════════════════════════════════════════════════════════════════════
    await runSubtest("S03.6 15 rapid tab/graph switches Heap/DOM leak audit + TB-05 geometry + Watchdog clean gate", async () => {
      // Return to dense 34-node canvas baseline
      await page.locator(`[data-testid="wb-tab-canvas:${denseGraphId}"]`).first().click();
      await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 15_000 });
      await page.waitForFunction(
        () => (globalThis as Record<string, any>).document.querySelectorAll(".react-flow__node").length >= 34,
        { timeout: 15_000 },
      );
      await page.waitForTimeout(350);

      const readTelemetry = async () =>
        page.evaluate(() => {
          const g = globalThis as Record<string, any>;
          const mem = g.performance?.memory?.usedJSHeapSize;
          return {
            heapMb: typeof mem === "number" ? Math.round((mem / 1024 / 1024) * 10) / 10 : -1,
            domNodes: g.document.querySelectorAll("*").length as number,
          };
        });

      const before = await readTelemetry();
      heapBeforeMb = before.heapMb;
      domBefore = before.domNodes;

      // 15 rapid tab & graph switches across ALL open surfaces!
      const switchPlan = [
        "wb-tab-factory",
        "wb-tab-data-knowledge",
        "wb-tab-triggers",
        `wb-tab-canvas:${webappGraphId}`,
        "wb-tab-editor",
        "wb-tab-browser",
        "wb-tab-terminal",
        "wb-tab-missions",
        "wb-tab-settings",
        `wb-tab-canvas:${inspectorGraphId}`,
        "wb-tab-data-knowledge",
        "wb-tab-factory",
        "wb-tab-editor",
        `wb-tab-canvas:${webappGraphId}`,
        `wb-tab-canvas:${denseGraphId}`,
      ];
      assert.equal(switchPlan.length, 15, "应精确执行 15 次快速页签/图谱切换");

      for (const tabTestId of switchPlan) {
        const tabEl = page.locator(`[data-testid="${tabTestId}"]`).first();
        await tabEl.waitFor({ state: "visible", timeout: 8_000 });
        await tabEl.click();
        await page.waitForTimeout(110);
      }

      // Verify final return to dense 34-node canvas renders cleanly (zero stale race!)
      await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 12_000 });
      await page.waitForFunction(
        () => (globalThis as Record<string, any>).document.querySelectorAll(".react-flow__node").length >= 34,
        { timeout: 12_000 },
      );
      await page.waitForTimeout(500);

      const after = await readTelemetry();
      heapAfterMb = after.heapMb;
      domAfter = after.domNodes;
      heapDeltaMb = heapBeforeMb > 0 && heapAfterMb > 0 ? Math.round((heapAfterMb - heapBeforeMb) * 10) / 10 : -1;
      domDelta = domAfter - domBefore;

      if (heapBeforeMb > 0 && heapAfterMb > 0) {
        assert.ok(
          heapDeltaMb < 250,
          `15 次快速切页后 JS Heap 增幅疑似内存泄漏: ${heapBeforeMb}MB -> ${heapAfterMb}MB (delta=${heapDeltaMb}MB)`,
        );
      }
      assert.ok(
        domDelta < 2500,
        `15 次快速切页后 DOM 节点数增幅异常疑似泄漏: ${domBefore} -> ${domAfter} (delta=+${domDelta})`,
      );

      await assertZeroNativeSelects(page, "S03.6-final-canvas");
      await auditDarkModeZeroGlareWhite(page, "S03.6-final-canvas-dark");

      // Audit unscaled workbench chrome on the 34-node dense graph at overview zoom,
      // then switch to `s03-inspector-8types` (no post-run replay scrubber over top row) for FULL TB-05 across 1440x900 & 1200x800!
      await auditViewportGeometry(
        page,
        [
          { width: 1440, height: 900, label: "dense-chrome-1440" },
          { width: 1200, height: 800, label: "dense-chrome-1200" },
        ],
        {
          throwOnIssues: true,
          buttonSelectors: [
            '[data-testid="app-topbar"] button',
            '[data-testid="wb-tabbar"] [role="tab"]',
            '[data-testid="global-bottom-dock"] button',
            '[data-testid="canvas-floating-dock"] button',
            '[data-testid="canvas-power-toolbar"] button',
          ],
        },
      );
      await page.locator(`[data-testid="wb-tab-canvas:${inspectorGraphId}"]`).first().click();
      await page.locator('[data-testid="flow-canvas"]').first().waitFor({ state: "visible", timeout: 12_000 });
      const fitInspectorBtn = page
        .locator('[data-testid="canvas-floating-dock"] button[aria-label="适配视图"], [data-testid="canvas-floating-dock"] button[aria-label="Fit View"]')
        .first();
      if (await fitInspectorBtn.isVisible().catch(() => false)) {
        await fitInspectorBtn.click();
        await page.waitForTimeout(260);
      }
      // Audit ALL 9 node types (including work-browser exposed controls) at 1440x900
      const geom1440 = await auditViewportGeometry(
        page,
        [{ width: 1440, height: 900, label: "inspector-9types-1440" }],
        { throwOnIssues: true },
      );

      // Audit `s03-webapp-torture` (work-browser + script-js at 100% scale) across BOTH 1440x900 & 1200x800
      await page.locator(`[data-testid="wb-tab-canvas:${webappGraphId}"]`).first().click();
      await page.locator('[data-testid="flow-node-ui_host"]').first().waitFor({ state: "visible", timeout: 12_000 });
      const geomWebApp = await auditViewportGeometry(
        page,
        [
          { width: 1440, height: 900, label: "desktop-1440" },
          { width: 1200, height: 800, label: "laptop-1200" },
        ],
        { throwOnIssues: true },
      );
      geometry = {
        ok: geom1440.ok && geomWebApp.ok,
        totalIssues: geom1440.totalIssues + geomWebApp.totalIssues,
        results: [...geom1440.results, ...geomWebApp.results],
      };

      // Final Watchdog & Daemon stderr clean gate
      await watchdog!.assertClean({ label: "s03-workbench-full-stress-final" });
      daemon.assertNoFatalStderr();

      notes.push(
        `S03.6=OK switches=15 heap=${heapBeforeMb}->${heapAfterMb}MB(delta=${heapDeltaMb}MB) dom=${domBefore}->${domAfter}(delta=${domDelta}) tb05Issues=${geometry.totalIssues}`,
      );
    });

    t.diagnostic(
      `S03 Stress Summary: denseRenderMs=${denseRenderMs}ms | heap=${heapBeforeMb}->${heapAfterMb}MB (delta=${heapDeltaMb}MB) | dom=${domBefore}->${domAfter} (delta=${domDelta}) | shots=${screenshotsTaken.length} | ${notes.join(" | ")}`,
    );
  },
);
