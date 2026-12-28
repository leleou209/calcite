/**
 * Unit & Static Hygiene Tests for Wave 3 Track W3-A:
 * Flagship Editor Welcome Studio, Reading Time, Standalone HTML Export, Zen Focus Mode,
 * and Hardware-Accelerated Micro-Animations (`calcite-motion-polish.css`).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildStandaloneExportHtml,
  buildUniqueTemplatePath,
  EDITOR_STUDIO_TEMPLATES,
  estimateReadingMetrics,
  extractRecentDocPaths,
} from "../lib/document-studio-helpers.ts";
import { WORKBENCH_SRC_DIR } from "./support/read-sources.ts";

describe("Track W3-A: Reading Metrics, HTML Export, Templates & Recents", () => {
  it("estimates reading time cleanly across empty, CJK, English, and mixed texts", () => {
    assert.deepEqual(estimateReadingMetrics(""), { cjkChars: 0, latinWords: 0, totalWords: 0, minutes: 0 });
    assert.deepEqual(estimateReadingMetrics("   \n\t "), { cjkChars: 0, latinWords: 0, totalWords: 0, minutes: 0 });

    const cjk640 = "方解石工作台".repeat(107); // 642 CJK chars -> ceil(642/320) = 3 min
    const mCjk = estimateReadingMetrics(cjk640);
    assert.equal(mCjk.cjkChars, 642);
    assert.equal(mCjk.latinWords, 0);
    assert.equal(mCjk.minutes, 3);

    const eng440 = Array.from({ length: 440 }, () => "calcite").join(" "); // 440 / 220 = 2 min
    const mEng = estimateReadingMetrics(eng440);
    assert.equal(mEng.latinWords, 440);
    assert.equal(mEng.minutes, 2);

    const shortMixed = estimateReadingMetrics("你好 world");
    assert.equal(shortMixed.totalWords, 3);
    assert.equal(shortMixed.minutes, 1);
  });

  it("renders standalone offline print-ready HTML with full XSS & javascript: URL escaping", () => {
    const md = [
      "# Heading <script>alert(1)</script>",
      "",
      "> Quote with **bold** and `inline <tag>`",
      "",
      "- Item [Safe](https://example.com) and [Bad](javascript:alert(1))",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | <img src=x onerror=alert(2)> |",
      "",
      "```ts",
      "const x = '<script>boom()</script>';",
      "```",
    ].join("\n");

    const lightHtml = buildStandaloneExportHtml({ title: "Spec <script>x</script>", rawMarkdown: md, scheme: "light" });
    assert.match(lightHtml, /<!doctype html>/i);
    assert.match(lightHtml, /<title>Spec &lt;script&gt;x&lt;\/script&gt;<\/title>/);
    assert.doesNotMatch(lightHtml, /<script>/i, "must escape all script tags");
    assert.doesNotMatch(lightHtml, /<img\s+src=x/i, "must escape raw HTML tags in cells");
    assert.doesNotMatch(lightHtml, /href="javascript:/i, "must strip unsafe javascript: links");
    assert.match(lightHtml, /href="https:\/\/example\.com"/);
    assert.match(lightHtml, /<table><thead><tr><th>Col A<\/th><th>Col B<\/th><\/tr><\/thead>/);
    assert.match(lightHtml, /@media print/);
    assert.doesNotMatch(lightHtml, /https?:\/\/cdn\.|fonts\.googleapis\.com/i, "zero external CDN references");

    const darkHtml = buildStandaloneExportHtml({ title: "Dark", rawMarkdown: "Hello", scheme: "dark" });
    assert.match(darkHtml, /color-scheme:dark/);
  });

  it("exposes all 6 curated starter templates and extracts sorted unique recent docs", () => {
    assert.deepEqual(
      EDITOR_STUDIO_TEMPLATES.map((t) => [t.id, t.defaultPath]),
      [
        ["md-mermaid", "tech-design.md"],
        ["word", "report.docx"],
        ["excel", "budget.xlsx"],
        ["ppt", "deck.pptx"],
        ["pdf", "brief.pdf"],
        ["script-py", "scripts/pipeline_step.py"],
      ],
    );
    const mdTpl = EDITOR_STUDIO_TEMPLATES[0]!;
    assert.match(mdTpl.starterContent ?? "", /```mermaid/);

    const recent = extractRecentDocPaths({
      "editor:file:workspace:docs/old.md": { updatedAt: 100 },
      "editor:file:workspace:src/app.ts": { updatedAt: 500 },
      "editor:file:ext:guide.epub": { updatedAt: 300 },
      "editor:diff:u:src/app.ts": { updatedAt: 999 },
    });
    assert.deepEqual(
      recent.map((r) => `${r.mountAlias}:${r.relPath}`),
      ["workspace:src/app.ts", "ext:guide.epub", "workspace:docs/old.md"],
    );

    const existing = new Set(["tech-design.md", "scripts/pipeline_step.py"]);
    assert.equal(buildUniqueTemplatePath("report.docx", existing, "120000"), "report.docx");
    assert.equal(buildUniqueTemplatePath("tech-design.md", existing, "120000"), "tech-design-120000.md");
    assert.equal(buildUniqueTemplatePath("scripts/pipeline_step.py", existing, "120000"), "scripts/pipeline_step-120000.py");
  });
});

describe("Track W3-A: Static Hygiene, Line Caps, Motion & Zen Gates", () => {
  it("enforces caps, zero bare hex, zero native select, zero as any, and reduced-motion override", () => {
    const caps: Array<[string, number]> = [
      ["lib/document-studio-helpers.ts", 160],
      ["features/workbench-dock/EditorWelcomeStudio.tsx", 240],
      ["styles/05-features/calcite-motion-polish.css", 240],
      ["features/workbench-dock/MarkdownDocumentSurface.tsx", 295],
      ["features/editors/OfficeWordEditorPane.tsx", 355],
      ["features/editors/OfficeEbookReaderPane.tsx", 330],
      ["features/workbench-dock/EditorWorkbenchSurface.tsx", 635],
    ];
    const selectTagRe = new RegExp("<" + "select\\b", "i");
    for (const [rel, cap] of caps) {
      const content = readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
      const lines = content.split(/\r?\n/).length;
      assert.ok(lines <= cap, `${rel} is ${lines}L (cap ${cap}L)`);
      assert.doesNotMatch(content, /#[0-9a-fA-F]{3,8}(?![0-9a-fA-F])/, `${rel} must have zero bare hex`);
      assert.doesNotMatch(content, selectTagRe, `${rel} must not contain native select tags`);
      assert.doesNotMatch(content, /\bas\s+any\b/, `${rel} must not use as any`);
    }

    const motionCss = readFileSync(path.join(WORKBENCH_SRC_DIR, "styles", "05-features", "calcite-motion-polish.css"), "utf8");
    for (const kf of ["calcite-surface-enter", "calcite-menu-pop", "calcite-drawer-slide", "calcite-tab-underline", "calcite-welcome-stagger", "calcite-edge-flow"]) {
      assert.match(motionCss, new RegExp(`@keyframes\\s+${kf}\\b`), `missing @keyframes ${kf}`);
    }
    assert.match(motionCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/, "must honor prefers-reduced-motion");
    assert.match(motionCss, /\.editor-wb-surface\.is-zen-focus/, "must style Zen Focus Mode");

    const dockCss = readFileSync(path.join(WORKBENCH_SRC_DIR, "styles", "05-features", "calcite-dockview.css"), "utf8");
    assert.match(dockCss, /@import\s+"\.\/calcite-motion-polish\.css";/, "calcite-dockview.css must import calcite-motion-polish.css");

    const wbSrc = readFileSync(path.join(WORKBENCH_SRC_DIR, "features", "workbench-dock", "EditorWorkbenchSurface.tsx"), "utf8");
    assert.match(wbSrc, /<EditorWelcomeStudio\b/);
    assert.match(wbSrc, /data-testid="editor-zen-toggle-btn"/);
    assert.match(wbSrc, /data-testid="editor-zen-exit-btn"/);

    // Wave 4B: GraphHealthDrawer & FlowCanvas live health pill hygiene + line caps
    const healthDrawerSrc = readFileSync(path.join(WORKBENCH_SRC_DIR, "components", "GraphHealthDrawer.tsx"), "utf8");
    assert.ok(healthDrawerSrc.split(/\r?\n/).length <= 280, "GraphHealthDrawer.tsx must be <= 280L");
    assert.doesNotMatch(healthDrawerSrc, /#[0-9a-fA-F]{3,8}(?![0-9a-fA-F])/, "GraphHealthDrawer.tsx must have 0 bare hex");
    assert.doesNotMatch(healthDrawerSrc, selectTagRe, "GraphHealthDrawer.tsx must have 0 native select");
    assert.match(healthDrawerSrc, /data-testid="canvas-health-drawer"/);
    assert.match(healthDrawerSrc, /data-testid="canvas-health-autofix-btn"/);

    const flowCanvasSrc = readFileSync(path.join(WORKBENCH_SRC_DIR, "components", "FlowCanvas.tsx"), "utf8");
    assert.ok(flowCanvasSrc.split(/\r?\n/).length <= 560, "FlowCanvas.tsx must be <= 560L");
    assert.match(flowCanvasSrc, /LazyGraphHealthDrawer/);
    assert.match(flowCanvasSrc, /data-testid="canvas-health-btn"/);
  });
});
