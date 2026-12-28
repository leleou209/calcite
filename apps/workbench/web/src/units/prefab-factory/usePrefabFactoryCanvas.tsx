import { useCallback, useEffect, useMemo, useRef, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { MarkerType, type Connection, type Edge as XYEdge, type Node as XYNode } from "@xyflow/react";
import type { EdgeDef, EdgeKind, Layout, NodeConfig, Prefab, PrefabPackEdgeDef, PrefabPackNodeDef } from "../../types.ts";
import { pickLocale } from "../../lib/i18n.ts";
import type { CalciteMenuItem } from "../../components/CalciteUi.tsx";
import { ElementIcon } from "../../components/icons.tsx";
import { getNodeClassSpec, resolveNodeClass } from "../../lib/node-kind-registry.ts";
import { buildChamberPreviewFlow, buildPackPreviewFlow } from "../../lib/factory-flow-bridge.ts";
import { isChamberBusUid } from "../../lib/port-wiring.ts";
import { CANVAS_GRID_STEP } from "../../lib/canvas-constants.ts";
import { ASSET_KIND_META, addInternalNodeToChamberPrefab, addNodeToPackPrefab, autoArrangePackNodes, getCleanPrefabDisplayName, resolveAssetKind } from "../../lib/prefab-factory-logic.ts";
import type { PrefabFactoryCore } from "./usePrefabFactoryCore.tsx";
import { useStageGeometryDrag } from "./useStageGeometryDrag.ts";
import { getLocalizedPrefabName } from "./factory-helpers.ts";
import { MiniCanvasContextRequest, isEditableTarget, clampStageZoom } from "./MiniFlowDropCanvas.tsx";
import { createOlaCameraAnimator, type OlaCameraAnimator } from "./ola-camera.ts";

export function usePrefabFactoryCanvas(core: PrefabFactoryCore) {
  const {
    locale, server, interactionStore, allPrefabs, draft, selectedSubNodeId, setSelectedSubNodeId,
    selectedSubEdgeId, setSelectedSubEdgeId, setPackFitViewNonce, setCanvasContextMenu, wheelMode,
    stageZoom, setStageZoom, stagePan, setStagePan, stageSpacePanning, setStageSpacePanning,
    setStageDraggingPan, nodeStageRef, stagePanDragRef, stageCameraBridgeRef, resetStageViewport,
    setAnchorDriftOffset, stageSnapStep, ensureEditableDraft, assetKind, appearanceSpec, presentation,
    effectivePorts, beginDragTx, commitDragTx, abortDragTx, mutateEditableDraft, updatePresentation,
    handleAddPort, handleReorderPortToIndex, handleMovePortSide, handleAutoArrangeChamber,
  } = core;

  // ── Ola.js C1 速度连续相机插值器（按钮缩放/复位平滑过渡；滚轮与手动拖拽 0ms 直通） ──
  const cameraAnimatorRef = useRef<OlaCameraAnimator | null>(null);
  if (!cameraAnimatorRef.current) {
    cameraAnimatorRef.current = createOlaCameraAnimator(
      (cam) => {
        setStageZoom(clampStageZoom(Math.round(cam.zoom * 1000) / 1000));
        setStagePan({ x: Math.round(cam.x * 10) / 10, y: Math.round(cam.y * 10) / 10 });
      },
      { zoom: stageZoom, x: stagePan.x, y: stagePan.y },
    );
  }

  const panCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    stageCameraBridgeRef.current = {
      animateTo: (target, durationMs) => {
        cameraAnimatorRef.current?.animateTo(
          {
            ...(target.zoom !== undefined ? { zoom: clampStageZoom(target.zoom) } : {}),
            ...(target.pan !== undefined ? { x: target.pan.x, y: target.pan.y } : {}),
          },
          durationMs,
        );
      },
      jumpTo: (state) => {
        cameraAnimatorRef.current?.jumpTo({
          ...(state.zoom !== undefined ? { zoom: clampStageZoom(state.zoom) } : {}),
          ...(state.pan !== undefined ? { x: state.pan.x, y: state.pan.y } : {}),
        });
      },
    };
    return () => {
      stageCameraBridgeRef.current = null;
      cameraAnimatorRef.current?.cancel();
      panCleanupRef.current?.();
      panCleanupRef.current = null;
    };
  }, [stageCameraBridgeRef]);

  const animateStageTo = useCallback(
    (zoom?: number, pan?: { x: number; y: number }, durationMs?: number) => {
      cameraAnimatorRef.current?.animateTo(
        {
          ...(zoom !== undefined ? { zoom: clampStageZoom(zoom) } : {}),
          ...(pan !== undefined ? { x: pan.x, y: pan.y } : {}),
        },
        durationMs,
      );
    },
    [],
  );

  // ── 指针锚定滚轮缩放（Zoom-to-Cursor）与滚轮平移 ──────────────────────
  useEffect(() => {
    if (assetKind !== "node") return;
    const stageEl = nodeStageRef.current;
    if (!stageEl) return;
    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.(".nowheel")) return;
      if (!e.ctrlKey && !e.metaKey && target?.tagName === "TEXTAREA") {
        const ta = target as HTMLTextAreaElement;
        if (ta.scrollHeight > ta.clientHeight) return;
      }
      e.preventDefault();
      const animator = cameraAnimatorRef.current;
      const cur = animator?.getCurrent() ?? { zoom: stageZoom, x: stagePan.x, y: stagePan.y };
      const shouldZoom = wheelMode === "zoom" || e.ctrlKey || e.metaKey;
      if (shouldZoom) {
        const clampedDelta = Math.max(-160, Math.min(160, e.deltaY));
        const factor = Math.exp(-clampedDelta * 0.0016);
        const prevZoom = cur.zoom > 0 ? cur.zoom : 1;
        const nextZoom = clampStageZoom(Math.round(prevZoom * factor * 1000) / 1000);
        const rect = stageEl.getBoundingClientRect();
        const cursorOffsetX = e.clientX - (rect.left + rect.width / 2);
        const cursorOffsetY = e.clientY - (rect.top + rect.height / 2);
        const ratio = nextZoom / prevZoom;
        const nextX = Math.round((cursorOffsetX - (cursorOffsetX - cur.x) * ratio) * 10) / 10;
        const nextY = Math.round((cursorOffsetY - (cursorOffsetY - cur.y) * ratio) * 10) / 10;
        if (animator) animator.jumpTo({ zoom: nextZoom, x: nextX, y: nextY });
        else { setStageZoom(nextZoom); setStagePan({ x: nextX, y: nextY }); }
      } else {
        const nextX = Math.round(cur.x - e.deltaX);
        const nextY = Math.round(cur.y - e.deltaY);
        if (animator) animator.jumpTo({ x: nextX, y: nextY });
        else setStagePan({ x: nextX, y: nextY });
      }
    };
    stageEl.addEventListener("wheel", onWheel, { passive: false });
    return () => stageEl.removeEventListener("wheel", onWheel);
  }, [assetKind, wheelMode, nodeStageRef, setStageZoom, setStagePan]);

  useEffect(() => {
    if (assetKind !== "node") {
      setStageSpacePanning(false);
      setStageDraggingPan(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
      if (e.code === "Space" && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        setStageSpacePanning(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") setStageSpacePanning(false);
    };
    const onBlur = () => {
      setStageSpacePanning(false);
      setStageDraggingPan(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [assetKind, setStageSpacePanning, setStageDraggingPan]);

  // ── Capture 阶段 Space / 中键舞台平移（抢在子把手 / 端口之前拦截并启用 pointerCapture） ──
  const startStagePanDrag = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>): boolean => {
      const isMiddle = e.button === 1;
      const isSpaceLeft = e.button === 0 && stageSpacePanning;
      if (!isMiddle && !isSpaceLeft) return false;
      e.preventDefault();
      e.stopPropagation();
      if (stagePanDragRef.current) return true;

      const hostEl = e.currentTarget;
      const pointerId = e.pointerId;
      let captured = false;
      if (hostEl && typeof hostEl.setPointerCapture === "function" && Number.isFinite(pointerId)) {
        try {
          hostEl.setPointerCapture(pointerId);
          captured = true;
        } catch {
          captured = false;
        }
      }

      const animator = cameraAnimatorRef.current;
      animator?.cancel();
      const cur = animator?.getCurrent() ?? { zoom: stageZoom, x: stagePan.x, y: stagePan.y };
      stagePanDragRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        origX: cur.x,
        origY: cur.y,
      };
      setStageDraggingPan(true);

      const onMove = (ev: PointerEvent) => {
        const st = stagePanDragRef.current;
        if (!st) return;
        const nextX = Math.round(st.origX + (ev.clientX - st.startX));
        const nextY = Math.round(st.origY + (ev.clientY - st.startY));
        if (animator) animator.jumpTo({ x: nextX, y: nextY });
        else setStagePan({ x: nextX, y: nextY });
      };

      const finish = () => {
        stagePanDragRef.current = null;
        setStageDraggingPan(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        window.removeEventListener("blur", finish);
        if (captured && hostEl) {
          hostEl.removeEventListener("lostpointercapture", finish);
          if (typeof hostEl.releasePointerCapture === "function") {
            try {
              if (!hostEl.hasPointerCapture || hostEl.hasPointerCapture(pointerId)) {
                hostEl.releasePointerCapture(pointerId);
              }
            } catch {
              captured = false;
            }
          }
          captured = false;
        }
        panCleanupRef.current = null;
      };

      panCleanupRef.current = finish;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      window.addEventListener("blur", finish);
      if (captured && hostEl) hostEl.addEventListener("lostpointercapture", finish);
      return true;
    },
    [stageSpacePanning, stageZoom, stagePan.x, stagePan.y, stagePanDragRef, setStageDraggingPan, setStagePan],
  );

  const handleStagePointerDownCapture = useCallback((e: ReactPointerEvent<HTMLDivElement>) => { startStagePanDrag(e); }, [startStagePanDrag]);
  const handleStagePointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => { startStagePanDrag(e); }, [startStagePanDrag]);

  // ── 单节点舞台几何缩放、自由周长拖端口与焊接轨槽重排/跨侧 ────────────
  const {
    resizeStateRef, handleStartResize, handleStartPortPerimeterDrag, handleStartRailPortDrag,
    wasRecentPortDrag, portSnapGuide, portDragBadge, railInsertIndicator, crossSideTarget, draggingRailPort,
  } = useStageGeometryDrag({
    appearanceSpec, presentation, stageZoom, stageSnapStep, spacePanning: stageSpacePanning,
    ensureEditableDraft, updatePresentation,
    onBeginDragTx: (label) => beginDragTx(label),
    onUpdateDragTx: (patch, baseOverride) => updatePresentation(patch, baseOverride, { skipHistory: true }),
    onCommitDragTx: () => commitDragTx(),
    onAbortDragTx: () => { abortDragTx(); },
    onAnchorDriftChange: (delta) => setAnchorDriftOffset((prev) => ({ x: prev.x + delta.x, y: prev.y + delta.y })),
    onReorderPortToIndex: (side, portId, insertIndex) => {
      const list = side === "in" ? effectivePorts.inputs : effectivePorts.outputs;
      const fromIndex = list.findIndex((p) => p.id === portId);
      if (fromIndex < 0) return;
      handleReorderPortToIndex(side, fromIndex, insertIndex > fromIndex ? insertIndex - 1 : insertIndex);
    },
    onMovePortSide: (fromSide, portId, _toSide, targetIndex) => handleMovePortSide(fromSide, portId, targetIndex),
  });

  // ── 完整可添加资产列表（解除 28 项截断，供菜单与 Wave PF-3 搜索选择器共享） ──
  const addableNodePrefabs = useMemo(() => allPrefabs.filter((p) => resolveAssetKind(p) === "node"), [allPrefabs]);
  const addablePackPrefabs = useMemo(() => allPrefabs.filter((p) => resolveAssetKind(p) !== "pack"), [allPrefabs]);

  // ── 预制室微型画布数据与操作（内置自动派生 + 撤销历史） ──────────────
  const handleAddNodeToChamber = useCallback(
    (sourcePrefab: Prefab, flowPos?: { x: number; y: number }) => {
      let addedUid: string | null = null;
      mutateEditableDraft((prev) => {
        const res = addInternalNodeToChamberPrefab(prev, sourcePrefab, flowPos);
        addedUid = res.addedUid;
        return res.prefab;
      });
      if (addedUid) {
        setSelectedSubNodeId(addedUid);
        setSelectedSubEdgeId(null);
      }
    },
    [mutateEditableDraft, setSelectedSubNodeId, setSelectedSubEdgeId],
  );

  const chamberAddMenuItems: CalciteMenuItem[] = useMemo(
    () =>
      addableNodePrefabs.map((p) => ({
        key: p.id,
        icon: <ElementIcon icon={p.icon} nodeClass={resolveNodeClass(p.primitive, p.defaults)} assetKind={resolveAssetKind(p)} size={13} />,
        label: getCleanPrefabDisplayName(p.name),
        hint: getNodeClassSpec(resolveNodeClass(p.primitive, p.defaults)).shortTag,
        onSelect: () => handleAddNodeToChamber(p),
      })),
    [addableNodePrefabs, handleAddNodeToChamber],
  );

  const handleDropIntoChamber = useCallback(
    (prefabId: string, flowPos: { x: number; y: number }) => {
      const src = server.prefabs[prefabId];
      if (!src) return;
      if (resolveAssetKind(src) !== "node") {
        interactionStore.notify(pickLocale(locale, "预制室内部仅支持拖入单节点预制件", "Only single-node prefabs can be dropped into a Chamber"), "info");
        return;
      }
      handleAddNodeToChamber(src, flowPos);
      interactionStore.notify(
        pickLocale(locale, `已放入「${getCleanPrefabDisplayName(src.name)}」到预制室画布`, `Added "${getLocalizedPrefabName(src, locale)}" to Chamber`),
        "success",
      );
    },
    [server.prefabs, handleAddNodeToChamber, interactionStore, locale],
  );

  const chamberFlowData = useMemo(() => {
    if (assetKind !== "chamber") return { nodes: [] as XYNode[], edges: [] as XYEdge[] };
    const built = buildChamberPreviewFlow(draft, server.prefabs, selectedSubNodeId, selectedSubEdgeId);
    return {
      nodes: built.nodes as unknown as XYNode[],
      edges: built.edges.map((e) => ({
        ...e,
        selected: selectedSubEdgeId === e.id,
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: selectedSubEdgeId === e.id ? "var(--theme-accent, #2563EB)" : "var(--edge-default, #8B8374)",
        },
        style: {
          stroke: selectedSubEdgeId === e.id ? "var(--theme-accent, #2563EB)" : "var(--edge-default, #8B8374)",
          strokeWidth: selectedSubEdgeId === e.id ? 2.4 : 1.7,
        },
      })) as XYEdge[],
    };
  }, [assetKind, draft, server.prefabs, selectedSubNodeId, selectedSubEdgeId]);

  const handleChamberNodeDragStop = useCallback(
    (_event: unknown, node: XYNode) => {
      mutateEditableDraft((prev) => {
        const sub = prev.defaults.subgraph;
        if (!sub?.inlineGraph) return prev;
        const inlineLayout: Layout = structuredClone(
          sub.inlineLayout ?? { schemaVersion: 1 as const, graphId: sub.inlineGraph.id, nodes: {} },
        );
        const existing = inlineLayout.nodes[node.id] ?? { x: 0, y: 0, w: 236, h: 120 };
        inlineLayout.nodes[node.id] = {
          ...existing,
          x: Math.round(node.position.x / CANVAS_GRID_STEP) * CANVAS_GRID_STEP,
          y: Math.round(node.position.y / CANVAS_GRID_STEP) * CANVAS_GRID_STEP,
        };
        return { ...prev, defaults: { ...prev.defaults, subgraph: { ...sub, inlineLayout } } };
      });
    },
    [mutateEditableDraft],
  );

  const handleChamberConnect = useCallback(
    (conn: Connection) => {
      if (!conn.source || !conn.target || conn.source === conn.target) return;
      mutateEditableDraft((prev) => {
        const sub = prev.defaults.subgraph;
        if (!sub?.inlineGraph) return prev;
        const inlineGraph = structuredClone(sub.inlineGraph);
        const id = `ce_${conn.source}_${conn.target}_${Date.now().toString(36).slice(-4)}`;
        const edge: EdgeDef = {
          id,
          from: conn.source!,
          to: conn.target!,
          ...(conn.sourceHandle ? { fromPort: conn.sourceHandle } : {}),
          ...(conn.targetHandle ? { toPort: conn.targetHandle } : {}),
          kind: "required",
          enabled: true,
        };
        inlineGraph.edges[id] = edge;
        return { ...prev, defaults: { ...prev.defaults, subgraph: { ...sub, inlineGraph } } };
      });
    },
    [mutateEditableDraft],
  );

  const deleteChamberTarget = useCallback(
    (target: { nodeId?: string | null; edgeId?: string | null }) => {
      if (target.edgeId) {
        const eid = target.edgeId;
        mutateEditableDraft((prev) => {
          const sub = prev.defaults.subgraph;
          if (!sub?.inlineGraph) return prev;
          const inlineGraph = structuredClone(sub.inlineGraph);
          delete inlineGraph.edges[eid];
          return { ...prev, defaults: { ...prev.defaults, subgraph: { ...sub, inlineGraph } } };
        });
        setSelectedSubEdgeId((cur) => (cur === eid ? null : cur));
        return;
      }
      if (target.nodeId && !isChamberBusUid(target.nodeId)) {
        const nid = target.nodeId;
        mutateEditableDraft((prev) => {
          const sub = prev.defaults.subgraph;
          if (!sub?.inlineGraph) return prev;
          const inlineGraph = structuredClone(sub.inlineGraph);
          delete inlineGraph.nodes[nid];
          for (const [eid, e] of Object.entries(inlineGraph.edges)) {
            if (e.from === nid || e.to === nid) delete inlineGraph.edges[eid];
          }
          const inlineLayout = sub.inlineLayout ? structuredClone(sub.inlineLayout) : undefined;
          if (inlineLayout) delete inlineLayout.nodes[nid];
          return {
            ...prev,
            defaults: { ...prev.defaults, subgraph: { ...sub, inlineGraph, ...(inlineLayout ? { inlineLayout } : {}) } },
          };
        });
        setSelectedSubNodeId((cur) => (cur === nid ? null : cur));
      }
    },
    [mutateEditableDraft, setSelectedSubEdgeId, setSelectedSubNodeId],
  );

  const handleDeleteChamberSelected = useCallback(() => {
    deleteChamberTarget({ nodeId: selectedSubNodeId, edgeId: selectedSubEdgeId });
  }, [deleteChamberTarget, selectedSubNodeId, selectedSubEdgeId]);

  // ── 节点包微型画布数据与操作（内置自动派生 + 撤销历史） ──────────────
  const handleAddNodeToPack = useCallback(
    (sourcePrefab: Prefab, flowPos?: { x: number; y: number }) => {
      let addedLocalId: string | null = null;
      mutateEditableDraft((prev) => {
        const res = addNodeToPackPrefab(prev, sourcePrefab, flowPos);
        addedLocalId = res.addedLocalId;
        return res.prefab;
      });
      if (addedLocalId) {
        setSelectedSubNodeId(addedLocalId);
        setSelectedSubEdgeId(null);
      }
    },
    [mutateEditableDraft, setSelectedSubNodeId, setSelectedSubEdgeId],
  );

  const packAddMenuItems: CalciteMenuItem[] = useMemo(
    () =>
      addablePackPrefabs.map((p) => ({
        key: p.id,
        icon: <ElementIcon icon={p.icon} nodeClass={resolveNodeClass(p.primitive, p.defaults)} assetKind={resolveAssetKind(p)} size={13} />,
        label: getCleanPrefabDisplayName(p.name),
        hint: ASSET_KIND_META[resolveAssetKind(p)].shortLabel,
        onSelect: () => handleAddNodeToPack(p),
      })),
    [addablePackPrefabs, handleAddNodeToPack],
  );

  const handleDropIntoPack = useCallback(
    (prefabId: string, flowPos: { x: number; y: number }) => {
      const src = server.prefabs[prefabId];
      if (!src) return;
      if (resolveAssetKind(src) === "pack") {
        interactionStore.notify(pickLocale(locale, "节点包中不支持嵌套其他节点包，请拖入单节点或预制室", "Nested packs are not supported; drop a Node or Chamber prefab instead"), "info");
        return;
      }
      handleAddNodeToPack(src, flowPos);
      interactionStore.notify(
        pickLocale(locale, `已将「${getCleanPrefabDisplayName(src.name)}」加入节点包`, `Added "${getLocalizedPrefabName(src, locale)}" to Node Pack`),
        "success",
      );
    },
    [server.prefabs, handleAddNodeToPack, interactionStore, locale],
  );

  const packFlowData = useMemo(() => {
    if (assetKind !== "pack" || !draft.pack) return { nodes: [] as XYNode[], edges: [] as XYEdge[] };
    const built = buildPackPreviewFlow(draft, server.prefabs, selectedSubNodeId, selectedSubEdgeId);
    return {
      nodes: built.nodes as unknown as XYNode[],
      edges: built.edges.map((e) => ({
        ...e,
        selected: selectedSubEdgeId === e.id,
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: selectedSubEdgeId === e.id ? "var(--theme-accent, #2563EB)" : "var(--edge-default, #8B8374)",
        },
        style: {
          stroke: selectedSubEdgeId === e.id ? "var(--theme-accent, #2563EB)" : "var(--edge-default, #8B8374)",
          strokeWidth: selectedSubEdgeId === e.id ? 2.4 : 1.7,
        },
      })) as XYEdge[],
    };
  }, [assetKind, draft, server.prefabs, selectedSubNodeId, selectedSubEdgeId]);

  const handlePackNodeDragStop = useCallback(
    (_event: unknown, node: XYNode) => {
      mutateEditableDraft((prev) => {
        if (!prev.pack) return prev;
        const nodes = prev.pack.nodes.map((n) =>
          n.localId === node.id
            ? {
                ...n,
                layout: {
                  ...n.layout,
                  x: Math.round(node.position.x / CANVAS_GRID_STEP) * CANVAS_GRID_STEP,
                  y: Math.round(node.position.y / CANVAS_GRID_STEP) * CANVAS_GRID_STEP,
                },
              }
            : n,
        );
        return { ...prev, pack: { ...prev.pack, nodes } };
      });
    },
    [mutateEditableDraft],
  );

  const handlePackConnect = useCallback(
    (conn: Connection) => {
      if (!conn.source || !conn.target || conn.source === conn.target) return;
      mutateEditableDraft((prev) => {
        if (!prev.pack) return prev;
        const newEdge: PrefabPackEdgeDef = {
          fromLocalId: conn.source!,
          toLocalId: conn.target!,
          ...(conn.sourceHandle ? { fromPort: conn.sourceHandle } : {}),
          ...(conn.targetHandle ? { toPort: conn.targetHandle } : {}),
          kind: "required" as EdgeKind,
        };
        return { ...prev, pack: { ...prev.pack, edges: [...prev.pack.edges, newEdge] } };
      });
    },
    [mutateEditableDraft],
  );

  const deletePackTarget = useCallback(
    (target: { nodeId?: string | null; edgeId?: string | null }) => {
      if (target.edgeId) {
        const eid = target.edgeId;
        mutateEditableDraft((prev) => {
          if (!prev.pack) return prev;
          const edges = prev.pack.edges.filter((e, idx) => `pe_${idx}_${e.fromLocalId}_${e.toLocalId}` !== eid);
          return { ...prev, pack: { ...prev.pack, edges } };
        });
        setSelectedSubEdgeId((cur) => (cur === eid ? null : cur));
        return;
      }
      if (target.nodeId) {
        const nid = target.nodeId;
        mutateEditableDraft((prev) => {
          if (!prev.pack) return prev;
          const nodes = prev.pack.nodes.filter((n) => n.localId !== nid);
          const edges = prev.pack.edges.filter((e) => e.fromLocalId !== nid && e.toLocalId !== nid);
          return { ...prev, pack: { nodes, edges } };
        });
        setSelectedSubNodeId((cur) => (cur === nid ? null : cur));
      }
    },
    [mutateEditableDraft, setSelectedSubEdgeId, setSelectedSubNodeId],
  );

  const handleDeletePackSelected = useCallback(() => {
    deletePackTarget({ nodeId: selectedSubNodeId, edgeId: selectedSubEdgeId });
  }, [deletePackTarget, selectedSubNodeId, selectedSubEdgeId]);

  const handleAutoArrangePack = useCallback(() => {
    if (!draft.pack) return;
    mutateEditableDraft((prev) => (prev.pack ? { ...prev, pack: autoArrangePackNodes(prev.pack) } : prev));
    setPackFitViewNonce((n) => n + 1);
    interactionStore.notify(pickLocale(locale, "已自动排列节点包布局", "Auto-arranged Node Pack layout"), "success");
  }, [draft.pack, mutateEditableDraft, setPackFitViewNonce, interactionStore, locale]);

  // ── 统一自定义画布右键菜单分发（零内置只读锁死，操作自动派生副本） ──
  const handleSingleNodeContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      setCanvasContextMenu({
        x: e.clientX,
        y: e.clientY,
        items: [
          {
            key: "toggle-edit-mode",
            label:
              core.stageTool === "interact"
                ? pickLocale(locale, "进入编辑塑形 (E)", "Enter Edit Mode (E)")
                : pickLocale(locale, "退出编辑（返回互动）", "Exit Edit (Interact Mode)"),
            onSelect: () => core.setStageTool(core.stageTool === "interact" ? "select" : "interact"),
          },
          { key: "add-in", label: pickLocale(locale, "+ 添加输入点", "+ Add Input Port"), onSelect: () => handleAddPort("in") },
          { key: "add-out", label: pickLocale(locale, "+ 添加输出点", "+ Add Output Port"), onSelect: () => handleAddPort("out") },
          { key: "reset-view", label: pickLocale(locale, "重置视图 (100%)", "Reset View (100%)"), onSelect: resetStageViewport },
          {
            key: "reset-size",
            label: pickLocale(locale, "重置默认尺寸", "Reset Default Size"),
            onSelect: () => updatePresentation({ w: appearanceSpec.defaultWidth, h: appearanceSpec.defaultHeight }),
          },
        ],
      });
    },
    [core.stageTool, core.setStageTool, handleAddPort, resetStageViewport, updatePresentation, appearanceSpec.defaultWidth, appearanceSpec.defaultHeight, locale, setCanvasContextMenu],
  );

  const handleChamberContextMenu = useCallback(
    (req: MiniCanvasContextRequest) => {
      if (req.target === "pane") {
        setCanvasContextMenu({
          x: req.x,
          y: req.y,
          items: [
            { key: "fit-view", label: pickLocale(locale, "适应视口", "Fit View"), onSelect: req.fitView },
            { key: "auto-arrange", label: pickLocale(locale, "自动排列", "Auto Arrange"), onSelect: handleAutoArrangeChamber },
            { key: "add-in-pin", label: pickLocale(locale, "+ 添加输入引脚", "+ Add Input Pin"), onSelect: () => handleAddPort("in") },
            { key: "add-out-pin", label: pickLocale(locale, "+ 添加输出引脚", "+ Add Output Pin"), onSelect: () => handleAddPort("out") },
          ],
        });
        return;
      }
      const isBus = req.target === "node" && Boolean(req.targetId && isChamberBusUid(req.targetId));
      setCanvasContextMenu({
        x: req.x,
        y: req.y,
        items: [
          {
            key: "delete-selected",
            label: pickLocale(locale, "删除选中节点/连线", "Delete Selected Node / Edge"),
            danger: true,
            disabled: isBus,
            onSelect: () => deleteChamberTarget(req.target === "edge" ? { edgeId: req.targetId } : { nodeId: req.targetId }),
          },
          { key: "fit-view", label: pickLocale(locale, "适应视口", "Fit View"), onSelect: req.fitView },
        ],
      });
    },
    [handleAddPort, handleAutoArrangeChamber, deleteChamberTarget, locale, setCanvasContextMenu],
  );

  const handlePackContextMenu = useCallback(
    (req: MiniCanvasContextRequest) => {
      if (req.target === "pane") {
        setCanvasContextMenu({
          x: req.x,
          y: req.y,
          items: [
            { key: "fit-view", label: pickLocale(locale, "适应视口", "Fit View"), onSelect: req.fitView },
            {
              key: "auto-arrange",
              label: pickLocale(locale, "自动排列", "Auto Arrange"),
              disabled: (draft.pack?.nodes.length ?? 0) === 0,
              onSelect: handleAutoArrangePack,
            },
          ],
        });
        return;
      }
      setCanvasContextMenu({
        x: req.x,
        y: req.y,
        items: [
          {
            key: "delete-selected",
            label: pickLocale(locale, "删除选中节点/连线", "Delete Selected Node / Edge"),
            danger: true,
            onSelect: () => deletePackTarget(req.target === "edge" ? { edgeId: req.targetId } : { nodeId: req.targetId }),
          },
          { key: "fit-view", label: pickLocale(locale, "适应视口", "Fit View"), onSelect: req.fitView },
        ],
      });
    },
    [draft.pack?.nodes.length, handleAutoArrangePack, deletePackTarget, locale, setCanvasContextMenu],
  );

  // ── 选中的预制室 / 节点包内部节点快速编辑 ─────────────────────────
  const selectedChamberNode =
    assetKind === "chamber" && selectedSubNodeId && !isChamberBusUid(selectedSubNodeId)
      ? draft.defaults.subgraph?.inlineGraph?.nodes?.[selectedSubNodeId]
      : undefined;

  const selectedPackNode: PrefabPackNodeDef | undefined =
    assetKind === "pack" && selectedSubNodeId
      ? draft.pack?.nodes.find((n) => n.localId === selectedSubNodeId)
      : undefined;

  const patchSelectedSubNode = useCallback(
    (patch: Partial<NodeConfig>) => {
      if (!selectedSubNodeId) return;
      if (assetKind === "chamber") {
        mutateEditableDraft((prev) => {
          const sub = prev.defaults.subgraph;
          const target = sub?.inlineGraph?.nodes?.[selectedSubNodeId];
          if (!sub?.inlineGraph || !target) return prev;
          const inlineGraph = structuredClone(sub.inlineGraph);
          inlineGraph.nodes[selectedSubNodeId] = { ...target, overrides: { ...target.overrides, ...patch } };
          return { ...prev, defaults: { ...prev.defaults, subgraph: { ...sub, inlineGraph } } };
        });
      } else if (assetKind === "pack") {
        mutateEditableDraft((prev) => {
          if (!prev.pack) return prev;
          const nodes = prev.pack.nodes.map((n) =>
            n.localId === selectedSubNodeId ? { ...n, overrides: { ...n.overrides, ...patch } } : n,
          );
          return { ...prev, pack: { ...prev.pack, nodes } };
        });
      }
    },
    [selectedSubNodeId, assetKind, mutateEditableDraft],
  );

  return {
    animateStageTo, handleStagePointerDownCapture, handleStagePointerDown,
    resizeStateRef, handleStartResize, handleStartPortPerimeterDrag, handleStartRailPortDrag,
    wasRecentPortDrag, portSnapGuide, portDragBadge, railInsertIndicator, crossSideTarget, draggingRailPort,
    addableNodePrefabs, addablePackPrefabs, handleAddNodeToChamber, chamberAddMenuItems,
    handleDropIntoChamber, chamberFlowData, handleChamberNodeDragStop, handleChamberConnect,
    deleteChamberTarget, handleDeleteChamberSelected, handleAddNodeToPack, packAddMenuItems,
    handleDropIntoPack, packFlowData, handlePackNodeDragStop, handlePackConnect,
    deletePackTarget, handleDeletePackSelected, handleAutoArrangePack,
    handleSingleNodeContextMenu, handleChamberContextMenu, handlePackContextMenu,
    selectedChamberNode, selectedPackNode, patchSelectedSubNode,
  };
}

export type PrefabFactoryCanvas = ReturnType<typeof usePrefabFactoryCanvas>;
export type PrefabFactoryCtx = PrefabFactoryCore & PrefabFactoryCanvas;
