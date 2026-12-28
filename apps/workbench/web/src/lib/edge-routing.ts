/**
 * 节点连线几何路由（水平端口切线 S 曲线 + 反向/回流外绕平滑双贝塞尔）。
 *
 * 规则：
 * 1. 前向边（dx >= 32 且非回流）：采用水平出口/入口切线 S 曲线（c1y=y1, c2y=y2），绝不斜切穿入节点身体。
 * 2. 反向/紧邻/回流边（dx < 32）：采用 C1 连续双三次贝塞尔外绕路径，从右侧水平伸出、沿节点间空隙走廊或外侧安全高度绕行、
 *    再从目标左侧水平切入，标签锚定在水平中点顶点，彻底杜绝穿脸与标签堆叠。
 * 3. 多条同对节点边或同向多边按序号分配独立垂直泳道，防止曲线与标签重叠。
 */
import type { EdgeDef, EdgeKind, LayoutEntry } from "../types.ts";

export interface EdgeGeometryResult {
  d: string;
  lx: number;
  ly: number;
  label: string;
  labelW: number;
  routedOutside: boolean;
}

// ═══════════════════════════════════════════════════════════════════════
// Wave 4 · W4-5 连线方向箭头
// ═══════════════════════════════════════════════════════════════════════

/** 箭头尖端沿切线相对路径终点的回缩量（4–6px，精准贴靠端口不扎进卡片）。 */
export const ARROW_INSET_PX = 5;

/**
 * XYFlow 渲染边类型：reject 回流优先；治理/权属关系必须走专用 management
 * 直线边（双端箭头），不能回退成普通 bezier。
 */
export function flowEdgeRenderType(
  kind: string | undefined,
  graphEdgeType: string | undefined,
): "rejectLoop" | "management" | "bezier" {
  if (kind === "reject" || kind === "return") return "rejectLoop";
  if (graphEdgeType === "management") return "management";
  return "bezier";
}

export interface ArrowMarkerGeometry {
  /** SVG `<marker>` 的 viewBox（以尖端所在高度为 y=0）。 */
  viewBox: string;
  markerWidth: number;
  markerHeight: number;
  /** 与路径终点对齐的 marker 参考点 x；比 tipX 大 inset，尖端因此回缩。 */
  refX: number;
  refY: number;
  /** 箭头尖端在 viewBox 内的 x。 */
  tipX: number;
}

/**
 * 所有路由（前向 S 曲线与外绕双贝塞尔）终点都沿 +x 水平切入左侧端口，
 * 因此只需把 marker 的 refX 相对尖端右移 inset，尖端即沿切线回缩 inset。
 * 返回的 viewBox 以 `0 -height/2` 起始，箭头多边形 `M0 -3.2 LtipX 0 L0 3.2 Z`。
 */
export function arrowMarkerGeometry(insetPx: number = ARROW_INSET_PX): ArrowMarkerGeometry {
  const inset = Math.min(6, Math.max(4, Number.isFinite(insetPx) ? insetPx : ARROW_INSET_PX));
  const width = 9;
  const height = 8;
  const tipX = width;
  return {
    viewBox: `0 ${-height / 2} ${width} ${height}`,
    markerWidth: width,
    markerHeight: height,
    refX: tipX + inset,
    refY: 0,
    tipX,
  };
}

/** 箭头 marker 的颜色分组（GraphCanvas 的 `<defs>` 与样式单一来源）。 */
export const ARROW_MARKER_KINDS = [
  { id: "calcite-arrow", fill: "#8f97a7" },
  { id: "calcite-arrow-blue", fill: "#5f9bce" },
  { id: "calcite-arrow-reject", fill: "#d66058" },
  { id: "calcite-arrow-error", fill: "#ff5a3c" },
  { id: "calcite-arrow-live", fill: "#f5c451" },
] as const;

/**
 * 边 → marker id：运行中高亮黄、REJECT 红、ERROR 珊瑚、CONDITIONAL 蓝、其余灰。
 * 返回可直接用于 `markerEnd` 的 `url(#id)`。
 */
export function markerEndForEdge(kind: EdgeKind, live = false): string {
  const id = live
    ? "calcite-arrow-live"
    : kind === "reject"
      ? "calcite-arrow-reject"
      : kind === "error"
        ? "calcite-arrow-error"
        : kind === "conditional"
          ? "calcite-arrow-blue"
          : "calcite-arrow";
  return `url(#${id})`;
}

export function computeEdgeGeometry(
  edge: EdgeDef,
  activeEdges: EdgeDef[],
  getBox: (uid: string) => LayoutEntry,
): EdgeGeometryResult {
  const a = getBox(edge.from);
  const b = getBox(edge.to);
  const x1 = a.x + a.w;
  const y1 = a.y + a.h / 2;
  const x2 = b.x;
  const y2 = b.y + b.h / 2;
  const dx = x2 - x1;
  const dy = y2 - y1;

  const label =
    edge.label ??
    (edge.kind === "conditional" ? `* ${edge.conditionRoute ?? "?"}` : edge.kind.toUpperCase());
  const labelW = Math.max(46, label.length * 6 + 14);

  // 同向平行边序号（处理同一对 (from, to) 之间多条边）
  const sameDir = activeEdges
    .filter((e) => e.from === edge.from && e.to === edge.to)
    .sort((u, v) => u.id.localeCompare(v.id));
  const sameIdx = Math.max(0, sameDir.findIndex((e) => e.id === edge.id));
  const sameCenterOffset = (sameIdx - (sameDir.length - 1) / 2) * 34;

  // 是否存在反向兄弟边 (to -> from)
  const hasOpposite = activeEdges.some(
    (other) => other.id !== edge.id && other.from === edge.to && other.to === edge.from,
  );

  // ── 情形 1：标准前向/微错位边（dx >= -16 且非 reject：平滑水平切线 S 曲线，绝不产生顶部的“耳环回折”） ──
  const isForward = dx >= -16 && edge.kind !== "reject";
  if (isForward) {
    const handle = Math.max(48, Math.min(200, Math.max(dx * 0.48, Math.abs(dy) * 0.32)));
    // 若存在反向兄弟边或同向多边，略微错开中间弧高保持清晰分离
    const laneShift = sameCenterOffset + (hasOpposite ? -18 : 0);
    const c1x = x1 + handle;
    const c1y = y1 + laneShift * 0.5;
    const c2x = x2 - handle;
    const c2y = y2 + laneShift * 0.5;

    // 真实三次贝塞尔中点（t = 0.5）
    const lx = 0.125 * x1 + 0.375 * c1x + 0.375 * c2x + 0.125 * x2;
    const ly = 0.125 * y1 + 0.375 * c1y + 0.375 * c2y + 0.125 * y2;
    return {
      d: `M${x1} ${y1} C${c1x} ${c1y} ${c2x} ${c2y} ${x2} ${y2}`,
      lx,
      ly,
      label,
      labelW,
      routedOutside: false,
    };
  }

  // ── 情形 2：反向 / 紧邻 / REJECT 回流边（C1 平滑外绕双贝塞尔，绝不斜穿节点卡片） ──
  const stub = 44 + sameIdx * 16;
  const clearance = 38 + sameIdx * 24;
  const midX = (x1 + x2) / 2;

  const gapBelowA = b.y - (a.y + a.h); // b 严格在 a 下方时的垂直空隙
  const gapAboveA = a.y - (b.y + b.h); // b 严格在 a 上方时的垂直空隙

  let bypassY: number;
  if (edge.kind === "reject") {
    // REJECT 回流优先走两卡片外侧包络（若 b 在下方或同行走上方，避开下方连线）
    const topOutside = Math.min(a.y, b.y) - clearance;
    const bottomOutside = Math.max(a.y + a.h, b.y + b.h) + clearance;
    bypassY = b.y >= a.y - 20 ? topOutside : bottomOutside;
  } else if (gapBelowA >= 36) {
    // 目标严格在下方且有足够垂直走廊（如 质检员 -> 下方交付产物）：从两行中间空隙平滑折回
    bypassY = a.y + a.h + gapBelowA / 2 + sameCenterOffset * 0.5;
  } else if (gapAboveA >= 36) {
    // 目标严格在上方且有足够垂直走廊（如 任务输入 -> 上方规划师）：从两行中间空隙平滑上绕
    bypassY = b.y + b.h + gapAboveA / 2 + sameCenterOffset * 0.5;
  } else {
    // 同行紧邻或反向：优先走两卡片外侧安全通道
    bypassY =
      edge.kind === "error"
        ? Math.max(a.y + a.h, b.y + b.h) + clearance
        : Math.min(a.y, b.y) - clearance;
  }

  // 2 段 C1 连续三次贝塞尔：
  // 段 1：(x1, y1) 水平向右出端口 → 绕至水平中点 (midX, bypassY)
  // 段 2：(midX, bypassY) 水平绕至目标左侧 → 水平向右进入 (x2, y2)
  const d =
    `M${x1} ${y1} ` +
    `C${x1 + stub} ${y1} ${x1 + stub} ${bypassY} ${midX} ${bypassY} ` +
    `C${x2 - stub} ${bypassY} ${x2 - stub} ${y2} ${x2} ${y2}`;

  return {
    d,
    lx: midX,
    ly: bypassY,
    label,
    labelW,
    routedOutside: true,
  };
}
