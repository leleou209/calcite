/**
 * 本地确定性故障桩服务（Stage 0B / D-29 · Cycle 1 T03 强化版）。
 *
 * 覆盖场景：
 * - Mock OpenAI 兼容对话 / 简单文本 SSE 流式响应（`/v1/chat/completions`）；
 * - Mock OpenAI `tool_calls` SSE 流式与非流式工具调用响应（供真实 Assistant / LLM 端到端测试确定性运行）；
 * - `/health` 健康探针端点；
 * - OpenCode Go 周额度耗尽模拟（直返 429/403 `opencode.allowance` + 外层 HTTP 500 包裹内层额度错）；
 * - 短时 429 附带 `Retry-After`；
 * - 可配置响应延迟（用于复现手动刷新竞态与双击重入）；
 * - 完整请求记录器（`requests[]`），便于断言精确出站调用次数（如额度熔断后 0 重试、双击仅 1 次写请求）。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface RecordedStubRequest {
  index: number;
  method: string;
  path: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  bodyText: string;
  bodyJson: unknown;
  receivedAt: number;
}

export interface StubToolCallSpec {
  id?: string;
  name: string;
  /** JSON 字符串或待序列化的参数对象。 */
  arguments: string | Record<string, unknown>;
  /** 可选：将 arguments 拆分为多个 SSE 增量块发送。 */
  argumentChunks?: string[];
}

export type FaultScenario =
  | {
      kind: "openai_chat_json";
      content: string;
      model?: string;
      delayMs?: number;
      finishReason?: string;
    }
  | {
      kind: "openai_chat_stream";
      chunks: string[];
      model?: string;
      chunkDelayMs?: number;
      initialDelayMs?: number;
    }
  | {
      kind: "openai_chat_tool_calls_stream";
      toolCalls: StubToolCallSpec[];
      /** 可选前置思考/引导文本块。 */
      preambleChunks?: string[];
      model?: string;
      chunkDelayMs?: number;
      initialDelayMs?: number;
    }
  | {
      kind: "openai_chat_tool_calls_json";
      toolCalls: StubToolCallSpec[];
      content?: string | null;
      model?: string;
      delayMs?: number;
    }
  | {
      kind: "opencode_quota_exhausted";
      /** 429 或 403（默认 429）。 */
      status?: 429 | 403;
      resetAtIso?: string;
      delayMs?: number;
    }
  | {
      kind: "opencode_quota_wrapped_500";
      resetAtIso?: string;
      delayMs?: number;
    }
  | {
      kind: "transient_429";
      retryAfterSeconds?: number;
      message?: string;
      delayMs?: number;
    }
  | {
      kind: "custom";
      status: number;
      headers?: Record<string, string>;
      body: string | Record<string, unknown>;
      delayMs?: number;
    }
  | {
      kind: "delayed_json";
      status?: number;
      body: Record<string, unknown>;
      delayMs: number;
    };

export type FaultRouteHandler = (
  req: RecordedStubRequest,
  res: ServerResponse,
) => Promise<boolean> | boolean;

export interface FaultStubServerHandle {
  readonly baseUrl: string;
  readonly port: number;
  readonly requests: RecordedStubRequest[];
  enqueue(scenario: FaultScenario): void;
  setDefaultScenario(scenario: FaultScenario): void;
  setCustomHandler(handler: FaultRouteHandler | undefined): void;
  clearRequests(): void;
  requestsMatching(predicate: (req: RecordedStubRequest) => boolean): RecordedStubRequest[];
  close(): Promise<void>;
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function delay(ms: number): Promise<void> {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const raw = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(raw),
    ...extraHeaders,
  });
  res.end(raw);
}

function serializeToolArgs(args: string | Record<string, unknown>): string {
  return typeof args === "string" ? args : JSON.stringify(args);
}

function splitArgumentChunks(rawArgs: string, explicit?: string[]): string[] {
  if (explicit && explicit.length > 0) return explicit;
  if (rawArgs.length <= 16) return [rawArgs];
  const mid = Math.ceil(rawArgs.length / 2);
  return [rawArgs.slice(0, mid), rawArgs.slice(mid)];
}

async function executeScenario(res: ServerResponse, scenario: FaultScenario): Promise<void> {
  switch (scenario.kind) {
    case "openai_chat_json": {
      if (scenario.delayMs) await delay(scenario.delayMs);
      const model = scenario.model ?? "stub-model";
      sendJson(res, 200, {
        id: `chatcmpl-stub-${Date.now()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: scenario.content },
            finish_reason: scenario.finishReason ?? "stop",
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 16, total_tokens: 28 },
      });
      return;
    }
    case "openai_chat_stream": {
      if (scenario.initialDelayMs) await delay(scenario.initialDelayMs);
      const model = scenario.model ?? "stub-model";
      const id = `chatcmpl-stream-${Date.now()}`;
      const created = Math.floor(Date.now() / 1000);
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const roleFrame = {
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
      };
      res.write(`data: ${JSON.stringify(roleFrame)}\n\n`);
      for (const chunk of scenario.chunks) {
        const frame = {
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
        };
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
        if (scenario.chunkDelayMs) await delay(scenario.chunkDelayMs);
      }
      const stopFrame = {
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: scenario.chunks.length * 4, total_tokens: 12 + scenario.chunks.length * 4 },
      };
      res.write(`data: ${JSON.stringify(stopFrame)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    case "openai_chat_tool_calls_stream": {
      if (scenario.initialDelayMs) await delay(scenario.initialDelayMs);
      const model = scenario.model ?? "stub-model";
      const id = `chatcmpl-tools-stream-${Date.now()}`;
      const created = Math.floor(Date.now() / 1000);
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: { role: "assistant", content: null }, finish_reason: null }],
        })}\n\n`,
      );
      if (scenario.preambleChunks) {
        for (const text of scenario.preambleChunks) {
          res.write(
            `data: ${JSON.stringify({
              id,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
            })}\n\n`,
          );
          if (scenario.chunkDelayMs) await delay(scenario.chunkDelayMs);
        }
      }
      for (let i = 0; i < scenario.toolCalls.length; i++) {
        const tc = scenario.toolCalls[i]!;
        const callId = tc.id ?? `call_stub_${i + 1}`;
        const rawArgs = serializeToolArgs(tc.arguments);
        const argChunks = splitArgumentChunks(rawArgs, tc.argumentChunks);
        // Header frame with id, type, function name, and first argument slice
        res.write(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: i,
                      id: callId,
                      type: "function",
                      function: { name: tc.name, arguments: argChunks[0] ?? "" },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        if (scenario.chunkDelayMs) await delay(scenario.chunkDelayMs);
        for (let k = 1; k < argChunks.length; k++) {
          res.write(
            `data: ${JSON.stringify({
              id,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: i,
                        function: { arguments: argChunks[k] },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          if (scenario.chunkDelayMs) await delay(scenario.chunkDelayMs);
        }
      }
      res.write(
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 24, completion_tokens: 18, total_tokens: 42 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    case "openai_chat_tool_calls_json": {
      if (scenario.delayMs) await delay(scenario.delayMs);
      const model = scenario.model ?? "stub-model";
      sendJson(res, 200, {
        id: `chatcmpl-tools-${Date.now()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: scenario.content ?? null,
              tool_calls: scenario.toolCalls.map((tc, i) => ({
                id: tc.id ?? `call_stub_${i + 1}`,
                type: "function",
                function: {
                  name: tc.name,
                  arguments: serializeToolArgs(tc.arguments),
                },
              })),
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 24, completion_tokens: 18, total_tokens: 42 },
      });
      return;
    }
    case "opencode_quota_exhausted": {
      if (scenario.delayMs) await delay(scenario.delayMs);
      const status = scenario.status ?? 429;
      const resetAt = scenario.resetAtIso ?? new Date(Date.now() + 72 * 3600_000).toISOString();
      sendJson(
        res,
        status,
        {
          error: {
            type: "opencode.allowance",
            code: "allowance_exhausted",
            message: `OpenCode Go weekly allowance exhausted. Resets at ${resetAt}.`,
            allowance: {
              window: "weekly",
              remaining: 0,
              resetAt,
            },
          },
        },
        { "x-opencode-allowance-remaining": "0", "x-opencode-allowance-reset": resetAt },
      );
      return;
    }
    case "opencode_quota_wrapped_500": {
      if (scenario.delayMs) await delay(scenario.delayMs);
      const resetAt = scenario.resetAtIso ?? new Date(Date.now() + 72 * 3600_000).toISOString();
      sendJson(res, 500, {
        error: {
          type: "upstream_gateway_error",
          code: "internal_error",
          message: `Upstream provider failed (429): opencode.allowance exhausted; resets at ${resetAt}`,
          cause: {
            status: 429,
            type: "opencode.allowance",
            code: "allowance_exhausted",
            allowance: { window: "weekly", remaining: 0, resetAt },
          },
        },
      });
      return;
    }
    case "transient_429": {
      if (scenario.delayMs) await delay(scenario.delayMs);
      const retryAfter = String(scenario.retryAfterSeconds ?? 2);
      sendJson(
        res,
        429,
        {
          error: {
            type: "rate_limit_error",
            code: "rate_limit_exceeded",
            message: scenario.message ?? "Too many requests, please retry shortly.",
          },
        },
        { "retry-after": retryAfter },
      );
      return;
    }
    case "delayed_json": {
      await delay(scenario.delayMs);
      sendJson(res, scenario.status ?? 200, scenario.body);
      return;
    }
    case "custom": {
      if (scenario.delayMs) await delay(scenario.delayMs);
      if (typeof scenario.body === "string") {
        res.writeHead(scenario.status, {
          "content-type": "text/plain; charset=utf-8",
          "content-length": Buffer.byteLength(scenario.body),
          ...(scenario.headers ?? {}),
        });
        res.end(scenario.body);
      } else {
        sendJson(res, scenario.status, scenario.body, scenario.headers);
      }
      return;
    }
  }
}

export async function startFaultStubServer(): Promise<FaultStubServerHandle> {
  const requests: RecordedStubRequest[] = [];
  const queue: FaultScenario[] = [];
  let defaultScenario: FaultScenario = {
    kind: "openai_chat_json",
    content: "OK (fault-stub default response)",
  };
  let customHandler: FaultRouteHandler | undefined;

  const server: Server = createServer(async (req, res) => {
    const rawUrl = req.url ?? "/";
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    const bodyText = await readRequestBody(req);
    let bodyJson: unknown = undefined;
    if (bodyText.trim().length > 0) {
      try {
        bodyJson = JSON.parse(bodyText);
      } catch {
        bodyJson = undefined;
      }
    }
    const record: RecordedStubRequest = {
      index: requests.length,
      method: req.method ?? "GET",
      path: parsedUrl.pathname,
      url: rawUrl,
      headers: { ...req.headers },
      bodyText,
      bodyJson,
      receivedAt: Date.now(),
    };

    if (parsedUrl.pathname === "/health") {
      sendJson(res, 200, { ok: true, stub: true, requestCount: requests.length });
      return;
    }

    requests.push(record);

    if (customHandler) {
      const handled = await customHandler(record, res);
      if (handled) return;
    }

    const next = queue.length > 0 ? queue.shift()! : defaultScenario;
    try {
      await executeScenario(res, next);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "stub_internal_error", message: String(err) });
      } else {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("FaultStubServer 无法获取监听端口");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    requests,
    enqueue(scenario) {
      queue.push(scenario);
    },
    setDefaultScenario(scenario) {
      defaultScenario = scenario;
    },
    setCustomHandler(handler) {
      customHandler = handler;
    },
    clearRequests() {
      requests.length = 0;
    },
    requestsMatching(predicate) {
      return requests.filter(predicate);
    },
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
    },
  };
}
