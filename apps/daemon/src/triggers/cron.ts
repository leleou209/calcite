// 零依赖标准 5 段 Cron 解析器 + IANA 时区精确下一次触发时刻计算器。
//
// 支持语法：
// - 5 段：`minute(0-59) hour(0-23) dayOfMonth(1-31) month(1-12/JAN-DEC) dayOfWeek(0-7/SUN-SAT)`
// - 宏：`@hourly` / `@daily` / `@midnight` / `@weekly` / `@monthly` / `@yearly` / `@annually`
// - 语法元素：`*`、`*/step`、`a-b`、`a-b/step`、逗号枚举；DOM 与 DOW 同时非通配时遵循经典 Vixie Cron OR 语义。
// - 时区：使用 Node 内置 `Intl.DateTimeFormat` 零依赖完成跨平台 IANA 时区与夏令时换算。
import type { CronPreviewResult, ScheduleTriggerConfig } from "@calcite/contract";

const CRON_MACROS: Readonly<Record<string, string>> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

const MONTH_NAMES: Readonly<Record<string, number>> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

const DOW_NAMES: Readonly<Record<string, number>> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

export interface ParsedCron {
  expression: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

export function resolveHostTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function normalizeTimezone(tz?: string): string {
  const trimmed = (tz ?? "").trim();
  if (!trimmed || trimmed.toLowerCase() === "local") {
    return resolveHostTimezone();
  }
  // 校验 IANA 时区名合法性（非法时 Intl 会抛 RangeError）。
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return trimmed;
  } catch {
    throw new Error(`无效的时区标识：${trimmed}（示例：Asia/Shanghai、UTC、local）`);
  }
}

function parseFieldToken(
  token: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  mapSevenToZero = false,
): number[] {
  const trimmed = token.trim();
  if (!trimmed) throw new Error("Cron 字段包含空项");

  const slashParts = trimmed.split("/");
  if (slashParts.length > 2) throw new Error(`无效步长语法：${trimmed}`);
  const rangePart = slashParts[0]!;
  const stepStr = slashParts[1];
  let step = 1;
  if (stepStr !== undefined) {
    if (!/^\d+$/.test(stepStr)) throw new Error(`步长必须为正整数：${trimmed}`);
    step = Number.parseInt(stepStr, 10);
    if (!Number.isFinite(step) || step <= 0) throw new Error(`步长必须大于 0：${trimmed}`);
  }

  const parseAtom = (raw: string): number => {
    const upper = raw.trim().toUpperCase();
    if (names && upper in names) return names[upper]!;
    if (!/^\d+$/.test(upper)) throw new Error(`无法识别的 Cron 数值：${raw}`);
    const n = Number.parseInt(upper, 10);
    if (mapSevenToZero && n === 7) return 0;
    if (n < min || n > max) throw new Error(`Cron 数值 ${n} 超出允许范围 [${min}..${max}]`);
    return n;
  };

  let start: number;
  let end: number;
  if (rangePart === "*") {
    start = min;
    end = max;
  } else if (rangePart.includes("-")) {
    const bounds = rangePart.split("-");
    if (bounds.length !== 2) throw new Error(`无效区间语法：${trimmed}`);
    start = parseAtom(bounds[0]!);
    end = parseAtom(bounds[1]!);
    if (mapSevenToZero && bounds[1]!.trim() === "7") {
      // 如 5-7 表示周五到周日（5, 6, 0）。
      const res: number[] = [];
      for (let v = start; v <= 7; v += step) res.push(v === 7 ? 0 : v);
      return res;
    }
    if (start > end) throw new Error(`Cron 区间起点大于终点：${trimmed}`);
  } else {
    const val = parseAtom(rangePart);
    if (stepStr !== undefined) {
      start = val;
      end = max;
    } else {
      return [val];
    }
  }

  const values: number[] = [];
  for (let v = start; v <= end; v += step) {
    values.push(mapSevenToZero && v === 7 ? 0 : v);
  }
  return values;
}

function parseField(
  raw: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  mapSevenToZero = false,
): { values: Set<number>; wildcard: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Cron 字段不能为空");
  const wildcard = trimmed === "*";
  const values = new Set<number>();
  for (const part of trimmed.split(",")) {
    for (const v of parseFieldToken(part, min, max, names, mapSevenToZero)) {
      values.add(v);
    }
  }
  if (values.size === 0) throw new Error(`Cron 字段未匹配任何有效值：${raw}`);
  return { values, wildcard };
}

export function parseCronExpression(rawExpr: string): ParsedCron {
  const trimmed = rawExpr.trim();
  if (!trimmed) throw new Error("Cron 表达式不能为空");
  const expanded = CRON_MACROS[trimmed.toLowerCase()] ?? trimmed;
  const parts = expanded.split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Cron 表达式必须为 5 段（分 时 日 月 周），当前为 ${parts.length} 段：${rawExpr}`);
  }
  const minF = parseField(parts[0]!, 0, 59);
  const hourF = parseField(parts[1]!, 0, 23);
  const domF = parseField(parts[2]!, 1, 31);
  const monthF = parseField(parts[3]!, 1, 12, MONTH_NAMES);
  const dowF = parseField(parts[4]!, 0, 7, DOW_NAMES, true);

  return {
    expression: expanded,
    minutes: minF.values,
    hours: hourF.values,
    daysOfMonth: domF.values,
    months: monthF.values,
    daysOfWeek: dowF.values,
    domWildcard: domF.wildcard,
    dowWildcard: dowF.wildcard,
  };
}

export function validateCronExpression(rawExpr: string): { ok: true; parsed: ParsedCron } | { ok: false; error: string } {
  try {
    return { ok: true, parsed: parseCronExpression(rawExpr) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dow: number; // 0 = Sun .. 6 = Sat
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

function getZonedParts(ms: number, timeZone: string): ZonedParts {
  const parts = getZonedFormatter(timeZone).formatToParts(new Date(ms));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let dow = 0;
  for (const p of parts) {
    if (p.type === "year") year = Number.parseInt(p.value, 10);
    else if (p.type === "month") month = Number.parseInt(p.value, 10);
    else if (p.type === "day") day = Number.parseInt(p.value, 10);
    else if (p.type === "hour") {
      const h = Number.parseInt(p.value, 10);
      hour = h === 24 ? 0 : h;
    } else if (p.type === "minute") minute = Number.parseInt(p.value, 10);
    else if (p.type === "weekday") {
      const key = p.value.slice(0, 3).toUpperCase();
      dow = DOW_NAMES[key] ?? 0;
    }
  }
  return { year, month, day, hour, minute, dow };
}

function dayMatches(parsed: ParsedCron, day: number, dow: number): boolean {
  const domOk = parsed.daysOfMonth.has(day);
  const dowOk = parsed.daysOfWeek.has(dow);
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dowOk;
  if (parsed.dowWildcard) return domOk;
  // Vixie Cron 标准语义：DOM 和 DOW 同时限定时满足任一即可。
  return domOk || dowOk;
}

/**
 * 计算严格晚于 `afterMs` 的下一次 Cron 触发毫秒戳（整分钟对齐，0 秒）。
 * 跳跃式推进，最多搜索 4 年（覆盖闰年 2/29）防死循环。
 */
export function nextCronTime(rawExpr: string, afterMs: number, timezone?: string): number | undefined {
  const parsed = parseCronExpression(rawExpr);
  const tz = normalizeTimezone(timezone);
  const startMinuteMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const maxMs = startMinuteMs + 4 * 366 * 24 * 60 * 60_000;

  let cursor = startMinuteMs;
  let guard = 0;
  while (cursor <= maxMs && guard < 2_200_000) {
    guard += 1;
    const z = getZonedParts(cursor, tz);
    if (!parsed.months.has(z.month)) {
      // 跳至接近次日 00:00（保守减 1h 防月末夏令时春跳跳过目标月份首小时）。
      const remainHours = Math.max(1, 23 - z.hour);
      cursor += remainHours * 3_600_000 - z.minute * 60_000;
      continue;
    }
    if (!dayMatches(parsed, z.day, z.dow)) {
      // 跳至接近次日 00:00（保守减 1h 防夏令时回拨跳过 00:00）。
      const remainHours = Math.max(1, 23 - z.hour);
      cursor += remainHours * 3_600_000 - z.minute * 60_000;
      continue;
    }
    if (!parsed.hours.has(z.hour)) {
      cursor += (60 - z.minute) * 60_000;
      continue;
    }
    if (!parsed.minutes.has(z.minute)) {
      cursor += 60_000;
      continue;
    }
    return cursor;
  }
  return undefined;
}

/** 生成 Cron / 定时规则的人类可读中/英摘要。 */
export function describeSchedule(config: ScheduleTriggerConfig): { zh: string; en: string } {
  if (config.mode === "interval") {
    const sec = Math.max(1, Math.floor(config.intervalSec ?? 60));
    if (sec % 86400 === 0) {
      const d = sec / 86400;
      return { zh: `每 ${d} 天`, en: `Every ${d}d` };
    }
    if (sec % 3600 === 0) {
      const h = sec / 3600;
      return { zh: `每 ${h} 小时`, en: `Every ${h}h` };
    }
    if (sec % 60 === 0) {
      const m = sec / 60;
      return { zh: `每 ${m} 分钟`, en: `Every ${m}m` };
    }
    return { zh: `每 ${sec} 秒`, en: `Every ${sec}s` };
  }
  if (config.mode === "once") {
    const iso = (config.onceAtIso ?? "").trim();
    if (!iso) return { zh: "一次性定时（未设时间）", en: "One-shot (unset)" };
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return { zh: "一次性定时（时间无效）", en: "One-shot (invalid)" };
    return { zh: `一次性 · ${iso.slice(0, 16).replace("T", " ")}`, en: `Once · ${iso.slice(0, 16).replace("T", " ")}` };
  }

  const expr = (config.cron ?? "").trim();
  const expanded = CRON_MACROS[expr.toLowerCase()] ?? expr;
  const parts = expanded.split(/\s+/);
  if (parts.length !== 5) return { zh: expr || "Cron 未配置", en: expr || "Unset cron" };
  const [min, hour, dom, month, dow] = parts as [string, string, string, string, string];
  if (min.startsWith("*/") && hour === "*" && dom === "*" && month === "*" && dow === "*") {
    const n = min.slice(2);
    return { zh: `每 ${n} 分钟`, en: `Every ${n} min` };
  }
  if (/^\d+$/.test(min) && hour === "*" && dom === "*" && month === "*" && dow === "*") {
    return { zh: `每小时 :${min.padStart(2, "0")}`, en: `Hourly :${min.padStart(2, "0")}` };
  }
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && month === "*") {
    const hhmm = `${hour.padStart(2, "0")}:${min.padStart(2, "0")}`;
    if (dow === "*") return { zh: `每日 ${hhmm}`, en: `Daily ${hhmm}` };
    if (dow === "1-5" || dow.toUpperCase() === "MON-FRI") return { zh: `工作日 ${hhmm}`, en: `Weekdays ${hhmm}` };
    return { zh: `每周(${dow}) ${hhmm}`, en: `Weekly(${dow}) ${hhmm}` };
  }
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && /^\d+$/.test(dom) && month === "*" && dow === "*") {
    const hhmm = `${hour.padStart(2, "0")}:${min.padStart(2, "0")}`;
    return { zh: `每月 ${dom} 日 ${hhmm}`, en: `Monthly day ${dom} ${hhmm}` };
  }
  return { zh: `Cron · ${expanded}`, en: `Cron · ${expanded}` };
}

/** 校验定时配置并计算严格晚于 `afterMs` 的下一次触发时间。 */
export function computeNextScheduleTime(
  config: ScheduleTriggerConfig,
  afterMs: number,
  options?: { minIntervalSec?: number },
): number | undefined {
  const minIntervalSec = options?.minIntervalSec ?? 10;
  if (config.mode === "interval") {
    const sec = config.intervalSec;
    if (typeof sec !== "number" || !Number.isFinite(sec) || sec < minIntervalSec || sec > 31_536_000) {
      throw new Error(`固定间隔 intervalSec 必须在 ${minIntervalSec}..31536000 秒之间`);
    }
    return afterMs + Math.round(sec * 1000);
  }
  if (config.mode === "once") {
    const iso = (config.onceAtIso ?? "").trim();
    const target = Date.parse(iso);
    if (!iso || !Number.isFinite(target)) {
      throw new Error("一次性定时 onceAtIso 必须为合法 ISO-8601 时间戳");
    }
    return target > afterMs ? target : undefined;
  }
  return nextCronTime(config.cron ?? "", afterMs, config.timezone);
}

/** 预览定时配置的未来 N 次触发时刻（供 RPC `trigger.preview_cron` 与前端构造器复用）。 */
export function previewSchedule(
  config: ScheduleTriggerConfig,
  count = 5,
  nowMs = Date.now(),
  options?: { minIntervalSec?: number },
): CronPreviewResult {
  const safeCount = Math.max(1, Math.min(20, Math.floor(count)));
  let tz = resolveHostTimezone();
  try {
    tz = normalizeTimezone(config.timezone);
    const nextRuns: number[] = [];
    let cursor = nowMs;
    if (config.mode === "once") {
      const target = Date.parse((config.onceAtIso ?? "").trim());
      if (!Number.isFinite(target)) {
        return { valid: false, error: "一次性定时 onceAtIso 格式无效", timezone: tz, nextRuns: [] };
      }
      if (target > nowMs) nextRuns.push(target);
    } else {
      for (let i = 0; i < safeCount; i += 1) {
        const next = computeNextScheduleTime(config, cursor, options);
        if (next === undefined) break;
        nextRuns.push(next);
        cursor = next;
      }
    }
    const desc = describeSchedule(config);
    return {
      valid: true,
      timezone: tz,
      descriptionZh: desc.zh,
      descriptionEn: desc.en,
      nextRuns,
    };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : String(err),
      timezone: tz,
      nextRuns: [],
    };
  }
}
