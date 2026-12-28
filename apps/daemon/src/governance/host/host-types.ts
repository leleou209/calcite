import {
  type ArtifactRef,
  type AssuranceLevel,
  type Governance as G,
  type SlotEntryRecord,
} from "@calcite/contract";
import type {
  UpstreamArtifactSeed,
  VerificationEvidence,
} from "../mechanical-assurance.ts";
import type { ProviderAvailabilityService, RunArtifactSummary } from "@calcite/node-agent";
import type {
  GraphEditor,
  GraphPackageStore,
  ScopePolicyView,
} from "@calcite/graph";
import type { PrefabRegistry } from "@calcite/prefab";
import type { SlotArchiveStore } from "@calcite/archive";
import type { DaemonRunController } from "../../run-controller.ts";
import type { ModelAccountSummary } from "../accounting.ts";
import type { ChildReportEvidence, EvidenceSource } from "../review-evidence.ts";
import type { openStore, Projection } from "../store.ts";
import type { Scheduler } from "../scheduler.ts";
import type { ReturnedEscalation } from "../threads.ts";
import type { openEffects } from "../effects.ts";
import type { ModelCallKind, ModelCallLedger, ModelCallUsage } from "../budget.ts";
import type {
  BoardAttachment,
  BoardMessage,
  BoardMessageKind,
  BoardSender,
} from "../board.ts";
import type { DelegationModelSource, TaskDelegationAuditView } from "../delegation-brief.ts";
import type { EvaluatedPrearrangedDispatch } from "../prearranged-plan.ts";
import type {
  GovernanceWorktreePool,
  OrderLeaseDiffBreakdown,
  OrderWorktreeDiffSummary,
  OrderWorktreeLandResult,
  WorktreeConflictPreview,
  WorktreeDiffReport,
  WorktreeDiffSummary,
  WorktreeLandMode,
  WorktreeLandOptions,
  WorktreeLandResult,
} from "../worktree-pool.ts";
export type {
  OrderLeaseDiffBreakdown,
  OrderWorktreeDiffSummary,
  OrderWorktreeLandResult,
  WorktreeConflictPreview,
  WorktreeDiffReport,
  WorktreeLandMode,
  WorktreeLandOptions,
};
import type { EphemeralWorkerPool, EphemeralWorkerRecord } from "../ephemeral-pool.ts";
import type { AutoVerifyHookInput, AutoVerifyHookResult } from "../auto-verify.ts";
import type { MissionCabinetView } from "../mission-vault.ts";
export type { AutoVerifyHookInput, AutoVerifyHookResult };

/** Maximum concurrent active root missions allowed per thread when `allowConcurrent: true`. */
export const MAX_CONCURRENT_ROOT_ORDERS = 4;

/** SW-3：治理变更通知事件（含共享看板与订单主动指引）。 */
export interface GovernanceChangedEvent {
  rootGraphId: string;
  branchId: string;
  seq: number;
  orderId: string;
  revision: number;
  boardMessageId?: string;
  wokenOrderIds?: string[];
}

export interface PostBoardMessageInput {
  rootGraphId?: string;
  branchId?: string;
  orderId?: string;
  kind?: BoardMessageKind;
  body: string;
  mentions?: readonly string[];
  attachments?: readonly BoardAttachment[];
  from: BoardSender;
  idempotencyKey?: string;
}

export interface PostBoardMessageResult {
  message: BoardMessage;
  wokenOrderIds: string[];
  seq: number;
}

export type AmendOrderActor =
  | { kind: "user"; sessionRef: string }
  | G.Endpoint
  | { kind: "turn"; ctx: G.TurnContext };

export interface AmendOrderInput {
  rootGraphId?: string;
  branchId?: string;
  orderId: string;
  note: string;
  actor: AmendOrderActor;
  expectedRevision?: number;
  idempotencyKey?: string;
}

export interface AmendOrderResult {
  orderId: string;
  revision: number;
  seq: number;
  requirement: G.Requirement;
  woken: boolean;
  receipt: G.Receipt;
}

export type WorktreeLandHostResult = WorktreeLandResult & {
  runId: string;
  orderId?: string;
  stepId?: string;
};

export interface WorktreeDiscardHostResult {
  runId: string;
  discarded: true;
  orderId?: string;
  stepId?: string;
}

export interface OrderCostMeter {
  orderId: string;
  spentMicros: number;
  estimatedUsd: number;
  maxCostMicros: number | null;
  exceeded: boolean;
  budgetMode: "legacy_double_ledger" | "metered";
}

/** Ephemeral step spec attached to `runStep` / `ManagedRun` without mutating permanent graph topology. */
export interface EphemeralStepSpec {
  prefabId: string;
  label: string;
  model?: string;
  provider?: string;
  ownedPaths?: string[];
  workerId?: string;
}

export type EphemeralManagedRun = G.ManagedRun & {
  ephemeral?: EphemeralStepSpec & { workerId: string };
  ownedPaths?: string[];
};

export interface EphemeralStepExecutionInput {
  domain: G.Domain;
  orderId: string;
  stepId: string;
  attempt: number;
  actionId: string;
  runId: string;
  workerId: string;
  spec: EphemeralStepSpec;
  goal: string;
  guidance?: string;
  taskMaterials?: G.TaskMaterial[];
  missionCabinet?: {
    cabinetId: string;
    cabinetRef: string;
    folderPath: string;
    writable: false;
  };
  writable: boolean;
  upstreamRunIds: string[];
  upstreamArtifacts?: UpstreamArtifactSeed[];
  worktreePool?: GovernanceWorktreePool;
  ephemeralPool: EphemeralWorkerPool;
  allowedPrefabIds: ReadonlySet<string>;
}

export interface EphemeralStepExecutionResult {
  status: "completed" | "failed";
  runId: string;
  output: { content: string; [key: string]: unknown };
  cost?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    estimatedUsd?: number;
    durationMs?: number;
    model?: string;
  };
  worktreePath?: string;
  worktreeRunId?: string;
  diffSummary?: WorktreeDiffSummary;
  toolTraceIds?: string[];
  artifactRefs?: ArtifactRef[];
  assurance?: AssuranceLevel;
  verificationEvidence?: VerificationEvidence;
  error?: string;
}

export type EphemeralStepExecutor = (
  input: EphemeralStepExecutionInput,
) => Promise<EphemeralStepExecutionResult>;

/** SW-1：控制面 pause / stop / takeover 提交后的即时中止载荷。 */
export interface OrdersAbortedEvent {
  action: "pause" | "stop" | "takeover";
  rootGraphId: string;
  branchId: string;
  orderIds: string[];
  runIds: string[];
}

/** SW-1 / U13：订单关联的模型来源快照（区分已实际执行与仅预期配置）。 */
export interface OrderModelProvenance {
  effectiveProvider: string | null;
  effectiveModel: string | null;
  modelSource: DelegationModelSource;
  modelIsExpectedOnly: boolean;
}

/**
 * 受管运行启动连续失败次数上限。
 * 启动被图/授权/版本永久拒绝时，宿主不得把错误静默吞掉：超过该次数后必须把效果
 * 落成 failed 回执并把步骤退回 ready，否则步骤会永久停在 running 且无 execution，
 * 既没有真实运行，又会让外部停滞检测把它当成在飞工作（A18 断点 1）。
 */
export const MAX_RUN_START_ATTEMPTS = 3;
/** 无法确认终态的受管运行最多核对轮次；超过后按失败收口并释放预留，避免永久悬挂。 */
export const MAX_UNKNOWN_RUN_CHECKS = 3;

export function describeIntent(intent: G.Intent): string {
  return intent.kind === "create" ? `创建 ${intent.prefabId}（${intent.purpose}）`
    : intent.kind === "wire" ? `连线 ${intent.from}.${intent.outPort} → ${intent.to}.${intent.inPort}`
    : `配置 ${intent.ref}：${Object.keys(intent.inputBindings).join("、")}`;
}

/** 签收回执视图：只投影真实存在的用户签收事实，不伪造时间戳或结果。 */
export interface GovernanceSignReceipt {
  actionId: string;
  orderId: string;
  revision: number;
  outcome: G.Receipt["outcome"];
  kind: "user.sign";
  ref?: string;
}

/**
 * 从投影 receipts 中筛出当前页已验收订单的用户签收回执。
 * 存储键由 canonicalJson([kind, identity, actionId]) 生成；只有 actor kind 为 user、
 * 且回执修订恰好对应订单 accepted 终态的 applied 回执才是用户签收。
 * 助手/指挥官验收、控制与申请等动作回执不会混入，也不会为空结果生成占位项。
 */
export function signReceiptsForOrders(
  state: Projection,
  orders: readonly G.Order[],
): Record<string, GovernanceSignReceipt> {
  const accepted = new Map(
    orders.filter(order => order.status === "accepted").map(order => [order.id, order]),
  );
  const receipts: Record<string, GovernanceSignReceipt> = {};
  if (accepted.size === 0) return receipts;
  for (const [key, entry] of state.receipts) {
    let actorKind: unknown;
    try {
      const parsed: unknown = JSON.parse(key);
      actorKind = Array.isArray(parsed) ? parsed[0] : undefined;
    } catch {
      continue;
    }
    if (actorKind !== "user") continue;
    const receipt = entry.receipt;
    const order = accepted.get(receipt.orderId);
    if (!order || receipt.revision !== order.revision || receipt.outcome !== "applied") continue;
    receipts[order.id] = {
      actionId: receipt.actionId,
      orderId: receipt.orderId,
      revision: receipt.revision,
      outcome: receipt.outcome,
      kind: "user.sign",
      ...(receipt.ref !== undefined ? { ref: receipt.ref } : {}),
    };
  }
  return receipts;
}

export interface Workspace {
  vault?: import("@calcite/contract").VaultPort;
  mounts?: import("../../mount-registry.ts").MountRegistry;
  agentDir?: string;
  workspaceDir: string;
  controller: DaemonRunController;
  archive: SlotArchiveStore;
  prefabs: PrefabRegistry;
  packageStore: GraphPackageStore;
  editor: GraphEditor;
  /**
   * 组织授权策略来源。未提供时 create 会被拒绝（fail-closed），只有显式策略
   * 才允许组织节点。G15/G18 会从 governance.policy 记录提供。
   */
  policy?: (ctx: G.TurnContext, batch: G.ScopeBatch) => ScopePolicyView | undefined;
  /** G22：模型调用账本；未注入时不做模型级预算（测试路径保持既有语义）。 */
  modelCalls?: ModelCallLedger;
  /** G22：领取后、调用模型前计算本次调用的费用上界。返回 undefined 表示不做模型级预算。 */
  turnBudget?: (input: TurnBudgetInput) => TurnBudgetDecision | undefined;
  /** G22：时间线观测（脱敏摘要，不写提示词/凭据/模型私有推理）。 */
  onTurnEvent?: (event: TurnTimelineEvent) => void;
  /** SW-1：pause / stop / takeover 提交后立即中止在途回合与受管运行。 */
  onOrdersAborted?: (event: OrdersAbortedEvent) => void;
  /** SW-3：共享看板/主动指引提交后的变更回调（供事件总线/测试观测）。 */
  onGovernanceChanged?: (event: GovernanceChangedEvent) => void;
  /** SW-3：可选挂载到治理宿主的隔离 Git Worktree 池与主仓写锁获取器。 */
  worktreePool?: GovernanceWorktreePool;
  acquireMainWriteLock?: () => Promise<() => void>;
  /** SW-1 / U13：查询订单实际/预期模型来源（供 delegationAuditByOrder 投影使用，不伪造）。 */
  orderModelProvenance?: (order: G.Order) => OrderModelProvenance | undefined;
  /** Runtime executor hook for ephemeral steps without mutating persistent GraphTopologyDef. */
  executeEphemeralStep?: EphemeralStepExecutor;
  /** Optional provider availability service for load-balancer health scoring. */
  availability?: ProviderAvailabilityService;
  /** Optional deterministic auto-verify hook for `diffusionPolicy.autoVerify`. */
  autoVerifyStep?: (input: AutoVerifyHookInput) => Promise<AutoVerifyHookResult> | AutoVerifyHookResult;
  /** 测试/宿主统一时钟；缺省 Date.now。 */
  now?: () => number;
  /** 调度租约时长；生产默认 60s，测试可缩短以覆盖跨租期。 */
  schedulerTtlMs?: number;
  /** 无进展停泊上限：等待至多 now + cap，绝不停到订单截止时间；默认 5 分钟。 */
  parkCapMs?: number;
}

export interface TurnBudgetInput {
  order: G.Order;
  actor: G.Endpoint;
  triggers: readonly G.Trigger[];
  /** 本回合可见状态与收件箱的保守字节上界（token 上界按字节计）。 */
  inputBytes: number;
  /** 订单账本当前可用额（已扣除订单级预留，未扣模型级预留）。 */
  availableMicros: number;
  lease: number;
}

export type TurnBudgetDecision =
  | {
      ok: true;
      callId: string;
      kind: ModelCallKind;
      inputTokens: number;
      maxOutputTokens: number;
      rates: { input: number; output: number };
    }
  | { ok: false; reason: string };

/** 宿主可写回的本回合观测值；模型调用结束后用于结算与定位。 */
export interface TurnMeter {
  actualMicros?: number;
  usage?: ModelCallUsage;
  cancelSource?: string;
  yielded?: boolean;
  lastAction?: string;
  /**
   * 本回合因助手聊天占用而主动延后：从未执行出“无进展”，不得增加 idleTurns、
   * 不得生成 support；若未发起模型调用，预留必须释放而不是记为 unknown。
   */
  deferred?: boolean;
  deferReason?: string;
  /** 回合提供者是否已创建/进入模型会话；延后时用于区分“未调用”与“调用后无回执”。 */
  modelStarted?: boolean;
  /** SW-1 / U07：本回合实际解析并执行所用的供应商、模型与解析来源。 */
  effectiveProvider?: string;
  effectiveModel?: string;
  modelSource?: string;
}

export type TurnTimelineEvent = {
  domain: G.Domain;
  orderId: string;
  attempt: number;
  lease: number;
  actor: G.Endpoint | "user";
  at: number;
} & (
  | { type: "claim"; triggers: string[]; revision: number }
  | { type: "budget"; state: "reserved" | "settled" | "unknown" | "released" | "paused" | "reattributed"; callId?: string; micros?: number; actualMicros?: number; reason?: string; kind?: ModelCallKind }
  | { type: "failure"; reason: string; progressed: boolean; idleTurns: number }
  | { type: "park"; reason: "idle" | "budget" | "failure" | "waiting-child"; untilMs?: number; idleTurns: number }
  | { type: "defer"; reason: string; idleTurns: number }
  | { type: "release"; waitUntilMs?: number }
  | { type: "tool"; tool: string; ok: boolean; durationMs: number; wrote: boolean; actionId?: string; error?: string }
  | {
      type: "model";
      durationMs: number;
      model?: string;
      effectiveProvider?: string;
      effectiveModel?: string;
      modelSource?: string;
      inputTokens?: number;
      outputTokens?: number;
      estimatedUsd?: number;
      actualMicros?: number;
      cancelSource?: string;
      lastAction?: string;
    }
  | { type: "cancel"; source: string }
);

export type TeamTurn = {
  taskMaterials?: G.TaskMaterial[];
  referenceIssues?: string[];
  teamBrief?: G.TeamBrief;
  readJournal?: () => G.JournalEntry[];
  /** 本任务与直属子任务的多轮交流线程（含五类交流与批阅历史）。 */
  threads?: G.DiscussionThread[];
  /** 直属下级等待当前节点批阅或答复的线程。 */
  pendingChildThreads?: G.DiscussionThread[];
  /** 已收到上级/用户答复、需要沿原问题链回传给下级的升级项。 */
  returnedEscalations?: ReturnedEscalation[];
  /** 当前节点挂载的辖区文件柜入口（只暴露标题、目录与读写权限）。 */
  mountedCabinets?: { id: string; title: string; folder: string; writable: boolean }[];
  ctx: G.TurnContext;
  state: G.OrderWrite;
  members: G.Member[];
  reports: G.Report[];
  children: G.Order[];
  /** 本任务提交的申请，以及等待本任务负责人决定的申请。 */
  requests: G.RequestRecord[];
  messages: G.Mail[];
  /** 本任务已结束运行的归档产物摘要（reviewStep 前核对证据用）。 */
  artifacts: RunArtifactSummary[];
  /**
   * 直属子任务待验收报告的冻结标准与证据视图：
   * criterion → proof 引用 → 对应运行的产物摘录（含 digest、扫描字节数与截断标记）
   * 与提示性 evidenceHint（以完整产物扫描为准）、negativeClaimHint（负向声明 vs 验收快照）。
   * 只服务“逐条核对”，不做自动拒收。
   */
  childReports: ChildReportEvidence[];
  port: G.CommanderPort;
  /** 本回合的模型用量/取消来源；由回合提供者填写，宿主负责结算。 */
  meter: TurnMeter;
  /** SW-3：共享任务看板最近消息摘要（可选）。 */
  boardMessages?: BoardMessage[];
  /** Auto-provisioned mission Knowledge Rack metadata for the active turn. */
  missionCabinet?: MissionCabinetView;
  /** Active ephemeral workers scoped to this order (optional). */
  ephemeralWorkers?: EphemeralWorkerRecord[];
  /** F-05：已显式确认且全部前置已完成、处于就绪可派发状态的预安排步骤。 */
  prearrangedReady?: EvaluatedPrearrangedDispatch[];
};

export type TeamStore = Awaited<ReturnType<typeof openStore>>;
export type TeamEffects = ReturnType<typeof openEffects>;
export type TeamRuns = ReturnType<DaemonRunController["managedRuns"]>;
export type TeamKernel = ReturnType<typeof import("@calcite/graph").createScopeKernel>;
export type ScopeIndex = ReturnType<TeamKernel["derive"]>;

/** Shared runtime context passed across host coordinators (single source of truth). */
export interface HostRuntimeContext {
  workspace: Workspace;
  domain: G.Domain;
  graphId: string;
  branchId: string;
  controller: DaemonRunController;
  packageStore: GraphPackageStore;
  prefabs: PrefabRegistry;
  archive: SlotArchiveStore;
  scheduler: Scheduler;
  store: TeamStore;
  kernel: TeamKernel;
  effects: TeamEffects;
  runs: TeamRuns;
  now: () => number;
  policySource: NonNullable<Workspace["policy"]>;
  assertOpen: () => void;
  revision: () => G.Revision;
  topology: () => NonNullable<ReturnType<GraphPackageStore["loadTopology"]>>;
  policyFor: (orderId: string) => G.Policy | undefined;
  canUseVault: (actor: G.Endpoint, ref: string) => boolean;
  getIndex: () => ScopeIndex;
  setRecovering: (value: boolean) => void;
  userBase: (orderId: string, expectedRevision: number, idempotencyKey: string) => G.OrderWrite;
  /** F-05：控制面 pause / stop / takeover 时立即失效受影响子树的预安排派发。 */
  invalidatePrearranged?: (orderIds: readonly string[]) => number;
  /** Runtime ephemeral worker pool shared across host coordinators. */
  ephemeralPool?: EphemeralWorkerPool;
}

export interface HostQueriesApi {
  members: (actor: G.Endpoint) => G.Member[];
  modelSummaryFor: (
    orderId: string,
    governanceAvailable: number,
    ledger: Projection["ledger"],
  ) => ReturnType<ModelCallLedger["accountSummary"]> | undefined;
  modelAccount: (orderId: string) => ModelAccountSummary | undefined;
  scopeKeys: (actor: G.Endpoint) => G.NodeKey[];
  capabilities: (orderId: string, query: string) => G.Capability[];
  allPrefabIds: () => readonly string[];
  prefabHashes: (actor: G.Endpoint, extra: readonly string[]) => Record<string, string>;
  summarizeEntry: (nodeUid: string, entry: SlotEntryRecord) => RunArtifactSummary;
  runArtifacts: (write: G.OrderWrite) => RunArtifactSummary[];
  evidenceSourceFor: (write: G.OrderWrite, ref: string, s: Projection) => EvidenceSource | undefined;
  childReportEvidence: (orders: readonly G.Order[], snapshot?: Projection) => ChildReportEvidence[];
  resolveReferences: (s: Projection, write: G.OrderWrite, refs: G.TaskReference[]) => G.TaskMaterial[];
  turnReferences: (write: G.OrderWrite) => Pick<TeamTurn, "taskMaterials" | "referenceIssues">;
  view: (options?: { orderId?: string; cursor?: string; limit?: number }) => G.View & {
    orderBalances: G.Balance[];
    balances: Array<G.Balance & {
      orderSpent: number;
      orderReserved: number;
      modelSpent: number;
      modelReserved: number;
      modelUnknown: number;
      debtMicros: number;
      unreconciledReservedMicros: number;
    }>;
    acceptedWorkByOrder: Record<string, { runs: string[]; childReports: string[] }>;
    reviewEvidenceByOrder: Record<string, ChildReportEvidence>;
    delegationAuditByOrder?: Record<string, TaskDelegationAuditView>;
    modelCalls: import("../budget.ts").ModelCallRecord[];
    modelTransfers: Array<ReturnType<NonNullable<ModelCallLedger["transfers"]>>[string]>;
    modelBalances: Array<{
      orderId: string;
      governanceAvailable: number;
      modelReserved: number;
      modelUnknown: number;
      modelSpent: number;
      modelDirectSpent: number;
      modelTransferred: number;
      modelOverrun: number;
      modelAvailable: number;
      unifiedAvailable: number;
      debtMicros: number;
      unreconciledReservedMicros: number;
    }>;
    balanceTotals: {
      scope: "root-only";
      orderCount: number;
      authorized: number;
      orderSpent: number;
      orderReserved: number;
      modelSpent: number;
      modelReserved: number;
      modelUnknown: number;
      available: number;
      debtMicros: number;
      unreconciledReservedMicros: number;
    };
    receipts?: Record<string, GovernanceSignReceipt>;
    /** SW-2：运行态临时工人投影。 */
    ephemeralWorkers?: EphemeralWorkerRecord[];
    /** SW-3：共享任务看板最近消息（按时间/seq 升序，可选字段）。 */
    boardMessages?: BoardMessage[];
    /** Auto-provisioned mission Knowledge Rack summary for primary/focused order. */
    missionCabinet?: MissionCabinetView;
    /** Mission Knowledge Rack summaries indexed by root orderId (supports multi-root UI). */
    missionCabinetsByOrder?: Record<string, MissionCabinetView>;
    /** Aggregated worktree diff & conflict preview for the focused order subtree or domain. */
    orderWorktreeSummary?: OrderWorktreeDiffSummary;
    /** Simple per-order cost metering + optional `maxCostMicros` circuit breaker status. */
    orderCostByOrder?: Record<string, OrderCostMeter>;
  };
  orderCostMeter?: (orderId: string, snapshot?: Projection) => OrderCostMeter | undefined;
}
