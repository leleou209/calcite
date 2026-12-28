/**
 * D-A-upgraded 回归：
 * - 复核者（reviewer）子单并行 runStep 的真实成本超过有界预留时，受管运行不得停在
 *   无人唤醒的 budget_exceeded waiting 态，也不得阻塞其他效果对账；运行结束后按实际成本
 *   补充结算/释放预留，子单可验收并最终交付根报告。
 * - 启动被依赖拒绝时，旧预算路径的 runStep 预留必须在 3 次失败回执后释放，步骤退回 ready。
 * - 停止/取消子树时预留必须释放，不留下永久占用的 reservation。
 * - 停滞检测：running 但无 execution/无对应活动 run、或仅剩预留的假活动态，
 *   在 orgStallMs 无进展后必须触发 org-stall。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import type { Governance as G, GraphTopologyDef, NodeRequestV2 } from "@calcite/contract";
import { Judge, activeRun } from "../fixtures/org-stall-judge.ts";

const criteria: G.Order["criteria"] = [{ id: "proof", text: "可复核证据" }];

function reviewerGraph(id: string): GraphTopologyDef {
  return {
    schemaVersion: 2, id, name: id, version: 1, profileTags: [], maxLoopCount: 3,
    blackboard: {}, edges: {}, nodes: {
      R: { uid: "R", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active",
        execMode: "active", overrides: { authority: { role: "commander", commanderId: "R", level: 1 } } },
      w1: { uid: "w1", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active",
        execMode: "active", overrides: { label: "w1", authority: { role: "worker", ownerCommanderId: "R" },
          tools: [], toolMode: "none", snapshotBeforeRun: false } },
      w2: { uid: "w2", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active",
        execMode: "active", overrides: { label: "w2", authority: { role: "worker", ownerCommanderId: "R" },
          tools: [], toolMode: "none", snapshotBeforeRun: false } },
    },
  };
}

function dependencyRejectGraph(id: string): GraphTopologyDef {
  return {
    schemaVersion: 2, id, name: id, version: 1, profileTags: [], maxLoopCount: 3, blackboard: {},
    edges: {
      // 工作节点 workerA 的上游是上级指挥官 hub：受管只读授权集只含 workerA，启动会被拒绝。
      e_hub_worker: { id: "e_hub_worker", from: "hub", to: "workerA", kind: "required", enabled: true },
    },
    nodes: {
      A: { uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active",
        execMode: "active", overrides: { authority: { role: "commander", commanderId: "A", level: 1 } } },
      hub: { uid: "hub", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active",
        execMode: "active", overrides: { authority: { role: "commander", commanderId: "H",
          level: 2, parentCommanderId: "A" } } },
      workerA: { uid: "workerA", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active",
        execMode: "active", overrides: { label: "workerA",
          authority: { role: "worker", ownerCommanderId: "A" }, tools: [], toolMode: "none",
          snapshotBeforeRun: false } },
      workerH: { uid: "workerH", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active",
        execMode: "active", overrides: { label: "workerH",
          authority: { role: "worker", ownerCommanderId: "H" }, tools: [], toolMode: "none",
          snapshotBeforeRun: false } },
    },
  };
}

test("reviewer 并行 runStep 超预留不进入预算等待死锁：结算超支、释放预留并交付根报告", { timeout: 30_000 }, async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-reviewer-runstep-"));
  const domain = { rootGraphId: "reviewer", branchId: "main" };
  new GraphPackageStore(ws).commitVersion(reviewerGraph("reviewer"), { timestamp: 1 });
  const calls: string[] = [];
  const daemon = await createCalciteDaemon({
    workspaceDir: ws, agentDir: join(ws, "agent"), port: 0, modelService: null, governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(_req: NodeRequestV2) {
            calls.push(node.uid);
            // 实际成本 0.05 USD 超过单次有界预留（35,000 micros），用于复现 D 的真实超支场景。
            return {
              content: `evidence ${node.uid} source`,
              cost: {
                inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0,
                estimatedUsd: 0.05, durationMs: 5, model: "fake-executor",
              },
            };
          },
          refresh() {}, async reset() {}, dispose() {},
        };
      },
    },
  });
  const team = await daemon.teams.forDomain(domain);
  const rootLimits: G.Limits = {
    costMicros: 200_000, maxNodes: 8, maxDepth: 3, parallelism: 2,
    maxAttempts: 3, maxIdleTurns: 6,
  };
  const policy: G.Policy = {
    revision: 1, allowedPrefabIds: ["builtin:reader", "builtin:commander"],
    allowCreation: false, allowDelegation: true, humanFinalReview: true,
  };
  let serial = 0;
  try {
    const started = team.start("thread-review", {
      objective: "复核前端与后端检查结论", criteria, limits: rootLimits,
      deadlineMs: Date.now() + 120_000, mode: "bounded", policy, idempotencyKey: "review-root",
    });
    const rootId = started.orderId;
    let childOrderId = "";
    let childReportId = "";
    let sawRunningExecution = false;
    let sawReservation = false;
    for (let turn = 0; turn < 250; turn++) {
      const count = await team.dispatch(async ({ ctx, port, state, members, children, reports, artifacts }) => {
        const call = { ...ctx, actionId: `reviewer-${++serial}` };
        if (ctx.actor.kind === "assistant") {
          if (!state.steps.length) {
            const reviewer = members.find(member => member.commanderId === "R");
            assert.ok(reviewer, "助手根必须能看到直属复核指挥官 R");
            await port.updatePlan(call, {
              goals: [{ id: "g", title: "复核" }],
              steps: [{ id: "s-review", goalId: "g", needs: [], expected: "复核证据",
                assigneeRef: reviewer.memberRef }],
            });
            return;
          }
          const ready = state.steps.find(step => step.status === "ready");
          if (ready) {
            await port.issueOrder(call, ready.id, "两路并行复核", criteria, {
              ...rootLimits, costMicros: 100_000, maxDepth: 2, maxNodes: 6, parallelism: 2,
            });
            for (const write of team.snapshot().orders.values()) {
              if (write.order.parent?.orderId === rootId) childOrderId = write.order.id;
            }
            return;
          }
          const pendingChild = children.find(child => child.status === "awaiting_review");
          if (pendingChild) {
            childOrderId = pendingChild.id;
            const report = reports.find(item => item.id === pendingChild.activeReportId)!;
            childReportId = report.id;
            await port.review(call, {
              orderId: pendingChild.id, attempt: report.attempt, reportId: report.id,
              reportSeq: report.seq, expectedRevision: pendingChild.revision,
            }, { kind: "accept" });
            return;
          }
          const accepted = state.steps.find(step => step.status === "accepted" &&
            step.execution?.kind === "child");
          if (accepted && !state.order.activeReportId) {
            assert.ok(childReportId, "根报告必须引用已验收子报告");
            await port.report(call, {
              final: true, summary: "复核汇总已交付",
              proofs: [{ criterionId: "proof", ref: childReportId }],
            });
          }
          return;
        }
        if (ctx.actor.kind === "commander") {
          assert.equal(ctx.actor.nodeUid, "R");
          const ref = (uid: string) => members.find(m => m.key.nodeUid === uid)!.memberRef;
          if (!state.steps.length) {
            await port.updatePlan(call, {
              goals: [{ id: "g", title: "并行复核" }],
              steps: [
                { id: "s1", goalId: "g", needs: [], expected: "evidence w1", assigneeRef: ref("w1") },
                { id: "s2", goalId: "g", needs: [], expected: "evidence w2", assigneeRef: ref("w2") },
              ],
            });
            return;
          }
          for (const step of state.steps) {
            if (step.status === "running" && step.execution?.kind === "run") sawRunningExecution = true;
          }
          const balance = team.snapshot().ledger.accounts.get(ctx.orderId);
          if ((balance?.reserved ?? 0) > 0) sawReservation = true;
          const ready = state.steps.find(step => step.status === "ready");
          if (ready) {
            const uid = "nodeUid" in ready.assignee ? ready.assignee.nodeUid : "";
            await port.runStep(call, ready.id, {
              mode: "run_single_node", memberRef: ref(uid),
            });
            return;
          }
          const review = state.steps.find(step => step.status === "review" &&
            step.execution?.kind === "run");
          const reviewExecution = review?.execution;
          if (review && reviewExecution?.kind === "run") {
            assert.ok(artifacts.find(item => item.runId === reviewExecution.runId),
              "reviewStep 前必须能看到真实运行产物");
            await port.reviewStep(call, review.id, reviewExecution.runId, { kind: "accept" });
            return;
          }
          if (state.steps.length === 2 && state.steps.every(step => step.status === "accepted") &&
              !state.order.activeReportId) {
            const proofs = state.steps.map(step => ({
              criterionId: "proof",
              ref: step.execution?.kind === "run" ? step.execution.runId : "",
            }));
            assert.ok(proofs.every(proof => proof.ref));
            await port.report(call, { final: true, summary: "两路复核均完成", proofs });
          }
          return;
        }
        throw new Error("unexpected actor");
      });
      const snapshot = team.snapshot();
      const root = snapshot.orders.get(rootId)!.order;
      if (root.status === "awaiting_review") break;
      assert.ok(turn < 249, "reviewer 场景必须在有限回合内完成");
      if (!count) await delay(20);
    }

    const snapshot = team.snapshot();
    const root = snapshot.orders.get(rootId)!;
    assert.equal(root.order.status, "awaiting_review", "根报告必须进入待用户签收");
    assert.ok(childOrderId, "必须创建复核子单");
    const child = snapshot.orders.get(childOrderId)!;
    assert.equal(child.order.status, "accepted", "子报告必须被上级验收");
    assert.equal(child.steps.length, 2);
    assert.ok(child.steps.every(step => step.status === "accepted" &&
      step.execution?.kind === "run"), "两路步骤都必须绑定真实运行并被验收");
    assert.equal(sawRunningExecution, true, "运行开始后步骤必须立刻带 execution 而不是 running 无 execution");
    assert.equal(sawReservation, true, "旧预算路径必须真实产生过预留");
    assert.deepEqual(calls.sort(), ["w1", "w2"], "两个工作节点都必须真实执行一次");

    const effects = [...snapshot.effects.values()].filter(effect => effect.kind === "run");
    assert.equal(effects.length, 2);
    for (const effect of effects) {
      const result = snapshot.results.get(effect.effectId);
      assert.equal(result?.state, "committed", "超预留运行应按实际成本结算并提交结果");
    }
    const rootBalance = snapshot.ledger.accounts.get(rootId)!;
    const childBalance = snapshot.ledger.accounts.get(childOrderId)!;
    assert.equal(rootBalance.reserved, 0, "子单验收后父委派预留必须结清");
    assert.equal(childBalance.reserved, 0, "子单运行结算后不得残留预留");
    assert.equal(childBalance.spent, 100_000, "两路实际成本合计应结算入子单");
    assert.equal(rootBalance.spent, 100_000, "子单支出应结算到父单");
    assert.equal(rootBalance.authorized, rootBalance.spent + rootBalance.reserved + rootBalance.available);
    assert.equal(childBalance.authorized, childBalance.spent + childBalance.reserved + childBalance.available);
    assert.equal([...snapshot.ledger.reservations.values()].reduce((sum, hold) => sum + hold.remaining, 0), 0,
      "所有运行/委派预留都必须释放或结清");
    for (let i = 0; i < 100 && daemon.controller.hasActiveRuns(); i++) await delay(10);
    assert.equal(daemon.controller.hasActiveRuns(), false, "不得留下等待/卡死的活动运行");

    const report = snapshot.reports.get(root.order.activeReportId!)!;
    assert.equal(report.final, true);
    team.userReview("user-1", {
      orderId: rootId,
      expectedRevision: root.order.revision,
      idempotencyKey: "review-root-accept",
      target: {
        orderId: rootId, attempt: report.attempt, reportId: report.id,
        reportSeq: report.seq, expectedRevision: root.order.revision,
      },
      decision: { kind: "accept" },
    });
    assert.equal(team.snapshot().orders.get(rootId)?.order.status, "accepted",
      "用户签收根报告后任务必须完成");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("启动被依赖拒绝时旧预算预留必须释放，步骤回 ready 并保留系统失败消息", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-start-fail-budget-"));
  const domain = { rootGraphId: "start-fail-budget", branchId: "main" };
  new GraphPackageStore(ws).commitVersion(dependencyRejectGraph(domain.rootGraphId), { timestamp: 1 });
  const calls: string[] = [];
  const daemon = await createCalciteDaemon({
    workspaceDir: ws, agentDir: join(ws, "agent"), port: 0, modelService: null, governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute() {
            calls.push(node.uid);
            return { content: "should-not-run" };
          },
          refresh() {}, async reset() {}, dispose() {},
        };
      },
    },
  });
  const team = await daemon.teams.forDomain(domain);
  const limits: G.Limits = {
    costMicros: 100_000, maxNodes: 8, maxDepth: 3, parallelism: 2,
    maxAttempts: 3, maxIdleTurns: 4,
  };
  const deadline = Date.now() + 120_000;
  const actionId = "start-fail-budget-action";
  try {
    team.issue("failOrder", "fixture", "A", "上游指挥官依赖验证", criteria, limits, deadline);
    let receiptOk = false;
    let reservedAtRunStep = 0;
    for (let turn = 0; turn < 30; turn++) {
      await team.dispatch(async ({ ctx, port, state, members, messages }) => {
        const tool = { ...ctx, actionId: `start-fail-turn-${turn}` };
        const ref = (uid: string) => members.find(m => m.key.nodeUid === uid)!.memberRef;
        const s1 = state.steps.find(step => step.id === "s1");
        const plan = () => ({
          goals: [{ id: "g", title: "verify" }],
          steps: [{ id: "s1", goalId: "g", needs: [], expected: "evidence",
            assigneeRef: ref("workerA") }],
        });
        if (!state.steps.length) {
          await port.updatePlan(tool, plan());
          return;
        }
        if (s1?.status === "ready" && !s1.execution && !receiptOk) {
          await port.runStep({ ...tool, actionId }, "s1",
            { mode: "run_to_node", memberRef: ref("workerA") });
          reservedAtRunStep = team.snapshot().ledger.accounts.get("failOrder")?.reserved ?? 0;
          receiptOk = true;
          return;
        }
        if (receiptOk && messages.length > 0) {
          await port.updatePlan({ ...tool, actionId: `start-fail-ack-${turn}` }, plan());
        }
      });
      const state = team.snapshot();
      if (state.results.has(actionId)) break;
      await delay(5);
    }
    assert.equal(receiptOk, true);
    assert.ok(reservedAtRunStep > 0, "旧预算路径 runStep 必须先在订单上预留");
    const final = team.snapshot();
    const result = final.results.get(actionId);
    assert.equal(result?.state, "failed");
    if (result?.state === "failed") {
      assert.match(result.reason, /受管运行启动连续 3 次失败/);
      assert.match(result.reason, /不在本次直辖授权内/);
    }
    const step = final.orders.get("failOrder")!.steps.find(item => item.id === "s1")!;
    assert.equal(step.status, "ready", "启动失败后步骤必须回到 ready");
    assert.equal(step.execution, undefined, "没有产生 run 时 execution 必须为空");
    const balance = final.ledger.accounts.get("failOrder")!;
    assert.equal(balance.reserved, 0, "启动失败必须释放旧预算预留");
    assert.equal(balance.available, balance.authorized, "释放后可用额必须恢复");
    assert.equal(balance.spent, 0);
    assert.equal([...final.ledger.reservations.values()].reduce((sum, hold) => sum + hold.remaining, 0), 0,
      "不得残留任何预留");
    const notices = [...final.messages.values()].filter(message =>
      message.orderId === "failOrder" &&
      (message.payload as { kind?: string; error?: string }).kind === "run");
    assert.ok(notices.length >= 1, "失败回执必须发系统消息");
    assert.match((notices.at(-1)!.payload as { error?: string }).error ?? "", /不在本次直辖授权内/);
    assert.deepEqual(calls, [], "被拒绝的启动不得调用执行器");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("停止/取消在飞 runStep 订单必须释放预留，不留下永久占用", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-stop-reservation-"));
  const domain = { rootGraphId: "stop-reserve", branchId: "main" };
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: domain.rootGraphId, name: "stop-reserve", version: 1,
    profileTags: [], maxLoopCount: 3, blackboard: {}, edges: {}, nodes: {
      A: { uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active",
        execMode: "active", overrides: { authority: { role: "commander", commanderId: "A", level: 1 } } },
      workerA: { uid: "workerA", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active",
        execMode: "active", overrides: { label: "workerA",
          authority: { role: "worker", ownerCommanderId: "A" }, tools: [], toolMode: "none",
          snapshotBeforeRun: false } },
    },
  };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
  let releaseRun: (() => void) | undefined;
  let markStarted: (() => void) | undefined;
  const runStarted = new Promise<void>((resolve) => { markStarted = resolve; });
  const daemon = await createCalciteDaemon({
    workspaceDir: ws, agentDir: join(ws, "agent"), port: 0, modelService: null, governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute() {
            markStarted?.();
            await new Promise<void>((resolve) => { releaseRun = resolve; });
            return { content: "late evidence" };
          },
          refresh() {}, async reset() {}, dispose() {},
        };
      },
    },
  });
  const team = await daemon.teams.forDomain(domain);
  const limits: G.Limits = {
    costMicros: 100_000, maxNodes: 8, maxDepth: 3, parallelism: 2,
    maxAttempts: 3, maxIdleTurns: 4,
  };
  try {
    team.issue("stopOrder", "fixture", "A", "取消预留验证", criteria, limits, Date.now() + 120_000);
    let serial = 0;
    await team.dispatch(async ({ ctx, port, state, members }) => {
      if (ctx.actor.kind !== "commander") return;
      const ref = members.find(member => member.key.nodeUid === "workerA")!.memberRef;
      await port.updatePlan({ ...ctx, actionId: `stop-${++serial}` }, {
        goals: [{ id: "g", title: "run" }],
        steps: [{ id: "s1", goalId: "g", needs: [], expected: "evidence",
          assigneeRef: ref }],
      });
    });
    await team.dispatch(async ({ ctx, port, state, members }) => {
      if (ctx.actor.kind !== "commander") return;
      const ref = members.find(member => member.key.nodeUid === "workerA")!.memberRef;
      await port.runStep({ ...ctx, actionId: "stop-run" }, "s1",
        { mode: "run_single_node", memberRef: ref });
    });
    assert.ok(team.snapshot().ledger.accounts.get("stopOrder")!.reserved > 0,
      "runStep 后必须存在旧预算预留");
    // 下一次 dispatch 会启动运行；运行保持阻塞，但步骤已有 execution。
    await team.dispatch(async () => {});
    await runStarted;
    const beforeStop = team.snapshot();
    assert.ok(beforeStop.ledger.accounts.get("stopOrder")!.reserved > 0,
      "运行中预留仍应保留");
    const step = beforeStop.orders.get("stopOrder")!.steps.find(item => item.id === "s1")!;
    assert.equal(step.status, "running");
    assert.equal(step.execution?.kind, "run", "运行启动后步骤必须已绑定 execution");

    const current = beforeStop.orders.get("stopOrder")!.order;
    team.control("user-1", {
      orderId: "stopOrder", expectedRevision: current.revision,
      idempotencyKey: "stop-cancel", action: "stop", reason: "用户取消",
    });
    const after = team.snapshot();
    assert.equal(after.orders.get("stopOrder")!.order.status, "cancelled");
    const balance = after.ledger.accounts.get("stopOrder")!;
    assert.equal(balance.reserved, 0, "取消路径必须释放运行预留");
    assert.equal(balance.available, balance.authorized);
    assert.equal([...after.ledger.reservations.values()].reduce((sum, hold) => sum + hold.remaining, 0), 0,
      "取消后不得残留 reservation");
    releaseRun?.();
    for (let i = 0; i < 200 && daemon.controller.hasActiveRuns(); i++) await delay(10);
  } finally {
    releaseRun?.();
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("停滞触发：running 无 execution 或仅残留预留不再永久视为活动", () => {
  const baseOrders = [{
    id: "root", status: "running", attempt: 1, activeReportId: null, hold: null, revision: 1,
  }];
  const fakeView = {
    orders: baseOrders,
    stepsByOrder: { root: [{ id: "S1", status: "running" }] },
    members: [], pending: [], requests: [], orderBalances: [], graphRevision: 1,
  };
  const fakeRuns = [{ runId: "run-old", status: "completed", endedAt: 1, createdAt: 0 }];
  const judge = new Judge({ orgStallMs: 1800_000, startedAt: 0 });
  judge.observe({ view: fakeView, runs: fakeRuns, now: 1000 });
  const early = judge.evaluate(1000 + 60_000);
  assert.equal(early.orgStalled, false, "未到 30 分钟不得提前判停滞");
  const stalled = judge.evaluate(1000 + 1800_001);
  assert.equal(stalled.orgStalled, true, "running 无 execution 且无活动 run 超过 30 分钟必须判停滞");
  assert.equal(stalled.reason, "org-stall");
  assert.equal(stalled.activeRun, false, "弱假活动不能继续报告 activeRun");
  assert.equal(activeRun(fakeView, fakeRuns), true, "短启动窗口仍保留弱活动语义");

  // 仅有非根订单残留预留（失败/取消未释放的旧缺陷形态）也不得永久阻止停滞。
  const reservedOnly = {
    ...fakeView,
    orders: [
      baseOrders[0],
      { id: "child", parent: { orderId: "root", stepId: "S1" }, status: "running",
        attempt: 1, activeReportId: null, hold: null, revision: 1 },
    ],
    stepsByOrder: { root: [{ id: "S1", status: "running", execution: { kind: "child", orderId: "child" } }] },
    orderBalances: [{ orderId: "child", authorized: 100, spent: 0, reserved: 10, available: 90 }],
  };
  const reservedJudge = new Judge({ orgStallMs: 1800_000, startedAt: 0 });
  reservedJudge.observe({ view: reservedOnly, runs: [], now: 1000 });
  const reservedStalled = reservedJudge.evaluate(1000 + 1800_001);
  assert.equal(reservedStalled.orgStalled, true, "仅残留预留也必须能触发停滞");

  // 真正 running 且 execution 对应的运行仍在 running 时，不能误判停滞。
  const activeView = {
    ...fakeView,
    stepsByOrder: { root: [{ id: "S1", status: "running",
      execution: { kind: "run", runId: "run-live" } }] },
  };
  const activeJudge = new Judge({ orgStallMs: 1800_000, startedAt: 0 });
  activeJudge.observe({ view: activeView, runs: [{ runId: "run-live", status: "running" }], now: 1000 });
  const stillActive = activeJudge.evaluate(1000 + 1800_001);
  assert.equal(stillActive.orgStalled, false, "真实活动运行不得被误判停滞");
  assert.equal(stillActive.activeRun, true);
});
