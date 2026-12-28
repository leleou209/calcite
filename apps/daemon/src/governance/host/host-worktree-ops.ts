/**
 * Isolated Worktree landing, discarding, and order-level aggregated diff/land operations
 * extracted from `host-mutations.ts` and wired to `@worktree-stack`.
 */
import type { Governance as G } from "@calcite/contract";
import { WorkspaceWriteLock } from "../../write-lock.ts";
import { collectSubtreeOrderIds as collectSubtreeFromSnapshot } from "../managed-run.ts";
import type {
  GovernanceWorktreePool,
  OrderWorktreeDiffSummary,
  OrderWorktreeLandResult,
  WorktreeDiffReport,
  WorktreeLandOptions,
} from "../worktree-pool.ts";
import type { Projection } from "../store.ts";
import type {
  HostRuntimeContext,
  WorktreeDiscardHostResult,
  WorktreeLandHostResult,
} from "./host-types.ts";

/** Collect `rootOrderId` + all descendant order IDs in BFS order. */
export function collectSubtreeOrderIds(
  orders: ReadonlyMap<string, G.OrderWrite>,
  rootOrderId: string,
): string[] {
  return collectSubtreeFromSnapshot({ orders }, rootOrderId);
}

/** Resolve target orderIds from single `orderId` (expands subtree) or explicit `orderIds[]`. */
export function resolveTargetOrderIds(
  state: Projection,
  input: { orderId?: string; orderIds?: readonly string[] },
): string[] {
  const out = new Set<string>();
  if (input.orderId !== undefined) {
    if (!state.orders.has(input.orderId)) {
      throw new Error(`找不到目标任务：${input.orderId}`);
    }
    for (const id of collectSubtreeOrderIds(state.orders, input.orderId)) {
      out.add(id);
    }
  }
  if (input.orderIds !== undefined) {
    for (const rawId of input.orderIds) {
      const id = rawId.trim();
      if (!id) continue;
      if (!state.orders.has(id)) {
        throw new Error(`找不到目标任务：${id}`);
      }
      out.add(id);
    }
  }
  if (out.size === 0) {
    throw new Error("请至少指定一个有效的 orderId 或 orderIds");
  }
  return [...out];
}

/** Synchronous cached order worktree summary used by `governance.view` (zero Git I/O). */
export function projectCachedOrderWorktreeSummary(
  pool: GovernanceWorktreePool | undefined,
  orderIds: readonly string[],
): OrderWorktreeDiffSummary | undefined {
  if (!pool || orderIds.length === 0) return undefined;
  return structuredClone(pool.getCachedOrderDiffSummary(orderIds));
}

export function createHostWorktreeOps(ctx: HostRuntimeContext) {
  const { domain, store, assertOpen } = ctx;
  const worktreeLandLock = new WorkspaceWriteLock();

  const mainLockAcquirer = () =>
    ctx.workspace.acquireMainWriteLock
      ?? (() => worktreeLandLock.acquire(`${domain.rootGraphId}:${domain.branchId}`, { mode: "write", queue: true }));

  async function landWorktree(
    runId: string,
    opts?: WorktreeLandOptions,
  ): Promise<WorktreeLandHostResult> {
    assertOpen();
    const pool = ctx.workspace.worktreePool;
    const lease = pool?.getLease(runId);
    if (!pool || !lease) throw new Error(`找不到工作树租约：${runId}`);
    const landed = await pool.land(runId, mainLockAcquirer(), opts);
    return { ...landed, runId, orderId: lease.orderId, stepId: lease.stepId };
  }

  async function discardWorktree(runId: string): Promise<WorktreeDiscardHostResult> {
    assertOpen();
    const pool = ctx.workspace.worktreePool;
    const lease = pool?.getLease(runId);
    if (!pool || !(await pool.discard(runId))) throw new Error(`找不到工作树租约：${runId}`);
    return { runId, discarded: true, ...(lease ? { orderId: lease.orderId, stepId: lease.stepId } : {}) };
  }

  async function collectOrderWorktreeSummary(input: {
    orderId?: string;
    orderIds?: readonly string[];
  }): Promise<OrderWorktreeDiffSummary> {
    assertOpen();
    const pool = ctx.workspace.worktreePool;
    if (!pool) throw new Error("当前工作区未启用隔离工作树池");
    const orderIds = resolveTargetOrderIds(store.snapshot(), input);
    return pool.collectOrderDiffSummary(orderIds);
  }

  async function collectWorktreeDiff(input: {
    runId?: string;
    orderId?: string;
    orderIds?: readonly string[];
    maxPatchBytes?: number;
  }): Promise<WorktreeDiffReport> {
    assertOpen();
    const pool = ctx.workspace.worktreePool;
    if (!pool) throw new Error("当前工作区未启用隔离工作树池");
    if (input.runId !== undefined) {
      return pool.collectWorktreeDiff({
        runId: input.runId,
        ...(input.maxPatchBytes !== undefined ? { maxPatchBytes: input.maxPatchBytes } : {}),
      });
    }
    const orderIds =
      input.orderId !== undefined || (input.orderIds && input.orderIds.length > 0)
        ? resolveTargetOrderIds(store.snapshot(), input)
        : undefined;
    return pool.collectWorktreeDiff({
      ...(orderIds ? { orderIds } : {}),
      ...(input.maxPatchBytes !== undefined ? { maxPatchBytes: input.maxPatchBytes } : {}),
    });
  }

  async function landOrderWorktrees(
    input: { orderId?: string; orderIds?: readonly string[] } & WorktreeLandOptions,
  ): Promise<OrderWorktreeLandResult> {
    assertOpen();
    const pool = ctx.workspace.worktreePool;
    if (!pool) throw new Error("找不到工作树租约：当前工作区未启用隔离工作树池");
    const orderIds = resolveTargetOrderIds(store.snapshot(), input);
    return pool.landOrder(orderIds, mainLockAcquirer(), {
      ...(input.landMode !== undefined ? { landMode: input.landMode } : {}),
      ...(input.branchName !== undefined ? { branchName: input.branchName } : {}),
      ...(input.commitMessage !== undefined ? { commitMessage: input.commitMessage } : {}),
      ...(input.forceOverrideOwnedPaths !== undefined ? { forceOverrideOwnedPaths: input.forceOverrideOwnedPaths } : {}),
    });
  }

  return {
    landWorktree,
    discardWorktree,
    collectOrderWorktreeSummary,
    collectWorktreeDiff,
    landOrderWorktrees,
  };
}
