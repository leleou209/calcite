/**
 * @calcite/contract —— 统一密钥脱敏与运行时字面量擦除引擎（Wave B · QA-2 单一真相源）。
 *
 * 铁律：
 * - 零 Node 专属依赖（浏览器与服务端共用）；
 * - 统一覆盖主流服务商前缀（OpenAI / DeepSeek / Anthropic / Google / GitHub / HuggingFace /
 *   AWS / Slack / Stripe / Notion / Telegram / PEM 私钥）、Bearer/Header/URL Query 参数，
 *   以及运行时动态登记的明文凭据字面量（如 `auth.json`、`AssistantSecretVaultStore`）；
 * - 绝不打印或回传明文密钥；忽略长度 < 8 或明显占位符的短串，避免误伤正常日志。
 */

export const SECRET_REDACTED = "[REDACTED]";
export const MIN_RUNTIME_SECRET_LENGTH = 8;
const MAX_RUNTIME_SECRETS = 512;

export type SecretRedactionStyle = "replace" | "prefix_mask" | "audit_mask";

export interface SecretPrefixRule {
  readonly id: string;
  readonly provider: string;
  readonly label: string;
  readonly tags: readonly string[];
  readonly pattern: RegExp;
}

export interface RedactTextOptions {
  /**
   * 脱敏风格：
   * - `replace`（默认）：统一替换为 `[REDACTED]`（保留键值/Query 前缀）；
   * - `prefix_mask`：兼容 `redactErrorSecrets`（`Bearer ***`、`sk-a***`、`api_key=***`）；
   * - `audit_mask`：兼容 `RedactionEngine`（`sk-a***90` 保留前 4 后 2）。
   */
  style?: SecretRedactionStyle;
  /** 仅针对本次调用额外抹除的字面量密钥（绝不落入全局表）。 */
  extraLiterals?: readonly string[];
}

export interface RedactTextResult {
  text: string;
  redacted: boolean;
}

const PLACEHOLDER_LITERAL_RE =
  /^(?:x{4,}|0{4,}|1{4,}|a{4,}|\*{3,}|(?:your|my|test|demo|example|sample|dummy|fake)[_-]?(?:api[_-]?key|access[_-]?key|secret[_-]?key|auth[_-]?token|access[_-]?token|token|secret|key|password|value|here)?|placeholder(?:[_-]?[a-z0-9]+)?|redacted|changeme|replace[_-]?me|insert[_-]?here|token[_-]?here|secret[_-]?here|api[_-]?key|\[redacted\])$/i;

/**
 * 统一强前缀凭据规则表（与 `secret-detector.ts`、`RedactionEngine`、`diagnostics.ts` 同源）。
 * 规则按特异度从高到低排列，通用 `sk-` 排在最后。
 */
export const SECRET_PREFIX_RULES: readonly SecretPrefixRule[] = [
  {
    id: "private-key",
    provider: "private-key",
    label: "Private Key Block",
    tags: ["crypto", "private-key"],
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  {
    id: "anthropic",
    provider: "anthropic",
    label: "Anthropic API Key",
    tags: ["llm", "anthropic", "api-key"],
    pattern: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{16,}\b/g,
  },
  {
    id: "openai-scoped",
    provider: "openai",
    label: "OpenAI API Key",
    tags: ["llm", "openai", "api-key"],
    pattern: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{16,}\b/g,
  },
  {
    id: "google",
    provider: "google",
    label: "Google / Gemini API Key",
    tags: ["llm", "google", "gemini", "api-key"],
    pattern: /\bAIza[0-9A-Za-z_-]{16,}\b/g,
  },
  {
    id: "github",
    provider: "github",
    label: "GitHub Access Token",
    tags: ["vcs", "github", "token"],
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g,
  },
  {
    id: "slack",
    provider: "slack",
    label: "Slack Token",
    tags: ["chat", "slack", "token"],
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  },
  {
    id: "huggingface",
    provider: "huggingface",
    label: "HuggingFace Token",
    tags: ["ml", "huggingface", "token"],
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/g,
  },
  {
    id: "stripe",
    provider: "stripe",
    label: "Stripe Secret Key",
    tags: ["payment", "stripe", "api-key"],
    pattern: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
  },
  {
    id: "aws",
    provider: "aws",
    label: "AWS Access Key ID",
    tags: ["cloud", "aws", "access-key"],
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    id: "notion",
    provider: "notion",
    label: "Notion Integration Token",
    tags: ["productivity", "notion", "token"],
    pattern: /\bntn_[0-9A-Za-z]{24,}\b/g,
  },
  {
    id: "telegram",
    provider: "telegram",
    label: "Telegram Bot Token",
    tags: ["chat", "telegram", "bot-token"],
    pattern: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/g,
  },
  {
    id: "openai-compatible",
    provider: "openai-compatible",
    label: "API Secret Key",
    tags: ["llm", "api-key"],
    pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  },
];

/** Bearer 鉴权头正则。 */
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi;

/** URL Query 参数中的敏感键（`?key=`、`&api_key=`、`?access_token=` 等）。 */
const QUERY_SECRET_RE =
  /([?&](?:key|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|token|secret)=)([^&\s#"']{6,})/gi;

/** 常见 Header / 键值对中的敏感值（含 `x-goog-api-key`、`x-api-key`、`api_key` 等）。 */
const KV_SECRET_RE =
  /(\b(?:x-goog-api-key|x-api-key|api[_-]?key|access[_-]?token|secret[_-]?key|auth[_-]?token|client[_-]?secret|authorization)["']?\s*[:=]\s*["']?)([A-Za-z0-9._~+/=-]{8,})/gi;

function isAcceptableRuntimeSecret(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < MIN_RUNTIME_SECRET_LENGTH) return false;
  if (PLACEHOLDER_LITERAL_RE.test(trimmed)) return false;
  if (trimmed.includes("***") || trimmed.includes(SECRET_REDACTED)) return false;
  const uniqueChars = new Set(trimmed.toLowerCase()).size;
  if (uniqueChars <= 3) return false;
  return true;
}

function formatTokenReplacement(match: string, style: SecretRedactionStyle): string {
  if (style === "replace") {
    return SECRET_REDACTED;
  }
  if (style === "audit_mask") {
    if (match.length <= 8) return SECRET_REDACTED;
    return `${match.slice(0, 4)}***${match.slice(-2)}`;
  }
  // prefix_mask（兼容 redactErrorSecrets）
  return match.length <= 6 ? "***" : `${match.slice(0, 4)}***`;
}

function formatBearerReplacement(match: string, style: SecretRedactionStyle): string {
  if (style === "audit_mask") {
    return formatTokenReplacement(match, "audit_mask");
  }
  if (style === "prefix_mask") {
    return "Bearer ***";
  }
  return `Bearer ${SECRET_REDACTED}`;
}

function formatKvValueReplacement(style: SecretRedactionStyle): string {
  return style === "prefix_mask" ? "***" : SECRET_REDACTED;
}

function replaceAllLiteral(text: string, literal: string, replacement: string): { text: string; hit: boolean } {
  if (!literal || !text.includes(literal)) {
    return { text, hit: false };
  }
  return { text: text.split(literal).join(replacement), hit: true };
}

export class SecretRedactor {
  private readonly runtimeSecrets = new Map<string, string | undefined>();
  private sortedLiteralsCache: string[] | null = null;

  /**
   * 登记运行时已知明文凭据（如 `auth.json`、`AssistantSecretVaultStore` 解析出的密钥）。
   * 仅存内存供脱敏替换，严禁序列化或日志打印；长度 < 8 或占位符自动忽略。
   */
  registerRuntimeSecret(value: string, label?: string): boolean {
    if (typeof value !== "string") return false;
    const trimmed = value.trim();
    if (!isAcceptableRuntimeSecret(trimmed)) return false;
    if (!this.runtimeSecrets.has(trimmed) && this.runtimeSecrets.size >= MAX_RUNTIME_SECRETS) {
      const oldestKey = this.runtimeSecrets.keys().next().value;
      if (oldestKey !== undefined) this.runtimeSecrets.delete(oldestKey);
    }
    this.runtimeSecrets.set(trimmed, label);
    this.sortedLiteralsCache = null;
    return true;
  }

  unregisterRuntimeSecret(value: string): boolean {
    if (typeof value !== "string") return false;
    const removed = this.runtimeSecrets.delete(value.trim());
    if (removed) this.sortedLiteralsCache = null;
    return removed;
  }

  clearRuntimeSecrets(): void {
    this.runtimeSecrets.clear();
    this.sortedLiteralsCache = null;
  }

  getRuntimeSecretCount(): number {
    return this.runtimeSecrets.size;
  }

  private getSortedLiterals(extraLiterals?: readonly string[]): string[] {
    if (!this.sortedLiteralsCache) {
      this.sortedLiteralsCache = [...this.runtimeSecrets.keys()].sort((a, b) => b.length - a.length);
    }
    if (!extraLiterals || extraLiterals.length === 0) {
      return this.sortedLiteralsCache;
    }
    const merged = new Set<string>(this.sortedLiteralsCache);
    for (const raw of extraLiterals) {
      if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (isAcceptableRuntimeSecret(trimmed)) merged.add(trimmed);
      }
    }
    return [...merged].sort((a, b) => b.length - a.length);
  }

  /** 对任意文本执行前缀规则 + Bearer/Query/Header + 运行时字面量全链路脱敏。 */
  redactText(input: string, opts: RedactTextOptions = {}): RedactTextResult {
    if (typeof input !== "string" || input.length === 0) {
      return { text: input, redacted: false };
    }
    const style: SecretRedactionStyle = opts.style ?? "replace";
    let out = input;
    let redacted = false;

    // 1. 强前缀凭据规则（优先匹配，保留 prefix_mask / audit_mask 精确形态）
    for (const rule of SECRET_PREFIX_RULES) {
      const re = new RegExp(rule.pattern.source, rule.pattern.flags);
      out = out.replace(re, (m) => {
        redacted = true;
        return formatTokenReplacement(m, style);
      });
    }

    // 2. Bearer 鉴权头
    out = out.replace(BEARER_RE, (m) => {
      redacted = true;
      return formatBearerReplacement(m, style);
    });

    // 3. URL Query 参数（?key= / &api_key= / &token= 等）
    const kvRep = formatKvValueReplacement(style);
    out = out.replace(QUERY_SECRET_RE, (full, prefix: string, val: string) => {
      if (val.includes("***") || val.includes(SECRET_REDACTED)) return full;
      redacted = true;
      return `${prefix}${kvRep}`;
    });

    // 4. Header / 键值对（x-goog-api-key / x-api-key / api_key / authorization 等）
    out = out.replace(KV_SECRET_RE, (full, prefix: string, val: string) => {
      if (val.includes("***") || val.includes(SECRET_REDACTED)) return full;
      // 已脱敏过的 `Bearer ***` / `Bearer [REDACTED]` 不重复改写
      if (/^bearer$/i.test(val)) return full;
      redacted = true;
      return `${prefix}${kvRep}`;
    });

    // 5. 运行时登记字面量密钥（兜底无标准前缀的自定义密钥与 URL 编码形态）
    const literals = this.getSortedLiterals(opts.extraLiterals);
    if (literals.length > 0) {
      for (const literal of literals) {
        const direct = replaceAllLiteral(out, literal, SECRET_REDACTED);
        if (direct.hit) {
          out = direct.text;
          redacted = true;
        }
        try {
          const encoded = encodeURIComponent(literal);
          if (encoded !== literal) {
            const encRes = replaceAllLiteral(out, encoded, SECRET_REDACTED);
            if (encRes.hit) {
              out = encRes.text;
              redacted = true;
            }
          }
        } catch {
          /* ignore malformed surrogate */
        }
      }
    }

    return { text: out, redacted };
  }

  /** 递归脱敏任意 JSON / 事件载荷对象（带循环引用与深度保护）。 */
  redactObject<T>(
    input: T,
    opts: RedactTextOptions & { maxDepth?: number; keyBlacklist?: ReadonlySet<string> } = {},
  ): { value: T; redacted: boolean } {
    const maxDepth = opts.maxDepth ?? 20;
    const state = { redacted: false };
    const seen = new WeakSet<object>();

    const walk = (val: unknown, depth: number): unknown => {
      if (val === null || val === undefined) return val;
      if (typeof val === "string") {
        const res = this.redactText(val, opts);
        if (res.redacted) state.redacted = true;
        return res.text;
      }
      if (typeof val !== "object") return val;
      if (depth > maxDepth) return val;
      const obj = val as object;
      if (seen.has(obj)) return "[Circular]";
      seen.add(obj);
      try {
        if (Array.isArray(val)) {
          let changed = false;
          const mapped = val.map((item) => {
            const next = walk(item, depth + 1);
            if (next !== item) changed = true;
            return next;
          });
          return changed ? mapped : val;
        }
        let changed = false;
        const out: Record<string, unknown> = {};
        for (const [k, child] of Object.entries(val as Record<string, unknown>)) {
          const normKey = k.toLowerCase().replace(/[_\-\s]/g, "");
          if (opts.keyBlacklist?.has(normKey)) {
            state.redacted = true;
            changed = true;
            out[k] = SECRET_REDACTED;
          } else {
            const next = walk(child, depth + 1);
            if (next !== child) changed = true;
            out[k] = next;
          }
        }
        return changed ? out : val;
      } finally {
        seen.delete(obj);
      }
    };

    const value = walk(input, 0) as T;
    return { value, redacted: state.redacted };
  }
}

const globalSecretRedactor = new SecretRedactor();

/** 获取全进程共享的单一密钥脱敏引擎。 */
export function getGlobalSecretRedactor(): SecretRedactor {
  return globalSecretRedactor;
}

/** 向全局密钥脱敏引擎登记运行时明文密钥（忽略短于 8 字符或占位符）。 */
export function registerRuntimeSecret(value: string, label?: string): boolean {
  return globalSecretRedactor.registerRuntimeSecret(value, label);
}

/** 使用全局密钥脱敏引擎脱敏文本（默认替换为 `[REDACTED]`）。 */
export function redactSecrets(text: string, opts?: RedactTextOptions): string {
  return globalSecretRedactor.redactText(text, opts).text;
}
