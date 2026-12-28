/**
 * @calcite/copilot —— Phase 2 批量图感知、一步建图脚手架、场景配方与聚合运行诊断工具组。
 *
 * 目标：彻底消除 AI 助手“反复逐节点 inspect / 3 次重发 GraphOp[] / 7 步查运行”的 N+1 认知摩擦。
 * 全部注册在 ASSISTANT_EXTRA_TOOL_NAMES（不改动既有 COPILOT_TOOL_NAMES=4 / ASSISTANT_TOOL_NAMES=34 门禁）。
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  defaultPortsForPrimitive,
  resolveNodeClass,
  type CopilotProposal,
  type EdgeDefV2,
  type EdgeKind,
  type GraphDiagnostic,
  type GraphOp,
  type GraphTopologyDef,
  type NodeConfig,
  type NodeInstanceDef,
  type NodePrimitive,
} from "@calcite/contract";
import {
  diagnoseGraphV2,
  getChamberBusPinUsage,
  GraphEditor,
  isChamberBusUid,
  isChamberNode,
  normalizeRelayGroupKey,
} from "@calcite/graph";
import type { PrefabRegistry } from "@calcite/prefab";
import { buildRunDiagnosticsUiArtifact, type RunDiagnosticsUiInput } from "@calcite/openui";
import { SCENARIO_RECIPES } from "./scenario-recipes.ts";
import {
  errorResult,
  isValidGraphOps,
  READONLY_BLOCK_MESSAGE,
  textResult,
  unavailable,
  type AssistantPermissionTier,
  type AssistantToolDeps,
  type BuildCopilotToolsOptions,
} from "./tool-helpers.ts";

export interface EnrichedGraphDiagnostic extends GraphDiagnostic {
  fixHint?: string;
  validPorts?: {
    fromOutputs?: string[];
    toInputs?: string[];
    nodeInputs?: string[];
    nodeOutputs?: string[];
  };
  availableNodes?: string[];
  declaredBlackboardKeys?: string[];
}

function effectivePortIds(
  node: NodeInstanceDef,
  prefabs: PrefabRegistry,
): { inputs: string[]; outputs: string[]; config?: NodeConfig } {
  let config: NodeConfig | undefined;
  try {
    config = prefabs.resolveInstance(node);
  } catch {
    config = undefined;
  }
  const defaults = defaultPortsForPrimitive(node.primitive);
  const inputs = (Array.isArray(config?.ports?.inputs) ? config!.ports!.inputs : defaults.inputs).map((p) => p.id);
  const outputs = (Array.isArray(config?.ports?.outputs) ? config!.ports!.outputs : defaults.outputs).map((p) => p.id);
  return { inputs, outputs, ...(config ? { config } : {}) };
}

/** 为图诊断错误补充可直接执行的修复提示、可用端口或可用节点列表，减少盲猜重试。 */
export function enrichDiagnosticsWithHints(
  diagnostics: readonly GraphDiagnostic[],
  topology: GraphTopologyDef | undefined,
  prefabs: PrefabRegistry,
): EnrichedGraphDiagnostic[] {
  const activeUids = topology
    ? Object.values(topology.nodes ?? {})
        .filter((n) => n.lifecycle === "active")
        .map((n) => n.uid)
        .sort()
    : [];
  const bbKeys = topology ? Object.keys(topology.blackboard ?? {}).sort() : [];

  return diagnostics.map((diag): EnrichedGraphDiagnostic => {
    const out: EnrichedGraphDiagnostic = { ...diag };
    const edge = diag.edgeId && topology ? topology.edges?.[diag.edgeId] : undefined;
    const node = diag.nodeId && topology ? topology.nodes?.[diag.nodeId] : undefined;

    if (diag.code === "E02_unknown_node") {
      out.fixHint = "Use an existing active node UID or instantiate the missing node in the same batch.";
      if (activeUids.length > 0) out.availableNodes = activeUids.slice(0, 24);
    } else if (diag.code === "E08_judge_no_input") {
      out.fixHint = "Connect at least one enabled inbound edge to this judge node.";
    } else if (diag.code === "E09_missing_prefab") {
      out.fixHint = "Call list_prefabs({ query, compact: true }) to pick an existing prefabId.";
    } else if (diag.code === "E10_conditional_missing_route" || diag.code === "W05_conditional_route_mismatch") {
      const srcUid = edge?.from ?? diag.nodeId;
      const srcNode = srcUid && topology ? topology.nodes?.[srcUid] : undefined;
      if (srcNode) {
        const { outputs, config } = effectivePortIds(srcNode, prefabs);
        const routes = config?.outputContract?.routes;
        out.validPorts = { fromOutputs: outputs };
        out.fixHint =
          routes && routes.length > 0
            ? `Set edge.conditionRoute to one of [${routes.join(", ")}] (and matching fromPort if applicable).`
            : `Set edge.conditionRoute (e.g. 'tool_calls'|'final' for agent-llm-step or declared route). Source outputs: [${outputs.join(", ")}].`;
      } else {
        out.fixHint = "Conditional edges require non-empty conditionRoute from judge/script/gate/single_turn worker.";
      }
    } else if (diag.code === "E13_unknown_blackboard_key") {
      out.fixHint = "Declare this blackboard key first with upsert_blackboard_slot (or blackboard[] in build_graph_patch).";
      if (bbKeys.length > 0) out.declaredBlackboardKeys = bbKeys;
    } else if (diag.code === "E14_return_invalid_source" || diag.code === "E16_return_guard_and_agent") {
      out.fixHint =
        "return edges must originate from script/gate (e.g. builtin:tool-node or builtin:loop-goback) with maxIterations >= 1. For LLM ReAct loops pair builtin:agent-llm-step (single_turn) <-> builtin:tool-node.";
    } else if (diag.code === "E15_return_invalid_target") {
      out.fixHint = "return edge target must be a forward ancestor of the source (not sink or active source).";
    } else if (diag.code === "op_invalid") {
      out.fixHint = "Every GraphOp needs top-level 'op' (never type/action/name), or use build_graph_patch shorthand.";
    } else if (/port/i.test(diag.code) || /端口/.test(diag.message)) {
      if (edge && topology) {
        const fromNode = topology.nodes?.[edge.from];
        const toNode = topology.nodes?.[edge.to];
        const validPorts: NonNullable<EnrichedGraphDiagnostic["validPorts"]> = {};
        if (fromNode) validPorts.fromOutputs = effectivePortIds(fromNode, prefabs).outputs;
        if (toNode) validPorts.toInputs = effectivePortIds(toNode, prefabs).inputs;
        out.validPorts = validPorts;
        out.fixHint = "Align edge.fromPort/toPort with validPorts listed above (or omit to use default port).";
      } else if (node) {
        const { inputs, outputs } = effectivePortIds(node, prefabs);
        out.validPorts = { nodeInputs: inputs, nodeOutputs: outputs };
      }
    }
    return out;
  });
}

function summarizeNodeConfigCompact(config: NodeConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (config.provider) out.provider = config.provider;
  if (config.model) out.model = config.model;
  if (config.toolMode) out.toolMode = config.toolMode;
  if (Array.isArray(config.tools) && config.tools.length > 0) out.tools = config.tools;
  if (config.outputContract && (config.outputContract.mode !== "text" || config.outputContract.routes?.length || config.outputContract.acceptance?.length)) {
    out.outputContract = config.outputContract;
  }
  if (config.stepMode) out.stepMode = config.stepMode;
  if (config.stateBinding) out.stateBinding = config.stateBinding;
  if (config.interrupt) out.interrupt = config.interrupt;
  if (config.toolNode) out.toolNode = config.toolNode;
  if (config.mediaGen) {
    out.mediaGen =
      typeof config.mediaGen.prompt === "string" && config.mediaGen.prompt.length > 260
        ? { ...config.mediaGen, prompt: `${config.mediaGen.prompt.slice(0, 260)}…` }
        : config.mediaGen;
  }
  if (config.videoCompose !== undefined) out.videoCompose = config.videoCompose;
  if (config.bundleOps) out.bundleOps = config.bundleOps;
  if (config.knowledge) {
    const entriesCount = Array.isArray(config.knowledge.entries) ? config.knowledge.entries.length : 0;
    const { entries: _omit, ...restKb } = config.knowledge;
    out.knowledge = { ...restKb, entriesCount };
  }
  if (config.knowledgeAccess) out.knowledgeAccess = config.knowledgeAccess;
  if (config.verifier) out.verifier = config.verifier;
  if (config.trigger) out.trigger = config.trigger;
  if (config.flowLoop) out.flowLoop = config.flowLoop;
  if (config.workTerminal) {
    out.workTerminal = {
      stepCount: config.workTerminal.steps?.length ?? 0,
      cwd: config.workTerminal.cwd,
      readiness: config.workTerminal.readiness,
      lastLongRunning: Boolean(config.workTerminal.steps?.at(-1)?.longRunning),
    };
  }
  if (config.workBrowser) out.workBrowser = config.workBrowser;
  if (config.gate) out.gate = config.gate;
  if (config.sink) out.sink = config.sink;
  if (config.wiring) out.wiring = config.wiring;
  if (config.subgraph) {
    out.subgraph = {
      mode: config.subgraph.mode,
      ...(config.subgraph.targetGraphId ? { targetGraphId: config.subgraph.targetGraphId } : {}),
      ...(config.subgraph.mapMode ? { mapMode: config.subgraph.mapMode } : {}),
    };
  }
  if (config.commander) out.commander = config.commander;
  if (config.authority) out.authority = config.authority;
  if (config.cliToolKits?.length) out.cliToolKits = config.cliToolKits;
  if (config.mcpServers?.length) out.mcpServers = config.mcpServers;
  if (config.cabinetMounts?.length) out.cabinetMounts = config.cabinetMounts;
  if (config.socketizedParams?.length) out.socketizedParams = config.socketizedParams;
  if (config.paramValues && Object.keys(config.paramValues).length > 0) out.paramValues = config.paramValues;
  if (config.blackboardReads?.length) out.blackboardReads = config.blackboardReads;
  if (config.blackboardWrites?.length) out.blackboardWrites = config.blackboardWrites;
  if (typeof config.persona === "string" && config.persona.trim().length > 0) {
    const clean = config.persona.replace(/\s+/g, " ").trim();
    out.personaExcerpt = clean.length > 140 ? `${clean.slice(0, 140)}…` : clean;
  }
  return out;
}

function compactChamberSummary(config: NodeConfig, prefabs: PrefabRegistry): Record<string, unknown> | undefined {
  const inlineGraph = config.subgraph?.inlineGraph;
  if (!inlineGraph) return undefined;
  const innerNodes = Object.values(inlineGraph.nodes ?? {})
    .filter((n) => !isChamberBusUid(n.uid))
    .map((n) => {
      let nodeClass = resolveNodeClass(n.primitive, n.overrides);
      try {
        nodeClass = resolveNodeClass(n.primitive, prefabs.resolveInstance(n));
      } catch {
        /* fallback */
      }
      return {
        uid: n.uid,
        label: typeof n.overrides?.label === "string" ? n.overrides.label : n.uid,
        primitive: n.primitive,
        nodeClass,
        ...(n.prefabId ? { prefabId: n.prefabId } : {}),
        execMode: n.execMode,
      };
    })
    .sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
  const innerEdges = Object.values(inlineGraph.edges ?? {})
    .map((e) => ({
      id: e.id,
      from: e.from,
      to: e.to,
      ...(e.fromPort ? { fromPort: e.fromPort } : {}),
      ...(e.toPort ? { toPort: e.toPort } : {}),
      kind: e.kind,
      ...(e.conditionRoute ? { conditionRoute: e.conditionRoute } : {}),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    innerNodeCount: innerNodes.length,
    innerEdgeCount: innerEdges.length,
    innerNodes,
    innerEdges,
    pinUsage: getChamberBusPinUsage(inlineGraph),
  };
}

function findPairedRelays(node: NodeInstanceDef, config: NodeConfig, topology: GraphTopologyDef, prefabs: PrefabRegistry): string[] | undefined {
  if (!config.wiring || (config.wiring.kind !== "relay_in" && config.wiring.kind !== "relay_out")) return undefined;
  const groupKey = normalizeRelayGroupKey(config.wiring);
  if (!groupKey) return [];
  const opposite = config.wiring.kind === "relay_in" ? "relay_out" : "relay_in";
  const out: string[] = [];
  for (const other of Object.values(topology.nodes ?? {})) {
    if (other.uid === node.uid || other.lifecycle !== "active") continue;
    let ow = other.overrides?.wiring;
    try {
      ow = prefabs.resolveInstance(other).wiring;
    } catch {
      /* fallback */
    }
    if (ow?.kind === opposite && normalizeRelayGroupKey(ow) === groupKey) out.push(other.uid);
  }
  return out.sort();
}

// ── connect 简写解析器 ──
const VALID_EDGE_KINDS = new Set<EdgeKind>(["required", "conditional", "optional", "reject", "error", "return"]);

function parseEndpoint(raw: string): { uid: string; port?: string } {
  const trimmed = raw.trim();
  const idx = trimmed.indexOf(":");
  if (idx <= 0) return { uid: trimmed };
  const uid = trimmed.slice(0, idx).trim();
  const port = trimmed.slice(idx + 1).trim();
  return port ? { uid, port } : { uid };
}

function parseConnectString(raw: string): Array<Omit<EdgeDefV2, "id">> {
  let line = raw.trim();
  let kind: EdgeKind = "required";
  let conditionRoute: string | undefined;
  let returnMaxIterations: number | undefined;
  const tagMatch = line.match(/\s*\[([^\]]+)\]\s*$/);
  if (tagMatch) {
    const tag = tagMatch[1]!.trim();
    line = line.slice(0, tagMatch.index).trim();
    if (tag.includes(":")) {
      const [rawKind, rawArg] = tag.split(":", 2).map((s) => s.trim());
      if (rawKind && VALID_EDGE_KINDS.has(rawKind as EdgeKind)) {
        kind = rawKind as EdgeKind;
        if (kind === "conditional" && rawArg) conditionRoute = rawArg;
        if (kind === "return" && rawArg && /^\d+$/.test(rawArg)) {
          returnMaxIterations = Math.max(1, Number(rawArg));
        }
      } else {
        throw new Error(`Invalid edge tag [${tag}] in "${raw}". Expected [required|conditional:<route>|optional|reject|error|return[:maxIter]].`);
      }
    } else if (VALID_EDGE_KINDS.has(tag as EdgeKind)) {
      kind = tag as EdgeKind;
    } else {
      throw new Error(`Invalid edge kind [${tag}] in "${raw}".`);
    }
  }

  const hops = line.split(/\s*->\s*/).filter(Boolean);
  if (hops.length < 2) {
    throw new Error(`Invalid connect shorthand "${raw}": expected "from[:port] -> to[:port] [kind]".`);
  }

  const edges: Array<Omit<EdgeDefV2, "id">> = [];
  for (let i = 0; i < hops.length - 1; i += 1) {
    const src = parseEndpoint(hops[i]!);
    const dst = parseEndpoint(hops[i + 1]!);
    if (!src.uid || !dst.uid) {
      throw new Error(`Invalid connect endpoint in "${raw}".`);
    }
    const edge: Omit<EdgeDefV2, "id"> = {
      from: src.uid,
      to: dst.uid,
      ...(src.port ? { fromPort: src.port } : {}),
      ...(dst.port ? { toPort: dst.port } : {}),
      kind,
      ...(conditionRoute ? { conditionRoute } : {}),
      enabled: true,
      ...(kind === "return"
        ? { returnPolicy: { resetMode: "warm" as const, maxIterations: returnMaxIterations ?? 8 } }
        : {}),
    };
    edges.push(edge);
  }
  return edges;
}

export function buildGraphBatchTools(
  deps: AssistantToolDeps,
  permissionTier: AssistantPermissionTier,
  prepareSubmitProposal?: NonNullable<BuildCopilotToolsOptions["prepareSubmitProposal"]>,
): ToolDefinition[] {
  const now = deps.now ?? (() => Date.now());
  let idCounter = 0;
  const nextId =
    deps.nextProposalId ??
    (() => `prop-${now().toString(36)}-${(idCounter++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`);

  const tools: ToolDefinition[] = [];

  // 1. inspect_graph — 单次批量读全图（拓扑 + 端口 + 去重配置 + 边 + 黑板 + 编译诊断与修复建议）
  tools.push(
    defineTool({
      name: "inspect_graph",
      label: "批量检查图谱快照",
      description:
        "Inspect the entire graph (or a subset of nodeUids) in ONE call: resolved ports, nodeClass, deduplicated config summary/full, edges, blackboard slots, and compile-mode diagnostics with fixHints. Prefer this over reading graph.json or calling inspect_node repeatedly.",
      parameters: Type.Object({
        graphId: Type.Optional(Type.String()),
        nodeUids: Type.Optional(Type.Array(Type.String())),
        includeConfig: Type.Optional(Type.Union([Type.Literal("none"), Type.Literal("summary"), Type.Literal("full")])),
        includeEdges: Type.Optional(Type.Boolean()),
        includeBlackboard: Type.Optional(Type.Boolean()),
        includeDiagnostics: Type.Optional(Type.Boolean()),
        includeChambers: Type.Optional(Type.Boolean()),
        mode: Type.Optional(Type.Union([Type.Literal("edit"), Type.Literal("compile")])),
      }),
      async execute(_id, params) {
        const targetGraphId = params.graphId?.trim() || deps.graphId;
        const topology = deps.store.loadTopology(targetGraphId);
        if (!topology) return errorResult(`产线不存在：${targetGraphId}`);

        const includeConfig = params.includeConfig ?? "summary";
        const includeEdges = params.includeEdges !== false;
        const includeBlackboard = params.includeBlackboard !== false;
        const includeDiagnostics = params.includeDiagnostics !== false;
        const includeChambers = params.includeChambers === true;
        const mode = params.mode ?? "compile";

        const filterSet =
          Array.isArray(params.nodeUids) && params.nodeUids.length > 0
            ? new Set(params.nodeUids.map((u) => u.trim()).filter(Boolean))
            : null;

        const allEdges = Object.values(topology.edges ?? {}).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const activeNodes = Object.values(topology.nodes ?? {})
          .filter((n) => n.lifecycle === "active")
          .sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
        const selectedNodes = filterSet ? activeNodes.filter((n) => filterSet.has(n.uid)) : activeNodes;
        const missingUids = filterSet
          ? [...filterSet].filter((u) => !topology.nodes?.[u] || topology.nodes[u]?.lifecycle !== "active")
          : [];

        const nodes = selectedNodes.map((node) => {
          const { inputs, outputs, config } = effectivePortIds(node, deps.prefabs);
          const mergedHint = config ?? node.overrides ?? {};
          const nodeClass = resolveNodeClass(node.primitive, mergedHint);
          const chamber = isChamberNode({
            primitive: node.primitive,
            ...(node.prefabId ? { prefabId: node.prefabId } : {}),
            overrides: mergedHint,
          });
          const chamberInnerCount = chamber
            ? Object.keys(mergedHint.subgraph?.inlineGraph?.nodes ?? {}).filter((u) => !isChamberBusUid(u)).length
            : undefined;
          const inEdges = allEdges
            .filter((e) => e.to === node.uid && e.enabled !== false)
            .map((e) => ({ id: e.id, from: e.from, ...(e.fromPort ? { fromPort: e.fromPort } : {}), ...(e.toPort ? { toPort: e.toPort } : {}), kind: e.kind, ...(e.conditionRoute ? { route: e.conditionRoute } : {}) }));
          const outEdges = allEdges
            .filter((e) => e.from === node.uid && e.enabled !== false)
            .map((e) => ({ id: e.id, to: e.to, ...(e.fromPort ? { fromPort: e.fromPort } : {}), ...(e.toPort ? { toPort: e.toPort } : {}), kind: e.kind, ...(e.conditionRoute ? { route: e.conditionRoute } : {}) }));

          const entry: Record<string, unknown> = {
            uid: node.uid,
            label: typeof mergedHint.label === "string" ? mergedHint.label : node.uid,
            ...(node.prefabId ? { prefabId: node.prefabId } : {}),
            primitive: node.primitive,
            nodeClass,
            execMode: node.execMode,
            inPorts: inputs,
            outPorts: outputs,
            inEdges,
            outEdges,
            overridesKeys: Object.keys(node.overrides ?? {}).sort(),
            ...(chamber ? { isChamber: true, chamberInnerCount } : {}),
          };

          if (config) {
            const paired = findPairedRelays(node, config, topology, deps.prefabs);
            if (paired !== undefined) entry.pairedRelayUids = paired;
            if (includeConfig === "summary") {
              entry.configSummary = summarizeNodeConfigCompact(config);
            } else if (includeConfig === "full") {
              // 去重：full 模式去掉裸 inlineGraph/inlineLayout 大对象，由 chamberSummary 替代防上下文爆炸
              const safeConfig: Record<string, unknown> = { ...config };
              if (config.subgraph?.inlineGraph) {
                const { inlineGraph: _ig, inlineLayout: _il, ...restSub } = config.subgraph;
                safeConfig.subgraph = restSub;
              }
              entry.config = safeConfig;
              entry.overrides = node.overrides;
            }
            if (chamber && (includeChambers || filterSet !== null)) {
              entry.chamber = compactChamberSummary(config, deps.prefabs);
            }
          }
          return entry;
        });

        const payload: Record<string, unknown> = {
          graphId: topology.id,
          name: topology.name,
          version: topology.version,
          nodeCount: activeNodes.length,
          edgeCount: allEdges.filter((e) => e.enabled !== false).length,
          nodes,
          ...(missingUids.length > 0 ? { missingUids } : {}),
        };

        if (includeEdges) {
          payload.edges = allEdges
            .filter((e) => !filterSet || filterSet.has(e.from) || filterSet.has(e.to))
            .map((e) => ({
              id: e.id,
              from: e.from,
              to: e.to,
              ...(e.fromPort ? { fromPort: e.fromPort } : {}),
              ...(e.toPort ? { toPort: e.toPort } : {}),
              kind: e.kind,
              ...(e.conditionRoute ? { conditionRoute: e.conditionRoute } : {}),
              ...(e.returnPolicy ? { returnPolicy: e.returnPolicy } : {}),
              enabled: e.enabled,
            }));
        }

        if (includeBlackboard) {
          payload.blackboard = Object.values(topology.blackboard ?? {})
            .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
            .map((s) => ({
              key: s.key,
              title: s.title,
              valueType: s.valueType,
              ...(s.reducer ? { reducer: s.reducer } : {}),
              ...(s.persistAcrossRuns ? { persistAcrossRuns: true } : {}),
            }));
        }

        if (includeDiagnostics) {
          let rawDiag: GraphDiagnostic[] = [];
          try {
            rawDiag = diagnoseGraphV2(topology, deps.prefabs, { mode });
          } catch (err) {
            rawDiag = [{ code: "diagnose_error", severity: "error", message: (err as Error).message }];
          }
          const enriched = enrichDiagnosticsWithHints(rawDiag, topology, deps.prefabs);
          payload.diagnostics = {
            mode,
            ok: enriched.every((d) => d.severity !== "error"),
            errors: enriched.filter((d) => d.severity === "error"),
            warnings: enriched.filter((d) => d.severity === "warning"),
          };
        }

        return textResult(payload);
      },
    }),
  );

  // 2. inspect_run_bundle — 单次聚合运行诊断（替代 6–7 次串行调用）
  if (deps.inspect?.inspectRunBundle) {
    const inspectRunBundlePort = deps.inspect.inspectRunBundle;
    tools.push(
      defineTool({
        name: "inspect_run_bundle",
        label: "聚合诊断运行状态",
        description:
          "Aggregate run diagnostics in ONE call: run status/cost/duration, per-node status/verdict/error/output excerpt/attachments, failed tool traces, blackboard summary, efficiency hints, and acceptance verdict. Defaults to latest run.",
        parameters: Type.Object({
          runId: Type.Optional(Type.String()),
          threadId: Type.Optional(Type.String()),
          nodeUids: Type.Optional(Type.Array(Type.String())),
          failedOnly: Type.Optional(Type.Boolean()),
          maxOutputChars: Type.Optional(Type.Number()),
          includeTraces: Type.Optional(Type.Boolean()),
          includeBlackboard: Type.Optional(Type.Boolean()),
          includeMetrics: Type.Optional(Type.Boolean()),
        }),
        async execute(_id, params) {
          try {
            const bundle = await inspectRunBundlePort({
              graphId: deps.graphId,
              ...(params.runId?.trim() ? { runId: params.runId.trim() } : {}),
              ...(params.threadId?.trim() ? { threadId: params.threadId.trim() } : {}),
              ...(Array.isArray(params.nodeUids) && params.nodeUids.length > 0 ? { nodeUids: params.nodeUids } : {}),
              ...(typeof params.failedOnly === "boolean" ? { failedOnly: params.failedOnly } : {}),
              ...(typeof params.maxOutputChars === "number" ? { maxOutputChars: params.maxOutputChars } : {}),
              ...(typeof params.includeTraces === "boolean" ? { includeTraces: params.includeTraces } : {}),
              ...(typeof params.includeBlackboard === "boolean" ? { includeBlackboard: params.includeBlackboard } : {}),
              ...(typeof params.includeMetrics === "boolean" ? { includeMetrics: params.includeMetrics } : {}),
            });
            if (bundle && typeof bundle === "object" && !Array.isArray(bundle)) {
              const rec = bundle as Record<string, unknown>;
              if (rec.hasRun !== false && (typeof rec.runId === "string" || Array.isArray(rec.nodes))) {
                const uiArtifact = buildRunDiagnosticsUiArtifact(rec as RunDiagnosticsUiInput);
                return {
                  content: [{ type: "text", text: JSON.stringify({ ...rec, uiArtifactAttached: true }) }],
                  details: { uiArtifact },
                };
              }
            }
            return textResult(bundle);
          } catch (err) {
            return errorResult((err as Error).message);
          }
        },
      }),
    );
  }

  // 3. get_scenario_recipe — 0-LLM 场景配方速查
  tools.push(
    defineTool({
      name: "get_scenario_recipe",
      label: "查询场景建图配方",
      description:
        "Zero-cost recipe lookup for target workflows: 'langgraph_react', 'langgraph_hitl_mapreduce', 'copywriting_image_video', 'supervised_diffusion', or 'list'. Returns minimal build_graph_patch template, required prefabs, DeepSeek model guidance, and pitfalls.",
      parameters: Type.Object({
        scenario: Type.Optional(
          Type.Union([
            Type.Literal("list"),
            Type.Literal("langgraph_react"),
            Type.Literal("langgraph_hitl_mapreduce"),
            Type.Literal("copywriting_image_video"),
            Type.Literal("supervised_diffusion"),
          ]),
        ),
      }),
      async execute(_id, params) {
        const key = params.scenario ?? "list";
        if (key === "list") {
          return textResult({
            scenarios: Object.values(SCENARIO_RECIPES).map((r) => ({
              id: r.id,
              title: r.title,
              summary: r.summary,
              requiredPrefabs: r.requiredPrefabs,
            })),
          });
        }
        const recipe = SCENARIO_RECIPES[key];
        if (!recipe) return errorResult(`Unknown scenario recipe: ${key}`);
        return textResult(recipe);
      },
    }),
  );

  // 4. build_graph_patch — 高层简写一步编译 + 校验 + 自动排版 + 提交提案
  tools.push(
    defineTool({
      name: "build_graph_patch",
      label: "一步编排校验并提交提案",
      description:
        "High-level atomic graph builder: pass shorthand nodes[], connect[] (e.g. 'src -> writer -> draw:prompt', 'brain:tool_calls -> tools:in [conditional:tool_calls]', 'tools:out -> brain:in [return:8]'), blackboard[], patchNodes[], removeNodes[], disconnect[]. Compiles to canonical GraphOp[], validates in compile mode with fixHints, auto-layouts missing nodes, and submits proposal in ONE call. Apply via apply_proposal({ proposalId, confirm: true }).",
      parameters: Type.Object({
        summary: Type.Optional(Type.String()),
        blackboard: Type.Optional(
          Type.Array(
            Type.Object({
              key: Type.String(),
              title: Type.Optional(Type.String()),
              valueType: Type.Optional(Type.Enum(["markdown", "json", "file_list", "messages"])),
              reducer: Type.Optional(Type.Enum(["replace", "append", "append_by_id", "merge_shallow"])),
              initialValue: Type.Optional(Type.Unknown()),
              persistAcrossRuns: Type.Optional(Type.Boolean()),
            }),
          ),
        ),
        nodes: Type.Optional(
          Type.Array(
            Type.Object({
              uid: Type.String(),
              prefabId: Type.Optional(Type.String()),
              primitive: Type.Optional(Type.Enum(["source", "worker", "judge", "script", "gate", "sink", "subgraph"])),
              label: Type.Optional(Type.String()),
              overrides: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
              config: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
            }),
          ),
        ),
        patchNodes: Type.Optional(
          Type.Array(
            Type.Object({
              uid: Type.String(),
              patch: Type.Record(Type.String(), Type.Unknown()),
              unsetFields: Type.Optional(Type.Array(Type.String())),
            }),
          ),
        ),
        removeNodes: Type.Optional(Type.Array(Type.String())),
        connect: Type.Optional(
          Type.Array(
            Type.Union([
              Type.String(),
              Type.Object({
                id: Type.Optional(Type.String()),
                from: Type.String(),
                fromPort: Type.Optional(Type.String()),
                to: Type.String(),
                toPort: Type.Optional(Type.String()),
                kind: Type.Optional(Type.Enum(["required", "conditional", "optional", "reject", "error", "return"])),
                conditionRoute: Type.Optional(Type.String()),
                label: Type.Optional(Type.String()),
                returnPolicy: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
              }),
            ]),
          ),
        ),
        disconnect: Type.Optional(Type.Array(Type.String())),
        extraOps: Type.Optional(Type.Array(Type.Any())),
        mode: Type.Optional(Type.Enum(["edit", "compile"])),
        autoPropose: Type.Optional(Type.Boolean()),
      }),
      async execute(_id, params) {
        if (deps.governanceBound) {
          return errorResult(
            "治理绑定会话禁止直接提交提案：结构变更必须通过 governance_organize 提交受限意图",
          );
        }
        const autoPropose = params.autoPropose !== false;
        if (autoPropose && permissionTier === "readonly" && false) {
          // Note: readonly tier CAN submit proposals (just not apply); keep parity with submit_proposal.
          return errorResult(READONLY_BLOCK_MESSAGE);
        }

        const ops: GraphOp[] = [];
        try {
          for (const slot of params.blackboard ?? []) {
            ops.push({
              op: "upsert_blackboard_slot",
              slot: {
                key: slot.key,
                title: slot.title?.trim() || slot.key,
                valueType: slot.valueType ?? (slot.key === "messages" ? "messages" : "json"),
                ...(slot.reducer !== undefined
                  ? { reducer: slot.reducer }
                  : slot.key === "messages"
                    ? { reducer: "append_by_id" as const }
                    : {}),
                ...(slot.initialValue !== undefined ? { initialValue: slot.initialValue } : {}),
                ...(slot.persistAcrossRuns !== undefined ? { persistAcrossRuns: slot.persistAcrossRuns } : {}),
              },
            });
          }

          for (const n of params.nodes ?? []) {
            if (n.prefabId) {
              const overrides: Record<string, unknown> = { ...(n.overrides ?? {}) };
              if (n.label && typeof overrides.label !== "string") overrides.label = n.label;
              ops.push({
                op: "instantiate_prefab",
                uid: n.uid,
                prefabId: n.prefabId,
                ...(Object.keys(overrides).length > 0 ? { overrides: overrides as Partial<NodeConfig> } : {}),
              });
            } else if (n.primitive) {
              const cfg: Record<string, unknown> = { ...(n.config ?? n.overrides ?? {}) };
              if (typeof cfg.label !== "string" || !cfg.label.trim()) cfg.label = n.label || n.uid;
              if (cfg.toolMode === undefined) cfg.toolMode = "none";
              if (!Array.isArray(cfg.tools)) cfg.tools = [];
              if (cfg.outputContract === undefined) cfg.outputContract = { mode: "text" };
              ops.push({
                op: "add_custom_node",
                uid: n.uid,
                primitive: n.primitive as NodePrimitive,
                config: cfg as unknown as NodeConfig,
              });
            } else {
              return errorResult(`Node '${n.uid}' must specify either prefabId or primitive.`);
            }
          }

          for (const p of params.patchNodes ?? []) {
            ops.push({
              op: "patch_node_overrides",
              uid: p.uid,
              patch: p.patch as Partial<NodeConfig>,
              ...(Array.isArray(p.unsetFields) && p.unsetFields.length > 0
                ? { unsetFields: p.unsetFields as Array<keyof NodeConfig> }
                : {}),
            });
          }

          for (const edgeId of params.disconnect ?? []) {
            ops.push({ op: "delete_edge", id: edgeId });
          }

          const currentTopo = deps.store.loadTopology(deps.graphId);
          const usedEdgeIds = new Set<string>(Object.keys(currentTopo?.edges ?? {}));
          const allocEdgeId = (from: string, to: string, preferred?: string): string => {
            if (preferred && !usedEdgeIds.has(preferred)) {
              usedEdgeIds.add(preferred);
              return preferred;
            }
            const base = `e_${from}_${to}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
            if (!usedEdgeIds.has(base)) {
              usedEdgeIds.add(base);
              return base;
            }
            let seq = 2;
            while (usedEdgeIds.has(`${base}_${seq}`)) seq += 1;
            const id = `${base}_${seq}`;
            usedEdgeIds.add(id);
            return id;
          };

          for (const conn of params.connect ?? []) {
            if (typeof conn === "string") {
              for (const parsed of parseConnectString(conn)) {
                ops.push({
                  op: "add_edge",
                  edge: {
                    id: allocEdgeId(parsed.from, parsed.to),
                    ...parsed,
                  },
                });
              }
            } else {
              const kind: EdgeKind = conn.kind ?? "required";
              ops.push({
                op: "add_edge",
                edge: {
                  id: allocEdgeId(conn.from, conn.to, conn.id),
                  from: conn.from,
                  to: conn.to,
                  ...(conn.fromPort ? { fromPort: conn.fromPort } : {}),
                  ...(conn.toPort ? { toPort: conn.toPort } : {}),
                  kind,
                  ...(conn.conditionRoute ? { conditionRoute: conn.conditionRoute } : {}),
                  ...(conn.label ? { label: conn.label } : {}),
                  enabled: true,
                  ...(conn.returnPolicy
                    ? { returnPolicy: conn.returnPolicy as unknown as EdgeDefV2["returnPolicy"] }
                    : kind === "return"
                      ? { returnPolicy: { resetMode: "warm" as const, maxIterations: 8 } }
                      : {}),
                },
              });
            }
          }

          for (const uid of params.removeNodes ?? []) {
            ops.push({ op: "archive_node", uid });
          }

          if (Array.isArray(params.extraOps) && params.extraOps.length > 0) {
            if (!isValidGraphOps(params.extraOps)) {
              return errorResult("extraOps contains invalid GraphOp items.");
            }
            ops.push(...(params.extraOps as GraphOp[]));
          }
        } catch (err) {
          return errorResult((err as Error).message);
        }

        if (ops.length === 0) {
          return errorResult("No operations compiled: pass at least one of nodes, connect, blackboard, patchNodes, removeNodes, disconnect, or extraOps.");
        }

        const mode = params.mode ?? "compile";
        const editor = new GraphEditor({ store: deps.store, prefabs: deps.prefabs, now, diagnoseMode: mode });
        let validation;
        try {
          validation = editor.validate(deps.graphId, ops, { mode });
        } catch (err) {
          return errorResult((err as Error).message);
        }

        const enriched = enrichDiagnosticsWithHints(
          validation.diagnostics,
          validation.preview ?? deps.store.loadTopology(deps.graphId),
          deps.prefabs,
        );
        const errors = enriched.filter((d) => d.severity === "error");
        const warnings = enriched.filter((d) => d.severity === "warning");

        if (!validation.ok) {
          return textResult({
            ok: false,
            submitted: false,
            mode,
            opsCount: ops.length,
            errors,
            warnings,
          });
        }

        if (!autoPropose) {
          return textResult({
            ok: true,
            submitted: false,
            mode,
            opsCount: ops.length,
            ops,
            warnings,
          });
        }

        const summary = params.summary?.trim() || `Graph patch (${ops.length} ops)`;
        const proposal: CopilotProposal = {
          id: nextId(),
          summary,
          ops,
          diagnostics: validation.diagnostics,
        };
        let prepared: Record<string, unknown> | undefined;
        if (prepareSubmitProposal) {
          try {
            prepared = await prepareSubmitProposal(proposal);
          } catch (err) {
            prepared = {
              layoutApplied: false,
              layoutWarning: `提交前排版失败：${err instanceof Error ? err.message : String(err)}`,
            };
          }
        }
        deps.sink.submit(proposal);
        const rev = deps.store.getRevisionInfo(deps.graphId);
        return textResult({
          ok: true,
          submitted: true,
          proposalId: proposal.id,
          opsCount: ops.length,
          ...(rev ? { baseVersion: rev.version, baseHash: rev.hash } : {}),
          ...(prepared ?? {}),
          warnings,
          applyHint: `Call apply_proposal({ proposalId: "${proposal.id}", confirm: true }) to apply without repeating ops.`,
        });
      },
    }),
  );

  // ── 5. run_and_diagnose：一步发起有界试跑、等待完成/闸门并直接返回聚合诊断包 ──
  if (deps.inspect?.runAndDiagnose) {
    tools.push(
      defineTool({
        name: "run_and_diagnose",
        label: "试跑并聚合诊断",
        description:
          "Start a bounded trial or chamber run (budgetUsd<=5, timeoutMs<=120000), await completion/failure/gate, and return aggregated inspectRunBundle diagnostics in 1 call. Blocked in readonly.",
        parameters: Type.Object({
          budgetUsd: Type.Optional(Type.Number()),
          timeoutMs: Type.Optional(Type.Number()),
          branchId: Type.Optional(Type.String()),
          focusNodeUid: Type.Optional(Type.String()),
          threadId: Type.Optional(Type.String()),
          forkFromCheckpointId: Type.Optional(Type.String()),
          statePatch: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
          chamberPath: Type.Optional(Type.Array(Type.String())),
          chamberInputs: Type.Optional(Type.Record(Type.String(), Type.String())),
          failedOnly: Type.Optional(Type.Boolean()),
          maxOutputChars: Type.Optional(Type.Number()),
        }),
        async execute(_id, params, signal) {
          if (permissionTier === "readonly") return errorResult(READONLY_BLOCK_MESSAGE);
          if (!deps.inspect?.runAndDiagnose) return errorResult(unavailable("run_and_diagnose"));
          const budgetUsd = params.budgetUsd === undefined ? 1 : Number(params.budgetUsd);
          if (!Number.isFinite(budgetUsd) || budgetUsd <= 0 || budgetUsd > 5) {
            return errorResult("budgetUsd 需在 (0, 5] 美元之间（防止失控烧钱）");
          }
          const rawTimeout = params.timeoutMs === undefined ? 60_000 : Number(params.timeoutMs);
          if (!Number.isFinite(rawTimeout) || rawTimeout < 500 || rawTimeout > 120_000) {
            return errorResult("timeoutMs 需在 [500, 120000] 毫秒之间");
          }
          try {
            const res = await deps.inspect.runAndDiagnose({
              graphId: deps.graphId,
              budgetUsd,
              timeoutMs: Math.round(rawTimeout),
              ...(typeof params.branchId === "string" && params.branchId.trim()
                ? { branchId: params.branchId.trim() }
                : {}),
              ...(typeof params.focusNodeUid === "string" && params.focusNodeUid.trim()
                ? { focusNodeUid: params.focusNodeUid.trim() }
                : {}),
              ...(typeof params.threadId === "string" && params.threadId.trim()
                ? { threadId: params.threadId.trim() }
                : {}),
              ...(typeof params.forkFromCheckpointId === "string" && params.forkFromCheckpointId.trim()
                ? { forkFromCheckpointId: params.forkFromCheckpointId.trim() }
                : {}),
              ...(params.statePatch && typeof params.statePatch === "object" && !Array.isArray(params.statePatch)
                ? { statePatch: params.statePatch as Record<string, unknown> }
                : {}),
              ...(Array.isArray(params.chamberPath) && params.chamberPath.length > 0
                ? { chamberPath: params.chamberPath.map(String) }
                : {}),
              ...(params.chamberInputs && typeof params.chamberInputs === "object"
                ? { chamberInputs: params.chamberInputs }
                : {}),
              ...(params.failedOnly !== undefined ? { failedOnly: Boolean(params.failedOnly) } : {}),
              ...(typeof params.maxOutputChars === "number" ? { maxOutputChars: params.maxOutputChars } : {}),
              ...(signal ? { signal } : {}),
            });
            if (res && typeof res === "object" && !Array.isArray(res)) {
              const rec = res as Record<string, unknown>;
              if (typeof rec.runId === "string" || (rec.diagnostics && typeof rec.diagnostics === "object")) {
                const uiArtifact = buildRunDiagnosticsUiArtifact(rec as RunDiagnosticsUiInput);
                return {
                  content: [{ type: "text", text: JSON.stringify({ ...rec, uiArtifactAttached: true }) }],
                  details: { uiArtifact },
                };
              }
            }
            return textResult(res);
          } catch (err) {
            return errorResult((err as Error).message);
          }
        },
      }),
    );
  }

  return tools;
}
