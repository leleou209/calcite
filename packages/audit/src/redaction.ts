/**
 * @calcite/audit —— RedactionEngine（复用 `@calcite/contract` 统一 SecretRedactor，specs/03 §4.1）
 *
 * ⚠️ best-effort 日志脱敏，不替代访问控制：
 *    被授权者仍可读到原值；本引擎只降低「日志 / 留痕泄露凭据」的面，
 *    不做权限隔离，也不保证覆盖所有凭据形态（未知格式一律不静默兜底）。
 *
 * 两类规则：
 *  1. 键名黑名单（大小写不敏感，归一后整值替换为 "[REDACTED]"）；
 *  2. 值规则委托 `@calcite/contract` 的 `SecretRedactor`（全量服务商前缀 + Bearer/Header/Query +
 *     运行时登记字面量凭据，兼容局部掩码前 4 后 2）。
 *
 * 递归安全：深度上限 + WeakSet 循环引用检测。
 */
import {
  getGlobalSecretRedactor,
  SECRET_REDACTED,
  type SecretRedactor,
} from "@calcite/contract";

/** 整值替换标记。 */
export const REDACTED = SECRET_REDACTED;

/** 递归深度上限：超过则不再下钻（避免深对象爆栈；命中深度不静默改值）。 */
export const MAX_REDACT_DEPTH = 20;

/** 键名黑名单（原始写法；匹配时归一化）。 */
const KEY_BLACKLIST_RAW = [
  "apiKey",
  "api_key",
  "token",
  "secret",
  "password",
  "authorization",
  "cookie",
  "privateKey",
  "accessKey",
] as const;

/** 归一化：小写 + 去掉 `_` `-` 与空白，使 `apiKey` / `api_key` / `API-KEY` 等价。 */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_\-\s]/g, "");
}

const KEY_BLACKLIST = new Set(KEY_BLACKLIST_RAW.map(normalizeKey));

export interface RedactResult {
  value: unknown;
  redacted: boolean;
}

export class RedactionEngine {
  private readonly redactor: SecretRedactor;

  constructor(redactor: SecretRedactor = getGlobalSecretRedactor()) {
    this.redactor = redactor;
  }

  /** 递归脱敏任意 JSON 形态的值。 */
  redactValue(input: unknown): RedactResult {
    const state = { redacted: false };
    const value = this.walk(input, 0, state, new WeakSet<object>());
    return { value, redacted: state.redacted };
  }

  /** `redactValue` 的别名（语义更短）。 */
  redact(input: unknown): RedactResult {
    return this.redactValue(input);
  }

  /** 仅脱敏字符串（用于 error / 摘要等标量场景）。 */
  redactString(input: string): RedactResult {
    const state = { redacted: false };
    const value = this.redactStringScalar(input, state);
    return { value, redacted: state.redacted };
  }

  private walk(
    value: unknown,
    depth: number,
    state: { redacted: boolean },
    seen: WeakSet<object>,
  ): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === "string") return this.redactStringScalar(value, state);
    if (typeof value !== "object") return value;

    // 深度保护：不再下钻（不静默改值，交由访问控制兜底）。
    if (depth > MAX_REDACT_DEPTH) return value;

    const obj = value as object;
    // 循环引用安全：第二次见到同一对象即占位，绝不无限递归。
    if (seen.has(obj)) return "[Circular]";
    seen.add(obj);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => this.walk(item, depth + 1, state, seen));
      }
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (KEY_BLACKLIST.has(normalizeKey(key))) {
          state.redacted = true;
          out[key] = REDACTED;
        } else {
          out[key] = this.walk(child, depth + 1, state, seen);
        }
      }
      return out;
    } finally {
      // 允许同一对象出现在不同分支（菱形引用），只拦截真正的环。
      seen.delete(obj);
    }
  }

  private redactStringScalar(input: string, state: { redacted: boolean }): string {
    const res = this.redactor.redactText(input, { style: "audit_mask" });
    if (res.redacted) state.redacted = true;
    return res.text;
  }
}
