/** 监督域单元测试：计划 / 预检 / 干预 + 存储 + 门。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  answerPreflight,
  applyPlan,
  approvePlan,
  cancelGateRequest,
  createGateRequest,
  createIntervention,
  createPlan,
  createPreflight,
  preflightIsAnswered,
  rejectPlan,
  resolveGateRequest,
  setInterventionStatus,
  PreflightGate,
  SupervisionStore,
} from "@calcite/supervision";
import { createRpcRegistry } from "@calcite/rpc";
import { GraphStore } from "@calcite/store";
import type { Supervisor } from "@calcite/contract";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-sup-"));
}

test("计划：草稿 → 批准 → 应用；未批准应用报错", () => {
  const plan = createPlan({ title: "t", steps: ["a", { title: "b", detail: "d" }] });
  assert.equal(plan.status, "draft");
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.steps[1]!.detail, "d");

  const approved = approvePlan(plan);
  assert.equal(approved.status, "approved");
  assert.ok(approved.steps.every((s) => s.status === "approved"));

  const applied = applyPlan(approved);
  assert.equal(applied.status, "applied");

  assert.throws(() => applyPlan(plan), /未批准/);

  const rejected = rejectPlan(plan);
  assert.equal(rejected.status, "rejected");
  assert.ok(rejected.steps.every((s) => s.status === "rejected"));
});

test("预检：逐条应答，全答才 answered", () => {
  const pf = createPreflight("g", ["问题一", "问题二"]);
  assert.equal(pf.status, "pending");
  const a1 = answerPreflight(pf, "q1", "答一");
  assert.equal(a1.status, "pending", "未答完仍为 pending");
  const a2 = answerPreflight(a1, "q2", "答二");
  assert.equal(a2.status, "answered");
  assert.ok(preflightIsAnswered(a2));
});

test("干预：暂存 → 应用/丢弃", () => {
  const iv = createIntervention({ runId: "r", target: "artifact", targetId: "p", patch: "x" });
  assert.equal(iv.status, "staged");
  assert.equal(setInterventionStatus(iv, "applied").status, "applied");
  assert.equal(setInterventionStatus(iv, "discarded").status, "discarded");
});

test("存储：last-wins + 列表/查询", () => {
  const dir = tmp();
  const st = new SupervisionStore(dir);
  const p1 = createPlan({ id: "p1", title: "v1", steps: ["a"] });
  st.savePlan(p1);
  st.savePlan({ ...p1, title: "v2" });
  assert.equal(st.getPlan("p1")!.title, "v2", "同一 id 最后一条胜");
  assert.equal(st.listPlans().length, 1);

  const pf = createPreflight("g", ["q"]);
  st.savePreflight(pf);
  assert.equal(st.getPreflightByGraph("g")!.id, pf.id);

  st.saveIntervention(createIntervention({ runId: "r", target: "node", targetId: "n", patch: "x" }));
  assert.equal(st.listInterventions("r").length, 1);
  assert.equal(st.listInterventions("other").length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("预检门：只问未答的，已答跳过", async () => {
  const asked: string[] = [];
  const supervisor: Supervisor = {
    async ask(q) {
      asked.push(q.text);
      return `答：${q.text}`;
    },
  };
  const pf = createPreflight("g", ["一", "二", "三"]);
  const partial = answerPreflight(pf, "q2", "已答");
  const gate = new PreflightGate(supervisor);
  const done = await gate.run(partial);
  assert.deepEqual(asked, ["一", "三"], "已应答的不重复提问");
  assert.equal(done.status, "answered");
  rmSync(tmp(), { recursive: true, force: true });
});

test("RPC：计划/预检/干预方法面", async () => {
  const ws = tmp();
  const reg = createRpcRegistry({
    workspace: ws,
    graphStore: new GraphStore(join(ws, "graphs")),
    runs: { list: () => [], status: () => undefined, events: () => [] },
    supervisionStore: new SupervisionStore(join(ws, "supervision")),
  });

  const created = (await reg.dispatch({
    method: "plan.create",
    params: { title: "P", steps: ["a", "b"] },
  })) as any;
  assert.equal(created.ok, true);
  const planId = created.value.id;

  const approved = (await reg.dispatch({ method: "plan.approve", params: { planId } })) as any;
  assert.equal(approved.value.status, "approved");
  const applied = (await reg.dispatch({ method: "plan.apply", params: { planId } })) as any;
  assert.equal(applied.value.status, "applied");

  const pf = (await reg.dispatch({ method: "preflight.create", params: { graphId: "g", questions: ["q1"] } })) as any;
  assert.equal(pf.value.status, "pending");
  const answered = (await reg.dispatch({
    method: "preflight.answer",
    params: { preflightId: pf.value.id, questionId: "q1", answer: "a" },
  })) as any;
  assert.equal(answered.value.status, "answered");

  const iv = (await reg.dispatch({
    method: "intervention.create",
    params: { runId: "r", target: "content", targetId: "n", patch: "p" },
  })) as any;
  assert.equal(iv.value.status, "staged");
  const appliedIv = (await reg.dispatch({ method: "intervention.apply", params: { interventionId: iv.value.id } })) as any;
  assert.equal(appliedIv.value.status, "applied");

  rmSync(ws, { recursive: true, force: true });
});

// ── 人工闸门（Gate）持久化 ──

test("Gate：创建 → 落盘 → 重启重建 Store 读回 pending → 应答 → 二次应答报错", () => {
  const dir = tmp();
  const req = createGateRequest({
    id: "gate-1",
    graphId: "g1",
    runId: "run-1",
    branchId: "main",
    nodeUid: "gate-node",
    prompt: "是否放行？",
    currentPayload: "payload",
    options: ["pass", "fail"],
    allowEditPayload: true,
    now: 100,
  });
  assert.equal(req.status, "pending");

  const store = new SupervisionStore(dir);
  store.saveGate(req);
  assert.equal(store.getGate("gate-1")!.status, "pending");
  assert.equal(store.listGates({ runId: "run-1", status: "pending" }).length, 1);

  // 模拟进程重启：重新 new Store，仍可读回所有 pending 闸门。
  const reopened = new SupervisionStore(dir);
  const pending = reopened.listGates({ status: "pending" });
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.id, "gate-1");
  assert.equal(pending[0]!.runId, "run-1");
  assert.equal(pending[0]!.nodeUid, "gate-node");

  const answered = resolveGateRequest(pending[0]!, {
    action: "route",
    route: "pass",
    decidedAt: 200,
  });
  assert.equal(answered.status, "answered");
  assert.equal(answered.decision?.action, "route");
  reopened.saveGate(answered);

  const reread = new SupervisionStore(dir);
  assert.equal(reread.getGate("gate-1")!.status, "answered");
  assert.equal(reread.listGates({ status: "pending" }).length, 0);
  assert.throws(
    () => resolveGateRequest(reread.getGate("gate-1")!, { action: "approve", decidedAt: 300 }),
    /重复应答/,
  );
  rmSync(dir, { recursive: true, force: true });
});

test("Gate：approve / edit_and_approve / 非法 route 校验", () => {
  const base = createGateRequest({
    id: "g-approve",
    graphId: "g",
    runId: "r",
    branchId: "main",
    nodeUid: "n",
    prompt: "p",
    currentPayload: "cp",
    options: ["a", "b"],
    allowEditPayload: true,
    now: 1,
  });
  const approved = resolveGateRequest(base, { action: "approve", decidedAt: 2 });
  assert.equal(approved.status, "answered");
  assert.equal(approved.decision?.action, "approve");

  const edited = resolveGateRequest(base, {
    action: "edit_and_approve",
    editedPayload: "new",
    decidedAt: 3,
  });
  assert.equal(edited.decision?.editedPayload, "new");

  assert.throws(
    () => resolveGateRequest(base, { action: "route", route: "c", decidedAt: 4 }),
    /非法路由/,
  );
  assert.throws(() => resolveGateRequest(base, { action: "route", decidedAt: 4 }), /必须提供 route/);

  const noEdit = { ...base, allowEditPayload: false };
  assert.throws(
    () => resolveGateRequest(noEdit, { action: "edit_and_approve", editedPayload: "x", decidedAt: 5 }),
    /未允许编辑/,
  );
});

test("Gate：取消 → cancelled；已终结不可取消", () => {
  const dir = tmp();
  const req = createGateRequest({
    id: "g-cancel",
    graphId: "g",
    runId: "r",
    branchId: "main",
    nodeUid: "n",
    prompt: "p",
    currentPayload: "cp",
    now: 1,
  });
  const store = new SupervisionStore(dir);
  store.saveGate(req);
  const cancelled = cancelGateRequest(req, "用户取消", 10);
  assert.equal(cancelled.status, "cancelled");
  store.saveGate(cancelled);
  assert.equal(new SupervisionStore(dir).getGate("g-cancel")!.status, "cancelled");
  assert.throws(() => cancelGateRequest(cancelled, "再次", 11), /不能取消/);
  rmSync(dir, { recursive: true, force: true });
});
