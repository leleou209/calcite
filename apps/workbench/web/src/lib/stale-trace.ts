/**
 * W2-3 · Houdini 风格 STALE 脏链溯源 + 重做三色预览（纯函数，O(V+E)）。
 */
import type { Prefab, SlotMeta, StaleState, Topology, TraceNodeRole as _Unused } from "../types.ts";
import type { TraceNodeRole, ImpactNodeRole } from "../types.ts";

export type { TraceNodeRole, ImpactNodeRole };

export interface RootCauseSummary {
  uid: string;
  label: string;
  codes: string[];
  blackboardKeys: string[];
  prefabIds: string[];
  detail: string;
}

export interface StaleTraceOverlay {
  focusUid: string;
  nodeRoles: Record<string, TraceNodeRole>;
  highlightedEdgeIds: Set<string>;
  rootCauseSummaries: RootCauseSummary[];
}

export interface ImpactPreviewOverlay {
  sourceNodeUid: string;
  mode: "replay_from_node" | "run_single_node" | "run_to_node" | "dirty_only";
  nodeRoles: Record<string, ImpactNodeRole>;
  highlightedEdgeIds: Set<string>;
  rerunCount: number;
  reuseCount: number;
  pinGuardCount: number;
  savedUsdEstimate: number;
}

export interface PartialExecPlanLike {
  nodesToExecute: string[];
  nodesReusedFromSlot: string[];
  nodesPruned: string[];
  savedUsdEstimate?: number;
}

export const STALE_REASON_LABELS: Record<string, string> = {
  node_config_changed: "配置变更",
  prefab_updated: "预制件升级",
  blackboard_changed: "黑板变更",
  never_executed: "尚无输出",
  upstream_output_changed: "上游产出变化",
  upstream_stale: "上游标脏",
  upstream_cleared: "上游已清空",
};

const OWN_ROOT_CODES = new Set([
  "node_config_changed",
  "prefab_updated",
  "blackboard_changed",
  "never_executed",
]);
const PROPAGATION_CODES = new Set([
  "upstream_stale",
  "upstream_output_changed",
  "upstream_cleared",
]);

export type PrefabIndex = Prefab[] | Record<string, Prefab>;

function prefabOf(index: PrefabIndex | undefined, id: string | undefined): Prefab | undefined {
  if (!index || !id) return undefined;
  if (Array.isArray(index)) return index.find((prefab) => prefab.id === id);
  return index[id];
}

function nodeLabel(
  uid: string,
  topology: Topology,
  prefabs: PrefabIndex | undefined,
): string {
  const node = topology.nodes[uid];
  const prefab = prefabOf(prefabs, node?.prefabId);
  return node?.overrides.label ?? prefab?.name ?? uid;
}

export function traceStaleChain(
  focusUid: string,
  topology: Topology,
  staleness: Record<string, StaleState>,
  slotMetaMap: Record<string, SlotMeta>,
  prefabs?: PrefabIndex,
): StaleTraceOverlay {
  const nodeRoles: Record<string, TraceNodeRole> = { [focusUid]: "focus" };
  const highlightedEdgeIds = new Set<string>();
  const rootCauseMap = new Map<string, RootCauseSummary>();

  const isActive = (uid: string): boolean => topology.nodes[uid]?.lifecycle === "active";
  const forwardEdges = Object.values(topology.edges).filter(
    (edge) =>
      edge.enabled &&
      edge.kind !== "reject" &&
      edge.kind !== "error" &&
      isActive(edge.from) &&
      isActive(edge.to),
  );

  const recordRootCause = (
    uid: string,
    reasons: StaleState["reasons"],
  ): void => {
    const existing = rootCauseMap.get(uid);
    const codes = new Set(existing?.codes ?? []);
    const blackboardKeys = new Set(existing?.blackboardKeys ?? []);
    const prefabIds = new Set(existing?.prefabIds ?? []);
    const details = new Set<string>();
    if (existing) details.add(existing.detail);
    for (const reason of reasons) {
      codes.add(reason.code);
      if (reason.code === "blackboard_changed" && reason.sourceId) blackboardKeys.add(reason.sourceId);
      if (reason.code === "prefab_updated" && reason.sourceId) prefabIds.add(reason.sourceId);
      details.add(reason.detail);
    }
    rootCauseMap.set(uid, {
      uid,
      label: nodeLabel(uid, topology, prefabs),
      codes: [...codes].sort(),
      blackboardKeys: [...blackboardKeys].sort(),
      prefabIds: [...prefabIds].sort(),
      detail: [...details].filter(Boolean).join("；"),
    });
  };

  // ── 1) 上游逆溯 ──
  const upQueue: string[] = [focusUid];
  const upVisited = new Set<string>([focusUid]);
  while (upQueue.length > 0) {
    const uid = upQueue.shift()!;
    const state = staleness[uid];
    if (!state) continue;

    const ownRoots = state.reasons.filter((reason) => OWN_ROOT_CODES.has(reason.code));
    if (ownRoots.length > 0) {
      if (uid !== focusUid) nodeRoles[uid] = "root_cause";
      recordRootCause(uid, ownRoots);
    }

    for (const reason of state.reasons) {
      if (!PROPAGATION_CODES.has(reason.code)) continue;
      if (!reason.sourceId || !topology.nodes[reason.sourceId]) continue;
      const parent = reason.sourceId;
      for (const edge of forwardEdges) {
        if (edge.from === parent && edge.to === uid) highlightedEdgeIds.add(edge.id);
      }

      const parentState = staleness[parent];
      const parentPinned = Boolean(
        slotMetaMap[parent]?.pin?.pinned || parentState?.status === "pinned",
      );
      if (
        reason.code === "upstream_output_changed" &&
        (parentPinned || parentState?.status === "fresh")
      ) {
        if (parent !== focusUid) nodeRoles[parent] = "root_cause";
        recordRootCause(parent, [reason]);
      } else if (!upVisited.has(parent)) {
        upVisited.add(parent);
        if (!nodeRoles[parent]) nodeRoles[parent] = "upstream_chain";
        upQueue.push(parent);
      }
    }
  }

  // ── 2) 下游波及顺推（菱形安全：截断节点不入队，其他路径继续） ──
  const downQueue: string[] = [focusUid];
  const downVisited = new Set<string>([focusUid]);
  while (downQueue.length > 0) {
    const uid = downQueue.shift()!;
    for (const edge of forwardEdges) {
      if (edge.from !== uid) continue;
      const target = edge.to;
      const targetNode = topology.nodes[target];
      if (!targetNode) continue;
      const targetPinned = Boolean(
        slotMetaMap[target]?.pin?.pinned || staleness[target]?.status === "pinned",
      );
      if (targetNode.execMode === "mute") {
        if (!nodeRoles[target]) nodeRoles[target] = "muted_boundary";
        continue;
      }
      if (targetPinned) {
        if (!nodeRoles[target]) nodeRoles[target] = "pin_boundary";
        highlightedEdgeIds.add(edge.id);
        continue;
      }
      highlightedEdgeIds.add(edge.id);
      if (!downVisited.has(target)) {
        downVisited.add(target);
        if (!nodeRoles[target]) nodeRoles[target] = "downstream_affected";
        downQueue.push(target);
      }
    }
  }

  return {
    focusUid,
    nodeRoles,
    highlightedEdgeIds,
    rootCauseSummaries: [...rootCauseMap.values()],
  };
}

export function buildImpactPreviewOverlay(
  sourceNodeUid: string,
  mode: ImpactPreviewOverlay["mode"],
  plan: PartialExecPlanLike,
  topology: Topology,
  staleness: Record<string, StaleState>,
  slotMetaMap: Record<string, SlotMeta>,
): ImpactPreviewOverlay {
  const nodeRoles: Record<string, ImpactNodeRole> = {};
  const execSet = new Set(plan.nodesToExecute ?? []);
  let pinGuardCount = 0;
  let reuseCount = 0;

  for (const uid of execSet) nodeRoles[uid] = "rerun";
  for (const uid of plan.nodesReusedFromSlot ?? []) {
    if (execSet.has(uid)) continue;
    const isPinned = Boolean(slotMetaMap[uid]?.pin?.pinned || staleness[uid]?.status === "pinned");
    if (isPinned) {
      nodeRoles[uid] = "pin_guard";
      pinGuardCount++;
    } else {
      nodeRoles[uid] = "reuse";
      reuseCount++;
    }
  }
  for (const uid of plan.nodesPruned ?? []) {
    if (!nodeRoles[uid]) nodeRoles[uid] = "muted";
  }

  const highlightedEdgeIds = new Set<string>();
  for (const edge of Object.values(topology.edges)) {
    if (!edge.enabled || edge.kind === "reject" || edge.kind === "error") continue;
    if (
      execSet.has(edge.to) &&
      (execSet.has(edge.from) ||
        nodeRoles[edge.from] === "reuse" ||
        nodeRoles[edge.from] === "pin_guard")
    ) {
      highlightedEdgeIds.add(edge.id);
    }
  }

  return {
    sourceNodeUid,
    mode,
    nodeRoles,
    highlightedEdgeIds,
    rerunCount: execSet.size,
    reuseCount,
    pinGuardCount,
    savedUsdEstimate: Number(plan.savedUsdEstimate ?? 0),
  };
}
