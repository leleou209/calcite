/**
 * Wave C · GV-3 (30s Live Stall Watchdog, Persisted Ephemeral State Crash Reconciliation,
 * O(delta) GovernanceStore Projection Snapshots) & GV-5 (Cross-Mission `_playbook`
 * Institutional Memory Distillation & CJK/Path Retrieval Seeding).
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalJson,
  sha256Hex,
  type Governance as G,
  type GraphTopologyDef,
} from "@calcite/contract";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import { GlobalVaultStore } from "@calcite/node-agent";
import {
  EphemeralWorkerPool,
  ephemeralStatePathFor,
  type EphemeralStateSnapshot,
} from "../../apps/daemon/src/governance/ephemeral-pool.ts";
import { reconcileInterruptedEphemeralRuns } from "../../apps/daemon/src/governance/host/host-ephemeral-runs.ts";
import {
  getMissionCabinetView,
  provisionMissionVault,
  readMissionVault,
  updateMissionVault,
} from "../../apps/daemon/src/governance/mission-vault.ts";
import {
  distillMissionToPlaybook,
  loadPlaybookLessons,
  playbookPathsFor,
  retrievePlaybookLessonsForMission,
} from "../../apps/daemon/src/governance/playbook-distiller.ts";
import { GovernanceEventBridge } from "../../apps/daemon/src/governance/runtime/event-bridge.ts";
import { GovernanceModelController } from "../../apps/daemon/src/governance/runtime/model-fallback.ts";
import { GovernanceQuotaGate } from "../../apps/daemon/src/governance/runtime/quota-gate.ts";
import { CommanderSessionPool } from "../../apps/daemon/src/governance/runtime/session-pool.ts";
import { GovernanceTurnPump } from "../../apps/daemon/src/governance/runtime/turn-pump.ts";
import type {
  GovernanceRuntimeDeps,
  GovernanceStreamEvent,
  StalledSubtreeReport,
  Team,
} from "../../apps/daemon/src/governance/runtime/types.ts";
import {
  batch,
  openStore,
  PROJECTION_SNAPSHOT_FILENAME,
} from "../../apps/daemon/src/governance/store.ts";

function makeTempDir(t: { after(fn: () => void): void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* ignore Windows handle release race */
    }
  });
  return dir;
}

function makeSwarmGraph(graphId: string): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: graphId,
    name: "Wave C GV-3/GV-5 Swarm",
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
          label: "Lead Commander",
          authority: { role: "commander", commanderId: "cmd_lead", level: 1 },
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

// ── 1. GV-3 Live 30s Stall Watchdog in GovernanceTurnPump ────────────────────

test("GV3-1: GovernanceTurnPump live stall watchdog emits governance_stall_warning, triggers callback & clears cleanly on close/dispose", async (t) => {
  const ws = makeTempDir(t, "calcite-gv3-watchdog-");
  const domain: G.Domain = { rootGraphId: "g-watchdog", branchId: "main" };
  let clock = 100_000;
  const now = () => clock;

  const streamEvents: GovernanceStreamEvent[] = [];
  const callbackReports: StalledSubtreeReport[][] = [];

  const eventBridge = new GovernanceEventBridge({
    timelineDir: join(ws, ".calcite", "timeline"),
    now,
    onGovernanceStreamEvent: (ev) => streamEvents.push(ev),
  });
  const sessionPool = new CommanderSessionPool(now);

  const parentActor: G.Endpoint = {
    ...domain,
    kind: "commander",
    chamberPath: [],
    nodeUid: "cmd_lead",
    incarnation: "inc-lead",
  };
  const childActor: G.Endpoint = {
    ...domain,
    kind: "commander",
    chamberPath: [],
    nodeUid: "cmd_sub",
    incarnation: "inc-sub",
  };
  const issuer: G.Endpoint = { ...domain, kind: "assistant", threadId: "th-wd" };

  const orders = new Map<string, G.OrderWrite>([
    [
      "ord-parent",
      {
        expectedRevision: 1,
        order: {
          id: "ord-parent",
          issuer,
          assignee: parentActor,
          objective: "Coordinate sub-task",
          criteria: [{ id: "c1", text: "Done" }],
          limits: { costMicros: 0, maxNodes: 4, maxDepth: 2, parallelism: 2, maxAttempts: 2, maxIdleTurns: 4 },
          attempt: 1,
          revision: 2,
          mode: "bounded",
          policyRevision: 1,
          status: "running",
          hold: "waiting",
        },
        goals: [{ id: "g1", title: "Sub", status: "active" }],
        steps: [
          {
            id: "s-child",
            goalId: "g1",
            needs: [],
            expected: "Finish sub",
            assignee: childActor,
            status: "running",
            execution: { kind: "child", orderId: "ord-child" },
          },
        ],
      },
    ],
    [
      "ord-child",
      {
        expectedRevision: 1,
        order: {
          id: "ord-child",
          parent: { orderId: "ord-parent", stepId: "s-child" },
          issuer: parentActor,
          assignee: childActor,
          objective: "Deadlocked child",
          criteria: [{ id: "c1", text: "Done" }],
          limits: { costMicros: 0, maxNodes: 2, maxDepth: 1, parallelism: 1, maxAttempts: 2, maxIdleTurns: 4 },
          attempt: 1,
          revision: 2,
          mode: "bounded",
          policyRevision: 1,
          status: "running",
          hold: "paused", // Deadlocked / held child -> parent waiting forever!
        },
        goals: [],
        steps: [],
      },
    ],
  ]);

  const fakeTeam = {
    snapshot: () => ({
      orders,
      receipts: new Map(),
      reports: new Map(),
      rulings: new Map(),
      requests: new Map(),
      resolutions: new Map(),
      policies: new Map(),
      previews: new Map(),
      messages: new Map(),
      consumed: new Set(),
      effects: new Map(),
      results: new Map(),
      leases: new Map(),
      takeovers: new Map(),
      ledger: { accounts: new Map(), reservations: new Map(), entries: new Map(), approvals: new Set(), forwarded: new Map() },
      boardMessages: [],
    }),
    recover: async () => undefined,
    dispatch: async () => undefined,
  } as unknown as Team;

  const deps = {
    workspaceDir: () => ws,
    teams: () => ({ forDomain: async () => fakeTeam }),
    packageStore: () => ({ loadTopology: () => undefined }),
    prefabs: () => ({ get: () => undefined }),
    archive: () => ({ listBranches: () => ({ branches: [{ id: "main" }] }) }),
    catalog: () => ({ listGraphs: () => [] }),
    executorFactory: () => ({ create: async () => { throw new Error("unused"); } }),
    assistant: () => undefined,
    publish: () => undefined,
  } as unknown as GovernanceRuntimeDeps;

  const modelController = new GovernanceModelController({ deps, getThreadModelOverride: () => undefined });
  const quotaGate = new GovernanceQuotaGate({
    deps,
    now,
    isStopped: () => false,
    isEnabled: () => true,
    getThreadModelOverride: () => undefined,
    clearAssistantBusy: () => undefined,
    onQuotaWake: () => undefined,
    onTurnEvent: () => undefined,
    modelController,
  });

  const pump = new GovernanceTurnPump({
    deps,
    enabled: true,
    assistantBusyBackoffMs: 250,
    now,
    getAssistantService: () => undefined,
    handleTurn: async () => undefined,
    report: () => undefined,
    eventBridge,
    quotaGate,
    sessionPool,
    stallWatchdogIntervalMs: 25,
    stallThresholdMs: 500,
    onStallDetected: (reports) => {
      callbackReports.push([...reports]);
    },
  });
  t.after(() => pump.dispose());

  // Seed domain entry with loaded team and track waiting parent at t=100_000
  const entry = pump.entry(domain);
  entry.team = Promise.resolve(fakeTeam);
  pump.afterCommit(domain, fakeTeam);
  assert.equal(pump.stallWatchdogActive, true, "afterCommit with active order must arm .unref() stall watchdog");

  // Advance logical clock beyond threshold (500ms) so the live timer sweep fires!
  clock += 1_000;
  for (let i = 0; i < 20 && streamEvents.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }

  const warning = streamEvents.find((e) => e.type === "governance_stall_warning");
  assert.ok(warning, "live stall watchdog must automatically emit governance_stall_warning");
  if (warning && warning.type === "governance_stall_warning") {
    assert.equal(warning.data.orderId, "ord-parent");
    assert.deepEqual(warning.data.waitingStepIds, ["s-child"]);
    assert.equal(warning.data.childStatuses[0]?.orderId, "ord-child");
    assert.equal(warning.data.childStatuses[0]?.hold, "paused");
    assert.ok(warning.data.stalledMs >= 500);
  }
  assert.equal(callbackReports.length >= 1, true, "onStallDetected callback must be invoked");
  assert.equal(callbackReports[0]?.[0]?.orderId, "ord-parent");

  const timeline = eventBridge.readTimeline({ ...domain, orderId: "ord-parent" });
  assert.ok(timeline.some((e) => e.type === "tool" && e.tool === "stall-watchdog"));

  // Clean shutdown stops watchdog timer immediately (zero leaked timers)
  pump.close();
  assert.equal(pump.stallWatchdogActive, false, "close() must clear stall watchdog timer");
  const prevCount = streamEvents.length;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(streamEvents.length, prevCount, "no stall events may fire after close()");
});

// ── 2. GV-3 Crash-Resilient Persisted Ephemeral State ────────────────────────

test("GV3-2: ephemeral-state.json persists workers/runs atomically and crash boot reconciliation avoids duplicate respawn", async (t) => {
  const ws = makeTempDir(t, "calcite-gv3-eph-");
  const domain: G.Domain = { rootGraphId: "g-eph-persist", branchId: "main" };
  const statePath = ephemeralStatePathFor(ws, domain);
  let clock = 50_000;
  const now = () => (clock += 10);

  // Phase 1: Simulate active pool writing state before hard crash
  const poolBeforeCrash = new EphemeralWorkerPool({ stateFilePath: statePath, now });
  poolBeforeCrash.spawn({
    workerId: "eph_archived",
    orderId: "ord-1",
    stepId: "s1",
    prefabId: "builtin:engineer",
    label: "Archived Before Crash",
    status: "working",
    currentTool: "bash",
  });
  poolBeforeCrash.recordRun({
    runId: "run-archived",
    effectId: "act-archived",
    orderId: "ord-1",
    stepId: "s1",
    workerId: "eph_archived",
    prefabId: "builtin:engineer",
    label: "Archived Before Crash",
    state: "running",
    startedAt: now(),
    updatedAt: now(),
  });
  poolBeforeCrash.spawn({
    workerId: "eph_crashed",
    orderId: "ord-1",
    stepId: "s2",
    prefabId: "builtin:engineer",
    label: "Interrupted Mid-Flight",
    status: "working",
    currentTool: "edit",
    worktreePath: join(ws, ".calcite", "worktrees", "run-crashed"),
  });
  poolBeforeCrash.recordRun({
    runId: "run-crashed",
    effectId: "act-crashed",
    orderId: "ord-1",
    stepId: "s2",
    workerId: "eph_crashed",
    prefabId: "builtin:engineer",
    label: "Interrupted Mid-Flight",
    state: "running",
    startedAt: now(),
    updatedAt: now(),
  });
  assert.equal(existsSync(statePath), true, "ephemeral-state.json must exist on disk");

  // Phase 2: Fresh boot pool rehydrates & reconciles interrupted runs
  const poolAfterBoot = new EphemeralWorkerPool({ stateFilePath: statePath, now });
  const reconciled = reconcileInterruptedEphemeralRuns({
    ephemeralPool: poolAfterBoot,
    archivedEntryExists: (workerId, runId) => workerId === "eph_archived" && runId === "run-archived",
    now,
  });
  assert.equal(reconciled.promotedToEnded.length, 1);
  assert.equal(reconciled.promotedToEnded[0]?.effectId, "act-archived");
  assert.equal(reconciled.markedInterrupted.length, 1);
  assert.equal(reconciled.markedInterrupted[0]?.effectId, "act-crashed");
  assert.equal(reconciled.markedInterrupted[0]?.state, "interrupted");
  assert.equal(poolAfterBoot.get("eph_archived")?.status, "done");
  assert.equal(poolAfterBoot.get("eph_crashed")?.status, "idle");
  assert.equal(poolAfterBoot.get("eph_crashed")?.currentTool, undefined);

  const persistedAfter = JSON.parse(readFileSync(statePath, "utf8")) as EphemeralStateSnapshot;
  assert.equal(persistedAfter.runs.find((r) => r.effectId === "act-archived")?.state, "ended");
  assert.equal(persistedAfter.runs.find((r) => r.effectId === "act-crashed")?.state, "interrupted");

  // Phase 3: End-to-end daemon restart with in-flight ephemeral step does NOT re-spawn duplicate!
  const wsE2E = makeTempDir(t, "calcite-gv3-eph-e2e-");
  const graphId = "g-eph-crash-e2e";
  const domE2E: G.Domain = { rootGraphId: graphId, branchId: "main" };
  new GraphPackageStore(wsE2E).commitVersion(makeSwarmGraph(graphId), { timestamp: 1 });

  let firstStartCalls = 0;
  let notifyEntered!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    notifyEntered = resolve;
  });
  let releaseHanging!: () => void;
  const hangGate = new Promise<void>((resolve) => {
    releaseHanging = resolve;
  });
  t.after(() => releaseHanging());

  let daemon1Closed = false;
  const daemon1 = await createCalciteDaemon({
    workspaceDir: wsE2E,
    port: 0,
    testIsolated: true,
    governancePump: false,
    modelService: null,
  });
  t.after(async () => {
    releaseHanging();
    if (!daemon1Closed) await daemon1.close();
  });
  daemon1.teams.setEphemeralExecutor(async () => {
    firstStartCalls += 1;
    notifyEntered();
    await hangGate;
    return { status: "completed", runId: "never", output: { content: "" } };
  });

  const team1 = await daemon1.teams.forDomain(domE2E);
  team1.issue(
    "ord-crash",
    "th-crash",
    "cmd_lead",
    "Run ephemeral step",
    [{ id: "c1", text: "ok" }],
    { costMicros: 0, maxNodes: 4, maxDepth: 2, parallelism: 2, maxAttempts: 2, maxIdleTurns: 4 },
    undefined,
    { allowedPrefabIds: ["builtin:commander", "builtin:engineer"], allowCreation: true, allowDelegation: true, humanFinalReview: false },
  );
  await team1.dispatch(async (turn) => {
    const p = await turn.port.updatePlan({ ...turn.ctx, actionId: "p-crash" }, {
      goals: [{ id: "g1", title: "Work" }],
      steps: [{ id: "s_eph", goalId: "g1", needs: [], expected: "Edit", assigneeRef: "ephemeral:builtin:engineer" }],
    });
    await turn.port.runStep(
      { ...turn.ctx, revision: p.revision, actionId: "run-crash-1" },
      "s_eph",
      { mode: "run_single_node", memberRef: "ephemeral:builtin:engineer" },
    );
  });
  await team1.recover();
  await firstEntered;
  assert.equal(firstStartCalls, 1);

  const e2eStateFile = ephemeralStatePathFor(wsE2E, domE2E);
  assert.equal(existsSync(e2eStateFile), true, "live ephemeral run must be persisted to ephemeral-state.json");
  daemon1Closed = true;
  await daemon1.close();
  releaseHanging();

  // Boot fresh daemon on same workspace -> reconcile must NOT re-spawn duplicate!
  let secondStartCalls = 0;
  const daemon2 = await createCalciteDaemon({
    workspaceDir: wsE2E,
    port: 0,
    testIsolated: true,
    governancePump: false,
    modelService: null,
  });
  t.after(async () => daemon2.close());
  daemon2.teams.setEphemeralExecutor(async () => {
    secondStartCalls += 1;
    return { status: "completed", runId: "dup", output: { content: "should-not-run" } };
  });

  const team2 = await daemon2.teams.forDomain(domE2E);
  await team2.recover();
  assert.equal(secondStartCalls, 0, "boot reconcile of interrupted ephemeral run must NOT blindly respawn a duplicate worker");

  // Corrupt ephemeral-state.json degrades safely without crashing boot
  writeFileSync(statePath, "{corrupt json", "utf8");
  const poolCorrupt = new EphemeralWorkerPool({ stateFilePath: statePath, now });
  assert.deepEqual(poolCorrupt.list(), []);
});

// ── 3. GV-3 Periodic GovernanceStore Projection Checkpointing ────────────────

test("GV3-3: GovernanceStore writes periodic projection-snapshot.json, cold-reopens in O(delta), and falls back cleanly on corruption", async (t) => {
  const ws = makeTempDir(t, "calcite-gv3-snap-");
  const domain: G.Domain = { rootGraphId: "g-snap", branchId: "main" };
  const issuer: G.Endpoint = { ...domain, kind: "assistant", threadId: "th-snap" };
  const actor: G.Endpoint = { ...domain, kind: "commander", chamberPath: [], nodeUid: "cmd_lead", incarnation: "inc1" };

  const openStores: Array<{ close(): void }> = [];
  t.after(() => {
    for (const s of openStores) {
      try { s.close(); } catch { /* ignore */ }
    }
  });
  const store1 = await openStore(ws, domain, () => undefined, { snapshotEvery: 5 });
  openStores.push(store1);

  // Commit #1: issue root order
  const order1: G.Order = {
    id: "ord-snap-1",
    issuer,
    assignee: actor,
    objective: "Snapshot benchmark order",
    criteria: [{ id: "c1", text: "pass" }],
    limits: { costMicros: 0, maxNodes: 4, maxDepth: 2, parallelism: 2, maxAttempts: 2, maxIdleTurns: 4 },
    attempt: 1,
    revision: 1,
    mode: "bounded",
    policyRevision: 1,
    status: "issued",
  };
  const c1 = batch(domain, "act-issue", sha256Hex("issue"), { order: order1, expectedRevision: null, steps: [], goals: [] });
  c1.policies.push({
    orderId: order1.id,
    expectedRevision: null,
    policy: { revision: 1, allowedPrefabIds: ["builtin:engineer"], allowCreation: true, allowDelegation: true, humanFinalReview: false },
  });
  store1.commit({ kind: "system", causeId: "init" }, c1);

  // Commits #2..#7: 6 sequential board_post commits (snapshot fires at seq=5, leaving 2 tail commits: seq 6 & 7)
  for (let i = 1; i <= 6; i += 1) {
    const change: G.Change & { op: "board_post"; boardMessage: unknown } = {
      rootGraphId: domain.rootGraphId,
      branchId: domain.branchId,
      actionId: `board-${i}`,
      requestHash: sha256Hex(`board-${i}`),
      primaryOrderId: order1.id,
      writes: [],
      ledger: [],
      reports: [],
      rulings: [],
      requests: [],
      resolutions: [],
      policies: [],
      previews: [],
      consumedIds: [],
      outgoing: [],
      effects: [],
      results: [],
      auditRef: `board-${i}`,
      receipt: { actionId: `board-${i}`, orderId: order1.id, revision: 1, outcome: "applied" },
      op: "board_post",
      boardMessage: {
        id: `bm_${i}`,
        seq: i,
        orderId: order1.id,
        kind: "update",
        body: `Progress note #${i}`,
        mentions: [],
        attachments: [],
        from: { kind: "commander", id: "cmd_lead", label: "Lead" },
        at: 10_000 + i,
      },
    };
    store1.commit({ kind: "system", causeId: `board-${i}` }, change);
  }

  const meta1 = store1.snapshotMeta();
  assert.equal(meta1.lastSnapshotSeq, 5, "snapshot must checkpoint at commit #5");
  assert.ok(meta1.snapshotPath.endsWith(PROJECTION_SNAPSHOT_FILENAME));
  assert.equal(existsSync(meta1.snapshotPath), true);

  const expectedSnap = store1.snapshot();
  const expectedJournal = store1.readJournal(order1.id);
  store1.close();

  // Cold reopen -> MUST load seq=5 from projection-snapshot.json and replay ONLY 2 tail commits!
  const store2 = await openStore(ws, domain, () => undefined, { snapshotEvery: 5 });
  openStores.push(store2);
  const meta2 = store2.snapshotMeta();
  assert.equal(meta2.loadedFromSnapshotSeq, 5, "cold open must load snapshot at seq=5");
  assert.equal(meta2.replayedTailCount, 2, "cold open must replay ONLY 2 tail commits (O(delta))");
  assert.equal(canonicalJson(store2.snapshot().orders.get(order1.id)), canonicalJson(expectedSnap.orders.get(order1.id)));
  assert.equal(store2.snapshot().boardMessages?.length, 6);
  assert.deepEqual(store2.readJournal(order1.id), expectedJournal);
  store2.close();

  // Corrupt snapshot Case A: invalid JSON -> falls back seamlessly to full replay (7 commits)
  writeFileSync(meta2.snapshotPath, "{broken snapshot json", "utf8");
  const storeCorruptA = await openStore(ws, domain, () => undefined, { snapshotEvery: 5 });
  openStores.push(storeCorruptA);
  assert.equal(storeCorruptA.snapshotMeta().loadedFromSnapshotSeq, 0);
  assert.equal(storeCorruptA.snapshotMeta().replayedTailCount, 7);
  assert.equal(storeCorruptA.snapshot().boardMessages?.length, 6);
  storeCorruptA.close();

  // Corrupt snapshot Case B: tampered checksum -> falls back cleanly
  const validText = JSON.stringify({ schemaVersion: 1, seq: 5, domain, checksum: "deadbeef", payload: "{}" });
  writeFileSync(meta2.snapshotPath, validText, "utf8");
  const storeCorruptB = await openStore(ws, domain, () => undefined, { snapshotEvery: 5 });
  openStores.push(storeCorruptB);
  assert.equal(storeCorruptB.snapshotMeta().loadedFromSnapshotSeq, 0);
  assert.equal(storeCorruptB.snapshotMeta().replayedTailCount, 7);
  assert.equal(storeCorruptB.snapshot().boardMessages?.length, 6);
  storeCorruptB.close();

  // Corrupt snapshot Case C: valid checksum but seq ahead of commits.jsonl -> falls back cleanly
  const aheadPayload = JSON.stringify({
    state: { orders: { __calciteMap__: [] }, receipts: { __calciteMap__: [] }, leases: { __calciteMap__: [] } },
    history: { __calciteMap__: [] },
    previous: { __calciteMap__: [] },
  });
  writeFileSync(
    meta2.snapshotPath,
    JSON.stringify({ schemaVersion: 1, seq: 999, domain, checksum: sha256Hex(aheadPayload), payload: aheadPayload }),
    "utf8",
  );
  const storeCorruptC = await openStore(ws, domain, () => undefined, { snapshotEvery: 5 });
  openStores.push(storeCorruptC);
  assert.equal(storeCorruptC.snapshotMeta().loadedFromSnapshotSeq, 0);
  assert.equal(storeCorruptC.snapshotMeta().replayedTailCount, 7);
  assert.equal(storeCorruptC.snapshot().boardMessages?.length, 6);
  storeCorruptC.close();
});

// ── 4. GV-5 Institutional Playbook Distillation & Follow-Up Seeding ──────────

test("GV5-1: Root mission acceptance distills contracts, steers & mechanical rework hints into _playbook and seeds Prior Repo Lessons into follow-up missions", async (t) => {
  const ws = makeTempDir(t, "calcite-gv5-playbook-");
  const graphId = "g-gv5-playbook";
  const domain: G.Domain = { rootGraphId: graphId, branchId: "main" };
  new GraphPackageStore(ws).commitVersion(makeSwarmGraph(graphId), { timestamp: 1 });

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    testIsolated: true,
    governancePump: false,
    modelService: null,
  });
  t.after(async () => daemon.close());
  daemon.teams.setEphemeralExecutor(async (req) => ({
    status: "completed",
    runId: req.runId,
    output: { content: "Updated apps/daemon/src/auth/token.ts cleanly and pnpm typecheck passed." },
  }));

  const team = await daemon.teams.forDomain(domain);
  const policy: Omit<G.Policy, "revision"> = {
    allowedPrefabIds: ["builtin:commander", "builtin:engineer"],
    allowCreation: true,
    allowDelegation: true,
    humanFinalReview: false,
  };

  // Mission 1: Start root mission, record contracts, human CJK steer, board @all steer, and rework ruling
  const m1 = team.start("th-m1", {
    objective: "重构认证模块 apps/daemon/src/auth/token.ts 并补齐令牌刷新校验",
    criteria: [{ id: "C1", text: "所有认证测试通过且不触碰计费模块" }],
    mode: "bounded",
    policy,
    idempotencyKey: "m1-root",
  });
  const m1OrderId = m1.orderId;

  // Write verified contract into Mission 1 vault
  updateMissionVault(daemon.vault, {
    rootOrderId: m1OrderId,
    file: "contracts.md",
    mode: "replace",
    content: [
      `# Shared Contracts — ${m1OrderId}`,
      "",
      "## Interface & Data Contracts",
      "",
      "- `apps/daemon/src/auth/token.ts` 令牌校验接口必须使用 constant-time 比较并由 `builtin:engineer` 维护",
      "",
      "## Path Ownership & Sharding",
      "",
      "- `apps/daemon/src/auth/**` 严禁与 `src/billing/charge.ts` 混改",
      "",
    ].join("\n"),
    updatedBy: "lead",
  });

  // Human requirement amendment (appends to constraints.md too)
  team.amendRoot("th-m1", {
    orderId: m1OrderId,
    expectedRevision: 1,
    requirement: "严禁修改 src/billing/charge.ts 计费代码，认证改动必须跑通 pnpm typecheck",
    idempotencyKey: "amend-m1-1",
  });

  // Shared board @all steer
  team.postBoardMessage({
    orderId: m1OrderId,
    kind: "steer",
    mentions: ["all"],
    body: "认证失败必须返回 401 并脱敏 Bearer Token 日志",
    from: { kind: "user", id: "u1", label: "Owner" },
  });

  // Execute step s1 via ephemeral engineer -> accept s1 -> submit report #1 -> rework with mechanical failure hint -> report #2 -> accept!
  await team.dispatch(async (turn) => {
    const p = await turn.port.updatePlan({ ...turn.ctx, actionId: "plan-m1" }, {
      goals: [{ id: "g1", title: "Auth refactor" }],
      steps: [{ id: "s1", goalId: "g1", needs: [], expected: "Refactor token.ts", assigneeRef: "ephemeral:builtin:engineer" }],
    });
    await turn.port.runStep(
      { ...turn.ctx, revision: p.revision, actionId: "run-m1-s1" },
      "s1",
      { mode: "run_single_node", memberRef: "ephemeral:builtin:engineer" },
    );
  });

  for (let i = 0; i < 15; i += 1) {
    await team.recover();
    const st = team.snapshot().orders.get(m1OrderId)!.steps.find((s) => s.id === "s1")!;
    if (st.status === "review") break;
    await new Promise((r) => setTimeout(r, 20));
  }

  let acceptedRunId = "";
  await team.dispatch(async (turn) => {
    const s1 = turn.state.steps.find((s) => s.id === "s1")!;
    assert.equal(s1.status, "review");
    assert.equal(s1.execution?.kind, "run");
    acceptedRunId = s1.execution.runId;
    const acc = await turn.port.reviewStep(
      { ...turn.ctx, actionId: "acc-m1-s1" },
      "s1",
      acceptedRunId,
      { kind: "accept" },
    );
    await turn.port.report(
      { ...turn.ctx, revision: acc.revision, actionId: "rep-m1-1" },
      {
        final: true,
        summary: "First attempt on auth token",
        proofs: [{ criterionId: "C1", ref: acceptedRunId }],
      },
    );
  });

  const snapRep1 = team.snapshot();
  const ordRep1 = snapRep1.orders.get(m1OrderId)!.order;
  const rep1 = snapRep1.reports.get(ordRep1.activeReportId!)!;
  team.reviewRoot(
    { ...domain, kind: "assistant", threadId: "th-m1" },
    {
      target: {
        orderId: m1OrderId,
        attempt: ordRep1.attempt,
        reportId: rep1.id,
        reportSeq: rep1.seq,
        expectedRevision: ordRep1.revision,
      },
      decision: {
        kind: "rework",
        reason: "Mechanical check failed: OUTSIDE_OWNED_PATHS touched src/billing/charge.ts during builtin:engineer run",
        criterionIds: ["C1"],
      },
    },
  );

  await team.dispatch(async (turn) => {
    await turn.port.report(
      { ...turn.ctx, actionId: "rep-m1-2" },
      {
        final: true,
        summary: "Fixed auth token module cleanly",
        proofs: [{ criterionId: "C1", ref: acceptedRunId }],
      },
    );
  });

  const snapRep2 = team.snapshot();
  const ordRep2 = snapRep2.orders.get(m1OrderId)!.order;
  const rep2 = snapRep2.reports.get(ordRep2.activeReportId!)!;
  team.reviewRoot(
    { ...domain, kind: "assistant", threadId: "th-m1" },
    {
      target: {
        orderId: m1OrderId,
        attempt: ordRep2.attempt,
        reportId: rep2.id,
        reportSeq: rep2.seq,
        expectedRevision: ordRep2.revision,
      },
      decision: { kind: "accept", reason: "Verified clean" },
    },
  );

  // Verify automatic post-acceptance distillation created `_playbook/{lessons.json,lessons.md}`
  const pbPaths = playbookPathsFor(ws);
  assert.equal(existsSync(pbPaths.jsonPath), true, "lessons.json must be distilled on root acceptance");
  assert.equal(existsSync(pbPaths.markdownPath), true, "lessons.md must be rendered on root acceptance");
  const lessons = loadPlaybookLessons(ws);
  assert.ok(lessons.some((l) => l.category === "contract" && l.summary.includes("token.ts")));
  assert.ok(lessons.some((l) => l.category === "steer" && l.summary.includes("src/billing/charge.ts")));
  assert.ok(lessons.some((l) => l.category === "mechanical_failure" && l.summary.includes("OUTSIDE_OWNED_PATHS")));

  // Re-distilling identical mission deduplicates by fingerprint and increments occurrences
  const countBefore = lessons.length;
  const secondDistill = distillMissionToPlaybook({
    workspaceDir: ws,
    rootOrderId: m1OrderId,
    graphId,
    snapshot: team.snapshot(),
    vault: daemon.vault,
    nowMs: Date.now() + 1_000,
  });
  assert.equal(secondDistill.added, 0, "duplicate lessons must not be re-added");
  assert.ok(secondDistill.updated >= 3, "existing fingerprints must increment occurrences");
  assert.equal(secondDistill.total, countBefore);
  assert.ok(loadPlaybookLessons(ws).every((l) => l.occurrences >= 2));

  // Verify CJK bigram + path + prefab retrieval scoring & <= 1.2 KB bound
  const retrieved = retrievePlaybookLessonsForMission(ws, {
    goal: "优化认证令牌校验并防止计费模块越界修改",
    targetPaths: ["apps/daemon/src/auth/token.ts"],
    prefabs: ["builtin:engineer"],
    maxChars: 1_200,
  });
  assert.ok(retrieved.lessons.length >= 2, "CJK + path + prefab retrieval must match distilled lessons");
  assert.ok(retrieved.totalChars <= 1_200, `retrieved markdown must stay <= 1200 chars, got ${retrieved.totalChars}`);
  assert.match(retrieved.promptContext, /## Prior Repo Lessons/);
  assert.match(retrieved.markdown, /token\.ts|charge\.ts/);

  // Mission 2: Start follow-up mission -> `constraints.md` MUST auto-seed `## Prior Repo Lessons`
  const m2 = team.start("th-m2", {
    objective: "继续加固认证令牌刷新逻辑 apps/daemon/src/auth/token.ts",
    criteria: [{ id: "C1", text: "不破坏计费模块" }],
    mode: "bounded",
    policy,
    idempotencyKey: "m2-root",
  });
  const m2Read = readMissionVault(daemon.vault, { rootOrderId: m2.orderId, file: "constraints.md" });
  const m2Constraints = m2Read.file?.content ?? "";
  assert.match(m2Constraints, /## Prior Repo Lessons/, "follow-up mission constraints.md must auto-seed Prior Repo Lessons");
  assert.match(m2Constraints, /token\.ts|charge\.ts|OUTSIDE_OWNED_PATHS/);

  const m2View = getMissionCabinetView(daemon.vault, m2.orderId, { writable: false });
  assert.ok(m2View?.priorLessonsExcerpt && m2View.priorLessonsExcerpt.length <= 1_200);
  assert.ok(m2View?.constraintsExcerpt?.includes("Prior Repo Lessons"), "commander/worker constraintsExcerpt must surface seeded Prior Repo Lessons");

  // Anti-echo guard: distilling Mission 2 (which has NO new steers/contracts) must NOT re-distill seeded Prior Repo Lessons!
  const beforeEcho = loadPlaybookLessons(ws).map((l) => ({ fp: l.fingerprint, occ: l.occurrences }));
  const m2Distill = distillMissionToPlaybook({
    workspaceDir: ws,
    rootOrderId: m2.orderId,
    graphId,
    snapshot: team.snapshot(),
    vault: daemon.vault,
    nowMs: Date.now() + 2_000,
  });
  assert.equal(m2Distill.extracted.length, 0, "seeded Prior Repo Lessons must NEVER be re-distilled in an echo loop");
  const afterEcho = loadPlaybookLessons(ws).map((l) => ({ fp: l.fingerprint, occ: l.occurrences }));
  assert.deepEqual(afterEcho, beforeEcho);

  // Also test standalone provisionMissionVault with a separate Vault instance
  const standaloneVault = new GlobalVaultStore(join(ws, "standalone-vault"));
  const seededView = provisionMissionVault(standaloneVault, {
    order: {
      id: "standalone-m3",
      issuer: { ...domain, kind: "assistant", threadId: "th-m3" },
      assignee: { ...domain, kind: "assistant", threadId: "th-m3" },
      objective: "修复认证令牌过期问题",
      criteria: [{ id: "C1", text: "ok" }],
      limits: { costMicros: 0, maxNodes: 4, maxDepth: 2, parallelism: 2, maxAttempts: 2, maxIdleTurns: 4 },
      attempt: 1,
      revision: 1,
      mode: "bounded",
      policyRevision: 1,
      status: "issued",
    },
    graphId,
    branchId: "main",
    nowMs: Date.now(),
    workspaceDir: ws,
    targetPaths: ["apps/daemon/src/auth/token.ts"],
    prefabs: ["builtin:engineer"],
  });
  assert.ok(seededView.priorLessonsExcerpt && seededView.priorLessonsExcerpt.length > 0);
});
