/**
 * Canvas Model Layer · Connection planning & disconnect cleanup rules.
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
import {
  COLLECTION_PACKABLE_TYPES,
  INPUT_ROLES,
  OUTPUT_ROLES,
  checkPortCompatibility,
  defaultDeliveryForType,
  incomingEdgesOnPort,
  inferOutputDataType,
  nextInferredPortId,
  parseRailEmptyHandleId,
  type DisconnectCleanupPlan,
  type PlanDisconnectCleanupInput,
  type PlanWireConnectionInput,
  type WireConnectionAction,
  type WireConnectionPlan,
} from "./port-wiring-schema.ts";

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

  // 集合特种篮的预览体系在连线入口就生效，避免“能连上、运行时才被清单拒绝”。
  const collectionKind = targetConfig.collection?.kind;
  if (collectionKind === "album" && (sourceType === "document" || sourceType === "text" || sourceType === "json")) {
    return {
      ok: false,
      reason: "相册只接受图片/视频/音频；文档请连接到文档篮",
      compatibility: { level: "incompatible", reason: "文档预览体系与相册不匹配" },
    };
  }
  if (collectionKind === "document" && (sourceType === "image" || sourceType === "video" || sourceType === "audio")) {
    return {
      ok: false,
      reason: "文档篮只接受 Word/PPT/Excel/PDF/文本；媒体请连接到相册",
      compatibility: { level: "incompatible", reason: "媒体预览体系与文档篮不匹配" },
    };
  }

  // ── 分支 A0：拖线落点在轨槽空输入槽位 → 直接生长新输入端口并接入 ──
  if (parseRailEmptyHandleId(explicitTargetPortId) === "in") {
    if (isChamber) {
      const pinId = nextInferredPortId(inputs, `in_${sourceType}`);
      const pin: PortDef = {
        id: pinId,
        label: sourceLabel || pinId,
        dataType: sourceType,
        role: "required",
        origin: "inferred",
        delivery: "bus_only",
        bundleMode: sourceType === "bundle" ? "packet" : "single",
        ...(sourceType === "bundle" ? { multiple: true } : {}),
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
    const newId = nextInferredPortId(inputs, `in_${sourceType}`);
    const isNewPacket = sourceType === "bundle" || packAsPacket;
    const created: PortDef = {
      id: newId,
      label: sourceLabel || newId,
      dataType: isNewPacket ? "bundle" : sourceType,
      role: "required",
      origin: "inferred",
      delivery: defaultDeliveryForType(isNewPacket ? "bundle" : sourceType),
      bundleMode: isNewPacket ? "packet" : "single",
      ...(isNewPacket ? { multiple: true } : {}),
      inferredFrom: sourceUid,
    };
    inputs.push(created);
    return {
      ok: true,
      targetPortId: created.id,
      action: isNewPacket ? "create_packet" : "create_inferred",
      nextInputs: inputs,
      targetPort: created,
      compatibility: { level: "exact" },
    };
  }

  // ── 分支 A：显式指定了目标端口 ──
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

    // 1. 空闲的显式声明精确同型引脚 → 直接吸附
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

    // 2. 室节点始终新建独立 bus_only 引脚，保证内部节点可分别挂载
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

  // 3. 已有同型槽位（任意可打包模态）→ 自动合并为同类闭包集合（collection）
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
 *   若清空后无剩余口，返回 nextInputs: undefined 恢复默认 in）。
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

/**
 * 从轨槽空输出槽位拖出连线时，自动在源节点上生长一个新的输出端口。
 */
export function planGrowOutputPort(
  existingOutputs: readonly PortDef[],
  opts?: { dataType?: PortDataType; label?: string; role?: OutputPortRole },
): { createdPort: PortDef; nextOutputs: PortDef[] } {
  const outputs: PortDef[] = existingOutputs.map((p) => ({ ...p }));
  const dataType: PortDataType = opts?.dataType ?? "any";
  const prefix = dataType !== "any" ? `out_${dataType}` : "out";
  const id = nextInferredPortId(outputs, prefix);
  const createdPort: PortDef = {
    id,
    label: opts?.label?.trim() || `输出 ${outputs.length + 1}`,
    dataType,
    role: opts?.role ?? "normal",
    origin: "inferred",
  };
  outputs.push(createdPort);
  return { createdPort, nextOutputs: outputs };
}

// ═══════════════════════════════════════════════════════════════════════
// 三、室节点（Chamber）前端钻入、总排同步与圈选封装纯函数（任意嵌套深度）
// ═══════════════════════════════════════════════════════════════════════

