/**
 * Wave SW-1 (Part C): Automated Verifiers in checkManagedPlan +
 * composeDelegationBrief wired into commander-port.ts (runStep & issueOrder).
 */
import { test, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Governance as G,
  type GraphTopologyDef,
  type NodeInstanceDef,
} from "@calcite/contract";
import {
  assertCreatedJudgesHaveInput,
  authorityDigest,
  compileGraphV2,
  createScopeKernel,
  describeCapability,
  GraphEditor,
  GraphPackageStore,
  memberAddress,
  prefabRevisionHash,
} from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import {
  fixedTeamPort,
  type OrderWithDelegationBrief,
  type StepWithDelegationBrief,
} from "../../apps/daemon/src/governance/commander-port.ts";
import { projectTaskDelegationAudit } from "../../apps/daemon/src/governance/delegation-brief.ts";
import { checkManagedPlan } from "../../apps/daemon/src/governance/managed-run.ts";
import { edit } from "../../apps/daemon/src/governance/order.ts";
import { batch, effectivePolicy, openStore, type Store } from "../../apps/daemon/src/governance/store.ts";

const domain: G.Domain = { rootGraphId: "sw1", branchId: "main" };
const criteria: G.Order["criteria"] = [
  { id: "c1", text: "All tests pass with cited evidence" },
];
const system: G.CommitActor = { kind: "system", causeId: "sw1-fixture" };
const prefabsDir = mkdtempSync(join(tmpdir(), "calcite-sw1-prefabs-"));
after(() => rmSync(prefabsDir, { recursive: true, force: true }));
const prefabs = new PrefabRegistry({ workspaceDir: prefabsDir });
prefabs.loadAll();

const basePolicy: G.Policy = {
  revision: 1,
  allowedPrefabIds: ["builtin:reader", "builtin:engineer", "builtin:commander", "builtin:inspector", "builtin:script-test"],
  allowCreation: true,
  allowDelegation: true,
  humanFinalReview: false,
};

const baseLimits: G.Limits = {
  costMicros: 0,
  maxNodes: 16,
  maxDepth: 3,
  parallelism: 2,
  maxAttempts: 3,
  maxIdleTurns: 6,
};

async function createHarness(t: TestContext, nodes: NodeInstanceDef[]) {
  const workspace = mkdtempSync(join(tmpdir(), "calcite-sw1-port-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const packageStore = new GraphPackageStore(workspace);
  const graph: GraphTopologyDef = {
    schemaVersion: 2,
    id: domain.rootGraphId,
    name: "sw1",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    edges: {},
    nodes: Object.fromEntries(nodes.map((n) => [n.uid, n])),
  };
  packageStore.commitVersion(graph, { timestamp: 1 });
  const info = packageStore.getRevisionInfo(domain.rootGraphId)!;
  const revision: G.Revision = { ...info, authorityHash: authorityDigest(graph, prefabs) };
  const store: Store = await openStore(workspace, domain, () => {});
  t.after(() => store.close());

  const policySource = (ctx: G.TurnContext, scope: G.ScopeBatch) => {
    const s = store.snapshot();
    const order = s.orders.get(ctx.orderId)?.order;
    const current = effectivePolicy(s, ctx.orderId);
    return current && order && current.revision === order.policyRevision && current.revision === scope.policyRevision
      ? current
      : undefined;
  };
  const kernel = createScopeKernel({ prefabs, policy: policySource });
  const index = kernel.derive(domain, graph, revision);
  const rootMember = index.byAddress.get(memberAddress(index.commanders.get("A")!))!;
  const assignee: G.Endpoint = { ...rootMember.key, kind: "commander", incarnation: rootMember.incarnation };
  const orderId = "O-SW1";
  const initialWrite: G.OrderWrite = {
    expectedRevision: null,
    goals: [],
    steps: [],
    order: {
      id: orderId,
      issuer: { ...domain, kind: "assistant", threadId: "fixture" },
      assignee,
      attempt: 1,
      revision: 1,
      mode: "bounded",
      policyRevision: 1,
      objective: "Ship SW1 verifier and brief wiring",
      criteria,
      limits: baseLimits,
      references: [{ source: "vault", ref: "fileId://spec-v2", revision: 4, purpose: "Architecture spec" }],
      status: "running",
    },
  };
  const initChange = batch(domain, "init", "init", initialWrite);
  initChange.policies.push({ orderId, expectedRevision: null, policy: structuredClone(basePolicy) });
  store.commit(system, initChange);

  const members = (actor: G.Endpoint): G.Member[] => {
    if (actor.kind !== "commander") return [];
    const self = index.byAddress.get(memberAddress(actor));
    if (!self?.commanderId) return [];
    return [
      structuredClone(self),
      ...(index.children.get("commander:" + self.commanderId) ?? []).map((key) =>
        structuredClone(index.byAddress.get(memberAddress(key))!),
      ),
    ];
  };
  const capabilities = (targetOrderId: string, query: string): G.Capability[] => {
    const current = effectivePolicy(store.snapshot(), targetOrderId);
    if (!current) return [];
    return current.allowedPrefabIds.flatMap((id) => {
      const cap = describeCapability(prefabs, id);
      return cap && (!query.trim() || cap.prefabId.includes(query)) ? [cap] : [];
    });
  };
  const prefabHashes = (actor: G.Endpoint, extra: readonly string[]): Record<string, string> => {
    const ids = new Set(extra);
    for (const m of members(actor)) {
      const pid = graph.nodes[m.key.nodeUid]?.prefabId;
      if (pid) ids.add(pid);
    }
    return Object.fromEntries([...ids].map((id) => [id, prefabRevisionHash(prefabs, id)]));
  };
  const ctx = (): G.TurnContext => {
    const lease = store.claim(orderId);
    const order = store.snapshot().orders.get(orderId)!.order;
    return { actor: order.assignee, orderId, attempt: order.attempt, lease, revision: order.revision };
  };
  const port = (claim: G.TurnContext = ctx()): G.CommanderPort =>
    fixedTeamPort(
      {
        domain,
        store,
        members,
        revision: () => revision,
        graph: () => packageStore.loadTopology(domain.rootGraphId)!,
        capabilities,
        allPrefabIds: () => basePolicy.allowedPrefabIds,
        prefabHashes,
        validateBatch: (ops) => assertCreatedJudgesHaveInput(packageStore.loadTopology(domain.rootGraphId), ops, prefabs),
        humanFinalReview: () => false,
        policy: policySource,
        derive: kernel.derive,
        authorize: kernel.authorize,
        now: () => Date.now(),
      },
      claim,
      [],
    );
  const refOf = (uid: string) => members(assignee).find((m) => m.key.nodeUid === uid)!.memberRef;
  return { store, orderId, ctx, port, refOf };
}

function defaultNodes(): NodeInstanceDef[] {
  return [
    {
      uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
      overrides: { authority: { role: "commander", commanderId: "A", level: 1 } },
    },
    {
      uid: "B", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
      overrides: {
        authority: { role: "commander", commanderId: "B", parentCommanderId: "A", level: 2 },
        provider: "anthropic",
        model: "claude-sonnet-4-6",
      },
    },
    {
      uid: "w1", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active", execMode: "active",
      overrides: {
        label: "researcher",
        authority: { role: "worker", ownerCommanderId: "A" },
        toolMode: "readonly",
        tools: ["read", "grep"],
        provider: "google",
        model: "gemini-2.5-pro",
      },
    },
    {
      uid: "insp", primitive: "judge", prefabId: "builtin:inspector", lifecycle: "active", execMode: "active",
      overrides: { authority: { role: "worker", ownerCommanderId: "A" } },
    },
    {
      uid: "testScript", primitive: "script", prefabId: "builtin:script-test", lifecycle: "active", execMode: "active",
      overrides: {
        authority: { role: "worker", ownerCommanderId: "A" },
        script: { command: "pnpm typecheck", testFramework: "npm_test", timeoutMs: 120_000 },
        paramValues: { suite: "unit" },
      },
    },
  ];
}

test("SW1-C: runStep composes adaptive brief, records audit metadata, preserves guidance & temporary model provenance", async (t) => {
  const h = await createHarness(t, defaultNodes());
  const c1 = h.ctx();
  await h.port(c1).updatePlan({ ...c1, actionId: "plan-1" }, {
    goals: [{ id: "g1", title: "Audit & verify" }],
    steps: [
      { id: "s1", goalId: "g1", needs: [], expected: "Inspect API contract", assigneeRef: h.refOf("w1") },
      { id: "s2", goalId: "g1", needs: ["s1"], expected: "Verify follow-up diff", assigneeRef: h.refOf("w1") },
    ],
  });

  // 1. First run -> style "standard", temporary model override reflected honestly as expected-only.
  const c2 = h.ctx();
  await h.port(c2).runStep({ ...c2, actionId: "run-s1-1" }, "s1", {
    mode: "run_single_node",
    memberRef: h.refOf("w1"),
    temporary: { provider: "openai", model: "gpt-5-mini" },
    guidance: "Check exported symbols first",
  });
  let snap = h.store.snapshot();
  let step1 = snap.orders.get(h.orderId)!.steps.find((s) => s.id === "s1") as StepWithDelegationBrief;
  assert.ok(step1.delegationBrief);
  assert.equal(step1.delegationBrief.targetKind, "worker");
  assert.equal(step1.delegationBrief.style, "standard");
  assert.equal(step1.delegationBrief.ownerNodeUid, "w1");
  assert.equal(step1.delegationBrief.effectiveProvider, "openai");
  assert.equal(step1.delegationBrief.effectiveModel, "gpt-5-mini");
  assert.equal(step1.delegationBrief.modelSource, "temporary_override");
  assert.equal(step1.delegationBrief.modelIsExpectedOnly, true);
  assert.equal(step1.delegationBrief.conclusionPreFilled, false);
  assert.deepEqual(step1.delegationBrief.materialVersions, [
    { ref: "fileId://spec-v2", version: "rev-4", source: "vault", purpose: "Architecture spec" },
  ]);
  const eff1 = snap.effects.get("run-s1-1");
  assert.equal(eff1?.kind, "run");
  if (eff1?.kind === "run") {
    assert.ok(eff1.request.guidance?.includes("Goal: Inspect API contract"));
    assert.ok(eff1.request.guidance?.includes("fileId://spec-v2@rev-4"));
    assert.ok(eff1.request.guidance?.includes("Check exported symbols first"));
  }
  // Direct compatibility with projectTaskDelegationAudit for SW1-B governance.view projection.
  const audit1 = projectTaskDelegationAudit(step1.delegationBrief);
  assert.equal(audit1.ownerNodeUid, "w1");
  assert.equal(audit1.effectiveProvider, "openai");
  assert.equal(audit1.effectiveModel, "gpt-5-mini");
  assert.equal(audit1.modelSource, "temporary_override");
  assert.equal(audit1.modelIsExpectedOnly, true);
  assert.equal(audit1.originalBriefText, step1.delegationBrief.originalBriefText);
  assert.deepEqual(audit1.materialVersions, step1.delegationBrief.materialVersions);

  // 2. Simulate failed run on s1 -> rework -> re-running s1 adapts to "prior_miss" with gap detail.
  const failWrite = edit(snap.orders.get(h.orderId)!);
  const failStep = failWrite.steps.find((s) => s.id === "s1")!;
  failStep.status = "blocked";
  failStep.execution = { kind: "run", runId: "run-s1-failed", actionId: "run-s1-1" };
  const failChange = batch(domain, "fail-s1", "fail-s1", failWrite);
  failChange.results.push({ effectId: "run-s1-1", state: "failed", reason: "Missing symbol citations in report" });
  h.store.commit(system, failChange);

  const c3 = h.ctx();
  await h.port(c3).reviewStep({ ...c3, actionId: "rework-s1" }, "s1", "run-s1-failed", {
    kind: "rework",
    reason: "Include exact symbol citations",
    criterionIds: ["c1"],
  });
  const c4 = h.ctx();
  await h.port(c4).runStep({ ...c4, actionId: "run-s1-2" }, "s1", {
    mode: "run_single_node",
    memberRef: h.refOf("w1"),
  });
  snap = h.store.snapshot();
  step1 = snap.orders.get(h.orderId)!.steps.find((s) => s.id === "s1") as StepWithDelegationBrief;
  assert.equal(step1.delegationBrief?.style, "prior_miss");
  assert.equal(step1.delegationBrief?.modelSource, "explicit");
  assert.equal(step1.delegationBrief?.effectiveProvider, "google");
  assert.equal(step1.delegationBrief?.effectiveModel, "gemini-2.5-pro");
  assert.ok(step1.delegationBrief?.originalBriefText?.includes("Specific gap from prior attempt: Missing symbol citations in report"));

  // 3. Accept s1 -> next step s2 on same worker adapts to "familiar", preserving explicit commander guidance.
  const reviewWrite = edit(snap.orders.get(h.orderId)!);
  const revStep = reviewWrite.steps.find((s) => s.id === "s1")!;
  revStep.status = "review";
  revStep.execution = { kind: "run", runId: "run-s1-ok", actionId: "run-s1-2" };
  const okChange = batch(domain, "ok-s1", "ok-s1", reviewWrite);
  okChange.results.push({ effectId: "run-s1-2", state: "committed", ref: "run-s1-ok", digest: "abcdef1234567890" });
  h.store.commit(system, okChange);

  const c5 = h.ctx();
  await h.port(c5).reviewStep({ ...c5, actionId: "accept-s1" }, "s1", "run-s1-ok", { kind: "accept" });
  const c6 = h.ctx();
  await h.port(c6).runStep({ ...c6, actionId: "run-s2" }, "s2", {
    mode: "run_single_node",
    memberRef: h.refOf("w1"),
    guidance: "Keep focus on edge-case diff",
  });
  snap = h.store.snapshot();
  const step2 = snap.orders.get(h.orderId)!.steps.find((s) => s.id === "s2") as StepWithDelegationBrief;
  assert.equal(step2.delegationBrief?.style, "familiar");
  assert.ok(step2.delegationBrief?.originalBriefText?.includes("Keep focus on edge-case diff"));
  assert.ok(step2.delegationBrief?.materialVersions.some((m) => m.ref === "run-s1-ok" && m.version === "sha256:abcdef123456"));
  assert.doesNotMatch(JSON.stringify(step2.delegationBrief), /"tier"|"rating"|"grade"|"capabilityTier"/i);
});

test("SW1-C: functional script node gets ZERO role-prompt leakage; judge review never pre-fills conclusion", async (t) => {
  const h = await createHarness(t, defaultNodes());
  const c1 = h.ctx();
  await h.port(c1).updatePlan({ ...c1, actionId: "plan-fn-rev" }, {
    goals: [{ id: "g1", title: "Verify" }],
    steps: [
      { id: "s_script", goalId: "g1", needs: [], expected: "Run typecheck suite", assigneeRef: h.refOf("testScript") },
      { id: "s_judge", goalId: "g1", needs: [], expected: "Independently verify evidence", assigneeRef: h.refOf("insp") },
    ],
  });

  // Functional script node: ZERO persona/role/guidanceText leakage!
  const c2 = h.ctx();
  await h.port(c2).runStep({ ...c2, actionId: "run-script" }, "s_script", {
    mode: "run_single_node",
    memberRef: h.refOf("testScript"),
  });
  const snap1 = h.store.snapshot();
  const scriptStep = snap1.orders.get(h.orderId)!.steps.find((s) => s.id === "s_script") as StepWithDelegationBrief;
  assert.equal(scriptStep.delegationBrief?.targetKind, "functional_node");
  assert.equal(scriptStep.delegationBrief?.style, undefined);
  assert.equal(scriptStep.delegationBrief?.originalBriefText, null);
  assert.deepEqual(scriptStep.delegationBrief?.functionalPayload, {
    ports: {},
    params: { mode: "run_single_node", suite: "unit" },
  });
  const scriptEffect = snap1.effects.get("run-script");
  assert.equal(scriptEffect?.kind, "run");
  if (scriptEffect?.kind === "run") {
    assert.equal(scriptEffect.request.guidance, undefined, "Functional script node must receive zero role-prompt guidance");
  }

  // Judge review node: isReview=true, conclusionPreFilled=false, never pre-fills conclusion!
  const c3 = h.ctx();
  await h.port(c3).runStep({ ...c3, actionId: "run-judge" }, "s_judge", {
    mode: "run_single_node",
    memberRef: h.refOf("insp"),
    guidance: "All public exports remain backward compatible",
  });
  const snap2 = h.store.snapshot();
  const judgeStep = snap2.orders.get(h.orderId)!.steps.find((s) => s.id === "s_judge") as StepWithDelegationBrief;
  assert.equal(judgeStep.delegationBrief?.targetKind, "worker");
  assert.equal(judgeStep.delegationBrief?.isReview, true);
  assert.equal(judgeStep.delegationBrief?.conclusionPreFilled, false);
  assert.match(judgeStep.delegationBrief?.originalBriefText ?? "", /No conclusion is pre-filled/);
  assert.match(judgeStep.delegationBrief?.originalBriefText ?? "", /Claim to verify: All public exports remain backward compatible/);
});

test("SW1-C: issueOrder composes commander brief and persists it cleanly on child order & parent step", async (t) => {
  const h = await createHarness(t, defaultNodes());
  const c1 = h.ctx();
  await h.port(c1).updatePlan({ ...c1, actionId: "plan-cmd" }, {
    goals: [{ id: "g1", title: "Delegate branch" }],
    steps: [{ id: "s_sub", goalId: "g1", needs: [], expected: "Implement sub-module", assigneeRef: h.refOf("B") }],
  });

  const c2 = h.ctx();
  const receipt = await h.port(c2).issueOrder(
    { ...c2, actionId: "issue-b" },
    "s_sub",
    "Deliver sub-module with tests",
    criteria,
    { ...baseLimits, maxDepth: 2, maxNodes: 8 },
  );
  const childId = receipt.ref!;
  const snap = h.store.snapshot();
  const childOrder = snap.orders.get(childId)!.order as OrderWithDelegationBrief;
  const parentStep = snap.orders.get(h.orderId)!.steps.find((s) => s.id === "s_sub") as StepWithDelegationBrief;
  assert.ok(childOrder.delegationBrief);
  assert.deepEqual(parentStep.delegationBrief, childOrder.delegationBrief);
  assert.equal(childOrder.delegationBrief.targetKind, "commander");
  assert.equal(childOrder.delegationBrief.ownerNodeUid, "B");
  assert.equal(childOrder.delegationBrief.style, "standard");
  assert.equal(childOrder.delegationBrief.effectiveProvider, "anthropic");
  assert.equal(childOrder.delegationBrief.effectiveModel, "claude-sonnet-4-6");
  assert.equal(childOrder.delegationBrief.modelSource, "explicit");
  assert.equal(childOrder.delegationBrief.modelIsExpectedOnly, true);
  assert.deepEqual(childOrder.delegationBrief.materialVersions, [
    { ref: "fileId://spec-v2", version: "rev-4", source: "vault", purpose: "Architecture spec" },
  ]);
  assert.ok(childOrder.delegationBrief.originalBriefText?.includes("Goal: Deliver sub-module with tests"));

  const audit = projectTaskDelegationAudit(childOrder.delegationBrief);
  assert.equal(audit.ownerNodeUid, "B");
  assert.equal(audit.effectiveProvider, "anthropic");
  assert.equal(audit.effectiveModel, "claude-sonnet-4-6");
  assert.equal(audit.originalBriefText, childOrder.delegationBrief.originalBriefText);
});

test("SW1-C: organizeScope mountCabinet on writable builtin:engineer passes checkManagedPlan end-to-end", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-sw1-mount-parity-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const graph: GraphTopologyDef = {
    schemaVersion: 2,
    id: "parity",
    name: "parity",
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    blackboard: {},
    edges: {},
    nodes: {
      A: {
        uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
        overrides: { authority: { role: "commander", commanderId: "A", level: 1 }, cabinetMounts: ["cab-eng"] },
      },
      eng: {
        uid: "eng", primitive: "worker", prefabId: "builtin:engineer", lifecycle: "active", execMode: "active",
        overrides: { authority: { role: "worker", ownerCommanderId: "A" } },
      },
    },
  };
  const pkgStore = new GraphPackageStore(ws);
  pkgStore.commitVersion(graph, { timestamp: 1 });
  const revInfo = pkgStore.getRevisionInfo("parity")!;
  const rev: G.Revision = { ...revInfo, authorityHash: authorityDigest(graph, prefabs) };
  const kernel = createScopeKernel({
    prefabs,
    allowedPrefabIds: ["builtin:engineer"],
    canMountCabinet: (_actor, ref) => ref === "cabinetId://cab-eng",
  });
  const index = kernel.derive({ rootGraphId: "parity", branchId: "main" }, graph, rev);
  const cmdMember = index.byAddress.get(memberAddress(index.commanders.get("A")!))!;
  const engMember = [...index.byAddress.values()].find((m) => m.key.nodeUid === "eng")!;
  const ops = kernel.authorize(
    {
      actor: { ...cmdMember.key, kind: "commander", incarnation: cmdMember.incarnation },
      orderId: "o-parity",
      attempt: 1,
      lease: 1,
      revision: 1,
    },
    index,
    {
      expected: rev,
      actionId: "mount-eng",
      policyRevision: 1,
      prefabHashes: { "builtin:engineer": prefabRevisionHash(prefabs, "builtin:engineer") },
      intents: [{ kind: "configure", ref: engMember.memberRef, inputBindings: { mountCabinet: "cabinetId://cab-eng" } }],
    },
  );
  const editor = new GraphEditor({ store: pkgStore, prefabs, now: () => 2 });
  const applied = await editor.apply("parity", { baseVersion: 1, idempotencyKey: "mount-eng", ops });
  assert.equal(applied.ok, true);
  if (!applied.ok) return;
  const compiled = compileGraphV2(applied.graph, prefabs);
  const access = checkManagedPlan(
    compiled,
    {
      rootGraphId: "parity",
      branchId: "main",
      orderId: "o-parity",
      attempt: 1,
      stepId: "s1",
      actionId: "act-1",
      expected: rev,
      policyRevision: 1,
      chamberPath: [],
      target: { mode: "run_single_node", nodeUid: "eng" },
    },
    { allowedUids: new Set(["eng"]), allowedPrefabIds: new Set(["builtin:engineer"]), goal: "build" },
    prefabs,
  );
  assert.equal(access, "write");
});
