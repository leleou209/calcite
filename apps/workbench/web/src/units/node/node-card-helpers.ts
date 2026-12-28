/**
 * U03 Node card pure helpers: exposed control normalization/binding,
 * handle positioning geometry, and inner border radius computation.
 */
import { Position } from "@xyflow/react";
import type { ExposedControlDef, ExposedControlOption, Primitive } from "../../types.ts";
import type { FlowHandleSpec } from "../../lib/flow-graph.ts";
import type { LocaleId } from "../../lib/i18n.ts";
import { pickLocale } from "../../lib/i18n.ts";
import type { CompiledNodeGeometry } from "./geometry/grid-geometry-compiler.ts";
import type { ExposedControlValue } from "./node-card-types.ts";

export function normalizeExposedControlOptions(
  options?: readonly (string | ExposedControlOption)[],
): Array<{ value: string; label: string }> {
  if (!Array.isArray(options)) return [];
  const seen = new Set<string>();
  const out: Array<{ value: string; label: string }> = [];
  for (const item of options) {
    const value = typeof item === "string" ? item : String(item?.value ?? "");
    const label = typeof item === "string" ? item : String(item?.label || item?.value || "");
    if (seen.has(value)) continue;
    seen.add(value);
    out.push({ value, label: label || value });
  }
  return out;
}

export function clampExposedControlNumber(
  value: number,
  min?: number,
  max?: number,
  step?: number,
): number {
  let next = Number.isFinite(value) ? value : (typeof min === "number" ? min : 0);
  if (typeof min === "number" && Number.isFinite(min)) next = Math.max(min, next);
  if (typeof max === "number" && Number.isFinite(max)) next = Math.min(max, next);
  if (typeof step === "number" && Number.isFinite(step) && step > 0) {
    const decimals = String(step).includes(".") ? String(step).split(".")[1]!.length : 0;
    if (decimals > 0) {
      next = Number(next.toFixed(Math.min(6, decimals)));
    } else {
      next = Math.round(next);
    }
  }
  return next;
}

export function generateRandomSeed(): number {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return (buf[0]! % 2_147_483_646) + 1;
  }
  return Math.floor(Math.random() * 2_147_483_646) + 1;
}

export function readExposedBindPath(
  config: Record<string, unknown> | undefined,
  bindPath: string | undefined,
): ExposedControlValue | undefined {
  const path = bindPath?.trim();
  if (!path || !config) return undefined;
  let cur: unknown = config;
  if (path.startsWith("chamber:")) {
    const rest = path.slice("chamber:".length);
    const sep = rest.indexOf(":");
    if (sep <= 0) return undefined;
    const innerUid = rest.slice(0, sep).trim();
    const innerPath = rest.slice(sep + 1).trim();
    const subgraph = config.subgraph as { inlineGraph?: { nodes?: Record<string, { overrides?: Record<string, unknown> }> } } | undefined;
    const innerNode = subgraph?.inlineGraph?.nodes?.[innerUid];
    if (!innerNode?.overrides || !innerPath) return undefined;
    cur = innerNode.overrides;
    for (const part of innerPath.split(".")) {
      if (cur === null || typeof cur !== "object") return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
  } else {
    for (const part of path.split(".")) {
      if (cur === null || typeof cur !== "object") return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
  }
  if (typeof cur === "string" || typeof cur === "number" || typeof cur === "boolean") {
    return cur;
  }
  return undefined;
}

export function fallbackValueForControl(control: ExposedControlDef): ExposedControlValue {
  if (control.defaultValue !== undefined) return control.defaultValue;
  switch (control.type) {
    case "boolean":
      return false;
    case "slider":
    case "number":
      return typeof control.min === "number" ? control.min : 0;
    case "seed":
      return 42;
    case "select": {
      const opts = normalizeExposedControlOptions(control.options);
      return opts[0]?.value ?? "";
    }
    case "text":
    case "textarea":
    default:
      return "";
  }
}

export function resolveExposedControlValue(
  control: ExposedControlDef,
  overrideParamValues?: Record<string, ExposedControlValue>,
  defaultParamValues?: Record<string, ExposedControlValue>,
  effectiveConfig?: Record<string, unknown>,
): ExposedControlValue {
  if (overrideParamValues && Object.prototype.hasOwnProperty.call(overrideParamValues, control.key)) {
    const explicit = overrideParamValues[control.key];
    if (explicit !== undefined) return explicit;
  }
  const bound = readExposedBindPath(effectiveConfig, control.bindPath);
  if (bound !== undefined) return bound;
  if (defaultParamValues && Object.prototype.hasOwnProperty.call(defaultParamValues, control.key)) {
    const defVal = defaultParamValues[control.key];
    if (defVal !== undefined) return defVal;
  }
  return fallbackValueForControl(control);
}

export function pseudoNode(uid: string, primitive: Primitive) {
  return {
    uid,
    primitive,
    overrides: {},
    lifecycle: "active" as const,
    execMode: "active" as const,
  };
}

export function handlePositionsFor(orientation: 0 | 90 | 180 | 270): { target: Position; source: Position; vertical: boolean } {
  switch (orientation) {
    case 90:
      return { target: Position.Top, source: Position.Bottom, vertical: true };
    case 180:
      return { target: Position.Right, source: Position.Left, vertical: false };
    case 270:
      return { target: Position.Bottom, source: Position.Top, vertical: true };
    case 0:
    default:
      return { target: Position.Left, source: Position.Right, vertical: false };
  }
}

export function formatPortMetaTags(handle: FlowHandleSpec, locale: LocaleId = "zh-CN"): string {
  const tags: string[] = [];
  if (handle.delivery === "on_demand") tags.push(pickLocale(locale, "按需", "On demand"));
  else if (handle.delivery === "bus_only") tags.push(pickLocale(locale, "总线", "Bus"));
  if (handle.bundleMode === "packet") tags.push(pickLocale(locale, "封包", "Packet"));
  else if (handle.bundleMode === "collection") tags.push(pickLocale(locale, "集合", "Set"));
  return tags.join(" · ");
}

export function handleOffsetStyle(pos: Position, offset: number): Record<string, string | number> {
  if (pos === Position.Left) return { left: -6, top: `calc(50% + ${offset}px)` };
  if (pos === Position.Right) return { right: -6, top: `calc(50% + ${offset}px)` };
  if (pos === Position.Top) return { top: -6, left: `calc(50% + ${offset}px)` };
  return { bottom: -6, left: `calc(50% + ${offset}px)` };
}

export function collapsedHandleOffset(index: number, count: number): number {
  if (count <= 1) return 0;
  const span = Math.min(20, (count - 1) * 10);
  return Math.round(-span / 2 + (span / (count - 1)) * index);
}

/** Spaced collapsed-node port offset (18px center-to-center so 13px handles never physically overlap). */
export function collapsedPortHandleOffset(index: number, count: number): number {
  if (count <= 1) return 0;
  const step = 18;
  const span = (count - 1) * step;
  return Math.round(-span / 2 + step * index);
}

export function computeInnerBorderRadius(outer: number | string, inset = 1.5): number | string {
  if (typeof outer === "number") return Math.max(0, outer - inset);
  return outer.replace(/(\d+(?:\.\d+)?)px/g, (_m, n) => `${Math.max(0, Number(n) - inset)}px`);
}

export interface GeometryBandInsets {
  headerLeft: number;
  headerRight: number;
  bodyLeft: number;
  bodyRight: number;
  bodyBottom: number;
}

/**
 * 根据异形方格轮廓计算顶部标题带与主体内容带的安全左右内边距：
 * - 凸字双翼（convex-wing）：标题与主体居中在中心主核列，左右翼留给端口槽位；
 * - SD 卡切角（sd-card）：仅顶部右侧留 45° 切角避让，主体保留全宽；
 * - T 型顶帽（t-cap）：顶帽全宽，下方主体收束到内缩列。
 */
export function computeGeometryBandInsets(geo: CompiledNodeGeometry | undefined): GeometryBandInsets {
  const zero: GeometryBandInsets = { headerLeft: 0, headerRight: 0, bodyLeft: 0, bodyRight: 0, bodyBottom: 0 };
  if (!geo) return zero;
  if (geo.weldedBody) {
    return {
      headerLeft: geo.weldedBody.leftRailWidth,
      headerRight: geo.weldedBody.rightRailWidth,
      bodyLeft: geo.weldedBody.leftRailWidth,
      bodyRight: geo.weldedBody.rightRailWidth,
      bodyBottom: 0,
    };
  }
  if (!geo.isCustomSilhouette) return zero;
  if (geo.cells.length === 0) {
    const leftInset = Math.max(0, Math.min(Math.round(geo.width * 0.28), Math.round(geo.safeContentRect.x - 6)));
    const rightInset = Math.max(
      0,
      Math.min(Math.round(geo.width * 0.28), Math.round(geo.width - (geo.safeContentRect.x + geo.safeContentRect.w) - 6)),
    );
    const bottomInset = Math.max(
      0,
      Math.min(Math.round(geo.height * 0.22), Math.round(geo.height - (geo.safeContentRect.y + geo.safeContentRect.h) - 6)),
    );
    return {
      headerLeft: leftInset,
      headerRight: rightInset,
      bodyLeft: leftInset,
      bodyRight: rightInset,
      bodyBottom: bottomInset,
    };
  }
  const rowsMap = new Map<number, typeof geo.cells>();
  for (const cell of geo.cells) {
    const list = rowsMap.get(cell.row) ?? [];
    list.push(cell);
    rowsMap.set(cell.row, list);
  }
  const rowIndices = [...rowsMap.keys()].sort((a, b) => a - b);
  const topRow = rowIndices[0]!;
  // 标题带实高 >= 53px；取所有与前 52px 高度相交的网格行之交集，防止 T 型顶帽下沿缺口裁切折叠按钮或右侧徽章
  const headerRows = rowIndices.filter((r) => (r - topRow) * geo.cellSize < 52);
  let headerMinCol = 0;
  let headerMaxCol = geo.cols - 1;
  for (const r of headerRows) {
    const rCells = rowsMap.get(r) ?? [];
    if (rCells.length === 0) continue;
    headerMinCol = Math.max(headerMinCol, Math.min(...rCells.map((c) => c.col)));
    headerMaxCol = Math.min(headerMaxCol, Math.max(...rCells.map((c) => c.col)));
  }
  const topCells = rowsMap.get(topRow) ?? [];
  const topLeftCell = topCells.find((c) => c.col === headerMinCol);
  const topRightCell = topCells.find((c) => c.col === headerMaxCol);
  const headerLeft = headerMinCol * geo.cellSize + (topLeftCell?.chamfer === "tl" ? Math.round(geo.cellSize * 0.55) : 0);
  const headerRight =
    (geo.cols - 1 - headerMaxCol) * geo.cellSize + (topRightCell?.chamfer === "tr" ? Math.round(geo.cellSize * 0.65) : 0);

  const bodyRowIndices = rowIndices.length > 1 ? rowIndices.slice(1) : rowIndices;
  let sharedMinCol = 0;
  let sharedMaxCol = geo.cols - 1;
  for (const r of bodyRowIndices) {
    const rowCells = rowsMap.get(r) ?? [];
    if (rowCells.length === 0) continue;
    sharedMinCol = Math.max(sharedMinCol, Math.min(...rowCells.map((c) => c.col)));
    sharedMaxCol = Math.min(sharedMaxCol, Math.max(...rowCells.map((c) => c.col)));
  }
  if (sharedMinCol > sharedMaxCol) {
    return {
      headerLeft,
      headerRight,
      bodyLeft: Math.max(0, geo.safeContentRect.x - 4),
      bodyRight: Math.max(0, geo.width - (geo.safeContentRect.x + geo.safeContentRect.w) - 4),
      bodyBottom: 0,
    };
  }
  const bottomCells = rowsMap.get(rowIndices[rowIndices.length - 1]!) ?? [];
  const hasBottomChamfer = bottomCells.some((c) => c.chamfer === "bl" || c.chamfer === "br");
  return {
    headerLeft,
    headerRight,
    bodyLeft: sharedMinCol * geo.cellSize,
    bodyRight: (geo.cols - 1 - sharedMaxCol) * geo.cellSize,
    bodyBottom: hasBottomChamfer ? Math.round(geo.cellSize * 0.35) : 0,
  };
}
