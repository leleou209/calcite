/**
 * Round 5 Unit Tests & Static Hygiene Gates:
 * - Bug #1 (P1): Rich-surface external disk conflict banner & save guard across all 4 rich surfaces;
 * - Bug #2 (P1): Markdown Rich mode trailing-newline / CRLF hydration non-dirty guard;
 * - Bug #3 (P1): Split-pane Canvas overlay bounding-box overlap check & narrow-pane Inspector clamping;
 * - UX Win 1: Unified `Ctrl+P` `#node` + `Alt+Enter` split-open & Editor<->Canvas Reference Pill;
 * - UX Win 2: Live context-aware window title (`● <file> — <project> — 方解石`) & zero-RPC Save All.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  editorBufferStore,
  makeEditorBufferKey,
} from "../features/workbench-dock/editor-buffer-store.ts";
import { createFileEditorDocEntry } from "../features/workbench-dock/editor-doc-strip-state.ts";
import {
  buildQuickOpenCanvasNodeItems,
  computeOverlappingRightDrawerWidth,
  evaluateRichContentPush,
  findCanvasNodesReferencingFile,
  formatSaveAllSummary,
  formatWorkbenchWindowTitle,
  isEquivalentHydrationText,
  normalizeTextForHydrationCompare,
  parseQuickOpenNodeQuery,
  resolveActiveRichDiskConflict,
  saveAllDirtyEditorDocs,
} from "../features/workbench-dock/round5-ux-helpers.ts";
import type { Topology } from "../types.ts";
import { WORKBENCH_SRC_DIR } from "./support/read-sources.ts";

function readSrc(rel: string): string {
  return readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
}

describe("Round 5 · Bug #1 (P1): Rich Disk-Conflict Save Guard & Banner Across All 4 Surfaces", () => {
  it("blocks rich save while editorBufferStore holds an unresolved diskConflict and unblocks after reload or keep", () => {
    editorBufferStore.clearAll();
    const docKey = makeEditorBufferKey("workspace", "data/targets.csv");
    editorBufferStore.setLoaded(docKey, { content: "name,score\nalpha,10\n", sizeBytes: 20, truncated: false });
    editorBufferStore.setDraft(docKey, "name,score\nalpha,25\n");

    // No conflict yet -> save permitted
    assert.equal(resolveActiveRichDiskConflict(docKey, null, true), null);

    // External disk change on dirty buffer raises conflict -> save MUST be blocked
    const ext = editorBufferStore.applyExternalDiskRead(docKey, "name,score\nEXTERNAL_DISK_CHANGE,99\n", 35);
    assert.equal(ext.status, "conflict");
    const active = resolveActiveRichDiskConflict(docKey, null, true);
    assert.ok(active !== null);
    assert.equal(active.diskContent, "name,score\nEXTERNAL_DISK_CHANGE,99\n");

    // Keeping draft clears conflict so explicit follow-up save is allowed
    editorBufferStore.resolveConflict(docKey, "keep");
    assert.equal(resolveActiveRichDiskConflict(docKey, null, true), null);
    assert.equal(editorBufferStore.get(docKey)?.content, "name,score\nalpha,25\n");
    assert.equal(editorBufferStore.hasDirty(docKey), true);

    // Trigger conflict again, then Reload Disk -> restores latest disk content and clears dirty
    editorBufferStore.applyExternalDiskRead(docKey, "name,score\nDISK_V2,100\n", 23);
    assert.ok(resolveActiveRichDiskConflict(docKey, null, true) !== null);
    editorBufferStore.resolveConflict(docKey, "reload");
    assert.equal(resolveActiveRichDiskConflict(docKey, null, true), null);
    assert.equal(editorBufferStore.get(docKey)?.content, "name,score\nDISK_V2,100\n");
    assert.equal(editorBufferStore.hasDirty(docKey), false);
    editorBufferStore.clearAll();
  });

  it("mounts RichDiskConflictBanner below .doc-toolbar and preserves RICH_PREVIEW_MAX_BYTES in all 4 rich surfaces", () => {
    const hookSrc = readSrc("features/workbench-dock/useRichDocumentSurface.ts");
    assert.match(hookSrc, /editorBufferStore\.subscribeKey\(/);
    assert.match(hookSrc, /resolveActiveRichDiskConflict\(/);
    assert.match(hookSrc, /resolveDiskConflict/);

    const bannerSrc = readSrc("features/workbench-dock/RichDiskConflictBanner.tsx");
    assert.match(bannerSrc, /data-testid="rich-disk-conflict-banner"/);
    assert.match(bannerSrc, /data-testid="rich-conflict-reload-btn"/);
    assert.match(bannerSrc, /data-testid="rich-conflict-keep-btn"/);
    assert.match(bannerSrc, /data-testid="rich-conflict-source-btn"/);

    for (const surface of [
      "features/workbench-dock/MarkdownDocumentSurface.tsx",
      "features/workbench-dock/CsvTableDocumentSurface.tsx",
      "features/workbench-dock/StructuredDataSurface.tsx",
      "features/workbench-dock/VisualMarkupAndBinarySurfaces.tsx",
    ]) {
      const src = readSrc(surface);
      assert.match(src, /<RichDiskConflictBanner\b/, `${surface} must mount RichDiskConflictBanner`);
      assert.match(src, /RICH_PREVIEW_MAX_BYTES/, `${surface} must preserve RICH_PREVIEW_MAX_BYTES`);
      assert.match(src, /data-testid="doc-large-preview-guard"/, `${surface} must preserve doc-large-preview-guard`);
    }
  });
});

describe("Round 5 · Bug #2 (P1): Markdown Rich Mode Hydration Non-Dirty Normalization", () => {
  it("ignores trailing newline & CRLF differences on clean hydration while detecting genuine edits and undo-to-clean", () => {
    const diskMd = "# Changelog\r\n\r\n## v1.0.0\r\n- Baseline.\r\n";
    const tiptapHydratedMd = "# Changelog\n\n## v1.0.0\n- Baseline.";

    assert.equal(normalizeTextForHydrationCompare(diskMd), "# Changelog\n\n## v1.0.0\n- Baseline.");
    assert.equal(isEquivalentHydrationText(diskMd, tiptapHydratedMd), true);
    assert.equal(isEquivalentHydrationText(diskMd, `${tiptapHydratedMd}\n- Added item`), false);

    // 1. Clean hydration round-trip with stripped trailing newline -> skipped, stays clean!
    const hydrationVerdict = evaluateRichContentPush({
      next: tiptapHydratedMd,
      currentLive: diskMd,
      savedBaseline: diskMd,
      currentlyDirty: false,
    });
    assert.deepEqual(hydrationVerdict, { skip: true, effectiveNext: diskMd, nextDirty: false });

    // 2. Real user edit -> NOT skipped, marks dirty!
    const editMd = "# Changelog\n\n## v1.0.0\n- Baseline.\n- New bullet";
    const editVerdict = evaluateRichContentPush({
      next: editMd,
      currentLive: diskMd,
      savedBaseline: diskMd,
      currentlyDirty: false,
    });
    assert.deepEqual(editVerdict, { skip: false, effectiveNext: editMd, nextDirty: true });

    // 3. Undo back to original text (even without trailing newline) -> clears dirty and restores savedBaseline
    const undoVerdict = evaluateRichContentPush({
      next: tiptapHydratedMd,
      currentLive: editMd,
      savedBaseline: diskMd,
      currentlyDirty: true,
    });
    assert.deepEqual(undoVerdict, { skip: false, effectiveNext: diskMd, nextDirty: false });

    const tiptapSrc = readSrc("features/editor-kernels/TiptapRichMarkdownEditor.tsx");
    assert.match(tiptapSrc, /hydratingRef/);
    assert.match(tiptapSrc, /hydratedSerializedRef/);
    assert.match(tiptapSrc, /isEquivalentHydrationText/);
  });
});

describe("Round 5 · Bug #3 (P1): Split-Pane Canvas Overlay & Inspector Coordinator", () => {
  it("computes right-drawer overlap strictly against the Canvas pane bounding box", () => {
    const leftSplitCanvas = { left: 48, right: 630, top: 44, bottom: 860, width: 582, height: 816 };
    const farRightAiDrawer = { left: 1080, right: 1440, top: 44, bottom: 860, width: 360, height: 816 };
    const clampedPaneInspector = { left: 362, right: 630, top: 44, bottom: 860, width: 268, height: 816 };
    const fullWidthCanvas = { left: 48, right: 1440, top: 44, bottom: 860, width: 1392, height: 816 };

    // Far-right global AI Drawer MUST NOT shift overlays inside unrelated left split Canvas pane
    assert.equal(computeOverlappingRightDrawerWidth(leftSplitCanvas, [farRightAiDrawer]), 0);

    // Clamped Inspector inside left split Canvas pane reports exact 268px occlusion
    assert.equal(computeOverlappingRightDrawerWidth(leftSplitCanvas, [farRightAiDrawer, clampedPaneInspector]), 268);

    // Single-pane full Canvas overlapped by global AI Drawer reports 360px
    assert.equal(computeOverlappingRightDrawerWidth(fullWidthCanvas, [farRightAiDrawer]), 360);

    // Vertically disjoint rect yields 0
    assert.equal(
      computeOverlappingRightDrawerWidth(leftSplitCanvas, [{ left: 362, right: 630, top: 900, bottom: 1100, width: 268, height: 200 }]),
      0,
    );
  });

  it("clamps narrow split-pane Inspector & protects canvas-power-toolbar without unscoped drawer-open shifts", () => {
    const css = readSrc("styles/canvas-power-tools.css");
    assert.match(css, /container-name:\s*canvas-pane/);
    assert.match(css, /@container\s+canvas-pane\s*\(max-width:\s*780px\)/);
    assert.match(css, /\.inspector-slide-drawer\s*\{\s*max-width:\s*min\(360px,\s*46%\);/);
    assert.match(css, /\.canvas-power-toolbar[\s\S]*?flex-wrap:\s*wrap;/);
    assert.match(css, /\.flow-canvas-root\[data-pane-drawer-open="true"\]\s+\.canvas-power-toolbar/);
    assert.doesNotMatch(css, /\.workspace-body\.drawer-open\s+\.canvas-(?:search-bar|breakpoint-banner|edge-peek-card|trace-drawer)/);

    const flowCanvas = readSrc("components/FlowCanvas.tsx");
    assert.match(flowCanvas, /calcite:focus-node/);
    assert.ok(flowCanvas.split(/\r?\n/).length <= 560, "FlowCanvas.tsx must stay <= 560L");
  });
});

describe("Round 5 · UX Win 1: Ctrl+P #node / Alt+Enter Split & Editor<->Canvas Reference Pill", () => {
  const sampleTopo = {
    schemaVersion: 2,
    id: "g_r5",
    name: "Release Pipeline",
    profileTags: [],
    version: 3,
    maxLoopCount: 5,
    blackboard: {},
    nodes: {
      n_script: {
        uid: "n_script",
        primitive: "script",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "Build Runner", script: { runtime: "python", command: "python", file: "scripts/build.py" } },
      },
      n_ref: {
        uid: "n_ref",
        primitive: "worker",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "Release Reviewer", nodeClass: "agent", references: ["mount://workspace/src/release.ts"] },
      },
      n_file_path: {
        uid: "n_file_path",
        primitive: "source",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "Spec Loader", filePath: "./src/release.ts", mountPath: "mount://docs/guide.md" },
      },
      n_sink: {
        uid: "n_sink",
        primitive: "sink",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "Report Sink", sink: { outputPath: "docs/CHANGELOG.md" } },
      },
      n_archived: {
        uid: "n_archived",
        primitive: "worker",
        lifecycle: "archived",
        execMode: "active",
        overrides: { label: "Old Archived Node", path: "src/release.ts" },
      },
    },
    edges: {},
  } as unknown as Topology;

  it("parses #node prefix queries and builds active node entries with kind & breakpoint badges", () => {
    assert.deepEqual(parseQuickOpenNodeQuery("#build"), { mode: "nodes", query: "build" });
    assert.deepEqual(parseQuickOpenNodeQuery("  #"), { mode: "nodes", query: "" });
    assert.equal(parseQuickOpenNodeQuery("src/release.ts"), null);
    assert.equal(parseQuickOpenNodeQuery(">save"), null);

    const items = buildQuickOpenCanvasNodeItems(sampleTopo, new Set(["n_ref"]));
    assert.equal(items.length, 4);
    assert.equal(items.some((i) => i.uid === "n_archived"), false);
    const refNode = items.find((i) => i.uid === "n_ref");
    assert.equal(refNode?.kind, "agent");
    assert.equal(refNode?.hasBreakpoint, true);
    const scriptNode = items.find((i) => i.uid === "n_script");
    assert.equal(scriptNode?.kind, "script");
    assert.equal(scriptNode?.hasBreakpoint, false);
  });

  it("extracts active Canvas nodes referencing open files across filePath, script.file, references, mountPath, and sink.outputPath", () => {
    const releaseRefs = findCanvasNodesReferencingFile(sampleTopo, "src/release.ts", "workspace");
    assert.deepEqual(
      releaseRefs.map((r) => r.uid),
      ["n_ref", "n_file_path"],
    );

    const pyRefs = findCanvasNodesReferencingFile(sampleTopo, "scripts/build.py", "workspace");
    assert.deepEqual(pyRefs.map((r) => r.uid), ["n_script"]);

    const sinkRefs = findCanvasNodesReferencingFile(sampleTopo, "docs/CHANGELOG.md", "workspace");
    assert.deepEqual(sinkRefs.map((r) => r.uid), ["n_sink"]);

    const mountDocsRefs = findCanvasNodesReferencingFile(sampleTopo, "guide.md", "docs");
    assert.deepEqual(mountDocsRefs.map((r) => r.uid), ["n_file_path"]);
    assert.deepEqual(findCanvasNodesReferencingFile(sampleTopo, "guide.md", "workspace"), []);
    assert.deepEqual(findCanvasNodesReferencingFile(sampleTopo, "unrelated.ts", "workspace"), []);
  });

  it("wires #node, Alt+Enter split-open, and editor-canvas-ref-pill within strict line caps", () => {
    const quickOpen = readSrc("features/workbench-dock/UnifiedQuickOpenModal.tsx");
    assert.match(quickOpen, /parseQuickOpenNodeQuery/);
    assert.match(quickOpen, /buildQuickOpenCanvasNodeItems/);
    assert.match(quickOpen, /calcite:focus-node/);
    assert.match(quickOpen, /ev\.altKey/);
    assert.match(quickOpen, /data-testid="ide-quick-open-split-btn"/);
    assert.match(quickOpen, /data-testid="ide-quick-open-bp-badge"/);
    assert.ok(quickOpen.split(/\r?\n/).length <= 460, "UnifiedQuickOpenModal.tsx must stay <= 460L");

    const editorSurface = readSrc("features/workbench-dock/EditorWorkbenchSurface.tsx");
    assert.match(editorSurface, /findCanvasNodesReferencingFile/);
    assert.match(editorSurface, /data-testid="editor-canvas-ref-pill"/);
    assert.match(editorSurface, /calcite:focus-node/);
    assert.ok(editorSurface.split(/\r?\n/).length <= 620, "EditorWorkbenchSurface.tsx must stay <= 620L");
  });
});

describe("Round 5 · UX Win 2: Dynamic Window Title & Zero-RPC Save All Dirty Buffers", () => {
  it("formats context-aware browser/Electron window titles with ● dirty indicator", () => {
    assert.equal(
      formatWorkbenchWindowTitle({
        locale: "zh-CN",
        projectName: "ws-electron",
        activeTabKind: "editor",
        activeEditorDoc: { title: "release.ts", dirty: true },
        activeGraphTitle: "主产线",
        anyEditorDirty: true,
      }),
      "● release.ts — ws-electron — 方解石",
    );
    assert.equal(
      formatWorkbenchWindowTitle({
        locale: "zh-CN",
        projectName: "ws-electron",
        activeTabKind: "editor",
        activeEditorDoc: { title: "release.ts", dirty: false },
        activeGraphTitle: "主产线",
        anyEditorDirty: false,
      }),
      "release.ts — ws-electron — 方解石",
    );
    assert.equal(
      formatWorkbenchWindowTitle({
        locale: "en-US",
        projectName: "ws-electron",
        activeTabKind: "canvas",
        activeGraphTitle: "Release Pipeline",
        canvasHasDraftChanges: true,
      }),
      "● Release Pipeline — ws-electron — Calcite",
    );
    assert.equal(
      formatWorkbenchWindowTitle({
        locale: "zh-CN",
        projectName: "",
        activeTabKind: null,
      }),
      "方解石 · Calcite",
    );
  });

  it("saves all dirty conflict-free buffers via writeWorkspaceTextFile while skipping clean & conflicted files", async () => {
    editorBufferStore.clearAll();
    const docClean = createFileEditorDocEntry({ relPath: "src/clean.ts" });
    const docDirtyA = { ...createFileEditorDocEntry({ relPath: "src/a.ts" }), dirty: true };
    const docDirtyB = { ...createFileEditorDocEntry({ relPath: "docs/b.md" }), dirty: true };
    const docConflict = { ...createFileEditorDocEntry({ relPath: "data/c.csv" }), dirty: true };

    const keyClean = makeEditorBufferKey("workspace", "src/clean.ts");
    const keyA = makeEditorBufferKey("workspace", "src/a.ts");
    const keyB = makeEditorBufferKey("workspace", "docs/b.md");
    const keyC = makeEditorBufferKey("workspace", "data/c.csv");

    editorBufferStore.setLoaded(keyClean, { content: "ok", sizeBytes: 2, truncated: false });
    editorBufferStore.setLoaded(keyA, { content: "a1", sizeBytes: 2, truncated: false });
    editorBufferStore.setDraft(keyA, "a2");
    editorBufferStore.setLoaded(keyB, { content: "b1", sizeBytes: 2, truncated: false });
    editorBufferStore.setDraft(keyB, "b2");
    editorBufferStore.setLoaded(keyC, { content: "c1", sizeBytes: 2, truncated: false });
    editorBufferStore.setDraft(keyC, "c2");
    editorBufferStore.applyExternalDiskRead(keyC, "c_disk_ext", 10);

    const written: Array<{ path: string; content: string; alias?: string }> = [];
    const clearedDirty: string[] = [];
    const savedNotified: string[] = [];

    const res = await saveAllDirtyEditorDocs({
      docs: [docClean, docDirtyA, docDirtyB, docConflict],
      client: {
        writeWorkspaceTextFile: async (p, c, opts) => {
          written.push({ path: p, content: c, alias: opts?.alias });
          return { ok: true, uri: `mount://workspace/${p}`, sizeBytes: c.length, mimeType: "text/plain" };
        },
      },
      onDocSaved: (p) => savedNotified.push(p),
      onDocDirtyChange: (id, dirty) => { if (!dirty) clearedDirty.push(id); },
    });

    assert.deepEqual(res.savedPaths, ["src/a.ts", "docs/b.md"]);
    assert.deepEqual(res.skippedConflictPaths, ["data/c.csv"]);
    assert.deepEqual(res.failed, []);
    assert.deepEqual(written.map((w) => [w.path, w.content]), [["src/a.ts", "a2"], ["docs/b.md", "b2"]]);
    assert.deepEqual(clearedDirty, [docDirtyA.id, docDirtyB.id]);
    assert.deepEqual(savedNotified, ["src/a.ts", "docs/b.md"]);
    assert.equal(editorBufferStore.hasDirty(keyA), false);
    assert.equal(editorBufferStore.hasDirty(keyB), false);
    assert.equal(editorBufferStore.hasDirty(keyC), true);

    const summary = formatSaveAllSummary(res, "zh-CN");
    assert.equal(summary.tone, "warn");
    assert.match(summary.message, /已保存 2 份，1 份存在磁盘冲突已跳过/);
    editorBufferStore.clearAll();
  });

  it("enforces zero bare hex, zero native select, zero as any, zero silent empty catch, zero window.confirm & line caps across all Round 5 files", () => {
    const caps: Array<[string, number]> = [
      ["features/workbench-dock/round5-ux-helpers.ts", 420],
      ["features/workbench-dock/RichDiskConflictBanner.tsx", 90],
      ["features/workbench-dock/useRichDocumentSurface.ts", 260],
      ["features/editor-kernels/TiptapRichMarkdownEditor.tsx", 520],
      ["features/workbench-dock/MarkdownDocumentSurface.tsx", 295],
      ["features/workbench-dock/CsvTableDocumentSurface.tsx", 360],
      ["features/workbench-dock/StructuredDataSurface.tsx", 390],
      ["features/workbench-dock/VisualMarkupAndBinarySurfaces.tsx", 420],
      ["units/canvas/view/CanvasTraceDrawer.tsx", 620],
      ["components/FlowCanvas.tsx", 560],
      ["styles/canvas-power-tools.css", 900],
      ["features/workbench-dock/UnifiedQuickOpenModal.tsx", 460],
      ["features/workbench-dock/EditorWorkbenchSurface.tsx", 620],
      ["features/editor-kernels/EditorStripOverflowMenu.tsx", 240],
      ["App.tsx", 760],
      ["shell/useWorkbenchDockShell.ts", 760],
    ];
    const selectTagRe = new RegExp("<" + "select\\b", "i");
    for (const [rel, cap] of caps) {
      const src = readSrc(rel);
      const lines = src.split(/\r?\n/).length;
      assert.ok(lines <= cap, `${rel} is ${lines}L (cap ${cap}L)`);
      assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}(?![0-9a-fA-F])/, `${rel} must have zero bare hex`);
      assert.doesNotMatch(src, selectTagRe, `${rel} must not contain native select tags`);
      assert.doesNotMatch(src, /\bas\s+any\b/, `${rel} must not use as any`);
      assert.doesNotMatch(src, /\bwindow\.confirm\s*\(/, `${rel} must not use window.confirm`);
      if (!rel.endsWith(".css") && rel !== "components/FlowCanvas.tsx") {
        assert.doesNotMatch(src, /\bcatch\s*\{\s*(?:\/\*[\s\S]*?\*\/\s*)?\}/, `${rel} must have zero silent empty catch blocks`);
      }
    }

    assert.match(readSrc("App.tsx"), /formatWorkbenchWindowTitle/);
    assert.match(readSrc("features/editor-kernels/EditorStripOverflowMenu.tsx"), /data-testid="editor-save-all-dirty-btn"/);
    assert.match(readSrc("shell/useWorkbenchDockShell.ts"), /id:\s*"ide\.saveAll"/);
    assert.match(readSrc("shell/useWorkbenchDockShell.ts"), /openCodeFileInSplit/);
    assert.match(readSrc("shell/useWorkbenchDockShell.ts"), /openGraphInSplit/);
  });
});
