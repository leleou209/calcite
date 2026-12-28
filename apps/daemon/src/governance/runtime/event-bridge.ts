/**
 * Governance Runtime Event Bridge & Sanitized Turn Timeline.
 *
 * Owns:
 * - Sanitized JSONL `TurnTimeline` persistence & recent reads
 * - Graph SSE transient event emission (`GovernanceStreamEvent`)
 * - Waiting-child stall tracking & `detectStalledSubtrees` watchdog
 * - Stream `NodeHooksV2` construction for commander / ephemeral turns
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  canonicalJson,
  sha256Hex,
  type Governance as G,
  type NodeHooksV2,
} from "@calcite/contract";
import type { TurnTimelineEvent } from "../host.ts";
import type {
  DistributiveOmit,
  DomainEntry,
  GovernanceStreamEvent,
  StalledSubtreeReport,
  Team,
  TurnTimelineEntry,
} from "./types.ts";

export function timelineDomainHash(domain: G.Domain): string {
  return sha256Hex(canonicalJson([domain.rootGraphId, domain.branchId])).slice(0, 32);
}

/** 脱敏时间线：只记录标识、相对耗时、用量与结果，不写提示词/凭据/模型私有推理。 */
export class TurnTimeline {
  private readonly dir: string;
  private readonly now: () => number;
  private readonly startedAt: number;

  constructor(dir: string, now: () => number) {
    this.dir = dir;
    this.now = now;
    this.startedAt = now();
  }

  filePath(domain: G.Domain): string {
    return join(this.dir, `${timelineDomainHash(domain)}.jsonl`);
  }

  record(event: TurnTimelineEvent & { relMs: number }): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      // 统一脱敏：错误消息可能夹带 provider 回包，绝不把凭据写入时间线。
      const line = canonicalJson({ ...event, relMs: event.relMs })
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
        .replace(/(sk-[A-Za-z0-9_-]{8,})/g, "[REDACTED]")
        .replace(/((?:api[_-]?key|token|secret)\s*[:=]\s*)([^\s,;'"`]{6,})/gi, "$1[REDACTED]");
      appendFileSync(
        this.filePath({ rootGraphId: event.domain.rootGraphId, branchId: event.domain.branchId }),
        line + "\n",
        "utf8",
      );
    } catch {
      /* 时间线失败不能阻断治理调度 */
    }
  }

  event(event: DistributiveOmit<TurnTimelineEvent, "at" | "relMs">): TurnTimelineEvent & { relMs: number } {
    const at = this.now();
    return { ...event, at, relMs: Math.max(0, at - this.startedAt) } as TurnTimelineEvent & { relMs: number };
  }

  readRecent(input: {
    rootGraphId: string;
    branchId: string;
    orderId?: string;
    limit?: number;
  }): TurnTimelineEntry[] {
    const filePath = this.filePath({ rootGraphId: input.rootGraphId, branchId: input.branchId });
    if (!existsSync(filePath)) return [];
    const rawLimit = input.limit ?? 50;
    const limit = Math.max(1, Math.min(200, Number.isSafeInteger(rawLimit) ? rawLimit : 50));
    let text: string;
    try {
      text = readFileSync(filePath, "utf8");
    } catch {
      return [];
    }
    const entries: TurnTimelineEntry[] = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as TurnTimelineEntry;
        if (!parsed || typeof parsed !== "object") continue;
        if (input.orderId !== undefined && parsed.orderId !== input.orderId) continue;
        entries.push(parsed);
      } catch {
        /* 容忍崩溃截断的半行尾记录 */
      }
    }
    return entries.length > limit ? entries.slice(-limit) : entries;
  }
}

export interface GovernanceEventBridgeOptions {
  timelineDir: string;
  now: () => number;
  onGovernanceStreamEvent?: (event: GovernanceStreamEvent) => void;
}

export class GovernanceEventBridge {
  readonly timeline: TurnTimeline;
  private readonly now: () => number;
  private readonly onStreamCallback?: (event: GovernanceStreamEvent) => void;
  private streamForwarder?: (event: GovernanceStreamEvent) => void;
  private readonly waitingChildSince = new Map<string, number>();
  private readonly lastStallWarnedRev = new Map<string, number>();

  constructor(opts: GovernanceEventBridgeOptions) {
    this.now = opts.now;
    this.onStreamCallback = opts.onGovernanceStreamEvent;
    this.timeline = new TurnTimeline(opts.timelineDir, opts.now);
  }

  /** SW-2：挂载图 SSE 瞬时流式事件转发器（幂等覆盖单槽，不产生重复扇出）。 */
  setStreamForwarder(forwarder: ((event: GovernanceStreamEvent) => void) | undefined): void {
    this.streamForwarder = forwarder;
  }

  /** SW-2：发送瞬时指挥官/临时工人流式与告警事件到图 SSE 通道（绝不写入 commits.jsonl）。 */
  emitStreamEvent(event: GovernanceStreamEvent): void {
    try {
      this.onStreamCallback?.(event);
    } catch {
      /* 流式观测异常不得打断治理调度 */
    }
    try {
      this.streamForwarder?.(event);
    } catch {
      /* 转发失败不得打断治理调度 */
    }
  }

  onTurnEvent(event: TurnTimelineEvent): void {
    const watchKey = `${canonicalJson([event.domain.rootGraphId, event.domain.branchId])}::${event.orderId}`;
    if (event.type === "park" && event.reason === "waiting-child") {
      if (!this.waitingChildSince.has(watchKey)) {
        this.waitingChildSince.set(watchKey, event.at);
      }
    } else if (event.type === "claim") {
      this.waitingChildSince.delete(watchKey);
      this.lastStallWarnedRev.delete(watchKey);
    }
    this.timeline.record(this.timeline.event(event));
  }

  timelinePath(domain: G.Domain): string {
    return this.timeline.filePath(domain);
  }

  readTimeline(input: {
    rootGraphId: string;
    branchId: string;
    orderId?: string;
    limit?: number;
  }): TurnTimelineEntry[] {
    return this.timeline.readRecent(input);
  }

  trackWaitingChildren(
    domain: G.Domain,
    orders: ReadonlyMap<string, G.OrderWrite>,
    nowMs = this.now(),
  ): void {
    const dKey = canonicalJson([domain.rootGraphId, domain.branchId]);
    for (const write of orders.values()) {
      const order = write?.order;
      if (!order) continue;
      const watchKey = `${dKey}::${order.id}`;
      const waitingChildren =
        order.status === "running" &&
        order.hold === "waiting" &&
        write.steps.some((st) => st.status === "running" && st.execution?.kind === "child");
      if (waitingChildren) {
        if (!this.waitingChildSince.has(watchKey)) this.waitingChildSince.set(watchKey, nowMs);
      } else {
        this.waitingChildSince.delete(watchKey);
        this.lastStallWarnedRev.delete(watchKey);
      }
    }
  }

  createCommanderStreamHooks(
    domain: G.Domain,
    orderId: string,
    actor: G.Endpoint,
    extra?: { workerId?: string; ephemeral?: boolean },
  ): NodeHooksV2 {
    const meta = extra
      ? {
          ...(extra.workerId ? { workerId: extra.workerId } : {}),
          ...(extra.ephemeral ? { ephemeral: true } : {}),
        }
      : {};
    return {
      onStreamDelta: (p) => {
        this.emitStreamEvent({
          type: "governance_turn_delta",
          data: {
            rootGraphId: domain.rootGraphId,
            branchId: domain.branchId,
            orderId,
            actor,
            delta: p.delta,
            channel: p.channel,
            ...meta,
            at: this.now(),
          },
        });
      },
      onToolStart: (p) => {
        this.emitStreamEvent({
          type: "governance_tool_call",
          data: {
            rootGraphId: domain.rootGraphId,
            branchId: domain.branchId,
            orderId,
            actor,
            phase: "start",
            toolName: p.toolName,
            ...meta,
            at: this.now(),
          },
        });
      },
      onToolFinish: (p) => {
        this.emitStreamEvent({
          type: "governance_tool_call",
          data: {
            rootGraphId: domain.rootGraphId,
            branchId: domain.branchId,
            orderId,
            actor,
            phase: "end",
            toolName: p.toolName,
            ok: !p.isError,
            ...meta,
            at: this.now(),
          },
        });
      },
    };
  }

  /**
   * SW-2：轻量级停滞子树扫描：检测停泊在 `waiting-child` 超过阈值且全部子单均非活跃/阻塞的父任务，
   * 写入脱敏时间线并广播 `governance_stall_warning` 图通道瞬时告警。
   */
  async detectStalledSubtrees(
    entries: ReadonlyMap<string, DomainEntry>,
    activeTurnOrderIds: ReadonlySet<string>,
    nowMs = this.now(),
    thresholdMs = 300_000,
  ): Promise<StalledSubtreeReport[]> {
    const reports: StalledSubtreeReport[] = [];
    const safeThreshold = Math.max(0, Number.isFinite(thresholdMs) ? thresholdMs : 300_000);

    for (const [dKey, entry] of entries.entries()) {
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
      for (const write of snap.orders.values()) {
        const order = write.order;
        const watchKey = `${dKey}::${order.id}`;
        const childSteps = write.steps.filter(
          (st) => st.status === "running" && st.execution?.kind === "child",
        );
        if (order.status !== "running" || order.hold !== "waiting" || childSteps.length === 0) {
          this.waitingChildSince.delete(watchKey);
          this.lastStallWarnedRev.delete(watchKey);
          continue;
        }
        const waitingStepIds = childSteps.map((st) => st.id);
        const childStatuses: Array<{ orderId: string; status: string; hold?: string }> = [];
        let allInactiveOrBlocked = true;
        for (const st of childSteps) {
          const childId = (st.execution as { kind: "child"; orderId: string }).orderId;
          const childWrite = snap.orders.get(childId);
          const child = childWrite?.order;
          if (!child) {
            childStatuses.push({ orderId: childId, status: "missing" });
            continue;
          }
          childStatuses.push({
            orderId: childId,
            status: child.status,
            ...(child.hold !== undefined ? { hold: child.hold } : {}),
          });
          const childActive =
            activeTurnOrderIds.has(childId) ||
            ((child.status === "issued" || child.status === "running") &&
              (child.hold === undefined ||
                (child.hold === "waiting" &&
                  childWrite!.steps.some((cs) => cs.status === "running" && cs.execution?.kind === "run"))));
          if (childActive) {
            allInactiveOrBlocked = false;
          }
        }
        if (!allInactiveOrBlocked) {
          this.waitingChildSince.delete(watchKey);
          continue;
        }
        const since = this.waitingChildSince.get(watchKey);
        if (since === undefined) {
          this.waitingChildSince.set(watchKey, nowMs);
          if (safeThreshold > 0) continue;
        }
        const stalledMs = Math.max(0, nowMs - (since ?? nowMs));
        if (stalledMs < safeThreshold) continue;
        const report: StalledSubtreeReport = {
          rootGraphId: entry.domain.rootGraphId,
          branchId: entry.domain.branchId,
          orderId: order.id,
          actor: order.assignee,
          stalledMs,
          waitingStepIds,
          childStatuses,
        };
        reports.push(report);
        if (this.lastStallWarnedRev.get(watchKey) !== order.revision) {
          this.lastStallWarnedRev.set(watchKey, order.revision);
          this.onTurnEvent({
            domain: entry.domain,
            orderId: order.id,
            attempt: order.attempt,
            lease: 0,
            actor: order.assignee,
            at: nowMs,
            type: "tool",
            tool: "stall-watchdog",
            ok: false,
            durationMs: stalledMs,
            wrote: false,
            error: `waiting-child stalled ${stalledMs}ms (${waitingStepIds.join(",")})`,
          });
          this.emitStreamEvent({
            type: "governance_stall_warning",
            data: {
              ...report,
              at: nowMs,
            },
          });
        }
      }
    }
    return reports;
  }

  clear(): void {
    this.waitingChildSince.clear();
    this.lastStallWarnedRev.clear();
  }
}
