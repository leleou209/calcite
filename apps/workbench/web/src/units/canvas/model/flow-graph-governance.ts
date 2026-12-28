/**
 * Canvas Model Layer · Governance ownership analysis & overlay model.
 * Pure TypeScript — zero DOM / React dependencies.
 */
import type {
  AuthorityRole,
  CopilotProposal,
  EdgeDef,
  EdgeKind,
  ExecMode,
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
import { resolveAuthorityRelation } from "../../../lib/authority-ownership.ts";
import { resolveNodeSize } from "../../../lib/canvas-constants.ts";
import { isChamberNode } from "./port-wiring-chamber.ts";
import { convexHull, displayLabel, effectiveConfig, emptyLayout } from "./flow-graph-state.ts";
import { FLOW_NODE_HEIGHT, FLOW_NODE_WIDTH, type FlowGraphNode } from "./flow-graph-types.ts";

export type GovernanceEdgeRole = "management" | "work";

export type GovernanceOwnershipSource =
  | "explicit_owner"
  | "explicit_parent"
  | "assistant_root"
  | "inferred_management"
  | "container_hint"
  | "unowned";

export interface GovernanceNodeOwnership {
  uid: string;
  label: string;
  role: AuthorityRole | "worker";
  commanderId?: string;
  level: number;
  color?: string;
  isManagement: boolean;
  isContainer: boolean;
  /** 显式元数据给出的直属关系；推断提示永远为 false。 */
  direct: boolean;
  ownerKind: "assistant" | "commander" | "none";
  ownerCommanderId?: string;
  source: GovernanceOwnershipSource;
  needsConfirmation: boolean;
  reason: string;
}

export interface GovernanceEdgeClassification {
  edgeId: string;
  role: GovernanceEdgeRole;
  enabled: boolean;
  sourceUid: string;
  targetUid: string;
  relationLabel?: ReturnType<typeof resolveAuthorityRelation>;
  reason: string;
}

export interface GovernanceInferenceHint {
  uid: string;
  label: string;
  suggestedCommanderId?: string;
  ambiguous: boolean;
  reason: string;
}

export interface GovernanceLegendItem {
  key: "direct" | "inferred" | "management" | "work";
  label: string;
  color: string;
  dashed: boolean;
}

export const GOVERNANCE_LEGEND: GovernanceLegendItem[] = [
  { key: "direct", label: "直接归属", color: "#7C3AED", dashed: false },
  { key: "inferred", label: "推断提示 · 待确认", color: "#D97706", dashed: true },
  { key: "management", label: "管理线", color: "#8B5CF6", dashed: true },
  { key: "work", label: "工作边", color: "#94A3B8", dashed: false },
];

export interface GovernanceOwnershipAnalysis {
  nodes: GovernanceNodeOwnership[];
  byUid: ReadonlyMap<string, GovernanceNodeOwnership>;
  edges: GovernanceEdgeClassification[];
  managementEdgeIds: string[];
  workEdgeIds: string[];
  inferredHints: GovernanceInferenceHint[];
  directCount: number;
  inferredCount: number;
  unownedCount: number;
  legend: GovernanceLegendItem[];
}

export interface GovernanceOwnershipInput {
  topology: Topology;
  prefabs?: readonly Prefab[];
}

const MANAGEMENT_LABEL = /指挥|管辖|管理|统辖|汇报|服从|监督|调度/;
const COMMANDER_LEVEL_COLORS = ["#7C3AED", "#0EA5E9", "#059669", "#D97706", "#DB2777"];

function governanceCommanderColor(level: number, explicit?: string): string {
  if (explicit && /^#[0-9a-f]{3,8}$/i.test(explicit)) return explicit;
  return COMMANDER_LEVEL_COLORS[Math.max(0, Math.min(COMMANDER_LEVEL_COLORS.length - 1, level - 1))]!;
}

function isManagementRole(role: AuthorityRole | undefined): boolean {
  return role === "assistant" || role === "commander" || role === "supervisor";
}

/**
 * 分析拓扑的直接归属、推断提示与管理/工作边。
 * 这里不写回拓扑、不改变 FlowCanvas 行为；覆盖层只消费结果。
 */
export function analyzeGovernanceOwnership(input: GovernanceOwnershipInput): GovernanceOwnershipAnalysis {
  const prefabs = new Map((input.prefabs ?? []).map((prefab) => [prefab.id, prefab]));
  const topology = input.topology;
  const metaByUid = new Map<
    string,
    {
      node: NodeInstance;
      config: Partial<NodeConfig>;
      role: AuthorityRole | "worker";
      commanderId?: string;
      level: number;
      color?: string;
      label: string;
      isManagement: boolean;
      isContainer: boolean;
    }
  >();
  for (const node of Object.values(topology.nodes)) {
    const config = effectiveConfig(node, node.prefabId ? prefabs.get(node.prefabId) : undefined);
    const role: AuthorityRole | "worker" = config.authority?.role ?? "worker";
    metaByUid.set(node.uid, {
      node,
      config,
      role,
      ...(config.authority?.commanderId ? { commanderId: config.authority.commanderId.trim() } : {}),
      level: typeof config.authority?.level === "number" ? config.authority.level : role === "commander" ? 1 : 0,
      ...(config.authority?.color ? { color: config.authority.color } : {}),
      label: displayLabel(node, node.prefabId ? prefabs.get(node.prefabId) : undefined, config),
      isManagement: isManagementRole(role),
      isContainer: isChamberNode(node, config),
    });
  }

  const commanderById = new Map<string, string>();
  for (const [uid, meta] of metaByUid) {
    if (meta.role === "commander" && meta.commanderId && !commanderById.has(meta.commanderId)) {
      commanderById.set(meta.commanderId, uid);
    }
  }

  const edges: GovernanceEdgeClassification[] = [];
  const managementEdgeIds: string[] = [];
  const workEdgeIds: string[] = [];
  for (const edge of Object.values(topology.edges)) {
    const sourceMeta = metaByUid.get(edge.from);
    const targetMeta = metaByUid.get(edge.to);
    const roleManagement = isManagementRole(sourceMeta?.role) || isManagementRole(targetMeta?.role);
    const commanderMetadata =
      Boolean(sourceMeta?.commanderId) || Boolean(targetMeta?.commanderId);
    const labelManagement = MANAGEMENT_LABEL.test(String(edge.label ?? ""));
    const management = roleManagement || (labelManagement && commanderMetadata);
    const relationLabel =
      management && (sourceMeta || targetMeta)
        ? resolveAuthorityRelation(sourceMeta?.config.authority, targetMeta?.config.authority)
        : undefined;
    const role: GovernanceEdgeRole = management ? "management" : "work";
    edges.push({
      edgeId: edge.id,
      role,
      enabled: edge.enabled,
      sourceUid: edge.from,
      targetUid: edge.to,
      ...(relationLabel ? { relationLabel } : {}),
      reason: management
        ? roleManagement
          ? "端点包含管理位"
          : "边标签声明管理关系"
        : "普通工作/数据边，不参与归属推断",
    });
    if (edge.enabled) {
      if (management) managementEdgeIds.push(edge.id);
      else workEdgeIds.push(edge.id);
    }
  }

  const incomingManagementByTarget = new Map<string, Array<{ sourceUid: string; commanderId: string }>>();
  for (const edge of edges) {
    if (!edge.enabled || edge.role !== "management") continue;
    const sourceMeta = metaByUid.get(edge.sourceUid);
    if (!sourceMeta || sourceMeta.role !== "commander" || !sourceMeta.commanderId) continue;
    const list = incomingManagementByTarget.get(edge.targetUid) ?? [];
    if (!list.some((item) => item.sourceUid === edge.sourceUid)) {
      list.push({ sourceUid: edge.sourceUid, commanderId: sourceMeta.commanderId });
    }
    incomingManagementByTarget.set(edge.targetUid, list);
  }

  const nodes: GovernanceNodeOwnership[] = [...metaByUid.values()]
    .sort((a, b) => (a.node.uid < b.node.uid ? -1 : a.node.uid > b.node.uid ? 1 : 0))
    .map((meta) => {
      const base = {
        uid: meta.node.uid,
        label: meta.label,
        role: meta.role,
        ...(meta.commanderId ? { commanderId: meta.commanderId } : {}),
        level: meta.level,
        ...(meta.color ? { color: meta.color } : {}),
        isManagement: meta.isManagement,
        isContainer: meta.isContainer,
      };
      if (meta.role === "assistant") {
        return {
          ...base,
          direct: false,
          ownerKind: "none" as const,
          source: "assistant_root" as const,
          needsConfirmation: false,
          reason: "助手根节点不归属任何辖区，不参与染色",
        };
      }
      if (meta.role === "commander") {
        const parentId = meta.config.authority?.parentCommanderId?.trim();
        if (parentId && parentId !== meta.commanderId && commanderById.has(parentId)) {
          return {
            ...base,
            direct: true,
            ownerKind: "commander" as const,
            ownerCommanderId: parentId,
            source: "explicit_parent" as const,
            needsConfirmation: false,
            reason: "按 parentCommanderId 显式隶属",
          };
        }
        const inferredParent = incomingManagementByTarget.get(meta.node.uid)?.filter(
          (item) => item.commanderId !== meta.commanderId,
        ) ?? [];
        if (!parentId && inferredParent.length === 1) {
          return {
            ...base,
            direct: false,
            ownerKind: "commander" as const,
            ownerCommanderId: inferredParent[0]!.commanderId,
            source: "inferred_management" as const,
            needsConfirmation: true,
            reason: "旧图缺少 parentCommanderId，仅按管理线推断上级，需确认",
          };
        }
        const hasAssistant = [...metaByUid.values()].some((candidate) => candidate.role === "assistant");
        return {
          ...base,
          direct: false,
          ownerKind: hasAssistant ? ("assistant" as const) : ("none" as const),
          source: "assistant_root" as const,
          needsConfirmation: false,
          reason: hasAssistant ? "顶层指挥官由助手直接监督，不属于任何指挥官辖区" : "没有可识别的上级",
        };
      }
      const explicitOwner =
        meta.config.authority?.ownerCommanderId?.trim() ||
        meta.config.sharedNode?.ownerCommanderId?.trim();
      if (explicitOwner && commanderById.has(explicitOwner)) {
        return {
          ...base,
          direct: true,
          ownerKind: "commander" as const,
          ownerCommanderId: explicitOwner,
          source: "explicit_owner" as const,
          needsConfirmation: false,
          reason: "按 ownerCommanderId 显式归属",
        };
      }
      if (explicitOwner && !commanderById.has(explicitOwner)) {
        return {
          ...base,
          direct: false,
          ownerKind: "none" as const,
          source: "unowned" as const,
          needsConfirmation: true,
          reason: `ownerCommanderId 指向不存在的指挥官：${explicitOwner}`,
        };
      }
      const inferredOwners = incomingManagementByTarget.get(meta.node.uid) ?? [];
      if (inferredOwners.length > 0) {
        const levels = inferredOwners.map((item) => ({
          ...item,
          level: commanderById.get(item.commanderId)
            ? metaByUid.get(commanderById.get(item.commanderId)!)?.level ?? 1
            : 1,
        }));
        const deepest = Math.max(...levels.map((item) => item.level));
        const deepestOwners = levels.filter((item) => item.level === deepest);
        if (deepestOwners.length === 1) {
          return {
            ...base,
            direct: false,
            ownerKind: "commander" as const,
            ownerCommanderId: deepestOwners[0]!.commanderId,
            source: "inferred_management" as const,
            needsConfirmation: true,
            reason: "旧图缺少 ownerCommanderId，仅按管理线推断归属，需确认",
          };
        }
        return {
          ...base,
          direct: false,
          ownerKind: "none" as const,
          source: "inferred_management" as const,
          needsConfirmation: true,
          reason: "同级多个指挥官都能管理该节点，归属不唯一，需确认",
        };
      }
      if (meta.isContainer) {
        return {
          ...base,
          direct: false,
          ownerKind: "none" as const,
          source: "container_hint" as const,
          needsConfirmation: true,
          reason: "容器内成员的直属关系由服务端固化，画布不推断容器授权",
        };
      }
      return {
        ...base,
        direct: false,
        ownerKind: "none" as const,
        source: "unowned" as const,
        needsConfirmation: false,
        reason: "没有直属关系元数据",
      };
    });

  const byUid = new Map(nodes.map((node) => [node.uid, node]));
  const inferredHints: GovernanceInferenceHint[] = nodes
    .filter((node) => node.needsConfirmation)
    .map((node) => ({
      uid: node.uid,
      label: node.label,
      ...(node.ownerCommanderId ? { suggestedCommanderId: node.ownerCommanderId } : {}),
      ambiguous: node.source === "inferred_management" && node.ownerKind === "none",
      reason: node.reason,
    }));
  return {
    nodes,
    byUid,
    edges,
    managementEdgeIds,
    workEdgeIds,
    inferredHints,
    directCount: nodes.filter((node) => node.direct).length,
    inferredCount: nodes.filter((node) => node.needsConfirmation).length,
    unownedCount: nodes.filter(
      (node) => node.source === "unowned" || node.source === "container_hint",
    ).length,
    legend: GOVERNANCE_LEGEND,
  };
}

export interface GovernanceOwnershipBand {
  commanderUid: string;
  commanderId: string;
  level: number;
  color: string;
  x: number;
  y: number;
  width: number;
  height: number;
  points: Array<{ x: number; y: number }>;
  /** 显式直属成员（含指挥官自身），覆盖层可实色外扩。 */
  memberUids: string[];
  /** 仅推断提示，绝不能当作已授权辖区。 */
  inferredUids: string[];
}

export interface GovernanceOverlayModel {
  analysis: GovernanceOwnershipAnalysis;
  bands: GovernanceOwnershipBand[];
  legend: GovernanceLegendItem[];
}

/**
 * 生成覆盖层几何：每个指挥官只圈出自己的显式直属成员；推断成员单独虚线提示，
 * 不并入实色辖区。布局缺失时按空布局兜底，绝不因缺坐标抛错。
 */
export function buildGovernanceOverlayModel(input: GovernanceOwnershipInput & {
  layout?: Record<string, LayoutEntry>;
}): GovernanceOverlayModel {
  const analysis = analyzeGovernanceOwnership(input);
  const prefabs = new Map((input.prefabs ?? []).map((prefab) => [prefab.id, prefab]));
  const layout = input.layout ?? {};
  const fallback = emptyLayout(input.topology, layout, prefabs);
  const bands: GovernanceOwnershipBand[] = [];
  for (const commander of analysis.nodes.filter((node) => node.role === "commander")) {
    const commanderId = commander.commanderId;
    if (!commanderId) continue;
    const directMembers = analysis.nodes.filter(
      (node) => node.uid === commander.uid || (node.direct && node.ownerCommanderId === commanderId),
    );
    const inferredMembers = analysis.nodes.filter(
      (node) => node.needsConfirmation && node.ownerCommanderId === commanderId,
    );
    if (directMembers.length === 0) continue;
    const pad = 24;
    const rawPoints: Array<{ x: number; y: number }> = [];
    for (const member of directMembers) {
      const entry = layout[member.uid];
      const position = entry ?? fallback[member.uid];
      if (!position) continue;
      const size = resolveNodeSize(entry, {
        width: FLOW_NODE_WIDTH,
        height: FLOW_NODE_HEIGHT,
      });
      const left = position.x - pad;
      const top = position.y - pad;
      const right = position.x + size.width + pad;
      const bottom = position.y + size.height + pad;
      rawPoints.push(
        { x: left, y: top },
        { x: right, y: top },
        { x: right, y: bottom },
        { x: left, y: bottom },
      );
    }
    if (rawPoints.length === 0) continue;
    const points = convexHull(rawPoints);
    const minX = Math.min(...points.map((point) => point.x));
    const minY = Math.min(...points.map((point) => point.y));
    const maxX = Math.max(...points.map((point) => point.x));
    const maxY = Math.max(...points.map((point) => point.y));
    bands.push({
      commanderUid: commander.uid,
      commanderId,
      level: commander.level,
      color: governanceCommanderColor(commander.level, commander.color),
      x: minX,
      y: minY,
      width: maxX - minX,
      height: maxY - minY,
      points,
      memberUids: directMembers.map((node) => node.uid),
      inferredUids: inferredMembers.map((node) => node.uid),
    });
  }
  bands.sort((a, b) => a.level - b.level || b.width * b.height - a.width * a.height);
  return { analysis, bands, legend: GOVERNANCE_LEGEND };
}

