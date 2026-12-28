/**
 * Unit tests for Sprint v0.7.0 Track E1A: Format-Specific Document Parsers & Hygiene Gates.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  detectBinaryMagic,
  detectStructuredFormat,
  detectStructuredProfile,
  extractMarkdownHeadings,
  formatHexDump,
  formatStructuredJson,
  inspectSvgMarkup,
  parseDelimitedTable,
  parseStructuredDocument,
  parseTomlLite,
  parseYamlLite,
  resolveRelativeWorkspacePath,
  serializeDelimitedTable,
  stripJsonCommentsAndTrailingCommas,
} from "../features/workbench-dock/document-format-parsers.ts";
import { WORKBENCH_SRC_DIR } from "./support/read-sources.ts";

describe("Track E1A: Markdown TOC & Relative Workspace Path Resolution", () => {
  it("extracts H1-H6 headings with line numbers & deduplicated slugs while skipping fenced code blocks", () => {
    const md = [
      "# Calcite Architecture",
      "Intro paragraph.",
      "```bash",
      "# not a heading inside code fence",
      "```",
      "## **Core** `Modules`",
      "~~~md",
      "## also ignored inside tilde fence",
      "~~~",
      "### Details",
      "### Details",
      "## 中文标题 [链接](https://example.com)",
    ].join("\n");

    const headings = extractMarkdownHeadings(md);
    assert.deepEqual(headings, [
      { level: 1, text: "Calcite Architecture", slug: "calcite-architecture", line: 1 },
      { level: 2, text: "Core Modules", slug: "core-modules", line: 6 },
      { level: 3, text: "Details", slug: "details", line: 10 },
      { level: 3, text: "Details", slug: "details-1", line: 11 },
      { level: 2, text: "中文标题 链接", slug: "中文标题-链接", line: 12 },
    ]);
  });

  it("resolves workspace-relative image paths safely and ignores external/escaping refs", () => {
    assert.equal(resolveRelativeWorkspacePath("docs/guide/intro.md", "../img/hero.png"), "docs/img/hero.png");
    assert.equal(resolveRelativeWorkspacePath("README.md", "./assets/logo.svg?v=1"), "assets/logo.svg");
    assert.equal(resolveRelativeWorkspacePath("README.md", "../outside.png"), null);
    assert.equal(resolveRelativeWorkspacePath("README.md", "https://example.com/a.png"), null);
    assert.equal(resolveRelativeWorkspacePath("README.md", "data:image/png;base64,AAA"), null);
  });
});

describe("Track E1A: Structured Data Parsers (JSON/JSONC/YAML/TOML) & Smart Profiles", () => {
  it("strips JSONC comments and trailing commas without corrupting strings", () => {
    const raw = `{
      // line comment
      "url": "https://example.com//keep/*ok*/",
      /* multi-line
         comment */
      "items": [1, 2,],
    }`;
    const cleaned = stripJsonCommentsAndTrailingCommas(raw);
    assert.deepEqual(JSON.parse(cleaned), {
      url: "https://example.com//keep/*ok*/",
      items: [1, 2],
    });
    assert.equal(detectStructuredFormat("tsconfig.base.json"), "jsonc");
    assert.equal(detectStructuredFormat("config/app.yaml"), "yaml");
    assert.equal(detectStructuredFormat("Cargo.toml"), "toml");
    assert.equal(detectStructuredFormat("package.json"), "json");

    const pretty = formatStructuredJson(raw, "pretty", true);
    assert.equal(pretty.ok, true);
    const mini = formatStructuredJson(raw, "minify", true);
    assert.equal(mini.ok, true);
    if (mini.ok) assert.equal(mini.text, '{"url":"https://example.com//keep/*ok*/","items":[1,2]}');
  });

  it("parses YAML nested maps, block lists, inline collections, comments, and multiline scalars", () => {
    const yaml = [
      "# Calcite config",
      "name: calcite-studio",
      "port: 19420",
      "enabled: true",
      "emptyVal: null",
      "tags: [ai, canvas, 3]",
      "nested:",
      "  host: 127.0.0.1 # inline comment",
      "  notes: |-",
      "    line one",
      "    line two",
      "steps:",
      "  - id: step1",
      "    retries: 2",
      "  - id: step2",
    ].join("\n");
    const parsed = parseYamlLite(yaml) as Record<string, unknown>;
    assert.equal(parsed.name, "calcite-studio");
    assert.equal(parsed.port, 19420);
    assert.equal(parsed.enabled, true);
    assert.equal(parsed.emptyVal, null);
    assert.deepEqual(parsed.tags, ["ai", "canvas", 3]);
    assert.deepEqual(parsed.nested, { host: "127.0.0.1", notes: "line one\nline two" });
    assert.deepEqual(parsed.steps, [{ id: "step1", retries: 2 }, { id: "step2" }]);
  });

  it("parses TOML sections, dotted keys, array tables, and multiline arrays", () => {
    const toml = [
      'title = "Calcite" # comment',
      "[package]",
      'name = "demo"',
      "edition = 2024",
      "features = [",
      '  "lsp",',
      '  "dockview"',
      "]",
      "[server.tls]",
      "enabled = false",
      "[[workers]]",
      'role = "planner"',
      "[[workers]]",
      'role = "verifier"',
    ].join("\n");
    const parsed = parseTomlLite(toml);
    assert.equal(parsed.title, "Calcite");
    assert.deepEqual(parsed.package, { name: "demo", edition: 2024, features: ["lsp", "dockview"] });
    assert.deepEqual(parsed.server, { tls: { enabled: false } });
    assert.deepEqual(parsed.workers, [{ role: "planner" }, { role: "verifier" }]);

    const okRes = parseStructuredDocument(toml, "toml");
    assert.equal(okRes.ok, true);
    if (okRes.ok) assert.ok(okRes.nodeCount > 5);

    const badRes = parseStructuredDocument("{ broken", "json");
    assert.equal(badRes.ok, false);
  });

  it("detects Calcite smart profiles for package.json, calcite-app.json, tsconfig.json, and graph JSON", () => {
    const pkg = detectStructuredProfile("package.json", { name: "@calcite/workbench", version: "0.7.0", scripts: { dev: "vite" }, dependencies: { react: "19" } });
    assert.equal(pkg?.kind, "package-json");

    const app = detectStructuredProfile("calcite-app.json", { id: "demo-notes", version: "1.0.0", contributes: { surfaces: [{}] }, requiresMcp: ["fs"] });
    assert.equal(app?.kind, "calcite-app");

    const ts = detectStructuredProfile("tsconfig.json", { compilerOptions: { target: "ES2022", strict: true } });
    assert.equal(ts?.kind, "tsconfig");

    const graph = detectStructuredProfile("main.graph.json", { id: "g1", version: 2, nodes: { a: {}, b: {} }, edges: [{}] });
    assert.equal(graph?.kind, "calcite-graph");
  });
});

describe("Track E1A: RFC-4180 CSV/TSV, SVG Inspector, Binary Magic & Hex Dump", () => {
  it("parses and round-trips RFC-4180 CSV and TSV with quotes, escaped quotes, commas, and multiline cells", () => {
    const csv = 'name,note,score\r\n"Alice, A.","He said ""hi""\nline2",95\r\nBob,plain,88\r\n';
    const parsed = parseDelimitedTable(csv, ",");
    assert.deepEqual(parsed.headers, ["name", "note", "score"]);
    assert.deepEqual(parsed.rows, [
      ["Alice, A.", 'He said "hi"\nline2', "95"],
      ["Bob", "plain", "88"],
    ]);
    const serialized = serializeDelimitedTable(parsed.headers, parsed.rows, ",");
    assert.deepEqual(parseDelimitedTable(serialized, ","), parsed);

    const tsv = "col1\tcol2\nv1\tv2\n";
    assert.deepEqual(parseDelimitedTable(tsv, "\t"), { headers: ["col1", "col2"], rows: [["v1", "v2"]], delimiter: "\t" });
  });

  it("inspects SVG markup and detects binary magic + formats 16-column hex dumps", () => {
    const svg = '<svg viewBox="0 0 120 80" width="120" height="80"><rect width="120" height="80"/><path d="M0 0"/></svg>';
    assert.deepEqual(inspectSvgMarkup(svg), { valid: true, width: "120", height: "80", viewBox: "0 0 120 80", elementCount: 2 });
    assert.equal(inspectSvgMarkup("<div>not svg</div>").valid, false);

    assert.equal(detectBinaryMagic(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), "demo.calcite-pkg").extension, "calcite-pkg");
    assert.equal(detectBinaryMagic(new Uint8Array([0x00, 0x61, 0x73, 0x6d]), "mod.wasm").mime, "application/wasm");
    assert.equal(detectBinaryMagic(new Uint8Array([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66]), "data.sqlite").mime, "application/vnd.sqlite3");

    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x41, 0x42, 0x00, 0x7f]);
    const dump = formatHexDump(bytes, 512);
    assert.match(dump, /^00000000\s+50 4b 03 04 41 42 00 7f/);
    assert.match(dump, /\|PK\.\.AB\.\.\s+\|$/);
  });
});

describe("Track E1A: Static Hygiene & Line-Cap Gates", () => {
  it("keeps all Track E1A files strictly within caps with zero bare hex, zero native select, and zero as any", () => {
    const caps: Array<[string, number]> = [
      ["features/workbench-dock/CodeDocumentSurface.tsx", 540],
      ["features/workbench-dock/document-format-parsers.ts", 380],
      ["features/workbench-dock/structured-yaml-toml.ts", 240],
      ["features/workbench-dock/MarkdownDocumentSurface.tsx", 340],
      ["features/workbench-dock/StructuredDataSurface.tsx", 390],
      ["features/workbench-dock/CsvTableDocumentSurface.tsx", 360],
      ["features/workbench-dock/VisualMarkupAndBinarySurfaces.tsx", 420],
      ["styles/05-features/document-surfaces.css", 420],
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
  });
});
