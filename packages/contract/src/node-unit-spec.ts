/**
 * @calcite/contract —— 节点单元纯数据共享规格契约（SharedNodeSpec）。
 *
 * 严格分离纯数据与工作台 React 组件：
 * - 本文件零 React / DOM / Node fs 运行时依赖，Runner / CLI / Daemon / Workbench 直接共用；
 * - 前端 `WorkbenchNodeUiSpec` 仅绑定差异渲染槽，引用同源 `SharedNodeSpec`；
 * - `accentToken` 仅允许语义 CSS 变量（如 `var(--calcite-accent-...)`），禁止硬编码色值。
 */
import type {
  NodeClassId,
  NodeConfig,
  NodePrimitive,
  PortDataType,
  PortDef,
} from "./v2-types.ts";

/** 9+1 中文分组唯一键（顺序即节点库与预制件工厂展示顺序）。 */
export const NODE_PALETTE_GROUP_KEYS = [
  "management",
  "inputs",
  "knowledge",
  "triggers",
  "agents",
  "judges",
  "scripts",
  "control",
  "outputs",
  "custom",
] as const;

export type NodePaletteGroupKey = (typeof NODE_PALETTE_GROUP_KEYS)[number];

/** 节点卡片外壳语义形态（供前后端共同约束渲染与几何基线）。 */
export type NodeCardShape =
  | "card"
  | "pill"
  | "folder"
  | "film"
  | "gate"
  | "chamber"
  | "wiring";

/** 端口规格（与 `PortDef` 同源别名，对齐单元重构规范命名）。 */
export type PortSpec = PortDef;

/** 节点规格匹配上下文。 */
export interface SharedNodeMatchContext {
  readonly primitive: NodePrimitive;
  readonly prefabId?: string;
  readonly config: Partial<NodeConfig>;
}

/** 节点元信息（仅含纯字符串键、语义 Token 与检索关键词，零 UI 依赖）。 */
export interface SharedNodeMeta {
  readonly groupKey: NodePaletteGroupKey;
  readonly labelKey: string;
  readonly descriptionKey: string;
  /** ASCII 元素图标名（对应前端 ElementIconName）。 */
  readonly icon: string;
  /** 仅语义 CSS 变量，禁止 hex / rgb 硬编码色值。 */
  readonly accentToken: string;
  /** 节点库、Ctrl+K、拖线推荐共用关键词。 */
  readonly keywords: readonly string[];
}

/** 节点默认几何与端口兼容声明（与 `@calcite/prefab` layout-size 同源）。 */
export interface SharedNodeGeometry {
  readonly defaultSize: { readonly width: number; readonly height: number };
  readonly minSize: { readonly width: number; readonly height: number };
  readonly shape: NodeCardShape;
  readonly defaultPorts: readonly PortSpec[];
  readonly compatibleDropTypes: readonly PortDataType[];
}

/** 节点能力开关（控制模型/工具/知识权限/挂载/旁路/单跑等行为）。 */
export interface SharedNodeCapabilities {
  readonly usesModel: boolean;
  readonly usesTools: boolean;
  readonly usesKnowledgeAccess: boolean;
  readonly usesCliToolKits: boolean;
  readonly usesMountGrants: boolean;
  readonly supportsBypass: boolean;
  readonly supportsInlineRun: boolean;
}

/**
 * 节点单元纯数据共享规格（U01 契约 / U03 实现）。
 * 每个 `NodeClassId` 在 `SHARED_NODE_SPECS` 中唯一注册且匹配器互斥。
 */
export interface SharedNodeSpec {
  readonly kindId: NodeClassId;
  readonly primitive: NodePrimitive;
  readonly match: (ctx: SharedNodeMatchContext) => boolean;
  readonly meta: SharedNodeMeta;
  readonly geometry: SharedNodeGeometry;
  readonly capabilities: SharedNodeCapabilities;
  readonly defaultConfigPatch?: () => Partial<NodeConfig>;
}
