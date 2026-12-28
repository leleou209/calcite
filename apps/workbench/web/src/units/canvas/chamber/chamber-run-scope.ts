/**
 * U04 Layer 2 · Chamber single-node run scope resolver (D-06).
 *
 * Pure TypeScript — zero DOM / React dependencies.
 * Computes the exact required/conditional upstream closure inside a chamber so
 * chamber single-node runs match top-level `run_to_node` semantics and never
 * silently drop required upstream dependencies.
 */
import type { SlotMeta, Topology } from "../../../types.ts";
import { CHAMBER_INPUT_BUS_UID, CHAMBER_OUTPUT_BUS_UID } from "../model/port-wiring-schema.ts";

export interface ChamberRunScopeResult {
  /** Whether targetNodeUid exists in the chamber topology. */
  found: boolean;
  /** Execution mode matching top-level run semantics. */
  mode: "run_single_node" | "run_to_node";
  /** Direct required/conditional upstream node UIDs missing ready output or pin. */
  unreadyDirectUpstreams: string[];
  /** Full transitive required/conditional upstream closure (excluding virtual buses, archived, muted). */
  requiredUpstreamClosure: string[];
  /** Executable nodes in deterministic upstream -> target topological order. */
  executionNodeUids: string[];
  /** Upstream UIDs inside the closure that already have ready output or are pinned. */
  reusedUpstreamUids: string[];
}

function isVirtualChamberBus(uid: string): boolean {
  return uid === CHAMBER_INPUT_BUS_UID || uid === CHAMBER_OUTPUT_BUS_UID;
}

function isSlotReady(meta: SlotMeta | undefined): boolean {
  if (!meta) return false;
  if (meta.latestEntry !== undefined && meta.latestEntry !== null) return true;
  if (meta.pin?.pinned) return true;
  if ((meta as { pinned?: boolean }).pinned) return true;
  return false;
}

function isRunnableNode(topology: Topology, uid: string): boolean {
  if (isVirtualChamberBus(uid)) return false;
  const node = topology.nodes[uid];
  if (!node) return false;
  if (node.lifecycle === "archived") return false;
  if (node.execMode === "mute") return false;
  return true;
}

function isRequiredEdgeKind(kind: string): boolean {
  return kind === "required" || kind === "conditional";
}

/**
 * Resolve the exact single-node run scope inside a chamber topology.
 *
 * Semantics mirror top-level `hasUnreadyRequiredUpstream` + `run_to_node`:
 * - Only traverses enabled `required` and `conditional` incoming edges;
 * - Ignores `optional`, `reject`, and `error` edges;
 * - Skips archived nodes, muted nodes, and chamber bus virtual nodes (`__chamber_in__` / `__chamber_out__`);
 * - Guards cycles safely;
 * - When `slotMetaMap` is omitted, treats all runnable upstreams as unready so the full
 *   required upstream closure is returned in topological order.
 */
export function resolveChamberSingleRunScope(
  chamberTopology: Topology | null | undefined,
  targetNodeUid: string,
  slotMetaMap?: Readonly<Record<string, SlotMeta>>,
): ChamberRunScopeResult {
  if (!chamberTopology?.nodes || !targetNodeUid || !chamberTopology.nodes[targetNodeUid]) {
    return {
      found: false,
      mode: "run_single_node",
      unreadyDirectUpstreams: [],
      requiredUpstreamClosure: [],
      executionNodeUids: [],
      reusedUpstreamUids: [],
    };
  }

  // Build deterministic incoming adjacency list for enabled required/conditional edges.
  const incomingByTarget = new Map<string, string[]>();
  const edges = Object.values(chamberTopology.edges ?? {}).sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  for (const edge of edges) {
    if (edge.enabled === false) continue;
    if (!isRequiredEdgeKind(edge.kind)) continue;
    if (!isRunnableNode(chamberTopology, edge.from)) continue;
    const list = incomingByTarget.get(edge.to) ?? [];
    if (!list.includes(edge.from)) list.push(edge.from);
    incomingByTarget.set(edge.to, list);
  }
  for (const list of incomingByTarget.values()) {
    list.sort();
  }

  // 1) Direct required upstream readiness check (exact parity with top-level hasUnreadyRequiredUpstream).
  const directUpstreams = incomingByTarget.get(targetNodeUid) ?? [];
  const unreadyDirectUpstreams = directUpstreams.filter((uid) => !isSlotReady(slotMetaMap?.[uid]));

  // 2) Full transitive upstream closure (cycle-safe DFS producing deterministic post-order).
  const closureSet = new Set<string>();
  const orderedClosure: string[] = [];
  const visiting = new Set<string>();

  const dfsClosure = (uid: string): void => {
    const ups = incomingByTarget.get(uid) ?? [];
    for (const up of ups) {
      if (closureSet.has(up) || visiting.has(up) || up === targetNodeUid) continue;
      visiting.add(up);
      dfsClosure(up);
      visiting.delete(up);
      closureSet.add(up);
      orderedClosure.push(up);
    }
  };
  visiting.add(targetNodeUid);
  dfsClosure(targetNodeUid);
  visiting.delete(targetNodeUid);

  // 3) Partition closure into reused (ready slot/pin) vs needing execution.
  const reusedUpstreamUids: string[] = [];
  const neededForExecution: string[] = [];
  const canReuse = (uid: string): boolean => isSlotReady(slotMetaMap?.[uid]);

  if (unreadyDirectUpstreams.length === 0 && slotMetaMap !== undefined) {
    // Target's direct required upstreams are all ready; single-node run suffices.
    for (const uid of orderedClosure) {
      if (canReuse(uid)) reusedUpstreamUids.push(uid);
    }
    return {
      found: true,
      mode: "run_single_node",
      unreadyDirectUpstreams: [],
      requiredUpstreamClosure: orderedClosure,
      executionNodeUids: [targetNodeUid],
      reusedUpstreamUids,
    };
  }

  // Need `run_to_node`: walk backwards from target stopping at ready direct upstreams.
  const execSet = new Set<string>();
  const execOrder: string[] = [];
  const execVisiting = new Set<string>();

  const dfsExec = (uid: string): void => {
    const ups = incomingByTarget.get(uid) ?? [];
    for (const up of ups) {
      if (canReuse(up)) {
        if (!reusedUpstreamUids.includes(up)) reusedUpstreamUids.push(up);
        continue;
      }
      if (execSet.has(up) || execVisiting.has(up) || up === targetNodeUid) continue;
      execVisiting.add(up);
      dfsExec(up);
      execVisiting.delete(up);
      execSet.add(up);
      execOrder.push(up);
      neededForExecution.push(up);
    }
  };
  execVisiting.add(targetNodeUid);
  dfsExec(targetNodeUid);
  execVisiting.delete(targetNodeUid);

  reusedUpstreamUids.sort();
  const executionNodeUids = [...execOrder, targetNodeUid];

  return {
    found: true,
    mode: unreadyDirectUpstreams.length > 0 ? "run_to_node" : "run_single_node",
    unreadyDirectUpstreams,
    requiredUpstreamClosure: orderedClosure,
    executionNodeUids,
    reusedUpstreamUids,
  };
}
