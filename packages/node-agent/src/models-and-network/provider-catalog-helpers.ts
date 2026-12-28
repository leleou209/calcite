/**
 * U07 · CB-01 供应商目录构建、排序、端点发现辅助函数（自 model-service.ts 拆出）。
 */
import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import type {
  CustomModelInput,
  CustomProviderApi,
  ProviderSummary,
} from "@calcite/contract";
import { GEMINI_ACCOUNT_PROVIDER_ID } from "../gemini-account-provider.ts";
import {
  normalizeProviderEndpoint,
  parseRemoteModels,
  redactErrorText,
  type DiscoverRemoteModelsInput,
  type DiscoverRemoteModelsResult,
} from "./credential-store.ts";

export interface ModelsFileProvider {
  baseUrl: string;
  api: CustomProviderApi;
  headers?: Record<string, string>;
  models: CustomModelInput[];
}

export const FEATURED_PROVIDERS = [
  "openai-codex",
  "anthropic",
  "google-ai-ultra",
  GEMINI_ACCOUNT_PROVIDER_ID,
  "openai",
  "google",
  "deepseek",
  "openrouter",
];

export const BUILTIN_RESERVED = new Set([
  "anthropic",
  "openai",
  "openai-codex",
  "google",
  "google-ai-ultra",
  GEMINI_ACCOUNT_PROVIDER_ID,
  "openai-responses",
  "azure-openai-responses",
  "amazon-bedrock",
  "google-vertex",
]);

/** 将 models.json 中的自定义 Provider 转换为 Pi ModelRuntime 注册对象。 */
export function toRuntimeProviderConfig(providerId: string, def: ModelsFileProvider): any {
  return {
    name: providerId,
    api: def.api,
    baseUrl: def.baseUrl,
    ...(def.headers ? { headers: def.headers } : {}),
    models: def.models.map((m) => ({
      id: m.id,
      name: m.name ?? m.id,
      reasoning: Boolean(m.reasoning),
      // W7-1：自定义模型未显式声明模态时默认同时支持文本 + 图片（方便中转站多模态测试）。
      input: m.input ?? ["text", "image"],
      contextWindow: m.contextWindow ?? 128_000,
      maxTokens: m.maxTokens ?? 8192,
      cost: {
        input: m.inputCostPerMillion ?? 0,
        output: m.outputCostPerMillion ?? 0,
        cacheRead: m.cacheReadCostPerMillion ?? 0,
        cacheWrite: 0,
      },
    })),
  };
}

export interface BuildProviderSummaryContext {
  status: { configured: boolean; source?: ProviderSummary["authSource"] };
  models: readonly Model<Api>[];
  customDef?: ModelsFileProvider;
  isUsingOAuth: boolean;
  keyMask?: string;
  oauthHint?: string;
}

export function buildProviderSummaryEntry(p: Provider, ctx: BuildProviderSummaryContext): ProviderSummary {
  const custom = ctx.customDef !== undefined;
  const usingOAuth = ctx.isUsingOAuth || (!ctx.keyMask && ctx.oauthHint !== undefined && ctx.status.configured === true);
  const supportsApiKey = Boolean(p.auth?.apiKey) || custom;
  const supportsOAuth = Boolean(p.auth?.oauth);
  return {
    id: p.id,
    name: p.name,
    kind: custom ? ("custom" as const) : ("builtin" as const),
    api: ctx.customDef?.api ?? (p as unknown as { api?: string }).api ?? ctx.models[0]?.api,
    baseUrl: p.baseUrl ?? ctx.models[0]?.baseUrl,
    configured: ctx.status.configured === true,
    authSource: ctx.status.source,
    ...(ctx.status.configured === true ? { authType: usingOAuth ? ("oauth" as const) : ("api_key" as const) } : {}),
    supportsApiKey,
    supportsOAuth,
    ...(p.auth?.oauth?.name ? { oauthLabel: p.auth.oauth.name } : {}),
    ...(p.auth?.oauth?.isSubscription ? { isSubscription: true } : {}),
    ...(usingOAuth ? { accountHint: ctx.oauthHint ?? "OAuth" } : {}),
    keyMask: ctx.keyMask,
    modelCount: ctx.models.length,
    sampleModelIds: ctx.models.slice(0, 4).map((m) => m.id),
    featured: FEATURED_PROVIDERS.includes(p.id),
  } satisfies ProviderSummary;
}

export function sortProviderSummaries(summaries: ProviderSummary[]): ProviderSummary[] {
  return summaries.sort((a, b) => {
    if (a.configured !== b.configured) return a.configured ? -1 : 1;
    if (a.kind !== b.kind) return a.kind === "custom" ? -1 : 1;
    const fa = FEATURED_PROVIDERS.indexOf(a.id);
    const fb = FEATURED_PROVIDERS.indexOf(b.id);
    if (fa !== fb) return fa === -1 ? 1 : fb === -1 ? -1 : fa - fb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** W6-1：远端 `/models` 发现（网络/HTTP 失败不抛，返回结构化 ok:false 且错误脱敏）。 */
export async function fetchRemoteModels(
  input: DiscoverRemoteModelsInput,
  runWithProxy: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<DiscoverRemoteModelsResult> {
  const raw = typeof input.baseUrl === "string" ? input.baseUrl.trim() : "";
  let probe: URL;
  try {
    probe = new URL(raw);
  } catch {
    return { ok: false, normalizedBaseUrl: raw, models: [], error: "非法 baseUrl" };
  }
  if (probe.protocol !== "http:" && probe.protocol !== "https:") {
    return { ok: false, normalizedBaseUrl: raw, models: [], error: "baseUrl 仅允许 http/https" };
  }
  const normalized = normalizeProviderEndpoint(raw, input.api);
  const base = new URL(normalized.baseUrl);
  const endpoint = `${base.protocol}//${base.host}${base.pathname.replace(/\/+$/, "")}/models`;

  const headers: Record<string, string> = { accept: "application/json" };
  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (input.api === "anthropic-messages" && apiKey !== "") {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else if (apiKey !== "") {
    headers["authorization"] = `Bearer ${apiKey}`;
  }

  const timeoutMs = typeof input.timeoutMs === "number" && input.timeoutMs > 0 ? input.timeoutMs : 10_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await runWithProxy(() => fetch(endpoint, { method: "GET", headers, signal: controller.signal }));
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const detail = `${text.slice(0, 200)}`.replace(/\s+/g, " ").trim();
      return {
        ok: false,
        normalizedBaseUrl: normalized.baseUrl,
        models: [],
        error: redactErrorText(`HTTP ${res.status}${detail !== "" ? ` ${detail}` : ""}`),
      };
    }
    const payload: unknown = await res.json();
    return { ok: true, normalizedBaseUrl: normalized.baseUrl, models: parseRemoteModels(payload) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, normalizedBaseUrl: normalized.baseUrl, models: [], error: redactErrorText(message) };
  } finally {
    clearTimeout(timer);
  }
}

/** 校验并规范化自定义 Provider 模型列表（纯函数）。 */
export function normalizeCustomModels(models: readonly CustomModelInput[]): CustomModelInput[] {
  if (!Array.isArray(models) || models.length === 0) {
    throw new Error("自定义 Provider 至少需要 1 个模型");
  }
  return models.map((m) => {
    if (typeof m.id !== "string" || m.id.trim().length === 0) throw new Error("模型 id 不能为空");
    return {
      id: m.id,
      name: m.name ?? m.id,
      reasoning: Boolean(m.reasoning),
      ...(m.input !== undefined ? { input: m.input } : {}),
      contextWindow: m.contextWindow ?? 128_000,
      maxTokens: m.maxTokens ?? 8192,
      inputCostPerMillion: m.inputCostPerMillion ?? 0,
      outputCostPerMillion: m.outputCostPerMillion ?? 0,
      cacheReadCostPerMillion: m.cacheReadCostPerMillion ?? 0,
    };
  });
}
