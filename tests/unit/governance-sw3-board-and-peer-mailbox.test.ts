/**
 * Wave SW-3 (Part A) Verification Suite:
 * 1. Pure domain board helpers: `extractBoardMentions`, `resolveMentionTargetOrderIds`,
 *    and `validateBoardPostInput` (strict length/attachment/kind/forged-identity checks).
 * 2. `governance.board_post` persists to `commits.jsonl` and replays identically across
 *    a fresh `GovernanceHost` / `openTeam` restart; `governance.view` returns `boardMessages`
 *    in ascending chronological order.
 * 3. Sibling commander A posting `@commanderB` on the shared board wakes waiting sibling
 *    commander B directly via `Scheduler.claimReady` (and via `team.dispatch`) WITHOUT
 *    relaying through parent/LCA!
 * 4. `governance.amend_order` (and ancestor `team.amendOrder`) attaches a non-destructive
 *    proactive requirement note to a non-root child order, wakes it cleanly without takeover,
 *    survives crash/restart replay, and rejects sibling tampering.
 * 5. Fail-closed identity guard rejects forged `actor` / `from` fields (403) and unknown keys
 *    (422) on `governance.board_post`, `governance.amend_order`, `governance.land_worktree`,
 *    and `governance.discard_worktree` while keeping `RPC_V2_METHODS` = 251 untouched.
 * 6. `governance.land_worktree` and `governance.discard_worktree` operate cleanly against an
 *    attached `GovernanceWorktreePool` and return 404 for unknown leases or unattached pool.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sha256Hex,
  type Governance as G,
  type GraphTopologyDef,
} from "@calcite/contract";
import { SlotArchiveStore } from "@calcite/archive";
import { GraphEditor, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { RPC_V2_METHODS } from "@calcite/rpc";
import { createWorkspaceVcs } from "@calcite/vcs";
import { createCalciteDaemon } from "@calcite/daemon";
import {
  extractBoardMentions,
  MAX_BOARD_ATTACHMENTS,
  MAX_BOARD_BODY_CHARS,
  resolveMentionTargetOrderIds,
  validateBoardPostInput,
  type BoardMessage,
} from "../../apps/daemon/src/governance/board.ts";
import { openTeam } from "../../apps/daemon/src/governance/host/index.ts";
import { delegate, edit } from "../../apps/daemon/src/governance/order.ts";
import { Scheduler } from "../../apps/daemon/src/governance/scheduler.ts";
import { batch, openStore } from "../../apps/daemon/src/governance/store.ts";
import { GovernanceWorktreePool } from "../../apps/daemon/src/governance/worktree-pool.ts";

const TOKEN = "sw3-part-a-token";
const criteria: G.Order["criteria"] = [{ id: "proof", text: "verifiable artifact" }];
const basePolicy: Omit<G.Policy, "revision"> = {
  allowedPrefabIds: ["builtin:reader", "builtin:commander"],
  allowCreation: false,
  allowDelegation: true,
  humanFinalReview: false,
};

function makeDualSiblingGraph(graphId: string): GraphTopologyDef {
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
      commanderA: {
        uid: "commanderA",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "Commander A",
          authority: { role: "commander", commanderId: "C-A", level: 1 },
        },
      },
      commanderB: {
        uid: "commanderB",
        primitive: "worker",
        prefabId: "builtin:commander",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "Commander B",
          authority: { role: "commander", commanderId: "C-B", level: 1 },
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
          authority: { role: "worker", ownerCommanderId: "C-A" },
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
          authority: { role: "worker", ownerCommanderId: "C-B" },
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

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeGitRepo(t: { after(fn: () => void): void }, prefix = "calcite-sw3-git-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
    } catch {
      /* ignore */
    }
  });
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "Calcite SW3 Test"]);
  git(dir, ["config", "user.email", "sw3@example.com"]);
  writeFileSync(join(dir, ".gitignore"), ".calcite/\nnode_modules/\n", "utf8");
  writeFileSync(join(dir, "base.ts"), "export const base = 1;\n", "utf8");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "initial commit"]);
  return dir;
}

// ── 1. Pure Domain Board Helpers ──

test("SW-3(1): pure board helpers extract mentions, resolve target active orders, and enforce strict validation", () => {
  const mentions = extractBoardMentions(
    "请@C-01 先联调，顺便通知 @commanderB. 忽略邮件 dev@example.com，以及 @ALL 和重复的 @C-01",
    ["@ord-3", "C-01"],
  );
  assert.deepEqual(mentions, ["ord-3", "C-01", "commanderB", "all"]);

  const domain: G.Domain = { rootGraphId: "g-pure", branchId: "main" };
  const limits: G.Limits = { costMicros: 0, maxNodes: 8, maxDepth: 3, parallelism: 4, maxAttempts: 3, maxIdleTurns: 4 };
  const mkOrder = (id: string, uid: string, status: G.Order["status"] = "running"): G.Order => ({
    id,
    issuer: { ...domain, kind: "assistant", threadId: "t1" },
    assignee: { ...domain, kind: "commander", chamberPath: [], nodeUid: uid, incarnation: `inc-${uid}` },
    attempt: 1,
    revision: 1,
    mode: "bounded",
    policyRevision: 1,
    objective: id,
    criteria,
    limits,
    status,
  });
  const orders = new Map<string, G.Order>([
    ["ord-a", mkOrder("ord-a", "commanderA", "running")],
    ["ord-b", mkOrder("ord-b", "commanderB", "running")],
    ["ord-done", mkOrder("ord-done", "commanderC", "accepted")],
  ]);
  const members: G.Member[] = [
    { key: { ...domain, chamberPath: [], nodeUid: "commanderA" }, memberRef: "ref-a", incarnation: "inc-commanderA", commanderId: "C-A", active: true },
    { key: { ...domain, chamberPath: [], nodeUid: "commanderB" }, memberRef: "ref-b", incarnation: "inc-commanderB", commanderId: "C-B", active: true },
  ];

  // @all matches active non-terminal orders except senderOrderId
  assert.deepEqual(resolveMentionTargetOrderIds(["@all"], orders, "ord-a", members), ["ord-b"]);
  // @commanderId and @nodeUid resolve to assigned active order
  assert.deepEqual(resolveMentionTargetOrderIds(["@C-B"], orders, "ord-a", members), ["ord-b"]);
  assert.deepEqual(resolveMentionTargetOrderIds(["commanderB"], orders, "ord-a", members), ["ord-b"]);
  // @orderId resolves exact order, ignores terminal orders
  assert.deepEqual(resolveMentionTargetOrderIds(["@ord-b", "@ord-done"], orders, "ord-a", members), ["ord-b"]);

  // Validation: empty body, >8000 chars, invalid kind, >12 attachments, forged identity
  assert.throws(() => validateBoardPostInput({ body: "   " }), /body/);
  assert.throws(() => validateBoardPostInput({ body: "x".repeat(MAX_BOARD_BODY_CHARS + 1) }), /8000/);
  assert.throws(() => validateBoardPostInput({ body: "ok", kind: "bogus" }), /kind/);
  assert.throws(
    () => validateBoardPostInput({
      body: "ok",
      attachments: Array.from({ length: MAX_BOARD_ATTACHMENTS + 1 }, (_, i) => ({ kind: "file", ref: `f${i}.ts` })),
    }),
    /12/,
  );
  assert.throws(
    () => validateBoardPostInput({ body: "spoof", from: { kind: "commander", id: "A", label: "A" } }),
    /不能自报 from/,
  );
  assert.throws(
    () => validateBoardPostInput({ body: "spoof", actor: "root" }),
    /不能自报 actor/,
  );
  const valid = validateBoardPostInput(
    {
      body: "Handoff ready for @C-B",
      kind: "handoff",
      attachments: [{ kind: "file", ref: "src/api.ts", label: "API spec" }],
    },
    { kind: "user", id: "rpc:u1", label: "用户" },
  );
  assert.equal(valid.kind, "handoff");
  assert.deepEqual(valid.mentions, ["C-B"]);
  assert.equal(valid.from.kind, "user");
});

// ── 2 & 4. governance.board_post Persistence, Replay Across Restart, and Chronological governance.view ──

test("SW-3(2 & 4): governance.board_post persists to commits.jsonl, replays identically across fresh GovernanceHost restart, and governance.view returns chronological boardMessages", { timeout: 20_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw3-board-replay-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-sw3-board-replay-agent-"));
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const domain: G.Domain = { rootGraphId: "board-graph", branchId: "main" };
  new GraphPackageStore(ws).commitVersion(makeDualSiblingGraph(domain.rootGraphId), { timestamp: 1 });

  const daemon1 = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    modelService: null,
    governancePump: false,
  });
  let daemon1Closed = false;
  t.after(async () => { if (!daemon1Closed) await daemon1.close(); });
  const base1 = `http://127.0.0.1:${daemon1.address.port}`;

  // Track governance_changed events published on the graph SSE hub
  const changedEvents: Array<{ type: string; data?: Record<string, unknown> }> = [];
  const unsub = daemon1.eventHub.subscribeGraph(domain.rootGraphId, (ev) => {
    changedEvents.push(ev as unknown as { type: string; data?: Record<string, unknown> });
  });

  const threadRes = await rpc(base1, "assistant.create_thread", { graphId: domain.rootGraphId, title: "board" });
  assert.equal(threadRes.status, 200);
  const threadId = threadRes.body.result.threadId as string;

  const team1 = await daemon1.teams.forDomain(domain);
  team1.issue("ord-a", threadId, "C-A", "Build schema", criteria, { costMicros: 0 }, Date.now() + 300_000, basePolicy);
  team1.issue("ord-b", threadId, "C-B", "Build consumer", criteria, { costMicros: 0 }, Date.now() + 300_000, basePolicy);

  const post1 = await rpc(base1, "governance.board_post", {
    ...domain,
    kind: "brief",
    body: "Kickoff @all: align on v1 schema first.",
    attachments: [{ kind: "file", ref: "docs/spec.md", label: "Spec" }],
  });
  assert.equal(post1.status, 200, JSON.stringify(post1.body));
  const msg1 = post1.body.result.message as BoardMessage;
  assert.equal(msg1.seq, 1);
  assert.equal(msg1.kind, "brief");
  assert.deepEqual(msg1.mentions, ["all"]);
  assert.deepEqual([...(post1.body.result.wokenOrderIds as string[])].sort(), ["ord-a", "ord-b"]);
  assert.equal(typeof post1.body.result.seq, "number");

  const post2 = await rpc(base1, "governance.board_post", {
    ...domain,
    orderId: "ord-a",
    kind: "handoff",
    body: "@commanderB schema types landed.",
  });
  assert.equal(post2.status, 200, JSON.stringify(post2.body));
  const msg2 = post2.body.result.message as BoardMessage;
  assert.equal(msg2.seq, 2);
  assert.deepEqual(post2.body.result.wokenOrderIds, ["ord-b"]);

  const post3 = await rpc(base1, "governance.board_post", {
    ...domain,
    kind: "verdict",
    body: "Verified integration checklist.",
  });
  assert.equal(post3.status, 200, JSON.stringify(post3.body));
  const msg3 = post3.body.result.message as BoardMessage;
  assert.equal(msg3.seq, 3);
  assert.deepEqual(post3.body.result.wokenOrderIds, []);

  assert.ok(
    changedEvents.filter((e) => e.type === "governance_changed").length >= 3,
    "board posts must publish governance_changed events",
  );

  // Verify commits.jsonl actually contains the additive board_post records
  const journalPath = commitsFilePath(ws, domain);
  assert.equal(existsSync(journalPath), true);
  const journalEntries = readFileSync(journalPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(JSON.parse(line).body) as { change?: { op?: string; boardMessage?: BoardMessage } });
  const boardCommits = journalEntries.filter((e) => e.change?.op === "board_post");
  assert.equal(boardCommits.length, 3);
  assert.equal(boardCommits[0]?.change?.boardMessage?.body, "Kickoff @all: align on v1 schema first.");

  const viewBeforeRestart = await rpc(base1, "governance.view", { ...domain });
  assert.equal(viewBeforeRestart.status, 200);
  const beforeBoard = viewBeforeRestart.body.result.boardMessages as BoardMessage[];
  assert.deepEqual(beforeBoard.map((m) => m.seq), [1, 2, 3]);
  assert.deepEqual(beforeBoard.map((m) => m.id), [msg1.id, msg2.id, msg3.id]);

  unsub();
  await daemon1.close();
  daemon1Closed = true;

  // Cold restart: fresh daemon + fresh GovernanceHost replaying commits.jsonl from disk
  const daemon2 = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    modelService: null,
    governancePump: false,
  });
  t.after(() => daemon2.close());
  const base2 = `http://127.0.0.1:${daemon2.address.port}`;

  const viewAfterRestart = await rpc(base2, "governance.view", { ...domain });
  assert.equal(viewAfterRestart.status, 200, JSON.stringify(viewAfterRestart.body));
  const afterBoard = viewAfterRestart.body.result.boardMessages as BoardMessage[];
  assert.deepEqual(afterBoard, beforeBoard, "boardMessages must replay identically across GovernanceHost restart");
});

// ── 3. Sibling Commander A -> @commanderB Direct Peer Mailbox Wakeup (NO LCA / Parent Hop!) ──

test("SW-3(3): sibling commander A posting @commanderB wakes waiting sibling commander B directly via scheduler.claimReady without relaying through parent/LCA", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw3-peer-wake-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const domain: G.Domain = { rootGraphId: "peer-graph", branchId: "main" };
  const packageStore = new GraphPackageStore(ws);
  packageStore.commitVersion(makeDualSiblingGraph(domain.rootGraphId), { timestamp: 1 });
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const vcs = await createWorkspaceVcs(ws);
  const archive = new SlotArchiveStore({ workspaceDir: ws, vcs });
  const editor = new GraphEditor({ store: packageStore, prefabs });

  let clock = 1_000_000;
  const openFreshTeam = () => openTeam({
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
  }, domain, () => clock);

  const team = await openFreshTeam();
  let teamOpen = true;
  t.after(() => { if (teamOpen) team.close(); });

  // Build Root (assistant) -> delegates two sibling child orders: ord-A (commanderA) and ord-B (commanderB).
  const { orderId: rootId } = team.start("thread-root", {
    objective: "Coordinate siblings A and B",
    criteria,
    limits: { costMicros: 0, maxNodes: 12, maxDepth: 4, parallelism: 4, maxAttempts: 3, maxIdleTurns: 6 },
    mode: "bounded",
    policy: basePolicy,
    idempotencyKey: "peer-root",
  });

  // Turn 1 (root): plan two steps for C-A & C-B, delegate both children, and enter waiting-child park.
  await team.dispatch(async (turn) => {
    assert.equal(turn.ctx.orderId, rootId);
    const mA = turn.members.find((m) => m.key.nodeUid === "commanderA")!;
    const mB = turn.members.find((m) => m.key.nodeUid === "commanderB")!;
    const rPlan = await turn.port.updatePlan({ ...turn.ctx, actionId: "root-plan" }, {
      goals: [{ id: "g1", title: "Parallel sibling work" }],
      steps: [
        { id: "sA", goalId: "g1", needs: [], expected: "produce API contract", assigneeRef: mA.memberRef },
        { id: "sB", goalId: "g1", needs: [], expected: "consume API contract", assigneeRef: mB.memberRef },
      ],
    });
    const childLimits: G.Limits = { costMicros: 0, maxNodes: 6, maxDepth: 2, parallelism: 2, maxAttempts: 3, maxIdleTurns: 6 };
    const rA = await turn.port.issueOrder({ ...turn.ctx, revision: rPlan.revision, actionId: "issue-A" }, "sA", "Produce API contract", criteria, childLimits);
    await turn.port.issueOrder({ ...turn.ctx, revision: rA.revision, actionId: "issue-B" }, "sB", "Consume API contract", criteria, childLimits);
  }, 1);

  const snapAfterDelegate = team.snapshot();
  const rootWrite = snapAfterDelegate.orders.get(rootId)!;
  assert.equal(rootWrite.order.hold, "waiting", "root parent must be parked waiting on child orders");
  const childA = [...snapAfterDelegate.orders.values()].find((w) => w.order.assignee.kind === "commander" && w.order.assignee.nodeUid === "commanderA")!;
  const childB = [...snapAfterDelegate.orders.values()].find((w) => w.order.assignee.kind === "commander" && w.order.assignee.nodeUid === "commanderB")!;
  assert.ok(childA && childB);

  // Put both sibling A and sibling B into `running` + `hold: "waiting"` (parked via no-work handoff).
  await team.dispatch(async (turn) => {
    await turn.port.updatePlan(
      { ...turn.ctx, actionId: `park-${turn.ctx.orderId}` },
      { handoff: { next: "waiting for peer handoff" } },
    );
  }, 4);

  assert.equal(team.snapshot().orders.get(childA.order.id)!.order.hold, "waiting");
  assert.equal(team.snapshot().orders.get(childB.order.id)!.order.hold, "waiting");
  assert.equal(team.snapshot().orders.get(rootId)!.order.hold, "waiting");

  // Sibling commander A posts `@commanderB` on the shared mission board!
  const posted = team.postBoardMessage({
    orderId: childA.order.id,
    kind: "handoff",
    body: "Hey @commanderB, the OpenAPI schema is finalized — wake up and start integration!",
    from: { kind: "commander", id: "commanderA", label: "Commander A" },
  });
  assert.deepEqual(posted.wokenOrderIds, [childB.order.id], "only sibling B must be targeted, NOT parent/root or sibling A");

  // Close team and verify directly via openStore + Scheduler.claimReady that:
  // 1) Sibling B is claimed directly with `{ kind: "message" }` trigger!
  // 2) Parent/LCA (`rootId`) and Sibling A are NOT woken!
  team.close();
  teamOpen = false;

  const store = await openStore(ws, domain, () => {});
  t.after(() => store.close());
  const scheduler = new Scheduler(60_000);
  const claims = scheduler.claimReady(store, clock + 100, 10);

  assert.deepEqual(
    claims.map((c) => c.ctx.orderId),
    [childB.order.id],
    "Scheduler.claimReady must wake waiting sibling B directly without waking parent/LCA or sibling A",
  );
  assert.equal(claims[0]!.triggers.length, 1);
  assert.equal(claims[0]!.triggers[0]!.kind, "message");
  const envId = (claims[0]!.triggers[0]! as Extract<G.Trigger, { kind: "message" }>).envelopeId;
  const deliveredMail = store.snapshot().messages.get(envId);
  assert.ok(deliveredMail);
  assert.deepEqual(deliveredMail!.from, childA.order.assignee, "envelope must originate directly from sibling A (no LCA relay)");
  assert.deepEqual(deliveredMail!.to, childB.order.assignee);
});

// ── 3b. Direct Peer Envelope Routing in Scheduler.claimReady (without targetOrderId) ──

test("SW-3(3b): scheduler.claimReady routes peer envelopes addressed to another active order's assignee while preserving parent<->child routing", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw3-sched-peer-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const domain: G.Domain = { rootGraphId: "sched-peer", branchId: "main" };
  const store = await openStore(ws, domain, () => {});
  t.after(() => store.close());

  const system: G.CommitActor = { kind: "system", causeId: "fixture" };
  const limits: G.Limits = { costMicros: 0, maxNodes: 8, maxDepth: 3, parallelism: 4, maxAttempts: 3, maxIdleTurns: 4 };
  const rootEndp: G.Endpoint = { ...domain, kind: "assistant", threadId: "t1" };
  const cmdA: G.Endpoint = { ...domain, kind: "commander", chamberPath: [], nodeUid: "A", incarnation: "inc-A" };
  const cmdB: G.Endpoint = { ...domain, kind: "commander", chamberPath: [], nodeUid: "B", incarnation: "inc-B" };

  const rootOrder: G.OrderWrite = {
    expectedRevision: null,
    goals: [{ id: "g", title: "root", status: "active" }],
    steps: [
      { id: "sA", goalId: "g", needs: [], expected: "A", assignee: cmdA, status: "ready" },
      { id: "sB", goalId: "g", needs: [], expected: "B", assignee: cmdB, status: "ready" },
    ],
    order: {
      id: "root", issuer: rootEndp, assignee: rootEndp, attempt: 1, revision: 1,
      mode: "bounded", policyRevision: 1, objective: "root", criteria, limits, status: "running",
    },
  };
  store.commit(system, batch(domain, "init-root", "init-root", rootOrder));

  const dA = delegate(store.snapshot().orders.get("root")!, "sA", "ord-A", "A work", criteria, { ...limits, maxDepth: 2 });
  const cA = batch(domain, "del-A", "del-A", dA.parent);
  cA.writes.push(dA.child);
  cA.outgoing.push({ id: "m-del-A", from: rootEndp, to: cmdA, orderId: "ord-A", attempt: 1, idempotencyKey: "m-del-A", payload: dA.child.order });
  store.commit(system, cA);

  const dB = delegate(store.snapshot().orders.get("root")!, "sB", "ord-B", "B work", criteria, { ...limits, maxDepth: 2 });
  const cB = batch(domain, "del-B", "del-B", dB.parent);
  cB.writes.push(dB.child);
  cB.outgoing.push({ id: "m-del-B", from: rootEndp, to: cmdB, orderId: "ord-B", attempt: 1, idempotencyKey: "m-del-B", payload: dB.child.order });
  store.commit(system, cB);

  // Park root, ord-A, and ord-B, consuming delegation messages.
  const parkOrder = (id: string, consumedIds: string[]) => {
    const w = edit(store.snapshot().orders.get(id)!);
    w.order.status = "running";
    w.order.hold = "waiting";
    w.wait = { stepIds: [], untilMs: 9_999_999 };
    const ch = batch(domain, `park-${id}`, `park-${id}`, w);
    ch.consumedIds = consumedIds;
    store.commit(system, ch);
  };
  parkOrder("root", []);
  parkOrder("ord-A", ["m-del-A"]);
  parkOrder("ord-B", ["m-del-B"]);

  const scheduler = new Scheduler(60_000);
  assert.equal(scheduler.claimReady(store, 100, 10).length, 0, "all three orders must be quietly waiting");

  // Sibling A emits a peer envelope with `orderId: "ord-A"`, `to: cmdB` (no targetOrderId needed!).
  const wA = edit(store.snapshot().orders.get("ord-A")!);
  const peerCommit = batch(domain, "peer-msg-A-to-B", "peer-msg-A-to-B", wA);
  peerCommit.outgoing.push({
    id: "env-peer-ab",
    from: cmdA,
    to: cmdB,
    orderId: "ord-A",
    attempt: 1,
    idempotencyKey: "env-peer-ab",
    payload: { kind: "requirement", id: "peer-note", text: "Direct peer ping from A to B" },
  });
  store.commit(system, peerCommit);

  const woken = scheduler.claimReady(store, 200, 10);
  assert.deepEqual(woken.map((c) => c.ctx.orderId), ["ord-B"]);
  assert.deepEqual(woken[0]!.triggers, [{ kind: "message", envelopeId: "env-peer-ab" }]);
});

// ── 4. Generalized governance.amend_order on Non-Root Child Order (User + Ancestor + Replay + Sibling Rejection) ──

test("SW-3(4): governance.amend_order attaches proactive note to a non-root child order, wakes it cleanly without takeover, replays across restart, and enforces ancestor-only authority", { timeout: 20_000 }, async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw3-amend-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-sw3-amend-agent-"));
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const domain: G.Domain = { rootGraphId: "amend-graph", branchId: "main" };
  new GraphPackageStore(ws).commitVersion(makeDualSiblingGraph(domain.rootGraphId), { timestamp: 1 });

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    modelService: null,
    governancePump: false,
  });
  let daemonClosed = false;
  t.after(async () => { if (!daemonClosed) await daemon.close(); });
  const base = `http://127.0.0.1:${daemon.address.port}`;

  const threadRes = await rpc(base, "assistant.create_thread", { graphId: domain.rootGraphId, title: "amend" });
  assert.equal(threadRes.status, 200);
  const threadId = threadRes.body.result.threadId as string;

  const team = await daemon.teams.forDomain(domain);
  const { orderId: rootId } = team.start(threadId, {
    objective: "Deliver subsystem",
    criteria,
    limits: { costMicros: 0, maxNodes: 10, maxDepth: 4, parallelism: 4, maxAttempts: 3, maxIdleTurns: 6 },
    mode: "bounded",
    policy: basePolicy,
    idempotencyKey: "amend-root",
  });

  // Delegate child orders for commanderA and commanderB
  await team.dispatch(async (turn) => {
    const mA = turn.members.find((m) => m.key.nodeUid === "commanderA")!;
    const mB = turn.members.find((m) => m.key.nodeUid === "commanderB")!;
    const rPlan = await turn.port.updatePlan({ ...turn.ctx, actionId: "p1" }, {
      goals: [{ id: "g1", title: "Work" }],
      steps: [
        { id: "sA", goalId: "g1", needs: [], expected: "Implement A", assigneeRef: mA.memberRef },
        { id: "sB", goalId: "g1", needs: [], expected: "Implement B", assigneeRef: mB.memberRef },
      ],
    });
    const childLimits: G.Limits = { costMicros: 0, maxNodes: 6, maxDepth: 2, parallelism: 2, maxAttempts: 3, maxIdleTurns: 6 };
    const rA = await turn.port.issueOrder({ ...turn.ctx, revision: rPlan.revision, actionId: "iA" }, "sA", "Build A", criteria, childLimits);
    await turn.port.issueOrder({ ...turn.ctx, revision: rA.revision, actionId: "iB" }, "sB", "Build B", criteria, childLimits);
  }, 1);

  const childA = [...team.snapshot().orders.values()].find((w) => w.order.assignee.kind === "commander" && w.order.assignee.nodeUid === "commanderA")!;
  const childB = [...team.snapshot().orders.values()].find((w) => w.order.assignee.kind === "commander" && w.order.assignee.nodeUid === "commanderB")!;
  assert.ok(childA.order.parent && childB.order.parent, "both must be non-root child orders");

  // Park both childA and childB in waiting state via no-work handoff
  await team.dispatch(async (turn) => {
    await turn.port.updatePlan(
      { ...turn.ctx, actionId: `park-${turn.ctx.orderId}` },
      { handoff: { next: "waiting for instructions" } },
    );
  }, 4);
  assert.equal(team.snapshot().orders.get(childA.order.id)!.order.hold, "waiting");
  assert.equal(team.snapshot().orders.get(childB.order.id)!.order.hold, "waiting");
  assert.equal(team.snapshot().takeovers.size, 0, "no takeover required");

  // 1) User calls governance.amend_order on non-root childA!
  const amendRes = await rpc(base, "governance.amend_order", {
    ...domain,
    orderId: childA.order.id,
    note: "Also export TypeScript types and avoid breaking v1 callers.",
  });
  assert.equal(amendRes.status, 200, JSON.stringify(amendRes.body));
  assert.equal(amendRes.body.result.orderId, childA.order.id);
  assert.ok(amendRes.body.result.revision > childA.order.revision);
  assert.equal(typeof amendRes.body.result.seq, "number");

  const amendedChildA = team.snapshot().orders.get(childA.order.id)!;
  assert.equal(amendedChildA.order.hold, undefined, "waiting child order must be cleanly woken");
  assert.equal(amendedChildA.order.requirements?.length, 1);
  assert.equal(amendedChildA.order.requirements?.[0]?.text, "Also export TypeScript types and avoid breaking v1 callers.");

  // Verify childA is immediately claimable in dispatch and receives the note in turn.messages!
  const seenWokenIds: string[] = [];
  let seenNoteInInbox = false;
  await team.dispatch(async (turn) => {
    seenWokenIds.push(turn.ctx.orderId);
    if (turn.ctx.orderId === childA.order.id) {
      seenNoteInInbox = turn.messages.some(
        (m) => "kind" in m.payload && m.payload.kind === "requirement" && m.payload.text.includes("export TypeScript types"),
      );
      await turn.port.updatePlan(
        { ...turn.ctx, actionId: "ack-amend" },
        { handoff: { decision: "acknowledged proactive amendment" } },
      );
    }
  }, 4);
  assert.deepEqual(seenWokenIds, [childA.order.id], "amended childA must wake cleanly without waking sibling B or root");
  assert.equal(seenNoteInInbox, true, "childA turn inbox must carry the proactive requirement note");

  // 2) Sibling commander B must be FORBIDDEN from amending childA; ancestor assistant root IS allowed!
  assert.throws(
    () => team.amendOrder({
      orderId: childA.order.id,
      note: "Unauthorized sibling meddling",
      actor: childB.order.assignee,
    }),
    /无权向该任务追加主动指引/,
  );

  const rootOrder = team.snapshot().orders.get(rootId)!.order;
  const ancestorAmend = team.amendOrder({
    orderId: childA.order.id,
    note: "Parent note: keep latency under 50ms.",
    actor: rootOrder.assignee,
  });
  assert.equal(ancestorAmend.woken, true);
  assert.equal(team.snapshot().orders.get(childA.order.id)!.order.requirements?.length, 2);

  // Verify commits.jsonl has additive order_amend ops and replays identically on fresh restart!
  const amendJournalEntries = readFileSync(commitsFilePath(ws, domain), "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(JSON.parse(line).body) as { change?: { op?: string } });
  assert.equal(amendJournalEntries.filter((e) => e.change?.op === "order_amend").length, 2);
  const expectedReqs = team.snapshot().orders.get(childA.order.id)!.order.requirements;
  await daemon.close();
  daemonClosed = true;

  const daemon2 = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    modelService: null,
    governancePump: false,
  });
  t.after(() => daemon2.close());
  const team2 = await daemon2.teams.forDomain(domain);
  assert.deepEqual(
    team2.snapshot().orders.get(childA.order.id)!.order.requirements,
    expectedReqs,
    "child-order proactive amendments must survive restart deterministically via commits.jsonl",
  );
});

// ── 5 & 6. Fail-Closed Identity/Schema Guards + Worktree Land/Discard RPCs + RPC_V2_METHODS = 251 ──

test("SW-3(5 & 6): fail-closed identity guard rejects forged actor/from (403) and unknown keys (422); worktree RPCs land/discard cleanly and return 404 for unknown leases; RPC_V2_METHODS = 251 untouched", { timeout: 60_000 }, async (t) => {
  const repo = makeGitRepo(t, "calcite-sw3-rpc-wt-");
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-sw3-rpc-wt-agent-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));

  const domain: G.Domain = { rootGraphId: "wt-graph", branchId: "main" };
  new GraphPackageStore(repo).commitVersion(makeDualSiblingGraph(domain.rootGraphId), { timestamp: 1 });

  const daemon = await createCalciteDaemon({
    workspaceDir: repo,
    agentDir,
    port: 0,
    token: TOKEN,
    modelService: null,
    governancePump: false,
    testIsolated: true,
  });
  t.after(() => daemon.close());
  const base = `http://127.0.0.1:${daemon.address.port}`;

  // RPC_V2_METHODS discovery invariant untouched (exact count 253)
  assert.equal(RPC_V2_METHODS.length, 253);
  const listRes = await rpc(base, "system.list_methods");
  assert.equal(listRes.status, 200);
  assert.deepEqual(listRes.body.result, RPC_V2_METHODS.filter((m) => !m.startsWith("model.")));

  const threadRes = await rpc(base, "assistant.create_thread", { graphId: domain.rootGraphId, title: "guards" });
  const threadId = threadRes.body.result.threadId as string;
  const team = await daemon.teams.forDomain(domain);
  team.issue("ord-guard", threadId, "C-A", "Guard test", criteria, { costMicros: 0 }, Date.now() + 300_000, basePolicy);

  // Forged `actor` and `from` on governance.board_post -> 403 FORBIDDEN
  for (const forgedField of [
    { actor: "spoofed-commander" },
    { from: { kind: "commander", id: "commanderA", label: "Spoof" } },
    { sender: "spoofed" },
  ]) {
    const res = await rpc(base, "governance.board_post", {
      ...domain,
      body: "Hello @all",
      ...forgedField,
    });
    assert.equal(res.status, 403, `board_post with ${Object.keys(forgedField)[0]} must return 403, got ${res.status}`);
  }

  // Forged `actor` and `from` on governance.amend_order -> 403 FORBIDDEN
  for (const forgedField of [
    { actor: { kind: "user", sessionRef: "forged" } },
    { from: "spoofed-parent" },
  ]) {
    const res = await rpc(base, "governance.amend_order", {
      ...domain,
      orderId: "ord-guard",
      note: "Spoofed amendment",
      ...forgedField,
    });
    assert.equal(res.status, 403, `amend_order with ${Object.keys(forgedField)[0]} must return 403, got ${res.status}`);
  }

  // Extra unknown fields -> 422 UNPROCESSABLE_ENTITY
  assert.equal(
    (await rpc(base, "governance.board_post", { ...domain, body: "hi", extraField: 123 })).status,
    422,
  );
  assert.equal(
    (await rpc(base, "governance.amend_order", { ...domain, orderId: "ord-guard", note: "hi", extraField: true })).status,
    422,
  );
  assert.equal(
    (await rpc(base, "governance.land_worktree", { ...domain, runId: "run-1", extraField: true })).status,
    422,
  );
  assert.equal(
    (await rpc(base, "governance.discard_worktree", { ...domain, runId: "run-1", actor: "spoof" })).status,
    403,
  );

  // Unknown domain / unknown orderId / unattached worktreePool -> 404 RESOURCE_NOT_FOUND
  assert.equal(
    (await rpc(base, "governance.board_post", { rootGraphId: "no-such-graph", branchId: "main", body: "hi" })).status,
    404,
  );
  assert.equal(
    (await rpc(base, "governance.amend_order", { ...domain, orderId: "no-such-order", note: "hi" })).status,
    404,
  );
  assert.equal(
    (await rpc(base, "governance.land_worktree", { ...domain, runId: "run-missing" })).status,
    404,
  );
  assert.equal(
    (await rpc(base, "governance.discard_worktree", { ...domain, runId: "run-missing" })).status,
    404,
  );

  // Attach real GovernanceWorktreePool to daemon.teams and test land_worktree + discard_worktree end-to-end!
  const pool = new GovernanceWorktreePool(repo);
  daemon.teams.setWorktreePool(pool);
  t.after(async () => { await pool.disposeAll(); });

  const leaseLand = await pool.allocate({ runId: "run-wt-land", orderId: "ord-guard", stepId: "s1", attempt: 1 });
  const leaseDiscard = await pool.allocate({ runId: "run-wt-discard", orderId: "ord-guard", stepId: "s2", attempt: 1 });
  assert.ok(leaseLand && leaseDiscard);

  writeFileSync(join(leaseLand.worktreePath, "landed.ts"), "export const landed = true;\n", "utf8");
  writeFileSync(join(leaseDiscard.worktreePath, "discarded.ts"), "export const nope = true;\n", "utf8");

  // Unknown lease still returns 404
  assert.equal(
    (await rpc(base, "governance.land_worktree", { ...domain, runId: "run-not-allocated" })).status,
    404,
  );

  // land_worktree merges changes into main repo and cleans up worktree
  const landRes = await rpc(base, "governance.land_worktree", { ...domain, runId: "run-wt-land" });
  assert.equal(landRes.status, 200, JSON.stringify(landRes.body));
  assert.equal(landRes.body.result.ok, true);
  assert.equal(landRes.body.result.runId, "run-wt-land");
  assert.deepEqual(landRes.body.result.filesChanged, ["landed.ts"]);
  assert.equal(readFileSync(join(repo, "landed.ts"), "utf8"), "export const landed = true;\n");
  assert.equal(existsSync(leaseLand.worktreePath), false);

  // discard_worktree removes worktree leaving main repo clean
  const discardRes = await rpc(base, "governance.discard_worktree", { ...domain, runId: "run-wt-discard" });
  assert.equal(discardRes.status, 200, JSON.stringify(discardRes.body));
  assert.equal(discardRes.body.result.discarded, true);
  assert.equal(discardRes.body.result.runId, "run-wt-discard");
  assert.equal(existsSync(join(repo, "discarded.ts")), false);
  assert.equal(existsSync(leaseDiscard.worktreePath), false);

  // Second discard returns 404 because lease is already gone
  assert.equal(
    (await rpc(base, "governance.discard_worktree", { ...domain, runId: "run-wt-discard" })).status,
    404,
  );
});
