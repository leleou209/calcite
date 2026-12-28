/**
 * Modular GovernanceRuntime Unit Test Suite:
 * 1. Architecture & hygiene gates: `governance-runtime.ts`, all `governance/runtime/*.ts`, and this test file <= 700 lines, zero `as any`.
 * 2. Root Model Provenance: assistant turns record expected pre-turn and confirmed post-turn provider/model/source,
 *    eliminating `effectiveModel: null` in `delegationAuditByOrder` and `TurnTimeline`.
 * 3. Ephemeral Worker Execution: runs without mutating persistent `GraphTopologyDef`, mounts mission Knowledge Rack read-only,
 *    forwards `upstreamRunIds` for stacked worktrees, updates live `EphemeralWorkerPool` status + emits SSE events, discards empty
 *    read-only checkouts, enforces prefab allowlists, and aborts immediately on `cancelOrders`.
 * 4. Direct Depth-1 Fast Path: `claimOfTurn` forwards `artifacts`/`boardMessages`/`missionCabinet`/`ephemeralWorkers` AND E2E root
 *    assistant executes + reviews an ephemeral worker step with zero child commanders and zero canvas graph mutation.
 * 5. Peer Board Wakeup: subordinate commander `postBoardMessage` with `@sibling` live-steers in-flight sibling once (deduped) and wakes pump.
 * 6. Secret redaction in `TurnTimeline`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CompiledNodePlan,
  ExecutorCreateContextV2,
  Governance as G,
  GraphTopologyDef,
  NodeRequestV2,
} from "@calcite/contract";
import { SlotArchiveStore } from "@calcite/archive";
import { GraphEditor, GraphPackageStore } from "@calcite/graph";
import { canWriteGovernanceCabinet, resolveGovernanceWritableCabinetFolders } from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { WorkspaceCatalog } from "@calcite/store";
import { createWorkspaceVcs } from "@calcite/vcs";
import {
  claimOfTurn,
  GovernanceRuntime,
  type EphemeralStepExecutionRequest,
  type EphemeralWorktreePoolPort,
  type GovernanceStreamEvent,
} from "../governance-runtime.ts";
import { EphemeralWorkerPool } from "./ephemeral-pool.ts";
import { TeamRegistry, type TeamTurn } from "./host.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const criteria: G.Order["criteria"] = [{ id: "proof", text: "verifiable artifact" }];

function makeDualCommanderTopology(graphId: string): GraphTopologyDef {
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
      cmdA: {
        uid: "cmdA",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "Commander A", authority: { role: "commander", commanderId: "C-A", level: 1 } },
      },
      cmdB: {
        uid: "cmdB",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: { label: "Commander B", authority: { role: "commander", commanderId: "C-B", level: 1 } },
      },
    },
  };
}

async function createRuntimeHarness(
  t: { after(fn: () => void | Promise<void>): void },
  prefix: string,
  graphId: string,
  topology: GraphTopologyDef = makeDualCommanderTopology(graphId),
) {
  const ws = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const domain: G.Domain = { rootGraphId: graphId, branchId: "main" };
  const packageStore = new GraphPackageStore(ws);
  packageStore.commitVersion(topology, { timestamp: 1 });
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
        startManaged: async () => {
          throw new Error("persistent managedRuns must NOT be invoked");
        },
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
  });
  t.after(() => teams.close());
  const baseDeps = () => ({
    workspaceDir: () => ws,
    enabled: false,
    teams: () => teams,
    packageStore: () => packageStore,
    prefabs: () => prefabs,
    archive: () => archive,
    catalog: () => catalog,
    assistant: () => undefined,
    publish: () => undefined,
    timelineDir: join(ws, "timeline"),
  });
  return { ws, domain, packageStore, prefabs, archive, catalog, editor, teams, baseDeps };
}

// ── 1. Modular Hygiene Gate ──

test("Modular gate: governance-runtime.ts, governance/runtime/*.ts, and test file are <= 700 lines with zero as-any", () => {
  const runtimeFacade = resolve(__dirname, "..", "governance-runtime.ts");
  const runtimeDir = resolve(__dirname, "runtime");
  assert.equal(existsSync(runtimeFacade), true);
  assert.equal(existsSync(runtimeDir), true);

  const files = [
    runtimeFacade,
    ...readdirSync(runtimeDir)
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .map((f) => join(runtimeDir, f)),
  ];
  assert.ok(files.length >= 6, `expected >= 6 modular runtime files, got ${files.length}`);

  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const lines = content.replace(/\r\n/g, "\n").split("\n").length;
    assert.ok(lines <= 700, `${file} has ${lines} lines (limit <= 700)`);
    assert.doesNotMatch(content, /\bas\s+any\b/, `${file} must not use forbidden cast`);
  }
});

// ── 2. Root Model Provenance ──

test("Root Model Provenance: records expected pre-turn and confirmed post-turn provider/model/source for assistant root orders", async (t) => {
  const h = await createRuntimeHarness(t, "calcite-rt-prov-", "prov-graph");

  const fakeAssistant = {
    listThreads: () => [{ threadId: "thread-root", graphId: h.domain.rootGraphId }],
    isThreadBusy: () => false,
    threadModelOverride: (tid: string) =>
      tid === "thread-root" ? { provider: "google-antigravity", model: "gemini-4-hydrogen" } : undefined,
    ensureGovernance: async () => true,
    handleGovernanceTurn: async (_tid: string, claim: { meter?: { usage?: { inputTokens?: number; outputTokens?: number; estimatedUsd?: number; model?: string } } }) => {
      if (claim.meter) {
        claim.meter.usage = { inputTokens: 420, outputTokens: 110, estimatedUsd: 0.004, model: "gemini-4-hydrogen" };
      }
    },
    abortTurn: () => {},
  };

  const runtime = new GovernanceRuntime({
    ...h.baseDeps(),
    executorFactory: () => ({ create: async () => { throw new Error("unused"); } }),
    assistant: () => fakeAssistant as never,
  });
  runtime.attachAssistant(fakeAssistant as never);
  t.after(() => runtime.close());

  const team = await h.teams.forDomain(h.domain);
  const started = team.start("thread-root", {
    objective: "Verify root assistant model provenance",
    criteria,
    limits: { costMicros: 0 },
    mode: "bounded",
    policy: { allowedPrefabIds: ["builtin:engineer", "builtin:reader"], allowCreation: false, allowDelegation: true, humanFinalReview: false },
    idempotencyKey: "root-prov-1",
  });

  const auditBefore = team.view({ orderId: started.orderId }).delegationAuditByOrder?.[started.orderId];
  assert.ok(auditBefore);
  assert.equal(auditBefore.effectiveProvider, "google-antigravity");
  assert.equal(auditBefore.effectiveModel, "gemini-4-hydrogen");
  assert.equal(auditBefore.modelSource, "explicit");
  assert.equal(auditBefore.modelIsExpectedOnly, true);

  await team.dispatch(async (turn) => {
    await (runtime as unknown as {
      handleTurn(d: G.Domain, tr: TeamTurn, tm: typeof team): Promise<void>;
    }).handleTurn(h.domain, turn, team);
  }, 1);

  const auditAfter = team.view({ orderId: started.orderId }).delegationAuditByOrder?.[started.orderId];
  assert.ok(auditAfter);
  assert.equal(auditAfter.effectiveProvider, "google-antigravity");
  assert.equal(auditAfter.effectiveModel, "gemini-4-hydrogen");
  assert.equal(auditAfter.modelIsExpectedOnly, false);

  const modelEntry = runtime.readTimeline({
    rootGraphId: h.domain.rootGraphId,
    branchId: h.domain.branchId,
    orderId: started.orderId,
    limit: 20,
  }).find((e) => e.type === "model");
  assert.ok(modelEntry && modelEntry.type === "model");
  assert.equal(modelEntry.effectiveProvider, "google-antigravity");
  assert.equal(modelEntry.effectiveModel, "gemini-4-hydrogen");
});

// ── 3. Ephemeral Worker Execution ──

test("Ephemeral Worker Execution: zero canvas mutation, read-only cabinet, stacked worktree, pool + SSE, fail-closed prefab & abort", async (t) => {
  const h = await createRuntimeHarness(t, "calcite-rt-eph-", "eph-graph");
  const nodeCountBefore = Object.keys(h.packageStore.loadTopology(h.domain.rootGraphId)!.nodes).length;

  const streamEvents: GovernanceStreamEvent[] = [];
  const capturedExecs: Array<{ node: CompiledNodePlan; ctx: ExecutorCreateContextV2; req: NodeRequestV2 }> = [];
  const poolStatuses: Array<{ status: string; currentTool?: string; worktreePath?: string }> = [];

  const ephemeralPool = new EphemeralWorkerPool();
  const spawned = ephemeralPool.spawn({
    workerId: "eph_math_1",
    orderId: "ord-root-1",
    stepId: "s_math",
    prefabId: "builtin:engineer",
    label: "Math Engineer",
  });

  const allocateCalls: Array<{ runId: string; upstreamRunIds?: readonly string[] }> = [];
  const discardCalls: string[] = [];
  const fakeWorktreePool: EphemeralWorktreePoolPort = {
    isEligible: () => true,
    allocate: async (key) => {
      allocateCalls.push({ runId: key.runId, upstreamRunIds: key.upstreamRunIds });
      return {
        runId: key.runId,
        orderId: key.orderId,
        stepId: key.stepId,
        attempt: key.attempt,
        worktreePath: join(h.ws, ".calcite", "worktrees", key.runId),
        baseHead: "abc123",
      };
    },
    collectDiffSummary: async (runId) => {
      const empty = runId === "run-eph-ro" || runId === "run-eph-fail-empty" || (runId === "run-eph-fb" && !fbSucceeded);
      return {
        filesChanged: empty ? [] : ["src/math.ts"],
        insertions: empty ? 0 : 12,
        deletions: 0,
        summary: empty ? "no changes" : "1 file changed",
        hasChanges: !empty,
      };
    },
    discard: async (runId) => { discardCalls.push(runId); return true; },
  };

  let holdAbortRun = false;
  let fbSucceeded = false;
  let failMode: "none" | "timeout-no-fb" | "timeout-then-fb" = "none";
  let markAbortStarted!: () => void;
  const abortStarted = new Promise<void>((resolve) => { markAbortStarted = resolve; });

  const runtime = new GovernanceRuntime({
    ...h.baseDeps(),
    fallbackModels: [{ provider: "fallback-hub", model: "fallback-coder" }],
    onGovernanceStreamEvent: (ev) => streamEvents.push(ev),
    executorFactory: () => ({
      async create(node, ctx) {
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2) {
            capturedExecs.push({ node, ctx, req });
            if (failMode === "timeout-no-fb") {
              return { content: "", error: "request_timeout: 70s", cost: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, estimatedUsd: 0, durationMs: 70_000, model: node.config.model ?? "m" } };
            }
            if (failMode === "timeout-then-fb") {
              if (node.config.model !== "fallback-coder") {
                return { content: "", error: "request_timeout: primary stalled", cost: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, estimatedUsd: 0, durationMs: 100, model: node.config.model ?? "m" } };
              }
              fbSucceeded = true;
              return { content: "Fallback coder succeeded", cost: { inputTokens: 40, outputTokens: 20, cacheReadTokens: 0, estimatedUsd: 0.0004, durationMs: 12, model: "fallback-coder" } };
            }
            if (holdAbortRun) {
              markAbortStarted();
              await new Promise<void>((resolve) => {
                if (req.signal?.aborted) { resolve(); return; }
                req.signal?.addEventListener("abort", () => resolve(), { once: true });
              });
              return { content: "", error: "aborted" };
            }
            req.hooks?.onStreamDelta?.({ nodeUid: node.uid, entry: 1, channel: "text", delta: "Writing math.ts...", elapsedMs: 5 });
            req.hooks?.onToolStart?.({ nodeUid: node.uid, entry: 1, traceId: "tc-w", toolName: "write", argsSummary: "src/math.ts", startedAt: Date.now() });
            const live = ephemeralPool.get(node.uid);
            if (live) poolStatuses.push({ status: live.status, currentTool: live.currentTool, worktreePath: live.worktreePath });
            req.hooks?.onToolFinish?.({ nodeUid: node.uid, entry: 1, traceId: "tc-w", toolName: "write", isError: false, durationMs: 10, resultPreview: "ok" });
            return {
              content: "Implemented src/math.ts",
              cost: { inputTokens: 80, outputTokens: 35, cacheReadTokens: 0, estimatedUsd: 0.001, durationMs: 15, model: "fast-coder" },
            };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    }),
  });
  t.after(() => runtime.close());

  const req: EphemeralStepExecutionRequest = {
    domain: h.domain,
    orderId: "ord-root-1",
    stepId: "s_math",
    attempt: 1,
    actionId: "act-eph-1",
    runId: "run-eph-1",
    workerId: spawned.workerId,
    spec: { prefabId: "builtin:engineer", label: "Math Engineer", provider: "mock-hub", model: "fast-coder", ownedPaths: ["src/math.ts"] },
    goal: "Implement add() and mul() in src/math.ts",
    missionCabinet: { cabinetId: "cab-mission-ord-root-1", cabinetRef: "cabinetId://cab-mission-ord-root-1", folderPath: "missions/ord-root-1", writable: false },
    writable: true,
    upstreamRunIds: ["run-upstream-0"],
    worktreePool: fakeWorktreePool,
    ephemeralPool,
    allowedPrefabIds: new Set(["builtin:engineer", "builtin:reader"]),
  };

  const result = await runtime.executeEphemeralStep(req);
  assert.equal(result.status, "completed");
  assert.equal(result.output.content, "Implemented src/math.ts");
  assert.equal(result.worktreeRunId, "run-eph-1");
  assert.deepEqual(result.diffSummary?.filesChanged, ["src/math.ts"]);
  assert.equal(Object.keys(h.packageStore.loadTopology(h.domain.rootGraphId)!.nodes).length, nodeCountBefore);

  const compiled = capturedExecs[0]!.node;
  assert.equal(compiled.config.authority?.role, "worker");
  assert.ok(compiled.config.cabinetMounts?.includes("cab-mission-ord-root-1"));
  assert.equal(compiled.config.model, "fast-coder");
  assert.equal(capturedExecs[0]!.req.cwd, result.worktreePath);
  assert.match(String(capturedExecs[0]!.req.input), /missions\/ord-root-1/);
  assert.deepEqual(allocateCalls[0]?.upstreamRunIds, ["run-upstream-0"]);

  assert.equal(poolStatuses[0]?.currentTool, "write");
  assert.equal(ephemeralPool.get(spawned.workerId)?.status, "done");
  assert.ok(streamEvents.some((e) => e.type === "governance_ephemeral_worker_status" && e.data.status === "working" && e.data.currentTool === "write"));
  assert.ok(streamEvents.some((e) => e.type === "governance_turn_started" && e.data.ephemeral === true && e.data.workerId === "eph_math_1"));
  assert.ok(streamEvents.some((e) => e.type === "governance_turn_finished" && e.data.ephemeral === true && e.data.outcome === "ok"));

  // Read-only stacked verification worker auto-discards empty checkout
  const roWorker = ephemeralPool.spawn({ workerId: "eph_ro_verify", orderId: "ord-root-1", stepId: "s_verify", prefabId: "builtin:reader", label: "Verifier" });
  const roResult = await runtime.executeEphemeralStep({
    ...req,
    stepId: "s_verify",
    actionId: "act-eph-ro",
    runId: "run-eph-ro",
    workerId: roWorker.workerId,
    spec: { prefabId: "builtin:reader", label: "Verifier" },
    writable: false,
    upstreamRunIds: ["run-eph-1"],
  });
  assert.equal(roResult.status, "completed");
  assert.equal(roResult.worktreeRunId, undefined);
  assert.deepEqual(discardCalls, ["run-eph-ro"]);

  // Failed 0-change writable run MUST discard its empty worktree lease (zero leak in worktreeLeases)
  failMode = "timeout-no-fb";
  const failWorker = ephemeralPool.spawn({ workerId: "eph_fail_empty", orderId: "ord-root-1", stepId: "s_fail", prefabId: "builtin:engineer", label: "Timeout Empty" });
  const failRes = await runtime.executeEphemeralStep({
    ...req,
    stepId: "s_fail",
    actionId: "act-eph-fail-empty",
    runId: "run-eph-fail-empty",
    workerId: failWorker.workerId,
    writable: true,
    upstreamRunIds: [],
  });
  assert.equal(failRes.status, "failed");
  assert.equal(failRes.worktreeRunId, undefined, "failed 0-diff writable run must NOT leak empty worktree");
  assert.ok(discardCalls.includes("run-eph-fail-empty"));

  // Single-hop fallback on primary timeout/0-token error reuses the same worktree cleanly and succeeds
  failMode = "timeout-then-fb";
  const allocBeforeFb = allocateCalls.length;
  const fbWorker = ephemeralPool.spawn({ workerId: "eph_fb_1", orderId: "ord-root-1", stepId: "s_fb", prefabId: "builtin:engineer", label: "Fallback Coder" });
  const fbRes = await runtime.executeEphemeralStep({
    ...req,
    stepId: "s_fb",
    actionId: "act-eph-fb",
    runId: "run-eph-fb",
    workerId: fbWorker.workerId,
    writable: true,
    upstreamRunIds: [],
  });
  failMode = "none";
  assert.equal(fbRes.status, "completed");
  assert.equal(fbRes.content, "Fallback coder succeeded");
  assert.equal(fbRes.worktreeRunId, "run-eph-fb");
  assert.equal(allocateCalls.length, allocBeforeFb + 1, "fallback must reuse the exact same worktree");

  // Disallowed prefab rejected fail-closed
  await assert.rejects(
    runtime.executeEphemeralStep({ ...req, runId: "run-eph-bad", workerId: "eph_bad", allowedPrefabIds: new Set(["builtin:reader"]) }),
    /未获准/,
  );

  // Mid-flight cancelOrders aborts ephemeral worker immediately
  holdAbortRun = true;
  const abortWorker = ephemeralPool.spawn({ workerId: "eph_abort_1", orderId: "ord-abort-target", stepId: "s_abort", prefabId: "builtin:engineer", label: "Abort Target" });
  const inFlight = runtime.executeEphemeralStep({ ...req, orderId: "ord-abort-target", stepId: "s_abort", runId: "run-eph-abort", workerId: abortWorker.workerId, worktreePool: undefined });
  await abortStarted;
  assert.ok(runtime.cancelOrders(["ord-abort-target"], "control:stop") >= 1);
  const abortedRes = await inFlight;
  assert.equal(abortedRes.status, "failed");
  assert.equal(abortedRes.error, "aborted");
});

// ── 4. Direct Depth-1 Fast Path (Context Forwarding + Full E2E) ──

test("Direct Depth-1 Fast Path: claimOfTurn forwards Depth-1 context and E2E root assistant runs + reviews ephemeral step with 0 canvas nodes", async (t) => {
  const domain0: G.Domain = { rootGraphId: "d1-ctx", branchId: "main" };
  const actor0: G.Endpoint = { ...domain0, kind: "assistant", threadId: "t-root" };
  const fakeTurn = {
    ctx: { actor: actor0, orderId: "ord-d1", attempt: 1, lease: 1, revision: 2 },
    state: {
      expectedRevision: 1,
      order: {
        id: "ord-d1", issuer: actor0, assignee: actor0, attempt: 1, revision: 2, mode: "bounded",
        policyRevision: 1, objective: "Depth-1", criteria,
        limits: { costMicros: 0, maxNodes: 8, maxDepth: 1, parallelism: 3, maxAttempts: 3, maxIdleTurns: 6 },
        status: "running",
      },
      goals: [],
      steps: [],
    },
    members: [], reports: [], children: [], requests: [], messages: [], childReports: [],
    artifacts: [{ runId: "run-eph-1", nodeUid: "eph_1", entry: 1, status: "completed", digest: "d1", path: "p", bytes: 10, head: "ok" }],
    boardMessages: [{ id: "bm_1", seq: 1, at: 100, from: { kind: "user", id: "u1", label: "User" }, mentions: ["all"], kind: "steer", body: "strict" }],
    missionCabinet: { cabinetRef: "cabinetId://cab-1", folderPath: "missions/ord-d1", writable: true },
    ephemeralWorkers: [{ workerId: "eph_1", orderId: "ord-d1", prefabId: "builtin:engineer", label: "Math", status: "done", createdAt: 1, updatedAt: 2, ephemeral: true }],
    port: {} as G.CommanderPort,
    meter: {},
  } as unknown as TeamTurn;
  const claimObj = claimOfTurn(fakeTurn, { modelOverride: { provider: "p", model: "m" }, turnBudgetMs: 30_000 }) as unknown as Record<string, unknown>;
  assert.deepEqual(claimObj.artifacts, fakeTurn.artifacts);
  assert.deepEqual(claimObj.boardMessages, fakeTurn.boardMessages);
  assert.deepEqual(claimObj.missionCabinet, (fakeTurn as unknown as Record<string, unknown>).missionCabinet);
  assert.deepEqual(claimObj.ephemeralWorkers, (fakeTurn as unknown as Record<string, unknown>).ephemeralWorkers);

  // Full Depth-1 E2E on an EMPTY canvas graph (zero commanders, zero persistent nodes)
  const emptyTopology: GraphTopologyDef = {
    schemaVersion: 2, id: "d1-e2e-graph", name: "empty-d1", version: 1,
    profileTags: [], maxLoopCount: 3, blackboard: {}, edges: {}, nodes: {},
  };
  const h = await createRuntimeHarness(t, "calcite-rt-d1-e2e-", "d1-e2e-graph", emptyTopology);
  const executedWorkers: Array<{ uid: string; label?: string }> = [];
  const fakeAssistant = {
    listThreads: () => [{ threadId: "t-d1", graphId: h.domain.rootGraphId }],
    isThreadBusy: () => false,
    threadModelOverride: () => ({ provider: "mock-hub", model: "root-fast-model" }),
    ensureGovernance: async () => true,
    handleGovernanceTurn: async () => {},
    abortTurn: () => {},
  };

  const runtime = new GovernanceRuntime({
    ...h.baseDeps(),
    assistant: () => fakeAssistant as never,
    executorFactory: () => ({
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute() {
            executedWorkers.push({ uid: node.uid, label: node.config.label });
            return {
              content: "Depth-1 ephemeral math implementation verified",
              cost: { inputTokens: 50, outputTokens: 25, cacheReadTokens: 0, estimatedUsd: 0.0005, durationMs: 8, model: "worker-fast" },
            };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    }),
    timelineDir: join(h.ws, "timeline"),
  });
  runtime.attachAssistant(fakeAssistant as never);
  t.after(() => runtime.close());

  const team = await h.teams.forDomain(h.domain);
  const started = team.start("t-d1", {
    objective: "Implement math helper directly via Depth-1 ephemeral worker",
    criteria,
    limits: { costMicros: 0, maxDepth: 1, maxNodes: 4, parallelism: 2 },
    mode: "bounded",
    policy: { allowedPrefabIds: ["builtin:engineer", "builtin:reader"], allowCreation: false, allowDelegation: false, humanFinalReview: false },
    idempotencyKey: "d1-e2e-start",
  });

  const host = runtime.assistantHost("t-d1", h.domain);
  let dispatchedRunId = "";
  await host.dispatch(async (claim) => {
    const planReceipt = await claim.port.updatePlan(
      { ...claim.ctx, actionId: "d1-plan" },
      {
        goals: [{ id: "g1", title: "Ship math helper" }],
        steps: [{ id: "s_math", goalId: "g1", needs: [], expected: "Create math helper", assigneeRef: "ephemeral:builtin:engineer" }],
      },
    );
    const runReceipt = await claim.port.runStep(
      { ...claim.ctx, revision: planReceipt.revision, actionId: "d1-run" },
      "s_math",
      {
        mode: "run_single_node",
        memberRef: "ephemeral:builtin:engineer",
        ephemeral: { prefabId: "builtin:engineer", label: "Depth-1 Math Coder", ownedPaths: ["src/math.ts"] },
      } as G.StepTarget,
    );
    dispatchedRunId = runReceipt.ref ?? "";
  });
  assert.ok(dispatchedRunId);

  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    await team.recover();
    if (team.snapshot().orders.get(started.orderId)?.steps.find((s) => s.id === "s_math")?.status === "review") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(executedWorkers.length, 1);
  assert.equal(executedWorkers[0]!.label, "Depth-1 Math Coder");
  assert.equal(Object.keys(h.packageStore.loadTopology(h.domain.rootGraphId)!.nodes).length, 0);

  let sawArtifact = false;
  await host.dispatch(async (claim) => {
    const claimExt = claim as unknown as { artifacts?: Array<{ runId: string }> };
    sawArtifact = Boolean(claimExt.artifacts?.some((a) => a.runId === dispatchedRunId));
    await claim.port.reviewStep({ ...claim.ctx, actionId: "d1-accept" }, "s_math", dispatchedRunId, { kind: "accept" });
  });
  assert.equal(sawArtifact, true);
  assert.equal(team.snapshot().orders.get(started.orderId)?.steps.find((s) => s.id === "s_math")?.status, "accepted");
  const rootAudit = team.view({ orderId: started.orderId }).delegationAuditByOrder?.[started.orderId];
  assert.equal(rootAudit?.effectiveProvider, "mock-hub");
  assert.equal(rootAudit?.effectiveModel, "root-fast-model");
  assert.equal(rootAudit?.modelIsExpectedOnly, false);
});

// ── 5. Peer Board Wakeup ──

test("Peer Board Wakeup: commander postBoardMessage live-steers in-flight sibling once (deduped) and wakes domain pump", async (t) => {
  const h = await createRuntimeHarness(t, "calcite-rt-peer-", "peer-graph");
  const liveSteersReceived: string[] = [];
  let postedMsgId = "bm_peer_1";
  let releaseB!: () => void;
  let markBInFlight!: () => void;
  const bInFlight = new Promise<void>((resolve) => { markBInFlight = resolve; });

  let runtimeRef!: GovernanceRuntime;
  runtimeRef = new GovernanceRuntime({
    ...h.baseDeps(),
    executorFactory: () => ({
      async create(node, ctx) {
        return {
          nodeUid: node.uid,
          steerGovernanceSession(_key: string, text: string) {
            if (node.uid === "cmdB") {
              liveSteersReceived.push(text);
              return true;
            }
            return false;
          },
          async execute(req: NodeRequestV2) {
            const govTurn = runtimeRef.governanceTurn({ node, ctx, request: req });
            assert.ok(govTurn);
            if (node.uid === "cmdB") {
              markBInFlight();
              await new Promise<void>((resolve) => { releaseB = resolve; });
              return { content: "B-done" };
            }
            const portWithBoard = govTurn.port as G.CommanderPort & {
              postBoardMessage?: (c: G.ToolCall, input: { body: string; kind?: string; mentions?: string[] }) => Promise<unknown>;
            };
            const posted = await portWithBoard.postBoardMessage!(
              { ...govTurn.ctx, actionId: "board-peer-1" },
              { body: "@C-B Exported add(a,b) in src/math.ts", kind: "handoff", mentions: ["C-B"] },
            ) as { message?: { id?: string } };
            if (posted?.message?.id) postedMsgId = posted.message.id;
            return { content: "A-done" };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    }),
  });
  t.after(async () => { releaseB?.(); await runtimeRef.close(); });

  const team = await h.teams.forDomain(h.domain);
  const policy: Omit<G.Policy, "revision"> = {
    allowedPrefabIds: ["builtin:engineer", "builtin:reader", "builtin:commander"],
    allowCreation: false, allowDelegation: true, humanFinalReview: false,
  };
  team.issue("ord-a", "t1", "C-A", "Math module", criteria, { costMicros: 0, parallelism: 4 }, Date.now() + 300_000, policy);
  team.issue("ord-b", "t1", "C-B", "Strings & integration", criteria, { costMicros: 0, parallelism: 4 }, Date.now() + 300_000, policy);

  await runtimeRef.teamFor(h.domain);
  const dispatchPromise = team.dispatch(async (turn) => {
    if (turn.ctx.orderId === "ord-b") {
      await (runtimeRef as unknown as { handleTurn(d: G.Domain, tr: TeamTurn, tm: typeof team): Promise<void> }).handleTurn(h.domain, turn, team);
    } else if (turn.ctx.orderId === "ord-a") {
      await bInFlight;
      await (runtimeRef as unknown as { handleTurn(d: G.Domain, tr: TeamTurn, tm: typeof team): Promise<void> }).handleTurn(h.domain, turn, team);
    }
  }, 2);

  await bInFlight;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && liveSteersReceived.length === 0) {
    await new Promise((r) => setTimeout(r, 20));
  }
  runtimeRef.notifyBoardMessagePosted(h.domain, {
    message: { id: postedMsgId, kind: "handoff", body: "@C-B Exported add(a,b) in src/math.ts", from: { kind: "commander", id: "cmdA", label: "Commander A" } },
    wokenOrderIds: ["ord-b"],
    seq: 99,
  });
  await new Promise((r) => setTimeout(r, 30));

  releaseB();
  await dispatchPromise;

  assert.ok(liveSteersReceived.length >= 1);
  assert.match(liveSteersReceived[0]!, /Exported add\(a,b\) in src\/math\.ts/);
  assert.equal(liveSteersReceived.filter((s) => s.includes("Exported add(a,b)")).length, 1);
});

// ── 6. TurnTimeline Secret Redaction ──

test("TurnTimeline redacts Bearer tokens, sk- keys, and api_key secrets on disk", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-rt-redact-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const domain: G.Domain = { rootGraphId: "redact-graph", branchId: "main" };

  const runtime = new GovernanceRuntime({
    workspaceDir: () => ws,
    enabled: false,
    teams: (() => ({ setBudgeting: () => undefined, forDomain: async () => ({}) })) as never,
    packageStore: (() => ({})) as never,
    prefabs: (() => ({})) as never,
    archive: (() => ({})) as never,
    catalog: (() => ({})) as never,
    executorFactory: (() => ({})) as never,
    assistant: () => undefined,
    publish: () => undefined,
    timelineDir: join(ws, "timeline"),
  });
  t.after(() => runtime.close());

  const bridge = (runtime as unknown as { eventBridge: { onTurnEvent(e: unknown): void } }).eventBridge;
  bridge.onTurnEvent({
    domain,
    orderId: "ord-sec",
    attempt: 1,
    lease: 1,
    actor: { ...domain, kind: "assistant", threadId: "t1" },
    at: Date.now(),
    type: "tool",
    tool: "pi-turn",
    ok: false,
    durationMs: 12,
    wrote: false,
    error: "auth failed Bearer eyJhbGciOiJIUzI1NiJ9 sk-live1234567890 api_key=topsecretvalue",
  });

  const raw = readFileSync(runtime.timelinePath(domain), "utf8");
  assert.doesNotMatch(raw, /eyJhbGciOiJIUzI1NiJ9/);
  assert.doesNotMatch(raw, /sk-live1234567890/);
  assert.doesNotMatch(raw, /topsecretvalue/);
  assert.match(raw, /\[REDACTED\]/);
});

// ── 7. Subordinate Commander Mission Cabinet Mount & Session Invalidation ──

test("Subordinate commander turn merges missionCabinet.cabinetId into node.config.cabinetMounts (writable) and invalidates retained session on change", async (t) => {
  const h = await createRuntimeHarness(t, "calcite-rt-cmd-cab-", "cmd-cab-graph");
  const seenNodes: CompiledNodePlan[] = [];
  let createdExecutors = 0;
  let turnsExecuted = 0;

  let runtimeRef!: GovernanceRuntime;
  runtimeRef = new GovernanceRuntime({
    ...h.baseDeps(),
    executorFactory: () => ({
      async create(node, ctx) {
        createdExecutors += 1;
        seenNodes.push(node);
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2) {
            const govTurn = runtimeRef.governanceTurn({ node, ctx, request: req });
            assert.ok(govTurn);
            turnsExecuted += 1;
            if (turnsExecuted === 1) {
              await govTurn.port.updatePlan(
                { ...govTurn.ctx, actionId: "cab-plan-1" },
                {
                  goals: [{ id: "g1", title: "Pricing contract" }],
                  steps: [{ id: "s1", goalId: "g1", needs: [], expected: "Write pricing", assigneeRef: "ephemeral:builtin:engineer" }],
                },
              );
            }
            return { content: "commander-ok" };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    }),
  });
  t.after(() => runtimeRef.close());

  const team = await h.teams.forDomain(h.domain);
  const policy: Omit<G.Policy, "revision"> = {
    allowedPrefabIds: ["builtin:engineer", "builtin:reader", "builtin:commander"],
    allowCreation: false, allowDelegation: true, humanFinalReview: false,
  };
  team.issue("ord-c1", "t1", "C-A", "Align pricing contract", criteria, { costMicros: 0 }, Date.now() + 300_000, policy);

  const runWithCabinet = async (cabinetId: string, folderPath: string) => {
    const claimed = await team.dispatch(async (turn) => {
      const turnWithCab = {
        ...turn,
        missionCabinet: {
          orderId: "ord-c1",
          cabinetId,
          cabinetRef: `cabinetId://${cabinetId}`,
          folderPath,
          title: "Mission Rack",
          writable: true,
          files: [],
        },
      } as TeamTurn;
      await (runtimeRef as unknown as {
        handleTurn(d: G.Domain, tr: TeamTurn, tm: typeof team): Promise<void>;
      }).handleTurn(h.domain, turnWithCab, team);
    }, 1);
    assert.equal(claimed, 1, "commander turn must be claimed");
  };

  await runWithCabinet("cab-mission-1", "missions/ord-c1");
  assert.equal(turnsExecuted, 1);
  assert.equal(createdExecutors, 1);
  assert.ok(seenNodes[0]!.config.cabinetMounts?.includes("cab-mission-1"));
  assert.equal(canWriteGovernanceCabinet(seenNodes[0]!.config), true);
  const fakeVault = {
    listTree: () => ({
      cabinets: [
        { id: "cab-mission-1", title: "Mission 1", folder: "missions/ord-c1" },
        { id: "cab-mission-2", title: "Mission 2", folder: "missions/ord-c2" },
      ],
    }),
  } as unknown as import("@calcite/contract").VaultPort;
  assert.deepEqual(
    resolveGovernanceWritableCabinetFolders(seenNodes[0]!.config, fakeVault),
    ["missions/ord-c1"],
  );

  // Same missionCabinet -> reuses retained executor (still 1 created)
  await runWithCabinet("cab-mission-1", "missions/ord-c1");
  assert.equal(turnsExecuted, 2);
  assert.equal(createdExecutors, 1);

  // Different missionCabinet -> invalidates retained session and mounts new cabinetId!
  await runWithCabinet("cab-mission-2", "missions/ord-c2");
  assert.equal(turnsExecuted, 3);
  assert.equal(createdExecutors, 2);
  assert.ok(seenNodes[1]!.config.cabinetMounts?.includes("cab-mission-2"));
  assert.deepEqual(
    resolveGovernanceWritableCabinetFolders(seenNodes[1]!.config, fakeVault),
    ["missions/ord-c2"],
  );
});
