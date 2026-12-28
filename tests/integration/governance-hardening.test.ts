/**
 * 监督扩散 M1 红队回归（宿主/真实编辑器层）：
 * - 外部编辑/恢复版本后治理会话自动重建辖区，未决图效果仍保持拒绝；
 * - 根任务 proposal 能把图申请交给用户并批准落图；
 * - 批准后暂停会让图效果失败并把申请标记 failed，不落图；
 * - 用户只能决定发给自己的申请，或接管后决定；申请必须绑定参数任务。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Governance as G, GraphTopologyDef, NodeInstanceDef } from "@calcite/contract";
import { GraphEditor, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import type { SlotArchiveStore } from "@calcite/archive";
import { openTeam } from "../../apps/daemon/src/governance/host.ts";
import { graphActionId } from "../../apps/daemon/src/governance/preview.ts";
import type { DaemonRunController } from "../../apps/daemon/src/run-controller.ts";

const domain: G.Domain = { rootGraphId: "hardening", branchId: "main" };
const criteria = [{ id: "proof", text: "evidence" }];
const limits: G.Limits = {
  costMicros: 1000, maxNodes: 8, maxDepth: 3, parallelism: 2, maxAttempts: 3, maxIdleTurns: 6,
};
const deadlineMs = Date.now() + 300_000;

function commander(uid: string, parentCommanderId?: string): NodeInstanceDef {
  return {
    uid, lifecycle: "active", execMode: "active", primitive: "worker", prefabId: "builtin:commander",
    overrides: { authority: { role: "commander", commanderId: uid,
      level: parentCommanderId ? 2 : 1, ...(parentCommanderId ? { parentCommanderId } : {}) } },
  };
}

function worker(uid: string, ownerCommanderId: string): NodeInstanceDef {
  return {
    uid, lifecycle: "active", execMode: "active", primitive: "worker", prefabId: "builtin:reader",
    overrides: { label: uid, authority: { role: "worker", ownerCommanderId }, tools: [], toolMode: "none",
      snapshotBeforeRun: false },
  };
}

function seedGraph(): GraphTopologyDef {
  const nodes = [commander("A"), commander("B", "A"), worker("wA", "A"), worker("wB", "B")];
  return {
    schemaVersion: 2, id: domain.rootGraphId, name: "hardening", version: 1, profileTags: [],
    maxLoopCount: 3, blackboard: {}, edges: {},
    nodes: Object.fromEntries(nodes.map(node => [node.uid, node])),
  };
}

const policy: G.Policy = {
  revision: 1,
  allowedPrefabIds: ["builtin:reader", "builtin:commander"],
  allowCreation: true,
  allowDelegation: true,
  humanFinalReview: false,
};

type Fixture = {
  workspace: string;
  packageStore: GraphPackageStore;
  team: Awaited<ReturnType<typeof openTeam>>;
  /** 测试脚本控制的运行状态（按 actionId）。 */
  runs: Map<string, { state: "running" | "ended"; runId: string; snapshotHash: string } | { state: "unknown"; reason: string }>;
  /** 测试脚本控制的归档记录（按节点 uid）。 */
  entries: Map<string, { runId: string; nodeUid: string; status: string; output: unknown; cost?: { estimatedUsd: number } }[]>;
  /** 返工触发的槽位失效记录（按节点 uid）。 */
  invalidated: Array<{ nodeUid: string; reason?: string }>;
};

async function fixture(t: { after(fn: () => void | Promise<void>): void }): Promise<Fixture> {
  const workspace = mkdtempSync(join(tmpdir(), "calcite-hardening-host-"));
  const packageStore = new GraphPackageStore(workspace);
  packageStore.commitVersion(seedGraph(), { timestamp: 1 });
  const prefabs = new PrefabRegistry({ workspaceDir: join(workspace, "prefabs") });
  prefabs.loadAll();
  const editor = new GraphEditor({ store: packageStore, prefabs, now: () => Date.now() });
  const runs: Fixture["runs"] = new Map();
  const entries: Fixture["entries"] = new Map();
  const controller = {
    managedRuns: () => ({
      findByAction: async (_domain: G.Domain, actionId: string) =>
        runs.get(actionId) ?? { state: "not_started" as const },
      startManaged: async (req: { actionId: string }) => {
        const runId = "auto-" + req.actionId;
        runs.set(req.actionId, { state: "running", runId, snapshotHash: "hash" });
        return { runId, snapshotHash: "hash" };
      },
    }),
    waitForManagedRun: async () => {},
  } as unknown as DaemonRunController;
  const invalidated: Fixture["invalidated"] = [];
  const archive = {
    listEntries: (_graphId: string, _branchId: string, nodeUid: string) => entries.get(nodeUid) ?? [],
    invalidateSlot: async (_graphId: string, _branchId: string, nodeUid: string, opts?: { reason?: string }) => {
      invalidated.push({ nodeUid, ...(opts?.reason !== undefined ? { reason: opts.reason } : {}) });
      return {};
    },
  } as unknown as SlotArchiveStore;
  const team = await openTeam({
    workspaceDir: workspace,
    controller,
    archive,
    prefabs,
    packageStore,
    editor,
  }, domain);
  t.after(async () => {
    team.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  return { workspace, packageStore, team, runs, entries, invalidated };
}

function bumpVersion(f: Fixture, label: string): number {
  const graph = f.packageStore.loadTopology(domain.rootGraphId)!;
  const next = structuredClone(graph);
  next.version = graph.version + 1;
  next.name = label;
  f.packageStore.commitVersion(next, { timestamp: graph.version + 10 });
  return next.version;
}

test("外部改图后 view/organizeScope 自动刷新；有 pending 图效果时保持拒绝", async t => {
  const f = await fixture(t);
  const team = f.team;
  team.issue("root", "fixture", "A", "organize", criteria, limits, deadlineMs, policy);

  assert.equal(bumpVersion(f, "external-1"), 2);
  // 自动重建辖区：无需重启 daemon。
  assert.equal(team.view({}).orders.length, 1);

  let serial = 0;
  const tool = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: "t" + (++serial) });
  const shipped = await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "commander") return;
    const receipt = await port.organizeScope(tool(ctx), [
      { kind: "create", ref: "r1", prefabId: "builtin:reader", purpose: "外部改图后组织" },
    ]);
    assert.equal(receipt.outcome, "pending");
  });
  assert.equal(shipped, 1);
  const firstEffect = [...team.snapshot().effects.values()].find(effect =>
    effect.kind === "graph" && effect.orderId === "root")!;
  assert.ok(firstEffect);

  // 还有未落账的图效果绑定旧修订：外部再改图时必须拒绝。
  assert.equal(bumpVersion(f, "external-2"), 3);
  assert.throws(() => team.view({}), /工作图已变化/);

  // 对账先按效果通道收口，再自动刷新辖区。
  await team.recover();
  const recovered = team.snapshot();
  const stale = recovered.results.get(firstEffect.effectId);
  assert.equal(stale?.state, "unknown");
  assert.equal(team.view({}).orders.length, 1);

  const repopped = await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "commander") return;
    const receipt = await port.organizeScope(tool(ctx), [
      { kind: "create", ref: "r2", prefabId: "builtin:reader", purpose: "恢复后重新组织" },
    ]);
    assert.equal(receipt.outcome, "pending");
    const batch = team.snapshot().effects.get(String(receipt.ref));
    assert.equal(batch?.kind === "graph" ? batch.batch.expected.version : 0, 3);
  });
  assert.equal(repopped, 1);
});

test("proposal 根任务把图申请交给用户，用户批准后落图", async t => {
  const f = await fixture(t);
  const team = f.team;
  const root = team.start("thread-root", {
    objective: "提案建图", criteria, limits, deadlineMs, mode: "proposal", policy,
    idempotencyKey: "root-proposal",
  });

  let requestId = "";
  let serial = 0;
  const count = await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "assistant" || ctx.actor.threadId !== "thread-root") return;
    const receipt = await port.organizeScope({ ...ctx, actionId: "org-" + (++serial) }, [
      { kind: "create", ref: "c1", prefabId: "builtin:commander", purpose: "新负责人" },
    ]);
    assert.equal(receipt.outcome, "pending");
    requestId = String(receipt.ref);
  });
  assert.equal(count, 1);

  const pending = team.snapshot().requests.get(requestId)!;
  assert.equal(pending.recipient, "user", "根任务的图申请必须交给用户");
  assert.equal(pending.requester !== "user" && pending.requester.kind, "assistant");

  const rootWrite = team.snapshot().orders.get(root.orderId)!;
  team.userResolve("user-1", {
    orderId: root.orderId,
    expectedRevision: rootWrite.order.revision,
    idempotencyKey: "approve-root-proposal",
    resolution: {
      requestId: pending.id,
      expectedRequestRevision: pending.revision,
      digest: pending.digest,
      outcome: "approve",
      reason: "批准该差异",
    },
  });
  await team.recover();

  const after = team.snapshot();
  assert.equal(after.requests.get(pending.id)?.state, "applied");
  const graph = f.packageStore.loadTopology(domain.rootGraphId)!;
  const created = graph.nodes["n_c1"];
  assert.ok(created, "批准后必须落图");
  assert.equal((created.overrides.authority as { role?: string } | undefined)?.role, "commander");
});

test("批准后暂停：图效果失败、申请标记 failed 且不落图", async t => {
  const f = await fixture(t);
  const team = f.team;
  const root = team.start("thread-pause", {
    objective: "暂停提案", criteria, limits, deadlineMs, mode: "proposal", policy,
    idempotencyKey: "root-pause",
  });

  let requestId = "";
  let effectId = "";
  let serial = 0;
  const count = await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "assistant" || ctx.actor.threadId !== "thread-pause") return;
    const call = { ...ctx, actionId: "org-pause-" + (++serial) };
    effectId = graphActionId(call.actionId);
    const receipt = await port.organizeScope(call, [
      { kind: "create", ref: "c2", prefabId: "builtin:commander", purpose: "暂停中的新负责人" },
    ]);
    assert.equal(receipt.outcome, "pending");
    requestId = String(receipt.ref);
  });
  assert.equal(count, 1);

  const pending = team.snapshot().requests.get(requestId)!;
  const rootWrite = team.snapshot().orders.get(root.orderId)!;
  team.userResolve("user-1", {
    orderId: root.orderId,
    expectedRevision: rootWrite.order.revision,
    idempotencyKey: "approve-then-pause",
    resolution: {
      requestId: pending.id,
      expectedRequestRevision: pending.revision,
      digest: pending.digest,
      outcome: "approve",
      reason: "先批准再暂停",
    },
  });
  const beforePause = team.snapshot().orders.get(root.orderId)!.order;
  team.control("user-1", {
    orderId: root.orderId,
    expectedRevision: beforePause.revision,
    idempotencyKey: "pause-before-landing",
    action: "pause",
    reason: "落图前暂停",
  });

  await team.recover();
  const after = team.snapshot();
  assert.equal(after.requests.get(pending.id)?.state, "failed");
  const result = after.results.get(effectId);
  assert.equal(result?.state, "failed");
  if (result?.state === "failed") assert.equal(result.code, "conflict");
  const graph = f.packageStore.loadTopology(domain.rootGraphId)!;
  assert.equal(graph.nodes["n_c2"], undefined, "暂停后不得落图");
});

test("用户只能决定发给自己的申请，接管后或绑定正确任务才可代决定", async t => {
  const f = await fixture(t);
  const team = f.team;
  team.issue("root-a", "fixture", "A", "等待申请", criteria, limits, deadlineMs, policy);
  team.issue("root-b", "fixture", "A", "旁支任务", criteria, limits, deadlineMs, policy);

  let requestId = "";
  let serial = 0;
  for (let round = 0; round < 2 && !requestId; round++) {
    await team.dispatch(async ({ ctx, port }) => {
      if (ctx.actor.kind !== "commander" || ctx.orderId !== "root-a") return;
      const call = { ...ctx, actionId: "perm-" + (++serial) };
      const receipt = await port.requestSupport(call, {
        kind: "permission", reason: "需要读取节点", requestedPrefabIds: ["builtin:reader"],
      });
      requestId = String(receipt.ref);
    });
  }
  assert.ok(requestId);
  const pending = team.snapshot().requests.get(requestId)!;
  assert.notEqual(pending.recipient, "user");

  const resolution = {
    requestId: pending.id,
    expectedRequestRevision: pending.revision,
    digest: pending.digest,
    outcome: "approve" as const,
    reason: "用户决定",
  };
  const rootA = team.snapshot().orders.get("root-a")!.order;
  assert.throws(() => team.userResolve("user-1", {
    orderId: "root-a", expectedRevision: rootA.revision, idempotencyKey: "no-takeover", resolution,
  }), /只有发给用户的申请/);

  // 申请与任务不匹配：即使接管也必须拒绝。
  const rootB = team.snapshot().orders.get("root-b")!.order;
  assert.throws(() => team.userResolve("user-1", {
    orderId: "root-b", expectedRevision: rootB.revision, idempotencyKey: "wrong-order", resolution,
  }), /申请与目标任务不一致/);

  // 显式接管后（接管会暂停；恢复自动决策不撤销接管标记）才能代决定。
  const take = team.snapshot().orders.get("root-a")!.order;
  team.control("user-1", {
    orderId: "root-a", expectedRevision: take.revision, idempotencyKey: "takeover-a",
    action: "takeover", reason: "用户接管",
  });
  const paused = team.snapshot().orders.get("root-a")!.order;
  team.control("user-1", {
    orderId: "root-a", expectedRevision: paused.revision, idempotencyKey: "resume-a",
    action: "resume", reason: "归还自动决策",
  });
  const resumed = team.snapshot().orders.get("root-a")!.order;
  team.userResolve("user-1", {
    orderId: "root-a", expectedRevision: resumed.revision, idempotencyKey: "after-takeover", resolution,
  });
  const after = team.snapshot();
  assert.equal(after.requests.get(pending.id)?.state, "applied");
  assert.equal(after.orders.get("root-a")?.order.policyRevision, 2);
});

test("失败 run 只阻断步骤、不冻结订单，负责人可直接 rework 重试", async t => {
  const f = await fixture(t);
  const team = f.team;
  const rootId = "root-retry";
  team.issue(rootId, "fixture", "A", "运行恢复", criteria, limits, deadlineMs, policy);

  let serial = 0;
  const call = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: "r" + (++serial) });
  const workerRef = async (port: G.CommanderPort, ctx: G.TurnContext) =>
    (await port.inspectScope(ctx)).find(member => !member.commanderId)!.memberRef;

  assert.equal(await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "commander") return;
    await port.updatePlan(call(ctx), {
      goals: [{ id: "g", title: "执行" }],
      steps: [{ id: "s1", goalId: "g", needs: [], expected: "proof", assigneeRef: await workerRef(port, ctx) }],
    });
  }), 1);

  assert.equal(await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "commander") return;
    await port.runStep({ ...call(ctx), actionId: "run-step-1" }, "s1",
      { mode: "run_single_node", memberRef: await workerRef(port, ctx) });
  }), 1);

  // 运行失败：步骤 blocked，但订单保持可领取，负责人必须能被唤醒直接重做。
  f.runs.set("run-step-1", { state: "ended", runId: "run-1", snapshotHash: "hash" });
  await team.recover();
  let state = team.snapshot();
  const blockedStep = state.orders.get(rootId)!.steps[0]!;
  assert.equal(blockedStep.status, "blocked");
  assert.equal(state.orders.get(rootId)!.order.hold, undefined,
    "失败运行只阻断步骤，不得冻结订单导致负责人无法 rework");
  const failed = state.results.get("run-step-1");
  assert.equal(failed?.state, "failed");
  if (failed?.state === "failed") assert.match(failed.reason, /run-1.*wA/);
  assert.equal(blockedStep.execution?.kind === "run" ? blockedStep.execution.runId : "", "run-1");

  // 负责人依据诊断把受阻步骤 rework 回 pending，无需用户先 resume。
  assert.equal(await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "commander") return;
    await port.reviewStep({ ...call(ctx), actionId: "rework-1" }, "s1", "run-1",
      { kind: "rework", reason: "运行失败，重新执行", criterionIds: ["proof"] });
  }), 1);
  state = team.snapshot();
  assert.equal(state.orders.get(rootId)!.steps[0]!.status, "ready");
  assert.equal(state.orders.get(rootId)!.order.hold, undefined);
  assert.deepEqual(f.invalidated.map(item => item.nodeUid), ["wA"], "返工必须失效该步骤槽位");
  assert.match(f.invalidated[0]!.reason ?? "", /运行失败/);

  // 重试成功后正常验收；旧失败诊断保留。
  assert.equal(await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "commander") return;
    await port.runStep({ ...call(ctx), actionId: "run-step-2" }, "s1",
      { mode: "run_single_node", memberRef: await workerRef(port, ctx) });
  }), 1);
  f.runs.set("run-step-2", { state: "ended", runId: "run-2", snapshotHash: "hash" });
  f.entries.set("wA", [{ runId: "run-2", nodeUid: "wA", status: "completed",
    output: { text: "ok" }, cost: { estimatedUsd: 0 } }]);
  assert.equal(await team.dispatch(async ({ ctx, port, state: current }) => {
    if (ctx.actor.kind !== "commander") return;
    assert.equal(current.steps.find(step => step.id === "s1")?.status, "review");
    await port.reviewStep({ ...call(ctx), actionId: "accept-1" }, "s1", "run-2", { kind: "accept" });
  }), 1);

  state = team.snapshot();
  assert.equal(state.orders.get(rootId)!.steps[0]!.status, "accepted");
  assert.equal(state.results.get("run-step-1")?.state, "failed");
  assert.equal(state.results.get("run-step-2")?.state, "committed");
});

test("中断的 run 不判死：保留核对标记，恢复后对账提交", async t => {
  const f = await fixture(t);
  const team = f.team;
  const rootId = "root-interrupted";
  team.issue(rootId, "fixture", "A", "中断恢复", criteria, limits, deadlineMs, policy);

  let serial = 0;
  const call = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: "i" + (++serial) });
  const workerRef = async (port: G.CommanderPort, ctx: G.TurnContext) =>
    (await port.inspectScope(ctx)).find(member => !member.commanderId)!.memberRef;

  await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "commander") return;
    await port.updatePlan(call(ctx), {
      goals: [{ id: "g", title: "执行" }],
      steps: [{ id: "s1", goalId: "g", needs: [], expected: "proof", assigneeRef: await workerRef(port, ctx) }],
    });
  });
  await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "commander") return;
    await port.runStep({ ...call(ctx), actionId: "run-unknown" }, "s1",
      { mode: "run_single_node", memberRef: await workerRef(port, ctx) });
  });

  f.runs.set("run-unknown", { state: "unknown", reason: "worker lost" });
  assert.equal(await team.dispatch(async () => {}), 0);
  let state = team.snapshot();
  assert.equal(state.orders.get(rootId)!.order.hold, "waiting", "中断进入可唤醒等待而不是死锁");
  assert.equal(state.orders.get(rootId)!.steps[0]!.status, "blocked");
  const unknown = state.results.get("run-unknown");
  assert.equal(unknown?.state, "unknown");
  if (unknown?.state === "unknown") assert.match(unknown.reason, /worker lost|核对标记/);

  // 运行记录后来可确认：对账直接提交，无需重建任务。
  f.runs.set("run-unknown", { state: "ended", runId: "run-u", snapshotHash: "hash" });
  f.entries.set("wA", [{ runId: "run-u", nodeUid: "wA", status: "completed",
    output: { text: "ok" }, cost: { estimatedUsd: 0 } }]);
  assert.equal(await team.dispatch(async ({ ctx, port, state: current }) => {
    if (ctx.actor.kind !== "commander") return;
    assert.equal(current.steps.find(step => step.id === "s1")?.status, "review");
    await port.reviewStep({ ...call(ctx), actionId: "accept-u" }, "s1", "run-u", { kind: "accept" });
  }), 1);
  state = team.snapshot();
  assert.equal(state.results.get("run-unknown")?.state, "committed");
  assert.equal(state.orders.get(rootId)!.steps[0]!.status, "accepted");
});

test("空转不 blocked：进入等待并向直属上级提交 support 申请", async t => {
  const f = await fixture(t);
  const team = f.team;
  const rootId = "root-idle";
  team.issue(rootId, "fixture", "A", "空转治理", criteria, { ...limits, maxIdleTurns: 1 }, deadlineMs, policy);

  let serial = 0;
  const call = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: "n" + (++serial) });
  assert.equal(await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "commander") return;
    const worker = (await port.inspectScope(ctx)).find(member => !member.commanderId)!;
    await port.updatePlan(call(ctx), {
      goals: [{ id: "g", title: "执行" }],
      steps: [{ id: "s1", goalId: "g", needs: [], expected: "proof", assigneeRef: worker.memberRef }],
    });
  }), 1);

  // 有 ready 步骤但负责人不动：达到 maxIdleTurns 后休眠并上送 support。
  assert.equal(await team.dispatch(async () => {}), 1);
  const state = team.snapshot();
  const order = state.orders.get(rootId)!.order;
  assert.equal(order.hold, "waiting");
  assert.notEqual(order.hold, "blocked");
  const request = [...state.requests.values()].find(item => item.state === "pending");
  assert.ok(request, "必须生成 support 申请");
  assert.equal(request!.input.kind, "support");
  assert.equal(request!.requester !== "user" && request!.requester.kind, "commander");
  assert.equal(request!.recipient !== "user" && request!.recipient.kind, "assistant");
  if (request!.input.kind === "support") assert.match(request!.input.question, /确认下一步/);
});

test("humanFinalReview=true：助手可验收子报告，根报告必须用户签收", async t => {
  const f = await fixture(t);
  const team = f.team;
  const humanPolicy: G.Policy = { ...policy, humanFinalReview: true };
  const root = team.start("thread-human", {
    objective: "人工终审", criteria, limits, deadlineMs, mode: "bounded", policy: humanPolicy,
    idempotencyKey: "root-human",
  });
  const issuer: G.Endpoint = { ...domain, kind: "assistant", threadId: "thread-human" };

  let serial = 0;
  const call = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: "h" + (++serial) });
  const workerRef = async (port: G.CommanderPort, ctx: G.TurnContext) =>
    (await port.inspectScope(ctx)).find(member => !member.commanderId)!.memberRef;

  await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "assistant" || ctx.actor.threadId !== "thread-human") return;
    const member = (await port.inspectScope(ctx)).find(item => item.commanderId === "A")!;
    await port.updatePlan(call(ctx), {
      goals: [{ id: "g", title: "执行" }],
      steps: [{ id: "s1", goalId: "g", needs: [], expected: "proof", assigneeRef: member.memberRef }],
    });
  });
  await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "assistant" || ctx.actor.threadId !== "thread-human") return;
    await port.issueOrder(call(ctx), "s1", "委托执行", criteria,
      { ...limits, costMicros: 300, maxDepth: 2, maxNodes: 6, maxIdleTurns: 6 });
  });
  const childId = [...team.snapshot().orders.values()]
    .find(write => write.order.parent?.orderId === root.orderId)!.order.id;

  await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "commander" || ctx.orderId !== childId) return;
    await port.updatePlan(call(ctx), {
      goals: [{ id: "g", title: "执行" }],
      steps: [{ id: "b1", goalId: "g", needs: [], expected: "proof", assigneeRef: await workerRef(port, ctx) }],
    });
  });
  await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "commander" || ctx.orderId !== childId) return;
    await port.runStep({ ...call(ctx), actionId: "human-run" }, "b1",
      { mode: "run_single_node", memberRef: await workerRef(port, ctx) });
  });
  f.runs.set("human-run", { state: "ended", runId: "run-human", snapshotHash: "hash" });
  f.entries.set("wA", [{ runId: "run-human", nodeUid: "wA", status: "completed",
    output: { text: "ok" }, cost: { estimatedUsd: 0 } }]);
  await team.dispatch(async ({ ctx, port, state }) => {
    if (ctx.actor.kind !== "commander" || ctx.orderId !== childId) return;
    assert.equal(state.steps.find(step => step.id === "b1")?.status, "review");
    await port.reviewStep({ ...call(ctx), actionId: "human-step-accept" }, "b1", "run-human",
      { kind: "accept" });
  });
  await team.dispatch(async ({ ctx, port, state }) => {
    if (ctx.actor.kind !== "commander" || ctx.orderId !== childId) return;
    const step = state.steps.find(item => item.id === "b1")!;
    assert.equal(step.status, "accepted");
    await port.report(call(ctx), { final: true, summary: "子任务完成",
      proofs: [{ criterionId: "proof", ref: "run-human" }] });
  });
  let state = team.snapshot();
  const child = state.orders.get(childId)!.order;
  assert.equal(child.status, "awaiting_review");

  // 分层监督：助手根可以验收直属子报告；humanFinalReview 只约束根报告由用户签收。
  const rootBalanceBefore = team.snapshot().ledger.accounts.get(root.orderId)!;
  const childBalanceBefore = team.snapshot().ledger.accounts.get(childId)!;
  assert.equal(childBalanceBefore.reserved, 0, "子单运行结束后不应残留订单预留");
  assert.ok((rootBalanceBefore.reserved ?? 0) >= 300, "委派子单后父单应保留对应预算");
  await team.dispatch(async ({ ctx, port, children }) => {
    if (ctx.actor.kind !== "assistant" || ctx.actor.threadId !== "thread-human") return;
    const target = children.find(order => order.id === childId)!;
    const report = team.snapshot().reports.get(target.activeReportId!)!;
    await port.review(call(ctx), { orderId: target.id, attempt: report.attempt, reportId: report.id,
      reportSeq: report.seq, expectedRevision: target.revision }, { kind: "accept" });
  });
  state = team.snapshot();
  assert.equal(state.orders.get(childId)?.order.status, "accepted",
    "助手根必须能验收直属子报告（人工终审只约束根报告）");
  assert.equal(state.orders.get(root.orderId)?.steps.find(step => step.id === "s1")?.status, "accepted",
    "子报告验收后父单委派步骤必须同步 accepted");

  // 子报告验收必须完成父单结算：释放未用预留，父子账本恒等式成立。
  const rootBalance = state.ledger.accounts.get(root.orderId)!;
  const childBalance = state.ledger.accounts.get(childId)!;
  assert.equal(rootBalance.reserved, 0, "子单验收后父单委派预留必须结清");
  assert.equal(childBalance.reserved, 0, "子单验收后不得残留订单预留");
  assert.equal(childBalance.authorized, 0, "未使用的子单预算必须退回父单");
  for (const balance of [rootBalance, childBalance]) {
    assert.equal(balance.authorized, balance.spent + balance.reserved + balance.available,
      `验收结算后预算恒等式必须成立：${balance.orderId}`);
  }
  const childReport = state.reports.get(state.orders.get(childId)!.order.activeReportId!)!;

  // 根报告：助手 reviewRoot 被拒（humanFinalReview=true 必须用户签收），用户签收成功。
  await team.dispatch(async ({ ctx, port, state: current }) => {
    if (ctx.actor.kind !== "assistant" || ctx.actor.threadId !== "thread-human") return;
    const step = current.steps.find(item => item.id === "s1")!;
    assert.equal(step.status, "accepted");
    await port.report(call(ctx), { final: true, summary: "汇总", proofs: [{ criterionId: "proof", ref: childReport.id }] });
  });
  state = team.snapshot();
  const rootWrite = state.orders.get(root.orderId)!.order;
  const rootReport = state.reports.get(rootWrite.activeReportId!)!;
  assert.throws(() => team.reviewRoot(issuer, {
    target: { orderId: root.orderId, attempt: rootReport.attempt, reportId: rootReport.id,
      reportSeq: rootReport.seq, expectedRevision: rootWrite.revision },
    decision: { kind: "accept" },
  }), /人工终审/);
  team.userReview("user-1", {
    orderId: root.orderId,
    expectedRevision: rootWrite.revision,
    idempotencyKey: "human-root-review",
    target: { orderId: root.orderId, attempt: rootReport.attempt, reportId: rootReport.id,
      reportSeq: rootReport.seq, expectedRevision: rootWrite.revision },
    decision: { kind: "accept" },
  });
  assert.equal(team.snapshot().orders.get(root.orderId)?.order.status, "accepted");
});

test("humanFinalReview=false：助手根可验收子报告并签收根报告", async t => {
  const f = await fixture(t);
  const team = f.team;
  const openPolicy: G.Policy = { ...policy, humanFinalReview: false };
  const root = team.start("thread-open", {
    objective: "助手终审", criteria, limits, deadlineMs, mode: "bounded", policy: openPolicy,
    idempotencyKey: "root-open",
  });
  const issuer: G.Endpoint = { ...domain, kind: "assistant", threadId: "thread-open" };

  let serial = 0;
  const call = (ctx: G.TurnContext): G.ToolCall => ({ ...ctx, actionId: "o" + (++serial) });
  const workerRef = async (port: G.CommanderPort, ctx: G.TurnContext) =>
    (await port.inspectScope(ctx)).find(member => !member.commanderId)!.memberRef;

  await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "assistant" || ctx.actor.threadId !== "thread-open") return;
    const member = (await port.inspectScope(ctx)).find(item => item.commanderId === "A")!;
    await port.updatePlan(call(ctx), {
      goals: [{ id: "g", title: "执行" }],
      steps: [{ id: "s1", goalId: "g", needs: [], expected: "proof", assigneeRef: member.memberRef }],
    });
  });
  await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "assistant" || ctx.actor.threadId !== "thread-open") return;
    await port.issueOrder(call(ctx), "s1", "委托执行", criteria,
      { ...limits, costMicros: 300, maxDepth: 2, maxNodes: 6, maxIdleTurns: 6 });
  });
  const childId = [...team.snapshot().orders.values()]
    .find(write => write.order.parent?.orderId === root.orderId)!.order.id;

  await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "commander" || ctx.orderId !== childId) return;
    await port.updatePlan(call(ctx), {
      goals: [{ id: "g", title: "执行" }],
      steps: [{ id: "b1", goalId: "g", needs: [], expected: "proof", assigneeRef: await workerRef(port, ctx) }],
    });
  });
  await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "commander" || ctx.orderId !== childId) return;
    await port.runStep({ ...call(ctx), actionId: "open-run" }, "b1",
      { mode: "run_single_node", memberRef: await workerRef(port, ctx) });
  });
  f.runs.set("open-run", { state: "ended", runId: "run-open", snapshotHash: "hash" });
  f.entries.set("wA", [{ runId: "run-open", nodeUid: "wA", status: "completed",
    output: { text: "ok" }, cost: { estimatedUsd: 0 } }]);
  await team.dispatch(async ({ ctx, port, state }) => {
    if (ctx.actor.kind !== "commander" || ctx.orderId !== childId) return;
    assert.equal(state.steps.find(step => step.id === "b1")?.status, "review");
    await port.reviewStep({ ...call(ctx), actionId: "open-step-accept" }, "b1", "run-open",
      { kind: "accept" });
  });
  await team.dispatch(async ({ ctx, port, state }) => {
    if (ctx.actor.kind !== "commander" || ctx.orderId !== childId) return;
    assert.equal(state.steps.find(item => item.id === "b1")?.status, "accepted");
    await port.report(call(ctx), { final: true, summary: "子任务完成",
      proofs: [{ criterionId: "proof", ref: "run-open" }] });
  });
  assert.equal(team.snapshot().orders.get(childId)?.order.status, "awaiting_review");

  // 助手根验收子报告。
  await team.dispatch(async ({ ctx, port, children }) => {
    if (ctx.actor.kind !== "assistant" || ctx.actor.threadId !== "thread-open") return;
    const target = children.find(order => order.id === childId)!;
    const report = team.snapshot().reports.get(target.activeReportId!)!;
    await port.review(call(ctx), { orderId: target.id, attempt: report.attempt, reportId: report.id,
      reportSeq: report.seq, expectedRevision: target.revision }, { kind: "accept" });
  });
  assert.equal(team.snapshot().orders.get(childId)?.order.status, "accepted");

  // 根报告提交后，humanFinalReview=false 允许助手根直接签收。
  await team.dispatch(async ({ ctx, port }) => {
    if (ctx.actor.kind !== "assistant" || ctx.actor.threadId !== "thread-open") return;
    const childReport = team.snapshot().reports.get(
      team.snapshot().orders.get(childId)!.order.activeReportId!)!;
    await port.report(call(ctx), { final: true, summary: "汇总",
      proofs: [{ criterionId: "proof", ref: childReport.id }] });
  });
  const state = team.snapshot();
  const rootWrite = state.orders.get(root.orderId)!.order;
  const rootReport = state.reports.get(rootWrite.activeReportId!)!;
  assert.equal(rootWrite.status, "awaiting_review");
  team.reviewRoot(issuer, {
    target: { orderId: root.orderId, attempt: rootReport.attempt, reportId: rootReport.id,
      reportSeq: rootReport.seq, expectedRevision: rootWrite.revision },
    decision: { kind: "accept" },
  });
  assert.equal(team.snapshot().orders.get(root.orderId)?.order.status, "accepted",
    "humanFinalReview=false 时助手根必须能签收根报告");
});


test("M1-5：同域多个 run 效果中一个仍在运行，不得阻塞其他已登记效果启动", async t => {
  const f = await fixture(t);
  const team = f.team;
  team.issue("root-multi-run", "thread-multi", "A", "并行执行两个步骤", criteria, limits, deadlineMs, policy);
  const planned = new Set<string>();
  let serial = 0;
  const decide = async ({ ctx, port, state }: {
    ctx: G.TurnContext;
    port: G.CommanderPort;
    state: G.OrderWrite;
  }) => {
    if (ctx.actor.kind !== "commander") return;
    const self = ctx.actor.nodeUid;
    const tool = { ...ctx, actionId: "multi-" + (++serial) };
    const members = await port.inspectScope(ctx);
    const ref = (uid: string) => members.find(member => member.key.nodeUid === uid)!.memberRef;
    if (!planned.has(self)) {
      planned.add(self);
      const steps = self === "A"
        ? [
            { id: "c1", goalId: "g", needs: [], expected: "子任务", assigneeRef: ref("B") },
            { id: "w1", goalId: "g", needs: [], expected: "第一份证据", assigneeRef: ref("wA") },
          ]
        : [{ id: "check", goalId: "g", needs: [], expected: "第二份证据", assigneeRef: ref("w" + self) }];
      await port.updatePlan(tool, { goals: [{ id: "g", title: "并行" }], steps });
      return;
    }
    const ready = state.steps.find(step => step.status === "ready");
    if (!ready) return;
    if (ready.assignee.kind === "commander") {
      // 两个任务各自持有独立预算和执行账户，才能在同一分支同时登记 run 效果。
      await port.issueOrder(tool, ready.id, "子任务", criteria, { ...limits, costMicros: 300, maxDepth: 2 });
      return;
    }
    const worker = members.find(member =>
      "nodeUid" in ready.assignee && member.key.nodeUid === ready.assignee.nodeUid)!;
    await port.runStep(tool, ready.id, { mode: "run_single_node", memberRef: worker.memberRef });
  };
  for (let turn = 0; turn < 12; turn++) {
    await team.dispatch(decide as never);
    const effects = [...team.snapshot().effects.values()].filter(effect => effect.kind === "run");
    if (effects.length >= 2) break;
  }
  const effects = [...team.snapshot().effects.values()].filter(effect => effect.kind === "run");
  assert.equal(effects.length, 2, "两个 runStep 都应登记 run 效果");
  const first = effects[0]!;
  const second = effects[1]!;
  // 第一个效果由调度对账启动并保持 running；第二个此时仍是 not_started。
  assert.equal(f.runs.get(first.effectId)?.state, "running");
  assert.equal(f.runs.get(second.effectId), undefined);
  await team.recover();
  // 修复前：遇到第一个 running 直接 return，第二个效果永远不会启动。
  assert.equal(f.runs.get(second.effectId)?.state, "running",
    "同一分支已有 running 运行时，后续已登记效果仍必须被启动（遵守锁，失败则留待下次对账）");
});
