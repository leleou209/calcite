/**
 * U04 Layer 4 · Wrap selection into chamber, save selection as pack/chamber prefab & chamber bus pin management.
 */
import type { FlowCanvasCtx } from "../view/canvas-ctx-type.ts";
import { FLOW_NODE_WIDTH, FLOW_NODE_HEIGHT } from "../../../lib/flow-graph.ts";
import { type Prefab, type Layout } from "../../../types.ts";
import { useRef } from "react";
import { useCallback } from "react";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  getChamberBusPinUsage,
  isChamberBusUid,
  syncChamberPorts,
  wrapSelectionIntoChamber,
} from "../../../lib/port-wiring.ts";
import { makeUniqueWorkspacePrefabId } from "../../../lib/prefab-runtime-meta.ts";
import { pickLocale } from "../../../lib/i18n.ts";
import type { EdgeDef, LayoutEntry, NodeInstance, PortDef, PrefabPackEdgeDef, PrefabPackNodeDef } from "../../../types.ts";
import { extractPresentationPatch, newUid } from "./canvas-selection.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useCanvasChamberMutations(ctx: FlowCanvasCtx) {
  const {
    activeTopologyRef,
    chamberPathRef,
    layoutStore,
    prefabsByIdRef,
    interactionStore,
    localeRef,
    applyOps,
    mutateActiveChamber,
    setChamberPath,
    topologyRef,
    transport,
    propsRef,
    onRefresh,
    addChamberBusPinRef,
    removeChamberBusPinRef,
    mode,
  activeTopology,
  prefabs,
  inChamber,
  topology,
  built,
  confirmDialog,
  activeLayoutNodes,
} = ctx;

  const wrapSelectedIntoChamber = useCallback(
    async (anchorUid: string): Promise<void> => {
      if (mode !== "studio") return;
      const curSel = interactionStore.getSnapshot().selectedNodeUids.filter((id) => !isChamberBusUid(id) && Boolean(activeTopology.nodes[id]));
      const targetUids = curSel.includes(anchorUid) && curSel.length > 0 ? curSel : [anchorUid].filter((id) => !isChamberBusUid(id));
      if (targetUids.length === 0) return;
      const chamberUid = `chamber_${newUid("c").split("_")[1]}`;
      const label =
        targetUids.length === 1
          ? (() => {
              const targetNode = activeTopology.nodes[targetUids[0]!];
              const targetPrefab = targetNode?.prefabId ? prefabs.find((p) => p.id === targetNode.prefabId) : undefined;
              const baseName = String(targetNode?.overrides.label || targetPrefab?.name || targetUids[0]);
              return pickLocale(localeRef.current, `${baseName} · 子流程`, `${baseName} · Subflow`);
            })()
          : pickLocale(localeRef.current, `子流程 (${targetUids.length} 步骤)`, `Subflow (${targetUids.length} steps)`);

      if (inChamber) {
        const ok = await mutateActiveChamber((ctx) => {
          const wrapped = wrapSelectionIntoChamber({
            topology: ctx.graph,
            layout: ctx.layout,
            selectedUids: targetUids,
            chamberUid,
            chamberLabel: label,
          });
          return { graph: wrapped.topology, layout: wrapped.layout };
        }, `打包子流程 ${label}`);
        if (ok) {
          interactionStore.selectNode(chamberUid);
          interactionStore.notify(
            pickLocale(localeRef.current, `已打包为子流程「${label}」`, `Packed into subflow "${label}"`),
            "success",
          );
        }
        return;
      }

      const wrapped = wrapSelectionIntoChamber({
        topology,
        layout: layoutStore.toLayout(),
        selectedUids: targetUids,
        chamberUid,
        chamberLabel: label,
      });
      const chamberNode = wrapped.topology.nodes[chamberUid];
      if (!chamberNode) return;
      const chamberPos = wrapped.layout?.nodes[chamberUid];
      if (chamberPos) {
        layoutStore.setNodesPositions({ [chamberUid]: chamberPos }, { persist: true });
        await layoutStore.flush();
      }
      const wrappedSet = new Set(targetUids);
      const ops: Array<Record<string, unknown>> = [
        {
          op: "add_custom_node",
          uid: chamberUid,
          primitive: "subgraph",
          config: chamberNode.overrides,
        },
      ];
      // 删除原跨越/内部旧边，补齐重连到新子流程外壳的边界边，再归档原外层散点
      for (const oldEdge of Object.values(topology.edges)) {
        if (!oldEdge.enabled) continue;
        if (wrappedSet.has(oldEdge.from) || wrappedSet.has(oldEdge.to)) {
          ops.push({ op: "delete_edge", id: oldEdge.id });
        }
      }
      for (const newEdge of Object.values(wrapped.topology.edges)) {
        if (newEdge.from === chamberUid || newEdge.to === chamberUid) {
          ops.push({ op: "add_edge", edge: newEdge });
        }
      }
      for (const uid of targetUids) {
        ops.push({ op: "archive_node", uid, reason: `封装进子流程 ${chamberUid}` });
      }
      const ok = await applyOps(ops, `打包 ${targetUids.length} 个节点为子流程「${label}」`);
      if (ok) {
        interactionStore.selectNode(chamberUid);
        interactionStore.notify(
          pickLocale(
            localeRef.current,
            `已打包为子流程「${label}」（双击进入编辑）`,
            `Packed into subflow "${label}" (double-click to enter)`,
          ),
          "success",
        );
      } else {
        layoutStore.removeNode(chamberUid, { persist: true });
        await layoutStore.flush();
      }
    },
    [mode, interactionStore, activeTopology, prefabs, inChamber, mutateActiveChamber, topology, layoutStore, applyOps],
  );

  /** 画布选区 → 预制件工厂：把选中节点与内部连线保存为「节点包（ws:pack-...）」并直接跳转工厂编辑。 */
  const saveSelectionAsPack = useCallback(
    async (anchorUid: string): Promise<void> => {
      if (mode !== "studio") return;
      const curSel = interactionStore
        .getSnapshot()
        .selectedNodeUids.filter((id) => !isChamberBusUid(id) && activeTopology.nodes[id]?.lifecycle === "active");
      const targetUids =
        curSel.includes(anchorUid) && curSel.length > 0
          ? curSel
          : [anchorUid].filter((id) => !isChamberBusUid(id) && activeTopology.nodes[id]?.lifecycle === "active");
      if (targetUids.length === 0) return;

      const targetSet = new Set(targetUids);
      const boxById = new Map(built.nodes.map((n) => [n.id, n]));
      let minX = Infinity;
      let minY = Infinity;
      const rawEntries: Array<{ uid: string; node: NodeInstance; pos: LayoutEntry }> = [];
      for (const uid of targetUids) {
        const node = activeTopology.nodes[uid];
        if (!node) continue;
        const box = boxById.get(uid);
        const layoutEntry: LayoutEntry = activeLayoutNodes[uid] ?? {
          x: box?.position.x ?? 0,
          y: box?.position.y ?? 0,
          w: box?.width ?? FLOW_NODE_WIDTH,
          h: box?.height ?? FLOW_NODE_HEIGHT,
        };
        minX = Math.min(minX, layoutEntry.x);
        minY = Math.min(minY, layoutEntry.y);
        rawEntries.push({ uid, node, pos: layoutEntry });
      }
      if (rawEntries.length === 0) return;
      const originX = Number.isFinite(minX) ? minX : 0;
      const originY = Number.isFinite(minY) ? minY : 0;

      const localIdByUid = new Map<string, string>();
      const packNodes: PrefabPackNodeDef[] = rawEntries.map(({ uid, node, pos }, index) => {
        const localId = `n${index + 1}`;
        localIdByUid.set(uid, localId);
        const pres = extractPresentationPatch(pos);
        return {
          localId,
          ...(node.prefabId ? { prefabId: node.prefabId } : {}),
          primitive: node.primitive,
          overrides: structuredClone(node.overrides),
          layout: {
            x: Math.round(pos.x - originX),
            y: Math.round(pos.y - originY),
            w: pos.w,
            h: pos.h,
            ...pres,
          },
        };
      });

      const packEdges: PrefabPackEdgeDef[] = Object.values(activeTopology.edges)
        .filter((e) => e.enabled && targetSet.has(e.from) && targetSet.has(e.to))
        .map((e) => ({
          fromLocalId: localIdByUid.get(e.from)!,
          toLocalId: localIdByUid.get(e.to)!,
          ...(e.fromPort ? { fromPort: e.fromPort } : {}),
          ...(e.toPort ? { toPort: e.toPort } : {}),
          kind: e.kind,
          ...(e.conditionRoute ? { conditionRoute: e.conditionRoute } : {}),
          ...(e.label ? { label: e.label } : {}),
        }));

      const firstNode = rawEntries[0]!.node;
      const firstPrefab = firstNode.prefabId ? prefabsByIdRef.current[firstNode.prefabId] : undefined;
      const firstLabel = String(firstNode.overrides.label || firstPrefab?.name || firstNode.uid).trim();
      const packName =
        rawEntries.length === 1 ? `${firstLabel} 节点包` : `${firstLabel} 等 ${rawEntries.length} 节点包`;
      const existingIds = prefabs.map((p) => p.id);
      const packId = makeUniqueWorkspacePrefabId(
        `pack-${Date.now().toString(36).slice(-5)}`,
        existingIds,
        "pack",
      );
      const prefab: Prefab = {
        id: packId,
        name: packName,
        description: `从画布选中的 ${rawEntries.length} 个节点与 ${packEdges.length} 条连线生成的节点包`,
        category: "pack",
        icon: "layers",
        primitive: firstNode.primitive,
        version: 1,
        builtin: false,
        assetKind: "pack",
        defaults: { label: packName },
        pack: {
          nodes: packNodes,
          edges: packEdges,
        },
      };

      try {
        const saved = await transport.rpc<Prefab>("prefab.save", { prefab });
        await propsRef.current.onRefresh();
        interactionStore.notify(
          pickLocale(
            localeRef.current,
            `已存为节点包「${saved.name}」，正在打开预制件工厂…`,
            `Saved node pack "${saved.name}"; opening Prefab Factory…`,
          ),
          "success",
        );
        propsRef.current.onOpenInFactory?.(saved.id);
      } catch (err) {
        interactionStore.notify(
          pickLocale(
            localeRef.current,
            `保存节点包失败：${(err as Error).message}`,
            `Failed to save node pack: ${(err as Error).message}`,
          ),
          "error",
        );
      }
    },
    [mode, interactionStore, activeTopology, built.nodes, activeLayoutNodes, prefabs, transport],
  );

  /** 画布选区 → 预制件工厂：把选中节点封装为带左右总排与边界接口的「子流程预制件（ws:chamber-...）」并跳转工厂。 */
  const saveSelectionAsChamberPrefab = useCallback(
    async (anchorUid: string): Promise<void> => {
      if (mode !== "studio") return;
      const curSel = interactionStore
        .getSnapshot()
        .selectedNodeUids.filter((id) => !isChamberBusUid(id) && activeTopology.nodes[id]?.lifecycle === "active");
      const targetUids =
        curSel.includes(anchorUid) && curSel.length > 0
          ? curSel
          : [anchorUid].filter((id) => !isChamberBusUid(id) && activeTopology.nodes[id]?.lifecycle === "active");
      if (targetUids.length === 0) return;

      const firstNode = activeTopology.nodes[targetUids[0]!]!;
      const firstPrefab = firstNode.prefabId ? prefabsByIdRef.current[firstNode.prefabId] : undefined;
      const firstLabel = String(firstNode.overrides.label || firstPrefab?.name || firstNode.uid).trim();
      const chamberName =
        targetUids.length === 1 ? `${firstLabel} 子流程` : `${firstLabel} 等 ${targetUids.length} 步子流程`;
      const tempUid = newUid("ch_tpl");
      const activeLayout: Layout = inChamber
        ? { schemaVersion: 1, graphId: activeTopology.id, nodes: activeLayoutNodes }
        : layoutStore.toLayout();
      const wrapped = wrapSelectionIntoChamber({
        topology: activeTopology,
        layout: activeLayout,
        selectedUids: targetUids,
        chamberUid: tempUid,
        chamberLabel: chamberName,
      });
      const chamberNode = wrapped.topology.nodes[tempUid];
      if (!chamberNode) return;

      const existingIds = prefabs.map((p) => p.id);
      const chamberId = makeUniqueWorkspacePrefabId(
        `chamber-${Date.now().toString(36).slice(-5)}`,
        existingIds,
        "chamber",
      );
      const inlineGraph = chamberNode.overrides.subgraph?.inlineGraph;
      const inlineLayout = chamberNode.overrides.subgraph?.inlineLayout;
      const prefab: Prefab = {
        id: chamberId,
        name: chamberName,
        description: `从画布选中的 ${targetUids.length} 个节点封装的可复用子流程预制件`,
        category: "chamber",
        icon: "chamber",
        primitive: "subgraph",
        version: 1,
        builtin: false,
        assetKind: "chamber",
        defaults: {
          ...structuredClone(chamberNode.overrides),
          label: chamberName,
          nodeClass: "chamber",
          subgraph: {
            mode: "chamber",
            targetGraphId: "",
            inputMap: {},
            outputMap: {},
            ...(inlineGraph ? { inlineGraph } : {}),
            ...(inlineLayout ? { inlineLayout } : {}),
          },
        },
      };

      try {
        const saved = await transport.rpc<Prefab>("prefab.save", { prefab });
        await propsRef.current.onRefresh();
        interactionStore.notify(
          pickLocale(
            localeRef.current,
            `已存为子流程预制件「${saved.name}」，正在打开预制件工厂…`,
            `Saved subflow prefab "${saved.name}"; opening Prefab Factory…`,
          ),
          "success",
        );
        propsRef.current.onOpenInFactory?.(saved.id);
      } catch (err) {
        interactionStore.notify(
          pickLocale(
            localeRef.current,
            `保存子流程预制件失败：${(err as Error).message}`,
            `Failed to save subflow prefab: ${(err as Error).message}`,
          ),
          "error",
        );
      }
    },
    [mode, interactionStore, activeTopology, inChamber, activeLayoutNodes, layoutStore, prefabs, transport],
  );

  /** 阶段 3：在子流程内部一键新增输入/输出总排接口并自动冒泡到外层子流程外壳。 */
  const addChamberBusPin = useCallback(
    async (side: "in" | "out"): Promise<void> => {
      if (!inChamber || mode !== "studio") return;
      const ok = await mutateActiveChamber((ctx) => {
        const busUid = side === "in" ? CHAMBER_INPUT_BUS_UID : CHAMBER_OUTPUT_BUS_UID;
        const busNode = ctx.graph.nodes[busUid];
        if (!busNode) return { graph: ctx.graph, layout: ctx.layout };
        const curPorts = busNode.overrides.ports ?? {};
        const list = side === "in" ? [...(curPorts.outputs ?? [])] : [...(curPorts.inputs ?? [])];
        const idx = list.length + 1;
        const newPin = {
          id: `${side === "in" ? "pin_in" : "pin_out"}_${newUid("p").split("_")[1]}`,
          label:
            side === "in"
              ? pickLocale(localeRef.current, `输入 ${idx}`, `Input ${idx}`)
              : pickLocale(localeRef.current, `输出 ${idx}`, `Output ${idx}`),
          dataType: "any" as const,
          role: side === "in" ? ("normal" as const) : ("required" as const),
          origin: "declared" as const,
          ...(side === "in" ? { delivery: "bus_only" as const } : {}),
        };
        list.push(newPin);
        const nextBus: NodeInstance = {
          ...busNode,
          overrides: {
            ...busNode.overrides,
            ports: side === "in" ? { ...curPorts, outputs: list } : { ...curPorts, inputs: list },
          },
        };
        return {
          graph: { ...ctx.graph, nodes: { ...ctx.graph.nodes, [busUid]: nextBus } },
          layout: ctx.layout,
        };
      }, side === "in" ? "新增子流程输入接口" : "新增子流程输出接口");
      if (ok) {
        interactionStore.notify(
          side === "in"
            ? pickLocale(localeRef.current, "已新增输入接口", "Added input pin")
            : pickLocale(localeRef.current, "已新增输出接口", "Added output pin"),
          "success",
        );
      }
    },
    [inChamber, mode, mutateActiveChamber, interactionStore],
  );

  /** 阶段 3：删除指定输入/输出总排接口（同时清理挂在该接口上的内部连线，并同步到外层子流程外壳）。 */
  const removeChamberBusPin = useCallback(
    async (side: "in" | "out", pinId: string): Promise<void> => {
      if (chamberPathRef.current.length === 0 || mode !== "studio") return;
      const busUid = side === "in" ? CHAMBER_INPUT_BUS_UID : CHAMBER_OUTPUT_BUS_UID;
      const curBusNode = activeTopology.nodes[busUid];
      const curList = side === "in" ? (curBusNode?.overrides.ports?.outputs ?? []) : (curBusNode?.overrides.ports?.inputs ?? []);
      const pinLabel = curList.find((p) => p.id === pinId)?.label || pinId;
      const attachedEdges = Object.values(activeTopology.edges).filter(
        (edge) =>
          edge.enabled &&
          ((side === "in" && edge.from === CHAMBER_INPUT_BUS_UID && edge.fromPort === pinId) ||
            (side === "out" && edge.to === CHAMBER_OUTPUT_BUS_UID && edge.toPort === pinId)),
      ).length;

      confirmDialog.ask({
        title: pickLocale(localeRef.current, `移除接口「${pinLabel}」？`, `Remove pin "${pinLabel}"?`),
        message:
          attachedEdges > 0
            ? pickLocale(
                localeRef.current,
                `将同步移除外部对应接口，并断开此接口上的 ${attachedEdges} 条内部连线。`,
                `Also removes the outer port and disconnects ${attachedEdges} internal wire(s).`,
              )
            : pickLocale(localeRef.current, "将同步移除外部对应的接口。", "Also removes the matching outer port."),
        confirmLabel: pickLocale(localeRef.current, "移除接口", "Remove Pin"),
        tone: "warn",
        onConfirm: async () => {
          let removedLabel = pinLabel;
          const ok = await mutateActiveChamber((ctx) => {
            const busNode = ctx.graph.nodes[busUid];
            if (!busNode) return { graph: ctx.graph, layout: ctx.layout };
            const curPorts = busNode.overrides.ports ?? {};
            const list = side === "in" ? [...(curPorts.outputs ?? [])] : [...(curPorts.inputs ?? [])];
            const target = list.find((p) => p.id === pinId);
            if (target?.label) removedLabel = target.label;
            const filtered = list.filter((p) => p.id !== pinId);
            const nextBus: NodeInstance = {
              ...busNode,
              overrides: {
                ...busNode.overrides,
                ports: side === "in" ? { ...curPorts, outputs: filtered } : { ...curPorts, inputs: filtered },
              },
            };
            const nextEdges = Object.fromEntries(
              Object.entries(ctx.graph.edges).filter(([, edge]) => {
                if (side === "in" && edge.from === CHAMBER_INPUT_BUS_UID && edge.fromPort === pinId) return false;
                if (side === "out" && edge.to === CHAMBER_OUTPUT_BUS_UID && edge.toPort === pinId) return false;
                return true;
              }),
            );
            return {
              graph: {
                ...ctx.graph,
                nodes: { ...ctx.graph.nodes, [busUid]: nextBus },
                edges: nextEdges,
              },
              layout: ctx.layout,
            };
          }, `删除子流程${side === "in" ? "输入" : "输出"}接口 ${pinId}`);
          if (ok) {
            interactionStore.notify(
              pickLocale(localeRef.current, `已移除接口「${removedLabel}」`, `Removed pin "${removedLabel}"`),
              "info",
            );
          }
        },
      });
    },
    [mode, activeTopology, confirmDialog, mutateActiveChamber, interactionStore],
  );

  /** 阶段 3：一键清理总排上所有未引线的冗余接口（并同步到外层子流程外壳）。 */
  const pruneUnwiredChamberBusPins = useCallback(
    async (side: "in" | "out"): Promise<void> => {
      if (chamberPathRef.current.length === 0 || mode !== "studio") return;
      let removedCount = 0;
      const ok = await mutateActiveChamber((ctx) => {
        const busUid = side === "in" ? CHAMBER_INPUT_BUS_UID : CHAMBER_OUTPUT_BUS_UID;
        const busNode = ctx.graph.nodes[busUid];
        if (!busNode) return { graph: ctx.graph, layout: ctx.layout };
        const usage = getChamberBusPinUsage(ctx.graph);
        const usageMap = side === "in" ? usage.inputPinUsage : usage.outputPinUsage;
        const curPorts = busNode.overrides.ports ?? {};
        const list = side === "in" ? [...(curPorts.outputs ?? [])] : [...(curPorts.inputs ?? [])];
        const kept = list.filter((p) => (usageMap[p.id] ?? 0) > 0);
        removedCount = list.length - kept.length;
        if (removedCount === 0) return { graph: ctx.graph, layout: ctx.layout };
        const nextBus: NodeInstance = {
          ...busNode,
          overrides: {
            ...busNode.overrides,
            ports: side === "in" ? { ...curPorts, outputs: kept } : { ...curPorts, inputs: kept },
          },
        };
        return {
          graph: { ...ctx.graph, nodes: { ...ctx.graph.nodes, [busUid]: nextBus } },
          layout: ctx.layout,
        };
      }, `清理子流程${side === "in" ? "输入" : "输出"}未连线接口`);
      if (ok) {
        interactionStore.notify(
          removedCount > 0
            ? pickLocale(localeRef.current, `已清理 ${removedCount} 个未连线接口`, `Pruned ${removedCount} unwired pin(s)`)
            : pickLocale(localeRef.current, "当前没有未连线的多余接口", "No unwired pins to prune"),
          "info",
        );
      }
    },
    [mode, mutateActiveChamber, interactionStore],
  );


  return {
    wrapSelectedIntoChamber,
    saveSelectionAsPack,
    saveSelectionAsChamberPrefab,
    addChamberBusPin,
    removeChamberBusPin,
    pruneUnwiredChamberBusPins,
  };
}
