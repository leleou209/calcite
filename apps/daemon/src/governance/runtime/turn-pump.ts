/**
 * Governance Runtime Domain Turn Pump & Peer Board Wakeup Scheduler.
 *
 * Owns:
 * - Per-domain serialized dispatch queues (`DomainEntry` map)
 * - Idle backoff, assistant-busy backoff, domain discovery & startup recovery
 * - Commit sequence tracking (`afterCommit` -> `governance_changed` + prearranged checks)
 * - Immediate Peer Board Wakeup (wakes waiting siblings & live-steers in-flight sibling sessions)
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex, type Governance as G } from "@calcite/contract";
import type { AssistantService } from "@calcite/copilot";
import { isQuotaExhaustedError } from "@calcite/node-agent";
import type { TeamTurn } from "../host.ts";
import {
  AdaptiveConcurrencyController,
  resolveCommanderDiffusionPolicy,
} from "../load-balancer.ts";
import type { GovernanceEventBridge } from "./event-bridge.ts";
import { domainKey } from "./model-fallback.ts";
import type { GovernanceQuotaGate } from "./quota-gate.ts";
import type { CommanderSessionPool } from "./session-pool.ts";
import { isOrderInactiveForExecution } from "./turn-executor.ts";
import type {
  BoardPostWakePayload,
  DomainEntry,
  GovernanceRuntimeDeps,
  StalledSubtreeReport,
  Team,
} from "./types.ts";

export const DEFAULT_STALL_WATCHDOG_INTERVAL_MS = 30_000;
export const DEFAULT_STALL_THRESHOLD_MS = 300_000;

export interface GovernanceTurnPumpOptions {
  deps: GovernanceRuntimeDeps;
  enabled: boolean;
  assistantBusyBackoffMs: number;
  now: () => number;
  getAssistantService: () => AssistantService | undefined;
  handleTurn: (domain: G.Domain, turn: TeamTurn, team: Team) => Promise<void>;
  report: (error: unknown, context: string) => void;
  eventBridge: GovernanceEventBridge;
  quotaGate: GovernanceQuotaGate;
  sessionPool: CommanderSessionPool;
  /** GV-3: Live stall-watchdog sweep interval in ms (default: 30_000). */
  stallWatchdogIntervalMs?: number;
  /** GV-3: Waiting-child stall threshold in ms (default: 300_000). */
  stallThresholdMs?: number;
  /** GV-3: Optional escalation / notification callback invoked whenever stalled subtrees are detected. */
  onStallDetected?: (reports: readonly StalledSubtreeReport[]) => void | Promise<void>;
  /** GV-3: Optional auto-nudge waking stalled domains when deadlocked subtrees are detected. */
  autoNudgeOnStall?: boolean;
}

export class GovernanceTurnPump {
  private readonly deps: GovernanceRuntimeDeps;
  readonly enabled: boolean;
  private readonly assistantBusyBackoffMs: number;
  private readonly now: () => number;
  private readonly getAssistantService: () => AssistantService | undefined;
  private readonly handleTurn: (domain: G.Domain, turn: TeamTurn, team: Team) => Promise<void>;
  private readonly report: (error: unknown, context: string) => void;
  private readonly eventBridge: GovernanceEventBridge;
  private readonly quotaGate: GovernanceQuotaGate;
  private readonly sessionPool: CommanderSessionPool;
  private readonly stallWatchdogIntervalMs: number;
  private readonly stallThresholdMs: number;
  private readonly onStallDetected?: (reports: readonly StalledSubtreeReport[]) => void | Promise<void>;
  private readonly autoNudgeOnStall: boolean;

  readonly entries = new Map<string, DomainEntry>();
  readonly concurrency: AdaptiveConcurrencyController;
  private readonly assistantBusyUntil = new Map<string, number>();
  private readonly steeredBoardKeys = new Set<string>();
  private stallTimer?: ReturnType<typeof setTimeout>;
  private stallSweepRunning = false;
  stopped = false;

  constructor(opts: GovernanceTurnPumpOptions) {
    this.deps = opts.deps;
    this.enabled = opts.enabled;
    this.assistantBusyBackoffMs = opts.assistantBusyBackoffMs;
    this.now = opts.now;
    this.getAssistantService = opts.getAssistantService;
    this.handleTurn = opts.handleTurn;
    this.report = opts.report;
    this.eventBridge = opts.eventBridge;
    this.quotaGate = opts.quotaGate;
    this.sessionPool = opts.sessionPool;
    this.stallWatchdogIntervalMs =
      typeof opts.stallWatchdogIntervalMs === "number" && Number.isFinite(opts.stallWatchdogIntervalMs) && opts.stallWatchdogIntervalMs >= 10
        ? Math.floor(opts.stallWatchdogIntervalMs)
        : DEFAULT_STALL_WATCHDOG_INTERVAL_MS;
    this.stallThresholdMs =
      typeof opts.stallThresholdMs === "number" && Number.isFinite(opts.stallThresholdMs) && opts.stallThresholdMs >= 0
        ? Math.floor(opts.stallThresholdMs)
        : DEFAULT_STALL_THRESHOLD_MS;
    this.onStallDetected = opts.onStallDetected;
    this.autoNudgeOnStall = opts.autoNudgeOnStall === true;
    this.concurrency = new AdaptiveConcurrencyController({ now: this.now });
  }

  /** Whether the periodic `.unref()`ed stall-watchdog timer is currently armed. */
  get stallWatchdogActive(): boolean {
    return this.stallTimer !== undefined;
  }

  entry(domain: G.Domain): DomainEntry {
    const key = domainKey(domain);
    let entry = this.entries.get(key);
    if (entry === undefined) {
      entry = {
        domain: { rootGraphId: domain.rootGraphId, branchId: domain.branchId },
        lastSeq: -1,
        recovered: false,
        queue: Promise.resolve(),
        running: false,
        wakePending: false,
        forceWake: false,
        idleMs: 120,
      };
      this.entries.set(key, entry);
    }
    return entry;
  }

  team(domain: G.Domain): Promise<Team> {
    const entry = this.entry(domain);
    if (entry.team === undefined) {
      const opened = this.deps.teams().forDomain(entry.domain);
      entry.team = opened;
      opened.catch(() => {
        if (entry.team === opened) {
          entry.team = undefined;
          entry.recovered = false;
          entry.lastSeq = -1;
        }
      });
    }
    return entry.team;
  }

  /** 单域串行：所有 team.dispatch 都从这里进入。 */
  enqueue<T>(domain: G.Domain, task: () => Promise<T>): Promise<T> {
    const entry = this.entry(domain);
    const next = entry.queue.then(task, task);
    entry.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  markAssistantBusy(domain: G.Domain): void {
    this.assistantBusyUntil.set(domainKey(domain), this.now() + this.assistantBusyBackoffMs);
  }

  clearAssistantBusy(domain: G.Domain): void {
    this.assistantBusyUntil.delete(domainKey(domain));
  }

  private assistantThreadBusy(domain: G.Domain): boolean {
    const service = this.getAssistantService();
    if (service === undefined) return false;
    try {
      return service.listThreads(domain.rootGraphId)
        .some((thread) => service.isThreadBusy(thread.threadId));
    } catch {
      return false;
    }
  }

  private hasAssistantThread(domain: G.Domain): boolean {
    const service = this.getAssistantService();
    if (service === undefined) return false;
    try {
      return service.listThreads(domain.rootGraphId).length > 0;
    } catch {
      return false;
    }
  }

  schedule(entry: DomainEntry, delayMs: number): void {
    if (this.stopped || !this.enabled) return;
    if (entry.timer !== undefined) {
      if (delayMs > 0) return;
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void this.tick(entry);
    }, Math.max(0, delayMs));
    entry.timer.unref?.();
  }

  scheduleDomain(domain: G.Domain, delayMs: number): void {
    this.schedule(this.entry(domain), delayMs);
  }

  private async tick(entry: DomainEntry): Promise<void> {
    if (this.stopped || !this.enabled) return;
    if (entry.running) {
      entry.wakePending = true;
      return;
    }
    entry.running = true;
    entry.wakePending = false;
    const forceWake = entry.forceWake;
    entry.forceWake = false;
    let progressed = 0;
    try {
      if (this.hasAssistantThread(entry.domain)) {
        if (!entry.recovered) await this.recover(entry);
        progressed = await this.pump(entry.domain, forceWake);
      }
    } catch (err) {
      this.report(err, `dispatch:${domainKey(entry.domain)}`);
    } finally {
      entry.running = false;
    }
    if (this.stopped) return;
    let teamForCheck: Team | undefined;
    if (entry.team && this.quotaGate.getBlockedQuotaScopes(entry.domain).length > 0) {
      try {
        teamForCheck = await entry.team;
      } catch {
        teamForCheck = undefined;
      }
    }
    if (this.quotaGate.isDomainQuotaBlocked(entry.domain, teamForCheck)) return;
    const busyUntil = this.assistantBusyUntil.get(domainKey(entry.domain)) ?? 0;
    if (busyUntil > this.now()) {
      this.schedule(entry, busyUntil - this.now());
      return;
    }
    entry.idleMs = progressed > 0 ? 40 : Math.min(Math.max(120, entry.idleMs * 2), 2_000);
    this.schedule(entry, entry.wakePending ? 0 : entry.idleMs);
  }

  private recover(entry: DomainEntry): Promise<void> {
    return this.enqueue(entry.domain, async () => {
      const team = await this.team(entry.domain);
      await team.recover();
      entry.recovered = true;
      this.afterCommit(entry.domain, team);
    });
  }

  private domainParallelism(domain: G.Domain, team: Team): number {
    try {
      const orders = team.snapshot?.()?.orders;
      if (!orders || typeof orders.values !== "function") return 1;
      let maxPar = 1;
      let backpressureEnabled = true;
      let topology;
      try {
        topology = this.deps.packageStore().loadTopology(domain.rootGraphId);
      } catch {
        topology = undefined;
      }
      const prefabs = this.deps.prefabs();
      for (const write of orders.values()) {
        const order = write?.order;
        if (!order) continue;
        if (order.status !== "issued" && order.status !== "running") continue;
        const p = order.limits?.parallelism;
        if (typeof p === "number" && Number.isSafeInteger(p) && p > maxPar) {
          maxPar = p;
        }
        const diffusion = resolveCommanderDiffusionPolicy(topology, prefabs, order.assignee);
        if (
          diffusion &&
          typeof diffusion.maxConcurrency === "number" &&
          Number.isSafeInteger(diffusion.maxConcurrency) &&
          diffusion.maxConcurrency > maxPar
        ) {
          maxPar = diffusion.maxConcurrency;
        }
        if (diffusion?.backpressure === false) {
          backpressureEnabled = false;
        }
      }
      return this.concurrency.computeLimit({
        configuredMax: maxPar,
        backpressureEnabled,
        activeCooldownScopes: this.quotaGate.getBlockedQuotaScopes(domain).length,
        availability: this.deps.availability,
      });
    } catch {
      return 1;
    }
  }

  pump(domain: G.Domain, forceWake = false): Promise<number> {
    return this.enqueue(domain, async () => {
      if (!this.hasAssistantThread(domain)) return 0;
      const busyUntil = this.assistantBusyUntil.get(domainKey(domain)) ?? 0;
      if (busyUntil > this.now()) return 0;
      if (this.assistantThreadBusy(domain)) {
        this.markAssistantBusy(domain);
        return 0;
      }
      this.clearAssistantBusy(domain);
      const team = await this.team(domain);
      if (this.quotaGate.isDomainQuotaBlocked(domain, team)) return 0;
      const claimLimit = this.domainParallelism(domain, team);
      let claimed = 0;
      try {
        await team.dispatch(async (turn) => {
          claimed++;
          try {
            await this.handleTurn(domain, turn, team);
            if (turn.meter.deferred && turn.meter.deferReason === "shared_quota_exhausted") {
              this.concurrency.recordOutcome("rate_limit");
            } else {
              this.concurrency.recordOutcome("ok");
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (isQuotaExhaustedError(err) || /\b429\b|rate.?limit|quota/i.test(msg)) {
              this.concurrency.recordOutcome("rate_limit");
            } else {
              this.concurrency.recordOutcome("error");
            }
            throw err;
          }
        }, claimLimit, { wake: forceWake });
      } finally {
        this.afterCycle(domain, team, claimed);
      }
      return claimed;
    });
  }

  afterCycle(domain: G.Domain, team: Team, claimed: number): void {
    this.afterCommit(domain, team);
    if (claimed > 0 && !this.quotaGate.isDomainQuotaBlocked(domain, team)) {
      this.schedule(this.entry(domain), 0);
    }
  }

  afterCommit(domain: G.Domain, team: Team): void {
    const entry = this.entry(domain);
    let snapshot: ReturnType<Team["snapshot"]>;
    try {
      snapshot = team.snapshot();
    } catch (err) {
      this.report(err, `snapshot:${domainKey(domain)}`);
      return;
    }
    if (snapshot.orders && typeof snapshot.orders.get === "function") {
      this.sessionPool.pruneRetainedExecutors(snapshot.orders, isOrderInactiveForExecution);
      this.eventBridge.trackWaitingChildren(domain, snapshot.orders, this.now());
      let hasActive = false;
      for (const write of snapshot.orders.values()) {
        if (write?.order && (write.order.status === "issued" || write.order.status === "running")) {
          hasActive = true;
          break;
        }
      }
      if (hasActive) this.ensureStallWatchdog();
    }
    const seq = snapshot.receipts.size;
    if (seq <= entry.lastSeq) {
      if (entry.lastSeq < 0) entry.lastSeq = seq;
      return;
    }
    entry.lastSeq = seq;
    const last = [...snapshot.receipts.values()].at(-1)?.receipt;
    if (last === undefined) return;
    try {
      this.deps.publish({
        rootGraphId: domain.rootGraphId,
        branchId: domain.branchId,
        seq,
        orderId: last.orderId,
        revision: last.revision,
      });
    } catch (err) {
      this.report(err, `publish:${domainKey(domain)}`);
    }
    try {
      const evaluated = typeof (team as { evaluateAllPrearranged?: () => Record<string, { unlocked: unknown[] }> }).evaluateAllPrearranged === "function"
        ? (team as { evaluateAllPrearranged: () => Record<string, { unlocked: unknown[] }> }).evaluateAllPrearranged()
        : undefined;
      if (
        evaluated &&
        Object.values(evaluated).some((r) => r.unlocked.length > 0) &&
        !this.quotaGate.isDomainQuotaBlocked(domain, team)
      ) {
        this.schedule(this.entry(domain), 0);
      }
    } catch {
      /* 预安排复核失败不能打断提交后通知 */
    }
  }

  /**
   * Peer Board Wakeup：当指挥官或助手发帖并 `@sibling` / `@all` 时，
   * 1) 对当前已在途的兄弟指挥官会话实时 `steerLiveSession` 注入看板消息（按 messageId+orderId 去重）；
   * 2) 立刻唤醒该域调度泵（0ms），让处于等待/空闲态的目标指挥官立即领取 PeerMail。
   */
  handleBoardPostWake(domain: G.Domain, payload: BoardPostWakePayload): void {
    const wokenOrderIds = payload.wokenOrderIds ?? [];
    if (wokenOrderIds.length > 0) {
      const entry = this.entries.get(domainKey(domain));
      if (entry?.team) {
        void entry.team.then((team) => {
          const snapshot = team.snapshot?.();
          const orders = snapshot?.orders;
          if (!orders) return;
          const resolvedMsg = payload.message?.body
            ? payload.message
            : payload.message?.id
              ? snapshot.boardMessages?.find((m) => m.id === payload.message?.id)
              : undefined;
          const msgId = resolvedMsg?.id ?? payload.message?.id;
          const fromLabel = resolvedMsg?.from?.label?.trim() || "peer";
          const msgKind = resolvedMsg?.kind?.trim() || "update";
          const body = resolvedMsg?.body?.trim() || "";
          const formatted = body
            ? `[Board @${fromLabel} (${msgKind})]: ${body}`
            : `[Board @${fromLabel} (${msgKind})]`;

          for (const targetOrderId of wokenOrderIds) {
            const target = orders.get(targetOrderId)?.order;
            if (!target || isOrderInactiveForExecution(target)) continue;
            const dedupeKey = msgId ? `${msgId}::${targetOrderId}` : undefined;
            if (dedupeKey && this.steeredBoardKeys.has(dedupeKey)) continue;
            const steered = this.sessionPool.steerLiveSession(
              domain,
              targetOrderId,
              target.attempt,
              formatted,
            );
            if (steered) {
              if (dedupeKey) {
                this.steeredBoardKeys.add(dedupeKey);
                if (this.steeredBoardKeys.size > 500) {
                  const oldest = this.steeredBoardKeys.values().next().value;
                  if (oldest !== undefined) this.steeredBoardKeys.delete(oldest);
                }
              }
              this.eventBridge.onTurnEvent({
                domain,
                orderId: targetOrderId,
                attempt: target.attempt,
                lease: 0,
                actor: target.assignee,
                at: this.now(),
                type: "tool",
                tool: "board-peer-steer",
                ok: true,
                durationMs: 0,
                wrote: false,
                actionId: msgId ?? "board:live",
              });
            }
          }
        }).catch(() => undefined);
      }
    }
    this.wake(domain);
  }

  wake(domain?: G.Domain): void {
    if (this.stopped || !this.enabled) return;
    if (domain !== undefined) {
      const entry = this.entry(domain);
      this.clearAssistantBusy(domain);
      entry.forceWake = true;
      this.schedule(entry, 0);
      this.ensureStallWatchdog();
      return;
    }
    for (const entry of this.entries.values()) {
      this.clearAssistantBusy(entry.domain);
      entry.forceWake = true;
      this.schedule(entry, 0);
    }
    if (this.entries.size > 0) this.ensureStallWatchdog();
  }

  /** GV-3: Arm lightweight `.unref()`ed stall-watchdog sweep whenever active domains exist. */
  ensureStallWatchdog(): void {
    if (this.stopped || !this.enabled || this.stallTimer !== undefined || this.entries.size === 0) return;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = undefined;
      void this.runStallWatchdogSweep();
    }, this.stallWatchdogIntervalMs);
    this.stallTimer.unref?.();
  }

  private async hasActiveOrdersAcrossEntries(): Promise<boolean> {
    for (const entry of this.entries.values()) {
      if (!entry.team) continue;
      let team: Team;
      try {
        team = await entry.team;
      } catch {
        continue;
      }
      let snap: ReturnType<Team["snapshot"]>;
      try {
        snap = team.snapshot();
      } catch {
        continue;
      }
      if (!snap?.orders) continue;
      for (const write of snap.orders.values()) {
        if (write?.order && (write.order.status === "issued" || write.order.status === "running")) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * GV-3: Execute one stall-watchdog sweep via `eventBridge.detectStalledSubtrees`,
   * invoking optional escalation callback / auto-nudge and re-arming while active orders remain.
   */
  async runStallWatchdogSweep(
    nowMs = this.now(),
    thresholdMs = this.stallThresholdMs,
  ): Promise<StalledSubtreeReport[]> {
    if (this.stopped || this.stallSweepRunning) return [];
    this.stallSweepRunning = true;
    let reports: StalledSubtreeReport[] = [];
    let keepArmed = false;
    try {
      keepArmed = await this.hasActiveOrdersAcrossEntries();
      if (keepArmed) {
        reports = await this.eventBridge.detectStalledSubtrees(
          this.entries,
          this.sessionPool.activeTurnOrderIds(),
          nowMs,
          thresholdMs,
        );
        if (reports.length > 0) {
          if (this.onStallDetected) {
            try {
              await this.onStallDetected(reports);
            } catch (err) {
              this.report(err, "stall-watchdog:callback");
            }
          }
          if (this.autoNudgeOnStall) {
            const seenDomains = new Set<string>();
            for (const rep of reports) {
              const dom: G.Domain = { rootGraphId: rep.rootGraphId, branchId: rep.branchId };
              const dKey = domainKey(dom);
              if (seenDomains.has(dKey)) continue;
              seenDomains.add(dKey);
              this.scheduleDomain(dom, 0);
            }
          }
        }
      }
    } catch (err) {
      this.report(err, "stall-watchdog:sweep");
    } finally {
      this.stallSweepRunning = false;
      if (keepArmed && !this.stopped && this.enabled) {
        this.ensureStallWatchdog();
      }
    }
    return reports;
  }

  async discover(): Promise<void> {
    const workspaceDir = this.deps.workspaceDir();
    const root = join(workspaceDir, ".calcite", "governance", "v1");
    if (!existsSync(root)) return;
    for (const graph of this.deps.catalog().listGraphs()) {
      const graphId = graph.graphId;
      let branches: string[] = ["main"];
      try {
        branches = this.deps.archive().listBranches(graphId).branches.map((branch) => branch.id);
      } catch {
        /* 分支索引损坏时只尝试 main */
      }
      for (const branchId of new Set([...branches, "main"])) {
        const hash = sha256Hex(JSON.stringify([graphId, branchId]));
        if (!existsSync(join(root, hash, "commits.jsonl"))) continue;
        this.entry({ rootGraphId: graphId, branchId });
      }
    }
  }

  async start(): Promise<void> {
    if (this.stopped || !this.enabled) return;
    await this.discover().catch((err) => this.report(err, "discover"));
    this.wake();
  }

  close(): void {
    this.stopped = true;
    if (this.stallTimer !== undefined) {
      clearTimeout(this.stallTimer);
      this.stallTimer = undefined;
    }
    for (const entry of this.entries.values()) {
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
    }
    this.entries.clear();
    this.assistantBusyUntil.clear();
    this.steeredBoardKeys.clear();
  }

  dispose(): void {
    this.close();
  }
}
