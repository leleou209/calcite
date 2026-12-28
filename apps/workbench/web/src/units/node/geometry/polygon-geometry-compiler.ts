/**
 * Node v2 · 自由顶点连线多边形几何编译器与交互雕刻算法（纯 TS，零 React/DOM 依赖）。
 *
 * 职责：
 * 1. 将任意闭合多边形顶点环（顺时针，网格单位）编译为带圆角 SVG `outlinePath`、`clipPath`、
 *    最大内接安全内容区 `safeContentRect`、顶点/边表，以及精确贴合外轮廓的端口槽位；
 * 2. 支持将现有方格模具无损转换为自由多边形（`blueprintToPolygon`），在舞台上直接拖拽顶点、
 *    边中点加点拆分、右键删点与对称镜像联动；
 * 3. 支持 9-slice 中轴弹性拉伸（保持所有斜切角/耳翼不变形）；
 * 4. 支持将指针位置精准投影到任意多边形外轮廓边上 `(edgeIndex, t)`，实现端口沿周长自由拖动。
 */
import type {
  GridSymmetryMode,
  NodeGeometryBlueprint,
  NodeOrientation,
  SocketEdgeSide,
} from "../../../types.ts";
import {
  insetPolygon,
  polygonToRoundedPath,
  type Pt,
} from "./grid-geometry-path.ts";
import type {
  CompileGeometryRuntimeInput,
  CompiledGeometryEdge,
  CompiledGeometryVertex,
  CompiledNodeGeometry,
  CompiledSocketSlot,
  RuntimeSocketSpec,
} from "./grid-geometry-compiler.ts";

const roundQ = (v: number, step = 0.01): number => Math.round(v / step) * step;

export function classifyEdgeSide(nx: number, ny: number): SocketEdgeSide {
  if (Math.abs(nx) >= Math.abs(ny)) {
    return nx >= 0 ? "right" : "left";
  }
  return ny >= 0 ? "bottom" : "top";
}

export function signedArea2(pts: readonly Pt[]): number {
  let sum = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    sum += a.x * b.y - b.x * a.y;
  }
  return sum;
}

/** 屏幕坐标系（Y 向下）下保证多边形为顺时针绕向（area2 > 0）。 */
export function ensureClockwise(pts: readonly Pt[]): Pt[] {
  const clean = pts.map((p) => ({ x: p.x, y: p.y }));
  if (clean.length < 3) return clean;
  return signedArea2(clean) < 0 ? clean.reverse() : clean;
}

export function dedupeAndCleanVertices(raw: readonly Pt[], minDist = 0.12): Pt[] {
  const out: Pt[] = [];
  for (const p of raw) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const prev = out[out.length - 1];
    if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) < minDist) continue;
    out.push({ x: p.x, y: p.y });
  }
  while (out.length >= 2) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (Math.hypot(first.x - last.x, first.y - last.y) < minDist) out.pop();
    else break;
  }
  if (out.length < 3) return out;
  const simplified: Pt[] = [];
  const n = out.length;
  for (let i = 0; i < n; i += 1) {
    const prev = out[(i - 1 + n) % n]!;
    const cur = out[i]!;
    const next = out[(i + 1) % n]!;
    const cross = (cur.x - prev.x) * (next.y - cur.y) - (cur.y - prev.y) * (next.x - cur.x);
    if (Math.abs(cross) > 1e-4) simplified.push(cur);
  }
  return simplified.length >= 3 ? simplified : out;
}

/** 由闭合像素多边形构建统一的顶点与外边描述（方格模式与自由多边形模式共用）。 */
export function buildCompiledVerticesAndEdges(
  outerPolyPx: readonly Pt[],
  cellSize: number,
): { vertices: CompiledGeometryVertex[]; edges: CompiledGeometryEdge[] } {
  const cw = ensureClockwise(outerPolyPx);
  const vertices: CompiledGeometryVertex[] = cw.map((p, index) => ({
    index,
    x: roundQ(p.x, 0.1),
    y: roundQ(p.y, 0.1),
    gx: roundQ(p.x / cellSize, 0.05),
    gy: roundQ(p.y / cellSize, 0.05),
  }));
  const edges: CompiledGeometryEdge[] = [];
  const n = cw.length;
  for (let i = 0; i < n; i += 1) {
    const a = cw[i]!;
    const b = cw[(i + 1) % n]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const length = Math.hypot(dx, dy);
    if (length < 1e-3) continue;
    const nx = dy / length;
    const ny = -dx / length;
    edges.push({
      index: edges.length,
      ax: roundQ(a.x, 0.1),
      ay: roundQ(a.y, 0.1),
      bx: roundQ(b.x, 0.1),
      by: roundQ(b.y, 0.1),
      mx: roundQ((a.x + b.x) / 2, 0.1),
      my: roundQ((a.y + b.y) / 2, 0.1),
      length: roundQ(length, 0.1),
      side: classifyEdgeSide(nx, ny),
      nx: roundQ(nx, 0.001),
      ny: roundQ(ny, 0.001),
    });
  }
  return { vertices, edges };
}

/** 将任意坐标点投影到多边形外轮廓最近边上，返回 `(edgeIndex, t)` 与贴边坐标。 */
export function projectPointOntoPolygonPerimeter(
  px: number,
  py: number,
  edges: readonly CompiledGeometryEdge[],
  snapStep = 0.05,
): {
  edgeIndex: number;
  t: number;
  x: number;
  y: number;
  side: SocketEdgeSide;
  nx: number;
  ny: number;
} | null {
  if (edges.length === 0) return null;
  let bestDistSq = Infinity;
  let best: {
    edgeIndex: number;
    t: number;
    x: number;
    y: number;
    side: SocketEdgeSide;
    nx: number;
    ny: number;
  } | null = null;

  for (const edge of edges) {
    const dx = edge.bx - edge.ax;
    const dy = edge.by - edge.ay;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1) continue;
    const rawT = ((px - edge.ax) * dx + (py - edge.ay) * dy) / lenSq;
    const margin = Math.min(0.22, 10 / Math.max(24, edge.length));
    let t = Math.max(margin, Math.min(1 - margin, rawT));
    if (snapStep > 0) {
      t = Math.max(margin, Math.min(1 - margin, Math.round(t / snapStep) * snapStep));
    }
    const x = edge.ax + t * dx;
    const y = edge.ay + t * dy;
    const dSq = (px - x) * (px - x) + (py - y) * (py - y);
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      best = {
        edgeIndex: edge.index,
        t: roundQ(t, 0.001),
        x: roundQ(x, 0.1),
        y: roundQ(y, 0.1),
        side: edge.side,
        nx: edge.nx,
        ny: edge.ny,
      };
    }
  }
  return best;
}

function pointInPolygon(x: number, y: number, poly: readonly Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const xi = poly[i]!.x;
    const yi = poly[i]!.y;
    const xj = poly[j]!.x;
    const yj = poly[j]!.y;
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** 采样求解任意（凸/凹）多边形内部最大轴对齐安全内容矩形。 */
export function computePolygonSafeContentRect(
  polyPx: readonly Pt[],
  width: number,
  height: number,
  sockets: readonly Pick<CompiledSocketSlot, "side" | "x" | "y">[],
): { x: number; y: number; w: number; h: number } {
  const stepX = Math.max(6, Math.ceil(width / 44));
  const stepY = Math.max(6, Math.ceil(height / 36));
  const cols = Math.max(4, Math.floor(width / stepX));
  const rows = Math.max(4, Math.floor(height / stepY));
  const mask: boolean[][] = Array.from({ length: rows }, (_, r) =>
    Array.from({ length: cols }, (_, c) =>
      pointInPolygon((c + 0.5) * stepX, (r + 0.5) * stepY, polyPx),
    ),
  );

  const heights = new Array<number>(cols).fill(0);
  let best = { area: 0, c0: 0, r0: 0, cw: cols, rh: rows };
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      heights[c] = mask[r]![c] ? heights[c]! + 1 : 0;
    }
    for (let c = 0; c < cols; c += 1) {
      let minH = heights[c]!;
      if (minH === 0) continue;
      for (let right = c; right < cols; right += 1) {
        minH = Math.min(minH, heights[right]!);
        if (minH === 0) break;
        const cw = right - c + 1;
        const area = cw * minH;
        if (area > best.area) {
          best = { area, c0: c, r0: r - minH + 1, cw, rh: minH };
        }
      }
    }
  }

  let x = best.c0 * stepX;
  let y = best.r0 * stepY;
  let w = best.cw * stepX;
  let h = best.rh * stepY;
  if (best.area === 0) {
    x = Math.round(width * 0.14);
    y = Math.round(height * 0.14);
    w = Math.max(48, Math.round(width * 0.72));
    h = Math.max(32, Math.round(height * 0.72));
  }

  const pad = { left: 6, right: 6, top: 6, bottom: 6 };
  for (const s of sockets) {
    if (s.side === "left" && Math.abs(s.x - x) < 16) pad.left = Math.max(pad.left, 14);
    if (s.side === "right" && Math.abs(s.x - (x + w)) < 16) pad.right = Math.max(pad.right, 14);
    if (s.side === "top" && Math.abs(s.y - y) < 16) pad.top = Math.max(pad.top, 14);
    if (s.side === "bottom" && Math.abs(s.y - (y + h)) < 16) pad.bottom = Math.max(pad.bottom, 14);
  }
  x += pad.left;
  y += pad.top;
  w = Math.max(48, w - pad.left - pad.right);
  h = Math.max(32, h - pad.top - pad.bottom);
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

function rotateSide(side: SocketEdgeSide, orientation: NodeOrientation): SocketEdgeSide {
  const order: readonly SocketEdgeSide[] = ["left", "top", "right", "bottom"];
  const idx = order.indexOf(side);
  const steps = Math.round(orientation / 90) % 4;
  return order[(idx + steps + 4) % 4]!;
}

function rotateVertices(pts: readonly Pt[], orientation: NodeOrientation): Pt[] {
  if (orientation === 0) return pts.map((p) => ({ ...p }));
  const maxX = Math.max(...pts.map((p) => p.x));
  const maxY = Math.max(...pts.map((p) => p.y));
  const cx = maxX / 2;
  const cy = maxY / 2;
  const rad = (orientation * Math.PI) / 180;
  const cos = Math.round(Math.cos(rad));
  const sin = Math.round(Math.sin(rad));
  return pts.map((p) => {
    const dx = p.x - cx;
    const dy = p.y - cy;
    return {
      x: cx + dx * cos - dy * sin,
      y: cy + dx * sin + dy * cos,
    };
  });
}

export function normalizeOrigin(pts: readonly Pt[]): { pts: Pt[]; spanX: number; spanY: number } {
  const minX = Math.min(...pts.map((p) => p.x));
  const minY = Math.min(...pts.map((p) => p.y));
  const shifted = pts.map((p) => ({
    x: roundQ(p.x - minX, 0.01),
    y: roundQ(p.y - minY, 0.01),
  }));
  const spanX = Math.max(2, Math.max(...shifted.map((p) => p.x)));
  const spanY = Math.max(2, Math.max(...shifted.map((p) => p.y)));
  return { pts: shifted, spanX, spanY };
}

/** 沿多边形几何中轴做 9-slice 弹性伸缩，斜角与凸翼绝不拉变形。 */
export function applyMidlineStretch(pts: readonly Pt[], deltaX: number, deltaY: number): Pt[] {
  if (Math.abs(deltaX) < 1e-3 && Math.abs(deltaY) < 1e-3) return pts.map((p) => ({ ...p }));
  const maxX = Math.max(...pts.map((p) => p.x));
  const maxY = Math.max(...pts.map((p) => p.y));
  const midX = maxX / 2;
  const midY = maxY / 2;
  const safeDx = Math.max(3 - maxX, deltaX);
  const safeDy = Math.max(2 - maxY, deltaY);

  return pts.map((p) => {
    let x = p.x;
    let y = p.y;
    if (Math.abs(safeDx) >= 1e-3) {
      if (x > midX + 0.05) x = Math.max(midX + 0.5, x + safeDx);
      else if (Math.abs(x - midX) <= 0.05) x += safeDx * 0.5;
    }
    if (Math.abs(safeDy) >= 1e-3) {
      if (y > midY + 0.05) y = Math.max(midY + 0.5, y + safeDy);
      else if (Math.abs(y - midY) <= 0.05) y += safeDy * 0.5;
    }
    return { x: roundQ(x, 0.05), y: roundQ(y, 0.05) };
  });
}

function sideNormal(side: SocketEdgeSide): { nx: number; ny: number } {
  if (side === "left") return { nx: -1, ny: 0 };
  if (side === "right") return { nx: 1, ny: 0 };
  if (side === "top") return { nx: 0, ny: -1 };
  return { nx: 0, ny: 1 };
}

/** 按弧长把同边端口均匀贴合到该侧真实多边形外轮廓边上（支持斜边与多段折线）。 */
function placeUnanchoredSocketsOnEdges(
  side: SocketEdgeSide,
  specs: ReadonlyArray<RuntimeSocketSpec & { side: SocketEdgeSide; slotIndex?: number }>,
  edges: readonly CompiledGeometryEdge[],
  cellSize: number,
): CompiledSocketSlot[] {
  if (specs.length === 0 || edges.length === 0) return [];
  const targetN = sideNormal(side);
  let candidates = edges.filter((e) => e.side === side);
  if (candidates.length === 0) {
    // 若轮廓该侧仅有斜边（如六边形/菱形），选择法线投影朝向该侧的最外层斜边
    candidates = edges.filter((e) => e.nx * targetN.nx + e.ny * targetN.ny > 0.25);
  }
  if (candidates.length === 0) {
    const sorted = [...edges].sort(
      (a, b) => (b.nx * targetN.nx + b.ny * targetN.ny) - (a.nx * targetN.nx + a.ny * targetN.ny),
    );
    candidates = [sorted[0]!];
  }
  // 优先挑最外侧主边，保持清晰整齐；若总长不够则并入次外侧同向边
  const edgeExtremum = (e: CompiledGeometryEdge): number =>
    side === "left" ? e.mx : side === "right" ? -e.mx : side === "top" ? e.my : -e.my;
  const minExt = Math.min(...candidates.map(edgeExtremum));
  const outermost = candidates.filter((e) => Math.abs(edgeExtremum(e) - minExt) <= cellSize * 0.75);
  const outerLen = outermost.reduce((sum, e) => sum + e.length, 0);
  const activeEdges = outerLen >= specs.length * Math.min(22, cellSize * 0.85) ? outermost : candidates;

  // 按阅读序排列（左右边从上到下，上下边从左到右）
  activeEdges.sort((a, b) => (side === "left" || side === "right" ? a.my - b.my : a.mx - b.mx));
  const totalLen = activeEdges.reduce((sum, e) => sum + e.length, 0);
  const out: CompiledSocketSlot[] = [];

  const sortedSpecs = [...specs].sort((a, b) => (a.slotIndex ?? 9999) - (b.slotIndex ?? 9999));
  sortedSpecs.forEach((s, idx) => {
    const targetDist = ((idx + 0.5) / sortedSpecs.length) * totalLen;
    let acc = 0;
    let pickedEdge = activeEdges[activeEdges.length - 1]!;
    let localDist = pickedEdge.length * 0.5;
    for (const e of activeEdges) {
      if (acc + e.length >= targetDist) {
        pickedEdge = e;
        localDist = targetDist - acc;
        break;
      }
      acc += e.length;
    }
    const rawT = pickedEdge.length > 0 ? localDist / pickedEdge.length : 0.5;
    // 注意阅读序与 CW 边方向可能相反：保持几何位置落在边内 [0.12, 0.88]
    const reverseFlow =
      (side === "left" && pickedEdge.ay > pickedEdge.by) ||
      (side === "right" && pickedEdge.ay > pickedEdge.by) ||
      (side === "top" && pickedEdge.ax > pickedEdge.bx) ||
      (side === "bottom" && pickedEdge.ax > pickedEdge.bx);
    const orientedT = reverseFlow ? 1 - rawT : rawT;
    const t = Math.max(0.12, Math.min(0.88, orientedT));
    const x = roundQ(pickedEdge.ax + t * (pickedEdge.bx - pickedEdge.ax), 0.1);
    const y = roundQ(pickedEdge.ay + t * (pickedEdge.by - pickedEdge.ay), 0.1);
    out.push({
      portId: s.portId,
      direction: s.direction,
      side: pickedEdge.side,
      x,
      y,
      nx: pickedEdge.nx,
      ny: pickedEdge.ny,
      col: Math.floor(x / cellSize),
      row: Math.floor(y / cellSize),
      slotIndex: idx,
      edgeIndex: pickedEdge.index,
      edgeT: roundQ(t, 0.001),
      isParamSocket: Boolean(s.isParamSocket),
      label: s.label ?? s.portId,
      dataType: s.dataType ?? (s.isParamSocket ? "param" : "any"),
      ...(s.role ? { role: s.role } : {}),
    });
  });
  return out;
}

/** 将自由顶点多边形蓝图编译为完整的 `CompiledNodeGeometry`。 */
export function compilePolygonGeometry(
  rawBlueprint: NodeGeometryBlueprint,
  runtime: CompileGeometryRuntimeInput = {},
): CompiledNodeGeometry {
  const cellSize = rawBlueprint.cellSize ?? 28;
  const orientation: NodeOrientation = runtime.orientation ?? 0;
  const symmetry: GridSymmetryMode = rawBlueprint.symmetry ?? "none";

  const rawVerts =
    rawBlueprint.vertices && rawBlueprint.vertices.length >= 3
      ? rawBlueprint.vertices
      : [
          { x: 0, y: 0 },
          { x: 9, y: 0 },
          { x: 9, y: 5 },
          { x: 0, y: 5 },
        ];

  let poly = ensureClockwise(dedupeAndCleanVertices(rawVerts));
  if (poly.length < 3) {
    poly = [
      { x: 0, y: 0 },
      { x: 9, y: 0 },
      { x: 9, y: 5 },
      { x: 0, y: 5 },
    ];
  }
  poly = normalizeOrigin(poly).pts;
  if (runtime.collapsed) {
    const curMaxY = Math.max(...poly.map((p) => p.y));
    const scaleY = curMaxY > 2.2 ? 2 / curMaxY : 1;
    poly = poly.map((p) => ({ x: p.x, y: roundQ(p.y * scaleY, 0.05) }));
  }
  if (orientation !== 0) {
    poly = normalizeOrigin(ensureClockwise(rotateVertices(poly, orientation))).pts;
  }

  const baseNorm = normalizeOrigin(poly);
  const baseCols = Math.max(3, Math.ceil(baseNorm.spanX));
  const baseRows = Math.max(2, Math.ceil(baseNorm.spanY));

  // 1. 解析端口目标边与显式边锚点
  const anchorByPort = new Map(
    (rawBlueprint.socketAnchors ?? []).map((a) => [`${a.direction}:${a.portId}`, a] as const),
  );
  const fallbackAnchorByPort = new Map(
    (rawBlueprint.socketAnchors ?? []).map((a) => [a.portId, a] as const),
  );
  const resolvedSockets = (runtime.sockets ?? []).map((s) => {
    const anchor = anchorByPort.get(`${s.direction}:${s.portId}`) ?? fallbackAnchorByPort.get(s.portId);
    const baseSide: SocketEdgeSide =
      anchor?.side ??
      s.preferredSide ??
      (s.isParamSocket
        ? (rawBlueprint.defaultParamSocketSide ?? "left")
        : s.direction === "in"
          ? (rawBlueprint.defaultInputSide ?? "left")
          : (rawBlueprint.defaultOutputSide ?? "right"));
    return {
      ...s,
      side: rotateSide(baseSide, orientation),
      slotIndex: anchor?.slotIndex,
      edgeIndex: orientation === 0 ? anchor?.edgeIndex : undefined,
      edgeT: orientation === 0 ? anchor?.t : undefined,
    };
  });

  // 2. 应用主画布 resizeDelta 弹性拉伸
  let deltaCols = Math.max(0, Math.min(12, Math.round(runtime.resizeDelta?.cols ?? 0)));
  let deltaRows = Math.max(0, Math.min(12, Math.round(runtime.resizeDelta?.rows ?? 0)));
  // 3. 按各侧真实外边长度计算端口溢出（含显式锚定端口），确保端口所在的短边真正拉长而不堆叠
  const basePx: Pt[] = baseNorm.pts.map((p) => ({ x: p.x * cellSize, y: p.y * cellSize }));
  const { edges: baseEdges } = buildCompiledVerticesAndEdges(basePx, cellSize);
  const sideCounts: Record<SocketEdgeSide, number> = { left: 0, right: 0, top: 0, bottom: 0 };
  for (const s of resolvedSockets) {
    if (typeof s.edgeIndex === "number" && baseEdges[s.edgeIndex]) {
      sideCounts[baseEdges[s.edgeIndex]!.side] += 1;
    } else {
      sideCounts[s.side] += 1;
    }
  }
  const effectiveSideLenGrid = (side: SocketEdgeSide): number => {
    const matching = baseEdges.filter((e) => e.side === side);
    if (matching.length === 0) return side === "left" || side === "right" ? baseNorm.spanY : baseNorm.spanX;
    const sumPx = matching.reduce((acc, e) => acc + e.length, 0);
    return Math.max(1, sumPx / cellSize);
  };
  const leftNeedExtra = Math.max(0, sideCounts.left - effectiveSideLenGrid("left"));
  const rightNeedExtra = Math.max(0, sideCounts.right - effectiveSideLenGrid("right"));
  const topNeedExtra = Math.max(0, sideCounts.top - effectiveSideLenGrid("top"));
  const bottomNeedExtra = Math.max(0, sideCounts.bottom - effectiveSideLenGrid("bottom"));
  const neededExtraRows = Math.ceil(Math.max(leftNeedExtra, rightNeedExtra));
  const neededExtraCols = Math.ceil(Math.max(topNeedExtra, bottomNeedExtra));
  if (neededExtraRows > deltaRows) deltaRows = Math.min(14, neededExtraRows);
  if (neededExtraCols > deltaCols) deltaCols = Math.min(14, neededExtraCols);

  const stretched = normalizeOrigin(applyMidlineStretch(baseNorm.pts, deltaCols, deltaRows));
  const cols = Math.max(3, Math.ceil(stretched.spanX));
  const rows = Math.max(2, Math.ceil(stretched.spanY));
  const width = Math.round(stretched.spanX * cellSize);
  const height = Math.round(stretched.spanY * cellSize);

  const outerPolyPx: Pt[] = stretched.pts.map((p) => ({
    x: roundQ(p.x * cellSize, 0.1),
    y: roundQ(p.y * cellSize, 0.1),
  }));
  const { vertices, edges } = buildCompiledVerticesAndEdges(outerPolyPx, cellSize);

  // 4. 计算端口坐标：优先精确命中用户拖拽的 `(edgeIndex, t)`，其余沿匹配外边均匀分布
  const compiledSockets: CompiledSocketSlot[] = [];
  const unanchoredBySide: Record<SocketEdgeSide, typeof resolvedSockets> = {
    left: [],
    right: [],
    top: [],
    bottom: [],
  };
  for (const s of resolvedSockets) {
    if (
      typeof s.edgeIndex === "number" &&
      s.edgeIndex >= 0 &&
      s.edgeIndex < edges.length &&
      typeof s.edgeT === "number" &&
      Number.isFinite(s.edgeT)
    ) {
      const edge = edges[s.edgeIndex]!;
      const t = Math.max(0.06, Math.min(0.94, s.edgeT));
      const x = roundQ(edge.ax + t * (edge.bx - edge.ax), 0.1);
      const y = roundQ(edge.ay + t * (edge.by - edge.ay), 0.1);
      compiledSockets.push({
        portId: s.portId,
        direction: s.direction,
        side: edge.side,
        x,
        y,
        nx: edge.nx,
        ny: edge.ny,
        col: Math.floor(x / cellSize),
        row: Math.floor(y / cellSize),
        slotIndex: s.slotIndex ?? 0,
        edgeIndex: edge.index,
        edgeT: roundQ(t, 0.001),
        isParamSocket: Boolean(s.isParamSocket),
        label: s.label ?? s.portId,
        dataType: s.dataType ?? (s.isParamSocket ? "param" : "any"),
        ...(s.role ? { role: s.role } : {}),
      });
    } else {
      unanchoredBySide[s.side].push(s);
    }
  }
  for (const side of ["left", "right", "top", "bottom"] as const) {
    compiledSockets.push(...placeUnanchoredSocketsOnEdges(side, unanchoredBySide[side], edges, cellSize));
  }

  // 5. 生成闭合 SVG 轮廓路径与 1.5px 内缩裁切路径
  const cornerRadius = Math.max(0, Math.min(cellSize * 0.44, rawBlueprint.cornerRadius ?? 8));
  const outlinePath = polygonToRoundedPath(outerPolyPx, cornerRadius);
  const clipPoly = insetPolygon(outerPolyPx, 1.5);
  const clipPath = polygonToRoundedPath(clipPoly, Math.max(0, cornerRadius - 1.5));

  // 6. 求解安全内容区
  const safeContentRect = computePolygonSafeContentRect(outerPolyPx, width, height, compiledSockets);
  const isRect =
    vertices.length === 4 &&
    edges.every((e) => Math.abs(e.nx) < 0.01 || Math.abs(e.ny) < 0.01);

  return {
    mode: "polygon",
    width,
    height,
    cols,
    rows,
    cellSize,
    cells: [],
    vertices,
    edges,
    elasticCols: rawBlueprint.elasticCols?.length ? rawBlueprint.elasticCols : [Math.floor(cols / 2)],
    elasticRows: rawBlueprint.elasticRows?.length ? rawBlueprint.elasticRows : [Math.floor(rows / 2)],
    symmetry,
    outlinePath,
    clipPath,
    safeContentRect,
    sockets: compiledSockets,
    isCustomSilhouette: !isRect,
    expandedDelta: {
      cols: Math.max(0, cols - baseCols),
      rows: Math.max(0, rows - baseRows),
    },
  };
}
