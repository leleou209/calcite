/**
 * @calcite/copilot/vault —— 自动密钥检测、平台/标签自动标注与脱敏掩码引擎。
 *
 * 铁律：
 * - 精准识别常见服务商密钥与显式键值/口述密钥，同时过滤示例占位符（your_api_key / sk-xxx / REDACTED 等）防误报；
 * - 生成脱敏掩码与稳定 SHA-256 指纹，供全局密钥库去重与对话自动脱敏替换。
 */
import { createHash } from "node:crypto";
import { SECRET_PREFIX_RULES } from "@calcite/contract";

export interface DetectedSecretCandidate {
  /** 原始明文密钥（仅在入库加密阶段短暂存在于内存，严禁写入日志或对话历史）。 */
  rawValue: string;
  /** 匹配在原文中的起止索引。 */
  start: number;
  end: number;
  /** 脱敏掩码（如 sk-p****9f2a）。 */
  maskedValue: string;
  /** SHA-256 指纹前缀（16 hex），用于去重。 */
  fingerprint: string;
  /** 自动识别的服务商/平台标识（如 openai / anthropic / google / github / deepseek / custom）。 */
  provider: string;
  /** 自动生成的易读名称（如 "OpenAI API Key"）。 */
  suggestedName: string;
  /** 自动标注的语义标签。 */
  tags: string[];
  /** 检测置信度：prefix = 强格式前缀命中；contextual = 结合上下文键名/口述语义命中。 */
  confidence: "prefix" | "contextual";
}

export interface CapturedSecretAnnotation {
  id: string;
  name: string;
  provider: string;
  tags: string[];
  maskedValue: string;
  fingerprint: string;
  created: boolean;
}

const PLACEHOLDER_RE =
  /^(?:x{4,}|0{4,}|1{4,}|a{4,}|\*{3,}|your[_-]?|my[_-]?|test[_-]?|demo[_-]?|example[_-]?|sample[_-]?|dummy[_-]?|fake[_-]?|placeholder|redacted|changeme|replace[_-]?me|insert[_-]?here|token[_-]?here|secret[_-]?here|api[_-]?key)/i;

export function fingerprintSecret(rawValue: string): string {
  return createHash("sha256").update(rawValue, "utf8").digest("hex").slice(0, 16);
}

export function maskSecret(rawValue: string): string {
  const s = rawValue.trim();
  if (s.length <= 6) return "****";
  if (s.length <= 12) return `${s.slice(0, 2)}****${s.slice(-2)}`;
  const prefixLen = s.startsWith("sk-ant-")
    ? 7
    : s.startsWith("sk-proj-")
      ? 8
      : s.startsWith("github_pat_")
        ? 11
        : s.startsWith("AIza") || s.startsWith("ghp_") || s.startsWith("xoxb-") || s.startsWith("xoxp-")
          ? 5
          : 4;
  return `${s.slice(0, prefixLen)}****${s.slice(-4)}`;
}

const BODY_PLACEHOLDER_RE =
  /^(?:x{4,}|0{4,}|1{4,}|a{4,}|\*{3,}|your[_-]|my[_-]|example|sample|dummy|fake|placeholder|redacted|changeme|replace[_-]?me|insert[_-]?here|token[_-]?here|secret[_-]?here)/i;

function isLikelyPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 12) return true;
  if (PLACEHOLDER_RE.test(trimmed)) return true;
  const body = trimmed.replace(/^(?:sk-ant-api\d{2}-|sk-ant-|sk-proj-|sk-svcacct-|sk-admin-|github_pat_|(?:sk|pk|rk|hf|gh[pousr]|ntn|xox[baprs])[_-])/i, "");
  if (body.length < 8 || BODY_PLACEHOLDER_RE.test(body)) return true;
  if (/^(?:sk|pk|rk|hf|ghp|ntn|xoxb)[_-]?[xX*\.]{4,}$/.test(trimmed)) return true;
  if (/^(?:https?:\/\/|file:\/\/|\/|[a-zA-Z]:\\)/.test(trimmed)) return true;
  if (/\.\.\.|…|<[^>]+>|\{\{[^}]+\}\}/.test(trimmed)) return true;
  const uniqueChars = new Set(trimmed.toLowerCase()).size;
  if (uniqueChars <= 4) return true;
  return false;
}

interface ProviderRule {
  provider: string;
  label: string;
  tags: readonly string[];
  regex: RegExp;
}

/**
 * 与 `@calcite/contract` 的 `SECRET_PREFIX_RULES` 同源派生，彻底消除正则漂移。
 * 保留 `private-key` 以外的全部 API Key / Token 前缀规则，并结合 `isLikelyPlaceholder` 防误报。
 */
const PREFIX_RULES: readonly ProviderRule[] = SECRET_PREFIX_RULES.filter(
  (rule) => rule.id !== "private-key",
).map((rule) => ({
  provider: rule.provider,
  label: rule.label,
  tags: rule.tags,
  regex: new RegExp(rule.pattern.source, rule.pattern.flags.includes("g") ? rule.pattern.flags : `${rule.pattern.flags}g`),
}));

const CONTEXT_PROVIDER_HINTS: ReadonlyArray<{
  pattern: RegExp;
  provider: string;
  label: string;
  tags: string[];
}> = [
  { pattern: /deepseek/i, provider: "deepseek", label: "DeepSeek API Key", tags: ["llm", "deepseek", "api-key"] },
  { pattern: /gemini|google/i, provider: "google", label: "Google / Gemini API Key", tags: ["llm", "google", "gemini", "api-key"] },
  { pattern: /openai|gpt|codex/i, provider: "openai", label: "OpenAI API Key", tags: ["llm", "openai", "api-key"] },
  { pattern: /anthropic|claude/i, provider: "anthropic", label: "Anthropic API Key", tags: ["llm", "anthropic", "api-key"] },
  { pattern: /openrouter/i, provider: "openrouter", label: "OpenRouter API Key", tags: ["llm", "openrouter", "api-key"] },
  { pattern: /siliconflow|硅基/i, provider: "siliconflow", label: "SiliconFlow API Key", tags: ["llm", "siliconflow", "api-key"] },
  { pattern: /moonshot|kimi/i, provider: "moonshot", label: "Moonshot / Kimi API Key", tags: ["llm", "moonshot", "api-key"] },
  { pattern: /qwen|dashscope|通义|百炼/i, provider: "dashscope", label: "DashScope / Qwen API Key", tags: ["llm", "dashscope", "api-key"] },
  { pattern: /zhipu|glm|智谱/i, provider: "zhipu", label: "Zhipu GLM API Key", tags: ["llm", "zhipu", "api-key"] },
  { pattern: /volc|ark|doubao|豆包|火山/i, provider: "volcengine", label: "Volcengine Ark API Key", tags: ["llm", "volcengine", "api-key"] },
  { pattern: /github/i, provider: "github", label: "GitHub Token", tags: ["vcs", "github", "token"] },
  { pattern: /gitlab/i, provider: "gitlab", label: "GitLab Token", tags: ["vcs", "gitlab", "token"] },
  { pattern: /notion/i, provider: "notion", label: "Notion Token", tags: ["productivity", "notion", "token"] },
  { pattern: /feishu|lark|飞书/i, provider: "feishu", label: "Feishu / Lark Secret", tags: ["chat", "feishu", "secret"] },
  { pattern: /dingtalk|钉钉/i, provider: "dingtalk", label: "DingTalk Secret", tags: ["chat", "dingtalk", "secret"] },
  { pattern: /webhook/i, provider: "webhook", label: "Webhook Secret", tags: ["automation", "webhook", "secret"] },
  { pattern: /mcp/i, provider: "mcp", label: "MCP Service Secret", tags: ["mcp", "secret"] },
];

const ENV_TAG_HINTS: ReadonlyArray<{ pattern: RegExp; tag: string }> = [
  { pattern: /(?:生产|正式|线上|\bprod(?:uction)?\b)/i, tag: "prod" },
  { pattern: /(?:预发|灰度|\bstaging\b)/i, tag: "staging" },
  { pattern: /(?:测试|开发|本地|\bdev(?:elopment)?\b|\btest\b)/i, tag: "dev" },
];

function extractEnvTags(contextText: string): string[] {
  const out: string[] = [];
  for (const h of ENV_TAG_HINTS) {
    if (h.pattern.test(contextText)) out.push(h.tag);
  }
  return out;
}

export function inferProviderAnnotation(
  contextText: string,
  fallbackProvider = "custom",
  fallbackLabel = "API Secret",
  fallbackTags: readonly string[] = ["secret"],
): { provider: string; suggestedName: string; tags: string[] } {
  const envTags = extractEnvTags(contextText);
  for (const hint of CONTEXT_PROVIDER_HINTS) {
    if (hint.pattern.test(contextText)) {
      return {
        provider: hint.provider,
        suggestedName: hint.label,
        tags: [...new Set([...hint.tags, ...envTags, ...fallbackTags.filter((t) => t !== "secret")])],
      };
    }
  }
  return {
    provider: fallbackProvider,
    suggestedName: fallbackLabel,
    tags: [...new Set([...fallbackTags, ...envTags])],
  };
}

/**
 * 扫描文本中的疑似密钥并自动标注服务商与语义标签。
 * 按出现位置升序返回、区间互不重叠。
 */
export function detectAndAnnotateSecrets(text: string): DetectedSecretCandidate[] {
  if (!text || text.length < 12) return [];
  const rawHits: DetectedSecretCandidate[] = [];

  const overlaps = (start: number, end: number): boolean =>
    rawHits.some((h) => !(end <= h.start || start >= h.end));

  // 1. 强前缀规则优先
  for (const rule of PREFIX_RULES) {
    rule.regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.regex.exec(text)) !== null) {
      const value = m[0];
      const start = m.index;
      const end = start + value.length;
      if (overlaps(start, end)) continue;
      if (isLikelyPlaceholder(value)) continue;
      const surrounding = text.slice(Math.max(0, start - 60), Math.min(text.length, end + 40));
      const inferred =
        rule.provider === "openai-compatible"
          ? inferProviderAnnotation(surrounding, "openai-compatible", rule.label, rule.tags)
          : {
              provider: rule.provider,
              suggestedName: rule.label,
              tags: [...new Set([...rule.tags, ...extractEnvTags(surrounding)])],
            };
      rawHits.push({
        rawValue: value,
        start,
        end,
        maskedValue: maskSecret(value),
        fingerprint: fingerprintSecret(value),
        provider: inferred.provider,
        suggestedName: inferred.suggestedName,
        tags: inferred.tags,
        confidence: "prefix",
      });
    }
  }

  // 2. 显式键值/口述语义（如 DEEPSEEK_API_KEY=xxx / api_key: "xxx" / 密钥是 xxx）
  const contextualPatterns = [
    /(?:^|[\s,;({["'])([A-Z][A-Z0-9_]{2,40}_(?:API_KEY|SECRET|TOKEN|ACCESS_KEY|PASSWORD))\s*[:=]\s*["'`]?([A-Za-z0-9._~+/=-]{16,200})["'`]?/g,
    /(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|bearer|密钥|秘钥|口令|令牌)(?:\s*(?:是|为|:|：|=)\s*|\s+)["'`]?([A-Za-z0-9._~+/-]{18,200})["'`]?/gi,
  ];

  for (const re of contextualPatterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const value = m[2] ?? m[1];
      if (!value) continue;
      const valueOffset = m[0].lastIndexOf(value);
      const start = m.index + valueOffset;
      const end = start + value.length;
      if (overlaps(start, end)) continue;
      if (isLikelyPlaceholder(value)) continue;
      // 至少包含字母与数字，降低纯普通英文单词误判
      if (!(/[A-Za-z]/.test(value) && /[0-9_-]/.test(value))) continue;
      const envName = m[2] ? m[1] : undefined;
      const surrounding = text.slice(Math.max(0, m.index - 50), Math.min(text.length, end + 30));
      const inferred = inferProviderAnnotation(
        `${envName ?? ""} ${surrounding}`,
        "custom",
        envName ? `${envName}` : "自定义密钥",
        ["secret", "auto-captured"],
      );
      rawHits.push({
        rawValue: value,
        start,
        end,
        maskedValue: maskSecret(value),
        fingerprint: fingerprintSecret(value),
        provider: inferred.provider,
        suggestedName: envName && inferred.provider === "custom" ? envName : inferred.suggestedName,
        tags: [...new Set([...inferred.tags, "auto-captured"])],
        confidence: "contextual",
      });
    }
  }

  return rawHits.sort((a, b) => a.start - b.start);
}

/**
 * 将文本中的命中密钥替换为脱敏占位引用（从后往前替换保证偏移稳定）。
 */
export function replaceDetectedSecretsWithRefs(
  text: string,
  replacements: ReadonlyArray<{ start: number; end: number; annotation: CapturedSecretAnnotation }>,
): string {
  if (replacements.length === 0) return text;
  let result = text;
  const sorted = [...replacements].sort((a, b) => b.start - a.start);
  for (const item of sorted) {
    const a = item.annotation;
    const placeholder = `[密钥已安全入库: ${a.name} (${a.provider}) · ${a.maskedValue} · id=${a.id}]`;
    result = `${result.slice(0, item.start)}${placeholder}${result.slice(item.end)}`;
  }
  return result;
}
