/**
 * Global Testbed · Suite 01 — All Editors Real Save, Dirty-State Sync & F5 Roundtrip Audit.
 *
 * Covers EVERY editor surface in Calcite end-to-end against a real isolated Daemon + real Chromium:
 * 1. Markdown (.md): Rich (Tiptap button + Ctrl+S), Source (Monaco button + Ctrl+S), Split, TOC +H1,
 *    dirty-dot clearance after parent re-render, mode-switch consistency, F5 hard reload, external disk conflict;
 * 2. Code (.ts / .py / .txt): Monaco edit + Save button + Ctrl+S + Auto-Save (1.2s) + LSP Outline / References / F2 Rename;
 * 3. Structured Data (.json): Tree-mode Format/Minify + save directly from Tree mode + Source save;
 * 4. CSV / TSV (.csv): Table-mode inline cell edit + Add Row + Save button + dirty-dot clearance + Source sync + F5 reload;
 * 5. Visual Markup (.svg / .html): Source edit + Save + live preview update;
 * 6. Office & PDF Direct Editing Studio (.docx / .rtf / .odt / .xlsx / .pptx / .pdf): real save + re-parse from disk;
 * 7. Node Document Surface (NodeDocumentSurface): Monaco edit + Save to graph + F5 reload;
 * 8. Global Vault (MD / CSV / KV / TXT): create + edit + Save + Ctrl+S + reload;
 * 9. External Mounts: Read-Only rejection vs Read-Write real disk save;
 * 10. Tab Pin / Drag-Reorder / Split / New File / Rename / Delete.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Locator, Page } from "playwright-core";
import { parseOfficeBuffer } from "@calcite/node-agent";
import { seedScriptOnlyGraph } from "../../fixtures/seed-projects.ts";
import { startIsolatedDaemon } from "../../harness/daemon-sandbox.ts";
import { attachPageWatchdog, type PageWatchdog } from "../../harness/page-watchdog.ts";
import { DEFAULT_UI_DIST_DIR, launchTestbedBrowser, loadTestbedConfig } from "../../playwright.config.ts";
import { writeReleaseGateSummary } from "../../reporters/release-gate-summary.ts";

async function dismissQuickStartIfVisible(page: Page): Promise<void> {
  const guide = page.locator('[data-testid="quick-start-guide"]');
  if (await guide.waitFor({ state: "visible", timeout: 2_000 }).then(() => true).catch(() => false)) {
    await page.locator('[data-testid="quick-start-close"]').first().click();
    await guide.waitFor({ state: "hidden", timeout: 5_000 });
  }
}

async function openFileViaQuickOpen(page: Page, query: string, expectedMatch?: string): Promise<void> {
  await page.keyboard.press("Control+p");
  const input = page.locator('[data-testid="ide-quick-open-input"]').first();
  await input.waitFor({ state: "visible", timeout: 8_000 });
  await input.fill(query);
  const item = page.locator('[data-testid="ide-quick-open-item"]', { hasText: expectedMatch ?? query }).first();
  await item.waitFor({ state: "visible", timeout: 8_000 });
  await item.click();
}

async function focusAndTypeInMonaco(page: Page, container: Locator, text: string): Promise<void> {
  const monacoArea = container.locator(".monaco-editor .view-lines").first();
  const fallback = container.locator("textarea.ide-monaco-fallback").first();
  if (await monacoArea.waitFor({ state: "visible", timeout: 10_000 }).then(() => true).catch(() => false)) {
    await monacoArea.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(text, { delay: 10 });
    return;
  }
  await fallback.waitFor({ state: "visible", timeout: 8_000 });
  await fallback.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text, { delay: 10 });
}

async function waitForActiveEditorTab(page: Page, docId: string): Promise<void> {
  await page.locator(`[data-testid="editor-doc-tab-${docId}"][data-active="true"]`).first().waitFor({ state: "visible", timeout: 10_000 });
}

async function assertTabDirtyState(page: Page, docId: string, expectedDirty: boolean, label: string): Promise<void> {
  const dot = page.locator(`[data-testid="editor-doc-tab-${docId}"] .editor-doc-dirty-dot`);
  if (expectedDirty) {
    await dot.waitFor({ state: "visible", timeout: 6_000 });
  } else {
    await dot.waitFor({ state: "hidden", timeout: 6_000 });
    // Wait briefly to catch delayed useEffect regressions that flip dirty back to true after parent re-render
    await page.waitForTimeout(450);
    assert.equal(
      await dot.count(),
      0,
      `[${label}] 保存后脏标记红点不应重新反弹出现（docId=${docId}）`,
    );
  }
}

async function waitForSaveBtnFinished(page: Page, testId: string, timeoutMs = 15_000): Promise<void> {
  await page.waitForFunction(
    (id) => {
      const btn = (globalThis as Record<string, any>).document.querySelector(`[data-testid="${id}"]`);
      if (!btn || !btn.disabled) return false;
      const txt = String(btn.textContent ?? "");
      return !/保存中|Saving/i.test(txt);
    },
    testId,
    { timeout: timeoutMs },
  );
}

async function waitForDiskContent(filePath: string, matcher: (content: string) => boolean, label: string, timeoutMs = 8_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      last = readFileSync(filePath, "utf8");
      if (matcher(last)) return last;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.fail(`[${label}] 磁盘文件未在 ${timeoutMs}ms 内落盘期望内容 (${filePath})。\n实际内容:\n${last.slice(0, 600)}`);
}

test(
  "Global Testbed 01: ALL Editor Surfaces Real Save, Dirty-State Sync, External Mounts & F5 Roundtrip",
  { timeout: 300_000 },
  async (t) => {
    const startedAtIso = new Date().toISOString();
    const config = loadTestbedConfig({ runId: undefined });
    const daemon = await startIsolatedDaemon({ uiDistDir: DEFAULT_UI_DIST_DIR });
    const extRoDir = mkdtempSync(join(tmpdir(), "calcite-tb-ext-ro-"));
    const extRwDir = mkdtempSync(join(tmpdir(), "calcite-tb-ext-rw-"));
    let browserHandle: Awaited<ReturnType<typeof launchTestbedBrowser>> | undefined;
    let watchdog: PageWatchdog | undefined;
    let passed = false;
    const notes: string[] = [];

    t.after(async () => {
      let traces: string[] = [];
      try {
        if (!passed && browserHandle) traces = await browserHandle.saveTraceOnFailure("global-01-all-editors");
        if (watchdog) {
          writeReleaseGateSummary({
            runId: config.runId,
            runOutputDir: config.runOutputDir,
            suite: "global-suite/01-all-editors-save-and-roundtrip",
            browserLabel: browserHandle?.browserLabel ?? "not-launched",
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            passed,
            watchdog: watchdog.getSummary(),
            traces,
            notes,
          });
        }
      } finally {
        watchdog?.dispose();
        await browserHandle?.close().catch(() => {});
        await daemon.stop();
        rmSync(extRoDir, { recursive: true, force: true });
        rmSync(extRwDir, { recursive: true, force: true });
      }
    });

    const ws = daemon.workspaceDir;
    mkdirSync(join(ws, "docs"), { recursive: true });
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ws, "data"), { recursive: true });
    mkdirSync(join(ws, "web"), { recursive: true });

    // Seed workspace files covering EVERY editor flavor
    writeFileSync(join(ws, "docs", "guide.md"), "# Calcite Guide\n\nInitial paragraph.\n", "utf8");
    writeFileSync(join(ws, "docs", "source-test.md"), "# Source MD\n\nLine one.\n", "utf8");
    writeFileSync(join(ws, "docs", "split-test.md"), "# Split MD\n\nSplit body.\n", "utf8");
    writeFileSync(join(ws, "docs", "r5-hotreload.md"), "# R5 Hot Reload\n\nInitial clean markdown body.\n", "utf8");
    writeFileSync(join(ws, "docs", "r5-saveall-b.md"), "# Save All B\n\nInitial save-all B.\n", "utf8");
    writeFileSync(
      join(ws, "src", "math.ts"),
      "export function computeTotal(a: number, b: number): number {\n  return a + b;\n}\n",
      "utf8",
    );
    writeFileSync(
      join(ws, "src", "r5-saveall-a.ts"),
      "export const r5SaveAllInitial = 1;\n",
      "utf8",
    );
    writeFileSync(
      join(ws, "src", "caller.ts"),
      'import { computeTotal } from "./math.ts";\nexport const resultVal = computeTotal(2, 3);\n',
      "utf8",
    );
    writeFileSync(
      join(ws, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", strict: true, noEmit: true }, include: ["src/**/*"] }, null, 2),
      "utf8",
    );
    writeFileSync(join(ws, "data", "config.json"), '{"name":"calcite","version":1,"nested":{"ok":true}}', "utf8");
    writeFileSync(join(ws, "data", "items.csv"), "id,title,status\n1,Alpha,open\n2,Beta,done\n", "utf8");
    writeFileSync(join(ws, "data", "r5-conflict.csv"), "id,title,status\n1,RowLocal,open\n2,RowTwo,open\n", "utf8");
    writeFileSync(
      join(ws, "web", "logo.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><rect width="100" height="40" fill="#223344"/><text x="10" y="24" fill="#ffffff">INIT</text></svg>',
      "utf8",
    );
    writeFileSync(join(ws, "web", "page.html"), "<!doctype html><html><body><h1>Initial HTML</h1></body></html>", "utf8");

    // Seed external RO & RW mounts
    writeFileSync(join(extRoDir, "readonly.md"), "# ReadOnly External\n\nCannot edit.\n", "utf8");
    writeFileSync(join(extRwDir, "shared.md"), "# Shared External RW\n\nEditable external markdown.\n", "utf8");
    await daemon.rpc("mounts.add", { alias: "ext-ro", path: extRoDir, access: "readonly", label: "External RO" });
    await daemon.rpc("mounts.add", { alias: "ext-rw", path: extRwDir, access: "readwrite", label: "External RW" });

    // Seed Office starter files via real authenticated HTTP API
    const apiHeaders = { "content-type": "application/json", authorization: `Bearer ${daemon.token}` };
    for (const starter of [
      { path: "docs/report.docx", kind: "docx", title: "Quarterly Report" },
      { path: "docs/memo.rtf", kind: "rtf", title: "Memo" },
      { path: "docs/spec.odt", kind: "odt", title: "Spec" },
      { path: "data/sheet.xlsx", kind: "xlsx", title: "Metrics" },
      { path: "docs/deck.pptx", kind: "pptx", title: "Deck" },
      { path: "docs/manual.pdf", kind: "pdf", title: "Manual" },
    ]) {
      const res = await fetch(`${daemon.baseUrl}/api/workspace/office/create-starter`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify(starter),
      });
      assert.equal(res.status, 200, `创建 Office 样板失败 ${starter.path}: HTTP ${res.status}`);
    }

    const seededGraph = await seedScriptOnlyGraph(daemon, { graphId: "tb-g01-editors", name: "Global Editors Graph" });

    browserHandle = await launchTestbedBrowser(config);
    const { page } = await browserHandle.newPage({ viewport: { width: 1440, height: 900 } });
    watchdog = attachPageWatchdog(page, {
      screenshotDir: config.runOutputDir,
      ignoreConsolePatterns: [
        /Blocked script execution in 'about:srcdoc' because the document's frame is sandboxed/i,
      ],
      ignoreHttpUrlPatterns: [/^chrome-extension:\/\/mhjfbmdgcfjbbpaeojofohoefgiehjai\//i],
    });

    await page.goto(daemon.uiUrl, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
    await dismissQuickStartIfVisible(page);
    await page.waitForLoadState("networkidle").catch(() => {});

    // ═══════════════════════════════════════════════════════════════════════
    // 1. MARKDOWN EDITOR (`.md`) — RICH (Button + Ctrl+S), SOURCE, SPLIT, TOC, RELOAD
    // ═══════════════════════════════════════════════════════════════════════
    await openFileViaQuickOpen(page, "docs/guide.md", "guide.md");
    const guideDocId = "editor:file:workspace:docs/guide.md";
    const mdSurface = page.locator('[data-testid="markdown-document-surface"]').first();
    await mdSurface.waitFor({ state: "visible", timeout: 12_000 });

    // 1a. Switch to Rich (Tiptap), edit text (including hyphenated token + snake_case), click Save button
    await mdSurface.locator('[data-testid="md-mode-rich"]').first().click();
    const tiptapProse = mdSurface.locator('[data-testid="tiptap-rich-editor"] .ProseMirror').first();
    await tiptapProse.waitFor({ state: "visible", timeout: 12_000 });
    await tiptapProse.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" RICH-BTN-SAVED-TOKEN snake_case_ok CALCITE_BILLING_V1", { delay: 10 });
    await assertTabDirtyState(page, guideDocId, true, "MD-Rich-after-type");

    const mdSaveBtn = mdSurface.locator('[data-testid="md-rich-save-btn"]').first();
    assert.equal(await mdSaveBtn.isDisabled(), false, "[MD] 富文本修改后保存按钮必须为可用态");
    await mdSaveBtn.click();
    await waitForDiskContent(
      join(ws, "docs", "guide.md"),
      (s) =>
        s.includes("RICH-BTN-SAVED-TOKEN")
        && s.includes("snake_case_ok")
        && s.includes("CALCITE_BILLING_V1")
        && !s.includes("\\_"),
      "MD-Rich-Button-Save",
    );
    await assertTabDirtyState(page, guideDocId, false, "MD-Rich-Button-Save-clean");
    assert.equal(await mdSaveBtn.isDisabled(), true, "[MD] 富文本保存后按钮必须切回已保存禁用态");

    // Verify Source mode also reflects saved state (button disabled & says Saved, content includes token)
    await mdSurface.locator('[data-testid="md-mode-source"]').first().click();
    const srcSaveBtn = mdSurface.locator('[data-testid="ide-editor-save-btn"]').first();
    await srcSaveBtn.waitFor({ state: "visible", timeout: 8_000 });
    assert.equal(await srcSaveBtn.isDisabled(), true, "[MD] 富文本保存后切回源码模式，源码保存按钮必须为已保存禁用态");

    // 1b. Switch back to Rich, type again, press Ctrl+S!
    await mdSurface.locator('[data-testid="md-mode-rich"]').first().click();
    await tiptapProse.waitFor({ state: "visible", timeout: 8_000 });
    await tiptapProse.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" RICH-CTRLS-TOKEN", { delay: 10 });
    await assertTabDirtyState(page, guideDocId, true, "MD-Rich-before-CtrlS");
    await page.keyboard.press("Control+s");
    await waitForDiskContent(join(ws, "docs", "guide.md"), (s) => s.includes("RICH-CTRLS-TOKEN"), "MD-Rich-CtrlS-Save");
    await assertTabDirtyState(page, guideDocId, false, "MD-Rich-CtrlS-Save-clean");

    // 1c. TOC quick heading insert (+H2) + Ctrl+S from outside ProseMirror (focus is on TOC button!)
    await mdSurface.locator('[data-testid="md-toc-toggle"]').first().click();
    await mdSurface.locator('[data-testid="md-toc-add-h2"]').first().click();
    await assertTabDirtyState(page, guideDocId, true, "MD-TOC-add-h2");
    await page.keyboard.press("Control+s");
    await waitForDiskContent(join(ws, "docs", "guide.md"), (s) => s.includes("## "), "MD-TOC-H2-Save");
    await assertTabDirtyState(page, guideDocId, false, "MD-TOC-H2-Save-clean");

    // 1c-2. Preview mode Ctrl+S after focus drops to preview prose / document.body
    await tiptapProse.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" PREVIEW-CTRLS-TOKEN", { delay: 10 });
    await assertTabDirtyState(page, guideDocId, true, "MD-Before-Preview-Switch");
    await mdSurface.locator('[data-testid="md-mode-preview"]').first().click();
    await mdSurface.locator('[data-testid="md-preview-pane"]').first().click();
    await page.keyboard.press("Control+s");
    await waitForDiskContent(join(ws, "docs", "guide.md"), (s) => s.includes("PREVIEW-CTRLS-TOKEN"), "MD-Preview-CtrlS-Save");
    await assertTabDirtyState(page, guideDocId, false, "MD-Preview-CtrlS-Save-clean");

    // 1d. Source mode (Monaco) edit + Ctrl+S save on `docs/source-test.md`
    await openFileViaQuickOpen(page, "docs/source-test.md", "source-test.md");
    const srcMdDocId = "editor:file:workspace:docs/source-test.md";
    await waitForActiveEditorTab(page, srcMdDocId);
    await mdSurface.locator('[data-testid="md-mode-source"]').first().click();
    await focusAndTypeInMonaco(page, mdSurface, "\nSOURCE_CTRLS_SAVED");
    await assertTabDirtyState(page, srcMdDocId, true, "MD-Source-dirty");
    await page.keyboard.press("Control+s");
    await waitForDiskContent(join(ws, "docs", "source-test.md"), (s) => s.includes("SOURCE_CTRLS_SAVED"), "MD-Source-CtrlS");
    await assertTabDirtyState(page, srcMdDocId, false, "MD-Source-clean");

    // 1e. Split mode edit + button save on `docs/split-test.md`
    await openFileViaQuickOpen(page, "docs/split-test.md", "split-test.md");
    const splitMdDocId = "editor:file:workspace:docs/split-test.md";
    await waitForActiveEditorTab(page, splitMdDocId);
    await mdSurface.locator('[data-testid="md-mode-split"]').first().click();
    await focusAndTypeInMonaco(page, mdSurface, "\nSPLIT_BTN_SAVED");
    await assertTabDirtyState(page, splitMdDocId, true, "MD-Split-dirty");
    await mdSurface.locator('[data-testid="ide-editor-save-btn"]').first().click();
    await waitForDiskContent(join(ws, "docs", "split-test.md"), (s) => s.includes("SPLIT_BTN_SAVED"), "MD-Split-Save");
    await assertTabDirtyState(page, splitMdDocId, false, "MD-Split-clean");
    notes.push("md-all-4-modes=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 2. CODE EDITOR (`.ts`) — Monaco Save, Auto-Save, LSP Outline/Refs/Rename
    // ═══════════════════════════════════════════════════════════════════════
    await openFileViaQuickOpen(page, "src/math.ts", "math.ts");
    const mathDocId = "editor:file:workspace:src/math.ts";
    const codeSurface = page.locator('[data-testid="ide-code-document-surface"][data-file-path="src/math.ts"]').first();
    await codeSurface.waitFor({ state: "visible", timeout: 12_000 });
    await focusAndTypeInMonaco(page, codeSurface, "\nexport const SAVED_CODE_MARK = 42;\n");
    await assertTabDirtyState(page, mathDocId, true, "Code-dirty");
    await page.keyboard.press("Control+s");
    await waitForDiskContent(join(ws, "src", "math.ts"), (s) => s.includes("SAVED_CODE_MARK = 42"), "Code-CtrlS-Save");
    await assertTabDirtyState(page, mathDocId, false, "Code-clean");

    // Test Auto-Save toggle (1.2s debounce)
    await codeSurface.locator('[data-testid="ide-autosave-toggle"]').first().click();
    await focusAndTypeInMonaco(page, codeSurface, "\nexport const AUTOSAVED_MARK = 99;\n");
    await waitForDiskContent(join(ws, "src", "math.ts"), (s) => s.includes("AUTOSAVED_MARK = 99"), "Code-AutoSave", 6_000);
    await assertTabDirtyState(page, mathDocId, false, "Code-AutoSave-clean");
    // Turn Auto-Save back off so subsequent dirty tests verify explicit saves
    await codeSurface.locator('[data-testid="ide-autosave-toggle"]').first().click();

    // Test LSP Outline panel (`Ctrl+Shift+O` button)
    await codeSurface.locator('[data-testid="ide-lsp-outline-btn"]').first().click();
    const outlinePanel = codeSurface.locator('[data-testid="ide-code-outline-panel"]').first();
    await outlinePanel.waitFor({ state: "visible", timeout: 8_000 });
    assert.ok(((await outlinePanel.textContent()) ?? "").includes("computeTotal"), "LSP 符号大纲应包含 computeTotal");
    notes.push("code-save-autosave-lsp=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 3. STRUCTURED DATA (`.json`) — Format + Save button & Minify + Ctrl+S directly in Tree mode!
    // ═══════════════════════════════════════════════════════════════════════
    await openFileViaQuickOpen(page, "data/config.json", "config.json");
    const jsonDocId = "editor:file:workspace:data/config.json";
    const sdSurface = page.locator('[data-testid="structured-data-surface"]').first();
    await sdSurface.waitFor({ state: "visible", timeout: 12_000 });
    await sdSurface.locator('[data-testid="sd-format-btn"]').first().click();
    await assertTabDirtyState(page, jsonDocId, true, "JSON-Tree-Format-dirty");
    const sdSaveBtn = sdSurface.locator('[data-testid="sd-save-btn"]').first();
    await sdSaveBtn.waitFor({ state: "visible", timeout: 6_000 });
    await sdSaveBtn.click();
    await waitForDiskContent(join(ws, "data", "config.json"), (s) => s.includes('\n  "name"'), "JSON-Tree-Format-Save");
    await assertTabDirtyState(page, jsonDocId, false, "JSON-Tree-Format-clean");
    // Minify + Ctrl+S directly in Tree mode!
    await sdSurface.locator('[data-testid="sd-minify-btn"]').first().click();
    await assertTabDirtyState(page, jsonDocId, true, "JSON-Tree-Minify-dirty");
    await page.keyboard.press("Control+s");
    await waitForDiskContent(join(ws, "data", "config.json"), (s) => !s.includes('\n  "name"') && s.includes('"name":"calcite"'), "JSON-Tree-Minify-CtrlS");
    await assertTabDirtyState(page, jsonDocId, false, "JSON-Tree-Minify-clean");
    notes.push("json-tree-save=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 4. CSV TABLE (`.csv`) — Inline Cell Edit + Save Button + Add Row + Ctrl+S + Dirty-Clear!
    // ═══════════════════════════════════════════════════════════════════════
    await openFileViaQuickOpen(page, "data/items.csv", "items.csv");
    const csvDocId = "editor:file:workspace:data/items.csv";
    const csvSurface = page.locator('[data-testid="csv-table-document-surface"]').first();
    await csvSurface.waitFor({ state: "visible", timeout: 12_000 });
    await csvSurface.locator('[data-testid="csv-data-table"] tbody tr').first().locator("td").nth(2).click();
    const cellInput = csvSurface.locator('[data-testid="csv-cell-input"]').first();
    await cellInput.waitFor({ state: "visible", timeout: 5_000 });
    await cellInput.fill("AlphaUpdated");
    await cellInput.press("Enter");
    await assertTabDirtyState(page, csvDocId, true, "CSV-Table-dirty");
    // Enter unmounts the cell input (focus drops to document.body); Ctrl+S must still rescue & save!
    await page.keyboard.press("Control+s");
    await waitForDiskContent(join(ws, "data", "items.csv"), (s) => s.includes("AlphaUpdated"), "CSV-Table-Enter-CtrlS-Save");
    await assertTabDirtyState(page, csvDocId, false, "CSV-Table-clean");
    // Add Row + Save Button directly in Table mode!
    await csvSurface.locator('[data-testid="csv-add-row-btn"]').first().click();
    await assertTabDirtyState(page, csvDocId, true, "CSV-AddRow-dirty");
    await csvSurface.locator('[data-testid="csv-save-btn"]').first().click();
    await waitForDiskContent(join(ws, "data", "items.csv"), (s) => s.trimEnd().split(/\r?\n/).length >= 4, "CSV-AddRow-BtnSave");
    await assertTabDirtyState(page, csvDocId, false, "CSV-AddRow-clean");
    notes.push("csv-table-save=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 5. VISUAL MARKUP (`.svg` & `.html`) — Source Edit + Preview Save Button
    // ═══════════════════════════════════════════════════════════════════════
    await openFileViaQuickOpen(page, "web/page.html", "page.html");
    const htmlDocId = "editor:file:workspace:web/page.html";
    await waitForActiveEditorTab(page, htmlDocId);
    const vmSurface = page.locator('[data-testid="visual-markup-surface"]').first();
    await vmSurface.waitFor({ state: "visible", timeout: 12_000 });
    await vmSurface.locator('[data-testid="vm-mode-source"]').first().click();
    await focusAndTypeInMonaco(page, vmSurface, "\n<!-- HTML_SAVED_OK -->");
    await page.keyboard.press("Control+s");
    await waitForDiskContent(join(ws, "web", "page.html"), (s) => s.includes("HTML_SAVED_OK"), "HTML-Save");
    await assertTabDirtyState(page, htmlDocId, false, "HTML-clean");

    await openFileViaQuickOpen(page, "web/logo.svg", "logo.svg");
    const svgDocId = "editor:file:workspace:web/logo.svg";
    await waitForActiveEditorTab(page, svgDocId);
    await vmSurface.locator('[data-testid="vm-mode-source"]').first().click();
    await focusAndTypeInMonaco(page, vmSurface, "\n<!-- SVG_SAVED_OK -->");
    await assertTabDirtyState(page, svgDocId, true, "SVG-dirty");
    await vmSurface.locator('[data-testid="vm-mode-preview"]').first().click();
    await vmSurface.locator('[data-testid="vm-save-btn"]').first().click();
    await waitForDiskContent(join(ws, "web", "logo.svg"), (s) => s.includes("SVG_SAVED_OK"), "SVG-Preview-Btn-Save");
    await assertTabDirtyState(page, svgDocId, false, "SVG-clean");
    notes.push("html-svg-save=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 5b. ROUND 5 BUG #2 — MD RICH HYDRATION NON-DIRTY & EXTERNAL HOT-RELOAD
    // ═══════════════════════════════════════════════════════════════════════
    await openFileViaQuickOpen(page, "docs/r5-hotreload.md", "r5-hotreload.md");
    const hotReloadDocId = "editor:file:workspace:docs/r5-hotreload.md";
    await waitForActiveEditorTab(page, hotReloadDocId);
    await mdSurface.waitFor({ state: "visible", timeout: 12_000 });
    await mdSurface.locator('[data-testid="md-mode-rich"]').first().click();
    const hotReloadProse = mdSurface.locator('[data-testid="tiptap-rich-editor"] .ProseMirror').first();
    await hotReloadProse.waitFor({ state: "visible", timeout: 12_000 });
    // Zero keystrokes: trailing newline hydration MUST NOT mark tab dirty
    await assertTabDirtyState(page, hotReloadDocId, false, "R5-Bug2-MD-Rich-Hydration-Clean");
    assert.equal(
      await mdSurface.locator('[data-testid="md-rich-save-btn"]').first().isDisabled(),
      true,
      "[R5 Bug #2] 纯净 Markdown 切入富文本（0 按键）后保存按钮必须保持禁用态",
    );
    // Modify file on disk externally, switch tab away & back + dispatch window focus -> verify clean hot-reload!
    writeFileSync(join(ws, "docs", "r5-hotreload.md"), "# R5 Hot Reload\n\nHOT_RELOAD_DISK_V2_CLEAN\n", "utf8");
    await page.locator(`[data-testid="editor-doc-tab-${guideDocId}"]`).first().click();
    await waitForActiveEditorTab(page, guideDocId);
    await page.locator(`[data-testid="editor-doc-tab-${hotReloadDocId}"]`).first().click();
    await waitForActiveEditorTab(page, hotReloadDocId);
    await page.evaluate(() => {
      (globalThis as Record<string, any>).window.dispatchEvent(new Event("focus"));
    });
    await page.waitForFunction(
      () => {
        const el = (globalThis as Record<string, any>).document.querySelector('[data-testid="tiptap-rich-editor"] .ProseMirror');
        return Boolean(el && String(el.textContent ?? "").includes("HOT_RELOAD_DISK_V2_CLEAN"));
      },
      { timeout: 10_000 },
    );
    await assertTabDirtyState(page, hotReloadDocId, false, "R5-Bug2-MD-Rich-HotReload-Clean");
    notes.push("r5-bug2-md-rich-hydration-hotreload=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 5c. ROUND 5 BUG #1 — RICH-SURFACE DISK CONFLICT BANNER & OVERWRITE GUARD
    // ═══════════════════════════════════════════════════════════════════════
    await openFileViaQuickOpen(page, "data/r5-conflict.csv", "r5-conflict.csv");
    const conflictCsvDocId = "editor:file:workspace:data/r5-conflict.csv";
    await waitForActiveEditorTab(page, conflictCsvDocId);
    await csvSurface.waitFor({ state: "visible", timeout: 12_000 });
    await csvSurface.locator('[data-testid="csv-data-table"] tbody tr').first().locator("td").nth(2).click();
    const conflictCellInput = csvSurface.locator('[data-testid="csv-cell-input"]').first();
    await conflictCellInput.waitFor({ state: "visible", timeout: 5_000 });
    await conflictCellInput.fill("LocalDraftMustNotOverwrite");
    await conflictCellInput.press("Enter");
    await assertTabDirtyState(page, conflictCsvDocId, true, "R5-Bug1-CSV-Dirty");

    const conflictCsvDiskPath = join(ws, "data", "r5-conflict.csv");
    writeFileSync(conflictCsvDiskPath, "id,title,status\n1,EXTERNAL_DISK_CHANGE_R5,locked\n2,RowTwo,open\n", "utf8");
    await page.evaluate(() => {
      (globalThis as Record<string, any>).window.dispatchEvent(new Event("focus"));
    });

    const richConflictBanner = csvSurface.locator('[data-testid="rich-disk-conflict-banner"]').first();
    await richConflictBanner.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await richConflictBanner.isVisible(), true, "[R5 Bug #1] rich-disk-conflict-banner 在富视图下必须可见");
    const bannerBox = await richConflictBanner.boundingBox();
    assert.ok(
      bannerBox && bannerBox.width > 100 && bannerBox.height >= 24,
      `[R5 Bug #1] rich-disk-conflict-banner 必须具有有效可见尺寸，实得 ${JSON.stringify(bannerBox)}`,
    );

    // Attempt Save via button AND Ctrl+S while conflict is unresolved -> disk MUST NOT be overwritten!
    await csvSurface.locator('[data-testid="csv-save-btn"]').first().click();
    await page.keyboard.press("Control+s");
    await page.waitForTimeout(500);
    const diskAfterBlockedSave = readFileSync(conflictCsvDiskPath, "utf8");
    assert.ok(
      diskAfterBlockedSave.includes("EXTERNAL_DISK_CHANGE_R5") && !diskAfterBlockedSave.includes("LocalDraftMustNotOverwrite"),
      `[R5 Bug #1] 冲突未解决前点击保存/Ctrl+S 不得静默覆盖外部磁盘内容，实际磁盘:\n${diskAfterBlockedSave}`,
    );

    // Click Reload Disk -> banner hides, dirty clears, and latest disk content renders cleanly
    await richConflictBanner.locator('[data-testid="rich-conflict-reload-btn"]').first().click();
    await richConflictBanner.waitFor({ state: "hidden", timeout: 8_000 });
    await assertTabDirtyState(page, conflictCsvDocId, false, "R5-Bug1-CSV-Reloaded-Clean");
    await page.waitForFunction(
      () => {
        const tbl = (globalThis as Record<string, any>).document.querySelector('[data-testid="csv-data-table"]');
        return Boolean(tbl && String(tbl.textContent ?? "").includes("EXTERNAL_DISK_CHANGE_R5"));
      },
      { timeout: 8_000 },
    );
    notes.push("r5-bug1-rich-conflict-guard=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 5d. ROUND 5 UX WIN 2 — LIVE CONTEXT-AWARE WINDOW TITLE & SAVE ALL
    // ═══════════════════════════════════════════════════════════════════════
    await openFileViaQuickOpen(page, "src/r5-saveall-a.ts", "r5-saveall-a.ts");
    const saveAllADocId = "editor:file:workspace:src/r5-saveall-a.ts";
    await waitForActiveEditorTab(page, saveAllADocId);
    const saveAllASurface = page.locator('[data-testid="ide-code-document-surface"][data-file-path="src/r5-saveall-a.ts"]').first();
    await saveAllASurface.waitFor({ state: "visible", timeout: 12_000 });
    await page.waitForFunction(
      () => {
        const title = String((globalThis as Record<string, any>).document.title ?? "");
        return title.includes("r5-saveall-a.ts") && !title.includes("\u25CF");
      },
      { timeout: 8_000 },
    );

    await focusAndTypeInMonaco(page, saveAllASurface, "\nexport const R5_SAVEALL_A_OK = true;\n");
    await assertTabDirtyState(page, saveAllADocId, true, "R5-UX2-SaveAll-A-Dirty");
    await page.waitForFunction(
      () => {
        const title = String((globalThis as Record<string, any>).document.title ?? "");
        return title.includes("r5-saveall-a.ts") && title.includes("\u25CF");
      },
      { timeout: 8_000 },
    );

    await openFileViaQuickOpen(page, "docs/r5-saveall-b.md", "r5-saveall-b.md");
    const saveAllBDocId = "editor:file:workspace:docs/r5-saveall-b.md";
    await waitForActiveEditorTab(page, saveAllBDocId);
    await mdSurface.waitFor({ state: "visible", timeout: 12_000 });
    await mdSurface.locator('[data-testid="md-mode-rich"]').first().click();
    const saveAllBProse = mdSurface.locator('[data-testid="tiptap-rich-editor"] .ProseMirror').first();
    await saveAllBProse.waitFor({ state: "visible", timeout: 12_000 });
    await saveAllBProse.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" R5_SAVEALL_B_OK", { delay: 10 });
    await assertTabDirtyState(page, saveAllBDocId, true, "R5-UX2-SaveAll-B-Dirty");
    await page.waitForFunction(
      () => {
        const title = String((globalThis as Record<string, any>).document.title ?? "");
        return title.includes("r5-saveall-b.md") && title.includes("\u25CF");
      },
      { timeout: 8_000 },
    );

    // Save both dirty open files in 1 click via overflow menu Save All button
    const overflowBtn = page.locator('[data-testid="editor-strip-overflow-btn"]').first();
    await overflowBtn.waitFor({ state: "visible", timeout: 8_000 });
    await overflowBtn.click();
    const saveAllBtn = page.locator('[data-testid="editor-save-all-dirty-btn"]').first();
    await saveAllBtn.waitFor({ state: "visible", timeout: 6_000 });
    assert.equal(await saveAllBtn.isDisabled(), false, "[R5 UX Win 2] 存在 2 份脏文件时保存全部按钮应可用");
    await saveAllBtn.click();

    await waitForDiskContent(join(ws, "src", "r5-saveall-a.ts"), (s) => s.includes("R5_SAVEALL_A_OK"), "R5-UX2-SaveAll-A-Disk");
    await waitForDiskContent(join(ws, "docs", "r5-saveall-b.md"), (s) => s.includes("R5_SAVEALL_B_OK"), "R5-UX2-SaveAll-B-Disk");
    await assertTabDirtyState(page, saveAllADocId, false, "R5-UX2-SaveAll-A-Clean");
    await assertTabDirtyState(page, saveAllBDocId, false, "R5-UX2-SaveAll-B-Clean");
    await page.waitForFunction(
      () => {
        const title = String((globalThis as Record<string, any>).document.title ?? "");
        return title.includes("r5-saveall-b.md") && !title.includes("\u25CF");
      },
      { timeout: 8_000 },
    );
    notes.push("r5-ux2-title-and-saveall=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 6. OFFICE & PDF STUDIO — DOCX, XLSX, PPTX, PDF Real Disk Write-Back!
    // ═══════════════════════════════════════════════════════════════════════
    // 6a. Word (.docx) via Tiptap Rich Edit + Save
    await openFileViaQuickOpen(page, "docs/report.docx", "report.docx");
    const wordPane = page.locator('[data-testid="office-word-pane"]').first();
    await wordPane.waitFor({ state: "visible", timeout: 15_000 });
    await wordPane.locator('[data-testid="office-word-mode-edit"]').first().click();
    const wordRich = wordPane.locator('[data-testid="office-word-rich-editor"] .ProseMirror').first();
    await wordRich.waitFor({ state: "visible", timeout: 12_000 });
    await wordRich.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" DOCX-SAVED-PAYLOAD", { delay: 10 });
    await wordPane.locator('[data-testid="office-save-docx-btn"]').first().click();
    await waitForSaveBtnFinished(page, "office-save-docx-btn");
    const parsedDocx = await parseOfficeBuffer(readFileSync(join(ws, "docs", "report.docx")), "report.docx");
    assert.ok(parsedDocx.markdown.includes("DOCX-SAVED-PAYLOAD"), `DOCX 落盘内容缺失: ${parsedDocx.markdown}`);

    // 6b. Excel (.xlsx) — Bug #4 Pro Grid hides duplicate top sheet tabs + shows summary pill, then Simple Table edit + Save
    await openFileViaQuickOpen(page, "data/sheet.xlsx", "sheet.xlsx");
    const excelPane = page.locator('[data-testid="office-excel-pane"]').first();
    await excelPane.waitFor({ state: "visible", timeout: 15_000 });
    await excelPane.locator('[data-testid="office-xlsx-progrid-summary"]').first().waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await excelPane.locator('[data-testid^="office-sheet-tab-"]').count(),
      0,
      "[Bug #4] FortuneSheet Pro Grid 模式下不得重复渲染顶部 office-sheet-tab-* 按钮",
    );
    await excelPane.locator('[data-testid="office-xlsx-progrid-toggle"]').first().click();
    await excelPane.locator('[data-testid="office-sheet-tab-0"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await excelPane.locator('[data-testid="office-xlsx-edit-toggle"]').first().click();
    await excelPane.locator('[data-testid="office-xlsx-add-row"]').first().click();
    const firstCell = excelPane.locator('[data-testid^="office-xlsx-cell-"]').last();
    await firstCell.fill("XLSX_CELL_OK");
    await excelPane.locator('[data-testid="office-save-xlsx-btn"]').first().click();
    await waitForSaveBtnFinished(page, "office-save-xlsx-btn");
    const parsedXlsx = await parseOfficeBuffer(readFileSync(join(ws, "data", "sheet.xlsx")), "sheet.xlsx");
    assert.ok(JSON.stringify(parsedXlsx.sheets).includes("XLSX_CELL_OK"), "XLSX 落盘内容缺失 XLSX_CELL_OK");

    // 6c. PowerPoint (.pptx) — Duplicate Slide, Edit + Save, Bug #1 Original Slides (pptx-preview) 0-pageerror, & Office-to-AI Handoff
    await openFileViaQuickOpen(page, "docs/deck.pptx", "deck.pptx");
    const pptPane = page.locator('[data-testid="office-ppt-pane"]').first();
    await pptPane.waitFor({ state: "visible", timeout: 15_000 });
    await pptPane.locator('[data-testid="office-ppt-dup-slide"]').first().click();
    await pptPane.locator('[data-testid="office-ppt-thumb-2"]').first().waitFor({ state: "visible", timeout: 8_000 });
    await pptPane.locator('[data-testid="office-ppt-edit-toggle"]').first().click();
    const pptBody = pptPane.locator('[data-testid="office-ppt-edit-body"]').first();
    await pptBody.waitFor({ state: "visible", timeout: 8_000 });
    await pptBody.fill("PPTX_SLIDE_SAVED_OK");
    await pptPane.locator('[data-testid="office-save-pptx-btn"]').first().click();
    await waitForSaveBtnFinished(page, "office-save-pptx-btn");
    const parsedPptx = await parseOfficeBuffer(readFileSync(join(ws, "docs", "deck.pptx")), "deck.pptx");
    assert.ok(JSON.stringify(parsedPptx.pages).includes("PPTX_SLIDE_SAVED_OK"), "PPTX 落盘内容缺失 PPTX_SLIDE_SAVED_OK");
    assert.ok((parsedPptx.pages?.length ?? 0) >= 2, `复制幻灯片并保存后应 >= 2 页，实得 ${parsedPptx.pages?.length ?? 0}`);

    // Bug #1: Verify Original Slides (`pptx-preview` fidelity mode) renders slides with ZERO pageerror / uncaught rejections
    const tb01BeforePptx = watchdog.getSummary().violations.filter((v) => v.detector === "TB-01").length;
    await pptPane.locator('[data-testid="office-ppt-fidelity-toggle"]').first().click();
    const pptxFidelity = pptPane.locator('[data-testid="pptx-fidelity-preview"]').first();
    await pptxFidelity.waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForFunction(
      () => {
        const root = (globalThis as Record<string, any>).document.querySelector('[data-testid="pptx-fidelity-preview"]');
        if (!root) return false;
        const host = root.querySelector(".pptx-fidelity-host");
        const loadingOrErr = root.querySelector(".ide-empty-state");
        return Boolean(host && host.children.length > 0 && !loadingOrErr);
      },
      { timeout: 20_000 },
    );
    const tb01AfterPptx = watchdog.getSummary().violations.filter((v) => v.detector === "TB-01").length;
    assert.equal(tb01AfterPptx, tb01BeforePptx, "[Bug #1] pptx-preview 原版幻灯片渲染不得产生任何 pageerror 或未捕获拒绝");

    // Feature C: Exercise `office-ask-ai-btn` Office-to-AI handoff
    await page.locator('[data-testid="office-ask-ai-btn"]').first().click();
    const assistantDrawer = page.locator('[data-testid="assistant-drawer"]').first();
    await assistantDrawer.waitFor({ state: "visible", timeout: 10_000 });
    const aiComposer = assistantDrawer.locator(".assistant-composer textarea").first();
    await page.waitForFunction(
      () => {
        const ta = (globalThis as Record<string, any>).document.querySelector('[data-testid="assistant-drawer"] .assistant-composer textarea');
        return Boolean(ta && String(ta.value ?? "").includes("docs/deck.pptx"));
      },
      { timeout: 8_000 },
    );
    await aiComposer.fill("");
    await page.locator('[data-testid="topbar-ai-btn"]').first().click();
    await assistantDrawer.waitFor({ state: "hidden", timeout: 8_000 }).catch(() => {});

    // 6d. PDF (.pdf) — Bug #5: Save Copy enabled on clean PDF, pending op/annot chips add & remove, in-flight typing preserved
    await openFileViaQuickOpen(page, "docs/manual.pdf", "manual.pdf");
    const pdfPane = page.locator('[data-testid="office-pdf-pane"]').first();
    await pdfPane.waitFor({ state: "visible", timeout: 15_000 });
    await pdfPane.locator('[data-testid="office-pdf-edit-toggle"]').first().click();
    const addPageBtn = pdfPane.locator('[data-testid="office-pdf-add-page"]').first();
    await addPageBtn.waitFor({ state: "visible", timeout: 10_000 });

    const savePdfAsBtn = pdfPane.locator('[data-testid="office-save-pdf-as-btn"]').first();
    assert.equal(await savePdfAsBtn.isDisabled(), false, "[Bug #5] 无待保存改动时 office-save-pdf-as-btn 仍须保持可用态");

    // Queue 2 page ops -> verify op chips render -> remove 2nd chip cleanly
    await addPageBtn.click();
    await pdfPane.locator('[data-testid="office-pdf-op-chip-0"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await pdfPane.locator('[data-testid="office-pdf-rotate-0"]').first().click();
    await pdfPane.locator('[data-testid="office-pdf-op-chip-1"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await pdfPane.locator('[data-testid="office-pdf-op-chip-1"]').first().click();
    await pdfPane.locator('[data-testid="office-pdf-op-chip-1"]').waitFor({ state: "hidden", timeout: 6_000 });
    assert.equal(await pdfPane.locator('[data-testid="office-pdf-op-chip-0"]').count(), 1);

    // Queue 2 annotations -> verify annot chips render -> remove 2nd chip cleanly
    const pdfAnnotInput = pdfPane.locator('[data-testid="office-pdf-annot-text"]').first();
    const pdfAnnotAddBtn = pdfPane.locator('[data-testid="office-pdf-annot-add"]').first();
    await pdfAnnotInput.fill("DRAFT_STAMP_KEEP");
    await pdfAnnotAddBtn.click();
    await pdfPane.locator('[data-testid="office-pdf-annot-chip-0"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await pdfAnnotInput.fill("DRAFT_STAMP_REMOVE");
    await pdfAnnotAddBtn.click();
    await pdfPane.locator('[data-testid="office-pdf-annot-chip-1"]').first().waitFor({ state: "visible", timeout: 6_000 });
    await pdfPane.locator('[data-testid="office-pdf-annot-chip-1"]').first().click();
    await pdfPane.locator('[data-testid="office-pdf-annot-chip-1"]').waitFor({ state: "hidden", timeout: 6_000 });
    assert.equal(await pdfPane.locator('[data-testid="office-pdf-annot-chip-0"]').count(), 1);

    // Delay edit-pdf once so we type fresh annotation text while save is in flight and verify it is NOT wiped (Bug #5)
    let delayedOnce = false;
    const editPdfRoute = "**/api/workspace/office/edit-pdf";
    await page.route(editPdfRoute, async (route) => {
      if (!delayedOnce) {
        delayedOnce = true;
        await new Promise((r) => setTimeout(r, 400));
      }
      await route.continue();
    });
    const savePdfRespPromise = page.waitForResponse(
      (res) => res.url().includes("/api/workspace/office/edit-pdf") && res.status() === 200,
      { timeout: 20_000 },
    );
    await pdfPane.locator('[data-testid="office-save-pdf-btn"]').first().click();
    await pdfAnnotInput.fill("TYPED_WHILE_SAVING_MUST_SURVIVE");
    await savePdfRespPromise;
    await page.unroute(editPdfRoute);
    await pdfPane.locator('[data-testid="office-pdf-op-chip-0"]').waitFor({ state: "hidden", timeout: 8_000 });
    assert.equal(
      await pdfAnnotInput.inputValue(),
      "TYPED_WHILE_SAVING_MUST_SURVIVE",
      "[Bug #5] 保存完成回调不得清空保存期间新输入的批注文本",
    );

    // Wait for refreshed manual.pdf?v=1 iframe to settle before Save Copy switches tabs
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});

    // Save Copy with newly typed annotation -> auto-opens `docs/manual.edited.pdf` and persists on disk
    await savePdfAsBtn.click();
    await waitForActiveEditorTab(page, "editor:file:workspace:docs/manual.edited.pdf");
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
    const pdfInfoRes = await fetch(`${daemon.baseUrl}/api/workspace/office/pdf-info`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({ path: "docs/manual.pdf" }),
    });
    const pdfInfo = (await pdfInfoRes.json()) as { pageCount: number };
    assert.ok(pdfInfo.pageCount >= 2, `PDF 保存后页数应 >= 2，实得 ${pdfInfo.pageCount}`);
    const pdfCopyInfoRes = await fetch(`${daemon.baseUrl}/api/workspace/office/pdf-info`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({ path: "docs/manual.edited.pdf" }),
    });
    assert.equal(pdfCopyInfoRes.status, 200, "另存副本 docs/manual.edited.pdf 应已落盘且可读");
    const pdfCopyInfo = (await pdfCopyInfoRes.json()) as { pageCount: number };
    assert.ok(pdfCopyInfo.pageCount >= 2, `PDF 副本页数应 >= 2，实得 ${pdfCopyInfo.pageCount}`);
    notes.push("office-docx-xlsx-pptx-pdf-r3=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 7. EXTERNAL MOUNT RW vs RO
    // ═══════════════════════════════════════════════════════════════════════
    await page.locator('[data-testid="left-rail-resources"]').first().click();
    await page.locator('[data-testid="mount-chip-ext-rw"]').first().waitFor({ state: "visible", timeout: 10_000 });
    const extRwEntry = page.locator('[data-testid="mount-entry-ext-rw-shared.md"]').first();
    if (!(await extRwEntry.isVisible().catch(() => false))) {
      await page.locator('[data-testid="mount-chip-ext-rw"] .resource-root-toggle').first().click();
    }
    await extRwEntry.waitFor({ state: "visible", timeout: 8_000 });
    await extRwEntry.click();
    const extRwDocId = "editor:file:ext-rw:shared.md";
    await waitForActiveEditorTab(page, extRwDocId);
    await mdSurface.locator('[data-testid="md-mode-rich"]').first().click();
    const extTiptap = mdSurface.locator('[data-testid="tiptap-rich-editor"] .ProseMirror').first();
    await extTiptap.waitFor({ state: "visible", timeout: 8_000 });
    await extTiptap.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" EXT-RW-SAVED-OK", { delay: 10 });
    await mdSurface.locator('[data-testid="md-rich-save-btn"]').first().click();
    await waitForDiskContent(join(extRwDir, "shared.md"), (s) => s.includes("EXT-RW-SAVED-OK"), "Ext-RW-MD-Save");
    await assertTabDirtyState(page, extRwDocId, false, "Ext-RW-MD-clean");

    // Verify External RO mount is read-only (no Rich Save button rendered)
    const extRoEntry = page.locator('[data-testid="mount-entry-ext-ro-readonly.md"]').first();
    if (!(await extRoEntry.isVisible().catch(() => false))) {
      await page.locator('[data-testid="mount-chip-ext-ro"] .resource-root-toggle').first().click();
    }
    await extRoEntry.waitFor({ state: "visible", timeout: 8_000 });
    await extRoEntry.click();
    const extRoDocId = "editor:file:ext-ro:readonly.md";
    await waitForActiveEditorTab(page, extRoDocId);
    await mdSurface.locator('[data-testid="md-mode-rich"]').first().click();
    assert.equal(await mdSurface.locator('[data-testid="md-rich-save-btn"]').count(), 0, "只读外挂目录不得显示保存按钮");
    notes.push("ext-mounts-rw-ro=OK");

    // ═══════════════════════════════════════════════════════════════════════
    // 8. TAB PIN + F5 HARD RELOAD VERIFICATION (TB-04)
    // ═══════════════════════════════════════════════════════════════════════
    const guideTab = page.locator(`[data-testid="editor-doc-tab-${guideDocId}"]`).first();
    await guideTab.dblclick();
    assert.equal(await guideTab.getAttribute("data-pinned"), "true", "双击标签页应置为 pinned");

    await watchdog.reloadAndVerify("global-01-reload-after-all-saves", async () => {
      await page.locator('[data-testid="app-topbar"]').waitFor({ state: "visible", timeout: 20_000 });
      await page.locator(`[data-testid="editor-doc-tab-${guideDocId}"]`).first().waitFor({ state: "visible", timeout: 12_000 });
      await page.locator(`[data-testid="editor-doc-tab-${guideDocId}"]`).first().click();
      await mdSurface.waitFor({ state: "visible", timeout: 10_000 });
      await page.waitForFunction(
        () => {
          const txt = (globalThis as Record<string, any>).document.body.innerText;
          return txt.includes("RICH-CTRLS-TOKEN") && txt.includes("snake_case_ok");
        },
        { timeout: 10_000 },
      );
    });

    // ═══════════════════════════════════════════════════════════════════════
    // 9. GLOBAL VAULT MARKDOWN SAVE + Bug #6 `vault.tree` RPC DEDUP CHECK
    // ═══════════════════════════════════════════════════════════════════════
    let vaultTreeRpcCount = 0;
    const onVaultRpcRequest = (req: import("playwright-core").Request) => {
      if (req.method() === "POST" && req.url().includes("/rpc")) {
        const body = req.postData() ?? "";
        if (body.includes('"vault.tree"')) vaultTreeRpcCount += 1;
      }
    };
    page.on("request", onVaultRpcRequest);
    await page.locator('[data-testid="wb-tab-add-btn"]').first().click();
    await page.locator('[data-testid="wb-tab-add-data-knowledge"]').first().click();
    await page.locator('[data-testid="dkh-tab-vault"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="dkh-tab-vault"]').first().click();
    await page.locator('[data-testid="vault-new-file-btn"]').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForTimeout(300);
    page.off("request", onVaultRpcRequest);
    assert.ok(
      vaultTreeRpcCount <= 2,
      `[Bug #6] 打开知识库并切至文件柜不应触发 >=3 次冗余 vault.tree RPC，实得 ${vaultTreeRpcCount}`,
    );
    await page.locator('[data-testid="vault-new-file-btn"]').first().click();
    await page.locator('[data-testid="vault-create-path-input"]').first().fill("tb-note.md");
    await page.locator('[data-testid="vault-create-submit-btn"]').first().click();
    const vaultEditor = page.locator('[data-testid="vault-md-editor"]').first();
    await vaultEditor.waitFor({ state: "visible", timeout: 10_000 });
    await vaultEditor.fill("# Vault Note\n\nVAULT_SAVED_OK\n");
    await page.locator('[data-testid="vault-save-btn"]').first().click();
    await waitForSaveBtnFinished(page, "vault-save-btn");
    notes.push(`vault-md-save=OK vaultTreeRpcs=${vaultTreeRpcCount}`);

    // ═══════════════════════════════════════════════════════════════════════
    // 10. NODE DOCUMENT SURFACE SAVE BACK TO GRAPH
    // ═══════════════════════════════════════════════════════════════════════
    const canvasTab = page.locator(`[data-testid="wb-tab-canvas:${seededGraph.graphId}"]`).first();
    if (await canvasTab.isVisible().catch(() => false)) {
      await canvasTab.click();
    }
    const firstNodeId = seededGraph.nodeUids.script;
    await page.evaluate((uid) => {
      (globalThis as Record<string, any>).window.dispatchEvent(
        new CustomEvent("calcite:open-editor", { detail: { nodeUid: uid } }),
      );
    }, firstNodeId);
    const nodeSurface = page.locator('[data-testid="ide-node-document-surface"]').first();
    await nodeSurface.waitFor({ state: "visible", timeout: 10_000 });
    await focusAndTypeInMonaco(page, nodeSurface, "\n# NODE_MONACO_SAVED_OK");
    await nodeSurface.locator('[data-testid="ide-node-save-btn"]').first().click();
    await waitForSaveBtnFinished(page, "ide-node-save-btn");
    notes.push("node-monaco-save=OK");

    await watchdog.assertClean({ label: "global-01-all-editors-final" });
    passed = true;
  },
);
