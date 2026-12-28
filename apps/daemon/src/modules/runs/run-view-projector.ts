/**
 * @calcite/daemon · U05 runs —— RunView 投影、内存 RunCatalog 索引、输出汇总、工具轨迹与费用/效率指标。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ExecutionPlanV2, SlotEntryRecord, SlotMetaInfo } from "@calcite/archive";
import {
  ToolTraceLogger,
  computeRunMetrics,
  type RunViewProjection,
  type ToolTraceLine,
} from "@calcite/audit";
import {
  ResourceNotFoundError,
  assertSafeId,
  classifyRunKind,
  type CostMetrics,
  type GraphTopologyDef,
  type RuntimeEvent,
} from "@calcite/contract";
import { compileGraphV2 } from "@calcite/graph";
import { EventLog, RunMetaStore, type RunMetaRecord } from "@calcite/store";
import {
  isVirtualChamberWiringUid,
  mergeCostMetrics,
  sanitizeSecretsDeep,
  type ActiveRun,
  type RunControllerHost,
  type RunOutputSummaryItem,
  type RunOutputsSummaryResult,
  type RunSummaryItem,
} from "./run-types.ts";

export function buildRunSummary(host: RunControllerHost, meta: RunMetaRecord, costUsd = 0): RunSummaryItem {
  return {
    runId: meta.runId,
    graphId: meta.graphId,
    branchId: meta.branchId,
    status: meta.status,
    goal: meta.goal?.text ?? "",
    costUsd,
    createdAt: meta.createdAt,
    updatedAt: meta.endedAt ?? meta.createdAt,
    endedAt: meta.endedAt ?? null,
    runKind: classifyRunKind(meta),
    ...(meta.target?.mode !== undefined ? { targetMode: meta.target.mode } : {}),
    ...(meta.parentRun !== undefined ? { parentRun: meta.parentRun } : {}),
    ...(meta.chamberPath !== undefined ? { chamberPath: meta.chamberPath } : {}),
    ...(meta.chamberTest !== undefined ? { chamberTest: meta.chamberTest } : {}),
    ...(meta.rootGraphId !== undefined ? { rootGraphId: meta.rootGraphId } : {}),
  };
}

function ensureRunIndex(host: RunControllerHost): void {
  if (host.runIndexLoaded) return;
  const root = join(host.d.workspaceDir, ".calcite", "graphs");
  if (!existsSync(root)) { host.runIndexLoaded = true; return; }
  for (const graphId of readdirSync(root)) {
    const runsDir = join(root, graphId, "runs");
    if (!existsSync(runsDir)) continue;
    for (const runId of readdirSync(runsDir)) {
      const metaStore = new RunMetaStore(join(runsDir, runId));
      let meta: RunMetaRecord | undefined;
      try {
        meta = metaStore.readMeta();
      } catch (err) {
        console.warn(`[calcite] ensureRunIndex 跳过损坏的 run.json (${graphId}/${runId}):`, err);
        continue;
      }
      if (!meta) continue;
      let costUsd = 0;
      try {
        costUsd = metaStore.readCost()?.totalUsd ?? 0;
      } catch (err) {
        console.warn(`[calcite] ensureRunIndex 忽略损坏的 cost.json (${graphId}/${runId}):`, err);
      }
      const summary = buildRunSummary(host, meta, costUsd);
      host.runIndex.set(runId, { graphId, summary });
    }
  }
  host.runIndexLoaded = true;
}

export function upsertRunIndex(host: RunControllerHost, graphId: string, summary: RunSummaryItem): void {
  ensureRunIndex(host);
  host.runIndex.set(summary.runId, { graphId, summary });
}

export function updateRunIndex(host: RunControllerHost, runId: string, patch: Partial<RunSummaryItem>): void {
  ensureRunIndex(host);
  const entry = host.runIndex.get(runId);
  if (!entry) return;
  entry.summary = { ...entry.summary, ...patch };
}

/** W4-2：一次返回全部节点 SlotMeta（含最新留档 latestRecord，供画布卡片、总排预览、Pin 与室内试跑直显产物）。 */
export function getSlotsBatch(host: RunControllerHost, graphId: string, branchId?: string, nodeUids?: string[]): unknown {
  const topology = host.d.packageStore.loadTopology(graphId);
  const resolvedBranch = branchId ?? host.activeBranch(graphId);
  const readWithLatest = (uid: string): SlotMetaInfo & { latestRecord?: SlotEntryRecord } => {
    const meta = host.d.archive.getSlotMeta(graphId, resolvedBranch, uid);
    const latestRecord =
      meta.latestEntry !== undefined
        ? host.d.archive.getEntry(graphId, resolvedBranch, uid, meta.latestEntry)
        : undefined;
    return latestRecord ? { ...meta, latestRecord } : meta;
  };
  if (topology === undefined) {
    if (!Array.isArray(nodeUids)) {
      throw new ResourceNotFoundError("graph", graphId);
    }
    const slots: Record<string, SlotMetaInfo & { latestRecord?: SlotEntryRecord }> = {};
    for (const uid of nodeUids) {
      assertSafeId(uid, "nodeUid");
      slots[uid] = readWithLatest(uid);
    }
    return { graphId, branchId: resolvedBranch, slots };
  }
  const uids = nodeUids ?? Object.values(topology.nodes)
    .filter((n) => n.lifecycle === "active")
    .map((n) => n.uid);
  const slots: Record<string, SlotMetaInfo & { latestRecord?: SlotEntryRecord }> = {};
  for (const uid of uids) {
    if (!topology.nodes[uid]) throw new ResourceNotFoundError("node", uid);
    slots[uid] = readWithLatest(uid);
  }
  return { graphId, branchId: resolvedBranch, slots };
}

export function runList(host: RunControllerHost): Array<Record<string, unknown>> {
  ensureRunIndex(host);
  return [...host.runIndex.values()]
    .map((e) => ({ ...e.summary }))
    .sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
}

const NODE_SLOT_ACTIVITY_EVENTS = new Set([
  "node_started",
  "node_completed",
  "node_failed",
  "node_rejected",
  "node_bypassed",
  "node_sustained",
  "gate_waiting",
]);

interface CachedActiveRunPlan {
  topology: GraphTopologyDef;
  plan: ExecutionPlanV2;
  nodeLabels: Record<string, string>;
  acceptanceByNode: Record<string, string[]>;
}

const activeRunPlanCache = new WeakMap<ActiveRun, CachedActiveRunPlan>();

function getCompiledRunContext(
  host: RunControllerHost,
  active: ActiveRun | undefined,
  dir: string,
  graphId: string,
): CachedActiveRunPlan | undefined {
  if (active) {
    const cached = activeRunPlanCache.get(active);
    if (cached) return cached;
  }
  const topology = loadRunTopology(host, dir, graphId);
  if (topology === undefined) return undefined;
  const plan = compileGraphV2(topology, host.d.prefabs);
  const nodeLabels: Record<string, string> = {};
  for (const [uid, node] of Object.entries(plan.nodes)) {
    nodeLabels[uid] = node.config.label?.trim() || node.uid;
  }
  const acceptanceByNode: Record<string, string[]> = {};
  for (const node of Object.values(topology.nodes)) {
    if (node.primitive !== "judge") continue;
    const acc = host.acceptanceOf(node.uid, topology);
    if (acc && acc.length > 0) acceptanceByNode[node.uid] = acc;
  }
  const compiled: CachedActiveRunPlan = { topology, plan, nodeLabels, acceptanceByNode };
  if (active) activeRunPlanCache.set(active, compiled);
  return compiled;
}

function loadRunViewSlots(
  host: RunControllerHost,
  params: {
    active: ActiveRun | undefined;
    graphId: string;
    branchId: string;
    runId: string;
    plan: ExecutionPlanV2;
    events: readonly RuntimeEvent[];
    asOfSeq: number | undefined;
  },
): SlotEntryRecord[] {
  const { active, graphId, branchId, runId, plan, events, asOfSeq } = params;
  const ownEntryRefs = new Map<string, Set<number>>();
  const nodesWithSlotActivity = new Set<string>();
  const cachePinRefs: Array<{ uid: string; entry: number }> = [];
  let anyOwnEntryIndexed = false;

  for (const ev of events) {
    const uid = ev.nodeId;
    if (!uid || !plan.nodes[uid]) continue;
    const rawEntry = ev.data?.entry;
    const entryNum =
      typeof rawEntry === "number" && Number.isInteger(rawEntry) && rawEntry >= 1
        ? rawEntry
        : undefined;

    if (ev.type === "node_cache_hit" || ev.type === "node_pinned_hit") {
      if (asOfSeq !== undefined && ev.seq > asOfSeq) continue;
      if (entryNum !== undefined) {
        cachePinRefs.push({ uid, entry: entryNum });
      }
      continue;
    }

    if (NODE_SLOT_ACTIVITY_EVENTS.has(ev.type)) {
      nodesWithSlotActivity.add(uid);
    }
    if (entryNum !== undefined) {
      anyOwnEntryIndexed = true;
      let set = ownEntryRefs.get(uid);
      if (!set) {
        set = new Set<number>();
        ownEntryRefs.set(uid, set);
      }
      set.add(entryNum);
    }
  }

  const slots: SlotEntryRecord[] = [];
  const wanted = new Set<string>();
  const pushSlot = (rec: SlotEntryRecord | undefined): void => {
    if (!rec) return;
    const key = `${rec.nodeUid}#${rec.entry}`;
    if (wanted.has(key)) return;
    wanted.add(key);
    slots.push(rec);
  };

  if (anyOwnEntryIndexed) {
    // O(K) targeted getEntry() indexed from run events instead of scanning all historical branch entries.
    for (const [uid, entryNums] of ownEntryRefs) {
      for (const entryNum of entryNums) {
        const rec = host.d.archive.getEntry(graphId, branchId, uid, entryNum);
        if (rec && rec.runId === runId) pushSlot(rec);
      }
    }
    // Fallback only for nodes that had slot-producing events without any recorded entry number.
    for (const uid of nodesWithSlotActivity) {
      if (ownEntryRefs.has(uid)) continue;
      for (const rec of host.d.archive.listEntries(graphId, branchId, uid)) {
        if (rec.runId === runId) pushSlot(rec);
      }
    }
  } else if (
    nodesWithSlotActivity.size > 0 ||
    (cachePinRefs.length === 0 && !active && (events.length === 0 || events.every((e) => !e.nodeId)))
  ) {
    // Legacy/synthetic fallback when events lack entry numbers altogether.
    const targetUids =
      nodesWithSlotActivity.size > 0 ? [...nodesWithSlotActivity] : Object.keys(plan.nodes);
    for (const uid of targetUids) {
      for (const rec of host.d.archive.listEntries(graphId, branchId, uid)) {
        if (rec.runId === runId) pushSlot(rec);
      }
    }
  }

  // Explicitly include cache/pin hits referenced by this run (respecting asOfSeq cutoff above).
  for (const { uid, entry } of cachePinRefs) {
    pushSlot(host.d.archive.getEntry(graphId, branchId, uid, entry));
  }

  return slots;
}

export async function projectRunView(host: RunControllerHost, runId: string, asOfSeq?: number): Promise<RunViewProjection> {
  const active = host.activeRuns.get(runId);
  const found = active
    ? { graphId: active.graphId, dir: active.dir, metaStore: active.metaStore, tools: active.tools }
    : host.findRun(runId);
  if (!found) throw new ResourceNotFoundError("run", runId);
  const meta = found.metaStore.readMeta();
  if (!meta) throw new ResourceNotFoundError("run", runId);
  const compiled = getCompiledRunContext(host, active, found.dir, meta.graphId);
  if (compiled === undefined) throw new ResourceNotFoundError("graph", meta.graphId);
  const { plan, nodeLabels, acceptanceByNode } = compiled;

  let events: RuntimeEvent[];
  if (active) {
    try {
      events = active.runStore.list();
    } catch {
      events = EventLog.readFileAfter(join(found.dir, "events.jsonl"), 0, { toleratePartialTail: true });
    }
  } else {
    events = EventLog.readFileAfter(join(found.dir, "events.jsonl"), 0, { toleratePartialTail: true });
  }
  const traces = collectRunToolTraces(host, runId);

  const prunedNodes = new Set<string>();
  const skippedNodes = new Set<string>();
  let endedDemandedSinks: string[] | undefined;
  for (const ev of events) {
    if (asOfSeq !== undefined && ev.seq > asOfSeq) continue;
    if (ev.type === "node_pruned" && ev.nodeId) prunedNodes.add(ev.nodeId);
    if (ev.type === "node_skipped" && ev.nodeId) skippedNodes.add(ev.nodeId);
    if (ev.type === "run_ended" && Array.isArray(ev.data?.demandedSinks)) {
      endedDemandedSinks = (ev.data.demandedSinks as unknown[]).filter(
        (x): x is string => typeof x === "string",
      );
    }
  }
  const activeSinkUids = Object.values(plan.nodes)
    .filter((n) => n.primitive === "sink" && !prunedNodes.has(n.uid))
    .map((n) => n.uid);
  // W20-8 红队修复：missingSink 仅统计期望产出（demanded）但未完成的 sink；
  // 终态优先采用 run_ended.data.demandedSinks，运行中/旧留档排除条件未命中 skipped 的 sink（全 skipped 时保留全部 activeSink 以便暴露 blocked_no_sink_output）。
  const sinkNodeUids =
    endedDemandedSinks !== undefined
      ? endedDemandedSinks
      : (() => {
          const nonSkipped = activeSinkUids.filter((uid) => !skippedNodes.has(uid));
          return nonSkipped.length > 0 ? nonSkipped : activeSinkUids;
        })();

  const slots = loadRunViewSlots(host, {
    active,
    graphId: meta.graphId,
    branchId: meta.branchId,
    runId,
    plan,
    events,
    asOfSeq,
  });

  if (asOfSeq === undefined) {
    const cost = found.metaStore.readCost();
    return host.projector.project({
      run: meta,
      events,
      traces,
      slots,
      cost,
      acceptanceByNode,
      nodeLabels,
      ...(sinkNodeUids.length > 0 ? { sinkNodeUids } : {}),
      lastSeq: events.length > 0 ? events[events.length - 1]!.seq : 0,
    });
  }

  // W2-5：asOfSeq 时间旅行——不传终态 cost，让 projector 从截断槽位实时聚合截至该时刻的费用。
  return host.projector.project({
    run: meta,
    events,
    traces,
    slots,
    acceptanceByNode,
    nodeLabels,
    ...(sinkNodeUids.length > 0 ? { sinkNodeUids } : {}),
    asOfSeq,
  });
}


export function collectRunToolTraces(host: RunControllerHost, runId: string): ToolTraceLine[] {
  ensureRunIndex(host);
  const visited = new Set<string>();
  const byId = new Map<string, ToolTraceLine>();

  const visit = (currentRunId: string, parentNodeUid?: string, isChild = false): void => {
    if (visited.has(currentRunId)) return;
    visited.add(currentRunId);
    const activeRun = host.activeRuns.get(currentRunId);
    const found = activeRun ? undefined : host.findRun(currentRunId);
    if (activeRun || found) {
      let list: ToolTraceLine[] = [];
      try {
        list = activeRun ? activeRun.tools.list() : ToolTraceLogger.readAll(found!.dir);
      } catch {
        list = [];
      }
      for (const item of list) {
        const enriched: ToolTraceLine = isChild
          ? {
              ...item,
              ...(item.subRunId === undefined ? { subRunId: currentRunId } : {}),
              ...(item.parentNodeUid === undefined && parentNodeUid !== undefined
                ? { parentNodeUid }
                : {}),
            }
          : item;
        const existing = byId.get(enriched.id);
        if (!existing || (!existing.subRunId && enriched.subRunId !== undefined)) {
          byId.set(enriched.id, enriched);
        }
      }
    }
    for (const { summary } of host.runIndex.values()) {
      if (summary.parentRun?.runId === currentRunId) {
        visit(summary.runId, summary.parentRun.nodeUid, true);
      }
    }
  };

  visit(runId, undefined, false);
  return [...byId.values()].sort((a, b) => {
    const ta = a.startedAt ?? a.endedAt ?? 0;
    const tb = b.startedAt ?? b.endedAt ?? 0;
    if (ta !== tb) return ta - tb;
    if (a.seq !== b.seq) return a.seq - b.seq;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** 整次运行（含内部室节点/子图子运行）的全部节点产出汇总；跨图 runId 强制 404。 */
export function listRunOutputs(host: RunControllerHost, graphId: string, runId: string, nodeUid?: string): RunOutputsSummaryResult {
  ensureRunIndex(host);
  const rootFound = host.findRun(runId);
  if (!rootFound) throw new ResourceNotFoundError("run", runId);
  const rootMeta = rootFound.metaStore.readMeta();
  if (!rootMeta || rootMeta.graphId !== graphId) {
    throw new ResourceNotFoundError("run", runId);
  }

  const visited = new Set<string>();
  const collected: Array<{ ts: number; item: RunOutputSummaryItem }> = [];

  const resolveLabel = (topo: GraphTopologyDef | undefined, uid: string): string => {
    const inst = topo?.nodes?.[uid];
    if (!inst) return uid;
    if (typeof inst.overrides?.label === "string" && inst.overrides.label.trim().length > 0) {
      return inst.overrides.label.trim();
    }
    try {
      const cfg = host.d.prefabs.resolveInstance(inst);
      if (typeof cfg.label === "string" && cfg.label.trim().length > 0) return cfg.label.trim();
    } catch {
      /* 回退 uid */
    }
    return uid;
  };

  const visit = (currentRunId: string, parentNodeUid?: string, isChild = false): void => {
    if (visited.has(currentRunId)) return;
    visited.add(currentRunId);
    const found = host.findRun(currentRunId);
    if (found) {
      const meta = found.metaStore.readMeta();
      if (meta) {
        const topo = loadRunTopology(host, found.dir, meta.graphId);
        const candidateUids = new Set<string>(Object.keys(topo?.nodes ?? {}));
        if (nodeUid !== undefined) candidateUids.add(nodeUid);
        for (const uid of candidateUids) {
          if (nodeUid !== undefined && uid !== nodeUid) continue;
          if (nodeUid === undefined && isVirtualChamberWiringUid(uid)) continue;
          let entries: SlotEntryRecord[] = [];
          try {
            entries = host.d.archive.listEntries(meta.graphId, meta.branchId, uid);
          } catch {
            entries = [];
          }
          const label = resolveLabel(topo, uid);
          for (const rec of entries) {
            if (rec.runId !== currentRunId) continue;
            const rawContent = rec.output?.content ?? "";
            const contentPreview =
              rawContent.length > 500 ? `${rawContent.slice(0, 500)}…` : rawContent;
            collected.push({
              ts: rec.timestamp ?? 0,
              item: {
                nodeUid: rec.nodeUid,
                label,
                graphId: meta.graphId,
                ...(isChild ? { subRunId: currentRunId } : {}),
                ...(isChild && parentNodeUid !== undefined ? { parentNodeUid } : {}),
                entry: rec.entry,
                status: rec.status,
                ...(rec.output?.verdict !== undefined ? { verdict: rec.output.verdict } : {}),
                contentPreview,
                artifacts: (rec.artifactRefs ?? []).map((a) => a.path),
                attachmentsCount: rec.output?.attachments?.length ?? 0,
                costUsd: rec.cost?.estimatedUsd ?? 0,
              },
            });
          }
        }
      }
    }
    for (const { summary } of host.runIndex.values()) {
      if (summary.parentRun?.runId === currentRunId) {
        visit(summary.runId, summary.parentRun.nodeUid, true);
      }
    }
  };

  visit(runId, undefined, false);
  collected.sort(
    (a, b) =>
      a.ts - b.ts ||
      (a.item.nodeUid < b.item.nodeUid ? -1 : a.item.nodeUid > b.item.nodeUid ? 1 : 0) ||
      a.item.entry - b.item.entry,
  );
  const outputs = collected.map((x) => x.item);
  return {
    runId,
    graphId,
    totalEntries: outputs.length,
    outputs,
  };
}


export function sumRunCost(host: RunControllerHost, runId: string, graphId: string, branchId: string): number {
  let total = 0;
  const found = host.findRun(runId);
  const topology = found
    ? loadRunTopology(host, found.dir, graphId)
    : host.d.packageStore.loadTopology(graphId);
  if (!topology) return 0;
  for (const uid of Object.keys(topology.nodes)) {
    for (const rec of host.d.archive.listEntries(graphId, branchId, uid)) {
      if (rec.runId === runId) total += rec.cost?.estimatedUsd ?? 0;
    }
  }
  return total;
}

/** W3-5：run.metrics 效率指标。 */
export function runMetrics(host: RunControllerHost, runId: string): unknown {
  const found = host.findRun(runId);
  if (!found) throw new ResourceNotFoundError("run", runId);
  const meta = found.metaStore.readMeta();
  if (!meta) throw new ResourceNotFoundError("run", runId);
  const topology = loadRunTopology(host, found.dir, meta.graphId);
  const plan = topology ? compileGraphV2(topology, host.d.prefabs) : undefined;
  const events = host.eventsAfter(runId, 0);
  const slots: SlotEntryRecord[] = [];
  if (plan) {
    for (const uid of Object.keys(plan.nodes)) {
      for (const rec of host.d.archive.listEntries(meta.graphId, meta.branchId, uid)) {
        if (rec.runId === runId) slots.push(rec);
      }
    }
  }
  const nodeKinds: Record<string, string> = {};
  if (plan) for (const [uid, node] of Object.entries(plan.nodes)) nodeKinds[uid] = node.primitive;
  return computeRunMetrics(runId, events as unknown as Record<string, unknown>[], {
    slots: slots.map((rec) => ({
      nodeUid: rec.nodeUid,
      entry: rec.entry,
      cost: rec.cost
        ? {
            estimatedUsd: rec.cost.estimatedUsd,
            inputTokens: rec.cost.inputTokens,
            outputTokens: rec.cost.outputTokens,
            cacheReadTokens: rec.cost.cacheReadTokens,
            durationMs: rec.cost.durationMs,
          }
        : undefined,
    })),
    nodeKinds,
  });
}

// ═══════════════════════════════════════════════════
// supervise 域
// ═══════════════════════════════════════════════════

export function firstFailedNode(host: RunControllerHost, plan: ExecutionPlanV2, graphId: string, branchId: string): string | undefined {
  for (const uid of plan.topoOrder) {
    const meta = host.d.archive.getSlotMeta(graphId, branchId, uid);
    const rec = meta.latestEntry === undefined ? undefined : host.d.archive.getEntry(graphId, branchId, uid, meta.latestEntry);
    if (rec?.status === "failed") return uid;
  }
  return undefined;
}

/** 热重探测：copy_fallback 期间用户 git init 后，下次运行前升级为 GitShadowVcs。 */

export function loadRunTopology(host: RunControllerHost, dir: string, graphId: string): GraphTopologyDef | undefined {
  const snapFile = join(dir, "graph.snap.json");
  if (existsSync(snapFile)) {
    try {
      return JSON.parse(readFileSync(snapFile, "utf8")) as GraphTopologyDef;
    } catch {
      /* 快照损坏时回退活图 */
    }
  }
  return host.d.packageStore.loadTopology(graphId);
}

export async function writeCost(host: RunControllerHost, entry: ActiveRun): Promise<void> {
  const topology = loadRunTopology(host, entry.dir, entry.graphId);
  if (!topology) return;
  const plan = compileGraphV2(topology, host.d.prefabs);
  const byNode: Record<string, CostMetrics> = {};
  let totalUsd = 0;
  let totalTokens = 0;
  for (const uid of Object.keys(plan.nodes)) {
    const entries = host.d.archive.listEntries(entry.graphId, entry.branchId, uid);
    // 只结算本轮 runId 的留档；同一分支上一轮的成本绝不能计入本轮 cost.json。
    // 同一节点在本轮可能多 entry（REJECT 循环 / 重试），必须逐条累加而不是只取最后一条。
    let cost: CostMetrics | undefined;
    for (const rec of entries) {
      if (rec.runId !== entry.runId || !rec.cost) continue;
      cost = cost ? mergeCostMetrics(cost, rec.cost) : { ...rec.cost };
    }
    if (cost) {
      byNode[uid] = cost;
      totalUsd += cost.estimatedUsd;
      totalTokens += cost.inputTokens + cost.outputTokens + cost.cacheReadTokens;
    }
  }
  entry.metaStore.writeCost({
    schemaVersion: 2,
    runId: entry.runId,
    byNode,
    totalUsd,
    totalTokens,
    updatedAt: host.now(),
  });
}


export function loadLatestRunTopologyForGraph(host: RunControllerHost, graphId: string): GraphTopologyDef | undefined {
  const runsDir = join(host.d.workspaceDir, ".calcite", "graphs", graphId, "runs");
  if (!existsSync(runsDir)) return undefined;
  let latestMtime = -1;
  let latestSnap: string | undefined;
  for (const runId of readdirSync(runsDir)) {
    const snap = join(runsDir, runId, "graph.snap.json");
    if (!existsSync(snap)) continue;
    try {
      const mtime = statSync(snap).mtimeMs;
      if (mtime > latestMtime) {
        latestMtime = mtime;
        latestSnap = snap;
      }
    } catch {
      /* 忽略 */
    }
  }
  if (!latestSnap) return undefined;
  try {
    return JSON.parse(readFileSync(latestSnap, "utf8")) as GraphTopologyDef;
  } catch {
    return undefined;
  }
}

