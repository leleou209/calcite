/**
 * Canvas Model Layer · Edge projection & commander scope overlay computation for buildFlowGraph.
 * Pure TypeScript — zero DOM / React dependencies.
 */
import type {
  AuthorityRole,
  CopilotProposal,
  EdgeDef,
  EdgeKind,
  ExecMode,
  ExposedControlDef,
  GateRequest,
  InputDeliveryMode,
  LayoutEntry,
  MediaAttachment,
  NodeClassId,
  NodeConfig,
  NodeInstance,
  NodeOrientation,
  NodePortsConfig,
  NodeShapeMode,
  PortBundleMode,
  PortDataType,
  PortDef,
  PortOrigin,
  PortRole,
  Prefab,
  Primitive,
  RunView,
  SlotMeta,
  Topology,
} from "../../../types.ts";
import { resolveAuthorityRelation } from "../../../lib/authority-ownership.ts";
import { formatEdgeKind } from "../../../lib/ui-labels.ts";
import type {
  FlowCategory,
  FlowDiffState,
  FlowGraphEdge,
  FlowGraphNode,
  FlowNodeData,
  FlowScopeOverlay,
} from "./flow-graph-types.ts";
import {
  EDGE_KIND_LABELS,
  categoryForNode,
  resolveEdgeSourceHandle,
  resolveEdgeTargetHandle,
  type FlowHandleSpec,
} from "./flow-graph-ports.ts";
import { convexHull, edgeFlowStateFor } from "./flow-graph-state.ts";

export interface BuildFlowNodeMeta {
  node: NodeInstance;
  category: FlowCategory;
  ports: { inputs: PortDef[]; outputs: PortDef[] };
  isBoard: boolean;
  sourceMode?: string;
  isChamberBus?: "in" | "out";
  authorityRole?: AuthorityRole;
  authority?: NodeConfig["authority"];
  socketizedParams?: string[];
  exposedControls?: ExposedControlDef[];
}

export interface BuildEdgesAndScopesInput {
  topology: Topology;
  prefabs: Map<string, Prefab>;
  nodes: FlowGraphNode[];
  present: Set<string>;
  diff: {
    added: Array<{ uid: string; prefabId?: string; overrides: Partial<NodeConfig> }>;
    modified: Map<string, Partial<NodeConfig>>;
    deleted: Set<string>;
    edges: Array<Pick<EdgeDef, "id" | "from" | "to" | "fromPort" | "toPort" | "kind" | "conditionRoute" | "label">>;
  };
  nodeMetaByUid: Map<string, BuildFlowNodeMeta>;
  runView?: RunView | null;
  runVerdict?: ReadonlyMap<string, "PASS" | "REJECT" | undefined>;
}

export function buildFlowGraphEdgesAndScopes(input: BuildEdgesAndScopesInput): {
  edges: FlowGraphEdge[];
  scopes: FlowScopeOverlay[];
} {
  const { topology, prefabs, nodes, present, diff, nodeMetaByUid, runView, runVerdict } = input;
  const edges: FlowGraphEdge[] = [];
  const flowNodeByUid = new Map(nodes.map((node) => [node.id, node]));
  const managementAnchorsByUid = new Map<string, NonNullable<FlowNodeData["managementAnchors"]>>();
  const centerOf = (node: FlowGraphNode): { x: number; y: number } => ({
    x: node.position.x + node.width / 2,
    y: node.position.y + node.height / 2,
  });
  const addManagementAnchor = (
    uid: string,
    anchor: NonNullable<FlowNodeData["managementAnchors"]>[number],
  ): void => {
    const list = managementAnchorsByUid.get(uid) ?? [];
    if (!list.some((item) => item.id === anchor.id)) list.push(anchor);
    managementAnchorsByUid.set(uid, list);
  };
  const pushEdge = (
    edge: Pick<EdgeDef, "id" | "from" | "to" | "fromPort" | "toPort" | "kind" | "conditionRoute" | "label">,
    sourceCategory: FlowCategory,
    diffState: FlowDiffState,
  ): void => {
    if (!present.has(edge.from) || !present.has(edge.to)) return;
    const deleted = diff.deleted.has(edge.from) || diff.deleted.has(edge.to);
    const flowState = edgeFlowStateFor(edge, runView, runVerdict);
    const active = flowState === "flowing";
    const targetMeta = nodeMetaByUid.get(edge.to);
    let targetHandle = resolveEdgeTargetHandle(
      targetMeta?.node,
      targetMeta?.category ?? "worker",
      targetMeta?.ports,
      edge.toPort,
      targetMeta
        ? {
            isBoard: targetMeta.isBoard,
            sourceMode: targetMeta.sourceMode,
            authorityRole: targetMeta.authorityRole,
            socketizedParams: targetMeta.socketizedParams,
            exposedControls: targetMeta.exposedControls,
          }
        : undefined,
    );
    const sourceMeta = nodeMetaByUid.get(edge.from);
    let resolvedSourceHandle = resolveEdgeSourceHandle(
      edge,
      sourceMeta?.node,
      sourceMeta?.category ?? sourceCategory,
      sourceMeta?.ports,
      sourceMeta
        ? {
            isBoard: sourceMeta.isBoard,
            sourceMode: sourceMeta.sourceMode,
            isChamberBus: sourceMeta.isChamberBus,
            authorityRole: sourceMeta.authorityRole,
          }
        : undefined,
    );
    // 管理位不走固定端口：每条关系在球/椭圆表面最近点生成自己的接触点，无连线即无空槽。
    const isManagementRole = (role?: AuthorityRole): boolean =>
      role === "assistant" || role === "commander" || role === "supervisor";
    const sourceFlowNode = flowNodeByUid.get(edge.from);
    const targetFlowNode = flowNodeByUid.get(edge.to);
    if (isManagementRole(sourceMeta?.authorityRole) && sourceFlowNode && targetFlowNode) {
      const from = centerOf(sourceFlowNode);
      const to = centerOf(targetFlowNode);
      const anchorId = `mgmt_${edge.id}_out`;
      resolvedSourceHandle = anchorId;
      addManagementAnchor(edge.from, {
        id: anchorId,
        edgeId: edge.id,
        peerUid: edge.to,
        kind: "out",
        angle: Math.atan2(to.y - from.y, to.x - from.x),
      });
    }
    if (isManagementRole(targetMeta?.authorityRole) && sourceFlowNode && targetFlowNode) {
      const from = centerOf(sourceFlowNode);
      const to = centerOf(targetFlowNode);
      const anchorId = `mgmt_${edge.id}_in`;
      targetHandle = anchorId;
      addManagementAnchor(edge.to, {
        id: anchorId,
        edgeId: edge.id,
        peerUid: edge.from,
        kind: "in",
        angle: Math.atan2(from.y - to.y, from.x - to.x),
      });
    }
    const managementRelation =
      isManagementRole(sourceMeta?.authorityRole) || isManagementRole(targetMeta?.authorityRole);
    const managementRelationLabel = managementRelation
      ? resolveAuthorityRelation(sourceMeta?.authority, targetMeta?.authority)
      : undefined;
    const sourceRunNode = runView?.nodes.find((n) => n.nodeUid === edge.from);
    const targetRunNode = runView?.nodes.find((n) => n.nodeUid === edge.to);
    const routeKey = edge.kind === "conditional" ? edge.conditionRoute?.trim() : undefined;
    const decisionScore =
      routeKey && sourceRunNode?.lastRouteScores && typeof sourceRunNode.lastRouteScores[routeKey] === "number"
        ? sourceRunNode.lastRouteScores[routeKey]
        : undefined;
    const decisionActivated =
      routeKey && sourceRunNode?.lastRoutes
        ? sourceRunNode.lastRoutes.includes(routeKey)
        : undefined;
    const attentionScore = targetRunNode?.lastAttentionScores?.[edge.id];
    const attentionTierLabel = attentionScore
      ? attentionScore.tier === "full"
        ? "全文"
        : attentionScore.tier === "summary"
          ? "摘要"
          : "屏蔽"
      : undefined;
    const edgeLabel = managementRelationLabel ?? (
      decisionScore !== undefined && routeKey
        ? `${edge.label?.trim() || routeKey} · ${Math.round(decisionScore * 100)}%`
        : attentionScore && attentionTierLabel
          ? `注意力 ${Math.round(attentionScore.weight * 100)}% · ${attentionTierLabel}`
          : diffState === "added"
            ? `${EDGE_KIND_LABELS[edge.kind] ?? formatEdgeKind(edge.kind)} · 新增`
            : edge.kind === "required" && diffState === "none"
              ? undefined
              : edge.kind === "conditional" && routeKey
                ? `${edge.label?.trim() || routeKey}`
                : EDGE_KIND_LABELS[edge.kind]);
    const decisionStyle =
      decisionScore !== undefined
        ? decisionActivated
          ? { strokeWidth: Math.max(2.2, Math.min(3.6, 1.8 + decisionScore * 1.8)), opacity: 1 }
          : { strokeWidth: 1.2, opacity: 0.36, strokeDasharray: "4 4" }
        : attentionScore
          ? attentionScore.tier === "full"
            ? { strokeWidth: Math.max(2.4, Math.min(3.4, 1.8 + attentionScore.weight * 1.6)), opacity: 1 }
            : attentionScore.tier === "summary"
              ? { strokeWidth: 1.8, opacity: 0.78 }
              : { strokeWidth: 1.1, opacity: 0.28, strokeDasharray: "3 4" }
          : undefined;
    edges.push({
      id: edge.id,
      source: edge.from,
      target: edge.to,
      sourceHandle: resolvedSourceHandle,
      targetHandle,
      type: managementRelation ? "management" : "bezier",
      animated: diffState === "added" || flowState === "flowing" || Boolean(decisionActivated),
      ...(edgeLabel ? { label: edgeLabel } : {}),
      ...(decisionStyle ? { style: decisionStyle } : {}),
      className: [
        "flow-edge",
        `edge-${edge.kind}`,
        `edge-flow-${flowState}`,
        diffState === "added" ? "diff-added" : "",
        deleted ? "diff-deleted" : "",
        active || decisionActivated ? "edge-active" : "",
      ].filter(Boolean).join(" "),
      zIndex: edge.kind === "reject" || decisionActivated ? 3 : 2,
      data: {
        kind: edge.kind,
        diffState,
        active: active || Boolean(decisionActivated),
        flowState,
        reject: edge.kind === "reject",
        error: edge.kind === "error",
        ...(decisionScore !== undefined ? { decisionScore, decisionActivated: Boolean(decisionActivated) } : {}),
        ...(managementRelationLabel ? { relationLabel: managementRelationLabel } : {}),
      },
    });
  };

  for (const edge of Object.values(topology.edges).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (!edge.enabled) continue;
    const sourceNode = topology.nodes[edge.from];
    if (!sourceNode) continue;
    const sourcePrefab = sourceNode.prefabId ? prefabs.get(sourceNode.prefabId) : undefined;
    pushEdge(edge, categoryForNode(sourceNode, sourcePrefab), "none");
  }

  for (const edge of diff.edges) {
    if (!edge || !edge.from || !edge.to) continue;
    const sourceNode = topology.nodes[edge.from];
    const sourceCategory = sourceNode
      ? categoryForNode(sourceNode, sourceNode.prefabId ? prefabs.get(sourceNode.prefabId) : undefined)
      : (diff.added.find((ghost) => ghost.uid === edge.from)?.prefabId
        ? categoryForNode(
            { uid: edge.from, prefabId: diff.added.find((ghost) => ghost.uid === edge.from)?.prefabId, primitive: "worker", overrides: {}, lifecycle: "active", execMode: "active" },
            prefabs.get(diff.added.find((ghost) => ghost.uid === edge.from)?.prefabId ?? ""),
          )
        : "worker");
    pushEdge(edge, sourceCategory, "added");
  }

  for (const [uid, anchors] of managementAnchorsByUid) {
    const node = flowNodeByUid.get(uid);
    if (node) node.data.managementAnchors = anchors;
  }

  // 指挥官辖区：按 parentCommanderId 谱系（缺失时回退到指挥→指挥官边）计算直辖子树；
  // 非指挥官节点优先按 ownerCommanderId 归属，旧图再按“最深层指挥官的出边”推断。
  // 不再把所有启用的出边一律 BFS，否则协作/数据边会把兄弟辖区吞进来。
  const scopes: FlowScopeOverlay[] = [];
  const commanderNodes = nodes.filter((node) => node.data.authorityRole === "commander");
  if (commanderNodes.length > 0) {
    const byUid = new Map(nodes.map((node) => [node.id, node]));
    const commanderById = new Map<string, (typeof commanderNodes)[number]>();
    for (const commander of commanderNodes) {
      const id = String(commander.data.authorityCommanderId ?? "").trim();
      if (id && !commanderById.has(id)) commanderById.set(id, commander);
    }
    const parentByCommanderId = new Map<string, string>();
    for (const commander of commanderNodes) {
      const id = String(commander.data.authorityCommanderId ?? "").trim();
      const parent = String(commander.data.authorityParentCommanderId ?? "").trim();
      if (id && parent && commanderById.has(parent) && parent !== id) {
        parentByCommanderId.set(id, parent);
      }
    }
    // 旧图没有 parentCommanderId 时，只把明确标成“指挥/管辖/管理”的指挥官→指挥官边补成谱系；
// 普通协作/数据边不能决定辖区。
    for (const edge of Object.values(topology.edges)) {
      if (!edge.enabled) continue;
      const source = byUid.get(edge.from);
      const target = byUid.get(edge.to);
      if (source?.data.authorityRole !== "commander" || target?.data.authorityRole !== "commander") continue;
      if (!/指挥|管辖|管理|统辖/.test(String(edge.label ?? ""))) continue;
      const sourceId = String(source.data.authorityCommanderId ?? "").trim();
      const targetId = String(target.data.authorityCommanderId ?? "").trim();
      if (!sourceId || !targetId || sourceId === targetId) continue;
      if (!parentByCommanderId.has(targetId) && commanderById.has(sourceId)) {
        parentByCommanderId.set(targetId, sourceId);
      }
    }
    const childrenByParent = new Map<string, string[]>();
    for (const [childId, parentId] of parentByCommanderId) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(childId);
      childrenByParent.set(parentId, list);
    }
    const subtreeIds = (rootId: string): Set<string> => {
      const visited = new Set<string>([rootId]);
      const queue = [rootId];
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const child of childrenByParent.get(current) ?? []) {
          if (visited.has(child)) continue;
          visited.add(child);
          queue.push(child);
        }
      }
      return visited;
    };

    const explicitOwners = new Map<string, string>();
    for (const node of nodes) {
      if (node.data.authorityRole === "commander") continue;
      const owner = String(node.data.authorityOwnerCommanderId ?? "").trim();
      if (owner && commanderById.has(owner)) explicitOwners.set(node.id, owner);
    }
    const inferredOwners = new Map<string, string>();
    const ambiguousOwners = new Set<string>();
    for (const edge of Object.values(topology.edges)) {
      if (!edge.enabled) continue;
      const source = byUid.get(edge.from);
      const target = byUid.get(edge.to);
      if (!source || !target || target.data.authorityRole === "commander") continue;
      if (explicitOwners.has(target.id)) continue;
      const sourceId = String(source.data.authorityCommanderId ?? "").trim();
      if (!sourceId || !commanderById.has(sourceId)) continue;
      const sourceLevel = source.data.authorityLevel ?? 1;
      const previous = inferredOwners.get(target.id);
      if (!previous) {
        inferredOwners.set(target.id, sourceId);
        continue;
      }
      if (previous === sourceId) continue;
      const previousLevel = commanderById.get(previous)?.data.authorityLevel ?? 1;
      if (sourceLevel > previousLevel) {
        inferredOwners.set(target.id, sourceId);
        ambiguousOwners.delete(target.id);
      } else if (sourceLevel === previousLevel) {
        // 同级多个指挥官“都能到”同一节点，归属不唯一：不划进任何辖区，避免染色串线。
        ambiguousOwners.add(target.id);
      }
    }
    for (const uid of ambiguousOwners) inferredOwners.delete(uid);
    const owners = new Map<string, string>([...inferredOwners, ...explicitOwners]);

    for (const commander of commanderNodes) {
      const commanderId = String(commander.data.authorityCommanderId ?? "").trim();
      const subtree = commanderId ? subtreeIds(commanderId) : new Set<string>();
      const visited = new Set<string>([commander.id]);
      for (const childId of subtree) {
        const child = commanderById.get(childId);
        if (child) visited.add(child.id);
      }
      for (const [uid, owner] of owners) {
        if (subtree.has(owner)) visited.add(uid);
      }
      // 即使暂未生成下级，也保留指挥官自身辖区的浅色底，表示该区域已进入治理。
      const pad = 24;
      const rawPoints: Array<{ x: number; y: number }> = [];
      for (const uid of visited) {
        const node = byUid.get(uid);
        if (!node) continue;
        const left = node.position.x - pad;
        const top = node.position.y - pad;
        const right = node.position.x + node.width + pad;
        const bottom = node.position.y + node.height + pad;
        rawPoints.push(
          { x: left, y: top },
          { x: right, y: top },
          { x: right, y: bottom },
          { x: left, y: bottom },
        );
      }
      if (rawPoints.length === 0) continue;
      const points = convexHull(rawPoints);
      const minX = Math.min(...points.map((point) => point.x));
      const minY = Math.min(...points.map((point) => point.y));
      const maxX = Math.max(...points.map((point) => point.x));
      const maxY = Math.max(...points.map((point) => point.y));
      scopes.push({
        id: `scope-${commander.id}`,
        commanderUid: commander.id,
        commanderId: commander.data.authorityCommanderId ?? "C-01",
        level: commander.data.authorityLevel ?? 1,
        color: commander.data.authorityColor ?? "#7C3AED",
        x: minX,
        y: minY,
        width: maxX - minX,
        height: maxY - minY,
        points,
        memberUids: [...visited],
      });
    }
    scopes.sort((a, b) => a.level - b.level || b.width * b.height - a.width * a.height);
  }


  return { edges, scopes };
}
