/**
 * AI 助手输入栏右键粘贴 & 反重力式长文本自动转文档单元测试 + 接线门禁。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import {
  buildPastedImageFilename,
  createPastedTextDocument,
  formatPastedDocSize,
  inferPastedDocumentMeta,
  insertTextAtSelection,
  MAX_PASTED_DOC_CHARS,
  normalizePastedImageMime,
  parsePastedDocumentsFromMessage,
  PASTED_DOC_CHAR_THRESHOLD,
  PASTED_DOC_LINE_THRESHOLD,
  serializePastedDocuments,
  shouldConvertPastedTextToDocument,
  updatePastedDocumentContent,
} from "../features/assistant/pasted-document-logic.ts";
import { readAssistantUnitSources } from "./support/read-sources.ts";

test("shouldConvertPastedTextToDocument: short text stays inline, long chars or many lines convert to doc", () => {
  assert.equal(shouldConvertPastedTextToDocument(""), false);
  assert.equal(shouldConvertPastedTextToDocument("   \n\n  "), false);
  assert.equal(shouldConvertPastedTextToDocument("请帮我排查这个节点的报错"), false);
  assert.equal(
    shouldConvertPastedTextToDocument("a".repeat(PASTED_DOC_CHAR_THRESHOLD - 1)),
    false,
  );
  assert.equal(
    shouldConvertPastedTextToDocument("a".repeat(PASTED_DOC_CHAR_THRESHOLD)),
    true,
  );
  assert.equal(
    shouldConvertPastedTextToDocument(Array.from({ length: PASTED_DOC_LINE_THRESHOLD - 1 }, (_, i) => `line ${i}`).join("\n")),
    false,
  );
  assert.equal(
    shouldConvertPastedTextToDocument(Array.from({ length: PASTED_DOC_LINE_THRESHOLD }, (_, i) => `line ${i}`).join("\n")),
    true,
  );
});

test("inferPastedDocumentMeta: infers markdown, json, log, code, and plain text accurately", () => {
  const md = inferPastedDocumentMeta("# Web Agent 架构复核报告\n\n- 第一点\n- 第二点", 1, "zh-CN");
  assert.equal(md.kind, "markdown");
  assert.equal(md.title, "Web Agent 架构复核报告");
  assert.equal(md.filename, "pasted-doc-1.md");

  const json = inferPastedDocumentMeta('{\n  "ok": true,\n  "items": [1, 2, 3]\n}', 2, "zh-CN");
  assert.equal(json.kind, "json");
  assert.equal(json.filename, "pasted-json-2.json");

  const log = inferPastedDocumentMeta(
    "2026-12-24T12:00:00Z ERROR TypeError: require is not defined\n    at eval (index.js:12:5)\n    at runInContext (vm.js:88:3)",
    3,
    "zh-CN",
  );
  assert.equal(log.kind, "log");
  assert.equal(log.filename, "pasted-log-3.log");

  const code = inferPastedDocumentMeta(
    'import fs from "node:fs";\nexport function renderHtml() {\n  const x = 1;\n  return "<div>ok</div>";\n}',
    4,
    "zh-CN",
  );
  assert.equal(code.kind, "code");
  assert.equal(code.filename, "pasted-code-4.ts");

  const plain = inferPastedDocumentMeta("复核完现状：这条图已经具备基本闭环\n接下来看细节", 5, "zh-CN");
  assert.equal(plain.kind, "text");
  assert.match(plain.title, /复核完现状/);
});

test("serializePastedDocuments & parsePastedDocumentsFromMessage: lossless roundtrip with nested backticks and comments", () => {
  const trickyBody = [
    "# 标题包含 --> 注释闭合符",
    "下面是一段带三重反引号的代码：",
    "```ts",
    "const s = `hello`;",
    "console.log(s);",
    "```",
    "第二段正文。",
  ].join("\n");

  const doc1 = createPastedTextDocument(trickyBody, 0, "zh-CN");
  const doc2 = createPastedTextDocument('{"alpha": 1, "beta": [true, false]}', 1, "zh-CN");

  const serialized = serializePastedDocuments("请基于这两份文档给出修改方案", [doc1, doc2]);
  assert.match(serialized, /请基于这两份文档给出修改方案/);
  assert.match(serialized, /````markdown/);

  const parsed = parsePastedDocumentsFromMessage(serialized);
  assert.equal(parsed.userText, "请基于这两份文档给出修改方案");
  assert.equal(parsed.docs.length, 2);
  assert.equal(parsed.docs[0]!.id, doc1.id);
  assert.equal(parsed.docs[0]!.title, doc1.title);
  assert.equal(parsed.docs[0]!.content, trickyBody);
  assert.equal(parsed.docs[1]!.id, doc2.id);
  assert.equal(parsed.docs[1]!.kind, "json");
  assert.equal(parsed.docs[1]!.content, '{"alpha": 1, "beta": [true, false]}');

  // Empty userText with doc-only message works cleanly
  const docOnly = serializePastedDocuments("", [doc1]);
  const parsedDocOnly = parsePastedDocumentsFromMessage(docOnly);
  assert.equal(parsedDocOnly.userText, "");
  assert.equal(parsedDocOnly.docs.length, 1);
  assert.equal(parsedDocOnly.docs[0]!.content, trickyBody);
});

test("insertTextAtSelection, updatePastedDocumentContent, and formatPastedDocSize helpers", () => {
  const inserted = insertTextAtSelection("hello world", "calcite ", 6, 6);
  assert.equal(inserted.value, "hello calcite world");
  assert.equal(inserted.caret, 14);

  const replaced = insertTextAtSelection("hello world", "AI", 6, 11);
  assert.equal(replaced.value, "hello AI");
  assert.equal(replaced.caret, 8);

  const doc = createPastedTextDocument("line1\nline2", 0, "zh-CN");
  const updated = updatePastedDocumentContent(doc, { title: "自定义标题", content: "a\nb\nc" });
  assert.equal(updated.title, "自定义标题");
  assert.equal(updated.lineCount, 3);
  assert.equal(updated.charCount, 5);

  const oversized = createPastedTextDocument("x".repeat(MAX_PASTED_DOC_CHARS + 50), 0, "zh-CN");
  assert.equal(oversized.charCount, MAX_PASTED_DOC_CHARS);

  assert.equal(formatPastedDocSize(512), "512 B");
  assert.equal(formatPastedDocSize(2048), "2.0 KB");
});

test("composer right-click paste, long-text auto-doc, and Electron context-menu wiring gates", () => {
  const assistantSrc = readAssistantUnitSources();
  assert.match(assistantSrc, /onPaste=\{handleTextareaPaste\}/);
  assert.match(assistantSrc, /onContextMenu=\{props\.onComposerContextMenu\}/);
  assert.match(assistantSrc, /data-testid="assistant-ctx-paste"/);
  assert.doesNotMatch(assistantSrc, /data-testid="assistant-ctx-paste-(?:plain|doc|image)"/);
  assert.match(assistantSrc, /data-testid="assistant-pasted-doc-chip"/);
  assert.match(assistantSrc, /data-testid="assistant-msg-pasted-doc-card"/);

  const desktopSrcDir = new URL("../../../../desktop/src/", import.meta.url);
  const desktopMain = readdirSync(desktopSrcDir)
    .filter((f) => /^main.*\.ts$/.test(f))
    .map((f) => readFileSync(new URL(f, desktopSrcDir), "utf8"))
    .join("\n");
  assert.match(desktopMain, /window\.webContents\.on\("context-menu"/);
  assert.match(desktopMain, /handleTrusted\("calcite:clipboardReadText"/);
  assert.match(desktopMain, /handleTrusted\("calcite:clipboardWriteText"/);
  assert.match(desktopMain, /handleTrusted\("calcite:clipboardReadImage"/);
  assert.match(assistantSrc, /data-testid="assistant-image-lightbox"/);
  assert.match(assistantSrc, /onDrop=\{handleComposerDrop\}/);
});

test("pasted image MIME normalization and filename generation", () => {
  assert.equal(normalizePastedImageMime("image/png"), "image/png");
  assert.equal(normalizePastedImageMime("IMAGE/JPG"), "image/jpeg");
  assert.equal(normalizePastedImageMime("image/webp"), "image/webp");
  assert.equal(normalizePastedImageMime("image/gif"), "image/gif");
  assert.equal(normalizePastedImageMime("image/svg+xml"), null);
  assert.equal(normalizePastedImageMime("application/pdf"), null);

  assert.match(buildPastedImageFilename("image/png", Date.UTC(2026, 11, 24, 14, 5, 9)), /^pasted-\d{6}\.png$/);
  assert.match(buildPastedImageFilename("image/png", Date.UTC(2026, 11, 24, 14, 5, 9), "image.png"), /^pasted-\d{6}\.png$/);
  assert.equal(buildPastedImageFilename("image/jpeg", Date.now(), "screenshot-bug.jpg"), "screenshot-bug.jpg");
});
