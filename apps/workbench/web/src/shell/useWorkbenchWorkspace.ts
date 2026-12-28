import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import type { AppSpecialistProfile } from "@calcite/contract";
import type { DaemonTransport, ProjectListResult } from "../api/transport.ts";
import type { DesktopControlStatus, GraphSummary, GraphTemplateId, Prefab, Topology } from "../types.ts";
import { interaction, layoutStore, serverTruth } from "../store/index.ts";
import { workBrowserRegistry } from "../lib/work-browser-registry.ts";
import { nextCanvasHistoryClock } from "../store/layout-store.ts";
import { diffTopologiesToOps } from "../lib/port-wiring.ts";
import { pickLocale, type LocaleId } from "../lib/i18n.ts";
import { workbenchContextBus } from "./workbench-context-bus.ts";
import type { DaemonSyncSharedRefs } from "./useDaemonSync.ts";

const MAX_DRAFT_HISTORY = 30;

interface TopologyHistoryEntry {
  topology: Topology;
  at: number;
}

export interface UseWorkbenchWorkspaceOptions {
  localeRef: MutableRefObject<LocaleId>;
  refs: DaemonSyncSharedRefs;
  activeGraphId: string | null;
  connectionConnected: boolean;
  transport: DaemonTransport;
  savingSnapshot: boolean;
  setSavingSnapshot: (v: boolean) => void;
  setHasDraftChanges: (v: boolean) => void;
  setProject: (p: ProjectListResult) => void;
  setChamberPath: (path: string[]) => void;
  resetChamberRunState: () => void;
  setInspectorOpen: (open: boolean) => void;
  setInspectorNodeUid: (uid: string | null) => void;
  setBrowserOpen: (updater: boolean | ((prev: boolean) => boolean)) => void;
  setBrowserInitialUrl: (url: string | undefined) => void;
  setBrowserBusy: (busy: boolean) => void;
  openBrowserTab?: () => void;
  loadGraphData: (t: DaemonTransport, graphId: string) => Promise<void>;
  refreshTopologyLight: (graphId: string) => Promise<void>;
  refresh: () => Promise<void>;
  resolveProjectState: (t: DaemonTransport) => Promise<ProjectListResult | null>;
  bootstrap: (t: DaemonTransport, graphId?: string) => Promise<void>;
  openGraphInTabRef: MutableRefObject<(graphId: string) => void>;
}

export function useWorkbenchWorkspace(opts: UseWorkbenchWorkspaceOptions) {
  const { localeRef, refs } = opts;
  const draftUndoStackRef = useRef<TopologyHistoryEntry[]>([]);
  const draftRedoStackRef = useRef<TopologyHistoryEntry[]>([]);
  const applyingHistoryRef = useRef(false);
  const [reloadingWorkspace, setReloadingWorkspace] = useState(false);
  const [desktopControlEnabled, setDesktopControlEnabled] = useState(false);
  const [desktopEmergencyStopped, setDesktopEmergencyStopped] = useState(false);

  useEffect(() => {
    draftUndoStackRef.current = [];
    draftRedoStackRef.current = [];
  }, [opts.activeGraphId]);

  const refreshDesktopStatus = useCallback(async (): Promise<void> => {
    try {
      const status = await refs.transportRef.current.rpc<DesktopControlStatus>("desktop.status", {});
      if (status && typeof status === "object") {
        setDesktopControlEnabled(Boolean(status.enabled));
        setDesktopEmergencyStopped(Boolean(status.emergencyStopped));
      }
    } catch (err) {
      console.debug("[useWorkbenchWorkspace] desktop.status unavailable:", err);
    }
  }, [refs]);

  const handleDesktopEmergencyStop = useCallback(async (): Promise<void> => {
    setDesktopEmergencyStopped(true);
    window.dispatchEvent(new CustomEvent("calcite:desktop-status-changed", { detail: { emergencyStopped: true } }));
    try {
      await Promise.allSettled([
        refs.transportRef.current.rpc<DesktopControlStatus>("desktop.emergency_stop", { reason: "topbar-button" }),
        window.calciteDesktop?.desktopEmergencyStop?.("topbar-button") ?? Promise.resolve(true),
      ]);
      interaction.notify(
        pickLocale(localeRef.current, "已急停全部桌面键鼠操控", "Emergency-stopped all desktop mouse/keyboard control"),
        "warn",
      );
    } finally {
      window.dispatchEvent(new CustomEvent("calcite:desktop-status-changed", { detail: { emergencyStopped: true } }));
      void refreshDesktopStatus();
    }
  }, [localeRef, refreshDesktopStatus, refs]);

  const handleDesktopResetStop = useCallback(async (): Promise<void> => {
    try {
      const status = await refs.transportRef.current.rpc<DesktopControlStatus>("desktop.reset_stop", {});
      const nextStopped =
        status && typeof status === "object" && "emergencyStopped" in status ? Boolean(status.emergencyStopped) : false;
      if (status && typeof status === "object") {
        setDesktopControlEnabled(Boolean(status.enabled));
      }
      setDesktopEmergencyStopped(nextStopped);
      window.dispatchEvent(new CustomEvent("calcite:desktop-status-changed", { detail: { emergencyStopped: nextStopped } }));
      interaction.notify(
        pickLocale(localeRef.current, "已恢复桌面操控就绪态", "Desktop control restored and ready"),
        "success",
      );
    } catch (err) {
      interaction.notify(
        pickLocale(localeRef.current, `恢复桌面操控失败：${(err as Error).message}`, `Failed to resume desktop control: ${(err as Error).message}`),
        "error",
      );
    }
  }, [localeRef, refs]);

  useEffect(() => {
    const bridge = typeof window !== "undefined" ? window.calciteDesktop : undefined;
    const offOpenReq = bridge?.onBrowserOpenRequest?.(({ url }) => {
      opts.setBrowserOpen(true);
      if (url) opts.setBrowserInitialUrl(url);
    });
    const openWorkBrowserSurface = (): void => {
      if (opts.openBrowserTab) {
        opts.setBrowserOpen(false);
        opts.openBrowserTab();
      } else {
        opts.setBrowserOpen(true);
      }
    };
    const offWorkBrowserMount = bridge?.onWorkBrowserMount?.((payload) => {
      if (payload?.nodeUid && payload?.url) {
        workBrowserRegistry.mount({
          nodeUid: payload.nodeUid,
          tabId: payload.tabId,
          url: payload.url,
          ...(payload.title ? { title: payload.title } : {}),
          ...(payload.partition ? { partition: payload.partition } : {}),
          displayMode: "dock_tab",
        });
      }
      openWorkBrowserSurface();
      window.dispatchEvent(new CustomEvent("calcite:work-browser-mount", { detail: payload }));
    });
    const offWorkBrowserUnmount = bridge?.onWorkBrowserUnmount?.((payload) => {
      const target = payload?.tabId || payload?.nodeUid;
      if (target) workBrowserRegistry.unmount(target);
      window.dispatchEvent(new CustomEvent("calcite:work-browser-unmount", { detail: payload }));
    });
    const offWorkBrowserReload = bridge?.onWorkBrowserReload?.((payload) => {
      const target = payload?.tabId || payload?.nodeUid;
      if (target) workBrowserRegistry.reload(target, payload?.url);
      window.dispatchEvent(new CustomEvent("calcite:work-browser-reload", { detail: payload }));
    });
    const onWorkBrowserOpenSurface = (): void => {
      openWorkBrowserSurface();
    };
    const offActivity = bridge?.onBrowserAgentActivity?.((payload) => opts.setBrowserBusy(Boolean(payload?.busy)));
    const offEstop = bridge?.onDesktopEmergencyStop?.((payload) => {
      setDesktopEmergencyStopped(true);
      window.dispatchEvent(new CustomEvent("calcite:desktop-status-changed", { detail: { emergencyStopped: true } }));
      interaction.notify(
        payload?.reason
          ? pickLocale(localeRef.current, `桌面操控已触发全局急停（${payload.reason}）`, `Global emergency stop triggered for desktop control (${payload.reason})`)
          : pickLocale(localeRef.current, "桌面操控已触发全局急停", "Global emergency stop triggered for desktop control"),
        "warn",
      );
      void refreshDesktopStatus();
    });
    const onCustomOpenBrowser = (event: Event): void => {
      const detail = (event as CustomEvent<{ url?: string; mode?: "tab" | "dock" }>).detail;
      const url = detail?.url;
      if (url) opts.setBrowserInitialUrl(url);
      if (detail?.mode === "tab" && opts.openBrowserTab) {
        opts.setBrowserOpen(false);
        opts.openBrowserTab();
      } else {
        opts.setBrowserOpen(true);
      }
    };
    const onCustomToggleBrowser = (): void => opts.setBrowserOpen((prev) => !prev);
    const onDesktopStatusChanged = (event: Event): void => {
      const detail = (event as CustomEvent<{ emergencyStopped?: boolean; enabled?: boolean }>).detail;
      if (typeof detail?.emergencyStopped === "boolean") setDesktopEmergencyStopped(detail.emergencyStopped);
      if (typeof detail?.enabled === "boolean") setDesktopControlEnabled(detail.enabled);
    };
    const onMcpChanged = (): void => { void refreshDesktopStatus(); };
    window.addEventListener("calcite:open-browser", onCustomOpenBrowser as EventListener);
    window.addEventListener("calcite:toggle-browser-dock", onCustomToggleBrowser);
    window.addEventListener("calcite:work-browser-open-surface", onWorkBrowserOpenSurface as EventListener);
    window.addEventListener("calcite:desktop-status-changed", onDesktopStatusChanged as EventListener);
    window.addEventListener("calcite:mcp-changed", onMcpChanged);
    return () => {
      offOpenReq?.();
      offWorkBrowserMount?.();
      offWorkBrowserUnmount?.();
      offWorkBrowserReload?.();
      offActivity?.();
      offEstop?.();
      window.removeEventListener("calcite:open-browser", onCustomOpenBrowser as EventListener);
      window.removeEventListener("calcite:toggle-browser-dock", onCustomToggleBrowser);
      window.removeEventListener("calcite:work-browser-open-surface", onWorkBrowserOpenSurface as EventListener);
      window.removeEventListener("calcite:desktop-status-changed", onDesktopStatusChanged as EventListener);
      window.removeEventListener("calcite:mcp-changed", onMcpChanged);
    };
  }, [localeRef, opts.openBrowserTab, opts.setBrowserBusy, opts.setBrowserInitialUrl, opts.setBrowserOpen, refreshDesktopStatus]);

  useEffect(() => {
    if (!opts.connectionConnected) return;
    void refreshDesktopStatus();
  }, [opts.connectionConnected, opts.transport, refreshDesktopStatus]);

  const handleTopologyApplied = useCallback((graph: Topology, meta?: { hash?: string; draft?: boolean }): void => {
    const snap = serverTruth.getSnapshot();
    if (snap.activeGraphId !== graph.id) return;
    const prev = snap.topology;
    if (!applyingHistoryRef.current && prev && prev.id === graph.id && JSON.stringify(prev) !== JSON.stringify(graph)) {
      const nextUndo = [...draftUndoStackRef.current, { topology: structuredClone(prev), at: nextCanvasHistoryClock() }];
      if (nextUndo.length > MAX_DRAFT_HISTORY) nextUndo.splice(0, nextUndo.length - MAX_DRAFT_HISTORY);
      draftUndoStackRef.current = nextUndo;
      draftRedoStackRef.current = [];
      layoutStore.clearRedo();
    }
    if (meta?.hash) refs.lastAppliedGraphHashRef.current = meta.hash;
    if (meta?.draft !== false) opts.setHasDraftChanges(true);
    serverTruth.loadGraph({ graph });
  }, [opts.setHasDraftChanges, refs]);

  const applyTopologyHistoryStep = useCallback(async (direction: "undo" | "redo"): Promise<boolean> => {
    if (applyingHistoryRef.current) return false;
    const currentTopology = serverTruth.getSnapshot().topology;
    if (!currentTopology) return false;
    const sourceStack = direction === "undo" ? draftUndoStackRef.current : draftRedoStackRef.current;
    const targetStack = direction === "undo" ? draftRedoStackRef.current : draftUndoStackRef.current;
    while (sourceStack.length > 0) {
      const entry = sourceStack.pop()!;
      const targetTopology = entry.topology;
      if (targetTopology.id !== currentTopology.id) continue;
      const ops = diffTopologiesToOps(currentTopology, targetTopology);
      if (ops.length === 0) continue;
      applyingHistoryRef.current = true;
      try {
        const res = await refs.transportRef.current.rpc<{ ok: boolean; graph?: Topology; hash?: string; message?: string }>("graph.apply", {
          graphId: currentTopology.id,
          baseVersion: currentTopology.version,
          idempotencyKey: `hist-${direction}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          commitMode: "draft",
          ops,
          message: direction === "undo" ? pickLocale(localeRef.current, "撤销", "Undo") : pickLocale(localeRef.current, "重做", "Redo"),
        });
        if (!res.ok) {
          sourceStack.push(entry);
          interaction.notify(res.message ?? (direction === "undo" ? pickLocale(localeRef.current, "撤销被拒绝", "Undo rejected") : pickLocale(localeRef.current, "重做被拒绝", "Redo rejected")), "error");
          return false;
        }
        targetStack.push({ topology: structuredClone(currentTopology), at: nextCanvasHistoryClock() });
        if (targetStack.length > MAX_DRAFT_HISTORY) targetStack.splice(0, targetStack.length - MAX_DRAFT_HISTORY);
        if (res.hash) refs.lastAppliedGraphHashRef.current = res.hash;
        opts.setHasDraftChanges(true);
        if (res.graph) serverTruth.loadGraph({ graph: res.graph });
        else await refs.refreshTopologyLightRef.current(currentTopology.id);
        interaction.notify(direction === "undo" ? pickLocale(localeRef.current, "已撤销上一步画布修改", "Undid last canvas change") : pickLocale(localeRef.current, "已重做画布修改", "Redid canvas change"), "info");
        return true;
      } catch (err) {
        sourceStack.push(entry);
        interaction.notify(direction === "undo" ? pickLocale(localeRef.current, `撤销失败：${(err as Error).message}`, `Undo failed: ${(err as Error).message}`) : pickLocale(localeRef.current, `重做失败：${(err as Error).message}`, `Redo failed: ${(err as Error).message}`), "error");
        return false;
      } finally {
        applyingHistoryRef.current = false;
      }
    }
    return false;
  }, [localeRef, opts.setHasDraftChanges, refs]);

  const undoTopology = useCallback(async (): Promise<boolean> => {
    const topoAt = draftUndoStackRef.current.length > 0 ? draftUndoStackRef.current[draftUndoStackRef.current.length - 1]!.at : null;
    const layoutAt = layoutStore.peekLastUndoTimestamp();
    if (layoutAt !== null && (topoAt === null || layoutAt > topoAt)) {
      if (layoutStore.undoLastLayoutBatch()) {
        interaction.notify(pickLocale(localeRef.current, "已撤销上一步画布布局调整", "Undid last canvas layout change"), "info");
        return true;
      }
    }
    const undoneTopo = await applyTopologyHistoryStep("undo");
    if (undoneTopo) return true;
    if (layoutStore.undoLastLayoutBatch()) {
      interaction.notify(pickLocale(localeRef.current, "已撤销上一步画布布局调整", "Undid last canvas layout change"), "info");
      return true;
    }
    return false;
  }, [applyTopologyHistoryStep, localeRef]);

  const redoTopology = useCallback(async (): Promise<boolean> => {
    const topoAt = draftRedoStackRef.current.length > 0 ? draftRedoStackRef.current[draftRedoStackRef.current.length - 1]!.at : null;
    const layoutAt = layoutStore.peekLastRedoTimestamp();
    if (layoutAt !== null && (topoAt === null || layoutAt > topoAt)) {
      if (layoutStore.redoLastLayoutBatch()) {
        interaction.notify(pickLocale(localeRef.current, "已重做画布布局调整", "Redid canvas layout change"), "info");
        return true;
      }
    }
    const redoneTopo = await applyTopologyHistoryStep("redo");
    if (redoneTopo) return true;
    if (layoutStore.redoLastLayoutBatch()) {
      interaction.notify(pickLocale(localeRef.current, "已重做画布布局调整", "Redid canvas layout change"), "info");
      return true;
    }
    return false;
  }, [applyTopologyHistoryStep, localeRef]);

  const saveSnapshot = useCallback(async (message?: string): Promise<void> => {
    const graphId = serverTruth.getSnapshot().activeGraphId;
    if (!graphId || opts.savingSnapshot) return;
    opts.setSavingSnapshot(true);
    try {
      await layoutStore.flush();
      const res = await refs.transportRef.current.rpc<{ ok: boolean; version: number; created?: boolean; hasDraftChanges?: boolean }>("graph.snapshot", {
        graphId,
        ...(message && message.trim() ? { message: message.trim() } : {}),
      });
      opts.setHasDraftChanges(Boolean(res?.hasDraftChanges));
      if (res?.created) {
        interaction.notify(pickLocale(localeRef.current, `已保存版本存档 v${res.version}`, `Saved version snapshot v${res.version}`), "success");
        await refs.refreshTopologyLightRef.current(graphId);
        const versionsRaw = await refs.transportRef.current.rpc<Array<{ version: number; timestamp: number; message?: string }>>("graph.versions", { graphId }).catch(() => null);
        if (versionsRaw) serverTruth.setVersions(versionsRaw.map((v) => ({ ...v, timestamp: v.timestamp || Date.now() })));
      } else {
        interaction.notify(pickLocale(localeRef.current, `当前草稿与存档 v${res?.version ?? ""} 一致，无需重复建版`, `Draft matches snapshot v${res?.version ?? ""}; no new version needed`), "info");
      }
    } catch (err) {
      interaction.notify(pickLocale(localeRef.current, `保存存档失败：${(err as Error).message}`, `Failed to save snapshot: ${(err as Error).message}`), "error");
    } finally {
      opts.setSavingSnapshot(false);
    }
  }, [localeRef, opts.savingSnapshot, opts.setHasDraftChanges, opts.setSavingSnapshot, refs]);

  const clearActiveGraphState = useCallback((graphs: GraphSummary[], prefabs: Prefab[] | null): void => {
    refs.graphLoadSeqRef.current += 1;
    refs.runSub.current?.close();
    refs.runSub.current = null;
    refs.chamberRunSubRef.current?.close();
    refs.chamberRunSubRef.current = null;
    refs.graphSub.current?.close();
    refs.graphSub.current = null;
    if (refs.runRefreshTimer.current) { clearTimeout(refs.runRefreshTimer.current); refs.runRefreshTimer.current = null; }
    if (refs.chamberRefreshTimerRef.current) { clearTimeout(refs.chamberRefreshTimerRef.current); refs.chamberRefreshTimerRef.current = null; }
    if (refs.graphTopologyTimer.current) { clearTimeout(refs.graphTopologyTimer.current); refs.graphTopologyTimer.current = null; }
    if (refs.graphAuxTimer.current) { clearTimeout(refs.graphAuxTimer.current); refs.graphAuxTimer.current = null; }
    draftUndoStackRef.current = [];
    draftRedoStackRef.current = [];
    opts.setHasDraftChanges(false);
    opts.setChamberPath([]);
    opts.resetChamberRunState();
    opts.setInspectorOpen(false);
    opts.setInspectorNodeUid(null);
    const prev = serverTruth.getSnapshot();
    serverTruth.reset();
    serverTruth.setConnection(prev.connection);
    serverTruth.setConnectionHealth(prev.connectionHealth);
    serverTruth.setProviders(prev.providers);
    serverTruth.setModels(prev.models);
    serverTruth.setModelDefaults(prev.modelDefaults);
    serverTruth.setGraphs(graphs);
    serverTruth.setPrefabs(prefabs ?? Object.values(prev.prefabs));
    serverTruth.setRunSummaries(prev.runSummaries);
    serverTruth.setPendingGates(prev.pendingGates);
    layoutStore.reset("");
    interaction.clearTransientOnGraphSwitch("");
    interaction.resetBreadcrumbs(null);
    interaction.openFocusNode(null);
    interaction.resetScrubber(null);
    interaction.clearLiveStreams();
  }, [opts.resetChamberRunState, opts.setChamberPath, opts.setHasDraftChanges, opts.setInspectorNodeUid, opts.setInspectorOpen, refs]);

  const handleGraphDeleted = useCallback(async (deletedGraphId: string): Promise<void> => {
    const snap = serverTruth.getSnapshot();
    const wasActive = snap.activeGraphId === deletedGraphId;
    const [graphs, prefabs] = await Promise.all([
      refs.transportRef.current.rpc<GraphSummary[]>("workspace.list_graphs", {}).catch(() => null),
      refs.transportRef.current.rpc<Prefab[]>("prefab.list", {}).catch(() => null),
    ]);
    const nextGraphs = graphs ?? snap.workspaceGraphs.filter((g) => g.graphId !== deletedGraphId);
    serverTruth.setGraphs(nextGraphs);
    if (prefabs) serverTruth.setPrefabs(prefabs);
    if (wasActive || !snap.activeGraphId || !nextGraphs.some((g) => g.graphId === snap.activeGraphId)) {
      const nextGraphId = nextGraphs[0]?.graphId ?? null;
      clearActiveGraphState(nextGraphs, prefabs);
      if (nextGraphId) {
        serverTruth.setActiveGraph(nextGraphId);
        await opts.loadGraphData(refs.transportRef.current, nextGraphId);
      }
      return;
    }
    await opts.loadGraphData(refs.transportRef.current, snap.activeGraphId);
  }, [clearActiveGraphState, opts.loadGraphData, refs]);

  const refreshProjectListOnly = useCallback(async (): Promise<void> => {
    const projectState = await opts.resolveProjectState(refs.transportRef.current);
    if (projectState) opts.setProject(projectState);
  }, [opts.resolveProjectState, opts.setProject, refs]);

  const reloadProjectWorkspace = useCallback(async (): Promise<void> => {
    setReloadingWorkspace(true);
    try {
      await layoutStore.flush().catch(() => undefined);
      refs.runSub.current?.close();
      refs.runSub.current = null;
      refs.chamberRunSubRef.current?.close();
      refs.chamberRunSubRef.current = null;
      refs.graphSub.current?.close();
      refs.graphSub.current = null;
      if (refs.runRefreshTimer.current) { clearTimeout(refs.runRefreshTimer.current); refs.runRefreshTimer.current = null; }
      if (refs.chamberRefreshTimerRef.current) { clearTimeout(refs.chamberRefreshTimerRef.current); refs.chamberRefreshTimerRef.current = null; }
      draftUndoStackRef.current = [];
      draftRedoStackRef.current = [];
      opts.resetChamberRunState();
      if (refs.graphTopologyTimer.current) { clearTimeout(refs.graphTopologyTimer.current); refs.graphTopologyTimer.current = null; }
      if (refs.graphAuxTimer.current) { clearTimeout(refs.graphAuxTimer.current); refs.graphAuxTimer.current = null; }
      const connection = serverTruth.getSnapshot().connection;
      serverTruth.reset();
      serverTruth.setConnection(connection);
      interaction.clearTransientOnGraphSwitch("");
      interaction.resetBreadcrumbs(null);
      interaction.openFocusNode(null);
      interaction.resetScrubber(null);
      interaction.clearLiveStreams();
      workbenchContextBus.clear();
      const projectState = await opts.resolveProjectState(refs.transportRef.current);
      if (projectState) opts.setProject(projectState);
      await opts.bootstrap(refs.transportRef.current);
    } finally {
      setReloadingWorkspace(false);
    }
  }, [opts.bootstrap, opts.resetChamberRunState, opts.resolveProjectState, opts.setProject, refs]);

  const changeGraph = useCallback(async (graphId: string): Promise<void> => {
    await layoutStore.flush();
    serverTruth.setActiveGraph(graphId);
    interaction.clearTransientOnGraphSwitch(graphId);
    interaction.openFocusNode(null);
    opts.setInspectorOpen(false);
    opts.setInspectorNodeUid(null);
    const crumbs = interaction.getSnapshot().graphBreadcrumbs;
    if (crumbs.length > 0 && crumbs[crumbs.length - 1]!.graphId !== graphId) interaction.resetBreadcrumbs(null);
    await opts.loadGraphData(refs.transportRef.current, graphId);
  }, [opts.loadGraphData, opts.setInspectorNodeUid, opts.setInspectorOpen, refs]);

  const changeBranch = useCallback(async (branchId: string): Promise<void> => {
    try {
      await refs.transportRef.current.rpc("branch.switch", { graphId: serverTruth.getSnapshot().activeGraphId, branchId });
      serverTruth.setActiveBranch(branchId);
      await opts.refresh();
    } catch (err) {
      interaction.notify((err as Error).message, "error");
    }
  }, [opts.refresh, refs]);

  const createTemplate = useCallback(async (optsOverride?: { template?: GraphTemplateId; name?: string }): Promise<void> => {
    const t = refs.transportRef.current;
    const template = optsOverride?.template ?? "multi_loop_dev";
    const isBlank = template === "blank";
    const graphId = `${isBlank ? "scenario" : "multi-loop"}-${Date.now().toString(36)}`;
    try {
      await t.rpc("workspace.create_graph", {
        graphId,
        name: optsOverride?.name ?? (isBlank
          ? pickLocale(localeRef.current, "新建场景产线", "New Scenario Pipeline")
          : pickLocale(localeRef.current, "多循环开发闭环", "Multi-Loop Dev Workflow")),
        description: isBlank
          ? pickLocale(localeRef.current, "快速配置生成的场景产线", "Scenario pipeline created from Quick Connect")
          : pickLocale(localeRef.current, "任务 → 规划 → 编码 → 审核（REJECT 回流）→ 交付", "Task → Plan → Code → Review (REJECT loop) → Deliver"),
        profileTags: isBlank ? ["scenario"] : ["engineering", "multi-loop"],
        ...(isBlank ? {} : { template }),
      });
      await opts.bootstrap(t, graphId);
      interaction.setSection("studio", "canvas");
      if (!isBlank) {
        interaction.notify(pickLocale(localeRef.current, "multi_loop_dev 模板已创建，可直接运行", "multi_loop_dev template created; ready to run"), "success");
      }
    } catch (err) {
      interaction.notify(pickLocale(localeRef.current, `模板创建失败：${(err as Error).message}`, `Failed to create template: ${(err as Error).message}`), "error");
    }
  }, [localeRef, opts.bootstrap, refs]);

  const handleCreateWebSourceNode = useCallback((url: string): void => {
    const cleanUrl = url.trim();
    if (!cleanUrl) return;
    if (!serverTruth.getSnapshot().topology) {
      interaction.notify(pickLocale(localeRef.current, "请先打开或新建一条产线，再保存为网页节点", "Open or create a pipeline before saving a Web Source node"), "warn");
      return;
    }
    const ui = interaction.getSnapshot();
    const currentlyOnCanvas =
      (ui.section === "studio" && !["gallery", "prefabs", "versions", "branches"].includes(ui.subpage)) ||
      (ui.section === "run" && !["launch", "diff", "history"].includes(ui.subpage));
    const dispatchCreate = (): void => { window.dispatchEvent(new CustomEvent("calcite:create-web-source", { detail: { url: cleanUrl } })); };
    if (!currentlyOnCanvas) {
      interaction.setSection("studio", "canvas");
      setTimeout(dispatchCreate, 60);
    } else {
      dispatchCreate();
    }
  }, [localeRef]);

  const handlePlaceSpecialistCard = useCallback(async (profile: AppSpecialistProfile): Promise<void> => {
    const topo = serverTruth.getSnapshot().topology;
    if (!topo) {
      interaction.notify(pickLocale(localeRef.current, "请先打开或新建一条产线，再放置应用专员服务节点", "Open or create a pipeline before placing a Specialist node"), "warn");
      return;
    }
    const existing = Object.values(topo.nodes).find((n) => (n.overrides as { appSpecialist?: { appId?: string } } | undefined)?.appSpecialist?.appId === profile.appId);
    if (existing) {
      opts.openGraphInTabRef.current(topo.id);
      interaction.selectNode(existing.uid);
      interaction.notify(pickLocale(localeRef.current, `当前画布已有独一「${profile.displayName}」服务节点，已为你聚焦定位`, `Unique "${profile.displayNameEn}" node already exists on this pipeline — focused`), "info");
      return;
    }
    const uid = `specialist_${profile.appId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    const uniqueUid = topo.nodes[uid] ? `${uid}_${Date.now().toString(36).slice(-3)}` : uid;
    try {
      const res = await refs.transportRef.current.rpc<{ graph?: Topology; hash?: string }>("graph.apply", {
        graphId: topo.id,
        baseVersion: topo.version,
        idempotencyKey: `place-specialist-${profile.appId}-${Date.now()}`,
        commitMode: "draft",
        ops: [{
          op: "instantiate_prefab",
          uid: uniqueUid,
          prefabId: "builtin:app-specialist",
          overrides: {
            label: profile.displayName,
            persona: `向「${profile.displayName}」派发任务工单并等待自主守门与验真回执。`,
            appSpecialist: {
              appId: profile.appId,
              defaultMode: profile.safetyPolicy.mode === "readonly" ? "read" : "write",
              ...(profile.safetyPolicy.allowedTargets[0] ? { targetHint: profile.safetyPolicy.allowedTargets[0] } : {}),
              priority: "normal",
            },
          },
        }],
      });
      if (res?.graph) handleTopologyApplied(res.graph, { hash: res.hash, draft: true });
      else await opts.refreshTopologyLight(topo.id);
      opts.openGraphInTabRef.current(topo.id);
      interaction.selectNode(uniqueUid);
      interaction.notify(pickLocale(localeRef.current, `已放置独一「${profile.displayName}」服务节点到画布`, `Placed unique "${profile.displayNameEn}" service node on canvas`), "success");
    } catch (err) {
      interaction.notify(pickLocale(localeRef.current, `放置应用专员节点失败：${err instanceof Error ? err.message : String(err)}`, `Failed to place specialist node: ${err instanceof Error ? err.message : String(err)}`), "error");
    }
  }, [handleTopologyApplied, localeRef, opts.openGraphInTabRef, opts.refreshTopologyLight, refs]);

  return {
    reloadingWorkspace,
    desktopControlEnabled,
    desktopEmergencyStopped,
    handleDesktopEmergencyStop,
    handleDesktopResetStop,
    handleTopologyApplied,
    undoTopology,
    redoTopology,
    saveSnapshot,
    clearActiveGraphState,
    handleGraphDeleted,
    refreshProjectListOnly,
    reloadProjectWorkspace,
    changeGraph,
    changeBranch,
    createTemplate,
    handleCreateWebSourceNode,
    handlePlaceSpecialistCard,
  };
}
