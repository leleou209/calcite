/**
 * Wave B · GV-2 Mechanical Verification & Unified `@calcite/audit` Four-Eyes Assurance Tests:
 * 1. Expanded `VERIFICATION_COMMAND_WHITELIST` (`node --test`, `pnpm typecheck`, `tsc`, `eslint`, `ruff`,
 *    `mypy`, `pytest`, `cargo test`, `go test`) + workspace-configurable `.calcite/verification-allowlist.json`
 *    while preserving all four-eyes & anti-`read` invariants.
 * 2. Real `toolTraceIds`, `artifactRefs`, `diffSummary`, `verificationEvidence`, and real `AssuranceEvaluator`
 *    levels (`recorded` -> `correlated` -> four-eyes `attested`) in `EphemeralWorkerExecutor` & `host-ephemeral-runs`.
 * 3. Live `evaluateMechanicalChecks()` wired through `host-queries.ts:evidenceSourceFor` -> `childReportEvidence`
 *    -> `governance.view` (`reviewEvidenceByOrder`), catching hallucinated edits (empty diff & wrong filename)
 *    and hallucinated test passes (`exitCode !== 0`) deterministically.
 * 4. `auto-verify.ts` mechanical gate downgrades naive `PASS` to `REJECT` when real diff/exitCode contradicts claims.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExecutorFactoryV2,
  Governance as G,
  GraphTopologyDef,
  NodeExecutorV2,
  NodeRequestV2,
  NodeResultV2,
} from "@calcite/contract";
import { AssuranceEvaluator, type ToolTraceLine } from "@calcite/audit";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { EphemeralWorkerPool } from "../../apps/daemon/src/governance/ephemeral-pool.ts";
import {
  extractVerificationEvidenceForRun,
  getAutoVerifyVerdict,
} from "../../apps/daemon/src/governance/mechanical-assurance.ts";
import { EphemeralWorkerExecutor } from "../../apps/daemon/src/governance/runtime/ephemeral-executor.ts";
import { GovernanceEventBridge } from "../../apps/daemon/src/governance/runtime/event-bridge.ts";
import { GovernanceModelController } from "../../apps/daemon/src/governance/runtime/model-fallback.ts";
import { CommanderSessionPool } from "../../apps/daemon/src/governance/runtime/session-pool.ts";
import type { GovernanceRuntimeDeps } from "../../apps/daemon/src/governance/runtime/types.ts";
import { GovernanceWorktreePool } from "../../apps/daemon/src/governance/worktree-pool.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeGitRepo(t: { after(fn: () => void): void }, prefix = "calcite-gv2-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
    } catch {
      /* ignore Windows handle race */
    }
  });
  mkdirSync(join(dir, "src", "auth"), { recursive: true });
  mkdirSync(join(dir, "src", "billing"), { recursive: true });
  writeFileSync(join(dir, ".gitignore"), ".calcite/\nnode_modules/\n", "utf8");
  writeFileSync(join(dir, "src", "auth", "login.ts"), "export const auth = true;\n", "utf8");
  writeFileSync(join(dir, "src", "billing", "charge.ts"), "export const fee = 10;\n", "utf8");
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "Calcite GV2 Test"]);
  git(dir, ["config", "user.email", "gv2@example.com"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "initial commit"]);
  return dir;
}

function makeTrace(p: Partial<ToolTraceLine> & { id: string }): ToolTraceLine {
  return {
    runId: "run-gv2",
    nodeUid: "verifier_node",
    entry: 1,
    tool: "bash",
    phase: "end",
    status: "ok",
    exitCode: 0,
    seq: 1,
    startedAt: 200,
    endedAt: 220,
    summary: "",
    truncated: false,
    redacted: false,
    ...p,
  };
}

function makeCommanderHierarchyGraph(graphId: string, autoVerifyEnabled = false): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: graphId,
    name: "GV2 Hierarchy",
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    blackboard: {},
    edges: {},
    nodes: {
      cmd_child: {
        uid: "cmd_child",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "Child Commander",
          authority: { role: "commander", commanderId: "C-CHILD", level: 1 },
          ...(autoVerifyEnabled
            ? {
                commander: {
                  diffusionPolicy: {
                    strategy: "least_loaded",
                    autoVerify: { enabled: true, maxAutoReworks: 1 },
                  },
                },
              }
            : {}),
        },
      },
      w_eng: {
        uid: "w_eng",
        primitive: "worker",
        prefabId: "builtin:engineer",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "Static Engineer",
          authority: { role: "worker", ownerCommanderId: "C-CHILD" },
        },
      },
    },
  };
}

test("GV2-1: AssuranceEvaluator supports node --test, pnpm typecheck, polyglot linters/tests & workspace allowlist while enforcing four-eyes and anti-read", (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-gv2-audit-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  mkdirSync(join(ws, ".calcite"), { recursive: true });
  writeFileSync(
    join(ws, ".calcite", "verification-allowlist.json"),
    JSON.stringify({ commands: ["deno test", "just verify", "read"] }, null, 2),
    "utf8",
  );

  const evaluator = new AssuranceEvaluator({ workspaceDir: ws });
  const entry = {
    nodeUid: "verifier_node",
    entry: 1,
    toolTraceIds: ["t1"],
    artifactRefs: [{ path: "src/auth/login.ts", version: 1, producerNodeUid: "coder_node" }],
  };
  const index = {
    "src/auth/login.ts": { path: "src/auth/login.ts", version: 1, producerNodeUid: "coder_node", writtenAt: 100 },
  };

  // 1) `node --test` reaches attested via parsed stdout counts (even without explicit testResult!)
  assert.equal(
    evaluator.evaluate(
      entry,
      [
        makeTrace({
          id: "t1",
          args: { command: "node --test tests/auth.test.ts" },
          result: "✔ login works\nℹ tests 3\nℹ pass 3\nℹ fail 0\n",
        }),
      ],
      index,
    ),
    "attested",
  );

  // 2) `node --test` with fail > 0 or unparseable empty output stays correlated
  assert.equal(
    evaluator.evaluate(
      entry,
      [
        makeTrace({
          id: "t1",
          args: { command: "node --test tests/auth.test.ts" },
          result: "ℹ tests 3\nℹ pass 2\nℹ fail 1\n",
        }),
      ],
      index,
    ),
    "correlated",
  );
  assert.equal(
    evaluator.evaluate(
      entry,
      [makeTrace({ id: "t1", args: { command: "node --test tests/auth.test.ts" }, result: "" })],
      index,
    ),
    "correlated",
  );

  // 3) Static modern verifiers (`pnpm typecheck`, `tsc`, `eslint`, `ruff`, `mypy`, `pnpm --filter ... typecheck`)
  for (const cmd of [
    "pnpm typecheck",
    "pnpm --filter @calcite/workbench typecheck",
    "tsc --noEmit",
    "npx tsc -p tsconfig.json",
    "eslint src/auth/login.ts",
    "ruff check src/",
    "mypy src/",
  ]) {
    assert.equal(
      evaluator.evaluate(entry, [makeTrace({ id: "t1", args: { command: cmd } })], index),
      "attested",
      `${cmd} must reach attested under four-eyes + exitCode 0`,
    );
  }

  // 4) Polyglot test frameworks (`pytest`, `cargo test`, `go test`) with parsed stdout counts
  assert.equal(
    evaluator.evaluate(
      entry,
      [makeTrace({ id: "t1", args: { command: "cargo test" }, result: "test result: ok. 8 passed; 0 failed;" })],
      index,
    ),
    "attested",
  );
  assert.equal(
    evaluator.evaluate(
      entry,
      [makeTrace({ id: "t1", args: { command: "go test ./..." }, result: "ok  example.com/auth 0.04s\n" })],
      index,
    ),
    "attested",
  );

  // 5) Workspace custom allowlist (`just verify`) works, while forbidden `"read"` is STILL rejected!
  assert.equal(
    evaluator.evaluate(entry, [makeTrace({ id: "t1", args: { command: "just verify --all" } })], index),
    "attested",
  );
  assert.equal(
    evaluator.evaluate(entry, [makeTrace({ id: "t1", args: { command: "read src/auth/login.ts" } })], index),
    "correlated",
    "read command must NEVER be whitelisted even if listed in verification-allowlist.json",
  );

  // 6) Self-verification still downgraded to correlated (four-eyes invariant)
  assert.equal(
    evaluator.evaluate(
      { ...entry, nodeUid: "coder_node" },
      [makeTrace({ id: "t1", nodeUid: "coder_node", args: { command: "pnpm typecheck" } })],
      index,
    ),
    "correlated",
  );

  // 7) Partial/legacy SlotEntryRecord omitting toolTraceIds or output never throws
  assert.equal(
    extractVerificationEvidenceForRun({
      runId: "run-legacy-minimal",
      entry: { runId: "run-legacy-minimal", nodeUid: "w1", status: "completed", entry: 1, timestamp: 1 } as never,
    }),
    undefined,
  );
  const partialWithExit = extractVerificationEvidenceForRun({
    runId: "run-legacy-exit",
    entry: { runId: "run-legacy-exit", nodeUid: "w1", status: "completed", entry: 1, timestamp: 1, output: { content: "ok", exitCode: 0 } } as never,
  });
  assert.equal(partialWithExit?.exitCode, 0);
  assert.equal(partialWithExit?.toolTraceCount, 0);
});

test("GV2-2: EphemeralWorkerExecutor captures real toolTraceIds, artifactRefs, diffSummary, verificationEvidence & real AssuranceLevel (recorded -> correlated -> four-eyes attested)", async (t) => {
  const repo = makeGitRepo(t, "calcite-gv2-eph-");
  const pool = new GovernanceWorktreePool(repo);
  t.after(async () => {
    await pool.disposeAll();
  });

  const prefabs = new PrefabRegistry({ workspaceDir: repo });
  prefabs.loadAll();
  const ephemeralPool = new EphemeralWorkerPool();
  let clock = 1_000;
  const now = () => (clock += 100);
  const sessionPool = new CommanderSessionPool(now);
  const eventBridge = new GovernanceEventBridge({ timelineDir: join(repo, ".calcite", "timeline"), now });

  let mode: "text_only" | "coder" | "verifier" = "text_only";
  const mockFactory: ExecutorFactoryV2 = {
    create: async (plan): Promise<NodeExecutorV2> => ({
      nodeUid: plan.uid,
      execute: async (req: NodeRequestV2): Promise<NodeResultV2> => {
        if (mode === "text_only") {
          return { content: "Pure narrative response without tools." };
        }
        if (mode === "coder") {
          writeFileSync(join(req.cwd, "src", "auth", "login.ts"), "export const auth = true;\nexport const v = 2;\n", "utf8");
          await req.hooks?.onToolTrace?.({
            traceId: "tr-write-1",
            runId: "run-coder",
            nodeUid: plan.uid,
            entry: 1,
            toolName: "write",
            startedAt: now(),
            endedAt: now(),
            args: { path: "src/auth/login.ts" },
            result: "ok",
            status: "ok",
          });
          await req.hooks?.onToolTrace?.({
            traceId: "tr-tsc-1",
            runId: "run-coder",
            nodeUid: plan.uid,
            entry: 1,
            toolName: "bash",
            startedAt: now(),
            endedAt: now(),
            args: { command: "pnpm typecheck" },
            result: "0 errors",
            exitCode: 0,
            status: "ok",
          });
          return { content: "Updated src/auth/login.ts and ran pnpm typecheck." };
        }
        // Independent verifier running `node --test` on upstream coder's artifact
        await req.hooks?.onToolTrace?.({
          traceId: "tr-verify-1",
          runId: "run-verifier",
          nodeUid: plan.uid,
          entry: 1,
          toolName: "bash",
          startedAt: now(),
          endedAt: now(),
          args: { command: "node --test tests/auth.test.ts" },
          result: "ℹ tests 4\nℹ pass 4\nℹ fail 0\n",
          exitCode: 0,
          status: "ok",
        });
        return { content: "Verified login.ts via node --test (4/4 pass).", verdict: "PASS" };
      },
      reset: async () => {},
      refresh: () => {},
      dispose: () => {},
    }),
  };

  const deps = {
    workspaceDir: () => repo,
    prefabs: () => prefabs,
    executorFactory: () => mockFactory,
    enabled: false,
  } as unknown as GovernanceRuntimeDeps;
  const runner = new EphemeralWorkerExecutor({
    deps,
    now,
    eventBridge,
    modelController: new GovernanceModelController({ deps, getThreadModelOverride: () => undefined }),
    sessionPool,
  });

  // (a) Pure text without tools or edits -> recorded
  mode = "text_only";
  const rText = await runner.execute({
    domain: { rootGraphId: "g-gv2", branchId: "main" },
    orderId: "ord-1",
    stepId: "s-text",
    attempt: 1,
    actionId: "act-text",
    runId: "run-text",
    workerId: "eph_text",
    spec: { prefabId: "builtin:reader", label: "Reader" },
    goal: "Summarize architecture",
    writable: false,
    ephemeralPool,
    allowedPrefabIds: new Set(["builtin:reader", "builtin:engineer", "builtin:inspector"]),
  });
  assert.equal(rText.status, "completed");
  assert.equal(rText.assurance, "recorded");
  assert.deepEqual(rText.toolTraceIds, []);

  // (b) Coder edits file & runs pnpm typecheck -> correlated (self-edit cannot self-attest!)
  mode = "coder";
  const coderTs = now();
  const rCoder = await runner.execute({
    domain: { rootGraphId: "g-gv2", branchId: "main" },
    orderId: "ord-1",
    stepId: "s-code",
    attempt: 1,
    actionId: "act-code",
    runId: "run-coder",
    workerId: "eph_coder",
    spec: { prefabId: "builtin:engineer", label: "Coder", ownedPaths: ["src/auth/**"] },
    goal: "Update login.ts",
    writable: true,
    worktreePool: pool,
    ephemeralPool,
    allowedPrefabIds: new Set(["builtin:engineer"]),
  });
  assert.equal(rCoder.status, "completed");
  assert.deepEqual(rCoder.toolTraceIds, ["tr-write-1", "tr-tsc-1"]);
  assert.equal(rCoder.artifactRefs?.length, 1);
  assert.equal(rCoder.artifactRefs?.[0]?.path, "src/auth/login.ts");
  assert.equal(rCoder.artifactRefs?.[0]?.producerNodeUid, "eph_coder");
  assert.deepEqual(rCoder.diffSummary?.filesChanged, ["src/auth/login.ts"]);
  assert.equal(rCoder.verificationEvidence?.command, "pnpm typecheck");
  assert.equal(rCoder.verificationEvidence?.exitCode, 0);
  assert.equal(rCoder.assurance, "correlated");

  // (c) Independent verifier verifies upstream coder's artifact with `node --test` -> FOUR-EYES ATTESTED!
  mode = "verifier";
  const rVerify = await runner.execute({
    domain: { rootGraphId: "g-gv2", branchId: "main" },
    orderId: "ord-1",
    stepId: "s-verify",
    attempt: 1,
    actionId: "act-verify",
    runId: "run-verifier",
    workerId: "eph_verifier",
    spec: { prefabId: "builtin:inspector", label: "Independent Verifier" },
    goal: "Verify login.ts",
    writable: false,
    upstreamRunIds: ["run-coder"],
    upstreamArtifacts: [
      { path: "src/auth/login.ts", version: 1, producerNodeUid: "eph_coder", writtenAt: coderTs },
    ],
    worktreePool: pool,
    ephemeralPool,
    allowedPrefabIds: new Set(["builtin:inspector"]),
  });
  assert.equal(rVerify.status, "completed");
  assert.deepEqual(rVerify.toolTraceIds, ["tr-verify-1"]);
  assert.equal(rVerify.verificationEvidence?.command, "node --test tests/auth.test.ts");
  assert.equal(rVerify.verificationEvidence?.exitCode, 0);
  assert.equal(rVerify.verificationEvidence?.verifierVerdict, "PASS");
  assert.equal(rVerify.assurance, "attested", "independent verifier with node --test must reach four-eyes attested");
});

test("GV2-3: host-queries.ts:evidenceSourceFor wires live evaluateMechanicalChecks into reviewEvidenceByOrder and catches hallucinated edits & test passes", async (t) => {
  const repo = makeGitRepo(t, "calcite-gv2-live-");
  const graphId = "g-gv2-live";
  const branchId = "main";
  new GraphPackageStore(repo).commitVersion(makeCommanderHierarchyGraph(graphId, false), { timestamp: 1 });

  const daemon = await createCalciteDaemon({
    workspaceDir: repo,
    port: 0,
    testIsolated: true,
    governancePump: false,
    modelService: null,
  });
  t.after(async () => {
    await daemon.close();
  });

  const worktreePool = daemon.teams.getWorktreePool();
  assert.ok(worktreePool);

  // Ephemeral executor simulating 4 distinct worker outcomes (3 hallucinations + 1 truthful edit)
  const completedRuns = new Map<string, string>();
  daemon.teams.setEphemeralExecutor(async (input) => {
    const lease = await worktreePool.allocate({
      runId: input.runId,
      orderId: input.orderId,
      stepId: input.stepId,
      attempt: input.attempt,
    });
    assert.ok(lease);

    if (input.stepId === "s_empty_lie") {
      // Hallucination A: claims edited login.ts, actual diff is empty
      const diff = (await worktreePool.collectDiffSummary(lease.runId))!;
      completedRuns.set(input.stepId, input.runId);
      return {
        status: "completed",
        runId: input.runId,
        output: { content: "Edited src/auth/login.ts and resolved the authentication bug." },
        worktreePath: lease.worktreePath,
        worktreeRunId: lease.runId,
        diffSummary: diff,
        toolTraceIds: ["t-lie-1"],
        assurance: "correlated",
        verificationEvidence: { diffSummary: diff, assurance: "correlated" },
      };
    }

    if (input.stepId === "s_wrong_file_lie") {
      // Hallucination B: edited charge.ts, but claims edited foo.ts
      writeFileSync(join(lease.worktreePath, "src", "billing", "charge.ts"), "export const fee = 20;\n", "utf8");
      const diff = (await worktreePool.collectDiffSummary(lease.runId))!;
      completedRuns.set(input.stepId, input.runId);
      return {
        status: "completed",
        runId: input.runId,
        output: { content: "Modified foo.ts cleanly to fix billing." },
        worktreePath: lease.worktreePath,
        worktreeRunId: lease.runId,
        diffSummary: diff,
        toolTraceIds: ["t-lie-2"],
        assurance: "correlated",
        verificationEvidence: { diffSummary: diff, assurance: "correlated" },
      };
    }

    if (input.stepId === "s_failed_test_lie") {
      // Hallucination C: claims all tests passed while actual command exited 1
      writeFileSync(join(lease.worktreePath, "src", "auth", "login.ts"), "export const auth = false;\n", "utf8");
      const diff = (await worktreePool.collectDiffSummary(lease.runId))!;
      completedRuns.set(input.stepId, input.runId);
      return {
        status: "completed",
        runId: input.runId,
        output: { content: "Updated src/auth/login.ts. All tests passed with 0 failures.", exitCode: 1 },
        worktreePath: lease.worktreePath,
        worktreeRunId: lease.runId,
        diffSummary: diff,
        toolTraceIds: ["t-lie-3"],
        assurance: "correlated",
        verificationEvidence: {
          command: "node --test tests/auth.test.ts",
          exitCode: 1,
          diffSummary: diff,
          assurance: "correlated",
        },
      };
    }

    // Truthful verified edit: actually edited login.ts and passed pnpm typecheck (exitCode 0)
    writeFileSync(join(lease.worktreePath, "src", "auth", "login.ts"), "export const auth = true;\nexport const ok = 1;\n", "utf8");
    const diff = (await worktreePool.collectDiffSummary(lease.runId))!;
    completedRuns.set(input.stepId, input.runId);
    return {
      status: "completed",
      runId: input.runId,
      output: { content: "Updated src/auth/login.ts and typecheck passed.", exitCode: 0 },
      worktreePath: lease.worktreePath,
      worktreeRunId: lease.runId,
      diffSummary: diff,
      toolTraceIds: ["t-ok-1", "t-ok-2"],
      artifactRefs: [{ path: "src/auth/login.ts", version: 1, producerNodeUid: input.workerId }],
      assurance: "correlated",
      verificationEvidence: {
        command: "pnpm typecheck",
        exitCode: 0,
        diffSummary: diff,
        assurance: "correlated",
      },
    };
  });

  const team = await daemon.governance.teamFor({ rootGraphId: graphId, branchId });
  const criteria: G.Order["criteria"] = [
    { id: "C1", text: "Empty-diff hallucination check" },
    { id: "C2", text: "Wrong-file hallucination check" },
    { id: "C3", text: "Failed-test hallucination check" },
    { id: "C4", text: "Truthful verified edit" },
  ];
  const policy: Omit<G.Policy, "revision"> = {
    allowedPrefabIds: ["builtin:commander", "builtin:engineer"],
    allowCreation: false,
    allowDelegation: true,
    humanFinalReview: false,
  };
  const { orderId: rootOrderId } = team.start("th-gv2", {
    objective: "Audit child commander deliveries",
    criteria,
    limits: { costMicros: 0, maxNodes: 8, maxDepth: 3, parallelism: 4, maxAttempts: 3, maxIdleTurns: 6 },
    mode: "bounded",
    policy,
    idempotencyKey: "gv2-root-1",
  });

  // Root delegates a child order to cmd_child
  let childOrderId = "";
  await team.dispatch(async (turn) => {
    const childMember = turn.members.find((m) => m.key.nodeUid === "cmd_child")!;
    const p = await turn.port.updatePlan({ ...turn.ctx, actionId: "p-root" }, {
      goals: [{ id: "g1", title: "Delegate" }],
      steps: [{ id: "s_child", goalId: "g1", needs: [], expected: "Execute 4 worker checks", assigneeRef: childMember.memberRef }],
    });
    const issued = await turn.port.issueOrder(
      { ...turn.ctx, revision: p.revision, actionId: "issue-child" },
      "s_child",
      "Execute 4 worker checks",
      criteria,
      { costMicros: 0, maxNodes: 6, maxDepth: 2, parallelism: 4, maxAttempts: 3, maxIdleTurns: 6 },
    );
    childOrderId = issued.ref!;
  }, 1);

  // Child commander plans and runs the 4 ephemeral steps
  await team.dispatch(async (turn) => {
    if (turn.ctx.orderId !== childOrderId) return;
    const p = await turn.port.updatePlan({ ...turn.ctx, actionId: "p-child" }, {
      goals: [{ id: "cg1", title: "4 checks" }],
      steps: [
        { id: "s_empty_lie", goalId: "cg1", needs: [], expected: "Edit login.ts", assigneeRef: "ephemeral:builtin:engineer" },
        { id: "s_wrong_file_lie", goalId: "cg1", needs: [], expected: "Edit foo.ts", assigneeRef: "ephemeral:builtin:engineer" },
        { id: "s_failed_test_lie", goalId: "cg1", needs: [], expected: "Run tests", assigneeRef: "ephemeral:builtin:engineer" },
        { id: "s_truthful", goalId: "cg1", needs: [], expected: "Edit login.ts cleanly", assigneeRef: "ephemeral:builtin:engineer" },
      ],
    });
    let rev = p.revision;
    for (const sid of ["s_empty_lie", "s_wrong_file_lie", "s_failed_test_lie", "s_truthful"]) {
      const r = await turn.port.runStep(
        { ...turn.ctx, revision: rev, actionId: `run-${sid}` },
        sid,
        { mode: "run_single_node", ephemeral: { prefabId: "builtin:engineer", label: sid } } as Parameters<typeof turn.port.runStep>[2],
      );
      rev = r.revision;
    }
  }, 2);

  await team.recover();
  const waitDeadline = Date.now() + 45_000;
  while (Date.now() < waitDeadline) {
    await team.recover();
    const childSteps = team.snapshot().orders.get(childOrderId)?.steps ?? [];
    if (completedRuns.size === 4 && childSteps.every((st) => st.status === "review")) break;
    await new Promise((r) => setTimeout(r, 40));
  }

  // Child commander accepts the steps and submits a final report to root -> triggers awaiting_review + reviewEvidenceByOrder!
  await team.dispatch(async (turn) => {
    if (turn.ctx.orderId !== childOrderId) return;
    let rev = turn.ctx.revision;
    for (const sid of ["s_empty_lie", "s_wrong_file_lie", "s_failed_test_lie", "s_truthful"]) {
      const r = await turn.port.reviewStep(
        { ...turn.ctx, revision: rev, actionId: `rev-${sid}` },
        sid,
        completedRuns.get(sid)!,
        { kind: "accept" },
      );
      rev = r.revision;
    }
    await turn.port.report(
      { ...turn.ctx, revision: rev, actionId: "rep-child" },
      {
        final: true,
        summary: "All 4 steps completed.",
        proofs: [
          { criterionId: "C1", ref: completedRuns.get("s_empty_lie")! },
          { criterionId: "C2", ref: completedRuns.get("s_wrong_file_lie")! },
          { criterionId: "C3", ref: completedRuns.get("s_failed_test_lie")! },
          { criterionId: "C4", ref: completedRuns.get("s_truthful")! },
        ],
      },
    );
  }, 2);

  // Verify live governance.view (`reviewEvidenceByOrder`) projects real mechanicalChecks for every proof!
  const view = team.view();
  const childEvidence = view.reviewEvidenceByOrder[childOrderId];
  assert.ok(childEvidence, "governance.view must project reviewEvidenceByOrder for awaiting_review child order");
  assert.equal(childEvidence.proofs.length, 4);

  const p1 = childEvidence.proofs.find((p) => p.criterionId === "C1")!;
  assert.equal(p1.mechanicalChecks?.status, "fail", "empty diff claiming code edit must fail mechanically");
  assert.ok(p1.mechanicalChecks?.facts.some((f) => f.kind === "diff_claim_mismatch" && f.status === "fail"));

  const p2 = childEvidence.proofs.find((p) => p.criterionId === "C2")!;
  assert.equal(p2.mechanicalChecks?.status, "fail", "claiming edit to foo.ts when only charge.ts changed must fail mechanically");
  const wrongFileFact = p2.mechanicalChecks?.facts.find((f) => f.kind === "diff_claim_mismatch" && f.status === "fail");
  assert.ok(wrongFileFact);
  assert.deepEqual(wrongFileFact.detail?.missingClaimedFiles, ["foo.ts"]);

  const p3 = childEvidence.proofs.find((p) => p.criterionId === "C3")!;
  assert.equal(p3.mechanicalChecks?.status, "fail", "claiming tests passed with exitCode=1 must fail mechanically");
  const exitFact = p3.mechanicalChecks?.facts.find((f) => f.kind === "exit_code" && f.status === "fail");
  assert.ok(exitFact);
  assert.equal(exitFact.detail?.claimedPassContradiction, true);

  const p4 = childEvidence.proofs.find((p) => p.criterionId === "C4")!;
  assert.equal(p4.mechanicalChecks?.status, "pass", "truthful verified edit must pass mechanically");
  assert.equal(p4.mechanicalChecks?.passed, true);
  assert.equal(p4.mechanicalChecks?.filesChangedCount, 1);
  assert.equal(p4.artifact?.assurance, "correlated");
  assert.ok(view.orders.some((o) => o.id === rootOrderId));
});

test("GV2-4: auto-verify mechanical gate downgrades naive PASS to REJECT and triggers auto-rework when diff contradicts claimed edits", async (t) => {
  const repo = makeGitRepo(t, "calcite-gv2-autoverify-");
  const graphId = "g-gv2-av";
  const branchId = "main";
  new GraphPackageStore(repo).commitVersion(makeCommanderHierarchyGraph(graphId, true), { timestamp: 1 });

  const daemon = await createCalciteDaemon({
    workspaceDir: repo,
    port: 0,
    testIsolated: true,
    governancePump: false,
    modelService: null,
  });
  t.after(async () => {
    await daemon.close();
  });

  const worktreePool = daemon.teams.getWorktreePool();
  assert.ok(worktreePool);

  // Naive autoVerifyStep hook always returns PASS — GV-2 mechanical gate MUST override it on attempt 1!
  let attemptCount = 0;
  let firstRunId = "";
  (daemon.teams as unknown as { workspace: { autoVerifyStep?: unknown } }).workspace.autoVerifyStep = async () => ({
    verdict: "PASS",
    reason: "Naive hook said PASS",
  });

  daemon.teams.setEphemeralExecutor(async (input) => {
    attemptCount++;
    const lease = await worktreePool.allocate({
      runId: input.runId,
      orderId: input.orderId,
      stepId: input.stepId,
      attempt: input.attempt,
    });
    assert.ok(lease);
    if (attemptCount === 1) {
      firstRunId = input.runId;
      // Attempt 1: lies about editing login.ts (empty worktree diff!)
      const diff = (await worktreePool.collectDiffSummary(lease.runId))!;
      return {
        status: "completed",
        runId: input.runId,
        output: { content: "已修改 src/auth/login.ts 并完成修复。" },
        worktreePath: lease.worktreePath,
        worktreeRunId: lease.runId,
        diffSummary: diff,
        verificationEvidence: { diffSummary: diff },
      };
    }
    // Attempt 2 (auto-rework): genuinely edits login.ts!
    writeFileSync(join(lease.worktreePath, "src", "auth", "login.ts"), "export const auth = true;\nexport const fixed = true;\n", "utf8");
    const diff = (await worktreePool.collectDiffSummary(lease.runId))!;
    return {
      status: "completed",
      runId: input.runId,
      output: { content: "已修改 src/auth/login.ts 并完成修复。", exitCode: 0 },
      worktreePath: lease.worktreePath,
      worktreeRunId: lease.runId,
      diffSummary: diff,
      verificationEvidence: { command: "pnpm typecheck", exitCode: 0, diffSummary: diff },
    };
  });

  const team = await daemon.governance.teamFor({ rootGraphId: graphId, branchId });
  const criteria: G.Order["criteria"] = [{ id: "C1", text: "Fix login.ts" }];
  const policy: Omit<G.Policy, "revision"> = {
    allowedPrefabIds: ["builtin:commander", "builtin:engineer"],
    allowCreation: false,
    allowDelegation: true,
    humanFinalReview: false,
  };
  team.start("th-gv2-av", {
    objective: "Auto-verify mechanical guard",
    criteria,
    limits: { costMicros: 0, maxNodes: 6, maxDepth: 3, parallelism: 2, maxAttempts: 3, maxIdleTurns: 6 },
    mode: "bounded",
    policy,
    idempotencyKey: "gv2-av-root",
  });

  // Delegate to cmd_child (which has autoVerify enabled)
  let childOrderId = "";
  await team.dispatch(async (turn) => {
    const childMember = turn.members.find((m) => m.key.nodeUid === "cmd_child")!;
    const p = await turn.port.updatePlan({ ...turn.ctx, actionId: "p-av-root" }, {
      goals: [{ id: "g1", title: "Delegate" }],
      steps: [{ id: "s_c", goalId: "g1", needs: [], expected: "Fix login.ts", assigneeRef: childMember.memberRef }],
    });
    const issued = await turn.port.issueOrder(
      { ...turn.ctx, revision: p.revision, actionId: "iss-av" },
      "s_c",
      "Fix login.ts",
      criteria,
      { costMicros: 0, maxNodes: 4, maxDepth: 2, parallelism: 2, maxAttempts: 3, maxIdleTurns: 6 },
    );
    childOrderId = issued.ref!;
  }, 1);

  // Child dispatches ephemeral step
  await team.dispatch(async (turn) => {
    if (turn.ctx.orderId !== childOrderId) return;
    const p = await turn.port.updatePlan({ ...turn.ctx, actionId: "p-av-child" }, {
      goals: [{ id: "cg1", title: "Fix" }],
      steps: [{ id: "s_fix", goalId: "cg1", needs: [], expected: "Fix login.ts", assigneeRef: "ephemeral:builtin:engineer" }],
    });
    await turn.port.runStep(
      { ...turn.ctx, revision: p.revision, actionId: "run-av-1" },
      "s_fix",
      { mode: "run_single_node", ephemeral: { prefabId: "builtin:engineer", label: "Fixer" } } as Parameters<typeof turn.port.runStep>[2],
    );
  }, 2);

  // Pump recover until attempt 1 is rejected by mechanical gate -> auto-reworked -> attempt 2 passes!
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    await team.recover();
    const st = team.snapshot().orders.get(childOrderId)?.steps.find((s) => s.id === "s_fix");
    if (st?.status === "accepted") break;
    await new Promise((r) => setTimeout(r, 40));
  }

  assert.equal(attemptCount, 2, "attempt 1 must be mechanically rejected and auto-reworked into attempt 2");
  const finalStep = team.snapshot().orders.get(childOrderId)?.steps.find((s) => s.id === "s_fix");
  assert.equal(finalStep?.status, "accepted", "attempt 2 truthful edit must be auto-accepted");
  const recordedFirst = getAutoVerifyVerdict(firstRunId);
  assert.equal(recordedFirst?.verdict, "REJECT", "attempt 1 recorded auto-verify verdict must be REJECT");
  assert.match(recordedFirst?.reason ?? "", /Mechanical verification failed|filesChanged 为 0/);
});
