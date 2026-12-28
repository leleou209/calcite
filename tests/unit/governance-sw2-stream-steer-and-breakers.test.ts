/**
 * Wave SW-2 (Part C) Verification Suite:
 * 1. Real-time Commander SSE streaming on graph channel (`governance_turn_started`,
 *    `governance_turn_delta`, `governance_tool_call`, `governance_turn_finished`) with
 *    `seq: 0` ephemeral delivery and ZERO writes to `commits.jsonl`.
 * 2. `governance.steer` RPC fail-closed validation (`identityGuard`, `exactKeys`, domain/order checks),
 *    live mid-flight steering (`steerGovernanceSession`), queued steering injection & immediate pump wake,
 *    preserving `router.listMethods() === RPC_V2_METHODS`.
 * 3. Credential-scoped quota isolation: `shared_quota_exhausted` on provider A blocks only provider A
 *    while a sibling commander on healthy provider B continues pumping uninterrupted; ordered
 *    `fallbackModels` switches and logs in `TurnTimeline` on quota/rate-limit errors.
 * 4. Local step rework cap (`maxStepReworks = 3`, overridable on order limits) rejects infinite
 *    `runStep ↔ reviewStep(rework)` loops with a `support` escalation hint, plus `updatePlan`
 *    cannot erase `reworkCount`; Swarm bounded worker defaults in `run-budget.ts`.
 * 5. Persistent commander session key (`gov:<hash>:<orderId>:a<attempt>`) reuses the live in-memory
 *    Pi session across turns of identical `(orderId, attempt)` and disposes cleanly on attempt bump
 *    or order stop/pause; `detectStalledSubtrees` flags stalled `waiting-child` parents.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalJson,
  sha256Hex,
  type CompiledNodePlan,
  type Governance as G,
  type GraphTopologyDef,
  type NodeInstanceDef,
  type NodeRequestV2,
} from "@calcite/contract";
import {
  authorityDigest,
  createScopeKernel,
  GraphPackageStore,
  memberAddress,
  prefabRevisionHash,
} from "@calcite/graph";
import {
  PiNodeExecutorV2,
  ProviderAvailabilityService,
  type PiSessionCreateArgs,
  type PiSessionLike,
  type ProviderQuotaAdapter,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { RPC_V2_METHODS } from "@calcite/rpc";
import { createCalciteDaemon } from "@calcite/daemon";
import { fixedTeamPort, type StepWithDelegationBrief } from "../../apps/daemon/src/governance/commander-port.ts";
import { edit } from "../../apps/daemon/src/governance/order.ts";
import {
  DEFAULT_MANAGED_RUN_BUDGET,
  SWARM_BOUNDED_RUN_DEFAULTS,
  resolveManagedRunBudget,
  resolveSwarmManagedRunBudget,
} from "../../apps/daemon/src/governance/run-budget.ts";
import { batch, openStore } from "../../apps/daemon/src/governance/store.ts";

const TOKEN = "sw2-part-c-token";
const criteria: G.Order["criteria"] = [{ id: "proof", text: "verifiable artifact" }];
const basePolicy: Omit<G.Policy, "revision"> = {
  allowedPrefabIds: ["builtin:reader", "builtin:commander"],
  allowCreation: false,
  allowDelegation: true,
  humanFinalReview: false,
};

function makeDualCommanderGraph(
  graphId: string,
  extra?: {
    cmdA?: Record<string, unknown>;
    cmdB?: Record<string, unknown>;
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
          ...(extra?.cmdA ?? {}),
        },
      },
      B: {
        uid: "B",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          authority: { role: "commander", commanderId: "B", level: 1 },
          ...(extra?.cmdB ?? {}),
        },
      },
      wA: {
        uid: "wA",
        primitive: "worker",
        prefabId: "builtin:reader",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "wA",
          authority: { role: "worker", ownerCommanderId: "A" },
          tools: [],
          toolMode: "none",
          snapshotBeforeRun: false,
        },
      },
      wB: {
        uid: "wB",
        primitive: "worker",
        prefabId: "builtin:reader",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "wB",
          authority: { role: "worker", ownerCommanderId: "B" },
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

function commitsFilePath(ws: string, domain: G.Domain): string {
  const hash = sha256Hex(JSON.stringify([domain.rootGraphId, domain.branchId]));
  return join(ws, ".calcite", "governance", "v1", hash, "commits.jsonl");
}

function makePlanNode(uid: string): CompiledNodePlan {
  return {
    uid,
    primitive: "worker",
    execMode: "active",
    prefabId: "builtin:commander",
    config: {
      label: uid,
      persona: "commander",
      tools: ["read"],
      toolMode: "readwrite",
      outputContract: { mode: "text" },
      authority: { role: "commander", commanderId: uid, level: 1 },
    } as unknown as CompiledNodePlan["config"],
    configHash: `hash-${uid}`,
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
  };
}

function makeFakePort(orderId: string, calls: Array<{ method: string; lease: number }>): G.CommanderPort {
  const makeReceipt = (actionId: string): G.Receipt => ({
    actionId,
    orderId,
    revision: 2,
    outcome: "applied",
  });
  return {
    inspectScope: async (ctx) => {
      calls.push({ method: "inspectScope", lease: ctx.lease });
      return [];
    },
    listCapabilities: async (ctx) => {
      calls.push({ method: "listCapabilities", lease: ctx.lease });
      return [];
    },
    updatePlan: async (ctx) => {
      calls.push({ method: "updatePlan", lease: ctx.lease });
      return makeReceipt(ctx.actionId);
    },
    organizeScope: async (ctx) => {
      calls.push({ method: "organizeScope", lease: ctx.lease });
      return makeReceipt(ctx.actionId);
    },
    issueOrder: async (ctx) => {
      calls.push({ method: "issueOrder", lease: ctx.lease });
      return makeReceipt(ctx.actionId);
    },
    runStep: async (ctx) => {
      calls.push({ method: "runStep", lease: ctx.lease });
      return makeReceipt(ctx.actionId);
    },
    report: async (ctx) => {
      calls.push({ method: "report", lease: ctx.lease });
      return makeReceipt(ctx.actionId);
    },
    review: async (ctx) => {
      calls.push({ method: "review", lease: ctx.lease });
      return makeReceipt(ctx.actionId);
    },
    reviewStep: async (ctx) => {
      calls.push({ method: "reviewStep", lease: ctx.lease });
      return makeReceipt(ctx.actionId);
    },
    requestSupport: async (ctx) => {
      calls.push({ method: "requestSupport", lease: ctx.lease });
      return makeReceipt(ctx.actionId);
    },
    resolveRequest: async (ctx) => {
      calls.push({ method: "resolveRequest", lease: ctx.lease });
      return makeReceipt(ctx.actionId);
    },
    wait: async (ctx) => {
      calls.push({ method: "wait", lease: ctx.lease });
      return makeReceipt(ctx.actionId);
    },
  };
}

// ── 1. Real-Time Commander Streaming on Graph SSE (Zero commits.jsonl Pollution) ──

test("SW-2(1): live governance_turn_started / delta / tool_call / finished emit on graph SSE channel with seq=0 and zero commits.jsonl writes", { timeout: 20_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw2-stream-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-sw2-stream-agent-"));
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const domain: G.Domain = { rootGraphId: "stream-graph", branchId: "main" };
  new GraphPackageStore(ws).commitVersion(makeDualCommanderGraph(domain.rootGraphId), { timestamp: 1 });

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    modelService: null,
    governancePump: false,
    piSessionFactory: async (args: PiSessionCreateArgs): Promise<PiSessionLike> => {
      const listeners = new Set<(ev: unknown) => void>();
      let lastText = "";
      return {
        subscribe(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        async prompt() {
          for (const fn of listeners) {
            fn({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Analyzing scope..." } });
          }
          for (const fn of listeners) {
            fn({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "inspectScope", args: {} });
          }
          const inspectTool = args.customTools.find((tool) => tool.name === "inspectScope");
          assert.ok(inspectTool, "commander session must have inspectScope tool");
          await inspectTool.execute("tc-1", {} as never, undefined as never, undefined as never, {} as never);
          for (const fn of listeners) {
            fn({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "inspectScope", isError: false, durationMs: 12, result: { ok: true } });
          }
          for (const fn of listeners) {
            fn({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: " Plan ready." } });
            fn({
              type: "message_end",
              message: {
                role: "assistant",
                model: "mock-commander-v1",
                usage: { input: 120, output: 45, cacheRead: 30, cacheWrite: 0, cost: { total: 0.002 } },
              },
            });
          }
          lastText = "Analyzing scope... Plan ready.";
        },
        async sendUserMessage() {},
        async abort() {},
        dispose() {},
        getLastAssistantText: () => lastText,
        getSessionStats: () => ({ tokens: { input: 120, output: 45, cacheRead: 30, cacheWrite: 0 }, cost: 0.002 }),
      };
    },
  });
  t.after(() => daemon.close());

  const graphEvents: Array<{ seq: number; type: string; ephemeral?: boolean; data?: Record<string, unknown> }> = [];
  const unsub = daemon.eventHub.subscribeGraph(domain.rootGraphId, (ev) => {
    graphEvents.push(ev as unknown as { seq: number; type: string; ephemeral?: boolean; data?: Record<string, unknown> });
  });
  t.after(() => unsub());

  const team = await daemon.teams.forDomain(domain);
  team.issue("ord-stream", "thread-1", "A", "Verify live SSE telemetry", criteria, { costMicros: 0 }, Date.now() + 300_000, basePolicy);

  await team.dispatch(async (turn) => {
    await (daemon.governance as unknown as {
      handleTurn(d: G.Domain, tr: typeof turn, tm: typeof team): Promise<void>;
    }).handleTurn(domain, turn, team);
  }, 1);

  const startedEv = graphEvents.find((e) => e.type === "governance_turn_started");
  const deltaEvs = graphEvents.filter((e) => e.type === "governance_turn_delta");
  const toolStartEv = graphEvents.find((e) => e.type === "governance_tool_call" && e.data?.phase === "start");
  const toolEndEv = graphEvents.find((e) => e.type === "governance_tool_call" && e.data?.phase === "end");
  const finishedEv = graphEvents.find((e) => e.type === "governance_turn_finished");

  assert.ok(startedEv, "must emit governance_turn_started on graph channel");
  assert.equal(startedEv!.seq, 0);
  assert.equal(startedEv!.ephemeral, true);
  assert.equal(startedEv!.data?.orderId, "ord-stream");
  assert.equal(startedEv!.data?.attempt, 1);

  assert.ok(deltaEvs.length >= 1, "must emit governance_turn_delta on graph channel");
  assert.ok(deltaEvs.every((e) => e.seq === 0 && e.ephemeral === true));
  const combinedDelta = deltaEvs.map((e) => String(e.data?.delta ?? "")).join("");
  assert.match(combinedDelta, /Analyzing scope/);
  assert.match(combinedDelta, /Plan ready/);

  assert.ok(toolStartEv, "must emit governance_tool_call start");
  assert.equal(toolStartEv!.seq, 0);
  assert.equal(toolStartEv!.data?.toolName, "inspectScope");
  assert.ok(toolEndEv, "must emit governance_tool_call end");
  assert.equal(toolEndEv!.seq, 0);
  assert.equal(toolEndEv!.data?.toolName, "inspectScope");
  assert.equal(toolEndEv!.data?.ok, true);

  assert.ok(finishedEv, "must emit governance_turn_finished");
  assert.equal(finishedEv!.seq, 0);
  assert.equal(finishedEv!.data?.orderId, "ord-stream");
  assert.equal(finishedEv!.data?.outcome, "ok");
  assert.equal(finishedEv!.data?.inputTokens, 120);
  assert.equal(finishedEv!.data?.outputTokens, 45);
  assert.equal(finishedEv!.data?.estimatedUsd, 0.002);
  assert.equal(typeof finishedEv!.data?.durationMs, "number");

  // Verify ZERO streaming delta/tool telemetry polluted commits.jsonl
  const commitsPath = commitsFilePath(ws, domain);
  assert.equal(existsSync(commitsPath), true);
  const commitsRaw = readFileSync(commitsPath, "utf8");
  assert.doesNotMatch(commitsRaw, /governance_turn_delta|governance_turn_started|governance_tool_call|governance_turn_finished/);
  assert.doesNotMatch(commitsRaw, /Analyzing scope\.\.\./);
});

// ── 2. governance.steer RPC Validation, Queued Injection, Live Steering & Pump Wake ──

test("SW-2(2): governance.steer RPC enforces fail-closed guards, keeps RPC_V2_METHODS intact, supports live & queued steering, and wakes waiting orders", { timeout: 20_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw2-steer-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-sw2-steer-agent-"));
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const domain: G.Domain = { rootGraphId: "steer-graph", branchId: "main" };
  new GraphPackageStore(ws).commitVersion(makeDualCommanderGraph(domain.rootGraphId), { timestamp: 1 });

  const receivedPrompts: string[] = [];
  const liveSteers: string[] = [];
  let releaseInFlight!: () => void;
  let markInFlight!: () => void;
  const inFlightReady = new Promise<void>((resolve) => { markInFlight = resolve; });
  let turnIndex = 0;

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    modelService: null,
    governancePump: false,
    piSessionFactory: async (args: PiSessionCreateArgs): Promise<PiSessionLike> => {
      return {
        subscribe: () => () => {},
        async prompt(text: string) {
          turnIndex += 1;
          receivedPrompts.push(text);
          if (turnIndex === 1) {
            const inspectTool = args.customTools.find((tool) => tool.name === "inspectScope");
            const planTool = args.customTools.find((tool) => tool.name === "updatePlan");
            assert.ok(inspectTool && planTool);
            const scopeRes = await inspectTool.execute("tc-1", {} as never, undefined as never, undefined as never, {} as never) as { content: Array<{ text?: string }> };
            const scope = JSON.parse(scopeRes.content[0]?.text ?? "{}") as { members?: Array<{ memberRef: string; key: { nodeUid: string } }> };
            const worker = scope.members?.find((m) => m.key.nodeUid === "wA");
            assert.ok(worker, "commander A must see worker wA");
            await planTool.execute("tc-plan", {
              goals: [{ id: "g1", title: "Deliver steered plan" }],
              steps: [{ id: "s1", goalId: "g1", needs: [], expected: "unit tests first", assigneeRef: worker!.memberRef }],
            } as never, undefined as never, undefined as never, {} as never);
            return;
          }
          if (turnIndex === 2) {
            markInFlight();
            await new Promise<void>((resolve) => { releaseInFlight = resolve; });
            const inspectTool = args.customTools.find((tool) => tool.name === "inspectScope");
            if (inspectTool) {
              await inspectTool.execute("tc-2", {} as never, undefined as never, undefined as never, {} as never);
            }
          }
        },
        async sendUserMessage() {},
        async steer(text: string) {
          liveSteers.push(text);
        },
        async abort() {},
        dispose() {},
        getLastAssistantText: () => `turn-${turnIndex}-ok`,
        getSessionStats: () => ({ tokens: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
      } as PiSessionLike;
    },
  });
  t.after(() => {
    releaseInFlight?.();
    return daemon.close();
  });

  const base = `http://127.0.0.1:${daemon.address.port}`;

  // RPC_V2_METHODS discovery invariant untouched (no extra method leaked into listMethods)
  const listRes = await rpc(base, "system.list_methods");
  assert.equal(listRes.status, 200);
  assert.deepEqual(
    listRes.body.result,
    RPC_V2_METHODS.filter((m) => !m.startsWith("model.")),
  );

  const threadRes = await rpc(base, "assistant.create_thread", { graphId: domain.rootGraphId, title: "steer" });
  assert.equal(threadRes.status, 200);
  const threadId = threadRes.body.result.threadId as string;

  const team = await daemon.teams.forDomain(domain);
  team.issue("ord-steer", threadId, "A", "Handle steering directives", criteria, { costMicros: 0 }, Date.now() + 300_000, basePolicy);

  // Fail-closed identity guard -> 403
  const forged = await rpc(base, "governance.steer", {
    ...domain,
    orderId: "ord-steer",
    message: "focus on tests",
    actor: "spoofed",
  });
  assert.equal(forged.status, 403);

  // Unknown extra field -> 422 (exactKeys)
  const extraKey = await rpc(base, "governance.steer", {
    ...domain,
    orderId: "ord-steer",
    message: "focus on tests",
    priority: "urgent",
  });
  assert.equal(extraKey.status, 422);

  // Blank message -> 422
  const blankMsg = await rpc(base, "governance.steer", {
    ...domain,
    orderId: "ord-steer",
    message: "   ",
  });
  assert.equal(blankMsg.status, 422);

  // Missing order -> 404
  const missingOrd = await rpc(base, "governance.steer", {
    ...domain,
    orderId: "no-such-order",
    message: "hello",
  });
  assert.equal(missingOrd.status, 404);

  // (a) Queue steer when order is NOT currently executing -> queued & injected on next commander turn
  const queuedRes = await rpc(base, "governance.steer", {
    ...domain,
    orderId: "ord-steer",
    message: "Prioritize unit tests before refactoring",
  });
  assert.equal(queuedRes.status, 200, JSON.stringify(queuedRes.body));
  assert.equal(queuedRes.body.result.delivered, "queued");
  assert.equal(queuedRes.body.result.queuedCount, 1);
  assert.equal(daemon.governance.peekPendingSteers("ord-steer").length, 1);

  await team.dispatch(async (turn) => {
    await (daemon.governance as unknown as {
      handleTurn(d: G.Domain, tr: typeof turn, tm: typeof team): Promise<void>;
    }).handleTurn(domain, turn, team);
  }, 1);

  assert.equal(receivedPrompts.length, 1);
  assert.match(receivedPrompts[0]!, /Prioritize unit tests before refactoring/, "queued steer must be injected into next commander turn prompt");
  assert.equal(daemon.governance.peekPendingSteers("ord-steer").length, 0, "steer inbox must drain once consumed");

  // (b) Live mid-flight steer while Turn 2 is executing -> delivered: "live" directly to Pi session!
  const turn2Promise = team.dispatch(async (turn) => {
    await (daemon.governance as unknown as {
      handleTurn(d: G.Domain, tr: typeof turn, tm: typeof team): Promise<void>;
    }).handleTurn(domain, turn, team);
  }, 1);

  await inFlightReady;
  const liveRes = await rpc(base, "governance.steer", {
    ...domain,
    orderId: "ord-steer",
    message: "Switch to fast-path validation now",
  });
  assert.equal(liveRes.status, 200, JSON.stringify(liveRes.body));
  assert.equal(liveRes.body.result.delivered, "live");
  assert.equal(liveSteers.length, 1);
  assert.match(liveSteers[0]!, /Switch to fast-path validation now/);

  releaseInFlight();
  await turn2Promise;

  // (c) Verify steerOrder immediately wakes a domain with pump enabled!
  const wakeWs = mkdtempSync(join(tmpdir(), "calcite-sw2-steer-wake-"));
  const wakeAgent = mkdtempSync(join(tmpdir(), "calcite-sw2-steer-wake-agent-"));
  t.after(() => {
    rmSync(wakeWs, { recursive: true, force: true });
    rmSync(wakeAgent, { recursive: true, force: true });
  });
  const wakeDomain: G.Domain = { rootGraphId: "steer-wake", branchId: "main" };
  new GraphPackageStore(wakeWs).commitVersion(makeDualCommanderGraph(wakeDomain.rootGraphId), { timestamp: 1 });
  let wokePrompt = "";
  let markWoke!: () => void;
  const wokePromise = new Promise<void>((resolve) => { markWoke = resolve; });
  const wakeDaemon = await createCalciteDaemon({
    workspaceDir: wakeWs,
    agentDir: wakeAgent,
    port: 0,
    token: TOKEN,
    modelService: null,
    governancePump: true,
    piSessionFactory: async (args: PiSessionCreateArgs): Promise<PiSessionLike> => ({
      subscribe: () => () => {},
      async prompt(text: string) {
        if (text.includes("Wake and inspect immediately")) {
          wokePrompt = text;
          markWoke();
        }
        const inspect = args.customTools.find((tool) => tool.name === "inspectScope");
        if (inspect) await inspect.execute("w-1", {} as never, undefined as never, undefined as never, {} as never);
      },
      async sendUserMessage() {},
      async abort() {},
      dispose() {},
      getLastAssistantText: () => "woke",
      getSessionStats: () => ({ tokens: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
    }),
  });
  t.after(() => wakeDaemon.close());
  const wakeBase = `http://127.0.0.1:${wakeDaemon.address.port}`;
  const wakeThread = await rpc(wakeBase, "assistant.create_thread", { graphId: wakeDomain.rootGraphId, title: "w" });
  assert.equal(wakeThread.status, 200);
  const wakeTeam = await wakeDaemon.teams.forDomain(wakeDomain);
  wakeTeam.issue("ord-wake", wakeThread.body.result.threadId as string, "A", "Wait for steer wake", criteria, { costMicros: 0 }, Date.now() + 300_000, basePolicy);
  const wakeSteer = await rpc(wakeBase, "governance.steer", {
    ...wakeDomain,
    orderId: "ord-wake",
    message: "Wake and inspect immediately",
  });
  assert.equal(wakeSteer.status, 200, JSON.stringify(wakeSteer.body));
  await Promise.race([
    wokePromise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("pump did not wake after governance.steer")), 8_000)),
  ]);
  assert.match(wokePrompt, /Wake and inspect immediately/);
});

// ── 3. Credential-Scoped Quota Isolation + Ordered Model Fallback ──

test("SW-2(3): credential-scoped quota block isolates provider A without blocking sibling commander on provider B, and ordered fallbackModels retries on healthy fallback", { timeout: 20_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw2-quota-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const domain: G.Domain = { rootGraphId: "quota-graph", branchId: "main" };
  const graph = makeDualCommanderGraph(domain.rootGraphId, {
    cmdA: {
      provider: "provider-a",
      model: "model-a-primary",
      selectionSource: "user_explicit",
      fallbackModels: [{ provider: "provider-b", model: "model-b-fallback" }],
    },
    cmdB: {
      provider: "provider-b",
      model: "model-b-healthy",
      selectionSource: "user_explicit",
    },
  });
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });

  let clock = 1_000_000;
  const testAdapter: ProviderQuotaAdapter = {
    id: "test-quota-adapter",
    matches: (ctx) => ctx.providerId === "provider-a" || ctx.providerId === "provider-b",
    classifyError: (ctx, rawErr) => {
      const msg = rawErr instanceof Error ? rawErr.message : String(rawErr);
      if (msg.includes("QUOTA_EXHAUSTED")) {
        return {
          category: "shared_quota_exhausted",
          providerId: ctx.providerId,
          ...(ctx.credentialFingerprint ? { credentialFingerprint: ctx.credentialFingerprint } : {}),
          resetAtMs: clock + 60_000,
          sanitizedReason: `shared quota depleted on ${ctx.providerId}`,
          observedAtMs: clock,
        };
      }
      return null;
    },
  };
  const availability = new ProviderAvailabilityService({
    adapters: [testAdapter],
    now: () => clock,
  });

  // Mark (provider-a, cred-A) as exhausted in availability
  const quotaCtxA = { providerId: "provider-a", credentialFingerprint: "cred-a" };
  const quotaCtxB = { providerId: "provider-b", credentialFingerprint: "cred-b" };
  availability.observeError(quotaCtxA, new Error("QUOTA_EXHAUSTED on provider-a"));

  const executedCalls: Array<{ uid: string; provider?: string; model?: string }> = [];
  const { GovernanceRuntime } = await import("../../apps/daemon/src/governance-runtime.ts");
  const { TeamRegistry } = await import("../../apps/daemon/src/governance/host.ts");
  const { SlotArchiveStore } = await import("@calcite/archive");
  const { WorkspaceCatalog } = await import("@calcite/store");
  const { createWorkspaceVcs } = await import("@calcite/vcs");
  const { GraphEditor } = await import("@calcite/graph");

  const packageStore = new GraphPackageStore(ws);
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

  let runtimeRef!: InstanceType<typeof GovernanceRuntime>;
  const fakeAssistant = {
    listThreads: () => [{ threadId: "thread-1", graphId: domain.rootGraphId }],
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
    resolveQuotaContext: ({ actor }) => {
      if (actor.kind === "commander" && actor.nodeUid === "A") return quotaCtxA;
      if (actor.kind === "commander" && actor.nodeUid === "B") return quotaCtxB;
      return undefined;
    },
    executorFactory: () => ({
      async create(node, ctx) {
        return {
          nodeUid: node.uid,
          async execute(req: NodeRequestV2) {
            const govTurn = runtimeRef.governanceTurn({ node, ctx, request: req });
            executedCalls.push({
              uid: node.uid,
              provider: govTurn?.modelOverride?.provider,
              model: govTurn?.modelOverride?.model,
            });
            return { content: `ok-${node.uid}` };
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

  // Part A: Commander A WITHOUT fallback (override graph to remove fallback first) hits provider-a block,
  // while sibling Commander B on provider-b continues uninterrupted in the same domain!
  const graphNoFallback = makeDualCommanderGraph(domain.rootGraphId, {
    cmdA: { provider: "provider-a", model: "model-a-primary", selectionSource: "user_explicit" },
    cmdB: { provider: "provider-b", model: "model-b-healthy", selectionSource: "user_explicit" },
  });
  packageStore.commitVersion(graphNoFallback, { timestamp: 2 });

  team.issue("ord-a", "thread-1", "A", "Order on blocked provider A", criteria, { costMicros: 0, parallelism: 4 }, clock + 300_000, basePolicy);
  team.issue("ord-b", "thread-1", "B", "Order on healthy provider B", criteria, { costMicros: 0, parallelism: 4 }, clock + 300_000, basePolicy);

  const claimed = await (runtimeRef as unknown as { pump(d: G.Domain, force?: boolean): Promise<number> }).pump(domain, false);
  assert.equal(claimed, 2, "parallel pump must claim up to min(domainParallelism, 4) orders");
  assert.ok(runtimeRef.isCredentialQuotaBlocked(domain, quotaCtxA), "provider-a credential must be recorded as blocked");
  assert.equal(runtimeRef.isCredentialQuotaBlocked(domain, quotaCtxB), undefined, "provider-b credential must remain healthy");
  assert.deepEqual(
    executedCalls,
    [{ uid: "B", provider: "provider-b", model: "model-b-healthy" }],
    "blocked provider A must NOT execute, while sibling commander B on healthy provider B runs uninterrupted",
  );

  // Part B: Restore fallbackModels on Commander A -> Commander A cleanly falls back to provider-b/model-b-fallback and logs model-fallback in TurnTimeline!
  packageStore.commitVersion(graph, { timestamp: 3 });
  executedCalls.length = 0;

  await team.dispatch(async (turn) => {
    if (turn.ctx.orderId === "ord-a") {
      await (runtimeRef as unknown as { handleTurn(d: G.Domain, tr: typeof turn, tm: typeof team): Promise<void> }).handleTurn(domain, turn, team);
    }
  }, 4);

  assert.ok(
    executedCalls.some((c) => c.uid === "A" && c.provider === "provider-b" && c.model === "model-b-fallback"),
    `Commander A must retry on ordered fallback model, got: ${JSON.stringify(executedCalls)}`,
  );
  const timeline = runtimeRef.readTimeline({ rootGraphId: domain.rootGraphId, branchId: domain.branchId, orderId: "ord-a", limit: 30 });
  assert.ok(
    timeline.some((ev) => ev.type === "tool" && ev.tool === "model-fallback" && String(ev.actionId ?? "").includes("model-b-fallback")),
    "TurnTimeline must record the model-fallback transition",
  );
});

// ── 4. Local Step Rework Cap (maxStepReworks = 3) & Swarm Bounded Run Defaults ──

test("SW-2(4): local step rework cap (maxStepReworks=3) rejects infinite runStep <-> reviewStep(rework) loops with support escalation hint and resists updatePlan reset; run-budget provides bounded Swarm defaults", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw2-rework-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const domain: G.Domain = { rootGraphId: "rework-graph", branchId: "main" };
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const packageStore = new GraphPackageStore(ws);
  const graph: GraphTopologyDef = {
    schemaVersion: 2,
    id: domain.rootGraphId,
    name: "rework",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    edges: {},
    nodes: {
      A: {
        uid: "A",
        lifecycle: "active",
        execMode: "active",
        primitive: "worker",
        prefabId: "builtin:commander",
        overrides: { authority: { role: "commander", commanderId: "A", level: 1 } },
      } as NodeInstanceDef,
      wA: {
        uid: "wA",
        lifecycle: "active",
        execMode: "active",
        primitive: "worker",
        prefabId: "builtin:reader",
        overrides: { authority: { role: "worker", ownerCommanderId: "A" }, tools: [], toolMode: "none" },
      } as NodeInstanceDef,
    },
  };
  packageStore.commitVersion(graph, { timestamp: 1 });
  const info = packageStore.getRevisionInfo(domain.rootGraphId)!;
  const revision: G.Revision = { ...info, authorityHash: authorityDigest(graph, prefabs) };
  const store = await openStore(ws, domain, () => {});
  t.after(() => store.close());

  const policy: G.Policy = { ...basePolicy, revision: 1 };
  const limits: G.Limits = { costMicros: 0, maxNodes: 8, maxDepth: 3, parallelism: 2, maxAttempts: 3, maxIdleTurns: 6 };
  const kernel = createScopeKernel({ prefabs, policy: () => policy, limits: () => ({ maxNodes: 8, maxDepth: 3 }) });
  const index = kernel.derive(domain, graph, revision);
  const cmdKey = index.commanders.get("A")!;
  const cmdMember = index.byAddress.get(memberAddress(cmdKey))!;
  const assignee: G.Endpoint = { ...cmdMember.key, incarnation: cmdMember.incarnation, kind: "commander" };
  const orderId = "ord-rework";
  const initWrite: G.OrderWrite = {
    expectedRevision: null,
    goals: [{ id: "g1", title: "Audit", status: "active" }],
    steps: [],
    order: {
      id: orderId,
      issuer: { ...domain, kind: "assistant", threadId: "t1" },
      assignee,
      attempt: 1,
      revision: 1,
      mode: "bounded",
      policyRevision: 1,
      objective: "Audit safely",
      criteria,
      limits,
      status: "running",
    },
  };
  const initBatch = batch(domain, "init", "init", initWrite);
  initBatch.policies.push({ orderId, expectedRevision: null, policy });
  store.commit({ kind: "system", causeId: "fixture" }, initBatch);

  const members = (actor: G.Endpoint): G.Member[] => {
    if (actor.kind === "assistant") return [];
    const self = index.byAddress.get(memberAddress(actor));
    if (!self?.commanderId) return [];
    return [
      structuredClone(self),
      ...(index.children.get("commander:" + self.commanderId) ?? []).map((k) => structuredClone(index.byAddress.get(memberAddress(k))!)),
    ];
  };
  const nextCtx = (): G.TurnContext => {
    const lease = store.claim(orderId);
    const order = store.snapshot().orders.get(orderId)!.order;
    return { actor: order.assignee, orderId, attempt: order.attempt, lease, revision: order.revision };
  };
  const portOf = (claim: G.TurnContext) =>
    fixedTeamPort({
      domain,
      store,
      members,
      revision: () => revision,
      graph: () => graph,
      capabilities: () => [],
      allPrefabIds: () => policy.allowedPrefabIds,
      prefabHashes: (_actor, extra) => Object.fromEntries(extra.map((id) => [id, prefabRevisionHash(prefabs, id)])),
      validateBatch: () => {},
      humanFinalReview: () => false,
      derive: kernel.derive,
      authorize: kernel.authorize,
      now: () => Date.now(),
    }, claim, []);

  // Plan step s1
  const c0 = nextCtx();
  const worker = (await portOf(c0).inspectScope(c0)).find((m) => m.key.nodeUid === "wA")!;
  await portOf(c0).updatePlan({ ...c0, actionId: "plan-1" }, {
    goals: [{ id: "g1", title: "Audit" }],
    steps: [{ id: "s1", goalId: "g1", needs: [], expected: "clean report", assigneeRef: worker.memberRef }],
  });

  const commitReviewableRun = (runId: string) => {
    const next = edit(store.snapshot().orders.get(orderId)!);
    const st = next.steps.find((s) => s.id === "s1")!;
    const actionId = `act-${runId}`;
    st.status = "review";
    st.execution = { kind: "run", runId, actionId };
    const ch = batch(domain, `sys-${runId}`, `sys-${runId}`, next);
    ch.effects.push({
      kind: "run",
      effectId: actionId,
      orderId,
      attempt: 1,
      request: {
        ...domain,
        actionId,
        orderId,
        attempt: 1,
        stepId: "s1",
        expected: revision,
        policyRevision: 1,
        target: { mode: "run_single_node", nodeUid: "wA" },
        chamberPath: [],
      },
    });
    ch.results.push({ effectId: actionId, state: "committed", ref: runId, digest: `d-${runId}` });
    store.commit({ kind: "system", causeId: "fixture" }, ch);
  };

  // Reworks 1, 2, 3 succeed; reworkCount increments 1 -> 2 -> 3
  for (let i = 1; i <= 3; i++) {
    commitReviewableRun(`run-${i}`);
    const ctx = nextCtx();
    const receipt = await portOf(ctx).reviewStep({ ...ctx, actionId: `rw-${i}` }, "s1", `run-${i}`, {
      kind: "rework",
      reason: `missing section ${i}`,
      criterionIds: ["proof"],
    });
    assert.equal(receipt.outcome, "applied");
    const stepAfter = store.snapshot().orders.get(orderId)!.steps.find((s) => s.id === "s1") as StepWithDelegationBrief;
    assert.equal(stepAfter.reworkCount, i);
    if (i === 3) {
      assert.equal(stepAfter.reworkEscalationHint?.kind, "support", "hitting cap on 3rd rework must mark support escalation hint");
    }
  }

  // Attempting to rewrite plan must NOT reset reworkCount!
  const planCtx = nextCtx();
  await portOf(planCtx).updatePlan({ ...planCtx, actionId: "plan-rewrite" }, {
    goals: [{ id: "g1", title: "Audit" }],
    steps: [{ id: "s1", goalId: "g1", needs: [], expected: "rewritten expected", assigneeRef: worker.memberRef }],
  });
  const stepAfterRewrite = store.snapshot().orders.get(orderId)!.steps.find((s) => s.id === "s1") as StepWithDelegationBrief;
  assert.equal(stepAfterRewrite.reworkCount, 3, "updatePlan must preserve reworkCount");

  // 4th rework attempt MUST be rejected with support escalation hint
  commitReviewableRun("run-4");
  const ctx4 = nextCtx();
  await assert.rejects(
    portOf(ctx4).reviewStep({ ...ctx4, actionId: "rw-4" }, "s1", "run-4", {
      kind: "rework",
      reason: "still looping",
      criterionIds: ["proof"],
    }),
    (err: unknown) => {
      const e = err as Error & { code?: string; escalationHint?: { kind: string; reworkCount: number; maxStepReworks: number } };
      assert.equal(e.code, "STEP_REWORK_CAP_EXCEEDED");
      assert.equal(e.escalationHint?.kind, "support");
      assert.equal(e.escalationHint?.reworkCount, 3);
      assert.equal(e.escalationHint?.maxStepReworks, 3);
      assert.match(e.message, /本地返工上限|support/);
      return true;
    },
  );

  // Verify bounded Swarm run defaults while preserving explicit 0 overrides and legacy defaults
  assert.equal(DEFAULT_MANAGED_RUN_BUDGET.maxToolCalls, 0);
  assert.equal(DEFAULT_MANAGED_RUN_BUDGET.maxWallClockMs, 0);
  assert.equal(resolveManagedRunBudget({}).maxToolCalls, 0);
  assert.equal(resolveManagedRunBudget({}).maxWallClockMs, 0);

  const swarmDefault = resolveSwarmManagedRunBudget({});
  assert.equal(swarmDefault.maxToolCalls, SWARM_BOUNDED_RUN_DEFAULTS.maxToolCalls);
  assert.equal(swarmDefault.maxWallClockMs, SWARM_BOUNDED_RUN_DEFAULTS.maxWallClockMs);
  assert.ok(swarmDefault.maxToolCalls > 0 && swarmDefault.maxWallClockMs > 0);

  // Explicit 0 override remains respected (backward compatibility)
  const swarmZeroEnv = resolveSwarmManagedRunBudget({
    CALCITE_MANAGED_MAX_TOOL_CALLS: "0",
    CALCITE_MANAGED_MAX_WALL_MS: "0",
  });
  assert.equal(swarmZeroEnv.maxToolCalls, 0);
  assert.equal(swarmZeroEnv.maxWallClockMs, 0);

  const swarmZeroOverride = resolveSwarmManagedRunBudget({}, { maxToolCalls: 0, maxWallClockMs: 0 });
  assert.equal(swarmZeroOverride.maxToolCalls, 0);
  assert.equal(swarmZeroOverride.maxWallClockMs, 0);
});

// ── 5. Persistent Commander Session Reuse, Attempt Bump & Stop Disposal + Stall Watchdog ──

test("SW-2(5): persistent commander sessionKey reuses in-memory session for identical (orderId, attempt), disposes on attempt bump / order stop, and detectStalledSubtrees flags parked waiting-child parents", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw2-session-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const node = makePlanNode("A");
  const sessions: Array<{ id: number; disposed: boolean; prompts: string[]; tools: PiSessionCreateArgs["customTools"] }> = [];
  const portCalls: Array<{ method: string; lease: number }> = [];

  let activeSessionKey = "gov:abc123:ord-1:a1";
  let activeLease = 1;
  let activeAttempt = 1;
  const domain: G.Domain = { rootGraphId: "sess-graph", branchId: "main" };

  const executor = new PiNodeExecutorV2({
    node,
    ctx: { workspaceDir: ws, graphId: domain.rootGraphId, runId: "run-gov-sess", branchId: domain.branchId },
    sessionFactory: async (args: PiSessionCreateArgs): Promise<PiSessionLike> => {
      const rec = { id: sessions.length + 1, disposed: false, prompts: [] as string[], tools: args.customTools };
      sessions.push(rec);
      return {
        subscribe: () => () => {},
        async prompt(text: string) {
          rec.prompts.push(text);
          const inspect = rec.tools.find((tool) => tool.name === "inspectScope");
          assert.ok(inspect, "retained session must have inspectScope tool");
          await inspect.execute(`call-${rec.prompts.length}`, {} as never, undefined as never, undefined as never, {} as never);
        },
        async sendUserMessage(text: string) {
          rec.prompts.push(`msg:${text}`);
        },
        async abort() {},
        dispose() {
          rec.disposed = true;
        },
        getLastAssistantText: () => `reply-${rec.prompts.length}`,
        getSessionStats: () => ({ tokens: { input: 5, output: 5, cacheRead: 2, cacheWrite: 0 }, cost: 0 }),
      };
    },
    governanceTurn: () => ({
      sessionKey: activeSessionKey,
      ctx: {
        actor: { ...domain, chamberPath: [], nodeUid: "A", kind: "commander", incarnation: "inc-a" },
        orderId: "ord-1",
        attempt: activeAttempt,
        lease: activeLease,
        revision: activeLease,
      },
      inbox: [],
      port: makeFakePort("ord-1", portCalls),
    }) as never,
  });
  t.after(() => executor.dispose());

  // Turn 1 & Turn 2 with IDENTICAL (orderId, attempt) -> MUST reuse the exact same Pi session!
  const r1 = await executor.execute({ node, input: "turn-1", entry: 1, blackboardSlice: {}, cwd: ws });
  assert.equal(r1.error, undefined);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]!.disposed, false, "session must remain live after Turn 1 for same sessionKey");

  // Between turns, stale tool execution must still fail closed!
  const staleInspect = sessions[0]!.tools.find((tool) => tool.name === "inspectScope")!;
  await assert.rejects(
    staleInspect.execute("stale", {} as never, undefined as never, undefined as never, {} as never),
    /本回合已结束/,
  );

  activeLease = 2;
  const r2 = await executor.execute({ node, input: "turn-2", entry: 1, blackboardSlice: {}, cwd: ws });
  assert.equal(r2.error, undefined);
  assert.equal(sessions.length, 1, "identical (orderId, attempt) must reuse the live in-memory session");
  assert.equal(sessions[0]!.disposed, false);
  assert.equal(sessions[0]!.prompts.length, 2);
  assert.deepEqual(portCalls.map((c) => c.lease), [1, 2], "delegated governance tools must bind Turn 2's fresh lease");

  // Turn 3 with BUMPED attempt (sessionKey changes to :a2) -> MUST dispose old session and create fresh one!
  activeAttempt = 2;
  activeLease = 3;
  activeSessionKey = "gov:abc123:ord-1:a2";
  const r3 = await executor.execute({ node, input: "turn-3-attempt-2", entry: 1, blackboardSlice: {}, cwd: ws });
  assert.equal(r3.error, undefined);
  assert.equal(sessions.length, 2, "attempt bump must open a fresh session with zero cross-attempt leakage");
  assert.equal(sessions[0]!.disposed, true, "previous attempt session must be cleanly disposed");
  assert.equal(sessions[1]!.disposed, false);

  // Explicit disposeGovernanceSession (called on order stop/pause/terminal) -> disposes cleanly!
  assert.equal(executor.disposeGovernanceSession("gov:abc123:ord-1:wrong"), false);
  assert.equal(executor.disposeGovernanceSession("gov:abc123:ord-1:a2"), true);
  assert.equal(sessions[1]!.disposed, true, "explicit disposeGovernanceSession must dispose active session");
  assert.equal(executor.getGovernanceSessionKey(), null);

  // Verify stall / waiting-child watchdog (`detectStalledSubtrees`)
  const stallEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
  const { GovernanceRuntime } = await import("../../apps/daemon/src/governance-runtime.ts");
  let watchClock = 500_000;
  const stalledParent: G.OrderWrite = {
    expectedRevision: 1,
    goals: [{ id: "g1", title: "root", status: "active" }],
    steps: [{
      id: "delegate-child",
      goalId: "g1",
      needs: [],
      expected: "child report",
      assignee: { ...domain, chamberPath: [], nodeUid: "A", kind: "commander", incarnation: "inc-a" },
      status: "running",
      execution: { kind: "child", orderId: "ord-child-blocked" },
    }],
    order: {
      id: "ord-parent-wait",
      issuer: { ...domain, kind: "assistant", threadId: "t1" },
      assignee: { ...domain, kind: "assistant", threadId: "t1" },
      attempt: 1,
      revision: 3,
      mode: "bounded",
      policyRevision: 1,
      objective: "Wait on child",
      criteria,
      limits: { costMicros: 0, maxNodes: 8, maxDepth: 3, parallelism: 2, maxAttempts: 3, maxIdleTurns: 6 },
      status: "running",
      hold: "waiting",
    },
    wait: { stepIds: ["delegate-child"] },
  };
  const blockedChild: G.OrderWrite = {
    expectedRevision: 1,
    goals: [],
    steps: [],
    order: {
      id: "ord-child-blocked",
      parent: { orderId: "ord-parent-wait", stepId: "delegate-child" },
      issuer: { ...domain, kind: "assistant", threadId: "t1" },
      assignee: { ...domain, chamberPath: [], nodeUid: "A", kind: "commander", incarnation: "inc-a" },
      attempt: 1,
      revision: 2,
      mode: "bounded",
      policyRevision: 1,
      objective: "Child stuck in pause",
      criteria,
      limits: { costMicros: 0, maxNodes: 8, maxDepth: 2, parallelism: 2, maxAttempts: 3, maxIdleTurns: 6 },
      status: "running",
      hold: "paused",
    },
  };
  const mockSnap = {
    orders: new Map<string, G.OrderWrite>([
      [stalledParent.order.id, stalledParent],
      [blockedChild.order.id, blockedChild],
    ]),
    receipts: new Map(),
  };
  const runtimeWatch = new GovernanceRuntime({
    workspaceDir: () => ws,
    enabled: false,
    teams: (() => ({
      setBudgeting: () => undefined,
      forDomain: async () => ({ leaseTtlMs: 60_000, snapshot: () => mockSnap }),
    })) as never,
    packageStore: (() => ({})) as never,
    prefabs: (() => ({})) as never,
    archive: (() => ({})) as never,
    catalog: (() => ({})) as never,
    executorFactory: (() => ({})) as never,
    assistant: (() => undefined) as never,
    publish: () => undefined,
    onGovernanceStreamEvent: (ev) => stallEvents.push({ type: ev.type, data: ev.data as unknown as Record<string, unknown> }),
    now: () => watchClock,
    timelineDir: join(ws, "watch-timeline"),
  });
  t.after(() => runtimeWatch.close());

  await runtimeWatch.teamFor(domain);
  // First scan seeds waitingChildSince at t=500_000 (below 60_000 threshold)
  const firstScan = await runtimeWatch.detectStalledSubtrees(watchClock, 60_000);
  assert.equal(firstScan.length, 0);

  // Advance clock past threshold -> watchdog detects stalled waiting-child parent and emits warning!
  watchClock += 65_000;
  const secondScan = await runtimeWatch.detectStalledSubtrees(watchClock, 60_000);
  assert.equal(secondScan.length, 1);
  assert.equal(secondScan[0]!.orderId, "ord-parent-wait");
  assert.equal(secondScan[0]!.stalledMs, 65_000);
  assert.deepEqual(secondScan[0]!.waitingStepIds, ["delegate-child"]);
  assert.equal(secondScan[0]!.childStatuses[0]?.hold, "paused");
  assert.ok(stallEvents.some((e) => e.type === "governance_stall_warning" && e.data.orderId === "ord-parent-wait"));
});
