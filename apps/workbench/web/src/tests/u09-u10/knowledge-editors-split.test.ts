/**
 * U09 / U10 前端拆解与静态门禁测试：
 * - [AG-06] 所有 U09 / U10 门面组件与拆分域文件行数 <= 800；
 * - [AG-01] 全部 U09 / U10 TSX 文件 0 内联 `<style>`；
 * - [AG-02] 全部 U09 / U10 TSX 文件 0 硬编码浅/深色 hex；
 * - 样式文件 `knowledge-and-resources.css` 与 `editors-and-focus.css` 均 <= 60 KB。
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

const WEB_SRC = resolve(import.meta.dirname, "..", "..");
const INLINE_STYLE_RE = /<style(?![a-zA-Z0-9_-])/g;
const HARDCODED_HEX_RE = /#(?:ffffff|fff|000000|000|f8fafc|111111|111)(?![0-9a-fA-F])/gi;

const FACADE_FILES = [
  "components/ResourceDrawer.tsx",
  "components/VaultWorkspacePage.tsx",
  "components/KnowledgeLibraryPage.tsx",
  "components/DataKnowledgeHub.tsx",
  "components/WorkbenchEditorModal.tsx",
  "components/NodeFocusStudio.tsx",
  "components/NodeIoPane.tsx",
  "components/OfficeStudioPane.tsx",
  "components/TerminalDock.tsx",
];

const FEATURE_DIRS = [
  "features/knowledge",
  "features/resources",
  "features/editors",
  "features/terminal-grid",
];

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...collectFiles(full));
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

function getAllTargetFiles(): string[] {
  const files = FACADE_FILES.map((rel) => join(WEB_SRC, rel));
  for (const relDir of FEATURE_DIRS) {
    files.push(...collectFiles(join(WEB_SRC, relDir)));
  }
  return files;
}

test("[AG-06] U09 & U10 全部门面与域拆分文件 <= 800 行", () => {
  const over: string[] = [];
  for (const file of getAllTargetFiles()) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/).length;
    if (lines > 800) {
      over.push(`${file.slice(WEB_SRC.length + 1)}: ${lines} lines`);
    }
  }
  assert.deepEqual(over, [], `存在超过 800 行的文件：\n${over.join("\n")}`);
});

test("[AG-01] U09 & U10 全部 TSX 文件 0 内联 <style>", () => {
  const hits: string[] = [];
  for (const file of getAllTargetFiles().filter((f) => f.endsWith(".tsx"))) {
    const matches = readFileSync(file, "utf8").match(INLINE_STYLE_RE);
    if (matches && matches.length > 0) {
      hits.push(`${file.slice(WEB_SRC.length + 1)}: ${matches.length}`);
    }
  }
  assert.deepEqual(hits, [], `仍存在内联 <style>：\n${hits.join("\n")}`);
});

test("[AG-02] U09 & U10 全部 TSX 文件 0 硬编码浅/深色 hex", () => {
  const hits: string[] = [];
  for (const file of getAllTargetFiles().filter((f) => f.endsWith(".tsx"))) {
    const matches = readFileSync(file, "utf8").match(HARDCODED_HEX_RE);
    if (matches && matches.length > 0) {
      hits.push(`${file.slice(WEB_SRC.length + 1)}: ${matches.length} (${matches.join(", ")})`);
    }
  }
  assert.deepEqual(hits, [], `仍存在硬编码浅/深色 hex：\n${hits.join("\n")}`);
});

test("U09 & U10 特征样式表体积均 <= 60 KB", () => {
  for (const rel of [
    "styles/05-features/knowledge-and-resources.css",
    "styles/05-features/editors-and-focus.css",
  ]) {
    const size = statSync(join(WEB_SRC, rel)).size;
    assert.ok(size <= 60 * 1024, `${rel} 体积 ${size} bytes > 61440 bytes`);
  }
});
