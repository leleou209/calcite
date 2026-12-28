/**
 * @calcite/archive —— 槽位层级留档、标脏传播与分叉管理。
 *
 * 导出：
 * - SlotArchiveStore：节点槽位留档、Pin、黑板、清理、分叉、分支管理；
 * - StalenessEngine：双哈希标脏传播 + 5 种局部执行规划；
 * - HASHED_CONFIG_KEYS：参与配置哈希的白名单字段。
 *
 * —— 小P（M2 · @calcite/archive）
 */
export {
  SlotArchiveStore,
  type BlackboardValueRecord,
  type BranchIndex,
  type ClearOptionsExt,
  type ClearReportExt,
  type DeliveredPayload,
  type ForkBranchResult,
  type SlotEntryRecordWithDelivery,
  type SlotMetaFile,
  type SlotMetaInfo,
  type StoredExecutionBranch,
} from "./slot-store.ts";
export {
  StalenessEngine,
  HASHED_CONFIG_KEYS,
  NON_EXECUTION_CONFIG_KEYS,
  type HashedConfigKey,
  type NonExecutionConfigKey,
  type EvaluateOptions,
} from "./staleness.ts";

// 常用契约类型再导出，方便调用方只依赖 @calcite/archive。
export type {
  BranchDiffReport,
  ClearOptions,
  ClearReport,
  ExecutionBranch,
  ExecutionPlanV2,
  PartialExecPlan,
  PartialExecTarget,
  SlotEntryRecord,
  SlotInputPayload,
  SlotOutputPayload,
  SlotPinPayload,
  SlotPinState,
  StaleReason,
  StaleState,
  StaleStatus,
} from "@calcite/contract";
