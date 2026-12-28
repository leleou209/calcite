/**
 * Calcite Terminal Grid Pro —— 基于真 ConPTY/PTY + xterm.js 的多格矩阵终端工作台。
 *
 * - 全量跟随方解石全局主题（7 套浅/暗主题 + Studio/Sharp/Glass 风格 + Comfortable/Compact 密度）；
 * - 全部网格格共用 1 条多路复用 SSE 通道（`terminalSessionId=*`），9 格（3×3）/ 16 格（4×4）并发启动零阻塞，绝不触及浏览器 HTTP/1.1 6 连接上限；
 * - 多标签网格工作区 + 4×4 交互式矩阵 + 矩形合并/拆分蓝图 + 升级版每格顶条（序号/活态灯/双击改名/单格放大/^C/清屏/重启）+ 群发广播条。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import type { DaemonTransport, TerminalStreamEvent } from "../api/transport.ts";
import { UiIcon } from "./icons.tsx";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { useThemePrefs } from "../lib/theme-prefs.ts";
import { useBuiltinComponentsPrefs } from "../lib/use-builtin-components-prefs.ts";
import {
  canMergeBlueprintCells,
  createBlueprintCells,
  equalFractions,
  readTerminalGridPrefs,
  resolveTerminalCanvasTheme,
  writeTerminalGridPrefs,
  type GridBlueprintCell,
  type TerminalGridCell,
  type TerminalGridPrefs,
  type TerminalGridPresetId,
  type TerminalGridTab,
  type TerminalShellId,
} from "../lib/terminal-grid-model.ts";
import {
  TERMINAL_DEFAULT_HEIGHT as DEFAULT_HEIGHT,
  TerminalGridSidebar,
  TerminalGridStage,
  TerminalStatusBar,
  TerminalTopbar,
  isTerminalPresetMatch,
  shellShortTag,
  startTerminalDrawerResize,
  type TerminalSessionSummary,
} from "../features/terminal-grid/index.ts";
import "../styles/terminal-grid.css";

export interface TerminalDockProps {
  open: boolean;
  /** 内嵌整页模式：铺满内置组件工作台容器，不作为固定底栏悬浮。 */
  inline?: boolean;
  transport: DaemonTransport;
  onClose: () => void;
  onOpenInPage?: () => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

let tabSeqCounter = 1;
function nextTabId(): string {
  return `tg_tab_${Date.now().toString(36)}_${tabSeqCounter++}`;
}

export function TerminalDock(props: TerminalDockProps) {
  const { open, transport, onClose, onNotify } = props;
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const appTheme = useThemePrefs();
  const [compPrefs] = useBuiltinComponentsPrefs();
  const termPrefs = compPrefs.terminal;

  const [height, setHeight] = useState(DEFAULT_HEIGHT);
  const [fullscreen, setFullscreen] = useState(false);
  const [gridPrefs, setGridPrefs] = useState<TerminalGridPrefs>(() =>
    readTerminalGridPrefs(termPrefs.defaultShell),
  );
  const [sessionsById, setSessionsById] = useState<Record<string, TerminalSessionSummary>>({});
  const [workspaceDir, setWorkspaceDir] = useState<string>("");
  const [tabs, setTabs] = useState<TerminalGridTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [activeCellId, setActiveCellId] = useState<string | null>(null);
  const [maximizedCellId, setMaximizedCellId] = useState<string | null>(null);
  const [editingCellId, setEditingCellId] = useState<string | null>(null);
  const [editingCellTitle, setEditingCellTitle] = useState("");
  const [cellDims, setCellDims] = useState<Record<string, { cols: number; rows: number }>>({});
  const [gridBusy, setGridBusy] = useState(false);

  // 左侧矩阵设计器草稿状态
  const [designerRows, setDesignerRows] = useState(2);
  const [designerCols, setDesignerCols] = useState(2);
  const [hoverDim, setHoverDim] = useState<{ r: number; c: number } | null>(null);
  const [blueprintCells, setBlueprintCells] = useState<GridBlueprintCell[]>(() => createBlueprintCells(2, 2));
  const [selectedBlueprintIds, setSelectedBlueprintIds] = useState<string[]>([]);

  // 群发广播条
  const [broadcastOpen, setBroadcastOpen] = useState(false);
  const [broadcastText, setBroadcastText] = useState("");
  const [bootstrapping, setBootstrapping] = useState(false);
  const initializedRef = useRef(false);
  const tabNumberRef = useRef(1);
  const transportRef = useRef(transport);
  transportRef.current = transport;

  // 单一共享多路复用终端 SSE 监听注册表（任意多格仅占 1 条 HTTP 连接）
  const muxListenersRef = useRef<Map<string, Set<(ev: TerminalStreamEvent) => void>>>(new Map());

  const subscribeSessionStream = useCallback(
    (sessionId: string, listener: (ev: TerminalStreamEvent) => void): (() => void) => {
      let set = muxListenersRef.current.get(sessionId);
      if (!set) {
        set = new Set();
        muxListenersRef.current.set(sessionId, set);
      }
      set.add(listener);
      return () => {
        const cur = muxListenersRef.current.get(sessionId);
        if (!cur) return;
        cur.delete(listener);
        if (cur.size === 0) muxListenersRef.current.delete(sessionId);
      };
    },
    [],
  );

  // 仅建立一条共享多路复用 SSE（`terminalSessionId=*`），彻底根治 9 格/16 格与新建标签被 HTTP/1.1 6 连接池卡死
  useEffect(() => {
    if (!open || !termPrefs.enabled) return;
    const sub = transport.subscribeTerminal?.("*", (frame) => {
      const listeners = muxListenersRef.current.get(frame.sessionId);
      if (!listeners) return;
      for (const fn of listeners) fn(frame);
    });
    return () => {
      sub?.close();
    };
  }, [open, termPrefs.enabled, transport]);

  const updateGridPrefs = useCallback((patch: Partial<TerminalGridPrefs>) => {
    setGridPrefs((prev) => {
      const next = { ...prev, ...patch };
      writeTerminalGridPrefs(next);
      return next;
    });
  }, []);

  const xtermTheme = useMemo(
    () =>
      resolveTerminalCanvasTheme(gridPrefs.themeId, {
        colorScheme: appTheme.colorScheme,
        surfaceBg: appTheme.surfaceBg,
        surfaceSubtle: appTheme.surfaceSubtle,
        textPrimary: appTheme.textPrimary,
        accentColor: appTheme.accentColor,
      }),
    [gridPrefs.themeId, appTheme.colorScheme, appTheme.surfaceBg, appTheme.surfaceSubtle, appTheme.textPrimary, appTheme.accentColor],
  );

  const effectiveFontSize = Math.max(
    10,
    Math.min(24, Math.round((termPrefs.fontSize * gridPrefs.zoomPct) / 100)),
  );

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null,
    [tabs, activeTabId],
  );

  const activeCell = useMemo(() => {
    if (!activeTab) return null;
    return activeTab.cells.find((c) => c.id === activeCellId) ?? activeTab.cells[0] ?? null;
  }, [activeTab, activeCellId]);

  const activeSession = activeCell ? sessionsById[activeCell.sessionId] ?? null : null;

  const spawnPtySession = useCallback(
    async (opts?: { title?: string; shell?: TerminalShellId }): Promise<TerminalSessionSummary | null> => {
      try {
        const created = await transportRef.current.rpc<TerminalSessionSummary>("terminal.create", {
          shell: opts?.shell ?? gridPrefs.defaultShell,
          interactive: true,
          cols: 96,
          rows: 24,
          ...(opts?.title ? { title: opts.title } : {}),
        });
        if (created?.id) {
          setSessionsById((prev) => ({ ...prev, [created.id]: created }));
          return created;
        }
      } catch (err) {
        onNotify?.(
          L(`创建终端会话失败：${(err as Error).message}`, `Failed to create terminal: ${(err as Error).message}`),
          "error",
        );
      }
      return null;
    },
    [gridPrefs.defaultShell, onNotify, L],
  );

  /** 按蓝图新建一整个网格工作区标签（每格绑定一个独立真 PTY 会话）。 */
  const createGridTabFromBlueprint = useCallback(
    async (
      rows: number,
      cols: number,
      blueprint: readonly GridBlueprintCell[],
      tabLayoutName?: string,
    ): Promise<TerminalGridTab | null> => {
      setGridBusy(true);
      try {
        // 分小批并发拉起 ConPTY（每批 3 格），既快又避免 Windows 瞬时拉起 9~16 个 PowerShell 引发尖峰抖动
        const cells: TerminalGridCell[] = [];
        for (let i = 0; i < blueprint.length; i += 3) {
          const slice = blueprint.slice(i, i + 3);
          const batch = await Promise.all(
            slice.map((bp, offset) =>
              spawnPtySession({
                title: `${shellShortTag(gridPrefs.defaultShell)} #${i + offset + 1}`,
                shell: gridPrefs.defaultShell,
              }).then((sess) => ({ bp, sess })),
            ),
          );
          for (const item of batch) {
            if (!item.sess) continue;
            cells.push({
              ...item.bp,
              sessionId: item.sess.id,
              label: item.sess.title,
            });
          }
        }
        if (cells.length === 0) return null;
        const seq = tabNumberRef.current++;
        const newTab: TerminalGridTab = {
          id: nextTabId(),
          title: L(`网格 ${seq}`, `Grid ${seq}`),
          name: tabLayoutName ?? `${rows}×${cols}`,
          rows,
          cols,
          cells,
          colFractions: equalFractions(cols),
          rowFractions: equalFractions(rows),
        };
        setTabs((prev) => [...prev, newTab]);
        setActiveTabId(newTab.id);
        setActiveCellId(cells[0]!.id);
        setMaximizedCellId(null);
        return newTab;
      } finally {
        setGridBusy(false);
      }
    },
    [gridPrefs.defaultShell, spawnPtySession, L],
  );

  /** 将指定蓝图套用到当前活跃标签：优先复用当前页已有活 PTY，不足分批补建、多余关闭。 */
  const applyBlueprintToActiveTab = useCallback(
    async (rows: number, cols: number, blueprint: readonly GridBlueprintCell[], nameOverride?: string) => {
      if (!activeTab) {
        await createGridTabFromBlueprint(rows, cols, blueprint, nameOverride);
        return;
      }
      setGridBusy(true);
      try {
        const existingCells = activeTab.cells;
        const nextCells: TerminalGridCell[] = [];
        const toCreate: Array<{ idx: number; bp: GridBlueprintCell }> = [];
        for (let i = 0; i < blueprint.length; i += 1) {
          const bp = blueprint[i]!;
          const reused = existingCells[i];
          if (reused) {
            nextCells[i] = {
              ...bp,
              sessionId: reused.sessionId,
              label: reused.label,
            };
          } else {
            toCreate.push({ idx: i, bp });
          }
        }
        for (let i = 0; i < toCreate.length; i += 3) {
          const slice = toCreate.slice(i, i + 3);
          const batch = await Promise.all(
            slice.map((item) =>
              spawnPtySession({
                title: `${shellShortTag(gridPrefs.defaultShell)} #${item.idx + 1}`,
                shell: gridPrefs.defaultShell,
              }).then((sess) => ({ ...item, sess })),
            ),
          );
          for (const item of batch) {
            if (item.sess) {
              nextCells[item.idx] = {
                ...item.bp,
                sessionId: item.sess.id,
                label: item.sess.title,
              };
            }
          }
        }
        const compacted = nextCells.filter((c): c is TerminalGridCell => Boolean(c));
        if (compacted.length === 0) return;

        const keptSessionIds = new Set(compacted.map((c) => c.sessionId));
        for (const old of existingCells) {
          if (!keptSessionIds.has(old.sessionId)) {
            void transportRef.current.rpc("terminal.close", { sessionId: old.sessionId }).catch(() => undefined);
            setSessionsById((prev) => {
              const copy = { ...prev };
              delete copy[old.sessionId];
              return copy;
            });
          }
        }

        setTabs((prev) =>
          prev.map((t) =>
            t.id === activeTab.id
              ? {
                  ...t,
                  name: nameOverride ?? `${rows}×${cols}`,
                  rows,
                  cols,
                  cells: compacted,
                  colFractions: equalFractions(cols),
                  rowFractions: equalFractions(rows),
                }
              : t,
          ),
        );
        setActiveCellId(compacted[0]!.id);
        setMaximizedCellId(null);
      } finally {
        setGridBusy(false);
      }
    },
    [activeTab, createGridTabFromBlueprint, gridPrefs.defaultShell, spawnPtySession],
  );

  // 首次打开时初始化：优先接管后端已有活 PTY 会话，否则默认拉起 1×1 真 PTY 会话
  useEffect(() => {
    if (!open || !termPrefs.enabled || initializedRef.current) return;
    initializedRef.current = true;
    setBootstrapping(true);
    void (async () => {
      try {
        const res = await transportRef.current.rpc<{
          sessions?: TerminalSessionSummary[];
          defaultWorkspaceDir?: string;
        }>("terminal.list", {});
        if (res?.defaultWorkspaceDir) setWorkspaceDir(res.defaultWorkspaceDir);
        const live = Array.isArray(res?.sessions)
          ? res.sessions.filter((s) => s.status !== "closed" && s.mode === "pty")
          : [];
        if (live.length > 0) {
          const map: Record<string, TerminalSessionSummary> = {};
          for (const s of live) map[s.id] = s;
          setSessionsById(map);
          const count = Math.min(live.length, 9);
          const rows = count <= 1 ? 1 : count <= 2 ? 1 : count <= 4 ? 2 : 3;
          const cols = count <= 1 ? 1 : count <= 2 ? 2 : count <= 4 ? 2 : 3;
          const bpCells = createBlueprintCells(rows, cols);
          const cells: TerminalGridCell[] = bpCells.slice(0, live.length).map((cell, idx) => ({
            ...cell,
            sessionId: live[idx]!.id,
            label: live[idx]!.title,
          }));
          const seq = tabNumberRef.current++;
          const tab: TerminalGridTab = {
            id: nextTabId(),
            title: L(`网格 ${seq}`, `Grid ${seq}`),
            name: `${rows}×${cols}`,
            rows,
            cols,
            cells,
            colFractions: equalFractions(cols),
            rowFractions: equalFractions(rows),
          };
          setTabs([tab]);
          setActiveTabId(tab.id);
          setActiveCellId(cells[0]!.id);
          return;
        }
        await createGridTabFromBlueprint(1, 1, createBlueprintCells(1, 1), "1×1");
      } finally {
        setBootstrapping(false);
      }
    })();
  }, [open, termPrefs.enabled, createGridTabFromBlueprint, L]);

  // 监听工作区切换：实时同步默认工作区路径，供状态栏一键 cd 到新项目目录
  useEffect(() => {
    const onSwitched = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ workspaceDir?: string }>).detail;
      if (detail?.workspaceDir) setWorkspaceDir(detail.workspaceDir);
    };
    window.addEventListener("calcite:workspace-switched", onSwitched);
    return () => window.removeEventListener("calcite:workspace-switched", onSwitched);
  }, []);

  const handleSyncWorkspaceCwd = useCallback(() => {
    if (!workspaceDir || !activeCell) return;
    const escaped = workspaceDir.replace(/"/g, '\\"');
    void transportRef.current
      .rpc("terminal.write", { sessionId: activeCell.sessionId, data: `cd "${escaped}"\r` })
      .then(() => {
        setSessionsById((prev) => {
          const cur = prev[activeCell.sessionId];
          return cur ? { ...prev, [activeCell.sessionId]: { ...cur, cwd: workspaceDir } } : prev;
        });
        onNotify?.(L("已将当前终端切换至最新工作区目录", "Synced terminal CWD to active workspace"), "info");
      })
      .catch(() => undefined);
  }, [workspaceDir, activeCell, onNotify, L]);

  // 网格级键盘快捷键（Ctrl+Shift+M 放大单格、Ctrl+1..9 切格、Alt+方向键切格；IME 组合态严格避让）
  useEffect(() => {
    if (!open || !activeTab) return;
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.isComposing || ev.keyCode === 229 || ev.key === "Process") return;
      const mod = ev.ctrlKey || ev.metaKey;
      if (mod && ev.shiftKey && ev.key.toLowerCase() === "m") {
        ev.preventDefault();
        if (activeCell) {
          setMaximizedCellId((prev) => (prev === activeCell.id ? null : activeCell.id));
        }
        return;
      }
      if (ev.key === "Escape" && maximizedCellId) {
        setMaximizedCellId(null);
        return;
      }
      if (mod && !ev.shiftKey && !ev.altKey && ev.key >= "1" && ev.key <= "9") {
        const idx = Number(ev.key) - 1;
        const target = activeTab.cells[idx];
        if (target) {
          ev.preventDefault();
          setActiveCellId(target.id);
        }
        return;
      }
      if (ev.altKey && !mod && ev.key.startsWith("Arrow") && activeCell) {
        const dr = ev.key === "ArrowUp" ? -1 : ev.key === "ArrowDown" ? 1 : 0;
        const dc = ev.key === "ArrowLeft" ? -1 : ev.key === "ArrowRight" ? 1 : 0;
        if (dr === 0 && dc === 0) return;
        const targetR = activeCell.row + dr;
        const targetC = activeCell.col + dc;
        const neighbor = activeTab.cells.find(
          (c) =>
            c.id !== activeCell.id &&
            targetR >= c.row &&
            targetR < c.row + c.rowSpan &&
            targetC >= c.col &&
            targetC < c.col + c.colSpan,
        );
        if (neighbor) {
          ev.preventDefault();
          setActiveCellId(neighbor.id);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, activeTab, activeCell, maximizedCellId]);

  const handleCloseTab = async (tabId: string): Promise<void> => {
    const target = tabs.find((t) => t.id === tabId);
    if (target) {
      for (const c of target.cells) {
        void transportRef.current.rpc("terminal.close", { sessionId: c.sessionId }).catch(() => undefined);
      }
      setSessionsById((prev) => {
        const copy = { ...prev };
        for (const c of target.cells) delete copy[c.sessionId];
        return copy;
      });
    }
    const remaining = tabs.filter((t) => t.id !== tabId);
    setTabs(remaining);
    if (activeTabId === tabId) {
      const next = remaining[remaining.length - 1] ?? null;
      setActiveTabId(next?.id ?? null);
      setActiveCellId(next?.cells[0]?.id ?? null);
      setMaximizedCellId(null);
    }
    if (remaining.length === 0) {
      await createGridTabFromBlueprint(1, 1, createBlueprintCells(1, 1), "1×1");
    }
  };

  const handleCloseCell = async (tabId: string, cell: TerminalGridCell): Promise<void> => {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return;
    if (tab.cells.length <= 1) {
      await handleCloseTab(tabId);
      return;
    }
    void transportRef.current.rpc("terminal.close", { sessionId: cell.sessionId }).catch(() => undefined);
    setSessionsById((prev) => {
      const copy = { ...prev };
      delete copy[cell.sessionId];
      return copy;
    });
    const remaining = tab.cells.filter((c) => c.id !== cell.id);
    setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, cells: remaining } : t)));
    if (activeCellId === cell.id) setActiveCellId(remaining[0]?.id ?? null);
    if (maximizedCellId === cell.id) setMaximizedCellId(null);
  };

  const handleInterruptCell = async (sessionId: string): Promise<void> => {
    try {
      await transportRef.current.rpc("terminal.interrupt", { sessionId });
    } catch (err) {
      console.warn("[terminal-dock] terminal.interrupt RPC failed:", err);
    }
  };

  const handleClearCell = async (sessionId: string): Promise<void> => {
    try {
      await transportRef.current.rpc("terminal.clear", { sessionId });
    } catch (err) {
      console.warn("[terminal-dock] terminal.clear RPC failed:", err);
    }
  };

  const handleRestartCell = async (sessionId: string): Promise<void> => {
    try {
      const restarted = await transportRef.current.rpc<TerminalSessionSummary>("terminal.restart", { sessionId });
      if (restarted?.id) {
        setSessionsById((prev) => ({ ...prev, [restarted.id]: restarted }));
      }
      onNotify?.(L("已重启终端会话", "Terminal session restarted"), "info");
    } catch (err) {
      onNotify?.(L(`重启失败：${(err as Error).message}`, `Restart failed: ${(err as Error).message}`), "error");
    }
  };

  const commitCellRename = async (cell: TerminalGridCell): Promise<void> => {
    const clean = editingCellTitle.trim();
    setEditingCellId(null);
    if (!clean) return;
    setTabs((prev) =>
      prev.map((t) => ({
        ...t,
        cells: t.cells.map((c) => (c.id === cell.id ? { ...c, label: clean } : c)),
      })),
    );
    try {
      const updated = await transportRef.current.rpc<TerminalSessionSummary>("terminal.rename", {
        sessionId: cell.sessionId,
        title: clean,
      });
      if (updated?.id) setSessionsById((prev) => ({ ...prev, [updated.id]: updated }));
    } catch (err) {
      console.warn("[terminal-dock] terminal.rename RPC failed:", err);
    }
  };

  const handleSendCommand = async (cmd: string, toAll: boolean): Promise<void> => {
    const text = cmd.trim();
    if (!text || !activeTab) return;
    const payload = `${text}\r`;
    if (toAll) {
      const ids = activeTab.cells.map((c) => c.sessionId);
      try {
        await transportRef.current.rpc("terminal.broadcast", { sessionIds: ids, data: payload });
        onNotify?.(L(`已向当前页 ${ids.length} 个终端格群发命令`, `Broadcasted to ${ids.length} terminal cells`), "info");
      } catch {
        for (const id of ids) {
          void transportRef.current.rpc("terminal.write", { sessionId: id, data: payload }).catch(() => undefined);
        }
      }
      return;
    }
    if (activeCell) {
      await transportRef.current
        .rpc("terminal.write", { sessionId: activeCell.sessionId, data: payload })
        .catch(() => undefined);
    }
  };

  const handleBroadcastSubmit = async (ev: FormEvent): Promise<void> => {
    ev.preventDefault();
    const text = broadcastText.trim();
    if (!text) return;
    setBroadcastText("");
    await handleSendCommand(text, true);
  };

  const handleDrawerResizeStart = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (fullscreen) return;
    event.preventDefault();
    startTerminalDrawerResize(event.clientY, height, setHeight);
  };

  const handlePickMatrixDim = (r: number, c: number): void => {
    setDesignerRows(r);
    setDesignerCols(c);
    setBlueprintCells(createBlueprintCells(r, c));
    setSelectedBlueprintIds([]);
  };

  const toggleBlueprintSelect = (cellId: string): void => {
    setSelectedBlueprintIds((prev) =>
      prev.includes(cellId) ? prev.filter((id) => id !== cellId) : [...prev, cellId],
    );
  };

  const canMergeSelected = useMemo(
    () => canMergeBlueprintCells(blueprintCells, selectedBlueprintIds).ok,
    [blueprintCells, selectedBlueprintIds],
  );

  const canSplitSelected = useMemo(() => {
    if (selectedBlueprintIds.length !== 1) return false;
    const target = blueprintCells.find((c) => c.id === selectedBlueprintIds[0]);
    return Boolean(target && (target.rowSpan > 1 || target.colSpan > 1));
  }, [blueprintCells, selectedBlueprintIds]);

  if (!open) return null;

  const inline = Boolean(props.inline);

  const activePresetMatch = (presetId: TerminalGridPresetId): boolean =>
    isTerminalPresetMatch(activeTab, presetId);

  const activeDims = activeCell ? cellDims[activeCell.sessionId] : undefined;
  const displayCwd = activeSession?.cwd || workspaceDir || "";

  return (
    <section
      data-testid="terminal-dock"
      data-mode={inline ? "inline" : fullscreen ? "fullscreen" : "drawer"}
      aria-label={L("内置网格终端工作台", "Built-in Terminal Grid Workspace")}
      className="tg-root"
      style={
        inline
          ? { position: "relative" }
          : {
              position: "fixed",
              left: 0,
              right: 0,
              bottom: 0,
              top: fullscreen ? 50 : undefined,
              height: fullscreen ? undefined : height,
              zIndex: 75,
              borderTop: "1px solid var(--border-strong, var(--border))",
              boxShadow: "0 -12px 32px color-mix(in srgb, var(--text-1) 16%, transparent)",
            }
      }
    >
      {/* 抽屉模式顶部拖拽高度手柄 */}
      {!inline && !fullscreen && (
        <div
          data-testid="terminal-dock-resizer"
          onMouseDown={handleDrawerResizeStart}
          onDoubleClick={() => setHeight(DEFAULT_HEIGHT)}
          title={L("拖拽调整终端高度，双击恢复默认", "Drag to resize height, double-click to reset")}
          style={{ height: 5, cursor: "ns-resize", background: "transparent", flex: "none" }}
        />
      )}

      <TerminalTopbar
        L={L}
        gridPrefs={gridPrefs}
        updateGridPrefs={updateGridPrefs}
        tabs={tabs}
        activeTab={activeTab}
        activeCell={activeCell}
        setActiveTabId={setActiveTabId}
        setActiveCellId={setActiveCellId}
        setMaximizedCellId={setMaximizedCellId}
        handleCloseTab={handleCloseTab}
        gridBusy={gridBusy}
        createGridTabFromBlueprint={createGridTabFromBlueprint}
        activePresetMatch={activePresetMatch}
        applyBlueprintToActiveTab={applyBlueprintToActiveTab}
        broadcastOpen={broadcastOpen}
        setBroadcastOpen={setBroadcastOpen}
        broadcastText={broadcastText}
        setBroadcastText={setBroadcastText}
        handleBroadcastSubmit={handleBroadcastSubmit}
        handleInterruptCell={handleInterruptCell}
        handleClearCell={handleClearCell}
        inline={inline}
        onOpenInPage={props.onOpenInPage}
        fullscreen={fullscreen}
        setFullscreen={setFullscreen}
        onClose={onClose}
      />

      {!termPrefs.enabled ? (
        <div
          data-testid="terminal-dock-disabled"
          style={{ flex: 1, display: "grid", placeItems: "center", padding: 20, textAlign: "center", color: "var(--text-2)" }}
        >
          <div style={{ display: "grid", gap: 6 }}>
            <strong style={{ color: "var(--text-1)" }}>{L("内置终端已在设置中停用", "Built-in Terminal is Disabled")}</strong>
            <span style={{ fontSize: 12 }}>
              {L("请前往「设置 → 内置组件 → 内置工作区终端」重新开启。", "Re-enable under Settings -> Built-in Components -> Built-in Terminal.")}
            </span>
          </div>
        </div>
      ) : (
        <div className="tg-body">
          {gridPrefs.sidebarOpen && (
            <TerminalGridSidebar
              L={L}
              designerRows={designerRows}
              designerCols={designerCols}
              hoverDim={hoverDim}
              setHoverDim={setHoverDim}
              handlePickMatrixDim={handlePickMatrixDim}
              blueprintCells={blueprintCells}
              setBlueprintCells={setBlueprintCells}
              selectedBlueprintIds={selectedBlueprintIds}
              setSelectedBlueprintIds={setSelectedBlueprintIds}
              toggleBlueprintSelect={toggleBlueprintSelect}
              canMergeSelected={canMergeSelected}
              canSplitSelected={canSplitSelected}
              gridBusy={gridBusy}
              applyBlueprintToActiveTab={applyBlueprintToActiveTab}
              createGridTabFromBlueprint={createGridTabFromBlueprint}
              broadcastOpen={broadcastOpen}
              handleSendCommand={handleSendCommand}
              gridPrefs={gridPrefs}
              updateGridPrefs={updateGridPrefs}
            />
          )}

          <TerminalGridStage
            L={L}
            activeTab={activeTab}
            activeCell={activeCell}
            maximizedCellId={maximizedCellId}
            setMaximizedCellId={setMaximizedCellId}
            setActiveCellId={setActiveCellId}
            bootstrapping={bootstrapping}
            sessionsById={sessionsById}
            setSessionsById={setSessionsById}
            gridPrefs={gridPrefs}
            editingCellId={editingCellId}
            setEditingCellId={setEditingCellId}
            editingCellTitle={editingCellTitle}
            setEditingCellTitle={setEditingCellTitle}
            commitCellRename={commitCellRename}
            handleInterruptCell={handleInterruptCell}
            handleClearCell={handleClearCell}
            handleRestartCell={handleRestartCell}
            handleCloseCell={handleCloseCell}
            transport={transport}
            subscribeSessionStream={subscribeSessionStream}
            xtermTheme={xtermTheme}
            effectiveFontSize={effectiveFontSize}
            scrollback={termPrefs.maxOutputLines}
            setCellDims={setCellDims}
          />
        </div>
      )}

      <TerminalStatusBar
        L={L}
        displayCwd={displayCwd}
        workspaceDir={workspaceDir}
        activePid={activeSession?.pid}
        activeDims={activeDims}
        onSyncWorkspaceCwd={activeCell && workspaceDir && activeSession?.cwd && activeSession.cwd.toLowerCase() !== workspaceDir.toLowerCase() ? handleSyncWorkspaceCwd : undefined}
        onNotify={onNotify}
      />
    </section>
  );
}
