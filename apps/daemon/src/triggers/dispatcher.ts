/**
 * U11 · TriggerDispatcher —— 去重/并发护栏、队列排空、运行终态绑定与 TriggerTargetPort 派发。
 */
import {
  redactErrorSecrets,
  ResourceNotFoundError,
  type RunStatus,
  type TriggerFailurePolicy,
  type TriggerFireOutcome,
  type TriggerFireReason,
  type TriggerHistoryRecord,
  type TriggerRuntimeState,
  type WorkspaceTriggerItem,
} from "@calcite/contract";
import type { AutomationsStore } from "./store.ts";
import type { TriggerFailureEscalationPort, TriggerTargetRegistry } from "./target-port.ts";
import { defaultRuntimeState } from "./validation.ts";

export interface PendingFire {
  fireId: string;
  reason: TriggerFireReason;
  payload: string;
  changedFiles?: string[];
  headers?: Record<string, string>;
  query?: Record<string, string>;
}

export interface RunBinding {
  triggerId: string;
  fireId: string;
  startedAt: number;
  triggerName: string;
  onFailure: TriggerFailurePolicy;
  failureEscalateThreadId?: string;
  graphId: string;
  payloadPreview: string;
}

export interface TriggerDispatcherDeps {
  store: AutomationsStore;
  targets: TriggerTargetRegistry;
  escalation?: TriggerFailureEscalationPort;
  getItem: (triggerId: string) => WorkspaceTriggerItem | undefined;
  getStates: () => Record<string, TriggerRuntimeState>;
  persistStates: () => void;
  emitChanged: (triggerId: string | undefined, reason: string) => void;
  now: () => number;
  isClosed: () => boolean;
}

export class TriggerDispatcher {
  private readonly activeFires = new Map<string, number>();
  private readonly queues = new Map<string, PendingFire[]>();
  private readonly runBindings = new Map<string, RunBinding>();
  private readonly d: TriggerDispatcherDeps;

  constructor(deps: TriggerDispatcherDeps) {
    this.d = deps;
  }

  hasActiveFire(triggerId: string): boolean {
    return (this.activeFires.get(triggerId) ?? 0) > 0;
  }

  hasAnyActiveFire(): boolean {
    for (const c of this.activeFires.values()) {
      if (c > 0) return true;
    }
    return false;
  }

  getActiveFireCount(triggerId: string): number {
    return this.activeFires.get(triggerId) ?? 0;
  }

  getQueuedCount(triggerId: string): number {
    return this.queues.get(triggerId)?.length ?? 0;
  }

  deleteTriggerRuntime(triggerId: string): void {
    this.queues.delete(triggerId);
    this.activeFires.delete(triggerId);
  }

  clear(): void {
    this.queues.clear();
    this.activeFires.clear();
    this.runBindings.clear();
  }

  async dispatchFire(
    triggerId: string,
    fire: PendingFire,
  ): Promise<{
    fireId: string;
    status: TriggerFireOutcome | "queued";
    runId?: string;
    threadId?: string;
    orderId?: string;
    skipReason?: string;
  }> {
    const item = this.d.getItem(triggerId);
    if (!item) throw new ResourceNotFoundError("trigger", triggerId);

    const active = this.activeFires.get(triggerId) ?? 0;
    const states = this.d.getStates();
    const st = states[triggerId] ?? defaultRuntimeState(item.enabled);
    states[triggerId] = st;

    if (active > 0 && item.concurrencyPolicy === "skip") {
      const firedAt = this.d.now();
      this.d.store.appendHistory({
        fireId: fire.fireId,
        triggerId: item.id,
        triggerName: item.name,
        source: item.source,
        kind: item.kind,
        unitType: item.unitType,
        unitId: item.unitId,
        unitName: item.unitName,
        targetKind: item.target.kind,
        reason: fire.reason,
        status: "skipped",
        firedAt,
        completedAt: firedAt,
        durationMs: 0,
        skipReason: "concurrent_run_active",
        payloadPreview: fire.payload.slice(0, 200),
      });
      st.lastStatus = "skipped";
      this.d.persistStates();
      this.d.emitChanged(triggerId, "fire_skipped");
      return { fireId: fire.fireId, status: "skipped", skipReason: "concurrent_run_active" };
    }

    if (active > 0 && item.concurrencyPolicy === "queue") {
      const q = this.queues.get(triggerId) ?? [];
      const cap = Math.max(1, Math.min(20, item.maxQueueDepth ?? 5));
      if (q.length >= cap) {
        const firedAt = this.d.now();
        this.d.store.appendHistory({
          fireId: fire.fireId,
          triggerId: item.id,
          triggerName: item.name,
          source: item.source,
          kind: item.kind,
          unitType: item.unitType,
          unitId: item.unitId,
          unitName: item.unitName,
          targetKind: item.target.kind,
          reason: fire.reason,
          status: "skipped",
          firedAt,
          completedAt: firedAt,
          durationMs: 0,
          skipReason: "queue_full",
          payloadPreview: fire.payload.slice(0, 200),
        });
        this.d.emitChanged(triggerId, "queue_full");
        return { fireId: fire.fireId, status: "skipped", skipReason: "queue_full" };
      }
      q.push(fire);
      this.queues.set(triggerId, q);
      st.queuedCount = q.length;
      this.d.persistStates();
      this.d.emitChanged(triggerId, "fire_queued");
      return { fireId: fire.fireId, status: "queued" };
    }

    return this.executeFireNow(item, fire);
  }

  private async executeFireNow(
    item: WorkspaceTriggerItem,
    fire: PendingFire,
  ): Promise<{
    fireId: string;
    status: TriggerFireOutcome;
    runId?: string;
    threadId?: string;
    orderId?: string;
  }> {
    const startedAt = this.d.now();
    const states = this.d.getStates();
    const st = states[item.id] ?? defaultRuntimeState(item.enabled);
    states[item.id] = st;
    const nextActive = (this.activeFires.get(item.id) ?? 0) + 1;
    this.activeFires.set(item.id, nextActive);

    st.activeFireCount = nextActive;
    st.status = "running";
    st.lastFiredAt = startedAt;
    st.totalFireCount = (st.totalFireCount ?? 0) + 1;
    delete st.lastError;

    const historyRecord: TriggerHistoryRecord = {
      fireId: fire.fireId,
      triggerId: item.id,
      triggerName: item.name,
      source: item.source,
      kind: item.kind,
      unitType: item.unitType,
      unitId: item.unitId,
      unitName: item.unitName,
      targetKind: item.target.kind,
      reason: fire.reason,
      status: "running",
      firedAt: startedAt,
      payloadPreview: fire.payload.slice(0, 300),
      ...(fire.changedFiles && fire.changedFiles.length > 0 ? { changedFiles: fire.changedFiles } : {}),
    };
    this.d.store.appendHistory(historyRecord);
    this.d.persistStates();
    this.d.emitChanged(item.id, "fire_started");

    const templateVars: Record<string, string> = {
      "trigger.id": item.id,
      "trigger.name": item.name,
      "trigger.kind": item.kind,
      "trigger.reason": fire.reason,
      "trigger.firedAt": new Date(startedAt).toISOString(),
      "trigger.summary": `${item.name}（${fire.reason}）`,
      "trigger.payload": fire.payload,
      "trigger.files": (fire.changedFiles ?? []).join(", "),
    };

    try {
      const result = await this.d.targets.dispatch(item.target, {
        item,
        fireId: fire.fireId,
        startedAt,
        reason: fire.reason,
        payload: fire.payload,
        ...(fire.changedFiles ? { changedFiles: fire.changedFiles } : {}),
        ...(fire.headers ? { headers: fire.headers } : {}),
        ...(fire.query ? { query: fire.query } : {}),
        templateVars,
        onAsyncComplete: (outcome, extra) => {
          void this.finishFire(item.id, fire.fireId, startedAt, outcome, extra);
        },
        registerRunBinding: (runId, graphId) => {
          this.runBindings.set(runId, {
            triggerId: item.id,
            fireId: fire.fireId,
            startedAt,
            triggerName: item.name,
            onFailure: item.onFailure,
            failureEscalateThreadId: item.failureEscalateThreadId,
            graphId,
            payloadPreview: fire.payload.slice(0, 300),
          });
        },
        recordTargetIds: (ids) => {
          if (ids.runId) st.lastRunId = ids.runId;
          if (ids.threadId) st.lastThreadId = ids.threadId;
          if (ids.graphId) st.lastGraphId = ids.graphId;
          this.d.store.updateHistoryRecord(fire.fireId, {
            ...(ids.runId ? { runId: ids.runId } : {}),
            ...(ids.threadId ? { threadId: ids.threadId } : {}),
            ...(ids.graphId ? { graphId: ids.graphId } : {}),
          });
          this.d.persistStates();
        },
      });

      if (result.completedSynchronously) {
        await this.finishFire(item.id, fire.fireId, startedAt, result.status as TriggerFireOutcome, {
          ...(result.runId ? { runId: result.runId } : {}),
          ...(result.threadId ? { threadId: result.threadId } : {}),
          ...(result.orderId ? { orderId: result.orderId } : {}),
          ...(result.graphId ? { graphId: result.graphId } : {}),
        });
      } else {
        this.d.emitChanged(item.id, result.runId ? "run_started" : "fire_dispatched");
      }

      return {
        fireId: fire.fireId,
        status: result.status,
        ...(result.runId ? { runId: result.runId } : {}),
        ...(result.threadId ? { threadId: result.threadId } : {}),
        ...(result.orderId ? { orderId: result.orderId } : {}),
      };
    } catch (err) {
      const message = redactErrorSecrets(err instanceof Error ? err.message : String(err));
      await this.finishFire(item.id, fire.fireId, startedAt, "failed", { error: message });
      return { fireId: fire.fireId, status: "failed" };
    }
  }

  async handleRunLifecycleUpdate(info: {
    runId: string;
    graphId: string;
    status: RunStatus;
    error?: string;
  }): Promise<void> {
    const binding = this.runBindings.get(info.runId);
    if (!binding) return;

    if (info.status === "waiting") {
      const st = this.d.getStates()[binding.triggerId];
      if (st) {
        st.status = "waiting_approval";
        st.lastStatus = "waiting_approval";
      }
      this.d.store.updateHistoryRecord(binding.fireId, { status: "waiting_approval" });
      this.d.persistStates();
      this.d.emitChanged(binding.triggerId, "waiting_approval");
      return;
    }

    if (
      info.status === "completed" ||
      info.status === "failed" ||
      info.status === "blocked" ||
      info.status === "cancelled" ||
      info.status === "interrupted"
    ) {
      this.runBindings.delete(info.runId);
      const outcome: TriggerFireOutcome =
        info.status === "completed"
          ? "succeeded"
          : info.status === "cancelled"
            ? "cancelled"
            : "failed";
      await this.finishFire(binding.triggerId, binding.fireId, binding.startedAt, outcome, {
        runId: info.runId,
        graphId: binding.graphId,
        ...(info.error ? { error: info.error } : {}),
      });
    }
  }

  private async finishFire(
    triggerId: string,
    fireId: string,
    startedAt: number,
    outcome: TriggerFireOutcome,
    extra?: { runId?: string; graphId?: string; threadId?: string; orderId?: string; error?: string },
  ): Promise<void> {
    const completedAt = this.d.now();
    const durationMs = Math.max(0, completedAt - startedAt);
    const prevActive = this.activeFires.get(triggerId) ?? 1;
    const nextActive = Math.max(0, prevActive - 1);
    this.activeFires.set(triggerId, nextActive);

    const item = this.d.getItem(triggerId);
    const states = this.d.getStates();
    const st = states[triggerId] ?? defaultRuntimeState(Boolean(item?.enabled));
    states[triggerId] = st;
    st.activeFireCount = nextActive;
    st.lastCompletedAt = completedAt;
    st.lastStatus = outcome;
    if (extra?.runId) st.lastRunId = extra.runId;
    if (extra?.graphId) st.lastGraphId = extra.graphId;
    if (extra?.threadId) st.lastThreadId = extra.threadId;
    if (extra?.orderId) st.lastOrderId = extra.orderId;

    let escalatedThreadId: string | undefined;
    if (outcome === "failed") {
      st.consecutiveFailures = (st.consecutiveFailures ?? 0) + 1;
      st.lastError = extra?.error ?? "触发执行失败";
      if (item && item.onFailure === "escalate_assistant" && this.d.escalation) {
        escalatedThreadId = await this.d.escalation.escalate({
          item,
          fireId,
          errorText: st.lastError,
          ...(extra?.runId ? { runId: extra.runId } : {}),
          ...(extra?.graphId ? { graphId: extra.graphId } : {}),
        });
      }
    } else if (outcome === "succeeded") {
      st.consecutiveFailures = 0;
      delete st.lastError;
    }

    const q = this.queues.get(triggerId) ?? [];
    st.queuedCount = q.length;
    if (nextActive > 0) {
      st.status = "running";
    } else if (q.length > 0) {
      st.status = "queued";
    } else if (!item?.enabled) {
      st.status = st.status === "completed" ? "completed" : "paused";
    } else if (st.watcherError) {
      st.status = "error";
    } else {
      st.status = "armed";
    }

    this.d.store.updateHistoryRecord(fireId, {
      status: outcome,
      completedAt,
      durationMs,
      ...(extra?.runId ? { runId: extra.runId } : {}),
      ...(extra?.graphId ? { graphId: extra.graphId } : {}),
      ...(extra?.threadId ? { threadId: extra.threadId } : {}),
      ...(extra?.orderId ? { orderId: extra.orderId } : {}),
      ...(extra?.error ? { error: extra.error } : {}),
      ...(escalatedThreadId ? { escalatedThreadId } : {}),
    });
    this.d.persistStates();
    this.d.emitChanged(triggerId, `fire_${outcome}`);

    if (!this.d.isClosed() && nextActive === 0 && q.length > 0 && item) {
      const nextFire = q.shift()!;
      st.queuedCount = q.length;
      if (q.length === 0) this.queues.delete(triggerId);
      void this.executeFireNow(item, nextFire);
    }
  }
}
