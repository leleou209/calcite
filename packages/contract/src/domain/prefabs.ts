/**
 * @calcite/contract domain module — prefabs
 * Pure types and pure functions (zero Node/DOM/React runtime dependencies).
 */
import type { EdgeKind, NodeLayoutEntry } from "./graph.ts";
import type { NodeConfig, NodeExecMode, NodeGeometryBlueprint, NodeLifecycle, NodeOrientation, NodePrimitive, NodeShapeMode } from "./nodes.ts";

export type PrefabCategory = "boundary" | "agent" | "judge" | "control" | "custom";

/** 预制件工厂三类资产形态：单节点预制件 / 芯片室预制件 / 多节点模板包。 */
export type PrefabAssetKind = "node" | "chamber" | "pack";

/** 节点驱动的纯视觉外观默认值（纯展示层，绝不污染逻辑哈希）。 */
export interface PrefabPresentationDefaults {
  w?: number;
  h?: number;
  shape?: NodeShapeMode;
  orientation?: NodeOrientation;
  accentColor?: string;
  surfaceColor?: string;
  borderRadius?: number;
  showPortLabels?: boolean;
  /** 媒体画框锁定宽高比（如 "16/9" / "9/16" / "1/1"）。 */
  aspectRatio?: string;
  /** 卡片主体要展示的摘要区块清单（按节点大类定制，如 ["preview", "prompt", "metrics", "ports", "status"]）。 */
  cardSections?: string[];
  /** Node v2：方格坐标系白模几何蓝图（支持 SD 卡、凸字双翼及完全自由雕刻 + 弹性对称变形）。 */
  geometry?: NodeGeometryBlueprint;
}

/** 多节点模板包（pack）内的单个节点蓝图。 */
export interface PrefabPackNodeDef {
  localId: string;
  prefabId?: string;
  primitive: NodePrimitive;
  overrides: Partial<NodeConfig>;
  layout: Partial<NodeLayoutEntry> & { x: number; y: number };
}

/** 多节点模板包（pack）内的单条连线蓝图。 */
export interface PrefabPackEdgeDef {
  fromLocalId: string;
  toLocalId: string;
  fromPort?: string;
  toPort?: string;
  kind: EdgeKind;
  conditionRoute?: string;
  label?: string;
}

/** 多节点模板包（pack）载荷定义：应展开为独立节点与连线操作，不可作为单节点实例化。 */
export interface PrefabPackDef {
  nodes: PrefabPackNodeDef[];
  edges: PrefabPackEdgeDef[];
}

/** 预制件资产（类比 Unity Prefab / Prefab Variant）。 */
export interface NodePrefabDef {
  /** 例："builtin:engineer" 或 "ws:eng-rust-strict"。 */
  id: string;
  name: string;
  description: string;
  /** 给人类看的预制件注释与使用说明（仅用于 UI 展示/文档，永不直接塞给 AI 助手）。 */
  annotation?: {
    summary?: string;
    notes?: string;
    tags?: string[];
  };
  /** 专给 AI 助手看的精简英文/结构化调用提示词（与人类注释严格分离，缺省时回落 canonical）。 */
  aiPrompt?: string;
  /** English canonical docs for token-efficient AI consumption & i18n language packs. */
  canonical?: {
    nameEn: string;
    descriptionEn: string;
    usageHintEn?: string;
  };
  category: PrefabCategory;
  /** 语义几何图标标识。 */
  icon: string;
  primitive: NodePrimitive;
  /** 变体继承：若非空，则先继承父预制件再叠加 defaults。 */
  extendsPrefabId?: string;
  version: number;
  defaults: Partial<NodeConfig>;
  builtin?: boolean;
  /** 资产形态：缺省时若 primitive === "subgraph" && defaults.subgraph?.mode === "chamber" 视为 "chamber"，否则视为 "node"。 */
  assetKind?: PrefabAssetKind;
  /** 节点驱动的纯视觉外观默认值（纯展示层，绝不污染逻辑哈希）。 */
  presentation?: PrefabPresentationDefaults;
  /** 多节点模板包（assetKind === "pack"）的拓扑与布局蓝图。 */
  pack?: PrefabPackDef;
  /** 软归档标记：允许通过现有 prefab.save 隐藏/软删除自定义 ws:* 预制件（无需新增 RPC）。 */
  archived?: boolean;
}

/** 推断预制件的有效资产形态（缺省兼容既有预制件与 builtin:chamber）。 */
export function resolvePrefabAssetKind(
  def: Pick<NodePrefabDef, "assetKind" | "primitive" | "defaults">,
): PrefabAssetKind {
  if (def.assetKind !== undefined) return def.assetKind;
  if (def.primitive === "subgraph" && def.defaults?.subgraph?.mode === "chamber") {
    return "chamber";
  }
  return "node";
}

/** 图内节点个体（类比 Unity Scene 中的 Prefab Instance）。 */
export interface NodeInstanceDef {
  /** 永久不可变编号；改名不改 uid，档案永久绑定此 uid。 */
  uid: string;
  /** 来源预制件 ID；undefined = 独立定制节点。 */
  prefabId?: string;
  /** 创建/上次同步时的预制件版本号（用于感知预制件升级）。 */
  syncedPrefabVersion?: number;
  primitive: NodePrimitive;
  /** 仅存相对预制件改过的增量字段（Unity Override Delta）。 */
  overrides: Partial<NodeConfig>;
  /** 普通删除只切为 archived，不毁历史档案。 */
  lifecycle: NodeLifecycle;
  /** 运行三态：active 正常 / bypass 透传跳过 / mute 截断支路。 */
  execMode: NodeExecMode;
  archivedAt?: number;
  archivedReason?: string;
}

/** 个体相对预制件的逐字段差异（供 UI Inspector 高亮与 Revert/Apply）。 */
export interface OverrideDiff {
  field: keyof NodeConfig;
  prefabValue: unknown;
  instanceValue: unknown;
  /** 来源层级：直接来自 base 还是某个 variant。 */
  inheritedFromPrefabId: string;
}

/** 预制件字段推回的影响面条目。 */
export interface PrefabImpactItem {
  graphId: string;
  nodeUid: string;
  nodeLabel: string;
  /** 该字段是否已被该实例局部覆盖（已覆盖则不会被本次更新覆写）。 */
  overriddenByInstance: boolean;
}

