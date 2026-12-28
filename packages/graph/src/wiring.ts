/**
 * @calcite/graph —— 纯布线元件（线头 / 集线器 / 传线盒组）编译期透明缝合引擎。
 *
 * 设计原则：
 * 1. 布线元件（`config.wiring`）是一等画布节点（完整参与撤销重做、布局、室节点、图包存储）；
 * 2. 在 `diagnoseGraphV2` 与 `compileGraphV2` 前执行 `desugarWiringTopology`，
 *    将 `reroute` / `hub` / `relay_in -> relay_out` 链条透明缝合为业务节点之间的等价直连边；
 * 3. 运行时零开销、零垃圾产物，保留原上游节点溯源、端口数据类型、reject / error / conditional 边语义，
 *    并天然继承 E01/E03 环检测 + 新增布线专属诊断（E14/W08/W09/W10）。
 */
import {
  PrefabError,
  canonicalJson,
  sha256Hex,
  type EdgeDefV2,
  type EdgeKind,
  type EdgeTransformConfig,
  type GraphDiagnostic,
  type GraphTopologyDef,
  type NodeConfig,
  type NodeInstanceDef,
  type NodeWiringConfig,
  type PortDef,
  type WiringChannelDef,
  type WiringKind,
} from "@calcite/contract";
import type { PrefabRegistryPort } from "./ports.ts";

/** 集线器与收线盒底部常驻的“接入新线头”开放槽端口 ID。 */
export const WIRING_ADD_PORT_ID = "__add__";

export interface WiringEdgeProvenance {
  virtualEdgeId: string;
  sourceEdgeId: string;
  targetEdgeId: string;
  wiringNodeUids: string[];
  originalEdgeIds: string[];
  channelIds: string[];
}

export interface DesugarWiringResult {
  topology: GraphTopologyDef;
  diagnostics: GraphDiagnostic[];
  wiringUids: ReadonlySet<string>;
  hadWiring: boolean;
  edgeChains: Record<string, WiringEdgeProvenance>;
}

const EDGE_KIND_PRIORITY: Record<EdgeKind, number> = {
  required: 0,
  optional: 1,
  conditional: 2,
  error: 3,
  reject: 4,
  return: 5,
};

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 判断节点配置是否属于纯布线元件。 */
export function isWiringConfig(config?: Partial<NodeConfig> | null): boolean {
  return config?.wiring !== undefined && config.wiring !== null;
}

/** 提取布线元件种类。 */
export function getWiringKind(config?: Partial<NodeConfig> | null): WiringKind | undefined {
  return config?.wiring?.kind;
}

/** 归一化传线盒组配对键（优先 groupId，兜底 trim 后的 groupName）。 */
export function normalizeRelayGroupKey(wiring?: NodeWiringConfig | null): string {
  if (!wiring) return "";
  const id = wiring.groupId?.trim();
  if (id) return id;
  const name = wiring.groupName?.trim();
  if (name) return `name:${name}`;
  return "";
}

/** 根据布线配置生成标准端口声明（集线器与收线盒自动保留底部 `__add__` 开放槽）。 */
export function buildWiringPorts(wiring: NodeWiringConfig): { inputs: PortDef[]; outputs: PortDef[] } {
  if (wiring.kind === "reroute") {
    return {
      inputs: [{ id: "in", label: "输入", dataType: "any", role: "required", multiple: true }],
      outputs: [{ id: "out", label: "输出", dataType: "any", role: "normal" }],
    };
  }
  const channels: WiringChannelDef[] = wiring.channels ?? [];
  const addSlot: PortDef = {
    id: WIRING_ADD_PORT_ID,
    label: "接入新线头",
    dataType: "any",
    role: "optional",
    optional: true,
  };
  if (wiring.kind === "hub") {
    return {
      inputs: [
        ...channels.map<PortDef>((ch) => ({
          id: ch.id,
          label: ch.label,
          dataType: ch.dataType,
          role: "optional",
          optional: true,
          multiple: true,
        })),
        addSlot,
      ],
      outputs: channels.map<PortDef>((ch) => ({
        id: ch.id,
        label: ch.label,
        dataType: ch.dataType,
        role: "normal",
      })),
    };
  }
  if (wiring.kind === "relay_in") {
    return {
      inputs: [
        ...channels.map<PortDef>((ch) => ({
          id: ch.id,
          label: ch.label,
          dataType: ch.dataType,
          role: "optional",
          optional: true,
          multiple: true,
        })),
        addSlot,
      ],
      outputs: [],
    };
  }
  // relay_out：只出不收，严格镜像收线盒通道清单
  return {
    inputs: [],
    outputs: channels.map<PortDef>((ch) => ({
      id: ch.id,
      label: ch.label,
      dataType: ch.dataType,
      role: "normal",
    })),
  };
}

function mergeEdgeKind(a: EdgeKind, b: EdgeKind): EdgeKind {
  return EDGE_KIND_PRIORITY[b] > EDGE_KIND_PRIORITY[a] ? b : a;
}

function pushDiag(
  out: GraphDiagnostic[],
  code: string,
  severity: "error" | "warning",
  message: string,
  where: { nodeId?: string; edgeId?: string } = {},
): void {
  const diag: GraphDiagnostic = { code, severity, message };
  if (where.nodeId !== undefined) diag.nodeId = where.nodeId;
  if (where.edgeId !== undefined) diag.edgeId = where.edgeId;
  out.push(diag);
}

/** 判断节点实例是否为布线节点（需要预制件注册表解析 defaults + overrides）。 */
export function isWiringNodeInstance(
  instance: NodeInstanceDef,
  prefabs?: PrefabRegistryPort,
): boolean {
  if (instance.overrides?.wiring) return true;
  if (instance.prefabId?.startsWith("builtin:wiring-")) return true;
  if (!prefabs) return false;
  try {
    return isWiringConfig(prefabs.resolveInstance(instance));
  } catch {
    return false;
  }
}

function resolveWiringWithoutRegistry(instance: NodeInstanceDef): { wiring: NodeWiringConfig; label: string } | null {
  const fromOverride = instance.overrides?.wiring;
  if (fromOverride) {
    return {
      wiring: fromOverride,
      label: instance.overrides?.label ?? instance.uid,
    };
  }
  const pid = instance.prefabId ?? "";
  if (pid === "builtin:wiring-reroute") {
    return { wiring: { kind: "reroute" }, label: instance.overrides?.label ?? "线头" };
  }
  if (pid === "builtin:wiring-hub") {
    return { wiring: { kind: "hub", channels: [] }, label: instance.overrides?.label ?? "集线器" };
  }
  if (pid === "builtin:wiring-relay-in") {
    return {
      wiring: { kind: "relay_in", groupId: "relay_default", groupName: "传线组 1", channels: [] },
      label: instance.overrides?.label ?? "收线盒",
    };
  }
  if (pid === "builtin:wiring-relay-out") {
    return {
      wiring: { kind: "relay_out", groupId: "relay_default", groupName: "传线组 1", channels: [] },
      label: instance.overrides?.label ?? "出线盒",
    };
  }
  return null;
}

/**
 * 编译期/诊断期透明脱糖：将画布中的线头、集线器与传线盒组（收线盒 → 出线盒）
 * 缝合为真实业务节点之间的直连边，同时产出布线专属错误与告警。
 */
export function desugarWiringTopology(
  topology: GraphTopologyDef,
  prefabs?: PrefabRegistryPort,
): DesugarWiringResult {
  const activeUids = Object.entries(topology.nodes)
    .filter(([, node]) => node.lifecycle === "active")
    .map(([uid]) => uid)
    .sort(compare);

  const wiringConfigs = new Map<string, NodeWiringConfig>();
  const wiringLabels = new Map<string, string>();
  const mutedWiringConfigs = new Map<string, NodeWiringConfig>();
  for (const uid of activeUids) {
    const instance = topology.nodes[uid]!;
    let foundWiring: NodeWiringConfig | undefined;
    let foundLabel = uid;
    if (prefabs) {
      try {
        const config = prefabs.resolveInstance(instance);
        if (isWiringConfig(config) && config.wiring) {
          foundWiring = config.wiring;
          foundLabel = config.label || uid;
        }
      } catch (err) {
        if (!(err instanceof PrefabError)) throw err;
        // 缺失预制件交给 diagnoseGraphV2 正常报 E09
      }
    } else {
      const resolved = resolveWiringWithoutRegistry(instance);
      if (resolved) {
        foundWiring = resolved.wiring;
        foundLabel = resolved.label;
      }
    }
    if (foundWiring) {
      if (instance.execMode === "mute") {
        // 静音态布线元件保留在拓扑中以 execMode:"mute" 参与运行时 markPruned + propagateDead，
        // 从而真正截断下游并跳过依赖它的节点，而不是因删除入边把下游变成孤立根节点误执行。
        mutedWiringConfigs.set(uid, foundWiring);
      } else {
        wiringConfigs.set(uid, foundWiring);
        wiringLabels.set(uid, foundLabel);
      }
    }
  }

  if (wiringConfigs.size === 0 && mutedWiringConfigs.size === 0) {
    return {
      topology,
      diagnostics: [],
      wiringUids: new Set(),
      hadWiring: false,
      edgeChains: {},
    };
  }

  const diagnostics: GraphDiagnostic[] = [];
  const allEdges = Object.values(topology.edges).sort((a, b) => compare(a.id, b.id));
  const enabledEdges = allEdges.filter((edge) => edge.enabled === true);

  const outgoingByNode = new Map<string, EdgeDefV2[]>();
  const incomingByNode = new Map<string, EdgeDefV2[]>();
  for (const edge of enabledEdges) {
    const outList = outgoingByNode.get(edge.from) ?? [];
    outList.push(edge);
    outgoingByNode.set(edge.from, outList);

    const inList = incomingByNode.get(edge.to) ?? [];
    inList.push(edge);
    incomingByNode.set(edge.to, inList);
  }

  // 按组索引 relay_in / relay_out（含静音态 relay_in，确保传线组静音可向下游传播剪枝）
  const relayInsByGroup = new Map<string, string[]>();
  const mutedRelayInsByGroup = new Map<string, string[]>();
  const relayOutsByGroup = new Map<string, string[]>();
  for (const [uid, wiring] of mutedWiringConfigs.entries()) {
    if (wiring.kind === "relay_in") {
      const key = normalizeRelayGroupKey(wiring);
      if (key) {
        const list = mutedRelayInsByGroup.get(key) ?? [];
        list.push(uid);
        mutedRelayInsByGroup.set(key, list);
      }
    }
  }
  for (const [uid, wiring] of wiringConfigs.entries()) {
    if (wiring.kind === "relay_in") {
      const key = normalizeRelayGroupKey(wiring);
      if (key) {
        const list = relayInsByGroup.get(key) ?? [];
        list.push(uid);
        relayInsByGroup.set(key, list);
      }
    } else if (wiring.kind === "relay_out") {
      const key = normalizeRelayGroupKey(wiring);
      if (key) {
        const list = relayOutsByGroup.get(key) ?? [];
        list.push(uid);
        relayOutsByGroup.set(key, list);
      }
    }
  }

  // W10：同组存在多个收线盒提醒
  for (const [groupKey, uids] of [...relayInsByGroup.entries()].sort((a, b) => compare(a[0], b[0]))) {
    if (uids.length > 1) {
      const firstWiring = wiringConfigs.get(uids[0]!)!;
      pushDiag(
        diagnostics,
        "W10_wiring_duplicate_relay_in",
        "warning",
        `传线盒组「${firstWiring.groupName || groupKey}」存在多个收线盒（${uids.join(", ")}），运行时将自动合流`,
        { nodeId: uids[0]! },
      );
    }
  }

  // W08 & W09：悬空出线盒 / 出线盒通道在收线盒端未接源
  for (const [uid, wiring] of [...wiringConfigs.entries()].sort((a, b) => compare(a[0], b[0]))) {
    if (wiring.kind !== "relay_out") continue;
    const key = normalizeRelayGroupKey(wiring);
    const matchingIns = key ? (relayInsByGroup.get(key) ?? []) : [];
    const mutedMatchingIns = key ? (mutedRelayInsByGroup.get(key) ?? []) : [];
    if (matchingIns.length === 0 && mutedMatchingIns.length === 0) {
      pushDiag(
        diagnostics,
        "W08_wiring_orphan_relay_out",
        "warning",
        `出线盒「${wiringLabels.get(uid) ?? uid}」绑定的传线组「${wiring.groupName || key || "未命名"}」在当前画布中未找到对应收线盒`,
        { nodeId: uid },
      );
      continue;
    }

    const fedChannels = new Set<string>();
    for (const inUid of matchingIns) {
      for (const edge of incomingByNode.get(inUid) ?? []) {
        if (edge.toPort && edge.toPort !== WIRING_ADD_PORT_ID) {
          fedChannels.add(edge.toPort);
        }
      }
    }

    const outEdges = outgoingByNode.get(uid) ?? [];
    for (const outEdge of outEdges) {
      const portId = outEdge.fromPort;
      if (portId && !fedChannels.has(portId)) {
        const chLabel = wiring.channels?.find((c) => c.id === portId)?.label ?? portId;
        pushDiag(
          diagnostics,
          "W09_wiring_unfed_relay_out_edge",
          "warning",
          `出线盒「${wiringLabels.get(uid) ?? uid}」的线头「${chLabel}」已连出下游，但对应收线盒尚未接入该线头的上游来源`,
          { nodeId: uid, edgeId: outEdge.id },
        );
      }
    }
  }

  // 计算单步从 (wiringUid, inChannelId) 出发可跨越的出边集合
  const stepOutEdges = (wiringUid: string, inChannelId: string | undefined): EdgeDefV2[] => {
    const wiring = wiringConfigs.get(wiringUid);
    if (!wiring) return [];
    if (wiring.kind === "reroute") {
      return outgoingByNode.get(wiringUid) ?? [];
    }
    if (wiring.kind === "hub") {
      if (!inChannelId || inChannelId === WIRING_ADD_PORT_ID) return [];
      return (outgoingByNode.get(wiringUid) ?? []).filter((edge) => edge.fromPort === inChannelId);
    }
    if (wiring.kind === "relay_in") {
      if (!inChannelId || inChannelId === WIRING_ADD_PORT_ID) return [];
      const key = normalizeRelayGroupKey(wiring);
      if (!key) return [];
      const outBoxes = relayOutsByGroup.get(key) ?? [];
      const matched: EdgeDefV2[] = [];
      for (const outUid of outBoxes) {
        for (const edge of outgoingByNode.get(outUid) ?? []) {
          if (edge.fromPort === inChannelId) matched.push(edge);
        }
      }
      return matched;
    }
    // relay_out 本身不直接接收业务入边；若手工错连入边则不向前传导
    return [];
  };

  // 构建虚拟直连边 & 环检测
  const virtualEdges = new Map<string, EdgeDefV2>();
  const edgeChains: Record<string, WiringEdgeProvenance> = {};
  const reportedCycleKeys = new Set<string>();
  const activeSet = new Set(activeUids);

  const reportWiringCycle = (stateKey: string, nodeUid: string, edgeId?: string): void => {
    if (reportedCycleKeys.has(stateKey)) return;
    reportedCycleKeys.add(stateKey);
    pushDiag(
      diagnostics,
      "E14_wiring_cycle",
      "error",
      `布线元件「${wiringLabels.get(nodeUid) ?? nodeUid}」存在闭环回连，请断开循环走线`,
      edgeId ? { nodeId: nodeUid, edgeId } : { nodeId: nodeUid },
    );
  };

  // 1) 从每一条“真实业务节点 -> 布线节点”的启用边出发正向展开
  for (const entryEdge of enabledEdges) {
    if (!activeSet.has(entryEdge.from) || !wiringConfigs.has(entryEdge.to)) continue;
    if (wiringConfigs.has(entryEdge.from)) continue;

    interface WalkFrame {
      wiringUid: string;
      channelId: string | undefined;
      kind: EdgeKind;
      conditionRoute: string | undefined;
      label: string | undefined;
      transform: EdgeTransformConfig | undefined;
      returnPolicy: EdgeDefV2["returnPolicy"];
      wiringTrail: string[];
      edgeTrail: string[];
      channelTrail: string[];
      visiting: Set<string>;
    }

    const startKey = `${entryEdge.to}::${entryEdge.toPort ?? "*"}`;
    const stack: WalkFrame[] = [
      {
        wiringUid: entryEdge.to,
        channelId: entryEdge.toPort,
        kind: entryEdge.kind,
        conditionRoute: entryEdge.conditionRoute,
        label: entryEdge.label,
        transform: entryEdge.transform,
        returnPolicy: entryEdge.returnPolicy,
        wiringTrail: [entryEdge.to],
        edgeTrail: [entryEdge.id],
        channelTrail: entryEdge.toPort ? [entryEdge.toPort] : [],
        visiting: new Set([startKey]),
      },
    ];

    while (stack.length > 0) {
      const frame = stack.pop()!;
      const nextEdges = stepOutEdges(frame.wiringUid, frame.channelId);
      for (const nextEdge of nextEdges) {
        const mergedKind = mergeEdgeKind(frame.kind, nextEdge.kind);
        const mergedRoute =
          mergedKind === "conditional" ? (frame.conditionRoute ?? nextEdge.conditionRoute) : undefined;
        const mergedLabel = frame.label ?? nextEdge.label;
        const mergedTransform: EdgeTransformConfig | undefined =
          frame.transform && nextEdge.transform
            ? { ...frame.transform, ...nextEdge.transform }
            : (nextEdge.transform ?? frame.transform);
        const mergedReturnPolicy =
          frame.returnPolicy && nextEdge.returnPolicy
            ? { ...frame.returnPolicy, ...nextEdge.returnPolicy }
            : (frame.returnPolicy ?? nextEdge.returnPolicy);
        const nextEdgeTrail = [...frame.edgeTrail, nextEdge.id];

        // 如果经过 relay_in -> relay_out，把出线盒 uid 也记入 wiringTrail
        const trailWithOutBox =
          nextEdge.from !== frame.wiringUid && wiringConfigs.has(nextEdge.from)
            ? [...frame.wiringTrail, nextEdge.from]
            : frame.wiringTrail;

        if (!wiringConfigs.has(nextEdge.to)) {
          // 抵达真实业务节点（或无效/已归档目标节点，保留给 E02 诊断）
          const transformKey = mergedTransform ? canonicalJson(mergedTransform) : "";
          const dedupKey = [
            entryEdge.from,
            entryEdge.fromPort ?? "",
            nextEdge.to,
            nextEdge.toPort ?? "",
            mergedKind,
            mergedRoute ?? "",
            transformKey,
          ].join("|");
          if (!virtualEdges.has(dedupKey)) {
            const canonicalSig = [
              entryEdge.from,
              entryEdge.fromPort ?? "",
              nextEdge.to,
              nextEdge.toPort ?? "",
              trailWithOutBox.join(">"),
              mergedKind,
              mergedRoute ?? "",
              transformKey,
            ].join("|");
            const virtualId = `__wiring__${entryEdge.from}_${nextEdge.to}_${sha256Hex(canonicalSig).slice(0, 10)}`;
            const virtualEdge: EdgeDefV2 = {
              id: virtualId,
              from: entryEdge.from,
              to: nextEdge.to,
              ...(entryEdge.fromPort !== undefined ? { fromPort: entryEdge.fromPort } : {}),
              ...(nextEdge.toPort !== undefined ? { toPort: nextEdge.toPort } : {}),
              kind: mergedKind,
              ...(mergedRoute !== undefined ? { conditionRoute: mergedRoute } : {}),
              ...(mergedLabel !== undefined ? { label: mergedLabel } : {}),
              ...(mergedTransform !== undefined ? { transform: structuredClone(mergedTransform) } : {}),
              ...(mergedKind === "return" && mergedReturnPolicy !== undefined
                ? { returnPolicy: structuredClone(mergedReturnPolicy) }
                : {}),
              enabled: true,
            };
            virtualEdges.set(dedupKey, virtualEdge);
            edgeChains[virtualId] = {
              virtualEdgeId: virtualId,
              sourceEdgeId: entryEdge.id,
              targetEdgeId: nextEdge.id,
              wiringNodeUids: trailWithOutBox,
              originalEdgeIds: nextEdgeTrail,
              channelIds: frame.channelTrail,
            };
          }
          continue;
        }

        const nextKey = `${nextEdge.to}::${nextEdge.toPort ?? "*"}`;
        if (frame.visiting.has(nextKey)) {
          reportWiringCycle(nextKey, nextEdge.to, nextEdge.id);
          continue;
        }
        const nextVisiting = new Set(frame.visiting);
        nextVisiting.add(nextKey);
        stack.push({
          wiringUid: nextEdge.to,
          channelId: nextEdge.toPort,
          kind: mergedKind,
          conditionRoute: mergedRoute,
          label: mergedLabel,
          transform: mergedTransform,
          returnPolicy: mergedReturnPolicy,
          wiringTrail: [...trailWithOutBox, nextEdge.to],
          edgeTrail: nextEdgeTrail,
          channelTrail: nextEdge.toPort ? [...frame.channelTrail, nextEdge.toPort] : frame.channelTrail,
          visiting: nextVisiting,
        });
      }
    }
  }

  // 1b) 若收线盒处于静音态（execMode:"mute"），为其配对的活跃出线盒下游建立来自静音收线盒的虚拟边，
  // 以便运行时由静音收线盒的 markPruned/propagateDead 向下游传播跳过语义。
  for (const [rinUid, rinWiring] of mutedWiringConfigs.entries()) {
    if (rinWiring.kind !== "relay_in") continue;
    const key = normalizeRelayGroupKey(rinWiring);
    if (!key) continue;
    const outBoxes = relayOutsByGroup.get(key) ?? [];
    for (const outUid of outBoxes) {
      for (const outEdge of outgoingByNode.get(outUid) ?? []) {
        const stack: Array<{ edge: EdgeDefV2; kind: EdgeKind; route: string | undefined; wiringTrail: string[]; edgeTrail: string[]; visiting: Set<string> }> = [
          {
            edge: outEdge,
            kind: outEdge.kind,
            route: outEdge.conditionRoute,
            wiringTrail: [outUid],
            edgeTrail: [outEdge.id],
            visiting: new Set([`${outEdge.to}::${outEdge.toPort ?? "*"}`]),
          },
        ];
        while (stack.length > 0) {
          const cur = stack.pop()!;
          if (!wiringConfigs.has(cur.edge.to)) {
            const dedupKey = `${rinUid}||${cur.edge.to}|${cur.edge.toPort ?? ""}|${cur.kind}|${cur.route ?? ""}|muted_relay`;
            if (!virtualEdges.has(dedupKey)) {
              const virtualId = `__wiring__${rinUid}_${cur.edge.to}_${sha256Hex(dedupKey).slice(0, 10)}`;
              virtualEdges.set(dedupKey, {
                id: virtualId,
                from: rinUid,
                to: cur.edge.to,
                ...(cur.edge.toPort !== undefined ? { toPort: cur.edge.toPort } : {}),
                kind: cur.kind,
                ...(cur.route !== undefined ? { conditionRoute: cur.route } : {}),
                enabled: true,
              });
              edgeChains[virtualId] = {
                virtualEdgeId: virtualId,
                sourceEdgeId: outEdge.id,
                targetEdgeId: cur.edge.id,
                wiringNodeUids: cur.wiringTrail,
                originalEdgeIds: cur.edgeTrail,
                channelIds: outEdge.fromPort ? [outEdge.fromPort] : [],
              };
            }
            continue;
          }
          for (const nxt of stepOutEdges(cur.edge.to, cur.edge.toPort)) {
            const nxtKey = `${nxt.to}::${nxt.toPort ?? "*"}`;
            if (cur.visiting.has(nxtKey)) continue;
            const nextVisiting = new Set(cur.visiting);
            nextVisiting.add(nxtKey);
            const mergedKind = mergeEdgeKind(cur.kind, nxt.kind);
            stack.push({
              edge: nxt,
              kind: mergedKind,
              route: mergedKind === "conditional" ? (cur.route ?? nxt.conditionRoute) : undefined,
              wiringTrail: [...cur.wiringTrail, cur.edge.to],
              edgeTrail: [...cur.edgeTrail, nxt.id],
              visiting: nextVisiting,
            });
          }
        }
      }
    }
  }

  // 2) 检查纯布线元件之间的孤立闭环（例如 reroute_1 -> reroute_2 -> reroute_1，或 relay_out(G) -> relay_in(G)）
  for (const edge of enabledEdges) {
    if (!wiringConfigs.has(edge.from) || !wiringConfigs.has(edge.to)) continue;
    const startKey = `${edge.to}::${edge.toPort ?? "*"}`;
    const visiting = new Set<string>([startKey]);
    const queue: Array<{ uid: string; ch: string | undefined; visited: Set<string> }> = [
      { uid: edge.to, ch: edge.toPort, visited: visiting },
    ];
    while (queue.length > 0) {
      const cur = queue.pop()!;
      for (const nxt of stepOutEdges(cur.uid, cur.ch)) {
        if (!wiringConfigs.has(nxt.to)) continue;
        const nxtKey = `${nxt.to}::${nxt.toPort ?? "*"}`;
        if (cur.visited.has(nxtKey)) {
          reportWiringCycle(nxtKey, nxt.to, nxt.id);
          continue;
        }
        const nextSet = new Set(cur.visited);
        nextSet.add(nxtKey);
        queue.push({ uid: nxt.to, ch: nxt.toPort, visited: nextSet });
      }
    }
  }

  // 3) 组装脱糖后的纯业务拓扑（仅移除活跃已脱糖的布线节点；静音布线节点保留为 execMode:"mute" 阻断下游）
  const allWiringUids = new Set<string>(wiringConfigs.keys());
  const nextNodes: Record<string, NodeInstanceDef> = {};
  for (const [uid, node] of Object.entries(topology.nodes)) {
    if (allWiringUids.has(uid)) continue;
    nextNodes[uid] = node;
  }

  const nextEdges: Record<string, EdgeDefV2> = {};
  for (const edge of allEdges) {
    const fromIsWiring = allWiringUids.has(edge.from);
    const toIsWiring = allWiringUids.has(edge.to);
    if (!fromIsWiring && !toIsWiring) {
      nextEdges[edge.id] = edge;
      continue;
    }
    if (!edge.enabled) continue;
    if (edge.from === edge.to) {
      pushDiag(diagnostics, "E01_self_loop", "error", `边 ${edge.id} 自环`, { edgeId: edge.id });
    }
    if (!activeSet.has(edge.from)) {
      pushDiag(
        diagnostics,
        "E02_unknown_node",
        "error",
        `边 ${edge.id} 的起点节点不存在或已归档：${edge.from}`,
        { edgeId: edge.id },
      );
    }
    if (!activeSet.has(edge.to)) {
      pushDiag(
        diagnostics,
        "E02_unknown_node",
        "error",
        `边 ${edge.id} 的终点节点不存在或已归档：${edge.to}`,
        { edgeId: edge.id },
      );
    }
  }
  for (const vEdge of virtualEdges.values()) {
    nextEdges[vEdge.id] = vEdge;
  }

  return {
    topology: {
      ...topology,
      nodes: nextNodes,
      edges: nextEdges,
    },
    diagnostics,
    wiringUids: allWiringUids,
    hadWiring: true,
    edgeChains,
  };
}
