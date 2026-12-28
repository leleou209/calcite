/** Wave 3 · Track C1：Provider/Model、瞬时流、面包屑、重连自愈与 Demo 全链路的单元测试。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DaemonClient,
  DEFAULT_RECONNECT_BACKOFF_MS,
  buildSseUrl,
} from "../api/daemon-client.ts";
import { DemoDaemon, DemoRpcError, maskApiKey } from "../api/demo-daemon.ts";
import type { TransportEvent } from "../api/transport.ts";
import {
  InteractionStore,
  LIVE_STREAM_TEXT_LIMIT,
  LIVE_STREAM_THINKING_LIMIT,
  LIVE_STREAM_TOOL_LIMIT,
} from "../store/interaction-store.ts";
import { ServerTruthStore, pausingStateForEvent } from "../store/server-truth.ts";
import type {
  ModelCatalogItem,
  ModelDefaultsConfig,
  ProviderSummary,
  RunEfficiencyMetrics,
} from "../types.ts";

// ── DaemonClient 测试桩 ───────────────────────────────────────────────

interface FakeResponse {
  ok: boolean;
  status: number;
  body: unknown;
}

const okBody = (payload: unknown): FakeResponse => ({ ok: true, status: 200, body: payload });

class FakeEventSource {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  close(): void {
    this.closed = true;
  }
}

function clientWith(fetchImpl: (input: string, init?: RequestInit) => Promise<FakeResponse>, reconnectDelayMs?: number) {
  const sources: FakeEventSource[] = [];
  const client = new DaemonClient({
    baseUrl: "http://127.0.0.1:19420",
    token: "tok-1",
    ...(reconnectDelayMs !== undefined ? { reconnectDelayMs } : {}),
    fetchImpl: async (input, init) => {
      const res = await fetchImpl(input, init);
      return {
        ok: res.ok,
        status: res.status,
        json: async () => res.body,
        text: async () => JSON.stringify(res.body),
      };
    },
    eventSourceFactory: (url) => {
      const es = new FakeEventSource(url);
      sources.push(es);
      return es;
    },
  });
  return { client, sources };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── 1. SSE ephemeral 分流 ─────────────────────────────────────────────

test("DaemonClient：ephemeral 事件走独立回调，绝不推进 lastSeq / 混入持久化 onEvent", async () => {
  const { client, sources } = clientWith(async () => okBody({ ticket: "t1" }), 5);
  const persisted: number[] = [];
  const ephemeral: TransportEvent[] = [];
  const sub = client.subscribeRun("run-1", (event) => persisted.push(event.seq), {
    afterSeq: 0,
    onEphemeralEvent: (event) => ephemeral.push(event),
  });
  await sleep(10);
  const es = sources[0]!;
  es.onopen?.();
  es.onmessage?.({ data: JSON.stringify({ seq: 0, ephemeral: true, type: "node_stream_delta", nodeId: "n1", data: { channel: "text", delta: "a" } }) });
  es.onmessage?.({ data: JSON.stringify({ seq: 1, type: "node_completed" }) });
  // seq 999 的 ephemeral 若被误当成持久化事件，会吞掉后续 seq 2。
  es.onmessage?.({ data: JSON.stringify({ seq: 999, ephemeral: true, type: "node_stream_delta" }) });
  es.onmessage?.({ data: JSON.stringify({ seq: 2, type: "node_completed" }) });
  assert.deepEqual(persisted, [1, 2], "ephemeral 不得更新 lastSeq");
  assert.equal(ephemeral.length, 2);
  assert.equal(ephemeral[0]?.ephemeral, true);
  assert.equal(ephemeral[0]?.type, "node_stream_delta");
  assert.equal(ephemeral[0]?.data?.delta, "a");
  sub.close();
});

test("DaemonClient：ephemeral 帧缺失 seq 时仍按 seq=0 透传", async () => {
  const { client, sources } = clientWith(async () => okBody({ ticket: "t" }), 5);
  const ephemeral: TransportEvent[] = [];
  const sub = client.subscribeRun("run-2", () => undefined, { onEphemeralEvent: (e) => ephemeral.push(e) });
  await sleep(10);
  sources[0]!.onmessage?.({ data: JSON.stringify({ ephemeral: true, type: "tool_call_started", data: { toolName: "write" } }) });
  assert.equal(ephemeral.length, 1);
  assert.equal(ephemeral[0]?.seq, 0);
  assert.equal(ephemeral[0]?.data?.toolName, "write");
  sub.close();
});

// ── 2. 401 / 指数退避 / 热重连 ────────────────────────────────────────

test("DaemonClient：sseTicket 401 立即 auth_failed 并停止无限重试", async () => {
  let ticketCalls = 0;
  const statuses: string[] = [];
  const health: string[] = [];
  const { client, sources } = clientWith(async () => {
    ticketCalls += 1;
    return { ok: false, status: 401, body: { error: "unauthorized" } };
  }, 5);
  const sub = client.subscribeRun("run-401", () => undefined, {
    onStatus: (status) => statuses.push(status),
    onConnectionHealth: (state) => health.push(state),
  });
  await sleep(30);
  assert.equal(ticketCalls, 1, "401 后不得继续重试");
  assert.equal(sources.length, 0);
  assert.ok(statuses.includes("auth_failed"));
  assert.ok(health.includes("auth_failed"));
  sub.close();
});

test("DaemonClient：updateToken 触发热重连并使用新 Bearer Token", async () => {
  const authHeaders: string[] = [];
  let ticketCalls = 0;
  let accept = false;
  const { client, sources } = clientWith(async (_input, init) => {
    ticketCalls += 1;
    authHeaders.push((init?.headers as Record<string, string>).authorization ?? "");
    return accept ? okBody({ ticket: `t-${ticketCalls}` }) : { ok: false, status: 401, body: {} };
  }, 5);
  const sub = client.subscribeRun("run-auth", () => undefined, {});
  await sleep(15);
  assert.equal(ticketCalls, 1);
  accept = true;
  client.updateToken("tok-2");
  await sleep(15);
  assert.equal(ticketCalls, 2, "updateToken 必须立即重连");
  assert.equal(authHeaders[1], "Bearer tok-2");
  assert.equal(sources.length, 1);
  sub.close();
});

test("DaemonClient：网络断线走指数退避 reconnecting，恢复后用 afterSeq 续传", async () => {
  let calls = 0;
  const statuses: string[] = [];
  const health: string[] = [];
  const { client, sources } = clientWith(async () => {
    calls += 1;
    if (calls === 1) throw new Error("ECONNREFUSED");
    return okBody({ ticket: `t-${calls}` });
  }, 5);
  const sub = client.subscribeRun("run-retry", () => undefined, {
    onStatus: (status) => statuses.push(status),
    onConnectionHealth: (state) => health.push(state),
  });
  await sleep(20);
  assert.ok(statuses.includes("reconnecting"));
  assert.ok(health.includes("reconnecting"));
  assert.equal(sources.length, 1);
  sources[0]!.onopen?.();
  assert.ok(health.includes("connected"));
  sources[0]!.onmessage?.({ data: JSON.stringify({ seq: 5, type: "node_completed" }) });
  sources[0]!.onerror?.();
  await sleep(25);
  assert.equal(sources.length, 2);
  assert.match(sources[1]!.url, /afterSeq=5/);
  sub.close();
});

test("DEFAULT_RECONNECT_BACKOFF_MS：严格 1s → 2s → 4s → 8s → 15s", () => {
  assert.deepEqual([...DEFAULT_RECONNECT_BACKOFF_MS], [1000, 2000, 4000, 8000, 15000]);
  assert.match(buildSseUrl("http://x", "r1", 3, "tk"), /afterSeq=3/);
});

test("DaemonClient：9 个 model.* / run.metrics / 模板创建薄封装调用精确 RPC 方法名", async () => {
  const methods: string[] = [];
  const { client } = clientWith(async (input, init) => {
    const payload = JSON.parse(String(init?.body)) as { method: string };
    methods.push(payload.method);
    void input;
    return okBody({ jsonrpc: "2.0", id: 1, result: {} });
  });
  await client.listProviders();
  await client.listModels({ onlyConfigured: true });
  await client.setProviderKey("p", "k");
  await client.removeProviderKey("p");
  await client.upsertCustomProvider({ providerId: "p", name: "P", api: "openai-completions", baseUrl: "https://x/v1", models: [{ id: "m" }] });
  await client.deleteCustomProvider("p");
  await client.testModelConnection({ providerId: "p" });
  await client.setModelDefaults({ thinkingLevel: "low" });
  await client.getRunMetrics("run-1");
  await client.createGraph({ graphId: "g", template: "multi_loop_dev" });
  assert.deepEqual(methods, [
    "model.list_providers",
    "model.list_models",
    "model.set_provider_key",
    "model.remove_provider_key",
    "model.upsert_custom_provider",
    "model.delete_custom_provider",
    "model.test_connection",
    "model.set_defaults",
    "run.metrics",
    "workspace.create_graph",
  ]);
});

// ── 3. InteractionStore 瞬时流硬上限 ─────────────────────────────────

test("appendStreamDelta：文本 32 KB 上限保留截断提示 + 最新尾部", () => {
  const store = new InteractionStore();
  store.appendStreamDelta({ nodeUid: "n1", channel: "text", delta: "x".repeat(LIVE_STREAM_TEXT_LIMIT + 5000) });
  let buffer = store.getSnapshot().liveStreams.n1!;
  assert.ok(buffer.text.length <= LIVE_STREAM_TEXT_LIMIT);
  assert.match(buffer.text, /已省略 \d+ 字符/);
  assert.ok(buffer.text.endsWith("x"));
  assert.ok(buffer.textTruncatedChars > 0);

  store.appendStreamDelta({ nodeUid: "n1", channel: "text", delta: "TAIL-END" });
  buffer = store.getSnapshot().liveStreams.n1!;
  assert.ok(buffer.text.endsWith("TAIL-END"));
  assert.ok(buffer.text.length <= LIVE_STREAM_TEXT_LIMIT);
  assert.equal(buffer.textChars, LIVE_STREAM_TEXT_LIMIT + 5008);
});

test("appendStreamDelta：thinking 16 KB 上限且与 text 通道隔离", () => {
  const store = new InteractionStore();
  store.appendStreamDelta({ nodeUid: "n1", channel: "thinking", delta: "t".repeat(LIVE_STREAM_THINKING_LIMIT + 100) });
  store.appendStreamDelta({ nodeUid: "n1", channel: "text", delta: "answer" });
  const buffer = store.getSnapshot().liveStreams.n1!;
  assert.ok(buffer.thinking.length <= LIVE_STREAM_THINKING_LIMIT);
  assert.ok(buffer.thinkingTruncatedChars > 0);
  assert.equal(buffer.text, "answer");
  assert.equal(buffer.textTruncatedChars, 0);
});

test("appendStreamDelta：兼容 RuntimeEvent.data 包裹形态与 nodeId", () => {
  const store = new InteractionStore();
  store.appendStreamDelta({ nodeId: "n9", data: { channel: "text", delta: "hello" } });
  assert.equal(store.getSnapshot().liveStreams.n9?.text, "hello");
});

test("recordToolStart / recordToolFinish：100 条硬上限，尾部保留且 finish 精确更新", () => {
  const store = new InteractionStore();
  for (let i = 0; i < LIVE_STREAM_TOOL_LIMIT + 30; i += 1) {
    store.recordToolStart({ nodeUid: "n1", traceId: `tr-${i}`, toolName: "bash", argsSummary: `cmd-${i}`, startedAt: i });
  }
  let calls = store.getSnapshot().liveStreams.n1!.toolCalls;
  assert.equal(calls.length, LIVE_STREAM_TOOL_LIMIT);
  assert.equal(calls[0]?.traceId, "tr-30");
  assert.equal(calls[calls.length - 1]?.traceId, `tr-${LIVE_STREAM_TOOL_LIMIT + 29}`);

  store.recordToolFinish({ nodeUid: "n1", traceId: "tr-50", durationMs: 12, resultPreview: "ok" });
  calls = store.getSnapshot().liveStreams.n1!.toolCalls;
  const finished = calls.find((item) => item.traceId === "tr-50")!;
  assert.equal(finished.status, "finished");
  assert.equal(finished.durationMs, 12);
  assert.equal(finished.resultPreview, "ok");

  store.recordToolFinish({ nodeUid: "n1", traceId: "missing", toolName: "read", isError: true });
  calls = store.getSnapshot().liveStreams.n1!.toolCalls;
  assert.equal(calls[calls.length - 1]?.toolName, "read");
  assert.equal(calls[calls.length - 1]?.status, "error");
});

test("clearLiveStreams：切 Run 即清空全部瞬时缓冲", () => {
  const store = new InteractionStore();
  store.appendStreamDelta({ nodeUid: "a", channel: "text", delta: "1" });
  store.appendStreamDelta({ nodeUid: "b", channel: "text", delta: "2" });
  assert.deepEqual(Object.keys(store.getSnapshot().liveStreams).sort(), ["a", "b"]);
  store.clearLiveStreams();
  assert.deepEqual(store.getSnapshot().liveStreams, {});
});

test("openFocusNode：null 表示关闭，非空表示三栏聚焦工作室", () => {
  const store = new InteractionStore();
  assert.equal(store.getSnapshot().focusNodeUid, null);
  store.openFocusNode("n_engineer");
  assert.equal(store.getSnapshot().focusNodeUid, "n_engineer");
  store.openFocusNode(null);
  assert.equal(store.getSnapshot().focusNodeUid, null);
});

// ── 4. 面包屑导航栈 ──────────────────────────────────────────────────

test("graphBreadcrumbs：多层压栈 / 回跳截断 / 越界不破坏栈", () => {
  const store = new InteractionStore();
  store.resetBreadcrumbs("engineering-line");
  store.pushSubgraphBreadcrumb({ graphId: "sub-auth", title: "认证子图", viaNodeUid: "n_sub" });
  store.pushSubgraphBreadcrumb({ graphId: "sub-db", title: "数据库子图", viaNodeUid: "n_db" });
  assert.equal(store.getSnapshot().graphBreadcrumbs.length, 3);

  assert.equal(store.popToBreadcrumb(5), null);
  assert.equal(store.getSnapshot().graphBreadcrumbs.length, 3, "越界不得截断");
  assert.equal(store.popToBreadcrumb(-1), null);

  const target = store.popToBreadcrumb(1);
  assert.equal(target?.graphId, "sub-auth");
  assert.deepEqual(store.getSnapshot().graphBreadcrumbs.map((item) => item.graphId), ["engineering-line", "sub-auth"]);

  store.resetBreadcrumbs(null);
  assert.deepEqual(store.getSnapshot().graphBreadcrumbs, []);
});

test("graphBreadcrumbs：同一 graphId 连续压栈时合并而非重复", () => {
  const store = new InteractionStore();
  store.resetBreadcrumbs({ graphId: "root", title: "根图" });
  store.pushSubgraphBreadcrumb({ graphId: "sub", title: "旧标题" });
  store.pushSubgraphBreadcrumb({ graphId: "sub", title: "新标题" });
  const list = store.getSnapshot().graphBreadcrumbs;
  assert.equal(list.length, 2);
  assert.equal(list[1]?.title, "新标题");
});

// ── 5. ServerTruth pausing 状态机与 Layer A 刷新 ─────────────────────

test("ServerTruth：run_pausing → paused 状态机，run_resumed / run_ended 复位 idle", () => {
  const store = new ServerTruthStore();
  const push = (seq: number, type: string): void => {
    store.appendRunEvent("r1", { seq, type });
  };
  push(1, "run_started");
  assert.equal(store.getSnapshot().pausingState, "idle");
  push(2, "run_pausing");
  assert.equal(store.getSnapshot().pausingState, "pausing");
  push(3, "run_paused");
  assert.equal(store.getSnapshot().pausingState, "paused");
  push(4, "run_resumed");
  assert.equal(store.getSnapshot().pausingState, "idle");
  push(5, "run_pausing");
  push(6, "run_finished");
  assert.equal(store.getSnapshot().pausingState, "idle");
  assert.equal(pausingStateForEvent("run_ended", "pausing"), "idle");
});

test("ServerTruth：ephemeral 事件绝不进入持久化 runEvents（R3）", () => {
  const store = new ServerTruthStore();
  store.appendRunEvent("r1", { seq: 1, type: "run_started" });
  const before = store.getSnapshot().runEvents.length;
  store.appendRunEvent("r1", { seq: 999, type: "node_stream_delta", ephemeral: true });
  assert.equal(store.getSnapshot().runEvents.length, before);
  store.setRunEvents("r1", [
    { seq: 1, type: "run_started" },
    { seq: 0, type: "node_stream_delta", ephemeral: true },
  ]);
  assert.equal(store.getSnapshot().runEvents.length, 1);
});

test("ServerTruth.refreshModels / refreshRunMetrics：注入 transport 后写入 Layer A", async () => {
  const models: ModelCatalogItem[] = [
    { providerId: "anthropic", id: "claude-sonnet-5-5", name: "Sonnet", reasoning: true, contextWindow: 200000, maxTokens: 32000, configured: true },
  ];
  const metrics: RunEfficiencyMetrics = {
    runId: "r1",
    totalDurationMs: 100,
    criticalPathMs: 80,
    parallelSpeedup: 1.2,
    schedulerOverheadMs: 20,
    totalNodesExecuted: 2,
    cacheHitNodes: 0,
    savedUsdEstimate: 0,
    rejectRounds: 0,
    totalCostUsd: 0.01,
    totalTokens: 17,
    cacheReadRatio: 0.1,
    spans: [],
  };
  const calls: string[] = [];
  const transport = {
    async rpc<T>(method: string): Promise<T> {
      calls.push(method);
      if (method === "model.list_models") return models as T;
      if (method === "run.metrics") return metrics as T;
      if (method === "model.list_providers") return [] as T;
      return {} as T;
    },
  };
  const store = new ServerTruthStore({ transport });
  await store.refreshModels({ onlyConfigured: true });
  assert.equal(store.getSnapshot().models.length, 1);
  await store.refreshProviders();
  assert.deepEqual(store.getSnapshot().providers, []);
  await store.refreshRunMetrics("r1");
  assert.equal(store.getSnapshot().activeRunMetrics?.totalTokens, 17);
  assert.deepEqual(calls, ["model.list_models", "model.list_providers", "run.metrics"]);
});

test("ServerTruth：connectionHealth / modelDefaults / activeRunMetrics 可显式写入", () => {
  const store = new ServerTruthStore();
  store.setConnectionHealth("auth_failed");
  store.setPausingState("pausing");
  const defaults: ModelDefaultsConfig = { defaultProviderId: "anthropic", defaultModelId: "claude-opus-5", thinkingLevel: "high" };
  store.setModelDefaults(defaults);
  store.setActiveRunMetrics(null);
  const state = store.getSnapshot();
  assert.equal(state.connectionHealth, "auth_failed");
  assert.equal(state.pausingState, "pausing");
  assert.equal(state.modelDefaults.thinkingLevel, "high");
  assert.equal(state.activeRunMetrics, null);
});

test("ServerTruth：未注入 transport 时 refresh 明确报错而非静默", async () => {
  const store = new ServerTruthStore();
  await assert.rejects(() => store.refreshModels(), /尚未注入 transport/);
});

// ── 6. DemoDaemon · 8 个 model.* RPC + run.metrics + 模板 ────────────

test("DemoDaemon model.list_providers：内置热点 + 自定义端点，绝不返回明文 Key", async () => {
  const demo = new DemoDaemon();
  const providers = await demo.rpc<ProviderSummary[]>("model.list_providers");
  assert.ok(providers.length >= 6);
  const anthropic = providers.find((provider) => provider.id === "anthropic")!;
  assert.equal(anthropic.configured, true);
  assert.match(String(anthropic.keyMask), /\*\*\*/);
  const ollama = providers.find((provider) => provider.id === "ollama-local")!;
  assert.equal(ollama.kind, "custom");
  assert.equal(ollama.baseUrl, "http://127.0.0.1:11434/v1");
  const serialized = JSON.stringify(providers);
  assert.equal(serialized.includes("demo-anthropic-key-9f2a"), false, "明文 Key 永不出后端");
  assert.equal(serialized.includes("local-no-key"), false);
  assert.equal(providers[0]?.configured, true, "已配置 Provider 排最前");
});

test("DemoDaemon model.list_models：全量 / provider 过滤 / onlyConfigured 过滤", async () => {
  const demo = new DemoDaemon();
  const all = await demo.rpc<ModelCatalogItem[]>("model.list_models", {});
  assert.ok(all.length >= 10);
  const anthropic = await demo.rpc<ModelCatalogItem[]>("model.list_models", { providerId: "anthropic" });
  assert.deepEqual(anthropic.map((model) => model.providerId), ["anthropic", "anthropic", "anthropic"]);
  assert.ok(anthropic.every((model) => model.configured));
  const configured = await demo.rpc<ModelCatalogItem[]>("model.list_models", { onlyConfigured: true });
  assert.ok(configured.every((model) => model.providerId === "anthropic" || model.providerId === "ollama-local"));
  await assert.rejects(
    () => demo.rpc("model.list_models", { providerId: "nope" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 404,
  );
});

test("DemoDaemon model.set_provider_key / remove_provider_key：脱敏 mask 与 400 校验", async () => {
  const demo = new DemoDaemon();
  const saved = await demo.rpc<{ ok: boolean; keyMask: string }>("model.set_provider_key", { providerId: "openai", apiKey: "sk-openai-test-1234" });
  assert.equal(saved.ok, true);
  assert.equal(saved.keyMask, "sk-o***1234");
  let providers = await demo.rpc<ProviderSummary[]>("model.list_providers");
  assert.equal(providers.find((provider) => provider.id === "openai")?.configured, true);

  await assert.rejects(
    () => demo.rpc("model.set_provider_key", { providerId: "openai", apiKey: "  " }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
  );

  await demo.rpc("model.remove_provider_key", { providerId: "openai" });
  providers = await demo.rpc<ProviderSummary[]>("model.list_providers");
  assert.equal(providers.find((provider) => provider.id === "openai")?.configured, false);
});

test("DemoDaemon model.test_connection：已配置返回 RTT + 预览，未配置返回结构化失败", async () => {
  const demo = new DemoDaemon();
  const ok = await demo.rpc<{ ok: boolean; latencyMs: number; replyPreview?: string; modelId: string }>("model.test_connection", {
    providerId: "anthropic",
    modelId: "claude-sonnet-5-5",
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.modelId, "claude-sonnet-5-5");
  assert.ok(ok.latencyMs > 0);
  assert.equal(ok.replyPreview, "OK");

  const failed = await demo.rpc<{ ok: boolean; error?: string }>("model.test_connection", { providerId: "google" });
  assert.equal(failed.ok, false);
  assert.match(String(failed.error), /尚未配置 API Key/);

  await assert.rejects(
    () => demo.rpc("model.test_connection", { providerId: "ghost" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 404,
  );
});

test("DemoDaemon model.upsert_custom_provider：OpenAI 兼容 + Key，随即出现在列表与测试连通", async () => {
  const demo = new DemoDaemon();
  const created = await demo.rpc<ProviderSummary>("model.upsert_custom_provider", {
    providerId: "siliconflow",
    name: "SiliconFlow",
    api: "openai-completions",
    baseUrl: "https://api.siliconflow.cn/v1",
    apiKey: "sk-siliconflow-abcdef",
    models: [{ id: "deepseek-ai/DeepSeek-V3", name: "DeepSeek V3", contextWindow: 65536, reasoning: false }],
  });
  assert.equal(created.kind, "custom");
  assert.equal(created.configured, true);
  assert.equal(created.modelCount, 1);
  assert.equal(created.keyMask, maskApiKey("sk-siliconflow-abcdef"));
  const providers = await demo.rpc<ProviderSummary[]>("model.list_providers");
  assert.ok(providers.some((provider) => provider.id === "siliconflow"));
  const tested = await demo.rpc<{ ok: boolean }>("model.test_connection", { providerId: "siliconflow" });
  assert.equal(tested.ok, true);
});

test("DemoDaemon model.upsert_custom_provider：loopback 空 Key 自动 local-no-key，file:// 与内置覆写均 400", async () => {
  const demo = new DemoDaemon();
  const local = await demo.rpc<ProviderSummary>("model.upsert_custom_provider", {
    providerId: "local-vllm",
    name: "Local vLLM",
    api: "openai-completions",
    baseUrl: "http://localhost:8000/v1",
    models: [{ id: "qwen3-32b" }],
  });
  assert.equal(local.configured, true, "本机端点零摩擦就绪");
  assert.match(String(local.keyMask), /\*\*\*/);

  await assert.rejects(
    () => demo.rpc("model.upsert_custom_provider", {
      providerId: "evil",
      name: "Evil",
      api: "openai-completions",
      baseUrl: "file:///etc/passwd",
      models: [{ id: "m" }],
    }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
  );
  await assert.rejects(
    () => demo.rpc("model.upsert_custom_provider", {
      providerId: "anthropic",
      name: "Hijack",
      api: "openai-completions",
      baseUrl: "https://x/v1",
      models: [{ id: "m" }],
    }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
  );
  await assert.rejects(
    () => demo.rpc("model.upsert_custom_provider", {
      providerId: "empty-models",
      name: "Empty",
      api: "openai-completions",
      baseUrl: "https://x/v1",
      models: [],
    }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
  );
});

test("DemoDaemon model.delete_custom_provider：删除自定义成功，内置 Provider 拒绝删除", async () => {
  const demo = new DemoDaemon();
  await demo.rpc("model.upsert_custom_provider", {
    providerId: "tmp-relay",
    name: "Temp",
    api: "openai-completions",
    baseUrl: "https://relay.example.com/v1",
    models: [{ id: "m" }],
  });
  const removed = await demo.rpc<{ ok: boolean; providerId: string }>("model.delete_custom_provider", { providerId: "tmp-relay" });
  assert.equal(removed.ok, true);
  const providers = await demo.rpc<ProviderSummary[]>("model.list_providers");
  assert.equal(providers.some((provider) => provider.id === "tmp-relay"), false);

  await assert.rejects(
    () => demo.rpc("model.delete_custom_provider", { providerId: "anthropic" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
  );
  await assert.rejects(
    () => demo.rpc("model.delete_custom_provider", { providerId: "ghost" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 404,
  );
});

test("DemoDaemon model.set_defaults：合法保存并回显，未知模型 400", async () => {
  const demo = new DemoDaemon();
  const saved = await demo.rpc<ModelDefaultsConfig>("model.set_defaults", {
    defaultProviderId: "anthropic",
    defaultModelId: "claude-opus-5",
    copilotProviderId: "anthropic",
    copilotModelId: "claude-haiku-5-5",
    thinkingLevel: "high",
  });
  assert.equal(saved.defaultModelId, "claude-opus-5");
  assert.equal(saved.copilotModelId, "claude-haiku-5-5");
  assert.equal(saved.thinkingLevel, "high");
  await assert.rejects(
    () => demo.rpc("model.set_defaults", { defaultProviderId: "anthropic", defaultModelId: "not-a-model" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
  );
});

test("DemoDaemon run.metrics：返回真实 span / rejectRounds / token 聚合，未知 run 404", async () => {
  const demo = new DemoDaemon();
  const started = await demo.rpc<{ runId: string }>("run.start", { graphId: "engineering-line", branchId: "main", target: { mode: "full" } });
  const metrics = await demo.rpc<RunEfficiencyMetrics>("run.metrics", { runId: started.runId });
  assert.equal(metrics.runId, started.runId);
  assert.ok(metrics.spans.length >= 4);
  assert.equal(metrics.rejectRounds, 1);
  assert.ok(metrics.totalDurationMs > 0);
  assert.ok(metrics.totalTokens > 0);
  assert.ok(metrics.schedulerOverheadMs >= 0);
  assert.ok(metrics.totalNodesExecuted >= 4);
  assert.ok(metrics.totalCostUsd > 0);
  assert.equal(typeof metrics.cacheHitNodes, "number");
  const firstSpan = metrics.spans[0]!;
  assert.equal(typeof firstSpan.kind, "string");
  assert.equal(typeof firstSpan.tokensIn, "number");
  assert.ok(["done", "failed", "aborted", "skipped", "cached"].includes(firstSpan.status));
  await assert.rejects(
    () => demo.rpc("run.metrics", { runId: "ghost" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 404,
  );
});

test("DemoDaemon workspace.create_graph(template=multi_loop_dev)：5 节点 + REJECT 边 + 184×92 宽间距布局", async () => {
  const demo = new DemoDaemon();
  const created = await demo.rpc<{ graphId: string; version: number }>("workspace.create_graph", {
    graphId: "ml-dev",
    name: "多循环开发",
    template: "multi_loop_dev",
  });
  assert.equal(created.graphId, "ml-dev");
  const loaded = await demo.rpc<{
    graph: { nodes: Record<string, { primitive: string; overrides: Record<string, unknown> }>; edges: Record<string, { kind: string }>; maxLoopCount: number; blackboard: Record<string, unknown> };
    layout: { nodes: Record<string, { x: number; y: number; w: number; h: number }> };
  }>("graph.load", { graphId: "ml-dev" });
  assert.equal(Object.keys(loaded.graph.nodes).length, 5);
  assert.equal(loaded.graph.nodes.n_inspector?.primitive, "judge");
  assert.equal(Object.values(loaded.graph.edges).some((edge) => edge.kind === "reject"), true);
  assert.equal(loaded.graph.maxLoopCount, 3);
  assert.deepEqual(Object.keys(loaded.graph.blackboard).sort(), ["acceptance_notes", "plan"]);
  const planner = loaded.layout.nodes.n_planner!;
  assert.deepEqual({ w: planner.w, h: planner.h }, { w: 184, h: 92 });
  assert.ok(loaded.layout.nodes.n_engineer!.x - planner.x >= 260, "宽间距初始布局");
});

test("DemoDaemon workspace.create_graph(template=parallel_review)：双分支 + AND 汇合，未知模板 400", async () => {
  const demo = new DemoDaemon();
  await demo.rpc("workspace.create_graph", { graphId: "par", name: "并行", template: "parallel_review" });
  const loaded = await demo.rpc<{
    graph: { nodes: Record<string, { overrides: { joinPolicy?: string; workspaceIsolation?: string } }>; edges: Record<string, { from: string; to: string }> };
    layout: { nodes: Record<string, { x: number; y: number }> };
  }>("graph.load", { graphId: "par" });
  assert.equal(loaded.graph.nodes.n_inspector?.overrides.joinPolicy, "AND");
  assert.equal(loaded.graph.nodes.n_worker_a?.overrides.workspaceIsolation, "worktree");
  assert.equal(loaded.graph.nodes.n_worker_b?.overrides.workspaceIsolation, "worktree");
  assert.equal(loaded.layout.nodes.n_worker_a!.y < loaded.layout.nodes.n_worker_b!.y, true);
  await assert.rejects(
    () => demo.rpc("workspace.create_graph", { graphId: "bad", template: "nope" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
  );
});

test("DemoDaemon.subscribeRun：瞬时 node_stream_delta / tool_call 走 onEphemeralEvent，持久化轴保持干净", async () => {
  const demo = new DemoDaemon();
  const started = await demo.rpc<{ runId: string }>("run.start", { graphId: "engineering-line", branchId: "main", target: { mode: "full" } });
  const persisted: number[] = [];
  const ephemeral: TransportEvent[] = [];
  let done = false;
  let resolveReady: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const checkReady = (ended = false): void => {
    if (done) return;
    const hasDelta = ephemeral.some((e) => e.type === "node_stream_delta");
    const hasTool = ephemeral.some((e) => e.type === "tool_call_started");
    if (ended || (ephemeral.length >= 3 && hasDelta && hasTool && persisted.length > 0)) {
      done = true;
      resolveReady?.();
    }
  };
  const sub = demo.subscribeRun(
    started.runId,
    (event) => {
      persisted.push(event.seq);
      checkReady(event.type === "run_ended");
    },
    {
      afterSeq: 0,
      onEphemeralEvent: (event) => {
        ephemeral.push(event);
        checkReady(false);
      },
    },
  );
  const timer = setTimeout(() => {
    if (!done) {
      done = true;
      resolveReady?.();
    }
  }, 6000);
  timer.unref?.();
  try {
    await ready;
  } finally {
    clearTimeout(timer);
    sub.close();
  }
  assert.ok(ephemeral.length >= 3, "Demo 也必须完整发出实时流");
  assert.ok(ephemeral.some((event) => event.type === "node_stream_delta"));
  assert.ok(ephemeral.some((event) => event.type === "tool_call_started"));
  assert.ok(ephemeral.every((event) => event.ephemeral === true && event.seq === 0));
  assert.ok(persisted.length > 0);
  for (let i = 1; i < persisted.length; i += 1) assert.ok(persisted[i]! > persisted[i - 1]!, "持久化事件 seq 严格递增");
});

test("DemoDaemon.system.info：暴露 agentDir / configuredProviders / defaultModel", async () => {
  const demo = new DemoDaemon();
  const info = await demo.rpc<{ agentDir?: string; configuredProviders?: number; defaultModel?: { providerId: string; modelId: string } }>("system.info");
  assert.match(String(info.agentDir), /calcite\/agent/);
  assert.ok((info.configuredProviders ?? 0) >= 2);
  assert.deepEqual(info.defaultModel, { providerId: "anthropic", modelId: "claude-sonnet-5-5" });
});
