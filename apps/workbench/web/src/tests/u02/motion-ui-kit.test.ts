/**
 * Calcite Motion UI-Kit tests (Track M2-A):
 * - Pure helpers loaded directly from ui-kit/motion/ TSX modules:
 *   splitTickerParts, formatTickerText, formatThinkingElapsed, formatBadgeCount.
 * - Static architecture & gate compliance:
 *   - Zero inline <style> tags (AG-01)
 *   - Zero hardcoded hex colors (AG-02)
 *   - Zero imports from business units (AG-05)
 *   - styles/02b-motion-and-micro-ui.css exists, is imported in styles/index.css,
 *     stays <= 60 KB (AG-06), defines light & [data-color-scheme="dark"] selectors,
 *     and honors both [data-fx-motion="reduced"] and @media (prefers-reduced-motion: reduce).
 *   - Consumer wiring: DataKnowledgeHub, EfficiencyWaterfall, EnvironmentMonitorPanel
 *     import and render motion primitives (LiquidSegmentedControl, NumberTicker, StatusBadge).
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { WORKBENCH_SRC_DIR, listWorkbenchFiles } from "../support/read-sources.ts";
import type { NumberTickerPart } from "../../ui-kit/motion/NumberTicker.tsx";

const CSS_MAX_BYTES = 60 * 1024;
const INLINE_STYLE_RE = /<style(?![a-zA-Z0-9_-])/g;
const HEX_COLOR_RE = /#[0-9a-fA-F]{3,8}\b/;
const FORBIDDEN_IMPORT_RE =
  /from\s+["'][^"']*(?:features\/|units\/|governance|\/Pages\.tsx|FlowCanvas|Inspector|AssistantDrawer|PrefabFactory|AppSpecialists|BrowserDock|TerminalGrid|ResourceDrawer|NodeFocusStudio)/i;

function readRel(rel: string): string {
  return readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
}

function loadTsxModuleExports<T>(relPath: string): T {
  const absPath = path.join(WORKBENCH_SRC_DIR, relPath);
  const source = readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    fileName: absPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} as T };
  const req = createRequire(absPath);
  const runner = new Function("require", "module", "exports", transpiled.outputText);
  runner(req, mod, mod.exports);
  return mod.exports;
}

const { splitTickerParts, formatTickerText } = loadTsxModuleExports<{
  splitTickerParts: (text: string) => NumberTickerPart[];
  formatTickerText: (
    value: number,
    locale?: string,
    format?: Intl.NumberFormatOptions,
  ) => string;
}>("ui-kit/motion/NumberTicker.tsx");

const { formatThinkingElapsed } = loadTsxModuleExports<{
  formatThinkingElapsed: (seconds: number, locale?: "zh-CN" | "en-US") => string;
}>("ui-kit/motion/ThinkingLoader.tsx");

const { formatBadgeCount } = loadTsxModuleExports<{
  formatBadgeCount: (count: number, max?: number) => string;
}>("ui-kit/motion/StatusBadge.tsx");

test("motion/NumberTicker: splitTickerParts handles integers, decimals, negatives, grouping, and currency/percent", () => {
  // Integers keyed from right so ones digit stays "d0"
  assert.deepEqual(splitTickerParts("42"), [
    { key: "d1", digit: 4 },
    { key: "d0", digit: 2 },
  ]);

  // Grouped thousands keep d0 on the rightmost digit
  assert.deepEqual(splitTickerParts("1,234"), [
    { key: "d3", digit: 1 },
    { key: "s0", char: "," },
    { key: "d2", digit: 2 },
    { key: "d1", digit: 3 },
    { key: "d0", digit: 4 },
  ]);

  // Decimals
  assert.deepEqual(splitTickerParts("3.14"), [
    { key: "d2", digit: 3 },
    { key: "s0", char: "." },
    { key: "d1", digit: 1 },
    { key: "d0", digit: 4 },
  ]);

  // Negatives
  assert.deepEqual(splitTickerParts("-9"), [
    { key: "s0", char: "-" },
    { key: "d0", digit: 9 },
  ]);

  // Currency and percent symbols stay static
  assert.deepEqual(splitTickerParts("$1,000%"), [
    { key: "s2", char: "$" },
    { key: "d3", digit: 1 },
    { key: "s1", char: "," },
    { key: "d2", digit: 0 },
    { key: "d1", digit: 0 },
    { key: "d0", digit: 0 },
    { key: "s0", char: "%" },
  ]);
});

test("motion/NumberTicker: formatTickerText formats decimals, locale grouping, and non-finite guards", () => {
  assert.equal(formatTickerText(1234.5, "en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }), "1,234.50");
  assert.equal(formatTickerText(42, "zh-CN", { maximumFractionDigits: 0 }), "42");
  assert.equal(formatTickerText(0.042, "en-US", { minimumFractionDigits: 3, maximumFractionDigits: 3 }), "0.042");
  assert.equal(formatTickerText(Number.NaN, "en-US"), "–");
  assert.equal(formatTickerText(Number.POSITIVE_INFINITY, "zh-CN"), "–");
});

test("motion/ThinkingLoader: formatThinkingElapsed formats zh-CN and en-US durations", () => {
  // zh-CN
  assert.equal(formatThinkingElapsed(0, "zh-CN"), "0秒");
  assert.equal(formatThinkingElapsed(6, "zh-CN"), "6秒");
  assert.equal(formatThinkingElapsed(75, "zh-CN"), "1分 15秒");
  assert.equal(formatThinkingElapsed(3600 + 5 * 60, "zh-CN"), "1时 05分");
  assert.equal(formatThinkingElapsed(27 * 3600, "zh-CN"), "1天 3时");

  // en-US
  assert.equal(formatThinkingElapsed(6, "en-US"), "6s");
  assert.equal(formatThinkingElapsed(75, "en-US"), "1m 15s");
  assert.equal(formatThinkingElapsed(2 * 3600 + 5 * 60, "en-US"), "2h 05m");
  assert.equal(formatThinkingElapsed(3 * 24 * 3600 + 4 * 3600, "en-US"), "3d 4h");

  // Negative & non-finite safety
  assert.equal(formatThinkingElapsed(-5, "en-US"), "0s");
  assert.equal(formatThinkingElapsed(Number.NaN, "zh-CN"), "0秒");
});

test("motion/StatusBadge: formatBadgeCount caps overflow with + and clamps invalid inputs", () => {
  assert.equal(formatBadgeCount(0), "0");
  assert.equal(formatBadgeCount(7), "7");
  assert.equal(formatBadgeCount(99, 99), "99");
  assert.equal(formatBadgeCount(100, 99), "99+");
  assert.equal(formatBadgeCount(1500, 999), "999+");
  assert.equal(formatBadgeCount(-3, 99), "0");
  assert.equal(formatBadgeCount(Number.NaN, 99), "0");
});

test("AG-01 / AG-02 / AG-05: ui-kit/motion/ files are pure and token-compliant", () => {
  const motionFiles = listWorkbenchFiles("ui-kit/motion", [".ts", ".tsx"]);
  assert.ok(motionFiles.length >= 6, `Expected >= 6 files in ui-kit/motion/, got ${motionFiles.length}`);

  for (const rel of motionFiles) {
    const src = readRel(rel);
    assert.doesNotMatch(src, INLINE_STYLE_RE, `AG-01 violation: inline <style> in ${rel}`);
    assert.doesNotMatch(src, HEX_COLOR_RE, `AG-02 violation: hardcoded hex color in ${rel}`);
    assert.doesNotMatch(src, FORBIDDEN_IMPORT_RE, `AG-05 violation: business-unit import in ${rel}`);
  }
});

test("AG-06: styles/02b-motion-and-micro-ui.css exists, is imported, <= 60 KB, and supports dark & reduced motion", () => {
  const rel = "styles/02b-motion-and-micro-ui.css";
  const abs = path.join(WORKBENCH_SRC_DIR, rel);
  assert.ok(existsSync(abs), `Missing ${rel}`);

  const bytes = statSync(abs).size;
  assert.ok(bytes <= CSS_MAX_BYTES, `AG-06 violation: ${rel} is ${bytes} bytes (> ${CSS_MAX_BYTES})`);

  const indexCss = readRel("styles/index.css");
  assert.match(indexCss, /@import\s+"\.\/02b-motion-and-micro-ui\.css"/);

  const css = readRel(rel);
  assert.match(css, /:root\s*\{/);
  assert.match(css, /\[data-color-scheme="dark"\]/);
  assert.match(css, /\[data-fx-motion="reduced"\]/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
});

test("Track M2-A consumer wiring: Hub, Waterfall, and EnvironmentMonitor render motion primitives", () => {
  const hubSrc = readRel("components/DataKnowledgeHub.tsx");
  assert.match(hubSrc, /<LiquidSegmentedControl\b/);
  assert.match(hubSrc, /<NumberTicker\b/);
  assert.match(hubSrc, /<ShimmerSkeleton\b/);
  assert.match(hubSrc, /<StatusBadge\b/);
  for (const tabId of ["dkh-tab-overview", "dkh-tab-vault", "dkh-tab-library", "dkh-tab-tables"]) {
    assert.ok(hubSrc.includes(tabId), `DataKnowledgeHub missing ${tabId}`);
  }

  const panelsSrc = readRel("features/knowledge/DataKnowledgePanels.tsx");
  assert.match(panelsSrc, /<ShimmerSkeleton\b/);
  assert.match(panelsSrc, /<StatusBadge\b/);

  const waterfallSrc = readRel("components/EfficiencyWaterfall.tsx");
  assert.match(waterfallSrc, /<NumberTicker\b/);

  const monitorSrc = readRel("components/EnvironmentMonitorPanel.tsx");
  assert.match(monitorSrc, /<NumberTicker\b/);
  assert.match(monitorSrc, /<StatusBadge\b/);
  assert.match(monitorSrc, /<ShimmerSkeleton\b/);
});

test("Track M2-B consumer wiring: Assistant, LiveStream, RightDockSlider, and BottomDock render motion primitives", () => {
  const assistantListSrc = readRel("features/assistant/AssistantMessageList.tsx");
  assert.match(assistantListSrc, /<ThinkingLoader\b/);
  assert.match(assistantListSrc, /<ShimmerText\b/);

  const liveStreamSrc = readRel("components/LiveStreamPanel.tsx");
  assert.match(liveStreamSrc, /<ThinkingLoader\b/);
  assert.match(liveStreamSrc, /<StatusBadge\b/);
  assert.match(liveStreamSrc, /<ShimmerText\b/);

  const sliderSrc = readRel("components/RightDockModeSlider.tsx");
  assert.match(sliderSrc, /data-dir=/);
  assert.match(sliderSrc, /data-testid="right-dock-mode-slider"/);

  const dockHostSrc = readRel("shell/BottomDockHost.tsx");
  assert.match(dockHostSrc, /<StatusBadge\b/);

  const bottomConsoleSrc = readRel("components/BottomConsole.tsx");
  assert.match(bottomConsoleSrc, /<StatusBadge\b/);
});
