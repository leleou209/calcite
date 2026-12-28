import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { loadSlotsBatch } from "../api/daemon-client.ts";
import type { MediaAttachment, RunView, RuntimeEvent, SlotMeta, Topology } from "../types.ts";
import { applyOptimisticRunEventToView, type ServerTruthState } from "../store/server-truth.ts";
import { interaction, serverTruth } from "../store/index.ts";
import { normalizeRunSummary, normalizeSlotMeta } from "../lib/graph-ops.ts";
import { getChamberAtPath, isChamberBusUid, resolveChamberTestGraphId } from "../lib/port-wiring.ts";
import type { RunTargetMode } from "../components/Shell.tsx";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";
import {
  MODEL_NOT_CONFIGURED_EVENT,
  isModelNotConfiguredError,
  modelNotConfiguredDetail,
  type ModelNotConfiguredDetail,
} from "../components/wave3-ui-logic.ts";
import type { DaemonSyncSharedRefs } from "./useDaemonSync.ts";

export interface UseWorkbenchRunsAndChambersOptions {
  localeRef: MutableRefObject<LocaleId>;
  refs: DaemonSyncSharedRefs;
  server: ServerTruthState;
  setModelNotice: (notice: ModelNotConfiguredDetail | null) => void;
  subscribeRun: (runId: string) => void;
  syncRunState: (runId: string, opts?: { includeRunList?: boolean }) => Promise<void>;
  refresh: () => Promise<void>;
}

export function useWorkbenchRunsAndChambers(opts: UseWorkbenchRunsAndChambersOptions) {
  const { localeRef, refs, server } = opts;
  const [chamberPath, setChamberPath] = useState<string[]>([]);
  const [chamberRunView, setChamberRunView] = useState<RunView | null>(null);
  const [chamberSlotMetaMap, setChamberSlotMetaMap] = useState<Record<string, SlotMeta>>({});
  const [chamberOutputPinSinkUids, setChamberOutputPinSinkUids] = useState<Record<string, string>>({});
  const [timeTravelView, setTimeTravelView] = useState<RunView | null>(null);
  const [timeTravelSeq, setTimeTravelSeq] = useState<number | null>(null);
  const [timeTravelNodeUid, setTimeTravelNodeUid] = useState<string | null>(null);
  const chamberRunViewRef = useRef<RunView | null>(null);
  chamberRunViewRef.current = chamberRunView;
  const chamberOutputPinSinkUidsRef = useRef<Record<string, string>>({});
  const activeChamberGraphIdRef = useRef<string | null>(null);
  const chamberNodeUidsRef = useRef<string[]>([]);

  const resetChamberRunState = useCallback((): void => {
    setChamberRunView(null);
    setChamberSlotMetaMap({});
    setChamberOutputPinSinkUids({});
    chamberOutputPinSinkUidsRef.current = {};
  }, []);

  useEffect(() => {
    setChamberPath([]);
    setTimeTravelView(null);
    setTimeTravelSeq(null);
    setTimeTravelNodeUid(null);
  }, [server.activeGraphId]);

  useEffect(() => {
    setTimeTravelView(null);
    setTimeTravelSeq(null);
    setTimeTravelNodeUid(null);
  }, [server.activeBranchId, server.activeRunView?.runId, chamberPath.length]);

  const handleTimeTravelViewChange = useCallback((view: RunView | null, seq?: number | null): void => {
    setTimeTravelView(view);
    if (view === null) {
      setTimeTravelSeq(null);
      setTimeTravelNodeUid(null);
    } else if (seq !== undefined) {
      setTimeTravelSeq(seq);
    }
  }, []);

  const handleTimeTravelSeqChange = useCallback((seq: number | null, nodeUid?: string | null): void => {
    setTimeTravelSeq(seq);
    setTimeTravelNodeUid(nodeUid ?? null);
    if (seq === null) {
      setTimeTravelView(null);
    }
  }, []);

  const exitTimeTravel = useCallback((): void => {
    interaction.scrubberToLive();
    interaction.setScrubberPlaying(false);
    setTimeTravelView(null);
    setTimeTravelSeq(null);
    setTimeTravelNodeUid(null);
  }, []);

  const activeChamberTarget = server.topology && chamberPath.length > 0
    ? getChamberAtPath(server.topology, chamberPath, server.prefabs)
    : undefined;
  useEffect(() => {
    if (chamberPath.length > 0 && !activeChamberTarget) {
      setChamberPath((prev) => prev.slice(0, -1));
    }
  }, [chamberPath, activeChamberTarget]);
  const activeTopology: Topology | null = activeChamberTarget?.graph ?? server.topology;
  const activeChamberGraphId =
    server.topology && chamberPath.length > 0
      ? resolveChamberTestGraphId(server.topology.id, chamberPath)
      : null;
  activeChamberGraphIdRef.current = activeChamberGraphId;

  const chamberActiveNodeUids = useMemo(() => {
    if (!activeChamberTarget?.graph) return [] as string[];
    return Object.values(activeChamberTarget.graph.nodes)
      .filter((n) => n.lifecycle === "active" && !isChamberBusUid(n.uid))
      .map((n) => n.uid);
  }, [activeChamberTarget]);
  chamberNodeUidsRef.current = chamberActiveNodeUids;

  const onRunStarted = useCallback((run: RunView): void => {
    opts.setModelNotice(null);
    setTimeTravelView(null);
    setTimeTravelSeq(null);
    setTimeTravelNodeUid(null);
    serverTruth.setRunView(run);
    interaction.resetScrubber(run.runId);
    opts.subscribeRun(run.runId);
  }, [opts.setModelNotice, opts.subscribeRun]);

  const resumeActiveRun = useCallback(async (targetRunId?: string): Promise<void> => {
    const t = refs.transportRef.current;
    const runId = targetRunId ?? serverTruth.getSnapshot().activeRunView?.runId;
    if (!runId) return;
    try {
      await t.rpc("run.resume", { runId });
      interaction.notify(pickLocale(localeRef.current, `已继续运行 ${runId}`, `Resumed run ${runId}`), "info");
      const view = await t.rpc<RunView>("run.view", { runId }).catch(() => null);
      if (view) onRunStarted(view);
      else opts.subscribeRun(runId);
      await opts.syncRunState(runId, { includeRunList: true });
    } catch (err) {
      interaction.notify(pickLocale(localeRef.current, `继续运行失败：${(err as Error).message}`, `Failed to resume run: ${(err as Error).message}`), "error");
    }
  }, [localeRef, onRunStarted, opts.subscribeRun, opts.syncRunState, refs]);

  const stopActiveRun = useCallback(async (): Promise<void> => {
    const t = refs.transportRef.current;
    const active = serverTruth.getSnapshot().activeRunView;
    if (!active) return;
    const hasSustained =
      (active.activeServices?.length ?? 0) > 0 ||
      Boolean(active.nodes?.some((n) => n.status === "sustained"));
    try {
      await t.rpc(hasSustained ? "run.stop" : "run.cancel", { runId: active.runId });
      interaction.notify(
        hasSustained
          ? pickLocale(localeRef.current, "已优雅停止常驻服务运行", "Gracefully stopped live service run")
          : pickLocale(localeRef.current, "已请求停止当前运行", "Requested to stop current run"),
        "info",
      );
      await opts.syncRunState(active.runId, { includeRunList: true });
    } catch (err) {
      interaction.notify(pickLocale(localeRef.current, `停止失败：${(err as Error).message}`, `Failed to stop run: ${(err as Error).message}`), "error");
    }
  }, [localeRef, opts.syncRunState, refs]);

  const startRun = useCallback(async (mode: RunTargetMode): Promise<void> => {
    const t = refs.transportRef.current;
    const snapshot = serverTruth.getSnapshot();
    const graphId = snapshot.activeGraphId;
    if (!graphId) {
      interaction.notify(pickLocale(localeRef.current, "请先选择或新建一条产线", "Select or create a pipeline first"), "warn");
      return;
    }
    const active = snapshot.activeRunView;
    if (active && active.status === "paused") {
      try {
        await t.rpc("run.resume", { runId: active.runId });
        interaction.notify(pickLocale(localeRef.current, `已继续运行 ${active.runId}`, `Resumed run ${active.runId}`), "info");
        await refs.refreshRef.current();
      } catch (err) {
        interaction.notify(pickLocale(localeRef.current, `继续运行失败：${(err as Error).message}`, `Failed to resume run: ${(err as Error).message}`), "error");
      }
      return;
    }
    if (active && (active.status === "running" || active.status === "waiting")) {
      const hasSustained =
        (active.activeServices?.length ?? 0) > 0 ||
        Boolean(active.nodes?.some((n) => n.status === "sustained"));
      try {
        await t.rpc(hasSustained ? "run.stop" : "run.cancel", { runId: active.runId });
        interaction.notify(
          hasSustained
            ? pickLocale(localeRef.current, "已优雅停止常驻服务运行", "Gracefully stopped live service run")
            : pickLocale(localeRef.current, "已请求停止当前运行", "Requested to stop current run"),
          "info",
        );
        await refs.refreshRef.current();
      } catch (err) {
        interaction.notify(pickLocale(localeRef.current, `停止失败：${(err as Error).message}`, `Failed to stop run: ${(err as Error).message}`), "error");
      }
      return;
    }
    const nodeUid = interaction.getSnapshot().selectedNodeUid;
    const target = mode === "replay_from_node" ? { mode, ...(nodeUid ? { nodeUid } : {}) } : { mode };
    try {
      const res = await t.rpc<{ runId?: string }>("run.start", {
        graphId,
        branchId: snapshot.activeBranchId ?? "main",
        target,
      });
      opts.setModelNotice(null);
      if (res?.runId) {
        const view = await t.rpc<RunView>("run.view", { runId: res.runId }).catch(() => null);
        if (view) onRunStarted(view);
        interaction.notify(pickLocale(localeRef.current, "已启动运行", "Run started"), "success");
      } else {
        await refs.refreshRef.current();
      }
    } catch (err) {
      if (isModelNotConfiguredError(err)) {
        window.dispatchEvent(new CustomEvent(MODEL_NOT_CONFIGURED_EVENT, { detail: modelNotConfiguredDetail(err) }));
      } else {
        interaction.notify(pickLocale(localeRef.current, `启动失败：${(err as Error).message}`, `Failed to start run: ${(err as Error).message}`), "error");
      }
    }
  }, [localeRef, onRunStarted, opts.setModelNotice, refs]);

  const retryFromNode = useCallback(async (nodeUid: string): Promise<void> => {
    const t = refs.transportRef.current;
    const snapshot = serverTruth.getSnapshot();
    const graphId = snapshot.activeGraphId;
    if (!graphId || !nodeUid) return;
    interaction.selectNode(nodeUid);
    try {
      const res = await t.rpc<{ runId?: string }>("run.start", {
        graphId,
        branchId: snapshot.activeBranchId ?? "main",
        target: { mode: "replay_from_node", nodeUid },
      });
      opts.setModelNotice(null);
      if (res?.runId) {
        const view = await t.rpc<RunView>("run.view", { runId: res.runId }).catch(() => null);
        if (view) onRunStarted(view);
        interaction.notify(pickLocale(localeRef.current, "已从失败节点重新启动运行", "Restarted run from failed node"), "success");
      } else {
        await refs.refreshRef.current();
      }
    } catch (err) {
      if (isModelNotConfiguredError(err)) {
        window.dispatchEvent(new CustomEvent(MODEL_NOT_CONFIGURED_EVENT, { detail: modelNotConfiguredDetail(err) }));
      } else {
        interaction.notify(pickLocale(localeRef.current, `从该节点重试失败：${(err as Error).message}`, `Failed to retry from node: ${(err as Error).message}`), "error");
      }
    }
  }, [localeRef, onRunStarted, opts.setModelNotice, refs]);

  const answerGate = useCallback(async (
    gateId: string,
    answer: { action: string; comment?: string; chosenOption?: string; editedPayload?: string },
  ): Promise<void> => {
    try {
      await refs.transportRef.current.rpc("supervise.answer_gate", { gateId, ...answer });
      await refs.refreshRef.current();
      interaction.notify(pickLocale(localeRef.current, "已提交回答，流程将继续运行", "Response submitted; workflow resuming"), "success");
    } catch (err) {
      interaction.notify(pickLocale(localeRef.current, `提交回答失败：${(err as Error).message}`, `Failed to submit response: ${(err as Error).message}`), "error");
      throw err;
    }
  }, [localeRef, refs]);

  const syncChamberRunState = useCallback(async (
    runId: string,
    chamberGraphId: string,
    explicitNodeUids?: string[],
  ): Promise<RunView | null> => {
    const t = refs.transportRef.current;
    const branchId = serverTruth.getSnapshot().activeBranchId ?? "main";
    const view = await t.rpc<RunView>("run.view", { runId }).catch(() => null);
    if (activeChamberGraphIdRef.current !== chamberGraphId) return null;
    if (view) setChamberRunView(view);
    const baseUids = explicitNodeUids && explicitNodeUids.length > 0 ? explicitNodeUids : chamberNodeUidsRef.current;
    const sinkUids = Object.values(chamberOutputPinSinkUidsRef.current ?? {});
    const allUids = [...new Set([...baseUids, ...sinkUids].filter((uid) => !isChamberBusUid(uid)))];
    if (allUids.length > 0) {
      try {
        const batch = await loadSlotsBatch((method, params) => t.rpc(method, params), { graphId: chamberGraphId, branchId, nodeUids: allUids });
        if (activeChamberGraphIdRef.current === chamberGraphId) {
          setChamberSlotMetaMap(Object.fromEntries(allUids.map((uid) => [uid, normalizeSlotMeta(batch.slots[uid], uid)])));
        }
      } catch (err) {
        console.debug("[useWorkbenchRunsAndChambers] chamber slot sync failed:", err);
      }
    }
    return view;
  }, [refs]);

  const subscribeChamberRun = useCallback((runId: string, chamberGraphId: string, nodeUids?: string[]): void => {
    refs.chamberRunSubRef.current?.close();
    if (refs.chamberRefreshTimerRef.current) {
      clearTimeout(refs.chamberRefreshTimerRef.current);
      refs.chamberRefreshTimerRef.current = null;
    }
    interaction.clearLiveStreams();
    refs.chamberRunSubRef.current = refs.transportRef.current.subscribeRun(runId, (event) => {
      if (activeChamberGraphIdRef.current !== chamberGraphId) return;
      serverTruth.appendRunEvent(runId, event);
      setChamberRunView((prev) => (prev && prev.runId === runId ? applyOptimisticRunEventToView(prev, event) : prev));
      const interesting = [
        "gate_waiting", "gate_answered", "run_ended", "run_finished", "run_cancelled",
        "run_pausing", "run_paused", "node_started", "node_completed", "node_failed",
        "node_skipped", "node_pruned", "node_rejected", "node_sustained", "node_service_stopped",
        "node_bypassed", "node_cache_hit", "node_pinned_hit", "node_error_routed",
        "reject_reset", "return_loop_triggered", "budget_exceeded", "run_resumed", "run_started",
      ];
      if (!interesting.includes(event.type)) return;
      if (event.type === "run_started" || event.type === "run_ended" || event.type === "run_finished") {
        opts.setModelNotice(null);
      }
      const isTerminal = event.type === "run_ended" || event.type === "run_finished" || event.type === "run_cancelled";
      if (refs.chamberRefreshTimerRef.current) clearTimeout(refs.chamberRefreshTimerRef.current);
      refs.chamberRefreshTimerRef.current = setTimeout(() => {
        void syncChamberRunState(runId, chamberGraphId, nodeUids);
        if (isTerminal) {
          void refs.transportRef.current.rpc<unknown[]>("run.list", {}).then((rawRuns) => {
            if (Array.isArray(rawRuns)) {
              serverTruth.setRunSummaries(rawRuns.map(normalizeRunSummary).sort((a, b) => b.updatedAt - a.updatedAt));
            }
          }).catch(() => undefined);
        }
      }, 120);
    }, {
      afterSeq: 0,
      onEphemeralEvent: (event) => {
        if (activeChamberGraphIdRef.current !== chamberGraphId) return;
        if (event.type === "node_stream_delta") interaction.appendStreamDelta(event);
        else if (event.type === "tool_call_started") interaction.recordToolStart(event);
        else if (event.type === "tool_call_finished") interaction.recordToolFinish(event);
      },
    });
  }, [opts.setModelNotice, refs, syncChamberRunState]);

  useEffect(() => {
    refs.chamberRunSubRef.current?.close();
    refs.chamberRunSubRef.current = null;
    if (refs.chamberRefreshTimerRef.current) {
      clearTimeout(refs.chamberRefreshTimerRef.current);
      refs.chamberRefreshTimerRef.current = null;
    }
    resetChamberRunState();
    if (!activeChamberGraphId) return;
    let cancelled = false;
    const t = refs.transportRef.current;
    const branchId = serverTruth.getSnapshot().activeBranchId ?? "main";
    const uids = chamberNodeUidsRef.current.filter((uid) => !isChamberBusUid(uid));
    const outBusPins = activeChamberTarget?.graph.nodes.__chamber_out__?.overrides.ports?.inputs ?? [];
    const inferredOutSinkMap: Record<string, string> = {};
    for (const pin of outBusPins) {
      const clean = pin.id.trim().replace(/[^a-zA-Z0-9_-]/g, "_") || "out";
      inferredOutSinkMap[pin.id] = `__chamber_pin_out_${clean}`;
    }
    if (Object.keys(inferredOutSinkMap).length > 0) {
      chamberOutputPinSinkUidsRef.current = inferredOutSinkMap;
      setChamberOutputPinSinkUids(inferredOutSinkMap);
    }
    const allHydrateUids = [...new Set([...uids, ...Object.values(inferredOutSinkMap)])];
    const hydrate = async (): Promise<void> => {
      if (allHydrateUids.length > 0) {
        try {
          const batch = await loadSlotsBatch((method, params) => t.rpc(method, params), { graphId: activeChamberGraphId, branchId, nodeUids: allHydrateUids });
          if (!cancelled) {
            setChamberSlotMetaMap(Object.fromEntries(allHydrateUids.map((uid) => [uid, normalizeSlotMeta(batch.slots[uid], uid)])));
          }
        } catch (err) {
          console.debug("[useWorkbenchRunsAndChambers] chamber slot hydrate skipped:", err);
        }
      }
      let runs = serverTruth.getSnapshot().runSummaries.filter((r) => r.graphId === activeChamberGraphId);
      if (runs.length === 0) {
        const rawRuns = await t.rpc<unknown[]>("run.list", {}).catch(() => null);
        if (!cancelled && rawRuns) {
          runs = rawRuns.map(normalizeRunSummary).filter((r) => r.graphId === activeChamberGraphId);
        }
      }
      if (cancelled || runs.length === 0) return;
      const latest = [...runs].sort((a, b) => b.updatedAt - a.updatedAt)[0]!;
      const view = await t.rpc<RunView>("run.view", { runId: latest.runId }).catch(() => null);
      if (cancelled || !view) return;
      setChamberRunView(view);
      const events = await t.rpc<RuntimeEvent[]>("run.events", { runId: view.runId, afterSeq: 0 }).catch(() => [] as RuntimeEvent[]);
      if (!cancelled) serverTruth.setRunEvents(view.runId, events);
      if (view.status === "running" || view.status === "waiting" || view.status === "paused") {
        subscribeChamberRun(view.runId, activeChamberGraphId, uids);
      }
    };
    void hydrate();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChamberGraphId, server.activeBranchId, subscribeChamberRun]);

  const startChamberTestRun = useCallback(async (cOpts: {
    chamberPath: string[];
    chamberInputs?: Record<string, string | { content?: string; attachments?: MediaAttachment[] }>;
    target?: { mode: "full" | "run_single_node" | "run_to_node"; nodeUid?: string };
  }): Promise<{ runId: string; chamberGraphId: string; outputPinSinkUids?: Record<string, string> } | null> => {
    const t = refs.transportRef.current;
    const snapshot = serverTruth.getSnapshot();
    const rootTopology = snapshot.topology;
    if (!rootTopology) {
      interaction.notify(pickLocale(localeRef.current, "请先加载产线后再试跑子流程", "Load a pipeline before test-running a chamber"), "warn");
      return null;
    }
    const targetPath = cOpts.chamberPath;
    if (!targetPath || targetPath.length === 0) {
      interaction.notify(pickLocale(localeRef.current, "缺少子流程路径，无法启动子流程试跑", "Missing chamber path; cannot start test run"), "warn");
      return null;
    }
    const branchId = snapshot.activeBranchId ?? "main";
    try {
      const res = await t.rpc<{ runId?: string; chamberGraphId?: string; outputPinSinkUids?: Record<string, string> }>("run.start", {
        graphId: rootTopology.id,
        branchId,
        chamberPath: targetPath,
        ...(cOpts.chamberInputs ? { chamberInputs: cOpts.chamberInputs } : {}),
        ...(cOpts.target ? { target: cOpts.target } : {}),
      });
      opts.setModelNotice(null);
      const runId = res?.runId;
      if (!runId) {
        interaction.notify(pickLocale(localeRef.current, "子流程试跑未返回 runId", "Chamber test run did not return a runId"), "warn");
        return null;
      }
      const chamberGraphId = res.chamberGraphId ?? resolveChamberTestGraphId(rootTopology.id, targetPath);
      const sinkMap = res.outputPinSinkUids ?? {};
      chamberOutputPinSinkUidsRef.current = sinkMap;
      setChamberOutputPinSinkUids(sinkMap);
      const targetChamber = getChamberAtPath(rootTopology, targetPath, serverTruth.getSnapshot().prefabs);
      const nodeUids = targetChamber
        ? Object.values(targetChamber.graph.nodes).filter((n) => n.lifecycle === "active" && !isChamberBusUid(n.uid)).map((n) => n.uid)
        : chamberNodeUidsRef.current;
      subscribeChamberRun(runId, chamberGraphId, nodeUids);
      await syncChamberRunState(runId, chamberGraphId, nodeUids);
      interaction.notify(pickLocale(localeRef.current, "已启动本室沙箱试跑", "Started chamber sandbox test run"), "success");
      return { runId, chamberGraphId, ...(res.outputPinSinkUids ? { outputPinSinkUids: res.outputPinSinkUids } : {}) };
    } catch (err) {
      if (isModelNotConfiguredError(err)) {
        window.dispatchEvent(new CustomEvent(MODEL_NOT_CONFIGURED_EVENT, { detail: modelNotConfiguredDetail(err) }));
      } else {
        interaction.notify(pickLocale(localeRef.current, `本室试跑启动失败：${(err as Error).message}`, `Failed to start chamber test run: ${(err as Error).message}`), "error");
      }
      return null;
    }
  }, [localeRef, opts.setModelNotice, refs, subscribeChamberRun, syncChamberRunState]);

  const stopChamberTestRun = useCallback(async (): Promise<void> => {
    const currentRun = chamberRunViewRef.current;
    const chamberGraphId = activeChamberGraphIdRef.current;
    if (!currentRun) return;
    try {
      await refs.transportRef.current.rpc("run.cancel", { runId: currentRun.runId });
      interaction.notify(pickLocale(localeRef.current, "已请求停止本室试跑", "Requested to stop chamber test run"), "info");
      if (chamberGraphId) await syncChamberRunState(currentRun.runId, chamberGraphId);
    } catch (err) {
      interaction.notify(pickLocale(localeRef.current, `停止本室试跑失败：${(err as Error).message}`, `Failed to stop chamber test run: ${(err as Error).message}`), "error");
    }
  }, [localeRef, refs, syncChamberRunState]);

  const clearChamberTestArchive = useCallback(async (): Promise<void> => {
    const chamberGraphId = activeChamberGraphIdRef.current;
    if (!chamberGraphId) return;
    const branchId = serverTruth.getSnapshot().activeBranchId ?? "main";
    try {
      await refs.transportRef.current.rpc("archive.clear_all", { graphId: chamberGraphId, branchId });
      refs.chamberRunSubRef.current?.close();
      refs.chamberRunSubRef.current = null;
      resetChamberRunState();
      interaction.notify(pickLocale(localeRef.current, "已清空本室测试留档", "Cleared chamber test archive"), "success");
    } catch (err) {
      interaction.notify(pickLocale(localeRef.current, `清空本室测试留档失败：${(err as Error).message}`, `Failed to clear chamber test archive: ${(err as Error).message}`), "error");
    }
  }, [localeRef, refs, resetChamberRunState]);

  const replayFromTimeTravelStep = useCallback(async (nodeUid: string | null, seq: number): Promise<void> => {
    exitTimeTravel();
    const topo = activeTopology;
    const validNodeUid =
      nodeUid &&
      !isChamberBusUid(nodeUid) &&
      topo?.nodes[nodeUid] &&
      topo.nodes[nodeUid].lifecycle !== "archived"
        ? nodeUid
        : null;
    if (validNodeUid && chamberPath.length === 0) {
      await retryFromNode(validNodeUid);
      interaction.notify(
        pickLocale(localeRef.current, `已从第 ${seq} 步重新启动运行`, `Replaying workflow from Step #${seq}`),
        "info",
      );
      return;
    }
    await startRun("full");
    interaction.notify(
      pickLocale(localeRef.current, `已从第 ${seq} 步发起重跑`, `Started replay from Step #${seq}`),
      "info",
    );
  }, [activeTopology, chamberPath.length, exitTimeTravel, localeRef, retryFromNode, startRun]);

  const baseDisplayedRunView = chamberPath.length > 0 ? chamberRunView : server.activeRunView;
  const displayedRunView = timeTravelView ?? baseDisplayedRunView;
  const scopedServer = useMemo(
    () => (chamberPath.length > 0 ? { ...server, activeRunView: chamberRunView, slotMetaMap: chamberSlotMetaMap } : server),
    [server, chamberPath.length, chamberRunView, chamberSlotMetaMap],
  );

  return {
    chamberPath,
    setChamberPath,
    chamberRunView,
    chamberSlotMetaMap,
    chamberOutputPinSinkUids,
    activeTopology,
    activeChamberGraphId,
    resetChamberRunState,
    onRunStarted,
    resumeActiveRun,
    stopActiveRun,
    startRun,
    retryFromNode,
    answerGate,
    startChamberTestRun,
    stopChamberTestRun,
    clearChamberTestArchive,
    displayedRunView,
    scopedServer,
    timeTravelView,
    timeTravelSeq,
    timeTravelNodeUid,
    handleTimeTravelViewChange,
    handleTimeTravelSeqChange,
    exitTimeTravel,
    replayFromTimeTravelStep,
  };
}
