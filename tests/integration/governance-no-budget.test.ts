/**
 * G23 默认路径：订单没有价格/limits、账户没有余额时，仍能从空单完成
 * 建计划 → 派发 → 真实工作运行 → 验收 → 报告 → 交付。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import { setTimeout as delay } from "node:timers/promises";
import type { Governance as G, GraphTopologyDef, NodeRequestV2 } from "@calcite/contract";

function seedGraph(ws: string): void {
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: "delivery", name: "delivery", version: 1, profileTags: [],
    maxLoopCount: 3, blackboard: {}, edges: {}, nodes: {},
  };
  graph.nodes.A = { uid: "A", primitive: "worker", prefabId: "builtin:commander",
    lifecycle: "active", execMode: "active",
    overrides: { authority: { role: "commander", commanderId: "A", level: 1 } } };
  graph.nodes.wA = { uid: "wA", primitive: "worker", prefabId: "builtin:reader",
    lifecycle: "active", execMode: "active",
    overrides: { label: "wA", authority: { role: "worker", ownerCommanderId: "A" },
      tools: [], toolMode: "none", snapshotBeforeRun: false } };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
}

test("无 limits、无余额：从空单建计划、跑工作、验收、报告并交付", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-no-budget-"));
  seedGraph(ws);
  const calls: string[] = [];
  const daemon = await createCalciteDaemon({
    workspaceDir: ws, agentDir: join(ws, "agent"), port: 0, modelService: null,
    governancePump: false, token: "no-budget-rpc",
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2) {
            calls.push(node.uid);
            return { content: "delivered evidence from " + node.uid + "\n" + req.input };
          },
          refresh() {}, async reset() {}, dispose() {},
        };
      },
    },
  });
  try {
    const domain = { rootGraphId: "delivery", branchId: "main" };
    const team = await daemon.teams.forDomain(domain);
    const criteria: G.Order["criteria"] = [{ id: "proof", text: "可复核的交付证据" }];
    const policy = {
      allowedPrefabIds: ["builtin:reader"], allowCreation: true,
      allowDelegation: true, humanFinalReview: false,
    };
    // 关键：不传 limits，账户也没有任何余额/拨款。
    const started = team.start("fixture", {
      objective: "从空单交付一份可复核结果",
      criteria,
      deadlineMs: Date.now() + 120_000,
      mode: "bounded",
      policy,
      idempotencyKey: "no-budget-root",
    });
    const rootId = started.orderId;
    const initial = team.snapshot().orders.get(rootId)!;
    assert.equal(initial.order.limits.costMicros, 0, "默认路径不授予成本额度");
    assert.equal(team.snapshot().ledger.accounts.size, 0, "默认路径不创建预算账户");
    assert.equal(team.snapshot().ledger.reservations.size, 0, "默认路径不产生预留");

    let serial = 0;
    const tool = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: `no-budget-${++serial}` });
    for (let turn = 0; turn < 200; turn++) {
      const count = await team.dispatch(async ({ ctx, port, state, members, children, reports, artifacts }) => {
        const call = tool(ctx);
        const ref = (uid: string) => members.find(m => m.key.nodeUid === uid)!.memberRef;
        const self = ctx.actor.kind === "assistant" ? "assistant"
          : ctx.actor.kind === "commander" ? ctx.actor.nodeUid : "";
        if (self === "assistant") {
          if (!state.steps.length) {
            await port.updatePlan(call, {
              goals: [{ id: "g", title: "交付" }],
              steps: [{ id: "s1", goalId: "g", needs: [], expected: "完成核验", assigneeRef: ref("A") }],
            });
            return;
          }
          const child = children.find(c => c.status === "awaiting_review");
          if (child) {
            const report = reports.find(r => r.id === child.activeReportId)!;
            await port.review(call, {
              orderId: child.id, attempt: report.attempt, reportId: report.id,
              reportSeq: report.seq, expectedRevision: child.revision,
            }, { kind: "accept" });
            return;
          }
          const ready = state.steps.find(s => s.status === "ready");
          if (ready) {
            // 子单也不要求预算：limits 可整体省略，结构上限从直属上级继承。
            await port.issueOrder(call, ready.id, "核验并交付", criteria,
              undefined as unknown as G.Limits);
            return;
          }
          const accepted = state.steps.find(s => s.status === "accepted" && s.execution?.kind === "child");
          const execution = accepted?.execution;
          if (execution?.kind === "child" && !state.order.activeReportId) {
            const childReport = reports.find(r => r.orderId === execution.orderId);
            assert.ok(childReport, "上级必须收到子报告");
            await port.report(call, {
              final: true, summary: "子任务已验收，交付子报告",
              proofs: [{ criterionId: "proof", ref: childReport!.id }],
            });
            return;
          }
          if (state.steps.some(s => s.status === "running")) {
            await port.wait(call, state.steps.filter(s => s.status === "running").map(s => s.id),
              Date.now() + 60_000);
          }
          return;
        }
        if (self === "A") {
          if (!state.steps.length) {
            await port.updatePlan(call, {
              goals: [{ id: "g", title: "核验" }],
              steps: [{ id: "w1", goalId: "g", needs: [], expected: "可复核的交付证据", assigneeRef: ref("wA") }],
            });
            return;
          }
          const ready = state.steps.find(s => s.status === "ready");
          if (ready) {
            await port.runStep(call, ready.id, { mode: "run_single_node", memberRef: ref("wA") });
            return;
          }
          const review = state.steps.find(s => s.status === "review");
          if (review?.execution?.kind === "run") {
            const evidence = artifacts.find(item => item.runId === (review.execution as { runId: string }).runId);
            assert.ok(evidence, "复核前必须能看到真实运行产物摘要");
            await port.reviewStep(call, review.id, (review.execution as { runId: string }).runId, { kind: "accept" });
            return;
          }
          const accepted = state.steps.find(s => s.status === "accepted" && s.execution?.kind === "run");
          if (accepted?.execution?.kind === "run" && !state.order.activeReportId) {
            await port.report(call, {
              final: true, summary: "工作已验收",
              proofs: [{ criterionId: "proof", ref: accepted.execution.runId }],
            });
            return;
          }
          return;
        }
        throw new Error("unexpected actor " + self);
      });
      const snapshot = team.snapshot();
      if (snapshot.orders.get(rootId)?.order.status === "awaiting_review") break;
      assert.ok(turn < 199, "交付回合数超过上限");
      await delay(count > 0 ? 0 : 20);
    }

    const snapshot = team.snapshot();
    const root = snapshot.orders.get(rootId)!;
    assert.equal(root.order.status, "awaiting_review", "根报告必须进入待用户签收");
    const report = snapshot.reports.get(root.order.activeReportId!)!;
    assert.equal(report.final, true);
    assert.ok(report.proofs.length >= 1);
    assert.deepEqual(calls, ["wA"], "真实工作节点必须执行过一次");
    assert.equal(snapshot.ledger.accounts.size, 0, "交付过程不得因缺余额创建账户");
    assert.equal(snapshot.ledger.reservations.size, 0, "交付过程不得产生预算预留");
    const view = team.view({ orderId: rootId });
    assert.equal(view.orderBalances?.length ?? 0, 0);

    // 用户签收根报告即完成交付。
    team.userReview("user-1", {
      orderId: rootId,
      expectedRevision: root.order.revision,
      idempotencyKey: "no-budget-accept",
      target: {
        orderId: rootId, attempt: report.attempt, reportId: report.id,
        reportSeq: report.seq, expectedRevision: root.order.revision,
      },
      decision: { kind: "accept" },
    });
    assert.equal(team.snapshot().orders.get(rootId)?.order.status, "accepted");

    // 同一路径也必须能从 RPC 省略 limits：传输层与适配层都不再强制预算对象。
    const base = `http://127.0.0.1:${daemon.address.port}`;
    const rpc = async (method: string, params: unknown) => {
      const response = await fetch(`${base}/rpc`, {
        method: "POST",
        headers: { Connection: "close", "Content-Type": "application/json", Authorization: "Bearer no-budget-rpc" },
        body: JSON.stringify({ id: 1, method, params }),
      });
      return { status: response.status, body: await response.json() as any };
    };
    const thread = await rpc("assistant.create_thread", { graphId: "delivery", title: "no-budget-rpc" });
    assert.equal(thread.status, 200, JSON.stringify(thread.body));
    const threadId = thread.body.result.threadId as string;
    const startedViaRpc = await rpc("governance.start", {
      rootGraphId: "delivery", branchId: "main", threadId,
      objective: "RPC 无预算开单", criteria,
      deadlineMs: Date.now() + 120_000, mode: "bounded", policy,
      idempotencyKey: "no-budget-rpc-start",
    });
    assert.equal(startedViaRpc.status, 200, JSON.stringify(startedViaRpc.body));
    const rpcOrderId = startedViaRpc.body.result.orderId as string;
    const rpcOrder = team.snapshot().orders.get(rpcOrderId)!;
    assert.equal(rpcOrder.order.limits.costMicros, 0);
    assert.equal(team.snapshot().ledger.accounts.has(rpcOrderId), false);

    // 部分 limits 也可省略其余字段：成本仍为 0，结构上限按默认值补齐。
    // 使用新会话线程（禁止同一 thread 静默并行第二个根任务）。
    const partialThread = await rpc("assistant.create_thread", { graphId: "delivery", title: "no-budget-rpc-partial" });
    assert.equal(partialThread.status, 200, JSON.stringify(partialThread.body));
    const partialThreadId = partialThread.body.result.threadId as string;
    const partial = await rpc("governance.start", {
      rootGraphId: "delivery", branchId: "main", threadId: partialThreadId,
      objective: "RPC 部分 limits 开单", criteria,
      limits: { maxNodes: 3 },
      deadlineMs: Date.now() + 120_000, mode: "bounded", policy,
      idempotencyKey: "no-budget-rpc-partial",
    });
    assert.equal(partial.status, 200, JSON.stringify(partial.body));
    const partialOrder = team.snapshot().orders.get(partial.body.result.orderId as string)!;
    assert.equal(partialOrder.order.limits.maxNodes, 3);
    assert.equal(partialOrder.order.limits.costMicros, 0);
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});
