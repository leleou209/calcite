import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readAssistantUnitSources,
  readWorkbenchShellSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import { resolve } from "node:path";

const webRoot = resolve(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

test("AI 助手「模型设置」走 App 的页签通道并收起右侧抽屉，不再只改 section", () => {
  const drawer = readAssistantUnitSources();
  assert.match(drawer, /onOpenSettings\?: \(\) => void;/);
  assert.doesNotMatch(drawer, /interactionStore\.setSection\("settings", "connection"\);\s*\n\s*\}\}\s*\n\s*>\s*\n\s*\{L\("模型设置"/);
  const app = readWorkbenchShellSources();
  assert.match(app, /openModelSettingsFromAssistant = useStableCallback\(\(\) => \{\s*closeRightDock\(\);\s*(?:tabs\.)?openKindTab\("settings"\);/);
  assert.match(app, /onOpenSettings=\{(?:props\.)?onOpenModelSettings\}|onOpenSettings=\{openModelSettingsFromAssistant\}/);
  assert.match(app, /onOpenModelSettings=\{openModelSettingsFromAssistant\}/);
});

test("左侧挤压式常驻栏与顶栏多页签联动：传入 tabs/activeTabId，4 书签（项目/资源/搜索/Git），节点库下沉画布", () => {
  const app = readWorkbenchShellSources();
  assert.match(app, /tabs=\{(?:tabs\.)?tabState\.tabs\}\s+activeTabId=\{(?:tabs\.)?tabState\.activeTabId\}/);
  const sidebar = read("components/LeftWorkspaceSidebar.tsx");
  assert.match(sidebar, /isTabOpen\(/);
  assert.match(sidebar, /isTabActive\(/);
  assert.match(sidebar, /data-tab-open=/);
  assert.match(sidebar, /sidebar-open-dot/);
  assert.match(sidebar, /left-rail-search/);
  assert.match(sidebar, /left-rail-scm/);
  assert.doesNotMatch(sidebar, /left-rail-nodes/);
  assert.match(sidebar, /left-sidebar-pin-btn/);
  assert.match(sidebar, /onOpenFile=\{\(req\) => props\.onOpenFile\(req\)\}/);
  const canvasDrawer = read("units/canvas/view/CanvasNodesDrawer.tsx");
  assert.match(canvasDrawer, /canvas-nodes-drawer-btn/);
  assert.match(canvasDrawer, /canvas-nodes-drawer/);
  const css = readWorkbenchStylesBundle();
  assert.match(css, /\.sidebar-open-dot\s*\{/);
});
