/**
 * G19 · 监督治理视图状态机、分页合并、游标与签收回执投影。
 */
import type { Governance } from "@calcite/contract";
import type { LocaleId } from "../../../lib/i18n.ts";
import type {
  GovernanceBalance,
  GovernanceDiscussionThread,
  GovernanceDomain,
  GovernanceOrder,
  GovernanceReport,
  GovernanceRequestRecord,
  GovernanceView,
} from "./labels.ts";
import { classifyGovernanceError, type GovernanceFailure } from "./start-and-errors.ts";

export interface GovernancePendingReview {
  orderId: string;
  order: GovernanceOrder;
  report: GovernanceReport;
}

/** 投影活跃多轮交流线程（按待批阅优先排序），供监督界面展示与回溯。 */
export function deriveActiveDiscussionThreads(
  view: Pick<GovernanceView, "threads"> | null | undefined,
  orderId?: string,
): GovernanceDiscussionThread[] {
  const list = view?.threads ?? [];
  const filtered = orderId ? list.filter((t) => t.orderId === orderId) : list;
  const rank = (status: GovernanceDiscussionThread["status"]) =>
    status === "open" ? 0 : status === "escalated" ? 1 : status === "answered" ? 2 : 3;
  return [...filtered].sort((a, b) => rank(a.status) - rank(b.status) || b.latestReportSeq - a.latestReportSeq);
}

/** 投影等待用户拍板的升级请示（recipient === "user" 且 pending）。 */
export function deriveUserPendingEscalations(
  view: Pick<GovernanceView, "requests"> | null | undefined,
): GovernanceRequestRecord[] {
  return (view?.requests ?? []).filter(
    (req) => req.state === "pending" && req.recipient === "user" && req.input.kind === "support",
  );
}

/** 待验收的唯一事实来源：订单仍处于 awaiting_review 且报告匹配 activeReportId。 */
export function derivePendingGovernanceReviews(
  view: Pick<GovernanceView, "orders" | "pending"> | null | undefined,
): GovernancePendingReview[] {
  if (!view) return [];
  const ordersById = new Map(view.orders.map((order) => [order.id, order]));
  const seen = new Set<string>();
  const reviews: GovernancePendingReview[] = [];
  for (const item of view.pending) {
    const order = ordersById.get(item.orderId);
    if (!order) continue;
    if (order.status !== "awaiting_review") continue;
    if (!order.activeReportId || order.activeReportId !== item.report.id) continue;
    if (item.report.orderId !== item.orderId) continue;
    if (seen.has(order.id)) continue;
    seen.add(order.id);
    reviews.push({ orderId: order.id, order, report: item.report });
  }
  return reviews;
}

export interface GovernanceSignReceiptView {
  actionId: string;
  orderId: string;
  revision: number;
  outcome: string;
  kind?: string;
  ref?: string;
  appliedAt?: string;
}

export type GovernanceViewWithReceipts = GovernanceView & {
  receipts?: Record<string, GovernanceSignReceiptView>;
};

export function governanceReceiptMap(
  view: GovernanceView | null | undefined,
): Record<string, GovernanceSignReceiptView> | undefined {
  if (!view) return undefined;
  const receipts = (view as GovernanceViewWithReceipts).receipts;
  if (!receipts || typeof receipts !== "object" || Array.isArray(receipts)) return undefined;
  return receipts;
}

export function governanceSignReceipt(
  view: GovernanceView | null | undefined,
  orderId: string | null | undefined,
): GovernanceSignReceiptView | null {
  if (!view || !orderId) return null;
  const candidate = governanceReceiptMap(view)?.[orderId];
  if (!candidate || typeof candidate !== "object") return null;
  if (candidate.orderId !== orderId) return null;
  if (typeof candidate.actionId !== "string" || !candidate.actionId.trim()) return null;
  if (typeof candidate.revision !== "number" || !Number.isSafeInteger(candidate.revision)) return null;
  if (typeof candidate.outcome !== "string" || !candidate.outcome.trim()) return null;
  return {
    actionId: candidate.actionId,
    orderId,
    revision: candidate.revision,
    outcome: candidate.outcome,
    ...(typeof candidate.kind === "string" && candidate.kind.trim() ? { kind: candidate.kind } : {}),
    ...(typeof candidate.ref === "string" && candidate.ref.trim() ? { ref: candidate.ref } : {}),
    ...(typeof candidate.appliedAt === "string" ? { appliedAt: candidate.appliedAt } : {}),
  };
}

export function governanceDomainKey(domain: Pick<GovernanceDomain, "rootGraphId" | "branchId">): string {
  return `${domain.rootGraphId.trim()}::${domain.branchId.trim()}`;
}

export function sameGovernanceDomain(
  a: Pick<GovernanceDomain, "rootGraphId" | "branchId"> | null | undefined,
  b: Pick<GovernanceDomain, "rootGraphId" | "branchId"> | null | undefined,
): boolean {
  if (!a || !b) return false;
  return a.rootGraphId === b.rootGraphId && a.branchId === b.branchId;
}

export interface GovernanceRequestToken {
  generation: number;
  domainKey: string;
  purpose: "first" | "next" | "refresh";
  cursor?: string;
}

export interface GovernanceFocus {
  kind: "order" | "report" | "request" | "member" | "preview" | "step" | "goal";
  id: string;
  orderId?: string;
  nodeUid?: string;
  memberRef?: string;
  label?: string;
}

export interface GovernancePendingAction {
  actionId: string;
  key: string;
  startedAt: number;
}

export interface GovernanceFilterState {
  text: string;
  statuses: GovernanceOrder["status"][];
  requestStates: GovernanceRequestRecord["state"][];
  pendingOnly: boolean;
  ownerCommanderId?: string;
}

export function createGovernanceFilter(patch: Partial<GovernanceFilterState> = {}): GovernanceFilterState {
  return {
    text: "",
    statuses: [],
    requestStates: [],
    pendingOnly: false,
    ...patch,
    ...(patch.ownerCommanderId !== undefined ? { ownerCommanderId: patch.ownerCommanderId } : {}),
  };
}

export interface GovernanceViewState {
  domain: GovernanceDomain | null;
  generation: number;
  view: GovernanceView | null;
  phase: "idle" | "loading" | "ready" | "error" | "unsupported";
  failure: GovernanceFailure | null;
  lastAcceptedSeq: number;
  pageCount: number;
  nextCursor?: string;
  filter: GovernanceFilterState;
  focus: GovernanceFocus | null;
  pending: GovernancePendingAction[];
  needsResync: boolean;
}

export function createGovernanceViewState(domain: GovernanceDomain | null = null): GovernanceViewState {
  return {
    domain,
    generation: 0,
    view: null,
    phase: "idle",
    failure: null,
    lastAcceptedSeq: 0,
    pageCount: 0,
    filter: createGovernanceFilter(),
    focus: null,
    pending: [],
    needsResync: false,
  };
}

export function memberAddressKey(member: Governance.Member): string {
  const key = member.key;
  return [
    key.rootGraphId,
    key.branchId,
    key.chamberPath.join("/"),
    key.nodeUid,
    member.incarnation,
  ].join("::");
}

function focusExistsInView(view: GovernanceView, focus: GovernanceFocus): boolean {
  switch (focus.kind) {
    case "order": return view.orders.some((order) => order.id === focus.id);
    case "request": return view.requests.some((request) => request.id === focus.id);
    case "member":
      return view.members.some(
        (member) => member.memberRef === focus.id || memberAddressKey(member) === focus.id,
      );
    case "report": return derivePendingGovernanceReviews(view).some((item) => item.report.id === focus.id);
    case "preview": return Boolean(view.previews[focus.id]);
    default: return true;
  }
}

export function beginGovernanceRequest(
  state: GovernanceViewState,
  input: {
    domain: GovernanceDomain;
    cursor?: string;
    purpose?: GovernanceRequestToken["purpose"];
  },
): { state: GovernanceViewState; token: GovernanceRequestToken } {
  const purpose = input.purpose ?? (input.cursor ? "next" : "first");
  const domainChanged = !sameGovernanceDomain(state.domain, input.domain);
  const base: GovernanceViewState = domainChanged
    ? {
        ...createGovernanceViewState(input.domain),
        generation: state.generation,
        filter: createGovernanceFilter(),
      }
    : state;
  const generation = state.generation + 1;
  const token: GovernanceRequestToken = {
    generation,
    domainKey: governanceDomainKey(input.domain),
    purpose,
    ...(input.cursor ? { cursor: input.cursor } : {}),
  };
  return {
    state: { ...base, domain: input.domain, generation, phase: "loading", failure: null },
    token,
  };
}

export type GovernanceAcceptResult =
  | {
      accepted: true;
      state: GovernanceViewState;
      view: GovernanceView;
      merged: boolean;
      seqGap: boolean;
    }
  | {
      accepted: false;
      state: GovernanceViewState;
      reason: "stale_generation" | "domain_changed" | "domain_mismatch" | "stale_seq";
    };

export function acceptGovernanceView(
  state: GovernanceViewState,
  token: GovernanceRequestToken,
  incoming: GovernanceView,
): GovernanceAcceptResult {
  if (token.generation !== state.generation) return { accepted: false, state, reason: "stale_generation" };
  if (!state.domain || token.domainKey !== governanceDomainKey(state.domain)) {
    return { accepted: false, state, reason: "domain_changed" };
  }
  if (incoming.rootGraphId !== state.domain.rootGraphId || incoming.branchId !== state.domain.branchId) {
    return { accepted: false, state, reason: "domain_mismatch" };
  }
  if (token.purpose === "next" && state.view && incoming.seq !== state.lastAcceptedSeq) {
    return { accepted: false, state, reason: "stale_seq" };
  }
  const isAuthoritativeSnapshot = token.purpose === "first" || token.purpose === "refresh";
  const merged = token.purpose === "next" && Boolean(state.view);
  const view = merged ? mergeGovernancePages(state.view, incoming) : incoming;
  const previousSeq = state.lastAcceptedSeq;
  const seqGap = isAuthoritativeSnapshot
    ? false
    : !merged && previousSeq > 0 && incoming.seq > previousSeq + 1;
  const focus = state.focus && focusExistsInView(view, state.focus) ? state.focus : null;
  return {
    accepted: true,
    merged,
    seqGap,
    view,
    state: {
      ...state,
      view,
      phase: "ready",
      failure: null,
      lastAcceptedSeq: Math.max(previousSeq, incoming.seq),
      pageCount: state.pageCount + 1,
      nextCursor: incoming.nextCursor,
      focus,
      needsResync: isAuthoritativeSnapshot ? false : state.needsResync || seqGap,
    },
  };
}

export function failGovernanceRequest(
  state: GovernanceViewState,
  token: GovernanceRequestToken,
  error: unknown,
  locale?: LocaleId,
): GovernanceViewState {
  if (token.generation !== state.generation) return state;
  if (!state.domain || token.domainKey !== governanceDomainKey(state.domain)) return state;
  const failure = classifyGovernanceError(error, locale);
  return { ...state, phase: failure.kind === "unsupported" ? "unsupported" : "error", failure };
}

export interface GovernanceCursorPayload {
  v: 1;
  domainKey: string;
  seq: number;
  offset: number;
  filterKey: string;
}

export function encodeGovernanceCursor(payload: GovernanceCursorPayload): string {
  return `g1.${encodeURIComponent(JSON.stringify(payload))}`;
}

export function decodeGovernanceCursor(raw: string | undefined): GovernanceCursorPayload | null {
  if (!raw || !raw.startsWith("g1.")) return null;
  try {
    const parsed = JSON.parse(decodeURIComponent(raw.slice(3))) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    if (record.v !== 1) return null;
    if (typeof record.domainKey !== "string") return null;
    if (typeof record.seq !== "number" || !Number.isInteger(record.seq) || record.seq < 0) return null;
    if (typeof record.offset !== "number" || !Number.isInteger(record.offset) || record.offset < 0) return null;
    if (typeof record.filterKey !== "string") return null;
    return {
      v: 1,
      domainKey: record.domainKey,
      seq: record.seq,
      offset: record.offset,
      filterKey: record.filterKey,
    };
  } catch {
    return null;
  }
}

export function isGovernanceCursorExpired(
  cursor: GovernanceCursorPayload,
  current: { domainKey: string; seq: number; filterKey: string },
): boolean {
  return (
    cursor.domainKey !== current.domainKey ||
    cursor.seq !== current.seq ||
    cursor.filterKey !== current.filterKey
  );
}

export function governanceBalances(
  view: Pick<GovernanceView, "balances"> | null | undefined,
): GovernanceBalance[] {
  if (!view || !Array.isArray(view.balances)) return [];
  return view.balances;
}

export function hasGovernanceBudgetLedger(
  view: GovernanceView | null | undefined,
  orderId?: string | null,
): boolean {
  const balances = governanceBalances(view);
  if (orderId) return balances.some((balance) => balance.orderId === orderId);
  return balances.length > 0;
}

function mergeByKey<T>(
  previous: readonly T[],
  next: readonly T[],
  keyOf: (item: T) => string,
  preferNext: (previousItem: T, nextItem: T) => boolean,
): T[] {
  const merged = new Map<string, T>();
  for (const item of previous) merged.set(keyOf(item), item);
  for (const item of next) {
    const key = keyOf(item);
    const existing = merged.get(key);
    if (!existing || preferNext(existing, item)) merged.set(key, item);
  }
  return [...merged.values()];
}

export function mergeGovernancePages(
  previous: GovernanceView | null,
  next: GovernanceView,
): GovernanceViewWithReceipts {
  if (!previous) return next as GovernanceViewWithReceipts;
  const orders = mergeByKey(previous.orders, next.orders, (order) => order.id, (a, b) => b.revision >= a.revision);
  const goalsByOrder: GovernanceView["goalsByOrder"] = {};
  for (const orderId of new Set([...Object.keys(previous.goalsByOrder), ...Object.keys(next.goalsByOrder)])) {
    goalsByOrder[orderId] = mergeByKey(
      previous.goalsByOrder[orderId] ?? [],
      next.goalsByOrder[orderId] ?? [],
      (goal) => goal.id,
      () => true,
    );
  }
  const stepsByOrder: GovernanceView["stepsByOrder"] = {};
  for (const orderId of new Set([...Object.keys(previous.stepsByOrder), ...Object.keys(next.stepsByOrder)])) {
    stepsByOrder[orderId] = mergeByKey(
      previous.stepsByOrder[orderId] ?? [],
      next.stepsByOrder[orderId] ?? [],
      (step) => step.id,
      () => true,
    );
  }
  const pendingByOrder = new Map<string, GovernanceView["pending"][number]>();
  for (const item of [...previous.pending, ...next.pending]) {
    const existing = pendingByOrder.get(item.orderId);
    if (!existing) {
      pendingByOrder.set(item.orderId, item);
      continue;
    }
    const candidateRank = [item.report.attempt, item.report.seq] as const;
    const existingRank = [existing.report.attempt, existing.report.seq] as const;
    if (
      candidateRank[0] > existingRank[0] ||
      (candidateRank[0] === existingRank[0] && candidateRank[1] >= existingRank[1])
    ) {
      pendingByOrder.set(item.orderId, item);
    }
  }
  const members = mergeByKey(
    previous.members,
    next.members,
    (member) => member.memberRef || memberAddressKey(member),
    () => true,
  );
  const requests = mergeByKey(previous.requests, next.requests, (r) => r.id, (a, b) => b.revision >= a.revision);
  const balances = mergeByKey(governanceBalances(previous), governanceBalances(next), (b) => b.orderId, () => true);
  const previousReceipts = governanceReceiptMap(previous) ?? {};
  const nextReceipts = governanceReceiptMap(next) ?? {};
  const receipts: Record<string, GovernanceSignReceiptView> = {};
  for (const orderId of new Set([...Object.keys(previousReceipts), ...Object.keys(nextReceipts)])) {
    const before = previousReceipts[orderId];
    const after = nextReceipts[orderId];
    const chosen = !before ? after : !after ? before : after.revision >= before.revision ? after : before;
    if (chosen) receipts[orderId] = chosen;
  }
  const previousAudit = (previous as { delegationAuditByOrder?: Record<string, unknown> }).delegationAuditByOrder;
  const nextAudit = (next as { delegationAuditByOrder?: Record<string, unknown> }).delegationAuditByOrder;
  const delegationAuditByOrder =
    previousAudit || nextAudit
      ? { ...(previousAudit ?? {}), ...(nextAudit ?? {}) }
      : undefined;
  return {
    rootGraphId: next.rootGraphId,
    branchId: next.branchId,
    seq: Math.max(previous.seq, next.seq),
    orders,
    goalsByOrder,
    stepsByOrder,
    pending: [...pendingByOrder.values()],
    ...(previous.threads || next.threads
      ? {
          threads: mergeByKey(
            previous.threads ?? [],
            next.threads ?? [],
            (t) => JSON.stringify([t.orderId, t.attempt, t.threadId]),
            () => next.seq >= previous.seq,
          ),
        }
      : {}),
    members,
    requests,
    balances,
    policies: { ...previous.policies, ...next.policies },
    previews: { ...previous.previews, ...next.previews },
    ...(Object.keys(receipts).length > 0 ? { receipts } : {}),
    ...(delegationAuditByOrder ? { delegationAuditByOrder } : {}),
    ...(next.nextCursor ? { nextCursor: next.nextCursor } : {}),
  };
}
