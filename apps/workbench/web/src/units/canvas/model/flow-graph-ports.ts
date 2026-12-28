/**
 * Canvas Model Layer · Port/category metadata, handle generation, edge handle resolution & auto-port planning.
 * Pure TypeScript — zero DOM / React dependencies.
 */
import type {
  AuthorityRole,
  CopilotProposal,
  EdgeDef,
  EdgeKind,
  ExecMode,
  ExposedControlDef,
  GateRequest,
  InputDeliveryMode,
  LayoutEntry,
  MediaAttachment,
  NodeClassId,
  NodeConfig,
  NodeInstance,
  NodeOrientation,
  NodePortsConfig,
  NodeShapeMode,
  PortBundleMode,
  PortDataType,
  PortDef,
  PortOrigin,
  PortRole,
  Prefab,
  Primitive,
  RunView,
  SlotMeta,
  Topology,
} from "../../../types.ts";
import { formatEdgeKind, formatPortDataType } from "../../../lib/ui-labels.ts";
import { getNodeClassSpec, getNodeKindSpec, resolveNodeClass } from "../../../lib/node-kind-registry.ts";
import { CHAMBER_INPUT_BUS_UID, CHAMBER_OUTPUT_BUS_UID } from "./port-wiring-schema.ts";
import type { FlowCategory, FlowDiffState, FlowRunState } from "./flow-graph-types.ts";

export interface FlowHandleSpec {
  id: string;
  kind: "target" | "source";
  label: string;
  rawLabel?: string;
  color: string;
  dataType?: PortDataType;
  role?: PortRole;
  routeKey?: string;
  multiple?: boolean;
  origin?: PortOrigin;
  delivery?: InputDeliveryMode;
  bundleMode?: PortBundleMode;
  busUsageCount?: number;
  /** Node v2：由微参转出的动态输入槽位（id = `param:${key}`）。 */
  isParamSocket?: boolean;
  /** 相对 Handle 默认位置的偏移（px）。 */
  offsetY?: number;
}

/** Wave 8 / W15：强类型端口颜色编码（一眼区分文本/图片/视频/音频/文档/JSON/文件）。 */
export const PORT_TYPE_COLORS: Record<PortDataType, string> = {
  text: "#2563EB",
  image: "#0EA5E9",
  video: "#8B5CF6",
  audio: "#0D9488",
  document: "#0F766E",
  file: "#64748B",
  json: "#D97706",
  bundle: "#9333EA",
  any: "#7C776B",
};

/** Wave 15：统一端口作用角色中文标签与专属语义色。 */
export const PORT_ROLE_LABELS: Record<PortRole, string> = {
  required: "必需",
  optional: "可选",
  context: "参考",
  feedback: "回流",
  normal: "正常",
  reject: "驳回",
  error: "异常",
  route: "路由",
  artifact: "产物",
  return: "回环",
};

export const PORT_ROLE_COLORS: Partial<Record<PortRole, string>> = {
  reject: "#F43F5E",
  error: "#F59E0B",
  route: "#8B5CF6",
  artifact: "#D97706",
  feedback: "#E11D48",
  return: "#7C3AED",
};

/** Wave 15：由输出端口推导连线 EdgeKind（优先读 role，100% 兼容旧图 id）。 */
export function edgeKindForOutputPort(port?: Pick<PortDef, "id" | "role"> | null): EdgeKind {
  if (!port) return "required";
  switch (port.role) {
    case "reject":
      return "reject";
    case "error":
      return "error";
    case "route":
      return "conditional";
    case "return":
      return "return";
    case "normal":
    case "artifact":
      return "required";
    default:
      break;
  }
  return edgeKindForSourceHandle(port.id);
}

/** Wave 15：跨类型软兼容检测（永不死板拦截，只给暖色转换提示）。 */
export function checkPortTypeCompatibility(
  sourceType: PortDataType = "any",
  targetType: PortDataType = "any",
): { compatible: boolean; softConvert?: string } {
  if (sourceType === "any" || targetType === "any" || sourceType === targetType) {
    return { compatible: true };
  }
  const srcLabel = formatPortDataType(sourceType);
  const tgtLabel = formatPortDataType(targetType);
  if ((sourceType === "document" || sourceType === "file") && (targetType === "text" || targetType === "file" || targetType === "document")) {
    return { compatible: true, softConvert: `${srcLabel} → ${tgtLabel}（运行时会自动转换内容）` };
  }
  if (sourceType === "json" && targetType === "text") {
    return { compatible: true, softConvert: `${srcLabel} → ${tgtLabel}（运行时会自动转为文本）` };
  }
  if (sourceType === "text" && targetType === "json") {
    return { compatible: true, softConvert: `${srcLabel} → ${tgtLabel}（运行时会自动提取结构化内容）` };
  }
  return {
    compatible: false,
    softConvert: `${srcLabel} → ${tgtLabel}（跨类型连接，运行时会自动作为附件或说明传入）`,
  };
}

/** Wave 15：获取节点的有效端口表（若节点未自定义则回退原语权威默认端口表）。 */
export function defaultPortsForNode(
  primitive: Primitive,
  category: FlowCategory,
  opts?: { isBoard?: boolean; sourceMode?: string },
): Required<NodePortsConfig> {
  if (primitive === "source") {
    const outType: PortDataType = opts?.isBoard
      ? "image"
      : opts?.sourceMode === "media"
        ? "image"
        : opts?.sourceMode === "files"
          ? "document"
          : "text";
    return {
      inputs: [],
      outputs: [
        {
          id: "required",
          label: opts?.isBoard ? "画板图像与语义" : "素材输出",
          dataType: outType,
          role: "normal",
        },
      ],
    };
  }
  if (primitive === "sink") {
    return {
      inputs: [{ id: "in", label: "交付输入", dataType: "any", role: "required", multiple: true }],
      outputs: [],
    };
  }
  if (category === "judge" || primitive === "judge") {
    return {
      inputs: [{ id: "in", label: "待审输入", dataType: "any", role: "required", multiple: true }],
      outputs: [
        { id: "pass", label: "通过", dataType: "text", role: "normal" },
        { id: "reject", label: "打回重做", dataType: "text", role: "reject" },
        { id: "error", label: "出错时", dataType: "text", role: "error" },
      ],
    };
  }
  if (primitive === "gate") {
    return {
      inputs: [{ id: "in", label: "待确认输入", dataType: "any", role: "required", multiple: true }],
      outputs: [
        { id: "required", label: "批准继续", dataType: "any", role: "normal" },
        { id: "reject", label: "人工打回", dataType: "text", role: "reject" },
      ],
    };
  }
  return {
    inputs: [{ id: "in", label: "主输入", dataType: "any", role: "required", multiple: true }],
    outputs: [
      { id: "required", label: "主输出", dataType: "text", role: "normal" },
      { id: "error", label: "出错时", dataType: "text", role: "error" },
    ],
  };
}

export const CATEGORY_LABELS: Record<FlowCategory, string> = {
  source: "素材",
  assistant: "需求助手",
  planner: "规划",
  worker: "执行",
  judge: "质检",
  script: "脚本",
  gate: "人工确认",
  sink: "交付",
  subgraph: "子流程",
};

export const CATEGORY_COLORS: Record<FlowCategory, string> = {
  source: "#0EA5E9",
  assistant: "#EAB308",
  planner: "#8B5CF6",
  worker: "#2563EB",
  judge: "#E11D48",
  script: "#0D9488",
  gate: "#F97316",
  sink: "#10B981",
  subgraph: "#64748B",
};

export const EDGE_KIND_LABELS: Record<EdgeKind, string> = {
  required: formatEdgeKind("required"),
  optional: formatEdgeKind("optional"),
  conditional: formatEdgeKind("conditional"),
  reject: formatEdgeKind("reject"),
  error: formatEdgeKind("error"),
  return: formatEdgeKind("return"),
};

export const RUN_STATE_LABELS: Record<FlowRunState, string> = {
  ready: "就绪",
  pending: "等待上游",
  running: "运行中…",
  sustained: "常驻运行",
  waiting: "等待确认",
  complete: "已完成",
  failed: "失败",
  skipped: "已跳过",
};

export const DIFF_STATE_LABELS: Record<FlowDiffState, string> = {
  none: "",
  added: "+ 新增",
  modified: "~ 已修改",
  deleted: "− 待删除",
};

/**
 * 具名端口 → 连线语义。用户在 judge 右侧拉 `PASS` / `REJECT` / `ERROR`
 * 或普通节点的默认出口，都直接得到正确的边 kind，不再需要顶部画笔模式。
 */
export function edgeKindForSourceHandle(sourceHandle: string | null | undefined): EdgeKind {
  switch (sourceHandle) {
    case "reject":
      return "reject";
    case "error":
      return "error";
    case "pass":
    case "required":
      return "required";
    default:
      return "required";
  }
}

/** 反向映射：已有边在画布上应挂到哪个具名出口。 */
export function sourceHandleForEdgeKind(kind: EdgeKind): string {
  if (kind === "reject") return "reject";
  if (kind === "error") return "error";
  return "required";
}

/** 已有拓扑边 → 源节点具名出口（judge 用 pass/reject/error，gate 用 required/reject，其余 required/error）。 */
export function sourceHandleForEdge(edge: Pick<EdgeDef, "kind" | "conditionRoute">, sourceCategory: FlowCategory): string {
  if (sourceCategory === "judge") {
    if (edge.kind === "reject") return "reject";
    if (edge.kind === "error") return "error";
    if (edge.conditionRoute && /reject/i.test(edge.conditionRoute)) return "reject";
    if (edge.conditionRoute && /error/i.test(edge.conditionRoute)) return "error";
    return "pass";
  }
  if (sourceCategory === "gate" && edge.kind === "reject") return "reject";
  if (edge.kind === "reject" || edge.kind === "error") return "error";
  return "required";
}

/** 节点类别：prefab / 标签中的语义 token 优先于 primitive 兜底。 */
export function categoryForNode(node: NodeInstance, prefab?: Prefab): FlowCategory {
  const tokens = `${node.prefabId ?? ""} ${prefab?.id ?? ""} ${prefab?.name ?? ""} ${node.overrides.label ?? ""}`.toLowerCase();
  if (/assistant|interview|requirement|需求助手/.test(tokens)) return "assistant";
  if (node.primitive === "source") return "source";
  if (node.primitive === "sink") return "sink";
  if (node.primitive === "judge") return "judge";
  if (node.primitive === "script") return "script";
  if (node.primitive === "gate") return "gate";
  if (node.primitive === "subgraph") return "subgraph";
  if (/planner|planning|规划|架构/.test(tokens)) return "planner";
  if (/judge|review|inspect|质检|评审/.test(tokens)) return "judge";
  if (/script|test|测试/.test(tokens)) return "script";
  if (/gate|approval|审批/.test(tokens)) return "gate";
  if (/sink|deliver|output|交付/.test(tokens)) return "sink";
  return "worker";
}

function spreadOffsets(count: number, step = 24): number[] {
  if (count <= 1) return [0];
  const half = ((count - 1) * step) / 2;
  return Array.from({ length: count }, (_, i) => Math.round(i * step - half));
}

/**
 * 管理位的双向指挥端口：
 * - 左侧：上级命令 / 下级报告（target）
 * - 右侧：下发命令 / 向上报告 / 打回（source）
 * 端口 id 保留 `in` / `required`，兼容旧图与旧数据边。
 */
function defaultManagementPorts(role: Exclude<AuthorityRole, "worker">): Required<NodePortsConfig> {
  // 管理位是环绕规则节点：普通关系不预置固定槽位，真正接触点由已有边在表面动态生成。
  // 这里仅保留内部兜底入口/出口，供连线落点校验与旧图兼容；节点渲染时不展示为空槽。
  return {
    inputs: [
      {
        id: "in",
        label: role === "assistant" ? "内部规则入口" : "内部秩序入口",
        dataType: "any",
        role: "required",
        multiple: true,
      },
    ],
    outputs: [
      {
        id: "required",
        label: "关系出口",
        dataType: "text",
        role: "normal",
        multiple: true,
      },
    ],
  };
}

/** 每个节点应渲染的具名端口（优先消费 config.ports 强类型多端口声明，显式空数组保留 0 个手柄）。 */
export function handlesForNode(
  node: NodeInstance,
  category: FlowCategory,
  customPorts?: NodePortsConfig,
  opts?: {
    isBoard?: boolean;
    sourceMode?: string;
    busPinUsage?: Record<string, number>;
    isChamberBus?: "in" | "out";
    authorityRole?: AuthorityRole;
    socketizedParams?: readonly string[];
    exposedControls?: readonly ExposedControlDef[];
  },
): { targets: FlowHandleSpec[]; sources: FlowHandleSpec[] } {
  const hasCustomIn = Array.isArray(customPorts?.inputs);
  const hasCustomOut = Array.isArray(customPorts?.outputs);
  const managementRole =
    opts?.authorityRole === "assistant" || opts?.authorityRole === "commander"
      ? opts.authorityRole
      : undefined;
  const defaults =
    managementRole && !hasCustomIn && !hasCustomOut
      ? defaultManagementPorts(managementRole)
      : defaultPortsForNode(node.primitive, category, opts);
  const inputDefs = hasCustomIn ? customPorts!.inputs! : defaults.inputs;
  const outputDefs = hasCustomOut ? customPorts!.outputs! : defaults.outputs;

  const extraParamKeys =
    !opts?.isChamberBus && !managementRole && Array.isArray(opts?.socketizedParams)
      ? opts.socketizedParams
          .map((k) => String(k ?? "").trim())
          .filter((k) => k.length > 0 && !inputDefs.some((p) => p.id === `param:${k}`))
      : [];
  const totalInputCount = inputDefs.length + extraParamKeys.length;
  const inOffsets = spreadOffsets(totalInputCount, 28);
  const targets: FlowHandleSpec[] = inputDefs.map((port, idx) => {
    const role = port.role ?? (port.optional ? "optional" : "required");
    const color = PORT_ROLE_COLORS[role] ?? PORT_TYPE_COLORS[port.dataType] ?? PORT_TYPE_COLORS.any;
    const roleTag = role && role !== "required" ? ` · ${PORT_ROLE_LABELS[role]}` : "";
    const busUsageCount =
      opts?.isChamberBus === "out" && opts.busPinUsage ? (opts.busPinUsage[port.id] ?? 0) : undefined;
    return {
      id: port.id,
      kind: "target",
      label: hasCustomIn ? `${port.label} · ${formatPortDataType(port.dataType)}${roleTag}` : port.label,
      rawLabel: port.label,
      color,
      dataType: port.dataType,
      role,
      multiple: port.multiple,
      ...(port.origin ? { origin: port.origin } : {}),
      ...(port.delivery ? { delivery: port.delivery } : {}),
      ...(port.bundleMode ? { bundleMode: port.bundleMode } : {}),
      ...(busUsageCount !== undefined ? { busUsageCount } : {}),
      offsetY: inOffsets[idx],
    };
  });
  const controlByKey = new Map((opts?.exposedControls ?? []).map((ctrl) => [ctrl.key, ctrl]));
  extraParamKeys.forEach((paramKey, pIdx) => {
    const ctrl = controlByKey.get(paramKey);
    const dataType: PortDataType =
      ctrl && (ctrl.type === "slider" || ctrl.type === "number" || ctrl.type === "seed" || ctrl.type === "boolean")
        ? "json"
        : "text";
    const rawLabel = ctrl?.label || paramKey;
    targets.push({
      id: `param:${paramKey}`,
      kind: "target",
      label: `${rawLabel} · 参数槽`,
      rawLabel,
      color: PORT_TYPE_COLORS[dataType] ?? PORT_TYPE_COLORS.json,
      dataType,
      role: "optional",
      multiple: false,
      isParamSocket: true,
      offsetY: inOffsets[inputDefs.length + pIdx],
    });
  });

  const outOffsets = spreadOffsets(outputDefs.length, 28);
  const sources: FlowHandleSpec[] = outputDefs.map((port, idx) => {
    const role = port.role ?? (port.id === "reject" ? "reject" : port.id === "error" ? "error" : "normal");
    const color =
      PORT_ROLE_COLORS[role] ??
      (port.id === "pass" ? "#10B981" : PORT_TYPE_COLORS[port.dataType] ?? PORT_TYPE_COLORS.any);
    const roleTag = role && role !== "normal" ? ` · ${PORT_ROLE_LABELS[role]}` : "";
    const busUsageCount =
      opts?.isChamberBus === "in" && opts.busPinUsage ? (opts.busPinUsage[port.id] ?? 0) : undefined;
    return {
      id: port.id,
      kind: "source",
      label: hasCustomOut ? `${port.label} · ${formatPortDataType(port.dataType)}${roleTag}` : port.label,
      rawLabel: port.label,
      color,
      dataType: port.dataType,
      role,
      ...(port.routeKey ? { routeKey: port.routeKey } : {}),
      multiple: port.multiple,
      ...(port.origin ? { origin: port.origin } : {}),
      ...(port.delivery ? { delivery: port.delivery } : {}),
      ...(port.bundleMode ? { bundleMode: port.bundleMode } : {}),
      ...(busUsageCount !== undefined ? { busUsageCount } : {}),
      offsetY: outOffsets[idx],
    };
  });

  return { targets, sources };
}

/**
 * Wave 22 / B4：解析边的目标句柄。
 *
 * 显式 `toPort` 只有在目标节点真实 targets 中存在时才采用；否则必须回落到
 * 目标节点首个有效输入口（再退化到 `in`）。AI 提案可能写入 `artifact` 这类
 * 目标节点并不存在的端口名（如 `builtin:sink-artifact` 默认只有 `in`），
 * 若继续信任显式端口，ReactFlow 找不到锚点会直接丢弃整条边（B4 不可见边根因）。
 */
export function resolveEdgeTargetHandle(
  targetNode: NodeInstance | undefined,
  targetCategory: FlowCategory,
  targetPorts?: NodePortsConfig,
  explicitToPort?: string,
  opts?: {
    isBoard?: boolean;
    sourceMode?: string;
    authorityRole?: AuthorityRole;
    socketizedParams?: readonly string[];
    exposedControls?: readonly ExposedControlDef[];
  },
): string {
  const explicit = explicitToPort?.trim();
  if (!targetNode) return explicit || "in";
  const { targets } = handlesForNode(targetNode, targetCategory, targetPorts, opts);
  if (explicit && targets.some((handle) => handle.id === explicit)) return explicit;
  return targets[0]?.id ?? "in";
}

/**
 * 解析边的源句柄并校验源节点实际挂载的输出端口集合：
 * - 显式 `fromPort` 必须先经真实 sources 校验：即使节点没有自定义 outputs，
 *   也要先按原语/类别默认端口表算出真实 sources；不存在时按连线语义角色回落，
 *   最终回落到首个有效输出口（B4：`builtin:source-text` 只有 `required`，
 *   显式 `text` 必须回落，否则 ReactFlow 丢弃整条边）；
 * - 无显式 `fromPort` 时按 `sourceHandleForEdge` 计算语义出口，若源节点未挂载
 *   该出口（例如 `builtin:script-js` 仅声明 `out` 而无 `error`），按连线语义
 *   角色匹配回落，避免 ReactFlow 丢弃 error / reject / conditional 边；
 * - judge / gate 的 pass / reject / error、chamber 总线与自定义有效端口保持原语义。
 */
export function resolveEdgeSourceHandle(
  edge: Pick<EdgeDef, "from" | "fromPort" | "kind" | "conditionRoute">,
  sourceNode: NodeInstance | undefined,
  sourceCategory: FlowCategory,
  sourcePorts?: NodePortsConfig,
  opts?: { isBoard?: boolean; sourceMode?: string; isChamberBus?: "in" | "out"; authorityRole?: AuthorityRole },
): string {
  const explicitFromPort = edge.fromPort?.trim();

  const preferred =
    explicitFromPort ||
    (edge.from === CHAMBER_INPUT_BUS_UID ? sourcePorts?.outputs?.[0]?.id : undefined) ||
    sourceHandleForEdge(edge, sourceCategory);

  if (!sourceNode) return preferred;
  const { sources } = handlesForNode(sourceNode, sourceCategory, sourcePorts, opts);
  if (sources.length === 0) return preferred;
  if (sources.some((handle) => handle.id === preferred)) return preferred;

  const desiredRole: PortRole =
    edge.kind === "error"
      ? "error"
      : edge.kind === "reject"
        ? "reject"
        : edge.kind === "conditional"
          ? "route"
          : "normal";
  const byRole = sources.find((handle) => handle.role === desiredRole);
  if (byRole) return byRole.id;

  const firstNormal = sources.find((handle) => handle.role === "normal" || handle.role === "artifact");
  return firstNormal?.id ?? sources[0]!.id;
}

export interface PlanAutoInputPortInput {
  targetNode: NodeInstance;
  targetCategory: FlowCategory;
  targetPorts?: NodePortsConfig;
  targetSourceConfig?: NodeConfig["source"];
  isBoard?: boolean;
  sourceMode?: string;
  srcSpec?: { id?: string; label?: string; dataType?: PortDataType };
  existingIncomingEdges?: EdgeDef[];
}

export type PlanAutoInputPortResult =
  | {
      mode: "auto_created";
      targetPortId: string;
      createdPort: PortDef;
      nextPorts: { inputs: PortDef[]; outputs: PortDef[] };
      convertPassiveSource: boolean;
    }
  | {
      mode: "existing";
      targetPortId: string;
      createdPort: null;
      nextPorts: null;
      convertPassiveSource: boolean;
    };

/**
 * Wave 22 · 拖线松手落到目标节点主体时的输入端口规划纯函数：
 * - 若目标节点有 0 个有效输入口（如 source 节点或已清空自定义输入口），自动创建 `in` 端口（并在需要时标记 `convertPassiveSource`）；
 * - 若目标节点已有 ≥ 1 个输入口，优先挑选兼容且未被占满（`multiple === false`）的既有输入口；
 * - 若既有输入口均设置了 `multiple === false` 且已被占用，自动追加唯一 `in_N` 输入口。
 */
export function planAutoInputPortOnConnect(input: PlanAutoInputPortInput): PlanAutoInputPortResult {
  const {
    targetNode,
    targetCategory,
    targetPorts,
    targetSourceConfig,
    isBoard,
    sourceMode,
    srcSpec,
    existingIncomingEdges,
  } = input;
  const defaults = defaultPortsForNode(targetNode.primitive, targetCategory, { isBoard, sourceMode });
  const effectiveInputs: PortDef[] = Array.isArray(targetPorts?.inputs)
    ? [...targetPorts.inputs]
    : [...defaults.inputs];
  const effectiveOutputs: PortDef[] = Array.isArray(targetPorts?.outputs)
    ? [...targetPorts.outputs]
    : [...defaults.outputs];
  const convertPassiveSource = targetNode.primitive === "source" && targetSourceConfig?.active !== false;
  const rawSrcLabel = srcSpec?.label?.trim() ?? "";

  if (effectiveInputs.length === 0) {
    const newPort: PortDef = {
      id: "in",
      label: rawSrcLabel ? `输入·${rawSrcLabel.slice(0, 12)}` : "主输入",
      dataType: srcSpec?.dataType ?? "any",
      role: "required",
      multiple: true,
    };
    return {
      mode: "auto_created",
      targetPortId: newPort.id,
      createdPort: newPort,
      nextPorts: { inputs: [newPort], outputs: effectiveOutputs },
      convertPassiveSource,
    };
  }

  const occupiedPortIds = new Set<string>();
  for (const edge of existingIncomingEdges ?? []) {
    if (edge.enabled === false) continue;
    if (edge.to && edge.to !== targetNode.uid) continue;
    const portId = edge.toPort?.trim() || effectiveInputs[0]!.id;
    occupiedPortIds.add(portId);
  }

  const available = effectiveInputs.filter((port) => !(port.multiple === false && occupiedPortIds.has(port.id)));
  if (available.length > 0) {
    const srcType = srcSpec?.dataType;
    const chosen =
      (srcType && srcType !== "any" ? available.find((p) => p.dataType === srcType) : undefined) ??
      available.find((p) => p.dataType === "any") ??
      (srcType ? available.find((p) => checkPortTypeCompatibility(srcType, p.dataType).compatible) : undefined) ??
      available[0]!;
    return {
      mode: "existing",
      targetPortId: chosen.id,
      createdPort: null,
      nextPorts: null,
      convertPassiveSource,
    };
  }

  const usedIds = new Set(effectiveInputs.map((p) => p.id));
  let seq = Math.max(2, effectiveInputs.length + 1);
  let nextId = `in_${seq}`;
  while (usedIds.has(nextId)) {
    seq += 1;
    nextId = `in_${seq}`;
  }
  const newPort: PortDef = {
    id: nextId,
    label: rawSrcLabel ? `输入·${rawSrcLabel.slice(0, 12)}` : `输入 ${seq}`,
    dataType: srcSpec?.dataType ?? "any",
    role: "required",
    multiple: true,
  };
  return {
    mode: "auto_created",
    targetPortId: newPort.id,
    createdPort: newPort,
    nextPorts: { inputs: [...effectiveInputs, newPort], outputs: effectiveOutputs },
    convertPassiveSource,
  };
}

