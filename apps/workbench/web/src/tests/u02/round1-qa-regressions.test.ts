/**
 * Round 1 Real-GUI QA regressions permanent test suite (Track R1-B).
 * - P1/U1: handleOffsetStyle & collapsedHandleOffset pixel-centered geometry.
 * - B-U1-02: SettingsWorkspacePages mounts CommanderDefaultPicker & preserves commanderDefault.
 * - B-U1-01: DataKnowledgeHub exposes all 4 subtabs (overview / vault / library / tables).
 * - A-01: NewGraphModal rejects illegal filename characters /[\\/:*?"<>|]/.
 * - A-04: syncCanvasTabsWithGraphs prunes stale canvas & versions tabs on graph deletion.
 * - B-U2-04: resolveTabDisplayTitle dynamically localizes builtin & versions tab titles.
 * - B-U2-07 / A-05 / A-06: inline editor Escape + capture-phase Ctrl+K / Ctrl+J + library Escape.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { Position } from "@xyflow/react";
import { collapsedHandleOffset, handleOffsetStyle } from "../../units/node/node-card-helpers.ts";
import {
  createEmptyTabState,
  makeCanvasTabId,
  makeVersionsTabId,
  openOrFocusTab,
  resolveTabDisplayTitle,
  syncCanvasTabsWithGraphs,
} from "../../lib/workbench-tabs.ts";

const WEB_SRC = resolve(import.meta.dirname, "..", "..");
const readSrc = (rel: string): string => readFileSync(resolve(WEB_SRC, rel), "utf8");

test("P1/U1: handleOffsetStyle uses calc(50% + Npx) centered offsets and edge anchors", () => {
  assert.deepEqual(handleOffsetStyle(Position.Left, 0), { left: -6, top: "calc(50% + 0px)" });
  assert.deepEqual(handleOffsetStyle(Position.Right, -24), { right: -6, top: "calc(50% + -24px)" });
  assert.deepEqual(handleOffsetStyle(Position.Right, 28), { right: -6, top: "calc(50% + 28px)" });
  assert.deepEqual(handleOffsetStyle(Position.Top, -14), { top: -6, left: "calc(50% + -14px)" });
  assert.deepEqual(handleOffsetStyle(Position.Bottom, 14), { bottom: -6, left: "calc(50% + 14px)" });

  assert.equal(collapsedHandleOffset(0, 1), 0);
  assert.deepEqual(
    [0, 1].map((i) => collapsedHandleOffset(i, 2)),
    [-5, 5],
  );
  assert.deepEqual(
    [0, 1, 2].map((i) => collapsedHandleOffset(i, 3)),
    [-10, 0, 10],
  );
  assert.deepEqual(
    [0, 1, 2, 3].map((i) => collapsedHandleOffset(i, 4)),
    [-10, -3, 3, 10],
  );
});

test("B-U2-04: resolveTabDisplayTitle dynamically localizes builtin kinds and versions suffix", () => {
  const builtinCases: Array<[string, string, string]> = [
    ["settings", "工作台设置", "Settings"],
    ["factory", "预制件工厂", "Prefab Factory"],
    ["missions", "任务作战室", "Missions"],
    ["data-knowledge", "数据知识库", "Data & Knowledge"],
    ["triggers", "定时任务与触发器", "Schedules & Triggers"],
    ["browser", "浏览器", "Browser"],
    ["desktop", "桌面操控", "Desktop Control"],
    ["app-specialists", "应用专员", "App Specialists"],
    ["editor", "编辑器", "Editor"],
    ["terminal", "终端", "Terminal"],
    ["gallery", "产线列表", "Pipelines"],
    ["knowledge", "知识库", "Knowledge"],
    ["collab-table", "协作表", "Collab Tables"],
    ["new-tab", "新建标签页", "New Tab"],
  ];

  for (const [kind, zh, en] of builtinCases) {
    assert.equal(resolveTabDisplayTitle({ kind, title: zh }, "en-US"), en, `${kind} zh->en`);
    assert.equal(resolveTabDisplayTitle({ kind, title: en }, "zh-CN"), zh, `${kind} en->zh`);
  }

  // Versions suffix flips dynamically while preserving pipeline name (including legacy `· 存档` titles)
  assert.equal(
    resolveTabDisplayTitle({ kind: "versions", graphId: "g1", title: "Alpha Flow · 版本与分支" }, "en-US"),
    "Alpha Flow · Versions",
  );
  assert.equal(
    resolveTabDisplayTitle({ kind: "versions", graphId: "g1", title: "Alpha Flow · 存档" }, "en-US"),
    "Alpha Flow · Versions",
  );
  assert.equal(
    resolveTabDisplayTitle({ kind: "versions", graphId: "g1", title: "Alpha Flow · Versions" }, "zh-CN"),
    "Alpha Flow · 版本与分支",
  );
  assert.equal(
    resolveTabDisplayTitle({ kind: "versions", title: "版本与分支" }, "en-US"),
    "Versions & Branches",
  );
  assert.equal(
    resolveTabDisplayTitle({ kind: "versions", title: "版本 · 存档" }, "en-US"),
    "Versions & Branches",
  );

  // Canvas tab keeps user pipeline title verbatim
  assert.equal(
    resolveTabDisplayTitle({ kind: "canvas", graphId: "g1", title: "我的自定义产线" }, "en-US"),
    "我的自定义产线",
  );

  const tabBarSrc = readSrc("components/WorkbenchTabBar.tsx");
  assert.match(tabBarSrc, /export\s*\{\s*resolveTabDisplayTitle\s*\}/);
  assert.match(tabBarSrc, /const displayTitle = resolveTabDisplayTitle\(tab, locale\)/);
  assert.match(tabBarSrc, /<span className="wb-tab-title">\{tabLabel\}<\/span>/);
  assert.match(tabBarSrc, /role="tooltip">\s*<span>\{displayTitle\}<\/span>/);
  assert.match(tabBarSrc, /data-tab-scope=\{scope\}/);
  assert.match(tabBarSrc, /data-tab-child-docked=\{isDockedVersionsChild \? "true" : undefined\}/);
  assert.match(tabBarSrc, /title=\{nativeTitle\}/);
});

test("A-04: syncCanvasTabsWithGraphs prunes deleted canvas and versions tabs", () => {
  let state = createEmptyTabState();
  state = openOrFocusTab(state, { id: makeCanvasTabId("g1"), kind: "canvas", graphId: "g1", title: "One" });
  state = openOrFocusTab(state, { id: makeVersionsTabId("g1"), kind: "versions", graphId: "g1", title: "One · 版本与分支" });
  state = openOrFocusTab(state, { id: makeCanvasTabId("g2"), kind: "canvas", graphId: "g2", title: "Two" });
  state = openOrFocusTab(state, { id: makeVersionsTabId("g2"), kind: "versions", graphId: "g2", title: "Two · Versions" });
  state = openOrFocusTab(state, { id: "settings", kind: "settings", title: "Settings" });

  // Deleting g2 removes both canvas:g2 and versions:g2; renaming g1 updates both titles
  const afterDelete = syncCanvasTabsWithGraphs(state, [{ graphId: "g1", name: "One Renamed" }], "g1", false);
  assert.deepEqual(
    afterDelete.tabs.map((t) => t.id),
    ["canvas:g1", "versions:g1", "settings"],
  );
  assert.equal(afterDelete.tabs[0]?.title, "One Renamed");
  assert.equal(afterDelete.tabs[1]?.title, "One Renamed · 版本与分支");

  // During initial boot (pruneWhenEmpty omitted/false), empty graph list does not prune tabs
  const keptOnBoot = syncCanvasTabsWithGraphs(afterDelete, [], null, false);
  assert.equal(keptOnBoot.tabs.length, 3);

  // After boot (pruneWhenEmpty: true), deleting the last graph prunes remaining graph/versions tabs
  const afterDeleteAll = syncCanvasTabsWithGraphs(afterDelete, [], null, false, { pruneWhenEmpty: true });
  assert.deepEqual(
    afterDeleteAll.tabs.map((t) => t.id),
    ["settings"],
  );
});

test("B-U1-02: SettingsWorkspacePages mounts CommanderDefaultPicker and forwards commanderDefault", () => {
  const src = readSrc("features/graphs/SettingsWorkspacePages.tsx");
  assert.match(src, /import\s*\{\s*CommanderDefaultPicker,\s*type CommanderDefaultValue\s*\}\s*from\s*"\.\.\/models\/ModelSelector\.tsx"/);
  assert.match(src, /<CommanderDefaultPicker[\s\S]*?models=\{loadedModels\}[\s\S]*?value=\{defaults\.commanderDefault \?\? null\}[\s\S]*?onChange=\{\(next\) => void saveRouting\(\{ commanderDefault: next \}\)\}/);
  assert.match(src, /commanderDefault:\s*raw\.commanderDefault \?\? null/);
  assert.match(src, /commanderDefault:\s*"commanderDefault" in patch \? \(patch\.commanderDefault \?\? null\) : \(defaults\.commanderDefault \?\? null\)/);
  assert.doesNotMatch(src, /<style[\s>]/i);
});

test("B-U1-01: DataKnowledgeHub exposes all 4 direct subtabs", () => {
  const src = readSrc("components/DataKnowledgeHub.tsx");
  for (const id of ["dkh-tab-overview", "dkh-tab-vault", "dkh-tab-library", "dkh-tab-tables"]) {
    assert.match(src, new RegExp(`(?:data-testid=|testId:\\s*)"${id}"`), `missing ${id}`);
  }
  const segSrc = readSrc("ui-kit/motion/LiquidSegmentedControl.tsx");
  assert.match(segSrc, /data-testid=\{o\.testId\}/, "LiquidSegmentedControl must forward o.testId to DOM data-testid");
  assert.ok(src.split(/\r?\n/).length <= 650, "DataKnowledgeHub.tsx should remain compact");
  assert.doesNotMatch(src, /<style[\s>]/i);
});

test("A-01: NewGraphModal rejects illegal filename characters", () => {
  const src = readSrc("shell/modals/NewGraphModal.tsx");
  const m = src.match(/export const ILLEGAL_GRAPH_NAME_REGEX = \/(.+)\/;/);
  assert.ok(m, "ILLEGAL_GRAPH_NAME_REGEX must be exported in NewGraphModal.tsx");
  const regex = new RegExp(m[1]!);
  for (const bad of ["QA非法/名称", "a\\b", "a:b", "a*b", "a?b", 'a"b', "a<b", "a>b", "a|b", "QA非法/名称:*?<>|"]) {
    assert.equal(regex.test(bad), true, `expected reject: ${bad}`);
  }
  for (const ok of ["正常产线名", "My Workflow v2 (draft)", "client-research_01"]) {
    assert.equal(regex.test(ok), false, `expected allow: ${ok}`);
  }
  assert.match(src, /ILLEGAL_GRAPH_NAME_REGEX\.test\(trimmedName\)/);
});

test("B-U2-07 / A-05 / A-06: inline editor Escape + capture Ctrl+K / Ctrl+J + library Escape", () => {
  const editorSrc = readSrc("components/WorkbenchEditorModal.tsx");
  assert.doesNotMatch(editorSrc, /if \(!open \|\| props\.inline\) return;/);
  assert.match(editorSrc, /\.cm-tooltip-autocomplete/);
  assert.match(editorSrc, /event\.isComposing \|\| event\.keyCode === 229/);
  assert.match(editorSrc, /requestClose\(\);/);

  const canvasSrc = readSrc("units/canvas/interaction/canvas-shortcuts.ts");
  assert.match(canvasSrc, /window\.addEventListener\("keydown", onCmdPaletteCapture, \{ capture: true \}\)/);
  assert.match(canvasSrc, /if \(key === "escape" && !event\.isComposing && event\.keyCode !== 229 && libraryOpen\)/);

  const hotkeysSrc = readSrc("shell/useWorkbenchModalsAndHotkeys.ts");
  assert.match(hotkeysSrc, /window\.addEventListener\("keydown", onConsoleToggleCapture, \{ capture: true \}\)/);
  assert.match(hotkeysSrc, /matchesShortcut\(event,\s*"global\.toggleConsole"\)/);
  const registrySrc = readSrc("lib/shortcuts-registry.ts");
  assert.match(registrySrc, /"global\.toggleConsole"[\s\S]*?"Mod\+J"/);
});
