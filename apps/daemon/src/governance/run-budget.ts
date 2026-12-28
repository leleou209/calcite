/**
 * 受管工作运行（治理 runStep）的执行预算配置。
 *
 * 与 G23 默认去人为预算化保持一致：
 * - 单 run 工具调用上限（默认 0 = 不限制；可用 CALCITE_MANAGED_MAX_TOOL_CALLS 显式开启）
 * - 单 run 检索墙钟上限（默认 0 = 不限制；可用 CALCITE_MANAGED_MAX_WALL_MS 显式开启，
 *   开启后到点停止工具循环并进入有界收束窗口）
 * - 有界收束回合上限（默认 60 秒；仅在显式开启上述硬上限时生效）
 * - 同分支只读 run 并发上限（默认 4；订单 parallelism 优先）
 * - 旧预算协议订单（costMicros > 0）的单次预留上限与保留比例仍保留兼容，默认无预算路径不触发。
 *
 * 0 表示关闭该项限制；非法值回退默认（与 runtime/limits.ts 的显式上限风格一致）。
 */

export interface ManagedRunBudgetConfig {
  maxToolCalls: number;
  maxWallClockMs: number;
  wrapUpMs: number;
  maxParallel: number;
  /** runStep 单次预留上限；0 = 只按可用额与保留额计算，不额外封顶。 */
  reserveMicros: number;
  /** 指挥官治理回合的固定保留额（微美元）；0 = 不设固定下限，只按比例保留。 */
  commanderReserveMicros: number;
  /** 指挥官治理回合的保留比例（0–1）。 */
  commanderReserveRatio: number;
  /** 运行结束后的验收/报告回合保留额上限（微美元）；按可用额的 10% 封顶。 */
  reviewReserveMicros: number;
  /** 单次治理回合模型费用的估计上限（微美元）；按可用额的 10% 封顶后作为指挥官保留下限。 */
  governanceTurnMicros: number;
  /** 单次 runStep 的最小可预留额；不足时拒绝启动而不是预留碎片。 */
  minRunMicros: number;
  /** 目标节点历史 run 成本 p95 的倍数（默认 1.5）；0 = 不使用历史成本上界。 */
  runCostP95Factor: number;
}

export const DEFAULT_MANAGED_RUN_BUDGET: ManagedRunBudgetConfig = {
  maxToolCalls: 0,
  maxWallClockMs: 0,
  wrapUpMs: 60_000,
  maxParallel: 4,
  reserveMicros: 400_000,
  commanderReserveMicros: 0,
  commanderReserveRatio: 0.2,
  reviewReserveMicros: 30_000,
  governanceTurnMicros: 30_000,
  minRunMicros: 0,
  runCostP95Factor: 1.5,
};

/**
 * SW-2：Swarm / 治理受管运行的安全有界默认值（未显式配置环境变量或覆盖时生效）：
 * - maxToolCalls: 120 次工具调用
 * - maxWallClockMs: 900_000 ms（15 分钟）
 * 显式传入 0（`"0"` 或 `{ maxToolCalls: 0 }`）仍保持不限制，完全向后兼容既有测试与 G23 语义。
 */
export const SWARM_BOUNDED_RUN_DEFAULTS = Object.freeze({
  maxToolCalls: 120,
  maxWallClockMs: 900_000,
});

export interface ResolveManagedRunBudgetOptions {
  /** 为 true 时，对未显式指定的 maxToolCalls / maxWallClockMs 应用 SWARM_BOUNDED_RUN_DEFAULTS。 */
  boundedDefaults?: boolean;
  /** 可选调用方显式覆盖（undefined 表示回退 env/默认；显式 0 表示禁用该项限制）。 */
  overrides?: Partial<Pick<ManagedRunBudgetConfig, "maxToolCalls" | "maxWallClockMs" | "wrapUpMs" | "maxParallel">>;
}

export interface BudgetReserveBreakdown {
  /** 为指挥官自身模型调用保留、不得被 runStep/委派占用的微美元。 */
  commanderReserveMicros: number;
  /** 为运行结束后的验收/报告回合保留的微美元。 */
  reviewReserveMicros: number;
  /** 扣除两类保留后真正可用于执行/委派的微美元。 */
  spendableMicros: number;
  /** 预留前的统一可用额。 */
  availableMicros: number;
}

export interface RunStepReservationPlan extends BudgetReserveBreakdown {
  /** 本次 runStep 可以预留的微美元（> 0 才允许启动）。 */
  reserveMicros: number;
  /** 本次计入的并行槽位数（订单 parallelism；缺省 1）。 */
  activeSlots: number;
  /** 公平分槽上限 = 可用预算池 / activeSlots。 */
  fairShareMicros: number;
  /** 目标节点历史 run 成本 p95×factor；无历史时为 null。 */
  estimateMicros: number | null;
  /** 本订单已计入预算池的在飞 run 预留（微美元）。 */
  inFlightReservedMicros: number;
}

export interface RunStepReservationOptions {
  /**
   * 并行槽位数（订单 parallelism）。公平分槽按 fair = pool / activeSlots 计算，
   * 保证同订单并行 runStep 拿到同一量级的预留，而不是先到先得。
   */
  activeSlots?: number;
  /**
   * 并行槽位共享的预算池（微美元）。默认等于 availableMicros；
   * 调用方应传入 available + 同订单在飞 run 预留，使每个槽位都能按同一基线分槽。
   */
  poolMicros?: number;
  /** 目标节点历史 run 成本（微美元）；用于 p95×factor 估上界。 */
  runCostHistoryMicros?: readonly number[];
}

/** 最近秩 p95：过滤非正/非法值；无有效样本时返回 undefined。 */
export function runCostP95Micros(history: readonly number[]): number | undefined {
  const rows = history
    .filter((value) => Number.isSafeInteger(value) && value > 0)
    .sort((a, b) => a - b);
  if (!rows.length) return undefined;
  const rank = Math.max(1, Math.ceil(rows.length * 0.95));
  return rows[Math.min(rows.length - 1, rank - 1)];
}

/** 历史成本上界 = p95 × factor（向上取整）；无历史或无有效 factor 时返回 undefined。 */
export function estimateRunCostUpperBoundMicros(
  history: readonly number[],
  factor = DEFAULT_MANAGED_RUN_BUDGET.runCostP95Factor,
): number | undefined {
  const p95 = runCostP95Micros(history);
  if (p95 === undefined) return undefined;
  const f = Number.isFinite(factor) && factor > 0 ? factor : DEFAULT_MANAGED_RUN_BUDGET.runCostP95Factor;
  return Math.ceil(p95 * f);
}

function budgetReserveBreakdown(
  availableMicros: number,
  config: Pick<ManagedRunBudgetConfig,
    "commanderReserveMicros" | "commanderReserveRatio" | "reviewReserveMicros" | "governanceTurnMicros">,
): BudgetReserveBreakdown {
  if (!Number.isSafeInteger(availableMicros) || availableMicros < 0) {
    throw new Error("订单可用额必须是非负安全整数微美元");
  }
  const ratio = Number.isFinite(config.commanderReserveRatio)
    ? Math.min(1, Math.max(0, config.commanderReserveRatio))
    : DEFAULT_MANAGED_RUN_BUDGET.commanderReserveRatio;
  const floor = Number.isSafeInteger(config.commanderReserveMicros) && config.commanderReserveMicros > 0
    ? config.commanderReserveMicros : 0;
  const pct10 = Math.ceil(availableMicros * 0.1);
  // 单回合估计只作为比例保留的“政策下限”，并且按可用额 10% 封顶，
  // 避免小预算任务被固定保留额直接饿死。
  const turnFloor = Number.isSafeInteger(config.governanceTurnMicros) && config.governanceTurnMicros > 0
    ? Math.min(config.governanceTurnMicros, pct10) : 0;
  const commanderReserveMicros = Math.min(
    availableMicros,
    Math.max(floor, Math.ceil(availableMicros * ratio), turnFloor),
  );
  const reviewCap = Number.isSafeInteger(config.reviewReserveMicros) && config.reviewReserveMicros > 0
    ? Math.min(config.reviewReserveMicros, pct10) : 0;
  const reviewReserveMicros = Math.min(reviewCap, Math.max(0, availableMicros - commanderReserveMicros));
  return {
    commanderReserveMicros,
    reviewReserveMicros,
    spendableMicros: Math.max(0, availableMicros - commanderReserveMicros - reviewReserveMicros),
    availableMicros,
  };
}

/**
 * runStep 的有界预留：从统一可用额中先扣除指挥官治理回合与验收回合的保留额，
 * 再按两道上界封顶：
 *  1. 公平分槽 fair = 预算池 / activeSlots（并行 runStep 不得先到先得）；
 *  2. 目标节点历史 run 成本 p95 × factor（无历史时不封顶）；
 * 最后用 minRunMicros 作下限：不足下限就拒绝启动，而不是预留碎片。
 * 绝不预留到 available 为负，也绝不吃掉后续验收/报告所需余量。
 */
export function planRunStepReservation(
  availableMicros: number,
  config: Pick<ManagedRunBudgetConfig,
    "reserveMicros" | "commanderReserveMicros" | "commanderReserveRatio" |
    "reviewReserveMicros" | "governanceTurnMicros" | "minRunMicros" | "runCostP95Factor">
    = DEFAULT_MANAGED_RUN_BUDGET,
  options: RunStepReservationOptions = {},
): RunStepReservationPlan {
  if (!Number.isSafeInteger(availableMicros) || availableMicros < 0) {
    throw new Error("订单可用额必须是非负安全整数微美元");
  }
  const pool = Number.isSafeInteger(options.poolMicros) && (options.poolMicros ?? 0) >= availableMicros
    ? options.poolMicros!
    : availableMicros;
  const inFlightReservedMicros = Math.max(0, pool - availableMicros);
  const breakdown = budgetReserveBreakdown(pool, config);
  const slots = Number.isSafeInteger(options.activeSlots) && (options.activeSlots ?? 0) > 0
    ? options.activeSlots!
    : 1;
  const fairShareMicros = Math.floor(breakdown.spendableMicros / slots);
  const cap = Number.isSafeInteger(config.reserveMicros) && config.reserveMicros > 0
    ? config.reserveMicros : breakdown.spendableMicros;
  const minRun = Number.isSafeInteger(config.minRunMicros) && config.minRunMicros > 0 ? config.minRunMicros : 0;
  const estimateMicros = options.runCostHistoryMicros?.length
    ? estimateRunCostUpperBoundMicros(options.runCostHistoryMicros, config.runCostP95Factor)
    : undefined;
  // 历史成本是“典型上界”：低于 minRun 时抬到 minRun，高于公平槽位时裁到公平槽位。
  const estimateCap = estimateMicros === undefined ? Number.POSITIVE_INFINITY : Math.max(estimateMicros, minRun);
  const max = Math.min(breakdown.spendableMicros, cap, fairShareMicros, estimateCap, availableMicros);
  const reserveMicros = max < (minRun || 1) ? 0 : max;
  return {
    ...breakdown,
    reserveMicros,
    activeSlots: slots,
    fairShareMicros,
    estimateMicros: estimateMicros ?? null,
    inFlightReservedMicros,
  };
}

export type DelegationReservationPlan =
  | ({ ok: true } & BudgetReserveBreakdown)
  | ({ ok: false; reason: string } & BudgetReserveBreakdown);

/**
 * 委派/预算追加的有界校验：新预留必须落在扣除指挥官与验收保留后的额度内。
 * 与 runStep 不同，委派金额由模型指定，不做上限截断，只拒绝超额的申请。
 */
export function planDelegationReservation(
  availableMicros: number,
  requestedMicros: number,
  config: Pick<ManagedRunBudgetConfig,
    "commanderReserveMicros" | "commanderReserveRatio" | "reviewReserveMicros" | "governanceTurnMicros">
    = DEFAULT_MANAGED_RUN_BUDGET,
): DelegationReservationPlan {
  if (!Number.isSafeInteger(requestedMicros) || requestedMicros <= 0) {
    throw new Error("委派预算必须是正整数微美元");
  }
  const breakdown = budgetReserveBreakdown(availableMicros, config);
  if (requestedMicros > breakdown.spendableMicros) {
    return {
      ...breakdown,
      ok: false,
      reason:
        `申请 ${requestedMicros} 微美元，父任务统一可用 ${availableMicros} 微美元，` +
        `扣除指挥官保留 ${breakdown.commanderReserveMicros} 与验收保留 ${breakdown.reviewReserveMicros} ` +
        `后最多可预留 ${breakdown.spendableMicros} 微美元`,
    };
  }
  return { ...breakdown, ok: true };
}

function count(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function ratio(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
}

function positive(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * 治理回合（assistant / commander）单回合运行时限上限。调度租约仍为 60s，
 * 由 keepLease 按 1/3 租期续租；该配置只决定一回合最多可运行多久。
 * 默认 300 秒，可用 CALCITE_GOVERNANCE_TURN_TIMEOUT_MS 覆盖。
 */
export function resolveGovernanceTurnBudgetMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.CALCITE_GOVERNANCE_TURN_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return 300_000;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1_000 ? n : 300_000;
}

function countWithOverride(
  override: number | undefined,
  rawEnv: string | undefined,
  fallback: number,
): number {
  if (override !== undefined) {
    return Number.isInteger(override) && override >= 0 ? override : fallback;
  }
  return count(rawEnv, fallback);
}

export function resolveManagedRunBudget(
  env: Record<string, string | undefined> = process.env,
  options?: ResolveManagedRunBudgetOptions,
): ManagedRunBudgetConfig {
  const defaultMaxTools = options?.boundedDefaults
    ? SWARM_BOUNDED_RUN_DEFAULTS.maxToolCalls
    : DEFAULT_MANAGED_RUN_BUDGET.maxToolCalls;
  const defaultMaxWall = options?.boundedDefaults
    ? SWARM_BOUNDED_RUN_DEFAULTS.maxWallClockMs
    : DEFAULT_MANAGED_RUN_BUDGET.maxWallClockMs;
  const overrides = options?.overrides;
  return {
    maxToolCalls: countWithOverride(overrides?.maxToolCalls, env.CALCITE_MANAGED_MAX_TOOL_CALLS, defaultMaxTools),
    maxWallClockMs: countWithOverride(overrides?.maxWallClockMs, env.CALCITE_MANAGED_MAX_WALL_MS, defaultMaxWall),
    wrapUpMs: countWithOverride(overrides?.wrapUpMs, env.CALCITE_MANAGED_WRAPUP_MS, DEFAULT_MANAGED_RUN_BUDGET.wrapUpMs),
    maxParallel: countWithOverride(
      overrides?.maxParallel,
      env.CALCITE_MANAGED_MAX_PARALLEL,
      DEFAULT_MANAGED_RUN_BUDGET.maxParallel,
    ),
    reserveMicros: count(env.CALCITE_MANAGED_RUN_RESERVE_MICROS, DEFAULT_MANAGED_RUN_BUDGET.reserveMicros),
    commanderReserveMicros: count(
      env.CALCITE_MANAGED_RUN_COMMANDER_RESERVE_MICROS,
      DEFAULT_MANAGED_RUN_BUDGET.commanderReserveMicros,
    ),
    commanderReserveRatio: ratio(
      env.CALCITE_MANAGED_RUN_COMMANDER_RESERVE_RATIO,
      DEFAULT_MANAGED_RUN_BUDGET.commanderReserveRatio,
    ),
    reviewReserveMicros: count(
      env.CALCITE_GOVERNANCE_REVIEW_RESERVE_MICROS,
      DEFAULT_MANAGED_RUN_BUDGET.reviewReserveMicros,
    ),
    governanceTurnMicros: count(
      env.CALCITE_GOVERNANCE_TURN_MICROS,
      DEFAULT_MANAGED_RUN_BUDGET.governanceTurnMicros,
    ),
    minRunMicros: count(env.CALCITE_MANAGED_MIN_RUN_MICROS, DEFAULT_MANAGED_RUN_BUDGET.minRunMicros),
    runCostP95Factor: positive(
      env.CALCITE_MANAGED_RUN_COST_P95_FACTOR,
      DEFAULT_MANAGED_RUN_BUDGET.runCostP95Factor,
    ),
  };
}

/** SW-2：带安全有界默认上限的 Swarm 受管运行预算解析（显式 0 仍保持不限制）。 */
export function resolveSwarmManagedRunBudget(
  env: Record<string, string | undefined> = process.env,
  overrides?: ResolveManagedRunBudgetOptions["overrides"],
): ManagedRunBudgetConfig {
  return resolveManagedRunBudget(env, { boundedDefaults: true, ...(overrides ? { overrides } : {}) });
}
