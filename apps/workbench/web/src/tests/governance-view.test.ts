/**
 * T7 · 监督治理客户端投影 / 面板逻辑 / 画布归属分离。
 *
 * 纯函数为主：乱序响应、切域、失效报告、锁定按钮、筛选清空与定位、
 * 分页合并、预演摘要、失败诊断、事件序号，以及 G21 的直接归属/推断提示。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Governance } from "@calcite/contract";
import type { EdgeDef, NodeConfig, NodeInstance, Topology } from "../types.ts";
import {
  acceptGovernanceView,
  applyGovernanceFilter,
  beginGovernanceRequest,
  buildReviewTarget,
  checkReviewTarget,
  classifyGovernanceChangedEvent,
  classifyGovernanceError,
  clearGovernanceFilter,
  computeGovernanceActions,
  createGovernanceFilter,
  createGovernanceViewState,
  decodeGovernanceCursor,
  deriveActiveDiscussionThreads,
  derivePendingGovernanceReviews,
  deriveUserPendingEscalations,
  encodeGovernanceCursor,
  failGovernanceRequest,
  formatMicros,
  governanceDomainKey,
  governanceSignReceipt,
  isGovernanceCursorExpired,
  isGovernanceFilterEmpty,
  locateGovernanceItem,
  mergeGovernancePages,
  parseOptionalDeadlineMinutes,
  projectGovernanceWorkspace,
  reportKindLabel,
  summarizeBalance,
  summarizeGovernancePreview,
  summarizeRequestPreview,
  type GovernanceActionId,
} from "../lib/governance-view.ts";
import {
  analyzeGovernanceOwnership,
  buildGovernanceOverlayModel,
} from "../lib/flow-graph.ts";

const DOMAIN_A: Governance.Domain = { rootGraphId: "graph-a", branchId: "main" };
const DOMAIN_B: Governance.Domain = { rootGraphId: "graph-b", branchId: "main" };

function assistantEndpoint(domain: Governance.Domain = DOMAIN_A): Governance.Endpoint {
  return { ...domain, kind: "assistant", threadId: "thread-1" };
}

function commanderEndpoint(
  domain: Governance.Domain = DOMAIN_A,
  nodeUid = "n_c1",
): Governance.Endpoint {
  return {
    ...domain,
    chamberPath: [],
    nodeUid,
    kind: "commander",
    incarnation: "inc-c1",
  };
}

function makeOrder(id: string, overrides: Partial<Governance.Order> = {}): Governance.Order {
  return {
    id,
    issuer: assistantEndpoint(),
    assignee: commanderEndpoint(),
    attempt: 1,
    revision: 1,
    mode: "bounded",
    policyRevision: 1,
    objective: `目标 ${id}`,
    criteria: [
      { id: "c1", text: "测试全部通过" },
      { id: "c2", text: "无未处理 TODO" },
    ],
    limits: {
      costMicros: 1_000_000,
      maxNodes: 4,
      maxDepth: 2,
      parallelism: 2,
      maxAttempts: 2,
      maxIdleTurns: 2,
    },
    deadlineMs: 1_000,
    status: "running",
    ...overrides,
  };
}

function makeReport(
  orderId: string,
  overrides: Partial<Governance.Report> = {},
): Governance.Report {
  return {
    id: `report-${orderId}`,
    orderId,
    attempt: 1,
    seq: 1,
    basedOnRevision: 1,
    final: true,
    summary: "测试通过，已附证据。",
    proofs: [{ criterionId: "c1", ref: "run-1#1", digest: "sha256:proof-1" }],
    ...overrides,
  };
}

function makeRequest(
  id: string,
  orderId: string,
  overrides: Partial<Governance.RequestRecord> = {},
): Governance.RequestRecord {
  return {
    id,
    orderId,
    attempt: 1,
    revision: 1,
    requester: commanderEndpoint(),
    recipient: "user",
    digest: `sha256:${id}`,
    state: "pending",
    input: { kind: "budget", additionalMicros: 100_000, reason: "补充测试预算" },
    ...overrides,
  };
}

function makeMember(nodeUid: string, commanderId: string | null = "C-01"): Governance.Member {
  return {
    key: { ...DOMAIN_A, chamberPath: [], nodeUid },
    memberRef: `worker:${nodeUid}`,
    incarnation: "inc-1",
    ...(commanderId ? { owner: { kind: "commander", commanderId } as const } : { owner: { kind: "assistant" } as const }),
    ...(commanderId ? { commanderId } : {}),
    active: true,
  };
}

const POLICY: Governance.Policy = {
  revision: 1,
  allowedPrefabIds: ["builtin:engineer", "builtin:inspector"],
  allowCreation: true,
  allowDelegation: true,
  humanFinalReview: true,
};

function makeView(overrides: Partial<Governance.View> = {}): Governance.View {
  return {
    rootGraphId: DOMAIN_A.rootGraphId,
    branchId: DOMAIN_A.branchId,
    seq: 1,
    orders: [],
    goalsByOrder: {},
    stepsByOrder: {},
    pending: [],
    members: [],
    requests: [],
    balances: [],
    policies: {},
    previews: {},
    ...overrides,
  };
}

function action(
  buttons: ReturnType<typeof computeGovernanceActions>,
  id: GovernanceActionId,
) {
  const found = buttons.find((button) => button.id === id);
  assert.ok(found, `按钮 ${id} 必须存在`);
  return found;
}

test("T7 切域：旧域视图、旧响应与旧错误一律丢弃", () => {
  let state = createGovernanceViewState(null);
  const first = beginGovernanceRequest(state, { domain: DOMAIN_A, purpose: "first" });
  state = first.state;
  const acceptedA = acceptGovernanceView(
    state,
    first.token,
    makeView({ seq: 1, orders: [makeOrder("o-a")] }),
  );
  assert.equal(acceptedA.accepted, true);
  if (!acceptedA.accepted) return;
  state = acceptedA.state;
  assert.equal(state.view?.orders[0]?.id, "o-a");

  const switched = beginGovernanceRequest(state, { domain: DOMAIN_B, purpose: "first" });
  state = switched.state;
  assert.equal(state.view, null, "切域必须立即丢弃旧视图");
  assert.equal(state.filter.text, "");

  const lateA = acceptGovernanceView(
    state,
    first.token,
    makeView({ seq: 9, orders: [makeOrder("o-a")] }),
  );
  assert.equal(lateA.accepted, false);
  assert.equal(lateA.reason, "stale_generation");
  assert.equal(state.view, null);

  const oldError = failGovernanceRequest(state, first.token, {
    httpStatus: 500,
    message: "旧域错误",
  });
  assert.equal(oldError.failure, null, "旧域错误不得写入新域面板");

  const bView = makeView({
    rootGraphId: DOMAIN_B.rootGraphId,
    branchId: DOMAIN_B.branchId,
    seq: 3,
    orders: [makeOrder("o-b")],
  });
  const acceptedB = acceptGovernanceView(state, switched.token, bView);
  assert.equal(acceptedB.accepted, true);
  if (!acceptedB.accepted) return;
  assert.equal(acceptedB.state.view?.rootGraphId, DOMAIN_B.rootGraphId);

  const mismatched = acceptGovernanceView(
    acceptedB.state,
    switched.token,
    makeView({ seq: 4, orders: [makeOrder("o-a")] }),
  );
  assert.equal(mismatched.accepted, false);
  assert.equal(mismatched.reason, "domain_mismatch");
});

test("T7 请求代次：乱序响应只接受最新一次请求", () => {
  let state = createGovernanceViewState(DOMAIN_A);
  const older = beginGovernanceRequest(state, { domain: DOMAIN_A, purpose: "refresh" });
  state = older.state;
  const newer = beginGovernanceRequest(state, { domain: DOMAIN_A, purpose: "refresh" });
  state = newer.state;

  const newestAccepted = acceptGovernanceView(
    state,
    newer.token,
    makeView({ seq: 2, orders: [makeOrder("o-new")] }),
  );
  assert.equal(newestAccepted.accepted, true);
  if (!newestAccepted.accepted) return;
  state = newestAccepted.state;
  assert.equal(state.view?.orders[0]?.id, "o-new");

  const olderAccepted = acceptGovernanceView(
    state,
    older.token,
    makeView({ seq: 3, orders: [makeOrder("o-old")] }),
  );
  assert.equal(olderAccepted.accepted, false);
  assert.equal(olderAccepted.reason, "stale_generation");
  assert.equal(olderAccepted.state.view?.orders[0]?.id, "o-new");
});

test("T7 分页：合并去重、取更高修订、报告按 orderId 唯一", () => {
  let state = createGovernanceViewState(DOMAIN_A);
  const first = beginGovernanceRequest(state, { domain: DOMAIN_A, purpose: "first" });
  state = first.state;
  const page1 = makeView({
    seq: 5,
    orders: [makeOrder("o1"), makeOrder("o2", { revision: 1, status: "awaiting_review", activeReportId: "report-o2" })],
    goalsByOrder: { o1: [{ id: "g1", title: "目标一", status: "active" }] },
    stepsByOrder: { o1: [] },
    pending: [{ orderId: "o2", report: makeReport("o2", { seq: 1 }) }],
    members: [makeMember("w1")],
    requests: [
      makeRequest("req1", "o1"),
      makeRequest("req2", "o2", {
        input: { kind: "support", question: "怎么办？", reason: "需要帮助" },
      }),
    ],
    balances: [{ orderId: "o1", authorized: 1_000_000, spent: 100_000, reserved: 0, available: 900_000 }],
    policies: { o1: POLICY },
    previews: {
      p1: { digest: "sha256:p1", changes: ["新增节点"], estimatedMicros: 120_000, recovery: "拒绝即回退" },
    },
    nextCursor: "page-2",
  });
  const accepted1 = acceptGovernanceView(state, first.token, page1);
  assert.equal(accepted1.accepted, true);
  if (!accepted1.accepted) return;
  state = accepted1.state;
  assert.equal(state.pageCount, 1);
  assert.equal(state.nextCursor, "page-2");

  const next = beginGovernanceRequest(state, {
    domain: DOMAIN_A,
    purpose: "next",
    cursor: "page-2",
  });
  state = next.state;
  const page2 = makeView({
    seq: 5,
    orders: [makeOrder("o2", { revision: 2, status: "awaiting_review", activeReportId: "report-o2" }), makeOrder("o3", { objective: "新任务" })],
    goalsByOrder: { o2: [{ id: "g2", title: "目标二", status: "pending" }] },
    stepsByOrder: { o2: [] },
    pending: [{ orderId: "o2", report: makeReport("o2", { seq: 2, basedOnRevision: 2 }) }],
    members: [makeMember("w1"), makeMember("w2", null)],
    requests: [
      makeRequest("req2", "o2", { revision: 2 }),
      makeRequest("req3", "o3", { state: "approved" }),
    ],
    balances: [{ orderId: "o2", authorized: 2_000_000, spent: 0, reserved: 0, available: 2_000_000 }],
    policies: { o2: POLICY },
    previews: {
      p2: { digest: "sha256:p2", changes: ["修改边"], estimatedMicros: 80_000, recovery: "拒绝即回退" },
    },
    nextCursor: "page-3",
  });
  const accepted2 = acceptGovernanceView(state, next.token, page2);
  assert.equal(accepted2.accepted, true);
  if (!accepted2.accepted) return;
  state = accepted2.state;
  assert.equal(state.pageCount, 2);
  assert.equal(state.nextCursor, "page-3");
  assert.deepEqual(state.view?.orders.map((order) => order.id), ["o1", "o2", "o3"]);
  assert.equal(state.view?.orders.find((order) => order.id === "o2")?.revision, 2);
  assert.equal(state.view?.orders.filter((order) => order.id === "o2").length, 1);
  assert.equal(state.view?.pending.length, 1);
  assert.equal(state.view?.pending[0]?.report.seq, 2);
  assert.equal(state.view?.requests.length, 3);
  assert.equal(state.view?.requests.find((request) => request.id === "req2")?.revision, 2);
  assert.equal(state.view?.members.length, 2);
  assert.ok(state.view?.previews.p1 && state.view?.previews.p2);
});

test("T7 分页：游标绑定域/筛选/快照序号，过期或跨域必须拒绝", () => {
  const cursor = encodeGovernanceCursor({
    v: 1,
    domainKey: governanceDomainKey(DOMAIN_A),
    seq: 7,
    offset: 50,
    filterKey: "",
  });
  const decoded = decodeGovernanceCursor(cursor);
  assert.ok(decoded);
  assert.equal(decoded?.offset, 50);
  assert.equal(decoded?.seq, 7);
  assert.equal(
    isGovernanceCursorExpired(decoded!, {
      domainKey: governanceDomainKey(DOMAIN_A),
      seq: 7,
      filterKey: "",
    }),
    false,
  );
  assert.equal(
    isGovernanceCursorExpired(decoded!, {
      domainKey: governanceDomainKey(DOMAIN_A),
      seq: 8,
      filterKey: "",
    }),
    true,
  );
  assert.equal(
    isGovernanceCursorExpired(decoded!, {
      domainKey: governanceDomainKey(DOMAIN_B),
      seq: 7,
      filterKey: "",
    }),
    true,
  );
  assert.equal(decodeGovernanceCursor("not-a-cursor"), null);
  assert.equal(decodeGovernanceCursor("g1.%7Bbad"), null);
});

test("T7 失效报告：attempt / reportSeq / 修订 / 最终版任一变化即过期", () => {
  const report = makeReport("o1", { seq: 2, basedOnRevision: 4 });
  const baseView = makeView({
    seq: 4,
    orders: [makeOrder("o1", { revision: 4, attempt: 1, status: "awaiting_review", activeReportId: report.id })],
    pending: [{ orderId: "o1", report }],
  });
  const target = buildReviewTarget(baseView, "o1");
  assert.ok(target);
  assert.equal(checkReviewTarget(baseView, target).status, "valid");

  const revisionChanged = makeView({
    ...baseView,
    orders: [makeOrder("o1", { revision: 5, attempt: 1, status: "awaiting_review", activeReportId: report.id })],
  });
  const revisionCheck = checkReviewTarget(revisionChanged, target);
  assert.equal(revisionCheck.status, "stale");
  assert.ok(revisionCheck.reasons.includes("revision_changed"));

  const supersedingReport = makeReport("o1", { seq: 3, basedOnRevision: 4 });
  const reportSuperseded = makeView({
    ...baseView,
    orders: [makeOrder("o1", {
      revision: 4,
      attempt: 1,
      status: "awaiting_review",
      activeReportId: supersedingReport.id,
    })],
    pending: [{ orderId: "o1", report: supersedingReport }],
  });
  const reportCheck = checkReviewTarget(reportSuperseded, target);
  assert.equal(reportCheck.status, "stale");
  assert.ok(reportCheck.reasons.includes("report_superseded"));

  const attemptChanged = makeView({
    ...baseView,
    orders: [makeOrder("o1", { revision: 4, attempt: 2, status: "awaiting_review", activeReportId: report.id })],
  });
  const attemptCheck = checkReviewTarget(attemptChanged, target);
  assert.equal(attemptCheck.status, "stale");
  assert.ok(attemptCheck.reasons.includes("attempt_changed"));

  const noReport = makeView({
    ...baseView,
    pending: [],
  });
  assert.ok(checkReviewTarget(noReport, target).reasons.includes("report_missing"));
  assert.equal(checkReviewTarget(baseView, null).status, "missing");
  assert.equal(checkReviewTarget(noReport, null).status, "missing");
});

test("T8-05 待验收只统计 awaiting_review 且报告为 activeReportId 的订单", () => {
  const awaitingReport = makeReport("o-awaiting");
  const acceptedReport = makeReport("o-accepted");
  const staleReport = makeReport("o-stale");
  const view = makeView({
    seq: 9,
    orders: [
      makeOrder("o-awaiting", { status: "awaiting_review", activeReportId: awaitingReport.id }),
      makeOrder("o-accepted", { status: "accepted", activeReportId: acceptedReport.id }),
      makeOrder("o-stale", { status: "awaiting_review", activeReportId: "report-newer" }),
    ],
    pending: [
      { orderId: "o-awaiting", report: awaitingReport },
      { orderId: "o-accepted", report: acceptedReport },
      { orderId: "o-stale", report: staleReport },
    ],
  });

  const derived = derivePendingGovernanceReviews(view);
  assert.deepEqual(derived.map((item) => item.orderId), ["o-awaiting"]);

  const workspace = projectGovernanceWorkspace(view, createGovernanceFilter());
  assert.equal(workspace.pendingReportCount, 1, "已验收订单不得计入待验收");
  assert.equal(workspace.orders.find((card) => card.order.id === "o-awaiting")?.pendingReport?.id, awaitingReport.id);
  assert.equal(workspace.orders.find((card) => card.order.id === "o-accepted")?.pendingReport, undefined);
  assert.equal(workspace.orders.find((card) => card.order.id === "o-stale")?.pendingReport, undefined);

  const pendingOnly = applyGovernanceFilter(view, createGovernanceFilter({ pendingOnly: true }));
  assert.deepEqual(pendingOnly.orders.map((order) => order.id), ["o-awaiting"]);
  assert.deepEqual(pendingOnly.pending.map((item) => item.orderId), ["o-awaiting"]);

  assert.equal(buildReviewTarget(view, "o-accepted"), null);
  assert.equal(buildReviewTarget(view, "o-stale"), null);
  assert.ok(buildReviewTarget(view, "o-awaiting"));
  assert.equal(locateGovernanceItem(view, acceptedReport.id), null, "已验收报告不再作为待验收报告定位");
  assert.equal(locateGovernanceItem(view, staleReport.id), null, "非 activeReportId 的报告不得定位为待验收");
});

test("T8-05 accepted/cancelled 清除待验收提示，Review 按钮禁用原因与真实状态一致", () => {
  const report = makeReport("o1", { seq: 2, basedOnRevision: 4 });
  const awaitingView = makeView({
    orders: [makeOrder("o1", { revision: 4, status: "awaiting_review", activeReportId: report.id })],
    pending: [{ orderId: "o1", report }],
    policies: { o1: POLICY },
  });
  const target = buildReviewTarget(awaitingView, "o1");
  assert.ok(target);
  assert.equal(checkReviewTarget(awaitingView, target).status, "valid");

  const acceptedView = makeView({
    ...awaitingView,
    orders: [makeOrder("o1", { revision: 5, status: "accepted", activeReportId: report.id })],
  });
  assert.equal(buildReviewTarget(acceptedView, "o1"), null);
  const acceptedCheck = checkReviewTarget(acceptedView, target);
  assert.equal(acceptedCheck.status, "stale");
  assert.ok(acceptedCheck.reasons.includes("order_not_awaiting_review"));
  assert.doesNotMatch(acceptedCheck.message, /可以验收/);

  const acceptedWorkspace = projectGovernanceWorkspace(acceptedView);
  assert.equal(acceptedWorkspace.pendingReportCount, 0);
  assert.equal(acceptedWorkspace.orders[0]?.pendingReport, undefined);

  const acceptedActions = computeGovernanceActions({
    view: acceptedView,
    orderId: "o1",
    reviewTarget: target,
  });
  assert.equal(action(acceptedActions, "review.accept").enabled, false);
  assert.match(action(acceptedActions, "review.accept").reason ?? "", /已验收|不能重复验收/);
  assert.doesNotMatch(action(acceptedActions, "review.accept").reason ?? "", /可以验收/);

  const cancelledView = makeView({
    ...awaitingView,
    orders: [makeOrder("o1", { revision: 5, status: "cancelled", activeReportId: report.id })],
  });
  assert.equal(buildReviewTarget(cancelledView, "o1"), null);
  const cancelledCheck = checkReviewTarget(cancelledView, target);
  assert.ok(cancelledCheck.reasons.includes("order_not_awaiting_review"));
  assert.match(cancelledCheck.message, /任务已结束/);
  const cancelledActions = computeGovernanceActions({
    view: cancelledView,
    orderId: "o1",
    reviewTarget: target,
  });
  assert.equal(action(cancelledActions, "review.accept").enabled, false);
  assert.match(action(cancelledActions, "review.accept").reason ?? "", /任务已结束/);

  const noActiveReport = makeView({
    orders: [makeOrder("o1", { revision: 4, status: "awaiting_review" })],
    pending: [{ orderId: "o1", report }],
    policies: { o1: POLICY },
  });
  assert.equal(buildReviewTarget(noActiveReport, "o1"), null);
  const noActiveActions = computeGovernanceActions({ view: noActiveReport, orderId: "o1" });
  assert.equal(action(noActiveActions, "review.accept").enabled, false);
  assert.match(action(noActiveActions, "review.accept").reason ?? "", /还没有当前待验收报告/);
});

test("T8-05 签收回执字段缺失时隐藏，存在时只读展示服务端事实", () => {
  const view = makeView({ orders: [makeOrder("o1")] });
  assert.equal(governanceSignReceipt(view, "o1"), null);

  const withReceipt = {
    ...view,
    orders: [makeOrder("o1", { status: "accepted", revision: 64 })],
    receipts: {
      o1: {
        actionId: "sign-1",
        orderId: "o1",
        revision: 64,
        outcome: "applied",
        kind: "user.sign",
        ref: "report-o1",
        appliedAt: "2026-12-14T05:06:00.000Z",
      },
    },
  } as Governance.View;
  const receipt = governanceSignReceipt(withReceipt, "o1");
  assert.equal(receipt?.actionId, "sign-1");
  assert.equal(receipt?.revision, 64);
  assert.equal(receipt?.outcome, "applied");
  assert.equal(receipt?.kind, "user.sign");
  assert.equal(receipt?.ref, "report-o1");
  assert.equal(governanceSignReceipt(withReceipt, "o2"), null);
  assert.equal(governanceSignReceipt(view, null), null);

  const withReceiptView = withReceipt as Governance.View & {
    receipts: { o1: Record<string, unknown> };
  };
  const mismatched = {
    ...withReceipt,
    receipts: { o1: { ...withReceiptView.receipts.o1, orderId: "o2" } },
  } as unknown as Governance.View;
  assert.equal(governanceSignReceipt(mismatched, "o1"), null);

  const filtered = applyGovernanceFilter(withReceipt, {
    ...createGovernanceFilter(),
    text: "o1",
  });
  assert.equal(governanceSignReceipt(filtered, "o1")?.actionId, "sign-1");
  const hidden = applyGovernanceFilter(withReceipt, {
    ...createGovernanceFilter(),
    text: "no-such-order",
  });
  assert.equal(governanceSignReceipt(hidden, "o1"), null);
  const merged = mergeGovernancePages(
    { ...view, receipts: undefined } as unknown as Governance.View,
    withReceipt,
  );
  assert.equal(governanceSignReceipt(merged, "o1")?.actionId, "sign-1");
});

test("T7 锁定按钮：提交中、终态、策略版本、报告过期与未知动作", () => {
  const report = makeReport("o1", { seq: 2, basedOnRevision: 4 });
  const view = makeView({
    seq: 4,
    orders: [makeOrder("o1", { revision: 4, status: "awaiting_review", activeReportId: report.id })],
    pending: [{ orderId: "o1", report }],
    policies: { o1: POLICY },
  });
  const target = buildReviewTarget(view, "o1");
  assert.ok(target);

  const busyControl = computeGovernanceActions({
    view,
    orderId: "o1",
    reviewTarget: target,
    inFlight: ["stop"],
  });
  assert.equal(action(busyControl, "pause").locked, true);
  assert.match(action(busyControl, "pause").reason ?? "", /控制指令|等待回执/);

  const busyReview = computeGovernanceActions({
    view,
    orderId: "o1",
    reviewTarget: target,
    inFlight: ["review.accept"],
  });
  assert.equal(action(busyReview, "review.accept").locked, true);
  assert.match(action(busyReview, "review.accept").reason ?? "", /验收决定|等待回执/);

  const terminalView = makeView({
    ...view,
    orders: [makeOrder("o1", { revision: 5, status: "accepted" })],
    pending: [],
  });
  const terminal = computeGovernanceActions({ view: terminalView, orderId: "o1" });
  assert.equal(action(terminal, "pause").enabled, false);
  assert.match(action(terminal, "pause").reason ?? "", /任务已结束/);
  assert.equal(action(terminal, "stop").enabled, false);
  assert.equal(action(terminal, "stop").danger, true);

  const staleTarget = { ...target, reportSeq: 1 };
  const stale = computeGovernanceActions({ view, orderId: "o1", reviewTarget: staleTarget });
  assert.equal(action(stale, "review.accept").enabled, false);
  assert.match(action(stale, "review.accept").reason ?? "", /报告已过期/);

  const policyMismatch = computeGovernanceActions({
    view,
    orderId: "o1",
    reviewTarget: target,
    policyDraft: {
      expectedRevision: 0,
      allowedPrefabIds: ["builtin:engineer"],
      allowCreation: true,
      allowDelegation: false,
      humanFinalReview: true,
    },
  });
  assert.equal(action(policyMismatch, "policy.save").enabled, false);
  assert.match(action(policyMismatch, "policy.save").reason ?? "", /策略版本已更新/);

  const validBudget = computeGovernanceActions({
    view,
    orderId: "o1",
    requestDraft: {
      kind: "budget",
      reason: "需要补测试预算",
      additionalMicros: 500_000,
    },
  });
  assert.equal(action(validBudget, "request.budget").enabled, true);
  const invalidBudget = computeGovernanceActions({
    view,
    orderId: "o1",
    requestDraft: { kind: "budget", reason: "", additionalMicros: 0 },
  });
  assert.equal(action(invalidBudget, "request.budget").enabled, false);
  assert.match(action(invalidBudget, "request.budget").reason ?? "", /追加额度/);

  const unknownAction = computeGovernanceActions({ view, orderId: "o1", lastActionState: "unknown" });
  assert.equal(action(unknownAction, "action.recheck").enabled, true);
  const knownAction = computeGovernanceActions({ view, orderId: "o1", lastActionState: "applied" });
  assert.equal(action(knownAction, "action.recheck").enabled, false);
});

test("T7 申请决定：求助只能回答/拒绝，摘要与双修订必须一致", () => {
  const support = makeRequest("req-support", "o1", {
    digest: "sha256:support",
    revision: 3,
    input: { kind: "support", question: "能放宽超时吗？", reason: "测试超时" },
  });
  const view = makeView({
    orders: [makeOrder("o1")],
    requests: [support],
    policies: { o1: POLICY },
  });
  const matching = {
    digest: support.digest,
    expectedRequestRevision: support.revision,
    outcome: "answer" as const,
  };
  const actions = computeGovernanceActions({
    view,
    orderId: "o1",
    selectedRequestId: support.id,
    resolution: matching,
  });
  assert.equal(action(actions, "resolve.answer").enabled, true);
  assert.equal(action(actions, "resolve.reject").enabled, true, "求助申请必须允许拒绝");
  assert.equal(action(actions, "resolve.reject").danger, true);
  assert.equal(action(actions, "resolve.approve").enabled, false);
  assert.match(action(actions, "resolve.approve").reason ?? "", /求助申请只能回答或拒绝/);

  const rejectActions = computeGovernanceActions({
    view,
    orderId: "o1",
    selectedRequestId: support.id,
    resolution: { ...matching, outcome: "reject" },
  });
  assert.equal(action(rejectActions, "resolve.reject").enabled, true, "选择拒绝决定时求助申请的拒绝按钮必须可用");
  assert.equal(action(rejectActions, "resolve.approve").enabled, false);

  const digestMismatch = computeGovernanceActions({
    view,
    orderId: "o1",
    selectedRequestId: support.id,
    resolution: { ...matching, digest: "sha256:other" },
  });
  assert.equal(action(digestMismatch, "resolve.answer").enabled, false);
  assert.match(action(digestMismatch, "resolve.answer").reason ?? "", /摘要或修订已变化/);

  const handled = makeView({
    ...view,
    requests: [{ ...support, state: "applied" }],
  });
  const handledActions = computeGovernanceActions({
    view: handled,
    orderId: "o1",
    selectedRequestId: support.id,
    resolution: matching,
  });
  assert.equal(action(handledActions, "resolve.answer").enabled, false);
  assert.match(action(handledActions, "resolve.answer").reason ?? "", /已经处理/);
});

test("T7 筛选、清空与定位：文本命中申请时保留父任务", () => {
  const report = makeReport("o1", { seq: 2, basedOnRevision: 1 });
  const view = makeView({
    seq: 3,
    orders: [
      makeOrder("o1", { objective: "端口校验边界", status: "awaiting_review", activeReportId: report.id }),
      makeOrder("o2", { objective: "营销落地页", status: "accepted" }),
    ],
    pending: [{ orderId: "o1", report }],
    requests: [
      makeRequest("req-budget", "o1", {
        input: { kind: "budget", additionalMicros: 200_000, reason: "需要补预算" },
      }),
      makeRequest("req-support", "o2", {
        input: { kind: "support", question: "首屏用什么图？", reason: "缺素材" },
      }),
    ],
    members: [makeMember("n_engineer"), makeMember("n_inspector")],
  });

  const textFilter = createGovernanceFilter({ text: "端口" });
  const textFiltered = applyGovernanceFilter(view, textFilter);
  assert.deepEqual(textFiltered.orders.map((order) => order.id), ["o1"]);

  const requestTextFilter = createGovernanceFilter({ text: "预算" });
  const requestTextFiltered = applyGovernanceFilter(view, requestTextFilter);
  assert.deepEqual(requestTextFiltered.orders.map((order) => order.id), ["o1"]);
  assert.deepEqual(requestTextFiltered.requests.map((request) => request.id), ["req-budget"]);

  const statusFilter = createGovernanceFilter({ statuses: ["accepted"] });
  assert.deepEqual(applyGovernanceFilter(view, statusFilter).orders.map((order) => order.id), ["o2"]);

  const pendingFilter = createGovernanceFilter({ pendingOnly: true });
  assert.deepEqual(applyGovernanceFilter(view, pendingFilter).orders.map((order) => order.id), ["o1"]);

  const cleared = applyGovernanceFilter(view, clearGovernanceFilter());
  assert.equal(cleared.orders.length, 2);
  assert.equal(isGovernanceFilterEmpty(clearGovernanceFilter()), true);
  assert.equal(isGovernanceFilterEmpty(textFilter), false);

  const byRequest = locateGovernanceItem(view, "req-budget");
  assert.equal(byRequest?.kind, "request");
  assert.equal(byRequest?.orderId, "o1");
  const byReport = locateGovernanceItem(view, report.id);
  assert.equal(byReport?.kind, "report");
  assert.equal(byReport?.orderId, "o1");
  const byOrder = locateGovernanceItem(view, "o2");
  assert.equal(byOrder?.kind, "order");
  const byMember = locateGovernanceItem(view, "n_inspector");
  assert.equal(byMember?.kind, "member");
  assert.equal(byMember?.nodeUid, "n_inspector");
  assert.equal(locateGovernanceItem(view, "不存在的对象"), null);

  const workspace = projectGovernanceWorkspace(view, createGovernanceFilter());
  assert.equal(workspace.orders.length, 2);
  assert.equal(workspace.pendingReportCount, 1);
  assert.equal(workspace.pendingRequestCount, 2);
  assert.equal(workspace.orders.find((card) => card.order.id === "o1")?.pendingReport?.id, report.id);
});

test("T7 预演摘要与预算：缺失/摘要不一致必须标过期", () => {
  const preview = {
    digest: "sha256:preview-1",
    changes: ["新增测试脚本节点", "新增两条工作边"],
    estimatedMicros: 320_000,
    recovery: "拒绝后保持当前产线与预算不变",
  };
  const graphRequest = makeRequest("req-graph", "o1", {
    input: {
      kind: "graph",
      reason: "插入测试脚本",
      previewRef: "preview-1",
      expected: {
        version: 7,
        minorSeq: 0,
        hash: "sha256:preview-1",
        authorityHash: "sha256:auth-7",
      },
    },
  });
  const view = makeView({
    orders: [makeOrder("o1")],
    requests: [graphRequest],
    previews: { "preview-1": preview },
  });

  const summary = summarizeGovernancePreview(view, "preview-1");
  assert.ok(summary);
  assert.equal(summary?.exists, true);
  assert.equal(summary?.changeCount, 2);
  assert.equal(summary?.estimatedUsd, "$0.32");
  assert.equal(summary?.stale, false);

  const digestMismatch = summarizeGovernancePreview(view, "preview-1", "sha256:other");
  assert.equal(digestMismatch?.stale, true);
  assert.match(digestMismatch?.staleReason ?? "", /摘要不一致/);

  const missing = summarizeGovernancePreview(view, "preview-missing");
  assert.ok(missing);
  assert.equal(missing?.exists, false);
  assert.equal(missing?.stale, true);

  const requestSummary = summarizeRequestPreview(view, graphRequest);
  assert.equal(requestSummary?.stale, false);
  const graphInput = graphRequest.input as Extract<
    Governance.RequestRecord["input"],
    { kind: "graph" }
  >;
  const mismatchedRequest: Governance.RequestRecord = {
    ...graphRequest,
    input: {
      ...graphInput,
      expected: { ...graphInput.expected, hash: "sha256:old" },
    },
  };
  assert.equal(summarizeRequestPreview(view, mismatchedRequest)?.stale, true);

  assert.equal(formatMicros(0), "$0.00");
  assert.equal(formatMicros(1_500_000), "$1.50");
  assert.equal(formatMicros(320_000), "$0.32");
  assert.equal(formatMicros(999_999), "$1.00");

  const exhausted = summarizeBalance({
    orderId: "o1",
    authorized: 1_000_000,
    spent: 900_000,
    reserved: 100_000,
    available: 0,
  });
  assert.equal(exhausted?.exhausted, true);
  assert.equal(exhausted?.utilization, 1);
  assert.equal(exhausted?.availableUsd, "$0.00");
});

test("T7 失败诊断：权限、冲突、旧端、断线分别给恢复入口", () => {
  const unsupported = classifyGovernanceError({ code: -32601, message: "method not found" });
  assert.equal(unsupported.kind, "unsupported");
  assert.match(unsupported.recovery, /普通产线/);

  const conflict = classifyGovernanceError({
    httpStatus: 409,
    domainCode: "GOVERNANCE_REPORT_STALE",
    message: "报告已过期",
  });
  assert.equal(conflict.kind, "conflict");
  assert.equal(conflict.keepIdempotencyKey, false);

  const notFound = classifyGovernanceError({ httpStatus: 404, message: "任务不存在" });
  assert.equal(notFound.kind, "not_found");
  assert.match(notFound.recovery, /重新绑定/);

  const forbidden = classifyGovernanceError({ httpStatus: 403, message: "无权" });
  assert.equal(forbidden.kind, "forbidden");

  const offline = classifyGovernanceError({ httpStatus: 0, message: "无法连接 Daemon" });
  assert.equal(offline.kind, "offline");
  assert.equal(offline.keepIdempotencyKey, true);
  assert.match(offline.recovery, /核对动作状态/);

  const unprocessable = classifyGovernanceError({ httpStatus: 422, message: "预算不可执行" });
  assert.equal(unprocessable.kind, "unprocessable");

  const invalid = classifyGovernanceError({
    httpStatus: 400,
    domainCode: "INVALID_PARAMS",
    message: "objective 不能为空",
    data: { field: "objective" },
  });
  assert.equal(invalid.kind, "invalid_input");
  assert.equal(invalid.field, "objective");
});

test("T7 事件序号：重复丢弃、域外丢弃、跳跃要求全量核对", () => {
  let state = createGovernanceViewState(DOMAIN_A);
  const request = beginGovernanceRequest(state, { domain: DOMAIN_A, purpose: "first" });
  state = request.state;
  const accepted = acceptGovernanceView(state, request.token, makeView({ seq: 5 }));
  assert.equal(accepted.accepted, true);
  if (!accepted.accepted) return;
  state = accepted.state;

  assert.equal(
    classifyGovernanceChangedEvent(state, { ...DOMAIN_A, seq: 5, orderId: "o1", revision: 2 }),
    "drop_duplicate",
  );
  assert.equal(
    classifyGovernanceChangedEvent(state, { ...DOMAIN_A, seq: 6, orderId: "o1", revision: 2 }),
    "apply",
  );
  assert.equal(
    classifyGovernanceChangedEvent(state, { ...DOMAIN_A, seq: 9, orderId: "o1", revision: 2 }),
    "resync",
  );
  assert.equal(
    classifyGovernanceChangedEvent(state, { ...DOMAIN_B, seq: 6, orderId: "o1", revision: 2 }),
    "drop_domain",
  );
  assert.equal(
    classifyGovernanceChangedEvent(state, { ...DOMAIN_A, seq: 0, orderId: "o1", revision: 2 }),
    "resync",
  );
  assert.equal(
    classifyGovernanceChangedEvent(createGovernanceViewState(null), {
      ...DOMAIN_A,
      seq: 1,
      orderId: "o1",
      revision: 1,
    }),
    "resync",
  );
  assert.equal(mergeGovernancePages(makeView({ seq: 2 }), makeView({ seq: 1 })).seq, 2);
});

// ═══════════════════════════════════════════════════════════════════════
// G21 · 直接归属 / 推断提示 / 管理线 / 工作边分离
// ═══════════════════════════════════════════════════════════════════════

function govNode(uid: string, overrides: Partial<NodeInstance> = {}): NodeInstance {
  return {
    uid,
    primitive: "worker",
    lifecycle: "active",
    execMode: "active",
    overrides: { label: uid },
    ...overrides,
  };
}

function authority(
  role: NodeConfig["authority"] extends undefined ? never : NonNullable<NodeConfig["authority"]>["role"],
  extra: Partial<NonNullable<NodeConfig["authority"]>> = {},
): NodeConfig["authority"] {
  return { role, skills: [], ...extra };
}

function edge(id: string, from: string, to: string, label?: string): EdgeDef {
  return {
    id,
    from,
    to,
    kind: "required",
    enabled: true,
    ...(label ? { label } : {}),
  };
}

function governanceTopology(): Topology {
  const nodes: NodeInstance[] = [
    govNode("a1", {
      prefabId: "builtin:ai-assistant",
      overrides: { label: "助手", authority: authority("assistant", { supervision: "global" }) },
    }),
    govNode("c1", {
      overrides: {
        label: "C-01",
        authority: authority("commander", {
          commanderId: "C-01",
          level: 1,
          color: "#7C3AED",
          supervision: "scope",
        }),
      },
    }),
    govNode("c2", {
      overrides: {
        label: "C-01-01",
        authority: authority("commander", {
          commanderId: "C-01-01",
          parentCommanderId: "C-01",
          level: 2,
          color: "#0EA5E9",
          supervision: "scope",
        }),
      },
    }),
    govNode("c3", {
      overrides: {
        label: "C-03",
        authority: authority("commander", { commanderId: "C-03", level: 1, supervision: "scope" }),
      },
    }),
    govNode("c4", {
      overrides: {
        label: "C-04",
        authority: authority("commander", { commanderId: "C-04", level: 1, supervision: "scope" }),
      },
    }),
    govNode("w1", {
      overrides: { label: "w1", authority: authority("worker", { ownerCommanderId: "C-01" }) },
    }),
    govNode("w2", { overrides: { label: "w2" } }),
    govNode("w3", { overrides: { label: "w3" } }),
    govNode("w4", { overrides: { label: "w4" } }),
    govNode("w5", { overrides: { label: "w5" } }),
    govNode("chamber1", {
      primitive: "subgraph",
      prefabId: "builtin:chamber",
      overrides: { label: "芯片", subgraph: { mode: "chamber", targetGraphId: "", inputMap: {}, outputMap: {} } },
    }),
  ];
  const edges: EdgeDef[] = [
    edge("e_assist_c1", "a1", "c1", "监督"),
    edge("e_c1_c2", "c1", "c2", "管辖"),
    edge("e_c1_w1", "c1", "w1", "任务"),
    edge("e_c1_w2", "c1", "w2", "任务"),
    edge("e_c1_w4", "c1", "w4", "任务"),
    edge("e_c2_w4", "c2", "w4", "任务"),
    edge("e_c3_w5", "c3", "w5", "任务"),
    edge("e_c4_w5", "c4", "w5", "任务"),
    edge("e_work", "w1", "w3"),
  ];
  return {
    schemaVersion: 2,
    id: "g_governance",
    name: "治理归属",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((node) => [node.uid, node])),
    edges: Object.fromEntries(edges.map((item) => [item.id, item])),
  };
}

test("G21 显式归属优先；工作边不推断；管理线只给待确认提示", () => {
  const analysis = analyzeGovernanceOwnership({ topology: governanceTopology() });
  const w1 = analysis.byUid.get("w1");
  assert.equal(w1?.direct, true);
  assert.equal(w1?.ownerCommanderId, "C-01");
  assert.equal(w1?.source, "explicit_owner");

  const w2 = analysis.byUid.get("w2");
  assert.equal(w2?.direct, false, "推断关系绝不能标成直接归属");
  assert.equal(w2?.needsConfirmation, true);
  assert.equal(w2?.ownerCommanderId, "C-01");
  assert.equal(w2?.source, "inferred_management");

  const w3 = analysis.byUid.get("w3");
  assert.equal(w3?.direct, false);
  assert.equal(w3?.source, "unowned", "只有工作边到达的节点不得被推断归属");
  assert.equal(w3?.ownerCommanderId, undefined);

  const w4 = analysis.byUid.get("w4");
  assert.equal(w4?.source, "inferred_management");
  assert.equal(w4?.ownerCommanderId, "C-01-01", "更深层管理线优先");

  const w5 = analysis.byUid.get("w5");
  assert.equal(w5?.ownerKind, "none");
  assert.equal(w5?.needsConfirmation, true);
  assert.match(w5?.reason ?? "", /不唯一/);

  const c2 = analysis.byUid.get("c2");
  assert.equal(c2?.direct, true);
  assert.equal(c2?.source, "explicit_parent");
  assert.equal(c2?.ownerCommanderId, "C-01");

  const chamber = analysis.byUid.get("chamber1");
  assert.equal(chamber?.isContainer, true);
  assert.equal(chamber?.source, "container_hint");
  assert.match(chamber?.reason ?? "", /容器/);

  assert.ok(analysis.managementEdgeIds.includes("e_c1_c2"));
  assert.ok(analysis.managementEdgeIds.includes("e_c1_w2"));
  assert.ok(analysis.managementEdgeIds.includes("e_assist_c1"));
  assert.ok(analysis.workEdgeIds.includes("e_work"));
  assert.ok(!analysis.workEdgeIds.includes("e_c1_w2"));
  assert.equal(analysis.directCount, 2, "只有显式归属计入直接高亮");
  assert.ok(analysis.inferredHints.some((hint) => hint.uid === "w2"));
  assert.ok(analysis.inferredHints.find((hint) => hint.uid === "w5")?.ambiguous);
  assert.ok(!analysis.inferredHints.find((hint) => hint.uid === "w3"));
});

test("G21 覆盖层只圈显式直属成员，推断成员单独虚线提示", () => {
  const topology = governanceTopology();
  const layout = Object.fromEntries(
    Object.keys(topology.nodes).map((uid, index) => [
      uid,
      { x: (index % 4) * 300, y: Math.floor(index / 4) * 220, w: 200, h: 100 },
    ]),
  );
  const model = buildGovernanceOverlayModel({ topology, layout });
  const c1 = model.bands.find((band) => band.commanderId === "C-01");
  assert.ok(c1);
  assert.ok(c1?.memberUids.includes("c1"));
  assert.ok(c1?.memberUids.includes("w1"));
  assert.ok(!c1?.memberUids.includes("w2"), "推断成员不得进入实色辖区");
  assert.ok(c1?.inferredUids.includes("w2"));
  assert.ok(!c1?.memberUids.includes("w3"), "工作边到达的节点不得进入辖区");
  const c2 = model.bands.find((band) => band.commanderId === "C-01-01");
  assert.ok(c2?.memberUids.includes("c2"));
  assert.ok(c2?.inferredUids.includes("w4"));
  assert.ok(!c2?.memberUids.includes("w4"), "推断成员不得进入实色辖区");
  for (const band of model.bands) {
    assert.ok(band.memberUids.includes(band.commanderUid));
    assert.ok(band.width > 0 && band.height > 0);
    assert.ok((band.points?.length ?? 0) >= 4);
  }
  assert.equal(model.legend.length, 4);
  assert.deepEqual(
    model.legend.map((item) => item.key),
    ["direct", "inferred", "management", "work"],
  );
});

test("T7 总可用额只汇总根单，子单委派额度不重复计入", () => {
  const view = makeView({
    orders: [
      makeOrder("root"),
      makeOrder("child", { parent: { orderId: "root", stepId: "s1" } }),
    ],
    balances: [
      { orderId: "root", authorized: 1_000, spent: 100, reserved: 200, available: 700 },
      { orderId: "child", authorized: 500, spent: 0, reserved: 0, available: 500 },
    ],
  });
  const projection = projectGovernanceWorkspace(view);
  assert.equal(projection.totalAvailableMicros, 700,
    "父单的委派预留与子单 authorized 是同一笔钱，逐单相加会重复计入");
});

test("第一/二阶段投影：五类交流标签、活跃多轮讨论线程与用户待拍板请示提取", () => {
  assert.equal(reportKindLabel("progress", "zh-CN"), "进度汇报");
  assert.equal(reportKindLabel("proposal", "zh-CN"), "方案请示");
  assert.equal(reportKindLabel("help", "zh-CN"), "问题求助");
  assert.equal(reportKindLabel("milestone", "zh-CN"), "阶段性交付");
  assert.equal(reportKindLabel("final", "zh-CN"), "最终交付");
  assert.equal(reportKindLabel("proposal", "en-US"), "Proposal Review");

  const view = makeView({
    orders: [makeOrder("root"), makeOrder("child", { parent: { orderId: "root", stepId: "s1" } })],
    threads: [
      {
        orderId: "child",
        attempt: 1,
        threadId: "th-arch",
        latestKind: "help",
        latestReportId: "r-2",
        latestReportSeq: 2,
        status: "escalated",
        entries: [],
      },
      {
        orderId: "child",
        attempt: 1,
        threadId: "th-done",
        latestKind: "progress",
        latestReportId: "r-1",
        latestReportSeq: 1,
        status: "closed",
        entries: [],
      },
    ],
    requests: [
      makeRequest("req-user-1", "root", {
        recipient: "user",
        input: {
          kind: "support",
          reason: "涉及商业策略",
          question: "是否保留免费档位？",
          options: ["A 保留", "B 取消"],
          recommendation: "推荐 A",
        },
      }),
      makeRequest("req-internal", "child", {
        recipient: assistantEndpoint(),
        input: { kind: "support", reason: "内部求助", question: "确认接口字段" },
      }),
      makeRequest("req-done", "root", {
        recipient: "user",
        state: "approved",
        input: { kind: "support", reason: "已处理", question: "旧问题" },
      }),
    ],
  });

  const merged = mergeGovernancePages({...view,threads:view.threads!.slice(0,1)},
    {...view,threads:view.threads!.slice(1)});
  assert.deepEqual(merged.threads,view.threads);
  const activeThreads = deriveActiveDiscussionThreads(view);
  assert.equal(activeThreads.length, 2);
  assert.equal(activeThreads[0]?.threadId, "th-arch");
  assert.equal(activeThreads[1]?.threadId, "th-done");
  assert.equal(deriveActiveDiscussionThreads(view, "root").length, 0);

  const escalations = deriveUserPendingEscalations(view);
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0]?.id, "req-user-1");
  assert.equal(escalations[0]?.input.kind, "support");
});

test("W26-6.2 工作台无期限表单与到期恢复门禁：空截止省略 deadlineMs、非法值不回填 24h、到期禁用普通 resume", async () => {
  const { buildGovernanceStartRequest } = await import("../lib/governance-view.ts");
  const open = buildGovernanceStartRequest({
    threadId: "th-1",
    objective: "无硬截止长期任务",
    criteriaText: "测试全部通过",
    deadlineMinutes: "",
    mode: "bounded",
    allowedPrefabsText: "builtin:commander, builtin:engineer",
    allowCreation: true,
    allowDelegation: true,
    humanFinalReview: true,
    nowMs: 1_760_000_000_000,
  });
  assert.ok(open);
  assert.equal("deadlineMs" in open!, false, "空截止输入必须省略 deadlineMs，不得静默回填 24 小时");

  const invalid = buildGovernanceStartRequest({
    threadId: "th-1",
    objective: "非法时限测试",
    criteriaText: "测试通过",
    deadlineMinutes: "-30",
    mode: "bounded",
    allowedPrefabsText: "builtin:engineer",
    allowCreation: true,
    allowDelegation: true,
    humanFinalReview: true,
    nowMs: 1_760_000_000_000,
  });
  assert.equal(invalid, null, "非法截止输入必须拦截，不得回填默认值");
  assert.equal(parseOptionalDeadlineMinutes("abc").ok, false);
  assert.equal(parseOptionalDeadlineMinutes("  ").ok, true);

  const explicit = buildGovernanceStartRequest({
    threadId: "th-1",
    objective: "用户显式 90 分钟硬限",
    criteriaText: "测试通过",
    deadlineMinutes: "90",
    mode: "bounded",
    allowedPrefabsText: "builtin:engineer",
    allowCreation: true,
    allowDelegation: true,
    humanFinalReview: true,
    nowMs: 1_760_000_000_000,
  });
  assert.equal(explicit?.deadlineMs, 1_760_000_000_000 + 90 * 60_000);

  const expiredOrder = makeOrder("o-exp", {
    hold: "blocked",
    deadlineMs: 1_760_000_000_000,
    deadlineSource: "user",
    blockedByDeadlineMs: 1_760_000_000_000,
  });
  const buttons = computeGovernanceActions({
    view: makeView({ orders: [expiredOrder] }),
    orderId: "o-exp",
  });
  const resumeBtn = action(buttons, "resume");
  assert.equal(resumeBtn.enabled, false, "硬截止到期的任务必须禁用普通 resume 按钮");
  assert.match(resumeBtn.reason ?? "", /硬截止/);
});

test("W26-6.2 审计回归：到期控件共用提交锁、未知回执保留原幂等键及 includeLegacyChildren 影响确认", async () => {
  const { readFileSync } = await import("node:fs");
  const {
    findIndependentLegacyDescendants,
    isLegacyChildrenConfirmError,
    resolveDeadlineSubmitKey,
  } = await import("../lib/governance-view.ts");

  const root = makeOrder("root-1", { deadlineMs: 1_760_000_060_000, deadlineSource: "user" });
  const inheritedChild = makeOrder("child-inh", {
    parent: { orderId: "root-1", stepId: "s1" },
    deadlineMs: 1_760_000_060_000,
    deadlineSource: "inherited",
  });
  const legacyChild = makeOrder("child-leg", {
    parent: { orderId: "root-1", stepId: "s2" },
    deadlineMs: 1_760_000_030_000,
    deadlineSource: "legacy",
  });
  const legacyGrandchild = makeOrder("grand-leg", {
    parent: { orderId: "child-inh", stepId: "gs1" },
    deadlineMs: 1_760_000_090_000,
  });
  const acceptedLegacy = makeOrder("child-done", {
    parent: { orderId: "root-1", stepId: "s3" },
    status: "accepted",
    deadlineMs: 1_760_000_010_000,
    deadlineSource: "legacy",
  });
  const affected = findIndependentLegacyDescendants(
    [root, inheritedChild, legacyChild, legacyGrandchild, acceptedLegacy],
    root,
  );
  assert.deepEqual(affected.map((o) => o.id), ["child-leg", "grand-leg"], "仅列出非终态且带有独立旧期限的后代子任务");

  assert.equal(isLegacyChildrenConfirmError(new Error("请携带 includeLegacyChildren: true 确认更新")), true);
  assert.equal(isLegacyChildrenConfirmError(new Error("发现独立或来源不明的旧子任务期限")), true);
  assert.equal(isLegacyChildrenConfirmError(new Error("网络超时")), false);

  // 未知回执重试必须复用原幂等键与 expectedRevision；参数变更或修订前进必须换新键
  let seq = 0;
  const mint = () => `k-${++seq}`;
  const first = resolveDeadlineSubmitKey(null, "sig-a", 1, mint);
  assert.equal(first.key, "k-1");
  assert.equal(first.reused, false);
  const retrySame = resolveDeadlineSubmitKey({ signature: "sig-a", key: first.key, expectedRevision: 1 }, "sig-a", 1, mint);
  assert.equal(retrySame.key, "k-1", "同载荷同修订的未知回执重试必须复用原幂等键");
  assert.equal(retrySame.reused, true);
  const retryChanged = resolveDeadlineSubmitKey({ signature: "sig-a", key: first.key, expectedRevision: 1 }, "sig-b", 1, mint);
  assert.equal(retryChanged.key, "k-2", "载荷变化不得复用旧幂等键");
  const retryAdvanced = resolveDeadlineSubmitKey({ signature: "sig-a", key: first.key, expectedRevision: 1 }, "sig-a", 2, mint);
  assert.equal(retryAdvanced.key, "k-3", "服务端修订前进后不得复用旧幂等键");

  // 静态接线门禁：保存与解除按钮共用提交锁、disabled 态、includeLegacyChildren 透传与影响确认区
  const panelSrc = readFileSync(new URL("../components/GovernancePanel.tsx", import.meta.url), "utf8");
  assert.match(panelSrc, /deadlineSubmitLockRef\.current/, "必须有同步提交锁防止 85ms 双击并发发送");
  assert.match(panelSrc, /data-testid="gov-deadline-save"[\s\S]{0,160}disabled=\{deadlineBusy\}/, "保存按钮在提交中必须禁用");
  assert.match(panelSrc, /data-testid="gov-deadline-clear"[\s\S]{0,160}disabled=\{deadlineBusy\}/, "解除按钮在提交中必须禁用");
  assert.match(panelSrc, /includeLegacyChildren:\s*true/, "确认后重试必须携带 includeLegacyChildren: true");
  assert.match(panelSrc, /data-testid="governance-legacy-deadline-confirm"/, "必须展示独立旧子任务影响范围确认区");
});

test("Wave SW-1：权威全量快照刷新视为干净同步（不误报 seqGap，且清除 needsResync），分页合并保留 delegationAuditByOrder", () => {
  let state = createGovernanceViewState(DOMAIN_A);
  const first = beginGovernanceRequest(state, { domain: DOMAIN_A, purpose: "first" });
  state = first.state;
  const acceptedFirst = acceptGovernanceView(
    state,
    first.token,
    makeView({ seq: 1, orders: [makeOrder("o1")] }),
  );
  assert.equal(acceptedFirst.accepted, true);
  if (!acceptedFirst.accepted) return;
  assert.equal(acceptedFirst.seqGap, false);
  assert.equal(acceptedFirst.state.needsResync, false);

  // 模拟此前已标记 needsResync 且服务端在两次拉取间连续提交多次（seq 1 -> 5）
  state = { ...acceptedFirst.state, needsResync: true };
  const refresh = beginGovernanceRequest(state, { domain: DOMAIN_A, purpose: "refresh" });
  state = refresh.state;
  const acceptedRefresh = acceptGovernanceView(
    state,
    refresh.token,
    makeView({ seq: 5, orders: [makeOrder("o1", { revision: 4 })] }),
  );
  assert.equal(acceptedRefresh.accepted, true);
  if (!acceptedRefresh.accepted) return;
  assert.equal(acceptedRefresh.seqGap, false, "权威全量刷新不得把跨提交 seq 跳跃误报为 seqGap");
  assert.equal(acceptedRefresh.state.needsResync, false, "权威全量刷新必须清除历史 needsResync 标记");
  assert.equal(acceptedRefresh.state.lastAcceptedSeq, 5);

  // 分页合并保留 delegationAuditByOrder
  const page1 = {
    ...makeView({ seq: 5, orders: [makeOrder("o1")] }),
    delegationAuditByOrder: {
      o1: {
        ownerNodeUid: "n_c1",
        effectiveProvider: "openai",
        effectiveModel: "gpt-5",
        modelSource: "explicit",
        modelIsExpectedOnly: false,
        originalBriefText: "Goal: ship feature",
        materialVersions: [],
        reviewOutcome: null,
        reworkReason: null,
      },
    },
  } as Governance.View;
  const page2 = {
    ...makeView({ seq: 5, orders: [makeOrder("o2")] }),
    delegationAuditByOrder: {
      o2: {
        ownerNodeUid: "n_c2",
        effectiveProvider: "anthropic",
        effectiveModel: "claude-sonnet",
        modelSource: "commander_default",
        modelIsExpectedOnly: true,
        originalBriefText: "Goal: verify",
        materialVersions: [],
        reviewOutcome: "accepted",
        reworkReason: null,
      },
    },
  } as Governance.View;
  const merged = mergeGovernancePages(page1, page2) as Governance.View & {
    delegationAuditByOrder?: Record<string, { ownerNodeUid?: string; effectiveModel?: string }>;
  };
  assert.equal(merged.delegationAuditByOrder?.o1?.effectiveModel, "gpt-5");
  assert.equal(merged.delegationAuditByOrder?.o2?.effectiveModel, "claude-sonnet");
});
