/**
 * Unit & integration tests for `@host-core` 4 upgraded capabilities:
 * 1. Auto Mission Knowledge Rack (`mission-vault.ts`, auto-provision, auto-constraints, RPC read/update)
 * 2. Peer Commander `postBoardMessage` (`@sibling`, `@all`, `@parent`) + Ephemeral Worker Host Support
 * 3. Multi-Root Concurrency (`allowConcurrent: true` + legacy single-root protection + cap 4)
 * 4. Root Audit Provenance, `governance.worktree_land_order` + `orderWorktreeSummary`, and Cost Metering / `maxCostMicros`
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Governance as G, GraphTopologyDef } from "@calcite/contract";
import { GraphPackageStore } from "@calcite/graph";
import { RPC_V2_METHODS } from "@calcite/rpc";
import { createCalciteDaemon } from "../bootstrap.ts";
import { GovernanceWorktreePool } from "./worktree-pool.ts";
import type { EphemeralStepExecutionInput, HostCommanderPort } from "./host/index.ts";

const TOKEN = "host-upgrade-test-token";
const criteria: G.Order["criteria"] = [{ id: "c1", text: "Deliver tested module" }];
const basePolicy: Omit<G.Policy, "revision"> = {
  allowedPrefabIds: ["builtin:commander", "builtin:engineer", "builtin:reader"],
  allowCreation: true,
  allowDelegation: true,
  humanFinalReview: false,
};

function makeDualCommanderGraph(graphId: string): GraphTopologyDef {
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

function initGitRepo(dir: string): void {
  const run = (args: string[]) =>
    execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  run(["init"]);
  run(["config", "user.email", "test@calcite.local"]);
  run(["config", "user.name", "Calcite Test"]);
  writeFileSync(join(dir, "README.md"), "# Test Repo\n", "utf8");
  run(["add", "README.md"]);
  run(["commit", "-m", "initial"]);
}

async function rpc(baseUrl: string, method: string, params: Record<string, unknown> = {}) {
  const res = await fetch(`${baseUrl}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: Record<string, unknown>; error?: { code?: number; message?: string; data?: Record<string, unknown> } };
  return { status: res.status, body };
}

test("1. Mission Knowledge Rack: auto-provision on start/issue, auto-append constraints on @all/steer/amend, and RPC read/update", { timeout: 25_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-host-upg-vault-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-host-upg-vault-agent-"));
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const domain: G.Domain = { rootGraphId: "mission-vault-graph", branchId: "main" };
  new GraphPackageStore(ws).commitVersion(makeDualCommanderGraph(domain.rootGraphId), { timestamp: 1 });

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

  // RPC_V2_METHODS discovery invariant remains exact 253
  assert.equal(RPC_V2_METHODS.length, 253);

  const threadRes = await rpc(base, "assistant.create_thread", { graphId: domain.rootGraphId, title: "vault-test" });
  assert.equal(threadRes.status, 200);
  const threadId = String(threadRes.body.result!.threadId);

  const started = await rpc(base, "governance.start", {
    ...domain,
    threadId,
    objective: "Build modular math & strings library",
    criteria,
    mode: "bounded",
    policy: basePolicy,
    idempotencyKey: "start-vault-1",
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const orderId = String(started.body.result!.orderId);

  // governance.view projects missionCabinet with starter docs brief.md, contracts.md, constraints.md
  const view1 = await rpc(base, "governance.view", { ...domain, orderId });
  assert.equal(view1.status, 200);
  const cabinet = view1.body.result!.missionCabinet as {
    orderId: string;
    cabinetRef: string;
    folderPath: string;
    writable: boolean;
    files: Array<{ name: string; path: string; revision: number }>;
  };
  assert.ok(cabinet, "governance.view must project missionCabinet");
  assert.equal(cabinet.orderId, orderId);
  assert.equal(cabinet.folderPath, `missions/${orderId}`);
  assert.ok(cabinet.cabinetRef.startsWith("cabinetId://"));
  assert.equal(cabinet.writable, true);
  assert.deepEqual(
    cabinet.files.map((f) => f.name),
    ["brief.md", "contracts.md", "constraints.md"],
  );

  // Turn brief auto-mounts mission cabinet writable=true for root assistant
  const team = await daemon.teams.forDomain(domain);
  let turnSawCabinet = false;
  let turnCabinetWritable = false;
  await team.dispatch(async (turn) => {
    turnSawCabinet = Boolean(turn.missionCabinet && turn.mountedCabinets?.some((c) => c.folder === `missions/${orderId}`));
    turnCabinetWritable = Boolean(turn.mountedCabinets?.find((c) => c.folder === `missions/${orderId}`)?.writable);
    await turn.port.updatePlan({ ...turn.ctx, actionId: "plan-vault-1" }, {
      goals: [{ id: "g1", title: "Deliver" }],
      steps: [],
    });
  }, 1);
  assert.equal(turnSawCabinet, true, "turn must auto-mount missionCabinet");
  assert.equal(turnCabinetWritable, true, "root assistant must have writable missionCabinet");

  // Posting @all board message auto-appends timestamped entry to constraints.md
  const steerPost = await rpc(base, "governance.board_post", {
    ...domain,
    orderId,
    kind: "steer",
    body: "@all Use strict TypeScript with zero runtime dependencies.",
  });
  assert.equal(steerPost.status, 200, JSON.stringify(steerPost.body));

  // amendOrder and amendRoot also append to constraints.md
  const amendRes = await rpc(base, "governance.amend_order", {
    ...domain,
    orderId,
    note: "Export named functions only (no default exports).",
  });
  assert.equal(amendRes.status, 200, JSON.stringify(amendRes.body));

  const latestRev = team.snapshot().orders.get(orderId)!.order.revision;
  team.amendRoot(threadId, {
    orderId,
    expectedRevision: latestRev,
    requirement: "Include JSDoc on every exported symbol.",
    criteria: [{ id: "c2", text: "All exports documented" }],
    idempotencyKey: "revise-root-vault-1",
  });

  // Read constraints.md via governance.mission_vault_read
  const readConstraints = await rpc(base, "governance.mission_vault_read", {
    ...domain,
    orderId,
    file: "constraints.md",
  });
  assert.equal(readConstraints.status, 200, JSON.stringify(readConstraints.body));
  const constraintsFile = readConstraints.body.result!.file as { content: string; revision: number; path: string };
  assert.match(constraintsFile.content, /Use strict TypeScript with zero runtime dependencies/);
  assert.match(constraintsFile.content, /Export named functions only/);
  assert.match(constraintsFile.content, /Include JSDoc on every exported symbol/);
  assert.match(constraintsFile.content, /c2: All exports documented/);

  // Update contracts.md via governance.mission_vault_update (replace + optimistic revision conflict + append)
  const readContracts = await rpc(base, "governance.mission_vault_read", {
    ...domain,
    orderId,
    file: "contracts.md",
  });
  assert.equal(readContracts.status, 200);
  const contractsRev = (readContracts.body.result!.file as { revision: number }).revision;

  const updateContracts = await rpc(base, "governance.mission_vault_update", {
    ...domain,
    orderId,
    file: "contracts.md",
    mode: "replace",
    expectedRevision: contractsRev,
    content: "# Shared Contracts\n\n- `add(a: number, b: number): number`\n",
  });
  assert.equal(updateContracts.status, 200, JSON.stringify(updateContracts.body));
  const updatedRev = (updateContracts.body.result!.file as { revision: number }).revision;
  assert.ok(updatedRev > contractsRev);

  // Stale expectedRevision returns 409 VERSION_CONFLICT
  const staleUpdate = await rpc(base, "governance.mission_vault_update", {
    ...domain,
    orderId,
    file: "contracts.md",
    mode: "replace",
    expectedRevision: contractsRev,
    content: "stale overwrite",
  });
  assert.equal(staleUpdate.status, 409);

  // Append mode on constraints.md
  const appendConstraint = await rpc(base, "governance.mission_vault_update", {
    ...domain,
    orderId,
    file: "constraints.md",
    mode: "append",
    appendText: "All tests must finish under 2 seconds.",
  });
  assert.equal(appendConstraint.status, 200);
  assert.match(
    String((appendConstraint.body.result!.file as { content: string }).content),
    /All tests must finish under 2 seconds/,
  );

  // Security guards: path escape -> 422, forged actor -> 403, missing order -> 404
  assert.equal(
    (await rpc(base, "governance.mission_vault_read", { ...domain, orderId, file: "../other/secret.md" })).status,
    422,
  );
  assert.equal(
    (await rpc(base, "governance.mission_vault_update", { ...domain, orderId, file: "contracts.md", content: "x", actor: "spoof" })).status,
    403,
  );
  assert.equal(
    (await rpc(base, "governance.mission_vault_read", { ...domain, orderId: "no-such-order" })).status,
    404,
  );
});

test("2. Peer Commander postBoardMessage (@sibling / @parent / @all) wakes siblings without mutating sibling scope", { timeout: 25_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-host-upg-peer-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-host-upg-peer-agent-"));
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const domain: G.Domain = { rootGraphId: "peer-board-graph", branchId: "main" };
  new GraphPackageStore(ws).commitVersion(makeDualCommanderGraph(domain.rootGraphId), { timestamp: 1 });

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    modelService: null,
    governancePump: false,
  });
  t.after(() => daemon.close());

  const team = await daemon.teams.forDomain(domain);
  const root = team.start("th-peer", {
    objective: "Coordinate two sibling commanders",
    criteria,
    mode: "bounded",
    policy: basePolicy,
    idempotencyKey: "peer-root-1",
  });

  // Root delegates to C-A and C-B
  let childAId = "";
  let childBId = "";
  await team.dispatch(async ({ ctx, port, members }) => {
    const refA = members.find((m) => m.commanderId === "C-A")!.memberRef;
    const refB = members.find((m) => m.commanderId === "C-B")!.memberRef;
    const rPlan = await port.updatePlan({ ...ctx, actionId: "p-root" }, {
      goals: [{ id: "g1", title: "Split work" }],
      steps: [
        { id: "sA", goalId: "g1", needs: [], expected: "Module A", assigneeRef: refA },
        { id: "sB", goalId: "g1", needs: [], expected: "Module B", assigneeRef: refB },
      ],
    });
    const ctx2 = { ...ctx, revision: rPlan.revision };
    const rA = await port.issueOrder({ ...ctx2, actionId: "issue-a" }, "sA", "Build A", criteria, {
      costMicros: 0, maxNodes: 8, maxDepth: 2, parallelism: 2, maxAttempts: 3, maxIdleTurns: 4,
    });
    childAId = rA.ref!;
    const rB = await port.issueOrder({ ...ctx, revision: rA.revision, actionId: "issue-b" }, "sB", "Build B", criteria, {
      costMicros: 0, maxNodes: 8, maxDepth: 2, parallelism: 2, maxAttempts: 3, maxIdleTurns: 4,
    });
    childBId = rB.ref!;
  }, 1);
  assert.ok(childAId && childBId);

  // Let C-A and C-B initialize plans; C-A posts peer board message to @C-B and @parent
  const wokenByPeer: string[] = [];
  let revBeforePost = 0;
  let revAfterPost = 0;
  await team.dispatch(async (turn) => {
    const port = turn.port as HostCommanderPort;
    if (turn.ctx.orderId === childAId) {
      const r = await port.updatePlan({ ...turn.ctx, actionId: "plan-a" }, {
        goals: [{ id: "ga", title: "A" }],
        steps: [],
      });
      revBeforePost = r.revision;
      const posted = await port.postBoardMessage(
        { ...turn.ctx, revision: r.revision, actionId: "peer-post-1" },
        { body: "@C-B schema v1 ready; @parent please note.", kind: "handoff" },
      );
      revAfterPost = team.snapshot().orders.get(childAId)!.order.revision;
      wokenByPeer.push(...posted.wokenOrderIds);
      assert.equal(posted.message.from.kind, "commander");
      assert.equal(posted.message.from.id, "cmdA");
    } else if (turn.ctx.orderId === childBId) {
      await port.updatePlan({ ...turn.ctx, actionId: "plan-b" }, {
        goals: [{ id: "gb", title: "B" }],
        steps: [],
      });
    }
  }, 4);

  assert.equal(revAfterPost, revBeforePost, "postBoardMessage must not bump order revision");
  assert.ok(wokenByPeer.includes(childBId), "peer @C-B must be woken");
  assert.ok(wokenByPeer.includes(root.orderId), "@parent must wake root order");

  // Sibling C-B receives the board wake envelope and can reply via postBoardMessage alone (no false unconsumed-inbox error!)
  let siblingReceivedBoardWake = false;
  await team.dispatch(async (turn) => {
    const port = turn.port as HostCommanderPort;
    if (turn.ctx.orderId === childBId && turn.messages.some((m) => "text" in m.payload && m.payload.text.includes("schema v1 ready"))) {
      siblingReceivedBoardWake = true;
      await port.postBoardMessage(
        { ...turn.ctx, actionId: "peer-reply-b" },
        { body: "@C-A acknowledged schema v1.", kind: "update" },
      );
    }
  }, 4);
  assert.equal(siblingReceivedBoardWake, true, "sibling C-B must receive peer board wake message");
});

test("3. Ephemeral Worker Host Support: Depth-1 parallel dispatch + reviewStep + final report with ZERO canvas mutation + auto-retire", { timeout: 25_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-host-upg-eph-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-host-upg-eph-agent-"));
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const domain: G.Domain = { rootGraphId: "eph-graph", branchId: "main" };
  const pkgStore = new GraphPackageStore(ws);
  pkgStore.commitVersion(makeDualCommanderGraph(domain.rootGraphId), { timestamp: 1 });
  const topoBefore = structuredClone(pkgStore.loadTopology(domain.rootGraphId)!);
  const revBefore = structuredClone(pkgStore.getRevisionInfo(domain.rootGraphId)!);

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    modelService: null,
    governancePump: false,
  });
  t.after(() => daemon.close());

  const capturedInputs: EphemeralStepExecutionInput[] = [];
  daemon.teams.setEphemeralExecutor(async (input) => {
    capturedInputs.push(input);
    return {
      status: "completed",
      runId: input.runId,
      output: { content: `Completed ${input.stepId} by ${input.spec.label} (owned: ${(input.spec.ownedPaths ?? []).join(",")})` },
      cost: { inputTokens: 120, outputTokens: 80, estimatedUsd: 0.002, durationMs: 12, model: "mock-fast-coder" },
    };
  });

  const team = await daemon.teams.forDomain(domain);
  const started = team.start("th-eph", {
    objective: "Parallel ephemeral math & strings build",
    criteria,
    limits: { maxNodes: 3, parallelism: 2 },
    mode: "bounded",
    policy: basePolicy,
    idempotencyKey: "eph-root-1",
  });

  // Add a live constraint so we verify ephemeral workers receive it read-only
  team.postBoardMessage({
    rootGraphId: domain.rootGraphId,
    branchId: domain.branchId,
    orderId: started.orderId,
    kind: "steer",
    body: "@all Never use eval().",
    from: { kind: "user", id: "u1", label: "用户" },
  });

  // Turn 1: Root assistant plans 2 parallel ephemeral steps + 1 dependent step and dispatches both parallel steps in one turn
  let mathRunId = "";
  let stringsRunId = "";
  await team.dispatch(async (turn) => {
    const port = turn.port as HostCommanderPort;
    // Policy fail-closed check: disallowed/commander prefab must fail
    await assert.rejects(
      () => port.spawnEphemeralWorker(
        { ...turn.ctx, actionId: "bad-spawn" },
        { prefabId: "builtin:commander", label: "Illegal Commander" },
      ),
      /管理|指挥官/,
    );

    const planReceipt = await port.updatePlan({ ...turn.ctx, actionId: "plan-eph" }, {
      goals: [{ id: "g1", title: "Parallel build + test" }],
      steps: [
        { id: "s_math", goalId: "g1", needs: [], expected: "Implement src/math.ts", assigneeRef: "ephemeral:builtin:engineer" },
        { id: "s_strings", goalId: "g1", needs: [], expected: "Implement src/strings.ts", assigneeRef: "ephemeral:builtin:engineer" },
        { id: "s_tests", goalId: "g1", needs: ["s_math", "s_strings"], expected: "Run test suite", assigneeRef: "ephemeral:builtin:engineer" },
      ],
    });
    const rMath = await port.runStep(
      { ...turn.ctx, revision: planReceipt.revision, actionId: "run-math" },
      "s_math",
      { mode: "run_single_node", ephemeral: { prefabId: "builtin:engineer", label: "Math Coder", ownedPaths: ["src/math.ts"] } },
    );
    mathRunId = rMath.ref!;
    const rStrings = await port.runStep(
      { ...turn.ctx, revision: rMath.revision, actionId: "run-strings" },
      "s_strings",
      { mode: "run_single_node", ephemeral: { prefabId: "builtin:engineer", label: "Strings Coder", ownedPaths: ["src/strings.ts"] } },
    );
    stringsRunId = rStrings.ref!;
  }, 1);

  // Trigger reconcile & await ephemeral execution completion
  await team.dispatch(async () => {}, 1);
  await team.recover();

  assert.equal(capturedInputs.length, 2);
  assert.ok(capturedInputs.every((inp) => inp.missionCabinet?.writable === false), "workers get read-only missionCabinet");
  assert.ok(capturedInputs.every((inp) => inp.goal.includes("Never use eval()")), "workers receive live constraints.md");
  assert.equal(team.view({ orderId: started.orderId }).ephemeralWorkers?.length, 2);

  // Canvas topology & revision MUST remain 100% untouched!
  assert.deepEqual(pkgStore.loadTopology(domain.rootGraphId), topoBefore);
  assert.deepEqual(pkgStore.getRevisionInfo(domain.rootGraphId), revBefore);

  // Turn 2: Accept s_math & s_strings, then dispatch s_tests (3rd ephemeral worker — hits maxNodes=3 exactly!)
  let testsRunId = "";
  await team.dispatch(async (turn) => {
    const port = turn.port as HostCommanderPort;
    const r1 = await port.reviewStep({ ...turn.ctx, actionId: "acc-math" }, "s_math", mathRunId, { kind: "accept" });
    const r2 = await port.reviewStep({ ...turn.ctx, revision: r1.revision, actionId: "acc-str" }, "s_strings", stringsRunId, { kind: "accept" });
    const r3 = await port.runStep(
      { ...turn.ctx, revision: r2.revision, actionId: "run-tests" },
      "s_tests",
      { mode: "run_single_node", ephemeral: { prefabId: "builtin:engineer", label: "Test Runner", ownedPaths: ["tests/"] } },
    );
    testsRunId = r3.ref!;
    // 4th ephemeral worker exceeds order.limits.maxNodes (= 3)!
    await assert.rejects(
      () => port.spawnEphemeralWorker(
        { ...turn.ctx, revision: r3.revision, actionId: "over-cap" },
        { prefabId: "builtin:reader", label: "Over Cap" },
      ),
      /上限 3/,
    );
  }, 1);

  await team.dispatch(async () => {}, 1);
  await team.recover();

  // Turn 3: Accept s_tests and submit final report with real ephemeral runId proof!
  await team.dispatch(async (turn) => {
    const port = turn.port as HostCommanderPort;
    const rAcc = await port.reviewStep({ ...turn.ctx, actionId: "acc-tests" }, "s_tests", testsRunId, { kind: "accept" });
    await port.report({ ...turn.ctx, revision: rAcc.revision, actionId: "rep-final" }, {
      final: true,
      summary: "All 3 ephemeral steps passed.",
      proofs: [{ criterionId: "c1", ref: testsRunId }],
    });
  }, 1);

  const rootOrder = team.snapshot().orders.get(started.orderId)!.order;
  assert.equal(rootOrder.status, "awaiting_review");
  assert.equal(team.view({ orderId: started.orderId }).ephemeralWorkers?.length, 3);

  // User signs root order -> terminal status auto-retires all 3 ephemeral workers!
  const report = team.snapshot().reports.get(rootOrder.activeReportId!)!;
  team.userReview("user-1", {
    orderId: started.orderId,
    expectedRevision: rootOrder.revision,
    idempotencyKey: "sign-eph-root",
    target: {
      orderId: started.orderId,
      attempt: rootOrder.attempt,
      reportId: report.id,
      reportSeq: report.seq,
      expectedRevision: rootOrder.revision,
    },
    decision: { kind: "accept", reason: "Verified" },
  });
  assert.equal(team.view({ orderId: started.orderId }).ephemeralWorkers?.length, 0, "ephemeral workers must auto-retire on accepted");
  assert.deepEqual(pkgStore.loadTopology(domain.rootGraphId), topoBefore, "permanent canvas still untouched");
});

test("4. Multi-Root Concurrency, Root Provenance, Worktree Land Order RPC, and Cost Metering Circuit Breaker", { timeout: 60_000 }, async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "calcite-host-upg-m4-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-host-upg-m4-agent-"));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });
  initGitRepo(repo);

  const domain: G.Domain = { rootGraphId: "multi-root-graph", branchId: "main" };
  new GraphPackageStore(repo).commitVersion(makeDualCommanderGraph(domain.rootGraphId), { timestamp: 1 });

  const daemon = await createCalciteDaemon({
    workspaceDir: repo,
    agentDir,
    port: 0,
    token: TOKEN,
    modelService: null,
    governancePump: false,
  });
  t.after(() => daemon.close());
  const base = `http://127.0.0.1:${daemon.address.port}`;

  const threadRes = await rpc(base, "assistant.create_thread", { graphId: domain.rootGraphId, title: "multi-root" });
  const threadId = String(threadRes.body.result!.threadId);

  // 4A. Multi-root concurrency: omitted allowConcurrent still rejects 2nd root; allowConcurrent: true allows up to 4
  const r1 = await rpc(base, "governance.start", {
    ...domain, threadId, objective: "Root 1", criteria, mode: "bounded", policy: basePolicy, idempotencyKey: "mr-1",
  });
  assert.equal(r1.status, 200);
  const root1Id = String(r1.body.result!.orderId);

  const blockedDup = await rpc(base, "governance.start", {
    ...domain, threadId, objective: "Root 2 blocked", criteria, mode: "bounded", policy: basePolicy, idempotencyKey: "mr-2-blocked",
  });
  assert.equal(blockedDup.status, 422, "omitting allowConcurrent must preserve single-root block");
  assert.match(String(blockedDup.body.error?.message ?? ""), /已有活跃根任务/);

  const rootIds = [root1Id];
  for (let i = 2; i <= 4; i++) {
    const res = await rpc(base, "governance.start", {
      ...domain,
      threadId,
      objective: `Root ${i}`,
      criteria,
      mode: "bounded",
      policy: basePolicy,
      idempotencyKey: `mr-${i}`,
      allowConcurrent: true,
    });
    assert.equal(res.status, 200, `concurrent root #${i} must succeed: ${JSON.stringify(res.body)}`);
    rootIds.push(String(res.body.result!.orderId));
  }
  assert.equal(rootIds.length, 4);

  // 5th concurrent root hits safe cap 4
  const overCap = await rpc(base, "governance.start", {
    ...domain,
    threadId,
    objective: "Root 5 over cap",
    criteria,
    mode: "bounded",
    policy: basePolicy,
    idempotencyKey: "mr-5",
    allowConcurrent: true,
  });
  assert.equal(overCap.status, 422);
  assert.match(String(overCap.body.error?.message ?? ""), /上限 4/);

  // 4B. Root Assistant Model Provenance in delegationAuditByOrder
  daemon.teams.setBudgeting({
    orderModelProvenance: (order) =>
      order.id === root1Id
        ? { effectiveProvider: "anthropic", effectiveModel: "claude-sonnet-4", modelSource: "explicit", modelIsExpectedOnly: false }
        : undefined,
  });
  const viewProv = await rpc(base, "governance.view", { ...domain, orderId: root1Id });
  assert.equal(viewProv.status, 200);
  const audit = (viewProv.body.result!.delegationAuditByOrder as Record<string, { effectiveProvider: string | null; effectiveModel: string | null; modelIsExpectedOnly: boolean }>)[root1Id]!;
  assert.equal(audit.effectiveProvider, "anthropic");
  assert.equal(audit.effectiveModel, "claude-sonnet-4");
  assert.equal(audit.modelIsExpectedOnly, false);

  // 4C. Worktree orderWorktreeSummary in view() + governance.worktree_land_order one-click landing
  const pool = new GovernanceWorktreePool(repo);
  daemon.teams.setWorktreePool(pool);
  t.after(async () => { await pool.disposeAll(); });

  const leaseA = await pool.allocate({ runId: "run-ord-a", orderId: root1Id, stepId: "s_math", attempt: 1 });
  const leaseB = await pool.allocate({ runId: "run-ord-b", orderId: root1Id, stepId: "s_strings", attempt: 1 });
  assert.ok(leaseA && leaseB);
  writeFileSync(join(leaseA.worktreePath, "math.ts"), "export const add = (a: number, b: number) => a + b;\n", "utf8");
  writeFileSync(join(leaseB.worktreePath, "strings.ts"), "export const shout = (s: string) => s.toUpperCase();\n", "utf8");
  await pool.collectOrderDiffSummary([root1Id]);

  const viewWt = await rpc(base, "governance.view", { ...domain, orderId: root1Id });
  assert.equal(viewWt.status, 200);
  const wtSummary = viewWt.body.result!.orderWorktreeSummary as {
    leaseCount: number;
    filesChanged: string[];
    canLandCleanly: boolean;
  };
  assert.equal(wtSummary.leaseCount, 2);
  assert.deepEqual(wtSummary.filesChanged, ["math.ts", "strings.ts"]);
  assert.equal(wtSummary.canLandCleanly, true);

  // Main repo stays clean before landing
  assert.equal(existsSync(join(repo, "math.ts")), false);
  assert.equal(existsSync(join(repo, "strings.ts")), false);

  const landAll = await rpc(base, "governance.worktree_land_order", { ...domain, orderId: root1Id });
  assert.equal(landAll.status, 200, JSON.stringify(landAll.body));
  assert.equal(landAll.body.result!.ok, true);
  assert.deepEqual(landAll.body.result!.filesChanged, ["math.ts", "strings.ts"]);
  assert.equal(readFileSync(join(repo, "math.ts"), "utf8"), "export const add = (a: number, b: number) => a + b;\n");
  assert.equal(readFileSync(join(repo, "strings.ts"), "utf8"), "export const shout = (s: string) => s.toUpperCase();\n");
  assert.equal(pool.listLeases(root1Id).length, 0, "worktrees must be pruned after landOrder");

  // 4D. Simple per-order cost metering + optional maxCostMicros circuit breaker (zero double-ledger overhead)
  const costRoot = await rpc(base, "governance.start", {
    ...domain,
    threadId: (await rpc(base, "assistant.create_thread", { graphId: domain.rootGraphId, title: "cost-cb" })).body.result!.threadId,
    objective: "Metered mission with maxCostMicros",
    criteria,
    limits: { maxCostMicros: 500, maxNodes: 4 },
    mode: "bounded",
    policy: basePolicy,
    idempotencyKey: "cost-cb-1",
  });
  assert.equal(costRoot.status, 200, JSON.stringify(costRoot.body));
  const costOrderId = String(costRoot.body.result!.orderId);

  const viewCostBefore = await rpc(base, "governance.view", { ...domain, orderId: costOrderId });
  assert.equal(viewCostBefore.status, 200);
  assert.equal((viewCostBefore.body.result!.orderBalances as unknown[]).length, 0, "default metered run has zero double-ledger accounts");
  const meterBefore = (viewCostBefore.body.result!.orderCostByOrder as Record<string, { spentMicros: number; maxCostMicros: number | null; exceeded: boolean; budgetMode: string }>)[costOrderId]!;
  assert.equal(meterBefore.budgetMode, "metered");
  assert.equal(meterBefore.maxCostMicros, 500);
  assert.equal(meterBefore.exceeded, false);

  // Run an ephemeral step costing $0.001 (= 1000 micros > maxCostMicros 500) -> circuit breaker trips!
  daemon.teams.setEphemeralExecutor(async (input) => ({
    status: "completed",
    runId: input.runId,
    output: { content: "expensive step" },
    cost: { inputTokens: 100, outputTokens: 100, estimatedUsd: 0.001, durationMs: 5, model: "mock" },
  }));
  const team = await daemon.teams.forDomain(domain);
  await team.dispatch(async (turn) => {
    if (turn.ctx.orderId !== costOrderId) return;
    const port = turn.port as HostCommanderPort;
    const p = await port.updatePlan({ ...turn.ctx, actionId: "cb-plan" }, {
      goals: [{ id: "g1", title: "work" }],
      steps: [{ id: "s1", goalId: "g1", needs: [], expected: "step 1", assigneeRef: "ephemeral:builtin:engineer" }],
    });
    await port.runStep({ ...turn.ctx, revision: p.revision, actionId: "cb-run1" }, "s1", {
      mode: "run_single_node",
      ephemeral: { prefabId: "builtin:engineer", label: "Coder" },
    });
  }, 8);
  await team.dispatch(async () => {}, 8);
  await team.recover();

  const viewCostAfter = await rpc(base, "governance.view", { ...domain, orderId: costOrderId });
  const meterAfter = (viewCostAfter.body.result!.orderCostByOrder as Record<string, { spentMicros: number; maxCostMicros: number | null; exceeded: boolean }>)[costOrderId]!;
  assert.ok(meterAfter.spentMicros >= 1000);
  assert.equal(meterAfter.exceeded, true, "maxCostMicros circuit breaker must trip cleanly");
});
