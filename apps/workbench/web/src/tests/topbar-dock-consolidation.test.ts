/** 顶栏右区收口 + 电脑操控急停红点内嵌 + 右侧 AI 助手/治理统一滑块抽屉 + 左下角精简图标控制坞回归单测。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { clampPanelSizes } from "../lib/canvas-prefs.ts";
import { formatSnapshotMessage, suggestSnapshotTitle } from "../lib/snapshot-title.ts";
import {
  readAssistantUnitSources,
  readBottomConsoleUnitSources,
  readCanvasUnitSources,
  readWorkbenchShellSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import {
  activateTab,
  closeTab,
  createEmptyTabState,
  makeCanvasTabId,
  makeVersionsTabId,
  openOrFocusTab,
  syncCanvasTabsWithGraphs,
} from "../lib/workbench-tabs.ts";
import type { Topology } from "../types.ts";

const webRoot = resolve(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

test("顶栏右区仅保留 怎么用 / 内置组件 / AI 助手，电脑操控急停红点内嵌于内置组件下拉菜单", () => {
  const shell = read("components/Shell.tsx");
  assert.match(shell, /data-testid="topbar-guide-btn"/);
  assert.match(shell, /data-testid="topbar-builtin-menu-btn"/);
  assert.match(shell, /data-testid="topbar-ai-btn"/);

  // 独立运行按钮、独立治理按钮与独立急停药丸已移出顶栏右区
  assert.doesNotMatch(shell, /data-testid="topbar-run-btn"/);
  assert.doesNotMatch(shell, /data-testid="topbar-governance-btn"/);
  assert.doesNotMatch(shell, /className=\{`topbar-estop-btn/);

  // 电脑操控项内嵌行内红点急停 trailingAction
  assert.match(shell, /key:\s*"desktop"[\s\S]*?trailingAction:/);
  assert.match(shell, /testId:\s*"topbar-desktop-estop-btn"/);
  assert.match(shell, /dot:\s*true/);
  assert.match(shell, /topbar-estop-indicator-dot/);

  // 急停红点必须作为 DropdownMenu.Item 兄弟节点渲染，防止点击误触父菜单导航
  const ui = read("components/CalciteUi.tsx");
  assert.match(ui, /className="calcite-menu-row"/);

  // 滑块不得被 .assistant-title > div 的纵向 flex 规则挤压折行
  const css = readWorkbenchStylesBundle();
  assert.match(css, /\.assistant-title > div:not\(\.right-dock-slider\)/);
});

test("右侧抽屉统一容器：顶部 AI 助手 / 治理滑块切换 + 960px 扩展宽度上限 + 容器自适应", () => {
  const slider = read("components/RightDockModeSlider.tsx");
  assert.match(slider, /data-testid="right-dock-mode-slider"/);
  assert.match(slider, /data-testid="dock-tab-assistant"/);
  assert.match(slider, /data-testid="dock-tab-governance"/);

  const app = readWorkbenchShellSources();
  assert.match(app, /data-testid="ai-assistant-drawer"/);
  assert.match(app, /data-dock-mode=\{(?:props\.)?rightDockMode\}/);
  assert.match(app, /onSwitchDockMode=\{switchRightDockMode\}/);
  assert.match(app, /dockSwitcher=\{<RightDockModeSlider mode="governance"/);
  assert.doesNotMatch(app, /data-testid="splitter-governance-drawer"/);

  // 宽度扩展能力提升至 960px
  assert.equal(clampPanelSizes({ rightDrawerWidth: 820 }).rightDrawerWidth, 820);
  assert.equal(clampPanelSizes({ rightDrawerWidth: 1400 }).rightDrawerWidth, 960);

  const govCss = read("components/governance.css");
  assert.match(govCss, /container-type:\s*inline-size;/);
  assert.match(govCss, /@container \(max-width:\s*720px\)/);
  assert.match(govCss, /@container \(max-width:\s*520px\)/);
});

test("左下角浮动控制坞：单行图标化工具栏 + 高亮运行按钮 + 定制启动图标入口（去掉冗余快捷键文字按钮）", () => {
  const canvas = readCanvasUnitSources();
  assert.match(canvas, /data-testid="canvas-floating-dock"/);
  assert.match(canvas, /data-testid="studio-add-node-btn"/);
  assert.match(canvas, /data-testid="studio-quick-run-btn"/);
  assert.match(canvas, /data-testid="studio-custom-launch-btn"/);
  assert.match(canvas, /className="canvas-dock-run-btn"/);
  assert.doesNotMatch(canvas, /data-testid="studio-shortcuts-btn"/);
});

test("VS Code / 浏览器风格 IDE 骨架：无边框顶栏多页签 + 左侧三段书签与左下齿轮 + 下边栏运行室 + 画布存档图标与弹框", () => {
  const shell = read("components/Shell.tsx");
  assert.doesNotMatch(shell, /id:\s*"graphs"/);
  assert.match(shell, /data-testid="topbar-app-menu-btn"/);
  assert.match(shell, /testId="topbar-app-menu"/);
  assert.doesNotMatch(shell, /data-testid="topbar-project-anchor"/);
  assert.doesNotMatch(shell, /activeComponentLabel/);
  // U02 / AG-01：Shell.tsx 内联 <style>{W6_TOPBAR_CSS}</style> 已彻底移除
  assert.doesNotMatch(shell, /<style\b/);

  const tabBar = read("components/WorkbenchTabBar.tsx");
  assert.match(tabBar, /data-testid="wb-tabbar"/);
  assert.match(tabBar, /data-testid="wb-tab-add-btn"/);
  assert.match(tabBar, /data-tab-scope=\{scope\}/);
  assert.match(tabBar, /data-tab-child-docked=\{isDockedVersionsChild \? "true" : undefined\}/);
  assert.match(tabBar, /useHorizontalWheelStrip/);
  assert.match(tabBar, /data-testid="wb-tabbar-scroll-left"/);
  assert.match(tabBar, /data-testid="wb-tabbar-scroll-right"/);
  assert.match(tabBar, /className="wb-tabbar-scroll-shell"/);

  const topDockHost = read("features/workbench-dock/TopLevelTabDockHost.tsx");
  assert.match(topDockHost, /attachDelegatedHorizontalWheel\(el,\s*"\.dv-tabs-container"\)/);
  const modalHeader = read("features/editors/EditorModalHeader.tsx");
  assert.match(modalHeader, /useHorizontalWheelStrip/);

  const sidebar = read("components/LeftWorkspaceSidebar.tsx");
  assert.match(sidebar, /data-testid="left-rail-workspace"/);
  assert.match(sidebar, /data-testid="left-rail-resources"/);
  assert.match(sidebar, /data-testid="left-rail-search"/);
  assert.match(sidebar, /data-testid="left-rail-scm"/);
  assert.doesNotMatch(sidebar, /data-testid="left-rail-nodes"/);
  assert.match(sidebar, /data-testid="left-rail-account-btn"/);
  assert.match(sidebar, /data-testid="left-rail-settings-btn"/);
  assert.match(sidebar, /data-testid="left-sidebar-unified-head"/);
  assert.match(sidebar, /data-testid="left-sidebar-collapse-btn"/);
  assert.match(sidebar, /className="sidebar-tree-spine"/);
  assert.match(sidebar, /data-testid="sidebar-project-prefabs-btn"/);
  assert.match(sidebar, /data-testid="sidebar-active-history-btn"/);

  const canvasNodesDrawer = read("units/canvas/view/CanvasNodesDrawer.tsx");
  assert.match(canvasNodesDrawer, /data-testid="canvas-nodes-drawer-btn"/);
  assert.match(canvasNodesDrawer, /data-testid="canvas-nodes-drawer"/);
  assert.match(canvasNodesDrawer, /data-testid="sidebar-open-factory-btn"/);

  const bottomConsole = readBottomConsoleUnitSources();
  assert.match(bottomConsole, /const RUNROOM_TABS:\s*readonly RunRoomConsoleTab\[\] = \["history", "artifacts", "diff", "approvals"\]/);
  assert.match(bottomConsole, /data-testid="console-approvals-badge"/);

  const canvas = readCanvasUnitSources();
  assert.match(canvas, /data-testid="topbar-snapshot-btn"/);
  assert.match(canvas, /canvas-dock-save-btn/);

  const css = readWorkbenchStylesBundle();
  assert.match(css, /\.btn-ai\s*\{[\s\S]*?border:\s*1px solid transparent;[\s\S]*?background:\s*transparent;/);
  assert.match(css, /\.topbar-browser-btn\s*\{[\s\S]*?border:\s*1px solid transparent;[\s\S]*?background:\s*transparent;/);
  assert.match(css, /\.wb-tab\s*\{[\s\S]*?min-width:\s*64px;[\s\S]*?max-width:\s*188px;/);
  assert.match(css, /\.wb-tabbar-scroll-shell\b/);
  assert.match(css, /\.wb-tabbar-scroll-btn\b/);
  assert.match(css, /\.wb-tabbar-strip > \.wb-tab\s*\{[\s\S]*?flex:\s*0 0 auto;/);
  // 悬停单个页签不得修改 flex-basis 导致兄弟页签联动撑开
  assert.doesNotMatch(css, /\.wb-tab:hover\s*\{[^}]*flex-basis:/);
  // 左侧侧边栏采用挤压式 Push Layout（flex 行内常驻，零遮挡代码/差异/画布）
  assert.match(css, /\.left-workspace-shell\s*\{[\s\S]*?flex:\s*0 0 auto;/);
  assert.match(css, /\.left-sidebar-pane\s*\{[\s\S]*?position:\s*relative;[\s\S]*?flex:\s*0 0 auto;/);
  // 右侧 AI 助手 / 属性抽屉必须分层悬浮（position: absolute; right: 0）且平滑滑入滑出，禁止挤压画布变形
  assert.match(css, /\.right-drawer\s*\{[\s\S]*?position:\s*absolute;[\s\S]*?right:\s*0;/);
  assert.match(css, /\.right-drawer\.drawer-hidden\s*\{[\s\S]*?transform:\s*translateX\(100%\);/);
  assert.match(css, /\.right-drawer\.is-resizing\s*\{[\s\S]*?transition:\s*none !important;/);
  assert.match(css, /@keyframes ui-pane-enter/);
  assert.match(css, /@keyframes calcite-popover-in/);
  assert.match(css, /@keyframes calcite-modal-in/);

  // 真实方解石图标（主菜单入口）+ ZCode 风格悬停浮签 + 激活态底条与高对比变量 + 去重门禁
  const brand = read("components/icons/brand.tsx");
  assert.match(brand, /calcite-icon\.png/);
  assert.doesNotMatch(shell, /className="brand-name"/);
  assert.match(shell, /data-testid="app-menu-tip"/);
  assert.match(tabBar, /wb-tab-icon-hover/);
  assert.match(tabBar, /className="wb-tab-tip"/);
  assert.doesNotMatch(tabBar, /zcode-hover-tip/);
  assert.match(css, /\.wb-tab\.active::after/);
  assert.match(css, /--topbar-active-bg:/);
  assert.match(css, /\.wb-tab\[data-tab-scope="graph"\] \+ \.wb-tab\[data-tab-scope="workspace"\]/);

  const assistant = readAssistantUnitSources();
  assert.doesNotMatch(assistant, /\$\{activeThreadTitle\} · \$\{L\(currentTierMeta\.label/);

  const app = readWorkbenchShellSources();
  assert.match(app, /onSaveSnapshot=\{handleCanvasSaveSnapshot\}|onSaveSnapshot=\{\(\) => setSnapshotModalOpen\(true\)\}/);
  assert.match(app, /handleCanvasSaveSnapshot = useStableCallback\(\(\) => setSnapshotModalOpen\(true\)\)/);
  assert.match(app, /<SnapshotModal[\s\S]*?onConfirm=\{async \(message\) => \{[\s\S]*?await (?:props\.)?saveSnapshot\(message\);/);

  // 多标签页纯逻辑验证：复数产线画布共存、版本父子紧邻停靠、切换、关闭自动回退、产线重命名/删除同步
  let st = createEmptyTabState();
  st = openOrFocusTab(st, { id: makeCanvasTabId("g1"), kind: "canvas", graphId: "g1", title: "产线 A" });
  st = openOrFocusTab(st, { id: makeCanvasTabId("g2"), kind: "canvas", graphId: "g2", title: "产线 B" });
  st = openOrFocusTab(st, { id: "editor", kind: "editor", title: "编辑器" });
  st = openOrFocusTab(st, { id: "factory", kind: "factory", title: "预制件工厂" });
  assert.equal(st.tabs.length, 4);
  assert.equal(st.activeTabId, "factory");

  // 打开 g1 的版本与分支页签时，紧贴父画布 canvas:g1 右侧停靠，而非追加到末尾
  st = openOrFocusTab(st, {
    id: makeVersionsTabId("g1"),
    kind: "versions",
    graphId: "g1",
    title: "产线 A · 版本与分支",
  });
  assert.deepEqual(
    st.tabs.map((item) => item.id),
    ["canvas:g1", "versions:g1", "canvas:g2", "editor", "factory"],
  );
  assert.equal(st.activeTabId, "versions:g1");
  st = closeTab(st, "versions:g1");
  assert.equal(st.tabs.length, 4);

  // 重复打开已存在页签不新增重复项，仅激活聚焦
  st = openOrFocusTab(st, { id: makeCanvasTabId("g1"), kind: "canvas", graphId: "g1", title: "产线 A" });
  assert.equal(st.tabs.length, 4);
  assert.equal(st.activeTabId, "canvas:g1");

  // 同步产线重命名、删除与草稿脏点
  st = syncCanvasTabsWithGraphs(
    st,
    [{ graphId: "g1", name: "产线 A-改名" }],
    "g1",
    true,
  );
  assert.equal(st.tabs.length, 3);
  assert.equal(st.tabs[0]?.title, "产线 A-改名");
  assert.equal(st.tabs[0]?.dirty, true);

  // 关闭当前激活标签自动回退到相邻标签
  st = activateTab(st, "editor");
  assert.equal(st.activeTabId, "editor");
  st = closeTab(st, "editor");
  assert.equal(st.tabs.length, 2);
  assert.equal(st.activeTabId, "factory");

  const topo = {
    graphId: "g1",
    name: "春季发布流程",
    version: 2,
    nodes: {
      a: { uid: "a", primitive: "source", overrides: {}, lifecycle: "active", execMode: "normal" },
      b: { uid: "b", primitive: "agent", overrides: {}, lifecycle: "active", execMode: "normal" },
      c: { uid: "c", primitive: "sink", overrides: {}, lifecycle: "archived", execMode: "normal" },
    },
    edges: [{ id: "e1", from: "a", to: "b", kind: "data" }],
  } as unknown as Topology;

  assert.equal(
    suggestSnapshotTitle({ topology: topo, graphName: "春季发布流程", nextVersion: 3, locale: "zh-CN" }),
    "春季发布流程 · v3（2 节点 / 1 连线）",
  );
  assert.equal(
    suggestSnapshotTitle({ topology: null, graphName: "空流程", nextVersion: 1, locale: "zh-CN" }),
    "空流程 · v1 初始版本",
  );
  assert.equal(
    suggestSnapshotTitle({ topology: null, graphName: "Empty Flow", nextVersion: 1, locale: "en-US" }),
    "Empty Flow · v1 Initial Version",
  );

  assert.equal(formatSnapshotMessage("春季发布 · v3", "补充多轮复核"), "春季发布 · v3 — 补充多轮复核");
  assert.equal(formatSnapshotMessage("春季发布 · v3", "   "), "春季发布 · v3");
  assert.equal(formatSnapshotMessage("   ", "仅标注说明"), "仅标注说明");
  assert.equal(formatSnapshotMessage("   ", ""), undefined);
});
