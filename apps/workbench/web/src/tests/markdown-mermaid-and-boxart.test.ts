/**
 * Unit tests for Sprint v0.7.1 Track M1: Markdown Mermaid Rendering & 2:1 CJK Box-Drawing Art Helpers.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  extractMarkdownCodeLanguage,
  isBoxDrawingArtBlock,
  isMermaidLanguageClass,
  normalizeBoxDrawingText,
  sanitizeSvgMarkupString,
} from "../lib/markdown-code-helpers.ts";
import { WORKBENCH_SRC_DIR } from "./support/read-sources.ts";

describe("Track M1: Markdown Mermaid & 2:1 Box-Drawing Art Helpers", () => {
  it("recognizes mermaid language classes and extracts normalized code languages", () => {
    assert.equal(isMermaidLanguageClass("language-mermaid"), true);
    assert.equal(isMermaidLanguageClass("hljs lang-mermaid extra"), true);
    assert.equal(isMermaidLanguageClass("language-ts"), false);
    assert.equal(isMermaidLanguageClass(undefined), false);

    assert.equal(extractMarkdownCodeLanguage("language-typescript"), "typescript");
    assert.equal(extractMarkdownCodeLanguage("lang-TXT"), "txt");
    assert.equal(extractMarkdownCodeLanguage(""), "");
  });

  it("detects Unicode CJK box-drawing diagrams & ASCII art while ignoring normal source code", () => {
    const cjkBoxDiagram = [
      "┌─── PC (上位机 / Python) ───┐",
      "│  指令下发  ──►  串口协议   │",
      "└────────────┬──────────────┘",
      "             │ UART",
      "┌────────────▼──────────────┐",
      "│   ESP32 (下位机 / C++)    │",
      "└───────────────────────────┘",
    ].join("\n");
    assert.equal(isBoxDrawingArtBlock(cjkBoxDiagram, ""), true);
    assert.equal(isBoxDrawingArtBlock(cjkBoxDiagram, "text"), true);

    const asciiArt = [
      "+----------+      +----------+",
      "|  Client  | ---> |  Daemon  |",
      "+----------+      +----------+",
    ].join("\n");
    assert.equal(isBoxDrawingArtBlock(asciiArt, ""), true);
    assert.equal(isBoxDrawingArtBlock(asciiArt, "ascii"), true);
    assert.equal(isBoxDrawingArtBlock(asciiArt, "ts"), false);

    const normalTs = [
      "export function add(a: number, b: number): number {",
      "  const ok = a > 0 && b > 0;",
      "  return ok ? a + b : 0;",
      "}",
    ].join("\n");
    assert.equal(isBoxDrawingArtBlock(normalTs, "ts"), false);
    assert.equal(isBoxDrawingArtBlock(normalTs, ""), false);

    const normalPy = "def run(x):\n    return x + 1\n";
    assert.equal(isBoxDrawingArtBlock(normalPy, "python"), false);
  });

  it("preserves leading indentation while trimming single trailing newline and sanitizes SVG defensively", () => {
    assert.equal(normalizeBoxDrawingText("  ┌──┐\r\n  └──┘\r\n"), "  ┌──┐\n  └──┘");
    const dirtySvg = '<svg onload="alert(1)"><script>evil()</script><a href="javascript:alert(2)"><rect /></a></svg>';
    const clean = sanitizeSvgMarkupString(dirtySvg);
    assert.doesNotMatch(clean, /<script/i);
    assert.doesNotMatch(clean, /\bonload=/i);
    assert.doesNotMatch(clean, /javascript:/i);
    assert.match(clean, /<rect \/>/);
  });

  it("enforces Track M1 line caps, lazy dynamic mermaid import, zero dangerouslySetInnerHTML, zero bare hex, zero native select", () => {
    const caps: Array<[string, number]> = [
      ["lib/markdown-code-helpers.ts", 140],
      ["components/MermaidDiagramBlock.tsx", 260],
      ["components/MarkdownField.tsx", 440],
    ];
    const selectTagRe = new RegExp("<" + "select\\b", "i");
    for (const [rel, cap] of caps) {
      const content = readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
      const lines = content.split(/\r?\n/).length;
      assert.ok(lines <= cap, `${rel} is ${lines}L (cap ${cap}L)`);
      assert.doesNotMatch(content, /dangerouslySetInnerHTML/, `${rel} must not use dangerouslySetInnerHTML`);
      assert.doesNotMatch(content, selectTagRe, `${rel} must not contain native select tags`);
      assert.doesNotMatch(content, /\bas\s+any\b/, `${rel} must not use as any`);
    }

    const mermaidBlock = readFileSync(path.join(WORKBENCH_SRC_DIR, "components", "MermaidDiagramBlock.tsx"), "utf8");
    assert.doesNotMatch(mermaidBlock, /#[0-9a-fA-F]{3,8}(?![0-9a-fA-F])/, "MermaidDiagramBlock.tsx must have zero bare hex");
    assert.doesNotMatch(mermaidBlock, /^\s*import\s+.*from\s+["']mermaid["']/m, "mermaid must ONLY be dynamically imported");
    assert.match(mermaidBlock, /import\(["']mermaid["']\)/);

    const mdField = readFileSync(path.join(WORKBENCH_SRC_DIR, "components", "MarkdownField.tsx"), "utf8");
    assert.match(mdField, /lazy\(/);
    assert.match(mdField, /MermaidDiagramBlock/);
    assert.match(mdField, /md-boxart-block/);
  });
});
