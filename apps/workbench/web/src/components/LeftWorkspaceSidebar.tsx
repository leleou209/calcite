import { Suspense, lazy, useEffect, useMemo, useState, type ReactNode } from "react";
import type { DaemonTransport } from "../api/transport.ts";
import type { WorkspaceIdeClient } from "../api/workspace-ide-client.ts";
import type { BuiltinComponentTab, InteractionStore } from "../store/interaction-store.ts";
import type { ServerTruthState } from "../store/server-truth.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { startPaneResizeDrag } from "../lib/pane-resize-drag.ts";
import { useBuiltinComponentsPrefs } from "../lib/use-builtin-components-prefs.ts";
import { readAppCenterEnabledMap, subscribeAppCenterEnabled } from "../shell/workbench-kernel.ts";
import { CalciteMenu, CalciteSelect, type CalciteMenuItem } from "./CalciteUi.tsx";
import {
  IconBox,
  IconBrowser,
  IconCode,
  IconFolder,
  IconGear,
  IconGraph,
  IconPlus,
  UiIcon,
} from "./icons.tsx";
import { makeCanvasTabId, makeVersionsTabId, type WorkbenchTab } from "../lib/workbench-tabs.ts";
const ResourceDrawer = lazy(() =>
  import("./ResourceDrawer.tsx").then((m) => ({ default: m.ResourceDrawer })),
);
const WorkspaceSearchManager = lazy(() =>
  import("../features/workbench-dock/WorkspaceSearchManager.tsx").then((m) => ({ default: m.WorkspaceSearchManager })),
);
const GitSourceControlManager = lazy(() =>
  import("../features/workbench-dock/GitSourceControlManager.tsx").then((m) => ({ default: m.GitSourceControlManager })),
);
import { LeftSchedulesSection } from "./LeftSchedulesSection.tsx";
import type { EditorFileOpenRequest } from "./WorkbenchEditorModal.tsx";

export type LeftSidebarBookmark = "workspace" | "resources" | "search" | "scm";

const PIN_KEY = "calcite.leftSidebar.pinned";

function readPinned(): boolean {
  try {
    return typeof localStorage === "undefined" || localStorage.getItem(PIN_KEY) !== "0";
  } catch {
    return true;
  }
}

export interface LeftWorkspaceSidebarProps {
  open: boolean;
  activeBookmark: LeftSidebarBookmark;
  width: number;
  server: ServerTruthState;
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  project: { name: string; path: string } | null;
  refreshKey?: string;
  hasDraftChanges: boolean;
  settingsActive: boolean;
  /** 顶栏页签状态：侧栏条目据此显示“已打开 / 当前”，把侧栏和页签连成一个整体。 */
  tabs: WorkbenchTab[];
  activeTabId: string | null;
  onSelectBookmark: (bookmark: LeftSidebarBookmark) => void;
  onToggleOpen: (next?: boolean) => void;
  onResizeWidth: (nextWidth: number) => void;
  onResetWidth: () => void;
  onOpenProject: () => void;
  onOpenGraphTab: (graphId: string) => void;
  onNewGraph: () => void;
  onBranchChange: (branchId: string) => void;
  onOpenVersionsTab: (subpage?: "versions" | "branches" | "gallery") => void;
  onOpenVersionsForGraph?: (graphId: string) => void;
  onOpenHistory?: () => void;
  onOpenFactoryTab: () => void;
  onOpenMissionsTab?: () => void;
  governancePendingCount?: number;
  onOpenInFactory?: (prefabId: string) => void;
  onOpenKnowledgeTab?: () => void;
  onOpenBuiltinTab: (tab: BuiltinComponentTab) => void;
  onOpenSettingsTab: (settingsSubtab?: string) => void;
  onOpenFile: (req: Omit<EditorFileOpenRequest, "nonce">) => void;
  onLocateNode?: (nodeUid: string) => void;
  /** W28：跨图打开并定位画布触发器节点。 */
  onLocateCanvasTrigger?: (graphId: string, nodeUid: string) => void;
  /** W28：打开全工作区定时任务与触发器中心页签。 */
  onOpenTriggersHub?: (opts?: {
    selectedId?: string;
    createForUnit?: { unitType: "graph" | "assistant"; unitId: string };
  }) => void;
  /** 挤压式常驻侧栏：全局搜索 / Git 源码管理接入。 */
  workspaceIdeClient?: WorkspaceIdeClient;
  gitChangedCount?: number;
  gitRefreshNonce?: number;
  searchFocusNonce?: number;
  editorDocCount?: number;
  editorHasDirty?: boolean;
  onGitChangedCountChange?: (count: number) => void;
  onOpenWorkspaceFile?: (path: string, line?: number) => void;
  onOpenWorkspaceDiff?: (path: string, staged: boolean) => void;
  onWorkspaceFilesReplaced?: () => void;
}

/**
 * 左侧三段式书签工作区边栏 + 正左下角设置齿轮：
 * - 上段（workspace）：项目 1px 脊线树（产线 / 版本与分支 / 项目预制件 / 定时与触发）+ 全局工作台工具；
 * - 中段（resources）：内嵌完整 `ResourceDrawer`（项目目录树 / 外部挂载 / 素材拖入）；
 * - 下段（nodes）：节点库（拖拽或点击直接加到当前产线）+ 预制件工厂入口；
 * - 正左下角齿轮：在顶栏多页签区打开/聚焦「工作台设置」。
 */
export function LeftWorkspaceSidebar(props: LeftWorkspaceSidebarProps) {
  const { open, activeBookmark, server } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [compPrefs] = useBuiltinComponentsPrefs();
  const [appEnabledMap, setAppEnabledMap] = useState<Record<string, boolean>>(() => readAppCenterEnabledMap());
  useEffect(() => subscribeAppCenterEnabled(() => setAppEnabledMap(readAppCenterEnabledMap())), []);
  const showMissionRoom = appEnabledMap["builtin:mission-room"] !== false;
  const showTriggers = appEnabledMap["builtin:triggers"] !== false;
  const showSearch = appEnabledMap["builtin:workspace-search"] !== false;
  const showGitScm = appEnabledMap["builtin:git-scm"] !== false;

  const [resizing, setResizing] = useState(false);
  const [resourcesMounted, setResourcesMounted] = useState(activeBookmark === "resources");
  useEffect(() => {
    if (activeBookmark === "resources") setResourcesMounted(true);
  }, [activeBookmark]);
  /** 钉住后点击条目不再自动收起；未钉住（默认）时打开页签即收起浮层，不再罩住刚打开的页签内容。 */
  const [pinned, setPinned] = useState<boolean>(readPinned);
  useEffect(() => {
    try {
      localStorage.setItem(PIN_KEY, pinned ? "1" : "0");
    } catch (err) {
      console.debug("[left-sidebar] persist pinned state failed:", err);
    }
  }, [pinned]);

  const isTabOpen = (id: string): boolean => props.tabs.some((tab) => tab.id === id);
  const isTabActive = (id: string): boolean => props.activeTabId === id;
  /** 挤压式常驻侧栏默认保持展开（仅在用户主动取消钉住时才随导航收起）。 */
  const navigate = (action: () => void): void => {
    action();
    if (!pinned) props.onToggleOpen(false);
  };

  const prefabs = useMemo(() => Object.values(server.prefabs), [server.prefabs]);
  const customPrefabCount = useMemo(() => prefabs.filter((p) => !p.builtin).length, [prefabs]);

  // W28：全工作区定时任务与触发器改由独立组件 LeftSchedulesSection 按触发对象所属单位文件夹式管理。
  const triggerTopologyKey = `${server.activeGraphId ?? ""}:${server.topology?.version ?? 0}:${Object.keys(server.topology?.nodes ?? {}).length}`;

  const builtinEntries: Array<{
    id: BuiltinComponentTab;
    tabId: string;
    label: string;
    enabled: boolean;
    icon: ReactNode;
  }> = [
    { id: "terminal", tabId: "terminal", label: L("终端", "Terminal"), enabled: compPrefs.terminal.enabled, icon: <UiIcon name="terminal" size={13} /> },
    { id: "collab-table", tabId: "data-knowledge", label: L("数据知识库", "Data & Knowledge"), enabled: compPrefs.collabTable.enabled, icon: <UiIcon name="database" size={13} /> },
    { id: "app-specialists", tabId: "app-specialists", label: L("应用专员", "App Specialists"), enabled: appEnabledMap["builtin:app-specialists"] !== false, icon: <UiIcon name="robot" size={13} /> },
    { id: "browser", tabId: "browser", label: L("浏览器", "Browser"), enabled: compPrefs.browser.enabled, icon: <IconBrowser size={13} /> },
    { id: "desktop", tabId: "desktop", label: L("桌面操控", "Desktop Control"), enabled: appEnabledMap["builtin:desktop-control"] !== false, icon: <UiIcon name="monitor" size={13} /> },
  ];

  const editorActive = isTabActive("editor");
  const handleEditorRailClick = (): void => {
    props.onOpenBuiltinTab("editor");
    props.onSelectBookmark("resources");
    if (!open) props.onToggleOpen(true);
  };

  const handleBookmarkClick = (bookmark: LeftSidebarBookmark): void => {
    // 单击左侧书签仅展开或切换到目标分区，绝不误触发缩回；统一由面板右上角「<」或 Ctrl+B 收起。
    props.onSelectBookmark(bookmark);
    if (!open) props.onToggleOpen(true);
  };

  const activePaneMeta: { eyebrow: string; title: string } =
    activeBookmark === "resources"
      ? { eyebrow: "PROJECT FILES", title: props.project?.name || L("项目资源", "Project Files") }
      : activeBookmark === "search"
        ? { eyebrow: "SEARCH", title: L("全局搜索", "Search") }
        : activeBookmark === "scm"
          ? { eyebrow: "SOURCE CONTROL", title: L("Git 源码管理", "Source Control") }
          : { eyebrow: "PROJECT", title: L("项目", "Project") };

  const accountMenuItems: CalciteMenuItem[] = [
    {
      kind: "label",
      key: "acc-label",
      label: L("本地工作区账号（单用户模式）", "Local Workspace Profile"),
    },
    {
      key: "acc-subscriptions",
      testId: "account-menu-subscriptions",
      label: L("模型账号与订阅管理", "Model Accounts & Subscriptions"),
      icon: <UiIcon name="sparkles" size={13} />,
      onSelect: () => props.onOpenSettingsTab("models"),
    },
    {
      key: "acc-projects",
      testId: "account-menu-projects",
      label: L("切换 / 管理项目…", "Switch / Manage Project…"),
      icon: <IconFolder size={13} />,
      onSelect: () => props.onOpenProject(),
    },
    { kind: "separator", key: "acc-sep" },
    {
      key: "acc-multiuser-placeholder",
      testId: "account-menu-multiuser",
      label: L("多用户协作账号登录", "Multi-User Account Sign-in"),
      hint: L("预留", "Soon"),
      icon: <UiIcon name="users" size={13} />,
      disabled: true,
      onSelect: () => undefined,
    },
  ];

  return (
    <div className="left-workspace-shell" data-testid="left-workspace-sidebar" data-open={open ? "true" : "false"}>
      {/* 最左侧三段式书签竖条 + 正左下角设置齿轮 */}
      <nav
        className="left-activity-rail"
        aria-label={L("左侧工作区书签", "Left Workspace Bookmarks")}
        data-testid="left-activity-rail"
      >
        <div className="left-rail-bookmarks">
          <button
            type="button"
            className={`left-rail-segment ${open && activeBookmark === "workspace" ? "active" : ""}`}
            data-testid="left-rail-workspace"
            aria-pressed={open && activeBookmark === "workspace"}
            title={L("项目、产线与工作台工具", "Project, Pipelines & Tools")}
            onClick={() => handleBookmarkClick("workspace")}
          >
            <IconFolder size={15} />
            <span>{L("项目", "Proj")}</span>
          </button>
          {compPrefs.editor.enabled && (
            <button
              type="button"
              className={`left-rail-segment is-tab-shortcut ${editorActive ? "is-tab-active" : ""}`}
              data-testid="left-rail-editor"
              aria-current={editorActive ? "page" : undefined}
              title={L("编辑器工作台（Ctrl+E，自动联动项目资源树）", "Editor Workbench (Ctrl+E, opens with Project Files)")}
              onClick={handleEditorRailClick}
            >
              <IconCode size={15} />
              <span>{L("编辑", "Edit")}</span>
              {(props.editorDocCount ?? 0) > 0 && (
                <span className="left-rail-scm-badge" data-testid="left-rail-editor-badge">
                  {(props.editorDocCount ?? 0) > 99 ? "99+" : props.editorDocCount}
                </span>
              )}
              {props.editorHasDirty && (
                <span className="left-rail-dirty-dot" data-testid="left-rail-editor-dirty" aria-label={L("有未保存文件", "Unsaved files")} />
              )}
            </button>
          )}
          <button
            type="button"
            className={`left-rail-segment ${open && activeBookmark === "resources" ? "active" : ""}`}
            data-testid="left-rail-resources"
            aria-pressed={open && activeBookmark === "resources"}
            title={L("工作区资源与挂载目录", "Workspace Resources & Mounts")}
            onClick={() => handleBookmarkClick("resources")}
          >
            <UiIcon name="panel-left" size={15} />
            <span>{L("资源", "Files")}</span>
          </button>
          {showSearch && (
            <button
              type="button"
              className={`left-rail-segment ${open && activeBookmark === "search" ? "active" : ""}`}
              data-testid="left-rail-search"
              aria-pressed={open && activeBookmark === "search"}
              title={L("全局搜索与替换 (Ctrl+Shift+F)", "Global Search & Replace (Ctrl+Shift+F)")}
              onClick={() => handleBookmarkClick("search")}
            >
              <UiIcon name="search" size={15} />
              <span>{L("搜索", "Search")}</span>
            </button>
          )}
          {showGitScm && (
            <button
              type="button"
              className={`left-rail-segment ${open && activeBookmark === "scm" ? "active" : ""}`}
              data-testid="left-rail-scm"
              aria-pressed={open && activeBookmark === "scm"}
              title={L("Git 源代码管理 (Ctrl+Shift+G)", "Git Source Control (Ctrl+Shift+G)")}
              onClick={() => handleBookmarkClick("scm")}
            >
              <UiIcon name="git-branch" size={15} />
              <span>Git</span>
              {(props.gitChangedCount ?? 0) > 0 && (
                <span className="left-rail-scm-badge" data-testid="left-rail-scm-badge">
                  {(props.gitChangedCount ?? 0) > 99 ? "99+" : props.gitChangedCount}
                </span>
              )}
            </button>
          )}
        </div>

        <div className="left-rail-footer">
          <CalciteMenu
            side="right"
            align="end"
            testId="left-rail-account-menu"
            items={accountMenuItems}
            trigger={(
              <button
                type="button"
                className="left-rail-gear-btn"
                data-testid="left-rail-account-btn"
                aria-label={L("账号与工作区管理", "Account & Workspace")}
                title={L("账号与工作区（模型订阅 / 多用户扩展预留）", "Account & Workspace")}
              >
                <UiIcon name="user" size={16} />
              </button>
            )}
          />
          <button
            type="button"
            className={`left-rail-gear-btn ${props.settingsActive ? "active" : ""}`}
            data-testid="left-rail-settings-btn"
            aria-label={L("打开工作台设置", "Open Workbench Settings")}
            title={L("工作台设置（Ctrl+,）", "Workbench Settings (Ctrl+,)")}
            onClick={() => props.onOpenSettingsTab()}
          >
            <IconGear size={16} />
          </button>
        </div>
      </nav>

      {/* 挤压式常驻侧栏（Push Layout）：位于弹性行内，展开时平推主内容区右移，绝不遮挡代码/差异/画布 */}
      <aside
        className={`left-sidebar-pane ${open ? "is-open" : "is-closed"} ${resizing ? "is-resizing" : ""}`}
        data-testid={`left-pane-${activeBookmark}`}
        aria-hidden={!open}
        style={{ width: open ? props.width : 0 }}
      >
        <header className="left-pane-head" data-testid="left-sidebar-unified-head">
          <div style={{ minWidth: 0 }}>
            <span className="eyebrow">{activePaneMeta.eyebrow}</span>
            <b>{activePaneMeta.title}</b>
          </div>
          <button
            type="button"
            className={`icon-btn lite left-pin-btn ${pinned ? "is-pinned" : ""}`}
            data-testid="left-sidebar-pin-btn"
            aria-pressed={pinned}
            aria-label={pinned ? L("取消钉住侧栏", "Unpin Sidebar") : L("钉住侧栏", "Pin Sidebar")}
            title={pinned
              ? L("已钉住：打开页签后侧栏保持展开（点击取消）", "Pinned: stays open after opening a tab (click to unpin)")
              : L("钉住侧栏：默认打开页签后自动收起", "Pin: by default the sidebar closes after opening a tab")}
            onClick={() => setPinned((v) => !v)}
          >
            <UiIcon name="pin" size={13} />
          </button>
          <button
            type="button"
            className="icon-btn lite"
            data-testid="left-sidebar-collapse-btn"
            aria-label={L("收起左侧边栏", "Collapse Sidebar")}
            title={L("收起左侧边栏（Ctrl+B）", "Collapse Sidebar (Ctrl+B)")}
            onClick={() => props.onToggleOpen(false)}
          >
            <UiIcon name="chevron-left" size={13} />
          </button>
        </header>

          {/* 上段：项目 1px 脊线树（产线 / 项目预制件 / 定时与触发）+ 全局工作台工具 */}
          {activeBookmark === "workspace" && (
            <div className="left-pane-scroll ui-pane-enter">
              {/* L0 项目根节点 + 连续 1px 项目脊线 */}
              <section className="left-pane-section sidebar-project-root-section" data-testid="sidebar-section-projects">
                <button
                  type="button"
                  className="sidebar-project-card"
                  data-testid="topbar-project-btn"
                  title={props.project?.path || L("切换或管理本地项目", "Switch or manage local project")}
                  onClick={props.onOpenProject}
                >
                  <IconFolder size={14} />
                  <div className="sidebar-project-meta">
                    <b>{props.project?.name ?? L("未选择项目", "No Project")}</b>
                    {props.project?.path && <span className="mono">{props.project.path}</span>}
                  </div>
                  <UiIcon name="chevron-right" size={11} />
                </button>

                <div className="sidebar-tree-spine">
                  {/* L1：产线 (N) */}
                  <div className="sidebar-tree-group">
                    <div className="left-section-head">
                      <span className="left-section-title">
                        {L("产线", "Pipelines")}{" "}
                        <span className="sidebar-inline-count">({server.workspaceGraphs.length})</span>
                      </span>
                      <button
                        type="button"
                        className="left-mini-btn"
                        data-testid="sidebar-new-graph-btn"
                        aria-label={L("新建产线", "New Pipeline")}
                        title={L("新建产线", "New Pipeline")}
                        onClick={props.onNewGraph}
                      >
                        <IconPlus size={12} />
                      </button>
                    </div>

                    <div
                      className="sidebar-graph-list"
                      data-testid="sidebar-graph-list"
                      role="tree"
                      aria-label={L("项目产线", "Project Pipelines")}
                    >
                      {server.workspaceGraphs.length === 0 ? (
                        <div className="sidebar-empty-hint">{L("暂无产线", "No pipelines yet")}</div>
                      ) : (
                        server.workspaceGraphs.map((g) => {
                          const tabId = makeCanvasTabId(g.graphId);
                          const active = isTabActive(tabId);
                          const opened = isTabOpen(tabId);
                          const isActiveGraph = g.graphId === server.activeGraphId;
                          const versionNum = isActiveGraph ? (server.topology?.version ?? g.version ?? 1) : (g.version ?? 1);
                          const activeBranchName =
                            server.branches.find((b) => b.id === server.activeBranchId)?.name ??
                            server.activeBranchId ??
                            "main";
                          const versionsTabId = makeVersionsTabId(g.graphId);
                          const versionsActive = isTabActive(versionsTabId);
                          const versionsOpened = isTabOpen(versionsTabId);
                          return (
                            <div key={g.graphId} className={`sidebar-tree-node ${isActiveGraph ? "is-active-graph" : ""}`}>
                              <div className="sidebar-tree-row">
                                <button
                                  type="button"
                                  role="treeitem"
                                  aria-level={2}
                                  aria-selected={active}
                                  className={`sidebar-list-item sidebar-tree-leaf ${active ? "active" : ""} ${opened ? "is-open" : ""}`}
                                  data-testid={`sidebar-graph-item-${g.graphId}`}
                                  data-tab-open={opened ? "true" : undefined}
                                  title={
                                    opened
                                      ? L(`切换到「${g.name}」页签`, `Switch to "${g.name}" tab`)
                                      : L(`在顶栏页签中打开「${g.name}」`, `Open "${g.name}" in tab`)
                                  }
                                  onClick={() => navigate(() => props.onOpenGraphTab(g.graphId))}
                                >
                                  {opened && <span className="sidebar-open-dot" aria-label={L("已打开页签", "Open in tab")} />}
                                  <IconGraph size={13} />
                                  <span className="sidebar-list-label">{g.name}</span>
                                  <span className="sidebar-pill-tag mono">v{versionNum}</span>
                                </button>
                                {!isActiveGraph && (
                                  <button
                                    type="button"
                                    className="sidebar-row-hover-action"
                                    data-testid={`sidebar-graph-versions-${g.graphId}`}
                                    aria-label={L(`查看「${g.name}」的版本与分支`, `Versions & branches for "${g.name}"`)}
                                    title={L("版本与分支", "Versions & Branches")}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      navigate(() => {
                                        if (props.onOpenVersionsForGraph) {
                                          props.onOpenVersionsForGraph(g.graphId);
                                        } else {
                                          props.onOpenGraphTab(g.graphId);
                                          props.onOpenVersionsTab("versions");
                                        }
                                      });
                                    }}
                                  >
                                    <UiIcon name="git-branch" size={12} />
                                  </button>
                                )}
                              </div>

                              {isActiveGraph && (
                                <div className="sidebar-tree-sub" role="group" aria-label={L("当前产线子项", "Active Pipeline Details")}>
                                  <button
                                    type="button"
                                    role="treeitem"
                                    aria-level={3}
                                    aria-selected={versionsActive}
                                    className={`sidebar-list-item sidebar-tree-subitem ${versionsActive ? "active" : ""} ${versionsOpened ? "is-open" : ""}`}
                                    data-testid="topbar-version-pill"
                                    data-tab-open={versionsOpened ? "true" : undefined}
                                    title={L("打开版本与分支页签", "Open Versions & Branches tab")}
                                    onClick={() => navigate(() => props.onOpenVersionsTab("versions"))}
                                  >
                                    {versionsOpened && <span className="sidebar-open-dot" aria-label={L("已打开页签", "Open in tab")} />}
                                    <UiIcon name="git-branch" size={12} />
                                    <span className="sidebar-list-label">{L("版本与分支", "Versions & Branches")}</span>
                                    <span className="sidebar-sub-meta mono">{activeBranchName}</span>
                                  </button>

                                  {server.branches.length > 1 && (
                                    <div className="sidebar-version-row sidebar-tree-branch-select">
                                      <CalciteSelect
                                        value={server.activeBranchId ?? "main"}
                                        onValueChange={props.onBranchChange}
                                        ariaLabel={L("切换分支", "Switch Branch")}
                                        testId="branch-select"
                                        compact
                                        options={server.branches.map((b) => ({ value: b.id, label: b.name }))}
                                      />
                                    </div>
                                  )}

                                  {props.onOpenHistory && (
                                    <button
                                      type="button"
                                      role="treeitem"
                                      aria-level={3}
                                      className="sidebar-list-item sidebar-tree-subitem"
                                      data-testid="sidebar-active-history-btn"
                                      title={L("在底部运行室查看运行记录", "View run history in bottom console")}
                                      onClick={() => navigate(() => props.onOpenHistory?.())}
                                    >
                                      <UiIcon name="history" size={12} />
                                      <span className="sidebar-list-label">{L("运行记录", "Run History")}</span>
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>

                  {/* L1：项目预制件 */}
                  <div className="sidebar-tree-group" data-testid="sidebar-section-prefabs">
                    <button
                      type="button"
                      className={`sidebar-list-item sidebar-tree-l1-row ${isTabActive("factory") ? "active" : ""} ${isTabOpen("factory") ? "is-open" : ""}`}
                      data-testid="sidebar-project-prefabs-btn"
                      data-tab-open={isTabOpen("factory") ? "true" : undefined}
                      title={L("打开预制件工厂页签", "Open Prefab Factory tab")}
                      onClick={() => navigate(props.onOpenFactoryTab)}
                    >
                      {isTabOpen("factory") && <span className="sidebar-open-dot" aria-label={L("已打开页签", "Open in tab")} />}
                      <IconBox size={13} />
                      <span className="sidebar-list-label">{L("项目预制件", "Project Prefabs")}</span>
                      <span className="sidebar-count-badge mono">{customPrefabCount}</span>
                    </button>
                  </div>

                  {/* L1：任务作战室 */}
                  {showMissionRoom && (
                    <div className="sidebar-tree-group" data-testid="sidebar-section-missions">
                      <button
                        type="button"
                        className={`sidebar-list-item sidebar-tree-l1-row ${isTabActive("missions") ? "active" : ""} ${isTabOpen("missions") ? "is-open" : ""}`}
                        data-testid="sidebar-missions-btn"
                        data-tab-open={isTabOpen("missions") ? "true" : undefined}
                        title={L("打开任务作战室页签", "Open Missions tab")}
                        onClick={() => navigate(() => props.onOpenMissionsTab?.())}
                      >
                        {isTabOpen("missions") && <span className="sidebar-open-dot" aria-label={L("已打开页签", "Open in tab")} />}
                        <UiIcon name="layers" size={13} />
                        <span className="sidebar-list-label">{L("任务作战室", "Missions")}</span>
                        {(props.governancePendingCount ?? 0) > 0 && (
                          <span className="sidebar-count-badge mono" data-testid="sidebar-missions-pending-count">
                            {props.governancePendingCount}
                          </span>
                        )}
                      </button>
                    </div>
                  )}

                  {/* L1：定时与触发 */}
                  {showTriggers && (
                    <LeftSchedulesSection
                      transport={props.transport}
                      activeGraphId={server.activeGraphId}
                      refreshKey={props.refreshKey}
                      topologyVersionKey={triggerTopologyKey}
                      onOpenTriggersHub={(opts) => navigate(() => props.onOpenTriggersHub?.(opts))}
                      onLocateCanvasTrigger={(gid, uid) =>
                        navigate(() => {
                          if (props.onLocateCanvasTrigger) props.onLocateCanvasTrigger(gid, uid);
                          else props.onLocateNode?.(uid);
                        })
                      }
                    />
                  )}
                </div>
              </section>

              {/* 硬分割线 → 回到 L0：全局工作台工具 */}
              <section className="left-pane-section sidebar-global-tools-section" data-testid="sidebar-section-components">
                <div className="left-section-head">
                  <span className="left-section-title">{L("工作台工具", "Tools")}</span>
                  <button
                    type="button"
                    className="left-mini-btn"
                    data-testid="sidebar-manage-components-btn"
                    title={L("管理工作台工具", "Manage Workbench Tools")}
                    onClick={() => navigate(() => props.onOpenSettingsTab("components"))}
                  >
                    <IconGear size={11} /> {L("管理", "Manage")}
                  </button>
                </div>

                <div className="sidebar-graph-list">
                  {builtinEntries.map((item) => {
                    const opened = isTabOpen(item.tabId);
                    const active = isTabActive(item.tabId);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`sidebar-list-item ${active ? "active" : ""} ${opened ? "is-open" : ""}`}
                        data-testid={`sidebar-builtin-${item.id}`}
                        data-tab-open={opened ? "true" : undefined}
                        disabled={!item.enabled}
                        title={
                          item.enabled
                            ? opened
                              ? L(`切换到「${item.label}」页签`, `Switch to ${item.label} tab`)
                              : L(`打开「${item.label}」标签页`, `Open ${item.label} tab`)
                            : L("已在设置中停用", "Disabled in settings")
                        }
                        onClick={() => navigate(() => props.onOpenBuiltinTab(item.id))}
                      >
                        {item.icon}
                        <span className="sidebar-list-label">{item.label}</span>
                        {!item.enabled && <span className="sidebar-pill-tag">{L("已停用", "Off")}</span>}
                        {item.enabled && opened && <span className="sidebar-open-dot" aria-label={L("已打开页签", "Open in tab")} />}
                      </button>
                    );
                  })}

                  <div className="sidebar-dashed-sep" role="separator" />

                  <button
                    type="button"
                    className="sidebar-list-item"
                    data-testid="sidebar-app-center-btn"
                    onClick={() => navigate(() => props.onOpenSettingsTab("plugins"))}
                  >
                    <UiIcon name="box" size={13} />
                    <span className="sidebar-list-label">{L("应用中心", "App Center")}</span>
                    <UiIcon name="chevron-right" size={11} />
                  </button>
                  <button
                    type="button"
                    className="sidebar-list-item"
                    data-testid="sidebar-plugins-market-btn"
                    onClick={() => navigate(() => props.onOpenSettingsTab("tools"))}
                  >
                    <UiIcon name="sparkles" size={13} />
                    <span className="sidebar-list-label">{L("扩展与 MCP", "Extensions & MCP")}</span>
                    <UiIcon name="chevron-right" size={11} />
                  </button>
                  <button
                    type="button"
                    className="sidebar-list-item"
                    data-testid="sidebar-network-proxy-btn"
                    onClick={() => navigate(() => props.onOpenSettingsTab("network"))}
                  >
                    <UiIcon name="network" size={13} />
                    <span className="sidebar-list-label">{L("网络代理", "Network Proxy")}</span>
                    <UiIcon name="chevron-right" size={11} />
                  </button>
                </div>
              </section>
            </div>
          )}

          {/* 中段：资源引入器（按需懒挂载完整 ResourceDrawer，首屏零开销） */}
          <div
            className={activeBookmark === "resources" ? "ui-pane-enter" : undefined}
            style={{
              display: activeBookmark === "resources" ? "flex" : "none",
              flex: 1,
              minHeight: 0,
              flexDirection: "column",
            }}
          >
            {resourcesMounted ? (
              <Suspense fallback={null}>
                <ResourceDrawer
                  embedded
                  transport={props.transport}
                  workspaceIdeClient={props.workspaceIdeClient}
                  baseUrl={server.connection.baseUrl}
                  refreshKey={props.refreshKey}
                  interactionStore={props.interactionStore}
                  onOpenFile={(req) => props.onOpenFile(req)}
                  onCollapse={() => props.onToggleOpen(false)}
                />
              </Suspense>
            ) : null}
          </div>

          {activeBookmark === "search" && props.workspaceIdeClient && (
            <div className="left-pane-scroll ui-pane-enter" style={{ display: "flex", flexDirection: "column", padding: 0 }}>
              <Suspense fallback={null}>
                <WorkspaceSearchManager
                  client={props.workspaceIdeClient}
                  focusNonce={props.searchFocusNonce}
                  onOpenFileAtLine={(path, line) => props.onOpenWorkspaceFile?.(path, line)}
                  onFilesReplaced={() => props.onWorkspaceFilesReplaced?.()}
                  onNotify={(msg, tone) => props.interactionStore.notify(msg, tone ?? "info")}
                />
              </Suspense>
            </div>
          )}

          {activeBookmark === "scm" && props.workspaceIdeClient && (
            <div className="left-pane-scroll ui-pane-enter" style={{ display: "flex", flexDirection: "column", padding: 0 }}>
              <Suspense fallback={null}>
                <GitSourceControlManager
                  client={props.workspaceIdeClient}
                  refreshNonce={props.gitRefreshNonce}
                  worktreeReviewCount={props.governancePendingCount}
                  onOpenDiff={(path, staged) => props.onOpenWorkspaceDiff?.(path, staged)}
                  onOpenFile={(path) => props.onOpenWorkspaceFile?.(path)}
                  onOpenWorktreeReview={props.onOpenMissionsTab ? () => props.onOpenMissionsTab?.() : undefined}
                  onChangedCountChange={props.onGitChangedCountChange}
                  onNotify={(msg, tone) => props.interactionStore.notify(msg, tone ?? "info")}
                />
              </Suspense>
            </div>
          )}

          {/* 右边缘拖拽调整宽度手柄 */}
          <div
            className="pane-splitter-v right-edge"
            data-testid="splitter-left-sidebar"
            title={L("拖拽调整左侧栏宽度（双击复位）", "Drag to resize left sidebar (double-click to reset)")}
            onDoubleClick={props.onResetWidth}
            onPointerDown={(event) => {
              const startW = props.width;
              startPaneResizeDrag(event, {
                onStart: () => setResizing(true),
                onMove: ({ dx }) => props.onResizeWidth(startW + dx),
                onEnd: () => setResizing(false),
              });
            }}
          />
        </aside>
    </div>
  );
}
