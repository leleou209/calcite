/**
 * Canvas Model Layer · Strong-typed port schema, labels, type inference & compatibility rules.
 * Pure TypeScript — zero DOM / React / Node dependencies.
 */
import type {
  EdgeDef,
  EdgeKind,
  InputDeliveryMode,
  InputPortRole,
  Layout,
  LayoutEntry,
  MediaAttachmentKind,
  NodeConfig,
  NodeInstance,
  NodePortsConfig,
  OutputPortRole,
  PortBundleMode,
  PortDataType,
  PortDef,
  PortRole,
  Prefab,
  Topology,
} from "../../../types.ts";

// ═══════════════════════════════════════════════════════════════════════
// 常量与中文标签
// ═══════════════════════════════════════════════════════════════════════

/** 室节点内部左总排（外部输入引脚镜像源）。 */
export const CHAMBER_INPUT_BUS_UID = "__chamber_in__";

/** 室节点内部右总排（外部输出引脚镜像汇）。 */
export const CHAMBER_OUTPUT_BUS_UID = "__chamber_out__";

/** Node v2.1 轨槽空槽位动态连线句柄前缀（拖线接入/拖出时自动生长真实端口）。 */
export const RAIL_EMPTY_IN_HANDLE_PREFIX = "__rail_empty_in_";
export const RAIL_EMPTY_OUT_HANDLE_PREFIX = "__rail_empty_out_";

export function railEmptyHandleId(direction: "in" | "out", slotIndex: number): string {
  return `${direction === "in" ? RAIL_EMPTY_IN_HANDLE_PREFIX : RAIL_EMPTY_OUT_HANDLE_PREFIX}${slotIndex}`;
}

export function parseRailEmptyHandleId(handleId: string | null | undefined): "in" | "out" | null {
  if (!handleId) return null;
  if (handleId.startsWith(RAIL_EMPTY_IN_HANDLE_PREFIX)) return "in";
  if (handleId.startsWith(RAIL_EMPTY_OUT_HANDLE_PREFIX)) return "out";
  return null;
}

/** 强类型端口数据模态中文标签。 */
export const PORT_TYPE_LABELS: Record<PortDataType, string> = {
  text: "文本",
  image: "图片",
  video: "视频",
  audio: "音频",
  document: "文档",
  file: "文件",
  json: "数据",
  bundle: "封包",
  any: "通用",
};

export const PORT_TYPE_LABELS_EN: Record<PortDataType, string> = {
  text: "Text",
  image: "Image",
  video: "Video",
  audio: "Audio",
  document: "Document",
  file: "File",
  json: "Structured Data",
  bundle: "Bundle",
  any: "Any",
};

export function getPortTypeLabel(type: PortDataType, locale?: string): string {
  if (locale === "en-US") return PORT_TYPE_LABELS_EN[type] ?? type;
  return PORT_TYPE_LABELS[type] ?? type;
}

/** 输入消费方式中文标签。 */
export const INPUT_DELIVERY_LABELS: Record<InputDeliveryMode, string> = {
  inline: "直传",
  on_demand: "按需清单",
  bus_only: "总线透传",
};

export const INPUT_DELIVERY_LABELS_EN: Record<InputDeliveryMode, string> = {
  inline: "Inline",
  on_demand: "On-Demand Manifest",
  bus_only: "Bus Pass-Through",
};

export function getInputDeliveryLabel(mode: InputDeliveryMode, locale?: string): string {
  if (locale === "en-US") return INPUT_DELIVERY_LABELS_EN[mode] ?? mode;
  return INPUT_DELIVERY_LABELS[mode] ?? mode;
}

/** 端口打包方式中文标签。 */
export const PORT_BUNDLE_MODE_LABELS: Record<PortBundleMode, string> = {
  single: "单路",
  collection: "同类合并",
  packet: "异构封包",
};

export const PORT_BUNDLE_MODE_LABELS_EN: Record<PortBundleMode, string> = {
  single: "Single",
  collection: "Homogeneous Collection",
  packet: "Heterogeneous Packet",
};

export function getPortBundleModeLabel(mode: PortBundleMode, locale?: string): string {
  if (locale === "en-US") return PORT_BUNDLE_MODE_LABELS_EN[mode] ?? mode;
  return PORT_BUNDLE_MODE_LABELS[mode] ?? mode;
}

const KNOWN_PORT_LABEL_EN: Readonly<Record<string, string>> = Object.freeze({
  "输入": "Input",
  "输出": "Output",
  "主输入": "Main Input",
  "主输出": "Main Output",
  "输入 1": "Input 1",
  "输入 2": "Input 2",
  "输入流": "Input Stream",
  "素材输出": "Resource Output",
  "交付输入": "Delivery Input",
  "待审输入": "Review Input",
  "待确认输入": "Approval Input",
  "通过": "Pass",
  "打回重做": "Reject / Rework",
  "打回意见": "Rejection Feedback",
  "人工打回": "Human Reject",
  "批准继续": "Approve & Continue",
  "出错时": "On Error",
  "参考素材": "Reference",
  "参考底图": "Reference Image",
  "分支输出": "Branch Output",
  "画板图像与语义": "Board Image & Semantics",
  "画板图像": "Board Image",
  "语义文本": "Semantic Text",
  "提示词": "Prompt",
  "分镜提示词": "Storyboard Prompt",
  "首帧图像": "First Frame",
  "尾帧图像": "Last Frame",
  "生成图像": "Generated Images",
  "生成视频": "Generated Video",
  "槽位 1": "Slot 1",
  "槽位 2": "Slot 2",
  "封包输入": "Bundle Input",
  "封包输出": "Bundle Output",
  "异构封包": "Heterogeneous Packet",
  "文本流": "Text Stream",
  "图像流": "Image Stream",
  "文件流": "File Stream",
  "分支 A": "Branch A",
  "分支 B": "Branch B",
  "命中分支 A": "Match Branch A",
  "命中分支 B": "Match Branch B",
  "默认兜底": "Default Fallback",
  "方案 A": "Option A",
  "方案 B": "Option B",
  "胜出放行": "Winner Pass",
  "全部重做": "Reject All",
  "检索问题（可选）": "Query (Optional)",
  "检索上下文": "Retrieved Context",
  "回写沉淀（可选）": "Feedback Writeback (Optional)",
  "记忆 / 避坑清单": "Memory / Lessons",
  "目录索引与摘要": "Directory Index & Summary",
  "网页正文": "Web Markdown",
  "页面截图": "Page Screenshot",
  "页面元信息": "Page Metadata",
  "视频": "Video",
  "音频": "Audio",
  "文档": "Document",
  "文档输入": "Document Input",
  "表格输入": "Table Input",
  "CSV 文本": "CSV Text",
  "Markdown 表": "Markdown Table",
  "Markdown 文本": "Markdown Text",
  "结构化 JSON": "Structured JSON",
  "行数据 JSON": "Rows JSON",
  "聚合文本": "Merged Text",
  "合并输出": "Merged Output",
  "内容 A": "Content A",
  "内容 B": "Content B",
  "待保存内容": "Content to Save",
  "落盘路径": "Saved Path",
  "待判断内容": "Content to Evaluate",
  "命中通过": "Match Pass",
  "未命中分流": "No-Match Route",
  "请求体变量": "Request Body Vars",
  "响应 JSON": "Response JSON",
  "响应文本": "Response Text",
});

export function localizePortLabel(label: string, locale?: string): string {
  if (locale !== "en-US") return label;
  const trimmed = label.trim();
  const mapped = KNOWN_PORT_LABEL_EN[trimmed];
  if (mapped) return mapped;
  const inMatch = /^输入\s*(\d+)$/.exec(trimmed);
  if (inMatch) return `Input ${inMatch[1]}`;
  const outMatch = /^输出\s*(\d+)$/.exec(trimmed);
  if (outMatch) return `Output ${outMatch[1]}`;
  const slotMatch = /^槽位\s*(\d+)$/.exec(trimmed);
  if (slotMatch) return `Slot ${slotMatch[1]}`;
  return label;
}

/** 可自动合并为同类闭包集合（collection）的数据模态集合。 */
export const COLLECTION_PACKABLE_TYPES: ReadonlySet<PortDataType> = new Set<PortDataType>([
  "image",
  "video",
  "audio",
  "document",
  "file",
  "text",
  "json",
]);

export const INPUT_ROLES: ReadonlySet<string> = new Set<InputPortRole>([
  "required",
  "optional",
  "context",
  "feedback",
]);

export const OUTPUT_ROLES: ReadonlySet<string> = new Set<OutputPortRole>([
  "normal",
  "reject",
  "error",
  "route",
  "artifact",
]);

// ═══════════════════════════════════════════════════════════════════════
// 类型定义
// ═══════════════════════════════════════════════════════════════════════

export interface PortCompatibilityResult {
  level: "exact" | "compatible" | "incompatible";
  reason?: string;
}

export interface PlanWireConnectionInput {
  sourceUid: string;
  sourceLabel: string;
  sourceType: PortDataType;
  targetNode: NodeInstance;
  targetConfig: Partial<NodeConfig>;
  targetExistingInputs: PortDef[];
  targetExistingIncomingEdges: EdgeDef[];
  explicitTargetPortId?: string;
  isChamber?: boolean;
  packAsPacket?: boolean;
}

export type WireConnectionAction =
  | "snap_existing"
  | "promote_collection"
  | "specialize_default"
  | "create_inferred"
  | "create_packet"
  | "append_packet"
  | "create_chamber_pin";

export interface WireConnectionPlan {
  ok: boolean;
  reason?: string;
  targetPortId?: string;
  action?: WireConnectionAction;
  /** 若需更新目标节点 config.ports.inputs，则给出完整的更新后输入端口数组。 */
  nextInputs?: PortDef[];
  /** 本次连线最终落点的端口定义快照。 */
  targetPort?: PortDef;
  compatibility?: PortCompatibilityResult;
}

export interface PlanDisconnectCleanupInput {
  targetConfig: Partial<NodeConfig>;
  disconnectedPortId: string;
  remainingEdgesOnPort: number;
  isChamber?: boolean;
  chamberInternalUsageCount?: number;
}

export interface DisconnectCleanupPlan {
  shouldRemovePort: boolean;
  /** 室节点引脚因内部仍有引线而被晋升为 declared 时为 true。 */
  promotedToDeclared?: boolean;
  /** 若端口列表发生变化，给出新的输入端口列表；普通节点清空全部演化口时为 undefined。 */
  nextInputs?: PortDef[];
}

export type ChamberPortSyncDirection = "outer_to_inner" | "inner_to_outer" | "merge";

export interface CreateEmptyChamberOptions {
  id?: string;
  name?: string;
  inputs?: PortDef[];
  outputs?: PortDef[];
  maxLoopCount?: number;
}

export interface EmptyChamberBundle {
  inlineGraph: Topology;
  inlineLayout: Layout;
  ports: NodePortsConfig;
}

export interface ChamberBusPinUsage {
  inputPinUsage: Record<string, number>;
  outputPinUsage: Record<string, number>;
}

export interface ChamberPathTarget {
  node: NodeInstance;
  graph: Topology;
  layout?: Layout;
}

export interface WrapSelectionIntoChamberInput {
  topology: Topology;
  layout?: Layout;
  selectedUids: string[];
  chamberUid: string;
  chamberLabel?: string;
}

export interface WrapSelectionIntoChamberResult {
  topology: Topology;
  layout?: Layout;
  chamberUid: string;
  createdInputPins: PortDef[];
  createdOutputPins: PortDef[];
}

// ═══════════════════════════════════════════════════════════════════════
// 一、强类型端口投递策略、模态推导与兼容性矩阵
// ═══════════════════════════════════════════════════════════════════════

/**
 * 按数据类型决定默认输入消费模式。
 * video / document / file 强制默认 "on_demand"（绝不把视频/大文档默认内联进上下文）。
 */
export function defaultDeliveryForType(dataType: PortDataType): InputDeliveryMode {
  switch (dataType) {
    case "video":
    case "document":
    case "file":
      return "on_demand";
    case "text":
    case "image":
    case "audio":
    case "json":
    case "bundle":
    case "any":
    default:
      return "inline";
  }
}

function mapAttachmentKindToPortType(kind: MediaAttachmentKind): PortDataType {
  switch (kind) {
    case "image":
      return "image";
    case "video":
      return "video";
    case "audio":
      return "audio";
    case "text":
      return "document";
    case "file":
    default:
      return "file";
  }
}

function isExcalidrawBoard(node: NodeInstance, effectiveConfig: Partial<NodeConfig>): boolean {
  if (node.prefabId === "builtin:source-board") return true;
  if (typeof effectiveConfig.label === "string" && /\.excalidraw(\.(json|md))?$/i.test(effectiveConfig.label.trim())) {
    return true;
  }
  const refs = effectiveConfig.references ?? [];
  return refs.some((ref) => /\.excalidraw(\.(json|md))?$/i.test(String(ref).trim()));
}

/**
 * 推导节点指定输出端口（或主输出口）的数据模态类型。
 *
 * 优先级：
 * 1. 显式声明的 fromPort.dataType（非 "any"）
 * 2. source 附件种类（单类直出；多类混装 → "bundle"）
 * 3. Excalidraw 画板 → "image"
 * 4. source.mode === "files" → "document"；source.mode === "media" → "image"
 * 5. outputContract.mode === "plan_json" | "spec_json" → "json"
 * 6. 文本 source / worker / judge → "text"
 * 7. 兜底 → "any"
 */
export function inferOutputDataType(
  node: NodeInstance,
  effectiveConfig: Partial<NodeConfig>,
  fromPortId?: string,
): PortDataType {
  const outputs = effectiveConfig.ports?.outputs ?? node.overrides?.ports?.outputs ?? [];
  if (outputs.length > 0) {
    if (fromPortId !== undefined && fromPortId.trim().length > 0) {
      const matched = outputs.find((p) => p.id === fromPortId);
      if (matched && matched.dataType !== "any") return matched.dataType;
    } else {
      const primary =
        outputs.find((p) => p.id === "required" || p.id === "pass" || p.role === "normal") ??
        outputs.find((p) => p.role !== "error" && p.role !== "reject") ??
        outputs[0];
      if (primary && primary.dataType !== "any") return primary.dataType;
    }
  }

  const attachments = effectiveConfig.source?.attachments;
  if (attachments && attachments.length > 0) {
    const mapped = [...new Set(attachments.map((att) => mapAttachmentKindToPortType(att.kind)))];
    if (mapped.length === 1) return mapped[0]!;
    if (mapped.length > 1) return "bundle";
  }

  if (isExcalidrawBoard(node, effectiveConfig)) {
    return "image";
  }

  const sourceMode = effectiveConfig.source?.mode;
  if (sourceMode === "files") return "document";
  if (sourceMode === "media") return "image";

  const contractMode = effectiveConfig.outputContract?.mode;
  if (contractMode === "plan_json" || contractMode === "spec_json") {
    return "json";
  }

  if (node.primitive === "source" || node.primitive === "worker" || node.primitive === "judge") {
    return "text";
  }

  return "any";
}

/**
 * 强类型端口兼容性矩阵：
 * - exact：同类型、任意端为 any、目标为 bundle 或 targetBundleMode === "packet"
 * - compatible：document ↔ text、image/video/audio/document/json/text → file、file → document/text、json → text、bundle → text
 * - incompatible：其余跨模态接入（如 text→image、video→image、image→video、audio→image、text→video、text→audio）
 */
export function checkPortCompatibility(
  sourceType: PortDataType,
  targetType: PortDataType,
  targetBundleMode?: PortBundleMode,
): PortCompatibilityResult {
  if (
    sourceType === targetType ||
    targetType === "any" ||
    sourceType === "any" ||
    targetType === "bundle" ||
    targetBundleMode === "packet"
  ) {
    return { level: "exact" };
  }

  if (
    (sourceType === "document" && targetType === "text") ||
    (sourceType === "text" && targetType === "document")
  ) {
    return { level: "compatible", reason: `${sourceType} 与 ${targetType} 文本语义兼容` };
  }

  if (
    targetType === "file" &&
    (sourceType === "image" ||
      sourceType === "video" ||
      sourceType === "audio" ||
      sourceType === "document" ||
      sourceType === "json" ||
      sourceType === "text")
  ) {
    return { level: "compatible", reason: `${sourceType} 可作为通用文件（file）接入` };
  }

  if (sourceType === "file" && (targetType === "document" || targetType === "text")) {
    return { level: "compatible", reason: `file 可解析为 ${targetType} 接入` };
  }

  if (sourceType === "json" && targetType === "text") {
    return { level: "compatible", reason: "json 可序列化为 text 接入" };
  }

  if (sourceType === "bundle" && targetType === "text") {
    return { level: "compatible", reason: "bundle 封包可汇总为 text 接入" };
  }

  return {
    level: "incompatible",
    reason: `端口模态不兼容：无法将 ${sourceType} 接入显式声明的 ${targetType} 槽位`,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// 二、连线规划（普通节点 vs 室节点、Collection / Packet）与断线回收
// ═══════════════════════════════════════════════════════════════════════

export function incomingEdgesOnPort(
  edges: EdgeDef[],
  portId: string,
  isSoleDefaultIn: boolean,
): EdgeDef[] {
  return edges.filter((edge) => {
    if (edge.enabled === false) return false;
    if (edge.kind === "reject" || edge.kind === "error") return false;
    const toPort = edge.toPort?.trim();
    if (toPort && toPort.length > 0) return toPort === portId;
    return isSoleDefaultIn && portId === "in";
  });
}

export function nextInferredPortId(existing: PortDef[], prefix: string): string {
  const used = new Set(existing.map((p) => p.id));
  for (let i = 1; i < 10_000; i += 1) {
    const candidate = `${prefix}_${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${prefix}_${Date.now().toString(36)}`;
}

/**
 * 连线驱动的端口规划与自动演化（普通节点与室节点分治）。
 */
