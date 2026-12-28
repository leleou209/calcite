/**
 * Wave A · GV-1 + GV-3 Real-Git & Daemon RPC Unit/Integration Suite:
 * 1. PathSandbox hard `ownedPaths` writeAllowlist enforcement (explicit + ambient AsyncLocalStorage)
 * 2. EphemeralWorkerExecutor hard `ownedPaths` block + GovernanceWorktreePool pre-land defense-in-depth gate & override
 * 3. Live `orderWorktreeSummary.conflicts` auto-refresh on ephemeral run settle + `governance.worktree_diff` RPC + `RPC_V2_METHODS === 253`
 * 4. `landMode: "branch_commit"` via `landOrder`, `land`, and `governance.worktree_land_order` / `governance.land_worktree` RPC (clean main tree & HEAD)
 * 5. Crash-safe unlanded lease boot rehydration (`recoverLeasesOnBoot`) + workspace-switch cleanup (`cleanupOnWorkspaceSwitch`)
 * 6. GV-3 `availability` wiring in `bootstrap.ts` (`modelService.getAvailabilityService()` -> `TeamRegistry` -> `load-balancer`)
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
import { createCalciteDaemon, WorkspaceWriteLock } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import {
  CalciteModelService,
  findOwnedPathsViolations,
  matchesOwnedPathPattern,
  PathSandbox,
  runWithPathSandboxWriteAllowlist,
  SandboxAccessError,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { RPC_V2_METHODS } from "@calcite/rpc";
import { EphemeralWorkerPool } from "../../apps/daemon/src/governance/ephemeral-pool.ts";
import {
  providerHealthFromAvailability,
  selectWorkerForStep,
} from "../../apps/daemon/src/governance/load-balancer.ts";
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

function makeGitRepo(t: { after(fn: () => void): void }, prefix = "calcite-gv1-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
    } catch {
      /* ignore Windows handle release race */
    }
  });
  mkdirSync(join(dir, "src", "auth"), { recursive: true });
  mkdirSync(join(dir, "src", "billing"), { recursive: true });
  writeFileSync(join(dir, ".gitignore"), ".calcite/\nnode_modules/\n", "utf8");
  writeFileSync(join(dir, "shared.ts"), "export const version = 1;\nexport const mode = 'base';\n", "utf8");
  writeFileSync(join(dir, "src", "auth", "login.ts"), "export const auth = true;\n", "utf8");
  writeFileSync(join(dir, "src", "billing", "charge.ts"), "export const fee = 10;\n", "utf8");
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "Calcite GV1 Test"]);
  git(dir, ["config", "user.email", "gv1@example.com"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "initial commit"]);
  return dir;
}

function createCommanderGraphTopology(graphId: string): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: graphId,
    name: "GV1 Test Graph",
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    blackboard: {},
    edges: {},
    nodes: {
      cmd_root: {
        uid: "cmd_root",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "Commander Root",
          authority: { role: "commander", commanderId: "C-ROOT", level: 1 },
          provider: "deepseek",
          model: "deepseek-chat",
        },
      },
      worker_a: {
        uid: "worker_a",
        primitive: "worker",
        prefabId: "builtin:engineer",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "Engineer A",
          authority: { role: "worker", ownerCommanderId: "C-ROOT" },
          provider: "deepseek",
          model: "deepseek-chat",
        },
      },
    },
  };
}

test("GV1-1: PathSandbox enforces explicit & ambient ownedPaths writeAllowlist while keeping reads open", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-gv1-sandbox-"));
  const extDir = mkdtempSync(join(tmpdir(), "calcite-gv1-ext-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
  });
  mkdirSync(join(dir, "src", "auth", "nested"), { recursive: true });
  mkdirSync(join(dir, "src", "billing"), { recursive: true });
  mkdirSync(join(dir, "docs", "sub"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "# init\n", "utf8");
  writeFileSync(join(dir, "src", "billing", "charge.ts"), "export const fee = 1;\n", "utf8");

  // Direct pattern matcher coverage (exact, dir prefix, *, **, ?, Windows separators)
  assert.equal(matchesOwnedPathPattern("src\\auth\\nested\\jwt.ts", "src/auth/**"), true);
  assert.equal(matchesOwnedPathPattern("src/auth/login.ts", "src/auth/"), true);
  assert.equal(matchesOwnedPathPattern("src/auth/nested/jwt.ts", "src/auth"), true);
  assert.equal(matchesOwnedPathPattern("docs/guide.md", "docs/*.md"), true);
  assert.equal(matchesOwnedPathPattern("docs/sub/deep.md", "docs/*.md"), false);
  assert.deepEqual(
    findOwnedPathsViolations(["src/auth/a.ts", "src/billing/charge.ts", "README.md"], ["src/auth/**", "README.md"]),
    ["src/billing/charge.ts"],
  );

  // Explicit writeAllowlist + readwrite external mount
  const sandbox = new PathSandbox({
    cwd: dir,
    writeAllowlist: ["src/auth/**", "README.md", "docs/*.md"],
    mounts: [{ alias: "ext", rootDir: extDir, access: "readwrite" }],
  });

  // Allowed writes succeed
  assert.ok(sandbox.assertPath("src/auth/login.ts", "write").endsWith("login.ts"));
  assert.ok(sandbox.assertPath("src/auth/nested/jwt.ts", "write").endsWith("jwt.ts"));
  assert.ok(sandbox.assertPath("README.md", "write").endsWith("README.md"));
  assert.ok(sandbox.assertPath("docs/guide.md", "write").endsWith("guide.md"));

  // Reads anywhere in workspace remain unrestricted
  assert.ok(sandbox.assertPath("src/billing/charge.ts", "read").endsWith("charge.ts"));

  // Writes outside ownedPaths throw OUTSIDE_OWNED_PATHS (including on external readwrite mounts)
  assert.throws(
    () => sandbox.assertPath("src/billing/charge.ts", "write"),
    (err: unknown) => err instanceof SandboxAccessError && err.code === "OUTSIDE_OWNED_PATHS",
  );
  assert.throws(
    () => sandbox.assertPath("docs/sub/deep.md", "write"),
    (err: unknown) => err instanceof SandboxAccessError && err.code === "OUTSIDE_OWNED_PATHS",
  );
  assert.throws(
    () => sandbox.assertPath(join(extDir, "escape.txt"), "write"),
    (err: unknown) => err instanceof SandboxAccessError && err.code === "OUTSIDE_OWNED_PATHS",
  );
  assert.match(sandbox.sanitizedEnv().CALCITE_OWNED_PATHS ?? "", /src\/auth\/\*\*/);

  // Ambient AsyncLocalStorage binding automatically inherited by new PathSandbox({ cwd })
  await runWithPathSandboxWriteAllowlist(dir, ["src/auth/"], async () => {
    const inherited = new PathSandbox({ cwd: dir });
    assert.ok(inherited.assertPath("src/auth/ok.ts", "write").endsWith("ok.ts"));
    assert.ok(inherited.assertPath("src/billing/charge.ts", "read").endsWith("charge.ts"));
    assert.throws(
      () => inherited.assertPath("src/billing/charge.ts", "write"),
      (err: unknown) => err instanceof SandboxAccessError && err.code === "OUTSIDE_OWNED_PATHS",
    );
  });

  // Outside the ambient scope, writes are unrestricted again
  const unrestricted = new PathSandbox({ cwd: dir });
  assert.ok(unrestricted.assertPath("src/billing/charge.ts", "write").endsWith("charge.ts"));
});

test("GV1-2: EphemeralWorkerExecutor blocks writes outside ownedPaths & WorktreePool pre-land gate blocks out-of-band edits unless overridden", async (t) => {
  const repo = makeGitRepo(t, "calcite-gv1-ephemeral-");
  const pool = new GovernanceWorktreePool(repo);
  const lock = new WorkspaceWriteLock();
  t.after(async () => {
    await pool.disposeAll();
  });

  const prefabs = new PrefabRegistry({ workspaceDir: repo });
  prefabs.loadAll();
  const ephemeralPool = new EphemeralWorkerPool();
  const now = () => Date.now();
  const sessionPool = new CommanderSessionPool(now);
  const eventBridge = new GovernanceEventBridge({
    timelineDir: join(repo, ".calcite", "timeline"),
    now,
  });

  let nextWriteTarget = "src/billing/charge.ts";
  const mockFactory: ExecutorFactoryV2 = {
    create: async (plan): Promise<NodeExecutorV2> => ({
      nodeUid: plan.uid,
      execute: async (req: NodeRequestV2): Promise<NodeResultV2> => {
        // Real PathSandbox picks up ambient ownedPaths automatically without modifying PiNodeExecutorV2
        const sb = new PathSandbox({ cwd: req.cwd });
        const abs = sb.assertPath(nextWriteTarget, "write");
        writeFileSync(abs, `// written by ephemeral worker: ${nextWriteTarget}\n`, "utf8");
        return {
          content: `wrote ${nextWriteTarget}`,
          cost: {
            model: "deepseek-chat",
            inputTokens: 10,
            outputTokens: 5,
            cacheReadTokens: 0,
            estimatedUsd: 0.001,
            durationMs: 5,
          },
        };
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
  const modelController = new GovernanceModelController({
    deps,
    getThreadModelOverride: () => undefined,
  });
  const runner = new EphemeralWorkerExecutor({
    deps,
    now,
    eventBridge,
    modelController,
    sessionPool,
  });

  const baseReq = {
    domain: { rootGraphId: "g-gv1", branchId: "main" },
    orderId: "ord-owned",
    stepId: "s-auth",
    attempt: 1,
    actionId: "act-1",
    workerId: "eph_auth_1",
    spec: {
      prefabId: "builtin:engineer",
      label: "Auth Engineer",
      ownedPaths: ["src/auth/**"],
      workerId: "eph_auth_1",
    },
    goal: "Modify auth module only",
    writable: true,
    upstreamRunIds: [],
    worktreePool: pool,
    ephemeralPool,
    allowedPrefabIds: new Set(["builtin:engineer"]),
  };

  // 1) Ephemeral worker attempts write outside ownedPaths -> blocked by PathSandbox with OUTSIDE_OWNED_PATHS
  nextWriteTarget = "src/billing/charge.ts";
  const blockedRes = await runner.execute({ ...baseReq, runId: "run-blocked" });
  assert.equal(blockedRes.status, "failed");
  assert.match(blockedRes.error ?? "", /OUTSIDE_OWNED_PATHS/);

  // 2) Ephemeral worker writes inside ownedPaths -> succeeds & lease marked completed with ownedPaths recorded
  nextWriteTarget = "src/auth/login.ts";
  const okRes = await runner.execute({ ...baseReq, runId: "run-ok" });
  assert.equal(okRes.status, "completed");
  const lease = pool.getLease("run-ok");
  assert.ok(lease, "worktree lease should remain active pending land");
  assert.equal(lease.completed, true, "completed ephemeral run must mark worktree lease completed");
  assert.deepEqual(lease.ownedPaths, ["src/auth/**"]);

  // 3) Simulate out-of-band tamper inside worktree modifying src/billing/charge.ts (outside ownedPaths)
  writeFileSync(join(lease.worktreePath, "src", "billing", "charge.ts"), "export const fee = 999;\n", "utf8");
  const acquireMain = () => lock.acquire("g-gv1:main", { mode: "write", queue: true });

  // Single-lease pre-land gate rejects with OUTSIDE_OWNED_PATHS and leaves main repo untouched
  const landSingle = await pool.land("run-ok", acquireMain);
  assert.equal(landSingle.ok, false);
  if (!landSingle.ok) {
    assert.equal(landSingle.code, "OUTSIDE_OWNED_PATHS");
    assert.deepEqual(landSingle.conflicts, ["src/billing/charge.ts"]);
    assert.equal(landSingle.ownedPathsViolations?.length, 1);
  }
  assert.equal(readFileSync(join(repo, "src", "billing", "charge.ts"), "utf8"), "export const fee = 10;\n");

  // Order-level pre-land gate also rejects with OUTSIDE_OWNED_PATHS
  const landOrdBlocked = await pool.landOrder(["ord-owned"], acquireMain);
  assert.equal(landOrdBlocked.ok, false);
  if (!landOrdBlocked.ok) {
    assert.equal(landOrdBlocked.code, "OUTSIDE_OWNED_PATHS");
    assert.deepEqual(landOrdBlocked.ownedPathsViolations?.[0]?.violatingFiles, ["src/billing/charge.ts"]);
  }

  // Explicit forceOverrideOwnedPaths: true permits landing cleanly
  const landOrdOverride = await pool.landOrder(["ord-owned"], acquireMain, { forceOverrideOwnedPaths: true });
  assert.equal(landOrdOverride.ok, true);
  assert.equal(readFileSync(join(repo, "src", "billing", "charge.ts"), "utf8"), "export const fee = 999;\n");
});

test("GV1-3 & GV1-4: Live orderWorktreeSummary auto-refresh on ephemeral settle, governance.worktree_diff RPC, RPC_V2_METHODS===253, and branch_commit landing", async (t) => {
  assert.equal(RPC_V2_METHODS.length, 253, "RPC_V2_METHODS discovery count must remain 253");

  const repo = makeGitRepo(t, "calcite-gv1-rpc-");
  const graphId = "g-gv1-rpc";
  const branchId = "main";
  new GraphPackageStore(repo).commitVersion(createCommanderGraphTopology(graphId), { timestamp: 1 });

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

  // Create an assistant thread and start root order via Team API + RPC
  const threadRes = await daemon.router.dispatch({
    id: 1,
    method: "assistant.create_thread",
    params: { graphId, title: "GV1 Thread" },
  });
  assert.ok("result" in threadRes, `assistant.create_thread failed: ${JSON.stringify(threadRes)}`);
  const threadId = (threadRes.result as { threadId: string }).threadId;

  const startRes = await daemon.router.dispatch({
    id: 2,
    method: "governance.start",
    params: {
      rootGraphId: graphId,
      branchId,
      threadId,
      objective: "Verify live worktree diff preview and branch_commit landing",
      criteria: [{ id: "C1", text: "Deliver cleanly" }],
      mode: "bounded",
      idempotencyKey: "gv1-start-1",
      policy: {
        allowedPrefabIds: ["builtin:engineer"],
        allowCreation: false,
        allowDelegation: true,
        humanFinalReview: false,
      },
    },
  });
  assert.ok("result" in startRes, `governance.start failed: ${JSON.stringify(startRes)}`);
  const orderId = (startRes.result as { orderId: string }).orderId;

  const worktreePool = daemon.teams.getWorktreePool();
  assert.ok(worktreePool, "daemon TeamRegistry must expose active GovernanceWorktreePool");

  // Wire a lightweight ephemeral executor on daemon.teams that edits shared.ts in two conflicting worktrees
  const ephemeralRunIds: string[] = [];
  daemon.teams.setEphemeralExecutor(async (input) => {
    const lease = await worktreePool.allocate({
      runId: input.runId,
      orderId: input.orderId,
      stepId: input.stepId,
      attempt: input.attempt,
      ...(input.spec.ownedPaths?.length ? { ownedPaths: input.spec.ownedPaths } : {}),
    });
    assert.ok(lease);
    const ver = input.stepId === "s1" ? 10 : 20;
    writeFileSync(
      join(lease.worktreePath, "shared.ts"),
      `export const version = ${ver};\nexport const mode = 'base';\n`,
      "utf8",
    );
    ephemeralRunIds.push(input.runId);
    return {
      status: "completed",
      runId: input.runId,
      output: { content: `updated version to ${ver}` },
      worktreePath: lease.worktreePath,
      worktreeRunId: lease.runId,
    };
  });

  // Dispatch two conflicting ephemeral steps via team.dispatch -> host-ephemeral-runs auto-refreshes conflicts on settle!
  const team = await daemon.governance.teamFor({ rootGraphId: graphId, branchId });
  await team.dispatch(async (turn) => {
    const plan = await turn.port.updatePlan({ ...turn.ctx, actionId: "p-gv1" }, {
      goals: [{ id: "g1", title: "Parallel edits" }],
      steps: [
        { id: "s1", goalId: "g1", needs: [], expected: "Edit shared.ts to v10", assigneeRef: "ephemeral:builtin:engineer" },
        { id: "s2", goalId: "g1", needs: [], expected: "Edit shared.ts to v20", assigneeRef: "ephemeral:builtin:engineer" },
      ],
    });
    const r1 = await turn.port.runStep(
      { ...turn.ctx, revision: plan.revision, actionId: "run-s1" },
      "s1",
      {
        mode: "run_single_node",
        guidance: "Set version=10",
        ephemeral: { prefabId: "builtin:engineer", label: "Eng 1", ownedPaths: ["shared.ts"] },
      } as Parameters<typeof turn.port.runStep>[2],
    );
    await turn.port.runStep(
      { ...turn.ctx, revision: r1.revision, actionId: "run-s2" },
      "s2",
      {
        mode: "run_single_node",
        guidance: "Set version=20",
        ephemeral: { prefabId: "builtin:engineer", label: "Eng 2", ownedPaths: ["src/auth/**"] },
      } as Parameters<typeof turn.port.runStep>[2],
    );
  }, 1);

  // Trigger effect recovery so host-ephemeral-runs starts both ephemeral steps, then wait for auto-refresh!
  await team.recover();
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const v = team.view({ orderId });
    if (ephemeralRunIds.length >= 2 && v.orderWorktreeSummary && v.orderWorktreeSummary.conflicts.length >= 1) break;
    await new Promise((r) => setTimeout(r, 30));
  }

  // governance.view IMMEDIATELY projects live non-empty conflicts & canLandCleanly === false via auto-refresh!
  const viewRes = await daemon.router.dispatch({
    id: 3,
    method: "governance.view",
    params: { rootGraphId: graphId, branchId, orderId },
  });
  assert.ok("result" in viewRes, `governance.view failed: ${JSON.stringify(viewRes)}`);
  const viewPayload = viewRes.result as {
    orderWorktreeSummary?: {
      canLandCleanly: boolean;
      conflicts: Array<{ runId: string; conflicts: string[] }>;
    };
  };
  assert.ok(viewPayload.orderWorktreeSummary);
  assert.equal(viewPayload.orderWorktreeSummary.canLandCleanly, false);
  assert.ok(viewPayload.orderWorktreeSummary.conflicts.length >= 1, "auto-refresh must populate live conflicts");
  assert.deepEqual(viewPayload.orderWorktreeSummary.conflicts[0]?.conflicts, ["shared.ts"]);

  // governance.worktree_diff RPC returns per-file unified diff hunks + conflict matrix + ownedPathsViolations
  const diffRes = await daemon.router.dispatch({
    id: 4,
    method: "governance.worktree_diff",
    params: { rootGraphId: graphId, branchId, orderId },
  });
  assert.ok("result" in diffRes, `governance.worktree_diff failed: ${JSON.stringify(diffRes)}`);
  const diffReport = diffRes.result as {
    canLandCleanly: boolean;
    conflicts: Array<{ runId: string; conflicts: string[] }>;
    ownedPathsViolations: Array<{ runId: string; stepId: string; violatingFiles: string[] }>;
    leases: Array<{ runId: string; stepId: string; files: Array<{ path: string; patch: string }> }>;
  };
  assert.equal(diffReport.canLandCleanly, false);
  assert.equal(diffReport.conflicts.length, 1);
  assert.equal(diffReport.ownedPathsViolations.length, 1);
  assert.equal(diffReport.ownedPathsViolations[0]?.stepId, "s2");
  assert.deepEqual(diffReport.ownedPathsViolations[0]?.violatingFiles, ["shared.ts"]);
  const s1Patch = diffReport.leases.find((l) => l.stepId === "s1")?.files.find((f) => f.path === "shared.ts")?.patch ?? "";
  assert.match(s1Patch, /@@ .* @@/, "worktree_diff must include real unified diff hunks");
  assert.match(s1Patch, /\+export const version = 10;/);

  // Discard conflicting s2 lease so s1 can land cleanly via branch_commit over RPC!
  const s2Lease = worktreePool.listLeases(orderId).find((l) => l.stepId === "s2");
  const s1Lease = worktreePool.listLeases(orderId).find((l) => l.stepId === "s1");
  assert.ok(s1Lease && s2Lease);
  await worktreePool.discard(s2Lease.runId);

  const headBefore = git(repo, ["rev-parse", "HEAD"]);
  const landBranchRes = await daemon.router.dispatch({
    id: 5,
    method: "governance.worktree_land_order",
    params: {
      rootGraphId: graphId,
      branchId,
      orderId,
      landMode: "branch_commit",
      commitMessage: "feat: land GV1 mission cleanly on branch",
    },
  });
  assert.ok("result" in landBranchRes, `governance.worktree_land_order failed: ${JSON.stringify(landBranchRes)}`);
  const landed = landBranchRes.result as {
    ok: boolean;
    landMode?: string;
    branchName?: string;
    commitHash?: string;
    landedRunIds: string[];
  };
  assert.equal(landed.ok, true);
  assert.equal(landed.landMode, "branch_commit");
  assert.equal(landed.branchName, `calcite/mission-${orderId}`);
  assert.match(landed.commitHash ?? "", /^[0-9a-f]{40,64}$/);
  assert.deepEqual(landed.landedRunIds, [s1Lease.runId]);

  // Active working tree & HEAD remain 100% untouched & clean!
  assert.equal(git(repo, ["rev-parse", "HEAD"]), headBefore);
  assert.equal(git(repo, ["status", "--short"]), "");
  assert.equal(
    readFileSync(join(repo, "shared.ts"), "utf8"),
    "export const version = 1;\nexport const mode = 'base';\n",
  );
  // New branch contains the exact landed commit & file content
  assert.equal(
    git(repo, ["show", `${landed.branchName}:shared.ts`]),
    "export const version = 10;\nexport const mode = 'base';",
  );
  assert.equal(worktreePool.listLeases().length, 0);

  // Also verify single-lease land_worktree with custom branchName over RPC
  const lease3 = await worktreePool.allocate({
    runId: "run-rpc-3",
    orderId,
    stepId: "s3",
    attempt: 1,
    ownedPaths: ["src/auth/**"],
  });
  assert.ok(lease3);
  writeFileSync(join(lease3.worktreePath, "src", "auth", "token.ts"), "export const token = 'abc';\n", "utf8");
  const landOneRes = await daemon.router.dispatch({
    id: 6,
    method: "governance.land_worktree",
    params: {
      rootGraphId: graphId,
      branchId,
      runId: "run-rpc-3",
      landMode: "branch_commit",
      branchName: "calcite/custom-single",
      commitMessage: "feat: single worktree branch commit",
    },
  });
  assert.ok("result" in landOneRes);
  const landedOne = landOneRes.result as { ok: boolean; branchName?: string; commitHash?: string };
  assert.equal(landedOne.ok, true);
  assert.equal(landedOne.branchName, "calcite/custom-single");
  assert.equal(git(repo, ["status", "--short"]), "");
  assert.equal(git(repo, ["show", "calcite/custom-single:src/auth/token.ts"]), "export const token = 'abc';");
  assert.equal(ephemeralRunIds.length, 2);
});

test("GV1-5: Crash-safe boot lease rehydration (recoverLeasesOnBoot) & workspace-switch cleanup", async (t) => {
  const repo = makeGitRepo(t, "calcite-gv1-rehydrate-");
  const lock = new WorkspaceWriteLock();
  const pool1 = new GovernanceWorktreePool(repo);
  t.after(async () => {
    await pool1.disposeAll();
  });

  // Seed governance journal on disk so discoverActiveGovernanceOrderIds sees ord-active (running) & ord-done (accepted)
  const journalDir = join(repo, ".calcite", "governance", "v1", "domain-rehydrate");
  mkdirSync(journalDir, { recursive: true });
  writeFileSync(
    join(journalDir, "commits.jsonl"),
    [
      JSON.stringify({ change: { writes: [{ order: { id: "ord-active", status: "running" } }] } }),
      JSON.stringify({ change: { writes: [{ order: { id: "ord-done", status: "running" } }] } }),
      JSON.stringify({ change: { writes: [{ order: { id: "ord-done", status: "accepted" } }] } }),
    ].join("\n") + "\n",
    "utf8",
  );

  // Allocate 3 worktrees before simulated daemon crash
  const activeDone = await pool1.allocate({
    runId: "run-active-done",
    orderId: "ord-active",
    stepId: "s1",
    attempt: 1,
    ownedPaths: ["src/auth/**"],
  });
  const activeCrash = await pool1.allocate({
    runId: "run-active-crash",
    orderId: "ord-active",
    stepId: "s2",
    attempt: 1,
  });
  const terminalDone = await pool1.allocate({
    runId: "run-terminal-done",
    orderId: "ord-done",
    stepId: "s3",
    attempt: 1,
  });
  assert.ok(activeDone && activeCrash && terminalDone);

  writeFileSync(join(activeDone.worktreePath, "src", "auth", "saved.ts"), "export const saved = true;\n", "utf8");
  pool1.markCompleted("run-active-done");

  writeFileSync(join(activeCrash.worktreePath, "crash.ts"), "export const incomplete = true;\n", "utf8");
  // Intentionally NOT marked completed -> simulates mid-turn daemon crash

  writeFileSync(join(terminalDone.worktreePath, "old.ts"), "export const old = true;\n", "utf8");
  pool1.markCompleted("run-terminal-done");

  // Simulate daemon restart with a fresh GovernanceWorktreePool instance
  const pool2 = new GovernanceWorktreePool(repo);
  t.after(async () => {
    await pool2.disposeAll();
  });

  const boot = await pool2.recoverLeasesOnBoot();
  assert.equal(boot.rehydrated, 1);
  assert.deepEqual(boot.rehydratedRunIds, ["run-active-done"]);
  assert.equal(boot.pruned, 2);
  assert.deepEqual([...boot.prunedRunIds].sort(), ["run-active-crash", "run-terminal-done"]);

  // Incomplete & terminal worktrees were physically pruned
  assert.equal(existsSync(activeCrash.worktreePath), false);
  assert.equal(existsSync(terminalDone.worktreePath), false);

  // Completed active lease survived restart with diffs & ownedPaths intact, and lands cleanly!
  const restored = pool2.getLease("run-active-done");
  assert.ok(restored);
  assert.deepEqual(restored.filesChanged, ["src/auth/saved.ts"]);
  assert.deepEqual(restored.ownedPaths, ["src/auth/**"]);

  // Test workspace-switch cleanup: preserves completed lease on disk while pruning incomplete leases
  const tempLease = await pool2.allocate({
    runId: "run-temp-switch",
    orderId: "ord-active",
    stepId: "s4",
    attempt: 1,
  });
  assert.ok(tempLease);
  writeFileSync(join(tempLease.worktreePath, "tmp.ts"), "export const tmp = 1;\n", "utf8");

  const sw = await pool2.cleanupOnWorkspaceSwitch();
  assert.equal(sw.preserved, 1);
  assert.equal(sw.pruned, 1);
  assert.equal(existsSync(tempLease.worktreePath), false, "incomplete worktree must be pruned on workspace switch");
  assert.equal(existsSync(activeDone.worktreePath), true, "completed unlanded worktree must be preserved on switch");

  // Switching back to the workspace rehydrates run-active-done and lands it cleanly
  const pool3 = new GovernanceWorktreePool(repo);
  t.after(async () => {
    await pool3.disposeAll();
  });
  const back = await pool3.recoverLeasesOnBoot();
  assert.deepEqual(back.rehydratedRunIds, ["run-active-done"]);

  const landed = await pool3.landOrder(["ord-active"], () => lock.acquire("g-rehydrate", { mode: "write", queue: true }));
  assert.equal(landed.ok, true);
  assert.equal(readFileSync(join(repo, "src", "auth", "saved.ts"), "utf8"), "export const saved = true;\n");
});

test("GV3-quickwin: bootstrap.ts wires sharedAvailability from modelService into TeamRegistry for live load-balancer cooldown avoidance", async (t) => {
  const repo = makeGitRepo(t, "calcite-gv3-avail-");
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-gv3-agent-"));
  t.after(() => {
    rmSync(agentDir, { recursive: true, force: true });
  });

  const modelService = await CalciteModelService.create({ agentDir });
  const daemon = await createCalciteDaemon({
    workspaceDir: repo,
    agentDir,
    port: 0,
    testIsolated: true,
    governancePump: false,
    modelService,
  });
  t.after(async () => {
    await daemon.close();
  });

  // Confirm bootstrap.ts passed modelService.getAvailabilityService() into TeamRegistry
  const registryAvailability = (
    daemon.teams as unknown as { workspace?: { availability?: ReturnType<CalciteModelService["getAvailabilityService"]> } }
  ).workspace?.availability;
  assert.strictEqual(
    registryAvailability,
    modelService.getAvailabilityService(),
    "TeamRegistry.workspace.availability must be wired to sharedAvailability from bootstrap.ts",
  );

  // Trigger a real shared_quota_exhausted observation on opencode-go and verify load-balancer routes around it
  const nowMs = Date.now();
  modelService.getAvailabilityService().observeError(
    {
      providerId: "opencode-go",
      modelId: "kimi-k2.5",
      nowMs,
    },
    {
      status: 429,
      message: "weekly usage limit exceeded",
      resetAt: new Date(nowMs + 120_000).toISOString(),
    },
  );

  assert.equal(
    providerHealthFromAvailability(registryAvailability, "opencode-go", nowMs + 1_000),
    "cooldown",
  );
  assert.equal(
    providerHealthFromAvailability(registryAvailability, "deepseek", nowMs + 1_000),
    "healthy",
  );

  const selection = selectWorkerForStep({
    strategy: "least_loaded",
    requiredPrefabId: "builtin:engineer",
    candidates: [
      {
        memberRef: "worker_opencode_go",
        nodeUid: "worker_opencode_go",
        prefabId: "builtin:engineer",
        providerId: "opencode-go",
        inFlightCount: 0,
        providerHealth: providerHealthFromAvailability(registryAvailability, "opencode-go", nowMs + 1_000),
      },
      {
        memberRef: "worker_deepseek",
        nodeUid: "worker_deepseek",
        prefabId: "builtin:engineer",
        providerId: "deepseek",
        inFlightCount: 0,
        providerHealth: providerHealthFromAvailability(registryAvailability, "deepseek", nowMs + 1_000),
      },
    ],
  });
  assert.equal(selection.kind, "static");
  if (selection.kind === "static") {
    assert.equal(selection.worker.memberRef, "worker_deepseek", "load-balancer must avoid cooled-down opencode-go worker");
  }
});
