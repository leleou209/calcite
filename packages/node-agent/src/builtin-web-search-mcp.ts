/**
 * @calcite/node-agent —— 内置可配置 Web Search MCP 执行器（默认 Tavily，支持 Brave / Serper / Exa / 自定义 API）。
 *
 * 特点：
 * - 零外部进程（transport: "builtin", builtinKind: "web_search"），直接暴露标准 MCP 工具 `web_search`；
 * - 兼容全局 MCP 代理上下文、双通道提示词覆写、节点级 mcpServers 授权以及 tools.test_mcp 实时连通探测；
 * - API Key 绝不进入错误文本或模型可见日志。
 */
import type { WebSearchAuthMode, WebSearchMcpConfig, WebSearchProviderPreset } from "@calcite/contract";

export const DEFAULT_WEB_SEARCH_ENDPOINTS: Readonly<Record<WebSearchProviderPreset, string>> = Object.freeze({
  tavily: "https://api.tavily.com/search",
  brave: "https://api.search.brave.com/res/v1/web/search",
  serper: "https://google.serper.dev/search",
  exa: "https://api.exa.ai/search",
  custom: "",
});

export interface BuiltinWebSearchToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const BUILTIN_WEB_SEARCH_TOOL_SPECS: readonly BuiltinWebSearchToolSpec[] = Object.freeze([
  {
    name: "web_search",
    description:
      "Search the live web via the configured Web Search API (default Tavily; supports Brave, Serper, Exa, or custom search APIs). Returns a direct answer (when supported) and ranked web results with titles, URLs, and snippets.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query string.",
        },
        max_results: {
          type: "number",
          description: "Maximum number of results to return (1-20, defaults to server configuration).",
        },
        search_depth: {
          type: "string",
          enum: ["basic", "advanced"],
          description: "Search depth for providers supporting it (e.g. Tavily: 'basic' or 'advanced').",
        },
        topic: {
          type: "string",
          enum: ["general", "news"],
          description: "Search topic category ('general' or 'news').",
        },
        include_answer: {
          type: "boolean",
          description: "Whether to include a synthesized direct answer when supported by the provider.",
        },
        include_raw_content: {
          type: "boolean",
          description: "Whether to include raw page excerpts when supported by the provider.",
        },
        include_domains: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of domains to restrict search results to.",
        },
        exclude_domains: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of domains to exclude from search results.",
        },
        time_range: {
          type: "string",
          enum: ["day", "week", "month", "year"],
          description: "Optional recency filter ('day', 'week', 'month', or 'year').",
        },
      },
      required: ["query"],
    },
  },
]);

export interface NormalizedSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  score?: number;
  publishedDate?: string;
}

export interface ExecuteWebSearchOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}

function redactKey(text: string, apiKey?: string): string {
  let out = text;
  if (apiKey && apiKey.trim().length >= 4) {
    out = out.split(apiKey.trim()).join("[REDACTED_API_KEY]");
  }
  return out;
}

function isLocalEndpoint(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function normalizeWebSearchConfig(raw: Partial<WebSearchMcpConfig> | undefined): WebSearchMcpConfig {
  const provider: WebSearchProviderPreset =
    raw?.provider === "brave" ||
    raw?.provider === "serper" ||
    raw?.provider === "exa" ||
    raw?.provider === "custom"
      ? raw.provider
      : "tavily";
  const endpoint = (raw?.endpoint ?? "").trim() || DEFAULT_WEB_SEARCH_ENDPOINTS[provider];
  const authMode: WebSearchAuthMode =
    raw?.authMode === "bearer" || raw?.authMode === "body_api_key" || raw?.authMode === "header"
      ? raw.authMode
      : "auto";
  const defaultMaxResults =
    typeof raw?.defaultMaxResults === "number" && Number.isFinite(raw.defaultMaxResults)
      ? Math.max(1, Math.min(20, Math.round(raw.defaultMaxResults)))
      : 5;
  const searchDepth = raw?.searchDepth === "advanced" ? "advanced" : "basic";
  const includeAnswer = typeof raw?.includeAnswer === "boolean" ? raw.includeAnswer : true;
  const timeoutMs =
    typeof raw?.timeoutMs === "number" && Number.isFinite(raw.timeoutMs)
      ? Math.max(2_000, Math.min(60_000, Math.round(raw.timeoutMs)))
      : 15_000;
  const apiKey = typeof raw?.apiKey === "string" && raw.apiKey.trim().length > 0 ? raw.apiKey.trim() : undefined;
  const authHeaderName =
    typeof raw?.authHeaderName === "string" && raw.authHeaderName.trim().length > 0
      ? raw.authHeaderName.trim()
      : undefined;
  const headers =
    raw?.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)
      ? Object.fromEntries(
          Object.entries(raw.headers)
            .map(([k, v]) => [k.trim(), String(v ?? "").trim()] as const)
            .filter(([k, v]) => k.length > 0 && v.length > 0),
        )
      : undefined;
  return {
    provider,
    endpoint,
    ...(apiKey ? { apiKey } : {}),
    authMode,
    ...(authHeaderName ? { authHeaderName } : {}),
    defaultMaxResults,
    searchDepth,
    includeAnswer,
    timeoutMs,
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
  };
}

function asStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.map((v) => (typeof v === "string" ? v.trim() : "")).filter(Boolean);
  return out.length > 0 ? out : undefined;
}

function parseProviderResults(
  provider: WebSearchProviderPreset,
  payload: unknown,
): { answer?: string; results: NormalizedSearchResultItem[] } {
  if (!payload || typeof payload !== "object") {
    return { results: [] };
  }
  const rec = payload as Record<string, unknown>;
  const answer =
    typeof rec.answer === "string" && rec.answer.trim().length > 0
      ? rec.answer.trim()
      : typeof (rec.answerBox as { answer?: unknown } | undefined)?.answer === "string"
        ? String((rec.answerBox as { answer: string }).answer).trim()
        : undefined;

  let rawList: unknown[] = [];
  if (provider === "brave") {
    const webObj = rec.web as { results?: unknown } | undefined;
    rawList = Array.isArray(webObj?.results) ? webObj.results : Array.isArray(rec.results) ? rec.results : [];
  } else if (provider === "serper") {
    rawList = Array.isArray(rec.organic) ? rec.organic : Array.isArray(rec.results) ? rec.results : [];
  } else if (Array.isArray(rec.results)) {
    rawList = rec.results;
  } else if (Array.isArray(rec.organic)) {
    rawList = rec.organic;
  } else if (Array.isArray(rec.data)) {
    rawList = rec.data;
  } else if (rec.web && typeof rec.web === "object" && Array.isArray((rec.web as { results?: unknown }).results)) {
    rawList = (rec.web as { results: unknown[] }).results;
  }

  const results: NormalizedSearchResultItem[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const title = String(r.title ?? r.name ?? "").trim();
    const url = String(r.url ?? r.link ?? r.href ?? "").trim();
    const snippet = String(
      r.content ?? r.snippet ?? r.description ?? r.text ?? r.raw_content ?? "",
    ).trim();
    if (!title && !url && !snippet) continue;
    const score = typeof r.score === "number" && Number.isFinite(r.score) ? r.score : undefined;
    const publishedDate =
      typeof r.published_date === "string"
        ? r.published_date
        : typeof r.publishedDate === "string"
          ? r.publishedDate
          : typeof r.date === "string"
            ? r.date
            : undefined;
    results.push({
      title: title || url || "(untitled)",
      url,
      snippet: snippet.slice(0, 1200),
      ...(score !== undefined ? { score } : {}),
      ...(publishedDate ? { publishedDate } : {}),
    });
  }
  return { ...(answer ? { answer } : {}), results };
}

function formatSearchMarkdown(
  query: string,
  provider: WebSearchProviderPreset,
  parsed: { answer?: string; results: NormalizedSearchResultItem[] },
  rawFallback?: unknown,
): string {
  const lines: string[] = [`# Web Search Results (${provider})`, `Query: ${query}`];
  if (parsed.answer) {
    lines.push("", "## Answer", parsed.answer);
  }
  if (parsed.results.length > 0) {
    lines.push("", `## Sources (${parsed.results.length})`);
    parsed.results.forEach((item, idx) => {
      const meta: string[] = [];
      if (item.publishedDate) meta.push(item.publishedDate);
      if (item.score !== undefined) meta.push(`score=${item.score.toFixed(2)}`);
      const metaStr = meta.length > 0 ? ` (${meta.join(", ")})` : "";
      lines.push(`${idx + 1}. **${item.title}**${metaStr}`);
      if (item.url) lines.push(`   URL: ${item.url}`);
      if (item.snippet) lines.push(`   ${item.snippet}`);
    });
  } else if (rawFallback !== undefined) {
    const rawStr = typeof rawFallback === "string" ? rawFallback : JSON.stringify(rawFallback, null, 2);
    lines.push("", "## Raw Response", rawStr.slice(0, 4000));
  } else {
    lines.push("", "No results returned.");
  }
  return lines.join("\n");
}

function validateEndpointUrl(endpoint: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error(`Web Search API 地址无效：${endpoint || "(空)"}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Web Search API 仅支持 http:// 或 https:// 协议：${parsed.protocol}`);
  }
  return parsed;
}

export async function executeBuiltinWebSearch(
  rawConfig: WebSearchMcpConfig | undefined,
  args: Record<string, unknown>,
  opts: ExecuteWebSearchOptions = {},
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  const cfg = normalizeWebSearchConfig(rawConfig);
  const endpointUrl = validateEndpointUrl(cfg.endpoint);
  const apiKey = cfg.apiKey?.trim() || "";
  if (!apiKey && !isLocalEndpoint(cfg.endpoint)) {
    throw new Error("Web Search API 尚未配置 API Key，请前往「设置 → 扩展与 MCP」编辑 Web Search 配置密钥。");
  }

  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) {
    throw new Error("web_search 缺少必填参数 query");
  }
  const maxResultsRaw = typeof args.max_results === "number" ? args.max_results : cfg.defaultMaxResults ?? 5;
  const maxResults = Math.max(1, Math.min(20, Math.round(Number.isFinite(maxResultsRaw) ? maxResultsRaw : 5)));
  const searchDepth =
    args.search_depth === "advanced" || args.search_depth === "basic"
      ? args.search_depth
      : cfg.searchDepth ?? "basic";
  const topic = args.topic === "news" ? "news" : "general";
  const includeAnswer =
    typeof args.include_answer === "boolean" ? args.include_answer : cfg.includeAnswer !== false;
  const includeRawContent = args.include_raw_content === true;
  const includeDomains = asStringArray(args.include_domains);
  const excludeDomains = asStringArray(args.exclude_domains);
  const timeRange =
    args.time_range === "day" ||
    args.time_range === "week" ||
    args.time_range === "month" ||
    args.time_range === "year"
      ? args.time_range
      : undefined;

  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(cfg.headers ?? {}),
  };

  const applyAuthHeader = (mode: WebSearchAuthMode, fallbackHeader?: string): boolean => {
    if (!apiKey) return false;
    if (mode === "bearer") {
      headers.Authorization = `Bearer ${apiKey}`;
      return true;
    }
    if (mode === "header") {
      const hName = cfg.authHeaderName || fallbackHeader || "X-API-Key";
      headers[hName] = apiKey;
      return true;
    }
    return false;
  };

  let requestUrl = endpointUrl.href;
  let method: "GET" | "POST" = "POST";
  let body: string | undefined;

  if (cfg.provider === "brave") {
    method = "GET";
    const u = new URL(endpointUrl.href);
    u.searchParams.set("q", query);
    u.searchParams.set("count", String(maxResults));
    requestUrl = u.href;
    if (cfg.authMode === "bearer") {
      applyAuthHeader("bearer");
    } else if (cfg.authMode === "header") {
      applyAuthHeader("header", "X-Subscription-Token");
    } else if (apiKey) {
      headers["X-Subscription-Token"] = apiKey;
    }
  } else if (cfg.provider === "serper") {
    headers["Content-Type"] = "application/json";
    if (cfg.authMode === "bearer") {
      applyAuthHeader("bearer");
    } else if (cfg.authMode === "header") {
      applyAuthHeader("header", "X-API-KEY");
    } else if (apiKey) {
      headers["X-API-KEY"] = apiKey;
    }
    body = JSON.stringify({
      q: query,
      num: maxResults,
      ...(cfg.authMode === "body_api_key" && apiKey ? { api_key: apiKey } : {}),
    });
  } else if (cfg.provider === "exa") {
    headers["Content-Type"] = "application/json";
    if (cfg.authMode === "bearer") {
      applyAuthHeader("bearer");
    } else if (cfg.authMode === "header") {
      applyAuthHeader("header", "x-api-key");
    } else if (apiKey) {
      headers["x-api-key"] = apiKey;
    }
    body = JSON.stringify({
      query,
      numResults: maxResults,
      contents: { text: true },
      ...(includeDomains ? { includeDomains } : {}),
      ...(excludeDomains ? { excludeDomains } : {}),
      ...(cfg.authMode === "body_api_key" && apiKey ? { api_key: apiKey } : {}),
    });
  } else if (cfg.provider === "custom") {
    headers["Content-Type"] = "application/json";
    const authMode = cfg.authMode ?? "auto";
    if (authMode === "auto" || authMode === "bearer") {
      applyAuthHeader("bearer");
    } else if (authMode === "header") {
      applyAuthHeader("header", "X-API-Key");
    }
    body = JSON.stringify({
      query,
      max_results: maxResults,
      search_depth: searchDepth,
      topic,
      include_answer: includeAnswer,
      ...(includeDomains ? { include_domains: includeDomains } : {}),
      ...(excludeDomains ? { exclude_domains: excludeDomains } : {}),
      ...(timeRange ? { time_range: timeRange } : {}),
      ...(authMode === "body_api_key" && apiKey ? { api_key: apiKey } : {}),
    });
  } else {
    // tavily（默认）
    headers["Content-Type"] = "application/json";
    const authMode = cfg.authMode ?? "auto";
    const putInBody = authMode === "auto" || authMode === "body_api_key";
    if (authMode === "bearer") {
      applyAuthHeader("bearer");
    } else if (authMode === "header") {
      applyAuthHeader("header", "X-API-Key");
    }
    body = JSON.stringify({
      ...(putInBody && apiKey ? { api_key: apiKey } : {}),
      query,
      search_depth: searchDepth,
      topic,
      max_results: maxResults,
      include_answer: includeAnswer,
      include_raw_content: includeRawContent,
      ...(includeDomains ? { include_domains: includeDomains } : {}),
      ...(excludeDomains ? { exclude_domains: excludeDomains } : {}),
      ...(timeRange ? { time_range: timeRange } : {}),
    });
  }

  const effectiveTimeout = opts.timeoutMs ?? cfg.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  timer.unref?.();
  const onExternalAbort = (): void => controller.abort();
  opts.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const fetchImpl = opts.fetchFn ?? fetch;
  try {
    const res = await fetchImpl(requestUrl, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: controller.signal,
    });
    const rawText = await res.text();
    if (!res.ok) {
      const detail = redactKey(rawText.slice(0, 300), apiKey);
      throw new Error(`Web Search API (${cfg.provider}) 返回 HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
    }
    let parsedJson: unknown;
    try {
      parsedJson = rawText.trim() ? JSON.parse(rawText) : {};
    } catch {
      parsedJson = rawText;
    }
    const parsed = parseProviderResults(cfg.provider, parsedJson);
    const markdown = formatSearchMarkdown(query, cfg.provider, parsed, parsed.results.length === 0 ? parsedJson : undefined);
    return {
      content: [{ type: "text", text: markdown }],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(redactKey(msg, apiKey));
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onExternalAbort);
  }
}

export async function probeBuiltinWebSearchMcp(
  rawConfig: WebSearchMcpConfig | undefined,
  opts: ExecuteWebSearchOptions = {},
): Promise<Array<{ name: string; description?: string }>> {
  const cfg = normalizeWebSearchConfig(rawConfig);
  validateEndpointUrl(cfg.endpoint);
  if (!cfg.apiKey && !isLocalEndpoint(cfg.endpoint)) {
    throw new Error("请先填写 Web Search API Key 后再探测连通性");
  }
  await executeBuiltinWebSearch(
    cfg,
    { query: "calcite", max_results: 1, search_depth: "basic", include_answer: false },
    { timeoutMs: opts.timeoutMs ?? 10_000, signal: opts.signal, fetchFn: opts.fetchFn },
  );
  return BUILTIN_WEB_SEARCH_TOOL_SPECS.map((t) => ({ name: t.name, description: t.description }));
}
