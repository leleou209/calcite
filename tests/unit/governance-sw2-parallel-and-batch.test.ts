/**
 * Wave SW-2 (Part B) · Parallel Domain Dispatch, Ephemeral Swarm Worker Pool,
 * Retire Request Unlock & Atomic Batch Dispatch (`governance_dispatch_batch`).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Governance as G, GraphTopologyDef } from "@calcite/contract";
import {
  assertAssistantGovernanceAllowlist,
  assertAssistantToolAllowlist,
  buildAssistantGovernanceTools,
  type AssistantGovernanceClaim,
  type AssistantGovernanceHost,
} from "@calcite/copilot";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import { createGovernanceTools } from "@calcite/node-agent";
import { EphemeralWorkerPool } from "../../apps/daemon/src/governance/ephemeral-pool.ts";
import {
  completeRequest,
  createRequest,
  resolveRequest,
} from "../../apps/daemon/src/governance/requests.ts";

const domain: G.Domain = { rootGraphId: "sw2_team", branchId: "main" };
const criteria: G.Order["criteria"] = [{ id: "proof", text: "verifiable output" }];
const readerPolicy: Omit<G.Policy, "revision"> = {
  allowedPrefabIds: ["builtin:reader", "builtin:commander"],
  allowCreation: true,
  allowDelegation: true,
  humanFinalReview: false,
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function seedSwarmGraph(ws: string): void {
  const graph: GraphTopologyDef = {
    schemaVersion: 2,
    id: domain.rootGraphId,
    name: "sw2_team",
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
        overrides: { authority: { role: "commander", commanderId: "A", level: 1 } },
      },
      B1: {
        uid: "B1",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: { authority: { role: "commander", commanderId: "B1", level: 2, parentCommanderId: "A" } },
      },
      B2: {
        uid: "B2",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: { authority: { role: "commander", commanderId: "B2", level: 2, parentCommanderId: "A" } },
      },
      wA1: {
        uid: "wA1",
        primitive: "worker",
        prefabId: "builtin:reader",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "wA1", authority: { role: "worker", ownerCommanderId: "A" }, tools: [], toolMode: "none", snapshotBeforeRun: false },
      },
      wA2: {
        uid: "wA2",
        primitive: "worker",
        prefabId: "builtin:reader",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "wA2", authority: { role: "worker", ownerCommanderId: "A" }, tools: [], toolMode: "none", snapshotBeforeRun: false },
      },
      wB1: {
        uid: "wB1",
        primitive: "worker",
        prefabId: "builtin:reader",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "wB1", authority: { role: "worker", ownerCommanderId: "B1" }, tools: [], toolMode: "none", snapshotBeforeRun: false },
      },
      wB2: {
        uid: "wB2",
        primitive: "worker",
        prefabId: "builtin:reader",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "wB2", authority: { role: "worker", ownerCommanderId: "B2" }, tools: [], toolMode: "none", snapshotBeforeRun: false },
      },
    },
  };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
}

async function openTestDaemon(ws: string) {
  seedSwarmGraph(ws);
  return createCalciteDaemon({
    workspaceDir: ws,
    agentDir: join(ws, "agent"),
    port: 0,
    modelService: null,
    governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute() { return { content: `ok:${node.uid}` }; },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    },
  });
}

// ── 1. Parallel openTeam.dispatch + Per-Order Mutual Exclusion ──

test("SW2-B1: openTeam.dispatch(limit=4) executes sibling orders truly concurrently while keeping same orderId mutually excluded", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw2-parallel-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const daemon = await openTestDaemon(ws);
  t.after(async () => daemon.close());

  const team = await daemon.teams.forDomain(domain);
  const limits: G.Limits = {
    costMicros: 0,
    maxNodes: 8,
    maxDepth: 3,
    parallelism: 4,
    maxAttempts: 2,
    maxIdleTurns: 6,
  };
  team.issue("root-par", "thread-par", "A", "parallel children", criteria, limits, undefined, readerPolicy);

  // Root A plans and delegates two sibling child orders B1 and B2 in one batch turn!
  await team.dispatch(async (turn) => {
    const toolset = createGovernanceTools({
      port: turn.port,
      ctx: turn.ctx,
      inbox: turn.messages.map((m) => m.id),
      teamBrief: turn.teamBrief,
      snapshot: { order: turn.state.order, goals: turn.state.goals, steps: turn.state.steps },
    });
    const ref = (uid: string) => turn.members.find((m) => m.key.nodeUid === uid)!.memberRef;
    const batchTool = toolset.tools.find((item) => item.name === "governance_dispatch_batch")!;
    assert.ok(batchTool, "commander turn with teamBrief/snapshot must expose governance_dispatch_batch");
    await batchTool.execute("batch-root", {
      actions: [
        {
          action: "updatePlan",
          args: {
            goals: [{ id: "g1", title: "fanout" }],
            steps: [
              { id: "s-b1", goalId: "g1", needs: [], expected: "child B1 output", assigneeRef: ref("B1") },
              { id: "s-b2", goalId: "g1", needs: [], expected: "child B2 output", assigneeRef: ref("B2") },
            ],
          },
        },
        {
          action: "issueOrder",
          args: { stepId: "s-b1", objective: "branch 1", criteria },
        },
        {
          action: "issueOrder",
          args: { stepId: "s-b2", objective: "branch 2", criteria },
        },
      ],
    }, undefined, undefined, undefined as never);
    await toolset.close();
  }, 1);

  const afterFanout = team.snapshot();
  const childOrders = [...afterFanout.orders.values()]
    .map((w) => w.order)
    .filter((o) => o.parent?.orderId === "root-par");
  assert.equal(childOrders.length, 2, "two sibling child orders must exist");
  const childByUid = new Map(
    childOrders.map((o) => [o.assignee.kind === "commander" ? o.assignee.nodeUid : "", o.id]),
  );
  const b1OrderId = childByUid.get("B1")!;
  const b2OrderId = childByUid.get("B2")!;
  assert.ok(b1OrderId && b2OrderId && b1OrderId !== b2OrderId);

  // Barrier latches: B1 waits until B2 is ALSO inside decide (and vice versa).
  // If dispatch were serial, this would deadlock and fail the 3s timeout!
  const b1Entered = deferred<void>();
  const b2Entered = deferred<void>();
  const releaseBarrier = deferred<void>();
  let inFlight = 0;
  let maxConcurrent = 0;
  const activePerOrder = new Map<string, number>();
  let sameOrderOverlapDetected = false;

  const parallelPromise = team.dispatch(async (turn) => {
    const uid = turn.ctx.actor.kind === "commander" ? turn.ctx.actor.nodeUid : "";
    const curForOrder = (activePerOrder.get(turn.ctx.orderId) ?? 0) + 1;
    activePerOrder.set(turn.ctx.orderId, curForOrder);
    if (curForOrder > 1) sameOrderOverlapDetected = true;

    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    try {
      if (uid === "B1") {
        b1Entered.resolve();
        await Promise.race([
          b2Entered.promise,
          new Promise((_, rej) => setTimeout(() => rej(new Error("B2 did not overlap concurrently with B1")), 3000)),
        ]);
        await releaseBarrier.promise;
        const wRef = turn.members.find((m) => m.key.nodeUid === "wB1")!.memberRef;
        await turn.port.updatePlan({ ...turn.ctx, actionId: "b1-plan" }, {
          goals: [{ id: "gb1", title: "B1 work" }],
          steps: [{ id: "sb1", goalId: "gb1", needs: [], expected: "proof B1", assigneeRef: wRef }],
        });
      } else if (uid === "B2") {
        b2Entered.resolve();
        await Promise.race([
          b1Entered.promise,
          new Promise((_, rej) => setTimeout(() => rej(new Error("B1 did not overlap concurrently with B2")), 3000)),
        ]);
        await releaseBarrier.promise;
        const wRef = turn.members.find((m) => m.key.nodeUid === "wB2")!.memberRef;
        await turn.port.updatePlan({ ...turn.ctx, actionId: "b2-plan" }, {
          goals: [{ id: "gb2", title: "B2 work" }],
          steps: [{ id: "sb2", goalId: "gb2", needs: [], expected: "proof B2", assigneeRef: wRef }],
        });
      }
    } finally {
      inFlight -= 1;
      activePerOrder.set(turn.ctx.orderId, (activePerOrder.get(turn.ctx.orderId) ?? 1) - 1);
    }
  }, 4);

  // Wait until BOTH B1 and B2 are simultaneously in-flight!
  await Promise.all([b1Entered.promise, b2Entered.promise]);
  assert.equal(maxConcurrent, 2, "B1 and B2 must overlap concurrently in wall-clock time");

  // While B1 & B2 are in-flight, a concurrent overlapping dispatch must NOT re-enter B1 or B2!
  let overlappingSawDuplicate = false;
  const overlappingCount = await team.dispatch(async (turn) => {
    if (turn.ctx.orderId === b1OrderId || turn.ctx.orderId === b2OrderId) {
      overlappingSawDuplicate = true;
    }
  }, 4);
  assert.equal(overlappingSawDuplicate, false, "same orderId must never run two overlapping turns");
  assert.equal(overlappingCount, 0, "no duplicate claims while sibling orders are active");

  // Unblock the barrier and let both sibling turns finish & commit cleanly.
  releaseBarrier.resolve();
  const claimed = await parallelPromise;
  assert.equal(claimed, 2, "dispatch(limit=4) must report 2 concurrently executed claims");
  assert.equal(sameOrderOverlapDetected, false);

  const afterParallel = team.snapshot();
  assert.equal(afterParallel.orders.get(b1OrderId)?.steps.length, 1, "B1 plan must be committed");
  assert.equal(afterParallel.orders.get(b2OrderId)?.steps.length, 1, "B2 plan must be committed");
});

// ── 2. Ephemeral Swarm Worker Pool + Host Wiring + Auto-GC ──

test("SW2-B2: EphemeralWorkerPool enforces caps, never mutates GraphTopologyDef, projects into view, and auto-GCs on terminal order", async (t) => {
  // Pure unit checks on EphemeralWorkerPool
  let clock = 1000;
  const pool = new EphemeralWorkerPool({ maxWorkers: 3, defaultMaxOrderWorkers: 2, now: () => ++clock });
  const w1 = pool.spawn({ orderId: "o1", prefabId: "builtin:reader", label: "scout-1", stepId: "s1", model: "gpt-5" });
  const w2 = pool.spawn({ orderId: "o1", prefabId: "builtin:engineer", label: "coder-1", status: "working", worktreePath: "/tmp/wt1" });
  assert.equal(w1.ephemeral, true);
  assert.equal(w1.status, "idle");
  assert.throws(() => pool.spawn({ orderId: "o1", prefabId: "builtin:reader", label: "overflow" }), /单任务|上限/);

  const w3 = pool.spawn({ orderId: "o2", prefabId: "builtin:reader", label: "scout-2" });
  assert.throws(() => pool.spawn({ orderId: "o3", prefabId: "builtin:reader", label: "global-overflow" }), /全局上限/);

  const updated = pool.updateStatus(w1.workerId, { status: "working", currentTool: "read_file", worktreePath: "/tmp/wt-r1" });
  assert.equal(updated.status, "working");
  assert.equal(updated.currentTool, "read_file");
  assert.equal(updated.worktreePath, "/tmp/wt-r1");

  const retiredW1 = pool.retire(w1.workerId, "done early");
  assert.equal(retiredW1.status, "retired");
  assert.equal(retiredW1.currentTool, undefined);
  assert.equal(retiredW1.retiredReason, "done early");
  assert.throws(() => pool.updateStatus(w1.workerId, { status: "working" }), /已退役/);

  const gcRetired = pool.gcOrder("o1", "order-stopped");
  assert.equal(gcRetired.length, 1);
  assert.equal(gcRetired[0]!.workerId, w2.workerId);
  assert.equal(pool.list("o1").length, 0);
  assert.equal(pool.list("o2").length, 1);
  assert.equal(pool.snapshot().length, 1);
  assert.equal(pool.list(undefined, { includeRetired: true }).length, 3);
  void w3;

  // Real GovernanceHost integration
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw2-ephemeral-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const daemon = await openTestDaemon(ws);
  t.after(async () => daemon.close());

  const pkgStore = new GraphPackageStore(ws);
  const topoBefore = structuredClone(pkgStore.loadTopology(domain.rootGraphId)!);
  const revBefore = structuredClone(pkgStore.getRevisionInfo(domain.rootGraphId)!);

  const team = await daemon.teams.forDomain(domain);
  team.issue("ord-e1", "th-1", "A", "ephemeral work", criteria, { maxNodes: 2 }, undefined, readerPolicy);
  team.issue("ord-e2", "th-2", "A", "sibling work", criteria, { maxNodes: 2 }, undefined, readerPolicy);

  const spawned1 = team.spawnEphemeralWorker({
    orderId: "ord-e1",
    stepId: "step-1",
    prefabId: "builtin:engineer",
    label: "Swarm Coder #1",
    provider: "anthropic",
    model: "claude-sonnet",
    status: "working",
    currentTool: "edit_file",
    worktreePath: "/tmp/wt-e1",
  });
  const spawned2 = team.spawnEphemeralWorker({
    orderId: "ord-e1",
    prefabId: "builtin:reader",
    label: "Swarm Reviewer #1",
  });
  // Respects order.limits.maxNodes (= 2)
  assert.throws(
    () => team.spawnEphemeralWorker({ orderId: "ord-e1", prefabId: "builtin:reader", label: "Over maxNodes" }),
    /上限 2/,
  );
  const siblingWorker = team.spawnEphemeralWorker({
    orderId: "ord-e2",
    prefabId: "builtin:reader",
    label: "Sibling Worker",
  });

  team.updateEphemeralWorker(spawned2.workerId, { status: "waiting", currentTool: "run_tests" });

  // View projects ephemeralWorkers cleanly (overall + per-order filter)
  const fullView = team.view({});
  assert.equal(fullView.ephemeralWorkers?.length, 3);
  const e1View = team.view({ orderId: "ord-e1" });
  assert.equal(e1View.ephemeralWorkers?.length, 2);
  assert.equal(
    e1View.ephemeralWorkers?.find((w) => w.workerId === spawned2.workerId)?.currentTool,
    "run_tests",
  );

  // GraphTopologyDef & revision MUST be completely untouched!
  assert.deepEqual(pkgStore.loadTopology(domain.rootGraphId), topoBefore, "GraphTopologyDef must never be mutated");
  assert.deepEqual(pkgStore.getRevisionInfo(domain.rootGraphId), revBefore, "graph revision must never advance");

  // Stopping ord-e1 automatically GCs ord-e1's ephemeral workers while leaving ord-e2 intact!
  const revE1 = team.snapshot().orders.get("ord-e1")!.order.revision;
  team.control("user-1", {
    orderId: "ord-e1",
    expectedRevision: revE1,
    idempotencyKey: "stop-e1",
    action: "stop",
    reason: "completed test",
  });

  assert.equal(team.view({ orderId: "ord-e1" }).ephemeralWorkers?.length, 0, "ord-e1 ephemeral workers must be auto-GC'd on stop");
  assert.equal(team.view({ orderId: "ord-e2" }).ephemeralWorkers?.length, 1, "sibling order workers must stay active");
  assert.equal(team.view({ orderId: "ord-e2" }).ephemeralWorkers?.[0]?.workerId, siblingWorker.workerId);
  assert.throws(
    () => team.spawnEphemeralWorker({ orderId: "ord-e1", prefabId: "builtin:reader", label: "After stop" }),
    /终态/,
  );
});

// ── 3. Unlock "retire" in requests.ts while keeping share/experience blocked ──

test("SW2-B3: requests.ts validates and accepts retire requests with scope enforcement while keeping share/experience rejected", () => {
  const cmd = (uid: string): G.Endpoint => ({ ...domain, nodeUid: uid, chamberPath: [], incarnation: "1", kind: "commander" });
  const assistant: G.Endpoint = { ...domain, kind: "assistant", threadId: "th-req" };
  const A = cmd("A");
  const B = cmd("B");
  const lim: G.Limits = { costMicros: 0, maxNodes: 6, maxDepth: 3, parallelism: 2, maxAttempts: 2, maxIdleTurns: 4 };
  const parent: G.OrderWrite = {
    expectedRevision: 1,
    order: {
      id: "ord-parent", issuer: assistant, assignee: A, attempt: 1, revision: 2,
      mode: "bounded", policyRevision: 1, objective: "parent", criteria, limits: lim, status: "running",
    },
    goals: [],
    steps: [{
      id: "s1", goalId: "g1", needs: [], expected: "child", assignee: B,
      status: "running", execution: { kind: "child", orderId: "ord-child" },
    }],
  };
  const child: G.OrderWrite = {
    expectedRevision: 1,
    order: {
      id: "ord-child", issuer: A, assignee: B, parent: { orderId: "ord-parent", stepId: "s1" },
      attempt: 1, revision: 2, mode: "bounded", policyRevision: 1, objective: "child", criteria, limits: lim, status: "running",
    },
    goals: [],
    steps: [{ id: "w1", goalId: "g1", needs: [], expected: "work", assignee: B, status: "ready" }],
  };

  // Invalid retire inputs rejected
  assert.throws(
    () => createRequest(child, B, { kind: "retire", reason: "清理", memberRefs: [] }, "ret-empty", { parent }),
    /至少需要一个/,
  );
  assert.throws(
    () => createRequest(child, B, { kind: "retire", reason: "清理", memberRefs: ["eph_1", "eph_1"] }, "ret-dup", { parent }),
    /不能重复/,
  );
  assert.throws(
    () => createRequest(child, B, { kind: "retire", reason: "越权清理", memberRefs: ["other-scope"] }, "ret-scope", {
      parent,
      retirableMemberRefs: ["eph_1", "eph_2"],
    }),
    /超出当前管辖范围/,
  );

  // Valid retire accepted + canonical order-independent digest
  const rec1 = createRequest(child, B, {
    kind: "retire", reason: "释放闲置临时工人", stepId: "w1", memberRefs: ["eph_2", "eph_1"],
  }, "ret-ok-1", { parent, retirableMemberRefs: ["eph_1", "eph_2"] });
  const rec2 = createRequest(child, B, {
    kind: "retire", reason: "释放闲置临时工人", stepId: "w1", memberRefs: ["eph_1", "eph_2"],
  }, "ret-ok-2", { parent, retirableMemberRefs: ["eph_1", "eph_2"] });
  assert.equal(rec1.state, "pending");
  assert.equal(rec1.input.kind, "retire");
  assert.equal(rec1.digest, rec2.digest, "retire digest must canonicalize memberRefs ordering");

  // Resolution checks: answer forbidden, out-of-scope approval rejected, in-scope approval + completeRequest succeed
  assert.throws(() => resolveRequest(rec1, A, {
    requestId: rec1.id, expectedRequestRevision: rec1.revision, digest: rec1.digest,
    outcome: "answer", reason: "not support",
  }), /只有求助/);
  assert.throws(() => resolveRequest(rec1, A, {
    requestId: rec1.id, expectedRequestRevision: rec1.revision, digest: rec1.digest,
    outcome: "approve", reason: "approve",
  }, { retirableMemberRefs: ["eph_1"] }), /超出当前管辖范围/);

  const approved = resolveRequest(rec1, A, {
    requestId: rec1.id, expectedRequestRevision: rec1.revision, digest: rec1.digest,
    outcome: "approve", reason: "同意退役",
  }, { retirableMemberRefs: ["eph_1", "eph_2"] });
  assert.equal(approved.request.state, "approved");
  assert.deepEqual(approved.ledger, []);

  const applied = completeRequest(approved.request, { state: "applied", ref: "retire:eph_1,eph_2" });
  assert.equal(applied.request.state, "applied");

  // share / experience remain explicitly blocked
  assert.throws(
    () => createRequest(child, B, { kind: "share", reason: "x", memberRefs: ["m"] }, "sh-1", { parent }),
    /当前阶段不支持/,
  );
  assert.throws(
    () => createRequest(child, B, { kind: "experience", reason: "x", evidenceRefs: ["e"], lesson: "l" }, "ex-1", { parent }),
    /当前阶段不支持/,
  );
});

// ── 4. Atomic Batch Dispatch Tool (`governance_dispatch_batch`) on Commander & Copilot ──

test("SW2-B4: governance_dispatch_batch runs composite plan + multi-runStep in one commander turn while preserving single-write guard", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw2-batch-cmd-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const daemon = await openTestDaemon(ws);
  t.after(async () => daemon.close());

  const team = await daemon.teams.forDomain(domain);
  team.issue("ord-batch", "th-batch", "A", "batch run", criteria, { maxNodes: 8, parallelism: 4 }, undefined, readerPolicy);

  let batchOutput: { ok: boolean; count: number; finalRevision: number; receipts: Array<{ action: string; receipt: G.Receipt }> } | undefined;
  let secondWriteError = "";

  await team.dispatch(async (turn) => {
    const ref = (uid: string) => turn.members.find((m) => m.key.nodeUid === uid)!.memberRef;
    const toolset = createGovernanceTools({
      port: turn.port,
      ctx: turn.ctx,
      inbox: turn.messages.map((m) => m.id),
      teamBrief: turn.teamBrief,
      snapshot: { order: turn.state.order, goals: turn.state.goals, steps: turn.state.steps },
    });
    const batchTool = toolset.tools.find((item) => item.name === "governance_dispatch_batch")!;
    assert.ok(batchTool);

    // Pre-validation rejects conflicting batch (duplicate stepId / plan after runStep / forged actor) WITHOUT burning turn quota!
    await assert.rejects(
      batchTool.execute("bad-1", {
        actions: [
          { action: "runStep", args: { stepId: "s1", target: { memberRef: ref("wA1") } } },
          { action: "updatePlan", args: { goals: [{ id: "g", title: "late" }], steps: [] } },
        ],
      }, undefined, undefined, undefined as never),
      /updatePlan 必须排在/,
    );
    await assert.rejects(
      batchTool.execute("bad-2", {
        actions: [
          { action: "runStep", args: { stepId: "s1", target: { memberRef: ref("wA1") } } },
          { action: "runStep", args: { stepId: "s1", target: { memberRef: ref("wA2") } } },
        ],
      }, undefined, undefined, undefined as never),
      /重复操作步骤/,
    );
    await assert.rejects(
      batchTool.execute("bad-3", {
        actor: { kind: "commander" },
        actions: [{ action: "updatePlan", args: { goals: [], steps: [] } }],
      }, undefined, undefined, undefined as never),
      /身份或回合字段/,
    );
    assert.equal(toolset.wrote, false, "rejected pre-validation must not consume turn write quota");

    // Valid composite batch: updatePlan + 2 concurrent-ready runStep dispatches in ONE turn!
    const res = await batchTool.execute("batch-ok", {
      actions: [
        {
          action: "updatePlan",
          args: {
            goals: [{ id: "g1", title: "parallel workers" }],
            steps: [
              { id: "s1", goalId: "g1", needs: [], expected: "part 1", assigneeRef: ref("wA1") },
              { id: "s2", goalId: "g1", needs: [], expected: "part 2", assigneeRef: ref("wA2") },
            ],
          },
        },
        { action: "runStep", args: { stepId: "s1", target: { memberRef: ref("wA1"), mode: "run_single_node" } } },
        { action: "runStep", args: { stepId: "s2", target: { memberRef: ref("wA2"), mode: "run_single_node" } } },
      ],
    }, undefined, undefined, undefined as never);
    batchOutput = res.details as typeof batchOutput;
    assert.equal(toolset.wrote, true);

    // Individual write after batch in the SAME turn must still be rejected!
    const reportTool = toolset.tools.find((item) => item.name === "report")!;
    try {
      await reportTool.execute("second-write", { final: false, summary: "blocked" }, undefined, undefined, undefined as never);
    } catch (err) {
      secondWriteError = err instanceof Error ? err.message : String(err);
    }
    await toolset.close();
  }, 1);

  assert.equal(batchOutput?.ok, true);
  assert.equal(batchOutput?.count, 3);
  assert.deepEqual(batchOutput?.receipts.map((r) => r.action), ["updatePlan", "runStep", "runStep"]);
  assert.ok(batchOutput!.receipts[1]!.receipt.revision > batchOutput!.receipts[0]!.receipt.revision);
  assert.ok(batchOutput!.receipts[2]!.receipt.revision > batchOutput!.receipts[1]!.receipt.revision);
  assert.match(secondWriteError, /每回合只允许一次写入/);

  const snap = team.snapshot();
  const orderWrite = snap.orders.get("ord-batch")!;
  assert.equal(orderWrite.steps.length, 2);
  assert.equal(orderWrite.steps[0]!.status, "running");
  assert.equal(orderWrite.steps[1]!.status, "running");
  assert.equal([...snap.effects.values()].filter((e) => e.kind === "run").length, 2, "both run effects must be committed");
});

test("SW2-B5: copilot governance_dispatch_batch executes root plan + delegate in one turn and satisfies strict allowlists", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw2-batch-copilot-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const daemon = await openTestDaemon(ws);
  t.after(async () => daemon.close());

  const team = await daemon.teams.forDomain(domain);
  const threadId = "thread-root-batch";
  const endpoint: G.Endpoint = { ...domain, kind: "assistant", threadId };
  const started = team.start(threadId, {
    objective: "root batch dispatch",
    criteria,
    limits: { maxNodes: 8, parallelism: 4 },
    mode: "bounded",
    policy: readerPolicy,
    idempotencyKey: "start-root-batch",
  });

  const host: AssistantGovernanceHost = {
    domain,
    endpoint,
    start: (input) => team.start(threadId, input),
    view: (input) => team.view(input ?? {}),
    dispatch: async () => ({ claimed: 0, handled: 0 }),
    reviewRoot: (ruling) => team.reviewRoot(endpoint, ruling),
    authorizeStart: () => {},
  };

  let batchJson: Record<string, unknown> | undefined;
  let secondText = "";
  let toolNames: string[] = [];

  await team.dispatch(async (turn) => {
    let serial = 0;
    const claim: AssistantGovernanceClaim = {
      ctx: turn.ctx,
      state: turn.state,
      members: turn.members,
      teamBrief: turn.teamBrief,
      reports: turn.reports,
      children: turn.children,
      requests: turn.requests,
      messages: turn.messages,
      port: turn.port,
      actionId: (tool, callId) => `gov:${turn.ctx.orderId}:${turn.ctx.lease}:${++serial}:${tool}:${callId}`,
    };
    const tools = buildAssistantGovernanceTools({
      host,
      threadId,
      turnId: "turn-root-batch",
      claim,
    });
    toolNames = tools.map((item) => item.name);
    assert.ok(toolNames.includes("governance_dispatch_batch"));
    assertAssistantToolAllowlist(toolNames, { allowGovernanceTools: true });
    assertAssistantGovernanceAllowlist(toolNames, toolNames);

    const aRef = turn.members.find((m) => m.key.nodeUid === "A")!.memberRef;
    const batchTool = tools.find((item) => item.name === "governance_dispatch_batch")!;
    const out = await batchTool.execute("copilot-batch-1", {
      actions: [
        {
          action: "plan",
          args: {
            goals: [{ id: "g-root", title: "delegate to A" }],
            steps: [{ id: "step-a", goalId: "g-root", needs: [], expected: "deliverable", assigneeRef: aRef }],
          },
        },
        {
          action: "delegate",
          args: { stepId: "step-a", objective: "sub-order A", criteria },
        },
      ],
    }, undefined, undefined, undefined as never);
    batchJson = JSON.parse((out.content[0] as { text: string }).text) as Record<string, unknown>;

    // Single-write guard on separate write call after batch
    const reportTool = tools.find((item) => item.name === "governance_report")!;
    const second = await reportTool.execute("copilot-second", {
      final: false, summary: "should fail",
    }, undefined, undefined, undefined as never);
    secondText = (second.content[0] as { text: string }).text;
  }, 1);

  assert.equal(batchJson?.ok, true);
  assert.equal(batchJson?.count, 2);
  assert.match(secondText, /ERROR: 一次治理回合只能提交一个写入/);

  const snap = team.snapshot();
  const rootWrite = snap.orders.get(started.orderId)!;
  assert.equal(rootWrite.steps.length, 1);
  assert.equal(rootWrite.steps[0]!.execution?.kind, "child");
  const childId = rootWrite.steps[0]!.execution?.kind === "child" ? rootWrite.steps[0]!.execution.orderId : "";
  assert.ok(snap.orders.has(childId), "delegated child order must be persisted in store");
});
