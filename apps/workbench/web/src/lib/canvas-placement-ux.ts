/**
 * 画布新手编排与单步试跑体验辅助纯函数。
 *
 * 解决两个高频试用痛点：
 * 1. 从节点库连续点击添加多个节点时，按从左到右流式并排落位（满行自动换行），告别在视口中央叠成“三明治”；
 * 2. 新图尚未整图运行过时点击中间步骤的「▶ 单跑」，自动检测是否存在尚未产出的前置必达步骤，智能升级为 `run_to_node` 连带跑通上游。
 *
 * @author 小P
 */
import type { Prefab, SlotMeta, Topology } from "../types.ts";
import { defaultSizeForNode } from "./canvas-constants.ts";
import { resolveNodeClass } from "./node-kind-registry.ts";
import { resolvePrefabDefaults } from "./prefab-diff.ts";

export interface CanvasBoxRect {
  x: number;
  y: number;
  w?: number;
  h?: number;
}

/** 当前画布视口在**画布坐标系**中的边界；用于避免把新节点落到屏幕外。 */
export interface CanvasViewportBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** 节点与视口边缘的最小留白（画布坐标）。 */
  margin?: number;
}

const DEFAULT_W = 300;
const DEFAULT_H = 190;
const H_GAP = 56;
const V_GAP = 56;
const MAX_ROW_SPAN = 1080;

/**
 * 收集 click-to-add 碰撞检测用的节点矩形：**必须跳过 archived（已删除）节点**。
 * 与 `createNodeAtPoint` 的碰撞图保持一致，否则已删除节点仍会把新节点锚到它右侧/下方。
 */
export function activePlacementRects(
  layout: Readonly<Record<string, CanvasBoxRect>>,
  topologyNodes: Readonly<Record<string, { lifecycle?: string }>> | null | undefined,
): CanvasBoxRect[] {
  const rects: CanvasBoxRect[] = [];
  for (const [uid, rect] of Object.entries(layout)) {
    if (topologyNodes?.[uid]?.lifecycle === "archived") continue;
    rects.push(rect);
  }
  return rects;
}

function boxesOverlap(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number,
  pad = 24,
): boolean {
  return ax < bx + bw + pad && ax + aw + pad > bx && ay < by + bh + pad && ay + ah + pad > by;
}

/**
 * 计算点击节点库（无拖拽精确落点）时的理想落位点（返回节点**中心**坐标）：
 * 1. 视口中心无碰撞 → 直接落视口中心；
 * 2. 视口中心被占用 → 紧接「与视口中心同一行」的最右节点右侧 `+ 56px` 并排（保持工作流从左到右的阅读方向）；
 * 3. 该行超宽、右侧无空位或候选会越出视口边界 → 以视口中心为锚，按行优先就近扫描空位
 *    （优先向右，再向下换行；只有完整落在视口内的候选才可返回）；
 * 4. 上述候选全部落空时，先在视口内做**完整矩形**空位全网格扫描（允许向左/向上/向下），
 *    仍找不到就在视口外紧邻位置找不重叠落点（调用方会最小平移/适配把它带进视野）。
 *
 * 关键约束：锚点始终是**视口中心**而不是全图最右/最下节点——大图里离屏节点不会把新节点甩到视野之外；
 * 且任何阶段的候选都必须用完整节点矩形复检碰撞，绝不返回与 active 节点重叠的落点。
 */
export function computeSequentialPalettePoint(
  viewportCenter: { x: number; y: number },
  occupiedRects: Iterable<CanvasBoxRect>,
  nodeSize: { width?: number; height?: number } = {},
  viewportBounds?: CanvasViewportBounds,
): { x: number; y: number } {
  const nw = Math.max(nodeSize.width ?? DEFAULT_W, 180);
  const nh = Math.max(nodeSize.height ?? DEFAULT_H, 110);
  const stepX = nw + H_GAP;
  const stepY = nh + V_GAP;
  const rects = Array.from(occupiedRects).map((r) => ({
    x: r.x,
    y: r.y,
    w: Math.max(r.w ?? DEFAULT_W, 180),
    h: Math.max(r.h ?? DEFAULT_H, 110),
  }));

  if (rects.length === 0) return viewportCenter;

  const centerTopLeftX = viewportCenter.x - nw / 2;
  const centerTopLeftY = viewportCenter.y - nh / 2;
  const collides = (x: number, y: number): boolean =>
    rects.some((r) => boxesOverlap(x, y, nw, nh, r.x, r.y, r.w, r.h));
  const viewportMargin = Math.max(viewportBounds?.margin ?? 24, 0);
  const fitsViewport = (x: number, y: number): boolean =>
    !viewportBounds ||
    (x >= viewportBounds.left + viewportMargin &&
      y >= viewportBounds.top + viewportMargin &&
      x + nw <= viewportBounds.right - viewportMargin &&
      y + nh <= viewportBounds.bottom - viewportMargin);
  const toCenter = (x: number, y: number): { x: number; y: number } => ({
    x: Math.round(x + nw / 2),
    y: Math.round(y + nh / 2),
  });

  if (!collides(centerTopLeftX, centerTopLeftY)) return viewportCenter;

  // 2. 同行（纵向区间与视口中心行有交叠）最右节点右侧并排，且不超过单行最大跨度。
  const rowMates = rects.filter(
    (r) => r.y < centerTopLeftY + nh + V_GAP && r.y + r.h + V_GAP > centerTopLeftY,
  );
  if (rowMates.length > 0) {
    const rightmost = rowMates.reduce((a, b) => (b.x > a.x ? b : a));
    const candidateX = rightmost.x + rightmost.w + H_GAP;
    if (
      candidateX + nw / 2 - viewportCenter.x <= MAX_ROW_SPAN &&
      !collides(candidateX, rightmost.y) &&
      fitsViewport(candidateX, rightmost.y)
    ) {
      return toCenter(candidateX, rightmost.y);
    }
  }

  // 3. 以视口中心为锚的就近扫描：先向右扩张，再整行下移；找到首个空位即返回。
  for (let row = 0; row < 6; row++) {
    const candidateY = centerTopLeftY + row * stepY;
    for (let col = 0; col < 4; col++) {
      const candidateX = centerTopLeftX + col * stepX;
      if (!collides(candidateX, candidateY) && fitsViewport(candidateX, candidateY)) {
        return toCenter(candidateX, candidateY);
      }
    }
  }

  // 4. 首选兜底：视口中心行最右节点右侧，并 clamp 到视口内（保留边距）。
  const bounds = viewportBounds
    ? (() => {
        const minX = viewportBounds.left + viewportMargin;
        const minY = viewportBounds.top + viewportMargin;
        return {
          minX,
          minY,
          maxX: Math.max(minX, viewportBounds.right - viewportMargin - nw),
          maxY: Math.max(minY, viewportBounds.bottom - viewportMargin - nh),
        };
      })()
    : undefined;
  const clampX = (value: number): number =>
    bounds ? Math.min(Math.max(value, bounds.minX), bounds.maxX) : value;
  const clampY = (value: number): number =>
    bounds ? Math.min(Math.max(value, bounds.minY), bounds.maxY) : value;
  const fallbackX = clampX(rects.reduce((max, r) => Math.max(max, r.x + r.w), centerTopLeftX) + H_GAP);
  const fallbackY = clampY(centerTopLeftY);

  /** 从候选集中选距视口中心最近的**完整矩形**空位（碰撞复检包含 24px 间距）。 */
  const nearestEmptyCandidate = (
    candidates: Array<{ x: number; y: number }>,
  ): { x: number; y: number } | null => {
    let best: { x: number; y: number } | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const candidate of candidates) {
      if (collides(candidate.x, candidate.y)) continue;
      const dx = candidate.x + nw / 2 - viewportCenter.x;
      const dy = candidate.y + nh / 2 - viewportCenter.y;
      const dist = dx * dx + dy * dy;
      if (dist < bestDist) {
        bestDist = dist;
        best = candidate;
      }
    }
    return best;
  };

  // 4a. clamp 后完整矩形仍不重叠 → 沿用既有边界钳制结果。
  if (!collides(fallbackX, fallbackY)) return toCenter(fallbackX, fallbackY);

  // 4b. 否则在视口内做全网格空位扫描：允许向左/向上/向下，不再只从视口中心向右下扩张。
  //     起点取视口左上 + 边距，并补齐右/下边界对齐候选，避免窄视口漏掉可落位槽。
  if (bounds && viewportBounds) {
    const xs = new Set<number>();
    for (let x = bounds.minX; x <= bounds.maxX + 0.5; x += stepX) xs.add(x);
    xs.add(bounds.maxX);
    const ys = new Set<number>();
    for (let y = bounds.minY; y <= bounds.maxY + 0.5; y += stepY) ys.add(y);
    ys.add(bounds.maxY);
    // 视口内紧邻 active 节点的空位边界（右侧/左侧/下方/上方）也纳入候选，
    // 避免固定网格步长恰好跨过窄空位。
    const nearRects = rects.filter(
      (r) =>
        r.x < viewportBounds.right + nw + H_GAP &&
        r.x + r.w > viewportBounds.left - nw - H_GAP &&
        r.y < viewportBounds.bottom + nh + V_GAP &&
        r.y + r.h > viewportBounds.top - nh - V_GAP,
    );
    for (const r of nearRects) {
      xs.add(r.x + r.w + H_GAP);
      xs.add(r.x - nw - H_GAP);
      ys.add(r.y + r.h + V_GAP);
      ys.add(r.y - nh - V_GAP);
    }
    const inViewport: Array<{ x: number; y: number }> = [];
    for (const y of ys) {
      if (y < bounds.minY || y > bounds.maxY) continue;
      for (const x of xs) {
        if (x < bounds.minX || x > bounds.maxX) continue;
        inViewport.push({ x, y });
      }
    }
    const bestInside = nearestEmptyCandidate(inViewport);
    if (bestInside) return toCenter(bestInside.x, bestInside.y);
  }

  // 4c. 视口内已无完整空位：在视口外侧紧邻位置找不重叠落点（右侧/下方/左侧/上方），
  //     调用方 `ensureClickAddedNodeVisible` 会最小平移/适配把节点带进视野；
  //     绝不返回与 active 节点重叠的候选。
  const outsideCandidates: Array<{ x: number; y: number }> = [];
  if (bounds) {
    outsideCandidates.push(
      { x: bounds.maxX + H_GAP, y: fallbackY },
      { x: fallbackX, y: bounds.maxY + V_GAP },
      { x: bounds.minX - nw - H_GAP, y: fallbackY },
      { x: fallbackX, y: bounds.minY - nh - V_GAP },
    );
  }
  // 最终保证：全图最右/最下之外的落点必然与任何 active rect 不重叠。
  const graphRight = rects.reduce((max, r) => Math.max(max, r.x + r.w), centerTopLeftX);
  const graphBottom = rects.reduce((max, r) => Math.max(max, r.y + r.h), centerTopLeftY);
  outsideCandidates.push(
    { x: graphRight + H_GAP, y: fallbackY },
    { x: fallbackX, y: graphBottom + V_GAP },
  );
  const outside = nearestEmptyCandidate(outsideCandidates) ?? outsideCandidates[0]!;
  return toCenter(outside.x, outside.y);
}

/** 沿 `extendsPrefabId` 继承链合并展示尺寸 / 形态（根 → 叶，与 FlowCanvas.resolvePrefabPresentation 对齐）。 */
function mergePlacementPresentation(
  prefab: Prefab,
  prefabsById: Readonly<Record<string, Prefab>>,
): { w?: number; h?: number; shape?: string; aspectRatio?: string } | undefined {
  const chain: Prefab[] = [];
  const visited = new Set<string>();
  let cur: Prefab | undefined = prefab;
  while (cur && !visited.has(cur.id) && chain.length < 16) {
    visited.add(cur.id);
    chain.unshift(cur);
    cur = cur.extendsPrefabId ? prefabsById[cur.extendsPrefabId] : undefined;
  }
  const merged: { w?: number; h?: number; shape?: string; aspectRatio?: string } = {};
  let hasAny = false;
  for (const item of chain) {
    const p = item.presentation;
    if (!p) continue;
    if (p.w !== undefined) { merged.w = p.w; hasAny = true; }
    if (p.h !== undefined) { merged.h = p.h; hasAny = true; }
    if (p.shape !== undefined) { merged.shape = p.shape; hasAny = true; }
    if (p.aspectRatio !== undefined) { merged.aspectRatio = p.aspectRatio; hasAny = true; }
  }
  return hasAny ? merged : undefined;
}

/**
 * 估算 click-to-add 创建节点后的**真实画布尺寸**（碰撞避让与视口 clamp 都用它）：
 * 1. prefab presentation 展示尺寸（含 extends 继承链）优先；
 * 2. 否则按节点语义默认尺寸 —— 与 `createNodeAtPoint` 的 `defaultSizeForNode` 参数同源。
 */
export function estimatePrefabPlacementSize(
  prefab: Prefab,
  prefabsById: Readonly<Record<string, Prefab>>,
): { width: number; height: number } {
  const registered = prefabsById[prefab.id];
  const defaults = registered
    ? resolvePrefabDefaults(prefab.id, prefabsById as Record<string, Prefab>).defaults
    : (prefab.defaults ?? {});
  const presentation = mergePlacementPresentation(prefab, prefabsById);
  const inferredShape =
    presentation?.shape ??
    (prefab.id === "builtin:source-board" ||
    (prefab.primitive === "source" && defaults.source?.mode === "media")
      ? "media"
      : "card");
  const size = defaultSizeForNode({
    primitive: prefab.primitive,
    nodeClass: resolveNodeClass(prefab.primitive, defaults),
    prefabId: prefab.id,
    shape: inferredShape,
    aspectRatio: presentation?.aspectRatio ?? defaults.mediaGen?.aspectRatio,
    bundleMode: defaults.bundleOps?.mode,
    ruleCount: defaults.bundleOps?.rules?.length,
    verifierMode: defaults.verifier?.mode,
    quotaEnabled: defaults.verifier?.quotaLoop?.enabled === true,
    sourceMode: defaults.source?.mode,
  });
  return { width: presentation?.w ?? size.width, height: presentation?.h ?? size.height };
}

function slotHasOutput(meta: SlotMeta | undefined): boolean {
  if (!meta) return false;
  if (meta.latestEntry !== undefined && meta.latestEntry !== null) return true;
  if (meta.pin?.pinned) return true;
  if ((meta as { pinned?: boolean }).pinned) return true;
  return false;
}

function slotIsPinned(meta: SlotMeta | undefined): boolean {
  return Boolean(meta?.pin?.pinned || (meta as { pinned?: boolean } | undefined)?.pinned);
}

/**
 * 判断目标节点是否存在「尚未产出留档也未锁定（Pin）」的**直接**必达上游。
 * 若返回 true，画布上的「▶ 单跑」应自动升级为 `run_to_node`，连带把前置步骤跑到当前节点，
 * 避免新图第一次点单步试跑就撞 `missing_upstream_slot` 错误。
 *
 * 语义必须与后端 `packages/archive/src/staleness.ts` 的 `run_single_node` 校验严格一致：
 * - 只看直接入边（`barrierIncoming` = `required` + `conditional`），不递归到更深上游
 *   （深上游无留档并不影响本次单跑：直接上游有留档即可被复用）；
 * - 跳过 `enabled === false`、`optional` / `reject` / `error` 边；
 * - 跳过已归档（`lifecycle === "archived"`）与静音（`execMode === "mute"`）的上游；
 * - 上游有 `latestEntry` 或处于 Pin 即视为就绪。
 */
export function hasUnreadyRequiredUpstream(
  targetUid: string,
  topology: Topology | null | undefined,
  slotMetaMap: Readonly<Record<string, SlotMeta>> | undefined,
): boolean {
  if (!topology?.nodes[targetUid]) return false;
  for (const edge of Object.values(topology.edges ?? {})) {
    if (edge.enabled === false) continue;
    if (edge.to !== targetUid) continue;
    if (edge.kind !== "required" && edge.kind !== "conditional") continue;
    const upNode = topology.nodes[edge.from];
    if (!upNode || upNode.lifecycle === "archived" || upNode.execMode === "mute") continue;
    const meta = slotMetaMap?.[edge.from];
    if (slotIsPinned(meta) || slotHasOutput(meta)) continue;
    return true;
  }
  return false;
}
