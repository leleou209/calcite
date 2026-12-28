import { test } from "node:test";
import assert from "node:assert/strict";
import type { Governance as G } from "@calcite/contract";
import { applyBudget, emptyLedger } from "../../apps/daemon/src/governance/budget.ts";
import {
  DEFAULT_MANAGED_RUN_BUDGET,
  estimateRunCostUpperBoundMicros,
  planRunStepReservation,
  resolveGovernanceTurnBudgetMs,
  resolveManagedRunBudget,
  runCostP95Micros,
} from "../../apps/daemon/src/governance/run-budget.ts";
import { DEFAULT_ORDER_LIMITS, normalizeLimits } from "../../apps/daemon/src/governance/order.ts";

function reserve(id: string, micros: number): G.BudgetOp {
  return { kind: "reserve", accountId: "A", entryId: id, reservationId: id, micros, forOrderId: "A", stepId: id };
}

test("p95 历史成本取最近秩并过滤非法样本，上界 = p95 × factor", () => {
  assert.equal(runCostP95Micros([]), undefined);
  assert.equal(runCostP95Micros([0, -1, Number.NaN]), undefined, "非正/非法成本不构成历史");
  assert.equal(runCostP95Micros([100_000]), 100_000);
  assert.equal(runCostP95Micros([400_000, 100_000, 0, 300_000, 200_000]), 400_000,
    "最近秩 p95 取排序后第 ceil(0.95n) 个");

  assert.equal(estimateRunCostUpperBoundMicros([]), undefined);
  assert.equal(estimateRunCostUpperBoundMicros([100_000, 200_000, 300_000, 400_000]), 600_000,
    "默认 1.5 倍上界");
  assert.equal(estimateRunCostUpperBoundMicros([100_000, 200_000, 300_000, 400_000], 2), 800_000,
    "倍数可注入");
});

test("并发 3 的 runStep 预留按 parallelism 公平分槽，不再先到先得", () => {
  const authorized = 900_000;
  let ledger = applyBudget(emptyLedger(), [{
    kind: "grant", accountId: "A", entryId: "g", reservationId: "init", micros: authorized, approvalId: "user",
  }]);
  const reserves: number[] = [];
  // 模拟三次并行 runStep：预算池始终是“当前可用 + 同订单在飞 run 预留”。
  for (let index = 0; index < 3; index++) {
    const available = ledger.accounts.get("A")!.available;
    const inFlight = ledger.accounts.get("A")!.reserved;
    const plan = planRunStepReservation(available, {
      ...DEFAULT_MANAGED_RUN_BUDGET,
      minRunMicros: 50_000,
    }, {
      activeSlots: 3,
      poolMicros: available + inFlight,
      runCostHistoryMicros: [],
    });
    assert.equal(plan.activeSlots, 3);
    assert.ok(plan.reserveMicros > 0, `第 ${index + 1} 个槽位必须能启动`);
    reserves.push(plan.reserveMicros);
    ledger = applyBudget(ledger, [reserve(`r${index}`, plan.reserveMicros)]);
  }
  // 900k 池：指挥官 180k + 验收 30k，可分配 690k；三槽各 230k。
  assert.deepEqual(reserves, [230_000, 230_000, 230_000], "三个并行槽位预留必须同额");
  assert.equal(ledger.accounts.get("A")!.reserved, 690_000);
  assert.equal(ledger.accounts.get("A")!.available, 210_000);
  assert.ok(ledger.accounts.get("A")!.available >= 180_000 + 30_000,
    "分槽后仍须留下指挥官与验收余量");
});

test("历史 p95×1.5 是上界，minRunMicros 是下限", () => {
  // p95=20k×1.5=30k，低于 minRun 50k：抬到 50k，而不是只预留 30k 的碎片。
  const floored = planRunStepReservation(900_000, {
    ...DEFAULT_MANAGED_RUN_BUDGET,
    minRunMicros: 50_000,
  }, {
    activeSlots: 3,
    runCostHistoryMicros: [10_000, 20_000],
  });
  assert.equal(floored.estimateMicros, 30_000);
  assert.equal(floored.reserveMicros, 50_000);

  // p95=400k×1.5=600k，高于公平槽位 230k：裁到公平槽位，不挤占其他并行 run。
  const capped = planRunStepReservation(900_000, {
    ...DEFAULT_MANAGED_RUN_BUDGET,
    minRunMicros: 50_000,
  }, {
    activeSlots: 3,
    runCostHistoryMicros: [100_000, 200_000, 300_000, 400_000],
  });
  assert.equal(capped.estimateMicros, 600_000);
  assert.equal(capped.reserveMicros, 230_000);

  // 公平槽位低于 minRunMicros：拒绝启动，不预留碎片。
  const rejected = planRunStepReservation(600_000, {
    ...DEFAULT_MANAGED_RUN_BUDGET,
    minRunMicros: 250_000,
  }, { activeSlots: 3 });
  assert.equal(rejected.fairShareMicros, 150_000);
  assert.equal(rejected.reserveMicros, 0);
});

test("配置可注入：minRunMicros 与 p95 倍数来自环境", () => {
  const config = resolveManagedRunBudget({
    CALCITE_MANAGED_MIN_RUN_MICROS: "50000",
    CALCITE_MANAGED_RUN_COST_P95_FACTOR: "2",
  });
  assert.equal(config.minRunMicros, 50_000);
  assert.equal(config.runCostP95Factor, 2);
  assert.equal(resolveManagedRunBudget({ CALCITE_MANAGED_RUN_COST_P95_FACTOR: "-1" }).runCostP95Factor, 1.5,
    "非法倍数回退默认值");
});

test("G23 默认不设单 run 工具次数与墙钟硬上限，可通过环境变量显式启用", () => {
  assert.equal(DEFAULT_MANAGED_RUN_BUDGET.maxToolCalls, 0, "默认不人为截断工作节点工具调用次数");
  assert.equal(DEFAULT_MANAGED_RUN_BUDGET.maxWallClockMs, 0, "默认不人为截断工作节点运行墙钟");
  assert.equal(resolveManagedRunBudget({}).maxToolCalls, 0);
  assert.equal(resolveManagedRunBudget({}).maxWallClockMs, 0);
  assert.equal(resolveManagedRunBudget({ CALCITE_MANAGED_MAX_TOOL_CALLS: "60" }).maxToolCalls, 60);
  assert.equal(resolveManagedRunBudget({ CALCITE_MANAGED_MAX_WALL_MS: "900000" }).maxWallClockMs, 900_000);
  assert.equal(resolveManagedRunBudget({ CALCITE_MANAGED_MAX_TOOL_CALLS: "0" }).maxToolCalls, 0);
  assert.equal(resolveManagedRunBudget({ CALCITE_MANAGED_MAX_WALL_MS: "0" }).maxWallClockMs, 0);
  assert.equal(resolveManagedRunBudget({ CALCITE_MANAGED_MAX_TOOL_CALLS: "-5" }).maxToolCalls, 0,
    "非法值回退默认关闭");
  assert.equal(resolveManagedRunBudget({ CALCITE_MANAGED_MAX_WALL_MS: "-5" }).maxWallClockMs, 0,
    "非法值回退默认关闭");
});

test("不传并行选项时保持单槽语义", () => {
  const big = planRunStepReservation(1_000_000);
  assert.equal(big.activeSlots, 1);
  assert.equal(big.reserveMicros, 400_000);
  const small = planRunStepReservation(2_000);
  assert.equal(small.reserveMicros, 1_400);
});

test("A16 包线配置：单 run 120 次 / 20 分钟、预留 1M、minRun 50k、治理回合 300s", () => {
  const env = {
    CALCITE_MANAGED_MAX_TOOL_CALLS: "120",
    CALCITE_MANAGED_MAX_WALL_MS: "1200000",
    CALCITE_MANAGED_RUN_RESERVE_MICROS: "1000000",
    CALCITE_MANAGED_MIN_RUN_MICROS: "50000",
    CALCITE_MANAGED_RUN_COMMANDER_RESERVE_RATIO: "0.2",
    CALCITE_GOVERNANCE_REVIEW_RESERVE_MICROS: "10000000",
  };
  const config = resolveManagedRunBudget(env);
  assert.equal(config.maxToolCalls, 120);
  assert.equal(config.maxWallClockMs, 1_200_000);
  assert.equal(config.reserveMicros, 1_000_000);
  assert.equal(config.minRunMicros, 50_000);
  assert.equal(config.commanderReserveRatio, 0.2);
  assert.equal(config.reviewReserveMicros, 10_000_000);

  assert.equal(resolveGovernanceTurnBudgetMs({}), 300_000, "默认治理回合 300 秒");
  assert.equal(resolveGovernanceTurnBudgetMs({ CALCITE_GOVERNANCE_TURN_TIMEOUT_MS: "300000" }), 300_000);
  assert.equal(resolveGovernanceTurnBudgetMs({ CALCITE_GOVERNANCE_TURN_TIMEOUT_MS: "bogus" }), 300_000);
  assert.equal(resolveGovernanceTurnBudgetMs({ CALCITE_GOVERNANCE_TURN_TIMEOUT_MS: "0" }), 300_000,
    "非正时限回退默认值，不产生无界回合");

  // 验收保留按可用额 10% 封顶：10M 配置在大额任务上等价于 10%。
  const plan = planRunStepReservation(10_000_000, config, { activeSlots: 2, poolMicros: 10_000_000 });
  assert.equal(plan.commanderReserveMicros, 2_000_000);
  assert.equal(plan.reviewReserveMicros, 1_000_000);
  assert.equal(plan.spendableMicros, 7_000_000);
  assert.equal(plan.fairShareMicros, 3_500_000);
  assert.equal(plan.reserveMicros, 1_000_000, "单 run 预留上限 1M");
});

test("G23 默认路径：订单授权不补足预算或期限，缺省成本为 0", () => {
  assert.equal(DEFAULT_ORDER_LIMITS.costMicros, 0, "默认值不得自带价格");
  assert.equal(normalizeLimits().costMicros, 0, "省略 limits 时不得生成成本额度");
  assert.equal(normalizeLimits({ maxNodes: 3 }).costMicros, 0, "部分 limits 也不得被价格下限补足");
  assert.equal(normalizeLimits({ costMicros: 0 }).costMicros, 0);
  assert.equal(normalizeLimits({ costMicros: 123 }).costMicros, 123, "显式预算仍原样保留");
});
