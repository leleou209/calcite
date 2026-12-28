/**
 * @calcite/graph —— REJECT 路径重置（P0-07 根治）。
 *
 * 当 reject 边跨越多跳（judge → 祖先 T，中间还有 B），仅重置 T 不够：
 * B 已是 complete 不会重跑，judge 永远收不到新产出。编译期预计算
 * `rejectResetSubgraph[edgeId]`，运行时据此把中间节点一并重置为 idle。
 */
import type { EdgeDefV2, GraphTopologyDef } from "@calcite/contract";

/** reject 边是否直接指向 judge 的直接上游（存在一条反向非回流数据边）。 */
export function isDirectRejectUpstream(edge: EdgeDefV2, enabledEdges: EdgeDefV2[]): boolean {
  return enabledEdges.some(
    (candidate) =>
      candidate.enabled === true &&
      candidate.kind !== "reject" &&
      candidate.kind !== "error" &&
      candidate.from === edge.to &&
      candidate.to === edge.from,
  );
}

/**
 * 计算每条 enabled reject 边需要一并重置的中间节点集合：
 * （从 `to` 正向可达 ∪ 可反向到达 `from` 的节点）− {to, from}。
 */
export function computeRejectResetSubgraph(
  topology: GraphTopologyDef,
): Record<string, string[]> {
  const active = new Set(
    Object.entries(topology.nodes)
      .filter(([, node]) => node.lifecycle === "active")
      .map(([uid]) => uid),
  );
  const forward = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  const edges = Object.values(topology.edges).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  for (const edge of edges) {
    if (edge.enabled !== true) continue;
    if (edge.kind === "reject" || edge.kind === "error" || edge.kind === "return") continue;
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
  for (const list of forward.values()) list.sort();
  for (const list of reverse.values()) list.sort();

  const reach = (start: string, adjacency: Map<string, string[]>): Set<string> => {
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
  };

  const out: Record<string, string[]> = {};
  for (const edge of edges) {
    if (edge.kind !== "reject" || edge.enabled !== true) continue;
    if (!active.has(edge.from) || !active.has(edge.to)) {
      out[edge.id] = [];
      continue;
    }
    const downstream = reach(edge.to, forward);
    const upstreamOfJudge = reach(edge.from, reverse);
    out[edge.id] = [...downstream]
      .filter((uid) => upstreamOfJudge.has(uid))
      .filter((uid) => uid !== edge.to && uid !== edge.from)
      .sort();
  }
  return out;
}
