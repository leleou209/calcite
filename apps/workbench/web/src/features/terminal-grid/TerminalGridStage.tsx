/**
 * 终端网格右侧舞台（迁自 TerminalDock.tsx，U10 内部拆分）。
 */
import type { ITheme } from "@xterm/xterm";
import type { DaemonTransport, TerminalStreamEvent } from "../../api/transport.ts";
import { UiIcon } from "../../components/icons.tsx";
import { XtermPane } from "../../components/XtermPane.tsx";
import { dispatchAssistantPrompt } from "../editor-kernels/editor-ai-events.ts";
import {
  gridTemplateFromFractions,
  type TerminalGridCell,
  type TerminalGridPrefs,
  type TerminalGridTab,
} from "../../lib/terminal-grid-model.ts";
import { shellShortTag, type TerminalSessionSummary } from "./terminal-dock-types.ts";

export function TerminalGridStage({
  L,
  activeTab,
  activeCell,
  maximizedCellId,
  setMaximizedCellId,
  setActiveCellId,
  bootstrapping,
  sessionsById,
  setSessionsById,
  gridPrefs,
  editingCellId,
  setEditingCellId,
  editingCellTitle,
  setEditingCellTitle,
  commitCellRename,
  handleInterruptCell,
  handleClearCell,
  handleRestartCell,
  handleCloseCell,
  transport,
  subscribeSessionStream,
  xtermTheme,
  effectiveFontSize,
  scrollback,
  setCellDims,
}: {
  L: (zh: string, en: string) => string;
  activeTab: TerminalGridTab | null;
  activeCell: TerminalGridCell | null;
  maximizedCellId: string | null;
  setMaximizedCellId: (updater: (prev: string | null) => string | null) => void;
  setActiveCellId: (id: string) => void;
  bootstrapping: boolean;
  sessionsById: Record<string, TerminalSessionSummary>;
  setSessionsById: (updater: (prev: Record<string, TerminalSessionSummary>) => Record<string, TerminalSessionSummary>) => void;
  gridPrefs: TerminalGridPrefs;
  editingCellId: string | null;
  setEditingCellId: (id: string | null) => void;
  editingCellTitle: string;
  setEditingCellTitle: (title: string) => void;
  commitCellRename: (cell: TerminalGridCell) => Promise<void>;
  handleInterruptCell: (sessionId: string) => Promise<void>;
  handleClearCell: (sessionId: string) => Promise<void>;
  handleRestartCell: (sessionId: string) => Promise<void>;
  handleCloseCell: (tabId: string, cell: TerminalGridCell) => Promise<void>;
  transport: DaemonTransport;
  subscribeSessionStream: (sessionId: string, listener: (ev: TerminalStreamEvent) => void) => () => void;
  xtermTheme: ITheme;
  effectiveFontSize: number;
  scrollback: number;
  setCellDims: (
    updater: (prev: Record<string, { cols: number; rows: number }>) => Record<string, { cols: number; rows: number }>,
  ) => void;
}) {
  return (
    <div
      className="tg-stage"
      data-testid="terminal-grid-stage"
      style={
        activeTab && !maximizedCellId
          ? {
              gridTemplateColumns: gridTemplateFromFractions(activeTab.colFractions),
              gridTemplateRows: gridTemplateFromFractions(activeTab.rowFractions),
            }
          : { gridTemplateColumns: "1fr", gridTemplateRows: "1fr" }
      }
    >
      {bootstrapping && (!activeTab || activeTab.cells.length === 0) ? (
        <div style={{ display: "grid", placeItems: "center", color: "var(--text-2)", fontSize: 12 }}>
          {L("正在拉起本地 ConPTY 真终端会话…", "Starting native PTY terminal session…")}
        </div>
      ) : activeTab ? (
        activeTab.cells.map((cell, idx) => {
          const isMaximized = maximizedCellId === cell.id;
          const hiddenByMax = Boolean(maximizedCellId && !isMaximized);
          const isActive = activeCell?.id === cell.id;
          const sess = sessionsById[cell.sessionId];
          const title = cell.label || sess?.title || `${shellShortTag(gridPrefs.defaultShell)} #${idx + 1}`;
          const status = sess?.status ?? "running";
          const isEditing = editingCellId === cell.id;

          return (
            <div
              key={cell.id}
              data-testid={`terminal-cell-${idx + 1}`}
              className={`tg-cell ${isActive ? "is-active" : ""}`}
              style={
                hiddenByMax
                  ? { display: "none" }
                  : isMaximized
                    ? { gridRow: "1 / -1", gridColumn: "1 / -1" }
                    : {
                        gridRow: `${cell.row + 1} / span ${cell.rowSpan}`,
                        gridColumn: `${cell.col + 1} / span ${cell.colSpan}`,
                      }
              }
              onMouseDown={() => setActiveCellId(cell.id)}
            >
              <div className="tg-cell-header">
                <div className="tg-cell-meta">
                  <span className="tg-cell-index">{idx + 1}</span>
                  <span
                    className={`tg-status-dot ${status === "exited" ? "is-exited" : status === "idle" ? "is-idle" : ""}`}
                    title={
                      status === "exited"
                        ? L(`进程已退出（退出码 ${sess?.lastExitCode ?? 0}）`, `Exited (code ${sess?.lastExitCode ?? 0})`)
                        : L("实时 ConPTY 运行中", "Live PTY running")
                    }
                  />
                  {isEditing ? (
                    <input
                      type="text"
                      autoFocus
                      className="tg-cell-title-input"
                      value={editingCellTitle}
                      onChange={(e) => setEditingCellTitle(e.target.value)}
                      onBlur={() => void commitCellRename(cell)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Enter") void commitCellRename(cell);
                        if (e.key === "Escape") setEditingCellId(null);
                      }}
                    />
                  ) : (
                    <span
                      className="tg-cell-title"
                      title={L("双击重命名此终端格", "Double-click to rename cell")}
                      onDoubleClick={() => {
                        setEditingCellId(cell.id);
                        setEditingCellTitle(title);
                      }}
                    >
                      {title}
                    </span>
                  )}
                  <span className="tg-cell-shell-tag">
                    {shellShortTag(sess?.shell ?? gridPrefs.defaultShell)}
                  </span>
                </div>

                <div className="tg-cell-actions">
                  <button
                    type="button"
                    className="tg-cell-btn"
                    data-testid={`terminal-send-ai-btn-${idx + 1}`}
                    title={L("将本终端近期输出发给 AI 助手诊断", "Send recent terminal output to AI Assistant")}
                    onClick={(e) => {
                      e.stopPropagation();
                      void transport
                        .rpc<{ rawBuffer?: string; chunks?: Array<{ text: string }> }>("terminal.read", { sessionId: cell.sessionId })
                        .then((res) => {
                          const raw = res?.rawBuffer ?? (res?.chunks ?? []).map((c) => c.text).join("");
                          const clean = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "").trim();
                          const tail = clean.slice(-1800);
                          dispatchAssistantPrompt(
                            tail
                              ? `${L(`请诊断终端「${title}」的最新输出与报错原因：`, `Please diagnose the recent output from terminal "${title}":`)}\n\`\`\`text\n${tail}\n\`\`\``
                              : L(`请查看并诊断当前终端「${title}」（session ${cell.sessionId}）的状态。`, `Please inspect terminal "${title}" (session ${cell.sessionId}).`),
                          );
                        })
                        .catch(() => {
                          dispatchAssistantPrompt(
                            L(`请查看并诊断当前终端「${title}」（session ${cell.sessionId}）的输出与问题。`, `Please diagnose terminal "${title}" (session ${cell.sessionId}).`),
                          );
                        });
                    }}
                  >
                    <UiIcon name="sparkles" size={11} />
                  </button>
                  <button
                    type="button"
                    className="tg-cell-btn"
                    title={isMaximized ? L("还原网格视图 (Ctrl+Shift+M)", "Restore grid (Ctrl+Shift+M)") : L("放大聚焦此格 (Ctrl+Shift+M)", "Maximize cell (Ctrl+Shift+M)")}
                    onClick={(e) => {
                      e.stopPropagation();
                      setActiveCellId(cell.id);
                      setMaximizedCellId((prev) => (prev === cell.id ? null : cell.id));
                    }}
                  >
                    <UiIcon name={isMaximized ? "minimize" : "maximize"} size={11} />
                  </button>
                  <button
                    type="button"
                    className="tg-cell-btn is-danger"
                    data-testid={`terminal-interrupt-btn-${idx + 1}`}
                    title={L("发送 Ctrl+C 中断当前前台命令", "Send Ctrl+C interrupt")}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleInterruptCell(cell.sessionId);
                    }}
                  >
                    <UiIcon name="stop" size={10} />
                  </button>
                  <button
                    type="button"
                    className="tg-cell-btn"
                    title={L("清屏", "Clear screen")}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleClearCell(cell.sessionId);
                    }}
                  >
                    <UiIcon name="trash" size={11} />
                  </button>
                  <button
                    type="button"
                    className={`tg-cell-btn ${status === "exited" ? "is-warn" : ""}`}
                    title={L("重启此格 Shell 进程", "Restart shell process")}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleRestartCell(cell.sessionId);
                    }}
                  >
                    <UiIcon name="refresh" size={11} />
                  </button>
                  {activeTab.cells.length > 1 && (
                    <button
                      type="button"
                      className="tg-cell-btn is-danger"
                      title={L("关闭此终端格", "Close terminal cell")}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleCloseCell(activeTab.id, cell);
                      }}
                    >
                      <UiIcon name="close" size={11} />
                    </button>
                  )}
                </div>
              </div>

              <XtermPane
                sessionId={cell.sessionId}
                transport={transport}
                subscribeStream={subscribeSessionStream}
                xtermTheme={xtermTheme}
                fontSize={effectiveFontSize}
                fontFamily={gridPrefs.fontFamily}
                scrollback={scrollback}
                active={isActive}
                onFocus={() => setActiveCellId(cell.id)}
                onResizeReport={(cols, rows) => {
                  setCellDims((prev) => {
                    const cur = prev[cell.sessionId];
                    if (cur && cur.cols === cols && cur.rows === rows) return prev;
                    return { ...prev, [cell.sessionId]: { cols, rows } };
                  });
                }}
                onExit={(exitCode) => {
                  setSessionsById((prev) => {
                    const cur = prev[cell.sessionId];
                    if (!cur) return prev;
                    return { ...prev, [cell.sessionId]: { ...cur, status: "exited", lastExitCode: exitCode } };
                  });
                }}
              />
            </div>
          );
        })
      ) : null}
    </div>
  );
}
