/**
 * W2-2 · Sugiyama-Lite 四阶段确定性 Auto-Layout + 框选命中 + 局部对齐。
 * 纯函数、零 DOM；100 节点 / 160 边预算 < 15ms。
 */
import type { EdgeDef, LayoutEntry, NodeInstance, Topology } from "../types.ts";
import {
  CANVAS_COL_GAP,
  CANVAS_GRID_STEP,
  CANVAS_NODE_H,
  CANVAS_NODE_W,
  CANVAS_ROW_GAP,
  isCustomNodeSize,
} from "./canvas-constants.ts";

export interface AutoLayoutOptions {
  nodeWidth?: number;
  nodeHeight?: number;
  colGap?: number;
  rowGap?: number;
  originX?: number;
  originY?: number;
  /** 框选局部重排：仅排布该子集，并锚定子集原包围盒左上角。 */
  subsetUids?: string[];
}

export interface AutoLayoutResult {
  positions: Record<string, LayoutEntry>;
  layerCount: number;
  reversedForwardEdges: string[];
  feedbackEdges: string[];
}

const snap8 = (n: number): number => Math.round(n / CANVAS_GRID_STEP) * CANVAS_GRID_STEP;

export function computeLayeredLayout(
  topology: Topology,
  currentNodes: Record<string, LayoutEntry>,
  opts: AutoLayoutOptions = {},
): AutoLayoutResult {
  const W = opts.nodeWidth ?? CANVAS_NODE_W;
  const H = opts.nodeHeight ?? CANVAS_NODE_H;
  const colGap = opts.colGap ?? CANVAS_COL_GAP;
  const rowGap = opts.rowGap ?? CANVAS_ROW_GAP;

  const allActive = Object.values(topology.nodes)
    .filter((node) => node.lifecycle === "active")
    .map((node) => node.uid)
    .sort();
  let S = allActive;
  let originX = opts.originX ?? 48;
  let originY = opts.originY ?? 80;

  if (opts.subsetUids && opts.subsetUids.length >= 2) {
    const subset = new Set(opts.subsetUids);
    S = allActive.filter((uid) => subset.has(uid));
    const xs = S.map((uid) => currentNodes[uid]?.x).filter((x): x is number => typeof x === "number");
    const ys = S.map((uid) => currentNodes[uid]?.y).filter((y): y is number => typeof y === "number");
    if (xs.length > 0) originX = Math.min(...xs);
    if (ys.length > 0) originY = Math.min(...ys);
  }

  if (S.length === 0) {
    return {
      positions: { ...currentNodes },
      layerCount: 0,
      reversedForwardEdges: [],
      feedbackEdges: [],
    };
  }

  const inSet = new Set(S);
  const edges = Object.values(topology.edges).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // ── Stage 1: 边分类 & 三色 DFS 破环 ──
  const forwardEdges: EdgeDef[] = [];
  const feedbackEdges: string[] = [];
  for (const edge of edges) {
    if (!edge.enabled) continue;
    if (!inSet.has(edge.from) || !inSet.has(edge.to) || edge.from === edge.to) continue;
    if (edge.kind === "reject" || edge.kind === "error") feedbackEdges.push(edge.id);
    else forwardEdges.push(edge);
  }

  const outgoing = new Map<string, EdgeDef[]>();
  const incomingCount = new Map<string, number>();
  for (const uid of S) {
    outgoing.set(uid, []);
    incomingCount.set(uid, 0);
  }
  for (const edge of forwardEdges) {
    outgoing.get(edge.from)!.push(edge);
    incomingCount.set(edge.to, (incomingCount.get(edge.to) ?? 0) + 1);
  }
  for (const list of outgoing.values()) list.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const color = new Map<string, 0 | 1 | 2>();
  for (const uid of S) color.set(uid, 0);
  const dagAdj = new Map<string, Set<string>>();
  const dagParents = new Map<string, Set<string>>();
  for (const uid of S) {
    dagAdj.set(uid, new Set());
    dagParents.set(uid, new Set());
  }
  const reversedForwardEdges: string[] = [];

  const dfs = (u: string): void => {
    color.set(u, 1);
    for (const edge of outgoing.get(u) ?? []) {
      const v = edge.to;
      if (color.get(v) === 1) {
        reversedForwardEdges.push(edge.id);
        continue;
      }
      dagAdj.get(u)!.add(v);
      dagParents.get(v)!.add(u);
      if (color.get(v) === 0) dfs(v);
    }
    color.set(u, 2);
  };

  const roots = [...S].sort((a, b) => {
    const aSource = topology.nodes[a]?.primitive === "source" ? 0 : 1;
    const bSource = topology.nodes[b]?.primitive === "source" ? 0 : 1;
    if (aSource !== bSource) return aSource - bSource;
    const aIn = incomingCount.get(a) ?? 0;
    const bIn = incomingCount.get(b) ?? 0;
    if (aIn !== bIn) return aIn - bIn;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  for (const uid of roots) if (color.get(uid) === 0) dfs(uid);

  // ── Stage 2: Kahn 最长路径分层 ──
  const inDeg = new Map<string, number>();
  for (const uid of S) inDeg.set(uid, dagParents.get(uid)!.size);
  const rank = new Map<string, number>();
  for (const uid of S) rank.set(uid, 0);

  const queue = S.filter((uid) => (inDeg.get(uid) ?? 0) === 0).sort();
  const topoOrder: string[] = [];
  while (queue.length > 0) {
    const u = queue.shift()!;
    topoOrder.push(u);
    for (const v of [...dagAdj.get(u)!].sort()) {
      rank.set(v, Math.max(rank.get(v) ?? 0, (rank.get(u) ?? 0) + 1));
      inDeg.set(v, (inDeg.get(v) ?? 1) - 1);
      if ((inDeg.get(v) ?? 0) === 0) {
        queue.push(v);
        queue.sort();
      }
    }
  }
  // 极少数残留（理论上三色 DFS 已保证 DAG）：按 uid 顺序补齐参与后续排序。
  for (const uid of S) if (!topoOrder.includes(uid)) topoOrder.push(uid);

  const maxRank = Math.max(0, ...[...rank.values()]);
  for (const uid of S) {
    if (
      topology.nodes[uid]?.primitive === "sink" &&
      dagAdj.get(uid)!.size === 0 &&
      dagParents.get(uid)!.size > 0
    ) {
      rank.set(uid, maxRank);
    }
  }

  const feedbackTouched = new Set<string>();
  for (const edge of edges) {
    if (!edge.enabled || (edge.kind !== "reject" && edge.kind !== "error")) continue;
    if (!inSet.has(edge.from) || !inSet.has(edge.to)) continue;
    feedbackTouched.add(edge.from);
    feedbackTouched.add(edge.to);
  }

  const isolated = S.filter(
    (uid) =>
      dagParents.get(uid)!.size === 0 && dagAdj.get(uid)!.size === 0 && !feedbackTouched.has(uid),
  );
  const isolatedSet = new Set(isolated);
  const connected = S.filter((uid) => !isolatedSet.has(uid));

  // ── Stage 3: 2-Pass Barycenter ──
  const columns: string[][] = Array.from({ length: maxRank + 1 }, () => []);
  for (const uid of connected) columns[Math.min(rank.get(uid) ?? 0, maxRank)]!.push(uid);
  for (const col of columns) col.sort();

  const average = (uid: string, neighbors: Set<string>, positions: Map<string, number>): number => {
    const values = [...neighbors]
      .map((n) => positions.get(n))
      .filter((v): v is number => typeof v === "number");
    if (values.length === 0) return positions.size + 1;
    return values.reduce((sum, value) => sum + value, 0) / values.length;
  };

  const indexMap = (col: string[]): Map<string, number> =>
    new Map(col.map((uid, index) => [uid, index]));

  for (let pass = 0; pass < 2; pass++) {
    for (let c = 1; c <= maxRank; c++) {
      const positions = indexMap(columns[c - 1]!);
      columns[c]!.sort(
        (a, b) =>
          average(a, dagParents.get(a)!, positions) - average(b, dagParents.get(b)!, positions) ||
          a.localeCompare(b),
      );
    }
    for (let c = maxRank - 1; c >= 0; c--) {
      const positions = indexMap(columns[c + 1]!);
      columns[c]!.sort(
        (a, b) =>
          average(a, dagAdj.get(a)!, positions) - average(b, dagAdj.get(b)!, positions) ||
          a.localeCompare(b),
      );
    }
  }

  // ── Stage 4: 居中对称打包 + 8px 对齐 ──
  const topMargin = feedbackEdges.length > 0 ? 32 : 0;
  const nonEmptyCols = columns.filter((col) => col.length > 0);
  const maxColHeight = Math.max(
    0,
    ...nonEmptyCols.map((col) => col.length * H + (col.length - 1) * rowGap),
  );

  // W7：一键排版只重排坐标，保留用户用 <NodeResizer> 拉出的自定义宽高。
  const sizeOf = (uid: string): { w: number; h: number } => {
    const existing = currentNodes[uid];
    if (existing && isCustomNodeSize(existing.w, existing.h)) {
      return { w: existing.w, h: existing.h };
    }
    return { w: W, h: H };
  };

  const positions: Record<string, LayoutEntry> = { ...currentNodes };
  nonEmptyCols.forEach((col, colIdx) => {
    const colHeight = col.length * H + (col.length - 1) * rowGap;
    const startY = originY + topMargin + Math.round((maxColHeight - colHeight) / 2);
    const x = snap8(originX + colIdx * (W + colGap));
    col.forEach((uid, rowIdx) => {
      const y = snap8(startY + rowIdx * (H + rowGap));
      positions[uid] = { x, y, ...sizeOf(uid) };
    });
  });

  if (isolated.length > 0) {
    const isoY = snap8(
      originY + topMargin + (connected.length > 0 ? maxColHeight + rowGap + 24 : 0),
    );
    isolated.forEach((uid, idx) => {
      positions[uid] = { x: snap8(originX + idx * (W + 48)), y: isoY, ...sizeOf(uid) };
    });
  }

  return {
    positions,
    layerCount: nonEmptyCols.length,
    reversedForwardEdges,
    feedbackEdges,
  };
}

/** 框选 AABB 相交命中（只考虑 active 节点）。 */
export function findNodesInMarquee(
  marquee: { startX: number; startY: number; curX: number; curY: number },
  nodes: Record<string, NodeInstance>,
  layoutNodes: Record<string, LayoutEntry>,
): string[] {
  const minX = Math.min(marquee.startX, marquee.curX);
  const maxX = Math.max(marquee.startX, marquee.curX);
  const minY = Math.min(marquee.startY, marquee.curY);
  const maxY = Math.max(marquee.startY, marquee.curY);
  const hits: string[] = [];
  for (const node of Object.values(nodes)) {
    if (node.lifecycle !== "active") continue;
    const box = layoutNodes[node.uid];
    if (!box) continue;
    const intersects = box.x <= maxX && box.x + box.w >= minX && box.y <= maxY && box.y + box.h >= minY;
    if (intersects) hits.push(node.uid);
  }
  return hits.sort();
}

export type AlignMode = "left" | "center_y" | "distribute_x" | "distribute_y";

/** 局部对齐 / 等距分布精确公式。 */
export function computeAlignedPositions(
  uids: string[],
  layoutNodes: Record<string, LayoutEntry>,
  mode: AlignMode,
): Record<string, { x: number; y: number }> {
  const entries = uids
    .map((uid) => ({ uid, box: layoutNodes[uid] }))
    .filter((entry): entry is { uid: string; box: LayoutEntry } => Boolean(entry.box));
  if (entries.length < 2) return {};
  const out: Record<string, { x: number; y: number }> = {};

  if (mode === "left") {
    const minX = Math.min(...entries.map((entry) => entry.box.x));
    for (const entry of entries) out[entry.uid] = { x: snap8(minX), y: entry.box.y };
  } else if (mode === "center_y") {
    const avgCy =
      entries.reduce((sum, entry) => sum + entry.box.y + entry.box.h / 2, 0) / entries.length;
    for (const entry of entries) {
      out[entry.uid] = { x: entry.box.x, y: snap8(avgCy - entry.box.h / 2) };
    }
  } else if (mode === "distribute_x" && entries.length >= 3) {
    const sorted = [...entries].sort((a, b) => a.box.x - b.box.x);
    const first = sorted[0]!.box.x;
    const last = sorted[sorted.length - 1]!.box.x;
    const step = (last - first) / (sorted.length - 1);
    sorted.forEach((entry, index) => {
      out[entry.uid] = { x: snap8(first + step * index), y: entry.box.y };
    });
  } else if (mode === "distribute_y" && entries.length >= 3) {
    const sorted = [...entries].sort((a, b) => a.box.y - b.box.y);
    const first = sorted[0]!.box.y;
    const last = sorted[sorted.length - 1]!.box.y;
    const step = (last - first) / (sorted.length - 1);
    sorted.forEach((entry, index) => {
      out[entry.uid] = { x: entry.box.x, y: snap8(first + step * index) };
    });
  }

  return out;
}
