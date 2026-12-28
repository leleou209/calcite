/**
 * 上限（limits）—— 铁律：硬编码上限 = 功能残疾；未接线的上限不写进契约。
 *
 * 当前真正接线的只有两个：
 *   - maxLoopCount：REJECT 循环上限（0 = 首次 REJECT 即失败）——运行时消费。
 *   - maxConcurrent：同批 ready 节点并发上限（0 = 不限）——调度器消费。
 * 工具轮数 / HTTP 超时 / 上下文压缩属于 pi 内核侧设置（pi 有自己的 settings），
 * 本框架不重复造一套「看起来能配、实际不生效」的旋钮。
 *
 * - `resolveLimits()`：完整解析（默认 < env < 显式），用于展示。
 * - `resolveExplicitLimits()`：只返回显式给出的字段，供运行时覆盖图级配置。
 */

export interface Limits {
  /** REJECT 循环上限。0 = 首次 REJECT 即失败。 */
  maxLoopCount: number;
  /** 同一批 ready 节点的最大并发数。0 = 不限。 */
  maxConcurrent: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxLoopCount: 5,
  maxConcurrent: 0,
};

/** 计数类：必须是非负整数（不静默接受小数/负数）。 */
function count(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export function resolveLimits(
  env: Record<string, string | undefined> = process.env,
  ...overrides: Array<Partial<Limits> | undefined>
): Limits {
  const fromEnv: Partial<Limits> = {
    maxLoopCount: count(env.CALCITE_MAX_LOOP, DEFAULT_LIMITS.maxLoopCount),
    maxConcurrent: count(env.CALCITE_MAX_CONCURRENT, DEFAULT_LIMITS.maxConcurrent),
  };
  return { ...DEFAULT_LIMITS, ...fromEnv, ...overrides.filter(Boolean).reduce((a, b) => ({ ...a, ...b }), {}) };
}

/**
 * 只返回**显式且合法**的字段，供运行时覆盖图级配置。
 * 非法值（非整数/负数）一律**忽略**——不能让它回默认后静默盖掉图里的声明。
 */
function explicitCount(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

export function resolveExplicitLimits(
  env: Record<string, string | undefined> = process.env,
  ...overrides: Array<Partial<Limits> | undefined>
): Partial<Limits> {
  const out: Partial<Limits> = {};
  const loop = explicitCount(env.CALCITE_MAX_LOOP);
  if (loop !== undefined) out.maxLoopCount = loop;
  const concurrent = explicitCount(env.CALCITE_MAX_CONCURRENT);
  if (concurrent !== undefined) out.maxConcurrent = concurrent;
  for (const o of overrides) if (o) Object.assign(out, o);
  return out;
}
