import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  canonicalDeepEqual, canonicalJson, effectiveReportKind,
  isExpired, isValidDeadlineMs, sha256Hex, type Governance as G,
} from "@calcite/contract";
import { applyBudget, emptyLedger } from "./budget.ts";
import { assertValidBoardMessage, MAX_BOARD_MESSAGES_IN_PROJECTION, type BoardMessage } from "./board.ts";
import { openJournal } from "./journal.ts";
import { isBudgetedOrder, validateOrder } from "./order.ts";
import { previewRefFor } from "./preview.ts";
import { isRecord } from "./validate-input.ts";

export function batch(domain: G.Domain, actionId: string, requestHash: string, primary: G.OrderWrite): G.Change {
  const { id, revision } = primary.order;
  return { rootGraphId: domain.rootGraphId, branchId: domain.branchId,
    actionId, requestHash, primaryOrderId: id, writes: [primary], ledger: [], reports: [], rulings: [],
    requests: [], resolutions: [], policies: [], previews: [], consumedIds: [], outgoing: [], effects: [], results: [],
    auditRef: actionId, receipt: { actionId, orderId: id, revision, outcome: "applied" } };
}

function projection() {
  return {
    orders: new Map<string,G.OrderWrite>(), reports: new Map<string,G.Report>(),
    rulings: new Map<string,G.Ruling[]>(),
    ledger: emptyLedger(), messages: new Map<string,G.Mail>(), consumed: new Set<string>(),
    effects: new Map<string,G.Effect>(), results: new Map<string,G.EffectResult>(),
    receipts: new Map<string,{ hash:string; receipt:G.Receipt }>(),
    leases: new Map<string, number>(),
    requests: new Map<string,G.RequestRecord>(),
    resolutions: new Map<string,G.Resolution>(),
    policies: new Map<string,G.Policy>(), previews: new Map<string,G.ScopePreview>(),
    // 用户显式接管标记（control action=takeover 时写入）。随治理事务持久化，
    // 用于区分“用户代任务负责人决定”与“用户只能决定发给自己的申请”。
    takeovers: new Map<string,true>(),
    // SW-3：共享任务看板消息投影（按 seq 升序保留最近 MAX_BOARD_MESSAGES_IN_PROJECTION 条）。
    boardMessages: [] as BoardMessage[],
  };
}
export type Projection = Omit<ReturnType<typeof projection>, "boardMessages"> & {
  boardMessages?: BoardMessage[];
};

function receiptKey(actor: G.CommitActor, actionId: string) {
  const identity = actor.kind === "turn" ? actor.ctx.actor : actor.kind === "user" ? actor.sessionRef : actor.causeId;
  return canonicalJson([actor.kind, identity, actionId]);
}

function domainsMatch(a: G.Domain, b: G.Domain) {
  return a.rootGraphId === b.rootGraphId && a.branchId === b.branchId;
}

function sameIdentity(a: G.Endpoint | "user", b: G.Endpoint | "user"): boolean {
  if (a === "user" || b === "user") return a === b;
  return canonicalDeepEqual(a, b);
}

function revisionComplete(value: unknown): value is G.Revision {
  if (value === null || typeof value !== "object") return false;
  const revision = value as Record<string, unknown>;
  return Number.isSafeInteger(revision.version) && (revision.version as number) >= 0 &&
    Number.isSafeInteger(revision.minorSeq) && (revision.minorSeq as number) >= 0 &&
    typeof revision.hash === "string" && revision.hash.trim().length > 0 &&
    typeof revision.authorityHash === "string" && revision.authorityHash.trim().length > 0;
}

export function checkAncestors(state: Projection, id: string) {
  const visited = new Set<string>();
  let current = state.orders.get(id)?.order;
  while (current?.parent) {
    if (visited.has(current.id)) throw new Error("任务委派链出现循环");
    visited.add(current.id);
    current = state.orders.get(current.parent.orderId)?.order;
    if (!current || current.status !== "running" || current.hold && current.hold !== "waiting") {
      throw new Error("上级任务未运行或已冻结，无法继续派发");
    }
  }
}

/** 沿自身与全部祖先查生效硬截止（取全链最早硬截止）。 */
export function effectiveDeadlineFor(
  state: Projection, orderId: string,
): { orderId: string; deadlineMs: number; deadlineSource?: G.DeadlineSource } | undefined {
  const visited = new Set<string>();
  let cursor: G.Order | undefined = state.orders.get(orderId)?.order;
  let earliest: { orderId: string; deadlineMs: number; deadlineSource?: G.DeadlineSource } | undefined;
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    if (isValidDeadlineMs(cursor.deadlineMs) && (!earliest || cursor.deadlineMs < earliest.deadlineMs)) {
      earliest = { orderId: cursor.id, deadlineMs: cursor.deadlineMs, ...(cursor.deadlineSource ? { deadlineSource: cursor.deadlineSource } : {}) };
    }
    cursor = cursor.parent ? state.orders.get(cursor.parent.orderId)?.order : undefined;
  }
  return earliest;
}

/** 自身或任一祖先是否已达硬截止时间；无硬截止返回 undefined。 */
export function ancestorExpired(state: Projection, orderId: string, nowMs: number): { orderId: string; deadlineMs: number } | undefined {
  const visited = new Set<string>();
  let cursor: G.Order | undefined = state.orders.get(orderId)?.order;
  let earliest: { orderId: string; deadlineMs: number } | undefined;
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    if (isExpired(cursor, nowMs) && (!earliest || cursor.deadlineMs! < earliest.deadlineMs)) {
      earliest = { orderId: cursor.id, deadlineMs: cursor.deadlineMs! };
    }
    cursor = cursor.parent ? state.orders.get(cursor.parent.orderId)?.order : undefined;
  }
  return earliest;
}

/** 生效策略：任务自身的策略记录，否则沿委派链向上继承最近一份。 */
export function effectivePolicy(state: Projection, orderId: string): G.Policy | undefined {
  const seen = new Set<string>();
  let id: string | undefined = orderId;
  while (id !== undefined && !seen.has(id)) {
    seen.add(id);
    const own = state.policies.get(id);
    if (own) return own;
    id = state.orders.get(id)?.order.parent?.orderId;
  }
  return undefined;
}

function descendants(state: Projection, orderId: string): Set<string> {
  const out = new Set([orderId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const { order } of state.orders.values()) {
      if (order.parent && out.has(order.parent.orderId) && !out.has(order.id)) { out.add(order.id); grew = true; }
    }
  }
  return out;
}

/** 委派子树（不含给定任务自身）；策略变更时用于同步受影响任务。 */
export function subtreeOrders(state: Projection, orderId: string): G.OrderWrite[] {
  const ids = descendants(state, orderId);
  return [...state.orders.values()].filter(write => write.order.id !== orderId && ids.has(write.order.id));
}

/** 任务是否已被用户显式接管：接管自身或任一祖先都覆盖其待决申请。 */
export function takenOverByUser(state: Projection, orderId: string): boolean {
  const seen = new Set<string>();
  let cursor: string | undefined = orderId;
  while (cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor);
    if (state.takeovers.has(cursor)) return true;
    cursor = state.orders.get(cursor)?.order.parent?.orderId;
  }
  return false;
}

function validPolicy(policy: unknown): policy is G.Policy {
  if (!isRecord(policy) || !Number.isSafeInteger(policy.revision) || (policy.revision as number) < 1) return false;
  const ids = policy.allowedPrefabIds;
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== "string" || !id.trim()) ||
      new Set(ids).size !== ids.length) return false;
  return [policy.allowCreation, policy.allowDelegation, policy.humanFinalReview].every(v => typeof v === "boolean");
}

function validBatch(batch: unknown): batch is G.ScopeBatch {
  return isRecord(batch) && typeof batch.actionId === "string" && batch.actionId.trim().length > 0 &&
    Number.isSafeInteger(batch.policyRevision) && (batch.policyRevision as number) >= 0 &&
    isRecord(batch.prefabHashes) && Array.isArray(batch.intents) && batch.intents.length > 0 &&
    typeof batch.opsDigest === "string" && batch.opsDigest.trim().length > 0 && revisionComplete(batch.expected);
}

/**
 * 指挥官只能做一种策略调整：批准直属下级的权限申请时，把自身拥有的预制件授予该下级。
 * 只增不减、开关不变、增量必须全部来自本次批准，且不得超出批准者自己的范围。
 */
function commanderGrant(
  state: Projection, ctx: G.TurnContext, p: { orderId: string; policy: G.Policy }, c: G.Change, base: G.Policy,
): boolean {
  if (ctx.actor.kind !== "commander") return false;
  const child = state.orders.get(p.orderId)?.order;
  if (!child || child.parent?.orderId !== ctx.orderId) return false;
  const granted = c.resolutions.filter(r => r.outcome === "approve").flatMap(r => {
    const req = c.requests.find(q => q.id === r.requestId);
    return req?.input.kind === "permission" && req.state === "applied" && req.orderId === child.id &&
      canonicalDeepEqual(req.requester, child.assignee) && canonicalDeepEqual(req.recipient, ctx.actor)
      ? req.input.requestedPrefabIds : [];
  });
  const mine = effectivePolicy(state, ctx.orderId)?.allowedPrefabIds ?? [];
  const added = p.policy.allowedPrefabIds.filter(id => !base.allowedPrefabIds.includes(id));
  return base.allowedPrefabIds.every(id => p.policy.allowedPrefabIds.includes(id)) && added.length > 0 &&
    added.every(id => granted.includes(id) && mine.includes(id)) &&
    p.policy.allowCreation === base.allowCreation && p.policy.allowDelegation === base.allowDelegation &&
    p.policy.humanFinalReview === base.humanFinalReview;
}

const REQUEST_TRANSITIONS: Record<G.RequestRecord["state"], readonly G.RequestRecord["state"][]> = {
  pending: ["approved", "rejected", "expired", "applied"],
  approved: ["applied", "failed", "expired"],
  rejected: [], expired: [], applied: [], failed: [],
};

/** SW-3：任意活跃订单的主动需求/指引补充记录（随 commits.jsonl 原子回放）。 */
export interface OrderAmendmentRecord {
  orderId: string;
  requirement: G.Requirement;
  note: string;
  by: {
    kind: "user" | "assistant" | "commander";
    id: string;
    orderId?: string;
  };
  at: number;
}

/** 治理事务的宿主扩展字段（不进入 packages/contract 契约，只随日志持久化）。 */
export type ChangeWithTakeovers = G.Change & {
  takeovers?: readonly string[];
  /** 期限变更等控制动作可显式作废受影响订单的在途旧租约（持久化递增 lease）。 */
  revokeLeases?: readonly string[];
  /** 持久化到期/控制事实，写入日志供复查与审计。 */
  controlNote?: string;
  /** SW-3：纯增量扩展操作类型（缺省走既有事务路径，100% 兼容旧 commits.jsonl）。 */
  op?: "board_post" | "order_amend";
  /** SW-3：共享任务看板持久化消息（随 commits.jsonl 原子回放）。 */
  boardMessage?: BoardMessage;
  /** SW-3：非根/任意活跃订单的主动需求补充记录（随 commits.jsonl 原子回放）。 */
  orderAmendment?: OrderAmendmentRecord;
};

function isValidOrderAmendment(value: unknown): value is OrderAmendmentRecord {
  if (!isRecord(value)) return false;
  if (typeof value.orderId !== "string" || !value.orderId.trim()) return false;
  if (typeof value.note !== "string" || !value.note.trim()) return false;
  if (typeof value.at !== "number" || !Number.isSafeInteger(value.at) || value.at < 0) return false;
  if (!isRecord(value.requirement) || value.requirement.kind !== "requirement" ||
      typeof value.requirement.id !== "string" || !value.requirement.id.trim() ||
      typeof value.requirement.text !== "string" || !value.requirement.text.trim()) {
    return false;
  }
  if (!isRecord(value.by)) return false;
  const byKind = value.by.kind;
  if (byKind !== "user" && byKind !== "assistant" && byKind !== "commander") return false;
  if (typeof value.by.id !== "string" || !value.by.id.trim()) return false;
  if (value.by.orderId !== undefined && (typeof value.by.orderId !== "string" || !value.by.orderId.trim())) {
    return false;
  }
  return true;
}

function canAmendOrderInStore(
  state: Projection,
  orderId: string,
  actor: G.CommitActor,
  amendment: OrderAmendmentRecord,
): boolean {
  if (actor.kind === "user") return amendment.by.kind === "user";
  if (actor.kind !== "system") return false;
  if (amendment.by.kind === "user") return true;
  if (amendment.by.kind === "commander") {
    if (!amendment.by.orderId) return false;
    const seen = new Set<string>([orderId]);
    let cursorId = state.orders.get(orderId)?.order.parent?.orderId;
    while (cursorId !== undefined && !seen.has(cursorId)) {
      seen.add(cursorId);
      const anc = state.orders.get(cursorId)?.order;
      if (!anc) return false;
      if (anc.id === amendment.by.orderId) {
        return !["accepted", "cancelled", "superseded"].includes(anc.status) &&
          anc.assignee.kind === "commander" &&
          anc.assignee.nodeUid === amendment.by.id;
      }
      cursorId = anc.parent?.orderId;
    }
    return false;
  }
  if (amendment.by.kind === "assistant") {
    const seen = new Set<string>();
    let cursorId: string | undefined = orderId;
    while (cursorId !== undefined && !seen.has(cursorId)) {
      seen.add(cursorId);
      const cur: G.Order | undefined = state.orders.get(cursorId)?.order;
      if (!cur) return false;
      const matchesId = amendment.by.orderId === undefined || cur.id === amendment.by.orderId;
      if (matchesId && !["accepted", "cancelled", "superseded"].includes(cur.status)) {
        const isAssig = cur.assignee.kind === "assistant" && cur.assignee.threadId === amendment.by.id;
        const isIssuer = cur.issuer.kind === "assistant" && cur.issuer.threadId === amendment.by.id;
        if (isAssig || isIssuer) return true;
      }
      cursorId = cur.parent?.orderId;
    }
    return false;
  }
  return false;
}

function appendBoardMessageToState(state: Projection, raw: BoardMessage): void {
  const valid = assertValidBoardMessage(raw);
  const list = state.boardMessages ?? (state.boardMessages = []);
  const lastSeq = list.length > 0 ? list[list.length - 1]!.seq : 0;
  if (valid.seq !== lastSeq + 1) throw new Error("看板消息序号不连续");
  if (list.some((item) => item.id === valid.id)) throw new Error("看板消息编号重复");
  list.push(structuredClone(valid));
  if (list.length > MAX_BOARD_MESSAGES_IN_PROJECTION) {
    list.splice(0, list.length - MAX_BOARD_MESSAGES_IN_PROJECTION);
  }
}

function applyCommit(state: Projection, domain: G.Domain, actor: G.CommitActor, c: G.Change) {
  if (!domainsMatch(domain,c) || !c.actionId.trim() || !c.requestHash.trim() || c.receipt.actionId !== c.actionId ||
      c.receipt.orderId !== c.primaryOrderId || !c.auditRef.trim()) throw new Error("管理事务所属分支或回执不匹配");
  const ext = c as ChangeWithTakeovers;
  if (actor.kind === "turn") {
    const ctx = actor.ctx;
    const current = state.orders.get(ctx.orderId)?.order;
    if (!current || current.id !== c.primaryOrderId || !canonicalDeepEqual(current.assignee,ctx.actor) ||
        current.attempt !== ctx.attempt || current.revision !== ctx.revision ||
        state.leases.get(ctx.orderId) !== ctx.lease || current.hold && current.hold !== "waiting") {
      throw new Error("任务已变更或会话租约失效，请重新领取任务");
    }
    checkAncestors(state,current.id);
  }
  if (ext.op === "board_post" && c.writes.length === 0) {
    if (ext.boardMessage === undefined) throw new Error("看板提交缺少 boardMessage 内容");
    if (c.ledger.length || c.reports.length || c.rulings.length || c.requests.length || c.resolutions.length ||
        (c.policies?.length ?? 0) || (c.previews?.length ?? 0) || c.effects.length || c.results.length ||
        c.consumedIds.length || ext.takeovers !== undefined || ext.revokeLeases !== undefined) {
      throw new Error("纯看板提交不得夹带其他治理写操作");
    }
    if (ext.boardMessage.orderId !== undefined && !state.orders.has(ext.boardMessage.orderId)) {
      throw new Error(`看板消息关联的任务不存在：${ext.boardMessage.orderId}`);
    }
    for (const m of c.outgoing) {
      if (state.messages.has(m.id) || !domainsMatch(m.from, domain) || !domainsMatch(m.to, domain) ||
          state.orders.get(m.orderId)?.order.attempt !== m.attempt) {
        throw new Error("管理消息重复或地址、尝试不符");
      }
      state.messages.set(m.id, m);
    }
    appendBoardMessageToState(state, ext.boardMessage);
    state.receipts.set(receiptKey(actor, c.actionId), { hash: c.requestHash, receipt: c.receipt });
    return;
  }
  const takeovers = ext.takeovers;
  if (takeovers !== undefined) {
    if (!Array.isArray(takeovers)) throw new Error("接管标记无效");
    for (const id of takeovers) {
      if (typeof id !== "string" || !id.trim() || !state.orders.has(id)) {
        throw new Error("接管标记指向不存在的任务");
      }
      state.takeovers.set(id,true);
    }
  }
  const changed = new Set<string>();
  const previousOrders = new Map<string, G.Order | undefined>();
  for (const write of c.writes) {
    const { order, expectedRevision } = write;
    const old = state.orders.get(order.id)?.order;
    if (changed.has(order.id) || (old?.revision ?? null) !== expectedRevision ||
        order.revision !== (expectedRevision ?? 0) + 1) throw new Error(`任务 ${order.id} 修订冲突，请重新读取`);
    if (!domainsMatch(order.issuer,domain) || !domainsMatch(order.assignee,domain)) throw new Error("任务地址不属于当前分支");
    if (old && ["accepted","cancelled","superseded"].includes(old.status)) {
      throw new Error(`任务 ${order.id} 已结束或委派条件发生变化`);
    }
    if (old) {
      const isPrefix = <T>(before: readonly T[], after: readonly T[] | undefined): boolean =>
        (after ?? []).length >= before.length && before.every((item, index) => canonicalDeepEqual(item, (after ?? [])[index]));
      const delegationSame = canonicalDeepEqual(
        [old.assignee, old.issuer, old.parent], [order.assignee, order.issuer, order.parent]);
      const criteriaSame = canonicalDeepEqual(old.criteria, order.criteria);
      const requirementsSame = canonicalDeepEqual(old.requirements ?? [], order.requirements ?? []);
      const rootAppend = !old.parent && (actor.kind === "user" || actor.kind === "system");
      const orderAmendAppend =
        ext.op === "order_amend" &&
        ext.orderAmendment !== undefined &&
        ext.orderAmendment.orderId === order.id &&
        isValidOrderAmendment(ext.orderAmendment) &&
        canAmendOrderInStore(state, order.id, actor, ext.orderAmendment) &&
        isPrefix(old.requirements ?? [], order.requirements) &&
        (order.requirements?.length ?? 0) === (old.requirements?.length ?? 0) + 1 &&
        canonicalDeepEqual(order.requirements?.at(-1), ext.orderAmendment.requirement);
      if (!delegationSame ||
          (!criteriaSame && !(rootAppend && isPrefix(old.criteria, order.criteria))) ||
          (!requirementsSame && !(rootAppend && isPrefix(old.requirements ?? [], order.requirements)) && !orderAmendAppend)) {
        throw new Error(`任务 ${order.id} 已结束或委派条件发生变化`);
      }
    }
    validateOrder(order);
    if (write.wait?.untilMs !== undefined && !isValidDeadlineMs(write.wait.untilMs)) {
      throw new Error(`任务 ${order.id} 的等待时刻无效`);
    }
    if (old && actor.kind === "turn" &&
        (old.deadlineMs !== order.deadlineMs ||
          (order.deadlineSource !== undefined && old.deadlineSource !== order.deadlineSource))) {
      throw new Error(`任务 ${order.id} 的硬截止时间只能由用户控制修改`);
    }
    previousOrders.set(order.id, old);
    // 旧日志兼容：含有效绝对时间但无 deadlineSource 时，读投影标为 legacy，不改动原始日志内容或哈希。
    const projected: G.OrderWrite =
      order.deadlineMs !== undefined && order.deadlineSource === undefined
        ? { ...write, order: { ...order, deadlineSource: "legacy" } }
        : write;
    state.orders.set(order.id, projected);
    changed.add(order.id);
  }
  const revokeLeases = (c as ChangeWithTakeovers).revokeLeases;
  if (revokeLeases !== undefined) {
    if (!Array.isArray(revokeLeases)) throw new Error("租约撤销清单无效");
    for (const id of revokeLeases) {
      if (typeof id !== "string" || !state.orders.has(id)) continue;
      state.leases.set(id, (state.leases.get(id) ?? 0) + 1);
    }
  }
  if (!changed.has(c.primaryOrderId) || state.orders.get(c.primaryOrderId)?.order.revision !== c.receipt.revision) {
    throw new Error("管理事务缺少主任务或回执修订不匹配");
  }
  for (const {order, steps, expectedRevision} of c.writes) {
    if (order.parent) {
      const parent = state.orders.get(order.parent.orderId);
      const step = parent?.steps.find(s => s.id === order.parent?.stepId);
      if (!parent || !step || step.execution?.kind !== "child" || step.execution.orderId !== order.id ||
          !canonicalDeepEqual(parent.order.assignee, order.issuer) || !canonicalDeepEqual(step.assignee,order.assignee)) {
        throw new Error("子任务缺少对应父计划项");
      }
      if (expectedRevision === null) {
        checkAncestors(state,order.id);
        // 默认路径（无成本额度）只要求父计划与子任务通知，不要求预算预留；
        // 旧预算协议仍在有成本额度时强制同批预留。
        const funded = isBudgetedOrder(order) || isBudgetedOrder(parent.order);
        if (!changed.has(parent.order.id) ||
            (funded && !c.ledger.some(op => op.kind === "reserve" &&
              op.forOrderId === order.id && op.accountId === parent.order.id && op.stepId === step.id &&
              op.micros === order.limits.costMicros)) ||
            !c.outgoing.some(m => m.orderId === order.id && canonicalDeepEqual(m.to,order.assignee) &&
              canonicalDeepEqual(m.payload,order))) throw new Error("派发必须同时提交父计划、预算和子任务通知");
      }
    }
    for (const step of steps) {
      if (step.execution?.kind === "child") {
        const target = state.orders.get(step.execution.orderId)?.order;
        if (target?.parent?.orderId !== order.id || target.parent.stepId !== step.id) throw new Error("计划引用了错误的子任务");
      }
    }
  }
  state.ledger = applyBudget(state.ledger,c.ledger);
  for (const r of c.reports) {
    const write = state.orders.get(r.orderId);
    if (!write || !changed.has(r.orderId) || r.basedOnRevision !== write.expectedRevision ||
        r.attempt !== write.order.attempt || state.reports.has(r.id) ||
        (r.final && r.id !== write.order.activeReportId)) throw new Error("报告来源、版本或编号冲突");
    state.reports.set(r.id,r);
  }
  for (const ruling of c.rulings) {
    const list = state.rulings.get(ruling.target.reportId) ?? [];
    list.push(structuredClone(ruling));
    state.rulings.set(ruling.target.reportId, list);
  }
  for (const m of c.outgoing) {
    if (state.messages.has(m.id) || !domainsMatch(m.from,domain) || !domainsMatch(m.to,domain) ||
        state.orders.get(m.orderId)?.order.attempt !== m.attempt) throw new Error("管理消息重复或地址、尝试不符");
    state.messages.set(m.id,m);
  }
  for (const id of c.consumedIds) {
    const msg = state.messages.get(id);
    if (!msg || state.consumed.has(id) || actor.kind === "turn" && !canonicalDeepEqual(actor.ctx.actor,msg.to)) {
      throw new Error("收件记录不属于当前会话或已处理");
    }
    state.consumed.add(id);
  }
  for (const effect of c.effects) {
    if (effect.kind === "run") {
      if (effect.request.actionId !== effect.effectId ||
          !domainsMatch(effect.request,domain) || state.effects.has(effect.effectId) ||
          effect.request.orderId !== effect.orderId || effect.attempt !== effect.request.attempt ||
          state.orders.get(effect.orderId)?.order.attempt !== effect.attempt) throw new Error("执行意图重复或超出当前任务范围");
    } else if (effect.kind === "graph") {
      // ScopeBatch 本身不带 Domain；归属以所属订单的签发/受理地址为准。
      const owner = state.orders.get(effect.orderId)?.order;
      const scope = effect.batch;
      if (scope === null || typeof scope !== "object" ||
          typeof scope.actionId !== "string" || !scope.actionId.trim() ||
          scope.actionId !== effect.effectId || state.effects.has(effect.effectId) ||
          !owner || owner.attempt !== effect.attempt ||
          !domainsMatch(owner.issuer,domain) || !domainsMatch(owner.assignee,domain) ||
          !revisionComplete(scope.expected) ||
          !Array.isArray(scope.intents) || scope.intents.length === 0) {
        throw new Error("图提交意图重复、缺少基线或超出当前任务范围");
      }
    } else {
      throw new Error("执行意图类型不受支持");
    }
    state.effects.set(effect.effectId,effect);
  }
  for (const result of c.results) {
    const old = state.results.get(result.effectId);
    if (!state.effects.has(result.effectId) || old && old.state !== "unknown") throw new Error("执行结果重复或缺少原始动作");
    state.results.set(result.effectId,result);
  }
  // 预演记录与图申请同批落库；引用由内容寻址，批准时据此还原唯一具体差异。
  for (const preview of c.previews ?? []) {
    if (!isRecord(preview) || typeof preview.previewRef !== "string" || !preview.previewRef.trim() ||
        !validBatch(preview.batch) || state.previews.has(preview.previewRef) ||
        previewRefFor(preview.batch) !== preview.previewRef) {
      throw new Error("预演记录重复、内容不完整或与引用摘要不符");
    }
    state.previews.set(preview.previewRef, structuredClone(preview) as G.ScopePreview);
  }
  // 申请决定必须针对仍为 pending 的原申请；同批携带更新后的申请记录。
  for (const res of c.resolutions) {
    const old = state.requests.get(res.requestId);
    const updated = c.requests.find(r => r.id === res.requestId);
    if (!old || old.state !== "pending" || !updated || updated.revision !== old.revision + 1 ||
        res.expectedRequestRevision !== old.revision || res.digest !== old.digest) {
      throw new Error("申请决定与原申请不匹配或已失效");
    }
    if (actor.kind === "turn") {
      if (!canonicalDeepEqual(actor.ctx.actor, old.recipient)) throw new Error("无权决定该申请");
    } else if (actor.kind !== "user") {
      throw new Error("系统动作不能决定申请");
    }
    if (sameIdentity(old.requester, old.recipient)) throw new Error("不能批准或否决自己提交的申请");
    if (res.outcome === "answer" && old.input.kind !== "support") throw new Error("只有求助申请可以回答");
    state.resolutions.set(res.requestId, res);
  }
  const requestIds = new Set<string>();
  for (const req of c.requests) {
    if (requestIds.has(req.id)) throw new Error("同一事务包含重复申请记录");
    requestIds.add(req.id);
    if (req.requester !== "user" && !domainsMatch(req.requester, domain)) throw new Error("申请发起者不属于当前分支");
    if (req.recipient !== "user" && !domainsMatch(req.recipient, domain)) throw new Error("申请接收者不属于当前分支");
    if (req.input.kind === "graph") {
      const preview = state.previews.get(req.input.previewRef);
      if (!preview || !canonicalDeepEqual(preview.batch.expected, req.input.expected)) {
        throw new Error("图申请必须引用已登记且版本一致的预演");
      }
    }
    const old = state.requests.get(req.id);
    if (!old) {
      if (req.revision !== 1 || req.state !== "pending") throw new Error("新申请必须从 pending 修订 1 开始");
      if (sameIdentity(req.requester, req.recipient)) throw new Error("不能向自己提交申请");
      state.requests.set(req.id, req);
      continue;
    }
    if (req.revision !== old.revision + 1 ||
        !canonicalDeepEqual([req.orderId, req.attempt, req.requester, req.recipient, req.digest],
          [old.orderId, old.attempt, old.requester, old.recipient, old.digest]) ||
        canonicalJson(req.input) !== canonicalJson(old.input)) {
      throw new Error("申请修订冲突或身份、摘要被改写，请重新读取");
    }
    if (!REQUEST_TRANSITIONS[old.state].includes(req.state)) throw new Error("申请已结束或状态跃迁无效，不能改写历史状态");
    if (old.state === "pending" && req.state !== "expired") {
      // 决定必须留痕：批准/回答对应 approved 或 applied，拒绝对应 rejected。
      const ruling = c.resolutions.find(r => r.requestId === req.id);
      const expected = req.state === "rejected" ? ["reject"] : ["approve", "answer"];
      if (!ruling || !expected.includes(ruling.outcome)) throw new Error("申请状态变化必须附带对应的决定记录");
    }
    state.requests.set(req.id, req);
  }
  for (const p of c.policies ?? []) {
    if (!isRecord(p) || typeof p.orderId !== "string" || !p.orderId.trim() || !validPolicy(p.policy)) {
      throw new Error("策略记录无效");
    }
    const written = previousOrders.has(p.orderId);
    const prior = written ? previousOrders.get(p.orderId) : state.orders.get(p.orderId)?.order;
    const target = state.orders.get(p.orderId)?.order;
    if (!target) throw new Error("策略只能附加到已存在的任务");
    const own = state.policies.get(p.orderId);
    if ((own?.revision ?? null) !== p.expectedRevision) throw new Error("策略修订冲突，请重新读取");
    const base = own ?? effectivePolicy(state, p.orderId);
    if (prior === undefined) {
      // 初始策略只随任务创建一并提交。
      if (!written || p.policy.revision !== target.policyRevision) throw new Error("初始策略必须与任务创建同批提交");
    } else {
      // 策略与任务同批前进：任务的 policyRevision 必须恰好指向新策略版本。
      if (!base || base.revision !== prior.policyRevision || p.policy.revision !== prior.policyRevision + 1 ||
          !written || target.policyRevision !== p.policy.revision) {
        throw new Error("策略版本与任务记录不一致，请在同一事务更新任务");
      }
      const turn = actor.kind === "turn" ? actor.ctx : undefined;
      const allowed = actor.kind === "user" || turn?.actor.kind === "assistant" ||
        (turn?.actor.kind === "commander" && commanderGrant(state, turn, p, c, base));
      if (!allowed) throw new Error("只有用户、助手根或批准直属下级权限申请的指挥官可以调整授权策略");
    }
    state.policies.set(p.orderId, p.policy);
    // 收紧策略后，受影响子树里越权的待决权限申请立即失效。
    const scope = descendants(state, p.orderId);
    for (const req of state.requests.values()) {
      if (req.state === "pending" && scope.has(req.orderId) && req.input.kind === "permission" &&
          req.input.requestedPrefabIds.some(id => !p.policy.allowedPrefabIds.includes(id))) {
        req.state = "expired";
        req.revision += 1;
      }
    }
  }
  if (ext.boardMessage !== undefined) {
    appendBoardMessageToState(state, ext.boardMessage);
  }
  state.receipts.set(receiptKey(actor,c.actionId), { hash:c.requestHash, receipt:c.receipt });
}

interface RecordEntry { actor: G.CommitActor; change: G.Change }

export const PROJECTION_SNAPSHOT_FILENAME = "projection-snapshot.json";
export const DEFAULT_SNAPSHOT_EVERY = 50;
export interface StoreOpenOptions { snapshotEvery?: number }
export interface StoreSnapshotMeta { loadedFromSnapshotSeq: number; replayedTailCount: number; lastSnapshotSeq: number; snapshotPath: string }

const SNAP_MAP_TAG = "__calciteMap__";
const SNAP_SET_TAG = "__calciteSet__";
const encodeSnapPayload = (value: unknown): string =>
  JSON.stringify(value, (_, v) => (v instanceof Map ? { [SNAP_MAP_TAG]: [...v] } : v instanceof Set ? { [SNAP_SET_TAG]: [...v] } : v));
const decodeSnapPayload = (raw: string): unknown =>
  JSON.parse(raw, (_, v) => (v && typeof v === "object" && !Array.isArray(v)
    ? (SNAP_MAP_TAG in v ? new Map(v[SNAP_MAP_TAG]) : SNAP_SET_TAG in v ? new Set(v[SNAP_SET_TAG]) : v) : v));

function readProjectionSnapshot(snapPath: string, domain: G.Domain) {
  if (!existsSync(snapPath)) return undefined;
  try {
    const f = JSON.parse(readFileSync(snapPath, "utf8")) as { schemaVersion?: number; seq?: number; domain?: G.Domain; checksum?: string; payload?: string };
    if (f.schemaVersion !== 1 || !Number.isSafeInteger(f.seq) || (f.seq ?? 0) < 1 || !f.domain ||
        !domainsMatch(f.domain, domain) || typeof f.payload !== "string" || sha256Hex(f.payload) !== f.checksum) return undefined;
    const d = decodeSnapPayload(f.payload) as { state: ReturnType<typeof projection>; history: Map<string, G.JournalEntry[]>; previous: Map<string, G.OrderWrite> };
    if (!(d?.state?.orders instanceof Map) || !(d.state.receipts instanceof Map) || !(d.state.leases instanceof Map) ||
        !(d.history instanceof Map) || !(d.previous instanceof Map)) return undefined;
    return { seq: f.seq!, ...d };
  } catch { return undefined; }
}

function writeProjectionSnapshot(
  snapPath: string, domain: G.Domain, seq: number, state: ReturnType<typeof projection>,
  history: Map<string, G.JournalEntry[]>, previous: Map<string, G.OrderWrite>,
): void {
  const payload = encodeSnapPayload({ state, history, previous });
  const tmp = `${snapPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, seq, domain, checksum: sha256Hex(payload), payload }), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, snapPath);
  } catch { try { rmSync(tmp, { force: true }); } catch { /* ignore */ } }
}

export async function openStore(
  workspace: string, domain: G.Domain, authorize: (actor: G.CommitActor, c: G.Change, s: Projection) => void, options?: StoreOpenOptions,
) {
  const snapEvery = Math.max(1, Math.floor(options?.snapshotEvery ?? DEFAULT_SNAPSHOT_EVERY));
  const expectedSnapPath = join(existsSync(workspace) ? realpathSync(workspace) : workspace, ".calcite", "governance", "v1", sha256Hex(JSON.stringify([domain.rootGraphId, domain.branchId])), PROJECTION_SNAPSHOT_FILENAME);
  let state = projection(), history = new Map<string, G.JournalEntry[]>(), previous = new Map<string, G.OrderWrite>(), loadedSeq = 0, replayedTailCount = 0;
  function indexChanges(change: G.Change) {
    for (const write of change.writes) {
      const {id,revision,attempt} = write.order;
      const last = previous.get(id);
      previous.set(id,write);
      const changes: string[] = [];
      if (!last || last.order.attempt !== attempt) changes.push(write.order.objective);
      if (last && last.order.status !== write.order.status) changes.push("order " + write.order.status);
      for (const report of change.reports) {
        if (report.orderId !== id) continue;
        const kind = effectiveReportKind(report);
        const refs = report.references?.length ? ` refs=${report.references.map(r => r.ref).join(",")}` : "";
        const esc = report.escalatedFrom ? ` escalatedFrom=${report.escalatedFrom.orderId}${report.escalatedFrom.threadId ? "/" + report.escalatedFrom.threadId : ""}` : "";
        const tid = report.threadId ? ` thread=${report.threadId}` : "";
        changes.push(`report[${kind}] ${report.id}${tid}${esc}${refs} ${report.summary.slice(0, 160)}`.trim());
      }
      for (const ruling of change.rulings) {
        if (ruling.target.orderId !== id && change.primaryOrderId !== id) continue;
        const {decision} = ruling;
        const reason = decision.kind === "accept" ? (decision.reason ?? "") : decision.reason;
        const refs = decision.references?.length ? ` refs=${decision.references.map(r => r.ref).join(",")}` : "";
        const guidance = "nextGuidance" in decision && decision.nextGuidance ? ` guidance=${decision.nextGuidance.slice(0, 100)}` : "";
        changes.push([`review ${ruling.target.reportId}`, decision.kind, reason.slice(0, 160), refs, guidance].filter(Boolean).join(" ").trim());
      }
      for (const req of change.requests) {
        if (req.orderId !== id && change.primaryOrderId !== id) continue;
        if (req.state !== "pending") continue;
        const detail = req.input.kind === "support" ? req.input.question : req.input.reason;
        const esc = req.input.kind === "support" && req.input.escalatedFrom
          ? ` escalatedFrom=${req.input.escalatedFrom.orderId}` : "";
        changes.push(`request[${req.input.kind}] ${req.id}${esc} ${detail.slice(0, 160)}`.trim());
      }
      for (const res of change.resolutions) {
        const req = state.requests.get(res.requestId);
        if (req?.orderId !== id && change.primaryOrderId !== id) continue;
        const refs = res.references?.length ? ` refs=${res.references.map(r => r.ref).join(",")}` : "";
        changes.push(`resolve ${res.requestId} ${res.outcome}${refs} ${res.reason.slice(0, 160)}`.trim());
      }
      if (!last || last.order.deadlineMs !== write.order.deadlineMs) {
        const label = write.order.deadlineMs === undefined
          ? "cleared"
          : `${new Date(write.order.deadlineMs).toISOString()}[${write.order.deadlineSource ?? "legacy"}]`;
        if (last) changes.push(`deadline ${label}`);
      }
      if (write.order.blockedByDeadlineMs !== undefined &&
          last?.order.blockedByDeadlineMs !== write.order.blockedByDeadlineMs) {
        const unfinished = write.steps.filter(s => s.status !== "accepted" && s.status !== "void").map(s => `${s.id}[${s.status}]`);
        const inFlight = write.steps
          .filter(s => s.status === "running" && s.execution?.kind === "run")
          .map(s => (s.execution as { kind: "run"; runId: string }).runId);
        changes.push(
          `expired deadline=${new Date(write.order.blockedByDeadlineMs).toISOString()}` +
          (unfinished.length ? ` unfinished=${unfinished.join(",")}` : "") +
          (inFlight.length ? ` inFlight=${inFlight.join(",")}` : ""),
        );
      }
      const controlNote = (change as ChangeWithTakeovers).controlNote;
      if (controlNote && id === change.primaryOrderId) changes.push(controlNote);
      if (!canonicalDeepEqual(last?.goals ?? [],write.goals)) {
        for (const goal of write.goals) changes.push([goal.id,goal.status,goal.title,goal.reason].filter(Boolean).join(" "));
      }
      const before = new Map(last?.steps.map(s => [s.id,s]));
      for (const step of write.steps) {
        const old = before.get(step.id);
        before.delete(step.id);
        if (old?.status === step.status && old.expected === step.expected &&
            canonicalDeepEqual(old.assignee,step.assignee) && canonicalDeepEqual(old.needs,step.needs)) continue;
        const ref = step.execution?.kind === "run" ? step.execution.runId : step.execution?.orderId;
        const assignment = !old || !canonicalDeepEqual(old.assignee,step.assignee)
          ? "@" + ("nodeUid" in step.assignee ? step.assignee.nodeUid : step.assignee.kind) : undefined;
        const needs = step.needs.length && !canonicalDeepEqual(old?.needs ?? [],step.needs)
          ? "after " + step.needs.join(",") : undefined;
        changes.push([step.id,step.status,assignment,needs,ref,old?.expected === step.expected ? undefined : step.expected].filter(Boolean).join(" "));
      }
      for (const id of before.keys()) changes.push("removed " + id);
      const note = write.handoff?.revision === revision ? write.handoff.note : undefined;
      if (!changes.length && !note) continue;
      const entries = history.get(id) ?? [];
      entries.push({revision,attempt,changes,...(note ? {note} : {})});
      history.set(id,entries);
    }
  }
  const applyJournalEntry = (value: unknown) => {
    if (value && typeof value === "object" && "leaseOrderId" in value) {
      const { leaseOrderId, lease } = value as { leaseOrderId:string; lease:number };
      if (!state.orders.has(leaseOrderId) || lease !== (state.leases.get(leaseOrderId) ?? 0) + 1) {
        throw new Error("管理租约记录不连续");
      }
      state.leases.set(leaseOrderId, lease);
      return;
    }
    const {actor,change} = value as RecordEntry;
    if (state.receipts.has(receiptKey(actor,change.actionId))) throw new Error("重复提交记录");
    applyCommit(state,domain,actor,change);
    indexChanges(change);
  };
  const loaded = readProjectionSnapshot(expectedSnapPath, domain);
  if (loaded) { state = loaded.state; history = loaded.history; previous = loaded.previous; loadedSeq = loaded.seq; }
  let seenSeq = 0;
  let journal: Awaited<ReturnType<typeof openJournal>>;
  try {
    journal = await openJournal(workspace, domain, (v) => { if (++seenSeq <= loadedSeq) return; replayedTailCount += 1; applyJournalEntry(v); });
    if (loadedSeq > 0 && journal.sequence < loadedSeq) { journal.close(); throw new Error("snapshot_ahead_of_journal"); }
  } catch (err) {
    if (loadedSeq === 0) throw err;
    state = projection(); history = new Map(); previous = new Map(); loadedSeq = 0; replayedTailCount = 0;
    try { rmSync(expectedSnapPath, { force: true }); } catch { /* ignore */ }
    journal = await openJournal(workspace, domain, (v) => { replayedTailCount += 1; applyJournalEntry(v); });
  }
  const snapPath = join(dirname(journal.path), PROJECTION_SNAPSHOT_FILENAME);
  let lastSnapshotSeq = loadedSeq, sinceSnap = replayedTailCount;
  const maybeCheckpoint = (seq: number) => {
    if (++sinceSnap >= snapEvery) { writeProjectionSnapshot(snapPath, domain, seq, state, history, previous); lastSnapshotSeq = seq; sinceSnap = 0; }
  };
  return {
    close: journal.close,
    snapshotMeta: (): StoreSnapshotMeta => ({ loadedFromSnapshotSeq: loadedSeq, replayedTailCount, lastSnapshotSeq, snapshotPath: snapPath }),
    claim(orderId:string) {
      if (!state.orders.has(orderId)) throw new Error("无法领取不存在的任务");
      const lease = (state.leases.get(orderId) ?? 0) + 1;
      const seq = journal.append({leaseOrderId:orderId,lease});
      state.leases.set(orderId,lease);
      maybeCheckpoint(seq);
      return lease;
    },
    snapshot: () => structuredClone(state),
    readJournal: (id:string) => structuredClone(history.get(id) ?? []),
    lookup(actor: G.CommitActor, actionId: string) {
      return structuredClone(state.receipts.get(receiptKey(actor, actionId))?.receipt);
    },
    commit(actor: G.CommitActor, change: G.Change): G.Receipt {
      if (!domainsMatch(change,domain)) throw new Error("请重新选择当前任务所属分支");
      const entry: RecordEntry = JSON.parse(canonicalJson({actor,change}));
      const prior = state.receipts.get(receiptKey(actor,change.actionId));
      if (prior) {
        if (prior.hash !== change.requestHash) throw new Error("同一动作编号的请求内容不一致");
        return structuredClone(prior.receipt);
      }
      const next = structuredClone(state);
      authorize(entry.actor,entry.change,next);
      applyCommit(next,domain,entry.actor,entry.change);
      const seq = journal.append(entry);
      indexChanges(entry.change);
      state = next;
      maybeCheckpoint(seq);
      return structuredClone(entry.change.receipt);
    },
  };
}
export type Store = Awaited<ReturnType<typeof openStore>>;
