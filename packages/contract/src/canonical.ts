/**
 * @calcite/contract —— 规范化 JSON 与哈希（单源）
 *
 * 供 `PrefabRegistry.diffOverrides`（specs/01 §1.2）与 `StalenessEngine`
 * （specs/02 §2.1）共用，保证「同一语义 ⇒ 同一哈希」：
 * - 对象 key 按字典序排序（与插入顺序无关）；
 * - 值为 `undefined` 的属性忽略（不参与哈希）；
 * - 数组保持原顺序；
 * - 输出紧凑 JSON 字符串。
 *
 * 失败即抛：循环引用、非有限数字、bigint、函数、symbol、Map/Set 等
 * 不可 JSON 化的值一律 fail-loud，绝不静默映射成 null 造成「假 fresh」。
 */
import { createHash } from "node:crypto";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

const OMIT = Symbol("canonicalJson.omit");

/** 递归规范化：对象键排序、忽略 undefined、数组保序。 */
function normalize(value: unknown, seen: Set<object>): JsonValue | typeof OMIT {
  if (value === undefined) return OMIT;
  if (value === null) return null;

  switch (typeof value) {
    case "boolean":
    case "string":
      return value;
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`canonicalJson 不支持非有限数字：${String(value)}`);
      }
      return value;
    case "bigint":
      throw new TypeError("canonicalJson 不支持 bigint（会丢失精度）");
    case "function":
    case "symbol":
      throw new TypeError(`canonicalJson 不支持 ${typeof value}`);
    case "object":
      break;
    default:
      throw new TypeError(`canonicalJson 不支持的值类型：${typeof value}`);
  }

  const obj = value as object;
  if (seen.has(obj)) {
    throw new TypeError("canonicalJson 检测到循环引用");
  }

  if (obj instanceof Date) {
    if (Number.isNaN(obj.getTime())) throw new TypeError("canonicalJson 不支持非法 Date");
    return obj.toISOString();
  }

  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      // 数组保序；元素为 undefined 时按 JSON 语义落为 null。
      return obj.map((item) => {
        const normalized = normalize(item, seen);
        return normalized === OMIT ? null : normalized;
      });
    }

    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError(
        `canonicalJson 不支持该复合类型：${Object.prototype.toString.call(obj)}`,
      );
    }

    const out: { [key: string]: JsonValue } = {};
    for (const key of Object.keys(obj).sort()) {
      const normalized = normalize((obj as Record<string, unknown>)[key], seen);
      if (normalized !== OMIT) out[key] = normalized;
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

/**
 * 规范化 JSON 字符串（紧凑、键序无关、忽略 undefined、数组保序）。
 * 顶层 `undefined` 输出 `"null"`。
 */
export function canonicalJson(value: unknown): string {
  const normalized = normalize(value, new Set());
  return JSON.stringify(normalized === OMIT ? null : normalized);
}

/** 规范化深等：键序无关、忽略 undefined，与 `canonicalJson` 同一真相。 */
export function canonicalDeepEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/** SHA-256 hex（UTF-8）。 */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
