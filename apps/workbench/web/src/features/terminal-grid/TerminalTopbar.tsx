/**
 * 终端网格顶栏与群发广播条（迁自 TerminalDock.tsx，U10 内部拆分）。
 */
import type { FormEvent } from "react";
import { UiIcon } from "../../components/icons.tsx";
import {
  buildPresetBlueprint,
  createBlueprintCells,
  type GridBlueprintCell,
  type TerminalGridCell,
  type TerminalGridPrefs,
  type TerminalGridPresetId,
  type TerminalGridTab,
} from "../../lib/terminal-grid-model.ts";
import { QUICK_PRESETS } from "./terminal-dock-types.ts";

export function TerminalTopbar({
  L,
  gridPrefs,
  updateGridPrefs,
  tabs,
  activeTab,
  activeCell,
  setActiveTabId,
  setActiveCellId,
  setMaximizedCellId,
  handleCloseTab,
  gridBusy,
  createGridTabFromBlueprint,
  activePresetMatch,
  applyBlueprintToActiveTab,
  broadcastOpen,
  setBroadcastOpen,
  broadcastText,
  setBroadcastText,
  handleBroadcastSubmit,
  handleInterruptCell,
  handleClearCell,
  inline,
  onOpenInPage,
  fullscreen,
  setFullscreen,
  onClose,
}: {
  L: (zh: string, en: string) => string;
  gridPrefs: TerminalGridPrefs;
  updateGridPrefs: (patch: Partial<TerminalGridPrefs>) => void;
  tabs: TerminalGridTab[];
  activeTab: TerminalGridTab | null;
  activeCell: TerminalGridCell | null;
  setActiveTabId: (id: string) => void;
  setActiveCellId: (id: string | null) => void;
  setMaximizedCellId: (id: string | null) => void;
  handleCloseTab: (tabId: string) => Promise<void>;
  gridBusy: boolean;
  createGridTabFromBlueprint: (rows: number, cols: number, bp: readonly GridBlueprintCell[], name?: string) => Promise<unknown>;
  activePresetMatch: (id: TerminalGridPresetId) => boolean;
  applyBlueprintToActiveTab: (rows: number, cols: number, bp: readonly GridBlueprintCell[], name?: string) => Promise<void>;
  broadcastOpen: boolean;
  setBroadcastOpen: (updater: (v: boolean) => boolean) => void;
  broadcastText: string;
  setBroadcastText: (v: string) => void;
  handleBroadcastSubmit: (ev: FormEvent) => Promise<void>;
  handleInterruptCell: (sessionId: string) => Promise<void>;
  handleClearCell: (sessionId: string) => Promise<void>;
  inline: boolean;
  onOpenInPage?: () => void;
  fullscreen: boolean;
  setFullscreen: (updater: (v: boolean) => boolean) => void;
  onClose: () => void;
}) {
  return (
    <>
      <div className="tg-topbar">
        <div className="tg-topbar-left">
          <button
            type="button"
            className={`tg-icon-btn ${gridPrefs.sidebarOpen ? "is-active" : ""}`}
            data-testid="terminal-grid-sidebar-toggle"
            onClick={() => updateGridPrefs({ sidebarOpen: !gridPrefs.sidebarOpen })}
            title={L("展开/收起网格编排与终端设置栏", "Toggle Terminal Grid Designer & Settings")}
          >
            <UiIcon name="panel-left" size={13} />
            <span>{L("网格面板", "Grid")}</span>
          </button>

          <div className="tg-tab-strip" data-testid="terminal-grid-tabs">
            {tabs.map((tab) => {
              const isAct = activeTab?.id === tab.id;
              return (
                <div
                  key={tab.id}
                  className={`tg-tab ${isAct ? "is-active" : ""}`}
                  data-testid={`terminal-tab-${tab.id}`}
                  onClick={() => {
                    setActiveTabId(tab.id);
                    setActiveCellId(tab.cells[0]?.id ?? null);
                    setMaximizedCellId(null);
                  }}
                >
                  <UiIcon name="grid" size={11} />
                  <span>{tab.title}</span>
                  <span className="tg-tab-badge">{tab.name}</span>
                  {tabs.length > 1 && (
                    <button
                      type="button"
                      className="tg-tab-close"
                      aria-label={L("关闭网格标签", "Close grid tab")}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleCloseTab(tab.id);
                      }}
                    >
                      <UiIcon name="close" size={10} />
                    </button>
                  )}
                </div>
              );
            })}
            <button
              type="button"
              className="tg-icon-btn"
              data-testid="terminal-new-tab-btn"
              disabled={gridBusy}
              onClick={() => void createGridTabFromBlueprint(1, 1, createBlueprintCells(1, 1), "1×1")}
              title={L("新建终端网格标签", "New terminal grid tab")}
            >
              <UiIcon name="plus" size={11} />
            </button>
          </div>
        </div>

        <div className="tg-topbar-right">
          <div className="tg-preset-group" role="group" aria-label={L("网格布局预设", "Grid Presets")}>
            {QUICK_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                disabled={gridBusy}
                data-testid={`terminal-preset-${preset.id}`}
                className={`tg-preset-pill ${activePresetMatch(preset.id) ? "is-active" : ""}`}
                onClick={() => {
                  const bp = buildPresetBlueprint(preset.id);
                  void applyBlueprintToActiveTab(
                    bp.rows,
                    bp.cols,
                    bp.cells,
                    preset.id === "1+2" ? "1+2" : `${bp.rows}×${bp.cols}`,
                  );
                }}
              >
                {L(preset.labelZh, preset.labelEn)}
              </button>
            ))}
          </div>

          <button
            type="button"
            className={`tg-icon-btn ${broadcastOpen ? "is-active" : ""}`}
            data-testid="terminal-broadcast-toggle"
            onClick={() => setBroadcastOpen((v) => !v)}
            title={L("向当前网格全部终端群发指令", "Broadcast command to all cells in active grid")}
          >
            <UiIcon name="send" size={11} />
            <span>{L("群发", "Broadcast")}</span>
          </button>

          {activeCell && (
            <button
              type="button"
              className="tg-icon-btn"
              data-testid="terminal-clear-btn"
              onClick={() => void handleClearCell(activeCell.sessionId)}
              title={L("清空当前格终端输出", "Clear active terminal")}
            >
              <UiIcon name="trash" size={11} />
              <span>{L("清屏", "Clear")}</span>
            </button>
          )}

          {!inline && onOpenInPage && (
            <button
              type="button"
              className="tg-icon-btn"
              data-testid="terminal-open-page-btn"
              onClick={onOpenInPage}
              title={L("切到内置组件专属页打开网格终端", "Open Terminal Grid in full page")}
            >
              <UiIcon name="maximize" size={11} />
              <span>{L("转到终端页", "Open Page")}</span>
            </button>
          )}

          {!inline && (
            <button
              type="button"
              className="tg-icon-btn"
              data-testid="terminal-fullscreen-btn"
              onClick={() => setFullscreen((v) => !v)}
            >
              {fullscreen ? L("抽屉", "Dock") : L("全屏", "Full")}
            </button>
          )}

          {!inline && (
            <button
              type="button"
              className="tg-icon-btn"
              data-testid="terminal-close-btn"
              aria-label={L("收起终端", "Close terminal")}
              onClick={onClose}
            >
              <UiIcon name="close" size={11} />
            </button>
          )}
        </div>
      </div>

      {broadcastOpen && activeTab && (
        <form className="tg-broadcast-bar" data-testid="terminal-broadcast-bar" onSubmit={(e) => void handleBroadcastSubmit(e)}>
          <UiIcon name="send" size={12} />
          <span style={{ fontSize: 11, fontWeight: 600, whiteSpace: "nowrap" }}>
            {L(`群发至全部 ${activeTab.cells.length} 格：`, `Broadcast to all ${activeTab.cells.length} cells:`)}
          </span>
          <input
            type="text"
            className="tg-broadcast-input mono"
            data-testid="terminal-broadcast-input"
            value={broadcastText}
            onChange={(e) => setBroadcastText(e.target.value)}
            placeholder={L("输入命令并按 Enter，例如 pi / git status / pnpm test", "Enter command and press Enter…")}
          />
          <button
            type="submit"
            className="tg-icon-btn is-active"
            data-testid="terminal-broadcast-send"
            disabled={!broadcastText.trim()}
          >
            {L("全部执行", "Send All")}
          </button>
          <button
            type="button"
            className="tg-icon-btn is-danger"
            onClick={() => {
              for (const c of activeTab.cells) void handleInterruptCell(c.sessionId);
            }}
            title={L("向全部终端格发送 Ctrl+C", "Send Ctrl+C to all cells")}
          >
            <UiIcon name="stop" size={10} />
            <span>{L("全部 ^C", "All ^C")}</span>
          </button>
        </form>
      )}
    </>
  );
}

export function TerminalStatusBar({
  L,
  displayCwd,
  workspaceDir,
  activePid,
  activeDims,
  onSyncWorkspaceCwd,
  onNotify,
}: {
  L: (zh: string, en: string) => string;
  displayCwd: string;
  workspaceDir?: string;
  activePid?: number;
  activeDims?: { cols: number; rows: number };
  onSyncWorkspaceCwd?: () => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}) {
  return (
    <div className="tg-statusbar" data-testid="terminal-grid-statusbar">
      <div className="tg-statusbar-group">
        {displayCwd && (
          <button
            type="button"
            className="tg-cwd-btn"
            title={L("点击复制工作区路径", "Click to copy workspace path")}
            onClick={() => {
              void navigator.clipboard?.writeText(displayCwd).catch(() => undefined);
              onNotify?.(L("已复制工作区路径", "Copied workspace path"), "info");
            }}
          >
            <UiIcon name="folder" size={11} />
            <span>{displayCwd}</span>
          </button>
        )}
        {onSyncWorkspaceCwd && workspaceDir && (
          <button
            type="button"
            className="tg-cwd-btn"
            data-testid="terminal-sync-cwd-btn"
            title={L(`切换到当前工作区：${workspaceDir}`, `cd to active workspace: ${workspaceDir}`)}
            onClick={onSyncWorkspaceCwd}
          >
            <UiIcon name="refresh" size={11} />
            <span>{L("同步工作区目录", "Sync Workspace CWD")}</span>
          </button>
        )}
        {activePid ? <span className="mono">PID {activePid}</span> : null}
        {activeDims ? <span className="mono">{activeDims.cols}×{activeDims.rows}</span> : null}
      </div>
      <div className="tg-statusbar-group">
        <span>
          {L(
            "Ctrl+1~9 切格 · Ctrl+Shift+M 放大单格 · Ctrl+Shift+C/V 复制粘贴",
            "Ctrl+1~9 Switch · Ctrl+Shift+M Zoom Cell · Ctrl+Shift+C/V Copy/Paste",
          )}
        </span>
      </div>
    </div>
  );
}
