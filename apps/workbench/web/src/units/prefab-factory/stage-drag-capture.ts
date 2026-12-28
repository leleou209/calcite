/**
 * Prefab Factory 2.0 · 统一指针捕获拖拽引擎 + Anchor-Lock 防漂移数学 + 舞台几何辅助纯函数。
 *
 * 职责：
 * 1. `createCapturedDragSession`：封装 `setPointerCapture`（兼容 JSDOM / 合成事件）、4px 防误触阈值、
 *    全局光标锁定（`data-pf-drag-cursor` + `.pf-dragging-active`）、`Escape` / `blur` / `lostpointercapture`
 *    回滚，以及 React 卸载安全 `dispose()`；
 * 2. `computeAnchorDriftOffset`：在 Flexbox 居中舞台中精确反算视觉补偿，锁死静止对侧边；
 * 3. 纯数学 2D 线段相交/多边形自交检测、焊接/桥接翼轨把手几何推导与对称边映射。
 */
import type { GeometryVertex, GridSymmetryMode, NodeGeometryBlueprint, NodeRailConfig } from "../../types.ts";
import { normalizeRailConfig, type CompiledGeometryEdge, type CompiledNodeGeometry } from "../node/geometry/index.ts";

export type CapturedDragCancelReason = "escape" | "cancel" | "lostcapture" | "blur" | "dispose";

export interface CapturedDragOptions {
  readonly captureElement: Element | null;
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly cursor?: string;
  /** 拖拽启动像素阈值（默认 4px；传 0 表示首次移动即刻生效）。 */
  readonly thresholdPx?: number;
  /** 首次越过阈值时触发；若返回 `false` 则中止会话。 */
  readonly onBeginDrag?: (ev: PointerEvent) => boolean | void;
  readonly onMove: (ev: PointerEvent, dx: number, dy: number) => void;
  readonly onCommit?: (ev: PointerEvent, moved: boolean) => void;
  readonly onCancel?: (reason: CapturedDragCancelReason, started: boolean) => void;
}

export interface CapturedDragHandle {
  readonly dispose: () => void;
  readonly isActive: () => boolean;
  readonly hasStarted: () => boolean;
}

export interface AnchorDriftParams {
  readonly prevSize: { readonly width: number; readonly height: number };
  readonly nextSize: { readonly width: number; readonly height: number };
  /** 网格原点归一化对静止点产生的像素平移量（即 `-rawMinX * cellSize`），默认 0。 */
  readonly shiftX?: number;
  readonly shiftY?: number;
  readonly stageZoom: number;
  readonly side: "left" | "right" | "top" | "bottom" | "vertex";
  readonly symmetricX?: boolean;
  readonly symmetricY?: boolean;
}

export interface WeldedShoulderHandle {
  readonly side: "left" | "right";
  readonly x1: number;
  readonly x2: number;
  readonly y: number;
  readonly collapsed: boolean;
}

export type LiveBadgeTarget =
  | { kind: "edge"; index: number }
  | { kind: "vertex"; index: number }
  | { kind: "shoulder"; side: "left" | "right" }
  | { kind: "radius" };

function round2(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function snapCoord(value: number, step: number): number {
  if (step <= 0) return Math.round(value * 20) / 20;
  return Math.round(value / step) * step;
}

export function clampShoulderDropSafe(drop: number, bodyHeight: number): number {
  return Math.max(0, Math.min(Math.max(0, bodyHeight - 64), Math.round(drop)));
}

export function isStageSpacePanning(el: Element | null, propFlag?: boolean): boolean {
  if (propFlag) return true;
  return Boolean(el?.closest?.(".pf-node-stage.is-space-panning"));
}

/** 创建带指针捕获、防误触阈值、光标锁与事务回滚保障的统一拖拽会话。 */
export function createCapturedDragSession(options: CapturedDragOptions): CapturedDragHandle {
  const { captureElement, pointerId, startX, startY, cursor, thresholdPx = 4, onBeginDrag, onMove, onCommit, onCancel } =
    options;

  let active = true;
  let started = false;
  let captured = false;
  let cursorLocked = false;

  const lockCursor = () => {
    if (cursorLocked || typeof document === "undefined" || !document.documentElement) return;
    if (cursor) document.documentElement.dataset.pfDragCursor = cursor;
    document.documentElement.classList.add("pf-dragging-active");
    cursorLocked = true;
  };

  const unlockCursor = () => {
    if (!cursorLocked || typeof document === "undefined" || !document.documentElement) return;
    delete document.documentElement.dataset.pfDragCursor;
    document.documentElement.classList.remove("pf-dragging-active");
    cursorLocked = false;
  };

  if (captureElement && typeof captureElement.setPointerCapture === "function" && Number.isFinite(pointerId)) {
    try {
      captureElement.setPointerCapture(pointerId);
      captured = true;
    } catch {
      captured = false;
    }
  }

  const matchesPointer = (ev: PointerEvent): boolean =>
    !(pointerId > 0 && typeof ev.pointerId === "number" && ev.pointerId > 0 && ev.pointerId !== pointerId);

  const detach = () => {
    window.removeEventListener("pointermove", handlePointerMove);
    window.removeEventListener("pointerup", handlePointerUp);
    window.removeEventListener("pointercancel", handlePointerCancel);
    window.removeEventListener("blur", handleWindowBlur);
    window.removeEventListener("keydown", handleKeyDown, true);
    if (captureElement && captured) {
      captureElement.removeEventListener("lostpointercapture", handleLostPointerCapture);
    }
    if (captureElement && captured && typeof captureElement.releasePointerCapture === "function") {
      try {
        if (!captureElement.hasPointerCapture || captureElement.hasPointerCapture(pointerId)) {
          captureElement.releasePointerCapture(pointerId);
        }
      } catch {
        captured = false;
      }
      captured = false;
    }
    unlockCursor();
  };

  const cancelSession = (reason: CapturedDragCancelReason) => {
    if (!active) return;
    active = false;
    const wasStarted = started;
    detach();
    onCancel?.(reason, wasStarted);
  };

  const handlePointerMove = (ev: PointerEvent) => {
    if (!active || !matchesPointer(ev)) return;
    const dx = ev.clientX - startX;
    const dy = ev.clientY - startY;
    if (!started) {
      if (thresholdPx > 0 && Math.hypot(dx, dy) < thresholdPx) return;
      started = true;
      lockCursor();
      if (onBeginDrag?.(ev) === false) {
        active = false;
        detach();
        return;
      }
    }
    onMove(ev, dx, dy);
  };

  const handlePointerUp = (ev: PointerEvent) => {
    if (!active || !matchesPointer(ev)) return;
    active = false;
    const moved = started;
    detach();
    onCommit?.(ev, moved);
  };

  const handlePointerCancel = (ev: PointerEvent) => {
    if (active && matchesPointer(ev)) cancelSession("cancel");
  };
  const handleLostPointerCapture = () => {
    if (active) cancelSession("lostcapture");
  };
  const handleWindowBlur = () => {
    if (active) cancelSession("blur");
  };
  const handleKeyDown = (ev: KeyboardEvent) => {
    if (!active || ev.key !== "Escape") return;
    ev.preventDefault();
    ev.stopPropagation();
    cancelSession("escape");
  };

  if (thresholdPx <= 0) lockCursor();
  window.addEventListener("pointermove", handlePointerMove);
  window.addEventListener("pointerup", handlePointerUp);
  window.addEventListener("pointercancel", handlePointerCancel);
  window.addEventListener("blur", handleWindowBlur);
  window.addEventListener("keydown", handleKeyDown, true);
  if (captureElement && captured) {
    captureElement.addEventListener("lostpointercapture", handleLostPointerCapture);
  }

  return {
    dispose: () => {
      if (active) cancelSession("dispose");
    },
    isActive: () => active,
    hasStarted: () => started,
  };
}

/** 计算 Flexbox 居中舞台中尺寸/原点变化后的反向平移增量，使对侧静止边像素级锁死。 */
export function computeAnchorDriftOffset(params: AnchorDriftParams): { x: number; y: number } {
  const { prevSize, nextSize, shiftX, shiftY, stageZoom, side, symmetricX = false, symmetricY = false } = params;
  const zoom = Number.isFinite(stageZoom) && stageZoom > 0 ? stageZoom : 1;
  const dw = nextSize.width - prevSize.width;
  const dh = nextSize.height - prevSize.height;

  if (side === "vertex") {
    return { x: round2((dw * 0.5 - (shiftX ?? 0)) * zoom), y: round2((dh * 0.5 - (shiftY ?? 0)) * zoom) };
  }
  if (side === "left" || side === "right") {
    if (symmetricX) return { x: 0, y: 0 };
    const defaultDir = side === "left" ? -dw * 0.5 : dw * 0.5;
    const x = shiftX !== undefined && shiftX !== 0 ? (dw * 0.5 - shiftX) * zoom : defaultDir * zoom;
    return { x: round2(x), y: 0 };
  }
  if (symmetricY) return { x: 0, y: 0 };
  const defaultDir = side === "top" ? -dh * 0.5 : dh * 0.5;
  const y = shiftY !== undefined && shiftY !== 0 ? (dh * 0.5 - shiftY) * zoom : defaultDir * zoom;
  return { x: 0, y: round2(y) };
}

function orient2d(a: GeometryVertex, b: GeometryVertex, c: GeometryVertex): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onSegment(a: GeometryVertex, b: GeometryVertex, p: GeometryVertex, eps = 1e-6): boolean {
  return (
    p.x >= Math.min(a.x, b.x) - eps &&
    p.x <= Math.max(a.x, b.x) + eps &&
    p.y >= Math.min(a.y, b.y) - eps &&
    p.y <= Math.max(a.y, b.y) + eps
  );
}

/** 检测两条非共端点的 2D 线段是否相交或重叠。 */
export function segmentsIntersect(a1: GeometryVertex, a2: GeometryVertex, b1: GeometryVertex, b2: GeometryVertex): boolean {
  const eps = 1e-6;
  const o1 = orient2d(a1, a2, b1);
  const o2 = orient2d(a1, a2, b2);
  const o3 = orient2d(b1, b2, a1);
  const o4 = orient2d(b1, b2, a2);
  if (((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) && ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))) {
    return true;
  }
  if (Math.abs(o1) <= eps && onSegment(a1, a2, b1, eps)) return true;
  if (Math.abs(o2) <= eps && onSegment(a1, a2, b2, eps)) return true;
  if (Math.abs(o3) <= eps && onSegment(b1, b2, a1, eps)) return true;
  if (Math.abs(o4) <= eps && onSegment(b1, b2, a2, eps)) return true;
  return false;
}

/** 检测闭合多边形或折线是否存在自相交（蝴蝶结 / 折返交叉）。 */
export function hasPolygonSelfIntersection(points: readonly GeometryVertex[], closed = true): boolean {
  const n = points.length;
  const edgeCount = closed ? n : n - 1;
  if (edgeCount < 3) return false;
  for (let i = 0; i < edgeCount; i += 1) {
    const a1 = points[i]!;
    const a2 = points[(i + 1) % n]!;
    for (let j = i + 2; j < edgeCount; j += 1) {
      if (closed && i === 0 && j === edgeCount - 1) continue;
      if (segmentsIntersect(a1, a2, points[j]!, points[(j + 1) % n]!)) return true;
    }
  }
  return false;
}

/** 检测 Pen 模式下从末尾点连向候选点的新线段是否与已有非相邻边相交。 */
export function wouldSegmentSelfIntersect(
  points: readonly GeometryVertex[],
  candidate: GeometryVertex,
  closingToFirst = false,
): boolean {
  const n = points.length;
  if (n < 2) return false;
  const start = points[n - 1]!;
  if (Math.hypot(candidate.x - start.x, candidate.y - start.y) < 1e-4) return false;
  const target = closingToFirst ? points[0]! : candidate;
  for (let i = 0; i < n - 2; i += 1) {
    if (closingToFirst && i === 0) continue;
    if (segmentsIntersect(start, target, points[i]!, points[i + 1]!)) return true;
  }
  return false;
}

export function constrainVertexAngle(raw: GeometryVertex, anchors: readonly GeometryVertex[], step: number): GeometryVertex {
  let best = raw;
  let bestDist = Infinity;
  for (const anchor of anchors) {
    const dx = raw.x - anchor.x;
    const dy = raw.y - anchor.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.05) continue;
    const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
    const cand = { x: snapCoord(anchor.x + Math.cos(angle) * dist, step), y: snapCoord(anchor.y + Math.sin(angle) * dist, step) };
    const err = Math.hypot(cand.x - raw.x, cand.y - raw.y);
    if (err < bestDist) {
      bestDist = err;
      best = cand;
    }
  }
  return best;
}

export function edgeDragCursor(edge: CompiledGeometryEdge): string {
  if (edge.role === "shoulder-left" || edge.role === "shoulder-right" || edge.role === "body-top" || edge.role === "body-bottom") {
    return "ns-resize";
  }
  if (edge.role === "rail-left-outer" || edge.role === "rail-right-outer" || edge.role === "body-left" || edge.role === "body-right") {
    return "ew-resize";
  }
  if (Math.abs(edge.nx) > 0.85) return "ew-resize";
  if (Math.abs(edge.ny) > 0.85) return "ns-resize";
  return "move";
}

export function findMirroredEdgeIndices(
  edges: readonly CompiledGeometryEdge[],
  active: CompiledGeometryEdge | undefined,
  symmetry: GridSymmetryMode,
  width: number,
  height: number,
  tol: number,
): ReadonlySet<number> {
  const result = new Set<number>();
  if (!active || symmetry === "none") return result;
  const targets: Array<{ x: number; y: number }> = [];
  if (symmetry === "horizontal" || symmetry === "both") targets.push({ x: width - active.mx, y: active.my });
  if (symmetry === "vertical" || symmetry === "both") targets.push({ x: active.mx, y: height - active.my });
  if (symmetry === "both") targets.push({ x: width - active.mx, y: height - active.my });
  for (const t of targets) {
    for (const e of edges) {
      if (e.index !== active.index && Math.hypot(e.mx - t.x, e.my - t.y) <= tol) result.add(e.index);
    }
  }
  return result;
}

export function measurePolyPxSize(verts: readonly GeometryVertex[], cellSize: number): { width: number; height: number } {
  if (verts.length === 0) return { width: 0, height: 0 };
  return {
    width: Math.round(Math.max(...verts.map((v) => v.x)) * cellSize),
    height: Math.round(Math.max(...verts.map((v) => v.y)) * cellSize),
  };
}

export function estimatePolyShift(
  prevVerts: readonly GeometryVertex[],
  nextVerts: readonly GeometryVertex[],
  movedIndices: ReadonlySet<number>,
  cellSize: number,
  symX: boolean,
  symY: boolean,
  dw: number,
  dh: number,
): { shiftX: number; shiftY: number } {
  if (prevVerts.length === nextVerts.length) {
    for (let i = 0; i < prevVerts.length; i += 1) {
      if (!movedIndices.has(i)) {
        return { shiftX: (nextVerts[i]!.x - prevVerts[i]!.x) * cellSize, shiftY: (nextVerts[i]!.y - prevVerts[i]!.y) * cellSize };
      }
    }
  }
  return { shiftX: symX ? dw * 0.5 : 0, shiftY: symY ? dh * 0.5 : 0 };
}

export function computeWeldedOuterEdges(edges: readonly CompiledGeometryEdge[]): CompiledGeometryEdge[] {
  const hasLeftRail = edges.some((e) => e.role === "rail-left-outer");
  const hasRightRail = edges.some((e) => e.role === "rail-right-outer");
  return edges.filter(
    (e) =>
      e.role === "body-top" ||
      e.role === "body-bottom" ||
      (hasLeftRail ? e.role === "rail-left-outer" : e.role === "body-left") ||
      (hasRightRail ? e.role === "rail-right-outer" : e.role === "body-right"),
  );
}

export function computeShoulderHandles(compiled: CompiledNodeGeometry): WeldedShoulderHandle[] {
  const body = compiled.weldedBody;
  const handles: WeldedShoulderHandle[] = [];
  const leftRail = compiled.rails?.find((r) => r.side === "left");
  const rightRail = compiled.rails?.find((r) => r.side === "right");
  const drop = body?.shoulderDrop ?? 0;
  const collapsed = drop < 8;
  if (leftRail && leftRail.width > 0) {
    handles.push({ side: "left", x1: leftRail.x, x2: leftRail.x + leftRail.width, y: leftRail.y, collapsed });
  } else if (body && body.leftRailWidth > 0) {
    handles.push({ side: "left", x1: 0, x2: body.leftRailWidth, y: drop, collapsed });
  }
  if (rightRail && rightRail.width > 0) {
    handles.push({ side: "right", x1: rightRail.x, x2: rightRail.x + rightRail.width, y: rightRail.y, collapsed });
  } else if (body && body.rightRailWidth > 0) {
    handles.push({ side: "right", x1: compiled.width - body.rightRailWidth, x2: compiled.width, y: drop, collapsed });
  }
  return handles;
}

export function computeWeldedEdgeStep(params: {
  sourceGeo: NodeGeometryBlueprint;
  edgeRole: CompiledGeometryEdge["role"];
  dx: number;
  dy: number;
  stepPx: number;
  leftRailWidth: number;
  rightRailWidth: number;
}): {
  nextRail: Required<NodeRailConfig>;
  badgeText: string;
  driftSide: "left" | "right" | "top" | "bottom";
  nextSize: { width: number; height: number };
  symH: boolean;
  symV: boolean;
} {
  const { sourceGeo, edgeRole, dx, dy, stepPx, leftRailWidth, rightRailWidth } = params;
  const baseRail = normalizeRailConfig(sourceGeo.rail);
  const snapPx = (v: number) => Math.round(v / stepPx) * stepPx;
  const symH = sourceGeo.symmetry === "horizontal" || sourceGeo.symmetry === "both";
  const symV = sourceGeo.symmetry === "vertical" || sourceGeo.symmetry === "both";
  const fH = symH ? 2 : 1;
  const fV = symV ? 2 : 1;

  let nextRail = { ...baseRail };
  let badgeText = "";
  let driftSide: "left" | "right" | "top" | "bottom" = "right";
  if (edgeRole === "rail-left-outer" || edgeRole === "body-left") {
    const nextW = Math.max(168, Math.min(560, snapPx(baseRail.bodyWidth - dx * fH)));
    nextRail = { ...baseRail, bodyWidth: nextW };
    badgeText = `${nextW} px`;
    driftSide = "left";
  } else if (edgeRole === "rail-right-outer" || edgeRole === "body-right") {
    const nextW = Math.max(168, Math.min(560, snapPx(baseRail.bodyWidth + dx * fH)));
    nextRail = { ...baseRail, bodyWidth: nextW };
    badgeText = `${nextW} px`;
    driftSide = "right";
  } else if (edgeRole === "body-top") {
    const nextH = Math.max(112, Math.min(560, snapPx(baseRail.bodyHeight - dy * fV)));
    nextRail = { ...baseRail, bodyHeight: nextH };
    badgeText = `${nextH} px`;
    driftSide = "top";
  } else {
    const nextH = Math.max(112, Math.min(560, snapPx(baseRail.bodyHeight + dy * fV)));
    nextRail = { ...baseRail, bodyHeight: nextH };
    badgeText = `${nextH} px`;
    driftSide = "bottom";
  }
  return {
    nextRail,
    badgeText,
    driftSide,
    nextSize: { width: leftRailWidth + nextRail.bodyWidth + rightRailWidth, height: nextRail.bodyHeight },
    symH,
    symV,
  };
}

export interface EdgeGhostDot {
  readonly edgeIndex: number;
  readonly x: number;
  readonly y: number;
  readonly mirrors: ReadonlyArray<{ x: number; y: number }>;
}

export function computeFreeformEdgeGhost(
  edge: CompiledGeometryEdge,
  localPxX: number,
  localPxY: number,
  compiled: CompiledNodeGeometry,
  symmetry: GridSymmetryMode,
  snapStep: number,
): EdgeGhostDot | null {
  const dx = edge.bx - edge.ax;
  const dy = edge.by - edge.ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1) return null;
  const t = Math.max(0.12, Math.min(0.88, ((localPxX - edge.ax) * dx + (localPxY - edge.ay) * dy) / lenSq));
  const cs = compiled.cellSize;
  const x = snapCoord((edge.ax + t * dx) / cs, snapStep) * cs;
  const y = snapCoord((edge.ay + t * dy) / cs, snapStep) * cs;
  const mirrors: Array<{ x: number; y: number }> = [];
  if ((symmetry === "horizontal" || symmetry === "both") && Math.abs(compiled.width - x * 2) > 8) {
    mirrors.push({ x: compiled.width - x, y });
  }
  if ((symmetry === "vertical" || symmetry === "both") && Math.abs(compiled.height - y * 2) > 8) {
    mirrors.push({ x, y: compiled.height - y });
  }
  return { edgeIndex: edge.index, x, y, mirrors };
}

export type PolyDragStepResult =
  | { readonly invalid: true }
  | {
      readonly invalid: false;
      readonly nextVerts: GeometryVertex[];
      readonly nextSize: { width: number; height: number };
      readonly drift: { x: number; y: number };
    };

export function evaluatePolyDragStep(params: {
  prevVerts: readonly GeometryVertex[];
  prevSize: { width: number; height: number };
  nextGeo: NodeGeometryBlueprint;
  movedIndices: ReadonlySet<number>;
  cellSize: number;
  stageZoom: number;
}): PolyDragStepResult {
  const nextVerts = params.nextGeo.vertices ?? [];
  if (hasPolygonSelfIntersection(nextVerts, true)) return { invalid: true };
  const nextSize = measurePolyPxSize(nextVerts, params.cellSize);
  const sym = params.nextGeo.symmetry ?? "none";
  const { shiftX, shiftY } = estimatePolyShift(
    params.prevVerts,
    nextVerts,
    params.movedIndices,
    params.cellSize,
    sym === "horizontal" || sym === "both",
    sym === "vertical" || sym === "both",
    nextSize.width - params.prevSize.width,
    nextSize.height - params.prevSize.height,
  );
  const drift = computeAnchorDriftOffset({
    prevSize: params.prevSize,
    nextSize,
    shiftX,
    shiftY,
    stageZoom: params.stageZoom,
    side: "vertex",
  });
  return { invalid: false, nextVerts, nextSize, drift };
}

export function resolveLiveBadgePosition(
  target: LiveBadgeTarget,
  compiled: CompiledNodeGeometry,
  shoulders: readonly WeldedShoulderHandle[],
  cornerRadius: number,
  invZoom: number,
): { x: number; y: number } {
  const pad = 20 * invZoom;
  if (target.kind === "edge") {
    const edge = compiled.edges[target.index];
    return edge ? { x: edge.mx + edge.nx * pad, y: edge.my + edge.ny * pad } : { x: compiled.width / 2, y: -pad };
  }
  if (target.kind === "vertex") {
    const v = compiled.vertices[target.index];
    if (!v) return { x: compiled.width / 2, y: -pad };
    const dx = v.x - compiled.width / 2;
    const dy = v.y - compiled.height / 2;
    const len = Math.hypot(dx, dy) || 1;
    return { x: v.x + (dx / len) * pad, y: v.y + (dy / len) * pad };
  }
  if (target.kind === "shoulder") {
    const sh = shoulders.find((s) => s.side === target.side);
    return sh ? { x: (sh.x1 + sh.x2) / 2, y: sh.y - pad } : { x: compiled.width / 2, y: -pad };
  }
  const bx = compiled.weldedBody?.x ?? 0;
  const by = compiled.weldedBody?.y ?? 0;
  const inset = 10 + Math.max(0, Math.min(20, cornerRadius)) * 0.7;
  return { x: bx + inset + 14 * invZoom, y: by + inset - 14 * invZoom };
}
