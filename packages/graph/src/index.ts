/**
 * @calcite/graph —— 图域：诊断 + 编译（纯逻辑，零 I/O）
 *
 * 语义单源来自 @calcite/contract。编译产物 ExecutionPlan 不可变，
 * 运行期只读；编辑产生新图（新编译），不改动已编译的计划。
 */
import {
  CompileError,
  type EdgeChannelPlan,
  type EdgeDef,
  type ExecutionPlan,
  type GraphDef,
  type GraphDiagnostic,
  type NodePlan,
} from "@calcite/contract";

export { CompileError } from "@calcite/contract";
export type {
  EdgeChannelPlan,
  ExecutionPlan,
  GraphDiagnostic,
  GraphDef,
  NodePlan,
} from "@calcite/contract";

/** 归一 maxLoopCount：可无损转非负整数则接受，否则报错。 */
function coerceMaxLoop(raw: unknown, graphId: string): number {
  let value: unknown = raw;
  if (typeof value === "boolean") value = undefined;
  else if (typeof value === "string") {
    const t = value.trim();
    value = /^-?\d+$/.test(t) ? Number(t) : undefined;
  } else if (typeof value === "number" && Number.isInteger(value)) {
    value = raw;
  } else value = undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new CompileError(graphId, [{
      code: "invalid_max_loop_count",
      severity: "error",
      message: `maxLoopCount 必须是非负整数，收到 ${String(raw)}`,
    }]);
  }
  return value;
}

/** 结构诊断。只报告，不抛错；调用方决定编译是否继续。 */
export function diagnoseGraph(graph: GraphDef): GraphDiagnostic[] {
  const out: GraphDiagnostic[] = [];
  const nodeIds = new Set(Object.keys(graph.nodes));

  for (const edge of Object.values(graph.edges)) {
    if (edge.enabled === false) continue; // 禁用的边不参与诊断
    if (edge.from === edge.to) {
      out.push({ code: "self_loop", severity: "error", message: `边 ${edge.id} 自环`, edgeId: edge.id });
    }
    if (!nodeIds.has(edge.from)) {
      out.push({ code: "unknown_node", severity: "error", message: `边 ${edge.id} 的起点节点不存在：${edge.from}`, edgeId: edge.id });
    }
    if (!nodeIds.has(edge.to)) {
      out.push({ code: "unknown_node", severity: "error", message: `边 ${edge.id} 的终点节点不存在：${edge.to}`, edgeId: edge.id });
    }
  }

  // required 边成环 = 死锁
  const adj = new Map<string, string[]>();
  for (const e of Object.values(graph.edges)) {
    if (e.enabled === false || !nodeIds.has(e.from) || !nodeIds.has(e.to)) continue;
    if (!e.required || (e.annotation ?? "data") === "reject") continue;
    adj.set(e.from, [...(adj.get(e.from) ?? []), e.to]);
  }
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const dfs = (n: string): boolean => {
    const s = state.get(n) ?? 0;
    if (s === 1) return true;
    if (s === 2) return false;
    state.set(n, 1);
    stack.push(n);
    for (const m of adj.get(n) ?? []) if (dfs(m)) return true;
    stack.pop();
    state.set(n, 2);
    return false;
  };
  for (const id of nodeIds) {
    if (dfs(id)) {
      out.push({
        code: "required_cycle",
        severity: "error",
        message: `required 边成环（死锁）：${stack.join(" → ")}`,
      });
      break;
    }
  }

  // 种类与边的一致性
  const WRITE_TOOLS = new Set(["write", "edit", "bash"]);
  for (const n of Object.values(graph.nodes)) {
    const inEdges = Object.values(graph.edges).filter((e) => e.to === n.id && e.enabled !== false);
    const outEdges = Object.values(graph.edges).filter((e) => e.from === n.id && e.enabled !== false);
    if (inEdges.length === 0 && outEdges.length === 0) {
      out.push({ code: "isolated_node", severity: "warning", message: `节点 ${n.id} 既无入边也无出边`, nodeId: n.id });
    }
    if (outEdges.length === 0 && n.kind !== "black") {
      out.push({ code: "dead_end", severity: "warning", message: `节点 ${n.id} 有入无出（且非 black）`, nodeId: n.id });
    }
    if (n.kind === "reader") {
      const bad = (n.tools ?? []).filter((t) => WRITE_TOOLS.has(t));
      if (bad.length > 0) {
        out.push({ code: "reader_not_readonly", severity: "error", message: `检索节点 ${n.id} 声明了写类工具：${bad.join(", ")}`, nodeId: n.id });
      }
    }
    if (n.kind === "planner" && inEdges.length === 0) {
      out.push({ code: "planner_no_input", severity: "warning", message: `规划节点 ${n.id} 没有入边（无目标可规划）`, nodeId: n.id });
    }
    if (n.fanout && (n.fanout.worker.kind === "white" || n.fanout.worker.kind === "black")) {
      out.push({ code: "fanout_bad_worker", severity: "error", message: `fanout 工人不能用 white/black：${n.fanout.worker.kind}`, nodeId: n.id });
    }
  }
  for (const e of Object.values(graph.edges)) {
    if (e.annotation !== "reject" || e.enabled === false) continue;
    const from = graph.nodes[e.from];
    if (from && from.kind !== "inspector") {
      out.push({ code: "reject_from_non_inspector", severity: "error", message: `reject 边 ${e.id} 的起点必须是 inspector，实际是 ${from.kind}`, edgeId: e.id });
    }
  }

  const kinds = new Set(Object.values(graph.nodes).map((n) => n.kind));
  if (![...kinds].some((k) => k === "white" || k === "planner")) {
    out.push({ code: "no_source", severity: "warning", message: "图中没有输入源（white / planner）" });
  }
  if (!kinds.has("black")) {
    out.push({ code: "no_sink", severity: "warning", message: "图中没有输出黑块（black）" });
  }
  for (const n of Object.values(graph.nodes)) {
    if (n.kind === "inspector") {
      const hasIn = Object.values(graph.edges).some((e) => e.to === n.id && e.enabled !== false);
      if (!hasIn) out.push({ code: "inspector_no_input", severity: "warning", message: `验收节点 ${n.id} 没有入边`, nodeId: n.id });
    }
  }
  return out;
}

/** 编译：诊断有 error 则抛 CompileError；否则产出不可变执行计划。 */
export function compileGraph(graph: GraphDef): ExecutionPlan {
  const diagnostics = diagnoseGraph(graph);
  const errors = diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) throw new CompileError(graph.id, errors);

  const maxLoopCount = coerceMaxLoop(graph.maxLoopCount ?? 5, graph.id);

  const edges: EdgeChannelPlan[] = Object.values(graph.edges).map((e: EdgeDef) => ({
    edgeId: e.id,
    from: e.from,
    to: e.to,
    required: e.required,
    annotation: e.annotation ?? "data",
    enabled: e.enabled !== false,
  }));

  const incoming = new Map<string, string[]>();
  const outgoing = new Map<string, string[]>();
  const requiredIncoming = new Map<string, string[]>();
  const optionalIncoming = new Map<string, string[]>();
  for (const e of edges) {
    if (!e.enabled) continue;
    outgoing.set(e.from, [...(outgoing.get(e.from) ?? []), e.edgeId]);
    incoming.set(e.to, [...(incoming.get(e.to) ?? []), e.edgeId]);
    // reject 边是反馈通道，永不作为 Barrier：否则上游会等一条只有 REJECT 才来的边而死锁。
    const isBarrier = e.required && (e.annotation ?? "data") !== "reject";
    const bucket = isBarrier ? requiredIncoming : optionalIncoming;
    bucket.set(e.to, [...(bucket.get(e.to) ?? []), e.edgeId]);
  }

  const nodes: NodePlan[] = Object.values(graph.nodes).map((n) => ({
    id: n.id,
    name: n.name ?? n.id,
    kind: n.kind,
    persona: n.persona,
    tools: n.tools ?? [],
    model: n.model,
    references: n.references ?? [],
    maxTokens: n.maxTokens,
    session: n.session,
    white: n.white,
    black: n.black,
    planner: n.planner,
    reader: n.reader,
    assistant: n.assistant,
    fanout: n.fanout,
    incoming: (incoming.get(n.id) ?? []).slice().sort(),
    outgoing: (outgoing.get(n.id) ?? []).slice().sort(),
    requiredIncoming: (requiredIncoming.get(n.id) ?? []).slice().sort(),
    optionalIncoming: (optionalIncoming.get(n.id) ?? []).slice().sort(),
  }));

  // 按 required 边做拓扑阶段（Barrier 语义）
  const indeg = new Map<string, number>();
  for (const n of nodes) indeg.set(n.id, n.requiredIncoming.length);
  // 阶段按 required 数据边推进：reject 边是反馈通道，不得参与 Barrier 递减。
  const stages: string[][] = [];
  let remaining = new Set(nodes.map((n) => n.id));
  while (remaining.size > 0) {
    const layer = nodes.filter((n) => remaining.has(n.id) && (indeg.get(n.id) ?? 0) === 0).map((n) => n.id);
    if (layer.length === 0) break; // 理论上前置诊断已拦下环
    stages.push(layer);
    for (const id of layer) remaining.delete(id);
    for (const id of layer) {
      for (const e of edges) {
        if (!e.enabled || !e.required || (e.annotation ?? "data") === "reject" || e.from !== id) continue;
        indeg.set(e.to, Math.max(0, (indeg.get(e.to) ?? 0) - 1));
      }
    }
  }

  const blackSinks: Record<string, string> = {};
  for (const n of nodes) {
    if (n.kind === "black" && n.black?.outputPath?.trim()) blackSinks[n.id] = n.black.outputPath.trim();
  }

  return {
    graphId: graph.id,
    name: graph.name ?? graph.id,
    version: graph.version ?? "0",
    maxLoopCount,
    nodes,
    edges,
    stages,
    blackSinks,
  };
}

// ═══════════════════════════════════════════════════════════
// v2（M1）：诊断 / 编译 / 图包存储 / 原子编辑 / 画布映射
//
// v1 的 `diagnoseGraph(GraphDef)` / `compileGraph(GraphDef)` / `CompileError`
// 保持原名原义不动；v2 全部以新名导出，零破坏。
// ═══════════════════════════════════════════════════════════

export { diagnoseGraphV2, type DiagnoseV2Options } from "./diagnose-v2.ts";
export {
  collectAuthorityTree,
  diagnoseAuthorityTree,
  type AuthorityTreeRecord,
} from "./authority-tree.ts";
export { compileGraphV2 } from "./compile-v2.ts";
export {
  WIRING_ADD_PORT_ID,
  buildWiringPorts,
  desugarWiringTopology,
  getWiringKind,
  isWiringConfig,
  isWiringNodeInstance,
  normalizeRelayGroupKey,
  type DesugarWiringResult,
  type WiringEdgeProvenance,
} from "./wiring.ts";
export {
  computeConfigHash,
  HASHED_CONFIG_KEYS,
  NON_EXECUTION_CONFIG_KEYS,
  type HashedConfigKey,
  type NonExecutionConfigKey,
} from "./hash.ts";
export {
  authorityDigest,
  scopeReader,
  memberAddress,
  commonOwner,
  createScopeKernel,
  describeCapability,
  prefabRevisionHash,
  assertCreatedJudgesHaveInput,
  type ScopePolicyView,
} from "./governance-scope.ts";
export { computeRejectResetSubgraph, isDirectRejectUpstream } from "./reject-reset.ts";
export { computeReturnResetSubgraph, isForwardAncestor } from "./return-reset.ts";
export { isPersistentServiceEndpoint, resolveWorkBrowserLifecycle } from "./diagnose-wave29.ts";
export type { PrefabRegistryPort } from "./ports.ts";
export {
  GraphPackageStore,
  type GraphRevisionInfo,
  type GraphVersionInfo,
  type GraphVersionIndex,
  type IdempotencyRecord,
  type ReconcileResult,
} from "./package-store.ts";
export {
  GraphEditor,
  GraphOpError,
  type GraphCommitMode,
  type GraphEditorDeps,
  type GraphRestoreVersionRequest,
  type GraphRestoreVersionResult,
  type GraphSnapshotInput,
  type GraphSnapshotResult,
  type GraphValidateResult,
} from "./editor.ts";
export * from "./port-types.ts";
export * from "./chamber.ts";
export {
  planPrefabUsagesUpgrade,
  applyPrefabUsagesUpgrade,
  type PrefabUsageUpgradeNodePlan,
  type PrefabUsageUpgradeGraphPlan,
  type PrefabUsagesUpgradePlan,
  type ApplyPrefabUsagesUpgradeOptions,
  type ApplyPrefabUsagesUpgradeResult,
} from "./prefab-upgrade.ts";
export {
  autoLayoutMissingNodes,
  diffCanvasToOps,
  extractLayoutPatch,
  toCanvasModel,
  type CanvasLogicDraft,
  type CanvasSceneV2,
  type CanvasSlotMeta,
  type LayoutPatchInput,
} from "./canvas-mapping.ts";
