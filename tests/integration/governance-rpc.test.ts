/**
 * G18 · T6：治理 RPC 八入口。
 *
 * 真实 daemon + 真实 HTTP RPC：方法发现、start 幂等、view 分页与域隔离、
 * control 修订冲突、userResolve 重放幂等、action 回执、错误矩阵与 governance_changed 事件。
 * 身份只来自 RPC 会话：请求体携带 actor 必须 403。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import { RPC_V2_METHODS } from "@calcite/rpc";
import type { Governance as G, GraphTopologyDef, RuntimeEvent } from "@calcite/contract";

const TOKEN = "governance-rpc-test";
const domain: G.Domain = { rootGraphId: "gov-main", branchId: "main" };
const sideDomain: G.Domain = { rootGraphId: "gov-side", branchId: "main" };
const pageDomain: G.Domain = { rootGraphId: "gov-page", branchId: "main" };
const supDomain: G.Domain = { rootGraphId: "gov-sup", branchId: "main" };
const propDomain: G.Domain = { rootGraphId: "gov-prop", branchId: "main" };

const GOVERNANCE_METHODS = [
  "governance.start",
  "governance.view",
  "governance.control",
  "governance.review",
  "governance.request",
  "governance.resolve",
  "governance.policy",
  "governance.action",
] as const;

const criteria = [{ id: "proof", text: "evidence" }];
const limits: G.Limits = {
  costMicros: 1_000,
  maxNodes: 8,
  maxDepth: 3,
  parallelism: 2,
  maxAttempts: 3,
  maxIdleTurns: 6,
};
const policy = {
  allowedPrefabIds: ["builtin:reader"],
  allowCreation: false,
  allowDelegation: false,
  humanFinalReview: false,
};
const deadlineMs = Date.now() + 600_000;

function seedGraph(ws: string, graphId: string, commanderId: string): void {
  const graph: GraphTopologyDef = {
    schemaVersion: 2,
    id: graphId,
    name: graphId,
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    blackboard: {},
    edges: {},
    nodes: {},
  };
  graph.nodes[commanderId] = {
    uid: commanderId,
    primitive: "worker",
    prefabId: "builtin:commander",
    lifecycle: "active",
    execMode: "active",
    overrides: { authority: { role: "commander", commanderId, level: 1 } },
  };
  const worker = "w" + commanderId;
  graph.nodes[worker] = {
    uid: worker,
    primitive: "worker",
    prefabId: "builtin:reader",
    lifecycle: "active",
    execMode: "active",
    overrides: {
      label: worker,
      authority: { role: "worker", ownerCommanderId: commanderId },
      tools: [],
      toolMode: "none",
      snapshotBeforeRun: false,
    },
  };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
}

type RpcResult = { status: number; body: any };

async function rpc(base: string, method: string, params?: unknown, token: string | null = TOKEN): Promise<RpcResult> {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: {
      Connection: "close",
      "Content-Type": "application/json",
      ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

test("G18/T6：治理 RPC 八入口、幂等、分页、域隔离与事件", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-governance-rpc-"));
  const agentDir = mkdtempSync(join(tmpdir(), "calcite-governance-rpc-agent-"));
  seedGraph(ws, domain.rootGraphId, "A");
  seedGraph(ws, sideDomain.rootGraphId, "B");
  seedGraph(ws, pageDomain.rootGraphId, "P");
  seedGraph(ws, supDomain.rootGraphId, "S");
  seedGraph(ws, propDomain.rootGraphId, "Q");
  const discussion = {rootGraphId:"discussion",branchId:"main"};
  seedGraph(ws,discussion.rootGraphId,"D");

  let daemon: CalciteDaemon | undefined;
  let base = "";
  try {
    daemon = await createCalciteDaemon({
      workspaceDir: ws,
      agentDir,
      port: 0,
      token: TOKEN,
      // 静态 RPC 语义测试直接调用 team.dispatch/recover：关闭中央泵，保证调度所有权唯一。
      governancePump: false,
    });
    base = `http://127.0.0.1:${daemon.address.port}`;

    const startBody = (target: G.Domain, key: string, extra: Record<string, unknown> = {}) => ({
      ...target,
      threadId: "thread-" + key,
      objective: "交付 " + key,
      criteria,
      limits,
      deadlineMs,
      mode: "bounded",
      policy,
      idempotencyKey: key,
      ...extra,
    });

    const threadIds = new Map<string, string>();
    const ensureThread = async (target: G.Domain, key: string): Promise<string> => {
      const cacheKey = `${target.rootGraphId}:${key}`;
      const cached = threadIds.get(cacheKey);
      if (cached !== undefined) return cached;
      const res = await rpc(base, "assistant.create_thread", {
        graphId: target.rootGraphId,
        title: `thread-${key}`,
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const threadId = (res.body.result as { threadId: string }).threadId;
      threadIds.set(cacheKey, threadId);
      return threadId;
    };

    const startOrder = async (target: G.Domain, key: string, extra: Record<string, unknown> = {}) => {
      const res = await rpc(base, "governance.start",
        startBody(target, key, { threadId: await ensureThread(target, key), ...extra }));
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.result as { orderId: string; revision: number };
    };

    const viewOf = async (target: G.Domain, extra: Record<string, unknown> = {}) => {
      const res = await rpc(base, "governance.view", { ...target, ...extra });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.result as G.View;
    };

    await t.test("方法发现：八个治理入口与既有方法并存", async () => {
      const res = await rpc(base, "system.list_methods");
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.result, RPC_V2_METHODS);
      // 只保证治理接入时既有的 173 个方法没有丢失；并行波次可以继续追加方法。
      assert.ok(res.body.result.length >= 173, `方法数不得少于治理接入基线：${res.body.result.length}`);
      for (const method of GOVERNANCE_METHODS) {
        assert.ok(res.body.result.includes(method), `缺少方法：${method}`);
      }
      for (const legacy of ["system.ping", "node.reset_session", "run.start", "supervise.pending"]) {
        assert.ok(res.body.result.includes(legacy), `旧方法不能被移除：${legacy}`);
      }
    });

    await t.test("start 幂等、view 分页与域隔离", async () => {
      const first = await startOrder(pageDomain, "page-1");
      assert.deepEqual(await startOrder(pageDomain, "page-1"), first);
      const conflicting = await rpc(base, "governance.start",
        startBody(pageDomain, "page-1", {
          threadId: await ensureThread(pageDomain, "page-1"),
          objective: "另一个目标",
        }));
      assert.equal(conflicting.status, 409, JSON.stringify(conflicting.body));
      assert.equal(conflicting.body.error.code, -32009);
      assert.equal(conflicting.body.error.data.domainCode, "VERSION_CONFLICT");

      await startOrder(pageDomain, "page-2");
      await startOrder(pageDomain, "page-3");

      const page1 = await viewOf(pageDomain, { limit: 2 });
      assert.equal(page1.orders.length, 2);
      assert.ok(page1.nextCursor, "首屏之后必须给出游标");
      const page2 = await viewOf(pageDomain, { limit: 2, cursor: page1.nextCursor! });
      assert.equal(page2.orders.length, 1);
      assert.equal(page2.nextCursor, undefined);
      const ids = new Set([...page1.orders, ...page2.orders].map((order) => order.id));
      assert.equal(ids.size, 3, "分页不得重复或丢失任务");

      const only = await viewOf(pageDomain, { orderId: first.orderId });
      assert.deepEqual(only.orders.map((order) => order.id), [first.orderId]);
      assert.equal(only.policies[first.orderId]?.revision, 1);
      assert.deepEqual(only.policies[first.orderId]?.allowedPrefabIds, policy.allowedPrefabIds);

      const isolated = await viewOf(sideDomain);
      assert.equal(isolated.orders.length, 0, "另一个域看不到本域任务");
      assert.ok(isolated.members.some((member) => member.key.nodeUid === "B"));
      assert.equal(isolated.rootGraphId, sideDomain.rootGraphId);

      const crossDomain = await rpc(base, "governance.view",
        { ...sideDomain, orderId: first.orderId });
      assert.equal(crossDomain.status, 404, JSON.stringify(crossDomain.body));
      assert.equal(crossDomain.body.error.data.domainCode, "RESOURCE_NOT_FOUND");

      const missingPreview = await rpc(base, "governance.view",
        { ...pageDomain, previewRef: "preview:missing" });
      assert.equal(missingPreview.status, 404);
    });

    await t.test("control 修订冲突、重放幂等与 action 回执", async () => {
      const started = await startOrder(domain, "ctl-start");
      const startAction = await rpc(base, "governance.action",
        { ...domain, idempotencyKey: "ctl-start" });
      assert.equal(startAction.status, 200, JSON.stringify(startAction.body));
      assert.equal(startAction.body.result.state, "applied");
      assert.equal(startAction.body.result.receipt.orderId, started.orderId);

      const pause = await rpc(base, "governance.control", {
        ...domain,
        orderId: started.orderId,
        expectedRevision: 1,
        idempotencyKey: "ctl-pause",
        action: "pause",
        reason: "临时暂停",
      });
      assert.equal(pause.status, 200, JSON.stringify(pause.body));
      assert.equal(pause.body.result.revision, 2);
      assert.equal(pause.body.result.outcome, "applied");
      let view = await viewOf(domain, { orderId: started.orderId });
      assert.equal(view.orders[0]?.hold, "paused");

      const replayPause = await rpc(base, "governance.control", {
        ...domain,
        orderId: started.orderId,
        expectedRevision: 1,
        idempotencyKey: "ctl-pause",
        action: "pause",
        reason: "临时暂停",
      });
      assert.equal(replayPause.status, 200, JSON.stringify(replayPause.body));
      assert.deepEqual(replayPause.body.result, pause.body.result, "同键重放必须返回原回执");
      view = await viewOf(domain, { orderId: started.orderId });
      assert.equal(view.orders[0]?.revision, 2, "重放不得再推进修订");

      const stale = await rpc(base, "governance.control", {
        ...domain,
        orderId: started.orderId,
        expectedRevision: 1,
        idempotencyKey: "ctl-stale",
        action: "stop",
        reason: "停",
      });
      assert.equal(stale.status, 409, JSON.stringify(stale.body));
      assert.equal(stale.body.error.data.domainCode, "VERSION_CONFLICT");

      const resume = await rpc(base, "governance.control", {
        ...domain,
        orderId: started.orderId,
        expectedRevision: 2,
        idempotencyKey: "ctl-resume",
        action: "resume",
        reason: "恢复",
      });
      assert.equal(resume.status, 200, JSON.stringify(resume.body));
      assert.equal(resume.body.result.revision, 3);
      view = await viewOf(domain, { orderId: started.orderId });
      assert.equal(view.orders[0]?.hold, undefined);

      const action = await rpc(base, "governance.action",
        { ...domain, idempotencyKey: "ctl-pause" });
      assert.equal(action.status, 200, JSON.stringify(action.body));
      assert.equal(action.body.result.state, "applied");
      assert.equal(action.body.result.receipt.actionId, "ctl-pause");
      assert.equal(action.body.result.diagnostic, undefined);

      const unknown = await rpc(base, "governance.action",
        { ...domain, idempotencyKey: "no-such-action" });
      assert.equal(unknown.status, 404, JSON.stringify(unknown.body));

      const foreignOrder = await rpc(base, "governance.control", {
        ...sideDomain,
        orderId: started.orderId,
        expectedRevision: 1,
        idempotencyKey: "ctl-foreign",
        action: "pause",
        reason: "越域",
      });
      assert.equal(foreignOrder.status, 404, JSON.stringify(foreignOrder.body));
    });

    await t.test("userRequest 重放幂等：同一动作键只登记一份申请", async () => {
      const started = await startOrder(domain, "req-start");
      const requestBody = {
        ...domain,
        orderId: started.orderId,
        expectedRevision: 1,
        idempotencyKey: "req-1",
        input: { kind: "support", reason: "需要确认", question: "是否继续？" },
      };
      const request = await rpc(base, "governance.request", requestBody);
      assert.equal(request.status, 200, JSON.stringify(request.body));
      assert.equal(request.body.result.outcome, "applied");
      assert.equal(typeof request.body.result.ref, "string");

      let view = await viewOf(domain, { orderId: started.orderId });
      assert.equal(view.requests.length, 1);
      const record = view.requests[0]!;
      assert.equal(record.state, "pending");
      assert.equal(record.requester, "user");
      assert.equal(
        record.recipient !== "user" && record.recipient.kind === "assistant" ? record.recipient.threadId : "",
        threadIds.get(`${domain.rootGraphId}:req-start`),
      );

      const replayRequest = await rpc(base, "governance.request", requestBody);
      assert.equal(replayRequest.status, 200, JSON.stringify(replayRequest.body));
      assert.deepEqual(replayRequest.body.result, request.body.result);
      view = await viewOf(domain, { orderId: started.orderId });
      assert.equal(view.requests.length, 1, "重放不得追加第二份申请");
      assert.equal(view.requests[0]?.revision, 1);

      const requestAction = await rpc(base, "governance.action",
        { ...domain, idempotencyKey: "req-1" });
      assert.equal(requestAction.status, 200, JSON.stringify(requestAction.body));
      assert.equal(requestAction.body.result.state, "applied");
      assert.equal(requestAction.body.result.receipt.ref, record.id);
    });

    await t.test("用户可通过真实 RPC 答复运行中的请示，答复保持 running，重放不重复批阅",async()=>{
      const team=await daemon!.teams.forDomain(discussion);
      const orderId="root-discussion";
      team.issue(orderId,"thread-discussion","D","方案请示",criteria,limits,deadlineMs,policy,"bounded");
      await team.dispatch(async ({ctx,port})=>{
        await port.report({...ctx,actionId:"question"},{kind:"proposal",summary:"是否继续",threadId:"plan"});
      });
      const state=team.snapshot();
      const report=state.reports.get("question")!;
      assert.ok(report);
      const params={...discussion,orderId,expectedRevision:state.orders.get(orderId)!.order.revision,
        idempotencyKey:"answer-proposal",attempt:report.attempt,reportId:report.id,reportSeq:report.seq,
        decision:{kind:"approve",reason:"按原计划继续"}};
      for(let n=0;n<2;n++){
        const response=await rpc(base,"governance.review",params);
        assert.equal(response.status,200,JSON.stringify(response.body));
      }
      assert.equal(team.snapshot().orders.get(orderId)?.order.status,"running");
      assert.equal(team.snapshot().rulings.get(report.id)?.length,1);
    });

    await t.test("userResolve 重放幂等：指挥官申请由用户决定只落一次", async () => {
      // 真实宿主：指挥官 A 在根任务里提交求助，接收者是助手根；用户经 RPC 决定。
      const team = await daemon!.teams.forDomain(supDomain);
      const rootId = "root-sup";
      team.issue(rootId, "thread-sup", "S", "等待用户决定", criteria, limits, deadlineMs, policy, "bounded");
      const turns = await team.dispatch(async ({ ctx, port }) => {
        if (ctx.actor.kind !== "commander") return;
        await port.requestSupport(
          { ...ctx, actionId: "support-1" },
          { kind: "support", reason: "需要确认", question: "是否继续？" },
        );
      });
      assert.equal(turns, 1, "指挥官应领取到一个回合");

      // 新规则：非 user 收件的申请需要显式接管后才能由用户代决定。
      const forceControl = async (action: "takeover" | "resume", key: string): Promise<void> => {
        for (let attempt = 0; attempt < 20; attempt++) {
          const current = team.snapshot().orders.get(rootId)!.order;
          try {
            team.control("rpc-user", { orderId: rootId, expectedRevision: current.revision,
              idempotencyKey: key, action, reason: "用户接管" });
            return;
          } catch (err) {
            if (!/修订|已变化/.test((err as Error).message)) throw err;
            await new Promise(resolve => setTimeout(resolve, 5));
          }
        }
        throw new Error("control retry exhausted");
      };
      await forceControl("takeover", "takeover-sup");
      await forceControl("resume", "resume-sup");

      let view = await viewOf(supDomain, { orderId: rootId });
      assert.equal(view.orders[0]?.id, rootId);
      const rootRevision = view.orders[0]!.revision;
      assert.equal(view.requests.length, 1);
      const record = view.requests[0]!;
      assert.equal(record.state, "pending");
      assert.notEqual(record.requester, "user");

      const resolveBody = {
        ...supDomain,
        orderId: rootId,
        expectedRevision: rootRevision,
        idempotencyKey: "res-1",
        resolution: {
          requestId: record.id,
          expectedRequestRevision: record.revision,
          digest: record.digest,
          outcome: "approve" as const,
          reason: "同意继续",
        },
      };
      const resolved = await rpc(base, "governance.resolve", resolveBody);
      assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
      assert.equal(resolved.body.result.ref, record.id);

      const replayed = await rpc(base, "governance.resolve", resolveBody);
      assert.equal(replayed.status, 200, JSON.stringify(replayed.body));
      assert.deepEqual(replayed.body.result, resolved.body.result, "重复决定必须返回原回执");

      view = await viewOf(supDomain, { orderId: rootId });
      assert.equal(view.requests.length, 1);
      assert.equal(view.requests[0]?.state, "applied", "重复决定不得追加第二次状态迁移");
      assert.equal(view.requests[0]?.revision, 2);
      assert.equal(view.orders[0]?.revision, rootRevision + 1, "重复决定不得再推进任务修订");

      const decidedAgain = await rpc(base, "governance.resolve", {
        ...resolveBody,
        expectedRevision: view.orders[0]!.revision,
        idempotencyKey: "res-2",
      });
      assert.equal(decidedAgain.status, 409, JSON.stringify(decidedAgain.body));

      const action = await rpc(base, "governance.action",
        { ...supDomain, idempotencyKey: "res-1" });
      assert.equal(action.status, 200, JSON.stringify(action.body));
      assert.equal(action.body.result.state, "applied");
      assert.equal(action.body.result.receipt.ref, record.id);
    });

    await t.test("action 对图提案先报 pending，recover 后给出 effect refs", async () => {
      const team = await daemon!.teams.forDomain(propDomain);
      const proposalPolicy = { ...policy, allowCreation: true };
      team.issue("root-prop", "thread-prop", "Q", "提案建图", criteria, limits, deadlineMs, proposalPolicy, "proposal");
      const turns = await team.dispatch(async ({ ctx, port }) => {
        if (ctx.actor.kind !== "commander") return;
        await port.organizeScope(
          { ...ctx, actionId: "prop-org" },
          [{ kind: "create", ref: "helper", prefabId: "builtin:reader", purpose: "并行核验" }],
        );
      });
      assert.equal(turns, 1, "提案回合应被领取");

      // 非 user 收件的图申请：用户代批准前先显式接管，再恢复自动决策以便效果落图。
      for (const action of ["takeover", "resume"] as const) {
        for (let attempt = 0; ; attempt++) {
          const current = team.snapshot().orders.get("root-prop")!.order;
          try {
            team.control("rpc-user", { orderId: "root-prop", expectedRevision: current.revision,
              idempotencyKey: `prop-${action}`, action, reason: "用户接管提案" });
            break;
          } catch (err) {
            if (attempt >= 20 || !/修订|已变化/.test((err as Error).message)) throw err;
            await new Promise(resolve => setTimeout(resolve, 5));
          }
        }
      }

      const view = await viewOf(propDomain, { orderId: "root-prop" });
      const request = view.requests.find((item) => item.input.kind === "graph");
      assert.ok(request, "提案模式必须登记图申请");
      assert.equal(request!.state, "pending");
      const previewRef = Object.keys(view.previews)[0];
      assert.ok(previewRef, "提案必须登记预演");
      const filtered = await viewOf(propDomain, { orderId: "root-prop", previewRef });
      assert.deepEqual(Object.keys(filtered.previews), [previewRef]);

      const resolved = await rpc(base, "governance.resolve", {
        ...propDomain,
        orderId: "root-prop",
        expectedRevision: view.orders[0]!.revision,
        idempotencyKey: "prop-res",
        resolution: {
          requestId: request!.id,
          expectedRequestRevision: request!.revision,
          digest: request!.digest,
          outcome: "approve",
          reason: "批准该差异",
        },
      });
      assert.equal(resolved.status, 200, JSON.stringify(resolved.body));

      const pending = await rpc(base, "governance.action",
        { ...propDomain, idempotencyKey: "prop-res" });
      assert.equal(pending.status, 200, JSON.stringify(pending.body));
      assert.equal(pending.body.result.state, "pending", "图效果未落地前必须报 pending");
      assert.equal(pending.body.result.refs, undefined);

      await team.recover();
      const applied = await rpc(base, "governance.action",
        { ...propDomain, idempotencyKey: "prop-res" });
      assert.equal(applied.status, 200, JSON.stringify(applied.body));
      assert.equal(applied.body.result.state, "applied");
      const refs = applied.body.result.refs as Record<string, string> | undefined;
      assert.ok(refs !== undefined);
      assert.equal(Object.keys(refs!).length, 1, "每个 effect 一条引用");
      assert.match(Object.values(refs!)[0]!, /^graph:gov-prop@v1\./);
    });

    await t.test("错误矩阵：未知域/缺参数/未授权/冲突/校验", async () => {
      const unknownDomain = await rpc(base, "governance.start",
        startBody({ rootGraphId: "no-such-graph", branchId: "main" }, "missing-graph"));
      assert.equal(unknownDomain.status, 404, JSON.stringify(unknownDomain.body));
      assert.equal(unknownDomain.body.error.code, -32004);
      assert.equal(unknownDomain.body.error.data.domainCode, "RESOURCE_NOT_FOUND");

      const missingThread = await rpc(base, "governance.start", (() => {
        const { threadId: _threadId, ...rest } = startBody(domain, "missing-thread");
        return rest;
      })());
      assert.equal(missingThread.status, 400, JSON.stringify(missingThread.body));
      assert.equal(missingThread.body.error.code, -32602);
      assert.equal(missingThread.body.error.data.domainCode, "INVALID_PARAMS");

      // 未知会话：面板已禁用无会话开单，RPC 层必须同样拒绝（不能落成 200）。
      const unknownThread = await rpc(base, "governance.start",
        startBody(domain, "unknown-thread", { threadId: "th-does-not-exist" }));
      assert.equal(unknownThread.status, 404, JSON.stringify(unknownThread.body));
      assert.equal(unknownThread.body.error.code, -32004);
      assert.equal(unknownThread.body.error.data.domainCode, "RESOURCE_NOT_FOUND");

      const emptyObjective = await rpc(base, "governance.start",
        startBody(domain, "empty-objective", { objective: "" }));
      assert.equal(emptyObjective.status, 422, JSON.stringify(emptyObjective.body));
      assert.equal(emptyObjective.body.error.code, -32022);

      const badMode = await rpc(base, "governance.start",
        startBody(domain, "bad-mode", { mode: "autonomous" }));
      assert.equal(badMode.status, 422, JSON.stringify(badMode.body));

      const extraField = await rpc(base, "governance.start",
        startBody(domain, "extra-field", { policyRevision: 9 }));
      assert.equal(extraField.status, 422, JSON.stringify(extraField.body));

      const selfActor = await rpc(base, "governance.start",
        startBody(domain, "self-actor", { actor: { kind: "assistant", threadId: "forged" } }));
      assert.equal(selfActor.status, 403, JSON.stringify(selfActor.body));
      assert.equal(selfActor.body.error.code, -32000);
      assert.equal(selfActor.body.error.data.domainCode, "FORBIDDEN");

      const unauthenticated = await rpc(base, "governance.view", { ...domain }, null);
      assert.equal(unauthenticated.status, 401);

      const missingOrder = await rpc(base, "governance.control", {
        ...domain,
        orderId: "no-such-order",
        expectedRevision: 1,
        idempotencyKey: "missing-order",
        action: "pause",
        reason: "暂停",
      });
      assert.equal(missingOrder.status, 404, JSON.stringify(missingOrder.body));

      const badRevision = await rpc(base, "governance.control", {
        ...domain,
        orderId: "any-order",
        expectedRevision: 0,
        idempotencyKey: "bad-revision",
        action: "pause",
        reason: "暂停",
      });
      assert.equal(badRevision.status, 422, JSON.stringify(badRevision.body));

      const badAction = await rpc(base, "governance.control", {
        ...domain,
        orderId: "any-order",
        expectedRevision: 1,
        idempotencyKey: "bad-action",
        action: "explode",
        reason: "暂停",
      });
      assert.equal(badAction.status, 422, JSON.stringify(badAction.body));

      const badViewLimit = await rpc(base, "governance.view", { ...domain, limit: 0 });
      assert.equal(badViewLimit.status, 422, JSON.stringify(badViewLimit.body));
      const hugeLimit = await rpc(base, "governance.view", { ...domain, limit: 201 });
      assert.equal(hugeLimit.status, 422, JSON.stringify(hugeLimit.body));

      const graphInput = await rpc(base, "governance.request", {
        ...domain,
        orderId: "any-order",
        expectedRevision: 1,
        idempotencyKey: "graph-input",
        input: { kind: "graph", reason: "自拼批次", previewRef: "preview:x" },
      });
      assert.equal(graphInput.status, 422, JSON.stringify(graphInput.body));

      const unsupportedKind = await rpc(base, "governance.request", {
        ...domain,
        orderId: "any-order",
        expectedRevision: 1,
        idempotencyKey: "retire-input",
        input: { kind: "retire", reason: "退役", memberRefs: ["m1"] },
      });
      assert.equal(unsupportedKind.status, 422, JSON.stringify(unsupportedKind.body));

      const reviewTarget = await startOrder(domain, "review-start");
      const reviewMissing = await rpc(base, "governance.review", {
        ...domain,
        orderId: reviewTarget.orderId,
        expectedRevision: 1,
        idempotencyKey: "review-missing",
        attempt: 1,
        reportId: "no-such-report",
        reportSeq: 1,
        decision: { kind: "accept" },
      });
      assert.equal(reviewMissing.status, 404, JSON.stringify(reviewMissing.body));

      const reviewBadDecision = await rpc(base, "governance.review", {
        ...domain,
        orderId: reviewTarget.orderId,
        expectedRevision: 1,
        idempotencyKey: "review-bad",
        attempt: 1,
        reportId: "no-such-report",
        reportSeq: 1,
        decision: { kind: "supplement", reason: "" },
      });
      assert.equal(reviewBadDecision.status, 422, JSON.stringify(reviewBadDecision.body));

      const resolveUnknown = await rpc(base, "governance.resolve", {
        ...domain,
        orderId: reviewTarget.orderId,
        expectedRevision: 1,
        idempotencyKey: "resolve-unknown",
        resolution: {
          requestId: "req_missing",
          expectedRequestRevision: 1,
          digest: "digest",
          outcome: "approve",
          reason: "同意",
        },
      });
      assert.equal(resolveUnknown.status, 404, JSON.stringify(resolveUnknown.body));

      const policyTarget = await startOrder(domain, "policy-start");
      const staleView = await viewOf(domain, { orderId: policyTarget.orderId });
      const staleOrder = staleView.orders[0]!;
      const stalePolicy = staleView.policies[policyTarget.orderId]!;
      const policyStale = await rpc(base, "governance.policy", {
        ...domain,
        orderId: policyTarget.orderId,
        expectedRevision: staleOrder.revision,
        idempotencyKey: "policy-stale",
        expectedPolicyRevision: stalePolicy.revision + 100,
        policy,
      });
      assert.equal(policyStale.status, 409, JSON.stringify(policyStale.body));

      // 真实成功路径：用户调整根任务策略，同批推进策略与订单版本。
      const nextPolicy = { ...policy, allowedPrefabIds: ["builtin:reader", "builtin:commander"],
        allowDelegation: true };
      let policyApplied: RpcResult | undefined;
      let policyBody: Record<string, unknown> | undefined;
      for (let attempt = 0; attempt < 20; attempt++) {
        const current = await viewOf(domain, { orderId: policyTarget.orderId });
        const target = current.orders[0]!;
        const record = current.policies[policyTarget.orderId]!;
        policyBody = {
          ...domain,
          orderId: policyTarget.orderId,
          expectedRevision: target.revision,
          idempotencyKey: "policy-apply",
          expectedPolicyRevision: record.revision,
          policy: nextPolicy,
        };
        policyApplied = await rpc(base, "governance.policy", policyBody);
        if (policyApplied.status !== 409) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(policyApplied !== undefined && policyBody !== undefined);
      assert.equal(policyApplied!.status, 200, JSON.stringify(policyApplied!.body));
      assert.equal(policyApplied!.body.result.outcome, "applied");
      const appliedView = await viewOf(domain, { orderId: policyTarget.orderId });
      assert.deepEqual(appliedView.policies[policyTarget.orderId]?.allowedPrefabIds, nextPolicy.allowedPrefabIds);
      assert.equal(appliedView.orders[0]?.policyRevision, stalePolicy.revision + 1);

      // 同一幂等键重放返回原回执，不重复推进版本。
      const policyReplay = await rpc(base, "governance.policy", policyBody);
      assert.equal(policyReplay.status, 200, JSON.stringify(policyReplay.body));
      assert.deepEqual(policyReplay.body.result, policyApplied!.body.result);
      const policyAction = await rpc(base, "governance.action",
        { ...domain, idempotencyKey: "policy-apply" });
      assert.equal(policyAction.status, 200, JSON.stringify(policyAction.body));
      assert.equal(policyAction.body.result.state, "applied");
    });

    await t.test("governance_changed 走现有图事件通道", async () => {
      const events: RuntimeEvent[] = [];
      const unsubscribe = daemon!.eventHub.subscribeGraph(domain.rootGraphId, (event) => events.push(event));
      try {
        const started = await startOrder(domain, "evt-start");
        const startEvent = events.find(
          (event) => event.type === "governance_changed" && (event.data as any)?.orderId === started.orderId,
        );
        assert.ok(startEvent, "start 之后必须有 governance_changed");
        assert.equal((startEvent!.data as any).rootGraphId, domain.rootGraphId);
        assert.equal((startEvent!.data as any).branchId, domain.branchId);
        assert.equal((startEvent!.data as any).revision, 1);
        assert.ok(Number.isSafeInteger((startEvent!.data as any).seq));

        const paused = await rpc(base, "governance.control", {
          ...domain,
          orderId: started.orderId,
          expectedRevision: 1,
          idempotencyKey: "evt-pause",
          action: "pause",
          reason: "暂停",
        });
        assert.equal(paused.status, 200, JSON.stringify(paused.body));
        const pauseEvent = events.find(
          (event) => event.type === "governance_changed" &&
            (event.data as any)?.orderId === started.orderId &&
            (event.data as any)?.revision === 2,
        );
        assert.ok(pauseEvent, "control 之后必须有修订 2 的 governance_changed");
      } finally {
        unsubscribe();
      }
      const before = events.length;
      await startOrder(domain, "evt-after-unsubscribe");
      assert.equal(events.length, before, "退订后不得继续收到事件");
    });

    await t.test("W26-6.2 RPC：governance.start 可省略 deadlineMs，governance.control(setDeadline) 支持设置、幂等重放与解除", async () => {
      const noDeadlineBody = startBody(domain, "p6-no-deadline-rpc", {
        threadId: await ensureThread(domain, "p6-no-deadline-rpc"),
      });
      delete (noDeadlineBody as Record<string, unknown>).deadlineMs;
      const started = await rpc(base, "governance.start", noDeadlineBody);
      assert.equal(started.status, 200, JSON.stringify(started.body));
      const orderId = started.body.result.orderId as string;

      const view1 = await rpc(base, "governance.view", { ...domain, orderId });
      assert.equal(view1.status, 200);
      assert.equal(view1.body.result.orders[0].deadlineMs, undefined, "RPC 无 deadlineMs 开单不得回填默认期限");

      const due = Date.now() + 300_000;
      const setRes = await rpc(base, "governance.control", {
        ...domain,
        orderId,
        expectedRevision: 1,
        idempotencyKey: "rpc-set-deadline-1",
        action: "setDeadline",
        deadlineMs: due,
        resumeAfterChange: true,
        reason: "用户经 RPC 设置硬截止",
      });
      assert.equal(setRes.status, 200, JSON.stringify(setRes.body));

      // 同键同载荷幂等重放
      const replayRes = await rpc(base, "governance.control", {
        ...domain,
        orderId,
        expectedRevision: 1,
        idempotencyKey: "rpc-set-deadline-1",
        action: "setDeadline",
        deadlineMs: due,
        resumeAfterChange: true,
        reason: "用户经 RPC 设置硬截止",
      });
      assert.equal(replayRes.status, 200);
      assert.deepEqual(replayRes.body.result, setRes.body.result);

      const view2 = await rpc(base, "governance.view", { ...domain, orderId });
      assert.equal(view2.body.result.orders[0].deadlineMs, due);
      assert.equal(view2.body.result.orders[0].deadlineSource, "user");

      // 明确传 null 解除截止，并验证多余字段被拒
      const badExtra = await rpc(base, "governance.control", {
        ...domain,
        orderId,
        expectedRevision: view2.body.result.orders[0].revision,
        idempotencyKey: "rpc-clear-bad",
        action: "setDeadline",
        deadlineMs: null,
        resumeAfterChange: false,
        reason: "夹带字段",
        hold: "paused",
      });
      assert.equal(badExtra.status, 422);

      const clearRes = await rpc(base, "governance.control", {
        ...domain,
        orderId,
        expectedRevision: view2.body.result.orders[0].revision,
        idempotencyKey: "rpc-clear-ok",
        action: "setDeadline",
        deadlineMs: null,
        resumeAfterChange: false,
        reason: "用户明确解除截止",
      });
      assert.equal(clearRes.status, 200, JSON.stringify(clearRes.body));
      const view3 = await rpc(base, "governance.view", { ...domain, orderId });
      assert.equal(view3.body.result.orders[0].deadlineMs, undefined);
      assert.equal(view3.body.result.orders[0].deadlineSource, undefined);
    });
  } finally {
    if (daemon !== undefined) await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
