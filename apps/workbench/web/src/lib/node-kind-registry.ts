/**
 * Wave 7 · W7-3 节点种类单一事实源（NODE_KIND_REGISTRY）。
 *
 * 设计目标：彻底消灭「素材 / 脚本 / 闸门 / 交付节点也显示模型下拉、核心 Prompt、工具开关」。
 * `Inspector.tsx` / `NodeFocusStudio.tsx` / `CalciteFlowNode.tsx` / `FlowCanvas.tsx`
 * 一律从这里读取能力开关与中文分组，禁止再各自硬编码 primitive 判断。
 */
import type { NodeClassId, NodeConfig, Prefab, Primitive } from "../types.ts";
import {
  SHARED_NODE_SPECS,
  getSharedNodeSpec,
  matchSharedNodeSpec,
} from "../../../../../packages/prefab/src/shared-node-specs.ts";

export { SHARED_NODE_SPECS, getSharedNodeSpec, matchSharedNodeSpec };

export type NodePaletteGroupKey =
  | "management"
  | "inputs"
  | "knowledge"
  | "triggers"
  | "agents"
  | "judges"
  | "scripts"
  | "control"
  | "outputs"
  | "custom";

export interface NodePaletteGroup {
  key: NodePaletteGroupKey;
  label: string;
  description: string;
  color: string;
}

/** 9+1 中文分组（顺序即节点库与预制件工厂展示顺序）。 */
export const PALETTE_GROUPS: readonly NodePaletteGroup[] = Object.freeze([
  { key: "management", label: "管理协助", description: "AI 助手、指挥官、需求助手与任务规划协调", color: "#7C3AED" },
  { key: "inputs", label: "输入与素材", description: "任务目标、文本片段、音视频、画板与网页素材", color: "#0EA5E9" },
  { key: "knowledge", label: "文档与知识库", description: "知识库、文件柜、RAG 检索、错题本、文档与数据表", color: "#B45309" },
  { key: "triggers", label: "感知与触发器", description: "监听外部事件、状态感知与自动唤醒下游流程", color: "#DB2777" },
  { key: "agents", label: "AI 角色", description: "会思考、会调用工具及绘图/操控的执行角色", color: "#2563EB" },
  { key: "judges", label: "评审与分支", description: "验收、质检、对比择优与带分支的评审路由", color: "#E11D48" },
  { key: "scripts", label: "脚本与工具", description: "直接执行内置数据处理工具、脚本与自动化测试", color: "#0D9488" },
  { key: "control", label: "流程控制", description: "人工闸门、封包分流、子流程与布线元件", color: "#F97316" },
  { key: "outputs", label: "预览与交付", description: "直接预览、保存文件与交付成果", color: "#10B981" },
  { key: "custom", label: "我的自定义", description: "你另存的工作区模板", color: "#64748B" },
]);

export const PALETTE_GROUP_KEYS: readonly NodePaletteGroupKey[] = Object.freeze(
  PALETTE_GROUPS.map((group) => group.key),
);

export interface NodeKindSpec {
  primitive: Primitive;
  /** 中文原语名（节点库与卡片摘要统一使用）。 */
  label: string;
  /** 一句话能力说明。 */
  description: string;
  groupKey: NodePaletteGroupKey;
  groupLabel: string;
  color: string;
  /** 卡片 / Inspector 的核心面板形态。 */
  corePanel: "source" | "ai" | "script" | "gate" | "sink" | "subgraph";
  showModel: boolean;
  showPersona: boolean;
  showTools: boolean;
  showAcceptance: boolean;
  showSourceEditor: boolean;
  showSinkEditor: boolean;
  showScriptEditor: boolean;
  showGateEditor: boolean;
  showMountGrants: boolean;
}

const groupLabelOf = (key: NodePaletteGroupKey): string =>
  PALETTE_GROUPS.find((group) => group.key === key)?.label ?? key;

const spec = (
  primitive: Primitive,
  fields: Omit<NodeKindSpec, "primitive" | "groupLabel">,
): NodeKindSpec => ({ primitive, ...fields, groupLabel: groupLabelOf(fields.groupKey) });

/**
 * 7 原语统一能力矩阵。
 * `source / script / gate / sink / subgraph` 一律不出现模型 / Prompt / 工具。
 */
export const NODE_KIND_REGISTRY: Readonly<Record<Primitive, NodeKindSpec>> = Object.freeze({
  source: spec("source", {
    label: "素材 / 资源",
    description: "提供任务目标、文本、图片或文件素材，不调用模型。",
    groupKey: "inputs",
    color: "#0EA5E9",
    corePanel: "source",
    showModel: false,
    showPersona: false,
    showTools: false,
    showAcceptance: false,
    showSourceEditor: true,
    showSinkEditor: false,
    showScriptEditor: false,
    showGateEditor: false,
    showMountGrants: false,
  }),
  worker: spec("worker", {
    label: "AI 角色",
    description: "带模型、核心指令与可用工具的执行角色。",
    groupKey: "agents",
    color: "#2563EB",
    corePanel: "ai",
    showModel: true,
    showPersona: true,
    showTools: true,
    showAcceptance: false,
    showSourceEditor: false,
    showSinkEditor: false,
    showScriptEditor: false,
    showGateEditor: false,
    showMountGrants: true,
  }),
  judge: spec("judge", {
    label: "验收 / 对比台",
    description: "按验收标准评审产出，并从 通过 / 打回 / 异常 分支路由。",
    groupKey: "judges",
    color: "#E11D48",
    corePanel: "ai",
    showModel: true,
    showPersona: true,
    showTools: true,
    showAcceptance: true,
    showSourceEditor: false,
    showSinkEditor: false,
    showScriptEditor: false,
    showGateEditor: false,
    showMountGrants: true,
  }),
  script: spec("script", {
    label: "工具与脚本",
    description: "直接执行内置数据处理工具、命令与测试，不消耗 AI 额度。",
    groupKey: "scripts",
    color: "#0D9488",
    corePanel: "script",
    showModel: false,
    showPersona: false,
    showTools: false,
    showAcceptance: false,
    showSourceEditor: false,
    showSinkEditor: false,
    showScriptEditor: true,
    showGateEditor: false,
    showMountGrants: false,
  }),
  gate: spec("gate", {
    label: "人工闸门",
    description: "在流程中暂停并等待人工批准 / 打回 / 分支确认。",
    groupKey: "control",
    color: "#F97316",
    corePanel: "gate",
    showModel: false,
    showPersona: false,
    showTools: false,
    showAcceptance: false,
    showSourceEditor: false,
    showSinkEditor: false,
    showScriptEditor: false,
    showGateEditor: true,
    showMountGrants: false,
  }),
  sink: spec("sink", {
    label: "交付 / 预览",
    description: "把上游产物直接预览或保存文件成交付成果。",
    groupKey: "outputs",
    color: "#10B981",
    corePanel: "sink",
    showModel: false,
    showPersona: false,
    showTools: false,
    showAcceptance: false,
    showSourceEditor: false,
    showSinkEditor: true,
    showScriptEditor: false,
    showGateEditor: false,
    showMountGrants: false,
  }),
  subgraph: spec("subgraph", {
    label: "引用产线",
    description: "把另一条产线引用为当前产线中的一个节点。",
    groupKey: "control",
    color: "#64748B",
    corePanel: "subgraph",
    showModel: false,
    showPersona: false,
    showTools: false,
    showAcceptance: false,
    showSourceEditor: false,
    showSinkEditor: false,
    showScriptEditor: false,
    showGateEditor: false,
    showMountGrants: false,
  }),
});

export function getNodeKindSpec(primitive: Primitive): NodeKindSpec {
  return NODE_KIND_REGISTRY[primitive] ?? NODE_KIND_REGISTRY.worker;
}

// ═══════════════════════════════════════════════════════════════════════
// Per-Class Node Architecture：12 个一等节点大类元数据（Tabs / 能力 / 严格高级字段白名单）
// ═══════════════════════════════════════════════════════════════════════

export type NodeClassTabId = "config" | "io" | "slots";

export interface NodeClassTabSpec {
  id: NodeClassTabId;
  label: string;
}

export interface NodeClassSpec {
  id: NodeClassId;
  label: string;
  shortTag: string;
  description: string;
  color: string;
  groupKey: NodePaletteGroupKey;
  tabs: readonly NodeClassTabSpec[];
  showCodeEditorButton: boolean;
  allowInputPorts: boolean;
  allowOutputPorts: boolean;
  allowBranchOutputRoles: boolean;
  showAdvancedDrawer: boolean;
  allowedAdvancedFields: readonly string[];
}

const AGENT_ADVANCED_FIELDS: readonly string[] = Object.freeze([
  "workspaceIsolation",
  "snapshotBeforeRun",
  "references",
  "joinPolicy",
  "retry.maxAttempts",
  "retry.backoffMs",
  "outputContract.mode",
  "outputContract.routes",
  "blackboardReads",
  "blackboardWrites",
  "execMode",
]);

const MEDIA_ADVANCED_FIELDS: readonly string[] = Object.freeze([
  "retry.maxAttempts",
  "retry.backoffMs",
  "joinPolicy",
  "execMode",
]);

const SCRIPT_ADVANCED_FIELDS: readonly string[] = Object.freeze([
  "joinPolicy",
  "retry.maxAttempts",
  "retry.backoffMs",
  "blackboardReads",
  "blackboardWrites",
  "execMode",
]);

const FLOW_ONLY_ADVANCED_FIELDS: readonly string[] = Object.freeze([
  "joinPolicy",
  "execMode",
]);

const EXEC_ONLY_ADVANCED_FIELDS: readonly string[] = Object.freeze([
  "execMode",
]);

/** 根据原语与节点配置解析一等节点大类（与后端 @calcite/contract resolveNodeClass 完全对齐，100% 兼容旧图）。 */
export function resolveNodeClass(
  primitive: Primitive,
  config?: Partial<NodeConfig> | null,
): NodeClassId {
  if (config?.nodeClass) return config.nodeClass;
  if (config?.wiring) return "wiring";
  if (config?.trigger) return "trigger";
  if (config?.workTerminal) return "work_terminal";
  if (config?.workBrowser) return "work_browser";
  if (config?.flowLoop) return "flow_loop";
  if (config?.collection) return "collection";
  if (config?.mediaGen) {
    return config.mediaGen.kind === "video" ? "media_video" : "media_image";
  }
  if (config?.bundleOps) return "bundle_ops";
  if (config?.knowledge) return "knowledge";
  switch (primitive) {
    case "source":
      return "resource";
    case "sink":
      return "delivery";
    case "judge":
      return "verifier";
    case "script":
      return "script";
    case "gate":
      return "gate";
    case "subgraph":
      return config?.subgraph?.mode === "chamber" ? "chamber" : "subgraph";
    case "worker":
    default:
      return "agent";
  }
}

export const NODE_CLASS_REGISTRY: Readonly<Record<NodeClassId, NodeClassSpec>> = Object.freeze({
  resource: {
    id: "resource",
    label: "素材 / 资源",
    shortTag: "素材",
    description: "提供任务目标、文本片段、图片/视频/音频或文件素材，无上游输入且不调用模型。",
    color: "#0EA5E9",
    groupKey: "inputs",
    tabs: [
      { id: "config", label: "素材与预览" },
      { id: "io", label: "输出端口" },
    ],
    showCodeEditorButton: false,
    allowInputPorts: false,
    allowOutputPorts: true,
    allowBranchOutputRoles: false,
    showAdvancedDrawer: false,
    allowedAdvancedFields: EXEC_ONLY_ADVANCED_FIELDS,
  },
  trigger: {
    id: "trigger",
    label: "触发器",
    shortTag: "触发",
    description: "按定时 Cron、文件监听或受鉴权本地 Webhook 自动唤醒下游流程，推送结构化触发载荷。",
    color: "#DB2777",
    groupKey: "triggers",
    tabs: [
      { id: "config", label: "触发规则" },
      { id: "io", label: "输出端口" },
      { id: "slots", label: "最近触发" },
    ],
    showCodeEditorButton: false,
    allowInputPorts: false,
    allowOutputPorts: true,
    allowBranchOutputRoles: false,
    showAdvancedDrawer: false,
    allowedAdvancedFields: EXEC_ONLY_ADVANCED_FIELDS,
  },
  delivery: {
    id: "delivery",
    label: "交付 / 预览",
    shortTag: "交付",
    description: "汇聚上游产出，在画布/预览台直接展示并可选保存文件到工作区。",
    color: "#10B981",
    groupKey: "outputs",
    tabs: [
      { id: "slots", label: "最新产出" },
      { id: "config", label: "保存文件" },
      { id: "io", label: "接收口" },
    ],
    showCodeEditorButton: false,
    allowInputPorts: true,
    allowOutputPorts: false,
    allowBranchOutputRoles: false,
    showAdvancedDrawer: false,
    allowedAdvancedFields: FLOW_ONLY_ADVANCED_FIELDS,
  },
  media_image: {
    id: "media_image",
    label: "绘图节点",
    shortTag: "绘图",
    description: "参数化图像创作：独立参考图设置、正反向画面描述、画幅比例、分辨率、张数与随机种子。",
    color: "#7C3AED",
    groupKey: "agents",
    tabs: [
      { id: "config", label: "绘图参数" },
      { id: "io", label: "参考图设置" },
      { id: "slots", label: "生成画廊" },
    ],
    showCodeEditorButton: false,
    allowInputPorts: true,
    allowOutputPorts: true,
    allowBranchOutputRoles: false,
    showAdvancedDrawer: true,
    allowedAdvancedFields: MEDIA_ADVANCED_FIELDS,
  },
  media_video: {
    id: "media_video",
    label: "视频生成节点",
    shortTag: "视频",
    description: "参数化视频创作：首尾帧设置、画幅比例、分辨率、时长与帧率。",
    color: "#DB2777",
    groupKey: "agents",
    tabs: [
      { id: "config", label: "视频参数" },
      { id: "io", label: "首尾帧设置" },
      { id: "slots", label: "成片记录" },
    ],
    showCodeEditorButton: false,
    allowInputPorts: true,
    allowOutputPorts: true,
    allowBranchOutputRoles: false,
    showAdvancedDrawer: true,
    allowedAdvancedFields: MEDIA_ADVANCED_FIELDS,
  },
  bundle_ops: {
    id: "bundle_ops",
    label: "打包与分流",
    shortTag: "封包",
    description: "零模型确定性数据流转：合并打包、拆分展开与按条件分流。",
    color: "#0891B2",
    groupKey: "control",
    tabs: [
      { id: "config", label: "打包与分流" },
      { id: "io", label: "输入输出" },
      { id: "slots", label: "流转记录" },
    ],
    showCodeEditorButton: false,
    allowInputPorts: true,
    allowOutputPorts: true,
    allowBranchOutputRoles: true,
    showAdvancedDrawer: true,
    allowedAdvancedFields: FLOW_ONLY_ADVANCED_FIELDS,
  },
  knowledge: {
    id: "knowledge",
    label: "知识 / 记忆库",
    shortTag: "知识库",
    description: "持久化文档检索、记忆仓库、环境文件目录与可回写错题本容器。",
    color: "#B45309",
    groupKey: "knowledge",
    tabs: [
      { id: "config", label: "知识 / 记忆库" },
      { id: "io", label: "接入与输出" },
      { id: "slots", label: "检索记录" },
    ],
    showCodeEditorButton: false,
    allowInputPorts: true,
    allowOutputPorts: true,
    allowBranchOutputRoles: false,
    showAdvancedDrawer: true,
    allowedAdvancedFields: EXEC_ONLY_ADVANCED_FIELDS,
  },
  collection: {
    id: "collection",
    label: "集合 / 篮",
    shortTag: "集合",
    description: "资源栏、文件夹、相册、文档篮与产物篮：只存引用，统一管理并向下游供料。",
    color: "#0D9488",
    groupKey: "inputs",
    tabs: [
      { id: "config", label: "集合与预览" },
      { id: "io", label: "接入与输出" },
    ],
    showCodeEditorButton: false,
    allowInputPorts: true,
    allowOutputPorts: true,
    allowBranchOutputRoles: false,
    showAdvancedDrawer: false,
    allowedAdvancedFields: EXEC_ONLY_ADVANCED_FIELDS,
  },
  verifier: {
    id: "verifier",
    label: "验收 / 对比台",
    shortTag: "验收",
    description: "AI 自动验收或人工对比择优台，支持达标数量控制（不够自动补生成）。",
    color: "#E11D48",
    groupKey: "judges",
    tabs: [
      { id: "config", label: "验收与达标" },
      { id: "io", label: "输入输出" },
      { id: "slots", label: "评审记录" },
    ],
    showCodeEditorButton: true,
    allowInputPorts: true,
    allowOutputPorts: true,
    allowBranchOutputRoles: true,
    showAdvancedDrawer: true,
    allowedAdvancedFields: AGENT_ADVANCED_FIELDS,
  },
  agent: {
    id: "agent",
    label: "AI 角色",
    shortTag: "AI 角色",
    description: "带模型、核心指令、可用工具与文件隔离方式的通用执行角色。",
    color: "#2563EB",
    groupKey: "agents",
    tabs: [
      { id: "config", label: "角色与能力" },
      { id: "io", label: "输入输出" },
      { id: "slots", label: "运行" },
    ],
    showCodeEditorButton: true,
    allowInputPorts: true,
    allowOutputPorts: true,
    allowBranchOutputRoles: true,
    showAdvancedDrawer: true,
    allowedAdvancedFields: AGENT_ADVANCED_FIELDS,
  },
  script: {
    id: "script",
    label: "工具与脚本",
    shortTag: "脚本",
    description: "执行内置数据处理工具、JS/Python 脚本或外部命令行，不消耗 AI 额度。",
    color: "#0D9488",
    groupKey: "scripts",
    tabs: [
      { id: "config", label: "工具与脚本" },
      { id: "io", label: "输入输出" },
      { id: "slots", label: "执行日志" },
    ],
    showCodeEditorButton: true,
    allowInputPorts: true,
    allowOutputPorts: true,
    allowBranchOutputRoles: true,
    showAdvancedDrawer: true,
    allowedAdvancedFields: SCRIPT_ADVANCED_FIELDS,
  },
  work_terminal: {
    id: "work_terminal",
    label: "工作终端",
    shortTag: "工作终端",
    description: "按序执行命令并看护常驻进程，持续输出运行/维持/停滞/报错五态信号。",
    color: "#0D9488",
    groupKey: "scripts",
    tabs: [
      { id: "config", label: "命令与探针" },
      { id: "io", label: "信号端口" },
      { id: "slots", label: "运行日志" },
    ],
    showCodeEditorButton: false,
    allowInputPorts: true,
    allowOutputPorts: true,
    allowBranchOutputRoles: true,
    showAdvancedDrawer: true,
    allowedAdvancedFields: SCRIPT_ADVANCED_FIELDS,
  },
  work_browser: {
    id: "work_browser",
    label: "工作浏览器",
    shortTag: "工作浏览器",
    description: "为节点开辟隐藏页、内置标签页或独立应用窗，运载本地网页文件或监听本机端口。",
    color: "#0284C7",
    groupKey: "outputs",
    tabs: [
      { id: "config", label: "页面与端口" },
      { id: "io", label: "输入输出" },
      { id: "slots", label: "页面状态" },
    ],
    showCodeEditorButton: false,
    allowInputPorts: true,
    allowOutputPorts: true,
    allowBranchOutputRoles: true,
    showAdvancedDrawer: true,
    allowedAdvancedFields: FLOW_ONLY_ADVANCED_FIELDS,
  },
  flow_loop: {
    id: "flow_loop",
    label: "循环 / 回环",
    shortTag: "循环",
    description: "确定性代码循环激发与 Go Back 回环控制节点，支持热/冷回环与冷却护栏。",
    color: "#7C3AED",
    groupKey: "control",
    tabs: [
      { id: "config", label: "循环条件" },
      { id: "io", label: "输入输出" },
      { id: "slots", label: "迭代记录" },
    ],
    showCodeEditorButton: false,
    allowInputPorts: true,
    allowOutputPorts: true,
    allowBranchOutputRoles: true,
    showAdvancedDrawer: true,
    allowedAdvancedFields: FLOW_ONLY_ADVANCED_FIELDS,
  },
  gate: {
    id: "gate",
    label: "人工闸门",
    shortTag: "闸门",
    description: "在流程中暂停并等待人工批准、修改内容、打回或分支确认。",
    color: "#F97316",
    groupKey: "control",
    tabs: [
      { id: "config", label: "审批单设置" },
      { id: "io", label: "输入输出" },
      { id: "slots", label: "待批与记录" },
    ],
    showCodeEditorButton: false,
    allowInputPorts: true,
    allowOutputPorts: true,
    allowBranchOutputRoles: true,
    showAdvancedDrawer: true,
    allowedAdvancedFields: FLOW_ONLY_ADVANCED_FIELDS,
  },
  chamber: {
    id: "chamber",
    label: "子流程",
    shortTag: "子流程",
    description: "内联子流程容器，支持任意深度嵌套与输入输出接口自动同步。",
    color: "#4338CA",
    groupKey: "control",
    tabs: [
      { id: "config", label: "子流程概览" },
      { id: "io", label: "输入输出接口" },
      { id: "slots", label: "试跑结果" },
    ],
    showCodeEditorButton: false,
    allowInputPorts: true,
    allowOutputPorts: true,
    allowBranchOutputRoles: true,
    showAdvancedDrawer: true,
    allowedAdvancedFields: FLOW_ONLY_ADVANCED_FIELDS,
  },
  subgraph: {
    id: "subgraph",
    label: "引用产线",
    shortTag: "引用产线",
    description: "引用项目中的另一条产线作为当前产线中的复合节点。",
    color: "#64748B",
    groupKey: "control",
    tabs: [
      { id: "config", label: "引用产线" },
      { id: "io", label: "输入输出" },
      { id: "slots", label: "运行记录" },
    ],
    showCodeEditorButton: false,
    allowInputPorts: true,
    allowOutputPorts: true,
    allowBranchOutputRoles: true,
    showAdvancedDrawer: true,
    allowedAdvancedFields: FLOW_ONLY_ADVANCED_FIELDS,
  },
  wiring: {
    id: "wiring",
    label: "布线元件",
    shortTag: "布线",
    description: "纯布线走线元件（线头 / 集线器 / 传线盒组）：编译期透明直连，零运行开销。",
    color: "#0EA5E9",
    groupKey: "control",
    tabs: [
      { id: "config", label: "布线与线头" },
    ],
    showCodeEditorButton: false,
    allowInputPorts: false,
    allowOutputPorts: false,
    allowBranchOutputRoles: false,
    showAdvancedDrawer: false,
    allowedAdvancedFields: [],
  },
});

export function getNodeClassSpec(nodeClass: NodeClassId): NodeClassSpec {
  return NODE_CLASS_REGISTRY[nodeClass] ?? NODE_CLASS_REGISTRY.agent;
}

export function getPaletteGroup(key: NodePaletteGroupKey): NodePaletteGroup | undefined {
  return PALETTE_GROUPS.find((group) => group.key === key);
}

const MANAGEMENT_PREFAB_IDS = new Set<string>([
  "builtin:ai-assistant",
  "builtin:commander",
  "builtin:assistant-controller",
  "builtin:assistant-spec",
  "builtin:planner",
]);

const KNOWLEDGE_DOC_PREFAB_IDS = new Set<string>([
  "builtin:source-document",
  "builtin:document-basket",
  "builtin:collab-table",
]);

const TRIGGER_PREFAB_IDS = new Set<string>([
  "builtin:assistant-listener",
]);

const TRIGGER_TAGS = new Set<string>(["触发器", "感知", "监听", "trigger", "sensor", "listener"]);

/**
 * 预制件功能分类单一事实源（不含「我的自定义」来源分桶）：
 * 供左侧栏、画布节点库与预制件工厂共用，保证三处分类 100% 一致。
 */
export function resolvePrefabFunctionalGroupKey(
  prefab: Prefab,
): Exclude<NodePaletteGroupKey, "custom"> {
  if (prefab.assetKind === "pack" || Boolean(prefab.pack)) return "control";
  if (
    prefab.assetKind === "chamber" ||
    (prefab.primitive === "subgraph" && prefab.defaults?.subgraph?.mode === "chamber")
  ) {
    return "control";
  }

  const defaults = prefab.defaults as (Partial<NodeConfig> & {
    assistantProxy?: { mode?: string };
  }) | undefined;

  // 1. 感知与触发器
  if (
    TRIGGER_PREFAB_IDS.has(prefab.id) ||
    prefab.id.startsWith("builtin:trigger-") ||
    prefab.id.startsWith("builtin:sensor-") ||
    defaults?.assistantProxy?.mode === "listener" ||
    Boolean(prefab.annotation?.tags?.some((tag) => TRIGGER_TAGS.has(tag.trim().toLowerCase())))
  ) {
    return "triggers";
  }

  // 2. 管理协助（AI 助手、指挥官、需求助手、规划器、AI 控制器等）
  const authorityRole = defaults?.authority?.role;
  if (
    MANAGEMENT_PREFAB_IDS.has(prefab.id) ||
    authorityRole === "assistant" ||
    authorityRole === "commander" ||
    defaults?.assistantProxy?.mode === "controller"
  ) {
    return "management";
  }

  const nodeClass = resolveNodeClass(prefab.primitive, prefab.defaults);

  // 3. 文档与知识库（独立于资源输入）
  if (
    nodeClass === "knowledge" ||
    KNOWLEDGE_DOC_PREFAB_IDS.has(prefab.id) ||
    (prefab.primitive === "source" && defaults?.source?.mode === "files") ||
    (nodeClass === "collection" && defaults?.collection?.kind === "document")
  ) {
    return "knowledge";
  }

  const key = getNodeClassSpec(nodeClass).groupKey;
  return key === "custom" ? "control" : key;
}

/** 预制件归属分组：用户另存的非内置模板统一进「我的自定义」；内置模板按 9 大功能分类归组。 */
export function groupKeyForPrefab(prefab: Prefab): NodePaletteGroupKey {
  if (prefab.builtin === false) return "custom";
  return resolvePrefabFunctionalGroupKey(prefab);
}

export interface PaletteGroupBucket extends NodePaletteGroup {
  prefabs: Prefab[];
}

/**
 * 预制件 → 6+1 中文分组（纯函数、确定性）。
 * 永远返回全部 7 个分组（空分组也保留），UI 可直接渲染固定骨架。
 */
export function groupPrefabsByKind(prefabs: readonly Prefab[]): PaletteGroupBucket[] {
  const buckets = new Map<NodePaletteGroupKey, Prefab[]>(
    PALETTE_GROUP_KEYS.map((key) => [key, []]),
  );
  for (const prefab of prefabs) {
    if (prefab.archived === true) continue;
    buckets.get(groupKeyForPrefab(prefab))?.push(prefab);
  }
  return PALETTE_GROUPS.map((group) => ({
    ...group,
    prefabs: [...(buckets.get(group.key) ?? [])].sort(
      (a, b) => a.name.localeCompare(b.name, "zh-Hans-CN") || a.id.localeCompare(b.id),
    ),
  }));
}
