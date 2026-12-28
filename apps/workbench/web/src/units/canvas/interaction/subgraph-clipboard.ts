/**
 * Wave C (UX-3) · Cross-Tab Subgraph Clipboard with deterministic UID, internal-edge & blackboard-slot remapping.
 * Persists serialized subgraphs in `localStorage` (`calcite.subgraphClipboard.v1`) so copy/paste works
 * seamlessly across graph tabs and inside/outside Chambers.
 */
import type { EdgeDef, Layout, LayoutEntry, NodeInstance, Prefab, Topology } from "../../../types.ts";
import { FLOW_NODE_HEIGHT, FLOW_NODE_WIDTH } from "../../../lib/flow-graph.ts";
import { isChamberBusUid } from "../../../lib/port-wiring.ts";

export const SUBGRAPH_CLIPBOARD_STORAGE_KEY = "calcite.subgraphClipboard.v1";

export type SubgraphBlackboardSlot = Topology["blackboard"][string];

export interface SubgraphClipboardNode {
  origUid: string;
  primitive: NodeInstance["primitive"];
  prefabId?: string;
  syncedPrefabVersion?: number;
  overrides: Record<string, unknown>;
  execMode: NodeInstance["execMode"];
}

export interface SubgraphClipboardEdge {
  fromUid: string;
  toUid: string;
  fromPort?: string;
  toPort?: string;
  kind: EdgeDef["kind"];
  conditionRoute?: string;
  label?: string;
  returnPolicy?: EdgeDef["returnPolicy"];
}

export interface SubgraphRelativePosition {
  dx: number;
  dy: number;
  w?: number;
  h?: number;
  orientation?: LayoutEntry["orientation"];
}

export interface SubgraphClipboardPayload {
  version: 1;
  copiedAt: number;
  sourceGraphId: string;
  nodes: SubgraphClipboardNode[];
  internalEdges: SubgraphClipboardEdge[];
  relativePositions: Record<string, SubgraphRelativePosition>;
  blackboardSlots: Record<string, SubgraphBlackboardSlot>;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function deepCloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function serializeSubgraphSelection(
  selectedUids: readonly string[],
  topology: Topology,
  layoutNodes: Readonly<Record<string, LayoutEntry>>,
): SubgraphClipboardPayload | null {
  const validUids = Array.from(new Set(selectedUids)).filter((uid) => {
    if (isChamberBusUid(uid)) return false;
    const node = topology.nodes[uid];
    return Boolean(node && node.lifecycle === "active");
  });
  if (validUids.length === 0) return null;

  const uidSet = new Set(validUids);
  const nodes: SubgraphClipboardNode[] = [];
  const rawPositions: Record<string, LayoutEntry> = {};
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;

  for (let i = 0; i < validUids.length; i++) {
    const uid = validUids[i]!;
    const node = topology.nodes[uid]!;
    nodes.push({
      origUid: uid,
      primitive: node.primitive,
      ...(node.prefabId ? { prefabId: node.prefabId } : {}),
      ...(typeof node.syncedPrefabVersion === "number" ? { syncedPrefabVersion: node.syncedPrefabVersion } : {}),
      overrides: deepCloneJson((node.overrides ?? {}) as Record<string, unknown>),
      execMode: node.execMode,
    });
    const entry = layoutNodes[uid] ?? {
      x: 120 + i * 260,
      y: 120,
      w: FLOW_NODE_WIDTH,
      h: FLOW_NODE_HEIGHT,
    };
    rawPositions[uid] = entry;
    if (entry.x < minX) minX = entry.x;
    if (entry.y < minY) minY = entry.y;
  }

  const originX = Number.isFinite(minX) ? minX : 120;
  const originY = Number.isFinite(minY) ? minY : 120;
  const relativePositions: Record<string, SubgraphRelativePosition> = {};
  for (const uid of validUids) {
    const pos = rawPositions[uid]!;
    relativePositions[uid] = {
      dx: Math.round(pos.x - originX),
      dy: Math.round(pos.y - originY),
      ...(typeof pos.w === "number" ? { w: pos.w } : {}),
      ...(typeof pos.h === "number" ? { h: pos.h } : {}),
      ...(pos.orientation !== undefined ? { orientation: pos.orientation } : {}),
    };
  }

  const internalEdges: SubgraphClipboardEdge[] = [];
  for (const edge of Object.values(topology.edges)) {
    if (!edge.enabled) continue;
    if (!uidSet.has(edge.from) || !uidSet.has(edge.to)) continue;
    internalEdges.push({
      fromUid: edge.from,
      toUid: edge.to,
      ...(edge.fromPort ? { fromPort: edge.fromPort } : {}),
      ...(edge.toPort ? { toPort: edge.toPort } : {}),
      kind: edge.kind,
      ...(edge.conditionRoute ? { conditionRoute: edge.conditionRoute } : {}),
      ...(edge.label ? { label: edge.label } : {}),
      ...(edge.returnPolicy ? { returnPolicy: deepCloneJson(edge.returnPolicy) } : {}),
    });
  }

  const blackboardSlots: Record<string, SubgraphBlackboardSlot> = {};
  const bb = topology.blackboard ?? {};
  for (const node of nodes) {
    const sb = (node.overrides as { stateBinding?: { messagesKey?: string; writeKey?: string } }).stateBinding;
    for (const key of [sb?.messagesKey, sb?.writeKey]) {
      if (key && bb[key]) blackboardSlots[key] = deepCloneJson(bb[key]!);
    }
  }

  return {
    version: 1,
    copiedAt: Date.now(),
    sourceGraphId: topology.id,
    nodes,
    internalEdges,
    relativePositions,
    blackboardSlots,
  };
}

export function writeSubgraphClipboard(
  payload: SubgraphClipboardPayload,
  storage?: StorageLike | null,
): boolean {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return false;
  try {
    store.setItem(SUBGRAPH_CLIPBOARD_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function readSubgraphClipboard(storage?: StorageLike | null): SubgraphClipboardPayload | null {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return null;
  try {
    const raw = store.getItem(SUBGRAPH_CLIPBOARD_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SubgraphClipboardPayload> | null;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.nodes) || parsed.nodes.length === 0) {
      return null;
    }
    return {
      version: 1,
      copiedAt: typeof parsed.copiedAt === "number" ? parsed.copiedAt : 0,
      sourceGraphId: typeof parsed.sourceGraphId === "string" ? parsed.sourceGraphId : "",
      nodes: parsed.nodes,
      internalEdges: Array.isArray(parsed.internalEdges) ? parsed.internalEdges : [],
      relativePositions:
        parsed.relativePositions && typeof parsed.relativePositions === "object" ? parsed.relativePositions : {},
      blackboardSlots:
        parsed.blackboardSlots && typeof parsed.blackboardSlots === "object" ? parsed.blackboardSlots : {},
    };
  } catch {
    return null;
  }
}

export interface SubgraphPastePlan {
  ops: Array<Record<string, unknown>>;
  uidMap: Record<string, string>;
  createdUids: string[];
  createdEdgeCount: number;
  positions: Record<string, LayoutEntry>;
  addedBlackboardKeys: string[];
}

export function planSubgraphPaste(
  payload: SubgraphClipboardPayload,
  targetTopology: Topology,
  anchorPos: { x: number; y: number },
  prefabs: readonly Prefab[],
  makeUid: (prefix: string) => string,
): SubgraphPastePlan {
  const prefabIds = new Set(prefabs.map((p) => p.id));
  const usedUids = new Set(Object.keys(targetTopology.nodes));
  const uidMap: Record<string, string> = {};
  const ops: Array<Record<string, unknown>> = [];
  const positions: Record<string, LayoutEntry> = {};
  const createdUids: string[] = [];

  for (const item of payload.nodes) {
    let nextUid = makeUid("n");
    while (usedUids.has(nextUid)) nextUid = makeUid("n");
    usedUids.add(nextUid);
    uidMap[item.origUid] = nextUid;
    createdUids.push(nextUid);

    const overrides = deepCloneJson(item.overrides ?? {});
    if (item.prefabId && prefabIds.has(item.prefabId)) {
      ops.push({ op: "instantiate_prefab", prefabId: item.prefabId, uid: nextUid, overrides });
    } else {
      ops.push({ op: "add_custom_node", uid: nextUid, primitive: item.primitive, config: overrides });
    }
    if (item.execMode && item.execMode !== "active") {
      ops.push({ op: "set_node_exec_mode", uid: nextUid, execMode: item.execMode });
    }
    const rel = payload.relativePositions[item.origUid] ?? { dx: 0, dy: 0 };
    positions[nextUid] = {
      x: Math.round(anchorPos.x + rel.dx),
      y: Math.round(anchorPos.y + rel.dy),
      w: rel.w ?? FLOW_NODE_WIDTH,
      h: rel.h ?? FLOW_NODE_HEIGHT,
      ...(rel.orientation !== undefined ? { orientation: rel.orientation } : {}),
    };
  }

  let createdEdgeCount = 0;
  for (const edge of payload.internalEdges) {
    const from = uidMap[edge.fromUid];
    const to = uidMap[edge.toUid];
    if (!from || !to) continue;
    const edgeId = makeUid("e");
    ops.push({
      op: "add_edge",
      edge: {
        id: edgeId,
        from,
        to,
        ...(edge.fromPort ? { fromPort: edge.fromPort } : {}),
        ...(edge.toPort ? { toPort: edge.toPort } : {}),
        kind: edge.kind,
        ...(edge.conditionRoute ? { conditionRoute: edge.conditionRoute } : {}),
        ...(edge.label ? { label: edge.label } : {}),
        ...(edge.returnPolicy ? { returnPolicy: deepCloneJson(edge.returnPolicy) } : {}),
        enabled: true,
      },
    });
    createdEdgeCount += 1;
  }

  const addedBlackboardKeys: string[] = [];
  const targetBb = targetTopology.blackboard ?? {};
  for (const [key, slot] of Object.entries(payload.blackboardSlots ?? {})) {
    if (!targetBb[key]) {
      addedBlackboardKeys.push(key);
      ops.push({
        op: "upsert_blackboard_slot",
        slot: deepCloneJson(slot),
      });
    }
  }

  return { ops, uidMap, createdUids, createdEdgeCount, positions, addedBlackboardKeys };
}

export function applySubgraphPasteToChamber(
  payload: SubgraphClipboardPayload,
  chamberGraph: Topology,
  chamberLayout: Layout | undefined,
  anchorPos: { x: number; y: number },
  makeUid: (prefix: string) => string,
): { graph: Topology; layout: Layout; createdUids: string[]; createdEdgeCount: number } {
  const usedUids = new Set(Object.keys(chamberGraph.nodes));
  const nextNodes: Topology["nodes"] = { ...chamberGraph.nodes };
  const nextEdges: Topology["edges"] = { ...chamberGraph.edges };
  const nextBb: Topology["blackboard"] = { ...(chamberGraph.blackboard ?? {}) };
  const nextLayoutNodes: Record<string, LayoutEntry> = { ...(chamberLayout?.nodes ?? {}) };
  const uidMap: Record<string, string> = {};
  const createdUids: string[] = [];

  for (const item of payload.nodes) {
    let nextUid = makeUid("n");
    while (usedUids.has(nextUid)) nextUid = makeUid("n");
    usedUids.add(nextUid);
    uidMap[item.origUid] = nextUid;
    createdUids.push(nextUid);
    nextNodes[nextUid] = {
      uid: nextUid,
      ...(item.prefabId ? { prefabId: item.prefabId } : {}),
      ...(typeof item.syncedPrefabVersion === "number" ? { syncedPrefabVersion: item.syncedPrefabVersion } : {}),
      primitive: item.primitive,
      overrides: deepCloneJson(item.overrides ?? {}),
      lifecycle: "active",
      execMode: item.execMode ?? "active",
    };
    const rel = payload.relativePositions[item.origUid] ?? { dx: 0, dy: 0 };
    nextLayoutNodes[nextUid] = {
      x: Math.round(anchorPos.x + rel.dx),
      y: Math.round(anchorPos.y + rel.dy),
      w: rel.w ?? FLOW_NODE_WIDTH,
      h: rel.h ?? FLOW_NODE_HEIGHT,
      ...(rel.orientation !== undefined ? { orientation: rel.orientation } : {}),
    };
  }

  let createdEdgeCount = 0;
  for (const edge of payload.internalEdges) {
    const from = uidMap[edge.fromUid];
    const to = uidMap[edge.toUid];
    if (!from || !to) continue;
    const id = makeUid("e");
    nextEdges[id] = {
      id,
      from,
      to,
      ...(edge.fromPort ? { fromPort: edge.fromPort } : {}),
      ...(edge.toPort ? { toPort: edge.toPort } : {}),
      kind: edge.kind,
      ...(edge.conditionRoute ? { conditionRoute: edge.conditionRoute } : {}),
      ...(edge.label ? { label: edge.label } : {}),
      ...(edge.returnPolicy ? { returnPolicy: deepCloneJson(edge.returnPolicy) } : {}),
      enabled: true,
    };
    createdEdgeCount += 1;
  }

  for (const [key, slot] of Object.entries(payload.blackboardSlots ?? {})) {
    if (!nextBb[key]) nextBb[key] = deepCloneJson(slot);
  }

  return {
    graph: { ...chamberGraph, nodes: nextNodes, edges: nextEdges, blackboard: nextBb },
    layout: {
      schemaVersion: 1,
      graphId: chamberLayout?.graphId ?? chamberGraph.id,
      nodes: nextLayoutNodes,
      ...(chamberLayout?.groups ? { groups: chamberLayout.groups } : {}),
      ...(chamberLayout?.viewport ? { viewport: chamberLayout.viewport } : {}),
    },
    createdUids,
    createdEdgeCount,
  };
}
