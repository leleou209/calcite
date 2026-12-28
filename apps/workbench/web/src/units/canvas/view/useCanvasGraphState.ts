/**
 * U04 Layer 6 · Group nodes, combined canvasNodes, ReactFlow state sync, edges & relay peek arc geometry.
 */
import type { FlowCanvasCtx } from "./canvas-ctx-type.ts";
import { pickLocale } from "../../../lib/i18n.ts";
import { type FlowEdgeRunState } from "../../../lib/flow-graph.ts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useNodesState } from "@xyflow/react";
import { computeRelayPortalArc, normalizeRelayGroupKey } from "../../../lib/wiring-ui.ts";
import { GROUP_COLORS, newUid, nodeDataValuesEqual } from "../interaction/canvas-selection.ts";
import {
  computeCanvasLensCounts,
  matchesCanvasFilterLens,
  type CanvasFilterLens,
} from "./CanvasFilterLensBar.tsx";
import {
  PIN_MEDIA_REFERENCE_EVENT,
  resolveReferencePrefabForAsset,
  type RunMediaAssetItem,
} from "../../../features/resources/run-media-types.ts";
import type { CalciteGroupNodeType, CanvasNode, RelayPeekArcItem } from "./canvas-types.ts";
import { toXYEdge } from "./canvas-nodes-and-edges.tsx";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useCanvasGraphState(ctx: FlowCanvasCtx) {
  const {
    flowNodes,
    built,
    activeTopology,
    activeLayoutNodes,
    relayGroupByKey,
    activePeekRelayGroupKey,
    inChamber,
    layoutState,
    layoutStore,
    interactionStore,
    inter,
    prevCanvasNodeCacheRef,
    latestNodeCallbacksRef,
    stableNodeWrappersRef,
    props,
    mode,
    locale,
  localeRef,
  marqueeDraggingRef,
  fitCanvasViewRef,
  topology,
  wiringRuntimeFlow,
  displayedRunView,
  prefabsById,
  prefabsByIdRef,
  activeTopologyRef,
  applyOpsRef,
} = ctx;

  const [filterLens, setFilterLens] = useState<CanvasFilterLens>("all");
  const [filterLensOpen, setFilterLensOpen] = useState(false);

  const lensCounts = useMemo(
    () => computeCanvasLensCounts(activeTopology, displayedRunView, prefabsById),
    [activeTopology, displayedRunView, prefabsById],
  );

  const lensDimmedUids = useMemo(() => {
    const dimmed = new Set<string>();
    if (filterLens === "all") return dimmed;
    for (const node of Object.values(activeTopology.nodes)) {
      if (node.lifecycle !== "active") continue;
      if (!matchesCanvasFilterLens(filterLens, node, activeTopology, displayedRunView, prefabsById)) {
        dimmed.add(node.uid);
      }
    }
    return dimmed;
  }, [filterLens, activeTopology, displayedRunView, prefabsById]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPinMedia = (event: Event) => {
      const detail = (event as CustomEvent<{ asset?: RunMediaAssetItem }>).detail;
      const asset = detail?.asset;
      if (!asset?.uri) return;
      const topo = activeTopologyRef.current;
      const preferredPrefab = resolveReferencePrefabForAsset(asset.kind);
      const hasPrefab = Boolean(prefabsByIdRef.current[preferredPrefab]);
      const uid = newUid("ref");
      const occupied = Object.values(layoutStore.getSnapshot().nodes);
      let posX = 120;
      let posY = occupied.length > 0 ? 390 : 120;
      for (let attempt = 0; attempt < 24; attempt++) {
        const overlaps = occupied.some((p) => Math.abs(p.x - posX) < 280 && Math.abs(p.y - posY) < 220);
        if (!overlaps) break;
        posX += 300;
        if (posX > 1080) {
          posX = 120;
          posY += 240;
        }
      }
      const overrides: Record<string, unknown> = {
        label: asset.name,
        source: { mode: "file", path: asset.uri },
      };
      const op = hasPrefab
        ? { op: "instantiate_prefab", prefabId: preferredPrefab, uid, overrides }
        : { op: "add_custom_node", uid, primitive: "source", config: overrides };
      layoutStore.setNodePosition(uid, posX, posY, { persist: true });
      void applyOpsRef.current?.([op], `钉住参考素材「${asset.name}」`).then((ok) => {
        if (!ok) {
          layoutStore.removeNode(uid, { persist: true });
          return;
        }
        interactionStore.selectNode(uid);
        if (topo) {
          interactionStore.notify(
            pickLocale(localeRef.current, `已将「${asset.name}」添加为画布参考节点`, `Pinned "${asset.name}" as reference node`),
            "success",
          );
        }
      });
    };
    window.addEventListener(PIN_MEDIA_REFERENCE_EVENT, onPinMedia as EventListener);
    return () => window.removeEventListener(PIN_MEDIA_REFERENCE_EVENT, onPinMedia as EventListener);
  }, [activeTopologyRef, applyOpsRef, interactionStore, layoutStore, localeRef, prefabsByIdRef]);

  const groupNodes = useMemo<CalciteGroupNodeType[]>(() => {
    if (inChamber) return [];
    const groups = layoutState.groups ?? {};
    return Object.values(groups)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((group) => ({
        id: `group:${group.id}`,
        type: "calciteGroup" as const,
        position: { x: group.rect.x, y: group.rect.y },
        width: group.rect.w,
        height: group.rect.h,
        style: { width: group.rect.w, height: group.rect.h },
        zIndex: 0,
        selectable: false,
        focusable: false,
        connectable: false,
        draggable: mode === "studio",
        dragHandle: ".calcite-group-frame-head",
        data: {
          groupId: group.id,
          title: group.label,
          color: group.color || GROUP_COLORS[0],
          onRename: (nextTitle: string) => {
            const latest = layoutStore.getSnapshot().groups[group.id];
            if (!latest) return;
            layoutStore.upsertGroup({ ...latest, label: nextTitle }, { persist: true });
          },
          onCycleColor: () => {
            const latest = layoutStore.getSnapshot().groups[group.id];
            if (!latest) return;
            const curIdx = GROUP_COLORS.indexOf((latest.color || GROUP_COLORS[0]) as (typeof GROUP_COLORS)[number]);
            const nextColor = GROUP_COLORS[(curIdx + 1) % GROUP_COLORS.length];
            layoutStore.upsertGroup({ ...latest, color: nextColor }, { persist: true });
          },
          onUngroup: () => {
            layoutStore.removeGroup(group.id, { persist: true });
            interactionStore.notify(
              pickLocale(
                localeRef.current,
                `已取消分组「${group.label}」（框内节点已保留）`,
                `Ungrouped "${group.label}" (nodes preserved)`,
              ),
              "info",
            );
          },
        },
      }));
  }, [inChamber, layoutState.groups, mode, layoutStore, interactionStore]);

  const canvasNodes = useMemo<CanvasNode[]>(() => {
    const rawList: CanvasNode[] = [...groupNodes, ...flowNodes];
    const nextCache = new Map<string, CanvasNode>();
    const activeIds = new Set<string>();
    const stabilized = rawList.map((rawNode) => {
      activeIds.add(rawNode.id);
      const rawData = rawNode.data as Record<string, unknown>;
      let latestMap = latestNodeCallbacksRef.current.get(rawNode.id);
      if (!latestMap) {
        latestMap = {};
        latestNodeCallbacksRef.current.set(rawNode.id, latestMap);
      }
      let wrapperMap = stableNodeWrappersRef.current.get(rawNode.id);
      if (!wrapperMap) {
        wrapperMap = {};
        stableNodeWrappersRef.current.set(rawNode.id, wrapperMap);
      }
      const nextData: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawData)) {
        if (typeof v === "function") {
          latestMap[k] = v as (...args: unknown[]) => unknown;
          if (!wrapperMap[k]) {
            const nodeId = rawNode.id;
            const cbKey = k;
            wrapperMap[k] = (...args: unknown[]) =>
              latestNodeCallbacksRef.current.get(nodeId)?.[cbKey]?.(...args);
          }
          nextData[k] = wrapperMap[k];
        } else {
          if (k in latestMap) delete latestMap[k];
          nextData[k] = v;
        }
      }
      const nextClassName = lensDimmedUids.has(rawNode.id)
        ? `${rawNode.className ? `${rawNode.className} ` : ""}is-lens-dimmed`
        : rawNode.className;
      const prevNode = prevCanvasNodeCacheRef.current.get(rawNode.id);
      if (
        prevNode &&
        prevNode.type === rawNode.type &&
        prevNode.className === nextClassName &&
        prevNode.position.x === rawNode.position.x &&
        prevNode.position.y === rawNode.position.y &&
        prevNode.width === rawNode.width &&
        prevNode.height === rawNode.height &&
        prevNode.zIndex === rawNode.zIndex &&
        prevNode.draggable === rawNode.draggable &&
        prevNode.selectable === rawNode.selectable &&
        prevNode.connectable === rawNode.connectable &&
        prevNode.dragHandle === rawNode.dragHandle &&
        nodeDataValuesEqual(prevNode.style, rawNode.style, 0) &&
        nodeDataValuesEqual(prevNode.data, nextData, 0)
      ) {
        nextCache.set(rawNode.id, prevNode);
        return prevNode;
      }
      const nextNode = {
        ...rawNode,
        className: nextClassName,
        data: nextData,
      } as CanvasNode;
      nextCache.set(rawNode.id, nextNode);
      return nextNode;
    });
    prevCanvasNodeCacheRef.current = nextCache;
    for (const id of latestNodeCallbacksRef.current.keys()) {
      if (!activeIds.has(id)) {
        latestNodeCallbacksRef.current.delete(id);
        stableNodeWrappersRef.current.delete(id);
      }
    }
    return stabilized;
  }, [groupNodes, flowNodes, lensDimmedUids]);

  const [nodes, setNodes, onNodesChange] = useNodesState<CanvasNode>([]);

  // Effect 1：仅在图拓扑/布局节点集合变化时同步，严格保留 React Flow 内部 measured / dragging / position 与当前选中态；
  // 未变更节点直接复用 prevNode 引用，确保 React.memo(CalciteFlowNode) 真正命中。
  useEffect(() => {
    const selSet = new Set(interactionStore.getSnapshot().selectedNodeUids);
    const isMarquee = marqueeDraggingRef.current;
    setNodes((prev) => {
      const prevById = new Map<string, CanvasNode>();
      for (const n of prev) {
        prevById.set(n.id, n);
      }
      let anyChanged = prev.length !== canvasNodes.length;
      const next = canvasNodes.map((nextNode, idx) => {
        const prevNode = prevById.get(nextNode.id);
        const isSelected =
          nextNode.type === "calcite" || nextNode.type === "wiring"
            ? (isMarquee && prevNode ? Boolean(prevNode.selected) : selSet.has(nextNode.id))
            : false;
        if (
          prevNode &&
          !prevNode.dragging &&
          prevNode.type === nextNode.type &&
          prevNode.className === nextNode.className &&
          prevNode.data === nextNode.data &&
          prevNode.position.x === nextNode.position.x &&
          prevNode.position.y === nextNode.position.y &&
          prevNode.width === nextNode.width &&
          prevNode.height === nextNode.height &&
          prevNode.style === nextNode.style &&
          prevNode.zIndex === nextNode.zIndex &&
          prevNode.draggable === nextNode.draggable &&
          Boolean(prevNode.selected) === isSelected
        ) {
          if (prev[idx] !== prevNode) anyChanged = true;
          return prevNode;
        }
        anyChanged = true;
        const measuredPatch = prevNode?.measured ? { measured: prevNode.measured } : {};
        if (prevNode?.dragging) {
          return {
            ...nextNode,
            ...measuredPatch,
            position: prevNode.position,
            dragging: true,
            selected: isSelected,
          };
        }
        return {
          ...nextNode,
          ...measuredPatch,
          selected: isSelected,
        };
      });
      return anyChanged ? next : prev;
    });
  }, [canvasNodes, interactionStore, setNodes]);

  // Effect 2：选中态轻量增量同步（框选拖拽进行中绝不覆盖 React Flow 实时框选态；未变更节点零重建、零清空 measured）
  useEffect(() => {
    if (marqueeDraggingRef.current) return;
    const selSet = new Set(inter.selectedNodeUids);
    setNodes((prev) => {
      let changed = false;
      const next = prev.map((n) => {
        const nextSelected = n.type === "calcite" || n.type === "wiring" ? selSet.has(n.id) : false;
        if (Boolean(n.selected) === nextSelected) return n;
        changed = true;
        return { ...n, selected: nextSelected };
      });
      return changed ? next : prev;
    });
  }, [inter.selectedNodeUids, setNodes]);

  // 切图后等首屏节点就位再适配视图（React Flow 的 fitView 只在初始化时跑一次）。
  useEffect(() => {
    const timer = setTimeout(() => {
      fitCanvasViewRef.current({ duration: 0 });
    }, 90);
    return () => clearTimeout(timer);
  }, [topology.id]);

  const xEdges = useMemo(
    () =>
      built.edges.map((edge) => {
        if (wiringRuntimeFlow.activeEdgeIds.has(edge.id) && edge.data.flowState !== "flowing") {
          const flowingEdge = {
            ...edge,
            animated: true,
            className: (edge.className ?? "").replace(/\bedge-flow-\w+\b/, "edge-flow-flowing"),
            data: { ...edge.data, active: true, flowState: "flowing" as FlowEdgeRunState },
          };
          return toXYEdge(flowingEdge, edge.id === inter.selectedEdgeId, locale);
        }
        return toXYEdge(edge, edge.id === inter.selectedEdgeId, locale);
      }),
    [built.edges, inter.selectedEdgeId, wiringRuntimeFlow.activeEdgeIds, locale],
  );

  /** 当前悬停/选中传线盒组对应的传送门引导光弧几何列表（单调二次拱弧，杜绝反向折返外凸）。 */
  const relayPeekArcs = useMemo<RelayPeekArcItem[]>(() => {
    if (!activePeekRelayGroupKey) return [];
    const group = relayGroupByKey.get(activePeekRelayGroupKey);
    if (!group || group.relayInUids.length === 0 || group.relayOutUids.length === 0) return [];
    const arcs: RelayPeekArcItem[] = [];
    const posById = new Map<string, { x: number; y: number; w: number; h: number }>();
    for (const n of nodes) {
      if (n.type !== "wiring") continue;
      posById.set(n.id, {
        x: n.position.x,
        y: n.position.y,
        w: n.measured?.width ?? activeLayoutNodes[n.id]?.w ?? 192,
        h: n.measured?.height ?? activeLayoutNodes[n.id]?.h ?? 104,
      });
    }
    const shortName = group.groupName.length > 10 ? `${group.groupName.slice(0, 9)}…` : group.groupName;
    const portalLabel = `P${group.portalIndex} · ${shortName}`;
    for (const inUid of group.relayInUids) {
      const a = posById.get(inUid);
      if (!a) continue;
      group.relayOutUids.forEach((outUid, outIdx) => {
        const b = posById.get(outUid);
        if (!b) return;
        const geom = computeRelayPortalArc(a, b, outIdx);
        arcs.push({
          id: `${inUid}->${outUid}`,
          ...geom,
          color: group.color,
          portalLabel: outIdx === 0 ? portalLabel : `P${group.portalIndex}`,
        });
      });
    }
    return arcs;
  }, [activePeekRelayGroupKey, relayGroupByKey, nodes, activeLayoutNodes]);

  const onSelectionChange = useCallback(
    ({ nodes: selNodes }: { nodes: CanvasNode[] }) => {
      const nextIds = selNodes.filter((n) => n.type !== "calciteGroup").map((n) => n.id);
      const curIds = interactionStore.getSnapshot().selectedNodeUids;
      if (nextIds.length === curIds.length && nextIds.every((id, idx) => id === curIds[idx])) return;
      if (nextIds.length === 0) interactionStore.setSelectedNodes([]);
      else if (nextIds.length === 1) interactionStore.selectNode(nextIds[0]!);
      else interactionStore.setSelectedNodes(nextIds);
    },
    [interactionStore],
  );

  return {
    groupNodes,
    canvasNodes,
    nodes,
    setNodes,
    onNodesChange,
    onSelectionChange,
    xEdges,
    relayPeekArcs,
    filterLens,
    setFilterLens,
    filterLensOpen,
    setFilterLensOpen,
    lensCounts,
  };
}
