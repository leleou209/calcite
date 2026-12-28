/**
 * Node v2.1 · 轨槽卡匣（Bridged Modular Pods / Welded Shoulder-Rail）几何编译器（纯 TS，零 React/DOM 依赖）。
 */
import type {
  GridSymmetryMode,
  NodeGeometryBlueprint,
  NodeOrientation,
  NodeRailConfig,
  PortOverflowMode,
  SocketEdgeSide,
} from "../../../types.ts";
import { insetPolygon, polygonToRoundedPath, type Pt } from "./grid-geometry-path.ts";
import { buildCompiledVerticesAndEdges } from "./polygon-geometry-compiler.ts";
import type {
  CompileGeometryRuntimeInput,
  CompiledGeometryEdge,
  CompiledNodeGeometry,
  CompiledSocketSlot,
} from "./grid-geometry-compiler.ts";
import {
  buildRailItems,
  classifyPortCategory,
  layoutSingleRail,
  type CompiledRailDockTile,
  type CompiledRailEmptySlot,
  type CompiledRailTrack,
  type PortCategoryInfo,
} from "./welded-rail-slots.ts";

export {
  classifyPortCategory,
  type CompiledRailDockTile,
  type CompiledRailEmptySlot,
  type CompiledRailTrack,
  type PortCategoryInfo,
};

export interface WeldedRailBridgeCue {
  side: SocketEdgeSide;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  kind: "brace" | "pin";
  span?: number;
  portId?: string;
  direction?: "in" | "out";
  dataType?: string;
  color?: string;
}

export interface WeldedBodyBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  leftRailWidth: number;
  rightRailWidth: number;
  topRailHeight?: number;
  bottomRailHeight?: number;
  shoulderDrop: number;
  railStyle: "bridged" | "welded";
  railGap: number;
  bodyOutlinePath: string;
  leftRailOutlinePath?: string;
  rightRailOutlinePath?: string;
  topRailOutlinePath?: string;
  bottomRailOutlinePath?: string;
  bridges: WeldedRailBridgeCue[];
}

/** 默认凸肩下沉高度（3px 顶色带 + 53px 顶栏 = 56px，与 NodeCardHeaderBar 精准齐平）。 */
export const DEFAULT_WELDED_SHOULDER_DROP = 56;

const COLLAPSED_BASE_H = 60;
const BRIDGED_RAIL_GAP = 6;
const BRIDGED_POD_RADIUS = 9;

const clamp = (v: number, min: number, max: number): number => Math.max(min, Math.min(max, v));
const round1 = (v: number): number => Math.round(v * 10) / 10;
const rectPts = (x: number, y: number, w: number, h: number): Pt[] => [
  { x, y },
  { x: x + w, y },
  { x: x + w, y: y + h },
  { x, y: y + h },
];
const rectOutlinePath = (x: number, y: number, w: number, h: number, r: number): string =>
  polygonToRoundedPath(rectPts(x, y, w, h), r);

/** 唯一事实源：根据主体高度约束凸肩下沉像素。 */
export function clampShoulderDrop(raw: number, bodyHeight: number): number {
  return Math.max(0, Math.min(Math.max(0, bodyHeight - 64), Math.round(raw)));
}

export function normalizeRailConfig(raw?: Partial<NodeRailConfig>): Required<NodeRailConfig> {
  const railWidth = clamp(Math.round(raw?.railWidth ?? 34), 28, 46);
  const bodyWidth = clamp(Math.round(raw?.bodyWidth ?? 248), 160, 560);
  const bodyHeight = clamp(Math.round(raw?.bodyHeight ?? 172), 96, 560);
  const minSlots = clamp(Math.round(raw?.minSlots ?? 4), 2, 10);
  const maxVisibleSlots = clamp(Math.round(raw?.maxVisibleSlots ?? 6), minSlots, 14);
  const shoulderDrop = clampShoulderDrop(raw?.shoulderDrop ?? DEFAULT_WELDED_SHOULDER_DROP, bodyHeight);
  return {
    enabled: raw?.enabled !== false,
    bodyWidth,
    bodyHeight,
    railWidth,
    shoulderDrop,
    minSlots,
    maxVisibleSlots,
    overflowMode: raw?.overflowMode ?? "elongate_then_scroll",
    centeredGrowth: raw?.centeredGrowth !== false,
    retractEmptySide: raw?.retractEmptySide !== false,
    railStyle: raw?.railStyle === "welded" ? "welded" : "bridged",
  };
}

/** 构造默认「分离桥接 / 一体焊接卡匣」蓝图（主画布与预制件工厂统一默认基座）。 */
export function createWeldedCartridgeBlueprint(opts?: {
  bodyWidth?: number;
  bodyHeight?: number;
  railWidth?: number;
  shoulderDrop?: number;
  minSlots?: number;
  maxVisibleSlots?: number;
  overflowMode?: PortOverflowMode;
  symmetry?: GridSymmetryMode;
  cornerRadius?: number;
  retractEmptySide?: boolean;
  railStyle?: "bridged" | "welded";
}): NodeGeometryBlueprint {
  const rail = normalizeRailConfig({ enabled: true, ...opts });
  return {
    version: 2,
    mode: "welded",
    moldId: "welded-cartridge",
    cellSize: 28,
    cells: [],
    elasticCols: [4],
    elasticRows: [2],
    symmetry: opts?.symmetry ?? "horizontal",
    cornerRadius: opts?.cornerRadius ?? 10,
    defaultInputSide: "left",
    defaultOutputSide: "right",
    defaultParamSocketSide: "left",
    rail,
  };
}

function targetCapForMode(baseCap: number, maxItems: number, maxVisibleSlots: number, mode: PortOverflowMode): number {
  if (mode === "elongate") return Math.max(baseCap, maxItems);
  if (mode === "elongate_then_scroll" || mode === "category_fold") {
    return Math.max(baseCap, Math.min(maxVisibleSlots, maxItems));
  }
  return baseCap;
}

function buildBridgeCues(
  rails: readonly CompiledRailTrack[],
  sockets: readonly CompiledSocketSlot[],
  bodyRect: { x: number; y: number; width: number; height: number },
  railGap: number,
): WeldedRailBridgeCue[] {
  if (railGap <= 0 || rails.length === 0) return [];
  const cues: WeldedRailBridgeCue[] = [];
  for (const rail of rails) {
    const railSockets = sockets.filter((s) => s.direction === rail.direction && !s.dockedTo);
    const isLR = rail.side === "left" || rail.side === "right";
    if (isLR) {
      const x1 = round1(rail.side === "left" ? rail.x + rail.width : bodyRect.x + bodyRect.width);
      const x2 = round1(rail.side === "left" ? bodyRect.x : rail.x);
      const ovTop = Math.max(rail.y, bodyRect.y);
      const ovBot = Math.min(rail.y + rail.height, bodyRect.y + bodyRect.height);
      const ovH = Math.max(0, ovBot - ovTop);
      if (ovH >= 12) {
        const span = Math.min(Math.max(12, ovH - 16), Math.max(16, Math.round(ovH * 0.52)));
        const cy = (ovTop + ovBot) / 2;
        cues.push({ side: rail.side, x1, y1: round1(cy - span / 2), x2, y2: round1(cy + span / 2), span, kind: "brace", direction: rail.direction });
      }
      for (const s of railSockets) {
        cues.push({ side: rail.side, x1, y1: round1(s.y), x2, y2: round1(s.y), kind: "pin", portId: s.portId, direction: s.direction, dataType: s.dataType });
      }
      for (const tile of rail.dockTiles) {
        cues.push({ side: rail.side, x1, y1: round1(tile.cy), x2, y2: round1(tile.cy), kind: "pin", direction: tile.direction, dataType: tile.dataType ?? "any" });
      }
    } else {
      const y1 = round1(rail.side === "top" ? rail.y + rail.height : bodyRect.y + bodyRect.height);
      const y2 = round1(rail.side === "top" ? bodyRect.y : rail.y);
      const ovLeft = Math.max(rail.x, bodyRect.x);
      const ovRight = Math.min(rail.x + rail.width, bodyRect.x + bodyRect.width);
      const ovW = Math.max(0, ovRight - ovLeft);
      if (ovW >= 16) {
        const span = Math.min(Math.max(16, ovW - 16), Math.max(20, Math.round(ovW * 0.52)));
        const cx = (ovLeft + ovRight) / 2;
        cues.push({ side: rail.side, x1: round1(cx - span / 2), y1, x2: round1(cx + span / 2), y2, span, kind: "brace", direction: rail.direction });
      }
      for (const s of railSockets) {
        cues.push({ side: rail.side, x1: round1(s.x), y1, x2: round1(s.x), y2, kind: "pin", portId: s.portId, direction: s.direction, dataType: s.dataType });
      }
      for (const tile of rail.dockTiles) {
        cues.push({ side: rail.side, x1: round1(tile.cx), y1, x2: round1(tile.cx), y2, kind: "pin", direction: tile.direction, dataType: tile.dataType ?? "any" });
      }
    }
  }
  return cues;
}

function finalizeWeldedResult(input: {
  totalW: number;
  totalH: number;
  cellSize: number;
  symmetry: GridSymmetryMode;
  outerPolyPx: Pt[];
  bodyRect: { x: number; y: number; width: number; height: number };
  cornerRadius: number;
  isBridged: boolean;
  vertices: CompiledNodeGeometry["vertices"];
  edges: CompiledGeometryEdge[];
  rails: CompiledRailTrack[];
  sockets: CompiledSocketSlot[];
  weldedBodyExtra: Omit<WeldedBodyBounds, "x" | "y" | "width" | "height" | "bodyOutlinePath" | "bridges">;
  safePadX: number;
  isCustomSilhouette: boolean;
  expandedDelta: { cols: number; rows: number };
  elasticRows?: number[];
}): CompiledNodeGeometry {
  const { totalW, totalH, cellSize, outerPolyPx, bodyRect, cornerRadius, isBridged, rails, sockets } = input;
  const cols = Math.max(3, Math.ceil(totalW / cellSize));
  const rows = Math.max(2, Math.ceil(totalH / cellSize));
  const bodyPolyPx = rectPts(bodyRect.x, bodyRect.y, bodyRect.width, bodyRect.height);
  const outlinePath = polygonToRoundedPath(outerPolyPx, cornerRadius);
  const bodyOutlinePath = polygonToRoundedPath(bodyPolyPx, cornerRadius);
  const clipPath = polygonToRoundedPath(
    insetPolygon(isBridged ? bodyPolyPx : outerPolyPx, 1.5),
    Math.max(0, cornerRadius - 1.5),
  );
  const bridges = buildBridgeCues(rails, sockets, bodyRect, input.weldedBodyExtra.railGap);
  return {
    mode: "welded",
    width: totalW,
    height: totalH,
    cols,
    rows,
    cellSize,
    cells: [],
    vertices: input.vertices,
    edges: input.edges,
    elasticCols: [Math.floor(cols / 2)],
    elasticRows: input.elasticRows ?? [Math.floor(rows / 2)],
    symmetry: input.symmetry,
    outlinePath,
    clipPath,
    safeContentRect: {
      x: bodyRect.x + input.safePadX,
      y: bodyRect.y + 4,
      w: Math.max(80, bodyRect.width - input.safePadX * 2),
      h: Math.max(32, bodyRect.height - 8),
    },
    sockets,
    rails,
    weldedBody: {
      ...bodyRect,
      ...input.weldedBodyExtra,
      bodyOutlinePath,
      bridges,
    },
    isCustomSilhouette: input.isCustomSilhouette,
    expandedDelta: input.expandedDelta,
  };
}

function compileVerticalFlowWelded(params: {
  orientation: 90 | 270;
  collapsed: boolean;
  cellSize: number;
  symmetry: GridSymmetryMode;
  cornerRadius: number;
  rail: Required<NodeRailConfig>;
  overflowMode: PortOverflowMode;
  deltaRows: number;
  expandedBodyW: number;
  inSpecs: NonNullable<CompileGeometryRuntimeInput["sockets"]>;
  outSpecs: NonNullable<CompileGeometryRuntimeInput["sockets"]>;
  hasInRail: boolean;
  hasOutRail: boolean;
  runtime: CompileGeometryRuntimeInput;
}): CompiledNodeGeometry {
  const { orientation, collapsed, cellSize, symmetry, cornerRadius, rail, overflowMode, deltaRows, expandedBodyW, inSpecs, outSpecs, hasInRail, hasOutRail, runtime } = params;
  const isBridged = rail.railStyle === "bridged";
  const railGap = isBridged ? BRIDGED_RAIL_GAP : 0;
  const inSide: SocketEdgeSide = orientation === 90 ? "top" : "bottom";
  const outSide: SocketEdgeSide = orientation === 90 ? "bottom" : "top";
  const hasTop = orientation === 90 ? hasInRail : hasOutRail;
  const hasBot = orientation === 90 ? hasOutRail : hasInRail;
  const topGap = hasTop ? railGap : 0;
  const botGap = hasBot ? railGap : 0;

  if (collapsed) {
    const slotSize = 18, slotPitch = 20, railPad = 6, collapsedH = 24;
    const topH = hasTop ? collapsedH : 0;
    const botH = hasBot ? collapsedH : 0;
    const totalW = Math.max(168, expandedBodyW);
    const bodyY = topH + topGap;
    const bodyH = COLLAPSED_BASE_H;
    const totalH = bodyY + bodyH + botGap + botH;
    const visibleCap = Math.max(2, Math.floor((totalW - railPad * 2) / slotPitch));
    const outerPolyPx = rectPts(0, 0, totalW, totalH);
    const { vertices, edges } = buildCompiledVerticesAndEdges(outerPolyPx, cellSize);
    const cr = Math.max(6, Math.min(12, cornerRadius));
    const rails: CompiledRailTrack[] = [];
    const sockets: CompiledSocketSlot[] = [];
    for (const [dir, side, specs, active] of [
      ["in", inSide, inSpecs, hasInRail] as const,
      ["out", outSide, outSpecs, hasOutRail] as const,
    ]) {
      if (!active) continue;
      const isTop = side === "top";
      const ry = isTop ? 0 : bodyY + bodyH + botGap;
      const laid = layoutSingleRail({
        direction: dir, side, items: buildRailItems(specs, dir, "scroll"),
        railX: 0, railY: ry, railW: totalW, railH: collapsedH, seamX: 0, seamY: isTop ? topH : ry,
        slotSize, slotPitch, railPadY: railPad, visibleCap,
        rawScrollOffset: runtime.railScroll?.[dir] ?? 0, overflowMode: "scroll", cellSize,
        outerEdgeIndex: isTop ? 0 : 2,
      });
      rails.push(laid.track);
      sockets.push(...laid.sockets);
    }
    return finalizeWeldedResult({
      totalW, totalH, cellSize, symmetry, outerPolyPx,
      bodyRect: { x: 0, y: bodyY, width: totalW, height: bodyH },
      cornerRadius: cr, isBridged, vertices, edges, rails, sockets,
      weldedBodyExtra: {
        leftRailWidth: 0, rightRailWidth: 0, topRailHeight: topH, bottomRailHeight: botH,
        shoulderDrop: 0, railStyle: rail.railStyle, railGap,
        ...(hasTop ? { topRailOutlinePath: rectOutlinePath(0, 0, totalW, topH, Math.min(7, cr)) } : {}),
        ...(hasBot ? { bottomRailOutlinePath: rectOutlinePath(0, bodyY + bodyH + botGap, totalW, botH, Math.min(7, cr)) } : {}),
      },
      safePadX: 4, isCustomSilhouette: false, expandedDelta: { cols: 0, rows: 0 }, elasticRows: [1],
    });
  }

  const slotSize = Math.max(22, rail.railWidth - 8);
  const slotPitch = slotSize + 4;
  const railPad = 6;
  const topH = hasTop ? rail.railWidth : 0;
  const botH = hasBot ? rail.railWidth : 0;
  const baseBodyH = clamp(rail.bodyHeight + deltaRows * cellSize, 104, 580);
  const maxStepX = Math.max(0, Math.floor((expandedBodyW - (slotPitch * 2 + railPad * 2)) / 2));
  const baseStepX = clamp(Math.round(rail.shoulderDrop * 0.5), 0, maxStepX);
  const inItems = buildRailItems(inSpecs, "in", overflowMode, runtime.expandedPortGroups);
  const outItems = buildRailItems(outSpecs, "out", overflowMode, runtime.expandedPortGroups);
  const baseRailW = Math.max(rail.minSlots * slotPitch + railPad * 2, expandedBodyW - baseStepX * 2);
  const baseCap = Math.max(rail.minSlots, Math.floor((baseRailW - railPad * 2) / slotPitch));
  const targetCap = targetCapForMode(baseCap, Math.max(inItems.length, outItems.length), rail.maxVisibleSlots, overflowMode);
  const reqRailW = targetCap * slotPitch + railPad * 2;
  const extraW = Math.max(0, reqRailW - baseRailW);
  let stepX = baseStepX;
  let bodyW = Math.max(expandedBodyW, baseRailW + baseStepX * 2);
  if (extraW > 0) {
    if (rail.centeredGrowth && baseStepX > 8) stepX = baseStepX - Math.min(baseStepX - 8, Math.floor(extraW / 4));
    bodyW = Math.max(bodyW, reqRailW + stepX * 2);
  }
  const hasStep = stepX >= 8 && (hasTop || hasBot);
  const effStepX = hasStep ? stepX : 0;
  const railX = effStepX;
  const railSpanW = bodyW - effStepX * 2;
  const actualCap = Math.max(2, Math.floor((railSpanW - railPad * 2) / slotPitch));
  const totalW = bodyW;
  const bodyY = topH + topGap;
  const botRailY = bodyY + baseBodyH + botGap;
  const totalH = botRailY + botH;

  const outerPolyPx: Pt[] =
    hasTop && hasBot && hasStep
      ? [
          { x: railX, y: 0 }, { x: railX + railSpanW, y: 0 }, { x: railX + railSpanW, y: bodyY },
          { x: totalW, y: bodyY }, { x: totalW, y: bodyY + baseBodyH }, { x: railX + railSpanW, y: bodyY + baseBodyH },
          { x: railX + railSpanW, y: totalH }, { x: railX, y: totalH }, { x: railX, y: bodyY + baseBodyH },
          { x: 0, y: bodyY + baseBodyH }, { x: 0, y: bodyY }, { x: railX, y: bodyY },
        ]
      : hasTop && !hasBot && hasStep
        ? [
            { x: railX, y: 0 }, { x: railX + railSpanW, y: 0 }, { x: railX + railSpanW, y: bodyY },
            { x: totalW, y: bodyY }, { x: totalW, y: totalH }, { x: 0, y: totalH },
            { x: 0, y: bodyY }, { x: railX, y: bodyY },
          ]
        : !hasTop && hasBot && hasStep
          ? [
              { x: 0, y: 0 }, { x: totalW, y: 0 }, { x: totalW, y: bodyY + baseBodyH },
              { x: railX + railSpanW, y: bodyY + baseBodyH }, { x: railX + railSpanW, y: totalH },
              { x: railX, y: totalH }, { x: railX, y: bodyY + baseBodyH }, { x: 0, y: bodyY + baseBodyH },
            ]
          : rectPts(0, 0, totalW, totalH);

  const { vertices, edges: rawEdges } = buildCompiledVerticesAndEdges(outerPolyPx, cellSize);
  const edges: CompiledGeometryEdge[] = rawEdges.map((edge) => {
    let role: CompiledGeometryEdge["role"] = "contour";
    const isV = Math.abs(edge.ax - edge.bx) < 1;
    const isH = Math.abs(edge.ay - edge.by) < 1;
    if (isH && edge.ay < 1) role = "body-top";
    else if (isH && Math.abs(edge.ay - totalH) < 1) role = "body-bottom";
    else if (isH && hasStep && (Math.abs(edge.ay - bodyY) < 1 || Math.abs(edge.ay - (bodyY + baseBodyH)) < 1)) {
      role = edge.mx < totalW / 2 ? "shoulder-left" : "shoulder-right";
    } else if (isV && edge.ax < 1) role = "body-left";
    else if (isV && Math.abs(edge.ax - totalW) < 1) role = "body-right";
    return { ...edge, role };
  });
  if (!hasStep && (hasTop || hasBot)) {
    const sy = hasTop ? bodyY : bodyY + baseBodyH;
    const sSide: SocketEdgeSide = hasTop ? "top" : "bottom";
    const sNy = hasTop ? -1 : 1;
    edges.push(
      { index: edges.length, ax: 0, ay: sy, bx: 16, by: sy, mx: 8, my: sy, length: 16, side: sSide, nx: 0, ny: sNy, role: "shoulder-left" },
      { index: edges.length + 1, ax: Math.max(16, totalW - 16), ay: sy, bx: totalW, by: sy, mx: round1(totalW - 8), my: sy, length: 16, side: sSide, nx: 0, ny: sNy, role: "shoulder-right" },
    );
  }
  const topIdx = Math.max(0, edges.findIndex((e) => e.role === "body-top"));
  const botIdx = Math.max(0, edges.findIndex((e) => e.role === "body-bottom"));
  const rails: CompiledRailTrack[] = [];
  const sockets: CompiledSocketSlot[] = [];
  for (const [dir, side, items, active] of [
    ["in", inSide, inItems, hasInRail] as const,
    ["out", outSide, outItems, hasOutRail] as const,
  ]) {
    if (!active) continue;
    const isTop = side === "top";
    const ry = isTop ? 0 : botRailY;
    const laid = layoutSingleRail({
      direction: dir, side, items, railX, railY: ry, railW: railSpanW, railH: rail.railWidth,
      seamX: railX, seamY: isTop ? topH : ry, slotSize, slotPitch, railPadY: railPad,
      visibleCap: actualCap, rawScrollOffset: runtime.railScroll?.[dir] ?? 0, overflowMode,
      cellSize, outerEdgeIndex: isTop ? topIdx : botIdx,
    });
    rails.push(laid.track);
    sockets.push(...laid.sockets);
  }
  const podR = Math.min(BRIDGED_POD_RADIUS, cornerRadius);
  const baseCols = Math.max(3, Math.ceil(expandedBodyW / cellSize));
  const baseRows = Math.max(2, Math.ceil((bodyY + baseBodyH + botGap + botH) / cellSize));
  return finalizeWeldedResult({
    totalW, totalH, cellSize, symmetry, outerPolyPx,
    bodyRect: { x: 0, y: bodyY, width: totalW, height: baseBodyH },
    cornerRadius, isBridged, vertices, edges, rails, sockets,
    weldedBodyExtra: {
      leftRailWidth: 0, rightRailWidth: 0, topRailHeight: topH, bottomRailHeight: botH,
      shoulderDrop: effStepX, railStyle: rail.railStyle, railGap,
      ...(hasTop ? { topRailOutlinePath: rectOutlinePath(railX, 0, railSpanW, topH, podR) } : {}),
      ...(hasBot ? { bottomRailOutlinePath: rectOutlinePath(railX, botRailY, railSpanW, botH, podR) } : {}),
    },
    safePadX: 6,
    isCustomSilhouette: hasStep || (isBridged && (hasTop || hasBot)),
    expandedDelta: { cols: Math.max(0, Math.ceil(totalW / cellSize) - baseCols), rows: Math.max(0, Math.ceil(totalH / cellSize) - baseRows) },
  });
}

/** 将 `mode: "welded"` 蓝图编译为分离桥接（默认）或一体焊接凸肩轮廓、轨槽元数据与全部端口/省略槽坐标。 */
export function compileWeldedRailGeometry(
  rawBlueprint: NodeGeometryBlueprint,
  runtime: CompileGeometryRuntimeInput = {},
): CompiledNodeGeometry {
  const cellSize = rawBlueprint.cellSize ?? 28;
  const orientation: NodeOrientation = runtime.orientation ?? 0;
  const symmetry: GridSymmetryMode = rawBlueprint.symmetry ?? "horizontal";
  const rail = normalizeRailConfig(rawBlueprint.rail);
  const overflowMode: PortOverflowMode = runtime.overflowModeOverride ?? rail.overflowMode;
  const cornerRadius = Math.max(0, Math.min(16, rawBlueprint.cornerRadius ?? 10));

  const allSockets = runtime.sockets ?? [];
  const inSpecs = allSockets.filter((s) => s.direction === "in");
  const outSpecs = allSockets.filter((s) => s.direction === "out");
  const deltaCols = Math.max(-4, Math.min(14, Math.round(runtime.resizeDelta?.cols ?? 0)));
  const deltaRows = Math.max(-4, Math.min(14, Math.round(runtime.resizeDelta?.rows ?? 0)));
  const hasInRail = inSpecs.length > 0 || !rail.retractEmptySide;
  const hasOutRail = outSpecs.length > 0 || !rail.retractEmptySide;
  const expandedBodyW = clamp(rail.bodyWidth + deltaCols * cellSize, 160, 580);

  if (orientation === 90 || orientation === 270) {
    // 旋转至 90° / 270° 时，原左右轨条转至顶/底水平轨槽，主体自动吸收原左右轨宽度以保持旋转零横向塌缩（且严格匹配画布目标宽度）。
    const sideGap = rail.railStyle === "bridged" ? BRIDGED_RAIL_GAP : 0;
    const absorbedSideSpan = (hasInRail ? rail.railWidth + sideGap : 0) + (hasOutRail ? rail.railWidth + sideGap : 0);
    const verticalFlowBodyW = clamp(expandedBodyW + absorbedSideSpan, 168, 648);
    return compileVerticalFlowWelded({
      orientation, collapsed: Boolean(runtime.collapsed), cellSize, symmetry, cornerRadius,
      rail, overflowMode, deltaRows, expandedBodyW: verticalFlowBodyW, inSpecs, outSpecs, hasInRail, hasOutRail, runtime,
    });
  }

  // ── 0° / 180° 水平流向：左/右竖直轨槽 ──
  const isBridged = rail.railStyle === "bridged";
  const railGap = isBridged ? BRIDGED_RAIL_GAP : 0;
  const isFlipped = orientation === 180;
  const inSide: SocketEdgeSide = isFlipped ? "right" : "left";
  const outSide: SocketEdgeSide = isFlipped ? "left" : "right";
  const hasLeft = isFlipped ? hasOutRail : hasInRail;
  const hasRight = isFlipped ? hasInRail : hasOutRail;
  const leftGap = hasLeft ? railGap : 0;
  const rightGap = hasRight ? railGap : 0;
  const expandedLeftW = hasLeft ? rail.railWidth : 0;
  const expandedRightW = hasRight ? rail.railWidth : 0;
  const expandedTotalW = expandedLeftW + leftGap + expandedBodyW + rightGap + expandedRightW;
  const podR = Math.min(BRIDGED_POD_RADIUS, cornerRadius);

  // 收缩态：严格保持与展开态一致的总宽度（零横向跳变），2 端口以内恒等于 FLOW_NODE_COLLAPSED_HEIGHT (60px)
  if (runtime.collapsed) {
    const slotSize = 18, slotPitch = 20, railPadY = 6, collapsedW = 24;
    const leftW = hasLeft ? collapsedW : 0;
    const rightW = hasRight ? collapsedW : 0;
    const bodyX = leftW + leftGap;
    const bodyW = Math.max(120, expandedTotalW - leftW - leftGap - rightGap - rightW);
    const rightRailX = bodyX + bodyW + rightGap;
    const totalW = rightRailX + rightW;
    const maxPorts = Math.max(inSpecs.length, outSpecs.length);
    const totalH = maxPorts >= 3 ? Math.max(COLLAPSED_BASE_H, 24 + maxPorts * 18) : COLLAPSED_BASE_H;
    const visibleCap = Math.max(2, Math.floor((totalH - railPadY * 2) / slotPitch));
    const outerPolyPx = rectPts(0, 0, totalW, totalH);
    const { vertices, edges } = buildCompiledVerticesAndEdges(outerPolyPx, cellSize);
    const cr = Math.max(6, Math.min(12, cornerRadius));
    const rails: CompiledRailTrack[] = [];
    const sockets: CompiledSocketSlot[] = [];
    for (const [dir, side, specs, active] of [
      ["in", inSide, inSpecs, hasInRail] as const,
      ["out", outSide, outSpecs, hasOutRail] as const,
    ]) {
      if (!active) continue;
      const isLeft = side === "left";
      const laid = layoutSingleRail({
        direction: dir, side, items: buildRailItems(specs, dir, "scroll"),
        railX: isLeft ? 0 : rightRailX, railY: 0, railW: collapsedW, railH: totalH,
        seamX: isLeft ? leftW : rightRailX, slotSize, slotPitch, railPadY, visibleCap,
        rawScrollOffset: runtime.railScroll?.[dir] ?? 0, overflowMode: "scroll", cellSize,
        outerEdgeIndex: isLeft ? 3 : 1,
      });
      rails.push(laid.track);
      sockets.push(...laid.sockets);
    }
    return finalizeWeldedResult({
      totalW, totalH, cellSize, symmetry, outerPolyPx,
      bodyRect: { x: bodyX, y: 0, width: bodyW, height: totalH },
      cornerRadius: cr, isBridged, vertices, edges, rails, sockets,
      weldedBodyExtra: {
        leftRailWidth: leftW, rightRailWidth: rightW, shoulderDrop: 0,
        railStyle: rail.railStyle, railGap,
        ...(hasLeft ? { leftRailOutlinePath: rectOutlinePath(0, 0, leftW, totalH, Math.min(7, cr)) } : {}),
        ...(hasRight ? { rightRailOutlinePath: rectOutlinePath(rightRailX, 0, rightW, totalH, Math.min(7, cr)) } : {}),
      },
      safePadX: 4, isCustomSilhouette: false, expandedDelta: { cols: 0, rows: 0 }, elasticRows: [1],
    });
  }

  // 展开态（0° / 180°）
  const slotSize = Math.max(22, rail.railWidth - 8);
  const slotPitch = slotSize + 4;
  const railPadY = 6;
  const bodyW = expandedBodyW;
  const leftRailW = expandedLeftW;
  const rightRailW = expandedRightW;
  const bodyX = leftRailW + leftGap;
  const rightRailX = bodyX + bodyW + rightGap;
  const baseBodyH = clamp(rail.bodyHeight + deltaRows * cellSize, 104, 580);
  const baseShoulder = Math.min(
    clampShoulderDrop(rail.shoulderDrop, baseBodyH),
    Math.max(0, baseBodyH - (slotPitch * 2 + railPadY * 2)),
  );
  const inItems = buildRailItems(inSpecs, "in", overflowMode, runtime.expandedPortGroups);
  const outItems = buildRailItems(outSpecs, "out", overflowMode, runtime.expandedPortGroups);
  const baseRailH = Math.max(rail.minSlots * slotPitch + railPadY * 2, baseBodyH - baseShoulder);
  const baseCap = Math.max(rail.minSlots, Math.floor((baseRailH - railPadY * 2) / slotPitch));
  const targetCap = targetCapForMode(baseCap, Math.max(inItems.length, outItems.length), rail.maxVisibleSlots, overflowMode);
  const requiredRailH = targetCap * slotPitch + railPadY * 2;
  const extraH = Math.max(0, requiredRailH - baseRailH);

  let shoulderDrop = baseShoulder;
  let bodyH = Math.max(baseBodyH, baseShoulder + baseRailH);
  if (extraH > 0) {
    if (rail.centeredGrowth && baseShoulder > 16) {
      shoulderDrop = baseShoulder - Math.min(Math.max(0, baseShoulder - 16), Math.floor(extraH / 2));
    }
    bodyH = shoulderDrop + requiredRailH;
  }
  const hasStep = shoulderDrop >= 8;
  const railTop = hasStep ? shoulderDrop : 0;
  const railH = bodyH - railTop;
  const actualCap = Math.max(2, Math.floor((railH - railPadY * 2) / slotPitch));
  const totalW = rightRailX + rightRailW;
  const totalH = bodyH;

  const outerPolyPx: Pt[] =
    hasLeft && hasRight && hasStep
      ? [
          { x: bodyX, y: 0 }, { x: bodyX + bodyW, y: 0 }, { x: bodyX + bodyW, y: railTop },
          { x: totalW, y: railTop }, { x: totalW, y: totalH }, { x: 0, y: totalH },
          { x: 0, y: railTop }, { x: bodyX, y: railTop },
        ]
      : hasLeft && !hasRight && hasStep
        ? [
            { x: bodyX, y: 0 }, { x: totalW, y: 0 }, { x: totalW, y: totalH },
            { x: 0, y: totalH }, { x: 0, y: railTop }, { x: bodyX, y: railTop },
          ]
        : !hasLeft && hasRight && hasStep
          ? [
              { x: 0, y: 0 }, { x: bodyW, y: 0 }, { x: bodyW, y: railTop },
              { x: totalW, y: railTop }, { x: totalW, y: totalH }, { x: 0, y: totalH },
            ]
          : rectPts(0, 0, totalW, totalH);

  const { vertices, edges: rawEdges } = buildCompiledVerticesAndEdges(outerPolyPx, cellSize);
  const edges: CompiledGeometryEdge[] = rawEdges.map((edge) => {
    let role: CompiledGeometryEdge["role"] = "contour";
    const isV = Math.abs(edge.ax - edge.bx) < 1;
    const isH = Math.abs(edge.ay - edge.by) < 1;
    if (isH && edge.ay < 1) role = "body-top";
    else if (isH && Math.abs(edge.ay - totalH) < 1) role = "body-bottom";
    else if (isH && hasStep && Math.abs(edge.ay - railTop) < 1) role = edge.mx < totalW / 2 ? "shoulder-left" : "shoulder-right";
    else if (isV && edge.ax < 1) role = hasLeft ? "rail-left-outer" : "body-left";
    else if (isV && Math.abs(edge.ax - totalW) < 1) role = hasRight ? "rail-right-outer" : "body-right";
    else if (isV && hasStep && Math.abs(edge.ax - bodyX) < 1) role = "body-left";
    else if (isV && hasStep && Math.abs(edge.ax - (bodyX + bodyW)) < 1) role = "body-right";
    return { ...edge, role };
  });

  if (isBridged && hasStep) {
    for (const edge of edges) {
      if (edge.role === "shoulder-left") {
        edge.ax = 0; edge.bx = leftRailW; edge.mx = round1(leftRailW / 2); edge.length = round1(leftRailW);
      } else if (edge.role === "shoulder-right") {
        edge.ax = rightRailX; edge.bx = totalW; edge.mx = round1(rightRailX + rightRailW / 2); edge.length = round1(rightRailW);
      }
    }
  }
  if (!hasStep && (hasLeft || hasRight)) {
    const topEdge = edges.find((e) => e.role === "body-top");
    if (topEdge) {
      topEdge.ax = bodyX; topEdge.bx = bodyX + bodyW; topEdge.mx = round1(bodyX + bodyW / 2); topEdge.length = round1(bodyW);
    }
    if (hasLeft) {
      edges.push({ index: edges.length, ax: 0, ay: 0, bx: leftRailW, by: 0, mx: round1(leftRailW / 2), my: 0, length: round1(leftRailW), side: "top", nx: 0, ny: -1, role: "shoulder-left" });
    }
    if (hasRight) {
      edges.push({ index: edges.length, ax: rightRailX, ay: 0, bx: totalW, by: 0, mx: round1(rightRailX + rightRailW / 2), my: 0, length: round1(rightRailW), side: "top", nx: 0, ny: -1, role: "shoulder-right" });
    }
  }

  const leftOuterIdx = edges.findIndex((e) => e.role === "rail-left-outer" || e.role === "body-left");
  const rightOuterIdx = edges.findIndex((e) => e.role === "rail-right-outer" || e.role === "body-right");
  const rails: CompiledRailTrack[] = [];
  const sockets: CompiledSocketSlot[] = [];
  for (const [dir, side, items, active] of [
    ["in", inSide, inItems, hasInRail] as const,
    ["out", outSide, outItems, hasOutRail] as const,
  ]) {
    if (!active) continue;
    const isLeft = side === "left";
    const laid = layoutSingleRail({
      direction: dir, side, items, railX: isLeft ? 0 : rightRailX, railY: railTop,
      railW: rail.railWidth, railH, seamX: isLeft ? leftRailW : rightRailX,
      slotSize, slotPitch, railPadY, visibleCap: actualCap,
      rawScrollOffset: runtime.railScroll?.[dir] ?? 0, overflowMode, cellSize,
      outerEdgeIndex: isLeft ? leftOuterIdx : rightOuterIdx,
    });
    rails.push(laid.track);
    sockets.push(...laid.sockets);
  }
  const baseCols = Math.max(3, Math.ceil((leftRailW + leftGap + rail.bodyWidth + rightGap + rightRailW) / cellSize));
  return finalizeWeldedResult({
    totalW, totalH, cellSize, symmetry, outerPolyPx,
    bodyRect: { x: bodyX, y: 0, width: bodyW, height: totalH },
    cornerRadius, isBridged, vertices, edges, rails, sockets,
    weldedBodyExtra: {
      leftRailWidth: leftRailW, rightRailWidth: rightRailW, shoulderDrop: railTop,
      railStyle: rail.railStyle, railGap,
      ...(hasLeft ? { leftRailOutlinePath: rectOutlinePath(0, railTop, leftRailW, railH, podR) } : {}),
      ...(hasRight ? { rightRailOutlinePath: rectOutlinePath(rightRailX, railTop, rightRailW, railH, podR) } : {}),
    },
    safePadX: 6,
    isCustomSilhouette: (hasStep || isBridged) && (hasLeft || hasRight),
    expandedDelta: { cols: Math.max(0, Math.ceil(totalW / cellSize) - baseCols), rows: Math.max(0, Math.round((totalH - baseBodyH) / cellSize)) },
  });
}
