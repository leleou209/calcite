/**
 * 账号订阅渠道（ChatGPT / Gemini / Claude）+ 跟随系统网络代理 / 手动规则 / 智能分流与双路测速 综合测试。
 * 全程零外网依赖（使用本地 mock HTTP 代理、SOCKS5 代理、Code Assist SSE 服务端）。
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SystemProxySnapshot } from "@calcite/contract";
import {
  CalciteModelService,
  CalciteNetworkProxyRouter,
  GEMINI_ACCOUNT_PROVIDER_ID,
  classifyHostRegion,
  detectEnvProxy,
  fetchViaProxy,
  maskProxyUrl,
  parseMacOsScutilProxyOutput,
  parseWindowsInternetSettingsOutput,
} from "@calcite/node-agent";

function tmpDir(prefix = "calcite-net-acct-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function mockSystemProxy(proxyUrl?: string): () => Promise<SystemProxySnapshot> {
  return async () => ({
    enabled: Boolean(proxyUrl),
    proxyUrl,
    httpProxy: proxyUrl,
    httpsProxy: proxyUrl,
    bypassList: ["localhost", "127.0.0.1", "*.local"],
    source: proxyUrl ? "windows_registry" : "none",
    detectedAt: Date.now(),
  });
}

async function startHttpServer(handler: http.RequestListener): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    server,
    port: addr.port,
    close: () =>
      new Promise<void>((res) => {
        server.close(() => res());
        server.closeAllConnections?.();
      }),
  };
}

/** 轻量级本地 RFC 1928 SOCKS5 代理（仅支持无认证 CONNECT，供零外网测试）。 */
async function startMockSocks5Proxy(): Promise<{ port: number; targets: string[]; close: () => Promise<void> }> {
  const targets: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.once("close", () => sockets.delete(client));
    let stage = 0;
    client.on("data", (buf) => {
      if (stage === 0) {
        // Greeting: [0x05, nmethods, ...] -> reply [0x05, 0x00]
        stage = 1;
        client.write(Buffer.from([0x05, 0x00]));
        return;
      }
      if (stage === 1) {
        stage = 2;
        const atyp = buf[3];
        let host = "";
        let portOffset = 4;
        if (atyp === 0x03) {
          const len = buf[4]!;
          host = buf.subarray(5, 5 + len).toString("utf8");
          portOffset = 5 + len;
        } else if (atyp === 0x01) {
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          portOffset = 8;
        }
        const port = buf.readUInt16BE(portOffset);
        targets.push(`${host}:${port}`);
        const connectHost = host.endsWith(".test") ? "127.0.0.1" : host;
        const upstream = net.connect({ host: connectHost, port }, () => {
          sockets.add(upstream);
          upstream.once("close", () => sockets.delete(upstream));
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on("error", () => client.destroy());
      }
    });
  });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    port: addr.port,
    targets,
    close: () =>
      new Promise<void>((res) => {
        for (const s of sockets) s.destroy();
        server.close(() => res());
      }),
  };
}

test("系统代理探测解析：Windows 注册表 / macOS scutil / 环境变量 / 凭据脱敏", () => {
  const winSingle = parseWindowsInternetSettingsOutput(`
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
    ProxyOverride    REG_SZ    localhost;127.*;*.local;<local>
`);
  assert.equal(winSingle.enabled, true);
  assert.equal(winSingle.proxyUrl, "http://127.0.0.1:7890");
  assert.equal(winSingle.source, "windows_registry");
  assert.ok(winSingle.bypassList.includes("localhost"));

  const winMulti = parseWindowsInternetSettingsOutput(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892
`);
  assert.equal(winMulti.enabled, true);
  assert.equal(winMulti.httpProxy, "http://127.0.0.1:7890");
  assert.equal(winMulti.httpsProxy, "http://127.0.0.1:7891");
  assert.equal(winMulti.socksProxy, "socks5://127.0.0.1:7892");
  assert.equal(winMulti.proxyUrl, "http://127.0.0.1:7891");

  const winOff = parseWindowsInternetSettingsOutput(`
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7890
`);
  assert.equal(winOff.enabled, false);
  assert.equal(winOff.proxyUrl, undefined);

  const mac = parseMacOsScutilProxyOutput(`
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
}
`);
  assert.equal(mac.enabled, true);
  assert.equal(mac.proxyUrl, "http://127.0.0.1:7890");
  assert.equal(mac.source, "macos_scutil");

  const envSnap = detectEnvProxy({ HTTPS_PROXY: "http://user:secret@127.0.0.1:8080", NO_PROXY: "localhost,127.0.0.1" });
  assert.equal(envSnap?.enabled, true);
  assert.equal(maskProxyUrl(envSnap?.proxyUrl), "http://***:***@127.0.0.1:8080");

  assert.equal(classifyHostRegion("api.deepseek.com", "deepseek"), "domestic");
  assert.equal(classifyHostRegion("api.openai.com", "openai"), "overseas");
  assert.equal(classifyHostRegion("cloudcode-pa.googleapis.com", GEMINI_ACCOUNT_PROVIDER_ID), "overseas");
});

test("五层智能分流优先级：本地绕过 > 模型级手动规则 > 渠道级手动规则 > 域名规则 > 智能分流/测速", async () => {
  const dir = tmpDir();
  try {
    const router = new CalciteNetworkProxyRouter({
      agentDir: dir,
      systemProxyDetector: mockSystemProxy("http://127.0.0.1:7890"),
      installGlobalFetch: false,
    });
    await router.refreshSystemProxy(true);

    // 1. 默认智能分流：国内直连，海外走系统代理，本地永远直连
    assert.equal(router.resolveRoute("http://127.0.0.1:11434/v1/chat/completions", { providerId: "ollama-local" }).route, "direct");
    assert.equal(router.resolveRoute("https://api.deepseek.com/v1/chat/completions", { providerId: "deepseek" }).route, "direct");
    const openaiDecision = router.resolveRoute("https://api.openai.com/v1/responses", { providerId: "openai" });
    assert.equal(openaiDecision.route, "proxy");
    assert.equal(openaiDecision.proxyUrl, "http://127.0.0.1:7890");

    // 2. 手动渠道规则 + 模型级规则（同一聚合渠道下不同模型分别走直连与代理！）
    router.updateConfig({
      rules: [
        { scope: "provider", target: "openrouter", route: "proxy", updatedAt: Date.now() },
        { scope: "model", target: "openrouter/deepseek-v3", route: "direct", updatedAt: Date.now() },
        { scope: "provider", target: "deepseek", route: "proxy", updatedAt: Date.now() },
        { scope: "host", target: "*.custom-overseas.example", route: "proxy", updatedAt: Date.now() },
      ],
    });

    assert.equal(
      router.resolveRoute("https://openrouter.ai/api/v1/chat/completions", { providerId: "openrouter", modelId: "deepseek-v3" }).route,
      "direct",
      "模型级规则优先级必须高于渠道级规则",
    );
    assert.equal(
      router.resolveRoute("https://openrouter.ai/api/v1/chat/completions", { providerId: "openrouter", modelId: "claude-opus-4-6" }).route,
      "proxy",
      "未命中模型规则时继承渠道级规则",
    );
    assert.equal(
      router.resolveRoute("https://api.deepseek.com/v1/chat/completions", { providerId: "deepseek" }).route,
      "proxy",
      "手动渠道规则覆盖国内默认直连",
    );
    assert.equal(
      router.resolveRoute("https://api.custom-overseas.example/v1/models").route,
      "proxy",
      "手动域名通配规则生效",
    );

    // 3. 跨重启持久化
    const router2 = new CalciteNetworkProxyRouter({
      agentDir: dir,
      systemProxyDetector: mockSystemProxy("http://127.0.0.1:7890"),
      installGlobalFetch: false,
    });
    await router2.refreshSystemProxy(true);
    assert.equal(router2.getConfig().rules.length, 4);
    assert.equal(
      router2.resolveRoute("https://openrouter.ai/api/v1/chat/completions", { providerId: "openrouter", modelId: "deepseek-v3" }).route,
      "direct",
    );

    // 4. 关闭跟随系统代理且无自定义代理时，优雅回退直连
    router2.updateConfig({ followSystemProxy: false });
    const fallback = router2.resolveRoute("https://api.openai.com/v1/responses", { providerId: "openai" });
    assert.equal(fallback.route, "direct");
    assert.equal(fallback.decisionSource, "no_active_proxy");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("纯 Node.js 代理传输层：HTTP 代理 + SOCKS5 代理 + SSE 流式响应与双路测速", async () => {
  const targetHits: string[] = [];
  const target = await startHttpServer((req, res) => {
    targetHits.push(`${req.method} ${req.url}`);
    if (req.url === "/sse") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: {\"chunk\":1}\n\n");
      setTimeout(() => {
        res.write("data: {\"chunk\":2}\n\n");
        res.end();
      }, 20);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json", "X-From": "origin" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });

  const httpProxyHits: string[] = [];
  const httpProxy = await startHttpServer((req, res) => {
    httpProxyHits.push(req.url ?? "");
    const u = new URL(req.url!);
    const upstreamReq = http.request(
      {
        host: "127.0.0.1",
        port: target.port,
        method: req.method,
        path: `${u.pathname}${u.search}`,
        headers: req.headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 200, { ...upRes.headers, "x-via-proxy": "http-mock" });
        upRes.pipe(res);
      },
    );
    req.pipe(upstreamReq);
  });

  const socks5 = await startMockSocks5Proxy();
  const dir = tmpDir();

  try {
    // 1. HTTP 代理普通请求 + SSE 流式请求
    const res1 = await fetchViaProxy(`http://mock-overseas.test:${target.port}/ping`, { method: "GET" }, `http://127.0.0.1:${httpProxy.port}`);
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get("x-via-proxy"), "http-mock");
    assert.deepEqual(await res1.json(), { ok: true, path: "/ping" });
    assert.equal(httpProxyHits.length, 1);

    const sseRes = await fetchViaProxy(`http://mock-overseas.test:${target.port}/sse`, { method: "GET" }, `http://127.0.0.1:${httpProxy.port}`);
    const sseText = await sseRes.text();
    assert.ok(sseText.includes('"chunk":1'));
    assert.ok(sseText.includes('"chunk":2'));

    // 2. SOCKS5 代理请求
    const socksRes = await fetchViaProxy(`http://mock-socks.test:${target.port}/socks-check`, { method: "GET" }, `socks5://127.0.0.1:${socks5.port}`);
    assert.equal(socksRes.status, 200);
    assert.deepEqual(await socksRes.json(), { ok: true, path: "/socks-check" });
    assert.ok(socks5.targets.some((t) => t.startsWith("mock-socks.test:")));

    // 3. 双路并发测速（直连假域名不可达 vs 本地 HTTP 代理可达 → 智能分流自动选 proxy）
    const router = new CalciteNetworkProxyRouter({
      agentDir: dir,
      systemProxyDetector: mockSystemProxy(`http://127.0.0.1:${httpProxy.port}`),
      installGlobalFetch: false,
    });
    await router.refreshSystemProxy(true);

    const probe = await router.probeChannel({
      providerId: "mock-overseas",
      endpointUrl: `http://nonexistent.invalid:${target.port}/ping`,
      timeoutMs: 2500,
    });
    assert.equal(probe.direct.reachable, false);
    assert.equal(probe.proxy?.reachable, true);
    assert.equal(probe.recommendedRoute, "proxy");

    // 测速结果已进入 probeCache，智能分流直接采用代理
    const smartDecision = router.resolveRoute(`http://nonexistent.invalid:${target.port}/ping`, { providerId: "mock-overseas" });
    assert.equal(smartDecision.route, "proxy");
    assert.equal(smartDecision.decisionSource, "smart_probe");
  } finally {
    await target.close();
    await httpProxy.close();
    await socks5.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("账号订阅渠道（ChatGPT / Gemini / Claude）：目录、原生 Gemini 订阅流式调用、CLI 凭证导入与重启持久化", async () => {
  // 启动本地 Mock Gemini Code Assist SSE 服务端
  const codeAssistRequests: Array<{ url: string; auth?: string; body: any }> = [];
  const geminiMock = await startHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      codeAssistRequests.push({
        url: req.url ?? "",
        auth: req.headers.authorization,
        body: bodyStr ? JSON.parse(bodyStr) : null,
      });
      if (req.url?.includes("loadCodeAssist")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ cloudaicompanionProject: "calcite-gemini-proj", currentTier: { name: "Gemini AI Pro" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 } } })}\n\n`);
      res.end();
    });
  });

  const dir = tmpDir();
  try {
    const s1 = await CalciteModelService.create({
      agentDir: dir,
      systemProxyDetector: mockSystemProxy(undefined),
      geminiAccountBaseUrl: `http://127.0.0.1:${geminiMock.port}`,
    });

    // 1. 三大账号订阅渠道目录齐全（含 pi 1.10.0 原生 google-ai-ultra 与最新 ChatGPT Codex 模型）
    const channels = await s1.listAccountChannels();
    assert.deepEqual(channels.map((c) => c.id), ["chatgpt", "gemini", "claude"]);
    for (const ch of channels) {
      assert.ok(ch.models.length >= 10, `${ch.id} 应有完整订阅模型列表`);
      assert.ok(ch.methods.length >= 3, `${ch.id} 应提供多种认证获取方式`);
      assert.ok(ch.acquisitionStepsZh.length >= 3);
      assert.ok(ch.acquisitionStepsEn.length >= 3);
    }
    const geminiChannel = channels.find((c) => c.id === "gemini")!;
    assert.equal(geminiChannel.primaryProviderId, "google-ai-ultra");
    assert.equal(geminiChannel.methods[0]?.providerId, "google-ai-ultra");
    assert.equal(geminiChannel.methods[0]?.kind, "oauth_browser");
    const chatgptChannel = channels.find((c) => c.id === "chatgpt")!;
    assert.ok(
      chatgptChannel.models.some((m) => m.id === "gpt-6.3-astra"),
      "升级 pi 1.10.0 后 ChatGPT 订阅渠道应包含最新 gpt-6.3-astra 模型",
    );

    // 2. 验证 ProviderSummary 暴露 OAuth 能力字段
    const providers = await s1.listProviders();
    const codex = providers.find((p) => p.id === "openai-codex")!;
    const anthropic = providers.find((p) => p.id === "anthropic")!;
    const googleAiUltra = providers.find((p) => p.id === "google-ai-ultra")!;
    const geminiCli = providers.find((p) => p.id === GEMINI_ACCOUNT_PROVIDER_ID)!;
    assert.equal(codex.supportsOAuth, true);
    assert.equal(codex.supportsApiKey, false);
    assert.equal(codex.isSubscription, true);
    assert.equal(anthropic.supportsOAuth, true);
    assert.equal(anthropic.supportsApiKey, true);
    assert.equal(googleAiUltra.supportsOAuth, true);
    assert.equal(googleAiUltra.supportsApiKey, false);
    assert.equal(googleAiUltra.isSubscription, true);
    assert.equal(geminiCli.supportsOAuth, true);
    assert.equal(geminiCli.supportsApiKey, false);
    assert.equal(geminiCli.modelCount, 12);

    // 3. 导入 Gemini CLI 凭证（自动调用本地 mock loadCodeAssist 识别 projectId）
    const geminiImported = await s1.importLocalCliAuth({
      providerId: GEMINI_ACCOUNT_PROVIDER_ID,
      rawJson: JSON.stringify({
        access_token: "ya29.mock-gemini-access-secret-9999",
        refresh_token: "1//mock-refresh-secret",
        expiry_date: Date.now() + 3600_000,
        project_id: "calcite-gemini-proj",
      }),
    });
    assert.equal(geminiImported.ok, true);
    assert.equal(geminiImported.configured, true);
    assert.equal(geminiImported.accountHint, "project:calcite-gemini-proj");

    // 4. 导入 ChatGPT Codex CLI 凭证 + Claude Setup Token
    const fakeJwtPayload = Buffer.from(
      JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_1234567890abcd" }, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString("base64url");
    const codexImported = await s1.importLocalCliAuth({
      providerId: "openai-codex",
      rawJson: JSON.stringify({
        tokens: { access_token: `hdr.${fakeJwtPayload}.sig`, refresh_token: "rt_codex_secret" },
      }),
    });
    assert.equal(codexImported.configured, true);
    assert.equal(codexImported.accountHint, "acct***abcd");

    const claudeImported = await s1.importLocalCliAuth({
      providerId: "anthropic",
      token: "sk-ant-oat01-mock-claude-sub-secret-8888",
    });
    assert.equal(claudeImported.configured, true);

    // 5. 实测 Gemini 账号订阅模型连通性（走本地 Mock Code Assist SSE）
    const conn = await s1.testConnection(GEMINI_ACCOUNT_PROVIDER_ID, "gemini-4-neon", 5000);
    assert.equal(conn.ok, true, `Gemini testConnection 应成功：${conn.error ?? ""}`);
    assert.equal(conn.replyPreview, "OK");
    assert.equal(conn.routeUsed, "direct");
    assert.ok(codeAssistRequests.some((r) => r.url.includes("streamGenerateContent") && r.auth === "Bearer ya29.mock-gemini-access-secret-9999"));

    // 6. 绝不向前端泄露明文 OAuth token
    const serialized = JSON.stringify({ providers: await s1.listProviders(), channels: await s1.listAccountChannels() });
    assert.equal(serialized.includes("ya29.mock-gemini-access-secret-9999"), false);
    assert.equal(serialized.includes("sk-ant-oat01-mock-claude-sub-secret-8888"), false);
    assert.equal(serialized.includes("rt_codex_secret"), false);

    // 7. 跨重启 OAuth 状态依然 configured=true 且 authType="oauth"
    await s1.close();
    const s2 = await CalciteModelService.create({
      agentDir: dir,
      systemProxyDetector: mockSystemProxy(undefined),
      geminiAccountBaseUrl: `http://127.0.0.1:${geminiMock.port}`,
    });
    const providersAfterRestart = await s2.listProviders();
    const g2 = providersAfterRestart.find((p) => p.id === GEMINI_ACCOUNT_PROVIDER_ID)!;
    const c2 = providersAfterRestart.find((p) => p.id === "openai-codex")!;
    const a2 = providersAfterRestart.find((p) => p.id === "anthropic")!;
    assert.equal(g2.configured, true);
    assert.equal(g2.authType, "oauth");
    assert.equal(c2.configured, true);
    assert.equal(c2.authType, "oauth");
    assert.equal(a2.configured, true);
    assert.equal(a2.authType, "oauth");

    // 8. 退出登录清除凭证
    const logoutRes = await s2.oauthLogout(GEMINI_ACCOUNT_PROVIDER_ID);
    assert.equal(logoutRes.configured, false);
    const authJsonText = readFileSync(join(dir, "auth.json"), "utf8");
    assert.equal(authJsonText.includes(GEMINI_ACCOUNT_PROVIDER_ID), false);
    await s2.close();
  } finally {
    await geminiMock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("交互式 OAuth 会话管理器：start -> pendingPrompt -> submit -> succeeded 与 cancel", async () => {
  const mockApi = await startHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ cloudaicompanionProject: "interactive-proj" }));
  });
  const dir = tmpDir();
  try {
    const s = await CalciteModelService.create({
      agentDir: dir,
      systemProxyDetector: mockSystemProxy(undefined),
      geminiAccountBaseUrl: `http://127.0.0.1:${mockApi.port}`,
    });

    // 使用 google-gemini-cli 的 access_token 交互方式测试完整 start -> submit -> succeeded 闭环
    const started = await s.oauthStart({ providerId: GEMINI_ACCOUNT_PROVIDER_ID, method: "access_token" });
    assert.equal(started.providerId, GEMINI_ACCOUNT_PROVIDER_ID);
    assert.equal(started.status, "waiting_input");
    assert.equal(started.pendingPrompt?.type, "secret");

    // 提交令牌完成登录
    const submitted = await s.oauthSubmit(started.sessionId, "ya29.interactive-oauth-token");
    // 等待异步结束
    let finalSnap = submitted;
    for (let i = 0; i < 30 && finalSnap.status !== "succeeded" && finalSnap.status !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      finalSnap = s.oauthStatus(started.sessionId);
    }
    assert.equal(finalSnap.status, "succeeded");
    assert.equal(finalSnap.accountHint, "project:interactive-proj");

    // 测试取消流程
    const sCancel = await s.oauthStart({ providerId: GEMINI_ACCOUNT_PROVIDER_ID, method: "access_token" });
    const cancelled = s.oauthCancel(sCancel.sessionId);
    assert.equal(cancelled.status, "cancelled");
    await s.close();
  } finally {
    await mockApi.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
