/**
 * Canvas Model Layer · Wrap selection into chamber, test graph id, and topology diff-to-ops.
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
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  checkPortCompatibility,
  defaultDeliveryForType,
  inferOutputDataType,
  type WrapSelectionIntoChamberInput,
  type WrapSelectionIntoChamberResult,
} from "./port-wiring-schema.ts";
import {
  compareIds,
  createEmptyChamber,
  createInputBusNode,
  createOutputBusNode,
  defaultNodeLayout,
  findDeclaredPort,
  isChamberBusUid,
  outputRoleForEdgeKind,
  sanitizePinToken,
  syncChamberPorts,
  uniqueId,
} from "./port-wiring-chamber.ts";

export function wrapSelectionIntoChamber(
  input: WrapSelectionIntoChamberInput,
): WrapSelectionIntoChamberResult {
  const chamberUid = input.chamberUid.trim();
  if (!chamberUid || isChamberBusUid(chamberUid)) {
    throw new Error(`非法的子流程 UID：${input.chamberUid}`);
  }
  if (input.topology.nodes[chamberUid] !== undefined) {
    throw new Error(`子流程 UID 已存在：${chamberUid}`);
  }

  const selectedUnique: string[] = [];
  const seenSel = new Set<string>();
  for (const uid of input.selectedUids) {
    if (seenSel.has(uid) || isChamberBusUid(uid)) continue;
    const node = input.topology.nodes[uid];
    if (!node || node.lifecycle !== "active") continue;
    seenSel.add(uid);
    selectedUnique.push(uid);
  }
  if (selectedUnique.length === 0) {
    throw new Error("至少需要选中一个活跃的非总排节点才能封装为子流程");
  }

  const selectedSorted = [...selectedUnique].sort(compareIds);
  const selectedSet = new Set(selectedSorted);

  const nextTopology = structuredClone(input.topology);
  const nextLayout = input.layout ? structuredClone(input.layout) : undefined;

  const inlineNodes: Record<string, NodeInstance> = {};
  const inlineEdges: Record<string, EdgeDef> = {};

  for (const uid of selectedSorted) {
    inlineNodes[uid] = structuredClone(nextTopology.nodes[uid]!);
  }

  const allOuterEdges = Object.values(input.topology.edges).sort((a, b) =>
    compareIds(a.id, b.id),
  );
  const usedInlineEdgeIds = new Set<string>();
  const usedInputPinIds = new Set<string>();
  const usedOutputPinIds = new Set<string>();

  const createdInputPins: PortDef[] = [];
  const createdOutputPins: PortDef[] = [];
  const inputMap: Record<string, string> = {};
  const outputMap: Record<string, string> = {};

  // 1. 收集完全内部边
  for (const edge of allOuterEdges) {
    if (selectedSet.has(edge.from) && selectedSet.has(edge.to)) {
      inlineEdges[edge.id] = structuredClone(edge);
      usedInlineEdgeIds.add(edge.id);
      delete nextTopology.edges[edge.id];
    }
  }

  let inSeq = 0;
  let outSeq = 0;

  // 2. 处理跨边界入边与跨边界出边
  for (const edge of allOuterEdges) {
    const fromInside = selectedSet.has(edge.from);
    const toInside = selectedSet.has(edge.to);

    if (!fromInside && toInside) {
      inSeq += 1;
      const fromNode = input.topology.nodes[edge.from];
      const toNode = input.topology.nodes[edge.to];
      const targetPortDef = findDeclaredPort(toNode, "inputs", edge.toPort);
      const sourcePortDef = findDeclaredPort(fromNode, "outputs", edge.fromPort);

      const candidateBase =
        edge.toPort && edge.toPort !== "in"
          ? sanitizePinToken(edge.toPort)
          : edge.fromPort && edge.fromPort !== "required" && edge.fromPort !== "out"
            ? sanitizePinToken(edge.fromPort)
            : `in_${inSeq}`;
      const pinId = uniqueId(candidateBase, usedInputPinIds);
      usedInputPinIds.add(pinId);

      const dataType: PortDataType =
        targetPortDef?.dataType ?? sourcePortDef?.dataType ?? "any";
      const targetLabel = toNode?.overrides.label || edge.to;
      const pinLabel =
        edge.label?.trim() ||
        targetPortDef?.label ||
        `${targetLabel} · ${edge.toPort || `输入 ${inSeq}`}`;

      const inputPin: PortDef = {
        id: pinId,
        label: pinLabel,
        dataType,
        role: edge.kind === "optional" ? "optional" : "required",
        ...(edge.kind === "optional" ? { optional: true } : {}),
        origin: "declared",
        delivery: "bus_only",
        multiple: true,
      };
      createdInputPins.push(inputPin);
      inputMap[pinId] = edge.id;

      nextTopology.edges[edge.id] = {
        ...structuredClone(edge),
        to: chamberUid,
        toPort: pinId,
      };

      const internalEdgeId = uniqueId(`${edge.id}__in`, usedInlineEdgeIds);
      usedInlineEdgeIds.add(internalEdgeId);
      const internalKind: EdgeKind = edge.kind === "optional" ? "optional" : "required";
      inlineEdges[internalEdgeId] = {
        id: internalEdgeId,
        from: CHAMBER_INPUT_BUS_UID,
        to: edge.to,
        fromPort: pinId,
        ...(edge.toPort !== undefined ? { toPort: edge.toPort } : {}),
        kind: internalKind,
        ...(edge.label !== undefined ? { label: edge.label } : {}),
        enabled: edge.enabled,
      };
    } else if (fromInside && !toInside) {
      outSeq += 1;
      const fromNode = input.topology.nodes[edge.from];
      const toNode = input.topology.nodes[edge.to];
      const sourcePortDef = findDeclaredPort(fromNode, "outputs", edge.fromPort);
      const targetPortDef = findDeclaredPort(toNode, "inputs", edge.toPort);

      const candidateBase =
        edge.fromPort && edge.fromPort !== "required" && edge.fromPort !== "out"
          ? sanitizePinToken(edge.fromPort)
          : edge.toPort && edge.toPort !== "in"
            ? sanitizePinToken(edge.toPort)
            : `out_${outSeq}`;
      const pinId = uniqueId(candidateBase, usedOutputPinIds);
      usedOutputPinIds.add(pinId);

      const dataType: PortDataType =
        sourcePortDef?.dataType ?? targetPortDef?.dataType ?? "any";
      const sourceLabel = fromNode?.overrides.label || edge.from;
      const pinLabel =
        edge.label?.trim() ||
        sourcePortDef?.label ||
        `${sourceLabel} · ${edge.fromPort || `输出 ${outSeq}`}`;

      const outputPin: PortDef = {
        id: pinId,
        label: pinLabel,
        dataType,
        role: outputRoleForEdgeKind(edge.kind),
        ...(edge.conditionRoute !== undefined ? { routeKey: edge.conditionRoute } : {}),
        origin: "declared",
      };
      createdOutputPins.push(outputPin);
      outputMap[pinId] = edge.id;

      const internalEdgeId = uniqueId(`${edge.id}__out`, usedInlineEdgeIds);
      usedInlineEdgeIds.add(internalEdgeId);
      inlineEdges[internalEdgeId] = {
        id: internalEdgeId,
        from: edge.from,
        to: CHAMBER_OUTPUT_BUS_UID,
        ...(edge.fromPort !== undefined ? { fromPort: edge.fromPort } : {}),
        toPort: pinId,
        kind: edge.kind,
        ...(edge.conditionRoute !== undefined ? { conditionRoute: edge.conditionRoute } : {}),
        ...(edge.label !== undefined ? { label: edge.label } : {}),
        enabled: edge.enabled,
      };

      nextTopology.edges[edge.id] = {
        ...structuredClone(edge),
        from: chamberUid,
        fromPort: pinId,
      };
    }
  }

  const chamberName = input.chamberLabel?.trim() || `子流程 ${chamberUid}`;
  const inlineGraphId = `${chamberUid}_inline`;
  inlineNodes[CHAMBER_INPUT_BUS_UID] = createInputBusNode(createdInputPins);
  inlineNodes[CHAMBER_OUTPUT_BUS_UID] = createOutputBusNode(createdOutputPins);

  const inlineGraph: Topology = {
    schemaVersion: 2,
    id: inlineGraphId,
    name: chamberName,
    profileTags: [],
    version: 1,
    maxLoopCount: input.topology.maxLoopCount,
    blackboard: structuredClone(input.topology.blackboard),
    nodes: inlineNodes,
    edges: inlineEdges,
  };

  // 坐标归一化（左总排 x=80，中间节点从 x=340 起，右总排在所有节点右侧）
  const origEntries = new Map<string, LayoutEntry>();
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  selectedSorted.forEach((uid, idx) => {
    const entry = input.layout?.nodes[uid]
      ? structuredClone(input.layout.nodes[uid]!)
      : defaultNodeLayout(idx);
    origEntries.set(uid, entry);
    if (entry.x < minX) minX = entry.x;
    if (entry.y < minY) minY = entry.y;
    if (entry.x + entry.w > maxX) maxX = entry.x + entry.w;
    if (entry.y + entry.h > maxY) maxY = entry.y + entry.h;
  });

  if (!Number.isFinite(minX)) minX = 0;
  if (!Number.isFinite(minY)) minY = 0;
  if (!Number.isFinite(maxX)) maxX = 240;
  if (!Number.isFinite(maxY)) maxY = 120;

  const shiftX = 340 - minX;
  const shiftY = 80 - minY;
  const inlineLayoutNodes: Record<string, LayoutEntry> = {};

  let normMaxRight = 580;
  let normMinY = Number.POSITIVE_INFINITY;
  let normMaxBottom = Number.NEGATIVE_INFINITY;

  for (const uid of selectedSorted) {
    const orig = origEntries.get(uid)!;
    const moved: LayoutEntry = {
      ...orig,
      x: Math.round(orig.x + shiftX),
      y: Math.round(orig.y + shiftY),
    };
    inlineLayoutNodes[uid] = moved;
    if (moved.x + moved.w > normMaxRight) normMaxRight = moved.x + moved.w;
    if (moved.y < normMinY) normMinY = moved.y;
    if (moved.y + moved.h > normMaxBottom) normMaxBottom = moved.y + moved.h;
  }

  const normCenterY =
    Number.isFinite(normMinY) && Number.isFinite(normMaxBottom)
      ? (normMinY + normMaxBottom) / 2
      : 220;
  const inBusH = Math.max(140, 60 + createdInputPins.length * 36);
  const outBusH = Math.max(140, 60 + createdOutputPins.length * 36);

  inlineLayoutNodes[CHAMBER_INPUT_BUS_UID] = {
    x: 80,
    y: Math.max(80, Math.round(normCenterY - inBusH / 2)),
    w: 180,
    h: inBusH,
  };
  inlineLayoutNodes[CHAMBER_OUTPUT_BUS_UID] = {
    x: Math.max(760, Math.round(normMaxRight + 100)),
    y: Math.max(80, Math.round(normCenterY - outBusH / 2)),
    w: 180,
    h: outBusH,
  };

  const inlineLayout: Layout = {
    schemaVersion: 1,
    graphId: inlineGraphId,
    nodes: inlineLayoutNodes,
  };

  for (const uid of selectedSorted) {
    delete nextTopology.nodes[uid];
  }

  const rawChamberNode: NodeInstance = {
    uid: chamberUid,
    prefabId: "builtin:chamber",
    primitive: "subgraph",
    overrides: {
      label: chamberName,
      persona: "",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "text" },
      ports: {
        inputs: createdInputPins,
        outputs: createdOutputPins,
      },
      subgraph: {
        mode: "chamber",
        targetGraphId: "",
        inputMap,
        outputMap,
        inlineGraph,
        inlineLayout,
      },
    },
    lifecycle: "active",
    execMode: "active",
  };

  const chamberNode = syncChamberPorts(rawChamberNode, "outer_to_inner");
  nextTopology.nodes[chamberUid] = chamberNode;

  if (nextLayout) {
    for (const uid of selectedSorted) {
      delete nextLayout.nodes[uid];
    }
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;
    const chipW = 260;
    const chipH = Math.max(140, 64 + Math.max(createdInputPins.length, createdOutputPins.length) * 32);
    nextLayout.nodes[chamberUid] = {
      x: Math.round(centerX - chipW / 2),
      y: Math.round(centerY - chipH / 2),
      w: chipW,
      h: chipH,
    };
  }

  return {
    topology: nextTopology,
    ...(nextLayout !== undefined ? { layout: nextLayout } : {}),
    chamberUid,
    createdInputPins: chamberNode.overrides.ports?.inputs ?? [],
    createdOutputPins: chamberNode.overrides.ports?.outputs ?? [],
  };
}

// ═══════════════════════════════════════════════════════════════════════
// 五、室节点沙箱图 ID 与草稿拓扑最小 Diff（撤销 / 重做）
// ═══════════════════════════════════════════════════════════════════════

/**
 * 为室节点独立沙箱试跑计算安全、确定性的派生图 ID（仅含 `[A-Za-z0-9_.-]`，不以 `.` 结尾）。
 * 与 `packages/graph/src/chamber.ts` 保持逐字同构。
 */
export function resolveChamberTestGraphId(rootGraphId: string, chamberPath: readonly string[]): string {
  const sanitizeSegment = (raw: string): string => {
    const cleaned = raw.trim().replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^\.+|\.+$/g, "");
    return cleaned.length > 0 ? cleaned : "ch";
  };
  const rootSeg = sanitizeSegment(rootGraphId);
  const pathSeg = chamberPath.map(sanitizeSegment).join("__");
  const combined = pathSeg.length > 0 ? `${rootSeg}__ch_${pathSeg}` : `${rootSeg}__ch`;
  return combined.replace(/[. ]+$/, "") || "chamber_test";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 确定性序列化（按键字典序递归排序），用于消除对象属性顺序差异引起的伪 Diff。 */
function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalStringify(item))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(record[k])}`).join(",")}}`;
}

function edgeComparable(edge: EdgeDef): Record<string, unknown> {
  const out: Record<string, unknown> = {
    from: edge.from,
    to: edge.to,
    kind: edge.kind,
    enabled: edge.enabled,
  };
  if (edge.fromPort !== undefined) out.fromPort = edge.fromPort;
  if (edge.toPort !== undefined) out.toPort = edge.toPort;
  if (edge.conditionRoute !== undefined) out.conditionRoute = edge.conditionRoute;
  if (edge.label !== undefined) out.label = edge.label;
  return out;
}

/**
 * 计算将 `fromTopology` 变换为 `toTopology` 的最小 `GraphOp[]`（适配 `commitMode: "draft"` 撤销/重做）。
 *
 * 严格遵循依赖顺序：
 * 1. `update_graph_meta` / `blackboard` 变更
 * 2. 恢复已归档节点（`restore_node`）与新建缺失节点（`instantiate_prefab` / `add_custom_node`）
 * 3. 更新存量节点的 `overrides`（`patch_node_overrides`）与 `execMode`（`set_node_exec_mode`）
 * 4. 删除移除的边、更新变更的边、新增新边（均在节点恢复/创建之后）
 * 5. 归档需要移除或归档的节点（`archive_node`，在删边之后）
 */
export function diffTopologiesToOps(
  fromTopology: Topology,
  toTopology: Topology,
): Array<Record<string, unknown>> {
  const ops: Array<Record<string, unknown>> = [];

  // 1. 图级元信息变更
  const metaPatch: Record<string, unknown> = {};
  if (fromTopology.name !== toTopology.name) {
    metaPatch.name = toTopology.name;
  }
  if ((fromTopology.description ?? "") !== (toTopology.description ?? "")) {
    metaPatch.description = toTopology.description ?? "";
  }
  if (fromTopology.maxLoopCount !== toTopology.maxLoopCount) {
    metaPatch.maxLoopCount = toTopology.maxLoopCount;
  }
  if (Object.keys(metaPatch).length > 0) {
    ops.push({ op: "update_graph_meta", patch: metaPatch });
  }

  // 黑板槽位变更
  const fromBoard = fromTopology.blackboard ?? {};
  const toBoard = toTopology.blackboard ?? {};
  for (const key of Object.keys(fromBoard)) {
    if (!(key in toBoard)) {
      ops.push({ op: "delete_blackboard_slot", key });
    }
  }
  for (const [key, slot] of Object.entries(toBoard)) {
    if (!(key in fromBoard) || canonicalStringify(fromBoard[key]) !== canonicalStringify(slot)) {
      ops.push({ op: "upsert_blackboard_slot", slot: structuredClone(slot) });
    }
  }

  const restoredNodeUids = new Set<string>();
  const archiveLaterUids: string[] = [];

  // 2. 先恢复被归档节点、再创建全新节点（确保后续 patch 与 add_edge 目标均已就绪）
  for (const [uid, toNode] of Object.entries(toTopology.nodes)) {
    const fromNode = fromTopology.nodes[uid];
    if (!fromNode) {
      if (toNode.prefabId) {
        ops.push({
          op: "instantiate_prefab",
          prefabId: toNode.prefabId,
          uid,
          overrides: structuredClone(toNode.overrides ?? {}),
        });
      } else {
        ops.push({
          op: "add_custom_node",
          uid,
          primitive: toNode.primitive,
          config: structuredClone(toNode.overrides ?? {}),
        });
      }
      if (toNode.execMode && toNode.execMode !== "active") {
        ops.push({ op: "set_node_exec_mode", uid, execMode: toNode.execMode });
      }
      if (toNode.lifecycle === "archived") {
        archiveLaterUids.push(uid);
      }
      continue;
    }

    if (fromNode.lifecycle === "archived" && toNode.lifecycle === "active") {
      ops.push({ op: "restore_node", uid });
      restoredNodeUids.add(uid);
    }
  }

  // 3. 存量节点的 overrides 与 execMode 差异（同时透明覆盖任意嵌套室节点 subgraph 修改）
  for (const [uid, toNode] of Object.entries(toTopology.nodes)) {
    const fromNode = fromTopology.nodes[uid];
    if (!fromNode) continue;

    const fromOverrides = (fromNode.overrides ?? {}) as Record<string, unknown>;
    const toOverrides = (toNode.overrides ?? {}) as Record<string, unknown>;

    const unsetFields: string[] = [];
    for (const key of Object.keys(fromOverrides)) {
      if (fromOverrides[key] !== undefined && toOverrides[key] === undefined) {
        unsetFields.push(key);
      }
    }

    const patch: Record<string, unknown> = {};
    const resetNestedKeys: string[] = [];
    for (const key of Object.keys(toOverrides)) {
      const toVal = toOverrides[key];
      if (toVal === undefined) continue;
      const fromVal = fromOverrides[key];
      if (canonicalStringify(fromVal) !== canonicalStringify(toVal)) {
        patch[key] = structuredClone(toVal);
        // GraphEditor.mergeIntoOverrides 对嵌套配置键做子键合并；若子键被删，先整键 unset 再写入新值。
        if (isPlainRecord(fromVal) && isPlainRecord(toVal)) {
          const hasRemovedSubKey = Object.keys(fromVal).some(
            (subKey) => fromVal[subKey] !== undefined && toVal[subKey] === undefined,
          );
          if (hasRemovedSubKey) {
            resetNestedKeys.push(key);
          }
        }
      }
    }

    if (resetNestedKeys.length > 0) {
      ops.push({
        op: "patch_node_overrides",
        uid,
        patch: {},
        unsetFields: resetNestedKeys,
      });
    }
    if (Object.keys(patch).length > 0 || unsetFields.length > 0) {
      ops.push({
        op: "patch_node_overrides",
        uid,
        patch,
        ...(unsetFields.length > 0 ? { unsetFields } : {}),
      });
    }

    if (fromNode.execMode !== toNode.execMode) {
      ops.push({ op: "set_node_exec_mode", uid, execMode: toNode.execMode });
    }
  }

  // 预计算即将归档的节点集合，供边 diff 判断 enabled 变化是否会由 archive_node 自动处理
  const archivingNodeUids = new Set<string>(archiveLaterUids);
  for (const [uid, fromNode] of Object.entries(fromTopology.nodes)) {
    const toNode = toTopology.nodes[uid];
    if (fromNode.lifecycle === "active" && (!toNode || toNode.lifecycle === "archived")) {
      archivingNodeUids.add(uid);
    }
  }

  // 4. 边变更：先删、再改、再加（在节点恢复/创建之后，归档节点之前）
  const recreateEdgeIds = new Set<string>();
  for (const [edgeId, fromEdge] of Object.entries(fromTopology.edges)) {
    const toEdge = toTopology.edges[edgeId];
    if (!toEdge) {
      ops.push({ op: "delete_edge", id: edgeId });
      continue;
    }
    const fromComp = edgeComparable(fromEdge);
    const toComp = edgeComparable(toEdge);
    // 若可选属性（如 fromPort/toPort/label/conditionRoute）被删除，JSON-RPC 无法传递 undefined，
    // 采用 delete_edge + add_edge 无损重建。
    const removedOptionalKey = Object.keys(fromComp).some((k) => !(k in toComp));
    if (removedOptionalKey) {
      ops.push({ op: "delete_edge", id: edgeId });
      recreateEdgeIds.add(edgeId);
    }
  }

  for (const [edgeId, toEdge] of Object.entries(toTopology.edges)) {
    const fromEdge = fromTopology.edges[edgeId];
    if (!fromEdge || recreateEdgeIds.has(edgeId)) {
      ops.push({ op: "add_edge", edge: structuredClone(toEdge) });
      continue;
    }

    const fromComp = edgeComparable(fromEdge);
    const toComp = edgeComparable(toEdge);
    const patch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(toComp)) {
      if (canonicalStringify(fromComp[k]) !== canonicalStringify(v)) {
        patch[k] = structuredClone(v);
      }
    }

    // 若端点刚被 restore_node 自动启用，但目标拓扑中该边保持禁用，需显式写回 enabled: false。
    const endpointRestored = restoredNodeUids.has(toEdge.from) || restoredNodeUids.has(toEdge.to);
    if (endpointRestored && toEdge.enabled === false) {
      patch.enabled = false;
    }

    // 若唯一差异是 enabled: true -> false 且某端点即将被 archive_node 归档，交由 archive_node 保留 archivedByNode 标记。
    const endpointArchiving = archivingNodeUids.has(toEdge.from) || archivingNodeUids.has(toEdge.to);
    if (
      endpointArchiving &&
      Object.keys(patch).length === 1 &&
      patch.enabled === false &&
      fromEdge.enabled === true
    ) {
      continue;
    }

    if (Object.keys(patch).length > 0) {
      ops.push({ op: "update_edge", id: edgeId, patch });
    }
  }

  // 5. 归档需移除/归档的节点（在删边之后执行）
  for (const uid of archivingNodeUids) {
    ops.push({ op: "archive_node", uid, reason: "undo/redo" });
  }

  return ops;
}

