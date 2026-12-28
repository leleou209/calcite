/**
 * U04 Layer 4 · Spawn child commander/worker, merge into collection, extract collection item, ensure visible & bypass toggle.
 */
import type { FlowCanvasCtx } from "../view/canvas-ctx-type.ts";
import { deepMergeConfigField } from "../../../lib/prefab-diff.ts";
import { activePlacementRects } from "../../../lib/canvas-placement-ux.ts";
import { type MediaAttachment } from "../../../types.ts";
import { isChamberBusUid } from "../../../lib/port-wiring.ts";
import { useCallback } from "react";
import { resolveNodeAuthorityConfig, commanderAuthorityWithIdentity, hasExplicitCommanderId, nextCommanderIdentity } from "../../../lib/authority-registry.ts";
import {
  collectionAcceptHint,
  mergeCollectionItems,
  planCollectionMergeEdges,
} from "../../../lib/collection-logic.ts";
import { computeSequentialPalettePoint } from "../../../lib/canvas-placement-ux.ts";
import { resolvePrefabDefaults } from "../../../lib/prefab-diff.ts";
import { FLOW_NODE_HEIGHT, FLOW_NODE_WIDTH } from "../../../lib/flow-graph.ts";
import { pickLocale } from "../../../lib/i18n.ts";
import type { LayoutEntry, NodeConfig, Prefab } from "../../../types.ts";
import { findNonOverlappingPoint, newUid } from "./canvas-selection.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useCanvasNodeActions(ctx: FlowCanvasCtx) {
  const {
    topologyRef,
    activeTopologyRef,
    chamberPathRef,
    prefabs,
    prefabsByIdRef,
    prefabsMap,
    layoutStore,
    interactionStore,
    localeRef,
    applyOps,
    mutateActiveChamber,
    canvasRef,
    screenToFlowPosition,
    getNode,
    setCenter,
    getZoom,
    spawnChildCommanderRef,
    spawnChildWorkerRef,
    extractCollectionItemRef,
    ensureClickAddedNodeVisibleRef,
    toggleBypassSelectedRef,
    activeLayoutNodes,
    resolveMediaUrl,
    createNodeAtPoint,
    mode,
  built,
  inChamber,
  fitCanvasViewRef,
  setNodes,
} = ctx;

  const spawnChildCommander = useCallback(
    async (parentUid: string): Promise<void> => {
      if (mode !== "studio") return;
      const parentNode = activeTopologyRef.current.nodes[parentUid];
      if (!parentNode) return;
      const parentAuthority = resolveNodeAuthorityConfig(parentNode, prefabsMap);
      const parentRole = parentAuthority?.role;
      const parentCommanderId = String(parentAuthority?.commanderId ?? "").trim();
      if (parentRole !== "commander" && parentRole !== "assistant") {
        interactionStore.notify(
          pickLocale(localeRef.current, "当前节点不是管理位，无法创建指挥官", "This node cannot create a commander"),
          "warn",
        );
        return;
      }
      if (parentRole === "commander" && !parentCommanderId) {
        interactionStore.notify(
          pickLocale(localeRef.current, "指挥官缺少编号，无法生成下级", "Commander ID is missing"),
          "warn",
        );
        return;
      }
      const commanderPrefab = prefabsMap.get("builtin:commander");
      if (!commanderPrefab) {
        interactionStore.notify(
          pickLocale(localeRef.current, "缺少内置指挥官预制件", "Commander prefab is missing"),
          "error",
        );
        return;
      }
      const pos = layoutStore.getSnapshot().nodes[parentUid] ?? {
        x: 120,
        y: 140,
        w: 140,
        h: 140,
      };
      // 指挥官是环绕型节点：子节点沿圆周均布生成，不塞在固定“下方”或数据流列里。
      const adjacency = new Map<string, string[]>();
      for (const item of Object.values(activeTopologyRef.current.edges)) {
        if (!item.enabled) continue;
        const list = adjacency.get(item.from) ?? [];
        list.push(item.to);
        adjacency.set(item.from, list);
      }
      const centerX = pos.x + (pos.w ?? 140) / 2;
      const centerY = pos.y + (pos.h ?? 140) / 2;
      // 按已有直接子节点的方位找最大角度空隙，新节点落在空隙中点，保持圆周等距感。
      const layoutNodes = layoutStore.getSnapshot().nodes;
      const childAngles = (adjacency.get(parentUid) ?? [])
        .map((childUid) => layoutNodes[childUid])
        .filter((entry): entry is LayoutEntry => Boolean(entry))
        .map((entry) => {
          const cx = entry.x + (entry.w ?? 140) / 2;
          const cy = entry.y + (entry.h ?? 140) / 2;
          const normalized = Math.atan2(cy - centerY, cx - centerX);
          return normalized < 0 ? normalized + Math.PI * 2 : normalized;
        })
        .sort((a, b) => a - b);
      let spawnAngle: number;
      if (childAngles.length === 0) {
        spawnAngle = -Math.PI / 2;
      } else if (childAngles.length === 1) {
        spawnAngle = childAngles[0]! + Math.PI;
      } else {
        let bestGap = -1;
        let bestMid = 0;
        for (let index = 0; index < childAngles.length; index += 1) {
          const current = childAngles[index]!;
          const next = childAngles[(index + 1) % childAngles.length]!;
          const gap = (next - current + Math.PI * 2) % (Math.PI * 2);
          if (gap > bestGap) {
            bestGap = gap;
            bestMid = current + gap / 2;
          }
        }
        spawnAngle = bestMid;
      }
      const orbitRadius = Math.max(pos.w ?? 140, pos.h ?? 140) / 2 + 100;
      const point = {
        x: centerX + Math.cos(spawnAngle) * orbitRadius,
        y: centerY + Math.sin(spawnAngle) * orbitRadius,
      };
      const fromPort = "required";
      await createNodeAtPoint(
        commanderPrefab,
        point,
        parentRole === "commander"
          ? { authority: { role: "commander", parentCommanderId: parentCommanderId } }
          : { authority: { role: "commander" } },
        (uid: string) => ensureClickAddedNodeVisibleRef.current?.(uid),
(createdUid: string) => ({
            id: `e_${parentUid}_${createdUid}`,
            from: parentUid,
            fromPort,
            to: createdUid,
            toPort: "in",
            kind: "required",
            label: "指挥",
            enabled: true,
          }),
      );
    },
    [createNodeAtPoint, interactionStore, layoutStore, mode, prefabsMap],
  );
  spawnChildCommanderRef.current = spawnChildCommander;

  /** 指挥官「生工作节点」：沿圆周最大空隙生成工作 agent，并建立 surface→in 关系。 */
  const spawnChildWorker = useCallback(
    async (parentUid: string): Promise<void> => {
      if (mode !== "studio") return;
      const parentNode = activeTopologyRef.current.nodes[parentUid];
      if (!parentNode) return;
      const parentAuthority = resolveNodeAuthorityConfig(parentNode, prefabsMap);
      if (parentAuthority?.role !== "commander") return;
      const workerPrefab = prefabsMap.get("builtin:agent");
      if (!workerPrefab) return;
      const pos = layoutStore.getSnapshot().nodes[parentUid] ?? {
        x: 120,
        y: 140,
        w: 140,
        h: 140,
      };
      const centerX = pos.x + (pos.w ?? 140) / 2;
      const centerY = pos.y + (pos.h ?? 140) / 2;
      const layoutNodes = layoutStore.getSnapshot().nodes;
      const adjacency = new Map<string, string[]>();
      for (const item of Object.values(activeTopologyRef.current.edges)) {
        if (!item.enabled) continue;
        const list = adjacency.get(item.from) ?? [];
        list.push(item.to);
        adjacency.set(item.from, list);
      }
      const angles = (adjacency.get(parentUid) ?? [])
        .map((uid) => layoutNodes[uid])
        .filter((entry): entry is LayoutEntry => Boolean(entry))
        .map((entry) => {
          const angle = Math.atan2(
            entry.y + (entry.h ?? 140) / 2 - centerY,
            entry.x + (entry.w ?? 140) / 2 - centerX,
          );
          return angle < 0 ? angle + Math.PI * 2 : angle;
        })
        .sort((a, b) => a - b);
      let spawnAngle: number;
      if (angles.length === 0) spawnAngle = -Math.PI / 2;
      else if (angles.length === 1) spawnAngle = angles[0]! + Math.PI;
      else {
        let bestGap = -1;
        let bestMid = 0;
        for (let index = 0; index < angles.length; index += 1) {
          const current = angles[index]!;
          const next = angles[(index + 1) % angles.length]!;
          const gap = (next - current + Math.PI * 2) % (Math.PI * 2);
          if (gap > bestGap) {
            bestGap = gap;
            bestMid = current + gap / 2;
          }
        }
        spawnAngle = bestMid;
      }
      const orbitRadius = Math.max(pos.w ?? 140, pos.h ?? 140) / 2 + 240;
      const point = {
        x: centerX + Math.cos(spawnAngle) * orbitRadius,
        y: centerY + Math.sin(spawnAngle) * orbitRadius,
      };
      await createNodeAtPoint(
        workerPrefab,
        point,
        {
          label: "工作 agent",
          authority: {
            role: "worker",
            ...(String(parentAuthority.commanderId ?? "").trim()
              ? { ownerCommanderId: String(parentAuthority.commanderId).trim() }
              : {}),
          },
        },
        (uid: string) => ensureClickAddedNodeVisibleRef.current?.(uid),
        (createdUid: string) => ({
          id: `e_${parentUid}_${createdUid}`,
          from: parentUid,
          fromPort: "required",
          to: createdUid,
          toPort: "in",
          kind: "required",
          enabled: true,
        }),
      );
    },
    [createNodeAtPoint, layoutStore, mode, prefabsMap],
  );
  spawnChildWorkerRef.current = spawnChildWorker;

  /** 把节点 A 拖进集合 B：引用合并、连线改接、A 归档。 */
  const mergeNodeIntoCollection = useCallback(
    async (sourceUid: string, targetUid: string): Promise<boolean> => {
      if (sourceUid === targetUid) return false;
      const sourceNode = activeTopologyRef.current.nodes[sourceUid];
      const targetNode = activeTopologyRef.current.nodes[targetUid];
      if (!sourceNode || !targetNode) return false;
      const targetPrefab = targetNode.prefabId ? prefabsMap.get(targetNode.prefabId) : undefined;
      const targetConfig = deepMergeConfigField(
        targetPrefab?.defaults ?? {},
        targetNode.overrides ?? {},
      ) as Partial<NodeConfig>;
      const targetCollection = targetConfig.collection;
      if (!targetCollection) return false;
      const sourcePrefab = sourceNode.prefabId ? prefabsMap.get(sourceNode.prefabId) : undefined;
      const sourceConfig = deepMergeConfigField(
        sourcePrefab?.defaults ?? {},
        sourceNode.overrides ?? {},
      ) as Partial<NodeConfig>;
      const sourceBuilt = built.nodes.find((item) => item.id === sourceUid);
      const incoming =
        Array.isArray(sourceConfig.collection?.items) && sourceConfig.collection.items.length > 0
          ? sourceConfig.collection.items
          : Array.isArray(sourceConfig.source?.attachments) && sourceConfig.source.attachments.length > 0
            ? sourceConfig.source.attachments
            : (sourceBuilt?.data.attachments ?? []);
      if (incoming.length === 0) {
        interactionStore.notify(
          pickLocale(localeRef.current, "被拖节点没有可合并的资源或产物", "The dragged node has no collection items"),
          "warn",
        );
        return false;
      }
      const merged = mergeCollectionItems(targetCollection.items ?? [], incoming, targetCollection.kind);
      if (merged.rejected.length > 0) {
        interactionStore.notify(
          pickLocale(
            localeRef.current,
            `${merged.rejected.length} 项与${targetCollection.kind}的预览体系不匹配，已拒绝合并；${collectionAcceptHint(targetCollection.kind)}`,
            `${merged.rejected.length} items do not match this basket's preview family`,
          ),
          "warn",
        );
        return false;
      }
      if (merged.accepted.length === 0) {
        interactionStore.notify(
          pickLocale(localeRef.current, "没有新增项（内容已在集合中）", "No new items to merge"),
          "info",
        );
        return false;
      }
      const outPort = targetConfig.ports?.outputs?.[0]?.id ?? "items";
      const inPort = targetConfig.ports?.inputs?.[0]?.id ?? "in";
      const edgePlan = planCollectionMergeEdges(
        Object.values(activeTopologyRef.current.edges),
        sourceUid,
        targetUid,
        outPort,
        inPort,
      );
      const mergeMessage = `合并 ${sourceUid} → ${String(targetNode.overrides.label ?? targetPrefab?.name ?? targetUid)}`;
      if (inChamber) {
        // 芯片内拖拽合并必须写当前层 inlineGraph；根图 applyOps 会把内层 uid 当未知节点。
        const ok = await mutateActiveChamber((ctx) => {
          const target = ctx.graph.nodes[targetUid];
          const source = ctx.graph.nodes[sourceUid];
          if (!target || !source) return { graph: ctx.graph };
          const nextNodes = {
            ...ctx.graph.nodes,
            [targetUid]: {
              ...target,
              overrides: {
                ...target.overrides,
                collection: {
                  ...targetCollection,
                  items: merged.items,
                  autoMode: "snapshot" as const,
                  mergedFromUids: [...new Set([...(targetCollection.mergedFromUids ?? []), sourceUid])],
                },
              },
            },
            [sourceUid]: {
              ...source,
              lifecycle: "archived" as const,
              archivedAt: Date.now(),
              archivedReason: `合并进集合 ${targetUid}`,
            },
          };
          const nextEdges = { ...ctx.graph.edges };
          for (const edgeId of edgePlan.deleteEdgeIds) delete nextEdges[edgeId];
          for (const edge of edgePlan.addEdges) nextEdges[edge.id] = edge;
          return { graph: { ...ctx.graph, nodes: nextNodes, edges: nextEdges } };
        }, mergeMessage);
        if (ok) {
          interactionStore.selectNode(targetUid);
          interactionStore.notify(
            pickLocale(
              localeRef.current,
              `已合并 ${merged.accepted.length} 项，源节点已归档`,
              `Merged ${merged.accepted.length} items; source archived`,
            ),
            "success",
          );
        }
        return ok;
      }
      const ops: Array<Record<string, unknown>> = [
        {
          op: "patch_node_overrides",
          uid: targetUid,
          patch: {
            collection: {
              ...targetCollection,
              items: merged.items,
              autoMode: "snapshot",
              mergedFromUids: [...new Set([...(targetCollection.mergedFromUids ?? []), sourceUid])],
            },
          },
        },
      ];
      for (const edgeId of edgePlan.deleteEdgeIds) {
        ops.push({ op: "delete_edge", id: edgeId });
      }
      for (const edge of edgePlan.addEdges) {
        ops.push({ op: "add_edge", edge });
      }
      ops.push({ op: "archive_node", uid: sourceUid, reason: `合并进集合 ${targetUid}` });
      const ok = await applyOps(ops, mergeMessage);
      if (ok) {
        interactionStore.selectNode(targetUid);
        interactionStore.notify(
          pickLocale(
            localeRef.current,
            `已合并 ${merged.accepted.length} 项，源节点已归档`,
            `Merged ${merged.accepted.length} items; source archived`,
          ),
          "success",
        );
      }
      return ok;
    },
    [applyOps, built.nodes, interactionStore, prefabsMap, inChamber, mutateActiveChamber],
  );

  /**
   * 节点库点选「添加到画布」时的落位点（`size` 传真实 prefab 尺寸，宽节点才不会被 300×190 估算带出视口）：
   * 视口中心空闲就直接落中心；已被占用则沿工作流方向（从左到右，满行换行）寻找首个不重叠槽位，
   * 避免连续点选把节点叠成一摞。archived 节点先剔除，创建后的几何兜底仍由 `findNonOverlappingPoint` 负责。
   */
  const viewportCenterPoint = useCallback(
    (size?: { width?: number; height?: number }): { x: number; y: number } => {
      const rect = canvasRef.current?.getBoundingClientRect();
      const centerX = rect ? rect.left + rect.width / 2 : (window.innerWidth || 1280) / 2;
      const centerY = rect ? rect.top + rect.height / 2 : (window.innerHeight || 800) / 2;
      const center = screenToFlowPosition({ x: centerX, y: centerY });
      // 把当前画布视口的四角换算到画布坐标系，落位算法据此拒绝会越出屏幕的候选，
      // 否则「同一行最右节点右侧」在节点贴近视口右缘时会把新节点排到屏幕外。
      const topLeft = rect ? screenToFlowPosition({ x: rect.left, y: rect.top }) : null;
      const bottomRight = rect ? screenToFlowPosition({ x: rect.right, y: rect.bottom }) : null;
      const viewportBounds =
        topLeft && bottomRight
          ? { left: topLeft.x, top: topLeft.y, right: bottomRight.x, bottom: bottomRight.y }
          : undefined;
      // archived（已删除）节点不再参与碰撞锚定，否则旧位置会把新节点拉偏。
      const occupied = activePlacementRects(activeLayoutNodes, activeTopologyRef.current.nodes);
      return computeSequentialPalettePoint(center, occupied, size ?? {}, viewportBounds);
    },
    [activeLayoutNodes, screenToFlowPosition],
  );

  /** 集合项「抽出为节点」：在视口中心生成引用同一 URI 的 source 节点，可选从集合移除。 */
  const extractCollectionItem = useCallback(
    async (nodeUid: string, item: MediaAttachment, remove = false): Promise<void> => {
      const node = activeTopologyRef.current.nodes[nodeUid];
      if (!node) return;
      const prefabId =
        item.kind === "image"
          ? "builtin:source-media"
          : item.kind === "video"
            ? "builtin:source-video"
            : item.kind === "audio"
              ? "builtin:source-audio"
              : "builtin:source-document";
      const prefab = prefabsMap.get(prefabId) ?? prefabsMap.get("builtin:source-document");
      if (!prefab) return;
      const point = viewportCenterPoint({ width: 264, height: 212 });
      const ok = await createNodeAtPoint(
        prefab,
        point,
        {
          label: item.name || "集合项",
          source: {
            active: true,
            mode: item.kind === "image" || item.kind === "video" || item.kind === "audio" ? "media" : "files",
            attachments: [item],
          },
        },
        (uid: string) => ensureClickAddedNodeVisibleRef.current?.(uid),
      );
      if (ok && remove) {
        const prefabDefaults = node.prefabId ? prefabsMap.get(node.prefabId)?.defaults : undefined;
        const config = deepMergeConfigField(prefabDefaults ?? {}, node.overrides ?? {}) as Partial<NodeConfig>;
        const collection = config.collection;
        if (collection) {
          const nextCollection = {
            ...collection,
            items: (collection.items ?? []).filter((candidate) => candidate.uri !== item.uri),
            ...(collection.autoMode === "live" ? { autoMode: "snapshot" as const } : {}),
          };
          const message = `从集合抽出 ${item.name || item.uri}`;
          if (inChamber) {
            await mutateActiveChamber((ctx) => {
              const current = ctx.graph.nodes[nodeUid];
              if (!current) return { graph: ctx.graph };
              return {
                graph: {
                  ...ctx.graph,
                  nodes: {
                    ...ctx.graph.nodes,
                    [nodeUid]: {
                      ...current,
                      overrides: { ...current.overrides, collection: nextCollection },
                    },
                  },
                },
              };
            }, message);
          } else {
            await applyOps(
              [
                {
                  op: "patch_node_overrides",
                  uid: nodeUid,
                  patch: { collection: nextCollection },
                },
              ],
              message,
            );
          }
        }
      }
    },
    [applyOps, createNodeAtPoint, inChamber, mutateActiveChamber, prefabsMap, viewportCenterPoint],
  );
  extractCollectionItemRef.current = extractCollectionItem;

  /**
   * click-to-add 成功后的可见性兜底（仅点击添加路径调用，不干扰拖放落点数学）：
   * 节点未完整落在视口内时，保持当前 zoom 做最小平移；若当前缩放根本放不下整张卡，
   * 再交给既有 fitView（maxZoom 1.08）。
   */
  const ensureClickAddedNodeVisible = useCallback(
    (uid: string, size?: { width?: number; height?: number }): void => {
      const check = (attempt: number): void => {
        const node = getNode(uid);
        if (!node && attempt < 4) {
          window.setTimeout(() => check(attempt + 1), 60);
          return;
        }
        const entry = layoutStore.getSnapshot().nodes[uid];
        const w = node?.measured?.width ?? node?.width ?? entry?.w ?? size?.width ?? 0;
        const h = node?.measured?.height ?? node?.height ?? entry?.h ?? size?.height ?? 0;
        const x = node?.position.x ?? entry?.x;
        const y = node?.position.y ?? entry?.y;
        if (!(w > 0) || !(h > 0) || x === undefined || y === undefined) return;
        const rect = canvasRef.current?.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) return;
        const topLeft = screenToFlowPosition({ x: rect.left, y: rect.top });
        const bottomRight = screenToFlowPosition({ x: rect.right, y: rect.bottom });
        const margin = 24;
        const viewW = bottomRight.x - topLeft.x;
        const viewH = bottomRight.y - topLeft.y;
        if (!(viewW > 0) || !(viewH > 0)) return;
        if (w + margin * 2 > viewW || h + margin * 2 > viewH) {
          fitCanvasViewRef.current({ duration: 220 });
          return;
        }
        let dx = 0;
        let dy = 0;
        if (x + w + margin > bottomRight.x) dx = x + w + margin - bottomRight.x;
        else if (x - margin < topLeft.x) dx = x - margin - topLeft.x;
        if (y + h + margin > bottomRight.y) dy = y + h + margin - bottomRight.y;
        else if (y - margin < topLeft.y) dy = y - margin - topLeft.y;
        if (dx === 0 && dy === 0) return;
        setCenter((topLeft.x + bottomRight.x) / 2 + dx, (topLeft.y + bottomRight.y) / 2 + dy, {
          zoom: getZoom(),
          duration: 180,
        });
      };
      // 等 React Flow 完成本帧节点挂载与尺寸测量。
      window.setTimeout(() => check(0), 90);
    },
    [getNode, getZoom, layoutStore, screenToFlowPosition, setCenter],
  );
  ensureClickAddedNodeVisibleRef.current = ensureClickAddedNodeVisible;

  // P1-A：Ctrl+B 批量切换选中节点旁路态（active ↔ bypass），连线保持直通
  const toggleBypassSelectedNodes = useCallback(
    async (uids: string[]): Promise<void> => {
      const targetUids = uids.filter((id) => !isChamberBusUid(id) && Boolean(activeTopologyRef.current.nodes[id]));
      if (targetUids.length === 0) return;
      const allBypassed = targetUids.every((id) => activeTopologyRef.current.nodes[id]?.execMode === "bypass");
      const nextExecMode: "active" | "bypass" = allBypassed ? "active" : "bypass";
      const targetSet = new Set(targetUids);
      const prevExecModes = new Map<string, "active" | "bypass" | "mute">();
      for (const uid of targetUids) {
        prevExecModes.set(uid, activeTopologyRef.current.nodes[uid]?.execMode ?? "active");
      }
      // 乐观更新画布节点卡的旁路样式与徽章，确保按下 Ctrl+B 即刻可见
      setNodes((prev) =>
        prev.map((n) => {
          if (!targetSet.has(n.id) || n.type !== "calcite") return n;
          const cleanClass = (n.className ?? "").replace(/\b(?:is-bypassed|is-muted)\b/g, "").trim();
          return {
            ...n,
            className: nextExecMode === "bypass" ? `${cleanClass} is-bypassed`.trim() : cleanClass,
            data: { ...n.data, execMode: nextExecMode },
          };
        }),
      );
      let ok = false;
      if (chamberPathRef.current.length > 0) {
        ok = await mutateActiveChamber((ctx) => {
          const nextNodes = { ...ctx.graph.nodes };
          for (const uid of targetUids) {
            const cur = nextNodes[uid];
            if (cur) nextNodes[uid] = { ...cur, execMode: nextExecMode };
          }
          return { graph: { ...ctx.graph, nodes: nextNodes }, layout: ctx.layout };
        }, nextExecMode === "bypass" ? `旁路子流程内 ${targetUids.length} 个节点` : `恢复子流程内 ${targetUids.length} 个节点`);
      } else {
        const ops = targetUids.map((uid) => ({ op: "set_node_exec_mode", uid, execMode: nextExecMode }));
        ok = await applyOps(
          ops,
          nextExecMode === "bypass" ? `旁路 ${targetUids.length} 个节点` : `恢复 ${targetUids.length} 个节点`,
        );
      }
      if (!ok) {
        setNodes((prev) =>
          prev.map((n) => {
            if (!targetSet.has(n.id) || n.type !== "calcite") return n;
            const restoredMode = prevExecModes.get(n.id) ?? "active";
            const cleanClass = (n.className ?? "").replace(/\b(?:is-bypassed|is-muted)\b/g, "").trim();
            const modeClass = restoredMode === "bypass" ? "is-bypassed" : restoredMode === "mute" ? "is-muted" : "";
            return {
              ...n,
              className: modeClass ? `${cleanClass} ${modeClass}`.trim() : cleanClass,
              data: { ...n.data, execMode: restoredMode },
            };
          }),
        );
        return;
      }
      interactionStore.notify(
        nextExecMode === "bypass"
          ? pickLocale(localeRef.current, `已旁路 ${targetUids.length} 个节点（连线保持直通）`, `Bypassed ${targetUids.length} node(s) (wires pass through)`)
          : pickLocale(localeRef.current, `已恢复 ${targetUids.length} 个节点`, `Restored ${targetUids.length} node(s)`),
        "info",
      );
    },
    [applyOps, interactionStore, mutateActiveChamber, setNodes],
  );
  toggleBypassSelectedRef.current = toggleBypassSelectedNodes;

  // P2-4：右键菜单批量切换选中节点静音态（active ↔ mute）
  const toggleMuteSelectedNodes = useCallback(
    async (uids: string[]): Promise<void> => {
      const targetUids = uids.filter((id) => !isChamberBusUid(id) && Boolean(activeTopologyRef.current.nodes[id]));
      if (targetUids.length === 0) return;
      const allMuted = targetUids.every((id) => activeTopologyRef.current.nodes[id]?.execMode === "mute");
      const nextExecMode: "active" | "mute" = allMuted ? "active" : "mute";
      const targetSet = new Set(targetUids);
      const prevExecModes = new Map<string, "active" | "bypass" | "mute">();
      for (const uid of targetUids) {
        prevExecModes.set(uid, activeTopologyRef.current.nodes[uid]?.execMode ?? "active");
      }
      setNodes((prev) =>
        prev.map((n) => {
          if (!targetSet.has(n.id) || n.type !== "calcite") return n;
          const cleanClass = (n.className ?? "").replace(/\b(?:is-bypassed|is-muted)\b/g, "").trim();
          return {
            ...n,
            className: nextExecMode === "mute" ? `${cleanClass} is-muted`.trim() : cleanClass,
            data: { ...n.data, execMode: nextExecMode },
          };
        }),
      );
      let ok = false;
      if (chamberPathRef.current.length > 0) {
        ok = await mutateActiveChamber((ctx) => {
          const nextNodes = { ...ctx.graph.nodes };
          for (const uid of targetUids) {
            const cur = nextNodes[uid];
            if (cur) nextNodes[uid] = { ...cur, execMode: nextExecMode };
          }
          return { graph: { ...ctx.graph, nodes: nextNodes }, layout: ctx.layout };
        }, nextExecMode === "mute" ? `静音子流程内 ${targetUids.length} 个节点` : `恢复子流程内 ${targetUids.length} 个节点`);
      } else {
        const ops = targetUids.map((uid) => ({ op: "set_node_exec_mode", uid, execMode: nextExecMode }));
        ok = await applyOps(
          ops,
          nextExecMode === "mute" ? `静音 ${targetUids.length} 个节点` : `恢复 ${targetUids.length} 个节点`,
        );
      }
      if (!ok) {
        setNodes((prev) =>
          prev.map((n) => {
            if (!targetSet.has(n.id) || n.type !== "calcite") return n;
            const restoredMode = prevExecModes.get(n.id) ?? "active";
            const cleanClass = (n.className ?? "").replace(/\b(?:is-bypassed|is-muted)\b/g, "").trim();
            const modeClass = restoredMode === "bypass" ? "is-bypassed" : restoredMode === "mute" ? "is-muted" : "";
            return {
              ...n,
              className: modeClass ? `${cleanClass} ${modeClass}`.trim() : cleanClass,
              data: { ...n.data, execMode: restoredMode },
            };
          }),
        );
        return;
      }
      interactionStore.notify(
        nextExecMode === "mute"
          ? pickLocale(localeRef.current, `已静音 ${targetUids.length} 个节点（跳过执行且阻断输出）`, `Muted ${targetUids.length} node(s)`)
          : pickLocale(localeRef.current, `已恢复 ${targetUids.length} 个节点`, `Unmuted ${targetUids.length} node(s)`),
        "info",
      );
    },
    [applyOps, interactionStore, mutateActiveChamber, setNodes],
  );

  // P1-A：拖线放空地菜单选中预制件 → 原子实例化并连线

  return {
    spawnChildCommander,
    spawnChildWorker,
    mergeNodeIntoCollection,
    viewportCenterPoint,
    extractCollectionItem,
    ensureClickAddedNodeVisible,
    toggleBypassSelectedNodes,
    toggleMuteSelectedNodes,
  };
}
