/**
 * @calcite/graph v2 —— `diagnoseGraphV2`：13 条 Error + 7 条 Warning（specs/01 §2.1）。
 *
 * 纯函数、零 I/O；诊断顺序稳定（severity → code → nodeId → edgeId）。
 * 旧图 optional 数据边已升为独立 `EdgeKind: "optional"`（P0-08），E10 不再需要
 * 为 `"*"` 默认分支开豁免：conditional 起点严格要求 judge | script | gate。
 */
import {
  PrefabError,
  defaultPortsForPrimitive,
  type EdgeDefV2,
  type GraphDiagnostic,
  type GraphTopologyDef,
  type NodeConfig,
  type NodeInstanceDef,
  type PortDef,
} from "@calcite/contract";
import type { PrefabRegistryPort } from "./ports.ts";
import { checkPortCompatibility, inferOutputDataType } from "./port-types.ts";
import { computeRejectResetSubgraph, isDirectRejectUpstream } from "./reject-reset.ts";
import { diagnoseWave29Rules, isPersistentServiceEndpoint } from "./diagnose-wave29.ts";
import { desugarWiringTopology } from "./wiring.ts";

export interface DiagnoseV2Options {
  /** 跨图包子图引用加载器（E12 用）；缺省仅检测自引用。 */
  loadSubgraph?: (graphId: string) => GraphTopologyDef | undefined;
  /**
   * 诊断模式：
   * - `"compile"`（默认）：编译/运行前严格模式，E08 等一律 error；
   * - `"edit"`：画布编辑期，E08 judge_no_input 降级为 warning（解除“先拖 judge 还是先连边”的 Catch-22）。
   */
  mode?: "compile" | "edit";
  /** 内部递归防环守卫（由 diagnoseGraphV2 递归嵌套室节点时自动传递）。 */
  _visitedInlineGraphs?: Set<GraphTopologyDef>;
  /** 内部递归嵌套室节点路径（仅用于生成人类可读上下文前缀）。 */
  _chamberPath?: readonly string[];
}

const MAX_CHAMBER_DIAG_DEPTH = 32;
const CHAMBER_BUS_UIDS: ReadonlySet<string> = new Set(["__chamber_in__", "__chamber_out__"]);
const RESERVED_TEMPLATE_ROOTS: ReadonlySet<string> = new Set([
  "input",
  "text",
  "value",
  "item",
  "data",
  "json",
  "result",
  "output",
  "content",
  "attachments",
  "port",
  "blackboard",
  "env",
  "trigger",
  "goal",
  "params",
  "param",
  "ctx",
  "node",
  "meta",
  "scene",
  "shot",
  "step",
  "index",
  "timestamp",
  "date",
  "nodeUid",
  "nodeId",
  "runId",
  "branchId",
  "graphId",
  "user",
  "system",
  "state",
  "context",
]);
const NODE_REF_OUTPUT_PROPS: ReadonlySet<string> = new Set([
  "output",
  "content",
  "result",
  "text",
  "out",
  "pass",
  "video",
  "image",
  "audio",
  "srt",
  "manifest",
]);

interface ResolvedNode {
  instance: NodeInstanceDef;
  config: NodeConfig;
}

const MAX_SUBGRAPH_DEPTH = 5;

/**
 * 有效端口表（B4）：显式 `config.ports` 数组优先（显式空数组保留 0 端口），
 * 否则回落到 `@calcite/contract` 权威原语默认端口表，与前端的
 * `flow-graph.ts#defaultPortsForNode` 同构：
 * source → outputs [required]；sink → inputs [in]；judge → pass/reject/error；
 * gate → required/reject；其余 → inputs [in] / outputs [required, error]。
 */
function effectivePortsForNode(node: ResolvedNode): { inputs: PortDef[]; outputs: PortDef[] } {
  const defaults = defaultPortsForPrimitive(node.instance.primitive);
  const inputs = Array.isArray(node.config.ports?.inputs) ? node.config.ports.inputs : defaults.inputs;
  const outputs = Array.isArray(node.config.ports?.outputs) ? node.config.ports.outputs : defaults.outputs;
  return { inputs, outputs };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function push(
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

export function diagnoseGraphV2(
  rawTopology: GraphTopologyDef,
  prefabs: PrefabRegistryPort,
  opts: DiagnoseV2Options = {},
): GraphDiagnostic[] {
  const mode = opts.mode ?? "compile";
  const desugared = desugarWiringTopology(rawTopology, prefabs);
  const topology = desugared.topology;
  const out: GraphDiagnostic[] = [...desugared.diagnostics];
  const active = new Map<string, NodeInstanceDef>();
  for (const [uid, node] of Object.entries(topology.nodes)) {
    if (node.lifecycle === "active") active.set(uid, node);
  }

  // ── 预处理：解析每个 active 节点的最终配置；失败记 E09 并跳过语义检查 ──
  const resolved = new Map<string, ResolvedNode>();
  for (const uid of [...active.keys()].sort(compare)) {
    const instance = active.get(uid)!;
    try {
      const config = prefabs.resolveInstance(instance);
      resolved.set(uid, { instance, config });
    } catch (err) {
      if (!(err instanceof PrefabError)) throw err;
      push(
        out,
        "E09_missing_prefab",
        "error",
        `节点 ${uid} 的预制件不可用：${err.message}`,
        { nodeId: uid },
      );
    }
  }

  const edges = Object.values(topology.edges).sort((a, b) => compare(a.id, b.id));
  const enabledEdges = edges.filter((edge) => edge.enabled === true);
  const inEdgesByNode = new Map<string, EdgeDefV2[]>();
  const outEdgesByNode = new Map<string, EdgeDefV2[]>();
  for (const edge of enabledEdges) {
    let outList = outEdgesByNode.get(edge.from);
    if (!outList) {
      outList = [];
      outEdgesByNode.set(edge.from, outList);
    }
    outList.push(edge);
    let inList = inEdgesByNode.get(edge.to);
    if (!inList) {
      inList = [];
      inEdgesByNode.set(edge.to, inList);
    }
    inList.push(edge);
  }
  const primitiveOf = (uid: string): string | undefined =>
    resolved.get(uid)?.instance.primitive ?? topology.nodes[uid]?.primitive;

  // ── E01 / E02：边端点合法性 ──
  for (const edge of enabledEdges) {
    if (edge.from === edge.to) {
      push(out, "E01_self_loop", "error", `边 ${edge.id} 自环`, { edgeId: edge.id });
    }
    if (!active.has(edge.from)) {
      push(
        out,
        "E02_unknown_node",
        "error",
        `边 ${edge.id} 的起点节点不存在或已归档：${edge.from}`,
        { edgeId: edge.id },
      );
    }
    if (!active.has(edge.to)) {
      push(
        out,
        "E02_unknown_node",
        "error",
        `边 ${edge.id} 的终点节点不存在或已归档：${edge.to}`,
        { edgeId: edge.id },
      );
    }
  }

  // ── E03：required 边成环死锁（reject/error 不参与） ──
  detectRequiredCycles(active, enabledEdges, out);

  // ── E04 / E05：reject 边语义 ──
  for (const edge of enabledEdges) {
    if (edge.kind !== "reject") continue;
    const fromPrimitive = primitiveOf(edge.from);
    if (
      active.has(edge.from) &&
      fromPrimitive !== "judge" &&
      fromPrimitive !== "script" &&
      fromPrimitive !== "gate"
    ) {
      push(
        out,
        "E04_reject_invalid_source",
        "error",
        `reject 边 ${edge.id} 的起点必须是 judge / script / gate，实际是 ${String(fromPrimitive)}`,
        { edgeId: edge.id },
      );
    }
    const toPrimitive = primitiveOf(edge.to);
    if (active.has(edge.to) && toPrimitive === "sink") {
      push(
        out,
        "E05_reject_to_boundary",
        "error",
        `reject 边 ${edge.id} 不得指向 sink 边界节点`,
        { edgeId: edge.id },
      );
    }
    // 主动 source 是外部输入边界，禁止被回流；被动 source（active === false）兼容旧图重述目标。
    if (active.has(edge.to) && toPrimitive === "source") {
      const targetConfig = resolved.get(edge.to)?.config;
      const isActiveSource = targetConfig === undefined || targetConfig.source?.active !== false;
      if (isActiveSource) {
        push(
          out,
          "E05_reject_to_boundary",
          "error",
          `reject 边 ${edge.id} 不得指向主动 source（${edge.to}）；被动 source 需显式 source.active=false`,
          { edgeId: edge.id },
        );
      }
    }
  }

  // ── E06 / E07：边界节点方向性 ──
  for (const uid of [...resolved.keys()].sort(compare)) {
    const node = resolved.get(uid)!;
    if (node.instance.primitive === "source" && node.config.source?.active === true) {
      const hasInput = (inEdgesByNode.get(uid) ?? []).some(
        (edge) => edge.kind !== "reject" && edge.kind !== "return",
      );
      if (hasInput) {
        push(
          out,
          "E06_active_source_has_input",
          "error",
          `主动输入源 ${uid} 不得有启用的非回流入边`,
          { nodeId: uid },
        );
      }
    }
    if (node.instance.primitive === "sink") {
      const hasDataOut = (outEdgesByNode.get(uid) ?? []).some((edge) => edge.kind !== "error");
      if (hasDataOut) {
        push(
          out,
          "E07_data_from_sink",
          "error",
          `输出节点 ${uid} 不得有非 error 出边`,
          { nodeId: uid },
        );
      }
    }
  }

  // ── E_SPECIALIST_DUPLICATE：同图内按 appId 独一的应用专员服务节点约束（模式 4）──
  const specialistsByAppId = new Map<string, string[]>();
  for (const uid of [...resolved.keys()].sort(compare)) {
    const appId = resolved.get(uid)!.config.appSpecialist?.appId?.trim().toLowerCase();
    if (!appId) continue;
    const list = specialistsByAppId.get(appId) ?? [];
    list.push(uid);
    specialistsByAppId.set(appId, list);
  }
  for (const [appId, uids] of specialistsByAppId.entries()) {
    if (uids.length <= 1) continue;
    for (const dupUid of uids.slice(1)) {
      push(
        out,
        "E_SPECIALIST_DUPLICATE",
        "error",
        `应用专员「${appId}」在当前图内必须独一，检测到 ${uids.length} 个重复节点（${uids.join(", ")}）；请保留 1 个服务节点并将多路任务接入同一专员`,
        { nodeId: dupUid },
      );
    }
  }

  // ── E08：judge 无输入 ──
  // edit 模式降级为 warning：允许用户先放 judge 再连入边；compile/运行前仍严格 error。
  for (const uid of [...resolved.keys()].sort(compare)) {
    if (resolved.get(uid)!.instance.primitive !== "judge") continue;
    const hasIn = (inEdgesByNode.get(uid)?.length ?? 0) > 0;
    if (!hasIn) {
      push(
        out,
        "E08_judge_no_input",
        mode === "edit" ? "warning" : "error",
        `裁判节点 ${uid} 没有启用的入边${mode === "edit" ? "（编辑期警告：请先连接入边；运行前仍会阻断）" : ""}`,
        { nodeId: uid },
      );
    }
  }

  // ── E10：conditional 边路由声明（严格：起点 judge/script/gate + route 非空） ──
  for (const edge of enabledEdges) {
    if (edge.kind !== "conditional") continue;
    if (edge.conditionRoute === undefined || edge.conditionRoute.length === 0) {
      push(
        out,
        "E10_conditional_missing_route",
        "error",
        `conditional 边 ${edge.id} 未声明 conditionRoute`,
        { edgeId: edge.id },
      );
      continue;
    }
    const fromPrimitive = primitiveOf(edge.from);
    const fromSingleTurnWorker =
      fromPrimitive === "worker" && resolved.get(edge.from)?.config.stepMode === "single_turn";
    if (!["judge", "script", "gate"].includes(String(fromPrimitive)) && !fromSingleTurnWorker) {
      push(
        out,
        "E10_conditional_missing_route",
        "error",
        `conditional 边 ${edge.id} 的起点必须是 judge/script/gate（或 single_turn 单步大脑 worker），实际是 ${String(fromPrimitive)}`,
        { edgeId: edge.id },
      );
      continue;
    }
    if (edge.conditionRoute !== "*") {
      const fromContract = resolved.get(edge.from)?.config.outputContract;
      const declaredRoutes = fromContract?.routes;
      if (declaredRoutes && declaredRoutes.length > 0 && !declaredRoutes.includes(edge.conditionRoute)) {
        push(
          out,
          "W05_conditional_route_mismatch",
          "warning",
          `conditional 边 ${edge.id} 的 conditionRoute "${edge.conditionRoute}" 不在源节点 ${edge.from} 声明的 routes (${declaredRoutes.join(", ")}) 中，运行时可能无法命中该分支`,
          { nodeId: edge.from, edgeId: edge.id },
        );
      }
    }
  }
  // P1-04：mode === "route" 却没有 routes 白名单 → 运行期 routes.includes() 必炸，编译期拦截。
  for (const uid of [...resolved.keys()].sort(compare)) {
    const contract = resolved.get(uid)!.config.outputContract;
    if (contract.mode !== "route") continue;
    if (contract.routes === undefined || contract.routes.length === 0) {
      push(
        out,
        "E10_conditional_missing_route",
        "error",
        `节点 ${uid} 的 outputContract.mode="route" 但 routes 缺失或为空`,
        { nodeId: uid },
      );
    }
  }

  // ── E11：XOR 条件分支合流死锁风险 ──
  detectXorDeadlock(topology, resolved, enabledEdges, out);

  // ── E12：子图嵌套环 ──
  detectSubgraphCycles(topology, resolved, out, opts.loadSubgraph);

  // ── E13：未声明的黑板键 ──
  for (const uid of [...resolved.keys()].sort(compare)) {
    const config = resolved.get(uid)!.config;
    const keys = [...new Set([...config.blackboardReads, ...config.blackboardWrites])].sort(compare);
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(topology.blackboard, key)) {
        push(
          out,
          "E13_unknown_blackboard_key",
          "error",
          `节点 ${uid} 订阅了未声明的黑板键 '${key}'`,
          { nodeId: uid },
        );
      }
    }
  }

  // ── W20-6：黑板键归属冲突（同一键被多个 active 节点声明可写） ──
  // 归属不清会导致运行期互相覆盖/越权往返，保存前前置发现。
  const writersByKey = new Map<string, string[]>();
  for (const uid of [...resolved.keys()].sort(compare)) {
    const config = resolved.get(uid)!.config;
    for (const key of config.blackboardWrites ?? []) {
      const writers = writersByKey.get(key) ?? [];
      writers.push(uid);
      writersByKey.set(key, writers);
    }
  }
  for (const [key, writers] of [...writersByKey.entries()].sort((a, b) => compare(a[0], b[0]))) {
    if (writers.length > 1) {
      push(
        out,
        "blackboard_key_conflict",
        "warning",
        `黑板键 '${key}' 有多个写者：${writers.join(", ")}（共享追加语义允许；若不是有意共享请收敛为唯一写者）`,
        { nodeId: writers[0]! },
      );
    }
  }

  // ── W07：reject 跨多跳（不阻断；运行时按 rejectResetSubgraph 重置中间节点） ──
  const resetSubgraph = computeRejectResetSubgraph(topology);
  for (const edge of enabledEdges) {
    if (edge.kind !== "reject") continue;
    if (!active.has(edge.from) || !active.has(edge.to)) continue;
    if (isDirectRejectUpstream(edge, enabledEdges)) continue;
    const middle = resetSubgraph[edge.id] ?? [];
    push(
      out,
      "W07_reject_not_direct_upstream",
      "warning",
      `reject 边 ${edge.id} 的目标 ${edge.to} 不是 ${edge.from} 的直接上游` +
        (middle.length > 0
          ? `；运行时需一并重置中间节点：${middle.join(", ")}`
          : "（无可重置中间节点，请检查回流路径是否断裂）"),
      { edgeId: edge.id },
    );
  }

  // ── Warning W01 / W02 / W03 / W04 / W05 / W06 + fanout + rule_router regex + template vars ──
  for (const uid of [...resolved.keys()].sort(compare)) {
    const { instance, config } = resolved.get(uid)!;
    const ins = inEdgesByNode.get(uid) ?? [];
    const outs = outEdgesByNode.get(uid) ?? [];

    if (ins.length === 0 && outs.length === 0) {
      push(out, "W01_isolated_node", "warning", `节点 ${uid} 既无入边也无出边`, {
        nodeId: uid,
      });
    }
    if (
      ins.length > 0 &&
      outs.length === 0 &&
      instance.primitive !== "sink" &&
      !isPersistentServiceEndpoint({ instance, config })
    ) {
      push(out, "W02_dead_end", "warning", `节点 ${uid} 有入无出（且非 sink）`, {
        nodeId: uid,
      });
    }
    const acceptance = config.outputContract.acceptance;
    if (
      acceptance !== undefined &&
      acceptance.length > 0 &&
      instance.primitive !== "judge"
    ) {
      push(
        out,
        "W03_acceptance_on_non_judge",
        "warning",
        `非裁判节点 ${uid} 声明了 acceptance（不会被逐字核验）`,
        { nodeId: uid },
      );
    }
    if (instance.primitive === "judge" && acceptance !== undefined && acceptance.length === 0) {
      push(out, "W04_empty_acceptance_array", "warning", `裁判节点 ${uid} 的 acceptance 为空数组`, {
        nodeId: uid,
      });
    }
    if (instance.prefabId !== undefined && instance.syncedPrefabVersion !== undefined) {
      const prefab = prefabs.get(instance.prefabId);
      if (prefab !== undefined && instance.syncedPrefabVersion < prefab.version) {
        push(
          out,
          "W05_prefab_outdated",
          "warning",
          `节点 ${uid} 同步的预制件版本 v${instance.syncedPrefabVersion} 落后于 v${prefab.version}`,
          { nodeId: uid },
        );
      }
    }
    if (
      instance.execMode === "bypass" &&
      instance.primitive === "judge" &&
      outs.some((edge) => edge.kind === "reject" || edge.kind === "conditional")
    ) {
      push(
        out,
        "W06_bypass_type_mismatch",
        "warning",
        `裁判节点 ${uid} 处于 bypass：结构化 verdict/route 不会产生，其 reject/conditional 出边本轮不会按预期工作`,
        { nodeId: uid },
      );
    }
    if (config.fanout !== undefined && config.fanout !== null) {
      const workerPrefabId =
        typeof config.fanout.workerPrefabId === "string" ? config.fanout.workerPrefabId.trim() : "";
      if (!workerPrefabId) {
        push(
          out,
          "fanout_not_implemented_v2",
          "warning",
          `节点 ${uid} 声明了 config.fanout 但缺少有效的 workerPrefabId，运行时将回退为单节点执行`,
          { nodeId: uid },
        );
      } else if (!prefabs.get(workerPrefabId)) {
        push(
          out,
          "fanout_unknown_worker_prefab",
          "warning",
          `节点 ${uid} 的 config.fanout.workerPrefabId '${workerPrefabId}' 未在预制件注册表中找到`,
          { nodeId: uid },
        );
      }
    }
    if (
      config.script?.systemOp === "rule_router" &&
      String(config.script.systemParams?.mode ?? "") === "regex"
    ) {
      const rawPattern = String(config.script.systemParams?.pattern ?? "");
      if (rawPattern.length > 0) {
        try {
          // eslint-disable-next-line no-new
          new RegExp(rawPattern, "i");
        } catch (err) {
          push(
            out,
            "E_invalid_rule_router_regex",
            "error",
            `规则路由节点 ${uid} 的正则表达式语法无效（${rawPattern}）：${err instanceof Error ? err.message : String(err)}`,
            { nodeId: uid },
          );
        }
      }
    }
    const sevCompile = mode === "edit" ? "warning" : "error";
    if (
      instance.primitive === "subgraph" &&
      config.subgraph?.mode === "chamber" &&
      !config.subgraph.inlineGraph &&
      !config.subgraph.targetGraphId?.trim()
    ) {
      push(
        out,
        "W_chamber_inline_graph_missing",
        "warning",
        `室节点 ${uid} 尚未初始化内部子图（inlineGraph 缺失），运行前请先通过 createEmptyChamber 或画布进入室节点配置`,
        { nodeId: uid },
      );
    }
    if (config.mcpToolNode?.enabled === true) {
      if (!config.mcpToolNode.serverId?.trim() || !config.mcpToolNode.toolName?.trim()) {
        push(
          out,
          "E_mcp_tool_node_invalid_config",
          sevCompile,
          `MCP 工具节点 ${uid} 缺少 serverId 或 toolName，请在检查器中绑定 MCP 服务与目标工具`,
          { nodeId: uid },
        );
      }
    }
    if (config.knowledge?.storeKind === "cabinet" && !config.knowledge.cabinetId?.trim()) {
      push(
        out,
        "W_knowledge_cabinet_missing",
        "warning",
        `文件柜节点 ${uid} 尚未绑定 cabinetId，请在检查器中选择目标文件柜（运行时将 fail-closed 拦截）`,
        { nodeId: uid },
      );
    }
    if (config.externalAgent?.enabled === true && !config.externalAgent.command?.trim()) {
      push(
        out,
        "E_external_agent_invalid_config",
        sevCompile,
        `外置 CLI Agent 节点 ${uid} 缺少执行命令（externalAgent.command）`,
        { nodeId: uid },
      );
    }
    diagnoseTemplatePlaceholdersInNode(uid, config, topology, active, resolved, out);
  }

  // ── W_port_unresolved：显式 fromPort / toPort 必须存在于节点有效端口表（含 param:<key> 参数槽与 boundary 默认口） ──
  for (const edge of enabledEdges) {
    const fromPortId = edge.fromPort?.trim();
    const toPortId = edge.toPort?.trim();
    if (!fromPortId && !toPortId) continue;
    const fromNode = resolved.get(edge.from);
    const toNode = resolved.get(edge.to);
    if (!fromNode || !toNode) continue;
    const unresolved: string[] = [];
    if (fromPortId) {
      const { outputs } = effectivePortsForNode(fromNode);
      if (!outputs.some((port) => port.id === fromPortId)) {
        unresolved.push(
          `${edge.from}.${fromPortId} 不在有效输出口 [${outputs.map((port) => port.id).join(", ") || "无"}] 中`,
        );
      }
    }
    if (toPortId) {
      if (toPortId.startsWith("param:")) {
        const paramKey = toPortId.slice("param:".length).trim();
        const declaredControls = toNode.config.exposedControls ?? [];
        const hasControl =
          paramKey.length > 0 && declaredControls.some((ctrl) => ctrl?.key === paramKey);
        const hasParamValue =
          paramKey.length > 0 &&
          toNode.config.paramValues !== undefined &&
          Object.prototype.hasOwnProperty.call(toNode.config.paramValues, paramKey);
        if (!hasControl && !hasParamValue) {
          unresolved.push(
            `${edge.to}.${toPortId} 引用了未声明的参数槽位 '${paramKey}'（可用 exposedControls：[${declaredControls.map((c) => c.key).join(", ") || "无"}]）`,
          );
        }
      } else {
        const { inputs } = effectivePortsForNode(toNode);
        if (!inputs.some((port) => port.id === toPortId)) {
          unresolved.push(
            `${edge.to}.${toPortId} 不在有效输入口 [${inputs.map((port) => port.id).join(", ") || "无"}] 中`,
          );
        }
      }
    }
    if (unresolved.length === 0) continue;
    push(
      out,
      "W_port_unresolved",
      "warning",
      `边 ${edge.id} 引用未解析端口：${unresolved.join("；")}；画布将回落到真实端口渲染，请改用有效端口 ID 以表达精确连线语义`,
      { nodeId: edge.to, edgeId: edge.id },
    );
  }

  // ── 边级 transform.template 未解析 {{...}} 引用校验 ──
  for (const edge of enabledEdges) {
    const tpl = edge.transform?.template;
    if (typeof tpl === "string" && tpl.includes("{{")) {
      diagnoseTemplateString(tpl, {
        ownerNodeUid: edge.to,
        edgeId: edge.id,
        fieldLabel: `edge(${edge.id}).transform.template`,
        topology,
        active,
        resolved,
        localKeys: new Set(),
        out,
      });
    }
  }

  // ── W06_port_type_mismatch：显式具名端口跨模态不兼容警告（非阻断） ──
  for (const edge of enabledEdges) {
    const fromPortId = edge.fromPort?.trim();
    const toPortId = edge.toPort?.trim();
    if (!fromPortId || !toPortId) continue;
    const fromNode = resolved.get(edge.from);
    const toNode = resolved.get(edge.to);
    if (!fromNode || !toNode) continue;
    const toPortDef = effectivePortsForNode(toNode).inputs.find((p) => p.id === toPortId);
    if (!toPortDef) continue;
    const fromPortDef = effectivePortsForNode(fromNode).outputs.find((p) => p.id === fromPortId);
    const sourceType = fromPortDef
      ? fromPortDef.dataType
      : inferOutputDataType(fromNode.instance, fromNode.config, fromPortId);
    const compat = checkPortCompatibility(sourceType, toPortDef.dataType, toPortDef.bundleMode);
    if (compat.level === "incompatible") {
      push(
        out,
        "W06_port_type_mismatch",
        "warning",
        `边 ${edge.id} 端口类型不兼容：${edge.from}.${fromPortId} (${sourceType}) → ${edge.to}.${toPortId} (${toPortDef.dataType})${compat.reason ? `（${compat.reason}）` : ""}`,
        { nodeId: edge.to, edgeId: edge.id },
      );
    }
  }

  // ── W29：持久图、return 回环与三类应用节点配置/拓扑健全度检测 ──
  diagnoseWave29Rules({
    topology,
    active,
    resolved,
    enabledEdges,
    mode,
    out,
  });

  // ── 递归诊断嵌套室节点（chamber inlineGraph），消除内联子图编译盲区 ──
  const visitedInline = opts._visitedInlineGraphs ?? new Set<GraphTopologyDef>([rawTopology]);
  const chamberPath = opts._chamberPath ?? [];
  if (chamberPath.length < MAX_CHAMBER_DIAG_DEPTH) {
    for (const uid of [...resolved.keys()].sort(compare)) {
      const { instance, config } = resolved.get(uid)!;
      if (instance.primitive !== "subgraph") continue;
      if (config.subgraph?.mode !== "chamber") continue;
      const inlineGraph = config.subgraph.inlineGraph;
      if (!inlineGraph || typeof inlineGraph !== "object" || visitedInline.has(inlineGraph)) continue;
      const nextVisited = new Set(visitedInline);
      nextVisited.add(inlineGraph);
      const nextPath = [...chamberPath, uid];
      const innerDiags = diagnoseGraphV2(inlineGraph, prefabs, {
        ...opts,
        _visitedInlineGraphs: nextVisited,
        _chamberPath: nextPath,
      });
      const prefixLabel = nextPath.join("/");
      for (const d of innerDiags) {
        if (
          d.severity === "warning" &&
          (d.code === "W01_isolated_node" || d.code === "W02_dead_end") &&
          d.nodeId !== undefined &&
          CHAMBER_BUS_UIDS.has(d.nodeId)
        ) {
          continue;
        }
        const scopedNodeId = d.nodeId ? `${uid}/${d.nodeId}` : uid;
        push(out, d.code, d.severity, `[室 ${prefixLabel}] ${d.message}`, {
          nodeId: scopedNodeId,
          ...(d.edgeId !== undefined ? { edgeId: `${uid}/${d.edgeId}` } : {}),
        });
      }
    }
  }

  return sortDiagnostics(out);
}

function diagnoseTemplateString(
  rawText: string,
  ctx: {
    ownerNodeUid: string;
    edgeId?: string;
    fieldLabel: string;
    topology: GraphTopologyDef;
    active: ReadonlyMap<string, NodeInstanceDef>;
    resolved: ReadonlyMap<string, ResolvedNode>;
    localKeys: ReadonlySet<string>;
    out: GraphDiagnostic[];
  },
): void {
  if (!rawText.includes("{{")) return;
  const seen = new Set<string>();
  const re = /\{\{\s*([a-zA-Z0-9_.$:-]+)\s*\}\}/g;
  for (const match of rawText.matchAll(re)) {
    const expr = match[1]?.trim();
    if (!expr || seen.has(expr)) continue;
    seen.add(expr);
    if (ctx.localKeys.has(expr)) continue;

    // 1) {{blackboard.<key>}} / {{$blackboard.<key>}}
    if (expr.startsWith("blackboard.") || expr.startsWith("$blackboard.")) {
      const rest = expr.startsWith("$") ? expr.slice("$blackboard.".length) : expr.slice("blackboard.".length);
      const bbKey = rest.split(".")[0]?.trim() ?? "";
      if (bbKey && !Object.prototype.hasOwnProperty.call(ctx.topology.blackboard, bbKey)) {
        push(
          ctx.out,
          "W_unresolved_template_var",
          "warning",
          `${ctx.fieldLabel} 引用了未声明的黑板变量 '{{${expr}}}'（黑板缺少键 '${bbKey}'）`,
          { nodeId: ctx.ownerNodeUid, ...(ctx.edgeId ? { edgeId: ctx.edgeId } : {}) },
        );
      }
      continue;
    }

    // 2) {{<nodeUid>.<portOrOutput>}} 点分节点输出引用
    const dotIdx = expr.indexOf(".");
    if (dotIdx > 0 && dotIdx < expr.length - 1) {
      const lhs = expr.slice(0, dotIdx);
      const rhs = expr.slice(dotIdx + 1).split(".")[0] ?? "";
      if (RESERVED_TEMPLATE_ROOTS.has(lhs) || ctx.localKeys.has(lhs)) continue;
      if (ctx.active.has(lhs)) {
        const targetResolved = ctx.resolved.get(lhs);
        if (targetResolved && rhs && !NODE_REF_OUTPUT_PROPS.has(rhs)) {
          const { outputs } = effectivePortsForNode(targetResolved);
          if (!outputs.some((p) => p.id === rhs)) {
            push(
              ctx.out,
              "W_unresolved_template_var",
              "warning",
              `${ctx.fieldLabel} 中的 '{{${expr}}}' 引用了节点 ${lhs} 不存在的输出口 '${rhs}'`,
              { nodeId: ctx.ownerNodeUid, ...(ctx.edgeId ? { edgeId: ctx.edgeId } : {}) },
            );
          }
        }
      } else if (NODE_REF_OUTPUT_PROPS.has(rhs)) {
        push(
          ctx.out,
          "W_unresolved_template_var",
          "warning",
          `${ctx.fieldLabel} 中的 '{{${expr}}}' 引用了不存在或已归档的节点 '${lhs}'`,
          { nodeId: ctx.ownerNodeUid, ...(ctx.edgeId ? { edgeId: ctx.edgeId } : {}) },
        );
      }
    }
  }
}

function diagnoseTemplatePlaceholdersInNode(
  uid: string,
  config: NodeConfig,
  topology: GraphTopologyDef,
  active: ReadonlyMap<string, NodeInstanceDef>,
  resolved: ReadonlyMap<string, ResolvedNode>,
  out: GraphDiagnostic[],
): void {
  const localKeys = new Set<string>();
  for (const ctrl of config.exposedControls ?? []) {
    if (ctrl?.key) localKeys.add(ctrl.key);
  }
  for (const k of Object.keys(config.paramValues ?? {})) localKeys.add(k);

  const fields: Array<[string, string | undefined]> = [
    [`节点 ${uid} persona`, config.persona],
    [`节点 ${uid} mediaGen.prompt`, config.mediaGen?.prompt],
    [`节点 ${uid} script.code`, config.script?.code],
    [`节点 ${uid} script.command`, config.script?.command],
    [`节点 ${uid} gate.promptTemplate`, config.gate?.promptTemplate],
  ];
  for (const [fieldLabel, val] of fields) {
    if (typeof val === "string" && val.includes("{{")) {
      diagnoseTemplateString(val, {
        ownerNodeUid: uid,
        fieldLabel,
        topology,
        active,
        resolved,
        localKeys,
        out,
      });
    }
  }
}

function sortDiagnostics(diags: GraphDiagnostic[]): GraphDiagnostic[] {
  const rank = (d: GraphDiagnostic): number => (d.severity === "error" ? 0 : 1);
  return diags.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      compare(a.code, b.code) ||
      compare(a.nodeId ?? "", b.nodeId ?? "") ||
      compare(a.edgeId ?? "", b.edgeId ?? ""),
  );
}

function detectRequiredCycles(
  active: Map<string, NodeInstanceDef>,
  enabledEdges: EdgeDefV2[],
  out: GraphDiagnostic[],
): void {
  const adjacency = new Map<string, string[]>();
  for (const edge of enabledEdges) {
    if (edge.kind !== "required") continue;
    if (!active.has(edge.from) || !active.has(edge.to)) continue;
    if (active.get(edge.from)!.execMode === "mute" || active.get(edge.to)!.execMode === "mute") {
      continue;
    }
    let list = adjacency.get(edge.from);
    if (!list) {
      list = [];
      adjacency.set(edge.from, list);
    }
    list.push(edge.to);
  }
  for (const list of adjacency.values()) list.sort(compare);

  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const reported = new Set<string>();

  const visit = (node: string): void => {
    state.set(node, 1);
    stack.push(node);
    for (const next of adjacency.get(node) ?? []) {
      const s = state.get(next) ?? 0;
      if (s === 1) {
        const idx = stack.indexOf(next);
        const cycle = [...stack.slice(idx), next];
        const key = [...new Set(cycle)].sort(compare).join(">");
        if (!reported.has(key)) {
          reported.add(key);
          push(
            out,
            "E03_required_cycle",
            "error",
            `required 边成环（死锁）：${cycle.join(" → ")}`,
            { nodeId: cycle[0] },
          );
        }
      } else if (s === 0) {
        visit(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  };

  for (const uid of [...active.keys()].sort(compare)) {
    if ((state.get(uid) ?? 0) === 0) visit(uid);
  }
}

function detectXorDeadlock(
  _topology: GraphTopologyDef,
  resolved: Map<string, ResolvedNode>,
  enabledEdges: EdgeDefV2[],
  out: GraphDiagnostic[],
): void {
  const activeIds = new Set(resolved.keys());
  const adjacency = new Map<string, string[]>();
  const requiredInByTarget = new Map<string, EdgeDefV2[]>();
  const condRoutesBySplitter = new Map<string, Map<string, string[]>>();

  for (const edge of enabledEdges) {
    if (!activeIds.has(edge.from) || !activeIds.has(edge.to)) continue;
    if (edge.kind === "required" || edge.kind === "conditional") {
      let adjList = adjacency.get(edge.from);
      if (!adjList) {
        adjList = [];
        adjacency.set(edge.from, adjList);
      }
      adjList.push(edge.to);
    }
    if (edge.kind === "required") {
      let reqList = requiredInByTarget.get(edge.to);
      if (!reqList) {
        reqList = [];
        requiredInByTarget.set(edge.to, reqList);
      }
      reqList.push(edge);
    } else if (edge.kind === "conditional" && edge.conditionRoute !== undefined && edge.conditionRoute !== "*") {
      let routeMap = condRoutesBySplitter.get(edge.from);
      if (!routeMap) {
        routeMap = new Map();
        condRoutesBySplitter.set(edge.from, routeMap);
      }
      let targets = routeMap.get(edge.conditionRoute);
      if (!targets) {
        targets = [];
        routeMap.set(edge.conditionRoute, targets);
      }
      targets.push(edge.to);
    }
  }
  for (const list of adjacency.values()) list.sort(compare);

  // 单源可达集记忆化，避免每个 splitter × route 重复全图 BFS
  const singleReachCache = new Map<string, Set<string>>();
  const reachOne = (start: string): Set<string> => {
    const cached = singleReachCache.get(start);
    if (cached) return cached;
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
    singleReachCache.set(start, seen);
    return seen;
  };

  const reachFrom = (targets: string[]): Set<string> => {
    if (targets.length === 1 && activeIds.has(targets[0]!)) return reachOne(targets[0]!);
    const merged = new Set<string>();
    for (const t of targets) {
      if (!activeIds.has(t)) continue;
      for (const u of reachOne(t)) merged.add(u);
    }
    return merged;
  };

  const splitters = [...condRoutesBySplitter.keys()]
    .filter((uid) => {
      const primitive = resolved.get(uid)?.instance.primitive;
      return primitive === "judge" || primitive === "script" || primitive === "gate";
    })
    .sort(compare);

  // 仅检查 joinPolicy === "AND" 且至少有 2 条 required 入边的汇合候选节点
  const andTargets = [...resolved.keys()]
    .filter((uid) => resolved.get(uid)!.config.joinPolicy === "AND" && (requiredInByTarget.get(uid)?.length ?? 0) >= 2)
    .sort(compare);
  if (andTargets.length === 0 || splitters.length === 0) return;

  for (const splitter of splitters) {
    const routeTargets = condRoutesBySplitter.get(splitter)!;
    const routes = [...routeTargets.keys()].sort(compare);
    if (routes.length < 2) continue;

    const reach = new Map<string, Set<string>>();
    for (const route of routes) reach.set(route, reachFrom(routeTargets.get(route)!));

    for (const target of andTargets) {
      const incoming = requiredInByTarget.get(target)!;
      let hit = false;
      for (let i = 0; i < incoming.length && !hit; i++) {
        for (let j = i + 1; j < incoming.length && !hit; j++) {
          const u1 = incoming[i]!.from;
          const u2 = incoming[j]!.from;
          for (let a = 0; a < routes.length && !hit; a++) {
            for (let b = a + 1; b < routes.length && !hit; b++) {
              const r1 = reach.get(routes[a]!)!;
              const r2 = reach.get(routes[b]!)!;
              if (r1.has(u1) && !r2.has(u1) && r2.has(u2) && !r1.has(u2)) {
                push(
                  out,
                  "E11_xor_deadlock_risk",
                  "error",
                  `节点 ${target} 的 joinPolicy 为 AND，但两条 required 入边分别只来自排他分支（源头 ${splitter} 的路由 '${routes[a]}' / '${routes[b]}'）；应改为 XOR 或 conditional 汇聚`,
                  { nodeId: target },
                );
                hit = true;
              }
            }
          }
        }
      }
    }
  }
}

function detectSubgraphCycles(
  topology: GraphTopologyDef,
  resolved: Map<string, ResolvedNode>,
  out: GraphDiagnostic[],
  loadSubgraph: DiagnoseV2Options["loadSubgraph"],
): void {
  const visitGraph = (
    graph: GraphTopologyDef,
    ancestors: Set<string>,
    depth: number,
    resolvedInGraph: Map<string, ResolvedNode>,
  ): void => {
    const subgraphNodes = [...resolvedInGraph.keys()]
      .filter((uid) => resolvedInGraph.get(uid)!.instance.primitive === "subgraph")
      .sort(compare);
    for (const uid of subgraphNodes) {
      const target = resolvedInGraph.get(uid)!.config.subgraph?.targetGraphId;
      if (target === undefined || target.length === 0) continue;
      if (ancestors.has(target)) {
        push(
          out,
          "E12_subgraph_cycle",
          "error",
          `子图节点 ${uid} 递归引用了祖先产线 '${target}'（引用环）`,
          { nodeId: uid },
        );
        continue;
      }
      if (depth + 1 > MAX_SUBGRAPH_DEPTH) {
        push(
          out,
          "E12_subgraph_cycle",
          "error",
          `子图节点 ${uid} 嵌套深度超过上限 ${MAX_SUBGRAPH_DEPTH}`,
          { nodeId: uid },
        );
        continue;
      }
      const sub = loadSubgraph?.(target);
      if (sub === undefined) continue;
      const subResolved = resolveNodes(sub);
      visitGraph(sub, new Set([...ancestors, target]), depth + 1, subResolved);
    }
  };

  visitGraph(topology, new Set([topology.id]), 0, resolved);
}

function resolveNodes(graph: GraphTopologyDef): Map<string, ResolvedNode> {
  // E12 只沿子图节点递归；子图内部预制件解析失败已在它自己的 diagnose 中报告。
  const map = new Map<string, ResolvedNode>();
  for (const [uid, instance] of Object.entries(graph.nodes)) {
    if (instance.lifecycle !== "active") continue;
    map.set(uid, { instance, config: fallbackConfig(instance) });
  }
  return map;
}

function fallbackConfig(instance: NodeInstanceDef): NodeConfig {
  // 递归检测只需要 subgraph.targetGraphId 与 primitive，避免重复解析预制件。
  const cfg = {
    label: instance.overrides.label ?? instance.uid,
    persona: instance.overrides.persona ?? "",
    toolMode: "none",
    tools: [],
    references: [],
    outputContract: { mode: "text" },
    joinPolicy: "AND",
    retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
    blackboardReads: [],
    blackboardWrites: [],
    workspaceIsolation: "shared",
    snapshotBeforeRun: false,
    ...instance.overrides,
  } as NodeConfig;
  return cfg;
}
