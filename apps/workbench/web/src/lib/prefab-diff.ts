/**
 * W2-4 · Unity Prefab 继承链解析、21 字段 Schema 与智能 Config Diff（纯函数）。
 */
import type { NodeConfig, NodeInstance, Prefab, Primitive } from "../types.ts";

/**
 * 浏览器端标脏配置字段白名单（46 键），与 `packages/contract/src/hashed-config-keys.ts` 保持 1:1 同步。
 */
export const HASHED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "persona",
  "model",
  "provider",
  "thinkingLevel",
  "maxTokens",
  "toolMode",
  "tools",
  "references",
  "cabinetMounts",
  "outputContract",
  "joinPolicy",
  "blackboardReads",
  "blackboardWrites",
  "source",
  "trigger",
  "sink",
  "script",
  "gate",
  "subgraph",
  "nodeClass",
  "mediaGen",
  "bundleOps",
  "knowledge",
  "collection",
  "sharedNode",
  "verifier",
  "wiring",
  "fanout",
  "mountGrants",
  "ports",
  "mcpServers",
  "cliToolKits",
  "knowledgeAccess",
  "specCarrierPath",
  "exposedControls",
  "paramValues",
  "socketizedParams",
  "toolPromptOverrides",
  "browser",
  "desktop",
  "authority",
  "assistantProxy",
  "appSpecialist",
  "decisionGate",
  "attentionJoin",
  "commander",
]);

export const HASHED_CONFIG_KEY_LIST: readonly string[] = Object.freeze([...HASHED_CONFIG_KEYS]);

export interface NodeConfigFieldSchema {
  /** 字段路径（嵌套用 `.` 分隔），同时也是唯一 key。 */
  path: string;
  label: string;
  group: 1 | 2 | 3 | 4;
  groupLabel: string;
  control: string;
  /** 修改此项是否会触发下游标脏（对齐后端白名单）。 */
  hashed: boolean;
  /** 清空值语义：unsetFields / 直接写 / 独立 op。 */
  clearSemantics: "unset" | "direct" | "exec_op";
  /** 空串是否必须走 unsetFields（model/provider）。 */
  emptyUnset?: boolean;
  /**
   * Wave 7：该字段只对特定原语展示（单一事实源 = node-kind-registry 派生）。
   * 缺省表示对所有原语可见。
   */
  showWhen?: (primitive: Primitive) => boolean;
}

const GROUP = {
  1: "① 基础身份",
  2: "② 工具与隔离",
  3: "③ 流程与共享数据",
  4: "④ 专属设置",
} as const;

/** 21 个 Inspector 控件元数据（顺序即 UI 展示顺序）。 */
export const NODE_CONFIG_SCHEMA: readonly NodeConfigFieldSchema[] = Object.freeze([
  { path: "label", label: "显示名称", group: 1, groupLabel: GROUP[1], control: "input", hashed: false, clearSemantics: "unset" },
  { path: "persona", label: "核心指令", group: 1, groupLabel: GROUP[1], control: "textarea", hashed: true, clearSemantics: "unset" },
  { path: "model", label: "模型", group: 1, groupLabel: GROUP[1], control: "input-datalist", hashed: true, clearSemantics: "unset", emptyUnset: true },
  { path: "provider", label: "服务商", group: 1, groupLabel: GROUP[1], control: "input", hashed: true, clearSemantics: "unset", emptyUnset: true },
  { path: "toolMode", label: "工具权限", group: 2, groupLabel: GROUP[2], control: "select", hashed: true, clearSemantics: "unset" },
  { path: "tools", label: "可用工具", group: 2, groupLabel: GROUP[2], control: "tag-input", hashed: true, clearSemantics: "unset" },
  { path: "workspaceIsolation", label: "文件隔离方式", group: 2, groupLabel: GROUP[2], control: "select", hashed: false, clearSemantics: "unset" },
  { path: "snapshotBeforeRun", label: "运行前自动备份", group: 2, groupLabel: GROUP[2], control: "checkbox", hashed: false, clearSemantics: "unset" },
  { path: "references", label: "参考资料", group: 2, groupLabel: GROUP[2], control: "textarea-list", hashed: true, clearSemantics: "unset" },
  { path: "joinPolicy", label: "多路等待方式", group: 3, groupLabel: GROUP[3], control: "select", hashed: true, clearSemantics: "unset" },
  { path: "retry.maxAttempts", label: "最大重试次数", group: 3, groupLabel: GROUP[3], control: "number", hashed: false, clearSemantics: "unset" },
  { path: "retry.backoffMs", label: "重试等待时间（毫秒）", group: 3, groupLabel: GROUP[3], control: "number", hashed: false, clearSemantics: "unset" },
  { path: "outputContract.mode", label: "输出格式", group: 3, groupLabel: GROUP[3], control: "select", hashed: true, clearSemantics: "unset" },
  { path: "outputContract.acceptance", label: "验收标准", group: 3, groupLabel: GROUP[3], control: "textarea-list", hashed: true, clearSemantics: "unset" },
  { path: "outputContract.routes", label: "可选分支", group: 3, groupLabel: GROUP[3], control: "tag-input", hashed: true, clearSemantics: "unset" },
  { path: "blackboardReads", label: "读取共享变量", group: 3, groupLabel: GROUP[3], control: "tag-input", hashed: true, clearSemantics: "unset" },
  { path: "blackboardWrites", label: "写入共享变量", group: 3, groupLabel: GROUP[3], control: "tag-input", hashed: true, clearSemantics: "unset" },
  { path: "script", label: "脚本配置", group: 4, groupLabel: GROUP[4], control: "script-editor", hashed: true, clearSemantics: "unset" },
  { path: "gate", label: "人工确认设置", group: 4, groupLabel: GROUP[4], control: "gate-editor", hashed: true, clearSemantics: "unset" },
  {
    path: "source.mode",
    label: "素材模式",
    group: 4,
    groupLabel: GROUP[4],
    control: "select",
    hashed: true,
    clearSemantics: "unset",
    showWhen: (primitive) => primitive === "source",
  },
  {
    path: "source.defaultContent",
    label: "素材文本",
    group: 4,
    groupLabel: GROUP[4],
    control: "textarea",
    hashed: true,
    clearSemantics: "unset",
    showWhen: (primitive) => primitive === "source",
  },
  {
    path: "sink.outputPath",
    label: "输出路径",
    group: 4,
    groupLabel: GROUP[4],
    control: "input",
    hashed: true,
    clearSemantics: "unset",
    showWhen: (primitive) => primitive === "sink",
  },
  {
    path: "sink.format",
    label: "输出格式",
    group: 4,
    groupLabel: GROUP[4],
    control: "select",
    hashed: true,
    clearSemantics: "unset",
    showWhen: (primitive) => primitive === "sink",
  },
  {
    path: "sink.previewMode",
    label: "预览方式",
    group: 4,
    groupLabel: GROUP[4],
    control: "select",
    hashed: true,
    clearSemantics: "unset",
    showWhen: (primitive) => primitive === "sink",
  },
  { path: "subgraph.targetGraphId", label: "关联子流程", group: 4, groupLabel: GROUP[4], control: "select", hashed: true, clearSemantics: "unset" },
  { path: "execMode", label: "运行开关", group: 4, groupLabel: GROUP[4], control: "segmented", hashed: false, clearSemantics: "exec_op" },
]);

export interface FieldInheritanceEntry {
  field: string;
  value: unknown;
  effectiveValue: unknown;
  inheritedFromPrefabId?: string;
  overridden: boolean;
  hashed: boolean;
}

/** 沿 extendsPrefabId 递归合并默认配置（visited 防环，最大深度 16），返回根→叶链。 */
export function resolvePrefabDefaults(
  prefabId: string | undefined,
  prefabsById: Record<string, Prefab>,
): { defaults: Partial<NodeConfig>; chain: Prefab[] } {
  if (!prefabId) return { defaults: {}, chain: [] };
  const chain: Prefab[] = [];
  const visited = new Set<string>();
  let cur: string | undefined = prefabId;
  while (cur && !visited.has(cur) && chain.length < 16) {
    visited.add(cur);
    const prefab: Prefab | undefined = prefabsById[cur];
    if (!prefab) break;
    chain.unshift(prefab);
    cur = prefab.extendsPrefabId;
  }

  const merged: Record<string, unknown> = {};
  for (const prefab of chain) {
    for (const [key, value] of Object.entries(prefab.defaults ?? {})) {
      if (value !== undefined) merged[key] = deepMergeConfigField(merged[key], value);
    }
  }
  return { defaults: merged as Partial<NodeConfig>, chain };
}

/** 逐字段继承来源（供 Inspector 展示预制件默认值与蓝条归属）。 */
export function computeFieldInheritance(
  node: NodeInstance,
  prefabsById: Record<string, Prefab>,
): Record<string, FieldInheritanceEntry> {
  const { defaults, chain } = resolvePrefabDefaults(node.prefabId, prefabsById);
  const effective = deepMergeConfigField(defaults, node.overrides) as Partial<NodeConfig>;
  const out: Record<string, FieldInheritanceEntry> = {};

  for (const schema of NODE_CONFIG_SCHEMA) {
    const root = schema.path.split(".")[0]!;
    const value = readPath(defaults as Record<string, unknown>, schema.path);
    let inheritedFromPrefabId: string | undefined;
    // 链上最后一层真正定义该字段的预制件即 owner。
    for (const prefab of chain) {
      if (readPath(prefab.defaults as Record<string, unknown>, schema.path) !== undefined) {
        inheritedFromPrefabId = prefab.id;
      }
    }
    const overridden =
      Object.prototype.hasOwnProperty.call(node.overrides, root) &&
      (schema.path === root ||
        readPath(node.overrides as Record<string, unknown>, schema.path) !== undefined);
    out[schema.path] = {
      field: schema.path,
      value,
      effectiveValue: readPath(effective as Record<string, unknown>, schema.path),
      ...(inheritedFromPrefabId ? { inheritedFromPrefabId } : {}),
      overridden,
      hashed: schema.hashed,
    };
  }
  return out;
}

export interface ConfigSaveOps {
  patch: Partial<NodeConfig>;
  unsetFields: Array<keyof NodeConfig>;
}

/**
 * 智能提交 diff：
 * - 与预制件默认值深相等（改回原值）→ unsetFields 清除蓝条；
 * - model/provider 空串 → unsetFields（绝不写 "" 污染）；
 * - 真正变化且不等于默认值 → patch。
 */
export function computeConfigSaveOps(
  draft: Partial<NodeConfig>,
  node: NodeInstance,
  inheritedDefaults: Partial<NodeConfig>,
): ConfigSaveOps {
  const patch: Partial<NodeConfig> = {};
  const unsetFields: Array<keyof NodeConfig> = [];
  const current = deepMergeConfigField(inheritedDefaults, node.overrides) as Partial<NodeConfig>;

  for (const key of Object.keys(draft) as Array<keyof NodeConfig>) {
    const value = draft[key];
    const defaultValue = inheritedDefaults[key];
    const overridden = Object.prototype.hasOwnProperty.call(node.overrides, key);

    if (value === undefined) {
      if (overridden) unsetFields.push(key);
      continue;
    }

    if ((key === "model" || key === "provider") && value === "") {
      if (overridden) unsetFields.push(key);
      continue;
    }

    if (canonicalDeepEqual(value, defaultValue)) {
      if (overridden) unsetFields.push(key);
      continue;
    }

    if (!canonicalDeepEqual(value, current[key])) {
      (patch as Record<string, unknown>)[key] = cloneJson(value);
    }
  }

  return { patch, unsetFields };
}

/** 受控嵌套对象浅合并；标量/数组整值覆盖。 */
export function deepMergeConfigField(
  base: unknown,
  patch: unknown,
): unknown {
  if (!isPlainObject(base) || !isPlainObject(patch)) return cloneJson(patch);
  const merged: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value === undefined) {
      delete merged[key];
      continue;
    }
    merged[key] = deepMergeConfigField(merged[key], value);
  }
  return merged;
}

/** 规范化深层比较：键序无关、忽略 undefined、数组保序。 */
export function canonicalDeepEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value) ?? null);
}

function normalize(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => normalize(item) ?? null);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const normalized = normalize((value as Record<string, unknown>)[key]);
    if (normalized !== undefined) out[key] = normalized;
  }
  return out;
}

function readPath(record: Record<string, unknown> | undefined, path: string): unknown {
  if (!record) return undefined;
  let cur: unknown = record;
  for (const part of path.split(".")) {
    if (!isPlainObject(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  if (value === undefined) return value;
  return structuredClone(value);
}
