/**
 * S02 · Deterministic High-Pressure AI Cluster, Supervision Diffusion,
 * Quota Circuit-Breaker, LangGraph ReAct & Copilot Stress Suite.
 *
 * Rules:
 * - Zero real network / external LLM calls; 100% deterministic.
 * - Strict temp isolation inside `os.tmpdir()` (NEVER touches host `~/.calcite/agent`).
 * - Cleans up all temp dirs, daemons, servers, and timers in `t.after()`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { SlotArchiveStore } from "@calcite/archive";
import type {
  CompiledNodePlan,
  GateDecision,
  GateRequest,
  Governance as G,
  GraphMessageRecord,
  GraphOp,
  GraphTopologyDef,
  NodeRequestV2,
} from "@calcite/contract";
import {
  AssistantGoalStore,
  AssistantService,
  AssistantWaitHookRegistry,
  InMemoryProposalSink,
  WORKSPACE_ASSISTANT_GRAPH_ID,
  buildAssistantTools,
  createWaitHookTools,
  wakeWaitHooksForThread,
  type AssistantInspectPorts,
  type CopilotSession,
  type CreateCopilotSessionDeps,
  type SessionRunner,
} from "@calcite/copilot";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphEditor, GraphPackageStore, collectAuthorityTree, diagnoseGraphV2 } from "@calcite/graph";
import {
  DefaultExecutorFactoryV2,
  GlobalKnowledgeLibrary,
  GlobalVaultStore,
  PiNodeExecutorV2,
  ProviderAvailabilityService,
  SubgraphNodeExecutor,
  createGovernanceTools,
  createOpenCodeGoQuotaAdapter,
  fingerprintCredential,
  type PiSessionCreateArgs,
  type PiSessionLike,
  type ProviderQuotaAdapter,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";
import { WorkspaceCatalog } from "@calcite/store";
import { createWorkspaceVcs } from "@calcite/vcs";

import { GovernanceRuntime } from "../../apps/daemon/src/governance-runtime.ts";
import { TeamRegistry } from "../../apps/daemon/src/governance/host.ts";
import {
  AdaptiveConcurrencyController,
  selectWorkerForStep,
  type WorkerCandidate,
} from "../../apps/daemon/src/governance/load-balancer.ts";
import { unifiedAccount } from "../../apps/daemon/src/governance/accounting.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function parseToolJson(raw: unknown): { text: string; json?: Record<string, unknown>; isError: boolean } {
  const content = (raw as { content?: Array<{ type: string; text?: string }> })?.content ?? [];
  const text = content.find((c) => c.type === "text")?.text ?? "";
  if (text.startsWith("ERROR:")) return { text, isError: true };
  try {
    return { text, json: JSON.parse(text) as Record<string, unknown>, isError: false };
  } catch {
    return { text, isError: false };
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// TRACK A: Supervision Diffusion & Multi-Level Commander Tree Under Chaos
// ══════════════════════════════════════════════════════════════════════════════

function buildMultiLevelChaosGraph(graphId: string): GraphTopologyDef {
  const nodes: GraphTopologyDef["nodes"] = {
    C1: {
      uid: "C1",
      primitive: "worker",
      prefabId: "builtin:commander",
      lifecycle: "active",
      execMode: "active",
      overrides: {
        label: "Root Commander C1",
        authority: { role: "commander", commanderId: "C1", level: 1 },
        commander: {
          diffusionPolicy: {
            strategy: "least_loaded",
            maxConcurrency: 8,
            autoVerify: { enabled: true, prefabId: "builtin:script-test", maxAutoReworks: 1 },
          },
        },
      },
    },
    C2a: {
      uid: "C2a",
      primitive: "worker",
      prefabId: "builtin:commander",
      lifecycle: "active",
      execMode: "active",
      overrides: {
        label: "Sub Commander C2a",
        authority: { role: "commander", commanderId: "C2a", level: 2, parentCommanderId: "C1" },
        commander: {
          diffusionPolicy: {
            strategy: "least_loaded",
            maxConcurrency: 6,
            autoVerify: { enabled: true, prefabId: "builtin:script-test", maxAutoReworks: 1 },
          },
        },
      },
    },
    C2b: {
      uid: "C2b",
      primitive: "worker",
      prefabId: "builtin:commander",
      lifecycle: "active",
      execMode: "active",
      overrides: {
        label: "Sub Commander C2b",
        authority: { role: "commander", commanderId: "C2b", level: 2, parentCommanderId: "C1" },
        commander: {
          diffusionPolicy: { strategy: "round_robin", maxConcurrency: 6 },
        },
      },
    },
  };
  for (let i = 1; i <= 3; i += 1) {
    nodes[`wA${i}`] = {
      uid: `wA${i}`,
      primitive: "worker",
      prefabId: "builtin:reader",
      lifecycle: "active",
      execMode: "active",
      overrides: {
        label: `wA${i}`,
        authority: { role: "worker", ownerCommanderId: "C2a" },
        tools: [],
        toolMode: "none",
        snapshotBeforeRun: false,
      },
    };
  }
  for (let i = 1; i <= 3; i += 1) {
    nodes[`wB${i}`] = {
      uid: `wB${i}`,
      primitive: "worker",
      prefabId: "builtin:reader",
      lifecycle: "active",
      execMode: "active",
      overrides: {
        label: `wB${i}`,
        authority: { role: "worker", ownerCommanderId: "C2b" },
        tools: [],
        toolMode: "none",
        snapshotBeforeRun: false,
      },
    };
  }
  return {
    schemaVersion: 2,
    id: graphId,
    name: graphId,
    version: 1,
    profileTags: ["stress"],
    maxLoopCount: 3,
    blackboard: {},
    edges: {},
    nodes,
  };
}

test("S02-A1: 3-level Commander tree under chaos (8+ concurrent pool/ephemeral workers, partial failures, autoVerify rework + escalation, slow worker stall, convergence)", { timeout: 30_000 }, async (t) => {
  const ws = makeTempDir("calcite-s02-a1-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const domain: G.Domain = { rootGraphId: "s02_chaos_tree", branchId: "main" };
  const criteria: G.Order["criteria"] = [{ id: "deliver", text: "verified" }];
  const policy: Omit<G.Policy, "revision"> = {
    allowedPrefabIds: ["builtin:commander", "builtin:reader", "builtin:script-test"],
    allowCreation: true,
    allowDelegation: true,
    humanFinalReview: false,
  };
  new GraphPackageStore(ws).commitVersion(buildMultiLevelChaosGraph(domain.rootGraphId), { timestamp: 1 });

  let inFlightWorkers = 0;
  let peakConcurrentWorkers = 0;
  const workerAttempts = new Map<string, number>();
  const ephemeralDispatches: string[] = [];
  const slowWorkerGate = deferred<void>();
  let slowWorkerEntered = false;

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
          async execute(req: NodeRequestV2) {
            inFlightWorkers += 1;
            peakConcurrentWorkers = Math.max(peakConcurrentWorkers, inFlightWorkers);
            try {
              const stepMatch = String(req.input ?? "").match(/step:([a-z0-9_-]+)/i);
              const stepTag = stepMatch?.[1] ?? node.uid;
              const attempt = (workerAttempts.get(stepTag) ?? 0) + 1;
              workerAttempts.set(stepTag, attempt);

              // Inject chaos behaviors per step:
              if (stepTag === "sa_flaky" && attempt === 1) {
                await delay(15);
                return { content: "DRAFT_NEEDS_REWORK" };
              }
              if (stepTag === "sa_hardfail") {
                await delay(10);
                return { content: `BROKEN_OUTPUT_ATTEMPT_${attempt}` };
              }
              if (stepTag === "sb_slow") {
                slowWorkerEntered = true;
                await slowWorkerGate.promise;
                return { content: `verified:${node.uid}:sb_slow` };
              }
              await delay(25);
              return { content: `verified:${node.uid}:${stepTag}:attempt${attempt}` };
            } finally {
              inFlightWorkers -= 1;
            }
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
    // Verifier ephemeral runs (`builtin:script-test`)
    if (req.spec.prefabId === "builtin:script-test") {
      const pass = req.goal.includes("verified:");
      return {
        status: "completed",
        runId: req.runId,
        output: {
          content: pass ? "PASS" : "REJECT",
          verdict: pass ? "PASS" : "REJECT",
          reason: pass ? "verified marker found" : "missing verified marker",
        },
      };
    }
    inFlightWorkers += 1;
    peakConcurrentWorkers = Math.max(peakConcurrentWorkers, inFlightWorkers);
    ephemeralDispatches.push(req.stepId);
    try {
      await delay(25);
      return {
        status: "completed",
        runId: req.runId,
        output: { content: `verified:ephemeral:${req.stepId}:${req.workerId}` },
      };
    } finally {
      inFlightWorkers -= 1;
    }
  });

  const team = await daemon.teams.forDomain(domain);
  const limits: G.Limits = {
    costMicros: 0,
    maxNodes: 12,
    maxDepth: 4,
    parallelism: 8,
    maxAttempts: 3,
    maxIdleTurns: 8,
  };
  team.issue("root-chaos", "th-chaos", "C1", "Deliver 3-level chaos swarm", criteria, limits, Date.now() + 120_000, policy);

  let c2aOrderId = "";
  let c2bOrderId = "";
  let c2aEscalationHandled = false;
  let serial = 0;
  const nextTool = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: `chaos-${++serial}` });

  // Drive multi-level concurrent turns until root reaches awaiting_review
  let releasedSlow = false;
  for (let tick = 0; tick < 160; tick += 1) {
    if (slowWorkerEntered && !releasedSlow && tick >= 6) {
      releasedSlow = true;
      slowWorkerGate.resolve();
    }
    await team.recover();
    const count = await team.dispatch(async (turn) => {
      const uid = turn.ctx.actor.kind === "commander" ? turn.ctx.actor.nodeUid : "";
      const refOf = (targetUid: string) => turn.members.find((m) => m.key.nodeUid === targetUid)!.memberRef;

      if (uid === "C1") {
        if (!turn.state.steps.length) {
          const ts = createGovernanceTools({
            port: turn.port,
            ctx: turn.ctx,
            inbox: turn.messages.map((m) => m.id),
            teamBrief: turn.teamBrief,
            snapshot: { order: turn.state.order, goals: turn.state.goals, steps: turn.state.steps },
          });
          const batchTool = ts.tools.find((x) => x.name === "governance_dispatch_batch")!;
          await batchTool.execute(
            "c1-fanout",
            {
              actions: [
                {
                  action: "updatePlan",
                  args: {
                    goals: [{ id: "g-root", title: "Root fanout" }],
                    steps: [
                      { id: "sub-a", goalId: "g-root", needs: [], expected: "verified branch A", assigneeRef: refOf("C2a") },
                      { id: "sub-b", goalId: "g-root", needs: [], expected: "verified branch B", assigneeRef: refOf("C2b") },
                    ],
                  },
                },
                { action: "issueOrder", args: { stepId: "sub-a", objective: "Sub-branch A (5 pool steps)", criteria } },
                { action: "issueOrder", args: { stepId: "sub-b", objective: "Sub-branch B (5 pool steps)", criteria } },
              ],
            },
            undefined,
            undefined,
            undefined as never,
          );
          await ts.close();
          const snap = team.snapshot();
          for (const w of snap.orders.values()) {
            if (w.order.parent?.orderId === "root-chaos" && w.order.assignee.kind === "commander") {
              if (w.order.assignee.nodeUid === "C2a") c2aOrderId = w.order.id;
              if (w.order.assignee.nodeUid === "C2b") c2bOrderId = w.order.id;
            }
          }
          return;
        }
        const awaiting = turn.children.find((c) => c.status === "awaiting_review" && c.activeReportId);
        if (awaiting) {
          const rep = turn.reports.find((r) => r.id === awaiting.activeReportId)!;
          await turn.port.review(
            nextTool(turn.ctx),
            { orderId: awaiting.id, attempt: awaiting.attempt, reportId: rep.id, reportSeq: rep.seq, expectedRevision: awaiting.revision },
            { kind: "accept" },
          );
          return;
        }
        if (turn.state.steps.every((s) => s.status === "accepted")) {
          const aRep = team.snapshot().orders.get(c2aOrderId)!.order.activeReportId!;
          const bRep = team.snapshot().orders.get(c2bOrderId)!.order.activeReportId!;
          await turn.port.report(nextTool(turn.ctx), {
            final: true,
            summary: "verified 3-level chaos swarm converged cleanly",
            proofs: [
              { criterionId: "deliver", ref: aRep },
              { criterionId: "deliver", ref: bRep },
            ],
          });
          return;
        }
        return;
      }

      if (uid === "C2a") {
        // 5 pool steps onto 3 static workers -> forces at least 2 ephemeral bursts + flaky autoVerify + hardfail escalation!
        if (!turn.state.steps.length) {
          const ts = createGovernanceTools({
            port: turn.port,
            ctx: turn.ctx,
            inbox: turn.messages.map((m) => m.id),
            teamBrief: turn.teamBrief,
            snapshot: { order: turn.state.order, goals: turn.state.goals, steps: turn.state.steps },
          });
          const batchTool = ts.tools.find((x) => x.name === "governance_dispatch_batch")!;
          const stepIds = ["sa_1", "sa_flaky", "sa_hardfail", "sa_burst1", "sa_burst2"];
          await batchTool.execute(
            "c2a-burst",
            {
              actions: [
                {
                  action: "updatePlan",
                  args: {
                    goals: [{ id: "ga", title: "Branch A diffusion" }],
                    steps: stepIds.map((id) => ({
                      id,
                      goalId: "ga",
                      needs: [],
                      expected: `step:${id} verified`,
                      assigneeRef: "pool:builtin:reader",
                    })),
                  },
                },
                ...stepIds.map((id) => ({
                  action: "runStep",
                  args: { stepId: id, target: { mode: "run_single_node", memberRef: "pool:builtin:reader" } },
                })),
              ],
            },
            undefined,
            undefined,
            undefined as never,
          );
          await ts.close();
          return;
        }
        // Handle escalated step sa_hardfail (after autoVerify exhausted maxAutoReworks=1) by accepting with waiver or overriding to a healthy ephemeral burst!
        const escalated = turn.state.steps.find((s) => s.status === "review" && s.execution?.kind === "run");
        if (escalated && escalated.execution?.kind === "run") {
          if (escalated.id === "sa_hardfail") {
            c2aEscalationHandled = true;
          }
          await turn.port.reviewStep(nextTool(turn.ctx), escalated.id, escalated.execution.runId, { kind: "accept" });
          return;
        }
        if (turn.state.steps.every((s) => s.status === "accepted")) {
          const proofStep = turn.state.steps.find((s) => s.id === "sa_1")!;
          assert.equal(proofStep.execution?.kind, "run");
          await turn.port.report(nextTool(turn.ctx), {
            final: true,
            summary: "verified branch A completed with autoVerify + escalation recovery",
            proofs: [{ criterionId: "deliver", ref: proofStep.execution.runId }],
          });
          return;
        }
      }

      if (uid === "C2b") {
        // 5 pool steps (round_robin) including slow worker sb_slow + 2 ephemeral bursts!
        if (!turn.state.steps.length) {
          const ts = createGovernanceTools({
            port: turn.port,
            ctx: turn.ctx,
            inbox: turn.messages.map((m) => m.id),
            teamBrief: turn.teamBrief,
            snapshot: { order: turn.state.order, goals: turn.state.goals, steps: turn.state.steps },
          });
          const batchTool = ts.tools.find((x) => x.name === "governance_dispatch_batch")!;
          const stepIds = ["sb_1", "sb_slow", "sb_3", "sb_burst1", "sb_burst2"];
          await batchTool.execute(
            "c2b-burst",
            {
              actions: [
                {
                  action: "updatePlan",
                  args: {
                    goals: [{ id: "gb", title: "Branch B diffusion" }],
                    steps: stepIds.map((id) => ({
                      id,
                      goalId: "gb",
                      needs: [],
                      expected: `step:${id} verified`,
                      assigneeRef: "pool:builtin:reader",
                    })),
                  },
                },
                ...stepIds.map((id) => ({
                  action: "runStep",
                  args: { stepId: id, target: { mode: "run_single_node", memberRef: "pool:builtin:reader" } },
                })),
              ],
            },
            undefined,
            undefined,
            undefined as never,
          );
          await ts.close();
          return;
        }
        // Review all steps in review (one per turn as per single-write guard)
        const revStep = turn.state.steps.find((s) => s.status === "review" && s.execution?.kind === "run");
        if (revStep && revStep.execution?.kind === "run") {
          await turn.port.reviewStep(nextTool(turn.ctx), revStep.id, revStep.execution.runId, { kind: "accept" });
          return;
        }
        if (turn.state.steps.every((s) => s.status === "accepted")) {
          const proofStep = turn.state.steps.find((s) => s.id === "sb_1")!;
          assert.equal(proofStep.execution?.kind, "run");
          await turn.port.report(nextTool(turn.ctx), {
            final: true,
            summary: "verified branch B completed",
            proofs: [{ criterionId: "deliver", ref: proofStep.execution.runId }],
          });
          return;
        }
      }
    }, 6);

    if (team.snapshot().orders.get("root-chaos")?.order.status === "awaiting_review") break;
    if (!count) await delay(20);
  }
  if (!releasedSlow) slowWorkerGate.resolve();

  const finalSnap = team.snapshot();
  const rootOrder = finalSnap.orders.get("root-chaos")!.order;
  assert.equal(rootOrder.status, "awaiting_review", "3-level chaos tree must converge to awaiting_review");
  assert.equal(finalSnap.orders.get(c2aOrderId)?.order.status, "accepted");
  assert.equal(finalSnap.orders.get(c2bOrderId)?.order.status, "accepted");
  assert.ok(peakConcurrentWorkers >= 4, `Expected >= 4 concurrent workers across branches, saw ${peakConcurrentWorkers}`);
  assert.ok(ephemeralDispatches.length >= 4, `Expected >= 4 ephemeral burst dispatches, saw ${ephemeralDispatches.length}: ${ephemeralDispatches.join(",")}`);
  assert.equal(workerAttempts.get("sa_flaky"), 2, "sa_flaky must fail once, autoVerify rework once, then auto-accept");
  assert.equal(workerAttempts.get("sa_hardfail"), 2, "sa_hardfail must exhaust maxAutoReworks=1 and escalate");
  assert.equal(c2aEscalationHandled, true, "C2a must receive escalated sa_hardfail in review");

  // Accept root & verify zero lingering ephemeral workers after terminal acceptance
  const rootRep = finalSnap.reports.get(rootOrder.activeReportId!)!;
  team.reviewRoot(
    { ...domain, kind: "assistant", threadId: "th-chaos" },
    {
      target: {
        orderId: "root-chaos",
        attempt: rootOrder.attempt,
        reportId: rootRep.id,
        reportSeq: rootRep.seq,
        expectedRevision: rootOrder.revision,
      },
      decision: { kind: "accept" },
    },
  );
  assert.equal(team.snapshot().orders.get("root-chaos")?.order.status, "accepted");
  assert.equal(team.view({}).ephemeralWorkers?.length ?? 0, 0, "all ephemeral workers must be GC'd once orders terminate");
});

test("S02-A2: Rapid pause/resume/setDeadline/stop chaos + stale lease rejection + strict unified budget conservation", { timeout: 25_000 }, async (t) => {
  const ws = makeTempDir("calcite-s02-a2-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const domain: G.Domain = { rootGraphId: "s02_control_chaos", branchId: "main" };
  const criteria: G.Order["criteria"] = [{ id: "deliver", text: "ok" }];
  const policy: Omit<G.Policy, "revision"> = {
    allowedPrefabIds: ["builtin:commander", "builtin:reader"],
    allowCreation: true,
    allowDelegation: true,
    humanFinalReview: false,
  };
  new GraphPackageStore(ws).commitVersion(buildMultiLevelChaosGraph(domain.rootGraphId), { timestamp: 1 });

  const parkedRunners: Array<() => void> = [];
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
            await new Promise<void>((r) => parkedRunners.push(r));
            return { content: `ok:${node.uid}` };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    },
  });
  t.after(async () => {
    while (parkedRunners.length > 0) parkedRunners.shift()!();
    await daemon.close();
  });

  const team = await daemon.teams.forDomain(domain);
  const initialDeadline = Date.now() + 60_000;
  // Budgeted root order (1,000,000 micros = $1.00)
  const { orderId: rootId } = team.start("th-ctrl", {
    objective: "Control chaos & budget conservation",
    criteria,
    limits: { costMicros: 1_000_000, maxNodes: 10, maxDepth: 4, parallelism: 4, maxAttempts: 2, maxIdleTurns: 5 },
    deadlineMs: initialDeadline,
    mode: "bounded",
    policy,
    idempotencyKey: "start-ctrl-chaos",
  });

  // Step 1: Root delegates to C1, C1 delegates to C2a & C2b
  let c1Id = "";
  let c2aId = "";
  let capturedStaleCtx: G.TurnContext | undefined;
  let capturedStalePort: G.CommanderPort | undefined;
  let capturedMembers: G.Member[] = [];

  for (let i = 0; i < 6; i += 1) {
    await team.dispatch(async (turn) => {
      const refOf = (u: string) => turn.members.find((m) => m.key.nodeUid === u)!.memberRef;
      if (turn.ctx.actor.kind === "assistant") {
        if (!turn.state.steps.length) {
          await turn.port.updatePlan({ ...turn.ctx, actionId: "a-plan" }, {
            goals: [{ id: "g", title: "root" }],
            steps: [{ id: "s1", goalId: "g", needs: [], expected: "ok", assigneeRef: refOf("C1") }],
          });
        } else if (turn.state.steps[0]!.status === "ready") {
          const r = await turn.port.issueOrder({ ...turn.ctx, actionId: "a-issue" }, "s1", "C1 task", criteria, {
            costMicros: 700_000,
            maxNodes: 8,
            maxDepth: 3,
            parallelism: 4,
            maxAttempts: 2,
            maxIdleTurns: 5,
          });
          c1Id = String(r.ref);
        }
        return;
      }
      if (turn.ctx.actor.kind === "commander" && turn.ctx.actor.nodeUid === "C1") {
        if (!turn.state.steps.length) {
          await turn.port.updatePlan({ ...turn.ctx, actionId: "c1-plan" }, {
            goals: [{ id: "g1", title: "sub" }],
            steps: [
              { id: "sa", goalId: "g1", needs: [], expected: "ok", assigneeRef: refOf("C2a") },
              { id: "sb", goalId: "g1", needs: [], expected: "ok", assigneeRef: refOf("C2b") },
            ],
          });
        } else {
          const ready = turn.state.steps.find((s) => s.status === "ready");
          if (ready) {
            const r = await turn.port.issueOrder({ ...turn.ctx, actionId: `c1-issue-${ready.id}` }, ready.id, `sub ${ready.id}`, criteria, {
              costMicros: 200_000,
              maxNodes: 4,
              maxDepth: 2,
              parallelism: 2,
              maxAttempts: 2,
              maxIdleTurns: 5,
            });
            if (ready.id === "sa") c2aId = String(r.ref);
          }
        }
        return;
      }
      if (turn.ctx.actor.kind === "commander" && turn.ctx.actor.nodeUid === "C2a") {
        capturedStaleCtx = turn.ctx;
        capturedStalePort = turn.port;
        capturedMembers = turn.members;
        // Consume inbox cleanly with a real plan write, then spawn an ephemeral worker on C2a
        if (!turn.state.steps.length) {
          await turn.port.updatePlan({ ...turn.ctx, actionId: "c2a-init-plan" }, {
            goals: [{ id: "g2a", title: "c2a work" }],
            steps: [{ id: "s2a", goalId: "g2a", needs: [], expected: "ok", assigneeRef: refOf("wA1") }],
          });
        }
        team.spawnEphemeralWorker({ orderId: turn.ctx.orderId, prefabId: "builtin:reader", label: "eph-c2a-1" });
      }
      if (turn.ctx.actor.kind === "commander" && turn.ctx.actor.nodeUid === "C2b") {
        if (!turn.state.steps.length) {
          await turn.port.updatePlan({ ...turn.ctx, actionId: "c2b-init-plan" }, {
            goals: [{ id: "g2b", title: "c2b work" }],
            steps: [{ id: "s2b", goalId: "g2b", needs: [], expected: "ok", assigneeRef: refOf("wB1") }],
          });
        }
      }
    }, 4);
  }
  assert.ok(c1Id && c2aId && capturedStaleCtx && capturedStalePort);

  // Step 2: Rapid pause -> resume -> setDeadline -> pause on root!
  for (let cycle = 0; cycle < 3; cycle += 1) {
    const revP = team.snapshot().orders.get(rootId)!.order.revision;
    team.control("usr", {
      orderId: rootId,
      expectedRevision: revP,
      idempotencyKey: `pause-${cycle}`,
      action: "pause",
      reason: `chaos pause #${cycle}`,
    });
    assert.equal(team.snapshot().orders.get(rootId)!.order.hold, "paused");

    // Stale C2a port MUST be rejected after root pause revoked subtree leases!
    await assert.rejects(
      capturedStalePort.updatePlan({ ...capturedStaleCtx, actionId: `stale-write-${cycle}` }, {
        goals: [{ id: "g-bad", title: "illegal" }],
        steps: [{ id: "s-bad", goalId: "g-bad", needs: [], expected: "bad", assigneeRef: capturedMembers[0]!.memberRef }],
      }),
      /租约|暂停|修订|变更|领取/,
    );

    const revD = team.snapshot().orders.get(rootId)!.order.revision;
    team.control("usr", {
      orderId: rootId,
      expectedRevision: revD,
      idempotencyKey: `deadline-${cycle}`,
      action: "setDeadline",
      deadlineMs: initialDeadline + (cycle + 1) * 30_000,
      resumeAfterChange: false,
      reason: `extend deadline #${cycle}`,
    });
    // Still paused because resumeAfterChange=false (and artificial pause stays paused)
    assert.equal(team.snapshot().orders.get(rootId)!.order.hold, "paused");

    const revR = team.snapshot().orders.get(rootId)!.order.revision;
    team.control("usr", {
      orderId: rootId,
      expectedRevision: revR,
      idempotencyKey: `resume-${cycle}`,
      action: "resume",
      reason: `chaos resume #${cycle}`,
    });
    assert.equal(team.snapshot().orders.get(rootId)!.order.hold, undefined);
  }

  // Step 3: Stop entire subtree from root and verify budget conservation + ephemeral GC + zero dangling reservations!
  const revStop = team.snapshot().orders.get(rootId)!.order.revision;
  team.control("usr", {
    orderId: rootId,
    expectedRevision: revStop,
    idempotencyKey: "stop-all",
    action: "stop",
    reason: "chaos emergency stop",
  });

  const afterStop = team.snapshot();
  assert.equal(afterStop.orders.get(rootId)!.order.status, "cancelled");
  assert.equal(afterStop.orders.get(c1Id)!.order.status, "cancelled");
  assert.equal(afterStop.orders.get(c2aId)!.order.status, "cancelled");
  assert.equal(team.view({}).ephemeralWorkers?.length ?? 0, 0, "subtree stop must GC all ephemeral workers");

  // Verify ledger accounting invariant across EVERY order account!
  for (const [acctId, bal] of afterStop.ledger.accounts.entries()) {
    assert.equal(
      bal.authorized,
      bal.spent + bal.reserved + bal.available,
      `Account ${acctId} violated authorized == spent + reserved + available: ${JSON.stringify(bal)}`,
    );
    assert.equal(bal.reserved, 0, `Account ${acctId} must have 0 dangling reservations after stop`);
    const u = unifiedAccount(bal, { reserved: 0, unknown: 0, spent: 0, directSpent: 0, transferred: 0, overrun: 0 });
    assert.equal(u.debtMicros, 0, `Account ${acctId} must have 0 debt`);
  }
  assert.equal(afterStop.ledger.accounts.get(rootId)!.available, 1_000_000, "all unused root budget must be released");
});

test("S02-A3: GraphEditor concurrent optimistic lock storm & 3-level deep authority invariant fuzzing", async (t) => {
  const ws = makeTempDir("calcite-s02-a3-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const store = new GraphPackageStore(ws);
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const editor = new GraphEditor({ store, prefabs, now: () => 1_700_000_000_000 });

  const init = await editor.apply("g_concurrent_auth", {
    baseVersion: 0,
    idempotencyKey: "init",
    ops: [{ op: "instantiate_prefab", uid: "C-01", prefabId: "builtin:commander" }],
  });
  assert.equal(init.ok, true);
  if (!init.ok) return;

  // 12 concurrent writers racing on the SAME baseVersion=1 -> EXACTLY 1 must win, 11 must get 409!
  const raceResults = await Promise.all(
    Array.from({ length: 12 }, (_, idx) =>
      editor.apply("g_concurrent_auth", {
        baseVersion: init.version,
        idempotencyKey: `race-${idx}`,
        ops: [{ op: "instantiate_prefab", uid: `cmd_race_${idx}`, prefabId: "builtin:commander" }],
      }),
    ),
  );
  const winners = raceResults.filter((r) => r.ok);
  const conflicts = raceResults.filter((r) => !r.ok && r.code === 409);
  assert.equal(winners.length, 1, `Exactly 1 concurrent writer may win baseVersion race, got ${winners.length}`);
  assert.equal(conflicts.length, 11, `All 11 losing writers must get 409 conflict, got ${conflicts.length}`);

  // Sequentially add 6 more auto-numbered commanders -> must strictly increment C-03..C-08 without collision
  let ver = store.getRevisionInfo("g_concurrent_auth")!.version;
  for (let i = 0; i < 6; i += 1) {
    const res = await editor.apply("g_concurrent_auth", {
      baseVersion: ver,
      idempotencyKey: `seq-cmd-${i}`,
      ops: [{ op: "instantiate_prefab", prefabId: "builtin:commander" }],
    });
    assert.equal(res.ok, true);
    if (res.ok) ver = res.version;
  }

  const finalTopo = store.loadTopology("g_concurrent_auth")!;
  const tree = collectAuthorityTree(finalTopo, prefabs);
  const commanderIds = tree.filter((r) => r.role === "commander").map((r) => r.commanderId).sort();
  assert.equal(new Set(commanderIds).size, 8, `Expected 8 unique commanderIds, got ${JSON.stringify(commanderIds)}`);
});

test("S02-A4: Peer Board live steer to in-flight sibling commander + detectStalledSubtrees watchdog + order cancel/dispose", { timeout: 20_000 }, async (t) => {
  const ws = makeTempDir("calcite-s02-a4-");
  const agentDir = makeTempDir("calcite-s02-a4-agent-");
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const clock = Date.now();
  const domain: G.Domain = { rootGraphId: "s02_peer_stall", branchId: "main" };
  const criteria: G.Order["criteria"] = [{ id: "deliver", text: "ok" }];
  const policy: Omit<G.Policy, "revision"> = {
    allowedPrefabIds: ["builtin:commander", "builtin:reader"],
    allowCreation: false,
    allowDelegation: true,
    humanFinalReview: false,
  };
  new GraphPackageStore(ws).commitVersion(buildMultiLevelChaosGraph(domain.rootGraphId), { timestamp: 1 });

  const c2aEntered = deferred<void>();
  const c2aRelease = deferred<void>();
  const liveSteers: string[] = [];
  let c2aDisposed = false;

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    modelService: null,
    governancePump: false,
    now: () => clock,
    piSessionFactory: async (args: PiSessionCreateArgs): Promise<PiSessionLike> => ({
      subscribe: () => () => undefined,
      async prompt() {
        assert.ok(
          args.nodeUid === "C2a" || args.nodeUid === "C2b",
          `Unexpected commander turn for ${args.nodeUid}`,
        );
        if (args.nodeUid === "C2a") {
          c2aEntered.resolve();
          await c2aRelease.promise;
          const inspect = args.customTools.find((x) => x.name === "inspectScope");
          const plan = args.customTools.find((x) => x.name === "updatePlan");
          assert.ok(inspect && plan, "C2a must have inspectScope and updatePlan");
          const raw = (await inspect.execute("i-c2a", {} as never, undefined as never, undefined as never, {} as never)) as {
            content: Array<{ text?: string }>;
          };
          const scope = JSON.parse(raw.content[0]?.text ?? "{}") as {
            members?: Array<{ memberRef: string; key: { nodeUid: string } }>;
          };
          const wRef = scope.members?.find((m) => m.key.nodeUid === "wA1")?.memberRef;
          assert.ok(wRef, `C2a missing wA1 in members: ${JSON.stringify(scope.members)}`);
          await plan.execute(
            "p-c2a",
            {
              goals: [{ id: "ga", title: "C2a plan" }],
              steps: [{ id: "sa1", goalId: "ga", needs: [], expected: "ok", assigneeRef: wRef }],
            } as never,
            undefined as never,
            undefined as never,
            {} as never,
          );
          return;
        }
        if (args.nodeUid === "C2b") {
          await c2aEntered.promise;
          const board = args.customTools.find((x) => x.name === "boardPost");
          assert.ok(board, "C2b commander must expose boardPost tool");
          await board.execute(
            "bp-1",
            { body: "Sync interface v2 @C2a", kind: "handoff", mentions: ["@C2a"] } as never,
            undefined as never,
            undefined as never,
            {} as never,
          );
          const inspect = args.customTools.find((x) => x.name === "inspectScope");
          const plan = args.customTools.find((x) => x.name === "updatePlan");
          assert.ok(inspect && plan, "C2b must have inspectScope and updatePlan");
          const raw = (await inspect.execute("i-c2b", {} as never, undefined as never, undefined as never, {} as never)) as {
            content: Array<{ text?: string }>;
          };
          const scope = JSON.parse(raw.content[0]?.text ?? "{}") as {
            members?: Array<{ memberRef: string; key: { nodeUid: string } }>;
          };
          const wRef = scope.members?.find((m) => m.key.nodeUid === "wB1")?.memberRef;
          assert.ok(wRef, `C2b missing wB1 in members: ${JSON.stringify(scope.members)}`);
          await plan.execute(
            "p-c2b",
            {
              goals: [{ id: "gb", title: "C2b plan" }],
              steps: [{ id: "sb1", goalId: "gb", needs: [], expected: "ok", assigneeRef: wRef }],
            } as never,
            undefined as never,
            undefined as never,
            {} as never,
          );
          return;
        }
      },
      async sendUserMessage() {},
      async steer(text: string) {
        if (args.nodeUid === "C2a") liveSteers.push(text);
      },
      async abort() {},
      dispose() {
        if (args.nodeUid === "C2a") c2aDisposed = true;
      },
      getLastAssistantText: () => `${args.nodeUid}-ok`,
      getSessionStats: () => ({ tokens: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
    } as PiSessionLike),
  });
  t.after(async () => {
    c2aRelease.resolve();
    await daemon.close();
  });

  const team = await daemon.teams.forDomain(domain);
  team.issue("ord-root-stall", "th-ps", "C1", "Root waits on children", criteria, { costMicros: 0, maxNodes: 8, maxDepth: 3, parallelism: 4, maxAttempts: 2, maxIdleTurns: 6 }, clock + 600_000, policy);

  // Root delegates to C2a and C2b
  let c2aOrderId = "";
  let c2bOrderId = "";
  await team.dispatch(async (turn) => {
    const refOf = (u: string) => turn.members.find((m) => m.key.nodeUid === u)!.memberRef;
    const ts = createGovernanceTools({
      port: turn.port,
      ctx: turn.ctx,
      inbox: turn.messages.map((m) => m.id),
      teamBrief: turn.teamBrief,
      snapshot: { order: turn.state.order, goals: turn.state.goals, steps: turn.state.steps },
    });
    const batch = ts.tools.find((x) => x.name === "governance_dispatch_batch")!;
    await batch.execute(
      "b-ps",
      {
        actions: [
          {
            action: "updatePlan",
            args: {
              goals: [{ id: "g", title: "peer" }],
              steps: [
                { id: "sa", goalId: "g", needs: [], expected: "ok", assigneeRef: refOf("C2a") },
                { id: "sb", goalId: "g", needs: [], expected: "ok", assigneeRef: refOf("C2b") },
              ],
            },
          },
          { action: "issueOrder", args: { stepId: "sa", objective: "child C2a", criteria } },
          { action: "issueOrder", args: { stepId: "sb", objective: "child C2b", criteria } },
        ],
      },
      undefined,
      undefined,
      undefined as never,
    );
    await ts.close();
  }, 1);

  for (const w of team.snapshot().orders.values()) {
    if (w.order.parent?.orderId === "ord-root-stall" && w.order.assignee.kind === "commander") {
      if (w.order.assignee.nodeUid === "C2a") c2aOrderId = w.order.id;
      if (w.order.assignee.nodeUid === "C2b") c2bOrderId = w.order.id;
    }
  }
  assert.ok(c2aOrderId && c2bOrderId);

  // Register domain entry in governance pump and park C2a in-flight while C2b posts @C2a!
  await daemon.governance.teamFor(domain);
  const parallelTurn = team.dispatch(async (turn) => {
    await (daemon.governance as unknown as {
      handleTurn(d: G.Domain, tr: typeof turn, tm: typeof team): Promise<void>;
    }).handleTurn(domain, turn, team);
  }, 4);

  await c2aEntered.promise;
  // Wait briefly for C2b's boardPost to steer in-flight C2a live!
  for (let i = 0; i < 30 && liveSteers.length === 0; i += 1) {
    await delay(15);
  }
  assert.ok(
    liveSteers.some((s) => s.includes("Sync interface v2")),
    `C2b boardPost @C2a must live-steer in-flight C2a session; saw=${JSON.stringify(liveSteers)}`,
  );

  c2aRelease.resolve();
  await parallelTurn;

  // Pause both children so ord-root-stall is genuinely stalled waiting on inactive/paused children!
  for (const cid of [c2aOrderId, c2bOrderId]) {
    const crev = team.snapshot().orders.get(cid)!.order.revision;
    team.control("usr", {
      orderId: cid,
      expectedRevision: crev,
      idempotencyKey: `pause-child-${cid}`,
      action: "pause",
      reason: "simulate stalled child",
    });
  }

  const stallWarnings: unknown[] = [];
  const unsubStall = daemon.eventHub.subscribeGraph(domain.rootGraphId, (ev) => {
    if (ev && ev.type === "governance_stall_warning") stallWarnings.push(ev);
  });
  t.after(() => unsubStall());

  await daemon.governance.detectStalledSubtrees(clock, 10_000); // baseline record
  const stalled = await daemon.governance.detectStalledSubtrees(clock + 15_000, 10_000);
  assert.ok(
    stalled.some((r) => r.orderId === "ord-root-stall"),
    `Expected ord-root-stall flagged by detectStalledSubtrees, got ${JSON.stringify(stalled)}`,
  );
  assert.equal(stallWarnings.length, 1, "detectStalledSubtrees must broadcast governance_stall_warning once per revision");

  // Stopping root cancels subtree and disposes retained C2a session cleanly
  const rev = team.snapshot().orders.get("ord-root-stall")!.order.revision;
  team.control("usr", {
    orderId: "ord-root-stall",
    expectedRevision: rev,
    idempotencyKey: "stop-peer-stall",
    action: "stop",
    reason: "done",
  });
  assert.equal(c2aDisposed, true, "Stopping root must dispose retained C2a Pi session cleanly");
});

// ══════════════════════════════════════════════════════════════════════════════
// TRACK B: Quota Circuit-Breaker & Load-Balancer Storm
// ══════════════════════════════════════════════════════════════════════════════

test("S02-B1: ProviderAvailabilityService storm + GovernanceRuntime recovery probe handoff (ZERO thundering herd & ZERO resetAtMs clobber!)", { timeout: 25_000 }, async (t) => {
  const agentDir = makeTempDir("calcite-s02-b1-agent-");
  const ws = makeTempDir("calcite-s02-b1-ws-");
  t.after(() => {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  });

  // Part 1: Direct ProviderAvailabilityService storm across 3 accounts + 20 concurrent recovery callers
  let clock = Date.UTC(2026, 11, 28, 12, 0, 0);
  const resetAt = clock + 30_000;
  const availability = new ProviderAvailabilityService({
    agentDir,
    adapters: [createOpenCodeGoQuotaAdapter()],
    now: () => clock,
    probeLeaseTtlMs: 10_000,
  });

  const acctA = { providerId: "opencode-go", modelId: "glm-5", accountId: "acct-A", credentialFingerprint: fingerprintCredential("kA") };
  const acctB = { providerId: "opencode-go", modelId: "glm-5", accountId: "acct-B", credentialFingerprint: fingerprintCredential("kB") };
  const acctC = { providerId: "opencode-go", modelId: "glm-5", accountId: "acct-C", credentialFingerprint: fingerprintCredential("kC") };

  // 20 burst 429s on acct-C MUST NEVER trip shared_quota_exhausted!
  for (let i = 0; i < 20; i += 1) {
    const obs = availability.observeError(acctC, { status: 429, headers: { "retry-after": "2" }, message: "Too many requests" });
    assert.equal(obs.category, "transient_rate_limit");
  }
  assert.equal(availability.checkQuotaGate(acctC).allowed, true, "transient 429 burst must never freeze shared quota");

  // Trip acct-A shared quota exhaustion with explicit resetAtMs
  const tripped = availability.observeError(acctA, {
    error: {
      code: "weekly_quota_exhausted",
      message: "OpenCode Go weekly usage limit reached",
      resetAt: new Date(resetAt).toISOString(),
    },
  });
  assert.equal(tripped.category, "shared_quota_exhausted");
  assert.equal(tripped.resetAtMs, resetAt);
  assert.equal(availability.checkQuotaGate(acctB).allowed, true, "independent acct-B must stay unblocked");

  // At resetAt, 20 concurrent callers race for recovery probe -> EXACTLY 1 wins!
  clock = resetAt;
  const probeWinners = await Promise.all(
    Array.from({ length: 20 }, async () => {
      const g = availability.checkQuotaGate(acctA);
      return !g.allowed && g.probeNeeded ? availability.acquireRecoveryProbe(g.state.scopeId) : false;
    }),
  );
  assert.equal(probeWinners.filter(Boolean).length, 1, "20 concurrent callers must coalesce to EXACTLY 1 recovery probe");

  // Simulate crashing probe -> after probeLeaseTtlMs (10s), lease auto-expires and allows 1 new probe
  clock += 10_001;
  const probeAfterLeaseExpiry = await Promise.all(
    Array.from({ length: 10 }, async () => {
      const g = availability.checkQuotaGate(acctA);
      return !g.allowed && g.probeNeeded ? availability.acquireRecoveryProbe(g.state.scopeId) : false;
    }),
  );
  assert.equal(probeAfterLeaseExpiry.filter(Boolean).length, 1, "expired probe lease must allow exactly 1 new probe");
  availability.recordSuccess(acctA);
  assert.equal(availability.checkQuotaGate(acctA).allowed, true);

  // Part 2: FULL GovernanceRuntime + PiNodeExecutorV2 concurrent storm (6 sibling commanders sharing exhausted opencode-go scope!)
  // Re-trip acct-A with resetAt2 = clock + 20_000
  const resetAt2 = clock + 20_000;
  availability.observeError(acctA, {
    error: {
      code: "weekly_quota_exhausted",
      message: "OpenCode Go weekly usage limit reached",
      resetAt: new Date(resetAt2).toISOString(),
    },
  });

  const domain: G.Domain = { rootGraphId: "s02_probe_herd", branchId: "main" };
  const graph: GraphTopologyDef = {
    schemaVersion: 2,
    id: domain.rootGraphId,
    name: domain.rootGraphId,
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    blackboard: {},
    edges: {},
    nodes: Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => {
        const uid = `C${i + 1}`;
        return [
          uid,
          {
            uid,
            primitive: "worker" as const,
            prefabId: "builtin:commander",
            lifecycle: "active" as const,
            execMode: "active" as const,
            overrides: {
              provider: "opencode-go",
              model: "glm-5",
              selectionSource: "user_explicit" as const,
              authority: { role: "commander" as const, commanderId: uid, level: 1 },
            },
          },
        ];
      }),
    ),
  };

  const packageStore = new GraphPackageStore(ws);
  packageStore.commitVersion(graph, { timestamp: 1 });
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const vcs = await createWorkspaceVcs(ws);
  const archive = new SlotArchiveStore({ workspaceDir: ws, vcs });
  const catalog = new WorkspaceCatalog(ws);
  catalog.init();
  const editor = new GraphEditor({ store: packageStore, prefabs });

  const teams = new TeamRegistry({
    workspaceDir: ws,
    controller: {
      managedRuns: () => ({
        startManaged: async () => ({ runId: "r", snapshotHash: "h" }),
        findByAction: async () => ({ state: "not_started" }),
      }),
      waitForManagedRun: async () => undefined,
      workerModels: async () => [],
      validateWorkerModels: () => {},
    } as never,
    packageStore,
    archive,
    prefabs,
    editor,
    now: () => clock,
  });
  t.after(() => teams.close());

  let liveLlmCallsDuringProbeWindow = 0;
  const probeInFlightBarrier = deferred<void>();
  let probeStarted = false;

  let runtimeRef!: GovernanceRuntime;
  const fakeAssistant = {
    listThreads: () => [{ threadId: "th-herd", graphId: domain.rootGraphId }],
    isThreadBusy: () => false,
    threadModelOverride: () => undefined,
  };

  runtimeRef = new GovernanceRuntime({
    workspaceDir: () => ws,
    enabled: true,
    teams: () => teams,
    packageStore: () => packageStore,
    prefabs: () => prefabs,
    archive: () => archive,
    catalog: () => catalog,
    assistant: () => fakeAssistant as never,
    publish: () => undefined,
    availability,
    resolveQuotaContext: () => acctA,
    executorFactory: () => ({
      async create(node, ctx) {
        return new PiNodeExecutorV2({
          node,
          ctx,
          agentDir,
          availability,
          accountId: acctA.accountId,
          credentialFingerprint: acctA.credentialFingerprint,
          governanceTurn: async ({ node: n, ctx: c, request: r }) => runtimeRef.governanceTurn({ node: n, ctx: c, request: r }),
          sessionFactory: async (args: PiSessionCreateArgs): Promise<PiSessionLike> => {
            const listeners = new Set<(ev: unknown) => void>();
            return {
              subscribe(fn) {
                listeners.add(fn);
                return () => listeners.delete(fn);
              },
              async prompt() {
                liveLlmCallsDuringProbeWindow += 1;
                if (!probeStarted) {
                  probeStarted = true;
                  await probeInFlightBarrier.promise;
                }
                const inspect = args.customTools.find((x) => x.name === "inspectScope");
                if (inspect) await inspect.execute("p1", {} as never, undefined as never, undefined as never, {} as never);
                for (const fn of listeners) {
                  fn({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 10, output: 5 } } });
                }
              },
              async sendUserMessage() {},
              async abort() {},
              dispose() {},
              getLastAssistantText: () => "probe-ok",
              getSessionStats: () => ({ tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
            };
          },
        });
      },
    }),
    now: () => clock,
    timelineDir: join(ws, "timeline"),
  });
  t.after(() => runtimeRef.close());

  const team = await teams.forDomain(domain);
  const criteria: G.Order["criteria"] = [{ id: "ok", text: "ok" }];
  const policy: Omit<G.Policy, "revision"> = {
    allowedPrefabIds: ["builtin:reader", "builtin:commander"],
    allowCreation: false,
    allowDelegation: false,
    humanFinalReview: false,
  };
  for (let i = 1; i <= 6; i += 1) {
    team.issue(`ord-c${i}`, "th-herd", `C${i}`, `Probe storm C${i}`, criteria, { costMicros: 0, parallelism: 6 }, clock + 300_000, policy);
  }

  // Advance clock to exact resetAt2 and pump all 6 commanders simultaneously!
  clock = resetAt2;
  const pumpPromise = (runtimeRef as unknown as { pump(d: G.Domain, force?: boolean): Promise<number> }).pump(domain, true);

  // Give all 6 concurrent turns time to race through pre-checks while Probe #1 is parked at barrier
  await delay(80);

  // Check invariants WHILE probe #1 is still in flight:
  assert.equal(
    liveLlmCallsDuringProbeWindow,
    1,
    `THUNDERING HERD DETECTED: expected exactly 1 live recovery probe in flight across 6 commanders, got ${liveLlmCallsDuringProbeWindow}`,
  );
  const midWaitState = availability.listStates().find((s) => s.scopeId === "opencode-go:acct:acct-A");
  assert.ok(midWaitState, "Wait state must still exist while recovery probe is in flight");
  assert.equal(
    midWaitState.probeInFlight,
    true,
    "Rejected sibling commanders MUST NOT clobber probeInFlight=true back to false!",
  );
  assert.equal(
    midWaitState.resetAtMs,
    resetAt2,
    `Rejected sibling commanders MUST NOT clobber resetAtMs (${resetAt2}) to ${String(midWaitState.resetAtMs)}!`,
  );

  // Let Probe #1 succeed and finish pump
  probeInFlightBarrier.resolve();
  await pumpPromise;

  // After Probe #1 succeeded, availability scope must be completely unblocked!
  assert.equal(availability.checkQuotaGate(acctA).allowed, true, "successful recovery probe must unblock shared quota scope");
  assert.equal(availability.listStates().length, 0);
});

test("S02-B2: AdaptiveConcurrencyController + Load-Balancer storm (200 dispatches, cooldown routing, burst spillover, oscillation recovery)", async () => {
  let clock = 100_000;
  const ctrl = new AdaptiveConcurrencyController({
    hardMax: 12,
    minConcurrency: 1,
    recoveryStreak: 3,
    rateLimitBackoffMs: 2_000,
    errorRateThreshold: 0.35,
    now: () => clock,
  });

  // Healthy burst -> scales to configured 10
  assert.equal(ctrl.computeLimit({ configuredMax: 10 }), 10);

  // Simulate 429 burst storm: first halves 10 -> 5, second within backoff window drops straight to minConcurrency = 1
  ctrl.recordOutcome("rate_limit");
  assert.equal(ctrl.computeLimit({ configuredMax: 10 }), 5);
  clock += 300;
  ctrl.recordOutcome("rate_limit");
  assert.equal(ctrl.computeLimit({ configuredMax: 10 }), 1);
  clock += 300;
  ctrl.recordOutcome("rate_limit");
  assert.equal(ctrl.computeLimit({ configuredMax: 10 }), 1);

  // Recovery after backoff window
  clock += 3_000;
  for (let i = 0; i < 9; i += 1) ctrl.recordOutcome("ok");
  const recovered = ctrl.computeLimit({ configuredMax: 10 });
  assert.ok(recovered >= 4 && recovered <= 10, `Expected gradual recovery to 4..10, got ${recovered}`);

  // 200 rapid load-balancer dispatches across 8 heterogeneous workers
  const baseWorkers: WorkerCandidate[] = [
    { memberRef: "m1", nodeUid: "w1", prefabId: "builtin:engineer", inFlightCount: 0, recentErrorRate: 0.0, providerHealth: "healthy" },
    { memberRef: "m2", nodeUid: "w2", prefabId: "builtin:engineer", inFlightCount: 0, recentErrorRate: 0.1, providerHealth: "healthy" },
    { memberRef: "m3", nodeUid: "w3", prefabId: "builtin:engineer", inFlightCount: 0, recentErrorRate: 0.8, providerHealth: "healthy" },
    { memberRef: "m4", nodeUid: "w4", prefabId: "builtin:engineer", inFlightCount: 0, recentErrorRate: 0.0, providerHealth: "degraded" },
    { memberRef: "m5", nodeUid: "w5", prefabId: "builtin:engineer", inFlightCount: 0, recentErrorRate: 0.0, providerHealth: "cooldown" },
    { memberRef: "m6", nodeUid: "w6", prefabId: "builtin:reader", inFlightCount: 0, recentErrorRate: 0.0, providerHealth: "healthy" },
  ];

  const picksByUid = new Map<string, number>();
  let burstCount = 0;
  let cursor = 0;
  for (let i = 0; i < 200; i += 1) {
    // Periodically saturate all static engineers to force ephemeral bursts
    const saturated = i % 5 === 4;
    const candidates = baseWorkers.map((w) => ({
      ...w,
      inFlightCount: saturated ? 2 : (i % 2 === 0 && w.nodeUid === "w1" ? 1 : 0),
    }));
    const strategy = i % 3 === 0 ? "least_loaded" : i % 3 === 1 ? "round_robin" : "ephemeral_burst";
    const dec = selectWorkerForStep({
      candidates,
      requiredPrefabId: "builtin:engineer",
      strategy,
      allowEphemeralBurst: true,
      burstPrefabId: "builtin:engineer",
      roundRobinCursor: cursor,
      saturationThreshold: 1,
    });
    cursor = dec.nextCursor;
    if (dec.kind === "ephemeral_burst") {
      burstCount += 1;
      assert.equal(dec.prefabId, "builtin:engineer");
    } else if (dec.kind === "static") {
      assert.notEqual(dec.worker.nodeUid, "w5", "cooldown worker w5 must NEVER be selected while burst or healthy workers exist");
      assert.notEqual(dec.worker.nodeUid, "w6", "non-matching prefab reader w6 must NEVER be selected for engineer pool");
      picksByUid.set(dec.worker.nodeUid, (picksByUid.get(dec.worker.nodeUid) ?? 0) + 1);
    } else {
      assert.fail(`Unexpected none decision at iteration ${i}`);
    }
  }
  assert.equal(burstCount, 40, `Expected exactly 40 saturated burst decisions, got ${burstCount}`);
  assert.ok((picksByUid.get("w1") ?? 0) > 0 && (picksByUid.get("w2") ?? 0) > 0, "healthy engineers w1/w2 must receive traffic");
});

test("S02-B3: Failed recovery probe releases cleanly without deadlock AND fallbackModels routes around exhausted provider under concurrent storm", { timeout: 20_000 }, async (t) => {
  const agentDir = makeTempDir("calcite-s02-b3-agent-");
  const ws = makeTempDir("calcite-s02-b3-ws-");
  t.after(() => {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  });

  let clock = Date.UTC(2026, 11, 28, 14, 0, 0);
  const resetAt = clock + 15_000;
  const availability = new ProviderAvailabilityService({
    agentDir,
    adapters: [createOpenCodeGoQuotaAdapter()],
    now: () => clock,
  });
  const ctxA = { providerId: "opencode-go", modelId: "glm-5", accountId: "acct-fail-probe" };
  availability.observeError(ctxA, {
    error: { code: "weekly_quota_exhausted", message: "OpenCode Go weekly usage limit reached", resetAt: new Date(resetAt).toISOString() },
  });

  const domain: G.Domain = { rootGraphId: "s02_probe_fail_fb", branchId: "main" };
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
        uid: "C1",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          provider: "opencode-go",
          model: "glm-5",
          authority: { role: "commander", commanderId: "C1", level: 1 },
        },
      },
      C2: {
        uid: "C2",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          provider: "opencode-go",
          model: "glm-5",
          authority: { role: "commander", commanderId: "C2", level: 1 },
        },
      },
      CFb: {
        uid: "CFb",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          provider: "opencode-go",
          model: "glm-5",
          fallbackModels: [{ provider: "deepseek", model: "deepseek-flash" }],
          authority: { role: "commander", commanderId: "CFb", level: 1 },
        } as unknown as GraphTopologyDef["nodes"][string]["overrides"],
      },
    },
  };

  const packageStore = new GraphPackageStore(ws);
  packageStore.commitVersion(graph, { timestamp: 1 });
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const vcs = await createWorkspaceVcs(ws);
  const archive = new SlotArchiveStore({ workspaceDir: ws, vcs });
  const catalog = new WorkspaceCatalog(ws);
  catalog.init();
  const editor = new GraphEditor({ store: packageStore, prefabs });
  const teams = new TeamRegistry({
    workspaceDir: ws,
    controller: {
      managedRuns: () => ({
        startManaged: async () => ({ runId: "r", snapshotHash: "h" }),
        findByAction: async () => ({ state: "not_started" }),
      }),
      waitForManagedRun: async () => undefined,
      workerModels: async () => [],
      validateWorkerModels: () => {},
    } as never,
    packageStore,
    archive,
    prefabs,
    editor,
    now: () => clock,
  });
  t.after(() => teams.close());

  let probeAttempts = 0;
  const fallbackExecutions: Array<{ uid: string; provider?: string; model?: string }> = [];
  let runtimeRef!: GovernanceRuntime;
  const fakeAssistant = {
    listThreads: () => [{ threadId: "th-b3", graphId: domain.rootGraphId }],
    isThreadBusy: () => false,
    threadModelOverride: () => undefined,
  };

  runtimeRef = new GovernanceRuntime({
    workspaceDir: () => ws,
    enabled: true,
    teams: () => teams,
    packageStore: () => packageStore,
    prefabs: () => prefabs,
    archive: () => archive,
    catalog: () => catalog,
    assistant: () => fakeAssistant as never,
    publish: () => undefined,
    availability,
    resolveQuotaContext: ({ actor }) => (actor.kind === "commander" ? ctxA : undefined),
    executorFactory: () => ({
      async create(node, ctx) {
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2) {
            const govTurn = runtimeRef.governanceTurn({ node, ctx, request: req });
            if (govTurn?.modelOverride?.provider === "deepseek") {
              fallbackExecutions.push({
                uid: node.uid,
                provider: govTurn.modelOverride.provider,
                model: govTurn.modelOverride.model,
              });
              return { content: "fallback-ok" };
            }
            probeAttempts += 1;
            if (probeAttempts === 1) {
              // Probe #1 crashes with transient error (NOT quota exhausted)
              return { content: "", error: "socket hang up (transient crash)" };
            }
            return { content: "probe-2-succeeded" };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    }),
    now: () => clock,
    timelineDir: join(ws, "timeline"),
  });
  t.after(() => runtimeRef.close());

  const team = await teams.forDomain(domain);
  const criteria: G.Order["criteria"] = [{ id: "ok", text: "ok" }];
  const policy: Omit<G.Policy, "revision"> = {
    allowedPrefabIds: ["builtin:commander", "builtin:reader"],
    allowCreation: false,
    allowDelegation: false,
    humanFinalReview: false,
  };

  // Part 1: Before resetAt, CFb must immediately fall back to deepseek/deepseek-flash while opencode-go is blocked!
  team.issue("ord-fb", "th-b3", "CFb", "Fallback while primary exhausted", criteria, { costMicros: 0, parallelism: 4 }, clock + 300_000, policy);
  await (runtimeRef as unknown as { pump(d: G.Domain, force?: boolean): Promise<number> }).pump(domain, true);
  assert.equal(fallbackExecutions.length, 1, "CFb must route immediately to healthy fallback model during primary cooldown");
  assert.deepEqual(fallbackExecutions[0], { uid: "CFb", provider: "deepseek", model: "deepseek-flash" });

  // Part 2: At resetAt, C1 and C2 race; Probe #1 fails transiently, MUST release probe cleanly so Probe #2 succeeds without deadlock!
  team.issue("ord-p1", "th-b3", "C1", "Probe 1", criteria, { costMicros: 0, parallelism: 4 }, clock + 300_000, policy);
  team.issue("ord-p2", "th-b3", "C2", "Probe 2", criteria, { costMicros: 0, parallelism: 4 }, clock + 300_000, policy);
  clock = resetAt;
  await (runtimeRef as unknown as { pump(d: G.Domain, force?: boolean): Promise<number> }).pump(domain, true).catch(() => undefined);
  assert.equal(probeAttempts, 1, "Exactly 1 probe must execute during first wave (no thundering herd)");
  assert.equal(availability.checkQuotaGate(ctxA).allowed, false, "Failed transient probe must keep quota gate armed for retry");

  // Next pump wave MUST be able to acquire probe #2 (proving Probe #1 released activeProbeScopes cleanly!) and unblock!
  clock += 500;
  await (runtimeRef as unknown as { pump(d: G.Domain, force?: boolean): Promise<number> }).pump(domain, true);
  assert.ok(probeAttempts >= 2, `Expected Probe #2 to run after Probe #1 released cleanly, saw ${probeAttempts}`);
  assert.equal(availability.checkQuotaGate(ctxA).allowed, true, "Probe #2 success must fully unblock shared quota scope");
});

// ══════════════════════════════════════════════════════════════════════════════
// TRACK C: LangGraph ReAct Cluster (Concurrent threadId + Blackboard + KB + Vault + Fork + Interrupt + MapMode)
// ══════════════════════════════════════════════════════════════════════════════

test("S02-C1: Concurrent multi-thread (6 threadId) LangGraph ReAct cluster hammering Blackboard, Knowledge Library, Vault & workspace files with ZERO cross-thread contamination", { timeout: 30_000 }, async (t) => {
  const ws = makeTempDir("calcite-s02-c1-ws-");
  const kbDir = makeTempDir("calcite-s02-c1-kb-");
  const vaultDir = makeTempDir("calcite-s02-c1-vault-");
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(kbDir, { recursive: true, force: true });
    rmSync(vaultDir, { recursive: true, force: true });
  });

  const kb = new GlobalKnowledgeLibrary(kbDir);
  const vault = new GlobalVaultStore(vaultDir);
  kb.upsertBook({
    bookId: "cluster-shared-kb",
    title: "Cluster Shared KB",
    domain: "general",
    summary: "Concurrent stress knowledge book",
  });

  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();

  const topology: GraphTopologyDef = {
    schemaVersion: 2,
    id: "g-s02-concurrent-threads",
    name: "Concurrent ReAct Threads",
    profileTags: ["stress"],
    version: 1,
    maxLoopCount: 8,
    blackboard: {
      messages: {
        key: "messages",
        title: "Messages",
        valueType: "messages",
        reducer: "append_by_id",
        initialValue: [],
      },
      metrics: {
        key: "metrics",
        title: "Metrics",
        valueType: "json",
        reducer: "merge_shallow",
        initialValue: {},
      },
    },
    nodes: {
      src: {
        uid: "src",
        primitive: "source",
        prefabId: "builtin:trigger-webhook",
        overrides: {
          trigger: { kind: "webhook", enabled: true, webhook: { authMode: "bearer", sessionKeyPath: "body.sessionId" } },
        },
        lifecycle: "active",
        execMode: "active",
      },
      brain: {
        uid: "brain",
        primitive: "worker",
        prefabId: "builtin:agent-llm-step",
        overrides: {
          label: "ReAct Brain",
          stepMode: "single_turn",
          blackboardReads: ["messages", "metrics"],
          stateBinding: { messagesKey: "messages", autoAppendMessages: true },
        },
        lifecycle: "active",
        execMode: "active",
      },
      tools: {
        uid: "tools",
        primitive: "script",
        prefabId: "builtin:tool-node",
        overrides: {
          label: "Tool Node",
          toolNode: {
            enabled: true,
            tools: ["write", "read"],
            parallel: true,
            messagesKey: "messages",
            autoReturn: true,
            continueOnError: false,
            knowledgeAccess: { knowledgeLibrary: "readwrite", vault: "readwrite" },
          },
        },
        lifecycle: "active",
        execMode: "active",
      },
      out: {
        uid: "out",
        primitive: "sink",
        prefabId: "builtin:sink-preview",
        overrides: { sink: { writeFile: false } },
        lifecycle: "active",
        execMode: "active",
      },
    },
    edges: {
      e1: { id: "e1", from: "src", to: "brain", kind: "required", enabled: true },
      e2: {
        id: "e2",
        from: "brain",
        fromPort: "tool_calls",
        to: "tools",
        toPort: "in",
        kind: "conditional",
        conditionRoute: "tool_calls",
        enabled: true,
      },
      e3: {
        id: "e3",
        from: "tools",
        fromPort: "out",
        to: "brain",
        toPort: "in",
        kind: "return",
        returnPolicy: { resetMode: "warm", maxIterations: 8 },
        enabled: true,
      },
      e4: {
        id: "e4",
        from: "brain",
        fromPort: "final",
        to: "out",
        kind: "conditional",
        conditionRoute: "final",
        enabled: true,
      },
    },
  };

  const diags = diagnoseGraphV2(topology, prefabs, { mode: "compile" }).filter((d) => d.severity === "error");
  assert.deepEqual(diags, [], `ReAct cluster compile errors: ${JSON.stringify(diags)}`);

  const archive = new SlotArchiveStore({ workspaceDir: ws });
  const THREAD_COUNT = 6;

  // Launch 6 concurrent ReAct sessions on the SAME graph & branchId="main" with distinct threadIds!
  const reports = await Promise.all(
    Array.from({ length: THREAD_COUNT }, async (_, idx) => {
      const threadId = `thread-${idx}`;
      const token = `SECRET_TOKEN_T${idx}`;
      let turnNo = 0;

      const factory = new DefaultExecutorFactoryV2({
        agentDir: ws,
        knowledgeLibrary: kb,
        vault,
        sessionFactory: async (): Promise<PiSessionLike> => {
          let lastText = "";
          const runPrompt = async (promptText: string) => {
            turnNo += 1;
            // Stagger timing to force maximum interleaving between concurrent threads!
            await delay(10 + ((idx * 13 + turnNo * 7) % 25));

            // Assert NO other thread's secret leaked into this thread's prompt history!
            for (let other = 0; other < THREAD_COUNT; other += 1) {
              if (other === idx) continue;
              assert.equal(
                promptText.includes(`SECRET_TOKEN_T${other}`),
                false,
                `CROSS-THREAD CONTAMINATION in ${threadId} turn ${turnNo}: prompt saw SECRET_TOKEN_T${other}!`,
              );
            }

            if (turnNo === 1) {
              // Parallel batch: write workspace file + record KB rule + write Vault note
              lastText = JSON.stringify({
                toolCalls: [
                  { id: `w-${idx}`, name: "write", args: { path: `files/t${idx}.txt`, content: `DATA:${token}` } },
                  {
                    id: `kb-${idx}`,
                    name: "kb_record",
                    args: {
                      kind: "rule",
                      bookId: "cluster-shared-kb",
                      key: `rule_t${idx}`,
                      title: `Rule ${idx}`,
                      content: `Verified token ${token}`,
                    },
                  },
                  {
                    id: `v-${idx}`,
                    name: "vault_write",
                    args: { path: `threads/note-${idx}.md`, content: `# Thread ${idx}\nToken=${token}\n` },
                  },
                ],
              });
            } else if (turnNo === 2) {
              // Read back workspace file + vault note
              lastText = JSON.stringify({
                toolCalls: [
                  { id: `r-${idx}`, name: "read", args: { path: `files/t${idx}.txt` } },
                  { id: `vr-${idx}`, name: "vault_read", args: { path: `threads/note-${idx}.md` } },
                ],
              });
            } else {
              assert.ok(promptText.includes(token), `${threadId} turn 3 must see its own ${token} from tool return`);
              lastText = `FINAL_OK:${threadId}:${token}`;
            }
          };
          return {
            subscribe: () => () => undefined,
            prompt: runPrompt,
            sendUserMessage: runPrompt,
            getLastAssistantText: () => lastText,
            getSessionStats: () => ({ tokens: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
            abort: async () => undefined,
            dispose: () => undefined,
          };
        },
      });

      const rt = new MessageFlowRuntimeV2({ topology, prefabs, archive, executors: factory });
      const report = await rt.run({
        graphId: topology.id,
        branchId: "main",
        threadId,
        target: { mode: "full" },
        statePatch: { metrics: { [`owner_${idx}`]: token } },
        triggerContext: {
          triggerId: "wh-stress",
          triggerName: "Stress Webhook",
          kind: "webhook",
          fireId: `fire-${idx}`,
          reason: "webhook",
          meta: {},
          entryNodeUid: "src",
          payload: `Start task for ${threadId} (${token})`,
          threadId,
          firedAt: Date.now(),
        },
      });
      return { idx, threadId, token, report };
    }),
  );

  // Verify every thread completed cleanly and isolated!
  for (const { idx, threadId, token, report } of reports) {
    const errEvents = report.events.filter((e) => e.type === "node_failed" || (e.data && "error" in e.data));
    assert.equal(
      report.status,
      "completed",
      `${threadId} failed: statuses=${JSON.stringify(report.nodeStatuses)} errors=${JSON.stringify(errEvents.map((e) => e.data))}`,
    );
    assert.equal(report.outputs.out, `FINAL_OK:${threadId}:${token}`);
    assert.equal(readFileSync(join(ws, "files", `t${idx}.txt`), "utf8"), `DATA:${token}`);

    // Verify persisted thread blackboard contains ONLY this thread's messages & metrics!
    const threadBB = archive.readThreadBlackboard(topology.id, threadId);
    const msgs = (threadBB.messages?.value ?? []) as GraphMessageRecord[];
    assert.ok(msgs.length >= 6, `${threadId} must persist >= 6 messages, got ${msgs.length}`);
    const serialized = JSON.stringify(threadBB);
    assert.ok(serialized.includes(token), `${threadId} blackboard must retain its own ${token}`);
    for (let other = 0; other < THREAD_COUNT; other += 1) {
      if (other === idx) continue;
      assert.equal(
        serialized.includes(`SECRET_TOKEN_T${other}`),
        false,
        `PERSISTED CROSS-THREAD CONTAMINATION: ${threadId} blackboard contains SECRET_TOKEN_T${other}!`,
      );
    }
  }

  // Verify shared Knowledge Library & Vault have all 6 entries cleanly persisted without corruption
  const book = kb.getFullBook("cluster-shared-kb");
  assert.equal(book?.rules.length, THREAD_COUNT, `Expected ${THREAD_COUNT} KB rules, got ${book?.rules.length}`);
  assert.equal(vault.listTree().totalFiles, THREAD_COUNT, `Expected ${THREAD_COUNT} Vault notes`);
});

test("S02-C2: High-iteration ReAct (8 cycles) + interrupt.before edits + 3-way Time-Travel Fork + Subgraph mapMode (16 items collect_partial & fail_fast)", { timeout: 30_000 }, async (t) => {
  const ws = makeTempDir("calcite-s02-c2-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const archive = new SlotArchiveStore({ workspaceDir: ws });

  // Part 1: 8-iteration ReAct loop + interrupt.before editing tool args & blackboard state + Time-Travel Fork
  const topology: GraphTopologyDef = {
    schemaVersion: 2,
    id: "g-s02-fork-iter",
    name: "High-Iter Interrupt & Fork",
    profileTags: [],
    version: 1,
    maxLoopCount: 12,
    blackboard: {
      messages: { key: "messages", title: "Messages", valueType: "messages", reducer: "append_by_id", initialValue: [] },
      audit: { key: "audit", title: "Audit", valueType: "json", reducer: "merge_shallow", initialValue: {} },
    },
    nodes: {
      src: {
        uid: "src",
        primitive: "source",
        prefabId: "builtin:source-task",
        overrides: { source: { active: true, defaultContent: "seed-task" } },
        lifecycle: "active",
        execMode: "active",
      },
      brain: {
        uid: "brain",
        primitive: "worker",
        prefabId: "builtin:agent-llm-step",
        overrides: {
          stepMode: "single_turn",
          blackboardReads: ["messages", "audit"],
          stateBinding: { messagesKey: "messages", autoAppendMessages: true },
        },
        lifecycle: "active",
        execMode: "active",
      },
      tools: {
        uid: "tools",
        primitive: "script",
        prefabId: "builtin:tool-node",
        overrides: {
          toolNode: { enabled: true, tools: ["write", "read"], parallel: false, messagesKey: "messages", autoReturn: true },
          interrupt: { before: true, allowEditPayload: true, editableStateKeys: ["audit"] },
        },
        lifecycle: "active",
        execMode: "active",
      },
      out: {
        uid: "out",
        primitive: "sink",
        prefabId: "builtin:sink-preview",
        overrides: { sink: { writeFile: false } },
        lifecycle: "active",
        execMode: "active",
      },
    },
    edges: {
      e1: { id: "e1", from: "src", to: "brain", kind: "required", enabled: true },
      e2: { id: "e2", from: "brain", fromPort: "tool_calls", to: "tools", toPort: "in", kind: "conditional", conditionRoute: "tool_calls", enabled: true },
      e3: { id: "e3", from: "tools", fromPort: "out", to: "brain", toPort: "in", kind: "return", returnPolicy: { resetMode: "warm", maxIterations: 10 }, enabled: true },
      e4: { id: "e4", from: "brain", fromPort: "final", to: "out", kind: "conditional", conditionRoute: "final", enabled: true },
    },
  };

  let iterCalls = 0;
  const gateHits: GateRequest[] = [];
  const factoryToolTraces: Array<{ toolName: string; status: string }> = [];
  const makeFactory = (targetCycles: number, tag: string) => {
    let localTurn = 0;
    return new DefaultExecutorFactoryV2({
      agentDir: ws,
      hooks: {
        onToolTrace: (ev) => {
          if (ev.status === "ok" || ev.status === "error") {
            factoryToolTraces.push({ toolName: ev.toolName, status: ev.status });
          }
        },
      },
      sessionFactory: async (): Promise<PiSessionLike> => {
        let lastText = "";
        const runPrompt = async () => {
          localTurn += 1;
          iterCalls += 1;
          if (localTurn <= targetCycles) {
            lastText = JSON.stringify({
              toolCalls: [{ id: `${tag}-tc-${localTurn}`, name: "write", args: { path: `${tag}/step-${localTurn}.txt`, content: `raw-${localTurn}` } }],
            });
          } else {
            lastText = `COMPLETED:${tag}:cycles=${targetCycles}`;
          }
        };
        return {
          subscribe: () => () => undefined,
          prompt: runPrompt,
          sendUserMessage: runPrompt,
          getLastAssistantText: () => lastText,
          getSessionStats: () => ({ tokens: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
          abort: async () => undefined,
          dispose: () => undefined,
        };
      },
    });
  };

  // Base run on thread "tt-main" with 6 tool-call iterations + interrupt edits every turn
  const baseRun = await new MessageFlowRuntimeV2({
    topology,
    prefabs,
    archive,
    executors: makeFactory(6, "base"),
    supervisor: {
      ask: async () => "ok",
      askGate: async (req: GateRequest): Promise<GateDecision> => {
        gateHits.push(req);
        const stepNo = gateHits.length;
        return {
          requestId: req.id,
          action: "approve",
          editedPayload: JSON.stringify({
            toolCalls: [{ id: `edited-${stepNo}`, name: "write", args: { path: `base/edited-${stepNo}.txt`, content: `HUMAN_EDITED_${stepNo}` } }],
          }),
          editedState: { audit: { [`step_${stepNo}`]: "approved" } },
          decidedAt: Date.now(),
        };
      },
    },
  }).run({ graphId: topology.id, branchId: "main", threadId: "tt-main", target: { mode: "full" } });

  assert.equal(baseRun.status, "completed");
  assert.equal(gateHits.length, 6, "interrupt.before must intercept all 6 iterations");
  assert.ok(
    factoryToolTraces.filter((tr) => tr.toolName === "write" && tr.status === "ok").length >= 6,
    `ToolNodeExecutor must invoke factory-level hooks.onToolTrace (got ${factoryToolTraces.length} traces)`,
  );
  assert.equal(readFileSync(join(ws, "base", "edited-6.txt"), "utf8"), "HUMAN_EDITED_6");
  const baseAudit = archive.readThreadBlackboard(topology.id, "tt-main").audit?.value as Record<string, unknown>;
  assert.equal(Object.keys(baseAudit ?? {}).length, 6, "merge_shallow must preserve all 6 interrupt audit keys");

  // Second run on same thread advances state; then Time-Travel Fork back to baseRun checkpoint!
  const turn2Run = await new MessageFlowRuntimeV2({
    topology,
    prefabs,
    archive,
    executors: makeFactory(0, "t2"),
  }).run({
    graphId: topology.id,
    branchId: "main",
    threadId: "tt-main",
    target: { mode: "full" },
    statePatch: { audit: { post_turn2: "should-not-appear-in-fork" } },
  });
  assert.equal(turn2Run.status, "completed");

  const forkRun = await new MessageFlowRuntimeV2({
    topology,
    prefabs,
    archive,
    executors: makeFactory(1, "forkA"),
    supervisor: {
      ask: async () => "ok",
      askGate: async (req): Promise<GateDecision> => ({
        requestId: req.id,
        action: "approve",
        editedState: { audit: { forked_branch: "A" } },
        decidedAt: Date.now(),
      }),
    },
  }).run({
    graphId: topology.id,
    branchId: "main",
    threadId: "tt-main",
    forkFromCheckpointId: baseRun.runId,
    target: { mode: "full" },
  });
  assert.equal(forkRun.status, "completed");
  const forkAudit = archive.readThreadBlackboard(topology.id, "tt-main").audit?.value as Record<string, unknown>;
  assert.equal(forkAudit.step_6, "approved", "fork must retain base checkpoint state");
  assert.equal(forkAudit.forked_branch, "A", "fork must apply new branch edit");
  assert.equal(forkAudit.post_turn2, undefined, "Time-Travel Fork must NOT leak post-checkpoint turn2 state");

  // Part 2: SubgraphNodeExecutor mapMode 16-item stress under collect_partial & fail_fast
  const buildMapPlan = (onItemError: "collect_partial" | "fail_fast"): CompiledNodePlan => ({
    uid: `map-${onItemError}`,
    primitive: "subgraph",
    execMode: "active",
    configHash: "h-map",
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    conditionalOutgoing: {},
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    returnIncoming: [],
    returnOutgoing: [],
    config: {
      label: "Map Stress",
      persona: "",
      toolMode: "none",
      tools: [],
      references: [],
      outputContract: { mode: "text" },
      joinPolicy: "AND",
      retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
      blackboardReads: [],
      blackboardWrites: [],
      workspaceIsolation: "shared",
      snapshotBeforeRun: false,
      subgraph: {
        mode: "external",
        targetGraphId: "g-sub",
        inputMap: { task: "$input" },
        outputMap: {},
        mapMode: { enabled: true, maxConcurrency: 4, onItemError },
      },
    },
  });

  const items16 = Array.from({ length: 16 }, (_, i) => (i % 4 === 3 ? `FAIL_${i}` : `OK_${i}`));
  let active = 0;
  let peak = 0;
  const partialPlan = buildMapPlan("collect_partial");
  const partialExec = new SubgraphNodeExecutor(
    partialPlan,
    { workspaceDir: ws, graphId: "g-root", runId: "r-map-p", branchId: "main" },
    {
      runSubgraph: async (req) => {
        active += 1;
        peak = Math.max(peak, active);
        await delay(12);
        active -= 1;
        if (req.input.startsWith("FAIL_")) return { output: "", outputs: {}, error: `err:${req.input}` };
        return { output: `res:${req.input}`, outputs: {} };
      },
    },
  );
  const partialRes = await partialExec.execute({
    node: partialPlan,
    input: JSON.stringify(items16),
    entry: 1,
    blackboardSlice: {},
    cwd: ws,
  });
  assert.equal(partialRes.error, undefined);
  assert.ok(peak >= 3 && peak <= 4, `collect_partial concurrency must stay bounded <= 4, saw ${peak}`);
  const parsedPartial = JSON.parse(partialRes.content) as unknown[];
  assert.equal(parsedPartial.length, 16);
  assert.equal(parsedPartial.filter((x) => typeof x === "object" && x !== null && "error" in x).length, 4);

  // fail_fast must abort cleanly and avoid running all 16 items
  let failFastInvoked = 0;
  const ffPlan = buildMapPlan("fail_fast");
  const ffExec = new SubgraphNodeExecutor(
    ffPlan,
    { workspaceDir: ws, graphId: "g-root", runId: "r-map-ff", branchId: "main" },
    {
      runSubgraph: async (req) => {
        failFastInvoked += 1;
        await delay(10);
        if (req.input === "FAIL_3") return { output: "", outputs: {}, error: "fatal_fail_fast" };
        return { output: `res:${req.input}`, outputs: {} };
      },
    },
  );
  const ffRes = await ffExec.execute({
    node: ffPlan,
    input: JSON.stringify(items16),
    entry: 1,
    blackboardSlice: {},
    cwd: ws,
  });
  assert.ok(ffRes.error && ffRes.error.includes("fatal_fail_fast"), `fail_fast must propagate fatal error, got ${ffRes.error}`);
  assert.ok(failFastInvoked < 16, `fail_fast should short-circuit before running all 16 items (ran ${failFastInvoked})`);
});

// ══════════════════════════════════════════════════════════════════════════════
// TRACK D: AI Copilot / Assistant Tool-Group & Wait-Hooks Stress
// ══════════════════════════════════════════════════════════════════════════════

test("S02-D1: Concurrent multi-thread Assistant orchestration (activate_tool_group + validate_ops + build_graph_patch + apply_proposal + KV cache stability)", { timeout: 25_000 }, async (t) => {
  const ws = makeTempDir("calcite-s02-d1-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const store = new GraphPackageStore(ws);
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  for (let i = 0; i < 4; i += 1) {
    store.commitVersion({
      schemaVersion: 2,
      id: `g-asst-${i}`,
      name: `Asst Stress Graph ${i}`,
      profileTags: [],
      version: 1,
      maxLoopCount: 5,
      blackboard: {},
      nodes: {},
      edges: {},
    });
  }

  const editor = new GraphEditor({ store, prefabs });
  const noop = async () => ({});
  const inspectPorts: AssistantInspectPorts = {
    listRuns: noop,
    runView: noop,
    runTools: noop,
    listEntries: noop,
    readBlackboard: noop,
    listConfiguredModels: noop,
    inspectRunBundle: noop,
    runAndDiagnose: noop,
    startRun: noop,
    stopRun: noop,
    inspectAcceptance: noop,
    compareAcceptance: noop,
    startChamberTest: noop,
    compareRuns: noop,
    inspectRunMetrics: noop,
    listWorkspaceGraphs: noop,
    listMounts: noop,
    browseDirectory: noop,
    readWorkspaceFile: noop,
    searchWorkspaceFiles: noop,
    readProjectContext: noop,
    editChamber: noop,
    wrapIntoChamber: noop,
    arrangeLayout: async () => ({ updatedNodeCount: 2 }),
    controlNodeState: noop,
    inspectMediaAsset: noop,
    updateKnowledge: noop,
    manageWorkbenchAssets: noop,
    listToolsAndMcp: noop,
    managePendingGates: noop,
    vault: new GlobalVaultStore(join(ws, "vault")),
    knowledgeLibrary: new GlobalKnowledgeLibrary(join(ws, "kb")),
    applyProposal: async ({ graphId, proposal }: { graphId: string; proposal: unknown }) => {
      const rec = proposal as { id?: string; ops: GraphOp[] };
      const rev = store.getRevisionInfo(graphId);
      const applied = await editor.apply(graphId, {
        baseVersion: rev?.version ?? 1,
        idempotencyKey: `stress-apply-${graphId}-${rec.id ?? Date.now()}`,
        ops: rec.ops,
      });
      if (!applied.ok) throw new Error(`apply failed: ${applied.message}`);
      return { ok: true, version: applied.version, appliedOps: rec.ops.length, proposalId: rec.id };
    },
  } as unknown as AssistantInspectPorts;

  const promptsByThread = new Map<string, string[]>();
  const proposalIdsByThread = new Map<string, string>();
  const activatedToolsByThread = new Map<string, string[]>();

  const runner: SessionRunner = {
    async createSession(deps: CreateCopilotSessionDeps): Promise<CopilotSession> {
      const activeNames = deps.tools.map((x) => x.name);
      let resolvedThreadKey = "";
      let resolvedTurnIdx = 0;

      return {
        activateTools(names: string[]) {
          for (const n of names) if (!activeNames.includes(n)) activeNames.push(n);
          if (resolvedThreadKey) activatedToolsByThread.set(resolvedThreadKey, [...activeNames]);
          return [...activeNames];
        },
        async run(input: string) {
          const match = input.match(/g-asst-\d+/);
          assert.ok(match, `Expected graphId tag in turn input, got: ${input.slice(0, 120)}`);
          const threadKey = match[0]!;
          resolvedThreadKey = threadKey;
          const list = promptsByThread.get(threadKey) ?? [];
          list.push(deps.systemPrompt);
          promptsByThread.set(threadKey, list);
          const turnIdx = list.length;
          resolvedTurnIdx = turnIdx;

          const findTool = (name: string) =>
            deps.tools.find((x) => x.name === name) ?? deps.deferredTools?.find((x) => x.name === name);

          if (turnIdx === 1) {
            // 1) Activate vault_kb & wait_hooks mid-turn
            const act = findTool("activate_tool_group")!;
            assert.ok(act, "progressive mode must mount activate_tool_group");
            const actRes = parseToolJson(
              await act.execute("t-act", { groups: ["vault_kb", "wait_hooks"] }, undefined, undefined, {} as never),
            );
            assert.equal(actRes.isError, false);

            // 2) validate_ops with intentional bad op -> returns ok=false + fixHints & zero disk writes
            const val = findTool("validate_ops")!;
            assert.ok(val, "validate_ops must be available");
            const badVal = parseToolJson(
              await val.execute(
                "t-val-bad",
                {
                  mode: "compile",
                  ops: [
                    { op: "instantiate_prefab", uid: "bad_w", prefabId: "builtin:nonexistent-prefab" },
                  ],
                },
                undefined,
                undefined,
                {} as never,
              ),
            );
            assert.equal(badVal.isError, false);
            assert.equal(badVal.json?.ok, false, "invalid prefab must fail validate_ops");

            // 3) build_graph_patch -> creates valid 3-node graph proposal
            const build = findTool("build_graph_patch")!;
            const buildRes = parseToolJson(
              await build.execute(
                "t-build",
                {
                  summary: `Build ${threadKey}`,
                  nodes: [
                    { uid: "src", prefabId: "builtin:source-task", label: "Src" },
                    { uid: "agent", prefabId: "builtin:agent-llm-step", label: "Brain" },
                    { uid: "out", prefabId: "builtin:sink-preview", label: "Out" },
                  ],
                  connect: ["src -> agent", "agent:final -> out:in [conditional:final]"],
                },
                undefined,
                undefined,
                {} as never,
              ),
            );
            assert.equal(buildRes.isError, false, buildRes.text);
            const pid = String(buildRes.json?.proposalId ?? "");
            assert.ok(pid.length > 0);
            proposalIdsByThread.set(threadKey, pid);

            // 4) Attempting apply_proposal WITHOUT confirm=true in copilot mode must fail closed!
            const apply = findTool("apply_proposal")!;
            const unconfirmed = parseToolJson(
              await apply.execute("t-no-confirm", { proposalId: pid, confirm: false }, undefined, undefined, {} as never),
            );
            assert.equal(unconfirmed.isError, true, "copilot apply_proposal without confirm=true must be rejected");
          } else {
            // Turn 2: confirm=true applies proposal by proposalId alone (without repeating ops)
            const pid = proposalIdsByThread.get(threadKey)!;
            const apply = findTool("apply_proposal")!;
            const applied = parseToolJson(
              await apply.execute("t-apply", { proposalId: pid, confirm: true }, undefined, undefined, {} as never),
            );
            assert.equal(applied.isError, false, applied.text);
            assert.equal(applied.json?.ok, true);
          }
        },
        getActiveToolNames: () => [...activeNames],
        getLastAssistantText: () => `ok-${resolvedThreadKey}-turn-${resolvedTurnIdx}`,
        async dispose() {},
      };
    },
  };

  const svc = new AssistantService({
    workspaceDir: ws,
    store,
    prefabs,
    inspect: inspectPorts,
    sessionRunner: runner,
    toolGroupMode: "progressive",
  });

  // Execute 4 concurrent multi-turn threads in parallel!
  await Promise.all(
    Array.from({ length: 4 }, async (_, i) => {
      const gid = `g-asst-${i}`;
      const th = svc.createThread(gid, `Thread ${i}`);
      const r1 = await svc.sendMessage(gid, th.threadId, `Turn 1 for ${gid}`);
      assert.equal(r1.message?.error, undefined);
      const r2 = await svc.sendMessage(gid, th.threadId, `Confirm apply for ${gid}`, {
        contextRefs: [{ nodeUid: "agent", runId: `run-${i}` }],
      });
      assert.equal(r2.message?.error, undefined);

      // Verify KV cache systemPrompt byte-identity across turns
      const prompts = promptsByThread.get(gid)!;
      assert.equal(prompts.length, 2);
      assert.equal(prompts[0], prompts[1], `${gid} systemPrompt must stay byte-identical across turns`);

      // Verify persisted graph topology compiled cleanly with version >= 2
      const topo = store.loadTopology(gid)!;
      assert.ok(topo.version >= 2);
      assert.ok(topo.nodes.src && topo.nodes.agent && topo.nodes.out);
      assert.deepEqual(
        diagnoseGraphV2(topo, prefabs, { mode: "compile" }).filter((d) => d.severity === "error"),
        [],
      );
    }),
  );

  // Verify buildAssistantTools surface sanity
  const tools = buildAssistantTools({
    graphId: "g-asst-0",
    store,
    prefabs,
    sink: new InMemoryProposalSink(),
    inspect: inspectPorts,
    includeBatchGraphTools: true,
    toolGroupMode: "progressive",
  });
  assert.ok(tools.some((x) => x.name === "activate_tool_group"));
  assert.ok(tools.some((x) => x.name === "validate_ops"));
  assert.ok(tools.some((x) => x.name === "apply_proposal"));
});

test("S02-D2: AssistantWaitHookRegistry multi-source storm (loopback http_health + file + run + subagent + trigger + cap=24 + abort/dispose leak check)", { timeout: 20_000 }, async (t) => {
  const ws = makeTempDir("calcite-s02-d2-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  // Spin up loopback health server that transitions 503 -> 200 on demand
  let healthy = false;
  const healthServer = createServer((_req, res) => {
    res.setHeader("connection", "close");
    res.statusCode = healthy ? 200 : 503;
    res.end(healthy ? "READY" : "BOOTING");
  });
  await new Promise<void>((r) => healthServer.listen(0, "127.0.0.1", r));
  const addr = healthServer.address();
  assert.ok(addr && typeof addr === "object");
  const healthUrl = `http://127.0.0.1:${addr.port}/health`;
  t.after(
    () =>
      new Promise<void>((r) => {
        healthServer.closeAllConnections?.();
        healthServer.close(() => r());
      }),
  );

  const goalStore = new AssistantGoalStore(ws);
  const graphId = WORKSPACE_ASSISTANT_GRAPH_ID;
  const threadId = "t-wait-stress";
  goalStore.startEntry({ graphId, threadId, kind: "goal", objective: "Wait hooks storm", maxRounds: 5, status: "running" });

  let runStatus = "running";
  let subStatus: "running" | "completed" = "running";
  const triggers: Array<{ triggerId: string; firedAt: number; outcome: string }> = [];

  const inspectStub = {
    listRuns: () => [{ runId: "r-storm", status: runStatus }],
    runView: (_g: string, id: string) => ({ runId: id, status: runStatus }),
    runTools: () => [],
    listEntries: () => [],
    readBlackboard: () => ({}),
    listConfiguredModels: () => [],
    subagents: {
      getCatalog: async () => ({ assistantAgents: [], externalClis: [] }),
      spawnSubagent: async () => { throw new Error("unused"); },
      launchAgentTeam: async () => { throw new Error("unused"); },
      listRuns: () => [{ runId: "sub-storm", agentId: "builtin:builder", agentName: "B", agentKind: "assistant-builtin" as const, toolProfile: "builder", task: "t", status: subStatus, startedAt: 1, changedFiles: [] }],
      abortRun: () => 0,
    },
    triggers: {
      list: () => ({ items: [] }),
      get: () => ({}),
      history: () => [...triggers],
      previewCron: () => ({}),
      create: async () => ({}),
      update: async () => ({}),
      toggle: async () => ({}),
      fireNow: async () => ({}),
      delete: async () => ({}),
    },
  } as unknown as AssistantInspectPorts;

  const registry = new AssistantWaitHookRegistry({
    workspaceDir: ws,
    graphId,
    threadId,
    goalStore,
    inspect: inspectStub,
    pollIntervalMs: 20,
  });
  t.after(() => registry.dispose());

  // Security guardrails under adversarial inputs
  assert.throws(() => registry.register({ kind: "file_change", target: "..\\..\\Windows\\win.ini" }), /安全拒绝/);
  assert.throws(() => registry.register({ kind: "http_health", target: "http://169.254.169.254/latest/meta-data" }), /安全拒绝/);
  assert.throws(() => registry.register({ kind: "http_health", target: "file:///etc/passwd" }), /仅支持 http\/https/);

  // Register 5 heterogeneous hooks and wait in mode="all" as they fire out-of-order!
  const hkHttp = registry.register({ kind: "http_health", target: healthUrl, label: "Loopback API" });
  const hkFile = registry.register({ kind: "file_change", target: "out/done.flag", condition: "contains", matchPattern: "OK_DONE" });
  const hkRun = registry.register({ kind: "run_status", target: "r-storm" });
  const hkSub = registry.register({ kind: "subagent_done", target: "sub-storm" });
  const hkTrig = registry.register({ kind: "trigger_fired", target: "trig-storm" });

  setTimeout(() => { healthy = true; }, 35);
  setTimeout(() => { subStatus = "completed"; }, 55);
  setTimeout(() => {
    mkdirSync(join(ws, "out"), { recursive: true });
    writeFileSync(join(ws, "out", "done.flag"), "OK_DONE\n", "utf8");
  }, 75);
  setTimeout(() => { runStatus = "completed"; }, 95);
  setTimeout(() => { triggers.push({ triggerId: "trig-storm", firedAt: Date.now(), outcome: "ok" }); }, 115);

  const allRes = await registry.waitForHooks({
    timeoutMs: 4_000,
    hookIds: [hkHttp.hookId, hkFile.hookId, hkRun.hookId, hkSub.hookId, hkTrig.hookId],
    mode: "all",
    reason: "Wait for all 5 heterogeneous hooks",
  });
  assert.equal(allRes.wokeBy, "hook");
  assert.equal(allRes.triggeredHooks.length, 5);
  assert.equal(allRes.pendingHooks.length, 0);
  assert.equal(goalStore.read(graphId, threadId)?.status, "running");

  // Enforce MAX_HOOKS_PER_THREAD = 24 cap cleanly
  const capHooks: string[] = [];
  for (let i = 0; i < 24; i += 1) {
    capHooks.push(registry.register({ kind: "file_change", target: `cap/f-${i}.txt` }).hookId);
  }
  assert.throws(() => registry.register({ kind: "file_change", target: "cap/overflow.txt" }), /最多同时挂载 24 个/);

  // Tool wrapper test (`list_wait_hooks` / `cancel_wait_hook`)
  const tools = createWaitHookTools(registry);
  const cancelTool = tools.find((x) => x.name === "cancel_wait_hook")!;
  for (const id of capHooks) {
    await cancelTool.execute(`c-${id}`, { hookId: id }, undefined, undefined, {} as never);
  }

  // Mid-wait AbortSignal cancellation must resolve promptly with wokeBy="aborted" and restore goalStore status!
  const ac = new AbortController();
  const abortReg = new AssistantWaitHookRegistry({
    workspaceDir: ws,
    graphId,
    threadId,
    goalStore,
    inspect: inspectStub,
    signal: ac.signal,
    pollIntervalMs: 20,
  });
  const waitAbort = abortReg.waitForHooks({ timeoutMs: 10_000, reason: "abort stress" });
  setTimeout(() => ac.abort(), 40);
  const abortedRes = await waitAbort;
  assert.equal(abortedRes.wokeBy, "aborted");
  assert.ok(abortedRes.waitedMs < 2_000);
  assert.equal(goalStore.read(graphId, threadId)?.status, "running", "aborted wait must restore goal status");
  abortReg.dispose();

  // Manual wake after dispose must return false (no listener leak!)
  assert.equal(wakeWaitHooksForThread(graphId, threadId), false, "no leaked manual wake listeners after dispose");
});
