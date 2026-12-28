/**
 * Prefab Factory 2.0 · 旗舰级全舞台「拿点连线（Pen Studio）」绘制层：
 * - 单一 SVG `<pattern id="pf-pen-dot-pattern">` 点阵填充，60Hz 移动零 DOM 抖动；
 * - 支持 1:1 原节点轮廓幽灵参照、水平对称镜像绘形、闭合前实时编译预览（安全内容区 + 端口落点）；
 * - 支持与已落顶点 X/Y 轴智能对齐辅助线、自交红线预警、边长/角度等宽读数胶囊；
 * - 支持右键撤销一点、Alt 0.25 细网格吸附、Shift 0°/45°/90° 边界裁剪角度锁、闭合前拖拽微调已落顶点；
 * - 键盘事件严格受 `isEditableTarget` 守卫，HUD 遵循精简下拉契约。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { GeometryVertex, NodeGeometryBlueprint, PortDef, Prefab } from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { CalciteMenu, type CalciteMenuItem } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons.tsx";
import { compilePolygonGeometry, finalizePenPolygon, type RuntimeSocketSpec } from "../node/geometry/index.ts";
import { isEditableTarget } from "./MiniFlowDropCanvas.tsx";
import {
  createCapturedDragSession,
  hasPolygonSelfIntersection,
  snapCoord,
  wouldSegmentSelfIntersect,
  type CapturedDragHandle,
} from "./stage-drag-capture.ts";

export interface FullStagePenOverlayProps {
  readonly locale: LocaleId;
  readonly geometry: NodeGeometryBlueprint;
  readonly snapStep: 0.5 | 1;
  readonly stageZoom?: number;
  readonly stagePan?: { readonly x: number; readonly y: number };
  readonly originalOutlinePath?: string;
  readonly originalSize?: { readonly width: number; readonly height: number };
  readonly ports?: { readonly inputs: readonly PortDef[]; readonly outputs: readonly PortDef[] };
  readonly symmetry?: boolean;
  readonly onEnsureEditable: () => Prefab;
  readonly onCommitGeometry: (next: NodeGeometryBlueprint, baseDraft?: Prefab) => void;
  readonly onFinishPenTool: () => void;
  readonly onCancelPenTool: () => void;
  readonly onNotify?: (msg: string, tone?: "info" | "success" | "warn") => void;
}

interface AlignmentGuide {
  readonly axis: "x" | "y";
  readonly from: GeometryVertex;
  readonly to: GeometryVertex;
}

function clampBoard(pt: GeometryVertex, maxCols: number, maxRows: number): GeometryVertex {
  return { x: Math.max(0, Math.min(maxCols, pt.x)), y: Math.max(0, Math.min(maxRows, pt.y)) };
}

function constrainAngleInBounds(
  prev: GeometryVertex,
  cur: GeometryVertex,
  step: number,
  maxCols: number,
  maxRows: number,
): GeometryVertex {
  const dx = cur.x - prev.x;
  const dy = cur.y - prev.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 0.05) return clampBoard(cur, maxCols, maxRows);
  const snappedAngle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const ux = Math.cos(snappedAngle);
  const uy = Math.sin(snappedAngle);
  let maxDist = dist;
  if (ux > 1e-6) maxDist = Math.min(maxDist, (maxCols - prev.x) / ux);
  else if (ux < -1e-6) maxDist = Math.min(maxDist, (0 - prev.x) / ux);
  if (uy > 1e-6) maxDist = Math.min(maxDist, (maxRows - prev.y) / uy);
  else if (uy < -1e-6) maxDist = Math.min(maxDist, (0 - prev.y) / uy);
  const safeDist = Math.max(0, maxDist);
  return clampBoard({ x: snapCoord(prev.x + ux * safeDist, step), y: snapCoord(prev.y + uy * safeDist, step) }, maxCols, maxRows);
}

function buildMirroredPolygon(points: readonly GeometryVertex[], axisGx: number, maxCols: number): GeometryVertex[] {
  if (points.length === 0) return [];
  const mirrored: GeometryVertex[] = [];
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const p = points[i]!;
    if (Math.abs(p.x - axisGx) < 0.05) continue;
    mirrored.push({ x: Math.max(0, Math.min(maxCols, Math.round((2 * axisGx - p.x) * 20) / 20)), y: p.y });
  }
  return [...points, ...mirrored];
}

export function FullStagePenOverlay({
  locale,
  geometry,
  snapStep,
  stagePan,
  originalOutlinePath,
  originalSize,
  ports,
  symmetry = false,
  onEnsureEditable,
  onCommitGeometry,
  onFinishPenTool,
  onCancelPenTool,
  onNotify,
}: FullStagePenOverlayProps) {
  const cellSize = geometry.cellSize ?? 28;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const activeDragRef = useRef<CapturedDragHandle | null>(null);
  const [boardSize, setBoardSize] = useState<{ w: number; h: number }>({ w: 720, h: 480 });
  const [penPoints, setPenPoints] = useState<GeometryVertex[]>([]);
  const [penHover, setPenHover] = useState<GeometryVertex | null>(null);
  const [alignGuides, setAlignGuides] = useState<AlignmentGuide[]>([]);
  const [mirrorDraw, setMirrorDraw] = useState<boolean>(symmetry);
  const [draggingIdx, setDraggingIdx] = useState<number | null>(null);

  useEffect(() => setMirrorDraw(symmetry), [symmetry]);
  useEffect(() => () => activeDragRef.current?.dispose(), []);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 120 && rect.height > 120) setBoardSize({ w: Math.round(rect.width), h: Math.round(rect.height) });
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, []);

  const boardCols = Math.max(12, Math.floor(boardSize.w / cellSize));
  const boardRows = Math.max(8, Math.floor(boardSize.h / cellSize));
  const svgW = boardCols * cellSize;
  const svgH = boardRows * cellSize;
  const mirrorAxisGx = Math.round(boardCols / 2);

  const candidatePoints = useMemo(
    () => (mirrorDraw ? buildMirroredPolygon(penPoints, mirrorAxisGx, boardCols) : penPoints),
    [boardCols, mirrorAxisGx, mirrorDraw, penPoints],
  );

  const previewSockets = useMemo<RuntimeSocketSpec[]>(() => {
    if (!ports) {
      return [
        { portId: "in", direction: "in", label: "IN", dataType: "any" },
        { portId: "out", direction: "out", label: "OUT", dataType: "any" },
      ];
    }
    return [
      ...ports.inputs.map((p) => ({ portId: p.id, direction: "in" as const, label: p.label, dataType: p.dataType, role: p.role })),
      ...ports.outputs.map((p) => ({ portId: p.id, direction: "out" as const, label: p.label, dataType: p.dataType, role: p.role })),
    ];
  }, [ports]);

  const liveCompiledPreview = useMemo(() => {
    if (candidatePoints.length < 3 || hasPolygonSelfIntersection(candidatePoints, true)) return null;
    const built = finalizePenPolygon(candidatePoints, {
      cellSize: geometry.cellSize ?? 28,
      symmetry: mirrorDraw ? "horizontal" : (geometry.symmetry ?? "none"),
      cornerRadius: geometry.cornerRadius ?? 8,
    });
    if (!built) return null;
    return {
      offsetX: Math.min(...candidatePoints.map((p) => p.x)) * cellSize,
      offsetY: Math.min(...candidatePoints.map((p) => p.y)) * cellSize,
      compiled: compilePolygonGeometry(built, { sockets: previewSockets }),
    };
  }, [candidatePoints, cellSize, geometry.cellSize, geometry.cornerRadius, geometry.symmetry, mirrorDraw, previewSockets]);

  const commitPenPolygon = useCallback(
    (pts: readonly GeometryVertex[]) => {
      const finalPts = mirrorDraw ? buildMirroredPolygon(pts, mirrorAxisGx, boardCols) : pts;
      if (hasPolygonSelfIntersection(finalPts, true)) {
        onNotify?.(pickLocale(locale, "轮廓线段存在交叉，请调整顶点后再闭合生成", "Outline self-intersects — adjust vertices before closing"), "warn");
        return;
      }
      const built = finalizePenPolygon(finalPts, {
        cellSize: geometry.cellSize ?? 28,
        symmetry: mirrorDraw ? "horizontal" : (geometry.symmetry ?? "none"),
        cornerRadius: geometry.cornerRadius ?? 8,
      });
      if (!built) {
        onNotify?.(pickLocale(locale, "请至少连接 3 个不共线的点以围成有效节点形状", "Connect at least 3 non-collinear points to form a valid node shape"), "warn");
        return;
      }
      const editable = onEnsureEditable();
      onCommitGeometry(built, editable);
      setPenPoints([]);
      setPenHover(null);
      setAlignGuides([]);
      onFinishPenTool();
      onNotify?.(pickLocale(locale, `已生成 ${built.vertices?.length ?? 0} 顶点自定义节点形状`, `Created ${built.vertices?.length ?? 0}-vertex custom shape`), "success");
    },
    [boardCols, geometry.cellSize, geometry.cornerRadius, geometry.symmetry, locale, mirrorAxisGx, mirrorDraw, onCommitGeometry, onEnsureEditable, onFinishPenTool, onNotify],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        setPenPoints([]);
        setPenHover(null);
        setAlignGuides([]);
        onCancelPenTool();
      } else if (e.key === "Backspace" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z")) {
        e.preventDefault();
        setPenPoints((prev) => prev.slice(0, -1));
      } else if (e.key === "Enter" && candidatePoints.length >= 3) {
        e.preventDefault();
        commitPenPolygon(penPoints);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [candidatePoints.length, commitPenPolygon, onCancelPenTool, penPoints]);

  const clientToGrid = useCallback(
    (
      clientX: number,
      clientY: number,
      opts: { shiftKey: boolean; altKey: boolean; excludeIdx?: number; anchorPt?: GeometryVertex },
    ): { pt: GeometryVertex; guides: AlignmentGuide[] } | null => {
      const rect = svgRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return null;
      const activeSnap = opts.altKey ? 0.25 : snapStep;
      const localX = ((clientX - rect.left) / rect.width) * svgW;
      const localY = ((clientY - rect.top) / rect.height) * svgH;
      let pt = clampBoard({ x: snapCoord(localX / cellSize, activeSnap), y: snapCoord(localY / cellSize, activeSnap) }, boardCols, boardRows);
      const anchor = opts.anchorPt ?? penPoints[penPoints.length - 1];
      if (opts.shiftKey && anchor) pt = constrainAngleInBounds(anchor, pt, activeSnap, boardCols, boardRows);

      const guides: AlignmentGuide[] = [];
      if (!opts.shiftKey && penPoints.length > 0) {
        let snappedX = false;
        let snappedY = false;
        for (let i = 0; i < penPoints.length; i += 1) {
          if (i === opts.excludeIdx) continue;
          const v = penPoints[i]!;
          if (!snappedX && Math.abs(pt.x - v.x) <= 0.32) {
            pt = { x: v.x, y: pt.y };
            guides.push({ axis: "x", from: v, to: pt });
            snappedX = true;
          }
          if (!snappedY && Math.abs(pt.y - v.y) <= 0.32) {
            pt = { x: pt.x, y: v.y };
            guides.push({ axis: "y", from: v, to: pt });
            snappedY = true;
          }
          if (snappedX && snappedY) break;
        }
      }
      return { pt, guides };
    },
    [boardCols, boardRows, cellSize, penPoints, snapStep, svgH, svgW],
  );

  const handlePointerMove = useCallback(
    (e: ReactPointerEvent<SVGSVGElement>) => {
      if (draggingIdx !== null) return;
      const res = clientToGrid(e.clientX, e.clientY, { shiftKey: e.shiftKey, altKey: e.altKey });
      if (res) {
        setPenHover(res.pt);
        setAlignGuides(res.guides);
      }
    },
    [clientToGrid, draggingIdx],
  );

  const handlePointerDown = useCallback(
    (e: ReactPointerEvent<SVGSVGElement>) => {
      if (e.button !== 0 || draggingIdx !== null) return;
      e.preventDefault();
      e.stopPropagation();
      const res = clientToGrid(e.clientX, e.clientY, { shiftKey: e.shiftKey, altKey: e.altKey });
      if (!res) return;
      const pt = res.pt;
      if (penPoints.length >= 3 && Math.hypot(pt.x - penPoints[0]!.x, pt.y - penPoints[0]!.y) <= Math.max(0.55, snapStep * 0.75)) {
        commitPenPolygon(penPoints);
        return;
      }
      const last = penPoints[penPoints.length - 1];
      if (last && Math.hypot(pt.x - last.x, pt.y - last.y) < 0.05) {
        if (candidatePoints.length >= 3) commitPenPolygon(penPoints);
        return;
      }
      setPenPoints((prev) => [...prev, pt]);
    },
    [candidatePoints.length, clientToGrid, commitPenPolygon, draggingIdx, penPoints, snapStep],
  );

  const handlePlacedVertexPointerDown = useCallback(
    (idx: number, e: ReactPointerEvent<SVGGElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const origSnapshot = penPoints.map((p) => ({ ...p }));
      const anchorPt = idx > 0 ? origSnapshot[idx - 1] : undefined;

      activeDragRef.current?.dispose();
      activeDragRef.current = createCapturedDragSession({
        captureElement: e.currentTarget,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        cursor: "grabbing",
        thresholdPx: 4,
        onBeginDrag: () => setDraggingIdx(idx),
        onMove: (ev) => {
          const res = clientToGrid(ev.clientX, ev.clientY, { shiftKey: ev.shiftKey, altKey: ev.altKey, excludeIdx: idx, anchorPt });
          if (!res) return;
          setAlignGuides(res.guides);
          setPenHover(res.pt);
          setPenPoints((prev) => prev.map((p, i) => (i === idx ? res.pt : p)));
        },
        onCommit: (_ev, moved) => {
          setDraggingIdx(null);
          setAlignGuides([]);
          if (!moved && idx === 0 && candidatePoints.length >= 3) commitPenPolygon(origSnapshot);
        },
        onCancel: (_reason, started) => {
          setDraggingIdx(null);
          setAlignGuides([]);
          if (started) setPenPoints(origSnapshot);
        },
      });
    },
    [candidatePoints.length, clientToGrid, commitPenPolygon, penPoints],
  );

  const rulers = useMemo(
    () => (
      <g className="pf-pen-rulers" pointerEvents="none">
        {Array.from({ length: boardCols + 1 }, (_, gx) => (
          <text key={`px-${gx}`} x={gx * cellSize} y={11} textAnchor="middle" className="pf-pen-ruler-text">{gx}</text>
        ))}
        {Array.from({ length: boardRows + 1 }, (_, gy) => (
          <text key={`py-${gy}`} x={9} y={gy * cellSize + 3} textAnchor="start" className="pf-pen-ruler-text">{gy}</text>
        ))}
      </g>
    ),
    [boardCols, boardRows, cellSize],
  );

  const isHoveringStart =
    penPoints.length >= 3 && penHover !== null && Math.hypot(penHover.x - penPoints[0]!.x, penHover.y - penPoints[0]!.y) <= Math.max(0.55, snapStep * 0.75);
  const rubberIntersects = draggingIdx === null && penHover !== null && wouldSegmentSelfIntersect(penPoints, penHover, isHoveringStart);
  const polygonInvalid = candidatePoints.length >= 3 && hasPolygonSelfIntersection(candidatePoints, true);
  const linePath = penPoints.length > 0 ? penPoints.map((p, i) => `${i === 0 ? "M" : "L"}${p.x * cellSize} ${p.y * cellSize}`).join(" ") : "";
  const candidatePath =
    candidatePoints.length >= 3 ? `${candidatePoints.map((p, i) => `${i === 0 ? "M" : "L"}${p.x * cellSize} ${p.y * cellSize}`).join(" ")} Z` : "";
  const lastPt = penPoints[penPoints.length - 1];
  const refOffsetX = originalSize ? Math.round((svgW - originalSize.width) / 2 / cellSize) * cellSize + (stagePan?.x ?? 0) : Math.round(svgW * 0.3);
  const refOffsetY = originalSize ? Math.round((svgH - originalSize.height) / 2 / cellSize) * cellSize + (stagePan?.y ?? 0) : Math.round(svgH * 0.3);

  const readoutText = useMemo(() => {
    if (!penHover) return "";
    if (!lastPt || draggingIdx !== null) return `(${penHover.x}, ${penHover.y})`;
    const dx = penHover.x - lastPt.x;
    const dy = penHover.y - lastPt.y;
    return `${Math.round(Math.hypot(dx, dy) * cellSize)}px · ${Math.round(((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360)}°`;
  }, [cellSize, draggingIdx, lastPt, penHover]);

  const moreMenuItems = useMemo<CalciteMenuItem[]>(
    () => [
      { key: "pen-undo", label: pickLocale(locale, "撤销一点", "Undo Point"), hint: "RMB / Backspace", icon: <UiIcon name="undo" size={13} />, disabled: penPoints.length === 0, testId: "pf-pen-undo-btn", onSelect: () => setPenPoints((prev) => prev.slice(0, -1)) },
      { key: "pen-clear", label: pickLocale(locale, "清空画板", "Clear Points"), icon: <UiIcon name="trash" size={13} />, disabled: penPoints.length === 0, testId: "pf-pen-clear-btn", onSelect: () => { setPenPoints([]); setAlignGuides([]); } },
      { kind: "separator", key: "pen-sep-1" },
      { key: "pen-mirror", label: pickLocale(locale, "水平对称绘制", "Horizontal Mirror Draw"), hint: mirrorDraw ? pickLocale(locale, "已开启", "On") : pickLocale(locale, "关闭", "Off"), icon: <UiIcon name="split" size={13} />, testId: "pf-pen-mirror-toggle", onSelect: () => setMirrorDraw((v) => !v) },
    ],
    [locale, mirrorDraw, penPoints.length],
  );

  const pSpan = cellSize * 2;

  return (
    <div ref={hostRef} className="pf-pen-fullstage-overlay" data-testid="pf-pen-stage-overlay" onPointerDown={(e) => e.stopPropagation()}>
      <svg
        ref={svgRef}
        className="pf-pen-board-svg is-fullstage"
        data-testid="pf-pen-board-svg"
        width={svgW}
        height={svgH}
        viewBox={`0 0 ${svgW} ${svgH}`}
        onPointerMove={handlePointerMove}
        onPointerDown={handlePointerDown}
        onContextMenu={(e: ReactMouseEvent<SVGSVGElement>) => {
          e.preventDefault();
          e.stopPropagation();
          setPenPoints((prev) => (prev.length > 0 ? prev.slice(0, -1) : prev));
        }}
        onDoubleClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (candidatePoints.length >= 3) commitPenPolygon(penPoints);
        }}
      >
        <defs>
          <pattern id="pf-pen-dot-pattern" width={pSpan} height={pSpan} patternUnits="userSpaceOnUse">
            <circle cx={0} cy={0} r={1.85} className="pf-pen-grid-dot" />
            <circle cx={pSpan} cy={0} r={1.85} className="pf-pen-grid-dot" />
            <circle cx={0} cy={pSpan} r={1.85} className="pf-pen-grid-dot" />
            <circle cx={pSpan} cy={pSpan} r={1.85} className="pf-pen-grid-dot" />
            <circle cx={cellSize} cy={0} r={1.1} className="pf-pen-grid-dot" />
            <circle cx={cellSize} cy={pSpan} r={1.1} className="pf-pen-grid-dot" />
            <circle cx={0} cy={cellSize} r={1.1} className="pf-pen-grid-dot" />
            <circle cx={pSpan} cy={cellSize} r={1.1} className="pf-pen-grid-dot" />
            <circle cx={cellSize} cy={cellSize} r={1.1} className="pf-pen-grid-dot" />
          </pattern>
        </defs>

        <rect x={0} y={0} width={svgW} height={svgH} fill="url(#pf-pen-dot-pattern)" pointerEvents="none" />
        {rulers}

        {originalOutlinePath && (
          <g transform={`translate(${refOffsetX}, ${refOffsetY})`} pointerEvents="none" opacity={0.2}>
            <path d={originalOutlinePath} fill="none" stroke="var(--text-2)" strokeWidth={1.5} strokeDasharray="5 4" />
          </g>
        )}

        {mirrorDraw && (
          <line x1={mirrorAxisGx * cellSize} y1={0} x2={mirrorAxisGx * cellSize} y2={svgH} stroke="var(--accent-solid)" strokeWidth={1} strokeDasharray="6 4" opacity={0.55} pointerEvents="none" />
        )}

        {candidatePath && (
          <path d={candidatePath} className="pf-pen-fill-preview" style={polygonInvalid ? { stroke: "var(--danger, var(--red))", fill: "none" } : undefined} />
        )}

        {liveCompiledPreview && (
          <g transform={`translate(${liveCompiledPreview.offsetX}, ${liveCompiledPreview.offsetY})`} pointerEvents="none" data-testid="pf-pen-live-compile-preview">
            <path d={liveCompiledPreview.compiled.outlinePath} fill="none" stroke="var(--accent-solid)" strokeWidth={1.6} opacity={0.45} />
            <rect
              x={liveCompiledPreview.compiled.safeContentRect.x}
              y={liveCompiledPreview.compiled.safeContentRect.y}
              width={liveCompiledPreview.compiled.safeContentRect.w}
              height={liveCompiledPreview.compiled.safeContentRect.h}
              rx={5}
              fill="var(--accent-soft)"
              fillOpacity={0.38}
              stroke="var(--accent-solid)"
              strokeOpacity={0.62}
              strokeWidth={1.2}
              strokeDasharray="4 3"
              data-testid="pf-pen-safe-zone-preview"
            />
            {liveCompiledPreview.compiled.sockets.map((sock, idx) => (
              <rect
                key={`pen-sock-${sock.direction}-${sock.portId}-${idx}`}
                x={sock.x - 5}
                y={sock.y - 5}
                width={10}
                height={10}
                rx={2.5}
                fill="var(--surface-1)"
                stroke={sock.direction === "in" ? "var(--accent-solid)" : "var(--green)"}
                strokeWidth={1.8}
              />
            ))}
          </g>
        )}

        {linePath && <path d={linePath} className="pf-pen-stroke-path" style={polygonInvalid ? { stroke: "var(--danger, var(--red))" } : undefined} />}

        {alignGuides.map((g, idx) => (
          <line key={`align-${g.axis}-${idx}`} x1={g.from.x * cellSize} y1={g.from.y * cellSize} x2={g.to.x * cellSize} y2={g.to.y * cellSize} stroke="var(--accent-solid)" strokeWidth={1} strokeDasharray="4 3" opacity={0.78} pointerEvents="none" />
        ))}

        {lastPt && penHover && draggingIdx === null && (
          <line
            x1={lastPt.x * cellSize}
            y1={lastPt.y * cellSize}
            x2={penHover.x * cellSize}
            y2={penHover.y * cellSize}
            className={`pf-pen-rubber-line${isHoveringStart ? " is-closing" : ""}`}
            style={rubberIntersects ? { stroke: "var(--danger, var(--red))", strokeDasharray: "4 3" } : undefined}
          />
        )}

        {penHover && (
          <g className="pf-pen-cursor-group" pointerEvents="none">
            <circle cx={penHover.x * cellSize} cy={penHover.y * cellSize} r={isHoveringStart ? 8.5 : 5.5} className={`pf-pen-cursor-ring${isHoveringStart ? " is-closing" : ""}`} style={rubberIntersects ? { stroke: "var(--danger, var(--red))" } : undefined} />
            {readoutText && (
              <g transform={`translate(${penHover.x * cellSize + 10}, ${penHover.y * cellSize - 22})`}>
                <rect x={0} y={0} width={Math.max(54, readoutText.length * 6.8 + 10)} height={18} rx={5} fill="var(--surface-1)" stroke={rubberIntersects ? "var(--danger, var(--red))" : "var(--border-strong)"} strokeWidth={1} />
                <text x={6} y={12.5} fill={rubberIntersects ? "var(--danger, var(--red))" : "var(--text-1)"} fontSize={10} fontWeight={700} fontFamily="var(--mono, monospace)" style={{ fontVariantNumeric: "tabular-nums" }}>
                  {readoutText}
                </text>
              </g>
            )}
          </g>
        )}

        {penPoints.map((pt, idx) => (
          <g key={`pv-${idx}`} className="pf-pen-placed-vertex" style={{ cursor: draggingIdx === idx ? "grabbing" : "grab", pointerEvents: "all" }} onPointerDown={(e) => handlePlacedVertexPointerDown(idx, e)}>
            <circle cx={pt.x * cellSize} cy={pt.y * cellSize} r={10} fill="transparent" />
            <circle cx={pt.x * cellSize} cy={pt.y * cellSize} r={idx === 0 && candidatePoints.length >= 3 ? 7 : 5} className={`pf-pen-vertex-dot${idx === 0 && candidatePoints.length >= 3 ? " is-start-close" : ""}`} />
          </g>
        ))}
      </svg>

      <div className="pf-pen-hud is-fullstage" data-testid="pf-pen-hud" onPointerDown={(e) => e.stopPropagation()}>
        <span className="pf-pen-hud-status" style={{ fontVariantNumeric: "tabular-nums" }}>
          {pickLocale(locale, `${penPoints.length} 点 · Enter 闭合`, `${penPoints.length} pts · Enter close`)}
        </span>
        <button type="button" className="pf-lab-btn is-active" data-testid="pf-pen-finish-btn" disabled={candidatePoints.length < 3 || polygonInvalid} onClick={() => commitPenPolygon(penPoints)}>
          <UiIcon name="check" size={11} /> {pickLocale(locale, "闭合生成", "Close Shape")}
        </button>
        <CalciteMenu
          align="end"
          side="top"
          items={moreMenuItems}
          trigger={
            <button type="button" className="pf-lab-btn" data-testid="pf-pen-more-btn" title={pickLocale(locale, "更多绘图选项", "More pen options")}>
              <UiIcon name="more-horizontal" size={12} /> {pickLocale(locale, "更多", "More")}
            </button>
          }
        />
        <button type="button" className="pf-lab-btn" data-testid="pf-pen-cancel-btn" onClick={onCancelPenTool}>
          <UiIcon name="close" size={11} /> {pickLocale(locale, "退出", "Exit")}
        </button>
      </div>
    </div>
  );
}
