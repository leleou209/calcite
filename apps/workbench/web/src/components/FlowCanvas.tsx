/**
 * W5-5 · `@xyflow/react` 统一画布（薄装配壳）。
 *
 * 核心实现已按 6 层结构拆分至 `units/canvas/`（model / chamber / overlays / interaction / view），
 * 本文件仅负责状态装配与透明出口重导，严禁内联大段逻辑与硬编码浅/深色 hex。
 */
import { Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ReactFlow, ReactFlowProvider, SelectionMode, useReactFlow } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { CalciteFlowNode } from "./CalciteFlowNode.tsx";
import type { CanvasContextTarget } from "./CanvasContextMenu.tsx";
import { UiIcon } from "./icons.tsx";
import { sourceHandleForEdge } from "../lib/flow-graph.ts";
import { CALCITE_PREFS_CHANGED_EVENT, readCanvasWheelMode, type CanvasWheelMode } from "../lib/canvas-prefs.ts";
import { isDesktopApp } from "../lib/desktop-bridge.ts";
import { inspectGraphHealth, type DaemonHealthDiagnostic, type GraphOp } from "../lib/graph-health-inspector.ts";
import { useThemePrefs } from "../lib/theme-prefs.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import type { NodePaletteGroupKey } from "../lib/node-kind-registry.ts";
import { shallowEqual, useInteractionSelector, useLayout } from "../store/hooks.ts";
import type { RunView, Topology } from "../types.ts";
import { useConfirmDialog } from "./ConfirmAction.tsx";
import { extractDroppedWebUrl } from "../units/canvas/interaction/canvas-dnd.ts";
import { findNonOverlappingPoint, type OccupiedRectLike } from "../units/canvas/interaction/canvas-selection.ts";
import { useCanvasShortcuts } from "../units/canvas/interaction/canvas-shortcuts.ts";
import { useCanvasWiringHandlers } from "../units/canvas/interaction/canvas-wiring-handlers.ts";
import { useCanvasChamberMutations } from "../units/canvas/interaction/canvas-chamber-mutations.ts";
import { useCanvasConnectHandlers } from "../units/canvas/interaction/canvas-connect-handlers.ts";
import { useCanvasCreateNode } from "../units/canvas/interaction/canvas-create-node.ts";
import { useCanvasNodeActions } from "../units/canvas/interaction/canvas-node-actions.ts";
import { useCanvasPaletteHandlers } from "../units/canvas/interaction/canvas-palette-handlers.ts";
import { useCanvasDropHandlers } from "../units/canvas/interaction/canvas-drop-handlers.ts";
import { useCanvasNodeDragAndContext } from "../units/canvas/interaction/useCanvasNodeDragAndContext.ts";
import { useCanvasStylesheet } from "../units/canvas/view/canvas-style-css.ts";
import {
  DEFAULT_EDGE_OPTIONS,
  FIT_VIEW_PADDING,
  MULTI_SELECTION_KEY_CODE,
  PRO_OPTIONS,
  type CanvasNode,
  type CanvasServerView,
  type FlowCanvasProps,
} from "../units/canvas/view/canvas-types.ts";
import type { FlowCanvasCtx, WireDropMenuState } from "../units/canvas/view/canvas-ctx-type.ts";
import { calciteEdgeTypes, flowNodeTypes } from "../units/canvas/view/canvas-nodes-and-edges.tsx";
import { useCanvasChamberState } from "../units/canvas/view/useCanvasChamberState.ts";
import { useCanvasRunHandlers } from "../units/canvas/view/useCanvasRunHandlers.ts";
import { useCanvasFlowNodes } from "../units/canvas/view/useCanvasFlowNodes.ts";
import { useCanvasGraphState } from "../units/canvas/view/useCanvasGraphState.ts";
import { CanvasMinimapAndStats } from "../units/canvas/view/CanvasMinimapAndStats.tsx";
import { CanvasChamberHeader } from "../units/canvas/view/CanvasChamberHeader.tsx";
import { CanvasFloatingControls } from "../units/canvas/view/CanvasFloatingControls.tsx";
import { CanvasNodeLibraryDrawer } from "../units/canvas/view/CanvasNodeLibraryDrawer.tsx";
import { CanvasNodesDrawer } from "../units/canvas/view/CanvasNodesDrawer.tsx";
import { CanvasContextOverlays } from "../units/canvas/view/CanvasContextOverlays.tsx";
import { CanvasPowerToolsHud, CanvasViewportAnnotations, useCanvasVisualAnnotations } from "../units/canvas/view/CanvasPowerToolsOverlay.tsx";
import { CanvasPrefabDragPreview } from "../units/canvas/view/PrefabDragPreview.tsx";
import { isTargetOverStudioCanvas, syncPrefabDragOverCanvas } from "../units/canvas/interaction/prefab-drag-store.ts";

const LazyGraphHealthDrawer = lazy(() =>
  import("./GraphHealthDrawer.tsx").then((m) => ({ default: m.GraphHealthDrawer })),
);

export type { CanvasServerView, FlowCanvasProps, OccupiedRectLike };
export { extractDroppedWebUrl, findNonOverlappingPoint };

/** memo：入参（含回调）引用稳定时，App 其他状态变化不再重渲染整张画布。 */
export const FlowCanvas = memo(function FlowCanvas(props: FlowCanvasProps) {
  useCanvasStylesheet();
  return (
    <ReactFlowProvider>
      <FlowCanvasInner {...props} />
    </ReactFlowProvider>
  );
});

function FlowCanvasInner(props: FlowCanvasProps) {
  const { topology, prefabs, server, transport, layoutStore, interactionStore, mode } = props;
  const prevCanvasNodeCacheRef = useRef<Map<string, import("../units/canvas/view/canvas-types.ts").CanvasNode>>(new Map());
  const latestNodeCallbacksRef = useRef<Map<string, Record<string, (...args: unknown[]) => unknown>>>(new Map());
  const stableNodeWrappersRef = useRef<Map<string, Record<string, (...args: unknown[]) => unknown>>>(new Map());
  const prefabsById = useMemo(
    () => Object.fromEntries(prefabs.map((prefab) => [prefab.id, prefab])),
    [prefabs],
  );
  const prefabsByIdRef = useRef(prefabsById);
  prefabsByIdRef.current = prefabsById;
  const theme = useThemePrefs();
  const reactFlowStyle = useMemo(() => ({ background: theme.canvasBg }), [theme.canvasBg]);
  const backdropSnapGrid = useMemo<[number, number]>(
    () => [Math.max(8, theme.backdrop.gap), Math.max(8, theme.backdrop.gap)],
    [theme.backdrop.gap],
  );
  const layoutState = useLayout(layoutStore);
  const inter = useInteractionSelector(
    interactionStore,
    (s) => ({
      selectedNodeUids: s.selectedNodeUids,
      selectedNodeUid: s.selectedNodeUids.length === 1 ? (s.selectedNodeUids[0] ?? null) : null,
      selectedEdgeId: s.selectedEdgeId,
      copilotPreview: s.copilotPreview,
      focusNodeUid: s.focusNodeUid,
      scrubberLiveFollow: s.scrubber.liveFollow,
      armedPrefabId: s.armedPrefabId,
    }),
    shallowEqual,
  );
  const [localTimeTravelView, setLocalTimeTravelView] = useState<RunView | null>(null);
  const timeTravelView = props.timeTravelView !== undefined ? props.timeTravelView : localTimeTravelView;
  const setTimeTravelView = useCallback((view: RunView | null, seq?: number | null) => {
    if (propsRef.current.onTimeTravelViewChange) propsRef.current.onTimeTravelViewChange(view, seq);
    else setLocalTimeTravelView(view);
  }, []);
  const displayedRunView = !inter.scrubberLiveFollow && timeTravelView ? timeTravelView : server.activeRunView;
  const activeRunId = server.activeRunView?.runId ?? null;
  const runEvents = server.activeRunView && server.runEventsRunId === server.activeRunView.runId ? server.runEvents : [];

  const [pinned, setPinned] = useState<Set<string>>(() => new Set());
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryQuery, setLibraryQuery] = useState("");
  const [libraryCategory, setLibraryCategory] = useState<NodePaletteGroupKey | "all">("all");
  const [quickRunOpen, setQuickRunOpen] = useState(false);
  const [quickRunGoal, setQuickRunGoal] = useState("");
  const [quickRunBudget, setQuickRunBudget] = useState("");
  const [quickRunBusy, setQuickRunBusy] = useState(false);
  const [runBusy, setRunBusy] = useState(false);
  const [gateDismissed, setGateDismissed] = useState<string | null>(null);
  const [wheelMode, setWheelMode] = useState<CanvasWheelMode>(() => readCanvasWheelMode());
  const [contextMenu, setContextMenu] = useState<CanvasContextTarget | null>(null);
  const [editingDesignNodeUid, setEditingDesignNodeUid] = useState<string | null>(null);
  const [internalChamberPath, setInternalChamberPath] = useState<string[]>([]);
  const chamberPath = props.chamberPath ?? internalChamberPath;
  const visualAnnotations = useCanvasVisualAnnotations(chamberPath.length > 0 ? `${topology.id}::chamber:${chamberPath.join("/")}` : topology.id, layoutState.nodes);
  const setChamberPath = useCallback(
    (next: string[] | ((prev: string[]) => string[])) => {
      if (props.onChamberPathChange) props.onChamberPathChange(next);
      else setInternalChamberPath(next);
    },
    [props.onChamberPathChange],
  );
  const topologyRef = useRef(topology);
  topologyRef.current = topology;
  const chamberPathRef = useRef(chamberPath);
  chamberPathRef.current = chamberPath;
  const chamberMutationQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const [spacePanning, setSpacePanning] = useState(false);
  const [middlePanning, setMiddlePanning] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [dropHoverNodeUid, setDropHoverNodeUid] = useState<string | null>(null);
  const connectingFromRef = useRef<{
    nodeId: string;
    handleId: string | null;
    handleType: "source" | "target" | null;
  } | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [healthOpen, setHealthOpen] = useState(false);
  const [healthDaemonDiags, setHealthDaemonDiags] = useState<DaemonHealthDiagnostic[]>([]);
  const [healthValidating, setHealthValidating] = useState(false);
  const [healthFixing, setHealthFixing] = useState(false);
  const [locale] = useLocale();
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const [cmdPaletteOpen, setCmdPaletteOpen] = useState(false);
  const [cmdPaletteSpawnPos, setCmdPaletteSpawnPos] = useState<{ x: number; y: number } | null>(null);
  const [wireDropMenu, setWireDropMenu] = useState<WireDropMenuState | null>(null);
  const toggleBypassSelectedRef = useRef<((uids: string[]) => Promise<void>) | null>(null);
  const clipboardRef = useRef<string[]>([]);
  const preClickSelectionRef = useRef<string[] | null>(null);
  const marqueeDraggingRef = useRef(false);
  const quickRunBusyRef = useRef<Set<string>>(new Set());
  const pinBusyRef = useRef<Set<string>>(new Set());
  const resetSessionBusyRef = useRef<Set<string>>(new Set());
  const groupDragRef = useRef<{
    groupId: string;
    startX: number;
    startY: number;
    enclosedUids: string[];
    startNodePositions: Record<string, { x: number; y: number }>;
  } | null>(null);
  const [chamberTestPopoverOpen, setChamberTestPopoverOpen] = useState(false);
  const [chamberTestInputs, setChamberTestInputs] = useState<Record<string, string>>({});
  const [chamberTestAutoFilledPins, setChamberTestAutoFilledPins] = useState<Record<string, string>>({});
  const [chamberTestBusy, setChamberTestBusy] = useState(false);
  const chamberTestInputsRef = useRef<Record<string, string>>(chamberTestInputs);
  chamberTestInputsRef.current = chamberTestInputs;
  const chamberInitKeyRef = useRef<string>("");
  const confirmDialog = useConfirmDialog();
  const [mediaTicket, setMediaTicket] = useState<string | null>(null);
  const [collectionEditorUid, setCollectionEditorUid] = useState<string | null>(null);
  const autoCollectionRunRef = useRef<string | null>(null);
  const autoCollectionInitializedRef = useRef<string | null>(null);
  const autoCollectionGraphIdRef = useRef<string | null>(null);
  const [fetchingWebNodeUids, setFetchingWebNodeUids] = useState<Record<string, boolean>>({});
  const propsRef = useRef(props);
  propsRef.current = props;
  const spawnChildCommanderRef = useRef<((parentUid: string) => Promise<void>) | null>(null);
  const spawnChildWorkerRef = useRef<((parentUid: string) => Promise<void>) | null>(null);
  const ensureClickAddedNodeVisibleRef = useRef<((uid: string) => void) | null>(null);
  const extractCollectionItemRef = useRef<
    ((nodeUid: string, item: import("../types.ts").MediaAttachment, remove?: boolean) => Promise<void>) | null
  >(null);
  const applyOpsRef = useRef<((ops: Array<Record<string, unknown>>, message: string) => Promise<boolean>) | null>(null);
  const deleteEdgeRef = useRef<((edgeId: string) => Promise<void>) | null>(null);
  const deleteNodesRef = useRef<((uids: string[], reason: string) => Promise<void>) | null>(null);
  const mutateActiveChamberRef = useRef<((mutator: import("../units/canvas/view/canvas-ctx-type.ts").ChamberMutator, msg: string) => Promise<boolean>) | null>(null);
  const addChamberBusPinRef = useRef<((side: "in" | "out") => Promise<void>) | null>(null);
  const removeChamberBusPinRef = useRef<((side: "in" | "out", pinId: string) => Promise<void>) | null>(null);
  const placingPendingPrefabRef = useRef<string | null>(null);
  const activeTopologyRef = useRef<Topology>(topology);
  const mediaRevision = props.mediaRevision ?? (server as { mediaRevision?: number }).mediaRevision ?? 0;

  useEffect(() => {
    const sync = () => setWheelMode(readCanvasWheelMode());
    window.addEventListener(CALCITE_PREFS_CHANGED_EVENT, sync); window.addEventListener("storage", sync);
    return () => { window.removeEventListener(CALCITE_PREFS_CHANGED_EVENT, sync); window.removeEventListener("storage", sync); };
  }, []);

  useEffect(() => {
    if (
      !transport ||
      transport.mode !== "live" ||
      isDesktopApp() ||
      !server.connection.connected ||
      typeof transport.issueMediaTicket !== "function"
    ) {
      setMediaTicket(null);
      return;
    }
    let alive = true;
    transport
      .issueMediaTicket()
      .then((res) => {
        if (alive && res?.ticket) setMediaTicket(res.ticket);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [transport, server.connection.baseUrl, server.connection.connected]);

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const lastPaneClickRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const lastPanePaletteOpenAtRef = useRef<number>(0);
  const { fitView, getNode, getZoom, zoomIn, zoomOut, zoomTo, setCenter, screenToFlowPosition } = useReactFlow();
  const fitViewRef = useRef(fitView);
  fitViewRef.current = fitView;
  const fitCanvasView = useCallback((opts?: { duration?: number }) => {
    const duration = opts?.duration ?? 200;
    requestAnimationFrame(() => {
      const narrow = Boolean(canvasRef.current && canvasRef.current.clientWidth > 0 && canvasRef.current.clientWidth < 840);
      fitViewRef.current(narrow ? { padding: 0.1, minZoom: 0.62, maxZoom: 1, duration } : { padding: FIT_VIEW_PADDING, maxZoom: 1, duration });
    });
  }, []);
  const fitCanvasViewRef = useRef(fitCanvasView);
  fitCanvasViewRef.current = fitCanvasView;
  const desktopApp = isDesktopApp();

  // Shared mutable context bag connecting cohesive U04 hooks without prop drilling overhead.
  const ctx = {
    topology, topologyRef, prefabs, prefabsById, prefabsByIdRef, server, transport,
    layoutStore, layoutState, interactionStore, inter, mode, props, propsRef,
    theme, locale, localeRef, displayedRunView, activeRunId, runEvents,
    pinned, setPinned, libraryOpen, setLibraryOpen, libraryQuery, setLibraryQuery,
    libraryCategory, setLibraryCategory, quickRunOpen, setQuickRunOpen,
    quickRunGoal, setQuickRunGoal, quickRunBudget, setQuickRunBudget,
    quickRunBusy, setQuickRunBusy, runBusy, setRunBusy, gateDismissed, setGateDismissed,
    wheelMode, setWheelMode, contextMenu, setContextMenu, editingDesignNodeUid, setEditingDesignNodeUid,
    chamberPath, chamberPathRef, setChamberPath, chamberMutationQueueRef,
    spacePanning, setSpacePanning, middlePanning, setMiddlePanning, isConnecting, setIsConnecting,
    dropHoverNodeUid, setDropHoverNodeUid, connectingFromRef, shortcutsOpen, setShortcutsOpen,
    cmdPaletteOpen, setCmdPaletteOpen, cmdPaletteSpawnPos, setCmdPaletteSpawnPos,
    wireDropMenu, setWireDropMenu, toggleBypassSelectedRef, clipboardRef, preClickSelectionRef,
    marqueeDraggingRef, quickRunBusyRef, pinBusyRef, resetSessionBusyRef, groupDragRef,
    chamberTestPopoverOpen, setChamberTestPopoverOpen, chamberTestInputs, setChamberTestInputs,
    chamberTestInputsRef, chamberTestAutoFilledPins, setChamberTestAutoFilledPins,
    chamberTestBusy, setChamberTestBusy, chamberInitKeyRef, confirmDialog,
    mediaTicket, mediaRevision, collectionEditorUid, setCollectionEditorUid,
    autoCollectionRunRef, autoCollectionInitializedRef, autoCollectionGraphIdRef,
    fetchingWebNodeUids, setFetchingWebNodeUids,
    spawnChildCommanderRef, spawnChildWorkerRef, ensureClickAddedNodeVisibleRef, extractCollectionItemRef,
    applyOpsRef, deleteEdgeRef, deleteNodesRef, mutateActiveChamberRef,
    addChamberBusPinRef, removeChamberBusPinRef, placingPendingPrefabRef, activeTopologyRef,
    canvasRef, lastPaneClickRef, lastPanePaletteOpenAtRef,
    fitView, fitViewRef, fitCanvasView, fitCanvasViewRef,
    getNode, getZoom, zoomIn, zoomOut, zoomTo, setCenter, screenToFlowPosition,
    desktopApp, timeTravelView, setTimeTravelView, onRefresh: props.onRefresh,
    prevCanvasNodeCacheRef, latestNodeCallbacksRef, stableNodeWrappersRef,
  } as unknown as FlowCanvasCtx;

  useCanvasShortcuts(ctx);
  Object.assign(ctx, useCanvasChamberState(ctx));
  activeTopologyRef.current = ctx.activeTopology;
  Object.assign(ctx, useCanvasRunHandlers(ctx));
  Object.assign(ctx, useCanvasFlowNodes(ctx));
  Object.assign(ctx, useCanvasGraphState(ctx));
  Object.assign(ctx, useCanvasWiringHandlers(ctx));
  applyOpsRef.current = ctx.applyOps;
  mutateActiveChamberRef.current = ctx.mutateActiveChamber;
  ctx.applyWiringOpsRef.current = ctx.applyWiringOps;
  deleteEdgeRef.current = ctx.deleteEdgeById;
  deleteNodesRef.current = ctx.deleteNodesByIds;
  Object.assign(ctx, useCanvasChamberMutations(ctx));
  addChamberBusPinRef.current = ctx.addChamberBusPin;
  removeChamberBusPinRef.current = ctx.removeChamberBusPin;
  Object.assign(ctx, useCanvasConnectHandlers(ctx));
  Object.assign(ctx, useCanvasCreateNode(ctx));
  Object.assign(ctx, useCanvasNodeActions(ctx));
  spawnChildCommanderRef.current = ctx.spawnChildCommander;
  spawnChildWorkerRef.current = ctx.spawnChildWorker;
  extractCollectionItemRef.current = ctx.extractCollectionItem;
  ensureClickAddedNodeVisibleRef.current = ctx.ensureClickAddedNodeVisible;
  toggleBypassSelectedRef.current = ctx.toggleBypassSelectedNodes;
  Object.assign(ctx, useCanvasPaletteHandlers(ctx));
  Object.assign(ctx, useCanvasDropHandlers(ctx));
  const dragAndContext = useCanvasNodeDragAndContext(ctx);

  const {
    nodes,
    xEdges,
    onNodesChange,
    relayPeekArcs,
    built,
    inChamber,
    handleConnect,
    handleConnectEnd,
    handleCanvasDrop,
    openPaletteAtClientPoint,
  } = ctx;

  useEffect(() => { setHealthDaemonDiags([]); }, [ctx.activeTopology.id]);
  useEffect(() => {
    const onFocus = (ev: Event) => { const uid = (ev as CustomEvent<{ nodeUid?: string }>).detail?.nodeUid; if (uid) ctx.focusNodeInViewport(uid); };
    window.addEventListener("calcite:focus-node", onFocus); return () => window.removeEventListener("calcite:focus-node", onFocus);
  }, [ctx.focusNodeInViewport]);

  const healthReport = useMemo(
    () => inspectGraphHealth({ topology: ctx.activeTopology, prefabs, daemonDiagnostics: healthDaemonDiags }),
    [ctx.activeTopology, prefabs, healthDaemonDiags],
  );

  const handleDeepValidateHealth = useCallback(async () => {
    if (healthValidating) return;
    setHealthValidating(true);
    try {
      const loaded = !inChamber
        ? await transport.rpc<Topology & { topology?: Topology; graph?: Topology }>("graph.load", { graphId: topology.id }).catch(() => null)
        : null;
      const targetGraph = loaded?.topology ?? loaded?.graph ?? (loaded && typeof loaded.id === "string" && loaded.nodes ? loaded : ctx.activeTopology);
      if (targetGraph !== ctx.activeTopology) await propsRef.current.onRefresh();
      const res = await transport.rpc<{ diagnostics?: DaemonHealthDiagnostic[] }>("graph.validate", { graph: targetGraph });
      const diags = Array.isArray(res?.diagnostics) ? res.diagnostics : [];
      setHealthDaemonDiags(diags);
      const errCount = diags.filter((d) => d.severity === "error").length;
      const msg = errCount === 0
        ? pickLocale(localeRef.current, `深度校验完成：共 ${diags.length} 条提示，0 项错误`, `Deep validate complete: ${diags.length} notes, 0 errors`)
        : pickLocale(localeRef.current, `深度校验发现 ${errCount} 项错误（共 ${diags.length} 条）`, `Deep validate found ${errCount} errors (${diags.length} total)`);
      interactionStore.notify(msg, errCount === 0 ? "success" : "warn");
    } catch (err) {
      interactionStore.notify(pickLocale(localeRef.current, `深度校验失败：${(err as Error).message}`, `Deep validate failed: ${(err as Error).message}`), "error");
    } finally { setHealthValidating(false); }
  }, [healthValidating, inChamber, transport, topology.id, ctx.activeTopology, interactionStore]);

  const handleApplyHealthAutoFix = useCallback(async (ops: GraphOp[], label: string) => {
    if (healthFixing || ops.length === 0) return;
    setHealthFixing(true);
    try {
      await transport.rpc("graph.apply", {
        graphId: topology.id, baseVersion: topology.version, idempotencyKey: `health-fix-${Date.now()}`,
        commitMode: "draft", message: label, ops,
      });
      setHealthDaemonDiags([]);
      await propsRef.current.onRefresh();
      interactionStore.notify(pickLocale(localeRef.current, `已执行安全修复（${ops.length} 项变更）`, `Applied safe auto-fix (${ops.length} ops)`), "success");
    } catch (err) {
      interactionStore.notify(pickLocale(localeRef.current, `自动修复失败：${(err as Error).message}`, `Auto-fix failed: ${(err as Error).message}`), "error");
    } finally { setHealthFixing(false); }
  }, [healthFixing, transport, topology.id, topology.version, interactionStore]);

  const handleLocateHealthNode = useCallback((nodeUid: string) => {
    interactionStore.selectNode(nodeUid);
    const target = getNode(nodeUid);
    if (target) setCenter(target.position.x + 140, target.position.y + 80, { zoom: Math.max(getZoom(), 0.85), duration: 240 });
  }, [interactionStore, getNode, setCenter, getZoom]);

  const handleLocateHealthEdge = useCallback((edgeId: string) => { interactionStore.selectEdge(edgeId); }, [interactionStore]);

  return (
    <div
      ref={canvasRef}
      className={`flow-canvas-root calcite-flow-canvas${spacePanning ? " space-panning" : ""}${middlePanning ? " middle-panning" : ""}${isConnecting ? " connecting-active" : ""}`}
      data-testid="flow-canvas"
      data-mode={mode}
      data-panning={spacePanning || middlePanning ? "true" : undefined}
      data-fx-large-degrade={theme.fx.autoDegradeLargeGraph && nodes.length > 50 ? "true" : undefined}
      onMouseDownCapture={() => {
        preClickSelectionRef.current = [...interactionStore.getSnapshot().selectedNodeUids];
      }}
      onMouseDown={(event) => {
        if (event.button === 1) setMiddlePanning(true);
      }}
      onMouseUp={(event) => {
        if (event.button === 1) setMiddlePanning(false);
      }}
      onDoubleClick={(event) => {
        if (mode !== "studio") return;
        if (Date.now() - lastPanePaletteOpenAtRef.current < 240) return;
        const targetEl = event.target instanceof Element ? event.target : null;
        if (
          targetEl &&
          targetEl.closest(".react-flow__pane") &&
          !targetEl.closest(
            ".react-flow__node, .calcite-node, .calcite-flow-node-card, .react-flow__resize-control, .react-flow__handle, .react-flow__edge, .react-flow__panel, .react-flow__controls, .react-flow__minimap, button, input, textarea, [contenteditable='true']",
          )
        ) {
          event.preventDefault();
          openPaletteAtClientPoint(event.clientX, event.clientY);
        }
      }}
      onDragOver={(event) => {
        if (mode !== "studio") return;
        const overOpenCanvas = isTargetOverStudioCanvas(event.target);
        syncPrefabDragOverCanvas(overOpenCanvas, event.clientX, event.clientY);
        if (!overOpenCanvas) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(event) => {
        if (mode !== "studio") return;
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          syncPrefabDragOverCanvas(false);
        }
      }}
      onDrop={(event) => void handleCanvasDrop(event)}
      style={{ position: "relative", width: "100%", height: "100%", minHeight: 0, background: theme.canvasBg, overflow: "clip" }}
    >
      <ReactFlow
        nodes={nodes}
        edges={xEdges}
        onlyRenderVisibleElements
        nodeTypes={flowNodeTypes}
        edgeTypes={calciteEdgeTypes}
        onNodesChange={onNodesChange}
        onConnect={(connection) => void handleConnect(connection)}
        onConnectStart={(_, params) => {
          connectingFromRef.current = {
            nodeId: params.nodeId ?? "",
            handleId: params.handleId ?? null,
            handleType: params.handleType ?? null,
          };
          setIsConnecting(true);
        }}
        onConnectEnd={(event, connectionState) => {
          void handleConnectEnd(event, connectionState);
        }}
        connectionRadius={40}
        onNodeClick={dragAndContext.onNodeClick}
        onNodeDoubleClick={(_, node) => dragAndContext.onNodeDoubleClick(_, node)}
        onEdgeClick={dragAndContext.onEdgeClick}
        onEdgeDoubleClick={dragAndContext.onEdgeDoubleClick}
        onPaneClick={(event) => dragAndContext.onPaneClick(event)}
        onPaneContextMenu={dragAndContext.onPaneContextMenu}
        onNodeContextMenu={dragAndContext.onNodeContextMenu}
        onEdgeContextMenu={dragAndContext.onEdgeContextMenu}
        onNodeDragStart={dragAndContext.onNodeDragStart}
        onNodeDrag={dragAndContext.onNodeDrag}
        onNodeDragStop={dragAndContext.onNodeDragStop}
        minZoom={0.22}
        maxZoom={1.7}
        zoomOnDoubleClick={false}
        zoomOnScroll={wheelMode === "zoom"}
        panOnScroll={wheelMode === "pan"}
        panOnDrag={spacePanning ? [0, 1] : [1]}
        panActivationKeyCode={null}
        selectionOnDrag={!spacePanning}
        selectionMode={SelectionMode.Partial}
        multiSelectionKeyCode={MULTI_SELECTION_KEY_CODE}
        onSelectionStart={dragAndContext.onSelectionStart}
        onSelectionEnd={dragAndContext.onSelectionEnd}
        onSelectionChange={ctx.onSelectionChange}
        elevateNodesOnSelect
        elevateEdgesOnSelect={false}
        deleteKeyCode={null}
        proOptions={PRO_OPTIONS}
        defaultEdgeOptions={DEFAULT_EDGE_OPTIONS}
        snapToGrid={theme.backdrop.snapToBackdropGrid}
        snapGrid={backdropSnapGrid}
        style={reactFlowStyle}
      >
        <CanvasMinimapAndStats
          canvasRef={canvasRef}
          relayPeekArcs={relayPeekArcs}
          props={props}
          topology={topology}
          layoutNodes={layoutState.nodes}
          prefabs={prefabs}
          theme={theme}
          builtScopes={built.scopes}
          nodes={nodes}
          inChamber={inChamber}
        />
        <CanvasChamberHeader ctx={ctx} />
        <CanvasViewportAnnotations annotations={visualAnnotations} locale={locale} />
        <CanvasFloatingControls ctx={ctx} />
        <CanvasPrefabDragPreview prefabsById={prefabsById} mode={mode} />
      </ReactFlow>
      {!inChamber && (
        <>
          <CanvasNodesDrawer
            prefabs={prefabs}
            onPlacePrefab={(prefabId) => { const p = prefabsById[prefabId]; if (p) void ctx.addPrefab(p); }}
            onOpenFactoryTab={() => props.onOpenFactoryTab?.()}
            onOpenInFactory={props.onOpenInFactory}
          />
          <button
            type="button"
            className={`canvas-health-trigger is-${healthReport.status}${healthOpen ? " is-open" : ""}`}
            data-testid="canvas-health-btn"
            data-health-status={healthReport.status}
            data-health-score={healthReport.score}
            aria-expanded={healthOpen}
            title={pickLocale(locale, "打开图谱体检与一键安全修复", "Open Graph Health Inspector & Safe Auto-Fix")}
            onClick={() => setHealthOpen((v) => !v)}
          >
            <UiIcon
              name={healthReport.status === "errors" ? "alert-circle" : healthReport.status === "warnings" ? "alert" : "check-circle"}
              size={13}
            />
            <span>{pickLocale(locale, "图谱体检", "Health")}</span>
            <span className="ide-count-pill">{healthReport.score}</span>
          </button>
          {healthOpen && (
            <Suspense fallback={null}>
              <LazyGraphHealthDrawer
                topology={ctx.activeTopology}
                prefabs={prefabs}
                graphName={topology.name || topology.id}
                daemonDiagnostics={healthDaemonDiags}
                deepValidating={healthValidating}
                fixing={healthFixing}
                onDeepValidate={handleDeepValidateHealth}
                onApplyAutoFix={handleApplyHealthAutoFix}
                onLocateNode={handleLocateHealthNode}
                onLocateEdge={handleLocateHealthEdge}
                onAskAi={props.onOpenAssistant ? (prompt) => { setHealthOpen(false); props.onOpenAssistant?.(prompt); } : undefined}
                onClose={() => setHealthOpen(false)}
              />
            </Suspense>
          )}
        </>
      )}
      <CanvasNodeLibraryDrawer ctx={ctx} />
      <CanvasContextOverlays ctx={ctx} />
      <CanvasPowerToolsHud graphId={topology.id} branchId={server.activeBranchId ?? undefined} topology={ctx.activeTopology} runView={displayedRunView} activeRunId={activeRunId} selectedNodeUid={inter.selectedNodeUid} selectedEdgeId={inter.selectedEdgeId} inspectorVisible={Boolean(props.inspectorVisible)} locale={locale} transport={transport} annotations={visualAnnotations} onFocusNode={(uid) => ctx.focusNodeInViewport(uid)} onSelectNode={(uid) => interactionStore.selectNode(uid)} onRefresh={props.onRefresh} onNotify={(msg, tone) => interactionStore.notify(msg, tone)} />
    </div>
  );
}

// 供测试/外部复用的具名出口映射（单一真相在 lib/flow-graph.ts）。
export { sourceHandleForEdge, CalciteFlowNode };
