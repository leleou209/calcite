import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  closeOtherEditorDocs,
  closeRightEditorDocs,
  createDiffEditorDocEntry,
  createEmptyEditorDocStripState,
  createFileEditorDocEntry,
  createNodeEditorDocEntry,
  openOrFocusEditorDoc,
  reorderEditorDocs,
  togglePinEditorDoc,
} from "../features/workbench-dock/editor-doc-strip-state.ts";
import {
  buildEditorDocTabContextMenuItems,
  extractBufferLinePreview,
  parseQuickOpenQuery,
  resolveQuickOpenSymbolIcon,
  selectClosableOtherDocs,
  selectClosableRightDocs,
} from "../features/workbench-dock/editor-tab-context-menu.ts";
import { createCanvasAnnotation, searchCanvasNodes } from "../units/canvas/view/canvas-annotations-store.ts";
import {
  detectBreakpointHit,
  resolveEdgePeekSummary,
  toggleCanvasBreakpoint,
} from "../units/canvas/view/canvas-debug-logic.ts";
import { formatRunStatus, resolveNodeDisplayName } from "../lib/ui-labels.ts";
import { localizeRunStatus, runStatusBadgeTone } from "../components/bottom-console-helpers.ts";
import type { RunView, Topology } from "../types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = resolve(__dirname, "..");

function readSrc(relPath: string): string {
  return readFileSync(join(WEB_SRC, relPath), "utf8");
}

test("Wave F1: editor-doc-strip-state supports pinning tabs, reordering tabs, and preserving pinned tabs on closeOthers/closeRight", () => {
  let state = createEmptyEditorDocStripState();
  const a = createFileEditorDocEntry({ relPath: "src/a.ts" });
  const b = createFileEditorDocEntry({ relPath: "src/b.ts" });
  const c = createFileEditorDocEntry({ relPath: "src/c.ts" });
  state = openOrFocusEditorDoc(state, a);
  state = openOrFocusEditorDoc(state, b);
  state = openOrFocusEditorDoc(state, c);

  // Pin C -> moves to front
  state = togglePinEditorDoc(state, c.id);
  assert.equal(state.docs[0]?.id, c.id);
  assert.equal(state.docs[0]?.pinned, true);

  // Reorder B before A
  state = reorderEditorDocs(state, b.id, a.id);
  assert.deepEqual(state.docs.map((d) => d.id), [c.id, b.id, a.id]);

  // closeOthers on A preserves pinned C + A
  const afterCloseOthers = closeOtherEditorDocs(state, a.id);
  assert.deepEqual(afterCloseOthers.docs.map((d) => d.id), [c.id, a.id]);

  // closeRight on B preserves C + B (drops A)
  const afterCloseRight = closeRightEditorDocs(state, b.id);
  assert.deepEqual(afterCloseRight.docs.map((d) => d.id), [c.id, b.id]);
});

test("Wave F2: Canvas search, visual annotations, edge data peek, and breakpoint hit detection work cleanly", () => {
  const topo = {
    id: "g1",
    name: "Test Graph",
    version: 1,
    nodes: {
      n1: { uid: "n1", primitive: "worker", prefabId: "builtin:worker", lifecycle: "active", execMode: "active", overrides: { label: "架构师", persona: "负责系统架构评审" } },
      n2: { uid: "n2", primitive: "sink", prefabId: "builtin:sink", lifecycle: "active", execMode: "active", overrides: { label: "交付总结" } },
    },
    edges: {
      e1: { id: "e1", from: "n1", to: "n2", fromPort: "out", toPort: "in", kind: "required" },
    },
  } as unknown as Topology;

  const runView = {
    runId: "r1",
    status: "running",
    inputs: [{ nodeUid: "n2", entry: 1, content: "设计稿已完成，共 3 个核心模块" }],
    nodes: [{ nodeUid: "n1", status: "complete" }],
  } as unknown as RunView;

  assert.equal(searchCanvasNodes(topo, runView, "架构").length, 1);
  assert.equal(searchCanvasNodes(topo, runView, "complete")[0]?.uid, "n1");
  assert.equal(searchCanvasNodes(topo, runView, "交付")[0]?.uid, "n2");

  const sticky = createCanvasAnnotation({ kind: "sticky", title: "注意", body: "先审后改" });
  const group = createCanvasAnnotation({ kind: "group", title: "数据清洗阶段" });
  assert.equal(sticky.kind, "sticky");
  assert.equal(group.kind, "group");

  const peek = resolveEdgePeekSummary(topo.edges.e1, topo, runView, "设计稿已完成，共 3 个核心模块");
  assert.ok(peek?.hasData);
  assert.equal(peek?.fromLabel, "架构师");
  assert.equal(peek?.toLabel, "交付总结");
  assert.match(peek?.payloadPreview ?? "", /设计稿已完成/);

  const bp = toggleCanvasBreakpoint(new Set(), "n1");
  assert.equal(bp.has("n1"), true);
  const hit = detectBreakpointHit(bp, new Map([["n1", "pending"]]), new Map([["n1", "running"]]), new Set());
  assert.equal(hit, "n1");
  const repeatHit = detectBreakpointHit(bp, new Map([["n1", "running"]]), new Map([["n1", "completed"]]), new Set(["n1"]));
  assert.equal(repeatHit, null);
});

test("Wave F1-F2: UI wiring and strict line caps across Editor, Git SCM, Canvas, and ErrorBoundary", () => {
  const codeSurface = readSrc("features/workbench-dock/CodeDocumentSurface.tsx");
  const monacoMount = readSrc("features/editor-kernels/MonacoCodeMount.tsx");
  const editorSurface = readSrc("features/workbench-dock/EditorWorkbenchSurface.tsx");
  const gitScm = readSrc("features/workbench-dock/GitSourceControlManager.tsx");
  const flowCanvas = readSrc("components/FlowCanvas.tsx");
  const appSrc = readSrc("App.tsx");
  const rightDock = readSrc("shell/WorkbenchRightDock.tsx");

  assert.match(codeSurface, /CodeOutlinePanel/);
  assert.match(codeSurface, /CodeReferencesStrip/);
  assert.match(codeSurface, /CodeRenameBar/);
  assert.match(codeSurface, /ide-autosave-toggle/);
  assert.ok(codeSurface.split(/\r?\n/).length <= 520, "CodeDocumentSurface.tsx must stay <= 520 lines");

  assert.match(monacoMount, /lsp-refs/);
  assert.match(monacoMount, /lsp-rename/);
  assert.match(monacoMount, /lsp-outline/);
  assert.ok(monacoMount.split(/\r?\n/).length <= 520, "MonacoCodeMount.tsx must stay <= 520 lines");

  assert.match(editorSurface, /onTogglePinDoc/);
  assert.match(editorSurface, /onReorderDocs/);
  assert.ok(editorSurface.split(/\r?\n/).length <= 620, "EditorWorkbenchSurface.tsx must stay <= 620 lines");

  assert.match(gitScm, /GitExtendedPanels/);
  assert.match(gitScm, /ide-git-tab-/);
  assert.match(gitScm, /id: "branches"/);
  assert.match(gitScm, /id: "log"/);
  assert.match(gitScm, /id: "stash"/);

  assert.match(flowCanvas, /CanvasViewportAnnotations/);
  assert.match(flowCanvas, /CanvasPowerToolsHud/);
  assert.match(appSrc, /PillarErrorBoundary/);
  assert.match(rightDock, /PillarErrorBoundary/);
});

test("Round 1 Feature 1: Quick Open parses :line, file:line, @symbol, >command and previews active buffer lines", () => {
  assert.deepEqual(parseQuickOpenQuery(":42"), { mode: "line", line: 42, rawDigits: "42" });
  assert.deepEqual(parseQuickOpenQuery("  :42:9"), { mode: "line", line: 42, column: 9, rawDigits: "42:9" });
  assert.deepEqual(parseQuickOpenQuery(":"), { mode: "line", line: null, rawDigits: "" });
  assert.deepEqual(parseQuickOpenQuery(":abc"), { mode: "line", line: null, rawDigits: "abc" });
  assert.deepEqual(parseQuickOpenQuery("src/pricing.ts:42"), { mode: "files", query: "src/pricing.ts", line: 42 });
  assert.deepEqual(parseQuickOpenQuery("src/pricing.ts:42:5"), { mode: "files", query: "src/pricing.ts", line: 42, column: 5 });
  assert.deepEqual(parseQuickOpenQuery("src/pricing.ts:"), { mode: "files", query: "src/pricing.ts" });
  assert.deepEqual(parseQuickOpenQuery("src/pricing.ts"), { mode: "files", query: "src/pricing.ts" });
  assert.deepEqual(parseQuickOpenQuery("@computeQuote"), { mode: "symbols", query: "computeQuote" });
  assert.deepEqual(parseQuickOpenQuery("  @"), { mode: "symbols", query: "" });
  assert.deepEqual(parseQuickOpenQuery("> split"), { mode: "commands", query: "split" });

  const sample = "const a = 1;\nexport function computeQuote() {}\nreturn a;\n";
  assert.deepEqual(extractBufferLinePreview(sample, 2), {
    totalLines: 4,
    targetLine: 2,
    lineText: "export function computeQuote() {}",
    clamped: false,
  });
  assert.deepEqual(extractBufferLinePreview(sample, 99), {
    totalLines: 4,
    targetLine: 4,
    lineText: "",
    clamped: true,
  });
  assert.equal(extractBufferLinePreview(undefined, 2), null);
  assert.equal(resolveQuickOpenSymbolIcon("function"), "code");
  assert.equal(resolveQuickOpenSymbolIcon("class"), "box");
  assert.equal(resolveQuickOpenSymbolIcon("heading"), "file-text");
  assert.equal(resolveQuickOpenSymbolIcon("property"), "braces");

  const quickOpenSrc = readSrc("features/workbench-dock/UnifiedQuickOpenModal.tsx");
  assert.match(quickOpenSrc, /parseQuickOpenQuery/);
  assert.match(quickOpenSrc, /client\s*\.lspSymbols\(/);
  assert.match(quickOpenSrc, /editorBufferStore\.get\(/);
  assert.ok(quickOpenSrc.split(/\r?\n/).length <= 460, "UnifiedQuickOpenModal.tsx must stay <= 460 lines");

  const appSrc = readSrc("App.tsx");
  assert.match(appSrc, /activeFilePath=\{activeQuickOpenPath\}/);
  assert.match(appSrc, /onSelectFile=\{\(path,\s*line\)\s*=>\s*dockShell\.openCodeFile\(/);
  assert.ok(appSrc.split(/\r?\n/).length <= 760, "App.tsx must stay <= 760 lines");
});

test("Round 1 Feature 2 & Bug #2: Document Strip right-click menu builder, onCloseRightDocs wiring, and Discard buffer sync", () => {
  const docA = { ...createFileEditorDocEntry({ relPath: "src/a.ts" }), pinned: true };
  const docB = createFileEditorDocEntry({ relPath: "src/b.ts" });
  const docC = createFileEditorDocEntry({ relPath: "src/c.ts" });
  const docDiff = createDiffEditorDocEntry({ path: "src/b.ts", staged: false });
  const docNode = createNodeEditorDocEntry({ nodeUid: "n1", title: "Node 1" });
  const docs = [docA, docB, docC, docDiff, docNode];

  // Pinned tabs are preserved by closable selectors
  assert.deepEqual(selectClosableOtherDocs(docs, docB.id).map((d) => d.id), [docC.id, docDiff.id, docNode.id]);
  assert.deepEqual(selectClosableRightDocs(docs, docB.id).map((d) => d.id), [docC.id, docDiff.id, docNode.id]);
  assert.deepEqual(selectClosableRightDocs(docs, docNode.id), []);

  const calls: string[] = [];
  const fileMenu = buildEditorDocTabContextMenuItems({
    doc: docB,
    docs,
    activeDocId: docB.id,
    splitDocId: null,
    locale: "zh-CN",
    onTogglePin: (id) => calls.push(`pin:${id}`),
    onToggleSplit: (id) => calls.push(`split:${id ?? "active"}`),
    onOpenDiff: (p) => calls.push(`diff:${p}`),
    onCopyRelativePath: (p) => calls.push(`copy:${p}`),
    onCloseDoc: (id) => calls.push(`close:${id}`),
    onCloseOtherDocs: (id) => calls.push(`closeOthers:${id}`),
    onCloseRightDocs: (id) => calls.push(`closeRight:${id}`),
    onCloseAllDocs: () => calls.push("closeAll"),
  });

  const ids = fileMenu.map((item) => item.id);
  assert.deepEqual(ids, [
    "toggle-pin",
    "split-compare",
    "view-git-diff",
    "copy-rel-path",
    "sep-close",
    "close",
    "close-others",
    "close-right",
    "close-all",
  ]);
  for (const item of fileMenu) {
    if (item.kind !== "separator" && !item.disabled) item.onSelect();
  }
  assert.deepEqual(calls, [
    `pin:${docB.id}`,
    "split:active",
    "diff:src/b.ts",
    "copy:src/b.ts",
    `close:${docB.id}`,
    `closeOthers:${docB.id}`,
    `closeRight:${docB.id}`,
    "closeAll",
  ]);

  // Non-active tab passes its own docId to onToggleSplit; diff/node tabs omit view-git-diff; rightmost disables close-right
  let splitArg: string | undefined = "unset";
  const nodeMenu = buildEditorDocTabContextMenuItems({
    doc: docNode,
    docs,
    activeDocId: docB.id,
    splitDocId: null,
    locale: "en-US",
    onTogglePin: () => undefined,
    onToggleSplit: (id) => { splitArg = id; },
    onOpenDiff: () => undefined,
    onCopyRelativePath: () => undefined,
    onCloseDoc: () => undefined,
    onCloseOtherDocs: () => undefined,
    onCloseRightDocs: () => undefined,
    onCloseAllDocs: () => undefined,
  });
  assert.equal(nodeMenu.some((i) => i.id === "view-git-diff"), false);
  const splitItem = nodeMenu.find((i) => i.id === "split-compare");
  assert.ok(splitItem && splitItem.kind !== "separator");
  splitItem.onSelect();
  assert.equal(splitArg, docNode.id);
  const closeRightItem = nodeMenu.find((i) => i.id === "close-right");
  assert.ok(closeRightItem && closeRightItem.kind !== "separator" && closeRightItem.disabled === true);

  // Static wiring across WorkbenchMainContent -> EditorWorkbenchSurface & Discard sync in useWorkbenchDockShell
  const mainContentSrc = readSrc("shell/WorkbenchMainContent.tsx");
  assert.match(mainContentSrc, /onCloseRightDocs=\{props\.editorDocs\.closeRight\}/);
  assert.ok(mainContentSrc.split(/\r?\n/).length <= 760, "WorkbenchMainContent.tsx must stay <= 760 lines");

  const editorSurfaceSrc = readSrc("features/workbench-dock/EditorWorkbenchSurface.tsx");
  assert.match(editorSurfaceSrc, /onCloseRightDocs\?:/);
  assert.match(editorSurfaceSrc, /<EditorContextMenu\b/);
  assert.match(editorSurfaceSrc, /data-testid="editor-doc-scroll-left"/);
  assert.match(editorSurfaceSrc, /data-testid="editor-doc-scroll-right"/);
  assert.match(editorSurfaceSrc, /application\/calcite-mount-item/);
  assert.match(editorSurfaceSrc, /editor-zen-toggle-btn/);
  assert.match(editorSurfaceSrc, /useHorizontalWheelStrip/);
  assert.ok(editorSurfaceSrc.split(/\r?\n/).length <= 620, "EditorWorkbenchSurface.tsx must stay <= 620 lines");

  const dockShellSrc = readSrc("shell/useWorkbenchDockShell.ts");
  assert.match(dockShellSrc, /await client\.gitDiscard\(\{\s*path\s*\}\);\s*[\r\n]+\s*editorBufferStore\.notifyFilesChanged\(\[path\]\);/);
  assert.ok(dockShellSrc.split(/\r?\n/).length <= 760, "useWorkbenchDockShell.ts must stay <= 760 lines");
});

test("Round 2 Bug #7/#9/#10: blocked/interrupted labels, missingSink display names, Ctrl+S snapshot consistency, and bypass class cleanup", () => {
  // 1) Bug #7: blocked & interrupted localized in both zh-CN and en-US + badge tones
  assert.equal(formatRunStatus("blocked"), "受阻");
  assert.equal(formatRunStatus("interrupted"), "已中断");
  assert.equal(localizeRunStatus("blocked", "zh-CN"), "受阻");
  assert.equal(localizeRunStatus("interrupted", "zh-CN"), "已中断");
  assert.equal(localizeRunStatus("blocked", "en-US"), "Blocked");
  assert.equal(localizeRunStatus("interrupted", "en-US"), "Interrupted");
  assert.equal(runStatusBadgeTone("blocked"), "danger");
  assert.equal(runStatusBadgeTone("interrupted"), "warning");

  // 2) Bug #7: RunFailureBanner resolves missingSink internal UIDs to human-readable node display names
  const topo = {
    id: "g_r2",
    name: "Incident Triage",
    version: 2,
    nodes: {
      builtin_sink_artifact_9e6c00d9: {
        uid: "builtin_sink_artifact_9e6c00d9",
        primitive: "sink",
        prefabId: "builtin:sink-artifact",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "Incident Report Sink" },
      },
    },
    edges: {},
  } as unknown as Topology;
  assert.equal(resolveNodeDisplayName("builtin_sink_artifact_9e6c00d9", topo), "Incident Report Sink");
  assert.equal(resolveNodeDisplayName("unknown_uid_fallback", topo), "unknown_uid_fallback");

  const bannerSrc = readSrc("components/RunFailureBanner.tsx");
  assert.match(bannerSrc, /import\s*\{\s*resolveNodeDisplayName\s*\}\s*from\s*"\.\.\/lib\/ui-labels\.ts"/);
  assert.match(bannerSrc, /export function formatMissingSinkLabels\(/);
  assert.match(bannerSrc, /formatMissingSinkLabels\(runView\.acceptance\.missingSink,\s*topology\)/);
  assert.doesNotMatch(bannerSrc, /runView\.acceptance\.missingSink\.join\(/);

  // 3) Bug #9: App.tsx passes modal-opening snapshot callback (guarded to canvas route) to useWorkbenchModalsAndHotkeys & stays <= 760L
  const appSrc = readSrc("App.tsx");
  assert.match(appSrc, /handleCanvasSaveSnapshot = useStableCallback\(\(\) => setSnapshotModalOpen\(true\)\)/);
  assert.match(appSrc, /handleHotkeySaveSnapshot = useStableCallback\(async \(\): Promise<void> => \{ if \(serverTruth\.getSnapshot\(\)\.activeGraphId && tabs\.isCanvasRoute && !editorOpen\) handleCanvasSaveSnapshot\(\); \}\)/);
  assert.match(appSrc, /useWorkbenchModalsAndHotkeys\(\{[\s\S]*?isCanvasRoute:\s*tabs\.isCanvasRoute && !editorOpen[\s\S]*?saveSnapshot:\s*handleHotkeySaveSnapshot/);
  assert.ok(appSrc.split(/\r?\n/).length <= 760, "App.tsx must stay <= 760 lines");

  // 4) Bug #10: toggleBypassSelectedNodes strips both is-bypassed and is-muted cleanly
  const actionsSrc = readSrc("units/canvas/interaction/canvas-node-actions.ts");
  assert.doesNotMatch(actionsSrc, /\.replace\(\/\\bis-bypassed\\b\/g,\s*""\)/);
  const combinedStrips = actionsSrc.match(/\.replace\(\/\\b\(\?:is-bypassed\|is-muted\)\\b\/g,\s*""\)/g) ?? [];
  assert.ok(combinedStrips.length >= 4, "Both toggleBypassSelectedNodes and toggleMuteSelectedNodes must strip is-bypassed|is-muted on optimistic update and rollback");
});

test("Round 2 Features C & D: rich bundle-switch matchers (gt/gte/lt/lte/length_gte/json_truthy + blackboard) and EdgeInspectorView collapsible live peek", () => {
  // Feature C: NodeBundleAndWiringEditors exposes all 6 backend matchers + input/blackboard source toggle without native <select>
  const bundleSrc = readSrc("units/inspector/sections/NodeBundleAndWiringEditors.tsx");
  assert.doesNotMatch(bundleSrc, /<select[\s>]/i, "NodeBundleAndWiringEditors must not use native <select>");
  assert.doesNotMatch(bundleSrc, /\bas\s+any\b/, "NodeBundleAndWiringEditors must not use `as any`");
  for (const matcher of ["gt", "gte", "lt", "lte", "length_gte", "json_truthy"]) {
    assert.match(bundleSrc, new RegExp(`value:\\s*"${matcher}"`), `Missing bundle-switch matchType "${matcher}"`);
  }
  assert.match(bundleSrc, /data-testid=\{`inspector-bundle-rule-source-input-\$\{idx\}`\}/);
  assert.match(bundleSrc, /data-testid=\{`inspector-bundle-rule-source-blackboard-\$\{idx\}`\}/);
  assert.match(bundleSrc, /data-testid=\{`inspector-bundle-rule-bb-key-\$\{idx\}`\}/);
  assert.match(bundleSrc, /blackboardKey/);
  assert.match(bundleSrc, /export function switchRuleNeedsJsonField\(/);
  assert.match(bundleSrc, /export function switchRuleNeedsValue\(/);

  // Feature D: EdgeInspectorView embeds collapsible live upstream output peek backed by archive.list_entries
  const edgeSrc = readSrc("units/inspector/sections/EdgeInspectorView.tsx");
  assert.doesNotMatch(edgeSrc, /<select[\s>]/i, "EdgeInspectorView must not use native <select>");
  assert.doesNotMatch(edgeSrc, /\bas\s+any\b/, "EdgeInspectorView must not use `as any`");
  assert.match(edgeSrc, /"archive\.list_entries"/);
  assert.match(edgeSrc, /Array\.isArray\(res\)\s*\?\s*res\s*:\s*\(Array\.isArray\(res\?\.entries\)\s*\?\s*res\.entries\s*:\s*\[\]\)/);
  assert.match(edgeSrc, /data-testid="edge-inspector-peek-card"/);
  assert.match(edgeSrc, /data-testid="edge-inspector-peek-toggle"/);
  assert.match(edgeSrc, /data-testid="edge-inspector-peek-preview"/);
  assert.match(edgeSrc, /data-testid="edge-inspector-peek-copy"/);
  assert.match(edgeSrc, /上游输出窥视/);
  assert.match(edgeSrc, /Live Upstream Output/);
});
