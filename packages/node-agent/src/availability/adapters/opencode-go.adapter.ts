/**
 * U07 · F-01 首个内置 `ProviderQuotaAdapter`：OpenCode Go 适配器。
 *
 * 职责边界：
 * - 仅在此文件内解析 OpenCode Go 专有字段（如 `opencode.allowance`、周额度耗尽错误）；
 * - 识别被外层 RPC 失败 / 外层 HTTP 500 包装的内层额度耗尽错误；
 * - 严格保留服务端返回的 `unit` / `used` / `limit` / `source` / `resetAtMs`（未知时绝不伪造）；
 * - 按 `providerId` + `accountId`/`credentialFingerprint` 隔离 `sharedQuotaScopeId`，
 *   未确认两个账号共享额度时绝不连带冻结；
 * - 单次 429 短时限流、网络抖动、普通外层 500 均不误判为 `shared_quota_exhausted`。
 */
import {
  classifyGenericQuotaError,
  defaultQuotaScopeId,
  extractErrorChain,
  parseResetTimestampMs,
  sanitizeQuotaText,
  type ProviderQuotaAdapter,
  type QuotaContext,
  type QuotaObservation,
  type QuotaUsageSnapshot,
} from "../quota-adapter.ts";

export const OPENCODE_GO_ADAPTER_ID = "opencode-go";

interface ExtractedAllowanceDetails {
  exhausted: boolean;
  unit?: string;
  used?: number;
  limit?: number;
  remaining?: number;
  resetAtMs?: number;
  source?: string;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function readString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

function readResetMs(obj: Record<string, unknown>, nowMs: number): number | undefined {
  for (const key of [
    "resetAtMs",
    "reset_at_ms",
    "resetAt",
    "reset_at",
    "resetsAt",
    "resets_at",
    "quotaResetAt",
    "quota_reset_at",
    "nextResetAt",
    "next_reset_at",
  ]) {
    if (obj[key] !== undefined) {
      const parsed = parseResetTimestampMs(obj[key], nowMs);
      if (parsed !== undefined) return parsed;
    }
  }
  return undefined;
}

function extractAllowanceFromObject(obj: Record<string, unknown>, nowMs: number): ExtractedAllowanceDetails | null {
  const candidates: Array<{ rec: Record<string, unknown>; source: string }> = [];

  // 支持 `opencode.allowance` 扁平键、嵌套 `opencode: { allowance: ... }` 以及直接 `allowance` 字段。
  if (obj["opencode.allowance"] && typeof obj["opencode.allowance"] === "object" && !Array.isArray(obj["opencode.allowance"])) {
    candidates.push({ rec: obj["opencode.allowance"] as Record<string, unknown>, source: "opencode.allowance" });
  }
  const opencodeObj = obj.opencode;
  if (opencodeObj && typeof opencodeObj === "object" && !Array.isArray(opencodeObj)) {
    const oc = opencodeObj as Record<string, unknown>;
    if (oc.allowance && typeof oc.allowance === "object" && !Array.isArray(oc.allowance)) {
      candidates.push({ rec: oc.allowance as Record<string, unknown>, source: "opencode.allowance" });
    }
  }
  if (obj.allowance && typeof obj.allowance === "object" && !Array.isArray(obj.allowance)) {
    candidates.push({ rec: obj.allowance as Record<string, unknown>, source: "opencode.allowance" });
  }
  if (obj.quota && typeof obj.quota === "object" && !Array.isArray(obj.quota)) {
    candidates.push({ rec: obj.quota as Record<string, unknown>, source: "opencode-go.quota" });
  }

  for (const { rec, source } of candidates) {
    const used = finiteNumber(rec.used);
    const limit = finiteNumber(rec.limit);
    const remaining = finiteNumber(rec.remaining ?? rec.left);
    const status = readString(rec, ["status", "state"])?.toLowerCase();
    const unit = readString(rec, ["unit", "metric", "currency"]);
    const resetAtMs = readResetMs(rec, nowMs) ?? readResetMs(obj, nowMs);
    const exhausted =
      remaining === 0 ||
      (remaining !== undefined && remaining < 0) ||
      status === "exhausted" ||
      status === "depleted" ||
      status === "exceeded" ||
      rec.exhausted === true ||
      (used !== undefined && limit !== undefined && limit > 0 && used >= limit);

    return {
      exhausted,
      ...(unit ? { unit } : source === "opencode.allowance" ? { unit: "opencode.allowance" } : {}),
      ...(used !== undefined ? { used } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(remaining !== undefined ? { remaining } : {}),
      ...(resetAtMs !== undefined ? { resetAtMs } : {}),
      source,
    };
  }

  // 直接检查扁平标量字段，例如 `{ code: "weekly_quota_exhausted", resetAt: "..." }`。
  const code = readString(obj, ["code", "type", "errorCode", "error_code"])?.toLowerCase() ?? "";
  if (
    code === "weekly_quota_exhausted" ||
    code === "allowance_exhausted" ||
    code === "shared_quota_exhausted" ||
    code === "opencode_weekly_limit_reached" ||
    code === "weekly_limit_exceeded"
  ) {
    const unit = readString(obj, ["unit", "metric"]);
    const used = finiteNumber(obj.used);
    const limit = finiteNumber(obj.limit);
    const remaining = finiteNumber(obj.remaining);
    const resetAtMs = readResetMs(obj, nowMs);
    return {
      exhausted: true,
      ...(unit ? { unit } : {}),
      ...(used !== undefined ? { used } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(remaining !== undefined ? { remaining } : {}),
      ...(resetAtMs !== undefined ? { resetAtMs } : {}),
      source: "opencode-go",
    };
  }

  return null;
}

const EXPLICIT_WEEKLY_QUOTA_RE =
  /\b(?:weekly\s+(?:usage\s+)?(?:limit|quota|allowance)(?:\s+(?:reached|exceeded|exhausted|depleted))?|opencode\.allowance\b.*\b(?:exhausted|exceeded|depleted|reached|0|zero|empty)|allowance\s+(?:exhausted|exceeded|depleted|reached|is\s+0|remaining\s*[:=]\s*0)|go\s+usage\s+limit\s+(?:reached|exceeded)|shared\s+quota\s+(?:exhausted|exceeded|depleted))\b/i;

const EXPLICIT_ALLOWANCE_ZERO_RE =
  /\bopencode\.allowance\b.{0,40}\b(?:remaining["']?\s*[:=]\s*0|left["']?\s*[:=]\s*0|status["']?\s*[:=]\s*["']?(?:exhausted|depleted|exceeded))\b/i;

const TRANSIENT_NETWORK_RE =
  /\b(?:econnreset|etimedout|econnrefused|enotfound|socket\s+hang\s+up|network\s+(?:error|timeout|glitch)|fetch\s+failed|service\s+unavailable|temporarily\s+unavailable|overloaded)\b/i;

function extractResetFromText(text: string, nowMs: number): number | undefined {
  const m = text.match(/\b(?:resets?\s+(?:at|on)|reset[_ ]?at)\s*[:=]?\s*(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)/i);
  if (m?.[1]) return parseResetTimestampMs(m[1], nowMs);
  return undefined;
}

export function createOpenCodeGoQuotaAdapter(): ProviderQuotaAdapter {
  return {
    id: OPENCODE_GO_ADAPTER_ID,

    matches(ctx: QuotaContext): boolean {
      const pid = ctx.providerId.trim().toLowerCase();
      return pid === "opencode-go" || pid.startsWith("opencode-go-") || pid.startsWith("opencode-go:") || pid === "opencode";
    },

    classifyError(ctx: QuotaContext, rawErr: unknown): QuotaObservation | null {
      const observedAtMs = ctx.nowMs ?? Date.now();
      const chain = extractErrorChain(rawErr, observedAtMs);
      const combined = chain.messages.join(" | ");
      const sanitizedReason = sanitizeQuotaText(combined || "opencode_go_error");

      // 1) 结构化配额/allowance 检查（优先级高于外层 HTTP 500 或 RPC 包装）。
      let structuredMatch: ExtractedAllowanceDetails | null = null;
      let fallbackResetAtMs: number | undefined;
      for (const obj of chain.rawObjects) {
        if (fallbackResetAtMs === undefined) {
          fallbackResetAtMs = readResetMs(obj, observedAtMs);
        }
        const details = extractAllowanceFromObject(obj, observedAtMs);
        if (details && details.exhausted) {
          structuredMatch = details;
          break;
        }
      }

      // 2) 明确文本匹配（含外层 500 / RPC 包装内的周额度耗尽或 opencode.allowance 用尽）。
      const textMatched =
        EXPLICIT_WEEKLY_QUOTA_RE.test(combined) ||
        EXPLICIT_ALLOWANCE_ZERO_RE.test(combined);

      if (structuredMatch || textMatched) {
        const resetAtMs =
          structuredMatch?.resetAtMs ??
          fallbackResetAtMs ??
          extractResetFromText(combined, observedAtMs);
        const unit =
          structuredMatch?.unit ??
          (/opencode\.allowance/i.test(combined) ? "opencode.allowance" : undefined);
        const source =
          structuredMatch?.source ??
          (/opencode\.allowance/i.test(combined) ? "opencode.allowance" : "opencode-go");

        return {
          category: "shared_quota_exhausted",
          sharedQuotaScopeId: defaultQuotaScopeId(ctx),
          providerId: ctx.providerId,
          ...(ctx.modelId ? { modelId: ctx.modelId } : {}),
          ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
          ...(resetAtMs !== undefined ? { resetAtMs } : {}),
          ...(unit ? { unit } : {}),
          ...(structuredMatch?.used !== undefined ? { used: structuredMatch.used } : {}),
          ...(structuredMatch?.limit !== undefined ? { limit: structuredMatch.limit } : {}),
          source,
          sanitizedReason,
          observedAtMs,
        };
      }

      // 3) 鉴权失败：不连带冻结无关账号。
      const generic = classifyGenericQuotaError(ctx, rawErr);
      if (generic.category === "auth_invalid") {
        return { ...generic, source: "opencode-go" };
      }

      // 4) 短时 429 / 网络抖动 → transient_rate_limit（绝不误标周额度耗尽）。
      if (generic.category === "transient_rate_limit") {
        return { ...generic, source: "opencode-go" };
      }
      if (TRANSIENT_NETWORK_RE.test(combined)) {
        return {
          category: "transient_rate_limit",
          providerId: ctx.providerId,
          ...(ctx.modelId ? { modelId: ctx.modelId } : {}),
          ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
          ...(chain.retryAfterMs !== undefined ? { retryAfterMs: chain.retryAfterMs } : {}),
          source: "opencode-go",
          sanitizedReason,
          observedAtMs,
        };
      }

      // 5) 普通外层 500 或未能识别的错误 → 如实返回 unknown。
      return { ...generic, source: "opencode-go" };
    },

    parseUsageHeaderOrBody(ctx: QuotaContext, payload: unknown): QuotaUsageSnapshot | null {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
      const observedAtMs = ctx.nowMs ?? Date.now();
      const details = extractAllowanceFromObject(payload as Record<string, unknown>, observedAtMs);
      if (!details) return null;
      return {
        sharedQuotaScopeId: defaultQuotaScopeId(ctx),
        providerId: ctx.providerId,
        ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
        ...(details.unit ? { unit: details.unit } : {}),
        ...(details.used !== undefined ? { used: details.used } : {}),
        ...(details.limit !== undefined ? { limit: details.limit } : {}),
        ...(details.remaining !== undefined ? { remaining: details.remaining } : {}),
        ...(details.resetAtMs !== undefined ? { resetAtMs: details.resetAtMs } : {}),
        ...(details.source ? { source: details.source } : {}),
        observedAtMs,
      };
    },
  };
}
