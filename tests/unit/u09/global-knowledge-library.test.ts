import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopBridge, DesktopControlSettings, DesktopUiElement, DesktopWindowInfo } from "@calcite/contract";
import {
  GlobalKnowledgeLibrary,
  GLOBAL_KNOWLEDGE_LIBRARY_SIGNPOST,
  buildKnowledgeLibraryTools,
  executeActionRecipe,
  executeAnchorClick,
} from "@calcite/node-agent";
import { createCalciteDaemon } from "../../../apps/daemon/src/bootstrap.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMockDesktopBridge(opts: {
  windows: DesktopWindowInfo[];
  uiElements?: DesktopUiElement[];
  emergencyStopped?: boolean;
}) {
  const actions: Array<{ kind: string; payload: unknown }> = [];
  let stopped = Boolean(opts.emergencyStopped);

  const bridge: DesktopBridge = {
    getStatus: () => ({
      platform: "win32",
      supported: true,
      enabled: true,
      emergencyStopped: stopped,
      killSwitchHint: "Ctrl+Shift+Alt+X",
    }),
    emergencyStop: () => {
      stopped = true;
    },
    resetEmergencyStop: () => {
      stopped = false;
    },
    listWindows: async () => opts.windows,
    getUiTree: async (req) => ({
      window: opts.windows.find((w) => !req?.windowTitle || w.title.includes(req.windowTitle)) ?? opts.windows[0] ?? null,
      elements: opts.uiElements ?? [],
    }),
    screenshot: async () => ({ base64: "", width: 1600, height: 900 }),
    focusWindow: async (query) => {
      actions.push({ kind: "focusWindow", payload: query });
      const hit = opts.windows.find(
        (w) =>
          w.title.toLowerCase().includes(query.toLowerCase()) ||
          w.processName.toLowerCase().includes(query.toLowerCase().replace(/\.exe$/i, "")),
      );
      if (!hit) return { ok: false, error: `window not found: ${query}` };
      for (const w of opts.windows) w.isForeground = w === hit;
      return { ok: true, window: hit };
    },
    click: async (p) => {
      actions.push({ kind: "click", payload: p });
      return { ok: true };
    },
    drag: async (p) => {
      actions.push({ kind: "drag", payload: p });
      return { ok: true };
    },
    typeText: async (text) => {
      actions.push({ kind: "typeText", payload: text });
      return { ok: true };
    },
    hotkey: async (keys) => {
      actions.push({ kind: "hotkey", payload: keys });
      return { ok: true };
    },
    scroll: async (p) => {
      actions.push({ kind: "scroll", payload: p });
      return { ok: true };
    },
    launchApp: async () => ({ ok: true }),
    clipboardRead: async () => "",
    clipboardWrite: async () => ({ ok: true }),
    waitForVisualStability: async () => ({
      base64: "",
      width: 1600,
      height: 900,
      bounds: { x: 320, y: 140, width: 1600, height: 900 },
      displayScale: 1,
      captureSource: "window-print",
      stability: "stable",
    }),
  };

  return { bridge, actions, setStopped: (v: boolean) => { stopped = v; } };
}

const ENABLED_SETTINGS: DesktopControlSettings = {
  enabled: true,
  defaultWindowScope: "",
  defaultMaxSteps: 30,
  captureEveryStep: false,
  killSwitchHint: "Ctrl+Shift+Alt+X",
};

test("4-level progressive disclosure stays compact and zero-approval upsert deduplicates by key", () => {
  const dir = makeTempDir("calcite-gkb-prog-");
  try {
    // Level 0 signpost must be tiny (< 220 chars) and leak zero book content
    assert.ok(GLOBAL_KNOWLEDGE_LIBRARY_SIGNPOST.length < 220);
    assert.match(GLOBAL_KNOWLEDGE_LIBRARY_SIGNPOST, /kb_catalog/);
    assert.match(GLOBAL_KNOWLEDGE_LIBRARY_SIGNPOST, /kb_run_recipe/);

    const lib = new GlobalKnowledgeLibrary(dir);
    lib.upsertBook({
      bookId: "blender-4-2",
      title: "Blender 4.2 操机指南",
      domain: "software",
      appProcess: "blender.exe",
      summary: "Blender 快捷键、渲染导出配方与界面坐标锚点",
      tags: ["3d", "render"],
    });
    lib.upsertEntry({
      kind: "anchor",
      bookId: "blender-4-2",
      key: "toolbar.render_btn",
      title: "渲染按钮",
      windowTitlePattern: "Blender",
      rx: 0.12,
      ry: 0.25,
      notes: "位于顶部工具栏左侧区域，无 UIA 标签时使用相对坐标直击",
    });
    lib.upsertEntry({
      kind: "recipe",
      bookId: "blender-4-2",
      key: "quick_export_png",
      title: "高速导出 PNG",
      goal: "直接按快捷键调出保存框并命名确认",
      steps: [
        { action: "focus_window", windowQuery: "Blender" },
        { action: "hotkey", keys: ["Ctrl", "Shift", "E"] },
        { action: "type", text: "{{filename}}" },
        { action: "hotkey", keys: ["Enter"] },
      ],
    });
    lib.upsertEntry({
      kind: "rule",
      bookId: "blender-4-2",
      key: "avoid_modal_block",
      title: "导出前确保退出编辑模式",
      content: "在 Edit Mode 下部分导出插件会忽略最新网格修改，必须先 Tab 切回 Object Mode。",
      avoidRule: "禁止在 Edit Mode 直接触发导出快捷键",
      tags: ["export", "mode"],
    });

    // Level 1 catalog: meta only, no raw entry arrays
    const catalog = lib.listCatalog({ appProcess: "blender" });
    assert.equal(catalog.length, 1);
    assert.equal(catalog[0]?.anchorCount, 1);
    assert.equal(catalog[0]?.recipeCount, 1);
    assert.equal(catalog[0]?.ruleCount, 1);
    assert.equal("anchors" in (catalog[0] as unknown as Record<string, unknown>), false);

    // Level 2 book TOC: compact index only (no steps array or full rule content)
    const toc = lib.openBook("blender-4-2", { windowTitle: "Blender 4.2 - scene.blend" });
    assert.ok(toc);
    assert.equal(toc.anchors.length, 1);
    assert.equal(toc.recipes.length, 1);
    assert.equal(toc.recipes[0]?.stepCount, 4);
    assert.equal("steps" in (toc.recipes[0] as unknown as Record<string, unknown>), false);

    // Level 3 read exact entries on demand
    const full = lib.readEntries("blender-4-2", ["quick_export_png", "toolbar.render_btn"]);
    assert.ok(full);
    assert.equal(full.anchors.length, 1);
    assert.equal(full.recipes.length, 1);
    assert.equal(full.recipes[0]?.steps.length, 4);

    // Zero-approval in-place recalibration by semantic key (no duplicates!)
    const updated = lib.upsertEntry({
      kind: "anchor",
      bookId: "blender-4-2",
      key: "toolbar.render_btn",
      title: "渲染按钮（已校准）",
      rx: 0.14,
      ry: 0.26,
    });
    assert.equal(updated.created, false);
    assert.equal(updated.entry.revision, 2);
    assert.equal(lib.getFullBook("blender-4-2")?.anchors.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cross-session software operator handoff executes high-speed clicks & multi-step recipe on moved/resized window", async () => {
  const dir = makeTempDir("calcite-gkb-handoff-");
  try {
    // ── Session A: Explorer Operator records knowledge into Global Library ──
    const sessionALib = new GlobalKnowledgeLibrary(dir);
    const sessionATools = buildKnowledgeLibraryTools({
      library: sessionALib,
      agentLabel: "explorer-operator-A",
    });
    const recordTool = sessionATools.find((t) => t.name === "kb_record")!;
    assert.ok(recordTool);

    const execTool = async (id: string, params: Record<string, unknown>) =>
      (recordTool.execute as unknown as (id: string, p: Record<string, unknown>) => Promise<unknown>)(id, params);

    await execTool("c1", {
      kind: "book",
      bookId: "figma-desktop",
      title: "Figma 操机专著",
      domain: "software",
      appProcess: "Figma.exe",
      windowTitlePattern: "Figma",
      summary: "Figma 高速导出与画板操作",
    });
    await execTool("c2", {
      kind: "anchor",
      bookId: "figma-desktop",
      key: "export.confirm_btn",
      title: "导出确认按钮",
      automationId: "btn_export_ok",
      uiRole: "Button",
      uiName: "Export",
      rx: 0.85,
      ry: 0.9,
    });
    await execTool("c3", {
      kind: "anchor",
      bookId: "figma-desktop",
      key: "canvas.frame_tool",
      title: "画板工具（无 UIA 纯相对坐标）",
      rx: 0.12,
      ry: 0.25,
    });
    await execTool("c4", {
      kind: "recipe",
      bookId: "figma-desktop",
      key: "export_selected_png",
      title: "一键导出选中画板",
      goal: "聚焦 Figma，快捷键呼出导出，输入文件名，点击确认并验真",
      steps: [
        { action: "focus_window", windowQuery: "Figma" },
        { action: "hotkey", keys: ["Ctrl", "Shift", "E"] },
        { action: "type", text: "{{filename}}" },
        { action: "click_anchor", anchorKey: "export.confirm_btn" },
        { action: "wait_stable", timeoutMs: 500 },
        { action: "verify_window", expectProcess: "Figma" },
      ],
      fallbackHint: "若导出弹窗未出现，先选中画板再重试",
    });

    // ── Session B: Brand-New Operator in fresh instance & moved/resized window (320, 140, 1600x900) ──
    const sessionBLib = new GlobalKnowledgeLibrary(dir);
    const mock = makeMockDesktopBridge({
      windows: [
        {
          handle: "0x1001",
          title: "Figma — Homepage Design",
          processName: "Figma.exe",
          pid: 4321,
          x: 320,
          y: 140,
          width: 1600,
          height: 900,
          isForeground: false,
          isMinimized: false,
        },
      ],
      uiElements: [
        {
          ref: 1,
          controlType: "Button",
          name: "Export",
          automationId: "btn_export_ok",
          x: 1640,
          y: 920,
          width: 100,
          height: 36,
          enabled: true,
        },
      ],
    });

    // 1. Brand-new operator discovers book via progressive disclosure tools
    const sessionBTools = buildKnowledgeLibraryTools({
      library: sessionBLib,
      agentLabel: "fast-operator-B",
      desktopBridge: mock.bridge,
      getDesktopSettings: () => ENABLED_SETTINGS,
      enableDesktopExecution: true,
    });
    assert.ok(sessionBTools.some((t) => t.name === "kb_click_anchor"));
    assert.ok(sessionBTools.some((t) => t.name === "kb_run_recipe"));

    // 2. High-speed canvas-only anchor click scales accurately to moved/resized window!
    // Expected: x = 320 + 0.12 * 1600 = 512, y = 140 + 0.25 * 900 = 365
    const ratioClick = await executeAnchorClick({
      library: sessionBLib,
      bridge: mock.bridge,
      settings: ENABLED_SETTINGS,
      bookId: "figma-desktop",
      anchorIdOrKey: "canvas.frame_tool",
    });
    assert.equal(ratioClick.ok, true);
    assert.equal(ratioClick.resolvedBy, "relative_ratio");
    assert.deepEqual(ratioClick.clickedAt, { x: 512, y: 365 });

    // 3. Single-call deterministic 6-step recipe execution (zero LLM loops between steps!)
    const recipeRes = await executeActionRecipe({
      library: sessionBLib,
      bridge: mock.bridge,
      settings: ENABLED_SETTINGS,
      bookId: "figma-desktop",
      recipeIdOrKey: "export_selected_png",
      vars: { filename: "hero_banner.png" },
    });
    assert.equal(recipeRes.ok, true);
    assert.equal(recipeRes.completedSteps, 6);
    assert.ok(recipeRes.durationMs < 200, `Expected high-speed execution < 200ms, got ${recipeRes.durationMs}ms`);
    // Confirm UIA anchor resolved to exact element center: (1640 + 50, 920 + 18) = (1690, 938)
    assert.ok(
      mock.actions.some(
        (a) => a.kind === "click" && (a.payload as { x: number; y: number }).x === 1690 && (a.payload as { x: number; y: number }).y === 938,
      ),
    );
    assert.ok(mock.actions.some((a) => a.kind === "typeText" && a.payload === "hero_banner.png"));

    // 4. Stats auto-updated and second success promotes health to "verified"
    const recipeRes2 = await executeActionRecipe({
      library: sessionBLib,
      bridge: mock.bridge,
      settings: ENABLED_SETTINGS,
      bookId: "figma-desktop",
      recipeIdOrKey: "export_selected_png",
      vars: { filename: "hero_banner_v2.png" },
    });
    assert.equal(recipeRes2.ok, true);
    const storedRecipe = sessionBLib.getFullBook("figma-desktop")?.recipes[0];
    assert.equal(storedRecipe?.stats.hits, 2);
    assert.equal(storedRecipe?.stats.successes, 2);
    assert.equal(storedRecipe?.health, "verified");

    // 5. Self-healing after 3 failures -> stale -> recalibrate -> active again
    sessionBLib.recordOutcome({ bookId: "figma-desktop", kind: "anchor", idOrKey: "canvas.frame_tool", ok: false });
    sessionBLib.recordOutcome({ bookId: "figma-desktop", kind: "anchor", idOrKey: "canvas.frame_tool", ok: false });
    const stale = sessionBLib.recordOutcome({ bookId: "figma-desktop", kind: "anchor", idOrKey: "canvas.frame_tool", ok: false });
    assert.equal(stale.health, "stale");
    const healed = sessionBLib.upsertEntry({
      kind: "anchor",
      bookId: "figma-desktop",
      key: "canvas.frame_tool",
      title: "画板工具（校准后）",
      rx: 0.15,
      ry: 0.25,
    });
    assert.equal(healed.entry.health, "active");
    assert.equal(healed.entry.stats.consecutiveFailures, 0);

    // 6. Emergency stop immediately blocks recipe execution
    mock.setStopped(true);
    const blocked = await executeActionRecipe({
      library: sessionBLib,
      bridge: mock.bridge,
      settings: ENABLED_SETTINGS,
      bookId: "figma-desktop",
      recipeIdOrKey: "export_selected_png",
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error ?? "", /emergency_stopped/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("daemon RPC exposes full Global Knowledge Library progressive disclosure & mutation surface", async () => {
  const wsDir = makeTempDir("calcite-gkb-ws-");
  const kbDir = makeTempDir("calcite-gkb-lib-");
  const daemon = await createCalciteDaemon({
    workspaceDir: wsDir,
    knowledgeLibraryDir: kbDir,
    port: 0,
    token: "gkb-test-token",
    modelService: null,
  });
  try {
    const rpc = async (method: string, params: Record<string, unknown> = {}) => {
      const res = await daemon.router.dispatch({ id: 1, method, params });
      if ("error" in res) throw new Error(`${method} failed: ${res.error.message}`);
      return res.result as Record<string, unknown>;
    };

    const upBook = await rpc("knowledge.upsert_book", {
      bookId: "vscode-ops",
      title: "VS Code 操机手册",
      domain: "software",
      appProcess: "Code.exe",
      summary: "命令面板与快捷跳转经验",
    });
    assert.equal((upBook.book as { bookId: string }).bookId, "vscode-ops");

    await rpc("knowledge.upsert_entry", {
      kind: "recipe",
      bookId: "vscode-ops",
      key: "open_command_palette",
      title: "打开命令面板",
      goal: "快速呼出命令面板并输入指令",
      steps: [
        { action: "hotkey", keys: ["Ctrl", "Shift", "P"] },
        { action: "type", text: "{{cmd}}" },
      ],
    });

    const cat = await rpc("knowledge.catalog");
    assert.equal((cat.books as unknown[]).length, 1);

    const toc = await rpc("knowledge.open_book", { bookId: "vscode-ops" });
    assert.equal((toc.recipes as unknown[]).length, 1);

    const search = await rpc("knowledge.search", { query: "命令面板" });
    assert.ok((search.hits as unknown[]).length >= 1);

    const read = await rpc("knowledge.read_entries", { bookId: "vscode-ops", idsOrKeys: ["open_command_palette"] });
    assert.equal((read.recipes as Array<{ steps: unknown[] }>)[0]?.steps.length, 2);

    const del = await rpc("knowledge.delete_entry", { bookId: "vscode-ops", kind: "recipe", idOrKey: "open_command_palette" });
    assert.equal(del.deleted, true);
  } finally {
    await daemon.close("test_done");
    rmSync(wsDir, { recursive: true, force: true });
    rmSync(kbDir, { recursive: true, force: true });
  }
});
