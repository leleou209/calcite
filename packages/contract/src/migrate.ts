/**
 * @calcite/contract —— 旧图（GraphDef v1）→ v2 轻拓扑的无损迁移器
 *
 * 映射规则（docs/ARCHITECTURE_MASTER_PLAN.md §2.1 / §3.1）：
 *
 * | 旧 NodeKind | primitive | prefabId              |
 * |-------------|-----------|-----------------------|
 * | white       | source    | builtin:source-task   |
 * | black       | sink      | builtin:sink-artifact |
 * | engineer    | worker    | builtin:engineer      |
 * | planner     | worker    | builtin:planner       |
 * | reader      | worker    | builtin:reader        |
 * | agent       | worker    | builtin:agent         |
 * | inspector   | judge     | builtin:inspector     |
 *
 * 边映射：
 * - `annotation: "reject"` → `kind: "reject"`（无论 required；回流线不入 Barrier）；
 * - 数据边 `required: true` → `kind: "required"`；
 * - 数据边 `required: false` → `kind: "optional"`（不阻塞 Barrier，上游完成即自动投递，
 *   不参与条件路由求值；这是旧 optional 边的正式 v2 语义）；
 * - `enabled: false` 原样保留（undefined 视为 true）。
 *
 * 确定性：节点按 `uid`、边按 `id` 字典序写入，输出对象不依赖输入对象键的插入顺序。
 * 可逆性：`uid === legacy node.id`、`prefabId/primitive` 回推旧 kind，
 * `required` ⇐ (kind === "required")、`annotation` ⇐ (kind === "reject")，
 * 语义字段全部落在 `overrides` 中，无信息丢失。
 *
 * M1 实现注意（跨波次契约约定）：
 * - 旧 optional 数据边迁为独立的 `kind: "optional"`（P0-08 修复），不再借用
 *   `conditional "*"`；E10 不必为旧图开豁免，运行时也不需要条件扇出即可投递。
 * - `syncedPrefabVersion` 留空：内置预制件的版本号由 M1 的 `PrefabRegistry` 定义，
 *   迁移层不臆造，避免产生错误的 `prefab_updated` 标脏。
 */
import type { EdgeDef, GraphDef, NodeDef } from "./index.ts";
import type {
  EdgeDefV2,
  EdgeKind,
  FanoutNodeConfig,
  GraphTopologyDef,
  LegacyNodeKind,
  NodeConfig,
  NodeInstanceDef,
  NodePrimitive,
  OutputContract,
  SessionNodeConfig,
  SourceNodeConfig,
} from "./v2-types.ts";

/** 旧 kind → v2 原语 + 内置预制件。导出以便 M1 诊断器/编辑器复用单一映射。 */
export const LEGACY_NODE_KIND_MAPPING: Readonly<
  Record<LegacyNodeKind, { readonly primitive: NodePrimitive; readonly prefabId: string }>
> = {
  white: { primitive: "source", prefabId: "builtin:source-task" },
  black: { primitive: "sink", prefabId: "builtin:sink-artifact" },
  engineer: { primitive: "worker", prefabId: "builtin:engineer" },
  planner: { primitive: "worker", prefabId: "builtin:planner" },
  reader: { primitive: "worker", prefabId: "builtin:reader" },
  agent: { primitive: "worker", prefabId: "builtin:agent" },
  inspector: { primitive: "judge", prefabId: "builtin:inspector" },
};

/** 旧图 v2 默认 REJECT 循环上限（GraphTopologyDef 约定）。 */
export const DEFAULT_V2_MAX_LOOP_COUNT = 5;

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`migrateLegacyGraphDef：${what} 必须是非空字符串，实际为 ${JSON.stringify(value)}`);
  }
  return value;
}

/** 迁移入口：旧 GraphDef → GraphTopologyDef（纯函数，不修改入参）。 */
export function migrateLegacyGraphDef(legacy: GraphDef): GraphTopologyDef {
  if (!isPlainObject(legacy)) {
    throw new TypeError("migrateLegacyGraphDef：入参必须是 GraphDef 对象");
  }
  const graphId = requireNonEmptyString(legacy.id, "graph.id");
  if (!isPlainObject(legacy.nodes)) {
    throw new TypeError(`migrateLegacyGraphDef：图 '${graphId}' 的 nodes 必须是对象`);
  }
  if (!isPlainObject(legacy.edges)) {
    throw new TypeError(`migrateLegacyGraphDef：图 '${graphId}' 的 edges 必须是对象`);
  }

  const nodes: Record<string, NodeInstanceDef> = {};
  const legacyNodes = Object.values(legacy.nodes) as NodeDef[];
  for (const node of [...legacyNodes].sort((a, b) => compareIds(a.id, b.id))) {
    const uid = requireNonEmptyString(node.id, "node.id");
    if (Object.prototype.hasOwnProperty.call(nodes, uid)) {
      throw new TypeError(`migrateLegacyGraphDef：图 '${graphId}' 存在重复节点 id '${uid}'`);
    }
    nodes[uid] = migrateNode(node);
  }

  const edges: Record<string, EdgeDefV2> = {};
  const legacyEdges = Object.values(legacy.edges) as EdgeDef[];
  for (const edge of [...legacyEdges].sort((a, b) => compareIds(a.id, b.id))) {
    const id = requireNonEmptyString(edge.id, "edge.id");
    if (Object.prototype.hasOwnProperty.call(edges, id)) {
      throw new TypeError(`migrateLegacyGraphDef：图 '${graphId}' 存在重复边 id '${id}'`);
    }
    edges[id] = migrateEdge(edge);
  }

  const topology: GraphTopologyDef = {
    schemaVersion: 2,
    id: graphId,
    name: legacy.name ?? graphId,
    profileTags: [],
    version: 1,
    maxLoopCount: migrateMaxLoopCount(legacy.maxLoopCount, graphId),
    blackboard: {},
    nodes,
    edges,
  };
  if (legacy.metadata !== undefined) {
    topology.metadata = structuredClone(legacy.metadata);
  }
  return topology;
}

function migrateMaxLoopCount(raw: unknown, graphId: string): number {
  if (raw === undefined) return DEFAULT_V2_MAX_LOOP_COUNT;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw new TypeError(
      `migrateLegacyGraphDef：图 '${graphId}' 的 maxLoopCount 必须是非负整数，实际为 ${JSON.stringify(raw)}`,
    );
  }
  return raw;
}

function migrateNode(node: NodeDef): NodeInstanceDef {
  const kind = node.kind as LegacyNodeKind;
  if (!Object.prototype.hasOwnProperty.call(LEGACY_NODE_KIND_MAPPING, kind)) {
    throw new TypeError(`migrateLegacyGraphDef：节点 '${node.id}' 的旧种类 '${String(node.kind)}' 未知`);
  }
  const mapped = LEGACY_NODE_KIND_MAPPING[kind];
  return {
    uid: node.id,
    prefabId: mapped.prefabId,
    primitive: mapped.primitive,
    overrides: buildOverrides(node, mapped.primitive),
    lifecycle: "active",
    execMode: "active",
  };
}

/**
 * 只写「旧图显式表达过」的字段，不臆造预制件默认值。
 * 字段写入顺序固定，保证同输入 ⇒ 同对象形状。
 */
function buildOverrides(node: NodeDef, primitive: NodePrimitive): Partial<NodeConfig> {
  const overrides: Partial<NodeConfig> = {};

  overrides.label = node.name ?? node.id;
  overrides.persona = node.persona;

  if (node.model !== undefined) overrides.model = node.model;
  // reader 的只读工具白名单优先于节点通用白名单（旧语义：声明即强制）。
  const tools = node.reader?.tools ?? node.tools;
  if (tools !== undefined) overrides.tools = [...tools];
  if (node.references !== undefined) overrides.references = [...node.references];
  if (node.maxTokens !== undefined) overrides.maxTokens = node.maxTokens;

  // 纯边界节点无工具；reader 强制只读（旧 ReaderConfig 的硬约束）。
  if (primitive === "source" || primitive === "sink") {
    overrides.toolMode = "none";
  } else if (node.kind === "reader") {
    overrides.toolMode = "readonly";
  }

  const contract = migrateOutputContract(node);
  if (contract !== undefined) overrides.outputContract = contract;

  if (node.white !== undefined) {
    const source: SourceNodeConfig = {};
    if (node.white.active !== undefined) source.active = node.white.active;
    if (node.white.defaultContent !== undefined) source.defaultContent = node.white.defaultContent;
    if (node.white.supply !== undefined) source.supply = node.white.supply;
    if (node.white.quota !== undefined) source.quota = node.white.quota;
    overrides.source = source;
  }

  if (node.black !== undefined && node.black.outputPath !== undefined) {
    overrides.sink = { outputPath: node.black.outputPath };
  }

  if (node.fanout !== undefined) {
    overrides.fanout = migrateFanout(node.fanout);
  }

  if (node.session !== undefined) {
    const session: SessionNodeConfig = {};
    if (node.session.persistent !== undefined) session.persistent = node.session.persistent;
    if (node.session.path !== undefined) session.path = node.session.path;
    overrides.session = session;
  }

  return overrides;
}

function migrateOutputContract(node: NodeDef): OutputContract | undefined {
  if (node.kind === "planner") {
    const toolName = node.planner?.tool ?? "submit_plan";
    return { mode: "plan_json", toolName };
  }
  if (node.kind === "inspector") {
    return { mode: "verdict", toolName: "judge_decision" };
  }
  // v1 助手（AI 产出结构化需求）显式 opt-in；空串等同未挂载。
  if (node.assistant?.tool !== undefined && node.assistant.tool !== "") {
    return { mode: "spec_json", toolName: node.assistant.tool };
  }
  return undefined;
}

function migrateFanout(fanout: NonNullable<NodeDef["fanout"]>): FanoutNodeConfig {
  const workerKind = fanout.worker.kind as LegacyNodeKind;
  if (!Object.prototype.hasOwnProperty.call(LEGACY_NODE_KIND_MAPPING, workerKind)) {
    throw new TypeError(`migrateLegacyGraphDef：fanout.worker.kind '${String(fanout.worker.kind)}' 未知`);
  }
  const workerOverrides: Partial<NodeConfig> = { persona: fanout.worker.persona };
  if (fanout.worker.tools !== undefined) workerOverrides.tools = [...fanout.worker.tools];
  if (fanout.worker.model !== undefined) workerOverrides.model = fanout.worker.model;

  const out: FanoutNodeConfig = {
    workerPrefabId: LEGACY_NODE_KIND_MAPPING[workerKind].prefabId,
    workerOverrides,
  };
  if (fanout.parallel !== undefined) out.parallel = fanout.parallel;
  if (fanout.join !== undefined) out.join = fanout.join;
  return out;
}

function migrateEdge(edge: EdgeDef): EdgeDefV2 {
  if (typeof edge.required !== "boolean") {
    throw new TypeError(
      `migrateLegacyGraphDef：边 '${edge.id}' 的 required 必须是布尔值，实际为 ${JSON.stringify(edge.required)}`,
    );
  }
  const from = requireNonEmptyString(edge.from, `edge '${edge.id}'.from`);
  const to = requireNonEmptyString(edge.to, `edge '${edge.id}'.to`);

  let kind: EdgeKind;
  if (edge.annotation === "reject") {
    kind = "reject";
  } else if (edge.annotation === undefined || edge.annotation === "data") {
    kind = edge.required ? "required" : "optional";
  } else {
    throw new TypeError(
      `migrateLegacyGraphDef：边 '${edge.id}' 的 annotation '${String(edge.annotation)}' 未知`,
    );
  }

  return {
    id: edge.id,
    from,
    to,
    kind,
    enabled: edge.enabled !== false,
  };
}
