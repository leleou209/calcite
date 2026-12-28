/**
 * U04 Layer 4 · graph.apply ops, serialized chamber mutation queue, wiring ops, relay pair & delete handlers.
 */
import type { FlowCanvasCtx } from "../view/canvas-ctx-type.ts";
import { type ChamberPathTarget, isChamberNode, syncChamberPorts } from "../../../lib/port-wiring.ts";
import { type Layout, type NodeInstance, type EdgeDef, type NodeConfig } from "../../../types.ts";
import { useRef } from "react";
import { localizePrefab } from "../../../lib/i18n.ts";
import { useCallback } from "react";
import { DaemonError, isMethodNotFoundError } from "../../../api/daemon-client.ts";
import { getChamberAtPath, getChamberBusPinUsage, inferOutputDataType, isChamberBusUid, planDisconnectCleanup, updateChamberAtPath } from "../../../lib/port-wiring.ts";
import { buildWiringPorts, nextRelayGroupIdentity, planDisconnectCleanupForWiring, planInsertRerouteOnEdge, planSplitEdgeToRelayPair, resolveNodeWiring, type GraphOpPayload } from "../../../lib/wiring-ui.ts";
import { FLOW_NODE_HEIGHT, FLOW_NODE_WIDTH } from "../../../lib/flow-graph.ts";
import { pickLocale } from "../../../lib/i18n.ts";
import type { GraphApplyResult, LayoutEntry, Topology } from "../../../types.ts";
import { newUid } from "./canvas-selection.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useCanvasWiringHandlers(ctx: FlowCanvasCtx) {
  const {
    topologyRef,
    server,
    transport,
    propsRef,
    interactionStore,
    localeRef,
    onRefresh,
    chamberPathRef,
    chamberMutationQueueRef,
    prefabsByIdRef,
    layoutStore,
    activeTopologyRef,
    prefabsMap,
    mutateActiveChamberRef,
    applyWiringOpsRef,
    applyOpsRef,
    deleteEdgeRef,
    deleteNodesRef,
    confirmDialog,
    setContextMenu,
    builtNodesRef,
    editingDesignNodeUid,
    setEditingDesignNodeUid,
    collectionEditorUid,
    setCollectionEditorUid,
    chamberPath,
    setChamberPath,
    mode,
  inChamber,
  activeTopology,
  prefabs,
  topology,
  pinnedNodeUids,
  activeChamberTarget,
} = ctx;

  const applyOps = useCallback(
    async (ops: Array<Record<string, unknown>>, message: string): Promise<boolean> => {
      const latestTopo = topologyRef.current;
      try {
        const res = await transport.rpc<GraphApplyResult & { hash?: string; draft?: boolean }>("graph.apply", {
          graphId: latestTopo.id,
          baseVersion: latestTopo.version,
          idempotencyKey: newUid("idem"),
          commitMode: "draft",
          ops,
          message,
        });
        if (!res.ok) {
          interactionStore.notify(
            res.message ?? pickLocale(localeRef.current, "图编辑被拒绝", "Graph edit rejected"),
            "error",
          );
          return false;
        }
        interactionStore.pushUndoVersion(latestTopo.version);
        propsRef.current.onDraftDirty?.();
        if (res.graph) {
          // 同步推进本地 topologyRef 与 ServerTruth，确保连续室内操作永不读到旧快照且消除双刷新闪烁。
          topologyRef.current = res.graph;
          if (propsRef.current.onTopologyApplied) {
            propsRef.current.onTopologyApplied(res.graph, { hash: res.hash, draft: true });
          } else {
            await (propsRef.current.onRefreshLight ? propsRef.current.onRefreshLight() : propsRef.current.onRefresh());
          }
        } else {
          await (propsRef.current.onRefreshLight ? propsRef.current.onRefreshLight() : propsRef.current.onRefresh());
        }
        return true;
      } catch (err) {
        const e = err as DaemonError;
        if (e instanceof DaemonError && e.isConflict) {
          interactionStore.openConflict({
            method: "graph.apply",
            baseVersion: latestTopo.version,
            currentVersion: Number(e.data?.currentVersion ?? latestTopo.version + 1),
            failedOps: ops,
            message: e.message,
          });
        } else {
          interactionStore.notify((err as Error).message, "error");
        }
        return false;
      }
    },
    [transport, interactionStore],
  );
  applyOpsRef.current = applyOps;

  /** 阶段 3：在任意嵌套深度的室/芯片节点内串行原子修改内联小图与布局，并自动逐层同步内外总排引脚。 */
  const mutateActiveChamber = useCallback(
    async (
      updater: (ctx: ChamberPathTarget) => { graph: Topology; layout?: Layout },
      message: string,
    ): Promise<boolean> => {
      const runTask = async (): Promise<boolean> => {
        const path = chamberPathRef.current;
        if (path.length === 0) return false;
        const rootChamberUid = path[0]!;
        const latestRoot = topologyRef.current;
        const nextRoot = updateChamberAtPath(latestRoot, path, updater, prefabsByIdRef.current);
        const updatedChamber = nextRoot.nodes[rootChamberUid];
        if (!updatedChamber) return false;
        return applyOps(
          [
            {
              op: "patch_node_overrides",
              uid: rootChamberUid,
              patch: {
                subgraph: updatedChamber.overrides.subgraph,
                ...(updatedChamber.overrides.ports ? { ports: updatedChamber.overrides.ports } : {}),
              },
            },
          ],
          message,
        );
      };
      const prev = chamberMutationQueueRef.current;
      let result = false;
      const chained = prev
        .catch(() => undefined)
        .then(async () => {
          result = await runTask();
        });
      chamberMutationQueueRef.current = chained;
      await chained;
      return result;
    },
    [applyOps],
  );

  /** 统一执行布线原子操作（同时支持主画布与任意层室节点内部）。 */
  const applyWiringOps = useCallback(
    async (
      ops: GraphOpPayload[],
      message: string,
      layoutPatch?: Record<string, LayoutEntry>,
    ): Promise<boolean> => {
      if (ops.length === 0) return true;
      if (chamberPathRef.current.length > 0) {
        return mutateActiveChamber((ctx) => {
          const nextNodes: Record<string, NodeInstance> = { ...ctx.graph.nodes };
          const nextEdges: Record<string, EdgeDef> = { ...ctx.graph.edges };
          for (const rawOp of ops) {
            const kind = String(rawOp.op ?? "");
            if (kind === "instantiate_prefab") {
              const uid = String(rawOp.uid ?? "");
              const prefabId = String(rawOp.prefabId ?? "");
              const prefab = prefabsMap.get(prefabId);
              if (!uid) continue;
              nextNodes[uid] = {
                uid,
                primitive: prefab?.primitive ?? "script",
                prefabId,
                ...(prefab ? { syncedPrefabVersion: prefab.version } : {}),
                overrides: structuredClone((rawOp.overrides as Partial<NodeConfig>) ?? {}),
                lifecycle: "active",
                execMode: "active",
              };
            } else if (kind === "patch_node_overrides") {
              const uid = String(rawOp.uid ?? "");
              const prev = nextNodes[uid];
              if (!prev) continue;
              const patch = (rawOp.patch as Partial<NodeConfig>) ?? {};
              nextNodes[uid] = {
                ...prev,
                overrides: {
                  ...prev.overrides,
                  ...structuredClone(patch),
                },
              };
            } else if (kind === "add_edge") {
              const edge = rawOp.edge as EdgeDef | undefined;
              if (edge?.id) nextEdges[edge.id] = structuredClone(edge);
            } else if (kind === "delete_edge") {
              const id = String(rawOp.id ?? "");
              delete nextEdges[id];
            } else if (kind === "update_edge") {
              const id = String(rawOp.id ?? "");
              const prev = nextEdges[id];
              if (prev) {
                nextEdges[id] = { ...prev, ...((rawOp.patch as Partial<EdgeDef>) ?? {}) };
              }
            }
          }
          let nextLayout = ctx.layout;
          if (layoutPatch && Object.keys(layoutPatch).length > 0) {
            nextLayout = ctx.layout
              ? { ...ctx.layout, nodes: { ...ctx.layout.nodes, ...layoutPatch } }
              : { schemaVersion: 1 as const, graphId: ctx.graph.id, nodes: { ...layoutPatch } };
          }
          return {
            graph: { ...ctx.graph, nodes: nextNodes, edges: nextEdges },
            layout: nextLayout,
          };
        }, message);
      }

      if (layoutPatch && Object.keys(layoutPatch).length > 0) {
        layoutStore.setNodesPositions(layoutPatch, { persist: true });
        await layoutStore.flush();
      }
      const ok = await applyOps(ops, message);
      if (!ok && layoutPatch) {
        for (const uid of Object.keys(layoutPatch)) {
          layoutStore.removeNode(uid, { persist: true });
        }
        await layoutStore.flush();
      }
      return ok;
    },
    [mutateActiveChamber, prefabsMap, layoutStore, applyOps],
  );
  applyWiringOpsRef.current = applyWiringOps;

  /** 一键在指定位置放置一对已配对好的传线盒（收线盒 + 出线盒）。 */
  const addRelayPairAt = useCallback(
    async (flowPoint: { x: number; y: number }): Promise<void> => {
      if (mode !== "studio") return;
      const identity = nextRelayGroupIdentity(activeTopologyRef.current, prefabsMap);
      const inUid = newUid("relay_in");
      const outUid = newUid("relay_out");
      const inWiring = {
        kind: "relay_in" as const,
        groupId: identity.groupId,
        groupName: identity.groupName,
        color: identity.color,
        channels: [],
      };
      const outWiring = {
        kind: "relay_out" as const,
        groupId: identity.groupId,
        groupName: identity.groupName,
        color: identity.color,
        channels: [],
      };
      const ops: GraphOpPayload[] = [
        {
          op: "instantiate_prefab",
          prefabId: "builtin:wiring-relay-in",
          uid: inUid,
          overrides: {
            label: identity.groupName,
            nodeClass: "wiring",
            wiring: inWiring,
            ports: buildWiringPorts(inWiring),
          },
        },
        {
          op: "instantiate_prefab",
          prefabId: "builtin:wiring-relay-out",
          uid: outUid,
          overrides: {
            label: identity.groupName,
            nodeClass: "wiring",
            wiring: outWiring,
            ports: buildWiringPorts(outWiring),
          },
        },
      ];
      const layoutPatch: Record<string, LayoutEntry> = {
        [inUid]: { x: Math.round(flowPoint.x - 96), y: Math.round(flowPoint.y - 48), w: 192, h: 104 },
        [outUid]: { x: Math.round(flowPoint.x + 168), y: Math.round(flowPoint.y - 48), w: 192, h: 104 },
      };
      const ok = await applyWiringOps(ops, `新建传线盒组「${identity.groupName}」`, layoutPatch);
      if (ok) {
        interactionStore.selectNode(inUid);
        interactionStore.notify(
          pickLocale(
            localeRef.current,
            `已放置传线盒组「${identity.groupName}」：向收线盒拖线，出线盒将自动同步同名线头`,
            `Placed Relay Pair "${identity.groupName}": wire into Receiver to auto-sync matching channels on Sender`,
          ),
          "success",
        );
      }
    },
    [mode, prefabsMap, applyWiringOps, interactionStore],
  );

  /** 在指定连线中点插入一个线头（折点）。 */
  const insertRerouteOnEdge = useCallback(
    async (edgeId: string): Promise<void> => {
      if (mode !== "studio") return;
      const topo = activeTopologyRef.current;
      const edge = topo.edges[edgeId];
      if (!edge) return;
      const srcNode = topo.nodes[edge.from];
      const srcPrefab = srcNode?.prefabId ? prefabsMap.get(srcNode.prefabId) : undefined;
      const srcConfig: Partial<NodeConfig> = srcNode ? { ...(srcPrefab?.defaults ?? {}), ...srcNode.overrides } : {};
      const dataType = srcNode ? inferOutputDataType(srcNode, srcConfig, edge.fromPort) : "any";
      const plan = planInsertRerouteOnEdge({
        edge,
        layout: inChamber ? activeChamberTarget?.layout : layoutStore.getSnapshot(),
        newRerouteUid: newUid("reroute"),
        newEdgeInId: newUid("e"),
        newEdgeOutId: newUid("e"),
        dataType,
      });
      const ok = await applyWiringOps(plan.ops, "在线上插入线头", plan.layoutPatch);
      if (ok) {
        interactionStore.selectEdge(null);
        interactionStore.notify(
          pickLocale(
            localeRef.current,
            "已在线上插入线头（可拖动折弯或一分多扇出）",
            "Inserted Reroute Dot on edge (drag to bend or fan out)",
          ),
          "success",
        );
      }
    },
    [mode, prefabsMap, inChamber, activeChamberTarget?.layout, layoutStore, applyWiringOps, interactionStore],
  );

  /** 将指定长连线原地拆分为一对无线传线盒（收线盒 + 出线盒）。 */
  const splitEdgeToRelayPair = useCallback(
    async (edgeId: string): Promise<void> => {
      if (mode !== "studio") return;
      const topo = activeTopologyRef.current;
      const edge = topo.edges[edgeId];
      if (!edge) return;
      const srcNode = topo.nodes[edge.from];
      const srcPrefab = srcNode?.prefabId ? prefabsMap.get(srcNode.prefabId) : undefined;
      const srcConfig: Partial<NodeConfig> = srcNode ? { ...(srcPrefab?.defaults ?? {}), ...srcNode.overrides } : {};
      const sourceNodeLabel = String(srcConfig.label ?? srcPrefab?.name ?? edge.from);
      const sourcePortDef = srcConfig.ports?.outputs?.find((p) => p.id === edge.fromPort);
      const dataType = srcNode ? inferOutputDataType(srcNode, srcConfig, edge.fromPort) : "any";
      const plan = planSplitEdgeToRelayPair({
        topology: topo,
        layout: inChamber ? activeChamberTarget?.layout : layoutStore.getSnapshot(),
        edge,
        sourceNodeLabel,
        sourcePortLabel: sourcePortDef?.label,
        dataType,
        relayInUid: newUid("relay_in"),
        relayOutUid: newUid("relay_out"),
        edgeInId: newUid("e"),
        edgeOutId: newUid("e"),
        prefabMap: prefabsMap,
      });
      const ok = await applyWiringOps(plan.ops, `将连线转为传线盒对「${plan.groupName}」`, plan.layoutPatch);
      if (ok) {
        interactionStore.selectEdge(null);
        interactionStore.notify(
          pickLocale(
            localeRef.current,
            `已拆分为传线盒对「${plan.groupName}」，长飞线已收起`,
            `Split wire into Relay Pair "${plan.groupName}"`,
          ),
          "success",
        );
      }
    },
    [mode, prefabsMap, inChamber, activeChamberTarget?.layout, layoutStore, applyWiringOps, interactionStore],
  );

  /** 阶段 2/3：统一断线逻辑——断开边并按规则自动回收演化端口（室节点内部有引线的引脚晋升保留）。 */
  const deleteEdgeById = useCallback(
    async (edgeId: string): Promise<void> => {
      const edge = activeTopology.edges[edgeId];
      if (!edge) return;
      const targetNode = activeTopology.nodes[edge.to];
      const targetWiring = resolveNodeWiring(targetNode, prefabsMap);
      if (targetWiring) {
        const cleanupOps = planDisconnectCleanupForWiring(activeTopology, edge, prefabsMap);
        const ok = await applyWiringOps([{ op: "delete_edge", id: edgeId }, ...cleanupOps], `断开布线连线 ${edgeId}`);
        if (ok) interactionStore.selectEdge(null);
        return;
      }
      const targetPrefab = targetNode?.prefabId ? prefabs.find((p) => p.id === targetNode.prefabId) : undefined;
      const targetConfig: Partial<NodeConfig> = targetNode
        ? { ...(targetPrefab?.defaults ?? {}), ...targetNode.overrides }
        : {};
      const targetIsChamber = targetNode ? isChamberNode(targetNode, targetConfig) : false;
      const disconnectedPortId = edge.toPort ?? "in";
      const remainingOnPort = Object.values(activeTopology.edges).filter(
        (e) => e.id !== edgeId && e.enabled && e.to === edge.to && (e.toPort ?? "in") === disconnectedPortId,
      ).length;
      const chamberUsage =
        targetIsChamber && targetConfig.subgraph?.inlineGraph
          ? (getChamberBusPinUsage(targetConfig.subgraph.inlineGraph).inputPinUsage[disconnectedPortId] ?? 0)
          : 0;
      const cleanup = targetNode
        ? planDisconnectCleanup({
            targetConfig,
            disconnectedPortId,
            remainingEdgesOnPort: remainingOnPort,
            isChamber: targetIsChamber,
            chamberInternalUsageCount: chamberUsage,
          })
        : { shouldRemovePort: false };

      if (inChamber) {
        const ok = await mutateActiveChamber((ctx) => {
          const nextEdges = { ...ctx.graph.edges };
          delete nextEdges[edgeId];
          const nextNodes = { ...ctx.graph.nodes };
          if (targetNode && (cleanup.shouldRemovePort || cleanup.promotedToDeclared)) {
            const nextPorts = {
              ...(targetConfig.ports ?? {}),
              ...(cleanup.nextInputs ? { inputs: cleanup.nextInputs } : { inputs: undefined }),
            };
            let patched: NodeInstance = {
              ...targetNode,
              overrides: { ...targetNode.overrides, ports: nextPorts },
            };
            if (targetIsChamber) patched = syncChamberPorts(patched, "outer_to_inner", prefabsByIdRef.current);
            nextNodes[targetNode.uid] = patched;
          }
          return { graph: { ...ctx.graph, nodes: nextNodes, edges: nextEdges }, layout: ctx.layout };
        }, `断开子流程内连线 ${edgeId}`);
        if (ok) interactionStore.selectEdge(null);
        return;
      }

      const ops: Array<Record<string, unknown>> = [{ op: "delete_edge", id: edgeId }];
      if (targetNode && (cleanup.shouldRemovePort || cleanup.promotedToDeclared)) {
        const nextPorts = {
          ...(targetConfig.ports ?? {}),
          ...(cleanup.nextInputs ? { inputs: cleanup.nextInputs } : {}),
        };
        if (!cleanup.nextInputs) delete nextPorts.inputs;
        const patch: Record<string, unknown> = { ports: nextPorts };
        if (targetIsChamber) {
          const synced = syncChamberPorts(
            { ...targetNode, overrides: { ...targetNode.overrides, ports: nextPorts } },
            "outer_to_inner",
            prefabsByIdRef.current,
          );
          if (synced.overrides.subgraph) patch.subgraph = synced.overrides.subgraph;
        }
        ops.push({ op: "patch_node_overrides", uid: targetNode.uid, patch });
      }
      const ok = await applyOps(ops, `断开连线 ${edgeId}`);
      if (ok) {
        interactionStore.selectEdge(null);
        if (cleanup.promotedToDeclared) {
          interactionStore.notify(
            pickLocale(localeRef.current, "该接口在内部仍被使用，已自动保留", "Port is still used internally and was kept"),
            "info",
          );
        }
      }
    },
    [activeTopology, prefabs, inChamber, mutateActiveChamber, applyOps, interactionStore],
  );
  deleteEdgeRef.current = deleteEdgeById;

  const deleteNodesByIds = useCallback(
    async (uids: string[], reason: string): Promise<void> => {
      const deletable = uids.filter((uid) => !isChamberBusUid(uid));
      if (deletable.length === 0) return;
      const delSet = new Set(deletable);
      const labelPreview = deletable
        .slice(0, 4)
        .map((uid) => {
          const n = activeTopology.nodes[uid];
          const p = n?.prefabId ? prefabs.find((item) => item.id === n.prefabId) : undefined;
          return String(n?.overrides.label || (p ? localizePrefab(p, localeRef.current).name : undefined) || uid);
        })
        .join(pickLocale(localeRef.current, "、", ", "))
        .concat(
          deletable.length > 4
            ? pickLocale(localeRef.current, ` 等 ${deletable.length} 个`, ` (+${deletable.length - 4} more)`)
            : "",
        );

      if (inChamber) {
        const attachedEdgeCount = Object.values(activeTopology.edges).filter(
          (e) => e.enabled && (delSet.has(e.from) || delSet.has(e.to)),
        ).length;
        confirmDialog.ask({
          title: pickLocale(
            localeRef.current,
            `删除这 ${deletable.length} 个步骤？`,
            `Delete ${deletable.length} step(s)?`,
          ),
          message:
            attachedEdgeCount > 0
              ? pickLocale(
                  localeRef.current,
                  `将移除所选的 ${deletable.length} 个步骤及 ${attachedEdgeCount} 条关联连线。`,
                  `Removes ${deletable.length} selected step(s) and ${attachedEdgeCount} connected wire(s).`,
                )
              : pickLocale(
                  localeRef.current,
                  `将从当前子流程移除所选的 ${deletable.length} 个步骤。`,
                  `Removes ${deletable.length} selected step(s) from this chamber.`,
                ),
          detail: labelPreview,
          confirmLabel: pickLocale(localeRef.current, "删除", "Delete"),
          tone: "danger",
          onConfirm: async () => {
            const ok = await mutateActiveChamber((ctx) => {
              const nextNodes = { ...ctx.graph.nodes };
              for (const uid of delSet) delete nextNodes[uid];
              const nextEdges = Object.fromEntries(
                Object.entries(ctx.graph.edges).filter(([, e]) => !delSet.has(e.from) && !delSet.has(e.to)),
              );
              const nextLayoutNodes = { ...(ctx.layout?.nodes ?? {}) };
              for (const uid of delSet) delete nextLayoutNodes[uid];
              return {
                graph: { ...ctx.graph, nodes: nextNodes, edges: nextEdges },
                layout: ctx.layout ? { ...ctx.layout, nodes: nextLayoutNodes } : ctx.layout,
              };
            }, `删除子流程内 ${deletable.length} 个步骤`);
            if (ok) {
              interactionStore.selectNode(null);
              interactionStore.notify(
                deletable.length === 1
                  ? pickLocale(
                      localeRef.current,
                      `已删除「${labelPreview}」（按 Ctrl+Z 可撤销）`,
                      `Deleted "${labelPreview}" (Ctrl+Z to undo)`,
                    )
                  : pickLocale(
                      localeRef.current,
                      `已删除 ${deletable.length} 个步骤（按 Ctrl+Z 可撤销）`,
                      `Deleted ${deletable.length} steps (Ctrl+Z to undo)`,
                    ),
                "info",
              );
            }
          },
        });
        return;
      }

      const executeArchive = async (): Promise<void> => {
        const ok = await applyOps(
          deletable.map((uid) => ({ op: "archive_node", uid, reason })),
          `删除 ${deletable.length} 个节点`,
        );
        if (ok) {
          interactionStore.selectNode(null);
          interactionStore.notify(
            deletable.length === 1
              ? pickLocale(
                  localeRef.current,
                  `已删除「${labelPreview}」（按 Ctrl+Z 可撤销）`,
                  `Deleted "${labelPreview}" (Ctrl+Z to undo)`,
                )
              : pickLocale(
                  localeRef.current,
                  `已删除 ${deletable.length} 个节点（按 Ctrl+Z 可撤销）`,
                  `Deleted ${deletable.length} nodes (Ctrl+Z to undo)`,
                ),
            "info",
          );
        }
      };

      const hasActiveEdges = Object.values(topology.edges).some(
        (e) => e.enabled && (delSet.has(e.from) || delSet.has(e.to)),
      );
      const hasPinnedOutput = deletable.some((uid) => pinnedNodeUids.includes(uid));
      confirmDialog.ask({
        title:
          deletable.length > 1
            ? pickLocale(localeRef.current, `删除 ${deletable.length} 个节点？`, `Delete ${deletable.length} nodes?`)
            : pickLocale(localeRef.current, "删除节点？", "Delete node?"),
        message: hasActiveEdges
          ? pickLocale(
              localeRef.current,
              "将同时断开关联连线，删除后可通过 Ctrl+Z 撤销。",
              "Connected wires will also be removed. Press Ctrl+Z to undo.",
            )
          : hasPinnedOutput
            ? pickLocale(
                localeRef.current,
                "包含已锁定产出的节点，删除后可通过 Ctrl+Z 撤销。",
                "Includes node(s) with pinned outputs. Press Ctrl+Z to undo.",
              )
            : pickLocale(localeRef.current, "删除后可通过 Ctrl+Z 撤销。", "Press Ctrl+Z to undo."),
        detail: labelPreview,
        confirmLabel: pickLocale(localeRef.current, "删除", "Delete"),
        tone: "warn",
        onConfirm: executeArchive,
      });
    },
    [activeTopology, prefabs, inChamber, confirmDialog, mutateActiveChamber, applyOps, interactionStore, topology.edges, pinnedNodeUids],
  );
  deleteNodesRef.current = deleteNodesByIds;

  /** 阶段 3：框选（或右键单个）节点一键封装为室/芯片节点，自动提取边界入/出引脚（主图与嵌套室内均支持）。 */

  return {
    applyOps,
    mutateActiveChamber,
    applyWiringOps,
    addRelayPairAt,
    insertRerouteOnEdge,
    splitEdgeToRelayPair,
    deleteEdgeById,
    deleteNodesByIds,
  };
}
