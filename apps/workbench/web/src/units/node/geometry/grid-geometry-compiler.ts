/**
 * Node v2 · 纯函数方格白模几何编译器（零 React/DOM 依赖，100% 确定性）。
 *
 * 职责：
 * 1. 验证单连通方格矩阵 + 提供带镜像对称的方格雕刻/切角工具；
 * 2. 按端口槽位溢出与现场拉伸增量（gridResizeDelta）执行弹性边扩格 + 对称联动形变；
 * 3. 通过有向边消除 + 边界环追踪，将任意单连通方格（含 45° 斜切角）编译为闭合圆角 SVG `outlinePath` 与内缩 `clipPath`；
 * 4. 用最大内接矩形算法求解 `safeContentRect`；
 * 5. 将全部输入/输出/参数槽位精准锚定在真实轮廓外边缘的网格刻度中点上。
 */
import type {
  CornerChamfer,
  GridCellDef,
  GridCellRole,
  GridSymmetryMode,
  NodeGeometryBlueprint,
  NodeOrientation,
  PortOverflowMode,
  SocketEdgeSide,
} from "../../../types.ts";
import { deriveCollapsedBlueprint } from "./grid-geometry-presets.ts";
import {
  computeSafeContentRect,
  insetPolygon,
  polygonToRoundedPath,
  traceOuterPolygon,
} from "./grid-geometry-path.ts";
import {
  buildCompiledVerticesAndEdges,
  compilePolygonGeometry,
  projectPointOntoPolygonPerimeter,
} from "./polygon-geometry-compiler.ts";
import {
  compileWeldedRailGeometry,
  type CompiledRailTrack,
  type WeldedBodyBounds,
} from "./welded-rail-geometry.ts";

export interface RuntimeSocketSpec {
  portId: string;
  direction: "in" | "out";
  label?: string;
  dataType?: string;
  role?: string;
  isParamSocket?: boolean;
  preferredSide?: SocketEdgeSide;
}

export interface CompileGeometryRuntimeInput {
  orientation?: NodeOrientation;
  collapsed?: boolean;
  resizeDelta?: { cols?: number; rows?: number };
  sockets?: readonly RuntimeSocketSpec[];
  /** Node v2.1：输入/输出轨槽的当前滑轮滚动偏移量。 */
  railScroll?: { in?: number; out?: number };
  /** Node v2.1：分类折叠模式下当前已展开的分类键（如 `in:text`）。 */
  expandedPortGroups?: ReadonlySet<string>;
  /** Node v2.1：预览态临时覆写溢出策略。 */
  overflowModeOverride?: PortOverflowMode;
}

export interface CompiledGridCell extends GridCellDef {
  x: number;
  y: number;
  size: number;
}

export interface CompiledGeometryVertex {
  index: number;
  x: number;
  y: number;
  gx: number;
  gy: number;
}

export interface CompiledGeometryEdge {
  index: number;
  ax: number;
  ay: number;
  bx: number;
  by: number;
  mx: number;
  my: number;
  length: number;
  side: SocketEdgeSide;
  nx: number;
  ny: number;
  /** 焊接轨槽或自定义轮廓的语义边角色，用于工厂直接推拉整边与肩部台阶。 */
  role?:
    | "contour"
    | "body-top"
    | "body-bottom"
    | "body-left"
    | "body-right"
    | "rail-left-outer"
    | "rail-right-outer"
    | "shoulder-left"
    | "shoulder-right";
}

export interface CompiledSocketSlot {
  portId: string;
  direction: "in" | "out";
  side: SocketEdgeSide;
  x: number;
  y: number;
  nx: number;
  ny: number;
  col: number;
  row: number;
  slotIndex: number;
  edgeIndex?: number;
  edgeT?: number;
  isParamSocket: boolean;
  label: string;
  dataType: string;
  role?: string;
  /** 是否嵌在焊接轨槽内作为方形格位块渲染。 */
  inRailSlot?: boolean;
  /** 嵌槽方形块的边长（px）。 */
  railSlotSize?: number;
  /** 若该端口因滚轮滚动或分类折叠被收拢，指向其当前连线所停靠的省略槽 / 类簇槽 ID。 */
  dockedTo?: string;
}

export interface CompiledNodeGeometry {
  mode: "grid" | "polygon" | "welded";
  width: number;
  height: number;
  cols: number;
  rows: number;
  cellSize: number;
  cells: CompiledGridCell[];
  vertices: CompiledGeometryVertex[];
  edges: CompiledGeometryEdge[];
  elasticCols: number[];
  elasticRows: number[];
  symmetry: GridSymmetryMode;
  outlinePath: string;
  clipPath: string;
  safeContentRect: { x: number; y: number; w: number; h: number };
  sockets: CompiledSocketSlot[];
  /** Node v2.1：一体焊接左右输入/输出轨槽编译结果。 */
  rails?: CompiledRailTrack[];
  /** Node v2.1：一体焊接中心主体安全盒几何。 */
  weldedBody?: WeldedBodyBounds;
  /** 是否是非标准矩形轮廓（含斜切/缺口/凸翼/焊接凸肩）。 */
  isCustomSilhouette: boolean;
  /** 本次编译是否触发了弹性自动扩展或现场拉伸。 */
  expandedDelta: { cols: number; rows: number };
}

const cellKey = (col: number, row: number): string => `${col},${row}`;

/** 4-邻接单连通校验（阻止在工厂擦格时把节点劈成断岛）。 */
export function isGridConnected(cells: readonly Pick<GridCellDef, "col" | "row">[]): boolean {
  if (cells.length === 0) return false;
  const set = new Set(cells.map((c) => cellKey(c.col, c.row)));
  const visited = new Set<string>();
  const start = cells[0]!;
  const queue: Array<{ col: number; row: number }> = [{ col: start.col, row: start.row }];
  visited.add(cellKey(start.col, start.row));
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const [dc, dr] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const k = cellKey(cur.col + dc, cur.row + dr);
      if (set.has(k) && !visited.has(k)) {
        visited.add(k);
        queue.push({ col: cur.col + dc, row: cur.row + dr });
      }
    }
  }
  return visited.size === set.size;
}

function mirrorChamferX(ch?: CornerChamfer): CornerChamfer | undefined {
  if (ch === "tl") return "tr";
  if (ch === "tr") return "tl";
  if (ch === "bl") return "br";
  if (ch === "br") return "bl";
  return undefined;
}

function mirrorChamferY(ch?: CornerChamfer): CornerChamfer | undefined {
  if (ch === "tl") return "bl";
  if (ch === "bl") return "tl";
  if (ch === "tr") return "br";
  if (ch === "br") return "tr";
  return undefined;
}

function mirrorPointsForSymmetry(
  col: number,
  row: number,
  maxCol: number,
  maxRow: number,
  symmetry: GridSymmetryMode,
): Array<{ col: number; row: number; flipX: boolean; flipY: boolean }> {
  const pts: Array<{ col: number; row: number; flipX: boolean; flipY: boolean }> = [
    { col, row, flipX: false, flipY: false },
  ];
  const add = (c: number, r: number, flipX: boolean, flipY: boolean) => {
    if (!pts.some((p) => p.col === c && p.row === r)) {
      pts.push({ col: c, row: r, flipX, flipY });
    }
  };
  if (symmetry === "horizontal" || symmetry === "both") {
    add(maxCol - col, row, true, false);
  }
  if (symmetry === "vertical" || symmetry === "both") {
    add(col, maxRow - row, false, true);
  }
  if (symmetry === "both") {
    add(maxCol - col, maxRow - row, true, true);
  }
  return pts;
}

/** 工厂白模交互：按当前对称模式增删方格（自动校验连通性）。 */
export function toggleCellWithSymmetry(
  blueprint: NodeGeometryBlueprint,
  col: number,
  row: number,
  action: "add" | "remove" | "toggle",
  role: GridCellRole = "body",
  bounds?: { cols: number; rows: number },
): NodeGeometryBlueprint {
  const existingMap = new Map<string, GridCellDef>();
  for (const c of blueprint.cells) existingMap.set(cellKey(c.col, c.row), { ...c });
  const maxCol = bounds ? bounds.cols - 1 : Math.max(col, ...blueprint.cells.map((c) => c.col));
  const maxRow = bounds ? bounds.rows - 1 : Math.max(row, ...blueprint.cells.map((c) => c.row));

  const targetExists = existingMap.has(cellKey(col, row));
  const resolvedAction = action === "toggle" ? (targetExists ? "remove" : "add") : action;
  const targets = mirrorPointsForSymmetry(col, row, maxCol, maxRow, blueprint.symmetry);

  const nextMap = new Map(existingMap);
  for (const pt of targets) {
    if (pt.col < 0 || pt.row < 0) continue;
    const k = cellKey(pt.col, pt.row);
    if (resolvedAction === "add") {
      nextMap.set(k, { col: pt.col, row: pt.row, role });
    } else {
      nextMap.delete(k);
    }
  }
  const nextCells = Array.from(nextMap.values());
  if (nextCells.length < 2 || !isGridConnected(nextCells)) {
    return blueprint;
  }
  return {
    ...blueprint,
    moldId: "custom",
    cells: nextCells,
  };
}

/** 判断某个格位上合法的外角斜切候选列表（要求被切掉的两侧相邻格为空，保证流形闭合）。 */
export function validChamfersForCell(
  cellMap: ReadonlyMap<string, GridCellDef>,
  col: number,
  row: number,
): CornerChamfer[] {
  const hasTop = cellMap.has(cellKey(col, row - 1));
  const hasBottom = cellMap.has(cellKey(col, row + 1));
  const hasLeft = cellMap.has(cellKey(col - 1, row));
  const hasRight = cellMap.has(cellKey(col + 1, row));
  const out: CornerChamfer[] = [];
  if (!hasTop && !hasRight && (hasLeft || hasBottom)) out.push("tr");
  if (!hasTop && !hasLeft && (hasRight || hasBottom)) out.push("tl");
  if (!hasBottom && !hasRight && (hasLeft || hasTop)) out.push("br");
  if (!hasBottom && !hasLeft && (hasRight || hasTop)) out.push("bl");
  return out;
}

/** 工厂白模交互：在暴露外角格上循环切换 45° 斜切角（遵守对称镜像）。 */
export function toggleChamferWithSymmetry(
  blueprint: NodeGeometryBlueprint,
  col: number,
  row: number,
  bounds?: { cols: number; rows: number },
): NodeGeometryBlueprint {
  const cellMap = new Map<string, GridCellDef>();
  for (const c of blueprint.cells) cellMap.set(cellKey(c.col, c.row), { ...c });
  const target = cellMap.get(cellKey(col, row));
  if (!target) return blueprint;

  const valid = validChamfersForCell(cellMap, col, row);
  if (valid.length === 0) return blueprint;
  const curIdx = target.chamfer ? valid.indexOf(target.chamfer) : -1;
  const nextChamfer: CornerChamfer | undefined =
    curIdx === -1 ? valid[0] : curIdx + 1 < valid.length ? valid[curIdx + 1] : undefined;

  const maxCol = bounds ? bounds.cols - 1 : Math.max(col, ...blueprint.cells.map((c) => c.col));
  const maxRow = bounds ? bounds.rows - 1 : Math.max(row, ...blueprint.cells.map((c) => c.row));
  const targets = mirrorPointsForSymmetry(col, row, maxCol, maxRow, blueprint.symmetry);

  for (const pt of targets) {
    const cell = cellMap.get(cellKey(pt.col, pt.row));
    if (!cell) continue;
    let ch = nextChamfer;
    if (pt.flipX) ch = mirrorChamferX(ch);
    if (pt.flipY) ch = mirrorChamferY(ch);
    if (ch && validChamfersForCell(cellMap, pt.col, pt.row).includes(ch)) {
      cell.chamfer = ch;
    } else if (!nextChamfer) {
      delete cell.chamfer;
    }
  }
  return {
    ...blueprint,
    moldId: "custom",
    cells: Array.from(cellMap.values()),
  };
}

function rotateSide(side: SocketEdgeSide, orientation: NodeOrientation): SocketEdgeSide {
  const order: readonly SocketEdgeSide[] = ["left", "top", "right", "bottom"];
  const idx = order.indexOf(side);
  const steps = Math.round(orientation / 90) % 4;
  return order[(idx + steps + 4) % 4]!;
}

function normalizeBlueprint(raw: NodeGeometryBlueprint): {
  cells: GridCellDef[];
  cols: number;
  rows: number;
  elasticCols: number[];
  elasticRows: number[];
} {
  const dedup = new Map<string, GridCellDef>();
  for (const c of raw.cells) {
    if (!Number.isFinite(c.col) || !Number.isFinite(c.row)) continue;
    const col = Math.round(c.col);
    const row = Math.round(c.row);
    dedup.set(cellKey(col, row), { ...c, col, row });
  }
  if (dedup.size === 0) {
    for (let r = 0; r < 5; r += 1) {
      for (let c = 0; c < 8; c += 1) {
        dedup.set(cellKey(c, r), { col: c, row: r, role: r === 0 ? "header" : "body" });
      }
    }
  }
  const list = Array.from(dedup.values());
  const minCol = Math.min(...list.map((c) => c.col));
  const minRow = Math.min(...list.map((c) => c.row));
  const shifted = list.map((c) => ({ ...c, col: c.col - minCol, row: c.row - minRow }));
  const cols = Math.max(...shifted.map((c) => c.col)) + 1;
  const rows = Math.max(...shifted.map((c) => c.row)) + 1;
  const elasticCols = Array.from(
    new Set(
      (raw.elasticCols ?? [])
        .map((c) => Math.round(c) - minCol)
        .filter((c) => c >= 0 && c < cols),
    ),
  ).sort((a, b) => a - b);
  const elasticRows = Array.from(
    new Set(
      (raw.elasticRows ?? [])
        .map((r) => Math.round(r) - minRow)
        .filter((r) => r >= 0 && r < rows),
    ),
  ).sort((a, b) => a - b);
  if (elasticCols.length === 0) elasticCols.push(Math.floor(cols / 2));
  if (elasticRows.length === 0) elasticRows.push(Math.floor(rows / 2));
  return { cells: shifted, cols, rows, elasticCols, elasticRows };
}

/** 收集给定方向上所有暴露的网格外边（优先选择最外侧翼边，按阅读序排列）。 */
function collectSideEdgeCandidates(
  cells: readonly GridCellDef[],
  side: SocketEdgeSide,
): Array<{ col: number; row: number; role: GridCellRole; depth: number }> {
  const map = new Map(cells.map((c) => [cellKey(c.col, c.row), c]));
  const raw: Array<{ col: number; row: number; role: GridCellRole; depth: number }> = [];
  for (const c of cells) {
    // 带切角的格子若切角占用了目标边，跳过该边以免槽位落空
    if (side === "left" && (c.chamfer === "tl" || c.chamfer === "bl")) continue;
    if (side === "right" && (c.chamfer === "tr" || c.chamfer === "br")) continue;
    if (side === "top" && (c.chamfer === "tl" || c.chamfer === "tr")) continue;
    if (side === "bottom" && (c.chamfer === "bl" || c.chamfer === "br")) continue;

    if (side === "left" && !map.has(cellKey(c.col - 1, c.row))) {
      raw.push({ col: c.col, row: c.row, role: c.role, depth: c.col });
    } else if (side === "right" && !map.has(cellKey(c.col + 1, c.row))) {
      raw.push({ col: c.col, row: c.row, role: c.role, depth: -c.col });
    } else if (side === "top" && !map.has(cellKey(c.col, c.row - 1))) {
      raw.push({ col: c.col, row: c.row, role: c.role, depth: c.row });
    } else if (side === "bottom" && !map.has(cellKey(c.col, c.row + 1))) {
      raw.push({ col: c.col, row: c.row, role: c.role, depth: -c.row });
    }
  }
  if (raw.length === 0) return raw;

  // 若存在最外侧的 wing 边（如凸字双翼的左右耳翼），优先使用最外侧轮廓边；
  // 只有在最外侧槽位确实放不下时才会溢出触发弹性加格。
  const minDepth = Math.min(...raw.map((e) => e.depth));
  const outermost = raw.filter((e) => e.depth === minDepth);
  const chosen = outermost.length > 0 ? outermost : raw;
  return chosen.sort((a, b) =>
    side === "left" || side === "right" ? a.row - b.row || a.col - b.col : a.col - b.col || a.row - b.row,
  );
}

/** 插入 1 行弹性切片（同时自动同步所有跨该行的列与左右对称翼区，保持切角锚定在外角）。 */
function insertElasticRow(
  state: { cells: GridCellDef[]; cols: number; rows: number; elasticCols: number[]; elasticRows: number[] },
  targetRow: number,
): void {
  const next: GridCellDef[] = [];
  for (const c of state.cells) {
    if (c.row < targetRow) {
      next.push(c);
    } else if (c.row === targetRow) {
      // 原格在上，插入格在下；若原格有底斜切则把底斜切下移到新格，保证外轮廓切角不分裂
      const upper: GridCellDef = {
        col: c.col,
        row: c.row,
        role: c.role,
        ...(c.chamfer === "tl" || c.chamfer === "tr" ? { chamfer: c.chamfer } : {}),
      };
      const lower: GridCellDef = {
        col: c.col,
        row: c.row + 1,
        role: c.role === "header" ? "body" : c.role,
        ...(c.chamfer === "bl" || c.chamfer === "br" ? { chamfer: c.chamfer } : {}),
      };
      next.push(upper, lower);
    } else {
      next.push({ ...c, row: c.row + 1 });
    }
  }
  state.cells = next;
  state.rows += 1;
  state.elasticRows = Array.from(
    new Set(state.elasticRows.flatMap((r) => (r === targetRow ? [r, r + 1] : r > targetRow ? [r + 1] : [r]))),
  ).sort((a, b) => a - b);
}

/** 插入 1 列弹性切片（同时同步所有跨该列的行与上下对称部分）。 */
function insertElasticCol(
  state: { cells: GridCellDef[]; cols: number; rows: number; elasticCols: number[]; elasticRows: number[] },
  targetCol: number,
): void {
  const next: GridCellDef[] = [];
  for (const c of state.cells) {
    if (c.col < targetCol) {
      next.push(c);
    } else if (c.col === targetCol) {
      const left: GridCellDef = {
        col: c.col,
        row: c.row,
        role: c.role,
        ...(c.chamfer === "tl" || c.chamfer === "bl" ? { chamfer: c.chamfer } : {}),
      };
      const right: GridCellDef = {
        col: c.col + 1,
        row: c.row,
        role: c.role,
        ...(c.chamfer === "tr" || c.chamfer === "br" ? { chamfer: c.chamfer } : {}),
      };
      next.push(left, right);
    } else {
      next.push({ ...c, col: c.col + 1 });
    }
  }
  state.cells = next;
  state.cols += 1;
  state.elasticCols = Array.from(
    new Set(state.elasticCols.flatMap((col) => (col === targetCol ? [col, col + 1] : col > targetCol ? [col + 1] : [col]))),
  ).sort((a, b) => a - b);
}

/** 编译白模蓝图 + 实时端口/拉伸状态为完整的 `CompiledNodeGeometry`。 */
export function compileNodeGeometry(
  rawBlueprint: NodeGeometryBlueprint,
  runtime: CompileGeometryRuntimeInput = {},
): CompiledNodeGeometry {
  if (rawBlueprint.mode === "welded" || rawBlueprint.rail?.enabled) {
    return compileWeldedRailGeometry(rawBlueprint, runtime);
  }
  if (rawBlueprint.mode === "polygon" && rawBlueprint.vertices && rawBlueprint.vertices.length >= 3) {
    return compilePolygonGeometry(rawBlueprint, runtime);
  }
  const effectiveBlueprint = runtime.collapsed ? deriveCollapsedBlueprint(rawBlueprint) : rawBlueprint;
  const cellSize = effectiveBlueprint.cellSize ?? 28;
  const orientation: NodeOrientation = runtime.orientation ?? 0;
  const symmetry: GridSymmetryMode = effectiveBlueprint.symmetry ?? "none";

  const state = normalizeBlueprint(effectiveBlueprint);
  const baseCols = state.cols;
  const baseRows = state.rows;

  // 1. 先解析每个运行时槽位归属的目标边
  const anchorByDirPort = new Map(
    (effectiveBlueprint.socketAnchors ?? []).map((a) => [`${a.direction}:${a.portId}`, a] as const),
  );
  const anchorByPort = new Map(
    (effectiveBlueprint.socketAnchors ?? []).map((a) => [a.portId, a] as const),
  );
  const resolvedSockets = (runtime.sockets ?? []).map((s) => {
    const anchor = anchorByDirPort.get(`${s.direction}:${s.portId}`) ?? anchorByPort.get(s.portId);
    const baseSide: SocketEdgeSide =
      anchor?.side ??
      s.preferredSide ??
      (s.isParamSocket
        ? (effectiveBlueprint.defaultParamSocketSide ?? "left")
        : s.direction === "in"
          ? (effectiveBlueprint.defaultInputSide ?? "left")
          : (effectiveBlueprint.defaultOutputSide ?? "right"));
    return {
      ...s,
      side: rotateSide(baseSide, orientation),
      slotIndex: anchor?.slotIndex,
      edgeIndex: orientation === 0 ? anchor?.edgeIndex : undefined,
      edgeT: orientation === 0 ? anchor?.t : undefined,
    };
  });

  // 2. 应用主画布现场手动拉伸增量（对称模式同步扩展镜像弹性列/行）
  const deltaCols = Math.max(0, Math.min(12, Math.round(runtime.resizeDelta?.cols ?? 0)));
  const deltaRows = Math.max(0, Math.min(12, Math.round(runtime.resizeDelta?.rows ?? 0)));
  for (let i = 0; i < deltaCols; i += 1) {
    const pickCol = state.elasticCols[i % state.elasticCols.length] ?? Math.floor(state.cols / 2);
    insertElasticCol(state, pickCol);
  }
  for (let i = 0; i < deltaRows; i += 1) {
    const pickRow = state.elasticRows[i % state.elasticRows.length] ?? Math.floor(state.rows / 2);
    insertElasticRow(state, pickRow);
  }

  // 3. 弹性边自动适配：若任意边上的槽位数超过外轮廓可用格位数，自动沿弹性行/列加格
  //    由于整行/整列切片同时跨越对称两侧，左右/上下对称部分会自动同步联动形变！
  for (let pass = 0; pass < 16; pass += 1) {
    const need: Record<SocketEdgeSide, number> = { left: 0, right: 0, top: 0, bottom: 0 };
    for (const s of resolvedSockets) need[s.side] += 1;

    const leftCap = collectSideEdgeCandidates(state.cells, "left").length;
    const rightCap = collectSideEdgeCandidates(state.cells, "right").length;
    const topCap = collectSideEdgeCandidates(state.cells, "top").length;
    const bottomCap = collectSideEdgeCandidates(state.cells, "bottom").length;

    const needMoreRows = need.left > leftCap || need.right > rightCap;
    const needMoreCols = need.top > topCap || need.bottom > bottomCap;
    if (!needMoreRows && !needMoreCols) break;

    if (needMoreRows) {
      // 优先选择穿过翼区/端口边的弹性行，保证端口边真正变长
      const wingRows = Array.from(new Set(state.cells.filter((c) => c.role === "wing").map((c) => c.row)));
      const rowInWing = state.elasticRows.find((r) => wingRows.includes(r));
      const pickRow = rowInWing ?? state.elasticRows[Math.floor(state.elasticRows.length / 2)] ?? Math.floor(state.rows / 2);
      insertElasticRow(state, pickRow);
    }
    if (needMoreCols) {
      const pickCol = state.elasticCols[Math.floor(state.elasticCols.length / 2)] ?? Math.floor(state.cols / 2);
      insertElasticCol(state, pickCol);
    }
  }

  // 4. 先追踪闭合外轮廓多边形并提取统一顶点/边表，支持显式 `(edgeIndex, t)` 周长停靠
  const outerPoly = traceOuterPolygon(state.cells, cellSize, validChamfersForCell);
  const { vertices: compiledVertices, edges: compiledEdges } = buildCompiledVerticesAndEdges(outerPoly, cellSize);

  // 5. 计算精确槽位坐标（显式周长锚点优先，其余锚定在对应暴露外边的格位中点）
  const socketsBySide: Record<SocketEdgeSide, typeof resolvedSockets> = {
    left: [],
    right: [],
    top: [],
    bottom: [],
  };
  const compiledSockets: CompiledSocketSlot[] = [];
  for (const s of resolvedSockets) {
    if (
      typeof s.edgeIndex === "number" &&
      s.edgeIndex >= 0 &&
      s.edgeIndex < compiledEdges.length &&
      typeof s.edgeT === "number" &&
      Number.isFinite(s.edgeT)
    ) {
      const edge = compiledEdges[s.edgeIndex]!;
      const t = Math.max(0.06, Math.min(0.94, s.edgeT));
      const x = Math.round((edge.ax + t * (edge.bx - edge.ax)) * 10) / 10;
      const y = Math.round((edge.ay + t * (edge.by - edge.ay)) * 10) / 10;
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
        edgeT: Math.round(t * 1000) / 1000,
        isParamSocket: Boolean(s.isParamSocket),
        label: s.label ?? s.portId,
        dataType: s.dataType ?? (s.isParamSocket ? "param" : "any"),
        ...(s.role ? { role: s.role } : {}),
      });
    } else {
      socketsBySide[s.side].push(s);
    }
  }

  for (const side of ["left", "right", "top", "bottom"] as const) {
    const list = socketsBySide[side];
    if (list.length === 0) continue;
    list.sort((a, b) => (a.slotIndex ?? 9999) - (b.slotIndex ?? 9999));
    const edges = collectSideEdgeCandidates(state.cells, side);
    if (edges.length === 0) continue;

    // 居中分布在可用格位段内，外观更平衡
    const startOffset = list.length < edges.length ? Math.floor((edges.length - list.length) / 2) : 0;
    list.forEach((s, idx) => {
      const edgeIdx =
        s.slotIndex !== undefined && s.slotIndex >= 0 && s.slotIndex < edges.length
          ? s.slotIndex
          : Math.min(edges.length - 1, startOffset + idx);
      const edge = edges[edgeIdx]!;
      let x = (edge.col + 0.5) * cellSize;
      let y = (edge.row + 0.5) * cellSize;
      let nx = 0;
      let ny = 0;
      if (side === "left") {
        x = edge.col * cellSize;
        nx = -1;
      } else if (side === "right") {
        x = (edge.col + 1) * cellSize;
        nx = 1;
      } else if (side === "top") {
        y = edge.row * cellSize;
        ny = -1;
      } else {
        y = (edge.row + 1) * cellSize;
        ny = 1;
      }
      const projected = projectPointOntoPolygonPerimeter(x, y, compiledEdges, 0);
      compiledSockets.push({
        portId: s.portId,
        direction: s.direction,
        side,
        x,
        y,
        nx,
        ny,
        col: edge.col,
        row: edge.row,
        slotIndex: idx,
        ...(projected ? { edgeIndex: projected.edgeIndex, edgeT: projected.t } : {}),
        isParamSocket: Boolean(s.isParamSocket),
        label: s.label ?? s.portId,
        dataType: s.dataType ?? (s.isParamSocket ? "param" : "any"),
        ...(s.role ? { role: s.role } : {}),
      });
    });
  }

  // 6. 生成闭合 SVG 轮廓路径与 1.5px 内缩裁切路径
  const cornerRadius = Math.max(0, Math.min(cellSize * 0.44, effectiveBlueprint.cornerRadius ?? 10));
  const outlinePath = polygonToRoundedPath(outerPoly, cornerRadius);
  const clipPoly = insetPolygon(outerPoly, 1.5);
  const clipPath = polygonToRoundedPath(clipPoly, Math.max(0, cornerRadius - 1.5));

  // 7. 计算主体内容安全矩形
  const safeContentRect = computeSafeContentRect(state.cells, state.cols, state.rows, cellSize, compiledSockets);

  const width = state.cols * cellSize;
  const height = state.rows * cellSize;
  const fullGridCount = state.cols * state.rows;
  const hasChamfer = state.cells.some((c) => Boolean(c.chamfer));
  const isCustomSilhouette = state.cells.length !== fullGridCount || hasChamfer;

  const compiledCells: CompiledGridCell[] = state.cells.map((c) => ({
    ...c,
    x: c.col * cellSize,
    y: c.row * cellSize,
    size: cellSize,
  }));

  return {
    mode: "grid",
    width,
    height,
    cols: state.cols,
    rows: state.rows,
    cellSize,
    cells: compiledCells,
    vertices: compiledVertices,
    edges: compiledEdges,
    elasticCols: state.elasticCols,
    elasticRows: state.elasticRows,
    symmetry,
    outlinePath,
    clipPath,
    safeContentRect,
    sockets: compiledSockets,
    isCustomSilhouette,
    expandedDelta: {
      cols: state.cols - baseCols,
      rows: state.rows - baseRows,
    },
  };
}
