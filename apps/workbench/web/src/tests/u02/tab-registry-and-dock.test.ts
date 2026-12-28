/**
 * Unit tests for U02 `tab-page-registry`, legacy `workbench-tabs` migration,
 * batch-close/cycle reducers, `bottom-dock-registry`, and explicit Scope resolution.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  WORKBENCH_TAB_PAGE_SPECS,
  clearTabPageRenderers,
  closeAllTabs,
  closeOtherTabs,
  closeTabsToRight,
  cycleActiveTab,
  getAddMenuTabSpecs,
  getEmptyQuickCardSpecs,
  getSidebarTabSpecs,
  getTabPageHint,
  getTabPageLabel,
  getTabPageRenderer,
  getTabPageSpec,
  normalizeLegacyTabKind,
  registerTabPageRenderer,
} from "../../shell/tab-page-registry.ts";
import {
  BottomDockTabRegistry,
  DEFAULT_BOTTOM_DOCK_TAB_SPECS,
  formatBottomDockCount,
  resolveBottomDockScope,
} from "../../shell/bottom-dock-registry.ts";
import {
  CANONICAL_TAB_KINDS,
  migratePersistedTabState,
  type WorkbenchTabState,
} from "../../lib/workbench-tabs.ts";

test("tab-page-registry: 12 canonical kinds, entry projections, and renderer map", () => {
  assert.equal(WORKBENCH_TAB_PAGE_SPECS.length, 12);
  assert.equal(CANONICAL_TAB_KINDS.length, 12);
  assert.equal(getTabPageSpec("missions").ownerUnit, "U13");
  assert.equal(getTabPageSpec("missions").scope, "workspace");
  assert.equal(getTabPageSpec("missions").lifecycle.onWorkspaceSwitch, "reset");
  assert.equal(getTabPageSpec("data-knowledge").ownerUnit, "U09");
  assert.equal(getTabPageSpec("editor").lifecycle.keepAlive, "keep-alive-while-open");
  assert.equal(getTabPageSpec("browser").lifecycle.keepAlive, "keep-alive-while-open");
  assert.equal(getTabPageSpec("terminal").lifecycle.keepAlive, "keep-alive-while-open");
  assert.equal(getTabPageSpec("settings").scope, "global");
  assert.equal(getTabPageSpec("settings").layout.chrome, "settings-subnav");

  assert.equal(getTabPageLabel("missions", true), "任务作战室");
  assert.equal(getTabPageLabel("missions", false), "Missions");
  assert.equal(getTabPageLabel("data-knowledge", true), "数据知识库");
  assert.equal(getTabPageLabel("data-knowledge", false), "Data & Knowledge");
  assert.equal(getTabPageHint("editor", true), "Ctrl+E");
  assert.ok(getSidebarTabSpecs().length === 12);
  assert.deepEqual(
    getEmptyQuickCardSpecs().map((s) => s.kind),
    getAddMenuTabSpecs().map((s) => s.kind),
  );

  // Runtime renderer registration without business imports
  clearTabPageRenderers();
  assert.equal(getTabPageRenderer("factory"), undefined);
  const Dummy = () => null;
  registerTabPageRenderer("factory", Dummy);
  assert.equal(getTabPageRenderer("factory"), Dummy);
  clearTabPageRenderers();
});

test("normalizeLegacyTabKind & migratePersistedTabState merge knowledge + collab-table losslessly", () => {
  assert.deepEqual(normalizeLegacyTabKind("knowledge"), {
    kind: "data-knowledge",
    subtab: "library",
  });
  assert.deepEqual(normalizeLegacyTabKind("collab-table"), {
    kind: "data-knowledge",
    subtab: "tables",
  });
  assert.deepEqual(normalizeLegacyTabKind("triggers"), { kind: "triggers" });
  assert.equal(normalizeLegacyTabKind("unknown-old-tab"), null);

  // Both legacy tabs persisted, collab-table was active -> single data-knowledge focused on tables
  const mergedTables = migratePersistedTabState({
    tabs: [
      { id: "canvas:g1", kind: "canvas", graphId: "g1", title: "流程 A" },
      { id: "knowledge", kind: "knowledge", title: "知识图书馆" },
      { id: "collab-table", kind: "collab-table", title: "协同数据表" },
      { id: "bogus", kind: "does-not-exist", title: "Unknown" },
    ],
    activeTabId: "collab-table",
  });
  assert.equal(mergedTables.tabs.length, 2);
  assert.equal(mergedTables.activeTabId, "data-knowledge");
  assert.equal(mergedTables.tabs[1]?.kind, "data-knowledge");
  assert.equal(mergedTables.tabs[1]?.params?.subtab, "tables");

  // Both legacy tabs persisted, knowledge was active -> single data-knowledge focused on library
  const mergedLibrary = migratePersistedTabState({
    tabs: [
      { id: "knowledge", kind: "knowledge", title: "知识图书馆" },
      { id: "collab-table", kind: "collab-table", title: "协同数据表" },
    ],
    activeTabId: "knowledge",
  });
  assert.equal(mergedLibrary.tabs.length, 1);
  assert.equal(mergedLibrary.activeTabId, "data-knowledge");
  assert.equal(mergedLibrary.tabs[0]?.params?.subtab, "library");

  // Explicit empty state preserved
  const empty = migratePersistedTabState({ tabs: [], activeTabId: null, explicitEmpty: true });
  assert.equal(empty.tabs.length, 0);
  assert.equal(empty.activeTabId, null);
  assert.equal(empty.explicitEmpty, true);
});

test("batch-close reducers and keyboard tab cycling", () => {
  const initial: WorkbenchTabState = {
    tabs: [
      { id: "canvas:g1", kind: "canvas", graphId: "g1", title: "A" },
      { id: "editor", kind: "editor", title: "Editor" },
      { id: "terminal", kind: "terminal", title: "Terminal" },
      { id: "settings", kind: "settings", title: "Settings" },
    ],
    activeTabId: "terminal",
  };

  // Cycle forward & backward with wrap-around
  assert.equal(cycleActiveTab(initial, 1).activeTabId, "settings");
  assert.equal(cycleActiveTab({ ...initial, activeTabId: "settings" }, 1).activeTabId, "canvas:g1");
  assert.equal(cycleActiveTab({ ...initial, activeTabId: "canvas:g1" }, -1).activeTabId, "settings");
  assert.equal(cycleActiveTab(initial, -1).activeTabId, "editor");

  // Close to right
  const rightClosed = closeTabsToRight(initial, "editor");
  assert.deepEqual(
    rightClosed.tabs.map((t) => t.id),
    ["canvas:g1", "editor"],
  );
  assert.equal(rightClosed.activeTabId, "editor");

  // Close others
  const othersClosed = closeOtherTabs(initial, "terminal");
  assert.deepEqual(
    othersClosed.tabs.map((t) => t.id),
    ["terminal"],
  );
  assert.equal(othersClosed.activeTabId, "terminal");

  // Close all -> explicitEmpty
  const allClosed = closeAllTabs();
  assert.equal(allClosed.tabs.length, 0);
  assert.equal(allClosed.activeTabId, null);
  assert.equal(allClosed.explicitEmpty, true);
});

test("bottom-dock-registry: 5 single-graph + 2 cross-graph tabs and Scope reset on project switch", () => {
  assert.equal(DEFAULT_BOTTOM_DOCK_TAB_SPECS.length, 7);
  const registry = new BottomDockTabRegistry();
  assert.equal(registry.listByScope("graph").length, 5);
  assert.equal(registry.listByScope("global").length, 2);

  // Follow active canvas pipeline (without activeProjectName)
  const followScope = resolveBottomDockScope({
    pinnedGraphId: null,
    pinnedRunId: null,
    activeCanvasGraphId: "g1",
    activeProjectId: "proj-a",
    prevProjectId: "proj-a",
    graphNames: { g1: "调研流程" },
  });
  assert.equal(followScope.mode, "follow-active-graph");
  assert.equal(followScope.effectiveGraphId, "g1");
  assert.equal(followScope.projectName, null);
  assert.equal(followScope.pipelineName, "调研流程");
  assert.equal(followScope.branchName, null);
  assert.equal(followScope.chamberLabel, null);
  assert.equal(followScope.scopeLabelZh, "当前产线 调研流程");
  assert.equal(followScope.scopeLabelEn, "Pipeline: 调研流程");
  assert.equal(followScope.projectChanged, false);

  // With activeProjectName + branch + chamber metadata
  const richScope = resolveBottomDockScope({
    pinnedGraphId: null,
    pinnedRunId: null,
    activeCanvasGraphId: "g1",
    activeProjectId: "proj-a",
    activeProjectName: "内容工坊",
    activeBranchName: "exp-v2",
    chamberLabel: "撰写室",
    prevProjectId: "proj-a",
    graphNames: { g1: "调研流程" },
  });
  assert.equal(richScope.projectName, "内容工坊");
  assert.equal(richScope.pipelineName, "调研流程");
  assert.equal(richScope.branchName, "exp-v2");
  assert.equal(richScope.chamberLabel, "撰写室");
  assert.equal(richScope.scopeLabelZh, "内容工坊 / 调研流程");
  assert.equal(richScope.scopeLabelEn, "内容工坊 / 调研流程");

  // Pinned pipeline stays anchored while viewing another canvas or non-canvas tab
  const pinnedScope = resolveBottomDockScope({
    pinnedGraphId: "g1",
    pinnedRunId: "run-99",
    activeCanvasGraphId: "g2",
    activeProjectId: "proj-a",
    prevProjectId: "proj-a",
    graphNames: { g1: "调研流程", g2: "发布流程" },
  });
  assert.equal(pinnedScope.mode, "pinned-graph");
  assert.equal(pinnedScope.pinnedGraphId, "g1");
  assert.equal(pinnedScope.pinnedRunId, "run-99");
  assert.equal(pinnedScope.effectiveGraphId, "g1");

  // Switching project automatically clears pinnedGraphId & pinnedRunId
  const switchedScope = resolveBottomDockScope({
    pinnedGraphId: "g1",
    pinnedRunId: "run-99",
    activeCanvasGraphId: "g3",
    activeProjectId: "proj-b",
    prevProjectId: "proj-a",
    graphNames: { g3: "新项目流程" },
  });
  assert.equal(switchedScope.projectChanged, true);
  assert.equal(switchedScope.mode, "follow-active-graph");
  assert.equal(switchedScope.pinnedGraphId, null);
  assert.equal(switchedScope.pinnedRunId, null);
  assert.equal(switchedScope.effectiveGraphId, "g3");
  assert.equal(switchedScope.scopeLabelZh, "当前产线 新项目流程");
  assert.equal(switchedScope.scopeLabelEn, "Pipeline: 新项目流程");

  // No pipeline at all -> 全部产线 / All Pipelines (with and without projectName)
  const allScope = resolveBottomDockScope({
    pinnedGraphId: null,
    pinnedRunId: null,
    activeCanvasGraphId: null,
    activeProjectId: "proj-b",
    prevProjectId: "proj-b",
  });
  assert.equal(allScope.projectName, null);
  assert.equal(allScope.pipelineName, null);
  assert.equal(allScope.scopeLabelZh, "全部产线");
  assert.equal(allScope.scopeLabelEn, "All Pipelines");

  const allScopeWithProject = resolveBottomDockScope({
    pinnedGraphId: null,
    pinnedRunId: null,
    activeCanvasGraphId: null,
    activeProjectId: "proj-b",
    activeProjectName: "内容工坊",
    prevProjectId: "proj-b",
  });
  assert.equal(allScopeWithProject.projectName, "内容工坊");
  assert.equal(allScopeWithProject.pipelineName, null);
  assert.equal(allScopeWithProject.scopeLabelZh, "内容工坊 / 全部产线");
  assert.equal(allScopeWithProject.scopeLabelEn, "内容工坊 / All Pipelines");

  // Never fake-0 while reconnecting
  assert.deepEqual(
    formatBottomDockCount({ count: 0, connected: true, reconnecting: false }),
    { label: "0", known: true, stale: false, numericValue: 0 },
  );
  assert.deepEqual(
    formatBottomDockCount({ count: 0, connected: true, reconnecting: true, lastKnownCount: 3 }),
    { label: "3?", known: false, stale: true, numericValue: 3 },
  );
  assert.deepEqual(
    formatBottomDockCount({ count: 0, connected: false, lastKnownCount: null }),
    { label: "—", known: false, stale: true, numericValue: null },
  );
});
