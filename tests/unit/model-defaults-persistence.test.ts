/**
 * 回归测试：模型设置保存与恢复（setDefaults 空串防御、system.info 透出 thinkingLevel/commanderDefault、loaded-models 持久化）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createCalciteDaemon } from "../../apps/daemon/src/index.ts";
import { CalciteModelService } from "../../packages/node-agent/src/index.ts";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "calcite-model-defaults-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

describe("Model Settings Persistence & system.info Sync", () => {
  it("accepts empty-string optional provider fields in model.set_defaults, persists all defaults, and returns them via system.info", async () => {
    await withTempDir(async (dir) => {
      const agentDir = join(dir, "agent");
      const daemon = await createCalciteDaemon({
        workspaceDir: dir,
        agentDir,
        port: 0,
        governancePump: false,
        triggerAutoStart: false,
        startProxyGateway: false,
        warmUpCapabilities: false,
        testIsolated: true,
      });

      const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        const res = await daemon.router.dispatch({ id: 1, method, params });
        if ("error" in res) throw new Error(`RPC ${method} failed: ${res.error.message}`);
        return res.result as T;
      };

      try {
        // 1. 注册一个自定义厂商并勾选已载入模型
        await rpc("model.upsert_custom_provider", {
          providerId: "my-local",
          name: "My Local",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:11434/v1",
          apiKey: "test-key-1234",
          models: [
            { id: "qwen-test", name: "Qwen Test", reasoning: true, contextWindow: 128000 },
            { id: "deepseek-test", name: "DeepSeek Test", reasoning: true, contextWindow: 128000 },
          ],
        });
        await rpc("model.set_loaded_models", {
          providerId: "my-local",
          modelIds: ["qwen-test", "deepseek-test"],
        });

        // 2. 模拟 ProviderMenu.tsx 发送空串 copilotProviderId: ""（历史回归点：曾抛出 Copilot Provider 不存在）
        const saved1 = await rpc<Record<string, unknown>>("model.set_defaults", {
          defaultProviderId: "my-local",
          defaultModelId: "qwen-test",
          copilotProviderId: "",
          copilotModelId: "",
          thinkingLevel: "high",
          commanderDefault: { providerId: "my-local", modelId: "deepseek-test" },
        });
        assert.equal(saved1.defaultProviderId, "my-local");
        assert.equal(saved1.defaultModelId, "qwen-test");
        assert.equal(saved1.copilotProviderId, undefined);
        assert.equal(saved1.thinkingLevel, "high");
        assert.deepEqual(saved1.commanderDefault, { providerId: "my-local", modelId: "deepseek-test" });

        // 3. system.info 必须完整透出 defaultModel / thinkingLevel / commanderDefault
        const info1 = await rpc<{
          defaultModel?: { providerId: string; modelId: string };
          copilotModel?: { providerId: string; modelId: string };
          thinkingLevel?: string;
          commanderDefault?: { providerId: string; modelId: string } | null;
        }>("system.info", {});
        assert.deepEqual(info1.defaultModel, { providerId: "my-local", modelId: "qwen-test" });
        assert.equal(info1.copilotModel, undefined);
        assert.equal(info1.thinkingLevel, "high");
        assert.deepEqual(info1.commanderDefault, { providerId: "my-local", modelId: "deepseek-test" });

        // 4. 设置 copilotModel 同样能正确落盘与透出
        await rpc("model.set_defaults", {
          copilotProviderId: "my-local",
          copilotModelId: "deepseek-test",
        });
        const info2 = await rpc<{
          copilotModel?: { providerId: string; modelId: string };
        }>("system.info", {});
        assert.deepEqual(info2.copilotModel, { providerId: "my-local", modelId: "deepseek-test" });
      } finally {
        await daemon.close("restart_test");
      }

      // 5. 重启新 Daemon 实例：所有配置（defaults + loaded-models）必须从磁盘完整恢复
      const daemon2 = await createCalciteDaemon({
        workspaceDir: dir,
        agentDir,
        port: 0,
        governancePump: false,
        triggerAutoStart: false,
        startProxyGateway: false,
        warmUpCapabilities: false,
        testIsolated: true,
      });
      try {
        const rpc2 = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
          const res = await daemon2.router.dispatch({ id: 1, method, params });
          if ("error" in res) throw new Error(`RPC ${method} failed: ${res.error.message}`);
          return res.result as T;
        };
        const infoAfterRestart = await rpc2<{
          defaultModel?: { providerId: string; modelId: string };
          copilotModel?: { providerId: string; modelId: string };
          thinkingLevel?: string;
          commanderDefault?: { providerId: string; modelId: string } | null;
        }>("system.info", {});
        assert.deepEqual(infoAfterRestart.defaultModel, { providerId: "my-local", modelId: "qwen-test" });
        assert.deepEqual(infoAfterRestart.copilotModel, { providerId: "my-local", modelId: "deepseek-test" });
        assert.equal(infoAfterRestart.thinkingLevel, "high");
        assert.deepEqual(infoAfterRestart.commanderDefault, { providerId: "my-local", modelId: "deepseek-test" });

        const models = await rpc2<Array<{ providerId: string; id: string; loaded?: boolean }>>("model.list_models", {
          providerId: "my-local",
          onlyLoaded: true,
        });
        assert.deepEqual(models.map((m) => m.id).sort(), ["deepseek-test", "qwen-test"]);
      } finally {
        await daemon2.close("test_end");
      }
    });
  });

  it("keeps all configured builtin and custom providers in hasConfiguredAuth and loaded models across restarts (no availability refresh race)", async () => {
    await withTempDir(async (dir) => {
      const agentDir = join(dir, "agent");
      const svc1 = await CalciteModelService.create({ agentDir, installGlobalFetch: false });
      try {
        await svc1.upsertCustomProvider({
          providerId: "siliconflow-test",
          name: "SiliconFlow Test",
          api: "openai-completions",
          baseUrl: "https://api.siliconflow.cn/v1",
          apiKey: "sk-sf-test-0001",
          models: [{ id: "sf-model-1", name: "SF Model 1", reasoning: false, contextWindow: 128000 }],
        });
        await svc1.setProviderKey("opencode-go", "oc-test-0001");
        await svc1.setProviderKey("deepseek", "sk-ds-test-0001");
        await svc1.setProviderKey("google", "AIza-test-0001");
        const dsModels = await svc1.listModels("deepseek");
        assert.ok(dsModels.length > 0, "deepseek builtin catalog should exist");
        const firstDsId = dsModels[0]!.id;
        await svc1.setLoadedModels("deepseek", [firstDsId]);
        await svc1.setLoadedModels("google", []);
      } finally {
        await svc1.close();
      }

      // 连续 3 次冷启动，验证 registerNativeProvider + registerProvider 后台 refresh 不会把 deepseek 从 configuredProviders 中冲掉
      for (let round = 0; round < 3; round += 1) {
        const svc = await CalciteModelService.create({ agentDir, installGlobalFetch: false });
        try {
          const rt = svc.getRuntime();
          for (const pid of ["siliconflow-test", "opencode-go", "deepseek", "google"]) {
            assert.equal(rt.hasConfiguredAuth(pid), true, `round ${round}: runtime.hasConfiguredAuth(${pid}) must be true`);
          }
          const dsModels = await svc.listModels("deepseek");
          assert.ok(dsModels.every((m) => m.configured === true), `round ${round}: all deepseek models must be configured=true`);
          assert.equal(dsModels.filter((m) => m.loaded === true).length, 1, `round ${round}: exactly 1 deepseek model should remain loaded`);

          // 立即二次勾选/取消也必须立刻反映在 listModels 中（不再点击立刻弹回）
          const targetId = dsModels[0]!.id;
          await svc.setLoadedModels("deepseek", []);
          assert.equal((await svc.listModels("deepseek")).filter((m) => m.loaded === true).length, 0);
          await svc.setLoadedModels("deepseek", [targetId]);
          const reloaded = await svc.listModels("deepseek");
          assert.equal(reloaded.find((m) => m.id === targetId)?.loaded, true);
        } finally {
          await svc.close();
        }
      }
    });
  });
});
