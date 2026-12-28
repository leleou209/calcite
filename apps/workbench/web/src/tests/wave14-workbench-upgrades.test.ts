/** Wave 14 · 前端单测：键鼠动态光标与拉框多选、三侧面板可拖拽拉伸、新建目录、MCP 仓库、Office 工作室与脚本试跑沙箱。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readCanvasUnitSources,
  readEditorsAndTerminalUnitSources,
  readInspectorUnitSources,
  readKnowledgeAndResourcesUnitSources,
  readToolsUnitSources,
  readWorkbenchPagesSources,
  readWorkbenchShellSources,
} from "./support/read-sources.ts";
import { clampPanelSizes, DEFAULT_PANEL_SIZES } from "../lib/canvas-prefs.ts";

import { resolve } from "node:path";
const webRoot = resolve(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

test("W14-1 面板拉伸尺寸钳制与默认值", () => {
  assert.deepEqual(clampPanelSizes(undefined), DEFAULT_PANEL_SIZES);
  const clamped = clampPanelSizes({ leftDrawerWidth: 50, rightDrawerWidth: 9999, bottomConsoleHeight: 10 });
  assert.equal(clamped.leftDrawerWidth, 200);
  assert.equal(clamped.rightDrawerWidth, 960);
  assert.equal(clamped.bottomConsoleHeight, 140);
  // 左栏默认收窄到 232；旧默认 280 的存档视为“从未手动调过”，自动迁移到新默认，自定义宽度原样保留。
  assert.equal(DEFAULT_PANEL_SIZES.leftDrawerWidth, 232);
  assert.equal(clampPanelSizes({ leftDrawerWidth: 280 }).leftDrawerWidth, 232);
  assert.equal(clampPanelSizes({ leftDrawerWidth: 300 }).leftDrawerWidth, 300);
});

test("W14-2 画布键鼠动态光标：默认箭头 + 左键拉框多选 + 中键/Space 平移 + 全套快捷键", () => {
  const canvas = readCanvasUnitSources();
  assert.match(canvas, /\.calcite-flow-canvas \.react-flow__pane \{ cursor: default; \}/);
  assert.match(canvas, /\.calcite-flow-canvas\.space-panning \.react-flow__pane \{ cursor: grab; \}/);
  assert.match(canvas, /\.calcite-flow-canvas \.react-flow__handle \{ cursor: crosshair !important;/);
  assert.match(canvas, /panOnDrag=\{spacePanning \? \[0, 1\] : \[1\]\}/);
  assert.match(canvas, /selectionOnDrag=\{!spacePanning\}/);
  assert.match(canvas, /selectionMode=\{SelectionMode\.Partial\}/);
  assert.match(canvas, /canvas-shortcuts-popover/);
  assert.match(canvas, /moveNodesDelta/);
});

test("W14-3 三侧面板分割条、新建工作目录/文件夹、MCP 仓库、Office 工作室与脚本试跑沙箱接线", () => {
  const app = readWorkbenchShellSources();
  assert.match(app, /splitter-right-drawer/);
  assert.match(app, /toggleLeftSidebar/);

  const sidebar = read("components/LeftWorkspaceSidebar.tsx");
  assert.match(sidebar, /splitter-left-sidebar/);

  const res = readKnowledgeAndResourcesUnitSources();
  assert.match(res, /splitter-left-drawer/);
  assert.match(res, /resource-mkdir-btn/);
  assert.match(res, /mounts\.mkdir/);

  const consoleSrc = read("components/BottomConsole.tsx");
  assert.match(consoleSrc, /splitter-bottom-console/);

  const projModal = readWorkbenchShellSources();
  assert.match(projModal, /project-mode-create/);
  assert.match(projModal, /project-prune-btn/);
  assert.match(projModal, /project\.prune/);

  const pages = readWorkbenchPagesSources();
  assert.match(pages, /settings-tab-tools/);
  assert.match(pages, /<ToolsMcpMenu/);

  const mcpMenu = readToolsUnitSources();
  assert.match(mcpMenu, /tools-mcp-center/);
  assert.match(mcpMenu, /tools\.import_mcp_json/);
  assert.doesNotMatch(mcpMenu, /<select\b/);

  const office = readEditorsAndTerminalUnitSources();
  assert.match(office, /editor-office-pane/);
  assert.match(office, /mounts\.parse_office/);
  assert.doesNotMatch(office, /<select\b/);

  const editor = readEditorsAndTerminalUnitSources();
  assert.match(editor, /<OfficeStudioPane/);
  assert.match(editor, /editor-script-dryrun-btn/);
  assert.match(editor, /script\.dry_run/);

  const insp = readInspectorUnitSources();
  assert.match(insp, /inspector-mcp-grants/);
  assert.match(insp, /inspector-system-op-form/);
});
