/**
 * @calcite/runtime v2 —— `MessageFlowRuntimeV2` 编排总控（已拆解至 `./v2/*`）。
 *
 * 子模块分工：
 * - `v2/types.ts`：公共端口、预算计数器 `RunExecutionBudget` 与内部状态类型；
 * - `v2/fanout-policy.ts`：动态扇出 `config.fanout` 显式策略；
 * - `v2/input-assembler.ts`：入边汇总、黑板读取、多端口/Bundle 映射；
 * - `v2/worktree-batch.ts`：并行写节点 Worktree 批量获取与回滚降串行；
 * - `v2/slot-committer.ts`：不可变槽位投递、Sink 产物/附件导出与调试分支播种；
 * - `v2/node-runner.ts`：单节点 9 步执行管线、缓存复用、Retry/合同/验收；
 * - `v2/scheduler-loop.ts`：拓扑初始化、惰性裁剪传播、Barrier/Join 就绪与路由终态；
 * - `v2/checkpoint-resume.ts`：检查点无损恢复主循环。
 */
import {
  assertSafeId,
  redactErrorSecrets,
  type CostBudget,
  type ExecutionBranch,
  type ExecutionPlanV2,
  type ExecutorCreateContextV2,
  type ExecutorFactoryV2,
  type NodeExecutorV2,
  type PartialExecPlan,
  type NodeRequestV2,
  type RunFinalReason,
  type RunGoal,
  type RunInvocation,
  type RuntimeEvent,
  type RuntimeNodeSignal,
  type RuntimeNodeStatus,
  type RuntimeStateSnapshot,
  type SlotEntryRecord,
  type StaleState,
  type TriggerRunContext,
} from "@calcite/contract";
import { SlotArchiveStore, StalenessEngine } from "@calcite/archive";
import { AcceptanceVerifier, AssuranceEvaluator, type ArtifactIndex } from "@calcite/audit";
import { compileGraphV2 } from "@calcite/graph";
import { applyExposedParamsToConfig } from "./param-interpolation.ts";
import {
  buildCheckpointSnapshot,
  redactRuntimeEventData,
  resumeFromCheckpointImpl,
} from "./v2/checkpoint-resume.ts";
import {
  buildTaskKeyField,
  reconcileTaskCacheEntries,
  resolveTaskMaterialsForNode,
  taskKeyMatchesEntry,
  type TaskCacheContext,
} from "./v2/task-cache.ts";
import { executeNode } from "./v2/node-runner.ts";
import {
  collectReady,
  finalizeUndemanded,
  initializeNodes,
  propagateDead as propagateDeadImpl,
  resolveFinalOutcome,
} from "./v2/scheduler-loop.ts";
import {
  drainPendingSignals,
  hasActiveSustainedNodes,
  listSustainedUids,
  normalizeRuntimeSignal,
  stopCompanionSustainedServices,
} from "./v2/persistent-loop.ts";
import { seedDebugBranchFromRun } from "./v2/slot-committer.ts";
import {
  RunExecutionBudget,
  SnapshotCaptureError,
  type NodeRT,
  type ResumeDecision,
  type RunBudgetExhaustion,
  type RuntimeReportV2,
  type RuntimeV2Deps,
  type RuntimeV2Host,
  type SeedDebugBranchDeps,
} from "./v2/types.ts";
import { executeBatch } from "./v2/worktree-batch.ts";

export { seedDebugBranchFromRun } from "./v2/slot-committer.ts";
export {
  RunExecutionBudget,
  type AttentionJoinEvaluator,
  type ResumeDecision,
  type RunBudgetExhaustion,
  type RunBudgetExhaustionReason,
  type RunBudgetSnapshot,
  type RuntimeReportV2,
  type RuntimeV2Deps,
  type RuntimeV2Supervisor,
  type SeedDebugBranchDeps,
} from "./v2/types.ts";
export { evaluateFanoutPolicy, type FanoutPolicyDecision } from "./v2/fanout-policy.ts";

let runCounter = 0;



export class MessageFlowRuntimeV2 {
  private readonly deps: RuntimeV2Deps;
  private readonly archive: SlotArchiveStore;
  private readonly acceptance: AcceptanceVerifier;
  private readonly assurance: AssuranceEvaluator;
  private readonly now: () => number;

  private plan!: ExecutionPlanV2;
  private partial!: PartialExecPlan;
  private staleness: Record<string, StaleState> = {};
  private nodes = new Map<string, NodeRT>();
  private executors = new Map<string, NodeExecutorV2>();

  private runId = "";
  private graphId = "";
  private branchId = "";
  private activeThreadId?: string;
  private runGoal?: RunGoal;
  private triggerContext?: TriggerRunContext;
  /** 任务缓存键不匹配而被降级为「必须执行」的复用节点，运行启动事件后统一上报。 */
  private taskKeyDemotions = new Set<string>();
  private status: "running" | "paused" | "waiting" | "completed" | "failed" | "blocked" | "cancelled" = "running";
  private cancelled = false;
  private cancelReason?: string;
  private pauseRequested = false;
  private pauseReason?: string;
  private readonly abort = new AbortController();
  private readonly signalQueue: RuntimeNodeSignal[] = [];
  private signalWaiters: Array<() => void> = [];
  private readonly returnCounts: Record<string, number> = {};
  private readonly cooldownTimers = new Set<ReturnType<typeof setTimeout>>();
  private seq = 0;
  private events: RuntimeEvent[] = [];
  private outputs: Record<string, string> = {};
  private budget?: CostBudget;
  private totalUsd = 0;
  private totalTokens = 0;
  private extraBudgetUsd = 0;
  private runStartedAt = 0;
  /** W21-R4 P1-3：累计活跃运行耗时（排除暂停/等待/离线时间），避免暂停或重启导致 maxDurationMs 误杀。 */
  private accumulatedActiveMs = 0;
  private activeSegmentStartedAt: number | undefined;
  private extraDurationMs = 0;
  private extraTotalTokens = 0;
  private lastBudgetWaitReason?: "maxUsd" | "maxTotalTokens" | "maxDurationMs";
  /** W21-R4 P2-4：仅记录本次运行内产生的产物元数据，避免跨图/跨运行的 workspace 产物污染四眼认证。 */
  private runArtifacts: ArtifactIndex = {};
  private budgetWait?: Promise<void>;
  private waiters: Array<() => void> = [];
  private started = false;
  /** 受管工作运行硬执行预算（工具次数 / 墙钟）与接入预算的执行器工厂。 */
  private runBudget?: RunExecutionBudget;
  private budgetedExecutors?: ExecutorFactoryV2;
  private budgetTimer?: ReturnType<typeof setTimeout>;
  private budgetEventEmitted = false;
  /** Worktree 合回主工作区必须串行（并行节点可并行执行，但落盘不得互相踩踏）。 */
  private mergeChain: Promise<void> = Promise.resolve();


  private readonly host: RuntimeV2Host = (() => {
    const self = this;
    return {
      get deps() { return self.deps; },
      get archive() { return self.archive; },
      get acceptance() { return self.acceptance; },
      get assurance() { return self.assurance; },
      get now() { return self.now; },
      get abort() { return self.abort; },
      get nodes() { return self.nodes; },
      get executors() { return self.executors; },
      get events() { return self.events; },
      get runArtifacts() { return self.runArtifacts; },
      get cancelled() { return self.cancelled; },
      get cancelReason() { return self.cancelReason; },
      get pauseRequested() { return self.pauseRequested; },
      get signalQueue() { return self.signalQueue; },
      get returnCounts() { return self.returnCounts; },
      get plan() { return self.plan; },
      set plan(v) { self.plan = v; },
      get partial() { return self.partial; },
      set partial(v) { self.partial = v; },
      get staleness() { return self.staleness; },
      set staleness(v) { self.staleness = v; },
      get runId() { return self.runId; },
      set runId(v) { self.runId = v; },
      get graphId() { return self.graphId; },
      set graphId(v) { self.graphId = v; },
      get branchId() { return self.branchId; },
      set branchId(v) { self.branchId = v; },
      get threadId() { return self.activeThreadId; },
      set threadId(v) { self.activeThreadId = v; },
      get runGoal() { return self.runGoal; },
      set runGoal(v) { self.runGoal = v; },
      get triggerContext() { return self.triggerContext; },
      set triggerContext(v) { self.triggerContext = v; },
      get runBudget() { return self.runBudget; },
      set runBudget(v) { self.runBudget = v; },
      get budgetedExecutors() { return self.budgetedExecutors; },
      set budgetedExecutors(v) { self.budgetedExecutors = v; },
      get budgetEventEmitted() { return self.budgetEventEmitted; },
      set budgetEventEmitted(v) { self.budgetEventEmitted = v; },
      get outputs() { return self.outputs; },
      set outputs(v) { self.outputs = v; },
      get budget() { return self.budget; },
      set budget(v) { self.budget = v; },
      get totalUsd() { return self.totalUsd; },
      set totalUsd(v) { self.totalUsd = v; },
      get totalTokens() { return self.totalTokens; },
      set totalTokens(v) { self.totalTokens = v; },
      get extraBudgetUsd() { return self.extraBudgetUsd; },
      set extraBudgetUsd(v) { self.extraBudgetUsd = v; },
      get extraDurationMs() { return self.extraDurationMs; },
      set extraDurationMs(v) { self.extraDurationMs = v; },
      get extraTotalTokens() { return self.extraTotalTokens; },
      set extraTotalTokens(v) { self.extraTotalTokens = v; },
      get runStartedAt() { return self.runStartedAt; },
      set runStartedAt(v) { self.runStartedAt = v; },
      get accumulatedActiveMs() { return self.accumulatedActiveMs; },
      set accumulatedActiveMs(v) { self.accumulatedActiveMs = v; },
      get activeSegmentStartedAt() { return self.activeSegmentStartedAt; },
      set activeSegmentStartedAt(v) { self.activeSegmentStartedAt = v; },
      get seq() { return self.seq; },
      set seq(v) { self.seq = v; },
      get started() { return self.started; },
      set started(v) { self.started = v; },
      get status() { return self.status; },
      set status(v) { self.status = v; },
      get mergeChain() { return self.mergeChain; },
      set mergeChain(v) { self.mergeChain = v; },
      get effectiveMaxLoopCount() { return self.effectiveMaxLoopCount; },
      get effectiveMaxSteps() { return self.effectiveMaxSteps; },
      emit: (type, nodeId, edgeId, data) => self.emit(type, nodeId, edgeId, data),
      emitBudgetExhausted: (action, ex) => self.emitBudgetExhausted(action, ex),
      attachRunBudget: (base) => self.attachRunBudget(base),
      armRunBudgetBackstop: () => self.armRunBudgetBackstop(),
      clearRunBudgetBackstop: () => self.clearRunBudgetBackstop(),
      pauseActiveTimer: () => self.pauseActiveTimer(),
      resumeActiveTimer: () => self.resumeActiveTimer(),
      publishCheckpoint: (s) => self.publishCheckpoint(s),
      markFailed: (rt, code, detail) => self.markFailed(rt, code, detail),
      propagateDead: (rt) => propagateDeadImpl(self.host, rt),
      guardedExecute: (rt) => self.guardedExecute(rt),
      getExecutor: (rt) => self.getExecutor(rt),
      resetNodeExecutor: (uid) => self.resetNodeExecutor(uid),
      latestEntry: (uid) => self.latestEntry(uid),
      isManagedInput: (uid) => self.isManagedInput(uid),
      taskMaterialsFor: (uid) => self.taskMaterialsFor(uid),
      taskKeyMatches: (uid, entry) => taskKeyMatchesEntry(self.taskCacheContext(), uid, entry),
      taskKeyField: (uid) => self.taskKeyField(uid),
      applyExposedParamsToPlan: (p) => self.applyExposedParamsToPlan(p),
      reconcileTaskCache: () => self.reconcileTaskCache(),
      flushTaskKeyDemotions: () => self.flushTaskKeyDemotions(),
      awaitPauseIfNeeded: () => self.awaitPauseIfNeeded(),
      checkBudget: () => self.checkBudget(),
      withMergeLock: (fn) => self.withMergeLock(fn),
      getNodeStatuses: () => self.getNodeStatuses(),
      getCurrentStatus: () => self.getCurrentStatus(),
      partialTargetForRun: (t) => self.partialTargetForRun(t),
      enqueueSignal: (sig) => self.emitExternalSignal(sig),
      scheduleDelayedReturn: (fromUid, edgeId, content, fromEntry, cooldownMs, carryState) =>
        self.scheduleDelayedReturn(fromUid, edgeId, content, fromEntry, cooldownMs, carryState),
      hasPendingCooldownTimers: () => self.cooldownTimers.size > 0,
      waitForNextSignal: () => self.waitForNextSignal(),
      clearCooldownTimers: () => self.clearCooldownTimers(),
      runIsolatedSubTopology: (req) => self.runIsolatedSubTopology(req),
    };
  })();

  constructor(deps: RuntimeV2Deps) {
    if (!deps || !deps.topology || !deps.prefabs || !deps.archive || !deps.executors) {
      throw new Error("MessageFlowRuntimeV2 需要 { topology, prefabs, archive, executors }");
    }
    this.deps = deps;
    this.archive = deps.archive;
    this.acceptance = deps.acceptance ?? new AcceptanceVerifier();
    this.assurance = deps.assurance ?? new AssuranceEvaluator();
    this.now = deps.now ?? (() => Date.now());
  }

  // ── 只读查询 ────────────────────────────────────────────

  /** 把运行级预算挂到执行器工厂（工厂可选实现 withRunBudget，不支持时 runtime 仍按轨迹兜底熔断）。 */
  private attachRunBudget(base: ExecutorFactoryV2): ExecutorFactoryV2 {
    if (!this.runBudget) return base;
    const attach = (base as ExecutorFactoryV2 & {
      withRunBudget?: (budget: unknown) => ExecutorFactoryV2;
    }).withRunBudget;
    if (typeof attach !== "function") return base;
    try {
      return attach.call(base, this.runBudget);
    } catch {
      // 接入失败不得静默绕过预算：退回基础工厂，由 runtime 的轨迹/墙钟兜底继续熔断。
      return base;
    }
  }

  /** 墙钟硬兜底：执行器软收束仍未退出时（或非 Pi 执行器），到点中止整个运行。 */
  private armRunBudgetBackstop(): void {
    this.clearRunBudgetBackstop();
    const budget = this.runBudget;
    if (!budget?.maxWallClockMs) return;
    const hardMs = budget.maxWallClockMs + budget.wrapUpMs + 15_000;
    const timer = setTimeout(() => {
      const exhaustion = budget.markWallClockExhausted();
      if (exhaustion) {
        this.emitBudgetExhausted("stopped", exhaustion);
        this.abort.abort();
      } else if (budget.exhausted()) {
        // 工具预算已触发但执行器未退出：墙钟兜底直接中止。
        this.abort.abort();
      }
    }, hardMs);
    timer.unref?.();
    this.budgetTimer = timer;
  }

  private clearRunBudgetBackstop(): void {
    if (this.budgetTimer !== undefined) {
      clearTimeout(this.budgetTimer);
      this.budgetTimer = undefined;
    }
  }

  private emitBudgetExhausted(
    action: "wrapped_up" | "failed" | "stopped",
    exhaustion: RunBudgetExhaustion,
  ): void {
    if (this.budgetEventEmitted) return;
    this.budgetEventEmitted = true;
    const snapshot = this.runBudget?.snapshot();
    this.emit("budget_exhausted", undefined, undefined, {
      reason: exhaustion.reason,
      limit: exhaustion.limit,
      used: exhaustion.used,
      at: exhaustion.at,
      action,
      ...(snapshot ? { toolCalls: snapshot.toolCalls, toolTraces: snapshot.toolTraces, elapsedMs: snapshot.elapsedMs } : {}),
    });
  }

  getPlan(): ExecutionPlanV2 {
    if (!this.plan) throw new Error("运行时尚未启动，plan 不可用");
    return this.plan;
  }

  listEvents(): RuntimeEvent[] {
    return this.events.slice();
  }

  getNodeStatuses(): Record<string, RuntimeNodeStatus> {
    return Object.fromEntries([...this.nodes].map(([uid, rt]) => [uid, rt.status]));
  }

  getCurrentStatus(): "running" | "paused" | "waiting" | "completed" | "failed" | "blocked" | "cancelled" {
    return this.status;
  }

  /** W21-3：供外层控制器（如 Gate 挂起前）主动触发原子检查点落盘。 */
  checkpointNow(overrideStatus?: RuntimeStateSnapshot["status"]): void {
    this.publishCheckpoint(overrideStatus);
  }

  private pauseActiveTimer(): void {
    if (this.activeSegmentStartedAt !== undefined) {
      this.accumulatedActiveMs += Math.max(0, this.now() - this.activeSegmentStartedAt);
      this.activeSegmentStartedAt = undefined;
    }
  }

  private resumeActiveTimer(): void {
    if (this.activeSegmentStartedAt === undefined) {
      this.activeSegmentStartedAt = this.now();
    }
  }

  private currentActiveElapsedMs(): number {
    const seg =
      this.activeSegmentStartedAt !== undefined
        ? Math.max(0, this.now() - this.activeSegmentStartedAt)
        : 0;
    return this.accumulatedActiveMs + seg;
  }

  private get effectiveMaxLoopCount(): number {
    return this.deps.limits?.maxLoopCount !== undefined
      ? this.deps.limits.maxLoopCount
      : this.plan.maxLoopCount;
  }

  private get effectiveMaxSteps(): number {
    let maxRounds = this.effectiveMaxLoopCount;
    for (const node of Object.values(this.plan.nodes)) {
      const ql = node.config.verifier?.quotaLoop;
      if (ql?.enabled) {
        maxRounds = Math.max(maxRounds, ql.maxRounds || ql.targetCount + 2);
      }
      const fl = node.config.flowLoop;
      if (fl) {
        const flMax = Math.min(10_000, Math.max(fl.maxIterations || 0, fl.count || 0));
        if (flMax > 0) maxRounds = Math.max(maxRounds, flMax);
      }
    }
    for (const edge of Object.values(this.plan.edges)) {
      if (edge.enabled && edge.kind === "return" && edge.returnPolicy?.maxIterations) {
        maxRounds = Math.max(maxRounds, Math.min(10_000, edge.returnPolicy.maxIterations));
      }
    }
    return Math.max(1, this.plan.topoOrder.length * (maxRounds + 4) + 16);
  }

  /** 对编译后计划的各节点瞬态执行配置应用 exposedControls / paramValues（绝不修改 Topology 或存储 overrides）。 */
  private applyExposedParamsToPlan(plan: ExecutionPlanV2): ExecutionPlanV2 {
    for (const node of Object.values(plan.nodes)) {
      const wiredParamKeys = new Set<string>();
      for (const edgeId of node.incoming) {
        const toPort = plan.edges[edgeId]?.toPort?.trim();
        if (toPort?.startsWith("param:")) {
          const key = toPort.slice("param:".length).trim();
          if (key) wiredParamKeys.add(key);
        }
      }
      node.config = applyExposedParamsToConfig(
        node.config,
        wiredParamKeys.size > 0 ? { skipTemplateKeys: wiredParamKeys } : undefined,
      );
    }
    return plan;
  }

  // ── 运行控制（P1-38） ───────────────────────────────────

  /**
   * W4-3 / W21-1：从持久化 state.json 无损恢复现场并续跑。
   * 恢复 outputs、预算/起始时间、冻结的 partialPlan、每节点完整运行态与入边载荷；
   * 同时向后兼容 N-1 检查点快照（缺 checkpointVersion / demanded / pendingPayloads）。
   */


  async resumeFromCheckpoint(
    inv: RunInvocation,
    snapshot: RuntimeStateSnapshot & { seq?: number },
  ): Promise<RuntimeReportV2> {
    return resumeFromCheckpointImpl(this.host, inv, snapshot);
  }


  async pause(reason?: string): Promise<void> {
    if (this.cancelled || this.pauseRequested) return;
    this.pauseActiveTimer();
    this.pauseRequested = true;
    this.pauseReason = reason;
    // W20-2（B 回审 #1）：暂停的权威状态立即落为 paused，state.json 不得停在 running/waiting。
    this.status = "paused";
    this.publishCheckpoint();
    this.emit("run_pausing", undefined, undefined, reason !== undefined ? { reason } : {});
  }

  resumeFromWait(decision: ResumeDecision = {}): void {
    if (decision.grantExtraBudgetUsd !== undefined) {
      if (!Number.isFinite(decision.grantExtraBudgetUsd) || decision.grantExtraBudgetUsd < 0) {
        throw new Error(`grantExtraBudgetUsd 必须是非负有限数：${String(decision.grantExtraBudgetUsd)}`);
      }
      this.extraBudgetUsd += decision.grantExtraBudgetUsd;
    }
    // W21-R4 P1-3：人工确认从 maxDurationMs / maxTotalTokens 预算暂停恢复时放宽一轮窗口，避免下个节点立刻死循环重触。
    if (this.lastBudgetWaitReason === "maxDurationMs" && this.budget?.maxDurationMs !== undefined) {
      const elapsed = this.currentActiveElapsedMs();
      this.extraDurationMs = Math.max(this.extraDurationMs, elapsed - this.budget.maxDurationMs + this.budget.maxDurationMs);
    } else if (this.lastBudgetWaitReason === "maxTotalTokens" && this.budget?.maxTotalTokens !== undefined) {
      this.extraTotalTokens = Math.max(this.extraTotalTokens, this.totalTokens - this.budget.maxTotalTokens + this.budget.maxTotalTokens);
    }
    this.lastBudgetWaitReason = undefined;
    this.pauseRequested = false;
    this.status = "running";
    this.resumeActiveTimer();
    if (decision.grantExtraBudgetUsd !== undefined && decision.grantExtraBudgetUsd > 0) {
      this.publishCheckpoint("running");
    }
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
    this.emit("run_resumed", undefined, undefined, {
      grantExtraBudgetUsd: decision.grantExtraBudgetUsd ?? 0,
    });
  }

  async cancel(reason?: string): Promise<void> {
    if (this.cancelled) return;
    this.cancelled = true;
    this.cancelReason = reason;
    this.pauseRequested = false;
    this.clearCooldownTimers();
    this.abort.abort(reason);
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
    this.wakeSignalWaiters();
    this.emit("run_cancelled", undefined, undefined, reason !== undefined ? { reason } : {});
  }

  /** W29：优雅停止持久图（终态落 completed / stopped_by_user，绝不误判为异常失败）。 */
  async stopPersistentRun(): Promise<void> {
    await this.cancel("stopped_by_user");
  }

  /** W29：向运行中的持久图注入异步信号（来自常驻节点、触发器或外部桥接）。 */
  emitExternalSignal(
    raw: Omit<RuntimeNodeSignal, "signalId" | "timestamp"> & {
      signalId?: string;
      timestamp?: number;
    },
  ): void {
    if (this.cancelled) return;
    this.signalQueue.push(normalizeRuntimeSignal(this.host, raw));
    this.wakeSignalWaiters();
  }

  private scheduleDelayedReturn(
    fromNodeUid: string,
    edgeId: string,
    content: string,
    fromEntry: number,
    cooldownMs: number,
    carryState?: unknown,
  ): void {
    const timer = setTimeout(() => {
      this.cooldownTimers.delete(timer);
      if (this.cancelled) return;
      this.emitExternalSignal({
        nodeUid: fromNodeUid,
        kind: "__delayed_return__",
        content,
        meta: {
          edgeId,
          fromEntry,
          ...(carryState !== undefined ? { carryState } : {}),
        },
      });
    }, Math.max(1, Math.floor(cooldownMs)));
    this.cooldownTimers.add(timer);
  }

  private clearCooldownTimers(): void {
    for (const timer of this.cooldownTimers) {
      clearTimeout(timer);
    }
    this.cooldownTimers.clear();
  }

  private wakeSignalWaiters(): void {
    const list = this.signalWaiters;
    this.signalWaiters = [];
    for (const wake of list) wake();
  }

  private waitForNextSignal(): Promise<void> {
    if (this.cancelled || this.signalQueue.length > 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.signalWaiters.push(resolve);
    });
  }

  // ── 主入口 ──────────────────────────────────────────────

  /** 治理受管运行（runStep）的 run_single_node 绝不自动回滚工作区，避免抹除其它步骤产物。 */
  private partialTargetForRun(target: RunInvocation["target"]): RunInvocation["target"] {
    if (this.deps.managedRun && target.mode === "run_single_node") {
      return { ...target, rollbackWorkspace: false };
    }
    return target;
  }

  async run(inv: RunInvocation): Promise<RuntimeReportV2> {
    if (this.started) throw new Error("MessageFlowRuntimeV2 实例只能运行一次");
    this.started = true;
    this.runStartedAt = this.now();
    this.accumulatedActiveMs = 0;
    this.extraDurationMs = 0;
    this.extraTotalTokens = 0;
    this.activeSegmentStartedAt = this.runStartedAt;
    this.runArtifacts = {};
    const budgetLimits = this.deps.limits;
    const runBudget = new RunExecutionBudget({
      ...(budgetLimits?.maxToolCalls !== undefined ? { maxToolCalls: budgetLimits.maxToolCalls } : {}),
      ...(budgetLimits?.maxWallClockMs !== undefined ? { maxWallClockMs: budgetLimits.maxWallClockMs } : {}),
      ...(budgetLimits?.wrapUpMs !== undefined ? { wrapUpMs: budgetLimits.wrapUpMs } : {}),
      now: this.now,
      startedAt: this.runStartedAt,
    });
    this.runBudget = runBudget.enabled ? runBudget : undefined;
    this.budgetEventEmitted = false;
    this.budgetedExecutors = this.attachRunBudget(this.deps.executors);
    this.armRunBudgetBackstop();
    this.graphId = inv.graphId;
    this.branchId = inv.branchId;
    this.runGoal = inv.goal;
    this.triggerContext = inv.triggerContext;
    this.runId = this.deps.runId ?? `run-${this.now().toString(36)}-${runCounter++}`;

    this.plan = this.applyExposedParamsToPlan(
      compileGraphV2(this.deps.topology, this.deps.prefabs),
    );
    if (this.plan.graphId !== inv.graphId) {
      throw new Error(`运行图 '${inv.graphId}' 与编排计划 '${this.plan.graphId}' 不一致`);
    }
    this.budget = inv.budget ?? this.plan.defaultBudget;
    if (inv.grantExtraBudgetUsd !== undefined) {
      if (!Number.isFinite(inv.grantExtraBudgetUsd) || inv.grantExtraBudgetUsd < 0) {
        throw new Error(`grantExtraBudgetUsd 必须是非负有限数：${String(inv.grantExtraBudgetUsd)}`);
      }
      this.extraBudgetUsd += inv.grantExtraBudgetUsd;
    }

    // W30：按 threadId 严格隔离线程黑板存储（绝不覆写共享 branchId blackboard.json），支持并发多线程与 Time-Travel Fork。
    const activeThreadId = inv.threadId?.trim() || inv.triggerContext?.threadId?.trim() || undefined;
    this.activeThreadId = activeThreadId;
    const bbScopeOpts = activeThreadId ? { threadId: activeThreadId } : undefined;
    if (activeThreadId && inv.forkFromCheckpointId?.trim()) {
      const cp = this.archive.readThreadCheckpoint(
        this.graphId,
        activeThreadId,
        inv.forkFromCheckpointId.trim(),
      );
      if (!cp) {
        throw new Error(
          `thread_checkpoint_not_found: thread=${activeThreadId} checkpoint=${inv.forkFromCheckpointId}`,
        );
      }
      await this.archive.overwriteBlackboard(this.graphId, this.branchId, cp.blackboard, bbScopeOpts);
    }

    if (this.deps.topology.blackboard && Object.keys(this.deps.topology.blackboard).length > 0) {
      await this.archive.seedBlackboardSlots(
        this.graphId,
        this.branchId,
        this.deps.topology.blackboard,
        bbScopeOpts,
      );
    }

    if (inv.statePatch && Object.keys(inv.statePatch).length > 0) {
      for (const [key, val] of Object.entries(inv.statePatch)) {
        if (!key || key.includes("\0")) continue;
        const reducer = this.plan.blackboard?.[key]?.reducer;
        const writeOpts =
          reducer || activeThreadId
            ? { ...(reducer ? { reducer } : {}), ...(activeThreadId ? { threadId: activeThreadId } : {}) }
            : undefined;
        await this.archive.writeBlackboard(
          this.graphId,
          this.branchId,
          key,
          val,
          "__invocation__",
          writeOpts,
        );
      }
    }

    const prefabVersions: Record<string, number> = {};
    for (const node of Object.values(this.plan.nodes)) {
      if (node.prefabId === undefined) continue;
      const prefab = this.deps.prefabs.get(node.prefabId);
      if (prefab !== undefined) prefabVersions[node.prefabId] = prefab.version;
    }
    this.staleness = StalenessEngine.evaluate(this.plan, this.archive, this.graphId, this.branchId, {
      prefabVersions,
    });
    this.partial = StalenessEngine.planPartialExecution(
      this.plan,
      this.staleness,
      this.partialTargetForRun(inv.target),
      this.archive,
      this.graphId,
      this.branchId,
    );
    if (activeThreadId && this.partial.nodesReusedFromSlot.length > 0) {
      this.partial = {
        ...this.partial,
        nodesToExecute: Array.from(
          new Set([...this.partial.nodesToExecute, ...this.partial.nodesReusedFromSlot]),
        ),
        nodesReusedFromSlot: [],
      };
    }
    this.reconcileTaskCache();

    this.status = "running";
    this.emit("run_started", undefined, undefined, {
      runId: this.runId,
      graphId: this.graphId,
      branchId: this.branchId,
      target: inv.target,
      ...(inv.goal !== undefined ? { goal: inv.goal } : {}),
    });
    this.flushTaskKeyDemotions();

    // 局部重做工作区回滚（replay_from_node + rollbackWorkspace）：先真实回滚磁盘副作用。
    if (this.partial.rollbackSnapRef !== undefined && this.deps.vcs) {
      const restore = await this.deps.vcs.restoreSnapshot(
        this.archive.workspaceDir,
        this.partial.rollbackSnapRef,
        { mode: "backup_dirty_first" },
      );
      this.emit("workspace_rolled_back", undefined, undefined, {
        snapRef: this.partial.rollbackSnapRef,
        ...(restore.backupSnapRef !== undefined
          ? { backupSnapRef: restore.backupSnapRef }
          : {}),
      });
    }

    initializeNodes(this.host);

    const oneshotOnly = inv.oneshotOnly === true || this.deps.managedRun === true;
    const hasContinuousEdge = Object.values(this.plan.edges).some(
      (e) => e.enabled && e.kind === "return" && e.returnPolicy?.continuous === true,
    );
    let guard = 0;
    while (!this.cancelled) {
      const canStayAlive =
        !oneshotOnly && (hasActiveSustainedNodes(this.host) || hasContinuousEdge);
      if (!canStayAlive && guard >= this.effectiveMaxSteps) break;
      guard += 1;
      await this.awaitPauseIfNeeded();
      if (this.cancelled) break;
      const drained = await drainPendingSignals(this.host);
      if (this.cancelled) break;
      const ready = collectReady(this.host);
      if (ready.length > 0) {
        const limit = this.deps.scheduler?.limit ?? this.deps.maxConcurrent ?? 0;
        const batch = limit > 0 ? ready.slice(0, limit) : ready;
        await executeBatch(this.host, batch);
        this.publishCheckpoint();
        if (this.getCurrentStatus() === "failed" && !hasActiveSustainedNodes(this.host)) break;
        continue;
      }
      if (this.signalQueue.length > 0 && drained > 0) continue;
      const sustainedActive = hasActiveSustainedNodes(this.host);
      if ((!oneshotOnly && sustainedActive) || this.cooldownTimers.size > 0) {
        if (!oneshotOnly && sustainedActive) {
          this.emit("run_sustained_idle", undefined, undefined, {
            activeServices: listSustainedUids(this.host),
          });
        }
        await this.waitForNextSignal();
        continue;
      }
      break;
    }

    this.clearCooldownTimers();
    await stopCompanionSustainedServices(
      this.host,
      this.cancelled ? (this.cancelReason ?? "cancelled") : "run_completed",
    );
    finalizeUndemanded(this.host);
    const outcome = resolveFinalOutcome(this.host);
    const finalStatus = outcome.status;
    this.status = finalStatus;
    const exhaustion = this.runBudget?.exhausted();
    const budgetOutcome = exhaustion
      ? {
          ...exhaustion,
          action: (finalStatus === "completed" ? "wrapped_up" : "failed") as "wrapped_up" | "failed",
        }
      : undefined;
    if (budgetOutcome) {
      // 先前的 "stopped" 事件只表示已熔断；终态再写一条带最终处置（收束成功/失败）的事件。
      this.budgetEventEmitted = false;
      this.emitBudgetExhausted(budgetOutcome.action, exhaustion!);
    }
    const finalReason: RunFinalReason =
      budgetOutcome?.action === "failed" && outcome.finalReason === "node_failed"
        ? "budget_exceeded"
        : outcome.finalReason;
    let focusBlock:
      | {
          focusNodeUid: string;
          reason: "upstream_pruned_by_partial_plan";
          missingUpstreams: string[];
          missingEdges: Array<{ id: string; from: string; fromPort?: string; to: string; toPort?: string; kind: string }>;
          message: string;
        }
      | undefined;
    if (
      finalReason === "blocked_no_sink_output" &&
      (this.partial.target.mode === "replay_from_node" || this.partial.target.mode === "run_single_node")
    ) {
      const focusNodeUid = this.partial.target.nodeUid;
      const focusRt = this.host.nodes.get(focusNodeUid);
      if (focusRt && (focusRt.status === "skipped" || focusRt.status === "pruned")) {
        const missingEdges = focusRt.plan.barrierIncoming
          .map((eid) => this.plan.edges[eid])
          .filter((edge): edge is NonNullable<typeof edge> => {
            if (!edge) return false;
            const srcStatus = this.host.nodes.get(edge.from)?.status;
            return srcStatus === "pruned" || srcStatus === "skipped";
          })
          .map((edge) => ({
            id: edge.id,
            from: edge.from,
            ...(edge.fromPort ? { fromPort: edge.fromPort } : {}),
            to: edge.to,
            ...(edge.toPort ? { toPort: edge.toPort } : {}),
            kind: edge.kind,
          }));
        const missingUpstreams = [...new Set(missingEdges.map((e) => e.from))];
        if (missingUpstreams.length > 0) {
          const edgeDesc = missingEdges
            .map((e) => `${e.from}${e.fromPort ? `.${e.fromPort}` : ""} → ${e.to}${e.toPort ? `.${e.toPort}` : ""}`)
            .join("、");
          focusBlock = {
            focusNodeUid,
            reason: "upstream_pruned_by_partial_plan",
            missingUpstreams,
            missingEdges,
            message: `节点 "${focusNodeUid}" 的输入依赖上游 ${edgeDesc}（无可用新鲜缓存，且聚焦试跑不会执行上游节点），导致 "${focusNodeUid}" 及下游被跳过。请改用独立触发源、先运行上游产生缓存，或去掉 focusNodeUid 整体运行。`,
          };
        }
      }
    }
    this.clearRunBudgetBackstop();
    this.emit("run_ended", undefined, undefined, {
      status: finalStatus,
      finalReason,
      demandedSinks: outcome.demandedSinks,
      completedSinks: outcome.completedSinks,
      runId: this.runId,
      ...(focusBlock ? { detail: focusBlock.message, focusBlock } : {}),
      ...(budgetOutcome ? { budgetExhausted: budgetOutcome } : {}),
    });
    // W30：按 threadId 落盘会话隔离黑板检查点（支持后续多轮续聊与 Time-Travel Fork）。
    if (activeThreadId) {
      const finalBB = this.archive.readBlackboard(this.graphId, this.branchId, { threadId: activeThreadId });
      const savedCp = await this.archive.saveThreadBlackboard(this.graphId, activeThreadId, finalBB, {
        checkpointId: this.runId,
        runId: this.runId,
        createdAt: this.now(),
        ...(inv.forkFromCheckpointId?.trim() ? { parentCheckpointId: inv.forkFromCheckpointId.trim() } : {}),
      });
      this.emit("thread_checkpoint_saved", undefined, undefined, {
        threadId: activeThreadId,
        checkpointId: savedCp.checkpointId ?? this.runId,
        runId: this.runId,
      });
    }

    // W20-2：终态检查点与 run_ended 同步，避免 state.json 停在 running。
    this.publishCheckpoint();

    for (const executor of this.executors.values()) {
      try {
        executor.dispose();
      } catch {
        /* dispose 失败不掩盖运行结果 */
      }
    }
    this.executors.clear();

    return {
      graphId: this.plan.graphId,
      status: finalStatus,
      finalReason,
      demandedSinks: outcome.demandedSinks,
      completedSinks: outcome.completedSinks,
      events: this.events.slice(),
      outputs: { ...this.outputs },
      loops: Object.fromEntries([...this.nodes].map(([uid, rt]) => [uid, rt.rejectCount])),
      runId: this.runId,
      branchId: this.branchId,
      nodeStatuses: this.getNodeStatuses(),
      partialPlan: this.partial,
      staleness: this.staleness,
      ...(budgetOutcome ? { budgetExhausted: budgetOutcome } : {}),
    };
  }

  // ── 初始化 ──────────────────────────────────────────────


  private async guardedExecute(rt: NodeRT): Promise<void> {
    if (rt.status !== "idle") return;
    if (this.deps.scheduler && !this.deps.scheduler.tryAcquire(rt.plan.uid)) return;
    try {
      await executeNode(this.host, rt);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // 快照失败不等于 Agent 执行器抛错：单独归类，UI 可展示“运行前备份失败（路径/code）”。
      if (err instanceof SnapshotCaptureError) {
        this.markFailed(rt, "snapshot_failed", message);
      } else {
        this.markFailed(rt, "executor_threw", message);
      }
    } finally {
      this.deps.scheduler?.release(rt.plan.uid);
    }
  }

  private async getExecutor(rt: NodeRT): Promise<NodeExecutorV2> {
    const uid = rt.plan.uid;
    const existing = this.executors.get(uid);
    if (existing) return existing;
    const ctx: ExecutorCreateContextV2 = {
      workspaceDir: this.archive.workspaceDir,
      graphId: this.graphId,
      runId: this.runId,
      branchId: this.branchId,
      ...(this.deps.managedRun ? { managedRun: true } : {}),
      sessionDir: undefined,
      ...(this.deps.vcs !== undefined ? { vcs: this.deps.vcs } : {}),
      ...(this.deps.supervisor !== undefined ? { supervisor: this.deps.supervisor } : {}),
    };
    const factory = this.budgetedExecutors ?? this.deps.executors;
    const executor = await factory.create(rt.plan, ctx);
    this.executors.set(uid, executor);
    return executor;
  }

  /** 释放并移除指定节点的内存执行器实例（用于 node.reset_session 防止残留旧会话）。 */
  resetNodeExecutor(nodeUid: string): void {
    const existing = this.executors.get(nodeUid);
    if (!existing) return;
    try {
      existing.dispose();
    } catch {
      /* 忽略 */
    }
    this.executors.delete(nodeUid);
  }


  private markFailed(rt: NodeRT, code: string, detail: string): void {
    rt.status = "failed";
    this.emit("node_failed", rt.plan.uid, undefined, { code, error: redactErrorSecrets(detail) });
    propagateDeadImpl(this.host, rt);
  }

  // ── 预算熔断 ────────────────────────────────────────────

  private async checkBudget(): Promise<void> {
    const budget = this.budget;
    if (!budget) return;
    const usdLimit =
      budget.maxUsd !== undefined ? budget.maxUsd + this.extraBudgetUsd : undefined;
    const tokenLimit =
      budget.maxTotalTokens !== undefined ? budget.maxTotalTokens + this.extraTotalTokens : undefined;
    const durationLimitMs =
      budget.maxDurationMs !== undefined ? budget.maxDurationMs + this.extraDurationMs : undefined;
    const elapsedMs = this.currentActiveElapsedMs();
    const exceededUsd = usdLimit !== undefined && this.totalUsd > usdLimit;
    const exceededTokens = tokenLimit !== undefined && this.totalTokens > tokenLimit;
    const exceededDuration =
      durationLimitMs !== undefined && elapsedMs > durationLimitMs;
    if (!exceededUsd && !exceededTokens && !exceededDuration) return;

    if (this.budgetWait) {
      await this.budgetWait;
      return;
    }
    const reason: "maxUsd" | "maxTotalTokens" | "maxDurationMs" = exceededUsd
      ? "maxUsd"
      : exceededTokens
        ? "maxTotalTokens"
        : "maxDurationMs";
    this.pauseActiveTimer();
    this.lastBudgetWaitReason = reason;
    this.status = "waiting";
    this.emit("budget_exceeded", undefined, undefined, {
      reason,
      totalUsd: this.totalUsd,
      limitUsd: usdLimit,
      totalTokens: this.totalTokens,
      limitTokens: tokenLimit,
      elapsedMs,
      ...(durationLimitMs !== undefined ? { limitDurationMs: durationLimitMs } : {}),
    });
    // W21-2：进入等待前强制落盘原子检查点，确保崩溃/重启后可无损恢复。
    this.publishCheckpoint("waiting");
    // 若 onEvent / onCheckpoint 同步触发了 cancel() 或 resumeFromWait()，不得再挂起等待。
    if (this.cancelled || (this.status as string) === "running") return;
    this.budgetWait = this.waitForWake();
    await this.budgetWait;
    this.budgetWait = undefined;
    if (!this.cancelled) {
      this.status = "running";
      this.resumeActiveTimer();
    }
  }

  private waitForWake(): Promise<void> {
    if (this.cancelled) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private async withMergeLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.mergeChain;
    let release!: () => void;
    this.mergeChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async awaitPauseIfNeeded(): Promise<void> {
    if (!this.pauseRequested || this.cancelled) return;
    // W20-2（B 回审 #1）：RPC pause 的权威状态是 paused；waiting 只留给 Gate/预算。
    this.status = "paused";
    this.emit("run_paused", undefined, undefined, {
      ...(this.pauseReason !== undefined ? { reason: this.pauseReason } : {}),
    });
    this.publishCheckpoint();
    while (this.pauseRequested && !this.cancelled) {
      await this.waitForWake();
    }
    if (!this.cancelled) this.status = "running";
  }

  private publishCheckpoint(overrideStatus?: RuntimeStateSnapshot["status"]): void {
    if (!this.deps.onCheckpoint) return;
    this.deps.onCheckpoint(
      buildCheckpointSnapshot({
        nodes: this.nodes,
        status: overrideStatus ?? (this.status as RuntimeStateSnapshot["status"]),
        outputs: this.outputs,
        totalUsd: this.totalUsd,
        totalTokens: this.totalTokens,
        extraBudgetUsd: this.extraBudgetUsd,
        runStartedAt: this.runStartedAt,
        elapsedMs: this.currentActiveElapsedMs(),
        extraDurationMs: this.extraDurationMs,
        extraTotalTokens: this.extraTotalTokens,
        partial: this.partial,
        returnCounts: this.returnCounts,
      }),
    );
  }


  private latestEntry(uid: string): SlotEntryRecord | undefined {
    const slot = this.archive.getSlotMeta(this.graphId, this.branchId, uid);
    if (slot.latestEntry === undefined) return undefined;
    return this.archive.getEntry(this.graphId, this.branchId, uid, slot.latestEntry);
  }

  // ── 任务缓存键（A15：逻辑已拆至 ./v2/task-cache.ts） ────

  // The cache key and the executor must see the exact same cabinet revisions.
  private readonly mountedMaterials = new Map<string, NonNullable<NodeRequestV2["taskMaterials"]>>();

  private taskCacheContext(): TaskCacheContext {
    return {
      plan: this.plan,
      partial: this.partial,
      staleness: this.staleness,
      deps: this.deps,
      runGoal: this.runGoal,
      triggerContext: this.triggerContext,
      mountedMaterials: this.mountedMaterials,
      latestEntry: (uid) => this.latestEntry(uid),
    };
  }

  private taskMaterialsFor(uid: string) {
    return resolveTaskMaterialsForNode(this.taskCacheContext(), uid);
  }

  private taskKeyField(uid: string): { taskKey?: string; temporaryBaseHash?: string } {
    return buildTaskKeyField(this.taskCacheContext(), uid);
  }

  // 点名运行时，上游是其他步骤交付的输入。不能用本步骤的目标重跑或重新署名。
  private isManagedInput(uid: string): boolean {
    const target = this.partial.target;
    return !!this.deps.managedRun && target.mode === "run_single_node" && uid !== target.nodeUid;
  }

  private reconcileTaskCache(): void {
    reconcileTaskCacheEntries(this.taskCacheContext(), this.taskKeyDemotions);
  }

  private flushTaskKeyDemotions(): void {
    for (const uid of this.taskKeyDemotions) {
      this.emit("node_cache_miss", uid, undefined, { reason: "task_input_changed" });
    }
    this.taskKeyDemotions.clear();
  }

  // ── 事件 ────────────────────────────────────────────────

  private emit(
    type: string,
    nodeId?: string,
    edgeId?: string,
    data?: Record<string, unknown>,
  ): void {
    const safeData = redactRuntimeEventData(type, data);
    const event: RuntimeEvent = {
      seq: ++this.seq,
      type,
      timestamp: this.now(),
      ...(nodeId !== undefined ? { nodeId } : {}),
      ...(edgeId !== undefined ? { edgeId } : {}),
      ...(safeData !== undefined ? { data: safeData } : {}),
    };
    this.events.push(event);
    if (this.events.length > 2000) this.events.splice(0, this.events.length - 2000);
    this.deps.onEvent?.(event);
  }

  // ── Debug in Editor ─────────────────────────────────────

  private async runIsolatedSubTopology(req: {
    topology: import("@calcite/contract").GraphTopologyDef;
    branchId: string;
    runId: string;
    goalText: string;
  }): Promise<RuntimeReportV2> {
    const remainingUsd =
      this.budget?.maxUsd !== undefined
        ? Math.max(0, this.budget.maxUsd + this.extraBudgetUsd - this.totalUsd)
        : undefined;
    const subRuntime = new MessageFlowRuntimeV2({
      topology: req.topology,
      prefabs: this.deps.prefabs,
      archive: this.archive,
      executors: this.budgetedExecutors ?? this.deps.executors,
      ...(this.deps.vcs ? { vcs: this.deps.vcs } : {}),
      ...(this.deps.artifacts ? { artifacts: this.deps.artifacts } : {}),
      ...(this.deps.supervisor ? { supervisor: this.deps.supervisor } : {}),
      ...(this.deps.attentionEvaluator ? { attentionEvaluator: this.deps.attentionEvaluator } : {}),
      acceptance: this.acceptance,
      assurance: this.assurance,
      now: this.now,
      runId: req.runId,
      ...(this.deps.resolveMountUri ? { resolveMountUri: this.deps.resolveMountUri } : {}),
      ...(this.deps.artifactExportRootDir ? { artifactExportRootDir: this.deps.artifactExportRootDir } : {}),
    });
    const onAbort = (): void => {
      void subRuntime.cancel("parent_parallel_map_aborted");
    };
    this.abort.signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await subRuntime.run({
        graphId: req.topology.id,
        branchId: req.branchId,
        target: { mode: "full" },
        goal: { text: req.goalText, source: "user_supplied" },
        ...(remainingUsd !== undefined ? { budget: { maxUsd: remainingUsd } } : {}),
      });
    } finally {
      this.abort.signal.removeEventListener("abort", onAbort);
    }
  }

  static async seedDebugBranchFromRun(deps: SeedDebugBranchDeps): Promise<{
    branch: ExecutionBranch;
    pinnedNodeUids: string[];
  }> {
    return seedDebugBranchFromRun(deps);
  }
}