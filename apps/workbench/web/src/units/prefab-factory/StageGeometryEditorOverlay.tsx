/**
 * Prefab Factory 2.0 · 中央舞台直操几何雕刻层：
 * - 焊接 / 桥接翼轨态（`mode === "welded"`）：隐藏破坏性多边形顶点圆，提供 4 条全长外边微把手推拉带、
 *   居中菱形肩部台阶把手（支持 `shoulderDrop === 0` 拉回）与 Figma 风格内角圆角拖拽点；
 * - 自由多边形 / 方格态：悬停渐显（`.is-hover-reveal`）+ 缩放补偿把手、单击选中 + Delete/右键删点
 *   （`Alt` 纯粹用于 0.25 细网格吸附）、`Shift` 0°/45°/90° 锁角、边悬停加点幽灵与对称镜像高亮、
 *   防蝴蝶结自交碰撞钳位；
 * - 全模式接入 `createCapturedDragSession`（4px 防误触、光标锁、Escape 事务回滚）、Anchor-Lock 抗漂移
 *   与实时跟随最新 `compiledGeometry` 坐标的外部 CAD 尺寸浮标。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { GeometryVertex, NodeGeometryBlueprint, Prefab } from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import {
  blueprintToPolygon,
  insertVertexOnEdge,
  moveEdgeWithSymmetry,
  moveVertexWithSymmetry,
  normalizeRailConfig,
  removeVertexFromPolygon,
  type CompiledGeometryEdge,
  type CompiledNodeGeometry,
} from "../node/geometry/index.ts";
import { isEditableTarget } from "./MiniFlowDropCanvas.tsx";
import { FullStagePenOverlay, type FullStagePenOverlayProps } from "./FullStagePenOverlay.tsx";
import {
  clampShoulderDropSafe,
  computeAnchorDriftOffset,
  computeFreeformEdgeGhost,
  computeShoulderHandles,
  computeWeldedEdgeStep,
  computeWeldedOuterEdges,
  constrainVertexAngle,
  createCapturedDragSession,
  edgeDragCursor,
  evaluatePolyDragStep,
  findMirroredEdgeIndices,
  hasPolygonSelfIntersection,
  isStageSpacePanning,
  measurePolyPxSize,
  resolveLiveBadgePosition,
  snapCoord,
  type CapturedDragHandle,
  type EdgeGhostDot,
  type LiveBadgeTarget,
} from "./stage-drag-capture.ts";

export { FullStagePenOverlay, type FullStagePenOverlayProps };
export type StageGeometryTool = "interact" | "select" | "pen";

export interface StageGeometryEditorOverlayProps {
  readonly locale: LocaleId;
  readonly tool: StageGeometryTool;
  readonly geometry: NodeGeometryBlueprint;
  readonly compiledGeometry: CompiledNodeGeometry;
  readonly stageZoom: number;
  readonly snapStep: 0.5 | 1;
  readonly idSuffix?: string;
  readonly spacePanning?: boolean;
  readonly cornerRadius?: number;
  readonly hoveredStagePart?: string | null;
  readonly onHoverStagePart?: (part: string | null) => void;
  readonly onEnsureEditable: () => Prefab;
  readonly onCommitGeometry: (next: NodeGeometryBlueprint, baseDraft?: Prefab) => void;
  readonly onBeginDragTx?: (label?: string) => Prefab | void;
  readonly onUpdateDragTx?: (next: NodeGeometryBlueprint, baseDraft?: Prefab) => void;
  readonly onCommitDragTx?: (next?: NodeGeometryBlueprint, baseDraft?: Prefab) => void;
  readonly onAbortDragTx?: () => void;
  readonly onAnchorDriftChange?: (delta: { x: number; y: number }) => void;
  readonly onCommitCornerRadius?: (nextRadius: number, baseDraft?: Prefab) => void;
  readonly onConvertToFreeform?: () => void;
  readonly onFinishPenTool: () => void;
  readonly onCancelPenTool: () => void;
  readonly onNotify?: (msg: string, tone?: "info" | "success" | "warn") => void;
}

interface LiveDragBadge {
  readonly target: LiveBadgeTarget;
  readonly text: string;
  readonly invalid?: boolean;
}

interface PolyTracker {
  prevVerts: GeometryVertex[];
  prevSize: { width: number; height: number };
  totalDrift: { x: number; y: number };
  lastValidGeo: NodeGeometryBlueprint | null;
}

export function StageGeometryEditorOverlay(props: StageGeometryEditorOverlayProps) {
  const { locale, tool, geometry, compiledGeometry, stageZoom, snapStep, idSuffix = "", spacePanning = false, cornerRadius, hoveredStagePart, onHoverStagePart } = props;
  const cellSize = compiledGeometry.cellSize;
  const isWelded = geometry.mode === "welded" || Boolean(geometry.rail?.enabled);
  const invZoom = 1 / Math.max(0.5, Math.min(2.2, stageZoom));
  const activeDragRef = useRef<CapturedDragHandle | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  const [dragBadge, setDragBadge] = useState<LiveDragBadge | null>(null);
  const [preDragGhostPath, setPreDragGhostPath] = useState<string | null>(null);
  const [collisionFlash, setCollisionFlash] = useState(false);
  const [draggingVertexIdx, setDraggingVertexIdx] = useState<number | null>(null);
  const [draggingEdgeIdx, setDraggingEdgeIdx] = useState<number | null>(null);
  const [draggingShoulder, setDraggingShoulder] = useState<"left" | "right" | null>(null);
  const [draggingRadius, setDraggingRadius] = useState(false);
  const [selectedVertexIdx, setSelectedVertexIdx] = useState<number | null>(null);
  const [hoveredEdgeIdx, setHoveredEdgeIdx] = useState<number | null>(null);
  const [edgeGhost, setEdgeGhost] = useState<EdgeGhostDot | null>(null);

  useEffect(() => () => activeDragRef.current?.dispose(), []);
  useEffect(() => { if (isWelded) setSelectedVertexIdx(null); }, [isWelded]);

  const clearDragUi = useCallback(() => {
    setDraggingVertexIdx(null);
    setDraggingEdgeIdx(null);
    setDraggingShoulder(null);
    setDraggingRadius(false);
    setDragBadge(null);
    setPreDragGhostPath(null);
    setCollisionFlash(false);
  }, []);

  const emitUpdate = useCallback((next: NodeGeometryBlueprint, draft?: Prefab) => {
    const p = propsRef.current;
    if (p.onUpdateDragTx) p.onUpdateDragTx(next, draft);
    else p.onCommitGeometry(next, draft);
  }, []);

  const beginTx = useCallback((label: string): Prefab => propsRef.current.onBeginDragTx?.(label) ?? propsRef.current.onEnsureEditable(), []);

  const deleteVertexAt = useCallback((vertexIndex: number) => {
    const p = propsRef.current;
    const editable = p.onEnsureEditable();
    const basePoly = blueprintToPolygon(editable.presentation?.geometry ?? p.geometry);
    if ((basePoly.vertices?.length ?? 0) <= 3) {
      p.onNotify?.(pickLocale(p.locale, "多边形至少需要保留 3 个顶点", "A polygon needs at least 3 vertices"), "info");
      return;
    }
    const next = removeVertexFromPolygon(basePoly, vertexIndex);
    if (hasPolygonSelfIntersection(next.vertices ?? [], true)) {
      p.onNotify?.(pickLocale(p.locale, "删除该顶点会导致轮廓交叉，已拦截", "Removing this vertex would self-intersect"), "warn");
      return;
    }
    p.onCommitGeometry(next, editable);
    setSelectedVertexIdx(null);
  }, []);

  useEffect(() => {
    if (tool !== "select" || isWelded || selectedVertexIdx === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
      if (e.key === "Escape") { setSelectedVertexIdx(null); return; }
      if ((e.key === "Delete" || e.key === "Backspace") && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        deleteVertexAt(selectedVertexIdx);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [deleteVertexAt, isWelded, selectedVertexIdx, tool]);

  const applyPolyMove = useCallback(
    (tracker: PolyTracker, nextGeo: NodeGeometryBlueprint, moved: ReadonlySet<number>, target: LiveBadgeTarget, badgeText: string, draft: Prefab | undefined) => {
      const p = propsRef.current;
      const step = evaluatePolyDragStep({
        prevVerts: tracker.prevVerts,
        prevSize: tracker.prevSize,
        nextGeo,
        movedIndices: moved,
        cellSize: p.compiledGeometry.cellSize,
        stageZoom: p.stageZoom,
      });
      if (step.invalid) {
        setCollisionFlash(true);
        setDragBadge({ target, text: pickLocale(p.locale, "轮廓交叉", "Overlap"), invalid: true });
        return;
      }
      setCollisionFlash(false);
      if (step.drift.x !== 0 || step.drift.y !== 0) {
        tracker.totalDrift = { x: tracker.totalDrift.x + step.drift.x, y: tracker.totalDrift.y + step.drift.y };
        p.onAnchorDriftChange?.(step.drift);
      }
      tracker.prevVerts = step.nextVerts;
      tracker.prevSize = step.nextSize;
      tracker.lastValidGeo = nextGeo;
      setDragBadge({ target, text: badgeText });
      emitUpdate(nextGeo, draft);
    },
    [emitUpdate],
  );

  const startVertexDrag = useCallback(
    (params: { captureElement: Element | null; pointerId: number; vertexIndex: number; startClientX: number; startClientY: number; thresholdPx: number; preInserted?: { editable: Prefab; basePoly: NodeGeometryBlueprint } }) => {
      const p = propsRef.current;
      const cs = p.compiledGeometry.cellSize;
      let editableDraft = params.preInserted?.editable;
      let basePoly: NodeGeometryBlueprint | null = params.preInserted?.basePoly ?? null;
      const tracker: PolyTracker = {
        prevVerts: params.preInserted?.basePoly.vertices ? [...params.preInserted.basePoly.vertices] : [],
        prevSize: { width: p.compiledGeometry.width, height: p.compiledGeometry.height },
        totalDrift: { x: 0, y: 0 },
        lastValidGeo: params.preInserted?.basePoly ?? null,
      };
      const initState = () => {
        if (!editableDraft) editableDraft = beginTx("vertex-drag");
        if (!basePoly) {
          basePoly = blueprintToPolygon(editableDraft.presentation?.geometry ?? propsRef.current.geometry);
          tracker.lastValidGeo = basePoly;
          tracker.prevVerts = [...(basePoly.vertices ?? [])];
          tracker.prevSize = measurePolyPxSize(tracker.prevVerts, cs);
        }
        setDraggingVertexIdx(params.vertexIndex);
        setSelectedVertexIdx(params.vertexIndex);
        setPreDragGhostPath(propsRef.current.compiledGeometry.outlinePath);
        const orig = basePoly.vertices?.[params.vertexIndex];
        if (orig) setDragBadge({ target: { kind: "vertex", index: params.vertexIndex }, text: `(${orig.x}, ${orig.y})` });
      };
      if (params.preInserted) initState();

      activeDragRef.current?.dispose();
      activeDragRef.current = createCapturedDragSession({
        captureElement: params.captureElement,
        pointerId: params.pointerId,
        startX: params.startClientX,
        startY: params.startClientY,
        cursor: "move",
        thresholdPx: params.thresholdPx,
        onBeginDrag: () => { if (!params.preInserted) initState(); },
        onMove: (ev, dx, dy) => {
          const origVerts = basePoly?.vertices ?? [];
          const orig = origVerts[params.vertexIndex];
          if (!basePoly || !orig) return;
          const cur = propsRef.current;
          const step = ev.altKey ? 0.25 : cur.snapStep;
          let pt: GeometryVertex = { x: snapCoord(orig.x + dx / (cur.stageZoom * cs), step), y: snapCoord(orig.y + dy / (cur.stageZoom * cs), step) };
          if (ev.shiftKey && origVerts.length >= 3) {
            const n = origVerts.length;
            pt = constrainVertexAngle(pt, [origVerts[(params.vertexIndex - 1 + n) % n]!, origVerts[(params.vertexIndex + 1) % n]!], step);
          }
          const nextGeo = moveVertexWithSymmetry(basePoly, params.vertexIndex, pt.x, pt.y, step);
          applyPolyMove(tracker, nextGeo, new Set([params.vertexIndex]), { kind: "vertex", index: params.vertexIndex }, `(${pt.x}, ${pt.y})`, editableDraft);
        },
        onCommit: (_ev, moved) => {
          clearDragUi();
          if (moved || params.preInserted) propsRef.current.onCommitDragTx?.(tracker.lastValidGeo ?? undefined, editableDraft);
          else setSelectedVertexIdx(params.vertexIndex);
        },
        onCancel: (_reason, started) => {
          clearDragUi();
          if (tracker.totalDrift.x !== 0 || tracker.totalDrift.y !== 0) propsRef.current.onAnchorDriftChange?.({ x: -tracker.totalDrift.x, y: -tracker.totalDrift.y });
          if (started || params.preInserted) {
            if (propsRef.current.onAbortDragTx) propsRef.current.onAbortDragTx();
            else if (basePoly && editableDraft) propsRef.current.onCommitGeometry(basePoly, editableDraft);
          }
        },
      });
    },
    [applyPolyMove, beginTx, clearDragUi],
  );

  const handleShoulderPointerDown = useCallback(
    (side: "left" | "right", e: ReactPointerEvent<SVGGElement>) => {
      if (e.button !== 0 || isStageSpacePanning(e.currentTarget, propsRef.current.spacePanning)) return;
      e.preventDefault();
      e.stopPropagation();
      let editableDraft: Prefab | undefined;
      let sourceGeo = propsRef.current.geometry;
      let baseRail = normalizeRailConfig(sourceGeo.rail);
      let lastGeo: NodeGeometryBlueprint | undefined;

      activeDragRef.current?.dispose();
      activeDragRef.current = createCapturedDragSession({
        captureElement: e.currentTarget,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        cursor: "ns-resize",
        thresholdPx: 4,
        onBeginDrag: () => {
          editableDraft = beginTx("shoulder-drag");
          sourceGeo = editableDraft.presentation?.geometry ?? propsRef.current.geometry;
          baseRail = normalizeRailConfig(sourceGeo.rail);
          setDraggingShoulder(side);
          setPreDragGhostPath(propsRef.current.compiledGeometry.outlinePath);
          setDragBadge({ target: { kind: "shoulder", side }, text: pickLocale(propsRef.current.locale, `肩部 ${baseRail.shoulderDrop}px`, `Shoulder ${baseRail.shoulderDrop}px`) });
        },
        onMove: (ev, _dx, dy) => {
          const cur = propsRef.current;
          const stepPx = ev.altKey ? 1 : cur.snapStep === 1 ? 14 : 7;
          const nextDrop = clampShoulderDropSafe(Math.round((baseRail.shoulderDrop + dy / cur.stageZoom) / stepPx) * stepPx, baseRail.bodyHeight);
          lastGeo = { ...sourceGeo, mode: "welded", rail: { ...baseRail, shoulderDrop: nextDrop } };
          setDragBadge({ target: { kind: "shoulder", side }, text: pickLocale(cur.locale, `肩部 ${nextDrop}px`, `Shoulder ${nextDrop}px`) });
          emitUpdate(lastGeo, editableDraft);
        },
        onCommit: (_ev, moved) => { clearDragUi(); if (moved) propsRef.current.onCommitDragTx?.(lastGeo, editableDraft); },
        onCancel: (_reason, started) => {
          clearDragUi();
          if (started) {
            if (propsRef.current.onAbortDragTx) propsRef.current.onAbortDragTx();
            else if (editableDraft) propsRef.current.onCommitGeometry(sourceGeo, editableDraft);
          }
        },
      });
    },
    [beginTx, clearDragUi, emitUpdate],
  );

  const handleCornerRadiusPointerDown = useCallback(
    (e: ReactPointerEvent<SVGGElement>) => {
      const p = propsRef.current;
      if (!p.onCommitCornerRadius || e.button !== 0 || isStageSpacePanning(e.currentTarget, p.spacePanning)) return;
      e.preventDefault();
      e.stopPropagation();
      const startR = Math.max(0, Math.min(20, Math.round(p.cornerRadius ?? p.geometry.cornerRadius ?? 10)));
      let editableDraft: Prefab | undefined;
      let lastR = startR;

      activeDragRef.current?.dispose();
      activeDragRef.current = createCapturedDragSession({
        captureElement: e.currentTarget,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        cursor: "nwse-resize",
        thresholdPx: 4,
        onBeginDrag: () => { editableDraft = beginTx("corner-radius-drag"); setDraggingRadius(true); setDragBadge({ target: { kind: "radius" }, text: `R ${startR}px` }); },
        onMove: (_ev, dx, dy) => {
          lastR = Math.max(0, Math.min(20, Math.round(startR + ((dx + dy) * 0.5) / propsRef.current.stageZoom)));
          setDragBadge({ target: { kind: "radius" }, text: `R ${lastR}px` });
          propsRef.current.onCommitCornerRadius?.(lastR, editableDraft);
        },
        onCommit: (_ev, moved) => { clearDragUi(); if (moved) propsRef.current.onCommitDragTx?.(undefined, editableDraft); },
        onCancel: (_reason, started) => {
          clearDragUi();
          if (started) {
            if (propsRef.current.onAbortDragTx) propsRef.current.onAbortDragTx();
            else if (lastR !== startR) propsRef.current.onCommitCornerRadius?.(startR, editableDraft);
          }
        },
      });
    },
    [beginTx, clearDragUi],
  );

  const handleEdgePointerDown = useCallback(
    (edge: CompiledGeometryEdge, e: ReactPointerEvent<SVGGElement>) => {
      const p = propsRef.current;
      if (e.button !== 0 || isStageSpacePanning(e.currentTarget, p.spacePanning)) return;
      e.preventDefault();
      e.stopPropagation();
      if (edge.role === "shoulder-left" || edge.role === "shoulder-right") {
        handleShoulderPointerDown(edge.role === "shoulder-left" ? "left" : "right", e);
        return;
      }
      const cs = p.compiledGeometry.cellSize;
      const leftRailW = p.compiledGeometry.weldedBody?.leftRailWidth ?? 0;
      const rightRailW = p.compiledGeometry.weldedBody?.rightRailWidth ?? 0;
      let editableDraft: Prefab | undefined;
      let sourceGeo = p.geometry;
      let basePoly: NodeGeometryBlueprint | null = null;
      const tracker: PolyTracker = {
        prevVerts: [],
        prevSize: { width: p.compiledGeometry.width, height: p.compiledGeometry.height },
        totalDrift: { x: 0, y: 0 },
        lastValidGeo: null,
      };

      activeDragRef.current?.dispose();
      activeDragRef.current = createCapturedDragSession({
        captureElement: e.currentTarget,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        cursor: edgeDragCursor(edge),
        thresholdPx: 4,
        onBeginDrag: () => {
          editableDraft = beginTx("edge-drag");
          sourceGeo = editableDraft.presentation?.geometry ?? propsRef.current.geometry;
          setDraggingEdgeIdx(edge.index);
          setPreDragGhostPath(propsRef.current.compiledGeometry.outlinePath);
          if (sourceGeo.mode === "welded" || sourceGeo.rail?.enabled) {
            const rail = normalizeRailConfig(sourceGeo.rail);
            tracker.prevSize = { width: leftRailW + rail.bodyWidth + rightRailW, height: rail.bodyHeight };
            tracker.lastValidGeo = sourceGeo;
          } else {
            basePoly = blueprintToPolygon(sourceGeo);
            tracker.lastValidGeo = basePoly;
            tracker.prevVerts = [...(basePoly.vertices ?? [])];
            tracker.prevSize = measurePolyPxSize(tracker.prevVerts, cs);
          }
        },
        onMove: (ev, dxPx, dyPx) => {
          const cur = propsRef.current;
          if (sourceGeo.mode === "welded" || sourceGeo.rail?.enabled) {
            const step = computeWeldedEdgeStep({ sourceGeo, edgeRole: edge.role, dx: dxPx / cur.stageZoom, dy: dyPx / cur.stageZoom, stepPx: ev.altKey ? 1 : cur.snapStep === 1 ? 14 : 7, leftRailWidth: leftRailW, rightRailWidth: rightRailW });
            const drift = computeAnchorDriftOffset({ prevSize: tracker.prevSize, nextSize: step.nextSize, stageZoom: cur.stageZoom, side: step.driftSide, symmetricX: step.symH, symmetricY: step.symV });
            if (drift.x !== 0 || drift.y !== 0) {
              tracker.totalDrift = { x: tracker.totalDrift.x + drift.x, y: tracker.totalDrift.y + drift.y };
              cur.onAnchorDriftChange?.(drift);
            }
            tracker.prevSize = step.nextSize;
            tracker.lastValidGeo = { ...sourceGeo, mode: "welded", rail: step.nextRail };
            setDragBadge({ target: { kind: "edge", index: edge.index }, text: step.badgeText });
            emitUpdate(tracker.lastValidGeo, editableDraft);
            return;
          }
          if (!basePoly) return;
          const nextGeo = moveEdgeWithSymmetry(basePoly, edge.index, dxPx / (cur.stageZoom * cs), dyPx / (cur.stageZoom * cs), ev.altKey ? 0.25 : cur.snapStep);
          const nextSize = measurePolyPxSize(nextGeo.vertices ?? [], cs);
          const n = Math.max(1, tracker.prevVerts.length);
          applyPolyMove(tracker, nextGeo, new Set([edge.index, (edge.index + 1) % n]), { kind: "edge", index: edge.index }, `${nextSize.width}×${nextSize.height}`, editableDraft);
        },
        onCommit: (_ev, moved) => { clearDragUi(); if (moved) propsRef.current.onCommitDragTx?.(tracker.lastValidGeo ?? undefined, editableDraft); },
        onCancel: (_reason, started) => {
          clearDragUi();
          if (tracker.totalDrift.x !== 0 || tracker.totalDrift.y !== 0) propsRef.current.onAnchorDriftChange?.({ x: -tracker.totalDrift.x, y: -tracker.totalDrift.y });
          if (started) {
            if (propsRef.current.onAbortDragTx) propsRef.current.onAbortDragTx();
            else if (editableDraft) propsRef.current.onCommitGeometry(sourceGeo, editableDraft);
          }
        },
      });
    },
    [applyPolyMove, beginTx, clearDragUi, emitUpdate, handleShoulderPointerDown],
  );

  const handleEdgeDoubleClick = useCallback((edge: CompiledGeometryEdge, e: ReactMouseEvent<SVGGElement>) => {
    const p = propsRef.current;
    if (p.geometry.mode === "welded" || p.geometry.rail?.enabled) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = e.currentTarget.ownerSVGElement?.getBoundingClientRect();
    const lx = rect && rect.width > 0 ? ((e.clientX - rect.left) / rect.width) * p.compiledGeometry.width : edge.mx;
    const ly = rect && rect.height > 0 ? ((e.clientY - rect.top) / rect.height) * p.compiledGeometry.height : edge.my;
    const editable = p.onEnsureEditable();
    const { blueprint, insertedIndex } = insertVertexOnEdge(editable.presentation?.geometry ?? p.geometry, edge.index, lx / p.compiledGeometry.cellSize, ly / p.compiledGeometry.cellSize, p.snapStep);
    if (insertedIndex < 0) return;
    p.onCommitGeometry(blueprint, editable);
    setSelectedVertexIdx(insertedIndex);
    p.onNotify?.(pickLocale(p.locale, "已在该边插入新顶点", "Inserted vertex on edge"), "info");
  }, []);

  const handleEdgeMidpointPointerDown = useCallback(
    (edgeIndex: number, mx: number, my: number, e: ReactPointerEvent<SVGGElement>) => {
      const p = propsRef.current;
      if (e.button !== 0 || isStageSpacePanning(e.currentTarget, p.spacePanning)) return;
      e.preventDefault();
      e.stopPropagation();
      const editable = beginTx("edge-midpoint-split");
      const { blueprint, insertedIndex } = insertVertexOnEdge(editable.presentation?.geometry ?? p.geometry, edgeIndex, mx / p.compiledGeometry.cellSize, my / p.compiledGeometry.cellSize, p.snapStep);
      if (insertedIndex < 0) return;
      emitUpdate(blueprint, editable);
      startVertexDrag({ captureElement: e.currentTarget, pointerId: e.pointerId, vertexIndex: insertedIndex, startClientX: e.clientX, startClientY: e.clientY, thresholdPx: 0, preInserted: { editable, basePoly: blueprint } });
    },
    [beginTx, emitUpdate, startVertexDrag],
  );

  const handleFreeformEdgeMove = useCallback(
    (edge: CompiledGeometryEdge, e: ReactPointerEvent<SVGGElement>) => {
      if (draggingEdgeIdx !== null || draggingVertexIdx !== null) return;
      const p = propsRef.current;
      const rect = e.currentTarget.ownerSVGElement?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const px = ((e.clientX - rect.left) / rect.width) * p.compiledGeometry.width;
      const py = ((e.clientY - rect.top) / rect.height) * p.compiledGeometry.height;
      setEdgeGhost(computeFreeformEdgeGhost(edge, px, py, p.compiledGeometry, p.geometry.symmetry ?? "none", p.snapStep));
    },
    [draggingEdgeIdx, draggingVertexIdx],
  );

  const weldedOuterEdges = useMemo(() => (isWelded ? computeWeldedOuterEdges(compiledGeometry.edges) : []), [compiledGeometry.edges, isWelded]);
  const shoulderHandles = useMemo(() => (isWelded ? computeShoulderHandles(compiledGeometry) : []), [compiledGeometry, isWelded]);
  const activeSymEdge = draggingEdgeIdx !== null ? compiledGeometry.edges[draggingEdgeIdx] : hoveredEdgeIdx !== null ? compiledGeometry.edges[hoveredEdgeIdx] : undefined;
  const mirroredEdgeIndices = useMemo(
    () => findMirroredEdgeIndices(compiledGeometry.edges, activeSymEdge, geometry.symmetry ?? "none", compiledGeometry.width, compiledGeometry.height, Math.max(14, cellSize * 0.5)),
    [activeSymEdge, cellSize, compiledGeometry.edges, compiledGeometry.height, compiledGeometry.width, geometry.symmetry],
  );
  const activeR = Math.max(0, Math.min(20, cornerRadius ?? geometry.cornerRadius ?? 10));
  const liveBadgePos = useMemo(
    () => (dragBadge ? resolveLiveBadgePosition(dragBadge.target, compiledGeometry, shoulderHandles, activeR, invZoom) : null),
    [activeR, compiledGeometry, dragBadge, invZoom, shoulderHandles],
  );

  if (tool === "interact") return null;

  if (tool === "pen") {
    return (
      <FullStagePenOverlay
        locale={locale}
        geometry={geometry}
        snapStep={snapStep}
        stageZoom={stageZoom}
        originalOutlinePath={compiledGeometry.outlinePath}
        originalSize={{ width: compiledGeometry.width, height: compiledGeometry.height }}
        onEnsureEditable={props.onEnsureEditable}
        onCommitGeometry={props.onCommitGeometry}
        onFinishPenTool={props.onFinishPenTool}
        onCancelPenTool={props.onCancelPenTool}
        onNotify={props.onNotify}
      />
    );
  }

  const showSymAxis =
    (geometry.symmetry ?? "none") !== "none" &&
    (draggingEdgeIdx !== null || draggingVertexIdx !== null || hoveredEdgeIdx !== null || draggingShoulder !== null);
  const radiusX = (compiledGeometry.weldedBody?.x ?? 0) + 10 + activeR * 0.7;
  const radiusY = (compiledGeometry.weldedBody?.y ?? 0) + 10 + activeR * 0.7;

  return (
    <svg
      className={`pf-stage-editor-svg${collisionFlash ? " is-collision" : ""}`}
      data-testid={`pf-stage-editor-svg${idSuffix}`}
      width={compiledGeometry.width}
      height={compiledGeometry.height}
      viewBox={`0 0 ${compiledGeometry.width} ${compiledGeometry.height}`}
    >
      {preDragGhostPath && (
        <path d={preDragGhostPath} fill="none" stroke={collisionFlash ? "var(--danger, var(--red))" : "var(--text-3)"} strokeWidth={1.3 * invZoom} strokeDasharray="4 4" opacity={0.5} pointerEvents="none" />
      )}

      {showSymAxis && (
        <g className="pf-stage-symmetry-guides" pointerEvents="none">
          {(geometry.symmetry === "horizontal" || geometry.symmetry === "both") && (
            <line x1={compiledGeometry.width / 2} y1={-10 * invZoom} x2={compiledGeometry.width / 2} y2={compiledGeometry.height + 10 * invZoom} stroke="var(--accent-solid)" strokeWidth={1.1 * invZoom} strokeDasharray="5 4" opacity={0.62} />
          )}
          {(geometry.symmetry === "vertical" || geometry.symmetry === "both") && (
            <line x1={-10 * invZoom} y1={compiledGeometry.height / 2} x2={compiledGeometry.width + 10 * invZoom} y2={compiledGeometry.height / 2} stroke="var(--accent-solid)" strokeWidth={1.1 * invZoom} strokeDasharray="5 4" opacity={0.62} />
          )}
        </g>
      )}

      {(isWelded ? weldedOuterEdges : compiledGeometry.edges).map((edge) => {
        if (edge.length < 14) return null;
        const isDragging = draggingEdgeIdx === edge.index;
        const isMirrored = mirroredEdgeIndices.has(edge.index);
        const partKey = edge.role ?? `edge:${edge.index}`;
        const isExtHover = hoveredStagePart === partKey || hoveredStagePart === `edge:${edge.index}`;
        const half = 8 * invZoom;
        const ox = edge.nx * half;
        const oy = edge.ny * half;
        const hitPoints = `${edge.ax + ox},${edge.ay + oy} ${edge.bx + ox},${edge.by + oy} ${edge.bx - ox},${edge.by - oy} ${edge.ax - ox},${edge.ay - oy}`;
        const isHoriz = Math.abs(edge.ay - edge.by) < 1;
        const gripW = (isHoriz ? 12 : 2.5) * invZoom;
        const gripH = (isHoriz ? 2.5 : 12) * invZoom;
        return (
          <g
            key={`edge-${edge.index}`}
            className={`pf-edge-drag-group${isDragging ? " is-dragging" : ""}${isMirrored ? " is-mirrored" : ""}${isExtHover ? " is-hover-mirrored" : ""}`}
            data-testid={`pf-stage-edge-${edge.index}${idSuffix}`}
            data-edge-role={edge.role ?? "contour"}
            style={{ cursor: edgeDragCursor(edge) }}
            onPointerEnter={() => { setHoveredEdgeIdx(edge.index); onHoverStagePart?.(partKey); }}
            onPointerMove={!isWelded ? (e) => handleFreeformEdgeMove(edge, e) : undefined}
            onPointerLeave={() => { setHoveredEdgeIdx((c) => (c === edge.index ? null : c)); setEdgeGhost((c) => (c?.edgeIndex === edge.index ? null : c)); onHoverStagePart?.(null); }}
            onPointerDown={(e) => handleEdgePointerDown(edge, e)}
            onDoubleClick={!isWelded ? (e) => handleEdgeDoubleClick(edge, e) : undefined}
          >
            <polygon points={hitPoints} className="pf-edge-drag-hit" />
            <line
              x1={edge.ax}
              y1={edge.ay}
              x2={edge.bx}
              y2={edge.by}
              className="pf-edge-drag-glow"
              style={{
                strokeWidth: 3 * invZoom,
                ...(collisionFlash && isDragging
                  ? { stroke: "var(--danger, var(--red))" }
                  : isMirrored || isExtHover
                    ? { stroke: "var(--accent-solid)", strokeDasharray: isMirrored ? "4 3" : undefined, opacity: 0.7 }
                    : undefined),
              }}
            />
            {isWelded && (
              <rect x={edge.mx - gripW / 2} y={edge.my - gripH / 2} width={gripW} height={gripH} rx={1.25 * invZoom} fill={isDragging || isExtHover ? "var(--accent-solid)" : "var(--text-3)"} opacity={isDragging || isExtHover ? 0.95 : 0.42} pointerEvents="none" />
            )}
          </g>
        );
      })}

      {isWelded &&
        shoulderHandles.map((sh) => {
          const cx = (sh.x1 + sh.x2) / 2;
          const cy = sh.collapsed ? Math.max(2, sh.y) : sh.y;
          const d = 4.6 * invZoom;
          const roleKey = sh.side === "left" ? "shoulder-left" : "shoulder-right";
          const isDragging = draggingShoulder === sh.side;
          const isMirrored = draggingShoulder !== null && draggingShoulder !== sh.side;
          const isHover = hoveredStagePart === roleKey;
          return (
            <g
              key={roleKey}
              className={`pf-edge-drag-group is-shoulder${isDragging ? " is-dragging" : ""}`}
              data-testid={`pf-stage-${roleKey}${idSuffix}`}
              data-edge-role={roleKey}
              data-collapsed-shoulder={sh.collapsed ? "true" : undefined}
              style={{ cursor: "ns-resize" }}
              onPointerEnter={() => onHoverStagePart?.(roleKey)}
              onPointerLeave={() => onHoverStagePart?.(null)}
              onPointerDown={(e) => handleShoulderPointerDown(sh.side, e)}
            >
              <rect x={sh.x1} y={cy - 8 * invZoom} width={Math.max(16, sh.x2 - sh.x1)} height={16 * invZoom} className="pf-edge-drag-hit" />
              <line x1={sh.x1} y1={cy} x2={sh.x2} y2={cy} className="pf-edge-drag-glow" style={{ strokeWidth: 2.5 * invZoom, ...(isDragging || isMirrored || isHover ? { stroke: "var(--green)", opacity: isMirrored ? 0.7 : 1 } : undefined) }} />
              <polygon points={`${cx},${cy - d} ${cx + d},${cy} ${cx},${cy + d} ${cx - d},${cy}`} fill={isDragging || isHover ? "var(--green)" : "var(--surface-1)"} stroke="var(--green)" strokeWidth={1.6 * invZoom} pointerEvents="none" />
            </g>
          );
        })}

      {isWelded && props.onCommitCornerRadius && (
        <g
          className={`pf-corner-radius-handle${draggingRadius ? " is-dragging" : ""}`}
          data-testid={`pf-stage-radius-handle${idSuffix}`}
          style={{ cursor: "nwse-resize", pointerEvents: "all" }}
          onPointerEnter={() => onHoverStagePart?.("corner-radius")}
          onPointerLeave={() => onHoverStagePart?.(null)}
          onPointerDown={handleCornerRadiusPointerDown}
        >
          <circle cx={radiusX} cy={radiusY} r={10 * invZoom} fill="transparent" />
          <circle cx={radiusX} cy={radiusY} r={(draggingRadius ? 5 : 4) * invZoom} fill={draggingRadius || hoveredStagePart === "corner-radius" ? "var(--accent-solid)" : "var(--surface-1)"} stroke="var(--accent-solid)" strokeWidth={1.6 * invZoom} />
        </g>
      )}

      {!isWelded && edgeGhost && (
        <g pointerEvents="none">
          <circle cx={edgeGhost.x} cy={edgeGhost.y} r={4.2 * invZoom} fill="var(--accent-soft)" stroke="var(--accent-solid)" strokeWidth={1.3 * invZoom} strokeDasharray="2 2" opacity={0.72} />
          {edgeGhost.mirrors.map((m, i) => (
            <circle key={`egm-${i}`} cx={m.x} cy={m.y} r={3.8 * invZoom} fill="var(--accent-soft)" stroke="var(--accent-solid)" strokeWidth={1.1 * invZoom} strokeDasharray="2 2" opacity={0.5} />
          ))}
        </g>
      )}

      {!isWelded &&
        compiledGeometry.edges.map((edge) => {
          if (edge.length < 30 || compiledGeometry.sockets.some((s) => !s.dockedTo && Math.hypot(s.x - edge.mx, s.y - edge.my) < 14)) return null;
          const arm = 2.3 * invZoom;
          return (
            <g key={`mid-${edge.index}`} className="pf-edge-mid-handle is-hover-reveal" data-testid={`pf-stage-edge-mid-${edge.index}${idSuffix}`} onPointerDown={(e) => handleEdgeMidpointPointerDown(edge.index, edge.mx, edge.my, e)}>
              <circle cx={edge.mx} cy={edge.my} r={10 * invZoom} className="pf-handle-hit-ring" />
              <circle cx={edge.mx} cy={edge.my} r={4.8 * invZoom} className="pf-edge-mid-dot" style={{ strokeWidth: 1.2 * invZoom }} />
              <path d={`M${edge.mx - arm} ${edge.my} H${edge.mx + arm} M${edge.mx} ${edge.my - arm} V${edge.my + arm}`} className="pf-edge-mid-plus" style={{ strokeWidth: 1.3 * invZoom }} />
            </g>
          );
        })}

      {!isWelded &&
        compiledGeometry.vertices.map((v) => {
          const isDragging = draggingVertexIdx === v.index;
          const isSelected = selectedVertexIdx === v.index;
          return (
            <g
              key={`v-${v.index}`}
              className={`pf-vertex-handle is-hover-reveal${isDragging ? " is-dragging" : ""}${isSelected ? " is-selected" : ""}`}
              data-testid={`pf-stage-vertex-${v.index}${idSuffix}`}
              onPointerEnter={() => onHoverStagePart?.(`vertex:${v.index}`)}
              onPointerLeave={() => onHoverStagePart?.(null)}
              onPointerDown={(e) => {
                if (e.button !== 0 || isStageSpacePanning(e.currentTarget, spacePanning)) return;
                e.preventDefault();
                e.stopPropagation();
                startVertexDrag({ captureElement: e.currentTarget, pointerId: e.pointerId, vertexIndex: v.index, startClientX: e.clientX, startClientY: e.clientY, thresholdPx: 4 });
              }}
              onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); deleteVertexAt(v.index); }}
            >
              <circle cx={v.x} cy={v.y} r={12 * invZoom} className="pf-handle-hit-ring" />
              <circle cx={v.x} cy={v.y} r={(isDragging ? 6.5 : isSelected ? 6 : 5.2) * invZoom} className="pf-vertex-dot" style={{ strokeWidth: 1.8 * invZoom, ...(collisionFlash && isDragging ? { fill: "var(--danger, var(--red))", stroke: "var(--surface-1)" } : undefined) }} />
            </g>
          );
        })}

      {dragBadge && liveBadgePos && (
        <g transform={`translate(${liveBadgePos.x}, ${liveBadgePos.y}) scale(${invZoom})`} pointerEvents="none" data-testid={`pf-stage-cad-badge${idSuffix}`}>
          <rect x={-(Math.max(46, dragBadge.text.length * 6.8 + 12) / 2)} y={-10} width={Math.max(46, dragBadge.text.length * 6.8 + 12)} height={20} rx={6} fill="var(--surface-1)" stroke={dragBadge.invalid ? "var(--danger, var(--red))" : "var(--accent-solid)"} strokeWidth={1.2} />
          <text x={0} y={3.5} textAnchor="middle" fill={dragBadge.invalid ? "var(--danger, var(--red))" : "var(--text-1)"} fontSize={10.5} fontWeight={700} fontFamily="var(--mono, monospace)" style={{ fontVariantNumeric: "tabular-nums" }}>
            {dragBadge.text}
          </text>
        </g>
      )}
    </svg>
  );
}
