import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import type { Governance } from "@calcite/contract";
import { DaemonClient, DaemonError, exchangeBootstrapNonce, isAuthFailure, loadSlotsBatch } from "../api/daemon-client.ts";
import { ElectronIpcTransport } from "../api/electron-ipc-transport.ts";
import { normalizeProjectListResult, projectFallbackFromSystemInfo, type DaemonTransport, type ProjectListResult, type RunSubscription, type TransportEvent } from "../api/transport.ts";
import type { BlackboardEntry, Branch, Diagnostic, GateRequest, GraphSummary, Layout, ModelCatalogItem, ModelDefaultsConfig, Prefab, ProviderSummary, RunEfficiencyMetrics, RunView, RuntimeEvent, StaleState, SystemInfo, Topology } from "../types.ts";
import { interaction, layoutStore, serverTruth } from "../store/index.ts";
import { extractWorkBrowserMountFromMeta, workBrowserRegistry } from "../lib/work-browser-registry.ts";
import { summarizeGovernanceViewToLiveSnapshot } from "../store/server-truth.ts";
import { normalizeRunSummary, normalizeSlotMeta } from "../lib/graph-ops.ts";
import { CALCITE_MOUNTS_CHANGED_EVENT, getDesktopBridge, hasDirectDesktopIpc, hydrateDesktopPrefs as hydrateDesktopThemePrefs, isDesktopApp } from "../lib/desktop-bridge.ts";
import { hydrateDesktopPrefs } from "../lib/canvas-prefs.ts";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";
import { createGovernanceEventCursor, governanceDomainForCanvas, reduceGovernanceChangedEvent, type GovernanceEventCursor } from "../lib/governance-wiring.ts";
import { MODEL_NOT_CONFIGURED_EVENT, RUN_STARTED_EVENT, type ModelNotConfiguredDetail, type RunStartedDetail } from "../components/wave3-ui-logic.ts";
import { getIdeHostConfig } from "../api/ide-host-bridge.ts";
import { MODEL_NOTICE_CLEAR_EVENT, defaultDaemonBaseUrl, eraseBootstrapFromUrl, extractMethodList, loadSession, readBootstrapNonce, saveSession, withModelGuard } from "./useWorkbenchModalsAndHotkeys.ts";
import { scheduleStartupUpdateCheck } from "../components/settings/use-startup-update-check.ts";

function topologyOf(raw: unknown): Topology | null {
  if (!raw || typeof raw !== "object") return null;
  const graph = ((raw as Record<string, unknown>).graph ?? raw) as Topology;
  return graph && typeof graph.id === "string" && graph.nodes && graph.edges ? graph : null;
}

export interface DaemonSyncSharedRefs {
  transportRef: MutableRefObject<DaemonTransport>;
  runSub: MutableRefObject<RunSubscription | null>;
  graphSub: MutableRefObject<RunSubscription | null>;
  runRefreshTimer: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  graphTopologyTimer: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  graphAuxTimer: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  graphLoadSeqRef: MutableRefObject<number>;
  lastAppliedGraphHashRef: MutableRefObject<string | null>;
  refreshRef: MutableRefObject<() => Promise<void>>;
  refreshTopologyLightRef: MutableRefObject<(graphId: string) => Promise<void>>;
  refreshAuxRef: MutableRefObject<(graphId: string) => Promise<void>>;
  chamberRunSubRef: MutableRefObject<RunSubscription | null>;
  chamberRefreshTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
}

export interface UseDaemonSyncOptions {
  localeRef: MutableRefObject<LocaleId>;
  activeGraphId: string | null;
  activeBranchId: string | null;
  connectionConnected: boolean;
  setProject: (next: ProjectListResult) => void;
  setHasDraftChanges: (dirty: boolean) => void;
  onResetChamberOnTransportSwitch: () => void;
  onClearActiveGraphState: (graphs: GraphSummary[], prefabs: Prefab[] | null) => void;
  refs: DaemonSyncSharedRefs;
}

const INTERESTING_RUN_EVENTS = new Set([
  "gate_waiting", "gate_answered", "run_ended", "run_finished", "run_cancelled", "run_pausing", "run_paused",
  "node_started", "node_completed", "node_failed", "node_skipped", "node_pruned", "node_rejected",
  "node_sustained", "node_service_stopped", "node_bypassed", "node_cache_hit", "node_pinned_hit",
  "node_error_routed", "reject_reset", "return_loop_triggered", "budget_exceeded", "run_resumed", "run_started",
]);
const LIFECYCLE_RUN_EVENTS = new Set([
  "run_started", "run_ended", "run_finished", "run_cancelled", "run_paused", "run_resumed", "gate_waiting", "gate_answered",
]);
const GOVERNANCE_STREAM_EVENTS = new Set([
  "governance_turn_started",
  "governance_turn_delta",
  "governance_tool_call",
  "governance_turn_finished",
  "governance_stall_warning",
]);
const GOVERNANCE_SUMMARY_TRIGGER_EVENTS = new Set([
  "governance_turn_started",
  "governance_turn_finished",
  "governance_stall_warning",
]);

function patchOptimisticRunNode(runId: string, event: RuntimeEvent): void {
  serverTruth.applyOptimisticRunEvent(runId, event);
}

export function useDaemonSync(opts: UseDaemonSyncOptions) {
  const { localeRef, refs } = opts;
  const [transport, setTransport] = useState<DaemonTransport>(() => {
    const desktop = getDesktopBridge();
    const initial = hasDirectDesktopIpc(desktop)
      ? withModelGuard(new ElectronIpcTransport({ bridge: desktop, baseUrl: defaultDaemonBaseUrl() }))
      : (() => {
          const ideCfg = getIdeHostConfig();
          const saved = loadSession().connection;
          return withModelGuard(
            new DaemonClient({
              baseUrl: ideCfg?.daemonUrl || saved?.baseUrl || defaultDaemonBaseUrl(),
              token: ideCfg?.token || saved?.token || "",
            }),
          );
        })();
    refs.transportRef.current = initial;
    return initial;
  });
  const [authToken, setAuthToken] = useState<string>(() => getIdeHostConfig()?.token || loadSession().connection?.token || "");
  const [mediaTicket, setMediaTicket] = useState<string | undefined>(undefined);
  const [booting, setBooting] = useState(true);
  const [modelNotice, setModelNotice] = useState<ModelNotConfiguredDetail | null>(null);
  const [governanceRefreshSignal, setGovernanceRefreshSignal] = useState(0);
  const governanceCursorRef = useRef<GovernanceEventCursor>(createGovernanceEventCursor());
  const governanceSummaryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const governanceSummarySeqRef = useRef(0);
  const pendingMajorTopologyRefreshRef = useRef(false);
  const runListRefreshDue = useRef(false);

  const onResetChamberRef = useRef(opts.onResetChamberOnTransportSwitch);
  onResetChamberRef.current = opts.onResetChamberOnTransportSwitch;
  const onClearGraphRef = useRef(opts.onClearActiveGraphState);
  onClearGraphRef.current = opts.onClearActiveGraphState;
  const setProjectRef = useRef(opts.setProject);
  setProjectRef.current = opts.setProject;
  const setHasDraftChangesRef = useRef(opts.setHasDraftChanges);
  setHasDraftChangesRef.current = opts.setHasDraftChanges;

  const refreshGovernanceSummary = useCallback(async (graphId: string, branchId?: string | null): Promise<void> => {
    const t = refs.transportRef.current;
    if (t.mode !== "live" || !graphId) return;
    const snap = serverTruth.getSnapshot();
    if (snap.activeGraphId !== graphId) return;
    const domain = governanceDomainForCanvas(graphId, branchId ?? snap.activeBranchId);
    if (!domain) return;
    const seq = ++governanceSummarySeqRef.current;
    const view = await t
      .rpc<Governance.View>("governance.view", { ...domain, limit: 50 })
      .catch(() => null);
    if (!view || governanceSummarySeqRef.current !== seq) return;
    const latest = serverTruth.getSnapshot();
    if (latest.activeGraphId !== graphId) return;
    const latestBranch = latest.activeBranchId || "main";
    if (latestBranch !== domain.branchId) return;
    serverTruth.setGovernanceLiveSnapshot(
      summarizeGovernanceViewToLiveSnapshot(view, latest.liveCommanderStates),
    );
  }, [refs]);

  const scheduleGovernanceSummaryRefresh = useCallback((graphId: string, delayMs = 240): void => {
    if (refs.transportRef.current.mode !== "live" || !graphId) return;
    if (governanceSummaryTimerRef.current) clearTimeout(governanceSummaryTimerRef.current);
    governanceSummaryTimerRef.current = setTimeout(() => {
      governanceSummaryTimerRef.current = null;
      void refreshGovernanceSummary(graphId);
    }, delayMs);
  }, [refreshGovernanceSummary, refs]);

  useEffect(() => {
    governanceCursorRef.current = createGovernanceEventCursor(governanceDomainForCanvas(opts.activeGraphId, opts.activeBranchId));
    if (opts.activeGraphId && opts.connectionConnected && refs.transportRef.current.mode === "live") {
      scheduleGovernanceSummaryRefresh(opts.activeGraphId, 160);
    }
  }, [opts.activeGraphId, opts.activeBranchId, opts.connectionConnected, refs, scheduleGovernanceSummaryRefresh]);

  const clearTimersAndSubs = useCallback((): void => {
    refs.runSub.current?.close(); refs.runSub.current = null;
    refs.chamberRunSubRef.current?.close(); refs.chamberRunSubRef.current = null;
    refs.graphSub.current?.close(); refs.graphSub.current = null;
    for (const timer of [refs.runRefreshTimer, refs.chamberRefreshTimerRef, refs.graphTopologyTimer, refs.graphAuxTimer, governanceSummaryTimerRef]) {
      if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    }
  }, [refs]);

  const activateTransport = useCallback((next: DaemonTransport, initialMethods?: string[]): DaemonTransport => {
    clearTimersAndSubs();
    const guarded = withModelGuard(next, initialMethods);
    refs.transportRef.current = guarded;
    setTransport(guarded);
    onResetChamberRef.current();
    serverTruth.setRunView(null);
    serverTruth.clearRunEvents();
    serverTruth.setActiveRunMetrics(null);
    serverTruth.resetGovernanceLiveState();
    serverTruth.setConnectionHealth(next.mode === "demo" ? "demo" : "connected");
    interaction.resetScrubber(null);
    interaction.clearLiveStreams();
    interaction.openFocusNode(null);
    interaction.resetBreadcrumbs(null);
    return guarded;
  }, [clearTimersAndSubs, refs]);

  const refreshRunMetrics = useCallback(async (runId: string): Promise<void> => {
    try {
      const metrics = await refs.transportRef.current.rpc<RunEfficiencyMetrics>("run.metrics", { runId });
      if (serverTruth.getSnapshot().activeRunView?.runId === runId) serverTruth.setActiveRunMetrics(metrics);
    } catch (err) { console.debug("[useDaemonSync] run.metrics unavailable:", err); }
  }, [refs]);

  const syncRunState = useCallback(async (runId: string, syncOpts: { includeRunList?: boolean } = {}): Promise<void> => {
    const t = refs.transportRef.current;
    const snap = serverTruth.getSnapshot();
    const graphId = snap.activeGraphId;
    const branchId = snap.activeBranchId ?? "main";
    const uids = snap.topology && graphId ? Object.keys(snap.topology.nodes) : [];
    const [view, gates, staleness, board, runsRaw, slotMetaMap] = await Promise.all([
      t.rpc<RunView>("run.view", { runId }).catch(() => null),
      t.rpc<GateRequest[]>("supervise.pending", {}).catch(() => [] as GateRequest[]),
      graphId ? t.rpc<Record<string, StaleState>>("archive.staleness", { graphId, branchId }).catch(() => ({} as Record<string, StaleState>)) : Promise.resolve({} as Record<string, StaleState>),
      graphId ? t.rpc<Record<string, BlackboardEntry>>("blackboard.read", { graphId, branchId }).catch(() => ({} as Record<string, BlackboardEntry>)) : Promise.resolve({} as Record<string, BlackboardEntry>),
      syncOpts.includeRunList ? t.rpc<unknown[]>("run.list", {}).catch(() => null) : Promise.resolve(null),
      graphId && uids.length > 0
        ? loadSlotsBatch((m, p) => t.rpc(m, p), { graphId, branchId, nodeUids: uids })
            .then((batch) => Object.fromEntries(uids.map((uid) => [uid, normalizeSlotMeta(batch.slots[uid], uid)])))
            .catch(() => undefined)
        : Promise.resolve(undefined),
    ]);
    serverTruth.batchRunSync({
      ...(view ? { runView: view } : {}),
      pendingGates: gates,
      staleness,
      blackboard: board,
      ...(runsRaw ? { runSummaries: runsRaw.map(normalizeRunSummary) } : {}),
      ...(slotMetaMap ? { slotMetaMap } : {}),
    });
    if (view) {
      const isTerminal =
        view.status === "completed" || view.status === "failed" || view.status === "cancelled";
      if (isTerminal) {
        workBrowserRegistry.clearForRun(runId);
      } else {
        const topologyNodes = serverTruth.getSnapshot().topology?.nodes;
        for (const node of view.nodes) {
          if (node.status !== "sustained") continue;
          const mountReq = extractWorkBrowserMountFromMeta({
            runId,
            nodeUid: node.nodeUid,
            meta: node.serviceMeta,
            fallbackTitle: topologyNodes?.[node.nodeUid]?.overrides?.label,
          });
          if (!mountReq) continue;
          const { entry, opened } = workBrowserRegistry.mount({ ...mountReq, fromViewSync: true });
          if (entry && opened && typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("calcite:work-browser-open-surface", { detail: entry }));
          }
        }
      }
    }
  }, [refs]);

  const subscribeRun = useCallback((runId: string): void => {
    refs.runSub.current?.close();
    interaction.clearLiveStreams();
    serverTruth.setActiveRunMetrics(null);
    refs.runSub.current = refs.transportRef.current.subscribeRun(runId, (event) => {
      serverTruth.appendRunEvent(runId, event);
      const scrubber = interaction.getSnapshot().scrubber;
      if (!scrubber.liveFollow) interaction.setScrubberNewEvents(scrubber.newEventsWhilePaused + 1);
      patchOptimisticRunNode(runId, event);
      if (event.type === "node_sustained") {
        const evData = event.data as Record<string, unknown> | undefined;
        const nodeUid = event.nodeId ?? (typeof evData?.nodeUid === "string" ? evData.nodeUid : undefined);
        const mountReq = extractWorkBrowserMountFromMeta({
          runId,
          nodeUid,
          meta: evData?.meta ?? evData?.signalMeta,
          fallbackTitle: nodeUid ? serverTruth.getSnapshot().topology?.nodes[nodeUid]?.overrides?.label : undefined,
        });
        if (mountReq) {
          const { entry } = workBrowserRegistry.mount(mountReq);
          if (entry && typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("calcite:work-browser-open-surface", { detail: entry }));
          }
        }
      } else if (event.type === "node_service_stopped") {
        const evData = event.data as Record<string, unknown> | undefined;
        const nodeUid = event.nodeId ?? (typeof evData?.nodeUid === "string" ? evData.nodeUid : undefined);
        if (nodeUid) workBrowserRegistry.unmount(nodeUid);
      } else if (event.type === "run_ended" || event.type === "run_finished" || event.type === "run_cancelled") {
        workBrowserRegistry.clearForRun(runId);
      }
      if (!INTERESTING_RUN_EVENTS.has(event.type)) return;
      if (event.type === "run_started" || event.type === "run_ended" || event.type === "run_finished") setModelNotice(null);
      if (LIFECYCLE_RUN_EVENTS.has(event.type)) runListRefreshDue.current = true;
      if (refs.runRefreshTimer.current) clearTimeout(refs.runRefreshTimer.current);
      refs.runRefreshTimer.current = setTimeout(() => {
        const includeRunList = runListRefreshDue.current;
        runListRefreshDue.current = false;
        void syncRunState(runId, { includeRunList });
        if (event.type === "run_ended" || event.type === "run_finished" || event.type === "run_cancelled") void refreshRunMetrics(runId);
      }, 120);
    }, {
      afterSeq: 0,
      onStatus: (status) => {
        if (status === "open") { serverTruth.setConnection({ connected: true }); serverTruth.setConnectionHealth("connected"); }
        if (status === "closed") serverTruth.setConnection({ connected: false });
        if (status === "reconnecting") serverTruth.setConnectionHealth("reconnecting");
        if (status === "auth_failed") serverTruth.setConnectionHealth("auth_failed");
      },
      onEphemeralEvent: (event) => {
        if (event.type === "node_stream_delta") interaction.appendStreamDelta(event);
        else if (event.type === "tool_call_started") interaction.recordToolStart(event);
        else if (event.type === "tool_call_finished") interaction.recordToolFinish(event);
      },
      onConnectionHealth: (health) => serverTruth.setConnectionHealth(health),
    });
  }, [refreshRunMetrics, refs, syncRunState]);

  const handleGovernanceStreamEvent = useCallback((graphId: string, event: TransportEvent): void => {
    if (!GOVERNANCE_STREAM_EVENTS.has(event.type)) return;
    serverTruth.applyGovernanceStreamEvent(event);
    if (GOVERNANCE_SUMMARY_TRIGGER_EVENTS.has(event.type)) {
      scheduleGovernanceSummaryRefresh(graphId, 320);
    }
  }, [scheduleGovernanceSummaryRefresh]);

  const subscribeGraph = useCallback((graphId: string): void => {
    refs.graphSub.current?.close();
    refs.graphSub.current = refs.transportRef.current.subscribeGraph(graphId, (event) => {
      if (event.type === "graph_version_bumped" || event.type === "branch_switched") {
        const data = event.data as Record<string, unknown> | undefined;
        const isMinor = event.type === "graph_version_bumped" && data?.minor === true;
        const eventHash = typeof data?.hash === "string" ? data.hash : null;
        if (isMinor && eventHash && refs.lastAppliedGraphHashRef.current === eventHash) { refs.lastAppliedGraphHashRef.current = null; return; }
        if (!isMinor) pendingMajorTopologyRefreshRef.current = true;
        if (refs.graphTopologyTimer.current) clearTimeout(refs.graphTopologyTimer.current);
        refs.graphTopologyTimer.current = setTimeout(() => {
          const needsMajor = pendingMajorTopologyRefreshRef.current;
          pendingMajorTopologyRefreshRef.current = false;
          const snap = serverTruth.getSnapshot();
          if (snap.activeGraphId !== graphId) return;
          const st = snap.activeRunView?.status;
          const hasActiveRun = st === "running" || st === "waiting" || st === "pending" || st === "paused";
          if (!needsMajor || (event.type === "graph_version_bumped" && hasActiveRun)) void refs.refreshTopologyLightRef.current(graphId);
          else void refs.refreshRef.current();
        }, 180);
      } else if (event.type === "triggers_changed") {
        window.dispatchEvent(new CustomEvent("calcite:triggers-changed", { detail: event.data }));
        const data = event.data as { triggerId?: string } | undefined;
        if (typeof data?.triggerId === "string" && data.triggerId.startsWith(`node:${graphId}:`)) void refs.refreshTopologyLightRef.current(graphId);
      } else if (event.type === "staleness_updated" || event.type === "blackboard_updated") {
        if (refs.graphAuxTimer.current) clearTimeout(refs.graphAuxTimer.current);
        refs.graphAuxTimer.current = setTimeout(() => { void refs.refreshAuxRef.current(graphId); }, 180);
      } else if (event.type === "governance_changed") {
        const data = event.data ?? {};
        const snap = serverTruth.getSnapshot();
        const activeDomain = governanceDomainForCanvas(snap.activeGraphId ?? snap.topology?.id ?? null, snap.activeBranchId);
        const reduced = reduceGovernanceChangedEvent(governanceCursorRef.current, activeDomain, {
          rootGraphId: typeof data.rootGraphId === "string" ? data.rootGraphId : "",
          branchId: typeof data.branchId === "string" ? data.branchId : "",
          seq: typeof data.seq === "number" ? data.seq : 0,
          ...(typeof data.orderId === "string" ? { orderId: data.orderId } : {}),
          ...(typeof data.revision === "number" ? { revision: data.revision } : {}),
        });
        governanceCursorRef.current = reduced.cursor;
        if (reduced.action === "refresh" || reduced.action === "resync") {
          setGovernanceRefreshSignal((s) => s + 1);
          scheduleGovernanceSummaryRefresh(graphId, 200);
        }
      } else if (GOVERNANCE_STREAM_EVENTS.has(event.type)) {
        handleGovernanceStreamEvent(graphId, event);
      }
    }, {
      afterSeq: 0,
      onEphemeralEvent: (event) => handleGovernanceStreamEvent(graphId, event),
      onConnectionHealth: (health) => serverTruth.setConnectionHealth(health),
    });
  }, [handleGovernanceStreamEvent, refs, scheduleGovernanceSummaryRefresh]);

  const loadGraphData = useCallback(async (t: DaemonTransport, graphId: string): Promise<void> => {
    const loadSeq = ++refs.graphLoadSeqRef.current;
    await layoutStore.flush();
    const [rawGraph, layoutRaw] = await Promise.all([
      t.rpc<unknown>("graph.load", { graphId }),
      t.rpc<unknown>("graph.load_layout", { graphId }).catch(() => null),
    ]);
    const topology = topologyOf(rawGraph);
    if (!topology) throw new Error(pickLocale(localeRef.current, `产线加载失败：${graphId}`, `Failed to load pipeline: ${graphId}`));
    if (refs.graphLoadSeqRef.current !== loadSeq) return;
    setHasDraftChangesRef.current(Boolean(rawGraph && typeof rawGraph === "object" && "hasDraftChanges" in (rawGraph as Record<string, unknown>) ? (rawGraph as { hasDraftChanges?: unknown }).hasDraftChanges : false));
    const layout = layoutRaw as Layout | null;
    if (layout && typeof layout === "object" && layout.schemaVersion === 1 && layout.nodes && Object.keys(layout.nodes).length > 0) layoutStore.applyLayout({ ...layout, graphId });
    else if (layoutStore.getSnapshot().graphId !== graphId) layoutStore.reset(graphId);
    serverTruth.loadGraph({ graph: topology });
    subscribeGraph(graphId);

    const isStale = () => refs.graphLoadSeqRef.current !== loadSeq || refs.transportRef.current !== t || serverTruth.getSnapshot().activeGraphId !== graphId;
    void (async () => {
      const [versionsRaw, validateRaw, branchRes, staleness, board, gates, runsRaw] = await Promise.all([
        t.rpc<Array<{ version: number; timestamp: number; message?: string }>>("graph.versions", { graphId }).catch(() => []),
        t.rpc<{ ok?: boolean; diagnostics?: Diagnostic[] }>("graph.validate", { graph: topology }).catch(() => null),
        t.rpc<{ activeBranchId: string; branches: Branch[] }>("branch.list", { graphId }).catch(() => ({ activeBranchId: "main", branches: [] as Branch[] })),
        t.rpc<Record<string, StaleState>>("archive.staleness", { graphId }).catch(() => ({} as Record<string, StaleState>)),
        t.rpc<Record<string, BlackboardEntry>>("blackboard.read", { graphId }).catch(() => ({} as Record<string, BlackboardEntry>)),
        t.rpc<GateRequest[]>("supervise.pending", {}).catch(() => [] as GateRequest[]),
        t.rpc<unknown[]>("run.list", {}).catch(() => []),
      ]);
      if (isStale()) return;
      const branchId = branchRes.activeBranchId ?? "main";
      const runs = (runsRaw ?? []).map(normalizeRunSummary).sort((a, b) => b.updatedAt - a.updatedAt);
      serverTruth.setBranches(branchRes.branches ?? [], branchId);
      serverTruth.setDiagnostics(validateRaw?.diagnostics ?? (topology as unknown as { diagnostics?: Diagnostic[] }).diagnostics ?? []);
      serverTruth.setVersions((versionsRaw ?? []).map((v) => ({ ...v, timestamp: v.timestamp || Date.now() })));
      serverTruth.batchRunSync({ pendingGates: gates, staleness, blackboard: board, runSummaries: runs });
      if (t.mode === "live") void refreshGovernanceSummary(graphId, branchId);
      const uids = Object.keys(topology.nodes);
      const slotsTask = uids.length > 0
        ? loadSlotsBatch((m, p) => t.rpc(m, p), { graphId, branchId, nodeUids: uids })
            .then((batch) => { if (!isStale()) serverTruth.setSlotMeta(Object.fromEntries(uids.map((uid) => [uid, normalizeSlotMeta(batch.slots[uid], uid)]))); })
            .catch(() => { if (!isStale()) serverTruth.setSlotMeta(Object.fromEntries(uids.map((uid) => [uid, { nodeUid: uid, entryCount: 0 }]))); })
        : Promise.resolve();
      const graphRuns = runs.filter((r) => r.graphId === graphId);
      const runTask = (async () => {
        if (graphRuns.length > 0) {
          const view = await t.rpc<RunView>("run.view", { runId: graphRuns[0]!.runId }).catch(() => null);
          if (isStale()) return;
          serverTruth.setRunView(view);
          if (view) {
            if (view.status === "running" || view.status === "waiting" || view.status === "paused") subscribeRun(view.runId);
            else void refreshRunMetrics(view.runId);
            const events = await t.rpc<RuntimeEvent[]>("run.events", { runId: view.runId, afterSeq: 0 }).catch(() => [] as RuntimeEvent[]);
            if (isStale()) return;
            serverTruth.setRunEvents(view.runId, events);
            interaction.resetScrubber(view.runId);
          }
        } else {
          serverTruth.setRunView(null); serverTruth.clearRunEvents(); serverTruth.setActiveRunMetrics(null); interaction.resetScrubber(null);
        }
      })();
      await Promise.all([slotsTask, runTask]);
    })();
  }, [localeRef, refreshGovernanceSummary, refreshRunMetrics, refs, subscribeGraph, subscribeRun]);

  const refreshTopologyLight = useCallback(async (graphId: string): Promise<void> => {
    const t = refs.transportRef.current;
    const rawGraph = await t.rpc<unknown>("graph.load", { graphId }).catch(() => null);
    const topology = topologyOf(rawGraph);
    if (!topology || serverTruth.getSnapshot().activeGraphId !== graphId) return;
    if (rawGraph && typeof rawGraph === "object" && "hasDraftChanges" in (rawGraph as Record<string, unknown>)) {
      setHasDraftChangesRef.current(Boolean((rawGraph as { hasDraftChanges?: unknown }).hasDraftChanges));
    }
    serverTruth.loadGraph({ graph: topology });
    const branchId = serverTruth.getSnapshot().activeBranchId ?? "main";
    const [validateRaw, staleness] = await Promise.all([
      t.rpc<{ ok?: boolean; diagnostics?: Diagnostic[] }>("graph.validate", { graph: topology }).catch(() => null),
      t.rpc<Record<string, StaleState>>("archive.staleness", { graphId, branchId }).catch(() => ({} as Record<string, StaleState>)),
    ]);
    serverTruth.setDiagnostics(validateRaw?.diagnostics ?? (topology as unknown as { diagnostics?: Diagnostic[] }).diagnostics ?? []);
    serverTruth.setStaleness(staleness);
    const uids = Object.keys(topology.nodes);
    if (uids.length > 0) {
      try {
        const batch = await loadSlotsBatch((m, p) => t.rpc(m, p), { graphId, branchId, nodeUids: uids });
        serverTruth.setSlotMeta(Object.fromEntries(uids.map((uid) => [uid, normalizeSlotMeta(batch.slots[uid], uid)])));
      } catch (err) { console.debug("[useDaemonSync] loadSlotsBatch skipped:", err); }
    }
  }, [refs]);

  const refreshAux = useCallback(async (graphId: string): Promise<void> => {
    const t = refs.transportRef.current;
    const branchId = serverTruth.getSnapshot().activeBranchId ?? "main";
    const [staleness, board] = await Promise.all([
      t.rpc<Record<string, StaleState>>("archive.staleness", { graphId, branchId }).catch(() => ({} as Record<string, StaleState>)),
      t.rpc<Record<string, BlackboardEntry>>("blackboard.read", { graphId, branchId }).catch(() => ({} as Record<string, BlackboardEntry>)),
    ]);
    serverTruth.setStaleness(staleness);
    serverTruth.setBlackboard(board);
  }, [refs]);

  refs.refreshTopologyLightRef.current = refreshTopologyLight;
  refs.refreshAuxRef.current = refreshAux;

  const refreshGraphs = useCallback(async (): Promise<void> => {
    const graphs = await refs.transportRef.current.rpc<GraphSummary[]>("workspace.list_graphs", {}).catch(() => null);
    if (graphs) serverTruth.setGraphs(graphs);
  }, [refs]);

  const refresh = useCallback(async (): Promise<void> => {
    const id = serverTruth.getSnapshot().activeGraphId;
    const [graphs, prefabs] = await Promise.all([
      refs.transportRef.current.rpc<GraphSummary[]>("workspace.list_graphs", {}).catch(() => null),
      refs.transportRef.current.rpc<Prefab[]>("prefab.list", {}).catch(() => null),
    ]);
    if (graphs) serverTruth.setGraphs(graphs);
    if (prefabs) serverTruth.setPrefabs(prefabs);
    if (graphs && (!id || !graphs.some((g) => g.graphId === id))) {
      const nextGraphId = graphs[0]?.graphId ?? null;
      onClearGraphRef.current(graphs, prefabs);
      if (nextGraphId) { serverTruth.setActiveGraph(nextGraphId); await loadGraphData(refs.transportRef.current, nextGraphId); }
      return;
    }
    if (id) await loadGraphData(refs.transportRef.current, id);
  }, [loadGraphData, refs]);
  refs.refreshRef.current = refresh;

  const resolveProjectState = useCallback(async (t: DaemonTransport): Promise<ProjectListResult | null> => {
    try { const n = normalizeProjectListResult(await t.rpc<unknown>("project.list", {})); if (n) return n; } catch (err) { console.debug("[useDaemonSync] project.list unavailable, falling back:", err); }
    try { return projectFallbackFromSystemInfo(await t.rpc<SystemInfo>("system.info", {})); } catch { return null; }
  }, []);

  const bootstrap = useCallback(async (t: DaemonTransport, graphId?: string): Promise<void> => {
    setBooting(true);
    const baseUrl = t.mode === "demo" ? "demo://workspace" : serverTruth.getSnapshot().connection.baseUrl;
    serverTruth.setConnection({ mode: t.mode, baseUrl, connected: true, error: undefined });
    try {
      void Promise.all([
        t.rpc<ProviderSummary[]>("model.list_providers", {}).catch(() => [] as ProviderSummary[]),
        t.rpc<ModelCatalogItem[]>("model.list_models", {}).catch(() => [] as ModelCatalogItem[]),
        t.rpc<SystemInfo & {
          copilotModel?: { providerId: string; modelId: string };
          thinkingLevel?: ModelDefaultsConfig["thinkingLevel"];
        }>("system.info", {}).catch(() => null),
        resolveProjectState(t),
      ]).then(([providers, models, sysInfo, projectState]) => {
        if (refs.transportRef.current !== t) return;
        serverTruth.setProviders(providers);
        serverTruth.setModels(models);
        if (sysInfo) {
          serverTruth.setModelDefaults({
            schemaVersion: 1,
            ...(sysInfo.defaultModel ? { defaultProviderId: sysInfo.defaultModel.providerId, defaultModelId: sysInfo.defaultModel.modelId } : {}),
            ...(sysInfo.copilotModel ? { copilotProviderId: sysInfo.copilotModel.providerId, copilotModelId: sysInfo.copilotModel.modelId } : {}),
            ...(sysInfo.thinkingLevel ? { thinkingLevel: sysInfo.thinkingLevel } : {}),
          });
        }
        if (projectState) setProjectRef.current(projectState);
      });
      const [graphs, prefabs] = await Promise.all([t.rpc<GraphSummary[]>("workspace.list_graphs", {}), t.rpc<Prefab[]>("prefab.list", {})]);
      serverTruth.setGraphs(graphs ?? []); serverTruth.setPrefabs(prefabs ?? []); serverTruth.setConnection({ connected: true, error: undefined });
      const list = graphs ?? [];
      const current = serverTruth.getSnapshot().activeGraphId;
      const candidates = [
        graphId && list.some((g) => g.graphId === graphId) ? graphId : undefined,
        current && list.some((g) => g.graphId === current) ? current : undefined,
        ...list.map((g) => g.graphId),
      ].filter((id, idx, arr): id is string => Boolean(id) && arr.indexOf(id) === idx);
      let loadedAny = false;
      for (const candidateId of candidates) {
        try { await loadGraphData(t, candidateId); loadedAny = true; break; } catch (graphErr) {
          interaction.notify(pickLocale(localeRef.current, `产线「${candidateId}」加载失败：${(graphErr as Error).message}`, `Failed to load pipeline "${candidateId}": ${(graphErr as Error).message}`), "warn");
        }
      }
      if (!loadedAny && candidates.length > 0) serverTruth.setActiveGraph("");
    } catch (err) {
      serverTruth.setConnection({ connected: false, error: (err as Error).message });
      interaction.notify(pickLocale(localeRef.current, `加载失败：${(err as Error).message}`, `Load failed: ${(err as Error).message}`), "error");
    } finally { setBooting(false); }
  }, [loadGraphData, localeRef, refs, resolveProjectState]);

  const connectLive = useCallback(async (rawBaseUrl: string, rawToken: string): Promise<boolean> => {
    const baseUrl = rawBaseUrl.trim().replace(/\/+$/, "");
    const token = rawToken.trim();
    const client = new DaemonClient({ baseUrl, token });
    try {
      const info = await client.rpc<SystemInfo>("system.info");
      const active = activateTransport(client, extractMethodList(info));
      setAuthToken(token);
      saveSession({ connection: { baseUrl, token } });
      serverTruth.setConnection({ mode: "live", baseUrl, connected: true });
      await bootstrap(active, undefined);
      interaction.notify(pickLocale(localeRef.current, "已连接真实 Daemon", "Connected to local Daemon"), "success");
      return true;
    } catch (err) {
      const message = err instanceof DaemonError ? `${err.message} (HTTP ${err.httpStatus})` : (err as Error).message;
      interaction.notify(pickLocale(localeRef.current, `连接失败：${message}`, `Connection failed: ${message}`), "error");
      return false;
    }
  }, [activateTransport, bootstrap, localeRef]);

  const hotReconnect = useCallback(async (rawToken: string): Promise<boolean> => {
    const newToken = rawToken.trim();
    const current = refs.transportRef.current;
    if (!(current instanceof DaemonClient)) return connectLive(defaultDaemonBaseUrl(), newToken);
    const baseUrl = loadSession().connection?.baseUrl ?? (serverTruth.getSnapshot().connection.baseUrl || defaultDaemonBaseUrl());
    current.updateToken(newToken);
    try {
      await current.rpc("system.info");
      setAuthToken(newToken);
      saveSession({ connection: { baseUrl, token: newToken } });
      serverTruth.setConnection({ mode: "live", baseUrl, connected: true, error: undefined });
      serverTruth.setConnectionHealth("connected");
      if (!serverTruth.getSnapshot().activeGraphId && serverTruth.getSnapshot().workspaceGraphs.length === 0) await bootstrap(current);
      interaction.notify(pickLocale(localeRef.current, "Token 已更新并持久保存，已连接本机 Daemon", "Token updated and saved; connected to local Daemon"), "success");
      return true;
    } catch (err) {
      serverTruth.setConnectionHealth("auth_failed");
      interaction.notify(pickLocale(localeRef.current, `热重连失败：${(err as Error).message}`, `Reconnect failed: ${(err as Error).message}`), "error");
      return false;
    }
  }, [bootstrap, connectLive, localeRef, refs]);

  const retryConnection = useCallback((): void => {
    const current = refs.transportRef.current;
    if (!(current instanceof DaemonClient)) return;
    serverTruth.setConnectionHealth("reconnecting");
    current.updateToken(loadSession().connection?.token ?? "");
  }, [refs]);

  useEffect(() => {
    const prefs = loadSession();
    if (prefs.ui) {
      interaction.setSection((prefs.ui.section ?? "studio") as "studio" | "run" | "supervise" | "artifacts" | "settings", prefs.ui.subpage);
      interaction.setPaletteCollapsed(prefs.ui.paletteCollapsed ?? (typeof window !== "undefined" && window.innerWidth <= 1100));
      interaction.setInspectorCollapsed(prefs.ui.inspectorCollapsed ?? false);
    } else if (typeof window !== "undefined" && window.innerWidth <= 1100) interaction.setPaletteCollapsed(true);

    const ideConfig = getIdeHostConfig();
    const preferredGraphId = ideConfig?.graphId || prefs.ui?.graphId;
    let cancelled = false;
    const finishLive = async (client: DaemonTransport, token: string, baseUrl: string, persist = false) => {
      const info = await client.rpc<SystemInfo>("system.info");
      if (cancelled) return;
      const active = activateTransport(client, extractMethodList(info));
      setAuthToken(token);
      if (persist) saveSession({ connection: { baseUrl, token } });
      serverTruth.setConnection({ mode: "live", baseUrl, connected: true });
      await bootstrap(active, preferredGraphId);
      scheduleStartupUpdateCheck({ baseUrl, authToken: token, getLocale: () => localeRef.current, onNotify: (msg, tone) => interaction.notify(msg, tone) });
    };
    const start = async (): Promise<void> => {
      if (ideConfig?.daemonUrl && ideConfig?.token) {
        try {
          await finishLive(
            new DaemonClient({ baseUrl: ideConfig.daemonUrl, token: ideConfig.token }),
            ideConfig.token,
            ideConfig.daemonUrl,
            false,
          );
          return;
        } catch (err) {
          interaction.notify(
            pickLocale(localeRef.current, `IDE 主机自动连接失败，回退默认连接：${(err as Error).message}`, `IDE host auto-connect failed, falling back: ${(err as Error).message}`),
            "warn",
          );
        }
      }
      const desktop = getDesktopBridge();
      if (desktop) {
        if (typeof document !== "undefined") document.documentElement.dataset.desktop = "true";
        void hydrateDesktopPrefs(); void hydrateDesktopThemePrefs();
        try {
          const conn = await desktop.getDaemonConnection();
          const client: DaemonTransport = hasDirectDesktopIpc(desktop)
            ? new ElectronIpcTransport({ bridge: desktop, baseUrl: conn.baseUrl, token: conn.token })
            : new DaemonClient({ baseUrl: conn.baseUrl, token: conn.token });
          await finishLive(client, conn.token, conn.baseUrl);
          return;
        } catch (err) {
          interaction.notify(pickLocale(localeRef.current, `本地引擎启动异常：${(err as Error).message}`, `Local daemon startup error: ${(err as Error).message}`), "warn");
        }
      }
      const nonce = readBootstrapNonce();
      if (nonce) {
        let bootstrapped: { token: string; baseUrl: string } | null = null;
        try { bootstrapped = await exchangeBootstrapNonce(window.location.origin, nonce); } catch {
          interaction.notify(pickLocale(localeRef.current, "引导链接已过期或已被使用，请点击「连接配置」粘贴当前 Token 或重新获取链接", "Bootstrap link expired or already used. Open Connection settings to paste a token or generate a new link."), "warn");
        } finally { eraseBootstrapFromUrl(); }
        if (cancelled) return;
        if (bootstrapped) {
          try {
            await finishLive(new DaemonClient({ baseUrl: bootstrapped.baseUrl, token: bootstrapped.token }), bootstrapped.token, bootstrapped.baseUrl, true);
            interaction.notify(pickLocale(localeRef.current, "已通过引导码自动连接 Daemon，无需手工复制 Token", "Connected to Daemon via bootstrap link automatically"), "success");
            return;
          } catch (err) {
            interaction.notify(pickLocale(localeRef.current, `引导码连接失败，回退已保存连接：${(err as Error).message}`, `Bootstrap connection failed, falling back to saved config: ${(err as Error).message}`), "warn");
          }
        }
      }
      const candidate = prefs.connection;
      if (candidate?.token) {
        const baseUrl = candidate.baseUrl || defaultDaemonBaseUrl();
        try { await finishLive(new DaemonClient({ baseUrl, token: candidate.token }), candidate.token, baseUrl, true); return; } catch (err) {
          serverTruth.setConnection({ mode: "live", baseUrl, connected: false, error: (err as Error).message });
          serverTruth.setConnectionHealth(isAuthFailure(err) ? "auth_failed" : "reconnecting");
          interaction.notify(pickLocale(localeRef.current, `本机 Daemon 连接失败：${(err as Error).message}`, `Failed to connect to local Daemon: ${(err as Error).message}`), "warn");
          setBooting(false); return;
        }
      }
      serverTruth.setConnection({ mode: "live", baseUrl: defaultDaemonBaseUrl(), connected: false });
      serverTruth.setConnectionHealth("connected");
      setBooting(false);
    };
    void start();
    return () => { cancelled = true; clearTimersAndSubs(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    layoutStore.setSaveHandler(async (incoming) => {
      if (!incoming.graphId) return;
      try { await refs.transportRef.current.rpc("graph.save_layout", { graphId: incoming.graphId, layout: incoming }); } catch (err) {
        interaction.notify(pickLocale(localeRef.current, `layout 保存失败：${(err as Error).message}`, `Failed to save layout: ${(err as Error).message}`), "warn");
      }
    });
    return () => layoutStore.setSaveHandler(undefined);
  }, [localeRef, refs, transport]);

  useEffect(() => {
    const onMounts = () => serverTruth.bumpMediaRevision();
    window.addEventListener(CALCITE_MOUNTS_CHANGED_EVENT, onMounts);
    return () => window.removeEventListener(CALCITE_MOUNTS_CHANGED_EVENT, onMounts);
  }, []);

  useEffect(() => {
    if (transport.mode !== "live" || isDesktopApp() || !opts.connectionConnected || !authToken || typeof transport.issueMediaTicket !== "function") {
      setMediaTicket(undefined); return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refreshTicket = async (): Promise<void> => {
      try {
        const res = await transport.issueMediaTicket?.();
        if (cancelled || !res?.ticket) return;
        setMediaTicket(res.ticket);
        timer = setTimeout(() => { void refreshTicket(); }, Math.max(30_000, Math.min(20 * 60_000, (res.expiresAt - Date.now()) - 60_000)));
      } catch { if (!cancelled) setMediaTicket(undefined); }
    };
    void refreshTicket();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [transport, opts.connectionConnected, authToken]);

  useEffect(() => {
    const onMissing = (event: Event) => setModelNotice((event as CustomEvent<ModelNotConfiguredDetail>).detail ?? { message: pickLocale(localeRef.current, "尚未配置可用模型（MODEL_NOT_CONFIGURED）", "No available model configured (MODEL_NOT_CONFIGURED)") });
    const onClear = () => setModelNotice(null);
    window.addEventListener(MODEL_NOT_CONFIGURED_EVENT, onMissing as EventListener);
    window.addEventListener(MODEL_NOTICE_CLEAR_EVENT, onClear);
    return () => { window.removeEventListener(MODEL_NOT_CONFIGURED_EVENT, onMissing as EventListener); window.removeEventListener(MODEL_NOTICE_CLEAR_EVENT, onClear); };
  }, [localeRef]);

  useEffect(() => {
    const onRunStartedEv = (event: Event): void => {
      const runId = (event as CustomEvent<RunStartedDetail>).detail?.runId;
      if (!runId) return;
      setModelNotice(null);
      void refs.transportRef.current.rpc<RunView>("run.view", { runId }).then((view) => {
        if (!view) return;
        serverTruth.setRunView(view); interaction.resetScrubber(view.runId); subscribeRun(view.runId);
      }).catch(() => { /* ignore */ });
    };
    window.addEventListener(RUN_STARTED_EVENT, onRunStartedEv as EventListener);
    return () => window.removeEventListener(RUN_STARTED_EVENT, onRunStartedEv as EventListener);
  }, [refs, subscribeRun]);

  return {
    transport, authToken, mediaTicket, booting, modelNotice, setModelNotice, governanceRefreshSignal,
    syncRunState, subscribeRun, loadGraphData, refreshTopologyLight, refreshGraphs, refresh,
    resolveProjectState, bootstrap, connectLive, hotReconnect, retryConnection,
  };
}
