/**
 * G23 默认路径回归：冻结标准的覆盖情况不再自动封锁计划/组织/运行，
 * final 也不再自动作废未完成步骤。
 *
 * 仍然保留的纪律：
 * - 每个 proof 必须引用真实已验收运行/子报告，且覆盖全部冻结标准；
 * - 非最终报告必须引入新的已验收证据；
 * - 未验收步骤会阻止 final，模型必须完成或在计划中显式移除。
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type GraphTopologyDef,
  type Governance as G,
  type NodeInstanceDef,
} from "@calcite/contract";
import {
  authorityDigest,
  createScopeKernel,
  GraphPackageStore,
  memberAddress,
  prefabRevisionHash,
} from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { fixedTeamPort } from "../../apps/daemon/src/governance/commander-port.ts";
import { batch, openStore, type Store } from "../../apps/daemon/src/governance/store.ts";
import { edit } from "../../apps/daemon/src/governance/order.ts";

const domain: G.Domain = { rootGraphId: "root", branchId: "main" };
const criteria: G.Order["criteria"] = [{ id: "proof", text: "可复核的交付" }];
const system: G.CommitActor = { kind: "system", causeId: "convergence-fixture" };
const limits: G.Limits = {
  costMicros: 0, maxNodes: 8, maxDepth: 3, parallelism: 2, maxAttempts: 3, maxIdleTurns: 6,
};
const policy: G.Policy = {
  revision: 1, allowedPrefabIds: ["builtin:reader", "builtin:commander"],
  allowCreation: true, allowDelegation: true, humanFinalReview: false,
};

function commanderNode(uid: string): NodeInstanceDef {
  return {
    uid, lifecycle: "active", execMode: "active", primitive: "worker", prefabId: "builtin:commander",
    overrides: { authority: { role: "commander", commanderId: uid, level: 1 } },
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

type Harness = {
  store: Store;
  revision: G.Revision;
  ctx(): G.TurnContext;
  port(claim?: G.TurnContext): G.CommanderPort;
  current(): G.OrderWrite;
  commit(mutate: (write: G.OrderWrite, change: G.Change) => void): void;
  commitAcceptedRun(stepId: string, runId: string): void;
  commitBlockedRun(stepId: string, runId: string): void;
};

async function harness(t: TestContext, orderCriteria: G.Order["criteria"] = criteria): Promise<Harness> {
  const workspace = mkdtempSync(join(tmpdir(), "calcite-convergence-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const prefabs = new PrefabRegistry({ workspaceDir: workspace });
  prefabs.loadAll();
  const packageStore = new GraphPackageStore(workspace);
  const graph = topology([commanderNode("A"), readerNode("wA", "A")]);
  packageStore.commitVersion(graph, { timestamp: 1 });
  const info = packageStore.getRevisionInfo(domain.rootGraphId)!;
  const revision: G.Revision = { ...info, authorityHash: authorityDigest(graph, prefabs) };
  const store = await openStore(workspace, domain, () => {});
  t.after(() => store.close());

  const kernel = createScopeKernel({
    prefabs,
    policy: () => policy,
    limits: () => ({ maxNodes: limits.maxNodes, maxDepth: limits.maxDepth }),
  });
  const index = kernel.derive(domain, graph, revision);
  const member = (uid: string): G.Member => {
    const key = index.commanders.get(uid);
    if (!key) throw new Error(`missing commander ${uid}`);
    return index.byAddress.get(memberAddress(key))!;
  };
  const assignee = { ...member("A").key, incarnation: member("A").incarnation, kind: "commander" as const };
  const orderId = "O";
  const write: G.OrderWrite = {
    expectedRevision: null,
    goals: [{ id: "g", title: "审计", status: "active" }],
    steps: [],
    order: {
      id: orderId, issuer: { ...domain, kind: "assistant", threadId: "fixture" }, assignee,
      attempt: 1, revision: 1, mode: "bounded", policyRevision: 1, objective: "审计",
      criteria: orderCriteria, limits: { ...limits }, deadlineMs: Date.now() + 300_000, status: "running",
    },
  };
  const initial = batch(domain, "init", "init", write);
  // 默认路径：不授予任何预算账户；订单仍应能计划、组织、运行、验收和报告。
  initial.policies.push({ orderId, expectedRevision: null, policy: structuredClone(policy) });
  store.commit(system, initial);

  const members = (actor: G.Endpoint): G.Member[] => {
    if (actor.kind === "assistant") return [];
    const self = index.byAddress.get(memberAddress(actor));
    if (!self?.commanderId) return [];
    return [structuredClone(self), ...(index.children.get("commander:" + self.commanderId) ?? [])
      .map(key => structuredClone(index.byAddress.get(memberAddress(key))!))];
  };
  const capabilities = (_orderId: string, query: string): G.Capability[] => {
    const needle = query.trim().toLowerCase();
    return policy.allowedPrefabIds.flatMap(prefabId => {
      const prefab = prefabs.get(prefabId);
      return prefab && (!needle || prefabId.includes(needle))
        ? [{ prefabId, description: prefab.id, ports: [], tools: [], capabilities: [] } as unknown as G.Capability]
        : [];
    });
  };
  let lease = 0;
  const ctx = (): G.TurnContext => {
    lease = store.claim(orderId);
    const order = store.snapshot().orders.get(orderId)!.order;
    return { actor: order.assignee, orderId, attempt: order.attempt, lease, revision: order.revision };
  };
  const port = (claim: G.TurnContext = ctx()): G.CommanderPort => fixedTeamPort({
    domain, store, members,
    revision: () => revision,
    graph: () => graph,
    capabilities,
    allPrefabIds: () => policy.allowedPrefabIds,
    prefabHashes: (_actor, extra) => Object.fromEntries(extra.map(id => [id, prefabRevisionHash(prefabs, id)])),
    validateBatch: () => {},
    humanFinalReview: () => false,
    derive: kernel.derive,
    authorize: kernel.authorize,
    now: () => Date.now(),
  }, claim, []);

  let fixSeq = 0;
  const commit = (mutate: (next: G.OrderWrite, change: G.Change) => void): void => {
    const actionId = `fixture-${++fixSeq}`;
    const next = edit(store.snapshot().orders.get(orderId)!);
    const change = batch(domain, actionId, actionId, next);
    mutate(next, change);
    store.commit(system, change);
  };
  const commitRun = (stepId: string, runId: string, state: "committed" | "failed"): void => {
    commit((next, change) => {
      const step = next.steps.find(item => item.id === stepId);
      if (!step) throw new Error(`fixture 缺少步骤 ${stepId}`);
      const actionId = "action-" + runId;
      step.status = state === "committed" ? "accepted" : "blocked";
      step.execution = { kind: "run", runId, actionId };
      change.effects.push({
        kind: "run", effectId: actionId, orderId, attempt: next.order.attempt,
        request: {
          ...domain, actionId, orderId, attempt: next.order.attempt, stepId, expected: revision,
          policyRevision: next.order.policyRevision,
          target: { mode: "run_single_node", nodeUid: "wA" }, chamberPath: [],
        },
      });
      change.results.push(state === "committed"
        ? { effectId: actionId, state: "committed", ref: runId, digest: "digest-" + runId }
        : { effectId: actionId, state: "failed", reason: "fixture 失败" });
    });
  };
  return {
    store, revision, ctx, port,
    current: () => store.snapshot().orders.get(orderId)!,
    commit,
    commitAcceptedRun: (stepId, runId) => commitRun(stepId, runId, "committed"),
    commitBlockedRun: (stepId, runId) => commitRun(stepId, runId, "failed"),
  };
}

/** 计划一个 worker 步骤并返回该步骤的 memberRef。 */
async function planStep(
  h: Harness,
  ids: string[] = ["s1"],
  expectedById: Record<string, string> = {},
): Promise<string> {
  const ctx = h.ctx();
  const port = h.port(ctx);
  const worker = (await port.inspectScope(ctx)).find(member => member.key.nodeUid === "wA")!;
  await port.updatePlan({ ...ctx, actionId: "plan-" + ids.join("-") }, {
    goals: [{ id: "g", title: "审计" }],
    steps: ids.map(id => ({
      id, goalId: "g", needs: [], expected: expectedById[id] ?? "证据", assigneeRef: worker.memberRef,
    })),
  });
  return worker.memberRef;
}

async function progressReport(h: Harness, runId: string, actionId = "report-progress"): Promise<void> {
  const ctx = h.ctx();
  await h.port(ctx).report({ ...ctx, actionId }, {
    final: false, summary: "进度报告", proofs: [{ criterionId: "proof", ref: runId }],
  });
}

test("冻结标准被 accepted 运行覆盖后，仍可新增计划步骤", async t => {
  const h = await harness(t);
  const memberRef = await planStep(h);
  h.commitAcceptedRun("s1", "run-1");
  await progressReport(h, "run-1");

  const ctx = h.ctx();
  const receipt = await h.port(ctx).updatePlan({ ...ctx, actionId: "expand-after-coverage" }, {
    goals: [{ id: "g", title: "审计" }],
    steps: [
      { id: "s1", goalId: "g", needs: [], expected: "证据", assigneeRef: memberRef },
      { id: "s2", goalId: "g", needs: [], expected: "汇总", assigneeRef: memberRef },
    ],
  });
  assert.equal(receipt.outcome, "applied", "覆盖不再自动封锁计划扩张");
  assert.deepEqual(h.current().steps.map(step => step.id), ["s1", "s2"]);
});

test("冻结标准被覆盖后，organizeScope 新建节点不被自动拒绝", async t => {
  const h = await harness(t);
  await planStep(h);
  h.commitAcceptedRun("s1", "run-1");
  await progressReport(h, "run-1");
  const ctx = h.ctx();
  const receipt = await h.port(ctx).organizeScope({ ...ctx, actionId: "grow-after-coverage" }, [
    { kind: "create", ref: "w2", prefabId: "builtin:reader", purpose: "扩张" },
  ]);
  assert.equal(receipt.outcome, "pending");
  assert.equal(h.store.snapshot().effects.size, 2, "组织变更必须登记图效果，而不是被文本重合封锁");
});

test("覆盖后新增步骤仍可 runStep 启动运行", async t => {
  const h = await harness(t);
  const memberRef = await planStep(h);
  h.commitAcceptedRun("s1", "run-1");
  await progressReport(h, "run-1");
  const planCtx = h.ctx();
  await h.port(planCtx).updatePlan({ ...planCtx, actionId: "add-s2" }, {
    goals: [{ id: "g", title: "审计" }],
    steps: [
      { id: "s1", goalId: "g", needs: [], expected: "证据", assigneeRef: memberRef },
      { id: "s2", goalId: "g", needs: [], expected: "扩张", assigneeRef: memberRef },
    ],
  });
  const ctx = h.ctx();
  const receipt = await h.port(ctx).runStep({ ...ctx, actionId: "run-s2" }, "s2", {
    mode: "run_single_node", memberRef,
  });
  assert.equal(receipt.outcome, "pending");
  assert.equal(h.current().steps.find(step => step.id === "s2")?.status, "running");
});

test("final 不再自动作废未完成步骤：未验收步骤阻止 final 且状态不变；显式移除后可 final", async t => {
  const h = await harness(t);
  const memberRef = await planStep(h, ["s1", "s2"]);
  h.commitAcceptedRun("s1", "run-1");

  const before = structuredClone(h.current());
  const ctx = h.ctx();
  await assert.rejects(
    h.port(ctx).report({ ...ctx, actionId: "final-with-unstarted" }, {
      final: true, summary: "交付完成", proofs: [{ criterionId: "proof", ref: "run-1" }],
    }),
    (err: unknown) => {
      assert.match(String(err), /还有步骤未验收/);
      assert.match(String(err), /s2/);
      return true;
    },
  );
  assert.deepEqual(h.current(), before, "被拒绝的 final 不得把未完成步骤置 void 或改写修订");
  assert.equal(h.current().steps.find(step => step.id === "s2")?.status, "ready");

  // 模型显式重组计划：移除尚未开工的 s2，再提交 final。
  const planCtx = h.ctx();
  await h.port(planCtx).updatePlan({ ...planCtx, actionId: "drop-s2" }, {
    goals: [{ id: "g", title: "审计" }],
    steps: [{ id: "s1", goalId: "g", needs: [], expected: "证据", assigneeRef: memberRef }],
  });
  const finalCtx = h.ctx();
  const receipt = await h.port(finalCtx).report({ ...finalCtx, actionId: "final-after-drop" }, {
    final: true, summary: "交付完成", proofs: [{ criterionId: "proof", ref: "run-1" }],
  });
  assert.equal(receipt.outcome, "applied");
  assert.equal(h.current().order.status, "awaiting_review");
  assert.equal(h.current().order.activeReportId, "final-after-drop");
});

test("无覆盖时新增步骤与 final 照常工作", async t => {
  const h = await harness(t);
  const memberRef = await planStep(h, ["s1"]);
  h.commitAcceptedRun("s1", "run-1");
  const planCtx = h.ctx();
  const expanded = await h.port(planCtx).updatePlan({ ...planCtx, actionId: "expand-no-coverage" }, {
    goals: [{ id: "g", title: "审计" }],
    steps: [
      { id: "s1", goalId: "g", needs: [], expected: "证据", assigneeRef: memberRef },
      { id: "s2", goalId: "g", needs: [], expected: "汇总", assigneeRef: memberRef },
    ],
  });
  assert.equal(expanded.outcome, "applied");
  assert.deepEqual(h.current().steps.map(step => step.id), ["s1", "s2"]);
});

test("覆盖步骤返工后仍可补步，且补充步骤不依赖文本重合判断", async t => {
  const h = await harness(t);
  const memberRef = await planStep(h, ["s1", "s2"]);
  h.commitAcceptedRun("s1", "run-fe");
  h.commitBlockedRun("s2", "run-be");
  await progressReport(h, "run-fe");

  const reworkCtx = h.ctx();
  const receipt = await h.port(reworkCtx).reviewStep({ ...reworkCtx, actionId: "rework-s2" }, "s2", "run-be", {
    kind: "rework", reason: "产物不完整，补充文件位置", criterionIds: ["proof"],
  });
  assert.equal(receipt.outcome, "applied");
  assert.equal(h.current().steps.find(step => step.id === "s2")?.status, "ready");
  assert.equal(h.current().steps.find(step => step.id === "s2")?.execution, undefined);

  const expandCtx = h.ctx();
  const expanded = await h.port(expandCtx).updatePlan({ ...expandCtx, actionId: "expand-after-rework" }, {
    goals: [{ id: "g", title: "审计" }],
    steps: [
      { id: "s1", goalId: "g", needs: [], expected: "证据", assigneeRef: memberRef },
      { id: "s2", goalId: "g", needs: [], expected: "汇总", assigneeRef: memberRef },
      { id: "s3", goalId: "g", needs: [], expected: "补充证据", assigneeRef: memberRef },
    ],
  });
  assert.equal(expanded.outcome, "applied");
  assert.deepEqual(h.current().steps.map(step => step.id), ["s1", "s2", "s3"]);
});
