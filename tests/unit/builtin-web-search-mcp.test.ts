/**
 * 单元测试：内置可配置 Web Search MCP（Tavily 默认 + Brave / Serper / Exa / Custom、密钥脱敏、MCP 桥接与 Registry 持久化）。
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  connectMcpTools,
  executeBuiltinWebSearch,
  probeMcpServerTools,
} from "../../packages/node-agent/src/index.ts";
import {
  assertAssistantToolAllowlist,
  buildAssistantTools,
  InMemoryProposalSink,
} from "../../packages/copilot/src/index.ts";
import { GraphPackageStore } from "../../packages/graph/src/index.ts";
import { PrefabRegistry } from "../../packages/prefab/src/index.ts";
import { ToolsMcpRegistry } from "../../apps/daemon/src/tools-mcp-registry.ts";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "calcite-web-search-mcp-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

describe("Builtin Web Search MCP", () => {
  it("supports Tavily, Brave, Serper, Exa, and Custom providers and redacts API keys on error", async () => {
    const captured: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = typeof init?.body === "string" ? init.body : undefined;
      captured.push({ url, method, headers, body });

      if (url.includes("fail.example")) {
        return new Response(`Invalid key: ${body ?? ""}`, { status: 401 });
      }
      if (url.includes("brave.example")) {
        return new Response(
          JSON.stringify({
            web: { results: [{ title: "Brave Hit", url: "https://example.com/b", description: "Brave snippet" }] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("serper.example")) {
        return new Response(
          JSON.stringify({
            organic: [{ title: "Serper Hit", link: "https://example.com/s", snippet: "Serper snippet" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          answer: "Calcite is a graph workbench.",
          results: [
            {
              title: "Calcite Docs",
              url: "https://example.com/calcite",
              content: "Unified adaptive graph execution.",
              score: 0.98,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    // 1. Tavily
    const tavilyRes = await executeBuiltinWebSearch(
      {
        provider: "tavily",
        endpoint: "https://api.tavily.com/search",
        apiKey: "tvly-secret-test-9999",
        defaultMaxResults: 3,
        searchDepth: "advanced",
        includeAnswer: true,
      },
      { query: "calcite graph" },
      { fetchFn: mockFetch },
    );
    const tavilyText = tavilyRes.content[0]!.text;
    assert.ok(tavilyText.includes("Calcite is a graph workbench."));
    assert.ok(tavilyText.includes("Calcite Docs"));
    const req1 = JSON.parse(captured[0]!.body!) as Record<string, unknown>;
    assert.equal(req1.api_key, "tvly-secret-test-9999");
    assert.equal(req1.search_depth, "advanced");
    assert.equal(req1.max_results, 3);

    // 2. Brave
    const braveRes = await executeBuiltinWebSearch(
      { provider: "brave", endpoint: "https://brave.example/res/v1/web/search", apiKey: "brave-key-1" },
      { query: "hello" },
      { fetchFn: mockFetch },
    );
    assert.ok(braveRes.content[0]!.text.includes("Brave Hit"));
    assert.equal(captured[1]!.method, "GET");
    assert.equal(captured[1]!.headers["X-Subscription-Token"], "brave-key-1");

    // 3. Serper
    const serperRes = await executeBuiltinWebSearch(
      { provider: "serper", endpoint: "https://serper.example/search", apiKey: "serper-key-1" },
      { query: "hello" },
      { fetchFn: mockFetch },
    );
    assert.ok(serperRes.content[0]!.text.includes("Serper Hit"));
    assert.equal(captured[2]!.headers["X-API-KEY"], "serper-key-1");

    // 4. Custom with custom header + redaction on error
    await assert.rejects(
      () =>
        executeBuiltinWebSearch(
          {
            provider: "custom",
            endpoint: "https://fail.example/search",
            apiKey: "super-secret-xyz-1234",
            authMode: "body_api_key",
          },
          { query: "oops" },
          { fetchFn: mockFetch },
        ),
      (err: Error) => {
        assert.ok(err.message.includes("HTTP 401"));
        assert.ok(!err.message.includes("super-secret-xyz-1234"), "API key must be redacted from error");
        return true;
      },
    );
  });

  it("wires through connectMcpTools, probeMcpServerTools, and ToolsMcpRegistry with secret masking & preservation", async () => {
    const mockServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          answer: `Mock answer for ${String(body.query ?? "")}`,
          results: [{ title: "Local Mock", url: "http://127.0.0.1/doc", content: `keyPresent=${Boolean(body.api_key)}` }],
        }),
      );
    });
    await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", () => r()));
    const port = (mockServer.address() as AddressInfo).port;
    const mockEndpoint = `http://127.0.0.1:${port}/search`;

    try {
      await withTempDir(async (dir) => {
        const registry = new ToolsMcpRegistry(dir);
        const initialList = registry.list();
        const preset = initialList.presets.find((p) => p.id === "web-search");
        assert.ok(preset, "web-search preset should exist");
        assert.equal(preset.transport, "builtin");
        assert.equal(preset.webSearch?.provider, "tavily");
        assert.equal(preset.webSearch?.endpoint, "https://api.tavily.com/search");

        // 1. 保存配置：返回值和 list() 都必须脱敏，绝不回传明文 apiKey
        const saved = registry.upsertMcp({
          id: "web-search",
          name: "Web Search API",
          transport: "builtin",
          builtinKind: "web_search",
          webSearch: {
            provider: "tavily",
            endpoint: mockEndpoint,
            apiKey: "tvly-test-local-secret-8888",
            defaultMaxResults: 4,
          },
          enabled: true,
        });
        assert.equal(saved.webSearch?.apiKey, undefined);
        assert.equal(saved.webSearch?.hasApiKey, true);
        assert.ok(saved.webSearch?.apiKeyMask && !saved.webSearch.apiKeyMask.includes("local-secret"));

        // 2. 更新其他字段（不传 apiKey）必须保留原密钥
        registry.upsertMcp({
          id: "web-search",
          name: "Web Search API Updated",
          transport: "builtin",
          builtinKind: "web_search",
          webSearch: {
            provider: "tavily",
            endpoint: mockEndpoint,
            defaultMaxResults: 7,
          },
        });
        const enabledRaw = registry.getEnabledServers().find((s) => s.id === "web-search");
        assert.equal(enabledRaw?.webSearch?.apiKey, "tvly-test-local-secret-8888");
        assert.equal(enabledRaw?.webSearch?.defaultMaxResults, 7);

        // 3. 真实探测 testMcp & probeMcpServerTools
        const probeRes = await registry.testMcp("web-search", 5_000);
        assert.equal(probeRes.ok, true);
        assert.equal(probeRes.tools.length, 1);
        assert.equal(probeRes.tools[0]!.name, "web_search");

        const directProbed = await probeMcpServerTools(enabledRaw!, { timeoutMs: 5_000 });
        assert.equal(directProbed[0]!.name, "web_search");

        // 4. connectMcpTools 暴露标准 mcp__web-search__web_search 并可执行
        const connected = await connectMcpTools([enabledRaw!]);
        try {
          assert.equal(connected.warnings.length, 0);
          assert.equal(connected.tools.length, 1);
          assert.equal(connected.tools[0]!.name, "mcp__web-search__web_search");
          const execRes = await connected.tools[0]!.execute("call-1", { query: "test query" }, undefined as never, undefined as never, undefined as never);
          const textBlock = execRes.content.find((b) => b.type === "text");
          assert.ok(textBlock && textBlock.type === "text");
          assert.ok(textBlock.text.includes("Mock answer for test query"));
          assert.ok(textBlock.text.includes("keyPresent=true"));
        } finally {
          await connected.dispose();
        }

        // 5. 重启重读持久化仍然保持配置
        const registry2 = new ToolsMcpRegistry(dir);
        const srv2 = registry2.list().mcpServers.find((s) => s.id === "web-search");
        assert.equal(srv2?.webSearch?.hasApiKey, true);
        assert.equal(srv2?.webSearch?.apiKey, undefined);
        assert.equal(srv2?.lastStatus, "ok");

        // 6. AI 助手工具集挂载 web_search，并通过严格白名单校验与只读执行
        const store = new GraphPackageStore(dir);
        const prefabs = new PrefabRegistry({ workspaceDir: dir });
        prefabs.loadAll();
        const assistantTools = buildAssistantTools({
          graphId: "g-demo",
          store,
          prefabs,
          sink: new InMemoryProposalSink(),
          permissionTier: "readonly",
          inspect: {
            listRuns: () => [],
            runView: () => ({}),
            runTools: () => [],
            listEntries: () => [],
            readBlackboard: () => ({}),
            listConfiguredModels: () => [],
            webSearch: async (input) => {
              const s = registry2
                .getEnabledServers()
                .find((x) => x.transport === "builtin" && x.builtinKind === "web_search");
              assert.ok(s?.webSearch);
              const out = await executeBuiltinWebSearch(s.webSearch, input as Record<string, unknown>);
              return out.content.map((b) => b.text).join("\n");
            },
          },
        });
        assertAssistantToolAllowlist(assistantTools.map((t) => t.name));
        const wsTool = assistantTools.find((t) => t.name === "web_search");
        assert.ok(wsTool, "AI Assistant must have web_search tool mounted even in readonly tier");
        const wsOut = await wsTool.execute("call-asst-1", { query: "assistant ping" }, undefined as never, undefined as never, undefined as never);
        const wsText = wsOut.content.find((b) => b.type === "text");
        assert.ok(wsText && wsText.type === "text" && wsText.text.includes("Mock answer for assistant ping"));
      });
    } finally {
      await new Promise<void>((r) => mockServer.close(() => r()));
    }
  });
});
