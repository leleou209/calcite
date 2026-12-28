import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, sha256Hex, type GraphOp, type GraphTopologyDef, type Governance as G } from "@calcite/contract";
import { graphRef, openEffects, type EffectsDeps } from "../../apps/daemon/src/governance/effects.ts";
import { edit } from "../../apps/daemon/src/governance/order.ts";
import { batch, openStore } from "../../apps/daemon/src/governance/store.ts";

const domain = { rootGraphId: "project", branchId: "main" };
const actor: G.CommitActor = { kind: "system", causeId: "fixture" };
const OP: GraphOp = { op: "archive_node", uid: "unused" };

function topology(version: number, extra = ""): GraphTopologyDef {
  const nodes: GraphTopologyDef["nodes"] = {
    A: { uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
      overrides: { authority: { role: "commander", commanderId: "A", level: 1 } } },
  };
  if (extra) {
    nodes[extra] = { uid: extra, primitive: "worker", prefabId: "builtin:reader", lifecycle: "active",
      execMode: "active", overrides: { authority: { role: "worker", ownerCommanderId: "A" } } };
  }
  return { schemaVersion: 2, id: domain.rootGraphId, name: "project", profileTags: [], version,
    maxLoopCount: 3, blackboard: {}, nodes, edges: {} };
}

function revisionOf(graph: GraphTopologyDef, minorSeq = 0): G.Revision {
  return { version: graph.version, minorSeq, hash: sha256Hex(JSON.stringify(graph)),
    authorityHash: "authority-" + graph.version + "." + minorSeq };
}

function rootOrder(): G.OrderWrite {
  return {
    expectedRevision: null, goals: [], steps: [],
    order: {
      id: "A", issuer: { ...domain, kind: "assistant", threadId: "t" },
      assignee: { ...domain, nodeUid: "A", chamberPath: [], kind: "commander", incarnation: "inc-A" },
      attempt: 1, revision: 1, mode: "bounded", policyRevision: 1, objective: "organize",
      criteria: [{ id: "c", text: "proof" }],
      limits: { costMicros: 1000, maxNodes: 5, maxDepth: 2, parallelism: 2, maxAttempts: 2, maxIdleTurns: 3 },
      deadlineMs: 1_000_000, status: "running",
    },
  };
}

function scopeBatch(actionId: string, expected: G.Revision, extra: Partial<G.ScopeBatch> = {}): G.ScopeBatch {
  return {
    expected, actionId, policyRevision: 1, prefabHashes: { "builtin:reader": "pinned" },
    intents: [{ kind: "create", ref: "r1", prefabId: "builtin:reader", purpose: "read" }],
    ...extra,
  };
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "calcite-effects-"));
  const store = await openStore(dir, domain, () => {});
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.commit(actor, batch(domain, "init", "init", rootOrder()));
  return { dir, store };
}

function register(store: Awaited<ReturnType<typeof fixture>>["store"], effectId: string, expected: G.Revision,
    extra: Partial<G.ScopeBatch> = {}): G.Effect {
  const write = edit(store.snapshot().orders.get("A")!);
  const change = batch(domain, effectId, sha256Hex(canonicalJson(["register", effectId])), write);
  change.effects.push({ kind: "graph", effectId, orderId: "A", attempt: 1, batch: scopeBatch(effectId, expected, extra) });
  store.commit(actor, change);
  return store.snapshot().effects.get(effectId)!;
}

type Harness = {
  deps: EffectsDeps;
  applied: string[];
  rebased: G.Revision[];
  setCurrent(next: G.Revision): void;
  setTopology(next: GraphTopologyDef): void;
};

function harness(store: Awaited<ReturnType<typeof fixture>>["store"], expected: G.Revision,
    apply: EffectsDeps["applyChecked"], options: { topology?: GraphTopologyDef; idem?: EffectsDeps["graph"]["idem"] } = {}): Harness {
  let current = expected;
  let graph = options.topology ?? topology(expected.version);
  const applied: string[] = [];
  const rebased: G.Revision[] = [];
  const deps: EffectsDeps = {
    domain, store,
    graph: {
      load: () => graph,
      revision: () => current,
      ...(options.idem ? { idem: options.idem } : {}),
    },
    derive: (_domain, _graph, revision) => ({ revision, byAddress: new Map(), commanders: new Map(), children: new Map() }),
    authorize: () => [OP],
    applyChecked: async (batchValue, verify, ops) => {
      applied.push(batchValue.actionId);
      return apply(batchValue, verify, ops);
    },
    rebase: revision => { rebased.push(structuredClone(revision)); },
  };
  return { deps, applied, rebased, setCurrent: next => { current = next; }, setTopology: next => { graph = next; } };
}

function committed(next: G.Revision): EffectsDeps["applyChecked"] {
  return async (batchValue, verify) => {
    verify(batchValue.expected.version === next.version ? topology(next.version) : topology(batchValue.expected.version));
    return { state: "committed", ref: graphRef(domain, next), digest: next.hash, revision: next };
  };
}

test("committed effect persists a receipt, rebases and replays without applying twice", async t => {
  const { store } = await fixture(t);
  const expected = revisionOf(topology(1));
  const effect = register(store, "org/1", expected);
  const after = { ...revisionOf(topology(1, "w"), 1) };
  const h = harness(store, expected, committed(after));
  const effects = openEffects(h.deps);

  const result = await effects.processGraphEffect(effect);
  assert.equal(result.state, "committed");
  if (result.state !== "committed") return;
  assert.equal(result.ref, graphRef(domain, after));
  assert.equal(result.digest, after.hash);
  assert.deepEqual(result.revision, after);
  assert.deepEqual(h.applied, ["org/1"]);
  assert.deepEqual(h.rebased, [after]);
  assert.deepEqual(store.snapshot().results.get("org/1"), result);
  assert.equal(store.snapshot().orders.get("A")?.order.revision, 3);

  const replay = await effects.processGraphEffect(effect);
  assert.deepEqual(replay, result);
  assert.deepEqual(h.applied, ["org/1"]);
  assert.deepEqual(h.rebased, [after]);

  if (effect.kind !== "graph") return assert.fail("expected a graph effect");
  await assert.rejects(
    effects.processGraphEffect({ ...effect, batch: { ...effect.batch, intents: [] } }),
    /内容不一致/,
  );
});

test("unauthorized, validation and stale-preview outcomes persist failed receipts and never apply", async t => {
  const { store } = await fixture(t);
  const expected = revisionOf(topology(1));
  const unauthorized = register(store, "org/deny", expected);
  const h = harness(store, expected, async () => assert.fail("unauthorized batch reached the editor"));
  const effects = openEffects({ ...h.deps, authorize: () => { throw new Error("不在直属辖区"); } });
  const denied = await effects.processGraphEffect(unauthorized);
  assert.equal(denied.state, "failed");
  if (denied.state !== "failed") return;
  assert.equal(denied.code, "unauthorized");
  assert.deepEqual(h.applied, []);

  // opsDigest 与锁外 authorize 的产物不一致 → 预演过期，不得进入编辑器。
  const normal = openEffects(h.deps);
  const stale = register(store, "org/stale", expected, { opsDigest: "not-the-ops" });
  const staleResult = await normal.processGraphEffect(stale);
  assert.equal(staleResult.state, "failed");
  if (staleResult.state !== "failed") return;
  assert.equal(staleResult.code, "stale_preview");
  assert.deepEqual(h.applied, []);

  // 破坏辖区派生 → validation。
  const broken = register(store, "org/broken", expected);
  const invalid = await openEffects({ ...h.deps, derive: () => { throw new Error("权威树不完整"); } })
    .processGraphEffect(broken);
  assert.equal(invalid.state, "failed");
  if (invalid.state !== "failed") return;
  assert.equal(invalid.code, "validation");
  assert.deepEqual(h.applied, []);

  // 编辑器报告版本冲突 → conflict。
  const conflict = register(store, "org/conflict", expected);
  const conflicted = await openEffects({
    ...h.deps,
    applyChecked: async () => ({ state: "failed", reason: "图版本冲突", code: "conflict" }),
  }).processGraphEffect(conflict);
  assert.equal(conflicted.state, "failed");
  if (conflicted.state !== "failed") return;
  assert.equal(conflicted.code, "conflict");

  const state = store.snapshot();
  assert.equal(state.results.get("org/deny")?.state, "failed");
  assert.equal(state.results.get("org/stale")?.state, "failed");
  assert.equal(state.results.get("org/broken")?.state, "failed");
  assert.equal(state.results.get("org/conflict")?.state, "failed");
  const staleStored = state.results.get("org/stale");
  if (staleStored?.state === "failed") assert.equal(staleStored.code, "stale_preview");
  else assert.fail("stale-preview receipt was not persisted as failed");
});

test("expected mismatch without an idempotency record is unknown and is never retried", async t => {
  const { store } = await fixture(t);
  const expected = revisionOf(topology(1));
  const effect = register(store, "org/moved", expected);
  const advanced = revisionOf(topology(1, "w"), 3);
  const h = harness(store, expected, async () => assert.fail("stale baseline reached the editor"));
  h.setCurrent(advanced);
  const effects = openEffects(h.deps);

  const result = await effects.processGraphEffect(effect);
  assert.equal(result.state, "unknown");
  if (result.state !== "unknown") return;
  assert.equal(result.code, "ambiguous");
  assert.match(result.reason, /幂等记录/);
  assert.deepEqual(h.applied, []);
  assert.deepEqual(h.rebased, [advanced]);

  const replay = await effects.processGraphEffect(effect);
  assert.deepEqual(replay, result);
  assert.deepEqual(h.applied, []);
});

test("expected mismatch with a matching graph idempotency record replays the original receipt", async t => {
  const { store } = await fixture(t);
  const expected = revisionOf(topology(1));
  const effect = register(store, "org/recovered", expected);
  const advanced = revisionOf(topology(1, "w"), 4);
  const h = harness(store, expected, async () => assert.fail("a recorded commit must not be applied again"), {
    idem: key => key === "org/recovered" ? { version: 1, minorSeq: 4, hash: "recorded-hash" } : undefined,
  });
  h.setCurrent(advanced);
  const effects = openEffects(h.deps);

  const result = await effects.processGraphEffect(effect);
  assert.equal(result.state, "committed");
  if (result.state !== "committed") return;
  assert.equal(result.ref, graphRef(domain, { version: 1, minorSeq: 4 }));
  assert.equal(result.digest, "recorded-hash");
  assert.deepEqual(result.revision, { version: 1, minorSeq: 4, hash: "recorded-hash", authorityHash: advanced.authorityHash });
  assert.deepEqual(h.applied, []);
  // 回执保留原始提交摘要；辖区按当前真实修订刷新。
  assert.deepEqual(h.rebased, [advanced]);
});

test("an unconfirmable editor failure becomes unknown and is not retried automatically", async t => {
  const { store } = await fixture(t);
  const expected = revisionOf(topology(1));
  const effect = register(store, "org/unknown", expected);
  const h = harness(store, expected, async (batchValue, verify) => {
    verify(topology(batchValue.expected.version));
    throw new Error("fsync 结果不确定");
  });
  const effects = openEffects(h.deps);

  const result = await effects.processGraphEffect(effect);
  assert.equal(result.state, "unknown");
  if (result.state !== "unknown") return;
  assert.equal(result.code, "ambiguous");
  assert.deepEqual(h.applied, ["org/unknown"]);
  assert.deepEqual(h.rebased, [expected]);

  const replay = await effects.processGraphEffect(effect);
  assert.deepEqual(replay, result);
  assert.deepEqual(h.applied, ["org/unknown"]);
});

test("recover processes pending effects serially per root and kick only enqueues", async t => {
  const { store } = await fixture(t);
  const first = revisionOf(topology(1));
  const second = revisionOf(topology(1, "w"), 1);
  const third = revisionOf(topology(1, "w", ), 2);
  third.hash = sha256Hex(JSON.stringify(topology(1, "w")));

  const one = register(store, "org/one", first);
  const two = register(store, "org/two", second);
  const applied: string[] = [];
  const rebased: G.Revision[] = [];
  let current = first;
  let graph = topology(1);
  const effects = openEffects({
    domain, store,
    graph: { load: () => graph, revision: () => current },
    derive: (_domain, _graph, revision) => ({ revision, byAddress: new Map(), commanders: new Map(), children: new Map() }),
    authorize: () => [OP],
    applyChecked: async (batchValue, verify) => {
      applied.push(batchValue.actionId);
      verify(graph);
      current = batchValue.actionId === "org/one" ? second : third;
      graph = batchValue.actionId === "org/one" ? topology(1, "w") : topology(1, "w");
      return { state: "committed", ref: graphRef(domain, current), digest: current.hash, revision: current };
    },
    rebase: revision => { rebased.push(structuredClone(revision)); },
  });

  effects.kick();
  assert.deepEqual(applied, []);
  await effects.drain();
  assert.deepEqual(applied, ["org/one", "org/two"]);
  assert.deepEqual(rebased, [second, third]);
  assert.equal(store.snapshot().results.get(one.effectId)?.state, "committed");
  assert.equal(store.snapshot().results.get(two.effectId)?.state, "committed");

  // recover 不再处理已回执的图效果。
  await effects.recover();
  assert.deepEqual(applied, ["org/one", "org/two"]);
});