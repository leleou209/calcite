/**
 * @calcite/runtime v2 —— 公共端口、内部运行时状态与预算计数器。
 */
import { isAbsolute, relative, resolve } from "node:path";
import type {
  AttentionEdgeScore,
  AttentionJoinConfig,
  ArtifactStore,
  BlobStorePort,
  BundleItem,
  CompiledNodePlan,
  CostBudget,
  EdgeDefV2,
  ExecutionPlanV2,
  ExecutorFactoryV2,
  GateDecision,
  GateRequest,
  GraphTopologyDef,
  MediaAttachment,
  NodeExecutorV2,
  NodeHooksV2,
  NodeResultV2,
  PartialExecPlan,
  PortDataType,
  RunFinalReason,
  RunGoal,
  RuntimeEvent,
  RuntimeNodeSignal,
  RuntimeNodeStatus,
  RuntimeReport,
  RuntimeStateSnapshot,
  Scheduler,
  SlotEntryRecord,
  SlotPinPayload,
  StaleState,
  Supervisor,
  ToolTraceRecord,
  TriggerRunContext,
  WorkspaceVcsPort,
  WorktreeHandle,
} from "@calcite/contract";
import type { SlotArchiveStore } from "@calcite/archive";
import type { AcceptanceVerifier, AssuranceEvaluator, ArtifactIndex } from "@calcite/audit";
import type { PrefabRegistryPort } from "@calcite/graph";

/** 运行时监督端口（Gate / 冲突裁决 / 人类提问）。 */
export interface RuntimeV2Supervisor extends Supervisor {
  askGate?(request: GateRequest): Promise<GateDecision>;
  askConflictResolution?(req: {
    nodeUid: string;
    conflicts: string[];
    worktreeDir: string;
  }): Promise<void>;
}

/** System One 注意力汇聚评估器（供运行时在多入边汇合前按相关性分级裁剪上下文）。 */
export type AttentionJoinEvaluator = (req: {
  query: string;
  inputs: Array<{ edgeId: string; fromNodeUid: string; fromLabel: string; content: string }>;
  config: AttentionJoinConfig;
  signal?: AbortSignal;
}) => Promise<{
  ok: boolean;
  aggregatedInput: string;
  attentionScores: Record<string, AttentionEdgeScore>;
  origTotalChars: number;
  keptTotalChars: number;
  savedPct: number;
  latencyMs: number;
  inputTokens: number;
  summary: string;
}>;

export interface RuntimeV2Deps {
  topology: GraphTopologyDef;
  prefabs: PrefabRegistryPort;
  archive: SlotArchiveStore;
  executors: ExecutorFactoryV2;
  /** 可选 System One 多输入注意力汇聚评估器（由 Daemon 注入 CalciteDecisionService）。 */
  attentionEvaluator?: AttentionJoinEvaluator;
  vcs?: WorkspaceVcsPort;
  artifacts?: ArtifactStore;
  /** Wave C (RT-3)：可选内容寻址二进制去重与血缘仓库（供 sink 导出附件自动去重）。 */
  blobStore?: BlobStorePort;
  supervisor?: RuntimeV2Supervisor;
  scheduler?: Scheduler;
  acceptance?: AcceptanceVerifier;
  assurance?: AssuranceEvaluator;
  /** 事件外发（daemon SSE / 测试断言）。 */
  onEvent?: (event: RuntimeEvent) => void;
  /** 留痕外发（接入 ToolTraceLogger 时使用）。 */
  onToolTrace?: (trace: ToolTraceRecord) => void;
  /** 原子检查点外发（接入 RunStore / state.json 时使用）。 */
  onCheckpoint?: (state: RuntimeStateSnapshot) => void;
  /** 时钟注入（测试确定性）。 */
  now?: () => number;
  runId?: string;
  /**
   * 受管工作运行（治理 runStep）：无论节点有无上游输入，都把运行目标注入节点输入。
   * 目标由宿主组合「订单目标 + 步骤 expected」，只补执行输入，不预填计划或替模型拆组织。
   */
  managedRun?: boolean;
  taskMaterials?: import("@calcite/contract").NodeRequestV2["taskMaterials"];
  resolveCabinetMounts?: (
    ids: readonly string[],
    assigned: import("@calcite/contract").NodeRequestV2["taskMaterials"],
  ) => NonNullable<import("@calcite/contract").NodeRequestV2["taskMaterials"]>;
  /** Original node config before this run's override. Only used for explicit input handoff. */
  temporaryBase?: { uid: string; configHash: string };
  /** 未配置 scheduler 时的批并发上限；0 = 不限。 */
  maxConcurrent?: number;
  /** W21-7：运行时显式上限覆写（如 CALCITE_MAX_LOOP -> limits.maxLoopCount）。 */
  limits?: {
    maxLoopCount?: number;
    /** 受管工作运行：单 run 工具调用硬上限（0/缺省 = 关闭）。 */
    maxToolCalls?: number;
    /** 受管工作运行：单 run 检索墙钟硬上限（毫秒；0/缺省 = 关闭）。 */
    maxWallClockMs?: number;
    /** 到点停止工具循环后，允许一次有界收束回合（毫秒；缺省 60s）。 */
    wrapUpMs?: number;
  };
  /** 解析 `mount://<alias>/<rel>` 为宿主机真实路径（供 sink 导出附件使用）。 */
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined;
  /**
   * 附件导出根目录（默认退回 `archive.workspaceDir`）。
   * Daemon 中与 `FileArtifactStore` 根目录（`.calcite/artifacts`）对齐，使交付文档与导出的 `assets/` 同根存放。
   */
  artifactExportRootDir?: string;
  /** 可选：图本地素材（`.calcite/graphs/<graphId>/assets/`）回退归属图 ID（如室节点沙箱试跑时的父图 ID）。 */
  assetGraphId?: string;
}

export interface RuntimeReportV2 extends Omit<RuntimeReport, "status"> {
  status: "completed" | "failed" | "blocked" | "cancelled";
  /** W20-8：终态机器可读原因（含 blocked_no_sink_output）。 */
  finalReason: RunFinalReason;
  /** W20-8：本次运行期望交付的活跃 sink 节点 uid。 */
  demandedSinks: string[];
  /** W20-8：本次运行成功完成并产出结果的 sink 节点 uid。 */
  completedSinks: string[];
  runId: string;
  branchId: string;
  nodeStatuses: Record<string, RuntimeNodeStatus>;
  partialPlan: PartialExecPlan;
  staleness: Record<string, StaleState>;
  /** 硬执行预算被触发时的原因与最终处置（wrapped_up = 模型用已有信息完成收束）。 */
  budgetExhausted?: RunBudgetExhaustion & { action: "wrapped_up" | "failed" | "stopped" };
}

export interface ResumeDecision {
  grantExtraBudgetUsd?: number;
}

export type RunBudgetExhaustionReason = "tool_calls" | "wall_clock";

export interface RunBudgetExhaustion {
  reason: RunBudgetExhaustionReason;
  /** 触发的上限值（工具次数或毫秒）。 */
  limit: number;
  /** 触发时的实际用量。 */
  used: number;
  /** 触发时刻（epoch ms）。 */
  at: number;
}

export interface RunBudgetSnapshot {
  maxToolCalls?: number;
  maxWallClockMs?: number;
  wrapUpMs: number;
  toolCalls: number;
  toolTraces: number;
  elapsedMs: number;
  exhausted?: RunBudgetExhaustion;
}

/**
 * 单 run 硬执行预算计数器。runtime 持有并透传给执行器工厂：
 * 执行器在每个工具调用前 `consumeToolCall()`，到点后停止真实检索；
 * runtime 同时用 `noteToolTrace()` 做兜底计数并在超限时中止运行。
 */
export class RunExecutionBudget {
  readonly maxToolCalls?: number;
  readonly maxWallClockMs?: number;
  readonly wrapUpMs: number;
  private readonly startedAt: number;
  private readonly now: () => number;
  private toolCalls = 0;
  private toolTraces = 0;
  private current?: RunBudgetExhaustion;

  constructor(opts: {
    maxToolCalls?: number;
    maxWallClockMs?: number;
    wrapUpMs?: number;
    now?: () => number;
    startedAt?: number;
  }) {
    this.maxToolCalls = opts.maxToolCalls && opts.maxToolCalls > 0 ? opts.maxToolCalls : undefined;
    this.maxWallClockMs = opts.maxWallClockMs && opts.maxWallClockMs > 0 ? opts.maxWallClockMs : undefined;
    this.wrapUpMs = opts.wrapUpMs && opts.wrapUpMs > 0 ? opts.wrapUpMs : 60_000;
    this.now = opts.now ?? Date.now;
    this.startedAt = opts.startedAt ?? this.now();
  }

  get enabled(): boolean {
    return this.maxToolCalls !== undefined || this.maxWallClockMs !== undefined;
  }

  elapsedMs(): number {
    return Math.max(0, this.now() - this.startedAt);
  }

  wallDeadlineMs(): number | undefined {
    return this.maxWallClockMs !== undefined ? this.startedAt + this.maxWallClockMs : undefined;
  }

  remainingWallMs(): number | undefined {
    const deadline = this.wallDeadlineMs();
    return deadline !== undefined ? Math.max(0, deadline - this.now()) : undefined;
  }

  exhausted(): RunBudgetExhaustion | undefined {
    return this.current;
  }

  /** 工具调用前消费一次预算；返回 false 时调用方必须停止真实执行并收束。 */
  consumeToolCall():
    | { ok: true; used: number }
    | { ok: false; reason: RunBudgetExhaustionReason; limit: number; used: number; at: number } {
    this.toolCalls++;
    const wall = this.markWallClockExhausted();
    if (wall) return { ok: false, ...wall };
    if (this.current) return { ok: false, ...this.current };
    if (this.maxToolCalls !== undefined && this.toolCalls > this.maxToolCalls) {
      this.current = {
        reason: "tool_calls",
        limit: this.maxToolCalls,
        used: this.toolCalls,
        at: this.now(),
      };
      return { ok: false, ...this.current };
    }
    return { ok: true, used: this.toolCalls };
  }

  /** 墙钟到点：停止检索并进入有界收束。 */
  markWallClockExhausted(): RunBudgetExhaustion | undefined {
    if (this.current) return undefined;
    if (this.maxWallClockMs === undefined) return undefined;
    const elapsed = this.elapsedMs();
    if (elapsed <= this.maxWallClockMs) return undefined;
    this.current = { reason: "wall_clock", limit: this.maxWallClockMs, used: elapsed, at: this.now() };
    return this.current;
  }

  /** runtime 兜底：按真实工具轨迹计数（执行器未接入预算时仍能熔断）。 */
  noteToolTrace(): RunBudgetExhaustion | undefined {
    this.toolTraces++;
    if (this.current) return undefined;
    if (this.maxToolCalls !== undefined && this.toolTraces > this.maxToolCalls) {
      this.current = {
        reason: "tool_calls",
        limit: this.maxToolCalls,
        used: this.toolTraces,
        at: this.now(),
      };
      return this.current;
    }
    return undefined;
  }

  snapshot(): RunBudgetSnapshot {
    return {
      ...(this.maxToolCalls !== undefined ? { maxToolCalls: this.maxToolCalls } : {}),
      ...(this.maxWallClockMs !== undefined ? { maxWallClockMs: this.maxWallClockMs } : {}),
      wrapUpMs: this.wrapUpMs,
      toolCalls: this.toolCalls,
      toolTraces: this.toolTraces,
      elapsedMs: this.elapsedMs(),
      ...(this.current ? { exhausted: this.current } : {}),
    };
  }
}

/** Debug in Editor 依赖。 */
export interface SeedDebugBranchDeps {
  graphId: string;
  sourceRunId: string;
  focusNodeUid: string;
  archive: SlotArchiveStore;
  topology?: GraphTopologyDef;
  prefabs?: PrefabRegistryPort;
  plan?: ExecutionPlanV2;
  sourceBranchId?: string;
  runCatalog?: { getRunMeta(runId: string): { branchId: string } | undefined };
}

export interface IncomingPayload {
  fromNodeUid: string;
  fromEntry: number;
  edgeKind: EdgeDefV2["kind"];
  content: string;
  /** W7-1：随该入边投递的媒体素材附件（按 uri 聚合去重）。 */
  attachments?: MediaAttachment[];
  /** Stage 2：连线推导/声明的数据模态类型。 */
  dataType?: PortDataType;
  /** Stage 2：合并类（collection）或封包类（packet）打包透传项。 */
  bundleItems?: BundleItem[];
}

export interface NodeRT {
  plan: CompiledNodePlan;
  status: RuntimeNodeStatus;
  pending: Map<string, IncomingPayload>;
  deadIncoming: Set<string>;
  demanded: boolean;
  forceReady: boolean;
  rejectCount: number;
  lastRejectReason?: string;
  lastOriginalInput: string;
  lastProducedOutput?: string;
  /** P0-05：本轮临时挂起 Pin（REJECT 回流目标）。 */
  pinSuspended: boolean;
  suppliedEdges: Record<string, number>;
  entryCount: number;
  worktree?: WorktreeHandle;
  /** 加强验收器达标配额累计循环（quotaLoop）已收集的合规成果列表。 */
  quotaAccepted?: Array<{ content: string; attachments?: MediaAttachment[]; round: number }>;
  /** Wave C (RT-4)：执行器最新无损内部状态快照（供检查点落盘）。 */
  executorState?: unknown;
  /** Wave C (RT-4)：检查点恢复待注入执行器的状态快照（首次创建执行器时消费清空）。 */
  pendingExecutorRestore?: unknown;
}

/** 工作区快照失败：独立于 executor_threw，携带阶段/相对路径/底层文件系统 code，供 UI 说清“运行前备份失败”。 */
export class SnapshotCaptureError extends Error {
  readonly snapshotPhase: "before" | "after";
  readonly relPath?: string;
  readonly fsCode?: string;

  constructor(
    phase: "before" | "after",
    relPath: string | undefined,
    fsCode: string | undefined,
    detail: string,
  ) {
    const lockCode = fsCode === "EBUSY" || fsCode === "EPERM" || fsCode === "EACCES";
    const reason = fsCode ? (lockCode ? "文件被占用" : fsCode) : "未知错误";
    const pathPart = relPath ? `（${relPath}）` : "";
    const detailPart = detail.trim() ? ` — ${detail.trim()}` : "";
    super(`${phase === "before" ? "运行前" : "运行后"}备份失败：${reason}${pathPart}${detailPart}`);
    this.name = "SnapshotCaptureError";
    this.snapshotPhase = phase;
    if (relPath !== undefined) this.relPath = relPath;
    if (fsCode !== undefined) this.fsCode = fsCode;
  }
}

/** 从底层 fs/VcsError 提取相对工作区路径与错误 code（尽力而为，绝不二次抛错）。 */
export function snapshotFailureDetails(
  cwd: string,
  err: unknown,
): { relPath?: string; fsCode?: string } {
  const raw = err as (NodeJS.ErrnoException & { relPath?: unknown; detail?: unknown }) | undefined;
  let fsCode = typeof raw?.code === "string" ? raw.code : undefined;
  let absPath = typeof raw?.path === "string" ? raw.path : undefined;
  const detail = raw?.detail;
  if (detail !== undefined && detail !== null && typeof detail === "object") {
    const d = detail as Record<string, unknown>;
    if (!absPath && typeof d.path === "string") absPath = d.path;
    if (!absPath && typeof d.relPath === "string") absPath = resolve(cwd, d.relPath);
    if (!fsCode && typeof d.code === "string") fsCode = d.code;
  }
  if (!absPath && typeof raw?.relPath === "string") absPath = resolve(cwd, raw.relPath);

  let relPath: string | undefined;
  if (absPath) {
    const rel = relative(cwd, absPath).replace(/\\/g, "/");
    if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) relPath = rel;
  }
  return { ...(relPath !== undefined ? { relPath } : {}), ...(fsCode !== undefined ? { fsCode } : {}) };
}

export interface DeliveryPlan {
  primary: string;
  byEdge: Record<string, { content: string; hash: string }>;
  /** W7-1：随正常数据边投递的媒体素材附件。 */
  attachments: MediaAttachment[];
  /** W8-1：按边定制的媒体素材附件（多端口输出时使用）。 */
  attachmentsByEdge?: Record<string, MediaAttachment[]>;
  /** Stage 2：随正常数据边投递的打包项（collection / packet）。 */
  bundleItems?: BundleItem[];
  /** Stage 2：按边定制的打包项（多端口输出时使用）。 */
  bundleItemsByEdge?: Record<string, BundleItem[]>;
  /** Stage 2：按边推导/声明的数据模态类型。 */
  dataTypeByEdge?: Record<string, PortDataType>;
}

export const RETRYABLE_HINTS: Record<string, RegExp> = {
  rate_limit: /rate.?limit|429|too many requests/i,
  timeout: /timeout|timed out|etimedout/i,
  tool_error: /tool|command failed|exit code/i,
  schema_error: /schema|json|parse|invalid/i,
};

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 与 StalenessEngine 的 Pin 有效载荷同一比较域。 */
export function pinDeliveryContent(payload: SlotPinPayload): string {
  if (typeof payload.content === "string" && payload.content.length > 0) return payload.content;
  if (payload.plan !== undefined) return JSON.stringify(payload.plan);
  if (payload.spec !== undefined) return JSON.stringify(payload.spec);
  return payload.content ?? "";
}

export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 槽位条目上的任务缓存键（不进入 @calcite/contract，保持契约冻结）。
 * 受管 runStep 的「订单目标 + 步骤 expected」在节点没有上游输入时就是唯一执行输入，
 * 仅按 nodeUid 复用会把上一次不同步骤的产物当成 fresh 命中（A14 S3 串档）。
 */
export type SlotEntryWithTaskKey = SlotEntryRecord & { taskKey?: string; temporaryBaseHash?: string };

/**
 * 供 `packages/runtime/src/v2/*` 子模块协作的窄宿主接口。
 * 保持子模块无循环依赖、全量严格类型检查，并避免对外暴露私有字段。
 */
export interface RuntimeV2Host {
  readonly deps: RuntimeV2Deps;
  readonly archive: SlotArchiveStore;
  readonly acceptance: AcceptanceVerifier;
  readonly assurance: AssuranceEvaluator;
  readonly now: () => number;
  readonly abort: AbortController;
  readonly nodes: Map<string, NodeRT>;
  readonly executors: Map<string, NodeExecutorV2>;
  readonly events: RuntimeEvent[];
  readonly runArtifacts: ArtifactIndex;
  readonly cancelled: boolean;
  readonly cancelReason: string | undefined;
  readonly pauseRequested: boolean;
  readonly signalQueue: RuntimeNodeSignal[];
  readonly returnCounts: Record<string, number>;

  plan: ExecutionPlanV2;
  partial: PartialExecPlan;
  staleness: Record<string, StaleState>;
  runId: string;
  graphId: string;
  branchId: string;
  threadId: string | undefined;
  runGoal: RunGoal | undefined;
  triggerContext: TriggerRunContext | undefined;
  runBudget: RunExecutionBudget | undefined;
  budgetedExecutors: ExecutorFactoryV2 | undefined;
  budgetEventEmitted: boolean;
  outputs: Record<string, string>;
  budget: CostBudget | undefined;
  totalUsd: number;
  totalTokens: number;
  extraBudgetUsd: number;
  extraDurationMs: number;
  extraTotalTokens: number;
  runStartedAt: number;
  accumulatedActiveMs: number;
  activeSegmentStartedAt: number | undefined;
  seq: number;
  started: boolean;
  status: "running" | "paused" | "waiting" | "completed" | "failed" | "blocked" | "cancelled";
  mergeChain: Promise<void>;

  emit(type: string, nodeId?: string, edgeId?: string, data?: Record<string, unknown>): void;
  emitBudgetExhausted(action: "wrapped_up" | "failed" | "stopped", exhaustion: RunBudgetExhaustion): void;
  attachRunBudget(base: ExecutorFactoryV2): ExecutorFactoryV2;
  armRunBudgetBackstop(): void;
  clearRunBudgetBackstop(): void;
  pauseActiveTimer(): void;
  resumeActiveTimer(): void;
  publishCheckpoint(overrideStatus?: RuntimeStateSnapshot["status"]): void;
  markFailed(rt: NodeRT, code: string, detail: string): void;
  propagateDead(rt: NodeRT): void;
  guardedExecute(rt: NodeRT): Promise<void>;
  getExecutor(rt: NodeRT): Promise<NodeExecutorV2>;
  resetNodeExecutor(nodeUid: string): void;
  latestEntry(uid: string): SlotEntryRecord | undefined;
  isManagedInput(uid: string): boolean;
  taskMaterialsFor(uid: string): import("@calcite/contract").NodeRequestV2["taskMaterials"];
  taskKeyMatches(uid: string, entry: SlotEntryRecord): boolean;
  taskKeyField(uid: string): { taskKey?: string; temporaryBaseHash?: string };
  applyExposedParamsToPlan(plan: ExecutionPlanV2): ExecutionPlanV2;
  reconcileTaskCache(): void;
  flushTaskKeyDemotions(): void;
  awaitPauseIfNeeded(): Promise<void>;
  checkBudget(): Promise<void>;
  withMergeLock<T>(fn: () => Promise<T>): Promise<T>;
  getNodeStatuses(): Record<string, RuntimeNodeStatus>;
  getCurrentStatus(): "running" | "paused" | "waiting" | "completed" | "failed" | "blocked" | "cancelled";
  partialTargetForRun(target: import("@calcite/contract").RunInvocation["target"]): import("@calcite/contract").RunInvocation["target"];
  enqueueSignal(
    signal: Omit<RuntimeNodeSignal, "signalId" | "timestamp"> & {
      signalId?: string;
      timestamp?: number;
    },
  ): void;
  scheduleDelayedReturn(
    fromNodeUid: string,
    edgeId: string,
    content: string,
    fromEntry: number,
    cooldownMs: number,
    carryState?: unknown,
  ): void;
  hasPendingCooldownTimers(): boolean;
  waitForNextSignal(): Promise<void>;
  clearCooldownTimers(): void;
  /** RT-1：在隔离分支上运行子拓扑（供 FlowLoop.parallel_map 使用，无循环模块导入）。 */
  runIsolatedSubTopology?(req: {
    topology: import("@calcite/contract").GraphTopologyDef;
    branchId: string;
    runId: string;
    goalText: string;
  }): Promise<RuntimeReportV2>;
  readonly effectiveMaxLoopCount: number;
  readonly effectiveMaxSteps: number;
}
