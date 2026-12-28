/**
 * W26-6.1 / W26-6.2 · 第六阶段时间契约、可控时钟、到期收口与入口恢复回归。
 *
 * 覆盖：
 * 1. 纯函数 isExpired / nextWakeAt / remainingTurnMs（无期限、临界点、不越界 1s 兜底）；
 * 2. 无用户期限根单跨 1 小时、24 小时及子单等待中重启恢复并最终签收；
 * 3. 用户显式硬期限：子单继承、到点零模型调用持久化记录、普通 resume 被拒、
 *    持锁排队期间到期拦截、setDeadline 延期/解除/续办/作废旧租约/保留人工暂停/拒绝静默放宽独立旧子限；
 * 4. 旧日志（无 deadlineSource）无损回放标 legacy 并保持硬约束；
 * 5. 助手 governance_start 去掉模型可写 deadlineMs、拒绝残留字段；指挥官摘要无期限不渲染无效日期；
 * 6. RPC governance.start（无 deadlineMs）与 governance.control(setDeadline) 全链路。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  isExpired,
  isValidDeadlineMs,
  nextWakeAt,
  remainingTurnMs,
  type Governance as G,
  type GraphTopologyDef,
} from "@calcite/contract";
import { createCalciteDaemon } from "@calcite/daemon";
import { buildAssistantGovernanceTools } from "@calcite/copilot";
import { buildCommanderGovernancePrompt } from "@calcite/node-agent";
import { GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { authorityDigest } from "@calcite/graph";

const domain: G.Domain = { rootGraphId: "p6_time", branchId: "main" };
const criteria: G.Order["criteria"] = [{ id: "deliver", text: "完成交付并附真实证据" }];
const limits: G.Limits = { costMicros: 0, maxDepth: 4, maxNodes: 12, parallelism: 2, maxAttempts: 2, maxIdleTurns: 6 };
const policy: Omit<G.Policy, "revision"> = {
  allowedPrefabIds: ["builtin:commander", "builtin:engineer", "builtin:reader"],
  allowCreation: true,
  allowDelegation: true,
  humanFinalReview: true,
};

function seedTimeGraph(ws: string): GraphTopologyDef {
  const graph: GraphTopologyDef = {
    schemaVersion: 2,
    id: domain.rootGraphId,
    name: domain.rootGraphId,
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    blackboard: {},
    edges: {},
    nodes: {
      C1: {
        uid: "C1", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
        overrides: { label: "总指挥官", authority: { role: "commander", commanderId: "C-01", level: 1 } },
      },
      w1: {
        uid: "w1", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active", execMode: "active",
        overrides: { label: "研究员", authority: { role: "worker", ownerCommanderId: "C-01" } },
      },
      e1: {
        uid: "e1", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active",
        overrides: { label: "工程师1" },
      },
      e2: {
        uid: "e2", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active",
        overrides: { label: "工程师2" },
      },
    },
  };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
  return graph;
}

test("W26-6.1 纯时间函数：无期限、精确到期与 remainingTurnMs 绝不以 1 秒越过期限", () => {
  assert.equal(isValidDeadlineMs(undefined), false);
  assert.equal(isValidDeadlineMs(0), false);
  assert.equal(isValidDeadlineMs(-100), false);
  assert.equal(isValidDeadlineMs(Number.POSITIVE_INFINITY), false);
  assert.equal(isValidDeadlineMs(Number.NaN), false);
  assert.equal(isValidDeadlineMs(1_700_000_000_000), true);

  assert.equal(isExpired({}, 9_999_999_999_999), false, "无硬期限永不过期");
  assert.equal(isExpired({ deadlineMs: 1000 }, 999), false);
  assert.equal(isExpired({ deadlineMs: 1000 }, 1000), true, "nowMs === deadlineMs 即视为到期");
  assert.equal(isExpired({ deadlineMs: 1000 }, 1001), true);

  assert.equal(nextWakeAt({}, undefined), undefined, "无期限且无显式等待只等事件");
  assert.equal(nextWakeAt({}, 5000), 5000);
  assert.equal(nextWakeAt({ deadlineMs: 3000 }, undefined), 3000);
  assert.equal(nextWakeAt({ deadlineMs: 3000 }, 5000), 3000);
  assert.equal(nextWakeAt({ deadlineMs: 8000 }, 5000), 5000);

  assert.equal(remainingTurnMs({}, 1000, 180_000), 180_000);
  assert.equal(remainingTurnMs({ deadlineMs: 1500 }, 1000, 180_000), 500, "剩余 500ms 不得抬高到 1000ms");
  assert.equal(remainingTurnMs({ deadlineMs: 1000 }, 1000, 180_000), 0, "到点返回 0，禁止发起新调用");
  assert.equal(remainingTurnMs({ deadlineMs: 900 }, 1000, 180_000), 0);

  const promptWithoutDeadline = buildCommanderGovernancePrompt({
    objective: "无期限任务",
    team: {
      mode: "bounded",
      issuer: "助手",
      parallelism: 2,
      active: 0,
      queued: 0,
      writeBlocked: false,
      members: [],
    },
  });
  assert.doesNotMatch(promptWithoutDeadline, /系统截止|1970-01-01|Invalid Date/, "无期限不得渲染伪截止日期");
});

test("W26-6.1 无用户期限：跨 1 小时、24 小时及子单等待中重启恢复并完成签收", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-p6-nodeadline-"));
  const agentDir = join(ws, "agent");
  seedTimeGraph(ws);

  let clock = 1_760_000_000_000;
  const openDaemon = () => createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    vaultDir: join(agentDir, "vault"),
    port: 0,
    modelService: null,
    governancePump: false,
    now: () => clock,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute() { return { content: `ok:${node.uid}:${clock}` }; },
          refresh() {}, async reset() {}, dispose() {},
        };
      },
    },
  });

  let daemon = await openDaemon();
  try {
    let team = await daemon.teams.forDomain(domain);
    const { orderId: rootId } = team.start("th-open", {
      objective: "长期推进无硬截止项目",
      criteria,
      limits,
      mode: "bounded",
      policy,
      idempotencyKey: "start-no-deadline",
    });

    const rootBefore = team.snapshot().orders.get(rootId)!.order;
    assert.equal(rootBefore.deadlineMs, undefined, "开单省略 deadlineMs 时不得回填默认值");
    assert.equal(rootBefore.deadlineSource, undefined);

    let seq = 0;
    const call = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: `p6-nd-${++seq}` });
    let childId = "";

    // 1) 根助手开计划并委派给 C1，随后进入等子单（wait.untilMs 必须为 undefined）
    for (let i = 0; i < 6 && !childId; i++) {
      await team.dispatch(async (turn) => {
        if (turn.ctx.actor.kind !== "assistant") return;
        const tool = call(turn.ctx);
        const refOf = (uid: string) => turn.members.find(m => m.key.nodeUid === uid)!.memberRef;
        if (!turn.state.steps.length) {
          await turn.port.updatePlan(tool, {
            goals: [{ id: "g1", title: "总交付" }],
            steps: [{ id: "s1", goalId: "g1", needs: [], expected: "子指挥官交付", assigneeRef: refOf("C1") }],
          });
        } else if (turn.state.steps[0]!.status === "ready") {
          const r = await turn.port.issueOrder(tool, "s1", "落实子交付", criteria, { ...limits, maxDepth: 3 });
          childId = String(r.ref);
        }
      });
    }
    assert.ok(childId);
    const rootWaiting = team.snapshot().orders.get(rootId)!;
    const childOrder = team.snapshot().orders.get(childId)!.order;
    assert.equal(childOrder.deadlineMs, undefined, "无期限父单委派的子单也不得发明默认期限");
    assert.equal(rootWaiting.order.hold, "waiting");
    assert.equal(rootWaiting.wait?.untilMs, undefined, "无期限等子单只等事件，不写假唤醒时刻");

    // 2) 可控时钟推进 +2 小时 → 重启 daemon → 再推进 +24 小时 → 继续推进直到签收
    clock += 2 * 3_600_000;
    await daemon.close();
    daemon = await openDaemon();
    team = await daemon.teams.forDomain(domain);
    await team.recover();
    clock += 24 * 3_600_000;

    for (let tick = 0; tick < 30; tick++) {
      const count = await team.dispatch(async (turn) => {
        const tool = call(turn.ctx);
        const refOf = (uid: string) => turn.members.find(m => m.key.nodeUid === uid)!.memberRef;
        if (turn.ctx.actor.kind === "commander" && turn.ctx.actor.nodeUid === "C1") {
          if (!turn.state.steps.length) {
            await turn.port.updatePlan(tool, {
              goals: [{ id: "cg", title: "调研" }],
              steps: [{ id: "cs", goalId: "cg", needs: [], expected: "读取证据", assigneeRef: refOf("w1") }],
            });
            return;
          }
          const st = turn.state.steps[0]!;
          if (st.status === "ready") {
            await turn.port.runStep(tool, "cs", { mode: "run_single_node", memberRef: refOf("w1") });
            return;
          }
          if (st.status === "review" && st.execution?.kind === "run") {
            await turn.port.reviewStep(tool, "cs", st.execution.runId, { kind: "accept" });
            return;
          }
          if (st.status === "accepted" && st.execution?.kind === "run") {
            await turn.port.report(tool, {
              kind: "final", final: true, summary: "26 小时后正常完成交付",
              proofs: [{ criterionId: "deliver", ref: st.execution.runId }],
            });
            return;
          }
        }
        if (turn.ctx.actor.kind === "assistant") {
          const pending = turn.children.find(c => c.status === "awaiting_review" && c.activeReportId);
          if (pending) {
            const rep = turn.reports.find(r => r.id === pending.activeReportId)!;
            await turn.port.review(tool, {
              orderId: pending.id, attempt: pending.attempt, reportId: rep.id,
              reportSeq: rep.seq, expectedRevision: pending.revision,
            }, { kind: "accept" });
            return;
          }
          if (turn.state.steps[0]?.status === "accepted") {
            const cRep = team.snapshot().orders.get(childId)!.order.activeReportId!;
            await turn.port.report(tool, {
              kind: "final", final: true, summary: "跨 26 小时无期限根任务交付完成",
              proofs: [{ criterionId: "deliver", ref: cRep }],
            });
          }
        }
      });
      if (team.snapshot().orders.get(rootId)?.order.status === "awaiting_review") break;
      if (!count) await delay(15);
    }

    const rootFinal = team.snapshot().orders.get(rootId)!.order;
    assert.equal(rootFinal.status, "awaiting_review", "跨 26 小时且重启后必须正常完成交付");
    const rootRep = team.snapshot().reports.get(rootFinal.activeReportId!)!;
    team.userReview("user-1", {
      orderId: rootId,
      expectedRevision: rootFinal.revision,
      idempotencyKey: "sign-no-deadline",
      target: { orderId: rootId, attempt: rootFinal.attempt, reportId: rootRep.id, reportSeq: rootRep.seq, expectedRevision: rootFinal.revision },
      decision: { kind: "accept" },
    });
    assert.equal(team.snapshot().orders.get(rootId)?.order.status, "accepted");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W26-6.1 硬期限全场景：到点零模型调用、拒绝普通 resume、setDeadline 原子更新+作废旧租约+保留人工暂停", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-p6-hard-deadline-"));
  const agentDir = join(ws, "agent");
  seedTimeGraph(ws);

  let clock = 1_760_000_000_000;
  const hardDue = clock + 60_000;
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    vaultDir: join(agentDir, "vault"),
    port: 0,
    modelService: null,
    governancePump: false,
    now: () => clock,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute() { return { content: `ok:${node.uid}` }; },
          refresh() {}, async reset() {}, dispose() {},
        };
      },
    },
  });

  try {
    const team = await daemon.teams.forDomain(domain);
    const { orderId: rootId } = team.start("th-hard", {
      objective: "用户限时交付",
      criteria,
      limits,
      deadlineMs: hardDue,
      mode: "bounded",
      policy,
      idempotencyKey: "start-hard",
    });

    const root0 = team.snapshot().orders.get(rootId)!.order;
    assert.equal(root0.deadlineMs, hardDue);
    assert.equal(root0.deadlineSource, "user");

    let seq = 0;
    const call = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: `p6-hd-${++seq}` });
    let childId = "";
    for (let i = 0; i < 6 && !childId; i++) {
      await team.dispatch(async (turn) => {
        if (turn.ctx.actor.kind !== "assistant") return;
        const tool = call(turn.ctx);
        const refOf = (uid: string) => turn.members.find(m => m.key.nodeUid === uid)!.memberRef;
        if (!turn.state.steps.length) {
          await turn.port.updatePlan(tool, {
            goals: [{ id: "g1", title: "限时任务" }],
            steps: [{ id: "s1", goalId: "g1", needs: [], expected: "交付", assigneeRef: refOf("C1") }],
          });
        } else if (turn.state.steps[0]!.status === "ready") {
          const r = await turn.port.issueOrder(tool, "s1", "限时子单", criteria, { ...limits, maxDepth: 3 });
          childId = String(r.ref);
        }
      });
    }
    assert.ok(childId);
    assert.equal(team.snapshot().orders.get(childId)!.order.deadlineMs, hardDue);
    assert.equal(team.snapshot().orders.get(childId)!.order.deadlineSource, "inherited");

    // 恰好到达硬截止点：dispatch 必须 0 次调用 decide，持久化记录 blockedByDeadlineMs
    clock = hardDue;
    let modelCallsAtExpiry = 0;
    await team.dispatch(async () => { modelCallsAtExpiry++; }, 4);
    assert.equal(modelCallsAtExpiry, 0, "到点后绝不得发起新的模型调用");

    const expiredRoot = team.snapshot().orders.get(rootId)!.order;
    assert.equal(expiredRoot.hold, "blocked");
    assert.equal(expiredRoot.blockedByDeadlineMs, hardDue);

    // 普通 resume 必须被拒，禁止假成功
    assert.throws(
      () => team.control("user-1", {
        orderId: rootId,
        expectedRevision: expiredRoot.revision,
        idempotencyKey: "bad-resume",
        action: "resume",
        reason: "尝试普通恢复",
      }),
      /硬截止|setDeadline/,
    );

    // 子单上调用 setDeadline 必须被拒（只允许在根任务调整）
    const expiredChild = team.snapshot().orders.get(childId)!.order;
    assert.throws(
      () => team.control("user-1", {
        orderId: childId,
        expectedRevision: expiredChild.revision,
        idempotencyKey: "child-set-deadline",
        action: "setDeadline",
        deadlineMs: clock + 120_000,
        resumeAfterChange: true,
        reason: "尝试改子单期限",
      }),
      /根任务/,
    );

    // 先手动暂停子单，验证根 setDeadline(resumeAfterChange=true) 不会冲掉子单的人工暂停
    team.control("user-1", {
      orderId: childId,
      expectedRevision: team.snapshot().orders.get(childId)!.order.revision,
      idempotencyKey: "pause-child-manual",
      action: "pause",
      reason: "人工排查子单",
    });

    // 用户延期 + 续办（并核验同键幂等与旧租约作废）
    const newDue = clock + 180_000;
    const oldRootLease = team.snapshot().leases.get(rootId) ?? 0;
    const rootRevBeforeExtend = team.snapshot().orders.get(rootId)!.order.revision;
    const r1 = team.control("user-1", {
      orderId: rootId,
      expectedRevision: rootRevBeforeExtend,
      idempotencyKey: "extend-1",
      action: "setDeadline",
      deadlineMs: newDue,
      resumeAfterChange: true,
      reason: "用户同意延期 3 分钟并续办",
    });
    const r2 = team.control("user-1", {
      orderId: rootId,
      expectedRevision: rootRevBeforeExtend,
      idempotencyKey: "extend-1",
      action: "setDeadline",
      deadlineMs: newDue,
      resumeAfterChange: true,
      reason: "用户同意延期 3 分钟并续办",
    });
    assert.deepEqual(r2, r1, "重复同键同载荷必须返回原回执");

    const snapAfterExtend = team.snapshot();
    const rootAfter = snapAfterExtend.orders.get(rootId)!.order;
    const childAfter = snapAfterExtend.orders.get(childId)!.order;
    assert.equal(rootAfter.deadlineMs, newDue);
    assert.equal(rootAfter.deadlineSource, "user");
    assert.equal(rootAfter.hold, undefined, "根任务的到期阻塞应被解除");
    assert.equal(rootAfter.blockedByDeadlineMs, undefined);
    assert.ok((snapAfterExtend.leases.get(rootId) ?? 0) > oldRootLease, "setDeadline 必须持久化作废旧租约");

    assert.equal(childAfter.deadlineMs, newDue, "继承子单期限应原子同步更新");
    assert.equal(childAfter.deadlineSource, "inherited");
    assert.equal(childAfter.hold, "paused", "人工暂停不得被 setDeadline.resumeAfterChange 静默清除");

    // 明确解除硬截止（deadlineMs: null）
    team.control("user-1", {
      orderId: rootId,
      expectedRevision: rootAfter.revision,
      idempotencyKey: "clear-deadline-1",
      action: "setDeadline",
      deadlineMs: null,
      resumeAfterChange: false,
      reason: "改为无硬截止长期推进",
    });
    assert.equal(team.snapshot().orders.get(rootId)!.order.deadlineMs, undefined);
    assert.equal(team.snapshot().orders.get(childId)!.order.deadlineMs, undefined);
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W26-6.1 持锁排队期间到期：取得写锁后复核授权，拒绝启动排队写入", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-p6-lock-expire-"));
  const agentDir = join(ws, "agent");
  const graph = seedTimeGraph(ws);
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const store = new GraphPackageStore(ws);
  const expected = { ...store.getRevisionInfo(domain.rootGraphId)!, authorityHash: authorityDigest(graph, prefabs) };

  let clock = 1_760_000_000_000;
  const hardDue = clock + 30_000;
  const releases = new Map<string, () => void>();
  const started: string[] = [];
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    vaultDir: join(agentDir, "vault"),
    port: 0,
    modelService: null,
    governancePump: false,
    now: () => clock,
    executorFactory: {
      async create(node, ctx) {
        return {
          nodeUid: node.uid,
          async execute(req) {
            started.push(node.uid);
            await new Promise<void>(resolve => releases.set(`${ctx.runId}:${node.uid}`, resolve));
            writeFileSync(join(req.cwd, `${node.uid}.out`), node.uid);
            return { content: `done-${node.uid}` };
          },
          refresh() {}, async reset() {}, dispose() {},
        };
      },
    },
  });

  const waitFor = async (fn: () => boolean, msg: string) => {
    for (let i = 0; i < 300 && !fn(); i++) await delay(10);
    assert.ok(fn(), msg);
  };

  try {
    const runs = daemon.controller.managedRuns(() => {
      if (clock >= hardDue) throw new Error("执行授权已过期");
      return {
        allowedUids: new Set(["e1", "e2"]),
        allowedPrefabIds: new Set(["builtin:engineer"]),
        goal: "write",
        maxParallel: 2,
      };
    });
    const req = (actionId: string, nodeUid: string): G.ManagedRun => ({
      ...domain, orderId: "o-lock", attempt: 1, stepId: actionId,
      actionId, expected, policyRevision: 1, target: { mode: "run_single_node", nodeUid }, chamberPath: [],
    });

    const r1 = await runs.startManaged(req("act-1", "e1"));
    await waitFor(() => started.includes("e1"), "e1 应持有写锁并运行");

    // e2 排队等待写锁
    const pendingE2 = runs.startManaged(req("act-2", "e2"));
    await waitFor(
      () => daemon.controller.managedReadCapacity(domain.rootGraphId, domain.branchId, 2).writableQueued === 1,
      "e2 应已进入写锁队列",
    );

    // 排队等待期间时钟到达硬截止，再释放 e1
    clock = hardDue + 1;
    releases.get(`${r1.runId}:e1`)?.();

    await assert.rejects(pendingE2, /执行授权已过期/, "排队期间到期后取得写锁必须立即拒绝启动");
    await waitFor(() => daemon.controller.listActiveRunIds().length === 0, "e1 应正常收尾");
    assert.deepEqual(started, ["e1"], "e2 绝不能执行");
    assert.equal(existsSync(join(ws, "e1.out")), true, "到期前已完成的 e1 成果应保留");
    assert.equal(existsSync(join(ws, "e2.out")), false, "排队期间到期的 e2 不得写入任何文件");
  } finally {
    for (const r of releases.values()) r();
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W26-6.2 助手 governance_start 去除模型可写 deadlineMs，旧残留字段返回明确改正提示", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-p6-assistant-start-"));
  const agentDir = join(ws, "agent");
  seedTimeGraph(ws);
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    vaultDir: join(agentDir, "vault"),
    port: 0,
    modelService: null,
    governancePump: false,
  });
  try {
    const tools = buildAssistantGovernanceTools({
      host: daemon.governance.assistantHost("th-chat", domain),
      threadId: "th-chat",
      turnId: "turn-1",
    });
    const startTool = tools.find(t => t.name === "governance_start")!;
    assert.ok(startTool);
    const props = (startTool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
    assert.equal("deadlineMs" in props, false, "governance_start schema 不得再暴露模型可写的 deadlineMs");

    // 残留模型传 deadlineMs 必须被明确拒绝并给出可操作提示
    const rejected = await startTool.execute("tc-old", {
      objective: "测试旧会话传参",
      criteria,
      deadlineMs: Date.now() + 3_600_000,
      mode: "bounded",
    } as never, undefined as never, undefined as never, {} as never);
    assert.match(JSON.stringify(rejected.content), /不再接受模型填写的 deadlineMs|去掉 deadlineMs/);

    // 正常无期限开单成功
    const ok = await startTool.execute("tc-open", {
      objective: "无硬截止长期任务",
      criteria,
      mode: "bounded",
    } as never, undefined as never, undefined as never, {} as never);
    const parsed = JSON.parse((ok.content[0] as { text: string }).text);
    assert.equal(parsed.ok, true);
    const team = await daemon.teams.forDomain(domain);
    const created = team.snapshot().orders.get(parsed.orderId)!.order;
    assert.equal(created.deadlineMs, undefined);
    assert.equal(created.deadlineSource, undefined);
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W26-6.1 旧日志兼容：commits.jsonl 无 deadlineSource 回放后投影为 legacy 且保持硬约束", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-p6-legacy-replay-"));
  const agentDir = join(ws, "agent");
  seedTimeGraph(ws);
  let clock = 1_760_000_000_000;
  const legacyDue = clock + 10_000;

  let daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    vaultDir: join(agentDir, "vault"),
    port: 0,
    modelService: null,
    governancePump: false,
    now: () => clock,
  });
  let rootId = "";
  try {
    const team = await daemon.teams.forDomain(domain);
    rootId = team.start("th-leg", {
      objective: "旧日志任务",
      criteria,
      limits,
      deadlineMs: legacyDue,
      mode: "bounded",
      policy,
      idempotencyKey: "start-leg",
    }).orderId;
  } finally {
    await daemon.close();
  }

  // 把落盘 JSONL 中的 deadlineSource 剥离并按 journal.ts 帧格式重算 digest，模拟升级前旧版写下的 commits.jsonl
  const govDir = join(ws, ".calcite", "governance", "v1");
  const { readdirSync } = await import("node:fs");
  const { sha256Hex } = await import("@calcite/contract");
  const domainFolder = readdirSync(govDir)[0]!;
  const logPath = join(govDir, domainFolder, "commits.jsonl");
  const lines = readFileSync(logPath, "utf8").trim().split("\n");
  let prev = "";
  const rewritten = lines.map((line) => {
    const frame = JSON.parse(line);
    const bodyObj = JSON.parse(frame.body);
    if (bodyObj?.change?.writes) {
      for (const w of bodyObj.change.writes) {
        delete w.order.deadlineSource;
      }
    }
    const body = JSON.stringify(bodyObj);
    const record = { v: 1, seq: frame.seq, prev, length: Buffer.byteLength(body), body };
    const digest = sha256Hex(JSON.stringify(record));
    prev = digest;
    return JSON.stringify({ ...record, digest });
  });
  writeFileSync(logPath, rewritten.join("\n") + "\n", "utf8");

  // 用新版本重启重放：原日志无损加载，读投影标为 legacy，且硬期限依然生效
  clock = legacyDue + 1;
  daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    vaultDir: join(agentDir, "vault"),
    port: 0,
    modelService: null,
    governancePump: false,
    now: () => clock,
  });
  try {
    const team = await daemon.teams.forDomain(domain);
    const replayed = team.snapshot().orders.get(rootId)!.order;
    assert.equal(replayed.deadlineMs, legacyDue);
    assert.equal(replayed.deadlineSource, "legacy", "旧日志无来源期限回放投影必须标为 legacy");
    let calls = 0;
    await team.dispatch(async () => { calls++; }, 2);
    assert.equal(calls, 0, "legacy 硬期限到期同样零调用并阻塞");
    assert.equal(team.snapshot().orders.get(rootId)!.order.hold, "blocked");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W26-6.1 审计回归：解除硬截止、先缩短后延期及重启不破坏技术退避 wait.untilMs，纯等子单走事件唤醒", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-p6-tech-wait-"));
  const agentDir = join(ws, "agent");
  seedTimeGraph(ws);
  let clock = 1_760_000_000_000;
  let daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    vaultDir: join(agentDir, "vault"),
    port: 0,
    modelService: null,
    governancePump: false,
    now: () => clock,
  });
  try {
    const team = await daemon.teams.forDomain(domain);

    // 1) 三组对照（基线 / 解除硬截止 / 延期）：250ms 技术退避在 500ms 后都必须被正常领取 1 次
    for (const mode of ["baseline", "removed", "extended"] as const) {
      const rootId = `wait-${mode}`;
      team.issue(rootId, `t-${mode}`, "C-01", "验证技术退避", criteria, limits, clock + 60_000, policy);
      let calls = 0;
      await team.dispatch(async () => { calls += 1; }, 1);
      const before = team.snapshot().orders.get(rootId)!;
      assert.equal(before.order.hold, "waiting");
      assert.equal(before.wait?.untilMs, clock + 250, `${mode} 应记录 250ms 技术退避`);

      if (mode !== "baseline") {
        team.control("tester", {
          action: "setDeadline",
          deadlineMs: mode === "removed" ? null : clock + 120_000,
          orderId: rootId,
          expectedRevision: before.order.revision,
          reason: "调整业务硬截止",
          resumeAfterChange: true,
          idempotencyKey: `change-${mode}`,
        });
      }
      const after = team.snapshot().orders.get(rootId)!;
      assert.equal(after.wait?.untilMs, clock + 250, `${mode} 调整/解除业务截止不得删除或改写技术退避 wait.untilMs`);

      clock += 500;
      const claimed = await team.dispatch(async () => { calls += 1; }, 1);
      assert.equal(claimed, 1, `${mode} 在 500ms 后必须按原技术退避唤醒 1 次`);
      assert.equal(calls, 2);
      team.control("tester", {
        action: "stop",
        orderId: rootId,
        expectedRevision: team.snapshot().orders.get(rootId)!.order.revision,
        idempotencyKey: `stop-${mode}`,
        reason: "清理",
      });
    }

    // 2) 先缩短期限（短于技术退避），再延期，随后重启（无任何新消息）：
    //    原技术退避时刻必须保持完整，既不被提前截断、也不丢失，重启后到点即唤醒
    const shortenId = "wait-shorten-then-extend";
    team.issue(shortenId, "t-se", "C-01", "缩短再延期", criteria, limits, clock + 60_000, policy);
    let seCalls = 0;
    await team.dispatch(async () => { seCalls += 1; }, 1); // 第一次无进展 → +250ms
    const origWait = team.snapshot().orders.get(shortenId)!.wait!.untilMs!;
    assert.equal(origWait, clock + 250);

    // 缩短硬截止到 clock + 100（短于技术退避 250ms）
    team.control("tester", {
      action: "setDeadline",
      deadlineMs: clock + 100,
      orderId: shortenId,
      expectedRevision: team.snapshot().orders.get(shortenId)!.order.revision,
      reason: "临时收紧",
      resumeAfterChange: false,
      idempotencyKey: "shorten-1",
    });
    assert.equal(team.snapshot().orders.get(shortenId)!.wait?.untilMs, origWait, "缩短硬截止不得就地截断 wait.untilMs");

    // 尚未到期前延期至 clock + 120_000
    team.control("tester", {
      action: "setDeadline",
      deadlineMs: clock + 120_000,
      orderId: shortenId,
      expectedRevision: team.snapshot().orders.get(shortenId)!.order.revision,
      reason: "放宽延期",
      resumeAfterChange: false,
      idempotencyKey: "extend-after-shorten-1",
    });
    assert.equal(team.snapshot().orders.get(shortenId)!.wait?.untilMs, origWait, "缩短后再延期必须保留原始 250ms 退避");

    // 重启 daemon（无新消息）
    await daemon.close();
    daemon = await createCalciteDaemon({
      workspaceDir: ws,
      agentDir,
      vaultDir: join(agentDir, "vault"),
      port: 0,
      modelService: null,
      governancePump: false,
      now: () => clock,
    });
    const team2 = await daemon.teams.forDomain(domain);
    // clock + 150：原缩短期限已过但已延期，技术退避（+250）未到 → 0 次领取
    clock += 150;
    const earlyClaim = await team2.dispatch(async () => { seCalls += 1; }, 1);
    assert.equal(earlyClaim, 0, "延期后在原缩短时刻不应误唤醒");
    // clock + 110（总 +260 > 250）：重启后无新消息也按原技术退避正常唤醒
    clock += 110;
    const wakeClaim = await team2.dispatch(async () => { seCalls += 1; }, 1);
    assert.equal(wakeClaim, 1, "重启后无新消息必须按原技术退避时刻准时唤醒");
    assert.equal(seCalls, 2);
    team2.control("tester", {
      action: "stop",
      orderId: shortenId,
      expectedRevision: team2.snapshot().orders.get(shortenId)!.order.revision,
      idempotencyKey: "stop-se",
      reason: "清理",
    });

    // 3) 纯等子单：即使有硬截止也不写入 wait.untilMs，解除硬截止仍依赖事件唤醒
    const childDue = clock + 300_000;
    const { orderId: parentId } = team2.start("t-child-ev", {
      objective: "等子单事件唤醒",
      criteria,
      limits,
      deadlineMs: childDue,
      mode: "bounded",
      policy,
      idempotencyKey: "start-child-ev",
    });
    let seq = 0;
    const callOf = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: `p6-cw-${++seq}` });
    let childOrderId = "";
    for (let i = 0; i < 4 && !childOrderId; i++) {
      await team2.dispatch(async (turn) => {
        if (turn.ctx.orderId !== parentId) return;
        const c1 = turn.members.find(m => m.key.nodeUid === "C1")!;
        if (!turn.state.steps.length) {
          await turn.port.updatePlan(callOf(turn.ctx), {
            goals: [{ id: "g1", title: "委派" }],
            steps: [{ id: "s1", goalId: "g1", expected: "子单完成", assigneeRef: c1.memberRef, needs: [] }],
          });
        } else if (turn.state.steps[0]!.status === "ready") {
          const del = await turn.port.issueOrder(callOf(turn.ctx), "s1", "执行子任务", criteria, { ...limits, maxDepth: 2 });
          childOrderId = String(del.ref);
        }
      }, 1);
    }
    assert.ok(childOrderId, "应成功委派子单");
    // 委派完成后，父单下一回合自动进入纯等子单（wait.untilMs === undefined）
    for (let i = 0; i < 3; i++) {
      const p = team2.snapshot().orders.get(parentId)!;
      if (p.order.hold === "waiting" && p.wait?.stepIds.includes("s1")) break;
      await team2.dispatch(async (turn) => {
        if (turn.ctx.orderId === childOrderId && !turn.state.steps.length) {
          const w1 = turn.members.find(m => m.key.nodeUid === "w1")!;
          await turn.port.updatePlan(callOf(turn.ctx), {
            goals: [{ id: "cg1", title: "子计划" }],
            steps: [{ id: "cs1", goalId: "cg1", expected: "完成子步", assigneeRef: w1.memberRef, needs: [] }],
          });
        }
      }, 2);
    }
    const waitingParent = team2.snapshot().orders.get(parentId)!;
    assert.equal(waitingParent.order.hold, "waiting");
    assert.deepEqual(waitingParent.wait?.stepIds, ["s1"]);
    assert.equal(waitingParent.wait?.untilMs, undefined, "纯等子单不得把 deadlineMs 复制进 wait.untilMs");

    // 解除硬截止后跨 10 分钟仍不空转唤醒
    team2.control("tester", {
      action: "setDeadline",
      deadlineMs: null,
      orderId: parentId,
      expectedRevision: waitingParent.order.revision,
      reason: "解除等子单任务期限",
      resumeAfterChange: false,
      idempotencyKey: "clear-parent-child-wait",
    });
    clock += 600_000;
    let parentWakes = 0;
    // 子单提交方案请示（proposal）触发事件唤醒（progress 不强制唤醒父级）
    await team2.dispatch(async (turn) => {
      if (turn.ctx.orderId === parentId) {
        parentWakes += 1;
      } else if (turn.ctx.orderId === childOrderId) {
        await turn.port.report(callOf(turn.ctx), {
          final: false,
          kind: "proposal",
          summary: "子单方案请示",
          proofs: [],
        });
      }
    }, 2);
    assert.equal(parentWakes, 0, "无子单消息前纯等子单不空转唤醒");
    // 串行（limit=1）派发，避免父单批阅与子单自身回合并发修改同一子单修订
    let afterChildMsg = 0;
    for (let k = 0; k < 2 && parentWakes === 0; k++) {
      afterChildMsg += await team2.dispatch(async (turn) => {
        if (turn.ctx.orderId === parentId) {
          parentWakes += 1;
          const msg = turn.messages.find(m => "kind" in m.payload && m.payload.kind === "proposal");
          if (msg && "id" in msg.payload && "seq" in msg.payload) {
            const childRev = team2.snapshot().orders.get(childOrderId)!.order.revision;
            await turn.port.review(
              callOf(turn.ctx),
              {
                orderId: childOrderId,
                attempt: msg.attempt,
                reportId: msg.payload.id,
                reportSeq: msg.payload.seq,
                expectedRevision: childRev,
              },
              { kind: "approve", reason: "同意方案" },
            );
          }
        }
      }, 1);
    }
    assert.ok(afterChildMsg >= 1);
    assert.equal(parentWakes, 1, "子单消息到达后纯等子单走事件唤醒");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});
