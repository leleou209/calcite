/**
 * @calcite/graph v2 —— `compileGraphV2`：诊断通过后产出不可变执行计划。
 *
 * 预计算（specs/01 §2.2）：
 * - topoOrder（标的传播单趟顺序）
 * - forwardAdj / reverseAdj（局部重做与惰性祖先追溯）
 * - exclusiveBranchNodes（条件分支专属节点，惰性求值基石）
 * - configHash（staleness 直接消费）
 */
import {
  GraphValidationError,
  type CompiledNodePlan,
  type EdgeDefV2,
  type ExecutionPlanV2,
  type GraphTopologyDef,
  type NodeConfig,
  type NodePrimitive,
} from "@calcite/contract";
import { diagnoseGraphV2, type DiagnoseV2Options } from "./diagnose-v2.ts";
import { computeConfigHash } from "./hash.ts";
import { computeRejectResetSubgraph } from "./reject-reset.ts";
import { computeReturnResetSubgraph } from "./return-reset.ts";
import type { PrefabRegistryPort } from "./ports.ts";
import { desugarWiringTopology } from "./wiring.ts";

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compileGraphV2(
  rawTopology: GraphTopologyDef,
  prefabs: PrefabRegistryPort,
  opts: DiagnoseV2Options = {},
): ExecutionPlanV2 {
  const diagnostics = diagnoseGraphV2(rawTopology, prefabs, opts);
  const errors = diagnostics.filter((diag) => diag.severity === "error");
  if (errors.length > 0) throw new GraphValidationError(rawTopology.id, errors);

  const topology = desugarWiringTopology(rawTopology, prefabs).topology;

  const activeUids = Object.entries(topology.nodes)
    .filter(([, node]) => node.lifecycle === "active")
    .map(([uid]) => uid)
    .sort(compare);
  const activeSet = new Set(activeUids);

  const allEdges = Object.values(topology.edges).sort((a, b) => compare(a.id, b.id));
  const enabled = allEdges.filter((edge) => edge.enabled === true);
  const edges: Record<string, EdgeDefV2> = {};
  for (const edge of allEdges) edges[edge.id] = structuredClone(edge);

  const incomingOf = new Map<string, EdgeDefV2[]>();
  const outgoingOf = new Map<string, EdgeDefV2[]>();
  for (const uid of activeUids) {
    incomingOf.set(uid, []);
    outgoingOf.set(uid, []);
  }
  for (const edge of enabled) {
    if (activeSet.has(edge.from)) outgoingOf.get(edge.from)!.push(edge);
    if (activeSet.has(edge.to)) incomingOf.get(edge.to)!.push(edge);
  }

  const nodes: Record<string, CompiledNodePlan> = {};
  for (const uid of activeUids) {
    const instance = topology.nodes[uid];
    const config: NodeConfig = prefabs.resolveInstance(instance);
    const incoming = incomingOf.get(uid) ?? [];
    const outgoing = outgoingOf.get(uid) ?? [];
    const conditionalOutgoing: Record<string, string[]> = {};
    for (const edge of outgoing) {
      if (edge.kind !== "conditional") continue;
      const route = edge.conditionRoute ?? "*";
      conditionalOutgoing[route] = [...(conditionalOutgoing[route] ?? []), edge.id].sort(compare);
    }
    nodes[uid] = {
      uid,
      primitive: instance.primitive as NodePrimitive,
      ...(instance.prefabId !== undefined ? { prefabId: instance.prefabId } : {}),
      execMode: instance.execMode,
      config,
      configHash: computeConfigHash(config, instance.primitive),
      ...(instance.syncedPrefabVersion !== undefined
        ? { syncedPrefabVersion: instance.syncedPrefabVersion }
        : {}),
      incoming: incoming.map((edge) => edge.id).sort(compare),
      outgoing: outgoing.map((edge) => edge.id).sort(compare),
      barrierIncoming: incoming
        .filter((edge) => edge.kind === "required" || edge.kind === "conditional")
        .map((edge) => edge.id)
        .sort(compare),
      rejectIncoming: incoming
        .filter((edge) => edge.kind === "reject")
        .map((edge) => edge.id)
        .sort(compare),
      rejectOutgoing: outgoing
        .filter((edge) => edge.kind === "reject")
        .map((edge) => edge.id)
        .sort(compare),
      errorOutgoing: outgoing
        .filter((edge) => edge.kind === "error")
        .map((edge) => edge.id)
        .sort(compare),
      returnIncoming: incoming
        .filter((edge) => edge.kind === "return")
        .map((edge) => edge.id)
        .sort(compare),
      returnOutgoing: outgoing
        .filter((edge) => edge.kind === "return")
        .map((edge) => edge.id)
        .sort(compare),
      conditionalOutgoing,
    };
  }

  // 自动汇总每个节点条件出边对应的下游节点标题与人设摘要，供路由官在未手写 branchCriteria 时直接零配置语义打分
  for (const uid of activeUids) {
    const planNode = nodes[uid];
    if (!planNode) continue;
    const condEntries = Object.entries(planNode.conditionalOutgoing);
    if (condEntries.length === 0) continue;
    const hints: Record<string, string> = {};
    for (const [routeName, edgeIds] of condEntries) {
      if (routeName === "*") continue;
      const parts: string[] = [];
      for (const eid of edgeIds) {
        const edge = edges[eid];
        const targetNode = edge ? nodes[edge.to] : undefined;
        if (!targetNode) continue;
        const lbl = targetNode.config.label?.trim() || targetNode.uid;
        const persona = targetNode.config.persona?.trim().replace(/\s+/g, " ").slice(0, 120);
        parts.push(persona ? `${lbl}：${persona}` : lbl);
      }
      if (parts.length > 0) hints[routeName] = parts.join("；");
    }
    if (Object.keys(hints).length > 0) {
      planNode.outgoingRouteHints = hints;
    }
  }

  const backEdgeIds = findConditionalBackEdges(activeUids, enabled);
  const backEdgeSet = new Set(backEdgeIds);

  const forwardAdj: Record<string, string[]> = {};
  const reverseAdj: Record<string, string[]> = {};
  for (const uid of activeUids) {
    forwardAdj[uid] = [];
    reverseAdj[uid] = [];
  }
  for (const edge of enabled) {
    // optional 是「上游完成即投递」的数据流：不参与 Barrier，但属于下游可达关系。
    if (
      edge.kind !== "required" &&
      edge.kind !== "optional" &&
      edge.kind !== "conditional"
    ) {
      continue;
    }
    if (!activeSet.has(edge.from) || !activeSet.has(edge.to)) continue;
    forwardAdj[edge.from].push(edge.to);
    // W21-6：成环的 conditional 回边不计入 reverseAdj，避免 run_to_node 误把下游拉入祖先集。
    if (!backEdgeSet.has(edge.id)) {
      reverseAdj[edge.to].push(edge.from);
    }
  }
  for (const uid of activeUids) {
    forwardAdj[uid] = [...new Set(forwardAdj[uid])].sort(compare);
    reverseAdj[uid] = [...new Set(reverseAdj[uid])].sort(compare);
  }

  const topoOrder = topologicalOrder(activeUids, enabled, backEdgeSet);
  const exclusiveBranchNodes = computeExclusiveBranchNodes(activeUids, enabled, backEdgeSet);

  return {
    graphId: topology.id,
    version: topology.version,
    maxLoopCount: normalizeMaxLoopCount(topology),
    ...(topology.defaultBudget !== undefined
      ? { defaultBudget: structuredClone(topology.defaultBudget) }
      : {}),
    blackboard: structuredClone(topology.blackboard),
    nodes,
    edges,
    topoOrder,
    reverseAdj,
    forwardAdj,
    backEdgeIds,
    exclusiveBranchNodes,
    rejectResetSubgraph: computeRejectResetSubgraph(topology),
    returnResetSubgraph: computeReturnResetSubgraph(topology),
  };
}

/**
 * W21-6：识别成环的 conditional 回边。
 *
 * 1. 先按 required + optional（无环主干）计算前向可达性：凡 u === v 或 v 可达 u 的 conditional 边必为回边；
 * 2. 再在 required + optional + 其余 conditional 边上执行确定性三色 DFS，命中递归栈的 conditional 边记为回边。
 */
function findConditionalBackEdges(activeUids: string[], enabled: EdgeDefV2[]): string[] {
  const activeSet = new Set(activeUids);
  const reqOptAdj = new Map<string, string[]>();
  const reqOptIn = new Map<string, number>();
  const totalIn = new Map<string, number>();
  const outReqOpt = new Map<string, EdgeDefV2[]>();
  const outCond = new Map<string, EdgeDefV2[]>();

  for (const uid of activeUids) {
    reqOptAdj.set(uid, []);
    reqOptIn.set(uid, 0);
    totalIn.set(uid, 0);
    outReqOpt.set(uid, []);
    outCond.set(uid, []);
  }

  for (const edge of enabled) {
    if (!activeSet.has(edge.from) || !activeSet.has(edge.to)) continue;
    if (edge.kind === "required" || edge.kind === "optional") {
      reqOptAdj.get(edge.from)!.push(edge.to);
      reqOptIn.set(edge.to, (reqOptIn.get(edge.to) ?? 0) + 1);
      totalIn.set(edge.to, (totalIn.get(edge.to) ?? 0) + 1);
      outReqOpt.get(edge.from)!.push(edge);
    } else if (edge.kind === "conditional") {
      totalIn.set(edge.to, (totalIn.get(edge.to) ?? 0) + 1);
      outCond.get(edge.from)!.push(edge);
    }
  }

  for (const list of reqOptAdj.values()) list.sort(compare);
  const byTargetThenId = (a: EdgeDefV2, b: EdgeDefV2): number =>
    compare(a.to, b.to) || compare(a.id, b.id);
  for (const list of outReqOpt.values()) list.sort(byTargetThenId);
  for (const list of outCond.values()) list.sort(byTargetThenId);

  const reachCache = new Map<string, Set<string>>();
  const reqOptReach = (start: string): Set<string> => {
    const cached = reachCache.get(start);
    if (cached) return cached;
    const seen = new Set<string>([start]);
    const queue = [start];
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      for (const next of reqOptAdj.get(cur) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    reachCache.set(start, seen);
    return seen;
  };

  const backEdges = new Set<string>();
  for (const edge of enabled) {
    if (edge.kind !== "conditional") continue;
    if (!activeSet.has(edge.from) || !activeSet.has(edge.to)) continue;
    if (edge.from === edge.to || reqOptReach(edge.to).has(edge.from)) {
      backEdges.add(edge.id);
    }
  }

  const color = new Map<string, 0 | 1 | 2>();
  const activeCondStack: string[] = [];
  const dfs = (uid: string): void => {
    color.set(uid, 1);
    for (const edge of outReqOpt.get(uid) ?? []) {
      const c = color.get(edge.to) ?? 0;
      if (c === 1) {
        // W21-R4 P1-6b：required/optional 与 conditional 交替成环时，把当前递归栈中最近激活的 conditional 边判为回边。
        if (activeCondStack.length > 0) {
          backEdges.add(activeCondStack[activeCondStack.length - 1]!);
        }
      } else if (c === 0) {
        dfs(edge.to);
      }
    }
    for (const edge of outCond.get(uid) ?? []) {
      if (backEdges.has(edge.id)) continue;
      const c = color.get(edge.to) ?? 0;
      if (c === 1) {
        backEdges.add(edge.id);
      } else if (c === 0) {
        activeCondStack.push(edge.id);
        dfs(edge.to);
        activeCondStack.pop();
      }
    }
    color.set(uid, 2);
  };

  const tier1 = activeUids.filter((uid) => (totalIn.get(uid) ?? 0) === 0);
  const tier2 = activeUids.filter((uid) => (reqOptIn.get(uid) ?? 0) === 0);
  for (const uid of [...tier1, ...tier2, ...activeUids]) {
    if ((color.get(uid) ?? 0) === 0) dfs(uid);
  }

  return [...backEdges].sort(compare);
}

/** maxLoopCount 归一：缺失默认 5（v2 契约默认值）；非法值 fail-loud。 */
function normalizeMaxLoopCount(topology: GraphTopologyDef): number {
  const raw = (topology as { maxLoopCount?: unknown }).maxLoopCount;
  if (raw === undefined || raw === null) return 5;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw new GraphValidationError(topology.id, [
      {
        code: "invalid_max_loop_count",
        severity: "error",
        message: `maxLoopCount 必须是非负整数，收到 ${String(raw)}`,
      },
    ]);
  }
  return raw;
}

/** 轻量级字符串最小堆（保证 Kahn 拓扑排序在 O((V+E) log V) 内输出严格字典序）。 */
function heapPush(heap: string[], val: string): void {
  heap.push(val);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (compare(heap[parent]!, heap[i]!) <= 0) break;
    const tmp = heap[parent]!;
    heap[parent] = heap[i]!;
    heap[i] = tmp;
    i = parent;
  }
}

function heapPop(heap: string[]): string {
  const top = heap[0]!;
  const last = heap.pop()!;
  if (heap.length > 0) {
    heap[0] = last;
    let i = 0;
    const n = heap.length;
    while (true) {
      const left = (i << 1) + 1;
      const right = left + 1;
      let smallest = i;
      if (left < n && compare(heap[left]!, heap[smallest]!) < 0) smallest = left;
      if (right < n && compare(heap[right]!, heap[smallest]!) < 0) smallest = right;
      if (smallest === i) break;
      const tmp = heap[i]!;
      heap[i] = heap[smallest]!;
      heap[smallest] = tmp;
      i = smallest;
    }
  }
  return top;
}

/** Kahn 拓扑序（required + optional + 非回边 conditional）；残留环兜底按 UID 追加，保证完整且确定。 */
function topologicalOrder(
  activeUids: string[],
  enabled: EdgeDefV2[],
  backEdgeSet: ReadonlySet<string>,
): string[] {
  const indegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  for (const uid of activeUids) {
    indegree.set(uid, 0);
    adjacency.set(uid, []);
  }
  for (const edge of enabled) {
    if (
      edge.kind !== "required" &&
      edge.kind !== "optional" &&
      edge.kind !== "conditional"
    ) {
      continue;
    }
    if (backEdgeSet.has(edge.id)) continue;
    if (!indegree.has(edge.from) || !indegree.has(edge.to)) continue;
    adjacency.get(edge.from)!.push(edge.to);
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  }
  for (const list of adjacency.values()) list.sort(compare);

  const readyHeap: string[] = [];
  for (const uid of activeUids) {
    if ((indegree.get(uid) ?? 0) === 0) heapPush(readyHeap, uid);
  }
  const order: string[] = [];
  const seen = new Set<string>();
  while (readyHeap.length > 0) {
    const uid = heapPop(readyHeap);
    if (seen.has(uid)) continue;
    seen.add(uid);
    order.push(uid);
    for (const next of adjacency.get(uid) ?? []) {
      const nextDeg = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, nextDeg);
      if (nextDeg <= 0 && !seen.has(next)) {
        heapPush(readyHeap, next);
      }
    }
  }
  // 仅由 conditional 构成的有向环（懒加载允许）不阻断；补齐剩余节点保证 topoOrder 完整。
  for (const uid of activeUids) if (!seen.has(uid)) order.push(uid);
  return order;
}

/**
 * `exclusiveBranchNodes[edgeId]`：仅通过该条件边可达、且不在无条件骨架内的节点集合。
 * 运行时在条件真正命中前不会启动这些节点，避免未走分支空烧 token。
 */
function computeExclusiveBranchNodes(
  activeUids: string[],
  enabled: EdgeDefV2[],
  backEdgeSet: ReadonlySet<string>,
): Record<string, string[]> {
  const activeSet = new Set(activeUids);
  const requiredAdj = new Map<string, string[]>();
  const incomingEdges = new Map<string, EdgeDefV2[]>();
  for (const uid of activeUids) {
    requiredAdj.set(uid, []);
    incomingEdges.set(uid, []);
  }
  for (const edge of enabled) {
    if (!activeSet.has(edge.from) || !activeSet.has(edge.to)) continue;
    if (edge.kind !== "required" && edge.kind !== "conditional") continue;
    // W21-R4 P1-6a：条件回边不计入入边集合，避免回边指向根节点时把无条件主骨架清空（0 节点可执行）。
    if (backEdgeSet.has(edge.id)) continue;
    if (edge.kind === "required") requiredAdj.get(edge.from)!.push(edge.to);
    incomingEdges.get(edge.to)!.push(edge);
  }
  for (const uid of activeUids) requiredAdj.get(uid)!.sort(compare);

  const bfs = (starts: string[], adjacency: Map<string, string[]>): Set<string> => {
    const seen = new Set<string>();
    const queue: string[] = [];
    for (const start of starts) {
      if (!activeSet.has(start) || seen.has(start)) continue;
      seen.add(start);
      queue.push(start);
    }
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

  // 无条件骨架：从「无任何非回边启用入边」的源节点出发，只走 required 边。
  const sources = activeUids.filter((uid) => (incomingEdges.get(uid) ?? []).length === 0);
  const core = bfs(sources, requiredAdj);

  const out: Record<string, string[]> = {};
  for (const edge of enabled) {
    if (edge.kind !== "conditional") continue;
    if (!activeSet.has(edge.from) || !activeSet.has(edge.to)) continue;
    if (backEdgeSet.has(edge.id)) {
      out[edge.id] = [];
      continue;
    }
    const candidates = bfs([edge.to], requiredAdj);
    const exclusive = [...candidates]
      .filter((uid) => !core.has(uid))
      .filter((uid) => {
        const nonConditionalUpstream = (incomingEdges.get(uid) ?? []).filter(
          (incoming) => incoming.kind !== "conditional",
        );
        return nonConditionalUpstream.every((incoming) => !core.has(incoming.from));
      })
      .sort(compare);
    out[edge.id] = exclusive;
  }
  return out;
}
