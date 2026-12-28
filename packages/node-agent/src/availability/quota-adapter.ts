/**
 * U07 · F-01 供应商配额与服务可用性统一适配协议（ProviderQuotaAdapter）。
 *
 * 架构底线：
 * - 核心调度器与本协议文件严禁硬编码任何单个厂商的专有字段或配额文案；
 * - 具体厂商逻辑（如 OpenCode Go 的 `opencode.allowance`）必须在 `adapters/` 下实现；
 * - 所有对外错误摘要必须经 `sanitizeQuotaText` 脱敏，绝不泄露明文密钥或令牌；
 * - 绝不把单次通用 HTTP 429 或外层 HTTP 500 误判为 `shared_quota_exhausted`。
 */

export type QuotaErrorCategory =
  | "shared_quota_exhausted"
  | "transient_rate_limit"
  | "auth_invalid"
  | "unknown";

export interface QuotaContext {
  providerId: string;
  modelId?: string;
  accountId?: string;
  /** 凭据的非可逆短哈希指纹（严禁传入明文 API Key / OAuth Token）。 */
  credentialFingerprint?: string;
  /** 若调用方已知共享配额域 ID，可直接透传。 */
  sharedQuotaScopeId?: string;
  nowMs?: number;
}

export interface QuotaObservation {
  category: QuotaErrorCategory;
  sharedQuotaScopeId?: string;
  providerId: string;
  modelId?: string;
  accountId?: string;
  resetAtMs?: number;
  retryAfterMs?: number;
  unit?: string;
  used?: number;
  limit?: number;
  source?: string;
  sanitizedReason: string;
  observedAtMs: number;
}

export interface QuotaUsageSnapshot {
  sharedQuotaScopeId?: string;
  providerId: string;
  accountId?: string;
  unit?: string;
  used?: number;
  limit?: number;
  remaining?: number;
  resetAtMs?: number;
  source?: string;
  observedAtMs: number;
}

export interface ProviderQuotaAdapter {
  readonly id: string;
  matches(ctx: QuotaContext): boolean;
  classifyError(ctx: QuotaContext, rawErr: unknown): QuotaObservation | null;
  parseUsageHeaderOrBody?(ctx: QuotaContext, payload: unknown): QuotaUsageSnapshot | null;
}

export interface ExtractedErrorChain {
  messages: string[];
  statusCodes: number[];
  retryAfterMs?: number;
  rawObjects: Record<string, unknown>[];
}

const MAX_SANITIZED_REASON_LEN = 320;
const MAX_CHAIN_DEPTH = 6;

/** 错误文本脱敏：剥离 API Key / Bearer / Token / Secret 形态并限制长度。 */
export function sanitizeQuotaText(text: string): string {
  const cleaned = text
    .replace(/\b(sk-[A-Za-z0-9_-]{4,})\b/g, "[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi, "$1[REDACTED]")
    .replace(/\b((?:api[_-]?key|authorization|token|secret|password|x-api-key)["'=:\s]+)([^\s&,;}]{4,})/gi, "$1[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= MAX_SANITIZED_REASON_LEN) return cleaned;
  return `${cleaned.slice(0, MAX_SANITIZED_REASON_LEN - 1)}…`;
}

/** 根据供应商与账号/凭据指纹构造隔离的默认配额域 ID（绝不跨独立账号共享）。 */
export function defaultQuotaScopeId(ctx: QuotaContext): string {
  if (ctx.sharedQuotaScopeId && ctx.sharedQuotaScopeId.trim().length > 0) {
    return ctx.sharedQuotaScopeId.trim();
  }
  const provider = ctx.providerId.trim().toLowerCase();
  const accountPart = ctx.accountId?.trim()
    ? `acct:${ctx.accountId.trim()}`
    : ctx.credentialFingerprint?.trim()
      ? `cred:${ctx.credentialFingerprint.trim()}`
      : "default";
  return `${provider}:${accountPart}`;
}

function getHeaderValue(headers: unknown, targetName: string): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  const lower = targetName.toLowerCase();
  if (typeof (headers as { get?: unknown }).get === "function") {
    const val = (headers as { get(name: string): unknown }).get(lower);
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === lower) {
      if (typeof v === "string" && v.trim().length > 0) return v.trim();
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
    }
  }
  return undefined;
}

/** 解析 Retry-After（支持秒数、HTTP-date 或 retry-after-ms）。绝不伪造返回值。 */
export function parseRetryAfterMs(source: unknown, nowMs: number): number | undefined {
  if (source === null || source === undefined) return undefined;
  if (typeof source === "number" && Number.isFinite(source) && source >= 0) {
    return Math.round(source * 1000);
  }
  if (typeof source === "string") {
    const trimmed = source.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const secs = Number(trimmed);
      return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1000) : undefined;
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      return Math.max(0, parsedDate - nowMs);
    }
    return undefined;
  }
  if (typeof source === "object") {
    const obj = source as Record<string, unknown>;
    const msHeader = getHeaderValue(obj.headers ?? obj, "retry-after-ms");
    if (msHeader && /^\d+(?:\.\d+)?$/.test(msHeader)) {
      const ms = Number(msHeader);
      if (Number.isFinite(ms) && ms >= 0) return Math.round(ms);
    }
    const raHeader = getHeaderValue(obj.headers ?? obj, "retry-after");
    if (raHeader) return parseRetryAfterMs(raHeader, nowMs);
    if (typeof obj.retryAfterMs === "number" && Number.isFinite(obj.retryAfterMs) && obj.retryAfterMs >= 0) {
      return Math.round(obj.retryAfterMs);
    }
    if (typeof obj.retry_after_ms === "number" && Number.isFinite(obj.retry_after_ms) && obj.retry_after_ms >= 0) {
      return Math.round(obj.retry_after_ms);
    }
    if (obj.retryAfter !== undefined) return parseRetryAfterMs(obj.retryAfter, nowMs);
    if (obj.retry_after !== undefined) return parseRetryAfterMs(obj.retry_after, nowMs);
  }
  return undefined;
}

/** 仅解析服务端明确给出的重置时间戳（ISO 字符串 / epoch ms / epoch s）。缺失时返回 undefined。 */
export function parseResetTimestampMs(value: unknown, _nowMs: number): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // 1e12 以上按毫秒时间戳，1e9~1e12 按秒级 Unix 时间戳；更小值无法确认为绝对时刻，不猜测。
    if (value >= 1e12) return Math.round(value);
    if (value >= 1e9) return Math.round(value * 1000);
    return undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^\d{10,16}$/.test(trimmed)) {
      const num = Number(trimmed);
      return parseResetTimestampMs(num, _nowMs);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  }
  return undefined;
}

function tryParseEmbeddedJsonObjects(text: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        found.push(parsed as Record<string, unknown>);
      }
      return found;
    } catch {
      /* 继续尝试提取内嵌 JSON 片段 */
    }
  }
  // 从外层 RPC / HTTP 500 错误串里提取内嵌 JSON 对象（最多取前 3 段，避免病态输入）。
  let searchFrom = 0;
  for (let count = 0; count < 3 && searchFrom < text.length; count++) {
    const start = text.indexOf("{", searchFrom);
    if (start === -1) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === "\"") {
          inString = false;
        }
        continue;
      }
      if (ch === "\"") {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) break;
    const slice = text.slice(start, end + 1);
    try {
      const parsed = JSON.parse(slice) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        found.push(parsed as Record<string, unknown>);
      }
    } catch {
      /* 忽略非 JSON 花括号片段 */
    }
    searchFrom = end + 1;
  }
  return found;
}

function collectStatusCodes(value: Record<string, unknown>, out: number[]): void {
  for (const key of ["status", "statusCode", "status_code", "httpStatus", "http_status"]) {
    const v = value[key];
    if (typeof v === "number" && Number.isInteger(v) && v >= 100 && v <= 599) {
      if (!out.includes(v)) out.push(v);
    } else if (typeof v === "string" && /^[1-5]\d\d$/.test(v.trim())) {
      const n = Number(v.trim());
      if (!out.includes(n)) out.push(n);
    }
  }
}

function collectMessageStatusCodes(msg: string, out: number[]): void {
  const re = /\b(?:HTTP|status(?:\s+code)?)\s*[:=]?\s*([45]\d\d)\b/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(msg)) !== null) {
    const code = Number(match[1]);
    if (!out.includes(code)) out.push(code);
  }
}

/** 遍历错误链（含 `Error.cause`、嵌套对象与消息内嵌 JSON），提取脱敏分类所需事实。 */
export function extractErrorChain(rawErr: unknown, nowMs = Date.now()): ExtractedErrorChain {
  const messages: string[] = [];
  const statusCodes: number[] = [];
  const rawObjects: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  let retryAfterMs: number | undefined;

  const pushMessage = (msg: string): void => {
    const trimmed = msg.trim();
    if (!trimmed) return;
    if (!messages.includes(trimmed)) messages.push(trimmed);
    collectMessageStatusCodes(trimmed, statusCodes);
    for (const embedded of tryParseEmbeddedJsonObjects(trimmed)) {
      visit(embedded, MAX_CHAIN_DEPTH);
    }
  };

  const visit = (node: unknown, depth: number): void => {
    if (node === null || node === undefined || depth < 0) return;
    if (typeof node === "string") {
      pushMessage(node);
      return;
    }
    if (typeof node !== "object") {
      pushMessage(String(node));
      return;
    }
    if (seen.has(node)) return;
    seen.add(node);

    if (node instanceof Error) {
      if (node.message) pushMessage(node.message);
      if (node.cause !== undefined) visit(node.cause, depth - 1);
    }

    const rec = node as Record<string, unknown>;
    rawObjects.push(rec);
    collectStatusCodes(rec, statusCodes);
    if (retryAfterMs === undefined) {
      retryAfterMs = parseRetryAfterMs(rec, nowMs);
    }

    for (const strKey of ["message", "errorMessage", "error_message", "detail", "reason", "code", "type"]) {
      const v = rec[strKey];
      if (typeof v === "string") pushMessage(v);
    }
    for (const nestedKey of ["cause", "error", "inner", "response", "body", "data", "details"]) {
      if (rec[nestedKey] !== undefined) visit(rec[nestedKey], depth - 1);
    }
  };

  visit(rawErr, MAX_CHAIN_DEPTH);
  return {
    messages,
    statusCodes,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    rawObjects,
  };
}

/**
 * 通用兜底分类器（零厂商字段硬编码）：
 * - 401/403 或明确认证错误 → `auth_invalid`
 * - 429 或明确短时限流 → `transient_rate_limit`（绝不误判为周额度耗尽）
 * - 其余（含普通外层 HTTP 500） → `unknown`
 */
export function classifyGenericQuotaError(ctx: QuotaContext, rawErr: unknown): QuotaObservation {
  const observedAtMs = ctx.nowMs ?? Date.now();
  const chain = extractErrorChain(rawErr, observedAtMs);
  const combined = chain.messages.join(" | ");
  const sanitizedReason = sanitizeQuotaText(combined || "unknown_error");

  const isAuthInvalid =
    chain.statusCodes.includes(401) ||
    chain.statusCodes.includes(403) ||
    /\b(?:invalid[_ ]?api[_ ]?key|unauthorized|authentication\s+failed|invalid\s+x-api-key|forbidden|permission[_ ]?denied|invalid\s+token)\b/i.test(
      combined,
    );

  if (isAuthInvalid) {
    return {
      category: "auth_invalid",
      providerId: ctx.providerId,
      ...(ctx.modelId ? { modelId: ctx.modelId } : {}),
      ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
      source: "generic",
      sanitizedReason,
      observedAtMs,
    };
  }

  const isRateLimit =
    chain.statusCodes.includes(429) ||
    /\b(?:rate[_ ]?limit(?:ed)?|too\s+many\s+requests|throttl(?:ed|ing))\b/i.test(combined);

  if (isRateLimit) {
    return {
      category: "transient_rate_limit",
      providerId: ctx.providerId,
      ...(ctx.modelId ? { modelId: ctx.modelId } : {}),
      ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
      ...(chain.retryAfterMs !== undefined ? { retryAfterMs: chain.retryAfterMs } : {}),
      source: "generic",
      sanitizedReason,
      observedAtMs,
    };
  }

  return {
    category: "unknown",
    providerId: ctx.providerId,
    ...(ctx.modelId ? { modelId: ctx.modelId } : {}),
    ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
    source: "generic",
    sanitizedReason,
    observedAtMs,
  };
}
