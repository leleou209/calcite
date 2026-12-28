import { test } from "node:test";
import assert from "node:assert/strict";
import type { Governance as G } from "@calcite/contract";
import { emptyLedger, applyBudget, ModelCallLedger, modelCallUpperBoundMicros } from "../../apps/daemon/src/governance/budget.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Scheduler, childWaitState } from "../../apps/daemon/src/governance/scheduler.ts";
import { batch, openStore, type Projection, type Store } from "../../apps/daemon/src/governance/store.ts";
import { edit } from "../../apps/daemon/src/governance/order.ts";
import { planRunStepReservation } from "../../apps/daemon/src/governance/run-budget.ts";

const grant: G.BudgetOp = { kind: "grant", accountId: "A", entryId: "g", reservationId: "init", micros: 1000, approvalId: "user" };
function reserve(id: string, micros: number, accountId = "A", forOrderId = accountId): G.BudgetOp {
  return { kind: "reserve", accountId, entryId: id, reservationId: id, micros, forOrderId, stepId: id };
}
function close(id: string, micros: number, kind: "settle" | "release" = "settle", accountId = "A"): G.BudgetOp {
  return { kind, accountId, entryId: id + kind, reservationId: id, micros, sourceActionId: id };
}
const base = applyBudget(emptyLedger(), [grant, reserve("local", 200), close("local", 200), reserve("other", 100)]);

test("round robin, per-session exclusion, expiry, fencing after reboot and deadline wakeup", async t => {
  const dir = mkdtempSync(join(tmpdir(),"calcite-scheduler-"));
  const domain = { rootGraphId:"g", branchId:"main" };
  let now = 10;
  let scheduler = new Scheduler(50);
  const open = () => openStore(dir,domain,actor=>{
    if (actor.kind==="turn") scheduler.assertLive(actor.ctx,now);
  });
  let store = await open();
  t.after(()=>{ store.close(); rmSync(dir,{recursive:true,force:true}); });
  const system: G.CommitActor = {kind:"system",causeId:"fixture"};
  for (const id of ["1","2","3"]) {
    const write:G.OrderWrite = { expectedRevision:null, goals:[], steps:[], order:{
      id, attempt:1, revision:1, status:"running", policyRevision:1, mode:"bounded", deadlineMs:1000,
      issuer:{...domain,kind:"assistant",threadId:"t"},
      assignee:{...domain,kind:"commander",chamberPath:[],nodeUid:id==="3"?"2":id,incarnation:"i"},
      limits:{costMicros:0,maxNodes:0,maxAttempts:1,maxIdleTurns:2,parallelism:1,maxDepth:1},
      objective:"check",criteria:[{id:"q",text:"proof"}],
    }};
    store.commit(system,batch(domain,id,id,write));
  }
  const [first] = scheduler.claimReady(store,now,1);
  assert.equal(first.ctx.orderId,"1");
  scheduler.release(first.ctx);
  const claims = scheduler.claimReady(store,now,3);
  assert.deepEqual(claims.map(c=>c.ctx.orderId),["2","1"]);
  assert.throws(()=>scheduler.assertLive(first.ctx,now));
  scheduler.renew(claims[0].ctx,40);
  now = 61;
  const [renewed] = scheduler.claimReady(store,now,3);
  assert.equal(renewed.ctx.orderId,"1");
  const waiting = edit(store.snapshot().orders.get("1")!);
  waiting.order.hold = "waiting";
  waiting.wait = {stepIds:[],untilMs:100};
  const change = batch(domain,"wait","wait",waiting);
  assert.throws(()=>store.commit({kind:"turn",ctx:claims[1].ctx},change), /租约/);
  store.commit({kind:"turn",ctx:renewed.ctx},change);
  scheduler.release(renewed.ctx);
  assert.equal(scheduler.claimReady(store,now,3).length,0);
  store.close();
  scheduler = new Scheduler(50);
  store = await open();
  now = 100;
  const deadline = scheduler.claimReady(store,now,1)[0];
  assert.deepEqual(deadline.triggers,[{kind:"deadline",dueMs:100}]);
  assert.ok(deadline.ctx.lease>renewed.ctx.lease);
  assert.throws(()=>scheduler.assertLive(renewed.ctx,now));
});

test("delegation charges each level once and returns only unspent funds", () => {
  assert.equal(base.accounts.get("A")?.available, 700);
  const c = reserve("p3", 300, "A", "C");
  const delegated = applyBudget(base, [c, c]);
  assert.equal(delegated.accounts.get("A")?.available, 400);
  assert.equal(delegated.accounts.get("C")?.available, 300);
  assert.throws(() => applyBudget(delegated, [reserve("rival",500)]), /余额不足/);
  assert.throws(() => applyBudget(delegated, [close("p3", 180)]), /实际支出/);
  const running = applyBudget(delegated, [reserve("work",180,"C")]);
  assert.throws(() => applyBudget(running, [close("p3",120,"release")]), /在途/);
  const finish = [close("work",180,"settle","C"), close("p3",180), close("p3",120,"release")];
  const result = applyBudget(running, finish);
  assert.deepEqual(result.accounts.get("A"), { orderId: "A", authorized: 1000, spent: 380, reserved: 100, available: 520 });
  assert.equal(result.accounts.get("C")?.available, 0);
  assert.deepEqual(applyBudget(result, finish), result);
  assert.throws(() => applyBudget(result, [{ ...close("p3",1), entryId:"again" }]));
});

test("competing reservations, conflicting keys and malformed money leave the input unchanged", () => {
  const first = applyBudget(base, [reserve("one",500)]);
  assert.throws(() => applyBudget(first, [reserve("two",500)]));
  assert.equal(first.accounts.get("A")?.available, 200);
  assert.throws(() => applyBudget(base,[reserve("one",500),reserve("two",500)]));
  assert.equal(base.accounts.get("A")?.available, 700);
  assert.throws(() => applyBudget(first,[reserve("one",10)]), /冲突/);
  assert.throws(() => applyBudget(base,[{ ...grant, entryId:"new" }]), /批准/);
  for (const amount of [-1, 1.1, Infinity, NaN, Number.MAX_SAFE_INTEGER+1]) {
    assert.throws(() => applyBudget(base,[reserve("r",amount)]));
  }
});

test("model call budget reserves before calls, settles once and survives restarts", async t => {
  const dir = mkdtempSync(join(tmpdir(),"calcite-model-budget-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const rates = { input: 1, output: 0 }; // 1 微美元 / token（便于手算）
  const quote = (callId: string) => ({
    callId, accountId: "A", kind: "commander" as const, governanceAvailableMicros: 100,
    inputTokens: 70, maxOutputTokens: 0, rates, now: 1,
  });
  let ledger = ModelCallLedger.open(dir);
  const first = ledger.reserve(quote("call-1"));
  assert.equal(first.ok, true);
  assert.equal(first.ok && first.micros, 70);
  const second = ledger.reserve(quote("call-2"));
  assert.deepEqual(second, { ok: false, reason: "模型预算不足：需要 70 微美元，任务可用 30 微美元" });
  assert.equal(ledger.availableMicros("A", 100), 30);

  const settled = ledger.settle("call-1", 40, { inputTokens: 40, outputTokens: 0 });
  assert.equal(settled.changed, true);
  assert.equal(ledger.availableMicros("A", 100), 60);
  assert.equal(ledger.settle("call-1", 40).changed, false);
  assert.equal(ledger.availableMicros("A", 100), 60);

  // 两次重启：余额与已结算金额不变。
  ledger = ModelCallLedger.open(dir);
  assert.equal(ledger.availableMicros("A", 100), 60);
  ledger = ModelCallLedger.open(dir);
  assert.equal(ledger.availableMicros("A", 100), 60);
  assert.equal(ledger.record("call-1")?.settledMicros, 40);
  assert.equal(ledger.reserve(quote("call-3")).ok, false);

  // 同一 callId 异内容必须拒绝，避免重试复用旧代号。
  assert.equal(ledger.reserve({ ...quote("call-1"), inputTokens: 71 }).ok, false);
});

test("model call reservation survives a crash, a late receipt settles once and session transfer is idempotent", async t => {
  const dir = mkdtempSync(join(tmpdir(),"calcite-model-crash-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const rates = { input: 1, output: 0 };
  const reserve = (callId: string, micros: number) => ({
    callId, accountId: "root", kind: "assistant-governance" as const, governanceAvailableMicros: 100,
    inputTokens: micros, maxOutputTokens: 0, rates, now: 1,
  });
  let ledger = ModelCallLedger.open(dir);
  assert.equal(ledger.reserve(reserve("crash-1", 70)).ok, true);
  // 模拟进程崩溃：不结算直接重开，预留仍在，不能自动清零。
  ledger = ModelCallLedger.open(dir);
  assert.equal(ledger.record("crash-1")?.state, "reserved");
  assert.equal(ledger.availableMicros("root", 100), 30);

  // 回执迟到：按持久化 callId 结算一次，重复回执不再改余额。
  assert.equal(ledger.settle("crash-1", 40).changed, true);
  assert.equal(ledger.availableMicros("root", 100), 60);
  assert.equal(ledger.settle("crash-1", 55).changed, false);
  assert.equal(ledger.availableMicros("root", 100), 60);

  // 会话额度转入订单只记一次。
  assert.equal(ledger.transferSession("transfer/order-1", "session/t", "order-1", 40, 2), true);
  assert.equal(ledger.transferSession("transfer/order-1", "session/t", "order-1", 40, 3), false);
  assert.equal(Object.keys(ledger.transfers()).length, 1);
});

test("model call upper bound rejects malformed money and uses integer micros", () => {
  assert.equal(modelCallUpperBoundMicros({ inputTokens: 100, maxOutputTokens: 20, rates: { input: 1, output: 2 } }), 140);
  assert.throws(() => modelCallUpperBoundMicros({ inputTokens: -1, maxOutputTokens: 1, rates: { input: 1, output: 1 } }));
  assert.throws(() => modelCallUpperBoundMicros({ inputTokens: 1, maxOutputTokens: 1, rates: { input: -1, output: 1 } }));
  assert.throws(() => modelCallUpperBoundMicros({ inputTokens: 1, maxOutputTokens: 1, rates: { input: Number.NaN, output: 1 } }));
});

test("model ledger：reserved 与 unknown 互斥，溢出只记录不二次扣费", async t => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-ledger-states-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = ModelCallLedger.open(dir);
  const quote = (callId: string) => ({
    callId, accountId: "A", kind: "commander" as const, governanceAvailableMicros: 1_000,
    inputTokens: 100, maxOutputTokens: 0, rates: { input: 1, output: 0 }, now: 1,
  });
  assert.equal(ledger.reserve(quote("unknown-1")).ok, true);
  assert.equal(ledger.markUnknown("unknown-1", "取消"), true);
  assert.equal(ledger.reservedMicros("A"), 0);
  assert.equal(ledger.unknownMicros("A"), 100);
  assert.equal(ledger.availableMicros("A", 1_000), 900);

  assert.equal(ledger.reserve(quote("overrun-1")).ok, true);
  ledger.settle("overrun-1", 150, { inputTokens: 150 });
  assert.equal(ledger.directSpentMicros("A"), 150, "实际支出按 actualMicros 计一次");
  assert.equal(ledger.overrunMicros("A"), 50, "超出预留只记录为溢出");
  assert.equal(ledger.availableMicros("A", 1_000), 1_000 - 150 - 100, "溢出不得二次扣费");
});

test("runStep 预留有界并给指挥官模型调用留下余量", () => {
  const big = planRunStepReservation(1_000_000);
  assert.equal(big.commanderReserveMicros, 200_000);
  assert.equal(big.reserveMicros, 400_000, "超过配置上限时只预留上限");
  assert.ok(big.availableMicros - big.reserveMicros >= big.commanderReserveMicros,
    "预留后剩余可用额不得低于指挥官保留额");

  const small = planRunStepReservation(2_000);
  assert.equal(small.commanderReserveMicros, 400);
  assert.equal(small.reviewReserveMicros, 200);
  assert.equal(small.reserveMicros, 1_400);
  assert.ok(small.reserveMicros <= 2_000);
  assert.ok(2_000 - small.reserveMicros >= Math.ceil(2_000 * 0.2) + small.reviewReserveMicros);

  const tiny = planRunStepReservation(1);
  assert.equal(tiny.reserveMicros, 0, "可用额连比例保留都不够时必须拒绝启动而不是预留为负");
  assert.throws(() => planRunStepReservation(-1));
});

test("runStep 预算回归：负余额拒绝、并发预留不越界、结算释放不残留", async t => {
  // A9 实测子单合并可用额为负：负余额绝不能进入预留。
  assert.throws(() => planRunStepReservation(-12_636), /非负/);
  assert.throws(() => planRunStepReservation(-1));

  // 统一可用额必须同时扣除模型账本的已消费/已预留，而不只看订单账本。
  const dir = mkdtempSync(join(tmpdir(), "calcite-run-reserve-regression-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modelCalls = ModelCallLedger.open(dir);
  assert.equal(modelCalls.reserve({
    callId: "model/commander/1", accountId: "A", kind: "commander",
    governanceAvailableMicros: 1_000_000, inputTokens: 12_636, maxOutputTokens: 0,
    rates: { input: 1, output: 0 }, now: 1,
  }).ok, true);
  const unified = modelCalls.availableMicros("A", 1_000_000);
  assert.equal(unified, 987_364, "统一可用额必须扣除模型已预留/已消费");
  const unifiedPlan = planRunStepReservation(unified);
  assert.equal(unifiedPlan.availableMicros, unified);
  assert.ok(unified - unifiedPlan.reserveMicros >= Math.ceil(unified * 0.2));

  // 并发预留：第二个 runStep 必须看到第一个预留后的可用额，两者都不能越界。
  const available = 1_000_000;
  const first = planRunStepReservation(available);
  const bigGrant: G.BudgetOp = {
    kind: "grant", accountId: "A", entryId: "g-big", reservationId: "init-big", micros: available,
    approvalId: "user-big",
  };
  let ledger = applyBudget(emptyLedger(), [bigGrant]);
  ledger = applyBudget(ledger, [reserve("r1", first.reserveMicros)]);
  const second = planRunStepReservation(ledger.accounts.get("A")!.available);
  ledger = applyBudget(ledger, [reserve("r2", second.reserveMicros)]);
  assert.equal(ledger.accounts.get("A")!.available, available - first.reserveMicros - second.reserveMicros);
  assert.ok(ledger.accounts.get("A")!.available >= 0, "并发预留后 available 不得为负");
  assert.ok(ledger.accounts.get("A")!.available >= Math.ceil(available * 0.2),
    "两个 runStep 之后仍须留下指挥官模型调用余量");

  // 资金释放：按实际支出结算，未用预留全额释放，预留不残留。
  const settled = applyBudget(ledger, [
    close("r1", 12_000),
    close("r1", first.reserveMicros - 12_000, "release"),
    close("r2", 8_000),
    close("r2", second.reserveMicros - 8_000, "release"),
  ]);
  assert.equal(settled.accounts.get("A")!.reserved, 0);
  assert.equal(settled.accounts.get("A")!.spent, 20_000);
  assert.equal(settled.accounts.get("A")!.available, available - 20_000);
});

test("等子单期间不 continue 唤醒；每个新子报告消息只唤醒一次，截止时间兜底", () => {
  const domain = { rootGraphId: "child-wait", branchId: "main" };
  const assistant: G.Endpoint = { ...domain, kind: "assistant", threadId: "t" };
  const commander = (uid: string): G.Endpoint => ({
    ...domain, kind: "commander", chamberPath: [], nodeUid: uid, incarnation: "i-" + uid,
  });
  const limits: G.Limits = {
    costMicros: 1000, maxNodes: 8, maxDepth: 3, parallelism: 2, maxAttempts: 2, maxIdleTurns: 4,
  };
  const criteria = [{ id: "proof", text: "evidence" }];
  const rootId = "root";
  const base = {
    attempt: 1, revision: 1, status: "running" as const, policyRevision: 1, mode: "bounded" as const,
    deadlineMs: 1000, issuer: assistant, limits, objective: "wait", criteria,
  };
  const root: G.OrderWrite = {
    expectedRevision: null,
    order: { ...base, id: rootId, assignee: assistant },
    goals: [],
    steps: [
      { id: "S1", goalId: "g", needs: [], expected: "e", assignee: commander("A"),
        status: "running", execution: { kind: "child", orderId: "c1" } },
      { id: "S2", goalId: "g", needs: [], expected: "e", assignee: commander("B"),
        status: "running", execution: { kind: "child", orderId: "c2" } },
    ],
  };
  const child = (id: string, uid: string, stepId: string): G.OrderWrite => ({
    expectedRevision: null,
    order: { ...base, id, assignee: commander(uid), issuer: assistant, parent: { orderId: rootId, stepId } },
    goals: [], steps: [],
  });
  const messages = new Map<string, G.Mail>();
  const consumed = new Set<string>();
  const projection = {
    orders: new Map<string, G.OrderWrite>([[rootId, root], ["c1", child("c1", "A", "S1")], ["c2", child("c2", "B", "S2")]]),
    messages, consumed, requests: new Map(),
  } as unknown as Projection;
  let leases = 0;
  const store = {
    snapshot: () => projection,
    claim: () => ++leases,
  } as unknown as Store;
  const scheduler = new Scheduler(50);
  // 待决申请寻址到本单时，宿主必须保持可唤醒而不是静默蛰伏。
  const waitState = childWaitState(projection, rootId);
  assert.equal(waitState.waiting, true);
  assert.equal(waitState.pendingDecision, false);
  (projection.requests as Map<string, G.RequestRecord>).set("req", {
    id: "req", orderId: "c1", attempt: 1, revision: 1, state: "pending",
    requester: commander("A"), recipient: assistant, digest: "d",
    input: { kind: "support", reason: "r", question: "q" },
  });
  assert.equal(childWaitState(projection, rootId).pendingDecision, true);
  (projection.requests as Map<string, G.RequestRecord>).clear();
  const claimRoot = (now = 10): G.Claim[] => {
    const claims = scheduler.claimReady(store, now, 10);
    const roots = claims.filter((claim) => claim.ctx.orderId === rootId);
    for (const claim of claims) scheduler.release(claim.ctx);
    return roots;
  };
  const message = (id: string, orderId: string): G.Mail => ({
    id, from: commander("A"), to: assistant, orderId, attempt: 1, idempotencyKey: id,
    payload: { id: "report", orderId, attempt: 1, seq: 1, basedOnRevision: 1, final: false,
      summary: "progress", proofs: [] } as unknown as G.Report,
  });

  // 全部运行中步骤都是子单：没有消息时不得产生 continue 领取。
  assert.equal(claimRoot().length, 0, "等子单期间根助手领取次数必须为 0");

  // 子报告消息到达：恰好唤醒一次。
  messages.set("m1", message("m1", "c1"));
  const first = claimRoot();
  assert.equal(first.length, 1);
  assert.deepEqual(first[0]!.triggers, [{ kind: "message", envelopeId: "m1" }]);

  // 宿主等待事务消费消息并原地等待：同一消息不再重复唤醒。
  root.order.hold = "waiting";
  root.order.revision++;
  root.wait = { stepIds: ["S1", "S2"], untilMs: 1000 };
  consumed.add("m1");
  assert.equal(claimRoot().length, 0, "已消费消息不得重复唤醒");

  // 新消息再唤醒一次。
  messages.set("m2", message("m2", "c2"));
  const second = claimRoot();
  assert.equal(second.length, 1);
  assert.deepEqual(second[0]!.triggers, [{ kind: "message", envelopeId: "m2" }]);
  consumed.add("m2");

  // 有步骤进入 review、但仍有其它 run 在跑：负责人必须被唤醒去验收，
  // 不能等到所有 run 结束才 review。
  root.order.hold = "waiting";
  root.order.revision++;
  root.wait = { stepIds: ["S1", "S2"], untilMs: 1000 };
  root.steps.push({
    id: "S3", goalId: "g", needs: [], expected: "e", assignee: commander("A"),
    status: "review", execution: { kind: "run", runId: "run-review", actionId: "run-review" },
  });
  delete root.order.hold;
  delete root.wait;
  root.order.revision++;
  const reviewWake = claimRoot(500);
  assert.equal(reviewWake.length, 1);
  assert.deepEqual(reviewWake[0]!.triggers, [{ kind: "continue", revision: root.order.revision }]);

  // 没有新消息时，只有订单截止时间能兜底唤醒。
  root.order.hold = "waiting";
  root.order.revision++;
  root.wait = { stepIds: ["S1", "S2"], untilMs: 1000 };
  assert.equal(claimRoot(500).length, 0);
  const expired = claimRoot(1000);
  assert.equal(expired.length, 1);
  assert.deepEqual(expired[0]!.triggers, [{ kind: "deadline", dueMs: 1000 }]);
});
