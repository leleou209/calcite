/**
 * 节点与预制件工厂（PrefabFactory）纯逻辑层。
 *
 * 设计约束：
 * - 100% 浏览器安全、零 React/DOM/Node 依赖，供 Node 原生单元测试直接导入；
 * - 统一管理三类工厂资产形态（单节点 node / 预制室 chamber / 节点包 pack）；
 * - 节点类驱动的外观规格（getNodeAppearanceSpec），确保外观控件严格贴合节点大类；
 * - 按节点大类裁剪的可组合能力模块双向映射至 NodeConfig；
 * - 调值菜单（ExposedControlDef）预设与预制室内部参数暴露；
 * - 节点包拖放展开（buildPackInstantiationOps）与从画布选区构建节点包/预制室。
 */
import { W29_CLASS_CAPABILITIES, W29_CLASS_ICON_NAMES, buildW29AppearanceSpecs, buildW29ClassScaffolds } from "./persistent-app-meta.ts";
import type {
  EdgeDef,
  EdgeKind,
  ExposedControlDef,
  ExposedControlOption,
  ExposedControlType,
  Layout,
  LayoutEntry,
  NodeClassId,
  NodeConfig,
  NodeInstance,
  NodeShapeMode,
  PortDef,
  Prefab,
  PrefabAssetKind,
  PrefabPackDef,
  PrefabPackEdgeDef,
  PrefabPackNodeDef,
  PrefabPresentationDefaults,
  Primitive,
  Topology,
} from "../types.ts";
import { CANVAS_GRID_STEP, defaultSizeForNode } from "./canvas-constants.ts";
import { getNodeClassSpec, resolveNodeClass } from "./node-kind-registry.ts";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  createEmptyChamber,
  defaultDeliveryForType,
  syncChamberPorts,
  type ChamberPortSyncDirection,
} from "./port-wiring.ts";
import { deepMergeConfigField, resolvePrefabDefaults } from "./prefab-diff.ts";

// ═══════════════════════════════════════════════════════════════════════
// 一、资产形态解析 & 安全工作区 ID 生成
// ═══════════════════════════════════════════════════════════════════════

/** 解析预制件的三类工厂资产形态：单节点（node）、预制室芯片（chamber）、节点包（pack）。 */
export function resolveAssetKind(prefab: Prefab): PrefabAssetKind {
  if (prefab.assetKind === "pack" || Boolean(prefab.pack)) return "pack";
  if (
    prefab.assetKind === "chamber" ||
    (prefab.primitive === "subgraph" && prefab.defaults?.subgraph?.mode === "chamber")
  ) {
    return "chamber";
  }
  return "node";
}

export const ASSET_KIND_META: Readonly<
  Record<
    PrefabAssetKind,
    { label: string; shortLabel: string; color: string; bg: string; border: string; description: string }
  >
> = Object.freeze({
  node: {
    label: "单节点预制件",
    shortLabel: "单节点",
    color: "#2563EB",
    bg: "#EFF6FF",
    border: "#BFDBFE",
    description: "定制外观、接口点位与快捷调值旋钮的复用节点。",
  },
  chamber: {
    label: "内联子流程",
    shortLabel: "子流程",
    color: "#4338CA",
    bg: "#EEF2FF",
    border: "#C7D2FE",
    description: "内部多节点封装为可复用子流程，对外暴露引脚与可调参数。",
  },
  pack: {
    label: "节点包（快捷组合）",
    shortLabel: "节点包",
    color: "#B45309",
    bg: "#FFFBEB",
    border: "#FDE68A",
    description: "多节点连线模板，拖入画布自动展开为独立可编辑节点。",
  },
});

// ── 统一图标名映射（UI 层由 ElementIcon 渲染，严禁 emoji / 字体符号） ─────
export const PREFAB_ICON_NAME_MAP: Readonly<Record<string, string>> = Object.freeze({
  inbox: "inbox",
  "file-text": "text",
  "list-tree": "clipboard",
  search: "search",
  wrench: "tool",
  "check-circle": "verifier",
  "git-branch": "git",
  terminal: "script",
  "user-check": "gate",
  archive: "archive",
  bot: "agent",
  image: "image",
  eye: "preview",
  video: "video",
  audio: "audio",
  split: "split",
  merge: "merge",
  "pen-tool": "vector",
  table: "table",
  layers: "package",
  globe: "web",
  download: "download",
  cpu: "chamber",
  shield: "security",
  "book-open": "knowledge",
  folder: "folder",
  sparkles: "spark",
  box: "box",
  code: "code",
  play: "trigger",
  settings: "tool",
  database: "database",
  sliders: "tool",
  package: "package",
  zap: "trigger",
  file: "document",
  "message-square": "message",
});

const CLASS_DEFAULT_ICON_NAME: Readonly<Record<NodeClassId, string>> = Object.freeze({
  agent: "agent",
  media_image: "media-image",
  media_video: "media-video",
  verifier: "verifier",
  resource: "resource",
  trigger: "trigger",
  delivery: "delivery",
  bundle_ops: "package",
  knowledge: "knowledge",
  collection: "inbox",
  script: "script", ...W29_CLASS_ICON_NAMES,
  gate: "gate",
  chamber: "chamber",
  subgraph: "subgraph",
  wiring: "wiring",
});

const RAW_ASCII_ICON_RE = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]*$/;

/**
 * 将任意历史 icon 值（ASCII 名 / emoji / 未知英文标识符）解析为稳定图标名。
 * 只返回 ASCII 图标名，由 UI 层 ElementIcon 渲染为矢量图标；绝不返回 emoji。
 */
export function getPrefabIconName(
  icon?: string | null,
  nodeClass?: NodeClassId,
  assetKind?: PrefabAssetKind,
): string {
  const trimmed = (icon ?? "").trim();
  if (trimmed) {
    const mapped = PREFAB_ICON_NAME_MAP[trimmed.toLowerCase()];
    if (mapped) return mapped;
    if (RAW_ASCII_ICON_RE.test(trimmed) && !trimmed.includes(" ")) {
      // 已是稳定 ASCII 图标名；交由 ElementIcon 做最终合法性兜底。
      return trimmed.toLowerCase();
    }
  }
  if (assetKind === "pack") return "package";
  if (assetKind === "chamber") return "chamber";
  if (nodeClass && CLASS_DEFAULT_ICON_NAME[nodeClass]) return CLASS_DEFAULT_ICON_NAME[nodeClass];
  return "spark";
}

/** 快捷提取预制件图标名（由 UI 层 `<ElementIcon icon={...} />` 渲染）。 */
export function renderPrefabIcon(
  prefab: Pick<Prefab, "icon" | "primitive" | "defaults" | "assetKind" | "pack">,
): string {
  const kind = resolveAssetKind(prefab as Prefab);
  const cls = kind === "chamber" ? "chamber" : resolveNodeClass(prefab.primitive, prefab.defaults);
  return getPrefabIconName(prefab.icon, cls, kind);
}

/** 若名称前已自带 Emoji 且与图标重复，返回去掉前导重复 Emoji 后的干净名称。 */
export function getCleanPrefabDisplayName(name: string): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return "未命名预制件";
  // 去掉开头的单个 Emoji + 空白（如 "🌐 HTTP 请求格" -> "HTTP 请求格"）
  const stripped = trimmed.replace(/^[\p{Extended_Pictographic}\u2600-\u27BF]\uFE0F?\s+/u, "");
  return stripped.length > 0 ? stripped : trimmed;
}

import {
  getPrefabExposedControls,
  makeUniqueWorkspacePrefabId,
  sanitizeWorkspacePrefabId,
  shortDeterministicHash,
} from "./prefab-runtime-meta.ts";

export {
  getPrefabExposedControls,
  makeUniqueWorkspacePrefabId,
  sanitizeWorkspacePrefabId,
};

// ═══════════════════════════════════════════════════════════════════════
// 二、节点大类驱动的外观规格（Node-Driven Appearance Spec）
// ═══════════════════════════════════════════════════════════════════════

export interface CardSectionOption {
  id: string;
  label: string;
  description: string;
}

export interface NodeAppearanceSpec {
  nodeClass: NodeClassId;
  defaultShape: NodeShapeMode;
  allowedShapes: readonly NodeShapeMode[];
  supportsAspectRatio: boolean;
  aspectRatioOptions: readonly string[];
  defaultAspectRatio?: string;
  cardSections: readonly CardSectionOption[];
  defaultCardSections: readonly string[];
  recommendedAccents: readonly string[];
  defaultWidth: number;
  defaultHeight: number;
  minWidth: number;
  minHeight: number;
  defaultBorderRadius: number;
  summaryHint: string;
}

export const CARD_SECTION_CATALOG: Readonly<Record<string, CardSectionOption>> = Object.freeze({
  preview: { id: "preview", label: "内容预览区", description: "直接展示图片、视频画框或产物缩略图" },
  prompt: { id: "prompt", label: "核心提示词", description: "展示指令或画面描述摘要" },
  output: { id: "output", label: "最新输出摘要", description: "展示最近一轮运行产出片段" },
  tools: { id: "tools", label: "工具与能力徽章", description: "展示模型、工具数与 MCP 挂载状态" },
  metrics: { id: "metrics", label: "耗时与成本指标", description: "底部显示轮次、耗时与 Token/费用" },
  ports: { id: "ports", label: "端口摘要条", description: "在卡片边缘或底栏展示接口摘要" },
  criteria: { id: "criteria", label: "验收标准清单", description: "直显逐条验收条款" },
  verdict: { id: "verdict", label: "评审结论徽章", description: "醒目展示通过 / 打回 / 择优状态" },
  quota: { id: "quota", label: "配额循环进度", description: "展示达标数量与补生成轮次" },
  attachments: { id: "attachments", label: "附件清单", description: "列出挂载的图片、文档或文件资源" },
  export: { id: "export", label: "落盘与导出条", description: "展示输出路径、格式与自动保存开关" },
  mode: { id: "mode", label: "运行模式标识", description: "展示打包/分流或知识库检索模式" },
  rules: { id: "rules", label: "分流与合并规则", description: "展示条件路由标签与打包策略" },
  sources: { id: "sources", label: "知识源目录", description: "展示检索目录与错题本条目数" },
  command: { id: "command", label: "脚本/命令预览", description: "展示运行环境与核心脚本片段" },
  approval: { id: "approval", label: "审批选项条", description: "展示人工确认按钮与审批提示" },
  pinSummary: { id: "pinSummary", label: "引脚总排概览", description: "展示子流程外部输入/输出引脚数量" },
  innerCount: { id: "innerCount", label: "内部节点计数", description: "展示子流程内部封装的步骤数" },
  target: { id: "target", label: "引用产线目标", description: "展示所引用的外部产线名称与版本" },
});

function sectionsOf(ids: readonly string[]): readonly CardSectionOption[] {
  return Object.freeze(
    ids.map(
      (id) =>
        CARD_SECTION_CATALOG[id] ?? {
          id,
          label: id,
          description: "",
        },
    ),
  );
}

const MEDIA_ASPECT_RATIOS: readonly string[] = Object.freeze(["1:1", "16:9", "9:16", "4:3", "3:2"]);

const NODE_APPEARANCE_SPECS: Readonly<Record<NodeClassId, NodeAppearanceSpec>> = Object.freeze({
  media_image: {
    nodeClass: "media_image",
    defaultShape: "media",
    allowedShapes: ["media", "card"],
    supportsAspectRatio: true,
    aspectRatioOptions: MEDIA_ASPECT_RATIOS,
    defaultAspectRatio: "1:1",
    cardSections: sectionsOf(["preview", "prompt", "metrics", "ports"]),
    defaultCardSections: ["preview", "prompt", "ports"],
    recommendedAccents: ["#7C3AED", "#DB2777", "#D9A400", "#0EA5E9"],
    defaultWidth: 296,
    defaultHeight: 316,
    minWidth: 200,
    minHeight: 160,
    defaultBorderRadius: 14,
    summaryHint: "专为绘图创作定制：支持画幅比例、取景预览与画面描述区。",
  },
  media_video: {
    nodeClass: "media_video",
    defaultShape: "media",
    allowedShapes: ["media", "card"],
    supportsAspectRatio: true,
    aspectRatioOptions: MEDIA_ASPECT_RATIOS,
    defaultAspectRatio: "16:9",
    cardSections: sectionsOf(["preview", "prompt", "metrics", "ports"]),
    defaultCardSections: ["preview", "prompt", "metrics", "ports"],
    recommendedAccents: ["#DB2777", "#7C3AED", "#F97316", "#1F2937"],
    defaultWidth: 380,
    defaultHeight: 260,
    minWidth: 240,
    minHeight: 168,
    defaultBorderRadius: 14,
    summaryHint: "专为视频生成定制：画框比例默认 16:9，展示镜头描述与成片时长。",
  },
  trigger: {
    nodeClass: "trigger",
    defaultShape: "card",
    allowedShapes: ["card", "compact"],
    supportsAspectRatio: false,
    aspectRatioOptions: [],
    defaultAspectRatio: "1:1",
    cardSections: sectionsOf(["status", "ports"]),
    defaultCardSections: ["status", "ports"],
    recommendedAccents: ["#DB2777", "#7C3AED", "#0EA5E9", "#10B981"],
    defaultWidth: 256,
    defaultHeight: 146,
    minWidth: 210,
    minHeight: 112,
    defaultBorderRadius: 12,
    summaryHint: "一等触发器节点：展示定时 Cron、文件监听或 Webhook 状态徽章与输出端口。",
  },
  agent: {
    nodeClass: "agent",
    defaultShape: "card",
    allowedShapes: ["card", "compact", "circle", "ellipse"],
    supportsAspectRatio: false,
    aspectRatioOptions: [],
    cardSections: sectionsOf(["prompt", "output", "tools", "metrics", "ports"]),
    defaultCardSections: ["prompt", "tools", "output", "ports"],
    recommendedAccents: ["#2563EB", "#D9A400", "#0D9488", "#1F2937"],
    defaultWidth: 280,
    defaultHeight: 192,
    minWidth: 212,
    minHeight: 72,
    defaultBorderRadius: 14,
    summaryHint: "通用 AI 执行角色：突出指令摘要、模型/工具能力条与输出片段。",
  },
  verifier: {
    nodeClass: "verifier",
    defaultShape: "card",
    allowedShapes: ["card", "diamond", "compact"],
    supportsAspectRatio: false,
    aspectRatioOptions: [],
    cardSections: sectionsOf(["criteria", "verdict", "quota", "metrics", "ports"]),
    defaultCardSections: ["criteria", "verdict", "quota", "ports"],
    recommendedAccents: ["#E11D48", "#F97316", "#D9A400", "#7C3AED"],
    defaultWidth: 288,
    defaultHeight: 196,
    minWidth: 204,
    minHeight: 72,
    defaultBorderRadius: 14,
    summaryHint: "验收与择优台：支持卡片或菱形决策外形，突出验收清单与配额循环。",
  },
  resource: {
    nodeClass: "resource",
    defaultShape: "card",
    allowedShapes: ["card", "media", "compact"],
    supportsAspectRatio: true,
    aspectRatioOptions: MEDIA_ASPECT_RATIOS,
    defaultAspectRatio: "4:3",
    cardSections: sectionsOf(["preview", "attachments", "ports"]),
    defaultCardSections: ["preview", "attachments", "ports"],
    recommendedAccents: ["#0EA5E9", "#0D9488", "#D9A400", "#1F2937"],
    defaultWidth: 256,
    defaultHeight: 164,
    minWidth: 168,
    minHeight: 72,
    defaultBorderRadius: 14,
    summaryHint: "素材与输入源：可选媒体画框模式直接展示参考图/画板与附件。",
  },
  delivery: {
    nodeClass: "delivery",
    defaultShape: "card",
    allowedShapes: ["card", "compact"],
    supportsAspectRatio: false,
    aspectRatioOptions: [],
    cardSections: sectionsOf(["preview", "export", "ports"]),
    defaultCardSections: ["preview", "export", "ports"],
    recommendedAccents: ["#10B981", "#0D9488", "#2563EB", "#D9A400"],
    defaultWidth: 360,
    defaultHeight: 288,
    minWidth: 212,
    minHeight: 72,
    defaultBorderRadius: 14,
    summaryHint: "交付与预览终点：留足成果预览面积并清晰呈现导出落盘路径。",
  },
  collection: {
    nodeClass: "collection",
    defaultShape: "card",
    allowedShapes: ["card", "compact"],
    supportsAspectRatio: false,
    aspectRatioOptions: [],
    cardSections: sectionsOf(["preview", "attachments", "export", "ports"]),
    defaultCardSections: ["preview", "attachments", "export", "ports"],
    recommendedAccents: ["#0D9488", "#0EA5E9", "#8B5CF6", "#D97706", "#10B981"],
    defaultWidth: 320,
    defaultHeight: 240,
    minWidth: 240,
    minHeight: 160,
    defaultBorderRadius: 18,
    summaryHint: "集合与篮：资源栏/文件夹混收，相册/文档篮按预览体系统一，只存引用。",
  },
  bundle_ops: {
    nodeClass: "bundle_ops",
    defaultShape: "compact",
    allowedShapes: ["compact", "card"],
    supportsAspectRatio: false,
    aspectRatioOptions: [],
    cardSections: sectionsOf(["mode", "rules", "ports"]),
    defaultCardSections: ["mode", "rules", "ports"],
    recommendedAccents: ["#0891B2", "#7C3AED", "#D9A400", "#1F2937"],
    defaultWidth: 216,
    defaultHeight: 88,
    minWidth: 168,
    minHeight: 60,
    defaultBorderRadius: 20,
    summaryHint: "确定性打包/分流节点：默认紧凑胶囊外观，避免占用过多画布空间。",
  },
  knowledge: {
    nodeClass: "knowledge",
    defaultShape: "card",
    allowedShapes: ["card", "compact"],
    supportsAspectRatio: false,
    aspectRatioOptions: [],
    cardSections: sectionsOf(["sources", "mode", "ports"]),
    defaultCardSections: ["sources", "mode", "ports"],
    recommendedAccents: ["#B45309", "#D9A400", "#0D9488", "#1F2937"],
    defaultWidth: 292,
    defaultHeight: 184,
    minWidth: 212,
    minHeight: 72,
    defaultBorderRadius: 14,
    summaryHint: "知识/记忆与错题本：突出来源目录、检索模式与可回写状态。",
  },
  script: {
    nodeClass: "script",
    defaultShape: "card",
    allowedShapes: ["card", "compact"],
    supportsAspectRatio: false,
    aspectRatioOptions: [],
    cardSections: sectionsOf(["command", "output", "ports"]),
    defaultCardSections: ["command", "output", "ports"],
    recommendedAccents: ["#0D9488", "#1F2937", "#2563EB", "#10B981"],
    defaultWidth: 304,
    defaultHeight: 176,
    minWidth: 212,
    minHeight: 72,
    defaultBorderRadius: 12,
    summaryHint: "工具与脚本节点：展示运行环境（JS/Python/命令）与执行片段。",
  },
  gate: {
    nodeClass: "gate",
    defaultShape: "diamond",
    allowedShapes: ["diamond", "card", "compact"],
    supportsAspectRatio: false,
    aspectRatioOptions: [],
    cardSections: sectionsOf(["approval", "ports"]),
    defaultCardSections: ["approval", "ports"],
    recommendedAccents: ["#F97316", "#E11D48", "#D9A400", "#1F2937"],
    defaultWidth: 228,
    defaultHeight: 144,
    minWidth: 168,
    minHeight: 72,
    defaultBorderRadius: 18,
    summaryHint: "人工审批闸门：默认菱形决策外形，一眼识别人工介入断点。",
  },
  chamber: {
    nodeClass: "chamber",
    defaultShape: "card",
    allowedShapes: ["card", "compact"],
    supportsAspectRatio: false,
    aspectRatioOptions: [],
    cardSections: sectionsOf(["pinSummary", "innerCount", "metrics", "ports"]),
    defaultCardSections: ["pinSummary", "innerCount", "ports"],
    recommendedAccents: ["#4338CA", "#7C3AED", "#2563EB", "#D9A400"],
    defaultWidth: 296,
    defaultHeight: 168,
    minWidth: 212,
    minHeight: 72,
    defaultBorderRadius: 14,
    summaryHint: "内联子流程外壳：展示外部引脚总排、内部节点数与双击钻入入口。",
  },
  subgraph: {
    nodeClass: "subgraph",
    defaultShape: "card",
    allowedShapes: ["card", "compact"],
    supportsAspectRatio: false,
    aspectRatioOptions: [],
    cardSections: sectionsOf(["target", "ports"]),
    defaultCardSections: ["target", "ports"],
    recommendedAccents: ["#64748B", "#4338CA", "#2563EB", "#1F2937"],
    defaultWidth: 276,
    defaultHeight: 164,
    minWidth: 212,
    minHeight: 72,
    defaultBorderRadius: 14,
    summaryHint: "引用产线节点：展示目标产线名称、版本与接口映射。",
  },
  wiring: {
    nodeClass: "wiring",
    defaultShape: "compact",
    allowedShapes: ["compact"],
    supportsAspectRatio: false,
    aspectRatioOptions: [],
    cardSections: sectionsOf(["ports"]),
    defaultCardSections: ["ports"],
    recommendedAccents: ["#0EA5E9", "#10B981", "#F59E0B", "#EC4899"],
    defaultWidth: 192,
    defaultHeight: 104,
    minWidth: 28,
    minHeight: 28,
    defaultBorderRadius: 11,
    summaryHint: "纯布线元件（线头 / 集线器 / 传线盒组）：编译期透明直连，零运行开销。",
  },
  ...buildW29AppearanceSpecs<NodeAppearanceSpec>(sectionsOf as (ids: readonly string[]) => unknown),
});

/** 返回指定节点大类的专属外观规格（控件白名单 + 推荐色 + 默认尺寸 + 卡片展示模块）。 */
export function getNodeAppearanceSpec(nodeClass: NodeClassId): NodeAppearanceSpec {
  return NODE_APPEARANCE_SPECS[nodeClass] ?? NODE_APPEARANCE_SPECS.agent;
}

/** 按节点大类生成默认的 PrefabPresentationDefaults。 */
export function defaultPresentationForClass(nodeClass: NodeClassId): PrefabPresentationDefaults {
  const spec = getNodeAppearanceSpec(nodeClass);
  const classMeta = getNodeClassSpec(nodeClass);
  return {
    w: spec.defaultWidth,
    h: spec.defaultHeight,
    shape: spec.defaultShape,
    orientation: 0,
    accentColor: classMeta.color,
    borderRadius: spec.defaultBorderRadius,
    showPortLabels: true,
    ...(spec.defaultAspectRatio ? { aspectRatio: spec.defaultAspectRatio } : {}),
    cardSections: [...spec.defaultCardSections],
  };
}

// ═══════════════════════════════════════════════════════════════════════
// 三、可组合能力模块（Option 1A —— 映射至 NodeConfig）
// ═══════════════════════════════════════════════════════════════════════

export type CapabilityModuleId =
  | "prompt_model"
  | "tools_mcp"
  | "media_gen"
  | "verifier_quota"
  | "knowledge_mount"
  | "bundle_ops"
  | "collection_items"
  | "script_exec"
  | "delivery_sink"
  | "custom_ports";

export interface FactoryCapabilityModule {
  id: CapabilityModuleId;
  label: string;
  description: string;
  configFields: readonly string[];
  recommendedPrimitives: readonly Primitive[];
  recommendedClasses: readonly NodeClassId[];
}

export const FACTORY_CAPABILITY_MODULES: readonly FactoryCapabilityModule[] = Object.freeze([
  {
    id: "prompt_model",
    label: "AI 提示词与模型",
    description: "配置 AI 模型、核心指令与思考深度。",
    configFields: ["model", "provider", "persona", "thinkingLevel"],
    recommendedPrimitives: ["worker", "judge"],
    recommendedClasses: ["agent", "verifier"],
  },
  {
    id: "tools_mcp",
    label: "工具权限与 MCP",
    description: "授予文件读写、命令执行权限并挂载自定义 MCP 工具服务。",
    configFields: ["toolMode", "tools", "mcpServers"],
    recommendedPrimitives: ["worker", "judge"],
    recommendedClasses: ["agent", "verifier"],
  },
  {
    id: "media_gen",
    label: "绘图 / 视频生成参数",
    description: "启用画面比例、分辨率、生成张数、时长与参考图角色配置。",
    configFields: ["mediaGen"],
    recommendedPrimitives: ["worker"],
    recommendedClasses: ["media_image", "media_video"],
  },
  {
    id: "verifier_quota",
    label: "验收与配额循环",
    description: "配置 AI 验收标准、对比择优台与「达标数量不够自动补生成」配额循环。",
    configFields: ["verifier", "outputContract.acceptance"],
    recommendedPrimitives: ["judge"],
    recommendedClasses: ["verifier"],
  },
  {
    id: "knowledge_mount",
    label: "知识库 / 错题本挂载",
    description: "挂载文档检索库、长期记忆、环境目录或可回写错题避坑本。",
    configFields: ["knowledge"],
    recommendedPrimitives: ["source", "worker"],
    recommendedClasses: ["knowledge", "agent"],
  },
  {
    id: "bundle_ops",
    label: "封包 / 闭包 / 拆分路由",
    description: "零模型确定性地合并同类/异构数据、拆分字段或按条件路由。",
    configFields: ["bundleOps"],
    recommendedPrimitives: ["script", "worker"],
    recommendedClasses: ["bundle_ops"],
  },
  {
    id: "script_exec",
    label: "脚本执行",
    description: "运行内置数据处理、JS/Python 脚本或外部 Shell 命令。",
    configFields: ["script"],
    recommendedPrimitives: ["script"],
    recommendedClasses: ["script"],
  },
  {
    id: "collection_items",
    label: "集合内容与预览体系",
    description: "配置资源栏/文件夹/相册/文档篮/产物篮的引用集合、目录同步与清单落盘。",
    configFields: ["collection"],
    recommendedPrimitives: ["script"],
    recommendedClasses: ["collection"],
  },
  {
    id: "delivery_sink",
    label: "落盘交付与导出",
    description: "指定预览格式、导出路径、覆写/追加写入模式与附件导出。",
    configFields: ["sink"],
    recommendedPrimitives: ["sink"],
    recommendedClasses: ["delivery"],
  },
  {
    id: "custom_ports",
    label: "自定义输入输出端口",
    description: "显式声明强类型输入/输出接口、投递方式与多线打包策略。",
    configFields: ["ports"],
    recommendedPrimitives: ["source", "worker", "judge", "script", "gate", "sink", "subgraph"],
    recommendedClasses: [
      "resource",
      "delivery",
      "agent",
      "verifier",
      "media_image",
      "media_video",
      "bundle_ops",
      "knowledge",
      "script",
      "gate",
      "chamber",
      "subgraph",
    ],
  },
]);

/** 根据原语与当前 defaults 检测已启用的能力模块 ID 列表。 */
export function detectActiveCapabilities(
  _primitive: Primitive,
  defaults?: Partial<NodeConfig> | null,
): CapabilityModuleId[] {
  const d = (defaults ?? {}) as Partial<NodeConfig> & { thinkingLevel?: string };
  const active: CapabilityModuleId[] = [];

  if (
    Boolean(d.model?.trim()) ||
    Boolean(d.provider?.trim()) ||
    (typeof d.persona === "string" && d.persona.trim().length > 0) ||
    Boolean(d.thinkingLevel)
  ) {
    active.push("prompt_model");
  }

  if (
    (d.toolMode !== undefined && d.toolMode !== "none") ||
    (Array.isArray(d.tools) && d.tools.length > 0) ||
    (Array.isArray(d.mcpServers) && d.mcpServers.length > 0)
  ) {
    active.push("tools_mcp");
  }

  if (d.mediaGen !== undefined) {
    active.push("media_gen");
  }

  if (
    d.verifier !== undefined ||
    (Array.isArray(d.outputContract?.acceptance) && d.outputContract.acceptance.length > 0)
  ) {
    active.push("verifier_quota");
  }

  if (d.knowledge !== undefined) {
    active.push("knowledge_mount");
  }

  if (d.bundleOps !== undefined) {
    active.push("bundle_ops");
  }

  if (d.collection !== undefined) {
    active.push("collection_items");
  }

  if (d.script !== undefined) {
    active.push("script_exec");
  }

  if (d.sink !== undefined) {
    active.push("delivery_sink");
  }

  if (
    d.ports !== undefined &&
    (Array.isArray(d.ports.inputs) || Array.isArray(d.ports.outputs))
  ) {
    active.push("custom_ports");
  }

  return active;
}

/**
 * 开关指定能力模块：开启时用干净默认值初始化对应 NodeConfig 区块，关闭时移除对应区块。
 * 纯函数，不原地修改入参。
 */
export function applyCapabilityToggle(
  defaults: Partial<NodeConfig> | undefined,
  moduleId: CapabilityModuleId,
  enabled: boolean,
): Partial<NodeConfig> {
  const next = structuredClone(defaults ?? {}) as Partial<NodeConfig> & Record<string, unknown>;

  switch (moduleId) {
    case "prompt_model": {
      if (enabled) {
        if (!next.persona || String(next.persona).trim().length === 0) {
          next.persona = "你是专业高效的 AI 执行助手，请结合上游输入高质量完成任务。";
        }
      } else {
        delete next.persona;
        delete next.model;
        delete next.provider;
        delete next.thinkingLevel;
      }
      break;
    }
    case "tools_mcp": {
      if (enabled) {
        if (!next.toolMode || next.toolMode === "none") {
          next.toolMode = "readonly";
        }
        if (!Array.isArray(next.tools) || next.tools.length === 0) {
          next.tools = ["read", "grep"];
        }
        if (!Array.isArray(next.mcpServers)) {
          next.mcpServers = [];
        }
      } else {
        delete next.toolMode;
        delete next.tools;
        delete next.mcpServers;
      }
      break;
    }
    case "media_gen": {
      if (enabled) {
        if (!next.mediaGen) {
          const isVideo = next.nodeClass === "media_video";
          next.mediaGen = {
            kind: isVideo ? "video" : "image",
            prompt: "",
            aspectRatio: isVideo ? "16:9" : "1:1",
            resolution: isVideo ? "1080p" : "1024x1024",
            count: 1,
            ...(isVideo ? { durationSec: 5, fps: 24 } : {}),
          };
        }
      } else {
        delete next.mediaGen;
      }
      break;
    }
    case "verifier_quota": {
      if (enabled) {
        if (!next.verifier) {
          next.verifier = {
            mode: "ai_verify",
            quotaLoop: {
              enabled: true,
              targetCount: 1,
              maxRounds: 3,
              refillPrompt: "请根据未通过原因补充并优化产物，直至满足达标数量。",
            },
          };
        }
        const prevContract = next.outputContract ?? { mode: "verdict" };
        next.outputContract = {
          ...prevContract,
          mode: prevContract.mode || "verdict",
          acceptance:
            Array.isArray(prevContract.acceptance) && prevContract.acceptance.length > 0
              ? prevContract.acceptance
              : ["产出完整准确，满足当前任务核心目标"],
        };
      } else {
        delete next.verifier;
        if (next.outputContract) {
          const rest = { ...next.outputContract };
          delete rest.acceptance;
          if (Object.keys(rest).length <= 1 && rest.mode === "verdict") {
            delete next.outputContract;
          } else {
            next.outputContract = rest;
          }
        }
      }
      break;
    }
    case "knowledge_mount": {
      if (enabled) {
        if (!next.knowledge) {
          next.knowledge = {
            storeKind: "rag",
            topK: 5,
            retrievalMode: "keyword",
            allowWriteBack: false,
            sourceDirs: [],
            entries: [],
          };
        }
      } else {
        delete next.knowledge;
      }
      break;
    }
    case "bundle_ops": {
      if (enabled) {
        if (!next.bundleOps) {
          next.bundleOps = {
            mode: "pack",
            packStrategy: "collection",
          };
        }
      } else {
        delete next.bundleOps;
      }
      break;
    }
    case "collection_items": {
      if (enabled) {
        if (!next.collection) {
          next.collection = { kind: "shelf", title: "", items: [] };
        }
      } else {
        delete next.collection;
      }
      break;
    }
    case "script_exec": {
      if (enabled) {
        if (!next.script) {
          next.script = {
            runtime: "js",
            command: "",
            code: "// 可直接读取上游 input 并返回结果\nreturn input;",
            timeoutMs: 30_000,
          };
        }
      } else {
        delete next.script;
      }
      break;
    }
    case "delivery_sink": {
      if (enabled) {
        if (!next.sink) {
          next.sink = {
            outputPath: "artifacts/output.md",
            format: "markdown",
            previewMode: "markdown",
            writeFile: false,
            writeMode: "overwrite",
            exportAttachments: true,
          };
        }
      } else {
        delete next.sink;
      }
      break;
    }
    case "custom_ports": {
      if (enabled) {
        if (!next.ports) {
          next.ports = {
            inputs: [
              {
                id: "in",
                label: "主输入",
                dataType: "text",
                role: "required",
                origin: "declared",
                delivery: defaultDeliveryForType("text"),
                bundleMode: "single",
              },
            ],
            outputs: [
              {
                id: "out",
                label: "主输出",
                dataType: "text",
                role: "normal",
                origin: "declared",
              },
            ],
          };
        }
      } else {
        delete next.ports;
      }
      break;
    }
  }

  return next as Partial<NodeConfig>;
}

/** 别名导出：兼容 toggleCapabilityModule / applyCapabilityToggle 两种命名。 */
export const toggleCapabilityModule = applyCapabilityToggle;

/** 按节点大类筛选真正相关的能力模块，避免在无关节点上出现脚本执行/落盘交付等噪音选项。 */
const RELEVANT_CAPABILITIES_BY_CLASS: Readonly<Record<NodeClassId, readonly CapabilityModuleId[]>> = Object.freeze({
  agent: ["prompt_model", "tools_mcp", "knowledge_mount", "custom_ports"],
  media_image: ["media_gen", "prompt_model", "custom_ports"],
  media_video: ["media_gen", "prompt_model", "custom_ports"],
  verifier: ["verifier_quota", "prompt_model", "tools_mcp", "custom_ports"],
  resource: ["knowledge_mount", "custom_ports"],
  trigger: ["custom_ports"],
  delivery: ["delivery_sink", "custom_ports"],
  bundle_ops: ["bundle_ops", "custom_ports"],
  knowledge: ["knowledge_mount", "custom_ports"],
  collection: ["collection_items", "knowledge_mount", "custom_ports"],
  script: ["script_exec", "custom_ports"], ...W29_CLASS_CAPABILITIES,
  gate: ["custom_ports"],
  chamber: ["custom_ports"],
  subgraph: ["custom_ports"],
  wiring: [],
});

export function getRelevantCapabilitiesForClass(nodeClass: NodeClassId): FactoryCapabilityModule[] {
  const allowedIds = RELEVANT_CAPABILITIES_BY_CLASS[nodeClass] ?? RELEVANT_CAPABILITIES_BY_CLASS.agent;
  const byId = new Map(FACTORY_CAPABILITY_MODULES.map((m) => [m.id, m]));
  const result: FactoryCapabilityModule[] = [];
  for (const id of allowedIds) {
    const mod = byId.get(id);
    if (mod) result.push(mod);
  }
  return result;
}

// ═══════════════════════════════════════════════════════════════════════
// 三点五、调值菜单（画布直调控件 + 预制室内部参数暴露）
// ═══════════════════════════════════════════════════════════════════════

export type { ExposedControlDef, ExposedControlOption, ExposedControlType };

export const EXPOSED_CONTROL_TYPE_LABELS: Readonly<Record<ExposedControlType, string>> = Object.freeze({
  slider: "滑动条",
  number: "数值加减",
  select: "下拉选项",
  boolean: "开关",
  seed: "随机种子",
  text: "单行文本",
  textarea: "多行文本",
});

function optsOf(items: Array<string | ExposedControlOption>): ExposedControlOption[] {
  return items.map((item) => (typeof item === "string" ? { value: item, label: item } : item));
}

/** `getPrefabExposedControls` re-exported from `./prefab-runtime-meta.ts` above. */

/** 更新预制件的调值菜单控件列表（纯函数，写入 defaults.exposedControls）。 */
export function setPrefabExposedControls(prefab: Prefab, controls: ExposedControlDef[]): Prefab {
  const next = structuredClone(prefab);
  const d: Partial<NodeConfig> = { ...(next.defaults ?? {}) };
  if (controls.length > 0) {
    d.exposedControls = structuredClone(controls);
  } else {
    delete d.exposedControls;
  }
  next.defaults = d;
  return next;
}

/** 将中文或英文控件名生成可用于 `{{key}}` 的唯一变量键名。 */
export function sanitizeControlKey(raw: string, existingKeys: Iterable<string> = []): string {
  const taken = new Set<string>(existingKeys);
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  const base = ascii && /^[a-z]/.test(ascii) ? ascii : ascii ? `p_${ascii}` : `param_${shortDeterministicHash(raw || "p").slice(0, 4)}`;
  if (!taken.has(base)) return base;
  for (let i = 2; i < 999; i += 1) {
    const candidate = `${base}_${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}_${Date.now().toString(36).slice(-4)}`;
}

/** 各节点大类开箱即用的「一键添加」调值菜单预设。 */
export function getPresetExposedControlsForClass(nodeClass: NodeClassId): ExposedControlDef[] {
  switch (nodeClass) {
    case "trigger":
      return [
        {
          key: "enabled",
          label: "启用触发",
          type: "boolean",
          bindPath: "trigger.enabled",
          defaultValue: false,
          description: "是否激活定时调度、文件监听或 Webhook 入口",
          showOnCard: true,
        },
        {
          key: "cron",
          label: "定时规则 (Cron)",
          type: "text",
          bindPath: "trigger.schedule.cron",
          defaultValue: "0 9 * * *",
          description: "标准 5 段 Cron 表达式（如 0 9 * * *）",
          showOnCard: true,
        },
      ];
    case "media_image":
      return [
        {
          key: "prompt",
          label: "画面提示词",
          type: "textarea",
          bindPath: "mediaGen.prompt",
          defaultValue: "",
          description: "描述主体、构图与光影风格…",
          showOnCard: true,
        },
        {
          key: "aspectRatio",
          label: "画面比例",
          type: "select",
          bindPath: "mediaGen.aspectRatio",
          options: optsOf(["1:1", "16:9", "9:16", "4:3", "3:2"]),
          defaultValue: "1:1",
          showOnCard: true,
        },
        {
          key: "count",
          label: "生成张数",
          type: "slider",
          bindPath: "mediaGen.count",
          min: 1,
          max: 4,
          step: 1,
          defaultValue: 1,
          unit: "张",
          showOnCard: true,
        },
        {
          key: "resolution",
          label: "分辨率",
          type: "select",
          bindPath: "mediaGen.resolution",
          options: optsOf(["1K", "2K", "4K"]),
          defaultValue: "2K",
          showOnCard: true,
        },
        {
          key: "negativePrompt",
          label: "负向词",
          type: "text",
          bindPath: "mediaGen.negativePrompt",
          defaultValue: "",
          description: "排除不需要的元素，如模糊、水印",
          showOnCard: true,
        },
        {
          key: "seed",
          label: "随机种子",
          type: "seed",
          bindPath: "mediaGen.seed",
          defaultValue: -1,
          showOnCard: true,
        },
      ];
    case "media_video":
      return [
        {
          key: "prompt",
          label: "视频脚本提示词",
          type: "textarea",
          bindPath: "mediaGen.prompt",
          defaultValue: "",
          description: "描述镜头运动、场景与氛围…",
          showOnCard: true,
        },
        {
          key: "aspectRatio",
          label: "画面比例",
          type: "select",
          bindPath: "mediaGen.aspectRatio",
          options: optsOf(["16:9", "9:16", "1:1", "4:3", "3:2"]),
          defaultValue: "16:9",
          showOnCard: true,
        },
        {
          key: "duration",
          label: "时长秒数",
          type: "slider",
          bindPath: "mediaGen.durationSec",
          min: 3,
          max: 15,
          step: 1,
          defaultValue: 5,
          unit: "s",
          showOnCard: true,
        },
      ];
    case "agent":
      return [
        {
          key: "persona",
          label: "核心指令",
          type: "textarea",
          bindPath: "persona",
          defaultValue: "",
          description: "告诉 AI 角色要怎么思考和输出…",
          showOnCard: true,
        },
        {
          key: "thinkingLevel",
          label: "思考深度",
          type: "select",
          bindPath: "thinkingLevel",
          options: optsOf([
            { value: "off", label: "关闭" },
            { value: "low", label: "轻量" },
            { value: "medium", label: "标准" },
            { value: "high", label: "深度" },
          ]),
          defaultValue: "medium",
          showOnCard: true,
        },
        {
          key: "topic",
          label: "自定义主题变量",
          type: "text",
          defaultValue: "",
          description: "可在指令中用 {{topic}} 引用",
          showOnCard: true,
        },
        {
          key: "creativity",
          label: "创造性系数",
          type: "slider",
          min: 0,
          max: 1,
          step: 0.1,
          defaultValue: 0.7,
          showOnCard: true,
        },
      ];
    case "verifier":
      return [
        {
          key: "targetCount",
          label: "达标目标数量",
          type: "number",
          bindPath: "verifier.quotaLoop.targetCount",
          min: 1,
          max: 20,
          step: 1,
          defaultValue: 1,
          unit: "份",
          showOnCard: true,
        },
        {
          key: "maxAttempts",
          label: "最大重绘轮次",
          type: "slider",
          bindPath: "verifier.quotaLoop.maxAttempts",
          min: 1,
          max: 10,
          step: 1,
          defaultValue: 3,
          unit: "轮",
          showOnCard: true,
        },
        {
          key: "strictness",
          label: "验收严格度",
          type: "select",
          options: optsOf(["宽松", "标准", "严格"]),
          defaultValue: "标准",
          showOnCard: true,
        },
      ];
    case "script":
      return [
        {
          key: "arg",
          label: "运行参数",
          type: "text",
          defaultValue: "",
          description: "传入脚本的运行时参数",
          showOnCard: true,
        },
        {
          key: "timeoutSec",
          label: "超时秒数",
          type: "slider",
          min: 5,
          max: 120,
          step: 5,
          defaultValue: 30,
          unit: "s",
          showOnCard: true,
        },
      ];
    case "knowledge":
      return [
        {
          key: "topK",
          label: "检索条数",
          type: "slider",
          bindPath: "knowledge.topK",
          min: 1,
          max: 20,
          step: 1,
          defaultValue: 5,
          unit: "条",
          showOnCard: true,
        },
        {
          key: "query",
          label: "关键词过滤",
          type: "text",
          defaultValue: "",
          description: "输入检索关键词",
          showOnCard: true,
        },
      ];
    case "resource":
      return [
        {
          key: "content",
          label: "默认素材文本",
          type: "textarea",
          bindPath: "source.defaultContent",
          defaultValue: "",
          description: "作为下游起点的默认文案或任务目标",
          showOnCard: true,
        },
        {
          key: "supply",
          label: "供给方式",
          type: "select",
          bindPath: "source.supply",
          options: optsOf([
            { value: "infinite", label: "无限次供给" },
            { value: "limited", label: "限额供给" },
          ]),
          defaultValue: "infinite",
          showOnCard: true,
        },
        {
          key: "topic",
          label: "主题标签",
          type: "text",
          defaultValue: "",
          showOnCard: true,
        },
      ];
    case "delivery":
      return [
        {
          key: "outputPath",
          label: "导出路径",
          type: "text",
          bindPath: "sink.outputPath",
          defaultValue: "artifacts/output.md",
          showOnCard: true,
        },
        {
          key: "writeFile",
          label: "自动写入文件",
          type: "boolean",
          bindPath: "sink.writeFile",
          defaultValue: false,
          showOnCard: true,
        },
        {
          key: "format",
          label: "输出格式",
          type: "select",
          bindPath: "sink.format",
          options: optsOf([
            { value: "markdown", label: "Markdown" },
            { value: "json", label: "JSON" },
            { value: "raw", label: "纯文本" },
          ]),
          defaultValue: "markdown",
          showOnCard: true,
        },
      ];
    case "bundle_ops":
      return [
        {
          key: "mode",
          label: "打包分流模式",
          type: "select",
          bindPath: "bundleOps.mode",
          options: optsOf([
            { value: "pack", label: "合并封包" },
            { value: "unpack", label: "拆分展开" },
            { value: "switch", label: "条件分流" },
          ]),
          defaultValue: "pack",
          showOnCard: true,
        },
        {
          key: "packStrategy",
          label: "合并策略",
          type: "select",
          bindPath: "bundleOps.packStrategy",
          options: optsOf([
            { value: "collection", label: "同类合并" },
            { value: "packet", label: "异构封包" },
          ]),
          defaultValue: "collection",
          showOnCard: true,
        },
      ];
    case "gate":
      return [
        {
          key: "promptTemplate",
          label: "审批提示文案",
          type: "textarea",
          bindPath: "gate.promptTemplate",
          defaultValue: "请审阅当前阶段产出，确认无误后放行。",
          showOnCard: true,
        },
        {
          key: "allowEdit",
          label: "允许人工修改内容",
          type: "boolean",
          bindPath: "gate.allowEditPayload",
          defaultValue: true,
          showOnCard: true,
        },
      ];
    case "chamber":
      return [
        {
          key: "topic",
          label: "子流程主题变量",
          type: "text",
          defaultValue: "",
          description: "透传给子流程内部节点使用（{{topic}}）",
          showOnCard: true,
        },
        {
          key: "style",
          label: "输出风格",
          type: "select",
          options: optsOf(["默认", "精炼", "详尽", "创意"]),
          defaultValue: "默认",
          showOnCard: true,
        },
        {
          key: "batchCount",
          label: "批量份数",
          type: "slider",
          min: 1,
          max: 10,
          step: 1,
          defaultValue: 1,
          unit: "份",
          showOnCard: true,
        },
      ];
    case "subgraph":
      return [
        {
          key: "inputParam",
          label: "传入参数",
          type: "text",
          defaultValue: "",
          showOnCard: true,
        },
        {
          key: "verbose",
          label: "输出详细日志",
          type: "boolean",
          defaultValue: false,
          showOnCard: true,
        },
      ];
    case "collection":
    case "wiring":
    case "work_terminal":
    case "work_browser":
    case "flow_loop":
      return [];
  }
}

export interface ChamberInnerExposableGroup {
  innerUid: string;
  innerLabel: string;
  nodeClass: NodeClassId;
  candidates: ExposedControlDef[];
}

/** 扫描预制室内部的所有非总排节点，生成「一键暴露到外层芯片卡片」的候选调值项。 */
export function getChamberInnerNodeExposableParams(prefab: Prefab): ChamberInnerExposableGroup[] {
  if (resolveAssetKind(prefab) !== "chamber") return [];
  const nodes = prefab.defaults?.subgraph?.inlineGraph?.nodes;
  if (!nodes) return [];

  const groups: ChamberInnerExposableGroup[] = [];
  for (const node of Object.values(nodes)) {
    if (node.lifecycle !== "active") continue;
    if (node.uid === CHAMBER_INPUT_BUS_UID || node.uid === CHAMBER_OUTPUT_BUS_UID) continue;
    const cls = resolveNodeClass(node.primitive, node.overrides);
    const innerLabel = node.overrides?.label?.trim() || node.uid;
    const prefixKey = sanitizeUidPart(node.uid).slice(0, 14);
    const candidates: ExposedControlDef[] = [];

    if (cls === "media_image" || cls === "media_video") {
      candidates.push(
        {
          key: `${prefixKey}_prompt`,
          label: `${innerLabel} · 画面提示词`,
          type: "textarea",
          bindPath: `chamber:${node.uid}:mediaGen.prompt`,
          defaultValue: node.overrides?.mediaGen?.prompt ?? "",
          showOnCard: true,
        },
        {
          key: `${prefixKey}_aspect`,
          label: `${innerLabel} · 画面比例`,
          type: "select",
          bindPath: `chamber:${node.uid}:mediaGen.aspectRatio`,
          options: optsOf(["1:1", "16:9", "9:16", "4:3", "3:2"]),
          defaultValue: node.overrides?.mediaGen?.aspectRatio ?? (cls === "media_video" ? "16:9" : "1:1"),
          showOnCard: true,
        },
        {
          key: `${prefixKey}_count`,
          label: `${innerLabel} · 生成张数`,
          type: "slider",
          bindPath: `chamber:${node.uid}:mediaGen.count`,
          min: 1,
          max: 4,
          step: 1,
          defaultValue: node.overrides?.mediaGen?.count ?? 1,
          unit: "张",
          showOnCard: true,
        },
      );
    } else if (cls === "verifier") {
      candidates.push(
        {
          key: `${prefixKey}_target`,
          label: `${innerLabel} · 达标数量`,
          type: "number",
          bindPath: `chamber:${node.uid}:verifier.quotaLoop.targetCount`,
          min: 1,
          max: 20,
          step: 1,
          defaultValue: node.overrides?.verifier?.quotaLoop?.targetCount ?? 1,
          unit: "份",
          showOnCard: true,
        },
        {
          key: `${prefixKey}_persona`,
          label: `${innerLabel} · 评审指令`,
          type: "textarea",
          bindPath: `chamber:${node.uid}:persona`,
          defaultValue: node.overrides?.persona ?? "",
          showOnCard: true,
        },
      );
    } else {
      candidates.push({
        key: `${prefixKey}_persona`,
        label: `${innerLabel} · 核心指令`,
        type: "textarea",
        bindPath: `chamber:${node.uid}:persona`,
        defaultValue: node.overrides?.persona ?? "",
        showOnCard: true,
      });
    }

    candidates.push({
      key: `${prefixKey}_param`,
      label: `${innerLabel} · 自定义参数`,
      type: "text",
      bindPath: `chamber:${node.uid}:param`,
      defaultValue: "",
      showOnCard: true,
    });

    groups.push({ innerUid: node.uid, innerLabel, nodeClass: cls, candidates });
  }
  return groups;
}

// ═══════════════════════════════════════════════════════════════════════
// 四、节点包炸裂实例化（Pack Explosion Helper）
// ═══════════════════════════════════════════════════════════════════════

export type PackGraphOp =
  | { op: "instantiate_prefab"; prefabId: string; uid: string; overrides?: Partial<NodeConfig> }
  | { op: "add_custom_node"; uid: string; primitive: Primitive; config: Partial<NodeConfig> }
  | { op: "add_edge"; edge: EdgeDef };

export interface PackInstantiationResult {
  ops: PackGraphOp[];
  layoutPatch: Record<string, LayoutEntry>;
  createdUids: string[];
  localToUid: Record<string, string>;
}

function toIdSet(input?: Iterable<string> | Record<string, unknown> | null): Set<string> {
  if (!input) return new Set<string>();
  if (typeof (input as Iterable<string>)[Symbol.iterator] === "function") {
    return new Set<string>(input as Iterable<string>);
  }
  return new Set<string>(Object.keys(input as Record<string, unknown>));
}

function sanitizeUidPart(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned : "node";
}

function allocateUniqueUid(base: string, taken: Set<string>): string {
  const safeBase = sanitizeUidPart(base);
  if (!taken.has(safeBase)) {
    taken.add(safeBase);
    return safeBase;
  }
  for (let i = 2; i < 10_000; i += 1) {
    const candidate = `${safeBase}_${i}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
  const fallback = `${safeBase}_${Date.now().toString(36)}`;
  taken.add(fallback);
  return fallback;
}

/**
 * 将节点包（`Prefab` with `pack: PrefabPackDef`）在指定画布落点 `point` 展开为一组可原子提交的 GraphOps 与布局补丁：
 * - 为每个节点生成不与现有拓扑冲突的新 UID；
 * - 严格保留包内相对几何位置，并将整包包围盒中心对齐到 `point`（8px 栅格对齐）；
 * - 完整保留每个节点的自定义 layout 外观属性（shape / orientation / accentColor / surfaceColor / borderRadius 等）；
 * - 为每条内部连线生成 `enabled: true` 的 `add_edge` op。
 */
export function buildPackInstantiationOps(
  prefab: Prefab,
  point: { x: number; y: number },
  existingNodeUids: Iterable<string> | Record<string, unknown>,
  existingEdgeIds?: Iterable<string> | Record<string, unknown>,
): PackInstantiationResult {
  const pack = prefab.pack;
  if (!pack || !Array.isArray(pack.nodes) || pack.nodes.length === 0) {
    return { ops: [], layoutPatch: {}, createdUids: [], localToUid: {} };
  }

  const takenUids = toIdSet(existingNodeUids);
  const takenEdges = toIdSet(existingEdgeIds);
  const packPrefix = sanitizeUidPart(prefab.id.replace(/^ws:/, "").replace(/^builtin:/, ""));

  // 1. 计算包内所有节点的原始包围盒中心
  const resolvedDims = pack.nodes.map((nodeDef) => {
    const nodeClass = resolveNodeClass(nodeDef.primitive, nodeDef.overrides);
    const fallbackSize = defaultSizeForNode({
      primitive: nodeDef.primitive,
      nodeClass,
      prefabId: nodeDef.prefabId,
      shape: nodeDef.layout?.shape,
      aspectRatio: nodeDef.layout?.aspectRatio,
    });
    const x = Number.isFinite(nodeDef.layout?.x) ? nodeDef.layout.x : 0;
    const y = Number.isFinite(nodeDef.layout?.y) ? nodeDef.layout.y : 0;
    const w = typeof nodeDef.layout?.w === "number" && nodeDef.layout.w > 0 ? nodeDef.layout.w : fallbackSize.width;
    const h = typeof nodeDef.layout?.h === "number" && nodeDef.layout.h > 0 ? nodeDef.layout.h : fallbackSize.height;
    return { nodeDef, x, y, w, h };
  });

  const minX = Math.min(...resolvedDims.map((d) => d.x));
  const minY = Math.min(...resolvedDims.map((d) => d.y));
  const maxX = Math.max(...resolvedDims.map((d) => d.x + d.w));
  const maxY = Math.max(...resolvedDims.map((d) => d.y + d.h));
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;

  const snap = (v: number) => Math.round(v / CANVAS_GRID_STEP) * CANVAS_GRID_STEP;

  const ops: PackGraphOp[] = [];
  const layoutPatch: Record<string, LayoutEntry> = {};
  const createdUids: string[] = [];
  const localToUid: Record<string, string> = {};

  // 2. 为每个节点生成 op 与居中后的 layoutEntry
  for (const item of resolvedDims) {
    const { nodeDef, x, y, w, h } = item;
    const uid = allocateUniqueUid(`${packPrefix}_${nodeDef.localId}`, takenUids);
    localToUid[nodeDef.localId] = uid;
    createdUids.push(uid);

    const overrides = structuredClone(nodeDef.overrides ?? {});
    if (nodeDef.prefabId) {
      ops.push({
        op: "instantiate_prefab",
        prefabId: nodeDef.prefabId,
        uid,
        ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
      });
    } else {
      ops.push({
        op: "add_custom_node",
        uid,
        primitive: nodeDef.primitive,
        config: overrides,
      });
    }

    const { x: _ox, y: _oy, w: _ow, h: _oh, ...extraLayout } = nodeDef.layout ?? {};
    layoutPatch[uid] = {
      ...extraLayout,
      x: snap(x - centerX + point.x),
      y: snap(y - centerY + point.y),
      w,
      h,
    };
  }

  // 3. 为每条包内连线生成 enabled: true 的 add_edge op
  for (let i = 0; i < pack.edges.length; i += 1) {
    const edgeDef = pack.edges[i]!;
    const fromUid = localToUid[edgeDef.fromLocalId];
    const toUid = localToUid[edgeDef.toLocalId];
    if (!fromUid || !toUid || fromUid === toUid) continue;
    const edgeId = allocateUniqueUid(`e_${fromUid}_${toUid}_${i + 1}`, takenEdges);
    const edge: EdgeDef = {
      id: edgeId,
      from: fromUid,
      to: toUid,
      ...(edgeDef.fromPort ? { fromPort: edgeDef.fromPort } : {}),
      ...(edgeDef.toPort ? { toPort: edgeDef.toPort } : {}),
      kind: edgeDef.kind ?? "required",
      ...(edgeDef.conditionRoute ? { conditionRoute: edgeDef.conditionRoute } : {}),
      ...(edgeDef.label ? { label: edgeDef.label } : {}),
      enabled: true,
    };
    ops.push({ op: "add_edge", edge });
  }

  return { ops, layoutPatch, createdUids, localToUid };
}

// ═══════════════════════════════════════════════════════════════════════
// 五、三类工厂资产的空白脚手架 & Unity 变体 / 克隆辅助函数
// ═══════════════════════════════════════════════════════════════════════

/** 节点大类 → 对应底层原语与默认图标/配置。 */
export const NODE_CLASS_SCAFFOLD_MAP: Readonly<
  Record<
    NodeClassId,
    {
      primitive: Primitive;
      icon: string;
      defaultName: string;
      defaultDescription: string;
      buildDefaults: (label: string) => Partial<NodeConfig>;
    }
  >
> = Object.freeze({
  agent: {
    primitive: "worker",
    icon: "agent",
    defaultName: "自定义 AI 角色",
    defaultDescription: "可复用的 AI 角色节点预制件，支持提示词、工具与模型自定义。",
    buildDefaults: (label) => ({
      label,
      nodeClass: "agent",
      persona: "你是专业严谨的 AI 协作专家，请根据上游输入输出清晰、可执行的方案。",
      toolMode: "readonly",
      tools: ["read", "grep"],
      outputContract: { mode: "markdown" },
    }),
  },
  trigger: {
    primitive: "source",
    icon: "trigger",
    defaultName: "自定义触发器",
    defaultDescription: "支持 Cron 定时、文件监听或受鉴权本地 Webhook 的自动化工作流入口节点。",
    buildDefaults: (label) => ({
      label,
      nodeClass: "trigger",
      toolMode: "none",
      tools: [],
      source: { active: true, mode: "text", defaultContent: "" },
      trigger: {
        kind: "schedule",
        enabled: false,
        schedule: { mode: "cron", cron: "0 9 * * *", timezone: "local", misfirePolicy: "skip" },
        concurrencyPolicy: "skip",
        maxQueueDepth: 5,
        onFailure: "notify",
        runMode: "from_trigger",
      },
      ports: {
        inputs: [],
        outputs: [
          { id: "out", label: "触发载荷", dataType: "text", role: "artifact" },
          { id: "meta", label: "调度元信息", dataType: "json", role: "artifact" },
        ],
      },
    }),
  },
  media_image: {
    primitive: "worker",
    icon: "media-image",
    defaultName: "自定义绘图节点",
    defaultDescription: "参数化绘图预制件，预设画幅比例、风格提示词与参考图端口。",
    buildDefaults: (label) => ({
      label,
      nodeClass: "media_image",
      toolMode: "none",
      tools: [],
      mediaGen: {
        kind: "image",
        prompt: "高清写实质感，光线通透，构图均衡",
        negativePrompt: "模糊、畸变、水印",
        aspectRatio: "1:1",
        resolution: "1024x1024",
        count: 1,
      },
      ports: {
        inputs: [
          { id: "prompt", label: "画面描述", dataType: "text", role: "required", origin: "declared", delivery: "inline", bundleMode: "single" },
          { id: "ref_image", label: "参考图", dataType: "image", role: "context", optional: true, origin: "declared", delivery: "inline", bundleMode: "collection", multiple: true },
        ],
        outputs: [
          { id: "image", label: "生成图片", dataType: "image", role: "artifact", origin: "declared" },
        ],
      },
    }),
  },
  media_video: {
    primitive: "worker",
    icon: "media-video",
    defaultName: "自定义视频节点",
    defaultDescription: "参数化视频生成预制件，预设首尾帧输入与 16:9 镜头规格。",
    buildDefaults: (label) => ({
      label,
      nodeClass: "media_video",
      toolMode: "none",
      tools: [],
      mediaGen: {
        kind: "video",
        prompt: "电影感平稳推进镜头，自然光影过渡",
        aspectRatio: "16:9",
        resolution: "1080p",
        durationSec: 5,
        fps: 24,
        count: 1,
      },
      ports: {
        inputs: [
          { id: "prompt", label: "镜头脚本", dataType: "text", role: "required", origin: "declared", delivery: "inline", bundleMode: "single" },
          { id: "first_frame", label: "首帧图片", dataType: "image", role: "optional", optional: true, origin: "declared", delivery: "inline", bundleMode: "single" },
        ],
        outputs: [
          { id: "video", label: "生成成片", dataType: "video", role: "artifact", origin: "declared" },
        ],
      },
    }),
  },
  verifier: {
    primitive: "judge",
    icon: "verifier",
    defaultName: "自定义验收台",
    defaultDescription: "带验收标准、打回分支与达标数量配额循环的评审预制件。",
    buildDefaults: (label) => ({
      label,
      nodeClass: "verifier",
      persona: "请对照全部验收标准逐项严格审校，不满足时给出明确修改意见。",
      toolMode: "readonly",
      tools: ["read"],
      verifier: {
        mode: "ai_verify",
        quotaLoop: { enabled: true, targetCount: 1, maxRounds: 3 },
      },
      outputContract: {
        mode: "verdict",
        acceptance: ["内容完整准确，无明显逻辑漏洞", "格式符合下游交付规范"],
      },
      ports: {
        inputs: [
          { id: "in", label: "待验产出", dataType: "any", role: "required", origin: "declared", delivery: "inline", bundleMode: "single" },
        ],
        outputs: [
          { id: "pass", label: "通过", dataType: "text", role: "normal", origin: "declared" },
          { id: "reject", label: "打回修改", dataType: "text", role: "reject", origin: "declared" },
        ],
      },
    }),
  },
  resource: {
    primitive: "source",
    icon: "resource",
    defaultName: "自定义素材源",
    defaultDescription: "提供文本、图片、文档或外部挂载目录的起点节点预制件。",
    buildDefaults: (label) => ({
      label,
      nodeClass: "resource",
      toolMode: "none",
      tools: [],
      source: {
        active: true,
        supply: "infinite",
        mode: "text",
        defaultContent: "",
        attachments: [],
      },
      ports: {
        inputs: [],
        outputs: [
          { id: "out", label: "素材输出", dataType: "text", role: "normal", origin: "declared" },
        ],
      },
    }),
  },
  delivery: {
    primitive: "sink",
    icon: "package",
    defaultName: "自定义交付台",
    defaultDescription: "汇总上游结果并预览/导出到指定工作区路径的终点预制件。",
    buildDefaults: (label) => ({
      label,
      nodeClass: "delivery",
      toolMode: "none",
      tools: [],
      sink: {
        outputPath: "artifacts/delivery.md",
        format: "markdown",
        previewMode: "markdown",
        writeFile: false,
        writeMode: "overwrite",
        exportAttachments: true,
      },
      ports: {
        inputs: [
          { id: "in", label: "交付输入", dataType: "any", role: "required", multiple: true, origin: "declared", delivery: "inline", bundleMode: "collection" },
        ],
        outputs: [],
      },
    }),
  },
  bundle_ops: {
    primitive: "script",
    icon: "package",
    defaultName: "自定义打包分流",
    defaultDescription: "零模型确定性合并、拆包或按规则条件路由节点预制件。",
    buildDefaults: (label) => ({
      label,
      nodeClass: "bundle_ops",
      toolMode: "none",
      tools: [],
      bundleOps: {
        mode: "pack",
        packStrategy: "collection",
      },
      ports: {
        inputs: [
          { id: "in", label: "合流输入", dataType: "any", role: "required", multiple: true, origin: "declared", delivery: "inline", bundleMode: "collection" },
        ],
        outputs: [
          { id: "out", label: "封包输出", dataType: "bundle", role: "normal", origin: "declared" },
        ],
      },
    }),
  },
  knowledge: {
    primitive: "source",
    icon: "knowledge",
    defaultName: "自定义知识库",
    defaultDescription: "文档检索、记忆库或可回写错题本预制件。",
    buildDefaults: (label) => ({
      label,
      nodeClass: "knowledge",
      toolMode: "none",
      tools: [],
      knowledge: {
        storeKind: "rag",
        topK: 5,
        retrievalMode: "keyword",
        allowWriteBack: false,
        sourceDirs: [],
        entries: [],
      },
      ports: {
        inputs: [
          { id: "query", label: "检索问题", dataType: "text", role: "optional", optional: true, origin: "declared", delivery: "inline", bundleMode: "single" },
        ],
        outputs: [
          { id: "context", label: "检索知识", dataType: "document", role: "normal", origin: "declared" },
        ],
      },
    }),
  },
  collection: {
    primitive: "script",
    icon: "inbox",
    defaultName: "自定义集合节点",
    defaultDescription: "资源栏/文件夹/相册/文档篮/产物篮的集合预制件，只存引用。",
    buildDefaults: (label) => ({
      label,
      nodeClass: "collection",
      toolMode: "none",
      tools: [],
      collection: { kind: "shelf", title: label, items: [] },
      ports: {
        inputs: [
          { id: "in", label: "补充资源", dataType: "any", role: "optional", multiple: true, origin: "declared", bundleMode: "collection" },
        ],
        outputs: [
          { id: "items", label: "集合输出", dataType: "bundle", role: "artifact", multiple: true, origin: "declared", bundleMode: "collection" },
        ],
      },
    }),
  },
  script: {
    primitive: "script",
    icon: "script",
    defaultName: "自定义脚本工具",
    defaultDescription: "零 AI 额度的 JS / Python / 命令行脚本执行预制件。",
    buildDefaults: (label) => ({
      label,
      nodeClass: "script",
      toolMode: "none",
      tools: [],
      script: {
        runtime: "js",
        command: "",
        code: "// 读取上游输入并返回转换后的结果\nreturn input;",
        timeoutMs: 30_000,
      },
      ports: {
        inputs: [
          { id: "in", label: "脚本输入", dataType: "text", role: "required", origin: "declared", delivery: "inline", bundleMode: "single" },
        ],
        outputs: [
          { id: "out", label: "脚本输出", dataType: "text", role: "normal", origin: "declared" },
        ],
      },
    }),
  },
  gate: {
    primitive: "gate",
    icon: "gate",
    defaultName: "自定义人工闸门",
    defaultDescription: "流程暂停审批点，等待人工批准、修订或驳回。",
    buildDefaults: (label) => ({
      label,
      nodeClass: "gate",
      toolMode: "none",
      tools: [],
      gate: {
        promptTemplate: "请审阅当前阶段产出，确认无误后放行。",
        allowEditPayload: true,
        options: ["批准通过", "打回修改"],
      },
      ports: {
        inputs: [
          { id: "in", label: "待审内容", dataType: "any", role: "required", origin: "declared", delivery: "inline", bundleMode: "single" },
        ],
        outputs: [
          { id: "pass", label: "批准放行", dataType: "text", role: "normal", origin: "declared" },
          { id: "reject", label: "打回修改", dataType: "text", role: "reject", origin: "declared" },
        ],
      },
    }),
  },
  chamber: {
    primitive: "subgraph",
    icon: "chamber",
    defaultName: "自定义子流程",
    defaultDescription: "封装内部子流程与引脚总排的可复用复合节点。",
    buildDefaults: (label) => {
      const bundle = createEmptyChamber({ id: "chamber_inline", name: label });
      return {
        label,
        nodeClass: "chamber",
        toolMode: "none",
        tools: [],
        ports: bundle.ports,
        subgraph: {
          mode: "chamber",
          targetGraphId: "",
          inputMap: {},
          outputMap: {},
          inlineGraph: bundle.inlineGraph,
          inlineLayout: bundle.inlineLayout,
        },
      };
    },
  },
  subgraph: {
    primitive: "subgraph",
    icon: "subgraph",
    defaultName: "自定义引用产线",
    defaultDescription: "引用工作区中另一条产线作为可复用复合节点。",
    buildDefaults: (label) => ({
      label,
      nodeClass: "subgraph",
      toolMode: "none",
      tools: [],
      subgraph: {
        mode: "external",
        targetGraphId: "",
        inputMap: {},
        outputMap: {},
      },
      ports: {
        inputs: [
          { id: "in", label: "产线输入", dataType: "any", role: "required", origin: "declared", delivery: "inline", bundleMode: "single" },
        ],
        outputs: [
          { id: "out", label: "产线输出", dataType: "text", role: "normal", origin: "declared" },
        ],
      },
    }),
  },
  wiring: {
    primitive: "script",
    icon: "wiring",
    defaultName: "布线元件",
    defaultDescription: "纯布线走线元件（线头 / 集线器 / 传线盒组），编译期透明缝合、零运行开销。",
    buildDefaults: (label) => ({
      label,
      nodeClass: "wiring",
      toolMode: "none",
      tools: [],
      script: { runtime: "system", command: "", timeoutMs: 1_000 },
      wiring: { kind: "reroute" },
    }),
  },
  ...buildW29ClassScaffolds<{
    primitive: Primitive;
    icon: string;
    defaultName: string;
    defaultDescription: string;
    buildDefaults: (label: string) => Partial<NodeConfig>;
  }>(),
});

/** 可供新建单节点预制件选择的 11 个单节点大类（chamber 由专属「新建预制室」入口创建）。 */
export const SINGLE_NODE_FACTORY_CLASSES: readonly NodeClassId[] = Object.freeze([
  "agent",
  "media_image",
  "media_video",
  "verifier",
  "resource",
  "delivery",
  "bundle_ops",
  "knowledge",
  "collection",
  "script",
  "gate",
  "subgraph",
]);

/** 创建空白的单节点预制件草稿（`ws:*`，支持任意 11+1 节点大类）。 */
export function createBlankNodePrefabDraft(
  nodeClass: NodeClassId = "agent",
  opts?: { name?: string; id?: string; existingIds?: Iterable<string> },
): Prefab {
  const scaffold = NODE_CLASS_SCAFFOLD_MAP[nodeClass] ?? NODE_CLASS_SCAFFOLD_MAP.agent;
  const name = opts?.name?.trim() || scaffold.defaultName;
  const id = opts?.id
    ? sanitizeWorkspacePrefabId(opts.id, nodeClass)
    : makeUniqueWorkspacePrefabId(`${nodeClass}-${name}`, opts?.existingIds, nodeClass);

  return {
    id,
    name,
    description: scaffold.defaultDescription,
    category: "custom",
    icon: scaffold.icon,
    primitive: scaffold.primitive,
    version: 1,
    builtin: false,
    assetKind: nodeClass === "chamber" ? "chamber" : "node",
    defaults: scaffold.buildDefaults(name),
    presentation: defaultPresentationForClass(nodeClass),
  };
}

/** 创建空白的预制室（芯片）预制件草稿，自动预置 `__chamber_in__` / `__chamber_out__` 总排并同步外壳端口。 */
export function createBlankChamberPrefabDraft(opts?: {
  name?: string;
  id?: string;
  existingIds?: Iterable<string>;
  inputs?: PortDef[];
  outputs?: PortDef[];
}): Prefab {
  const name = opts?.name?.trim() || "自定义子流程";
  const id = opts?.id
    ? sanitizeWorkspacePrefabId(opts.id, "chamber")
    : makeUniqueWorkspacePrefabId(`chamber-${name}`, opts?.existingIds, "chamber");

  const bundle = createEmptyChamber({
    id: `${id.replace(/^ws:/, "")}_inline`,
    name,
    ...(opts?.inputs ? { inputs: opts.inputs } : {}),
    ...(opts?.outputs ? { outputs: opts.outputs } : {}),
  });

  return {
    id,
    name,
    description: "封装内部子流程与左右引脚总排的可复用预制件，拖入画布即可复用并随时钻入调试。",
    category: "custom",
    icon: "chamber",
    primitive: "subgraph",
    version: 1,
    builtin: false,
    assetKind: "chamber",
    defaults: {
      label: name,
      nodeClass: "chamber",
      toolMode: "none",
      tools: [],
      ports: bundle.ports,
      subgraph: {
        mode: "chamber",
        targetGraphId: "",
        inputMap: {},
        outputMap: {},
        inlineGraph: bundle.inlineGraph,
        inlineLayout: bundle.inlineLayout,
      },
    },
    presentation: defaultPresentationForClass("chamber"),
  };
}

/** 创建空白的节点包预制件草稿（默认预置 2 个已连线的示例节点，亦可传入 `withSampleNodes: false` 创建空包）。 */
export function createBlankPackPrefabDraft(opts?: {
  name?: string;
  id?: string;
  existingIds?: Iterable<string>;
  withSampleNodes?: boolean;
}): Prefab {
  const name = opts?.name?.trim() || "自定义节点包";
  const id = opts?.id
    ? sanitizeWorkspacePrefabId(opts.id, "pack")
    : makeUniqueWorkspacePrefabId(`pack-${name}`, opts?.existingIds, "pack");

  const withSamples = opts?.withSampleNodes !== false;
  const nodes: PrefabPackNodeDef[] = withSamples
    ? [
        {
          localId: "step_exec",
          primitive: "worker",
          overrides: {
            label: "核心执行",
            nodeClass: "agent",
            persona: "根据输入需求完成主体创作与整理。",
            toolMode: "readonly",
            tools: ["read"],
          },
          layout: { x: 0, y: 0, w: 268, h: 168, shape: "card" },
        },
        {
          localId: "step_verify",
          primitive: "judge",
          overrides: {
            label: "质检验收",
            nodeClass: "verifier",
            persona: "核查上游产出是否满足质量与格式标准。",
            toolMode: "readonly",
            tools: ["read"],
            outputContract: { mode: "verdict", acceptance: ["结果完整准确"] },
          },
          layout: { x: 360, y: 0, w: 280, h: 184, shape: "card" },
        },
      ]
    : [];

  const edges: PrefabPackEdgeDef[] = withSamples
    ? [
        {
          fromLocalId: "step_exec",
          toLocalId: "step_verify",
          kind: "required" as EdgeKind,
          label: "提交评审",
        },
      ]
    : [];

  const pack: PrefabPackDef = { nodes, edges };

  return {
    id,
    name,
    description: "包含多节点协作结构的局部流程包，拖入主画布后自动展开为真实节点与连线。",
    category: "custom",
    icon: "package",
    primitive: "worker",
    version: 1,
    builtin: false,
    assetKind: "pack",
    defaults: {
      label: name,
    },
    pack,
  };
}

/** 同步预制室 Prefab 的外壳端口与内部 `__chamber_in__` / `__chamber_out__` 总排引脚。 */
export function syncChamberPrefabPorts(
  prefab: Prefab,
  direction: ChamberPortSyncDirection = "outer_to_inner",
): Prefab {
  if (resolveAssetKind(prefab) !== "chamber") return prefab;
  const synthetic: NodeInstance = {
    uid: prefab.id.replace(/^ws:/, "") || "chamber_prefab",
    primitive: "subgraph",
    overrides: structuredClone(prefab.defaults ?? {}),
    lifecycle: "active",
    execMode: "active",
  };
  const synced = syncChamberPorts(synthetic, direction);
  return {
    ...prefab,
    defaults: synced.overrides,
  };
}

/** 从任意已有预制件（系统原件或工作区预制件）派生一个自定义版本草稿（保留继承关系）。 */
export function createVariantDraftFromPrefab(
  source: Prefab,
  existingIds: Iterable<string> = [],
  opts?: { customSuffix?: string },
): Prefab {
  const assetKind = resolveAssetKind(source);
  const cleanName = getCleanPrefabDisplayName(source.name);
  const suffix = opts?.customSuffix?.trim() || "自定义版";
  const name = `${cleanName} ${suffix}`;
  const id = makeUniqueWorkspacePrefabId(`${source.id.replace(/^(builtin|ws):/, "")}-custom`, existingIds, "custom");
  const nodeClass = resolveNodeClass(source.primitive, source.defaults);

  return {
    id, name,
    description: source.description ? `基于「${cleanName}」定制：${source.description}` : `基于「${cleanName}」的自定义版本`,
    category: "custom", icon: renderPrefabIcon(source), primitive: source.primitive,
    extendsPrefabId: source.id, version: 1, builtin: false, assetKind,
    defaults: structuredClone(source.defaults ?? {}),
    presentation: structuredClone(source.presentation ?? defaultPresentationForClass(nodeClass)),
    ...(source.pack ? { pack: structuredClone(source.pack) } : {}),
  };
}

/** 将任意预制件克隆为完全独立（无 extendsPrefabId 继承链）的工作区预制件草稿。 */
export function clonePrefabAsStandalone(
  source: Prefab,
  existingIds: Iterable<string> = [],
  prefabsById: Record<string, Prefab> = {},
): Prefab {
  const assetKind = resolveAssetKind(source);
  const cleanName = getCleanPrefabDisplayName(source.name);
  const name = `${cleanName} 副本`;
  const id = makeUniqueWorkspacePrefabId(`${source.id.replace(/^(builtin|ws):/, "")}-copy`, existingIds, "copy");
  const mergedDefaults =
    Object.keys(prefabsById).length > 0
      ? (deepMergeConfigField(
          resolvePrefabDefaults(source.extendsPrefabId, prefabsById).defaults,
          source.defaults ?? {},
        ) as Partial<NodeConfig>)
      : structuredClone(source.defaults ?? {});
  const nodeClass = resolveNodeClass(source.primitive, mergedDefaults);

  return {
    id,
    name,
    description: source.description || `由「${cleanName}」复制的独立预制件`,
    category: "custom",
    icon: renderPrefabIcon(source),
    primitive: source.primitive,
    version: 1,
    builtin: false,
    assetKind,
    defaults: mergedDefaults,
    presentation: structuredClone(source.presentation ?? defaultPresentationForClass(nodeClass)),
    ...(source.pack ? { pack: structuredClone(source.pack) } : {}),
  };
}

/** 扫描当前拓扑中所有引用指定预制件的活跃节点实例（用于「实例与同步」页签）。 */
export interface PrefabInstanceUsage {
  uid: string;
  label: string;
  syncedPrefabVersion?: number;
  isOutdated: boolean;
  overrideKeys: string[];
  hasOverrides: boolean;
}

export function findPrefabInstancesInTopology(
  prefab: Prefab,
  topology: { nodes?: Record<string, NodeInstance> } | null | undefined,
): PrefabInstanceUsage[] {
  if (!topology?.nodes) return [];
  const list: PrefabInstanceUsage[] = [];
  for (const node of Object.values(topology.nodes)) {
    if (node.lifecycle !== "active") continue;
    if (node.prefabId !== prefab.id) continue;
    const overrideKeys = Object.keys(node.overrides ?? {}).filter(
      (k) => (node.overrides as Record<string, unknown>)[k] !== undefined,
    );
    const syncedVersion = node.syncedPrefabVersion;
    list.push({
      uid: node.uid,
      label: node.overrides?.label?.trim() || prefab.defaults?.label?.trim() || prefab.name || node.uid,
      ...(syncedVersion !== undefined ? { syncedPrefabVersion: syncedVersion } : {}),
      isOutdated: syncedVersion !== undefined && syncedVersion < prefab.version,
      overrideKeys,
      hasOverrides: overrideKeys.length > 0,
    });
  }
  return list.sort((a, b) => a.label.localeCompare(b.label, "zh-Hans-CN") || a.uid.localeCompare(b.uid));
}

/** 为预制室内的非总排节点自动分配干净位置，或自动排列节点包内的所有节点。 */
export function autoArrangePackNodes(pack: PrefabPackDef): PrefabPackDef {
  if (pack.nodes.length === 0) return pack;
  // 简单拓扑层级排序（无环按入度分层，环内节点保序）
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const n of pack.nodes) { inDegree.set(n.localId, 0); outgoing.set(n.localId, []); }
  for (const e of pack.edges) {
    if (!inDegree.has(e.fromLocalId) || !inDegree.has(e.toLocalId) || e.fromLocalId === e.toLocalId) continue;
    inDegree.set(e.toLocalId, (inDegree.get(e.toLocalId) ?? 0) + 1);
    outgoing.get(e.fromLocalId)!.push(e.toLocalId);
  }
  const layer = new Map<string, number>();
  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) { queue.push(id); layer.set(id, 0); }
  }
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++]!;
    const curLayer = layer.get(cur) ?? 0;
    for (const next of outgoing.get(cur) ?? []) {
      layer.set(next, Math.max(layer.get(next) ?? 0, curLayer + 1));
      const rem = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, rem);
      if (rem === 0) queue.push(next);
    }
  }
  for (const n of pack.nodes) { if (!layer.has(n.localId)) layer.set(n.localId, 0); }
  const buckets = new Map<number, PrefabPackNodeDef[]>();
  for (const n of pack.nodes) {
    const l = layer.get(n.localId) ?? 0;
    const arr = buckets.get(l) ?? [];
    arr.push(n);
    buckets.set(l, arr);
  }
  const positions = new Map<string, { x: number; y: number }>();
  for (const l of [...buckets.keys()].sort((a, b) => a - b)) {
    buckets.get(l)!.forEach((node, rowIdx) => { positions.set(node.localId, { x: l * 340, y: rowIdx * 220 }); });
  }
  return {
    edges: structuredClone(pack.edges),
    nodes: pack.nodes.map((node) => {
      const pos = positions.get(node.localId) ?? { x: node.layout.x, y: node.layout.y };
      return { ...structuredClone(node), layout: { ...structuredClone(node.layout), x: pos.x, y: pos.y } };
    }),
  };
}

/** 预制室内部拓扑分层自动排布：左侧输入总排、中间按拓扑深度分层无重叠 8px 对齐、右侧输出总排。 */
export function autoArrangeChamberNodes(prefab: Prefab): Prefab {
  if (resolveAssetKind(prefab) !== "chamber") return prefab;
  const sub = prefab.defaults?.subgraph;
  if (!sub?.inlineGraph) return prefab;
  const inlineGraph = sub.inlineGraph;
  const inlineLayout: Layout = structuredClone(
    sub.inlineLayout ?? { schemaVersion: 1, graphId: inlineGraph.id, nodes: {} },
  );
  const innerNodes = Object.values(inlineGraph.nodes)
    .filter((n) => n.lifecycle === "active" && n.uid !== CHAMBER_INPUT_BUS_UID && n.uid !== CHAMBER_OUTPUT_BUS_UID)
    .sort((a, b) => {
      const la = inlineLayout.nodes[a.uid];
      const lb = inlineLayout.nodes[b.uid];
      return ((la?.y ?? 0) - (lb?.y ?? 0)) || ((la?.x ?? 0) - (lb?.x ?? 0)) || a.uid.localeCompare(b.uid);
    });
  const inBusPrev = inlineLayout.nodes[CHAMBER_INPUT_BUS_UID] ?? { x: 48, y: 120, w: 224, h: 144 };
  const outBusPrev = inlineLayout.nodes[CHAMBER_OUTPUT_BUS_UID] ?? { x: 760, y: 120, w: 224, h: 144 };
  const inBusW = Math.max(184, inBusPrev.w || 224);
  const inBusH = Math.max(112, inBusPrev.h || 144);
  const outBusW = Math.max(184, outBusPrev.w || 224);
  const outBusH = Math.max(112, outBusPrev.h || 144);
  const inBusX = snapToGrid(48);
  const colGap = 80;
  const rowGap = 48;
  const baseTop = 80;
  if (innerNodes.length === 0) {
    inlineLayout.nodes[CHAMBER_INPUT_BUS_UID] = { ...inBusPrev, x: inBusX, y: snapToGrid(120), w: inBusW, h: inBusH };
    inlineLayout.nodes[CHAMBER_OUTPUT_BUS_UID] = { ...outBusPrev, x: snapToGrid(inBusX + inBusW + 240), y: snapToGrid(120), w: outBusW, h: outBusH };
    return { ...prefab, defaults: { ...prefab.defaults, subgraph: { ...sub, inlineLayout } } };
  }
  const innerSet = new Set(innerNodes.map((n) => n.uid));
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const n of innerNodes) { inDegree.set(n.uid, 0); outgoing.set(n.uid, []); incoming.set(n.uid, []); }
  for (const e of Object.values(inlineGraph.edges ?? {})) {
    if (e.enabled === false || !innerSet.has(e.from) || !innerSet.has(e.to) || e.from === e.to) continue;
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
    outgoing.get(e.from)!.push(e.to);
    incoming.get(e.to)!.push(e.from);
  }
  const layer = new Map<string, number>();
  const queue: string[] = [];
  for (const n of innerNodes) {
    if ((inDegree.get(n.uid) ?? 0) === 0) { queue.push(n.uid); layer.set(n.uid, 0); }
  }
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]!;
    const curLayer = layer.get(cur) ?? 0;
    for (const next of outgoing.get(cur) ?? []) {
      layer.set(next, Math.max(layer.get(next) ?? 0, curLayer + 1));
      const rem = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, rem);
      if (rem === 0) queue.push(next);
    }
  }
  for (const n of innerNodes) {
    if (layer.has(n.uid)) continue;
    let best = 0;
    for (const pred of incoming.get(n.uid) ?? []) {
      if (layer.has(pred)) best = Math.max(best, layer.get(pred)! + 1);
    }
    layer.set(n.uid, best);
  }
  const buckets = new Map<number, Array<{ uid: string; w: number; h: number; prev?: LayoutEntry }>>();
  for (const n of innerNodes) {
    const prev = inlineLayout.nodes[n.uid];
    const cls = resolveNodeClass(n.primitive, n.overrides);
    const defSize = defaultSizeForNode({ primitive: n.primitive, nodeClass: cls, prefabId: n.prefabId, shape: prev?.shape });
    const w = Math.max(184, prev?.w && prev.w > 0 ? prev.w : defSize.width);
    const h = Math.max(96, prev?.h && prev.h > 0 ? prev.h : defSize.height);
    const l = layer.get(n.uid) ?? 0;
    const list = buckets.get(l) ?? [];
    list.push({ uid: n.uid, w, h, prev });
    buckets.set(l, list);
  }
  const sortedLayers = [...buckets.keys()].sort((a, b) => a - b);
  const colHeights = new Map<number, number>();
  let maxColHeight = Math.max(inBusH, outBusH);
  for (const l of sortedLayers) {
    const list = buckets.get(l)!;
    const totalH = list.reduce((sum, item) => sum + item.h, 0) + Math.max(0, list.length - 1) * rowGap;
    colHeights.set(l, totalH);
    maxColHeight = Math.max(maxColHeight, totalH);
  }
  let cursorX = snapToGrid(inBusX + inBusW + colGap);
  for (const l of sortedLayers) {
    const list = buckets.get(l)!;
    const colW = Math.max(...list.map((item) => item.w));
    const colH = colHeights.get(l) ?? 0;
    let cursorY = Math.max(48, snapToGrid(baseTop + (maxColHeight - colH) / 2));
    for (const item of list) {
      inlineLayout.nodes[item.uid] = { ...(item.prev ?? {}), x: snapToGrid(cursorX), y: snapToGrid(cursorY), w: item.w, h: item.h };
      cursorY = snapToGrid(cursorY + item.h + rowGap);
    }
    cursorX = snapToGrid(cursorX + colW + colGap);
  }
  inlineLayout.nodes[CHAMBER_INPUT_BUS_UID] = {
    ...inBusPrev, x: inBusX, y: Math.max(48, snapToGrid(baseTop + (maxColHeight - inBusH) / 2)), w: inBusW, h: inBusH,
  };
  inlineLayout.nodes[CHAMBER_OUTPUT_BUS_UID] = {
    ...outBusPrev, x: snapToGrid(cursorX), y: Math.max(48, snapToGrid(baseTop + (maxColHeight - outBusH) / 2)), w: outBusW, h: outBusH,
  };
  return { ...prefab, defaults: { ...prefab.defaults, subgraph: { ...sub, inlineLayout } } };
}

/** 校验预制件草稿在调用 `prefab.save` 前的必填项，返回中文错误提示或 null。 */
export function validatePrefabDraftForSave(prefab: Prefab): string | null {
  if (prefab.builtin || prefab.id.startsWith("builtin:")) {
    return "内置预制件为只读模板，请先点击「创建自定义版」或「复制为独立预制件」。";
  }
  if (!prefab.id.startsWith("ws:") || prefab.id.length <= 3) {
    return "内部标识无效，请检查名称或重试保存。";
  }
  const suffix = prefab.id.slice(3);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(suffix)) {
    return "内部标识仅支持英文字母、数字、连字符和下划线。";
  }
  if (!prefab.name || prefab.name.trim().length === 0) {
    return "请填写预制件名称。";
  }
  const kind = resolveAssetKind(prefab);
  if (kind === "chamber") {
    const inlineNodes = prefab.defaults?.subgraph?.inlineGraph?.nodes;
    if (!inlineNodes?.[CHAMBER_INPUT_BUS_UID] || !inlineNodes?.[CHAMBER_OUTPUT_BUS_UID]) {
      return "子流程缺少输入/输出总排节点，请重新初始化端口总排。";
    }
  }
  if (kind === "pack") {
    if (!prefab.pack || !Array.isArray(prefab.pack.nodes)) {
      return "节点包缺少有效的成员节点定义。";
    }
  }
  return null;
}

interface RectBox { x: number; y: number; w: number; h: number }
function snapToGrid(v: number): number { return Math.round(v / CANVAS_GRID_STEP) * CANVAS_GRID_STEP; }
function boxesOverlap(a: RectBox, b: RectBox, gap: number): boolean {
  return a.x < b.x + b.w + gap && a.x + a.w + gap > b.x && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;
}

/**
 * 在不与已有节点包围盒重叠的前提下，按行列扫描选取首个网格对齐落点；
 * 若所有行列槽位均被占用，则沿 (+48, +48) 对角线错峰兜底，确保连续点击绝不堆叠。
 */
function pickNonOverlappingPosition(opts: {
  existing: readonly RectBox[]; width: number; height: number; startX: number; startY: number;
  cols: number; colStep: number; rowStep: number; gap?: number;
}): { x: number; y: number } {
  const gap = opts.gap ?? 20;
  const cols = Math.max(1, opts.cols);
  for (let row = 0; row < 48; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const candidate: RectBox = { x: snapToGrid(opts.startX + col * opts.colStep), y: snapToGrid(opts.startY + row * opts.rowStep), w: opts.width, h: opts.height };
      if (!opts.existing.some((box) => boxesOverlap(candidate, box, gap))) return { x: candidate.x, y: candidate.y };
    }
  }
  for (let step = 1; step <= 64; step += 1) {
    const candidate: RectBox = { x: snapToGrid(opts.startX + step * 48), y: snapToGrid(opts.startY + step * 48), w: opts.width, h: opts.height };
    if (!opts.existing.some((box) => boxesOverlap(candidate, box, gap))) return { x: candidate.x, y: candidate.y };
  }
  return { x: snapToGrid(opts.startX + opts.existing.length * 48), y: snapToGrid(opts.startY + opts.existing.length * 48) };
}

/** 向预制室内部添加一个子节点（支持指定拖放坐标，返回新 Prefab，不原地修改）。 */
export function addInternalNodeToChamberPrefab(
  prefab: Prefab, sourcePrefab: Prefab, position?: { x: number; y: number },
): { prefab: Prefab; addedUid: string } {
  const synced = syncChamberPrefabPorts(prefab, "merge");
  const sub = synced.defaults.subgraph!;
  const inlineGraph = structuredClone(sub.inlineGraph!);
  const inlineLayout: Layout = structuredClone(sub.inlineLayout ?? { schemaVersion: 1, graphId: inlineGraph.id, nodes: {} });
  const existingUids = new Set(Object.keys(inlineGraph.nodes));
  const baseSlug = sanitizeUidPart(sourcePrefab.id.replace(/^(builtin|ws):/, ""));
  const addedUid = allocateUniqueUid(`inner_${baseSlug}`, existingUids);
  const nodeClass = resolveNodeClass(sourcePrefab.primitive, sourcePrefab.defaults);
  const size = defaultSizeForNode({ primitive: sourcePrefab.primitive, nodeClass, prefabId: sourcePrefab.id, shape: sourcePrefab.presentation?.shape });
  const nodeW = sourcePrefab.presentation?.w ?? size.width;
  const nodeH = sourcePrefab.presentation?.h ?? size.height;

  // 收集当前全部活跃内部节点（含左右总排）的占位框，避免新节点堆叠或压住总排
  const existingBoxes: RectBox[] = [];
  for (const [uid, node] of Object.entries(inlineGraph.nodes)) {
    if (node.lifecycle !== "active") continue;
    const entry = inlineLayout.nodes[uid];
    if (!entry) continue;
    existingBoxes.push({ x: entry.x, y: entry.y, w: Math.max(180, entry.w || 220), h: Math.max(96, entry.h || 112) });
  }

  let resolvedPos: { x: number; y: number };
  if (position) {
    resolvedPos = { x: snapToGrid(position.x), y: snapToGrid(position.y) };
  } else {
    const inBus = inlineLayout.nodes[CHAMBER_INPUT_BUS_UID];
    const outBus = inlineLayout.nodes[CHAMBER_OUTPUT_BUS_UID];
    const corridorLeft = inBus ? snapToGrid(inBus.x + Math.max(180, inBus.w || 236) + 48) : 368;
    const corridorRight = outBus ? outBus.x : 760;
    const colStep = Math.max(288, snapToGrid(nodeW + 40));
    const rowStep = Math.max(168, snapToGrid(nodeH + 32));
    const availableW = Math.max(0, corridorRight - corridorLeft - 24);
    const corridorCols = Math.max(1, Math.min(3, Math.floor((availableW + 40) / colStep)));
    // 若新节点较宽（如视频节点）超出当前输出总排左边界，先把输出总排向右留出呼吸空间
    const minOutBusX = snapToGrid(corridorLeft + nodeW + 64);
    if (outBus && outBus.x < minOutBusX) {
      outBus.x = minOutBusX;
      const outBox = existingBoxes.find((b) => b.y === outBus.y && Math.abs(b.w - Math.max(180, outBus.w || 236)) <= 1);
      if (outBox) outBox.x = minOutBusX;
    }
    resolvedPos = pickNonOverlappingPosition({ existing: existingBoxes, width: nodeW, height: nodeH, startX: corridorLeft, startY: 96, cols: corridorCols, colStep, rowStep, gap: 20 });
  }

  inlineGraph.nodes[addedUid] = {
    uid: addedUid, prefabId: sourcePrefab.id, primitive: sourcePrefab.primitive,
    overrides: structuredClone({ ...sourcePrefab.defaults, label: sourcePrefab.defaults?.label || getCleanPrefabDisplayName(sourcePrefab.name) }),
    lifecycle: "active", execMode: "active", syncedPrefabVersion: sourcePrefab.version,
  };
  inlineLayout.nodes[addedUid] = {
    x: resolvedPos.x, y: resolvedPos.y, w: nodeW, h: nodeH,
    ...(sourcePrefab.presentation?.shape ? { shape: sourcePrefab.presentation.shape } : {}),
    ...(sourcePrefab.presentation?.accentColor ? { accentColor: sourcePrefab.presentation.accentColor } : {}),
  };
  return { addedUid, prefab: { ...synced, defaults: { ...synced.defaults, subgraph: { ...sub, inlineGraph, inlineLayout } } } };
}

/** 向节点包添加一个节点成员（支持指定拖放坐标，返回新 Prefab，不原地修改）。 */
export function addNodeToPackPrefab(
  prefab: Prefab,
  sourcePrefab: Prefab,
  position?: { x: number; y: number },
): { prefab: Prefab; addedLocalId: string } {
  const prevPack: PrefabPackDef = structuredClone(prefab.pack ?? { nodes: [], edges: [] });
  const existingLocalIds = new Set(prevPack.nodes.map((n) => n.localId));
  const baseSlug = sanitizeUidPart(sourcePrefab.id.replace(/^(builtin|ws):/, ""));
  const addedLocalId = allocateUniqueUid(baseSlug, existingLocalIds);

  const nodeClass = resolveNodeClass(sourcePrefab.primitive, sourcePrefab.defaults);
  const size = defaultSizeForNode({
    primitive: sourcePrefab.primitive,
    nodeClass,
    prefabId: sourcePrefab.id,
    shape: sourcePrefab.presentation?.shape,
  });

  const nodeW = sourcePrefab.presentation?.w ?? size.width;
  const nodeH = sourcePrefab.presentation?.h ?? size.height;

  const existingBoxes: RectBox[] = prevPack.nodes.map((n) => ({
    x: n.layout.x,
    y: n.layout.y,
    w: Math.max(200, n.layout.w || 268),
    h: Math.max(100, n.layout.h || 168),
  }));

  const resolvedPos = position
    ? { x: snapToGrid(position.x), y: snapToGrid(position.y) }
    : pickNonOverlappingPosition({
        existing: existingBoxes,
        width: nodeW,
        height: nodeH,
        startX: 0,
        startY: 0,
        cols: 3,
        colStep: Math.max(344, snapToGrid(nodeW + 56)),
        rowStep: Math.max(224, snapToGrid(nodeH + 40)),
        gap: 24,
      });

  prevPack.nodes.push({
    localId: addedLocalId,
    prefabId: sourcePrefab.id,
    primitive: sourcePrefab.primitive,
    overrides: structuredClone({
      ...sourcePrefab.defaults,
      label: sourcePrefab.defaults?.label || getCleanPrefabDisplayName(sourcePrefab.name),
    }),
    layout: {
      x: resolvedPos.x,
      y: resolvedPos.y,
      w: nodeW,
      h: nodeH,
      ...(sourcePrefab.presentation?.shape ? { shape: sourcePrefab.presentation.shape } : {}),
      ...(sourcePrefab.presentation?.accentColor ? { accentColor: sourcePrefab.presentation.accentColor } : {}),
      ...(sourcePrefab.presentation?.surfaceColor ? { surfaceColor: sourcePrefab.presentation.surfaceColor } : {}),
      ...(sourcePrefab.presentation?.borderRadius !== undefined
        ? { borderRadius: sourcePrefab.presentation.borderRadius }
        : {}),
      ...(sourcePrefab.presentation?.orientation !== undefined
        ? { orientation: sourcePrefab.presentation.orientation }
        : {}),
    },
  });

  return {
    addedLocalId,
    prefab: {
      ...prefab,
      assetKind: "pack",
      pack: prevPack,
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════
// 六、主画布选区 → 节点包 / 预制室构建辅助（供画布右键一键沉淀到工厂）
// ═══════════════════════════════════════════════════════════════════════

export interface BuildFromSelectionParams {
  name: string;
  selectedUids: string[];
  topology: Topology;
  layout: Layout | null;
  existingPrefabIds: string[];
}

/** 将主画布中选中的多个节点及其内部连线打包为一个可复用的节点包预制件（`assetKind: "pack"`）。 */
export function buildPackFromSelection(params: BuildFromSelectionParams): Prefab {
  const { topology, layout, existingPrefabIds } = params;
  const name = params.name.trim() || "我的节点包";
  const selectedSet = new Set(
    params.selectedUids.filter((uid) => {
      if (uid === CHAMBER_INPUT_BUS_UID || uid === CHAMBER_OUTPUT_BUS_UID) return false;
      const node = topology.nodes[uid];
      return Boolean(node && node.lifecycle === "active");
    }),
  );

  const selectedNodes = [...selectedSet].map((uid) => topology.nodes[uid]!);
  const snap = (v: number) => Math.round(v / CANVAS_GRID_STEP) * CANVAS_GRID_STEP;

  const rawEntries = selectedNodes.map((node, idx) => {
    const entry = layout?.nodes?.[node.uid];
    const cls = resolveNodeClass(node.primitive, node.overrides);
    const size = defaultSizeForNode({
      primitive: node.primitive,
      nodeClass: cls,
      prefabId: node.prefabId,
      shape: entry?.shape,
      aspectRatio: entry?.aspectRatio,
    });
    return {
      node,
      entry,
      x: entry && Number.isFinite(entry.x) ? entry.x : (idx % 3) * 320,
      y: entry && Number.isFinite(entry.y) ? entry.y : Math.floor(idx / 3) * 210,
      w: entry && Number.isFinite(entry.w) && entry.w > 0 ? entry.w : size.width,
      h: entry && Number.isFinite(entry.h) && entry.h > 0 ? entry.h : size.height,
    };
  });

  const minX = rawEntries.length > 0 ? Math.min(...rawEntries.map((r) => r.x)) : 0;
  const minY = rawEntries.length > 0 ? Math.min(...rawEntries.map((r) => r.y)) : 0;

  const usedLocalIds = new Set<string>();
  const uidToLocal = new Map<string, string>();
  const packNodes: PrefabPackNodeDef[] = [];

  for (const item of rawEntries) {
    const localId = allocateUniqueUid(item.node.uid, usedLocalIds);
    uidToLocal.set(item.node.uid, localId);
    const extraLayout: Partial<LayoutEntry> = item.entry ? structuredClone(item.entry) : {};
    delete (extraLayout as Partial<LayoutEntry>).x;
    delete (extraLayout as Partial<LayoutEntry>).y;
    delete (extraLayout as Partial<LayoutEntry>).w;
    delete (extraLayout as Partial<LayoutEntry>).h;

    packNodes.push({
      localId,
      ...(item.node.prefabId ? { prefabId: item.node.prefabId } : {}),
      primitive: item.node.primitive,
      overrides: structuredClone(item.node.overrides ?? {}),
      layout: {
        ...extraLayout,
        x: snap(item.x - minX),
        y: snap(item.y - minY),
        w: item.w,
        h: item.h,
      },
    });
  }

  const packEdges: PrefabPackEdgeDef[] = [];
  for (const edge of Object.values(topology.edges ?? {})) {
    if (edge.enabled === false) continue;
    const fromLocalId = uidToLocal.get(edge.from);
    const toLocalId = uidToLocal.get(edge.to);
    if (!fromLocalId || !toLocalId || fromLocalId === toLocalId) continue;
    packEdges.push({
      fromLocalId,
      toLocalId,
      ...(edge.fromPort ? { fromPort: edge.fromPort } : {}),
      ...(edge.toPort ? { toPort: edge.toPort } : {}),
      kind: edge.kind ?? "required",
      ...(edge.conditionRoute ? { conditionRoute: edge.conditionRoute } : {}),
      ...(edge.label ? { label: edge.label } : {}),
    });
  }

  const id = makeUniqueWorkspacePrefabId(`pack-${name}`, existingPrefabIds, "pack");
  return {
    id,
    name,
    description: `由画布中 ${packNodes.length} 个节点与 ${packEdges.length} 条连线保存的快捷组合包，拖入画布自动展开。`,
    category: "custom",
    icon: "package",
    primitive: "worker",
    version: 1,
    builtin: false,
    assetKind: "pack",
    defaults: { label: name },
    pack: { nodes: packNodes, edges: packEdges },
  };
}

/** 将主画布中选中的多个节点封装为一个可复用的预制室（芯片）预制件（`assetKind: "chamber"`）。 */
export function buildChamberPrefabFromSelection(params: BuildFromSelectionParams): Prefab {
  const { topology, layout, existingPrefabIds } = params;
  const name = params.name.trim() || "项目子流程";
  const selectedSet = new Set(
    params.selectedUids.filter((uid) => {
      if (uid === CHAMBER_INPUT_BUS_UID || uid === CHAMBER_OUTPUT_BUS_UID) return false;
      const node = topology.nodes[uid];
      return Boolean(node && node.lifecycle === "active");
    }),
  );

  const selectedNodes = [...selectedSet].map((uid) => topology.nodes[uid]!);
  const snap = (v: number) => Math.round(v / CANVAS_GRID_STEP) * CANVAS_GRID_STEP;

  // 分析边界入边/出边，自动推断芯片外壳引脚
  const externalInEdges = Object.values(topology.edges ?? {}).filter(
    (e) => e.enabled !== false && !selectedSet.has(e.from) && selectedSet.has(e.to),
  );
  const externalOutEdges = Object.values(topology.edges ?? {}).filter(
    (e) => e.enabled !== false && selectedSet.has(e.from) && !selectedSet.has(e.to),
  );

  const inputPorts: PortDef[] = [];
  const inputPortByTarget = new Map<string, string>();
  externalInEdges.forEach((e, idx) => {
    const key = `${e.to}::${e.toPort ?? "in"}`;
    if (inputPortByTarget.has(key)) return;
    const portId = inputPorts.length === 0 ? "in" : `in_${idx + 1}`;
    const targetLabel = topology.nodes[e.to]?.overrides?.label || e.to;
    inputPorts.push({
      id: portId,
      label: externalInEdges.length === 1 ? "主输入" : `${targetLabel}输入`,
      dataType: "any",
      role: "required",
      origin: "declared",
      delivery: "bus_only",
      bundleMode: "single",
    });
    inputPortByTarget.set(key, portId);
  });

  const outputPorts: PortDef[] = [];
  const outputPortBySource = new Map<string, string>();
  externalOutEdges.forEach((e, idx) => {
    const key = `${e.from}::${e.fromPort ?? "out"}`;
    if (outputPortBySource.has(key)) return;
    const portId = outputPorts.length === 0 ? "out" : `out_${idx + 1}`;
    const sourceLabel = topology.nodes[e.from]?.overrides?.label || e.from;
    outputPorts.push({
      id: portId,
      label: externalOutEdges.length === 1 ? "主输出" : `${sourceLabel}输出`,
      dataType: "text",
      role: "normal",
      origin: "declared",
    });
    outputPortBySource.set(key, portId);
  });

  const base = createBlankChamberPrefabDraft({
    name,
    existingIds: existingPrefabIds,
    ...(inputPorts.length > 0 ? { inputs: inputPorts } : {}),
    ...(outputPorts.length > 0 ? { outputs: outputPorts } : {}),
  });

  const sub = structuredClone(base.defaults.subgraph!);
  const inlineGraph = sub.inlineGraph!;
  const inlineLayout: Layout = sub.inlineLayout ?? {
    schemaVersion: 1,
    graphId: inlineGraph.id,
    nodes: {},
  };

  // 计算所选节点的原始包围盒，整齐摆放在输入总排与输出总排之间
  const positioned = selectedNodes.map((node, idx) => {
    const entry = layout?.nodes?.[node.uid];
    const cls = resolveNodeClass(node.primitive, node.overrides);
    const size = defaultSizeForNode({
      primitive: node.primitive,
      nodeClass: cls,
      prefabId: node.prefabId,
      shape: entry?.shape,
      aspectRatio: entry?.aspectRatio,
    });
    return {
      node,
      entry,
      x: entry && Number.isFinite(entry.x) ? entry.x : idx * 280,
      y: entry && Number.isFinite(entry.y) ? entry.y : 0,
      w: entry && Number.isFinite(entry.w) && entry.w > 0 ? entry.w : size.width,
      h: entry && Number.isFinite(entry.h) && entry.h > 0 ? entry.h : size.height,
    };
  });

  const minX = positioned.length > 0 ? Math.min(...positioned.map((p) => p.x)) : 0;
  const minY = positioned.length > 0 ? Math.min(...positioned.map((p) => p.y)) : 0;
  let maxInnerRight = 320;

  for (const item of positioned) {
    const nx = snap(300 + (item.x - minX));
    const ny = snap(88 + (item.y - minY));
    maxInnerRight = Math.max(maxInnerRight, nx + item.w);
    inlineGraph.nodes[item.node.uid] = structuredClone(item.node);
    inlineLayout.nodes[item.node.uid] = {
      ...(item.entry ? structuredClone(item.entry) : {}),
      x: nx,
      y: ny,
      w: item.w,
      h: item.h,
    };
  }

  // 调整输出总排到最右侧
  if (inlineLayout.nodes[CHAMBER_OUTPUT_BUS_UID]) {
    inlineLayout.nodes[CHAMBER_OUTPUT_BUS_UID] = {
      ...inlineLayout.nodes[CHAMBER_OUTPUT_BUS_UID]!,
      x: snap(maxInnerRight + 100),
    };
  }

  // 写入选区内部连线
  const usedEdgeIds = new Set<string>(Object.keys(inlineGraph.edges));
  for (const edge of Object.values(topology.edges ?? {})) {
    if (edge.enabled === false) continue;
    if (!selectedSet.has(edge.from) || !selectedSet.has(edge.to)) continue;
    const eid = allocateUniqueUid(edge.id || `ce_${edge.from}_${edge.to}`, usedEdgeIds);
    inlineGraph.edges[eid] = { ...structuredClone(edge), id: eid, enabled: true };
  }

  // 连接外部边界入边到 __chamber_in__，外部边界出边到 __chamber_out__
  for (const e of externalInEdges) {
    const fromPort = inputPortByTarget.get(`${e.to}::${e.toPort ?? "in"}`) ?? "in";
    const eid = allocateUniqueUid(`ce_bus_in_${e.to}`, usedEdgeIds);
    inlineGraph.edges[eid] = {
      id: eid,
      from: CHAMBER_INPUT_BUS_UID,
      to: e.to,
      fromPort,
      ...(e.toPort ? { toPort: e.toPort } : {}),
      kind: e.kind ?? "required",
      enabled: true,
    };
  }
  for (const e of externalOutEdges) {
    const toPort = outputPortBySource.get(`${e.from}::${e.fromPort ?? "out"}`) ?? "out";
    const eid = allocateUniqueUid(`ce_bus_out_${e.from}`, usedEdgeIds);
    inlineGraph.edges[eid] = {
      id: eid,
      from: e.from,
      to: CHAMBER_OUTPUT_BUS_UID,
      ...(e.fromPort ? { fromPort: e.fromPort } : {}),
      toPort,
      kind: e.kind ?? "required",
      enabled: true,
    };
  }

  const assembled: Prefab = {
    ...base,
    description: `由画布中 ${selectedNodes.length} 个节点封装的可复用子流程，拖入画布即用并支持双击钻入。`,
    defaults: {
      ...base.defaults,
      subgraph: {
        ...sub,
        inlineGraph,
        inlineLayout,
      },
    },
  };

  return syncChamberPrefabPorts(assembled, "outer_to_inner");
}
