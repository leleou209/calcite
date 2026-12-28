import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalJson,
  sha256Hex,
  type GraphOp,
  type GraphTopologyDef,
  type Governance as G,
} from "@calcite/contract";
import { GraphPackageStore } from "@calcite/graph";
import { graphRef, openEffects, type EffectsDeps } from "../../apps/daemon/src/governance/effects.ts";
import { edit } from "../../apps/daemon/src/governance/order.ts";
import { batch, openStore } from "../../apps/daemon/src/governance/store.ts";

const domain = { rootGraphId: "project", branchId: "main" };
const actor: G.CommitActor = { kind: "system", causeId: "fixture" };
const OP: GraphOp = { op: "archive_node", uid: "unused" };

function seedGraph(onDisk: GraphPackageStore): GraphTopologyDef {
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: domain.rootGraphId, name: "project", profileTags: [], version: 1,
    maxLoopCount: 3, blackboard: {}, edges: {},
    nodes: {
      A: { uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
        overrides: { authority: { role: "commander", commanderId: "A", level: 1 } } },
      w: { uid: "w", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active", execMode: "active",
        overrides: { authority: { role: "worker", ownerCommanderId: "A" } } },
    },
  };
  onDisk.commitVersion(graph, { timestamp: 1 });
  return graph;
}

function currentRevision(onDisk: GraphPackageStore, authorityHash: string): G.Revision {
  const info = onDisk.getRevisionInfo(domain.rootGraphId);
  if (!info) throw new Error("graph vanished");
  return { ...info, authorityHash };
}

function seedOrder(store: Awaited<ReturnType<typeof openStore>>): void {
  const criteria = [{ id: "proof", text: "artifact" }];
  const step: G.Step = {
    id: "p", goalId: "g", needs: [], expected: "proof", status: "ready",
    assignee: { ...domain, nodeUid: "w", chamberPath: [], kind: "worker", incarnation: "inc-w" },
  };
  const write: G.OrderWrite = {
    expectedRevision: null, goals: [{ id: "g", title: "organize", status: "active" }], steps: [step],
    order: {
      id: "A", issuer: { ...domain, kind: "assistant", threadId: "t" },
      assignee: { ...domain, nodeUid: "A", chamberPath: [], kind: "commander", incarnation: "inc-A" },
      attempt: 1, revision: 1, mode: "bounded", policyRevision: 1, objective: "organize",
      criteria, limits: { costMicros: 1000, maxNodes: 5, maxDepth: 2, parallelism: 2, maxAttempts: 2, maxIdleTurns: 3 },
      deadlineMs: 1_000_000, status: "running",
    },
  };
  const change = batch(domain, "init", "init", write);
  change.ledger.push({ kind: "grant", accountId: "A", entryId: "grant", reservationId: "grant",
    micros: 1000, approvalId: "user" });
  store.commit(actor, change);
}

function scopeBatch(actionId: string, expected: G.Revision): G.ScopeBatch {
  return {
    expected, actionId, policyRevision: 1, prefabHashes: { "builtin:reader": "pinned" },
    intents: [{ kind: "create", ref: "r1", prefabId: "builtin:reader", purpose: "read" }],
  };
}

function deps(store: Awaited<ReturnType<typeof openStore>>, onDisk: GraphPackageStore,
    authorityHash: string, applyChecked: EffectsDeps["applyChecked"], rebased: G.Revision[]): EffectsDeps {
  return {
    domain, store,
    graph: {
      load: () => onDisk.loadTopology(domain.rootGraphId),
      revision: () => currentRevision(onDisk, authorityHash),
      idem: actionId => onDisk.readIdempotency(domain.rootGraphId, actionId),
    },
    derive: (_domain, _graph, revision) =>
      ({ revision, byAddress: new Map(), commanders: new Map(), children: new Map() }),
    authorize: () => [OP],
    applyChecked,
    rebase: revision => { rebased.push(structuredClone(revision)); },
  };
}

test("graph effects land with task, budget and step in one commit and survive a restart", async t => {
  const workspace = mkdtempSync(join(tmpdir(), "calcite-graph-effects-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const onDisk = new GraphPackageStore(workspace);
  const graph = seedGraph(onDisk);
  const expected = currentRevision(onDisk, "authority-1");
  assert.equal(expected.hash, sha256Hex(JSON.stringify(graph)));

  let store = await openStore(workspace, domain, () => {});
  t.after(() => { try { store.close(); } catch { /* 已关闭 */ } });
  seedOrder(store);

  const write = edit(store.snapshot().orders.get("A")!);
  write.steps[0]!.status = "running";
  write.steps[0]!.graphRevision = expected;
  const change = batch(domain, "org/1", sha256Hex(canonicalJson([domain, "org/1"])), write);
  change.ledger.push({ kind: "reserve", accountId: "A", entryId: "org/1/reserve", reservationId: "org/1",
    forOrderId: "A", stepId: "p", micros: 300 });
  change.effects.push({ kind: "graph", effectId: "org/1", orderId: "A", attempt: 1, batch: scopeBatch("org/1", expected) });
  change.receipt.outcome = "pending";
  store.commit(actor, change);

  const landed = store.snapshot();
  assert.equal(landed.orders.get("A")?.order.revision, 2);
  assert.equal(landed.orders.get("A")?.steps[0]?.status, "running");
  assert.deepEqual(landed.orders.get("A")?.steps[0]?.graphRevision, expected);
  assert.equal(landed.ledger.accounts.get("A")?.available, 700);
  assert.equal(landed.ledger.accounts.get("A")?.reserved, 300);
  assert.equal(landed.effects.get("org/1")?.kind, "graph");
  assert.equal(landed.results.size, 0);

  let applies = 0;
  const rebased: G.Revision[] = [];
  const applyChecked: EffectsDeps["applyChecked"] = async (batchValue, verify) => {
    applies++;
    const current = onDisk.loadTopology(domain.rootGraphId)!;
    verify(current);
    const next = structuredClone(current);
    next.nodes.w2 = { uid: "w2", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active",
      execMode: "active", overrides: { authority: { role: "worker", ownerCommanderId: "A" } } };
    onDisk.commitMinor(next, { idempotencyKey: batchValue.actionId, timestamp: 2 });
    const revision = currentRevision(onDisk, "authority-1");
    return { state: "committed", ref: graphRef(domain, revision), digest: revision.hash, revision };
  };
  let effects = openEffects(deps(store, onDisk, "authority-1", applyChecked, rebased));
  const result = await effects.processGraphEffect(store.snapshot().effects.get("org/1")!);
  assert.equal(result.state, "committed");
  if (result.state !== "committed") return;
  const committedRevision = currentRevision(onDisk, "authority-1");
  assert.deepEqual(result.revision, committedRevision);
  assert.deepEqual(rebased, [committedRevision]);
  assert.equal(applies, 1);
  assert.deepEqual(store.snapshot().results.get("org/1"), result);
  assert.equal(store.snapshot().ledger.accounts.get("A")?.available, 700);

  store.close();

  store = await openStore(workspace, domain, () => {});
  try {
    const restored = store.snapshot();
    assert.deepEqual(restored.results.get("org/1"), result);
    assert.equal(restored.orders.get("A")?.steps[0]?.status, "running");
    assert.equal(restored.ledger.accounts.get("A")?.reserved, 300);
    assert.equal(restored.effects.get("org/1")?.kind, "graph");

    let retries = 0;
    effects = openEffects(deps(store, onDisk, "authority-1", async () => {
      retries++;
      assert.fail("a committed graph effect must never be applied again");
    }, []));
    const replay = await effects.processGraphEffect(store.snapshot().effects.get("org/1")!);
    assert.deepEqual(replay, result);
    assert.equal(retries, 0);

    const duplicate = batch(domain, "again", "again", edit(store.snapshot().orders.get("A")!));
    duplicate.effects.push({ kind: "graph", effectId: "org/1", orderId: "A", attempt: 1,
      batch: scopeBatch("org/1", expected) });
    assert.throws(() => store.commit(actor, duplicate), /重复|超出/);
  } finally {
    store.close();
  }
});

test("a crash after the graph moved without an idempotency record stays unknown across restarts", async t => {
  const workspace = mkdtempSync(join(tmpdir(), "calcite-graph-effects-unknown-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const onDisk = new GraphPackageStore(workspace);
  seedGraph(onDisk);
  const expected = currentRevision(onDisk, "authority-1");
  let store = await openStore(workspace, domain, () => {});
  t.after(() => { try { store.close(); } catch { /* 已关闭 */ } });
  seedOrder(store);
  try {
    // 组织提交：图已按当前修订预演；提交在 graph.json 落盘后、回执写入前中断。
    const write = edit(store.snapshot().orders.get("A")!);
    const change = batch(domain, "org/2", sha256Hex(canonicalJson([domain, "org/2"])), write);
    change.effects.push({ kind: "graph", effectId: "org/2", orderId: "A", attempt: 1, batch: scopeBatch("org/2", expected) });
    store.commit(actor, change);

    let applies = 0;
    const applyChecked: EffectsDeps["applyChecked"] = async (_batch, verify) => {
      applies++;
      const current = onDisk.loadTopology(domain.rootGraphId)!;
      verify(current);
      const next = structuredClone(current);
      next.nodes.w3 = { uid: "w3", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active",
        execMode: "active", overrides: { authority: { role: "worker", ownerCommanderId: "A" } } };
      // 模拟 graph.json 已落盘但幂等记录/回执未写入的崩溃窗口。
      onDisk.commitMinor(next, { timestamp: 3 });
      throw new Error("治理回执写入前进程中断");
    };
    const effects = openEffects(deps(store, onDisk, "authority-1", applyChecked, []));
    const result = await effects.processGraphEffect(store.snapshot().effects.get("org/2")!);
    assert.equal(result.state, "unknown");
    if (result.state !== "unknown") return;
    assert.equal(result.code, "ambiguous");
    assert.equal(applies, 1);
    assert.deepEqual(store.snapshot().results.get("org/2"), result);
    store.close();

    store = await openStore(workspace, domain, () => {});
    const restored = store.snapshot().results.get("org/2");
    assert.deepEqual(restored, result);
    let retries = 0;
    const reopened = openEffects(deps(store, onDisk, "authority-1", async () => {
      retries++;
      assert.fail("unknown graph effects are not retried");
    }, []));
    const again = await reopened.processGraphEffect(store.snapshot().effects.get("org/2")!);
    assert.deepEqual(again, result);
    assert.equal(retries, 0);
  } finally {
    store.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});