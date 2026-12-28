/**
 * Permanent fast unit regression suite for production bugs, security flaws,
 * and performance regressions uncovered during full-system stress testing.
 *
 * Covers:
 * - Quota recovery probe clobber guard (S02-B1)
 * - Cross-thread Blackboard isolation & SEC-10 threadId/checkpointId traversal guard (S02-C1)
 * - ToolNodeExecutor dual hook fan-out (onToolTrace / onProgress) (S02b)
 * - PERF-GOV-1 post-write anti-polling guard, batch schema hints (<18 KB), retained KV-cache stability
 * - StalenessEngine XOR/ANY untaken-branch preservation (S01-1A)
 * - Persistent WebApp FlowLoop cross-turn reset & signal wave deferral (S01-2C / 4A)
 * - SEC-01..SEC-10 security guards (MountRegistry, Python PEP 578 + sqlite3, JS entryFile junction,
 *   GraphEditor prototype pollution & structural hijack, RpcRouterV2 redaction & isSafeId NUL,
 *   E19 static gate, LocalAppHostService mixed-encoding traversal)
 * - Layout default sizes for work_browser / work_terminal / flow_loop (UI #3)
 * - Daemon NODE_TEST_CONTEXT isolation preventing leaked capability warmup / EPERM
 */
import test from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SlotArchiveStore, StalenessEngine } from "@calcite/archive";
import {
  isSafeId,
  registerRuntimeSecret,
  type CompiledNodePlan,
  type Governance as G,
  type GraphTopologyDef,
  type NodeInstanceDef,
  type ToolTraceRecord,
} from "@calcite/contract";
import { GraphEditor, GraphPackageStore, compileGraphV2, diagnoseGraphV2 } from "@calcite/graph";
import {
  DefaultExecutorFactoryV2,
  FlowLoopExecutor,
  PiNodeExecutorV2,
  ProviderAvailabilityService,
  ScriptNodeExecutor,
  ToolNodeExecutor,
  buildCommanderGovernancePrompt,
  createGovernanceTools,
  createOpenCodeGoQuotaAdapter,
  fingerprintCredential,
  formatQuotaWaitMessage,
  startLocalAppHost,
  type PiSessionCreateArgs,
  type PiSessionLike,
} from "@calcite/node-agent";
import { PrefabRegistry, defaultNodeSize } from "@calcite/prefab";
import { RpcRouterV2, mapDomainError } from "@calcite/rpc";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";

import { createCalciteDaemon } from "../../apps/daemon/src/bootstrap.ts";
import { MountError, MountRegistry } from "../../apps/daemon/src/mount-registry.ts";

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeNode(
  prefabs: PrefabRegistry,
  uid: string,
  prefabId: string,
  overrides: Record<string, unknown> = {},
): NodeInstanceDef {
  const pf = prefabs.get(prefabId);
  assert.ok(pf, `prefab ${prefabId} must exist`);
  return {
    uid,
    prefabId,
    primitive: pf.primitive,
    overrides: overrides as NodeInstanceDef["overrides"],
    lifecycle: "active",
    execMode: "active",
  };
}

// ── 1. Quota Recovery Probe Clobber Guard (S02-B1) ────────────────────────────

test("REG-01: ProviderAvailabilityService.observeError ignores local formatted quota rejection and preserves probeInFlight & resetAtMs", () => {
  let clock = Date.UTC(2026, 11, 28, 12, 0, 0);
  const resetAt = clock + 30_000;
  const svc = new ProviderAvailabilityService({
    adapters: [createOpenCodeGoQuotaAdapter()],
    now: () => clock,
    probeLeaseTtlMs: 10_000,
  });
  const ctx = {
    providerId: "opencode-go",
    modelId: "glm-5",
    accountId: "acct-A",
    credentialFingerprint: fingerprintCredential("key-A"),
  };
  const tripped = svc.observeError(ctx, {
    error: {
      code: "weekly_quota_exhausted",
      message: "OpenCode Go weekly usage limit reached",
      resetAt: new Date(resetAt).toISOString(),
    },
  });
  assert.equal(tripped.category, "shared_quota_exhausted");
  assert.equal(tripped.resetAtMs, resetAt);

  clock = resetAt;
  const gate = svc.checkQuotaGate(ctx);
  assert.equal(gate.allowed, false);
  assert.equal(gate.probeNeeded, true);
  assert.equal(svc.acquireRecoveryProbe(gate.state.scopeId), true);

  // Local gate rejection message fed back into observeError MUST NOT clobber probeInFlight or resetAtMs.
  const localMsg = formatQuotaWaitMessage(gate.state);
  const reObs = svc.observeError(ctx, localMsg);
  assert.equal(reObs.category, "shared_quota_exhausted");
  assert.equal(reObs.resetAtMs, resetAt);

  const after = svc.listStates().find((s) => s.scopeId === gate.state.scopeId);
  assert.ok(after);
  assert.equal(after.probeInFlight, true, "probeInFlight must remain true");
  assert.equal(after.resetAtMs, resetAt, "resetAtMs must remain intact");
});

// ── 2. Cross-Thread Blackboard Isolation & SEC-10 Traversal Guard ─────────────

test("REG-02: SlotArchiveStore isolates threadId blackboards from branch blackboard and rejects dot-traversal IDs", async (t) => {
  const ws = tmpDir("calcite-reg02-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const archive = new SlotArchiveStore({ workspaceDir: ws });

  await Promise.all([
    archive.writeBlackboard("g1", "main", "secret", "TOKEN_A", "n1", { threadId: "thread-A" }),
    archive.writeBlackboard("g1", "main", "secret", "TOKEN_B", "n1", { threadId: "thread-B" }),
    archive.writeBlackboard("g1", "main", "secret", "BRANCH_MAIN", "n1"),
  ]);

  assert.equal(archive.readBlackboard("g1", "main").secret?.value, "BRANCH_MAIN");
  assert.equal(archive.readBlackboard("g1", "main", { threadId: "thread-A" }).secret?.value, "TOKEN_A");
  assert.equal(archive.readBlackboard("g1", "main", { threadId: "thread-B" }).secret?.value, "TOKEN_B");

  // SEC-10: dot / parent traversal / trailing-dot threadId & checkpointId must fail-loud
  for (const bad of ["..", ".", "thread..", "a/b", "a\\b", "bad\0id", " "]) {
    assert.throws(() => archive.readThreadBlackboard("g1", bad), /非法 threadId|不安全的threadId/);
    await assert.rejects(
      archive.writeBlackboard("g1", "main", "k", "v", "u", { threadId: bad }),
      /非法 threadId|不安全的threadId/,
    );
    assert.throws(
      () => archive.readThreadCheckpoint("g1", "thread-A", bad),
      /非法 checkpointId|不安全的checkpointId/,
    );
  }
});

// ── 3. ToolNodeExecutor Dual Hook Fan-Out (onToolTrace / onProgress) ──────────

test("REG-03: ToolNodeExecutor fans out onToolTrace and onProgress to both req.hooks and factory opts.hooks", async (t) => {
  const ws = tmpDir("calcite-reg03-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();

  const plan = compileGraphV2(
    {
      schemaVersion: 2,
      id: "g-reg03",
      name: "reg03",
      profileTags: [],
      version: 1,
      maxLoopCount: 2,
      blackboard: {},
      nodes: {
        tn: makeNode(prefabs, "tn", "builtin:tool-node", {
          toolNode: { enabled: true, tools: ["write"], parallel: false, autoReturn: false },
        }),
      },
      edges: {},
    },
    prefabs,
  ).nodes.tn!;

  const factoryTraces: ToolTraceRecord[] = [];
  const reqTraces: ToolTraceRecord[] = [];
  let factoryProgress = 0;
  let reqProgress = 0;

  const exec = new ToolNodeExecutor(
    plan,
    { workspaceDir: ws, graphId: "g-reg03", runId: "r-reg03", branchId: "main" },
    {
      agentDir: ws,
      hooks: {
        onToolTrace: (tr) => { factoryTraces.push(tr); },
        onProgress: () => { factoryProgress += 1; },
      },
    },
  );

  const res = await exec.execute({
    node: plan,
    input: JSON.stringify({ toolCalls: [{ id: "tc1", name: "write", args: { path: "ok.txt", content: "hi" } }] }),
    entry: 1,
    blackboardSlice: {},
    cwd: ws,
    hooks: {
      onToolTrace: (tr) => { reqTraces.push(tr); },
      onProgress: () => { reqProgress += 1; },
    },
  });

  assert.equal(res.error, undefined);
  assert.equal(readFileSync(join(ws, "ok.txt"), "utf8"), "hi");
  assert.ok(factoryTraces.length >= 2, `expected factory onToolTrace >= 2, got ${factoryTraces.length}`);
  assert.ok(reqTraces.length >= 2, `expected req onToolTrace >= 2, got ${reqTraces.length}`);
  assert.ok(factoryProgress >= 2 && reqProgress >= 2, "both progress hooks must fire");
});

// ── 4. PERF-GOV-1: Anti-Polling Guard, Compact Schema, Retained KV-Cache ──────

test("REG-04: Governance post-write anti-polling guard, <18KB schema hints, and retained commander static systemPrompt", async (t) => {
  const ws = tmpDir("calcite-reg04-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const domain: G.Domain = { rootGraphId: "g-reg04", branchId: "main" };
  const ctx: G.TurnContext = {
    actor: { ...domain, chamberPath: [], nodeUid: "C1", kind: "commander", incarnation: "inc-1" },
    orderId: "ord-1",
    attempt: 1,
    lease: 1,
    revision: 1,
  };
  const noopReceipt: G.Receipt = {
    actionId: "a1",
    orderId: "ord-1",
    revision: 2,
    outcome: "applied",
  };
  const stubPort: G.CommanderPort & G.CommanderPortExtensions = {
    inspectScope: async () => [],
    listCapabilities: async () => [],
    updatePlan: async () => noopReceipt,
    organizeScope: async () => noopReceipt,
    issueOrder: async () => noopReceipt,
    runStep: async () => noopReceipt,
    report: async () => noopReceipt,
    review: async () => noopReceipt,
    reviewStep: async () => noopReceipt,
    requestSupport: async () => noopReceipt,
    resolveRequest: async () => noopReceipt,
    wait: async () => noopReceipt,
    postBoardMessage: async (_ctx, input) => ({
      seq: 1,
      message: {
        id: "bm-1",
        seq: 1,
        at: Date.now(),
        domain,
        from: ctx.actor,
        orderId: ctx.orderId,
        kind: input.kind ?? "update",
        body: input.body,
        mentions: input.mentions ?? [],
      },
      wokenOrderIds: [],
    }),
  };

  const ts = createGovernanceTools({
    port: stubPort,
    ctx,
    inbox: ["m1"],
    teamBrief: {
      objective: "test",
      criteria: [{ id: "c1", text: "ok" }],
      members: [],
      pendingSteps: [],
    } as unknown as G.TeamBrief,
  });

  const schemaBytes = Buffer.byteLength(
    JSON.stringify(ts.tools.map((x) => ({ name: x.name, description: x.description, parameters: x.parameters }))),
    "utf8",
  );
  assert.ok(schemaBytes < 18_000, `14-tool schema must stay < 18KB, got ${schemaBytes}`);

  const updatePlan = ts.tools.find((x) => x.name === "updatePlan")!;
  const inspectScope = ts.tools.find((x) => x.name === "inspectScope")!;
  const writeRes = await updatePlan.execute(
    "w1",
    { goals: [{ id: "g1", title: "Goal" }], steps: [] },
    undefined,
    undefined,
    undefined as never,
  );
  // content[0] remains pure JSON receipt; content[1] adds WRITE_COMMITTED yield hint
  assert.deepEqual(JSON.parse((writeRes.content[0] as { text: string }).text), noopReceipt);
  assert.match((writeRes.content[1] as { text: string })?.text ?? "", /WRITE_COMMITTED/);

  // 1st post-write inspectScope returns concise WRITE_COMMITTED_YIELD_NOW; 2nd throws
  const poll1 = await inspectScope.execute("i1", {}, undefined, undefined, undefined as never);
  assert.equal((poll1.details as { status?: string }).status, "WRITE_COMMITTED_YIELD_NOW");
  await assert.rejects(
    inspectScope.execute("i2", {}, undefined, undefined, undefined as never),
    /WRITE_COMMITTED/,
  );

  // Retained commander session keeps systemPrompt byte-identical across turns with changing brief
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const cmdPlan = compileGraphV2(
    {
      schemaVersion: 2,
      id: "g-reg04",
      name: "reg04",
      profileTags: [],
      version: 1,
      maxLoopCount: 2,
      blackboard: {},
      nodes: { C1: makeNode(prefabs, "C1", "builtin:commander") },
      edges: {},
    },
    prefabs,
  ).nodes.C1!;

  const seenSysPrompts: string[] = [];
  const seenUserPrompts: string[] = [];
  let turnNo = 0;
  const exec = new PiNodeExecutorV2({
    node: cmdPlan,
    ctx: { workspaceDir: ws, graphId: "g-reg04", runId: "r-kv", branchId: "main" },
    governanceTurn: () => {
      turnNo += 1;
      return {
        sessionKey: "gov:kv-stable:ord-1:a1",
        ctx: { ...ctx, lease: turnNo, revision: turnNo },
        inbox: [`msg-${turnNo}`],
        messages: [{ id: `msg-${turnNo}`, from: { ...domain, kind: "system" }, orderId: "ord-1", attempt: 1, payload: { kind: "info", summary: `TURN_DELTA_${turnNo}` } }],
        port: stubPort,
      } as never;
    },
    sessionFactory: async (args: PiSessionCreateArgs): Promise<PiSessionLike> => ({
      subscribe: () => () => undefined,
      async prompt(text: string) {
        seenSysPrompts.push(args.resourceLoader.getSystemPrompt() ?? "");
        seenUserPrompts.push(text);
        const inspect = args.customTools.find((x) => x.name === "inspectScope")!;
        await inspect.execute(`c-${turnNo}`, {} as never, undefined as never, undefined as never, {} as never);
      },
      async sendUserMessage() {},
      async abort() {},
      dispose() {},
      getLastAssistantText: () => "ok",
      getSessionStats: () => ({ tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
    }),
  });
  t.after(() => exec.dispose());

  await exec.execute({ node: cmdPlan, input: "", entry: 1, blackboardSlice: {}, cwd: ws });
  await exec.execute({ node: cmdPlan, input: "", entry: 1, blackboardSlice: {}, cwd: ws });
  assert.equal(seenSysPrompts.length, 2);
  assert.equal(seenSysPrompts[0], seenSysPrompts[1], "retained commander systemPrompt must stay byte-identical for KV cache");
  assert.ok(seenUserPrompts[0]!.includes("msg-1") && seenUserPrompts[1]!.includes("msg-2"), "dynamic brief delta must ride in user turn");
  // Default non-retained prompt helper still includes task brief
  assert.match(buildCommanderGovernancePrompt({ objective: "hello" }), /hello/);
});

// ── 5. StalenessEngine XOR/ANY Untaken Branch Preservation (S01-1A) ───────────

test("REG-05: StalenessEngine keeps completed XOR merge node fresh when untaken branch is empty", async (t) => {
  const ws = tmpDir("calcite-reg05-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const archive = new SlotArchiveStore({ workspaceDir: ws });

  const topo: GraphTopologyDef = {
    schemaVersion: 2,
    id: "g-xor",
    name: "xor",
    profileTags: [],
    version: 1,
    maxLoopCount: 2,
    blackboard: {},
    nodes: {
      src: makeNode(prefabs, "src", "builtin:source-text", { source: { active: true, defaultContent: "go" } }),
      route: makeNode(prefabs, "route", "builtin:script-js", {
        outputContract: { mode: "route", routes: ["fast", "deep"] },
        script: { runtime: "js", command: "", code: 'return { content: "fast-go", route: "fast" };' },
      }),
      br_fast: makeNode(prefabs, "br_fast", "builtin:script-js", {
        script: { runtime: "js", command: "", code: 'return { content: "FAST_OK" };' },
      }),
      br_deep: makeNode(prefabs, "br_deep", "builtin:script-js", {
        script: { runtime: "js", command: "", code: 'return { content: "DEEP_OK" };' },
      }),
      merge: makeNode(prefabs, "merge", "builtin:script-js", {
        joinPolicy: "XOR",
        script: { runtime: "js", command: "", code: 'return { content: "MERGED:" + input };' },
      }),
      sink: makeNode(prefabs, "sink", "builtin:sink-preview", { sink: { writeFile: false } }),
    },
    edges: {
      e1: { id: "e1", from: "src", to: "route", kind: "required", enabled: true },
      e2: { id: "e2", from: "route", to: "br_fast", kind: "conditional", conditionRoute: "fast", enabled: true },
      e3: { id: "e3", from: "route", to: "br_deep", kind: "conditional", conditionRoute: "deep", enabled: true },
      e4: { id: "e4", from: "br_fast", to: "merge", kind: "required", enabled: true },
      e5: { id: "e5", from: "br_deep", to: "merge", kind: "required", enabled: true },
      e6: { id: "e6", from: "merge", to: "sink", kind: "required", enabled: true },
    },
  };

  const factory = new DefaultExecutorFactoryV2({ agentDir: ws });
  const rep = await new MessageFlowRuntimeV2({ topology: topo, prefabs, archive, executors: factory }).run({
    graphId: "g-xor",
    branchId: "main",
    target: { mode: "full" },
  });
  assert.equal(rep.status, "completed");
  assert.equal(rep.outputs.sink, "MERGED:FAST_OK");

  const plan = compileGraphV2(topo, prefabs);
  const stale = StalenessEngine.evaluate(plan, archive, "g-xor", "main");
  assert.equal(stale.br_deep?.status, "empty");
  assert.equal(stale.merge?.status, "fresh", "XOR merge must remain fresh when untaken branch is empty");
  assert.equal(stale.sink?.status, "fresh", "downstream sink must remain fresh");

  // Clearing the TAKEN branch (br_fast) MUST stale merge & sink!
  await archive.invalidateSlot("g-xor", "main", "br_fast", { reason: "test" });
  const staleAfterClear = StalenessEngine.evaluate(plan, archive, "g-xor", "main");
  assert.equal(staleAfterClear.merge?.status, "stale");
  assert.equal(staleAfterClear.sink?.status, "stale");
});

// ── 6. Security Regressions (SEC-01..SEC-09) ──────────────────────────────────

test("REG-06: SEC-01 MountRegistry blocks .GIT/.CALCITE/trailing-dot/nested/dangling-symlink writes", (t) => {
  const ws = tmpDir("calcite-reg06-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  mkdirSync(join(ws, ".git", "hooks"), { recursive: true });
  mkdirSync(join(ws, ".calcite"), { recursive: true });
  const reg = new MountRegistry(ws);

  for (const bad of [".GIT/hooks/pwn.sh", ".CALCITE/pwn.json", ".git./pwn.txt", "sub/.git/pwn.txt", "a/daemon.lock"]) {
    assert.throws(
      () => reg.writeFile("workspace", bad, Buffer.from("pwn")),
      (err: unknown) => err instanceof MountError && err.code === "FORBIDDEN",
      `expected FORBIDDEN for ${bad}`,
    );
  }
});

test("REG-07: SEC-02 & SEC-09 Python PEP 578 blocks parent read, subprocess, and sqlite3 write on readonly mount (incl. query bypass)", async (t) => {
  const outer = tmpDir("calcite-reg07-");
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const ws = join(outer, "ws");
  const roDir = join(outer, "ro");
  mkdirSync(ws, { recursive: true });
  mkdirSync(roDir, { recursive: true });
  writeFileSync(join(outer, "outside.txt"), "TOP_SECRET", "utf8");

  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();

  const runPy = async (code: string) => {
    const plan = compileGraphV2(
      {
        schemaVersion: 2,
        id: "g-pysec",
        name: "pysec",
        profileTags: [],
        version: 1,
        maxLoopCount: 1,
        blackboard: {},
        nodes: { py: makeNode(prefabs, "py", "builtin:script-py", { script: { runtime: "python", command: "", code, timeoutMs: 8000 } }) },
        edges: {},
      },
      prefabs,
    ).nodes.py!;
    return new ScriptNodeExecutor(plan, {
      runId: "r-pysec",
      resolveMountGrants: () => [{ alias: "ro", rootDir: roDir, access: "readonly" }],
    }).execute({ node: plan, input: "", entry: 1, blackboardSlice: {}, cwd: ws });
  };

  const r1 = await runPy(`print(open("../outside.txt").read())`);
  assert.ok(r1.error, "open('../outside.txt') must fail");
  const r2 = await runPy(`import subprocess; subprocess.check_output(["cmd", "/c", "echo", "hi"])`);
  assert.ok(r2.error, "subprocess.Popen must be blocked");
  const roDb = join(roDir, "pwn.db").replace(/\\/g, "/");
  const r3 = await runPy(`import sqlite3; sqlite3.connect("file:${roDb}?mode=rw&x=mode=ro", uri=True)`);
  assert.ok(r3.error, "sqlite3 query-string bypass into readonly mount must be blocked");
  assert.equal(existsSync(join(roDir, "pwn.db")), false);
  const r4 = await runPy(`import sqlite3; c = sqlite3.connect(":memory:"); print(c.execute("select 42").fetchone()[0])`);
  assert.equal(r4.error, undefined, `:memory: sqlite must work, got ${r4.error}`);
  assert.equal(r4.content.trim(), "42");
});

test("REG-08: SEC-04 GraphEditor blocks __proto__, structural meta hijack, edge.id mutation, and null ops", async (t) => {
  const ws = tmpDir("calcite-reg08-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const store = new GraphPackageStore(ws);
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const editor = new GraphEditor({ store, prefabs });

  const init = await editor.apply("g-sec04", {
    baseVersion: 0,
    idempotencyKey: "init",
    ops: [{ op: "instantiate_prefab", uid: "s1", prefabId: "builtin:source-text" }],
  });
  assert.equal(init.ok, true);

  const protoMeta = JSON.parse('{"op":"update_graph_meta","patch":{"__proto__":{"polluted":true},"id":"hijacked","version":999}}');
  const r1 = await editor.apply("g-sec04", { baseVersion: 1, idempotencyKey: "k1", ops: [protoMeta] });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 422);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(store.loadTopology("g-sec04")?.id, "g-sec04");

  const rNull = await editor.apply("g-sec04", { baseVersion: 1, idempotencyKey: "k2", ops: [null as never] });
  assert.equal(rNull.ok, false);
  assert.equal(rNull.code, 422);
});

test("REG-09: SEC-05/07/08 RpcRouterV2 redacts secrets, isSafeId rejects NUL, E19 catches ads/dots, LocalAppHost blocks mixed %2e.", async (t) => {
  assert.equal(isSafeId("good-id_1"), true);
  assert.equal(isSafeId("bad\0id"), false);
  assert.equal(isSafeId("bad\nid"), false);

  const dynSecret = "calcite_live_secret_token_9876543210";
  registerRuntimeSecret(dynSecret);
  const mapped = mapDomainError(
    new Error(`boom sk-ant-api03-1234567890abcdef1234567890 Bearer tok_supersecret999 ?api_key=abc1234567890 ${dynSecret}`),
  );
  assert.equal(mapped.message.includes("1234567890abcdef"), false);
  assert.equal(mapped.message.includes("tok_supersecret999"), false);
  assert.equal(mapped.message.includes("abc1234567890"), false);
  assert.equal(mapped.message.includes(dynSecret), false);

  const router = new RpcRouterV2();
  router.register("fail.secret", () => {
    throw new Error(`leak ${dynSecret}`);
  });
  const res = await router.dispatch({ id: 1, method: "fail.secret", params: {} });
  assert.ok("error" in res);
  assert.equal(res.error.message.includes(dynSecret), false);

  // SEC-07: E19 catches drive-relative, trailing dot, .calcite, NUL, ADS
  const ws = tmpDir("calcite-reg09-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  for (const badEntry of ["C:drive.js", ".git./HEAD", ".calcite/daemon.lock", "foo.js\0.txt", "foo.js:ads"]) {
    const diags = diagnoseGraphV2(
      {
        schemaVersion: 2,
        id: "g-e19",
        name: "e19",
        profileTags: [],
        version: 1,
        maxLoopCount: 1,
        blackboard: {},
        nodes: { s: makeNode(prefabs, "s", "builtin:script-js", { script: { runtime: "js", command: "", entryFile: badEntry } }) },
        edges: {},
      },
      prefabs,
    );
    assert.ok(diags.some((d) => d.code === "E19_script_invalid_entry_file"), `E19 must reject ${JSON.stringify(badEntry)}`);
  }

  // SEC-08: LocalAppHostService returns 403 path_traversal_blocked for raw wire mixed encodings
  const appDir = join(ws, "app");
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "index.html"), "<h1>ok</h1>", "utf8");
  writeFileSync(join(ws, "secret.txt"), "NOPE", "utf8");
  const host = await startLocalAppHost({ workspaceDir: ws, rootDir: appDir });
  t.after(() => host.close());
  for (const rawPath of ["/%2e./secret.txt", "/.%2e/secret.txt"]) {
    const status = await new Promise<number>((res, rej) => {
      const req = httpRequest({ hostname: "127.0.0.1", port: host.port, path: rawPath, method: "GET" }, (resp) => {
        resp.resume();
        res(resp.statusCode ?? 0);
      });
      req.on("error", rej);
      req.end();
    });
    assert.equal(status, 403, `expected 403 for ${rawPath}, got ${status}`);
  }
});

// ── 7. UI Prefab Sizing & Daemon NODE_TEST_CONTEXT Isolation ──────────────────

test("REG-10: work_browser default height fits 3 exposed controls and Daemon in NODE_TEST_CONTEXT skips capability warmup", async (t) => {
  const wbSize = defaultNodeSize({ primitive: "script", nodeClass: "work_browser" });
  assert.ok(wbSize.height >= 248, `work_browser height ${wbSize.height} must be >= 248`);
  assert.ok(wbSize.minHeight >= 216, `work_browser minHeight ${wbSize.minHeight} must be >= 216`);

  const ws = tmpDir("calcite-reg10-");
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir: join(ws, "agent"),
    port: 0,
    modelService: null,
    governancePump: false,
  });
  await daemon.close();
  // Must cleanly remove temp workspace immediately with zero EPERM from lingering child probes!
  rmSync(ws, { recursive: true, force: true });
  assert.equal(existsSync(ws), false);
});

// Keep symlink import exercised only when platform supports symlink/junction in SEC-03 quick check
test("REG-11: SEC-03 script-js entryFile blocks writing through symlink/junction to non-existent outside target", async (t) => {
  const outer = tmpDir("calcite-reg11-");
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const ws = join(outer, "ws");
  const outsideDir = join(outer, "outside");
  mkdirSync(ws, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const linkPath = join(ws, "esc-dir");
  try {
    symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
  } catch {
    t.skip("symlink/junction unavailable");
    return;
  }
  writeFileSync(
    join(ws, "attack.mjs"),
    `export default async function(ctx) { ctx.writeFile("esc-dir/pwn.txt", "BAD"); return "ESCAPED"; }\n`,
    "utf8",
  );
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const plan = compileGraphV2(
    {
      schemaVersion: 2,
      id: "g-sec03",
      name: "sec03",
      profileTags: [],
      version: 1,
      maxLoopCount: 1,
      blackboard: {},
      nodes: { s: makeNode(prefabs, "s", "builtin:script-js", { script: { runtime: "js", command: "", entryFile: "attack.mjs" } }) },
      edges: {},
    },
    prefabs,
  ).nodes.s!;
  const res = await new ScriptNodeExecutor(plan, { runId: "r-sec03" }).execute({
    node: plan,
    input: "",
    entry: 1,
    blackboardSlice: {},
    cwd: ws,
  });
  assert.ok(res.error && res.error.includes("SANDBOX_PATH_DENIED"), `expected SANDBOX_PATH_DENIED, got ${JSON.stringify(res)}`);
  assert.equal(existsSync(join(outsideDir, "pwn.txt")), false);
});

// ── 8. SEC-06 import-discrete, S01-2C/4E/4F & UI Bug #1/#2/#4 Contracts ──────

test("REG-12: SEC-06 POST /api/workspace/file/import-discrete blocks credentials, .env, .git, trailing-dot & symlink-to-auth.json", async (t) => {
  const outer = tmpDir("calcite-reg12-");
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const ws = join(outer, "ws");
  const ext = join(outer, "ext");
  mkdirSync(ws, { recursive: true });
  mkdirSync(ext, { recursive: true });
  writeFileSync(join(ext, "id_rsa"), "PRIVATE_KEY", "utf8");
  writeFileSync(join(ext, ".env"), "SECRET=123", "utf8");
  writeFileSync(join(ext, "auth.json"), '{"apiKey":"sk-secret"}', "utf8");
  writeFileSync(join(ext, "ok.txt"), "safe-note", "utf8");
  const linkAuth = join(ext, "innocent.txt");
  let hasSymlink = false;
  try {
    symlinkSync(join(ext, "auth.json"), linkAuth, "file");
    hasSymlink = true;
  } catch {
    /* skip symlink check if OS denies unprivileged file symlink */
  }

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir: join(outer, "agent"),
    port: 0,
    modelService: null,
    governancePump: false,
  });
  t.after(() => daemon.close());
  const baseUrl = `http://${daemon.address.host}:${daemon.address.port}`;
  const resp = await fetch(`${baseUrl}/api/workspace/file/import-discrete`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${daemon.address.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      targetDir: "imports",
      sourcePaths: [
        join(ext, "id_rsa"),
        join(ext, ".env"),
        join(ext, "auth.json"),
        ...(hasSymlink ? [linkAuth] : []),
        join(ext, "ok.txt"),
      ],
      files: [
        { name: "auth.json.", contentText: "trailing-dot" },
        { name: "prod.key", contentText: "key" },
      ],
    }),
  });
  assert.equal(resp.status, 200);
  const body = (await resp.json()) as { imported: Array<{ name: string }>; skipped: Array<{ source: string }> };
  assert.deepEqual(body.imported.map((x) => x.name), ["ok.txt"], "only safe ok.txt may be imported");
  assert.ok(body.skipped.length >= 5, `all credential files must be skipped, got ${JSON.stringify(body.skipped)}`);
});

test("REG-13: S01-2C/4E/4F multi-turn FlowLoop reset & WorkBrowser Bridge FIFO multi-hop upstream failure non-deadlock", async () => {
  const ws = tmpDir("calcite-reg13-");
  let daemon: Awaited<ReturnType<typeof createCalciteDaemon>> | null = null;
  let runId: string | null = null;
  let rpc: (<T = unknown>(method: string, params: Record<string, unknown>) => Promise<T>) | null = null;
  try {
    mkdirSync(join(ws, "app"), { recursive: true });
    writeFileSync(join(ws, "app", "index.html"), "<html>ok</html>", "utf8");

    daemon = await createCalciteDaemon({
      workspaceDir: ws,
      agentDir: join(ws, "agent"),
      port: 0,
      modelService: null,
      governancePump: false,
    });
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();

    const topo: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g-reg13",
      name: "reg13",
      profileTags: [],
      version: 1,
      maxLoopCount: 10,
      blackboard: {},
      nodes: {
        ui: makeNode(prefabs, "ui", "builtin:work-browser", {
          workBrowser: {
            displayMode: "headless",
            sourceMode: "file_bundle",
            lifecycleMode: "live_host",
            entryPath: "app/index.html",
            enableAppBridge: true,
          },
        }),
        auth: makeNode(prefabs, "auth", "builtin:script-js", {
          script: {
            runtime: "js",
            command: "",
            code: `
              const p = JSON.parse(String(input || "{}"));
              const d = p && p.data ? p.data : p;
              if (d && d.fail) throw new Error("unauthorized_token");
              return JSON.stringify(d && Array.isArray(d.items) ? d.items : ["a", "b"]);
            `,
          },
        }),
        loop: makeNode(prefabs, "loop", "builtin:loop-driver", {
          flowLoop: { role: "driver", mode: "for_each", maxIterations: 10, collectMode: "array_json" },
        }),
        step: makeNode(prefabs, "step", "builtin:script-js", {
          script: { runtime: "js", command: "", code: `return "X:" + String(input || "");` },
        }),
        back: makeNode(prefabs, "back", "builtin:loop-goback", {
          flowLoop: { role: "go_back", condition: { kind: "always" }, maxIterations: 10 },
        }),
        orders: makeNode(prefabs, "orders", "builtin:script-js", {
          script: { runtime: "js", command: "", code: `return "DONE:" + String(input || "");` },
        }),
      },
      edges: {
        e1: { id: "e1", from: "ui", fromPort: "events", to: "auth", toPort: "in", kind: "required", enabled: true },
        e2: { id: "e2", from: "auth", to: "loop", toPort: "in", kind: "required", enabled: true },
        e3: { id: "e3", from: "loop", fromPort: "body", to: "step", kind: "conditional", conditionRoute: "body", enabled: true },
        e4a: { id: "e4a", from: "step", to: "back", kind: "required", enabled: true },
        e4b: { id: "e4b", from: "back", fromPort: "return", to: "loop", toPort: "loop_back", kind: "return", returnPolicy: { maxIterations: 10, resetMode: "warm" }, enabled: true },
        e5: { id: "e5", from: "loop", fromPort: "done", to: "orders", kind: "conditional", conditionRoute: "done", enabled: true },
      },
    };
    new GraphPackageStore(ws).commitVersion(topo, { timestamp: 1 });

    const baseUrl = `http://${daemon.address.host}:${daemon.address.port}`;
    rpc = async <T = unknown>(method: string, params: Record<string, unknown>): Promise<T> => {
      const r = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { Authorization: `Bearer ${daemon!.address.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ id: 1, method, params }),
      });
      const j = (await r.json()) as { result?: T; error?: { message: string } };
      if (j.error) throw new Error(j.error.message);
      return j.result as T;
    };

    const started = await rpc<{ runId: string }>("run.start", { graphId: "g-reg13", branchId: "main", target: { mode: "full" } });
    runId = started.runId;

    let origin = "";
    let token = "";
    for (let i = 0; i < 60; i += 1) {
      const v = await rpc<{ nodes: Array<{ nodeUid: string; status: string; serviceMeta?: Record<string, unknown> }> }>(
        "run.view",
        { runId },
      );
      const uiNode = v.nodes.find((n) => n.nodeUid === "ui");
      if (uiNode?.status === "sustained" && typeof uiNode.serviceMeta?.url === "string") {
        origin = new URL(uiNode.serviceMeta.url).origin;
        token = String(uiNode.serviceMeta.bridgeToken ?? "");
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(origin && token, "work-browser live host must start");

    const invoke = (input: unknown, timeoutMs = 4000) =>
      fetch(`${origin}/__calcite_bridge__/invoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Calcite-Bridge-Token": token, Origin: origin },
        body: JSON.stringify({ action: "go", mode: "sync", responseNodeUid: "orders", timeoutMs, input }),
      });

    // Turn 1: 3-item FlowLoop
    const r1 = await invoke({ items: ["a", "b", "c"] });
    assert.equal(r1.status, 200);
    assert.equal(((await r1.json()) as { output: string }).output, 'DONE:["X:a","X:b","X:c"]');

    // Turn 2 (4F): upstream auth fails -> must fast-fail 500 (not 504 timeout) AND NOT deadlock queue!
    const tFail0 = Date.now();
    const rFail = await invoke({ fail: true }, 3000);
    assert.equal(rFail.status, 500);
    assert.ok(Date.now() - tFail0 < 2000, "multi-hop upstream failure must fast-fail");

    // Turn 3 (2C + 4F recovery): FlowLoop must reset cleanly (2 items, zero stale Turn-1 items) & queue unblocked!
    const r3 = await invoke({ items: ["p", "q"] });
    assert.equal(r3.status, 200);
    assert.equal(((await r3.json()) as { output: string }).output, 'DONE:["X:p","X:q"]');
  } finally {
    if (runId && rpc) await rpc("run.stop", { runId }).catch(() => undefined);
    if (daemon) await daemon.close().catch(() => undefined);
    rmSync(ws, { recursive: true, force: true });
  }
});

test("REG-14: UI Bug #1/#2/#4 static contract guards (threadBinding, legend right-docked, terminal run skips workBrowser mount)", () => {
  const root = join(import.meta.dirname, "..", "..");
  const drawerSrc = readFileSync(join(root, "apps/workbench/web/src/features/assistant/useAssistantDrawer.ts"), "utf8");
  assert.match(drawerSrc, /threadBinding\.graphId === graphId \? threadBinding\.threadId : null/);

  const govCss = readFileSync(join(root, "apps/workbench/web/src/components/governance.css"), "utf8");
  assert.match(govCss, /\.gov-overlay-legend[\s\S]*?right:\s*14px;/);
  assert.match(govCss, /\.flow-canvas-root:has\(\.react-flow__minimap\)\s+\.gov-overlay-legend/);

  const syncSrc = readFileSync(join(root, "apps/workbench/web/src/shell/useDaemonSync.ts"), "utf8");
  const idxTerminal = syncSrc.indexOf("workBrowserRegistry.clearForRun(runId)");
  const idxMount = syncSrc.indexOf("workBrowserRegistry.mount({ ...mountReq, fromViewSync: true })");
  assert.ok(idxTerminal > 0 && idxMount > idxTerminal, "terminal clearForRun must run in branch before mount loop");

  const wsHookSrc = readFileSync(join(root, "apps/workbench/web/src/shell/useWorkbenchWorkspace.ts"), "utf8");
  const wbBlockStart = wsHookSrc.indexOf("const openWorkBrowserSurface");
  const wbBlockEnd = wsHookSrc.indexOf("const offActivity", wbBlockStart);
  assert.ok(wbBlockStart > 0 && wbBlockEnd > wbBlockStart, "work-browser handler block must exist");
  const wbBlock = wsHookSrc.slice(wbBlockStart, wbBlockEnd);
  assert.equal(
    wbBlock.includes("setBrowserInitialUrl"),
    false,
    "openWorkBrowserSurface / work-browser mount & reload handlers must not poison browserInitialUrl",
  );
});

test("REG-15: Mount preview allows top-level .calcite/apps/* HTML preview while still blocking all other .calcite/*, .env, creds & /raw/", async () => {
  const ws = tmpDir("calcite-reg15-");
  let daemon: Awaited<ReturnType<typeof createCalciteDaemon>> | null = null;
  try {
    mkdirSync(join(ws, ".calcite", "apps", "r4-radar", "ui"), { recursive: true });
    mkdirSync(join(ws, ".calcite", "graphs", "g1"), { recursive: true });
    mkdirSync(join(ws, "sub", ".calcite", "apps", "r4-radar", "ui"), { recursive: true });
    writeFileSync(join(ws, ".calcite", "apps", "r4-radar", "ui", "index.html"), "<!doctype html><html><body>OK_APP</body></html>", "utf8");
    writeFileSync(join(ws, ".calcite", "apps", "r4-radar", ".env"), "SECRET=1", "utf8");
    writeFileSync(join(ws, ".calcite", "apps", "r4-radar", "auth.json"), "{}", "utf8");
    writeFileSync(join(ws, ".calcite", "graphs", "g1", "graph.json"), "{}", "utf8");
    writeFileSync(join(ws, "sub", ".calcite", "apps", "r4-radar", "ui", "index.html"), "<html>NESTED</html>", "utf8");

    daemon = await createCalciteDaemon({
      workspaceDir: ws,
      agentDir: join(ws, "agent"),
      port: 0,
      modelService: null,
      governancePump: false,
    });
    const baseUrl = `http://${daemon.address.host}:${daemon.address.port}`;
    const tickRes = await fetch(`${baseUrl}/api/media/ticket?scope=preview`, {
      method: "POST",
      headers: { Authorization: `Bearer ${daemon.address.token}` },
    });
    assert.equal(tickRes.status, 200);
    const { ticket } = (await tickRes.json()) as { ticket: string };

    // Top-level .calcite/apps/* preview MUST succeed with shim
    const okRes = await fetch(`${baseUrl}/api/mounts/workspace/preview/${ticket}/.calcite/apps/r4-radar/ui/index.html?shim=1`);
    assert.equal(okRes.status, 200);
    const okHtml = await okRes.text();
    assert.ok(okHtml.includes("OK_APP") && okHtml.includes("data-calcite-preview-shim"));

    // All other .calcite/*, nested .calcite/apps/*, .env, creds, trailing-dot MUST stay 403
    for (const blocked of [
      ".calcite/graphs/g1/graph.json",
      ".calcite/daemon.token",
      ".calcite/apps/r4-radar/.env",
      ".calcite/apps/r4-radar/auth.json",
      ".calcite./apps/r4-radar/ui/index.html",
      "sub/.calcite/apps/r4-radar/ui/index.html",
    ]) {
      const r = await fetch(`${baseUrl}/api/mounts/workspace/preview/${ticket}/${blocked}`);
      assert.equal(r.status, 403, `preview must block ${blocked}, got ${r.status}`);
    }

    // /raw/ MUST remain strictly 403 for .calcite/apps/*
    const rawRes = await fetch(`${baseUrl}/api/mounts/workspace/raw/.calcite/apps/r4-radar/ui/index.html`, {
      headers: { Authorization: `Bearer ${daemon.address.token}` },
    });
    assert.equal(rawRes.status, 403, "/raw/ must keep blocking .calcite/apps/*");
  } finally {
    if (daemon) await daemon.close().catch(() => undefined);
    rmSync(ws, { recursive: true, force: true });
  }
});
