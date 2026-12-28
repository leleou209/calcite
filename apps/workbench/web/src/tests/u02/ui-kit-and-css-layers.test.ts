import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { listWorkbenchFiles, WORKBENCH_SRC_DIR } from "../support/read-sources.ts";
import { MIN_HOTZONE_PX, computeInnerBorderRadius } from "../../ui-kit/tokens/geometry.ts";
import { Z_INDEX } from "../../ui-kit/tokens/z-index.ts";

const CSS_MAX_BYTES = 60 * 1024;
const SOURCE_MAX_LINES = 800;

function readRel(rel: string): string {
  return readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
}

function lineCount(rel: string): number {
  return readRel(rel).split(/\r?\n/).length;
}

test("AG-06 CSS gate: styles.css is a thin entry and every file under styles/ is <= 60 KB", () => {
  const entryPath = path.join(WORKBENCH_SRC_DIR, "styles.css");
  const entrySize = statSync(entryPath).size;
  const entryContent = readFileSync(entryPath, "utf8");
  assert.ok(entrySize < 1024, `styles.css should be thin entry (<1KB), got ${entrySize} bytes`);
  assert.match(entryContent, /@import\s+"\.\/styles\/index\.css"/);

  const indexCss = readRel("styles/index.css");
  const cssFiles = listWorkbenchFiles("styles", [".css"]);
  assert.ok(cssFiles.length >= 18, `Expected layered CSS files under styles/, got ${cssFiles.length}`);

  for (const rel of cssFiles) {
    const abs = path.join(WORKBENCH_SRC_DIR, rel);
    const bytes = statSync(abs).size;
    assert.ok(
      bytes <= CSS_MAX_BYTES,
      `AG-06 violation: ${rel} is ${bytes} bytes (> ${CSS_MAX_BYTES} bytes / 60 KB limit)`,
    );
  }

  // Every @import in styles/index.css must resolve to an existing file.
  const imports = [...indexCss.matchAll(/@import\s+"(\.\/[^"]+)"/g)].map((m) => m[1]!);
  assert.ok(imports.length >= 18, `Expected >= 18 layer imports in styles/index.css, got ${imports.length}`);
  for (const imp of imports) {
    const target = path.resolve(WORKBENCH_SRC_DIR, "styles", imp);
    assert.ok(existsSync(target), `Missing imported CSS layer: ${imp}`);
  }
});

test("U02 Shell CSS migration: W6_TOPBAR_CSS rules live in styles/03-shell-and-navigation.css", () => {
  const shellCss = readRel("styles/03-shell-and-navigation.css");
  assert.match(shellCss, /\.topbar-brand-toggle\s*\{/);
  assert.match(shellCss, /\.topbar-brand-toggle\[data-state="open"\]\s*\{/);
  assert.match(shellCss, /\.topbar-guide-btn\s*\{/);
  assert.match(shellCss, /\.topbar-guide-mark\s*\{/);
  assert.match(shellCss, /@media\s*\(max-width:\s*640px\)/);
});

test("AG-05 U02 purity: ui-kit/ exports canonical primitives with ZERO business-unit imports", () => {
  const uiKitIndex = readRel("ui-kit/index.ts");
  for (const symbol of [
    "Z_INDEX",
    "MIN_HOTZONE_PX",
    "computeInnerBorderRadius",
    "HubPageShell",
    "SplitPane",
    "DrawerShell",
    "SettingsSubnavLayout",
    "TabStripShell",
    "ImeInput",
    "CalciteSelect",
    "CalciteMenu",
    "ConfirmDialog",
    "MarkdownField",
    "SearchInput",
    "ErrorSurface",
    "EmptyState",
    "ActionButton",
    "ErrorBoundary",
  ]) {
    assert.ok(uiKitIndex.includes(symbol), `ui-kit/index.ts must export ${symbol}`);
  }

  const forbiddenImportRe =
    /from\s+["'][^"']*(?:features\/|units\/|governance|\/Pages\.tsx|FlowCanvas|Inspector|AssistantDrawer|PrefabFactory|AppSpecialists|BrowserDock|TerminalGrid|ResourceDrawer|NodeFocusStudio)/i;

  const uiKitFiles = listWorkbenchFiles("ui-kit", [".ts", ".tsx"]);
  assert.ok(uiKitFiles.length >= 10, `Expected >= 10 files in ui-kit/, got ${uiKitFiles.length}`);
  for (const rel of uiKitFiles) {
    const src = readRel(rel);
    assert.doesNotMatch(src, forbiddenImportRe, `AG-05 violation: ${rel} imports a business unit`);
    assert.doesNotMatch(src, /\bwindow\.(?:confirm|alert|prompt)\s*\(/, `Forbidden native dialog in ${rel}`);
    assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}\b/, `Hardcoded hex color in ${rel}`);
  }

  // ErrorSurface must strictly require StructuredErrorInfo (no bare string union).
  const errorSurface = readRel("ui-kit/feedback/ErrorSurface.tsx");
  assert.match(errorSurface, /error:\s*StructuredErrorInfo;/);
  assert.doesNotMatch(errorSurface, /error:\s*StructuredErrorInfo\s*\|\s*string/);
});

test("U02 tokens & geometry helpers behave deterministically", () => {
  assert.equal(MIN_HOTZONE_PX, 10);
  assert.equal(computeInnerBorderRadius(14, 4), 10);
  assert.equal(computeInnerBorderRadius(6, 10), 0);
  assert.equal(computeInnerBorderRadius(6, 10, 2), 2);
  assert.equal(computeInnerBorderRadius(Number.NaN, 4, 3), 3);

  assert.ok(Z_INDEX.backdrop < Z_INDEX.card);
  assert.ok(Z_INDEX.card < Z_INDEX.topbar);
  assert.ok(Z_INDEX.topbar < Z_INDEX.splitter);
  assert.ok(Z_INDEX.splitter < Z_INDEX.modalBackdrop);
  assert.ok(Z_INDEX.modalBackdrop < Z_INDEX.portal);
  assert.ok(Z_INDEX.portal < Z_INDEX.emergencyToast);
});

test("U02 OpenUI public layer & AG-06 oversize splits (icons/ui + CalciteOpenUiRenderer)", () => {
  const openuiIndex = readRel("openui/index.ts");
  assert.match(openuiIndex, /CalciteOpenUiRenderer/);
  assert.match(openuiIndex, /OpenUiExtraWidgets/);
  assert.match(openuiIndex, /OpenUiMarkdownBlock/);
  assert.match(openuiIndex, /openui-renderer-logic/);
  const openuiCodeLines = openuiIndex.split(/\r?\n/).filter((l) => !/^\s*(?:\/\/|\/\*|\*)/.test(l)).join("\n");
  assert.doesNotMatch(openuiCodeLines, /governance/i);

  const splitTargets = [
    "components/icons/ui.tsx",
    "components/icons/ui-core.tsx",
    "components/icons/ui-domain.tsx",
    "components/openui/CalciteOpenUiRenderer.tsx",
    "components/openui/OpenUiPrimitiveRenderers.tsx",
  ];
  for (const rel of splitTargets) {
    const lines = lineCount(rel);
    assert.ok(lines <= SOURCE_MAX_LINES, `AG-06 violation: ${rel} has ${lines} lines (> ${SOURCE_MAX_LINES})`);
  }
});
