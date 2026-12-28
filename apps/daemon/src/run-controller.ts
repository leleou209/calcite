/**
 * DaemonRunController —— 把无状态 RPC 映射到有状态活跃运行（已拆解至 `./modules/runs/*`）。
 *
 * 严格遵循 AG-05：本文件与 `./modules/runs/*` 对 `governance/` 零导入；
 * 所有受管运行守卫、幂等 runId、计划权限校验与预算配置均经 `@calcite/contract` 消费。
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  type ClearOptions,
  type ClearReport,
  type ExecutionPlanV2,
  type PartialExecPlan,
  type PartialExecTarget,
  type SlotEntryRecord,
  type StaleState,
} from "@calcite/archive";
import { RunViewProjector, ToolTraceLogger, type RunViewProjection, type ToolTraceLine } from "@calcite/audit";
import {
  GraphConflictError,
  GraphValidationError,
  ResourceNotFoundError,
  assertSafeId,
  parseWorkerTuning,
  redactErrorSecrets,
  type BranchDiffReport,
  type Governance as G,
  type GraphDiagnostic,
  type GraphLayoutDef,
  type GraphOp,
  type GraphTopologyDef,
  type NodeConfig,
  type NodePrefabDef,
  type OverrideDiff,
  type PrefabImpactItem,
  type RunStatus,
  type RuntimeEvent,
  type SlotPinPayload,
  type ToolTraceRecord,
  type WorkspaceCatalogEntry,
} from "@calcite/contract";
import {
  compileGraphV2,
  diagnoseGraphV2,
  getChamberAtPath,
  isChamberNode,
  isWiringNodeInstance,
  updateChamberAtPath,
  wrapSelectionIntoChamber,
  type ChamberOuterPortInput,
} from "@calcite/graph";
import type { CalciteModelService, DiscoverRemoteModelsInput, SubgraphInvokeRequest, SubgraphInvokeResult } from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { createWorkspaceVcs } from "@calcite/vcs";
import {
  RpcInvalidArgumentError,
  RpcNotConfiguredError,
  type ExportGraphOptions,
  type ImportGraphInput,
} from "@calcite/rpc";
import { seedDebugBranchFromRun } from "@calcite/runtime";
import { EventLog, RunMetaStore, RunStore } from "@calcite/store";
import type { GateRequest as StoredGateRequest } from "@calcite/supervision";
import * as graphArchiveOps from "./modules/runs/graph-archive-ops.ts";
import {
  BlackboardWriteError,
  actionRunId,
  answerGate as answerGateImpl,
  allGraphTopologies as allGraphTopologiesImpl,
  cleanupPendingGatesForRun as cleanupPendingGatesForRunImpl,
  cloneGraph as cloneGraphImpl,
  collectRunToolTraces as collectRunToolTracesImpl,
  createGraph as createGraphImpl,
  deleteGraph as deleteGraphImpl,
  executeChamber as executeChamberImpl,
  executeSubgraph as executeSubgraphImpl,
  exportGraph as exportGraphImpl,
  finalizeRun as finalizeRunImpl,
  firstFailedNode as firstFailedNodeImpl,
  forwardToolTraceToParents as forwardToolTraceToParentsImpl,
  getSlotsBatch as getSlotsBatchImpl,
  importGraph as importGraphImpl,
  listRunOutputs as listRunOutputsImpl,
  loadLatestRunTopologyForGraph as loadLatestRunTopologyForGraphImpl,
  loadRunTopology,
  lookupRun,
  managedReadCapacity as managedReadCapacityImpl,
  pendingGates as pendingGatesImpl,
  prefabApplyFromInstance as prefabApplyFromInstanceImpl,
  prefabSave as prefabSaveImpl,
  prefabSaveFromInstance as prefabSaveFromInstanceImpl,
  probeInstance as probeInstanceImpl,
  projectRunView,
  reconcileOnBoot as reconcileOnBootImpl,
  resolveFields as resolveFieldsImpl,
  resumeRun as resumeRunImpl,
  runList as runListImpl,
  runMetrics as runMetricsImpl,
  sanitizeRuntimeEventSecrets,
  startChamberTest as startChamberTestImpl,
  startInternal as startInternalImpl,
  systemGc as systemGcImpl,
  updateRunIndex as updateRunIndexImpl,
  type ActiveRun,
  type DaemonRunControllerDeps,
  type GateWaiter,
  type ManagedGuard,
  type RunControllerHost,
  type RunOutputSummaryItem,
  type RunOutputsSummaryResult,
  type RunSummaryItem,
} from "./modules/runs/index.ts";

export type { DaemonRunControllerDeps, RunOutputSummaryItem, RunOutputsSummaryResult };

let runCounter = 0;

export class DaemonRunController {
  private readonly d: DaemonRunControllerDeps;
  private readonly now: () => number;
  private readonly projector = new RunViewProjector();
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly gateWaiters = new Map<string, GateWaiter>();
  private readonly runIndex = new Map<string, { graphId: string; summary: RunSummaryItem }>();
  private runIndexLoaded = false;
  private readonly graphSeqs = new Map<string, number>();
  private readonly managedReadSlots = new Map<string, { active: number; waiters: Array<() => void> }>();
  private readonly managedWriteSlots = new Map<string, { active: number; queued: number }>();
  private readonly runLifecycleListeners = new Set<
    (info: { runId: string; graphId: string; status: RunStatus; error?: string }) => void
  >();

  private readonly host: RunControllerHost = (() => {
    const self = this;
    return {
      get d() { return self.d; },
      get now() { return self.now; },
      get projector() { return self.projector; },
      get activeRuns() { return self.activeRuns; },
      get gateWaiters() { return self.gateWaiters; },
      get runIndex() { return self.runIndex; },
      get runIndexLoaded() { return self.runIndexLoaded; },
      set runIndexLoaded(v) { self.runIndexLoaded = v; },
      get graphSeqs() { return self.graphSeqs; },
      get managedReadSlots() { return self.managedReadSlots; },
      get managedWriteSlots() { return self.managedWriteSlots; },
      get runLifecycleListeners() { return self.runLifecycleListeners; },
      nextRunId: () => `run-${self.now()}-${++runCounter}`,
      nextGraphSeq: (graphId) => self.nextGraphSeq(graphId),
      notifyRunLifecycle: (info) => self.notifyRunLifecycle(info),
      activeBranch: (graphId) => self.activeBranch(graphId),
      requireTopology: (graphId) => self.requireTopology(graphId),
      requireRun: (runId) => self.requireRun(runId),
      runDir: (graphId, runId) => self.runDir(graphId, runId),
      findRun: (runId) => self.findRun(runId),
      isChamberArchiveGraph: (graphId) => self.isChamberArchiveGraph(graphId),
      acceptanceOf: (nodeUid, topo) => self.acceptanceOf(nodeUid, topo),
      runtimeExportOptions: (assetGraphId) => self.runtimeExportOptions(assetGraphId),
      handleRuntimeEvent: (runId, runStore, metaStore, ev) => self.handleRuntimeEvent(runId, runStore, metaStore, ev),
      appendToolTrace: (tools, runId, trace, extra) => self.appendToolTrace(tools, runId, trace, extra),
      emitRunEvent: (runStore, runId, ev) => self.emitRunEvent(runStore, runId, ev),
      eventsAfter: (runId, afterSeq) => self.eventsAfter(runId, afterSeq),
      resumeRun: (runId, grantExtraBudgetUsd) => self.resumeRun(runId, grantExtraBudgetUsd),
      refreshVcs: () => self.refreshVcs(),
      loadLatestRunTopologyForGraph: (graphId) => loadLatestRunTopologyForGraphImpl(self.host, graphId),
      startChamberTest: (graphId, branchId, rootTopology, input) => startChamberTestImpl(self.host, graphId, branchId, rootTopology, input),
    };
  })();

  subscribeRunLifecycle(
    listener: (info: { runId: string; graphId: string; status: RunStatus; error?: string }) => void,
  ): () => void {
    this.runLifecycleListeners.add(listener);
    return () => {
      this.runLifecycleListeners.delete(listener);
    };
  }

  private notifyRunLifecycle(info: { runId: string; graphId: string; status: RunStatus; error?: string }): void {
    for (const fn of this.runLifecycleListeners) {
      try {
        fn(info);
      } catch (err) {
        console.debug("[run-controller] runLifecycle listener failed:", err);
      }
    }
  }


  managedReadCapacity(graphId: string, branchId: string, parallelism: number) {
    return managedReadCapacityImpl(this.host, graphId, branchId, parallelism);
  }

  private nextGraphSeq(graphId: string): number {
    const next = (this.graphSeqs.get(graphId) ?? 0) + 1;
    this.graphSeqs.set(graphId, next);
    return next;
  }

  constructor(deps: DaemonRunControllerDeps) {
    this.d = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  // ═══════════════════════════════════════════════════
  // run 域
  // ═══════════════════════════════════════════════════
  async start(input: Record<string, unknown>): Promise<{
    runId: string;
    chamberGraphId?: string;
    outputPinSinkUids?: Record<string, string>;
  }> {
    return this.startInternal(input);
  }

  /** 受管 run_single_node 显式关闭自动回滚，避免同节点后续步骤抹除先前步骤工作区产物。 */

  managedRuns(guard: ManagedGuard): G.ManagedRunPort {
    return {
      startManaged: async raw => {
        const req = structuredClone(raw);
        const { runId } = await this.startInternal({
          graphId: req.rootGraphId, branchId: req.branchId, target: req.target,
        }, { req, guard });
        return { runId, snapshotHash: req.expected.hash };
      },
      findByAction: async (domain, key) => {
        const id = actionRunId(domain, key);
        return lookupRun(this.runDir(domain.rootGraphId, id), domain, key, this.activeRuns.has(id));
      },
    };
  }


  private async startInternal(input: Record<string, unknown>, managed?: { req: G.ManagedRun; guard: ManagedGuard }) {
    return startInternalImpl(this.host, input, managed);
  }

  private async startChamberTest(
    graphId: string,
    branchId: string,
    rootTopology: GraphTopologyDef,
    input: Record<string, unknown>,
  ) {
    return startChamberTestImpl(this.host, graphId, branchId, rootTopology, input);
  }

  async pause(runId: string): Promise<{ ok: true }> {
    const entry = this.requireRun(runId);
    await entry.runtime.pause("rpc_pause");
    entry.status = "paused";
    entry.metaStore.updateStatus("paused");
    updateRunIndexImpl(this.host, runId, { status: "paused", updatedAt: this.now() });
    return { ok: true };
  }

  async resume(runId: string, grantExtraBudgetUsd?: number): Promise<{ ok: true }> {
    await this.resumeRun(runId, grantExtraBudgetUsd);
    return { ok: true };
  }

  async cancel(runId: string): Promise<{ ok: true }> {
    const entry = this.requireRun(runId);
    await entry.runtime.cancel("rpc_cancel");
    cleanupPendingGatesForRunImpl(this.host, runId);
    entry.status = "cancelled";
    const endedAt = entry.metaStore.readMeta()?.endedAt ?? this.now();
    entry.metaStore.updateStatus("cancelled", endedAt, { finalReason: "cancelled" });
    updateRunIndexImpl(this.host, runId, { status: "cancelled", updatedAt: this.now(), endedAt });
    return { ok: true };
  }

  /** W29：优雅停止含常驻服务的运行（终态落 completed / stopped_by_user，并等待全部常驻进程/宿主窗口清理完毕）。 */
  async stop(runId: string): Promise<{ ok: true; runId: string; stopped: true }> {
    const entry = this.requireRun(runId);
    await entry.runtime.stopPersistentRun();
    cleanupPendingGatesForRunImpl(this.host, runId);
    if (entry.promise) {
      await Promise.race([
        entry.promise.catch(() => undefined),
        new Promise<void>((resolveTimer) => setTimeout(resolveTimer, 5_000)),
      ]);
    }
    return { ok: true, runId, stopped: true };
  }

  /** W29：向运行中的图注入外部异步信号（如工作浏览器关窗、App Bridge 回调或手动触发）。 */
  emitSignal(runId: string, raw: Record<string, unknown>): { ok: true; runId: string; nodeUid: string } {
    const entry = this.requireRun(runId);
    const nodeUid = typeof raw.nodeUid === "string" ? raw.nodeUid.trim() : "";
    const kind = typeof raw.kind === "string" ? raw.kind.trim() : "";
    if (!nodeUid || !kind) {
      throw new RpcInvalidArgumentError("run.emit_signal 需要非空 nodeUid 与 kind");
    }
    const route = typeof raw.route === "string" && raw.route.trim().length > 0 ? raw.route.trim() : undefined;
    const content = typeof raw.content === "string" ? raw.content : "";
    const meta =
      raw.meta && typeof raw.meta === "object" && !Array.isArray(raw.meta)
        ? (raw.meta as Record<string, unknown>)
        : undefined;
    entry.runtime.emitExternalSignal({
      nodeUid,
      kind,
      content,
      ...(route !== undefined ? { route } : {}),
      ...(meta !== undefined ? { meta } : {}),
    });
    return { ok: true, runId, nodeUid };
  }

  /** W29：守护进程退出前按运行特征处置——存在活跃常驻服务则优雅停机回收进程树，普通运行则暂停落检查点。 */
  async prepareShutdown(runId: string): Promise<void> {
    const entry = this.activeRuns.get(runId);
    if (!entry) return;
    const statuses = entry.runtime.getNodeStatuses();
    const hasSustained = Object.values(statuses).includes("sustained");
    if (hasSustained) {
      await this.stop(runId);
      return;
    }
    await this.pause(runId);
  }


  getSlotsBatch(graphId: string, branchId?: string, nodeUids?: string[]): unknown {
    return getSlotsBatchImpl(this.host, graphId, branchId, nodeUids);
  }

  runList(): Array<Record<string, unknown>> {
    return runListImpl(this.host);
  }

  async view(runId: string, asOfSeq?: number): Promise<RunViewProjection> {
    return projectRunView(this.host, runId, asOfSeq);
  }

  events(runId: string, afterSeq = 0, limit?: number): RuntimeEvent[] {
    const found = this.findRun(runId);
    if (!found) throw new ResourceNotFoundError("run", runId);
    const all = this.eventsAfter(runId, afterSeq);
    return limit !== undefined && limit >= 0 ? all.slice(0, limit) : all;
  }

  eventsAfter(runId: string, afterSeq: number): RuntimeEvent[] {
    const active = this.activeRuns.get(runId);
    if (active) {
      if (afterSeq >= active.runStore.lastSeq()) return [];
      return EventLog.readFileAfter(join(active.dir, "events.jsonl"), afterSeq, { toleratePartialTail: true });
    }
    const found = this.findRun(runId);
    if (!found) return [];
    return EventLog.readFileAfter(join(found.dir, "events.jsonl"), afterSeq, { toleratePartialTail: true });
  }

  tools(runId: string): ToolTraceLine[] {
    const found = this.findRun(runId);
    if (!found) throw new ResourceNotFoundError("run", runId);
    return collectRunToolTracesImpl(this.host, runId);
  }

  /** 聚合本运行及所有子室/子图递归子运行的工具留痕（按 id 去重，按时间与 seq 升序）。 */

  listRunOutputs(graphId: string, runId: string, nodeUid?: string): RunOutputsSummaryResult {
    return listRunOutputsImpl(this.host, graphId, runId, nodeUid);
  }

  /** 读取指定运行中某节点最新留档的完整文本输出（App Bridge v2 与 Webhook sync_json 共用）。 */
  readLatestNodeOutput(runId: string, nodeUid: string): string | undefined {
    const found = this.findRun(runId);
    const meta = found?.metaStore.readMeta();
    if (!meta) return undefined;
    try {
      const slotMeta = this.d.archive.getSlotMeta(meta.graphId, meta.branchId, nodeUid);
      if (slotMeta.latestEntry === undefined) return undefined;
      const rec = this.d.archive.getEntry(meta.graphId, meta.branchId, nodeUid, slotMeta.latestEntry);
      return rec?.output?.content;
    } catch {
      return undefined;
    }
  }

  /** 读取指定运行所属图/分支的单个黑板键值（App Bridge v2 与 Webhook sync_json 共用）。 */
  readRunBlackboardValue(runId: string, key: string): unknown {
    const found = this.findRun(runId);
    const meta = found?.metaStore.readMeta();
    if (!meta) return undefined;
    try {
      const bb = this.d.archive.readBlackboard(meta.graphId, meta.branchId);
      return bb[key]?.value;
    } catch {
      return undefined;
    }
  }

  cost(runId: string): unknown {
    const found = this.findRun(runId);
    if (!found) throw new ResourceNotFoundError("run", runId);
    return found.metaStore.readCost();
  }

  async debugInEditor(runId: string, focusNodeUid?: string): Promise<unknown> {
    const found = this.findRun(runId);
    if (!found) throw new ResourceNotFoundError("run", runId);
    const meta = found.metaStore.readMeta();
    if (!meta) throw new ResourceNotFoundError("run", runId);
    const topology = loadRunTopology(this.host, found.dir, meta.graphId);
    if (topology === undefined) throw new ResourceNotFoundError("graph", meta.graphId);
    const plan = compileGraphV2(topology, this.d.prefabs);
    const focus = focusNodeUid ?? firstFailedNodeImpl(this.host, plan, meta.graphId, meta.branchId);
    if (focus === undefined || !plan.nodes[focus]) {
      throw new RpcInvalidArgumentError("未能定位失败节点，请显式提供 focusNodeUid");
    }
    return seedDebugBranchFromRun({
      graphId: meta.graphId,
      sourceRunId: runId,
      focusNodeUid: focus,
      archive: this.d.archive,
      topology,
      prefabs: this.d.prefabs,
      plan,
      sourceBranchId: meta.branchId,
      runCatalog: { getRunMeta: (id) => this.findRun(id)?.metaStore.readMeta() },
    });
  }

  listActiveRunIds(): string[] {
    return [...this.activeRuns.keys()];
  }

  /** Observe the existing run without acquiring another workspace lock. */
  async waitForManagedRun(runId: string): Promise<void> {
    if (!runId.startsWith("run-g-")) throw new Error("请指定已登记的受管运行");
    await this.activeRuns.get(runId)?.promise;
  }

  /** W6-2：是否存在活跃运行（热切换工作区前互斥校验）。 */
  hasActiveRuns(): boolean {
    return this.activeRuns.size > 0;
  }

  /**
   * 包装执行器工厂：统一拦截 `subgraph.mode === "chamber"` 室节点，
   * 交由 `SubgraphNodeExecutor` 递归回流到 `executeSubgraph`（支持任意深度室中室，零机械上限；
   * 非室节点与外部子图原样透传给底层工厂，保留外部子图深度熔断与自定义注入工厂）。
   */

  async executeSubgraph(
    parentRunId: string,
    parentBranchId: string,
    parentRemainingBudgetUsd: number | undefined,
    req: SubgraphInvokeRequest,
    depth: number,
  ): Promise<SubgraphInvokeResult> {
    return executeSubgraphImpl(this.host, parentRunId, parentBranchId, parentRemainingBudgetUsd, req, depth);
  }

  runMetrics(runId: string): unknown {
    return runMetricsImpl(this.host, runId);
  }

  pendingGates(): StoredGateRequest[] {
    return pendingGatesImpl(this.host);
  }

  async answerGate(input: Record<string, unknown>): Promise<unknown> {
    return answerGateImpl(this.host, input);
  }

  private emitRunEvent(runStore: RunStore, runId: string, ev: RuntimeEvent): RuntimeEvent {
    const safeEv = sanitizeRuntimeEventSecrets(ev);
    runStore.emit(safeEv);
    const stored: RuntimeEvent = { ...safeEv, seq: runStore.lastSeq() };
    this.d.hub.publishRunEvent(runId, stored);
    return stored;
  }

  /** W21-2/7：统一 Runtime 事件回调（权威 seq 广播 + budget_exceeded 同步 waiting 状态）。 */
  private handleRuntimeEvent(
    runId: string,
    runStore: RunStore,
    metaStore: RunMetaStore,
    ev: RuntimeEvent,
  ): void {
    this.emitRunEvent(runStore, runId, ev);
    if (ev.type === "budget_exceeded") {
      const active = this.activeRuns.get(runId);
      if (active?.managed) {
        // 受管只读运行的订单额度由治理预留/结算负责；旧价格估计额不能让它停在
        // 无人唤醒的 waiting 态。同步安排恢复，让节点收束后由宿主按实际成本结算/释放。
        queueMicrotask(() => {
          try {
            active.runtime.resumeFromWait();
          } catch (err) {
            console.debug("[run-controller] resumeFromWait on managed budget_exceeded skipped:", err);
          }
        });
        return;
      }
      if (active) active.status = "waiting";
      try {
        metaStore.updateStatus("waiting");
      } catch (err) {
        console.warn("[run-controller] updateStatus(waiting) failed:", err);
      }
      updateRunIndexImpl(this.host, runId, { status: "waiting", updatedAt: this.now() });
    }
  }

  /** W21-7：统一工具调用轨迹落盘（start / resumeRun / executeSubgraph 共用）。 */
  private appendToolTrace(
    tools: ToolTraceLogger,
    runId: string,
    trace: ToolTraceRecord,
    extra?: { subRunId?: string; parentNodeUid?: string },
  ): ToolTraceLine {
    return tools.append({
      id: trace.traceId,
      runId,
      nodeUid: trace.nodeUid,
      entry: trace.entry,
      tool: trace.toolName,
      phase: "end",
      status: trace.status,
      exitCode: trace.exitCode,
      startedAt: trace.startedAt,
      endedAt: trace.endedAt,
      durationMs: trace.durationMs,
      args: trace.args,
      result: trace.result,
      error: typeof trace.error === "string" ? redactErrorSecrets(trace.error) : trace.error,
      ...(extra?.subRunId !== undefined ? { subRunId: extra.subRunId } : {}),
      ...(extra?.parentNodeUid !== undefined ? { parentNodeUid: extra.parentNodeUid } : {}),
    });
  }

  /** 将子室/子图的工具留痕递归上抛到所有活跃父运行（支持室中室多层嵌套实时观测）。 */

  async reconcileOnBoot(): Promise<{ reconciledRuns: number; repairedSlots: number }> {
    return reconcileOnBootImpl(this.host);
  }

  async resumeRun(runId: string, grantExtraBudgetUsd?: number): Promise<{ resumed: true }> {
    return resumeRunImpl(this.host, runId, grantExtraBudgetUsd);
  }

  async systemGc(maxTrashAgeMs = 24 * 60 * 60 * 1000, dryRun = false): Promise<unknown> {
    return systemGcImpl(this.host, maxTrashAgeMs, dryRun);
  }

  private requireModelService(): CalciteModelService {
    if (!this.d.modelService) throw new RpcNotConfiguredError("model");
    return this.d.modelService;
  }
  modelListProviders(): unknown {
    return this.requireModelService().listProviders();
  }
  /** Validate model changes before a persistent edit can leave a worker unusable. */
  validateWorkerModels(graph: GraphTopologyDef, ops: readonly GraphOp[]): void {
    if (!this.d.modelService) return;
    const created = new Map<string, string>();
    for (const op of ops) {
      if (op.op === "instantiate_prefab" && op.uid) created.set(op.uid, op.prefabId);
      if (op.op !== "patch_node_overrides" || !op.patch.model) continue;
      const existing = graph.nodes[op.uid];
      const provider = op.patch.provider ?? (existing ? this.d.prefabs.resolveInstance(existing).provider :
        this.d.prefabs.get(created.get(op.uid)!)?.defaults.provider);
      const resolved = this.d.modelService.resolveModelForNode({ model: op.patch.model, provider }, "node");
      if (!resolved.ok) throw new Error(`节点 ${op.uid} 的模型不可用，${resolved.reason}。请查询该成员的可用模型后重新配置。`);
    }
  }

  async workerModels() {
    const models = await this.d.modelService?.listModels(undefined, true, true) ?? [];
    return models.map(({ providerId, id, reasoning }) => ({ provider: providerId, model: id, reasoning }));
  }

  modelListModels(providerId?: string, onlyConfigured?: boolean, onlyLoaded?: boolean): unknown {
    return this.requireModelService().listModels(providerId, onlyConfigured, onlyLoaded);
  }

  /** W6-1：远端 `/models` 发现（透传 Track A 的 CalciteModelService.discoverRemoteModels）。 */
  async modelDiscoverRemote(input: unknown): Promise<unknown> {
    return this.requireModelService().discoverRemoteModels(input as DiscoverRemoteModelsInput);
  }

  /** Artificial Analysis 排名快照（助手 / 节点选型使用）；未配置 Key 或模型服务未启用时为 null。 */
  modelRankingSnapshot(): import("@calcite/contract").ModelRankingSnapshot | null {
    return this.d.modelService?.getRankingSnapshot() ?? null;
  }

  /** W6-1：已载入模型池持久化（透传 Track A 的 CalciteModelService.setLoadedModels）。 */
  async modelSetLoadedModels(providerId: string, modelIds: string[]): Promise<unknown> {
    return this.requireModelService().setLoadedModels(providerId, modelIds);
  }
  async modelSetProviderKey(providerId: string, apiKey: string): Promise<unknown> {
    if (typeof apiKey !== "string" || apiKey.trim().length === 0 || /[\r\n\t]/.test(apiKey)) {
      throw new RpcInvalidArgumentError("apiKey 非法：不能为空或含控制字符");
    }
    return this.requireModelService().setProviderKey(providerId, apiKey);
  }
  async modelRemoveProviderKey(providerId: string): Promise<unknown> {
    return this.requireModelService().removeProviderKey(providerId);
  }
  async modelUpsertCustomProvider(input: unknown): Promise<unknown> {
    return this.requireModelService().upsertCustomProvider(input as never);
  }
  async modelDeleteCustomProvider(providerId: string): Promise<unknown> {
    return this.requireModelService().deleteCustomProvider(providerId);
  }
  async modelTestConnection(providerId: string, modelId?: string, timeoutMs?: number): Promise<unknown> {
    return this.requireModelService().testConnection(providerId, modelId, timeoutMs);
  }
  async modelSetDefaults(patch: unknown): Promise<unknown> {
    return this.requireModelService().setDefaults(patch as Partial<import("@calcite/contract").ModelDefaultsConfig>);
  }

  // ═══════════════════════════════════════════════════
  // workspace 域
  // ═══════════════════════════════════════════════════
  listGraphs(filter?: { profileTag?: string }): WorkspaceCatalogEntry[] {
    return this.d.catalog.listGraphs(filter);
  }

  createGraph(input: { graphId: string; name: string; description?: string; profileTags?: string[]; template?: string }) {
    return createGraphImpl(this.host, input);
  }

  cloneGraph(fromGraphId: string, toGraphId: string, newName: string): WorkspaceCatalogEntry {
    return cloneGraphImpl(this.host, fromGraphId, toGraphId, newName);
  }

  exportGraph(graphId: string, opts?: ExportGraphOptions): unknown {
    return exportGraphImpl(this.host, graphId, opts);
  }

  importGraph(input: ImportGraphInput) {
    return importGraphImpl(this.host, input);
  }

  deleteGraph(graphId: string): { deleted: boolean } {
    return deleteGraphImpl(this.host, graphId);
  }

  prefabList(filter: Record<string, unknown> = {}): NodePrefabDef[] {
    return this.d.prefabs.list(filter as never);
  }
  prefabGet(prefabId: string): NodePrefabDef {
    const def = this.d.prefabs.get(prefabId);
    if (!def) throw new ResourceNotFoundError("prefab", prefabId);
    return def;
  }

  prefabSave(prefab: unknown): NodePrefabDef {
    return prefabSaveImpl(this.host, prefab);
  }

  prefabDiffInstance(prefabId: string, overrides: Record<string, unknown>): OverrideDiff[] {
    return this.d.prefabs.diffOverrides(probeInstanceImpl(this.host, prefabId, overrides));
  }
  prefabPreviewApply(prefabId: string, overrides: Record<string, unknown>, fields?: string[]): PrefabImpactItem[] {
    return this.d.prefabs.previewApplyImpact(
      probeInstanceImpl(this.host, prefabId, overrides),
      resolveFieldsImpl(fields, overrides),
      allGraphTopologiesImpl(this.host),
    );
  }

  async prefabApplyFromInstance(
    prefabId: string,
    overrides: Record<string, unknown>,
    fields?: string[],
    opts: { graphId?: string; nodeUid?: string; baseVersion?: number } = {},
  ): Promise<unknown> {
    return prefabApplyFromInstanceImpl(this.host, prefabId, overrides, fields, opts);
  }

  prefabRevertInstance(prefabId: string, overrides: Record<string, unknown>): unknown {
    return this.d.prefabs.revertOverrides(probeInstanceImpl(this.host, prefabId, overrides));
  }

  prefabSaveFromInstance(
    prefabId: string,
    overrides: Record<string, unknown>,
    opts: { newPrefabId?: string; name?: string; description?: string; asVariant?: boolean } = {},
  ): NodePrefabDef {
    return prefabSaveFromInstanceImpl(this.host, prefabId, overrides, opts);
  }

  graphLoad(graphId: string, version?: number) {
    return graphArchiveOps.graphLoad(this.host, graphId, version);
  }
  graphVersions(graphId: string): unknown {
    return graphArchiveOps.graphVersions(this.host, graphId);
  }
  graphValidate(graph: unknown): { ok: boolean; diagnostics: GraphDiagnostic[] } {
    return graphArchiveOps.graphValidate(this.host, graph);
  }
  async graphApply(input: {
    graphId: string;
    baseVersion: number;
    idempotencyKey: string;
    ops: unknown[];
    message?: string;
    mode?: "version" | "minor";
    commitMode?: "draft" | "snapshot";
    expectedMinorSeq?: number;
    expectedHash?: string;
  }): Promise<unknown> {
    return graphArchiveOps.graphApply(this.host, input);
  }
  async graphSnapshot(input: { graphId: string; message?: string; idempotencyKey?: string }): Promise<unknown> {
    return graphArchiveOps.graphSnapshot(this.host, input);
  }
  async graphRestoreVersion(input: {
    graphId: string;
    baseVersion: number;
    targetVersion: number;
    idempotencyKey: string;
    message?: string;
  }): Promise<unknown> {
    return graphArchiveOps.graphRestoreVersion(this.host, input);
  }
  graphSaveLayout(graphId: string, layout: unknown): { ok: true } {
    return graphArchiveOps.graphSaveLayout(this.host, graphId, layout);
  }
  graphLoadLayout(graphId: string): GraphLayoutDef | null {
    return graphArchiveOps.graphLoadLayout(this.host, graphId);
  }
  async editChamberDraft(graphId: string, chamberPath: string[], ops: GraphOp[]) {
    return graphArchiveOps.editChamberDraft(this.host, graphId, chamberPath, ops);
  }
  async wrapIntoChamberDraft(
    graphId: string,
    input: { nodeUids: string[]; chamberUid: string; chamberLabel?: string },
  ) {
    return graphArchiveOps.wrapIntoChamberDraft(this.host, graphId, input);
  }
  blackboardRead(graphId: string, branchId?: string): unknown {
    return graphArchiveOps.blackboardRead(this.host, graphId, branchId);
  }
  async blackboardWrite(graphId: string, key: string, value: unknown, branchId?: string, expectedVersion?: number) {
    return graphArchiveOps.blackboardWrite(this.host, graphId, key, value, branchId, expectedVersion);
  }
  archiveStaleness(graphId: string, branchId?: string): Record<string, StaleState> {
    return graphArchiveOps.archiveStaleness(this.host, graphId, branchId);
  }
  archivePlanPartial(graphId: string, target: unknown, branchId?: string): PartialExecPlan & { savedUsdEstimate: number } {
    return graphArchiveOps.archivePlanPartial(this.host, graphId, target, branchId);
  }
  archiveGetSlot(graphId: string, nodeUid: string, _entry?: number, branchId?: string): unknown {
    return graphArchiveOps.archiveGetSlot(this.host, graphId, nodeUid, _entry, branchId);
  }
  archiveGetEntry(graphId: string, nodeUid: string, entry?: number, branchId?: string): unknown {
    return graphArchiveOps.archiveGetEntry(this.host, graphId, nodeUid, entry, branchId);
  }
  private runtimeExportOptions(assetGraphId?: string) {
    return graphArchiveOps.runtimeExportOptions(this.host, assetGraphId);
  }
  archiveListEntries(graphId: string, nodeUid: string, branchId?: string): SlotEntryRecord[] {
    return graphArchiveOps.archiveListEntries(this.host, graphId, nodeUid, branchId);
  }
  archivePin(graphId: string, nodeUid: string, payload: unknown, note?: string, sourceEntry?: number, branchId?: string) {
    return graphArchiveOps.archivePin(this.host, graphId, nodeUid, payload, note, sourceEntry, branchId);
  }
  archiveUnpin(graphId: string, nodeUid: string, branchId?: string): unknown {
    return graphArchiveOps.archiveUnpin(this.host, graphId, nodeUid, branchId);
  }
  async archiveClearNodes(graphId: string, nodeUids: string[], options?: unknown, branchId?: string): Promise<ClearReport> {
    return graphArchiveOps.archiveClearNodes(this.host, graphId, nodeUids, options, branchId);
  }
  async archiveClearAll(graphId: string, branchId?: string): Promise<ClearReport> {
    return graphArchiveOps.archiveClearAll(this.host, graphId, branchId);
  }
  async resetNodeSession(graphId: string, nodeUid: string, branchId?: string) {
    return graphArchiveOps.resetNodeSession(this.host, graphId, nodeUid, branchId);
  }
  branchList(graphId: string): unknown {
    return graphArchiveOps.branchList(this.host, graphId);
  }
  branchFork(graphId: string, fromBranchId: string, atNodeUid: string, name?: string): unknown {
    return graphArchiveOps.branchFork(this.host, graphId, fromBranchId, atNodeUid, name);
  }
  branchSwitch(graphId: string, branchId: string): { ok: true } {
    return graphArchiveOps.branchSwitch(this.host, graphId, branchId);
  }
  branchDiff(graphId: string, branchA: string, branchB: string): Promise<BranchDiffReport> {
    return graphArchiveOps.branchDiff(this.host, graphId, branchA, branchB);
  }
  async branchPromote(graphId: string, branchId: string, applyWorkspaceSnap?: boolean) {
    return graphArchiveOps.branchPromote(this.host, graphId, branchId, applyWorkspaceSnap);
  }
  vcsDiffSnapshots(snapRefA: string, snapRefB: string, path?: string): Promise<unknown> {
    return graphArchiveOps.vcsDiffSnapshots(this.host, snapRefA, snapRefB, path);
  }
  vcsRestoreSnapshot(snapRef: string): Promise<unknown> {
    return graphArchiveOps.vcsRestoreSnapshot(this.host, snapRef);
  }

  async refreshVcs(): Promise<void> {
    if (this.d.vcs.kind === "git") return;
    const probed = await createWorkspaceVcs(this.d.workspaceDir);
    if (probed.kind === "git") this.d.vcs = probed;
  }

  currentVcsKind(): "git" | "copy_fallback" {
    return this.d.vcs.kind;
  }

  /** W21-7：历史运行优先读取运行快照 graph.snap.json，缺失才回退活图。 */

  private acceptanceOf(nodeUid: string, topology: GraphTopologyDef): string[] | undefined {
    const instance = topology.nodes[nodeUid];
    if (!instance) return undefined;
    return this.d.prefabs.resolveInstance(instance).outputContract?.acceptance;
  }

  private isChamberArchiveGraph(graphId: string): boolean {
    if (graphId.includes("__ch_")) return true;
    const base = join(this.d.workspaceDir, ".calcite", "graphs", graphId);
    return existsSync(join(base, "archive")) || existsSync(join(base, "runs"));
  }


  private activeBranch(graphId: string): string {
    return this.d.archive.listBranches(graphId).activeBranchId;
  }

  private requireTopology(graphId: string): GraphTopologyDef {
    const top = this.d.packageStore.loadTopology(graphId);
    if (!top) throw new ResourceNotFoundError("graph", graphId);
    return top;
  }

  private requireRun(runId: string): ActiveRun {
    const entry = this.activeRuns.get(runId);
    if (!entry) throw new ResourceNotFoundError("run", runId);
    return entry;
  }

  private runDir(graphId: string, runId: string): string {
    return join(this.d.workspaceDir, ".calcite", "graphs", graphId, "runs", runId);
  }

  private makeLazyRunHandle(
    graphId: string,
    dir: string,
    runId: string,
    existingMetaStore?: RunMetaStore,
    existingTools?: ToolTraceLogger,
  ): { graphId: string; dir: string; metaStore: RunMetaStore; tools: ToolTraceLogger } {
    const metaStore = existingMetaStore ?? new RunMetaStore(dir);
    let cachedTools = existingTools;
    return {
      graphId,
      dir,
      metaStore,
      get tools(): ToolTraceLogger {
        if (!cachedTools) {
          cachedTools = new ToolTraceLogger(dir, { runId });
        }
        return cachedTools;
      },
    };
  }

  private findRun(runId: string): { graphId: string; dir: string; metaStore: RunMetaStore; tools: ToolTraceLogger } | undefined {
    // O(1) fast path 1: active runs in memory (reuse live metaStore & ToolTraceLogger)
    const active = this.activeRuns.get(runId);
    if (active) {
      return this.makeLazyRunHandle(active.graphId, active.dir, runId, active.metaStore, active.tools);
    }
    // O(1) fast path 2: runIndex lookup (no cross-graph readdirSync, no eager ToolTraceLogger)
    const indexed = this.runIndex.get(runId);
    if (indexed) {
      const dir = this.runDir(indexed.graphId, runId);
      if (existsSync(join(dir, "run.json"))) {
        return this.makeLazyRunHandle(indexed.graphId, dir, runId);
      }
      this.runIndex.delete(runId);
    }
    // Fallback disk scan (unindexed or externally materialized run directories)
    const root = join(this.d.workspaceDir, ".calcite", "graphs");
    if (!existsSync(root)) return undefined;
    for (const graphId of readdirSync(root)) {
      const dir = join(root, graphId, "runs", runId);
      if (existsSync(join(dir, "run.json"))) {
        return this.makeLazyRunHandle(graphId, dir, runId);
      }
    }
    return undefined;
  }
}
