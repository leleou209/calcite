/**
 * @calcite/openui —— 受控组件白名单注册表（34 组件）与按意图分组的精简 Prompt 生成器。
 *
 * 铁律：
 * - 只允许白名单内的方解石领域组件进入渲染树；
 * - 位置参数按声明自动映射到具名属性，保持 OpenUI Lang 极简低 Token 风格；
 * - 按「布局骨架 / 信息展示 / 数据对比 / 人机决策」四个意图分组输出提示词，
 *   并根据 surface（assistant vs gate）与上下文动态裁剪动作与媒体提示，避免模型挑花眼。
 */
import { CALCITE_OPENUI_COMPONENTS, type UiComponentName } from "./types.ts";

export type UiComponentIntentGroup = "layout" | "display" | "metrics" | "decision";

export interface UiComponentSpec {
  name: UiComponentName;
  category: "layout" | "metrics" | "compare" | "verdict" | "form" | "display";
  intentGroup: UiComponentIntentGroup;
  /** 位置参数对应的具名键（最后若额外传纯对象，自动合并为可选 props）。 */
  positional: readonly string[];
  /** 子节点来自哪个属性（或数组）。 */
  childrenProp?: string;
  /** 给模型看的极简签名说明（英文，控 Token）。 */
  signature: string;
}

export const OPENUI_COMPONENT_SPECS: Readonly<Record<UiComponentName, UiComponentSpec>> = {
  // ── 布局与降噪 ──────────────────────────────────────────────────
  Stack: {
    name: "Stack",
    category: "layout",
    intentGroup: "layout",
    positional: ["children", "options"],
    childrenProp: "children",
    signature: 'Stack(children, { direction?: "vertical"|"horizontal", gap?: "sm"|"md"|"lg" })',
  },
  Grid: {
    name: "Grid",
    category: "layout",
    intentGroup: "layout",
    positional: ["children", "options"],
    childrenProp: "children",
    signature: 'Grid(children, { cols?: 2|3|4, gap?: "sm"|"md" })',
  },
  Tabs: {
    name: "Tabs",
    category: "layout",
    intentGroup: "layout",
    positional: ["tabs", "options"],
    signature: "Tabs([{ id, label, content }], { stateKey?: string, defaultTab?: string })",
  },
  Card: {
    name: "Card",
    category: "layout",
    intentGroup: "layout",
    positional: ["title", "children", "options"],
    childrenProp: "children",
    signature: 'Card(title, children, { subtitle?: string, tone?: "neutral"|"info"|"warn"|"danger"|"success" })',
  },
  Section: {
    name: "Section",
    category: "layout",
    intentGroup: "layout",
    positional: ["title", "subtitle", "options"],
    signature: 'Section(title, subtitle?, { badge?: string, tone?: "neutral"|"info"|"warn"|"danger"|"success" })',
  },
  Divider: {
    name: "Divider",
    category: "layout",
    intentGroup: "layout",
    positional: ["label", "options"],
    signature: "Divider(label?)",
  },
  Accordion: {
    name: "Accordion",
    category: "layout",
    intentGroup: "layout",
    positional: ["items", "options"],
    signature: "Accordion([{ id, title, badge?, content, defaultOpen? }], { multiple?: boolean })",
  },

  // ── 结构信息、流程与代码展示 ────────────────────────────────────
  KeyValue: {
    name: "KeyValue",
    category: "display",
    intentGroup: "display",
    positional: ["items", "options"],
    signature: 'KeyValue([{ label, value, tone?, copyable? }], { cols?: 1|2, title?: string })',
  },
  Steps: {
    name: "Steps",
    category: "display",
    intentGroup: "display",
    positional: ["items", "options"],
    signature: 'Steps([{ title, status: "done"|"active"|"pending"|"error", detail? }], { title?: string })',
  },
  CodeBlock: {
    name: "CodeBlock",
    category: "display",
    intentGroup: "display",
    positional: ["code", "options"],
    signature: "CodeBlock(code, { lang?: string, title?: string, copyable?: boolean, maxLines?: number })",
  },
  TagList: {
    name: "TagList",
    category: "display",
    intentGroup: "display",
    positional: ["tags", "options"],
    signature: 'TagList([{ text, tone? }] | string[], { label?: string })',
  },
  EvidenceRef: {
    name: "EvidenceRef",
    category: "verdict",
    intentGroup: "display",
    positional: ["label", "ref", "options"],
    signature: 'EvidenceRef(label, refId, { kind?: "trace"|"file"|"slot"|"test", status?: "pass"|"fail"|"info", excerpt?: string })',
  },
  Markdown: {
    name: "Markdown",
    category: "display",
    intentGroup: "display",
    positional: ["content", "options"],
    signature: "Markdown(content, { compact?: boolean })",
  },
  Callout: {
    name: "Callout",
    category: "display",
    intentGroup: "display",
    positional: ["title", "body", "options"],
    signature: 'Callout(title, body?, { tone?: "info"|"warn"|"danger"|"success" })',
  },
  Badge: {
    name: "Badge",
    category: "display",
    intentGroup: "display",
    positional: ["text", "options"],
    signature: 'Badge(text, { tone?: "neutral"|"info"|"success"|"warn"|"danger" })',
  },
  MediaPreview: {
    name: "MediaPreview",
    category: "display",
    intentGroup: "display",
    positional: ["items", "options"],
    signature: 'MediaPreview([{ uri, kind?: "image"|"video"|"audio", label?, caption? }], { title?: string })',
  },

  // ── 指标、图表与数据对比 ────────────────────────────────────────
  MetricRow: {
    name: "MetricRow",
    category: "metrics",
    intentGroup: "metrics",
    positional: ["children", "options"],
    childrenProp: "children",
    signature: "MetricRow([Metric(...)])",
  },
  Metric: {
    name: "Metric",
    category: "metrics",
    intentGroup: "metrics",
    positional: ["label", "value", "options"],
    signature: 'Metric(label, value, { delta?: string, hint?: string, tone?: "neutral"|"success"|"warn"|"danger" })',
  },
  BarChart: {
    name: "BarChart",
    category: "metrics",
    intentGroup: "metrics",
    positional: ["items", "options"],
    signature: 'BarChart([{ label, value, tone? }], { title?: string, unit?: string, max?: number })',
  },
  LineChart: {
    name: "LineChart",
    category: "metrics",
    intentGroup: "metrics",
    positional: ["items", "options"],
    signature: 'LineChart([{ label, value }], { title?: string, unit?: string, series?: [{ name, values: number[], tone? }] })',
  },
  ProgressBar: {
    name: "ProgressBar",
    category: "metrics",
    intentGroup: "metrics",
    positional: ["label", "value", "max", "options"],
    signature: 'ProgressBar(label, value, max?, { unit?: string, tone?: "neutral"|"success"|"warn"|"danger" })',
  },
  DataTable: {
    name: "DataTable",
    category: "compare",
    intentGroup: "metrics",
    positional: ["rows", "options"],
    signature: "DataTable(rows, { columns?: [{ key, label }], sortable?: boolean, filterable?: boolean, emptyText?: string })",
  },
  DiffBlock: {
    name: "DiffBlock",
    category: "compare",
    intentGroup: "metrics",
    positional: ["before", "after", "options"],
    signature: "DiffBlock(beforeText, afterText, { title?: string, beforeLabel?: string, afterLabel?: string })",
  },

  // ── 人机决策、审批与轻交互表单 ──────────────────────────────────
  ChoiceGroup: {
    name: "ChoiceGroup",
    category: "form",
    intentGroup: "decision",
    positional: ["label", "stateKey", "choices", "options"],
    signature: "ChoiceGroup(label, stateKey, [{ value, label, desc? }], { multiple?: boolean, defaultValue?: string|string[] })",
  },
  Checklist: {
    name: "Checklist",
    category: "form",
    intentGroup: "decision",
    positional: ["items", "options"],
    signature: "Checklist([{ id, label, detail?, checked? }], { stateKey?: string, title?: string })",
  },
  OptionCompare: {
    name: "OptionCompare",
    category: "compare",
    intentGroup: "decision",
    positional: ["optionsList", "options"],
    signature: "OptionCompare([{ id, label, summary, content?, badge?, metrics? }], { stateKey?: string, multiple?: boolean, title?: string })",
  },
  VerdictList: {
    name: "VerdictList",
    category: "verdict",
    intentGroup: "decision",
    positional: ["items", "options"],
    signature: 'VerdictList([{ id, criterion, status?, evidence?, detail? }], { stateKey?: string, allowPartial?: boolean, title?: string })',
  },
  Slider: {
    name: "Slider",
    category: "form",
    intentGroup: "decision",
    positional: ["label", "stateKey", "options"],
    signature: "Slider(label, stateKey, { min?: number, max?: number, step?: number, unit?: string, defaultValue?: number })",
  },
  TextInput: {
    name: "TextInput",
    category: "form",
    intentGroup: "decision",
    positional: ["label", "stateKey", "options"],
    signature: "TextInput(label, stateKey, { placeholder?: string, multiline?: boolean, defaultValue?: string })",
  },
  NumberInput: {
    name: "NumberInput",
    category: "form",
    intentGroup: "decision",
    positional: ["label", "stateKey", "options"],
    signature: "NumberInput(label, stateKey, { min?: number, max?: number, step?: number, unit?: string, defaultValue?: number })",
  },
  Toggle: {
    name: "Toggle",
    category: "form",
    intentGroup: "decision",
    positional: ["label", "stateKey", "options"],
    signature: "Toggle(label, stateKey, { description?: string, defaultValue?: boolean })",
  },
  Select: {
    name: "Select",
    category: "form",
    intentGroup: "decision",
    positional: ["label", "stateKey", "choices", "options"],
    signature: "Select(label, stateKey, [{ value, label }], { placeholder?: string, defaultValue?: string })",
  },
  ActionBar: {
    name: "ActionBar",
    category: "form",
    intentGroup: "decision",
    positional: ["children", "options"],
    childrenProp: "children",
    signature: "ActionBar([Button(...)], { hint?: string })",
  },
  Button: {
    name: "Button",
    category: "form",
    intentGroup: "decision",
    positional: ["label", "options"],
    signature: 'Button(label, { action: "approve"|"reject"|"route"|"submit_form"|"prompt"|"open_node", value?: any, variant?: "primary"|"ghost"|"danger" })',
  },
};

const COMPONENT_SET = new Set<string>(CALCITE_OPENUI_COMPONENTS);

export function isKnownOpenUiComponent(name: string): name is UiComponentName {
  return COMPONENT_SET.has(name);
}

const INTENT_GROUP_META: ReadonlyArray<{
  id: UiComponentIntentGroup;
  heading: string;
}> = [
  { id: "layout", heading: "Layout & Folding (use Stack/Divider/Accordion/Tabs to keep sidebars clean; avoid nested Card boxes)" },
  { id: "display", heading: "Structured Display (use KeyValue for metadata, Steps for plans/chains, CodeBlock for snippets/commands, TagList for labels/files)" },
  { id: "metrics", heading: "Metrics, Charts & Diff (use MetricRow for KPIs, BarChart for breakdown, LineChart for trends, DataTable for rows, DiffBlock for changes)" },
  { id: "decision", heading: "Human Decisions & Forms (use ChoiceGroup for 2-6 choices, Checklist for multi-select todos, VerdictList for 3-state audit, Slider/inputs + ActionBar)" },
];

/**
 * 为 AI 助手或图节点生成按「意图分组」的紧凑 OpenUI Lang 提示词。
 * 支持按 `surface`（assistant / gate）过滤 Button 动作并按媒体上下文裁剪噪音。
 */
export function buildOpenUiPromptGuide(options?: {
  components?: readonly UiComponentName[];
  dataKeys?: readonly string[];
  additionalRules?: readonly string[];
  surface?: "assistant" | "gate";
  includeMediaHint?: boolean;
}): string {
  const surface = options?.surface ?? "assistant";
  const rawList = options?.components ?? CALCITE_OPENUI_COMPONENTS;
  const list = rawList.filter((name) => {
    if (name === "MediaPreview" && options?.includeMediaHint === false) return false;
    return true;
  });

  const sigFor = (name: UiComponentName): string => {
    if (name === "Button" && surface === "assistant") {
      return 'Button(label, { action: "submit_form"|"prompt"|"open_node", value?: any, variant?: "primary"|"ghost"|"danger" })';
    }
    return OPENUI_COMPONENT_SPECS[name].signature;
  };

  const groupedLines: string[] = [];
  for (const grp of INTENT_GROUP_META) {
    const items = list.filter((name) => OPENUI_COMPONENT_SPECS[name].intentGroup === grp.id);
    if (items.length === 0) continue;
    groupedLines.push(`  [${grp.heading}]`);
    for (const name of items) {
      groupedLines.push(`  - ${sigFor(name)}`);
    }
  }

  const lines: string[] = [
    "Optional interactive UI block: when structured visual display (workspace overview, run metrics, troubleshooting steps, comparison, checklist, or parameter form) clearly helps the user, emit a fenced ```openui block using line-based assignments starting with `root = ...`.",
    "Classic Layout & Visual Rules (STRICT):",
    "1. Single-column first in sidebars: ALWAYS use `root = Stack([...])` vertically. NEVER put asymmetric items (e.g., a short BarChart next to a tall VerdictList) inside `Grid(cols: 2)`. Only use `Grid` for symmetric equal-height items.",
    "2. Zero box-in-box nesting: use `Divider()` or `Accordion()` instead of wrapping a lone `BarChart`, `DataTable`, `KeyValue`, or `VerdictList` inside an extra `Card`. Keep max nesting <= 3 levels.",
    "3. Follow the Classic 3-Part Rhythm: (a) `Section(title, subtitle, { badge, tone })` -> (b) compact `MetricRow` (2-4 KPIs; keep `hint`/`delta` <= 12 chars) -> (c) 1-2 focused main blocks -> (d) optional `ActionBar` (1 primary + 1 secondary button).",
    "4. Facts & safety: reference host-verified facts via `$data.<path>` (never invent numbers), bind user inputs via `$state.<key>`, and use ONLY these whitelisted components grouped by intent:",
    ...groupedLines,
    ...(options?.additionalRules ?? []),
    "Classic Example (clean single-column overview + light decision form):",
    "```openui",
    'root = Stack([head, kpis, plan, pick, actions], { gap: "md" })',
    'head = Section("运行体检", "assistant-loop · v2", { badge: "可试跑", tone: "success" })',
    'kpis = MetricRow([Metric("节点", 21, { tone: "success", hint: "v2 已落版" }), Metric("连线", 26, { hint: "出度 1.24" }), Metric("运行留档", 0, { tone: "warn", hint: "待首跑" })])',
    'plan = Steps([{ title: "拓扑结构校验", status: "done", detail: "21 节点 / 26 连线完整" }, { title: "小额试跑建基线", status: "active", detail: "等待确认试跑参数" }])',
    'pick = ChoiceGroup("选择本次试跑范围", "scope", [{ value: "quick", label: "快速冒烟", desc: "仅跑前 3 个核心节点" }, { value: "full", label: "全图试跑", desc: "完整跑通并生成基线" }], { defaultValue: "quick" })',
    'actions = ActionBar([Button("按所选发起试跑", { action: "submit_form", variant: "primary" })])',
    "```",
  ];
  if (options?.dataKeys && options.dataKeys.length > 0) {
    lines.push(`Available $data keys: ${options.dataKeys.join(", ")}.`);
  }
  return lines.join("\n");
}
