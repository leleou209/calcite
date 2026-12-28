/**
 * Node v2 · 自由多边形交互雕刻、对称拖点、加删点、中轴拉伸与 Pen 闭合工具（纯 TS，零 React/DOM 依赖）。
 */
import type {
  GeometryVertex,
  GridSymmetryMode,
  NodeGeometryBlueprint,
  NodeSocketAnchorDef,
} from "../../../types.ts";
import { traceOuterPolygon } from "./grid-geometry-path.ts";
import {
  applyMidlineStretch,
  buildCompiledVerticesAndEdges,
  dedupeAndCleanVertices,
  ensureClockwise,
  normalizeOrigin,
  projectPointOntoPolygonPerimeter,
  signedArea2,
} from "./polygon-geometry-compiler.ts";
import { compileWeldedRailGeometry, normalizeRailConfig } from "./welded-rail-geometry.ts";

const roundQ = (v: number, step = 0.01): number => Math.round(v / step) * step;
const INTERSECT_EPS = 1e-6;

function orient2d(p: GeometryVertex, q: GeometryVertex, r: GeometryVertex): number {
  return (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
}

function pointOnSegment(p: GeometryVertex, q: GeometryVertex, r: GeometryVertex): boolean {
  return (
    q.x <= Math.max(p.x, r.x) + INTERSECT_EPS &&
    q.x >= Math.min(p.x, r.x) - INTERSECT_EPS &&
    q.y <= Math.max(p.y, r.y) + INTERSECT_EPS &&
    q.y >= Math.min(p.y, r.y) - INTERSECT_EPS
  );
}

/** 精确线段相交检测（用于多边形自交护栏）。 */
export function segmentsIntersect(
  a: GeometryVertex,
  b: GeometryVertex,
  c: GeometryVertex,
  d: GeometryVertex,
): boolean {
  const o1 = orient2d(a, b, c);
  const o2 = orient2d(a, b, d);
  const o3 = orient2d(c, d, a);
  const o4 = orient2d(c, d, b);
  if (
    ((o1 > INTERSECT_EPS && o2 < -INTERSECT_EPS) || (o1 < -INTERSECT_EPS && o2 > INTERSECT_EPS)) &&
    ((o3 > INTERSECT_EPS && o4 < -INTERSECT_EPS) || (o3 < -INTERSECT_EPS && o4 > INTERSECT_EPS))
  ) {
    return true;
  }
  if (Math.abs(o1) <= INTERSECT_EPS && pointOnSegment(a, c, b)) return true;
  if (Math.abs(o2) <= INTERSECT_EPS && pointOnSegment(a, d, b)) return true;
  if (Math.abs(o3) <= INTERSECT_EPS && pointOnSegment(c, a, d)) return true;
  if (Math.abs(o4) <= INTERSECT_EPS && pointOnSegment(c, b, d)) return true;
  return false;
}

/** 检测闭合多边形是否存在非邻边自交（忽略相邻边的共享端点）。 */
export function hasSelfIntersection(vertices: readonly GeometryVertex[]): boolean {
  const n = vertices.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i += 1) {
    const a = vertices[i]!;
    const b = vertices[(i + 1) % n]!;
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      const c = vertices[j]!;
      const d = vertices[(j + 1) % n]!;
      if (segmentsIntersect(a, b, c, d)) return true;
    }
  }
  return false;
}

function reprojectSocketAnchors(
  anchors: readonly NodeSocketAnchorDef[] | undefined,
  oldVerts: readonly GeometryVertex[],
  newVerts: readonly GeometryVertex[],
  cellSize: number,
  shiftGridX = 0,
  shiftGridY = 0,
): NodeSocketAnchorDef[] | undefined {
  if (!anchors || anchors.length === 0) return anchors ? [...anchors] : undefined;
  const oldPx = oldVerts.map((v) => ({ x: v.x * cellSize, y: v.y * cellSize }));
  const newPx = newVerts.map((v) => ({ x: v.x * cellSize, y: v.y * cellSize }));
  const { edges: oldEdges } = buildCompiledVerticesAndEdges(oldPx, cellSize);
  const { edges: newEdges } = buildCompiledVerticesAndEdges(newPx, cellSize);
  if (oldEdges.length === 0 || newEdges.length === 0) return [...anchors];

  const shiftPxX = shiftGridX * cellSize;
  const shiftPxY = shiftGridY * cellSize;

  return anchors.map((anchor) => {
    if (
      typeof anchor.edgeIndex !== "number" ||
      anchor.edgeIndex < 0 ||
      anchor.edgeIndex >= oldEdges.length ||
      typeof anchor.t !== "number" ||
      !Number.isFinite(anchor.t)
    ) {
      return { ...anchor };
    }
    const oldEdge = oldEdges[anchor.edgeIndex]!;
    const wx = oldEdge.ax + anchor.t * (oldEdge.bx - oldEdge.ax) - shiftPxX;
    const wy = oldEdge.ay + anchor.t * (oldEdge.by - oldEdge.ay) - shiftPxY;
    const hit = projectPointOntoPolygonPerimeter(wx, wy, newEdges, 0);
    if (!hit) return { ...anchor };
    return {
      ...anchor,
      side: hit.side,
      edgeIndex: hit.edgeIndex,
      t: hit.t,
    };
  });
}

function findClosestEdgeForPoint(
  verts: readonly GeometryVertex[],
  pt: GeometryVertex,
): { edgeIndex: number; dist: number; t: number } | null {
  const n = verts.length;
  if (n < 3) return null;
  let best: { edgeIndex: number; dist: number; t: number } | null = null;
  for (let i = 0; i < n; i += 1) {
    const a = verts[i]!;
    const b = verts[(i + 1) % n]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-6) continue;
    const rawT = ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / lenSq;
    const t = Math.max(0, Math.min(1, rawT));
    const px = a.x + t * dx;
    const py = a.y + t * dy;
    const dist = Math.hypot(pt.x - px, pt.y - py);
    if (!best || dist < best.dist) {
      best = { edgeIndex: i, dist, t };
    }
  }
  return best;
}

export type CompiledVertexLike = { x: number; y: number; gx?: number; gy?: number };

/**
 * 将任意方格白模或焊接凸肩白模无损升级为自由多边形蓝图（保持完全一致的外轮廓与斜切角）。
 * 当传入真实已编译轮廓顶点 `compiledVertices` 时，直接沿真实渲染外轮廓无损落地，彻底消除幽灵翼与高度跳变。
 */
export function blueprintToPolygon(
  blueprint: NodeGeometryBlueprint,
  fallbackWOrChamfers?: number | Parameters<typeof traceOuterPolygon>[2],
  fallbackH?: number,
  compiledVertices?: readonly CompiledVertexLike[],
): NodeGeometryBlueprint {
  const cellSize = blueprint.cellSize ?? 28;
  const getValidChamfers =
    typeof fallbackWOrChamfers === "function" ? fallbackWOrChamfers : undefined;
  const fallbackW = typeof fallbackWOrChamfers === "number" ? fallbackWOrChamfers : undefined;

  if (compiledVertices && compiledVertices.length >= 3) {
    const hasGridCoords = compiledVertices.every(
      (v) => typeof v.gx === "number" && typeof v.gy === "number",
    );
    const maxRaw = Math.max(
      ...compiledVertices.map((v) => Math.max(Math.abs(v.x), Math.abs(v.y))),
    );
    const assumePx = !hasGridCoords && maxRaw > 32;
    const gridPts: GeometryVertex[] = compiledVertices.map((v) =>
      typeof v.gx === "number" && typeof v.gy === "number"
        ? { x: v.gx, y: v.gy }
        : assumePx
          ? { x: v.x / cellSize, y: v.y / cellSize }
          : { x: v.x, y: v.y },
    );
    const norm = normalizeOrigin(ensureClockwise(gridPts));
    const { rail: _dropRail, ...rest } = blueprint;
    return {
      ...rest,
      mode: "polygon",
      moldId: "custom-polygon",
      cells: [],
      vertices: norm.pts.map((p) => ({ x: roundQ(p.x, 0.05), y: roundQ(p.y, 0.05) })),
    };
  }

  if (blueprint.mode === "polygon" && blueprint.vertices && blueprint.vertices.length >= 3) {
    // 保留刚插入的共线中点顶点（仅过滤无效坐标与零距离重点），避免拖点/删点前顶点索引意外前移
    const cleanPts: GeometryVertex[] = [];
    for (const v of blueprint.vertices) {
      if (!Number.isFinite(v.x) || !Number.isFinite(v.y)) continue;
      const prev = cleanPts[cleanPts.length - 1];
      if (prev && Math.hypot(v.x - prev.x, v.y - prev.y) < 0.01) continue;
      cleanPts.push({ x: v.x, y: v.y });
    }
    const norm = normalizeOrigin(ensureClockwise(cleanPts.length >= 3 ? cleanPts : dedupeAndCleanVertices(blueprint.vertices)));
    return {
      ...blueprint,
      mode: "polygon",
      vertices: norm.pts.map((p) => ({ x: roundQ(p.x, 0.05), y: roundQ(p.y, 0.05) })),
    };
  }
  if (blueprint.mode === "welded" || blueprint.rail?.enabled) {
    const weldedBp: NodeGeometryBlueprint =
      fallbackW || fallbackH
        ? {
            ...blueprint,
            rail: normalizeRailConfig({
              ...blueprint.rail,
              ...(fallbackW && !blueprint.rail?.bodyWidth ? { bodyWidth: fallbackW } : {}),
              ...(fallbackH && !blueprint.rail?.bodyHeight ? { bodyHeight: fallbackH } : {}),
            }),
          }
        : blueprint;
    const compiled = compileWeldedRailGeometry(weldedBp, {
      sockets: [
        { portId: "__in__", direction: "in" },
        { portId: "__out__", direction: "out" },
      ],
    });
    const norm = normalizeOrigin(
      ensureClockwise(compiled.vertices.map((v) => ({ x: v.gx, y: v.gy }))),
    );
    const { rail: _dropRail, ...rest } = blueprint;
    return {
      ...rest,
      mode: "polygon",
      moldId: "custom-polygon",
      cells: [],
      vertices: norm.pts.map((p) => ({ x: roundQ(p.x, 0.05), y: roundQ(p.y, 0.05) })),
    };
  }
  const minCol = blueprint.cells.length > 0 ? Math.min(...blueprint.cells.map((c) => c.col)) : 0;
  const minRow = blueprint.cells.length > 0 ? Math.min(...blueprint.cells.map((c) => c.row)) : 0;
  const shiftedCells = blueprint.cells.map((c) => ({ ...c, col: c.col - minCol, row: c.row - minRow }));
  const fallbackChamfers: Parameters<typeof traceOuterPolygon>[2] =
    getValidChamfers ??
    ((cellMap, col, row) => {
      const hasT = cellMap.has(`${col},${row - 1}`);
      const hasB = cellMap.has(`${col},${row + 1}`);
      const hasL = cellMap.has(`${col - 1},${row}`);
      const hasR = cellMap.has(`${col + 1},${row}`);
      const res: Array<"tl" | "tr" | "bl" | "br"> = [];
      if (!hasT && !hasR && (hasL || hasB)) res.push("tr");
      if (!hasT && !hasL && (hasR || hasB)) res.push("tl");
      if (!hasB && !hasR && (hasL || hasT)) res.push("br");
      if (!hasB && !hasL && (hasR || hasT)) res.push("bl");
      return res;
    });
  const polyUnit = traceOuterPolygon(shiftedCells, 1, fallbackChamfers);
  const defaultSpanX = fallbackW ? Math.max(4, roundQ(fallbackW / cellSize, 0.5)) : 9;
  const defaultSpanY = fallbackH ? Math.max(2, roundQ(fallbackH / cellSize, 0.5)) : 5;
  const norm = normalizeOrigin(
    ensureClockwise(
      polyUnit.length >= 3
        ? polyUnit
        : [
            { x: 0, y: 0 },
            { x: defaultSpanX, y: 0 },
            { x: defaultSpanX, y: defaultSpanY },
            { x: 0, y: defaultSpanY },
          ],
    ),
  );
  return {
    ...blueprint,
    mode: "polygon",
    moldId: "custom-polygon",
    cells: [],
    vertices: norm.pts.map((p) => ({ x: roundQ(p.x, 0.05), y: roundQ(p.y, 0.05) })),
  };
}

/** 拖动单个多边形顶点（自动遵守对称模式同步镜像顶点）。 */
export function moveVertexWithSymmetry(
  blueprint: NodeGeometryBlueprint,
  vertexIndex: number,
  nextGx: number,
  nextGy: number,
  snapStep = 0.5,
): NodeGeometryBlueprint {
  const polyBp = blueprintToPolygon(blueprint);
  const orig = (polyBp.vertices ?? []).map((v) => ({ ...v }));
  if (vertexIndex < 0 || vertexIndex >= orig.length) return polyBp;

  const spanX = Math.max(3, Math.max(...orig.map((v) => v.x)));
  const spanY = Math.max(2, Math.max(...orig.map((v) => v.y)));
  const snap = (v: number) => (snapStep > 0 ? Math.round(v / snapStep) * snapStep : roundQ(v, 0.05));
  const clampedX = Math.max(-2, Math.min(20, snap(nextGx)));
  const clampedY = Math.max(-2, Math.min(16, snap(nextGy)));

  const src = orig[vertexIndex]!;
  const next = orig.map((v) => ({ ...v }));
  next[vertexIndex] = { x: clampedX, y: clampedY };

  const sym = polyBp.symmetry ?? "none";
  const findMirror = (tx: number, ty: number, exclude: Set<number>): number => {
    let bestIdx = -1;
    let bestD = 0.35;
    for (let i = 0; i < orig.length; i += 1) {
      if (exclude.has(i)) continue;
      const d = Math.hypot(orig[i]!.x - tx, orig[i]!.y - ty);
      if (d < bestD) {
        bestD = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  };

  const used = new Set<number>([vertexIndex]);
  if (sym === "horizontal" || sym === "both") {
    const idxH = findMirror(spanX - src.x, src.y, used);
    if (idxH >= 0) {
      used.add(idxH);
      next[idxH] = { x: snap(spanX - clampedX), y: clampedY };
    }
  }
  if (sym === "vertical" || sym === "both") {
    const idxV = findMirror(src.x, spanY - src.y, used);
    if (idxV >= 0) {
      used.add(idxV);
      next[idxV] = { x: clampedX, y: snap(spanY - clampedY) };
    }
  }
  if (sym === "both") {
    const idxHV = findMirror(spanX - src.x, spanY - src.y, used);
    if (idxHV >= 0) {
      used.add(idxHV);
      next[idxHV] = { x: snap(spanX - clampedX), y: snap(spanY - clampedY) };
    }
  }

  const norm = normalizeOrigin(next);
  if (
    Math.abs(signedArea2(norm.pts)) < 2 ||
    norm.spanX < 2.5 ||
    norm.spanY < 1.5 ||
    hasSelfIntersection(norm.pts)
  ) {
    return polyBp;
  }
  return {
    ...polyBp,
    mode: "polygon",
    moldId: "custom-polygon",
    vertices: norm.pts.map((p) => ({ x: roundQ(p.x, 0.05), y: roundQ(p.y, 0.05) })),
  };
}

/**
 * 在指定边上插入新顶点（方便直接从直边拉出耳翼或斜角）。
 * 插入后按真实世界坐标重新投影全部 `socketAnchors`，防止端口跳位；可选开启对称双插点。
 */
export function insertVertexOnEdge(
  blueprint: NodeGeometryBlueprint,
  edgeIndex: number,
  gx: number,
  gy: number,
  snapStep = 0.5,
  opts?: boolean | { mirrorSymmetry?: boolean; compiledVertices?: readonly CompiledVertexLike[] },
): { blueprint: NodeGeometryBlueprint; insertedIndex: number } {
  const mirrorSymmetry = typeof opts === "boolean" ? opts : Boolean(opts?.mirrorSymmetry);
  const compiledVertices = typeof opts === "object" ? opts?.compiledVertices : undefined;
  const polyBp = blueprintToPolygon(blueprint, undefined, undefined, compiledVertices);
  const origVerts = (polyBp.vertices ?? []).map((v) => ({ ...v }));
  const cellSize = polyBp.cellSize ?? 28;
  if (origVerts.length < 3 || edgeIndex < 0) {
    return { blueprint: polyBp, insertedIndex: -1 };
  }
  const snap = (v: number) => (snapStep > 0 ? Math.round(v / snapStep) * snapStep : roundQ(v, 0.05));
  const primaryPt: GeometryVertex = { x: snap(gx), y: snap(gy) };

  let resolvedEdgeIdx = edgeIndex;
  if (resolvedEdgeIdx >= origVerts.length) {
    const closest = findClosestEdgeForPoint(origVerts, primaryPt);
    if (!closest) return { blueprint: polyBp, insertedIndex: -1 };
    resolvedEdgeIdx = closest.edgeIndex;
  }

  const insertions: Array<{ edgeIndex: number; pt: GeometryVertex; isPrimary: boolean }> = [
    { edgeIndex: resolvedEdgeIdx, pt: primaryPt, isPrimary: true },
  ];

  if (mirrorSymmetry) {
    const sym = polyBp.symmetry ?? "none";
    const spanX = Math.max(3, Math.max(...origVerts.map((v) => v.x)));
    const spanY = Math.max(2, Math.max(...origVerts.map((v) => v.y)));
    const mirrorCandidates: GeometryVertex[] = [];
    if (sym === "horizontal" || sym === "both") {
      mirrorCandidates.push({ x: snap(spanX - primaryPt.x), y: primaryPt.y });
    }
    if (sym === "vertical" || sym === "both") {
      mirrorCandidates.push({ x: primaryPt.x, y: snap(spanY - primaryPt.y) });
    }
    if (sym === "both") {
      mirrorCandidates.push({ x: snap(spanX - primaryPt.x), y: snap(spanY - primaryPt.y) });
    }
    for (const mp of mirrorCandidates) {
      if (insertions.some((ins) => Math.hypot(ins.pt.x - mp.x, ins.pt.y - mp.y) < 0.25)) continue;
      if (origVerts.some((v) => Math.hypot(v.x - mp.x, v.y - mp.y) < 0.25)) continue;
      const hit = findClosestEdgeForPoint(origVerts, mp);
      if (hit && hit.dist < 0.45 && hit.t > 0.05 && hit.t < 0.95) {
        if (!insertions.some((ins) => ins.edgeIndex === hit.edgeIndex)) {
          insertions.push({ edgeIndex: hit.edgeIndex, pt: mp, isPrimary: false });
        }
      }
    }
  }

  const verts = origVerts.map((v) => ({ ...v }));
  const sortedIns = [...insertions].sort((a, b) => b.edgeIndex - a.edgeIndex);
  let insertedIndex = resolvedEdgeIdx + 1;
  for (const ins of sortedIns) {
    const pos = ins.edgeIndex + 1;
    verts.splice(pos, 0, ins.pt);
    if (!ins.isPrimary && ins.edgeIndex < resolvedEdgeIdx) {
      insertedIndex += 1;
    }
  }

  const reprojectedAnchors = reprojectSocketAnchors(
    polyBp.socketAnchors,
    origVerts,
    verts,
    cellSize,
  );
  return {
    blueprint: {
      ...polyBp,
      mode: "polygon",
      moldId: "custom-polygon",
      vertices: verts,
      ...(reprojectedAnchors ? { socketAnchors: reprojectedAnchors } : {}),
    },
    insertedIndex,
  };
}

/** 删除指定顶点（保留至少 3 个顶点且面积合法，并按世界坐标无损重投影所有端口锚点）。 */
export function removeVertexFromPolygon(
  blueprint: NodeGeometryBlueprint,
  vertexIndex: number,
  compiledVertices?: readonly CompiledVertexLike[],
): NodeGeometryBlueprint {
  const polyBp = blueprintToPolygon(blueprint, undefined, undefined, compiledVertices);
  const origVerts = (polyBp.vertices ?? []).map((v) => ({ ...v }));
  if (origVerts.length <= 3 || vertexIndex < 0 || vertexIndex >= origVerts.length) return polyBp;
  const verts = origVerts.map((v) => ({ ...v }));
  verts.splice(vertexIndex, 1);
  const minX = Math.min(...verts.map((v) => v.x));
  const minY = Math.min(...verts.map((v) => v.y));
  const norm = normalizeOrigin(verts);
  if (Math.abs(signedArea2(norm.pts)) < 2 || hasSelfIntersection(norm.pts)) return polyBp;
  const finalVerts = norm.pts.map((p) => ({ x: roundQ(p.x, 0.05), y: roundQ(p.y, 0.05) }));
  const reprojectedAnchors = reprojectSocketAnchors(
    polyBp.socketAnchors,
    origVerts,
    finalVerts,
    polyBp.cellSize ?? 28,
    minX,
    minY,
  );
  return {
    ...polyBp,
    mode: "polygon",
    moldId: "custom-polygon",
    vertices: finalVerts,
    ...(reprojectedAnchors ? { socketAnchors: reprojectedAnchors } : {}),
  };
}

/** 直接平移拖拽多边形的整条边（同步移动两端点，开启对称时自动反向联动对面镜像边）。 */
export function moveEdgeWithSymmetry(
  blueprint: NodeGeometryBlueprint,
  edgeIndex: number,
  deltaGx: number,
  deltaGy: number,
  snapStep = 0.5,
): NodeGeometryBlueprint {
  const polyBp = blueprintToPolygon(blueprint);
  const orig = (polyBp.vertices ?? []).map((v) => ({ ...v }));
  const n = orig.length;
  if (n < 3 || edgeIndex < 0 || edgeIndex >= n) return polyBp;

  const idxA = edgeIndex;
  const idxB = (edgeIndex + 1) % n;
  const a = orig[idxA]!;
  const b = orig[idxB]!;
  const spanX = Math.max(3, Math.max(...orig.map((v) => v.x)));
  const spanY = Math.max(2, Math.max(...orig.map((v) => v.y)));
  const snap = (v: number) => (snapStep > 0 ? Math.round(v / snapStep) * snapStep : roundQ(v, 0.05));

  // 沿边法线投影，确保竖直边只左右推拉、水平边只上下推拉、斜边沿法线平滑平移
  const ex = b.x - a.x;
  const ey = b.y - a.y;
  const len = Math.hypot(ex, ey) || 1;
  const nx = ey / len;
  const ny = -ex / len;
  const proj = deltaGx * nx + deltaGy * ny;
  const moveX = snap(proj * nx);
  const moveY = snap(proj * ny);
  if (Math.abs(moveX) < 1e-4 && Math.abs(moveY) < 1e-4) return polyBp;

  const next = orig.map((v) => ({ ...v }));
  const movedSet = new Set<number>([idxA, idxB]);
  const applyDelta = (idx: number, dx: number, dy: number) => {
    next[idx] = {
      x: Math.max(-4, Math.min(22, snap(orig[idx]!.x + dx))),
      y: Math.max(-4, Math.min(18, snap(orig[idx]!.y + dy))),
    };
  };
  applyDelta(idxA, moveX, moveY);
  applyDelta(idxB, moveX, moveY);

  const sym = polyBp.symmetry ?? "none";
  const findMirror = (tx: number, ty: number, exclude: Set<number>): number => {
    let bestIdx = -1;
    let bestD = 0.4;
    for (let i = 0; i < n; i += 1) {
      if (exclude.has(i)) continue;
      const d = Math.hypot(orig[i]!.x - tx, orig[i]!.y - ty);
      if (d < bestD) {
        bestD = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  };

  if (sym === "horizontal" || sym === "both") {
    for (const srcIdx of [idxA, idxB]) {
      const m = findMirror(spanX - orig[srcIdx]!.x, orig[srcIdx]!.y, movedSet);
      if (m >= 0) {
        movedSet.add(m);
        applyDelta(m, -moveX, moveY);
      }
    }
  }
  if (sym === "vertical" || sym === "both") {
    for (const srcIdx of [idxA, idxB]) {
      const m = findMirror(orig[srcIdx]!.x, spanY - orig[srcIdx]!.y, movedSet);
      if (m >= 0) {
        movedSet.add(m);
        applyDelta(m, moveX, -moveY);
      }
    }
  }
  if (sym === "both") {
    for (const srcIdx of [idxA, idxB]) {
      const m = findMirror(spanX - orig[srcIdx]!.x, spanY - orig[srcIdx]!.y, movedSet);
      if (m >= 0) {
        movedSet.add(m);
        applyDelta(m, -moveX, -moveY);
      }
    }
  }

  const norm = normalizeOrigin(next);
  if (
    Math.abs(signedArea2(norm.pts)) < 2 ||
    norm.spanX < 2.5 ||
    norm.spanY < 1.5 ||
    hasSelfIntersection(norm.pts)
  ) {
    return polyBp;
  }
  return {
    ...polyBp,
    mode: "polygon",
    moldId: "custom-polygon",
    vertices: norm.pts.map((p) => ({ x: roundQ(p.x, 0.05), y: roundQ(p.y, 0.05) })),
  };
}

/** 直接拉伸蓝图尺寸（一体焊接、方格与自由多边形统一采用弹性拉伸，保持斜切角与凸肩不失真）。 */
export function stretchGeometryBlueprint(
  blueprint: NodeGeometryBlueprint,
  targetW: number,
  targetH: number,
): NodeGeometryBlueprint {
  if (blueprint.mode === "welded" || blueprint.rail?.enabled) {
    const rail = normalizeRailConfig(blueprint.rail);
    const gapAllowance = rail.railStyle === "bridged" ? 6 : 0;
    const bodyWidth = Math.max(168, Math.min(560, Math.round(targetW - (rail.railWidth + gapAllowance) * 2)));
    const bodyHeight = Math.max(104, Math.min(560, Math.round(targetH)));
    return {
      ...blueprint,
      mode: "welded",
      rail: {
        ...rail,
        bodyWidth,
        bodyHeight,
      },
    };
  }
  const cellSize = blueprint.cellSize ?? 28;
  const targetSpanX = Math.max(4, Math.min(20, Math.round((targetW / cellSize) * 2) / 2));
  const targetSpanY = Math.max(2, Math.min(16, Math.round((targetH / cellSize) * 2) / 2));

  if (blueprint.mode === "polygon" && blueprint.vertices && blueprint.vertices.length >= 3) {
    const norm = normalizeOrigin(blueprint.vertices);
    const stretched = normalizeOrigin(
      applyMidlineStretch(norm.pts, targetSpanX - norm.spanX, targetSpanY - norm.spanY),
    );
    return {
      ...blueprint,
      mode: "polygon",
      moldId: blueprint.moldId ?? "custom-polygon",
      vertices: stretched.pts.map((p) => ({ x: roundQ(p.x, 0.05), y: roundQ(p.y, 0.05) })),
    };
  }

  const targetCols = Math.max(4, Math.min(20, Math.round(targetW / cellSize)));
  const targetRows = Math.max(2, Math.min(16, Math.round(targetH / cellSize)));
  const minCol = blueprint.cells.length > 0 ? Math.min(...blueprint.cells.map((c) => c.col)) : 0;
  const minRow = blueprint.cells.length > 0 ? Math.min(...blueprint.cells.map((c) => c.row)) : 0;
  let cells = blueprint.cells.map((c) => ({ ...c, col: c.col - minCol, row: c.row - minRow }));
  let curCols = cells.length > 0 ? Math.max(...cells.map((c) => c.col)) + 1 : 9;
  let curRows = cells.length > 0 ? Math.max(...cells.map((c) => c.row)) + 1 : 5;
  let elasticCols = (blueprint.elasticCols ?? [Math.floor(curCols / 2)]).map((c) =>
    Math.max(0, Math.min(curCols - 1, c - minCol)),
  );
  let elasticRows = (blueprint.elasticRows ?? [Math.floor(curRows / 2)]).map((r) =>
    Math.max(0, Math.min(curRows - 1, r - minRow)),
  );
  if (elasticCols.length === 0) elasticCols = [Math.floor(curCols / 2)];
  if (elasticRows.length === 0) elasticRows = [Math.floor(curRows / 2)];

  while (curCols < targetCols) {
    const pick = elasticCols[Math.floor(elasticCols.length / 2)] ?? Math.floor(curCols / 2);
    const next: typeof cells = [];
    for (const c of cells) {
      if (c.col < pick) next.push(c);
      else if (c.col === pick) {
        next.push(
          { col: c.col, row: c.row, role: c.role, ...(c.chamfer === "tl" || c.chamfer === "bl" ? { chamfer: c.chamfer } : {}) },
          { col: c.col + 1, row: c.row, role: c.role, ...(c.chamfer === "tr" || c.chamfer === "br" ? { chamfer: c.chamfer } : {}) },
        );
      } else next.push({ ...c, col: c.col + 1 });
    }
    cells = next;
    curCols += 1;
    elasticCols = Array.from(new Set(elasticCols.map((ec) => (ec > pick ? ec + 1 : ec))));
  }
  while (curCols > targetCols && curCols > 4) {
    const pick = Math.max(1, Math.min(curCols - 2, elasticCols[0] ?? Math.floor(curCols / 2)));
    if (cells.some((c) => c.col === pick && Boolean(c.chamfer))) break;
    cells = cells
      .filter((c) => c.col !== pick)
      .map((c) => (c.col > pick ? { ...c, col: c.col - 1 } : c));
    curCols -= 1;
    elasticCols = Array.from(new Set(elasticCols.map((ec) => Math.max(0, Math.min(curCols - 1, ec > pick ? ec - 1 : ec)))));
  }
  while (curRows < targetRows) {
    const pick = elasticRows[Math.floor(elasticRows.length / 2)] ?? Math.floor(curRows / 2);
    const next: typeof cells = [];
    for (const c of cells) {
      if (c.row < pick) next.push(c);
      else if (c.row === pick) {
        next.push(
          { col: c.col, row: c.row, role: c.role, ...(c.chamfer === "tl" || c.chamfer === "tr" ? { chamfer: c.chamfer } : {}) },
          { col: c.col, row: c.row + 1, role: c.role === "header" ? "body" : c.role, ...(c.chamfer === "bl" || c.chamfer === "br" ? { chamfer: c.chamfer } : {}) },
        );
      } else next.push({ ...c, row: c.row + 1 });
    }
    cells = next;
    curRows += 1;
    elasticRows = Array.from(new Set(elasticRows.map((er) => (er > pick ? er + 1 : er))));
  }
  while (curRows > targetRows && curRows > 2) {
    const pick = Math.max(1, Math.min(curRows - 1, elasticRows[0] ?? Math.floor(curRows / 2)));
    if (cells.some((c) => c.row === pick && Boolean(c.chamfer))) break;
    cells = cells
      .filter((c) => c.row !== pick)
      .map((c) => (c.row > pick ? { ...c, row: c.row - 1 } : c));
    curRows -= 1;
    elasticRows = Array.from(new Set(elasticRows.map((er) => Math.max(0, Math.min(curRows - 1, er > pick ? er - 1 : er)))));
  }

  return {
    ...blueprint,
    cells,
    elasticCols,
    elasticRows,
  };
}

/** 将「拿点连线（Pen）」闭合点集落盘为标准 `NodeGeometryBlueprint`（面积过小返回 null）。 */
export function finalizePenPolygon(
  points: readonly GeometryVertex[],
  opts?: {
    cellSize?: 24 | 28 | 32;
    symmetry?: GridSymmetryMode;
    cornerRadius?: number;
    preserveSocketAnchors?: NodeGeometryBlueprint["socketAnchors"];
  },
): NodeGeometryBlueprint | null {
  const cleaned = ensureClockwise(dedupeAndCleanVertices(points));
  if (cleaned.length < 3) return null;
  const norm = normalizeOrigin(cleaned);
  const absArea = Math.abs(signedArea2(norm.pts)) * 0.5;
  if (absArea < 2.5 || norm.spanX < 2 || norm.spanY < 1.5) return null;
  const cols = Math.max(3, Math.ceil(norm.spanX));
  const rows = Math.max(2, Math.ceil(norm.spanY));
  return {
    version: 2,
    mode: "polygon",
    moldId: "custom-polygon",
    cellSize: opts?.cellSize ?? 28,
    cells: [],
    vertices: norm.pts.map((p) => ({ x: roundQ(p.x, 0.05), y: roundQ(p.y, 0.05) })),
    elasticCols: [Math.floor(cols / 2)],
    elasticRows: [Math.floor(rows / 2)],
    symmetry: opts?.symmetry ?? "none",
    cornerRadius: opts?.cornerRadius ?? 8,
    defaultInputSide: "left",
    defaultOutputSide: "right",
    defaultParamSocketSide: "left",
    ...(opts?.preserveSocketAnchors?.length ? { socketAnchors: opts.preserveSocketAnchors } : {}),
  };
}
