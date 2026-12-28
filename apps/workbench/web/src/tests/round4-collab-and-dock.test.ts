/**
 * Round 4 Unit Tests — Collab Table Power Suite (Bug #6 + Feature 2),
 * DataKnowledgeHub Subtab Persistence (Bug #9), High-Density Editor Strip Fixes (Bug #7),
 * and Top-Level Split-Pane Dock Ergonomics & 1-Click Presets (Feature 3).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  COLLAB_COLUMN_TYPE_OPTIONS,
  columnTypeSupportsChoices,
  computeCollabTableStats,
  computeStatusFacets,
  cycleCollabSort,
  defaultCellValueForColumn,
  filterAndSortCollabRows,
  formatCollabTableUri,
  isCollabColumnType,
  parseColumnChoicesInput,
  parseNumericCellInput,
  resolveSafeExternalUrl,
  type CollabTableDoc,
} from "../features/knowledge/collab-table-helpers.ts";
import {
  DATA_KNOWLEDGE_SUBTAB_STORAGE_KEY,
  normalizeDataKnowledgeSubtab,
  readPersistedDataKnowledgeSubtab,
  readPersistedWorkbenchSession,
  writePersistedDataKnowledgeSubtab,
  writePersistedWorkbenchSession,
  type StorageLike,
} from "../lib/workbench-tab-persistence.ts";
import {
  DEFAULT_STRIP_INSET_PX,
  computeActiveTabRevealScrollLeft,
} from "../lib/horizontal-wheel-scroll.ts";
import {
  createSinglePaneDockState,
  cycleTopLevelDockFocus,
  focusTopLevelDockPaneByIndex,
  splitTopLevelTab,
  swapTopLevelDockPanes,
  toggleTopLevelSplitDirection,
} from "../features/workbench-dock/top-level-dock-state.ts";
import {
  CONTEXT_MENU_SCROLL_GRACE_MS,
  TOP_LEVEL_SPLIT_PRESETS,
  isEditableEventTarget,
  shouldIgnoreContextMenuScroll,
} from "../features/workbench-dock/dock-layout-helpers.ts";
import { WORKBENCH_SRC_DIR } from "./support/read-sources.ts";

function readSrc(rel: string): string {
  return readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
}

function createMemoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k)! : null),
    setItem: (k, v) => { data.set(k, v); },
    removeItem: (k) => { data.delete(k); },
  };
}

describe("Round 4 · Collab Table Power Suite (Bug #6 + Feature 2)", () => {
  const sampleDoc: CollabTableDoc = {
    id: "release_tracker",
    name: "Release Tracker",
    columns: [
      { id: "title", name: "Task", type: "text" },
      { id: "status", name: "Status", type: "status", options: ["待办", "进行中", "已完成"] },
      { id: "score", name: "QA Score", type: "number" },
      { id: "done", name: "Shipped", type: "check" },
      { id: "url", name: "Link", type: "link" },
    ],
    rows: [
      { id: "r1", cells: { title: "Alpha", status: "进行中", score: 92, done: false, url: "https://example.com/a" }, updatedAt: 1 },
      { id: "r2", cells: { title: "Beta", status: "已完成", score: 100, done: true, url: "http://localhost:3000" }, updatedAt: 2 },
      { id: "r3", cells: { title: "Gamma", status: "待办", score: 8, done: false, url: "javascript:alert(1)" }, updatedAt: 3 },
      { id: "r4", cells: { title: "Delta", status: "已完成", score: "", done: true, url: "" }, updatedAt: 4 },
    ],
    updatedAt: 4,
  };

  it("exposes all 7 backend column types, parses comma-separated choices, and validates numeric/link values", () => {
    assert.deepEqual(
      COLLAB_COLUMN_TYPE_OPTIONS.map((o) => o.value),
      ["text", "status", "tag", "owner", "number", "link", "check"],
    );
    assert.equal(isCollabColumnType("number"), true);
    assert.equal(isCollabColumnType("invalid"), false);
    assert.equal(columnTypeSupportsChoices("status"), true);
    assert.equal(columnTypeSupportsChoices("tag"), true);
    assert.equal(columnTypeSupportsChoices("number"), false);

    assert.deepEqual(parseColumnChoicesInput(" P0, P1，P2 ; P1 , "), ["P0", "P1", "P2"]);
    assert.equal(formatCollabTableUri("release_tracker"), "table://release_tracker");
    assert.equal(parseNumericCellInput("42.5"), 42.5);
    assert.equal(parseNumericCellInput("-10"), -10);
    assert.equal(parseNumericCellInput(""), "");
    assert.equal(parseNumericCellInput("12."), "12.");
    assert.equal(resolveSafeExternalUrl("https://calcite.dev/docs"), "https://calcite.dev/docs");
    assert.equal(resolveSafeExternalUrl("http://localhost:3000"), "http://localhost:3000");
    assert.equal(resolveSafeExternalUrl("javascript:alert(1)"), null);
    assert.equal(resolveSafeExternalUrl("@workspace"), null);
    assert.equal(defaultCellValueForColumn(sampleDoc.columns[1]!, true), "待办");
    assert.equal(defaultCellValueForColumn(sampleDoc.columns[3]!, true), false);
    assert.equal(defaultCellValueForColumn(sampleDoc.columns[2]!, true), "");
  });

  it("cycles sort asc -> desc -> none, sorts numeric/check/text properly, and computes status facets", () => {
    const s1 = cycleCollabSort(null, "score");
    assert.deepEqual(s1, { colId: "score", dir: "asc" });
    const s2 = cycleCollabSort(s1, "score");
    assert.deepEqual(s2, { colId: "score", dir: "desc" });
    assert.equal(cycleCollabSort(s2, "score"), null);
    assert.deepEqual(cycleCollabSort(s1, "title"), { colId: "title", dir: "asc" });

    // Numeric asc puts 8 before 92 before 100 and empty last
    const ascNum = filterAndSortCollabRows({ doc: sampleDoc, query: "", statusFilter: null, sort: { colId: "score", dir: "asc" } });
    assert.deepEqual(ascNum.map((r) => r.id), ["r3", "r1", "r2", "r4"]);

    // Numeric desc reverses properly
    const descNum = filterAndSortCollabRows({ doc: sampleDoc, query: "", statusFilter: null, sort: { colId: "score", dir: "desc" } });
    assert.deepEqual(descNum.map((r) => r.id), ["r4", "r2", "r1", "r3"]);

    // Checkbox sort groups false then true in asc
    const ascCheck = filterAndSortCollabRows({ doc: sampleDoc, query: "", statusFilter: null, sort: { colId: "done", dir: "asc" } });
    assert.deepEqual(ascCheck.map((r) => r.cells.done), [false, false, true, true]);

    // Status facets count declared options in order
    const facets = computeStatusFacets(sampleDoc);
    assert.deepEqual(facets, {
      statusColId: "status",
      total: 4,
      facets: [
        { value: "待办", count: 1 },
        { value: "进行中", count: 1 },
        { value: "已完成", count: 2 },
      ],
    });

    // Combined status facet + search filter
    const filtered = filterAndSortCollabRows({ doc: sampleDoc, query: "beta", statusFilter: "已完成", sort: null });
    assert.deepEqual(filtered.map((r) => r.id), ["r2"]);
    assert.deepEqual(computeCollabTableStats(sampleDoc, filtered.length), { totalRows: 4, visibleRows: 1, columnCount: 5 });
  });

  it("enforces CollabTableModal & CollabTableToolbar wiring, confirm dialog mount, unload flush, and line-cap hygiene", () => {
    const modal = readSrc("components/CollabTableModal.tsx");
    const toolbar = readSrc("features/knowledge/CollabTableToolbar.tsx");
    const helpers = readSrc("features/knowledge/collab-table-helpers.ts");

    assert.ok(modal.split(/\r?\n/).length <= 650, `CollabTableModal.tsx must stay <= 650L`);
    const selectTagRe = new RegExp("<" + "select\\b", "i");
    for (const [name, src] of [["CollabTableModal", modal], ["CollabTableToolbar", toolbar], ["collab-table-helpers", helpers]] as const) {
      assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}(?![0-9a-fA-F])/, `${name} must have zero bare hex`);
      assert.doesNotMatch(src, selectTagRe, `${name} must not use native select`);
      assert.doesNotMatch(src, /\bas\s+any\b/, `${name} must not use as any`);
      assert.doesNotMatch(src, /\bcatch\s*\{\s*(?:\/\*[\s\S]*?\*\/\s*)?\}/, `${name} must have zero silent empty catch blocks`);
    }
    assert.match(modal, /useConfirmDialog\(\)/);
    assert.match(modal, /\{confirmDialog\.dialog\}/);
    assert.match(modal, /collab_table\.delete/);
    assert.match(modal, /data-testid="collab-delete-table-btn"/);
    assert.match(modal, /data-testid="collab-copy-uri-btn"/);
    assert.match(modal, /data-testid=\{`collab-sort-col-\$\{col\.id\}`\}/);
    assert.match(modal, /visibilitychange/);
    assert.match(modal, /pagehide/);
    assert.match(modal, /beforeunload/);
    assert.match(modal, /设置 → 工作台工具/);
    assert.doesNotMatch(modal, /设置 → 内置组件/);

    assert.match(toolbar, /testId="collab-add-col-type"/);
    assert.match(toolbar, /data-testid="collab-add-col-choices"/);
    assert.match(toolbar, /data-testid="collab-status-chip-all"/);
    assert.match(toolbar, /data-testid=\{`collab-status-chip-\$\{facet\.value\}`\}/);
  });
});

describe("Round 4 · DataKnowledgeHub Subtab Persistence Across F5 (Bug #9)", () => {
  it("persists and normalizes vault, tables, overview, library, knowledge, and resources subtabs across reloads", () => {
    assert.equal(normalizeDataKnowledgeSubtab("vault"), "vault");
    assert.equal(normalizeDataKnowledgeSubtab("tables"), "tables");
    assert.equal(normalizeDataKnowledgeSubtab("overview"), "overview");
    assert.equal(normalizeDataKnowledgeSubtab("library"), "library");
    assert.equal(normalizeDataKnowledgeSubtab("knowledge"), "library");
    assert.equal(normalizeDataKnowledgeSubtab("resources"), "vault");
    assert.equal(normalizeDataKnowledgeSubtab("bogus"), undefined);

    const store = createMemoryStorage();
    assert.equal(writePersistedDataKnowledgeSubtab("vault", store), "vault");
    assert.equal(store.getItem(DATA_KNOWLEDGE_SUBTAB_STORAGE_KEY), "vault");
    assert.equal(readPersistedDataKnowledgeSubtab(store), "vault");

    assert.equal(writePersistedDataKnowledgeSubtab("tables", store), "tables");
    assert.equal(readPersistedDataKnowledgeSubtab(store), "tables");

    assert.equal(writePersistedDataKnowledgeSubtab("knowledge", store), "library");
    assert.equal(readPersistedDataKnowledgeSubtab(store), "library");

    assert.equal(writePersistedDataKnowledgeSubtab("resources", store), "vault");
    assert.equal(readPersistedDataKnowledgeSubtab(store), "vault");

    // Full session round-trip preserves "vault" and "overview" (previously dropped!)
    for (const sub of ["vault", "tables", "overview", "library"] as const) {
      writePersistedWorkbenchSession("proj-dkh", {
        version: 1,
        topbar: { tabs: [{ id: "data-knowledge", kind: "data-knowledge", title: "数据知识库", params: { subtab: sub } }], activeTabId: "data-knowledge" },
        editorDocs: { docs: [], activeDocId: null, splitDocId: null },
        docViews: {},
        dataKnowledgeSubtab: sub,
      }, store);
      const restored = readPersistedWorkbenchSession("proj-dkh", store);
      assert.equal(restored.dataKnowledgeSubtab, sub);
      assert.equal(restored.topbar.tabs[0]?.params?.subtab, sub);
    }

    const hub = readSrc("components/DataKnowledgeHub.tsx");
    assert.ok(hub.split(/\r?\n/).length <= 650, "DataKnowledgeHub.tsx must stay <= 650L");
    assert.match(hub, /writePersistedDataKnowledgeSubtab/);
    assert.match(hub, /readPersistedDataKnowledgeSubtab/);
    assert.match(readSrc("shell/useWorkbenchTabsAndRoutes.ts"), /CALCITE_DKH_SUBTAB_EVENT/);
  });
});

describe("Round 4 · High-Density Editor Strip & Context Menu (Bug #7)", () => {
  it("computes deterministic active-tab scrollLeft with 28px arrow inset across 19 tabs at 1280x720", () => {
    assert.equal(DEFAULT_STRIP_INSET_PX, 28);

    // Jump from tab #1 (sl=0) to tab #19 at far right edge -> strictly lands at maxScroll (2060)
    assert.equal(
      computeActiveTabRevealScrollLeft({ scrollLeft: 0, clientWidth: 800, scrollWidth: 2860, tabLeft: 2720, tabWidth: 140 }),
      2060,
    );

    // Jump from tab #19 (sl=2060) back to tab #1 at left edge -> strictly lands at 0
    assert.equal(
      computeActiveTabRevealScrollLeft({ scrollLeft: 2060, clientWidth: 800, scrollWidth: 2860, tabLeft: 0, tabWidth: 120 }),
      0,
    );

    // Tab clipped behind left 28px arrow overlay -> pads left by 28px
    assert.equal(
      computeActiveTabRevealScrollLeft({ scrollLeft: 490, clientWidth: 800, scrollWidth: 2860, tabLeft: 500, tabWidth: 110 }),
      472,
    );

    // Tab clipped behind right 28px arrow overlay -> pads right by 28px
    assert.equal(
      computeActiveTabRevealScrollLeft({ scrollLeft: 100, clientWidth: 800, scrollWidth: 2860, tabLeft: 800, tabWidth: 120 }),
      148,
    );

    // Tab already strictly inside safe padded viewport -> unchanged
    assert.equal(
      computeActiveTabRevealScrollLeft({ scrollLeft: 300, clientWidth: 800, scrollWidth: 2860, tabLeft: 420, tabWidth: 120 }),
      300,
    );
  });

  it("ignores strip scroll ticks and opening grace window in EditorContextMenu while closing on main scroll", () => {
    assert.equal(CONTEXT_MENU_SCROLL_GRACE_MS, 150);

    // Within 150ms grace window -> always ignored
    assert.equal(shouldIgnoreContextMenuScroll({ target: null, openedAt: 1000, now: 1120 }), true);

    // Horizontal strip scroller after 150ms -> still ignored
    const stripTarget = {
      className: "editor-doc-strip-tabs calcite-hstrip-scroller doc-strip-scroll",
      closest: (sel: string) => (sel.includes(".calcite-hstrip-scroller") ? {} : null),
    } as unknown as EventTarget;
    assert.equal(shouldIgnoreContextMenuScroll({ target: stripTarget, openedAt: 1000, now: 1500 }), true);

    // Main document vertical scroller after 150ms -> NOT ignored (dismisses menu)
    const docTarget = {
      className: "monaco-scrollable-element",
      closest: () => null,
    } as unknown as EventTarget;
    assert.equal(shouldIgnoreContextMenuScroll({ target: docTarget, openedAt: 1000, now: 1500 }), false);

    // Verify no smooth scrollIntoView remains in horizontal-wheel-scroll.ts and overflow switcher is wired
    const hws = readSrc("lib/horizontal-wheel-scroll.ts");
    assert.doesNotMatch(hws, /scrollIntoView/);
    assert.match(hws, /computeActiveTabRevealScrollLeft/);

    const surface = readSrc("features/workbench-dock/EditorWorkbenchSurface.tsx");
    assert.match(surface, /EditorStripOverflowMenu/);
    assert.match(surface, /calcite-hstrip-scroller/);

    const overflowMenu = readSrc("features/editor-kernels/EditorStripOverflowMenu.tsx");
    assert.match(overflowMenu, /data-testid="editor-strip-overflow-btn"/);
    assert.match(overflowMenu, /data-testid="editor-strip-overflow-menu"/);
    assert.match(overflowMenu, /data-testid="editor-strip-overflow-search"/);
    assert.match(overflowMenu, /docs\.length >= 6/);
  });
});

describe("Round 4 · Top-Level Split-Pane Dock Ergonomics & 1-Click Presets (Feature 3)", () => {
  it("swaps panes, flips H<->V orientation, cycles focus, and focuses pane by index cleanly", () => {
    const single = createSinglePaneDockState("canvas:g1");
    assert.strictEqual(swapTopLevelDockPanes(single), single);
    assert.strictEqual(toggleTopLevelSplitDirection(single), single);
    assert.strictEqual(cycleTopLevelDockFocus(single), single);
    assert.strictEqual(focusTopLevelDockPaneByIndex(single, 0), single);

    const split = splitTopLevelTab(single, "canvas:g1", "editor", "right");
    assert.deepEqual(split.panes.map((p) => p.tabId), ["canvas:g1", "editor"]);
    assert.equal(split.focusedTabId, "editor");

    // Swap panes: order flips, direction preserved, focus preserved; double-swap restores original
    const swapped = swapTopLevelDockPanes(split);
    assert.deepEqual(swapped.panes, [
      { tabId: "editor" },
      { tabId: "canvas:g1", direction: "right", anchorTabId: "editor" },
    ]);
    assert.equal(swapped.focusedTabId, "editor");
    assert.deepEqual(swapTopLevelDockPanes(swapped), split);

    // Flip H <-> V: right -> below -> right
    const vertical = toggleTopLevelSplitDirection(split);
    assert.equal(vertical.panes[1]?.direction, "below");
    assert.equal(toggleTopLevelSplitDirection(vertical).panes[1]?.direction, "right");

    // Flip left <-> above
    const splitLeft = splitTopLevelTab(single, "canvas:g1", "editor", "left");
    const flippedAbove = toggleTopLevelSplitDirection(splitLeft);
    assert.equal(flippedAbove.panes[1]?.direction, "above");
    assert.equal(toggleTopLevelSplitDirection(flippedAbove).panes[1]?.direction, "left");

    // Focus cycling forward & backward across 3 panes
    const split3 = splitTopLevelTab(split, "editor", "terminal", "below");
    assert.equal(split3.focusedTabId, "terminal");
    const f1 = cycleTopLevelDockFocus(split3, 1);
    assert.equal(f1.focusedTabId, "canvas:g1");
    const f2 = cycleTopLevelDockFocus(f1, 1);
    assert.equal(f2.focusedTabId, "editor");
    const fBack = cycleTopLevelDockFocus(f1, -1);
    assert.equal(fBack.focusedTabId, "terminal");

    // Direct Alt+1 / Alt+2 index focus
    assert.equal(focusTopLevelDockPaneByIndex(split3, 0).focusedTabId, "canvas:g1");
    assert.equal(focusTopLevelDockPaneByIndex(split3, 1).focusedTabId, "editor");
    assert.strictEqual(focusTopLevelDockPaneByIndex(split3, 9), split3);
  });

  it("exposes 3 split presets, shared editable-target guard, and swap/flip UI controls within line caps", () => {
    assert.deepEqual(
      TOP_LEVEL_SPLIT_PRESETS.map((p) => p.testId),
      ["dock-preset-canvas-editor", "dock-preset-editor-dkh", "dock-preset-canvas-terminal"],
    );

    assert.equal(isEditableEventTarget({ tagName: "INPUT" } as unknown as EventTarget), true);
    assert.equal(isEditableEventTarget({ tagName: "TEXTAREA" } as unknown as EventTarget), true);
    assert.equal(isEditableEventTarget({ tagName: "SELECT" } as unknown as EventTarget), true);
    assert.equal(isEditableEventTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget), true);
    assert.equal(
      isEditableEventTarget({ tagName: "DIV", closest: (sel: string) => (sel.includes(".xterm") ? {} : null) } as unknown as EventTarget),
      true,
    );
    assert.equal(isEditableEventTarget({ tagName: "DIV", isContentEditable: false, closest: () => null } as unknown as EventTarget), false);
    assert.equal(isEditableEventTarget(null), false);

    const host = readSrc("features/workbench-dock/TopLevelTabDockHost.tsx");
    assert.match(host, /data-testid="dock-split-swap-btn"/);
    assert.match(host, /data-testid="dock-split-flip-btn"/);
    assert.ok(host.split(/\r?\n/).length <= 360, "TopLevelTabDockHost.tsx must stay <= 360L");

    const tabBar = readSrc("components/WorkbenchTabBar.tsx");
    assert.match(tabBar, /TOP_LEVEL_SPLIT_PRESETS/);
    assert.match(tabBar, /isEditableEventTarget/);
    assert.doesNotMatch(tabBar, /function isEditableElement\(/);

    const dockShell = readSrc("shell/useWorkbenchDockShell.ts");
    assert.match(dockShell, /isEditableEventTarget/);
    assert.doesNotMatch(dockShell, /function isEditableElement\(/);
    assert.match(dockShell, /focusDockPaneByIndex\(0\)/);
    assert.match(dockShell, /focusDockPaneByIndex\(1\)/);
    assert.ok(dockShell.split(/\r?\n/).length <= 760, "useWorkbenchDockShell.ts must stay <= 760L");
  });
});
