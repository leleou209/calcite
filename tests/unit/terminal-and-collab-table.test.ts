/**
 * 内置终端会话管理器、共享协同数据表、内置终端/协同表预制件与顶栏内置功能栏全链路测试。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BUILTIN_PREFABS } from "@calcite/prefab";
import { TerminalSessionManager, type TerminalStreamFrame } from "../../apps/daemon/src/terminal-session-manager.ts";
import { CollabTableStore } from "../../apps/daemon/src/collab-table-store.ts";
import {
  buildPresetBlueprint,
  canMergeBlueprintCells,
  createBlueprintCells,
  mergeBlueprintCells,
  resolveTerminalCanvasTheme,
  splitBlueprintCell,
} from "../../apps/workbench/web/src/lib/terminal-grid-model.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

test("TerminalSessionManager runs real commands, persists cd directory, and clears/closes cleanly", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-term-test-"));
  const sub = join(ws, "subproj");
  mkdirSync(sub, { recursive: true });
  const mgr = new TerminalSessionManager({ getDefaultWorkspaceDir: () => ws });
  try {
    const sess = mgr.create({ title: "Dev Shell" });
    assert.equal(sess.status, "idle");
    assert.equal(mgr.list().length, 1);

    const r1 = await mgr.exec({ sessionId: sess.id, command: "echo HELLO_CALCITE_TERM" });
    assert.equal(r1.ok, true);
    assert.match(r1.stdout, /HELLO_CALCITE_TERM/);

    // 切目录并验证跨命令持久化
    const r2 = await mgr.exec({ sessionId: sess.id, command: "cd subproj" });
    assert.equal(r2.ok, true);
    assert.equal(resolve(r2.cwd).toLowerCase(), resolve(sub).toLowerCase());

    const read = mgr.read(sess.id);
    assert.ok(read.chunks.length >= 2);
    assert.equal(read.history.length, 2);

    mgr.clear(sess.id);
    assert.equal(mgr.read(sess.id).chunks.length, 1);
    assert.equal(mgr.close(sess.id).ok, true);
    assert.equal(mgr.list().length, 0);
  } finally {
    mgr.disposeAll();
    try {
      rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
    } catch {
      /* Windows ConPTY handle release race on temp dir */
    }
  }
});

test("CollabTableStore seeds default board, supports CRUD, and round-trips CSV & JSONL", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-table-test-"));
  try {
    const store = new CollabTableStore(() => ws);
    const list = store.list();
    assert.equal(list.length, 1);
    assert.equal(list[0]!.id, "project-collab-board");

    const updated = store.upsertRow({
      tableId: "project-collab-board",
      cells: { title: "验收内置终端", status: "已完成", owner: "Tester", notes: "OK" },
      updatedBy: "human",
    });
    assert.equal(updated.rows.length, 2);

    const withCol = store.addColumn("project-collab-board", { name: "优先级", type: "tag" });
    assert.ok(withCol.columns.some((c) => c.name === "优先级"));

    const csvOut = store.exportText("project-collab-board", "csv");
    assert.match(csvOut.content, /验收内置终端/);
    const importedCsv = store.importText({ name: "CSV 导入表", format: "csv", content: csvOut.content });
    assert.equal(importedCsv.rows.length, 2);

    const jsonlOut = store.exportText(importedCsv.id, "jsonl");
    const importedJsonl = store.importText({ name: "JSONL 导入表", format: "jsonl", content: jsonlOut.content });
    assert.equal(importedJsonl.rows.length, 2);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Built-in prefabs include builtin:terminal-shell & builtin:collab-table, and UI gates pass", () => {
  const ids = new Set(BUILTIN_PREFABS.map((p) => p.id));
  assert.ok(ids.has("builtin:terminal-shell"));
  assert.ok(ids.has("builtin:collab-table"));

  const shellSrc = readFileSync(resolve(REPO_ROOT, "apps/workbench/web/src/components/Shell.tsx"), "utf8");
  const sidebarSrc = readFileSync(resolve(REPO_ROOT, "apps/workbench/web/src/components/LeftWorkspaceSidebar.tsx"), "utf8");
  const termSrc = readFileSync(resolve(REPO_ROOT, "apps/workbench/web/src/components/TerminalDock.tsx"), "utf8");
  const tableSrc = readFileSync(resolve(REPO_ROOT, "apps/workbench/web/src/components/CollabTableModal.tsx"), "utf8");
  const workspaceSrc = readFileSync(resolve(REPO_ROOT, "apps/workbench/web/src/shell/WorkbenchMainContent.tsx"), "utf8");

  // Topbar Built-in Components consolidated into a single Radix disclosure menu + Editor promoted to left activity rail (commit a95ea2d)
  assert.match(shellSrc, /data-testid="topbar-builtin-bar"/);
  assert.match(shellSrc, /testId="topbar-builtin-menu"/);
  assert.match(shellSrc, /data-testid="topbar-builtin-menu-btn"/);
  assert.match(sidebarSrc, /data-testid="left-rail-editor"/);
  assert.match(shellSrc, /testId:\s*"topbar-browser-btn"/);
  assert.match(shellSrc, /testId:\s*"topbar-terminal-btn"/);
  assert.match(shellSrc, /testId:\s*"topbar-collab-table-btn"/);
  assert.match(shellSrc, /testId:\s*"topbar-desktop-env-btn"/);

  // Strict UI gates on new components
  for (const src of [termSrc, tableSrc, workspaceSrc]) {
    assert.doesNotMatch(src, /<select[\s>]/i);
    assert.doesNotMatch(src, /#(?:fff|ffffff|000|000000)\b/i);
    assert.doesNotMatch(src, /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
  }
});

test("TerminalSessionManager interactive PTY mode streams live output, supports write/resize/rename/broadcast/close", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-pty-test-"));
  const frames: TerminalStreamFrame[] = [];
  const mgr = new TerminalSessionManager({
    getDefaultWorkspaceDir: () => ws,
    onPtyFrame: (_id, frame) => frames.push(frame),
  });
  try {
    const shell = process.platform === "win32" ? "cmd" : "bash";
    const sess = mgr.create({ title: "PTY Cell 1", shell, interactive: true, cols: 90, rows: 24 });
    assert.equal(sess.mode, "pty");
    assert.equal(sess.status, "running");

    const resized = mgr.resize(sess.id, 120, 36);
    assert.equal(resized.cols, 120);
    assert.equal(resized.rows, 36);

    const renamed = mgr.rename(sess.id, "Agent Pi");
    assert.equal(renamed.title, "Agent Pi");

    const bc = mgr.broadcast([sess.id], "echo CALCITE_REAL_CONPTY_OK\r");
    assert.equal(bc.delivered, 1);

    const deadline = Date.now() + 15_000;
    let nextRetryAt = Date.now() + 2_000;
    let seen = false;
    while (Date.now() < deadline) {
      const replay = mgr.getReplay(sess.id);
      if (replay?.rawBuffer.includes("CALCITE_REAL_CONPTY_OK")) {
        assert.ok(typeof replay.session.pid === "number" && replay.session.pid > 0);
        seen = true;
        break;
      }
      if (Date.now() >= nextRetryAt) {
        mgr.broadcast([sess.id], "echo CALCITE_REAL_CONPTY_OK\r");
        nextRetryAt = Date.now() + 2_000;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(seen, true, "Real ConPTY must echo command output into live buffer");
    assert.ok(frames.some((f) => f.type === "data" && (f.data ?? "").length > 0));

    assert.equal(mgr.close(sess.id).ok, true);
  } finally {
    mgr.disposeAll();
    try {
      rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
    } catch {
      /* Windows ConPTY handle release race on temp dir */
    }
  }
});

test("Terminal Grid pure blueprint model: 1+2 preset, rectangular merge validation, and split round-trip", () => {
  const preset = buildPresetBlueprint("1+2");
  assert.equal(preset.rows, 2);
  assert.equal(preset.cols, 2);
  assert.equal(preset.cells.length, 3);
  assert.equal(preset.cells[0]!.rowSpan, 2);

  const cells = createBlueprintCells(2, 2);
  // 合法矩形合并：左侧两格 (0,0) + (1,0)
  assert.equal(canMergeBlueprintCells(cells, ["cell_0_0", "cell_1_0"]).ok, true);
  // 非法 L 型合并：3 格无法组成矩形
  assert.equal(canMergeBlueprintCells(cells, ["cell_0_0", "cell_1_0", "cell_1_1"]).ok, false);

  const merged = mergeBlueprintCells(cells, ["cell_0_0", "cell_1_0"]);
  assert.ok(merged);
  assert.equal(merged.length, 3);
  const spanned = merged.find((c) => c.rowSpan === 2);
  assert.ok(spanned);

  const splitBack = splitBlueprintCell(merged, spanned.id);
  assert.ok(splitBack);
  assert.equal(splitBack.length, 4);

  // auto 主题必须跟随全局浅/暗色表面与强调色
  const lightXterm = resolveTerminalCanvasTheme("auto", {
    colorScheme: "light",
    surfaceBg: "#FAF8F3",
    surfaceSubtle: "#F4F1E8",
    textPrimary: "#1E1D1A",
    accentColor: "#EAB308",
  });
  assert.equal(lightXterm.background, "#FAF8F3");
  assert.equal(lightXterm.cursor, "#EAB308");

  const darkXterm = resolveTerminalCanvasTheme("auto", {
    colorScheme: "dark",
    surfaceBg: "#181A20",
    surfaceSubtle: "#1F222A",
    textPrimary: "#E7E3D8",
    accentColor: "#60A5FA",
  });
  assert.equal(darkXterm.background, "#181A20");
  assert.equal(darkXterm.cursor, "#60A5FA");
});
