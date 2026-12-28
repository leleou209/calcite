/**
 * Governance Runtime shared types (extracted from governance-runtime.ts).
 * Preserves 100% of public types re-exported by `governance-runtime.ts`
 * plus additive contracts for ephemeral workers and peer board wakeups.
 */
import type {
  ArtifactRef,
  AssuranceLevel,
  CompiledNodePlan,
  ExecutorFactoryV2,
  Governance as G,
  NodeConfig,
} from "@calcite/contract";
import type {
  UpstreamArtifactSeed,
  VerificationEvidence,
} from "../mechanical-assurance.ts";
import type { AssistantService } from "@calcite/copilot";
import type {
  CommanderDefaultSelection,
  GovernanceModelResolutionParams,
  GovernanceModelResolutionResult,
  ProviderAvailabilityService,
  QuotaContext,
  SharedQuotaWaitState,
} from "@calcite/node-agent";
import type { GraphPackageStore } from "@calcite/graph";
import type { PrefabRegistry } from "@calcite/prefab";
import type { SlotArchiveStore } from "@calcite/archive";
import type { WorkspaceCatalog } from "@calcite/store";
import type {
  EphemeralWorkerPool,
  EphemeralWorkerStatus,
} from "../ephemeral-pool.ts";
import type { OrdersAbortedEvent } from "../host/host-types.ts";
import type {
  TeamRegistry,
  TeamTurn,
  TurnTimelineEvent,
} from "../host.ts";
import type { GovernanceChanged } from "../../governance-rpc.ts";
import type { ModelCallLedger } from "../budget.ts";

export type Team = Awaited<ReturnType<TeamRegistry["forDomain"]>>;

/** SW-2：图通道瞬时指挥官/临时工人流式与看门狗事件（seq: 0，绝不写入 commits.jsonl）。 */
export type GovernanceStreamEvent =
  | {
      type: "governance_turn_started";
      data: {
        rootGraphId: string;
        branchId: string;
        orderId: string;
        actor: G.Endpoint;
        attempt: number;
        model: string | null;
        provider: string | null;
        workerId?: string;
        label?: string;
        ephemeral?: boolean;
        worktreePath?: string;
        at: number;
      };
    }
  | {
      type: "governance_turn_delta";
      data: {
        rootGraphId: string;
        branchId: string;
        orderId: string;
        actor: G.Endpoint;
        delta: string;
        channel?: "text" | "thinking";
        workerId?: string;
        ephemeral?: boolean;
        at: number;
      };
    }
  | {
      type: "governance_tool_call";
      data: {
        rootGraphId: string;
        branchId: string;
        orderId: string;
        actor: G.Endpoint;
        phase: "start" | "end";
        toolName: string;
        ok?: boolean;
        workerId?: string;
        ephemeral?: boolean;
        at: number;
      };
    }
  | {
      type: "governance_turn_finished";
      data: {
        rootGraphId: string;
        branchId: string;
        orderId: string;
        actor: G.Endpoint;
        outcome: string;
        inputTokens: number;
        outputTokens: number;
        estimatedUsd: number;
        durationMs: number;
        workerId?: string;
        ephemeral?: boolean;
        at: number;
      };
    }
  | {
      type: "governance_stall_warning";
      data: {
        rootGraphId: string;
        branchId: string;
        orderId: string;
        actor: G.Endpoint;
        stalledMs: number;
        waitingStepIds: string[];
        childStatuses: Array<{ orderId: string; status: string; hold?: string }>;
        at: number;
      };
    }
  | {
      type: "governance_ephemeral_worker_status";
      data: {
        rootGraphId: string;
        branchId: string;
        orderId: string;
        stepId?: string;
        workerId: string;
        prefabId: string;
        label: string;
        status: EphemeralWorkerStatus;
        currentTool?: string | null;
        worktreePath?: string | null;
        at: number;
      };
    };

export type GovernanceFallbackModelSpec =
  | { provider?: string; model: string }
  | { providerId?: string; modelId: string }
  | string;

export interface GovernanceSteerInput {
  rootGraphId: string;
  branchId: string;
  orderId: string;
  message: string;
  sender?: string;
}

export interface GovernanceSteerDirective {
  id: string;
  orderId: string;
  message: string;
  sender: string;
  at: number;
}

export interface GovernanceSteerResult {
  orderId: string;
  delivered: "live" | "queued";
  queuedCount: number;
  at: number;
}

export interface StalledSubtreeReport {
  rootGraphId: string;
  branchId: string;
  orderId: string;
  actor: G.Endpoint;
  stalledMs: number;
  waitingStepIds: string[];
  childStatuses: Array<{ orderId: string; status: string; hold?: string }>;
}

/** 端点可用的模型费率与输出硬上限；reason 表示无法给出可验证上界。 */
export type GovernanceModelRate =
  | { rates: { input: number; output: number }; maxOutputTokens: number }
  | { reason: string };

export interface GovernanceRuntimeDeps {
  /** 当前活跃工作区目录（热切换后由 bundle 持有，运行时随 bundle 重建）。 */
  workspaceDir: () => string;
  /** 是否启用自动调度泵（默认 true）。false = 测试直接 team.dispatch 时保证调度所有权唯一。 */
  enabled?: boolean;
  teams: () => TeamRegistry;
  packageStore: () => GraphPackageStore;
  prefabs: () => PrefabRegistry;
  archive: () => SlotArchiveStore;
  catalog: () => WorkspaceCatalog;
  /** 已注入 governanceTurn 提供者的执行器工厂（生产为 DefaultExecutorFactoryV2）。 */
  executorFactory: () => ExecutorFactoryV2;
  /** 当前 bundle 的助手服务；构造期可能尚未赋值。 */
  assistant: () => AssistantService | undefined;
  /** 提交后通知（bootstrap 接到 DaemonEventHub 图通道）。 */
  publish: (event: GovernanceChanged) => void;
  /** 治理运行时异常（不打断调度循环，供日志/测试观察）。 */
  onError?: (error: unknown, context: string) => void;
  /** G22：模型调用预算账本（工作区级）。未注入时不做模型级预留。 */
  modelCalls?: ModelCallLedger;
  /** G22：按订单端点解析模型费率；undefined = 不做模型级预算。 */
  modelRates?: (input: { order: G.Order; actor: G.Endpoint }) => GovernanceModelRate | undefined;
  /** G22：单个治理回合允许的最长运行时间（跨租期续租时生效），默认 180s。 */
  turnBudgetMs?: number;
  /**
   * 助手线程正忙时的调度退避（毫秒）。默认 500ms；可注入 250–1000ms。
   * 退避只影响下一次领取，不改变 deferred 语义（不增 idle、不发 support、不停泊）。
   */
  assistantBusyBackoffMs?: number;
  /** G22：时间线目录（默认 <workspace>/.calcite/governance/timeline）。 */
  timelineDir?: string;
  /** F-01：可选注入共享供应商可用性与配额熔断服务。 */
  availability?: ProviderAvailabilityService;
  /** F-01：解析治理回合端点对应的配额上下文（含 providerId/modelId/accountId/credentialFingerprint）。 */
  resolveQuotaContext?: (input: { domain: G.Domain; order?: G.Order; actor: G.Endpoint }) => QuotaContext | undefined;
  /** SW-1：控制面 pause / stop / takeover 时取消在途受管 worker 运行的回调。 */
  onCancelManagedRuns?: (event: OrdersAbortedEvent) => void;
  /** SW-1 / U07：读取当前指挥官默认模型配置（null 表示沿用原有继承链）。 */
  getCommanderDefault?: () => CommanderDefaultSelection | null;
  /** SW-1 / U07：统一治理角色模型解析器（通常委托 CalciteModelService.resolveModelForGovernanceRole）。 */
  resolveGovernanceModel?: (params: GovernanceModelResolutionParams) => GovernanceModelResolutionResult;
  /** SW-2：指挥官回合实时流式与停滞告警事件回调（转发至图 SSE 通道，绝不落 commits.jsonl）。 */
  onGovernanceStreamEvent?: (event: GovernanceStreamEvent) => void;
  /** SW-2：配额/限流时的有序回退模型清单（可选数组或按端点动态解析）。 */
  fallbackModels?:
    | readonly GovernanceFallbackModelSpec[]
    | ((input: {
        domain: G.Domain;
        order: G.Order;
        actor: G.Endpoint;
        node: CompiledNodePlan;
      }) => readonly GovernanceFallbackModelSpec[] | undefined);
  now?: () => number;
}

export type TurnTimelineEntry = TurnTimelineEvent & { relMs: number };

export interface DomainEntry {
  domain: G.Domain;
  team?: Promise<Team>;
  lastSeq: number;
  recovered: boolean;
  /** 同一域的 dispatch 串行队列：team.dispatch 自身拒绝并发（pumping）。 */
  queue: Promise<unknown>;
  /** 每域独立调度定时器/循环：一个域的受管运行绝不阻塞其它域。 */
  timer?: ReturnType<typeof setTimeout>;
  running: boolean;
  wakePending: boolean;
  /** 外部唤醒（聊天结束/运行结束/提交）要求下一轮忽略助手根的有界停泊等待。 */
  forceWake: boolean;
  idleMs: number;
}

export interface PendingTurn {
  turn: TeamTurn;
  consumed: boolean;
  abort?: () => void;
  /** 沿委派链追溯到的根助手线程模型覆盖，保证二级/多级子指挥官继承同一模型。 */
  rootModelOverride?: { provider?: string; model?: string };
  /** SW-1 / U07：经 commander-model-resolver 解析后的最终指挥官模型覆盖。 */
  resolvedModelOverride?: { provider?: string; model?: string };
  /** SW-2：指挥官持久化会话键（gov:${domainHash}:${orderId}:a${attempt}）。 */
  sessionKey?: string;
}

export interface RetainedCommanderExecutor {
  sessionKey: string;
  runId: string;
  actorUid: string;
  orderId: string;
  attempt: number;
  missionCabinetId?: string;
  executor: Awaited<ReturnType<ExecutorFactoryV2["create"]>>;
}

export interface ScopedQuotaBlock {
  domain: G.Domain;
  blockKey: string;
  state: SharedQuotaWaitState;
}

/** Ephemeral worker specification supplied when dispatching a runtime-only worker step. */
export interface EphemeralStepSpec {
  prefabId: string;
  label: string;
  model?: string;
  provider?: string;
  thinkingLevel?: NodeConfig["thinkingLevel"];
  maxTokens?: number;
  persona?: string;
  ownedPaths?: readonly string[];
  workerId?: string;
}

export interface EphemeralMissionCabinetMount {
  cabinetId?: string;
  cabinetRef?: string;
  folderPath: string;
  writable?: boolean;
}

export interface EphemeralWorktreeLeaseLike {
  runId: string;
  orderId: string;
  stepId: string;
  attempt: number;
  worktreePath: string;
  baseHead: string;
}

export interface EphemeralWorktreeDiffLike {
  filesChanged: string[];
  insertions: number;
  deletions: number;
  summary: string;
  hasChanges: boolean;
}

export interface EphemeralWorktreePoolPort {
  isEligible(workspaceDir: string): boolean;
  allocate(key: {
    runId: string;
    orderId: string;
    stepId: string;
    attempt: number;
    upstreamRunIds?: readonly string[];
    orderIds?: readonly string[];
    ownedPaths?: readonly string[];
  }): Promise<EphemeralWorktreeLeaseLike | null>;
  collectDiffSummary(runId: string): Promise<EphemeralWorktreeDiffLike | null>;
  markCompleted?(runId: string): boolean;
  discard(runId: string): Promise<boolean>;
}

export interface EphemeralStepExecutionRequest {
  domain: G.Domain;
  orderId: string;
  stepId: string;
  attempt: number;
  actionId: string;
  runId: string;
  workerId: string;
  actor?: G.Endpoint;
  spec: EphemeralStepSpec;
  goal: string;
  guidance?: string;
  taskMaterials?: readonly G.TaskMaterial[];
  missionCabinet?: EphemeralMissionCabinetMount;
  writable?: boolean;
  upstreamRunIds?: readonly string[];
  upstreamArtifacts?: readonly UpstreamArtifactSeed[];
  orderIds?: readonly string[];
  worktreePool?: EphemeralWorktreePoolPort;
  ephemeralPool?: Pick<EphemeralWorkerPool, "get" | "updateStatus">;
  allowedPrefabIds?: ReadonlySet<string>;
  timeoutMs?: number;
  /** Write a SlotEntryRecord to SlotArchiveStore directly (default false; host archives on return). */
  archiveSlot?: boolean;
}

export interface EphemeralStepExecutionResult {
  status: "completed" | "failed";
  runId: string;
  workerId: string;
  output: { content: string; [k: string]: unknown };
  content: string;
  error?: string;
  cost?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    estimatedUsd: number;
    durationMs: number;
    model?: string;
  };
  worktreeRunId?: string;
  worktreePath?: string;
  diffSummary?: EphemeralWorktreeDiffLike;
  toolTraceIds?: string[];
  artifactRefs?: ArtifactRef[];
  assurance?: AssuranceLevel;
  verificationEvidence?: VerificationEvidence;
  archivedEntry?: number;
}

export interface BoardPostWakePayload {
  message?: {
    id?: string;
    kind?: string;
    body?: string;
    from?: { kind?: string; id?: string; label?: string };
    mentions?: readonly string[];
    orderId?: string;
  };
  wokenOrderIds?: readonly string[];
  seq?: number;
}

/** 保留联合类型各分支的 Omit。 */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
