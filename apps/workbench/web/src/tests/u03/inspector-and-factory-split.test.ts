import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { WORKBENCH_SRC_DIR, listWorkbenchFiles } from "../support/read-sources.ts";

const MAX_LINES = 800;
const MAX_CSS_BYTES = 60 * 1024;
const INLINE_STYLE_RE = /<style(?![a-zA-Z0-9_-])/g;
const HARDCODED_HEX_RE = /#(?:ffffff|fff|000000|000|f8fafc|111111|111)(?![0-9a-fA-F])/gi;

function readRel(rel: string): string {
  return readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
}

function lineCount(src: string): number {
  return src.split(/\r?\n/).length;
}

test("AG-06 / AG-01 / AG-02: Inspector.tsx and units/inspector/** split compliance", () => {
  const files = [
    "components/Inspector.tsx",
    ...listWorkbenchFiles("units/inspector", [".ts", ".tsx"]),
  ];
  assert.ok(files.length >= 10, `Expected decomposed Inspector modules, got ${files.length}`);

  for (const rel of files) {
    const src = readRel(rel);
    const lines = lineCount(src);
    assert.ok(lines <= MAX_LINES, `AG-06 violation: ${rel} has ${lines} lines (> ${MAX_LINES})`);

    const styleMatches = src.match(INLINE_STYLE_RE);
    assert.equal(styleMatches, null, `AG-01 violation: ${rel} contains inline <style> tag`);

    const hexMatches = src.match(HARDCODED_HEX_RE);
    assert.equal(
      hexMatches,
      null,
      `AG-02 violation: ${rel} contains hardcoded light/dark hex colors: ${hexMatches?.join(", ")}`,
    );
  }

  const shell = readRel("components/Inspector.tsx");
  assert.match(shell, /export function Inspector\s*\(/);
  assert.match(shell, /export type\s*\{[^}]*InspectorProps/);
  assert.match(shell, /export type\s*\{[^}]*ModelMediaCapability/);
  assert.match(shell, /export\s*\{[^}]*classifyModelMediaCapability/);
});

test("AG-06 / AG-01 / AG-02: PrefabFactory.tsx and units/prefab-factory/** split compliance", () => {
  const files = [
    "components/PrefabFactory.tsx",
    ...listWorkbenchFiles("units/prefab-factory", [".ts", ".tsx"]),
  ];
  assert.ok(files.length >= 8, `Expected decomposed PrefabFactory modules, got ${files.length}`);

  for (const rel of files) {
    const src = readRel(rel);
    const lines = lineCount(src);
    assert.ok(lines <= MAX_LINES, `AG-06 violation: ${rel} has ${lines} lines (> ${MAX_LINES})`);

    const styleMatches = src.match(INLINE_STYLE_RE);
    assert.equal(styleMatches, null, `AG-01 violation: ${rel} contains inline <style> tag`);

    const hexMatches = src.match(HARDCODED_HEX_RE);
    assert.equal(
      hexMatches,
      null,
      `AG-02 violation: ${rel} contains hardcoded light/dark hex colors: ${hexMatches?.join(", ")}`,
    );
  }

  const shell = readRel("components/PrefabFactory.tsx");
  assert.match(shell, /import\s+["']\.\.\/styles\/05-features\/prefab-factory-view\.css["']/);
  assert.match(shell, /export function PrefabFactory\s*\(/);
  assert.match(shell, /export type\s*\{[^}]*PrefabFactoryProps/);
});

test("U03 feature stylesheets stay <= 60 KB and migrated CSS has zero AG-02 hex literals", () => {
  const cssTargets = [
    "styles/05-features/inspector.css",
    "styles/05-features/prefab-factory.css",
    "styles/05-features/prefab-factory-view.css",
  ];
  for (const rel of cssTargets) {
    const abs = path.join(WORKBENCH_SRC_DIR, rel);
    assert.ok(existsSync(abs), `Missing stylesheet: ${rel}`);
    const bytes = statSync(abs).size;
    assert.ok(bytes <= MAX_CSS_BYTES, `AG-06 CSS violation: ${rel} is ${bytes} bytes (> ${MAX_CSS_BYTES})`);
  }

  const inspectorCss = readRel("styles/05-features/inspector.css");
  assert.match(inspectorCss, /\.insp-body\s+\.insp-head\.clean-head\s*\{/);

  const pfViewCss = readRel("styles/05-features/prefab-factory-view.css");
  assert.match(pfViewCss, /\.pf-root\s*\{/);
  const pfHexMatches = pfViewCss.match(HARDCODED_HEX_RE);
  assert.equal(
    pfHexMatches,
    null,
    `AG-02 violation: prefab-factory-view.css contains hardcoded light/dark hex colors: ${pfHexMatches?.join(", ")}`,
  );
});
