import type { InputDeliveryMode, InputPortRole, NodeOrientation, NodeShapeMode, OutputPortRole, PortBundleMode, PortDataType, PortDef, Prefab, PrefabAssetKind } from "../../types.ts";
import type { PageProps } from "../../components/Pages.tsx";
import { localizePrefab, pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { getCanonicalPortsForPrefab } from "../../lib/factory-flow-bridge.ts";
import { ASSET_KIND_META, EXPOSED_CONTROL_TYPE_LABELS, getCleanPrefabDisplayName, type CapabilityModuleId, type ExposedControlDef, type ExposedControlType } from "../../lib/prefab-factory-logic.ts";

export interface PrefabFactoryProps extends PageProps {
  /** 从画布或右键菜单跳入时预选的目标预制件 ID。 */
  initialPrefabId?: string | null;
  onClearInitialPrefabId?: () => void;
  /** 一键将当前预制件（未保存时自动先保存）放入当前主画布。 */
  onPlaceOnCanvas?: (prefab: Prefab) => void | Promise<void>;
}

export const FACTORY_DND_MIME = "application/calcite-factory-item";

export type LibraryFilter = "all" | "node" | "chamber" | "pack";
export type InspectorTabId = "basics" | "interface" | "appearance" | "pack-members" | "controls" | "ports" | "instances" | "guide";

export const SHAPE_LABELS: Record<NodeShapeMode, string> = {
  card: "标准卡片",
  media: "媒体画框",
  compact: "紧凑胶囊",
  diamond: "菱形路由",
  circle: "圆形辖区",
  ellipse: "椭圆会话",
};

export const SHAPE_LABELS_EN: Record<NodeShapeMode, string> = {
  card: "Standard Card",
  media: "Media Frame",
  compact: "Compact Pill",
  diamond: "Diamond Router",
  circle: "Circle Scope",
  ellipse: "Ellipse Session",
};

export const ASSET_KIND_LABELS_EN: Record<PrefabAssetKind, { label: string; shortLabel: string }> = {
  node: { label: "Node Prefab", shortLabel: "Node" },
  chamber: { label: "Chamber (Chip)", shortLabel: "Chamber" },
  pack: { label: "Node Pack", shortLabel: "Pack" },
};

export function getLocalizedAssetKindMeta(kind: PrefabAssetKind, locale: LocaleId): { label: string; shortLabel: string } {
  if (locale === "en-US") return ASSET_KIND_LABELS_EN[kind];
  return ASSET_KIND_META[kind];
}

export function getLocalizedPrefabName(prefab: Prefab, locale: LocaleId): string {
  const localized = localizePrefab(prefab, locale).name;
  return getCleanPrefabDisplayName(localized);
}

export const ORIENTATION_OPTIONS: Array<{ value: NodeOrientation; label: string; labelEn: string }> = [
  { value: 0, label: "左 → 右", labelEn: "Left → Right" },
  { value: 90, label: "上 → 下", labelEn: "Top → Bottom" },
  { value: 180, label: "右 → 左", labelEn: "Right → Left" },
  { value: 270, label: "下 → 上", labelEn: "Bottom → Top" },
];

export const ALL_ACCENT_SWATCHES: Array<{ value: string; label: string; labelEn: string }> = [
  { value: "#2563EB", label: "晴空蓝", labelEn: "Sky Blue" },
  { value: "#D9A400", label: "暖金", labelEn: "Warm Gold" },
  { value: "#7C3AED", label: "紫罗兰", labelEn: "Violet" },
  { value: "#DB2777", label: "绯红", labelEn: "Crimson" },
  { value: "#10B981", label: "翡翠绿", labelEn: "Emerald" },
  { value: "#E11D48", label: "珊瑚红", labelEn: "Coral Red" },
  { value: "#F97316", label: "琥珀橙", labelEn: "Amber Orange" },
  { value: "#0EA5E9", label: "天青", labelEn: "Cyan" },
  { value: "#0D9488", label: "青碧", labelEn: "Teal" },
  { value: "#4338CA", label: "靛蓝", labelEn: "Indigo" },
  { value: "#B45309", label: "琥珀棕", labelEn: "Bronze" },
  { value: "#1F2937", label: "墨石", labelEn: "Graphite" },
];

export const SURFACE_SWATCHES: Array<{ value: string | undefined; label: string; labelEn: string; fill: string }> = [
  { value: undefined, label: "纯白", labelEn: "Pure White", fill: "var(--surface-1)" },
  { value: "#FAF8F4", label: "暖纸", labelEn: "Warm Paper", fill: "#FAF8F4" },
  { value: "#FFFBEB", label: "浅金", labelEn: "Soft Gold", fill: "#FFFBEB" },
  { value: "#F0F9FF", label: "冰蓝", labelEn: "Ice Blue", fill: "#F0F9FF" },
  { value: "#ECFDF5", label: "薄荷", labelEn: "Mint", fill: "#ECFDF5" },
  { value: "#FFF1F2", label: "浅绯", labelEn: "Blush", fill: "#FFF1F2" },
  { value: "#F5F3FF", label: "浅紫", labelEn: "Lavender", fill: "#F5F3FF" },
];

export const PORT_TYPES: Array<{ value: PortDataType; label: string; labelEn: string }> = [
  { value: "text", label: "文本", labelEn: "Text" },
  { value: "image", label: "图片", labelEn: "Image" },
  { value: "document", label: "文档", labelEn: "Doc" },
  { value: "video", label: "视频", labelEn: "Video" },
  { value: "audio", label: "音频", labelEn: "Audio" },
  { value: "json", label: "数据", labelEn: "Data" },
  { value: "file", label: "文件", labelEn: "File" },
  { value: "bundle", label: "封包", labelEn: "Bundle" },
  { value: "any", label: "任意", labelEn: "Any" },
];

export const INPUT_ROLES: Array<{ value: InputPortRole; label: string; labelEn: string }> = [
  { value: "required", label: "必需", labelEn: "Required" },
  { value: "optional", label: "可选", labelEn: "Optional" },
  { value: "context", label: "参考", labelEn: "Reference" },
  { value: "feedback", label: "回流", labelEn: "Feedback" },
];

export const OUTPUT_ROLES: Array<{ value: OutputPortRole; label: string; labelEn: string }> = [
  { value: "normal", label: "正常", labelEn: "Normal" },
  { value: "reject", label: "驳回", labelEn: "Reject" },
  { value: "route", label: "路由", labelEn: "Route" },
  { value: "artifact", label: "产物", labelEn: "Artifact" },
  { value: "error", label: "异常", labelEn: "Error" },
];

export const DELIVERY_OPTIONS: Array<{ value: InputDeliveryMode; label: string; labelEn: string }> = [
  { value: "inline", label: "直传", labelEn: "Inline" },
  { value: "on_demand", label: "按需清单", labelEn: "On-Demand" },
  { value: "bus_only", label: "总线透传", labelEn: "Bus Only" },
];

export const BUNDLE_MODE_OPTIONS: Array<{ value: PortBundleMode; label: string; labelEn: string }> = [
  { value: "single", label: "单路", labelEn: "Single" },
  { value: "collection", label: "同类合并", labelEn: "Collection" },
  { value: "packet", label: "异构封包", labelEn: "Packet" },
];

export const CONTROL_TYPE_LABELS_EN: Record<ExposedControlType, string> = {
  slider: "Slider",
  number: "Number",
  select: "Dropdown",
  boolean: "Toggle",
  seed: "Random Seed",
  text: "Text",
  textarea: "Multi-line Text",
};

export function getControlTypeOptions(locale: LocaleId): Array<{ value: ExposedControlType; label: string }> {
  return (["slider", "number", "select", "boolean", "seed", "text", "textarea"] as const).map((type) => ({
    value: type,
    label: locale === "en-US" ? CONTROL_TYPE_LABELS_EN[type] : EXPOSED_CONTROL_TYPE_LABELS[type],
  }));
}

export const CAPABILITY_EN_META: Readonly<Record<CapabilityModuleId, { label: string; description: string }>> = Object.freeze({
  prompt_model: {
    label: "AI Prompt & Model",
    description: "Configure AI model, system prompt, and thinking depth.",
  },
  tools_mcp: {
    label: "Tool Permissions & MCP",
    description: "Grant file/shell permissions and mount custom MCP servers.",
  },
  media_gen: {
    label: "Image / Video Gen Params",
    description: "Enable aspect ratio, resolution, batch count, duration, and reference roles.",
  },
  verifier_quota: {
    label: "Verification & Quota Loop",
    description: "Configure acceptance criteria, side-by-side picker, and auto-refill quota loop.",
  },
  knowledge_mount: {
    label: "Knowledge / Mistake Book",
    description: "Mount document retrieval, long-term memory, workspace index, or mistake book.",
  },
  bundle_ops: {
    label: "Bundle / Split / Switch",
    description: "Deterministically pack collections/packets, unpack fields, or route by rules.",
  },
  collection_items: {
    label: "Collection Items & Preview",
    description: "Curate references, folder sync, and preview-family-specific baskets.",
  },
  script_exec: {
    label: "Script Execution",
    description: "Run built-in utilities, JS/Python scripts, or external shell commands.",
  },
  delivery_sink: {
    label: "Delivery & Export",
    description: "Configure preview format, export path, write mode, and attachment saving.",
  },
  custom_ports: {
    label: "Custom I/O Ports",
    description: "Declare typed input/output ports, delivery modes, and multi-wire bundling.",
  },
});

export const CARD_SECTION_EN_META: Readonly<Record<string, { label: string; description: string }>> = Object.freeze({
  preview: { label: "Content Preview", description: "Show image/video viewfinder or output thumbnail" },
  prompt: { label: "Core Prompt", description: "Show system prompt or visual prompt excerpt" },
  output: { label: "Latest Output Summary", description: "Show snippet from the latest execution round" },
  tools: { label: "Tools & Model Badges", description: "Show model, tool count, and MCP server badges" },
  metrics: { label: "Duration & Cost Metrics", description: "Show round number, elapsed time, and cost" },
  ports: { label: "Port Summary Bar", description: "Show compact input/output counts on card footer" },
  criteria: { label: "Acceptance Checklist", description: "Display acceptance criteria lines on card" },
  verdict: { label: "Verdict Badges", description: "Highlight Pass / Reject / Winner status" },
  quota: { label: "Quota Loop Progress", description: "Show passed count and refill rounds" },
  attachments: { label: "Attachments List", description: "Show attached images, docs, or files" },
  export: { label: "Export & Save Bar", description: "Show output path, format, and auto-save badge" },
  mode: { label: "Operation Mode Badge", description: "Show pack/switch or knowledge store mode" },
  rules: { label: "Routing & Merge Rules", description: "Show conditional routes and bundling strategy" },
  sources: { label: "Knowledge Sources", description: "Show indexed folders and entry counts" },
  command: { label: "Script / Command Preview", description: "Show runtime badge and first line of code" },
  approval: { label: "Approval Buttons", description: "Show human decision options and prompt" },
  pinSummary: { label: "Pin Bus Summary", description: "Show external input/output pin counts" },
  innerCount: { label: "Inner Node Count", description: "Show encapsulated internal step count" },
  target: { label: "Target Subgraph Ref", description: "Show referenced workflow name and version" },
});

export const PRESET_CONTROL_LABEL_EN: Readonly<Record<string, string>> = Object.freeze({
  "起始网址": "Start URL",
  "敏感操作需人工确认": "Confirm Sensitive Actions",
  "窗口作用域锁": "Window Scope Lock",
  "最大操控步数": "Max Steps",
  "每步自动截屏": "Capture Every Step",
  "画面提示词": "Visual Prompt",
  "画面比例": "Aspect Ratio",
  "生成张数": "Image Count",
  "分辨率": "Resolution",
  "负向词": "Negative Prompt",
  "随机种子": "Random Seed",
  "视频脚本提示词": "Video Script Prompt",
  "时长秒数": "Duration (s)",
  "核心指令": "System Prompt",
  "思考深度": "Thinking Depth",
  "自定义主题变量": "Custom Topic Variable",
  "创造性系数": "Creativity",
  "达标目标数量": "Target Pass Count",
  "最大重绘轮次": "Max Refill Rounds",
  "验收严格度": "Strictness",
  "运行参数": "Run Arguments",
  "超时秒数": "Timeout (s)",
  "检索条数": "Top-K Results",
  "关键词过滤": "Keyword Filter",
  "默认素材文本": "Default Source Text",
  "供给方式": "Supply Mode",
  "主题标签": "Topic Tag",
  "导出路径": "Export Path",
  "自动写入文件": "Auto-Save to File",
  "输出格式": "Output Format",
  "打包分流模式": "Bundle / Switch Mode",
  "合并策略": "Merge Strategy",
  "审批提示文案": "Approval Prompt",
  "允许人工修改内容": "Allow Human Edit",
  "芯片主题变量": "Chip Topic Variable",
  "输出风格": "Output Style",
  "批量份数": "Batch Count",
  "传入参数": "Input Parameter",
  "输出详细日志": "Verbose Logging",
  "达标数量": "Target Count",
  "评审指令": "Review Prompt",
  "自定义参数": "Custom Param",
});

export function localizeControlLabel(label: string, locale: LocaleId): string {
  if (locale !== "en-US") return label;
  const trimmed = label.trim();
  if (PRESET_CONTROL_LABEL_EN[trimmed]) return PRESET_CONTROL_LABEL_EN[trimmed]!;
  if (trimmed.includes("·")) {
    const parts = trimmed.split("·").map((s) => s.trim());
    const last = parts[parts.length - 1]!;
    if (PRESET_CONTROL_LABEL_EN[last]) {
      return [...parts.slice(0, -1), PRESET_CONTROL_LABEL_EN[last]!].join(" · ");
    }
  }
  return label;
}

export function localizePresetControl(ctrl: ExposedControlDef, locale: LocaleId): ExposedControlDef {
  if (locale !== "en-US") return ctrl;
  const optionLabelMap: Record<string, string> = {
    "关闭": "Off",
    "轻量": "Low",
    "标准": "Medium",
    "深度": "High",
    "无限次供给": "Unlimited",
    "限额供给": "Limited",
    "纯文本": "Plain Text",
    "合并封包": "Pack",
    "拆分展开": "Unpack",
    "条件分流": "Switch",
    "同类合并": "Collection",
    "异构封包": "Packet",
    "宽松": "Relaxed",
    "严格": "Strict",
  };
  return {
    ...ctrl,
    label: localizeControlLabel(ctrl.label, locale),
    ...(ctrl.options
      ? {
          options: ctrl.options.map((o) => ({
            ...o,
            label: optionLabelMap[o.label] ?? o.label,
          })),
        }
      : {}),
  };
}

export function nextPortId(prefix: string, list: readonly PortDef[]): string {
  const used = new Set(list.map((p) => p.id));
  for (let i = 1; i <= 999; i += 1) {
    const candidate = `${prefix}_${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${prefix}_${Date.now().toString(36).slice(-4)}`;
}

export function estimatePromptTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii * 1.5));
}

export function getEffectivePorts(
  prefab: Prefab,
  prefabsById: Readonly<Record<string, Prefab>> = {},
): { inputs: PortDef[]; outputs: PortDef[] } {
  return getCanonicalPortsForPrefab(prefab, prefabsById);
}

export function formatBindPathLabel(bindPath: string | undefined, locale: LocaleId): string {
  if (!bindPath) return pickLocale(locale, "模板变量", "Template Variable");
  if (bindPath.startsWith("chamber:")) {
    const parts = bindPath.split(":");
    return pickLocale(
      locale,
      `透传至内部节点 · ${parts[2] ?? "参数"}`,
      `Forwarded to inner node · ${parts[2] ?? "param"}`,
    );
  }
  const mapZh: Record<string, string> = {
    persona: "核心指令",
    thinkingLevel: "思考深度",
    "mediaGen.prompt": "画面提示词",
    "mediaGen.aspectRatio": "画面比例",
    "mediaGen.count": "生成张数",
    "mediaGen.resolution": "分辨率",
    "mediaGen.negativePrompt": "负向词",
    "mediaGen.seed": "随机种子",
    "mediaGen.durationSec": "视频时长",
    "verifier.quotaLoop.targetCount": "达标目标数",
    "verifier.quotaLoop.maxAttempts": "最大重绘轮次",
    "knowledge.topK": "检索条数",
    "source.defaultContent": "素材内容",
    "source.supply": "供给方式",
    "sink.outputPath": "导出路径",
    "sink.writeFile": "自动写入文件",
    "sink.format": "输出格式",
    "bundleOps.mode": "打包分流模式",
    "bundleOps.packStrategy": "合并策略",
    "gate.promptTemplate": "审批提示文案",
    "gate.allowEditPayload": "允许人工修改",
    "browser.startUrl": "起始网址",
    "browser.requireHumanOnSensitive": "敏感操作需人工确认",
    "desktop.windowScope": "窗口作用域锁",
    "desktop.maxSteps": "最大操控步数",
    "desktop.captureEveryStep": "每步自动截屏",
  };
  const mapEn: Record<string, string> = {
    persona: "System Prompt",
    thinkingLevel: "Thinking Depth",
    "mediaGen.prompt": "Visual Prompt",
    "mediaGen.aspectRatio": "Aspect Ratio",
    "mediaGen.count": "Image Count",
    "mediaGen.resolution": "Resolution",
    "mediaGen.negativePrompt": "Negative Prompt",
    "mediaGen.seed": "Random Seed",
    "mediaGen.durationSec": "Video Duration",
    "verifier.quotaLoop.targetCount": "Target Pass Count",
    "verifier.quotaLoop.maxAttempts": "Max Refill Rounds",
    "knowledge.topK": "Top-K Results",
    "source.defaultContent": "Source Content",
    "source.supply": "Supply Mode",
    "sink.outputPath": "Export Path",
    "sink.writeFile": "Auto-Save to File",
    "sink.format": "Output Format",
    "bundleOps.mode": "Bundle / Switch Mode",
    "bundleOps.packStrategy": "Merge Strategy",
    "gate.promptTemplate": "Approval Prompt",
    "gate.allowEditPayload": "Allow Human Edit",
    "browser.startUrl": "Start URL",
    "browser.requireHumanOnSensitive": "Confirm Sensitive Actions",
    "desktop.windowScope": "Window Scope Lock",
    "desktop.maxSteps": "Max Steps",
    "desktop.captureEveryStep": "Capture Every Step",
  };
  if (locale === "en-US") return mapEn[bindPath] ?? "Node Field";
  return mapZh[bindPath] ?? "节点字段";
}
