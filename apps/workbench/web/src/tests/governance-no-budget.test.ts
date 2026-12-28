/**
 * 2026-12-14 · 工作台治理面板去预算化回归：
 * 1. 无预算开单：不填金额/硬上限也能构建合法载荷，costMicros 为 0；
 * 2. 无账本视图：过滤、合并、投影不崩溃，预算 KPI / 借款入口按可选信息隐藏；
 * 3. 无预算交付：验收与签收不受余额影响，权限策略保持原样；
 * 4. DemoDaemon：不带 limits 或零金额开单不会创建预算账户；
 * 5. 组件静态断言：开单表单不再渲染金额/成本字段，预算展示和借款入口均有条件。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readGovernanceUnitSources } from "./support/read-sources.ts";
import type { Governance } from "@calcite/contract";
import {
  applyGovernanceFilter,
  buildGovernanceStartRequest,
  computeGovernanceActions,
  createGovernanceFilter,
  governanceBalances,
  governanceClientRequestKinds,
  governanceStartLimits,
  hasGovernanceBudgetLedger,
  mergeGovernancePages,
  projectGovernanceWorkspace,
  GOVERNANCE_OPEN_LIMITS,
  type GovernanceActionId,
} from "../lib/governance-view.ts";
import { DemoGovernance } from "../api/demo-governance.ts";

const DOMAIN: Governance.Domain = { rootGraphId: "graph-a", branchId: "main" };

function makeOrder(id: string, overrides: Partial<Governance.Order> = {}): Governance.Order {
  return {
    id,
    issuer: { ...DOMAIN, kind: "assistant", threadId: "thread-1" },
    assignee: { ...DOMAIN, chamberPath: [], nodeUid: "n_c1", kind: "commander", incarnation: "inc-1" },
    attempt: 1,
    revision: 2,
    mode: "bounded",
    policyRevision: 1,
    objective: `目标 ${id}`,
    criteria: [
      { id: "c1", text: "测试全部通过" },
      { id: "c2", text: "无未处理 TODO" },
    ],
    limits: { ...GOVERNANCE_OPEN_LIMITS },
    deadlineMs: 10_000,
    status: "running",
    ...overrides,
  };
}

function makeReport(orderId: string): Governance.Report {
  return {
    id: `report-${orderId}`,
    orderId,
    attempt: 1,
    seq: 1,
    basedOnRevision: 2,
    final: true,
    summary: "测试通过，已附证据。",
    proofs: [{ criterionId: "c1", ref: "run-1#1", digest: "sha256:proof-1" }],
  };
}

function makeView(overrides: Partial<Governance.View> = {}): Governance.View {
  return {
    rootGraphId: DOMAIN.rootGraphId,
    branchId: DOMAIN.branchId,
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

const POLICY: Governance.Policy = {
  revision: 1,
  allowedPrefabIds: ["builtin:engineer", "builtin:inspector"],
  allowCreation: true,
  allowDelegation: true,
  humanFinalReview: true,
};

function action(
  buttons: ReturnType<typeof computeGovernanceActions>,
  id: GovernanceActionId,
) {
  return buttons.find((button) => button.id === id);
}

function makeDemo(graphIds: string[] = ["graph-a"]): DemoGovernance {
  return new DemoGovernance({
    listGraphIds: () => graphIds,
    listBranchIds: () => ["main"],
    activeBranchId: () => "main",
    nodeUids: () => ["n_root", "n_engineer", "n_inspector"],
    makeError: (code, message, httpStatus, domainCode, data) =>
      Object.assign(new Error(message), { code, httpStatus, domainCode, data }),
  });
}

function startPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    rootGraphId: "graph-a",
    branchId: "main",
    threadId: "thread-1",
    objective: "交付一个可检查的结果",
    criteria: [{ id: "c1", text: "测试全部通过" }],
    mode: "bounded",
    policy: {
      allowedPrefabIds: ["builtin:engineer"],
      allowCreation: true,
      allowDelegation: true,
      humanFinalReview: true,
    },
    deadlineMs: Date.now() + 60_000,
    idempotencyKey: "start-no-budget",
    ...overrides,
  };
}

test("无预算开单：不填金额与硬上限也能构建合法载荷", () => {
  const request = buildGovernanceStartRequest({
    threadId: " thread-1 ",
    objective: " 交付一个可检查的结果 ",
    criteriaText: "测试全部通过\n无未处理 TODO\n",
    deadlineMinutes: "30",
    mode: "bounded",
    allowedPrefabsText: "builtin:engineer, builtin:inspector",
    allowCreation: true,
    allowDelegation: false,
    humanFinalReview: true,
    nowMs: 1_000_000,
  });
  assert.ok(request);
  assert.equal(request.threadId, "thread-1");
  assert.equal(request.objective, "交付一个可检查的结果");
  assert.deepEqual(request.criteria, [
    { id: "c1", text: "测试全部通过" },
    { id: "c2", text: "无未处理 TODO" },
  ]);
  assert.equal(request.limits.costMicros, 0, "无预算开单不得隐含金额");
  for (const value of [
    request.limits.maxNodes,
    request.limits.maxDepth,
    request.limits.parallelism,
    request.limits.maxAttempts,
    request.limits.maxIdleTurns,
  ]) {
    assert.equal(Number.isSafeInteger(value), true);
    assert.ok(value >= 1);
  }
  assert.equal(request.deadlineMs, 1_000_000 + 30 * 60_000);
  assert.deepEqual(request.policy, {
    allowedPrefabIds: ["builtin:engineer", "builtin:inspector"],
    allowCreation: true,
    allowDelegation: false,
    humanFinalReview: true,
  });

  // 目标、标准、会话或授权能力缺失时仍拒绝，避免无内容开单。
  assert.equal(
    buildGovernanceStartRequest({
      threadId: "thread-1",
      objective: "目标",
      criteriaText: "标准",
      mode: "bounded",
      allowedPrefabsText: "",
      allowCreation: true,
      allowDelegation: true,
      humanFinalReview: true,
    }),
    null,
  );
});

test("无预算开单：旧协议显式覆盖 limits 时保留金额与结构上限", () => {
  const limits = governanceStartLimits({ costMicros: 1_500_000, maxNodes: 4 });
  assert.equal(limits.costMicros, 1_500_000);
  assert.equal(limits.maxNodes, 4);
  assert.equal(limits.maxDepth, GOVERNANCE_OPEN_LIMITS.maxDepth);
});

test("无余额视图：缺少 balances 的视图过滤/合并/投影仍正常", () => {
  const view = makeView({
    orders: [makeOrder("o1"), makeOrder("o2", { status: "accepted" })],
  });
  assert.deepEqual(governanceBalances(view), []);
  assert.deepEqual(governanceBalances(null), []);

  const filtered = applyGovernanceFilter(view, createGovernanceFilter());
  assert.equal(filtered.orders.length, 2);
  assert.deepEqual(filtered.balances, []);

  const missingBalances = { ...view, balances: undefined } as unknown as Governance.View;
  assert.doesNotThrow(() => applyGovernanceFilter(missingBalances, createGovernanceFilter()));
  const merged = mergeGovernancePages(view, missingBalances);
  assert.deepEqual(merged.balances, []);

  const workspace = projectGovernanceWorkspace(missingBalances, createGovernanceFilter(), "en-US");
  assert.equal(workspace.orders.length, 2);
  assert.equal(workspace.hasBudgetLedger, false);
  assert.equal(workspace.totalAvailableMicros, 0);
  assert.equal(workspace.orders[0]?.balance, undefined);

  // 进度投影（目标 / 步骤）不读取预算账本。
  const progressView = makeView({
    orders: [makeOrder("o1")],
    goalsByOrder: { o1: [{ id: "g1", title: "完成目标", status: "active" }] },
    stepsByOrder: {
      o1: [
        {
          id: "s1",
          goalId: "g1",
          needs: [],
          expected: "提交可检查的结果",
          assignee: {
            ...DOMAIN,
            chamberPath: [],
            nodeUid: "n_worker",
            kind: "worker",
            incarnation: "inc-w1",
          },
          status: "running",
        },
      ],
    },
  });
  const progress = projectGovernanceWorkspace(progressView);
  assert.equal(progress.hasBudgetLedger, false);
  assert.equal(progress.orders[0]?.goalTotal, 1);
  assert.equal(progress.orders[0]?.steps.length, 1);
});

test("无账本：借款/追加入口隐藏，求助与权限申请保留", () => {
  const noLedger = makeView({ orders: [makeOrder("o1")], policies: { o1: POLICY } });
  assert.equal(hasGovernanceBudgetLedger(noLedger), false);
  assert.equal(hasGovernanceBudgetLedger(noLedger, "o1"), false);
  assert.equal(hasGovernanceBudgetLedger(makeView(), "o1"), false);

  assert.deepEqual(governanceClientRequestKinds(false), ["support", "permission"]);
  assert.deepEqual(governanceClientRequestKinds(true), ["budget", "support", "permission"]);

  const withoutBudgetEntry = computeGovernanceActions({
    view: noLedger,
    orderId: "o1",
    budgetAvailable: false,
    requestDraft: { kind: "support", reason: "需要帮助", question: "能否放宽超时？" },
  });
  assert.equal(action(withoutBudgetEntry, "request.budget"), undefined);
  assert.equal(action(withoutBudgetEntry, "request.support")?.enabled, true);
  assert.equal(action(withoutBudgetEntry, "request.permission")?.enabled, false);

  // 旧协议（有账本）路径不因去预算化而删除入口。
  const withLedger = makeView({
    orders: [makeOrder("o1")],
    policies: { o1: POLICY },
    balances: [{ orderId: "o1", authorized: 1_000_000, spent: 0, reserved: 0, available: 1_000_000 }],
  });
  assert.equal(hasGovernanceBudgetLedger(withLedger, "o1"), true);
  const legacyActions = computeGovernanceActions({
    view: withLedger,
    orderId: "o1",
    requestDraft: { kind: "budget", reason: "补一点额度", additionalMicros: 200_000 },
  });
  assert.equal(action(legacyActions, "request.budget")?.enabled, true);
});

test("无预算交付：验收与签收不受余额影响，权限策略保留", () => {
  const order = makeOrder("o1", { status: "awaiting_review", activeReportId: "report-o1" });
  const report = makeReport("o1");
  const view = makeView({
    orders: [order],
    pending: [{ orderId: "o1", report }],
    policies: { o1: POLICY },
  });
  const reviewTarget = {
    orderId: "o1",
    attempt: 1,
    reportId: report.id,
    reportSeq: report.seq,
    expectedRevision: order.revision,
  };

  const accept = computeGovernanceActions({ view, orderId: "o1", reviewTarget });
  assert.equal(action(accept, "review.accept")?.enabled, true, "无余额仍可验收签收");

  const rework = computeGovernanceActions({
    view,
    orderId: "o1",
    reviewTarget,
    decision: { kind: "rework", reason: "补证据", criterionIds: ["c1"] },
  });
  assert.equal(action(rework, "review.supplement")?.enabled, true);
  assert.equal(action(rework, "review.rework")?.enabled, true);

  // humanFinalReview=false 且未接管时仍禁止人工验收（权限策略独立于预算）。
  const noHumanFinal = makeView({
    ...view,
    policies: { o1: { ...POLICY, humanFinalReview: false } },
  });
  const denied = computeGovernanceActions({ view: noHumanFinal, orderId: "o1", reviewTarget });
  assert.equal(action(denied, "review.accept")?.enabled, false);
  assert.match(action(denied, "review.accept")?.reason ?? "", /人工终审/);
});

test("DemoDaemon：无 limits / 零金额开单不创建预算账本", () => {
  const demo = makeDemo();
  demo.seed();

  const noLimits = demo.handleRpc("governance.start", startPayload({ idempotencyKey: "k-no-limits" })) as {
    orderId: string;
  };
  const noLimitsView = demo.handleRpc("governance.view", {
    rootGraphId: "graph-a",
    branchId: "main",
    orderId: noLimits.orderId,
  }) as Governance.View;
  assert.equal(noLimitsView.orders.length, 1);
  assert.equal(noLimitsView.orders[0]?.limits.costMicros, 0);
  assert.deepEqual(noLimitsView.balances, []);

  const zeroCost = demo.handleRpc(
    "governance.start",
    startPayload({
      idempotencyKey: "k-zero-cost",
      limits: {
        costMicros: 0,
        maxNodes: 8,
        maxDepth: 4,
        parallelism: 2,
        maxAttempts: 3,
        maxIdleTurns: 4,
      },
    }),
  ) as { orderId: string };
  const zeroView = demo.handleRpc("governance.view", {
    rootGraphId: "graph-a",
    branchId: "main",
    orderId: zeroCost.orderId,
  }) as Governance.View;
  assert.deepEqual(zeroView.balances, []);

  const workspace = projectGovernanceWorkspace(
    demo.handleRpc("governance.view", {
      rootGraphId: "graph-a",
      branchId: "main",
    }) as Governance.View,
  );
  assert.equal(workspace.hasBudgetLedger, true, "Demo 种子订单仍保留旧协议账本演示");
  assert.ok(
    workspace.orders.some((card) => !card.balance),
    "Demo 必须同时覆盖无账本订单",
  );

  const unbudgetedDemo = makeDemo(["graph-a", "graph-b"]);
  unbudgetedDemo.seed();
  const unbudgetedView = unbudgetedDemo.handleRpc("governance.view", {
    rootGraphId: "graph-b",
    branchId: "main",
  }) as Governance.View;
  assert.ok(unbudgetedView.orders.length > 0);
  assert.deepEqual(unbudgetedView.balances, []);
  assert.equal(projectGovernanceWorkspace(unbudgetedView).hasBudgetLedger, false);
});

test("组件静态断言：表单无金额/上限输入，预算与借款入口按账本条件渲染", () => {
  const panel = readGovernanceUnitSources();
  assert.doesNotMatch(panel, /startCostUsd|startMaxNodes|startMaxDepth|startParallelism|startMaxAttempts|startMaxIdleTurns/);
  assert.doesNotMatch(panel, /预算（美元）|Budget \(USD\)|预算与硬上限|Budget & Hard Limits/);
  assert.match(panel, /buildGovernanceStartRequest\(/);
  assert.match(panel, /budgetProtocolAvailable/);
  assert.match(panel, /workspace\?\.hasBudgetLedger/);
  assert.match(panel, /requestKinds=\{availableRequestKinds\}/);
  assert.match(panel, /requestKinds\.includes\("budget"\)/);
  assert.match(panel, /预算（旧协议，可选）|Budget \(legacy, optional\)/);

  const viewLib = readGovernanceUnitSources();
  assert.match(viewLib, /export function governanceBalances/);
  assert.match(viewLib, /export function hasGovernanceBudgetLedger/);
  assert.match(viewLib, /export const GOVERNANCE_OPEN_LIMITS/);
  assert.match(viewLib, /costMicros: 0/);
});
