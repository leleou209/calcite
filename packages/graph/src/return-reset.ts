/**
 * @calcite/graph —— W29 RETURN 回环路径重置子图与正向可达性纯算法。
 *
 * 与 `reject-reset.ts` 同构，用于确定性控制流回环（`EdgeKind: "return"`）：
 * - 计算每条 enabled `return` 边从 `to` 正向可达 ∩ 可反向到达 `from` 的中间节点集合（不含 `to` 与 `from`）；
 * - 提供 `isForwardAncestor(topology, ancestorUid, descendantUid)` 供诊断器校验回环方向合法性。
 */
import type { EdgeDefV2, GraphTopologyDef } from "@calcite/contract";

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isForwardDataEdge(edge: EdgeDefV2): boolean {
  return (
    edge.enabled === true &&
    (edge.kind === "required" || edge.kind === "optional" || edge.kind === "conditional")
  );
}

function buildForwardAndReverse(topology: GraphTopologyDef): {
  active: Set<string>;
  forward: Map<string, string[]>;
  reverse: Map<string, string[]>;
  edges: EdgeDefV2[];
} {
  const active = new Set(
    Object.entries(topology.nodes)
      .filter(([, node]) => node.lifecycle === "active")
      .map(([uid]) => uid),
  );
  const forward = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  const edges = Object.values(topology.edges).sort((a, b) => compare(a.id, b.id));

  for (const edge of edges) {
    if (!isForwardDataEdge(edge)) continue;
    if (!active.has(edge.from) || !active.has(edge.to)) continue;
    let fList = forward.get(edge.from);
    if (!fList) {
      fList = [];
      forward.set(edge.from, fList);
    }
    fList.push(edge.to);
    let rList = reverse.get(edge.to);
    if (!rList) {
      rList = [];
      reverse.set(edge.to, rList);
    }
    rList.push(edge.from);
  }
  for (const list of forward.values()) list.sort(compare);
  for (const list of reverse.values()) list.sort(compare);
  return { active, forward, reverse, edges };
}

function bfsReach(start: string, adjacency: Map<string, string[]>): Set<string> {
  const seen = new Set<string>([start]);
  const queue = [start];
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++]!;
    for (const next of adjacency.get(cur) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

/**
 * 计算每条 enabled `return` 边需要一并重置的中间节点集合：
 * （从 `to` 正向可达 ∩ 可反向到达 `from` 的节点）− `{to, from}`。
 */
export function computeReturnResetSubgraph(
  topology: GraphTopologyDef,
): Record<string, string[]> {
  const { active, forward, reverse, edges } = buildForwardAndReverse(topology);
  const out: Record<string, string[]> = {};
  for (const edge of edges) {
    if (edge.kind !== "return" || edge.enabled !== true) continue;
    if (!active.has(edge.from) || !active.has(edge.to)) {
      out[edge.id] = [];
      continue;
    }
    const downstream = bfsReach(edge.to, forward);
    const upstreamOfReturn = bfsReach(edge.from, reverse);
    out[edge.id] = [...downstream]
      .filter((uid) => upstreamOfReturn.has(uid))
      .filter((uid) => uid !== edge.to && uid !== edge.from)
      .sort(compare);
  }
  return out;
}

/**
 * 判断 `ancestorUid` 是否经由正向数据/条件边可达 `descendantUid`（即 `ancestorUid` 为 `descendantUid` 的正向祖先）。
 */
export function isForwardAncestor(
  topology: GraphTopologyDef,
  ancestorUid: string,
  descendantUid: string,
): boolean {
  if (ancestorUid === descendantUid) return false;
  const { active, forward } = buildForwardAndReverse(topology);
  if (!active.has(ancestorUid) || !active.has(descendantUid)) return false;
  return bfsReach(ancestorUid, forward).has(descendantUid);
}
