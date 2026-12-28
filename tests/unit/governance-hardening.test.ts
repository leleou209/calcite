/**
 * 监督扩散 M1 红队回归（单元层）：
 * - 订单 limits 在派发/计划/组织决策点生效；
 * - 用户代决定的权限上限、接管判定与申请-任务绑定；
 * - 权限授予后委派子树策略版本同步；
 * - 图效果锁内复核任务暂停（锁外通过、锁内失败）。
 */
import { test, after, type TestContext } from "node:test";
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
  type NodeInstanceDef,
} from "@calcite/contract";
import {
  assertCreatedJudgesHaveInput,
  authorityDigest,
  createScopeKernel,
  describeCapability,
  GraphPackageStore,
  memberAddress,
  prefabRevisionHash,
} from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import {
  applyDecision,
  fixedTeamPort,
  permissionCeiling,
} from "../../apps/daemon/src/governance/commander-port.ts";
import { authorizedOpsDigest, graphRef, openEffects, type EffectsDeps } from "../../apps/daemon/src/governance/effects.ts";
import { delegate, edit } from "../../apps/daemon/src/governance/order.ts";
import { previewRefFor } from "../../apps/daemon/src/governance/preview.ts";
import { createRequest, resolveRequest } from "../../apps/daemon/src/governance/requests.ts";
import {
  batch,
  effectivePolicy,
  openStore,
  takenOverByUser,
  type Projection,
  type Store,
} from "../../apps/daemon/src/governance/store.ts";
import {
  createGovernanceRpc,
  GovernanceRpcError,
  type GovernanceTeam,
} from "../../apps/daemon/src/governance-rpc.ts";

const domain: G.Domain = { rootGraphId: "root", branchId: "main" };
const criteria = [{ id: "proof", text: "artifact" }];
const system: G.CommitActor = { kind: "system", causeId: "fixture" };
const dir = mkdtempSync(join(tmpdir(), "calcite-hardening-prefabs-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const prefabs = new PrefabRegistry({ workspaceDir: dir });
prefabs.loadAll();

const policy: G.Policy = {
  revision: 1,
  allowedPrefabIds: ["builtin:reader", "builtin:commander"],
  allowCreation: true,
  allowDelegation: true,
  humanFinalReview: false,
};

const limits: G.Limits = {
  costMicros: 1000, maxNodes: 4, maxDepth: 3, parallelism: 2, maxAttempts: 3, maxIdleTurns: 6,
};

function commanderNode(uid: string, parentCommanderId?: string, level = parentCommanderId ? 2 : 1): NodeInstanceDef {
  return {
    uid, lifecycle: "active", execMode: "active", primitive: "worker", prefabId: "builtin:commander",
    overrides: { authority: { role: "commander", commanderId: uid,
      level, ...(parentCommanderId ? { parentCommanderId } : {}) } },
  };
}

function readerNode(uid: string, ownerCommanderId: string): NodeInstanceDef {
  return {
    uid, lifecycle: "active", execMode: "active", primitive: "worker", prefabId: "builtin:reader",
    overrides: { authority: { role: "worker", ownerCommanderId }, tools: [], toolMode: "none" },
  };
}

function topology(nodes: NodeInstanceDef[]): GraphTopologyDef {
  return {
    schemaVersion: 2, id: domain.rootGraphId, name: "root", profileTags: [], version: 1,
    maxLoopCount: 3, blackboard: {}, edges: {},
    nodes: Object.fromEntries(nodes.map(node => [node.uid, node])),
  };
}

function endpoint(key: G.NodeKey, incarnation: string): G.Endpoint {
  return { ...key, kind: "commander", incarnation };
}

type Harness = {
  workspace: string;
  store: Store;
  packageStore: GraphPackageStore;
  graph: GraphTopologyDef;
  revision: G.Revision;
  orderId: string;
  ctx(): G.TurnContext;
  port(claim?: G.TurnContext): G.CommanderPort;
  current(): G.OrderWrite;
  snapshotRevision(): number;
};

async function harness(
  t: TestContext,
  options: {
    nodes?: NodeInstanceDef[];
    limits?: Partial<G.Limits>;
    policy?: G.Policy;
    graph?: GraphTopologyDef;
    modelAccount?: (orderId: string) => Partial<{
      reserved: number; unknown: number; spent: number; directSpent: number;
      transferred: number; overrun: number;
    }> | undefined;
  } = {},
): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), "calcite-hardening-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const packageStore = new GraphPackageStore(workspace);
  const graph = options.graph ?? topology(options.nodes ?? [commanderNode("A"), commanderNode("B", "A"), readerNode("wA", "A")]);
  packageStore.commitVersion(graph, { timestamp: 1 });
  const info = packageStore.getRevisionInfo(domain.rootGraphId)!;
  const revision: G.Revision = { ...info, authorityHash: authorityDigest(graph, prefabs) };
  const store = await openStore(workspace, domain, () => {});
  t.after(() => store.close());

  const activePolicy = options.policy ?? policy;
  const policySource = (ctx: G.TurnContext, scope: G.ScopeBatch) => {
    const s = store.snapshot();
    const order = s.orders.get(ctx.orderId)?.order;
    const current = effectivePolicy(s, ctx.orderId);
    return current && order && current.revision === order.policyRevision && current.revision === scope.policyRevision
      ? current : undefined;
  };
  const kernel = createScopeKernel({
    prefabs,
    policy: policySource,
    limits: ctx => {
      const order = store.snapshot().orders.get(ctx.orderId)?.order;
      return order ? { maxNodes: order.limits.maxNodes, maxDepth: order.limits.maxDepth } : undefined;
    },
  });
  const index = kernel.derive(domain, graph, revision);
  const member = (uid: string): G.Member => {
    const key = index.commanders.get(uid);
    if (!key) throw new Error(`missing commander ${uid}`);
    return index.byAddress.get(memberAddress(key))!;
  };
  const assignee = endpoint(member("A").key, member("A").incarnation);
  const orderId = "O";
  const write: G.OrderWrite = {
    expectedRevision: null,
    goals: [{ id: "g", title: "organize", status: "active" }],
    steps: [],
    order: {
      id: orderId,
      issuer: { ...domain, kind: "assistant", threadId: "fixture" },
      assignee,
      attempt: 1, revision: 1, mode: "bounded", policyRevision: 1, objective: "organize",
      criteria, limits: { ...limits, ...options.limits }, deadlineMs: Date.now() + 300_000, status: "running",
    },
  };
  const initial = batch(domain, "init", "init", write);
  initial.ledger.push({ kind: "grant", accountId: orderId, approvalId: orderId,
    entryId: orderId, reservationId: orderId, micros: 10_000 });
  initial.policies.push({ orderId, expectedRevision: null, policy: structuredClone(activePolicy) });
  store.commit(system, initial);

  const members = (actor: G.Endpoint): G.Member[] => {
    if (actor.kind === "assistant") {
      return (index.children.get("assistant") ?? []).map(key => structuredClone(index.byAddress.get(memberAddress(key))!));
    }
    const self = index.byAddress.get(memberAddress(actor));
    if (!self?.commanderId) return [];
    return [structuredClone(self), ...(index.children.get("commander:" + self.commanderId) ?? [])
      .map(key => structuredClone(index.byAddress.get(memberAddress(key))!))];
  };
  const capabilities = (targetOrderId: string, query: string): G.Capability[] => {
    const s = store.snapshot();
    const order = s.orders.get(targetOrderId)?.order;
    const current = effectivePolicy(s, targetOrderId);
    if (!order || !current || current.revision !== order.policyRevision) return [];
    const needle = query.trim().toLowerCase();
    return current.allowedPrefabIds.flatMap(prefabId => {
      const capability = describeCapability(prefabs, prefabId);
      return capability && (!needle || capability.prefabId.includes(needle)) ? [capability] : [];
    });
  };
  const prefabHashes = (actor: G.Endpoint, extra: readonly string[]): Record<string, string> => {
    const ids = new Set(extra);
    for (const m of members(actor)) {
      if (m.key.chamberPath.length) continue;
      const prefabId = graph.nodes[m.key.nodeUid]?.prefabId;
      if (prefabId) ids.add(prefabId);
    }
    return Object.fromEntries([...ids].map(id => [id, prefabRevisionHash(prefabs, id)]));
  };
  let lease = 0;
  const ctx = (): G.TurnContext => {
    lease = store.claim(orderId);
    const order = store.snapshot().orders.get(orderId)!.order;
    return { actor: order.assignee, orderId, attempt: order.attempt, lease, revision: order.revision };
  };
  const port = (claim: G.TurnContext = ctx()): G.CommanderPort => fixedTeamPort({
    domain, store, members,
    revision: () => {
      const latest = packageStore.getRevisionInfo(domain.rootGraphId)!;
      return { ...latest, authorityHash: authorityDigest(packageStore.loadTopology(domain.rootGraphId)!, prefabs) };
    },
    graph: () => packageStore.loadTopology(domain.rootGraphId)!,
    capabilities, allPrefabIds: () => ["builtin:reader", "builtin:commander"],
    prefabHashes,
    validateBatch: (ops) => assertCreatedJudgesHaveInput(packageStore.loadTopology(domain.rootGraphId), ops, prefabs),
    humanFinalReview: () => false,
    policy: policySource,
    ...(options.modelAccount ? { modelAccount: options.modelAccount } : {}),
    derive: kernel.derive, authorize: kernel.authorize, now: () => Date.now(),
  }, claim, []);
  return {
    workspace, store, packageStore, graph, revision, orderId, ctx, port,
    current: () => store.snapshot().orders.get(orderId)!,
    snapshotRevision: () => store.snapshot().orders.get(orderId)!.order.revision,
  };
}

function orderEndpoints(id: string, parent?: string): G.OrderWrite {
  return {
    expectedRevision: null, goals: [], steps: [],
    order: {
      id,
      issuer: parent ? commanderEndpoint(parent) : { ...domain, kind: "assistant", threadId: "t" },
      assignee: commanderEndpoint(id),
      ...(parent ? { parent: { orderId: parent, stepId: "s-" + id } } : {}),
      attempt: 1, revision: 1, mode: "bounded", policyRevision: 1, objective: id,
      criteria, limits: { ...limits }, deadlineMs: Date.now() + 300_000, status: "running",
    },
  };
}

function commanderEndpoint(id: string): G.Endpoint {
  return { ...domain, chamberPath: [], nodeUid: id, kind: "commander", incarnation: "inc-" + id };
}

function fakeProjection(orders: G.OrderWrite[], policies: [string, G.Policy][] = [], takeovers: string[] = []): Projection {
  return {
    orders: new Map(orders.map(write => [write.order.id, structuredClone(write)])),
    reports: new Map(), rulings: new Map(), ledger: { accounts: new Map(), reservations: new Map(), entries: new Map(), approvals: new Set(), forwarded: new Map() },
    messages: new Map(), consumed: new Set(), effects: new Map(), results: new Map(),
    receipts: new Map(), leases: new Map(), requests: new Map(), resolutions: new Map(),
    policies: new Map(policies.map(([id, value]) => [id, structuredClone(value)])),
    previews: new Map(), takeovers: new Map(takeovers.map(id => [id, true as const])),
  };
}

// ── limits：计划/派发/组织 ─────────────────────────────────

test("limits: 计划步骤、零预算派发与子订单数超限都被拒绝且不改状态", async t => {
  const h = await harness(t);
  const firstCtx = h.ctx();
  const firstPort = h.port(firstCtx);
  const bMember = (await firstPort.inspectScope(firstCtx)).find(m => m.commanderId === "B")!;
  const steps = (count: number) => Array.from({ length: count }, (_, index) => ({
    id: `s${index + 1}`, goalId: "g", needs: [], expected: "proof", assigneeRef: bMember.memberRef,
  }));

  // 计划项超过 maxNodes：整批拒绝，不推进修订。
  const before = h.snapshotRevision();
  await assert.rejects(
    firstPort.updatePlan({ ...firstCtx, actionId: "plan-over" }, { goals: [{ id: "g", title: "超限" }], steps: steps(5) }),
    /超过任务上限/,
  );
  assert.equal(h.snapshotRevision(), before);

  const planCtx = h.ctx();
  await h.port(planCtx).updatePlan({ ...planCtx, actionId: "plan-ok" }, {
    goals: [{ id: "g", title: "组织" }], steps: steps(2),
  });
  const afterPlan = h.snapshotRevision();

  // 0 预算派发必须拒绝。
  const zeroCtx = h.ctx();
  await assert.rejects(
    h.port(zeroCtx).issueOrder({ ...zeroCtx, actionId: "issue-zero" }, "s1", "零预算", criteria,
      { ...limits, costMicros: 0, maxDepth: 2 }),
    /正数预算/,
  );
  assert.equal(h.snapshotRevision(), afterPlan);

  // 正常派发一次后，把节点上限收紧到 1，再派发第二个子任务必须拒绝。
  const issueCtx = h.ctx();
  await h.port(issueCtx).issueOrder({ ...issueCtx, actionId: "issue-1" }, "s1", "子任务", criteria,
    { ...limits, costMicros: 100, maxDepth: 2, maxNodes: 3 });
  const afterIssue = h.snapshotRevision();
  const lowered = edit(h.current());
  lowered.order.limits.maxNodes = 1;
  h.store.commit(system, batch(domain, "lower", "lower", lowered));
  const fresh = h.ctx();
  const loweredRev = h.snapshotRevision();
  await assert.rejects(
    h.port(fresh).issueOrder({ ...fresh, actionId: "issue-2" }, "s2", "超限子任务", criteria,
      { ...limits, costMicros: 100, maxDepth: 2, maxNodes: 1 }),
    /节点上限/,
  );
  assert.equal(h.snapshotRevision(), loweredRev);
  assert.equal([...h.store.snapshot().orders.values()].filter(w => w.order.parent).length, 1);
  assert.ok(afterIssue > afterPlan);
});

test("unified: 委派必须扣除模型已消费并保留指挥官+验收余量", async t => {
  const h = await harness(t, {
    limits: { costMicros: 10_000 },
    modelAccount: (orderId) => orderId === "O"
      ? { reserved: 0, unknown: 0, spent: 7_000, directSpent: 7_000, transferred: 0, overrun: 0 }
      : undefined,
  });
  const planCtx = h.ctx();
  const port = h.port(planCtx);
  const bMember = (await port.inspectScope(planCtx)).find(m => m.commanderId === "B")!;
  await port.updatePlan({ ...planCtx, actionId: "unified-plan" }, {
    goals: [{ id: "g", title: "统一预算" }],
    steps: [{ id: "s1", goalId: "g", needs: [], expected: "proof", assigneeRef: bMember.memberRef }],
  });
  const issueCtx = h.ctx();
  const beforeIssue = h.snapshotRevision();
  // 授权 10,000，模型已花 7,000 → 统一可用 3,000；保留 600+300 后最多 2,100。
  await assert.rejects(
    h.port(issueCtx).issueOrder({ ...issueCtx, actionId: "unified-over" }, "s1", "超额", criteria,
      { ...limits, costMicros: 2_500, maxDepth: 2 }),
    /统一可用 3000.*最多可预留 2100/,
  );
  assert.equal(h.snapshotRevision(), beforeIssue, "超额委派不得改写订单修订");
  const okCtx = h.ctx();
  await h.port(okCtx).issueOrder({ ...okCtx, actionId: "unified-ok" }, "s1", "正常", criteria,
    { ...limits, costMicros: 2_000, maxDepth: 2 });
  const balance = h.store.snapshot().ledger.accounts.get("O")!;
  assert.equal(balance.available, 8_000, "订单账本按实际委派预留");
  assert.equal(balance.authorized - balance.spent - balance.reserved, 8_000);
});

test("unified: 模型已结算后 runStep 只预留扣除指挥官+验收保留后的额度", async t => {
  const h = await harness(t, {
    // 单槽口径：本用例验证“先扣指挥官+验收保留”的数学；并行公平分槽由
    // governance-run-reservation-fairness.test.ts 的并发 3 回归覆盖。
    limits: { costMicros: 10_000, parallelism: 1 },
    modelAccount: (orderId) => orderId === "O"
      ? { reserved: 0, unknown: 0, spent: 7_000, directSpent: 7_000, transferred: 0, overrun: 0 }
      : undefined,
  });
  const planCtx = h.ctx();
  const port = h.port(planCtx);
  const wMember = (await port.inspectScope(planCtx)).find(m => m.key.nodeUid === "wA")!;
  await port.updatePlan({ ...planCtx, actionId: "run-unified-plan" }, {
    goals: [{ id: "g", title: "统一预算" }],
    steps: [{ id: "s1", goalId: "g", needs: [], expected: "proof", assigneeRef: wMember.memberRef }],
  });
  const runCtx = h.ctx();
  await h.port(runCtx).runStep({ ...runCtx, actionId: "run-unified" }, "s1",
    { mode: "run_single_node", memberRef: wMember.memberRef });
  const balance = h.store.snapshot().ledger.accounts.get("O")!;
  // 统一可用 3,000；保留 600（指挥官）+300（验收）→ 可预留 2,100。
  assert.equal(balance.reserved, 2_100);
  assert.equal(balance.available, 7_900);
  assert.equal(balance.available - 7_000, 900, "runStep 后统一可用额仍为正");
});

test("limits: authorize 用订单 maxDepth/maxNodes 约束新建指挥官与节点", async t => {
  const h = await harness(t, {
    nodes: [commanderNode("A")],
    limits: { maxNodes: 2, maxDepth: 1 },
  });
  const ctx = h.ctx();
  const before = h.snapshotRevision();
  await assert.rejects(
    h.port(ctx).organizeScope({ ...ctx, actionId: "deep" }, [
      { kind: "create", ref: "c2", prefabId: "builtin:commander", purpose: "越层" },
    ]),
    /深度上限/,
  );
  assert.equal(h.snapshotRevision(), before);

  // 收紧节点上限后，创建普通节点也会被拒绝。
  const lowered = edit(h.current());
  lowered.order.limits.maxNodes = 1;
  h.store.commit(system, batch(domain, "lower-nodes", "lower-nodes", lowered));
  const fresh = h.ctx();
  const loweredRev = h.snapshotRevision();
  await assert.rejects(
    h.port(fresh).organizeScope({ ...fresh, actionId: "grow" }, [
      { kind: "create", ref: "w", prefabId: "builtin:reader", purpose: "超节点" },
    ]),
    /节点上限/,
  );
  assert.equal(h.snapshotRevision(), loweredRev);
  assert.equal(h.store.snapshot().effects.size, 0);
});

test("E08: 同批 create judge 无 wire 入边整批拒绝，补同批 wire 后允许提交", async t => {
  const judgePolicy: G.Policy = {
    ...policy,
    allowedPrefabIds: [...policy.allowedPrefabIds, "builtin:inspector"],
  };
  const h = await harness(t, {
    nodes: [commanderNode("A"), readerNode("wA", "A")],
    policy: judgePolicy,
  });
  const ctx = h.ctx();
  const before = h.snapshotRevision();
  await assert.rejects(
    h.port(ctx).organizeScope({ ...ctx, actionId: "judge-only" }, [
      { kind: "create", ref: "checker", prefabId: "builtin:inspector", purpose: "验收" },
    ]),
    /同批 wire 入边/,
  );
  assert.equal(h.snapshotRevision(), before, "拒绝后治理修订不得变化");
  assert.equal(h.store.snapshot().effects.size, 0, "拒绝后不得登记图效果");

  const fresh = h.ctx();
  const writer = h.port(fresh);
  const judgeCaps = await writer.listCapabilities(fresh, "builtin:inspector");
  assert.equal(judgeCaps.length, 1);
  const receipt = await writer.organizeScope({ ...fresh, actionId: "judge-wired" }, [
    { kind: "create", ref: "srcw", prefabId: "builtin:reader", purpose: "供料" },
    { kind: "create", ref: "checker", prefabId: "builtin:inspector", purpose: "验收" },
    { kind: "wire", from: "srcw", outPort: "required", to: "checker", inPort: judgeCaps[0]!.inputs[0]! },
  ]);
  assert.equal(receipt.outcome, "pending");
  assert.equal(h.store.snapshot().effects.size, 1, "同批 wire 的合法批次应登记图效果");
});

// ── 用户代决定：上限、接管与申请绑定 ─────────────────────

test("permission: 用户代决定的上限取直属上级策略，接管只覆盖自身或祖先", () => {
  const orders = [
    orderEndpoints("A"),
    orderEndpoints("B", "A"),
    orderEndpoints("C", "B"),
    orderEndpoints("D"),
  ];
  const state = fakeProjection(orders, [["A", { ...policy, allowedPrefabIds: ["builtin:reader"] }]]);
  assert.deepEqual(permissionCeiling(state, state.orders.get("B")!, ["builtin:reader", "builtin:engineer"]),
    ["builtin:reader"]);
  assert.deepEqual(permissionCeiling(state, state.orders.get("A")!, ["builtin:reader", "builtin:engineer"]),
    ["builtin:reader", "builtin:engineer"]);

  // 用户代决定也不能越过直属上级：申请内容超出可授予范围直接拒绝。
  const record: G.RequestRecord = {
    id: "req-perm", orderId: "B", attempt: 1, revision: 1,
    requester: commanderEndpoint("B"), recipient: commanderEndpoint("A"), digest: "digest-perm",
    state: "pending",
    input: { kind: "permission", reason: "需要工程节点", requestedPrefabIds: ["builtin:engineer"] },
  };
  assert.throws(() => resolveRequest(record, "user", {
    requestId: record.id, expectedRequestRevision: 1, digest: record.digest,
    outcome: "approve", reason: "代批",
  }, { userAuthorized: true, orderAttempt: 1, grantablePrefabIds: ["builtin:reader"] }), /超出可授予范围/);

  // 接管只覆盖被接管任务及其子树，不覆盖旁支。
  const taken = fakeProjection(orders, [], ["A"]);
  assert.equal(takenOverByUser(taken, "A"), true);
  assert.equal(takenOverByUser(taken, "C"), true);
  assert.equal(takenOverByUser(taken, "D"), false);
});

test("rpc: 决定申请时必须绑定参数 orderId，不能借别的任务修订代决定", async () => {
  const orders = [orderEndpoints("A"), orderEndpoints("B")];
  const state = fakeProjection(orders);
  state.requests.set("req-target", {
    id: "req-target", orderId: "A", attempt: 1, revision: 1,
    requester: commanderEndpoint("A"), recipient: commanderEndpoint("B"), digest: "digest-target",
    state: "pending",
    input: { kind: "support", reason: "需要确认", question: "继续？" },
  });
  const team = { snapshot: () => structuredClone(state) } as unknown as GovernanceTeam;
  const service = createGovernanceRpc({
    workspaceDir: () => "/tmp/calcite-rpc-binding",
    teamFor: async () => team,
    hasGraph: () => true,
    hasThread: () => true,
  });
  await assert.rejects(service.resolve({
    ...domain,
    orderId: "B",
    expectedRevision: 1,
    idempotencyKey: "wrong-order",
    resolution: {
      requestId: "req-target",
      expectedRequestRevision: 1,
      digest: "digest-target",
      outcome: "approve",
      reason: "代决定",
    },
  }), (err: unknown) => {
    assert.ok(err instanceof GovernanceRpcError);
    assert.equal(err.code, "VERSION_CONFLICT");
    assert.match(err.message, /不属于任务 B/);
    return true;
  });
});

// ── 权限授予后的子树策略版本同步 ─────────────────────────
test("policy: 中间层获批权限后孙任务仍能 organizeScope", () => {
  const orders = [orderEndpoints("A"), orderEndpoints("B", "A"), orderEndpoints("C", "B")];
  const state = fakeProjection(orders, [["A", { ...policy, allowedPrefabIds: ["builtin:reader"] }]]);
  state.orders.get("A")!.steps.push({
    id: "s-B", goalId: "g", needs: [], expected: "proof", assignee: commanderEndpoint("B"),
    status: "running", execution: { kind: "child", orderId: "B" },
  });
  const record: G.RequestRecord = {
    id: "req-policy", orderId: "B", attempt: 1, revision: 1,
    requester: commanderEndpoint("B"), recipient: commanderEndpoint("A"), digest: "digest-policy",
    state: "pending",
    input: { kind: "permission", reason: "需要读取", requestedPrefabIds: ["builtin:reader"] },
  };
  const decision = resolveRequest(record, commanderEndpoint("A"), {
    requestId: record.id, expectedRequestRevision: 1, digest: record.digest,
    outcome: "approve", reason: "同意",
  }, { orderAttempt: 1, grantablePrefabIds: ["builtin:reader"] });
  const primary = edit(state.orders.get("A")!);
  const change = batch(domain, "grant", "grant", primary);
  applyDecision(domain, state, change, primary, record, decision, undefined,
    { kind: "endpoint", endpoint: commanderEndpoint("A") });

  const writes = new Map(change.writes.map(write => [write.order.id, write.order.policyRevision]));
  assert.equal(writes.get("B"), 2, "被授权任务必须前进到新策略版本");
  assert.equal(writes.get("C"), 2, "孙任务必须同步到同一策略版本");
  assert.equal(change.policies[0]?.policy.revision, 2);

  // 用授予后的投影复核：孙任务通过继承策略仍可组织节点。
  const next = fakeProjection(orders, [["A", { ...policy, allowedPrefabIds: ["builtin:reader"] }]]);
  for (const write of change.writes) next.orders.set(write.order.id, structuredClone(write));
  for (const item of change.policies) next.policies.set(item.orderId, structuredClone(item.policy));
  const graph = topology([commanderNode("A"), commanderNode("B", "A"), commanderNode("C", "B", 3)]);
  const revision: G.Revision = { version: 1, minorSeq: 0, hash: "h", authorityHash: "a" };
  const kernel = createScopeKernel({
    prefabs,
    policy: (ctx, scope) => {
      const order = next.orders.get(ctx.orderId)?.order;
      const current = effectivePolicy(next, ctx.orderId);
      return current && order && current.revision === order.policyRevision &&
        current.revision === scope.policyRevision ? current : undefined;
    },
  });
  const index = kernel.derive(domain, graph, revision);
  const member = index.byAddress.get(memberAddress(index.commanders.get("C")!))!;
  const scope: G.ScopeBatch = {
    expected: revision, actionId: "grand-org", policyRevision: 2,
    prefabHashes: { "builtin:reader": prefabRevisionHash(prefabs, "builtin:reader") },
    intents: [{ kind: "create", ref: "r", prefabId: "builtin:reader", purpose: "孙任务组织" }],
  };
  const ops = kernel.authorize({
    actor: { ...member.key, kind: "commander", incarnation: member.incarnation },
    orderId: "C", attempt: 1, lease: 1, revision: 1,
  }, index, scope);
  assert.equal(ops.length, 1);
  const instantiate = ops[0] as Extract<GraphOp, { op: "instantiate_prefab" }>;
  assert.equal(instantiate.op, "instantiate_prefab");
  assert.equal(instantiate.overrides?.authority?.ownerCommanderId, "C");
});

// ── 图效果锁内复核任务暂停 ────────────────────────────────

function effectsTopology(version = 1): GraphTopologyDef {
  return {
    schemaVersion: 2, id: domain.rootGraphId, name: "root", profileTags: [], version,
    maxLoopCount: 3, blackboard: {}, edges: {},
    nodes: {
      A: { uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active",
        execMode: "active", overrides: { authority: { role: "commander", commanderId: "A", level: 1 } } },
    },
  };
}

function effectsRevision(graph = effectsTopology()): G.Revision {
  return { version: graph.version, minorSeq: 0, hash: sha256Hex(JSON.stringify(graph)), authorityHash: "authority-1" };
}

test("effects: 锁外通过后在写锁排队期间暂停，锁内复核返回 conflict 并标记申请 failed", async t => {
  const workspace = mkdtempSync(join(tmpdir(), "calcite-hardening-effects-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const store = await openStore(workspace, domain, () => {});
  t.after(() => store.close());
  const graph = effectsTopology();
  const expected = effectsRevision(graph);
  const A = orderEndpoints("A");
  A.order.assignee = commanderEndpoint("A");
  A.order.status = "running";
  const initial = batch(domain, "init-effects", "init-effects", A);
  initial.ledger.push({ kind: "grant", accountId: "A", approvalId: "A", entryId: "A", reservationId: "A", micros: 1000 });
  initial.policies.push({ orderId: "A", expectedRevision: null, policy: structuredClone(policy) });
  store.commit(system, initial);

  const scope: G.ScopeBatch = {
    expected, actionId: "org/pause", policyRevision: 1,
    prefabHashes: { "builtin:reader": "pinned" },
    intents: [{ kind: "create", ref: "r", prefabId: "builtin:reader", purpose: "read" }],
    opsDigest: authorizedOpsDigest([{ op: "archive_node", uid: "unused" }]),
  };
  const previewRef = previewRefFor(scope);
  const write = store.snapshot().orders.get("A")!;
  const request = createRequest(write, write.order.assignee, {
    kind: "graph", reason: "组织提案", previewRef, expected,
  }, "proposal-action");
  const proposed = edit(write);
  const proposalChange = batch(domain, "proposal", "proposal", proposed);
  proposalChange.previews.push({ previewRef, batch: structuredClone(scope) });
  proposalChange.requests.push(request);
  store.commit(system, proposalChange);

  const decision = resolveRequest(request, "user", {
    requestId: request.id, expectedRequestRevision: request.revision, digest: request.digest,
    outcome: "approve", reason: "同意",
  }, { userAuthorized: true, preview: { previewRef, expected } });
  const approved = edit(store.snapshot().orders.get("A")!);
  const approvalChange = batch(domain, "approve", "approve", approved);
  approvalChange.requests.push(decision.request);
  approvalChange.resolutions.push(...decision.resolutions);
  store.commit({ kind: "user", sessionRef: "user-1" }, approvalChange);

  const registered = edit(store.snapshot().orders.get("A")!);
  const effectChange = batch(domain, "register", "register", registered);
  effectChange.effects.push({ kind: "graph", effectId: scope.actionId, orderId: "A", attempt: 1,
    batch: structuredClone(scope) });
  store.commit(system, effectChange);

  let reachedLock = false;
  const deps: EffectsDeps = {
    domain, store,
    graph: { load: () => graph, revision: () => expected },
    derive: (_domain, _graph, revision) => ({ revision, byAddress: new Map(), commanders: new Map(), children: new Map() }),
    authorize: () => [{ op: "archive_node", uid: "unused" } satisfies GraphOp],
    applyChecked: async (batchValue, verify) => {
      reachedLock = true;
      // 锁外检查通过后、真正拿到写锁前，用户暂停了任务。
      const paused = edit(store.snapshot().orders.get("A")!);
      paused.order.hold = "paused";
      store.commit(system, batch(domain, "pause", "pause", paused));
      verify(graph);
      return { state: "committed", ref: graphRef(domain, expected), digest: expected.hash, revision: expected };
    },
    rebase: () => {},
  };
  const effects = openEffects(deps);
  const effect = store.snapshot().effects.get(scope.actionId)!;
  const result = await effects.processGraphEffect(effect);
  assert.equal(reachedLock, true);
  assert.equal(result.state, "failed");
  if (result.state === "failed") assert.equal(result.code, "conflict");

  const after = store.snapshot();
  assert.equal(after.results.get(scope.actionId)?.state, "failed");
  assert.equal(after.orders.get("A")?.order.hold, "paused");
  assert.equal(after.requests.get(request.id)?.state, "failed", "已批准的申请必须回填 failed");
  assert.equal(after.orders.get("A")?.steps.length, 0, "失败不得落图改计划");
});
