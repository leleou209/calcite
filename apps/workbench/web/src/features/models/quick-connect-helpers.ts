/**
 * Wave A (UX-1) · Pure helpers for 15-Second First-Run Quick Connect (DeepSeek + Media/TTS).
 * Zero React/DOM side effects except optional localStorage persistence and custom event dispatch.
 */
import type { DaemonTransport } from "../../api/transport.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { classifyModelMediaCapability } from "../../units/inspector/inspector-helpers.tsx";
import type { ModelCatalogItem, ProviderSummary, TestConnectionResult } from "../../types.ts";
import type { ExtendedDefaults } from "./ProviderDefaultsBar.tsx";

export const DEEPSEEK_PRIMARY_MODEL = "deepseek-v4-pro";
export const DEEPSEEK_FAST_MODEL = "deepseek-flash";
export const QUICK_CONNECT_DISMISSED_KEY = "calcite.quickconnect.dismissed";
export const QUICK_CONNECT_OPEN_EVENT = "calcite:open-quick-connect";

export type QuickConnectProviderMode = "deepseek" | "siliconflow" | "ollama-local";

export interface QuickConnectOpenDetail {
  mode?: QuickConnectProviderMode;
  focusMedia?: boolean;
}

export interface QuickConnectPresetSpec {
  mode: QuickConnectProviderMode;
  providerId: string;
  labelZh: string;
  labelEn: string;
  badgeZh: string;
  badgeEn: string;
  baseUrl?: string;
  api?: "openai-completions";
  requiresKey: boolean;
  defaultModels: readonly { id: string; name: string; reasoning: boolean; contextWindow: number }[];
  placeholderZh: string;
  placeholderEn: string;
}

export const QUICK_CONNECT_PRESETS: readonly QuickConnectPresetSpec[] = Object.freeze([
  {
    mode: "deepseek",
    providerId: "deepseek",
    labelZh: "DeepSeek（推荐）",
    labelEn: "DeepSeek (Recommended)",
    badgeZh: "内置路由",
    badgeEn: "Built-in",
    requiresKey: true,
    defaultModels: [
      { id: DEEPSEEK_PRIMARY_MODEL, name: "DeepSeek V4 Pro", reasoning: true, contextWindow: 128000 },
      { id: DEEPSEEK_FAST_MODEL, name: "DeepSeek Flash", reasoning: false, contextWindow: 128000 },
    ],
    placeholderZh: "粘贴 DeepSeek API Key（sk-...）",
    placeholderEn: "Paste DeepSeek API Key (sk-...)",
  },
  {
    mode: "siliconflow",
    providerId: "siliconflow",
    labelZh: "硅基流动 SiliconFlow",
    labelEn: "SiliconFlow",
    badgeZh: "对话 + 生图",
    badgeEn: "LLM + Image",
    baseUrl: "https://api.siliconflow.cn/v1",
    api: "openai-completions",
    requiresKey: true,
    defaultModels: [
      { id: "deepseek-ai/DeepSeek-V3", name: "DeepSeek V3 (SiliconFlow)", reasoning: false, contextWindow: 128000 },
      { id: "deepseek-ai/DeepSeek-R1", name: "DeepSeek R1 (SiliconFlow)", reasoning: true, contextWindow: 128000 },
      { id: "black-forest-labs/FLUX.1-schnell", name: "FLUX.1 Schnell (Image)", reasoning: false, contextWindow: 8192 },
    ],
    placeholderZh: "粘贴 SiliconFlow API Key（sk-...）",
    placeholderEn: "Paste SiliconFlow API Key (sk-...)",
  },
  {
    mode: "ollama-local",
    providerId: "ollama-local",
    labelZh: "本地 Ollama",
    labelEn: "Local Ollama",
    badgeZh: "零密钥离线",
    badgeEn: "Zero-Key Local",
    baseUrl: "http://127.0.0.1:11434/v1",
    api: "openai-completions",
    requiresKey: false,
    defaultModels: [
      { id: "deepseek-r1:8b", name: "DeepSeek R1 8B (Local)", reasoning: true, contextWindow: 32768 },
      { id: "qwen2.5-coder:7b", name: "Qwen 2.5 Coder 7B (Local)", reasoning: false, contextWindow: 32768 },
    ],
    placeholderZh: "本地服务无需密钥（可留空）",
    placeholderEn: "No API key required for local Ollama",
  },
]);

export interface MediaStackReadinessItem {
  id: "image" | "video" | "tts";
  ready: boolean;
  title: string;
  badge: string;
  detail: string;
}

export function readQuickConnectDismissed(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(QUICK_CONNECT_DISMISSED_KEY) === "1";
  } catch (err) {
    void err;
    return false;
  }
}

export function writeQuickConnectDismissed(dismissed: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(QUICK_CONNECT_DISMISSED_KEY, dismissed ? "1" : "0");
    }
  } catch (err) {
    void err;
  }
}

export function dispatchOpenQuickConnect(detail?: QuickConnectOpenDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<QuickConnectOpenDetail>(QUICK_CONNECT_OPEN_EVENT, { detail: detail ?? {} }));
}

export function evaluateMediaStackReadiness(params: {
  models: readonly ModelCatalogItem[];
  providers: readonly ProviderSummary[];
  locale: LocaleId;
}): MediaStackReadinessItem[] {
  const { models, locale } = params;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const loadedModels = models.filter((m) => m.configured && m.loaded !== false);
  const imageModels = loadedModels.filter(
    (m) => classifyModelMediaCapability(m.id, m.providerId, m.input) === "image",
  );
  const hasImageModel = imageModels.length > 0;
  return [
    {
      id: "image",
      ready: hasImageModel,
      title: L("关键帧生图模型", "Image Generation Model"),
      badge: hasImageModel ? L(`已就绪 (${imageModels.length})`, `Ready (${imageModels.length})`) : L("待接入", "Optional Key"),
      detail: hasImageModel
        ? imageModels[0]!.id
        : L("接入 SiliconFlow 或任意 OpenAI 兼容生图端点即可自动出图", "Connect SiliconFlow or any OpenAI-compatible image endpoint"),
    },
    {
      id: "video",
      ready: true,
      title: L("本地视频合成 (FFmpeg)", "Local Video Composer (FFmpeg)"),
      badge: L("内置就绪", "Built-in Ready"),
      detail: L("内置 ffmpeg-static，零视频 API 密钥即可将分镜图 + 语音合成为 MP4/SRT", "Bundled ffmpeg-static composes images + narration into MP4/SRT with zero video key"),
    },
    {
      id: "tts",
      ready: true,
      title: L("旁白语音合成 (local_tts)", "Narration TTS (local_tts)"),
      badge: L("零密钥就绪", "Zero-Key Ready"),
      detail: L("内置离线本地语音合成，亦可随时切换 OpenAI/SiliconFlow 语音端点", "Zero-key offline speech synthesis ready; optional cloud /audio/speech supported"),
    },
  ];
}

export interface QuickConnectProvisionResult {
  ok: boolean;
  providerId: string;
  primaryModelId: string;
  fastModelId?: string;
  latencyMs?: number;
  loadedCount: number;
  error?: string;
}

export async function runQuickConnectProvision(params: {
  transport: DaemonTransport;
  preset: QuickConnectPresetSpec;
  apiKey: string;
  baseUrlOverride?: string;
  useExistingKey?: boolean;
  providers: readonly ProviderSummary[];
  locale: LocaleId;
}): Promise<QuickConnectProvisionResult> {
  const { transport, preset, apiKey, baseUrlOverride, useExistingKey = false, providers, locale } = params;
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const trimmedKey = apiKey.trim();
  const existingProvider = providers.find((p) => p.id === preset.providerId);

  if (preset.requiresKey && !trimmedKey && !(useExistingKey && existingProvider?.configured)) {
    return {
      ok: false,
      providerId: preset.providerId,
      primaryModelId: preset.defaultModels[0]!.id,
      loadedCount: 0,
      error: L("请先粘贴 API Key", "Please paste an API key first"),
    };
  }

  try {
    if (preset.mode === "deepseek") {
      if (trimmedKey) {
        await transport.rpc("model.set_provider_key", {
          providerId: preset.providerId,
          apiKey: trimmedKey,
        });
      }
    } else {
      const targetUrl = (baseUrlOverride?.trim() || preset.baseUrl || "").trim();
      await transport.rpc("model.upsert_custom_provider", {
        providerId: preset.providerId,
        name: preset.mode === "siliconflow" ? "SiliconFlow" : "Local Ollama",
        api: preset.api ?? "openai-completions",
        baseUrl: targetUrl,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        models: preset.defaultModels.map((m) => ({
          id: m.id,
          name: m.name,
          reasoning: m.reasoning,
          contextWindow: m.contextWindow,
        })),
      });
    }

    let availableIds: string[] = [];
    try {
      const listed = await transport.rpc<ModelCatalogItem[]>("model.list_models", {
        providerId: preset.providerId,
      });
      if (Array.isArray(listed)) {
        availableIds = listed.map((m) => m.id).filter(Boolean);
      }
    } catch (err) {
      void err;
    }

    const preferredIds = preset.defaultModels.map((m) => m.id);
    const resolvedIds =
      availableIds.length > 0
        ? preferredIds.filter((id) => availableIds.includes(id))
        : preferredIds;
    const finalIds =
      resolvedIds.length > 0
        ? resolvedIds
        : availableIds.length > 0
          ? availableIds.slice(0, 2)
          : preferredIds;

    const primaryModelId = finalIds[0] ?? DEEPSEEK_PRIMARY_MODEL;
    const fastModelId = finalIds[1];

    const testRes = await transport.rpc<TestConnectionResult>("model.test_connection", {
      providerId: preset.providerId,
      modelId: primaryModelId,
    });
    if (!testRes?.ok) {
      return {
        ok: false,
        providerId: preset.providerId,
        primaryModelId,
        fastModelId,
        latencyMs: testRes?.latencyMs,
        loadedCount: 0,
        error: testRes?.error || L("连接测试未通过，请检查 API Key 或网络代理", "Connection test failed; verify API key or proxy"),
      };
    }

    await transport.rpc("model.set_loaded_models", {
      providerId: preset.providerId,
      modelIds: finalIds,
    });

    const defaultsPayload: ExtendedDefaults = {
      defaultProviderId: preset.providerId,
      defaultModelId: primaryModelId,
      copilotProviderId: preset.providerId,
      copilotModelId: primaryModelId,
      commanderDefault: { providerId: preset.providerId, modelId: primaryModelId },
    };
    await transport.rpc("model.set_defaults", defaultsPayload);

    return {
      ok: true,
      providerId: preset.providerId,
      primaryModelId,
      fastModelId,
      latencyMs: testRes.latencyMs,
      loadedCount: finalIds.length,
    };
  } catch (err) {
    return {
      ok: false,
      providerId: preset.providerId,
      primaryModelId: preset.defaultModels[0]!.id,
      loadedCount: 0,
      error: (err as Error).message || L("快速配置失败", "Quick connect failed"),
    };
  }
}
