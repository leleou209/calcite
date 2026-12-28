import test from "node:test";
import assert from "node:assert/strict";
import {
  groupSelectableAssistantModels,
  resolveEffectiveAssistantModel,
} from "../lib/assistant-hud-logic.ts";
import { readAssistantUnitSources } from "./support/read-sources.ts";
import type { ModelCatalogItem, ProviderSummary } from "../types.ts";

const PROVIDERS: ProviderSummary[] = [
  { id: "stale-provider", name: "Stale Provider", kind: "custom", configured: false, modelCount: 1, sampleModelIds: ["old-m"], enabledModelIds: [] },
  { id: "active-provider", name: "Active Provider", kind: "custom", configured: true, modelCount: 1, sampleModelIds: ["gpt-5"], enabledModelIds: ["gpt-5"] },
];

const MODELS: ModelCatalogItem[] = [
  { providerId: "stale-provider", id: "old-m", name: "Old Model", reasoning: false, contextWindow: 128000, maxTokens: 8192, configured: false, loaded: false },
  { providerId: "active-provider", id: "gpt-5", name: "GPT-5", reasoning: true, contextWindow: 128000, maxTokens: 8192, configured: true, loaded: true },
];

test("resolveEffectiveAssistantModel: falls back when null or pointing to unconfigured provider on cold boot", () => {
  const groups = groupSelectableAssistantModels(MODELS, PROVIDERS);

  // 1. Cold boot before system.info resolves: activeAssistantModel is null
  const fromNull = resolveEffectiveAssistantModel(null, groups, MODELS, PROVIDERS);
  assert.ok(fromNull);
  assert.equal(fromNull.providerId, "active-provider");
  assert.equal(fromNull.modelId, "gpt-5");

  // 2. Stale/unconfigured defaultModel from system.info should NOT override a working loaded model
  const fromStale = resolveEffectiveAssistantModel(
    { providerId: "stale-provider", modelId: "old-m" },
    groups,
    MODELS,
    PROVIDERS,
  );
  assert.ok(fromStale);
  assert.equal(fromStale.providerId, "active-provider");
  assert.equal(fromStale.modelId, "gpt-5");

  // 3. Valid configured activeAssistantModel is preserved
  const fromValid = resolveEffectiveAssistantModel(
    { providerId: "active-provider", modelId: "gpt-5" },
    groups,
    MODELS,
    PROVIDERS,
  );
  assert.ok(fromValid);
  assert.equal(fromValid.providerId, "active-provider");
  assert.equal(fromValid.modelId, "gpt-5");
});

test("AssistantDrawer static guard: assistant.send_message sends unified effectiveSendModel matching bottom-bar display", () => {
  const src = readAssistantUnitSources();
  assert.ok(src.includes("resolveEffectiveAssistantModel("));
  assert.ok(src.includes("const effectiveSendModel = activeModelDisplay ?? activeAssistantModel;"));
  assert.ok(src.includes("provider: effectiveSendModel.providerId, model: effectiveSendModel.modelId"));
});
