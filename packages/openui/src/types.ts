/**
 * @calcite/openui —— 核心类型定义（零外部运行时依赖）。
 *
 * 单源：docs/waves/wave-27-openui-spec.md。
 */

export type CalciteUiFormat = "openui-v1";

export type CalciteUiKind =
  | "assistant"
  | "gate"
  | "judge"
  | "governance"
  | "deliverable";

export interface CalciteUiMeta {
  title?: string;
  kind?: CalciteUiKind;
  generatedAt?: number;
}

/**
 * 三位一体视图产物：
 * - `dsl`: 紧凑行级 OpenUI Lang 原文；
 * - `dataBindings`: 系统/Runtime 直注事实数据（DSL 中 `$data.*` 只读引用，防篡改）；
 * - `interactionState`: 交互态初始值或提交后冻结状态快照（用于历史 Run 1:1 离线回放）；
 * - `summaryText`: 纯文本摘要（用于检索与降级）。
 */
export interface CalciteUiArtifact {
  format: CalciteUiFormat;
  dsl: string;
  dataBindings?: Record<string, unknown>;
  interactionState?: Record<string, unknown>;
  summaryText?: string;
  meta?: CalciteUiMeta;
}

export type VerdictItemAction = "approve" | "waive" | "reject";

export interface VerdictItemDecision {
  decision: VerdictItemAction;
  note?: string;
}

export const CALCITE_OPENUI_COMPONENTS = [
  "Stack",
  "Grid",
  "Tabs",
  "Card",
  "Section",
  "Divider",
  "Accordion",
  "KeyValue",
  "Steps",
  "CodeBlock",
  "TagList",
  "MetricRow",
  "Metric",
  "BarChart",
  "LineChart",
  "ProgressBar",
  "DataTable",
  "DiffBlock",
  "OptionCompare",
  "VerdictList",
  "EvidenceRef",
  "ChoiceGroup",
  "Checklist",
  "Slider",
  "TextInput",
  "NumberInput",
  "Toggle",
  "Select",
  "ActionBar",
  "Button",
  "Markdown",
  "Callout",
  "Badge",
  "MediaPreview",
] as const;

export type UiComponentName = (typeof CALCITE_OPENUI_COMPONENTS)[number];

export interface UiDiagnostic {
  severity: "warning" | "error";
  code:
    | "SIZE_LIMIT"
    | "PARSE_ERROR"
    | "UNKNOWN_COMPONENT"
    | "UNRESOLVED_REF"
    | "CYCLE_DETECTED"
    | "DEPTH_LIMIT"
    | "NODE_LIMIT"
    | "FORBIDDEN_PATH";
  message: string;
  line?: number;
}

export type UiExpr =
  | { kind: "literal"; value: string | number | boolean | null }
  | { kind: "array"; items: UiExpr[] }
  | { kind: "object"; entries: Array<{ key: string; value: UiExpr }> }
  | { kind: "ref"; name: string }
  | { kind: "binding"; root: "data" | "state"; path: Array<string | number> }
  | { kind: "call"; name: string; args: UiExpr[]; line: number };

export interface UiStatement {
  name: string;
  expr: UiExpr;
  line: number;
}

export interface UiParseResult {
  statements: UiStatement[];
  rootName: string | null;
  streaming: boolean;
  diagnostics: UiDiagnostic[];
}

export interface UiResolvedNode {
  id: string;
  component: UiComponentName | "Unknown" | "Pending";
  rawComponent?: string;
  props: Record<string, unknown>;
  children: UiResolvedNode[];
}

export interface UiEvalResult {
  root: UiResolvedNode | null;
  streaming: boolean;
  diagnostics: UiDiagnostic[];
  nodeCount: number;
}

/** Wave C (AI-4)：确认门控直执行动作（无需多余 LLM 往返）。 */
export type UiDirectActionName =
  | "open_node"
  | "open_blackboard"
  | "open_artifact"
  | "run_trial"
  | "apply_node_params";

export type UiStandardActionName =
  | UiDirectActionName
  | "approve"
  | "reject"
  | "route"
  | "submit_form"
  | "prompt"
  | "emit_action";

export const UI_CONFIRMATION_GATED_ACTIONS: readonly UiDirectActionName[] = [
  "apply_node_params",
  "run_trial",
] as const;

export function isConfirmationGatedUiAction(action: string): boolean {
  return (UI_CONFIRMATION_GATED_ACTIONS as readonly string[]).includes(action);
}

export interface UiDirectActionApplyNodeParams {
  nodeUid: string;
  patch: Record<string, unknown>;
  summary?: string;
  confirm?: boolean;
}

export interface UiDirectActionRunTrial {
  graphId?: string;
  focusNodeUid?: string;
  budgetUsd?: number;
  branchId?: string;
  confirm?: boolean;
}

export interface UiDirectActionOpenArtifact {
  uri: string;
  runId?: string;
  nodeUid?: string;
  mimeType?: string;
}

export interface UiDirectActionOpenBlackboard {
  key?: string;
  branchId?: string;
  threadId?: string;
}

export interface UiActionPayload {
  action: UiStandardActionName | (string & {});
  value?: unknown;
  label?: string;
  requiresConfirmation?: boolean;
  state: Record<string, unknown>;
}

export type OpenUiMarkdownSegment =
  | { kind: "markdown"; text: string }
  | { kind: "openui"; dsl: string; closed: boolean };
