/**
 * @calcite/runtime v2 —— 任务缓存键与挂载资料一致性校验（拆自 runtime-v2.ts，A15 防止不同步骤/输入串档命中）。
 */
import {
  canonicalJson,
  sha256Hex,
  type ExecutionPlanV2,
  type NodeRequestV2,
  type PartialExecPlan,
  type RunGoal,
  type SlotEntryRecord,
  type StaleState,
  type TriggerRunContext,
} from "@calcite/contract";
import { demoteMismatchedReuseNodes } from "./checkpoint-resume.ts";
import type { RuntimeV2Deps, SlotEntryWithTaskKey } from "./types.ts";

export interface TaskCacheContext {
  readonly plan: ExecutionPlanV2;
  readonly partial: PartialExecPlan;
  readonly staleness: Record<string, StaleState>;
  readonly deps: RuntimeV2Deps;
  readonly runGoal?: RunGoal;
  readonly triggerContext?: TriggerRunContext;
  readonly mountedMaterials: Map<string, NonNullable<NodeRequestV2["taskMaterials"]>>;
  readonly latestEntry: (uid: string) => SlotEntryRecord | undefined;
}

export function resolveTaskMaterialsForNode(
  ctx: TaskCacheContext,
  uid: string,
): NodeRequestV2["taskMaterials"] {
  const target = ctx.partial.target;
  const assigned =
    ctx.deps.managedRun && "nodeUid" in target && target.nodeUid === uid
      ? ctx.deps.taskMaterials
      : undefined;
  const ids = ctx.plan.nodes[uid]?.config.cabinetMounts;
  if (!ids?.length || !ctx.deps.resolveCabinetMounts) return assigned;
  let snapshot = ctx.mountedMaterials.get(uid);
  if (!snapshot) {
    try {
      snapshot = ctx.deps.resolveCabinetMounts(ids, assigned);
    } catch (error) {
      throw new Error(
        `节点 ${ctx.plan.nodes[uid]!.config.label || uid} 无法读取挂载资料，请检查文件柜。 ${error instanceof Error ? error.message : ""}`,
        { cause: error },
      );
    }
    ctx.mountedMaterials.set(uid, snapshot);
  }
  return snapshot;
}

export function computeTaskCacheKey(ctx: TaskCacheContext, uid: string): string | undefined {
  const goal = ctx.runGoal?.text?.trim();
  const fireId = ctx.triggerContext?.fireId?.trim();
  const node = ctx.plan.nodes[uid];
  if (!node || (!goal && !fireId && !node.config.cabinetMounts?.length)) return undefined;
  const refs = resolveTaskMaterialsForNode(ctx, uid)?.map(
    ({ content: _, ...index }: { content?: unknown } & Record<string, unknown>) => index,
  );
  return sha256Hex(
    canonicalJson({
      v: 1,
      nodeUid: uid,
      ...(goal ? { goal } : {}),
      ...(fireId ? { triggerFireId: fireId } : {}),
      configHash: node.configHash,
      ...(refs?.length ? { refs } : {}),
    }),
  );
}

export function recordedTaskKey(entry: SlotEntryRecord): string | undefined {
  const value = (entry as SlotEntryWithTaskKey).taskKey;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** 无任务键（历史条目/无目标运行）保持原复用规则；有键时必须严格一致。 */
export function taskKeyMatchesEntry(
  ctx: TaskCacheContext,
  uid: string,
  entry: SlotEntryRecord,
): boolean {
  const target = ctx.partial.target;
  if (ctx.staleness[uid]?.status === "pinned") return true;
  if (ctx.plan.nodes[uid]?.config.cabinetMounts?.length) {
    if ((target.mode === "run_single_node" && uid !== target.nodeUid) || target.mode === "replay_from_node") {
      return true;
    }
    if (!ctx.deps.resolveCabinetMounts) return false;
    // An unavailable cabinet is a node failure. Do not abort scheduling before the node can report it.
    try {
      resolveTaskMaterialsForNode(ctx, uid);
    } catch {
      return false;
    }
  }
  const expected = computeTaskCacheKey(ctx, uid);
  if (expected === undefined) return true;
  return recordedTaskKey(entry) === expected;
}

export function buildTaskKeyField(
  ctx: TaskCacheContext,
  uid: string,
): { taskKey?: string; temporaryBaseHash?: string } {
  // Failed resolution and bypasses have no snapshot to sign. Never resolve again while recording an error.
  const key =
    ctx.plan.nodes[uid]?.config.cabinetMounts?.length && !ctx.mountedMaterials.has(uid)
      ? undefined
      : computeTaskCacheKey(ctx, uid);
  const base = ctx.deps.temporaryBase;
  return {
    ...(key === undefined ? {} : { taskKey: key }),
    ...(base?.uid === uid ? { temporaryBaseHash: base.configHash } : {}),
  };
}

/**
 * 在执行前核对所有「复用槽位」的任务缓存键。键不一致的复用节点及其复用下游
 * 必须降级为真实执行；否则 A14 的 S3 会把 S1 的产物当成 fresh 缓存直接交付。
 */
export function reconcileTaskCacheEntries(
  ctx: TaskCacheContext,
  taskKeyDemotions: Set<string>,
): void {
  const target = ctx.partial.target;
  if (ctx.deps.managedRun && target.mode === "run_single_node") {
    const required = new Set(
      ctx.plan.nodes[target.nodeUid]!.barrierIncoming.map((id) => ctx.plan.edges[id]?.from),
    );
    ctx.partial.nodesReusedFromSlot = ctx.partial.nodesReusedFromSlot.filter((uid) => {
      const status = ctx.staleness[uid]?.status;
      if (uid === target.nodeUid || status === "pinned") return true;
      const entry = ctx.latestEntry(uid);
      // A temporary result is valid as an explicit input, never a default task cache hit.
      const handoff =
        status === "stale" &&
        (entry as SlotEntryWithTaskKey | undefined)?.temporaryBaseHash ===
          ctx.plan.nodes[uid]!.configHash &&
        ctx.staleness[uid]!.reasons.every((r) => r.code === "node_config_changed");
      if ((status === "fresh" || handoff) && entry && (entry.status === "completed" || entry.status === "bypassed")) {
        return true;
      }
      if (!required.has(uid)) return false;
      throw new Error(`节点 ${target.nodeUid} 缺少有效的上游输入 ${uid}，请先补齐输入或选择连同上游执行。`);
    });
    return;
  }
  if (
    !ctx.runGoal?.text?.trim() &&
    !ctx.triggerContext?.fireId?.trim() &&
    !ctx.partial.nodesReusedFromSlot.some((uid) => ctx.plan.nodes[uid]?.config.cabinetMounts?.length)
  ) {
    return;
  }
  const demoted = demoteMismatchedReuseNodes(
    ctx.plan,
    ctx.partial,
    ctx.staleness,
    (uid) => {
      if (!ctx.plan.nodes[uid]) return false;
      const latest = ctx.latestEntry(uid);
      return Boolean(latest && !taskKeyMatchesEntry(ctx, uid, latest));
    },
  );
  for (const uid of demoted) taskKeyDemotions.add(uid);
}
