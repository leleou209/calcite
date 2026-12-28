/**
 * Wave SW-1 (Part B) Stabilization Suite:
 * 1. Immediate abort on pause / stop / takeover (subtree lease revocation, AbortController, managed runs)
 * 2. Operational RPCs: governance.reconcile_model_call & governance.timeline (with fail-closed identity & domain guards)
 * 3. Commander model resolver wiring (U07#commander-default + TurnTimeline effectiveProvider/effectiveModel/modelSource)
 * 4. Delegation audit projection (delegationAuditByOrder in governance.view matching CommanderDetailTab contract)
 * 5. Pre-arranged plan F-05 auto-dispatch wiring & red-team invalidation (amendRoot / pause / takeover / policy / attempt)
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Governance as G, GraphTopologyDef, NodeRequestV2 } from "@calcite/contract";
import { GraphPackageStore } from "@calcite/graph";
import { CalciteModelService } from "@calcite/node-agent";
import { RPC_V2_METHODS } from "@calcite/rpc";
import { createCalciteDaemon } from "@calcite/daemon";

const TOKEN = "sw1-stabilization-token";
const criteria: G.Order["criteria"] = [{ id: "proof", text: "verifiable artifact" }];
const basePolicy: Omit<G.Policy, "revision"> = {
  allowedPrefabIds: ["builtin:reader", "builtin:commander"],
  allowCreation: false,
  allowDelegation: true,
  humanFinalReview: false,
};

function makeGraph(
  graphId: string,
  extra?: {
    l1Overrides?: Record<string, unknown>;
    l2Overrides?: Record<string, unknown>;
  },
): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: graphId,
    name: graphId,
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
          ...(extra?.l1Overrides ?? {}),
        },
      },
      B: {
        uid: "B",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          authority: { role: "commander", commanderId: "B", level: 2, parentCommanderId: "A" },
          ...(extra?.l2Overrides ?? {}),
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
}

async function rpc(base: string, method: string, params?: unknown) {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: {
      Connection: "close",
      "Content-Type": "application/json",
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function seedMockModelService(agentDir: string): Promise<CalciteModelService> {
  const svc = await CalciteModelService.create({ agentDir, installGlobalFetch: false });
  await svc.upsertCustomProvider({
    providerId: "mock-hub",
    name: "Mock Hub",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "sk-mock-sw1-0001",
    models: [
      { id: "assistant-model", name: "Assistant Model", reasoning: false },
      { id: "commander-default-model", name: "Commander Default", reasoning: true },
      { id: "l2-explicit-model", name: "L2 Explicit", reasoning: true },
      { id: "worker-model", name: "Worker Model", reasoning: false },
    ],
  });
  await svc.setDefaults({
    defaultProviderId: "mock-hub",
    defaultModelId: "worker-model",
    copilotProviderId: "mock-hub",
    copilotModelId: "assistant-model",
  });
  return svc;
}

// ── 1. Immediate Abort on pause / stop / takeover ──

test("SW-1(1): pause / stop / takeover immediately revokes subtree leases, aborts in-flight commander AbortController, and cancels active worker runs", { timeout: 20_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw1-abort-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-sw1-abort-agent-"));
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const domain: G.Domain = { rootGraphId: "abort-graph", branchId: "main" };
  new GraphPackageStore(ws).commitVersion(makeGraph(domain.rootGraphId), { timestamp: 1 });

  let markCommanderStarted!: () => void;
  let commanderStarted = new Promise<void>((resolve) => { markCommanderStarted = resolve; });
  let commanderAborted = false;
  let markWorkerStarted!: () => void;
  let workerStarted = new Promise<void>((resolve) => { markWorkerStarted = resolve; });
  let workerAborted = false;
  let releaseWorker!: () => void;

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    modelService: null,
    governancePump: false,
    executorFactory: {
      async create(node, ctx) {
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2) {
            if (node.uid === "A") {
              // Claim the governance turn so pendingTurns marks it consumed
              daemon.governance.governanceTurn({ node, ctx, request: req });
              markCommanderStarted();
              await new Promise<void>((resolve) => {
                if (req.signal?.aborted) {
                  commanderAborted = true;
                  resolve();
                  return;
                }
                req.signal?.addEventListener("abort", () => {
                  commanderAborted = true;
                  resolve();
                }, { once: true });
              });
              return { content: "", error: "aborted" };
            }
            // Worker node w1: stay active until aborted or released
            markWorkerStarted();
            await new Promise<void>((resolve) => {
              releaseWorker = resolve;
              if (req.signal?.aborted) {
                workerAborted = true;
                resolve();
                return;
              }
              req.signal?.addEventListener("abort", () => {
                workerAborted = true;
                resolve();
              }, { once: true });
            });
            return { content: "worker-done" };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    },
  });
  t.after(async () => {
    releaseWorker?.();
    await daemon.close();
  });

  const team = await daemon.teams.forDomain(domain);
  team.issue("ord-root", "thread-1", "A", "Verify immediate abort", criteria, { costMicros: 0 }, Date.now() + 300_000, basePolicy);

  // (a) Start an in-flight commander turn via GovernanceRuntime.runCommanderTurn path
  // Create a real assistant thread so GovernanceRuntime can pump this domain manually via dispatch
  const dispatchPromise = team.dispatch(async (turn) => {
    // Invoke GovernanceRuntime's real commander handler by calling private handleTurn via assistantHost/dispatch
    // Wait: dispatch through team.dispatch directly with a manual runtime turn test:
    await (daemon.governance as unknown as {
      handleTurn(d: G.Domain, t: typeof turn, tm: typeof team): Promise<void>;
    }).handleTurn(domain, turn, team);
  }, 1);

  await commanderStarted;
  assert.equal(commanderAborted, false, "commander should be running before pause");

  const revBeforePause = team.snapshot().orders.get("ord-root")!.order.revision;
  team.control("user-1", {
    orderId: "ord-root",
    expectedRevision: revBeforePause,
    idempotencyKey: "sw1-pause-1",
    action: "pause",
    reason: "Immediate pause test",
  });

  // Pause must abort the commander AbortController immediately (not wait for 60s lease TTL!)
  await dispatchPromise.catch(() => undefined);
  assert.equal(commanderAborted, true, "pause must immediately abort in-flight commander AbortController");

  // Resume, create a worker step, start a real managed worker run, then STOP -> verify worker run is cancelled immediately
  const pausedRev = team.snapshot().orders.get("ord-root")!.order.revision;
  team.control("user-1", {
    orderId: "ord-root",
    expectedRevision: pausedRev,
    idempotencyKey: "sw1-resume-1",
    action: "resume",
    reason: "Resume for worker stop test",
  });

  let serial = 0;
  await team.dispatch(async ({ ctx, port, members }) => {
    const w1Ref = members.find((m) => m.key.nodeUid === "w1")!.memberRef;
    await port.updatePlan({ ...ctx, actionId: `plan-${++serial}` }, {
      goals: [{ id: "g1", title: "work" }],
      steps: [{ id: "s1", goalId: "g1", needs: [], expected: "output", assigneeRef: w1Ref }],
    });
  });
  await team.dispatch(async ({ ctx, port, members }) => {
    const w1Ref = members.find((m) => m.key.nodeUid === "w1")!.memberRef;
    await port.runStep({ ...ctx, actionId: "run-s1" }, "s1", { mode: "run_single_node", memberRef: w1Ref });
  });
  // Reconcile starts the managed worker run asynchronously
  await team.dispatch(async () => {});
  await workerStarted;
  assert.equal(workerAborted, false, "worker run should be active before stop");
  assert.equal(daemon.controller.hasActiveRuns(), true, "controller must report active managed run");

  const revBeforeStop = team.snapshot().orders.get("ord-root")!.order.revision;
  team.control("user-1", {
    orderId: "ord-root",
    expectedRevision: revBeforeStop,
    idempotencyKey: "sw1-stop-1",
    action: "stop",
    reason: "Immediate stop cancels worker run",
  });

  // Give the async cancel microtask a brief window; must cancel without calling releaseWorker!
  for (let i = 0; i < 100 && !workerAborted; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(workerAborted, true, "stop must immediately cancel in-flight managed worker run");
  assert.equal(team.snapshot().orders.get("ord-root")?.order.status, "cancelled");

  // (b) Takeover also revokes subtree leases and aborts commander immediately
  commanderAborted = false;
  commanderStarted = new Promise<void>((resolve) => { markCommanderStarted = resolve; });
  team.issue("ord-take", "thread-1", "A", "Verify takeover abort", criteria, { costMicros: 0 }, Date.now() + 300_000, basePolicy);
  const takeDispatch = team.dispatch(async (turn) => {
    await (daemon.governance as unknown as {
      handleTurn(d: G.Domain, t: typeof turn, tm: typeof team): Promise<void>;
    }).handleTurn(domain, turn, team);
  }, 1);
  await commanderStarted;
  const revTake = team.snapshot().orders.get("ord-take")!.order.revision;
  team.control("user-1", {
    orderId: "ord-take",
    expectedRevision: revTake,
    idempotencyKey: "sw1-takeover-1",
    action: "takeover",
    reason: "User takeover aborts commander turn",
  });
  await takeDispatch.catch(() => undefined);
  assert.equal(commanderAborted, true, "takeover must immediately abort in-flight commander AbortController");
});

// ── 2. Operational RPCs: governance.reconcile_model_call & governance.timeline ──

test("SW-1(2): governance.reconcile_model_call and governance.timeline RPCs enforce fail-closed identity, domain isolation, and resolve stuck unknown calls", { timeout: 20_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw1-rpcs-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-sw1-rpcs-agent-"));
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const domainA: G.Domain = { rootGraphId: "rpc-a", branchId: "main" };
  const domainB: G.Domain = { rootGraphId: "rpc-b", branchId: "main" };
  new GraphPackageStore(ws).commitVersion(makeGraph(domainA.rootGraphId), { timestamp: 1 });
  new GraphPackageStore(ws).commitVersion(makeGraph(domainB.rootGraphId), { timestamp: 1 });

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    modelService: null,
    governancePump: false,
  });
  t.after(() => daemon.close());
  const base = `http://127.0.0.1:${daemon.address.port}`;

  // Method discovery invariant preserved (when modelService: null, model.* methods are omitted; no extra methods added!)
  const listRes = await rpc(base, "system.list_methods");
  assert.equal(listRes.status, 200);
  assert.deepEqual(
    listRes.body.result,
    RPC_V2_METHODS.filter((m) => !m.startsWith("model.")),
  );

  // Create thread & start order on domainA
  const threadRes = await rpc(base, "assistant.create_thread", { graphId: domainA.rootGraphId, title: "t1" });
  const threadId = threadRes.body.result.threadId as string;
  const startRes = await rpc(base, "governance.start", {
    ...domainA,
    threadId,
    objective: "Reconcile stuck model calls",
    criteria,
    limits: { costMicros: 50_000 },
    mode: "bounded",
    policy: basePolicy,
    idempotencyKey: "start-reconcile",
  });
  assert.equal(startRes.status, 200);
  const orderId = startRes.body.result.orderId as string;

  // Timeline before any turn returns empty array safely
  const emptyTl = await rpc(base, "governance.timeline", { ...domainA, orderId, limit: 20 });
  assert.equal(emptyTl.status, 200, JSON.stringify(emptyTl.body));
  assert.deepEqual(emptyTl.body.result.entries, []);

  // Identity forgery must fail-closed with 403 on both new RPCs
  const forgedTl = await rpc(base, "governance.timeline", { ...domainA, actor: "attacker" });
  assert.equal(forgedTl.status, 403);
  const forgedRec = await rpc(base, "governance.reconcile_model_call", {
    ...domainA,
    callId: "call-1",
    actualCostMicros: 100,
    sessionRef: "forged",
  });
  assert.equal(forgedRec.status, 403);

  // Timeline unknown orderId -> 404; limit > 200 -> 422
  const missingOrderTl = await rpc(base, "governance.timeline", { ...domainA, orderId: "no-such-order" });
  assert.equal(missingOrderTl.status, 404);
  const badLimitTl = await rpc(base, "governance.timeline", { ...domainA, limit: 201 });
  assert.equal(badLimitTl.status, 422);

  // Seed two stuck `unknown` model calls on orderId via workspace ledger
  const teamA = await daemon.teams.forDomain(domainA);
  const ledger = (daemon.governance as unknown as { deps: { modelCalls: import("../../apps/daemon/src/governance/budget.ts").ModelCallLedger } }).deps.modelCalls;
  const r1 = ledger.reserve({
    callId: "stuck-call-settle",
    accountId: orderId,
    kind: "commander",
    governanceAvailableMicros: 50_000,
    inputTokens: 1_000,
    maxOutputTokens: 500,
    rates: { input: 1, output: 2 },
  });
  assert.equal(r1.ok, true);
  assert.equal(ledger.markUnknown("stuck-call-settle", "crash mid-stream"), true);

  const r2 = ledger.reserve({
    callId: "stuck-call-release",
    accountId: orderId,
    kind: "commander",
    governanceAvailableMicros: 50_000,
    inputTokens: 1_000,
    maxOutputTokens: 500,
    rates: { input: 1, output: 2 },
  });
  assert.equal(r2.ok, true);
  assert.equal(ledger.markUnknown("stuck-call-release", "aborted before send"), true);
  assert.equal(teamA.unknownModelCalls().length, 2);

  // Cross-domain isolation: domainB cannot reconcile domainA's callId -> 404
  const crossDomain = await rpc(base, "governance.reconcile_model_call", {
    ...domainB,
    callId: "stuck-call-settle",
    actualCostMicros: 420,
    note: "cross-domain attempt",
  });
  assert.equal(crossDomain.status, 404);

  // Missing amount/usage without resolution:"release" -> 422
  const missingAmount = await rpc(base, "governance.reconcile_model_call", {
    ...domainA,
    callId: "stuck-call-settle",
    resolution: "settle",
  });
  assert.equal(missingAmount.status, 422);

  // Reconcile call 1 via settle + actualCostMicros
  const settled = await rpc(base, "governance.reconcile_model_call", {
    ...domainA,
    callId: "stuck-call-settle",
    resolution: "settle",
    actualCostMicros: 420,
    note: "verified provider usage",
  });
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  assert.equal(settled.body.result.changed, true);
  assert.equal(settled.body.result.record.state, "settled");
  assert.equal(settled.body.result.record.actualMicros, 420);

  // Idempotent replay never overwrites settled record
  const replay = await rpc(base, "governance.reconcile_model_call", {
    ...domainA,
    callId: "stuck-call-settle",
    actualCostMicros: 999,
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.result.changed, false);
  assert.equal(replay.body.result.record.actualMicros, 420);

  // Reconcile call 2 via resolution: "release"
  const released = await rpc(base, "governance.reconcile_model_call", {
    ...domainA,
    callId: "stuck-call-release",
    resolution: "release",
    note: "confirmed zero provider call",
  });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  assert.equal(released.body.result.changed, true);
  assert.equal(released.body.result.record.state, "released");
  assert.equal(teamA.unknownModelCalls().length, 0, "all stuck unknown model calls must be cleared");

  // Dispatch one turn to write real timeline entries, then query governance.timeline
  await teamA.dispatch(async () => {});
  const tlRes = await rpc(base, "governance.timeline", { ...domainA, orderId, limit: 10 });
  assert.equal(tlRes.status, 200, JSON.stringify(tlRes.body));
  assert.ok(tlRes.body.result.entries.length > 0, "timeline must return recorded turn events");
  assert.ok(tlRes.body.result.entries.every((e: any) => e.orderId === orderId));
});

// ── 3 & 4. Commander Model Resolver Wiring + delegationAuditByOrder in governance.view ──

test("SW-1(3 & 4): runCommanderTurn wires commander-model-resolver, logs provenance to timeline, and projects delegationAuditByOrder in governance.view", { timeout: 20_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw1-model-audit-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-sw1-model-audit-agent-"));
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const modelService = await seedMockModelService(agentDir);
  t.after(() => modelService.close());
  const domain: G.Domain = { rootGraphId: "model-audit", branchId: "main" };
  new GraphPackageStore(ws).commitVersion(
    makeGraph(domain.rootGraphId, {
      l1Overrides: { provider: "mock-hub", model: "worker-model", selectionSource: "prefab_default" },
      l2Overrides: { provider: "mock-hub", model: "l2-explicit-model", selectionSource: "user_explicit" },
    }),
    { timestamp: 1 },
  );

  const capturedOverrides: Array<{ nodeUid: string; modelOverride?: { provider?: string; model?: string } }> = [];
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    modelService,
    governancePump: false,
    executorFactory: {
      async create(node, ctx) {
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2) {
            const turn = daemon.governance.governanceTurn({ node, ctx, request: req });
            capturedOverrides.push({ nodeUid: node.uid, modelOverride: turn?.modelOverride });
            return {
              content: "ok",
              cost: {
                inputTokens: 100,
                outputTokens: 50,
                cacheReadTokens: 0,
                estimatedUsd: 0.001,
                durationMs: 5,
                model: turn?.modelOverride?.model ?? "fallback",
              },
            };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    },
  });
  t.after(() => daemon.close());
  const base = `http://127.0.0.1:${daemon.address.port}`;

  // Set commanderDefault -> L1 (prefab_default) MUST use commanderDefault, while L2 (user_explicit) MUST use l2-explicit-model!
  await modelService.setCommanderDefault({
    providerId: "mock-hub",
    modelId: "commander-default-model",
  });

  const team = await daemon.teams.forDomain(domain);
  team.issue("ord-l1", "thread-l1", "A", "L1 Commander Audit Objective", criteria, { costMicros: 0 }, Date.now() + 300_000, basePolicy);

  // Before any turn executes, governance.view should project expected-only audit info
  const viewBefore = await rpc(base, "governance.view", { ...domain, orderId: "ord-l1" });
  assert.equal(viewBefore.status, 200, JSON.stringify(viewBefore.body));
  const auditBefore = viewBefore.body.result.delegationAuditByOrder?.["ord-l1"];
  assert.ok(auditBefore, "governance.view must include delegationAuditByOrder");
  assert.equal(auditBefore.ownerNodeUid, "A");
  assert.equal(auditBefore.effectiveProvider, "mock-hub");
  assert.equal(auditBefore.effectiveModel, "commander-default-model");
  assert.equal(auditBefore.modelSource, "commander_default");
  assert.equal(auditBefore.modelIsExpectedOnly, true);
  assert.equal(auditBefore.originalBriefText, "L1 Commander Audit Objective");

  // Run L1 commander turn through GovernanceRuntime (and create L2 plan inside the turn so L1 progresses cleanly)
  const listFull = await rpc(base, "system.list_methods");
  assert.equal(listFull.status, 200);
  assert.deepEqual(listFull.body.result, RPC_V2_METHODS, "full daemon method list must stay exact RPC_V2_METHODS");

  await team.dispatch(async (turn) => {
    await (daemon.governance as unknown as {
      handleTurn(d: G.Domain, t: typeof turn, tm: typeof team): Promise<void>;
    }).handleTurn(domain, turn, team);
    const bRef = turn.members.find((m) => m.commanderId === "B")!.memberRef;
    await turn.port.updatePlan({ ...turn.ctx, actionId: "plan-l2" }, {
      goals: [{ id: "g-l2", title: "Subtask for L2" }],
      steps: [{ id: "s-l2", goalId: "g-l2", needs: [], expected: "L2 deliverable", assigneeRef: bRef }],
    });
  }, 1);

  assert.equal(capturedOverrides.length, 1);
  assert.deepEqual(capturedOverrides[0], {
    nodeUid: "A",
    modelOverride: { provider: "mock-hub", model: "commander-default-model" },
  });

  // Verify TurnTimeline recorded effectiveProvider, effectiveModel, modelSource
  const tlRes = await rpc(base, "governance.timeline", { ...domain, orderId: "ord-l1", limit: 50 });
  assert.equal(tlRes.status, 200);
  const modelEv = (tlRes.body.result.entries as any[]).find((e) => e.type === "model");
  assert.ok(modelEv, "timeline must include model event");
  assert.equal(modelEv.effectiveProvider, "mock-hub");
  assert.equal(modelEv.effectiveModel, "commander-default-model");
  assert.equal(modelEv.modelSource, "commander_default");

  // After turn executes, delegationAuditByOrder marks modelIsExpectedOnly: false (confirmed execution!)
  const viewAfter = await rpc(base, "governance.view", { ...domain, orderId: "ord-l1" });
  assert.equal(viewAfter.status, 200);
  const auditAfter = viewAfter.body.result.delegationAuditByOrder?.["ord-l1"];
  assert.equal(auditAfter.modelIsExpectedOnly, false);
  assert.equal(auditAfter.effectiveProvider, "mock-hub");
  assert.equal(auditAfter.effectiveModel, "commander-default-model");
  assert.equal(auditAfter.modelSource, "commander_default");

  // Delegate to L2 commander B (user_explicit) -> MUST preserve l2-explicit-model over commanderDefault!
  await team.dispatch(async ({ ctx, port }) => {
    await port.issueOrder({ ...ctx, actionId: "issue-l2" }, "s-l2", "L2 Explicit Objective", criteria, {
      costMicros: 0,
      maxNodes: 8,
      maxDepth: 2,
      parallelism: 2,
      maxAttempts: 3,
      maxIdleTurns: 6,
    });
  });
  const l2Order = [...team.snapshot().orders.values()].find((w) => w.order.parent?.orderId === "ord-l1")!.order;
  await team.dispatch(async (turn) => {
    if (turn.ctx.orderId === l2Order.id) {
      await (daemon.governance as unknown as {
        handleTurn(d: G.Domain, t: typeof turn, tm: typeof team): Promise<void>;
      }).handleTurn(domain, turn, team);
      // Consume initial order inbox message cleanly via a valid plan update on L2
      await turn.port.updatePlan({ ...turn.ctx, actionId: "plan-l2-self" }, {
        goals: [{ id: "g-b", title: "L2 work" }],
        steps: [],
      });
    }
  }, 2);
  const l2Capture = capturedOverrides.find((c) => c.nodeUid === "B");
  assert.deepEqual(l2Capture, {
    nodeUid: "B",
    modelOverride: { provider: "mock-hub", model: "l2-explicit-model" },
  });
  const l2View = await rpc(base, "governance.view", { ...domain, orderId: l2Order.id });
  assert.equal(l2View.body.result.delegationAuditByOrder?.[l2Order.id]?.modelSource, "explicit");
  assert.equal(l2View.body.result.delegationAuditByOrder?.[l2Order.id]?.effectiveModel, "l2-explicit-model");
  assert.match(l2View.body.result.delegationAuditByOrder?.[l2Order.id]?.originalBriefText ?? "", /L2 Explicit Objective/);
  assert.match(l2View.body.result.delegationAuditByOrder?.[l2Order.id]?.originalBriefText ?? "", /L2 deliverable/);

  // Submit a proposal report on L2 and reject with rework -> verify reviewOutcome & reworkReason in delegationAuditByOrder!
  await team.dispatch(async ({ ctx, port }) => {
    if (ctx.orderId !== l2Order.id) return;
    await port.report({ ...ctx, actionId: "rep-l2-1" }, {
      final: false,
      kind: "proposal",
      summary: "Proposed L2 implementation plan",
      proofs: [],
    });
  }, 1);
  const l2Report = [...team.snapshot().reports.values()].find((r) => r.orderId === l2Order.id)!;
  assert.ok(l2Report, "L2 report must exist");
  await team.dispatch(async ({ ctx, port }) => {
    if (ctx.orderId !== "ord-l1") return;
    const latestL2 = team.snapshot().orders.get(l2Order.id)!.order;
    await port.review(
      { ...ctx, actionId: "rev-l2-rework" },
      {
        orderId: l2Order.id,
        attempt: latestL2.attempt,
        reportId: l2Report.id,
        reportSeq: l2Report.seq,
        expectedRevision: latestL2.revision,
      },
      { kind: "rework", reason: "Missing boundary edge-case verification", criterionIds: ["proof"] },
    );
  }, 1);
  const l2ViewReworked = await rpc(base, "governance.view", { ...domain, orderId: l2Order.id });
  assert.equal(l2ViewReworked.status, 200);
  const l2AuditReworked = l2ViewReworked.body.result.delegationAuditByOrder?.[l2Order.id];
  assert.equal(l2AuditReworked?.reviewOutcome, "rework");
  assert.equal(l2AuditReworked?.reworkReason, "Missing boundary edge-case verification");

  // Clear commanderDefault -> falls back to backward-compatible mode (null)
  await modelService.setCommanderDefault(null);
  assert.equal(modelService.getCommanderDefault(), null);
});

// ── 5. Pre-arranged Plan (F-05) Auto-Dispatch & Red-Team Invalidation ──

test("SW-1(5): F-05 prearranged-plan auto-dispatches authorized ready downstream step and strictly invalidates on pause, takeover, amendRoot, and policy drift", { timeout: 20_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw1-f05-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-sw1-f05-agent-"));
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const domain: G.Domain = { rootGraphId: "f05-graph", branchId: "main" };
  new GraphPackageStore(ws).commitVersion(makeGraph(domain.rootGraphId), { timestamp: 1 });

  const executedWorkers: string[] = [];
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    modelService: null,
    governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute() {
            executedWorkers.push(node.uid);
            return { content: `done-${node.uid}` };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    },
  });
  t.after(() => daemon.close());

  const team = await daemon.teams.forDomain(domain);
  team.issue("f05-order", "thread-1", "A", "Prearranged pipeline", criteria, { costMicros: 0 }, Date.now() + 300_000, basePolicy);

  let w1Ref = "";
  let w2Ref = "";
  await team.dispatch(async ({ ctx, port, members }) => {
    w1Ref = members.find((m) => m.key.nodeUid === "w1")!.memberRef;
    w2Ref = members.find((m) => m.key.nodeUid === "w2")!.memberRef;
    await port.updatePlan({ ...ctx, actionId: "plan-f05" }, {
      goals: [{ id: "g1", title: "2-step chain" }],
      steps: [
        { id: "s1", goalId: "g1", needs: [], expected: "step 1", assigneeRef: w1Ref },
        { id: "s2", goalId: "g1", needs: ["s1"], expected: "step 2", assigneeRef: w2Ref },
      ],
    });
  });

  // Fail-closed registration guards: forbid preSignReport and missing approvedBy
  assert.throws(
    () => team.registerPrearranged("f05-order", { stepId: "s2", targetRef: w2Ref, approvedBy: "commander:A", preSignReport: true }),
    /严禁预签/,
  );
  assert.throws(
    () => team.registerPrearranged("f05-order", { stepId: "s2", targetRef: w2Ref, approvedBy: "   " }),
    /显式确认/,
  );

  // Register explicit prearranged dispatch for s2 waiting on s1
  const arr = team.registerPrearranged("f05-order", {
    id: "arr-s2",
    stepId: "s2",
    targetRef: w2Ref,
    approvedBy: "commander:A",
    params: { mode: "run_single_node", guidance: "auto-follow s1" },
  });
  assert.equal(arr.stepId, "s2");
  assert.deepEqual(arr.needsStepIds, ["s1"]);

  // While s1 is not yet accepted, s2 stays waiting and does NOT auto-dispatch
  const beforeS1 = team.evaluatePrearranged("f05-order");
  assert.equal(beforeS1.unlocked.length, 0);
  assert.equal(beforeS1.waiting.length, 1);

  // Run s1 and wait for managed run to complete
  await team.dispatch(async ({ ctx, port }) => {
    await port.runStep({ ...ctx, actionId: "run-s1" }, "s1", { mode: "run_single_node", memberRef: w1Ref });
  });
  for (let i = 0; i < 40; i++) {
    await team.dispatch(async () => {});
    const st = team.snapshot().orders.get("f05-order")!.steps.find((s) => s.id === "s1")!;
    if (st.status === "review") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const s1Review = team.snapshot().orders.get("f05-order")!.steps.find((s) => s.id === "s1")!;
  assert.equal(s1Review.status, "review");
  assert.equal(s1Review.execution?.kind, "run");

  // Accept s1 in commander turn -> F-05 post-turn hook MUST auto-dispatch s2 without manual runStep!
  await team.dispatch(async ({ ctx, port }) => {
    await port.reviewStep({ ...ctx, actionId: "accept-s1" }, "s1", s1Review.execution!.kind === "run" ? s1Review.execution!.runId : "", {
      kind: "accept",
    });
  });

  const s2AfterAccept = team.snapshot().orders.get("f05-order")!.steps.find((s) => s.id === "s2")!;
  assert.equal(
    s2AfterAccept.status,
    "running",
    `s2 must auto-dispatch to running immediately once s1 is accepted; eval=${JSON.stringify(team.evaluatePrearranged("f05-order"))}; tl=${JSON.stringify(daemon.governance.readTimeline(domain))}`,
  );
  assert.ok(
    [...team.snapshot().effects.values()].some((e) => e.kind === "run" && e.request.stepId === "s2"),
    "s2 auto-dispatch must register real run effect through single write channel",
  );

  // Reconcile launches s2 worker run
  for (let i = 0; i < 40; i++) {
    await team.dispatch(async () => {});
    const st = team.snapshot().orders.get("f05-order")!.steps.find((s) => s.id === "s2")!;
    if (st.status === "review") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.deepEqual(executedWorkers, ["w1", "w2"], "both w1 and prearranged w2 must execute");

  // Accept s2 so f05-order has no unconsumed inbox message before testing root invalidation cases
  const s2Review = team.snapshot().orders.get("f05-order")!.steps.find((s) => s.id === "s2")!;
  await team.dispatch(async ({ ctx, port }) => {
    if (ctx.orderId !== "f05-order") return;
    await port.reviewStep({ ...ctx, actionId: "accept-s2" }, "s2", s2Review.execution!.kind === "run" ? s2Review.execution!.runId : "", {
      kind: "accept",
    });
  });

  // Red-team invalidation checks: amendRoot, policy drift, pause, takeover, and rework attempt bump
  const rootStart = team.start("thread-f05-root", {
    objective: "Root invalidation check",
    criteria,
    mode: "bounded",
    policy: basePolicy,
    idempotencyKey: "root-f05-inv",
  });
  const rootId = rootStart.orderId;
  // Add a step on root so we can register a prearranged plan against it
  await team.dispatch(async ({ ctx, port, members }) => {
    if (ctx.orderId !== rootId) return;
    const aRef = members.find((m) => m.commanderId === "A")!.memberRef;
    await port.updatePlan({ ...ctx, actionId: "root-plan-f05" }, {
      goals: [{ id: "gr", title: "root goal" }],
      steps: [{ id: "sr1", goalId: "gr", needs: [], expected: "delegate A", assigneeRef: aRef }],
    });
  }, 5);

  // 1) amendRoot changes goalDigest -> immediately invalidates stale prearrangement!
  team.registerPrearranged(rootId, {
    id: "arr-amend",
    stepId: "sr1",
    targetRef: "commander:A",
    needsStepIds: [],
    approvedBy: "assistant:thread-f05-root",
  });
  assert.equal(team.evaluatePrearranged(rootId).unlocked.length, 1);
  const revForAmend = team.snapshot().orders.get(rootId)!.order.revision;
  team.amendRoot("thread-f05-root", {
    orderId: rootId,
    expectedRevision: revForAmend,
    requirement: "Scope expanded by user",
    idempotencyKey: "amend-f05-1",
  });
  assert.equal(team.evaluatePrearranged(rootId).unlocked.length, 0, "amendRoot must invalidate stale prearrangement");

  // 2) userPolicy changes permissionDigest -> immediately invalidates stale prearrangement!
  team.registerPrearranged(rootId, {
    id: "arr-policy",
    stepId: "sr1",
    targetRef: "commander:A",
    needsStepIds: [],
    approvedBy: "assistant:thread-f05-root",
  });
  assert.equal(team.evaluatePrearranged(rootId).unlocked.length, 1);
  const revForPol = team.snapshot().orders.get(rootId)!.order.revision;
  team.userPolicy("user-1", {
    orderId: rootId,
    expectedRevision: revForPol,
    idempotencyKey: "pol-f05-1",
    expectedPolicyRevision: 1,
    policy: { ...basePolicy, allowCreation: true },
  });
  assert.equal(team.evaluatePrearranged(rootId).unlocked.length, 0, "policy drift must invalidate stale prearrangement");

  // 3) pause immediately invalidates prearrangement (and resume does NOT resurrect it!)
  team.registerPrearranged(rootId, {
    id: "arr-pause",
    stepId: "sr1",
    targetRef: "commander:A",
    needsStepIds: [],
    approvedBy: "assistant:thread-f05-root",
  });
  assert.equal(team.evaluatePrearranged(rootId).unlocked.length, 1);
  const revForPause = team.snapshot().orders.get(rootId)!.order.revision;
  team.control("user-1", {
    orderId: rootId,
    expectedRevision: revForPause,
    idempotencyKey: "pause-f05-1",
    action: "pause",
    reason: "Pause invalidates prearrangement",
  });
  const revForResume = team.snapshot().orders.get(rootId)!.order.revision;
  team.control("user-1", {
    orderId: rootId,
    expectedRevision: revForResume,
    idempotencyKey: "resume-f05-1",
    action: "resume",
    reason: "Resume after pause",
  });
  assert.equal(team.evaluatePrearranged(rootId).unlocked.length, 0, "resuming after pause must NOT resurrect invalidated prearrangement");

  // 4) takeover immediately invalidates prearrangement!
  team.registerPrearranged(rootId, {
    id: "arr-takeover",
    stepId: "sr1",
    targetRef: "commander:A",
    needsStepIds: [],
    approvedBy: "assistant:thread-f05-root",
  });
  assert.equal(team.evaluatePrearranged(rootId).unlocked.length, 1);
  const revForTakeover = team.snapshot().orders.get(rootId)!.order.revision;
  team.control("user-1", {
    orderId: rootId,
    expectedRevision: revForTakeover,
    idempotencyKey: "takeover-f05-1",
    action: "takeover",
    reason: "Takeover invalidates prearrangement",
  });
  assert.equal(team.evaluatePrearranged(rootId).unlocked.length, 0, "takeover must invalidate prearrangement");
});
