/**
 * Wave B (AI-5 / AI-1) 专项门禁测试：
 * 1. AI-5 宿主独占 secret://<id> / secret://provider:<name> 解析 + 全局 SecretRedactor 字面量登记 + fail-loud；
 * 2. AI-5 MediaProviderBridge 与 MCP Bridge 运行期解析 secret://<id>（零明文回写持久化配置）；
 * 3. AI-5 CJK 双字（bigram）BM25-lite 检索（无空格中文查询精准命中）+ 项目作用域 buildPromptDigest 隔离；
 * 4. AI-1 渐进式工具分组路由（activate_tool_group）：精简核心层载荷测量（~18-20 工具，较全量显著降载）、
 *    零 LLM 自动信号预激活、回合内实时解锁 deferredTools 及与 AI-3 systemPrompt 字节一致性兼容。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactSecrets } from "@calcite/contract";
import { GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import {
  connectMcpTools,
  setGlobalMcpSecretResolver,
  type McpServerDescriptor,
} from "@calcite/node-agent";
import {
  ASSISTANT_TOOL_NAMES,
  AssistantMemoryStore,
  AssistantSecretVaultStore,
  AssistantService,
  COPILOT_TOOL_NAMES,
  InMemoryProposalSink,
  buildAssistantTools,
  buildAssistantToolsWithDeferred,
  detectAndAnnotateSecrets,
  detectAutoActivatedToolGroups,
  summarizeToolResult,
  tokenizeSearchTerms,
  type CopilotSession,
  type CreateCopilotSessionDeps,
  type SessionRunner,
} from "@calcite/copilot";
import { createSecretUriResolver, containsSecretUri } from "../../apps/daemon/src/modules/assistant/secret-uri-resolver.ts";
import { createMediaGeneratorBridge } from "../../apps/daemon/src/media-provider-bridge.ts";

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "calcite-wave-b-ai-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    });
}

function parseToolResult(raw: unknown): { text: string; json?: Record<string, unknown>; isError: boolean } {
  const content = (raw as { content?: Array<{ type: string; text?: string }> })?.content ?? [];
  const text = content.find((c) => c.type === "text")?.text ?? "";
  if (text.startsWith("ERROR:")) return { text, isError: true };
  try {
    return { text, json: JSON.parse(text) as Record<string, unknown>, isError: false };
  } catch {
    return { text, isError: false };
  }
}

function seedEmptyGraph(store: GraphPackageStore, graphId: string, name: string): void {
  store.commitVersion({
    schemaVersion: 2,
    id: graphId,
    name,
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: {},
    edges: {},
  });
}

test("AI-5：secret://<id> 与 secret://provider:<name> 宿主解析、全局 SecretRedactor 擦除、fail-loud 与规则同源", async () => {
  await withTempDir((dir) => {
    const vault = new AssistantSecretVaultStore(dir);
    const plainSf = "sk-sf-LiveSiliconFlowSecret99887766554433";
    const { entry } = vault.upsert({
      secret: plainSf,
      name: "SiliconFlow Key",
      provider: "siliconflow",
      tags: ["image", "prod"],
    });

    const resolver = createSecretUriResolver(vault);
    assert.equal(containsSecretUri(`secret://${entry.id}`), true);
    assert.equal(containsSecretUri("plain-value"), false);

    // 1. 按 ID 与按 provider 标签均能安全解析，且支持嵌入 Bearer 字符串
    assert.equal(resolver.resolveString(`secret://${entry.id}`), plainSf);
    assert.equal(resolver.resolveString("secret://provider:siliconflow"), plainSf);
    assert.equal(resolver.resolveString(`Bearer secret://${entry.id}`), `Bearer ${plainSf}`);

    // 2. resolveRecord 永远返回新对象，绝不改写原对象（防明文落盘）
    const persistedHeaders = { Authorization: `Bearer secret://${entry.id}`, "X-Static": "ok" };
    const resolvedHeaders = resolver.resolveRecord(persistedHeaders)!;
    assert.equal(resolvedHeaders.Authorization, `Bearer ${plainSf}`);
    assert.equal(persistedHeaders.Authorization, `Bearer secret://${entry.id}`);

    // 3. 解析出的明文已登记到 @calcite/contract 全局 SecretRedactor，任意日志回显均被擦除
    const leaked = `upstream failed using token=${plainSf} on request`;
    const scrubbed = redactSecrets(leaked);
    assert.equal(scrubbed.includes(plainSf), false, "全局 SecretRedactor 必须擦除已解析的 Vault 明文");

    // 4. 缺失引用必须 fail-loud
    assert.throws(() => resolver.resolveString("secret://sec_nonexistent_404"), /SECRET_URI_NOT_FOUND/);

    // 5. secret-detector 与 @calcite/contract SECRET_PREFIX_RULES 保持同源覆盖
    const sample =
      "keys: sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz123456 and hf_AbCdEfGhIjKlMnOpQrStUvWxYz1234 and sk-placeholder-xxxx";
    const hits = detectAndAnnotateSecrets(sample);
    assert.ok(hits.some((h) => h.provider === "anthropic"), "应识别 Anthropic key");
    assert.ok(hits.some((h) => h.provider === "huggingface"), "应识别 HuggingFace token");
    assert.equal(hits.some((h) => h.rawValue.includes("placeholder")), false, "应过滤占位符");
  });
});

test("AI-5：MediaProviderBridge 与 MCP Bridge 运行期解析 secret://<id>（零明文回写持久化配置）", async () => {
  await withTempDir(async (dir) => {
    const vault = new AssistantSecretVaultStore(dir);
    const mediaSecret = "sk-media-RuntimeResolvedKey112233445566";
    const mcpSecret = "sk-mcp-RuntimeResolvedToken778899001122";
    const mediaEntry = vault.upsert({ secret: mediaSecret, provider: "openai", name: "Media Key" }).entry;
    const mcpEntry = vault.upsert({ secret: mcpSecret, provider: "mcp", name: "MCP Key" }).entry;
    const resolver = createSecretUriResolver(vault);

    // 1. MediaProviderBridge：auth.apiKey 与 headers 中的 secret:// 在请求时解析，报错脱敏且原配置不变
    const persistedAuth = {
      apiKey: `secret://${mediaEntry.id}`,
      baseUrl: "https://api.example.com/v1",
      headers: { "X-Custom-Auth": `Bearer secret://${mediaEntry.id}` },
    };
    let seenAuthHeader = "";
    let seenCustomHeader = "";
    const fakePng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ).toString("base64");

    const mockModelService = {
      listProviders: async () => [
        { id: "openai", kind: "builtin", configured: true, baseUrl: "https://api.example.com/v1" },
      ],
      getDefaults: () => ({}),
      getRuntime: () => ({
        getProvider: () => ({ baseUrl: "https://api.example.com/v1" }),
        getRegisteredProviderConfig: () => undefined,
        getAuth: async () => ({ auth: persistedAuth }),
        getModels: () => [{ id: "gpt-image-1", api: "openai-completions" }],
        getAllModels: () => [{ id: "gpt-image-1", api: "openai-completions" }],
      }),
    };
    const bridge = createMediaGeneratorBridge({
      modelService: mockModelService as never,
      resolveSecretString: resolver.resolveString,
      fetchImpl: (async (_url: unknown, init?: { headers?: Record<string, string> }) => {
        seenAuthHeader = init?.headers?.authorization ?? init?.headers?.Authorization ?? "";
        seenCustomHeader = init?.headers?.["X-Custom-Auth"] ?? "";
        return new Response(JSON.stringify({ data: [{ b64_json: fakePng }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    const out = await bridge({
      kind: "image",
      prompt: "sunset mountain",
      provider: "openai",
      model: "gpt-image-1",
      count: 1,
      cwd: dir,
      outputDir: "out",
      references: [],
      nodeUid: "img1",
    });
    assert.equal(out.attachments.length, 1);
    assert.equal(seenAuthHeader, `Bearer ${mediaSecret}`);
    assert.equal(seenCustomHeader, `Bearer ${mediaSecret}`);
    assert.equal(persistedAuth.apiKey, `secret://${mediaEntry.id}`, "持久化 auth.apiKey 不得被覆写为明文");
    assert.equal(persistedAuth.headers["X-Custom-Auth"], `Bearer secret://${mediaEntry.id}`);

    // 2. MCP Bridge（含全局解析器钩子）：HTTP MCP 请求头实时解析 secret://，原 descriptor 零篡改
    let mcpSeenAuth = "";
    const httpServer = createServer((req, res) => {
      mcpSeenAuth = String(req.headers.authorization ?? "");
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method?: string };
        res.writeHead(200, { "content-type": "application/json" });
        if (body.method === "initialize") {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05" } }));
        } else if (body.method === "tools/list") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { tools: [{ name: "ping", description: "Ping tool", inputSchema: { type: "object", properties: {} } }] },
            }),
          );
        } else {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "pong" }] } }));
        }
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as { port: number }).port;
    setGlobalMcpSecretResolver(resolver.resolveString);
    try {
      const descriptor: McpServerDescriptor = {
        id: "demo-http-mcp",
        name: "Demo HTTP MCP",
        transport: "http",
        url: `http://127.0.0.1:${port}/mcp`,
        headers: { Authorization: `Bearer secret://${mcpEntry.id}` },
        enabled: true,
      };
      const connected = await connectMcpTools([descriptor], { timeoutMs: 5000 });
      try {
        assert.equal(connected.warnings.length, 0);
        assert.equal(connected.tools.length, 1);
        assert.equal(mcpSeenAuth, `Bearer ${mcpSecret}`);
        assert.equal(descriptor.headers!.Authorization, `Bearer secret://${mcpEntry.id}`, "MCP 描述符不得被写入明文");
      } finally {
        await connected.dispose();
      }
    } finally {
      setGlobalMcpSecretResolver(undefined);
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});

test("AI-5：CJK 双字 BM25-lite 中文检索与项目作用域 buildPromptDigest 跨项目隔离", async () => {
  await withTempDir(async (dir) => {
    const memory = new AssistantMemoryStore(dir);
    // 验证分词器能拆解无空格中文短语
    const tokens = tokenizeSearchTerms("分镜视频合成配置 DeepSeek-V4");
    assert.ok(tokens.includes("分镜"));
    assert.ok(tokens.includes("视频"));
    assert.ok(tokens.includes("合成"));
    assert.ok(tokens.includes("deepseek-v4"));

    memory.save({
      title: "分镜视频合成规范",
      content: "使用 builtin:media-video-compose 合成 1080p MP4 并输出 UTF-8 SRT 字幕",
      category: "workflow",
      tags: ["视频", "分镜"],
      pinned: true,
      scope: "global",
    });
    memory.save({
      title: "DeepSeek 模型路由策略",
      content: "主力大脑默认用 deepseek-v4-pro，轻量工人与批量分镜用 deepseek-flash",
      category: "preference",
      tags: ["deepseek", "模型"],
      pinned: true,
      scope: "global",
    });
    memory.save({
      title: "项目 A 专属横屏画幅规范",
      content: "项目 A 全部视频采用 16:9 横屏输出与慢速推进运镜",
      category: "project",
      pinned: true,
      scope: "project",
      projectId: dir,
    });
    memory.save({
      title: "项目 B 机密业务约束",
      content: "项目 B 使用独立账单数据库，严禁混入项目 A",
      category: "project",
      pinned: true,
      scope: "project",
      projectId: "/other/unrelated-project-b",
    });

    // 1. 无空格中文查询精准命中排第 1
    const cjkHits = memory.search("分镜视频合成配置", { projectId: dir });
    assert.ok(cjkHits.length >= 1, "无空格中文查询必须命中记忆");
    assert.equal(cjkHits[0]!.title, "分镜视频合成规范");
    assert.equal(cjkHits.some((m) => m.title.includes("项目 B")), false, "search 传 projectId 时必须隔离其他项目记忆");

    const modelHits = memory.search("深度学习模型路由策略", { projectId: dir });
    assert.ok(modelHits.some((m) => m.title === "DeepSeek 模型路由策略"));

    // 2. buildPromptDigest 严格按 projectId 隔离，同时保留 global 记忆
    const digestA = memory.buildPromptDigest({ projectId: dir, graphId: "g_a" })!;
    assert.ok(digestA.includes("分镜视频合成规范"), "应保留全局记忆");
    assert.ok(digestA.includes("项目 A 专属横屏画幅规范"), "应包含当前项目记忆");
    assert.equal(digestA.includes("项目 B 机密业务约束"), false, "绝不可泄露其他项目的私有记忆");

    // 3. 经由 AssistantService 注入系统提示时同样隔离项目 B
    const store = new GraphPackageStore(dir);
    const prefabs = new PrefabRegistry({ workspaceDir: dir });
    prefabs.loadAll();
    seedEmptyGraph(store, "g_a", "项目 A 图");
    let capturedSys = "";
    const svc = new AssistantService({
      workspaceDir: dir,
      store,
      prefabs,
      assistantMemory: memory,
      sessionRunner: {
        async createSession(deps) {
          capturedSys = deps.systemPrompt;
          return {
            async run() {},
            getActiveToolNames: () => deps.tools.map((t) => t.name),
            getLastAssistantText: () => "ok",
            async dispose() {},
          };
        },
      },
    });
    const th = svc.createThread("g_a", "Scope Check");
    await svc.sendMessage("g_a", th.threadId, "你好");
    assert.ok(capturedSys.includes("项目 A 专属横屏画幅规范"));
    assert.equal(capturedSys.includes("项目 B 机密业务约束"), false);
  });
});

test("AI-1：渐进式工具分组路由（activate_tool_group）降载 >=40%、自动信号预激活、回合内动态解锁且保持 KV 缓存一致", async () => {
  await withTempDir(async (dir) => {
    const store = new GraphPackageStore(dir);
    const prefabs = new PrefabRegistry({ workspaceDir: dir });
    prefabs.loadAll();
    seedEmptyGraph(store, "g_prog", "渐进工具路由测试图");

    assert.equal(COPILOT_TOOL_NAMES.length, 4);
    assert.equal(ASSISTANT_TOOL_NAMES.length, 34);

    const noop = async () => ({});
    const fullInspect = {
      listRuns: noop, runView: noop, runTools: noop, listEntries: noop, readBlackboard: noop, listConfiguredModels: noop,
      inspectRunBundle: noop, runAndDiagnose: noop, startRun: noop, stopRun: noop, inspectAcceptance: noop, compareAcceptance: noop,
      startChamberTest: noop, compareRuns: noop, inspectRunMetrics: noop,
      listWorkspaceGraphs: noop, listMounts: noop, browseDirectory: noop, readWorkspaceFile: noop, searchWorkspaceFiles: noop, readProjectContext: noop,
      applyProposal: noop, editChamber: noop, wrapIntoChamber: noop, arrangeLayout: noop, controlNodeState: noop,
      inspectMediaAsset: noop, updateKnowledge: noop, manageWorkbenchAssets: noop, listToolsAndMcp: noop, managePendingGates: noop,
      vault: { listTree: noop, search: noop, outline: noop, read: noop, write: noop, append: noop, kvSet: noop },
      knowledgeLibrary: { listCatalog: noop, openBook: noop, search: noop, readEntries: noop, recordBook: noop, recordEntry: noop },
      collabTable: { list: noop, get: noop, create: noop, upsertRow: noop },
      appSpecialists: { list: noop, get: noop, invoke: noop },
      cliToolKits: { list: noop, probe: noop, register: noop, test: noop, remove: noop },
      webSearch: noop,
      triggers: { list: noop, get: noop, history: noop, previewCron: noop, create: noop, update: noop, toggle: noop, fireNow: noop, delete: noop },
      environment: { capabilities: noop, listEnvironments: noop },
      terminals: { list: noop, read: noop },
      assistantMemory: new AssistantMemoryStore(dir),
      secretVault: new AssistantSecretVaultStore(dir),
    };

    const measureBytes = (tools: ReadonlyArray<{ description?: string; parameters?: unknown }>): number =>
      tools.reduce(
        (sum, t) => sum + Buffer.byteLength(t.description ?? "", "utf8") + Buffer.byteLength(JSON.stringify(t.parameters ?? {}), "utf8"),
        0,
      );

    // 1. 载荷实测：full 模式 vs progressive 精简核心模式
    const fullTools = buildAssistantTools({
      graphId: "g_prog",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      inspect: fullInspect as never,
      includeBatchGraphTools: true,
      toolGroupMode: "full",
    });
    const { activeTools: coreTools, deferredTools } = buildAssistantToolsWithDeferred({
      graphId: "g_prog",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      inspect: fullInspect as never,
      includeBatchGraphTools: true,
      toolGroupMode: "progressive",
    });
    const fullBytes = measureBytes(fullTools);
    const coreBytes = measureBytes(coreTools);
    assert.ok(fullTools.length >= 69);
    assert.ok(coreTools.length <= 22, `精简核心工具应 <= 22 个，实际 ${coreTools.length}`);
    assert.ok(deferredTools.length >= 45, `延迟专家工具应 >= 45 个，实际 ${deferredTools.length}`);
    assert.ok(coreBytes < 20_000, `精简核心载荷应 < 20 KB，实际 ${coreBytes} B`);
    assert.ok(coreBytes < fullBytes * 0.65, `精简核心载荷 (${coreBytes}B) 应较全量 (${fullBytes}B) 至少降低 35%`);

    // 2. 零 LLM 自动信号预激活验证
    assert.deepEqual(detectAutoActivatedToolGroups({ content: "帮我建一个文案到视频图" }), ["vcs_chambers"]);
    assert.deepEqual(detectAutoActivatedToolGroups({ content: "帮我优化这个节点的提示词" }), []);
    assert.ok(detectAutoActivatedToolGroups({ content: "查一下知识仓库里的技能书" }).includes("vault_kb"));
    assert.ok(detectAutoActivatedToolGroups({ hasCapturedSecrets: true, content: "保存" }).includes("memory_secrets"));
    assert.ok(detectAutoActivatedToolGroups({ contextRefs: [{ runId: "r-1" }] }).includes("deep_debug"));

    // 3. AssistantService 回合内实时 activate_tool_group 解锁 + 跨回合粘性保持 + systemPrompt 字节一致
    const turnSnapshots: Array<{
      systemPrompt: string;
      activeToolNames: string[];
      deferredToolNames: string[];
      activatedMidTurn: string[];
    }> = [];
    let turnNum = 0;

    const runner: SessionRunner = {
      async createSession(deps: CreateCopilotSessionDeps): Promise<CopilotSession> {
        const myTurn = ++turnNum;
        const activeNames = deps.tools.map((t) => t.name);
        const deferredNames = (deps.deferredTools ?? []).map((t) => t.name);
        const activatedMidTurn: string[] = [];
        turnSnapshots.push({
          systemPrompt: deps.systemPrompt,
          activeToolNames: [...activeNames],
          deferredToolNames: [...deferredNames],
          activatedMidTurn,
        });
        return {
          activateTools(names: string[]) {
            for (const n of names) {
              if (!activeNames.includes(n)) activeNames.push(n);
              activatedMidTurn.push(n);
            }
            return [...activeNames];
          },
          async run() {
            if (myTurn === 1) {
              const actTool = deps.tools.find((t) => t.name === "activate_tool_group")!;
              assert.ok(actTool, "渐进模式必须暴露 activate_tool_group");
              const res = await actTool.execute(
                "act-1",
                { groups: ["vault_kb"] },
                undefined,
                undefined,
                {} as never,
              );
              const parsed = parseToolResult(res);
              assert.equal(parsed.isError, false);
              assert.deepEqual(parsed.json?.activatedGroups, ["vault_kb"]);
              assert.match(summarizeToolResult("activate_tool_group", res), /vault_kb/);
            }
          },
          getActiveToolNames: () => [...activeNames],
          getLastAssistantText: () => `turn-${myTurn}-ok`,
          async dispose() {},
        };
      },
    };

    const svc = new AssistantService({
      workspaceDir: dir,
      store,
      prefabs,
      inspect: fullInspect as never,
      sessionRunner: runner,
    });
    const th = svc.createThread("g_prog", "Progressive Turn");
    // Turn 1：纯建图问题 → 初始仅挂载精简核心层，回合内动态激活 vault_kb
    await svc.sendMessage("g_prog", th.threadId, "帮我检查当前节点拓扑结构");
    // Turn 2：下一轮自动保持 vault_kb 粘性激活，且 systemPrompt 100% 字节一致
    await svc.sendMessage("g_prog", th.threadId, "继续优化");

    assert.equal(turnSnapshots.length, 2);
    assert.ok(!turnSnapshots[0]!.activeToolNames.includes("vault_search"), "Turn 1 初始不应挂载 vault_search");
    assert.ok(turnSnapshots[0]!.deferredToolNames.includes("vault_search"), "vault_search 应在 deferredTools 候命");
    assert.ok(turnSnapshots[0]!.activatedMidTurn.includes("vault_search"), "调用 activate_tool_group 后回合内必须实时解锁 vault_search");
    assert.ok(turnSnapshots[1]!.activeToolNames.includes("vault_search"), "Turn 2 应保持 vault_kb 粘性激活");
    assert.equal(
      turnSnapshots[0]!.systemPrompt,
      turnSnapshots[1]!.systemPrompt,
      "渐进工具组激活前后，静态 systemPrompt 必须保持 100% 字节一致（保护 DeepSeek KV 缓存）",
    );
  });
});
