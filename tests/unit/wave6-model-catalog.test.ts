/**
 * W6-1：模型服务升级单元测试（URL 自动规整 / 远端 /models 发现 / 已载入模型池）。
 *
 * —— 小P-A（Wave 6 Track A）
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CalciteModelService,
  normalizeProviderEndpoint,
  redactErrorText,
} from "@calcite/node-agent";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-wave6-model-"));
}

async function makeService(dir: string): Promise<CalciteModelService> {
  return CalciteModelService.create({ agentDir: dir });
}

async function startServer(
  handler: (req: { method?: string; url?: string; headers: Record<string, string | string[] | undefined> }, res: {
    writeHead: (code: number, headers?: Record<string, string>) => void;
    end: (body?: string) => void;
  }) => void,
): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    handler(req as never, res as never);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

test("W6-1：normalizeProviderEndpoint 剥离误粘贴后缀 + 裸域名补 /v1 + 版本路径保持原样", () => {
  // 剥离 /chat/completions（含末尾斜杠与空格）。
  const a = normalizeProviderEndpoint("  https://api.openai.com/v1/chat/completions/  ", "openai-completions");
  assert.equal(a.baseUrl, "https://api.openai.com/v1");
  assert.equal(a.changed, true);
  assert.match(a.hint ?? "", /\/chat\/completions/);

  // 剥离 /models（不区分大小写）。
  const b = normalizeProviderEndpoint("https://api.deepseek.com/v1/MODELS", "openai-completions");
  assert.equal(b.baseUrl, "https://api.deepseek.com/v1");
  assert.equal(b.changed, true);

  // 裸域名自动补 /v1。
  const c = normalizeProviderEndpoint("https://api.deepseek.com", "openai-completions");
  assert.equal(c.baseUrl, "https://api.deepseek.com/v1");
  assert.equal(c.changed, true);

  const d = normalizeProviderEndpoint("http://127.0.0.1:11434", "openai-compatible");
  assert.equal(d.baseUrl, "http://127.0.0.1:11434/v1");

  // 已知自有版本路径保持原样，绝不强加 /v1。
  for (const path of ["/paas/v4", "/api/v3", "/v1beta", "/v4"]) {
    const kept = normalizeProviderEndpoint(`https://api.example.com${path}`, "openai-completions");
    assert.equal(kept.baseUrl, `https://api.example.com${path}`, `${path} 应保持原样`);
    assert.equal(kept.changed, false);
  }

  // anthropic / google 不补 /v1。
  const anthropic = normalizeProviderEndpoint("https://api.anthropic.com", "anthropic-messages");
  assert.equal(anthropic.baseUrl, "https://api.anthropic.com");
  assert.equal(anthropic.changed, false);
  const google = normalizeProviderEndpoint("https://generativelanguage.googleapis.com", "google-generative-ai");
  assert.equal(google.baseUrl, "https://generativelanguage.googleapis.com");

  // 非法协议不补路径、不抛。
  const bad = normalizeProviderEndpoint("file:///etc/passwd", "openai-completions");
  assert.equal(bad.baseUrl, "file:///etc/passwd");
});

test("W6-1：upsertCustomProvider 支持 openai-compatible 并自动规整 baseUrl 持久化", async () => {
  const dir = tmp();
  try {
    const s = await makeService(dir);
    const summary = await s.upsertCustomProvider({
      providerId: "acme",
      name: "Acme",
      api: "openai-compatible",
      baseUrl: "https://api.acme.example/chat/completions/",
      models: [{ id: "coder", name: "Acme Coder" }],
    });
    assert.equal(summary.api, "openai-completions");
    assert.equal(summary.baseUrl, "https://api.acme.example/v1");

    // 落盘为规整后的标准 Base URL + 规范化 api。
    const raw = JSON.parse(readFileSync(join(dir, "models.json"), "utf8")) as {
      providers: Record<string, { baseUrl: string; api: string }>;
    };
    assert.equal(raw.providers.acme.baseUrl, "https://api.acme.example/v1");
    assert.equal(raw.providers.acme.api, "openai-completions");

    // 重启后仍读回收整结果。
    const s2 = await makeService(dir);
    const again = (await s2.listProviders()).find((p) => p.id === "acme");
    assert.equal(again?.baseUrl, "https://api.acme.example/v1");
    assert.equal(again?.api, "openai-completions");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W6-1：discoverRemoteModels 拉取 OpenAI /models 并规整端点", async () => {
  const seen: Array<{ url?: string; auth?: string }> = [];
  const { server, port } = await startServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization as string | undefined });
    if (req.url !== "/v1/models") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "wrong path" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        data: [
          { id: "gpt-4o-mini", name: "GPT-4o mini" },
          { id: "gpt-4o", name: "GPT-4o" },
          { id: "gpt-4o", name: "duplicate" },
        ],
      }),
    );
  });
  const dir = tmp();
  try {
    const s = await makeService(dir);
    const result = await s.discoverRemoteModels({
      baseUrl: `http://127.0.0.1:${port}`,
      api: "openai-completions",
      apiKey: "sk-test-discovery-key",
      timeoutMs: 3000,
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.normalizedBaseUrl, `http://127.0.0.1:${port}/v1`);
    assert.deepEqual(
      result.models.map((m) => m.id),
      ["gpt-4o", "gpt-4o-mini"],
      "去重 + 排序",
    );
    assert.equal(result.models[0]!.name, "GPT-4o");
    assert.equal(seen[0]!.url, "/v1/models");
    assert.equal(seen[0]!.auth, "Bearer sk-test-discovery-key");
  } finally {
    await closeServer(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W6-1：discoverRemoteModels 失败不抛且错误脱敏（绝不泄露 apiKey）", async () => {
  const secret = "sk-live-secret-key-abcdef";
  const { server, port } = await startServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${secret}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `unauthorized, key was ${secret}` }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "ok" }] }));
  });
  const dir = tmp();
  try {
    const s = await makeService(dir);
    const bad = await s.discoverRemoteModels({
      baseUrl: `http://127.0.0.1:${port}`,
      api: "openai-completions",
      apiKey: "sk-wrong-key",
      timeoutMs: 3000,
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.error && bad.error.length > 0);
    assert.equal(bad.error!.includes(secret), false, "错误文本不得包含真实 Key");
    assert.equal(bad.error!.includes("sk-wrong-key"), false, "错误文本不得回显请求 Key");
    assert.match(bad.error!, /HTTP 401/);

    // 正确 Key 放行。
    const ok = await s.discoverRemoteModels({
      baseUrl: `http://127.0.0.1:${port}`,
      api: "openai-completions",
      apiKey: secret,
      timeoutMs: 3000,
    });
    assert.equal(ok.ok, true, ok.error);

    // 连接失败同样结构化返回且不抛。
    const dead = await s.discoverRemoteModels({
      baseUrl: "http://127.0.0.1:1",
      api: "openai-completions",
      timeoutMs: 500,
    });
    assert.equal(dead.ok, false);
    assert.ok(typeof dead.error === "string");
  } finally {
    await closeServer(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W6-1：discoverRemoteModels anthropic 走 x-api-key + anthropic-version", async () => {
  const seen: Array<{ key?: string; version?: string }> = [];
  const { server, port } = await startServer((req, res) => {
    seen.push({
      key: req.headers["x-api-key"] as string | undefined,
      version: req.headers["anthropic-version"] as string | undefined,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "claude-sonnet-4-20250514", name: "Claude Sonnet 4" }] }));
  });
  const dir = tmp();
  try {
    const s = await makeService(dir);
    const result = await s.discoverRemoteModels({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      api: "anthropic-messages",
      apiKey: "sk-ant-test-key",
      timeoutMs: 3000,
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.normalizedBaseUrl, `http://127.0.0.1:${port}/v1`);
    assert.equal(seen[0]!.key, "sk-ant-test-key");
    assert.equal(seen[0]!.version, "2023-06-01");
    assert.deepEqual(result.models, [{ id: "claude-sonnet-4-20250514", name: "Claude Sonnet 4" }]);
  } finally {
    await closeServer(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W6-1：setLoadedModels 精确过滤 + 未配 Key 厂商恒 loaded:false", async () => {
  const dir = tmp();
  try {
    const s = await makeService(dir);
    await s.upsertCustomProvider({
      providerId: "p1",
      name: "P1",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "sk-p1-key",
      models: [{ id: "m1" }, { id: "m2" }],
    });
    await s.upsertCustomProvider({
      providerId: "p2",
      name: "P2",
      api: "openai-completions",
      baseUrl: "https://api.p2.example/v1",
      // 非 loopback 且无 key → 未配置
      models: [{ id: "m3" }],
    });

    // 从未显式配置：已配 Key 厂商默认全部 loaded=true；未配 Key 厂商恒 false。
    const initial = await s.listModels(undefined, true, true);
    assert.deepEqual(
      initial.map((m) => `${m.providerId}/${m.id}`).sort(),
      ["p1/m1", "p1/m2"],
    );
    const p2 = (await s.listModels("p2")).find((m) => m.id === "m3");
    assert.equal(p2?.configured, false);
    assert.equal(p2?.loaded, false, "未配 Key 厂商 loaded 恒为 false");

    // 显式勾选后只返回勾选模型。
    await s.setLoadedModels("p1", ["m2"]);
    const onlyLoaded = await s.listModels(undefined, true, true);
    assert.deepEqual(onlyLoaded.map((m) => `${m.providerId}/${m.id}`), ["p1/m2"]);

    // 空数组 = 清空该厂商已载入模型。
    await s.setLoadedModels("p1", []);
    assert.deepEqual(await s.listModels(undefined, true, true), []);

    // 未配 Key 厂商即使被 setLoadedModels 也不得 loaded。
    await s.setLoadedModels("p2", ["m3"]);
    const p2after = (await s.listModels("p2")).find((m) => m.id === "m3");
    assert.equal(p2after?.loaded, false);
    assert.deepEqual(await s.listModels(undefined, true, true), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CH-C C-P2-01：listModels 透出 maxImagesPerRequest（MOSS-Image=1，未知模型不设上限）", async () => {
  const dir = tmp();
  try {
    const s = await makeService(dir);
    await s.upsertCustomProvider({
      providerId: "sf-cap",
      name: "SiliconFlow",
      api: "openai-completions",
      baseUrl: "https://api.siliconflow.cn/v1",
      apiKey: "sk-sf-cap-key",
      models: [
        { id: "OpenMOSS-Team/MOSS-Image" },
        { id: "Kwai-Kolors/Kolors" },
      ],
    });
    const models = await s.listModels("sf-cap");
    const moss = models.find((m) => m.id === "OpenMOSS-Team/MOSS-Image");
    const kolors = models.find((m) => m.id === "Kwai-Kolors/Kolors");
    assert.equal(moss?.maxImagesPerRequest, 1, "MOSS-Image 单次上限必须透出为 1");
    assert.equal(kolors?.maxImagesPerRequest, undefined, "未知模型不得声明上限");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W6-1：setLoadedModels 跨重启持久化（0600）+ 内置 Provider 默认全量已载入", async () => {
  const dir = tmp();
  try {
    const s1 = await makeService(dir);
    await s1.upsertCustomProvider({
      providerId: "p1",
      name: "P1",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "sk-p1-key",
      models: [{ id: "m1" }, { id: "m2" }],
    });
    const set = await s1.setLoadedModels("p1", ["m1", "m2", "m1"]);
    assert.equal(set.ok, true);
    assert.deepEqual(set.loadedModelIds, ["m1", "m2"], "去重 + 排序");

    const file = join(dir, "loaded-models.json");
    assert.ok(existsSync(file));
    if (process.platform !== "win32") {
      assert.equal(statSync(file).mode & 0o777, 0o600, "loaded-models.json 必须 0600");
    }
    const onDisk = JSON.parse(readFileSync(file, "utf8")) as { providers: Record<string, string[]> };
    assert.deepEqual(onDisk.providers.p1, ["m1", "m2"]);

    // 重启后仍只返回勾选的 m1（先显式收敛到 m1）。
    await s1.setLoadedModels("p1", ["m1"]);
    const s2 = await makeService(dir);
    const reloaded = await s2.listModels(undefined, true, true);
    assert.deepEqual(reloaded.map((m) => `${m.providerId}/${m.id}`), ["p1/m1"]);

    // 内置 Provider：配置 Key 后若从未显式配置 loaded，默认全部模型 loaded=true。
    await s2.setProviderKey("anthropic", "sk-ant-default-test");
    const builtin = await s2.listModels("anthropic", true, true);
    assert.ok(builtin.length > 0, "内置已配 Provider 默认全部已载入");
    assert.ok(builtin.every((m) => m.loaded === true && m.configured === true));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W6-1：redactErrorText 兜底脱敏（discoverRemoteModels 错误链路复用）", () => {
  const redacted = redactErrorText("request failed for sk-abcd1234EFGH url=http://x");
  assert.equal(redacted.includes("sk-abcd1234EFGH"), false);
  assert.match(redacted, /\[REDACTED\]/);
});

test("W6-1 持久化回归：无 models.json 时重启仍自动回填内置 Provider 密钥与已载入模型", async () => {
  const dir = tmp();
  try {
    const s1 = await makeService(dir);
    await s1.setProviderKey("deepseek", "sk-deepseek-persist-9999");

    // 模拟 Daemon 完全重启（无 models.json，仅有 auth.json）。
    const s2 = await makeService(dir);
    const providers = await s2.listProviders();
    const ds = providers.find((p) => p.id === "deepseek");
    assert.ok(ds, "应存在内置 deepseek provider");
    assert.equal(ds!.configured, true, "重启后内置 Provider 必须保持 configured=true");
    assert.ok(ds!.keyMask && ds!.keyMask.includes("***"), "应保留脱敏 keyMask");

    const loaded = await s2.listModels(undefined, true, true);
    assert.ok(loaded.some((m) => m.providerId === "deepseek"), "重启后内置 Provider 的模型应自动处于已载入状态");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
