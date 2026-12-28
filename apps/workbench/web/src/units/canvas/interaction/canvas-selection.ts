/**
 * U04 Layer 4 · Placement/collision avoidance, deep equality, exposed control patches & chamber input storage.
 */
import { resolvePrefabPresentationChain } from "../../../lib/node-presentation.ts";
import { deepMergeConfigField, resolvePrefabDefaults } from "../../../lib/prefab-diff.ts";
import { formatPortDataType } from "../../../lib/ui-labels.ts";
import type { LocaleId } from "../../../lib/i18n.ts";
import type { NodePaletteGroupKey } from "../../../lib/node-kind-registry.ts";
import type { LayoutEntry, NodeConfig, NodeInstance, Prefab, PrefabPresentationDefaults } from "../../../types.ts";
import type { ExposedControlDef, ExposedControlValue } from "../../../components/CalciteFlowNode.tsx";

const GROUP_COLORS = ["#64748B", "#2563EB", "#10B981", "#D97706", "#8B5CF6", "#EC4899"] as const;

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return `rgba(100, 116, 139, ${alpha})`;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if ([r, g, b].some(Number.isNaN)) return `rgba(100, 116, 139, ${alpha})`;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

const PALETTE_GROUP_DESC_EN: Readonly<Record<NodePaletteGroupKey, string>> = Object.freeze({
  management: "AI Assistant, commanders, spec analysts & planners",
  inputs: "Task goals, text snippets, images, audio/video & web inputs",
  knowledge: "Knowledge libraries, cabinets, RAG, mistake books, docs & tables",
  triggers: "Event listeners, sensors & automated workflow triggers",
  agents: "AI roles that reason, create media, and control tools",
  judges: "Reviewers, verifiers, and conditional routers",
  scripts: "Built-in data processors, scripts, and test runners",
  control: "Human approvals, bundles, subgraphs, and wiring",
  outputs: "Canvas previews, file writers, and deliveries",
  custom: "Your saved workspace prefabs",
});

function localizePortDataTypeLabel(dt: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatPortDataType(dt);
  switch ((dt ?? "").trim().toLowerCase()) {
    case "text":
      return "Text";
    case "json":
      return "JSON";
    case "image":
      return "Image";
    case "document":
      return "Document / PDF";
    case "video":
      return "Video";
    case "audio":
      return "Audio";
    case "file":
      return "File";
    case "bundle":
      return "Bundle";
    case "any":
    default:
      return "Any";
  }
}

/** ComfyUI 风格半透明阶段分组框（始终垫在节点底层，不拦截框内节点交互）。 */

function chamberTestInputsStorageKey(graphId: string, chamberPath: readonly string[]): string {
  return `calcite.chamberTestInputs:${graphId}:${chamberPath.join("/")}`;
}

function readSavedChamberInputs(graphId: string, chamberPath: readonly string[]): Record<string, string> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(chamberTestInputsStorageKey(graphId, chamberPath));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return null;
  }
}

function writeSavedChamberInputs(graphId: string, chamberPath: readonly string[], inputs: Record<string, string>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(chamberTestInputsStorageKey(graphId, chamberPath), JSON.stringify(inputs));
  } catch (err) {
    /* 忽略隐私模式或配额异常 */
    console.debug("[calcite] failed to persist chamber test inputs", err);
  }
}

function newUid(prefix: string): string {
  const rand = typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${rand}`;
}

/** Track C2 资源引入器 → 画布 的拖拽 MIME（与 FlowCanvas `onDrop` 对齐）。 */

function isPlainObjectLiteral(val: unknown): val is Record<string, unknown> {
  if (typeof val !== "object" || val === null) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/** 受限深度值比较：普通字段按值判等，类实例按引用判等，避免节点内联重建击穿 React.memo。 */
function nodeDataValuesEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (depth >= 4 || typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!nodeDataValuesEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  if (!isPlainObjectLiteral(a) || !isPlainObjectLiteral(b)) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]!;
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    const va = a[k];
    const vb = b[k];
    if (typeof va === "function" || typeof vb === "function") {
      if (Boolean(va) !== Boolean(vb)) return false;
      continue;
    }
    if (!nodeDataValuesEqual(va, vb, depth + 1)) return false;
  }
  return true;
}


export interface OccupiedRectLike {
  x: number;
  y: number;
  w?: number;
  h?: number;
}

/**
 * P1-1：主画布与室节点内部落位防重叠错峰纯函数。
 * 若候选位置 `(basePoint.x, basePoint.y)` 与任意已有活跃节点原点过近（`|dx| < 36 && |dy| < 36`）
 * 或落入已有节点包围盒（默认 `320×220`）的顶部标题区，按步长 `step`（默认 40px）右下错峰，
 * 每 6 步向右换行 `+260px`（最多尝试 36 次），防止连续放置节点叠罗汉或遮挡标题栏/「进入内部 →」按钮。
 */
export function findNonOverlappingPoint(
  basePoint: { x: number; y: number },
  occupiedRects: Iterable<OccupiedRectLike>,
  step = 40,
): { x: number; y: number } {
  const occupied = Array.from(occupiedRects);
  if (occupied.length === 0) return { x: basePoint.x, y: basePoint.y };
  const DEFAULT_BOX_W = 320;
  const DEFAULT_BOX_H = 220;
  const threshold = 36;
  const headerBandH = 36;
  const collides = (x: number, y: number): boolean =>
    occupied.some((rect) => {
      if (Math.abs(rect.x - x) < threshold && Math.abs(rect.y - y) < threshold) {
        return true;
      }
      if (rect.w !== undefined || rect.h !== undefined) {
        const rw = Math.max(rect.w ?? DEFAULT_BOX_W, 120);
        const rh = Math.max(rect.h ?? DEFAULT_BOX_H, 60);
        const bandH = Math.min(rh, headerBandH);
        if (x >= rect.x - 24 && x < rect.x + rw - 24 && y >= rect.y - 24 && y < rect.y + bandH) {
          return true;
        }
      }
      return false;
    });

  if (!collides(basePoint.x, basePoint.y)) {
    return { x: basePoint.x, y: basePoint.y };
  }
  let candidateX = basePoint.x;
  let candidateY = basePoint.y;
  for (let attempt = 1; attempt <= 36; attempt++) {
    const col = Math.floor(attempt / 6);
    const row = attempt % 6;
    candidateX = basePoint.x + col * 260 + row * step;
    candidateY = basePoint.y + row * step;
    if (!collides(candidateX, candidateY)) {
      return { x: candidateX, y: candidateY };
    }
  }
  return { x: candidateX, y: candidateY };
}

/** 沿 `extendsPrefabId` 继承链合并预制件展示默认参数（委托单一事实源 node-presentation.ts）。 */
function resolvePrefabPresentation(
  prefab: Prefab,
  prefabsById: Record<string, Prefab>,
): PrefabPresentationDefaults | undefined {
  return resolvePrefabPresentationChain(prefab, prefabsById);
}

type NodePresentationPatch = Partial<
  Pick<
    LayoutEntry,
    | "shape"
    | "orientation"
    | "aspectRatio"
    | "accentColor"
    | "surfaceColor"
    | "borderRadius"
    | "showPortLabels"
    | "cardSections"
  >
>;

function extractPresentationPatch(
  source?: Partial<LayoutEntry> | PrefabPresentationDefaults,
): NodePresentationPatch {
  if (!source) return {};
  const out: NodePresentationPatch = {};
  if (source.shape !== undefined) out.shape = source.shape;
  if (source.orientation !== undefined) out.orientation = source.orientation;
  if (source.accentColor !== undefined) out.accentColor = source.accentColor;
  if (source.surfaceColor !== undefined) out.surfaceColor = source.surfaceColor;
  if (source.borderRadius !== undefined) out.borderRadius = source.borderRadius;
  if (source.showPortLabels !== undefined) out.showPortLabels = source.showPortLabels;
  if (source.aspectRatio !== undefined) out.aspectRatio = source.aspectRatio;
  if (source.cardSections !== undefined) out.cardSections = [...source.cardSections];
  return out;
}

type NodeConfigWithExposed = Partial<NodeConfig> & {
  exposedControls?: ExposedControlDef[];
  paramValues?: Record<string, ExposedControlValue>;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function setNestedPathValue(base: unknown, parts: readonly string[], value: unknown): unknown {
  if (parts.length === 0) return value;
  const [head, ...rest] = parts;
  const clone: Record<string, unknown> = isPlainRecord(base) ? { ...base } : {};
  clone[head!] = rest.length === 0 ? value : setNestedPathValue(clone[head!], rest, value);
  return clone;
}

function buildExposedControlOverridesPatch(
  targetNode: NodeInstance,
  control: ExposedControlDef,
  nextValue: ExposedControlValue,
  prefabsById: Record<string, Prefab>,
): Record<string, unknown> {
  const { defaults } = resolvePrefabDefaults(targetNode.prefabId, prefabsById);
  const defaultsWithExposed = defaults as NodeConfigWithExposed;
  const overridesWithExposed = targetNode.overrides as NodeConfigWithExposed;
  const nextParamValues: Record<string, ExposedControlValue> = {
    ...(defaultsWithExposed.paramValues ?? {}),
    ...(overridesWithExposed.paramValues ?? {}),
    [control.key]: nextValue,
  };
  const patch: Record<string, unknown> = { paramValues: nextParamValues };
  const bindPath = control.bindPath?.trim();
  if (!bindPath) return patch;

  if (bindPath.startsWith("chamber:")) {
    const rest = bindPath.slice("chamber:".length);
    const sep = rest.indexOf(":");
    if (sep > 0) {
      const innerUid = rest.slice(0, sep).trim();
      const fieldPath = rest.slice(sep + 1).trim();
      const effectiveSubgraph = deepMergeConfigField(
        defaults.subgraph,
        targetNode.overrides.subgraph,
      ) as NodeConfig["subgraph"] | undefined;
      if (innerUid && fieldPath && effectiveSubgraph?.inlineGraph?.nodes?.[innerUid]) {
        const clonedSubgraph = structuredClone(effectiveSubgraph);
        const innerNode = clonedSubgraph.inlineGraph!.nodes[innerUid]!;
        const innerDefaults = resolvePrefabDefaults(innerNode.prefabId, prefabsById).defaults as Record<string, unknown>;
        const innerOverrides = innerNode.overrides as Record<string, unknown>;
        const parts = fieldPath.split(".").filter(Boolean);
        if (parts.length === 1) {
          innerOverrides[parts[0]!] = nextValue;
        } else if (parts.length > 1) {
          const rootKey = parts[0]!;
          const mergedRoot = deepMergeConfigField(innerDefaults[rootKey], innerOverrides[rootKey]);
          innerOverrides[rootKey] = setNestedPathValue(mergedRoot, parts.slice(1), nextValue);
        }
        patch.subgraph = clonedSubgraph;
      }
    }
    return patch;
  }

  const parts = bindPath.split(".").filter(Boolean);
  if (parts.length === 1) {
    patch[parts[0]!] = nextValue;
  } else if (parts.length > 1) {
    const rootKey = parts[0]!;
    const mergedRoot = deepMergeConfigField(
      (defaults as Record<string, unknown>)[rootKey],
      (targetNode.overrides as Record<string, unknown>)[rootKey],
    );
    patch[rootKey] = setNestedPathValue(mergedRoot, parts.slice(1), nextValue);
  }
  return patch;
}


export {
  GROUP_COLORS,
  PALETTE_GROUP_DESC_EN,
  buildExposedControlOverridesPatch,
  chamberTestInputsStorageKey,
  extractPresentationPatch,
  hexToRgba,
  isPlainObjectLiteral,
  isPlainRecord,
  localizePortDataTypeLabel,
  newUid,
  nodeDataValuesEqual,
  readSavedChamberInputs,
  resolvePrefabPresentation,
  setNestedPathValue,
  writeSavedChamberInputs,
  type NodeConfigWithExposed,
  type NodePresentationPatch,
};
