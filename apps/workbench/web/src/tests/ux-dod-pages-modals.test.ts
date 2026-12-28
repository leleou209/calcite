/** Track W4 · Pages / Modals / Settings / Shell / App / Styles UX DoD 回归门禁测试。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readCanvasUnitSources,
  readModelsAndProxyUnitSources,
  readToolsUnitSources,
  readWorkbenchShellSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import { resolve } from "node:path";
import { DemoDaemon } from "../api/demo-daemon.ts";
import { THEME_PRESETS, resolveTheme } from "../lib/theme-prefs.ts";
import type { Topology } from "../types.ts";

const webRoot = resolve(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

test("P0-1 StudioGallery.submitRename：调用 graph.load（禁止 graph.get）并在校验成功与 onRefresh 后提示成功", async () => {
  const pages = read("features/graphs/StudioGalleryPage.tsx");
  const renameBlock = pages.slice(
    pages.indexOf("const submitRename = async"),
    pages.indexOf("const requestDeleteGraph ="),
  );
  assert.ok(renameBlock.length > 100, "应定位到 StudioGallery.submitRename");
  assert.doesNotMatch(renameBlock, /"graph\.get"/, "严禁调用不存在的 graph.get");
  assert.match(renameBlock, /rpc<[^>]*>\("graph\.load",\s*\{\s*graphId:\s*graph\.graphId\s*\}\)/);
  assert.match(renameBlock, /"graph\.apply"/);
  assert.match(renameBlock, /res\.ok === false/);
  const refreshIdx = renameBlock.indexOf("await props.onRefresh()");
  const notifyIdx = renameBlock.indexOf('notify(`已将产线重命名为');
  assert.ok(refreshIdx > 0 && notifyIdx > refreshIdx, "必须先 await props.onRefresh() 再弹成功提示");

  // 端到端 DemoDaemon 验证：graph.load → graph.apply(update_graph_meta) 真生效
  const demo = new DemoDaemon();
  const loaded = await demo.rpc<{ graph: Topology }>("graph.load", { graphId: "engineering-line" });
  const applied = await demo.rpc<{ ok: boolean; graph: Topology }>("graph.apply", {
    graphId: "engineering-line",
    baseVersion: loaded.graph.version,
    idempotencyKey: "ux-dod-rename-test",
    commitMode: "draft",
    ops: [{ op: "update_graph_meta", patch: { name: "重命名验证产线" } }],
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.graph.name, "重命名验证产线");
});

test("P1-3 NewGraphModal：提交前严格校验 graphId 格式，拒绝非法字符并显示中文错误", () => {
  const modalBlock = read("shell/modals/NewGraphModal.tsx");
  assert.match(modalBlock, /\/\^\[a-zA-Z0-9\]\[a-zA-Z0-9_-\]\{0,63\}\$\//);
  assert.match(
    modalBlock,
    /产线标识仅支持字母、数字、短横线\(-\)和下划线\(_\)，且必须以字母或数字开头/,
  );
  const regexIdx = modalBlock.indexOf("GRAPH_ID_REGEX.test(trimmedId)");
  const rpcIdx = modalBlock.indexOf('"workspace.create_graph"');
  assert.ok(regexIdx > 0 && rpcIdx > regexIdx, "格式校验必须在调用 workspace.create_graph 之前执行");

  const re = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
  assert.equal(re.test("graph-demo_01"), true);
  assert.equal(re.test("A"), true);
  assert.equal(re.test("-starts-with-dash"), false);
  assert.equal(re.test("_starts_with_underscore"), false);
  assert.equal(re.test("中文流程"), false);
  assert.equal(re.test("has space"), false);
  assert.equal(re.test("bad/slash"), false);
  assert.equal(re.test("a".repeat(65)), false);
});

test("P1-4 删除当前活跃图：清理幽灵拓扑且 refresh() 先检查 workspace.list_graphs 绝不对已删图发 graph.load", () => {
  const pages = read("features/graphs/StudioGalleryPage.tsx");
  const deleteBlock = pages.slice(
    pages.indexOf("const requestDeleteGraph ="),
    pages.indexOf("const createAssistantLoop ="),
  );
  assert.match(deleteBlock, /"workspace\.delete_graph"/);
  assert.match(deleteBlock, /server\.workspaceGraphs\.filter\(\(g\) => g\.graphId !== graph\.graphId\)/);
  assert.match(deleteBlock, /onGraphDeleted|onGraphChange\?\.\(remaining\[0\]!\.graphId\)/);

  const daemonSync = read("shell/useDaemonSync.ts");
  const refreshBlock = daemonSync.slice(
    daemonSync.indexOf("const refresh = useCallback"),
    daemonSync.indexOf("const resolveProjectState = useCallback"),
  );
  const listIdx = refreshBlock.indexOf('"workspace.list_graphs"');
  const existsIdx = refreshBlock.indexOf("graphs.some((g) => g.graphId === id)");
  const clearIdx = refreshBlock.indexOf("onClearGraphRef.current(graphs, prefabs)");
  const loadIdx = refreshBlock.indexOf("await loadGraphData(refs.transportRef.current, nextGraphId)");
  assert.ok(listIdx > 0 && existsIdx > listIdx, "refresh() 必须先检查 workspace.list_graphs");
  assert.ok(clearIdx > existsIdx && loadIdx > clearIdx, "当前活跃图不存在时必须清空幽灵状态并跳过对已删图的 graph.load");
  assert.match(readWorkbenchShellSources(), /onGraphDeleted:\s*(?:ws\.)?handleGraphDeleted/);
});

test("P1-5 BranchManager：空分支名禁用「新建分支」按钮并在提交处理内显示内联错误", () => {
  const pages = read("features/graphs/GraphVersionsPage.tsx");
  const branchBlock = pages.slice(pages.indexOf("export function BranchManager"));
  assert.match(branchBlock, /if \(!trimmed\)\s*\{\s*setForkError\("分支名称不能为空"\);\s*return;\s*\}/);
  assert.match(branchBlock, /disabled=\{!forkName\.trim\(\) \|\| !server\.activeGraphId \|\| !forkNodeUid \|\| busyId !== null\}/);
  assert.match(branchBlock, /data-testid="branch-fork-error"/);
  assert.doesNotMatch(branchBlock, /forkName\.trim\(\) \|\| `branch-/);
});

test("P1-8 + P1-9 + P2 运行室：空态双 CTA、定制启动预算默认空串与校验、目标截断省略号、产物验收文案一致", () => {
  const overviewAndHub = read("features/runs/tabs/RunOverviewAndLaunchTab.tsx");

  // RunLaunch：maxUsd 默认空串 + 诚实 placeholder + 预算与时长校验
  const launchBlock = overviewAndHub.slice(
    overviewAndHub.indexOf("export function RunLaunch"),
    overviewAndHub.indexOf("export function RunRoomHub"),
  );
  assert.match(launchBlock, /const \[budget, setBudget\] = useState\(""\);/);
  assert.match(launchBlock, /placeholder=(?:"留空表示不限预算"|\{L\("留空表示不限预算",\s*"Blank for unlimited"\)\})/);
  assert.match(launchBlock, /!Number\.isFinite\(parsed\) \|\| parsed <= 0/);
  assert.match(launchBlock, /!Number\.isFinite\(parsedSec\) \|\| parsedSec <= 0/);
  assert.match(launchBlock, /data-testid="launch-budget-error"/);
  assert.match(launchBlock, /data-testid="launch-duration-error"/);

  // RunHistory：空态双 CTA + 长目标截断 + title 提示
  const historyBlock = read("features/runs/tabs/RunHistoryTab.tsx");
  assert.match(historyBlock, /data-testid="run-history-empty-state"/);
  assert.match(historyBlock, /data-testid="run-history-goto-canvas-btn"/);
  assert.match(historyBlock, /前往画布运行/);
  assert.match(historyBlock, /data-testid="run-history-custom-launch-btn"/);
  assert.match(historyBlock, /定制启动/);
  assert.match(historyBlock, /run-goal-cell/);
  assert.match(historyBlock, /maxWidth:\s*280/);
  assert.match(historyBlock, /title=\{(?:localizeRunText\(run\.goal,\s*locale\)|run\.goal) \|\| run\.graphId \|\| undefined\}/);

  // RunRoomHub 向 RunHistory 透传 onOpenCustomLaunch
  const hubBlock = overviewAndHub.slice(overviewAndHub.indexOf("export function RunRoomHub"));
  assert.match(hubBlock, /onOpenCustomLaunch=\{\(\) => setCustomLaunchOpen\(true\)\}/);

  // Artifacts：无验收标准时显示「验收：未配置标准」，不再出现矛盾的「尚未冻结验收清单」
  const artifactsBlock = [
    read("features/runs/tabs/RunArtifactsTab.tsx"),
    read("features/runs/tabs/RunArtifactPreview.tsx"),
  ].join("\n");
  assert.match(artifactsBlock, /data-testid="acceptance-unconfigured-badge"/);
  assert.match(artifactsBlock, /验收：未配置标准/);
  assert.doesNotMatch(artifactsBlock, /该运行尚未冻结验收清单/);

  const css = readWorkbenchStylesBundle();
  assert.match(css, /\.run-goal-cell\s*\{[\s\S]*?max-width:\s*280px;[\s\S]*?text-overflow:\s*ellipsis;/);
});

test("P1-8 + P2 App.tsx：运行失败横幅人话化网络/模型错误 + 前往配置模型按钮 + calcite:save-snapshot 监听", () => {
  const shell = readWorkbenchShellSources();
  const diagnostics = read("lib/error-diagnostics-ui.ts");
  const banner = read("components/RunFailureBanner.tsx");
  assert.match(shell, /export function humanizeRunFailureError/);
  assert.match(diagnostics, /getaddrinfo\\s\+ENOTFOUND\|\\bENOTFOUND\\b\|fetch failed\|Connection error/);
  assert.match(diagnostics, /无法连接模型服务，请检查网络或前往「设置 → 基础与模型」检查配置/);
  assert.match(banner, /return "run-banner-settings-btn"/);
  assert.match(diagnostics, /labelZh: "前往模型设置"|前往配置模型 →/);
  assert.match(shell, /window\.addEventListener\("calcite:save-snapshot",\s*onSaveSnapshotEvent\)/);
  assert.match(shell, /window\.removeEventListener\("calcite:save-snapshot",\s*onSaveSnapshotEvent\)/);
});

test("P2 FlowCanvas 与 VersionsPage：画布存档图标按钮加载态禁用、版本存档与「前往运行对比 →」快捷入口", () => {
  const canvas = readCanvasUnitSources();
  assert.match(canvas, /data-testid="topbar-snapshot-btn"/);
  assert.match(canvas, /disabled=\{props\.savingSnapshot\}/);

  const versionsSrc = read("features/graphs/GraphVersionsPage.tsx");
  const versionsBlock = versionsSrc.slice(
    versionsSrc.indexOf("export function VersionsPage"),
    versionsSrc.indexOf("export function BranchManager"),
  );
  assert.match(versionsBlock, /const \[creatingSnap, setCreatingSnap\] = useState\(false\);/);
  assert.match(versionsBlock, /disabled=\{snapshotBusy \|\| !props\.server\.activeGraphId\}/);
  assert.match(versionsBlock, /保存版本中…/);
  assert.match(versionsBlock, /data-testid="versions-goto-diff-btn"/);
  assert.match(versionsBlock, /前往运行对比/);
  assert.match(versionsBlock, /<UiIcon name="chevron-right" size=\{11\} \/>/);
});

test("P2 Settings Center：ToolsMcpMenu 编辑/校验/错误人话化 + ProviderMenu 校验/提示/中文化 + 外观自定义徽章", () => {
  // 1) ToolsMcpMenu
  const mcp = readToolsUnitSources();
  assert.match(mcp, /data-testid=\{`mcp-edit-btn-\$\{srv\.id\}`\}/);
  assert.match(mcp, /const startEditServer =/);
  assert.match(mcp, /请输入启动命令，例如 npx 或 python/);
  assert.match(mcp, /请输入以 http:\/\/ 或 https:\/\/ 开头的服务地址/);
  assert.match(mcp, /export function humanizeMcpError/);
  assert.match(mcp, /ENOENT/);
  assert.match(mcp, /fetch failed/);
  assert.match(mcp, /ENOTFOUND/);
  assert.match(mcp, /原始详情：/);
  assert.doesNotMatch(mcp, /<select[\s>]/);

  // 2) ProviderMenu
  const provider = readModelsAndProxyUnitSources();
  assert.match(provider, /请填写服务商名称/);
  assert.match(provider, /请输入合法的接口地址/);
  assert.match(provider, /data-testid="provider-empty-key-notice"/);
  assert.match(provider, /服务商标识/);
  assert.match(provider, /接口地址/);
  assert.match(provider, /标准对话接口/);
  assert.match(provider, /provider\.kind === "custom" \? "自定义" : "内置"/);
  assert.doesNotMatch(provider, />BUILTIN</);
  assert.doesNotMatch(provider, />CUSTOM</);
  assert.doesNotMatch(provider, /<span>Provider ID<\/span>/);
  assert.doesNotMatch(provider, /<span>Base URL/);
  assert.doesNotMatch(provider, /<select[\s>]/);

  // 3) AppearanceSettingsWorkspace 外观与习惯：自定义配色时不高亮预设卡并展示「当前：自定义配色」徽章
  const settingsBlock = read("features/graphs/SettingsWorkspacePages.tsx");
  assert.match(settingsBlock, /<AppearanceSettingsWorkspace/);
  const themeSection = read("components/settings/ThemePaletteSection.tsx");
  assert.match(themeSection, /data-testid="theme-custom-badge"/);
  assert.match(themeSection, /当前：自定义配色/);
  assert.match(themeSection, /const isActive = !isCustomThemeActive && theme\.toneId === tone\.id;/);

  // 纯逻辑确认：自定义颜色偏离所有预设时 matchesAnyPreset 为 false
  const customResolved = resolveTheme({ presetId: "sky-blue", customCanvasBg: "#123456" });
  const matchesAny = THEME_PRESETS.some(
    (p) =>
      p.canvasBg.toLowerCase() === customResolved.canvasBg.toLowerCase() &&
      p.dotColor.toLowerCase() === customResolved.dotColor.toLowerCase() &&
      Math.abs(p.dotSize - customResolved.dotSize) < 0.05 &&
      p.accentColor.toLowerCase() === customResolved.accentColor.toLowerCase(),
  );
  assert.equal(matchesAny, false);
});
