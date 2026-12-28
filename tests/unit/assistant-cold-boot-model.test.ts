import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CalciteModelService } from "@calcite/node-agent";
import { PiSessionRunner } from "@calcite/copilot";
import { createRpcRouterV2 } from "@calcite/rpc";

test("system.info exposes copilotModel alongside defaultModel for cold-boot assistant restoration", async () => {
  const router = createRpcRouterV2({
    workspaceDir: process.cwd(),
    getModelInfo: async () => ({
      configuredProviders: 1,
      defaultModel: { providerId: "openai", modelId: "gpt-4.1" },
      copilotModel: { providerId: "custom-relay", modelId: "claude-sonnet-4-5" },
    }),
  });

  const res = await router.dispatch({ id: 1, method: "system.info", params: {} });
  assert.ok("result" in res);
  const info = res.result as {
    defaultModel?: { providerId: string; modelId: string };
    copilotModel?: { providerId: string; modelId: string };
  };
  assert.deepEqual(info.copilotModel, { providerId: "custom-relay", modelId: "claude-sonnet-4-5" });
  assert.deepEqual(info.defaultModel, { providerId: "openai", modelId: "gpt-4.1" });
});

test("CalciteModelService.resolveModelForNode falls back from stale copilot default to defaultModel and loaded models after restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-cold-boot-"));
  try {
    const svc1 = await CalciteModelService.create({ agentDir: dir });
    await svc1.upsertCustomProvider({
      providerId: "relay-a",
      name: "Relay A",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18080/v1",
      apiKey: "sk-test-key-1234",
      models: [
        { id: "model-unloaded", name: "Unloaded" },
        { id: "model-loaded", name: "Loaded Chat" },
      ],
    });
    await svc1.setLoadedModels("relay-a", ["model-loaded"]);
    // Simulate a stale defaults.json left over on disk before restart
    writeFileSync(
      join(dir, "defaults.json"),
      JSON.stringify({ schemaVersion: 1, copilotProviderId: "nonexistent-provider", copilotModelId: "stale-model" }),
      "utf8",
    );

    // Simulate cold restart with a fresh CalciteModelService instance reading disk state
    const svc2 = await CalciteModelService.create({ agentDir: dir });
    const resolved = svc2.resolveModelForNode({}, "copilot");
    assert.equal(resolved.ok, true);
    if (resolved.ok) {
      assert.equal(resolved.providerId, "relay-a");
      assert.equal(resolved.modelId, "model-loaded");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PiSessionRunner.createSession forwards deps.modelOverride to modelService.resolveModelForNode", async () => {
  let seenCfg: { model?: string; provider?: string } | undefined;
  const runner = new PiSessionRunner({
    cwd: process.cwd(),
    modelService: {
      agentDir: process.cwd(),
      getRuntime: () => ({}),
      resolveModelForNode: (cfg) => {
        seenCfg = cfg;
        return { ok: false, code: "MODEL_NOT_CONFIGURED", reason: "stub_stop" };
      },
    },
  });

  await assert.rejects(
    () =>
      runner.createSession({
        tools: [],
        systemPrompt: "test",
        modelOverride: { provider: "relay-a", model: "model-loaded" },
      }),
    /ModelNotConfiguredError|模型未配置/,
  );
  assert.deepEqual(seenCfg, { provider: "relay-a", model: "model-loaded" });
});
