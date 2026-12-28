/**
 * Prefab Factory 2.0 · 舞台几何拖拽与端口排布交互 Hook：
 * - 统一使用 `createCapturedDragSession`（4px 防误触、指针捕获、光标锁、Escape 事务回滚、卸载清理）；
 * - 自由多边形/方格周长端口拖拽：4px 对侧端口 X/Y 对齐吸附 + 实时 `portSnapGuide` + 同边 18px 最小防重叠间距
 *   + 实时 `portDragBadge`；
 * - 焊接/桥接轨槽内端口拖拽（`handleStartRailPortDrag`）：实时计算同轨重排插入槽位 `railInsertIndicator`，
 *   或越过中轴触发跨侧转换 `crossSideTarget`（`in <-> out`），松手经 `onReorderPortToIndex` / `onMovePortSide` 落盘。
 */
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { NodeGeometryBlueprint, Prefab, PrefabPresentationDefaults } from "../../types.ts";
import { CANVAS_GRID_STEP } from "../../lib/canvas-constants.ts";
import {
  blueprintFromLegacyPresentation,
  projectPointOntoPolygonPerimeter,
  stretchGeometryBlueprint,
  type CompiledGeometryEdge,
  type CompiledNodeGeometry,
} from "../node/geometry/index.ts";
import {
  computeAnchorDriftOffset,
  createCapturedDragSession,
  type CapturedDragHandle,
} from "./stage-drag-capture.ts";

export interface PortSnapGuide {
  readonly axis: "x" | "y";
  readonly coord: number;
}

export interface PortDragBadge {
  readonly x: number;
  readonly y: number;
  readonly label: string;
}

export interface RailInsertIndicator {
  readonly side: "in" | "out";
  readonly index: number;
  readonly y: number;
}

export interface UseStageGeometryDragInput {
  readonly appearanceSpec: {
    defaultWidth: number;
    defaultHeight: number;
    minWidth: number;
    minHeight: number;
  };
  readonly presentation: PrefabPresentationDefaults;
  readonly stageZoom: number;
  readonly stageSnapStep: 0.5 | 1;
  readonly spacePanning?: boolean;
  readonly ensureEditableDraft: () => Prefab;
  readonly updatePresentation: (patch: Partial<PrefabPresentationDefaults>, baseOverride?: Prefab) => void;
  readonly onBeginDragTx?: (label?: string) => Prefab | void;
  readonly onUpdateDragTx?: (patch: Partial<PrefabPresentationDefaults>, baseOverride?: Prefab) => void;
  readonly onCommitDragTx?: (patch?: Partial<PrefabPresentationDefaults>, baseOverride?: Prefab) => void;
  readonly onAbortDragTx?: () => void;
  readonly onAnchorDriftChange?: (delta: { x: number; y: number }) => void;
  readonly onReorderPortToIndex?: (
    side: "in" | "out",
    portId: string,
    targetIndex: number,
    baseOverride?: Prefab,
  ) => void;
  readonly onMovePortSide?: (
    fromSide: "in" | "out",
    portId: string,
    toSide: "in" | "out",
    targetIndex?: number,
    baseOverride?: Prefab,
  ) => void;
}

export interface StagePortPointerEventLike {
  clientX: number;
  clientY: number;
  button: number;
  pointerId?: number;
  currentTarget?: EventTarget | null;
  stopPropagation(): void;
  preventDefault(): void;
}

const OPPOSITE_SNAP_PX = 4;
const SIBLING_MIN_SPACING_PX = 18;
const CROSS_SIDE_HYSTERESIS_PX = 12;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function enforceEdgeSiblingSpacing(
  edge: CompiledGeometryEdge,
  rawT: number,
  siblingTs: readonly number[],
): number {
  const len = Math.max(1, edge.length);
  const margin = Math.min(0.22, 10 / Math.max(24, len));
  const minDist = SIBLING_MIN_SPACING_PX;
  const minPos = margin * len;
  const maxPos = (1 - margin) * len;
  const targetPos = clamp(rawT * len, minPos, maxPos);

  if (siblingTs.length === 0 || maxPos - minPos < minDist) {
    return Math.round((targetPos / len) * 1000) / 1000;
  }

  const sibPositions = siblingTs.map((t) => t * len).sort((a, b) => a - b);
  const isClear = (pos: number): boolean => sibPositions.every((s) => Math.abs(pos - s) >= minDist - 0.1);
  if (isClear(targetPos)) {
    return Math.round((targetPos / len) * 1000) / 1000;
  }

  const candidates: number[] = [minPos, maxPos];
  for (const s of sibPositions) {
    if (s - minDist >= minPos && s - minDist <= maxPos) candidates.push(s - minDist);
    if (s + minDist >= minPos && s + minDist <= maxPos) candidates.push(s + minDist);
  }
  let best = targetPos;
  let bestErr = Infinity;
  for (const c of candidates) {
    if (!isClear(c)) continue;
    const err = Math.abs(c - targetPos);
    if (err < bestErr) {
      bestErr = err;
      best = c;
    }
  }
  return Math.round((clamp(best, minPos, maxPos) / len) * 1000) / 1000;
}

export function useStageGeometryDrag({
  appearanceSpec,
  presentation,
  stageZoom,
  stageSnapStep,
  spacePanning = false,
  ensureEditableDraft,
  updatePresentation,
  onBeginDragTx,
  onUpdateDragTx,
  onCommitDragTx,
  onAbortDragTx,
  onAnchorDriftChange,
  onReorderPortToIndex,
  onMovePortSide,
}: UseStageGeometryDragInput) {
  const resizeStateRef = useRef<{
    axis: "e" | "s" | "se";
    startX: number;
    startY: number;
    startW: number;
    startH: number;
    zoom: number;
    startGeometry: NodeGeometryBlueprint;
    editableDraft: Prefab;
  } | null>(null);

  const activeSessionRef = useRef<CapturedDragHandle | null>(null);
  const lastPortDragMovedAtRef = useRef(0);

  const [portSnapGuide, setPortSnapGuide] = useState<PortSnapGuide | null>(null);
  const [portDragBadge, setPortDragBadge] = useState<PortDragBadge | null>(null);
  const [railInsertIndicator, setRailInsertIndicator] = useState<RailInsertIndicator | null>(null);
  const [crossSideTarget, setCrossSideTarget] = useState<"in" | "out" | null>(null);
  const [draggingRailPort, setDraggingRailPort] = useState<{ side: "in" | "out"; portId: string } | null>(null);

  useEffect(() => {
    return () => {
      activeSessionRef.current?.dispose();
    };
  }, []);

  const wasRecentPortDrag = useCallback(() => Date.now() - lastPortDragMovedAtRef.current < 260, []);

  const emitPresentationPatch = useCallback(
    (patch: Partial<PrefabPresentationDefaults>, baseOverride?: Prefab) => {
      if (onUpdateDragTx) onUpdateDragTx(patch, baseOverride);
      else updatePresentation(patch, baseOverride);
    },
    [onUpdateDragTx, updatePresentation],
  );

  const handleStartResize = useCallback(
    (
      axis: "e" | "s" | "se",
      e: ReactPointerEvent<HTMLDivElement>,
      currentGeometry?: NodeGeometryBlueprint,
      currentSize?: { w: number; h: number },
    ) => {
      if (e.button !== 0 || spacePanning) return;
      e.preventDefault();
      e.stopPropagation();

      const startW = currentSize?.w ?? presentation.w ?? appearanceSpec.defaultWidth;
      const startH = currentSize?.h ?? presentation.h ?? appearanceSpec.defaultHeight;
      let prevSize = { width: startW, height: startH };
      let totalDrift = { x: 0, y: 0 };
      let lastPatch: Partial<PrefabPresentationDefaults> | undefined;

      const cursor = axis === "e" ? "ew-resize" : axis === "s" ? "ns-resize" : "nwse-resize";

      activeSessionRef.current?.dispose();
      activeSessionRef.current = createCapturedDragSession({
        captureElement: e.currentTarget,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        cursor,
        thresholdPx: 4,
        onBeginDrag: () => {
          const editableDraft = onBeginDragTx?.("stage-resize") ?? ensureEditableDraft();
          const startGeometry: NodeGeometryBlueprint =
            editableDraft.presentation?.geometry ??
            currentGeometry ??
            blueprintFromLegacyPresentation({
              w: startW,
              h: startH,
              shape: presentation.shape,
              borderRadius: presentation.borderRadius,
            });
          resizeStateRef.current = {
            axis,
            startX: e.clientX,
            startY: e.clientY,
            startW,
            startH,
            zoom: stageZoom,
            startGeometry,
            editableDraft,
          };
        },
        onMove: (ev, dxPx, dyPx) => {
          const st = resizeStateRef.current;
          if (!st) return;
          const dx = dxPx / st.zoom;
          const dy = dyPx / st.zoom;
          const baseStepPx =
            st.startGeometry.mode === "polygon"
              ? Math.max(8, Math.round((st.startGeometry.cellSize ?? 28) * stageSnapStep))
              : (st.startGeometry.cellSize ?? CANVAS_GRID_STEP);
          const stepPx = ev.altKey ? 1 : baseStepPx;
          const snap = (v: number) => Math.round(v / stepPx) * stepPx;
          const nextW =
            st.axis === "s"
              ? st.startW
              : clamp(snap(st.startW + dx), Math.min(appearanceSpec.minWidth, 112), 640);
          const nextH =
            st.axis === "e"
              ? st.startH
              : clamp(snap(st.startH + dy), Math.min(appearanceSpec.minHeight, 56), 640);
          const stretched = stretchGeometryBlueprint(st.startGeometry, nextW, nextH);
          const nextSize = { width: nextW, height: nextH };
          const driftX =
            st.axis === "s"
              ? 0
              : computeAnchorDriftOffset({ prevSize, nextSize, stageZoom: st.zoom, side: "right" }).x;
          const driftY =
            st.axis === "e"
              ? 0
              : computeAnchorDriftOffset({ prevSize, nextSize, stageZoom: st.zoom, side: "bottom" }).y;
          if (driftX !== 0 || driftY !== 0) {
            totalDrift = { x: totalDrift.x + driftX, y: totalDrift.y + driftY };
            onAnchorDriftChange?.({ x: driftX, y: driftY });
          }
          prevSize = nextSize;
          lastPatch = { w: nextW, h: nextH, geometry: stretched };
          emitPresentationPatch(lastPatch, st.editableDraft);
        },
        onCommit: (_ev, moved) => {
          const st = resizeStateRef.current;
          resizeStateRef.current = null;
          if (moved) onCommitDragTx?.(lastPatch, st?.editableDraft);
        },
        onCancel: (_reason, started) => {
          const st = resizeStateRef.current;
          resizeStateRef.current = null;
          if (totalDrift.x !== 0 || totalDrift.y !== 0) {
            onAnchorDriftChange?.({ x: -totalDrift.x, y: -totalDrift.y });
          }
          if (started) {
            if (onAbortDragTx) onAbortDragTx();
            else if (st) {
              updatePresentation({ w: st.startW, h: st.startH, geometry: st.startGeometry }, st.editableDraft);
            }
          }
        },
      });
    },
    [
      appearanceSpec,
      emitPresentationPatch,
      ensureEditableDraft,
      onAbortDragTx,
      onAnchorDriftChange,
      onBeginDragTx,
      onCommitDragTx,
      presentation.borderRadius,
      presentation.h,
      presentation.shape,
      presentation.w,
      spacePanning,
      stageSnapStep,
      stageZoom,
      updatePresentation,
    ],
  );

  const handleStartPortPerimeterDrag = useCallback(
    (
      side: "in" | "out",
      portId: string,
      compiledGeo: CompiledNodeGeometry,
      baseGeo: NodeGeometryBlueprint,
      cardEl: HTMLElement | null,
      event: StagePortPointerEventLike,
    ) => {
      if (event.button !== 0 || !cardEl || spacePanning) return;
      event.stopPropagation();
      event.preventDefault();

      let editableDraft: Prefab | undefined;
      let originalGeo: NodeGeometryBlueprint = baseGeo;
      let workingGeo: NodeGeometryBlueprint = baseGeo;
      const oppositeSockets = compiledGeo.sockets.filter((s) => s.direction !== side && !s.dockedTo);

      activeSessionRef.current?.dispose();
      activeSessionRef.current = createCapturedDragSession({
        captureElement: event.currentTarget instanceof Element ? event.currentTarget : cardEl,
        pointerId: event.pointerId ?? 0,
        startX: event.clientX,
        startY: event.clientY,
        cursor: "grabbing",
        thresholdPx: 4,
        onBeginDrag: () => {
          editableDraft = onBeginDragTx?.("port-perimeter-drag") ?? ensureEditableDraft();
          originalGeo = editableDraft.presentation?.geometry ?? baseGeo;
          workingGeo = originalGeo;
          lastPortDragMovedAtRef.current = Date.now();
        },
        onMove: (ev) => {
          lastPortDragMovedAtRef.current = Date.now();
          const rect = cardEl.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return;
          const localX = ((ev.clientX - rect.left) / rect.width) * compiledGeo.width;
          const localY = ((ev.clientY - rect.top) / rect.height) * compiledGeo.height;

          // 1. 4px 对侧端口 X/Y 对齐吸附
          let targetX = localX;
          let targetY = localY;
          let guide: PortSnapGuide | null = null;
          if (!ev.altKey && oppositeSockets.length > 0) {
            let bestYDist = OPPOSITE_SNAP_PX + 0.01;
            let snappedY: number | null = null;
            let bestXDist = OPPOSITE_SNAP_PX + 0.01;
            let snappedX: number | null = null;
            for (const opp of oppositeSockets) {
              const dy = Math.abs(localY - opp.y);
              if (dy < bestYDist) {
                bestYDist = dy;
                snappedY = opp.y;
              }
              const dx = Math.abs(localX - opp.x);
              if (dx < bestXDist) {
                bestXDist = dx;
                snappedX = opp.x;
              }
            }
            if (snappedY !== null && bestYDist <= bestXDist) {
              targetY = snappedY;
              guide = { axis: "y", coord: snappedY };
            } else if (snappedX !== null) {
              targetX = snappedX;
              guide = { axis: "x", coord: snappedX };
            }
          }

          const hit = projectPointOntoPolygonPerimeter(
            targetX,
            targetY,
            compiledGeo.edges,
            guide ? 0 : ev.altKey ? 0 : stageSnapStep === 1 ? 0.1 : 0.05,
          );
          if (!hit) return;

          // 2. 同边 18px 最小间距保护（防止端口相互重叠）
          const edge = compiledGeo.edges[hit.edgeIndex];
          const siblingTs = compiledGeo.sockets
            .filter(
              (s) =>
                !s.dockedTo &&
                s.edgeIndex === hit.edgeIndex &&
                typeof s.edgeT === "number" &&
                !(s.portId === portId && s.direction === side),
            )
            .map((s) => s.edgeT as number);
          const spacedT = edge ? enforceEdgeSiblingSpacing(edge, hit.t, siblingTs) : hit.t;
          const finalX = edge ? Math.round((edge.ax + spacedT * (edge.bx - edge.ax)) * 10) / 10 : hit.x;
          const finalY = edge ? Math.round((edge.ay + spacedT * (edge.by - edge.ay)) * 10) / 10 : hit.y;

          setPortSnapGuide(guide);
          setPortDragBadge({
            x: finalX,
            y: finalY,
            label: `${hit.side.toUpperCase()} · ${Math.round(spacedT * 100)}%`,
          });

          const prevAnchors = (workingGeo.socketAnchors ?? []).filter(
            (a) => !(a.portId === portId && a.direction === side),
          );
          const nextGeo: NodeGeometryBlueprint = {
            ...workingGeo,
            socketAnchors: [
              ...prevAnchors,
              {
                portId,
                direction: side,
                side: hit.side,
                edgeIndex: hit.edgeIndex,
                t: spacedT,
              },
            ],
          };
          workingGeo = nextGeo;
          emitPresentationPatch({ geometry: nextGeo }, editableDraft);
        },
        onCommit: (_ev, moved) => {
          setPortSnapGuide(null);
          setPortDragBadge(null);
          if (moved) {
            lastPortDragMovedAtRef.current = Date.now();
            onCommitDragTx?.({ geometry: workingGeo }, editableDraft);
          }
        },
        onCancel: (_reason, started) => {
          setPortSnapGuide(null);
          setPortDragBadge(null);
          if (started) {
            if (onAbortDragTx) onAbortDragTx();
            else if (editableDraft) updatePresentation({ geometry: originalGeo }, editableDraft);
          }
        },
      });
    },
    [
      emitPresentationPatch,
      ensureEditableDraft,
      onAbortDragTx,
      onBeginDragTx,
      onCommitDragTx,
      spacePanning,
      stageSnapStep,
      updatePresentation,
    ],
  );

  /** 焊接 / 桥接轨槽内端口拖拽：支持同轨重排插入槽位预测 + 越过中轴跨侧切换（in <-> out）。 */
  const handleStartRailPortDrag = useCallback(
    (
      side: "in" | "out",
      portId: string,
      compiledGeo: CompiledNodeGeometry,
      cardEl: HTMLElement | null,
      event: StagePortPointerEventLike,
    ) => {
      if (event.button !== 0 || !cardEl || spacePanning) return;
      event.stopPropagation();
      event.preventDefault();

      let editableDraft: Prefab | undefined;
      let lastInsert: RailInsertIndicator | null = null;
      let lastCross: "in" | "out" | null = null;
      const sourceRail = compiledGeo.rails?.find((r) => r.direction === side);
      const sourceIsLeft = sourceRail ? sourceRail.side === "left" : side === "in";
      const centerX = compiledGeo.width / 2;

      const clearLiveIndicators = () => {
        setRailInsertIndicator(null);
        setCrossSideTarget(null);
        setDraggingRailPort(null);
        setPortDragBadge(null);
      };

      activeSessionRef.current?.dispose();
      activeSessionRef.current = createCapturedDragSession({
        captureElement: event.currentTarget instanceof Element ? event.currentTarget : cardEl,
        pointerId: event.pointerId ?? 0,
        startX: event.clientX,
        startY: event.clientY,
        cursor: "grabbing",
        thresholdPx: 4,
        onBeginDrag: () => {
          editableDraft = onBeginDragTx?.("rail-port-drag") ?? ensureEditableDraft();
          lastPortDragMovedAtRef.current = Date.now();
          setDraggingRailPort({ side, portId });
        },
        onMove: (ev) => {
          lastPortDragMovedAtRef.current = Date.now();
          const rect = cardEl.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return;
          const localX = ((ev.clientX - rect.left) / rect.width) * compiledGeo.width;
          const localY = ((ev.clientY - rect.top) / rect.height) * compiledGeo.height;

          const crossed = sourceIsLeft
            ? localX > centerX + CROSS_SIDE_HYSTERESIS_PX
            : localX < centerX - CROSS_SIDE_HYSTERESIS_PX;
          const targetSide: "in" | "out" = crossed ? (side === "in" ? "out" : "in") : side;
          const nextCross: "in" | "out" | null = crossed ? targetSide : null;

          const targetRail = compiledGeo.rails?.find((r) => r.direction === targetSide);
          const visibleSockets = compiledGeo.sockets
            .filter((s) => s.direction === targetSide && !s.dockedTo && !s.isParamSocket)
            .sort((a, b) => a.y - b.y);

          let visIdx = visibleSockets.length;
          for (let i = 0; i < visibleSockets.length; i += 1) {
            if (localY < visibleSockets[i]!.y) {
              visIdx = i;
              break;
            }
          }
          const scrollOffset = targetRail?.scrollOffset ?? 0;
          const totalItems = targetRail?.totalItems ?? visibleSockets.length;
          const insertIndex = clamp(visIdx + scrollOffset, 0, totalItems);
          const slotPitch = targetRail?.slotPitch ?? 30;
          const fallbackTop = (targetRail?.y ?? compiledGeo.weldedBody?.shoulderDrop ?? 40) + 12;

          let indicatorY = fallbackTop;
          if (visibleSockets.length > 0) {
            if (visIdx === 0) indicatorY = visibleSockets[0]!.y - slotPitch * 0.5;
            else if (visIdx >= visibleSockets.length) indicatorY = visibleSockets[visibleSockets.length - 1]!.y + slotPitch * 0.5;
            else indicatorY = (visibleSockets[visIdx - 1]!.y + visibleSockets[visIdx]!.y) * 0.5;
          }

          lastInsert = { side: targetSide, index: insertIndex, y: Math.round(indicatorY * 10) / 10 };
          lastCross = nextCross;
          setRailInsertIndicator(lastInsert);
          setCrossSideTarget(nextCross);
          setPortDragBadge({
            x: localX,
            y: indicatorY,
            label: nextCross ? `-> ${nextCross.toUpperCase()} #${insertIndex + 1}` : `#${insertIndex + 1}`,
          });
        },
        onCommit: (_ev, moved) => {
          clearLiveIndicators();
          if (!moved) return;
          lastPortDragMovedAtRef.current = Date.now();
          if (lastCross && lastCross !== side) {
            onMovePortSide?.(side, portId, lastCross, lastInsert?.index, editableDraft);
          } else if (lastInsert) {
            onReorderPortToIndex?.(side, portId, lastInsert.index, editableDraft);
          }
          onCommitDragTx?.(undefined, editableDraft);
        },
        onCancel: (_reason, started) => {
          clearLiveIndicators();
          if (started) onAbortDragTx?.();
        },
      });
    },
    [
      ensureEditableDraft,
      onAbortDragTx,
      onBeginDragTx,
      onCommitDragTx,
      onMovePortSide,
      onReorderPortToIndex,
      spacePanning,
    ],
  );

  return {
    resizeStateRef,
    handleStartResize,
    handleStartPortPerimeterDrag,
    handleStartRailPortDrag,
    wasRecentPortDrag,
    portSnapGuide,
    portDragBadge,
    railInsertIndicator,
    crossSideTarget,
    draggingRailPort,
  };
}
