/** W3-1/W3-2：内置 Pi ModelService 单元测试（独立 agentDir / 密钥脱敏 / 三级路由）。 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  CalciteModelService,
  maskApiKey,
  redactErrorText,
  resolveCalciteAgentDir,
} from "@calcite/node-agent";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-wave3-model-"));
}

async function makeService(dir: string): Promise<CalciteModelService> {
  return CalciteModelService.create({ agentDir: dir });
}

test("maskApiKey / redactErrorText：短 Key 全掩码，长 Key 保留首尾，错误文本脱敏", () => {
  assert.equal(maskApiKey("sk-123"), "****");
  assert.equal(maskApiKey("sk-ant-api03-xxxx9f2a"), "sk-a***9f2a");
  const redacted = redactErrorText("request failed for sk-abcd1234EFGH url=http://x");
  assert.ok(!redacted.includes("sk-abcd1234EFGH"));
  assert.ok(redacted.includes("[REDACTED]"));
});

test("独立 agentDir：密钥 0600 原子持久化，跨实例重启仍 configured 且仅回显脱敏", async () => {
  const dir = tmp();
  try {
    const s1 = await makeService(dir);
    const upserted = await s1.upsertCustomProvider({
      providerId: "custom-relay",
      name: "中转",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      models: [{ id: "qwen2.5-coder:14b", name: "Qwen Coder" }],
    });
    assert.equal(upserted.configured, true, "loopback 无密钥自动 local-no-key");
    await s1.setProviderKey("custom-relay", "sk-secret-key-123456");
    const authFile = join(dir, "auth.json");
    assert.ok(existsSync(authFile));
    const parsed = JSON.parse(readFileSync(authFile, "utf8"));
    assert.equal(parsed["custom-relay"].type, "api_key");
    if (process.platform !== "win32") {
      assert.equal(statSync(authFile).mode & 0o777, 0o600);
    }
    // models.json 不含明文 Key
    const modelsText = readFileSync(join(dir, "models.json"), "utf8");
    assert.ok(!modelsText.includes("sk-secret-key-123456"));

    const s2 = await makeService(dir);
    const providers = await s2.listProviders();
    const p = providers.find((x) => x.id === "custom-relay")!;
    assert.equal(p.configured, true);
    assert.equal(p.keyMask, "sk-s***3456", "脱敏预览");
    assert.ok(!JSON.stringify(p).includes("sk-secret-key-123456"), "绝不返回明文");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("removeProviderKey：删除凭证后 configured=false", async () => {
  const dir = tmp();
  try {
    const s = await makeService(dir);
    await s.upsertCustomProvider({
      providerId: "p1",
      name: "P1",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      models: [{ id: "m1" }],
    });
    await s.setProviderKey("p1", "sk-abc");
    const removed = await s.removeProviderKey("p1");
    assert.equal(removed.configured, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("upsertCustomProvider：非法 baseUrl / 内置保留 ID / 空模型一律拒绝", async () => {
  const dir = tmp();
  try {
    const s = await makeService(dir);
    await assert.rejects(
      () => s.upsertCustomProvider({
        providerId: "bad",
        name: "bad",
        api: "openai-completions",
        baseUrl: "file:///etc/passwd",
        models: [{ id: "m" }],
      }),
      /http\/https|baseUrl/i,
    );
    await assert.rejects(
      () => s.upsertCustomProvider({
        providerId: "anthropic",
        name: "x",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        models: [{ id: "m" }],
      }),
      /内置/,
    );
    await assert.rejects(
      () => s.upsertCustomProvider({
        providerId: "empty",
        name: "x",
        api: "openai-completions",
        baseUrl: "https://api.example.com/v1",
        models: [],
      }),
      /至少需要 1 个模型/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("testConnection：远端失败返回结构化 ok:false 且错误脱敏（不抛）", async () => {
  const dir = tmp();
  try {
    const s = await makeService(dir);
    await s.upsertCustomProvider({
      providerId: "dead",
      name: "dead",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "sk-test-dead-key",
      models: [{ id: "m1" }],
    });
    const res = await s.testConnection("dead", "m1", 800);
    assert.equal(res.ok, false);
    assert.equal(res.providerId, "dead");
    assert.ok(typeof res.latencyMs === "number");
    assert.ok(!JSON.stringify(res).includes("sk-test-dead-key"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveModelForNode：三级解析（显式 provider+model / 纯 modelId / defaults）", async () => {
  const dir = tmp();
  try {
    const s = await makeService(dir);
    await s.upsertCustomProvider({
      providerId: "acme",
      name: "Acme",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      models: [{ id: "coder-x", name: "Coder X" }],
    });
    const explicit = s.resolveModelForNode({ provider: "acme", model: "coder-x" });
    assert.equal(explicit.ok, true);
    if (explicit.ok) assert.equal(explicit.source, "node_explicit");

    const lookup = s.resolveModelForNode({ model: "coder-x" });
    assert.equal(lookup.ok, true);
    if (lookup.ok) assert.equal(lookup.source, "node_model_lookup");

    await s.setDefaults({ defaultProviderId: "acme", defaultModelId: "coder-x" });
    const fallback = s.resolveModelForNode({});
    assert.equal(fallback.ok, true);
    if (fallback.ok) assert.equal(fallback.source, "defaults");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveModelForNode：未配置任何模型返回 MODEL_NOT_CONFIGURED", async () => {
  const dir = tmp();
  try {
    const s = await makeService(dir);
    const res = s.resolveModelForNode({});
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, "MODEL_NOT_CONFIGURED");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveCalciteAgentDir：显式 > 环境变量 > ~/.calcite/agent", () => {
  const explicit = resolveCalciteAgentDir("/tmp/explicit-calcite-agent");
  assert.equal(explicit, resolve("/tmp/explicit-calcite-agent"));
  const old = process.env.CALCITE_AGENT_DIR;
  process.env.CALCITE_AGENT_DIR = "/tmp/env-calcite-agent";
  assert.equal(resolveCalciteAgentDir(undefined), resolve("/tmp/env-calcite-agent"));
  if (old === undefined) delete process.env.CALCITE_AGENT_DIR;
  else process.env.CALCITE_AGENT_DIR = old;
});

test("listModels：onlyConfigured 过滤 + 未知 provider 404", async () => {
  const dir = tmp();
  try {
    const s = await makeService(dir);
    await s.upsertCustomProvider({
      providerId: "p1",
      name: "P1",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      models: [{ id: "m1" }],
    });
    const all = await s.listModels();
    assert.ok(all.some((m) => m.providerId === "p1" && m.id === "m1"));
    const configured = await s.listModels(undefined, true);
    assert.ok(configured.every((m) => m.configured));
    await assert.rejects(
      () => s.listModels("ghost"),
      (err: unknown) => err instanceof Error && /provider/.test((err as Error).message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setDefaults：持久化 + 未知 Provider 拒绝", async () => {
  const dir = tmp();
  try {
    const s = await makeService(dir);
    await s.upsertCustomProvider({
      providerId: "p1",
      name: "P1",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      models: [{ id: "m1" }],
    });
    await s.setDefaults({ defaultProviderId: "p1", defaultModelId: "m1", thinkingLevel: "low" });
    const s2 = await makeService(dir);
    assert.equal(s2.getDefaults().defaultModelId, "m1");
    assert.equal(s2.getDefaults().thinkingLevel, "low");
    await assert.rejects(
      () => s.setDefaults({ defaultProviderId: "ghost" }),
      /Provider 不存在|不存在/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deleteCustomProvider：删除后 listModels 不可见；内置 provider 禁止删除", async () => {
  const dir = tmp();
  try {
    const s = await makeService(dir);
    await s.upsertCustomProvider({
      providerId: "p1",
      name: "P1",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      models: [{ id: "m1" }],
    });
    const del = await s.deleteCustomProvider("p1");
    assert.equal(del.ok, true);
    const models = await s.listModels();
    assert.ok(!models.some((m) => m.providerId === "p1"));
    await assert.rejects(
      () => s.deleteCustomProvider("anthropic"),
      /内置/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveModelForNode：无 defaults 时自动选用首个已配 Provider", async () => {
  const dir = tmp();
  try {
    const s = await makeService(dir);
    await s.upsertCustomProvider({
      providerId: "acme",
      name: "Acme",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      models: [{ id: "coder" }],
    });
    const res = s.resolveModelForNode({});
    assert.equal(res.ok, true);
    if (res.ok) assert.equal(res.source, "auto_first_configured");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveModelForNode：modelId 属于未配 Key 的 Provider → MODEL_NOT_CONFIGURED", async () => {
  const dir = tmp();
  try {
    const s = await makeService(dir);
    await s.upsertCustomProvider({
      providerId: "acme",
      name: "Acme",
      api: "openai-completions",
      baseUrl: "https://api.acme.example/v1",
      apiKey: "sk-initial",
      models: [{ id: "coder" }],
    });
    await s.removeProviderKey("acme");
    const res = s.resolveModelForNode({ model: "coder" });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, "MODEL_NOT_CONFIGURED");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
