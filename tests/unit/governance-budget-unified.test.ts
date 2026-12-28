import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Governance as G } from "@calcite/contract";
import { ModelCallLedger, applyBudget, emptyLedger } from "../../apps/daemon/src/governance/budget.ts";
import { batch, type Projection } from "../../apps/daemon/src/governance/store.ts";
import { accountChildModelSpend, settleChild } from "../../apps/daemon/src/governance/commander-port.ts";
import { unifiedAccount } from "../../apps/daemon/src/governance/accounting.ts";
import { planDelegationReservation, planRunStepReservation } from "../../apps/daemon/src/governance/run-budget.ts";

const domain = { rootGraphId: "budget", branchId: "main" };

function ledgerWithDelegation(): ReturnType<typeof applyBudget> {
  return applyBudget(emptyLedger(), [
    { kind: "grant", accountId: "P", entryId: "p-grant", reservationId: "p-init", micros: 100_000,
      approvalId: "user-p" },
    { kind: "reserve", accountId: "P", entryId: "p-deleg", reservationId: "deleg",
      forOrderId: "C", stepId: "s1", micros: 100_000 },
    { kind: "reserve", accountId: "C", entryId: "c-run", reservationId: "run",
      forOrderId: "C", stepId: "s1", micros: 20_000 },
    { kind: "settle", accountId: "C", entryId: "c-run/settle", reservationId: "run",
      micros: 20_000, sourceActionId: "run" },
  ]);
}

const dummyWrite: G.OrderWrite = {
  expectedRevision: null,
  order: {
    id: "P", attempt: 1, revision: 1, status: "running", mode: "bounded", policyRevision: 1,
    deadlineMs: 1_000, objective: "budget", criteria: [{ id: "proof", text: "proof" }],
    issuer: { ...domain, kind: "assistant", threadId: "t" },
    assignee: { ...domain, kind: "assistant", threadId: "t" },
    limits: { costMicros: 100_000, maxNodes: 8, maxDepth: 3, parallelism: 2, maxAttempts: 2, maxIdleTurns: 4 },
  },
  goals: [], steps: [],
};

test("子单验收把 order spend + 模型直接消费与父预留原子结转，且模型费不被二次扣减", () => {
  const state = { ledger: ledgerWithDelegation() } as unknown as Projection;
  const change = batch(domain, "settle-child", "settle-child", dummyWrite);
  accountChildModelSpend(state, change, "C", 10_000);
  settleChild(state, change, "C", { directSpent: 10_000, reserved: 0, unknown: 0 });
  const after = applyBudget(state.ledger, change.ledger);

  assert.deepEqual(after.accounts.get("C"), {
    orderId: "C", authorized: 30_000, spent: 30_000, reserved: 0, available: 0,
  }, "子单 spent = 订单 20k + 模型 10k，未用委派额度退回后 authorized 收紧到实际支出");
  assert.deepEqual(after.accounts.get("P"), {
    orderId: "P", authorized: 100_000, spent: 30_000, reserved: 0, available: 70_000,
  }, "父预留按 order spend + model direct spend = 30k 结算，未用额度全额释放");
  assert.equal(after.forwarded.get("C"), 30_000);
  assert.equal(after.modelFolded?.get("C"), 10_000,
    "折入子单订单账本的模型消费必须登记，供统一可用额去重");
  // 宿主 modelAccount 会把 folded 从模型消费中扣除；这里按同一口径验证不发生二次扣减。
  const folded = after.modelFolded?.get("C") ?? 0;
  const unified = unifiedAccount(after.accounts.get("C"), {
    reserved: 0, unknown: 0, spent: 10_000 - folded, directSpent: 10_000 - folded,
    transferred: 0, overrun: 0,
  });
  assert.equal(unified.available, 0, "子单可用额 = 订单可用 0 − 未折入模型消费 0");
  assert.equal(unified.debtMicros, 0, "验收后不得产生债务");
  assert.equal(unified.authorized,
    unified.orderSpent + unified.orderReserved + unified.modelSpent +
    unified.modelReserved + unified.modelUnknown + unified.available,
    "父/子账本恒等式必须成立");
  for (const account of ["P", "C"]) {
    const balance = after.accounts.get(account)!;
    assert.equal(balance.authorized, balance.spent + balance.reserved + balance.available,
      `${account} 结算后必须保持账本恒等式`);
  }
});

test("迟到模型回执改归属父单且只结算一次，已验收子单不产生债务", () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-late-model-"));
  try {
    const ledger = ModelCallLedger.open(dir);
    const reserved = ledger.reserve({
      callId: "late-call", accountId: "C", kind: "commander",
      governanceAvailableMicros: 100_000, inputTokens: 1_000, maxOutputTokens: 1_000,
      rates: { input: 0.15, output: 0.6 }, now: 1,
    });
    assert.equal(reserved.ok, true);
    // 子单验收结算后才收到的调用用量：先幂等改归属父单，再结算。
    assert.equal(ledger.reassign("late-call", "P"), true);
    assert.equal(ledger.reassign("late-call", "P"), false, "重复改归属必须幂等");
    assert.equal(ledger.settle("late-call", 500).changed, true);
    assert.equal(ledger.settle("late-call", 500).changed, false, "迟到回执只能结算一次");
    assert.equal(ledger.directSpentMicros("C"), 0, "已验收子单不得再记入迟到模型消费");
    assert.equal(ledger.directSpentMicros("P"), 500, "迟到消费归属父单");
    const unified = unifiedAccount(
      { orderId: "C", authorized: 1_000, spent: 0, reserved: 0, available: 1_000 },
      { reserved: 0, unknown: 0, spent: ledger.spentMicros("C"),
        directSpent: ledger.directSpentMicros("C"), transferred: 0, overrun: 0 },
    );
    assert.equal(unified.debtMicros, 0, "迟到回执不得把已验收子单打成负余额");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("子单模型未结算或实际支出超预留时拒绝验收且给出可改正原因", () => {
  const state = { ledger: ledgerWithDelegation() } as unknown as Projection;

  const reservedChange = batch(domain, "settle-reserved", "settle-reserved", dummyWrite);
  assert.throws(() => settleChild(state, reservedChange, "C", {
    directSpent: 10_000, reserved: 5_000, unknown: 0,
  }), /未结算的模型调用.*预留 5000/);

  const unknownChange = batch(domain, "settle-unknown", "settle-unknown", dummyWrite);
  assert.throws(() => settleChild(state, unknownChange, "C", {
    directSpent: 10_000, reserved: 0, unknown: 3_000,
  }), /未核实 3000/);

  // 订单 20k + 模型 90k = 110k，超过父任务 100k 预留。
  const overrunChange = batch(domain, "settle-overrun", "settle-overrun", dummyWrite);
  assert.throws(() => settleChild(state, overrunChange, "C", {
    directSpent: 90_000, reserved: 0, unknown: 0,
  }), /实际支出 110000 .*超过父任务剩余预留 100000.*超出 10000.*需上级追加/);
});

test("统一可用额覆盖负余额/债务且不钳零，委派与 runStep 都扣指挥官+验收保留", () => {
  const model = { reserved: 2_000, unknown: 1_000, spent: 10_000, directSpent: 8_000, transferred: 2_000, overrun: 0 };
  const unified = unifiedAccount(
    { orderId: "O", authorized: 20_000, spent: 5_000, reserved: 4_000, available: 11_000 },
    model,
  );
  assert.equal(unified.available, 11_000 - 10_000 - 2_000 - 1_000);
  assert.equal(unified.available, -2_000, "负可用额必须原样保留");
  assert.equal(unified.debtMicros, 2_000);
  assert.equal(unified.unreconciledReservedMicros, 3_000);
  assert.equal(unified.authorized,
    unified.orderSpent + unified.orderReserved + unified.modelSpent +
    unified.modelReserved + unified.modelUnknown + unified.available,
    "统一口径必须满足账本恒等式");

  // A9 复核示例：父单授权 1,000,000，模型已花 10,000，不能直接委派 990,000。
  const tooMuch = planDelegationReservation(990_000, 990_000);
  assert.equal(tooMuch.ok, false);
  assert.match(tooMuch.reason, /指挥官保留 198000/);
  assert.match(tooMuch.reason, /验收保留 30000/);
  assert.ok(planDelegationReservation(990_000, 760_000).ok);
  assert.equal(planDelegationReservation(990_000, 760_000).spendableMicros, 762_000);

  const run = planRunStepReservation(990_000);
  assert.ok(run.reserveMicros > 0);
  assert.equal(run.reserveMicros, 400_000);
  assert.ok(990_000 - run.reserveMicros >= run.commanderReserveMicros + run.reviewReserveMicros);
});

test("transferSession 只作为 spent 明细计一次，directSpent 不包含转入", () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-transfer-test-"));
  try {
    const ledger = ModelCallLedger.open(dir);
    assert.equal(ledger.transferSession("t1", "session/x", "order-x", 400, 1), true);
    assert.equal(ledger.transferSession("t1", "session/x", "order-x", 400, 2), false);
    const summary = ledger.accountSummary("order-x", 1_000);
    assert.equal(summary.transferred, 400);
    assert.equal(summary.directSpent, 0);
    assert.equal(summary.spent, 400);
    assert.equal(summary.available, 600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Cycle 2 ModelCallLedger.open 拒绝数组形 calls/transfers 与非法 transfer 条目", () => {
  const cases: unknown[] = [
    { version: 1, calls: [], transfers: {} },
    { version: 1, calls: {}, transfers: [] },
    { version: 1, calls: {}, transfers: { t1: null } },
    { version: 1, calls: {}, transfers: { t1: { entryId: "wrong", from: "a", to: "b", micros: 10, at: 1 } } },
    { version: 1, calls: {}, transfers: { t1: { entryId: "t1", from: "", to: "b", micros: 10, at: 1 } } },
    { version: 1, calls: {}, transfers: { t1: { entryId: "t1", from: "a", to: "b", micros: -5, at: 1 } } },
    { version: 1, calls: {}, transfers: { t1: { entryId: "t1", from: "a", to: "b", micros: 10, at: "bad" } } },
  ];
  for (const bad of cases) {
    const dir = mkdtempSync(join(tmpdir(), "calcite-budget-bad-"));
    try {
      const govDir = join(dir, ".calcite", "governance");
      mkdirSync(govDir, { recursive: true });
      writeFileSync(join(govDir, "model-calls.json"), JSON.stringify(bad), "utf8");
      assert.throws(() => ModelCallLedger.open(dir), /模型调用账本|安全整数/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
