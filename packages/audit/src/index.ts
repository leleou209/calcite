/**
 * @calcite/audit —— 留痕脱敏、四目 assurance、逐字验收核验与 RunView 投影。
 *
 * 单一真相：docs/specs/03-runtime-executors-and-audit.md §4 与 docs/12-1日讨论计划.md §2/§9。
 * 边界：本包只做「审计证据链」的纯逻辑与只追加留痕，不写第二真相、不参与图编写。
 */

export {
  RedactionEngine,
  REDACTED,
  MAX_REDACT_DEPTH,
  type RedactResult,
} from "./redaction.ts";

export {
  ToolTraceLogger,
  TOOLS_FILE_NAME,
  SUMMARY_LIMIT,
  type ToolTraceLine,
  type ToolTracePhase,
  type ToolTraceStatus,
  type ToolTestResult,
  type AppendToolTraceInput,
} from "./tool-trace.ts";

export {
  AssuranceEvaluator,
  type ArtifactIndex,
  type ArtifactIndexEntry,
  type AssuranceEntryInput,
} from "./assurance.ts";

export {
  AcceptanceVerifier,
  type AcceptanceViolation,
  type AcceptanceViolationReason,
  type AcceptanceVerifyResult,
  type AcceptanceVerifyOptions,
} from "./acceptance.ts";

export {
  RunViewProjector,
  type RunViewEvent,
  type RunViewProjectionInput,
  type RunViewProjection,
  type RunViewClaimItem,
} from "./run-view.ts";

export {
  computeRunMetrics,
  type NodeTimingSpan,
  type RunEfficiencyMetrics,
  type ComputeRunMetricsOptions,
} from "./metrics.ts";
