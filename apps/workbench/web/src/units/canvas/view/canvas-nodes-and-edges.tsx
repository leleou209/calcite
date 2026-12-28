/**
 * U04 Layer 5 · Group node, RelayPeekOverlay, GPU zoom controller, zoom indicator, and custom edge renderers.
 */
import { memo, useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  MarkerType,
  getBezierPath,
  getStraightPath,
  useOnViewportChange,
  useReactFlow,
  useViewport,
  ViewportPortal,
  type Edge as XYEdge,
  type EdgeProps,
  type EdgeTypes,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import { CalciteFlowNode, calciteNodeTypes } from "../../../components/CalciteFlowNode.tsx";
import { WiringFlowNode } from "../../../components/WiringFlowNodes.tsx";
import { CATEGORY_COLORS, type buildFlowGraph, type FlowEdgeRunState } from "../../../lib/flow-graph.ts";
import { flowEdgeRenderType } from "../../../lib/edge-routing.ts";
import { pickLocale, useLocale, type LocaleId } from "../../../lib/i18n.ts";
import { UiIcon } from "../../../components/icons.tsx";
import { GROUP_COLORS, hexToRgba } from "../interaction/canvas-selection.ts";
import { LINE, type CalciteGroupNodeType, type RelayPeekArcItem } from "./canvas-types.ts";

const CalciteGroupNode = memo(function CalciteGroupNode({ data }: NodeProps<CalciteGroupNodeType>) {
  const [locale] = useLocale();
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState(data.title);
  useEffect(() => {
    if (!editing) setDraftTitle(data.title);
  }, [data.title, editing]);

  const accent = data.color || GROUP_COLORS[0];
  const commitTitle = () => {
    setEditing(false);
    const trimmed = draftTitle.trim();
    if (trimmed && trimmed !== data.title) data.onRename(trimmed);
    else setDraftTitle(data.title);
  };

  return (
    <div
      className="calcite-group-frame"
      data-testid={`group-frame-${data.groupId}`}
      style={{
        borderColor: hexToRgba(accent, 0.45),
        backgroundColor: hexToRgba(accent, 0.06),
      }}
    >
      <div
        className="calcite-group-frame-head"
        style={{
          backgroundColor: hexToRgba(accent, 0.11),
          borderBottomColor: hexToRgba(accent, 0.2),
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          setEditing(true);
        }}
      >
        {editing ? (
          <input
            type="text"
            autoFocus
            className="nodrag nowheel"
            data-testid={`group-title-input-${data.groupId}`}
            value={draftTitle}
            onMouseDown={(e) => e.stopPropagation()}
            onChange={(e) => setDraftTitle(e.target.value)}
            onBlur={commitTitle}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) commitTitle();
              else if (e.key === "Escape") {
                setDraftTitle(data.title);
                setEditing(false);
              }
            }}
            style={{
              flex: 1,
              minWidth: 0,
              border: `1px solid ${hexToRgba(accent, 0.55)}`,
              borderRadius: 5,
              background: "var(--surface-1)",
              padding: "1px 6px",
              fontSize: 11.5,
              fontWeight: 700,
              color: "var(--text-1, #17171A)",
              outline: "none",
            }}
          />
        ) : (
          <span
            className="calcite-group-frame-title"
            title={pickLocale(
              locale,
              "双击修改阶段分组标题，拖动顶栏可连同框内节点一起平移",
              "Double-click to rename stage group; drag header to move nodes together",
            )}
            style={{ color: `color-mix(in srgb, ${accent} 55%, var(--text-1, #17171A))` }}
          >
            {data.title}
          </span>
        )}
        <span className="calcite-group-frame-actions">
          <button
            type="button"
            className="nodrag nopan calcite-group-color-dot"
            data-testid={`group-color-${data.groupId}`}
            title={pickLocale(locale, "切换分组色", "Cycle group color")}
            aria-label={pickLocale(locale, "切换分组色", "Cycle group color")}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              data.onCycleColor();
            }}
            style={{ backgroundColor: accent }}
          />
          <button
            type="button"
            className="nodrag nopan calcite-group-ungroup-btn"
            data-testid={`group-ungroup-${data.groupId}`}
            title={pickLocale(locale, "取消分组（保留框内所有节点）", "Ungroup (keeps all nodes)")}
            aria-label={pickLocale(locale, "取消分组", "Ungroup")}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              data.onUngroup();
            }}
          >
            <UiIcon name="close" size={11} />
          </button>
        </span>
      </div>
    </div>
  );
});

const flowNodeTypes: NodeTypes = {
  ...calciteNodeTypes,
  wiring: WiringFlowNode,
  calciteGroup: CalciteGroupNode,
} as unknown as NodeTypes;


function estimatePortalPillWidth(label: string): number {
  let w = 0;
  for (const ch of label) {
    w += ch.charCodeAt(0) > 0x7f ? 10.5 : 6.2;
  }
  return Math.max(36, Math.round(w + 18));
}

/** 方案 C：悬停/选中传送门（收线盒/出线盒）时的轻量定向光弧引导叠层（单调二次拱弧 + 方向箭头 + 轻徽标，永不外凸回钩）。 */
const RelayPeekOverlay = memo(function RelayPeekOverlay({
  arcs,
}: {
  arcs: RelayPeekArcItem[];
}) {
  const { x, y, zoom } = useViewport();
  if (arcs.length === 0) return null;
  return (
    <svg className="wiring-peek-overlay" data-testid="wiring-peek-overlay" aria-hidden="true">
      <g transform={`translate(${x}, ${y}) scale(${zoom})`}>
        {arcs.map((arc) => {
          const pillW = arc.portalLabel ? estimatePortalPillWidth(arc.portalLabel) : 0;
          return (
            <g key={arc.id} data-testid={`wiring-peek-arc-${arc.id}`}>
              <path d={arc.d} className="wiring-peek-arc-glow" stroke={arc.color} />
              <path d={arc.d} className="wiring-peek-arc" stroke={arc.color} />
              {/* 起点：收线盒发射光点 */}
              <circle cx={arc.x1} cy={arc.y1} r={3.8} fill={arc.color} opacity={0.9} />
              <circle cx={arc.x1} cy={arc.y1} r={7.2} fill="none" stroke={arc.color} strokeWidth={1.2} opacity={0.35} />
              {/* 终点：精确沿切线指向出线盒的传送门方向箭头 */}
              <g transform={`translate(${arc.x2.toFixed(1)}, ${arc.y2.toFixed(1)}) rotate(${arc.arrowAngleDeg.toFixed(1)})`}>
                <polygon points="0,0 -9,-4.2 -6.5,0 -9,4.2" fill={arc.color} opacity={0.92} />
              </g>
              {/* 弧顶极轻量传送门标识 */}
              {arc.portalLabel && (
                <g transform={`translate(${arc.midX.toFixed(1)}, ${arc.midY.toFixed(1)})`} className="wiring-peek-label-group">
                  <rect
                    x={-pillW / 2}
                    y={-10}
                    width={pillW}
                    height={20}
                    rx={10}
                    className="wiring-peek-badge-bg"
                    stroke={arc.color}
                  />
                  <text
                    x={0}
                    y={3.5}
                    textAnchor="middle"
                    className="wiring-peek-badge-text"
                    fill={arc.color}
                  >
                    {arc.portalLabel}
                  </text>
                </g>
              )}
            </g>
          );
        })}
      </g>
    </svg>
  );
});

/**
 * 双阶段 GPU 缩放控制器（零 React state / 零重渲染）：
 * - 缩放或平移开始时立刻给画布容器挂 `data-interacting="true"`，触发 GPU 合成层 (`will-change: transform`)
 *   并暂停节点命中测试与过渡动画，实现 60–120fps 纯 GPU 缩放；
 * - 停手 150ms 后自动卸载 `data-interacting`，让 Chromium 按最终缩放比重新光栅化高清矢量 Markdown 文字。
 */
const CanvasGpuZoomController = memo(function CanvasGpuZoomController({
  canvasRef,
}: {
  canvasRef: RefObject<HTMLDivElement | null>;
}) {
  const { getZoom } = useReactFlow();
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const syncZoomLod = useCallback(
    (zoom: number) => {
      const el = canvasRef.current;
      if (!el) return;
      const nextLod = zoom < 0.45 ? "low" : "";
      if ((el.dataset.zoomLod ?? "") !== nextLod) {
        if (nextLod) el.dataset.zoomLod = nextLod;
        else delete el.dataset.zoomLod;
      }
    },
    [canvasRef],
  );

  const scheduleSettle = useCallback(() => {
    if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = setTimeout(() => {
      settleTimerRef.current = null;
      const el = canvasRef.current;
      if (el && el.dataset.interacting) {
        delete el.dataset.interacting;
      }
    }, 150);
  }, [canvasRef]);

  const markInteracting = useCallback((vp?: { zoom?: number }) => {
    const el = canvasRef.current;
    if (el && el.dataset.interacting !== "true") {
      el.dataset.interacting = "true";
    }
    if (typeof vp?.zoom === "number") {
      syncZoomLod(vp.zoom);
    }
    scheduleSettle();
  }, [canvasRef, scheduleSettle, syncZoomLod]);

  useOnViewportChange({
    onStart: markInteracting,
    onChange: markInteracting,
    onEnd: (vp) => {
      syncZoomLod(vp.zoom);
      scheduleSettle();
    },
  });

  useEffect(() => {
    syncZoomLod(getZoom());
  }, [getZoom, syncZoomLod]);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent): void => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".nowheel")) return;
      markInteracting();
    };
    el.addEventListener("wheel", onWheel, { passive: true, capture: true });
    return () => {
      el.removeEventListener("wheel", onWheel, true);
      if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
      if (el.dataset.interacting) delete el.dataset.interacting;
      if (el.dataset.zoomLod) delete el.dataset.zoomLod;
    };
  }, [canvasRef, markInteracting]);

  return null;
});

/** 独立订阅整数缩放百分比，避免滚轮缩放每帧触发整棵 4500 行 FlowCanvas 重渲染，纯平移时连自身都不重渲染。 */
const ZoomPercentButton = memo(function ZoomPercentButton({
  onReset,
  compactDock = false,
}: {
  onReset: () => void;
  compactDock?: boolean;
}) {
  const [locale] = useLocale();
  const { getZoom } = useReactFlow();
  const [zoomPct, setZoomPct] = useState<number>(() => Math.round(getZoom() * 100));
  useOnViewportChange({
    onChange: (vp) => {
      const next = Math.round(vp.zoom * 100);
      setZoomPct((prev) => (prev === next ? prev : next));
    },
  });
  return (
    <button
      type="button"
      className={compactDock ? "canvas-dock-icon-btn" : "btn tiny"}
      title={pickLocale(locale, "重置为 100%", "Reset to 100%")}
      aria-label={pickLocale(locale, `当前缩放 ${zoomPct}%，点击重置为 100%`, `Zoom ${zoomPct}%, click to reset to 100%`)}
      onClick={onReset}
      style={
        compactDock
          ? { width: "auto", minWidth: 42, padding: "0 6px", fontSize: 11, fontWeight: 600, fontFamily: "var(--mono, monospace)" }
          : { minWidth: 46, fontFamily: "var(--mono, monospace)" }
      }
    >
      {zoomPct}%
    </button>
  );
});


function edgeStroke(edge: XYEdge): string {
  if (edge.className?.includes("diff-deleted")) return "var(--coral)";
  if (edge.className?.includes("diff-added")) return "var(--green)";
  const data = edge.data as { kind?: string; flowState?: FlowEdgeRunState } | undefined;
  const flowState = data?.flowState ?? "idle";
  if (flowState === "flowing") return "var(--warn-ink)";
  if (flowState === "traversed") return "var(--green)";
  if (flowState === "blocked") return "var(--yellow)";
  if (flowState === "failed") return "var(--red)";
  const kind = data?.kind;
  if (kind === "reject") return "var(--coral)";
  if (kind === "error") return "var(--yellow)";
  if (edge.className?.includes("edge-active")) return "var(--warn-ink)";
  return "var(--edge-default)";
}

const ManagementRelationEdge = memo(function ManagementRelationEdge(props: EdgeProps) {
  const { id, sourceX, sourceY, targetX, targetY, style, markerStart, markerEnd, label } = props;
  // 管理位关系不是上下级箭头：直线连接球面最近点，两端同标记，语义由权属元数据决定。
  // 两端各留 9px 让双箭头落在 socket 圆点外侧，而不是被端口/球面遮住。
  const dx = targetX - sourceX;
  const dy = targetY - sourceY;
  const length = Math.hypot(dx, dy);
  const inset = length > 0 ? Math.min(9, length * 0.18) : 0;
  const startX = length > 0 ? sourceX + (dx / length) * inset : sourceX;
  const startY = length > 0 ? sourceY + (dy / length) * inset : sourceY;
  const endX = length > 0 ? targetX - (dx / length) * inset : targetX;
  const endY = length > 0 ? targetY - (dy / length) * inset : targetY;
  const [edgePath, labelX, labelY] = getStraightPath({
    sourceX: startX,
    sourceY: startY,
    targetX: endX,
    targetY: endY,
  });
  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        markerStart={markerStart ?? markerEnd}
        markerEnd={markerEnd}
        style={style}
      />
      {label && (
        <EdgeLabelRenderer>
          <div
            className="calcite-edge-label nodrag nopan"
            style={{
              position: "absolute",
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              pointerEvents: "none",
            }}
          >
            {label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
});

const RejectLoopEdge = memo(function RejectLoopEdge(props: EdgeProps) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, style, markerEnd, label } = props;
  const isReturnLoop = (props.data as { kind?: string } | undefined)?.kind === "return";
  let edgePath: string;
  let labelX: number;
  let labelY: number;

  if (targetX <= sourceX + 24) {
    // 外绕下方平滑双贝塞尔弧，彻底避免 REJECT / RETURN 回流线斜穿节点卡片。
    const dropY = Math.max(sourceY, targetY) + 126;
    const midX = (sourceX + targetX) / 2;
    edgePath = `M ${sourceX} ${sourceY} C ${sourceX + 76} ${sourceY}, ${sourceX + 64} ${dropY}, ${midX} ${dropY} S ${targetX - 76} ${targetY}, ${targetX} ${targetY}`;
    labelX = midX;
    labelY = dropY;
  } else {
    [edgePath, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  }

  return (
    <>
      <BaseEdge id={id} path={edgePath} markerEnd={markerEnd} style={style} />
      {label && (
        <EdgeLabelRenderer>
          <div
            style={
              isReturnLoop
                ? {
                    position: "absolute",
                    transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
                    pointerEvents: "none",
                    background: "color-mix(in srgb, var(--accent) 14%, var(--surface-1))",
                    color: "var(--accent)",
                    border: "1px solid color-mix(in srgb, var(--accent) 44%, var(--border))",
                    borderRadius: 999,
                    padding: "2px 8px",
                    fontSize: 10,
                    fontWeight: 700,
                    whiteSpace: "nowrap",
                    boxShadow: "var(--shadow-sm)",
                  }
                : {
                    position: "absolute",
                    transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
                    pointerEvents: "none",
                    background: "color-mix(in srgb, var(--coral) 15%, var(--surface-1))",
                    color: "color-mix(in srgb, var(--red) 36%, var(--text-1))",
                    border: "1px solid color-mix(in srgb, var(--coral) 46%, var(--border))",
                    borderRadius: 999,
                    padding: "2px 8px",
                    fontSize: 10,
                    fontWeight: 700,
                    whiteSpace: "nowrap",
                    boxShadow: "0 2px 6px rgba(180,35,24,.10)",
                  }
            }
          >
            {label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
});

const calciteEdgeTypes: EdgeTypes = {
  rejectLoop: RejectLoopEdge,
  management: ManagementRelationEdge,
};

const EDGE_LABEL_EN_EXACT: Record<string, string> = {
  "正常流转": "Required",
  "可选参考": "Optional",
  "条件分支": "Conditional",
  "打回重做": "Reject",
  "出错时": "On Error",
  "监督": "Supervise",
  "汇报": "Report",
  "管辖": "Govern",
  "服从": "Obey",
  "协作": "Collab",
  "任务": "Task",
  "调度": "Dispatch",
  "关联": "Link",
};

function localizeEdgeLabel(raw: string | undefined, locale: LocaleId): string | undefined {
  if (!raw || locale !== "en-US") return raw;
  const exact = EDGE_LABEL_EN_EXACT[raw];
  if (exact) return exact;
  if (raw.endsWith(" · 新增")) {
    const prefix = raw.slice(0, -5);
    return `${EDGE_LABEL_EN_EXACT[prefix] ?? prefix} · Added`;
  }
  if (raw.endsWith(" · 删除")) {
    const prefix = raw.slice(0, -5);
    return `${EDGE_LABEL_EN_EXACT[prefix] ?? prefix} · Removed`;
  }
  const attn = /^注意力\s+(\d+%)\s*·\s*(全文|摘要|屏蔽)$/.exec(raw);
  if (attn) {
    const tier = attn[2] === "全文" ? "Full" : attn[2] === "摘要" ? "Summary" : "Muted";
    return `Attention ${attn[1]} · ${tier}`;
  }
  return raw;
}

function toXYEdge(
  edge: ReturnType<typeof buildFlowGraph>["edges"][number],
  selected: boolean,
  locale: LocaleId = "zh-CN",
): XYEdge {
  const kind = edge.data.kind;
  const flowState: FlowEdgeRunState = edge.data.flowState ?? "idle";
  const base: XYEdge = {
    id: edge.id,
    source: edge.source,
    target: edge.target,
    sourceHandle: edge.sourceHandle,
    targetHandle: edge.targetHandle,
    type: flowEdgeRenderType(kind, edge.type),
    animated: edge.data.diffState === "added" || flowState === "flowing",
    label: localizeEdgeLabel(edge.label, locale),
    className: edge.className,
    zIndex: edge.zIndex,
    selected,
    data: edge.data,
  };
  const stroke = edgeStroke(base);
  const isGovernanceLine = edge.type === "management";
  const governanceStroke =
    isGovernanceLine && flowState === "idle" && kind !== "reject" && kind !== "error"
      ? "var(--violet)"
      : stroke;
  const strokeWidth =
    flowState === "flowing"
      ? 2.6
      : flowState === "failed"
        ? 2.4
        : flowState === "traversed"
          ? 2.3
          : flowState === "blocked"
            ? 2.2
            : flowState === "pending"
              ? 1.4
              : isGovernanceLine
                ? 1.8
                : kind === "reject"
                  ? 2
                  : 1.5;
  const strokeDasharray =
    flowState === "flowing"
      ? "8 6"
      : flowState === "blocked"
        ? "6 4"
        : flowState === "traversed" || flowState === "failed"
          ? undefined
          : kind === "reject"
            ? "8 5"
            : kind === "error"
              ? "5 4"
              : undefined;
  const opacity = edge.className?.includes("diff-deleted")
    ? 0.4
    : flowState === "pending"
      ? 0.32
      : 1;
  return {
    ...base,
    ...(kind === "reject" ? { pathOptions: { curvature: 0.42 } } : {}),
    style: {
      stroke: governanceStroke,
      strokeWidth,
      strokeDasharray,
      opacity,
    },
    markerEnd: { type: MarkerType.ArrowClosed, color: governanceStroke, width: 17, height: 17 },
    // 治理关系不是单向汇报：两端都挂同型箭头，语义由 authority 元数据决定。
    ...(isGovernanceLine
      ? { markerStart: { type: MarkerType.ArrowClosed, color: governanceStroke, width: 17, height: 17 } }
      : {}),
    labelStyle: {
      fill:
        kind === "reject"
          ? "color-mix(in srgb, var(--coral) 40%, var(--text-1))"
          : kind === "error"
            ? "color-mix(in srgb, var(--warn-ink) 40%, var(--text-1))"
            : isGovernanceLine
              ? "color-mix(in srgb, var(--violet) 42%, var(--text-1))"
              : "var(--text-2)",
      fontSize: 9.5,
      fontWeight: 700,
    },
    labelBgStyle: {
      fill: "var(--surface-1)",
      fillOpacity: 0.94,
      stroke: isGovernanceLine ? "color-mix(in srgb, var(--violet) 34%, var(--border))" : LINE,
      strokeWidth: 1,
    },
    labelBgPadding: [5, 3],
    labelBgBorderRadius: 6,
  };
}


export {
  CalciteGroupNode,
  CanvasGpuZoomController,
  ManagementRelationEdge,
  RejectLoopEdge,
  RelayPeekOverlay,
  ZoomPercentButton,
  calciteEdgeTypes,
  edgeStroke,
  estimatePortalPillWidth,
  flowNodeTypes,
  toXYEdge,
};
