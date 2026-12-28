/**
 * 设置页三栏子导航改造单测与静态工程门禁：
 * - 覆盖一般模型分级/排序逻辑、特殊模型分类识别与目录合并、参数默认值；
 * - 验证 SettingsSubnavLayout / ModelSettingsWorkspace / SpecialModelsWorkspace 零原生 select、零硬编码黑白、三子页 wiring 完整。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  readModelsAndProxyUnitSources,
  readWorkbenchPagesSources,
} from "./support/read-sources.ts";
import {
  defaultGeneralModelMeta,
  defaultModelSettingsPrefs,
  defaultParamsForCategory,
  inferSpecialModelCategory,
  mergeSpecialModelsCatalog,
  modelMetaKey,
  resolveModelSpecialCategory,
  sortModelsByPrefs,
  type GeneralModelMeta,
} from "../lib/model-settings-prefs.ts";
import type { ModelCatalogItem } from "../types.ts";

const webSrc = resolve(import.meta.dirname, "..");

test("sortModelsByPrefs：按 sortOrder 优先，其次按能力档位，最后按名称排序", () => {
  const list = [
    { providerId: "openai", id: "gpt-4.1-mini", name: "GPT-4.1 mini" },
    { providerId: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" },
    { providerId: "google", id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
    { providerId: "deepseek", id: "deepseek-r1", name: "DeepSeek R1" },
  ];
  const meta: Record<string, GeneralModelMeta> = {
    [modelMetaKey("openai", "gpt-4.1-mini")]: { ...defaultGeneralModelMeta(), tier: "fast", sortOrder: 1000 },
    [modelMetaKey("anthropic", "claude-sonnet-4")]: { ...defaultGeneralModelMeta(), tier: "flagship", sortOrder: 1000 },
    [modelMetaKey("google", "gemini-2.5-pro")]: { ...defaultGeneralModelMeta(), tier: "balanced", sortOrder: 10 },
    [modelMetaKey("deepseek", "deepseek-r1")]: { ...defaultGeneralModelMeta(), tier: "reasoning", sortOrder: 1000 },
  };
  const sorted = sortModelsByPrefs(list, meta);
  assert.deepEqual(
    sorted.map((item) => item.id),
    ["gemini-2.5-pro", "claude-sonnet-4", "deepseek-r1", "gpt-4.1-mini"],
  );
});

test("inferSpecialModelCategory 与 resolveModelSpecialCategory：准确区分绘画 / 音乐 / 3D / 语音与手动覆写", () => {
  assert.equal(inferSpecialModelCategory("imagen-3.0-generate-002", "Imagen 3"), "image");
  assert.equal(inferSpecialModelCategory("flux-1.1-pro", "FLUX 1.1 Pro"), "image");
  assert.equal(inferSpecialModelCategory("Kwai-Kolors/Kolors", "Kolors"), "image");
  assert.equal(inferSpecialModelCategory("Qwen/Qwen-Image", "Qwen Image"), "image");
  assert.equal(inferSpecialModelCategory("suno-v4", "Suno v4"), "music");
  assert.equal(inferSpecialModelCategory("lyria-realtime", "Lyria"), "music");
  assert.equal(inferSpecialModelCategory("tripo-v2.5", "Tripo 3D"), "3d");
  assert.equal(inferSpecialModelCategory("meshy-4", "Meshy 4"), "3d");
  assert.equal(inferSpecialModelCategory("whisper-1", "Whisper"), "audio");
  assert.equal(inferSpecialModelCategory("FunAudioLLM/CosyVoice2-0.5B", "CosyVoice2"), "audio");
  assert.equal(inferSpecialModelCategory("gpt-4o-mini-tts", "GPT-4o mini TTS"), "audio");
  assert.equal(inferSpecialModelCategory("gemini-2.5-pro", "Gemini 2.5 Pro"), null);
  assert.equal(inferSpecialModelCategory("claude-sonnet-4-5", "Claude Sonnet 4.5"), null);

  // 手动覆写：自定义未识别模型归类为绘画；已识别绘画模型移回一般对话模型
  const prefs = defaultModelSettingsPrefs();
  prefs.categoryOverrides[modelMetaKey("custom", "my-painter-v1")] = "image";
  prefs.categoryOverrides[modelMetaKey("siliconflow", "Kwai-Kolors/Kolors")] = "general";
  assert.equal(resolveModelSpecialCategory("custom", "my-painter-v1", "My Painter", prefs), "image");
  assert.equal(resolveModelSpecialCategory("siliconflow", "Kwai-Kolors/Kolors", "Kolors", prefs), null);
});

test("mergeSpecialModelsCatalog：合并云端特殊模型、推荐种子与本地导入模型并应用参数覆写", () => {
  const catalog: ModelCatalogItem[] = [
    {
      providerId: "google",
      id: "imagen-3.0-generate-002",
      name: "Imagen 3 Live",
      reasoning: false,
      contextWindow: 0,
      maxTokens: 0,
      configured: true,
      loaded: true,
    },
    {
      providerId: "openai",
      id: "gpt-4.1",
      name: "GPT-4.1",
      reasoning: false,
      contextWindow: 128000,
      maxTokens: 16384,
      configured: true,
      loaded: true,
    },
  ];
  const prefs = defaultModelSettingsPrefs();
  prefs.customSpecialModels.push({
    key: "local::comfyui-flux",
    id: "comfyui-flux",
    name: "Local ComfyUI FLUX",
    category: "image",
    providerId: "local",
    providerName: "本机 ComfyUI",
    source: "local",
    enabled: true,
    endpointUrl: "http://127.0.0.1:8188",
    params: { ...defaultParamsForCategory("image"), steps: 36 },
  });
  prefs.specialOverrides[modelMetaKey("google", "imagen-3.0-generate-002")] = {
    params: { aspectRatio: "16:9", quality: "ultra" },
  };

  const merged = mergeSpecialModelsCatalog(catalog, { google: "Google Gemini" }, prefs);
  const imagen = merged.find((item) => item.id === "imagen-3.0-generate-002");
  assert.ok(imagen, "云端检测到的 Imagen 3 应进入特殊模型目录");
  assert.equal(imagen.source, "cloud");
  assert.equal(imagen.enabled, true);
  assert.equal(imagen.params.aspectRatio, "16:9");
  assert.equal(imagen.params.quality, "ultra");

  const localFlux = merged.find((item) => item.key === "local::comfyui-flux");
  assert.ok(localFlux, "本地导入模型应保留在目录中");
  assert.equal(localFlux.params.steps, 36);

  assert.equal(
    merged.some((item) => item.id === "gpt-4.1"),
    false,
    "普通对话模型不应误入特殊模型目录",
  );
  // 4 个分类都应有默认参数
  assert.ok(defaultParamsForCategory("image").aspectRatio);
  assert.ok(defaultParamsForCategory("music").durationSec);
  assert.ok(defaultParamsForCategory("3d").meshFormat);
  assert.ok(defaultParamsForCategory("audio").voice);
});

test("静态工程门禁：三栏设置子导航组件合规且与 Pages / ProviderMenu 正确串联", () => {
  const files = [
    "components/SettingsSubnavLayout.tsx",
    "components/ModelSettingsWorkspace.tsx",
    "components/SpecialModelsWorkspace.tsx",
  ];
  for (const rel of files) {
    const src = readFileSync(resolve(webSrc, rel), "utf8");
    assert.doesNotMatch(src, /<select[\s>]/i, `${rel} 禁止出现原生 select`);
    assert.doesNotMatch(src, /#(?:fff|ffffff|000|000000)\b/i, `${rel} 禁止硬编码纯黑/纯白`);
  }

  const workspaceSrc = readFileSync(resolve(webSrc, "components/ModelSettingsWorkspace.tsx"), "utf8");
  assert.match(workspaceSrc, /id:\s*"general-models"/);
  assert.match(workspaceSrc, /id:\s*"providers"/);
  assert.match(workspaceSrc, /id:\s*"special-models"/);
  assert.match(workspaceSrc, /sectionMode="loaded-only"/);
  assert.match(workspaceSrc, /hideSpecialModels/);
  assert.match(workspaceSrc, /sectionMode="providers-only"/);
  assert.match(workspaceSrc, /<AccountChannelsSection/);
  assert.doesNotMatch(workspaceSrc, /<NetworkProxyPanel/, "网络代理已提升为设置独立一级页签，不再与模型设置形成双入口");

  const pagesSrc = readWorkbenchPagesSources();
  assert.match(pagesSrc, /import \{ ModelSettingsWorkspace \} from "(?:\.\/|\.\.\/\.\.\/components\/)ModelSettingsWorkspace\.tsx"/);
  assert.match(pagesSrc, /<ModelSettingsWorkspace/);
  assert.match(pagesSrc, /<NetworkProxyPanel/);

  const providerMenuSrc = readModelsAndProxyUnitSources();
  assert.match(providerMenuSrc, /sectionMode\?:\s*ProviderMenuSectionMode/);
  assert.match(providerMenuSrc, /hideSpecialModels\?:/);
  assert.match(providerMenuSrc, /data-testid="special-modality-badge"/);
  assert.match(providerMenuSrc, /data-testid="provider-model-special-badge"/);
  assert.match(providerMenuSrc, /focusProviderId\?:/);
});
