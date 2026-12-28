// Static UI ratchet gates [AG-01] & [AG-02] (Hardened Global Edition).
//
// - [AG-01] Zero inline `<style>` tags across ALL TSX files in `apps/workbench/web/src`.
// - [AG-02a] Zero hardcoded light/dark hex literals (`#fff`/`#000`/etc.) across ALL TSX files
//   in `apps/workbench/web/src` (including `features/`, `units/`, `shell/`, `ui-kit/`, `components/`).
// - [AG-02b] Zero bare hex literals in `components/OfficeStudioPane.tsx`,
//   `components/ExcalidrawMiniPreview.tsx`, and ALL `ui-kit/**/*.tsx`.
// - [AG-02c] Strict global bare-hex ratchet across ALL TSX files outside `var(--*, #...)`
//   and palette allowlist files (`NodeDesignPanel.tsx`, `theme-prefs.ts`, `appearance/presets.ts`),
//   locked at the post-F01 baseline so ZERO new bare hex literals can ever be introduced.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { WORKBENCH_SRC_DIR, listWorkbenchFiles } from "../support/read-sources.ts";

const INLINE_STYLE_RE = /<style(?![a-zA-Z0-9_-])/g;
const HARDCODED_HEX_RE = /#(?:ffffff|fff|000000|000|f8fafc|111111|111)(?![0-9a-fA-F])/gi;
const ANY_HEX_RE = /#[0-9a-fA-F]{3,8}(?![0-9a-fA-F])/g;

/** Palette / theme preset allowlist files exempt from bare-hex color token ratchet. */
const BARE_HEX_PALETTE_ALLOWLIST = new Set([
  "components/NodeDesignPanel.tsx",
  "lib/theme-prefs.ts",
  "lib/appearance/presets.ts",
]);

/** [AG-01] ZERO EXEMPTIONS ACHIEVED across all workbench TSX. */
const AG01_INLINE_STYLE_BASELINE: Readonly<Record<string, number>> = {};

/** [AG-02a] ZERO EXEMPTIONS ACHIEVED across ALL workbench TSX (`components/`, `features/`, `units/`, `shell/`, `ui-kit/`). */
const AG02_HARDCODED_HEX_BASELINE: Readonly<Record<string, number>> = {};

/**
 * [AG-02c] Post-F01 global bare-hex ratchet across ALL `.tsx` files
 * (counting bare hex literals outside CSS `var(--*, #...)` fallbacks and palette allowlist).
 * Strictly monotonic: ratchet-down only!
 */
const AG02_GLOBAL_BARE_HEX_MAX_TOTAL = 90;
const AG02_GLOBAL_BARE_HEX_BASELINE: Readonly<Record<string, number>> = {
  "components/CroppedVideoPlayer.tsx": 1,
  "components/ExcalidrawStudioPane.tsx": 4,
  "components/TimelineScrubber.tsx": 7,
  "features/resources/ResourceMediaPane.tsx": 3,
  "units/inspector/sections/NodeAuthorityAndSpecialistSection.tsx": 1,
  "units/inspector/sections/NodeExposedControlsSection.tsx": 1,
  "units/inspector/sections/NodeRunResultSection.tsx": 1,
  "units/inspector/sections/NodeSourceEditor.tsx": 1,
  "units/node/kinds/agent-trigger-delivery-cards.tsx": 3,
  "units/node/kinds/management-and-collection-views.tsx": 10,
  "units/node/kinds/media-and-source-cards.tsx": 23,
  "units/node/kinds/media-frame-view.tsx": 2,
  "units/node/kinds/specialist-and-control-cards.tsx": 33,
};

function stripCommentsAndVarFallbacks(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/[^\n]*$/gm, "")
    .replace(/\s\/\/[^\n]*/g, "")
    .replace(/var\(--[^)]*\)/g, "");
}

function countBareHexLiterals(source: string): number {
  const matches = stripCommentsAndVarFallbacks(source).match(ANY_HEX_RE);
  return matches ? matches.length : 0;
}

function evaluateRatchet(params: {
  ruleId: "AG-01" | "AG-02" | "AG-02c";
  description: string;
  relFiles: readonly string[];
  counter: (source: string) => number;
  baseline: Readonly<Record<string, number>>;
  maxTotal?: number;
  fixHint: string;
}): void {
  const { ruleId, description, relFiles, counter, baseline, maxTotal, fixHint } = params;
  const counts = new Map<string, number>();
  let total = 0;

  for (const rel of relFiles) {
    const src = readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
    const count = counter(src);
    if (count > 0) {
      counts.set(rel, count);
      total += count;
    }
  }

  const regressions: string[] = [];
  const tightenHints: string[] = [];

  for (const [rel, count] of [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const allowed = baseline[rel] ?? 0;
    if (count > allowed) {
      regressions.push(
        allowed === 0
          ? `  - ${rel}: ${count} (new unlisted file; baseline is 0)`
          : `  - ${rel}: ${count} > baseline ${allowed} (+${count - allowed})`,
      );
    } else if (count < allowed) {
      tightenHints.push(`  - ${rel}: ${count} < baseline ${allowed} (lower to ${count})`);
    }
  }

  for (const [rel, allowed] of Object.entries(baseline).sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!counts.has(rel)) {
      tightenHints.push(`  - ${rel}: 0 < baseline ${allowed} (remove from baseline)`);
    }
  }

  if (tightenHints.length > 0) {
    console.log(
      `[${ruleId}] Ratchet can be tightened (${tightenHints.length} file${tightenHints.length === 1 ? "" : "s"} improved):\n${tightenHints.join("\n")}`,
    );
  }

  assert.equal(
    regressions.length,
    0,
    [
      `[${ruleId}] ${description} regression detected:`,
      ...regressions,
      `Fix: ${fixHint}`,
    ].join("\n"),
  );

  if (maxTotal !== undefined) {
    assert.ok(
      total <= maxTotal,
      `[${ruleId}] Global total ${total} exceeds locked cap ${maxTotal}. Fix: ${fixHint}`,
    );
  }
}

test("[AG-01] zero inline <style> tags across ALL apps/workbench/web/src/**/*.tsx", () => {
  const tsxFiles = listWorkbenchFiles("", [".tsx"]);
  assert.ok(tsxFiles.length >= 200, `Expected full web/src TSX scan (>=200 files), got ${tsxFiles.length}`);
  evaluateRatchet({
    ruleId: "AG-01",
    description: "TSX inline <style> tag",
    relFiles: tsxFiles,
    counter: (src) => src.match(INLINE_STYLE_RE)?.length ?? 0,
    baseline: AG01_INLINE_STYLE_BASELINE,
    fixHint: "move CSS rules into stylesheet modules (web/src/styles/) instead of adding inline <style> in TSX.",
  });
});

test("[AG-02a] zero hardcoded light/dark hex literals across ALL apps/workbench/web/src/**/*.tsx", () => {
  const tsxFiles = listWorkbenchFiles("", [".tsx"]).filter(
    (rel) => !rel.endsWith("appearance/presets.ts") && !rel.endsWith(".test.tsx"),
  );
  assert.ok(tsxFiles.length >= 200, `Expected full web/src TSX scan (>=200 files), got ${tsxFiles.length}`);
  evaluateRatchet({
    ruleId: "AG-02",
    description: "Hardcoded light/dark hex color (#fff/#ffffff/#000/#000000/#f8fafc/#111/#111111)",
    relFiles: tsxFiles,
    counter: (src) => src.match(HARDCODED_HEX_RE)?.length ?? 0,
    baseline: AG02_HARDCODED_HEX_BASELINE,
    fixHint: "replace hardcoded light/dark hex colors with semantic CSS theme tokens (var(--...)) across all directories.",
  });
});

test("[AG-02b] zero bare hex literals in OfficeStudioPane, ExcalidrawMiniPreview, and ALL ui-kit/**/*.tsx", () => {
  const zeroToleranceFiles = [
    "components/OfficeStudioPane.tsx",
    "components/ExcalidrawMiniPreview.tsx",
    ...listWorkbenchFiles("ui-kit", [".tsx"]),
  ];
  assert.ok(zeroToleranceFiles.length >= 5, `Expected ui-kit + studio pane files, got ${zeroToleranceFiles.length}`);

  const offenders: string[] = [];
  for (const rel of zeroToleranceFiles) {
    const src = readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
    const count = countBareHexLiterals(src);
    if (count > 0) {
      offenders.push(`  - ${rel}: ${count} bare hex literal(s)`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `[AG-02b] Zero-tolerance files must not contain bare hex literals outside var(--*, #...):\n${offenders.join("\n")}`,
  );
});

test("[AG-02c] strict global bare-hex ratchet across ALL apps/workbench/web/src/**/*.tsx", () => {
  const tsxFiles = listWorkbenchFiles("", [".tsx"]).filter(
    (rel) => !BARE_HEX_PALETTE_ALLOWLIST.has(rel) && !rel.endsWith(".test.tsx"),
  );
  evaluateRatchet({
    ruleId: "AG-02c",
    description: "Bare hex color literal outside var(--*, #...) and palette allowlist",
    relFiles: tsxFiles,
    counter: countBareHexLiterals,
    baseline: AG02_GLOBAL_BARE_HEX_BASELINE,
    maxTotal: AG02_GLOBAL_BARE_HEX_MAX_TOTAL,
    fixHint: "use semantic CSS tokens var(--...) instead of adding new bare hex color literals in TSX.",
  });
});
