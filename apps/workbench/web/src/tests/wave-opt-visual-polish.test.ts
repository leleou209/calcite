/**
 * Wave Opt Visual Polish — Design Tokens, WCAG Contrast, Motion Scale,
 * Desktop Zen Focus, GPU Canvas Degrade, Unified Scrollbars & IME Escape Guards.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { applyThemeToDocument } from "../lib/appearance/apply-tokens.ts";
import { buildPrefsFromCuratedStyle, resolveTheme } from "../lib/appearance/resolver.ts";
import { WORKBENCH_SRC_DIR } from "./support/read-sources.ts";

const readSrc = (rel: string): string => readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");

function relativeLuminance(hex: string): number {
  const clean = hex.replace("#", "");
  const toLinear = (channel: number): number => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const r = toLinear(Number.parseInt(clean.slice(0, 2), 16));
  const g = toLinear(Number.parseInt(clean.slice(2, 4), 16));
  const b = toLinear(Number.parseInt(clean.slice(4, 6), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA: string, hexB: string): number {
  const la = relativeLuminance(hexA);
  const lb = relativeLuminance(hexB);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

function captureThemeVars(theme: ReturnType<typeof resolveTheme>): {
  vars: Map<string, string>;
  dataset: Record<string, string>;
} {
  const vars = new Map<string, string>();
  const dataset: Record<string, string> = {};
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    documentElement: {
      dataset,
      style: {
        colorScheme: "",
        setProperty: (k: string, v: string) => {
          vars.set(k, v);
        },
      },
    },
  };
  try {
    applyThemeToDocument(theme);
    return { vars, dataset };
  } finally {
    if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = prevDoc;
  }
}

describe("1. Color Harmony & WCAG Contrast", () => {
  it("derives theme-aware surface-hover, line-2, float-bg, and WCAG AA --warn-ink in applyThemeToDocument", () => {
    for (const presetId of ["sky-blue", "cloud-gray", "mist-green", "warm-paper"] as const) {
      const theme = resolveTheme({ presetId });
      const { vars } = captureThemeVars(theme);
      assert.doesNotMatch(vars.get("--surface-hover") ?? "", /#ECE7DA/i, `${presetId} must not hardcode warm-beige hover`);
      assert.match(vars.get("--surface-hover") ?? "", /^color-mix\(in oklab,/);
      assert.doesNotMatch(vars.get("--line-2") ?? "", /#EFEAE0/i, `${presetId} must not hardcode warm-beige line-2`);
      assert.match(vars.get("--line-2") ?? "", /^color-mix\(in oklab,/);
      assert.equal(vars.get("--float-bg"), "rgba(255, 255, 255, 0.92)");
      assert.equal(vars.get("--warn-ink"), "#9A5B00");
      assert.ok(vars.get("--accent-on-solid"), `${presetId} must define --accent-on-solid`);
    }

    // Light warning ink meets WCAG AA (>= 4.5:1) on white and sky-blue subtle surface
    assert.ok(contrastRatio("#9A5B00", "#FFFFFF") >= 4.5);
    assert.ok(contrastRatio("#9A5B00", "#F3F7FC") >= 4.5);

    // Dark themes keep hover distinct from borderColor, zero glareWhite, and WCAG AAA --warn-ink
    for (const theme of [
      resolveTheme({ presetId: "midnight-ink" }),
      resolveTheme({ presetId: "comfy-graphite" }),
      resolveTheme({ presetId: "warm-obsidian" }),
      resolveTheme(buildPrefsFromCuratedStyle({ presetId: "sky-blue" }, "antigravity")),
    ]) {
      const { vars } = captureThemeVars(theme);
      const hover = vars.get("--surface-hover") ?? "";
      assert.notEqual(hover, theme.borderColor, `${theme.id} dark hover must stay distinct from borderColor`);
      assert.match(hover, /^color-mix\(in oklab,/);
      assert.doesNotMatch(hover, /#ffffff/i);
      assert.equal(vars.get("--warn-ink"), "#FCD34D");
      assert.ok(contrastRatio("#FCD34D", theme.surfaceBg) >= 7.0);
    }
  });

  it("aligns pre-hydration 00-tokens.css defaults to sky-blue cool-neutral, 38px topbar, EF Sans 500 600, and --warn-ink", () => {
    const tokensCss = readSrc("styles/00-tokens.css");
    assert.match(tokensCss, /HarmonyOS_Sans_SC_Medium\.woff2"\) format\("woff2"\);\s*font-weight:\s*500 600;/);
    assert.match(tokensCss, /--surface-2:\s*#F3F7FC;/);
    assert.match(tokensCss, /--border:\s*#D3DFEE;/);
    assert.match(tokensCss, /--border-strong:\s*#B5C7DD;/);
    assert.match(tokensCss, /--top:\s*38px;/);
    assert.match(tokensCss, /--warn-ink:\s*#9A5B00;/);
    assert.doesNotMatch(tokensCss, /--surface-hover:\s*#ECE7DA/i);
    assert.doesNotMatch(tokensCss, /--float-bg:\s*rgba\(255,\s*253,\s*249/i);
  });

  it("eliminates low-contrast color: var(--yellow) and dark-unsafe light pastels in feature & wiring CSS", () => {
    const bareHexRe = /#[0-9a-fA-F]{3,8}(?![0-9a-fA-F])/;

    for (const rel of [
      "styles/05-features/graph-health-drawer.css",
      "styles/05-features/calcite-dockview.css",
    ]) {
      const css = readSrc(rel);
      assert.doesNotMatch(css, bareHexRe, `${rel} must contain zero bare hex`);
      assert.doesNotMatch(css, /(?:^|[{;\s])color:\s*var\(--yellow\)\s*;/, `${rel} must use --warn-ink for warning foregrounds`);
      assert.match(css, /color:\s*var\(--warn-ink,\s*var\(--yellow\)\);/);
    }

    const darkCss = readSrc("styles/05-features/models-and-settings.css");
    assert.match(darkCss, /\[data-color-scheme="dark"\]\s*\{[\s\S]*?--warn-ink:\s*#FCD34D;/);
    assert.doesNotMatch(darkCss, /\.calcite-md-mermaid-warn\s*\{[^}]*color:\s*var\(--yellow\)\s*;/);
    assert.match(darkCss, /\.calcite-md-mermaid-warn\s*\{[^}]*color:\s*var\(--warn-ink,\s*var\(--yellow\)\);/);

    const wiringCss = readSrc("styles/04c-ports-and-wiring.css");
    assert.doesNotMatch(wiringCss, /color:\s*#141416/i, "accent-solid surfaces must use var(--accent-on-solid)");
    assert.match(wiringCss, /\.ns-running\s*\{[^}]*color:\s*var\(--accent-on-solid\);/);
    assert.match(wiringCss, /\.quickbar button:hover\s*\{[^}]*color:\s*var\(--accent-on-solid\);/);
    assert.match(wiringCss, /\.run-tag\.run\s*\{[^}]*color:\s*var\(--accent-on-solid\);/);
    assert.match(wiringCss, /\.focus-mobile-tabs button\.on\s*\{[^}]*color:\s*var\(--accent-on-solid\);/);
    for (const banned of [/#FFFBEB/i, /#FEF2F2/i, /#F0FDF4/i, /rgba\(255,\s*253,\s*249/i]) {
      assert.doesNotMatch(wiringCss, banned, `04c-ports-and-wiring.css must not hardcode ${banned}`);
    }
  });
});

describe("2. Motion Scale, Tab Underline, Refresh Spin & Desktop Zen Focus", () => {
  it("keeps calcite-motion-polish.css <= 240L, zero bare hex, motion-scaled, backwards fill, and Desktop Zen clearance", () => {
    const motionCss = readSrc("styles/05-features/calcite-motion-polish.css");
    const lineCount = motionCss.split(/\r?\n/).length;
    assert.ok(lineCount <= 240, `calcite-motion-polish.css must stay <= 240L, got ${lineCount}L`);
    assert.doesNotMatch(motionCss, /#[0-9a-fA-F]{3,8}(?![0-9a-fA-F])/);
    assert.match(
      motionCss,
      /\.doc-surface,\s*\.editor-office-pane,\s*\.ide-editor-pane\s*\{[^}]*calcite-surface-enter\s+calc\(160ms\s*\*\s*var\(--fx-motion-scale,\s*1\)\)[^}]*backwards;/,
    );
    assert.match(motionCss, /calc\(120ms\s*\*\s*var\(--fx-motion-scale,\s*1\)\)/);
    assert.match(motionCss, /calc\(180ms\s*\*\s*var\(--fx-motion-scale,\s*1\)\)/);
    assert.match(motionCss, /calc\(900ms\s*\*\s*var\(--fx-motion-scale,\s*1\)\)/);
    assert.match(motionCss, /html\[data-desktop="true"\]\s+\.editor-wb-surface\.is-zen-focus\s*\{[^}]*top:\s*38px;/);
    assert.match(motionCss, /\[data-fx-motion="reduced"\]\s+\.doc-surface/);
  });

  it("reveals animated active tab underline and spins IDE refresh loading icons in calcite-dockview.css", () => {
    const dockCss = readSrc("styles/05-features/calcite-dockview.css");
    const activeTabRule = dockCss.match(/\.editor-doc-tab\.is-active\s*\{[^}]*\}/)?.[0] ?? "";
    assert.ok(activeTabRule.length > 0, ".editor-doc-tab.is-active rule must exist");
    assert.doesNotMatch(activeTabRule, /box-shadow:\s*inset\s+0\s+-2px/, "static inset underline must not occlude ::after animation");
    assert.match(dockCss, /@keyframes\s+calcite-ide-refresh-spin\b/);
    assert.match(dockCss, /\.ide-empty-state\[data-testid\$="-loading"\]\s*>\s*svg/);
    assert.match(dockCss, /calc\(950ms\s*\*\s*var\(--fx-motion-scale,\s*1\)\)/);
    assert.match(dockCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.ide-empty-state/);
    assert.match(dockCss, /\[data-fx-motion="reduced"\]\s+\.ide-empty-state/);
  });
});

describe("3. GPU Canvas Degrade & Unified Semantic Scrollbars", () => {
  it("disables shaded node SVG drop-shadow filter on interaction, low LOD, and large-graph degrade", () => {
    const geoCss = readSrc("styles/04d-node-v2-geometry.css");
    assert.match(geoCss, /\.calcite-flow-canvas\[data-interacting="true"\]\s+\.calcite-node-geo-svg\.pass-shaded/);
    assert.match(geoCss, /\.calcite-flow-canvas\[data-zoom-lod="low"\]\s+\.calcite-node-geo-svg\.pass-shaded/);
    assert.match(geoCss, /\.calcite-flow-canvas\[data-fx-large-degrade="true"\]\s+\.calcite-node-geo-svg\.pass-shaded/);
    assert.match(geoCss, /pass-shaded[\s\S]*?filter:\s*none\s*!important;/);
  });

  it("replaces universal node-card wildcard pause with targeted animated classes and consolidates 5px semantic scrollbars", () => {
    const pfCss = readSrc("styles/05-features/prefab-factory.css");
    assert.doesNotMatch(pfCss, /\.calcite-flow-node-card\s+\*/, "must not use universal wildcard inside .calcite-flow-node-card");
    assert.match(pfCss, /\.calcite-geo-shimmer/);
    assert.match(pfCss, /\.calcite-selection-ring-dash/);
    assert.match(pfCss, /animation-play-state:\s*paused\s*!important;/);
    assert.match(pfCss, /\*::-webkit-scrollbar\s*\{[\s\S]*?width:\s*5px;/);
    assert.match(pfCss, /\*::-webkit-scrollbar-button\s*\{[\s\S]*?display:\s*none;/);
    assert.match(pfCss, /var\(--scrollbar-thumb/);

    const layoutCss = readSrc("styles/04a-canvas-layout.css");
    assert.doesNotMatch(layoutCss, /#c9c3b3/i, "04a-canvas-layout.css must not leak warm-beige scrollbar in dark mode");
    assert.match(layoutCss, /var\(--scrollbar-thumb/);

    const darkCss = readSrc("styles/05-features/models-and-settings.css");
    assert.doesNotMatch(darkCss, /::-webkit-scrollbar\s*\{[^}]*width:\s*7px/);
    assert.match(darkCss, /\[data-color-scheme="dark"\]\s+\*::-webkit-scrollbar\s*\{[^}]*width:\s*5px;/);

    const variantsCss = readSrc("styles/appearance-style-variants.css");
    assert.doesNotMatch(variantsCss, /::-webkit-scrollbar\s*\{[^}]*width:\s*7px/);
    assert.match(variantsCss, /var\(--scrollbar-thumb/);
  });
});

describe("4. Chinese IME Escape Guards", () => {
  it("guards Escape and hotkeys with isComposing || keyCode === 229 in ModalFrame.tsx and NodeFocusStudio.tsx", () => {
    for (const rel of [
      "shell/modals/ModalFrame.tsx",
      "components/NodeFocusStudio.tsx",
    ]) {
      const src = readSrc(rel);
      assert.match(src, /isComposing\s*\|\|\s*(?:e|event)\.keyCode\s*===\s*229/, `${rel} must guard IME composition on Escape`);
      assert.doesNotMatch(src, /@ts-ignore/, `${rel} must not use @ts-ignore`);
      assert.doesNotMatch(src, /\bas\s+any\b/, `${rel} must not use as any`);
    }
  });
});
