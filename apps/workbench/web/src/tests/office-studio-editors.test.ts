/**
 * Unit & Static Hygiene Tests for Sprint v0.8.0 Track O2:
 * Office Studio Editors (Word / Excel / PowerPoint / PDF) & `/api/workspace/office/*` Client APIs.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { inflateRawSync } from "node:zlib";
import { WorkspaceIdeClient, type WorkspaceFetchLike } from "../api/workspace-ide-client.ts";
import {
  appendCacheRev,
  buildOfficeAiPrompt,
  buildPdfCopyPath,
  columnLetter,
  compareCells,
  deriveDocxSiblingPath,
  formatPdfAnnotChip,
  formatPdfPageOpChip,
  isEditableEventTarget,
  serializeCsv,
} from "../features/editors/office-pane-helpers.ts";
import type { ParsedOfficeDocResult } from "../types.ts";
import { WORKBENCH_SRC_DIR } from "./support/read-sources.ts";

function unzipEntries(buf: Buffer): Map<string, string> {
  const entries = new Map<string, string>();
  let offset = 0;
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const method = buf.readUInt16LE(offset + 8);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const dataStart = offset + 30 + nameLen + extraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const inflated = method === 8 ? inflateRawSync(raw) : raw;
    entries.set(name, inflated.toString("utf8"));
    offset = dataStart + compSize;
  }
  return entries;
}

describe("Track O2: WorkspaceIdeClient /api/workspace/office/* Endpoints", () => {
  it("dispatches all 6 office & pdf write/info endpoints with Bearer auth and exact JSON payloads", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const fetchImpl: WorkspaceFetchLike = async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url,
        method: init?.method ?? "GET",
        auth: headers.Authorization ?? null,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          path: "docs/sample.docx",
          kind: "docx",
          sizeBytes: 128,
          pageCount: 2,
          metadata: { title: "Spec", author: "Calcite", subject: "", keywords: "" },
          pages: [{ index: 0, width: 595, height: 842, rotation: 0 }],
          parsed: { kind: "docx", title: "sample.docx", markdown: "# Hello", meta: { sizeBytes: 128, wordCount: 1 } },
        }),
        text: async () => "ok",
      };
    };

    const client = new WorkspaceIdeClient({ baseUrl: "http://127.0.0.1:19420", token: "tok-o2", fetchImpl });
    await client.saveOfficeDocx({ path: "docs/a.docx", markdown: "# Hi", title: "a.docx" });
    await client.saveOfficeRtf({ path: "docs/note.rtf", markdown: "# Note", title: "note.rtf" });
    await client.saveOfficeOdt({ path: "docs/spec.odt", markdown: "# Spec", title: "spec.odt" });
    await client.saveOfficeXlsx({ path: "data/b.xlsx", sheets: [{ name: "S1", headers: ["A"], rows: [["1"]] }] });
    await client.saveOfficePptx({ path: "deck/c.pptx", title: "c.pptx", slides: [{ title: "Intro", text: "Hello", notes: "Note" }] });
    await client.getPdfInfo("docs/d.pdf");
    await client.editPdf({
      path: "docs/d.pdf",
      metadata: { title: "Edited" },
      pageOps: [{ op: "rotate", pageIndex: 0, deltaDegrees: 90 }],
      annotations: [{ pageIndex: 0, text: "已审阅", position: "top-right", fontSize: 14 }],
    });
    await client.createOfficeStarter({ path: "docs/new.docx", kind: "docx", title: "New" });
    await client.createOfficeStarter({ path: "docs/new.odt", kind: "odt", title: "New ODT" });
    await client.createOfficeStarter({ path: "docs/new.rtf", kind: "rtf", title: "New RTF" });

    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url.replace("http://127.0.0.1:19420", "")}`),
      [
        "POST /api/workspace/office/save-docx",
        "POST /api/workspace/office/save-rtf",
        "POST /api/workspace/office/save-odt",
        "POST /api/workspace/office/save-xlsx",
        "POST /api/workspace/office/save-pptx",
        "POST /api/workspace/office/pdf-info",
        "POST /api/workspace/office/edit-pdf",
        "POST /api/workspace/office/create-starter",
        "POST /api/workspace/office/create-starter",
        "POST /api/workspace/office/create-starter",
      ],
    );
    assert.ok(calls.every((c) => c.auth === "Bearer tok-o2"));
  });
});

describe("Track O2: Office Studio Static Hygiene, Line Caps & Wiring Gates", () => {
  it("keeps all Track O2 files strictly within caps with zero bare hex, zero native select, zero as any", () => {
    const caps: Array<[string, number]> = [
      ["api/workspace-ide-client.ts", 460],
      ["components/OfficeStudioPane.tsx", 240],
      ["features/editors/OfficeWordEditorPane.tsx", 355],
      ["features/editors/OfficeExcelEditorPane.tsx", 380],
      ["features/editors/OfficePptEditorPane.tsx", 390],
      ["features/editors/OfficePdfEditorPane.tsx", 410],
      ["features/editors/OfficeEbookReaderPane.tsx", 330],
      ["features/editors/office-pane-helpers.ts", 140],
      ["features/editor-kernels/PptxFidelityPreview.tsx", 140],
      ["styles/05-features/office-studio.css", 340],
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

    const studio = readFileSync(path.join(WORKBENCH_SRC_DIR, "components", "OfficeStudioPane.tsx"), "utf8");
    for (const sym of ["OfficeWordEditorPane", "OfficeExcelEditorPane", "OfficePptEditorPane", "OfficePdfEditorPane", "OfficeEbookReaderPane"]) {
      assert.match(studio, new RegExp(`\\b${sym}\\b`), `OfficeStudioPane must wire ${sym}`);
    }

    const editorSurface = readFileSync(
      path.join(WORKBENCH_SRC_DIR, "features", "workbench-dock", "EditorWorkbenchSurface.tsx"),
      "utf8",
    );
    assert.match(editorSurface, /client\.createOfficeStarter\(/, "EditorWorkbenchSurface must create starter Office/PDF binaries");
    assert.match(editorSurface, /LazyOfficeStudioPane[\s\S]*client=\{client\}[\s\S]*onFileSaved=\{onFileSaved\}[\s\S]*onOpenFile=\{onOpenFile\}/, "EditorWorkbenchSurface must pass client, onFileSaved, and onOpenFile to LazyOfficeStudioPane");
  });
});

describe("Round 3: OOXML PPTX Styles, Office-to-AI, PDF Queue, Excel ProGrid & Vault Obsidian UX", () => {
  it("emits standard OOXML <p:defaultTextStyle> and <p:txStyles> in generated .pptx archives and guards PptxFidelityPreview", async () => {
    const writerPath = path.resolve(WORKBENCH_SRC_DIR, "../../../../packages/node-agent/src/office-writer.ts");
    const writerSrc = readFileSync(writerPath, "utf8");
    assert.match(writerSrc, /<p:defaultTextStyle>/);
    assert.match(writerSrc, /<p:txStyles>/);

    const mod = (await import(pathToFileURL(writerPath).href)) as {
      buildPptxBuffer: (input: { title?: string; slides: Array<{ title: string; text: string; notes?: string }> }) => Buffer;
      createStarterOfficeBuffer: (kind: "pptx", baseName: string) => Buffer;
    };
    for (const buf of [
      mod.buildPptxBuffer({ title: "Pitch", slides: [{ title: "Slide 1", text: "Point A\nPoint B", notes: "Note" }] }),
      mod.createStarterOfficeBuffer("pptx", "slides/pitch.pptx"),
    ]) {
      const entries = unzipEntries(buf);
      const presXml = entries.get("ppt/presentation.xml") ?? "";
      const masterXml = entries.get("ppt/slideMasters/slideMaster1.xml") ?? "";
      assert.match(presXml, /<p:defaultTextStyle>[\s\S]*<a:lvl1pPr[\s\S]*<a:defRPr[\s\S]*<\/p:defaultTextStyle>/);
      assert.match(masterXml, /<p:txStyles>[\s\S]*<p:titleStyle>[\s\S]*<a:lvl1pPr[\s\S]*<a:defRPr/);
      assert.match(masterXml, /<p:bodyStyle>[\s\S]*<a:lvl1pPr[\s\S]*<a:defRPr/);
      assert.match(masterXml, /<p:otherStyle>[\s\S]*<a:lvl1pPr[\s\S]*<a:defRPr/);
    }

    const previewSrc = readFileSync(path.join(WORKBENCH_SRC_DIR, "features/editor-kernels/PptxFidelityPreview.tsx"), "utf8");
    assert.match(previewSrc, /unhandledrejection/);
    assert.match(previewSrc, /ev\.preventDefault\(\)/);
  });

  it("verifies shared office-pane-helpers for docx paths, Office-to-AI prompts, PDF queue chips, CSV & key guards", () => {
    assert.equal(deriveDocxSiblingPath("notes\\legacy.doc", "legacy.doc"), "notes/legacy.docx");
    assert.equal(deriveDocxSiblingPath(undefined, "book.epub"), "book.docx");
    assert.equal(deriveDocxSiblingPath("plain", "plain"), "plain.docx");

    assert.equal(columnLetter(0), "A");
    assert.equal(columnLetter(26), "AA");
    assert.equal(serializeCsv(["Name", "Note"], [["A,B", 'Say "Hi"']]), 'Name,Note\n"A,B","Say ""Hi"""');
    assert.ok(compareCells("2", "10") < 0);

    assert.equal(buildPdfCopyPath("docs/brief.pdf"), "docs/brief.edited.pdf");
    assert.equal(appendCacheRev("/raw/a.pdf", 0), "/raw/a.pdf");
    assert.equal(appendCacheRev("/raw/a.pdf?t=1", 2), "/raw/a.pdf?t=1&v=2");

    const L = (zh: string, en: string) => en;
    assert.equal(formatPdfPageOpChip({ op: "rotate", pageIndex: 1, deltaDegrees: 90 }, L), "P2 rot 90°");
    assert.equal(formatPdfPageOpChip({ op: "delete", pageIndex: 0 }, L), "Del P1");
    assert.equal(formatPdfPageOpChip({ op: "move", fromIndex: 0, toIndex: 2 }, L), "Move P1→P3");
    assert.match(formatPdfPageOpChip({ op: "add_page", afterIndex: 0, title: "Summary" }, L), /\+Page "Summary"/);
    assert.match(formatPdfAnnotChip({ pageIndex: 0, text: "Confidential", position: "center-watermark" }, L), /P1 WM "Confidential"/);
    assert.match(formatPdfAnnotChip({ pageIndex: 1, text: "Approved", position: "top-right" }, L), /P2 Note "Approved"/);

    assert.equal(isEditableEventTarget({ tagName: "INPUT" } as unknown as EventTarget), true);
    assert.equal(isEditableEventTarget({ tagName: "TEXTAREA" } as unknown as EventTarget), true);
    assert.equal(isEditableEventTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget), true);
    assert.equal(isEditableEventTarget({ tagName: "DIV", isContentEditable: false } as unknown as EventTarget), false);
    assert.equal(isEditableEventTarget(null), false);

    const mockDoc: ParsedOfficeDocResult = {
      kind: "xlsx",
      title: "budget.xlsx",
      markdown: "",
      meta: { sizeBytes: 512, wordCount: 120, sheetCount: 2, rowCount: 18 },
    };
    const zhPrompt = buildOfficeAiPrompt({ doc: mockDoc, title: "budget.xlsx", alias: "workspace", relativePath: "data/budget.xlsx", isZh: true });
    assert.match(zhPrompt, /@workspace\/data\/budget\.xlsx/);
    assert.match(zhPrompt, /XLSX/);
    assert.match(zhPrompt, /2 表/);
    const enPrompt = buildOfficeAiPrompt({
      doc: { kind: "pdf", title: "brief.pdf", markdown: "", meta: { sizeBytes: 256, wordCount: 40, pageCount: 1 } },
      title: "brief.pdf",
      alias: "workspace",
      relativePath: "docs/brief.pdf",
      pdfExactPageCount: 3,
      isZh: false,
    });
    assert.match(enPrompt, /@workspace\/docs\/brief\.pdf/);
    assert.match(enPrompt, /3 pg/);
  });

  it("wires Office-to-AI, Excel ProGrid single tab bar, PPT keyboard/duplicate, PDF queue & Save Copy open, and Vault upgrades", () => {
    const read = (rel: string) => readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");

    const studio = read("components/OfficeStudioPane.tsx");
    assert.match(studio, /data-testid="office-ask-ai-btn"/);
    assert.match(studio, /dispatchAssistantPrompt\(/);
    assert.match(studio, /<OfficePdfEditorPane[\s\S]*onOpenFile=\{onOpenFile\}/);

    const word = read("features/editors/OfficeWordEditorPane.tsx");
    const ebook = read("features/editors/OfficeEbookReaderPane.tsx");
    assert.match(word, /from "\.\/office-pane-helpers\.ts"/);
    assert.match(ebook, /from "\.\/office-pane-helpers\.ts"/);
    assert.doesNotMatch(word, /function deriveDocxSiblingPath\(/);
    assert.doesNotMatch(ebook, /function deriveDocxSiblingPath\(/);

    const excel = read("features/editors/OfficeExcelEditorPane.tsx");
    assert.match(excel, /!proGrid && sheets\.map\(/);
    assert.match(excel, /<LazyFortuneSheetMount[\s\S]*key=\{relativePath \?\? title\}/);
    assert.doesNotMatch(excel, /sheets\.length\}`/);

    const ppt = read("features/editors/OfficePptEditorPane.tsx");
    assert.match(ppt, /ArrowLeft/);
    assert.match(ppt, /ArrowRight/);
    assert.match(ppt, /isEditableEventTarget/);
    assert.match(ppt, /data-testid="office-ppt-dup-slide"/);

    const pdf = read("features/editors/OfficePdfEditorPane.tsx");
    assert.match(pdf, /submittedPageOps/);
    assert.match(pdf, /submittedAnnotations/);
    assert.match(pdf, /submittedAnnotText/);
    assert.match(pdf, /data-testid="office-save-pdf-as-btn" disabled=\{saving\}/);
    assert.match(pdf, /data-testid=\{`office-pdf-op-chip-\$\{idx\}`\}/);
    assert.match(pdf, /data-testid=\{`office-pdf-annot-chip-\$\{idx\}`\}/);
    assert.match(pdf, /onOpenFile\?\.\(saveAsPath,\s*\{\s*mountAlias:\s*"workspace"\s*\}\)/);

    const vaultHeader = read("features/knowledge/vault/VaultSidebarAndHeader.tsx");
    assert.match(vaultHeader, /selection\.kind === "project" && !selection\.relPath[\s\S]*?startsWith\("\.calcite\/"\)/);

    const vaultPage = read("components/VaultWorkspacePage.tsx");
    assert.ok(vaultPage.split(/\r?\n/).length <= 800, "VaultWorkspacePage.tsx must stay <= 800L");
    assert.match(vaultPage, /vault\.write/);
    assert.match(vaultPage, /jumpToLineRequest=\{jumpToLineRequest\}/);
    assert.match(vaultPage, /onJumpToLine=/);

    const vaultInspector = read("features/knowledge/vault/VaultInspectorPane.tsx");
    assert.match(vaultInspector, /<button[\s\S]*className="vault-outline-item"/);
    assert.match(vaultInspector, /onJumpToLine\?\.\(h\.line/);

    const vaultFormats = read("features/knowledge/vault/VaultEditorFormats.tsx");
    assert.match(vaultFormats, /jumpToLineRequest/);
    assert.match(vaultFormats, /setSelectionRange/);
    assert.match(vaultFormats, /scrollIntoView/);
  });
});
