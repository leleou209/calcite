/**
 * Phase 2 · Scenario 3 Supervised Diffusion, Auto-Load-Balancing, Auto-Verify,
 * Governance Tool Schema Slimming / DeepSeek Hardening & Batch Blackboard Tests.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Governance as G, GraphTopologyDef } from "@calcite/contract";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import {
  createGovernanceTools,
  ProviderAvailabilityService,
} from "@calcite/node-agent";
import { blackboardReadTool, blackboardWriteTool } from "@calcite/tools";
import {
  AdaptiveConcurrencyController,
  selectWorkerForStep,
  type WorkerCandidate,
} from "../../apps/daemon/src/governance/load-balancer.ts";

const domain: G.Domain = { rootGraphId: "diffusion_lb_graph", branchId: "main" };
const criteria: G.Order["criteria"] = [{ id: "c1", text: "deliver verified work" }];
const workerPolicy: Omit<G.Policy, "revision"> = {
  allowedPrefabIds: ["builtin:reader", "builtin:engineer", "builtin:script-test", "builtin:inspector"],
  allowCreation: true,
  allowDelegation: true,
  humanFinalReview: false,
};

function makeGraph(
  ws: string,
  commanderDiffusion?: NonNullable<NonNullable<GraphTopologyDef["nodes"][string]["overrides"]["commander"]>["diffusionPolicy"]>,
): void {
  const graph: GraphTopologyDef = {
    schemaVersion: 2,
    id: domain.rootGraphId,
    name: "diffusion_lb_graph",
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    blackboard: {},
    edges: {},
    nodes: {
      A: {
        uid: "A",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          authority: { role: "commander", commanderId: "A", level: 1 },
          ...(commanderDiffusion ? { commander: { diffusionPolicy: commanderDiffusion } } : {}),
        },
      },
      w1: {
        uid: "w1",
        primitive: "worker",
        prefabId: "builtin:reader",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "w1",
          authority: { role: "worker", ownerCommanderId: "A" },
          tools: [],
          toolMode: "none",
          snapshotBeforeRun: false,
        },
      },
      w2: {
        uid: "w2",
        primitive: "worker",
        prefabId: "builtin:reader",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "w2",
          authority: { role: "worker", ownerCommanderId: "A" },
          tools: [],
          toolMode: "none",
          snapshotBeforeRun: false,
        },
      },
    },
  };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
}

// ── 1. Pure Load Balancer (`selectWorkerForStep`) ────────────────────────────

test("selectWorkerForStep: least_loaded scores by inFlight, prefabMatch, providerHealth, recentErrorRate and spills over when saturated", () => {
  const candidates: WorkerCandidate[] = [
    { memberRef: "m-w1", nodeUid: "w1", prefabId: "builtin:engineer", inFlightCount: 1, recentErrorRate: 0, providerHealth: "healthy" },
    { memberRef: "m-w2", nodeUid: "w2", prefabId: "builtin:engineer", inFlightCount: 0, recentErrorRate: 0.6, providerHealth: "healthy" },
    { memberRef: "m-w3", nodeUid: "w3", prefabId: "builtin:engineer", inFlightCount: 0, recentErrorRate: 0.05, providerHealth: "healthy" },
    { memberRef: "m-w4", nodeUid: "w4", prefabId: "builtin:engineer", inFlightCount: 0, recentErrorRate: 0, providerHealth: "cooldown" },
  ];

  // Picks idle healthy low-error w3 over busy w1, high-error w2, and cooldown w4.
  const pick1 = selectWorkerForStep({
    candidates,
    requiredPrefabId: "builtin:engineer",
    strategy: "least_loaded",
    allowEphemeralBurst: true,
    burstPrefabId: "builtin:engineer",
  });
  assert.equal(pick1.kind, "static");
  assert.equal(pick1.worker.nodeUid, "w3");

  // All static workers saturated/cooldown -> bursts into ephemeral pool.
  const saturated = candidates.map((c) => ({ ...c, inFlightCount: Math.max(1, c.inFlightCount) }));
  const burst = selectWorkerForStep({
    candidates: saturated,
    requiredPrefabId: "builtin:engineer",
    strategy: "least_loaded",
    allowEphemeralBurst: true,
    burstPrefabId: "builtin:engineer",
  });
  assert.equal(burst.kind, "ephemeral_burst");
  assert.equal(burst.prefabId, "builtin:engineer");
});

test("selectWorkerForStep: round_robin rotates evenly across healthy idle workers and ephemeral_burst spawns when static unmatched", () => {
  const candidates: WorkerCandidate[] = [
    { memberRef: "m-a", nodeUid: "a", prefabId: "builtin:reader", inFlightCount: 0, providerHealth: "healthy" },
    { memberRef: "m-b", nodeUid: "b", prefabId: "builtin:reader", inFlightCount: 0, providerHealth: "healthy" },
    { memberRef: "m-c", nodeUid: "c", prefabId: "builtin:reader", inFlightCount: 0, providerHealth: "cooldown" },
  ];

  const r0 = selectWorkerForStep({ candidates, requiredPrefabId: "any", strategy: "round_robin", roundRobinCursor: 0 });
  assert.equal(r0.kind, "static");
  assert.equal(r0.worker.nodeUid, "a");

  const r1 = selectWorkerForStep({ candidates, requiredPrefabId: "any", strategy: "round_robin", roundRobinCursor: r0.nextCursor });
  assert.equal(r1.kind, "static");
  assert.equal(r1.worker.nodeUid, "b");

  const r2 = selectWorkerForStep({ candidates, requiredPrefabId: "any", strategy: "round_robin", roundRobinCursor: r1.nextCursor });
  assert.equal(r2.kind, "static");
  assert.equal(r2.worker.nodeUid, "a");

  // ephemeral_burst when no static engineer matches required prefab
  const unmatchedBurst = selectWorkerForStep({
    candidates,
    requiredPrefabId: "builtin:engineer",
    strategy: "ephemeral_burst",
    allowEphemeralBurst: true,
    burstPrefabId: "builtin:engineer",
  });
  assert.equal(unmatchedBurst.kind, "ephemeral_burst");
  assert.equal(unmatchedBurst.prefabId, "builtin:engineer");
});

// ── 2. AdaptiveConcurrencyController ─────────────────────────────────────────

test("AdaptiveConcurrencyController: scales above 4 when healthy, backs off on 429/cooldown/errors, and recovers gradually", () => {
  let clock = 10_000;
  const ctrl = new AdaptiveConcurrencyController({
    hardMax: 16,
    recoveryStreak: 2,
    rateLimitBackoffMs: 5_000,
    now: () => clock,
  });

  // Healthy: scales to configuredMax = 8 (no legacy cap of 4!).
  assert.equal(ctrl.computeLimit({ configuredMax: 8 }), 8);

  // First 429 halves cap 8 -> 4.
  ctrl.recordOutcome("rate_limit");
  assert.equal(ctrl.computeLimit({ configuredMax: 8 }), 4);

  // Second 429 inside backoff window drops to minConcurrency = 1.
  clock += 1_000;
  ctrl.recordOutcome("rate_limit");
  assert.equal(ctrl.computeLimit({ configuredMax: 8 }), 1);

  // Advance past backoff window and feed healthy completions -> recovers +1 per streak of 2.
  clock += 6_000;
  ctrl.recordOutcome("ok");
  assert.equal(ctrl.computeLimit({ configuredMax: 8 }), 1);
  ctrl.recordOutcome("ok");
  assert.equal(ctrl.computeLimit({ configuredMax: 8 }), 2);

  // Availability cooldown triggers backpressure immediately.
  const availability = new ProviderAvailabilityService({
    now: () => clock,
    adapters: [{
      id: "test-quota",
      matches: () => true,
      classifyError: (ctx) => ({
        category: "shared_quota_exhausted",
        providerId: ctx.providerId,
        modelId: ctx.modelId,
        resetAtMs: clock + 30_000,
        sanitizedReason: "shared quota exhausted",
        observedAtMs: clock,
      }),
    }],
  });
  availability.observeError(
    { providerId: "deepseek", modelId: "deepseek-v4-pro" },
    new Error("429 quota exhausted"),
  );
  assert.equal(availability.listStates().length, 1);
  const throttled = ctrl.computeLimit({ configuredMax: 8, availability });
  assert.equal(throttled, 1);

  // Backpressure explicitly disabled bypasses throttling.
  assert.equal(ctrl.computeLimit({ configuredMax: 8, backpressureEnabled: false, availability }), 8);

  // Elevated error rate triggers backpressure too.
  const errCtrl = new AdaptiveConcurrencyController({ hardMax: 16, errorRateThreshold: 0.35, now: () => clock });
  assert.equal(errCtrl.computeLimit({ configuredMax: 8 }), 8);
  errCtrl.recordOutcome("error");
  errCtrl.recordOutcome("error");
  errCtrl.recordOutcome("error");
  assert.equal(errCtrl.computeLimit({ configuredMax: 8 }), 4);
});

// ── 3. End-to-End `pool:<prefabId>` + Ephemeral Spillover + F-05 Prearranged ─

test("pool:<prefabId> distributes across idle static workers and spills over into EphemeralWorkerPool when saturated; F-05 dispatches both", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-pool-lb-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  makeGraph(ws, { strategy: "least_loaded", maxConcurrency: 6 });

  const ephemeralCalls: Array<{ stepId: string; prefabId: string; workerId: string }> = [];
  const staticHolders: Array<() => void> = [];
  const executedStaticNodes: string[] = [];

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir: join(ws, "agent"),
    port: 0,
    modelService: null,
    governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute() {
            executedStaticNodes.push(node.uid);
            await new Promise<void>((resolve) => staticHolders.push(resolve));
            return { content: `static-ok:${node.uid}` };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    },
  });
  t.after(async () => daemon.close());

  daemon.teams.setEphemeralExecutor(async (req) => {
    ephemeralCalls.push({ stepId: req.stepId, prefabId: req.spec.prefabId, workerId: req.workerId });
    return {
      status: "completed",
      runId: req.runId,
      output: { content: `ephemeral-ok:${req.stepId}:${req.workerId}` },
    };
  });

  const team = await daemon.teams.forDomain(domain);
  team.issue(
    "root-pool",
    "th-pool",
    "A",
    "Diffuse 3 pool steps and prearrange ephemeral step",
    criteria,
    { costMicros: 0, maxNodes: 8, maxDepth: 2, parallelism: 6, maxAttempts: 2, maxIdleTurns: 6 },
    undefined,
    workerPolicy,
  );

  let dispatchedStepAssignees: Record<string, string> = {};
  await team.dispatch(async (turn) => {
    const rev0 = turn.ctx.revision;
    const planReceipt = await turn.port.updatePlan(
      { ...turn.ctx, actionId: "a-plan" },
      {
        goals: [{ id: "g1", title: "diffuse" }],
        steps: [
          { id: "s1", goalId: "g1", needs: [], expected: "part 1", assigneeRef: "pool:builtin:reader" },
          { id: "s2", goalId: "g1", needs: [], expected: "part 2", assigneeRef: "pool:builtin:reader" },
          { id: "s3", goalId: "g1", needs: [], expected: "part 3", assigneeRef: "pool:builtin:reader" },
          { id: "s4", goalId: "g1", needs: ["s3"], expected: "post-turn ephemeral", assigneeRef: "ephemeral:builtin:reader" },
        ],
      },
    );
    let rev = planReceipt.revision;
    assert.ok(rev > rev0);

    // Register F-05 prearranged auto-dispatch for ephemeral step s4 once s3 is accepted.
    team.registerPrearranged("root-pool", {
      stepId: "s4",
      targetRef: "ephemeral:builtin:reader",
      approvedBy: "A",
    });

    for (const sid of ["s1", "s2", "s3"]) {
      const r = await turn.port.runStep(
        { ...turn.ctx, revision: rev, actionId: `a-run-${sid}` },
        sid,
        { mode: "run_single_node", memberRef: "pool:builtin:reader" },
      );
      rev = r.revision;
    }

    const snap = team.snapshot().orders.get("root-pool")!;
    dispatchedStepAssignees = Object.fromEntries(
      snap.steps.filter((s) => ["s1", "s2", "s3"].includes(s.id)).map((s) => [
        s.id,
        "incarnation" in s.assignee ? `${s.assignee.nodeUid}|${s.assignee.incarnation}` : "other",
      ]),
    );
  });

  // s1 and s2 must have gone to distinct static workers w1 and w2; s3 must have burst to ephemeral!
  assert.ok(dispatchedStepAssignees.s1?.startsWith("w1|") || dispatchedStepAssignees.s1?.startsWith("w2|"));
  assert.ok(dispatchedStepAssignees.s2?.startsWith("w1|") || dispatchedStepAssignees.s2?.startsWith("w2|"));
  assert.notEqual(
    dispatchedStepAssignees.s1?.split("|")[0],
    dispatchedStepAssignees.s2?.split("|")[0],
    "s1 and s2 must load-balance onto different idle static workers",
  );
  assert.ok(
    dispatchedStepAssignees.s3?.includes("|ephemeral:builtin:reader"),
    `s3 must spill over into ephemeral pool when static workers are busy, got ${dispatchedStepAssignees.s3}`,
  );

  // Release static runs & reconcile.
  for (let i = 0; i < 10; i++) {
    while (staticHolders.length > 0) staticHolders.shift()!();
    await team.recover();
    const s3 = team.snapshot().orders.get("root-pool")!.steps.find((s) => s.id === "s3")!;
    if (s3.status === "review") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(ephemeralCalls.some((c) => c.stepId === "s3"), "s3 burst run must execute via ephemeral executor");

  // Accept s3 in a commander turn -> F-05 post-turn auto-dispatch must automatically start ephemeral step s4!
  await team.dispatch(async (turn) => {
    const s3 = turn.state.steps.find((s) => s.id === "s3")!;
    assert.equal(s3.status, "review");
    assert.equal(s3.execution?.kind, "run");
    await turn.port.reviewStep(
      { ...turn.ctx, actionId: "a-accept-s3" },
      "s3",
      s3.execution.runId,
      { kind: "accept" },
    );
  });

  const s4After = team.snapshot().orders.get("root-pool")!.steps.find((s) => s.id === "s4")!;
  assert.equal(s4After.status, "running", "F-05 post-turn prearranged auto-dispatch must launch ephemeral step s4");
});

// ── 4. End-to-End `autoVerify` Loop (PASS, REJECT->AutoRework->PASS, Escalate)

test("autoVerify: auto-accepts on PASS, auto-reworks on REJECT up to maxAutoReworks, and escalates on cap exhaustion", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-autoverify-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  makeGraph(ws, {
    strategy: "least_loaded",
    autoVerify: { enabled: true, prefabId: "builtin:script-test", maxAutoReworks: 1 },
  });

  let w1Attempt = 0;
  let w2Attempt = 0;
  const verifyCalls: Array<{ stepId: string; reworkCount: number; output: string }> = [];

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir: join(ws, "agent"),
    port: 0,
    modelService: null,
    governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute() {
            if (node.uid === "w1") {
              w1Attempt += 1;
              return { content: w1Attempt === 1 ? "bad draft 1" : "good final 2" };
            }
            w2Attempt += 1;
            return { content: `still broken ${w2Attempt}` };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    },
  });
  t.after(async () => daemon.close());

  // Mount deterministic ephemeral verifier (`builtin:script-test`).
  daemon.teams.setEphemeralExecutor(async (req) => {
    const isStep1 = req.stepId === "s1";
    const pass = isStep1 && req.goal.includes("good final 2");
    verifyCalls.push({
      stepId: req.stepId,
      reworkCount: verifyCalls.filter((c) => c.stepId === req.stepId).length,
      output: req.goal,
    });
    return {
      status: "completed",
      runId: req.runId,
      output: {
        content: pass ? "PASS" : "REJECT",
        verdict: pass ? "PASS" : "REJECT",
        reason: pass ? "all assertions passed" : "missing required verification marker",
      },
    };
  });

  const team = await daemon.teams.forDomain(domain);
  team.issue(
    "root-av",
    "th-av",
    "A",
    "Verify auto-rework and escalation",
    criteria,
    { costMicros: 0, maxNodes: 8, maxDepth: 2, parallelism: 2, maxAttempts: 2, maxIdleTurns: 6 },
    undefined,
    workerPolicy,
  );

  // Plan & launch s1 (will fail once, auto-rework once, then PASS) and s2 (will fail twice -> escalate).
  await team.dispatch(async (turn) => {
    const w1Ref = turn.members.find((m) => m.key.nodeUid === "w1")!.memberRef;
    const w2Ref = turn.members.find((m) => m.key.nodeUid === "w2")!.memberRef;
    const rPlan = await turn.port.updatePlan(
      { ...turn.ctx, actionId: "av-plan" },
      {
        goals: [{ id: "g1", title: "verify loop" }],
        steps: [
          { id: "s1", goalId: "g1", needs: [], expected: "good final", assigneeRef: w1Ref },
          { id: "s2", goalId: "g1", needs: [], expected: "must pass", assigneeRef: w2Ref },
        ],
      },
    );
    const r1 = await turn.port.runStep(
      { ...turn.ctx, revision: rPlan.revision, actionId: "av-run-s1" },
      "s1",
      { mode: "run_single_node", memberRef: w1Ref },
    );
    await turn.port.runStep(
      { ...turn.ctx, revision: r1.revision, actionId: "av-run-s2" },
      "s2",
      { mode: "run_single_node", memberRef: w2Ref },
    );
  });

  // Drive reconciliation until both s1 and s2 settle without any commander intervention!
  for (let round = 0; round < 30; round += 1) {
    await team.recover();
    const order = team.snapshot().orders.get("root-av")!;
    const s1 = order.steps.find((s) => s.id === "s1")!;
    const s2 = order.steps.find((s) => s.id === "s2")!;
    if (s1.status === "accepted" && s2.status === "review") break;
    await new Promise((r) => setTimeout(r, 30));
  }

  const finalOrder = team.snapshot().orders.get("root-av")!;
  const s1 = finalOrder.steps.find((s) => s.id === "s1")!;
  const s2 = finalOrder.steps.find((s) => s.id === "s2")! as G.Step & {
    reworkCount?: number;
    reworkEscalationHint?: { message: string; reworkCount: number };
  };

  assert.equal(w1Attempt, 2, "s1 must have run once + 1 automatic rework");
  assert.equal(s1.status, "accepted", "s1 must be auto-accepted after passing rework verification");

  assert.equal(w2Attempt, 2, "s2 must have run once + 1 automatic rework before hitting maxAutoReworks=1");
  assert.equal(s2.status, "review", "s2 must escalate to commander review once maxAutoReworks is exhausted");
  assert.ok(s2.reworkEscalationHint?.message.includes("Auto-verify"), "s2 must carry auto-verify escalation hint");
  assert.equal(finalOrder.order.hold, undefined, "order must wake commander on escalation");
});

// ── 5. Governance Tool Schema Slimming & DeepSeek Hardening ──────────────────

test("Commander tool schemas stay compact (<18 KB), normalize DeepSeek optional nulls, support batch inspectScope, and keep fail-closed guards", async () => {
  const actor: G.Endpoint = {
    ...domain,
    kind: "commander",
    chamberPath: [],
    nodeUid: "A",
    incarnation: "inc-A",
  };
  const ctx: G.TurnContext = { actor, orderId: "order-1", attempt: 1, lease: 1, revision: 1 };
  const members: G.Member[] = [
    { key: { ...domain, chamberPath: [], nodeUid: "w1" }, memberRef: "m-w1", incarnation: "inc-w1", active: true },
    { key: { ...domain, chamberPath: [], nodeUid: "w2" }, memberRef: "m-w2", incarnation: "inc-w2", active: true },
  ];
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const receipt = (c: G.ToolCall): G.Receipt => ({
    actionId: c.actionId,
    orderId: c.orderId,
    revision: c.revision + 1,
    outcome: "applied",
  });
  const fakePort: G.CommanderPort & G.CommanderPortExtensions = {
    async inspectScope(_c, ref) {
      calls.push({ method: "inspectScope", args: [ref] });
      return ref ? members.filter((m) => m.memberRef === ref) : members;
    },
    async listCapabilities(_c, query) {
      calls.push({ method: "listCapabilities", args: [query] });
      return [];
    },
    async updatePlan(c, input) { calls.push({ method: "updatePlan", args: [input] }); return receipt(c); },
    async organizeScope(c, intents) { calls.push({ method: "organizeScope", args: [intents] }); return receipt(c); },
    async issueOrder(c, ...a) { calls.push({ method: "issueOrder", args: a }); return receipt(c); },
    async runStep(c, ...a) { calls.push({ method: "runStep", args: a }); return receipt(c); },
    async report(c, a) { calls.push({ method: "report", args: [a] }); return receipt(c); },
    async review(c, ...a) { calls.push({ method: "review", args: a }); return receipt(c); },
    async reviewStep(c, ...a) { calls.push({ method: "reviewStep", args: a }); return receipt(c); },
    async requestSupport(c, a) { calls.push({ method: "requestSupport", args: [a] }); return receipt(c); },
    async resolveRequest(c, a) { calls.push({ method: "resolveRequest", args: [a] }); return receipt(c); },
    async wait(c, ...a) { calls.push({ method: "wait", args: a }); return receipt(c); },
    async postBoardMessage(_c, a) {
      calls.push({ method: "postBoardMessage", args: [a] });
      return { message: { id: "bm1" }, wokenOrderIds: [], seq: 1 };
    },
  };

  const makeSet = () => createGovernanceTools({
    port: fakePort,
    ctx,
    inbox: ["m1"],
    teamBrief: { mode: "bounded", issuer: "assistant", parallelism: 2, active: 0, queued: 0, writeBlocked: false, members: [] },
    children: [{
      id: "child-1",
      issuer: actor,
      assignee: actor,
      attempt: 1,
      revision: 2,
      mode: "bounded",
      policyRevision: 1,
      objective: "sub",
      criteria,
      limits: { costMicros: 0, maxNodes: 4, maxDepth: 2, parallelism: 1, maxAttempts: 2, maxIdleTurns: 3 },
      status: "awaiting_review",
    }],
    reports: [{
      id: "rep-1",
      orderId: "child-1",
      attempt: 1,
      seq: 1,
      basedOnRevision: 2,
      final: true,
      summary: "done",
      proofs: [],
    }],
  });

  const ts = makeSet();
  assert.equal(ts.tools.length, 14, "expected 12 core + batch + boardPost = 14 tools");
  const serializedTools = JSON.stringify(
    ts.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
  );
  const byteSize = Buffer.byteLength(serializedTools, "utf8");
  assert.ok(byteSize < 18_000, `Governance tools schema payload must be < 18 KB (was ${byteSize} bytes)`);

  const byName = (set: ReturnType<typeof makeSet>, name: string) => set.tools.find((t) => t.name === name)!;

  // Compact JSON serialization (no 2-space pretty-print indentation) + sections filter + batch workerRefs.
  const inspectRes = await byName(ts, "inspectScope").execute(
    "c1",
    { sections: ["orderId", "members"] },
    undefined,
    undefined,
    undefined as never,
  );
  const rawText = (inspectRes.content[0] as { text: string }).text;
  assert.ok(!rawText.includes("\n  "), "tool output text must use compact JSON without 2-space indent");
  assert.deepEqual(Object.keys(inspectRes.details as Record<string, unknown>).sort(), ["members", "orderId"]);

  const batchInspect = await byName(ts, "inspectScope").execute(
    "c2",
    { workerRefs: ["m-w1", "m-w2"], workerRef: null, sections: null, journal: null },
    undefined,
    undefined,
    undefined as never,
  );
  assert.equal((batchInspect.details as { members: G.Member[] }).members.length, 2);

  // listCapabilities accepts omitted or null query -> ""
  await byName(ts, "listCapabilities").execute("c3", {}, undefined, undefined, undefined as never);
  await byName(ts, "listCapabilities").execute("c4", { query: null }, undefined, undefined, undefined as never);
  assert.deepEqual(calls.filter((c) => c.method === "listCapabilities").map((c) => c.args[0]), ["", ""]);

  // DeepSeek null normalization on flattened decision, review, runStep, requestSupport, boardPost:
  const tsRun = makeSet();
  await byName(tsRun, "runStep").execute(
    "c5",
    {
      stepId: "s1",
      target: {
        mode: null,
        memberRef: "pool:builtin:reader",
        ephemeral: null,
        references: null,
        temporary: null,
        guidance: null,
      },
    },
    undefined,
    undefined,
    undefined as never,
  );

  const tsReview = makeSet();
  await byName(tsReview, "review").execute(
    "c6",
    {
      target: { orderId: "child-1", reportId: "rep-1", attempt: null, reportSeq: null, expectedRevision: null },
      orderId: null,
      reportId: null,
      decision: {
        kind: "accept",
        reason: "looks good",
        criterionIds: null,
        references: null,
        nextGuidance: null,
        escalate: null,
      },
    },
    undefined,
    undefined,
    undefined as never,
  );

  const tsReq = makeSet();
  await byName(tsReq, "requestSupport").execute(
    "c7",
    {
      kind: "support",
      reason: "need decision",
      question: "A or B?",
      stepId: null,
      additionalMicros: null,
      requestedPrefabIds: null,
      options: null,
      recommendation: null,
      references: null,
      threadId: null,
      escalatedFrom: null,
    },
    undefined,
    undefined,
    undefined as never,
  );

  const tsBoard = makeSet();
  await byName(tsBoard, "boardPost").execute(
    "c8",
    { body: "hello @all", kind: null, mentions: null, attachments: null },
    undefined,
    undefined,
    undefined as never,
  );

  // Fail-closed security checks MUST still reject null required fields, non-null wrong-branch fields, and identity leaks!
  const tsFail = makeSet();
  await assert.rejects(
    byName(tsFail, "requestSupport").execute(
      "f1",
      { kind: "support", reason: "x", question: null },
      undefined,
      undefined,
      undefined as never,
    ),
    /缺少必填字段「question」/,
  );
  await assert.rejects(
    byName(tsFail, "reviewStep").execute(
      "f2",
      { stepId: "s1", runId: "r1", decision: { kind: "accept", criterionIds: ["c1"] } },
      undefined,
      undefined,
      undefined as never,
    ),
    /未支持字段「criterionIds」/,
  );
  await assert.rejects(
    byName(tsFail, "updatePlan").execute(
      "f3",
      { goals: [], steps: [], actor: null },
      undefined,
      undefined,
      undefined as never,
    ),
    /身份|宿主/,
  );
});

// ── 6. `@calcite/tools` Batch Blackboard Read/Write ──────────────────────────

test("@calcite/tools: blackboard_write supports atomic-checked batch entries and blackboard_read supports keys[] + maxCharsPerKey", async () => {
  const store: Record<string, unknown> = {};
  let ver = 0;
  const writeTool = blackboardWriteTool({
    allowedKeys: ["spec", "notes"],
    write: (key, value) => {
      store[key] = value;
      ver += 1;
      return { version: ver };
    },
  });
  const readTool = blackboardReadTool({
    allowedKeys: ["spec", "notes"],
    read: () => ({ ...store, secret: "should-not-leak" }),
  });

  // Concise English aiPrompt descriptions while keeping Chinese UI labels.
  assert.match(writeTool.description, /Write whitelisted/i);
  assert.match(readTool.description, /Read whitelisted/i);
  assert.equal(writeTool.label, "写共享黑板");
  assert.equal(readTool.label, "读共享黑板");

  // Batch write fails closed if ANY key is outside whitelist (0 writes executed!).
  const badBatch = await writeTool.execute(
    "bw1",
    { entries: { spec: "ok", forbidden: "nope" } },
    undefined,
    undefined,
    {} as never,
  );
  assert.equal((badBatch as { isError?: boolean }).isError, true);
  assert.equal(ver, 0, "unauthorized key in batch entries must prevent ALL writes");

  // Valid batch write succeeds.
  const okBatch = await writeTool.execute(
    "bw2",
    { entries: { spec: "0123456789abcdef", notes: { body: "0123456789abcdef" } } },
    undefined,
    undefined,
    {} as never,
  );
  assert.equal((okBatch as { isError?: boolean }).isError, undefined);
  assert.equal(ver, 2);

  // Batch read with keys[] + maxCharsPerKey truncates long values.
  const batchRead = await readTool.execute(
    "br1",
    { keys: ["spec", "notes"], maxCharsPerKey: 8 },
    undefined,
    undefined,
    {} as never,
  );
  assert.equal((batchRead as { isError?: boolean }).isError, undefined);
  const parsed = JSON.parse((batchRead.content[0] as { text: string }).text) as Record<string, string>;
  assert.equal(parsed.spec, "01234567...[truncated]");
  assert.ok(parsed.notes!.endsWith("...[truncated]"));

  // Batch read rejects unauthorized key.
  const deniedRead = await readTool.execute(
    "br2",
    { keys: ["spec", "secret"] },
    undefined,
    undefined,
    {} as never,
  );
  assert.equal((deniedRead as { isError?: boolean }).isError, true);
});
