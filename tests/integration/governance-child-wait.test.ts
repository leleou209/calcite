import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import type { TeamTurn } from "../../apps/daemon/src/governance/host.ts";
import { nextWakeAt, type Governance as G, type GraphTopologyDef, type NodeRequestV2 } from "@calcite/contract";

const domain = { rootGraphId: "child-wait", branchId: "main" };

function seedGraph(ws: string): void {
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: domain.rootGraphId, name: "child-wait", version: 1, profileTags: [],
    maxLoopCount: 3, blackboard: {}, edges: {}, nodes: {},
  };
  for (const id of ["A", "B"]) {
    graph.nodes[id] = {
      uid: id, primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
      overrides: { authority: { role: "commander", commanderId: id, level: 1 } },
    };
    graph.nodes["w" + id] = {
      uid: "w" + id, primitive: "worker", prefabId: "builtin:reader", lifecycle: "active", execMode: "active",
      overrides: { label: "w" + id, authority: { role: "worker", ownerCommanderId: id }, tools: [],
        toolMode: "none", snapshotBeforeRun: false },
    };
  }
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
}

const policy: Omit<G.Policy, "revision"> = {
  allowedPrefabIds: ["builtin:commander", "builtin:reader"],
  allowCreation: true, allowDelegation: true, humanFinalReview: false,
};
const criteria = [{ id: "proof", text: "evidence" }];
const limits: G.Limits = {
  costMicros: 100_000, maxDepth: 3, maxNodes: 8, parallelism: 2, maxAttempts: 2, maxIdleTurns: 50,
};

test("等子单期间根助手不领取；子报告/决定消息到达后只唤醒一次，处理完回到静默等待", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-child-wait-"));
  const start = () => createCalciteDaemon({
    workspaceDir: ws, agentDir: join(ws, "agent"), port: 0, modelService: null, governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(_req: NodeRequestV2) { return { content: "evidence " + node.uid }; },
          refresh() {}, async reset() {}, dispose() {},
        };
      },
    },
  });
  seedGraph(ws);
  const daemon = await start();
  try {
    const team = await daemon.teams.forDomain(domain);
    const deadline = Date.now() + 120_000;
    const { orderId: rootId } = team.start("fixture", {
      objective: "等待子单", criteria, limits, deadlineMs: deadline, mode: "bounded",
      policy, idempotencyKey: "child-wait-root",
    });
    let plans = 0;
    let delegations = 0;
    let answers = 0;
    const childPlans = new Map<string, G.PlanInput>();
    const rootTurn = async ({ ctx, port, state, members, requests }: TeamTurn) => {
      const ref = (uid: string) => members.find((member) => member.key.nodeUid === uid)!.memberRef;
      if (ctx.actor.kind === "commander") {
        // 子指挥官先消费任务单消息并建立最小计划；上级答复消息也用同计划重写确认。
        const plan = childPlans.get(ctx.actor.nodeUid) ?? {
          goals: [{ id: "g", title: "wait" }],
          steps: [{ id: "work", goalId: "g", needs: [], expected: "证据",
            assigneeRef: ref("w" + ctx.actor.nodeUid) }],
        };
        if (!state.steps.length) childPlans.set(ctx.actor.nodeUid, plan);
        await port.updatePlan({ ...ctx, actionId: "child-plan-" + ctx.lease }, plan);
        return;
      }
      if (ctx.actor.kind !== "assistant") return;
      if (!state.steps.length) {
        plans++;
        await port.updatePlan({ ...ctx, actionId: "plan-" + plans }, {
          goals: [{ id: "g", title: "wait" }],
          steps: [
            { id: "S1", goalId: "g", needs: [], expected: "A 的检查", assigneeRef: ref("A") },
            { id: "S2", goalId: "g", needs: [], expected: "B 的检查", assigneeRef: ref("B") },
          ],
        });
        return;
      }
      const ready = state.steps.find((step) => step.status === "ready");
      if (ready) {
        delegations++;
        await port.issueOrder({ ...ctx, actionId: "delegate-" + ready.id }, ready.id,
          "子任务 " + ready.id, criteria, { ...limits, costMicros: 10_000, maxDepth: 2 });
        return;
      }
      const pending = requests.find((request) => request.state === "pending" && request.recipient !== "user");
      if (pending) {
        answers++;
        await port.resolveRequest({ ...ctx, actionId: "answer-" + pending.id }, {
          requestId: pending.id,
          expectedRequestRevision: pending.revision,
          digest: pending.digest,
          outcome: "answer",
          reason: "按只读口径继续，产出后提交报告",
        });
      }
    };

    // 两个委派各占一回合（一次治理回合只提交一个写入）。
    for (let i = 0; i < 12 && delegations < 2; i++) await team.dispatch(rootTurn);
    assert.equal(delegations, 2, "两个步骤都必须成功委派");

    let state = team.snapshot();
    let root = state.orders.get(rootId)!.order;
    let rootWrite = state.orders.get(rootId)!;
    assert.equal(root.hold, "waiting", "所有步骤都在等子单时应进入可唤醒等待");
    assert.deepEqual([...rootWrite.wait!.stepIds].sort(), ["S1", "S2"]);
    assert.equal(rootWrite.wait!.untilMs, undefined, "纯等子单不把业务截止时间复制进 wait.untilMs");
    assert.equal(nextWakeAt(root, rootWrite.wait?.untilMs), deadline, "调度计算最近唤醒时刻必须动态叠加订单截止时间");
    assert.equal(rootWrite.idleTurns ?? 0, 0, "等待子单不得消耗 idleTurns");
    assert.ok(![...state.requests.values()].some((request) => request.orderId === rootId),
      "等待子单不得生成 support/预算追加申请");
    const rootInbox = (snapshot: ReturnType<typeof team.snapshot>): string[] =>
      [...snapshot.messages.entries()]
        .filter(([id, mail]) => !snapshot.consumed.has(id) && mail.to.kind === "assistant")
        .map(([id]) => id);
    assert.equal(rootInbox(state).length, 0, "等待事务必须消费根助手已处理的消息");

    // 等子单期间即使有外部 wake，也不得领取根助手。
    let assistantClaims = 0;
    for (let i = 0; i < 4; i++) {
      await team.dispatch(async (turn) => {
        if (turn.ctx.actor.kind === "assistant") assistantClaims++;
        else await rootTurn(turn);
      }, 1, { wake: true });
    }
    assert.equal(assistantClaims, 0, "等子单期间根助手领取次数必须为 0");

    // 子指挥官上送一条决定消息（support）。
    let requested = false;
    for (let i = 0; i < 8 && !requested; i++) {
      await team.dispatch(async (turn) => {
        if (turn.ctx.actor.kind === "commander" && turn.ctx.actor.nodeUid === "A" && turn.state.steps.length > 0) {
          await turn.port.requestSupport({ ...turn.ctx, actionId: "request-" + i }, {
            kind: "support", reason: "需要上级决定口径", question: "是否继续只读检查？",
          });
          requested = true;
          return;
        }
        await rootTurn(turn);
      });
      if (!requested) await delay(320);
    }
    assert.equal(requested, true, "子指挥官必须能上送决定消息");

    // 消息到达：根助手恰好领取一次，并在该回合回答后回到等待。
    let rootWakes = 0;
    for (let i = 0; i < 12 && rootWakes < 1; i++) {
      await team.dispatch(async (turn) => {
        if (turn.ctx.actor.kind !== "assistant") {
          await rootTurn(turn);
          return;
        }
        rootWakes++;
        await rootTurn(turn);
      });
      if (rootWakes === 0) await delay(100);
    }
    assert.equal(rootWakes, 1, "消息到达后根助手只应被唤醒一次");
    assert.equal(answers, 1);

    state = team.snapshot();
    root = state.orders.get(rootId)!.order;
    rootWrite = state.orders.get(rootId)!;
    assert.equal(root.hold, "waiting", "处理消息后应回到等子单静默等待");
    assert.deepEqual([...rootWrite.wait!.stepIds].sort(), ["S1", "S2"]);
    assert.equal(rootInbox(state).length, 0, "根助手已处理消息必须全部消费");

    let extraRootClaims = 0;
    for (let i = 0; i < 4; i++) {
      await team.dispatch(async (turn) => {
        if (turn.ctx.actor.kind === "assistant") extraRootClaims++;
        else await rootTurn(turn);
      });
    }
    assert.equal(extraRootClaims, 0, "没有新消息时不得反复唤醒根助手");
    assert.equal(plans, 1);
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});
