/**
 * 按需打开的「方解石使用手册」三页签浮窗。
 *
 * - 零自动弹出、零后台教导横幅、零额外 RPC：直接读取内存中的项目、产线、版本、预制件与运行状态；
 * - 页签 1「使用说明」（默认打开）：五大功能大类总览 + 17 个独立模块分步说明 + 实时检索 + 一键直达；
 * - 页签 2「全景结构图」：用纯 CSS 1px 树线呈现 项目 → 产线 → 版本与分支 / 预制件工厂 / 任务作战室 / 定时与触发 / 工作台工具与设置；
 * - 页签 3「当前界面速查」：按当前活动页签自动定位对应工作区操作要点与快捷键。
 */
import { useEffect, useId, useRef, useState } from "react";
import { activeProjectOf, type ProjectListResult } from "../api/transport.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import type { WorkbenchTabKind } from "../lib/workbench-tabs.ts";
import type { BuiltinComponentTab } from "../store/interaction-store.ts";
import type { ConsoleTab } from "./BottomConsole.tsx";
import { CalciteMark, IconClose, UiIcon } from "./icons.tsx";
import { GuideManualView } from "./guide/GuideManualView.tsx";
import {
  BUILTIN_TOOLS,
  SCREEN_SHEETS,
  resolveGuideScreenSection,
  resolveInitialManualChapter,
  type GuideJumpTarget,
  type GuideManualChapterId,
  type GuideScreenSection,
} from "./quick-start-guide-content.ts";
import "../styles/05-features/quick-start-guide.css";

export type GuideMainTab = "manual" | "architecture" | "shortcuts";
export type { GuideManualChapterId, GuideScreenSection };
export { resolveGuideScreenSection, resolveInitialManualChapter };

export interface QuickStartGuideActiveGraph {
  graphId: string;
  name: string;
  version: number;
  nodeCount: number;
}

export interface QuickStartGuideProps {
  mode: "live" | "demo";
  project: ProjectListResult;
  loadedModelCount: number;
  configuredProviderCount: number;
  graphCount: number;
  activeGraph?: QuickStartGuideActiveGraph | null;
  versionCount?: number;
  branchCount?: number;
  customPrefabCount?: number;
  builtinPrefabCount?: number;
  runCount?: number;
  pendingGateCount?: number;
  activeTabKind?: WorkbenchTabKind | null;
  onClose: () => void;
  onOpenProject: (tab?: "workspace" | "environment") => void;
  onCreateTemplate: () => void;
  onCreateBlank: () => void;
  onOpenCanvas?: () => void;
  onOpenVersions?: () => void;
  onOpenFactory?: () => void;
  onOpenMissions?: () => void;
  onOpenTriggers?: () => void;
  onOpenConsole?: (tab?: ConsoleTab) => void;
  onOpenSettings?: () => void;
  onOpenBuiltinTab?: (tab: BuiltinComponentTab) => void;
}

function formatPathTail(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return "";
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return normalized;
  return `…/${parts.slice(-2).join("/")}`;
}

export function QuickStartGuide(props: QuickStartGuideProps) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const titleId = useId();
  const [activeTab, setActiveTab] = useState<GuideMainTab>("manual");
  const currentScreen = resolveGuideScreenSection(props.activeTabKind);
  const initialChapter = resolveInitialManualChapter(props.activeTabKind);
  const [selectedScreen, setSelectedScreen] = useState<GuideScreenSection>(currentScreen);
  const [selectedChapter, setSelectedChapter] = useState<GuideManualChapterId>(initialChapter);
  const [fullscreen, setFullscreen] = useState(false);
  const backdropPressedRef = useRef(false);

  useEffect(() => {
    setSelectedScreen(currentScreen);
  }, [currentScreen]);

  useEffect(() => {
    setSelectedChapter(initialChapter);
  }, [initialChapter]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [props.onClose]);

  const activeProject = activeProjectOf(props.project);
  const fullPath = props.project.activeWorkspaceDir || activeProject?.path || "";
  const pathTail = formatPathTail(fullPath);
  const workspaceDone = Boolean(fullPath);
  const versionCount = props.versionCount ?? 0;
  const branchCount = Math.max(1, props.branchCount ?? 1);
  const customPrefabCount = props.customPrefabCount ?? 0;
  const builtinPrefabCount = props.builtinPrefabCount ?? 0;
  const runCount = props.runCount ?? 0;
  const pendingGateCount = props.pendingGateCount ?? 0;
  const activeSheet = SCREEN_SHEETS.find((item) => item.id === selectedScreen) ?? SCREEN_SHEETS[0]!;

  const canJump = (target: GuideJumpTarget): boolean => {
    if (target.startsWith("tool:")) return Boolean(props.onOpenBuiltinTab);
    switch (target) {
      case "project":
        return true;
      case "settings":
        return Boolean(props.onOpenSettings);
      case "canvas":
        return Boolean(props.onOpenCanvas);
      case "versions":
        return Boolean(props.onOpenVersions);
      case "factory":
        return Boolean(props.onOpenFactory);
      case "missions":
        return Boolean(props.onOpenMissions);
      case "triggers":
        return Boolean(props.onOpenTriggers);
      case "console":
        return Boolean(props.onOpenConsole);
      default:
        return false;
    }
  };

  const handleJump = (target: GuideJumpTarget): void => {
    if (target.startsWith("tool:")) {
      const tab = target.slice("tool:".length) as BuiltinComponentTab;
      props.onOpenBuiltinTab?.(tab);
      return;
    }
    switch (target) {
      case "project":
        props.onOpenProject("workspace");
        break;
      case "settings":
        props.onOpenSettings?.();
        break;
      case "canvas":
        props.onOpenCanvas?.();
        break;
      case "versions":
        props.onOpenVersions?.();
        break;
      case "factory":
        props.onOpenFactory?.();
        break;
      case "missions":
        props.onOpenMissions?.();
        break;
      case "triggers":
        props.onOpenTriggers?.();
        break;
      case "console":
        props.onOpenConsole?.("history");
        break;
    }
  };

  const localizeKey = (raw: string): string => {
    if (locale !== "en-US") return raw;
    if (raw === "双击空白") return "Double-click canvas";
    if (raw === "Space + 拖拽") return "Space + Drag";
    return raw;
  };

  return (
    <div
      className="modal-layer modal-backdrop"
      data-testid="quick-start-guide"
      role="presentation"
      onPointerDown={(event) => {
        backdropPressedRef.current = event.target === event.currentTarget;
      }}
      onPointerUp={(event) => {
        if (backdropPressedRef.current && event.target === event.currentTarget) {
          props.onClose();
        }
        backdropPressedRef.current = false;
      }}
    >
      <div
        className={`modal qsg-modal ${fullscreen ? "is-fullscreen" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header className="qsg-head">
          <div className="qsg-head-title-wrap">
            <CalciteMark size={17} />
            <h2 id={titleId} className="qsg-title">
              {L("使用手册 · 工作台结构与速查", "User Manual · Workbench Map & Cheat Sheet")}
            </h2>
          </div>

          <div className="qsg-head-right">
            <div className="qsg-tabs" role="tablist" aria-label={L("手册视图切换", "Guide sections")}>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "manual"}
                className={`qsg-tab-btn ${activeTab === "manual" ? "active" : ""}`}
                data-testid="guide-tab-manual"
                onClick={() => setActiveTab("manual")}
              >
                <UiIcon name="book-open" size={12} />
                {L("使用说明", "User Manual")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "architecture"}
                className={`qsg-tab-btn ${activeTab === "architecture" ? "active" : ""}`}
                data-testid="guide-tab-architecture"
                onClick={() => setActiveTab("architecture")}
              >
                <UiIcon name="map" size={12} />
                {L("全景结构图", "Architecture Map")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "shortcuts"}
                className={`qsg-tab-btn ${activeTab === "shortcuts" ? "active" : ""}`}
                data-testid="guide-tab-shortcuts"
                onClick={() => setActiveTab("shortcuts")}
              >
                <UiIcon name="compass" size={12} />
                {L("当前界面速查", "Cheat Sheet")}
              </button>
            </div>
            <button
              type="button"
              className="icon-btn"
              data-testid="quick-start-fullscreen"
              onClick={() => setFullscreen((prev) => !prev)}
              aria-label={fullscreen ? L("退出全屏阅读", "Exit fullscreen") : L("全屏阅读说明书", "Fullscreen manual")}
              title={fullscreen ? L("还原窗口尺寸", "Restore size") : L("全屏阅读", "Fullscreen")}
            >
              <UiIcon name={fullscreen ? "minimize" : "maximize"} size={14} />
            </button>
            <button
              type="button"
              className="icon-btn"
              data-testid="quick-start-close"
              onClick={props.onClose}
              aria-label={L("关闭手册", "Close guide")}
            >
              <IconClose size={15} />
            </button>
          </div>
        </header>

        <div className={`modal-body qsg-body ${activeTab === "manual" ? "is-manual" : ""}`} role="tabpanel">
          {activeTab === "manual" ? (
            <GuideManualView
              L={L}
              selectedChapter={selectedChapter}
              onSelectChapter={setSelectedChapter}
              canJump={canJump}
              onJump={handleJump}
            />
          ) : activeTab === "architecture" ? (
            <div className="qsg-tree" data-testid="guide-architecture-tree">
              <div className="qsg-tree-root">
                <div className="qsg-node-main">
                  <span className="qsg-node-icon" aria-hidden="true">
                    <UiIcon name="folder" size={14} />
                  </span>
                  <span className="qsg-node-label">
                    {L(
                      `项目：${activeProject?.name ?? "未选择项目"}`,
                      `Project: ${activeProject?.name ?? "No Project"}`,
                    )}
                  </span>
                  <span
                    className="qsg-path-chip"
                    data-testid="quick-start-project-path"
                    title={fullPath || undefined}
                  >
                    {pathTail || L("未选本地目录", "No local folder")}
                  </span>
                </div>
                <div className="qsg-actions">
                  <button
                    type="button"
                    className="qsg-act primary"
                    data-testid="quick-start-switch-project"
                    onClick={() => props.onOpenProject("workspace")}
                  >
                    {L("切换项目", "Switch Project")}
                  </button>
                  <button
                    type="button"
                    className="qsg-act"
                    data-testid="quick-start-edit-env"
                    onClick={() => props.onOpenProject("environment")}
                  >
                    environment.md
                  </button>
                </div>
              </div>

              <ul className="qsg-tree-list">
                <li className="qsg-tree-item">
                  <div className="qsg-tree-row">
                    <div className="qsg-node-main">
                      <span className="qsg-node-icon" aria-hidden="true">
                        <UiIcon name="workflow" size={13} />
                      </span>
                      <span className="qsg-node-label">
                        {L(`产线（共 ${props.graphCount} 条）`, `Pipelines (${props.graphCount})`)}
                      </span>
                    </div>
                    <div className="qsg-actions">
                      <button
                        type="button"
                        className="qsg-act primary"
                        data-testid="quick-start-create-blank"
                        onClick={props.onCreateBlank}
                      >
                        {L("+ 新建产线", "+ New Pipeline")}
                      </button>
                      <button
                        type="button"
                        className="qsg-act"
                        data-testid="quick-start-create-template"
                        onClick={props.onCreateTemplate}
                      >
                        {L("示例模板", "Starter Template")}
                      </button>
                    </div>
                  </div>

                  <ul className="qsg-tree-list nested">
                    <li className="qsg-tree-item">
                      <div className="qsg-tree-row">
                        <span className="qsg-leaf-label">
                          {props.activeGraph
                            ? L(
                                `当前画布：${props.activeGraph.name} · ${props.activeGraph.nodeCount} 节点`,
                                `Active Canvas: ${props.activeGraph.name} · ${props.activeGraph.nodeCount} nodes`,
                              )
                            : L("当前画布：尚未打开产线", "Active Canvas: None open")}
                        </span>
                        {props.onOpenCanvas && (
                          <button
                            type="button"
                            className="qsg-act"
                            data-testid="guide-jump-canvas"
                            onClick={props.onOpenCanvas}
                          >
                            {L("回到画布", "Open Canvas")}
                          </button>
                        )}
                      </div>
                    </li>

                    <li className="qsg-tree-item">
                      <div className="qsg-tree-row">
                        <span className="qsg-leaf-label">
                          {L(
                            `版本与分支：v${props.activeGraph?.version ?? 1} · ${versionCount} 版本 · ${branchCount} 分支`,
                            `Versions & Branches: v${props.activeGraph?.version ?? 1} · ${versionCount} versions · ${branchCount} branches`,
                          )}
                        </span>
                        {props.onOpenVersions && (
                          <button
                            type="button"
                            className="qsg-act"
                            data-testid="guide-jump-versions"
                            onClick={props.onOpenVersions}
                          >
                            {L("管理版本与分支", "Manage Versions")}
                          </button>
                        )}
                      </div>
                    </li>

                    <li className="qsg-tree-item">
                      <div className="qsg-tree-row">
                        <span className="qsg-leaf-label">
                          {L(
                            `运行记录：${runCount} 次运行 · ${pendingGateCount} 待批`,
                            `Run History: ${runCount} runs · ${pendingGateCount} pending`,
                          )}
                        </span>
                        {props.onOpenConsole && (
                          <button
                            type="button"
                            className="qsg-act"
                            data-testid="guide-jump-console"
                            onClick={() => props.onOpenConsole?.("history")}
                          >
                            {L("展开底部控制台", "Open Console")}
                          </button>
                        )}
                      </div>
                    </li>
                  </ul>
                </li>

                <li className="qsg-tree-item">
                  <div className="qsg-tree-row">
                    <div className="qsg-node-main">
                      <span className="qsg-node-icon" aria-hidden="true">
                        <UiIcon name="box" size={13} />
                      </span>
                      <span className="qsg-node-label">
                        {L(
                          `预制件工厂：${customPrefabCount} 项目预制件 · ${builtinPrefabCount} 内置预制件`,
                          `Prefab Factory: ${customPrefabCount} project · ${builtinPrefabCount} built-in`,
                        )}
                      </span>
                    </div>
                    {props.onOpenFactory && (
                      <button
                        type="button"
                        className="qsg-act"
                        data-testid="guide-jump-factory"
                        onClick={props.onOpenFactory}
                      >
                        {L("打开工厂", "Open Factory")}
                      </button>
                    )}
                  </div>
                  <p className="qsg-subnote">
                    {L(
                      "工厂定义预制件 → 节点库拖入产线（支持子流程封装、单节点个性覆写或推回预制件）",
                      "Define prefabs in Factory → drag onto a pipeline (supports subflows, local overrides, or push back)",
                    )}
                  </p>
                </li>

                <li className="qsg-tree-item">
                  <div className="qsg-tree-row">
                    <div className="qsg-node-main">
                      <span className="qsg-node-icon" aria-hidden="true">
                        <UiIcon name="activity" size={13} />
                      </span>
                      <span className="qsg-node-label">
                        {L(
                          "任务作战室（多 Agent 并发协作 · Worktree 隔离验收）",
                          "Mission Room (Multi-Agent Swarm · Worktree Isolation)",
                        )}
                      </span>
                    </div>
                    {props.onOpenMissions && (
                      <button
                        type="button"
                        className="qsg-act"
                        data-testid="guide-jump-missions"
                        onClick={props.onOpenMissions}
                      >
                        {L("进入作战室", "Open Mission Room")}
                      </button>
                    )}
                  </div>
                </li>

                <li className="qsg-tree-item">
                  <div className="qsg-tree-row">
                    <div className="qsg-node-main">
                      <span className="qsg-node-icon" aria-hidden="true">
                        <UiIcon name="clock" size={13} />
                      </span>
                      <span className="qsg-node-label">
                        {L("定时与触发（按产线 / 助手归类）", "Schedules & Triggers (by Pipeline / Assistant)")}
                      </span>
                    </div>
                    {props.onOpenTriggers && (
                      <button
                        type="button"
                        className="qsg-act"
                        data-testid="guide-jump-triggers"
                        onClick={props.onOpenTriggers}
                      >
                        {L("打开触发中心", "Open Triggers")}
                      </button>
                    )}
                  </div>
                </li>

                <li className="qsg-tree-item">
                  <div className="qsg-tree-row">
                    <div className="qsg-node-main">
                      <span className="qsg-node-icon" aria-hidden="true">
                        <UiIcon name="layers" size={13} />
                      </span>
                      <span className="qsg-node-label">
                        {L("工作台工具 & 本机设置", "Workbench Tools & Local Settings")}
                      </span>
                    </div>
                  </div>

                  <ul className="qsg-tree-list nested">
                    <li className="qsg-tree-item">
                      <div className="qsg-tools-row">
                        <span className="qsg-leaf-label">{L("6 大内置工具：", "6 Built-in Tools:")}</span>
                        <div className="qsg-tool-pills">
                          {BUILTIN_TOOLS.map((item) =>
                            props.onOpenBuiltinTab ? (
                              <button
                                key={item.tab}
                                type="button"
                                className="qsg-tool-pill"
                                data-testid={`guide-tool-${item.tab}`}
                                onClick={() => props.onOpenBuiltinTab?.(item.tab)}
                              >
                                <UiIcon name={item.icon} size={11} />
                                {L(item.zh, item.en)}
                              </button>
                            ) : (
                              <span key={item.tab} className="qsg-tool-pill static">
                                <UiIcon name={item.icon} size={11} />
                                {L(item.zh, item.en)}
                              </span>
                            ),
                          )}
                        </div>
                      </div>
                    </li>

                    <li className="qsg-tree-item">
                      <div className="qsg-tree-row">
                        <span className="qsg-leaf-label" data-testid="quick-start-model-status">
                          {L(
                            `本机配置：已载入 ${props.loadedModelCount} 模型 · ${props.configuredProviderCount} 服务商 · 扩展与 MCP`,
                            `Local Setup: ${props.loadedModelCount} models · ${props.configuredProviderCount} providers · Extensions & MCP`,
                          )}
                        </span>
                        {props.onOpenSettings && (
                          <button
                            type="button"
                            className="qsg-act"
                            data-testid="quick-start-open-settings"
                            onClick={props.onOpenSettings}
                          >
                            {L("打开设置", "Open Settings")}
                          </button>
                        )}
                      </div>
                    </li>
                  </ul>
                </li>
              </ul>
            </div>
          ) : (
            <div data-testid="guide-shortcuts-panel" className="qsg-tree">
              <div className="qsg-screen-pills" role="tablist" aria-label={L("界面分类", "Screen categories")}>
                {SCREEN_SHEETS.map((sheet) => (
                  <button
                    key={sheet.id}
                    type="button"
                    role="tab"
                    aria-selected={selectedScreen === sheet.id}
                    className={`qsg-screen-pill ${selectedScreen === sheet.id ? "active" : ""}`}
                    data-testid={`guide-screen-${sheet.id}`}
                    onClick={() => setSelectedScreen(sheet.id)}
                  >
                    {currentScreen === sheet.id && (
                      <span className="qsg-current-dot" title={L("当前所在界面", "Current view")} />
                    )}
                    {L(sheet.labelZh, sheet.labelEn)}
                  </button>
                ))}
              </div>

              <div className="qsg-section" style={{ marginTop: 10 }}>
                <h3 className="qsg-section-title">{L("操作要点", "Quick Anchors")}</h3>
                <ul className="qsg-anchor-list">
                  {activeSheet.anchors.map((anchor, index) => (
                    <li key={index} className="qsg-anchor-item">
                      <span className="qsg-anchor-index" aria-hidden="true">
                        {index + 1}
                      </span>
                      <span>{L(anchor.zh, anchor.en)}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="qsg-section" style={{ marginTop: 10 }}>
                <h3 className="qsg-section-title">{L("快捷键", "Shortcuts")}</h3>
                {activeSheet.shortcuts.length > 0 ? (
                  <div className="qsg-shortcut-grid">
                    {activeSheet.shortcuts.map((item) => (
                      <div key={item.keys.join("/")} className="qsg-shortcut-row">
                        <span className="qsg-shortcut-desc">{L(item.zh, item.en)}</span>
                        <span className="qsg-kbd-group">
                          {item.keys.map((k, idx) => (
                            <span key={k} className="qsg-kbd-group">
                              {idx > 0 && <span className="qsg-readiness-sep">/</span>}
                              <kbd className="qsg-kbd">{localizeKey(k)}</kbd>
                            </span>
                          ))}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="qsg-shortcut-empty">
                    {L(
                      "此界面无额外专用快捷键，点击任一触发器条目即可直达关联产线与节点。",
                      "No dedicated shortcuts on this view — click any trigger entry to jump to its pipeline or node.",
                    )}
                  </p>
                )}
              </div>
            </div>
          )}
        </div>

        <footer className="qsg-footer">
          <div className="qsg-readiness" data-testid="guide-readiness-footer">
            <span className={`qsg-readiness-item ${workspaceDone ? "ok" : ""}`}>
              {L("工作区", "Workspace")}
              {workspaceDone ? (
                <span className="qsg-readiness-icon-ok" aria-label={L("已就绪", "Ready")}>
                  <UiIcon name="check" size={12} />
                </span>
              ) : (
                <span>{L("待选", "Unset")}</span>
              )}
            </span>
            <span className="qsg-readiness-sep" aria-hidden="true">
              ·
            </span>
            <span className={`qsg-readiness-item ${props.loadedModelCount > 0 ? "ok" : ""}`}>
              {L(`模型 ${props.loadedModelCount}`, `Models ${props.loadedModelCount}`)}
            </span>
            <span className="qsg-readiness-sep" aria-hidden="true">
              ·
            </span>
            <span className={`qsg-readiness-item ${props.graphCount > 0 ? "ok" : ""}`}>
              {L(`产线 ${props.graphCount}`, `Pipelines ${props.graphCount}`)}
            </span>
          </div>

          <div className="qsg-footer-right">
            <span className="qsg-esc-hint">{L("Esc 关闭", "Esc to close")}</span>
            <button
              type="button"
              className="btn small"
              data-testid="quick-start-start"
              onClick={props.onClose}
            >
              {L("关闭", "Close")}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
