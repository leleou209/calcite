import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { workbenchContextBus } from "../shell/workbench-context-bus.ts";
import { buildActiveEditorDocContextPatch, insertMarkdownHeadingAtCursor } from "../features/workbench-dock/editor-ux-helpers.ts";
import type { EditorDocumentEntry } from "../features/workbench-dock/editor-doc-strip-state.ts";

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readSrc = (rel: string): string => readFileSync(resolve(SRC_ROOT, rel), "utf8");

describe("Editor Context Chip Sync, Resources Rail Highlight & Cursor Heading Insertion", () => {
  it("resets stale selection/diagnostics when switching files and refuses ghost resurrect on null bus", () => {
    workbenchContextBus.clear();
    workbenchContextBus.publish({ diagnostics: [] });
    assert.equal(workbenchContextBus.get(), null);

    workbenchContextBus.publish({
      uri: "workspace://开发工程.md",
      surfaceId: "surface:code-editor",
      filePath: "开发工程.md",
      languageId: "markdown",
      selectionRange: { startLine: 1, endLine: 1 },
      selectionText: "old snippet",
      diagnostics: [{ severity: "warn", message: "old warn", line: 1 }],
    });
    assert.equal(workbenchContextBus.get()?.filePath, "开发工程.md");
    assert.equal(workbenchContextBus.get()?.selectionRange?.startLine, 1);

    // Same file update merges cleanly
    workbenchContextBus.publish({
      filePath: "开发工程.md",
      selectionRange: { startLine: 14, endLine: 18 },
    });
    assert.equal(workbenchContextBus.get()?.selectionRange?.startLine, 14);
    assert.equal(workbenchContextBus.get()?.diagnostics?.length, 1);

    // Switching to another file resets stale L1 / selectionText / diagnostics
    const officeDoc: EditorDocumentEntry = {
      id: "editor:file:workspace:docs/plan.docx",
      mode: "file",
      title: "plan.docx",
      relPath: "docs/plan.docx",
      fileName: "plan.docx",
      mountAlias: "workspace",
      flavor: "office",
    };
    const patch = buildActiveEditorDocContextPatch(officeDoc);
    assert.ok(patch);
    workbenchContextBus.publish(patch);
    const snap = workbenchContextBus.get();
    assert.equal(snap?.filePath, "docs/plan.docx");
    assert.equal(snap?.selectionRange, undefined);
    assert.equal(snap?.selectionText, undefined);
    assert.equal(snap?.diagnostics, undefined);

    assert.equal(buildActiveEditorDocContextPatch(null), null);
    workbenchContextBus.clear();
    assert.equal(workbenchContextBus.get(), null);
  });

  it("wires context clear on Editor unmount, workspace reload, Vault unmount, and suppresses secondary split overwrite", () => {
    const editorSurf = readSrc("features/workbench-dock/EditorWorkbenchSurface.tsx");
    assert.match(editorSurf, /buildActiveEditorDocContextPatch\(activeDoc\)/);
    assert.match(editorSurf, /workbenchContextBus\.clear\(\)/);
    assert.match(editorSurf, /renderDocSurface\(splitDoc,\s*true\)/);

    const wsHook = readSrc("shell/useWorkbenchWorkspace.ts");
    assert.match(wsHook, /workbenchContextBus\.clear\(\)/);

    const vault = readSrc("components/VaultWorkspacePage.tsx");
    assert.match(vault, /surfaceId:\s*"surface:vault"/);
    assert.match(vault, /workbenchContextBus\.clear\(\)/);
  });

  it("highlights left-rail-resources whenever Resources drawer is open even while Editor is active", () => {
    const sidebar = readSrc("components/LeftWorkspaceSidebar.tsx");
    assert.match(
      sidebar,
      /className=\{`left-rail-segment \$\{open && activeBookmark === "resources" \? "active" : ""\}`\}[\s\S]{0,120}data-testid="left-rail-resources"/,
    );
    assert.doesNotMatch(sidebar, /activeBookmark === "resources" && !editorActive/);
  });

  it("inserts Markdown headings at the active cursor position instead of appending to the bottom", () => {
    const doc = "第一段内容\n\n第二段内容\n第三段内容";

    // Empty line in the middle (line 2) -> replaces empty line in place
    const atEmpty = insertMarkdownHeadingAtCursor(doc, { line: 2, column: 1 }, 2, "中间章节");
    assert.equal(atEmpty.nextContent, "第一段内容\n## 中间章节\n第二段内容\n第三段内容");
    assert.equal(atEmpty.targetLine, 2);

    // Start of line 1 -> inserts directly above line 1 (not at bottom)
    const atTop = insertMarkdownHeadingAtCursor(doc, { line: 1, column: 1 }, 1, "顶部标题");
    assert.equal(atTop.nextContent, "# 顶部标题\n第一段内容\n\n第二段内容\n第三段内容");
    assert.equal(atTop.targetLine, 1);

    // End of line 1 -> inserts directly below line 1 (before line 2, not at bottom)
    const atLine1End = insertMarkdownHeadingAtCursor(doc, { line: 1, column: 6 }, 3, "紧接第一段");
    assert.equal(atLine1End.nextContent, "第一段内容\n### 紧接第一段\n\n第二段内容\n第三段内容");
    assert.equal(atLine1End.targetLine, 2);

    // Middle of line 3 -> splits line 3 at cursor and inserts right between
    const atMid = insertMarkdownHeadingAtCursor(doc, { line: 3, column: 3 }, 2, "行内切分");
    assert.equal(atMid.nextContent, "第一段内容\n\n第二\n## 行内切分\n段内容\n第三段内容");
    assert.equal(atMid.targetLine, 4);

    // Empty doc -> inserts at line 1
    const onEmpty = insertMarkdownHeadingAtCursor("", { line: 1, column: 1 }, 1, "新一级标题");
    assert.equal(onEmpty.nextContent, "# 新一级标题\n\n");
    assert.equal(onEmpty.targetLine, 1);

    // Verify MarkdownDocumentSurface & TiptapRichMarkdownEditor keep focus with onMouseDown preventDefault + insertHeadingRequest
    const mdSurf = readSrc("features/workbench-dock/MarkdownDocumentSurface.tsx");
    assert.match(mdSurf, /data-testid="md-toc-add-h1"[^>]*onMouseDown=\{\(e\) => e\.preventDefault\(\)\}/);
    assert.match(mdSurf, /insertHeadingRequest=\{richInsertHeadingReq\}/);
    assert.match(mdSurf, /insertMarkdownHeadingAtCursor/);
    const tiptap = readSrc("features/editor-kernels/TiptapRichMarkdownEditor.tsx");
    assert.match(tiptap, /insertHeadingRequest\?: TiptapInsertHeadingRequest \| null/);
    assert.match(tiptap, /setHeading\(\{ level \}\)/);
  });

  it("unifies global interactive accent tokens (no hardcoded yellow checkboxes/primary buttons/focus rings) and closes AddProviderModal on key save", () => {
    const inspectorCss = readSrc("styles/05-features/inspector.css");
    assert.match(inspectorCss, /input\[type="checkbox"\],\s*input\[type="radio"\]\s*\{[\s\S]{0,220}accent-color:\s*var\(--accent-solid\);/);
    assert.doesNotMatch(inspectorCss, /accent-color:\s*#D9A400/i);

    const baseCss = readSrc("styles/01-base-and-cursor.css");
    assert.match(baseCss, /\.btn\.primary\s*\{\s*background:\s*var\(--accent-solid\);/);
    assert.match(baseCss, /\.tab\[aria-selected="true"\][^\n]*var\(--accent-solid\)/);
    assert.doesNotMatch(baseCss, /\.btn\.primary[^\n]*var\(--yellow\)/);

    const cardsCss = readSrc("styles/04b-node-cards.css");
    assert.match(cardsCss, /\.provider-card\.expanded[^\n]*var\(--accent-solid\)/);

    const canvasCss = readSrc("styles/04a-canvas-layout.css");
    assert.match(canvasCss, /\.scrubber-track input\[type="range"\][^\n]*accent-color:\s*var\(--accent-solid\)/);

    const editorsCss = readSrc("styles/05-features/editors-and-focus.css");
    assert.doesNotMatch(editorsCss, /#D9A400/i);
    assert.doesNotMatch(editorsCss, /rgba\(217,\s*164,\s*0/);

    const prefabCss = readSrc("styles/05-features/prefab-factory.css");
    assert.doesNotMatch(prefabCss, /#D9A400/i);

    const shell = readSrc("components/Shell.tsx");
    assert.doesNotMatch(shell, /testId:\s*"topbar-editor-btn"/);

    const providerMenu = readSrc("components/ProviderMenu.tsx");
    assert.match(providerMenu, /const saveKey = async \(providerId: string\): Promise<boolean>/);
    assert.match(providerMenu, /onSaveKeyAndCloseRow=\{async \(pid\) => \{\s*const ok = await saveKey\(pid\);\s*if \(ok\) \{\s*setModalProviderId\(null\);\s*setAddModalOpen\(false\);/);
  });
});
