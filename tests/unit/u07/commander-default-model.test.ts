/**
 * U07#commander-default · 4 模拟模型矩阵独立验收 + D-17 原子写验证。
 *
 * 严格红线：
 * - 零真实模型/网络请求；
 * - 全部使用临时 `agentDir` 隔离并在 `t.after()` 清理，绝不触碰宿主机 `~/.calcite/agent/*`。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CalciteModelService,
  ProviderAvailabilityService,
  defaultQuotaScopeId,
  detectAmbiguousCommanderNodes,
  normalizeCommanderDefault,
} from "@calcite/node-agent";
import {
  atomicWriteFile,
  atomicWriteJson,
} from "../../../packages/node-agent/src/models-and-network/atomic-file.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function seedFourModelMatrix(agentDir: string, availability?: ProviderAvailabilityService) {
  const svc = await CalciteModelService.create({
    agentDir,
    installGlobalFetch: false,
    ...(availability ? { availability } : {}),
  });
  await svc.upsertCustomProvider({
    providerId: "mock-hub",
    name: "Mock Hub",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "sk-mock-hub-0001",
    models: [
      { id: "assistant-model", name: "Assistant Model", reasoning: false },
      { id: "assistant-v2-model", name: "Assistant V2", reasoning: false },
      { id: "commander-default-model", name: "Commander Default", reasoning: true },
      { id: "l2-explicit-model", name: "L2 Explicit Commander", reasoning: true },
      { id: "worker-model", name: "Worker Model", reasoning: false },
      { id: "prefab-model", name: "Prefab Default Model", reasoning: false },
      { id: "auto-filled-model", name: "Auto-Filled Model", reasoning: false },
    ],
  });
  await svc.upsertCustomProvider({
    providerId: "mock-quota-provider",
    name: "Mock Quota Provider",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:11435/v1",
    apiKey: "sk-mock-quota-9999",
    models: [
      { id: "opencode-commander", name: "OpenCode Commander", reasoning: true },
    ],
  });
  await svc.setDefaults({
    defaultProviderId: "mock-hub",
    defaultModelId: "worker-model",
    copilotProviderId: "mock-hub",
    copilotModelId: "assistant-model",
  });
  return svc;
}

test("D-17 atomicWriteFile / atomicWriteJson: creates nested dirs and writes valid content", (t) => {
  const dir = makeTempDir("calcite-u07-atomic-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const textPath = join(dir, "nested", "hello.txt");
  atomicWriteFile(textPath, "atomic-ok", 0o600);
  assert.equal(readFileSync(textPath, "utf8"), "atomic-ok");

  const jsonPath = join(dir, "nested", "state.json");
  atomicWriteJson(jsonPath, { schemaVersion: 1, ok: true }, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(jsonPath, "utf8")), { schemaVersion: 1, ok: true });
  if (process.platform !== "win32") {
    assert.equal(statSync(jsonPath).mode & 0o777, 0o600);
  }
});

test("U07#commander-default: default null preserves rootAssistantOverride inheritance chain", async (t) => {
  const dir = makeTempDir("calcite-u07-cmd-inherit-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const svc = await seedFourModelMatrix(dir);
  assert.equal(svc.getCommanderDefault(), null);

  // 未启用独立默认时：rootAssistantOverride 优先于指挥官节点配置
  const l1 = svc.resolveModelForGovernanceRole({
    role: "commander",
    explicit: { provider: "mock-hub", model: "l2-explicit-model" },
    selectionSource: "user_explicit",
    rootAssistantOverride: { provider: "mock-hub", model: "assistant-model" },
  });
  assert.equal(l1.ok, true);
  if (l1.ok) {
    assert.equal(l1.providerId, "mock-hub");
    assert.equal(l1.modelId, "assistant-model");
    assert.equal(l1.source, "root_assistant_override");
  }

  // 无 rootAssistantOverride 时回落节点显式配置
  const l1NoRoot = svc.resolveModelForGovernanceRole({
    role: "commander",
    explicit: { provider: "mock-hub", model: "l2-explicit-model" },
    selectionSource: "user_explicit",
    rootAssistantOverride: null,
  });
  assert.equal(l1NoRoot.ok, true);
  if (l1NoRoot.ok) {
    assert.equal(l1NoRoot.modelId, "l2-explicit-model");
    assert.equal(l1NoRoot.source, "node_explicit");
  }

  // 无任何覆盖时回落默认配置
  const l1Default = svc.resolveModelForGovernanceRole({ role: "commander" });
  assert.equal(l1Default.ok, true);
  if (l1Default.ok) {
    assert.equal(l1Default.modelId, "worker-model");
    assert.equal(l1Default.source, "default");
  }
});

test("U07#commander-default: 4-mock-model matrix, provenance guard, assistant isolation, reload persistence & clear", async (t) => {
  const dir = makeTempDir("calcite-u07-cmd-matrix-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const svc = await seedFourModelMatrix(dir);
  const saved = await svc.setCommanderDefault({
    providerId: "mock-hub",
    modelId: "commander-default-model",
  });
  assert.deepEqual(saved, { providerId: "mock-hub", modelId: "commander-default-model" });
  assert.ok(existsSync(join(dir, "defaults.json")));

  // 1) L1 指挥官（无显式指定）：走 commanderDefault，忽略 rootAssistantOverride
  const l1 = svc.resolveModelForGovernanceRole({
    role: "commander",
    rootAssistantOverride: { provider: "mock-hub", model: "assistant-model" },
  });
  assert.equal(l1.ok, true);
  if (l1.ok) {
    assert.equal(l1.modelId, "commander-default-model");
    assert.equal(l1.source, "commander_default");
  }

  // 2) L2 指挥官（用户明确指定 user_explicit）：保留 explicitL2Commander
  const l2 = svc.resolveModelForGovernanceRole({
    role: "commander",
    explicit: { provider: "mock-hub", model: "l2-explicit-model" },
    selectionSource: "user_explicit",
    rootAssistantOverride: { provider: "mock-hub", model: "assistant-model" },
  });
  assert.equal(l2.ok, true);
  if (l2.ok) {
    assert.equal(l2.modelId, "l2-explicit-model");
    assert.equal(l2.source, "commander_explicit");
  }

  // 3) 预制件自带值 / 自动填充值 / 未知来源绝不能冒充 user_explicit
  for (const [source, model] of [
    ["prefab_default", "prefab-model"],
    ["auto_filled", "auto-filled-model"],
    ["unknown", "l2-explicit-model"],
    [undefined, "l2-explicit-model"],
  ] as const) {
    const res = svc.resolveModelForGovernanceRole({
      role: "commander",
      explicit: { provider: "mock-hub", model },
      selectionSource: source,
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.modelId, "commander-default-model", `source=${String(source)} 不可覆盖指挥官默认`);
      assert.equal(res.source, "commander_default");
    }
  }

  // 4) 切换根助手模型只影响助手自身，不影响指挥官
  await svc.setDefaults({ copilotProviderId: "mock-hub", copilotModelId: "assistant-v2-model" });
  const assistantRes = svc.resolveModelForGovernanceRole({ role: "assistant" });
  assert.equal(assistantRes.ok, true);
  if (assistantRes.ok) {
    assert.equal(assistantRes.modelId, "assistant-v2-model");
    assert.equal(assistantRes.source, "default");
  }
  const l1AfterAssistantSwitch = svc.resolveModelForGovernanceRole({
    role: "commander",
    rootAssistantOverride: { provider: "mock-hub", model: "assistant-v2-model" },
  });
  assert.equal(l1AfterAssistantSwitch.ok, true);
  if (l1AfterAssistantSwitch.ok) {
    assert.equal(l1AfterAssistantSwitch.modelId, "commander-default-model");
    assert.equal(l1AfterAssistantSwitch.source, "commander_default");
  }

  // 5) 普通工作节点保持自身解析（explicit / default）
  const workerDefault = svc.resolveModelForGovernanceRole({ role: "worker" });
  assert.equal(workerDefault.ok, true);
  if (workerDefault.ok) {
    assert.equal(workerDefault.modelId, "worker-model");
    assert.equal(workerDefault.source, "default");
  }
  const workerExplicit = svc.resolveModelForGovernanceRole({
    role: "worker",
    explicit: { provider: "mock-hub", model: "prefab-model" },
  });
  assert.equal(workerExplicit.ok, true);
  if (workerExplicit.ok) {
    assert.equal(workerExplicit.modelId, "prefab-model");
    assert.equal(workerExplicit.source, "node_explicit");
  }

  // 6) 重启重载（新建服务实例读同一 agentDir）保留 commanderDefault
  const reloaded = await CalciteModelService.create({ agentDir: dir, installGlobalFetch: false });
  assert.deepEqual(reloaded.getCommanderDefault(), {
    providerId: "mock-hub",
    modelId: "commander-default-model",
  });
  const l1Reloaded = reloaded.resolveModelForGovernanceRole({
    role: "commander",
    rootAssistantOverride: { provider: "mock-hub", model: "assistant-v2-model" },
  });
  assert.equal(l1Reloaded.ok, true);
  if (l1Reloaded.ok) {
    assert.equal(l1Reloaded.modelId, "commander-default-model");
    assert.equal(l1Reloaded.source, "commander_default");
  }

  // 7) 清空 commanderDefault 恢复沿用原有设置
  assert.equal(await reloaded.setCommanderDefault(null), null);
  const restored = reloaded.resolveModelForGovernanceRole({
    role: "commander",
    rootAssistantOverride: { provider: "mock-hub", model: "assistant-v2-model" },
  });
  assert.equal(restored.ok, true);
  if (restored.ok) {
    assert.equal(restored.modelId, "assistant-v2-model");
    assert.equal(restored.source, "root_assistant_override");
  }
});

test("U07#commander-default: detectAmbiguousCommanderNodes warns only unknown provenance commander nodes", () => {
  const report = detectAmbiguousCommanderNodes([
    { nodeId: "cmd-explicit", role: "commander", provider: "mock-hub", model: "m1", selectionSource: "user_explicit" },
    { nodeId: "cmd-prefab", role: "commander", provider: "mock-hub", model: "m2", selectionSource: "prefab_default" },
    { nodeId: "cmd-auto", role: "commander", provider: "mock-hub", model: "m3", selectionSource: "auto_filled" },
    { nodeId: "cmd-unknown-1", label: "Top Commander", role: "commander", provider: "mock-hub", model: "m4", selectionSource: "unknown" },
    { nodeId: "cmd-unknown-2", role: "commander", model: "m5" },
    { nodeId: "cmd-empty", role: "commander" },
    { nodeId: "worker-unknown", role: "worker", provider: "mock-hub", model: "m6" },
  ]);
  assert.deepEqual(
    report.map((r) => r.nodeId),
    ["cmd-unknown-1", "cmd-unknown-2"],
  );
  assert.equal(report[0]?.label, "Top Commander");
  assert.equal(report[0]?.selectionSource, "unknown");
});

test("U07#commander-default: honors F-01 quota gate without silently switching models", async (t) => {
  const dir = makeTempDir("calcite-u07-cmd-quota-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.UTC(2026, 11, 19, 12, 0, 0);
  const resetAt = Date.UTC(2026, 11, 20, 6, 0, 0);
  const availability = new ProviderAvailabilityService({
    agentDir: dir,
    now: () => now,
    adapters: [
      {
        id: "mock-quota",
        matches: (ctx) => ctx.providerId === "mock-quota-provider",
        classifyError: (ctx) => ({
          category: "shared_quota_exhausted",
          sharedQuotaScopeId: defaultQuotaScopeId(ctx),
          providerId: ctx.providerId,
          ...(ctx.modelId ? { modelId: ctx.modelId } : {}),
          sanitizedReason: "Weekly quota reached",
          resetAtMs: resetAt,
          unit: "allowance",
          source: "mock-quota",
          observedAtMs: now,
        }),
      },
    ],
  });

  const svc = await seedFourModelMatrix(dir, availability);
  await svc.setCommanderDefault({
    providerId: "mock-quota-provider",
    modelId: "opencode-commander",
  });

  const fp = svc.getCredentialFingerprint("mock-quota-provider");
  availability.observeError(
    {
      providerId: "mock-quota-provider",
      modelId: "opencode-commander",
      ...(fp ? { credentialFingerprint: fp } : {}),
    },
    new Error("Weekly quota reached"),
  );

  const res = svc.resolveModelForGovernanceRole({ role: "commander" });
  assert.equal(res.ok, true);
  if (res.ok) {
    // 绝不静默切换为其他付费或默认模型
    assert.equal(res.providerId, "mock-quota-provider");
    assert.equal(res.modelId, "opencode-commander");
    assert.equal(res.source, "commander_default");
    assert.equal(res.availability?.allowed, false);
    if (res.availability && !res.availability.allowed) {
      assert.equal(res.availability.state.resetAtMs, resetAt);
    }
  }
});

test("U07#commander-default: ranking updates never mutate saved choice & validation rejects bad inputs", async (t) => {
  const dir = makeTempDir("calcite-u07-cmd-rank-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const svc = await seedFourModelMatrix(dir);
  await svc.setCommanderDefault({
    providerId: "mock-hub",
    modelId: "commander-default-model",
  });

  // 触发榜单刷新（无 Key 返回未配置态，不修改已保存的 commanderDefault）
  await svc.rankingsAction({ action: "refresh", force: true }).catch(() => {});
  assert.deepEqual(svc.getCommanderDefault(), {
    providerId: "mock-hub",
    modelId: "commander-default-model",
  });

  // 参数校验
  assert.throws(() => normalizeCommanderDefault({ providerId: "mock-hub", modelId: "" }));
  await assert.rejects(() => svc.setCommanderDefault({ providerId: "no-such-provider", modelId: "x" }));
  await assert.rejects(() => svc.setCommanderDefault({ providerId: "mock-hub", modelId: "no-such-model" }));

  // 删除所引用的自定义 Provider 时自动清空 commanderDefault
  await svc.setCommanderDefault({
    providerId: "mock-quota-provider",
    modelId: "opencode-commander",
  });
  await svc.deleteCustomProvider("mock-quota-provider");
  assert.equal(svc.getCommanderDefault(), null);
});
