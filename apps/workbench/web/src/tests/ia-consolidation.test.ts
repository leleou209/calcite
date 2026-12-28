/** Track 1C · 5-Tab 信息架构收口 + 图与版本 Hub + 运行室 Hub 静态契约与回归门禁。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  readWorkbenchPagesSources,
  readWorkbenchShellSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";

const webRoot = resolve(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

test("1C-1 IDE 顶栏收口：左上收放图标 + 中区多页签槽位 + 右区快捷入口（项目/分支/版本收进左侧上段书签）", () => {
  const shell = read("components/Shell.tsx");
  const sidebar = read("components/LeftWorkspaceSidebar.tsx");

  // 彻底移除 ⋯ 进阶工具与溢出菜单
  assert.doesNotMatch(shell, /topbar-more-btn/);
  assert.doesNotMatch(shell, /topbar-more-menu/);
  assert.doesNotMatch(shell, /EXTRA_PAGES/);
  assert.doesNotMatch(shell, /NARROW_OVERFLOW_PAGES/);
  assert.doesNotMatch(shell, /className="[^"]*new-graph-btn/);

  // 顶栏左区仅留方解石应用主菜单单图标，中区托管多页签槽位，右区保留 Radix 内置组件菜单
  assert.match(shell, /data-testid="topbar-app-menu-btn"/);
  assert.match(shell, /testId="topbar-app-menu"/);
  assert.match(shell, /props\.tabBar/);
  assert.match(shell, /testId="topbar-builtin-menu"/);
  assert.doesNotMatch(shell, /data-testid="topbar-run-btn"/);
  assert.doesNotMatch(shell, /data-testid="topbar-governance-btn"/);

  // 分支/版本号/新建图包收口至左侧工作区上段书签
  assert.match(sidebar, /server\.branches\.length > 1 &&/);
  assert.match(sidebar, /testId="branch-select"/);
  assert.match(sidebar, /data-testid="topbar-version-pill"/);
  assert.match(sidebar, /data-testid="sidebar-new-graph-btn"/);
});

test("1C-2 图与版本 Hub（GraphManagementHub）：Settings 风格 3 子页签 + 分支管理 + 快速存档", () => {
  const pages = readWorkbenchPagesSources();
  assert.match(pages, /export function GraphManagementHub/);
  assert.match(pages, /export function BranchManager/);
  assert.match(pages, /export function StudioGallery/);
  assert.match(pages, /export function VersionsPage/);

  const hubBlock = read("features/graphs/GraphManagementHub.tsx");
  assert.match(hubBlock, /data-testid="graph-management-hub"/);
  assert.match(hubBlock, /data-testid="graph-tab-gallery"/);
  assert.match(hubBlock, /data-testid="graph-tab-versions"/);
  assert.match(hubBlock, /data-testid="graph-tab-branches"/);
  assert.match(hubBlock, /<StudioGallery \{\.\.\.props\} embedded \/>/);
  assert.match(hubBlock, /<VersionsPage \{\.\.\.props\} embedded \/>/);
  assert.match(hubBlock, /<BranchManager \{\.\.\.props\} embedded \/>/);

  const versionsFile = read("features/graphs/GraphVersionsPage.tsx");
  const branchBlock = versionsFile.slice(versionsFile.indexOf("export function BranchManager"));
  assert.match(branchBlock, /data-testid="branch-fork-form"/);
  assert.match(branchBlock, /data-testid="branch-fork-name-input"/);
  assert.match(branchBlock, /testId="branch-fork-node-select"/);
  assert.match(branchBlock, /rpc<Branch>\("branch\.fork"/);
  assert.match(branchBlock, /"branch\.switch"/);
  assert.match(branchBlock, /"branch\.promote"/);
  assert.match(branchBlock, /setSection\("run", "diff"\)/);

  // VersionsPage 具备快速存档按钮
  const versionsBlock = versionsFile.slice(
    versionsFile.indexOf("export function VersionsPage"),
    versionsFile.indexOf("export function BranchManager"),
  );
  assert.match(versionsBlock, /data-testid="versions-save-snapshot-btn"/);
});

test("1C-3 运行室 Hub（RunRoomHub）：4 子页签 + 定制启动弹窗 + 查看产物联动 + 任意两次运行/分支双模对比", () => {
  const pages = readWorkbenchPagesSources();
  assert.match(pages, /export function RunRoomHub/);
  assert.match(pages, /export function RunAndBranchCompare/);
  assert.match(pages, /export function RunHistory/);
  assert.match(pages, /export function Artifacts/);
  assert.match(pages, /export function BranchDiff/);
  assert.match(pages, /export function Supervise/);
  assert.match(pages, /export function RunLaunch/);

  const overviewFile = read("features/runs/tabs/RunOverviewAndLaunchTab.tsx");
  const runRoomBlock = overviewFile.slice(overviewFile.indexOf("export function RunRoomHub"));
  assert.match(runRoomBlock, /data-testid="run-room-hub"/);
  assert.match(runRoomBlock, /data-testid="runroom-tab-history"/);
  assert.match(runRoomBlock, /data-testid="runroom-tab-artifacts"/);
  assert.match(runRoomBlock, /data-testid="runroom-tab-diff"/);
  assert.match(runRoomBlock, /data-testid="runroom-tab-approvals"/);
  assert.match(runRoomBlock, /data-testid="runroom-approvals-badge"/);
  assert.match(runRoomBlock, /data-testid="runroom-custom-launch-btn"/);
  assert.match(runRoomBlock, /data-testid="runroom-custom-launch-modal"/);
  assert.match(runRoomBlock, /<RunLaunch[\s\S]*?embedded/);
  assert.match(runRoomBlock, /onOpenArtifactsForRun=/);
  assert.match(runRoomBlock, /preferredRunId=\{selectedArtifactRunId\}/);

  // RunHistory 提供「查看产物」直达入口
  const historyBlock = read("features/runs/tabs/RunHistoryTab.tsx");
  assert.match(historyBlock, /data-testid="history-view-artifacts-btn"/);
  assert.match(historyBlock, /查看产物/);

  // RunAndBranchCompare 支持双模式 + 并行 run.view 拉取与费用/节点差值
  const diffFile = read("features/runs/tabs/RunDiffTab.tsx");
  const compareBlock = diffFile.slice(diffFile.indexOf("export function RunAndBranchCompare"));
  assert.match(compareBlock, /data-testid="compare-mode-runs"/);
  assert.match(compareBlock, /data-testid="compare-mode-branches"/);
  assert.match(compareBlock, /testId="run-compare-a"/);
  assert.match(compareBlock, /testId="run-compare-b"/);
  assert.match(compareBlock, /Promise\.all\(\[\s*props\.transport\.rpc<RunView>\("run\.view"/);
  assert.match(compareBlock, /data-testid="run-compare-summary"/);
  assert.match(compareBlock, /data-testid="run-compare-nodes"/);
  assert.match(compareBlock, /<BranchDiff \{\.\.\.props\} embedded \/>/);

  // 保留 ReactMarkdown 注释门禁
  assert.match(pages, /ReactMarkdown/);
});

test("1C-4 App 路由与样式护栏：多页签 + 下边栏运行室 + 左侧三段书签 + CSS 护栏完好", () => {
  const app = readWorkbenchShellSources();
  assert.match(app, /case "gallery":\s*case "versions":\s*case "branches":\s*return <GraphManagementHub/);
  assert.match(app, /case "prefabs":[\s\S]*?<PrefabFactory/);
  // 运行室 4 子域整合进底部控制台 renderRunRoomConsoleTab
  assert.match(app, /renderRunRoomTab=\{renderRunRoomConsoleTab\}/);
  assert.match(app, /<RunHistory[\s\S]*?embedded/);
  assert.match(app, /<Artifacts[\s\S]*?embedded/);
  assert.match(app, /<RunAndBranchCompare[\s\S]*?embedded/);
  assert.match(app, /<Supervise[\s\S]*?embedded/);
  assert.match(app, /(?:onBranchChange:\s*\(id: string\) => void changeBranch\(id\)|handleCanvasBranchChange\s*=\s*useStableCallback\(\(id: string\) => void ws\.changeBranch\(id\)\))/);
  assert.match(app, /(?:onSaveSnapshot:\s*\(\) => setSnapshotModalOpen\(true\)|handleCanvasSaveSnapshot\s*=\s*useStableCallback\(\(\) => setSnapshotModalOpen\(true\)\))/);
  assert.match(app, /!\["gallery", "prefabs", "versions", "branches"\]\.includes\((?:interactionState|ui)\.subpage\)/);

  const css = readWorkbenchStylesBundle();
  assert.match(css, /--canvas-bg:\s*#F2EFE6;/);
  assert.match(css, /--canvas-dot:\s*#D5CEBE;/);
  assert.match(css, /\.calcite-flow-canvas\[data-panning="true"\] \.react-flow__pane\s*\{\s*cursor:\s*grab;\s*\}/);
  assert.doesNotMatch(css, /clip-path:\s*polygon/);
  assert.doesNotMatch(css, /\.view-pill\.nav-(?:canvas|graphs|factory|runroom|settings)[^{]*\{\s*display:\s*none/);
});
