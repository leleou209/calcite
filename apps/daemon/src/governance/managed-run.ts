import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RunMetaStore } from "@calcite/store";
import {
  actionRunId,
  checkManagedPlan,
  lookupManagedRunRecord,
  type Governance as G,
  type ManagedGrant,
  type ManagedGuard,
  type ManagedPlanAccess,
} from "@calcite/contract";

export { actionRunId, checkManagedPlan, type ManagedGrant, type ManagedGuard, type ManagedPlanAccess };

export interface ManagedOrdersSnapshot {
  orders: ReadonlyMap<string, G.OrderWrite>;
}

export interface UpstreamWorktreeLeaseRef {
  runId: string;
  orderId: string;
  stepId: string;
  createdAt?: number;
}

export interface UpstreamWorktreePoolView {
  getLease(runId: string): UpstreamWorktreeLeaseRef | undefined;
  listLeases(orderId?: string): readonly UpstreamWorktreeLeaseRef[];
}

export interface UpstreamWorktreeResolution {
  upstreamRunIds: string[];
  orderIds: string[];
}

export function lookupRun(
  dir: string,
  domain: G.Domain,
  actionId: string,
  active: boolean,
  request?: G.ManagedRun,
): G.RunLookup {
  return lookupManagedRunRecord(
    dir,
    domain,
    actionId,
    active,
    {
      exists: existsSync,
      readText: (p) => readFileSync(p, "utf8"),
      readMeta: (d) => new RunMetaStore(d).readMeta(),
      joinPath: (...segments) => join(...segments),
    },
    request,
  );
}

/** 收集指定根订单及其全部后代子订单 ID（稳定广度优先序，防环）。 */
export function collectSubtreeOrderIds(
  snapshot: ManagedOrdersSnapshot,
  rootOrderId: string,
): string[] {
  const result: string[] = [];
  const visited = new Set<string>();
  const queue: string[] = [rootOrderId];

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    if (!currentId || visited.has(currentId)) continue;
    visited.add(currentId);
    result.push(currentId);

    const children: string[] = [];
    for (const [id, write] of snapshot.orders) {
      if (write.order.parent?.orderId === currentId && !visited.has(id)) {
        children.push(id);
      }
    }
    children.sort();
    for (const childId of children) queue.push(childId);
  }
  return result;
}

function isLeaseActive(
  runId: string,
  poolOrActive?: UpstreamWorktreePoolView | ReadonlySet<string>,
): boolean {
  if (poolOrActive === undefined) return true;
  if ("has" in poolOrActive && typeof poolOrActive.has === "function") {
    return poolOrActive.has(runId);
  }
  return (poolOrActive as UpstreamWorktreePoolView).getLease(runId) !== undefined;
}

function isStepCompleted(step: G.Step, allowReview: boolean): boolean {
  return step.status === "accepted" || (allowReview && step.status === "review");
}

/**
 * 解析受管治理步骤启动时应集成的上游未合入 Worktree runId 列表（拓扑依赖优先）：
 * 1. 若当前订单为子订单，先沿 `order.parent` 向上收集祖先父步骤 `needs` 链上已完成的上游 runId；
 * 2. 收集同一根任务子树中其它活跃/已验收兄弟订单内已完成（`accepted` / `review`）步骤仍持有的未合入租约
 *    （支持 Depth-2 并行兄弟指挥官通过看板协商后直接集成彼此代码，严格排除 `running`/`blocked` 步骤、
 *    `cancelled`/`superseded` 订单及并发无关根任务）；
 * 3. 收集本步骤 `step.needs` 传递闭包中已完成（`accepted` 或 `review`）步骤的 runId（含子订单子树）；
 * 4. 补充同订单内其它已验收（`accepted`）前置步骤仍持有活跃 worktree 租约的 runId；
 * 5. 若提供 `poolOrActive`，仅保留当前池中仍活跃未合入的租约（已合入或已丢弃者自动忽略）。
 */
export function resolveUpstreamWorktreeRuns(
  snapshot: ManagedOrdersSnapshot,
  orderId: string,
  stepId: string,
  poolOrActive?: UpstreamWorktreePoolView | ReadonlySet<string>,
): UpstreamWorktreeResolution {
  const write = snapshot.orders.get(orderId);
  if (!write) return { upstreamRunIds: [], orderIds: [orderId] };

  const collectedRuns: string[] = [];
  const seenRuns = new Set<string>();
  const relatedOrders = new Set<string>([orderId]);

  const recordRun = (runId: string, sourceOrderId: string): void => {
    if (!runId || seenRuns.has(runId)) return;
    if (!isLeaseActive(runId, poolOrActive)) return;
    seenRuns.add(runId);
    collectedRuns.push(runId);
    relatedOrders.add(sourceOrderId);
  };

  const collectOrderSubtreeRuns = (
    targetOrderId: string,
    visitedOrders: Set<string>,
    allowReview: boolean,
  ): void => {
    if (visitedOrders.has(targetOrderId)) return;
    visitedOrders.add(targetOrderId);
    const targetWrite = snapshot.orders.get(targetOrderId);
    if (!targetWrite) return;
    if (targetWrite.order.status === "cancelled" || targetWrite.order.status === "superseded") return;
    relatedOrders.add(targetOrderId);

    const stepMap = new Map(targetWrite.steps.map((s) => [s.id, s]));
    const visitedSteps = new Set<string>();
    const visitStep = (st: G.Step): void => {
      if (visitedSteps.has(st.id)) return;
      visitedSteps.add(st.id);
      for (const depId of st.needs) {
        const dep = stepMap.get(depId);
        if (dep) visitStep(dep);
      }
      if (!isStepCompleted(st, allowReview)) return;
      if (st.execution?.kind === "run") {
        recordRun(st.execution.runId, targetOrderId);
      } else if (st.execution?.kind === "child") {
        collectOrderSubtreeRuns(st.execution.orderId, visitedOrders, allowReview);
      }
    };

    for (const st of targetWrite.steps) visitStep(st);
  };

  const collectNeedsChainOf = (
    targetWrite: G.OrderWrite,
    targetStepId: string,
    allowReview: boolean,
  ): void => {
    const stepMap = new Map(targetWrite.steps.map((s) => [s.id, s]));
    const rootStep = stepMap.get(targetStepId);
    if (!rootStep) return;

    const visitedSteps = new Set<string>([targetStepId]);
    const visitedOrders = new Set<string>([targetWrite.order.id]);

    const visitDep = (depId: string): void => {
      if (visitedSteps.has(depId)) return;
      visitedSteps.add(depId);
      const dep = stepMap.get(depId);
      if (!dep) return;
      for (const nested of dep.needs) visitDep(nested);
      if (!isStepCompleted(dep, allowReview)) return;
      if (dep.execution?.kind === "run") {
        recordRun(dep.execution.runId, targetWrite.order.id);
      } else if (dep.execution?.kind === "child") {
        collectOrderSubtreeRuns(dep.execution.orderId, visitedOrders, allowReview);
      }
    };

    for (const depId of rootStep.needs) visitDep(depId);
  };

  // 1) 沿祖先父步骤 needs 链向上收集（支持多层子单下游集成上游兄弟子单的未合入 worktree）。
  const ancestorChain: Array<{ parentWrite: G.OrderWrite; parentStepId: string }> = [];
  const seenAncestors = new Set<string>([orderId]);
  let rootOrderId = orderId;
  let cursor = write.order.parent;
  while (cursor && !seenAncestors.has(cursor.orderId)) {
    seenAncestors.add(cursor.orderId);
    const parentWrite = snapshot.orders.get(cursor.orderId);
    if (!parentWrite) break;
    rootOrderId = parentWrite.order.id;
    ancestorChain.push({ parentWrite, parentStepId: cursor.stepId });
    cursor = parentWrite.order.parent;
  }
  for (let i = ancestorChain.length - 1; i >= 0; i -= 1) {
    const item = ancestorChain[i]!;
    relatedOrders.add(item.parentWrite.order.id);
    collectNeedsChainOf(item.parentWrite, item.parentStepId, true);
  }

  // 2) 同根任务子树内其它非终止兄弟/跨层订单已完成（accepted/review）步骤的活跃未合入租约
  //    （排除当前订单及其自身后代；支持 Depth-2 并行兄弟指挥官 `needs: []` 下游测试步集成兄弟已完成改动，绝不跨并发根任务泄漏）。
  const visitedSubtree = new Set<string>(collectSubtreeOrderIds(snapshot, orderId));
  for (const subtreeOrderId of collectSubtreeOrderIds(snapshot, rootOrderId)) {
    if (visitedSubtree.has(subtreeOrderId)) continue;
    const siblingWrite = snapshot.orders.get(subtreeOrderId);
    if (!siblingWrite) continue;
    if (siblingWrite.order.status === "cancelled" || siblingWrite.order.status === "superseded") continue;
    collectOrderSubtreeRuns(subtreeOrderId, visitedSubtree, true);
  }

  // 3) 本步骤显式 needs 传递链（支持 accepted 与 review 状态）。
  collectNeedsChainOf(write, stepId, true);

  // 4) 同订单其它已验收（accepted）前置步骤（排除自身与在途 running 兄弟）。
  const stepMap = new Map(write.steps.map((s) => [s.id, s]));
  const visitedSibling = new Set<string>([stepId]);
  const visitedChildOrders = new Set<string>([orderId]);
  const visitAccepted = (st: G.Step): void => {
    if (visitedSibling.has(st.id)) return;
    visitedSibling.add(st.id);
    for (const depId of st.needs) {
      const dep = stepMap.get(depId);
      if (dep) visitAccepted(dep);
    }
    if (st.status !== "accepted") return;
    if (st.execution?.kind === "run") {
      recordRun(st.execution.runId, orderId);
    } else if (st.execution?.kind === "child") {
      collectOrderSubtreeRuns(st.execution.orderId, visitedChildOrders, false);
    }
  };
  for (const st of write.steps) visitAccepted(st);

  return {
    upstreamRunIds: collectedRuns,
    orderIds: [...relatedOrders],
  };
}
