/**
 * U07 · 模型与供应商表单校验、预设与辅助纯函数（自 ProviderMenu.tsx 拆出）。
 */
import type {
  CustomProviderApi,
  ModelCatalogItem,
  ModelDefaultsConfig,
  ProviderSummary,
} from "../../types.ts";
import {
  formatProtocolLabel,
  type LoadedModelCatalogItem,
} from "../../components/wave3-ui-logic.ts";
import type { UiIconName } from "../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import type { SpecialModelCategory } from "../../lib/model-settings-prefs.ts";

export const SPECIAL_CATEGORY_ICONS: Readonly<Record<SpecialModelCategory, UiIconName>> = {
  image: "image",
  music: "music",
  "3d": "box",
  audio: "mic",
};

export interface ProviderPreset {
  key: string;
  label: string;
  labelEn: string;
  description: string;
  descriptionEn: string;
  providerId: string;
  name: string;
  nameEn: string;
  api: CustomProviderApi;
  baseUrl: string;
  modelId: string;
  modelName: string;
  contextWindow: number;
  reasoning: boolean;
}

/** 5 个一键预设芯片：绝大多数「中转 / 国内 API / OpenRouter / 本地 Ollama」场景开箱即用。 */
export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    key: "openai-compatible",
    label: "OpenAI 兼容中转",
    labelEn: "OpenAI-Compatible Proxy",
    description: "任何兼容 /v1/chat/completions 的中转站或自建网关。",
    descriptionEn: "Any relay or self-hosted gateway compatible with /v1/chat/completions.",
    providerId: "custom-openai",
    name: "OpenAI 兼容中转",
    nameEn: "OpenAI-Compatible Proxy",
    api: "openai-completions",
    baseUrl: "https://your-relay.example.com/v1",
    modelId: "gpt-4.1-mini",
    modelName: "GPT-4.1 mini",
    contextWindow: 128000,
    reasoning: false,
  },
  {
    key: "deepseek",
    label: "DeepSeek",
    labelEn: "DeepSeek",
    description: "DeepSeek 官方 OpenAI 兼容端点。",
    descriptionEn: "Official DeepSeek OpenAI-compatible endpoint.",
    providerId: "deepseek",
    name: "DeepSeek",
    nameEn: "DeepSeek",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com/v1",
    modelId: "deepseek-chat",
    modelName: "DeepSeek Chat",
    contextWindow: 128000,
    reasoning: false,
  },
  {
    key: "siliconflow",
    label: "硅基流动 SiliconFlow",
    labelEn: "SiliconFlow",
    description: "SiliconFlow 托管开源模型，OpenAI 兼容。",
    descriptionEn: "Hosted open-source models via SiliconFlow (OpenAI-compatible).",
    providerId: "siliconflow",
    name: "硅基流动 SiliconFlow",
    nameEn: "SiliconFlow",
    api: "openai-completions",
    baseUrl: "https://api.siliconflow.cn/v1",
    modelId: "deepseek-ai/DeepSeek-V3",
    modelName: "DeepSeek V3 (SiliconFlow)",
    contextWindow: 128000,
    reasoning: false,
  },
  {
    key: "openrouter",
    label: "OpenRouter",
    labelEn: "OpenRouter",
    description: "OpenRouter 聚合中转，一个 Key 访问多家模型。",
    descriptionEn: "Unified aggregator gateway accessing multiple providers with one API key.",
    providerId: "openrouter",
    name: "OpenRouter",
    nameEn: "OpenRouter",
    api: "openai-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    modelId: "openai/gpt-4.1-mini",
    modelName: "GPT-4.1 mini (OpenRouter)",
    contextWindow: 128000,
    reasoning: false,
  },
  {
    key: "ollama-local",
    label: "本地 Ollama",
    labelEn: "Local Ollama",
    description: "本地模型零费用；API Key 可留空，自动标记为 local-no-key。",
    descriptionEn: "Zero-cost local models; API key can stay blank (auto-tagged local-no-key).",
    providerId: "ollama-local",
    name: "本机 Ollama",
    nameEn: "Local Ollama",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:11434/v1",
    modelId: "qwen2.5-coder:14b",
    modelName: "Qwen2.5 Coder 14B",
    contextWindow: 32768,
    reasoning: false,
  },
];

export const THINKING_LEVELS: Array<NonNullable<ModelDefaultsConfig["thinkingLevel"]>> = [
  "off",
  "low",
  "medium",
  "high",
];

const THINKING_LEVEL_LABELS_BILINGUAL: Readonly<Record<string, { zh: string; en: string }>> = {
  off: { zh: "关闭", en: "Off" },
  low: { zh: "轻度思考", en: "Low" },
  medium: { zh: "标准思考", en: "Medium" },
  high: { zh: "深度思考", en: "High" },
};

export function localizeThinkingLevelOption(level: string, locale?: LocaleId): string {
  const pair = THINKING_LEVEL_LABELS_BILINGUAL[level];
  if (!pair) return level;
  return pickLocale(locale, pair.zh, pair.en);
}

export function validateProviderId(value: string, locale?: LocaleId): string | null {
  const id = value.trim();
  if (!id) return pickLocale(locale, "服务商标识不能为空", "Provider ID cannot be empty");
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id)) {
    return pickLocale(
      locale,
      "仅允许字母数字与 . _ -，且不得以符号开头（最长 64）",
      "Only letters, digits, and . _ - are allowed; must start with a letter or digit (max 64)",
    );
  }
  return null;
}

export function validateProviderName(value: string, locale?: LocaleId): string | null {
  if (!value.trim()) return pickLocale(locale, "请填写服务商名称", "Please enter a provider name");
  return null;
}

export function validateBaseUrl(value: string, locale?: LocaleId): string | null {
  const raw = value.trim();
  if (!raw) return pickLocale(locale, "请输入合法的接口地址", "Please enter a valid Base URL");
  if (/[\r\n\u0000-\u001f]/.test(raw)) {
    return pickLocale(locale, "请输入合法的接口地址（不得包含控制字符）", "Please enter a valid Base URL (no control characters)");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return pickLocale(locale, "请输入合法的接口地址", "Please enter a valid Base URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return pickLocale(
      locale,
      "请输入合法的接口地址（仅允许 http:// 或 https://）",
      "Please enter a valid Base URL (only http:// or https:// allowed)",
    );
  }
  return null;
}

export function isLocalBaseUrl(value: string): boolean {
  const raw = value.trim();
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "0.0.0.0" || host.endsWith(".local");
  } catch {
    return false;
  }
}

/**
 * 将逗号（中/英文）、分号（中/英文）、换行或空白分隔的模型 ID 字符串拆分为去重后的列表。
 */
export function parseModelIdsInput(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const token of raw.split(/[,，;；\s]+/)) {
    const id = token.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export function localizeProtocolDisplay(api?: string, locale?: LocaleId): string {
  if (locale === "en-US") {
    const normalized = (api ?? "").trim().toLowerCase();
    switch (normalized === "openai-compatible" ? "openai-completions" : normalized) {
      case "openai-completions":
        return "OpenAI-Compatible (Chat Completions · most proxies / Ollama)";
      case "openai-responses":
        return "OpenAI Responses API";
      case "anthropic-messages":
        return "Anthropic Messages (Claude official / proxy)";
      case "google-generative-ai":
        return "Google Gemini API";
      default:
        return api && api.trim() ? api.trim() : "OpenAI-Compatible (Chat Completions · most proxies / Ollama)";
    }
  }
  return formatProtocolLabel(api).replace(/Chat Completions/g, "标准对话接口");
}

export interface ModelRowDraft {
  id: string;
  name: string;
  contextWindow: string;
  reasoning: boolean;
}

export interface CustomFormState {
  providerId: string;
  name: string;
  api: CustomProviderApi;
  baseUrl: string;
  apiKey: string;
  rows: ModelRowDraft[];
}

export interface DiscoverRemoteModelsResult {
  ok: boolean;
  normalizedBaseUrl: string;
  models: Array<{ id: string; name: string }>;
  error?: string;
}

export const emptyForm = (): CustomFormState => ({
  providerId: "",
  name: "",
  api: "openai-completions",
  baseUrl: "",
  apiKey: "",
  rows: [{ id: "", name: "", contextWindow: "128000", reasoning: false }],
});

export function maskModelsLabel(count: number, locale?: LocaleId): string {
  return pickLocale(locale, `${count} 个模型`, `${count} ${count === 1 ? "model" : "models"}`);
}

export function providerModelsFor(
  provider: ProviderSummary,
  models: readonly ModelCatalogItem[],
): LoadedModelCatalogItem[] {
  const fromCatalog = models.filter((model) => model.providerId === provider.id);
  if (fromCatalog.length > 0) return fromCatalog;
  return provider.enabledModelIds.map((id) => ({
    providerId: provider.id,
    id,
    name: id,
    reasoning: false,
    contextWindow: 0,
    maxTokens: 0,
    configured: provider.configured,
  }));
}

export function testKeyOf(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`;
}

export function mergeModelRowsWithInput(rows: ModelRowDraft[], extraRaw: string): ModelRowDraft[] {
  const seen = new Set<string>();
  const nextRows: ModelRowDraft[] = [];
  for (const row of rows) {
    const ids = parseModelIdsInput(row.id);
    if (ids.length === 0) continue;
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      nextRows.push({
        id,
        name: ids.length === 1 ? row.name : "",
        contextWindow: row.contextWindow || "128000",
        reasoning: row.reasoning,
      });
    }
  }
  for (const id of parseModelIdsInput(extraRaw)) {
    if (seen.has(id)) continue;
    seen.add(id);
    nextRows.push({ id, name: "", contextWindow: "128000", reasoning: false });
  }
  return nextRows;
}
