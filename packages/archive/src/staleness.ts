/**
 * @calcite/archive —— 双哈希标脏传播与局部执行规划（StalenessEngine）。
 *
 * 语义单源：specs/02 §2。
 * - computeConfigHash：仅白名单字段参与哈希，改 label/布局/retry 绝不误标脏；
 * - computeInputHash：入边内容 + 黑板版本号规范化哈希；
 * - evaluate：按 topoOrder 单趟传播 muted > pinned > bypassed > empty > stale > fresh；
 * - planPartialExecution：full / dirty_only / replay_from_node / run_single_node / run_to_node。
 *
 * 说明：pinned 的「有效出口指纹」采用 pin.payload.content 的内容哈希，与 fresh 的
 * `sha256(output.content)` 保持同一比较域，否则被 Pin 的下游会永远误判 upstream_output_changed。
 *
 * —— 小P（M2 · @calcite/archive）
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
  HASHED_CONFIG_KEYS,
  NON_EXECUTION_CONFIG_KEYS,
  assertSafeId,
  canonicalJson,
  evaluateEdgeTransform,
  isSafeRelativePath,
  normalizeEdgeTransform,
  sha256Hex,
  type EdgeDefV2,
  type EdgeTransformConfig,
  type ExecutionPlanV2,
  type HashedConfigKey,
  type MediaAttachment,
  type NodeConfig,
  type NodePrimitive,
  type NonExecutionConfigKey,
  type PartialExecPlan,
  type PartialExecTarget,
  type SlotEntryRecord,
  type SlotInputPayload,
  type StaleReason,
  type StaleState,
  type StaleStatus,
} from "@calcite/contract";
import type { SlotArchiveStore, SlotEntryRecordWithDelivery } from "./slot-store.ts";

const MAX_LAZY_HASH_BYTES = 256 * 1024 * 1024;
const LAZY_HASH_CACHE_MAX_ENTRIES = 512;
const lazyFileHashCache = new Map<
  string,
  { mtimeMs: number; ctimeMs: number; size: number; sha256: string }
>();

function hasForbiddenSegment(relPath: string): boolean {
  return relPath
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((seg) => {
      const low = seg.replace(/[. ]+$/, "").toLowerCase();
      return low === ".git" || low === ".calcite";
    });
}

function isWithinBaseDir(baseReal: string, candidateReal: string): boolean {
  const isCaseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const a = isCaseInsensitive ? resolve(baseReal).toLowerCase() : resolve(baseReal);
  const b = isCaseInsensitive ? resolve(candidateReal).toLowerCase() : resolve(candidateReal);
  const rel = relative(a, b);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Wave C (RT-3)：当本地工作区附件省略 `att.sha256` 时，按需计算磁盘文件 SHA-256。
 * 严格约束在 `workspaceDir`（以及可选 `.calcite/graphs/<graphId>/assets/`）真实路径内，
 * 拦截路径穿越、符号链接逃逸与 `.git`/`.calcite` 敏感目录；缺失或越权一律安全返回 `""`。
 */
function resolveLazyAttachmentSha256(
  uri: string,
  workspaceDir?: string,
  graphId?: string,
): string {
  if (!workspaceDir) return "";
  const trimmed = uri.trim();
  if (!trimmed || trimmed.includes("://") || !isSafeRelativePath(trimmed) || hasForbiddenSegment(trimmed)) {
    return "";
  }
  let wsReal: string;
  try {
    wsReal = realpathSync(resolve(workspaceDir));
  } catch {
    return "";
  }

  let targetReal: string | undefined;
  const direct = resolve(wsReal, trimmed);
  if (existsSync(direct)) {
    try {
      const real = realpathSync(direct);
      if (isWithinBaseDir(wsReal, real) && !hasForbiddenSegment(relative(wsReal, real))) {
        targetReal = real;
      }
    } catch {
      /* ignore */
    }
  }

  const normUri = trimmed.replace(/\\/g, "/");
  if (!targetReal && graphId && normUri.startsWith("assets/")) {
    try {
      assertSafeId(graphId, "graphId");
      const graphRoot = resolve(wsReal, ".calcite", "graphs", graphId);
      const graphAssetsRoot = resolve(graphRoot, "assets");
      if (existsSync(graphAssetsRoot)) {
        const graphAssetsReal = realpathSync(graphAssetsRoot);
        const assetCand = resolve(graphRoot, normUri);
        if (isWithinBaseDir(wsReal, graphAssetsReal) && existsSync(assetCand)) {
          const real = realpathSync(assetCand);
          if (isWithinBaseDir(graphAssetsReal, real)) targetReal = real;
        }
      }
    } catch {
      /* ignore */
    }
  }

  if (!targetReal) return "";
  try {
    const st = statSync(targetReal);
    if (!st.isFile() || st.size > MAX_LAZY_HASH_BYTES) return "";
    const cached = lazyFileHashCache.get(targetReal);
    if (
      cached &&
      cached.mtimeMs === st.mtimeMs &&
      cached.ctimeMs === st.ctimeMs &&
      cached.size === st.size
    ) {
      // Bounded LRU touch: move hit to tail
      lazyFileHashCache.delete(targetReal);
      lazyFileHashCache.set(targetReal, cached);
      return cached.sha256;
    }
    const digest = createHash("sha256").update(readFileSync(targetReal)).digest("hex");
    if (lazyFileHashCache.has(targetReal)) {
      lazyFileHashCache.delete(targetReal);
    } else if (lazyFileHashCache.size >= LAZY_HASH_CACHE_MAX_ENTRIES) {
      const oldestKey = lazyFileHashCache.keys().next().value;
      if (oldestKey !== undefined) lazyFileHashCache.delete(oldestKey);
    }
    lazyFileHashCache.set(targetReal, {
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size: st.size,
      sha256: digest,
    });
    return digest;
  } catch {
    return "";
  }
}

export interface ComputeInputHashOptions {
  /** 可选工作区根目录：附件缺 `sha256` 时触发本地文件惰性 SHA-256 计算。 */
  workspaceDir?: string;
  /** 可选图 ID：支持解析 `.calcite/graphs/<graphId>/assets/` 下的图本地素材。 */
  graphId?: string;
}

/** 真正影响执行结果的配置字段白名单（单一事实源来自 @calcite/contract）。 */
export {
  HASHED_CONFIG_KEYS,
  NON_EXECUTION_CONFIG_KEYS,
  type HashedConfigKey,
  type NonExecutionConfigKey,
};

export interface EvaluateOptions {
  /** prefabId -> 当前预制件版本；用于检测 prefab_updated。 */
  prefabVersions?: Record<string, number>;
}

interface CompiledNodeWithPrefab {
  prefabId?: string;
  syncedPrefabVersion?: number;
}

export class StalenessEngine {
  // ── 哈希 ──────────────────────────────────────────────────

  /** 原语 + 白名单字段的规范化 SHA-256（与 @calcite/graph computeConfigHash 字节级一致）。 */
  static computeConfigHash(config: NodeConfig, primitive: NodePrimitive): string {
    const record = config as unknown as Record<string, unknown>;
    const picked: Record<string, unknown> = { primitive };
    for (const key of HASHED_CONFIG_KEYS) {
      const value = record[key];
      if (value !== undefined) picked[key] = value;
    }
    return sha256Hex(canonicalJson(picked));
  }

  /**
   * 入边内容 + 黑板版本号的规范化 SHA-256。兼容 `Record<edgeId, string>` 与 SlotInputPayload。
   *
   * W7-1：仅当 `attachments` 非空时，把规范化 `{ uri, sha256 }` 并入哈希；
   * Wave C (RT-3)：若提供 `opts.workspaceDir` 且本地工作区附件省略 `att.sha256`，
   * 惰性计算磁盘文件 SHA-256 并入指纹，保证磁盘图片/音视频原地替换必触发标脏；
   * 无附件或未传 `workspaceDir` 时输出与旧版字节级完全一致。
   */
  static computeInputHash(
    inputsByEdge: Record<string, SlotInputPayload | string>,
    blackboardVersions: Record<string, number>,
    attachments?: MediaAttachment[],
    opts?: ComputeInputHashOptions,
  ): string {
    const inputs = Object.keys(inputsByEdge)
      .sort()
      .map((edgeId) => {
        const payload = inputsByEdge[edgeId];
        if (typeof payload === "string") return { edgeId, content: payload };
        return { edgeId, content: payload.content, fromEntry: payload.fromEntry };
      });
    const blackboard = Object.keys(blackboardVersions)
      .sort()
      .map((key) => ({ key, version: blackboardVersions[key] }));
    const payload: Record<string, unknown> = { inputs, blackboardVersions: blackboard };
    if (attachments && attachments.length > 0) {
      // 规范化：保留影响多模态注入的 uri + 内容指纹（sha256 缺失且给 workspaceDir 时惰性哈希本地文件）。
      const normalized = attachments
        .map((a) => {
          const explicit = typeof a.sha256 === "string" && a.sha256.length > 0 ? a.sha256 : "";
          const resolvedSha =
            explicit || resolveLazyAttachmentSha256(a.uri, opts?.workspaceDir, opts?.graphId);
          return { uri: a.uri, sha256: resolvedSha };
        })
        .sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
      payload.attachments = normalized;
    }
    return sha256Hex(canonicalJson(payload));
  }

  /**
   * RT-2：单条边投递指纹（单源供 slot-committer、input-assembler 与 StalenessEngine 共用）。
   * - 无 `edge.transform` 时严格退化为 `sha256Hex(content)`，保持全部存量图字节级兼容；
   * - 有 `edge.transform` 时把规范化变换配置折叠进哈希，确保编辑变换规则必触发标脏。
   */
  static computeEdgeDeliveryHash(content: string, transform?: EdgeTransformConfig): string {
    const norm = normalizeEdgeTransform(transform);
    if (!norm) return sha256Hex(content);
    return sha256Hex(canonicalJson({ content, transform: norm }));
  }

  private static attachmentsSignature(attachments?: readonly MediaAttachment[]): string {
    if (!attachments || attachments.length === 0) return "";
    const normalized = attachments
      .map((a) => ({ uri: a.uri, kind: a.kind, sha256: a.sha256 ?? "" }))
      .sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
    return sha256Hex(canonicalJson(normalized));
  }

  private static rawSourceOutputContent(
    plan: ExecutionPlanV2,
    fromUid: string,
    rec: SlotEntryRecord,
  ): string {
    const fromNode = plan.nodes[fromUid];
    const mode = fromNode?.config.outputContract?.mode;
    if (mode === "plan_json" && rec.output.plan !== undefined) {
      return JSON.stringify(rec.output.plan, null, 2);
    }
    if (mode === "spec_json" && rec.output.spec !== undefined) {
      return JSON.stringify(rec.output.spec, null, 2);
    }
    return rec.output.content;
  }

  // ── 标脏传播 ──────────────────────────────────────────────

  /** 按 topoOrder 评估整张图的 StaleState（若存在逆拓扑前向边，最多 2 趟收敛防漏标脏）。 */
  static evaluate(
    plan: ExecutionPlanV2,
    archive: SlotArchiveStore,
    graphId: string,
    branchId: string,
    opts?: EvaluateOptions,
  ): Record<string, StaleState> {
    const result: Record<string, StaleState> = {};
    const effectiveOutputHash: Record<string, string> = {};
    const blackboard = archive.readBlackboard(graphId, branchId);
    const backEdgeSet = new Set(plan.backEdgeIds ?? []);

    // PERF-1：单次 evaluate 期内按节点缓存轻量槽位指针（无 readdirSync）与最新留档，避免 O(N+E) 重复读盘。
    const pointerCache = new Map<string, ReturnType<SlotArchiveStore["getSlotPointer"]>>();
    const entryCache = new Map<string, SlotEntryRecord | undefined>();
    const readPointer = (uid: string) => {
      let cached = pointerCache.get(uid);
      if (!cached) {
        cached = archive.getSlotPointer(graphId, branchId, uid);
        pointerCache.set(uid, cached);
      }
      return cached;
    };
    const readLatest = (uid: string): SlotEntryRecord | undefined => {
      if (entryCache.has(uid)) return entryCache.get(uid);
      const ptr = readPointer(uid);
      const rec =
        ptr.latestEntry !== undefined
          ? archive.getEntry(graphId, branchId, uid, ptr.latestEntry)
          : undefined;
      entryCache.set(uid, rec);
      return rec;
    };

    const pos = new Map<string, number>();
    for (let i = 0; i < plan.topoOrder.length; i++) pos.set(plan.topoOrder[i]!, i);
    let hasOutOfOrderEdge = false;
    for (const edge of Object.values(plan.edges)) {
      if (!edge.enabled) continue;
      if (edge.kind === "reject" || edge.kind === "error") continue;
      if (backEdgeSet.has(edge.id)) continue;
      const fromPos = pos.get(edge.from);
      const toPos = pos.get(edge.to);
      if (fromPos !== undefined && toPos !== undefined && fromPos > toPos) {
        hasOutOfOrderEdge = true;
        break;
      }
    }
    const maxPasses = hasOutOfOrderEdge ? Math.min(Math.max(2, plan.topoOrder.length + 1), 16) : 1;

    for (let pass = 0; pass < maxPasses; pass++) {
      let changed = false;
      for (const uid of plan.topoOrder) {
        const node = plan.nodes[uid];
        if (!node) throw new Error(`计划 topoOrder 含未知节点：${uid}`);
        const prev = result[uid];
        const slot = readPointer(uid);
        const latest = readLatest(uid);

        let nextState: StaleState;

        // 优先级 1：Mute 静音截断。
        if (node.execMode === "mute") {
          nextState = { nodeUid: uid, status: "muted", reasons: [] };
        } else if (slot.pin?.pinned) {
          // 优先级 2：Pin 冻结（阻断上游标脏向下传播）。
          nextState = {
            nodeUid: uid,
            status: "pinned",
            latestEntry: slot.latestEntry,
            reasons: [],
          };
          effectiveOutputHash[uid] = sha256Hex(this.pinDeliveryContent(slot.pin.payload));
        } else if (node.execMode === "bypass") {
          // 优先级 3：Bypass 旁路直通（透传上游标脏）。
          const sources = this.incomingSources(plan, uid);
          const staleUps = sources.filter((from) => this.isStaleLike(result[from]));
          nextState = {
            nodeUid: uid,
            status: "bypassed",
            reasons: staleUps.length > 0
              ? [
                  {
                    code: "upstream_stale",
                    sourceId: staleUps[0],
                    detail: `旁路节点透传上游标脏：${staleUps.join(", ")}`,
                  },
                ]
              : [],
          };
          // P0-02：bypass 的有效出口指纹取实际聚合载荷内容（有留档时），否则聚合上游指纹。
          effectiveOutputHash[uid] = latest
            ? sha256Hex(latest.output.content)
            : this.aggregateUpstreamHashes(
                sources
                  .filter((from) => effectiveOutputHash[from] !== undefined)
                  .map((from) => ({ uid: from, hash: effectiveOutputHash[from] })),
              );
        } else if (!latest) {
          // 优先级 4：空槽位（从未跑过或已被清空）。
          nextState = {
            nodeUid: uid,
            status: "empty",
            reasons: [{ code: "never_executed", detail: "节点尚无留档" }],
          };
        } else {
          // 优先级 5：逐项核对标脏原因（可多条并存）。
          const reasons: StaleReason[] = [];

          if (latest.configHash !== node.configHash) {
            reasons.push({
              code: "node_config_changed",
              detail: "节点配置哈希变化（仅统计影响执行的字段）",
            });
          }

          const nodeWithPrefab = node as CompiledNodeWithPrefab;
          if (nodeWithPrefab.prefabId && opts?.prefabVersions) {
            const prefabVersion = opts.prefabVersions[nodeWithPrefab.prefabId];
            if (prefabVersion !== undefined) {
              const synced = nodeWithPrefab.syncedPrefabVersion ?? 0;
              if (synced < prefabVersion) {
                reasons.push({
                  code: "prefab_updated",
                  sourceId: nodeWithPrefab.prefabId,
                  detail: `预制件 ${nodeWithPrefab.prefabId} 已从 v${synced} 升级到 v${prefabVersion}`,
                });
              }
            }
          }

          for (const key of node.config.blackboardReads ?? []) {
            // P1-31：缺失 key 优雅视为 version=0，不抛 TypeError。
            const currentVersion = blackboard[key]?.version ?? 0;
            const readVersion = latest.blackboardReadVersions[key];
            if (currentVersion !== readVersion) {
              reasons.push({
                code: "blackboard_changed",
                sourceId: key,
                detail: `黑板 '${key}' 版本变化：留档 v${String(readVersion ?? "无")} -> 当前 v${String(currentVersion)}`,
              });
            }
          }

          const isSelectiveJoin =
            node.config.joinPolicy === "XOR" || node.config.joinPolicy === "ANY";
          for (const edgeId of node.incoming) {
            const edge = plan.edges[edgeId];
            if (!edge || !edge.enabled) continue;
            if (edge.kind === "reject" || edge.kind === "error") continue;
            if (backEdgeSet.has(edgeId)) continue;
            const from = edge.from;
            const fromState = result[from];
            if (!fromState) continue;
            if (fromState.status === "muted") continue;
            const wasUsedInLatest = Object.prototype.hasOwnProperty.call(
              latest.inputsByEdge,
              edgeId,
            );
            // XOR / ANY 汇合节点仅消费获胜分支：未被选中且仍为空槽（skipped/empty）的旁路分支不构成标脏。
            if (isSelectiveJoin && !wasUsedInLatest && fromState.status === "empty") {
              continue;
            }
            if (fromState.status === "empty") {
              reasons.push({
                code: "upstream_cleared",
                sourceId: from,
                detail: `上游 ${from} 无留档（已清空或从未执行）`,
              });
              continue;
            }
            if (fromState.status === "stale") {
              reasons.push({
                code: "upstream_stale",
                sourceId: from,
                detail: `上游 ${from} 标脏`,
              });
              continue;
            }
            // P1-31：bypassed 节点自身带有上游标脏时，继续向下游透传。
            if (fromState.status === "bypassed" && fromState.reasons.length > 0) {
              reasons.push({
                code: "upstream_stale",
                sourceId: from,
                detail: `上游 ${from} 为旁路节点且继承标脏`,
              });
              continue;
            }
            // P0-02 / RT-2：优先取上游真实投递哈希，并把 edge.transform 折叠入比对域；
            // 当边级变换规则变更导致投递文本或附件集合变化时，确定性标脏下游节点。
            const input = latest.inputsByEdge[edgeId];
            const edgeDiff = this.checkIncomingEdgeChanged(
              plan,
              archive,
              graphId,
              branchId,
              edge,
              input,
              result,
              effectiveOutputHash,
              { readPointer, readLatest },
            );
            if (edgeDiff.changed) {
              reasons.push({
                code: "upstream_output_changed",
                sourceId: from,
                detail: edgeDiff.detail,
              });
            }
          }

          // Wave C (RT-3)：当节点引用省略 `sha256` 的本地工作区附件时，惰性核对磁盘文件 SHA-256，
          // 防止原地修改工作区图片/音视频后误判 fresh 缓存命中。
          if (reasons.length === 0) {
            const diskAttByUri = new Map<string, MediaAttachment>();
            if (node.primitive === "source" && node.config.source?.attachments) {
              for (const att of node.config.source.attachments) {
                if (att?.uri && !diskAttByUri.has(att.uri)) diskAttByUri.set(att.uri, att);
              }
            }
            for (const payload of Object.values(latest.inputsByEdge ?? {})) {
              for (const att of payload?.attachments ?? []) {
                if (att?.uri && !diskAttByUri.has(att.uri)) diskAttByUri.set(att.uri, att);
              }
            }
            const diskAtts = [...diskAttByUri.values()];
            const hasUnpinnedDiskFile = diskAtts.some(
              (a) =>
                (!a.sha256 || a.sha256.length === 0) &&
                resolveLazyAttachmentSha256(a.uri, archive.workspaceDir, graphId).length > 0,
            );
            if (hasUnpinnedDiskFile) {
              const contentMap: Record<string, string> = {};
              for (const [edgeId, payload] of Object.entries(latest.inputsByEdge ?? {})) {
                contentMap[edgeId] = payload.content;
              }
              const recomputedWithDisk = this.computeInputHash(
                contentMap,
                latest.blackboardReadVersions ?? {},
                diskAtts,
                { workspaceDir: archive.workspaceDir, graphId },
              );
              const recomputedWithoutDisk = this.computeInputHash(
                contentMap,
                latest.blackboardReadVersions ?? {},
                diskAtts,
              );
              if (
                latest.inputHash !== recomputedWithDisk &&
                latest.inputHash !== recomputedWithoutDisk
              ) {
                reasons.push({
                  code: "upstream_output_changed",
                  sourceId: uid,
                  detail: "本地工作区附件磁盘内容已变更（lazy sha256 失配）",
                });
              }
            }
          }

          if (reasons.length > 0) {
            nextState = { nodeUid: uid, status: "stale", latestEntry: latest.entry, reasons };
          } else {
            nextState = { nodeUid: uid, status: "fresh", latestEntry: latest.entry, reasons: [] };
            effectiveOutputHash[uid] = sha256Hex(latest.output.content);
          }
        }

        if (
          !prev ||
          prev.status !== nextState.status ||
          prev.reasons.length !== nextState.reasons.length
        ) {
          changed = true;
        }
        result[uid] = nextState;
      }
      if (!changed) break;
    }

    return result;
  }

  // ── 局部执行规划 ──────────────────────────────────────────

  /** 根据目标模式与标脏表生成确定性局部重做计划。 */
  static planPartialExecution(
    plan: ExecutionPlanV2,
    staleness: Record<string, StaleState>,
    target: PartialExecTarget,
    archive: SlotArchiveStore,
    graphId: string,
    branchId: string,
  ): PartialExecPlan {
    const statusOf = (uid: string): StaleStatus => staleness[uid]?.status ?? "empty";
    const inPlan = (uid: string): boolean => plan.nodes[uid] !== undefined;
    const topo = plan.topoOrder ?? Object.keys(plan.nodes);
    const ordered = (set: Set<string>): string[] => topo.filter((uid) => set.has(uid));

    switch (target.mode) {
      case "full": {
        const exec = new Set<string>();
        const reused = new Set<string>();
        const pruned = new Set<string>();
        for (const uid of topo) {
          const status = statusOf(uid);
          if (status === "muted") pruned.add(uid);
          else if (status === "pinned") reused.add(uid);
          else exec.add(uid);
        }
        return {
          target,
          nodesToExecute: ordered(exec),
          nodesReusedFromSlot: ordered(reused),
          nodesPruned: ordered(pruned),
        };
      }

      case "dirty_only": {
        const exec = new Set<string>();
        for (const uid of topo) {
          const status = statusOf(uid);
          if (status === "empty" || status === "stale") exec.add(uid);
        }
        // 连带重跑：执行集下游若不再 Pin/Mute 阻断，则必须重跑。
        let changed = true;
        while (changed) {
          changed = false;
          for (const uid of [...exec]) {
            for (const next of plan.forwardAdj?.[uid] ?? []) {
              if (exec.has(next)) continue;
              const status = statusOf(next);
              if (status === "pinned" || status === "muted") continue;
              exec.add(next);
              changed = true;
            }
          }
        }
        const reused = new Set<string>();
        const pruned = new Set<string>();
        for (const uid of topo) {
          if (exec.has(uid)) continue;
          const status = statusOf(uid);
          if (status === "fresh" || status === "pinned") reused.add(uid);
          else if (status === "bypassed") exec.add(uid);
          else if (status === "muted") pruned.add(uid);
        }
        return {
          target,
          nodesToExecute: ordered(exec),
          nodesReusedFromSlot: ordered(reused),
          nodesPruned: ordered(pruned),
        };
      }

      case "replay_from_node": {
        if (!inPlan(target.nodeUid)) throw new Error(`目标节点不在计划内：${target.nodeUid}`);
        const exec = new Set<string>();
        const pruned = new Set<string>();
        const forceThroughPinned =
          (target as { forceThroughPinned?: boolean }).forceThroughPinned === true;
        const queue = [target.nodeUid];
        const visited = new Set([target.nodeUid]);
        while (queue.length > 0) {
          const uid = queue.shift()!;
          const status = statusOf(uid);
          if (status === "muted") {
            pruned.add(uid);
            continue;
          }
          if (status === "pinned") {
            // P1-07：默认遇 Pin 停止穿透；forceThroughPinned 时继续向下游扩展。
            if (forceThroughPinned) {
              for (const next of plan.forwardAdj?.[uid] ?? []) {
                if (!visited.has(next)) {
                  visited.add(next);
                  queue.push(next);
                }
              }
            }
            continue;
          }
          exec.add(uid);
          for (const next of plan.forwardAdj?.[uid] ?? []) {
            if (!visited.has(next)) {
              visited.add(next);
              queue.push(next);
            }
          }
        }
        // 执行集边界的直接上游（fresh/pinned）复用；被强制穿透的 Pin 节点也复用。
        const reused = new Set<string>();
        for (const uid of exec) {
          for (const from of this.incomingSources(plan, uid)) {
            if (exec.has(from)) continue;
            const status = statusOf(from);
            if (status === "fresh" || status === "pinned") reused.add(from);
          }
        }
        for (const uid of visited) {
          if (statusOf(uid) === "pinned") reused.add(uid);
        }
        if (exec.size === 0 && statusOf(target.nodeUid) === "pinned") reused.add(target.nodeUid);

        let rollbackSnapRef: string | undefined;
        if (target.rollbackWorkspace === true) {
          rollbackSnapRef = this.latestSnapBefore(archive, graphId, branchId, target.nodeUid)
            ?? this.findAncestorSnapBefore(plan, archive, graphId, branchId, target.nodeUid);
        }
        return {
          target,
          nodesToExecute: ordered(exec),
          nodesReusedFromSlot: ordered(reused),
          nodesPruned: ordered(pruned),
          rollbackSnapRef,
        };
      }

      case "run_single_node": {
        if (!inPlan(target.nodeUid)) throw new Error(`目标节点不在计划内：${target.nodeUid}`);
        const status = statusOf(target.nodeUid);
        if (status === "muted") {
          return { target, nodesToExecute: [], nodesReusedFromSlot: [], nodesPruned: [target.nodeUid] };
        }
        if (status === "pinned") {
          return { target, nodesToExecute: [], nodesReusedFromSlot: [target.nodeUid], nodesPruned: [] };
        }
        // 校验所有非 mute 必达上游均有 latestEntry 或 Pin。
        for (const edgeId of plan.nodes[target.nodeUid].barrierIncoming) {
          const edge = plan.edges[edgeId];
          if (!edge || !edge.enabled) continue;
          const fromState = staleness[edge.from];
          if (fromState?.status === "muted") continue;
          const ok =
            fromState?.status === "pinned" ||
            archive.getSlotMeta(graphId, branchId, edge.from).latestEntry !== undefined;
          if (!ok) {
            throw new Error(
              `missing_upstream_slot：节点 ${target.nodeUid} 的必达上游 ${edge.from} 既无留档也未 Pin`,
            );
          }
        }
        const reused = new Set<string>();
        for (const from of this.incomingSources(plan, target.nodeUid)) {
          const s = statusOf(from);
          if (s === "muted") continue;
          reused.add(from);
        }
        // UI 单节点重跑默认保持既有“回滚到该节点上次 run 前快照”语义；
        // 显式 rollbackWorkspace=false（治理受管运行）不得抹除其它步骤已产出的工作区文件。
        const rollbackSnapRef = target.rollbackWorkspace === false
          ? undefined
          : this.latestSnapBefore(archive, graphId, branchId, target.nodeUid);
        return {
          target,
          nodesToExecute: [target.nodeUid],
          nodesReusedFromSlot: ordered(reused),
          nodesPruned: [],
          rollbackSnapRef,
        };
      }

      case "run_to_node": {
        if (!inPlan(target.nodeUid)) throw new Error(`目标节点不在计划内：${target.nodeUid}`);
        const ancestors = this.reverseBfs(plan, target.nodeUid);
        ancestors.add(target.nodeUid);
        const exec = new Set<string>();
        const reused = new Set<string>();
        const pruned = new Set<string>();
        for (const uid of topo) {
          if (!ancestors.has(uid)) {
            pruned.add(uid);
            continue;
          }
          const status = statusOf(uid);
          if (status === "empty" || status === "stale" || status === "bypassed") exec.add(uid);
          else if (status === "fresh" || status === "pinned") reused.add(uid);
          else pruned.add(uid);
        }
        return {
          target,
          nodesToExecute: ordered(exec),
          nodesReusedFromSlot: ordered(reused),
          nodesPruned: ordered(pruned),
        };
      }

      default: {
        const never: never = target;
        throw new Error(`未知局部执行模式：${JSON.stringify(never)}`);
      }
    }
  }

  // ── 内部助手 ──────────────────────────────────────────────

  /** 启用入边来源（排除 reject / error 与条件回边）。 */
  private static incomingSources(plan: ExecutionPlanV2, uid: string): string[] {
    const backEdges = plan.backEdgeIds ? new Set(plan.backEdgeIds) : undefined;
    const out: string[] = [];
    for (const edge of Object.values(plan.edges)) {
      if (
        edge.to === uid &&
        edge.enabled &&
        edge.kind !== "reject" &&
        edge.kind !== "error" &&
        !backEdges?.has(edge.id)
      ) {
        out.push(edge.from);
      }
    }
    return out;
  }

  private static aggregateUpstreamHashes(parts: Array<{ uid: string; hash: string }>): string {
    const sorted = [...parts].sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
    return sha256Hex(canonicalJson(sorted.map((p) => [p.uid, p.hash])));
  }

  /** Pin 实际下发的字符串（与下游 inputsByEdge.content 走同一哈希函数）。 */
  private static pinDeliveryContent(payload: {
    content: string;
    plan?: string[];
    spec?: Record<string, unknown>;
  }): string {
    if (typeof payload.content === "string" && payload.content.length > 0) return payload.content;
    if (payload.plan !== undefined) return JSON.stringify(payload.plan);
    if (payload.spec !== undefined) return JSON.stringify(payload.spec);
    return payload.content ?? "";
  }

  /** 上游状态是否视为「脏」（含 bypass 继承标脏）。 */
  private static isStaleLike(state: StaleState | undefined): boolean {
    if (!state) return false;
    if (state.status === "stale" || state.status === "empty") return true;
    if (state.status === "bypassed") return state.reasons.length > 0;
    return false;
  }

  private static latestRecord(
    archive: SlotArchiveStore,
    graphId: string,
    branchId: string,
    nodeUid: string,
  ): SlotEntryRecord | undefined {
    const meta = archive.getSlotMeta(graphId, branchId, nodeUid);
    if (meta.latestEntry === undefined) return undefined;
    return archive.getEntry(graphId, branchId, nodeUid, meta.latestEntry) ?? undefined;
  }

  /**
   * P0-02 / W21-6 / RT-2：核对入边上游产物与边级 `transform` 是否与下游留档输入一致。
   * - 无 `edge.transform` 且上游未带旧 transform 时，完全沿用 `sha256Hex(content)` 同域比对；
   * - 编辑 `edge.transform` 后，若 `deliveredByEdge[edgeId].hash` 不再匹配当前 transform 指纹，
   *   则用当前 `edge.transform` 对上游原始输出重算期望文本与附件并比对下游留档，确定性触发下游标脏。
   */
  private static checkIncomingEdgeChanged(
    plan: ExecutionPlanV2,
    archive: SlotArchiveStore,
    graphId: string,
    branchId: string,
    edge: EdgeDefV2,
    input: SlotInputPayload | undefined,
    result: Record<string, StaleState>,
    effectiveOutputHash: Record<string, string>,
    cache?: {
      readPointer: (uid: string) => ReturnType<SlotArchiveStore["getSlotPointer"]>;
      readLatest: (uid: string) => SlotEntryRecord | undefined;
    },
  ): { changed: boolean; detail: string } {
    const from = edge.from;
    const edgeId = edge.id;
    const normTransform = normalizeEdgeTransform(edge.transform);
    const actualContent = input?.content ?? "";
    const actualContentHash = sha256Hex(actualContent);

    if (result[from]?.status === "pinned") {
      const meta = cache ? cache.readPointer(from) : archive.getSlotPointer(graphId, branchId, from);
      const payload = meta.pin?.payload;
      if (payload) {
        const rawPin = this.pinDeliveryContent(payload);
        if (normTransform) {
          const transformed = evaluateEdgeTransform(rawPin, undefined, normTransform);
          if (sha256Hex(transformed.content) !== actualContentHash) {
            return { changed: true, detail: `入边 ${edgeId} 的变换规则或 Pin 上游产出变化` };
          }
          return { changed: false, detail: "" };
        }
        if (sha256Hex(rawPin) !== actualContentHash) {
          return { changed: true, detail: `入边 ${edgeId} 的上游产出内容变化` };
        }
        return { changed: false, detail: "" };
      }
    }

    const rec = cache ? cache.readLatest(from) : this.latestRecord(archive, graphId, branchId, from);
    const delivered = (rec as SlotEntryRecordWithDelivery | undefined)?.deliveredByEdge?.[edgeId];
    if (delivered?.hash) {
      const expectedDeliveredHash = this.computeEdgeDeliveryHash(delivered.content, normTransform);
      if (delivered.hash === expectedDeliveredHash) {
        if (actualContentHash !== sha256Hex(delivered.content)) {
          return { changed: true, detail: `入边 ${edgeId} 的上游产出内容变化` };
        }
        return { changed: false, detail: "" };
      }
      // deliveredByEdge 的哈希与当前 edge.transform 不一致（边级变换被新增、修改或移除）
      const fromNode = plan.nodes[from];
      const canRecomputeFromOutput =
        rec !== undefined &&
        !edge.fromPort &&
        fromNode?.primitive !== "judge";
      if (!canRecomputeFromOutput || !rec) {
        return { changed: true, detail: `入边 ${edgeId} 的边级变换规则（transform）已变更` };
      }
      const rawContent = this.rawSourceOutputContent(plan, from, rec);
      const recomputed = evaluateEdgeTransform(
        rawContent,
        rec.output.attachments,
        normTransform,
        rec.output.bundleItems,
      );
      if (recomputed.content !== actualContent) {
        return { changed: true, detail: `入边 ${edgeId} 的边级变换规则（transform）已变更` };
      }
      if (
        this.attachmentsSignature(recomputed.attachments) !==
        this.attachmentsSignature(input?.attachments)
      ) {
        return { changed: true, detail: `入边 ${edgeId} 的附件过滤规则（pickAttachments）已变更` };
      }
      return { changed: false, detail: "" };
    }

    if (normTransform && rec) {
      const rawContent = this.rawSourceOutputContent(plan, from, rec);
      const recomputed = evaluateEdgeTransform(
        rawContent,
        rec.output.attachments,
        normTransform,
        rec.output.bundleItems,
      );
      if (
        recomputed.content !== actualContent ||
        this.attachmentsSignature(recomputed.attachments) !==
          this.attachmentsSignature(input?.attachments)
      ) {
        return { changed: true, detail: `入边 ${edgeId} 的边级变换规则（transform）已变更` };
      }
      return { changed: false, detail: "" };
    }

    const expected = effectiveOutputHash[from];
    if (actualContentHash !== expected) {
      return { changed: true, detail: `入边 ${edgeId} 的上游产出内容变化` };
    }
    return { changed: false, detail: "" };
  }

  private static reverseBfs(plan: ExecutionPlanV2, start: string): Set<string> {
    const out = new Set<string>();
    const queue = [start];
    const visited = new Set([start]);
    while (queue.length > 0) {
      const uid = queue.shift()!;
      for (const prev of plan.reverseAdj?.[uid] ?? []) {
        if (visited.has(prev)) continue;
        visited.add(prev);
        out.add(prev);
        queue.push(prev);
      }
    }
    return out;
  }

  private static latestSnapBefore(
    archive: SlotArchiveStore,
    graphId: string,
    branchId: string,
    nodeUid: string,
  ): string | undefined {
    const meta = archive.getSlotMeta(graphId, branchId, nodeUid);
    if (meta.latestEntry === undefined) return undefined;
    const rec = archive.getEntry(graphId, branchId, nodeUid, meta.latestEntry);
    return rec?.workspaceSnapBefore;
  }

  private static findAncestorSnapBefore(
    plan: ExecutionPlanV2,
    archive: SlotArchiveStore,
    graphId: string,
    branchId: string,
    start: string,
  ): string | undefined {
    const queue = [start];
    const visited = new Set([start]);
    while (queue.length > 0) {
      const uid = queue.shift()!;
      const ref = this.latestSnapBefore(archive, graphId, branchId, uid);
      if (ref) return ref;
      for (const prev of plan.reverseAdj?.[uid] ?? []) {
        if (visited.has(prev)) continue;
        visited.add(prev);
        queue.push(prev);
      }
    }
    return undefined;
  }
}
