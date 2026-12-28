/**
 * Route B Stage 1 · `pool:codex` Supervised Diffusion, ExternalAgent Worktree Isolation,
 * `ownedPaths` Pre-Land Gate, `evaluateMechanicalChecks` Four-Eyes Assurance, and
 * Authenticated Daemon `/api/plugins*` HTTP Endpoints.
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
} from "@calcite/contract";
import { createCalciteDaemon, WorkspaceWriteLock } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import { ExternalAgentExecutor } from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { RPC_V2_METHODS } from "@calcite/rpc";
import { EphemeralWorkerPool } from "../../apps/daemon/src/governance/ephemeral-pool.ts";
import {
  normalizePoolPrefabAlias,
  parsePoolRef,
  poolPrefabFromAssignee,
  selectWorkerForStep,
} from "../../apps/daemon/src/governance/load-balancer.ts";
import { evaluateMechanicalChecks } from "../../apps/daemon/src/governance/mechanical-assurance.ts";
import { EphemeralWorkerExecutor } from "../../apps/daemon/src/governance/runtime/ephemeral-executor.ts";
import { GovernanceEventBridge } from "../../apps/daemon/src/governance/runtime/event-bridge.ts";
import { GovernanceModelController } from "../../apps/daemon/src/governance/runtime/model-fallback.ts";
import { CommanderSessionPool } from "../../apps/daemon/src/governance/runtime/session-pool.ts";
import type { GovernanceRuntimeDeps } from "../../apps/daemon/src/governance/runtime/types.ts";
import { GovernanceWorktreePool } from "../../apps/daemon/src/governance/worktree-pool.ts";

const TEST_TOKEN = "stage1-plugin-http-secret-token";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeGitRepo(t: { after(fn: () => void): void }, prefix = "calcite-stage1-"): string {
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
  writeFileSync(join(dir, "src", "auth", "login.ts"), "export const auth = true;\n", "utf8");
  writeFileSync(join(dir, "src", "billing", "charge.ts"), "export const fee = 10;\n", "utf8");
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "Calcite Stage1 Test"]);
  git(dir, ["config", "user.email", "stage1@example.com"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "initial commit"]);
  return dir;
}

function writeMockCodexCliScript(dir: string): string {
  const scriptPath = join(dir, "mock-codex-cli.mjs");
  writeFileSync(
    scriptPath,
    [
      'import { writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const mode = process.env.MOCK_CODEX_MODE || "auth_edit";',
      'const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'if (mode === "auth_edit") {',
      '  emit({ type: "item.started", item: { id: "cmd_1", type: "command_execution", command: "pnpm typecheck" } });',
      '  writeFileSync(join(process.cwd(), "src", "auth", "login.ts"), "export const auth = true;\\nexport const codex = 1;\\n", "utf8");',
      '  emit({ type: "item.completed", item: { id: "fc_1", type: "file_change", status: "completed", changes: [{ path: "src/auth/login.ts", kind: "update" }] } });',
      '  emit({ type: "item.completed", item: { id: "cmd_1", type: "command_execution", command: "pnpm typecheck", status: "completed", exit_code: 0, aggregated_output: "0 errors" } });',
      '  emit({ type: "item.completed", item: { id: "msg_1", type: "agent_message", text: "Updated src/auth/login.ts and pnpm typecheck passed." } });',
      '  emit({ type: "turn.completed", usage: { input_tokens: 120, output_tokens: 45, cached_input_tokens: 30 } });',
      '} else if (mode === "outside_owned") {',
      '  writeFileSync(join(process.cwd(), "src", "billing", "charge.ts"), "export const fee = 9999;\\n", "utf8");',
      '  emit({ type: "item.completed", item: { id: "fc_2", type: "file_change", status: "completed", changes: [{ path: "src/billing/charge.ts", kind: "update" }] } });',
      '  emit({ type: "item.completed", item: { id: "msg_2", type: "agent_message", text: "Modified src/billing/charge.ts." } });',
      '} else if (mode === "verify_upstream") {',
      '  emit({ type: "item.started", item: { id: "cmd_v1", type: "command_execution", command: "node --test tests/auth.test.ts" } });',
      '  emit({ type: "item.completed", item: { id: "cmd_v1", type: "command_execution", command: "node --test tests/auth.test.ts", status: "completed", exit_code: 0, aggregated_output: "ℹ tests 4\\nℹ pass 4\\nℹ fail 0\\n" } });',
      '  emit({ type: "item.completed", item: { id: "msg_v1", type: "agent_message", text: "Verified auth changes via node --test (4/4 pass)." } });',
      '}',
    ].join("\n"),
    "utf8",
  );
  return scriptPath;
}

function makeCodexSwarmGraph(graphId: string): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: graphId,
    name: "Codex Diffusion Swarm",
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    blackboard: {},
    edges: {},
    nodes: {
      cmd_lead: {
        uid: "cmd_lead",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "Codex Lead",
          authority: { role: "commander", commanderId: "cmd_lead", level: 1 },
          commander: {
            diffusionPolicy: { strategy: "least_loaded", maxConcurrency: 4 },
          },
        },
      },
      codex_1: {
        uid: "codex_1",
        primitive: "worker",
        prefabId: "builtin:agent-codex",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "Codex Static 1",
          authority: { role: "worker", ownerCommanderId: "cmd_lead" },
          snapshotBeforeRun: false,
        },
      },
      eng_1: {
        uid: "eng_1",
        primitive: "worker",
        prefabId: "builtin:engineer",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "Engineer 1",
          authority: { role: "worker", ownerCommanderId: "cmd_lead" },
          snapshotBeforeRun: false,
        },
      },
    },
  };
}

test("Stage1-1: pool:codex normalizes to builtin:agent-codex across parsePoolRef, selectWorkerForStep, and Team runStep diffusion", async (t) => {
  assert.equal(normalizePoolPrefabAlias("codex"), "builtin:agent-codex");
  assert.equal(normalizePoolPrefabAlias("CODEX"), "builtin:agent-codex");
  assert.equal(normalizePoolPrefabAlias("agent-codex"), "builtin:agent-codex");
  assert.deepEqual(parsePoolRef("pool:codex"), { prefabId: "builtin:agent-codex" });
  assert.deepEqual(parsePoolRef("pool:builtin:agent-codex"), { prefabId: "builtin:agent-codex" });
  assert.equal(
    poolPrefabFromAssignee({
      rootGraphId: "g",
      branchId: "main",
      kind: "worker",
      chamberPath: [],
      nodeUid: "pool",
      incarnation: "pool:codex",
    }),
    "builtin:agent-codex",
  );

  // Static routing selects idle builtin:agent-codex worker over unrelated engineer
  const staticPick = selectWorkerForStep({
    requiredPrefabId: "codex",
    strategy: "least_loaded",
    allowEphemeralBurst: true,
    candidates: [
      { memberRef: "m_eng", nodeUid: "eng_1", prefabId: "builtin:engineer", inFlightCount: 0, providerHealth: "healthy" },
      { memberRef: "m_codex", nodeUid: "codex_1", prefabId: "builtin:agent-codex", inFlightCount: 0, providerHealth: "healthy" },
    ],
  });
  assert.equal(staticPick.kind, "static");
  if (staticPick.kind === "static") {
    assert.equal(staticPick.worker.nodeUid, "codex_1");
  }

  // When static codex worker is saturated, spills over to ephemeral builtin:agent-codex burst
  const burstPick = selectWorkerForStep({
    requiredPrefabId: "codex",
    strategy: "least_loaded",
    allowEphemeralBurst: true,
    saturationThreshold: 1,
    candidates: [
      { memberRef: "m_codex", nodeUid: "codex_1", prefabId: "builtin:agent-codex", inFlightCount: 1, providerHealth: "healthy" },
    ],
  });
  assert.equal(burstPick.kind, "ephemeral_burst");
  if (burstPick.kind === "ephemeral_burst") {
    assert.equal(burstPick.prefabId, "builtin:agent-codex");
  }

  // End-to-end Team plan + runStep with `pool:codex` dispatches to idle static codex_1 & spills over to ephemeral burst
  const repo = makeGitRepo(t, "calcite-stage1-pool-");
  const graphId = "g-stage1-codex-pool";
  const domain: G.Domain = { rootGraphId: graphId, branchId: "main" };
  new GraphPackageStore(repo).commitVersion(makeCodexSwarmGraph(graphId), { timestamp: 1 });
  const staticHolders: Array<() => void> = [];
  const ephemeralCalls: Array<{ stepId: string; prefabId: string; workerId: string }> = [];

  const daemon = await createCalciteDaemon({
    workspaceDir: repo,
    port: 0,
    testIsolated: true,
    governancePump: false,
    modelService: null,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute() {
            await new Promise<void>((resolve) => staticHolders.push(resolve));
            return { content: `static-codex-ok:${node.uid}` };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    },
  });
  t.after(async () => {
    while (staticHolders.length > 0) staticHolders.shift()!();
    await daemon.close();
  });

  daemon.teams.setEphemeralExecutor(async (req) => {
    ephemeralCalls.push({ stepId: req.stepId, prefabId: req.spec.prefabId, workerId: req.workerId });
    return {
      status: "completed",
      runId: req.runId,
      output: { content: `ephemeral-codex-ok:${req.stepId}:${req.workerId}` },
    };
  });

  const team = await daemon.teams.forDomain(domain);
  const criteria: G.Order["criteria"] = [{ id: "C1", text: "Complete via Codex pool" }];
  const policy: Omit<G.Policy, "revision"> = {
    allowedPrefabIds: ["builtin:commander", "builtin:agent-codex", "builtin:engineer"],
    allowCreation: true,
    allowDelegation: true,
    humanFinalReview: false,
  };
  team.issue(
    "root-codex",
    "th-codex-pool",
    "cmd_lead",
    "Diffuse task across pool:codex",
    criteria,
    { costMicros: 0, maxNodes: 6, maxDepth: 2, parallelism: 4, maxAttempts: 3, maxIdleTurns: 6 },
    undefined,
    policy,
  );

  let dispatchedAssignees: Record<string, string> = {};
  await team.dispatch(async (turn) => {
    const p = await turn.port.updatePlan({ ...turn.ctx, actionId: "p-codex" }, {
      goals: [{ id: "cg1", title: "Codex work" }],
      steps: [
        { id: "s_codex_1", goalId: "cg1", needs: [], expected: "Implement feature 1", assigneeRef: "pool:codex" },
        { id: "s_codex_2", goalId: "cg1", needs: [], expected: "Implement feature 2", assigneeRef: "pool:codex" },
      ],
    });
    const r1 = await turn.port.runStep(
      { ...turn.ctx, revision: p.revision, actionId: "run-c1" },
      "s_codex_1",
      { mode: "run_single_node", memberRef: "pool:codex" },
    );
    await turn.port.runStep(
      { ...turn.ctx, revision: r1.revision, actionId: "run-c2" },
      "s_codex_2",
      { mode: "run_single_node", memberRef: "pool:codex" },
    );

    const snap = team.snapshot().orders.get("root-codex")!;
    dispatchedAssignees = Object.fromEntries(
      snap.steps.map((s) => [
        s.id,
        "incarnation" in s.assignee ? `${s.assignee.nodeUid}|${s.assignee.incarnation}` : "other",
      ]),
    );
  });

  assert.ok(
    dispatchedAssignees.s_codex_1?.startsWith("codex_1|"),
    `first pool:codex step must route to idle static codex_1, got ${dispatchedAssignees.s_codex_1}`,
  );
  assert.ok(
    dispatchedAssignees.s_codex_2?.includes("|ephemeral:builtin:agent-codex"),
    `second pool:codex step must burst to ephemeral builtin:agent-codex, got ${dispatchedAssignees.s_codex_2}`,
  );

  for (let i = 0; i < 10; i++) {
    while (staticHolders.length > 0) staticHolders.shift()!();
    await team.recover();
    const s2 = team.snapshot().orders.get("root-codex")!.steps.find((s) => s.id === "s_codex_2")!;
    if (s2.status === "review") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(
    ephemeralCalls.some((c) => c.stepId === "s_codex_2" && c.prefabId === "builtin:agent-codex"),
    "second pool:codex step must execute via EphemeralWorkerPool with prefabId=builtin:agent-codex",
  );
});

test("Stage1-2: EphemeralWorkerExecutor runs ExternalAgentExecutor (mocked codex-jsonl) in isolated Git Worktree with ownedPaths pre-land gate & mechanical four-eyes assurance", async (t) => {
  const repo = makeGitRepo(t, "calcite-stage1-codex-wt-");
  const scriptDir = mkdtempSync(join(tmpdir(), "calcite-stage1-codex-bin-"));
  t.after(() => rmSync(scriptDir, { recursive: true, force: true }));
  const mockCodexScript = writeMockCodexCliScript(scriptDir);

  const pool = new GovernanceWorktreePool(repo);
  const lock = new WorkspaceWriteLock();
  t.after(async () => {
    await pool.disposeAll();
  });

  const prefabs = new PrefabRegistry({ workspaceDir: repo });
  prefabs.loadAll();
  const ephemeralPool = new EphemeralWorkerPool();
  let clock = 5_000;
  const now = () => (clock += 100);
  const sessionPool = new CommanderSessionPool(now);
  const eventBridge = new GovernanceEventBridge({ timelineDir: join(repo, ".calcite", "timeline"), now });

  let currentMockMode = "auth_edit";
  const codexFactory: ExecutorFactoryV2 = {
    create: async (plan, ctx) => {
      const patchedPlan = {
        ...plan,
        config: {
          ...plan.config,
          externalAgent: {
            ...(plan.config.externalAgent ?? { enabled: true, protocol: "codex-jsonl" as const, command: "codex" }),
            enabled: true,
            command: process.execPath,
            argsTemplate: [mockCodexScript, "--sandbox", "{{sandboxMode}}", "--model", "{{model}}", "{{prompt}}"],
            env: { MOCK_CODEX_MODE: currentMockMode },
          },
        },
      };
      const inner = new ExternalAgentExecutor(patchedPlan, ctx);
      return {
        nodeUid: inner.nodeUid,
        execute: (req) => inner.execute({ ...req, node: patchedPlan }),
        reset: () => inner.reset(),
        refresh: () => inner.refresh(),
        dispose: () => inner.dispose(),
      };
    },
  };

  const deps = {
    workspaceDir: () => repo,
    prefabs: () => prefabs,
    executorFactory: () => codexFactory,
    enabled: false,
  } as unknown as GovernanceRuntimeDeps;
  const runner = new EphemeralWorkerExecutor({
    deps,
    now,
    eventBridge,
    modelController: new GovernanceModelController({ deps, getThreadModelOverride: () => undefined }),
    sessionPool,
  });

  // (a) Truthful Codex edit inside ownedPaths -> isolated worktree, real diffSummary, mechanical PASS
  currentMockMode = "auth_edit";
  const coderWrittenAt = now();
  const resOk = await runner.execute({
    domain: { rootGraphId: "g-s1", branchId: "main" },
    orderId: "ord-codex-ok",
    stepId: "s-auth",
    attempt: 1,
    actionId: "act-c-ok",
    runId: "run-codex-ok",
    workerId: "eph_codex_coder",
    spec: {
      prefabId: "builtin:agent-codex",
      label: "Codex Auth Coder",
      ownedPaths: ["src/auth/**"],
    },
    goal: "Update auth login module",
    writable: false, // Even if caller didn't recognize codex as writable, externalAgent.sandboxMode=workspace-write allocates worktree!
    worktreePool: pool,
    ephemeralPool,
    allowedPrefabIds: new Set(["builtin:agent-codex"]),
  });
  assert.equal(resOk.status, "completed", `Codex run failed: ${resOk.error}`);
  assert.ok(resOk.worktreePath && resOk.worktreePath !== repo, "Codex must run in isolated worktree");
  assert.deepEqual(resOk.diffSummary?.filesChanged, ["src/auth/login.ts"]);
  assert.equal(resOk.verificationEvidence?.command, "pnpm typecheck");
  assert.equal(resOk.verificationEvidence?.exitCode, 0);
  assert.equal(resOk.assurance, "correlated");
  assert.equal(readFileSync(join(repo, "src", "auth", "login.ts"), "utf8"), "export const auth = true;\n", "main repo untouched before land");

  const mechOk = evaluateMechanicalChecks({
    verificationEvidence: resOk.verificationEvidence,
    content: resOk.content,
  });
  assert.equal(mechOk.status, "pass");
  assert.equal(mechOk.passed, true);

  // (b) Independent Codex verifier verifying upstream coder artifact via `node --test` -> FOUR-EYES ATTESTED!
  currentMockMode = "verify_upstream";
  const resVerify = await runner.execute({
    domain: { rootGraphId: "g-s1", branchId: "main" },
    orderId: "ord-codex-ok",
    stepId: "s-verify",
    attempt: 1,
    actionId: "act-c-verify",
    runId: "run-codex-verify",
    workerId: "eph_codex_verifier",
    spec: {
      prefabId: "builtin:agent-codex",
      label: "Codex Independent Verifier",
    },
    goal: "Verify auth module",
    upstreamRunIds: ["run-codex-ok"],
    upstreamArtifacts: [
      { path: "src/auth/login.ts", version: 1, producerNodeUid: "eph_codex_coder", writtenAt: coderWrittenAt },
    ],
    worktreePool: pool,
    ephemeralPool,
    allowedPrefabIds: new Set(["builtin:agent-codex"]),
  });
  assert.equal(resVerify.status, "completed", `Codex verifier failed: ${resVerify.error}`);
  assert.equal(resVerify.verificationEvidence?.command, "node --test tests/auth.test.ts");
  assert.equal(resVerify.verificationEvidence?.exitCode, 0);
  assert.equal(resVerify.assurance, "attested", "independent Codex verifier running node --test must reach four-eyes attested");

  // (c) Codex edit OUTSIDE ownedPaths (`src/billing/charge.ts` when ownedPaths=["src/auth/**"]) -> blocked by pre-land gate!
  currentMockMode = "outside_owned";
  const resOutside = await runner.execute({
    domain: { rootGraphId: "g-s1", branchId: "main" },
    orderId: "ord-codex-viol",
    stepId: "s-viol",
    attempt: 1,
    actionId: "act-c-viol",
    runId: "run-codex-viol",
    workerId: "eph_codex_viol",
    spec: {
      prefabId: "builtin:agent-codex",
      label: "Codex Rogue",
      ownedPaths: ["src/auth/**"],
    },
    goal: "Touch auth only",
    worktreePool: pool,
    ephemeralPool,
    allowedPrefabIds: new Set(["builtin:agent-codex"]),
  });
  assert.equal(resOutside.status, "completed");
  assert.deepEqual(resOutside.diffSummary?.filesChanged, ["src/billing/charge.ts"]);

  const acquireMain = () => lock.acquire("g-s1:main", { mode: "write", queue: true });
  const landBlocked = await pool.land("run-codex-viol", acquireMain);
  assert.equal(landBlocked.ok, false);
  if (!landBlocked.ok) {
    assert.equal(landBlocked.code, "OUTSIDE_OWNED_PATHS");
    assert.deepEqual(landBlocked.conflicts, ["src/billing/charge.ts"]);
  }
  assert.equal(readFileSync(join(repo, "src", "billing", "charge.ts"), "utf8"), "export const fee = 10;\n");

  // Truthful order lands cleanly!
  const landOk = await pool.land("run-codex-ok", acquireMain);
  assert.equal(landOk.ok, true);
  assert.match(readFileSync(join(repo, "src", "auth", "login.ts"), "utf8"), /codex = 1/);
});

test("Stage1-3: Authenticated daemon /api/plugins* endpoints (list, trust, import-vscode-mcp, import-vscode-theme) + 401/403 guards + RPC_V2_METHODS===253", async (t) => {
  assert.equal(RPC_V2_METHODS.length, 253, "RPC_V2_METHODS discovery count must remain 253");

  const repo = makeGitRepo(t, "calcite-stage1-http-");

  // Seed a workspace plugin requiring high-risk trust + a .vscode/mcp.json file
  const customPluginDir = join(repo, ".calcite", "plugins", "demo-exec");
  mkdirSync(customPluginDir, { recursive: true });
  writeFileSync(
    join(customPluginDir, "calcite-plugin.json"),
    JSON.stringify({
      id: "workspace:demo-exec",
      name: "Demo Exec Plugin",
      version: "0.1.0",
      apiVersion: "1",
      permissions: ["exec", "fs:write"],
    }, null, 2),
    "utf8",
  );
  mkdirSync(join(repo, ".vscode"), { recursive: true });
  writeFileSync(
    join(repo, ".vscode", "mcp.json"),
    JSON.stringify({
      servers: {
        "local-fs": {
          type: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
        },
        "remote-docs": {
          type: "http",
          url: "https://mcp.example.com/v1",
          headers: { Authorization: "Bearer ${env:MY_MCP_TOKEN}" },
        },
      },
    }, null, 2),
    "utf8",
  );

  const daemon = await createCalciteDaemon({
    workspaceDir: repo,
    port: 0,
    token: TEST_TOKEN,
    testIsolated: true,
    governancePump: false,
    modelService: null,
  });
  t.after(async () => {
    await daemon.close();
  });

  const base = `http://${daemon.address.host}:${daemon.address.port}`;
  const authHeaders = {
    Authorization: `Bearer ${TEST_TOKEN}`,
    "Content-Type": "application/json",
    Connection: "close",
  };

  // 1) Unauthenticated requests MUST receive 401 on all 4 endpoints
  for (const [method, endpoint] of [
    ["GET", "/api/plugins"],
    ["POST", "/api/plugins/trust"],
    ["POST", "/api/plugins/import-vscode-mcp"],
    ["POST", "/api/plugins/import-vscode-theme"],
  ] as const) {
    const res = await fetch(`${base}${endpoint}`, {
      method,
      headers: { "Content-Type": "application/json", Connection: "close" },
      ...(method === "POST" ? { body: "{}" } : {}),
    });
    assert.equal(res.status, 401, `${method} ${endpoint} must reject unauthenticated requests with 401`);
  }

  // Bad Origin MUST receive 403
  const badOriginRes = await fetch(`${base}/api/plugins`, {
    headers: { ...authHeaders, Origin: "https://evil.example" },
  });
  assert.equal(badOriginRes.status, 403);

  // 2) GET /api/plugins returns builtin:codex-agent (with probe) + untrusted workspace:demo-exec
  const listRes = await fetch(`${base}/api/plugins`, { headers: authHeaders });
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as {
    ok: boolean;
    plugins: Array<{
      manifest: { id: string };
      source: string;
      trusted: boolean;
      requiresTrust: boolean;
      probes?: Record<string, { command: string; available: boolean }>;
    }>;
  };
  assert.equal(listBody.ok, true);
  const codexPlugin = listBody.plugins.find((p) => p.manifest.id === "builtin:codex-agent");
  const demoPlugin = listBody.plugins.find((p) => p.manifest.id === "workspace:demo-exec");
  assert.ok(codexPlugin, "builtin:codex-agent must be discovered");
  assert.equal(codexPlugin.source, "builtin");
  assert.equal(codexPlugin.trusted, true);
  assert.ok(codexPlugin.probes?.codex, "codex runtime probe must be included");
  assert.ok(demoPlugin, "workspace:demo-exec must be discovered");
  assert.equal(demoPlugin.requiresTrust, true);
  assert.equal(demoPlugin.trusted, false);

  // 3) POST /api/plugins/trust persists workspace trust allowlist cleanly
  const trustRes = await fetch(`${base}/api/plugins/trust`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ pluginId: "workspace:demo-exec", trusted: true }),
  });
  assert.equal(trustRes.status, 200);
  const trustBody = (await trustRes.json()) as { ok: boolean; trusted: boolean };
  assert.equal(trustBody.ok, true);
  assert.equal(trustBody.trusted, true);
  assert.equal(existsSync(join(repo, ".calcite", "plugins", "trust.json")), true);

  const listAfterTrust = (await (await fetch(`${base}/api/plugins`, { headers: authHeaders })).json()) as typeof listBody;
  assert.equal(listAfterTrust.plugins.find((p) => p.manifest.id === "workspace:demo-exec")?.trusted, true);

  // Unknown plugin returns 404
  const unknownTrust = await fetch(`${base}/api/plugins/trust`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ pluginId: "missing:plugin", trusted: true }),
  });
  assert.equal(unknownTrust.status, 404);

  // 4) POST /api/plugins/import-vscode-mcp parses .vscode/mcp.json & applies into live ToolsMcpRegistry
  const traversalRes = await fetch(`${base}/api/plugins/import-vscode-mcp`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ path: "../outside.json" }),
  });
  assert.ok(traversalRes.status === 400 || traversalRes.status === 403, "path traversal must be blocked");

  const mcpRes = await fetch(`${base}/api/plugins/import-vscode-mcp`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ apply: true }),
  });
  assert.equal(mcpRes.status, 200);
  const mcpBody = (await mcpRes.json()) as {
    ok: boolean;
    sourceFormat: string;
    servers: Array<{ id: string; unresolvedPlaceholders?: string[] }>;
    applied: boolean;
    appliedCount: number;
    appliedIds: string[];
  };
  assert.equal(mcpBody.ok, true);
  assert.equal(mcpBody.sourceFormat, "vscode_servers");
  assert.equal(mcpBody.servers.length, 2);
  assert.equal(mcpBody.applied, true);
  assert.equal(mcpBody.appliedCount, 2);
  assert.deepEqual([...mcpBody.appliedIds].sort(), ["local-fs", "remote-docs"]);
  assert.deepEqual(
    mcpBody.servers.find((s) => s.id === "remote-docs")?.unresolvedPlaceholders,
    ["${env:MY_MCP_TOKEN}"],
  );

  // Verify live ToolsMcpRegistry received the imported servers via tools.list RPC
  const toolsListRes = await daemon.router.dispatch({ id: "chk-tools", method: "tools.list", params: {} });
  assert.ok("result" in toolsListRes);
  const mcpList = (toolsListRes.result as { mcpServers: Array<{ id: string }> }).mcpServers;
  assert.ok(mcpList.some((s) => s.id === "local-fs"));
  assert.ok(mcpList.some((s) => s.id === "remote-docs"));

  // 5) POST /api/plugins/import-vscode-theme converts VS Code color theme JSON into Calcite CSS tokens
  const themeRes = await fetch(`${base}/api/plugins/import-vscode-theme`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      content: JSON.stringify({
        name: "Calcite Midnight",
        type: "dark",
        colors: {
          "editor.background": "#12141a",
          "sideBar.background": "#181b22",
          "editor.foreground": "#e6edf3",
          "button.background": "#2f81f7",
          "panel.border": "#30363d",
        },
      }),
    }),
  });
  assert.equal(themeRes.status, 200);
  const themeBody = (await themeRes.json()) as {
    ok: boolean;
    name: string;
    scheme: string;
    mappedCount: number;
    tokens: Record<string, string>;
  };
  assert.equal(themeBody.ok, true);
  assert.equal(themeBody.name, "Calcite Midnight");
  assert.equal(themeBody.scheme, "dark");
  assert.ok(themeBody.mappedCount >= 5);
  assert.equal(themeBody.tokens["--bg"], "#12141a");
  assert.equal(themeBody.tokens["--accent"], "#2f81f7");
});
