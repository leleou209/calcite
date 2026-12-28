/**
 * Node v2 · 方格轮廓有向边消除、闭合外环追踪、内缩裁切路径与最大内接安全内容区求解器（纯 TS）。
 */
import type { CornerChamfer, GridCellDef, GridCellRole, SocketEdgeSide } from "../../../types.ts";

export interface Pt {
  x: number;
  y: number;
}

interface DirectedEdge {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  col?: number;
  row?: number;
  side?: SocketEdgeSide;
  role?: GridCellRole;
}

export interface SocketPlacementLike {
  side: SocketEdgeSide;
  x: number;
  y: number;
}

const cellKey = (col: number, row: number): string => `${col},${row}`;

/** 构造所有占格的有向边集合，消除共享内边，再首尾拼接出闭合外轮廓多边形顶点环。 */
export function traceOuterPolygon(
  cells: readonly GridCellDef[],
  cellSize: number,
  getValidChamfers: (cellMap: ReadonlyMap<string, GridCellDef>, col: number, row: number) => CornerChamfer[],
): Pt[] {
  const cellMap = new Map(cells.map((c) => [cellKey(c.col, c.row), c]));
  const edgeMap = new Map<string, DirectedEdge>();

  const edgeId = (ax: number, ay: number, bx: number, by: number): string => `${ax},${ay}->${bx},${by}`;
  const addEdge = (ax: number, ay: number, bx: number, by: number) => {
    const rev = edgeId(bx, by, ax, ay);
    if (edgeMap.has(rev)) {
      edgeMap.delete(rev);
    } else {
      edgeMap.set(edgeId(ax, ay, bx, by), { ax, ay, bx, by });
    }
  };

  for (const cell of cells) {
    const x0 = cell.col * cellSize;
    const y0 = cell.row * cellSize;
    const x1 = x0 + cellSize;
    const y1 = y0 + cellSize;

    const ch =
      cell.chamfer && getValidChamfers(cellMap, cell.col, cell.row).includes(cell.chamfer)
        ? cell.chamfer
        : undefined;

    if (ch === "tr") {
      addEdge(x0, y0, x1, y1);
      addEdge(x1, y1, x0, y1);
      addEdge(x0, y1, x0, y0);
    } else if (ch === "tl") {
      addEdge(x1, y0, x1, y1);
      addEdge(x1, y1, x0, y1);
      addEdge(x0, y1, x1, y0);
    } else if (ch === "br") {
      addEdge(x0, y0, x1, y0);
      addEdge(x1, y0, x0, y1);
      addEdge(x0, y1, x0, y0);
    } else if (ch === "bl") {
      addEdge(x0, y0, x1, y0);
      addEdge(x1, y0, x1, y1);
      addEdge(x1, y1, x0, y0);
    } else {
      addEdge(x0, y0, x1, y0);
      addEdge(x1, y0, x1, y1);
      addEdge(x1, y1, x0, y1);
      addEdge(x0, y1, x0, y0);
    }
  }

  const byStart = new Map<string, DirectedEdge[]>();
  for (const e of edgeMap.values()) {
    const k = `${e.ax},${e.ay}`;
    const list = byStart.get(k);
    if (list) list.push(e);
    else byStart.set(k, [e]);
  }

  const used = new Set<DirectedEdge>();
  let bestLoop: Pt[] = [];
  let bestArea = -1;

  for (const startEdge of edgeMap.values()) {
    if (used.has(startEdge)) continue;
    const loop: Pt[] = [];
    let cur: DirectedEdge | undefined = startEdge;
    let guard = 0;
    while (cur && !used.has(cur) && guard < 10_000) {
      guard += 1;
      used.add(cur);
      loop.push({ x: cur.ax, y: cur.ay });
      const candidates: DirectedEdge[] = (byStart.get(`${cur.bx},${cur.by}`) ?? []).filter((e) => !used.has(e));
      if (candidates.length === 0) break;
      if (candidates.length === 1) {
        cur = candidates[0];
      } else {
        const dx = cur.bx - cur.ax;
        const dy = cur.by - cur.ay;
        const inAngle = Math.atan2(dy, dx);
        candidates.sort((e1, e2) => {
          const a1 = (Math.atan2(e1.by - e1.ay, e1.bx - e1.ax) - inAngle + Math.PI * 3) % (Math.PI * 2);
          const a2 = (Math.atan2(e2.by - e2.ay, e2.bx - e2.ax) - inAngle + Math.PI * 3) % (Math.PI * 2);
          return a2 - a1;
        });
        cur = candidates[0];
      }
    }
    if (loop.length >= 3) {
      let area2 = 0;
      for (let i = 0; i < loop.length; i += 1) {
        const p = loop[i]!;
        const q = loop[(i + 1) % loop.length]!;
        area2 += p.x * q.y - q.x * p.y;
      }
      const absArea = Math.abs(area2) * 0.5;
      if (absArea > bestArea) {
        bestArea = absArea;
        bestLoop = loop;
      }
    }
  }

  return simplifyCollinear(bestLoop);
}

function simplifyCollinear(pts: readonly Pt[]): Pt[] {
  if (pts.length < 3) return [...pts];
  const out: Pt[] = [];
  const n = pts.length;
  for (let i = 0; i < n; i += 1) {
    const prev = pts[(i - 1 + n) % n]!;
    const cur = pts[i]!;
    const next = pts[(i + 1) % n]!;
    const cross = (cur.x - prev.x) * (next.y - cur.y) - (cur.y - prev.y) * (next.x - cur.x);
    if (Math.abs(cross) > 1e-4) {
      out.push(cur);
    }
  }
  return out;
}

/** 沿顺时针多边形向内缩进 inset px，生成精准内裁切多边形。 */
export function insetPolygon(pts: readonly Pt[], inset: number): Pt[] {
  const n = pts.length;
  if (n < 3 || inset <= 0) return [...pts];
  let area2 = 0;
  for (let i = 0; i < n; i += 1) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    area2 += a.x * b.y - b.x * a.y;
  }
  const sign = area2 >= 0 ? 1 : -1;

  const lines: Array<{ px: number; py: number; dx: number; dy: number }> = [];
  for (let i = 0; i < n; i += 1) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = (-dy / len) * sign;
    const ny = (dx / len) * sign;
    lines.push({ px: a.x + nx * inset, py: a.y + ny * inset, dx, dy });
  }

  const out: Pt[] = [];
  for (let i = 0; i < n; i += 1) {
    const l1 = lines[(i - 1 + n) % n]!;
    const l2 = lines[i]!;
    const denom = l1.dx * l2.dy - l1.dy * l2.dx;
    if (Math.abs(denom) < 1e-4) {
      out.push({ x: l2.px, y: l2.py });
    } else {
      const t = ((l2.px - l1.px) * l2.dy - (l2.py - l1.py) * l2.dx) / denom;
      out.push({ x: l1.px + t * l1.dx, y: l1.py + t * l1.dy });
    }
  }
  return out;
}

/**
 * 把多边形顶点环转为带平滑圆角的 SVG `<path>` 字符串：
 * - 通过多边形有向面积与顶点转向叉积符号区分外凸角与内凹肩口；
 * - 外凸角保留 `radius`（45° 斜切角采用利落 `radius * 0.52`）；
 * - 内凹肩口采用精密机加工内倒角 `Math.max(3, Math.min(6, Math.round(radius * 0.45)))`。
 */
export function polygonToRoundedPath(pts: readonly Pt[], radius: number): string {
  const n = pts.length;
  if (n < 3) return "";
  const fmt = (v: number): string => (Math.round(v * 100) / 100).toString();
  if (radius <= 0.25) {
    return pts.map((p, i) => `${i === 0 ? "M" : "L"}${fmt(p.x)} ${fmt(p.y)}`).join(" ") + " Z";
  }

  let area2 = 0;
  for (let i = 0; i < n; i += 1) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    area2 += a.x * b.y - b.x * a.y;
  }
  const windingSign = area2 >= 0 ? 1 : -1;
  const innerConcaveRadius = Math.min(radius, Math.max(3, Math.min(6, Math.round(radius * 0.45))));

  const segs: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = pts[(i - 1 + n) % n]!;
    const cur = pts[i]!;
    const next = pts[(i + 1) % n]!;
    const v1x = prev.x - cur.x;
    const v1y = prev.y - cur.y;
    const v2x = next.x - cur.x;
    const v2y = next.y - cur.y;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 < 1e-3 || len2 < 1e-3) continue;

    // inVec = cur - prev = -v1, outVec = next - cur = v2
    const turnCross = -v1x * v2y + v1y * v2x;
    const isConcave = turnCross * windingSign < -1e-4;
    const dot = (v1x * v2x + v1y * v2y) / (len1 * len2);
    const localRadius = isConcave ? innerConcaveRadius : dot < -0.25 ? radius * 0.52 : radius;
    const r = Math.min(localRadius, len1 * 0.42, len2 * 0.42);

    const p1x = cur.x + (v1x / len1) * r;
    const p1y = cur.y + (v1y / len1) * r;
    const p2x = cur.x + (v2x / len2) * r;
    const p2y = cur.y + (v2y / len2) * r;

    segs.push(segs.length === 0 ? `M${fmt(p1x)} ${fmt(p1y)}` : `L${fmt(p1x)} ${fmt(p1y)}`);
    segs.push(`Q${fmt(cur.x)} ${fmt(cur.y)} ${fmt(p2x)} ${fmt(p2y)}`);
  }
  segs.push("Z");
  return segs.join(" ");
}

/** 经典直方图 O(R*C) 求解最大内接安全内容矩形（优先取非切角的 body+header 格，保住完整内容区）。 */
export function computeSafeContentRect(
  cells: readonly GridCellDef[],
  cols: number,
  rows: number,
  cellSize: number,
  sockets: readonly SocketPlacementLike[],
): { x: number; y: number; w: number; h: number } {
  const buildMask = (allowWing: boolean): boolean[][] => {
    const grid = Array.from({ length: rows }, () => Array<boolean>(cols).fill(false));
    for (const c of cells) {
      if (c.chamfer) continue;
      if (!allowWing && c.role === "wing") continue;
      if (c.row >= 0 && c.row < rows && c.col >= 0 && c.col < cols) {
        grid[c.row]![c.col] = true;
      }
    }
    return grid;
  };

  const maxRectInMask = (mask: boolean[][]): { c0: number; r0: number; cw: number; rh: number } => {
    const heights = new Array<number>(cols).fill(0);
    let best = { area: 0, c0: 0, r0: 0, cw: 1, rh: 1 };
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
    return best;
  };

  let rect = maxRectInMask(buildMask(false));
  if (rect.cw * rect.rh < 2) {
    rect = maxRectInMask(buildMask(true));
  }

  let x = rect.c0 * cellSize;
  let y = rect.r0 * cellSize;
  let w = rect.cw * cellSize;
  let h = rect.rh * cellSize;

  const pad = { left: 6, right: 6, top: 6, bottom: 6 };
  for (const s of sockets) {
    if (s.side === "left" && Math.abs(s.x - x) < cellSize * 0.45) pad.left = Math.max(pad.left, 14);
    if (s.side === "right" && Math.abs(s.x - (x + w)) < cellSize * 0.45) pad.right = Math.max(pad.right, 14);
    if (s.side === "top" && Math.abs(s.y - y) < cellSize * 0.45) pad.top = Math.max(pad.top, 14);
    if (s.side === "bottom" && Math.abs(s.y - (y + h)) < cellSize * 0.45) pad.bottom = Math.max(pad.bottom, 14);
  }
  x += pad.left;
  y += pad.top;
  w = Math.max(48, w - pad.left - pad.right);
  h = Math.max(32, h - pad.top - pad.bottom);
  return { x, y, w, h };
}
