import {
  canonicalJson,
  isExpired,
  isValidDeadlineMs,
  sha256Hex,
  type Governance as G,
} from "@calcite/contract";
import { accountChildModelSpend } from "../commander-port.ts";
import { actionRunId } from "../managed-run.ts";
import { edit, isBudgetedOrder } from "../order.ts";
import { ancestorExpired, batch, checkAncestors, type ChangeWithTakeovers, type Projection } from "../store.ts";
import type { ModelCallRecord, ModelCallUsage } from "../budget.ts";
import type { HostQueriesApi, HostRuntimeContext } from "./host-types.ts";

export type ControlInput = {
  orderId: string;
  expectedRevision: number;
  idempotencyKey: string;
  reason: string;
} & (
  | { action: "pause" | "resume" | "stop" | "takeover" }
  | { action: "setDeadline"; deadlineMs: number | null; resumeAfterChange: boolean; includeLegacyChildren?: boolean }
);

export interface HostControlApi {
  control: (sessionRef: string, m: ControlInput) => G.Receipt;
  renew: (ctx: G.TurnContext) => void;
  reconcileModelCall: (input: {
    callId: string;
    actualMicros?: number;
    usage?: ModelCallUsage;
    reason?: string;
    resolution?: "settle" | "release";
  }) => ReturnType<NonNullable<HostRuntimeContext["workspace"]["modelCalls"]>["reconcile"]>;
  modelCallRecords: () => ModelCallRecord[];
  unknownModelCalls: () => ModelCallRecord[];
}

/** 收集目标任务及其全部后代订单 ID（BFS，顺序包含根自身）。 */
function collectSubtreeIds(s: Projection, rootId: string): string[] {
  const subtree = new Set<string>([rootId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const write of s.orders.values()) {
      if (write.order.parent && subtree.has(write.order.parent.orderId) && !subtree.has(write.order.id)) {
        subtree.add(write.order.id);
        grew = true;
      }
    }
  }
  return [...subtree];
}

/** 收集受影响子树内所有在途受管 worker 运行 ID（含步骤 execution 与未落结果 run 效果）。 */
function collectActiveRunIds(
  s: Projection,
  domain: G.Domain,
  orderIds: ReadonlySet<string>,
): string[] {
  const runIds = new Set<string>();
  for (const id of orderIds) {
    const write = s.orders.get(id);
    if (!write) continue;
    for (const step of write.steps) {
      if (step.status === "running" && step.execution?.kind === "run" && step.execution.runId.trim()) {
        runIds.add(step.execution.runId);
      }
    }
  }
  for (const effect of s.effects.values()) {
    if (effect.kind !== "run" || !orderIds.has(effect.orderId)) continue;
    const result = s.results.get(effect.effectId);
    if (result && result.state !== "unknown") continue;
    runIds.add(actionRunId(domain, effect.request.actionId));
  }
  return [...runIds];
}

export function createHostControl(ctx: HostRuntimeContext, queries: HostQueriesApi): HostControlApi {
  const { workspace, domain, store, scheduler, now, assertOpen, userBase } = ctx;

  /** 急停/暂停/恢复/接管/调整期限：接管以暂停 + 用户决定申请表达；setDeadline 原子更新根及继承子树。 */
  function control(sessionRef: string, m: ControlInput): G.Receipt {
    assertOpen();
    if (!m.reason.trim()) throw new Error("请说明操作原因");
    const actor: G.CommitActor = { kind: "user", sessionRef };
    const existingReceipt = store.lookup(actor, m.idempotencyKey);
    if (existingReceipt) {
      const currentForIdemp = store.snapshot().orders.get(m.orderId);
      if (currentForIdemp) {
        const idempHash = m.action === "setDeadline"
          ? sha256Hex(canonicalJson([m.orderId, m.expectedRevision, m.action, m.deadlineMs, m.resumeAfterChange, m.includeLegacyChildren === true, m.reason]))
          : sha256Hex(canonicalJson([m.orderId, m.expectedRevision, m.action, m.reason]));
        const replay = batch(domain, m.idempotencyKey, idempHash, edit(currentForIdemp));
        return store.commit(actor, replay);
      }
    }
    const target = userBase(m.orderId, m.expectedRevision, m.idempotencyKey);
    const s = store.snapshot();
    if (["accepted", "cancelled", "superseded"].includes(target.order.status)) {
      throw new Error("任务已结束，不能继续操作");
    }
    if (m.action === "setDeadline") {
      if (target.order.parent) throw new Error("只能在根任务上调整或解除截止时间");
      if (m.deadlineMs !== null && (!isValidDeadlineMs(m.deadlineMs) || m.deadlineMs <= now())) {
        throw new Error("新硬截止时间必须是晚于当前时刻的正整数毫秒，或传 null 明确解除");
      }
      if (typeof m.resumeAfterChange !== "boolean") {
        throw new Error("setDeadline 必须明确指定 resumeAfterChange（true/false）");
      }
      // 收集整棵非终态子树
      const subtreeIds = new Set<string>([m.orderId]);
      for (let grew = true; grew;) {
        grew = false;
        for (const write of s.orders.values()) {
          if (write.order.parent && subtreeIds.has(write.order.parent.orderId) && !subtreeIds.has(write.order.id)) {
            subtreeIds.add(write.order.id);
            grew = true;
          }
        }
      }
      const legacyIndependent: string[] = [];
      const descendantsToUpdate: G.OrderWrite[] = [];
      for (const id of subtreeIds) {
        if (id === m.orderId) continue;
        const child = s.orders.get(id);
        if (!child || ["accepted", "cancelled", "superseded"].includes(child.order.status)) continue;
        const isIndependentLegacy = child.order.deadlineMs !== undefined &&
          child.order.deadlineSource !== "inherited" &&
          child.order.deadlineMs !== target.order.deadlineMs;
        if (isIndependentLegacy) {
          legacyIndependent.push(`${child.order.id}(${new Date(child.order.deadlineMs!).toISOString()})`);
        }
        descendantsToUpdate.push(child);
      }
      if (legacyIndependent.length > 0 && m.includeLegacyChildren !== true) {
        throw new Error(
          `发现独立或来源不明的旧子任务期限：${legacyIndependent.join("、")}；` +
          "不会静默放宽这些子任务期限。请核对影响范围后携带 includeLegacyChildren: true 确认更新",
        );
      }
      const applyDeadlineTo = (src: G.OrderWrite, isRoot: boolean): G.OrderWrite => {
        const next = edit(src);
        const wasExpiredBlocked = src.order.hold === "blocked" && (
          src.order.blockedByDeadlineMs !== undefined ||
          (src.order.deadlineSource === "legacy" && isExpired(src.order, now()))
        );
        if (m.deadlineMs === null) {
          delete next.order.deadlineMs;
          delete next.order.deadlineSource;
        } else {
          next.order.deadlineMs = m.deadlineMs;
          next.order.deadlineSource = isRoot ? "user" : "inherited";
        }
        if (m.resumeAfterChange) {
          // 仅解除因到期产生的阻塞；人工暂停（paused）或其它阻塞保持原样。
          if (wasExpiredBlocked) {
            delete next.order.hold;
            delete next.wait;
            next.idleTurns = 0;
          }
          delete next.order.blockedByDeadlineMs;
        }
        // 保留业务等待、技术退避与对账探测各自的原始 wait.untilMs（不删除也不截断）；
        // 仅在调度器计算最近唤醒时刻时动态叠加当前有效硬截止（nextWakeAt）。
        return next;
      };
      const rootNext = applyDeadlineTo(target, true);
      const c = batch(
        domain,
        m.idempotencyKey,
        sha256Hex(canonicalJson([m.orderId, m.expectedRevision, m.action, m.deadlineMs, m.resumeAfterChange, m.includeLegacyChildren === true, m.reason])),
        rootNext,
      ) as ChangeWithTakeovers;
      const affectedIds: string[] = [m.orderId];
      for (const child of descendantsToUpdate) {
        c.writes.push(applyDeadlineTo(child, false));
        affectedIds.push(child.order.id);
      }
      c.revokeLeases = affectedIds;
      c.controlNote = m.deadlineMs === null
        ? `setDeadline cleared resume=${m.resumeAfterChange} ${m.reason.slice(0, 120)}`
        : `setDeadline ${new Date(m.deadlineMs).toISOString()} resume=${m.resumeAfterChange} ${m.reason.slice(0, 120)}`;
      const receipt = store.commit(actor, c);
      for (const id of affectedIds) scheduler.revokeOrder(id);
      return receipt;
    }
    if ((m.action === "pause" || m.action === "takeover") && target.order.hold === "paused") {
      throw new Error("任务已暂停");
    }
    if (m.action === "resume") {
      if (target.order.hold !== "paused" && target.order.hold !== "blocked") {
        throw new Error("任务未处于暂停或受阻状态");
      }
      const expired = ancestorExpired(s, target.order.id, now());
      if (expired) {
        throw new Error(
          `任务已到硬截止时间（${new Date(expired.deadlineMs).toISOString()}），普通恢复无法继续；` +
          "请先通过 setDeadline 延期或解除截止时间并选择续办，或终止任务",
        );
      }
    }
    const next = edit(target);
    next.idleTurns = 0;
    if (m.action === "pause" || m.action === "takeover") next.order.hold = "paused";
    if (m.action === "resume") {
      delete next.order.hold;
      delete next.order.blockedByDeadlineMs;
      delete next.wait;
    }
    if (m.action === "stop") { next.order.status = "cancelled"; delete next.order.hold; delete next.wait; }
    const c = batch(domain, m.idempotencyKey,
      sha256Hex(canonicalJson([m.orderId, m.expectedRevision, m.action, m.reason])), next) as ChangeWithTakeovers;
    const isAbortAction = m.action === "pause" || m.action === "stop" || m.action === "takeover";
    const affectedIds = isAbortAction ? collectSubtreeIds(s, m.orderId) : [];
    const activeRunIds = isAbortAction ? collectActiveRunIds(s, domain, new Set(affectedIds)) : [];
    if (isAbortAction) {
      // 持久化递增受影响整棵子树的租约号，防止在途旧回合绕过检查或迟到提交。
      c.revokeLeases = affectedIds;
    }
    if (m.action === "stop") {
      // 停止整棵子树并释放其订单账本预留（本地运行 + 委派），避免父预留永久悬挂。
      // 在飞行的受管运行不会回调已取消订单；其成本按强制停止处理，不做二次扣费。
      const subtree = new Set<string>(affectedIds);
      const depthOf = (id: string): number => {
        let depth = 0;
        let cursor = s.orders.get(id)?.order.parent?.orderId;
        const seen = new Set<string>();
        while (cursor !== undefined && !seen.has(cursor)) {
          seen.add(cursor); depth++;
          cursor = s.orders.get(cursor)?.order.parent?.orderId;
        }
        return depth;
      };
      const ids = [...subtree].sort((a, b) => depthOf(b) - depthOf(a));
      for (const id of ids) {
        if (id === m.orderId) continue;
        const current = s.orders.get(id);
        if (!current || ["accepted", "cancelled", "superseded"].includes(current.order.status)) continue;
        const stopped = edit(current);
        stopped.order.status = "cancelled";
        delete stopped.order.hold;
        delete stopped.wait;
        c.writes.push(stopped);
      }
      const modelDirect = new Map<string, number>();
      for (const id of ids) {
        const direct = queries.modelAccount(id)?.directSpent ?? 0;
        const accounted = s.ledger.entries.has(`model-settle/${id}/settle`);
        // 默认路径没有订单账户：停止只冻结派发，不新开账户或补记费用。
        if (direct > 0 && !accounted && isBudgetedOrder(s.orders.get(id)?.order) &&
            s.ledger.accounts.has(id)) accountChildModelSpend(s, c, id, direct);
        modelDirect.set(id, accounted ? 0 : direct);
      }
      for (const id of ids) {
        for (const [reservationId, hold] of s.ledger.reservations) {
          if (!hold.remaining || hold.accountId !== id || hold.forOrderId !== id) continue;
          c.ledger.push({
            kind: "release", accountId: id, reservationId, micros: hold.remaining,
            sourceActionId: m.idempotencyKey, entryId: `stop/${m.idempotencyKey}/${reservationId}/release`,
          });
        }
      }
      // 委派预留按“最深子单先结算、后释放”处理：先结清子单已发生的订单支出
      // 与模型直接消费，再把未用额度退回上级；这样父级的 child.reserved 在结算前已归零。
      const forwarded = new Map(s.ledger.forwarded);
      const finishDelegation = (childId: string, accountId: string): void => {
        const childBalance = s.ledger.accounts.get(childId);
        let remainingSpend = Math.max(0,
          (childBalance?.spent ?? 0) + (modelDirect.get(childId) ?? 0) - (forwarded.get(childId) ?? 0));
        for (const [reservationId, hold] of s.ledger.reservations) {
          if (!hold.remaining || hold.accountId !== accountId || hold.forOrderId !== childId) continue;
          const paid = Math.min(remainingSpend, hold.remaining);
          if (paid > 0) {
            c.ledger.push({
              kind: "settle", accountId, reservationId, micros: paid,
              sourceActionId: m.idempotencyKey, entryId: `stop/${m.idempotencyKey}/${reservationId}/settle`,
            });
            forwarded.set(childId, (forwarded.get(childId) ?? 0) + paid);
            remainingSpend -= paid;
          }
          const rest = hold.remaining - paid;
          if (rest > 0) {
            c.ledger.push({
              kind: "release", accountId, reservationId, micros: rest,
              sourceActionId: m.idempotencyKey, entryId: `stop/${m.idempotencyKey}/${reservationId}/release`,
            });
          }
        }
      };
      for (const id of ids) {
        for (const childId of subtree) {
          if (childId === id) continue;
          finishDelegation(childId, id);
        }
      }
      // 子树根仍挂在未停止的上级上：把上级的委派预留按同一规则结算/退回。
      const parentRef = target.order.parent;
      if (parentRef) finishDelegation(m.orderId, parentRef.orderId);
    }
    if (m.action === "takeover") {
      // 显式接管标记：之后用户才可代任务负责人决定本该上送上级的申请。
      c.takeovers = [m.orderId];
    }
    const receipt = store.commit({ kind: "user", sessionRef }, c);
    if (m.action === "pause" || m.action === "stop" || m.action === "takeover") {
      for (const id of affectedIds) scheduler.revokeOrder(id);
      ctx.invalidatePrearranged?.(affectedIds);
      try {
        workspace.onOrdersAborted?.({
          action: m.action,
          rootGraphId: domain.rootGraphId,
          branchId: domain.branchId,
          orderIds: affectedIds,
          runIds: activeRunIds,
        });
      } catch {
        /* 中止钩子异常绝不撤回已提交的控制动作 */
      }
    }
    return receipt;
  }

  /** G22：跨租期续租前必须重新核对订单仍可运行；失败即取消在途回合。 */
  function renew(turnCtx: G.TurnContext): void {
    const s = store.snapshot();
    const order = s.orders.get(turnCtx.orderId)?.order;
    if (!order || !["issued", "running"].includes(order.status) ||
        order.hold && order.hold !== "waiting" || ancestorExpired(s, turnCtx.orderId, now()) !== undefined) {
      throw new Error("订单已暂停、停止或到期，不能续租");
    }
    checkAncestors(s, turnCtx.orderId);
    scheduler.renew(turnCtx, now());
  }

  /**
   * G22 / SW-1：模型调用账本核对入口（host 方法，供 RPC/维护命令调用）。
   * 按 callId 用已核实用量结算一次，或显式确认未产生调用时释放；已结算/已释放记录不会被迟到回执覆盖。
   */
  function reconcileModelCall(input: {
    callId: string;
    actualMicros?: number;
    usage?: ModelCallUsage;
    reason?: string;
    resolution?: "settle" | "release";
  }) {
    const ledger = workspace.modelCalls;
    if (ledger === undefined) throw new Error("当前工作区未启用模型调用账本");
    if (typeof input?.callId !== "string" || !input.callId.trim()) throw new Error("缺少模型调用标识");
    if (input.resolution === "release") {
      const existing = ledger.record(input.callId);
      if (existing === undefined) {
        return { changed: false, reason: `未找到模型调用记录：${input.callId}` };
      }
      if (existing.state === "settled" || existing.state === "released") {
        return { changed: false, record: existing };
      }
      const changed = ledger.release(
        input.callId,
        input.reason?.trim() || "人工核对确认未产生调用，释放预留",
      );
      return { changed, record: ledger.record(input.callId) };
    }
    return ledger.reconcile(input);
  }

  /** 账本记录（含预留/未核实/已核实状态），供宿主核对。 */
  function modelCallRecords(): ModelCallRecord[] {
    return workspace.modelCalls?.records() ?? [];
  }

  /** 待核对（unknown）记录：金额保留在视图中，绝不自动清零。 */
  function unknownModelCalls(): ModelCallRecord[] {
    return workspace.modelCalls?.unknownRecords() ?? [];
  }

  return {
    control,
    renew,
    reconcileModelCall,
    modelCallRecords,
    unknownModelCalls,
  };
}
