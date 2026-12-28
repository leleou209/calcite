/**
 * @calcite/audit —— 执行效率指标引擎（Wave 3 / W3-5）。
 *
 * `computeRunMetrics(runId, events, opts?)` 从真实运行时事件流聚合：
 * - 每个 `(nodeUid, entry)` 的起止区间 / 时长 / 状态 / 成本 / token；
 * - 时间区间并集精确度量「真实活跃墙钟」，从而得到调度器净空隙开销；
 * - 串行求和 / 总墙钟 = 并行加速比；
 * - REJECT 轮回计数、缓存复用节点数、节省金额与缓存读取率。
 *
 * 事件名与字段严格对齐 `@calcite/runtime` 的 `MessageFlowRuntimeV2`：
 * `run_started / run_ended / node_started / node_completed / node_rejected /
 * node_failed / node_skipped / node_bypassed / node_cache_hit / node_pinned_hit`。
 * 节点 uid 位于 `nodeId`，entry 位于 `data.entry`。
 */

export interface NodeTimingSpan {
  nodeUid: string;
  entry: number;
  kind: string;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  status: "done" | "failed" | "aborted" | "skipped" | "cached";
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
}

export interface RunEfficiencyMetrics {
  runId: string;
  totalDurationMs: number;
  criticalPathMs: number;
  parallelSpeedup: number;
  schedulerOverheadMs: number;
  totalNodesExecuted: number;
  cacheHitNodes: number;
  savedUsdEstimate: number;
  rejectRounds: number;
  totalCostUsd: number;
  totalTokens: number;
  cacheReadRatio: number;
  spans: NodeTimingSpan[];
}

export interface ComputeRunMetricsOptions {
  /** 复用（缓存命中）节点：为未实际重跑的节点补 0ms cached span。 */
  cachedNodeUids?: ReadonlyArray<string>;
  /** 外部给定的节省金额；缺省由事件 `savedUsd` 累加。 */
  savedUsdEstimate?: number;
  /** nodeUid → 展示用种类（source/worker/judge/sink...）。 */
  nodeKinds?: Record<string, string>;
  /** 可选槽位留档：用于补齐 cost / token（事件流本身不含成本）。 */
  slots?: ReadonlyArray<{
    nodeUid: string;
    entry: number;
    cost?: {
      estimatedUsd?: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      durationMs?: number;
    };
  }>;
}

interface MutableSpan {
  nodeUid: string;
  entry: number;
  kind: string;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  status: "done" | "failed" | "aborted" | "skipped" | "cached";
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

/** 合并时间区间（按起点升序，重叠/相邻折叠）。 */
function unionBusyMs(intervals: Array<[number, number]>): number {
  const sorted = intervals
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = 0;
  let curEnd = 0;
  let open = false;
  for (const [s, e] of sorted) {
    if (!open) {
      curStart = s;
      curEnd = e;
      open = true;
      continue;
    }
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  if (open) total += curEnd - curStart;
  return total;
}

export function computeRunMetrics(
  runId: string,
  events: ReadonlyArray<Record<string, unknown>>,
  opts: ComputeRunMetricsOptions = {},
): RunEfficiencyMetrics {
  const list = events.slice().sort((a, b) => num(a.seq) - num(b.seq));
  const startedEvent = list.find((e) => e.type === "run_started");
  const endedEvent = list.find((e) => e.type === "run_ended");
  // 若 Run 在发出 run_started 前即提前结束（如前置校验失败），不能用 0 当起点，
  // 否则会算出与真实时间戳等长的假耗时；用首个真实事件时间戳兜底。
  // 注意：合法的 `timestamp: 0` 与「时间戳缺失」必须区分——缺失用 `undefined` 表示，绝不能用数值 0 兼职信号。
  const runStartedAt = finiteTimestamp(startedEvent?.timestamp) ?? finiteTimestamp(list[0]?.timestamp);
  const runEndedAt = endedAt(
    endedEvent?.timestamp,
    list.length > 0 ? list[list.length - 1]?.timestamp : undefined,
    runStartedAt ?? 0,
  );
  const totalDurationMs = runStartedAt === undefined ? 0 : Math.max(0, runEndedAt - runStartedAt);

  const slotsByKey = new Map<string, NonNullable<ComputeRunMetricsOptions["slots"]>[number]>();
  for (const slot of opts.slots ?? []) {
    slotsByKey.set(`${slot.nodeUid}#${slot.entry}`, slot);
  }
  const slotOf = (uid: string, entry: number) => slotsByKey.get(`${uid}#${entry}`);

  const spans: MutableSpan[] = [];
  const openStarts = new Map<string, number>();
  const spanByKey = new Map<string, MutableSpan>();
  let rejectRounds = 0;
  let cacheHitNodes = 0;
  let accumulatedSavedUsd = 0;

  const kindOf = (uid: string): string => opts.nodeKinds?.[uid] ?? "node";

  const makeSpan = (
    uid: string,
    entry: number,
    startedAt: number,
    finishedAt: number,
    status: MutableSpan["status"],
  ): MutableSpan => {
    const slot = slotOf(uid, entry);
    const durationMs = Math.max(0, finishedAt - startedAt);
    const span: MutableSpan = {
      nodeUid: uid,
      entry,
      kind: kindOf(uid),
      startedAt,
      finishedAt,
      durationMs,
      status,
      costUsd: num(slot?.cost?.estimatedUsd),
      tokensIn: num(slot?.cost?.inputTokens),
      tokensOut: num(slot?.cost?.outputTokens),
      cacheReadTokens: num(slot?.cost?.cacheReadTokens),
    };
    // 事件无耗时但槽位记录了真实耗时 → 采用槽位耗时（更精确）。
    if (durationMs === 0 && status !== "cached" && num(slot?.cost?.durationMs) > 0) {
      span.durationMs = num(slot?.cost?.durationMs);
      span.finishedAt = span.startedAt + span.durationMs;
    }
    return span;
  };

  for (const event of list) {
    const type = String(event.type ?? "");
    const uid = String(event.nodeId ?? "");
    const ts = num(event.timestamp);
    const data = (event.data ?? {}) as Record<string, unknown>;
    const entry = num(data.entry) || 0;

    if (type === "node_started") {
      openStarts.set(`${uid}#${entry}`, ts);
      continue;
    }
    if (type === "node_cache_hit" || type === "node_pinned_hit") {
      const key = `${uid}#${entry}`;
      const start = openStarts.get(key) ?? ts;
      const span = makeSpan(uid, entry, start, ts, "cached");
      span.durationMs = 0;
      span.finishedAt = span.startedAt;
      spans.push(span);
      spanByKey.set(key, span);
      cacheHitNodes += 1;
      accumulatedSavedUsd += num(data.savedUsd) || num(slotOf(uid, entry)?.cost?.estimatedUsd);
      openStarts.delete(key);
      continue;
    }
    if (
      type === "node_completed" ||
      type === "node_rejected" ||
      type === "node_failed" ||
      type === "node_skipped" ||
      type === "node_bypassed"
    ) {
      let resolvedEntry = entry;
      let key = `${uid}#${resolvedEntry}`;
      if (!openStarts.has(key) && data.entry === undefined) {
        const prefix = `${uid}#`;
        for (const openKey of openStarts.keys()) {
          if (openKey.startsWith(prefix)) {
            key = openKey;
            resolvedEntry = Number(openKey.slice(prefix.length)) || 0;
            break;
          }
        }
      }
      const start = openStarts.get(key) ?? ts;
      const status: MutableSpan["status"] =
        type === "node_failed" ? "failed" : type === "node_skipped" ? "skipped" : "done";
      const span = makeSpan(uid, resolvedEntry, start, ts, status);
      spans.push(span);
      spanByKey.set(key, span);
      if (type === "node_rejected") rejectRounds += 1;
      openStarts.delete(key);
    }
  }

  // 未实际重跑但被复用的节点：补 0ms cached span。
  const seenUids = new Set(spans.map((s) => s.nodeUid));
  for (const uid of opts.cachedNodeUids ?? []) {
    if (seenUids.has(uid)) continue;
    const slot = slotOf(uid, 0) ?? [...slotsByKey.values()].find((s) => s.nodeUid === uid);
    spans.push({
      nodeUid: uid,
      entry: 0,
      kind: kindOf(uid),
      startedAt: runStartedAt ?? 0,
      finishedAt: runStartedAt ?? 0,
      durationMs: 0,
      status: "cached",
      costUsd: num(slot?.cost?.estimatedUsd),
      tokensIn: num(slot?.cost?.inputTokens),
      tokensOut: num(slot?.cost?.outputTokens),
      cacheReadTokens: num(slot?.cost?.cacheReadTokens),
    });
    seenUids.add(uid);
    cacheHitNodes += 1;
  }

  // 未配对的 node_started（运行被中止）：按结束时点收尾。
  for (const [key, start] of openStarts) {
    const [uid, entryRaw] = key.split("#");
    const span = makeSpan(uid!, Number(entryRaw ?? 0), start, runEndedAt, "aborted");
    spans.push(span);
    spanByKey.set(key, span);
  }

  spans.sort((a, b) => a.startedAt - b.startedAt || a.nodeUid.localeCompare(b.nodeUid) || a.entry - b.entry);

  const intervals = spans
    .filter((s) => s.status !== "cached" && s.finishedAt > s.startedAt)
    .map((s) => [s.startedAt, s.finishedAt] as [number, number]);
  const criticalPathMs = unionBusyMs(intervals);
  const schedulerOverheadMs = Math.max(0, totalDurationMs - criticalPathMs);
  const sumNodeDurationMs = spans.reduce((sum, s) => sum + s.durationMs, 0);
  const parallelSpeedup = totalDurationMs > 0 ? round2(sumNodeDurationMs / totalDurationMs) : 1;

  const totalCostUsd = round4(spans.reduce((sum, s) => sum + s.costUsd, 0));
  const totalTokens = spans.reduce((sum, s) => sum + s.tokensIn + s.tokensOut, 0);
  const totalCacheRead = spans.reduce((sum, s) => sum + s.cacheReadTokens, 0);
  const totalIn = spans.reduce((sum, s) => sum + s.tokensIn, 0);
  const cacheReadRatio = round4(totalCacheRead / Math.max(1, totalIn + totalCacheRead));

  return {
    runId,
    totalDurationMs,
    criticalPathMs,
    parallelSpeedup,
    schedulerOverheadMs,
    totalNodesExecuted: spans.filter((s) => s.status !== "cached").length,
    cacheHitNodes,
    savedUsdEstimate: opts.savedUsdEstimate ?? round4(accumulatedSavedUsd),
    rejectRounds,
    totalCostUsd,
    totalTokens,
    cacheReadRatio,
    spans,
  };
}

function endedAt(endedTs: unknown, lastTs: unknown, fallback: number): number {
  if (typeof endedTs === "number" && Number.isFinite(endedTs)) return endedTs;
  if (typeof lastTs === "number" && Number.isFinite(lastTs)) return lastTs;
  return fallback;
}

/** 仅在「真实存在且有限」时返回时间戳；缺失与非法一律 `undefined`（与合法的 0 区分）。 */
function finiteTimestamp(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
