/**
 * 成熟开源编辑器与高保真预览内核回归守卫：
 * - Monaco Editor（代码 + Diff + 45+ 语言检测 + 离线 Worker + 动态主题零裸 Hex）
 * - Tiptap v3 官方 Markdown WYSIWYG（Markdown + Word 富文本编辑）
 * - docx-preview / FortuneSheet / pptx-preview / epubjs 懒加载接线与零裸 Hex / <800 行门禁
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { detectMonacoLanguage } from "../features/editor-kernels/monaco-language.ts";
import { WORKBENCH_SRC_DIR } from "./support/read-sources.ts";

const readSrc = (rel: string): string => readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");

describe("Mature Editor & Viewer Kernels (Monaco, Tiptap v3, docx-preview, FortuneSheet, pptx-preview, epubjs)", () => {
  it("detects 45+ Monaco languages accurately across systems, scripting, web, and config files", () => {
    assert.equal(detectMonacoLanguage("src/app.tsx"), "typescript");
    assert.equal(detectMonacoLanguage("scripts/build.mjs"), "javascript");
    assert.equal(detectMonacoLanguage("engine/main.rs"), "rust");
    assert.equal(detectMonacoLanguage("cmd/server.go"), "go");
    assert.equal(detectMonacoLanguage("native/core.cpp"), "cpp");
    assert.equal(detectMonacoLanguage("schema/init.sql"), "sql");
    assert.equal(detectMonacoLanguage("ops/Dockerfile"), "dockerfile");
    assert.equal(detectMonacoLanguage("config/app.yaml"), "yaml");
    assert.equal(detectMonacoLanguage("scripts/deploy.ps1"), "powershell");
    assert.equal(detectMonacoLanguage("notes/README.md"), "markdown");
    assert.equal(detectMonacoLanguage("plain-no-ext"), "plaintext");
  });

  it("wires all 6 mature kernels lazily with zero bare hex, zero native select, zero as any, and <=800L caps", () => {
    const files = [
      "features/editor-kernels/EditorContextMenu.tsx",
      "features/editor-kernels/monaco-kernel.ts",
      "features/editor-kernels/monaco-language.ts",
      "features/editor-kernels/monaco-workers.ts",
      "features/editor-kernels/MonacoCodeMount.tsx",
      "features/editor-kernels/MonacoDiffMount.tsx",
      "features/editor-kernels/TiptapRichMarkdownEditor.tsx",
      "features/editor-kernels/DocxFidelityPreview.tsx",
      "features/editor-kernels/FortuneSheetMount.tsx",
      "features/editor-kernels/PptxFidelityPreview.tsx",
      "features/editor-kernels/EpubFidelityReader.tsx",
      "styles/05-features/editor-kernels.css",
    ];
    const selectTagRe = new RegExp("<" + "select\\b", "i");
    for (const rel of files) {
      const src = readSrc(rel);
      const lines = src.split(/\r?\n/).length;
      assert.ok(lines <= 520, `${rel} is ${lines}L (expected <= 520L)`);
      assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}(?![0-9a-fA-F])/, `${rel} must contain zero hardcoded hex colors`);
      assert.doesNotMatch(src, selectTagRe, `${rel} must not contain native select tags`);
      assert.doesNotMatch(src, /\bas\s+any\b/, `${rel} must not use as any`);
    }
    const monacoMount = readSrc("features/editor-kernels/MonacoCodeMount.tsx");
    assert.match(monacoMount, /contextmenu:\s*false/);
    assert.match(monacoMount, /EditorContextMenu/);
    assert.match(monacoMount, /MONACO_FONT_FAMILY/);
    assert.doesNotMatch(monacoMount, /fontFamily:\s*"var\(--mono/, "Monaco must never pass CSS var() to fontFamily");
    assert.match(monacoMount, /maxColumn:\s*80/);
    assert.match(readSrc("features/editor-kernels/MonacoDiffMount.tsx"), /contextmenu:\s*false/);
    assert.match(readSrc("features/editor-kernels/TiptapRichMarkdownEditor.tsx"), /EditorContextMenu/);
    assert.match(readSrc("features/workbench-dock/MarkdownDocumentSurface.tsx"), /data-testid="md-toc-add-h1"/);
    assert.match(readSrc("features/editor-kernels/EpubFidelityReader.tsx"), /applyCalciteEpubTheme/);

    assert.match(readSrc("features/workbench-dock/CodeDocumentSurface.tsx"), /LazyMonacoCodeMount/);
    assert.match(readSrc("features/workbench-dock/DiffDocumentSurface.tsx"), /LazyMonacoDiffMount/);
    assert.match(readSrc("features/workbench-dock/MarkdownDocumentSurface.tsx"), /LazyTiptapRichMarkdownEditor/);
    assert.match(readSrc("features/workbench-dock/MarkdownDocumentSurface.tsx"), /data-testid="md-mode-rich"/);
    assert.match(readSrc("features/editors/OfficeWordEditorPane.tsx"), /LazyTiptapRichMarkdownEditor/);
    assert.match(readSrc("features/editors/OfficeWordEditorPane.tsx"), /LazyDocxFidelityPreview/);
    assert.match(readSrc("features/editors/OfficeExcelEditorPane.tsx"), /LazyFortuneSheetMount/);
    assert.match(readSrc("features/editors/OfficePptEditorPane.tsx"), /LazyPptxFidelityPreview/);
    assert.match(readSrc("features/editors/OfficeEbookReaderPane.tsx"), /LazyEpubFidelityReader/);

    const sidebar = readSrc("components/LeftWorkspaceSidebar.tsx");
    assert.match(sidebar, /data-testid="left-rail-editor"/);
    assert.match(sidebar, /props\.onOpenBuiltinTab\("editor"\)/);
    assert.match(sidebar, /props\.onSelectBookmark\("resources"\)/);
    assert.doesNotMatch(sidebar, /\{\s*id:\s*"editor",\s*tabId:\s*"editor"/);
    const app = readSrc("App.tsx");
    assert.match(app, /editorDocCount=\{tabs\.editorDocs\.state\.docs\.length\}/);
    assert.match(app, /editorHasDirty=\{tabs\.editorDocs\.state\.docs\.some/);
  });
});
