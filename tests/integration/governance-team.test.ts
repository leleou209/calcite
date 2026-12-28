import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import type { Governance as G, GraphTopologyDef } from "@calcite/contract";

const domain = { rootGraphId: "team", branchId: "main" };
const debug = process.env.CALCITE_TEST_TRACE === "1";
function who(endpoint: G.Endpoint | "user"): string {
  return endpoint === "user" ? "user" : endpoint.kind === "assistant" ? "assistant" : endpoint.nodeUid;
}

function seedGraph(ws: string): void {
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: domain.rootGraphId, name: "team", version: 1, profileTags: [],
    maxLoopCount: 3, blackboard: {}, edges: {}, nodes: {},
  };
  for (const id of ["A", "B"]) {
    graph.nodes[id] = {
      uid: id, primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
      overrides: { authority: { role: "commander", commanderId: id, level: id === "A" ? 1 : 2,
        ...(id === "A" ? {} : { parentCommanderId: "A" }) } },
    };
    const uid = "w" + id;
    graph.nodes[uid] = {
      uid, primitive: "worker", prefabId: "builtin:reader", lifecycle: "active", execMode: "active",
      overrides: { label: uid, authority: { role: "worker", ownerCommanderId: id }, tools: [], toolMode: "none",
        snapshotBeforeRun: false },
    };
  }
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
}

const readerOnly: Omit<G.Policy, "revision"> = {
  allowedPrefabIds: ["builtin:reader"], allowCreation: true, allowDelegation: true, humanFinalReview: false,
};
const criteria = [{ id: "proof", text: "evidence" }];
const limits: G.Limits = { costMicros: 1000, maxDepth: 3, maxNodes: 8, parallelism: 2, maxAttempts: 3, maxIdleTurns: 6 };
const deadline = Date.now() + 180_000;

test("bounded organization commits real graph changes, funds child budgets from the parent and rejects self approval", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-team-bounded-"));
  const calls: string[] = [];
  const workerRoles: string[] = [];
  const start = () => createCalciteDaemon({ workspaceDir: ws, agentDir: join(ws, "agent"), port: 0,
    modelService: null, governancePump: false, executorFactory: { async create(node) { return { nodeUid: node.uid,
      async execute() {
        calls.push(node.uid);
        if (node.uid === "wA") workerRoles.push(node.config.persona);
        return { content: "evidence " + node.uid };
      },
      refresh() {}, async reset() {}, dispose() {} }; } } });
  seedGraph(ws);
  let daemon = await start();
  try {
    const team = await daemon.teams.forDomain(domain);
    const issuer: G.Endpoint = { ...domain, kind: "assistant", threadId: "fixture" };
    team.issue("root", "fixture", "A", "organize", criteria, limits, deadline, readerOnly);

    let serial = 0;
    const tool = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: "t" + (++serial) });
    const events: string[] = [];
    let organizeRef: string | undefined;
    let selfApprove = "";
    let stepRevisionAfter: G.Revision | undefined;
    let parentBalance: G.Balance | undefined;
    let childAuthorized = -1;
    let filed = false;
    const dump = (label: string) => {
      const s = team.snapshot();
      console.error(label, [...s.orders.values()].map(w => `${w.order.id.slice(0, 5)}:${w.order.parent ? "child" : "root"}:${w.order.status}${w.order.hold ? "/" + w.order.hold : ""}:${w.steps.map(x => x.id + "=" + x.status).join(",")}`).join(" | "),
        "msgs=" + s.messages.size, "requests=" + [...s.requests.values()].map(r => r.state + "/" + who(r.requester)).join(","),
        "effects=" + [...s.effects.values()].map(e => `${e.kind}:${e.effectId}@${e.orderId.slice(0, 5)}` +
          (e.kind === "run" ? "->" + e.request.target.nodeUid + "/" + e.request.stepId : "")).join(","),
        "results=" + [...s.results.values()].map(r => r.state + "/" + r.effectId + (r.state === "failed" || r.state === "unknown" ? "(" + r.reason + ")" : "")).join(","),
        "calls=" + calls.join(","), "trace=" + events.slice(-24).join(","));
    };

    for (let turn = 0; turn < 160; turn++) {
      const count = await team.dispatch(async ({ ctx, port, state, members, reports, children, requests }) => {
        const call = tool(ctx);
        const self = ctx.actor.kind === "commander" ? ctx.actor.nodeUid : "";
        const ref = (uid: string) => members.find(m => m.key.nodeUid === uid)!.memberRef;
        const work = (id: string, uid: string, needs: string[] = []) =>
          ({ id, goalId: "g", needs, expected: "proof", assigneeRef: ref(uid) });

        if (self === "A") {
          if (!state.steps.length) {
            events.push("A:plan");
            await port.updatePlan(call, { goals: [{ id: "g", title: "organize" }],
              steps: [work("s1", "B"), work("s2", "wA", ["s1"])] });
            return;
          }
          const pending = requests.find(r => r.state === "pending" &&
            r.requester !== "user" && r.requester.kind === "commander" && r.requester.nodeUid === "B");
          if (pending) {
            events.push("A:approve");
            await port.resolveRequest(call, { requestId: pending.id, expectedRequestRevision: pending.revision,
              digest: pending.digest, outcome: "approve", reason: "同意增额" });
            const after = team.snapshot();
            parentBalance = after.ledger.accounts.get("root");
            childAuthorized = after.ledger.accounts.get(children[0]!.id)?.authorized ?? -1;
            return;
          }
          if (!organizeRef) {
            events.push("A:organize");
            const capabilities = await port.listCapabilities(ctx, "builtin:reader");
            assert.equal(capabilities.length, 1);
            const capability = capabilities[0]!;
            assert.ok(capability.allowedBindings.includes("thinkingLevel"));
            assert.ok(capability.inputs.length > 0 && capability.outputs.length > 0);
            const receipt = await port.organizeScope(call, [
              { kind: "configure", ref: ref("wA"), inputBindings: { persona: "长期审查", thinkingLevel: "low", maxTokens: "1024" } },
              { kind: "create", ref: "helper", prefabId: capability.prefabId, purpose: "并行核验" },
              { kind: "wire", from: ref("wA"), outPort: capability.outputs[0]!,
                to: "helper", inPort: capability.inputs[0]! },
            ]);
            assert.equal(receipt.outcome, "pending");
            organizeRef = receipt.ref;
            return;
          }
          if (!stepRevisionAfter) {
            events.push("A:checkRevision");
            stepRevisionAfter = state.steps.find(s => s.id === "s2")?.graphRevision;
            if (!stepRevisionAfter) return; // 图效果尚未落图，等下一次唤醒
          }
          const child = children.find(c => c.status === "awaiting_review");
          if (child) {
            events.push("A:reviewChild");
            const report = reports.find(x => x.id === child.activeReportId)!;
            await port.review(call, { orderId: child.id, attempt: report.attempt, reportId: report.id,
              reportSeq: report.seq, expectedRevision: child.revision }, { kind: "accept" });
            return;
          }
          const ready = state.steps.find(s => s.status === "ready");
          if (ready) {
            events.push("A:ready:" + ready.id);
            if (ready.assignee.kind === "commander") {
              await port.issueOrder(call, ready.id, "核验子任务", criteria, { ...limits, costMicros: 300, maxDepth: 2 });
            } else {
              const [worker] = await port.inspectScope(ctx, ref("wA"));
              assert.equal(worker?.tuning?.defaults.persona, "长期审查");
              assert.equal(worker?.tuning?.defaults.maxTokens, 1024);
              await port.runStep(call, ready.id, { mode: "run_single_node", memberRef: ref("wA"),
                temporary: { persona: "本次专项审查", thinkingLevel: "high" } });
            }
            return;
          }
          const review = state.steps.find(s => s.status === "review");
          if (review?.execution?.kind === "run") {
            events.push("A:reviewStep:" + review.id);
            await port.reviewStep(call, review.id, review.execution.runId, { kind: "accept" });
            return;
          }
          if (state.steps.some(s => s.status === "running")) {
            events.push("A:wait");
            await port.wait(call, state.steps.filter(s => s.status === "running").map(s => s.id), deadline - 1000);
            return;
          }
          events.push("A:report");
          const last = state.steps.at(-1)!.execution;
          assert.ok(last?.kind === "run");
          await port.report(call, { final: true, summary: "完成组织与核验",
            proofs: [{ criterionId: "proof", ref: last.runId }] });
          return;
        }

        // B：先规划，再申请预算并确认不能自批，随后执行并交付。
        if (!state.steps.length) {
          await port.updatePlan(call, { goals: [{ id: "g", title: "verify" }], steps: [work("b1", "wB")] });
          return;
        }
        const own = requests.find(r => r.state === "pending" && r.orderId === state.order.id);
        if (!filed && state.steps.length) {
          filed = true;
          const filedReceipt = await port.requestSupport(call, { kind: "budget", reason: "额度不足", stepId: "b1",
            additionalMicros: 200 });
          const record = team.snapshot().requests.get(String(filedReceipt.ref))!;
          try {
            await port.resolveRequest({ ...ctx, actionId: "self-" + serial },
              { requestId: record.id, expectedRequestRevision: record.revision, digest: record.digest,
                outcome: "approve", reason: "自批" });
            selfApprove = "unexpected";
          } catch (err) {
            selfApprove = (err as Error).message;
          }
          return;
        }
        void own;
        const ready = state.steps.find(s => s.status === "ready");
        if (ready) {
          await port.runStep(call, ready.id, { mode: "run_single_node", memberRef: ref("wB") });
          return;
        }
        const review = state.steps.find(s => s.status === "review");
        if (review?.execution?.kind === "run") {
          await port.reviewStep(call, review.id, review.execution.runId, { kind: "accept" });
          return;
        }
        const last = state.steps.at(-1)!.execution;
        assert.ok(last?.kind === "run");
        await port.report(call, { final: true, summary: "核验完成", proofs: [{ criterionId: "proof", ref: last.runId }] });
      });
      const state = team.snapshot();
      if (debug && turn % 20 === 0) dump("turn " + turn);
      if (state.orders.get("root")?.order.status === "awaiting_review") break;
      if (!count) await delay(20);
    }
    if (debug) dump("final");

    const final = team.snapshot();
    assert.equal(final.orders.get("root")?.order.status, "awaiting_review");
    assert.ok(events.includes("A:organize") && events.includes("A:approve"));
    assert.match(selfApprove, /直属下级/);
    assert.ok(stepRevisionAfter, "graph effect should refresh pending step baselines");
    assert.ok(stepRevisionAfter.minorSeq > 0);

    // 预算由直属上级出资：父账户预留增加、子账户授权增加，账目总额不增发。
    assert.equal(parentBalance?.available, 500);
    assert.equal(parentBalance?.reserved, 500);
    assert.equal(childAuthorized, 500);

    // 真实落图：新节点归属 A，连线指向 wA，提交回执已写入。
    const graph = new GraphPackageStore(ws).loadTopology(domain.rootGraphId)!;
    const helper = graph.nodes["n_helper"];
    assert.deepEqual(workerRoles, ["本次专项审查"]);
    assert.equal(graph.nodes.wA!.overrides.persona, "长期审查");
    assert.equal(graph.nodes.wA!.overrides.thinkingLevel, "low");
    assert.ok(helper, "created node must exist in the graph");
    assert.equal((helper.overrides.authority as { ownerCommanderId?: string } | undefined)?.ownerCommanderId, "A");
    assert.ok(Object.values(graph.edges).some(edge => edge.from === "wA" && edge.to === "n_helper"));
    const organizeResult = final.results.get(organizeRef!);
    assert.equal(organizeResult?.state, "committed");

    const root = final.orders.get("root")!.order;
    const rootReport = final.reports.get(root.activeReportId!)!;
    team.reviewRoot(issuer, { target: { orderId: "root", attempt: 1, reportId: rootReport.id,
      reportSeq: rootReport.seq, expectedRevision: root.revision }, decision: { kind: "accept" } });
    assert.equal(team.snapshot().orders.get("root")?.order.status, "accepted");
    assert.deepEqual(calls.sort(), ["wA", "wB"]);
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("proposal mode only files a previewed request, approves the exact diff once, and survives restart", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-team-proposal-"));
  const start = () => createCalciteDaemon({ workspaceDir: ws, agentDir: join(ws, "agent"), port: 0,
    modelService: null, governancePump: false, executorFactory: { async create(node) { return { nodeUid: node.uid,
      async execute() { return { content: "ok " + node.uid }; }, refresh() {}, async reset() {}, dispose() {} }; } } });
  seedGraph(ws);
  let daemon = await start();
  try {
    let team = await daemon.teams.forDomain(domain);
    const issuer: G.Endpoint = { ...domain, kind: "assistant", threadId: "fixture" };
    team.issue("root", "fixture", "A", "proposal", criteria, { ...limits, maxIdleTurns: 40 }, deadline, readerOnly, "proposal");

    let serial = 0;
    const tool = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: "t" + (++serial) });
    let proposals = 0;
    let forbidden = "";
    let staleError = "";
    let followedUp = false;
    const refs: string[] = [];
    const trace: string[] = [];
    const dump = (label: string) => {
      const s = team.snapshot();
      console.error(label, [...s.orders.values()].map(w => `${w.order.id.slice(0, 5)}:${w.order.parent ? "child" : "root"}:${w.order.status}${w.order.hold ? "/" + w.order.hold : ""}:${w.steps.map(x => x.id + "=" + x.status).join(",")}`).join(" | "),
        "requests=" + [...s.requests.values()].map(r => r.state + "/" + who(r.requester)).join(","),
        "previews=" + s.previews.size,
        "effects=" + [...s.effects.values()].map(e => e.kind + ":" + e.effectId + "@" + e.orderId.slice(0, 5)).join(","),
        "results=" + [...s.results.values()].map(r => r.state + "/" + r.effectId + (r.state === "failed" || r.state === "unknown" ? "(" + r.reason + ")" : "")).join(","),
        "trace=" + trace.slice(-20).join(","));
    };

    for (let turn = 0; turn < 160; turn++) {
      const count = await team.dispatch(async ({ ctx, port, state, members, children, requests, messages }) => {
        const call = tool(ctx);
        const self = ctx.actor.kind === "commander" ? ctx.actor.nodeUid : "";
        const ref = (uid: string) => members.find(m => m.key.nodeUid === uid)!.memberRef;
        if (self === "A") {
          if (!state.steps.length) {
            trace.push("A:plan");
            await port.updatePlan(call, { goals: [{ id: "g", title: "diffuse" }],
              steps: [{ id: "s1", goalId: "g", needs: [], expected: "proof", assigneeRef: ref("B") }] });
            return;
          }
          const ready = state.steps.find(s => s.status === "ready");
          if (ready) {
            trace.push("A:issue");
            await port.issueOrder(call, ready.id, "建工作节点", criteria,
              { ...limits, costMicros: 300, maxDepth: 2, maxIdleTurns: 40 });
            return;
          }
          const pending = requests.filter(r => r.state === "pending" && r.recipient !== "user" &&
            r.recipient.kind === "commander" && r.recipient.nodeUid === "A" &&
            r.requester !== "user" && r.requester.kind === "commander" && r.requester.nodeUid === "B");
          // 两份提案都落库后才批准第一份：第二份必然绑定同一基线，随后过期。
          const graphRequests = [...team.snapshot().requests.values()].filter(r => r.input.kind === "graph");
          const graphPending = pending.filter(r => r.input.kind === "graph");
          if (graphPending.length && graphRequests.length >= 2) {
            const target = graphPending[0]!;
            trace.push("A:resolve:" + target.id.slice(0, 8));
            try {
              await port.resolveRequest(call, { requestId: target.id, expectedRequestRevision: target.revision,
                digest: target.digest, outcome: "approve", reason: "批准该差异" });
              refs.push(target.id);
            } catch (err) {
              staleError = (err as Error).message;
              trace.push("A:stale");
              await port.wait(call, state.steps.filter(s => s.status === "running").map(s => s.id), deadline - 1000);
            }
            return;
          }
          if (children.some(c => c.status === "awaiting_review")) return;
          const running = state.steps.filter(s => s.status === "running");
          if (running.length) {
            await port.wait(call, running.map(s => s.id), Math.min(deadline - 1000, Date.now() + 250));
          }
          return;
        }

        // B：先确认越权批次不会被转成申请，再提交两份预演。
        if (!state.steps.length) {
          const before = team.snapshot().requests.size;
          const capabilities = await port.listCapabilities(ctx, "builtin:engineer");
          assert.equal(capabilities.length, 0, "engineer must not be listed for a reader-only policy");
          try {
            await port.organizeScope(call, [{ kind: "create", ref: "x", prefabId: "builtin:engineer", purpose: "越权" }]);
            forbidden = "unexpected";
          } catch (err) {
            forbidden = (err as Error).message;
          }
          assert.equal(team.snapshot().requests.size, before);
          await port.updatePlan({ ...ctx, actionId: "plan-" + serial },
            { goals: [{ id: "g", title: "verify" }], steps: [{ id: "b1", goalId: "g", needs: [],
              expected: "proof", assigneeRef: ref("wB") }] });
          return;
        }
        if (proposals < 2 && !state.steps.some(s => s.status === "running")) {
          proposals += 1;
          const receipt = await port.organizeScope(call, [{ kind: "create", ref: "h" + proposals,
            prefabId: "builtin:reader", purpose: "提案" + proposals }]);
          assert.equal(receipt.outcome, "pending");
          return;
        }
        if (messages.length && !followedUp) {
          // 收到上级决定后回报一次，把上级从等待中唤醒以处理下一份提案。
          followedUp = true;
          trace.push("B:followup");
          await port.requestSupport(call, { kind: "support", reason: "确认批准结果", question: "提案是否已落图？" });
          return;
        }
        if (!state.steps.some(s => s.status === "review" || s.status === "accepted")) {
          const ready = state.steps.find(s => s.status === "ready");
          if (ready) { await port.runStep(call, ready.id, { mode: "run_single_node", memberRef: ref("wB") }); return; }
        }
        const review = state.steps.find(s => s.status === "review");
        if (review?.execution?.kind === "run") {
          await port.reviewStep(call, review.id, review.execution.runId, { kind: "accept" });
        }
      });
      const state = team.snapshot();
      if (debug && turn % 20 === 0) dump("turn " + turn);
      if (refs.length === 1 && staleError) break;
      if (!count) await delay(20);
    }
    if (debug) dump("final");

    // 越权批次整批拒绝，没有生成任何申请；两次提案都登记了预演。
    assert.match(forbidden, /未获准/);
    const state = team.snapshot();
    assert.equal(state.previews.size, 2);
    assert.match(staleError, /图预览已变化/);
    const graphRequests = [...state.requests.values()].filter(r => r.input.kind === "graph");
    assert.equal(graphRequests.length, 2);
    const appliedGraph = graphRequests.filter(r => r.state === "applied");
    assert.equal(appliedGraph.length, 1, "first proposal must be applied after its effect lands");
    const pendingGraph = graphRequests.filter(r => r.state === "pending");
    assert.equal(pendingGraph.length, 1, "second proposal stays pending because its baseline moved");
    const graph = new GraphPackageStore(ws).loadTopology(domain.rootGraphId)!;
    assert.ok(graph.nodes["n_h1"], "approved diff landed");
    assert.equal(graph.nodes["n_h2"], undefined, "stale diff must not land");

    // 重启后预演与待决申请仍在，且不会自动重放。
    await daemon.close();
    daemon = await start();
    team = await daemon.teams.forDomain(domain);
    await team.recover();
    const restored = team.snapshot();
    assert.equal(restored.previews.size, 2);
    assert.equal(restored.requests.get(pendingGraph[0]!.id)?.state, "pending");
    const graphEffects = [...restored.effects.values()].filter(effect => effect.kind === "graph");
    assert.equal(graphEffects.length, 1);
    assert.equal(restored.results.get(graphEffects[0]!.effectId)?.state, "committed");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("report proofs resolve real runs and frozen criteria: an unfamiliar criterion rejects the whole report without moving the pending version, and a resubmission may repeat a criterion", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-team-report-"));
  seedGraph(ws);
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir: join(ws, "agent"), port: 0,
    modelService: null, governancePump: false, executorFactory: { async create(node) { return { nodeUid: node.uid,
      async execute() { return { content: "evidence " + node.uid }; },
      refresh() {}, async reset() {}, dispose() {} }; } } });
  try {
    const team = await daemon.teams.forDomain(domain);
    const checkCriteria: G.Order["criteria"] = [{ id: "e1", text: "第一项" }, { id: "e2", text: "第二项" }];
    team.issue("report-root", "fixture", "A", "报告校验", checkCriteria,
      { ...limits, maxIdleTurns: 20 }, Date.now() + 180_000, readerOnly);
    let serial = 0;
    const tool = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: "rp" + (++serial) });
    let badError = "";
    let submitted: G.Report | undefined;
    for (let turn = 0; turn < 100 && submitted === undefined; turn++) {
      await team.dispatch(async (turn) => {
        if (turn.ctx.actor.kind !== "commander" || turn.ctx.actor.nodeUid !== "A") return;
        const call = tool(turn.ctx);
        const worker = turn.members.find((member) => member.key.nodeUid === "wA");
        if (!worker) return;
        if (turn.state.steps.length === 0) {
          await turn.port.updatePlan(call, { goals: [{ id: "g", title: "报告" }],
            steps: [{ id: "s1", goalId: "g", needs: [], expected: "证据", assigneeRef: worker.memberRef }] });
          return;
        }
        const review = turn.state.steps.find((step) => step.status === "review");
        if (review?.execution?.kind === "run") {
          await turn.port.reviewStep(call, review.id, review.execution.runId, { kind: "accept" });
          return;
        }
        const ready = turn.state.steps.find((step) => step.status === "ready");
        if (ready) {
          await turn.port.runStep(call, ready.id, { mode: "run_single_node", memberRef: worker.memberRef });
          return;
        }
        const accepted = turn.state.steps.find((step) =>
          step.status === "accepted" && step.execution?.kind === "run");
        if (accepted?.execution?.kind !== "run") {
          const running = turn.state.steps.filter((step) => step.status === "running").map((step) => step.id);
          if (running.length) {
            await turn.port.wait(call, running, Math.min(turn.state.order.deadlineMs ?? Number.MAX_SAFE_INTEGER, Date.now() + 1_000));
          }
          return;
        }
        const runId = accepted.execution.runId;
        const before = team.snapshot().orders.get("report-root")!.order;
        try {
          await turn.port.report(call, { final: true, summary: "混入陌生标准",
            proofs: [
              { criterionId: "e1", ref: runId },
              { criterionId: "e2", ref: runId },
              { criterionId: "ghost", ref: runId },
            ] });
        } catch (err) {
          badError = (err as Error).message;
        }
        const afterBad = team.snapshot().orders.get("report-root")!.order;
        assert.equal(afterBad.revision, before.revision, "被拒绝的报告不能改变待审版本");
        assert.equal(afterBad.status, "running");
        assert.equal(afterBad.activeReportId, undefined);
        const receipt = await turn.port.report(call, { final: true, summary: "同一标准多份证据",
          proofs: [
            { criterionId: "e1", ref: runId },
            { criterionId: "e1", ref: runId },
            { criterionId: "e2", ref: runId },
          ] });
        submitted = team.snapshot().reports.get(String(receipt.ref));
      });
      const root = team.snapshot().orders.get("report-root");
      if (root?.order.status === "awaiting_review") break;
      if (!team.snapshot().orders.get("report-root")?.steps.length) await delay(10);
    }
    assert.match(badError, /不属于冻结验收标准/);
    assert.ok(submitted, "补证后必须能提交报告");
    assert.equal(submitted!.proofs.filter((proof) => proof.criterionId === "e1").length, 2,
      "同一标准允许多份有效证据");
    const waiting = team.snapshot().orders.get("report-root")!;
    assert.equal(waiting.order.status, "awaiting_review");

    // 上级要求补证：保留执行，清除待审报告，允许同一标准多份证据重交。
    const issuer: G.Endpoint = { ...domain, kind: "assistant", threadId: "fixture" };
    team.reviewRoot(issuer, {
      target: { orderId: "report-root", attempt: waiting.order.attempt, reportId: submitted!.id,
        reportSeq: submitted!.seq, expectedRevision: waiting.order.revision },
      decision: { kind: "supplement", reason: "补充同标准证据", criterionIds: ["e1"] },
    });
    const afterSupplement = team.snapshot().orders.get("report-root")!;
    assert.equal(afterSupplement.order.status, "running");
    assert.equal(afterSupplement.order.activeReportId, undefined);

    let resubmitted: G.Report | undefined;
    for (let turn = 0; turn < 60 && resubmitted === undefined; turn++) {
      await team.dispatch(async (turn) => {
        if (turn.ctx.actor.kind !== "commander" || turn.ctx.actor.nodeUid !== "A") return;
        const accepted = turn.state.steps.find((step) =>
          step.status === "accepted" && step.execution?.kind === "run");
        if (accepted?.execution?.kind !== "run") return;
        const runId = accepted.execution.runId;
        const receipt = await turn.port.report(tool(turn.ctx), { final: true, summary: "补证后重交",
          proofs: [
            { criterionId: "e1", ref: runId },
            { criterionId: "e1", ref: runId },
            { criterionId: "e2", ref: runId },
            { criterionId: "e2", ref: runId },
          ] });
        resubmitted = team.snapshot().reports.get(String(receipt.ref));
      });
      if (team.snapshot().orders.get("report-root")?.order.status === "awaiting_review") break;
    }
    assert.ok(resubmitted, "补证后必须允许重交");
    assert.equal(resubmitted!.proofs.length, 4);
    assert.equal(team.snapshot().orders.get("report-root")!.order.status, "awaiting_review");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("root governance: assistant session starts, user decides a budget request, views and accepts", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-team-root-"));
  const start = () => createCalciteDaemon({ workspaceDir: ws, agentDir: join(ws, "agent"), port: 0,
    modelService: null, governancePump: false, executorFactory: { async create(node) { return { nodeUid: node.uid,
      async execute() { return { content: "ok " + node.uid }; }, refresh() {}, async reset() {}, dispose() {} }; } } });
  seedGraph(ws);
  const daemon = await start();
  try {
    const team = await daemon.teams.forDomain(domain);
    const limits20: G.Limits = { ...limits, maxIdleTurns: 20 };
    const started = team.start("thread-user", { objective: "review", criteria, limits: limits20,
      deadlineMs: deadline, mode: "bounded", policy: readerOnly, idempotencyKey: "root-key" });
    assert.equal(started.revision, 1);
    const repeated = team.start("thread-user", { objective: "review", criteria, limits: limits20,
      deadlineMs: deadline, mode: "bounded", policy: readerOnly, idempotencyKey: "root-key" });
    assert.equal(repeated.orderId, started.orderId, "同一幂等键必须返回同一根任务");
    const rootId = started.orderId;

    let serial = 0;
    const tool = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: "u" + (++serial) });
    let requested = false;
    let decided = false;
    let funding: { parentAvailable: number; parentReserved: number; childAuthorized: number } | undefined;
    for (let turn = 0; turn < 200; turn++) {
      const count = await team.dispatch(async ({ ctx, port, state, members, reports, children }) => {
        const call = tool(ctx);
        const self = ctx.actor.kind === "assistant" ? "assistant" : ctx.actor.kind === "commander" ? ctx.actor.nodeUid : "";
        const ref = (uid: string) => members.find(m => m.key.nodeUid === uid)!.memberRef;
        const childReport = (order: G.Order) => reports.find(r => r.id === order.activeReportId)!;
        if (self === "assistant") {
          if (!state.steps.length) {
            await port.updatePlan(call, { goals: [{ id: "g", title: "supervise" }],
              steps: [{ id: "s1", goalId: "g", needs: [], expected: "proof", assigneeRef: ref("A") }] });
            return;
          }
          const child = children.find(c => c.status === "awaiting_review");
          if (child) {
            const report = childReport(child);
            await port.review(call, { orderId: child.id, attempt: report.attempt, reportId: report.id,
              reportSeq: report.seq, expectedRevision: child.revision }, { kind: "accept" });
            return;
          }
          const ready = state.steps.find(s => s.status === "ready");
          if (ready) {
            await port.issueOrder(call, ready.id, "委托核验", criteria,
              { ...limits, costMicros: 400, maxDepth: 2, maxIdleTurns: 20 });
            return;
          }
          const step = state.steps.find(s => s.status === "accepted");
          if (step?.execution?.kind === "child" && !state.order.activeReportId) {
            const childOrderId = step.execution.orderId;
            await port.report(call, { final: true, summary: "汇总下级报告",
              proofs: [{ criterionId: "proof", ref: reports.find(r => r.orderId === childOrderId)!.id }] });
            return;
          }
          if (state.steps.some(s => s.status === "running")) {
            await port.wait(call, state.steps.filter(s => s.status === "running").map(s => s.id), deadline - 1000);
          }
          return;
        }
        if (self === "A") {
          if (!state.steps.length) {
            await port.updatePlan(call, { goals: [{ id: "g", title: "verify" }],
              steps: [{ id: "a1", goalId: "g", needs: [], expected: "proof", assigneeRef: ref("B") }] });
            return;
          }
          const child = children.find(c => c.status === "awaiting_review");
          if (child) {
            const report = childReport(child);
            await port.review(call, { orderId: child.id, attempt: report.attempt, reportId: report.id,
              reportSeq: report.seq, expectedRevision: child.revision }, { kind: "accept" });
            return;
          }
          const ready = state.steps.find(s => s.status === "ready");
          if (ready) {
            await port.issueOrder(call, ready.id, "执行核验", criteria,
              { ...limits, costMicros: 200, maxDepth: 1, maxIdleTurns: 20 });
            return;
          }
          const step = state.steps.find(s => s.status === "accepted");
          if (step?.execution?.kind === "child" && !state.order.activeReportId) {
            const childOrderId = step.execution.orderId;
            await port.report(call, { final: true, summary: "下级已完成",
              proofs: [{ criterionId: "proof", ref: reports.find(r => r.orderId === childOrderId)!.id }] });
            return;
          }
          const running = state.steps.filter(s => s.status === "running");
          if (running.length) await port.wait(call, running.map(s => s.id), deadline - 1000);
          return;
        }
        // B：申请一次增额（由用户决定），再执行并交付。
        if (!state.steps.length) {
          await port.updatePlan(call, { goals: [{ id: "g", title: "work" }],
            steps: [{ id: "b1", goalId: "g", needs: [], expected: "proof", assigneeRef: ref("wB") }] });
          return;
        }
        if (!requested) {
          requested = true;
          await port.requestSupport(call, { kind: "budget", reason: "成本不足", stepId: "b1", additionalMicros: 100 });
          return;
        }
        const ready = state.steps.find(s => s.status === "ready");
        if (ready) {
          await port.runStep(call, ready.id, { mode: "run_single_node", memberRef: ref("wB") });
          return;
        }
        const review = state.steps.find(s => s.status === "review");
        if (review?.execution?.kind === "run") {
          await port.reviewStep(call, review.id, review.execution.runId, { kind: "accept" });
          return;
        }
        const last = state.steps.at(-1)!.execution;
        if (last?.kind === "run" && !state.order.activeReportId) {
          await port.report(call, { final: true, summary: "完成", proofs: [{ criterionId: "proof", ref: last.runId }] });
        }
      });
      const snapshot = team.snapshot();
      const pending = [...snapshot.requests.values()].find(r => r.state === "pending");
      if (pending && !decided) {
        decided = true;
        // 新规则：用户代决定非 user 收件申请前必须显式接管；resume 归还自动决策但保留接管标记。
        const beforeTakeover = team.snapshot().orders.get(rootId)!.order;
        team.control("user-1", { orderId: rootId, expectedRevision: beforeTakeover.revision,
          idempotencyKey: "user-takeover-root", action: "takeover", reason: "用户接管根任务" });
        const pausedRoot = team.snapshot().orders.get(rootId)!.order;
        team.control("user-1", { orderId: rootId, expectedRevision: pausedRoot.revision,
          idempotencyKey: "user-resume-root", action: "resume", reason: "归还自动决策" });
        team.userResolve("user-1", {
          orderId: pending.orderId,
          expectedRevision: team.snapshot().orders.get(pending.orderId)!.order.revision,
          idempotencyKey: "user-budget",
          resolution: { requestId: pending.id, expectedRequestRevision: pending.revision,
            digest: pending.digest, outcome: "approve", reason: "用户批准增额" },
        });
        const after = team.snapshot();
        const aOrder = [...after.orders.values()].find(w => w.order.parent?.orderId === rootId)!.order;
        const bOrder = [...after.orders.values()].find(w => w.order.parent?.orderId === aOrder.id)!.order;
        funding = {
          parentAvailable: after.ledger.accounts.get(aOrder.id)?.available ?? -1,
          parentReserved: after.ledger.accounts.get(aOrder.id)?.reserved ?? -1,
          childAuthorized: after.ledger.accounts.get(bOrder.id)?.authorized ?? -1,
        };
      }
      if (snapshot.orders.get(rootId)?.order.status === "awaiting_review") break;
      if (!count) await delay(20);
    }

    const final = team.snapshot();
    const record = [...final.requests.values()][0]!;
    assert.equal(record.state, "applied");
    const root = final.orders.get(rootId)!;
    assert.equal(root.order.status, "awaiting_review");
    assert.deepEqual(funding, { parentAvailable: 100, parentReserved: 300, childAuthorized: 300 });

    const view = team.view({});
    assert.equal(view.orders.length, 3);
    assert.equal(view.members.length, 4);
    assert.ok(view.policies[rootId]);
    const firstPage = team.view({ limit: 2 });
    assert.equal(firstPage.orders.length, 2);
    assert.ok(firstPage.nextCursor);
    const secondPage = team.view({ cursor: firstPage.nextCursor!, limit: 2 });
    assert.equal(secondPage.orders.length, 1);
    assert.equal(secondPage.nextCursor, undefined);

    const report = final.reports.get(root.order.activeReportId!)!;
    team.userReview("user-1", { orderId: rootId, expectedRevision: root.order.revision, idempotencyKey: "review-root",
      target: { orderId: rootId, attempt: 1, reportId: report.id,
        reportSeq: report.seq, expectedRevision: root.order.revision }, decision: { kind: "accept" } });
    const acceptedRoot = team.snapshot().orders.get(rootId)!.order;
    assert.equal(acceptedRoot.status, "accepted");
    // T8-05：view 只投影当前页已验收订单的真实用户签收回执，不混入其他 actor 的回执。
    const acceptedView = team.view({});
    assert.deepEqual(acceptedView.receipts, {
      [rootId]: {
        actionId: "review-root",
        orderId: rootId,
        revision: acceptedRoot.revision,
        outcome: "applied",
        kind: "user.sign",
      },
    });
    const acceptedPage = team.view({ orderId: rootId });
    assert.equal(acceptedPage.receipts?.[rootId]?.actionId, "review-root");
    assert.equal(acceptedPage.receipts?.[rootId]?.revision, acceptedRoot.revision);
    assert.equal(acceptedPage.receipts?.[rootId]?.outcome, "applied");

    const pauseTarget = team.start("thread-pause", { objective: "pause", criteria, limits: limits20,
      deadlineMs: deadline, mode: "bounded", policy: readerOnly, idempotencyKey: "pause-key" }).orderId;
    const revision = () => team.snapshot().orders.get(pauseTarget)!.order.revision;
    team.control("user-1", { orderId: pauseTarget, expectedRevision: revision(), idempotencyKey: "pause-1",
      action: "pause", reason: "临时暂停" });
    assert.equal(team.snapshot().orders.get(pauseTarget)?.order.hold, "paused");
    team.control("user-1", { orderId: pauseTarget, expectedRevision: revision(), idempotencyKey: "resume-1",
      action: "resume", reason: "恢复" });
    assert.equal(team.snapshot().orders.get(pauseTarget)?.order.hold, undefined);
    team.control("user-1", { orderId: pauseTarget, expectedRevision: revision(), idempotencyKey: "stop-1",
      action: "stop", reason: "任务取消" });
    assert.equal(team.snapshot().orders.get(pauseTarget)?.order.status, "cancelled");
    assert.throws(() => team.control("user-1", { orderId: pauseTarget, expectedRevision: revision(),
      idempotencyKey: "resume-2", action: "resume", reason: "再恢复" }), /已结束/);
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});
