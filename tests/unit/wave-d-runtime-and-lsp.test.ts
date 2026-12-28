import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTableUriContent } from "../../packages/runtime/src/v2/input-assembler.ts";
import { WorkspaceLspManager } from "../../packages/node-agent/src/lsp-manager.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");

test("Wave D1: resolveTableUriContent loads workspace .calcite/tables/<id>.json as JSON and CSV safely", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-wave-d-table-"));
  try {
    const tablesDir = join(ws, ".calcite", "tables");
    mkdirSync(tablesDir, { recursive: true });
    writeFileSync(
      join(tablesDir, "sprint-board.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "sprint-board",
        name: "Sprint Board",
        columns: [
          { id: "task", name: "任务", type: "text" },
          { id: "status", name: "状态", type: "status" },
        ],
        rows: [
          { id: "r1", cells: { task: "LSP 多语言桥", status: "done" }, updatedAt: 1 },
          { id: "r2", cells: { task: '含逗号,与"引号"', status: "wip" }, updatedAt: 2 },
        ],
      }),
      "utf8",
    );

    const jsonOut = JSON.parse(resolveTableUriContent(ws, "table://sprint-board")) as {
      tableId: string;
      name: string;
      rows: Array<{ id: string; cells: Record<string, unknown> }>;
    };
    assert.equal(jsonOut.tableId, "sprint-board");
    assert.equal(jsonOut.name, "Sprint Board");
    assert.equal(jsonOut.rows.length, 2);
    assert.equal(jsonOut.rows[0]?.cells.task, "LSP 多语言桥");

    const csvOut = resolveTableUriContent(ws, "table://sprint-board?format=csv");
    const lines = csvOut.split("\n");
    assert.equal(lines[0], "任务,状态");
    assert.equal(lines[1], "LSP 多语言桥,done");
    assert.equal(lines[2], '"含逗号,与""引号""",wip');

    const missing = JSON.parse(resolveTableUriContent(ws, "table://does-not-exist")) as {
      note: string;
      rows: unknown[];
    };
    assert.equal(missing.note, "table_not_found");
    assert.equal(missing.rows.length, 0);

    // Path traversal or non-table URIs remain untouched
    assert.equal(resolveTableUriContent(ws, "table://../../etc/passwd"), "table://../../etc/passwd");
    assert.equal(resolveTableUriContent(ws, "plain text input"), "plain text input");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Wave D1: WorkspaceLspManager wires external StdioLspClient gracefully for non-TS languages", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-wave-d-lsp-"));
  const mgr = new WorkspaceLspManager(ws);
  try {
    writeFileSync(join(ws, "sample.py"), "def hello(x: int) -> str:\n    return str(x)\n", "utf8");
    const diag = await mgr.getDiagnostics("sample.py");
    assert.ok(Array.isArray(diag.diagnostics));
    assert.equal(typeof diag.provider, "string");

    const src = readFileSync(join(REPO_ROOT, "packages/node-agent/src/lsp-manager.ts"), "utf8");
    assert.match(src, /EXT_TO_EXTERNAL_LSP/);
    assert.match(src, /ensureExternalClient/);
    assert.match(src, /syncExternalDoc/);
    assert.match(src, /textDocument\/publishDiagnostics/);
    assert.match(src, /textDocument\/hover/);
    assert.match(src, /textDocument\/definition/);
    assert.match(src, /textDocument\/completion/);
  } finally {
    mgr.dispose();
    await new Promise((r) => setTimeout(r, 150));
    try {
      rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    } catch {
      /* Windows child process handle release lag in tmpdir */
    }
  }
});
