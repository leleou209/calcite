/**
 * 节点外观与呈现单一事实源（Single Source of Truth）。
 *
 * 统一服务 `flow-graph.ts`（主画布渲染）、`FlowCanvas.tsx`（拖放/实例化）与 `PrefabFactory.tsx`（工厂三画布）：
 * - `resolvePrefabPresentationChain`：沿 `extendsPrefabId` 继承链合并 `prefab.presentation`；
 * - `inferCanonicalNodeShape`：未显式覆写 shape 时的唯一权威外形推断；
 * - `resolveEffectivePrefabPresentation`：按真实画布规则算出预制件的最终尺寸、形态、配色与卡片展示模块；
 * - `isCardSectionVisible`：判断某个 `cardSections` 区块是否应对当前节点显示（缺省 `undefined` 时全显，100% 兼容旧图）。
 */
import type {
  AuthorityRole,
  MediaAttachment,
  NodeClassId,
  NodeConfig,
  NodeGeometryBlueprint,
  NodeOrientation,
  NodeShapeMode,
  Prefab,
  PrefabPresentationDefaults,
  Primitive,
} from "../types.ts";
import { defaultSizeForNode } from "./canvas-constants.ts";
import { getNodeClassSpec, resolveNodeClass } from "./node-kind-registry.ts";
import { resolvePrefabDefaults } from "./prefab-diff.ts";

/** 沿 `extendsPrefabId` 继承链合并预制件展示默认参数（根 → 叶，未定义字段不覆盖父级）。 */
export function resolvePrefabPresentationChain(
  prefab: Prefab | undefined,
  prefabsById: Readonly<Record<string, Prefab>>,
): PrefabPresentationDefaults | undefined {
  if (!prefab) return undefined;
  const chain: Prefab[] = [];
  const visited = new Set<string>();
  let cur: Prefab | undefined = prefab;
  while (cur && !visited.has(cur.id) && chain.length < 16) {
    visited.add(cur.id);
    chain.unshift(cur);
    cur = cur.extendsPrefabId ? prefabsById[cur.extendsPrefabId] : undefined;
  }
  const merged: PrefabPresentationDefaults = {};
  let hasAny = false;
  for (const item of chain) {
    const p = item.presentation;
    if (!p) continue;
    if (p.w !== undefined) { merged.w = p.w; hasAny = true; }
    if (p.h !== undefined) { merged.h = p.h; hasAny = true; }
    if (p.shape !== undefined) { merged.shape = p.shape; hasAny = true; }
    if (p.orientation !== undefined) { merged.orientation = p.orientation; hasAny = true; }
    if (p.accentColor !== undefined) { merged.accentColor = p.accentColor; hasAny = true; }
    if (p.surfaceColor !== undefined) { merged.surfaceColor = p.surfaceColor; hasAny = true; }
    if (p.borderRadius !== undefined) { merged.borderRadius = p.borderRadius; hasAny = true; }
    if (p.showPortLabels !== undefined) { merged.showPortLabels = p.showPortLabels; hasAny = true; }
    if (p.aspectRatio !== undefined) { merged.aspectRatio = p.aspectRatio; hasAny = true; }
    if (p.cardSections !== undefined) { merged.cardSections = [...p.cardSections]; hasAny = true; }
    if (p.geometry !== undefined) { merged.geometry = structuredClone(p.geometry); hasAny = true; }
  }
  return hasAny ? merged : undefined;
}

export interface InferShapeInput {
  primitive: Primitive;
  nodeClass?: NodeClassId;
  prefabId?: string;
  authorityRole?: AuthorityRole;
  isBoardNode?: boolean;
  isChamberBus?: "in" | "out";
  sourceMode?: string;
  attachments?: readonly Pick<MediaAttachment, "kind">[];
}

/**
 * 节点在画布上的权威默认外形推断（当实例 layout 与 prefab.presentation 均未显式指定 shape 时使用）。
 * 主画布 `buildFlowGraph`、`FlowCanvas.addPrefab` 与 `PrefabFactory` 一律调用本函数，杜绝外形漂移。
 */
export function inferCanonicalNodeShape(input: InferShapeInput): NodeShapeMode {
  if (input.isChamberBus) return "card";
  if (input.prefabId === "builtin:commander" || input.authorityRole === "commander") {
    return "circle";
  }
  if (input.prefabId === "builtin:ai-assistant" || input.authorityRole === "assistant") {
    return "ellipse";
  }
  if (input.nodeClass === "wiring" || input.prefabId?.startsWith("builtin:wiring-")) {
    return "compact";
  }
  if (
    input.isBoardNode ||
    input.prefabId === "builtin:source-board" ||
    (input.primitive === "source" &&
      (input.sourceMode === "media" ||
        Boolean(input.attachments?.some((a) => a.kind === "image" || a.kind === "video" || a.kind === "audio"))))
  ) {
    return "media";
  }
  return "card";
}

export interface EffectivePrefabPresentation {
  w: number;
  h: number;
  minWidth: number;
  minHeight: number;
  shape: NodeShapeMode;
  orientation: NodeOrientation;
  accentColor: string;
  surfaceColor?: string;
  borderRadius?: number;
  showPortLabels: boolean;
  aspectRatio?: string;
  /** 显式配置的 cardSections；若为 undefined 表示按大类默认全显。 */
  cardSections?: string[];
  /** Node v2：方格坐标系白模几何蓝图（如未显式定制，渲染器可按旧外观无损自动映射）。 */
  geometry?: NodeGeometryBlueprint;
}

/**
 * 按与主画布 `buildFlowGraph` 完全一致的规则，解析指定预制件的最终呈现参数。
 * 工厂舞台、检查器数值与画布实例化共用此真相。
 */
export function resolveEffectivePrefabPresentation(
  prefab: Prefab,
  prefabsById: Readonly<Record<string, Prefab>> = {},
): EffectivePrefabPresentation {
  const combinedMap: Readonly<Record<string, Prefab>> =
    prefabsById[prefab.id] === prefab
      ? prefabsById
      : { ...prefabsById, [prefab.id]: prefab };
  const inherited = resolvePrefabPresentationChain(prefab, combinedMap);
  const mergedDefaults: Partial<NodeConfig> = {
    ...(prefab.extendsPrefabId ? resolvePrefabDefaults(prefab.extendsPrefabId, combinedMap).defaults : {}),
    ...(prefab.defaults ?? {}),
  };
  const isChamber =
    prefab.assetKind === "chamber" ||
    prefab.id === "builtin:chamber" ||
    mergedDefaults.subgraph?.mode === "chamber";
  const nodeClass: NodeClassId = isChamber
    ? "chamber"
    : resolveNodeClass(prefab.primitive, mergedDefaults);
  const classSpec = getNodeClassSpec(nodeClass);
  const authorityRole: AuthorityRole | undefined =
    mergedDefaults.authority?.role ??
    (prefab.id === "builtin:commander"
      ? "commander"
      : prefab.id === "builtin:ai-assistant"
        ? "assistant"
        : undefined);
  const shape: NodeShapeMode =
    inherited?.shape ??
    inferCanonicalNodeShape({
      primitive: prefab.primitive,
      nodeClass,
      prefabId: prefab.id,
      authorityRole,
      isBoardNode: prefab.id === "builtin:source-board",
      sourceMode: mergedDefaults.source?.mode,
      attachments: mergedDefaults.source?.attachments,
    });
  const aspectRatio = inherited?.aspectRatio ?? mergedDefaults.mediaGen?.aspectRatio;
  const sizeSpec = defaultSizeForNode({
    primitive: prefab.primitive,
    nodeClass,
    prefabId: prefab.id,
    shape,
    aspectRatio,
    bundleMode: mergedDefaults.bundleOps?.mode,
    ruleCount: mergedDefaults.bundleOps?.rules?.length,
    verifierMode: mergedDefaults.verifier?.mode,
    quotaEnabled: mergedDefaults.verifier?.quotaLoop?.enabled === true,
    sourceMode: mergedDefaults.source?.mode,
  });
  return {
    w: inherited?.w ?? sizeSpec.width,
    h: inherited?.h ?? sizeSpec.height,
    minWidth: sizeSpec.minWidth,
    minHeight: sizeSpec.minHeight,
    shape,
    orientation: inherited?.orientation ?? 0,
    accentColor: inherited?.accentColor || classSpec.color,
    ...(inherited?.surfaceColor ? { surfaceColor: inherited.surfaceColor } : {}),
    ...(typeof inherited?.borderRadius === "number" ? { borderRadius: inherited.borderRadius } : {}),
    showPortLabels: inherited?.showPortLabels === true,
    ...(aspectRatio ? { aspectRatio } : {}),
    ...(inherited?.cardSections !== undefined ? { cardSections: [...inherited.cardSections] } : {}),
    ...(inherited?.geometry !== undefined ? { geometry: structuredClone(inherited.geometry) } : {}),
  };
}

/**
 * 判断卡片某展示模块是否应当显示。
 * - `cardSections === undefined`：未定制，保持向后兼容默认显示（返回 `true`）；
 * - `cardSections` 为数组：仅当包含目标 `sectionId` 时返回 `true`。
 */
export function isCardSectionVisible(
  cardSections: readonly string[] | undefined,
  sectionId: string,
): boolean {
  if (!Array.isArray(cardSections)) return true;
  return cardSections.includes(sectionId);
}
