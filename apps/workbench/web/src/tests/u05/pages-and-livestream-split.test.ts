/**
 * Stage 4C · U05 Frontend Deconstruction Verification Gate.
 *
 * Asserts:
 * - `components/Pages.tsx` is a thin re-export facade (<= 200 lines) preserving all public exports;
 * - `components/LiveStreamPanel.tsx` has zero inline `<style>` tags (AG-01);
 * - `styles/05-features/runs-and-console.css` carries the migrated `.live-stream-panel` rules and stays <= 60 KB;
 * - Every file under `features/graphs/**`, `features/runs/**`, `Pages.tsx`, and `LiveStreamPanel.tsx`
 *   is <= 800 lines (AG-06), has 0 inline `<style>` tags (AG-01), and 0 hardcoded AG-02 hex colors;
 * - Zero bare `<header className="page-head">` drift remains in extracted U05 pages;
 * - `RunArtifactsTab.tsx` preserves the unified `run-locator.ts` guard and zero `"run.start"` calls.
 */
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { WORKBENCH_SRC_DIR, listWorkbenchFiles } from "../support/read-sources.ts";

const INLINE_STYLE_RE = /<style(?![a-zA-Z0-9_-])/g;
const HARDCODED_HEX_RE = /#(?:ffffff|fff|000000|000|f8fafc|111111|111)(?![0-9a-fA-F])/gi;
const BARE_PAGE_HEAD_RE = /<header\s+className="page-head">/g;

function readRel(relPath: string): string {
  return readFileSync(path.join(WORKBENCH_SRC_DIR, relPath), "utf8");
}

function countLines(text: string): number {
  return text.split(/\r?\n/).length;
}

test("1. Pages.tsx is a thin facade <= 200 lines preserving all 18 legacy public exports", () => {
  const src = readRel("components/Pages.tsx");
  const lines = countLines(src);
  assert.ok(lines <= 200, `Pages.tsx should be <= 200 lines, got ${lines}`);

  const requiredExports = [
    "PageProps",
    "ASSISTANT_LOOP_TEMPLATE",
    "ProjectStrip",
    "OnboardingChecklist",
    "StudioGallery",
    "PrefabLibrary",
    "VersionsPage",
    "RunLaunch",
    "RunHistory",
    "BranchDiff",
    "Supervise",
    "Artifacts",
    "SettingsPage",
    "EmptyWorkspace",
    "BranchManager",
    "GraphManagementHub",
    "RunAndBranchCompare",
    "RunRoomHub",
  ];
  for (const name of requiredExports) {
    assert.ok(src.includes(name), `Pages.tsx facade must re-export ${name}`);
  }
});

test("2. LiveStreamPanel.tsx clears inline <style> and runs-and-console.css absorbs it within 60 KB", () => {
  const liveSrc = readRel("components/LiveStreamPanel.tsx");
  assert.doesNotMatch(liveSrc, INLINE_STYLE_RE, "LiveStreamPanel.tsx must contain zero <style> tags");
  assert.doesNotMatch(liveSrc, /STREAM_WARM_CSS/, "STREAM_WARM_CSS should be removed from LiveStreamPanel.tsx");

  const cssPath = path.join(WORKBENCH_SRC_DIR, "styles/05-features/runs-and-console.css");
  const cssSize = statSync(cssPath).size;
  assert.ok(cssSize <= 60 * 1024, `runs-and-console.css must be <= 60 KB, got ${cssSize} bytes`);
  const cssSrc = readFileSync(cssPath, "utf8");
  assert.match(cssSrc, /\.live-stream-panel\s+\.stream-head/);
  assert.match(cssSrc, /\.live-stream-panel\s+\.stream-markdown/);
  assert.match(cssSrc, /\.live-stream-panel\s+\.stream-tool-card\.running/);
});

test("3. AG-06/AG-01/AG-02/page-head checks across all U05 split files", () => {
  const files = [
    "components/Pages.tsx",
    "components/LiveStreamPanel.tsx",
    ...listWorkbenchFiles("features/graphs", [".ts", ".tsx"]),
    ...listWorkbenchFiles("features/runs", [".ts", ".tsx"]),
  ];
  assert.ok(files.length >= 12, `expected at least 12 split U05 files, found ${files.length}`);

  for (const rel of files) {
    const src = readRel(rel);
    const lines = countLines(src);
    assert.ok(lines <= 800, `[AG-06] ${rel} exceeds 800 lines (${lines})`);
    assert.doesNotMatch(src, INLINE_STYLE_RE, `[AG-01] ${rel} must not contain inline <style>`);
    assert.doesNotMatch(src, HARDCODED_HEX_RE, `[AG-02] ${rel} must not contain hardcoded light/dark hex colors`);
    assert.doesNotMatch(src, BARE_PAGE_HEAD_RE, `[AG-03] ${rel} must use hub-page-head instead of bare page-head`);
  }
});

test("4. RunArtifactsTab.tsx preserves run-locator guard, locator statuses, and zero run.start", () => {
  const artifactsSrc = readRel("features/runs/tabs/RunArtifactsTab.tsx");
  assert.match(artifactsSrc, /from "\.\.\/run-locator\.ts"/);
  assert.match(artifactsSrc, /resolveTargetRunSelection\(/);
  assert.match(artifactsSrc, /createRunViewRequestGuard\(/);
  assert.match(artifactsSrc, /transitionOnUserRunSelect\(/);
  assert.match(artifactsSrc, /const view = rawView && rawView\.runId === selectedRunId \? rawView : null;/);
  assert.match(artifactsSrc, /data-locator-status="locating"/);
  assert.match(artifactsSrc, /data-testid="artifact-locator-clear-filter"/);
  assert.match(artifactsSrc, /data-testid="artifact-locator-return-btn"/);
  assert.doesNotMatch(artifactsSrc, /"run\.start"/);
});
