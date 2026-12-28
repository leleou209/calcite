/**
 * FaultStubServer 自检单测（Stage 0B / D-29 · Cycle 1 T03 强化版）。
 * 验证 `/health`、mock OpenAI JSON / 简单文本 SSE / `tool_calls` SSE 流式与非流式响应、
 * OpenCode 周额度耗尽（直返 429/403 与 500 包裹）、短时 429 Retry-After、响应延迟与精确请求计数。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { startFaultStubServer } from "../../harness/fault-stub-server.ts";

test("fault-stub-server: /health / OpenAI JSON / SSE text & tool_calls / OpenCode quota / 429 / latency / recorder", async (t) => {
  const stub = await startFaultStubServer();
  t.after(async () => {
    await stub.close();
  });

  // 0. /health probe (does not pollute recorded requests)
  const hRes = await fetch(`${stub.baseUrl}/health`);
  assert.equal(hRes.status, 200);
  const hJson = (await hRes.json()) as { ok: boolean; stub: boolean; requestCount: number };
  assert.equal(hJson.ok, true);
  assert.equal(hJson.stub, true);
  assert.equal(hJson.requestCount, 0);

  // 1. Mock OpenAI chat JSON
  stub.enqueue({ kind: "openai_chat_json", content: "hello-from-stub", model: "gpt-stub" });
  const r1 = await fetch(`${stub.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-stub", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(r1.status, 200);
  const j1 = (await r1.json()) as { choices: Array<{ message: { content: string } }> };
  assert.equal(j1.choices[0]?.message.content, "hello-from-stub");

  // 2. Mock OpenAI simple text SSE stream
  stub.enqueue({ kind: "openai_chat_stream", chunks: ["块A", "块B", "块C"], chunkDelayMs: 5 });
  const r2 = await fetch(`${stub.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ stream: true, messages: [] }),
  });
  assert.equal(r2.status, 200);
  assert.match(r2.headers.get("content-type") ?? "", /text\/event-stream/);
  const sseText = await r2.text();
  assert.match(sseText, /"role":"assistant"/);
  assert.match(sseText, /块A/);
  assert.match(sseText, /块B/);
  assert.match(sseText, /块C/);
  assert.match(sseText, /data: \[DONE\]/);

  // 3. Mock OpenAI tool_calls SSE stream (deterministic Assistant/LLM E2E support)
  stub.enqueue({
    kind: "openai_chat_tool_calls_stream",
    model: "stub-assistant",
    preambleChunks: ["Checking workspace..."],
    toolCalls: [
      {
        id: "call_graph_inspect_1",
        name: "workspace_list_graphs",
        arguments: { includeArchived: false, limit: 10 },
      },
    ],
    chunkDelayMs: 5,
  });
  const rToolStream = await fetch(`${stub.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ stream: true, model: "stub-assistant", messages: [{ role: "user", content: "list graphs" }] }),
  });
  assert.equal(rToolStream.status, 200);
  assert.match(rToolStream.headers.get("content-type") ?? "", /text\/event-stream/);
  const toolSseRaw = await rToolStream.text();
  assert.match(toolSseRaw, /data: \[DONE\]/);
  const dataLines = toolSseRaw
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)) as {
      choices: Array<{
        delta?: {
          content?: string | null;
          tool_calls?: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string } }>;
        };
        finish_reason?: string | null;
      }>;
    });
  let assembledArgs = "";
  let seenToolName = "";
  let seenToolId = "";
  let seenFinishReason = "";
  for (const frame of dataLines) {
    const choice = frame.choices[0];
    if (choice?.finish_reason) seenFinishReason = choice.finish_reason;
    const tc = choice?.delta?.tool_calls?.[0];
    if (tc?.id) seenToolId = tc.id;
    if (tc?.function?.name) seenToolName = tc.function.name;
    if (tc?.function?.arguments) assembledArgs += tc.function.arguments;
  }
  assert.equal(seenToolId, "call_graph_inspect_1");
  assert.equal(seenToolName, "workspace_list_graphs");
  assert.equal(seenFinishReason, "tool_calls");
  assert.deepEqual(JSON.parse(assembledArgs), { includeArchived: false, limit: 10 });

  // 4. OpenCode Go weekly quota exhaustion (direct 429)
  stub.enqueue({ kind: "opencode_quota_exhausted", status: 429, resetAtIso: "2026-12-25T00:00:00.000Z" });
  const r3 = await fetch(`${stub.baseUrl}/v1/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(r3.status, 429);
  const j3 = (await r3.json()) as { error: { type: string; allowance: { window: string; resetAt: string } } };
  assert.equal(j3.error.type, "opencode.allowance");
  assert.equal(j3.error.allowance.window, "weekly");
  assert.equal(j3.error.allowance.resetAt, "2026-12-25T00:00:00.000Z");

  // 5. OpenCode Go weekly quota exhaustion (outer HTTP 500 wrapping inner 429)
  stub.enqueue({ kind: "opencode_quota_wrapped_500", resetAtIso: "2026-12-26T00:00:00.000Z" });
  const r4 = await fetch(`${stub.baseUrl}/v1/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(r4.status, 500);
  const j4 = (await r4.json()) as { error: { cause: { status: number; type: string } } };
  assert.equal(j4.error.cause.status, 429);
  assert.equal(j4.error.cause.type, "opencode.allowance");

  // 6. Transient 429 with Retry-After
  stub.enqueue({ kind: "transient_429", retryAfterSeconds: 3 });
  const r5 = await fetch(`${stub.baseUrl}/v1/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(r5.status, 429);
  assert.equal(r5.headers.get("retry-after"), "3");

  // 7. Configurable artificial response latency (for race reproduction)
  const delayMs = 120;
  stub.enqueue({ kind: "delayed_json", body: { delayed: true }, delayMs });
  const t0 = Date.now();
  const r6 = await fetch(`${stub.baseUrl}/slow-endpoint`, { method: "GET" });
  const elapsed = Date.now() - t0;
  assert.equal(r6.status, 200);
  assert.ok(elapsed >= delayMs - 20, `期望延迟至少 ~${delayMs}ms，实际 ${elapsed}ms`);

  // 8. Request recorder & matcher
  assert.equal(stub.requests.length, 7);
  assert.equal(stub.requestsMatching((r) => r.path === "/v1/chat/completions").length, 6);
  assert.equal(stub.requestsMatching((r) => r.path === "/slow-endpoint").length, 1);

  stub.clearRequests();
  assert.equal(stub.requests.length, 0);
});
