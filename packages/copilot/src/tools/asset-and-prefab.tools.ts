/**
 * @calcite/copilot —— 预制件目录/手册、节点检查、内存预演校验与提交提案（基础 4 工具）。
 *
 * 从 tools.ts 拆分而来（U06 · AG-06/AG-07）。
 * 严禁泄露预制件 annotation.notes；inspect_node 大字段（如 web.cachedSnapshot.markdown）截断至 300 字符。
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  defaultPortsForPrimitive,
  redactSecrets,
  resolveNodeClass,
  resolvePrefabAssetKind,
  type CopilotProposal,
  type ExposedControlDef,
  type ExternalAgentRuntimeConfig,
  type GraphDiagnostic,
  type GraphOp,
  type NodeClassId,
  type NodeConfig,
  type NodePrefabDef,
  type PortDef,
  type PrefabAssetKind,
  type SourceNodeConfig,
} from "@calcite/contract";
import {
  getChamberAtPath,
  getChamberBusPinUsage,
  GraphEditor,
  isChamberBusUid,
  isChamberNode,
  normalizeRelayGroupKey,
  type GraphValidateResult,
} from "@calcite/graph";
import { PrefabRegistry, type PrefabListFilter } from "@calcite/prefab";
import { GRAPH_OP_DESC_COMPACT, type CopilotPrefabSource } from "../context.ts";
import { enrichDiagnosticsWithHints } from "./graph-batch.tools.ts";
import {
  errorResult,
  graphOpToolParamSchema,
  normalizeSuggested,
  textResult,
  withSuggestedPrefabs,
  type BuildCopilotToolsOptions,
  type CopilotToolDeps,
} from "./tool-helpers.ts";

export const CORE_DEFAULT_KEYS = [
  "mediaGen",
  "videoCompose",
  "bundleOps",
  "knowledge",
  "knowledgeAccess",
  "collection",
  "trigger",
  "verifier",
  "wiring",
  "source",
  "sink",
  "script",
  "workTerminal",
  "workBrowser",
  "flowLoop",
  "gate",
  "subgraph",
  "stepMode",
  "stateBinding",
  "interrupt",
  "toolNode",
  "externalAgent",
  "mcpToolNode",
  "paramValues",
  "socketizedParams",
  "browser",
  "desktop",
  "appSpecialist",
  "cliToolKits",
  "mcpServers",
  "cabinetMounts",
  "commander",
  "authority",
  "assistantProxy",
  "decisionGate",
  "attentionJoin",
  "specCarrierPath",
  "workspaceIsolation",
  "toolPromptOverrides",
] as const;

const WEB_SNAPSHOT_MARKDOWN_PREVIEW_CHARS = 300;
const SENSITIVE_ENV_KEY_RE = /(?:KEY|SECRET|TOKEN|PASS|PWD|CREDENTIAL|AUTH)/i;

function resolvePrefabAiPrompt(def: NodePrefabDef): string {
  return (
    def.aiPrompt?.trim() ||
    def.canonical?.usageHintEn?.trim() ||
    def.canonical?.descriptionEn?.trim() ||
    def.description.trim()
  );
}

function sanitizeExternalAgentForInspect(
  ext: ExternalAgentRuntimeConfig | undefined,
): ExternalAgentRuntimeConfig | undefined {
  if (!ext?.env || typeof ext.env !== "object") return ext;
  const safeEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(ext.env)) {
    if (typeof v !== "string") continue;
    const trimmed = v.trim();
    if (trimmed.startsWith("secret://")) safeEnv[k] = v;
    else {
      const scrubbed = redactSecrets(v);
      safeEnv[k] = scrubbed !== v ? scrubbed : SENSITIVE_ENV_KEY_RE.test(k) && trimmed.length > 0 ? "[REDACTED]" : v;
    }
  }
  return { ...ext, env: safeEnv };
}

function sanitizeConfigForInspect<T extends Partial<NodeConfig>>(cfg: T): T {
  if (!cfg.source && !cfg.externalAgent) return cfg;
  return {
    ...cfg,
    ...(cfg.source ? { source: sanitizeSourceForInspect(cfg.source) } : {}),
    ...(cfg.externalAgent ? { externalAgent: sanitizeExternalAgentForInspect(cfg.externalAgent) } : {}),
  };
}

function sanitizeSourceForInspect(source: SourceNodeConfig | undefined): SourceNodeConfig | undefined {
  if (!source) return undefined;
  const web = source.web;
  const snap = web?.cachedSnapshot;
  if (!snap || typeof snap.markdown !== "string" || snap.markdown.length <= WEB_SNAPSHOT_MARKDOWN_PREVIEW_CHARS) {
    return source;
  }
  return {
    ...source,
    web: {
      ...web,
      cachedSnapshot: {
        ...snap,
        markdown: `${snap.markdown.slice(0, WEB_SNAPSHOT_MARKDOWN_PREVIEW_CHARS)}…`,
      },
    },
  };
}

export interface PrefabCatalogEntry {
  id: string;
  name: string;
  nameEn?: string;
  description: string;
  aiPrompt: string;
  primitive: string;
  nodeClass: NodeClassId;
  assetKind: PrefabAssetKind;
  builtin: boolean;
  toolMode: string;
  outputMode: string;
  ports?: {
    in?: string[];
    out?: string[];
  };
  exposedControlKeys?: string[];
}

function pickPortDoc(p: PortDef): Record<string, unknown> {
  return {
    id: p.id,
    label: p.label,
    dataType: p.dataType,
    ...(p.role !== undefined ? { role: p.role } : {}),
    ...(p.routeKey !== undefined ? { routeKey: p.routeKey } : {}),
    ...(p.description !== undefined ? { description: p.description } : {}),
    ...(p.multiple !== undefined ? { multiple: p.multiple } : {}),
    ...(p.optional !== undefined ? { optional: p.optional } : {}),
    ...(p.delivery !== undefined ? { delivery: p.delivery } : {}),
    ...(p.bundleMode !== undefined ? { bundleMode: p.bundleMode } : {}),
  };
}

function pickExposedControlDoc(c: ExposedControlDef): Record<string, unknown> {
  return {
    key: c.key,
    label: c.label,
    type: c.type,
    ...(c.defaultValue !== undefined ? { defaultValue: c.defaultValue } : {}),
    ...(c.description !== undefined ? { description: c.description } : {}),
    ...(c.bindPath !== undefined ? { bindPath: c.bindPath } : {}),
    ...(c.min !== undefined ? { min: c.min } : {}),
    ...(c.max !== undefined ? { max: c.max } : {}),
    ...(c.step !== undefined ? { step: c.step } : {}),
    ...(c.options !== undefined ? { options: c.options } : {}),
    ...(c.showOnCard !== undefined ? { showOnCard: c.showOnCard } : {}),
    ...(c.socketable !== undefined ? { socketable: c.socketable } : {}),
    ...(c.unit !== undefined ? { unit: c.unit } : {}),
  };
}

function pickCoreDefaults(config: Partial<NodeConfig>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const rec = config as Record<string, unknown>;
  for (const key of CORE_DEFAULT_KEYS) {
    const val = rec[key];
    if (val !== undefined) {
      out[key] =
        key === "source"
          ? sanitizeSourceForInspect(val as SourceNodeConfig)
          : key === "externalAgent"
            ? sanitizeExternalAgentForInspect(val as ExternalAgentRuntimeConfig)
            : val;
    }
  }
  return out;
}

function formatCatalogDescription(def: NodePrefabDef): string {
  const raw =
    def.builtin && def.canonical?.descriptionEn?.trim()
      ? def.canonical.descriptionEn.trim()
      : def.description.trim();
  const normalized = raw.replace(/\s+/g, " ");
  if (def.builtin || normalized.length <= 600) return normalized;
  return `${normalized.slice(0, 597).trimEnd()}…`;
}

/** 构造 list_prefabs 目录浏览条目（含规范英文/自定义全文描述 + 紧凑端口摘要）。 */
export function listPrefabCatalogEntry(def: NodePrefabDef): PrefabCatalogEntry {
  const assetKind = resolvePrefabAssetKind(def);
  const nodeClass = resolveNodeClass(def.primitive, def.defaults);
  const inSummary = (def.defaults?.ports?.inputs ?? []).map((p) => `${p.id}:${p.dataType}`);
  const outSummary = (def.defaults?.ports?.outputs ?? []).map((p) => `${p.id}:${p.dataType}`);
  const hasPorts = inSummary.length > 0 || outSummary.length > 0;
  const controlKeys = (def.defaults?.exposedControls ?? []).map((c) => c.key);
  return {
    id: def.id,
    name: def.name,
    ...(def.canonical?.nameEn ? { nameEn: def.canonical.nameEn } : {}),
    description: formatCatalogDescription(def),
    aiPrompt: resolvePrefabAiPrompt(def),
    primitive: def.primitive,
    nodeClass,
    assetKind,
    builtin: Boolean(def.builtin),
    toolMode: def.defaults?.toolMode ?? "custom",
    outputMode: def.defaults?.outputContract?.mode ?? "text",
    ...(hasPorts
      ? {
          ports: {
            ...(inSummary.length > 0 ? { in: inSummary } : {}),
            ...(outSummary.length > 0 ? { out: outSummary } : {}),
          },
        }
      : {}),
    ...(controlKeys.length > 0 ? { exposedControlKeys: controlKeys } : {}),
  };
}

/** B4：boundary prefab 未显式声明 ports 时，手册必须返回原语权威默认端口。 */
function effectiveManualPorts(
  def: NodePrefabDef,
  resolved: Partial<NodeConfig>,
): { inputs: PortDef[]; outputs: PortDef[] } {
  const explicitInputs = Array.isArray(resolved.ports?.inputs) ? resolved.ports.inputs : undefined;
  const explicitOutputs = Array.isArray(resolved.ports?.outputs) ? resolved.ports.outputs : undefined;
  const isBoundary = def.category === "boundary" || def.primitive === "source" || def.primitive === "sink";
  if (!isBoundary) {
    return { inputs: explicitInputs ?? [], outputs: explicitOutputs ?? [] };
  }
  const isBoard =
    def.id === "builtin:source-board" ||
    (Array.isArray(resolved.references) &&
      resolved.references.some((ref) => /\.excalidraw(\.md)?$/i.test(String(ref))));
  const defaults = defaultPortsForPrimitive(def.primitive, {
    isBoard,
    ...(typeof resolved.source?.mode === "string" ? { sourceMode: resolved.source.mode } : {}),
  });
  return {
    inputs: explicitInputs ?? defaults.inputs,
    outputs: explicitOutputs ?? defaults.outputs,
  };
}

/** 构造 list_prefabs({ prefabId }) 返回的完整人机共享预制件手册（绝不截断）。 */
function buildPrefabManual(def: NodePrefabDef, prefabs: PrefabRegistry): Record<string, unknown> {
  const assetKind = resolvePrefabAssetKind(def);
  let resolved: Partial<NodeConfig> = def.defaults ?? {};
  if (assetKind !== "pack") {
    try {
      resolved = prefabs.resolveInstance({
        uid: "__prefab_manual__",
        primitive: def.primitive,
        prefabId: def.id,
        overrides: {},
        lifecycle: "active",
        execMode: "active",
      });
    } catch {
      resolved = def.defaults ?? {};
    }
  }
  const nodeClass = resolveNodeClass(def.primitive, resolved);
  const effectivePorts = effectiveManualPorts(def, resolved);
  const inputs = effectivePorts.inputs.map(pickPortDoc);
  const outputs = effectivePorts.outputs.map(pickPortDoc);
  const exposedControls = (resolved.exposedControls ?? []).map(pickExposedControlDoc);
  const defaults = pickCoreDefaults(resolved);

  const manual: Record<string, unknown> = {
    id: def.id,
    name: def.name,
    description: def.description,
    aiPrompt: resolvePrefabAiPrompt(def),
    ...(def.canonical !== undefined ? { canonical: def.canonical } : {}),
    primitive: def.primitive,
    nodeClass,
    assetKind,
    builtin: Boolean(def.builtin),
    version: def.version,
    ...(def.extendsPrefabId !== undefined ? { extendsPrefabId: def.extendsPrefabId } : {}),
    toolMode: resolved.toolMode ?? "custom",
    outputMode: resolved.outputContract?.mode ?? "text",
    ports: { inputs, outputs },
    exposedControls,
    defaults,
  };

  if (assetKind === "pack" && def.pack) {
    manual.pack = {
      nodeCount: def.pack.nodes.length,
      edgeCount: def.pack.edges.length,
      nodes: def.pack.nodes.map((n) => ({
        localId: n.localId,
        ...(n.prefabId !== undefined ? { prefabId: n.prefabId } : {}),
        primitive: n.primitive,
        label: typeof n.overrides?.label === "string" ? n.overrides.label : n.localId,
      })),
      edges: def.pack.edges.map((e) => ({
        fromLocalId: e.fromLocalId,
        toLocalId: e.toLocalId,
        ...(e.fromPort !== undefined ? { fromPort: e.fromPort } : {}),
        ...(e.toPort !== undefined ? { toPort: e.toPort } : {}),
        kind: e.kind,
        ...(e.conditionRoute !== undefined ? { conditionRoute: e.conditionRoute } : {}),
        ...(e.label !== undefined ? { label: e.label } : {}),
      })),
    };
  }
  return manual;
}

/** 构造 4 个受限工具（顺序严格等于 COPILOT_TOOL_NAMES）。 */
export function buildCopilotTools(
  deps: CopilotToolDeps,
  options: BuildCopilotToolsOptions = {},
): ToolDefinition[] {
  const now = deps.now ?? (() => Date.now());
  let idCounter = 0;
  const nextId =
    deps.nextProposalId ??
    (() => `prop-${now().toString(36)}-${(idCounter++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`);

  const listPrefabs = defineTool({
    name: "list_prefabs",
    label: "列出预制件",
    description:
      "List prefabs or read full manuals. Pass prefabId (single) or prefabIds (batch manuals in 1 call); filter catalog by nodeClass (18 classes), primitive, category, query; set compact=true for dense port-only catalog.",
    parameters: Type.Object({
      prefabId: Type.Optional(Type.String()),
      prefabIds: Type.Optional(Type.Array(Type.String())),
      primitive: Type.Optional(Type.String()),
      nodeClass: Type.Optional(Type.String()),
      category: Type.Optional(Type.String()),
      query: Type.Optional(Type.String()),
      compact: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      if (Array.isArray(params.prefabIds) && params.prefabIds.length > 0) {
        const manuals: Record<string, unknown>[] = [];
        const missing: string[] = [];
        for (const rawId of params.prefabIds) {
          const id = String(rawId ?? "").trim();
          if (!id) continue;
          const def = deps.prefabs.get(id);
          if (!def) missing.push(id);
          else manuals.push(buildPrefabManual(def, deps.prefabs));
        }
        return textResult({
          count: manuals.length,
          manuals,
          ...(missing.length > 0 ? { missing } : {}),
        });
      }
      const targetId = typeof params.prefabId === "string" ? params.prefabId.trim() : "";
      if (targetId.length > 0) {
        const def = deps.prefabs.get(targetId);
        if (!def) return errorResult(`预制件不存在：${targetId}`);
        return textResult(buildPrefabManual(def, deps.prefabs));
      }
      const filter: PrefabListFilter = {};
      if (params.primitive !== undefined) filter.primitive = params.primitive as PrefabListFilter["primitive"];
      if (params.nodeClass !== undefined) filter.nodeClass = params.nodeClass as PrefabListFilter["nodeClass"];
      if (params.category !== undefined) filter.category = params.category as PrefabListFilter["category"];
      const query = typeof params.query === "string" ? params.query.trim().toLowerCase() : "";
      let defs = (deps.prefabs as unknown as CopilotPrefabSource).list(filter);
      if (query.length > 0) {
        defs = defs.filter(
          (def) =>
            def.id.toLowerCase().includes(query) ||
            def.name.toLowerCase().includes(query) ||
            def.description.toLowerCase().includes(query) ||
            (def.aiPrompt?.toLowerCase().includes(query) ?? false) ||
            (def.canonical?.nameEn?.toLowerCase().includes(query) ?? false) ||
            (def.canonical?.descriptionEn?.toLowerCase().includes(query) ?? false) ||
            (def.canonical?.usageHintEn?.toLowerCase().includes(query) ?? false),
        );
      }
      if (params.compact === true) {
        return textResult(
          defs.map((def) => {
            const full = listPrefabCatalogEntry(def);
            return {
              id: full.id,
              nodeClass: full.nodeClass,
              primitive: full.primitive,
              ...(full.ports?.in ? { in: full.ports.in } : {}),
              ...(full.ports?.out ? { out: full.ports.out } : {}),
              ...(full.exposedControlKeys ? { controls: full.exposedControlKeys } : {}),
            };
          }),
        );
      }
      return textResult(defs.map(listPrefabCatalogEntry));
    },
  });

  const inspectSingleNode = (
    targetTopology: NonNullable<ReturnType<typeof deps.store.loadTopology>>,
    uid: string,
    chamberPath: string[] | undefined,
    compact: boolean,
  ): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string } => {
    const node = targetTopology.nodes?.[uid];
    if (!node) {
      return {
        ok: false,
        error: chamberPath
          ? `子流程 ${chamberPath.join(" / ")} 内不存在节点：${uid}`
          : `节点不存在：${uid}`,
      };
    }
    let config: NodeConfig;
    try {
      config = deps.prefabs.resolveInstance(node);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const nodeClass = resolveNodeClass(node.primitive, config);
    const chamber = isChamberNode({
      primitive: node.primitive,
      ...(node.prefabId !== undefined ? { prefabId: node.prefabId } : {}),
      config,
    });
    let chamberSummary: Record<string, unknown> | undefined;
    if (chamber) {
      const inlineGraph = config.subgraph?.inlineGraph;
      const innerNodes = Object.values(inlineGraph?.nodes ?? {})
        .filter((n) => !isChamberBusUid(n.uid))
        .map((n) => {
          let innerClass = resolveNodeClass(n.primitive, n.overrides);
          try {
            innerClass = resolveNodeClass(n.primitive, deps.prefabs.resolveInstance(n));
          } catch {
            /* 保留按 overrides 推断的大类 */
          }
          return {
            uid: n.uid,
            label: typeof n.overrides?.label === "string" ? n.overrides.label : n.uid,
            primitive: n.primitive,
            nodeClass: innerClass,
            ...(n.prefabId !== undefined ? { prefabId: n.prefabId } : {}),
            execMode: n.execMode,
          };
        })
        .sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
      const innerEdges = Object.values(inlineGraph?.edges ?? {})
        .map((e) => ({
          id: e.id,
          from: e.from,
          to: e.to,
          ...(e.fromPort ? { fromPort: e.fromPort } : {}),
          ...(e.toPort ? { toPort: e.toPort } : {}),
          kind: e.kind,
          enabled: e.enabled,
        }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      chamberSummary = {
        innerNodeCount: innerNodes.length,
        innerEdgeCount: innerEdges.length,
        innerNodes,
        innerEdges,
        ...(inlineGraph ? { pinUsage: getChamberBusPinUsage(inlineGraph) } : {}),
      };
    }
    let pairedRelayUids: string[] | undefined;
    if (config.wiring && (config.wiring.kind === "relay_in" || config.wiring.kind === "relay_out")) {
      const groupKey = normalizeRelayGroupKey(config.wiring);
      const oppositeKind = config.wiring.kind === "relay_in" ? "relay_out" : "relay_in";
      pairedRelayUids = [];
      if (groupKey) {
        for (const other of Object.values(targetTopology.nodes ?? {})) {
          if (other.uid === node.uid || other.lifecycle !== "active") continue;
          let otherWiring = other.overrides?.wiring;
          try {
            otherWiring = deps.prefabs.resolveInstance(other).wiring;
          } catch {
            /* 保留 overrides.wiring 兜底 */
          }
          if (otherWiring?.kind === oppositeKind && normalizeRelayGroupKey(otherWiring) === groupKey) {
            pairedRelayUids.push(other.uid);
          }
        }
        pairedRelayUids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      }
    }
    const sanitizedOverrides: Partial<NodeConfig> = sanitizeConfigForInspect(node.overrides);
    const sanitizedConfig: NodeConfig = sanitizeConfigForInspect(config);
    const subgraphMirror =
      sanitizedConfig.subgraph !== undefined
        ? sanitizedConfig.subgraph.inlineGraph
          ? {
              mode: sanitizedConfig.subgraph.mode,
              targetGraphId: sanitizedConfig.subgraph.targetGraphId,
              ...(sanitizedConfig.subgraph.mapMode ? { mapMode: sanitizedConfig.subgraph.mapMode } : {}),
            }
          : sanitizedConfig.subgraph
        : undefined;

    if (compact) {
      const allEdges = Object.values(targetTopology.edges ?? {});
      const inEdges = allEdges
        .filter((e) => e.to === node.uid && e.enabled !== false)
        .map((e) => ({ id: e.id, from: e.from, ...(e.fromPort ? { fromPort: e.fromPort } : {}), ...(e.toPort ? { toPort: e.toPort } : {}), kind: e.kind, ...(e.conditionRoute ? { route: e.conditionRoute } : {}) }));
      const outEdges = allEdges
        .filter((e) => e.from === node.uid && e.enabled !== false)
        .map((e) => ({ id: e.id, to: e.to, ...(e.fromPort ? { fromPort: e.fromPort } : {}), ...(e.toPort ? { toPort: e.toPort } : {}), kind: e.kind, ...(e.conditionRoute ? { route: e.conditionRoute } : {}) }));
      const dedupConfig: Record<string, unknown> = { ...sanitizedConfig };
      if (subgraphMirror) dedupConfig.subgraph = subgraphMirror;
      return {
        ok: true,
        payload: {
          uid: node.uid,
          ...(chamberPath ? { chamberPath } : {}),
          prefabId: node.prefabId,
          primitive: node.primitive,
          nodeClass,
          lifecycle: node.lifecycle,
          execMode: node.execMode,
          config: dedupConfig,
          inEdges,
          outEdges,
          ...(pairedRelayUids !== undefined ? { pairedRelayUids } : {}),
          ...(chamberSummary ? { chamber: chamberSummary } : {}),
        },
      };
    }

    return {
      ok: true,
      payload: {
        uid: node.uid,
        ...(chamberPath ? { chamberPath } : {}),
        prefabId: node.prefabId,
        primitive: node.primitive,
        nodeClass,
        lifecycle: node.lifecycle,
        execMode: node.execMode,
        overrides: sanitizedOverrides,
        config: sanitizedConfig,
        ...(sanitizedConfig.toolPromptOverrides !== undefined
          ? { toolPromptOverrides: sanitizedConfig.toolPromptOverrides }
          : {}),
        ...(sanitizedConfig.browser !== undefined ? { browser: sanitizedConfig.browser } : {}),
        ...(sanitizedConfig.desktop !== undefined ? { desktop: sanitizedConfig.desktop } : {}),
        ...(sanitizedConfig.source?.web !== undefined ? { webSource: sanitizedConfig.source.web } : {}),
        ...(sanitizedConfig.trigger !== undefined ? { trigger: sanitizedConfig.trigger } : {}),
        ...(sanitizedConfig.workTerminal !== undefined ? { workTerminal: sanitizedConfig.workTerminal } : {}),
        ...(sanitizedConfig.workBrowser !== undefined ? { workBrowser: sanitizedConfig.workBrowser } : {}),
        ...(sanitizedConfig.flowLoop !== undefined ? { flowLoop: sanitizedConfig.flowLoop } : {}),
        ...(sanitizedConfig.stepMode !== undefined ? { stepMode: sanitizedConfig.stepMode } : {}),
        ...(sanitizedConfig.stateBinding !== undefined ? { stateBinding: sanitizedConfig.stateBinding } : {}),
        ...(sanitizedConfig.interrupt !== undefined ? { interrupt: sanitizedConfig.interrupt } : {}),
        ...(sanitizedConfig.toolNode !== undefined ? { toolNode: sanitizedConfig.toolNode } : {}),
        ...(sanitizedConfig.externalAgent !== undefined ? { externalAgent: sanitizedConfig.externalAgent } : {}),
        ...(sanitizedConfig.mcpToolNode !== undefined ? { mcpToolNode: sanitizedConfig.mcpToolNode } : {}),
        ...(sanitizedConfig.videoCompose !== undefined ? { videoCompose: sanitizedConfig.videoCompose } : {}),
        ...(subgraphMirror !== undefined ? { subgraph: subgraphMirror } : {}),
        ...(sanitizedConfig.collection !== undefined ? { collection: sanitizedConfig.collection } : {}),
        ...(sanitizedConfig.knowledgeAccess !== undefined
          ? { knowledgeAccess: sanitizedConfig.knowledgeAccess }
          : {}),
        ...(sanitizedConfig.cliToolKits !== undefined ? { cliToolKits: sanitizedConfig.cliToolKits } : {}),
        ...(sanitizedConfig.mcpServers !== undefined ? { mcpServers: sanitizedConfig.mcpServers } : {}),
        ...(sanitizedConfig.cabinetMounts !== undefined ? { cabinetMounts: sanitizedConfig.cabinetMounts } : {}),
        ...(sanitizedConfig.commander !== undefined ? { commander: sanitizedConfig.commander } : {}),
        ...(sanitizedConfig.appSpecialist !== undefined ? { appSpecialist: sanitizedConfig.appSpecialist } : {}),
        ...(sanitizedConfig.authority !== undefined ? { authority: sanitizedConfig.authority } : {}),
        ...(sanitizedConfig.assistantProxy !== undefined ? { assistantProxy: sanitizedConfig.assistantProxy } : {}),
        ...(sanitizedConfig.decisionGate !== undefined ? { decisionGate: sanitizedConfig.decisionGate } : {}),
        ...(sanitizedConfig.attentionJoin !== undefined ? { attentionJoin: sanitizedConfig.attentionJoin } : {}),
        ...(sanitizedConfig.wiring !== undefined ? { wiring: sanitizedConfig.wiring } : {}),
        ...(pairedRelayUids !== undefined ? { pairedRelayUids } : {}),
        ...(sanitizedConfig.exposedControls !== undefined ? { exposedControls: sanitizedConfig.exposedControls } : {}),
        ...(sanitizedConfig.paramValues !== undefined ? { paramValues: sanitizedConfig.paramValues } : {}),
        ...(sanitizedConfig.socketizedParams !== undefined
          ? { socketizedParams: sanitizedConfig.socketizedParams }
          : {}),
        ...(chamberSummary ? { chamber: chamberSummary } : {}),
      },
    };
  };

  const inspectNode = defineTool({
    name: "inspect_node",
    label: "查看节点配置",
    description:
      "Inspect resolved config, ports, wiring, and chamber summary for one node (uid) or multiple nodes in batch (uids[]). Set compact=true to deduplicate fields and include incident edges; pass chamberPath for nested chambers.",
    parameters: Type.Object({
      uid: Type.Optional(Type.String()),
      uids: Type.Optional(Type.Array(Type.String())),
      chamberPath: Type.Optional(Type.Array(Type.String())),
      compact: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      const rootTopology = deps.store.loadTopology(deps.graphId);
      if (!rootTopology) return errorResult(`产线不存在：${deps.graphId}`);
      const chamberPath =
        Array.isArray(params.chamberPath) && params.chamberPath.length > 0
          ? params.chamberPath
          : undefined;
      let targetTopology = rootTopology;
      if (chamberPath) {
        const target = getChamberAtPath(rootTopology, chamberPath);
        if (!target) {
          return errorResult(`子流程路径不存在：${chamberPath.join(" / ")}`);
        }
        targetTopology = target.graph;
      }
      if (Array.isArray(params.uids) && params.uids.length > 0) {
        const compact = params.compact !== false;
        const nodes: Record<string, unknown>[] = [];
        const missing: string[] = [];
        for (const rawUid of params.uids) {
          const uid = String(rawUid ?? "").trim();
          if (!uid) continue;
          const res = inspectSingleNode(targetTopology, uid, chamberPath, compact);
          if (res.ok) nodes.push(res.payload);
          else missing.push(uid);
        }
        return textResult({
          count: nodes.length,
          ...(chamberPath ? { chamberPath } : {}),
          nodes,
          ...(missing.length > 0 ? { missing } : {}),
        });
      }
      const singleUid = typeof params.uid === "string" ? params.uid.trim() : "";
      if (!singleUid) return errorResult("请提供 uid 或 uids");
      const res = inspectSingleNode(targetTopology, singleUid, chamberPath, params.compact === true);
      if (!res.ok) return errorResult(res.error);
      return textResult(res.payload);
    },
  });

  const validateOps = defineTool({
    name: "validate_ops",
    label: "校验图操作",
    description:
      "Dry-run GraphOp[] in memory (no disk write) and return diagnostics with fixHints. Optional mode:'edit'|'compile' and suggestedPrefabs. " +
      GRAPH_OP_DESC_COMPACT,
    parameters: Type.Object({
      ops: Type.Array(graphOpToolParamSchema),
      suggestedPrefabs: Type.Optional(Type.Array(Type.Any())),
      mode: Type.Optional(Type.Union([Type.Literal("edit"), Type.Literal("compile")])),
    }),
    async execute(_id, params) {
      const ops = (params.ops ?? []) as GraphOp[];
      const suggested = (params.suggestedPrefabs ?? []) as NodePrefabDef[];
      const port =
        suggested.length > 0 ? withSuggestedPrefabs(deps.prefabs, suggested) : deps.prefabs;
      const mode = params.mode ?? "edit";
      const editor = new GraphEditor({ store: deps.store, prefabs: port, now, diagnoseMode: mode });
      let result: GraphValidateResult;
      try {
        result = editor.validate(deps.graphId, ops, { mode });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
      const previewTopo = result.preview ?? deps.store.loadTopology(deps.graphId);
      const enriched = enrichDiagnosticsWithHints(result.diagnostics, previewTopo, port);
      const errors = enriched.filter((d) => d.severity === "error");
      const warnings = enriched.filter((d) => d.severity === "warning");
      let compileBlockers: ReturnType<typeof enrichDiagnosticsWithHints> | undefined;
      if (mode === "edit" && result.ok && result.preview) {
        try {
          const compileRes = editor.validate(deps.graphId, ops, { mode: "compile" });
          const cErrs = compileRes.diagnostics.filter((d: GraphDiagnostic) => d.severity === "error");
          if (cErrs.length > 0) {
            compileBlockers = enrichDiagnosticsWithHints(cErrs, compileRes.preview ?? previewTopo, port);
          }
        } catch {
          /* ignore */
        }
      }
      const summary = {
        ok: result.ok,
        mode,
        errors,
        warnings,
        ...(compileBlockers ? { compileBlockers } : {}),
        ...(result.preview
          ? {
              previewSummary: {
                nodeCount: Object.values(result.preview.nodes).filter((n) => n.lifecycle === "active").length,
                edgeCount: Object.values(result.preview.edges).filter((e) => e.enabled !== false).length,
                blackboardKeys: Object.keys(result.preview.blackboard ?? {}).sort(),
              },
            }
          : {}),
      };
      return textResult(summary);
    },
  });

  const submitProposal = defineTool({
    name: "submit_proposal",
    label: "提交提案",
    description:
      "Submit validated GraphOp[] as a CopilotProposal (in-memory only; apply later via apply_proposal({ proposalId, confirm: true })). " +
      GRAPH_OP_DESC_COMPACT +
      (options.submitProposalDescriptionSuffix ?? ""),
    parameters: Type.Object({
      summary: Type.String(),
      ops: Type.Array(graphOpToolParamSchema),
      suggestedPrefabs: Type.Optional(Type.Array(Type.Any())),
    }),
    async execute(_id, params) {
      if (options.submitProposalDisabledReason !== undefined) {
        return errorResult(options.submitProposalDisabledReason);
      }
      const proposal: CopilotProposal = {
        id: nextId(),
        summary: params.summary,
        ops: (params.ops ?? []) as GraphOp[],
        diagnostics: [],
        ...(params.suggestedPrefabs !== undefined
          ? { suggestedPrefabs: (params.suggestedPrefabs as NodePrefabDef[]).map(normalizeSuggested) }
          : {}),
      };
      let prepared: Record<string, unknown> | undefined;
      if (options.prepareSubmitProposal) {
        try {
          prepared = await options.prepareSubmitProposal(proposal);
        } catch (err) {
          prepared = {
            layoutApplied: false,
            layoutWarning: `提交前排版失败：${err instanceof Error ? err.message : String(err)}；应用提案后请一键排版`,
          };
        }
      }
      deps.sink.submit(proposal);
      const rev = deps.store.getRevisionInfo(deps.graphId);
      return textResult({
        accepted: true,
        proposalId: proposal.id,
        ...(rev ? { baseVersion: rev.version, baseHash: rev.hash } : {}),
        ...(prepared ?? {}),
        applyHint: `Call apply_proposal({ proposalId: "${proposal.id}", confirm: true }) to apply without repeating ops.`,
      });
    },
  });

  return [listPrefabs, inspectNode, validateOps, submitProposal];
}
