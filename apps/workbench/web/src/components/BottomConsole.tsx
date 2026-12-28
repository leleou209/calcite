/** Wave 5 · W5-3 Dify 风格底部控制台（变量/实时流/效率瀑布 + 运行室 + 终端/问题）。 */
import { Suspense, lazy, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { RunView, SlotEntry, Topology } from "../types.ts";
import type { DaemonTransport } from "../api/transport.ts";
import type { InteractionStore } from "../store/interaction-store.ts";
import type { ServerTruthState } from "../store/server-truth.ts";
import { CalciteSelect } from "./CalciteUi.tsx";
import { IconChevron, UiIcon } from "./icons.tsx";
import { resolveNodeDisplayName } from "../lib/ui-labels.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { startPaneResizeDrag } from "../lib/pane-resize-drag.ts";
import { BottomDockHost } from "../shell/BottomDockHost.tsx";
import { resolveBottomDockScope } from "../shell/bottom-dock-registry.ts";
import { StatusBadge } from "../ui-kit/index.ts";
import { RUN_STARTED_EVENT, type RunStartedDetail } from "./wave3-ui-logic.ts";
import {
  CORE_TABS,
  IDE_TABS,
  RUNROOM_TABS,
  TAB_LABEL,
  isChamberBusNode,
  localizeDuration,
  localizeRunStatus,
  runStatusBadgeTone,
  valueText,
  type ConsoleTab,
  type IdeConsoleTab,
  type RunRoomConsoleTab,
} from "./bottom-console-helpers.ts";

export type { ConsoleTab, IdeConsoleTab, RunRoomConsoleTab };

const BottomConsolePanes = lazy(() => import("./BottomConsolePanes.tsx").then((m) => ({ default: m.BottomConsolePanes })));

export interface BottomConsoleProps {
  server: ServerTruthState;
  topology: Topology | null;
  transport: DaemonTransport;
  interactionStore: InteractionStore;
  onRefresh: () => Promise<void>;
  openTab?: ConsoleTab;
  openNonce?: number;
  hidden?: boolean;
  bodyHeight?: number;
  onResizeHeight?: (nextHeight: number) => void;
  onResetHeight?: () => void;
  chamberPath?: string[];
  chamberGraphId?: string | null;
  renderRunRoomTab?: (
    tab: RunRoomConsoleTab,
    ctx: {
      preferredRunId?: string;
      compareRunPair?: { runIdA: string; runIdB: string; nonce: number };
      onOpenArtifactsForRun: (runId: string) => void;
      onCompareRuns: (runIdA: string, runIdB: string) => void;
    },
  ) => ReactNode;
  timeTravelSeq?: number | null;
  timeTravelView?: RunView | null;
  timeTravelNodeUid?: string | null;
  onExitTimeTravel?: () => void;
  onReplayFromStep?: (nodeUid: string | null, seq: number) => void;
  activeProjectId?: string;
  activeProjectName?: string | null;
  activeBranchName?: string | null;
  activeCanvasGraphId?: string | null;
  isCanvasRoute?: boolean;
  activeRunStatus?: string | null;
  onQuickRun?: () => void;
  onResumeRun?: () => void;
  onStopRun?: () => void;
  onJumpToGraph?: (graphId: string) => void;
  toggleNonce?: number;
  toggleTab?: ConsoleTab;
  toggleTabNonce?: number;
  collapseNonce?: number;
  desktopControlEnabled?: boolean;
  desktopEmergencyStopped?: boolean;
  onOpenDesktop?: () => void;
  renderIdeTab?: (tab: IdeConsoleTab) => ReactNode;
  ideProblemsCount?: number;
}

export function BottomConsole(props: BottomConsoleProps) {
  const { server, topology, transport, interactionStore } = props;
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [expanded, setExpanded] = useState(false);
  const [tab, setTab] = useState<ConsoleTab>("vars");
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const [selectedArtifactRunId, setSelectedArtifactRunId] = useState<string | undefined>(undefined);
  const [compareRunPair, setCompareRunPair] = useState<{ runIdA: string; runIdB: string; nonce: number } | undefined>(undefined);
  const [entries, setEntries] = useState<Record<string, SlotEntry[]>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [boardDrafts, setBoardDrafts] = useState<Record<string, string>>({});
  const [busyNode, setBusyNode] = useState<string | null>(null);
  const lastOpenNonce = useRef<number | undefined>(props.openNonce);
  const lastToggleNonce = useRef<number | undefined>(props.toggleNonce);
  const lastToggleTabNonce = useRef<number | undefined>(props.toggleTabNonce);
  const lastCollapseNonce = useRef<number | undefined>(props.collapseNonce);
  const [pinnedGraphId, setPinnedGraphId] = useState<string | null>(null);
  const [pinnedRunId, setPinnedRunId] = useState<string | null>(null);
  const activeProjectId = props.activeProjectId ?? "";
  const prevProjectIdRef = useRef<string | null>(activeProjectId || null);
  const lastKnownPendingRef = useRef<number | null>(null);
  const lastKnownRunningRef = useRef<number | null>(null);

  const connected = server.connection.connected;
  const reconnecting = server.connectionHealth === "reconnecting";
  const runningCount = server.activeRunView?.status === "running" ? 1 : 0;
  const pendingCount = server.pendingGates.length;

  if (connected && !reconnecting) {
    lastKnownPendingRef.current = pendingCount;
    lastKnownRunningRef.current = runningCount;
  }

  const graphNames = useMemo(() => {
    const map: Record<string, string> = {};
    for (const g of server.workspaceGraphs) map[g.graphId] = g.name;
    if (topology?.id && topology.name && !map[topology.id]) map[topology.id] = topology.name;
    return map;
  }, [server.workspaceGraphs, topology?.id, topology?.name]);

  const chamberLabel = useMemo(() => {
    const path = props.chamberPath;
    if (!path || path.length === 0) return null;
    const lastUid = path[path.length - 1]!;
    if (server.topology?.nodes[lastUid]) return resolveNodeDisplayName(lastUid, server.topology, server.prefabs);
    if (topology && topology.id !== server.topology?.id && topology.name) return topology.name;
    return lastUid;
  }, [props.chamberPath, server.topology, server.prefabs, topology]);

  const dockScope = useMemo(
    () =>
      resolveBottomDockScope({
        pinnedGraphId, pinnedRunId,
        activeCanvasGraphId: props.activeCanvasGraphId ?? topology?.id ?? server.activeGraphId ?? null,
        activeProjectId, activeProjectName: props.activeProjectName ?? null,
        activeBranchName: props.activeBranchName ?? null, chamberLabel,
        prevProjectId: prevProjectIdRef.current, graphNames,
      }),
    [pinnedGraphId, pinnedRunId, props.activeCanvasGraphId, topology?.id, server.activeGraphId, activeProjectId, props.activeProjectName, props.activeBranchName, chamberLabel, graphNames],
  );

  useEffect(() => {
    if (prevProjectIdRef.current !== null && prevProjectIdRef.current !== activeProjectId) {
      setPinnedGraphId(null);
      setPinnedRunId(null);
      setSelectedArtifactRunId(undefined);
    }
    prevProjectIdRef.current = activeProjectId;
  }, [activeProjectId]);

  const run = props.timeTravelView ?? server.activeRunView;
  const activeCanvasGraphId = props.activeCanvasGraphId ?? topology?.id ?? server.activeGraphId ?? null;
  const pinnedGraphMismatch = Boolean(pinnedGraphId && activeCanvasGraphId && pinnedGraphId !== activeCanvasGraphId);
  const graphId = dockScope.effectiveGraphId ?? activeCanvasGraphId;
  const inChamber = Boolean(props.chamberPath && props.chamberPath.length > 0);
  const archiveGraphId = inChamber ? (props.chamberGraphId ?? null) : graphId;
  const chamberKey = props.chamberPath?.join("/") ?? "";

  useEffect(() => {
    if (props.openNonce === undefined) return;
    if (props.openNonce === lastOpenNonce.current) return;
    lastOpenNonce.current = props.openNonce;
    setExpanded(true);
    setTab(props.openTab ?? "vars");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.openNonce]);

  useEffect(() => {
    if (props.toggleNonce === undefined || props.toggleNonce === lastToggleNonce.current) return;
    lastToggleNonce.current = props.toggleNonce;
    setExpanded((open) => !open);
  }, [props.toggleNonce]);
  useEffect(() => {
    if (props.toggleTabNonce === undefined || props.toggleTabNonce === lastToggleTabNonce.current) return;
    lastToggleTabNonce.current = props.toggleTabNonce;
    const target = props.toggleTab ?? "terminal";
    if (expandedRef.current && tabRef.current === target) {
      setExpanded(false);
    } else {
      setTab(target);
      setExpanded(true);
    }
  }, [props.toggleTabNonce, props.toggleTab]);
  useEffect(() => {
    if (props.collapseNonce === undefined || props.collapseNonce === lastCollapseNonce.current) return;
    lastCollapseNonce.current = props.collapseNonce;
    setExpanded(false);
  }, [props.collapseNonce]);

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const [key, entry] of Object.entries(server.blackboard)) next[key] = valueText(entry.value);
    setBoardDrafts(next);
  }, [server.blackboard]);

  // 展开「变量检查器」时才懒加载当前 Run 各节点最新留档，避免首屏 N+1；
  // U1-5：严格跳过已归档、不在当前拓扑或室节点总线（__chamber_in__ / __chamber_out__）以及无外部子图 ID 的室视图，杜绝 404 RPC。
  useEffect(() => {
    if (!expanded || (tab !== "vars" && tab !== "live") || !run) return;
    if (!archiveGraphId || pinnedGraphMismatch) {
      setEntries({});
      setDrafts({});
      return;
    }
    let alive = true;
    const nodes = run.nodes.filter((node) => {
      if (node.latestEntry === undefined) return false;
      if (isChamberBusNode(node.nodeUid)) return false;
      const topoNode = topology?.nodes[node.nodeUid];
      if (!topoNode || topoNode.lifecycle === "archived") return false;
      return true;
    });
    if (nodes.length === 0) {
      setEntries({});
      setDrafts({});
      return;
    }
    void Promise.all(
      nodes.map((node) =>
        transport
          .rpc<SlotEntry[]>("archive.list_entries", { graphId: archiveGraphId, nodeUid: node.nodeUid, branchId: run.branchId })
          .then((list) => [node.nodeUid, list] as const)
          .catch(() => [node.nodeUid, [] as SlotEntry[]] as const),
      ),
    ).then((pairs) => {
      if (!alive) return;
      const map: Record<string, SlotEntry[]> = {};
      for (const [nodeUid, list] of pairs) map[nodeUid] = list;
      setEntries(map);
      const next: Record<string, string> = {};
      for (const node of nodes) {
        const list = map[node.nodeUid] ?? [];
        const latest = list[list.length - 1];
        if (latest) next[node.nodeUid] = latest.output.content ?? "";
      }
      setDrafts(next);
    });
    return () => {
      alive = false;
    };
  }, [expanded, tab, run?.runId, run?.asOfSeq, archiveGraphId, pinnedGraphMismatch, chamberKey, topology?.version, transport]);

  const labelOf = (uid: string): string => resolveNodeDisplayName(uid, topology, server.prefabs);
  const guardPinnedGraphMismatch = (): boolean => {
    if (!pinnedGraphMismatch) return false;
    interactionStore.notify(
      L(
        `当前底部栏锁定在「${dockScope.pipelineName ?? pinnedGraphId}」，请先切换到该产线再执行修改`,
        `Bottom dock is pinned to "${dockScope.pipelineName ?? pinnedGraphId}". Switch to that pipeline before editing.`,
      ),
      "warn",
    );
    return true;
  };

  const pinAndRerun = async (nodeUid: string, skipPin = false): Promise<void> => {
    if (guardPinnedGraphMismatch()) return;
    if (!archiveGraphId || isChamberBusNode(nodeUid)) return;
    const topoNode = topology?.nodes[nodeUid];
    if (!topoNode || topoNode.lifecycle === "archived") return;
    const list = entries[nodeUid] ?? [];
    const latest = list[list.length - 1];
    if (!latest && !skipPin) {
      interactionStore.notify(L("该步骤还没有可锁定的输出", "This step has no output to pin yet"), "warn");
      return;
    }
    setBusyNode(nodeUid);
    try {
      if (!skipPin && latest) {
        await transport.rpc("archive.pin", {
          graphId: archiveGraphId, nodeUid, sourceEntry: latest.entry,
          payload: { content: drafts[nodeUid] ?? latest.output.content ?? "" }, note: "步骤输出：人工修改后锁定",
        });
      }
      const started = await transport.rpc<{ runId?: string }>("run.start", {
        graphId: archiveGraphId, branchId: run?.branchId ?? server.activeBranchId ?? "main",
        target: { mode: "replay_from_node", nodeUid }, reason: skipPin ? "步骤输出：从此步重跑下游" : "步骤输出：锁定并重跑下游",
      });
      if (started?.runId && archiveGraphId === graphId) {
        window.dispatchEvent(new CustomEvent<RunStartedDetail>(RUN_STARTED_EVENT, { detail: { runId: started.runId } }));
      }
      await props.onRefresh();
      interactionStore.notify(
        skipPin
          ? L(`已从「${labelOf(nodeUid)}」开始重跑下游步骤`, `Replaying downstream from "${labelOf(nodeUid)}"`)
          : L(`已锁定「${labelOf(nodeUid)}」的最新输出，并重跑下游步骤`, `Pinned latest output for "${labelOf(nodeUid)}" and replaying downstream`),
        "success",
      );
    } catch (err) {
      interactionStore.notify(L(`重跑失败：${(err as Error).message}`, `Replay failed: ${(err as Error).message}`), "error");
    } finally { setBusyNode(null); }
  };

  const saveBoard = async (key: string): Promise<void> => {
    if (guardPinnedGraphMismatch()) return;
    if (!graphId) return;
    try {
      await transport.rpc("blackboard.write", { graphId, key, value: boardDrafts[key] ?? "" });
      await props.onRefresh();
      interactionStore.notify(L(`共享变量 ${key} 已保存`, `Shared variable "${key}" saved`), "success");
    } catch (err) {
      interactionStore.notify(
        L(`共享变量保存失败：${(err as Error).message}`, `Failed to save shared variable: ${(err as Error).message}`),
        "error",
      );
    }
  };

  const toggleBoardPersist = async (key: string, nextPersist: boolean): Promise<void> => {
    if (guardPinnedGraphMismatch()) return;
    const topo = server.topology;
    if (!graphId || !topo) return;
    const prev = topo.blackboard?.[key] ?? { key, title: key, valueType: "json" };
    try {
      await transport.rpc("graph.apply", { graphId, baseVersion: topo.version, idempotencyKey: `bb-persist-${key}-${Date.now()}`, ops: [{ op: "upsert_blackboard_slot", slot: { ...prev, persistAcrossRuns: nextPersist } }] });
      await props.onRefresh();
    } catch (err) {
      interactionStore.notify(L(`更新持久化开关失败：${(err as Error).message}`, `Failed to toggle persistence: ${(err as Error).message}`), "error");
    }
  };

  const statusKey = run?.status ? run.status.toLowerCase() : "idle";
  const statusLabel = localizeRunStatus(run?.status, locale);
  const totalUsd = run?.costSummary.totalUsd ?? 0;
  const totalDurationMs = server.activeRunMetrics?.totalDurationMs;

  const [draggingHeight, setDraggingHeight] = useState(false);
  const scopeOptions = useMemo(
    () => [
      { value: "", label: L("跟随活跃产线", "Follow Active Pipeline") },
      ...server.workspaceGraphs.map((g) => ({ value: g.graphId, label: g.name })),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [server.workspaceGraphs, locale],
  );

  if (props.hidden) return null;

  const expandedHeight = 38 + (props.bodyHeight ?? 228);
  const pipelineTabs: readonly ConsoleTab[] = props.renderRunRoomTab
    ? [...CORE_TABS, ...RUNROOM_TABS.filter((id) => id === "artifacts" || id === "diff")]
    : CORE_TABS;
  const globalTabs: readonly ConsoleTab[] = [
    ...(props.renderRunRoomTab ? RUNROOM_TABS.filter((id) => id === "history" || id === "approvals") : []),
    ...(props.renderIdeTab ? IDE_TABS : []),
  ];
  const renderTabButton = (id: ConsoleTab) => (
    <button
      key={id}
      type="button"
      className={`c-tab ${tab === id ? "active" : ""}`}
      data-testid={`console-tab-${id}`}
      aria-selected={tab === id && expanded}
      onClick={() => { setTab(id); setExpanded(true); }}
    >
      <span>{pickLocale(locale, TAB_LABEL[id].zh, TAB_LABEL[id].en)}</span>
      {id === "approvals" && server.pendingGates.length > 0 && (
        <StatusBadge count={server.pendingGates.length} tone="warning" size="sm" className="nav-badge" data-testid="console-approvals-badge" />
      )}
      {id === "problems" && (props.ideProblemsCount ?? 0) > 0 && (
        <StatusBadge count={props.ideProblemsCount} tone="danger" size="sm" className="nav-badge" data-testid="console-problems-badge" />
      )}
    </button>
  );

  const expandedConsole = (
    <section
      className={`bottom-console expanded${draggingHeight ? " is-resizing" : ""}`}
      data-testid="bottom-console"
    >
      <div
        className="pane-splitter-h"
        data-testid="splitter-bottom-console"
        title={L("拖拽调整底部控制台高度（双击复位）", "Drag to resize bottom console (double-click to reset)")}
        onDoubleClick={() => props.onResetHeight?.()}
        onPointerDown={(event) => {
          if (!props.onResizeHeight) return;
          const startH = props.bodyHeight ?? 228;
          startPaneResizeDrag(event, {
            onStart: () => setDraggingHeight(true),
            onMove: ({ dy }) => props.onResizeHeight?.(startH - dy),
            onEnd: () => setDraggingHeight(false),
          });
        }}
      />
      <header className="console-bar">
        <button
          type="button"
          className="console-expand"
          data-testid={expanded ? "bottom-dock-toggle-btn" : undefined}
          onClick={() => setExpanded(false)}
          title={L("收起底部控制台 (Ctrl+J)", "Collapse console (Ctrl+J)")}
          aria-expanded={true}
        >
          <IconChevron size={13} className="rot" />
        </button>
        <div className="console-scope-group">
          <button
            type="button"
            className={`global-bottom-dock-scope-pill${dockScope.mode === "pinned-graph" ? " is-pinned" : ""}`}
            data-testid={expanded ? "bottom-dock-scope-pill" : undefined}
            onClick={() => {
              if (dockScope.effectiveGraphId && props.onJumpToGraph) {
                props.onJumpToGraph(dockScope.effectiveGraphId);
              }
            }}
            title={
              dockScope.effectiveGraphId
                ? L(`点击回到「${dockScope.scopeLabelZh}」画布`, `Jump to ${dockScope.scopeLabelEn} canvas`)
                : L("当前未绑定单产线", "No pipeline bound")
            }
          >
            {dockScope.mode === "pinned-graph" && <UiIcon name="pin" size={10} className="dock-scope-pin-icon" />}
            <i className={`status-dot ${statusKey}`} aria-hidden="true" />
            {dockScope.projectName && (
              <>
                <span className="dock-scope-project">{dockScope.projectName}</span>
                <span className="dock-scope-sep" aria-hidden="true">/</span>
              </>
            )}
            <span className="dock-scope-pipeline">{dockScope.pipelineName || L("全部产线", "All Pipelines")}</span>
          </button>
          {server.workspaceGraphs.length > 0 && (
            <CalciteSelect
              ariaLabel={L("选择底部控制台锁定的产线", "Pin bottom dock pipeline scope")}
              testId="bottom-dock-scope-select"
              compact
              value={dockScope.pinnedGraphId ?? ""}
              onValueChange={(next) => { setPinnedGraphId(next || null); setPinnedRunId(null); }}
              options={scopeOptions}
              style={{ minWidth: 112, maxWidth: 140 }}
            />
          )}
        </div>
        <nav className="console-tabs" aria-label={L("底部控制台标签", "Bottom console tabs")}>
          {pipelineTabs.map(renderTabButton)}
          {globalTabs.length > 0 && <span className="dock-tab-scope-divider" aria-hidden="true" />}
          {globalTabs.map(renderTabButton)}
        </nav>
        <span className="console-status">
          <StatusBadge
            dot
            live={statusKey === "running" || statusKey === "waiting" || statusKey === "waiting_human"}
            tone={runStatusBadgeTone(statusKey)}
            size="sm"
            className="console-status-badge"
          >
            {statusLabel}
          </StatusBadge>
          {run && typeof totalDurationMs === "number" && totalDurationMs > 0 ? <span>{localizeDuration(totalDurationMs, locale)}</span> : null}
          {run ? <b>${totalUsd.toFixed(3)}</b> : null}
          <span className="console-sep" />
          {server.pendingGates.length > 0 ? (
            <button
              type="button"
              className="console-pending-link"
              onClick={() => {
                setTab("approvals");
                setExpanded(true);
              }}
            >
              <StatusBadge dot live={false} tone="warning" size="sm">
                <b className="warn">{L(`${server.pendingGates.length} 待处理`, `${server.pendingGates.length} Pending`)}</b>
              </StatusBadge>
            </button>
          ) : (
            <StatusBadge tone="neutral" size="sm" className="console-idle-pill">
              {L("无待处理", "No Pending")}
            </StatusBadge>
          )}
        </span>
      </header>

      <div className="console-body" style={{ flex: 1, minHeight: 0 }}>
          {expanded && pinnedGraphMismatch && (tab === "vars" || tab === "live" || tab === "waterfall") && (
            <div
              className="var-strip-head"
              data-testid="bottom-dock-pinned-mismatch-banner"
              role="status"
              style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "6px 10px" }}
            >
              <span className="hint">
                {L(
                  `当前已锁定产线「${dockScope.pipelineName ?? pinnedGraphId}」，为防串写已暂停编辑，请跳转至目标产线。`,
                  `Pinned to "${dockScope.pipelineName ?? pinnedGraphId}". Edits are guarded to prevent cross-pipeline writes — switch to that pipeline first.`,
                )}
              </span>
              {pinnedGraphId && props.onJumpToGraph && (
                <button
                  type="button"
                  className="btn tiny primary"
                  data-testid="bottom-dock-jump-pinned-btn"
                  onClick={() => props.onJumpToGraph?.(pinnedGraphId)}
                >
                  {L("切换到目标产线", "Switch to Pinned Pipeline")}
                </button>
              )}
            </div>
          )}
          {expanded && (tab === "vars" || tab === "live" || tab === "waterfall") && (
            <Suspense fallback={null}>
              <BottomConsolePanes
                tab={tab}
                locale={locale}
                server={server}
                topology={topology}
                transport={transport}
                interactionStore={interactionStore}
                run={run}
                archiveGraphId={archiveGraphId}
                entries={entries}
                drafts={drafts}
                setDrafts={setDrafts}
                boardDrafts={boardDrafts}
                setBoardDrafts={setBoardDrafts}
                busyNode={busyNode}
                labelOf={labelOf}
                pinAndRerun={pinAndRerun}
                saveBoard={saveBoard}
                toggleBoardPersist={toggleBoardPersist}
                onRefresh={props.onRefresh}
                timeTravelSeq={props.timeTravelSeq}
                timeTravelNodeUid={props.timeTravelNodeUid}
                onExitTimeTravel={props.onExitTimeTravel}
                onReplayFromStep={props.onReplayFromStep}
              />
            </Suspense>
          )}

          {(tab === "history" || tab === "artifacts" || tab === "diff" || tab === "approvals") &&
            props.renderRunRoomTab && (
              <div className="console-runroom-pane" data-testid={`console-pane-${tab}`}>
                {props.renderRunRoomTab(tab, {
                  preferredRunId: selectedArtifactRunId,
                  compareRunPair,
                  onOpenArtifactsForRun: (runId) => {
                    setSelectedArtifactRunId(runId);
                    setTab("artifacts");
                    setExpanded(true);
                  },
                  onCompareRuns: (runIdA, runIdB) => {
                    setCompareRunPair((prev) => ({ runIdA, runIdB, nonce: (prev?.nonce ?? 0) + 1 }));
                    setTab("diff");
                    setExpanded(true);
                  },
                })}
              </div>
            )}

          {(tab === "terminal" || tab === "problems") && props.renderIdeTab && (
            <div className="console-ide-pane" data-testid={`console-pane-${tab}`}>
              {props.renderIdeTab(tab)}
            </div>
          )}
      </div>
    </section>
  );

  return (
    <BottomDockHost
      expanded={expanded}
      onToggleExpanded={() => setExpanded((open) => !open)}
      scope={dockScope}
      onJumpToScopeGraph={props.onJumpToGraph}
      runningCount={runningCount}
      pendingCount={pendingCount}
      connected={connected}
      reconnecting={reconnecting}
      lastKnownRunningCount={lastKnownRunningRef.current}
      lastKnownPendingCount={lastKnownPendingRef.current}
      statusKey={statusKey}
      statusSummary={run ? `${statusLabel}${totalUsd > 0 ? ` · $${totalUsd.toFixed(3)}` : ""}` : statusLabel}
      desktopEmergencyStopped={props.desktopEmergencyStopped}
      desktopControlEnabled={props.desktopControlEnabled}
      onOpenRunning={() => {
        setTab("history");
        setExpanded(true);
      }}
      onOpenApprovals={() => {
        setTab("approvals");
        setExpanded(true);
      }}
      onOpenDesktop={props.onOpenDesktop}
      resizing={draggingHeight}
      expandedHeight={expandedHeight}
      expandedContent={expandedConsole}
      isCanvasRoute={props.isCanvasRoute}
      activeRunStatus={props.activeRunStatus !== undefined ? props.activeRunStatus : (run?.status ?? null)}
      onQuickRun={props.onQuickRun}
      onResumeRun={props.onResumeRun}
      onStopRun={props.onStopRun}
    />
  );
}
