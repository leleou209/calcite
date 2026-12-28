/**
 * G19 · 治理筛选、定位、三层工作空间投影与报告目标校验。
 */
import type { Governance } from "@calcite/contract";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import {
  isTerminalOrderStatus,
  ORDER_STATUS_LABELS,
  ORDER_STATUS_LABELS_EN,
  orderHoldLabel,
  orderStatusLabel,
  REQUEST_KIND_LABELS,
  REQUEST_KIND_LABELS_EN,
  type GovernanceBalance,
  type GovernanceDomain,
  type GovernanceOrder,
  type GovernancePolicy,
  type GovernanceReport,
  type GovernanceRequestRecord,
  type GovernanceReviewTarget,
  type GovernanceView,
} from "./labels.ts";
import {
  createGovernanceFilter,
  derivePendingGovernanceReviews,
  governanceBalances,
  governanceReceiptMap,
  memberAddressKey,
  type GovernanceFilterState,
  type GovernanceFocus,
  type GovernanceSignReceiptView,
  type GovernanceViewWithReceipts,
} from "./view-projector.ts";

export function clearGovernanceFilter(): GovernanceFilterState {
  return createGovernanceFilter();
}

export function isGovernanceFilterEmpty(filter: GovernanceFilterState): boolean {
  return (
    filter.text.trim() === "" &&
    filter.statuses.length === 0 &&
    filter.requestStates.length === 0 &&
    !filter.pendingOnly &&
    !filter.ownerCommanderId
  );
}

export function governanceFilterKey(filter: GovernanceFilterState): string {
  return JSON.stringify({
    text: filter.text.trim().toLowerCase(),
    statuses: [...filter.statuses].sort(),
    requestStates: [...filter.requestStates].sort(),
    pendingOnly: filter.pendingOnly,
    ownerCommanderId: filter.ownerCommanderId ?? "",
  });
}

function orderMatchesText(order: GovernanceOrder, text: string): boolean {
  if (!text) return true;
  const haystack = [
    order.id,
    order.objective,
    order.issuer.kind === "assistant" ? order.issuer.threadId : order.issuer.nodeUid,
    order.assignee.kind === "assistant" ? order.assignee.threadId : order.assignee.nodeUid,
    ...order.criteria.map((criterion) => `${criterion.id} ${criterion.text}`),
  ]
    .join("\n")
    .toLowerCase();
  return haystack.includes(text);
}

function requestMatchesText(request: GovernanceRequestRecord, text: string): boolean {
  if (!text) return true;
  const input = request.input;
  const parts: string[] = [
    request.id,
    request.orderId,
    request.digest,
    REQUEST_KIND_LABELS[input.kind] ?? input.kind,
    REQUEST_KIND_LABELS_EN[input.kind] ?? input.kind,
    input.reason,
  ];
  if (input.kind === "support") parts.push(input.question);
  if (input.kind === "permission") parts.push(...input.requestedPrefabIds);
  if (input.kind === "budget") parts.push(String(input.additionalMicros));
  if (input.kind === "graph") parts.push(input.previewRef);
  return parts.join("\n").toLowerCase().includes(text);
}

export function applyGovernanceFilter(
  view: GovernanceView,
  filter: GovernanceFilterState,
): GovernanceViewWithReceipts {
  const text = filter.text.trim().toLowerCase();
  const pendingReviews = derivePendingGovernanceReviews(view);
  const pendingOrderIds = new Set(pendingReviews.map((item) => item.orderId));
  const orderCommander = (order: GovernanceOrder): string | undefined => {
    const assignee = order.assignee;
    if (assignee.kind !== "commander") return undefined;
    const member = view.members.find(
      (candidate) => candidate.key.nodeUid === assignee.nodeUid && candidate.commanderId,
    );
    return member?.commanderId;
  };
  const visibleOrders = view.orders.filter((order) => {
    if (filter.statuses.length > 0 && !filter.statuses.includes(order.status)) return false;
    if (filter.pendingOnly && !pendingOrderIds.has(order.id)) return false;
    if (filter.ownerCommanderId && orderCommander(order) !== filter.ownerCommanderId) return false;
    if (!orderMatchesText(order, text)) {
      const requestMatches = view.requests.some(
        (request) => request.orderId === order.id && requestMatchesText(request, text),
      );
      if (!requestMatches) return false;
    }
    return true;
  });
  const visibleOrderIds = new Set(visibleOrders.map((order) => order.id));
  const visibleRequests = view.requests.filter((request) => {
    if (!visibleOrderIds.has(request.orderId)) return false;
    if (filter.requestStates.length > 0 && !filter.requestStates.includes(request.state)) return false;
    if (!requestMatchesText(request, text)) return false;
    return true;
  });
  const goalsByOrder: GovernanceView["goalsByOrder"] = {};
  for (const orderId of visibleOrderIds) {
    if (view.goalsByOrder[orderId]) goalsByOrder[orderId] = view.goalsByOrder[orderId];
  }
  const stepsByOrder: GovernanceView["stepsByOrder"] = {};
  for (const orderId of visibleOrderIds) {
    if (view.stepsByOrder[orderId]) stepsByOrder[orderId] = view.stepsByOrder[orderId];
  }
  const previewRefs = new Set<string>();
  for (const request of visibleRequests) {
    if (request.input.kind === "graph") previewRefs.add(request.input.previewRef);
  }
  const previews: GovernanceView["previews"] = {};
  for (const previewRef of previewRefs) {
    if (view.previews[previewRef]) previews[previewRef] = view.previews[previewRef];
  }
  const receipts: Record<string, GovernanceSignReceiptView> = {};
  for (const [orderId, receipt] of Object.entries(governanceReceiptMap(view) ?? {})) {
    if (visibleOrderIds.has(orderId)) receipts[orderId] = receipt;
  }
  return {
    rootGraphId: view.rootGraphId,
    branchId: view.branchId,
    seq: view.seq,
    orders: visibleOrders,
    goalsByOrder,
    stepsByOrder,
    pending: pendingReviews.filter((item) => visibleOrderIds.has(item.orderId)),
    members: view.members,
    requests: visibleRequests,
    balances: governanceBalances(view).filter((balance) => visibleOrderIds.has(balance.orderId)),
    policies: Object.fromEntries(
      Object.entries(view.policies).filter(([orderId]) => visibleOrderIds.has(orderId)),
    ),
    previews,
    ...(Object.keys(receipts).length > 0 ? { receipts } : {}),
  };
}

export function locateGovernanceItem(
  view: GovernanceView,
  query: string,
): GovernanceFocus | null {
  const needle = query.trim();
  if (!needle) return null;
  const lower = needle.toLowerCase();
  const exactOrder = view.orders.find((order) => order.id === needle);
  if (exactOrder) return { kind: "order", id: exactOrder.id, label: exactOrder.objective };
  const exactRequest = view.requests.find((request) => request.id === needle);
  if (exactRequest) {
    return {
      kind: "request",
      id: exactRequest.id,
      orderId: exactRequest.orderId,
      label: REQUEST_KIND_LABELS[exactRequest.input.kind] ?? exactRequest.input.kind,
    };
  }
  const exactMember = view.members.find(
    (member) => member.key.nodeUid === needle || member.memberRef === needle,
  );
  if (exactMember) {
    return {
      kind: "member",
      id: exactMember.memberRef || memberAddressKey(exactMember),
      nodeUid: exactMember.key.nodeUid,
      memberRef: exactMember.memberRef,
      label: exactMember.memberRef || exactMember.key.nodeUid,
    };
  }
  const exactReport = derivePendingGovernanceReviews(view).find((item) => item.report.id === needle);
  if (exactReport) {
    return {
      kind: "report",
      id: exactReport.report.id,
      orderId: exactReport.orderId,
      label: `报告 #${exactReport.report.seq}`,
    };
  }
  if (view.previews[needle]) return { kind: "preview", id: needle, label: "图变更预演" };
  const fuzzyOrder = view.orders.find((order) =>
    `${order.id}\n${order.objective}`.toLowerCase().includes(lower),
  );
  if (fuzzyOrder) return { kind: "order", id: fuzzyOrder.id, label: fuzzyOrder.objective };
  const fuzzyRequest = view.requests.find((request) => requestMatchesText(request, lower));
  if (fuzzyRequest) {
    return {
      kind: "request",
      id: fuzzyRequest.id,
      orderId: fuzzyRequest.orderId,
      label: REQUEST_KIND_LABELS[fuzzyRequest.input.kind] ?? fuzzyRequest.input.kind,
    };
  }
  const fuzzyMember = view.members.find((member) =>
    `${member.key.nodeUid}\n${member.memberRef}`.toLowerCase().includes(lower),
  );
  if (fuzzyMember) {
    return {
      kind: "member",
      id: fuzzyMember.memberRef || memberAddressKey(fuzzyMember),
      nodeUid: fuzzyMember.key.nodeUid,
      memberRef: fuzzyMember.memberRef,
      label: fuzzyMember.memberRef || fuzzyMember.key.nodeUid,
    };
  }
  return null;
}

export interface GovernanceOrderCard {
  order: GovernanceOrder;
  policy?: GovernancePolicy;
  balance?: GovernanceBalance;
  pendingReport?: GovernanceReport;
  goals: Governance.Goal[];
  steps: Governance.Step[];
  requests: GovernanceRequestRecord[];
  goalDone: number;
  goalTotal: number;
  pendingRequestCount: number;
  statusLabel: string;
  holdLabel?: string;
  searchText: string;
}

export interface GovernanceWorkspaceProjection {
  domain: GovernanceDomain;
  orders: GovernanceOrderCard[];
  pendingReportCount: number;
  pendingRequestCount: number;
  hasBudgetLedger: boolean;
  totalAvailableMicros: number;
}

export function projectGovernanceWorkspace(
  view: GovernanceView,
  filter: GovernanceFilterState = createGovernanceFilter(),
  locale?: LocaleId,
): GovernanceWorkspaceProjection {
  const filtered = applyGovernanceFilter(view, filter);
  const pendingReviews = derivePendingGovernanceReviews(filtered);
  const pendingByOrder = new Map(pendingReviews.map((item) => [item.orderId, item.report]));
  const orders = filtered.orders.map((order): GovernanceOrderCard => {
    const goals = filtered.goalsByOrder[order.id] ?? [];
    const requests = filtered.requests.filter((request) => request.orderId === order.id);
    const policy = filtered.policies[order.id];
    const balance = governanceBalances(filtered).find((item) => item.orderId === order.id);
    return {
      order,
      ...(policy ? { policy } : {}),
      ...(balance ? { balance } : {}),
      ...(pendingByOrder.has(order.id) ? { pendingReport: pendingByOrder.get(order.id)! } : {}),
      goals,
      steps: filtered.stepsByOrder[order.id] ?? [],
      requests,
      goalDone: goals.filter((goal) => goal.status === "done").length,
      goalTotal: goals.length,
      pendingRequestCount: requests.filter((request) => request.state === "pending").length,
      statusLabel: orderStatusLabel(order.status, locale),
      ...(order.hold ? { holdLabel: orderHoldLabel(order.hold, locale) } : {}),
      searchText: [
        order.id,
        order.objective,
        ORDER_STATUS_LABELS[order.status],
        ORDER_STATUS_LABELS_EN[order.status],
        ...requests.map((request) => `${request.id} ${request.input.reason}`),
      ]
        .join("\n")
        .toLowerCase(),
    };
  });
  const balances = governanceBalances(filtered);
  const rootIds = new Set(filtered.orders.filter((order) => !order.parent).map((order) => order.id));
  const rootBalances = balances.filter((balance) => rootIds.has(balance.orderId));
  return {
    domain: { rootGraphId: filtered.rootGraphId, branchId: filtered.branchId },
    orders,
    pendingReportCount: pendingReviews.length,
    pendingRequestCount: filtered.requests.filter((request) => request.state === "pending").length,
    hasBudgetLedger: balances.length > 0,
    totalAvailableMicros: rootBalances.reduce((sum, balance) => sum + balance.available, 0),
  };
}

export function buildReviewTarget(
  view: GovernanceView | null,
  orderId: string | null | undefined,
): GovernanceReviewTarget | null {
  if (!view || !orderId) return null;
  const pending = derivePendingGovernanceReviews(view).find((item) => item.orderId === orderId);
  if (!pending) return null;
  return {
    orderId: pending.order.id,
    attempt: pending.order.attempt,
    reportId: pending.report.id,
    reportSeq: pending.report.seq,
    expectedRevision: pending.order.revision,
  };
}

export type ReviewTargetIssue =
  | "target_missing"
  | "order_missing"
  | "order_not_awaiting_review"
  | "attempt_changed"
  | "report_missing"
  | "report_not_active"
  | "report_superseded"
  | "revision_changed"
  | "not_final";

export interface ReviewTargetCheck {
  status: "valid" | "stale" | "missing";
  reasons: ReviewTargetIssue[];
  message: string;
  order?: GovernanceOrder;
  report?: GovernanceReport;
}

export function checkReviewTarget(
  view: GovernanceView | null,
  target: GovernanceReviewTarget | null,
  locale?: LocaleId,
): ReviewTargetCheck {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  if (!view || !target) {
    return { status: "missing", reasons: ["target_missing"], message: L("还没有选择待验收的报告。", "No report is selected for review yet.") };
  }
  const order = view.orders.find((item) => item.id === target.orderId);
  if (!order) {
    return { status: "missing", reasons: ["order_missing"], message: L("任务已不存在，请刷新后重新选择。", "The task no longer exists. Refresh and select it again.") };
  }
  if (order.status !== "awaiting_review") {
    return {
      status: "stale",
      reasons: ["order_not_awaiting_review"],
      message:
        order.status === "accepted"
          ? L("任务已验收，不能再次验收。", "The task is already accepted and cannot be reviewed again.")
          : isTerminalOrderStatus(order.status)
            ? L("任务已结束，不能验收。", "The task has ended and cannot be reviewed.")
            : L("任务当前不在待验收状态。", "The task is not awaiting review."),
      order,
    };
  }
  const reasons: ReviewTargetIssue[] = [];
  if (order.attempt !== target.attempt) reasons.push("attempt_changed");
  if (order.revision !== target.expectedRevision) reasons.push("revision_changed");
  const pending = derivePendingGovernanceReviews(view).find((item) => item.orderId === target.orderId);
  const report = pending?.report;
  if (!report) {
    const historical = view.pending.some((item) => item.orderId === target.orderId);
    reasons.push(!order.activeReportId || historical ? "report_not_active" : "report_missing");
  } else {
    if (report.id !== target.reportId) reasons.push("report_superseded");
    if (report.seq !== target.reportSeq) reasons.push("report_superseded");
    if (report.attempt !== target.attempt) reasons.push("attempt_changed");
    if (!report.final) reasons.push("not_final");
  }
  if (reasons.length === 0) {
    return {
      status: "valid",
      reasons,
      message: L("报告与当前任务修订一致，可以验收。", "The report matches the current task revision and can be reviewed."),
      order,
      report,
    };
  }
  const messages: Record<ReviewTargetIssue, string> = {
    target_missing: L("未选择待验收报告", "No review report selected"),
    order_missing: L("任务已不存在", "Task no longer exists"),
    order_not_awaiting_review: L("任务不在待验收状态", "Task is not awaiting review"),
    attempt_changed: L("任务尝试已变化", "Task attempt changed"),
    report_missing: L("当前任务没有待验收报告", "No pending report for this task"),
    report_not_active: L("报告不是当前待验收版本", "The report is not the current active version"),
    report_superseded: L("报告版本已被更新或撤回", "Report version was updated or withdrawn"),
    revision_changed: L("任务修订已变化", "Task revision changed"),
    not_final: L("报告尚未标记为最终版", "Report is not marked final"),
  };
  return {
    status: "stale",
    reasons,
    message: L(
      `报告已过期：${reasons.map((reason) => messages[reason]).join("、")}。请刷新后重新核对。`,
      `Report expired: ${reasons.map((reason) => messages[reason]).join(", ")}. Refresh and re-check.`,
    ),
    order,
    ...(report ? { report } : {}),
  };
}
