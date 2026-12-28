/**
 * Unit tests for Sprint v0.7.1 Track P1: Unified Project-Scoped Workbench Session
 * & Document View-State Persistence Store.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  LEGACY_LEFT_SIDEBAR_OPEN_KEY,
  LEGACY_TABS_STORAGE_PREFIX,
  MAX_PERSISTED_DOC_VIEWS,
  WORKBENCH_SESSION_STORAGE_PREFIX,
  migrateDocViewOnRename,
  patchPersistedDocView,
  readPersistedWorkbenchSession,
  sanitizePersistedDocView,
  sanitizePersistedEditorDocs,
  sanitizePersistedTopLevelDock,
  workbenchSessionStorageKey,
  writePersistedWorkbenchSession,
  type PersistedDocViewState,
  type PersistedWorkbenchSession,
  type StorageLike,
} from "../lib/workbench-tab-persistence.ts";
import { WORKBENCH_SRC_DIR } from "./support/read-sources.ts";

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k)! : null),
    setItem: (k, v) => { data.set(k, v); },
    removeItem: (k) => { data.delete(k); },
  };
}

describe("Track P1: Unified Workbench Session Persistence Store", () => {
  it("round-trips topbar, topLevelDock, editorDocs, docViews, leftSidebar, and dataKnowledgeSubtab while stripping transient dirty/lineNonce", () => {
    const store = createMemoryStorage();
    const session: PersistedWorkbenchSession = {
      version: 1,
      topbar: {
        tabs: [
          { id: "canvas:g1", kind: "canvas", title: "Main Graph", graphId: "g1", dirty: true },
          { id: "editor", kind: "editor", title: "编辑器", dirty: true },
          { id: "data-knowledge", kind: "data-knowledge", title: "数据知识库", params: { subtab: "tables" } },
        ],
        activeTabId: "editor",
      },
      topLevelDock: {
        active: true,
        panes: [
          { tabId: "canvas:g1" },
          { tabId: "editor", direction: "right", anchorTabId: "canvas:g1" },
        ],
        focusedTabId: "editor",
      },
      editorDocs: {
        docs: [
          { id: "editor:file:workspace:README.md", mode: "file", title: "README.md", mountAlias: "workspace", relPath: "README.md", flavor: "markdown", line: 12, lineNonce: 99, dirty: true },
          { id: "editor:file:workspace:metrics.csv", mode: "file", title: "metrics.csv", mountAlias: "workspace", relPath: "metrics.csv", flavor: "csv" },
        ],
        activeDocId: "editor:file:workspace:README.md",
        splitDocId: "editor:file:workspace:metrics.csv",
      },
      docViews: {
        "editor:file:workspace:README.md": { viewMode: "preview", tocOpen: true, scrollTop: 420, updatedAt: 1000 },
        "editor:file:workspace:metrics.csv": { viewMode: "table", sortCol: 1, sortDir: "desc", updatedAt: 2000 },
      },
      leftSidebar: { open: true, bookmark: "resources" },
      dataKnowledgeSubtab: "tables",
    };

    writePersistedWorkbenchSession("proj-alpha", session, store);
    assert.equal(workbenchSessionStorageKey("proj-alpha"), `${WORKBENCH_SESSION_STORAGE_PREFIX}proj-alpha`);

    // Legacy mirrors written for backward compatibility
    assert.ok(store.getItem(`${LEGACY_TABS_STORAGE_PREFIX}proj-alpha`));
    assert.equal(store.getItem(LEGACY_LEFT_SIDEBAR_OPEN_KEY), "1");

    const loaded = readPersistedWorkbenchSession("proj-alpha", store);
    assert.equal(loaded.version, 1);
    assert.equal(loaded.topbar.activeTabId, "editor");
    assert.equal(loaded.topbar.tabs.length, 3);
    assert.equal(loaded.topbar.tabs[0]?.dirty, undefined);
    assert.equal(loaded.topLevelDock?.active, true);
    assert.equal(loaded.topLevelDock?.panes.length, 2);
    assert.equal(loaded.editorDocs.docs.length, 2);
    assert.equal(loaded.editorDocs.docs[0]?.dirty, undefined);
    assert.equal(loaded.editorDocs.docs[0]?.lineNonce, undefined);
    assert.equal(loaded.editorDocs.activeDocId, "editor:file:workspace:README.md");
    assert.equal(loaded.editorDocs.splitDocId, "editor:file:workspace:metrics.csv");
    assert.deepEqual(loaded.docViews["editor:file:workspace:README.md"], {
      viewMode: "preview",
      tocOpen: true,
      scrollTop: 420,
      updatedAt: 1000,
    });
    assert.deepEqual(loaded.leftSidebar, { open: true, bookmark: "resources" });
    assert.equal(loaded.dataKnowledgeSubtab, "tables");
  });

  it("migrates seamlessly from legacy tabs.v1 and leftSidebar.open and isolates across projects", () => {
    const store = createMemoryStorage({
      [`${LEGACY_TABS_STORAGE_PREFIX}proj-legacy`]: JSON.stringify({
        tabs: [
          { id: "canvas:g9", kind: "canvas", title: "Legacy Graph", graphId: "g9" },
          { id: "collab-table", kind: "collab-table", title: "协作表" },
        ],
        activeTabId: "collab-table",
      }),
      [LEGACY_LEFT_SIDEBAR_OPEN_KEY]: "1",
    });

    const migrated = readPersistedWorkbenchSession("proj-legacy", store);
    assert.equal(migrated.topbar.activeTabId, "data-knowledge");
    assert.equal(migrated.topbar.tabs[1]?.params?.subtab, "tables");
    assert.deepEqual(migrated.leftSidebar, { open: true, bookmark: "workspace" });
    assert.deepEqual(migrated.editorDocs, { docs: [], activeDocId: null, splitDocId: null });

    // Strict cross-project isolation
    writePersistedWorkbenchSession("proj-b", {
      version: 1,
      topbar: { tabs: [{ id: "editor", kind: "editor", title: "编辑器" }], activeTabId: "editor" },
      editorDocs: {
        docs: [{ id: "editor:file:workspace:b.md", mode: "file", title: "b.md", relPath: "b.md", flavor: "markdown" }],
        activeDocId: "editor:file:workspace:b.md",
        splitDocId: null,
      },
      docViews: { "editor:file:workspace:b.md": { viewMode: "preview", updatedAt: 50 } },
    }, store);

    const otherProj = readPersistedWorkbenchSession("proj-c", store);
    assert.deepEqual(otherProj.topbar.tabs, []);
    assert.deepEqual(otherProj.editorDocs.docs, []);
    assert.deepEqual(otherProj.docViews, {});
  });

  it("patches doc views, enforces 128-entry LRU eviction, and migrates view state on file rename", () => {
    let views: Record<string, PersistedDocViewState> = {};
    for (let i = 0; i < MAX_PERSISTED_DOC_VIEWS + 12; i++) {
      views = patchPersistedDocView(views, `doc:${i}`, { viewMode: "preview", scrollTop: i * 10 }, 10_000 + i);
    }
    assert.equal(Object.keys(views).length, MAX_PERSISTED_DOC_VIEWS);
    // Oldest 12 entries (doc:0..doc:11) evicted; newest retained
    assert.equal(views["doc:0"], undefined);
    assert.equal(views["doc:11"], undefined);
    assert.equal(views[`doc:${MAX_PERSISTED_DOC_VIEWS + 11}`]?.viewMode, "preview");

    // Partial merge preserves untouched keys & sortCol: null clears sortDir
    views = patchPersistedDocView(views, "doc:100", { sortCol: 2, sortDir: "asc" }, 50_000);
    assert.equal(views["doc:100"]?.viewMode, "preview");
    assert.equal(views["doc:100"]?.sortCol, 2);
    views = patchPersistedDocView(views, "doc:100", { sortCol: null }, 50_001);
    assert.equal(views["doc:100"]?.sortCol, null);
    assert.equal(views["doc:100"]?.sortDir, undefined);

    // Rename migrates view state from oldDocId -> newDocId
    const renamed = migrateDocViewOnRename(views, "doc:100", "doc:100-renamed");
    assert.equal(renamed["doc:100"], undefined);
    assert.equal(renamed["doc:100-renamed"]?.viewMode, "preview");
  });

  it("handles corrupt JSON, invalid dock/editor states, and enforces Track P1 line-cap & hygiene gates", () => {
    const corruptStore = createMemoryStorage({
      [workbenchSessionStorageKey("proj-bad")]: "{ not valid json !!!",
    });
    const safe = readPersistedWorkbenchSession("proj-bad", corruptStore);
    assert.equal(safe.version, 1);
    assert.deepEqual(safe.topbar.tabs, []);
    assert.deepEqual(safe.editorDocs.docs, []);

    assert.equal(sanitizePersistedDocView({}), null);
    assert.deepEqual(sanitizePersistedDocView({ zoom: 999, viewMode: "preview" }), { zoom: 400, viewMode: "preview" });

    // Dock collapses if < 2 valid tabs remain; editorDocs fixes dangling activeDocId/splitDocId
    assert.equal(sanitizePersistedTopLevelDock({ active: true, panes: [{ tabId: "missing" }, { tabId: "editor" }] }, ["editor"]), undefined);
    const cleanedDocs = sanitizePersistedEditorDocs({
      docs: [{ id: "d1", mode: "file", title: "a.md", dirty: true, lineNonce: 7 }],
      activeDocId: "missing",
      splitDocId: "d1",
    });
    assert.equal(cleanedDocs.activeDocId, "d1");
    assert.equal(cleanedDocs.splitDocId, null);
    assert.equal(cleanedDocs.docs[0]?.dirty, undefined);

    const caps: Array<[string, number]> = [
      ["lib/workbench-tab-persistence.ts", 280],
      ["features/workbench-dock/MarkdownDocumentSurface.tsx", 340],
      ["features/workbench-dock/StructuredDataSurface.tsx", 390],
      ["features/workbench-dock/CsvTableDocumentSurface.tsx", 360],
      ["features/workbench-dock/VisualMarkupAndBinarySurfaces.tsx", 420],
      ["components/OfficeStudioPane.tsx", 580],
    ];
    const selectTagRe = new RegExp("<" + "select\\b", "i");
    for (const [rel, cap] of caps) {
      const content = readFileSync(path.join(WORKBENCH_SRC_DIR, rel), "utf8");
      const lines = content.split(/\r?\n/).length;
      assert.ok(lines <= cap, `${rel} is ${lines}L (cap ${cap}L)`);
      assert.doesNotMatch(content, selectTagRe, `${rel} must not contain native select tags`);
      assert.doesNotMatch(content, /\bas\s+any\b/, `${rel} must not use as any`);
    }
  });
});
