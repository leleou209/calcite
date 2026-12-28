/**
 * Wave 23 · W23-4 轻量零外部依赖 MCP 客户端桥接（stdio + HTTP/SSE JSON-RPC 2.0）。
 *
 * 将节点授权且全局启用的 MCP 服务器工具动态发现并包装为 Pi `ToolDefinition`
 * （命名 `mcp__<serverId>__<toolName>`），执行结束时统一通过 `dispose()` 清理子进程。
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { BuiltinMcpKind, ToolMetadataOverride, WebSearchMcpConfig } from "@calcite/contract";
import {
  BUILTIN_WEB_SEARCH_TOOL_SPECS,
  executeBuiltinWebSearch,
  probeBuiltinWebSearchMcp,
} from "./builtin-web-search-mcp.ts";
import type { ControlledAppGateway } from "./environment/controlled-app-gateway.ts";
import { getProcessSupervisor } from "./process-supervisor.ts";

export interface McpServerDescriptor {
  id: string;
  name: string;
  transport: "stdio" | "http" | "sse" | "builtin";
  builtinKind?: BuiltinMcpKind;
  webSearch?: WebSearchMcpConfig;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  /** 按工具名保存的双通道覆写（仅使用 aiPrompt，绝不注入 humanNote）。 */
  toolOverrides?: Record<string, ToolMetadataOverride>;
}

export interface ConnectMcpToolsOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  cwd?: string;
  /** 可选基础环境变量（默认 process.env）；server.env 显式覆盖其上。 */
  baseEnv?: NodeJS.ProcessEnv;
  /** 可选 URL 安全校验钩子（用于限制 HTTP MCP 出站目标）。 */
  assertSafeUrl?: (rawUrl: string) => Promise<URL>;
  /** 全局工具仓库的双通道元数据覆写（仅读取 aiPrompt）。 */
  globalToolOverrides?: Record<string, ToolMetadataOverride>;
  /** 节点级工具提示词覆写（key 为 mcp__<server>__<tool>）。 */
  nodeToolOverrides?: Record<string, string>;
  /** 受控单实例应用事务租约与读写队列网关（拦截 cua-driver 调用实现同应用事务排队 + 跨应用并发）。 */
  appGateway?: ControlledAppGateway;
  /** 调用方 Agent 标识（用于租约归属与同 Agent 可重入）。 */
  agentId?: string;
  /** Wave B (AI-5)：宿主运行期 `secret://<id>` 解析钩子（仅作用于本次连接的临时副本，绝不回写配置）。 */
  resolveSecretString?: (raw: string) => string;
  onWarning?: (warning: { serverId: string; message: string }) => void;
}

export interface ConnectedMcpTools {
  tools: ToolDefinition[];
  warnings: Array<{ serverId: string; message: string }>;
  dispose: () => Promise<void>;
}

interface RemoteMcpToolSpec {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

const DEFAULT_MCP_TIMEOUT_MS = 15_000;
const MAX_MCP_HTTP_REDIRECTS = 5;

let globalMcpSecretResolver: ((raw: string) => string) | undefined;

/** Wave B (AI-5)：由 Daemon 宿主注入全局 `secret://<id>` 解析器（供所有 MCP 连接/探测热路径使用）。 */
export function setGlobalMcpSecretResolver(
  resolver: ((raw: string) => string) | undefined,
): void {
  globalMcpSecretResolver = resolver;
}

export function getGlobalMcpSecretResolver(): ((raw: string) => string) | undefined {
  return globalMcpSecretResolver;
}

function resolveDescriptorSecrets(
  server: McpServerDescriptor,
  resolveFn?: (raw: string) => string,
): McpServerDescriptor {
  const fn = resolveFn ?? globalMcpSecretResolver;
  if (!fn) return server;
  let nextEnv: Record<string, string> | undefined;
  if (server.env) {
    nextEnv = {};
    for (const [k, v] of Object.entries(server.env)) {
      nextEnv[k] = typeof v === "string" && v.includes("secret://") ? fn(v) : v;
    }
  }
  let nextHeaders: Record<string, string> | undefined;
  if (server.headers) {
    nextHeaders = {};
    for (const [k, v] of Object.entries(server.headers)) {
      nextHeaders[k] = typeof v === "string" && v.includes("secret://") ? fn(v) : v;
    }
  }
  let nextWebSearch = server.webSearch;
  if (server.webSearch && typeof server.webSearch.apiKey === "string" && server.webSearch.apiKey.includes("secret://")) {
    nextWebSearch = {
      ...server.webSearch,
      apiKey: fn(server.webSearch.apiKey),
    };
  }
  if (!nextEnv && !nextHeaders && nextWebSearch === server.webSearch) return server;
  return {
    ...server,
    ...(nextEnv ? { env: nextEnv } : {}),
    ...(nextHeaders ? { headers: nextHeaders } : {}),
    ...(nextWebSearch ? { webSearch: nextWebSearch } : {}),
  };
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || "mcp";
}

const WIN_CMD_META_RE = /([()[\]%!^"`<>&|;, ])/g;

function escapeWinCmdMeta(value: string): string {
  return value.replace(WIN_CMD_META_RE, "^$1");
}

function escapeWinCmdArg(arg: string, doubleEscape: boolean): string {
  let escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  escaped = `"${escaped}"`;
  escaped = escapeWinCmdMeta(escaped);
  if (doubleEscape) escaped = escapeWinCmdMeta(escaped);
  return escaped;
}

/**
 * 为 Windows `.cmd`/`.bat` 包装脚本构造零 Node 24 `DEP0190` 告警的 `spawn()` 参数：
 * 显式经 `ComSpec /d /s /c "<escaped>"` 且 `shell: false` + `windowsVerbatimArguments: true` 执行，
 * 同时兼容含空格/括号路径与含元字符的参数转义。
 */
export function buildWindowsCmdShimSpawn(
  executable: string,
  args: readonly string[],
): { command: string; args: string[]; windowsVerbatimArguments: true } {
  const comspec = process.env.ComSpec || "cmd.exe";
  const cmdLine = [escapeWinCmdMeta(executable), ...args.map((arg) => escapeWinCmdArg(arg, true))].join(" ");
  return {
    command: comspec,
    args: ["/d", "/s", "/c", `"${cmdLine}"`],
    windowsVerbatimArguments: true,
  };
}

function resolveWindowsMcpSpawn(
  command: string,
  args: readonly string[],
): { command: string; args: string[]; windowsVerbatimArguments: boolean } {
  if (process.platform !== "win32") {
    return { command, args: [...args], windowsVerbatimArguments: false };
  }
  const low = command.toLowerCase();
  if (/[\\/]/.test(command)) {
    if (/\.(cmd|bat)$/i.test(low)) return buildWindowsCmdShimSpawn(command, args);
    return { command, args: [...args], windowsVerbatimArguments: false };
  }
  if (/\.(exe|com)$/i.test(low) || low === "node" || low === "python" || low === "python3") {
    return { command, args: [...args], windowsVerbatimArguments: false };
  }
  if (/\.(cmd|bat)$/i.test(low)) {
    return buildWindowsCmdShimSpawn(command, args);
  }
  try {
    const whereRes = spawnSync("where", [command], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 2_000,
    });
    if (whereRes.status === 0 && whereRes.stdout) {
      const candidates = whereRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const exeMatch = candidates.find((p) => /\.(exe|com)$/i.test(p));
      if (exeMatch) return { command: exeMatch, args: [...args], windowsVerbatimArguments: false };
      const cmdMatch = candidates.find((p) => /\.(cmd|bat)$/i.test(p));
      if (cmdMatch) return buildWindowsCmdShimSpawn(cmdMatch, args);
      if (candidates[0]) return { command: candidates[0], args: [...args], windowsVerbatimArguments: false };
    }
    return { command, args: [...args], windowsVerbatimArguments: false };
  } catch {
    return buildWindowsCmdShimSpawn(command, args);
  }
}

async function killChildProcessAsync(child: ChildProcess): Promise<void> {
  await getProcessSupervisor().kill(child, { signal: "SIGTERM", graceMs: 500 });
}

export type McpToolContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface FormattedMcpCallResult {
  content: McpToolContentBlock[];
  text: string;
  isError: boolean;
}

export function formatMcpCallResult(result: unknown): FormattedMcpCallResult {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const rec = result as {
      isError?: boolean;
      content?: Array<{
        type?: string;
        text?: string;
        data?: string;
        mimeType?: string;
        resource?: { uri?: string; text?: string; blob?: string; mimeType?: string };
      }>;
      structuredContent?: unknown;
    };
    const isError = rec.isError === true;
    if (Array.isArray(rec.content) && rec.content.length > 0) {
      const blocks: McpToolContentBlock[] = [];
      const textParts: string[] = [];
      for (const item of rec.content) {
        if (!item || typeof item !== "object") continue;
        if (item.type === "text" && typeof item.text === "string") {
          blocks.push({ type: "text", text: item.text });
          textParts.push(item.text);
        } else if (item.type === "image" && typeof item.data === "string" && item.data.length > 0) {
          const mimeType =
            typeof item.mimeType === "string" && item.mimeType.trim() ? item.mimeType.trim() : "image/png";
          blocks.push({ type: "image", data: item.data, mimeType });
        } else if (item.type === "resource" && item.resource && typeof item.resource === "object") {
          const res = item.resource;
          if (typeof res.text === "string") {
            blocks.push({ type: "text", text: res.text });
            textParts.push(res.text);
          } else if (
            typeof res.blob === "string" &&
            res.blob.length > 0 &&
            typeof res.mimeType === "string" &&
            res.mimeType.startsWith("image/")
          ) {
            blocks.push({ type: "image", data: res.blob, mimeType: res.mimeType });
          } else {
            const summary = JSON.stringify({
              type: "resource",
              uri: res.uri,
              mimeType: res.mimeType,
              hasBlob: Boolean(res.blob),
            });
            blocks.push({ type: "text", text: summary });
            textParts.push(summary);
          }
        } else {
          const rawJson = JSON.stringify(item);
          blocks.push({ type: "text", text: rawJson });
          textParts.push(rawJson);
        }
      }
      if (blocks.length > 0) {
        const hasText = textParts.length > 0;
        const summaryText = hasText
          ? textParts.join("\n")
          : `[MCP returned ${blocks.length} multimodal block(s)]`;
        return { content: blocks, text: summaryText, isError };
      }
    }
    if (rec.structuredContent !== undefined) {
      const text = JSON.stringify(rec.structuredContent, null, 2);
      return { content: [{ type: "text", text }], text, isError };
    }
  }
  if (typeof result === "string") {
    return { content: [{ type: "text", text: result }], text: result, isError: false };
  }
  const text = JSON.stringify(result ?? {}, null, 2);
  return { content: [{ type: "text", text }], text, isError: false };
}

function toToolParameters(inputSchema: Record<string, unknown> | undefined): any {
  if (inputSchema && typeof inputSchema === "object" && !Array.isArray(inputSchema) && inputSchema.type === "object") {
    return inputSchema;
  }
  return Type.Record(Type.String(), Type.Unknown());
}

class StdioMcpClient {
  private readonly child: ChildProcess;
  private nextId = 1;
  private buffer = "";
  private stderr = "";
  private closed = false;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(server: McpServerDescriptor, opts: ConnectMcpToolsOptions) {
    if (!server.command || !server.command.trim()) {
      throw new Error(`MCP 服务器 ${server.id} 缺少 stdio command`);
    }
    const spawnSpec = resolveWindowsMcpSpawn(server.command, server.args ?? []);
    this.child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: opts.cwd,
      shell: false,
      ...(spawnSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      windowsHide: true,
      detached: process.platform !== "win32",
      env: { ...(opts.baseEnv ?? process.env), ...(server.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    getProcessSupervisor().register(this.child, {
      kind: "mcp-stdio",
      label: server.id,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    });

    this.child.stderr?.on("data", (chunk: Buffer) => {
      if (this.stderr.length < 4096) this.stderr += chunk.toString("utf8");
    });

    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        let msg: JsonRpcResponse;
        try {
          msg = JSON.parse(trimmed) as JsonRpcResponse;
        } catch {
          continue;
        }
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (!entry) continue;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || `MCP RPC error (${msg.error.code ?? "unknown"})`));
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });

    this.child.on("error", (err) => {
      this.failAll(new Error(`MCP stdio 启动失败：${err.message}`));
    });
    this.child.on("exit", (code) => {
      this.closed = true;
      const tailErr = this.stderr.trim() ? `：${this.stderr.trim().slice(0, 240)}` : "";
      this.failAll(new Error(`MCP stdio 进程已退出（code=${code ?? "null"}）${tailErr}`));
    });
  }

  private failAll(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error("MCP stdio 连接已关闭"));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("Operation aborted"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(new Error("Operation aborted"));
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        const tailErr = this.stderr.trim() ? `：${this.stderr.trim().slice(0, 240)}` : "";
        reject(new Error(`MCP stdio 请求 ${method} 超时（${timeoutMs}ms）${tailErr}`));
      }, timeoutMs);
      timer.unref?.();

      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(val);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
        timer,
      });

      try {
        this.child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.child.stdin?.write(
        JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }) + "\n",
      );
    } catch {
      /* 忽略通知写失败 */
    }
  }

  async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error("MCP stdio 客户端已释放"));
    try {
      this.child.stdin?.end();
    } catch {
      /* ignore */
    }
    await killChildProcessAsync(this.child);
  }
}

export interface ProbedMcpToolInfo {
  name: string;
  description?: string;
}

interface HttpMcpResponse {
  result: unknown;
  sessionId?: string;
}

function parseMcpHttpPayload(rawText: string, contentType: string | null): JsonRpcResponse {
  const trimmed = rawText.trim();
  if (!trimmed) return {};
  const isSse =
    (contentType !== null && contentType.toLowerCase().includes("text/event-stream")) ||
    /^(?:event|data|id|retry)\s*:/m.test(trimmed);
  if (!isSse) {
    return JSON.parse(trimmed) as JsonRpcResponse;
  }
  // 标准 SSE 解析：按事件帧拆开，拼合每帧中的连续 data: 行，取最后一条合法 JSON-RPC 消息。
  const frames = trimmed.split(/\r?\n\r?\n/);
  let lastParsed: JsonRpcResponse | undefined;
  for (const frame of frames) {
    const dataLines: string[] = [];
    for (const rawLine of frame.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const joined = dataLines.join("\n").trim();
    if (!joined.startsWith("{")) continue;
    try {
      lastParsed = JSON.parse(joined) as JsonRpcResponse;
    } catch {
      /* 忽略非 JSON 事件帧 */
    }
  }
  if (lastParsed) return lastParsed;
  // 兜底：若没有空行分隔，扫描所有 data: 行的最后一条 JSON
  const fallbackLines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter((line) => line.startsWith("{"));
  const last = fallbackLines.at(-1);
  if (last) return JSON.parse(last) as JsonRpcResponse;
  throw new Error(`MCP SSE 响应中未找到有效 JSON-RPC 数据：${trimmed.slice(0, 120)}`);
}

async function sendHttpMcpRequest(
  server: McpServerDescriptor,
  body: Record<string, unknown>,
  timeoutMs: number,
  opts: {
    signal?: AbortSignal;
    assertSafeUrl?: (rawUrl: string) => Promise<URL>;
    sessionId?: string;
    isNotification?: boolean;
  } = {},
): Promise<HttpMcpResponse> {
  const rawUrl = server.url?.trim() ?? "";
  if (!/^https?:\/\//i.test(rawUrl)) {
    throw new Error(`MCP HTTP 服务器 ${server.id} 需要有效的 http:// 或 https:// URL`);
  }
  let currentUrl = opts.assertSafeUrl ? await opts.assertSafeUrl(rawUrl) : new URL(rawUrl);
  const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
  if (opts.signal) signals.push(opts.signal);
  const combinedSignal = AbortSignal.any(signals);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(server.headers ?? {}),
    ...(opts.sessionId ? { "mcp-session-id": opts.sessionId } : {}),
  };
  let currentMethod = "POST";
  let currentBody: string | undefined = JSON.stringify(body);

  let resp: Response | undefined;
  for (let hop = 0; hop <= MAX_MCP_HTTP_REDIRECTS; hop += 1) {
    resp = await fetch(currentUrl.toString(), {
      method: currentMethod,
      headers,
      ...(currentBody && currentMethod !== "GET" && currentMethod !== "HEAD" ? { body: currentBody } : {}),
      redirect: "manual",
      signal: combinedSignal,
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get("location");
      if (!loc) break;
      if (hop === MAX_MCP_HTTP_REDIRECTS) {
        throw new Error(`MCP HTTP 重定向次数超过上限（${MAX_MCP_HTTP_REDIRECTS}）`);
      }
      const nextRaw = new URL(loc, currentUrl).toString();
      const nextUrl = opts.assertSafeUrl ? await opts.assertSafeUrl(nextRaw) : new URL(nextRaw);
      if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
        throw new Error(`MCP HTTP 重定向到不支持的协议：${nextUrl.protocol}`);
      }
      if (nextUrl.origin !== currentUrl.origin) {
        for (const key of Object.keys(headers)) {
          const low = key.toLowerCase();
          if (low === "authorization" || low === "cookie" || low === "proxy-authorization") {
            delete headers[key];
          }
        }
      }
      currentUrl = nextUrl;
      if (resp.status === 303) {
        currentMethod = "GET";
        currentBody = undefined;
      }
      continue;
    }
    break;
  }

  const finalResp = resp!;
  const nextSessionId = finalResp.headers.get("mcp-session-id") ?? opts.sessionId;
  if (!finalResp.ok) {
    throw new Error(`MCP HTTP ${finalResp.status} ${finalResp.statusText}`);
  }
  if (opts.isNotification || finalResp.status === 202 || finalResp.status === 204) {
    return { result: undefined, ...(nextSessionId ? { sessionId: nextSessionId } : {}) };
  }
  const rawText = await finalResp.text();
  if (!rawText.trim()) {
    return { result: undefined, ...(nextSessionId ? { sessionId: nextSessionId } : {}) };
  }
  const parsed = parseMcpHttpPayload(rawText, finalResp.headers.get("content-type"));
  if (parsed.error) {
    throw new Error(parsed.error.message || `MCP HTTP RPC error (${parsed.error.code ?? "unknown"})`);
  }
  return { result: parsed.result, ...(nextSessionId ? { sessionId: nextSessionId } : {}) };
}

/**
 * 兼容标准 Streamable HTTP（initialize + mcp-session-id + notifications/initialized）
 * 与传统无状态 HTTP MCP 端点（忽略或不支持 initialize 时平滑回退）。
 */
class HttpMcpSession {
  private readonly server: McpServerDescriptor;
  private readonly timeoutMs: number;
  private readonly assertSafeUrl?: (rawUrl: string) => Promise<URL>;
  private sessionId?: string;
  private nextId = 1;

  constructor(
    server: McpServerDescriptor,
    timeoutMs: number,
    assertSafeUrl?: (rawUrl: string) => Promise<URL>,
  ) {
    this.server = server;
    this.timeoutMs = timeoutMs;
    this.assertSafeUrl = assertSafeUrl;
  }

  async initialize(signal?: AbortSignal): Promise<void> {
    try {
      const res = await sendHttpMcpRequest(
        this.server,
        {
          jsonrpc: "2.0",
          id: this.nextId++,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "calcite", version: "2.0" },
          },
        },
        this.timeoutMs,
        {
          ...(signal ? { signal } : {}),
          ...(this.assertSafeUrl ? { assertSafeUrl: this.assertSafeUrl } : {}),
        },
      );
      if (res.sessionId) this.sessionId = res.sessionId;
      // 标准 Streamable HTTP 握手后发 notifications/initialized（无状态服务忽略 202/204/405/错误）
      await sendHttpMcpRequest(
        this.server,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        Math.min(this.timeoutMs, 3_000),
        {
          ...(signal ? { signal } : {}),
          ...(this.assertSafeUrl ? { assertSafeUrl: this.assertSafeUrl } : {}),
          ...(this.sessionId ? { sessionId: this.sessionId } : {}),
          isNotification: true,
        },
      ).catch(() => undefined);
    } catch (err) {
      // 网络 / URL 安全 / 超时 / 中止错误直接向外抛；仅对不支持 initialize 的无状态旧端点平滑回退
      const msg = err instanceof Error ? err.message : String(err);
      if (
        /method not found|-32601|not implemented|unsupported/i.test(msg)
      ) {
        return;
      }
      throw err;
    }
  }

  async request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const res = await sendHttpMcpRequest(
      this.server,
      {
        jsonrpc: "2.0",
        id: this.nextId++,
        method,
        params,
      },
      this.timeoutMs,
      {
        ...(signal ? { signal } : {}),
        ...(this.assertSafeUrl ? { assertSafeUrl: this.assertSafeUrl } : {}),
        ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      },
    );
    if (res.sessionId) this.sessionId = res.sessionId;
    return res.result;
  }
}

function wrapRemoteTools(
  server: McpServerDescriptor,
  remoteTools: readonly RemoteMcpToolSpec[],
  invoke: (toolName: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>,
  opts?: Pick<ConnectMcpToolsOptions, "globalToolOverrides" | "nodeToolOverrides" | "appGateway" | "agentId">,
): ToolDefinition[] {
  const serverSeg = sanitizeSegment(server.id);
  const isCuaDriver = /^cua[-_]?driver$/i.test(server.id);
  const effectiveAgentId = opts?.agentId?.trim() || "agent-default";
  return remoteTools.map((tool) => {
    const toolSeg = sanitizeSegment(tool.name);
    const fullName = `mcp__${serverSeg}__${toolSeg}`;
    const nodeOverride = opts?.nodeToolOverrides?.[fullName]?.trim();
    const serverOverride = server.toolOverrides?.[tool.name]?.aiPrompt?.trim();
    const globalOverride = opts?.globalToolOverrides?.[fullName]?.aiPrompt?.trim();
    const defaultDescription = tool.description
      ? `[MCP:${server.name}] ${tool.description}`
      : `[MCP:${server.name}] 调用远端工具 ${tool.name}`;
    const effectiveDescription = nodeOverride || serverOverride || globalOverride || defaultDescription;
    return defineTool({
      name: fullName,
      label: `${server.name}: ${tool.name}`,
      description: effectiveDescription,
      parameters: toToolParameters(tool.inputSchema),
      async execute(_toolCallId, params, signal) {
        const args =
          params && typeof params === "object" && !Array.isArray(params)
            ? (params as Record<string, unknown>)
            : {};
        const raw =
          isCuaDriver && opts?.appGateway
            ? await opts.appGateway.runCuaTool({
                agentId: effectiveAgentId,
                toolName: tool.name,
                args,
                signal,
                invoke: () => invoke(tool.name, args, signal),
              })
            : await invoke(tool.name, args, signal);
        const formatted = formatMcpCallResult(raw);
        if (formatted.isError) {
          throw new Error(formatted.text || `MCP 工具 ${fullName} 执行失败`);
        }
        return {
          content: formatted.content,
          details: { mcpServerId: server.id, mcpToolName: tool.name },
        };
      },
    });
  });
}

function extractRemoteToolList(result: unknown): RemoteMcpToolSpec[] {
  if (!result || typeof result !== "object") return [];
  const list = (result as { tools?: unknown }).tools;
  if (!Array.isArray(list)) return [];
  const out: RemoteMcpToolSpec[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.name !== "string" || !rec.name.trim()) continue;
    out.push({
      name: rec.name,
      ...(typeof rec.description === "string" ? { description: rec.description } : {}),
      ...(rec.inputSchema && typeof rec.inputSchema === "object" && !Array.isArray(rec.inputSchema)
        ? { inputSchema: rec.inputSchema as Record<string, unknown> }
        : {}),
    });
  }
  return out;
}

/**
 * 连接指定 MCP 服务器列表并发现可调用工具。
 * 单个可选服务器连接失败不会崩溃整个节点，错误会记入 `warnings` 并回调 `onWarning`。
 */
export async function connectMcpTools(
  servers: readonly McpServerDescriptor[],
  opts: ConnectMcpToolsOptions = {},
): Promise<ConnectedMcpTools> {
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_MCP_TIMEOUT_MS;
  const tools: ToolDefinition[] = [];
  const warnings: Array<{ serverId: string; message: string }> = [];
  const disposers: Array<() => Promise<void>> = [];

  for (const rawServer of servers) {
    if (rawServer.enabled === false) continue;
    if (opts.signal?.aborted) break;

    let server: McpServerDescriptor;
    try {
      server = resolveDescriptorSecrets(rawServer, opts.resolveSecretString);
    } catch (err) {
      const warning = {
        serverId: rawServer.id,
        message: err instanceof Error ? err.message : String(err),
      };
      warnings.push(warning);
      opts.onWarning?.(warning);
      continue;
    }

    if (server.transport === "stdio") {
      let client: StdioMcpClient | null = null;
      try {
        client = new StdioMcpClient(server, opts);
        await client.request(
          "initialize",
          {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "calcite", version: "2.0" },
          },
          timeoutMs,
          opts.signal,
        );
        client.notify("notifications/initialized");
        const listResult = await client.request("tools/list", {}, timeoutMs, opts.signal);
        const remoteTools = extractRemoteToolList(listResult);
        const boundClient = client;
        disposers.push(() => boundClient.dispose());
        const callTimeoutMs = Math.max(timeoutMs, 45_000);
        tools.push(
          ...wrapRemoteTools(
            server,
            remoteTools,
            (toolName, args, signal) =>
              boundClient.request("tools/call", { name: toolName, arguments: args }, callTimeoutMs, signal),
            opts,
          ),
        );
      } catch (err) {
        if (client) {
          await client.dispose().catch(() => undefined);
        }
        const warning = {
          serverId: server.id,
          message: err instanceof Error ? err.message : String(err),
        };
        warnings.push(warning);
        opts.onWarning?.(warning);
      }
    } else if (server.transport === "http" || server.transport === "sse") {
      try {
        const httpSession = new HttpMcpSession(server, timeoutMs, opts.assertSafeUrl);
        await httpSession.initialize(opts.signal);
        const listResult = await httpSession.request("tools/list", {}, opts.signal);
        const remoteTools = extractRemoteToolList(listResult);
        tools.push(
          ...wrapRemoteTools(
            server,
            remoteTools,
            (toolName, args, signal) =>
              httpSession.request("tools/call", { name: toolName, arguments: args }, signal),
            opts,
          ),
        );
      } catch (err) {
        const warning = {
          serverId: server.id,
          message: err instanceof Error ? err.message : String(err),
        };
        warnings.push(warning);
        opts.onWarning?.(warning);
      }
    } else if (server.transport === "builtin") {
      if (server.builtinKind === "web_search") {
        const wsConfig = server.webSearch;
        tools.push(
          ...wrapRemoteTools(
            server,
            BUILTIN_WEB_SEARCH_TOOL_SPECS,
            (toolName, args, signal) => {
              if (toolName !== "web_search") {
                throw new Error(`未知的内置 Web Search 工具：${toolName}`);
              }
              return executeBuiltinWebSearch(wsConfig, args, { timeoutMs, signal });
            },
            opts,
          ),
        );
      } else {
        const warning = {
          serverId: server.id,
          message: `不支持的内置 MCP 类型：${String(server.builtinKind ?? "(empty)")}`,
        };
        warnings.push(warning);
        opts.onWarning?.(warning);
      }
    } else {
      const warning = {
        serverId: server.id,
        message: `不支持的 MCP 传输协议：${String(server.transport)}`,
      };
      warnings.push(warning);
      opts.onWarning?.(warning);
    }
  }

  let disposed = false;
  return {
    tools,
    warnings,
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      await Promise.allSettled(disposers.map((fn) => fn()));
    },
  };
}

/**
 * 与运行期 `connectMcpTools` 共享完全同一套 STDIO / Streamable HTTP/SSE 握手与子进程清理逻辑，
 * 消除 `tools.test_mcp` 与真实执行之间的双轨分裂。
 */
export async function probeMcpServerTools(
  rawServer: McpServerDescriptor,
  opts: { timeoutMs?: number; signal?: AbortSignal; cwd?: string; resolveSecretString?: (raw: string) => string } = {},
): Promise<ProbedMcpToolInfo[]> {
  const server = resolveDescriptorSecrets(rawServer, opts.resolveSecretString);
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_MCP_TIMEOUT_MS;
  if (server.transport === "stdio") {
    const client = new StdioMcpClient(server, opts);
    try {
      await client.request(
        "initialize",
        {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "calcite-workbench", version: "2.0.0" },
        },
        timeoutMs,
        opts.signal,
      );
      client.notify("notifications/initialized");
      const listResult = await client.request("tools/list", {}, timeoutMs, opts.signal);
      return extractRemoteToolList(listResult).map((t) => ({
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
      }));
    } finally {
      await client.dispose().catch(() => undefined);
    }
  }
  if (server.transport === "http" || server.transport === "sse") {
    const httpSession = new HttpMcpSession(server, timeoutMs);
    await httpSession.initialize(opts.signal);
    const listResult = await httpSession.request("tools/list", {}, opts.signal);
    return extractRemoteToolList(listResult).map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
    }));
  }
  if (server.transport === "builtin") {
    if (server.builtinKind === "web_search") {
      return probeBuiltinWebSearchMcp(server.webSearch, { timeoutMs, signal: opts.signal });
    }
    throw new Error(`不支持的内置 MCP 类型：${String(server.builtinKind ?? "(empty)")}`);
  }
  throw new Error(`不支持的 MCP 传输协议：${String(server.transport)}`);
}
