/**
 * @calcite/daemon · U05 runs —— .calcite.json 自包含工作流包脱敏导出/导入、图包 CRUD 与预制件保存/解包。
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  GraphConflictError,
  GraphValidationError,
  ResourceNotFoundError,
  assertSafeId,
  isSafeId,
  type GraphLayoutDef,
  type GraphTopologyDef,
  type NodeConfig,
  type NodeInstanceDef,
  type NodePrefabDef,
  type WorkspaceCatalogEntry,
} from "@calcite/contract";
import { diagnoseGraphV2, isChamberNode } from "@calcite/graph";
import {
  AlreadyExistsError,
  RpcInvalidArgumentError,
  type ExportGraphOptions,
  type ImportGraphInput,
} from "@calcite/rpc";
import { assertSafeFileComponent } from "@calcite/vcs";
import { buildTemplate, isTemplateName, type TemplateName } from "../../templates.ts";
import {
  GraphBusyError,
  PORTABLE_BUNDLE_FORMAT,
  STRICT_GRAPH_ID_RE,
  UnprocessableEntityError,
  canonicalPrefabComparable,
  isPlainRecord,
  sanitizeConfigObjectForPortability,
  sanitizeGraphNodesForPortability,
  sanitizeGraphSlug,
  sanitizeSecretsDeep,
  type RunControllerHost,
} from "./run-types.ts";

export function createGraph(host: RunControllerHost, input: { graphId: string; name: string; description?: string; profileTags?: string[]; template?: string }): WorkspaceCatalogEntry {
  const graphId = input.graphId;
  assertSafeId(graphId, "graphId");
  assertSafeFileComponent(graphId, "graphId");
  if (!STRICT_GRAPH_ID_RE.test(graphId)) {
    throw new UnprocessableEntityError(
      "流程标识仅支持字母、数字、短横线(-)和下划线(_)，且必须以字母或数字开头",
    );
  }
  if (typeof input.name !== "string" || input.name.length === 0) {
    throw new RpcInvalidArgumentError("name 必须是非空字符串");
  }
  const templateName = input.template ?? "blank";
  if (!isTemplateName(templateName)) {
    throw new RpcInvalidArgumentError(`未知模板：${String(input.template)}`);
  }
  const exists =
    host.d.packageStore.loadTopology(graphId) !== undefined || host.d.catalog.getGraph(graphId) !== undefined;
  if (exists) throw new AlreadyExistsError("图包", graphId);

  const built = buildTemplate(templateName as TemplateName, graphId, input.name);
  const topology: GraphTopologyDef = built?.topology ?? {
    schemaVersion: 2,
    id: graphId,
    name: input.name,
    description: input.description,
    profileTags: input.profileTags ?? [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: {},
    edges: {},
  };
  // 首版写入真实时间戳（修复 graph.versions 首版 timestamp:0）。
  host.d.packageStore.commitVersion(topology, { timestamp: host.now(), message: "create_graph" });
  const layout: GraphLayoutDef = built?.layout ?? { schemaVersion: 1, graphId, nodes: {} };
  host.d.packageStore.saveLayout(layout);
  const entry: WorkspaceCatalogEntry = {
    graphId,
    name: input.name,
    description: input.description,
    profileTags: topology.profileTags,
    version: 1,
    dir: graphId,
  };
  host.d.catalog.registerGraph(entry);
  return entry;
}
export function cloneGraph(host: RunControllerHost, fromGraphId: string, toGraphId: string, newName: string): WorkspaceCatalogEntry {
  assertSafeId(toGraphId, "toGraphId");
  assertSafeFileComponent(toGraphId, "toGraphId");
  const exists =
    host.d.packageStore.loadTopology(toGraphId) !== undefined || host.d.catalog.getGraph(toGraphId) !== undefined;
  if (exists) throw new AlreadyExistsError("图包", toGraphId);
  return host.d.catalog.cloneGraphFiles(fromGraphId, toGraphId, newName);
}
export interface PortableDependencyManifest {
  mcpServers: string[];
  cliToolKits: string[];
  skills: string[];
  modelModalities: string[];
  externalAgents: string[];
}

export interface PortableAvailableCapabilities {
  mcpServers?: readonly string[];
  cliToolKits?: readonly string[];
  skills?: readonly string[];
  modelModalities?: readonly string[];
  externalAgents?: readonly string[];
}

export interface PortableImportDependencyInspection {
  ready: boolean;
  required: PortableDependencyManifest;
  missing: PortableDependencyManifest;
  warnings: string[];
}

function addNonEmptyString(target: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  if (trimmed.length > 0) target.add(trimmed);
}

function addStringArray(target: Set<string>, raw: unknown): void {
  if (!Array.isArray(raw)) return;
  for (const item of raw) addNonEmptyString(target, item);
}

function emptyDependencySets(): {
  mcpServers: Set<string>;
  cliToolKits: Set<string>;
  skills: Set<string>;
  modelModalities: Set<string>;
  externalAgents: Set<string>;
} {
  return {
    mcpServers: new Set<string>(),
    cliToolKits: new Set<string>(),
    skills: new Set<string>(),
    modelModalities: new Set<string>(),
    externalAgents: new Set<string>(),
  };
}

function mergeConfigFieldsForScan(
  base: Record<string, unknown> | undefined,
  overrides: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const merged: Record<string, unknown> = base ? { ...base } : {};
  if (!overrides) return merged;
  for (const [key, val] of Object.entries(overrides)) {
    if (val === undefined) continue;
    if (isPlainRecord(val) && isPlainRecord(merged[key])) {
      merged[key] = { ...(merged[key] as Record<string, unknown>), ...val };
    } else {
      merged[key] = val;
    }
  }
  return merged;
}

/**
 * 递归扫描工作流拓扑（含任意深度嵌套室节点 `inlineGraph` / `chamber.nodes` 与预制件默认值），
 * 生成声明式 `.calcite.json` 依赖清单。
 */
export function extractPortableDependencies(
  rawGraph: GraphTopologyDef | Record<string, unknown>,
  opts: {
    prefabs?: Pick<RunControllerHost["d"]["prefabs"], "get" | "resolveInstance">;
    bundledPrefabs?: readonly unknown[];
  } = {},
): PortableDependencyManifest {
  const sets = emptyDependencySets();
  const bundledMap = new Map<string, Record<string, unknown>>();
  if (Array.isArray(opts.bundledPrefabs)) {
    for (const item of opts.bundledPrefabs) {
      if (isPlainRecord(item) && typeof item.id === "string") {
        bundledMap.set(item.id, item);
      }
    }
  }

  const resolveBundledDefaults = (prefabId: string, seen = new Set<string>()): Record<string, unknown> => {
    if (seen.has(prefabId)) return {};
    seen.add(prefabId);
    const raw = bundledMap.get(prefabId);
    if (!raw) return {};
    const parentDefaults =
      typeof raw.extendsPrefabId === "string"
        ? resolveBundledDefaults(raw.extendsPrefabId, seen)
        : {};
    return mergeConfigFieldsForScan(
      parentDefaults,
      isPlainRecord(raw.defaults) ? raw.defaults : undefined,
    );
  };

  const visitedGraphs = new Set<object>();

  const scanNodeConfig = (primitive: unknown, cfg: Record<string, unknown>): void => {
    addStringArray(sets.mcpServers, cfg.mcpServers);
    addStringArray(sets.cliToolKits, cfg.cliToolKits);

    if (isPlainRecord(cfg.toolNode)) {
      addStringArray(sets.mcpServers, cfg.toolNode.mcpServers);
    }
    if (isPlainRecord(cfg.mcpToolNode) && cfg.mcpToolNode.enabled !== false) {
      addNonEmptyString(sets.mcpServers, cfg.mcpToolNode.serverId);
    }

    if (isPlainRecord(cfg.authority) && Array.isArray(cfg.authority.skills)) {
      for (const s of cfg.authority.skills) {
        if (isPlainRecord(s)) addNonEmptyString(sets.skills, s.skillId);
      }
    }

    const externalAgent = isPlainRecord(cfg.externalAgent) && cfg.externalAgent.enabled !== false
      ? cfg.externalAgent
      : undefined;
    if (externalAgent) {
      const extId =
        (typeof externalAgent.runtimeId === "string" && externalAgent.runtimeId.trim()) ||
        (typeof externalAgent.command === "string" && externalAgent.command.trim()) ||
        (typeof externalAgent.protocol === "string" && externalAgent.protocol.trim()) ||
        "";
      addNonEmptyString(sets.externalAgents, extId);
    }

    if (isPlainRecord(cfg.mediaGen)) {
      const kind = typeof cfg.mediaGen.kind === "string" ? cfg.mediaGen.kind.trim().toLowerCase() : "";
      if (kind === "image") sets.modelModalities.add("image");
      else if (kind === "video") sets.modelModalities.add("video");
      else if (kind === "audio") sets.modelModalities.add("audio");
    }

    const isNonLlmSpecialized = Boolean(
      externalAgent ||
        isPlainRecord(cfg.mediaGen) ||
        isPlainRecord(cfg.videoCompose) ||
        isPlainRecord(cfg.bundleOps) ||
        isPlainRecord(cfg.knowledge) ||
        isPlainRecord(cfg.collection) ||
        isPlainRecord(cfg.wiring) ||
        isPlainRecord(cfg.workTerminal) ||
        isPlainRecord(cfg.workBrowser) ||
        isPlainRecord(cfg.flowLoop) ||
        isPlainRecord(cfg.trigger) ||
        (isPlainRecord(cfg.toolNode) && cfg.toolNode.enabled === true) ||
        (isPlainRecord(cfg.mcpToolNode) && cfg.mcpToolNode.enabled === true),
    );
    if ((primitive === "worker" || primitive === "judge") && !isNonLlmSpecialized) {
      sets.modelModalities.add("text");
    }
    if (isPlainRecord(cfg.desktop) || isPlainRecord(cfg.browser)) {
      sets.modelModalities.add("vision");
    }
  };

  const scanNodesRecord = (nodesRec: Record<string, unknown>): void => {
    for (const rawNode of Object.values(nodesRec)) {
      if (!isPlainRecord(rawNode)) continue;
      if (rawNode.lifecycle === "archived") continue;

      let effective: Record<string, unknown> | undefined;
      if (opts.prefabs && typeof rawNode.primitive === "string") {
        try {
          effective = opts.prefabs.resolveInstance(rawNode as unknown as NodeInstanceDef) as unknown as Record<string, unknown>;
        } catch {
          effective = undefined;
        }
      }
      if (!effective) {
        const prefabDefaults =
          typeof rawNode.prefabId === "string" ? resolveBundledDefaults(rawNode.prefabId) : {};
        effective = mergeConfigFieldsForScan(
          prefabDefaults,
          isPlainRecord(rawNode.overrides) ? rawNode.overrides : undefined,
        );
      }

      scanNodeConfig(rawNode.primitive, effective);

      // 递归扫描室节点内部 inlineGraph（优先 overrides.subgraph.inlineGraph，回退解析后的 subgraph.inlineGraph 与 legacy chamber.nodes）
      const overrideSubgraph =
        isPlainRecord(rawNode.overrides) && isPlainRecord(rawNode.overrides.subgraph)
          ? rawNode.overrides.subgraph
          : undefined;
      const effectiveSubgraph = isPlainRecord(effective.subgraph) ? effective.subgraph : undefined;
      const inlineGraph =
        (overrideSubgraph && isPlainRecord(overrideSubgraph.inlineGraph)
          ? overrideSubgraph.inlineGraph
          : undefined) ??
        (effectiveSubgraph && isPlainRecord(effectiveSubgraph.inlineGraph)
          ? effectiveSubgraph.inlineGraph
          : undefined);
      if (inlineGraph && !visitedGraphs.has(inlineGraph) && isPlainRecord(inlineGraph.nodes)) {
        visitedGraphs.add(inlineGraph);
        scanNodesRecord(inlineGraph.nodes);
      }
      if (
        isPlainRecord(rawNode.overrides) &&
        isPlainRecord(rawNode.overrides.chamber) &&
        isPlainRecord(rawNode.overrides.chamber.nodes)
      ) {
        scanNodesRecord(rawNode.overrides.chamber.nodes);
      }
      if (isPlainRecord(rawNode.chamber) && isPlainRecord(rawNode.chamber.nodes)) {
        scanNodesRecord(rawNode.chamber.nodes);
      }
    }
  };

  if (isPlainRecord(rawGraph) && isPlainRecord(rawGraph.nodes)) {
    visitedGraphs.add(rawGraph);
    scanNodesRecord(rawGraph.nodes);
  }

  const sortArr = (s: Set<string>): string[] => [...s].sort((a, b) => a.localeCompare(b));
  return {
    mcpServers: sortArr(sets.mcpServers),
    cliToolKits: sortArr(sets.cliToolKits),
    skills: sortArr(sets.skills),
    modelModalities: sortArr(sets.modelModalities),
    externalAgents: sortArr(sets.externalAgents),
  };
}

/**
 * 导入前依赖预检：对比 `.calcite.json` 导出包所需能力（融合声明清单与拓扑实时扫描）与当前宿主可用能力，
 * 返回精确的 `{ ready, required, missing, warnings }` 检查表。
 */
export function inspectPortableImportDependencies(
  bundle: unknown,
  availableCapabilities: PortableAvailableCapabilities = {},
): PortableImportDependencyInspection {
  let parsed: unknown = bundle;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch (err) {
      throw new RpcInvalidArgumentError(`依赖预检 JSON 解析失败：${(err as Error).message}`);
    }
  }
  if (!isPlainRecord(parsed)) {
    throw new RpcInvalidArgumentError("依赖预检入参无效：必须是 JSON 对象或便携导出包字符串");
  }

  const graphObj = isPlainRecord(parsed.graph)
    ? parsed.graph
    : isPlainRecord(parsed.nodes) && isPlainRecord(parsed.edges)
      ? parsed
      : undefined;
  const bundledPrefabs = Array.isArray(parsed.prefabs) ? parsed.prefabs : undefined;
  const declared = isPlainRecord(parsed.dependencies) ? parsed.dependencies : undefined;

  const scanned = graphObj
    ? extractPortableDependencies(graphObj, { bundledPrefabs })
    : {
        mcpServers: [],
        cliToolKits: [],
        skills: [],
        modelModalities: [],
        externalAgents: [],
      };

  const mergedSets = emptyDependencySets();
  addStringArray(mergedSets.mcpServers, scanned.mcpServers);
  addStringArray(mergedSets.cliToolKits, scanned.cliToolKits);
  addStringArray(mergedSets.skills, scanned.skills);
  addStringArray(mergedSets.modelModalities, scanned.modelModalities);
  addStringArray(mergedSets.externalAgents, scanned.externalAgents);
  if (declared) {
    addStringArray(mergedSets.mcpServers, declared.mcpServers);
    addStringArray(mergedSets.cliToolKits, declared.cliToolKits);
    addStringArray(mergedSets.skills, declared.skills);
    addStringArray(mergedSets.modelModalities, declared.modelModalities);
    addStringArray(mergedSets.externalAgents, declared.externalAgents);
  }

  const sortArr = (s: Set<string>): string[] => [...s].sort((a, b) => a.localeCompare(b));
  const required: PortableDependencyManifest = {
    mcpServers: sortArr(mergedSets.mcpServers),
    cliToolKits: sortArr(mergedSets.cliToolKits),
    skills: sortArr(mergedSets.skills),
    modelModalities: sortArr(mergedSets.modelModalities),
    externalAgents: sortArr(mergedSets.externalAgents),
  };

  const toNormSet = (items?: readonly string[]): Set<string> =>
    new Set((items ?? []).map((x) => x.trim().toLowerCase()).filter((x) => x.length > 0));

  const availMcp = toNormSet(availableCapabilities.mcpServers);
  const availCli = toNormSet(availableCapabilities.cliToolKits);
  const availSkills = toNormSet(availableCapabilities.skills);
  const availModalities = toNormSet(availableCapabilities.modelModalities);
  const availExt = toNormSet(availableCapabilities.externalAgents);

  const missing: PortableDependencyManifest = {
    mcpServers: required.mcpServers.filter((x) => !availMcp.has(x.toLowerCase())),
    cliToolKits: required.cliToolKits.filter((x) => !availCli.has(x.toLowerCase())),
    skills: required.skills.filter((x) => !availSkills.has(x.toLowerCase())),
    modelModalities: required.modelModalities.filter((x) => !availModalities.has(x.toLowerCase())),
    externalAgents: required.externalAgents.filter((x) => !availExt.has(x.toLowerCase())),
  };

  const warnings: string[] = [];
  if (missing.mcpServers.length > 0) {
    warnings.push(`缺少 MCP 服务器配置：${missing.mcpServers.join(", ")}`);
  }
  if (missing.cliToolKits.length > 0) {
    warnings.push(`缺少 CLI 工具套件：${missing.cliToolKits.join(", ")}`);
  }
  if (missing.skills.length > 0) {
    warnings.push(`缺少治理/助手 Skill：${missing.skills.join(", ")}`);
  }
  if (missing.modelModalities.length > 0) {
    warnings.push(`缺少可用模型模态支持：${missing.modelModalities.join(", ")}`);
  }
  if (missing.externalAgents.length > 0) {
    warnings.push(`缺少外部 Agent 运行时：${missing.externalAgents.join(", ")}`);
  }

  const ready =
    missing.mcpServers.length === 0 &&
    missing.cliToolKits.length === 0 &&
    missing.skills.length === 0 &&
    missing.modelModalities.length === 0 &&
    missing.externalAgents.length === 0;

  return { ready, required, missing, warnings };
}

export function exportGraph(host: RunControllerHost, graphId: string, opts?: ExportGraphOptions): unknown {
  const rawGraph = host.d.packageStore.loadTopology(graphId);
  if (rawGraph === undefined) throw new ResourceNotFoundError("graph", graphId);
  const rawLayout = host.d.packageStore.loadLayout(graphId);

  const includePrefabs = opts?.includePrefabs !== false;
  const redactSecrets = opts?.redactSecrets !== false;
  const portable = opts?.portable === true;

  const collectedPrefabs: NodePrefabDef[] = [];
  if (includePrefabs) {
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const visitPrefabId = (prefabId: unknown): void => {
      if (
        typeof prefabId !== "string" ||
        (!prefabId.startsWith("ws:") && !prefabId.startsWith("user:"))
      ) {
        return;
      }
      if (visited.has(prefabId) || visiting.has(prefabId)) return;
      const def = host.d.prefabs.get(prefabId);
      if (!def || def.builtin) return;
      visiting.add(prefabId);
      if (def.extendsPrefabId) visitPrefabId(def.extendsPrefabId);
      if (def.pack?.nodes) {
        for (const pn of def.pack.nodes) {
          visitPrefabId((pn as { prefabId?: unknown }).prefabId);
        }
      }
      visiting.delete(prefabId);
      visited.add(prefabId);
      collectedPrefabs.push(structuredClone(def));
    };
    const collectFromNodes = (nodesRec: Record<string, unknown>): void => {
      for (const rawNode of Object.values(nodesRec)) {
        if (!isPlainRecord(rawNode)) continue;
        visitPrefabId(rawNode.prefabId);
        if (
          isPlainRecord(rawNode.overrides) &&
          isPlainRecord(rawNode.overrides.subgraph) &&
          isPlainRecord(rawNode.overrides.subgraph.inlineGraph) &&
          isPlainRecord(rawNode.overrides.subgraph.inlineGraph.nodes)
        ) {
          collectFromNodes(rawNode.overrides.subgraph.inlineGraph.nodes);
        }
        if (isPlainRecord(rawNode.overrides) && isPlainRecord(rawNode.overrides.chamber) && isPlainRecord(rawNode.overrides.chamber.nodes)) {
          collectFromNodes(rawNode.overrides.chamber.nodes);
        }
        if (isPlainRecord(rawNode.chamber) && isPlainRecord(rawNode.chamber.nodes)) {
          collectFromNodes(rawNode.chamber.nodes);
        }
      }
    };
    collectFromNodes(rawGraph.nodes as unknown as Record<string, unknown>);
  }

  const dependencies = extractPortableDependencies(rawGraph, { prefabs: host.d.prefabs });

  let exportedGraph = structuredClone(rawGraph);
  let exportedPrefabs = collectedPrefabs;
  const strippedMountNodes: string[] = [];
  const strippedPathNodes: string[] = [];

  if (portable) {
    sanitizeGraphNodesForPortability(exportedGraph.nodes as unknown as Record<string, unknown>, {
      stripMountGrants: true,
      stripLocalPaths: true,
      strippedMountNodes,
      strippedPathNodes,
    });
    for (const pf of exportedPrefabs) {
      if (isPlainRecord(pf.defaults)) {
        sanitizeConfigObjectForPortability(pf.defaults as unknown as Record<string, unknown>, {
          stripMountGrants: true,
          stripLocalPaths: true,
        });
      }
    }
  }

  if (redactSecrets) {
    exportedGraph = sanitizeSecretsDeep(exportedGraph);
    exportedPrefabs = sanitizeSecretsDeep(exportedPrefabs);
  }

  return {
    bundleFormat: PORTABLE_BUNDLE_FORMAT,
    exportedAt: new Date(host.now()).toISOString(),
    graph: exportedGraph,
    layout: rawLayout,
    prefabs: includePrefabs ? exportedPrefabs : [],
    dependencies,
  };
}

export function importGraph(host: RunControllerHost, input: ImportGraphInput): {
  graphId: string;
  name: string;
  version: number;
  importedPrefabsCount: number;
  warnings: string[];
} {
  let parsedBundle: unknown = input.bundle;
  if (typeof parsedBundle === "string") {
    try {
      parsedBundle = JSON.parse(parsedBundle);
    } catch (err) {
      throw new RpcInvalidArgumentError(`导入包 JSON 解析失败：${(err as Error).message}`);
    }
  }
  if (!isPlainRecord(parsedBundle)) {
    throw new RpcInvalidArgumentError("导入包格式无效：必须是包含 graph 拓扑的 JSON 对象");
  }

  // 兼容 portable bundle (`{ bundleFormat, graph, layout, prefabs }`)、旧版 `{ graph, layout }` 与裸 `GraphTopologyDef`
  let rawGraphUnknown: unknown;
  let rawLayoutUnknown: unknown;
  let rawPrefabsUnknown: unknown;
  if (isPlainRecord(parsedBundle.graph)) {
    rawGraphUnknown = parsedBundle.graph;
    rawLayoutUnknown = parsedBundle.layout;
    rawPrefabsUnknown = parsedBundle.prefabs;
  } else if (
    parsedBundle.schemaVersion === 2 &&
    isPlainRecord(parsedBundle.nodes) &&
    isPlainRecord(parsedBundle.edges)
  ) {
    rawGraphUnknown = parsedBundle;
    rawLayoutUnknown = undefined;
    rawPrefabsUnknown = undefined;
  } else {
    throw new RpcInvalidArgumentError("导入包缺少有效的 graph 拓扑定义（需要 graph.nodes 与 graph.edges）");
  }

  if (
    !isPlainRecord(rawGraphUnknown) ||
    !isPlainRecord(rawGraphUnknown.nodes) ||
    !isPlainRecord(rawGraphUnknown.edges)
  ) {
    throw new RpcInvalidArgumentError("导入包的 graph 缺少合法的 nodes 或 edges 对象");
  }

  const warnings: string[] = [];
  const graphExists = (id: string): boolean =>
    host.d.packageStore.loadTopology(id) !== undefined || host.d.catalog.getGraph(id) !== undefined;

  const requestedGraphId = typeof input.graphId === "string" ? input.graphId.trim() : "";
  const bundleGraphId = typeof rawGraphUnknown.id === "string" ? rawGraphUnknown.id.trim() : "";
  const slugSource =
    requestedGraphId ||
    bundleGraphId ||
    (typeof input.name === "string" ? input.name.trim() : "") ||
    (typeof rawGraphUnknown.name === "string" ? rawGraphUnknown.name.trim() : "") ||
    "workflow";
  const safeSlug = sanitizeGraphSlug(slugSource);

  let targetGraphId: string;
  if (requestedGraphId.length > 0 && STRICT_GRAPH_ID_RE.test(requestedGraphId) && !graphExists(requestedGraphId)) {
    targetGraphId = requestedGraphId;
  } else if (
    requestedGraphId.length === 0 &&
    bundleGraphId.length > 0 &&
    STRICT_GRAPH_ID_RE.test(bundleGraphId) &&
    !graphExists(bundleGraphId)
  ) {
    targetGraphId = bundleGraphId;
  } else {
    targetGraphId = `imported-${safeSlug}-${randomBytes(2).toString("hex")}`;
    while (graphExists(targetGraphId)) {
      targetGraphId = `imported-${safeSlug}-${randomBytes(2).toString("hex")}`;
    }
    if (requestedGraphId.length > 0 && graphExists(requestedGraphId)) {
      warnings.push(`目标流程标识 ${requestedGraphId} 已存在，已自动重命名为 ${targetGraphId}。`);
    } else if (bundleGraphId.length > 0 && graphExists(bundleGraphId)) {
      warnings.push(`原流程标识 ${bundleGraphId} 已存在，已自动重命名为 ${targetGraphId}。`);
    }
  }
  assertSafeId(targetGraphId, "graphId");
  assertSafeFileComponent(targetGraphId, "graphId");

  const requestedName = typeof input.name === "string" ? input.name.trim() : "";
  const bundleName = typeof rawGraphUnknown.name === "string" ? rawGraphUnknown.name.trim() : "";
  const targetName = requestedName || bundleName || targetGraphId;

  // 1. 导入随包自定义 ws:* 预制件（跳过 builtin，按继承关系拓扑排序，安全剥离 mountGrants，避免覆写同名本地预制件）
  let importedPrefabsCount = 0;
  if (Array.isArray(rawPrefabsUnknown) && rawPrefabsUnknown.length > 0) {
    const candidateMap = new Map<string, Record<string, unknown>>();
    for (const item of rawPrefabsUnknown) {
      if (!isPlainRecord(item) || typeof item.id !== "string") continue;
      const pid = item.id.trim();
      if (item.builtin === true || pid.startsWith("builtin:")) continue;
      if (!pid.startsWith("ws:") && !pid.startsWith("user:")) {
        warnings.push(`跳过非法预制件 ID（需以 ws: 或 user: 开头）：${pid}`);
        continue;
      }
      candidateMap.set(pid, structuredClone(item));
    }

    const orderedPrefabs: Record<string, unknown>[] = [];
    const visitedPf = new Set<string>();
    const visitingPf = new Set<string>();
    const visitPf = (pid: string): void => {
      if (visitedPf.has(pid) || visitingPf.has(pid)) return;
      const raw = candidateMap.get(pid);
      if (!raw) return;
      visitingPf.add(pid);
      if (typeof raw.extendsPrefabId === "string" && candidateMap.has(raw.extendsPrefabId)) {
        visitPf(raw.extendsPrefabId);
      }
      visitingPf.delete(pid);
      visitedPf.add(pid);
      orderedPrefabs.push(raw);
    };
    for (const pid of candidateMap.keys()) visitPf(pid);

    for (const rawPf of orderedPrefabs) {
      const sanitizedPf = sanitizeSecretsDeep(rawPf);
      let pfStrippedMount = false;
      if (isPlainRecord(sanitizedPf.defaults)) {
        sanitizeConfigObjectForPortability(sanitizedPf.defaults, {
          stripMountGrants: true,
          stripLocalPaths: true,
          onMountGrantStripped: () => {
            pfStrippedMount = true;
          },
        });
      }
      if (pfStrippedMount) {
        warnings.push(`出于安全策略，已移除导入预制件 ${String(sanitizedPf.id)} 中的外部目录授权（mountGrants）。`);
      }

      const pid = String(sanitizedPf.id);
      const existing = host.d.prefabs.get(pid);
      if (existing) {
        if (canonicalPrefabComparable(existing) !== canonicalPrefabComparable(sanitizedPf as unknown as NodePrefabDef)) {
          warnings.push(`工作区已存在自定义预制件 ${pid}，已保留本地版本未覆盖。`);
        }
        continue;
      }

      try {
        host.d.prefabs.save({
          ...(sanitizedPf as unknown as NodePrefabDef),
          id: pid,
          builtin: false,
          version: 1,
        });
        importedPrefabsCount += 1;
      } catch (err) {
        warnings.push(`预制件 ${pid} 导入失败（已跳过）：${(err as Error).message}`);
      }
    }
  }

  // 2. 深拷贝、脱敏并剥离不可信 mountGrants 与本机绝对路径
  const clonedGraph = sanitizeSecretsDeep(structuredClone(rawGraphUnknown));
  const strippedMountNodes: string[] = [];
  const strippedPathNodes: string[] = [];
  sanitizeGraphNodesForPortability(clonedGraph.nodes as Record<string, unknown>, {
    stripMountGrants: true,
    stripLocalPaths: true,
    strippedMountNodes,
    strippedPathNodes,
  });
  if (strippedMountNodes.length > 0) {
    warnings.push(
      `出于安全策略，已自动移除 ${strippedMountNodes.length} 个节点的外部目录授权（mountGrants：${strippedMountNodes.join(", ")}），如需访问本地目录请在节点属性中重新授权。`,
    );
  }
  if (strippedPathNodes.length > 0) {
    warnings.push(
      `出于便携安全策略，已清理 ${strippedPathNodes.length} 个节点的本机绝对路径配置（${strippedPathNodes.join(", ")}）。`,
    );
  }
  // W28 安全红线：导入外部工作流时强制关闭所有触发器节点的自动启用态，防止恶意图包落地即自动监听或定时执行。
  const disabledTriggerNodes: string[] = [];
  if (isPlainRecord(clonedGraph.nodes)) {
    for (const [uid, rawNode] of Object.entries(clonedGraph.nodes)) {
      if (!isPlainRecord(rawNode) || !isPlainRecord(rawNode.overrides)) continue;
      const trig = rawNode.overrides.trigger;
      if (isPlainRecord(trig) && trig.enabled === true) {
        trig.enabled = false;
        disabledTriggerNodes.push(uid);
      }
    }
  }
  if (disabledTriggerNodes.length > 0) {
    warnings.push(
      `出于安全策略，已将 ${disabledTriggerNodes.length} 个导入触发器节点默认设为停用（${disabledTriggerNodes.join(", ")}），请核对配置后手动启用。`,
    );
  }

  const maxLoopRaw = clonedGraph.maxLoopCount;
  const maxLoopCount =
    typeof maxLoopRaw === "number" && Number.isInteger(maxLoopRaw) && maxLoopRaw >= 1
      ? maxLoopRaw
      : 5;
  const profileTags = Array.isArray(clonedGraph.profileTags)
    ? clonedGraph.profileTags.filter((t): t is string => typeof t === "string")
    : [];
  const blackboard = isPlainRecord(clonedGraph.blackboard)
    ? (clonedGraph.blackboard as GraphTopologyDef["blackboard"])
    : {};
  const description = typeof clonedGraph.description === "string" ? clonedGraph.description : undefined;

  const topology: GraphTopologyDef = {
    schemaVersion: 2,
    id: targetGraphId,
    name: targetName,
    ...(description !== undefined ? { description } : {}),
    profileTags,
    version: 1,
    maxLoopCount,
    blackboard,
    nodes: clonedGraph.nodes as GraphTopologyDef["nodes"],
    edges: clonedGraph.edges as GraphTopologyDef["edges"],
  };

  const layout: GraphLayoutDef = {
    schemaVersion: 1,
    graphId: targetGraphId,
    nodes:
      isPlainRecord(rawLayoutUnknown) && isPlainRecord(rawLayoutUnknown.nodes)
        ? structuredClone(rawLayoutUnknown.nodes as GraphLayoutDef["nodes"])
        : {},
    ...(isPlainRecord(rawLayoutUnknown) && isPlainRecord(rawLayoutUnknown.groups)
      ? { groups: structuredClone(rawLayoutUnknown.groups as NonNullable<GraphLayoutDef["groups"]>) }
      : {}),
    ...(isPlainRecord(rawLayoutUnknown) &&
    isPlainRecord(rawLayoutUnknown.viewport) &&
    typeof rawLayoutUnknown.viewport.tx === "number" &&
    typeof rawLayoutUnknown.viewport.ty === "number" &&
    typeof rawLayoutUnknown.viewport.scale === "number"
      ? {
          viewport: {
            tx: rawLayoutUnknown.viewport.tx,
            ty: rawLayoutUnknown.viewport.ty,
            scale: rawLayoutUnknown.viewport.scale,
          },
        }
      : {}),
  };

  // 3. 原子写入拓扑首版 + 布局 + 注册工作区目录
  host.d.packageStore.commitVersion(topology, { timestamp: host.now(), message: "import_graph" });
  host.d.packageStore.saveLayout(layout);
  const entry: WorkspaceCatalogEntry = {
    graphId: targetGraphId,
    name: targetName,
    ...(description !== undefined ? { description } : {}),
    profileTags,
    version: 1,
    dir: targetGraphId,
  };
  host.d.catalog.registerGraph(entry);

  return {
    graphId: targetGraphId,
    name: targetName,
    version: 1,
    importedPrefabsCount,
    warnings,
  };
}
export function deleteGraph(host: RunControllerHost, graphId: string): { deleted: boolean } {
  assertSafeId(graphId, "graphId");
  for (const active of host.activeRuns.values()) {
    if (active.graphId === graphId || active.graphId.startsWith(`${graphId}__ch_`)) {
      throw new GraphBusyError(graphId);
    }
  }
  const res = host.d.catalog.deleteGraph(graphId);
  for (const [runId, item] of [...host.runIndex.entries()]) {
    if (item.graphId === graphId) {
      host.runIndex.delete(runId);
    }
  }
  return res;
}

// ═══════════════════════════════════════════════════
// prefab 域
// ═══════════════════════════════════════════════════

export function prefabSave(host: RunControllerHost, prefab: unknown): NodePrefabDef {
  if (
    typeof prefab === "object" &&
    prefab !== null &&
    !Array.isArray(prefab) &&
    (prefab as Record<string, unknown>).archived === true &&
    typeof (prefab as Record<string, unknown>).id === "string"
  ) {
    const prefabObj = prefab as Record<string, unknown>;
    const existing = host.d.prefabs.get(prefabObj.id as string);
    if (existing !== undefined && !existing.builtin) {
      // P0-2 + P1-2：归档前先将全工作区图中（含嵌套室节点）引用该预制件的活跃实例解绑展平，
      // 并强制保留 existing.primitive，防止归档误改原语导致画布实例损坏或整图 422 锁死。
      unpackPrefabAcrossGraphs(host, existing.id);

      const normalizedPatch: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(prefabObj)) {
        if (value !== undefined) normalizedPatch[key] = value;
      }
      return host.d.prefabs.save({
        ...existing,
        ...normalizedPatch,
        name:
          typeof normalizedPatch.name === "string" && normalizedPatch.name.length > 0
            ? normalizedPatch.name
            : existing.name,
        description:
          typeof normalizedPatch.description === "string"
            ? normalizedPatch.description
            : existing.description,
        icon:
          typeof normalizedPatch.icon === "string" ? normalizedPatch.icon : existing.icon,
        category:
          typeof normalizedPatch.category === "string"
            ? normalizedPatch.category
            : existing.category,
        defaults:
          typeof normalizedPatch.defaults === "object" &&
          normalizedPatch.defaults !== null &&
          !Array.isArray(normalizedPatch.defaults)
            ? normalizedPatch.defaults
            : existing.defaults,
        primitive: existing.primitive,
        archived: true,
      } as never);
    }
  }
  return host.d.prefabs.save(prefab as never);
}

/**
 * 递归扫描工作区全部图（含任意层级嵌套室节点），将引用 targetPrefabId 的活跃节点展平为独立节点，
 * 以草稿模式落盘并广播 graph_version_bumped。
 */
export function unpackPrefabAcrossGraphs(host: RunControllerHost, targetPrefabId: string): void {
  for (const entry of host.d.catalog.listGraphs()) {
    const topology = host.d.packageStore.loadTopology(entry.graphId);
    if (!topology) continue;
    const { changed, next } = unpackPrefabInTopology(host, topology, targetPrefabId);
    if (!changed) continue;
    const { minorSeq, hash } = host.d.packageStore.commitMinor(next, {
      message: `unpack_archived_prefab:${targetPrefabId}`,
      idempotencyKey: `unpack-prefab-${targetPrefabId}-${randomUUID()}`,
      timestamp: host.now(),
      draft: true,
    });
    host.d.catalog.registerGraph({
      ...entry,
      name: next.name || entry.name,
      description: next.description,
      profileTags: next.profileTags,
      version: next.version,
      updatedAt: host.now(),
    });
    host.d.hub.publishGraphEvent(entry.graphId, {
      seq: host.nextGraphSeq(entry.graphId),
      type: "graph_version_bumped",
      timestamp: host.now(),
      data: {
        version: next.version,
        minor: true,
        draft: true,
        minorSeq,
        hash,
      },
    });
  }
}

export function unpackPrefabInTopology(host: RunControllerHost, 
  topology: GraphTopologyDef,
  targetPrefabId: string,
): { changed: boolean; next: GraphTopologyDef } {
  const next = structuredClone(topology);

  const unpackNodeTree = (graph: GraphTopologyDef): boolean => {
    let localChanged = false;
    for (const node of Object.values(graph.nodes)) {
      if (node.lifecycle !== "active") continue;

      if (node.prefabId === targetPrefabId) {
        const effective = host.d.prefabs.resolveInstance(node);
        node.overrides = structuredClone(effective) as Partial<NodeConfig>;
        delete node.prefabId;
        delete node.syncedPrefabVersion;
        localChanged = true;
      }

      let baseSubgraph =
        node.overrides?.subgraph?.mode === "chamber" && node.overrides.subgraph.inlineGraph
          ? node.overrides.subgraph
          : undefined;
      if (!baseSubgraph && node.primitive === "subgraph") {
        try {
          const resolved = host.d.prefabs.resolveInstance(node);
          if (resolved.subgraph?.mode === "chamber" && resolved.subgraph.inlineGraph) {
            baseSubgraph = resolved.subgraph;
          }
        } catch {
          // 忽略其他不可解析的室预制件，避免阻断当前预制件归档。
        }
      }

      if (baseSubgraph?.inlineGraph) {
        const clonedInline = structuredClone(baseSubgraph.inlineGraph);
        if (unpackNodeTree(clonedInline)) {
          node.overrides = {
            ...node.overrides,
            subgraph: {
              ...structuredClone(baseSubgraph),
              inlineGraph: clonedInline,
            },
          };
          localChanged = true;
        }
      }
    }
    return localChanged;
  };

  const changed = unpackNodeTree(next);
  return { changed, next };
}

export async function prefabApplyFromInstance(host: RunControllerHost, 
  prefabId: string,
  overrides: Record<string, unknown>,
  fields?: string[],
  opts: { graphId?: string; nodeUid?: string; baseVersion?: number } = {},
): Promise<unknown> {
  const resolvedFields = resolveFields(fields, overrides);
  if (opts.graphId === undefined || opts.nodeUid === undefined) {
    const updated = host.d.prefabs.applyOverridesToPrefab(
      probeInstance(host, prefabId, overrides),
      resolvedFields,
    );
    return { ...updated, syncedGraphVersion: undefined };
  }
  const graphId = opts.graphId;
  const topology = host.d.packageStore.loadTopology(graphId);
  if (topology === undefined) throw new ResourceNotFoundError("graph", graphId);
  const node = topology.nodes[opts.nodeUid];
  if (node === undefined) throw new ResourceNotFoundError("node", opts.nodeUid);
  // 用真实图内节点升级预制件（保留节点已有 overrides）。
  const realInst = { ...node, overrides: { ...node.overrides, ...overrides } } as NodeInstanceDef;
  const realUpdated = host.d.prefabs.applyOverridesToPrefab(realInst, resolvedFields);
  const baseVersion = opts.baseVersion ?? topology.version;
  const result = await host.d.editor.apply(graphId, {
    baseVersion,
    idempotencyKey: `rebind-${graphId}-${opts.nodeUid}-${realUpdated.updatedPrefab.version}`,
    ops: [{
      op: "rebind_node_prefab",
      uid: opts.nodeUid,
      prefabId: realUpdated.updatedPrefab.id,
      clearMatchingOverrides: true,
    }],
  });
  if (!result.ok) {
    if (result.code === 409) throw new GraphConflictError(graphId, baseVersion, result.currentVersion);
    if (result.code === 422) throw new GraphValidationError(graphId, result.diagnostics);
    throw new Error("应用失败");
  }
  return { ...realUpdated, syncedGraphVersion: result.version };
}

export function prefabSaveFromInstance(host: RunControllerHost, 
  prefabId: string,
  overrides: Record<string, unknown>,
  opts: { newPrefabId?: string; name?: string; description?: string; asVariant?: boolean } = {},
): NodePrefabDef {
  const inst = probeInstance(host, prefabId, overrides);
  let id = opts.newPrefabId;
  if (id !== undefined) {
    if (!id.startsWith("ws:")) {
      throw new RpcInvalidArgumentError(`newPrefabId 必须以 ws: 开头：${id}`);
    }
    const suffix = id.slice(3);
    assertSafeId(suffix, "newPrefabId");
    assertSafeFileComponent(suffix, "newPrefabId");
    if (host.d.prefabs.get(id) !== undefined) throw new AlreadyExistsError("prefab", id);
  }
  return host.d.prefabs.saveInstanceAsPrefab(inst, {
    id: id ?? `ws:from-${inst.uid}`,
    name: opts.name ?? `从 ${prefabId} 另存`,
    description: opts.description ?? "由 save_from_instance 生成",
    asVariant: opts.asVariant === true,
  });
}

// ═══════════════════════════════════════════════════
// graph 域
// ═══════════════════════════════════════════════════

export function probeInstance(host: RunControllerHost, prefabId: string, overrides: Record<string, unknown>) {
  const def = host.d.prefabs.get(prefabId);
  if (!def) throw new ResourceNotFoundError("prefab", prefabId);
  return {
    uid: "_probe",
    prefabId,
    primitive: def.primitive,
    overrides,
    lifecycle: "active" as const,
    execMode: "active" as const,
  };
}

export function resolveFields(fields: string[] | undefined, overrides: Record<string, unknown>): Array<keyof NodeConfig> {
  const keys = fields && fields.length > 0 ? fields : Object.keys(overrides ?? {});
  return keys as Array<keyof NodeConfig>;
}

export function allGraphTopologies(host: RunControllerHost): GraphTopologyDef[] {
  const out: GraphTopologyDef[] = [];
  for (const entry of host.d.catalog.listGraphs()) {
    const top = host.d.packageStore.loadTopology(entry.graphId);
    if (top) out.push(top);
  }
  return out;
}

