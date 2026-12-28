/**
 * @calcite/graph —— Stage 2 强类型端口演化、兼容性矩阵、打包（Collection / Packet）与按需投递清单（纯函数，零 I/O）。
 *
 * 设计冻结决策：
 * 1. 按模态默认消费模式：
 *    - video / document / file → "on_demand"（视频与大文档严禁默认内联）
 *    - text / image / audio / json / bundle / any → "inline"
 * 2. 双打包模式：
 *    - Collection（bundleMode: "collection"）：任意可打包模态（image/video/audio/document/file/text/json）
 *      多路同型入边自动合并为单口 multiple: true 同类闭包集合（bundleItems）；
 *    - Packet（bundleMode: "packet" / dataType: "bundle"）：任意异构类型混装为统一封包跨线/跨室透传，
 *      完整保留每条项的 dataType / label / content / attachments / delivery。
 * 3. 普通节点 vs 室节点（Chamber）差异化连线与断线回收：
 *    - 室节点落点在节点体时默认分配独立 bus_only 演化引脚，确保室内部节点可分别挂载；
 *    - 室节点断线时若内部仍有连线引用（chamberInternalUsageCount > 0），严禁删除该引脚，而是晋升为 declared。
 */
import type {
  EdgeDefV2,
  InputDeliveryMode,
  MediaAttachment,
  MediaAttachmentKind,
  NodeConfig,
  NodeInstanceDef,
  PortBundleMode,
  PortDataType,
  PortDef,
} from "@calcite/contract";

/** 可合并为同类闭包集合（collection）的数据模态集合。 */
export const COLLECTION_PACKABLE_TYPES: ReadonlySet<PortDataType> = new Set<PortDataType>([
  "image",
  "video",
  "audio",
  "document",
  "file",
  "text",
  "json",
]);

export interface PortCompatibilityResult {
  level: "exact" | "compatible" | "incompatible";
  reason?: string;
}

export interface PlanWireConnectionInput {
  sourceUid: string;
  sourceLabel: string;
  sourceType: PortDataType;
  targetNode: NodeInstanceDef;
  targetConfig: Partial<NodeConfig>;
  targetExistingInputs: PortDef[];
  targetExistingIncomingEdges: EdgeDefV2[];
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
  /** 室节点引脚因内部有引用保护而被晋升为 declared 时为 true。 */
  promotedToDeclared?: boolean;
  /** 若端口列表发生变化，给出新的输入端口列表；普通节点清空全部演化口时返回 undefined 表示恢复默认。 */
  nextInputs?: PortDef[];
}

export interface OnDemandManifestItem {
  portLabel: string;
  fromNodeUid: string;
  dataType: PortDataType;
  content: string;
  attachments?: MediaAttachment[];
}

/**
 * 按数据类型决定默认输入消费模式。
 * video / document / file 强制默认 "on_demand"（绝不把视频/大文件默认内联进上下文）。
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

function isExcalidrawBoard(node: NodeInstanceDef, effectiveConfig: Partial<NodeConfig>): boolean {
  if (node.prefabId === "builtin:source-board") return true;
  if (typeof effectiveConfig.label === "string" && /\.excalidraw(\.json)?$/i.test(effectiveConfig.label.trim())) {
    return true;
  }
  const refs = effectiveConfig.references ?? [];
  return refs.some((ref) => /\.excalidraw(\.json)?$/i.test(ref.trim()));
}

/**
 * 推导节点指定输出端口（或主输出口）的数据模态类型。
 *
 * 优先级：
 * 1. 显式声明的 fromPort.dataType（非 "any"）
 * 2. source 附件种类（image/video/audio/text→document/file；混装→bundle）
 * 3. Excalidraw 画板（references 或 label 含 .excalidraw）→ "image"
 * 4. source.mode === "files" → "document"；source.mode === "media" → "image"
 * 5. outputContract.mode === "plan_json" | "spec_json" | "custom_schema" → "json"
 * 6. 文本 source / worker / judge → "text"
 * 7. 兜底 → "any"
 */
export function inferOutputDataType(
  node: NodeInstanceDef,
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
  if (
    contractMode === "plan_json" ||
    contractMode === "spec_json" ||
    contractMode === "custom_schema"
  ) {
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

function incomingEdgesOnPort(
  edges: EdgeDefV2[],
  portId: string,
  isSoleDefaultIn: boolean,
): EdgeDefV2[] {
  return edges.filter((edge) => {
    if (edge.enabled === false) return false;
    if (edge.kind === "reject" || edge.kind === "error") return false;
    const toPort = edge.toPort?.trim();
    if (toPort && toPort.length > 0) return toPort === portId;
    return isSoleDefaultIn && portId === "in";
  });
}

function nextInferredPortId(existing: PortDef[], prefix: string): string {
  const used = new Set(existing.map((p) => p.id));
  for (let i = 1; i < 10_000; i++) {
    const candidate = `${prefix}_${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${prefix}_${Date.now().toString(36)}`;
}

/**
 * 连线驱动的端口规划与自动演化（普通节点与室节点分治）。
 */
export function planWireConnection(input: PlanWireConnectionInput): WireConnectionPlan {
  const {
    sourceUid,
    sourceLabel,
    sourceType,
    targetConfig,
    targetExistingInputs,
    targetExistingIncomingEdges,
    explicitTargetPortId,
    isChamber = false,
    packAsPacket = false,
  } = input;

  const inputs: PortDef[] = targetExistingInputs.map((p) => ({ ...p }));
  const isSoleDefaultIn = inputs.length === 1 && inputs[0]!.id === "in";

  // ── 分支 A：用户/调用方显式指定了目标端口 ──
  if (explicitTargetPortId !== undefined && explicitTargetPortId.trim().length > 0) {
    const portIdx = inputs.findIndex((p) => p.id === explicitTargetPortId);
    if (portIdx === -1) {
      return {
        ok: false,
        reason: `目标节点不存在输入端口 "${explicitTargetPortId}"`,
      };
    }
    const targetPort = inputs[portIdx]!;
    const compatibility = checkPortCompatibility(
      sourceType,
      targetPort.dataType,
      targetPort.bundleMode,
    );
    if (compatibility.level === "incompatible") {
      return {
        ok: false,
        reason: compatibility.reason,
        compatibility,
      };
    }

    const occupied = incomingEdgesOnPort(
      targetExistingIncomingEdges,
      targetPort.id,
      isSoleDefaultIn && targetPort.id === "in",
    );
    const isPacketPort = targetPort.bundleMode === "packet" || targetPort.dataType === "bundle";
    const isCollectionPort = targetPort.bundleMode === "collection";

    // 空闲或允许聚合的多路口（multiple / collection / packet）直接接入
    if (occupied.length === 0 || targetPort.multiple === true || isCollectionPort || isPacketPort) {
      if (isPacketPort) {
        const needsUpdate = targetPort.multiple !== true || targetPort.bundleMode !== "packet";
        const updated: PortDef = needsUpdate
          ? { ...targetPort, multiple: true, bundleMode: "packet" }
          : targetPort;
        if (needsUpdate) inputs[portIdx] = updated;
        return {
          ok: true,
          targetPortId: updated.id,
          action: occupied.length > 0 ? "append_packet" : "snap_existing",
          targetPort: updated,
          compatibility,
          ...(needsUpdate ? { nextInputs: inputs } : {}),
        };
      }

      if (
        !isChamber &&
        occupied.length > 0 &&
        targetPort.multiple === true &&
        !isCollectionPort &&
        targetPort.dataType === sourceType &&
        COLLECTION_PACKABLE_TYPES.has(sourceType)
      ) {
        const promoted: PortDef = {
          ...targetPort,
          multiple: true,
          bundleMode: "collection",
        };
        inputs[portIdx] = promoted;
        return {
          ok: true,
          targetPortId: promoted.id,
          action: "promote_collection",
          nextInputs: inputs,
          targetPort: promoted,
          compatibility,
        };
      }

      return {
        ok: true,
        targetPortId: targetPort.id,
        action: "snap_existing",
        targetPort,
        compatibility,
      };
    }

    // 单路已占用端口
    if (!isChamber) {
      if (targetPort.dataType === sourceType && COLLECTION_PACKABLE_TYPES.has(sourceType)) {
        const promoted: PortDef = {
          ...targetPort,
          multiple: true,
          bundleMode: "collection",
        };
        inputs[portIdx] = promoted;
        return {
          ok: true,
          targetPortId: promoted.id,
          action: "promote_collection",
          nextInputs: inputs,
          targetPort: promoted,
          compatibility,
        };
      }
      const newId = nextInferredPortId(inputs, `in_${sourceType}`);
      const isNewPacket = sourceType === "bundle";
      const created: PortDef = {
        id: newId,
        label: sourceLabel || newId,
        dataType: sourceType,
        role: "required",
        origin: "inferred",
        delivery: defaultDeliveryForType(sourceType),
        bundleMode: isNewPacket ? "packet" : "single",
        ...(isNewPacket ? { multiple: true } : {}),
        inferredFrom: sourceUid,
      };
      inputs.push(created);
      return {
        ok: true,
        targetPortId: created.id,
        action: "create_inferred",
        nextInputs: inputs,
        targetPort: created,
        compatibility,
      };
    }

    // 室节点单路已占用：派生独立 bus_only 引脚
    const pinId = nextInferredPortId(inputs, `in_${sourceType}`);
    const pin: PortDef = {
      id: pinId,
      label: sourceLabel || pinId,
      dataType: sourceType,
      role: "required",
      origin: "inferred",
      delivery: "bus_only",
      bundleMode: "single",
      inferredFrom: sourceUid,
    };
    inputs.push(pin);
    return {
      ok: true,
      targetPortId: pin.id,
      action: "create_chamber_pin",
      nextInputs: inputs,
      targetPort: pin,
      compatibility,
    };
  }

  // ── 分支 B：落点在节点体（无 explicitTargetPortId） ──

  if (isChamber) {
    if (packAsPacket) {
      const packetIdx = inputs.findIndex(
        (p) => p.dataType === "bundle" || p.bundleMode === "packet",
      );
      if (packetIdx !== -1) {
        const existing = inputs[packetIdx]!;
        const needsUpdate =
          existing.multiple !== true ||
          existing.bundleMode !== "packet" ||
          existing.delivery === undefined;
        const updated: PortDef = needsUpdate
          ? {
              ...existing,
              multiple: true,
              bundleMode: "packet",
              delivery: existing.delivery ?? "bus_only",
            }
          : existing;
        if (needsUpdate) inputs[packetIdx] = updated;
        return {
          ok: true,
          targetPortId: updated.id,
          action: "append_packet",
          targetPort: updated,
          compatibility: { level: "exact" },
          ...(needsUpdate ? { nextInputs: inputs } : {}),
        };
      }
      const packetId = nextInferredPortId(inputs, "in_bundle");
      const createdPacket: PortDef = {
        id: packetId,
        label: "异构封包",
        dataType: "bundle",
        role: "required",
        multiple: true,
        origin: "inferred",
        delivery: "bus_only",
        bundleMode: "packet",
        inferredFrom: sourceUid,
      };
      inputs.push(createdPacket);
      return {
        ok: true,
        targetPortId: createdPacket.id,
        action: "create_packet",
        nextInputs: inputs,
        targetPort: createdPacket,
        compatibility: { level: "exact" },
      };
    }

    // 1. 室节点若有空闲的显式声明精确同型引脚，直接吸附
    const freeDeclared = inputs.find(
      (p) =>
        (p.origin ?? "declared") === "declared" &&
        p.dataType === sourceType &&
        incomingEdgesOnPort(
          targetExistingIncomingEdges,
          p.id,
          isSoleDefaultIn && p.id === "in",
        ).length === 0,
    );
    if (freeDeclared) {
      return {
        ok: true,
        targetPortId: freeDeclared.id,
        action: "snap_existing",
        targetPort: freeDeclared,
        compatibility: { level: "exact" },
      };
    }

    // 2. 否则室节点始终新建独立 bus_only 演化引脚，保证内部节点可分别接线
    const pinId = nextInferredPortId(inputs, `in_${sourceType}`);
    const pin: PortDef = {
      id: pinId,
      label: sourceLabel || pinId,
      dataType: sourceType,
      role: "required",
      origin: "inferred",
      delivery: "bus_only",
      bundleMode: "single",
      inferredFrom: sourceUid,
    };
    inputs.push(pin);
    return {
      ok: true,
      targetPortId: pin.id,
      action: "create_chamber_pin",
      nextInputs: inputs,
      targetPort: pin,
      compatibility: { level: "exact" },
    };
  }

  // ── 普通节点（isChamber === false）──

  // 1. 显式要求异构封包
  if (packAsPacket) {
    const packetIdx = inputs.findIndex(
      (p) => p.dataType === "bundle" || p.bundleMode === "packet",
    );
    if (packetIdx !== -1) {
      const existing = inputs[packetIdx]!;
      const needsUpdate = existing.multiple !== true || existing.bundleMode !== "packet";
      const updated: PortDef = needsUpdate
        ? { ...existing, multiple: true, bundleMode: "packet" }
        : existing;
      if (needsUpdate) inputs[packetIdx] = updated;
      return {
        ok: true,
        targetPortId: updated.id,
        action: "append_packet",
        targetPort: updated,
        compatibility: { level: "exact" },
        ...(needsUpdate ? { nextInputs: inputs } : {}),
      };
    }
    const packetId = nextInferredPortId(inputs, "in_bundle");
    const createdPacket: PortDef = {
      id: packetId,
      label: "异构封包",
      dataType: "bundle",
      role: "required",
      multiple: true,
      origin: "inferred",
      delivery: defaultDeliveryForType("bundle"),
      bundleMode: "packet",
      inferredFrom: sourceUid,
    };
    inputs.push(createdPacket);
    return {
      ok: true,
      targetPortId: createdPacket.id,
      action: "create_packet",
      nextInputs: inputs,
      targetPort: createdPacket,
      compatibility: { level: "exact" },
    };
  }

  // 2. 空闲的显式声明精确同型槽位
  const freeDeclared = inputs.find(
    (p) =>
      (p.origin ?? "declared") === "declared" &&
      p.dataType === sourceType &&
      (sourceType === "any" || p.dataType !== "any") &&
      incomingEdgesOnPort(
        targetExistingIncomingEdges,
        p.id,
        isSoleDefaultIn && p.id === "in",
      ).length === 0,
  );
  if (freeDeclared) {
    return {
      ok: true,
      targetPortId: freeDeclared.id,
      action: "snap_existing",
      targetPort: freeDeclared,
      compatibility: { level: "exact" },
    };
  }

  // 3. 已有同型槽位（非 any）→ 自动合并为同类闭包集合（collection）
  if (sourceType !== "any" && COLLECTION_PACKABLE_TYPES.has(sourceType)) {
    const sameTypeIdx = inputs.findIndex(
      (p) => p.dataType === sourceType && p.bundleMode !== "packet",
    );
    if (sameTypeIdx !== -1) {
      const existing = inputs[sameTypeIdx]!;
      const promoted: PortDef = {
        ...existing,
        multiple: true,
        bundleMode: "collection",
      };
      inputs[sameTypeIdx] = promoted;
      return {
        ok: true,
        targetPortId: promoted.id,
        action: "promote_collection",
        nextInputs: inputs,
        targetPort: promoted,
        compatibility: { level: "exact" },
      };
    }
  }

  // 4. 仅有一个未使用的默认 "in" (any) 槽位 → 特化演化为 sourceType
  if (
    isSoleDefaultIn &&
    inputs[0]!.dataType === "any" &&
    incomingEdgesOnPort(targetExistingIncomingEdges, "in", true).length === 0
  ) {
    const only = inputs[0]!;
    const wasImplicit = !targetConfig.ports?.inputs || targetConfig.ports.inputs.length === 0;
    const isPacket = sourceType === "bundle";
    const evolved: PortDef = {
      ...only,
      dataType: sourceType,
      delivery: defaultDeliveryForType(sourceType),
      bundleMode: isPacket ? "packet" : "single",
      ...(isPacket ? { multiple: true } : {}),
      origin: wasImplicit ? "inferred" : (only.origin ?? "declared"),
      ...(wasImplicit ? { inferredFrom: sourceUid } : {}),
      ...(wasImplicit && sourceLabel ? { label: sourceLabel } : {}),
    };
    inputs[0] = evolved;
    return {
      ok: true,
      targetPortId: evolved.id,
      action: "specialize_default",
      nextInputs: inputs,
      targetPort: evolved,
      compatibility: { level: "exact" },
    };
  }

  // 5. 新建具名强类型演化输入端口
  const newId = nextInferredPortId(inputs, `in_${sourceType}`);
  const isNewPacket = sourceType === "bundle";
  const created: PortDef = {
    id: newId,
    label: sourceLabel || newId,
    dataType: sourceType,
    role: "required",
    origin: "inferred",
    delivery: defaultDeliveryForType(sourceType),
    bundleMode: isNewPacket ? "packet" : "single",
    ...(isNewPacket ? { multiple: true } : {}),
    inferredFrom: sourceUid,
  };
  inputs.push(created);
  return {
    ok: true,
    targetPortId: created.id,
    action: "create_inferred",
    nextInputs: inputs,
    targetPort: created,
    compatibility: { level: "exact" },
  };
}

/**
 * 断线时的端口回收策略：
 * - 普通节点：仅当 origin === "inferred" 且 remainingEdgesOnPort === 0 时回收（严禁删除 declared 口；
 *   若清空后无剩余口，返回 nextInputs: undefined 交由调用方回落默认 in）。
 * - 室节点：若 chamberInternalUsageCount > 0，严禁删除，改为晋升 origin: "declared" 保护内部接线；
 *   仅当 origin === "inferred" && remainingEdgesOnPort === 0 && (chamberInternalUsageCount ?? 0) === 0 时回收。
 */
export function planDisconnectCleanup(input: PlanDisconnectCleanupInput): DisconnectCleanupPlan {
  const {
    targetConfig,
    disconnectedPortId,
    remainingEdgesOnPort,
    isChamber = false,
    chamberInternalUsageCount = 0,
  } = input;

  const inputs = targetConfig.ports?.inputs ?? [];
  const idx = inputs.findIndex((p) => p.id === disconnectedPortId);
  if (idx === -1) return { shouldRemovePort: false };

  const port = inputs[idx]!;
  if (port.origin !== "inferred") {
    return { shouldRemovePort: false };
  }
  if (remainingEdgesOnPort > 0) {
    return { shouldRemovePort: false };
  }

  if (isChamber && chamberInternalUsageCount > 0) {
    const nextInputs = inputs.map((p, i) =>
      i === idx ? { ...p, origin: "declared" as const } : { ...p },
    );
    return {
      shouldRemovePort: false,
      promotedToDeclared: true,
      nextInputs,
    };
  }

  const remaining = inputs.filter((_, i) => i !== idx).map((p) => ({ ...p }));
  if (isChamber) {
    return {
      shouldRemovePort: true,
      nextInputs: remaining,
    };
  }
  return {
    shouldRemovePort: true,
    nextInputs: remaining.length > 0 ? remaining : undefined,
  };
}

const ON_DEMAND_PREVIEW_MAX_CHARS = 120;

function compactPreview(content: string): string {
  const normalized = content.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return "(无正文文本)";
  if (normalized.length <= ON_DEMAND_PREVIEW_MAX_CHARS) return normalized;
  return `${normalized.slice(0, ON_DEMAND_PREVIEW_MAX_CHARS)}…`;
}

/**
 * 逻辑行数（与 `wc -l` 对齐）：
 * - 末尾 LF/CRLF 只结束最后一行，不额外产生一个空行；
 * - LF 与 CRLF 计数一致；空文本 0 行；仅一个换行算 1 行。
 */
export function countTextLines(text: string): number {
  if (text.length === 0) return 0;
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

/**
 * 生成按需输入（on_demand）的轻量清单段，避免把大文档正文或视频载荷直接膨胀进主提示词。
 */
export function formatOnDemandManifest(items: OnDemandManifestItem[]): string {
  if (items.length === 0) return "";
  const lines: string[] = ["[按需输入清单 · 未内联正文，需查看时请按路径/引用读取]"];
  for (const item of items) {
    const charCount = item.content.length;
    const lineCount = countTextLines(item.content);
    const metaParts: string[] = [
      `来源: ${item.fromNodeUid}`,
      `${charCount} 字符 / ${lineCount} 行`,
    ];
    if (item.attachments && item.attachments.length > 0) {
      const uris = item.attachments
        .map((att) => (att.name ? `${att.uri} (${att.name})` : att.uri))
        .join(", ");
      metaParts.push(`附件: ${uris}`);
    }
    lines.push(`- [${item.dataType}] ${item.portLabel}（${metaParts.join("｜")}）`);
    lines.push(`  摘要预览: ${compactPreview(item.content)}`);
  }
  return lines.join("\n");
}
