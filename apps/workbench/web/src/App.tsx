import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { activeProjectOf, type DaemonTransport, type ProjectListResult, type RunSubscription } from "./api/transport.ts";
import { DaemonClient } from "./api/daemon-client.ts";
import type { ModelCatalogItem, Prefab, ProviderSummary } from "./types.ts";
import { interaction, serverTruth } from "./store/index.ts";
import { shallowEqual, useInteractionSelector, useServerTruth } from "./store/hooks.ts";
import { useThemePrefs } from "./lib/theme-prefs.ts";
import { useStableCallback } from "./lib/use-stable-callback.ts";
import { useLocale } from "./lib/i18n.ts";
import { resolveAnnotationWorkspaceId } from "./features/runs/run-locator.ts";
import { DEFAULT_PANEL_SIZES } from "./lib/canvas-prefs.ts";
import { Shell } from "./components/Shell.tsx";
import { PillarErrorBoundary } from "./components/PillarErrorBoundary.tsx";
import { LeftWorkspaceSidebar } from "./components/LeftWorkspaceSidebar.tsx";
import { WorkbenchTabBar } from "./components/WorkbenchTabBar.tsx";
import type { CanvasServerView } from "./components/FlowCanvas.tsx";
import type { RightDockMode } from "./components/RightDockModeSlider.tsx";
import { governanceDomainForCanvas, governanceOverlayVisible } from "./lib/governance-wiring.ts";
import { isUnboundScope, SelectionDraftController, UNBOUND_SCOPE, type LocateResult, type SelectionCaptureInput, type SelectionRef, type SelectionScope } from "./lib/conversation-annotations.ts";
import { BottomConsole, type ConsoleTab, type IdeConsoleTab, type RunRoomConsoleTab } from "./components/BottomConsole.tsx";
import type { EditorExternalTarget, EditorFileOpenRequest } from "./components/WorkbenchEditorModal.tsx";
import { ErrorBoundary } from "./components/ErrorBoundary.tsx";
import { useDaemonSync, type DaemonSyncSharedRefs } from "./shell/useDaemonSync.ts";
import { useWorkbenchWorkspace } from "./shell/useWorkbenchWorkspace.ts";
import { useWorkbenchTabsAndRoutes } from "./shell/useWorkbenchTabsAndRoutes.ts";
import { useWorkbenchRunsAndChambers } from "./shell/useWorkbenchRunsAndChambers.ts";
import { defaultDaemonBaseUrl, saveSession, useWorkbenchModalsAndHotkeys } from "./shell/useWorkbenchModalsAndHotkeys.ts";
import { WorkbenchMainContent } from "./shell/WorkbenchMainContent.tsx";
import { WorkbenchRightDock } from "./shell/WorkbenchRightDock.tsx";
import { GlobalModalsHost, formatMissingModelNodes, humanizeRunFailureError } from "./shell/GlobalModalsHost.tsx";
import { useIdeHostFusion } from "./shell/useIdeHostFusion.ts";
import { IdeEmbedFrame } from "./shell/IdeEmbedViews.tsx";
import { useConfirmDialog } from "./components/ConfirmAction.tsx";
import {
  CALCITE_ASSISTANT_PROMPT_EVENT,
  CALCITE_OPEN_WORKSPACE_FILE_EVENT,
  type AssistantPromptEventDetail,
  type OpenWorkspaceFileEventDetail,
} from "./features/editor-kernels/editor-ai-events.ts";
import { editorBufferStore } from "./features/workbench-dock/editor-buffer-store.ts";
import { formatWorkbenchWindowTitle } from "./features/workbench-dock/round5-ux-helpers.ts";
import { useWorkbenchDockShell } from "./shell/useWorkbenchDockShell.ts";
import { readAppCenterEnabledMap, subscribeAppCenterEnabled } from "./shell/workbench-kernel.ts";
import { OPEN_ARTIFACT_FROM_UI_EVENT } from "./features/assistant/openui-direct-actions.ts";

const PrefabDragThumbnailOverlay = lazy(() =>
  import("./units/canvas/view/PrefabDragPreview.tsx").then((m) => ({ default: m.PrefabDragThumbnailOverlay })),
);
const Artifacts = lazy(() => import("./features/runs/tabs/RunArtifactsTab.tsx").then((m) => ({ default: m.Artifacts })));
const RunAndBranchCompare = lazy(() => import("./features/runs/tabs/RunDiffTab.tsx").then((m) => ({ default: m.RunAndBranchCompare })));
const RunHistory = lazy(() => import("./features/runs/tabs/RunHistoryTab.tsx").then((m) => ({ default: m.RunHistory })));
const Supervise = lazy(() => import("./features/runs/tabs/RunApprovalsTab.tsx").then((m) => ({ default: m.Supervise })));
const UnifiedQuickOpenModal = lazy(() =>
  import("./features/workbench-dock/UnifiedQuickOpenModal.tsx").then((m) => ({ default: m.UnifiedQuickOpenModal })),
);
const BottomDockTerminalPane = lazy(() =>
  import("./features/workbench-dock/BottomDockIdePanels.tsx").then((m) => ({ default: m.BottomDockTerminalPane })),
);
const BottomDockProblemsPane = lazy(() =>
  import("./features/workbench-dock/BottomDockIdePanels.tsx").then((m) => ({ default: m.BottomDockProblemsPane })),
);
const TopbarTabDropOverlay = lazy(() =>
  import("./features/workbench-dock/TopbarTabDropOverlay.tsx").then((m) => ({ default: m.TopbarTabDropOverlay })),
);

export { formatMissingModelNodes, humanizeRunFailureError };

export default function App() {
  useThemePrefs();
  const [locale] = useLocale();
  const localeRef = useRef(locale);
  localeRef.current = locale;

  const server = useServerTruth(serverTruth);
  const interactionState = useInteractionSelector(
    interaction,
    (s) => ({ core: s.core, section: s.section, subpage: s.subpage, paletteCollapsed: s.paletteCollapsed, inspectorCollapsed: s.inspectorCollapsed, selectedNodeUid: s.selectedNodeUid, selectedEdgeId: s.selectedEdgeId }),
    shallowEqual,
  );
  const lastCore = useRef(interactionState.core);
  const fallbackTransportRef = useRef<DaemonTransport>(new DaemonClient({ baseUrl: defaultDaemonBaseUrl(), token: "" }));
  const refs = useMemo<DaemonSyncSharedRefs>(() => ({
    transportRef: fallbackTransportRef,
    runSub: { current: null as RunSubscription | null },
    graphSub: { current: null as RunSubscription | null },
    runRefreshTimer: { current: null },
    graphTopologyTimer: { current: null },
    graphAuxTimer: { current: null },
    graphLoadSeqRef: { current: 0 },
    lastAppliedGraphHashRef: { current: null },
    refreshRef: { current: async () => undefined },
    refreshTopologyLightRef: { current: async () => undefined },
    refreshAuxRef: { current: async () => undefined },
    chamberRunSubRef: { current: null as RunSubscription | null },
    chamberRefreshTimerRef: { current: null },
  }), []);

  const [assistantOpen, setAssistantOpen] = useState(false);
  const [assistantMounted, setAssistantMounted] = useState(false);
  const [governanceOpen, setGovernanceOpen] = useState(false);
  const [assistantThreadId, setAssistantThreadId] = useState<string | null>(null);
  const [assistantPrefill, setAssistantPrefill] = useState<string | undefined>(undefined);
  const [assistantRequestedThreadId, setAssistantRequestedThreadId] = useState<string | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorNodeUid, setInspectorNodeUid] = useState<string | null>(null);
  const [inspectorEdgeId, setInspectorEdgeId] = useState<string | null>(null);
  const [governanceOverlayPinned, setGovernanceOverlayPinned] = useState(false);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [browserMounted, setBrowserMounted] = useState(false);
  const [browserInitialUrl, setBrowserInitialUrl] = useState<string | undefined>(undefined);
  const [browserBusy, setBrowserBusy] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [collabTableOpen, setCollabTableOpen] = useState(false);
  const [hasDraftChanges, setHasDraftChanges] = useState(false);
  const [savingSnapshot, setSavingSnapshot] = useState(false);
  const [snapshotModalOpen, setSnapshotModalOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorMounted, setEditorMounted] = useState(false);
  const [editorExternal, setEditorExternal] = useState<EditorExternalTarget | null>(null);
  const [editorRequest, setEditorRequest] = useState<EditorFileOpenRequest | null>(null);
  const editorNonceRef = useRef(1);
  const [factoryPrefabId, setFactoryPrefabId] = useState<string | null>(null);
  const [pendingPlacePrefabId, setPendingPlacePrefabId] = useState<string | null>(null);
  const [dismissedBannerRunId, setDismissedBannerRunId] = useState<string | null>(null);
  const [assistantContextOpen, setAssistantContextOpen] = useState(false);
  const [consoleToggleTab, setConsoleToggleTab] = useState<ConsoleTab>("terminal");
  const [consoleToggleTabNonce, setConsoleToggleTabNonce] = useState(0);
  const [appEnabledMap, setAppEnabledMap] = useState<Record<string, boolean>>(() => readAppCenterEnabledMap());
  const showAssistantDock = appEnabledMap["builtin:assistant-brain"] !== false;

  useEffect(() => subscribeAppCenterEnabled(() => setAppEnabledMap(readAppCenterEnabledMap())), []);
  useEffect(() => { if (!showAssistantDock) { setAssistantOpen(false); setGovernanceOpen(false); setAssistantContextOpen(false); } }, [showAssistantDock]);
  const toggleConsoleTab = useCallback((tab: ConsoleTab): void => { setConsoleToggleTab(tab); setConsoleToggleTabNonce((v) => v + 1); }, []);

  useEffect(() => { if (editorOpen) setEditorMounted(true); }, [editorOpen]);
  useEffect(() => { if (browserOpen) setBrowserMounted(true); }, [browserOpen]);
  useEffect(() => { if (terminalOpen) setTerminalMounted(true); }, [terminalOpen]);
  useEffect(() => { if (assistantOpen || governanceOpen || assistantContextOpen || assistantPrefill || assistantRequestedThreadId) setAssistantMounted(true); }, [assistantOpen, governanceOpen, assistantContextOpen, assistantPrefill, assistantRequestedThreadId]);

  // 多项目工作区身份（前置声明供 annotationScope 共用稳定项目 ID，避免 TDZ）
  const [project, setProject] = useState<ProjectListResult>({ activeProjectId: "", activeWorkspaceDir: "", projects: [] });
  const annotationController = useMemo(() => new SelectionDraftController(), []);
  const [annotationDraftTick, setAnnotationDraftTick] = useState(0);
  useEffect(() => annotationController.subscribe(() => setAnnotationDraftTick((t) => t + 1)), [annotationController]);
  const annotationScope: SelectionScope = useMemo(() => {
    const graphId = server.topology?.id;
    if (!graphId || !assistantThreadId) return UNBOUND_SCOPE;
    return {
      workspaceId: resolveAnnotationWorkspaceId(project.activeProjectId, server.connection.baseUrl),
      graphId,
      branchId: server.activeBranchId || "main",
      threadId: assistantThreadId,
    };
  }, [assistantThreadId, project.activeProjectId, server.activeBranchId, server.connection.baseUrl, server.topology?.id]);
  const annotationDraft = useMemo(() => annotationController.getDraft(annotationScope), [annotationController, annotationScope, annotationDraftTick]);
  useEffect(() => { if (!isUnboundScope(annotationScope)) annotationController.adoptUnboundDraft(annotationScope); }, [annotationController, annotationScope]);

  const resetChamberRunStateRef = useRef<() => void>(() => undefined);
  const clearActiveGraphStateRef = useRef<(graphs: typeof server.workspaceGraphs, prefabs: Prefab[] | null) => void>(() => undefined);
  const openGraphInTabRef = useRef<(graphId: string) => void>(() => undefined);
  const openBrowserTabRef = useRef<() => void>(() => undefined);

  const daemon = useDaemonSync({
    localeRef, activeGraphId: server.activeGraphId, activeBranchId: server.activeBranchId, connectionConnected: server.connection.connected,
    setProject, setHasDraftChanges,
    onResetChamberOnTransportSwitch: () => resetChamberRunStateRef.current(),
    onClearActiveGraphState: (graphs, prefabs) => clearActiveGraphStateRef.current(graphs, prefabs),
    refs,
  });
  const runs = useWorkbenchRunsAndChambers({ localeRef, refs, server, setModelNotice: daemon.setModelNotice, subscribeRun: daemon.subscribeRun, syncRunState: daemon.syncRunState, refresh: daemon.refresh });
  resetChamberRunStateRef.current = runs.resetChamberRunState;

  const ws = useWorkbenchWorkspace({
    localeRef, refs, activeGraphId: server.activeGraphId, connectionConnected: server.connection.connected, transport: daemon.transport,
    savingSnapshot, setSavingSnapshot, setHasDraftChanges, setProject, setChamberPath: runs.setChamberPath, resetChamberRunState: runs.resetChamberRunState,
    setInspectorOpen, setInspectorNodeUid, setBrowserOpen, setBrowserInitialUrl, setBrowserBusy,
    openBrowserTab: () => openBrowserTabRef.current(),
    loadGraphData: daemon.loadGraphData, refreshTopologyLight: daemon.refreshTopologyLight, refresh: daemon.refresh,
    resolveProjectState: daemon.resolveProjectState, bootstrap: daemon.bootstrap, openGraphInTabRef,
  });
  clearActiveGraphStateRef.current = ws.clearActiveGraphState;

  const closeRightDock = useCallback((): void => { setAssistantOpen(false); setGovernanceOpen(false); setAssistantContextOpen(false); }, []);
  const editorCloseConfirm = useConfirmDialog();
  const tabs = useWorkbenchTabsAndRoutes({
    localeRef, project, section: interactionState.section, subpage: interactionState.subpage, activeGraphId: server.activeGraphId,
    onConfirmAction: editorCloseConfirm.ask,
    workspaceGraphs: server.workspaceGraphs, topology: server.topology, hasDraftChanges, booting: daemon.booting || ws.reloadingWorkspace,
    connectionConnected: server.connection.connected, changeGraph: ws.changeGraph, closeRightDock,
    setEditorOpen, setBrowserOpen, setTerminalOpen, setCollabTableOpen, setInspectorOpen, setInspectorNodeUid,
  });
  openGraphInTabRef.current = tabs.openGraphInTab;
  openBrowserTabRef.current = () => tabs.openKindTab("browser");

  const openAssistant = useCallback((prefill?: string): void => { if (!showAssistantDock) return; setInspectorOpen(false); setGovernanceOpen(false); setAssistantContextOpen(false); setAssistantOpen(true); if (prefill !== undefined) setAssistantPrefill(prefill); }, [showAssistantDock]);
  const toggleAssistant = useCallback((): void => {
    if (!showAssistantDock) return;
    if (assistantOpen || governanceOpen || assistantContextOpen) { setAssistantOpen(false); setGovernanceOpen(false); setAssistantContextOpen(false); }
    else { setInspectorOpen(false); setGovernanceOpen(false); setAssistantContextOpen(false); setAssistantOpen(true); }
  }, [assistantOpen, governanceOpen, assistantContextOpen, showAssistantDock]);
  const switchRightDockMode = useCallback((mode: RightDockMode): void => {
    setInspectorOpen(false);
    if (mode === "governance") {
      setAssistantOpen(false); setAssistantContextOpen(false); setGovernanceOpen(true);
    } else if (mode === "context") {
      setAssistantOpen(false); setGovernanceOpen(false); setAssistantContextOpen(true);
    } else {
      setGovernanceOpen(false); setAssistantContextOpen(false); setAssistantOpen(true);
    }
  }, []);
  const openInspector = useCallback((nodeUid?: string | null, tab?: "config" | "io" | "slots"): void => {
    const target = nodeUid ?? interaction.getSnapshot().selectedNodeUid;
    if (!target) return;
    interaction.selectNode(target);
    if (tab) interaction.setInspectorTab(tab);
    setInspectorEdgeId(null);
    setInspectorNodeUid(target); setAssistantOpen(false); setGovernanceOpen(false); setAssistantContextOpen(false); setInspectorOpen(true);
  }, []);
  const openEdgeInspector = useCallback((edgeId: string): void => {
    if (!edgeId) return;
    interaction.selectEdge(edgeId);
    setInspectorNodeUid(null);
    setInspectorEdgeId(edgeId);
    setAssistantOpen(false); setGovernanceOpen(false); setAssistantContextOpen(false); setInspectorOpen(true);
  }, []);
  const openEditorFile = useCallback((req: Omit<EditorFileOpenRequest, "nonce">): void => {
    if (req.relativePath && !req.seedImageUrl) {
      tabs.openFileEditorTab({
        mountAlias: req.alias ?? "workspace",
        relPath: req.relativePath,
        name: req.title,
        readonly: req.readonly,
        uri: req.uri,
        mimeType: req.mimeType,
        sizeBytes: req.sizeBytes,
      });
      return;
    }
    if (req.kind === "node" && req.nodeUid) {
      tabs.openNodeEditorTab(req.nodeUid, req.title);
      return;
    }
    editorNonceRef.current += 1; setEditorExternal(null); setEditorRequest({ ...req, nonce: editorNonceRef.current }); setEditorOpen(true);
  }, [tabs.openFileEditorTab, tabs.openNodeEditorTab]);
  const openEditorForNode = useCallback((nodeUid?: string): void => {
    setEditorExternal(null);
    if (nodeUid) {
      const label = String(serverTruth.getSnapshot().topology?.nodes[nodeUid]?.overrides.label || nodeUid);
      tabs.openNodeEditorTab(nodeUid, label);
      return;
    }
    tabs.openKindTab("editor");
  }, [tabs.openKindTab, tabs.openNodeEditorTab]);

  const handleCanvasSaveSnapshot = useStableCallback(() => setSnapshotModalOpen(true));
  const handleHotkeySaveSnapshot = useStableCallback(async (): Promise<void> => { if (serverTruth.getSnapshot().activeGraphId && tabs.isCanvasRoute && !editorOpen) handleCanvasSaveSnapshot(); });
  const modals = useWorkbenchModalsAndHotkeys({
    localeRef, transportRef: refs.transportRef, booting: daemon.booting,
    connectionConnected: server.connection.connected, isCanvasRoute: tabs.isCanvasRoute && !editorOpen,
    section: interactionState.section, subpage: interactionState.subpage, activeGraphId: server.activeGraphId,
    activeProjectId: project.activeProjectId, activeWorkspaceDir: project.activeWorkspaceDir, paletteCollapsed: interactionState.paletteCollapsed,
    inspectorCollapsed: interactionState.inspectorCollapsed, activeBranchId: server.activeBranchId, modelNotice: daemon.modelNotice,
    setModelNotice: daemon.setModelNotice, annotationController, toggleAssistant, toggleLeftSidebar: tabs.toggleLeftSidebar,
    setTabState: tabs.setTabState, setConsoleToggleNonce: tabs.setConsoleToggleNonce, setEditorExternal, setEditorOpen,
    openEditorTab: () => tabs.openKindTab("editor"), onToggleConsoleTerminal: () => toggleConsoleTab("terminal"),
    hasDirtyEditorDocs: tabs.editorDocs.state.docs.some((d) => Boolean(d.dirty)), setTerminalOpen,
    openEditorFile, openEditorForNode, openInspector, setAssistantRequestedThreadId, setInspectorOpen, setAssistantOpen,
    openTriggersTab: tabs.openTriggersTab, openAppSpecialistsTab: tabs.openAppSpecialistsTab, saveSnapshot: handleHotkeySaveSnapshot,
    refreshGraphs: daemon.refreshGraphs, saveSession,
  });

  useEffect(() => {
    if (lastCore.current === interactionState.core) return;
    lastCore.current = interactionState.core;
    interaction.clearTransientOnModeSwitch(interactionState.core);
  }, [interactionState.core]);
  useEffect(() => {
    if (inspectorOpen && interactionState.selectedNodeUid) {
      setInspectorEdgeId(null);
      setInspectorNodeUid(interactionState.selectedNodeUid);
    } else if (inspectorOpen && interactionState.selectedEdgeId) {
      setInspectorNodeUid(null);
      setInspectorEdgeId(interactionState.selectedEdgeId);
    }
  }, [inspectorOpen, interactionState.selectedNodeUid, interactionState.selectedEdgeId]);
  // 新图谱创建后：保持 AI 助手抽屉原状不自动缩回，反而是左侧边栏与下边栏自动收起，让新画布立即获得干净视野。
  const knownGraphsScopeRef = useRef<string | null>(null);
  const knownGraphIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (daemon.booting || !server.connection.connected) return;
    const scopeKey = project.activeProjectId || project.activeWorkspaceDir || "__default__";
    const currentIds = server.workspaceGraphs.map((g) => g.graphId);
    if (knownGraphsScopeRef.current !== scopeKey) {
      knownGraphsScopeRef.current = scopeKey;
      knownGraphIdsRef.current = new Set(currentIds);
      return;
    }
    const hasNewGraph = currentIds.some((id) => !knownGraphIdsRef.current.has(id));
    knownGraphIdsRef.current = new Set(currentIds);
    if (hasNewGraph) {
      tabs.toggleLeftSidebar(false);
      tabs.collapseConsole();
    }
  }, [daemon.booting, server.connection.connected, project.activeProjectId, project.activeWorkspaceDir, server.workspaceGraphs, tabs.toggleLeftSidebar, tabs.collapseConsole]);

  useEffect(() => {
    if (!project.activeWorkspaceDir) return;
    window.dispatchEvent(new CustomEvent("calcite:workspace-switched", { detail: { workspaceDir: project.activeWorkspaceDir } }));
  }, [project.activeWorkspaceDir]);

  const handleModelsSynced = useCallback((p: ProviderSummary[], m: ModelCatalogItem[]) => { serverTruth.setProviders(p); serverTruth.setModels(m); }, []);
  const handleAddAnnotationSelection = useCallback((capture: SelectionCaptureInput) => {
    try { annotationController.add(annotationScope, capture); } catch (err) { interaction.notify((err as Error).message, "warn"); }
  }, [annotationController, annotationScope]);
  const handleRevealAnnotationSelection = useCallback((item: SelectionRef): LocateResult => {
    if (item.origin.kind === "graph" && item.target.kind === "graphObjects") {
      const uid = item.target.nodeUids[0];
      if (uid && server.topology?.nodes[uid]) { interaction.selectNode(uid); return "exact"; }
      return "snapshotOnly";
    }
    if (item.origin.kind === "asset") {
      const m = item.origin.uri.match(/^mount:\/\/([^/]+)\/(.+)$/);
      if (m) {
        const [, alias, rel] = m;
        const fileName = rel!.split("/").pop() ?? rel!;
        const lower = fileName.toLowerCase();
        const kind = /\.(png|jpe?g|webp|gif|svg)$/i.test(lower) ? "image" : /\.(excalidraw|excalidraw\.md)$/i.test(lower) ? "excalidraw" : /\.(pptx|docx|xlsx|csv|tsv|pdf)$/i.test(lower) ? "office" : "code";
        setEditorRequest({ nonce: Date.now(), kind, title: fileName, alias: alias!, relativePath: rel!, uri: item.origin.uri });
        setEditorMounted(true); setEditorOpen(true);
        return "exact";
      }
    }
    return "snapshotOnly";
  }, [server.topology?.nodes]);

  const openInFactory = useCallback((prefabId: string) => { setFactoryPrefabId(prefabId); setInspectorOpen(false); interaction.setSection("studio", "prefabs"); }, []);
  const placePrefabOnCanvas = useCallback((prefab: Prefab) => { setPendingPlacePrefabId(prefab.id); interaction.setSection("studio", "canvas"); }, []);
  const handleCanvasRefreshLight = useStableCallback(() => { const id = serverTruth.getSnapshot().activeGraphId; return id ? daemon.refreshTopologyLight(id) : daemon.refresh(); });
  const handleCanvasDraftDirty = useStableCallback(() => setHasDraftChanges(true));
  const handleCanvasGraphChange = useStableCallback((id: string) => void ws.changeGraph(id));
  const handleCanvasBranchChange = useStableCallback((id: string) => void ws.changeBranch(id));
  const handleCanvasConsumePendingPrefab = useStableCallback(() => setPendingPlacePrefabId(null));
  const handleCanvasResumeRun = useStableCallback((runId?: string) => void runs.resumeActiveRun(runId));
  const handleCanvasStopRun = useStableCallback(() => void runs.stopActiveRun());
  const handleCanvasOpenEditor = useStableCallback((nodeUid?: string) => openEditorForNode(nodeUid));
  const handleCanvasAnnotateImage = useStableCallback(({ nodeUid, imageUrl, title }: { nodeUid: string; imageUrl: string; title: string }) => {
    const baseName = title.replace(/\.[^.]+$/, "");
    const suffix = localeRef.current === "en-US" ? "annotated" : "标注";
    openEditorFile({ kind: "excalidraw", title: `${baseName}-${suffix}.excalidraw`, alias: "workspace", relativePath: `boards/${baseName}-${suffix}.excalidraw`, readonly: false, content: "", nodeUid, seedImageUrl: imageUrl, seedImageName: title });
  });
  const openModelSettingsFromAssistant = useStableCallback(() => {
    closeRightDock(); tabs.openKindTab("settings");
    window.setTimeout(() => window.dispatchEvent(new CustomEvent("calcite:settings-tab", { detail: { tab: "models" } })), 60);
  });
  const openPluginsSettings = useStableCallback(() => {
    closeRightDock(); tabs.openKindTab("settings");
    window.setTimeout(() => window.dispatchEvent(new CustomEvent("calcite:settings-tab", { detail: { tab: "plugins" } })), 60);
  });
  const ideFusion = useIdeHostFusion({
    locale, booting: daemon.booting, server, activeTopology: runs.activeTopology, transport: daemon.transport,
    onOpenGraphTab: tabs.openGraphInTab, onOpenInspector: openInspector, onOpenAssistant: openAssistant,
    onTopologyApplied: ws.handleTopologyApplied, onRefreshLight: handleCanvasRefreshLight,
  });

  const ensureActiveCanvasTab = useStableCallback(() => {
    if (server.activeGraphId) tabs.openGraphInTab(server.activeGraphId);
    else interaction.setSection("studio", "canvas");
  });

  const openTabIds = useMemo(() => tabs.tabState.tabs.map((t) => t.id), [tabs.tabState.tabs]);

  const dockShell = useWorkbenchDockShell({
    locale, booting: daemon.booting, workspaceKey: project.activeProjectId || project.activeWorkspaceDir || "default",
    server, activeTopology: runs.activeTopology, transport: daemon.transport, authToken: daemon.authToken,
    openTabIds, activeTabId: tabs.tabState.activeTabId,
    initialTopLevelDock: tabs.persistedTopLevelDock, sessionRevision: tabs.sessionRevision, onTopLevelDockChange: tabs.setPersistedTopLevelDock,
    onRefreshLight: handleCanvasRefreshLight, onTopologyApplied: ws.handleTopologyApplied, onActivateTab: tabs.activateWorkbenchTab,
    onOpenFileEditorTab: tabs.openFileEditorTab, onOpenDiffEditorTab: tabs.openDiffEditorTab, onOpenCustomAppTab: tabs.openCustomAppTab,
    onOpenAssistant: openAssistant, onSelectLeftBookmark: tabs.setLeftSidebarBookmark, onToggleLeftSidebar: tabs.toggleLeftSidebar,
    onOpenConsoleTab: tabs.openConsole, onToggleConsoleTab: toggleConsoleTab, onCollapseConsole: tabs.collapseConsole,
    onOpenKindTab: tabs.openKindTab, onOpenGraphTab: tabs.openGraphInTab, onOpenSettingsTab: (subtab) => tabs.openKindTab("settings", subtab),
    editorDocs: tabs.editorDocs.state.docs, onSetEditorDocDirty: tabs.editorDocs.setDirty, onToggleEditorDocSplit: tabs.editorDocs.toggleSplit,
  });

  const renderIdeConsoleTab = (tab: IdeConsoleTab) => (
    <Suspense fallback={null}>
      {tab === "terminal" ? (
        <BottomDockTerminalPane transport={daemon.transport} onNotify={(msg, tone) => interaction.notify(msg, tone ?? "info")} onOpenInPage={() => tabs.openKindTab("terminal")} />
      ) : (
        <BottomDockProblemsPane
          problems={dockShell.ideProblems} diagnostics={server.diagnostics}
          onLocateNode={(nodeUid) => { ensureActiveCanvasTab(); interaction.selectNode(nodeUid); openInspector(nodeUid, "config"); }}
          onOpenFileAtLine={(filePath, line) => dockShell.openCodeFile(filePath, { line })}
          onRefresh={() => void daemon.refresh()}
        />
      )}
    </Suspense>
  );

  useEffect(() => {
    const onOpenArtifact = () => tabs.openConsole("artifacts");
    const onForceOpenBlackboard = () => tabs.openConsole("vars");
    const onAssistantPrompt = (ev: Event) => {
      const prompt = (ev as CustomEvent<AssistantPromptEventDetail>).detail?.prompt;
      if (prompt) openAssistant(prompt);
    };
    const onOpenWorkspaceFile = (ev: Event) => {
      const detail = (ev as CustomEvent<OpenWorkspaceFileEventDetail>).detail;
      if (!detail?.path) return;
      if (detail.diff) dockShell.openDiffFile(detail.path, Boolean(detail.staged));
      else dockShell.openCodeFile(detail.path, detail.line ? { line: detail.line } : undefined);
    };
    window.addEventListener(OPEN_ARTIFACT_FROM_UI_EVENT, onOpenArtifact);
    window.addEventListener("calcite:force-open-blackboard", onForceOpenBlackboard);
    window.addEventListener(CALCITE_ASSISTANT_PROMPT_EVENT, onAssistantPrompt);
    window.addEventListener(CALCITE_OPEN_WORKSPACE_FILE_EVENT, onOpenWorkspaceFile);
    return () => {
      window.removeEventListener(OPEN_ARTIFACT_FROM_UI_EVENT, onOpenArtifact);
      window.removeEventListener("calcite:force-open-blackboard", onForceOpenBlackboard);
      window.removeEventListener(CALCITE_ASSISTANT_PROMPT_EVENT, onAssistantPrompt);
      window.removeEventListener(CALCITE_OPEN_WORKSPACE_FILE_EVENT, onOpenWorkspaceFile);
    };
  }, [dockShell, openAssistant, tabs.openConsole]);

  const canvasPrefabs = useMemo(() => Object.values(server.prefabs), [server.prefabs]);
  const canvasServer = useMemo<CanvasServerView>(() => ({
    activeBranchId: server.activeBranchId, activeRunView: server.activeRunView, slotMetaMap: server.slotMetaMap, pendingGates: server.pendingGates,
    pausingState: server.pausingState, runEvents: server.runEvents, runEventsRunId: server.runEventsRunId, prefabs: server.prefabs,
    connection: server.connection, mediaRevision: server.mediaRevision, providers: server.providers, models: server.models, modelDefaults: server.modelDefaults,
    blackboard: server.blackboard, workspaceGraphs: server.workspaceGraphs, liveCommanderStates: server.liveCommanderStates,
  }), [server.activeBranchId, server.activeRunView, server.slotMetaMap, server.pendingGates, server.pausingState, server.runEvents, server.runEventsRunId, server.prefabs, server.connection, server.mediaRevision, server.providers, server.models, server.modelDefaults, server.blackboard, server.workspaceGraphs, server.liveCommanderStates]);

  const selectedNode = runs.activeTopology && interactionState.selectedNodeUid ? runs.activeTopology.nodes[interactionState.selectedNodeUid] : undefined;
  const inspNode = runs.activeTopology && inspectorNodeUid ? (runs.activeTopology.nodes[inspectorNodeUid] ?? null) : null;
  const inspEdge = runs.activeTopology && inspectorEdgeId ? (runs.activeTopology.edges[inspectorEdgeId] ?? null) : null;
  const inspectorVisible = !assistantOpen && !governanceOpen && !assistantContextOpen && inspectorOpen && Boolean(inspNode);
  const edgeInspectorVisible = !assistantOpen && !governanceOpen && !assistantContextOpen && inspectorOpen && !inspNode && Boolean(inspEdge);
  const anyInspectorVisible = inspectorVisible || edgeInspectorVisible;
  const rightDockOpen = showAssistantDock && (assistantOpen || governanceOpen || assistantContextOpen);
  const rightDockMode: RightDockMode = governanceOpen ? "governance" : assistantContextOpen ? "context" : "assistant";
  const rightPanelVisible = rightDockOpen || anyInspectorVisible;
  const governancePanelDomain = useMemo(() => governanceDomainForCanvas(server.activeGraphId ?? server.topology?.id ?? null, server.activeBranchId), [server.activeGraphId, server.activeBranchId, server.topology?.id]);
  const governanceOverlayOn = governanceOverlayPinned || governanceOverlayVisible({ panelOpen: governanceOpen, chamberPath: runs.chamberPath, hasActiveGovernanceOrders: server.governanceActiveCount > 0 });
  const totalCost = server.activeRunView?.costSummary.totalUsd ?? 0;
  const activeProject = activeProjectOf(project);
  const activeBranchName = server.branches.find((b) => b.id === server.activeBranchId)?.name || server.activeBranchId || "main";
  const activeTabKind = tabs.tabState.tabs.find((t) => t.id === tabs.tabState.activeTabId)?.kind ?? null;
  const canvasRunning = server.activeRunView?.status === "running" || server.activeRunView?.status === "waiting";
  const activeGraphTitle = server.workspaceGraphs.find((g) => g.graphId === server.activeGraphId)?.name ?? server.topology?.name ?? null;
  const activeEditorTitleDoc = tabs.editorDocs.state.docs.find((d) => d.id === tabs.editorDocs.state.activeDocId) ?? tabs.editorDocs.state.docs[0] ?? null;
  const anyEditorDirty = tabs.editorDocs.state.docs.some((d) => Boolean(d.dirty));
  useEffect(() => {
    if (typeof document === "undefined") return;
    document.title = formatWorkbenchWindowTitle({ locale, projectName: activeProject?.name, activeTabKind, activeEditorDoc: activeEditorTitleDoc, activeGraphTitle, canvasHasDraftChanges: hasDraftChanges, anyEditorDirty });
  }, [activeProject?.name, activeTabKind, activeEditorTitleDoc?.title, activeEditorTitleDoc?.dirty, activeGraphTitle, hasDraftChanges, anyEditorDirty, locale]);

  const pageProps = {
    transport: daemon.transport, server, interactionStore: interaction, onRefresh: daemon.refresh, onRefreshGraphs: daemon.refreshGraphs,
    onGraphChange: handleCanvasGraphChange, onGraphDeleted: ws.handleGraphDeleted, onBranchChange: handleCanvasBranchChange,
    onSaveSnapshot: handleCanvasSaveSnapshot, hasDraftChanges, savingSnapshot, onSubpage: (sub: string) => interaction.setSubpage(sub),
    onRunStarted: runs.onRunStarted, onResumeRun: async (runId: string) => { await runs.resumeActiveRun(runId); interaction.setSection("studio", "canvas"); },
    project, onOpenProject: modals.openProjectModal, onOpenGuide: () => modals.setGuideOpen(true),
  };

  const renderRunRoomConsoleTab = (
    tab: RunRoomConsoleTab,
    ctx: {
      preferredRunId?: string;
      compareRunPair?: { runIdA: string; runIdB: string; nonce: number };
      onOpenArtifactsForRun: (runId: string) => void;
      onCompareRuns: (runIdA: string, runIdB: string) => void;
    },
  ) => {
    const view = tab === "history"
      ? <RunHistory {...pageProps} embedded onOpenArtifactsForRun={ctx.onOpenArtifactsForRun} onCompareRuns={ctx.onCompareRuns} />
      : tab === "artifacts" ? <Artifacts {...pageProps} embedded preferredRunId={ctx.preferredRunId} />
      : tab === "diff"
        ? <RunAndBranchCompare {...pageProps} embedded preferredRunIdA={ctx.compareRunPair?.runIdA} preferredRunIdB={ctx.compareRunPair?.runIdB} compareRequestNonce={ctx.compareRunPair?.nonce} />
      : <Supervise {...pageProps} embedded />;
    return <Suspense fallback={null}>{view}</Suspense>;
  };

  const mainContentNode = (
    <ErrorBoundary scope="pane" resetKey={`${tabs.tabState.activeTabId ?? "empty"}:${interactionState.section}:${interactionState.subpage}`}>
      <Suspense fallback={<div className="boot-screen"><span className="crystal-loader" /></div>}>
        <WorkbenchMainContent
          locale={locale} booting={daemon.booting} server={server} scopedServer={runs.scopedServer}
          activeTopology={runs.activeTopology} canvasPrefabs={canvasPrefabs} canvasServer={canvasServer}
          canvasMode={interactionState.section === "run" ? "run" : "studio"} canvasActiveRunStatus={server.activeRunView?.status ?? null}
          displayedRunView={runs.displayedRunView} timeTravelView={runs.timeTravelView} timeTravelSeq={runs.timeTravelSeq}
          onTimeTravelViewChange={runs.handleTimeTravelViewChange} onTimeTravelSeqChange={runs.handleTimeTravelSeqChange}
          onReplayFromStep={(nodeUid, seq) => void runs.replayFromTimeTravelStep(nodeUid, seq)}
          dismissedBannerRunId={dismissedBannerRunId} setDismissedBannerRunId={setDismissedBannerRunId}
          section={interactionState.section} subpage={interactionState.subpage} selectedNodeUid={interactionState.selectedNodeUid}
          inspNode={inspNode} inspEdge={inspEdge} selectedNode={selectedNode} inspectorVisible={anyInspectorVisible} rightDockOpen={rightDockOpen}
          rightPanelVisible={rightPanelVisible} rightDrawerResizing={modals.rightDrawerResizing} setRightDrawerResizing={modals.setRightDrawerResizing}
          panelSizes={modals.panelSizes} updatePanelSize={modals.updatePanelSize} transport={daemon.transport}
          authToken={daemon.authToken} mediaTicket={daemon.mediaTicket} project={project} tabState={tabs.tabState} pageProps={pageProps}
          hasDraftChanges={hasDraftChanges} savingSnapshot={savingSnapshot} chamberPath={runs.chamberPath} setChamberPath={runs.setChamberPath}
          chamberRunView={runs.chamberRunView} chamberSlotMetaMap={runs.chamberSlotMetaMap} activeChamberGraphId={runs.activeChamberGraphId}
          chamberOutputPinSinkUids={runs.chamberOutputPinSinkUids} pendingPlacePrefabId={pendingPlacePrefabId}
          factoryPrefabId={factoryPrefabId} setFactoryPrefabId={setFactoryPrefabId} dataKnowledgeSubtab={tabs.dataKnowledgeSubtab}
          triggersHubFocus={tabs.triggersHubFocus} focusedSpecialistAppId={tabs.focusedSpecialistAppId} browserInitialUrl={browserInitialUrl}
          editorRequest={editorRequest} editorExternal={editorExternal} annotationDraft={annotationDraft} annotationScope={annotationScope}
          annotationScopeUnbound={isUnboundScope(annotationScope)} annotationController={annotationController}
          governanceOverlayOn={governanceOverlayOn} onRefresh={daemon.refresh} onRefreshLight={handleCanvasRefreshLight}
          onTopologyApplied={ws.handleTopologyApplied} onDraftDirty={handleCanvasDraftDirty} onGraphChange={handleCanvasGraphChange}
          onBranchChange={handleCanvasBranchChange} onOpenAssistant={openAssistant} onOpenInspector={openInspector}
          onOpenEdgeInspector={openEdgeInspector} onToggleGovernanceOverlay={() => setGovernanceOverlayPinned((v) => !v)}
          onCloseInspector={() => { setInspectorOpen(false); setInspectorEdgeId(null); }} onOpenInFactory={openInFactory} onPlacePrefabOnCanvas={placePrefabOnCanvas}
          onConsumePendingPlacePrefab={handleCanvasConsumePendingPrefab} onResumeRun={handleCanvasResumeRun} onStopRun={handleCanvasStopRun}
          onRetryFromNode={(uid) => void runs.retryFromNode(uid)} onSaveSnapshot={handleCanvasSaveSnapshot}
          onOpenEditor={handleCanvasOpenEditor} onAnnotateNodeImage={handleCanvasAnnotateImage} onAnswerGate={runs.answerGate}
          onToggleConsole={tabs.openConsole} onStartChamberTestRun={runs.startChamberTestRun} onStopChamberTestRun={runs.stopChamberTestRun}
          onClearChamberTestArchive={runs.clearChamberTestArchive} onUndoTopology={ws.undoTopology} onRedoTopology={ws.redoTopology}
          onOpenSettingsTab={(tab) => tabs.openKindTab("settings", tab)} onOpenBrowserDock={() => setBrowserOpen(true)} onCreateTemplate={ws.createTemplate}
          onOpenGraphTab={tabs.openGraphInTab} onOpenKindTab={tabs.openKindTab} onCloseTab={tabs.closeWorkbenchTab}
          onLocateCanvasTrigger={tabs.locateCanvasTrigger} onSetAssistantOpen={setAssistantOpen}
          onAddAnnotationSelection={handleAddAnnotationSelection} onCreateWebSourceNode={ws.handleCreateWebSourceNode}
          onPlaceSpecialistCard={ws.handlePlaceSpecialistCard} onConnectLive={daemon.connectLive} onModelsSynced={handleModelsSynced}
          topLevelDock={dockShell.topLevelDock} splitActive={dockShell.splitActive}
          onFocusDockPane={dockShell.focusDockPane} onRemoveDockPane={dockShell.removeDockPane} onMergeDockToSingle={dockShell.mergeDockToSingle}
          workspaceIdeClient={dockShell.client} workspaceEditorConfig={dockShell.workspaceConfig?.editor}
          onOpenFileTab={(path, openOpts) => dockShell.openCodeFile(path, openOpts)} onOpenDiffTab={(path, staged) => dockShell.openDiffFile(path, staged)}
          onOpenQuickOpen={() => dockShell.setQuickOpenOpen(true)} onOpenResourcesSidebar={dockShell.openResourcesSidebar} onOpenSearchSidebar={dockShell.openSearchSidebar}
          onEditorFileSaved={dockShell.handleFileSaved} editorDocs={tabs.editorDocs}
          onStageDiff={dockShell.handleStageDiff} onUnstageDiff={dockShell.handleUnstageDiff} onDiscardDiff={dockShell.handleDiscardDiff}
          onSendSelectionToAssistant={dockShell.handleSendSelectionToAssistant} onInsertFileToCanvas={dockShell.handleInsertFileToCanvas}
          onOpenCustomApp={dockShell.openCustomApp} onOpenCustomAppResource={(uri) => dockShell.openCodeFile(uri)}
        />
      </Suspense>
    </ErrorBoundary>
  );

  const bottomConsoleProps = {
    server: runs.scopedServer, topology: runs.activeTopology ?? server.topology, transport: daemon.transport,
    interactionStore: interaction, onRefresh: daemon.refresh, openTab: tabs.consoleTab, openNonce: tabs.consoleNonce,
    toggleNonce: tabs.consoleToggleNonce, toggleTab: consoleToggleTab, toggleTabNonce: consoleToggleTabNonce, collapseNonce: tabs.consoleCollapseNonce, activeProjectId: project.activeProjectId, activeProjectName: activeProject?.name,
    activeBranchName, activeCanvasGraphId: server.activeGraphId, isCanvasRoute: tabs.isCanvasRoute,
    activeRunStatus: server.activeRunView?.status ?? null,
    onQuickRun: () => void runs.startRun("full"),
    onResumeRun: () => void runs.resumeActiveRun(),
    onStopRun: () => void runs.stopActiveRun(),
    onJumpToGraph: tabs.openGraphInTab, desktopControlEnabled: ws.desktopControlEnabled,
    desktopEmergencyStopped: ws.desktopEmergencyStopped, onOpenDesktop: () => tabs.openKindTab("desktop"),
    chamberPath: runs.chamberPath, chamberGraphId: runs.activeChamberGraphId, bodyHeight: modals.panelSizes.bottomConsoleHeight,
    onResizeHeight: (h: number) => modals.updatePanelSize({ bottomConsoleHeight: h }),
    onResetHeight: () => modals.updatePanelSize({ bottomConsoleHeight: DEFAULT_PANEL_SIZES.bottomConsoleHeight }),
    timeTravelSeq: runs.timeTravelSeq, timeTravelView: runs.timeTravelView, timeTravelNodeUid: runs.timeTravelNodeUid,
    onExitTimeTravel: runs.exitTimeTravel,
    onReplayFromStep: (nodeUid: string | null, seq: number) => void runs.replayFromTimeTravelStep(nodeUid, seq),
    renderIdeTab: renderIdeConsoleTab,
    ideProblemsCount: dockShell.totalProblemsCount,
  };

  const globalModalsNode = (
    <GlobalModalsHost
      locale={locale} transport={daemon.transport} server={server} activeTopology={runs.activeTopology} selectedNode={selectedNode}
      project={project} authToken={daemon.authToken} mediaTicket={daemon.mediaTicket} hasDraftChanges={hasDraftChanges}
      savingSnapshot={savingSnapshot} snapshotModalOpen={snapshotModalOpen} setSnapshotModalOpen={setSnapshotModalOpen}
      saveSnapshot={ws.saveSnapshot} onRefresh={daemon.refresh} onGraphChange={handleCanvasGraphChange} onConnect={daemon.connectLive}
      onRunStarted={runs.onRunStarted} guideOpen={modals.guideOpen} setGuideOpen={modals.setGuideOpen}
      activeTabKind={activeTabKind} openProjectModal={modals.openProjectModal} createTemplate={ws.createTemplate}
      onOpenCanvas={() => { const gid = serverTruth.getSnapshot().activeGraphId; if (gid) tabs.openGraphInTab(gid); else interaction.setSection("studio", "canvas"); }}
      onOpenVersions={() => tabs.openVersionsTab()} onOpenFactory={() => tabs.openKindTab("factory")}
      onOpenMissions={() => tabs.openKindTab("missions")} onOpenTriggers={() => tabs.openTriggersTab()} onOpenConsole={tabs.openConsole}
      onOpenSettings={() => tabs.openKindTab("settings")}
      projectModalOpen={modals.projectModalOpen} projectModalTab={modals.projectModalTab} setProjectModalOpen={modals.setProjectModalOpen}
      reloadProjectWorkspace={ws.reloadProjectWorkspace} refreshProjectListOnly={ws.refreshProjectListOnly}
      modelNotice={daemon.modelNotice} setModelNotice={daemon.setModelNotice} isCanvasRoute={tabs.isCanvasRoute}
      isComponentsRoute={tabs.isComponentsRoute} editorMounted={editorMounted} editorOpen={editorOpen} setEditorOpen={setEditorOpen}
      editorRequest={editorRequest} editorExternal={editorExternal} annotationDraft={annotationDraft} annotationScope={annotationScope}
      annotationScopeUnbound={isUnboundScope(annotationScope)} annotationController={annotationController}
      onAddAnnotationSelection={handleAddAnnotationSelection} onOpenAssistantFromEditor={() => { setEditorOpen(false); setAssistantOpen(true); }}
      terminalMounted={terminalMounted} terminalOpen={terminalOpen} setTerminalOpen={setTerminalOpen}
      openBuiltinComponentPage={tabs.openBuiltinComponentPage} collabTableOpen={collabTableOpen} setCollabTableOpen={setCollabTableOpen}
    />
  );

  if (ideFusion.ideHostActive && ideFusion.embedMode !== "full") {
    return (
      <>
        <IdeEmbedFrame
          embedMode={ideFusion.embedMode}
          locale={locale}
          booting={daemon.booting}
          server={server}
          transport={daemon.transport}
          projectName={activeProject?.name}
          activeGraphName={activeGraphTitle}
          activeBranchName={activeBranchName}
          readinessOk={ideFusion.readinessOk}
          blockingCount={ideFusion.blockingCount}
          assistantPrefill={assistantPrefill}
          onPrefillConsumed={() => setAssistantPrefill(undefined)}
          assistantRequestedThreadId={assistantRequestedThreadId}
          onRequestedThreadConsumed={() => setAssistantRequestedThreadId(null)}
          onThreadChange={setAssistantThreadId}
          annotationController={annotationController}
          annotationScope={annotationScope}
          onRevealSelection={handleRevealAnnotationSelection}
          onOpenModelSettings={openModelSettingsFromAssistant}
          onOpenPlugins={openPluginsSettings}
          onOpenGraphTab={tabs.openGraphInTab}
          onOpenAssistant={openAssistant}
          onRefresh={daemon.refresh}
          canvasWorkspace={mainContentNode}
          bottomConsole={!daemon.booting && server.connection.connected ? <BottomConsole {...bottomConsoleProps} renderRunRoomTab={renderRunRoomConsoleTab} /> : null}
          globalModals={globalModalsNode}
        />
        <PrefabDragThumbnailOverlay />
      </>
    );
  }

  return (
    <>
      <Shell
        server={server} interaction={interactionState} mode={daemon.transport.mode} totalCost={totalCost}
        assistantOpen={assistantOpen} showAssistantDock={showAssistantDock} governanceOpen={governanceOpen} assistantContextOpen={rightDockOpen && rightDockMode === "context"} governancePendingCount={server.governancePendingCount} running={canvasRunning}
        project={activeProject ? { name: activeProject.name, path: activeProject.path } : null}
        onOpenProject={() => modals.openProjectModal("workspace")} onOpenGuide={() => modals.setGuideOpen(true)}
        onOpenEditor={() => tabs.openKindTab("editor")} onSection={(section) => interaction.setSection(section)}
        onSubpage={(sub) => interaction.setSubpage(sub)}
        onOpenConnect={() => interaction.openModal("connect")} onOpenNewGraph={() => interaction.openModal("new-graph")}
        onToggleAssistant={toggleAssistant}
        onOpenBuiltinComponent={tabs.openBuiltinComponentPage} onOpenBuiltinSettings={() => tabs.openKindTab("settings", "components")}
        onToggleBrowser={() => setBrowserOpen((prev) => !prev)} browserBusy={browserBusy}
        onToggleTerminal={() => setTerminalOpen((v) => !v)}
        onToggleCollabTable={() => setCollabTableOpen((v) => !v)}
        onOpenEnvironmentMonitor={() => tabs.openKindTab("desktop")} desktopControlEnabled={ws.desktopControlEnabled}
        desktopEmergencyStopped={ws.desktopEmergencyStopped} onDesktopEmergencyStop={() => void ws.handleDesktopEmergencyStop()}
        onDesktopResetStop={() => void ws.handleDesktopResetStop()} onUpdateToken={daemon.hotReconnect} onReconnect={daemon.retryConnection}
        sidebarOpen={tabs.leftSidebarOpen} onToggleSidebar={() => tabs.toggleLeftSidebar()}
        onOpenSettings={() => tabs.openKindTab("settings")}
        onOpenCommandPalette={() => {
          if (tabs.isCanvasRoute && server.activeGraphId) {
            window.setTimeout(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true })), 20);
          } else {
            dockShell.setQuickOpenOpen(true);
          }
        }}
        onOpenShortcuts={() => { if (server.activeGraphId) tabs.openGraphInTab(server.activeGraphId); window.setTimeout(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true })), 20); }}
        tabBar={(
          <WorkbenchTabBar
            tabs={tabs.tabState.tabs} activeTabId={tabs.tabState.activeTabId}
            projectName={activeProject?.name}
            graphs={server.workspaceGraphs.map((g) => ({ graphId: g.graphId, name: g.name }))}
            onSelectTab={tabs.activateWorkbenchTab} onCloseTab={tabs.closeWorkbenchTab} onCloseOtherTabs={tabs.closeOtherWorkbenchTabs}
            onCloseTabsToRight={tabs.closeRightWorkbenchTabs} onCloseAllTabs={tabs.closeAllWorkbenchTabs}
            onOpenGraphTab={tabs.openGraphInTab} onNewGraph={() => interaction.openModal("new-graph")} onOpenKindTab={(kind) => tabs.openKindTab(kind)}
            dockedTabIds={dockShell.dockedTabIds} splitActive={dockShell.splitActive}
            onTabDragChange={dockShell.handleTabDragChange} onSplitTab={dockShell.splitTab} onMergeSplit={dockShell.mergeDockToSingle}
          />
        )}
      >
        <div
          className={`app-main-shell ${tabs.leftSidebarOpen ? "left-sidebar-open" : ""} ${rightDockOpen ? "ai-drawer-open" : ""} ${browserOpen ? "browser-dock-open" : ""} ${modals.guideOpen ? "suppress-background-onboarding" : ""}`}
          data-quick-start-open={modals.guideOpen ? "true" : undefined}
          style={{
            display: "flex",
            height: "100%",
            width: "100%",
            minWidth: 0,
            minHeight: 0,
            position: "relative",
            overflow: "clip",
            "--left-sidebar-offset": `${tabs.leftSidebarOpen ? modals.panelSizes.leftDrawerWidth : 0}px`,
          } as CSSProperties}
        >
          {!daemon.booting && server.connection.connected && (
            <LeftWorkspaceSidebar
              open={tabs.leftSidebarOpen} activeBookmark={tabs.leftSidebarBookmark} width={modals.panelSizes.leftDrawerWidth}
              server={server} transport={daemon.transport} interactionStore={interaction}
              project={activeProject ? { name: activeProject.name, path: activeProject.path } : null}
              refreshKey={project.activeProjectId || project.activeWorkspaceDir} hasDraftChanges={hasDraftChanges}
              settingsActive={interactionState.section === "settings"} tabs={tabs.tabState.tabs} activeTabId={tabs.tabState.activeTabId}
              onSelectBookmark={tabs.setLeftSidebarBookmark} onToggleOpen={tabs.toggleLeftSidebar}
              onResizeWidth={(w) => modals.updatePanelSize({ leftDrawerWidth: w })}
              onResetWidth={() => modals.updatePanelSize({ leftDrawerWidth: DEFAULT_PANEL_SIZES.leftDrawerWidth })}
              onOpenProject={() => modals.openProjectModal("workspace")} onOpenGraphTab={tabs.openGraphInTab}
              onNewGraph={() => interaction.openModal("new-graph")} onBranchChange={handleCanvasBranchChange}
              onOpenVersionsTab={tabs.openVersionsTab}
              onOpenVersionsForGraph={(graphId: string) => {
                if (graphId === server.activeGraphId) tabs.openVersionsTab();
                else void ws.changeGraph(graphId).then(() => tabs.openVersionsTab());
              }}
              onOpenHistory={() => tabs.openConsole("history")}
              onOpenFactoryTab={() => tabs.openKindTab("factory")}
              onOpenInFactory={openInFactory}
              onOpenKnowledgeTab={() => tabs.openKindTab("data-knowledge", "library")} onOpenBuiltinTab={(tab) => tabs.openKindTab(tab)}
              onOpenSettingsTab={(subtab) => tabs.openKindTab("settings", subtab)} onOpenFile={openEditorFile}
              onLocateNode={(nodeUid) => { if (server.activeGraphId) tabs.openGraphInTab(server.activeGraphId); interaction.selectNode(nodeUid); }}
              onLocateCanvasTrigger={tabs.locateCanvasTrigger} onOpenTriggersHub={tabs.openTriggersTab}
              onOpenMissionsTab={() => tabs.openKindTab("missions")}
              governancePendingCount={server.governancePendingCount}
              workspaceIdeClient={dockShell.client} gitChangedCount={dockShell.gitChangedCount}
              gitRefreshNonce={dockShell.gitRefreshNonce} searchFocusNonce={dockShell.searchFocusNonce}
              editorDocCount={tabs.editorDocs.state.docs.length} editorHasDirty={tabs.editorDocs.state.docs.some((d) => Boolean(d.dirty))}
              onGitChangedCountChange={dockShell.setGitChangedCount}
              onOpenWorkspaceFile={(path, line) => dockShell.openCodeFile(path, { line })}
              onOpenWorkspaceDiff={(path, staged) => dockShell.openDiffFile(path, staged)}
              onWorkspaceFilesReplaced={() => { editorBufferStore.notifyFilesChanged(); dockShell.handleFileSaved(""); }}
            />
          )}
          <div className="app-center-workspace">
            <div className="app-main-content" style={{ flex: 1, minWidth: 0, minHeight: 0, overflow: tabs.isCanvasRoute || tabs.isFactoryRoute || tabs.isComponentsRoute || dockShell.splitActive ? "hidden" : "auto", position: "relative" }}>
              <PillarErrorBoundary pillarId="main-stage" pillarLabel={locale === "en-US" ? "Main Stage" : "主工作台"} resetKey={`${tabs.tabState.activeTabId ?? ""}:${interactionState.section}:${interactionState.subpage}`}>{mainContentNode}</PillarErrorBoundary>
              {dockShell.draggingTab && (
                <Suspense fallback={null}>
                  <TopbarTabDropOverlay draggingTabId={dockShell.draggingTab.id} draggingTabTitle={dockShell.draggingTab.title} onDropTab={dockShell.handleDropTabOnZone} onCancel={() => dockShell.handleTabDragChange(null)} />
                </Suspense>
              )}
            </div>
            {!daemon.booting && server.connection.connected && <BottomConsole {...bottomConsoleProps} renderRunRoomTab={renderRunRoomConsoleTab} />}
          </div>
          <WorkbenchRightDock
            locale={locale} server={server} transport={daemon.transport} authToken={daemon.authToken} projectName={activeProject?.name} browserMounted={browserMounted} browserOpen={browserOpen}
            browserInitialUrl={browserInitialUrl} isComponentsRoute={tabs.isComponentsRoute} isBrowserInlineActive={activeTabKind === "browser" || (dockShell.splitActive && dockShell.dockedTabIds.includes("browser"))} pushLayout={!tabs.isCanvasRoute} onCloseBrowser={() => setBrowserOpen(false)}
            onCreateWebSourceNode={ws.handleCreateWebSourceNode} onOpenBrowserSettings={() => tabs.openKindTab("settings", "components")}
            governanceOpen={governanceOpen} rightDockOpen={rightDockOpen} rightDockMode={rightDockMode}
            rightDrawerResizing={modals.rightDrawerResizing} setRightDrawerResizing={modals.setRightDrawerResizing}
            panelSizes={modals.panelSizes} updatePanelSize={modals.updatePanelSize} assistantMounted={assistantMounted}
            assistantPrefill={assistantPrefill} onPrefillConsumed={() => setAssistantPrefill(undefined)}
            assistantRequestedThreadId={assistantRequestedThreadId} onRequestedThreadConsumed={() => setAssistantRequestedThreadId(null)}
            assistantThreadId={assistantThreadId} onThreadChange={setAssistantThreadId} annotationController={annotationController}
            annotationScope={annotationScope} onRevealSelection={handleRevealAnnotationSelection} onSwitchDockMode={switchRightDockMode}
            onOpenModelSettings={openModelSettingsFromAssistant} onOpenAssistant={openAssistant} onCloseRightDock={closeRightDock}
            governancePanelDomain={governancePanelDomain} governanceRefreshSignal={daemon.governanceRefreshSignal}
            governancePendingCount={server.governancePendingCount} onRefresh={daemon.refresh} onTopologyApplied={ws.handleTopologyApplied}
            onOpenMissionRoom={() => tabs.openKindTab("missions")}
            onOpenWorkspaceFile={(relPath, line) => dockShell.openCodeFile(relPath, { line })}
            onOpenWorkspaceDiff={(relPath, staged) => dockShell.openDiffFile(relPath, Boolean(staged))}
            onLocateNode={(nodeUid) => { if (server.activeGraphId) tabs.openGraphInTab(server.activeGraphId); interaction.selectNode(nodeUid); }}
          />
        </div>
      </Shell>
      {globalModalsNode}
      {editorCloseConfirm.dialog}
      {dockShell.quickOpenOpen && (() => {
        const activeQuickOpenDoc = tabs.editorDocs.state.docs.find((d) => d.id === tabs.editorDocs.state.activeDocId) ?? tabs.editorDocs.state.docs[0];
        const activeQuickOpenPath = activeQuickOpenDoc?.relPath || activeQuickOpenDoc?.path;
        return (
          <Suspense fallback={null}>
            <UnifiedQuickOpenModal
              open={dockShell.quickOpenOpen} initialMode={dockShell.quickOpenMode} client={dockShell.client} activeFilePath={activeQuickOpenPath} activeMountAlias={activeQuickOpenDoc?.mountAlias} topology={runs.activeTopology ?? server.topology} graphs={server.workspaceGraphs} apps={dockShell.discoveredApps} commands={dockShell.ideCommands} recentFilePaths={dockShell.recentFilePaths}
              onSelectFile={(path, line) => dockShell.openCodeFile(path, { ...(line ? { line } : {}), ...(activeQuickOpenDoc?.mountAlias && path === activeQuickOpenDoc.relPath ? { mountAlias: activeQuickOpenDoc.mountAlias } : {}) })} onSplitSelectFile={(path, line) => dockShell.openCodeFileInSplit(path, { ...(line ? { line } : {}), ...(activeQuickOpenDoc?.mountAlias && path === activeQuickOpenDoc.relPath ? { mountAlias: activeQuickOpenDoc.mountAlias } : {}) })} onSelectGraph={(graphId) => tabs.openGraphInTab(graphId)} onSplitSelectGraph={(graphId) => dockShell.openGraphInSplit(graphId)} onSelectNode={() => ensureActiveCanvasTab()} onSelectApp={(app) => dockShell.openCustomApp({ id: app.appId, name: app.name, entryUiPath: app.uiEntry })} onApplyDockPreset={dockShell.applyDockPreset} onClose={() => dockShell.setQuickOpenOpen(false)}
            />
          </Suspense>
        );
      })()}
      <Suspense fallback={null}><PrefabDragThumbnailOverlay /></Suspense>
    </>
  );
}
