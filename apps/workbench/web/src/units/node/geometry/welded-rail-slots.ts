/**
 * Node v2.1 · 一体焊接轨槽内部槽位编排、滑轮省略汇流区（`···`）与分类折叠纯算法（零 React/DOM 依赖）。
 */
import type { PortOverflowMode, SocketEdgeSide } from "../../../types.ts";
import type { CompiledSocketSlot, RuntimeSocketSpec } from "./grid-geometry-compiler.ts";

export interface CompiledRailEmptySlot {
  x: number;
  y: number;
  size: number;
}

export interface CompiledRailDockTile {
  id: string;
  kind: "ellipsis-top" | "ellipsis-bottom" | "category-collapsed" | "category-expanded";
  direction: "in" | "out";
  side: SocketEdgeSide;
  x: number;
  y: number;
  cx: number;
  cy: number;
  size: number;
  count: number;
  label: string;
  labelEn: string;
  groupKey?: string;
  dataType?: string;
  portIds: string[];
  portLabels: string[];
}

export interface CompiledRailTrack {
  direction: "in" | "out";
  side: SocketEdgeSide;
  x: number;
  y: number;
  width: number;
  height: number;
  seamX: number;
  seamY1: number;
  seamY2: number;
  /** 水平焊接轨槽（90° / 270° 顶/底轨）的隔离缝坐标。 */
  seamX1?: number;
  seamX2?: number;
  seamY?: number;
  slotSize: number;
  slotPitch: number;
  visibleCapacity: number;
  totalItems: number;
  scrollOffset: number;
  maxScroll: number;
  overflowing: boolean;
  overflowMode: PortOverflowMode;
  emptySlots: CompiledRailEmptySlot[];
  dockTiles: CompiledRailDockTile[];
}

export interface PortCategoryInfo {
  key: string;
  label: string;
  labelEn: string;
  dataType: string;
}

export type RailSlotItem =
  | { kind: "port"; spec: RuntimeSocketSpec }
  | { kind: "category-collapsed"; cat: PortCategoryInfo; groupKey: string; specs: RuntimeSocketSpec[] }
  | { kind: "category-expanded"; cat: PortCategoryInfo; groupKey: string; specs: RuntimeSocketSpec[] };

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function classifyPortCategory(spec: RuntimeSocketSpec): PortCategoryInfo {
  if (spec.isParamSocket) {
    return { key: "param", label: "微参", labelEn: "Params", dataType: "param" };
  }
  const dt = (spec.dataType ?? "any").toLowerCase();
  if (dt === "image" || dt === "video" || dt === "audio") {
    return { key: "media", label: "媒体", labelEn: "Media", dataType: dt };
  }
  if (dt === "json" || dt === "bundle") {
    return { key: "data", label: "数据", labelEn: "Data", dataType: "json" };
  }
  if (dt === "file" || dt === "document") {
    return { key: "file", label: "文档", labelEn: "Files", dataType: "file" };
  }
  if (dt === "text") {
    return { key: "text", label: "文本", labelEn: "Text", dataType: "text" };
  }
  return { key: "any", label: "通用", labelEn: "General", dataType: "any" };
}

export function buildRailItems(
  specs: readonly RuntimeSocketSpec[],
  direction: "in" | "out",
  overflowMode: PortOverflowMode,
  expandedGroups?: ReadonlySet<string>,
): RailSlotItem[] {
  if (overflowMode !== "category_fold" || specs.length <= 1) {
    return specs.map((spec) => ({ kind: "port", spec }));
  }
  const order: string[] = [];
  const buckets = new Map<string, { cat: PortCategoryInfo; specs: RuntimeSocketSpec[] }>();
  for (const spec of specs) {
    const cat = classifyPortCategory(spec);
    let bucket = buckets.get(cat.key);
    if (!bucket) {
      bucket = { cat, specs: [] };
      buckets.set(cat.key, bucket);
      order.push(cat.key);
    }
    bucket.specs.push(spec);
  }
  const items: RailSlotItem[] = [];
  for (const key of order) {
    const bucket = buckets.get(key)!;
    if (bucket.specs.length < 2) {
      items.push({ kind: "port", spec: bucket.specs[0]! });
      continue;
    }
    const groupKey = `${direction}:${key}`;
    if (expandedGroups?.has(groupKey)) {
      items.push({ kind: "category-expanded", cat: bucket.cat, groupKey, specs: bucket.specs });
      for (const s of bucket.specs) items.push({ kind: "port", spec: s });
    } else {
      items.push({ kind: "category-collapsed", cat: bucket.cat, groupKey, specs: bucket.specs });
    }
  }
  return items;
}

export interface LayoutRailResult {
  track: CompiledRailTrack;
  sockets: CompiledSocketSlot[];
}

export function layoutSingleRail(params: {
  direction: "in" | "out";
  side: SocketEdgeSide;
  items: readonly RailSlotItem[];
  railX: number;
  railY: number;
  railW: number;
  railH: number;
  seamX: number;
  seamY?: number;
  slotSize: number;
  slotPitch: number;
  railPadY: number;
  visibleCap: number;
  rawScrollOffset: number;
  overflowMode: PortOverflowMode;
  cellSize: number;
  outerEdgeIndex: number;
}): LayoutRailResult {
  const {
    direction,
    side,
    items,
    railX,
    railY,
    railW,
    railH,
    seamX,
    seamY,
    slotSize,
    slotPitch,
    railPadY,
    visibleCap,
    overflowMode,
    cellSize,
    outerEdgeIndex,
  } = params;

  const isHorizontal = side === "top" || side === "bottom";
  const nx = side === "left" ? -1 : side === "right" ? 1 : 0;
  const ny = side === "top" ? -1 : side === "bottom" ? 1 : 0;

  const slotLeft = (slotIdx: number): number =>
    isHorizontal
      ? Math.round(railX + railPadY + slotIdx * slotPitch)
      : railX + Math.round((railW - slotSize) / 2);
  const slotTop = (slotIdx: number): number =>
    isHorizontal
      ? railY + Math.round((railH - slotSize) / 2)
      : Math.round(railY + railPadY + slotIdx * slotPitch);
  const slotCenterX = (slotIdx: number): number =>
    isHorizontal
      ? Math.round((railX + railPadY + slotIdx * slotPitch + slotSize / 2) * 10) / 10
      : Math.round((railX + railW / 2) * 10) / 10;
  const slotCenterY = (slotIdx: number): number =>
    isHorizontal
      ? Math.round((railY + railH / 2) * 10) / 10
      : Math.round((railY + railPadY + slotIdx * slotPitch + slotSize / 2) * 10) / 10;
  const slotEdgeT = (cx: number, cy: number): number =>
    isHorizontal
      ? (railW > 0 ? clamp((cx - railX) / railW, 0.06, 0.94) : 0.5)
      : (railH > 0 ? clamp((cy - railY) / railH, 0.06, 0.94) : 0.5);

  const sockets: CompiledSocketSlot[] = [];
  const dockTiles: CompiledRailDockTile[] = [];
  const emptySlots: CompiledRailEmptySlot[] = [];

  const pushHiddenPortsToDock = (
    hiddenItems: readonly RailSlotItem[],
    dockSlotIdx: number,
    dockId: string,
    dockKind: "ellipsis-top" | "ellipsis-bottom",
  ) => {
    const cx = slotCenterX(dockSlotIdx);
    const cy = slotCenterY(dockSlotIdx);
    const x = slotLeft(dockSlotIdx);
    const y = slotTop(dockSlotIdx);
    const allSpecs: RuntimeSocketSpec[] = [];
    for (const item of hiddenItems) {
      if (item.kind === "port") allSpecs.push(item.spec);
      else if (item.kind === "category-collapsed") allSpecs.push(...item.specs);
    }
    const edgeT = slotEdgeT(cx, cy);
    for (const s of allSpecs) {
      sockets.push({
        portId: s.portId,
        direction: s.direction,
        side,
        x: cx,
        y: cy,
        nx,
        ny,
        col: Math.floor(cx / cellSize),
        row: Math.floor(cy / cellSize),
        slotIndex: dockSlotIdx,
        edgeIndex: outerEdgeIndex,
        edgeT: Math.round(edgeT * 1000) / 1000,
        isParamSocket: Boolean(s.isParamSocket),
        label: s.label ?? s.portId,
        dataType: s.dataType ?? (s.isParamSocket ? "param" : "any"),
        ...(s.role ? { role: s.role } : {}),
        dockedTo: dockId,
      });
    }
    const isLeading = dockKind === "ellipsis-top";
    dockTiles.push({
      id: dockId,
      kind: dockKind,
      direction,
      side,
      x,
      y,
      cx,
      cy,
      size: slotSize,
      count: allSpecs.length,
      label: isHorizontal
        ? (isLeading ? `左侧隐藏 ${allSpecs.length} 项` : `右侧隐藏 ${allSpecs.length} 项`)
        : (isLeading ? `上方隐藏 ${allSpecs.length} 项` : `下方隐藏 ${allSpecs.length} 项`),
      labelEn: isHorizontal
        ? (isLeading ? `${allSpecs.length} more left` : `${allSpecs.length} more right`)
        : (isLeading ? `${allSpecs.length} more above` : `${allSpecs.length} more below`),
      portIds: allSpecs.map((s) => s.portId),
      portLabels: allSpecs.map((s) => s.label ?? s.portId),
    });
  };

  const placeVisibleItem = (item: RailSlotItem, slotIdx: number) => {
    const cx = slotCenterX(slotIdx);
    const cy = slotCenterY(slotIdx);
    const x = slotLeft(slotIdx);
    const y = slotTop(slotIdx);
    const edgeT = slotEdgeT(cx, cy);
    if (item.kind === "port") {
      const s = item.spec;
      sockets.push({
        portId: s.portId,
        direction: s.direction,
        side,
        x: cx,
        y: cy,
        nx,
        ny,
        col: Math.floor(cx / cellSize),
        row: Math.floor(cy / cellSize),
        slotIndex: slotIdx,
        edgeIndex: outerEdgeIndex,
        edgeT: Math.round(edgeT * 1000) / 1000,
        isParamSocket: Boolean(s.isParamSocket),
        label: s.label ?? s.portId,
        dataType: s.dataType ?? (s.isParamSocket ? "param" : "any"),
        ...(s.role ? { role: s.role } : {}),
        inRailSlot: true,
        railSlotSize: slotSize,
      });
      return;
    }
    const dockId = `cat:${item.groupKey}`;
    if (item.kind === "category-collapsed") {
      for (const s of item.specs) {
        sockets.push({
          portId: s.portId,
          direction: s.direction,
          side,
          x: cx,
          y: cy,
          nx,
          ny,
          col: Math.floor(cx / cellSize),
          row: Math.floor(cy / cellSize),
          slotIndex: slotIdx,
          edgeIndex: outerEdgeIndex,
          edgeT: Math.round(edgeT * 1000) / 1000,
          isParamSocket: Boolean(s.isParamSocket),
          label: s.label ?? s.portId,
          dataType: s.dataType ?? (s.isParamSocket ? "param" : "any"),
          ...(s.role ? { role: s.role } : {}),
          dockedTo: dockId,
        });
      }
    }
    dockTiles.push({
      id: dockId,
      kind: item.kind,
      direction,
      side,
      x,
      y,
      cx,
      cy,
      size: slotSize,
      count: item.specs.length,
      label: item.cat.label,
      labelEn: item.cat.labelEn,
      groupKey: item.groupKey,
      dataType: item.cat.dataType,
      portIds: item.specs.map((s) => s.portId),
      portLabels: item.specs.map((s) => s.label ?? s.portId),
    });
  };

  let effectiveScroll = 0;
  let maxScroll = 0;
  let overflowing = false;

  if (items.length <= visibleCap || visibleCap < 2) {
    items.forEach((item, idx) => placeVisibleItem(item, idx));
    for (let idx = items.length; idx < visibleCap; idx += 1) {
      emptySlots.push({ x: slotLeft(idx), y: slotTop(idx), size: slotSize });
    }
  } else if (visibleCap === 2) {
    // 2 格紧凑窗口：至多显示 1 个真实端口 + 1 个省略汇流槽，杜绝同一 slotIdx 重叠
    overflowing = true;
    maxScroll = Math.max(1, items.length - 1);
    effectiveScroll = clamp(Math.round(params.rawScrollOffset), 0, maxScroll);
    if (effectiveScroll >= maxScroll) {
      pushHiddenPortsToDock(
        items.slice(0, items.length - 1),
        0,
        `ellipsis:${direction}:top`,
        "ellipsis-top",
      );
      placeVisibleItem(items[items.length - 1]!, 1);
    } else {
      placeVisibleItem(items[effectiveScroll]!, 0);
      const hidden = [...items.slice(0, effectiveScroll), ...items.slice(effectiveScroll + 1)];
      pushHiddenPortsToDock(hidden, 1, `ellipsis:${direction}:bottom`, "ellipsis-bottom");
    }
  } else {
    // visibleCap >= 3：每步递增 scroll 严格前推揭示新端口（scroll=0 -> [0..V-2], 0<s<max -> [s+1..s+V-2], max -> 末 V-1 项）
    overflowing = true;
    maxScroll = Math.max(1, items.length - visibleCap);
    effectiveScroll = clamp(Math.round(params.rawScrollOffset), 0, maxScroll);

    if (effectiveScroll === 0) {
      const visibleCount = visibleCap - 1;
      for (let i = 0; i < visibleCount; i += 1) placeVisibleItem(items[i]!, i);
      pushHiddenPortsToDock(
        items.slice(visibleCount),
        visibleCap - 1,
        `ellipsis:${direction}:bottom`,
        "ellipsis-bottom",
      );
    } else if (effectiveScroll >= maxScroll) {
      const visibleCount = visibleCap - 1;
      const startIdx = Math.max(1, items.length - visibleCount);
      pushHiddenPortsToDock(items.slice(0, startIdx), 0, `ellipsis:${direction}:top`, "ellipsis-top");
      const tail = items.slice(startIdx);
      for (let i = 0; i < tail.length; i += 1) placeVisibleItem(tail[i]!, i + 1);
    } else {
      const midCount = visibleCap - 2;
      const startIdx = effectiveScroll + 1;
      pushHiddenPortsToDock(items.slice(0, startIdx), 0, `ellipsis:${direction}:top`, "ellipsis-top");
      for (let i = 0; i < midCount; i += 1) placeVisibleItem(items[startIdx + i]!, i + 1);
      pushHiddenPortsToDock(
        items.slice(startIdx + midCount),
        visibleCap - 1,
        `ellipsis:${direction}:bottom`,
        "ellipsis-bottom",
      );
    }
  }

  const resolvedSeamY = seamY ?? (side === "top" ? railY + railH : railY);

  return {
    track: {
      direction,
      side,
      x: railX,
      y: railY,
      width: railW,
      height: railH,
      seamX,
      seamY1: railY,
      seamY2: railY + railH,
      ...(isHorizontal ? { seamX1: railX, seamX2: railX + railW, seamY: resolvedSeamY } : {}),
      slotSize,
      slotPitch,
      visibleCapacity: visibleCap,
      totalItems: items.length,
      scrollOffset: effectiveScroll,
      maxScroll,
      overflowing,
      overflowMode,
      emptySlots,
      dockTiles,
    },
    sockets,
  };
}
