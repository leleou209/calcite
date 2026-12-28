/**
 * U04 Layer 4 · ReactFlow canvas click, context-menu, group/node drag, collection-merge & marquee selection handlers.
 * Extracted from `FlowCanvas.tsx` to preserve strict `[AG-13d]` maintainability headroom with 100% identical behavior.
 */
import { useCallback, type MouseEvent as ReactMouseEvent } from "react";
import type { Edge, OnNodeDrag } from "@xyflow/react";
import { readInspectorAutoOpen } from "../../../lib/canvas-prefs.ts";
import { FLOW_NODE_HEIGHT, FLOW_NODE_WIDTH, type FlowNodeData } from "../../../lib/flow-graph.ts";
import { isChamberBusUid } from "../../../lib/port-wiring.ts";
import type { Layout, Topology } from "../../../types.ts";
import type { FlowCanvasCtx } from "../view/canvas-ctx-type.ts";
import type { CalciteGroupNodeData, CanvasNode } from "../view/canvas-types.ts";

export interface CanvasNodeDragAndContextHandlers {
  onNodeClick: (event: ReactMouseEvent, node: CanvasNode) => void;
  onNodeDoubleClick: (event: ReactMouseEvent, node: CanvasNode) => void;
  onEdgeClick: (event: ReactMouseEvent, edge: Edge) => void;
  onEdgeDoubleClick: (event: ReactMouseEvent, edge: Edge) => void;
  onPaneClick: (event: ReactMouseEvent) => void;
  onPaneContextMenu: (event: MouseEvent | ReactMouseEvent) => void;
  onNodeContextMenu: (event: ReactMouseEvent, node: CanvasNode) => void;
  onEdgeContextMenu: (event: ReactMouseEvent, edge: Edge) => void;
  onNodeDragStart: OnNodeDrag<CanvasNode>;
  onNodeDrag: OnNodeDrag<CanvasNode>;
  onNodeDragStop: OnNodeDrag<CanvasNode>;
  onSelectionStart: () => void;
  onSelectionEnd: () => void;
}

export function useCanvasNodeDragAndContext(ctx: FlowCanvasCtx): CanvasNodeDragAndContextHandlers {
  const {
    mode, inChamber, built, layoutStore, interactionStore, propsRef,
    editingDesignNodeUid, setEditingDesignNodeUid, setChamberPath, setContextMenu, setWireDropMenu, setNodes,
    preClickSelectionRef, marqueeDraggingRef, lastPaneClickRef, fitCanvasViewRef, groupDragRef,
    screenToFlowPosition, getNode, openPaletteAtClientPoint, insertRerouteOnEdge, placeArmedPrefab,
    mergeNodeIntoCollection, mutateActiveChamber,
  } = ctx;

  const onNodeClick = useCallback(
    (event: ReactMouseEvent, node: CanvasNode) => {
      setContextMenu(null);
      lastPaneClickRef.current = null;
      if (node.type === "calciteGroup") return;
      if (event.shiftKey || event.ctrlKey || event.metaKey) {
        const base = preClickSelectionRef.current ?? interactionStore.getSnapshot().selectedNodeUids;
        preClickSelectionRef.current = null;
        const next = base.includes(node.id)
          ? base.filter((id: string) => id !== node.id)
          : [...base, node.id];
        interactionStore.setSelectedNodes(next);
        return;
      }
      preClickSelectionRef.current = null;
      interactionStore.selectNode(node.id);
      if (readInspectorAutoOpen()) propsRef.current.onOpenInspector?.(node.id);
    },
    [interactionStore, preClickSelectionRef, propsRef, setContextMenu],
  );

  const onNodeDoubleClick = useCallback(
    (_event: ReactMouseEvent, node: CanvasNode) => {
      setContextMenu(null);
      lastPaneClickRef.current = null;
      if (node.type === "calciteGroup") return;
      const data = node.data as FlowNodeData;
      if (data.isChamber) {
        setEditingDesignNodeUid(null);
        interactionStore.selectNode(null);
        setChamberPath((prev) => [...prev, node.id]);
        setTimeout(() => fitCanvasViewRef.current({ duration: 180 }), 60);
        return;
      }
      interactionStore.selectNode(node.id);
      propsRef.current.onOpenInspector?.(node.id, data.isChamberBus ? "io" : undefined);
    },
    [fitCanvasViewRef, interactionStore, propsRef, setChamberPath, setContextMenu, setEditingDesignNodeUid],
  );

  const onEdgeClick = useCallback(
    (_event: ReactMouseEvent, edge: Edge) => {
      setContextMenu(null);
      interactionStore.selectEdge(edge.id);
      const rightDockOpen =
        typeof document !== "undefined" &&
        Boolean(document.querySelector('.app-main-shell.ai-drawer-open, [data-testid="ai-assistant-drawer"].is-open'));
      if (!rightDockOpen) {
        propsRef.current.onOpenEdgeInspector?.(edge.id);
      }
    },
    [interactionStore, propsRef, setContextMenu],
  );

  const onEdgeDoubleClick = useCallback(
    (_event: ReactMouseEvent, edge: Edge) => {
      setContextMenu(null);
      void insertRerouteOnEdge(edge.id);
    },
    [insertRerouteOnEdge, setContextMenu],
  );

  const onPaneClick = useCallback(
    (event: ReactMouseEvent) => {
      setContextMenu(null);
      setWireDropMenu(null);
      preClickSelectionRef.current = null;
      if (editingDesignNodeUid) setEditingDesignNodeUid(null);
      const targetEl = event.target instanceof Element ? event.target : null;
      const isEmptyPane = Boolean(
        targetEl &&
          targetEl.closest(".react-flow__pane") &&
          !targetEl.closest(".react-flow__node, .react-flow__edge, .react-flow__panel, .react-flow__controls, .react-flow__minimap"),
      );
      if (mode === "studio" && isEmptyPane) {
        if (event.detail === 2) {
          openPaletteAtClientPoint(event.clientX, event.clientY);
          return;
        }
        // @xyflow/react v13 在 selectionOnDrag=true 时通过 pointerup 触发 onPaneClick，PointerEvent.detail 恒为 0
        if (event.detail === 0) {
          const now = Date.now();
          const prev = lastPaneClickRef.current;
          if (prev && now - prev.time <= 400 && Math.hypot(event.clientX - prev.x, event.clientY - prev.y) <= 8) {
            openPaletteAtClientPoint(event.clientX, event.clientY);
            return;
          }
          lastPaneClickRef.current = { time: now, x: event.clientX, y: event.clientY };
        } else {
          lastPaneClickRef.current = null;
        }
      }
      void placeArmedPrefab(event.clientX, event.clientY);
    },
    [editingDesignNodeUid, lastPaneClickRef, mode, openPaletteAtClientPoint, placeArmedPrefab, preClickSelectionRef, setContextMenu, setEditingDesignNodeUid, setWireDropMenu],
  );

  const onPaneContextMenu = useCallback(
    (event: MouseEvent | ReactMouseEvent) => {
      event.preventDefault();
      setContextMenu({
        kind: "pane",
        x: event.clientX,
        y: event.clientY,
        flowPoint: screenToFlowPosition({ x: event.clientX, y: event.clientY }),
      });
    },
    [screenToFlowPosition, setContextMenu],
  );

  const onNodeContextMenu = useCallback(
    (event: ReactMouseEvent, node: CanvasNode) => {
      event.preventDefault();
      if (node.type === "calciteGroup") return;
      const curSel = interactionStore.getSnapshot().selectedNodeUids;
      if (!curSel.includes(node.id)) interactionStore.selectNode(node.id);
      const isWiringCtx = node.type === "wiring";
      const data = node.data as FlowNodeData;
      const effectiveSelCount = curSel.includes(node.id)
        ? curSel.filter((id) => !isChamberBusUid(id)).length
        : 1;
      setContextMenu({
        kind: "node",
        x: event.clientX,
        y: event.clientY,
        nodeUid: node.id,
        label: data.label,
        shape: isWiringCtx ? "compact" : (data.shape ?? "card"),
        orientation: isWiringCtx ? 0 : (data.orientation ?? 0),
        pinned: isWiringCtx ? false : data.pinned,
        execMode: isWiringCtx ? undefined : data.execMode,
        isExecutable: isWiringCtx ? false : data.isExecutable,
        isBoardNode: isWiringCtx ? false : data.isBoardNode,
        hasImageMedia: isWiringCtx ? false : (data.mediaPreviewKind === "image" && Boolean(data.mediaPreviewUrl)),
        nodeClass: isWiringCtx ? "wiring" : data.nodeClass,
        verifierMode: isWiringCtx ? undefined : data.classCard?.verifierMode,
        collapsed: isWiringCtx ? false : Boolean(data.collapsed),
        isChamber: isWiringCtx ? false : data.isChamber,
        isChamberBus: isWiringCtx ? undefined : data.isChamberBus,
        inChamber,
        selectedCount: effectiveSelCount,
      });
    },
    [inChamber, interactionStore, setContextMenu],
  );

  const onEdgeContextMenu = useCallback(
    (event: ReactMouseEvent, edge: Edge) => {
      event.preventDefault();
      interactionStore.selectEdge(edge.id);
      const edgeKind = (edge.data as { kind?: "required" | "optional" | "conditional" | "reject" | "error" } | undefined)?.kind ?? "required";
      setContextMenu({ kind: "edge", x: event.clientX, y: event.clientY, edgeId: edge.id, edgeKind });
    },
    [interactionStore, setContextMenu],
  );

  const onNodeDragStart = useCallback<OnNodeDrag<CanvasNode>>(
    (_event, node) => {
      lastPaneClickRef.current = null;
      if (node.type !== "calciteGroup") {
        groupDragRef.current = null;
        return;
      }
      const groupId = (node.data as CalciteGroupNodeData).groupId;
      const group = layoutStore.getSnapshot().groups[groupId];
      if (!group) return;
      const { x, y, w, h } = group.rect;
      const enclosedUids: string[] = [];
      const startNodePositions: Record<string, { x: number; y: number }> = {};
      for (const bn of built.nodes) {
        const cx = bn.position.x + bn.width / 2;
        const cy = bn.position.y + bn.height / 2;
        if (cx >= x && cx <= x + w && cy >= y && cy <= y + h) {
          enclosedUids.push(bn.id);
          startNodePositions[bn.id] = { x: bn.position.x, y: bn.position.y };
        }
      }
      groupDragRef.current = { groupId, startX: node.position.x, startY: node.position.y, enclosedUids, startNodePositions };
    },
    [built.nodes, groupDragRef, layoutStore],
  );

  const onNodeDrag = useCallback<OnNodeDrag<CanvasNode>>(
    (_event, node) => {
      if (node.type !== "calciteGroup") return;
      const drag = groupDragRef.current;
      if (!drag || drag.enclosedUids.length === 0) return;
      const dx = node.position.x - drag.startX;
      const dy = node.position.y - drag.startY;
      const enclosedSet = new Set(drag.enclosedUids);
      setNodes((prev: CanvasNode[]) =>
        prev.map((item: CanvasNode) => {
          if (!enclosedSet.has(item.id)) return item;
          const startPos = drag.startNodePositions[item.id];
          return startPos ? { ...item, position: { x: startPos.x + dx, y: startPos.y + dy } } : item;
        }),
      );
    },
    [groupDragRef, setNodes],
  );

  const onNodeDragStop = useCallback<OnNodeDrag<CanvasNode>>(
    (_event, node, draggedNodes) => {
      preClickSelectionRef.current = null;
      if (node.type === "calciteGroup") {
        const drag = groupDragRef.current;
        groupDragRef.current = null;
        if (drag) {
          const dx = node.position.x - drag.startX;
          const dy = node.position.y - drag.startY;
          if (dx !== 0 || dy !== 0) {
            layoutStore.moveGroupWithNodes(drag.groupId, dx, dy, drag.enclosedUids, { persist: true, recordUndo: true });
          }
        }
        return;
      }
      const movingNodes = (Array.isArray(draggedNodes) && draggedNodes.length > 0 ? draggedNodes : [node]).filter(
        (item) => item.type !== "calciteGroup",
      );
      if (movingNodes.length === 1) {
        const single = movingNodes[0]!;
        const sourceWidth = single.measured?.width ?? single.width ?? 240;
        const sourceHeight = single.measured?.height ?? single.height ?? 160;
        const sourceCenterX = single.position.x + sourceWidth / 2;
        const sourceCenterY = single.position.y + sourceHeight / 2;
        const dropTarget = built.nodes.find((candidate: { id: string; data: FlowNodeData }) => {
          if (candidate.id === single.id || candidate.data.nodeClass !== "collection") return false;
          const current = getNode(candidate.id);
          if (!current) return false;
          const width = current.measured?.width ?? current.width ?? 320;
          const height = current.measured?.height ?? current.height ?? 240;
          return (
            sourceCenterX >= current.position.x &&
            sourceCenterX <= current.position.x + width &&
            sourceCenterY >= current.position.y &&
            sourceCenterY <= current.position.y + height
          );
        });
        if (dropTarget) {
          void mergeNodeIntoCollection(single.id, dropTarget.id).then((ok: boolean) => {
            if (!ok) {
              layoutStore.setNodesPositions(
                { [single.id]: { x: single.position.x, y: single.position.y } },
                { persist: true, recordUndo: true },
              );
            }
          });
          return;
        }
      }
      if (inChamber) {
        void mutateActiveChamber((chamberCtx: { graph: Topology; layout?: Layout }) => {
          const patchedNodes = { ...(chamberCtx.layout?.nodes ?? {}) };
          for (const item of movingNodes) {
            const prevEntry = patchedNodes[item.id] ?? {
              x: item.position.x,
              y: item.position.y,
              w: FLOW_NODE_WIDTH,
              h: FLOW_NODE_HEIGHT,
            };
            patchedNodes[item.id] = { ...prevEntry, x: item.position.x, y: item.position.y };
          }
          const nextLayout = chamberCtx.layout
            ? { ...chamberCtx.layout, nodes: patchedNodes }
            : { schemaVersion: 1 as const, graphId: chamberCtx.graph.id, nodes: patchedNodes };
          return { graph: chamberCtx.graph, layout: nextLayout };
        }, movingNodes.length > 1 ? `移动子流程内 ${movingNodes.length} 个节点` : `移动子流程内 ${node.id}`);
        return;
      }
      const existingNodes = layoutStore.getSnapshot().nodes;
      const updates: Record<string, { x: number; y: number }> = {};
      let movedAny = false;
      for (const item of movingNodes) {
        const prev = existingNodes[item.id];
        if (!prev || prev.x !== item.position.x || prev.y !== item.position.y) movedAny = true;
        updates[item.id] = { x: item.position.x, y: item.position.y };
      }
      if (!movedAny) return;
      layoutStore.setNodesPositions(updates, { persist: true, recordUndo: true });
    },
    [built.nodes, getNode, groupDragRef, inChamber, layoutStore, mergeNodeIntoCollection, mutateActiveChamber, preClickSelectionRef],
  );

  const onSelectionStart = useCallback(() => {
    marqueeDraggingRef.current = true;
  }, [marqueeDraggingRef]);

  const onSelectionEnd = useCallback(() => {
    marqueeDraggingRef.current = false;
    queueMicrotask(() => {
      if (marqueeDraggingRef.current) return;
      const selSet = new Set(interactionStore.getSnapshot().selectedNodeUids);
      setNodes((prev: CanvasNode[]) => {
        let changed = false;
        const next = prev.map((n: CanvasNode) => {
          const nextSelected = n.type === "calcite" || n.type === "wiring" ? selSet.has(n.id) : false;
          if (Boolean(n.selected) === nextSelected) return n;
          changed = true;
          return { ...n, selected: nextSelected };
        });
        return changed ? next : prev;
      });
    });
  }, [interactionStore, marqueeDraggingRef, setNodes]);

  return {
    onNodeClick, onNodeDoubleClick, onEdgeClick, onEdgeDoubleClick,
    onPaneClick, onPaneContextMenu, onNodeContextMenu, onEdgeContextMenu,
    onNodeDragStart, onNodeDrag, onNodeDragStop, onSelectionStart, onSelectionEnd,
  };
}
