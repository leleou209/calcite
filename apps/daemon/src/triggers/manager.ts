/**
 * WorkspaceTriggerManager —— Wave 28 全工作区触发器与定时任务引擎（已拆分）。
 *
 * 职责：
 * 1. 双源聚合：自动扫描工作区全部图包内的画布触发器节点（node:<graphId>:<nodeUid>）+
 *    `.calcite/automations/automations.json` 独立定时/触发任务，按触发对象所属单位分组；
 * 2. 定时调度泵与文件监听：支持 Cron / Interval / Once 与 Misfire 策略，以及 workspace / @mount 目录防抖监听；
 * 3. Webhook 接入：鉴权/限流/脱敏委托至 `./webhook.ts`；
 * 4. 去重/冷却/并发队列与三目标派发：委托至 `./dispatcher.ts` 与 `TriggerTargetPort` (`./target-port.ts`)。
 */
import { randomBytes } from "node:crypto";
import {
  assertSafeId,
  buildCanvasTriggerId,
  groupTriggersByUnit,
  parseCanvasTriggerId,
  resolveTriggerUnit,
  ResourceNotFoundError,
  type CronPreviewResult,
  type FileWatchTriggerConfig,
  type GraphTopologyDef,
  type NodeTriggerConfig,
  type ScheduleTriggerConfig,
  type StandaloneTriggerDef,
  type TriggerConcurrencyPolicy,
  type TriggerFailurePolicy,
  type TriggerFireOutcome,
  type TriggerFireReason,
  type TriggerFolderGroup,
  type TriggerHistoryRecord,
  type TriggerKind,
  type TriggerRuntimeState,
  type TriggerTarget,
  type WebhookTriggerConfig,
  type WorkspaceTriggerItem,
} from "@calcite/contract";
import type { AssistantService } from "@calcite/copilot";
import type { GraphEditor, GraphPackageStore } from "@calcite/graph";
import type { PrefabRegistry } from "@calcite/prefab";
import type { WorkspaceCatalog } from "@calcite/store";
import { RpcInvalidArgumentError } from "@calcite/rpc";
import type { DaemonEventHub } from "../event-hub.ts";
import type { DaemonRunController } from "../run-controller.ts";
import type { MountRegistry } from "../mount-registry.ts";
import { computeNextScheduleTime, previewSchedule } from "./cron.ts";
import { AutomationsStore, maskWebhookSecret } from "./store.ts";
import { createDefaultFailureEscalationPort, createDefaultTriggerTargetRegistry } from "./default-targets.ts";
import { TriggerFileWatcherPool } from "./file-watcher.ts";
import { TriggerDispatcher } from "./dispatcher.ts";
import type { TriggerFailureEscalationPort, TriggerTargetRegistry } from "./target-port.ts";
import {
  DEFAULT_MISFIRE_GRACE_MS,
  defaultRuntimeState,
  normalizeFileWatch,
  normalizeSchedule,
  normalizeTarget,
  normalizeWebhook,
  validateTarget,
  validateTriggerConfig,
} from "./validation.ts";
import { buildWebhookCurlExample, sanitizeWebhookHeaders, verifyWebhookAuth } from "./webhook.ts";
import {
  buildScheduleTriggerPayload,
  buildTriggerSnapshotDigest,
  streamWebhookRunSse,
  waitForWebhookRunSync,
  type WebhookIngressRequest,
  type WebhookIngressResponse,
  type WebhookSseWriter,
} from "./manager-helpers.ts";

export type {
  WebhookIngressRequest,
  WebhookIngressResponse,
  WebhookSseWriter,
} from "./manager-helpers.ts";

export type {
  TriggerFailureEscalationPort,
  TriggerTargetDispatchContext,
  TriggerTargetDispatchResult,
  TriggerTargetKind,
  TriggerTargetPort,
  TriggerTargetRegistry,
} from "./target-port.ts";
export { createTriggerTargetRegistry } from "./target-port.ts";

export interface TriggerGovernanceLauncher {
  start(raw: unknown): Promise<{ orderId: string; revision: number }>;
}

export interface WorkspaceTriggerManagerDeps {
  workspaceDir: string;
  catalog: WorkspaceCatalog;
  packageStore: GraphPackageStore;
  prefabs: PrefabRegistry;
  editor: GraphEditor;
  controller: DaemonRunController;
  /** 可选事件总线：用于 Webhook sync_json / sse_stream 模式订阅实时流与终态。 */
  hub?: DaemonEventHub;
  assistantService: AssistantService;
  mounts: MountRegistry;
  governanceStart?: (raw: unknown) => Promise<{ orderId: string; revision: number }>;
  /** 可选反转注入：预注册 graph_run / assistant_message / governance_start 目标端口。 */
  targetRegistry?: TriggerTargetRegistry;
  /** 可选反转注入：触发失败自动升级处理器。 */
  failureEscalation?: TriggerFailureEscalationPort;
  /** 获取当前 Daemon HTTP 基址（用于生成 Webhook 完整 URL）。 */
  getBaseUrl: () => string;
  /** 触发器目录/运行态/历史变化广播回调（推送给 SSE 订阅者）。 */
  onTriggersChanged?: (event: {
    type: "triggers_changed";
    triggerId?: string;
    reason: string;
    timestamp: number;
  }) => void;
  now?: () => number;
  /** 仅测试覆写：允许低至 1s 的 intervalSec 以加快集成测试。 */
  minIntervalSec?: number;
  /** 是否启动后台定时泵与文件监听（默认 true）。 */
  autoStart?: boolean;
}

const MAX_TIMER_SLEEP_MS = 60_000;

export class WorkspaceTriggerManager {
  private readonly d: WorkspaceTriggerManagerDeps;
  private readonly store: AutomationsStore;
  private readonly now: () => number;
  private readonly minIntervalSec: number;
  private readonly dispatcher: TriggerDispatcher;

  private standaloneDefs: StandaloneTriggerDef[] = [];
  private states: Record<string, TriggerRuntimeState> = {};
  private itemsCache: WorkspaceTriggerItem[] = [];
  private itemMap = new Map<string, WorkspaceTriggerItem>();
  private readonly lastScheduleFingerprint = new Map<string, string>();
  private readonly lastEnabledState = new Map<string, boolean>();

  private scheduleTimer?: NodeJS.Timeout;
  private readonly fileWatcherPool: TriggerFileWatcherPool;
  private readonly webhookRateWindows = new Map<string, number[]>();
  private unsubRunLifecycle?: () => void;
  private closed = false;

  constructor(deps: WorkspaceTriggerManagerDeps) {
    this.d = deps;
    this.now = deps.now ?? (() => Date.now());
    this.minIntervalSec = deps.minIntervalSec ?? 10;
    this.store = new AutomationsStore(deps.workspaceDir);
    const targets =
      deps.targetRegistry ??
      createDefaultTriggerTargetRegistry({
        catalog: deps.catalog,
        controller: deps.controller,
        assistantService: deps.assistantService,
        governanceStart: deps.governanceStart,
      });
    const escalation =
      deps.failureEscalation ??
      createDefaultFailureEscalationPort(deps.catalog, deps.assistantService);
    this.dispatcher = new TriggerDispatcher({
      store: this.store,
      targets,
      escalation,
      getItem: (id) => this.itemMap.get(id),
      getStates: () => this.states,
      persistStates: () => this.persistStates(),
      emitChanged: (triggerId, reason) => this.emitChanged(triggerId, reason),
      now: this.now,
      isClosed: () => this.closed,
    });
    this.fileWatcherPool = new TriggerFileWatcherPool({
      workspaceDir: deps.workspaceDir,
      mounts: deps.mounts,
      getItem: (id) => this.itemMap.get(id),
      getStates: () => this.states,
      getActiveFireCount: (id) => this.dispatcher.getActiveFireCount(id),
      now: this.now,
      isClosed: () => this.closed,
      onEmitChanged: (triggerId, reason) => this.emitChanged(triggerId, reason),
      onFire: (triggerId, payload, changedFiles) => {
        void this.dispatcher.dispatchFire(triggerId, {
          fireId: this.makeFireId(),
          reason: "file_watch",
          payload,
          changedFiles,
        });
      },
    });
  }

  /** 启动触发器引擎：加载定义/运行态 → 扫描画布触发器 → 订阅运行态 → 武装定时器与监听器。 */
  start(): void {
    if (this.closed) return;
    this.standaloneDefs = this.store.loadStandaloneDefs();
    this.states = this.store.loadStates();

    // 清理崩溃/重启残留的虚假 running / queued 计数。
    for (const st of Object.values(this.states)) {
      st.activeFireCount = 0;
      st.queuedCount = 0;
      if (st.status === "running" || st.status === "queued") {
        st.status = "armed";
      }
    }

    this.unsubRunLifecycle = this.d.controller.subscribeRunLifecycle((info) => {
      void this.dispatcher.handleRunLifecycleUpdate(info);
    });

    this.reloadAll({ checkMisfire: this.d.autoStart !== false });
  }

  /** 彻底停止全部定时泵、文件监听器与队列（切换工作区或 Daemon 停机必调）。 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.scheduleTimer !== undefined) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = undefined;
    }
    this.unsubRunLifecycle?.();
    this.unsubRunLifecycle = undefined;
    this.fileWatcherPool.close();
    this.dispatcher.clear();
    try {
      this.persistStates();
    } catch {
      /* 忽略退出写盘异常 */
    }
  }

  private triggerSnapshotDigest(): string {
    return buildTriggerSnapshotDigest(this.itemsCache);
  }

  /** 图包增删改后刷新画布触发器并同步定时器与监听器（仅在触发器快照确实变化时广播，避免无关编辑噪声）。 */
  syncGraphTriggers(reason = "graph_changed"): void {
    if (this.closed) return;
    const before = this.triggerSnapshotDigest();
    this.reloadAll({ checkMisfire: false });
    const after = this.triggerSnapshotDigest();
    if (before !== after) {
      this.emitChanged(undefined, reason);
    }
  }

  private emitChanged(triggerId: string | undefined, reason: string): void {
    try {
      this.d.onTriggersChanged?.({
        type: "triggers_changed",
        ...(triggerId ? { triggerId } : {}),
        reason,
        timestamp: this.now(),
      });
    } catch {
      /* 通知旁路失败不影响主状态 */
    }
  }

  private persistStates(): void {
    const clean: Record<string, TriggerRuntimeState> = {};
    for (const item of this.itemsCache) {
      const st = this.states[item.id];
      if (st) clean[item.id] = st;
    }
    this.store.saveStates(clean);
  }

  private reloadAll(opts: { checkMisfire: boolean; forceRecomputeIds?: ReadonlySet<string> }): void {
    const graphs = this.d.catalog.listGraphs();
    const graphNameMap = new Map<string, string>(graphs.map((g) => [g.graphId, g.name]));
    const collected: WorkspaceTriggerItem[] = [];
    const nowMs = this.now();

    // 1. 扫描工作区全部图包中的画布触发器节点
    for (const g of graphs) {
      let topo: GraphTopologyDef | undefined;
      try {
        topo = this.d.packageStore.loadTopology(g.graphId);
      } catch {
        continue;
      }
      if (!topo) continue;
      for (const node of Object.values(topo.nodes)) {
        if (node.lifecycle !== "active") continue;
        let resolved: ReturnType<PrefabRegistry["resolveInstance"]>;
        try {
          resolved = this.d.prefabs.resolveInstance(node);
        } catch {
          continue;
        }
        const trig = resolved.trigger;
        if (!trig) continue;
        const id = buildCanvasTriggerId(g.graphId, node.uid);
        const enabled = Boolean(trig.enabled) && node.execMode === "active";
        const target: TriggerTarget = {
          kind: "graph_run",
          graphId: g.graphId,
          branchId: trig.branchId || "main",
          entryNodeUid: node.uid,
          runMode: trig.runMode ?? "from_trigger",
          ...(trig.goalTemplate ? { goalTemplate: trig.goalTemplate } : {}),
        };
        const unit = resolveTriggerUnit(target, graphNameMap, g.graphId);
        const state = this.hydrateRuntimeState(
          id,
          trig.kind,
          enabled,
          trig.schedule,
          nowMs,
          opts.checkMisfire,
          opts.forceRecomputeIds?.has(id) === true,
        );
        collected.push({
          id,
          source: "canvas_node",
          graphId: g.graphId,
          nodeUid: node.uid,
          ...(node.prefabId ? { prefabId: node.prefabId } : {}),
          name: resolved.label?.trim() || node.uid,
          kind: trig.kind,
          enabled,
          ...(trig.schedule ? { schedule: trig.schedule } : {}),
          ...(trig.fileWatch ? { fileWatch: trig.fileWatch } : {}),
          ...(trig.webhook ? { webhook: trig.webhook } : {}),
          target,
          concurrencyPolicy: trig.concurrencyPolicy ?? "skip",
          maxQueueDepth: trig.maxQueueDepth ?? 5,
          onFailure: trig.onFailure ?? "notify",
          ...(trig.failureEscalateThreadId ? { failureEscalateThreadId: trig.failureEscalateThreadId } : {}),
          ...(trig.payloadTemplate ? { payloadTemplate: trig.payloadTemplate } : {}),
          unitType: unit.unitType,
          unitId: unit.unitId,
          unitName: unit.unitName,
          runtime: state,
        });
      }
    }

    // 2. 合并独立定时/触发任务
    for (const def of this.standaloneDefs) {
      const unit = resolveTriggerUnit(def.target, graphNameMap);
      const state = this.hydrateRuntimeState(
        def.id,
        def.kind,
        def.enabled,
        def.schedule,
        nowMs,
        opts.checkMisfire,
        opts.forceRecomputeIds?.has(def.id) === true,
      );
      collected.push({
        id: def.id,
        source: "standalone",
        name: def.name,
        ...(def.description ? { description: def.description } : {}),
        kind: def.kind,
        enabled: def.enabled,
        ...(def.schedule ? { schedule: def.schedule } : {}),
        ...(def.fileWatch ? { fileWatch: def.fileWatch } : {}),
        ...(def.webhook ? { webhook: def.webhook } : {}),
        target: def.target,
        concurrencyPolicy: def.concurrencyPolicy ?? "skip",
        maxQueueDepth: def.maxQueueDepth ?? 5,
        onFailure: def.onFailure ?? "notify",
        ...(def.failureEscalateThreadId ? { failureEscalateThreadId: def.failureEscalateThreadId } : {}),
        ...(def.payloadTemplate ? { payloadTemplate: def.payloadTemplate } : {}),
        unitType: unit.unitType,
        unitId: unit.unitId,
        unitName: unit.unitName,
        createdAt: def.createdAt,
        updatedAt: def.updatedAt,
        runtime: state,
      });
    }

    this.itemsCache = collected;
    this.itemMap = new Map(collected.map((x) => [x.id, x]));
    for (const id of [...this.lastScheduleFingerprint.keys()]) {
      if (!this.itemMap.has(id)) this.lastScheduleFingerprint.delete(id);
    }
    for (const id of [...this.lastEnabledState.keys()]) {
      if (!this.itemMap.has(id)) this.lastEnabledState.delete(id);
    }

    if (this.d.autoStart !== false) {
      this.syncFileWatchers();
      this.armSchedulePump();
      if (opts.checkMisfire) {
        this.processPendingMisfires(nowMs);
      }
    }
    this.persistStates();
  }

  private hydrateRuntimeState(
    id: string,
    kind: TriggerKind,
    enabled: boolean,
    schedule: ScheduleTriggerConfig | undefined,
    nowMs: number,
    preserveOverdueForMisfire: boolean,
    forceRecompute = false,
  ): TriggerRuntimeState {
    const hadPrevState = Object.prototype.hasOwnProperty.call(this.states, id);
    const prev = this.states[id] ?? defaultRuntimeState(enabled);
    const activeCount = this.dispatcher.getActiveFireCount(id);
    const queuedCount = this.dispatcher.getQueuedCount(id);
    const state: TriggerRuntimeState = {
      ...prev,
      activeFireCount: activeCount,
      queuedCount,
    };

    if (kind === "webhook") {
      const { secret } = this.store.ensureWebhookSecret(id, nowMs);
      const base = this.d.getBaseUrl().replace(/\/+$/, "");
      state.webhookUrl = `${base}/api/webhooks/${encodeURIComponent(id)}`;
      state.webhookSecretMasked = maskWebhookSecret(secret);
    } else {
      delete state.webhookUrl;
      delete state.webhookSecretMasked;
    }

    if (kind === "schedule" && schedule) {
      const schedFp = JSON.stringify(schedule);
      const prevFp = this.lastScheduleFingerprint.get(id);
      const prevEnabled = this.lastEnabledState.get(id);
      this.lastScheduleFingerprint.set(id, schedFp);
      this.lastEnabledState.set(id, enabled);

      if (!enabled) {
        if (state.status !== "completed") state.status = "paused";
        delete state.nextFireAt;
      } else {
        try {
          const scheduleChanged = prevFp !== undefined && prevFp !== schedFp;
          const justEnabled =
            (prevEnabled === false && enabled) ||
            (!hadPrevState && enabled) ||
            (prevEnabled === undefined && prev.status === "paused" && enabled);
          const hasValidPrevNext =
            typeof prev.nextFireAt === "number" && Number.isFinite(prev.nextFireAt);
          const keepOverdue =
            preserveOverdueForMisfire &&
            hasValidPrevNext &&
            prev.nextFireAt! <= nowMs;
          const recomputed = computeNextScheduleTime(schedule, nowMs, { minIntervalSec: this.minIntervalSec });
          // 仅在新建、计划配置变更、由停用切启用或缺少有效 nextFireAt 时重算，避免 list/get/syncGraphTriggers 重置合法计划
          const shouldRecompute =
            !keepOverdue &&
            (forceRecompute || scheduleChanged || justEnabled || !hasValidPrevNext);
          state.nextFireAt = shouldRecompute ? recomputed : prev.nextFireAt;
          if (state.nextFireAt === undefined && schedule.mode === "once") {
            state.status = "completed";
          } else if (activeCount > 0) {
            state.status = state.status === "waiting_approval" ? "waiting_approval" : "running";
          } else if (queuedCount > 0) {
            state.status = "queued";
          } else {
            state.status = "armed";
          }
          delete state.watcherError;
        } catch (err) {
          state.status = "error";
          state.watcherError = err instanceof Error ? err.message : String(err);
          delete state.nextFireAt;
        }
      }
    } else if (!enabled) {
      this.lastScheduleFingerprint.delete(id);
      this.lastEnabledState.set(id, false);
      state.status = "paused";
      delete state.nextFireAt;
      delete state.watcherError;
    } else {
      this.lastScheduleFingerprint.delete(id);
      this.lastEnabledState.set(id, true);
      delete state.nextFireAt;
      if (activeCount > 0) {
        state.status = state.status === "waiting_approval" ? "waiting_approval" : "running";
      } else if (queuedCount > 0) {
        state.status = "queued";
      } else if (!state.watcherError) {
        state.status = "armed";
      }
    }

    this.states[id] = state;
    return state;
  }

  private processPendingMisfires(nowMs: number): void {
    for (const item of this.itemsCache) {
      if (!item.enabled || item.kind !== "schedule" || !item.schedule) continue;
      const st = this.states[item.id];
      if (!st || typeof st.nextFireAt !== "number" || st.nextFireAt > nowMs) continue;
      const policy = item.schedule.misfirePolicy ?? "skip";
      const grace = item.schedule.misfireGraceMs ?? DEFAULT_MISFIRE_GRACE_MS;
      const overdueMs = nowMs - st.nextFireAt;
      try {
        st.nextFireAt = computeNextScheduleTime(item.schedule, nowMs, { minIntervalSec: this.minIntervalSec });
      } catch {
        delete st.nextFireAt;
      }
      if ((policy === "run_once" || policy === "catch_up_latest") && overdueMs <= grace) {
        void this.dispatcher.dispatchFire(item.id, {
          fireId: this.makeFireId(),
          reason: "misfire",
          payload: this.buildSchedulePayload(item, nowMs, "misfire"),
        });
      }
    }
    this.armSchedulePump();
  }

  private armSchedulePump(): void {
    if (this.closed) return;
    if (this.scheduleTimer !== undefined) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = undefined;
    }
    const nowMs = this.now();
    let earliest: number | undefined;
    for (const item of this.itemsCache) {
      if (!item.enabled || item.kind !== "schedule") continue;
      const next = this.states[item.id]?.nextFireAt;
      if (typeof next !== "number") continue;
      if (earliest === undefined || next < earliest) earliest = next;
    }
    if (earliest === undefined) return;
    const delay = Math.max(20, Math.min(MAX_TIMER_SLEEP_MS, earliest - nowMs));
    this.scheduleTimer = setTimeout(() => {
      this.scheduleTimer = undefined;
      this.onScheduleTick();
    }, delay);
    this.scheduleTimer.unref?.();
  }

  /** 公开给单测/时间推进使用：检查并触发所有到期的定时任务。 */
  tickSchedules(): number {
    return this.onScheduleTick();
  }

  private onScheduleTick(): number {
    if (this.closed) return 0;
    const nowMs = this.now();
    let firedCount = 0;
    for (const item of this.itemsCache) {
      if (!item.enabled || item.kind !== "schedule" || !item.schedule) continue;
      const st = this.states[item.id];
      if (!st || typeof st.nextFireAt !== "number" || st.nextFireAt > nowMs) continue;

      const overdueMs = nowMs - st.nextFireAt;
      const grace = item.schedule.misfireGraceMs ?? DEFAULT_MISFIRE_GRACE_MS;
      const policy = item.schedule.misfirePolicy ?? "skip";

      // 超过 90 秒的时钟跳变（系统休眠唤醒）走 misfire 策略，防止休眠醒来无预警触发过期任务。
      const isSleepMisfire = overdueMs > 90_000;
      const reason: TriggerFireReason = isSleepMisfire ? "misfire" : "schedule";

      if (item.schedule.mode === "once") {
        delete st.nextFireAt;
        this.autoDisableOneShot(item);
      } else {
        try {
          st.nextFireAt = computeNextScheduleTime(item.schedule, nowMs, { minIntervalSec: this.minIntervalSec });
        } catch (err) {
          st.status = "error";
          st.watcherError = err instanceof Error ? err.message : String(err);
          delete st.nextFireAt;
        }
      }

      if (isSleepMisfire && (policy === "skip" || overdueMs > grace)) {
        continue;
      }

      firedCount += 1;
      void this.dispatcher.dispatchFire(item.id, {
        fireId: this.makeFireId(),
        reason,
        payload: this.buildSchedulePayload(item, nowMs, reason),
      });
    }
    this.persistStates();
    this.armSchedulePump();
    return firedCount;
  }

  private autoDisableOneShot(item: WorkspaceTriggerItem): void {
    item.enabled = false;
    const st = this.states[item.id];
    if (st) st.status = "completed";
    if (item.source === "standalone") {
      const def = this.standaloneDefs.find((d) => d.id === item.id);
      if (def) {
        def.enabled = false;
        def.updatedAt = this.now();
        this.store.saveStandaloneDefs(this.standaloneDefs);
      }
    } else if (item.graphId && item.nodeUid) {
      void this.updateCanvasTriggerEnabled(item.graphId, item.nodeUid, false).catch(() => {
        /* 画布已被删或冲突时忽略 */
      });
    }
  }

  private syncFileWatchers(): void {
    this.fileWatcherPool.sync(this.itemsCache);
  }

  /** HTTP `/api/webhooks/:triggerId` 唯一入口（强鉴权 + 体积/限流 + 头剥离 + 异步派发）。 */
  async handleWebhook(triggerId: string, req: WebhookIngressRequest): Promise<WebhookIngressResponse> {
    const item = this.itemMap.get(triggerId);
    if (!item || item.kind !== "webhook") {
      return { statusCode: 404, body: { ok: false, error: "webhook_not_found" } };
    }
    if (!item.enabled) {
      return { statusCode: 409, body: { ok: false, error: "webhook_disabled", message: "该 Webhook 触发器已停用" } };
    }
    const cfg: WebhookTriggerConfig = item.webhook ?? { authMode: "bearer" };
    const allowedMethods = (cfg.allowedMethods && cfg.allowedMethods.length > 0 ? cfg.allowedMethods : ["POST"]).map((m) =>
      m.toUpperCase(),
    );
    if (!allowedMethods.includes(req.method.toUpperCase())) {
      return { statusCode: 405, body: { ok: false, error: "method_not_allowed", allowedMethods } };
    }
    const maxBodyBytes = Math.max(1024, Math.min(1_048_576, cfg.maxBodyBytes ?? 262_144));
    if (req.rawBody.length > maxBodyBytes) {
      return { statusCode: 413, body: { ok: false, error: "payload_too_large", maxBodyBytes } };
    }

    // 鉴权优先于限流计费还是之后？先校验鉴权，防止伪造请求打满合法调用方的配额，同时加固定时间比较防时序侧信道。
    const secret = this.store.getWebhookSecret(triggerId);
    if (!secret) {
      return { statusCode: 401, body: { ok: false, error: "unauthorized_webhook" } };
    }
    if (!verifyWebhookAuth(cfg, secret, req.headers, req.rawBody)) {
      return { statusCode: 401, body: { ok: false, error: "unauthorized_webhook" } };
    }

    const rateLimit = Math.max(1, Math.min(300, cfg.rateLimitPerMin ?? 30));
    const nowMs = this.now();
    const win = (this.webhookRateWindows.get(triggerId) ?? []).filter((t) => nowMs - t < 60_000);
    if (win.length >= rateLimit) {
      this.webhookRateWindows.set(triggerId, win);
      return { statusCode: 429, body: { ok: false, error: "rate_limit_exceeded", rateLimitPerMin: rateLimit } };
    }
    win.push(nowMs);
    this.webhookRateWindows.set(triggerId, win);

    const bodyText = req.rawBody.toString("utf8");
    const safeHeaders = sanitizeWebhookHeaders(req.headers);
    const fireId = this.makeFireId();
    const res = await this.dispatcher.dispatchFire(triggerId, {
      fireId,
      reason: "webhook",
      payload: bodyText || JSON.stringify({ query: req.query }),
      headers: safeHeaders,
      query: req.query,
    });

    const responseMode = cfg.responseMode ?? "async_202";
    const syncTimeoutMs = Math.max(1_000, Math.min(300_000, Math.round(cfg.syncTimeoutMs ?? 60_000)));
    const targetNodeUid = cfg.responseNodeUid?.trim() || undefined;
    const targetBbKey = cfg.responseBlackboardKey?.trim() || undefined;

    if (responseMode === "sse_stream" && res.runId && req.sse && this.d.hub) {
      return streamWebhookRunSse(
        { hub: this.d.hub, controller: this.d.controller },
        {
          triggerId,
          fireId,
          runId: res.runId,
          timeoutMs: syncTimeoutMs,
          targetNodeUid,
          targetBbKey,
          sse: req.sse,
          signal: req.signal,
        },
      );
    }

    if (responseMode === "sync_json" && res.runId && this.d.hub) {
      return waitForWebhookRunSync(
        { hub: this.d.hub, controller: this.d.controller },
        {
          triggerId,
          fireId,
          runId: res.runId,
          timeoutMs: syncTimeoutMs,
          targetNodeUid,
          targetBbKey,
          entryNodeUid: item.target.kind === "graph_run" ? item.target.entryNodeUid : undefined,
          signal: req.signal,
        },
      );
    }

    return {
      statusCode: 202,
      body: {
        ok: true,
        triggerId,
        fireId,
        status: res.status,
        ...(res.runId ? { runId: res.runId } : {}),
        ...(res.threadId ? { threadId: res.threadId } : {}),
        ...(res.orderId ? { orderId: res.orderId } : {}),
        ...(res.skipReason ? { skipReason: res.skipReason } : {}),
      },
    };
  }

  // ═══════════════════════════════════════════════════════════
  // 公共 RPC 业务接口（10 个 trigger.* 方法）
  // ═══════════════════════════════════════════════════════════

  list(opts?: { includeEmptyGraphs?: boolean; includeEmptyAssistant?: boolean }): {
    items: WorkspaceTriggerItem[];
    folders: TriggerFolderGroup[];
    summary: {
      total: number;
      enabled: number;
      active: number;
      error: number;
      waiting: number;
    };
  } {
    // 每次 list 保持图谱名称与动态 baseUrl 最新
    this.reloadAll({ checkMisfire: false });
    const graphs = this.d.catalog.listGraphs().map((g) => ({ graphId: g.graphId, name: g.name }));
    const folders = groupTriggersByUnit(this.itemsCache, graphs, {
      includeEmptyGraphs: opts?.includeEmptyGraphs ?? false,
      includeEmptyAssistant: opts?.includeEmptyAssistant ?? false,
    });
    return {
      items: this.itemsCache,
      folders,
      summary: {
        total: this.itemsCache.length,
        enabled: this.itemsCache.filter((x) => x.enabled).length,
        active: this.itemsCache.filter((x) => x.runtime.status === "running" || x.runtime.status === "queued").length,
        error: this.itemsCache.filter((x) => x.runtime.status === "error" || x.runtime.lastStatus === "failed").length,
        waiting: this.itemsCache.filter((x) => x.runtime.status === "waiting_approval").length,
      },
    };
  }

  get(triggerId: string): { item: WorkspaceTriggerItem; history: TriggerHistoryRecord[] } {
    this.reloadAll({ checkMisfire: false });
    const item = this.itemMap.get(triggerId);
    if (!item) throw new ResourceNotFoundError("trigger", triggerId);
    return { item, history: this.store.queryHistory({ triggerId, limit: 30 }) };
  }

  create(input: {
    name: string;
    description?: string;
    kind: TriggerKind;
    enabled?: boolean;
    schedule?: ScheduleTriggerConfig;
    fileWatch?: FileWatchTriggerConfig;
    webhook?: WebhookTriggerConfig;
    target: TriggerTarget;
    concurrencyPolicy?: TriggerConcurrencyPolicy;
    maxQueueDepth?: number;
    onFailure?: TriggerFailurePolicy;
    failureEscalateThreadId?: string;
    payloadTemplate?: string;
  }): { item: WorkspaceTriggerItem; webhookSecret?: string } {
    const name = String(input.name ?? "").trim();
    if (!name) throw new RpcInvalidArgumentError("任务名称不能为空");
    validateTriggerConfig(input.kind, this.now(), this.minIntervalSec, input.schedule, input.fileWatch, input.webhook);
    validateTarget(input.target, (gid) => Boolean(this.d.catalog.getGraph(gid)));

    const nowMs = this.now();
    const id = `task_${nowMs.toString(36)}_${randomBytes(3).toString("hex")}`;
    assertSafeId(id, "triggerId");

    const def: StandaloneTriggerDef = {
      id,
      name,
      ...(input.description?.trim() ? { description: input.description.trim() } : {}),
      kind: input.kind,
      enabled: input.enabled ?? true,
      ...(input.kind === "schedule" ? { schedule: normalizeSchedule(input.schedule!) } : {}),
      ...(input.kind === "file_watch" ? { fileWatch: normalizeFileWatch(input.fileWatch!) } : {}),
      ...(input.kind === "webhook" ? { webhook: normalizeWebhook(input.webhook) } : {}),
      target: normalizeTarget(input.target),
      concurrencyPolicy: input.concurrencyPolicy ?? (input.kind === "webhook" ? "queue" : "skip"),
      maxQueueDepth: Math.max(1, Math.min(20, Math.round(input.maxQueueDepth ?? 5))),
      onFailure: input.onFailure ?? "notify",
      ...(input.failureEscalateThreadId?.trim() ? { failureEscalateThreadId: input.failureEscalateThreadId.trim() } : {}),
      ...(input.payloadTemplate !== undefined ? { payloadTemplate: input.payloadTemplate } : {}),
      createdAt: nowMs,
      updatedAt: nowMs,
    };

    let webhookSecret: string | undefined;
    if (def.kind === "webhook") {
      webhookSecret = this.store.ensureWebhookSecret(id, nowMs).secret;
    }

    this.standaloneDefs.push(def);
    this.store.saveStandaloneDefs(this.standaloneDefs);
    this.reloadAll({ checkMisfire: false, forceRecomputeIds: new Set([id]) });
    this.emitChanged(id, "created");

    const item = this.itemMap.get(id)!;
    return { item, ...(webhookSecret ? { webhookSecret } : {}) };
  }

  async update(
    triggerId: string,
    patch: Partial<{
      name: string;
      description: string;
      enabled: boolean;
      schedule: ScheduleTriggerConfig;
      fileWatch: FileWatchTriggerConfig;
      webhook: WebhookTriggerConfig;
      target: TriggerTarget;
      concurrencyPolicy: TriggerConcurrencyPolicy;
      maxQueueDepth: number;
      onFailure: TriggerFailurePolicy;
      failureEscalateThreadId: string;
      payloadTemplate: string;
    }>,
  ): Promise<{ item: WorkspaceTriggerItem }> {
    this.reloadAll({ checkMisfire: false });
    const parsedCanvas = parseCanvasTriggerId(triggerId);
    if (parsedCanvas) {
      return this.updateCanvasTriggerNode(parsedCanvas.graphId, parsedCanvas.nodeUid, patch);
    }
    const idx = this.standaloneDefs.findIndex((d) => d.id === triggerId);
    if (idx < 0) throw new ResourceNotFoundError("trigger", triggerId);

    const prev = this.standaloneDefs[idx]!;
    const nextSchedule = patch.schedule !== undefined ? normalizeSchedule(patch.schedule) : prev.schedule;
    const nextFileWatch = patch.fileWatch !== undefined ? normalizeFileWatch(patch.fileWatch) : prev.fileWatch;
    const nextWebhook = patch.webhook !== undefined ? normalizeWebhook(patch.webhook) : prev.webhook;
    const nextTarget = patch.target !== undefined ? normalizeTarget(patch.target) : prev.target;

    validateTriggerConfig(prev.kind, this.now(), this.minIntervalSec, nextSchedule, nextFileWatch, nextWebhook);
    validateTarget(nextTarget, (gid) => Boolean(this.d.catalog.getGraph(gid)));

    const updated: StandaloneTriggerDef = {
      ...prev,
      ...(patch.name !== undefined ? { name: patch.name.trim() || prev.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description.trim() || undefined } : {}),
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      ...(nextSchedule ? { schedule: nextSchedule } : {}),
      ...(nextFileWatch ? { fileWatch: nextFileWatch } : {}),
      ...(nextWebhook ? { webhook: nextWebhook } : {}),
      target: nextTarget,
      ...(patch.concurrencyPolicy !== undefined ? { concurrencyPolicy: patch.concurrencyPolicy } : {}),
      ...(patch.maxQueueDepth !== undefined
        ? { maxQueueDepth: Math.max(1, Math.min(20, Math.round(patch.maxQueueDepth))) }
        : {}),
      ...(patch.onFailure !== undefined ? { onFailure: patch.onFailure } : {}),
      ...(patch.failureEscalateThreadId !== undefined
        ? { failureEscalateThreadId: patch.failureEscalateThreadId.trim() || undefined }
        : {}),
      ...(patch.payloadTemplate !== undefined ? { payloadTemplate: patch.payloadTemplate } : {}),
      updatedAt: this.now(),
    };

    const shouldForceRecompute =
      patch.schedule !== undefined || (patch.enabled === true && !prev.enabled);
    this.standaloneDefs[idx] = updated;
    this.store.saveStandaloneDefs(this.standaloneDefs);
    this.reloadAll({
      checkMisfire: false,
      ...(shouldForceRecompute ? { forceRecomputeIds: new Set([triggerId]) } : {}),
    });
    this.emitChanged(triggerId, "updated");
    return { item: this.itemMap.get(triggerId)! };
  }

  delete(triggerId: string): { deleted: true; triggerId: string } {
    if (parseCanvasTriggerId(triggerId)) {
      throw new RpcInvalidArgumentError(
        "画布触发器节点归属于对应图谱，请定位到画布中归档或删除该节点（侧边栏支持一键停用）。",
      );
    }
    const idx = this.standaloneDefs.findIndex((d) => d.id === triggerId);
    if (idx < 0) throw new ResourceNotFoundError("trigger", triggerId);
    this.standaloneDefs.splice(idx, 1);
    this.store.saveStandaloneDefs(this.standaloneDefs);
    this.store.deleteWebhookSecret(triggerId);
    delete this.states[triggerId];
    this.dispatcher.deleteTriggerRuntime(triggerId);
    this.reloadAll({ checkMisfire: false });
    this.emitChanged(triggerId, "deleted");
    return { deleted: true, triggerId };
  }

  async toggle(triggerId: string, enabled: boolean): Promise<{ item: WorkspaceTriggerItem }> {
    return this.update(triggerId, { enabled });
  }

  async fireNow(
    triggerId: string,
    opts?: { payload?: string },
  ): Promise<{
    fireId: string;
    status: TriggerFireOutcome | "queued";
    runId?: string;
    threadId?: string;
    orderId?: string;
    skipReason?: string;
  }> {
    this.reloadAll({ checkMisfire: false });
    const item = this.itemMap.get(triggerId);
    if (!item) throw new ResourceNotFoundError("trigger", triggerId);
    const nowMs = this.now();
    const payload =
      typeof opts?.payload === "string" && opts.payload.trim().length > 0
        ? opts.payload
        : this.buildSchedulePayload(item, nowMs, "manual");
    const fireId = this.makeFireId();
    return this.dispatcher.dispatchFire(triggerId, {
      fireId,
      reason: "manual",
      payload,
    });
  }

  history(filter?: {
    triggerId?: string;
    unitType?: string;
    unitId?: string;
    status?: string;
    limit?: number;
  }): { records: TriggerHistoryRecord[] } {
    return { records: this.store.queryHistory(filter) };
  }

  previewCron(input: {
    mode?: "cron" | "interval" | "once";
    cron?: string;
    intervalSec?: number;
    onceAtIso?: string;
    timezone?: string;
    count?: number;
  }): CronPreviewResult {
    const schedule: ScheduleTriggerConfig = {
      mode: input.mode ?? "cron",
      ...(input.cron !== undefined ? { cron: input.cron } : {}),
      ...(input.intervalSec !== undefined ? { intervalSec: input.intervalSec } : {}),
      ...(input.onceAtIso !== undefined ? { onceAtIso: input.onceAtIso } : {}),
      ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
    };
    return previewSchedule(schedule, input.count ?? 5, this.now(), { minIntervalSec: this.minIntervalSec });
  }

  rotateSecret(triggerId: string, opts?: { revealOnly?: boolean }): {
    triggerId: string;
    secret: string;
    secretMasked: string;
    webhookUrl: string;
    curlExample: string;
  } {
    this.reloadAll({ checkMisfire: false });
    const item = this.itemMap.get(triggerId);
    if (!item) throw new ResourceNotFoundError("trigger", triggerId);
    if (item.kind !== "webhook") {
      throw new RpcInvalidArgumentError("仅 Webhook 触发器支持密钥查看与轮换");
    }
    const secret = opts?.revealOnly
      ? this.store.ensureWebhookSecret(triggerId, this.now()).secret
      : this.store.rotateWebhookSecret(triggerId, this.now());
    const base = this.d.getBaseUrl().replace(/\/+$/, "");
    const webhookUrl = `${base}/api/webhooks/${encodeURIComponent(triggerId)}`;
    const authMode = item.webhook?.authMode ?? "bearer";
    const hdr = item.webhook?.secretHeader;
    const curlExample = buildWebhookCurlExample(webhookUrl, authMode, secret, hdr);
    this.reloadAll({ checkMisfire: false });
    if (!opts?.revealOnly) this.emitChanged(triggerId, "secret_rotated");
    return {
      triggerId,
      secret,
      secretMasked: maskWebhookSecret(secret),
      webhookUrl,
      curlExample,
    };
  }

  // ═══════════════════════════════════════════════════════════
  // 内部校验、画布节点回写与执行派发
  // ═══════════════════════════════════════════════════════════

  private async updateCanvasTriggerEnabled(graphId: string, nodeUid: string, enabled: boolean): Promise<void> {
    const topo = this.d.packageStore.loadTopology(graphId);
    if (!topo) throw new ResourceNotFoundError("graph", graphId);
    const node = topo.nodes[nodeUid];
    if (!node || node.lifecycle !== "active") throw new ResourceNotFoundError("node", nodeUid);
    const resolved = this.d.prefabs.resolveInstance(node);
    const nextTrigger: NodeTriggerConfig = {
      ...(resolved.trigger ?? { kind: "schedule", enabled: false }),
      enabled,
    };
    await this.d.editor.apply(graphId, {
      baseVersion: topo.version,
      commitMode: "draft",
      idempotencyKey: `trig-en-${this.now().toString(36)}-${randomBytes(3).toString("hex")}`,
      ops: [{ op: "patch_node_overrides", uid: nodeUid, patch: { trigger: nextTrigger } }],
    });
  }

  private async updateCanvasTriggerNode(
    graphId: string,
    nodeUid: string,
    patch: Partial<{
      name: string;
      enabled: boolean;
      schedule: ScheduleTriggerConfig;
      fileWatch: FileWatchTriggerConfig;
      webhook: WebhookTriggerConfig;
      concurrencyPolicy: TriggerConcurrencyPolicy;
      maxQueueDepth: number;
      onFailure: TriggerFailurePolicy;
      failureEscalateThreadId: string;
      payloadTemplate: string;
      target: TriggerTarget;
    }>,
  ): Promise<{ item: WorkspaceTriggerItem }> {
    const topo = this.d.packageStore.loadTopology(graphId);
    if (!topo) throw new ResourceNotFoundError("graph", graphId);
    const node = topo.nodes[nodeUid];
    if (!node || node.lifecycle !== "active") throw new ResourceNotFoundError("node", nodeUid);
    const resolved = this.d.prefabs.resolveInstance(node);
    if (!resolved.trigger) {
      throw new RpcInvalidArgumentError(`节点 ${nodeUid} 不是触发器节点`);
    }
    const prev = resolved.trigger;
    const nextSchedule = patch.schedule !== undefined ? normalizeSchedule(patch.schedule) : prev.schedule;
    const nextFileWatch = patch.fileWatch !== undefined ? normalizeFileWatch(patch.fileWatch) : prev.fileWatch;
    const nextWebhook = patch.webhook !== undefined ? normalizeWebhook(patch.webhook) : prev.webhook;
    validateTriggerConfig(prev.kind, this.now(), this.minIntervalSec, nextSchedule, nextFileWatch, nextWebhook);

    const nextTrigger: NodeTriggerConfig = {
      ...prev,
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      ...(nextSchedule ? { schedule: nextSchedule } : {}),
      ...(nextFileWatch ? { fileWatch: nextFileWatch } : {}),
      ...(nextWebhook ? { webhook: nextWebhook } : {}),
      ...(patch.concurrencyPolicy !== undefined ? { concurrencyPolicy: patch.concurrencyPolicy } : {}),
      ...(patch.maxQueueDepth !== undefined
        ? { maxQueueDepth: Math.max(1, Math.min(20, Math.round(patch.maxQueueDepth))) }
        : {}),
      ...(patch.onFailure !== undefined ? { onFailure: patch.onFailure } : {}),
      ...(patch.failureEscalateThreadId !== undefined
        ? { failureEscalateThreadId: patch.failureEscalateThreadId.trim() || undefined }
        : {}),
      ...(patch.payloadTemplate !== undefined ? { payloadTemplate: patch.payloadTemplate } : {}),
      ...(patch.target?.kind === "graph_run" && patch.target.branchId ? { branchId: patch.target.branchId } : {}),
      ...(patch.target?.kind === "graph_run" &&
      (patch.target.runMode === "from_trigger" || patch.target.runMode === "full")
        ? { runMode: patch.target.runMode }
        : {}),
      ...(patch.target?.kind === "graph_run" && patch.target.goalTemplate !== undefined
        ? { goalTemplate: patch.target.goalTemplate }
        : {}),
    };
    const patchObj: Partial<import("@calcite/contract").NodeConfig> = { trigger: nextTrigger };
    if (patch.name !== undefined && patch.name.trim()) {
      patchObj.label = patch.name.trim();
    }
    const res = await this.d.editor.apply(graphId, {
      baseVersion: topo.version,
      commitMode: "draft",
      idempotencyKey: `trig-upd-${this.now().toString(36)}-${randomBytes(3).toString("hex")}`,
      ops: [{ op: "patch_node_overrides", uid: nodeUid, patch: patchObj }],
    });
    if (!res.ok) {
      throw new RpcInvalidArgumentError(`更新画布触发器节点失败（HTTP ${res.code}）`);
    }
    const triggerId = buildCanvasTriggerId(graphId, nodeUid);
    const shouldForceRecompute =
      patch.schedule !== undefined || (patch.enabled === true && !prev.enabled);
    this.reloadAll({
      checkMisfire: false,
      ...(shouldForceRecompute ? { forceRecomputeIds: new Set([triggerId]) } : {}),
    });
    this.emitChanged(triggerId, "updated");
    return { item: this.itemMap.get(triggerId)! };
  }


  private makeFireId(): string {
    return `fire_${this.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  }

  private buildSchedulePayload(item: WorkspaceTriggerItem, firedAt: number, reason: TriggerFireReason): string {
    return buildScheduleTriggerPayload(item, firedAt, reason);
  }
}
