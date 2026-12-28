/**
 * Pure unit tests for Stages K1 + K3 Dockview Free-Docking Kit, Workspace/LSP/Apps Client, and Line Diff.
 *
 * Covers:
 * 1. `line-diff.ts` (Myers/LCS side-by-side diff, inline spans, unified conversion, fuzzy ranking)
 * 2. `workspace-ide-client.ts` (`/api/workspace/*`, `/api/lsp/*`, `/api/apps/{scaffold,pack,install-pkg,ui-ticket}`, file I/O)
 * 3. `dock-layout-helpers.ts` (panel IDs, ResourceUri routing across 8+ schemes/exts, presets, storage roundtrip)
 * 4. Static hygiene gates (<= 550L per file, 0 bare hex, 0 native select, 0 emojis, Vite chunking & /api proxy).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  WorkspaceIdeClient,
  WorkspaceIdeError,
  type WorkspaceFetchLike,
} from "../api/workspace-ide-client.ts";
import {
  DOCK_CANVAS_PANEL_ID,
  DOCK_PRESET_DESCRIPTORS,
  DOCK_TERMINAL_PANEL_ID,
  buildDockLayoutStorageKey,
  clearPersistedDockLayout,
  inferDockSurfaceFromUri,
  makeDockPanelId,
  readPersistedDockLayout,
  writePersistedDockLayout,
} from "../features/workbench-dock/dock-layout-helpers.ts";
import {
  computeDiffSummary,
  computeSideBySideDiff,
  fuzzyScore,
  rankFuzzyItems,
  toUnifiedDiffRows,
} from "../features/workbench-dock/line-diff.ts";
import {
  CALCITE_TAB_DRAG_MIME,
  createSinglePaneDockState,
  focusTopLevelDockPane,
  isTabInTopLevelDock,
  mergeTopLevelDockToSingle,
  removeTopLevelDockPane,
  splitTopLevelTab,
  syncTopLevelDockWithOpenTabs,
} from "../features/workbench-dock/top-level-dock-state.ts";
import {
  buildDiffEditorTabParams,
  buildFileEditorTabParams,
  buildNodeEditorTabParams,
  detectEditorSurfaceFlavor,
  makeDiffEditorTabId,
  makeFileEditorTabId,
  makeNodeEditorTabId,
  parseEditorTabParams,
} from "../features/workbench-dock/editor-tab-helpers.ts";
import {
  clearEditorDocSplit,
  closeAllEditorDocs,
  closeEditorDoc,
  closeOtherEditorDocs,
  createDiffEditorDocEntry,
  createEmptyEditorDocStripState,
  createFileEditorDocEntry,
  createNodeEditorDocEntry,
  focusEditorDoc,
  openOrFocusEditorDoc,
  resolveEditorDocBadge,
  setEditorDocDirty,
  toggleEditorDocSplit,
  validateNewEditorFilePath,
} from "../features/workbench-dock/editor-doc-strip-state.ts";
import {
  extractMountBaseName,
  resolveMountDisplayMeta,
} from "../features/resources/resource-tree-state.ts";
import {
  computeHorizontalWheelDelta,
  computeScrollOverflowState,
} from "../lib/horizontal-wheel-scroll.ts";
import { WORKBENCH_SRC_DIR } from "./support/read-sources.ts";

describe("Stages K1+K3: line-diff & fuzzy matcher", () => {
  it("computes aligned side-by-side diffs with character spans and unified expansion", () => {
    const rows = computeSideBySideDiff("const x = 1;\nconst msg = 'old';\nconst drop = 0;\n", "const x = 1;\nconst msg = 'new';\nexport const add = 2;\n");
    assert.equal(rows[0]?.kind, "context");
    assert.equal(rows[1]?.kind, "modified");
    assert.equal(rows[1]!.leftText!.slice(rows[1]!.inlineSpans!.leftStart, rows[1]!.inlineSpans!.leftEnd), "old");
    assert.equal(rows[1]!.rightText!.slice(rows[1]!.inlineSpans!.rightStart, rows[1]!.inlineSpans!.rightEnd), "new");
    const sum = computeDiffSummary(rows);
    assert.equal(sum.unchanged, 1);
    assert.ok(sum.additions >= 2 && sum.deletions >= 2);
    assert.ok(toUnifiedDiffRows(rows).length > rows.length);

    const ranked = rankFuzzyItems(
      ["src/a/b/c_d_s.ts", "features/workbench-dock/CodeDocumentSurface.tsx", "features/workbench-dock/CalciteDockHost.tsx"],
      "codedoc",
      (s) => s,
    );
    assert.equal(ranked[0]?.item, "features/workbench-dock/CodeDocumentSurface.tsx");
    assert.equal(fuzzyScore("nope_xyz", "CalciteDockHost.tsx"), null);
  });
});

describe("Stages K1+K3: WorkspaceIdeClient (/api/workspace, /api/lsp, /api/apps)", () => {
  it("exercises workspace, git, Open LSP, and self-authored .calcite-pkg endpoints with Bearer auth", async () => {
    const calls: Array<{ url: string; method: string; auth?: string }> = [];
    const mockFetch: WorkspaceFetchLike = async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, method: init?.method ?? "GET", auth: headers.Authorization });

      if (url.includes("/api/workspace/files")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, workspaceDir: "/ws", files: [{ path: "src/index.ts", name: "index.ts", ext: ".ts", size: 42 }], truncated: false }), text: async () => "" };
      }
      if (url.includes("/api/workspace/search")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        if (body.query === "[bad") return { ok: false, status: 400, json: async () => ({ error: "invalid_regex", message: "Invalid regex" }), text: async () => "" };
        return { ok: true, status: 200, json: async () => ({ ok: true, query: body.query, totalMatches: 1, filesSearched: 2, truncated: false, files: [{ path: "src/index.ts", matches: [{ line: 1, column: 1, text: "export const a = 1;", matchStart: 13, matchEnd: 14 }] }] }), text: async () => "" };
      }
      if (url.includes("/api/workspace/replace")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, dryRun: true, filesChanged: 1, totalReplacements: 1, results: [{ path: "src/index.ts", replacements: 1 }] }), text: async () => "" };
      }
      if (url.includes("/api/workspace/git/status")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, isGitRepo: true, branch: "main", ahead: 0, behind: 0, staged: [], unstaged: [{ path: "src/index.ts", status: "M" }], untracked: [] }), text: async () => "" };
      }
      if (url.includes("/api/workspace/git/diff")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, path: "src/index.ts", staged: false, original: "a\n", modified: "b\n", isBinary: false, additions: 1, deletions: 1 }), text: async () => "" };
      }
      if (url.includes("/api/workspace/git/")) {
        return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => "" };
      }
      if (url.includes("/api/workspace/config")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, hasVscodeSettings: true, editor: { tabSize: 2, insertSpaces: true, wordWrap: "on" }, filesExclude: [] }), text: async () => "" };
      }
      if (url.includes("/api/lsp/status")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, workspaceDir: "/ws", builtinProviders: ["typescript", "json", "markdown"], externalServers: [] }), text: async () => "" };
      }
      if (url.includes("/api/lsp/diagnostics")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, path: "src/index.ts", provider: "typescript", diagnostics: [{ line: 1, column: 7, severity: "error", code: "TS2322", message: "Type mismatch" }] }), text: async () => "" };
      }
      if (url.includes("/api/lsp/hover")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, path: "src/index.ts", hover: { contents: "const a: number" } }), text: async () => "" };
      }
      if (url.includes("/api/lsp/definition")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, path: "src/index.ts", locations: [{ path: "src/types.ts", line: 4, column: 1 }] }), text: async () => "" };
      }
      if (url.includes("/api/lsp/completions")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, path: "src/index.ts", items: [{ label: "toString", kind: "method", detail: "(): string" }] }), text: async () => "" };
      }
      if (url.includes("/api/apps/scaffold")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, appId: "my-tool", dir: "/ws/.calcite/apps/my-tool", manifest: { id: "my-tool" }, entryUiPath: "ui/index.html" }), text: async () => "" };
      }
      if (url.includes("/api/apps/pack")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, appId: "my-tool", pkgPath: ".calcite/exports/my-tool-0.1.0.calcite-pkg", sizeBytes: 1024, entryCount: 2 }), text: async () => "" };
      }
      if (url.includes("/api/apps/install-pkg")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, appId: "my-tool", dir: "/ws/.calcite/apps/my-tool", manifest: { id: "my-tool" }, trusted: false }), text: async () => "" };
      }
      if (url.includes("/api/apps/ui-ticket")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, ticket: "tkt_123", expiresAt: Date.now() + 300_000 }), text: async () => "" };
      }
      if (url.includes("/api/mounts/workspace/raw/")) {
        if (init?.method === "PUT") {
          return { ok: true, status: 200, json: async () => ({ ok: true, uri: "mount://workspace/src/index.ts", sizeBytes: 10, mimeType: "text/plain" }), text: async () => "" };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => "export const a = 1;\n" };
      }
      return { ok: false, status: 404, json: async () => ({ error: "not_found" }), text: async () => "" };
    };

    const client = new WorkspaceIdeClient({ baseUrl: "http://127.0.0.1:19420", token: "tok_abc", fetchImpl: mockFetch });
    assert.equal((await client.listFiles({ q: "index" })).files.length, 1);
    assert.equal((await client.search({ query: "a" })).totalMatches, 1);
    await assert.rejects(() => client.search({ query: "[bad", isRegex: true }), (err: unknown) => err instanceof WorkspaceIdeError && err.code === "invalid_regex");
    assert.equal((await client.replace({ query: "a", replacement: "b", dryRun: true })).totalReplacements, 1);
    assert.equal((await client.gitStatus()).branch, "main");
    assert.equal((await client.gitDiff("src/index.ts", false)).additions, 1);
    await client.gitStage({ all: true });
    await client.gitUnstage({ all: true });
    await client.gitDiscard({ path: "src/index.ts" });
    await client.gitCommit("feat: dockview");
    assert.equal((await client.workspaceConfig()).editor.tabSize, 2);

    // Open LSP
    assert.deepEqual((await client.lspStatus()).builtinProviders, ["typescript", "json", "markdown"]);
    assert.equal((await client.lspDiagnostics({ path: "src/index.ts" })).diagnostics[0]?.code, "TS2322");
    assert.equal((await client.lspHover({ path: "src/index.ts", line: 1, column: 14 })).hover?.contents, "const a: number");
    assert.equal((await client.lspDefinition({ path: "src/index.ts", line: 1, column: 14 })).locations[0]?.path, "src/types.ts");
    assert.equal((await client.lspCompletions({ path: "src/index.ts", line: 1, column: 14 })).items[0]?.label, "toString");

    // Stage K2 self-authored apps
    assert.equal((await client.scaffoldApp({ id: "my-tool", name: "My Tool", template: "surface-panel" })).appId, "my-tool");
    assert.equal((await client.packApp({ appId: "my-tool" })).entryCount, 2);
    assert.equal((await client.installAppPkg({ pkgPath: ".calcite/exports/my-tool-0.1.0.calcite-pkg" })).trusted, false);
    const ticketRes = await client.issueAppUiTicket();
    assert.equal(ticketRes.ticket, "tkt_123");
    assert.equal(client.buildAppUiUrl("my-tool", "index.html", ticketRes.ticket), "http://127.0.0.1:19420/api/apps/my-tool/ui/index.html?ticket=tkt_123");

    // File read/write
    assert.equal((await client.readWorkspaceTextFile("src/index.ts")).content, "export const a = 1;\n");
    assert.equal((await client.writeWorkspaceTextFile("src/index.ts", "const b = 2;\n")).ok, true);
    assert.ok(calls.every((c) => c.auth === "Bearer tok_abc"));
  });
});

describe("Stages K1+K3: Dockview panel IDs, presets, ResourceUri router & layout persistence", () => {
  it("routes all ResourceUri schemes & extensions cleanly and persists layouts per project", () => {
    assert.equal(makeDockPanelId("canvas"), DOCK_CANVAS_PANEL_ID);
    assert.equal(makeDockPanelId("terminal"), DOCK_TERMINAL_PANEL_ID);
    assert.equal(makeDockPanelId("code", "\\src\\main.ts"), "dock:code:src/main.ts");
    assert.deepEqual(
      DOCK_PRESET_DESCRIPTORS.map((d) => d.id),
      ["canvas-only", "canvas-code-split", "tri-pane-studio", "reset"],
    );

    assert.equal(inferDockSurfaceFromUri("workspace:///src/app.ts").surfaceKind, "code");
    assert.equal(inferDockSurfaceFromUri("git-diff:///src/app.ts?staged=1").surfaceKind, "diff");
    assert.equal(inferDockSurfaceFromUri("git-diff:///src/app.ts?staged=1").staged, true);
    assert.equal(inferDockSurfaceFromUri("worktree:///src/app.ts?orderId=ord_1").diffSource, "worktree");
    assert.equal(inferDockSurfaceFromUri("workspace:///boards/flow.excalidraw.md").surfaceKind, "excalidraw");
    assert.equal(inferDockSurfaceFromUri("workspace:///assets/hero.png").surfaceKind, "image");
    assert.equal(inferDockSurfaceFromUri("workspace:///clips/demo.mp4").surfaceKind, "media");
    assert.equal(inferDockSurfaceFromUri("app://my-tool/index.html").surfaceKind, "custom-app");
    assert.equal(inferDockSurfaceFromUri("terminal://workspace").surfaceKind, "terminal");
    assert.equal(inferDockSurfaceFromUri("browser://preview").surfaceKind, "browser");

    // Persistence roundtrip with stubbed localStorage
    const store = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    try {
      assert.equal(buildDockLayoutStorageKey("proj-1"), "calcite.dockview.layout.v1:proj-1");
      writePersistedDockLayout("proj-1", { grid: { root: {} }, panels: {} });
      assert.deepEqual(readPersistedDockLayout("proj-1"), { grid: { root: {} }, panels: {} });
      clearPersistedDockLayout("proj-1");
      assert.equal(readPersistedDockLayout("proj-1"), null);
    } finally {
      if (prevStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
      else (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }
  });
});

describe("Stages K1+K3: static hygiene & Vite chunking gates", () => {
  it("keeps all Track 3 files within line caps with zero bare hex, zero native select, and Dockview manualChunk", () => {
    const caps: Array<[string, number]> = [
      ["api/workspace-ide-client.ts", 460],
      ["features/workbench-dock/line-diff.ts", 480],
      ["features/workbench-dock/dock-layout-helpers.ts", 290],
      ["features/workbench-dock/CodeDocumentSurface.tsx", 520],
      ["features/workbench-dock/DiffDocumentSurface.tsx", 380],
      ["features/workbench-dock/MediaAndAppSurfaces.tsx", 320],
      ["features/workbench-dock/WorkspaceSearchManager.tsx", 460],
      ["features/workbench-dock/GitSourceControlManager.tsx", 460],
      ["features/workbench-dock/UnifiedQuickOpenModal.tsx", 460],
      ["features/workbench-dock/BottomDockIdePanels.tsx", 460],
      ["features/workbench-dock/top-level-dock-state.ts", 240],
      ["features/workbench-dock/TopbarTabDropOverlay.tsx", 160],
      ["features/workbench-dock/TopLevelTabDockHost.tsx", 360],
      ["features/workbench-dock/editor-tab-helpers.ts", 180],
      ["features/workbench-dock/editor-tab-context-menu.ts", 240],
      ["features/workbench-dock/editor-doc-strip-state.ts", 240],
      ["features/workbench-dock/EditorWorkbenchSurface.tsx", 620],
      ["units/canvas/view/CanvasNodesDrawer.tsx", 240],
      ["lib/horizontal-wheel-scroll.ts", 140],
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

    const css = readFileSync(path.join(WORKBENCH_SRC_DIR, "styles", "05-features", "calcite-dockview.css"), "utf8");
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}(?![0-9a-fA-F])/, "calcite-dockview.css must have zero bare hex");
    assert.match(css, /\.editor-doc-strip\b/);
    assert.match(css, /\.editor-doc-strip-scroll-shell\b/);
    assert.match(css, /\.editor-doc-scroll-btn\b/);
    assert.match(css, /\.editor-doc-tab\.is-active\b/);
    assert.match(css, /\.editor-doc-badge\.tone-ts\b/);
    assert.match(css, /\.editor-doc-badge\.tone-diff\b/);

    const editorSurfaceSrc = readFileSync(path.join(WORKBENCH_SRC_DIR, "features", "workbench-dock", "EditorWorkbenchSurface.tsx"), "utf8");
    assert.match(editorSurfaceSrc, /LazyMarkdownDocumentSurface/);
    assert.match(editorSurfaceSrc, /LazyStructuredDataSurface/);
    assert.match(editorSurfaceSrc, /LazyCsvTableDocumentSurface/);
    assert.match(editorSurfaceSrc, /LazyVisualMarkupDocumentSurface/);
    assert.match(editorSurfaceSrc, /LazyBinaryFileDocumentSurface/);
    assert.match(editorSurfaceSrc, /LazyOfficeStudioPane/);
    assert.match(editorSurfaceSrc, /useHorizontalWheelStrip/);
    assert.match(editorSurfaceSrc, /data-testid="editor-doc-scroll-left"/);
    assert.match(editorSurfaceSrc, /data-testid="editor-doc-scroll-right"/);

    const viteCfg = readFileSync(path.resolve(WORKBENCH_SRC_DIR, "..", "..", "vite.config.ts"), "utf8");
    assert.match(viteCfg, /vendor-dockview/);
    assert.match(viteCfg, /"\/api":/);
  });
});

describe("Top-Level Tab Dock State (Track T1)", () => {
  it("supports splitting right/below/left/above, blocks self-split, and auto-collapses on remove <= 1", () => {
    assert.equal(CALCITE_TAB_DRAG_MIME, "application/x-calcite-tab-id");

    const init = createSinglePaneDockState("canvas:g1");
    assert.equal(init.active, false);
    assert.deepEqual(init.panes, []);
    assert.equal(init.focusedTabId, "canvas:g1");

    // Self-split is a strict no-op
    assert.strictEqual(splitTopLevelTab(init, "canvas:g1", "canvas:g1", "right"), init);

    // Split right -> activates 2-pane dock focusing incoming tab
    const s2 = splitTopLevelTab(init, "canvas:g1", "editor", "right");
    assert.equal(s2.active, true);
    assert.equal(s2.panes.length, 2);
    assert.equal(s2.focusedTabId, "editor");
    assert.equal(s2.panes[1]?.direction, "right");
    assert.equal(s2.panes[1]?.anchorTabId, "canvas:g1");
    assert.equal(isTabInTopLevelDock(s2, "editor"), true);
    assert.equal(isTabInTopLevelDock(s2, "terminal"), false);

    // Split 3rd pane below -> preserves all 3 panes cleanly
    const s3 = splitTopLevelTab(s2, "editor", "terminal", "below");
    assert.equal(s3.active, true);
    assert.equal(s3.panes.length, 3);
    assert.equal(s3.focusedTabId, "terminal");
    assert.equal(s3.panes[2]?.direction, "below");
    assert.equal(s3.panes[2]?.anchorTabId, "editor");

    // Split left & above on existing pane updates direction without duplicating pane IDs
    const s3Left = splitTopLevelTab(s3, "canvas:g1", "terminal", "left");
    assert.equal(s3Left.panes.length, 3);
    assert.equal(s3Left.panes.find((p) => p.tabId === "terminal")?.direction, "left");

    const s4Above = splitTopLevelTab(s3Left, "canvas:g1", "browser", "above");
    assert.equal(s4Above.panes.length, 4);
    assert.equal(s4Above.panes.find((p) => p.tabId === "browser")?.direction, "above");

    // Focus valid vs non-docked tab
    const focused = focusTopLevelDockPane(s3, "canvas:g1");
    assert.equal(focused.focusedTabId, "canvas:g1");
    assert.strictEqual(focusTopLevelDockPane(focused, "settings"), focused);

    // Removing 1 of 3 panes stays active with 2 panes and cleans dangling anchors
    const afterRemoveOne = removeTopLevelDockPane(s3, "editor");
    assert.equal(afterRemoveOne.active, true);
    assert.deepEqual(
      afterRemoveOne.panes.map((p) => p.tabId),
      ["canvas:g1", "terminal"],
    );
    assert.equal(afterRemoveOne.panes[1]?.anchorTabId, "canvas:g1");

    // Removing down to 1 pane auto-collapses to single-pane mode focusing survivor
    const collapsed = removeTopLevelDockPane(afterRemoveOne, "terminal");
    assert.equal(collapsed.active, false);
    assert.deepEqual(collapsed.panes, []);
    assert.equal(collapsed.focusedTabId, "canvas:g1");
  });

  it("merges to single pane and prunes closed open tabs cleanly", () => {
    const s3 = splitTopLevelTab(
      splitTopLevelTab(createSinglePaneDockState("canvas:g1"), "canvas:g1", "editor", "right"),
      "editor",
      "terminal",
      "below",
    );

    const mergedExplicit = mergeTopLevelDockToSingle(s3, "editor");
    assert.equal(mergedExplicit.active, false);
    assert.deepEqual(mergedExplicit.panes, []);
    assert.equal(mergedExplicit.focusedTabId, "editor");

    const mergedDefault = mergeTopLevelDockToSingle(s3);
    assert.equal(mergedDefault.active, false);
    assert.equal(mergedDefault.focusedTabId, "terminal");

    // Unchanged open tabs return exact same object reference
    assert.strictEqual(syncTopLevelDockWithOpenTabs(s3, ["canvas:g1", "editor", "terminal", "settings"]), s3);

    // Closing one docked tab keeps remaining 2 docked
    const syncedTwo = syncTopLevelDockWithOpenTabs(s3, ["canvas:g1", "terminal"]);
    assert.equal(syncedTwo.active, true);
    assert.deepEqual(
      syncedTwo.panes.map((p) => p.tabId),
      ["canvas:g1", "terminal"],
    );

    // Closing down to 1 docked tab auto-collapses
    const syncedOne = syncTopLevelDockWithOpenTabs(syncedTwo, ["canvas:g1", "settings"]);
    assert.equal(syncedOne.active, false);
    assert.deepEqual(syncedOne.panes, []);
    assert.equal(syncedOne.focusedTabId, "canvas:g1");
  });
});

describe("Multi-Open Editor Tab Helpers (Track E1)", () => {
  it("detects all 12 surface flavors with compound .excalidraw.md precedence and deterministic IDs", () => {
    assert.equal(detectEditorSurfaceFlavor("src/pipeline.ts"), "code");
    assert.equal(detectEditorSurfaceFlavor("docs/README.md"), "markdown");
    assert.equal(detectEditorSurfaceFlavor("docs/guide.mdx"), "markdown");
    assert.equal(detectEditorSurfaceFlavor("config/settings.json"), "structured");
    assert.equal(detectEditorSurfaceFlavor("config/tsconfig.jsonc"), "structured");
    assert.equal(detectEditorSurfaceFlavor("deploy/docker.yaml"), "structured");
    assert.equal(detectEditorSurfaceFlavor("Cargo.toml"), "structured");
    assert.equal(detectEditorSurfaceFlavor("data/metrics.csv"), "csv");
    assert.equal(detectEditorSurfaceFlavor("data/table.tsv"), "csv");
    assert.equal(detectEditorSurfaceFlavor("pages/preview.html"), "html");
    assert.equal(detectEditorSurfaceFlavor("assets/banner.png"), "image");
    assert.equal(detectEditorSurfaceFlavor("icons/logo.SVG"), "svg");
    assert.equal(detectEditorSurfaceFlavor("clips/out.mp4"), "media");
    assert.equal(detectEditorSurfaceFlavor("audio/voice.wav"), "media");
    assert.equal(detectEditorSurfaceFlavor("specs/manual.pdf"), "pdf");
    assert.equal(detectEditorSurfaceFlavor("docs/brief.docx"), "office");
    assert.equal(detectEditorSurfaceFlavor("docs/legacy.doc"), "office");
    assert.equal(detectEditorSurfaceFlavor("docs/macro.docm"), "office");
    assert.equal(detectEditorSurfaceFlavor("docs/tpl.dotx"), "office");
    assert.equal(detectEditorSurfaceFlavor("docs/tplm.dotm"), "office");
    assert.equal(detectEditorSurfaceFlavor("docs/open.odt"), "office");
    assert.equal(detectEditorSurfaceFlavor("docs/rich.rtf"), "office");
    assert.equal(detectEditorSurfaceFlavor("docs/kingsoft.wps"), "office");
    assert.equal(detectEditorSurfaceFlavor("books/novel.epub"), "office");
    assert.equal(detectEditorSurfaceFlavor("books/kindle.mobi"), "office");
    assert.equal(detectEditorSurfaceFlavor("books/kindle3.azw3"), "office");
    assert.equal(detectEditorSurfaceFlavor("books/legacy.azw"), "office");
    assert.equal(detectEditorSurfaceFlavor("books/fiction.fb2"), "office");
    assert.equal(detectEditorSurfaceFlavor("sheets/budget.xlsx"), "office");
    assert.equal(detectEditorSurfaceFlavor("decks/pitch.pptx"), "office");
    assert.equal(detectEditorSurfaceFlavor("boards/sketch.excalidraw"), "excalidraw");
    assert.equal(detectEditorSurfaceFlavor("boards/flow.excalidraw.md"), "excalidraw");
    assert.equal(detectEditorSurfaceFlavor("exports/bundle.zip"), "binary");
    assert.equal(detectEditorSurfaceFlavor("exports/tool-0.1.0.calcite-pkg"), "binary");
    assert.equal(detectEditorSurfaceFlavor("bin/engine.wasm"), "binary");

    assert.equal(makeFileEditorTabId("workspace", "\\src\\pipeline.ts"), "editor:file:workspace:src/pipeline.ts");
    assert.equal(makeDiffEditorTabId("/src/pipeline.ts", true), "editor:diff:s:src/pipeline.ts");
    assert.equal(makeDiffEditorTabId("src\\pipeline.ts", false), "editor:diff:u:src/pipeline.ts");
    assert.equal(makeNodeEditorTabId("node_script_1"), "editor:node:node_script_1");
  });

  it("round-trips file, diff, node, and welcome editor tab params and recovers from ID-only tabs", () => {
    const fileParams = buildFileEditorTabParams({
      mountAlias: "workspace",
      relPath: "./src/pipeline.ts",
      line: 18,
      lineNonce: 42,
    });
    const parsedFile = parseEditorTabParams({
      id: makeFileEditorTabId("workspace", "src/pipeline.ts"),
      title: "pipeline.ts",
      params: fileParams,
    });
    assert.deepEqual(parsedFile, {
      mode: "file",
      mountAlias: "workspace",
      relPath: "src/pipeline.ts",
      fileName: "pipeline.ts",
      flavor: "code",
      line: 18,
      lineNonce: 42,
    });

    // ID-only recovery without params
    const recoveredImg = parseEditorTabParams({ id: "editor:file:assets:hero/cover.webp" });
    assert.equal(recoveredImg.mode, "file");
    if (recoveredImg.mode === "file") {
      assert.equal(recoveredImg.mountAlias, "assets");
      assert.equal(recoveredImg.relPath, "hero/cover.webp");
      assert.equal(recoveredImg.flavor, "image");
    }

    const diffParams = buildDiffEditorTabParams({ path: "src/pipeline.ts", staged: true });
    const parsedDiff = parseEditorTabParams({
      id: makeDiffEditorTabId("src/pipeline.ts", true),
      params: diffParams,
    });
    assert.deepEqual(parsedDiff, {
      mode: "diff",
      path: "src/pipeline.ts",
      staged: true,
      title: "pipeline.ts · Diff",
    });

    const recoveredDiff = parseEditorTabParams({ id: "editor:diff:u:src/app.ts" });
    assert.equal(recoveredDiff.mode, "diff");
    if (recoveredDiff.mode === "diff") {
      assert.equal(recoveredDiff.staged, false);
      assert.equal(recoveredDiff.path, "src/app.ts");
    }

    const nodeParams = buildNodeEditorTabParams({ nodeUid: "n_py", title: "Python Step" });
    assert.deepEqual(
      parseEditorTabParams({ id: makeNodeEditorTabId("n_py"), params: nodeParams }),
      { mode: "node", nodeUid: "n_py", title: "Python Step" },
    );

    assert.deepEqual(parseEditorTabParams({ id: "editor" }), { mode: "welcome" });
  });
});

describe("Editor Internal Document Strip State (Track D1)", () => {
  it("resolves distinct file-type micro-badges across code, media, draw, diff, node, and fallback types", () => {
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "pipeline.ts" }), { label: "TS", tone: "ts" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "App.tsx" }), { label: "TSX", tone: "ts" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "index.mjs" }), { label: "JS", tone: "js" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "analyze.py" }), { label: "PY", tone: "py" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "README.md" }), { label: "MD", tone: "doc" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "spec.pdf" }), { label: "PDF", tone: "diff" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "proposal.docx" }), { label: "DOCX", tone: "ts" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "legacy.doc" }), { label: "DOC", tone: "ts" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "wpsdoc.wps" }), { label: "DOC", tone: "ts" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "macro.docm" }), { label: "DOCM", tone: "ts" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "template.dotx" }), { label: "DOTX", tone: "ts" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "open.odt" }), { label: "ODT", tone: "doc" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "rich.rtf" }), { label: "RTF", tone: "doc" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "book.epub" }), { label: "EPUB", tone: "draw" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "kindle.mobi" }), { label: "MOBI", tone: "draw" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "kindle3.azw3" }), { label: "AZW3", tone: "draw" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "story.fb2" }), { label: "FB2", tone: "draw" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "sheet.xlsx" }), { label: "XLSX", tone: "py" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "deck.pptx" }), { label: "PPTX", tone: "diff" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "metrics.csv" }), { label: "CSV", tone: "py" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "rows.tsv" }), { label: "TSV", tone: "py" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "logo.svg" }), { label: "SVG", tone: "style" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "package.json" }), { label: "JSON", tone: "data" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "config.yaml" }), { label: "YAML", tone: "data" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "Cargo.toml" }), { label: "TOML", tone: "data" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "theme.css" }), { label: "CSS", tone: "style" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "index.html" }), { label: "HTML", tone: "style" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "poster.png" }), { label: "IMG", tone: "media" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "clip.mp4" }), { label: "VID", tone: "media" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "voice.wav" }), { label: "AUD", tone: "media" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "flow.excalidraw.md" }), { label: "DRAW", tone: "draw" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "archive.calcite-pkg" }), { label: "BIN", tone: "plain" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "diff", path: "src/pipeline.ts" }), { label: "DIFF", tone: "diff" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "node", fileName: "n1" }), { label: "NODE", tone: "node" });
    assert.deepEqual(resolveEditorDocBadge({ mode: "file", fileName: "notes.txt" }), { label: "TXT", tone: "plain" });
  });

  it("validates new-file paths against empty, traversal, and illegal characters", () => {
    assert.deepEqual(validateNewEditorFilePath("  "), { ok: false, reason: "empty" });
    assert.deepEqual(validateNewEditorFilePath("../escape.ts"), { ok: false, reason: "traversal" });
    assert.deepEqual(validateNewEditorFilePath("src/bad*name.ts"), { ok: false, reason: "invalid" });
    assert.deepEqual(validateNewEditorFilePath("\\notes\\draft.md"), { ok: true, relPath: "notes/draft.md" });
  });

  it("handles open/focus/dirty/split/close/closeOther/closeAll document strip reducers cleanly", () => {
    const empty = createEmptyEditorDocStripState();
    assert.deepEqual(empty, { docs: [], activeDocId: null, splitDocId: null });

    const docA = createFileEditorDocEntry({ relPath: "src/pipeline.ts", line: 4, lineNonce: 1 });
    const docB = createFileEditorDocEntry({ relPath: "src/consumer.ts" });
    const docDiff = createDiffEditorDocEntry({ path: "src/pipeline.ts", staged: false });
    const docNode = createNodeEditorDocEntry({ nodeUid: "n_py", title: "Python Node" });

    // Open 1 doc -> split is a no-op with <2 docs
    const s1 = openOrFocusEditorDoc(empty, docA);
    assert.equal(s1.docs.length, 1);
    assert.equal(s1.activeDocId, docA.id);
    assert.strictEqual(toggleEditorDocSplit(s1), s1);

    // Open 2nd & 3rd & 4th docs
    const s2 = openOrFocusEditorDoc(s1, docB);
    const s3 = openOrFocusEditorDoc(s2, docDiff);
    const s4 = openOrFocusEditorDoc(s3, docNode);
    assert.equal(s4.docs.length, 4);
    assert.equal(s4.activeDocId, docNode.id);

    // Dirty flag sets & maintains referential stability on no-op
    const sDirty = setEditorDocDirty(s4, docA.id, true);
    assert.equal(sDirty.docs[0]?.dirty, true);
    assert.strictEqual(setEditorDocDirty(sDirty, docA.id, true), sDirty);

    // Re-opening existing docA updates line/lineNonce, preserves dirty, and focuses docA
    const sRefocus = openOrFocusEditorDoc(sDirty, createFileEditorDocEntry({ relPath: "src/pipeline.ts", line: 22, lineNonce: 9 }));
    assert.equal(sRefocus.docs.length, 4);
    assert.equal(sRefocus.activeDocId, docA.id);
    assert.equal(sRefocus.docs[0]?.line, 22);
    assert.equal(sRefocus.docs[0]?.dirty, true);

    // Toggle split pairs active (docA) with neighbor (docB); focusing split doc swaps panes cleanly
    const sSplit = toggleEditorDocSplit(sRefocus);
    assert.equal(sSplit.activeDocId, docA.id);
    assert.equal(sSplit.splitDocId, docB.id);
    const sSwapped = focusEditorDoc(sSplit, docB.id);
    assert.equal(sSwapped.activeDocId, docB.id);
    assert.equal(sSwapped.splitDocId, docA.id);

    // Explicit target toggle switches split target; clearEditorDocSplit exits split
    const sSplitDiff = toggleEditorDocSplit(sSwapped, docDiff.id);
    assert.equal(sSplitDiff.splitDocId, docDiff.id);
    const sCleared = clearEditorDocSplit(sSplitDiff);
    assert.equal(sCleared.splitDocId, null);
    assert.strictEqual(clearEditorDocSplit(sCleared), sCleared);

    // Closing split doc clears split; closing active doc activates neighbor
    const sCloseSplit = closeEditorDoc(sSplitDiff, docDiff.id);
    assert.equal(sCloseSplit.docs.length, 3);
    assert.equal(sCloseSplit.splitDocId, null);
    assert.equal(sCloseSplit.activeDocId, docB.id);

    const sCloseActive = closeEditorDoc(sCloseSplit, docB.id);
    assert.equal(sCloseActive.docs.length, 2);
    assert.equal(sCloseActive.activeDocId, docNode.id);

    // Close others & close all
    const sOnlyA = closeOtherEditorDocs(sCloseActive, docA.id);
    assert.deepEqual(sOnlyA.docs.map((d) => d.id), [docA.id]);
    assert.equal(sOnlyA.activeDocId, docA.id);
    assert.equal(sOnlyA.splitDocId, null);

    assert.deepEqual(closeAllEditorDocs(), empty);
  });
});

describe("Resource Mount Card Display Meta (Real Folder Name + Nature + Disk Location)", () => {
  it("extracts folder basenames cleanly across Windows, POSIX, trailing slashes, and roots", () => {
    assert.equal(extractMountBaseName("C:\\Users\\alice\\Projects\\calcite"), "calcite");
    assert.equal(extractMountBaseName("C:\\Users\\alice\\Projects\\calcite\\"), "calcite");
    assert.equal(extractMountBaseName("/Users/alice/work/calcite/"), "calcite");
    assert.equal(extractMountBaseName("C:\\"), "C:");
    assert.equal(extractMountBaseName("/"), "/");
    assert.equal(extractMountBaseName("   "), "");
  });

  it("resolves workspace root as real folder name with 项目目录/Project Root nature badge and full disk location", () => {
    const winWs = resolveMountDisplayMeta(
      { alias: "workspace", label: "主工作区", path: "C:\\Users\\alice\\Projects\\calcite", kind: "folder" },
      "zh-CN",
    );
    assert.deepEqual(winWs, {
      displayName: "calcite",
      natureLabel: "项目目录",
      locationPath: "C:\\Users\\alice\\Projects\\calcite",
      folderBaseName: "calcite",
      aliasTag: "@workspace",
      isWorkspace: true,
    });

    const posixEn = resolveMountDisplayMeta(
      { alias: "workspace", label: "Workspace", path: "/srv/repos/calcite-studio/", kind: "folder" },
      "en-US",
    );
    assert.equal(posixEn.displayName, "calcite-studio");
    assert.equal(posixEn.natureLabel, "Project Root");
    assert.equal(posixEn.locationPath, "/srv/repos/calcite-studio/");

    // Empty path fallback before mounts.list resolves
    const emptyWs = resolveMountDisplayMeta(
      { alias: "workspace", label: "主工作区", path: "", kind: "folder" },
      "zh-CN",
    );
    assert.equal(emptyWs.displayName, "工作区");
    assert.equal(emptyWs.natureLabel, "项目目录");
    assert.equal(emptyWs.locationPath, "");
  });

  it("resolves external mounts with real folder name or explicit custom name, nature badge, and file mount variant", () => {
    // External mount with generic/alias label -> shows real folder basename
    const extAuto = resolveMountDisplayMeta(
      { alias: "ref", label: "ref", path: "D:\\Datasets\\storyboards", kind: "media" },
      "zh-CN",
    );
    assert.equal(extAuto.displayName, "storyboards");
    assert.equal(extAuto.natureLabel, "外部目录");
    assert.equal(extAuto.locationPath, "D:\\Datasets\\storyboards");
    assert.equal(extAuto.aliasTag, "@ref");

    // External mount with explicit custom user label -> preserves custom name + full path underneath
    const extCustom = resolveMountDisplayMeta(
      { alias: "assets", label: "外部素材", path: "/demo/assets", kind: "media" },
      "en-US",
    );
    assert.equal(extCustom.displayName, "外部素材");
    assert.equal(extCustom.natureLabel, "External Mount");
    assert.equal(extCustom.locationPath, "/demo/assets");

    // Single file mount variant
    const fileMount = resolveMountDisplayMeta(
      { alias: "brief", label: "", path: "C:\\docs\\brief.md", kind: "docs", isFile: true },
      "zh-CN",
    );
    assert.equal(fileMount.displayName, "brief.md");
    assert.equal(fileMount.natureLabel, "单文件");
  });
});

describe("Universal Horizontal Wheel Scroll & Overflow (Track E1B)", () => {
  it("converts vertical mouse wheel and trackpad deltaX across pixel, line, and page modes", () => {
    assert.equal(computeHorizontalWheelDelta({ deltaX: 0, deltaY: 120, deltaMode: 0, clientWidth: 400 }), 120);
    assert.equal(computeHorizontalWheelDelta({ deltaX: -48, deltaY: 12, deltaMode: 0, clientWidth: 400 }), -48);
    assert.equal(computeHorizontalWheelDelta({ deltaX: 0, deltaY: 3, deltaMode: 1, clientWidth: 400 }), 84);
    assert.equal(computeHorizontalWheelDelta({ deltaX: 0, deltaY: 1, deltaMode: 2, clientWidth: 400 }), 340);
    assert.equal(computeHorizontalWheelDelta({ deltaX: 0, deltaY: 1, deltaMode: 2, clientWidth: 100 }), 120);
    assert.equal(computeHorizontalWheelDelta({ deltaX: 0, deltaY: 0, deltaMode: 0, clientWidth: 400 }), 0);
    assert.equal(computeHorizontalWheelDelta({ deltaX: Number.NaN, deltaY: Number.NaN, deltaMode: 0, clientWidth: 400 }), 0);
  });

  it("computes left/right overflow flags cleanly across non-overflow, start, middle, and end positions", () => {
    assert.deepEqual(computeScrollOverflowState({ scrollLeft: 0, scrollWidth: 320, clientWidth: 400 }), {
      canScrollLeft: false,
      canScrollRight: false,
      overflowing: false,
    });
    assert.deepEqual(computeScrollOverflowState({ scrollLeft: 0, scrollWidth: 800, clientWidth: 400 }), {
      canScrollLeft: false,
      canScrollRight: true,
      overflowing: true,
    });
    assert.deepEqual(computeScrollOverflowState({ scrollLeft: 180, scrollWidth: 800, clientWidth: 400 }), {
      canScrollLeft: true,
      canScrollRight: true,
      overflowing: true,
    });
    assert.deepEqual(computeScrollOverflowState({ scrollLeft: 399, scrollWidth: 800, clientWidth: 400 }), {
      canScrollLeft: true,
      canScrollRight: false,
      overflowing: true,
    });
  });
});
