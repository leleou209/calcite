/**
 * U04 Layer 4 · Unified node instantiation at world coordinates (click / drop / pack expand / wire-drop).
 */
import type { FlowCanvasCtx } from "../view/canvas-ctx-type.ts";
import { type EdgeDef, type Layout } from "../../../types.ts";
import { type NodePresentationPatch, type OccupiedRectLike } from "./canvas-selection.ts";
import { nextRelayGroupIdentity, buildWiringPorts, listRelayGroups } from "../../../lib/wiring-ui.ts";
import { hasExplicitCommanderId } from "../../../lib/authority-registry.ts";
import { useCallback } from "react";
import { defaultSizeForNode } from "../../../lib/canvas-constants.ts";
import { resolveNodeClass } from "../../../lib/node-kind-registry.ts";
import { inferCanonicalNodeShape, resolvePrefabPresentationChain } from "../../../lib/node-presentation.ts";
import { resolvePrefabDefaults } from "../../../lib/prefab-diff.ts";
import { assistantPlacementError } from "../../../lib/authority-ownership.ts";
import {
  commanderAuthorityWithIdentity,
  nextCommanderIdentity,
  resolveNodeAuthorityConfig,
} from "../../../lib/authority-registry.ts";
import { createEmptyChamber } from "../../../lib/port-wiring.ts";
import { localizePrefab, pickLocale } from "../../../lib/i18n.ts";
import type { LayoutEntry, NodeConfig, NodeInstance, Prefab } from "../../../types.ts";
import { extractPresentationPatch, findNonOverlappingPoint, newUid, resolvePrefabPresentation } from "./canvas-selection.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useCanvasCreateNode(ctx: FlowCanvasCtx) {
  const {
    topologyRef,
    activeTopologyRef,
    chamberPathRef,
    prefabsByIdRef,
    prefabsMap,
    layoutStore,
    interactionStore,
    localeRef,
    applyOps,
    mutateActiveChamber,
    getNode,
    fitCanvasViewRef,
    mode,
  builtNodesRef,
  inChamber,
} = ctx;

  const createNodeAtPoint = useCallback(
    async (
      prefab: Prefab,
      point: { x: number; y: number },
      overrides?: Partial<NodeConfig>,
      onCreated?: (uid: string) => void,
      buildExtraEdge?: (
        createdUid: string,
        effectiveOverrides: Partial<NodeConfig> | undefined,
        inheritedDefaults: Partial<NodeConfig>,
      ) => EdgeDef | null,
    ): Promise<boolean> => {
      if (mode !== "studio") {
        interactionStore.notify(
          pickLocale(localeRef.current, "运行视图只读，切回编辑视图再添加节点", "Run view is read-only; switch to Studio to add nodes"),
          "warn",
        );
        return false;
      }

      if (prefab.id === "builtin:ai-assistant") {
        const hasActiveAssistant = Object.values(activeTopologyRef.current.nodes).some(
          (node) => node.lifecycle === "active" && node.prefabId === "builtin:ai-assistant",
        );
        const placementError = assistantPlacementError({
          hasActiveAssistant,
          inChamber: chamberPathRef.current.length > 0,
        });
        if (placementError) {
          interactionStore.notify(placementError, "warn");
          return false;
        }
      }

      const currentPrefabsById = prefabsByIdRef.current;

      // ── 1. 节点包（Node Pack）原子展开为独立节点 + 已启用连线 ──
      if (prefab.assetKind === "pack" && prefab.pack && prefab.pack.nodes.length > 0) {
        const usedUids = new Set<string>(Object.keys(activeTopologyRef.current.nodes));
        const usedEdgeIds = new Set<string>(Object.keys(activeTopologyRef.current.edges));
        const localIdToUid = new Map<string, string>();

        const prepared = prefab.pack.nodes.map((packNode) => {
          const baseSlug =
            (packNode.localId || packNode.prefabId || packNode.primitive)
              .replace(/[^a-zA-Z0-9]+/g, "_")
              .replace(/^_+|_+$/g, "") || "node";
          let nodeUid = `${baseSlug}_${newUid("n").split("_")[1]}`;
          let seq = 2;
          while (usedUids.has(nodeUid)) {
            nodeUid = `${baseSlug}_${newUid("n").split("_")[1]}_${seq}`;
            seq += 1;
          }
          usedUids.add(nodeUid);
          localIdToUid.set(packNode.localId, nodeUid);

          const memberPrefab = packNode.prefabId ? currentPrefabsById[packNode.prefabId] : undefined;
          const canLinkPrefab = Boolean(
            memberPrefab &&
              memberPrefab.assetKind !== "pack" &&
              memberPrefab.primitive === packNode.primitive,
          );
          const memberDefaults = canLinkPrefab
            ? resolvePrefabDefaults(memberPrefab!.id, currentPrefabsById).defaults
            : {};
          const memberPres = canLinkPrefab
            ? resolvePrefabPresentation(memberPrefab!, currentPrefabsById)
            : undefined;
          const mergedConfig: Partial<NodeConfig> = {
            ...memberDefaults,
            ...(packNode.overrides ?? {}),
          };
          const fallbackSize = defaultSizeForNode({
            primitive: packNode.primitive,
            nodeClass: resolveNodeClass(packNode.primitive, mergedConfig),
            prefabId: canLinkPrefab ? memberPrefab!.id : undefined,
            shape: packNode.layout?.shape ?? memberPres?.shape ?? "card",
            aspectRatio: packNode.layout?.aspectRatio ?? memberPres?.aspectRatio ?? mergedConfig.mediaGen?.aspectRatio,
            bundleMode: mergedConfig.bundleOps?.mode,
            ruleCount: mergedConfig.bundleOps?.rules?.length,
            verifierMode: mergedConfig.verifier?.mode,
            quotaEnabled: mergedConfig.verifier?.quotaLoop?.enabled === true,
            sourceMode: mergedConfig.source?.mode,
          });
          const w = packNode.layout?.w ?? memberPres?.w ?? fallbackSize.width;
          const h = packNode.layout?.h ?? memberPres?.h ?? fallbackSize.height;
          const rawX = Number.isFinite(packNode.layout?.x) ? packNode.layout.x : 0;
          const rawY = Number.isFinite(packNode.layout?.y) ? packNode.layout.y : 0;
          const presPatch: NodePresentationPatch = canLinkPrefab
            ? extractPresentationPatch(packNode.layout)
            : {
                ...extractPresentationPatch(memberPres),
                ...extractPresentationPatch(packNode.layout),
              };
          return {
            packNode,
            nodeUid,
            memberPrefab: canLinkPrefab ? memberPrefab : undefined,
            rawX,
            rawY,
            w,
            h,
            presPatch,
          };
        });

        let minX = Number.POSITIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let maxX = Number.NEGATIVE_INFINITY;
        let maxY = Number.NEGATIVE_INFINITY;
        for (const item of prepared) {
          if (item.rawX < minX) minX = item.rawX;
          if (item.rawY < minY) minY = item.rawY;
          if (item.rawX + item.w > maxX) maxX = item.rawX + item.w;
          if (item.rawY + item.h > maxY) maxY = item.rawY + item.h;
        }
        const centerX = Number.isFinite(minX) && Number.isFinite(maxX) ? (minX + maxX) / 2 : 0;
        const centerY = Number.isFinite(minY) && Number.isFinite(maxY) ? (minY + maxY) / 2 : 0;
        let dx = point.x - centerX;
        let dy = point.y - centerY;
        if (prepared.length > 0 && chamberPathRef.current.length === 0) {
          const occupiedMap = new Map<string, OccupiedRectLike>();
          for (const bn of builtNodesRef.current) {
            if (activeTopologyRef.current.nodes[bn.id]?.lifecycle === "archived") continue;
            occupiedMap.set(bn.id, {
              x: bn.position.x,
              y: bn.position.y,
              w: bn.width ?? 320,
              h: bn.height ?? 220,
            });
          }
          for (const [nodeId, entry] of Object.entries(layoutStore.getSnapshot().nodes)) {
            if (activeTopologyRef.current.nodes[nodeId]?.lifecycle === "archived") continue;
            occupiedMap.set(nodeId, {
              x: entry.x,
              y: entry.y,
              w: entry.w ?? 320,
              h: entry.h ?? 220,
            });
          }
          const activeOccupied: OccupiedRectLike[] = Array.from(occupiedMap.values());
          const firstBase = {
            x: Math.round(prepared[0]!.rawX + dx),
            y: Math.round(prepared[0]!.rawY + dy),
          };
          const staggeredFirst = findNonOverlappingPoint(firstBase, activeOccupied);
          dx += staggeredFirst.x - firstBase.x;
          dy += staggeredFirst.y - firstBase.y;
        }

        const layoutPatch: Record<string, LayoutEntry> = {};
        const createdUids: string[] = [];
        for (const item of prepared) {
          createdUids.push(item.nodeUid);
          layoutPatch[item.nodeUid] = {
            x: Math.round(item.rawX + dx),
            y: Math.round(item.rawY + dy),
            w: item.w,
            h: item.h,
            ...item.presPatch,
          };
        }

        const resolvedEdges: EdgeDef[] = [];
        for (const packEdge of prefab.pack.edges ?? []) {
          const fromUid = localIdToUid.get(packEdge.fromLocalId);
          const toUid = localIdToUid.get(packEdge.toLocalId);
          if (!fromUid || !toUid) continue;
          let edgeId = `e_${newUid("e").split("_")[1]}`;
          let seq = 2;
          while (usedEdgeIds.has(edgeId)) {
            edgeId = `e_${newUid("e").split("_")[1]}_${seq}`;
            seq += 1;
          }
          usedEdgeIds.add(edgeId);
          resolvedEdges.push({
            id: edgeId,
            from: fromUid,
            to: toUid,
            ...(packEdge.fromPort ? { fromPort: packEdge.fromPort } : {}),
            ...(packEdge.toPort ? { toPort: packEdge.toPort } : {}),
            kind: packEdge.kind ?? "required",
            ...(packEdge.conditionRoute ? { conditionRoute: packEdge.conditionRoute } : {}),
            ...(packEdge.label ? { label: packEdge.label } : {}),
            enabled: true,
          });
        }

        if (chamberPathRef.current.length > 0) {
          const ok = await mutateActiveChamber((ctx) => {
            const nextNodes = { ...ctx.graph.nodes };
            for (const item of prepared) {
              const innerNode: NodeInstance = {
                uid: item.nodeUid,
                primitive: item.packNode.primitive,
                ...(item.memberPrefab
                  ? { prefabId: item.memberPrefab.id, syncedPrefabVersion: item.memberPrefab.version }
                  : {}),
                overrides: structuredClone(item.packNode.overrides ?? {}),
                lifecycle: "active",
                execMode: "active",
              };
              nextNodes[item.nodeUid] = innerNode;
            }
            const nextEdges = { ...ctx.graph.edges };
            for (const edge of resolvedEdges) {
              nextEdges[edge.id] = edge;
            }
            const nextLayout: Layout = ctx.layout
              ? { ...ctx.layout, nodes: { ...ctx.layout.nodes, ...layoutPatch } }
              : { schemaVersion: 1 as const, graphId: ctx.graph.id, nodes: { ...layoutPatch } };
            return {
              graph: { ...ctx.graph, nodes: nextNodes, edges: nextEdges },
              layout: nextLayout,
            };
          }, `子流程内展开节点包 ${prefab.name}`);
          if (ok && createdUids.length > 0) {
            interactionStore.setSelectedNodes(createdUids);
            interactionStore.notify(
              pickLocale(
                localeRef.current,
                `已展开节点包「${prefab.name}」（${createdUids.length} 个节点）`,
                `Expanded node pack "${localizePrefab(prefab, localeRef.current).name}" (${createdUids.length} nodes)`,
              ),
              "success",
            );
            onCreated?.(createdUids[0]!);
          }
          return ok;
        }

        const ops: Array<Record<string, unknown>> = [];
        for (const item of prepared) {
          if (item.memberPrefab) {
            const hasOverrides = Boolean(
              item.packNode.overrides && Object.keys(item.packNode.overrides).length > 0,
            );
            ops.push({
              op: "instantiate_prefab",
              prefabId: item.memberPrefab.id,
              uid: item.nodeUid,
              ...(hasOverrides ? { overrides: structuredClone(item.packNode.overrides) } : {}),
            });
          } else {
            ops.push({
              op: "add_custom_node",
              uid: item.nodeUid,
              primitive: item.packNode.primitive,
              config: structuredClone(item.packNode.overrides ?? {}),
            });
          }
        }
        for (const edge of resolvedEdges) {
          ops.push({ op: "add_edge", edge });
        }

        layoutStore.setNodesPositions(layoutPatch, { persist: true });
        for (const item of prepared) {
          if (Object.keys(item.presPatch).length > 0) {
            layoutStore.setNodePresentation(item.nodeUid, item.presPatch, { persist: true });
          }
        }
        await layoutStore.flush();
        const ok = await applyOps(ops, `展开节点包 ${prefab.name}`);
        if (!ok) {
          for (const nodeUid of createdUids) {
            layoutStore.removeNode(nodeUid, { persist: true });
          }
          await layoutStore.flush();
          return false;
        }
        const snapNodes = layoutStore.getSnapshot().nodes;
        const missingPatch: Record<string, LayoutEntry> = {};
        for (const item of prepared) {
          if (!snapNodes[item.nodeUid]) {
            missingPatch[item.nodeUid] = layoutPatch[item.nodeUid]!;
          }
        }
        if (Object.keys(missingPatch).length > 0) {
          layoutStore.setNodesPositions(missingPatch, { persist: true });
          for (const item of prepared) {
            if (missingPatch[item.nodeUid] && Object.keys(item.presPatch).length > 0) {
              layoutStore.setNodePresentation(item.nodeUid, item.presPatch, { persist: true });
            }
          }
        }
        if (createdUids.length > 0) {
          interactionStore.setSelectedNodes(createdUids);
          interactionStore.notify(
            pickLocale(
              localeRef.current,
              `已展开节点包「${prefab.name}」（${createdUids.length} 个节点）`,
              `Expanded node pack "${localizePrefab(prefab, localeRef.current).name}" (${createdUids.length} nodes)`,
            ),
            "success",
          );
          onCreated?.(createdUids[0]!);
        }
        return true;
      }

      // ── 2. 单节点 / 预制室（Chamber Prefab）Unity 实例化 ──
      const uid = `${prefab.id.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "node"}_${newUid("n").split("_")[1]}`;
      const inheritedDefaults =
        currentPrefabsById[prefab.id] !== undefined
          ? resolvePrefabDefaults(prefab.id, currentPrefabsById).defaults
          : (prefab.defaults ?? {});
      const presentation = resolvePrefabPresentation(prefab, currentPrefabsById);
      const isChamberPrefab =
        prefab.assetKind === "chamber" ||
        prefab.id === "builtin:chamber" ||
        overrides?.subgraph?.mode === "chamber" ||
        inheritedDefaults.subgraph?.mode === "chamber" ||
        prefab.defaults?.subgraph?.mode === "chamber";
      const hasFactoryInlineGraph = Boolean(
        inheritedDefaults.subgraph?.inlineGraph ?? prefab.defaults?.subgraph?.inlineGraph,
      );
      let effectiveOverrides: Partial<NodeConfig> | undefined =
        isChamberPrefab && !overrides?.subgraph?.inlineGraph && !hasFactoryInlineGraph
          ? (() => {
              const empty = createEmptyChamber({ id: uid, name: String(overrides?.label ?? prefab.name) });
              return {
                ...overrides,
                label: String(overrides?.label ?? prefab.name),
                ports: overrides?.ports ?? empty.ports,
                subgraph: {
                  mode: "chamber" as const,
                  targetGraphId: "",
                  inputMap: {},
                  outputMap: {},
                  inlineGraph: empty.inlineGraph,
                  inlineLayout: empty.inlineLayout,
                },
              };
            })()
          : prefab.id === "builtin:wiring-relay-in" && !overrides?.wiring?.groupId
            ? (() => {
                const identity = nextRelayGroupIdentity(activeTopologyRef.current, prefabsMap);
                const w = {
                  kind: "relay_in" as const,
                  groupId: identity.groupId,
                  groupName: identity.groupName,
                  color: identity.color,
                  channels: [],
                };
                return {
                  ...overrides,
                  label: identity.groupName,
                  nodeClass: "wiring" as const,
                  wiring: w,
                  ports: buildWiringPorts(w),
                };
              })()
            : prefab.id === "builtin:wiring-relay-out" && !overrides?.wiring?.groupId
              ? (() => {
                  const firstGroup = listRelayGroups(activeTopologyRef.current, prefabsMap).find(
                    (g) => g.relayInUids.length > 0,
                  );
                  const w = firstGroup
                    ? {
                        kind: "relay_out" as const,
                        groupId: firstGroup.groupId,
                        groupName: firstGroup.groupName,
                        color: firstGroup.color,
                        channels: firstGroup.channels.map((c) => ({ ...c })),
                      }
                    : {
                        kind: "relay_out" as const,
                        groupId: "relay_default",
                        groupName: "未绑定传线组",
                        color: "#0EA5E9",
                        channels: [],
                      };
                  return {
                    ...overrides,
                    label: w.groupName,
                    nodeClass: "wiring" as const,
                    wiring: w,
                    ports: buildWiringPorts(w),
                  };
                })()
              : overrides;
      const mergedInitConfig = { ...inheritedDefaults, ...(effectiveOverrides ?? {}) };
      const resolvedInitClass = resolveNodeClass(prefab.primitive, mergedInitConfig);
      const inferredShape =
        presentation?.shape ??
        inferCanonicalNodeShape({
          primitive: prefab.primitive,
          nodeClass: resolvedInitClass,
          prefabId: prefab.id,
          authorityRole: mergedInitConfig.authority?.role,
          isBoardNode: prefab.id === "builtin:source-board",
          sourceMode: mergedInitConfig.source?.mode,
          attachments: mergedInitConfig.source?.attachments,
        });
      const initSize = defaultSizeForNode({
        primitive: prefab.primitive,
        nodeClass: resolvedInitClass,
        prefabId: prefab.id,
        shape: inferredShape,
        aspectRatio: presentation?.aspectRatio ?? mergedInitConfig.mediaGen?.aspectRatio,
        bundleMode: mergedInitConfig.bundleOps?.mode,
        ruleCount: mergedInitConfig.bundleOps?.rules?.length,
        verifierMode: mergedInitConfig.verifier?.mode,
        quotaEnabled: mergedInitConfig.verifier?.quotaLoop?.enabled === true,
        sourceMode: mergedInitConfig.source?.mode,
      });
      const finalW = presentation?.w ?? initSize.width;
      const finalH = presentation?.h ?? initSize.height;
      const baseTopLeft = {
        x: point.x - finalW / 2,
        y: point.y - finalH / 2,
      };
      const extraEdge = buildExtraEdge ? buildExtraEdge(uid, effectiveOverrides, inheritedDefaults) : null;
      // 指挥官编号 = 谱系：拖线从某指挥官创生时自动成为其下级（C-01 → C-01-01），
      // 否则分配下一个顶层编号；用户在工厂里显式填写的 commanderId 永远优先。
      if (prefab.id === "builtin:commander" && !hasExplicitCommanderId(overrides)) {
        const requestedParent = String(overrides?.authority?.parentCommanderId ?? "").trim();
        let parentId = requestedParent || undefined;
        if (!parentId && extraEdge) {
          const sourceNode = activeTopologyRef.current.nodes[extraEdge.from];
          const sourceAuthority = sourceNode
            ? resolveNodeAuthorityConfig(sourceNode, prefabsMap)
            : undefined;
          const sourceCommanderId = String(sourceAuthority?.commanderId ?? "").trim();
          if (sourceAuthority?.role === "commander" && sourceCommanderId) parentId = sourceCommanderId;
        }
        const identity = nextCommanderIdentity(activeTopologyRef.current, prefabsMap, parentId);
        effectiveOverrides = {
          ...(effectiveOverrides ?? {}),
          authority: commanderAuthorityWithIdentity(
            prefab.defaults?.authority as Partial<NodeConfig["authority"]> | undefined,
            effectiveOverrides?.authority,
            identity,
          ),
        };
      }
      if (chamberPathRef.current.length > 0) {
        const innerNode: NodeInstance = {
          uid,
          primitive: prefab.primitive,
          prefabId: prefab.id,
          syncedPrefabVersion: prefab.version,
          overrides: effectiveOverrides ? structuredClone(effectiveOverrides) : {},
          lifecycle: "active",
          execMode: "active",
        };
        const ok = await mutateActiveChamber((ctx) => {
          const occupiedInChamber: OccupiedRectLike[] = Object.entries(ctx.layout?.nodes ?? {})
            .filter(([nodeId]) => ctx.graph.nodes[nodeId]?.lifecycle !== "archived")
            .map(([, entry]) => entry);
          const staggeredInChamber = findNonOverlappingPoint(baseTopLeft, occupiedInChamber);
          const chamberTargetPos: LayoutEntry = {
            x: staggeredInChamber.x,
            y: staggeredInChamber.y,
            w: finalW,
            h: finalH,
            sizeCustomized: false,
          };
          const nextLayout = ctx.layout
            ? { ...ctx.layout, nodes: { ...ctx.layout.nodes, [uid]: chamberTargetPos } }
            : { schemaVersion: 1 as const, graphId: ctx.graph.id, nodes: { [uid]: chamberTargetPos } };
          return {
            graph: {
              ...ctx.graph,
              nodes: { ...ctx.graph.nodes, [uid]: innerNode },
              edges: extraEdge ? { ...ctx.graph.edges, [extraEdge.id]: extraEdge } : ctx.graph.edges,
            },
            layout: nextLayout,
          };
        }, extraEdge ? `子流程内添加并连线 ${prefab.name}` : `子流程内添加 ${prefab.name}`);
        if (ok) {
          interactionStore.selectNode(uid);
          interactionStore.notify(
            extraEdge
              ? pickLocale(localeRef.current, `已创建「${prefab.name}」并完成连线`, `Created "${localizePrefab(prefab, localeRef.current).name}" and wired`)
              : pickLocale(localeRef.current, `已添加「${prefab.name}」`, `Added "${localizePrefab(prefab, localeRef.current).name}"`),
            "success",
          );
          onCreated?.(uid);
        }
        return ok;
      }
      const rootOccupiedMap = new Map<string, OccupiedRectLike>();
      for (const bn of builtNodesRef.current) {
        if (activeTopologyRef.current.nodes[bn.id]?.lifecycle === "archived") continue;
        rootOccupiedMap.set(bn.id, {
          x: bn.position.x,
          y: bn.position.y,
          w: bn.width ?? 320,
          h: bn.height ?? 220,
        });
      }
      for (const [nodeId, entry] of Object.entries(layoutStore.getSnapshot().nodes)) {
        if (activeTopologyRef.current.nodes[nodeId]?.lifecycle === "archived") continue;
        rootOccupiedMap.set(nodeId, {
          x: entry.x,
          y: entry.y,
          w: entry.w ?? 320,
          h: entry.h ?? 220,
        });
      }
      const activeRootOccupied: OccupiedRectLike[] = Array.from(rootOccupiedMap.values());
      const staggeredRoot = findNonOverlappingPoint(baseTopLeft, activeRootOccupied);
      const targetPos: LayoutEntry = {
        x: staggeredRoot.x,
        y: staggeredRoot.y,
        w: finalW,
        h: finalH,
        sizeCustomized: false,
      };
      // 先写并落盘目标坐标（外观字段留空，由 buildFlowGraph 动态继承 prefab.presentation，以便工厂改外观自动同步已有实例）。
      layoutStore.setNodesPositions({ [uid]: targetPos }, { persist: true });
      await layoutStore.flush();
      const createOps: Array<Record<string, unknown>> = [
        { op: "instantiate_prefab", prefabId: prefab.id, uid, ...(effectiveOverrides ? { overrides: effectiveOverrides } : {}) },
        ...(extraEdge ? [{ op: "add_edge", edge: extraEdge }] : []),
      ];
      const ok = await applyOps(
        createOps,
        extraEdge ? `拖线创建节点并连线 ${prefab.name}` : `添加节点 ${prefab.name}`,
      );
      if (!ok) {
        layoutStore.removeNode(uid, { persist: true });
        await layoutStore.flush();
        return false;
      }
      // 再次兜底确保本地布局与坐标一致（防极端并发）。
      if (!layoutStore.getSnapshot().nodes[uid]) {
        layoutStore.setNodesPositions({ [uid]: targetPos }, { persist: true });
      }
      interactionStore.selectNode(uid);
      interactionStore.notify(
        extraEdge
          ? pickLocale(localeRef.current, `已创建「${prefab.name}」并完成连线`, `Created "${localizePrefab(prefab, localeRef.current).name}" and wired`)
          : pickLocale(localeRef.current, `已添加「${prefab.name}」`, `Added "${localizePrefab(prefab, localeRef.current).name}"`),
        "success",
      );
      onCreated?.(uid);
      return true;
    },
    [mode, inChamber, mutateActiveChamber, applyOps, layoutStore, interactionStore],
  );

  /** 管理位「生子/建指挥官」：指挥官生成下级，AI 助手生成顶层指挥官。 */

  return { createNodeAtPoint };
}
