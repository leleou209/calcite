/**
 * DemoDaemon domain handlers — demo-events-run.
 */
import type {
  NodeTimingSpan,
  RunEfficiencyMetrics,
  RunView,
  SlotEntry,
} from "../../types.ts";

import type { TransportEvent } from "../transport.ts";

import {
  clone,
  notFound,
  now,
} from "./demo-constants.ts";

import { node } from "./demo-seed-graphs.ts";

import type { DemoDaemonState } from "./demo-state.ts";

export function emitGraphEvent(d: DemoDaemonState, graphId: string, type: string, data: Record<string, unknown>): void {
    const seq = (d.graphSeqs.get(graphId) ?? 0) + 1;
    d.graphSeqs.set(graphId, seq);
    const listeners = d.graphListeners.get(graphId);
    if (!listeners || listeners.size === 0) return;
    const event: TransportEvent = {
      seq,
      type,
      timestamp: Date.now(),
      data,
    };
    for (const listener of [...listeners]) {
      listener(clone(event));
    }
  }

export function emitRunEvent(d: DemoDaemonState, 
    runId: string,
    type: string,
    data: Record<string, unknown>,
    nodeId?: string,
  ): TransportEvent {
    const events = d.runEvents.get(runId) ?? [];
    const lastSeq = events.length > 0 ? events[events.length - 1]!.seq : 0;
    const event: TransportEvent = {
      seq: lastSeq + 1,
      type,
      ...(nodeId !== undefined ? { nodeId } : {}),
      timestamp: Date.now(),
      data,
    };
    events.push(event);
    d.runEvents.set(runId, events);
    const listeners = d.runListeners.get(runId);
    if (listeners && listeners.size > 0) {
      for (const sub of [...listeners]) {
        if (event.seq > sub.afterSeq && !sub.delivered.has(event.seq)) {
          sub.delivered.add(event.seq);
          sub.onEvent(clone(event));
        }
      }
    }
    return event;
  }

export function pauseRun(d: DemoDaemonState, p: Record<string, unknown>): { ok: true; runId: string; status: RunView["status"] } {
    const runId = String(p.runId ?? "");
    const run = d.runs.get(runId);
    if (!run) throw notFound(`运行不存在：${runId}`);
    run.status = "paused";
    d.runUpdatedAt.set(runId, Date.now());
    emitRunEvent(d, runId, "run_paused", { runId, reason: "rpc_pause" });
    return { ok: true, runId, status: run.status };
  }

export function resumeRun(d: DemoDaemonState, p: Record<string, unknown>): { ok: true; runId: string; status: RunView["status"] } {
    const runId = String(p.runId ?? "");
    const run = d.runs.get(runId);
    if (!run) throw notFound(`运行不存在：${runId}`);
    run.status = "running";
    delete run.finalReason;
    d.runUpdatedAt.set(runId, Date.now());
    const extraBudget =
      typeof p.grantExtraBudgetUsd === "number" && Number.isFinite(p.grantExtraBudgetUsd) && p.grantExtraBudgetUsd > 0
        ? p.grantExtraBudgetUsd
        : undefined;
    emitRunEvent(d, runId, "run_resumed", {
      runId,
      ...(extraBudget !== undefined ? { grantExtraBudgetUsd: extraBudget } : {}),
    });
    return { ok: true, runId, status: run.status };
  }

export function cancelRun(d: DemoDaemonState, p: Record<string, unknown>): { ok: true; runId: string; status: RunView["status"] } {
    const runId = String(p.runId ?? "");
    const run = d.runs.get(runId);
    if (!run) throw notFound(`运行不存在：${runId}`);
    run.status = "cancelled";
    run.finalReason = "cancelled";
    d.runUpdatedAt.set(runId, Date.now());
    for (const gate of d.gates) {
      if (gate.runId === runId && gate.status === "pending") {
        gate.status = "expired";
      }
    }
    emitRunEvent(d, runId, "run_cancelled", { runId, reason: "rpc_cancel" });
    return { ok: true, runId, status: run.status };
  }

export function computeRunMetrics(d: DemoDaemonState, run: RunView): RunEfficiencyMetrics {
    const events = [...(d.runEvents.get(run.runId) ?? [])]
      .filter((event) => event.ephemeral !== true)
      .sort((a, b) => a.seq - b.seq);
    const runStartedAt = events.find((event) => event.type === "run_started")?.timestamp ?? events[0]?.timestamp ?? 0;
    const runEndedAt = events.find((event) => event.type === "run_ended")?.timestamp ?? events.at(-1)?.timestamp ?? runStartedAt;
    const graph = d.graphs.get(run.graphId);
    const entries = d.slotEntries.get(run.graphId) ?? {};
    const slotOf = (nodeUid: string, entry: number): SlotEntry | undefined => {
      const exact = (entries[nodeUid] ?? []).find((item) => item.entry === entry);
      return exact ?? (entries[nodeUid] ?? [])[(entries[nodeUid] ?? []).length - 1];
    };
    const kindOf = (nodeUid: string): string => graph?.nodes[nodeUid]?.primitive ?? "worker";
    const round2 = (value: number): number => Math.round(value * 100) / 100;
    const round4 = (value: number): number => Math.round(value * 10000) / 10000;

    const makeSpan = (
      nodeUid: string,
      entry: number,
      startedAt: number,
      finishedAt: number,
      status: NodeTimingSpan["status"],
    ): NodeTimingSpan => {
      const slot = slotOf(nodeUid, entry);
      let durationMs = Math.max(0, finishedAt - startedAt);
      if (durationMs === 0 && status !== "cached" && Number(slot?.cost?.durationMs ?? 0) > 0) {
        durationMs = Number(slot?.cost?.durationMs);
        finishedAt = startedAt + durationMs;
      }
      return {
        nodeUid,
        entry,
        kind: kindOf(nodeUid),
        startedAt,
        finishedAt,
        durationMs,
        status,
        costUsd: Number(slot?.cost?.estimatedUsd ?? 0),
        tokensIn: Number(slot?.cost?.inputTokens ?? 0),
        tokensOut: Number(slot?.cost?.outputTokens ?? 0),
        cacheReadTokens: Number(slot?.cost?.cacheReadTokens ?? 0),
      };
    };

    const openStarts = new Map<string, number>();
    const spans: NodeTimingSpan[] = [];
    let cacheHitNodes = 0;
    let savedUsdEstimate = 0;
    let rejectRounds = 0;

    for (const event of events) {
      const uid = String(event.nodeId ?? "");
      if (!uid) continue;
      const data = (event.data ?? {}) as Record<string, unknown>;
      const entry = Number(data.entry ?? 0) || 0;
      const at = event.timestamp ?? runStartedAt;
      const key = `${uid}#${entry}`;
      if (event.type === "node_started") {
        openStarts.set(key, at);
        continue;
      }
      if (event.type === "node_cache_hit" || event.type === "node_pinned_hit") {
        const start = openStarts.get(key) ?? at;
        const span = makeSpan(uid, entry, start, at, "cached");
        span.durationMs = 0;
        span.finishedAt = span.startedAt;
        spans.push(span);
        cacheHitNodes += 1;
        savedUsdEstimate += Number(data.savedUsd ?? slotOf(uid, entry)?.cost?.estimatedUsd ?? 0);
        openStarts.delete(key);
        continue;
      }
      if (
        event.type === "node_completed" ||
        event.type === "node_rejected" ||
        event.type === "node_failed" ||
        event.type === "node_skipped" ||
        event.type === "node_bypassed"
      ) {
        const start = openStarts.get(key) ?? at;
        const status: NodeTimingSpan["status"] =
          event.type === "node_failed" ? "failed" : event.type === "node_skipped" ? "skipped" : "done";
        spans.push(makeSpan(uid, entry, start, at, status));
        if (event.type === "node_rejected") rejectRounds += 1;
        openStarts.delete(key);
      }
    }
    for (const [key, start] of openStarts) {
      const [uid, entryRaw] = key.split("#");
      spans.push(makeSpan(uid!, Number(entryRaw ?? 0), start, runEndedAt, "aborted"));
    }
    spans.sort((a, b) => a.startedAt - b.startedAt || a.nodeUid.localeCompare(b.nodeUid) || a.entry - b.entry);

    const totalDurationMs = Math.max(0, runEndedAt - runStartedAt);
    const intervals = spans
      .filter((span) => span.status !== "cached" && span.finishedAt > span.startedAt)
      .map((span) => [span.startedAt, span.finishedAt] as [number, number])
      .sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const [start, end] of intervals) {
      const last = merged[merged.length - 1];
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    const criticalPathMs = merged.reduce((sum, [start, end]) => sum + (end - start), 0);
    const sumNodeDurationMs = spans.reduce((sum, span) => sum + span.durationMs, 0);
    const totalCostUsd = round4(spans.reduce((sum, span) => sum + span.costUsd, 0));
    const totalTokens = spans.reduce((sum, span) => sum + span.tokensIn + span.tokensOut, 0);
    const totalCacheRead = spans.reduce((sum, span) => sum + span.cacheReadTokens, 0);
    const totalIn = spans.reduce((sum, span) => sum + span.tokensIn, 0);

    return {
      runId: run.runId,
      totalDurationMs,
      criticalPathMs,
      parallelSpeedup: totalDurationMs > 0 ? round2(sumNodeDurationMs / totalDurationMs) : 1,
      schedulerOverheadMs: Math.max(0, totalDurationMs - criticalPathMs),
      totalNodesExecuted: spans.filter((span) => span.status !== "cached").length,
      cacheHitNodes,
      savedUsdEstimate: round4(savedUsdEstimate),
      rejectRounds,
      totalCostUsd,
      totalTokens,
      cacheReadRatio: round4(totalCacheRead / Math.max(1, totalIn + totalCacheRead)),
      spans,
    };
  }

  /** W3-3：Demo 也发 `ephemeral: true` 的流式思考/文本与工具栈，完整演示实时流面板。 */

export function makeEphemeral(d: DemoDaemonState, run: RunView): TransportEvent[] {
    const at = Date.now();
    const frame = (type: string, nodeId: string, data: Record<string, unknown>): TransportEvent => ({
      seq: 0,
      ephemeral: true,
      type,
      nodeId,
      timestamp: at,
      data,
    });
    return [
      frame("node_stream_delta", "n_planner", { nodeUid: "n_planner", entry: 1, channel: "thinking", delta: "正在拆解需求并核对黑板 spec…", elapsedMs: 120, afterSeq: 3 }),
      frame("node_stream_delta", "n_planner", { nodeUid: "n_planner", entry: 1, channel: "text", delta: "1. 建立项目骨架\n2. 实现端口校验\n3. 补非法端口用例\n", elapsedMs: 240, afterSeq: 3 }),
      frame("tool_call_started", "n_engineer", { nodeUid: "n_engineer", entry: 1, traceId: "demo-trace-1", toolName: "write", argsSummary: "src/portcheck.ts", startedAt: at, afterSeq: 5 }),
      frame("node_stream_delta", "n_engineer", { nodeUid: "n_engineer", entry: 1, channel: "text", delta: "已写入 src/portcheck.ts，准备运行测试。", elapsedMs: 320, afterSeq: 5 }),
      frame("tool_call_finished", "n_engineer", { nodeUid: "n_engineer", entry: 1, traceId: "demo-trace-1", toolName: "write", isError: false, durationMs: 86, resultPreview: "written 42 lines", afterSeq: 6 }),
      frame("node_stream_delta", "n_inspector", { nodeUid: "n_inspector", entry: 1, channel: "thinking", delta: "逐条核对验收条款与测试证据…", elapsedMs: 410, afterSeq: 7 }),
      frame("node_stream_delta", "n_inspector", { nodeUid: "n_inspector", entry: 1, channel: "text", delta: "判定 REJECT：div 未处理除零。", elapsedMs: 520, afterSeq: 8 }),
    ];
  }

  /** W2-5：按 asOfSeq 纯函数投影（零写盘、字节级幂等）。 */

export function projectAsOf(d: DemoDaemonState, run: RunView, asOfSeq: number): RunView {
    const graph = d.graphs.get(run.graphId);
    const allNodes = graph ? Object.keys(graph.nodes) : run.nodes.map((node) => node.nodeUid);
    const statuses = new Map<string, RunView["nodes"][number]["status"]>(allNodes.map((uid) => [uid, "idle"]));
    const nodeEntry = new Map<string, number>();
    const nodeCost = new Map<string, number>();
    const blackboardAtSeq: NonNullable<RunView["blackboardAtSeq"]> = {};
    const artifacts: RunView["artifacts"] = [];
    const decisions: RunView["decisions"] = [];
    let runStatus: RunView["status"] = "running";
    let finalReason: RunView["finalReason"] | undefined;

    const events = (d.runEvents.get(run.runId) ?? []).filter((event) => event.seq <= asOfSeq);
    for (const event of events) {
      const uid = event.nodeId;
      const data = event.data ?? {};
      switch (event.type) {
        case "run_started":
          runStatus = "running";
          break;
        case "node_started":
          if (uid) statuses.set(uid, "running");
          if (uid && typeof data.entry === "number") nodeEntry.set(uid, data.entry);
          break;
        case "node_completed":
        case "node_bypassed":
        case "node_cache_hit":
        case "node_pinned_hit":
          if (uid) {
            statuses.set(uid, "complete");
            if (typeof data.entry === "number") nodeEntry.set(uid, data.entry);
            if (typeof data.costUsd === "number") nodeCost.set(uid, (nodeCost.get(uid) ?? 0) + data.costUsd);
          }
          break;
        case "node_rejected":
          if (uid) {
            statuses.set(uid, "complete");
            if (typeof data.entry === "number") nodeEntry.set(uid, data.entry);
            if (typeof data.costUsd === "number") nodeCost.set(uid, (nodeCost.get(uid) ?? 0) + data.costUsd);
            decisions.push({ nodeUid: uid, entry: Number(data.entry ?? 1), verdict: "REJECT", reason: String(data.reason ?? "") });
          }
          break;
        case "reject_reset": {
          const targets = Array.isArray(data.targets) ? (data.targets as string[]) : Array.isArray(data.chain) ? (data.chain as string[]) : [];
          for (const target of targets) if (statuses.get(target) !== "running") statuses.set(target, "idle");
          break;
        }
        case "node_failed":
        case "worktree_merge_conflict":
          if (uid) statuses.set(uid, "failed");
          break;
        case "node_pruned":
          if (uid) statuses.set(uid, "pruned");
          break;
        case "node_skipped":
          if (uid) statuses.set(uid, "skipped");
          break;
        case "gate_waiting":
          if (uid) statuses.set(uid, "waiting");
          runStatus = "waiting";
          break;
        case "gate_answered":
          if (uid) statuses.set(uid, "running");
          runStatus = [...statuses.values()].some((s) => s === "waiting") ? "waiting" : "running";
          break;
        case "blackboard_written": {
          const key = String(data.key ?? "");
          if (key) {
            blackboardAtSeq[key] = {
              value: data.value,
              version: Number(data.version ?? 1),
              ...(uid ? { updatedBy: uid } : {}),
            };
          }
          break;
        }
        case "artifact_written":
          if (typeof data.path === "string") {
            artifacts.push({
              path: data.path,
              version: Number(data.version ?? 1),
              producerNodeUid: uid ?? "",
            });
          }
          break;
        case "budget_exceeded":
          runStatus = "waiting";
          break;
        case "run_pausing":
        case "run_paused":
          runStatus = "paused";
          break;
        case "run_resumed":
          runStatus = "running";
          break;
        case "run_cancelled":
          runStatus = "cancelled";
          break;
        case "run_ended":
          runStatus = (data.status as RunView["status"] | undefined) ?? run.status;
          if (typeof data.finalReason === "string") {
            finalReason = data.finalReason as RunView["finalReason"];
          }
          break;
        default:
          break;
      }
    }

    const nodes: RunView["nodes"] = allNodes.map((uid) => {
      const previous = run.nodes.find((node) => node.nodeUid === uid);
      return {
        nodeUid: uid,
        status: statuses.get(uid) ?? "idle",
        ...(nodeEntry.has(uid) ? { latestEntry: nodeEntry.get(uid) } : {}),
        ...(previous?.assurance ? { assurance: previous.assurance } : {}),
        costUsd: nodeCost.get(uid) ?? 0,
        ...(previous?.staleStatus ? { staleStatus: previous.staleStatus } : {}),
      };
    });

    const totalUsd = [...nodeCost.values()].reduce((sum, value) => sum + value, 0);
    const costSummary: RunView["costSummary"] = {
      totalUsd,
      totalTokens: run.costSummary.totalTokens,
      byNode: Object.fromEntries(
        nodes
          .filter((node) => (node.costUsd ?? 0) > 0)
          .map((node) => [node.nodeUid, { estimatedUsd: node.costUsd }]),
      ),
    };

    return {
      ...clone(run),
      asOfSeq,
      status: runStatus,
      ...(finalReason !== undefined ? { finalReason } : {}),
      nodes,
      decisions,
      costSummary,
      artifacts,
      blackboardAtSeq,
    };
  }

