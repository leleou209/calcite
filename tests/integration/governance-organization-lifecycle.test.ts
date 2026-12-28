import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCalciteDaemon } from "@calcite/daemon";
import { buildAssistantGovernanceTools } from "@calcite/copilot";
import { GraphPackageStore } from "@calcite/graph";
import { GlobalVaultStore, initJurisdictionCabinet } from "@calcite/node-agent";
import type { Governance as G, GraphTopologyDef } from "@calcite/contract";

const domain: G.Domain = { rootGraphId: "org_lifecycle", branchId: "main" };
const criteria: G.Order["criteria"] = [{ id: "deliver", text: "完成兼容实现与外围模块并经过复核" }];
const limits: G.Limits = { costMicros: 0, maxDepth: 5, maxNodes: 16, parallelism: 3, maxAttempts: 2, maxIdleTurns: 8 };
const policy: Omit<G.Policy, "revision"> = {
  allowedPrefabIds: ["builtin:commander", "builtin:reader"],
  allowCreation: true,
  allowDelegation: true,
  humanFinalReview: true,
};

function seedOrgGraph(ws: string, hqCabinetId: string, beCabinetId: string): void {
  const graph: GraphTopologyDef = {
    schemaVersion: 2,
    id: domain.rootGraphId,
    name: "org_lifecycle",
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    blackboard: {},
    edges: {},
    nodes: {
      C1: {
        uid: "C1", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
        overrides: {
          label: "总指挥官",
          cabinetMounts: [hqCabinetId, beCabinetId],
          authority: { role: "commander", commanderId: "C1", level: 1 },
        },
      },
      C2: {
        uid: "C2", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
        overrides: {
          label: "后端子指挥官",
          cabinetMounts: [beCabinetId],
          authority: { role: "commander", commanderId: "C2", level: 2, parentCommanderId: "C1" },
        },
      },
      wC2: {
        uid: "wC2", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active", execMode: "active",
        overrides: {
          label: "后端工程师",
          cabinetMounts: [beCabinetId],
          authority: { role: "worker", ownerCommanderId: "C2" },
          tools: [], toolMode: "none", snapshotBeforeRun: false,
        },
      },
    },
  };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
}

test("阶段 1–4 端到端闭环：多轮方案请示→附文件柜规范批改→冲突原子升级→并行推进其他部分→AI 助手自决回传→阶段与最终交付", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-org-loop-"));
  const agentDir = join(ws, "agent");
  const vault = new GlobalVaultStore(join(agentDir, "vault"));
  const hq = initJurisdictionCabinet(vault, {
    folder: "方解石项目/总指挥部文件柜",
    title: "总指挥部文件柜",
    kind: "headquarters",
    graphId: domain.rootGraphId,
    seedDefaultDocs: true,
  });
  const be = initJurisdictionCabinet(vault, {
    folder: "方解石项目/后端辖区文件柜",
    title: "后端辖区文件柜",
    kind: "jurisdiction",
    graphId: domain.rootGraphId,
    seedDefaultDocs: true,
  });
  vault.write({
    path: `${be.folder}/设计规范.md`,
    content: "# 后端兼容性设计规范\n\n第1条：新功能优先采用方案 B。\n第2条：与现实现冲突时通过适配层隔离，不破坏旧接口。\n",
    format: "md",
  });
  const specRef = `${be.folder}/设计规范.md`;
  seedOrgGraph(ws, hq.cabinet.id, be.cabinet.id);

  const workerInputs: string[] = [];
  const workerMaterials: string[][] = [];
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    vaultDir: join(agentDir, "vault"),
    port: 0,
    modelService: null,
    governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(req) {
            workerInputs.push(req.input);
            workerMaterials.push((req.taskMaterials ?? []).map(m => `${m.ref}:${m.content.slice(0, 24)}`));
            return { content: `DONE:${node.uid}:${req.input.slice(0, 80)}` };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    },
  });

  try {
    const team = await daemon.teams.forDomain(domain);
    const deadline = Date.now() + 180_000;
    const { orderId: rootId } = team.start("th-org", {
      objective: "完成后端模块兼容性升级并交付",
      criteria,
      limits,
      deadlineMs: deadline,
      mode: "bounded",
      policy,
      idempotencyKey: "start-org-loop",
    });

    let serial = 0;
    const call = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: `act-${++serial}` });
    const trace: string[] = [];
    let c2SawSpecMaterial = false;
    let c2RanOtherWhileEscalated = false;
    let assistantSelfDecided = false;
    let c1RelayedToC2 = false;
    let c2MilestoneReviewed = false;
    let c1OrderId = "";
    let c2OrderId = "";

    for (let tick = 0; tick < 120; tick++) {
      const count = await team.dispatch(async (turn) => {
        const { ctx, port, state, members, children, reports, pendingChildThreads, returnedEscalations, taskMaterials } = turn;
        const actor = ctx.actor;
        const tool = call(ctx);
        const refOf = (uid: string) => members.find(m => m.key.nodeUid === uid)!.memberRef;

        // ── AI 助手（根任务）：承担用户代理人职责，能自决的直接判断不麻烦用户 ──
        if (actor.kind === "assistant") {
          const c1Pending = pendingChildThreads?.find(t => t.orderId === c1OrderId);
          if (c1Pending && c1Pending.latestKind === "help") {
            const c1Order = children.find(o => o.id === c1OrderId)!;
            const rep = reports.find(r => r.id === c1Pending.latestReportId)!;
            trace.push("assistant:self-decide-conflict");
            assistantSelfDecided = true;
            await port.review(tool, {
              orderId: c1Order.id, attempt: c1Order.attempt, reportId: rep.id,
              reportSeq: rep.seq, expectedRevision: c1Order.revision,
            }, {
              kind: "answer",
              reason: "按项目兼容目标与设计规范第2条，以兼容现有实现优先，通过适配层落地方案 B。",
              references: [{ source: "vault", ref: specRef, purpose: "规范第2条依据" }],
            });
            return;
          }
          const c1Final = children.find(o => o.status === "awaiting_review" && o.activeReportId);
          if (c1Final) {
            const rep = reports.find(r => r.id === c1Final.activeReportId)!;
            trace.push("assistant:accept-c1-final");
            await port.review(tool, {
              orderId: c1Final.id, attempt: c1Final.attempt, reportId: rep.id,
              reportSeq: rep.seq, expectedRevision: c1Final.revision,
            }, { kind: "accept" });
            return;
          }
          if (!state.steps.length) {
            await port.updatePlan(tool, {
              goals: [{ id: "rg1", title: "总指挥官交付" }],
              steps: [{ id: "rs1", goalId: "rg1", needs: [], expected: "后端升级总交付", assigneeRef: refOf("C1") }],
            });
            return;
          }
          const rs1 = state.steps[0]!;
          if (rs1.status === "ready") {
            const receipt = await port.issueOrder(tool, "rs1", "统筹后端兼容性升级", criteria, { ...limits, maxDepth: 4 });
            c1OrderId = String(receipt.ref);
            trace.push("assistant:delegate-c1");
            return;
          }
          if (rs1.status === "accepted") {
            const c1RepId = team.snapshot().orders.get(c1OrderId)!.order.activeReportId!;
            trace.push("assistant:submit-root-final");
            await port.report(tool, {
              kind: "final", final: true, summary: "已完成全部后端兼容性升级并验收",
              proofs: [{ criterionId: "deliver", ref: c1RepId }],
            });
            return;
          }
          return;
        }

        // ── 总指挥官 C1：多轮批阅、引用文件柜规范、冲突原子升级、收到答复沿原线程回传 ──
        if (actor.nodeUid === "C1") {
          // 若上级（AI 助手）已答复升级问题，第一时间沿原线程回传给 C2
          const ret = returnedEscalations?.[0];
          if (ret && ret.childOrderId === c2OrderId) {
            const c2Order = children.find(o => o.id === c2OrderId)!;
            const childRep = reports.find(r => r.id === ret.childReportId)!;
            trace.push("C1:relay-answer-to-C2");
            c1RelayedToC2 = true;
            await port.review(tool, {
              orderId: c2Order.id, attempt: c2Order.attempt, reportId: childRep.id,
              reportSeq: childRep.seq, expectedRevision: c2Order.revision,
            }, {
              kind: "answer",
              reason: `上级已确认：${ret.answer}`,
              ...(ret.references?.length ? { references: ret.references } : {}),
              nextGuidance: "请按适配层方案继续完成 s_impl",
            });
            return;
          }
          const c2Pending = pendingChildThreads?.find(t => t.orderId === c2OrderId);
          if (c2Pending) {
            const c2Order = children.find(o => o.id === c2OrderId)!;
            const rep = reports.find(r => r.id === c2Pending.latestReportId)!;
            if (c2Pending.latestKind === "proposal") {
              trace.push("C1:revise-to-B-with-cabinet-spec");
              await port.review(tool, {
                orderId: c2Order.id, attempt: c2Order.attempt, reportId: rep.id,
                reportSeq: rep.seq, expectedRevision: c2Order.revision,
              }, {
                kind: "revise",
                reason: "考虑后续兼容性，采用 B，参考后端辖区文件柜中的设计规范。",
                references: [{ source: "vault", ref: specRef, purpose: "后端兼容性设计规范" }],
              });
              return;
            }
            if (c2Pending.latestKind === "help") {
              trace.push("C1:hold-escalated-and-escalate-to-assistant");
              await port.review(tool, {
                orderId: c2Order.id, attempt: c2Order.attempt, reportId: rep.id,
                reportSeq: rep.seq, expectedRevision: c2Order.revision,
              }, {
                kind: "hold_escalated",
                reason: "我向上级确认，你先完成其他部分。",
                nextGuidance: "优先完成 s_other，待确认后再落地 s_impl",
                escalate: {
                  kind: "help",
                  summary: "后端方案 B 与现实现存在接口冲突，请确认兼容优先级。",
                  references: [{ source: "vault", ref: specRef, purpose: "冲突涉及的设计规范" }],
                },
              });
              return;
            }
            if (c2Pending.latestKind === "milestone") {
              trace.push("C1:approve-milestone");
              c2MilestoneReviewed = true;
              await port.review(tool, {
                orderId: c2Order.id, attempt: c2Order.attempt, reportId: rep.id,
                reportSeq: rep.seq, expectedRevision: c2Order.revision,
              }, {
                kind: "approve",
                reason: "阶段交付达标，请整理最终交付。",
              });
              return;
            }
            if (c2Pending.latestKind === "final") {
              trace.push("C1:accept-c2-final");
              await port.review(tool, {
                orderId: c2Order.id, attempt: c2Order.attempt, reportId: rep.id,
                reportSeq: rep.seq, expectedRevision: c2Order.revision,
              }, { kind: "accept" });
              return;
            }
          }
          if (!state.steps.length) {
            await port.updatePlan(tool, {
              handoff: { strategy: "交由后端子指挥官分模块落实，关键方案走多轮批阅" },
              goals: [{ id: "g1", title: "后端升级" }],
              steps: [{ id: "s1", goalId: "g1", needs: [], expected: "后端实现与验证", assigneeRef: refOf("C2") }],
            });
            return;
          }
          const s1 = state.steps[0]!;
          if (s1.status === "ready") {
            const receipt = await port.issueOrder(tool, "s1", "落实后端模块升级", criteria, { ...limits, maxDepth: 3 });
            c2OrderId = String(receipt.ref);
            trace.push("C1:delegate-c2");
            return;
          }
          if (s1.status === "accepted") {
            const c2RepId = team.snapshot().orders.get(c2OrderId)!.order.activeReportId!;
            trace.push("C1:submit-final");
            await port.report(tool, {
              kind: "final", final: true, summary: "后端子指挥官已通过多轮批阅并完成最终交付",
              proofs: [{ criterionId: "deliver", ref: c2RepId }],
            });
            return;
          }
          return;
        }

        // ── 子指挥官 C2：方案请示 → 读规范报冲突 → 趁等待先做 s_other → 收到回传做 s_impl → milestone → final ──
        if (actor.nodeUid === "C2") {
          if (taskMaterials?.some(m => m.ref === specRef && m.content.includes("方案 B"))) {
            c2SawSpecMaterial = true;
          }
          if (!state.steps.length) {
            await port.updatePlan(tool, {
              goals: [{ id: "cg1", title: "后端实施" }],
              steps: [
                { id: "s_impl", goalId: "cg1", needs: [], expected: "实现核心兼容性模块", assigneeRef: refOf("wC2") },
                { id: "s_other", goalId: "cg1", needs: [], expected: "完成外围文档与辅助部分", assigneeRef: refOf("wC2") },
              ],
            });
            return;
          }
          const archThread = turn.threads?.find(t => t.orderId === ctx.orderId && t.threadId === "th-arch");
          const sImpl = state.steps.find(s => s.id === "s_impl")!;
          const sOther = state.steps.find(s => s.id === "s_other")!;

          // 第 1 轮：发起方案请示
          if (!archThread) {
            trace.push("C2:propose-A-vs-B");
            await port.report(tool, {
              kind: "proposal", threadId: "th-arch", stepId: "s_impl",
              summary: "目前有两种实现方案，我倾向于 A。",
            });
            return;
          }
          // 第 2 轮：收到 C1 批改选 B + 文件柜规范后，在同一线程回报冲突
          if (archThread.status === "answered" && archThread.entries.length === 2) {
            trace.push("C2:report-conflict-same-thread");
            await port.report(tool, {
              kind: "help", threadId: "th-arch", inReplyTo: archThread.latestReportId, stepId: "s_impl",
              summary: "B 已开始推进，但发现规范与现有实现冲突。",
            });
            return;
          }
          // 第 3 轮：处于 escalated 等待上级确认期间，不阻塞，先推进 s_other！
          if (archThread.status === "escalated" && sOther.status === "ready") {
            trace.push("C2:run-s_other-while-escalated");
            c2RanOtherWhileEscalated = true;
            await port.runStep(tool, "s_other", {
              mode: "run_single_node", memberRef: refOf("wC2"),
              guidance: "主方案正在等待上级确认，先完成外围独立部分",
            });
            return;
          }
          if (sOther.status === "review" && sOther.execution?.kind === "run") {
            await port.reviewStep(tool, "s_other", sOther.execution.runId, { kind: "accept" });
            return;
          }
          // 第 4 轮：收到 C1 回传的最终答复后，启动 s_impl 并透传指导与规范
          if (archThread.status === "answered" && archThread.entries.length >= 4 && sImpl.status === "ready") {
            trace.push("C2:run-s_impl-with-relayed-guidance");
            await port.runStep(tool, "s_impl", {
              mode: "run_single_node", memberRef: refOf("wC2"),
              guidance: "按上级确认结论：兼容现有实现优先，通过适配层落地方案 B",
              references: [{ source: "vault", ref: specRef, purpose: "设计规范" }],
            });
            return;
          }
          if (sImpl.status === "review" && sImpl.execution?.kind === "run") {
            await port.reviewStep(tool, "s_impl", sImpl.execution.runId, { kind: "accept" });
            return;
          }
          // 第 5 轮：两步都验收后，先交一次阶段性交付（milestone）经 C1 批阅，再交 final
          const msThread = turn.threads?.find(t => t.orderId === ctx.orderId && t.threadId === "th-ms");
          if (sOther.status === "accepted" && sImpl.status === "accepted" && !msThread) {
            trace.push("C2:submit-milestone");
            await port.report(tool, {
              kind: "milestone", threadId: "th-ms",
              summary: "适配层与外围部分均已完成并自验，请阶段批阅",
              proofs: [{ criterionId: "deliver", ref: (sImpl.execution as { kind: "run"; runId: string }).runId }],
            });
            return;
          }
          if (msThread?.status === "answered" && sOther.status === "accepted" && sImpl.status === "accepted") {
            trace.push("C2:submit-final");
            await port.report(tool, {
              kind: "final", final: true, summary: "全部模块按上级确认方案交付完成",
              proofs: [
                { criterionId: "deliver", ref: (sImpl.execution as { kind: "run"; runId: string }).runId },
                { criterionId: "deliver", ref: (sOther.execution as { kind: "run"; runId: string }).runId },
              ],
            });
            return;
          }
        }
      });
      if (team.snapshot().orders.get(rootId)?.order.status === "awaiting_review") break;
      if (!count) await delay(15);
    }

    const snap = team.snapshot();
    const rootOrder = snap.orders.get(rootId)!.order;
    const c2Order = snap.orders.get(c2OrderId)!.order;
    assert.equal(rootOrder.status, "awaiting_review", `trace=${trace.join(" -> ")}`);
    assert.equal(c2Order.status, "accepted");
    assert.equal(c2Order.attempt, 1, "多轮讨论、冲突升级与阶段批阅不得消耗正式返工次数");
    assert.equal(c2SawSpecMaterial, true, "C2 必须读到 C1 在批阅中附带的文件柜设计规范正文");
    assert.equal(c2RanOtherWhileEscalated, true, "等待上级确认期间 C2 必须能并行推进 s_other");
    assert.equal(assistantSelfDecided, true, "AI 助手必须能自主判断并答复，不机械转发给用户");
    assert.equal(c1RelayedToC2, true, "C1 必须把上级答复沿原线程回传给 C2");
    assert.equal(c2MilestoneReviewed, true, "阶段性交付必须支持批阅并允许继续");
    assert.equal(
      [...snap.requests.values()].filter(r => r.recipient === "user").length,
      0,
      "可由 AI 助手自决的冲突不应打扰用户",
    );
    assert.ok(workerInputs.some(text => text.includes("通过适配层落地方案 B")), "runStep.guidance 必须直达工作 Agent");
    assert.ok(workerMaterials.some(list => list.some(item => item.includes(specRef))), "文件柜规范引用必须透传给工作 Agent");

    // 视图与工作日志完整留痕
    const view = team.view();
    const thArch = view.threads?.find(t => t.orderId === c2OrderId && t.threadId === "th-arch");
    assert.ok(thArch && thArch.entries.length >= 4, "governance.view.threads 必须投影完整多轮线程");

    // 用户最终签收
    const rootRep = snap.reports.get(rootOrder.activeReportId!)!;
    team.userReview("user-session", {
      orderId: rootId,
      expectedRevision: rootOrder.revision,
      idempotencyKey: "user-sign-org-loop",
      target: { orderId: rootId, attempt: rootOrder.attempt, reportId: rootRep.id, reportSeq: rootRep.seq, expectedRevision: rootOrder.revision },
      decision: { kind: "accept" },
    });
    assert.equal(team.snapshot().orders.get(rootId)?.order.status, "accepted");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("阶段 2 & 4 端到端：逐级升级至用户拍板 + 中途重启恢复 + 沿原问题链逐级回传自动恢复", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-org-restart-"));
  const agentDir = join(ws, "agent");
  const vault = new GlobalVaultStore(join(agentDir, "vault"));
  const hq = initJurisdictionCabinet(vault, {
    folder: "方解石项目/总指挥部文件柜", title: "总指挥部文件柜", kind: "headquarters", graphId: domain.rootGraphId,
  });
  const be = initJurisdictionCabinet(vault, {
    folder: "方解石项目/后端辖区文件柜", title: "后端辖区文件柜", kind: "jurisdiction", graphId: domain.rootGraphId,
  });
  seedOrgGraph(ws, hq.cabinet.id, be.cabinet.id);

  const openDaemon = () => createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    vaultDir: join(agentDir, "vault"),
    port: 0,
    modelService: null,
    governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute(req) { return { content: `OK:${node.uid}:${req.input.slice(0, 60)}` }; },
          refresh() {}, async reset() {}, dispose() {},
        };
      },
    },
  });

  let daemon = await openDaemon();
  try {
    let team = await daemon.teams.forDomain(domain);
    const deadline = Date.now() + 180_000;
    const { orderId: rootId } = team.start("th-restart", {
      objective: "确认产品方向并完成模块交付",
      criteria, limits, deadlineMs: deadline, mode: "bounded", policy,
      idempotencyKey: "start-restart-esc",
    });

    let serial = 0;
    const call = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: `rs-${++serial}` });
    let c1Id = "";
    let c2Id = "";
    let userReqId = "";

    // 第一半程：C2 遇用户真实意图分歧 → C1 升级给 AI 助手 → AI 助手整理备选方案与推荐意见提交用户
    for (let tick = 0; tick < 80; tick++) {
      await team.dispatch(async (turn) => {
        const { ctx, port, state, members, children, reports, pendingChildThreads } = turn;
        const tool = call(ctx);
        const refOf = (uid: string) => members.find(m => m.key.nodeUid === uid)!.memberRef;
        if (ctx.actor.kind === "assistant") {
          const c1Pending = pendingChildThreads?.find(t => t.orderId === c1Id);
          if (c1Pending && !userReqId) {
            const c1Order = children.find(o => o.id === c1Id)!;
            const rep = reports.find(r => r.id === c1Pending.latestReportId)!;
            await port.review(tool, {
              orderId: c1Order.id, attempt: c1Order.attempt, reportId: rep.id,
              reportSeq: rep.seq, expectedRevision: c1Order.revision,
            }, {
              kind: "hold_escalated",
              reason: "该问题涉及用户对收费策略的真实意图，已提交用户拍板。",
              escalate: { kind: "proposal", summary: "请用户确认：是否保留免费档位？（备选：A 保留 / B 取消；推荐 A）" },
            });
            const req = [...team.snapshot().requests.values()].find(r => r.recipient === "user" && r.state === "pending");
            if (req) userReqId = req.id;
            return;
          }
          if (!state.steps.length) {
            await port.updatePlan(tool, {
              goals: [{ id: "g", title: "总交付" }],
              steps: [{ id: "s", goalId: "g", needs: [], expected: "总交付", assigneeRef: refOf("C1") }],
            });
            return;
          }
          if (state.steps[0]!.status === "ready") {
            const r = await port.issueOrder(tool, "s", "推进交付", criteria, { ...limits, maxDepth: 4 });
            c1Id = String(r.ref);
            return;
          }
        }
        if (ctx.actor.kind === "commander" && ctx.actor.nodeUid === "C1") {
          const c2Pending = pendingChildThreads?.find(t => t.orderId === c2Id);
          if (c2Pending) {
            const c2Order = children.find(o => o.id === c2Id)!;
            const rep = reports.find(r => r.id === c2Pending.latestReportId)!;
            await port.review(tool, {
              orderId: c2Order.id, attempt: c2Order.attempt, reportId: rep.id,
              reportSeq: rep.seq, expectedRevision: c2Order.revision,
            }, {
              kind: "hold_escalated",
              reason: "涉及产品定位，我向上级 AI 助手确认。",
              escalate: { kind: "proposal", summary: "产品收费策略需确认是否保留免费档位。" },
            });
            return;
          }
          if (!state.steps.length) {
            await port.updatePlan(tool, {
              handoff: { strategy: "先向用户确认收费策略", decision: "等待高层拍板后实现" },
              goals: [{ id: "g", title: "子交付" }],
              steps: [{ id: "s", goalId: "g", needs: [], expected: "后端实现", assigneeRef: refOf("C2") }],
            });
            return;
          }
          if (state.steps[0]!.status === "ready") {
            const r = await port.issueOrder(tool, "s", "实现收费模块", criteria, { ...limits, maxDepth: 3 });
            c2Id = String(r.ref);
            return;
          }
        }
        if (ctx.actor.kind === "commander" && ctx.actor.nodeUid === "C2") {
          if (!state.steps.length) {
            await port.updatePlan(tool, {
              goals: [{ id: "g", title: "实现" }],
              steps: [{ id: "s_bill", goalId: "g", needs: [], expected: "收费逻辑", assigneeRef: refOf("wC2") }],
            });
            return;
          }
          const th = turn.threads?.find(t => t.orderId === ctx.orderId && t.threadId === "th-bill");
          if (!th) {
            await port.report(tool, {
              kind: "proposal", threadId: "th-bill", stepId: "s_bill",
              summary: "收费逻辑涉及是否保留免费档位，超出技术职责请示上级。",
            });
            return;
          }
        }
      });
      if (userReqId) break;
      await delay(10);
    }
    assert.ok(userReqId, "涉及用户真实意图时 AI 助手必须能原子生成发给用户的待决请示");

    // ── 模拟中途彻底重启 daemon ──
    await daemon.close();
    daemon = await openDaemon();
    team = await daemon.teams.forDomain(domain);
    await team.recover();

    // 重启后验证待决请示与线程完整恢复
    const viewAfterRestart = team.view();
    const pendingUserReq = viewAfterRestart.requests.find(r => r.id === userReqId);
    assert.ok(pendingUserReq && pendingUserReq.state === "pending" && pendingUserReq.recipient === "user");
    const rootOrderBeforeAnswer = team.snapshot().orders.get(rootId)!.order;

    // 用户答复：采用方案 A（保留免费档位）
    team.userResolve("user-session", {
      orderId: rootId,
      expectedRevision: rootOrderBeforeAnswer.revision,
      idempotencyKey: "user-answer-billing",
      resolution: {
        requestId: userReqId,
        expectedRequestRevision: pendingUserReq.revision,
        digest: pendingUserReq.digest,
        outcome: "answer",
        reason: "用户确认：保留免费档位，按方案 A 实现。",
      },
    });

    // 第二半程：重启后自动逐级回传（助手 → C1 → C2）并由 C2 完成执行与最终交付
    let assistantSawReturnedEscalation = false;
    let c1SawReturnedEscalation = false;
    let c1SawHandoffAfterRestart = false;
    for (let tick = 0; tick < 100; tick++) {
      const count = await team.dispatch(async (turn) => {
        const { ctx, port, state, members, children, reports, pendingChildThreads, returnedEscalations } = turn;
        const tool = call(ctx);
        const refOf = (uid: string) => members.find(m => m.key.nodeUid === uid)!.memberRef;
        if (ctx.actor.kind === "assistant") {
          const ret = returnedEscalations?.[0];
          if (ret && ret.childOrderId === c1Id) {
            assistantSawReturnedEscalation = true;
            const c1Order = children.find(o => o.id === c1Id)!;
            const rep = reports.find(r => r.id === ret.childReportId)!;
            await port.review(tool, {
              orderId: c1Order.id, attempt: c1Order.attempt, reportId: rep.id,
              reportSeq: rep.seq, expectedRevision: c1Order.revision,
            }, { kind: "answer", reason: ret.answer });
            return;
          }
          const c1Final = children.find(o => o.status === "awaiting_review" && o.activeReportId);
          if (c1Final) {
            const rep = reports.find(r => r.id === c1Final.activeReportId)!;
            await port.review(tool, {
              orderId: c1Final.id, attempt: c1Final.attempt, reportId: rep.id,
              reportSeq: rep.seq, expectedRevision: c1Final.revision,
            }, { kind: "accept" });
            return;
          }
          if (state.steps[0]?.status === "accepted") {
            const c1Rep = team.snapshot().orders.get(c1Id)!.order.activeReportId!;
            await port.report(tool, {
              kind: "final", final: true, summary: "已按用户确认的方案 A 完成交付",
              proofs: [{ criterionId: "deliver", ref: c1Rep }],
            });
            return;
          }
        }
        if (ctx.actor.kind === "commander" && ctx.actor.nodeUid === "C1") {
          if (state.handoff?.note.strategy?.includes("确认收费策略")) c1SawHandoffAfterRestart = true;
          const ret = returnedEscalations?.[0];
          if (ret && ret.childOrderId === c2Id) {
            c1SawReturnedEscalation = true;
            const c2Order = children.find(o => o.id === c2Id)!;
            const rep = reports.find(r => r.id === ret.childReportId)!;
            await port.review(tool, {
              orderId: c2Order.id, attempt: c2Order.attempt, reportId: rep.id,
              reportSeq: rep.seq, expectedRevision: c2Order.revision,
            }, { kind: "answer", reason: ret.answer });
            return;
          }
          const c2Final = pendingChildThreads?.find(t => t.orderId === c2Id && t.latestKind === "final");
          if (c2Final) {
            const c2Order = children.find(o => o.id === c2Id)!;
            const rep = reports.find(r => r.id === c2Final.latestReportId)!;
            await port.review(tool, {
              orderId: c2Order.id, attempt: c2Order.attempt, reportId: rep.id,
              reportSeq: rep.seq, expectedRevision: c2Order.revision,
            }, { kind: "accept" });
            return;
          }
          if (state.steps[0]?.status === "accepted") {
            const c2Rep = team.snapshot().orders.get(c2Id)!.order.activeReportId!;
            await port.report(tool, {
              kind: "final", final: true, summary: "子级按方案 A 交付完成",
              proofs: [{ criterionId: "deliver", ref: c2Rep }],
            });
            return;
          }
          await port.updatePlan(tool, {
            handoff: { strategy: "先向用户确认收费策略", next: "等待 AI 助手与用户答复后回传 C2" },
          });
          return;
        }
        if (ctx.actor.kind === "commander" && ctx.actor.nodeUid === "C2") {
          const th = turn.threads?.find(t => t.orderId === ctx.orderId && t.threadId === "th-bill");
          const sBill = state.steps[0]!;
          if (th?.status === "escalated" && !state.handoff?.note.next?.includes("等待上级确认")) {
            await port.updatePlan(tool, {
              handoff: { next: "等待上级确认 th-bill 后再实现 s_bill" },
            });
            return;
          }
          if (th?.status === "answered" && sBill.status === "ready") {
            await port.runStep(tool, "s_bill", {
              mode: "run_single_node", memberRef: refOf("wC2"),
              guidance: "按用户最终确认的方案 A（保留免费档位）实现",
            });
            return;
          }
          if (sBill.status === "review" && sBill.execution?.kind === "run") {
            await port.reviewStep(tool, "s_bill", sBill.execution.runId, { kind: "accept" });
            return;
          }
          if (sBill.status === "accepted") {
            await port.report(tool, {
              kind: "final", final: true, summary: "已按用户拍板方案 A 完成实现",
              proofs: [{ criterionId: "deliver", ref: (sBill.execution as { kind: "run"; runId: string }).runId }],
            });
            return;
          }
        }
      });
      if (team.snapshot().orders.get(rootId)?.order.status === "awaiting_review") break;
      if (!count) await delay(15);
    }

    assert.equal(assistantSawReturnedEscalation, true, "重启后用户答复必须触发助手 returnedEscalations");
    assert.equal(c1SawReturnedEscalation, true, "助手回传后必须触发总指挥官 returnedEscalations");
    assert.equal(c1SawHandoffAfterRestart, true, "重启后总指挥官必须保留之前的统筹交接记忆");
    assert.equal(team.snapshot().orders.get(rootId)?.order.status, "awaiting_review");
    assert.equal(team.snapshot().orders.get(c2Id)?.order.status, "accepted");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("AI 助手 governance_request 用户代理请示工具：附备选与推荐请示用户，并拒绝伪造身份字段", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-org-user-req-"));
  const agentDir = join(ws, "agent");
  const vault = new GlobalVaultStore(join(agentDir, "vault"));
  const hq = initJurisdictionCabinet(vault, { folder: "proj/hq", title: "HQ", kind: "headquarters", graphId: domain.rootGraphId });
  const be = initJurisdictionCabinet(vault, { folder: "proj/be", title: "BE", kind: "jurisdiction", graphId: domain.rootGraphId });
  seedOrgGraph(ws, hq.cabinet.id, be.cabinet.id);

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    vaultDir: join(agentDir, "vault"),
    port: 0,
    modelService: null,
    governancePump: false,
  });
  try {
    const team = await daemon.teams.forDomain(domain);
    const { orderId: rootId } = team.start("th-proxy", {
      objective: "评估产品收费策略",
      criteria, limits, deadlineMs: Date.now() + 60_000, mode: "bounded", policy,
      idempotencyKey: "start-proxy-tool",
    });

    let capturedReqId = "";
    await team.dispatch(async (turn) => {
      const tools = buildAssistantGovernanceTools({
        host: daemon.governance.assistantHost("th-proxy", domain),
        threadId: "th-proxy",
        turnId: "turn-proxy-1",
        claim: {
          ctx: turn.ctx,
          port: turn.port,
          state: turn.state,
          messages: turn.messages,
          members: turn.members,
          children: turn.children,
          reports: turn.reports,
          requests: turn.requests,
          threads: turn.threads,
          pendingChildThreads: turn.pendingChildThreads,
          returnedEscalations: turn.returnedEscalations,
          actionId: (toolName: string, callId: string) => `proxy-${toolName}-${callId}`,
        },
      });
      const reqTool = tools.find((item) => item.name === "governance_request")!;
      assert.ok(reqTool, "治理回合必须暴露 governance_request 工具");

      // 伪造身份字段必须被拒绝且不消耗本回合写入额度
      const forged = await reqTool.execute("tc-forged", {
        reason: "尝试越权",
        question: "越权问题",
        recipient: "user",
      } as never, undefined as never, undefined as never, {} as never);
      const forgedText = JSON.stringify(forged.content);
      assert.match(forgedText, /ERROR|未允许的字段/);

      // 伪造不存在的下级 escalatedFrom 必须被端口安全校验拒绝且不消耗写入额度
      const forgedEsc = await reqTool.execute("tc-forged-esc", {
        reason: "尝试关联不存在的子任务",
        question: "越权问题",
        escalatedFrom: { orderId: "non-existent-child", threadId: "th-bill" },
      } as never, undefined as never, undefined as never, {} as never);
      assert.match(JSON.stringify(forgedEsc.content), /直属子任务/);

      // 合法请示：带备选方案与推荐意见直接请示用户
      const ok = await reqTool.execute("tc-valid", {
        reason: "涉及商业模式决策，超出助手代理边界",
        question: "新版本是否保留免费档位？",
        options: ["A：保留免费档位", "B：仅保留付费档位"],
        recommendation: "推荐 A，有利于拉新与生态扩散",
      } as never, undefined as never, undefined as never, {} as never);
      const rawText = (ok.content[0] as { text: string }).text;
      assert.ok(!rawText.startsWith("ERROR:"), `governance_request 失败: ${rawText}`);
      const parsed = JSON.parse(rawText);
      assert.equal(parsed.ok, true);
      capturedReqId = String(parsed.receipt.ref);
    });

    assert.ok(capturedReqId);
    const req = team.snapshot().requests.get(capturedReqId);
    assert.ok(req);
    assert.equal(req.orderId, rootId);
    assert.equal(req.recipient, "user");
    assert.equal(req.input.kind, "support");
    if (req.input.kind === "support") {
      assert.deepEqual(req.input.options, ["A：保留免费档位", "B：仅保留付费档位"]);
      assert.match(req.input.recommendation ?? "", /推荐 A/);
    }
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("多级子指挥官（L1→L2）自动继承根助手线程的 modelOverride", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-org-model-override-"));
  const agentDir = join(ws, "agent");
  const vault = new GlobalVaultStore(join(agentDir, "vault"));
  const hq = initJurisdictionCabinet(vault, { folder: "proj/hq", title: "HQ", kind: "headquarters", graphId: domain.rootGraphId });
  const be = initJurisdictionCabinet(vault, { folder: "proj/be", title: "BE", kind: "jurisdiction", graphId: domain.rootGraphId });
  seedOrgGraph(ws, hq.cabinet.id, be.cabinet.id);

  const observedOverrides: Record<string, { provider?: string; model?: string } | undefined> = {};
  let daemonRef: Awaited<ReturnType<typeof createCalciteDaemon>> | undefined;
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    vaultDir: join(agentDir, "vault"),
    port: 0,
    modelService: null,
    governancePump: false,
    executorFactory: {
      async create(node, ctx) {
        return {
          nodeUid: node.uid,
          async execute(req) {
            const govTurn = daemonRef!.governance.governanceTurn({ node, ctx, request: req });
            if (govTurn) {
              observedOverrides[node.uid] = govTurn.modelOverride;
              const members = await govTurn.port.inspectScope(govTurn.ctx);
              const refOf = (uid: string) => members.find(m => m.key.nodeUid === uid)!.memberRef;
              if (node.uid === "C1") {
                if (!govTurn.snapshot?.steps.length) {
                  await govTurn.port.updatePlan({ ...govTurn.ctx, actionId: `mo-c1-plan-${govTurn.ctx.lease}` }, {
                    goals: [{ id: "g1", title: "委派二级" }],
                    steps: [{ id: "s1", goalId: "g1", needs: [], expected: "二级执行", assigneeRef: refOf("C2") }],
                  });
                } else {
                  await govTurn.port.issueOrder({ ...govTurn.ctx, actionId: `mo-c1-issue-${govTurn.ctx.lease}` }, "s1", "二级子任务", criteria, { ...limits, maxDepth: 3 });
                }
              } else if (node.uid === "C2") {
                await govTurn.port.updatePlan({ ...govTurn.ctx, actionId: `mo-c2-plan-${govTurn.ctx.lease}` }, {
                  handoff: { strategy: "收到并验证模型继承" },
                });
              }
            }
            return { content: `ok:${node.uid}` };
          },
          refresh() {}, async reset() {}, dispose() {},
        };
      },
    },
  });
  daemonRef = daemon;
  try {
    // 注入带 threadModelOverride 的最小助手桩，模拟前端在根线程 th-mo 上切换的模型
    const expectedOverride = { provider: "anthropic", model: "claude-sonnet-test" };
    daemon.governance.attachAssistant({
      isThreadBusy: () => false,
      ensureGovernance: async () => true,
      handleGovernanceTurn: async () => {},
      abortTurn: () => {},
      threadModelOverride: (tid: string) => (tid === "th-mo" ? expectedOverride : undefined),
    } as never);

    const team = await daemon.teams.forDomain(domain);
    team.start("th-mo", {
      objective: "验证 L1 与 L2 模型覆盖继承",
      criteria, limits, deadlineMs: Date.now() + 60_000, mode: "bounded", policy,
      idempotencyKey: "start-mo",
    });

    // 先由根助手开计划并委派给 C1（发单后立即交由 GovernanceRuntime 驱动 L1/L2）
    let seq = 0;
    let c1Issued = false;
    for (let i = 0; i < 4 && !c1Issued; i++) {
      await team.dispatch(async (turn) => {
        if (turn.ctx.actor.kind !== "assistant") return;
        const tool = { ...turn.ctx, actionId: `mo-a-${++seq}` };
        const refOf = (uid: string) => turn.members.find(m => m.key.nodeUid === uid)!.memberRef;
        if (!turn.state.steps.length) {
          await turn.port.updatePlan(tool, {
            goals: [{ id: "g", title: "总任务" }],
            steps: [{ id: "s", goalId: "g", needs: [], expected: "交给 C1", assigneeRef: refOf("C1") }],
          });
        } else if (turn.state.steps[0]!.status === "ready") {
          await turn.port.issueOrder(tool, "s", "推进并转派给 C2", criteria, { ...limits, maxDepth: 4 });
          c1Issued = true;
        }
      });
    }

    // 通过 GovernanceRuntime 真实调度驱动 C1（计划 + 委派）与 C2（领取并验证 modelOverride）
    const assistantHost = daemon.governance.assistantHost("th-mo", domain);
    for (let step = 0; step < 8; step++) {
      await assistantHost.dispatch(async () => {});
      if (observedOverrides.C1 && observedOverrides.C2) break;
    }

    assert.deepEqual(observedOverrides.C1, expectedOverride, "L1 指挥官必须继承根助手的 modelOverride");
    assert.deepEqual(observedOverrides.C2, expectedOverride, "L2 二级子指挥官必须沿 parent 链继承根助手的 modelOverride");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});
