import { canonicalJson, nextWakeAt, type Governance as G } from "@calcite/contract";
import { ancestorExpired, checkAncestors, effectiveDeadlineFor, type Projection, type Store } from "./store.ts";
import { pendingChildThreadsFor, returnedEscalationsFor } from "./threads.ts";

function rootOf(s: Projection, order: G.Order) {
  let root = order;
  while (root.parent) root = s.orders.get(root.parent.orderId)!.order;
  return root;
}

function eligible(s: Projection, id: string): boolean {
  const order = s.orders.get(id)?.order;
  if (!order || !["issued","running"].includes(order.status) || order.hold && order.hold !== "waiting") return false;
  try { checkAncestors(s,id); } catch { return false; }
  return true;
}

/** SW-3：支持点对点/共享看板 `@mention` 显式目标路由的扩展信封。 */
export type PeerMail = G.Mail & {
  targetOrderId?: string;
  boardMessageId?: string;
};

function mailbox(s: Projection) {
  const incoming = new Map<string, G.Trigger[]>();
  const pushTrigger = (dest: string, envelopeId: string) => {
    const triggers = incoming.get(dest) ?? [];
    triggers.push({ kind: "message", envelopeId });
    incoming.set(dest, triggers);
  };
  for (const [id, m] of s.messages) {
    if (s.consumed.has(id)) continue;
    const peer = m as PeerMail;
    const toKey = canonicalJson(m.to);
    const origin = s.orders.get(m.orderId)?.order;

    // 1. Explicit peer / board `@mention` targetOrderId direct wakeup (no LCA hop).
    if (typeof peer.targetOrderId === "string" && peer.targetOrderId.trim()) {
      const target = s.orders.get(peer.targetOrderId)?.order;
      if (!target || !["issued", "running"].includes(target.status)) continue;
      if (canonicalJson(target.assignee) !== toKey) continue;
      if (m.orderId === target.id && target.attempt !== m.attempt) continue;
      if (m.orderId !== target.id && origin && origin.attempt !== m.attempt) continue;
      pushTrigger(target.id, id);
      continue;
    }

    if (!origin || origin.attempt !== m.attempt) continue;

    // 2. Existing self / parent routing (100% preserved).
    if (toKey === canonicalJson(origin.assignee)) {
      pushTrigger(origin.id, id);
      continue;
    }
    const parentOrder = origin.parent ? s.orders.get(origin.parent.orderId)?.order : undefined;
    if (parentOrder && canonicalJson(parentOrder.assignee) === toKey) {
      pushTrigger(parentOrder.id, id);
      continue;
    }

    // 3. Direct peer routing when `to` matches another active order's assignee.
    for (const { order } of s.orders.values()) {
      if (order.id === origin.id) continue;
      if (!["issued", "running"].includes(order.status)) continue;
      if (canonicalJson(order.assignee) !== toKey) continue;
      pushTrigger(order.id, id);
    }
  }
  return incoming;
}

export interface ChildWaitState {
  /** 订单当前是否只能等待子单：无可执行/可复核步骤，所有运行中步骤都是子单。 */
  waiting: boolean;
  /** 正在等待的子单对应步骤 id（用于 wait.stepIds）。 */
  stepIds: string[];
  /** 是否有待决申请或待验收子报告：有则不得静默蛰伏，必须保持可被唤醒处理。 */
  pendingDecision: boolean;
}

/**
 * 「等子单」判定：订单没有 ready/review 步骤，所有运行中步骤都是已委派的子单，
 * 且子单仍处于可运行/待复核状态。此时订单不应被 continue 唤醒；只有子报告、
 * 决定消息或订单截止时间到达才应唤醒一次。
 */
export function childWaitState(s: Projection, orderId: string): ChildWaitState {
  const write = s.orders.get(orderId);
  const steps = write?.steps.filter((step) => step.status !== "void") ?? [];
  if (!steps.length) return { waiting: false, stepIds: [], pendingDecision: false };
  if (steps.some((step) => step.status === "ready" || step.status === "review" || step.status === "blocked")) {
    return { waiting: false, stepIds: [], pendingDecision: false };
  }
  const running = steps.filter((step) => step.status === "running");
  if (!running.length || running.some((step) => step.execution?.kind !== "child")) {
    return { waiting: false, stepIds: [], pendingDecision: false };
  }
  let pendingDecision = [...s.requests.values()].some((request) =>
    request.state === "pending" && canonicalJson(request.recipient) === canonicalJson(write!.order.assignee))
    || pendingChildThreadsFor(s, orderId).length > 0
    || returnedEscalationsFor(s, orderId).length > 0;
  for (const step of running) {
    const child = s.orders.get((step.execution as { kind: "child"; orderId: string }).orderId)?.order;
    if (!child || !["issued", "running", "awaiting_review"].includes(child.status) ||
        (child.hold !== undefined && child.hold !== "waiting")) {
      return { waiting: false, stepIds: [], pendingDecision: false };
    }
    if (child.status === "awaiting_review" && child.activeReportId) pendingDecision = true;
  }
  return { waiting: true, stepIds: running.map((step) => step.id), pendingDecision };
}

// Only one instance per open domain. Lease numbers are durable, expiries die with their process.
export class Scheduler {
  private readonly active = new Map<string,G.Claim>();
  private lastRoot?: string;
  private readonly touched = new Map<string,number>();
  private serial = 0;
  private readonly ttl: number;

  constructor(ttlMs = 60_000) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) throw new Error("租约时长必须是正整数");
    this.ttl = ttlMs;
  }

  /** 当前租约时长；宿主据此安排续租心跳（不超过 1/3 租期）。 */
  get ttlMs(): number {
    return this.ttl;
  }

  assertLive(ctx: G.TurnContext, now: number) {
    const live = this.active.get(ctx.orderId);
    if (!live || live.ctx.lease !== ctx.lease || live.expiresMs <= now) throw new Error("会话租约已到期，请重新领取");
  }

  renew(ctx: G.TurnContext, now: number): void {
    this.assertLive(ctx,now);
    this.active.get(ctx.orderId)!.expiresMs = now + this.ttl;
  }

  release(ctx: G.TurnContext): void {
    if (this.active.get(ctx.orderId)?.ctx.lease === ctx.lease) this.active.delete(ctx.orderId);
  }

  /** 期限变更或控制操作时立即撤销内存中的活跃租约，防止旧回合继续提交。 */
  revokeOrder(orderId: string): void {
    this.active.delete(orderId);
  }

  revokeAll() { this.active.clear(); }

  /**
   * 领取可运行订单。`wake=true` 表示外部事件（聊天结束、运行结束、用户提交）要求立刻重试：
   * 助手根任务即使处于有界停泊等待，也可被唤醒重新领取；仍受订单截止时间约束。
   */
  claimReady(store: Store, now: number, limit: number, options?: { wake?: boolean }): G.Claim[] {
    if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(now)) throw new Error("调度时间或并发参数无效");
    const wake = options?.wake === true;
    const s = store.snapshot();
    const busy = new Set<string>();
    const running = new Map<string, number>();
    const occupy = (order:G.Order) => {
      busy.add(canonicalJson(order.assignee));
      let cursor: G.Order | undefined = order;
      while (cursor) {
        running.set(cursor.id,(running.get(cursor.id) ?? 0) + 1);
        cursor = cursor.parent && s.orders.get(cursor.parent.orderId)?.order;
      }
    };
    for (const [id,claim] of this.active) {
      if (claim.expiresMs <= now || !eligible(s,id)) this.active.delete(id);
      else occupy(s.orders.get(id)!.order);
    }
    const mail = mailbox(s);
    const groups = new Map<string,{order:G.Order; triggers:G.Trigger[]; due?:number}[]>();
    for (const {order,steps,wait} of s.orders.values()) {
      if (!eligible(s,order.id) || this.active.has(order.id)) continue;
      const triggers = mail.get(order.id) ?? [];
      const effectiveDeadline = effectiveDeadlineFor(s, order.id);
      const expired = ancestorExpired(s, order.id, now);
      const due = expired
        ? expired.deadlineMs
        : nextWakeAt({ deadlineMs: effectiveDeadline?.deadlineMs }, wait?.untilMs);
      if (due !== undefined && due <= now) triggers.push({kind:"deadline",dueMs:due});
      // 外部唤醒只越过助手根任务的“有界停泊”等待（idle/failure，wait.stepIds 为空）：
      // 聊天结束或事件到达后必须在同一 tick 重新领取；绝不越过受管运行等待或订单截止时间，
      // 也不唤醒预算暂停（预算只能由用户/上级决定恢复）。
      if (wake && order.assignee.kind === "assistant" && order.hold === "waiting" &&
          (wait?.stepIds.length ?? 0) === 0 && !expired && triggers.length === 0) {
        triggers.push({kind:"continue",revision:order.revision});
      }
      // 等子单期间不得用 continue 空转唤醒：没有 ready/review 步骤、运行中步骤全是子单时，
      // 仅在存在待决批阅/升级回传、消息或截止时间到达时才唤醒。
      const childWait = childWaitState(s, order.id);
      if (!triggers.length && !order.hold && !expired &&
          ((!childWait.waiting &&
            (order.status === "issued" || steps.some(step => step.status === "ready" || step.status === "review") ||
              !steps.some(step => step.status === "running"))) ||
            (childWait.waiting && childWait.pendingDecision))) {
        triggers.push({kind:"continue",revision:order.revision});
      }
      if (!triggers.length) continue;
      const root = rootOf(s,order).id;
      const group = groups.get(root) ?? [];
      group.push({order,triggers,due});
      groups.set(root,group);
    }
    const overdue = (due: number | undefined): number => due === undefined ? 0 : Math.min(0, due - now);
    for (const group of groups.values()) group.sort((a,b) =>
      overdue(a.due) - overdue(b.due) ||
      (this.touched.get(a.order.id) ?? 0) - (this.touched.get(b.order.id) ?? 0));
    const roots = [...groups.keys()];
    const offset = this.lastRoot ? roots.indexOf(this.lastRoot)+1 : 0;
    const rotation = [...roots.slice(offset),...roots.slice(0,offset)];
    const result: G.Claim[] = [];
    while (this.active.size < limit) {
      let progressed = false;
      for (const root of rotation) {
        if (this.active.size >= limit) break;
        const group = groups.get(root)!;
        const choice = group.findIndex(({order}) => {
          if (busy.has(canonicalJson(order.assignee))) return false;
          let cursor: G.Order | undefined = order;
          while (cursor) {
            if ((running.get(cursor.id) ?? 0) >= cursor.limits.parallelism) return false;
            cursor = cursor.parent && s.orders.get(cursor.parent.orderId)?.order;
          }
          return true;
        });
        if (choice === -1) continue;
        const [{ order, triggers }] = group.splice(choice,1);
        const ctx = { actor:order.assignee, orderId:order.id, attempt:order.attempt,
          revision:order.revision, lease:store.claim(order.id) };
        const claim = {ctx,triggers,expiresMs:now+this.ttl};
        this.active.set(order.id, claim);
        occupy(order);
        this.touched.set(order.id,++this.serial);
        this.lastRoot = root;
        result.push(structuredClone(claim));
        progressed = true;
      }
      if (!progressed) break;
    }
    return result;
  }
}
