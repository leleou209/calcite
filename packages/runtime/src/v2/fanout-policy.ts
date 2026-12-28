/**
 * @calcite/runtime v2 —— RT-1 统一动态并行扇出引擎（`config.fanout` + `FlowLoop.executionMode="parallel_map"`）。
 *
 * 消除 `fanout_not_implemented_v2` 幽灵告警与 `FlowLoop.parallel_map` 伪并行：
 * - 共享有界并发池（`maxConcurrency` 1..32）、`onItemError: "fail_fast" | "collect_partial" | "continue"`、
 *   每项隔离分支、内容哈希原子落盘缓存（`memoizeItems` / `retryFailedItemsOnly`）与父级预算/取消级联；
 * - 保持单文件紧凑（<= 450L），无反向导入 `runtime-v2.ts`（通过 `RuntimeV2Host.runIsolatedSubTopology` 协作）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  canonicalJson,
  sha256Hex,
  type BundleItem,
  type CompiledNodePlan,
  type CostMetrics,
  type EdgeDefV2,
  type GraphTopologyDef,
  type MediaAttachment,
  type NodeConfig,
  type NodeHooksV2,
  type NodeInstanceDef,
  type NodeRequestV2,
  type NodeResultV2,
  type PortDataType,
} from "@calcite/contract";
import { StalenessEngine } from "@calcite/archive";
import type { NodeRT, RuntimeV2Host } from "./types.ts";

export interface FanoutPolicyDecision {
  declared: boolean;
  supported: boolean;
  action: "none" | "execute_parallel_fanout" | "warn_single_node_fallback";
  eventType?: "fanout_not_implemented_v2";
  workerPrefabId?: string;
  maxConcurrency?: number;
  onItemError?: "fail_fast" | "collect_partial" | "continue";
  join?: "newline" | "json";
  payload?: {
    workerPrefabId?: string;
    message: string;
  };
}

export function evaluateFanoutPolicy(
  config: Pick<NodeConfig, "fanout">,
): FanoutPolicyDecision {
  const fanout = config.fanout;
  if (fanout === undefined) {
    return {
      declared: false,
      supported: false,
      action: "none",
    };
  }
  const workerPrefabId = typeof fanout.workerPrefabId === "string" ? fanout.workerPrefabId.trim() : "";
  if (!workerPrefabId) {
    return {
      declared: true,
      supported: false,
      action: "warn_single_node_fallback",
      eventType: "fanout_not_implemented_v2",
      payload: {
        message: "节点声明了 config.fanout 但缺少有效的 workerPrefabId，将按单节点直接执行",
      },
    };
  }
  const maxConcurrency =
    fanout.parallel === false
      ? 1
      : Math.max(1, Math.min(32, Math.floor(fanout.maxConcurrency ?? 4)));
  return {
    declared: true,
    supported: true,
    action: "execute_parallel_fanout",
    workerPrefabId,
    maxConcurrency,
    onItemError: fanout.onItemError ?? "fail_fast",
    join: fanout.join ?? "newline",
  };
}

// ── 共享单项缓存与有界并发执行器 ────────────────────────────────

interface ItemMemoEntry {
  schemaVersion: 1;
  itemKey: string;
  content: string;
  attachments?: MediaAttachment[];
  bundleItems?: BundleItem[];
  cachedAt: number;
}

interface ParallelItemOutcome {
  content: string;
  attachments?: MediaAttachment[];
  bundleItems?: BundleItem[];
  cost?: CostMetrics;
  error?: string;
}

function sanitizeSeg(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "");
  return cleaned || "item";
}

function resolveMemoDir(
  cwd: string,
  graphId: string,
  branchId: string,
  kindDir: "fanout-memo" | "map-memo",
  nodeUid: string,
  explicitMemoize: boolean | undefined,
): string | undefined {
  if (explicitMemoize === false) return undefined;
  const graphRoot = join(resolve(cwd), ".calcite", "graphs", sanitizeSeg(graphId));
  if (explicitMemoize !== true && !existsSync(graphRoot)) return undefined;
  return join(
    graphRoot,
    "archive",
    "branches",
    sanitizeSeg(branchId || "main"),
    kindDir,
    sanitizeSeg(nodeUid),
  );
}

function attachmentsValidOnDisk(cwd: string, attachments?: readonly MediaAttachment[]): boolean {
  if (!attachments || attachments.length === 0) return true;
  const base = resolve(cwd);
  for (const att of attachments) {
    const uri = att.uri?.trim();
    if (!uri) continue;
    if (uri.startsWith("mount://") || uri.startsWith("http://") || uri.startsWith("https://")) continue;
    const abs = isAbsolute(uri) ? uri : resolve(base, uri);
    if (!existsSync(abs)) return false;
  }
  return true;
}

function readItemMemo(memoDir: string, itemKey: string, cwd: string): ParallelItemOutcome | undefined {
  const file = join(memoDir, `${itemKey}.json`);
  if (!existsSync(file)) return undefined;
  try {
    const rec = JSON.parse(readFileSync(file, "utf8")) as ItemMemoEntry;
    if (!rec || rec.schemaVersion !== 1 || rec.itemKey !== itemKey) return undefined;
    if (!attachmentsValidOnDisk(cwd, rec.attachments)) return undefined;
    return {
      content: rec.content,
      ...(rec.attachments ? { attachments: rec.attachments } : {}),
      ...(rec.bundleItems ? { bundleItems: rec.bundleItems } : {}),
    };
  } catch {
    return undefined;
  }
}

function writeItemMemo(memoDir: string, itemKey: string, outcome: ParallelItemOutcome): void {
  try {
    const file = join(memoDir, `${itemKey}.json`);
    mkdirSync(dirname(file), { recursive: true });
    const rec: ItemMemoEntry = {
      schemaVersion: 1,
      itemKey,
      content: outcome.content,
      ...(outcome.attachments && outcome.attachments.length > 0 ? { attachments: outcome.attachments } : {}),
      ...(outcome.bundleItems && outcome.bundleItems.length > 0 ? { bundleItems: outcome.bundleItems } : {}),
      cachedAt: Date.now(),
    };
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(rec, null, 2), "utf8");
    try {
      renameSync(tmp, file);
    } catch {
      rmSync(tmp, { force: true });
    }
  } catch {
    /* 缓存写入失败不阻断执行 */
  }
}

function mergeCosts(costs: ReadonlyArray<CostMetrics | undefined>): CostMetrics | undefined {
  let acc: CostMetrics | undefined;
  for (const c of costs) {
    if (!c) continue;
    if (!acc) {
      acc = { ...c };
    } else {
      acc = {
        inputTokens: acc.inputTokens + c.inputTokens,
        outputTokens: acc.outputTokens + c.outputTokens,
        cacheReadTokens: acc.cacheReadTokens + c.cacheReadTokens,
        estimatedUsd: acc.estimatedUsd + c.estimatedUsd,
        durationMs: Math.max(acc.durationMs, c.durationMs),
        model: acc.model || c.model,
      };
    }
  }
  return acc;
}

function extractArrayItems(raw: string, jsonPath?: string): unknown[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    let parsed: unknown = JSON.parse(trimmed);
    if (jsonPath?.trim()) {
      for (const seg of jsonPath.trim().split(".").filter(Boolean)) {
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          parsed = (parsed as Record<string, unknown>)[seg];
        } else {
          parsed = undefined;
          break;
        }
      }
    }
    if (Array.isArray(parsed)) return parsed;
  } catch {
    /* 非 JSON 时退回按行拆分 */
  }
  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

async function runBoundedParallelItems<T>(params: {
  items: readonly T[];
  maxConcurrency: number;
  onItemError: "fail_fast" | "collect_partial" | "continue";
  signal: AbortSignal;
  cwd: string;
  memoDir?: string;
  useMemoRead: boolean;
  computeKey: (item: T, index: number) => string;
  checkBudgetBeforeItem?: (spentUsd: number) => string | undefined;
  runItem: (item: T, index: number, itemKey: string) => Promise<ParallelItemOutcome>;
}): Promise<{
  entries: Array<{
    index: number;
    item: T;
    itemKey: string;
    content?: string;
    error?: string;
    cached?: boolean;
    attachments?: MediaAttachment[];
    bundleItems?: BundleItem[];
    cost?: CostMetrics;
  }>;
  fatalError?: string;
  cacheHits: number;
  executedCount: number;
  failedCount: number;
  totalCost?: CostMetrics;
}> {
  const { items, maxConcurrency, onItemError, signal, cwd, memoDir, useMemoRead } = params;
  const failFast = onItemError !== "collect_partial" && onItemError !== "continue";
  const entries = new Array<{
    index: number;
    item: T;
    itemKey: string;
    content?: string;
    error?: string;
    cached?: boolean;
    attachments?: MediaAttachment[];
    bundleItems?: BundleItem[];
    cost?: CostMetrics;
  }>(items.length);

  let cursor = 0;
  let fatalError: string | undefined;
  let cacheHits = 0;
  let executedCount = 0;
  let spentUsd = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      if (signal.aborted) {
        fatalError ??= "aborted";
        return;
      }
      if (failFast && fatalError) return;
      const idx = cursor++;
      if (idx >= items.length) return;
      const item = items[idx]!;
      const itemKey = params.computeKey(item, idx);

      if (useMemoRead && memoDir) {
        const hit = readItemMemo(memoDir, itemKey, cwd);
        if (hit) {
          cacheHits += 1;
          entries[idx] = {
            index: idx,
            item,
            itemKey,
            content: hit.content,
            cached: true,
            ...(hit.attachments ? { attachments: hit.attachments } : {}),
            ...(hit.bundleItems ? { bundleItems: hit.bundleItems } : {}),
          };
          continue;
        }
      }

      const budgetErr = params.checkBudgetBeforeItem?.(spentUsd);
      if (budgetErr) {
        entries[idx] = { index: idx, item, itemKey, error: budgetErr };
        fatalError ??= budgetErr;
        if (failFast) return;
        continue;
      }

      executedCount += 1;
      try {
        const outcome = await params.runItem(item, idx, itemKey);
        if (outcome.cost) spentUsd += outcome.cost.estimatedUsd;
        if (outcome.error) {
          entries[idx] = { index: idx, item, itemKey, error: outcome.error, ...(outcome.cost ? { cost: outcome.cost } : {}) };
          if (failFast && !fatalError) fatalError = `item_${idx}_failed: ${outcome.error}`;
        } else {
          entries[idx] = {
            index: idx,
            item,
            itemKey,
            content: outcome.content,
            cached: false,
            ...(outcome.attachments ? { attachments: outcome.attachments } : {}),
            ...(outcome.bundleItems ? { bundleItems: outcome.bundleItems } : {}),
            ...(outcome.cost ? { cost: outcome.cost } : {}),
          };
          if (memoDir) writeItemMemo(memoDir, itemKey, outcome);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        entries[idx] = { index: idx, item, itemKey, error: msg };
        if (failFast && !fatalError) fatalError = `item_${idx}_failed: ${msg}`;
      }
    }
  };

  const concurrency = Math.max(1, Math.min(maxConcurrency, Math.max(1, items.length)));
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const totalCost = mergeCosts(entries.map((e) => e?.cost));
  const failedCount = entries.filter((e) => Boolean(e?.error)).length;
  return { entries, ...(fatalError ? { fatalError } : {}), cacheHits, executedCount, failedCount, ...(totalCost ? { totalCost } : {}) };
}

// ── 1. `NodeConfig.fanout` 有界并发扇出执行器 ─────────────────────

export async function executeParallelFanout(
  host: RuntimeV2Host,
  rt: NodeRT,
  parentResult: NodeResultV2,
  ctx: {
    cwd: string;
    entry: number;
    blackboard: Record<string, { value: unknown; version: number }>;
    hooks: NodeHooksV2;
  },
): Promise<NodeResultV2> {
  const fanout = rt.plan.config.fanout!;
  const decision = evaluateFanoutPolicy(rt.plan.config);
  if (decision.action !== "execute_parallel_fanout" || !decision.workerPrefabId) {
    return parentResult;
  }
  const uid = rt.plan.uid;
  const workerPrefab = host.deps.prefabs.get(decision.workerPrefabId);
  if (!workerPrefab) {
    return {
      ...parentResult,
      error: `fanout_worker_prefab_missing: 未找到扇出工人预制件 ${decision.workerPrefabId}`,
    };
  }

  const items: unknown[] =
    Array.isArray(parentResult.plan) && parentResult.plan.length > 0
      ? parentResult.plan
      : extractArrayItems(parentResult.content ?? "", fanout.inputJsonPath);

  if (items.length === 0) {
    host.emit("fanout_expanded", uid, undefined, {
      workers: 0,
      maxConcurrency: decision.maxConcurrency,
      workerPrefabId: decision.workerPrefabId,
    });
    return parentResult;
  }

  const workerInstance: NodeInstanceDef = {
    uid: `${uid}__fan_worker`,
    prefabId: decision.workerPrefabId,
    primitive: workerPrefab.primitive,
    overrides: fanout.workerOverrides ?? {},
    lifecycle: "active",
    execMode: "active",
  };
  const workerConfig = host.deps.prefabs.resolveInstance(workerInstance);
  const workerConfigHash = StalenessEngine.computeConfigHash(workerConfig, workerPrefab.primitive);
  const maxConcurrency = decision.maxConcurrency ?? 4;
  const onItemError = decision.onItemError ?? "fail_fast";
  const memoDir = resolveMemoDir(
    ctx.cwd,
    host.graphId,
    host.branchId,
    "fanout-memo",
    uid,
    fanout.memoizeItems,
  );
  const useMemoRead = Boolean(memoDir) && fanout.retryFailedItemsOnly !== false;

  host.emit("fanout_expanded", uid, undefined, {
    workers: items.length,
    maxConcurrency,
    parallel: maxConcurrency > 1,
    workerPrefabId: decision.workerPrefabId,
  });

  const factory = host.budgetedExecutors ?? host.deps.executors;
  const batch = await runBoundedParallelItems({
    items,
    maxConcurrency,
    onItemError,
    signal: host.abort.signal,
    cwd: ctx.cwd,
    ...(memoDir ? { memoDir } : {}),
    useMemoRead,
    computeKey: (item) =>
      sha256Hex(canonicalJson({ v: 1, item, workerPrefabId: decision.workerPrefabId, workerConfigHash })).slice(0, 16),
    checkBudgetBeforeItem: (spentUsd) => {
      if (host.cancelled || host.abort.signal.aborted) return "aborted";
      const ex = host.runBudget?.exhausted();
      if (ex) return `budget_exceeded:${ex.reason}`;
      if (host.budget?.maxUsd !== undefined) {
        const limit = host.budget.maxUsd + host.extraBudgetUsd;
        const parentUsd = parentResult.cost?.estimatedUsd ?? 0;
        if (host.totalUsd + parentUsd + spentUsd >= limit) return `budget_exceeded:max_usd(${limit})`;
      }
      return undefined;
    },
    runItem: async (item, idx, itemKey) => {
      const childUid = `${uid}_f${idx}`;
      const itemStr = typeof item === "string" ? item : JSON.stringify(item);
      const childPlan: CompiledNodePlan = {
        uid: childUid,
        prefabId: decision.workerPrefabId,
        primitive: workerPrefab.primitive,
        execMode: "active",
        config: workerConfig,
        configHash: workerConfigHash,
        incoming: [],
        outgoing: [],
        barrierIncoming: [],
        rejectIncoming: [],
        rejectOutgoing: [],
        errorOutgoing: [],
        conditionalOutgoing: {},
      };
      host.emit("fanout_worker_started", childUid, undefined, { parent: uid, index: idx, itemKey });
      const executor = await factory.create(childPlan, {
        workspaceDir: ctx.cwd,
        graphId: host.graphId,
        runId: `${host.runId}__fan_${idx}`,
        branchId: `${host.branchId}__fan_${itemKey}`,
        hooks: ctx.hooks,
      });
      try {
        const req: NodeRequestV2 = {
          node: childPlan,
          input: itemStr,
          entry: ctx.entry,
          blackboardSlice: ctx.blackboard,
          cwd: ctx.cwd,
          hooks: ctx.hooks,
          signal: host.abort.signal,
        };
        const res = await executor.execute(req);
        if (res.error) {
          host.emit("fanout_worker_failed", childUid, undefined, { parent: uid, index: idx, error: res.error });
          return { content: res.content, error: res.error, ...(res.cost ? { cost: res.cost } : {}) };
        }
        host.emit("fanout_worker_completed", childUid, undefined, {
          parent: uid,
          index: idx,
          contentPreview: res.content.slice(0, 160),
        });
        return {
          content: res.content,
          ...(res.attachments ? { attachments: res.attachments } : {}),
          ...(res.bundleItems ? { bundleItems: res.bundleItems } : {}),
          ...(res.cost ? { cost: res.cost } : {}),
        };
      } finally {
        try {
          executor.dispose();
        } catch {
          /* ignore */
        }
      }
    },
  });

  const combinedCost = mergeCosts([parentResult.cost, batch.totalCost]);
  if (batch.fatalError) {
    return {
      ...parentResult,
      content: JSON.stringify(
        batch.entries.filter(Boolean).map((e) => ({ index: e.index, content: e.content, error: e.error })),
        null,
        2,
      ),
      error: `fanout_worker_failed: ${batch.fatalError}`,
      ...(combinedCost ? { cost: combinedCost } : {}),
      signalMeta: {
        fanout: true,
        total: items.length,
        cacheHits: batch.cacheHits,
        executedCount: batch.executedCount,
        failedCount: batch.failedCount,
        maxConcurrency,
      },
    };
  }

  const byUri = new Map<string, MediaAttachment>();
  const bundleItems: BundleItem[] = [];
  const manifest: Array<{
    index: number;
    item: unknown;
    itemKey: string;
    output?: string;
    error?: string;
    cached?: boolean;
    attachments: MediaAttachment[];
  }> = [];
  const joinedItems = batch.entries.map((entry, idx) => {
    const atts = entry?.attachments ?? [];
    for (const att of atts) {
      if (!byUri.has(att.uri)) byUri.set(att.uri, att);
    }
    const firstKind = atts[0]?.kind;
    const dtype: PortDataType =
      firstKind === "image" ? "image" : firstKind === "video" ? "video" : firstKind === "audio" ? "audio" : "text";
    bundleItems.push({
      id: `${uid}:fanout:${idx}`,
      label: `扇出项 #${idx + 1}`,
      dataType: dtype,
      fromNodeUid: uid,
      content: entry?.error ? `[ERROR] ${entry.error}` : (entry?.content ?? ""),
      ...(atts.length > 0 ? { attachments: [...atts] } : {}),
    });
    manifest.push({
      index: idx,
      item: entry?.item,
      itemKey: entry?.itemKey ?? String(idx),
      ...(entry?.error ? { error: entry.error } : { output: entry?.content ?? "" }),
      ...(entry?.cached !== undefined ? { cached: entry.cached } : {}),
      attachments: [...atts],
    });
    return entry?.error ? { index: idx, item: entry.item, error: entry.error } : (entry?.content ?? "");
  });

  const mergedAttachments = [...byUri.values()];
  const joinedContent =
    decision.join === "json"
      ? JSON.stringify(joinedItems, null, 2)
      : joinedItems.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n");

  const { plan: _consumedPlan, ...parentWithoutPlan } = parentResult;
  return {
    ...parentWithoutPlan,
    content: joinedContent,
    verdict: "PASS",
    route: "pass",
    ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
    bundleItems,
    portOutputs: {
      ...(parentResult.portOutputs ?? {}),
      manifest: {
        content: JSON.stringify(manifest, null, 2),
        ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
        bundleItems,
        dataType: "json",
      },
    },
    ...(combinedCost ? { cost: combinedCost } : {}),
    signalMeta: {
      fanout: true,
      total: items.length,
      cacheHits: batch.cacheHits,
      executedCount: batch.executedCount,
      failedCount: batch.failedCount,
      maxConcurrency,
    },
  };
}

// ── 2. `FlowLoop.executionMode === "parallel_map"` 真实并行循环执行器 ──

function formatParallelLoopCollected(
  entries: ReadonlyArray<{ item: unknown; content?: string; error?: string }>,
  collectMode: "array_json" | "newline" | "last" | undefined,
): string {
  const strings = entries.map((e) => (e.error ? `[ERROR] ${e.error}` : (e.content ?? "")));
  switch (collectMode ?? "array_json") {
    case "newline":
      return strings.join("\n");
    case "last":
      return strings.length > 0 ? strings[strings.length - 1]! : "";
    case "array_json":
    default: {
      const parsed = entries.map((e) => {
        if (e.error) return { item: e.item, error: e.error };
        try {
          return JSON.parse(e.content ?? "");
        } catch {
          return e.content ?? "";
        }
      });
      return JSON.stringify(parsed);
    }
  }
}

export async function executeFlowLoopParallelMap(
  host: RuntimeV2Host,
  rt: NodeRT,
  ctx: {
    input: string;
    cwd: string;
    portInputs: NonNullable<NodeRequestV2["portInputs"]>;
  },
): Promise<NodeResultV2 | undefined> {
  const cfg = rt.plan.config.flowLoop;
  if (
    !cfg ||
    cfg.role !== "driver" ||
    cfg.mode !== "for_each" ||
    cfg.executionMode !== "parallel_map" ||
    !host.runIsolatedSubTopology
  ) {
    return undefined;
  }

  const uid = rt.plan.uid;
  const bodyOutEdges = (rt.plan.conditionalOutgoing["body"] ?? [])
    .map((id) => host.plan.edges[id])
    .filter((e): e is EdgeDefV2 => Boolean(e));
  const loopBackEdges = Object.values(host.plan.edges).filter(
    (e) => e.enabled && e.kind === "return" && e.to === uid,
  );
  if (bodyOutEdges.length === 0 || loopBackEdges.length === 0) {
    return undefined;
  }

  // 收集循环体节点集合（returnResetSubgraph + loopBack 起点，不含 driver 自身）
  const bodySet = new Set<string>();
  for (const retEdge of loopBackEdges) {
    if (retEdge.from !== uid) bodySet.add(retEdge.from);
    for (const member of host.plan.returnResetSubgraph?.[retEdge.id] ?? []) {
      if (member !== uid) bodySet.add(member);
    }
  }
  const queue = bodyOutEdges.map((e) => e.to).filter((t) => t !== uid);
  for (const q of queue) bodySet.add(q);
  if (bodySet.size === 0) return undefined;

  const initInput = ctx.portInputs.in?.map((p) => p.content).join("\n") ?? ctx.input;
  const maxIterations = Math.max(1, cfg.maxIterations || 100);
  const items = extractArrayItems(initInput, cfg.inputJsonPath).slice(0, maxIterations);
  const maxConcurrency = Math.max(1, Math.min(32, Math.floor(cfg.maxConcurrency ?? 4)));
  const onItemError = cfg.onItemError ?? "fail_fast";

  // 标记外层循环体节点已被并行映射接管，避免外层调度器重复触发
  const markOuterBodyHandled = (): void => {
    for (const bUid of bodySet) {
      const bRt = host.nodes.get(bUid);
      if (bRt && bRt.status === "idle") {
        bRt.status = "complete";
        bRt.demanded = false;
        bRt.pending.clear();
      }
    }
  };

  if (items.length === 0) {
    markOuterBodyHandled();
    return {
      content: "[]",
      route: "done",
      bundleItems: [],
      portOutputs: {
        done: { content: "[]", dataType: "json" },
        manifest: { content: "[]", dataType: "json" },
      },
      signalMeta: { executionMode: "parallel_map", total: 0, cacheHits: 0, executedCount: 0, failedCount: 0 },
    };
  }

  // 构造单次迭代子拓扑模板（含虚拟输入源、外部静态入边源与虚拟汇总汇）
  // 若循环体末端存在只负责回环的 go_back 节点（如 builtin:loop-goback），
  // 在 parallel_map 子图中移除它并将其入边直连至 __pmap_out__，避免子图剥离 return 边后触发 E21。
  const strippedGoBackUids = new Set<string>();
  for (const rEdge of loopBackEdges) {
    if (!bodySet.has(rEdge.from)) continue;
    const nodePlan = host.plan.nodes[rEdge.from];
    if (nodePlan?.config.flowLoop?.role === "go_back") {
      strippedGoBackUids.add(rEdge.from);
    }
  }
  const activeBodySet = new Set([...bodySet].filter((b) => !strippedGoBackUids.has(b)));

  const baseNodes: Record<string, NodeInstanceDef> = {};
  const baseEdges: Record<string, EdgeDefV2> = {};
  for (const bUid of activeBodySet) {
    const inst = host.deps.topology.nodes[bUid];
    if (inst) baseNodes[bUid] = structuredClone(inst);
  }
  const extInputsSig: Array<{ edgeId: string; to: string; content: string }> = [];
  let extIdx = 0;
  let outEdgeIdx = 0;
  for (const edge of Object.values(host.plan.edges)) {
    if (!edge.enabled) continue;
    if (activeBodySet.has(edge.from) && activeBodySet.has(edge.to)) {
      baseEdges[edge.id] = structuredClone(edge);
    } else if (activeBodySet.has(edge.from) && strippedGoBackUids.has(edge.to)) {
      const outId = `__pmap_out_e_${outEdgeIdx++}`;
      baseEdges[outId] = {
        id: outId,
        from: edge.from,
        ...(edge.fromPort ? { fromPort: edge.fromPort } : {}),
        to: "__pmap_out__",
        kind: edge.kind === "conditional" ? "conditional" : "required",
        ...(edge.conditionRoute ? { conditionRoute: edge.conditionRoute } : {}),
        enabled: true,
      };
    } else if (!bodySet.has(edge.from) && edge.from !== uid && activeBodySet.has(edge.to) && edge.kind !== "reject" && edge.kind !== "error") {
      const pending = host.nodes.get(edge.to)?.pending.get(edge.id);
      if (pending) {
        const extUid = `__pmap_ext_${extIdx++}__`;
        baseNodes[extUid] = {
          uid: extUid,
          primitive: "source",
          lifecycle: "active",
          execMode: "active",
          overrides: {
            label: `外部输入 #${extIdx}`,
            toolMode: "none",
            tools: [],
            source: {
              active: true,
              supply: "infinite",
              mode: "text",
              defaultContent: pending.content,
              ...(pending.attachments && pending.attachments.length > 0 ? { attachments: pending.attachments } : {}),
            },
          },
        };
        baseEdges[`__pmap_e_${extUid}`] = {
          id: `__pmap_e_${extUid}`,
          from: extUid,
          to: edge.to,
          ...(edge.toPort ? { toPort: edge.toPort } : {}),
          kind: edge.kind === "optional" ? "optional" : "required",
          enabled: true,
        };
        extInputsSig.push({ edgeId: edge.id, to: edge.to, content: pending.content });
      }
    }
  }
  for (let i = 0; i < bodyOutEdges.length; i += 1) {
    const bEdge = bodyOutEdges[i]!;
    if (!bodySet.has(bEdge.to)) continue;
    const targetUid = strippedGoBackUids.has(bEdge.to) ? "__pmap_out__" : bEdge.to;
    baseEdges[`__pmap_in_e_${i}`] = {
      id: `__pmap_in_e_${i}`,
      from: "__pmap_in__",
      to: targetUid,
      ...(targetUid !== "__pmap_out__" && bEdge.toPort ? { toPort: bEdge.toPort } : {}),
      kind: "required",
      enabled: true,
    };
  }
  baseNodes.__pmap_out__ = {
    uid: "__pmap_out__",
    primitive: "sink",
    lifecycle: "active",
    execMode: "active",
    overrides: {
      label: "并行单项输出",
      toolMode: "none",
      tools: [],
      sink: { writeFile: false, outputPath: "", format: "raw" },
    },
  };
  for (let i = 0; i < loopBackEdges.length; i += 1) {
    const rEdge = loopBackEdges[i]!;
    if (!activeBodySet.has(rEdge.from)) continue;
    const outId = `__pmap_out_e_${outEdgeIdx++}`;
    baseEdges[outId] = {
      id: outId,
      from: rEdge.from,
      ...(rEdge.fromPort ? { fromPort: rEdge.fromPort } : {}),
      to: "__pmap_out__",
      kind: "required",
      enabled: true,
    };
  }

  const subGraphId = `${host.graphId}__pmap_${sanitizeSeg(uid)}`;
  const bodyTopoSig = sha256Hex(canonicalJson({ baseNodes, baseEdges, extInputsSig })).slice(0, 16);
  const memoDir = resolveMemoDir(
    ctx.cwd,
    host.graphId,
    host.branchId,
    "map-memo",
    uid,
    cfg.memoizeItems,
  );
  const useMemoRead = Boolean(memoDir) && cfg.retryFailedItemsOnly !== false;

  host.emit("flow_loop_parallel_map_started", uid, undefined, {
    total: items.length,
    maxConcurrency,
    onItemError,
    bodyNodes: [...bodySet].sort(),
  });

  const batch = await runBoundedParallelItems({
    items,
    maxConcurrency,
    onItemError,
    signal: host.abort.signal,
    cwd: ctx.cwd,
    ...(memoDir ? { memoDir } : {}),
    useMemoRead,
    computeKey: (item) => sha256Hex(canonicalJson({ v: 1, item, bodyTopoSig })).slice(0, 16),
    checkBudgetBeforeItem: (spentUsd) => {
      if (host.cancelled || host.abort.signal.aborted) return "aborted";
      const ex = host.runBudget?.exhausted();
      if (ex) return `budget_exceeded:${ex.reason}`;
      if (host.budget?.maxUsd !== undefined) {
        const limit = host.budget.maxUsd + host.extraBudgetUsd;
        if (host.totalUsd + spentUsd >= limit) return `budget_exceeded:max_usd(${limit})`;
      }
      return undefined;
    },
    runItem: async (item, idx, itemKey) => {
      const itemStr = typeof item === "string" ? item : JSON.stringify(item);
      const itemBranchId = `pmap_${sanitizeSeg(uid)}_${itemKey}`;
      const itemRunId = `${host.runId}__pmap_${idx}`;
      const subTopo: GraphTopologyDef = {
        schemaVersion: 2,
        id: subGraphId,
        name: `ParallelMap:${uid}`,
        profileTags: ["parallel-map"],
        version: 1,
        maxLoopCount: host.effectiveMaxLoopCount,
        blackboard: structuredClone(host.deps.topology.blackboard ?? {}),
        nodes: {
          ...structuredClone(baseNodes),
          __pmap_in__: {
            uid: "__pmap_in__",
            primitive: "source",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              label: `并行项 #${idx + 1}`,
              toolMode: "none",
              tools: [],
              source: { active: true, supply: "infinite", mode: "text", defaultContent: itemStr },
            },
          },
        },
        edges: structuredClone(baseEdges),
      };

      const subReport = await host.runIsolatedSubTopology!({
        topology: subTopo,
        branchId: itemBranchId,
        runId: itemRunId,
        goalText: itemStr,
      });

      const sinkEntries = host.archive
        .listEntries(subGraphId, itemBranchId, "__pmap_out__")
        .filter((rec) => rec.runId === itemRunId);
      const latestSink = sinkEntries[sinkEntries.length - 1];
      const itemCosts: Array<CostMetrics | undefined> = [];
      for (const bUid of bodySet) {
        for (const rec of host.archive.listEntries(subGraphId, itemBranchId, bUid)) {
          if (rec.runId === itemRunId && rec.cost) itemCosts.push(rec.cost);
        }
      }
      const itemCost = mergeCosts(itemCosts);

      if (subReport.status !== "completed") {
        const failEv = [...subReport.events].reverse().find((e) => e.type === "node_failed");
        const errText =
          typeof failEv?.data?.error === "string" && failEv.data.error
            ? failEv.data.error
            : `parallel_map_${subReport.status}: ${subReport.finalReason}`;
        return { content: "", error: errText, ...(itemCost ? { cost: itemCost } : {}) };
      }
      const content = latestSink?.output.content ?? subReport.outputs.__pmap_out__ ?? "";
      return {
        content,
        ...(latestSink?.output.attachments ? { attachments: latestSink.output.attachments } : {}),
        ...(latestSink?.output.bundleItems ? { bundleItems: latestSink.output.bundleItems } : {}),
        ...(itemCost ? { cost: itemCost } : {}),
      };
    },
  });

  host.emit("flow_loop_parallel_map_completed", uid, undefined, {
    total: items.length,
    cacheHits: batch.cacheHits,
    executedCount: batch.executedCount,
    failedCount: batch.failedCount,
    maxConcurrency,
    ...(batch.fatalError ? { error: batch.fatalError } : {}),
  });

  if (batch.fatalError) {
    return {
      content: JSON.stringify(
        batch.entries.filter(Boolean).map((e) => ({ index: e.index, content: e.content, error: e.error })),
        null,
        2,
      ),
      error: `flow_loop_parallel_map_failed: ${batch.fatalError}`,
      ...(batch.totalCost ? { cost: batch.totalCost } : {}),
      signalMeta: {
        executionMode: "parallel_map",
        total: items.length,
        cacheHits: batch.cacheHits,
        executedCount: batch.executedCount,
        failedCount: batch.failedCount,
        maxConcurrency,
      },
    };
  }

  markOuterBodyHandled();

  const byUri = new Map<string, MediaAttachment>();
  const bundleItems: BundleItem[] = [];
  const manifest: Array<{
    index: number;
    item: unknown;
    itemKey: string;
    output?: string;
    error?: string;
    cached?: boolean;
    attachments: MediaAttachment[];
  }> = [];

  for (let idx = 0; idx < batch.entries.length; idx += 1) {
    const entry = batch.entries[idx]!;
    const atts = entry.attachments ?? [];
    for (const att of atts) {
      if (!byUri.has(att.uri)) byUri.set(att.uri, att);
    }
    const firstKind = atts[0]?.kind;
    const dtype: PortDataType =
      firstKind === "image" ? "image" : firstKind === "video" ? "video" : firstKind === "audio" ? "audio" : "text";
    bundleItems.push({
      id: `${uid}:pmap:${idx}`,
      label: `并行循环项 #${idx + 1}`,
      dataType: dtype,
      fromNodeUid: uid,
      content: entry.error ? `[ERROR] ${entry.error}` : (entry.content ?? ""),
      ...(atts.length > 0 ? { attachments: [...atts] } : {}),
    });
    manifest.push({
      index: idx,
      item: entry.item,
      itemKey: entry.itemKey,
      ...(entry.error ? { error: entry.error } : { output: entry.content ?? "" }),
      ...(entry.cached !== undefined ? { cached: entry.cached } : {}),
      attachments: [...atts],
    });
  }

  const mergedAttachments = [...byUri.values()];
  const doneContent = formatParallelLoopCollected(batch.entries, cfg.collectMode);
  const manifestJson = JSON.stringify(manifest, null, 2);

  return {
    content: doneContent,
    route: "done",
    verdict: "PASS",
    ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
    bundleItems,
    portOutputs: {
      done: {
        content: doneContent,
        ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
        bundleItems,
        dataType: "json",
      },
      manifest: {
        content: manifestJson,
        ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
        bundleItems,
        dataType: "json",
      },
    },
    ...(batch.totalCost ? { cost: batch.totalCost } : {}),
    signalMeta: {
      executionMode: "parallel_map",
      total: items.length,
      cacheHits: batch.cacheHits,
      executedCount: batch.executedCount,
      failedCount: batch.failedCount,
      maxConcurrency,
      done: true,
    },
  };
}
