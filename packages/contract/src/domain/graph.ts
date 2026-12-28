/**
 * @calcite/contract domain module — graph
 * Pure types and pure functions (zero Node/DOM/React runtime dependencies).
 */
import type { GraphDiagnostic } from "../index.ts";
import type { StaleReason, StaleStatus } from "./archive-and-vcs.ts";
import type { RuntimeNodeStatus } from "./execution.ts";
import type { MediaAttachment } from "./media-and-mounts.ts";
import type { BundleItem, NodeConfig, NodeExecMode, NodeGeometryBlueprint, NodeLifecycle, NodeOrientation, NodePrimitive, NodeShapeMode, PortDataType } from "./nodes.ts";
import type { NodeInstanceDef, NodePrefabDef } from "./prefabs.ts";

// ═══════════════════════════════════════════════════════════
// 2.3 线关系、共享黑板与图包拓扑
// ═══════════════════════════════════════════════════════════

/** 6 种核心线关系（Wave 29 新增确定性控制流回环边 "return"）。 */
export type EdgeKind =
  | "required" // 必达数据/控制流（参与 AND Barrier）
  | "optional" // 可选数据流：不参与 Barrier，上游完成即自动投递（旧图 optional 边的正式语义）
  | "conditional" // 条件分支流（命中 route 才传递，支持 XOR 汇聚与惰性求值）
  | "reject" // 打回回流线（仅 judge/script/gate 触发，不参与 Barrier）
  | "error" // 异常兜底线（重试耗尽后路由至降级/排障/人工闸门）
  | "return"; // W29：确定性控制流回环/状态跳转（不参与 Barrier，禁止指向 sink/主动 source，默认拦截 Agent 回环）

/** W29：return 边专属回环策略（挂载于 EdgeDefV2.returnPolicy）。 */
export interface ReturnEdgePolicy {
  /** 回环重置模式："warm" 保留常驻进程/浏览器仅重置逻辑节点（默认）；"cold" 连同范围内常驻服务一并重启。 */
  resetMode: "warm" | "cold";
  /** 单条 return 边最大触发次数（默认 100；显式勾选 continuous 时可置 0 表示不限，但须设 cooldownMs >= 100）。 */
  maxIterations?: number;
  /** 每次回环前冷却退避毫秒（默认 0；continuous 模式强制 >= 100ms 防止 100% CPU 空转）。 */
  cooldownMs?: number;
  /** 是否允许无上限持续回环（运行时自动保持存活直至手动停止，需配合 cooldownMs >= 100）。 */
  continuous?: boolean;
  /** 显式放行包含 Agent 节点的回环（默认 false：诊断器阻断，引导 AI 循环使用指挥官/督察或 reject）。 */
  allowAgentInLoop?: boolean;
}

/**
 * RT-2：边级声明式载荷变换配置（纯函数、零 LLM 成本，挂于 EdgeDefV2.transform）。
 * - jsonPath：从上游 JSON 文本/对象中抽取字段（支持点路径、下标 `[0]` 与通配 `[*]`，如 `scenes[0].imagePrompt` / `scenes[*].prompt`）；
 * - template：模板插值（支持 `{{value}}` 与当前/根对象字段 `{{field}}` / `{{nested.field}}`）；
 * - pickAttachments：按媒体模态过滤透传附件（`"all" | "image" | "video" | "audio" | "none"`）；
 * - fallback：抽取结果缺失或为空时回退的默认值。
 */
export interface EdgeTransformConfig {
  jsonPath?: string;
  template?: string;
  pickAttachments?: "all" | "image" | "video" | "audio" | "none";
  fallback?: string;
}

export interface EdgeTransformResult {
  content: string;
  attachments: MediaAttachment[];
  bundleItems?: BundleItem[];
  transformed: boolean;
  dataType?: PortDataType;
}

/** 规范化边级变换配置（剔除 undefined / 空白无效字段；若无任何有效配置则返回 undefined）。 */
export function normalizeEdgeTransform(transform?: EdgeTransformConfig): EdgeTransformConfig | undefined {
  if (!transform || typeof transform !== "object") return undefined;
  const out: EdgeTransformConfig = {};
  if (typeof transform.jsonPath === "string" && transform.jsonPath.trim().length > 0) {
    out.jsonPath = transform.jsonPath.trim();
  }
  if (typeof transform.template === "string" && transform.template.length > 0) {
    out.template = transform.template;
  }
  if (
    transform.pickAttachments === "all" ||
    transform.pickAttachments === "image" ||
    transform.pickAttachments === "video" ||
    transform.pickAttachments === "audio" ||
    transform.pickAttachments === "none"
  ) {
    out.pickAttachments = transform.pickAttachments;
  }
  if (typeof transform.fallback === "string") {
    out.fallback = transform.fallback;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

type JsonPathToken =
  | { kind: "prop"; key: string }
  | { kind: "index"; index: number }
  | { kind: "wildcard" };

const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function tokenizeEdgeJsonPath(rawPath: string): JsonPathToken[] {
  let expr = rawPath.trim();
  if (expr === "$") return [];
  if (expr.startsWith("$.")) expr = expr.slice(2);
  else if (expr.startsWith("$[")) expr = expr.slice(1);
  const tokens: JsonPathToken[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (ch === ".") {
      i += 1;
      continue;
    }
    if (ch === "[") {
      const closeIdx = expr.indexOf("]", i + 1);
      if (closeIdx === -1) break;
      const inner = expr.slice(i + 1, closeIdx).trim();
      if (inner === "*") {
        tokens.push({ kind: "wildcard" });
      } else if (
        (inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2) ||
        (inner.startsWith("'") && inner.endsWith("'") && inner.length >= 2)
      ) {
        tokens.push({ kind: "prop", key: inner.slice(1, -1) });
      } else if (/^-?\d+$/.test(inner)) {
        tokens.push({ kind: "index", index: Number(inner) });
      } else if (inner.length > 0) {
        tokens.push({ kind: "prop", key: inner });
      }
      i = closeIdx + 1;
      continue;
    }
    let end = i;
    while (end < expr.length && expr[end] !== "." && expr[end] !== "[") end += 1;
    const key = expr.slice(i, end).trim();
    if (key === "*") {
      tokens.push({ kind: "wildcard" });
    } else if (key.length > 0) {
      tokens.push({ kind: "prop", key });
    }
    i = end;
  }
  return tokens;
}

/** 纯函数 JSONPath 求值：支持点路径、数组正负下标与通配 `[*]`，免疫原型链污染。 */
export function evaluateEdgeJsonPath(
  root: unknown,
  expr: string,
): { found: boolean; value: unknown; isWildcard: boolean } {
  const tokens = tokenizeEdgeJsonPath(expr);
  if (tokens.length === 0) {
    return { found: root !== undefined, value: root, isWildcard: false };
  }
  let isWildcard = false;
  let current: unknown[] = [root];
  let matchedContainer = true;

  for (const tok of tokens) {
    const next: unknown[] = [];
    for (const item of current) {
      if (item === null || item === undefined || typeof item !== "object") continue;
      if (tok.kind === "wildcard") {
        isWildcard = true;
        if (Array.isArray(item)) {
          for (const el of item) next.push(el);
        } else {
          for (const val of Object.values(item as Record<string, unknown>)) next.push(val);
        }
      } else if (tok.kind === "index") {
        if (!Array.isArray(item)) continue;
        const idx = tok.index < 0 ? item.length + tok.index : tok.index;
        if (idx >= 0 && idx < item.length) next.push(item[idx]);
      } else {
        if (FORBIDDEN_PATH_KEYS.has(tok.key)) continue;
        if (!Array.isArray(item) && Object.prototype.hasOwnProperty.call(item, tok.key)) {
          const val = (item as Record<string, unknown>)[tok.key];
          if (val !== undefined) next.push(val);
        }
      }
    }
    current = next;
    if (current.length === 0) {
      matchedContainer = tok.kind === "wildcard";
      break;
    }
  }

  if (isWildcard) {
    return {
      found: current.length > 0,
      value: matchedContainer || current.length > 0 ? current : undefined,
      isWildcard: true,
    };
  }
  if (current.length === 0 || current[0] === undefined) {
    return { found: false, value: undefined, isWildcard: false };
  }
  return { found: true, value: current[0], isWildcard: false };
}

function tryParseEdgeJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fenced && fenced[1]) {
      try {
        return { ok: true, value: JSON.parse(fenced[1].trim()) };
      } catch {
        return { ok: false };
      }
    }
    return { ok: false };
  }
}

function stringifyEdgeValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

/** 按 `pickAttachments` 策略过滤边上传输的媒体附件列表。 */
export function filterEdgeAttachments(
  attachments: readonly MediaAttachment[] | undefined,
  pick?: EdgeTransformConfig["pickAttachments"],
): MediaAttachment[] {
  const list = attachments ? [...attachments] : [];
  if (!pick || pick === "all") return list;
  if (pick === "none") return [];
  const prefix = `${pick}/`;
  return list.filter(
    (att) =>
      att.kind === pick ||
      (typeof att.mimeType === "string" && att.mimeType.toLowerCase().startsWith(prefix)),
  );
}

/**
 * 纯函数执行 `EdgeDefV2.transform`：
 * 1. `jsonPath` 抽取（支持点路径、`[idx]`、`[*]` 通配）；
 * 2. 缺失/空值回退 `fallback`；
 * 3. `template` 模板插值（`{{value}}` 与 `{{field}}` / `{{nested.field}}`）；
 * 4. `pickAttachments` 过滤附件（同步过滤 `bundleItems[].attachments`）。
 */
export function evaluateEdgeTransform(
  rawContent: string,
  rawAttachments: readonly MediaAttachment[] | undefined,
  transform: EdgeTransformConfig | undefined,
  rawBundleItems?: readonly BundleItem[],
): EdgeTransformResult {
  const norm = normalizeEdgeTransform(transform);
  const baseAttachments = rawAttachments ? [...rawAttachments] : [];
  if (!norm) {
    return {
      content: rawContent,
      attachments: baseAttachments,
      ...(rawBundleItems !== undefined ? { bundleItems: [...rawBundleItems] } : {}),
      transformed: false,
    };
  }

  const parsedRoot = norm.jsonPath || norm.template ? tryParseEdgeJson(rawContent) : { ok: false as const };
  let extractedValue: unknown = parsedRoot.ok ? parsedRoot.value : rawContent;
  let valueStr = rawContent;
  let inferredDataType: PortDataType | undefined;

  if (norm.jsonPath) {
    if (parsedRoot.ok) {
      const hit = evaluateEdgeJsonPath(parsedRoot.value, norm.jsonPath);
      if (hit.found && hit.value !== null && hit.value !== undefined) {
        extractedValue = hit.value;
        valueStr = stringifyEdgeValue(hit.value);
        if (typeof hit.value === "object") {
          inferredDataType = "json";
        } else {
          inferredDataType = "text";
        }
      } else {
        extractedValue = undefined;
        valueStr = hit.isWildcard && hit.value !== undefined && norm.fallback === undefined ? "[]" : "";
        if (valueStr === "[]") inferredDataType = "json";
      }
    } else {
      extractedValue = undefined;
      valueStr = "";
    }
    if (valueStr === "" && norm.fallback !== undefined) {
      valueStr = norm.fallback;
      inferredDataType = "text";
    }
  } else if (valueStr === "" && norm.fallback !== undefined) {
    valueStr = norm.fallback;
  }

  let finalContent = valueStr;
  if (norm.template !== undefined) {
    let placeholderCount = 0;
    let resolvedCount = 0;
    const rendered = norm.template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, rawKey: string) => {
      placeholderCount += 1;
      const key = rawKey.trim();
      if (key === "value") {
        if (valueStr !== "") resolvedCount += 1;
        return valueStr;
      }
      if (extractedValue !== null && typeof extractedValue === "object") {
        const subHit = evaluateEdgeJsonPath(extractedValue, key);
        if (subHit.found && subHit.value !== null && subHit.value !== undefined) {
          const s = stringifyEdgeValue(subHit.value);
          if (s !== "") resolvedCount += 1;
          return s;
        }
      }
      if (parsedRoot.ok && parsedRoot.value !== null && typeof parsedRoot.value === "object") {
        const rootHit = evaluateEdgeJsonPath(parsedRoot.value, key);
        if (rootHit.found && rootHit.value !== null && rootHit.value !== undefined) {
          const s = stringifyEdgeValue(rootHit.value);
          if (s !== "") resolvedCount += 1;
          return s;
        }
      }
      return "";
    });
    if (placeholderCount > 0 && resolvedCount === 0 && norm.fallback !== undefined) {
      finalContent = norm.fallback;
    } else if (rendered === "" && norm.fallback !== undefined) {
      finalContent = norm.fallback;
    } else {
      finalContent = rendered;
    }
    inferredDataType = "text";
  }

  const nextAttachments = filterEdgeAttachments(baseAttachments, norm.pickAttachments);
  const nextBundleItems =
    rawBundleItems !== undefined
      ? norm.pickAttachments !== undefined && norm.pickAttachments !== "all"
        ? rawBundleItems.map((item) => {
            const filtered = filterEdgeAttachments(item.attachments, norm.pickAttachments);
            return {
              ...item,
              ...(filtered.length > 0 ? { attachments: filtered } : { attachments: undefined }),
            };
          })
        : [...rawBundleItems]
      : undefined;

  return {
    content: finalContent,
    attachments: nextAttachments,
    ...(nextBundleItems !== undefined ? { bundleItems: nextBundleItems } : {}),
    transformed: true,
    ...(inferredDataType !== undefined ? { dataType: inferredDataType } : {}),
  };
}

/**
 * v2 边定义。
 * 命名：v1 已有 `EdgeDef`（required + annotation），v2 语义不同，
 * 故导出为 `EdgeDefV2`，`index.ts` 保留 v1 `EdgeDef` 原名不动。
 */
export interface EdgeDefV2 {
  id: string;
  /** source nodeUid。 */
  from: string;
  /** target nodeUid。 */
  to: string;
  /** W8-1：源节点具名输出端口 ID（空则走默认主出口）。 */
  fromPort?: string;
  /** W8-1：目标节点具名输入端口 ID（空则走默认入口 "in"）。 */
  toPort?: string;
  kind: EdgeKind;
  /** conditional 边必填：匹配 judge/script 返回的 route 名称，或 "*" 默认分支。 */
  conditionRoute?: string;
  /** W29：return 边专属回环控制策略。 */
  returnPolicy?: ReturnEdgePolicy;
  /** RT-2：可选边级声明式载荷变换（零 LLM 成本抽取/模板插值/附件过滤）。 */
  transform?: EdgeTransformConfig;
  /** 可选标签（展示在连线中点）。 */
  label?: string;
  enabled: boolean;
  /** archive_node 禁边来源节点 uid；restore_node 据此精确复原（不误开用户手动禁用的边）。 */
  archivedByNode?: string;
}

/** 图级共享黑板槽位声明（W30 升级：新增 messages 类型与字段级 Reducer）。 */
export type BlackboardValueType = "markdown" | "json" | "file_list" | "messages";

/** W30：黑板字段级归并策略（对应 LangGraph StateGraph Reducer）。 */
export type BlackboardReducerKind = "replace" | "append" | "append_by_id" | "merge_shallow";

/** W30：图级标准工具调用请求结构（agent-llm-step → tool-node 协议）。 */
export interface GraphToolCallRequest {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** W30：黑板 `messages` 槽位标准消息记录（兼容 `append_by_id` = `add_messages` 幂等归并）。 */
export interface GraphMessageRecord {
  id: string;
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  toolCallId?: string;
  toolCalls?: GraphToolCallRequest[];
  createdAt?: number;
  meta?: Record<string, unknown>;
}

/**
 * W30：纯函数黑板字段级 Reducer（零副作用、可确定性重放）。
 * - `replace`（默认）：直接覆写为 incoming；
 * - `append`：数组尾部追加（支持标量/数组输入）；
 * - `append_by_id`：按对象 `id` 字段幂等覆盖或追加（即 LangGraph `add_messages` 语义）；
 * - `merge_shallow`：纯对象顶层浅合并。
 */
export function applyBlackboardReducer(
  prev: unknown,
  incoming: unknown,
  reducer: BlackboardReducerKind = "replace",
): unknown {
  if (reducer === "replace" || prev === undefined) {
    if (reducer === "append" || reducer === "append_by_id") {
      return Array.isArray(incoming) ? [...incoming] : incoming === undefined ? [] : [incoming];
    }
    return incoming;
  }
  if (reducer === "append") {
    const base = Array.isArray(prev) ? [...prev] : [prev];
    const items = Array.isArray(incoming) ? incoming : [incoming];
    return [...base, ...items];
  }
  if (reducer === "append_by_id") {
    const base = Array.isArray(prev) ? [...prev] : [prev];
    const items = Array.isArray(incoming) ? incoming : [incoming];
    const indexById = new Map<string, number>();
    for (let i = 0; i < base.length; i += 1) {
      const item = base[i];
      if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
        indexById.set((item as { id: string }).id, i);
      }
    }
    for (const item of items) {
      if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
        const id = (item as { id: string }).id;
        const existingIdx = indexById.get(id);
        if (existingIdx !== undefined) {
          base[existingIdx] = item;
        } else {
          indexById.set(id, base.length);
          base.push(item);
        }
      } else {
        base.push(item);
      }
    }
    return base;
  }
  if (reducer === "merge_shallow") {
    const prevObj = prev && typeof prev === "object" && !Array.isArray(prev) ? (prev as Record<string, unknown>) : {};
    const nextObj =
      incoming && typeof incoming === "object" && !Array.isArray(incoming)
        ? (incoming as Record<string, unknown>)
        : {};
    return { ...prevObj, ...nextObj };
  }
  return incoming;
}

export interface BlackboardSlotDef {
  /** 如 "project_spec" / "coding_rules" / "open_issues" / "messages"。 */
  key: string;
  title: string;
  description?: string;
  valueType: BlackboardValueType;
  /** W30：字段级归并策略（缺省 "replace"；messages 推荐 "append_by_id"）。 */
  reducer?: BlackboardReducerKind;
  initialValue?: unknown;
  /** W29：持久图跨重启保留该槽位值（默认 false）。 */
  persistAcrossRuns?: boolean;
}

/** 单次运行费用/时长预算。 */
export interface CostBudget {
  /** 单次运行费用上限，超额挂起至人工确认。 */
  maxUsd?: number;
  /** 单次运行总 Token 上限。 */
  maxTotalTokens?: number;
  /** 单次运行最长耗时。 */
  maxDurationMs?: number;
}

/** 轻拓扑真相（存于 .calcite/graphs/<graphId>/graph.json）。 */
export interface GraphTopologyDef {
  schemaVersion: 2;
  id: string;
  name: string;
  description?: string;
  /** 图的质量档位/用途标签，方便双核工作台按场景选图。 */
  profileTags: string[];
  version: number;
  maxLoopCount: number;
  defaultBudget?: CostBudget;
  blackboard: Record<string, BlackboardSlotDef>;
  nodes: Record<string, NodeInstanceDef>;
  edges: Record<string, EdgeDefV2>;
  /** 旧图迁移时原样保留的自定义元数据（v2 不使用其语义）。 */
  metadata?: Record<string, unknown>;
}

// ── 纯 UI 布局层（layout.json；绝不参与逻辑哈希） ──

export interface NodeLayoutEntry {
  x: number;
  y: number;
  w: number;
  h: number;
  /** W8-3：方格形态（标准卡 / 媒体满幅画框 / 紧凑件 / 菱形）。 */
  shape?: NodeShapeMode;
  /** W8-3：端口拓扑朝向（0 / 90 / 180 / 270°）。 */
  orientation?: NodeOrientation;
  /** W8-3：媒体画框独立画面旋转（0 / 90 / 180 / 270°）。 */
  mediaRotation?: NodeOrientation;
  /** W8-3：媒体画框锁定宽高比（如 "16/9" / "9/16" / "1/1"）。 */
  aspectRatio?: string;
  /** W13：节点自定义主题强调色（纯视觉，不参与逻辑哈希）。 */
  accentColor?: string;
  /** W13：节点自定义卡片底色（纯视觉，不参与逻辑哈希）。 */
  surfaceColor?: string;
  /** W13：节点自定义圆角（px，0..32）。 */
  borderRadius?: number;
  /** W13：是否在卡片边缘常显输入/输出端口名称标签。 */
  showPortLabels?: boolean;
  /** ComfyUI 风格单行折叠态（保留端口手柄与标题，收起卡片主体）。 */
  collapsed?: boolean;
  /** Node v2：实例级白模覆写（一般沿用预制件 geometry）。 */
  geometry?: NodeGeometryBlueprint;
  /** Node v2：主画布现场手动拉伸该单个实体产生的弹性格数增量（不污染预制件预设）。 */
  gridResizeDelta?: { cols?: number; rows?: number };
}

export interface CanvasGroupLayout {
  id: string;
  label: string;
  rect: { x: number; y: number; w: number; h: number };
  color?: string;
}

export interface ViewportState {
  tx: number;
  ty: number;
  scale: number;
}

/** 纯 UI 坐标/分组框/折线点（存于 layout.json，不污染执行逻辑与哈希）。 */
export interface GraphLayoutDef {
  schemaVersion: 1;
  graphId: string;
  nodes: Record<string, NodeLayoutEntry>;
  groups?: Record<string, CanvasGroupLayout>;
  viewport?: ViewportState;
  /** 连线折线点：edgeId → 折点列表。 */
  edgePoints?: Record<string, Array<{ x: number; y: number }>>;
}

// ── 工作区多图包索引（workspace.json） ──

/** 工作区图包注册表中的一条图包条目。 */
export interface WorkspaceCatalogEntry {
  graphId: string;
  name: string;
  description?: string;
  profileTags: string[];
  /** 当前轻拓扑版本号。 */
  version: number;
  /** 相对 .calcite/graphs 的目录名；缺省 = graphId。 */
  dir?: string;
  updatedAt?: number;
}

/** 工作区元数据 + 图包注册表 + 默认图包。 */
export interface WorkspaceCatalog {
  schemaVersion: 2;
  activeGraphId?: string;
  graphs: Record<string, WorkspaceCatalogEntry>;
  createdAt?: number;
  updatedAt?: number;
}

// ═══════════════════════════════════════════════════════════
// 3.2 图编辑内核（GraphEditor / 原子 ops）
// ═══════════════════════════════════════════════════════════

export type GraphOp =
  | { op: "instantiate_prefab"; uid?: string; prefabId: string; overrides?: Partial<NodeConfig> }
  | { op: "add_custom_node"; uid?: string; primitive: NodePrimitive; config: NodeConfig }
  | {
      op: "patch_node_overrides";
      uid: string;
      patch: Partial<NodeConfig>;
      unsetFields?: Array<keyof NodeConfig>;
    }
  | { op: "set_node_exec_mode"; uid: string; execMode: NodeExecMode }
  | { op: "archive_node"; uid: string; reason?: string }
  | { op: "restore_node"; uid: string }
  | { op: "purge_node_hard"; uid: string; confirmUid: string }
  | { op: "add_edge"; edge: EdgeDefV2 }
  | { op: "update_edge"; id: string; patch: Partial<Omit<EdgeDefV2, "id">> }
  | { op: "delete_edge"; id: string }
  | { op: "upsert_blackboard_slot"; slot: BlackboardSlotDef }
  | { op: "delete_blackboard_slot"; key: string }
  | {
      op: "update_graph_meta";
      patch: Partial<
        Pick<
          GraphTopologyDef,
          "name" | "description" | "profileTags" | "maxLoopCount" | "defaultBudget"
        >
      >;
    }
  | {
      op: "group_to_subgraph";
      nodeUids: string[];
      newGraphId: string;
      subgraphNodeUid?: string;
    }
  | {
      op: "rebind_node_prefab";
      uid: string;
      /** 目标预制件 ID；undefined 表示解绑为自定义节点（Unpack）。 */
      prefabId?: string;
      /** 为 true 时自动清理与新预制件解析默认值相同的 overrides（默认 true）。 */
      clearMatchingOverrides?: boolean;
    };

export interface GraphApplyRequest {
  baseVersion: number;
  idempotencyKey: string;
  ops: GraphOp[];
  message?: string;
  /**
   * 写入语义：
   * - `"version"`（默认）：追加不可变版本（versions/<v+1>.json），版本号 +1；
   * - `"minor"`：就地小变化（覆盖 graph.json，版本号不变），只追加 versions/minor.jsonl 记录。
   *   仅用户显式动作才应使用 `"version"`（AI 迭代 / 后台修正一律走 minor）。
   */
  mode?: "version" | "minor";
}

export type GraphApplyResult =
  | {
      ok: true;
      version: number;
      graph: GraphTopologyDef;
      warnings: GraphDiagnostic[];
      deduplicated: boolean;
      /** 本次为「小变化」：未生成新版本，版本号保持不变。 */
      minor?: boolean;
      /** 小变化序号（versions/minor.jsonl 中的 seq）。 */
      minorSeq?: number;
    }
  | {
      ok: false;
      code: 409;
      baseVersion: number;
      currentVersion: number;
      message: string;
    }
  | {
      ok: false;
      code: 422;
      diagnostics: GraphDiagnostic[];
      message: string;
    };

// ═══════════════════════════════════════════════════════════
// 3.2 编译产物（ExecutionPlan v2）
// ═══════════════════════════════════════════════════════════

export interface CompiledNodePlan {
  uid: string;
  primitive: NodePrimitive;
  prefabId?: string;
  execMode: NodeExecMode;
  /** 经 PrefabRegistry 合成后的最终只读配置。 */
  config: NodeConfig;
  /** 供 StalenessEngine 直接消费。 */
  configHash: string;
  /** 实例创建/上次同步时绑定的预制件版本（StalenessEngine 的 prefab_updated 直接消费）。 */
  syncedPrefabVersion?: number;
  /** 全部启用入边 ID。 */
  incoming: string[];
  /** 全部启用出边 ID。 */
  outgoing: string[];
  /** 参与 AND/XOR/ANY 汇合的入边（排除 reject & error）。 */
  barrierIncoming: string[];
  /** 会触发本节点 forceReady 的打回入边。 */
  rejectIncoming: string[];
  /** 本节点可发出的打回出边。 */
  rejectOutgoing: string[];
  /** 本节点失败耗尽后的异常出边。 */
  errorOutgoing: string[];
  /** W29：指向本节点的确定性控制流回环入边。 */
  returnIncoming?: string[];
  /** W29：由本节点发出的确定性控制流回环出边。 */
  returnOutgoing?: string[];
  /** routeName → edgeIds[]。 */
  conditionalOutgoing: Record<string, string[]>;
  /** routeName → 自动提取的下游目标节点标题与职责摘要（供神经门控路由官零配置语义打分）。 */
  outgoingRouteHints?: Record<string, string>;
}

/**
 * v2 编译计划。
 * 命名：v1 已有 `ExecutionPlan`（stages/nodes 数组），v2 语义不同，
 * 故导出为 `ExecutionPlanV2`，`index.ts` 保留 v1 `ExecutionPlan` 原名不动。
 */
export interface ExecutionPlanV2 {
  graphId: string;
  version: number;
  maxLoopCount: number;
  defaultBudget?: CostBudget;
  blackboard: Record<string, BlackboardSlotDef>;
  nodes: Record<string, CompiledNodePlan>;
  edges: Record<string, EdgeDefV2>;
  /** 正向拓扑分层（用于标脏单趟传播）。 */
  topoOrder: string[];
  /** 反向邻接表（用于 run_to_node 与惰性求值祖先追溯）。 */
  reverseAdj: Record<string, string[]>;
  /** 正向数据邻接表（用于 replay_from_node 与 clearNodes 下游波及）。 */
  forwardAdj: Record<string, string[]>;
  /** W21-6：成环的 conditional 回边 ID 集合（不计入正向 DAG 拓扑序与 run_to_node 祖先追溯）。 */
  backEdgeIds?: string[];
  /** 条件悬挂子图映射：edgeId → 仅通过该条件边可达的专属节点集合。 */
  exclusiveBranchNodes: Record<string, string[]>;
  /**
   * REJECT 路径重置表（根治 P0-07）：edgeId → 从 reject 目标到 judge 之间
   * 需要一并重置为 idle 的中间节点集合（不含目标与 judge）。
   */
  rejectResetSubgraph?: Record<string, string[]>;
  /**
   * W29：RETURN 回环路径重置表：edgeId → 从 return 目标到起点之间
   * 需要一并重置为 idle 的中间节点集合（不含目标与起点）。
   */
  returnResetSubgraph?: Record<string, string[]>;
}


// ═══════════════════════════════════════════════════════════
// 6 画布映射与 Copilot 提案
// ═══════════════════════════════════════════════════════════

export interface CanvasNode {
  uid: string;
  label: string;
  primitive: NodePrimitive;
  prefabId?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  execMode: NodeExecMode;
  lifecycle: NodeLifecycle;
  staleStatus: StaleStatus;
  staleReasons: StaleReason[];
  /** >0 时节点角标亮蓝点（Unity Override 提示）。 */
  overrideCount: number;
  /** syncedPrefabVersion < prefab.version。 */
  prefabOutdated: boolean;
  pinned: boolean;
  latestEntry?: number;
  lastCostUsd?: number;
  liveRunStatus?: RuntimeNodeStatus;
}

export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  conditionRoute?: string;
  label?: string;
  enabled: boolean;
  /** 运行态正在投递时开启 stroke-dashoffset 流动。 */
  animated: boolean;
}

/** 画布无法无损展示的扩展字段（显式上报，不静默丢弃）。 */
export interface CanvasMappingGap {
  path: string;
  reason: string;
}

export interface CanvasScene {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  gaps: CanvasMappingGap[];
  /** 归档节点抽屉（不污染主画布；diffCanvasToOps 需一并纳入判定）。 */
  archivedDrawer: CanvasNode[];
}

/** AI 副驾驶提案：只含可预览、可校验的 GraphOp，绝不直接落盘。 */
export interface CopilotProposal {
  id: string;
  summary: string;
  ops: GraphOp[];
  /** 预先通过 GraphEditor.validate() 验证过的诊断结果。 */
  diagnostics: GraphDiagnostic[];
  /** 涉及新建的预制件草稿（如需）。 */
  suggestedPrefabs?: NodePrefabDef[];
}

