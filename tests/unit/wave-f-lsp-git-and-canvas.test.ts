import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceLspManager } from "../../packages/node-agent/src/lsp-manager.ts";

test("Wave F1: WorkspaceLspManager provides TS document symbols, cross-file references, and atomic cross-file rename", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-wave-f1-lsp-"));
  const mgr = new WorkspaceLspManager(ws);
  try {
    writeFileSync(
      join(ws, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", strict: true }, include: ["*.ts"] }),
      "utf8",
    );
    writeFileSync(
      join(ws, "math.ts"),
      "export function calcTotal(a: number, b: number): number {\n  return a + b;\n}\nexport class Ledger {\n  sum(x: number) { return calcTotal(x, 1); }\n}\n",
      "utf8",
    );
    writeFileSync(
      join(ws, "app.ts"),
      "import { calcTotal } from './math';\nexport const result = calcTotal(2, 3);\n",
      "utf8",
    );

    const symbols = await mgr.getDocumentSymbols("math.ts");
    assert.ok(symbols.some((s) => s.name === "calcTotal" && s.line === 1));
    assert.ok(symbols.some((s) => s.name === "Ledger"));

    const refs = await mgr.getReferences("math.ts", 1, 17);
    assert.ok(refs.length >= 2, `Expected >= 2 references across math.ts & app.ts, got ${refs.length}`);
    assert.ok(refs.some((r) => r.path === "app.ts"));

    const renamed = await mgr.renameSymbol("math.ts", 1, 17, "computeSum", undefined, true);
    assert.ok(renamed.appliedFiles.includes("math.ts"));
    assert.ok(renamed.appliedFiles.includes("app.ts"));
    assert.match(readFileSync(join(ws, "math.ts"), "utf8"), /export function computeSum\(/);
    assert.match(readFileSync(join(ws, "app.ts"), "utf8"), /import \{ computeSum \} from '\.\/math'/);
    assert.match(readFileSync(join(ws, "app.ts"), "utf8"), /computeSum\(2, 3\)/);
  } finally {
    mgr.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Wave F1: WorkspaceLspManager extracts Markdown headings & JSON top-level keys as document symbols", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-wave-f1-md-"));
  const mgr = new WorkspaceLspManager(ws);
  try {
    writeFileSync(join(ws, "guide.md"), "# Architecture\n\n## Kernel\n\n### Bus\n", "utf8");
    writeFileSync(join(ws, "pkg.json"), '{\n  "name": "calcite",\n  "version": "1.0.4"\n}\n', "utf8");

    const mdSyms = await mgr.getDocumentSymbols("guide.md");
    assert.deepEqual(mdSyms.map((s) => s.name), ["Architecture", "Kernel", "Bus"]);

    const jsonSyms = await mgr.getDocumentSymbols("pkg.json");
    assert.deepEqual(jsonSyms.map((s) => s.name), ["name", "version"]);
  } finally {
    mgr.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("R1 Bug #3: renameSymbol(apply: true) honors dirty active content without disk corruption and clears stale TS overlays", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-r1-bug3-rename-"));
  const mgr = new WorkspaceLspManager(ws);
  try {
    mkdirSync(join(ws, "src"), { recursive: true });
    writeFileSync(
      join(ws, "src", "pricing.ts"),
      "export function calculateTierPrice(x: number): number {\n  return x * 2;\n}\n",
      "utf8",
    );
    writeFileSync(
      join(ws, "src", "cli.ts"),
      "import { calculateTierPrice } from './pricing.ts';\nexport const total = calculateTierPrice(5);\n",
      "utf8",
    );

    const dirtyPricing = [
      "// Unsaved header line 1",
      "// Unsaved header line 2",
      "export function calculateTierPrice(x: number): number {",
      "  return x * 2;",
      "}",
      "",
    ].join("\n");

    // Warm overlays/diagnostics for both files before rename
    const preDiagPricing = await mgr.getDiagnostics("src/pricing.ts", dirtyPricing);
    assert.equal(preDiagPricing.diagnostics.length, 0);
    const preDiagCli = await mgr.getDiagnostics("src/cli.ts");
    assert.equal(preDiagCli.diagnostics.length, 0);

    // Rename at shifted line 3, col 17 in dirtyPricing with apply: true
    const renamed = await mgr.renameSymbol("src/pricing.ts", 3, 17, "calcQuoteV2", dirtyPricing, true);
    assert.ok(renamed.appliedFiles.includes("src/pricing.ts"));
    assert.ok(renamed.appliedFiles.includes("src/cli.ts"));

    const diskPricing = readFileSync(join(ws, "src", "pricing.ts"), "utf8");
    const diskCli = readFileSync(join(ws, "src", "cli.ts"), "utf8");
    assert.equal(
      diskPricing,
      [
        "// Unsaved header line 1",
        "// Unsaved header line 2",
        "export function calcQuoteV2(x: number): number {",
        "  return x * 2;",
        "}",
        "",
      ].join("\n"),
    );
    assert.match(diskCli, /import \{ calcQuoteV2 \} from '\.\/pricing\.ts'/);
    assert.match(diskCli, /calcQuoteV2\(5\)/);

    // Immediate diagnostics must NOT report stale TS2305 on either file
    const postDiagCli = await mgr.getDiagnostics("src/cli.ts");
    assert.deepEqual(postDiagCli.diagnostics, [], `Expected 0 diagnostics for cli.ts, got ${JSON.stringify(postDiagCli.diagnostics)}`);
    const postDiagCliWithContent = await mgr.getDiagnostics("src/cli.ts", diskCli);
    assert.deepEqual(postDiagCliWithContent.diagnostics, []);
    const postDiagPricing = await mgr.getDiagnostics("src/pricing.ts");
    assert.deepEqual(postDiagPricing.diagnostics, []);
  } finally {
    mgr.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("R1 Bug #4: Markdown getCompletions suppresses prose punctuation like '.' and triggers only in anchor/link contexts", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-r1-bug4-md-"));
  const mgr = new WorkspaceLspManager(ws);
  try {
    mkdirSync(join(ws, "docs"), { recursive: true });
    const md = [
      "# Spec Heading",
      "## Pricing Tiers",
      "Ending a sentence.",
      "Plain prose word",
      "See [jump](#",
      "See [jump](#pri",
      "Ref #spec",
      "## ",
      "",
    ].join("\n");
    writeFileSync(join(ws, "docs", "spec.md"), md, "utf8");

    // After '.' in prose -> 0 heading completions
    assert.deepEqual(await mgr.getCompletions("docs/spec.md", 3, 19, md), []);
    // After normal prose word -> 0 heading completions
    assert.deepEqual(await mgr.getCompletions("docs/spec.md", 4, 17, md), []);
    // Typing heading hashes + space -> 0 heading completions
    assert.deepEqual(await mgr.getCompletions("docs/spec.md", 8, 4, md), []);

    // Inside [jump](# and [jump](#pri -> returns heading slugs
    const linkAnchorComps = await mgr.getCompletions("docs/spec.md", 5, 13, md);
    assert.ok(linkAnchorComps.some((c) => c.label === "#spec-heading"));
    assert.ok(linkAnchorComps.some((c) => c.label === "#pricing-tiers"));

    const partialLinkComps = await mgr.getCompletions("docs/spec.md", 6, 16, md);
    assert.ok(partialLinkComps.some((c) => c.label === "#pricing-tiers"));

    // After whitespace + #slug -> returns heading slugs
    const hashTokenComps = await mgr.getCompletions("docs/spec.md", 7, 10, md);
    assert.ok(hashTokenComps.some((c) => c.label === "#spec-heading"));
  } finally {
    mgr.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("R1 Bug #5: TsWorkspaceAnalyzer discovers unopened files without tsconfig and newly created files after init", async () => {
  // 1) No tsconfig.json: unopened sibling file discovered, node_modules skipped, late-created file discovered
  const wsNoCfg = mkdtempSync(join(tmpdir(), "calcite-r1-bug5-nocfg-"));
  const mgrNoCfg = new WorkspaceLspManager(wsNoCfg);
  try {
    mkdirSync(join(wsNoCfg, "src"), { recursive: true });
    mkdirSync(join(wsNoCfg, "node_modules", "ignored-pkg"), { recursive: true });
    writeFileSync(
      join(wsNoCfg, "src", "pricing.ts"),
      "export function calculateTierPrice(x: number): number {\n  return x * 3;\n}\n",
      "utf8",
    );
    writeFileSync(
      join(wsNoCfg, "src", "cli.ts"),
      "import { calculateTierPrice } from './pricing.ts';\nexport const out = calculateTierPrice(4);\n",
      "utf8",
    );
    writeFileSync(
      join(wsNoCfg, "node_modules", "ignored-pkg", "index.ts"),
      "import { calculateTierPrice } from '../../src/pricing.ts';\nexport const skip = calculateTierPrice(1);\n",
      "utf8",
    );

    const refs = await mgrNoCfg.getReferences("src/pricing.ts", 1, 17);
    assert.ok(refs.some((r) => r.path === "src/cli.ts"), `Expected unopened src/cli.ts in refs: ${JSON.stringify(refs)}`);
    assert.ok(!refs.some((r) => r.path.startsWith("node_modules/")), "Must skip node_modules during scan");

    // Create a new file AFTER analyzer init -> immediately discovered on getReferences
    writeFileSync(
      join(wsNoCfg, "src", "late.ts"),
      "import { calculateTierPrice } from './pricing.ts';\nexport const lateVal = calculateTierPrice(9);\n",
      "utf8",
    );
    const refsAfterCreate = await mgrNoCfg.getReferences("src/pricing.ts", 1, 17);
    assert.ok(refsAfterCreate.some((r) => r.path === "src/late.ts"), `Expected newly-created src/late.ts in refs: ${JSON.stringify(refsAfterCreate)}`);
  } finally {
    mgrNoCfg.dispose();
    rmSync(wsNoCfg, { recursive: true, force: true });
  }

  // 2) With tsconfig.json: newly created file AFTER analyzer init discovered immediately
  const wsWithCfg = mkdtempSync(join(tmpdir(), "calcite-r1-bug5-cfg-"));
  const mgrWithCfg = new WorkspaceLspManager(wsWithCfg);
  try {
    mkdirSync(join(wsWithCfg, "src"), { recursive: true });
    writeFileSync(
      join(wsWithCfg, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", strict: true }, include: ["src/**/*"] }),
      "utf8",
    );
    writeFileSync(join(wsWithCfg, "src", "a.ts"), "export function helperFn(): number { return 42; }\n", "utf8");

    // Initialize analyzer before src/b.ts exists
    const initDiag = await mgrWithCfg.getDiagnostics("src/a.ts");
    assert.equal(initDiag.diagnostics.length, 0);

    // Create src/b.ts after init and immediately query references
    writeFileSync(
      join(wsWithCfg, "src", "b.ts"),
      "import { helperFn } from './a.ts';\nexport const answer = helperFn();\n",
      "utf8",
    );
    const refs = await mgrWithCfg.getReferences("src/a.ts", 1, 17);
    assert.ok(refs.some((r) => r.path === "src/b.ts"), `Expected newly-created src/b.ts in refs: ${JSON.stringify(refs)}`);
  } finally {
    mgrWithCfg.dispose();
    rmSync(wsWithCfg, { recursive: true, force: true });
  }
});

test("Round 1 Verifier: TsWorkspaceAnalyzer skips oversized (>512KB) & *.min.js files during workspace scan", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-lsp-bigjs-"));
  const mgr = new WorkspaceLspManager(ws);
  try {
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ws, "big"), { recursive: true });
    writeFileSync(join(ws, "src", "app.ts"), "export const okVal: number = 1;\n", "utf8");
    // Oversized minified JS file (> 512 KB) that would stall ts.LanguageService if scanned
    writeFileSync(join(ws, "big", "minified-bundle.js"), `var x=${"1+".repeat(300_000)}0;\n`, "utf8");
    writeFileSync(join(ws, "big", "vendor.min.js"), "export const okVal = 2;\n", "utf8");

    const t0 = Date.now();
    const diag = await mgr.getDiagnostics("src/app.ts");
    const elapsedMs = Date.now() - t0;
    assert.equal(diag.provider, "typescript");
    assert.equal(diag.diagnostics.length, 0);
    assert.ok(elapsedMs < 5_000, `Expected fast diagnostics skipping oversized JS, took ${elapsedMs}ms`);
    const refs = await mgr.getReferences("src/app.ts", 1, 14);
    assert.equal(refs.some((r) => r.path.startsWith("big/")), false, `Oversized/minified JS must be skipped: ${JSON.stringify(refs)}`);
  } finally {
    mgr.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});
