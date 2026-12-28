/**
 * @calcite/graph —— B4 画布 ↔ 内核双向无损映射（specs/05 §2）。
 *
 * 三个纯函数：
 * - `toCanvasModel`：拓扑 + 布局 + 预制件 + 标脏 + 槽位 meta → 画布场景；
 * - `extractLayoutPatch`：仅提取坐标/尺寸/分组/视口（绝不碰拓扑版本）；
 * - `diffCanvasToOps`：画布逻辑草稿 → 标准 GraphOp[]（普通删除默认 archive_node）。
 */
import type {
  CanvasEdge,
  CanvasMappingGap,
  CanvasNode,
  CanvasScene,
  EdgeDefV2,
  GraphLayoutDef,
  GraphOp,
  GraphTopologyDef,
  NodeExecMode,
  NodeInstanceDef,
  NodeLayoutEntry,
  RunView,
  StaleState,
  ViewportState,
  CanvasGroupLayout,
} from "@calcite/contract";
import type { PrefabRegistryPort } from "./ports.ts";

export interface CanvasSlotMeta {
  latestEntry?: number;
  pinned?: boolean;
  /** 兼容 SlotArchiveStore.getSlotMeta 的 pin 对象形态。 */
  pin?: { pinned: boolean };
  lastCostUsd?: number;
}

/** CanvasScene 现已内置 archivedDrawer（P1-35），保留别名兼容早期调用方。 */
export type CanvasSceneV2 = CanvasScene;

export interface LayoutPatchInput {
  graphId?: string;
  nodes: Array<Pick<CanvasNode, "uid" | "x" | "y" | "w" | "h">>;
  groups?: Record<string, CanvasGroupLayout>;
  viewport?: ViewportState;
}

export interface CanvasLogicDraft {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  archivedDrawer?: CanvasNode[];
}

const DEFAULT_NODE_W = 220;
const DEFAULT_NODE_H = 96;

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 确定性分层布局：按 required + conditional 边分层，缺失坐标的新节点绝不堆在 (0,0)。 */
export function autoLayoutMissingNodes(
  topology: GraphTopologyDef,
  layout: GraphLayoutDef | undefined,
): Record<string, NodeLayoutEntry> {
  const positions: Record<string, NodeLayoutEntry> = {};
  const laidOut = layout?.nodes ?? {};

  const activeUids = Object.entries(topology.nodes)
    .filter(([, node]) => node.lifecycle === "active")
    .map(([uid]) => uid)
    .sort(compare);
  const activeSet = new Set(activeUids);

  const indegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  for (const uid of activeUids) {
    indegree.set(uid, 0);
    adjacency.set(uid, []);
  }
  for (const edge of Object.values(topology.edges)) {
    if (edge.enabled !== true) continue;
    if (edge.kind !== "required" && edge.kind !== "conditional") continue;
    if (!activeSet.has(edge.from) || !activeSet.has(edge.to)) continue;
    adjacency.get(edge.from)!.push(edge.to);
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  }
  for (const list of adjacency.values()) list.sort(compare);

  const level = new Map<string, number>();
  const ready = activeUids.filter((uid) => (indegree.get(uid) ?? 0) === 0).sort(compare);
  while (ready.length > 0) {
    const uid = ready.shift()!;
    if (level.has(uid)) continue;
    const current = level.get(uid) ?? 0;
    level.set(uid, current);
    for (const next of adjacency.get(uid) ?? []) {
      level.set(next, Math.max(level.get(next) ?? 0, current + 1));
      indegree.set(next, (indegree.get(next) ?? 0) - 1);
      if ((indegree.get(next) ?? 0) <= 0 && !level.has(next)) {
        ready.push(next);
        ready.sort(compare);
      }
    }
  }
  // 惰性条件环残留：给未分层节点补一层，保证确定性。
  const maxLevel = Math.max(0, ...[...level.values()]);
  for (const uid of activeUids) if (!level.has(uid)) level.set(uid, maxLevel + 1);

  const rowInLevel = new Map<number, number>();
  for (const uid of activeUids) {
    const own = laidOut[uid];
    if (own !== undefined) {
      positions[uid] = { ...own };
      continue;
    }
    const lv = level.get(uid) ?? 0;
    const row = rowInLevel.get(lv) ?? 0;
    rowInLevel.set(lv, row + 1);
    positions[uid] = {
      x: 80 + lv * 260,
      y: 80 + row * 150,
      w: DEFAULT_NODE_W,
      h: DEFAULT_NODE_H,
    };
  }

  // 归档节点：优先布局，缺失时按 UID 顺序排在左侧抽屉位。
  const archived = Object.entries(topology.nodes)
    .filter(([, node]) => node.lifecycle === "archived")
    .map(([uid]) => uid)
    .sort(compare);
  archived.forEach((uid, index) => {
    const own = laidOut[uid];
    positions[uid] = own !== undefined
      ? { ...own }
      : { x: 40, y: 40 + index * 120, w: DEFAULT_NODE_W, h: DEFAULT_NODE_H };
  });

  return positions;
}

export function toCanvasModel(
  topology: GraphTopologyDef,
  layout: GraphLayoutDef | undefined,
  prefabs: PrefabRegistryPort,
  staleness: Record<string, StaleState> = {},
  slotMeta: Record<string, CanvasSlotMeta> = {},
  runView?: RunView,
): CanvasSceneV2 {
  const positions = autoLayoutMissingNodes(topology, layout);
  const runStatus = new Map<string, CanvasNode["liveRunStatus"]>();
  for (const node of runView?.nodes ?? []) runStatus.set(node.nodeUid, node.status);

  const toNode = (uid: string, instance: NodeInstanceDef): CanvasNode => {
    const stale = staleness[uid] ?? {
      nodeUid: uid,
      status: "empty",
      reasons: [],
    };
    const prefab =
      instance.prefabId !== undefined ? prefabs.get(instance.prefabId) : undefined;
    let overrideCount = 0;
    let label = instance.overrides.label ?? prefab?.name ?? uid;
    try {
      overrideCount = prefabs.diffOverrides(instance).length;
      const resolved = prefabs.resolveInstance(instance).label;
      if (resolved.length > 0) label = resolved;
    } catch {
      label = instance.overrides.label ?? prefab?.name ?? uid;
    }
    const position = positions[uid] ?? {
      x: 0,
      y: 0,
      w: DEFAULT_NODE_W,
      h: DEFAULT_NODE_H,
    };
    const meta = slotMeta[uid];
    const canvas: CanvasNode = {
      uid,
      label,
      primitive: instance.primitive,
      x: position.x,
      y: position.y,
      w: position.w,
      h: position.h,
      execMode: instance.execMode,
      lifecycle: instance.lifecycle,
      staleStatus: stale.status,
      staleReasons: stale.reasons,
      overrideCount,
      prefabOutdated:
        instance.prefabId !== undefined &&
        instance.syncedPrefabVersion !== undefined &&
        prefab !== undefined &&
        instance.syncedPrefabVersion < prefab.version,
      pinned: meta?.pinned ?? meta?.pin?.pinned ?? stale.status === "pinned",
      ...(meta?.latestEntry !== undefined || stale.latestEntry !== undefined
        ? { latestEntry: meta?.latestEntry ?? stale.latestEntry }
        : {}),
      ...(meta?.lastCostUsd !== undefined ? { lastCostUsd: meta.lastCostUsd } : {}),
      ...(runStatus.get(uid) !== undefined ? { liveRunStatus: runStatus.get(uid) } : {}),
    };
    if (instance.prefabId !== undefined) canvas.prefabId = instance.prefabId;
    return canvas;
  };

  const mainNodes: CanvasNode[] = [];
  const archivedDrawer: CanvasNode[] = [];
  for (const uid of Object.keys(topology.nodes).sort(compare)) {
    const instance = topology.nodes[uid];
    const node = toNode(uid, instance);
    if (instance.lifecycle === "active") mainNodes.push(node);
    else archivedDrawer.push(node);
  }

  const activeSet = new Set(mainNodes.map((node) => node.uid));
  const edges: CanvasEdge[] = [];
  for (const edge of Object.values(topology.edges).sort((a, b) => compare(a.id, b.id))) {
    if (!activeSet.has(edge.from) || !activeSet.has(edge.to)) continue;
    edges.push({
      id: edge.id,
      from: edge.from,
      to: edge.to,
      kind: edge.kind,
      ...(edge.conditionRoute !== undefined ? { conditionRoute: edge.conditionRoute } : {}),
      ...(edge.label !== undefined ? { label: edge.label } : {}),
      enabled: edge.enabled,
      animated: runStatus.get(edge.from) === "running",
    });
  }

  const gaps: CanvasMappingGap[] = [];
  return { nodes: mainNodes, edges, gaps, archivedDrawer };
}

type LayoutNodeInput = Pick<CanvasNode, "uid" | "x" | "y" | "w" | "h">;

export function extractLayoutPatch(input: LayoutPatchInput): GraphLayoutDef;
export function extractLayoutPatch(
  graphId: string,
  nodes: LayoutNodeInput[],
  groups?: Record<string, CanvasGroupLayout>,
  viewport?: ViewportState,
): GraphLayoutDef;
export function extractLayoutPatch(
  nodes: LayoutNodeInput[],
  groups?: Record<string, CanvasGroupLayout>,
  viewport?: ViewportState,
  graphId?: string,
): GraphLayoutDef;
export function extractLayoutPatch(
  first: string | LayoutNodeInput[] | LayoutPatchInput,
  second?: LayoutNodeInput[] | Record<string, CanvasGroupLayout>,
  third?: Record<string, CanvasGroupLayout> | ViewportState,
  fourth?: ViewportState | string,
): GraphLayoutDef {
  let input: LayoutPatchInput;
  if (typeof first === "string") {
    input = {
      graphId: first,
      nodes: (second as LayoutNodeInput[] | undefined) ?? [],
      ...(third !== undefined ? { groups: third as Record<string, CanvasGroupLayout> } : {}),
      ...(fourth !== undefined && typeof fourth !== "string"
        ? { viewport: fourth as ViewportState }
        : {}),
    };
  } else if (Array.isArray(first)) {
    input = {
      graphId: typeof fourth === "string" ? fourth : undefined,
      nodes: first,
      ...(second !== undefined && !Array.isArray(second)
        ? { groups: second as Record<string, CanvasGroupLayout> }
        : {}),
      ...(third !== undefined && typeof third === "object"
        ? { viewport: third as ViewportState }
        : {}),
    };
  } else {
    input = first;
  }

  const nodes: Record<string, NodeLayoutEntry> = {};
  for (const node of input.nodes) {
    nodes[node.uid] = { x: node.x, y: node.y, w: node.w, h: node.h };
  }
  return {
    schemaVersion: 1,
    graphId: input.graphId ?? "",
    nodes,
    ...(input.groups !== undefined ? { groups: structuredClone(input.groups) } : {}),
    ...(input.viewport !== undefined ? { viewport: { ...input.viewport } } : {}),
  };
}

export function diffCanvasToOps(
  prev: GraphTopologyDef,
  next: CanvasLogicDraft,
  prefabs?: PrefabRegistryPort,
): { ops: GraphOp[]; gaps: CanvasMappingGap[] } {
  const ops: GraphOp[] = [];
  const gaps: CanvasMappingGap[] = [];

  const present = new Map<string, CanvasNode>();
  for (const node of next.archivedDrawer ?? []) present.set(node.uid, node);
  for (const node of next.nodes) present.set(node.uid, node);

  const resolvePrevLabel = (uid: string): string | undefined => {
    const instance = prev.nodes[uid];
    if (instance === undefined) return undefined;
    if (prefabs !== undefined) {
      try {
        const label = prefabs.resolveInstance(instance).label;
        if (label.length > 0) return label;
      } catch {
        /* 回退到实例信息 */
      }
      const prefab = instance.prefabId !== undefined ? prefabs.get(instance.prefabId) : undefined;
      return instance.overrides.label ?? prefab?.name ?? uid;
    }
    // 无预制件端口时无法得知未覆盖节点的默认 label：仅在实例显式覆盖时比较，
    // 避免把「预制件默认名」误判为一次标签修改（保证两参调用也双向幂等）。
    return Object.prototype.hasOwnProperty.call(instance.overrides, "label")
      ? instance.overrides.label
      : undefined;
  };

  // ── 节点增删改（按 uid 排序，保证确定性）──
  const presentUids = [...present.keys()].sort(compare);
  for (const uid of presentUids) {
    const canvasNode = present.get(uid)!;
    const instance = prev.nodes[uid];
    if (instance === undefined) {
      if (canvasNode.prefabId !== undefined) {
        ops.push({ op: "instantiate_prefab", uid, prefabId: canvasNode.prefabId });
      } else {
        gaps.push({
          path: `nodes.${uid}`,
          reason: "画布新增自定义节点缺少完整 NodeConfig，无法生成 add_custom_node",
        });
      }
      continue;
    }

    if (instance.lifecycle === "active" && canvasNode.lifecycle === "archived") {
      ops.push({ op: "archive_node", uid });
    } else if (instance.lifecycle === "archived" && canvasNode.lifecycle === "active") {
      ops.push({ op: "restore_node", uid });
    }

    if (instance.primitive !== canvasNode.primitive) {
      gaps.push({
        path: `nodes.${uid}.primitive`,
        reason: "GraphOp 不支持修改节点原语（需重建节点）",
      });
    }
    if ((instance.prefabId ?? undefined) !== (canvasNode.prefabId ?? undefined)) {
      gaps.push({
        path: `nodes.${uid}.prefabId`,
        reason: "GraphOp 不支持直接换绑预制件（需重建节点或另存为新预制件）",
      });
    }

    const prevLabel = resolvePrevLabel(uid);
    if (prevLabel !== undefined && canvasNode.label !== prevLabel) {
      ops.push({
        op: "patch_node_overrides",
        uid,
        patch: { label: canvasNode.label },
      });
    }

    if (canvasNode.execMode !== instance.execMode) {
      ops.push({
        op: "set_node_exec_mode",
        uid,
        execMode: canvasNode.execMode as NodeExecMode,
      });
    }
  }

  // 画布删除 → 默认归档，绝不硬删（保护历史档案）
  for (const uid of Object.keys(prev.nodes).sort(compare)) {
    const instance = prev.nodes[uid];
    if (instance.lifecycle !== "active") continue;
    if (present.has(uid)) continue;
    ops.push({ op: "archive_node", uid });
  }

  // ── 边增删改 ──
  const archivedUids = new Set<string>();
  for (const [uid, node] of Object.entries(prev.nodes)) {
    if (node.lifecycle === "archived") archivedUids.add(uid);
  }
  for (const node of present.values()) {
    if (node.lifecycle === "archived") archivedUids.add(node.uid);
  }

  const nextEdges = new Map(next.edges.map((edge) => [edge.id, edge]));

  for (const id of Object.keys(prev.edges).sort(compare)) {
    const edge = prev.edges[id];
    if (archivedUids.has(edge.from) || archivedUids.has(edge.to)) continue;
    const canvasEdge = nextEdges.get(id);
    if (canvasEdge === undefined) {
      ops.push({ op: "delete_edge", id });
      continue;
    }
    const patch = edgePatch(edge, canvasEdge);
    if (patch !== undefined) ops.push({ op: "update_edge", id, patch });
  }

  for (const id of [...nextEdges.keys()].sort(compare)) {
    if (prev.edges[id] !== undefined) continue;
    const edge = nextEdges.get(id)!;
    if (!prev.nodes[edge.from] || !prev.nodes[edge.to]) {
      gaps.push({
        path: `edges.${id}`,
        reason: "新增边的端点不在当前拓扑中",
      });
      continue;
    }
    ops.push({
      op: "add_edge",
      edge: {
        id,
        from: edge.from,
        to: edge.to,
        kind: edge.kind,
        ...(edge.conditionRoute !== undefined ? { conditionRoute: edge.conditionRoute } : {}),
        ...(edge.label !== undefined ? { label: edge.label } : {}),
        enabled: edge.enabled,
      },
    });
  }

  return { ops, gaps };
}

function edgePatch(
  prev: EdgeDefV2,
  next: CanvasEdge,
): Partial<Omit<EdgeDefV2, "id">> | undefined {
  const patch: Partial<Omit<EdgeDefV2, "id">> = {};
  let changed = false;
  if (prev.from !== next.from) {
    patch.from = next.from;
    changed = true;
  }
  if (prev.to !== next.to) {
    patch.to = next.to;
    changed = true;
  }
  if (prev.kind !== next.kind) {
    patch.kind = next.kind;
    changed = true;
  }
  const prevRoute = prev.conditionRoute;
  const nextRoute = next.conditionRoute;
  if (prevRoute !== nextRoute) {
    patch.conditionRoute = nextRoute;
    changed = true;
  }
  const prevLabel = prev.label;
  const nextLabel = next.label;
  if (prevLabel !== nextLabel) {
    patch.label = nextLabel;
    changed = true;
  }
  if (prev.enabled !== next.enabled) {
    patch.enabled = next.enabled;
    changed = true;
  }
  return changed ? patch : undefined;
}
