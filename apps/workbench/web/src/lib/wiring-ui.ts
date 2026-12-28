/**
 * Workbench 纯布线元件（线头 / 集线器 / 传线盒组）纯函数逻辑层。
 *
 * 核心语义：
 * - 线头（reroute）：极简 1 进 N 出过线折点；
 * - 集线器（hub）：左侧多接一根线头，右侧自动多长一个同名同色输出线头点；
 * - 传线盒组（relay_in -> relay_out）：收线盒每多收到一个线头，同组所有出线盒立即多出一个同名同色线头点供连出。
 */
import type {
  EdgeDef,
  Layout,
  LayoutEntry,
  NodeConfig,
  NodeInstance,
  NodeWiringConfig,
  PortDataType,
  PortDef,
  Prefab,
  Topology,
  WiringChannelDef,
  WiringKind,
} from "../types.ts";
import { PORT_TYPE_COLORS } from "./flow-graph.ts";

/** 集线器与收线盒底部常驻的“接入新线头”开放槽端口 ID（与后端 @calcite/graph 同构）。 */
export const WIRING_ADD_PORT_ID = "__add__";

/** 传线盒组高辨识度色板。 */
export const RELAY_GROUP_COLORS: readonly string[] = Object.freeze([
  "#0EA5E9", // 天蓝
  "#10B981", // 翠绿
  "#F59E0B", // 琥珀金
  "#EC4899", // 玫红
  "#6366F1", // 靛蓝
  "#14B8A6", // 青碧
  "#F97316", // 橙红
  "#8B5CF6", // 紫罗兰
]);

export interface RelayGroupSummary {
  groupId: string;
  groupName: string;
  color: string;
  /** 1-based 传送门组编号（用于卡片与悬浮引导弧的同组角标，如 P1 / P2）。 */
  portalIndex: number;
  channels: WiringChannelDef[];
  relayInUids: string[];
  relayOutUids: string[];
  /** 通道 ID → 收线盒侧当前已接入的启用入边数量。 */
  fedChannelCounts: Record<string, number>;
}

export interface RelayPortalBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RelayPortalArcGeometry {
  d: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  cx: number;
  cy: number;
  midX: number;
  midY: number;
  /** 终点切线角度（度），用于绘制与弧线精确贴合的定向箭头。 */
  arrowAngleDeg: number;
}

/** 计算从矩形中心沿方向 (ux, uy) 射出至外扩边距 pad 的矩形边界交点距离。 */
function rayBoxExitDistance(w: number, h: number, ux: number, uy: number, pad: number): number {
  const hx = w / 2 + pad;
  const hy = h / 2 + pad;
  const tx = Math.abs(ux) > 1e-6 ? hx / Math.abs(ux) : Number.POSITIVE_INFINITY;
  const ty = Math.abs(uy) > 1e-6 ? hy / Math.abs(uy) : Number.POSITIVE_INFINITY;
  return Math.min(tx, ty);
}

/**
 * 计算无线传线盒（收线盒 → 出线盒）的传送门直线射线几何（ray-box 精确贴边）。
 *
 * 设计约束：
 * - 普通有线连接均为贝塞尔曲线，传送门透视采用「极简直线虚线射线」天然形成视觉语义隔离；
 * - 沿两节点中心连线与卡片外框（含 6px 留白）精确求交，最短路径直达面对面边缘，
 *   任意 360° 相对位置均无绕远、无回钩、无外凸天线。
 */
export function computeRelayPortalArc(
  fromBox: RelayPortalBox,
  toBox: RelayPortalBox,
  _laneIndex = 0,
): RelayPortalArcGeometry {
  const ax = fromBox.x + fromBox.w / 2;
  const ay = fromBox.y + fromBox.h / 2;
  const bx = toBox.x + toBox.w / 2;
  const by = toBox.y + toBox.h / 2;
  const dx = bx - ax;
  const dy = by - ay;
  const dist = Math.hypot(dx, dy);

  const ux = dist > 1e-6 ? dx / dist : 1;
  const uy = dist > 1e-6 ? dy / dist : 0;

  const pad = 6;
  const exitA = rayBoxExitDistance(fromBox.w, fromBox.h, ux, uy, pad);
  const exitB = rayBoxExitDistance(toBox.w, toBox.h, -ux, -uy, pad);

  let x1: number;
  let y1: number;
  let x2: number;
  let y2: number;

  if (dist > exitA + exitB + 12) {
    x1 = ax + ux * exitA;
    y1 = ay + uy * exitA;
    x2 = bx - ux * exitB;
    y2 = by - uy * exitB;
  } else {
    x1 = ax;
    y1 = ay;
    x2 = bx;
    y2 = by;
  }

  const arrowAngleDeg = (Math.atan2(uy, ux) * 180) / Math.PI;
  // 虚线末端略微回缩 6px，避免虚线戳出箭头尖端
  const lineEndX = x2 - ux * 6;
  const lineEndY = y2 - uy * 6;

  const midX = (x1 + x2) / 2;
  const midY = (y1 + y2) / 2;

  return {
    d: `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${lineEndX.toFixed(1)} ${lineEndY.toFixed(1)}`,
    x1,
    y1,
    x2,
    y2,
    cx: midX,
    cy: midY,
    midX,
    midY,
    arrowAngleDeg,
  };
}

export type GraphOpPayload = Record<string, unknown>;

export function normalizeRelayGroupKey(wiring?: NodeWiringConfig | null): string {
  if (!wiring) return "";
  const id = wiring.groupId?.trim();
  if (id) return id;
  const name = wiring.groupName?.trim();
  if (name) return `name:${name}`;
  return "";
}

/** 解析节点的有效布线配置（合并 prefab defaults + node overrides）。 */
export function resolveNodeWiring(
  node: NodeInstance | undefined | null,
  prefabMap?: ReadonlyMap<string, Prefab>,
): NodeWiringConfig | undefined {
  if (!node) return undefined;
  const prefabDefaults = node.prefabId ? prefabMap?.get(node.prefabId)?.defaults?.wiring : undefined;
  const override = node.overrides?.wiring;
  if (!prefabDefaults && !override) {
    const pid = node.prefabId ?? "";
    if (pid === "builtin:wiring-reroute") return { kind: "reroute" };
    if (pid === "builtin:wiring-hub") return { kind: "hub", color: "#2563EB", channels: [] };
    if (pid === "builtin:wiring-relay-in") {
      return { kind: "relay_in", groupId: "relay_default", groupName: "传线组 1", color: RELAY_GROUP_COLORS[0], channels: [] };
    }
    if (pid === "builtin:wiring-relay-out") {
      return { kind: "relay_out", groupId: "relay_default", groupName: "传线组 1", color: RELAY_GROUP_COLORS[0], channels: [] };
    }
    return undefined;
  }
  return {
    ...(prefabDefaults ?? {}),
    ...(override ?? {}),
    kind: (override?.kind ?? prefabDefaults?.kind ?? "reroute") as WiringKind,
    channels: override?.channels ?? prefabDefaults?.channels ?? [],
  };
}

export function isWiringNode(
  node: NodeInstance | undefined | null,
  prefabMap?: ReadonlyMap<string, Prefab>,
): boolean {
  return resolveNodeWiring(node, prefabMap) !== undefined;
}

/** 与后端 packages/graph/src/wiring.ts 同构的端口构造器。 */
export function buildWiringPorts(wiring: NodeWiringConfig): { inputs: PortDef[]; outputs: PortDef[] } {
  if (wiring.kind === "reroute") {
    const dt: PortDataType = wiring.channels?.[0]?.dataType ?? "any";
    return {
      inputs: [{ id: "in", label: "输入", dataType: dt, role: "required", multiple: true }],
      outputs: [{ id: "out", label: "输出", dataType: dt, role: "normal" }],
    };
  }
  const channels = wiring.channels ?? [];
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

/** 汇总当前画布层（主画布或当前室内部）全部传线盒组状态。 */
export function listRelayGroups(
  topology: Topology | null | undefined,
  prefabMap?: ReadonlyMap<string, Prefab>,
): RelayGroupSummary[] {
  if (!topology) return [];
  const groups = new Map<string, RelayGroupSummary>();
  const activeNodes = Object.values(topology.nodes).filter((n) => n.lifecycle === "active");
  const enabledEdges = Object.values(topology.edges).filter((e) => e.enabled);

  const ensureGroup = (groupKey: string, wiring: NodeWiringConfig): RelayGroupSummary => {
    const existing = groups.get(groupKey);
    if (existing) return existing;
    const portalIndex = groups.size + 1;
    const created: RelayGroupSummary = {
      groupId: wiring.groupId?.trim() || groupKey,
      groupName: wiring.groupName?.trim() || "未命名传线组",
      color: wiring.color || RELAY_GROUP_COLORS[(portalIndex - 1) % RELAY_GROUP_COLORS.length]!,
      portalIndex,
      channels: [...(wiring.channels ?? [])],
      relayInUids: [],
      relayOutUids: [],
      fedChannelCounts: {},
    };
    groups.set(groupKey, created);
    return created;
  };

  // 先扫描 relay_in（通道与名称的权威事实源）
  for (const node of activeNodes) {
    const w = resolveNodeWiring(node, prefabMap);
    if (!w || w.kind !== "relay_in") continue;
    const key = normalizeRelayGroupKey(w);
    if (!key) continue;
    const group = ensureGroup(key, w);
    group.relayInUids.push(node.uid);
    if (group.relayInUids.length === 1) {
      group.groupName = w.groupName?.trim() || group.groupName;
      group.color = w.color || group.color;
      group.channels = [...(w.channels ?? [])];
    } else {
      // 多收线盒合并通道（按 ID 去重）
      const seen = new Set(group.channels.map((c) => c.id));
      for (const ch of w.channels ?? []) {
        if (!seen.has(ch.id)) {
          seen.add(ch.id);
          group.channels.push(ch);
        }
      }
    }
    for (const edge of enabledEdges) {
      if (edge.to === node.uid && edge.toPort && edge.toPort !== WIRING_ADD_PORT_ID) {
        group.fedChannelCounts[edge.toPort] = (group.fedChannelCounts[edge.toPort] ?? 0) + 1;
      }
    }
  }

  // 再扫描 relay_out
  for (const node of activeNodes) {
    const w = resolveNodeWiring(node, prefabMap);
    if (!w || w.kind !== "relay_out") continue;
    const key = normalizeRelayGroupKey(w);
    if (!key) continue;
    const group = ensureGroup(key, w);
    group.relayOutUids.push(node.uid);
  }

  return [...groups.values()];
}

/** 为新建收线盒自动生成唯一组 ID、自然中文组名与轮换色标。 */
export function nextRelayGroupIdentity(
  topology: Topology | null | undefined,
  prefabMap?: ReadonlyMap<string, Prefab>,
): { groupId: string; groupName: string; color: string } {
  const existing = listRelayGroups(topology, prefabMap);
  const usedIds = new Set(existing.map((g) => g.groupId));
  const usedNames = new Set(existing.map((g) => g.groupName));

  let idx = existing.length + 1;
  while (usedNames.has(`传线组 ${idx}`)) idx += 1;
  const groupName = `传线组 ${idx}`;

  let idCandidate = `relay_g${idx}`;
  let suffix = 1;
  while (usedIds.has(idCandidate)) {
    suffix += 1;
    idCandidate = `relay_g${idx}_${suffix}`;
  }

  // 优先挑一个当前画布尚未使用的传线组特征色，确保不同传送门组肉眼可辨
  const usedColors = new Set(existing.map((g) => g.color.toUpperCase()));
  const unusedColor = RELAY_GROUP_COLORS.find((c) => !usedColors.has(c.toUpperCase()));
  const color = unusedColor ?? RELAY_GROUP_COLORS[(idx - 1) % RELAY_GROUP_COLORS.length]!;
  return { groupId: idCandidate, groupName, color };
}

const GENERIC_PORT_LABELS = new Set([
  "out",
  "in",
  "输出",
  "主输出",
  "主输入",
  "结果",
  "输出流",
  "输入流",
  "default",
  "normal",
]);

/** 根据上游节点名与端口名推导清晰且不重名的中文线头名称。 */
export function deriveChannelLabel(
  sourceNodeLabel: string,
  sourcePortLabel: string | undefined,
  existingChannels: readonly WiringChannelDef[],
): string {
  const cleanNode = sourceNodeLabel.trim();
  const cleanPort = (sourcePortLabel ?? "").trim();
  const portIsSpecific = cleanPort.length > 0 && !GENERIC_PORT_LABELS.has(cleanPort.toLowerCase()) && !GENERIC_PORT_LABELS.has(cleanPort);

  let base = "线头";
  if (cleanNode && portIsSpecific && cleanPort !== cleanNode) {
    base = `${cleanNode}·${cleanPort}`;
  } else if (portIsSpecific) {
    base = cleanPort;
  } else if (cleanNode) {
    base = cleanNode;
  }
  if (base.length > 18) base = `${base.slice(0, 17)}…`;

  const used = new Set(existingChannels.map((c) => c.label.trim()));
  if (!used.has(base)) return base;
  let seq = 2;
  while (used.has(`${base} ${seq}`)) seq += 1;
  return `${base} ${seq}`;
}

export function nextChannelId(existingChannels: readonly WiringChannelDef[]): string {
  const used = new Set(existingChannels.map((c) => c.id));
  let idx = existingChannels.length + 1;
  while (used.has(`ch_${idx}`)) idx += 1;
  return `ch_${idx}`;
}

/** 构造将同组收线盒通道列表同步到所有同组出线盒的 patch ops。 */
export function buildSyncRelayOutputsOps(
  topology: Topology,
  groupKey: string,
  wiringSnapshot: Pick<NodeWiringConfig, "groupId" | "groupName" | "color" | "channels">,
  prefabMap?: ReadonlyMap<string, Prefab>,
): GraphOpPayload[] {
  const ops: GraphOpPayload[] = [];
  if (!groupKey) return ops;
  const channels = wiringSnapshot.channels ?? [];
  for (const node of Object.values(topology.nodes)) {
    if (node.lifecycle !== "active") continue;
    const w = resolveNodeWiring(node, prefabMap);
    if (!w || w.kind !== "relay_out") continue;
    if (normalizeRelayGroupKey(w) !== groupKey) continue;
    const nextOutWiring: NodeWiringConfig = {
      kind: "relay_out",
      groupId: wiringSnapshot.groupId ?? w.groupId,
      groupName: wiringSnapshot.groupName ?? w.groupName,
      color: wiringSnapshot.color ?? w.color,
      channels: channels.map((c) => ({ ...c })),
    };
    const nextPorts = buildWiringPorts(nextOutWiring);
    ops.push({
      op: "patch_node_overrides",
      uid: node.uid,
      patch: {
        wiring: nextOutWiring,
        ports: nextPorts,
      },
    });
  }
  return ops;
}

export interface ConnectToWiringInput {
  topology: Topology;
  sourceUid: string;
  sourceNodeLabel: string;
  sourcePortId?: string;
  sourcePortLabel?: string;
  sourceDataType: PortDataType;
  targetUid: string;
  explicitTargetPortId?: string;
  edgeId: string;
  edgeKind: EdgeDef["kind"];
  conditionRoute?: string;
  prefabMap?: ReadonlyMap<string, Prefab>;
}

export interface ConnectToWiringPlan {
  handled: boolean;
  targetPortId?: string;
  createdChannel?: WiringChannelDef;
  ops: GraphOpPayload[];
  description?: string;
}

/**
 * 规划连线接入布线元件（线头 / 集线器 / 收线盒）时的原子图操作：
 * - 接入集线器新槽：自动长出左右对称的同名同色线头点；
 * - 接入收线盒新槽：收线盒长出新线头，同组所有出线盒同步长出同名同色线头点！
 * - 接入线头：自动继承上游颜色与数据类型；
 * - 禁止向只出不收的出线盒连入边。
 */
export function planConnectToWiringNode(input: ConnectToWiringInput): ConnectToWiringPlan {
  const targetNode = input.topology.nodes[input.targetUid];
  const wiring = resolveNodeWiring(targetNode, input.prefabMap);
  if (!targetNode || !wiring) {
    return { handled: false, ops: [] };
  }

  // 出线盒只出不收，禁止连入边
  if (wiring.kind === "relay_out") {
    return {
      handled: true,
      ops: [],
      description: "出线盒仅用于引出线头，请将上游连线接到对应的收线盒。",
    };
  }

  const makeEdge = (toPort: string): EdgeDef => ({
    id: input.edgeId,
    from: input.sourceUid,
    to: input.targetUid,
    ...(input.sourcePortId ? { fromPort: input.sourcePortId } : {}),
    toPort,
    kind: input.edgeKind,
    ...(input.conditionRoute ? { conditionRoute: input.conditionRoute } : {}),
    enabled: true,
  });

  if (wiring.kind === "reroute") {
    const dt = input.sourceDataType;
    const color = PORT_TYPE_COLORS[dt] ?? PORT_TYPE_COLORS.any;
    const nextWiring: NodeWiringConfig = {
      ...wiring,
      kind: "reroute",
      color,
      channels: [{ id: "in", label: "线头", dataType: dt, color }],
    };
    const nextPorts = buildWiringPorts(nextWiring);
    return {
      handled: true,
      targetPortId: "in",
      ops: [
        {
          op: "patch_node_overrides",
          uid: targetNode.uid,
          patch: { wiring: nextWiring, ports: nextPorts },
        },
        { op: "add_edge", edge: makeEdge("in") },
      ],
      description: "连线接入线头",
    };
  }

  // hub 或 relay_in
  const existingChannels: WiringChannelDef[] = [...(wiring.channels ?? [])];
  const explicit = input.explicitTargetPortId?.trim();
  const matchedExisting =
    explicit && explicit !== WIRING_ADD_PORT_ID
      ? existingChannels.find((ch) => ch.id === explicit)
      : undefined;

  let targetPortId: string;
  let createdChannel: WiringChannelDef | undefined;
  let nextChannels: WiringChannelDef[];

  if (matchedExisting) {
    targetPortId = matchedExisting.id;
    // 若原通道类型为 any 而新上游带明确类型，则自动特化类型与色标
    nextChannels = existingChannels.map((ch) =>
      ch.id === matchedExisting.id && ch.dataType === "any" && input.sourceDataType !== "any"
        ? { ...ch, dataType: input.sourceDataType, color: PORT_TYPE_COLORS[input.sourceDataType] ?? ch.color }
        : ch,
    );
  } else {
    const chId = nextChannelId(existingChannels);
    const chLabel = deriveChannelLabel(input.sourceNodeLabel, input.sourcePortLabel, existingChannels);
    createdChannel = {
      id: chId,
      label: chLabel,
      dataType: input.sourceDataType,
      color: PORT_TYPE_COLORS[input.sourceDataType] ?? PORT_TYPE_COLORS.any,
    };
    targetPortId = chId;
    nextChannels = [...existingChannels, createdChannel];
  }

  const nextWiring: NodeWiringConfig = {
    ...wiring,
    channels: nextChannels,
  };
  const nextPorts = buildWiringPorts(nextWiring);
  const ops: GraphOpPayload[] = [
    {
      op: "patch_node_overrides",
      uid: targetNode.uid,
      patch: { wiring: nextWiring, ports: nextPorts },
    },
    { op: "add_edge", edge: makeEdge(targetPortId) },
  ];

  if (wiring.kind === "relay_in") {
    const groupKey = normalizeRelayGroupKey(nextWiring);
    ops.push(...buildSyncRelayOutputsOps(input.topology, groupKey, nextWiring, input.prefabMap));
  }

  return {
    handled: true,
    targetPortId,
    ...(createdChannel ? { createdChannel } : {}),
    ops,
    description: createdChannel
      ? `${wiring.kind === "relay_in" ? "收线盒" : "集线器"}新增线头「${createdChannel.label}」`
      : "连线接入已有线头",
  };
}

/**
 * 更新收线盒（或集线器）配置，并在收线盒变动时一键同步同组全部出线盒的同名线头点与组信息。
 */
export function planUpdateWiringNode(
  topology: Topology,
  nodeUid: string,
  nextWiring: NodeWiringConfig,
  prefabMap?: ReadonlyMap<string, Prefab>,
  nextLabel?: string,
): GraphOpPayload[] {
  const prevNode = topology.nodes[nodeUid];
  const prevWiring = resolveNodeWiring(prevNode, prefabMap);
  const nextPorts = buildWiringPorts(nextWiring);
  const ops: GraphOpPayload[] = [
    {
      op: "patch_node_overrides",
      uid: nodeUid,
      patch: {
        ...(nextLabel !== undefined ? { label: nextLabel } : {}),
        wiring: nextWiring,
        ports: nextPorts,
      },
    },
  ];
  if (nextWiring.kind === "relay_in") {
    const syncKey = normalizeRelayGroupKey(prevWiring ?? nextWiring) || normalizeRelayGroupKey(nextWiring);
    ops.push(...buildSyncRelayOutputsOps(topology, syncKey, nextWiring, prefabMap));
  }
  return ops;
}

/** 将一个出线盒绑定/切换到目标收线盒组，立即镜像同步目标组所有同名线头点。 */
export function planBindRelayOutToGroup(
  topology: Topology,
  relayOutUid: string,
  targetGroupId: string,
  prefabMap?: ReadonlyMap<string, Prefab>,
): GraphOpPayload[] {
  const groups = listRelayGroups(topology, prefabMap);
  const target = groups.find((g) => g.groupId === targetGroupId || `name:${g.groupName}` === targetGroupId);
  if (!target) return [];
  const nextWiring: NodeWiringConfig = {
    kind: "relay_out",
    groupId: target.groupId,
    groupName: target.groupName,
    color: target.color,
    channels: target.channels.map((c) => ({ ...c })),
  };
  return [
    {
      op: "patch_node_overrides",
      uid: relayOutUid,
      patch: {
        wiring: nextWiring,
        ports: buildWiringPorts(nextWiring),
      },
    },
  ];
}

/**
 * 断开连到集线器或收线盒的边后，如果该线头既无剩余入边、下游也无任何出边，则自动回收该空通道；
 * 若下游（集线器右侧或任意同组出线盒）仍有连线，则保留线头并提示未接源，防止误断下游线。
 */
export function planDisconnectCleanupForWiring(
  topology: Topology,
  disconnectedEdge: EdgeDef,
  prefabMap?: ReadonlyMap<string, Prefab>,
): GraphOpPayload[] {
  const targetNode = topology.nodes[disconnectedEdge.to];
  const wiring = resolveNodeWiring(targetNode, prefabMap);
  if (!targetNode || !wiring || (wiring.kind !== "hub" && wiring.kind !== "relay_in")) return [];
  const channelId = disconnectedEdge.toPort;
  if (!channelId || channelId === WIRING_ADD_PORT_ID) return [];

  const remainingIncoming = Object.values(topology.edges).some(
    (e) => e.enabled && e.id !== disconnectedEdge.id && e.to === targetNode.uid && e.toPort === channelId,
  );
  if (remainingIncoming) return [];

  if (wiring.kind === "hub") {
    const hasOutgoing = Object.values(topology.edges).some(
      (e) => e.enabled && e.from === targetNode.uid && e.fromPort === channelId,
    );
    if (hasOutgoing) return [];
  } else {
    const groupKey = normalizeRelayGroupKey(wiring);
    const hasOutgoingOnAnyRelayOut = Object.values(topology.nodes).some((node) => {
      if (node.lifecycle !== "active") return false;
      const w = resolveNodeWiring(node, prefabMap);
      if (!w || w.kind !== "relay_out" || normalizeRelayGroupKey(w) !== groupKey) return false;
      return Object.values(topology.edges).some(
        (e) => e.enabled && e.from === node.uid && e.fromPort === channelId,
      );
    });
    if (hasOutgoingOnAnyRelayOut) return [];
  }

  const nextChannels = (wiring.channels ?? []).filter((c) => c.id !== channelId);
  const nextWiring: NodeWiringConfig = { ...wiring, channels: nextChannels };
  return planUpdateWiringNode(topology, targetNode.uid, nextWiring, prefabMap);
}

/** 在指定连线中点插入一个线头（折点），把原边无损拆为两段。 */
export function planInsertRerouteOnEdge(input: {
  edge: EdgeDef;
  layout?: { nodes?: Record<string, LayoutEntry> } | null;
  newRerouteUid: string;
  newEdgeInId: string;
  newEdgeOutId: string;
  dataType?: PortDataType;
  position?: { x: number; y: number };
}): { ops: GraphOpPayload[]; layoutPatch: Record<string, LayoutEntry> } {
  const fromPos = input.layout?.nodes?.[input.edge.from];
  const toPos = input.layout?.nodes?.[input.edge.to];
  const pos = input.position ?? {
    x: Math.round(((fromPos?.x ?? 200) + (fromPos?.w ?? 260) + (toPos?.x ?? 560)) / 2 - 18),
    y: Math.round(((fromPos?.y ?? 200) + (toPos?.y ?? 200)) / 2 + 40),
  };
  const dt: PortDataType = input.dataType ?? "any";
  const color = PORT_TYPE_COLORS[dt] ?? PORT_TYPE_COLORS.any;
  const wiring: NodeWiringConfig = {
    kind: "reroute",
    color,
    channels: [{ id: "in", label: "线头", dataType: dt, color }],
  };
  const ports = buildWiringPorts(wiring);
  const ops: GraphOpPayload[] = [
    {
      op: "instantiate_prefab",
      prefabId: "builtin:wiring-reroute",
      uid: input.newRerouteUid,
      overrides: { label: "线头", nodeClass: "wiring", wiring, ports },
    },
    { op: "delete_edge", id: input.edge.id },
    {
      op: "add_edge",
      edge: {
        id: input.newEdgeInId,
        from: input.edge.from,
        to: input.newRerouteUid,
        ...(input.edge.fromPort ? { fromPort: input.edge.fromPort } : {}),
        toPort: "in",
        kind: input.edge.kind,
        ...(input.edge.conditionRoute ? { conditionRoute: input.edge.conditionRoute } : {}),
        ...(input.edge.label ? { label: input.edge.label } : {}),
        enabled: true,
      },
    },
    {
      op: "add_edge",
      edge: {
        id: input.newEdgeOutId,
        from: input.newRerouteUid,
        to: input.edge.to,
        fromPort: "out",
        ...(input.edge.toPort ? { toPort: input.edge.toPort } : {}),
        kind: input.edge.kind,
        ...(input.edge.conditionRoute ? { conditionRoute: input.edge.conditionRoute } : {}),
        enabled: true,
      },
    },
  ];
  return {
    ops,
    layoutPatch: {
      [input.newRerouteUid]: { x: pos.x, y: pos.y, w: 36, h: 36 },
    },
  };
}

/** 将一条长跨度连线一键拆分为一对无线传线盒（源端收线盒 + 目标端出线盒）。 */
export function planSplitEdgeToRelayPair(input: {
  topology: Topology;
  layout?: { nodes?: Record<string, LayoutEntry> } | null;
  edge: EdgeDef;
  sourceNodeLabel: string;
  sourcePortLabel?: string;
  dataType?: PortDataType;
  relayInUid: string;
  relayOutUid: string;
  edgeInId: string;
  edgeOutId: string;
  prefabMap?: ReadonlyMap<string, Prefab>;
}): { ops: GraphOpPayload[]; layoutPatch: Record<string, LayoutEntry>; groupName: string } {
  const identity = nextRelayGroupIdentity(input.topology, input.prefabMap);
  const dt: PortDataType = input.dataType ?? "any";
  const channel: WiringChannelDef = {
    id: "ch_1",
    label: deriveChannelLabel(input.sourceNodeLabel, input.sourcePortLabel, []),
    dataType: dt,
    color: PORT_TYPE_COLORS[dt] ?? PORT_TYPE_COLORS.any,
  };
  const inWiring: NodeWiringConfig = {
    kind: "relay_in",
    groupId: identity.groupId,
    groupName: identity.groupName,
    color: identity.color,
    channels: [channel],
  };
  const outWiring: NodeWiringConfig = {
    kind: "relay_out",
    groupId: identity.groupId,
    groupName: identity.groupName,
    color: identity.color,
    channels: [{ ...channel }],
  };

  const fromBox = input.layout?.nodes?.[input.edge.from];
  const toBox = input.layout?.nodes?.[input.edge.to];
  const inPos = {
    x: Math.round((fromBox?.x ?? 180) + (fromBox?.w ?? 268) + 72),
    y: Math.round((fromBox?.y ?? 200) + 16),
  };
  const outPos = {
    x: Math.round((toBox?.x ?? 720) - 240),
    y: Math.round((toBox?.y ?? 200) + 16),
  };

  const ops: GraphOpPayload[] = [
    {
      op: "instantiate_prefab",
      prefabId: "builtin:wiring-relay-in",
      uid: input.relayInUid,
      overrides: {
        label: identity.groupName,
        nodeClass: "wiring",
        wiring: inWiring,
        ports: buildWiringPorts(inWiring),
      },
    },
    {
      op: "instantiate_prefab",
      prefabId: "builtin:wiring-relay-out",
      uid: input.relayOutUid,
      overrides: {
        label: identity.groupName,
        nodeClass: "wiring",
        wiring: outWiring,
        ports: buildWiringPorts(outWiring),
      },
    },
    { op: "delete_edge", id: input.edge.id },
    {
      op: "add_edge",
      edge: {
        id: input.edgeInId,
        from: input.edge.from,
        to: input.relayInUid,
        ...(input.edge.fromPort ? { fromPort: input.edge.fromPort } : {}),
        toPort: channel.id,
        kind: input.edge.kind,
        ...(input.edge.conditionRoute ? { conditionRoute: input.edge.conditionRoute } : {}),
        enabled: true,
      },
    },
    {
      op: "add_edge",
      edge: {
        id: input.edgeOutId,
        from: input.relayOutUid,
        to: input.edge.to,
        fromPort: channel.id,
        ...(input.edge.toPort ? { toPort: input.edge.toPort } : {}),
        kind: input.edge.kind,
        ...(input.edge.conditionRoute ? { conditionRoute: input.edge.conditionRoute } : {}),
        enabled: true,
      },
    },
  ];

  return {
    ops,
    layoutPatch: {
      [input.relayInUid]: { x: inPos.x, y: inPos.y, w: 184, h: 112 },
      [input.relayOutUid]: { x: outPos.x, y: outPos.y, w: 184, h: 100 },
    },
    groupName: identity.groupName,
  };
}

export type WiringFlowVisualState = "idle" | "running" | "done" | "error";

const FLOW_STATE_RANK: Record<WiringFlowVisualState, number> = {
  idle: 0,
  done: 1,
  error: 2,
  running: 3,
};

/**
 * 实时运行态传导：将真实业务节点的 running / done / error 状态沿着线头、集线器与传线盒组
 * 同步映射到布线元件与对应连线上，让用户直观看到“数据正从收线盒飞往出线盒”。
 */
export function computeWiringRuntimeFlow(
  topology: Topology | null | undefined,
  businessNodeState: Readonly<Record<string, string | undefined>>,
  prefabMap?: ReadonlyMap<string, Prefab>,
): {
  wiringNodeStates: Record<string, WiringFlowVisualState>;
  activeEdgeIds: Set<string>;
  activeRelayGroupKeys: Set<string>;
} {
  const wiringNodeStates: Record<string, WiringFlowVisualState> = {};
  const activeEdgeIds = new Set<string>();
  const activeRelayGroupKeys = new Set<string>();
  if (!topology) return { wiringNodeStates, activeEdgeIds, activeRelayGroupKeys };

  const wiringMap = new Map<string, NodeWiringConfig>();
  const relayOutsByGroup = new Map<string, string[]>();
  for (const node of Object.values(topology.nodes)) {
    if (node.lifecycle !== "active") continue;
    const w = resolveNodeWiring(node, prefabMap);
    if (!w) continue;
    wiringMap.set(node.uid, w);
    if (w.kind === "relay_out") {
      const k = normalizeRelayGroupKey(w);
      if (k) {
        const arr = relayOutsByGroup.get(k) ?? [];
        arr.push(node.uid);
        relayOutsByGroup.set(k, arr);
      }
    }
  }
  if (wiringMap.size === 0) return { wiringNodeStates, activeEdgeIds, activeRelayGroupKeys };

  const normalizeState = (raw?: string): WiringFlowVisualState => {
    if (!raw) return "idle";
    if (raw === "running" || raw === "retrying" || raw === "streaming") return "running";
    if (raw === "failed" || raw === "error" || raw === "rejected") return "error";
    if (raw === "completed" || raw === "done" || raw === "passed" || raw === "fresh") return "done";
    return "idle";
  };

  const promote = (uid: string, state: WiringFlowVisualState): void => {
    const cur = wiringNodeStates[uid] ?? "idle";
    if (FLOW_STATE_RANK[state] > FLOW_STATE_RANK[cur]) wiringNodeStates[uid] = state;
  };

  const enabledEdges = Object.values(topology.edges).filter((e) => e.enabled);
  const outByNode = new Map<string, EdgeDef[]>();
  for (const e of enabledEdges) {
    const list = outByNode.get(e.from) ?? [];
    list.push(e);
    outByNode.set(e.from, list);
  }

  for (const edge of enabledEdges) {
    if (wiringMap.has(edge.from) || !wiringMap.has(edge.to)) continue;
    const srcState = normalizeState(businessNodeState[edge.from]);
    if (srcState === "idle") continue;

    const stack: Array<{ uid: string; ch?: string; state: WiringFlowVisualState; seen: Set<string> }> = [
      { uid: edge.to, ch: edge.toPort, state: srcState, seen: new Set([`${edge.to}::${edge.toPort ?? "*"}`]) },
    ];
    if (srcState === "running") activeEdgeIds.add(edge.id);

    while (stack.length > 0) {
      const cur = stack.pop()!;
      promote(cur.uid, cur.state);
      const w = wiringMap.get(cur.uid);
      if (!w) continue;

      let nextEdges: EdgeDef[] = [];
      if (w.kind === "reroute") {
        nextEdges = outByNode.get(cur.uid) ?? [];
      } else if (w.kind === "hub") {
        nextEdges = (outByNode.get(cur.uid) ?? []).filter((e) => cur.ch && e.fromPort === cur.ch);
      } else if (w.kind === "relay_in") {
        const gKey = normalizeRelayGroupKey(w);
        if (gKey) {
          if (cur.state === "running") activeRelayGroupKeys.add(gKey);
          for (const outUid of relayOutsByGroup.get(gKey) ?? []) {
            promote(outUid, cur.state);
            for (const oe of outByNode.get(outUid) ?? []) {
              if (cur.ch && oe.fromPort === cur.ch) nextEdges.push(oe);
            }
          }
        }
      }

      for (const ne of nextEdges) {
        if (cur.state === "running") activeEdgeIds.add(ne.id);
        if (!wiringMap.has(ne.to)) continue;
        const key = `${ne.to}::${ne.toPort ?? "*"}`;
        if (cur.seen.has(key)) continue;
        const nextSeen = new Set(cur.seen);
        nextSeen.add(key);
        stack.push({ uid: ne.to, ch: ne.toPort, state: cur.state, seen: nextSeen });
      }
    }
  }

  return { wiringNodeStates, activeEdgeIds, activeRelayGroupKeys };
}
