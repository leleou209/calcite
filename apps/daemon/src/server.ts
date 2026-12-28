/**
 * CalciteDaemonServer —— 本地守护进程（HTTP JSON-RPC + SSE + 鉴权 + 优雅停机）。
 *
 * 安全边界（specs/04 §3.3）：
 * - 默认仅绑定 127.0.0.1，支持 port:0 随机空闲端口；
 * - 32 字节随机 token 落盘 `.calcite/daemon.lock`（0600），退出清理；
 * - /rpc 与 /events/stream 校验 Bearer token（SSE 可用一次性 ticket）+ Origin 白名单；
 * - /rpc 按 error.httpStatus 精确返回 409/422/402/404/500；
 * - close()：暂停活跃运行（带超时护栏）→ 关闭全部 SSE → 关闭 HTTP → 删除 lock。
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { RuntimeEvent } from "@calcite/contract";
import type { RpcRouterV2 } from "@calcite/rpc";
import { DaemonEventHub } from "./event-hub.ts";
import type { MountRegistry } from "./mount-registry.ts";
import { disposeDaemonHttpExtensions, tryHandleDaemonHttpExtension } from "./modules/http-extension-router.ts";
import { createSseBackpressureWriter } from "./server-sse-backpressure.ts";
import {
  decodePathSegments,
  handleAssetRawRequest,
  handleMountPreviewDraftRequest,
  handleMountPreviewRequest,
  handleMountRawRequest,
  handleMountWriteRequest,
  isAllowedLocalOrigin,
  readRawBuffer,
  readTextBody,
  resolveDaemonBuildStamp,
  serveStaticAsset,
  type FileServingContext,
  type PreviewDraftEntry,
} from "./server-file-serving.ts";

export interface DaemonServerOptions {
  workspace: string;
  router: RpcRouterV2;
  /** 默认 127.0.0.1（仅本地）。 */
  host?: string;
  /** 默认 0（随机空闲端口）。 */
  port?: number;
  /** 测试可注入；缺省生成 32 字节随机 token。 */
  token?: string;
  hub?: DaemonEventHub;
  /** SSE 心跳间隔，默认 15000ms。 */
  heartbeatMs?: number;
  version?: string;
  /** 磁盘事件回放（runId, afterSeq) -> 历史事件；内部应使用 toleratePartialTail。 */
  eventsAfter?: (runId: string, afterSeq: number) => RuntimeEvent[];
  /** 终端 PTY 重放快照（重连/切页秒恢复）。 */
  terminalReplay?: (sessionId: string) => { rawBuffer: string; rawSeq: number } | null;
  /** 活跃运行 ID 列表（优雅停机用）。 */
  activeRunIds?: () => string[];
  /** 停机前暂停回调（带超时护栏）。 */
  onPauseRun?: (runId: string) => Promise<void> | void;
  /** SSE ticket 有效期，默认 30000ms。 */
  sseTicketTtlMs?: number;
  /** W4-1：同源静态托管目录（存在则启用）。 */
  uiDistDir?: string;
  /** 一次性引导码 TTL，默认 15 分钟（单次消费即焚，兼顾本地打开浏览器的自然操作窗口）。 */
  bootstrapNonceTtlMs?: number;
  /** W7-2：当前活跃工作区的挂载注册表（热切换动态）。 */
  getMountRegistry?: () => MountRegistry | undefined;
  /** W7-2：当前活跃工作区目录（资产端点用，热切换动态）。 */
  getWorkspaceDir?: () => string;
  /** 助手侧子智能体与上下文管理扩展端口（动态跟随活跃工作区）。 */
  getAssistantService?: () => import("@calcite/copilot").AssistantService | undefined;
  getSubagentStore?: () => import("@calcite/copilot").AssistantAgentStore | undefined;
  getSubagentRuntime?: () => import("@calcite/copilot").AssistantSubagentRuntime | undefined;
  /** 在线更新与版本管理服务（供 `/api/updates/*` 使用）。 */
  getAppUpdater?: () => import("./modules/updates/app-updater-service.ts").AppUpdaterService | undefined;
  /** W7-2：媒体 ticket TTL，默认 5 分钟（本机只读媒体浏览）。 */
  mediaTicketTtlMs?: number;
  /** W23-5：是否放行 Origin: null / file://（仅桌面壳或显式开启时为 true，Web/HTTP 托管模式默认 false）。 */
  allowFileOrigin?: boolean;
  /** W23-6 / W20-9：构建戳（优先取显式传入，其次解析 process.env.CALCITE_BUILD_STAMP，否则 { mode: "source" }）。 */
  buildStamp?: Record<string, unknown>;
  /** W28：本地 HTTP Webhook 触发器入口回调（独立按触发器密钥/HMAC 鉴权；支持 async_202 / sync_json / sse_stream）。 */
  onWebhook?: (
    triggerId: string,
    req: {
      method: string;
      headers: Record<string, string | string[] | undefined>;
      query: Record<string, string>;
      rawBody: Buffer;
      signal?: AbortSignal;
      sse?: {
        writeHeader: () => void;
        writeEvent: (event: string, data: unknown, id?: string | number) => void;
        writePing: () => void;
        end: () => void;
      };
    },
  ) => Promise<{ statusCode: number; body: Record<string, unknown>; streamed?: boolean }>;
}

interface SseClient {
  res: ServerResponse;
  heartbeat: NodeJS.Timeout;
}

interface SseTicket {
  kind: "run" | "graph" | "assistant" | "terminal";
  id: string;
  expiresAt: number;
}

const isAllowedOrigin = isAllowedLocalOrigin;
const resolveBuildStamp = resolveDaemonBuildStamp;
const readBody = readTextBody;

export class CalciteDaemonServer {
  private readonly workspace: string;
  private readonly host: string;
  private port: number;
  private readonly token: string;
  private readonly router: RpcRouterV2;
  private readonly hub: DaemonEventHub;
  private readonly heartbeatMs: number;
  private readonly version: string;
  private readonly eventsAfter: (runId: string, afterSeq: number) => RuntimeEvent[];
  private readonly terminalReplay?: (sessionId: string) => { rawBuffer: string; rawSeq: number } | null;
  private readonly activeRunIds: () => string[];
  private readonly onPauseRun: ((runId: string) => Promise<void> | void) | undefined;
  private readonly sseTicketTtlMs: number;
  private readonly uiDistDir?: string;
  private readonly bootstrapNonceTtlMs: number;
  private readonly bootstrapNonces = new Map<string, number>();
  private readonly getMountRegistry?: () => MountRegistry | undefined;
  private readonly getWorkspaceDir?: () => string;
  private readonly getAssistantService?: DaemonServerOptions["getAssistantService"];
  private readonly getSubagentStore?: DaemonServerOptions["getSubagentStore"];
  private readonly getSubagentRuntime?: DaemonServerOptions["getSubagentRuntime"];
  private readonly getAppUpdater?: DaemonServerOptions["getAppUpdater"];
  private readonly mediaTicketTtlMs: number;
  private readonly allowFileOrigin: boolean;
  private readonly buildStamp: Record<string, unknown>;
  private readonly onWebhook?: DaemonServerOptions["onWebhook"];
  /** W7-2：媒体短期 ticket（可重复使用，5 分钟有效；供 <img>/<video> 与 HTML 沙箱预览零泄露主 Token）。 */
  private readonly mediaTickets = new Map<string, number>();
  /** 编辑器未保存 HTML 实时预览临时草稿（内存 LRU，不写盘，5 分钟自动过期）。 */
  private readonly previewDrafts = new Map<string, PreviewDraftEntry>();

  private server: Server;
  private readonly clients = new Set<SseClient>();
  private readonly webhookSseCleanups = new Set<() => void>();
  private readonly tickets = new Map<string, SseTicket>();
  private ticketTimer: NodeJS.Timeout | undefined;
  private readonly lockFile: string;
  private started = false;
  private closed = false;

  constructor(opts: DaemonServerOptions) {
    if (typeof opts.workspace !== "string" || opts.workspace.length === 0) {
      throw new Error("CalciteDaemonServer 需要非空 workspace");
    }
    this.workspace = opts.workspace;
    this.host = opts.host ?? "127.0.0.1";
    this.port = opts.port ?? 0;
    this.token = opts.token ?? randomBytes(32).toString("hex");
    this.router = opts.router;
    this.hub = opts.hub ?? new DaemonEventHub();
    this.heartbeatMs = opts.heartbeatMs ?? 15000;
    this.version = opts.version ?? "0.0.0";
    this.eventsAfter = opts.eventsAfter ?? (() => []);
    this.terminalReplay = opts.terminalReplay;
    this.activeRunIds = opts.activeRunIds ?? (() => []);
    this.onPauseRun = opts.onPauseRun;
    this.sseTicketTtlMs = opts.sseTicketTtlMs ?? 30000;
    this.uiDistDir = opts.uiDistDir !== undefined && existsSync(opts.uiDistDir) ? resolve(opts.uiDistDir) : undefined;
    this.bootstrapNonceTtlMs = opts.bootstrapNonceTtlMs ?? 15 * 60_000;
    this.getMountRegistry = opts.getMountRegistry;
    this.getWorkspaceDir = opts.getWorkspaceDir;
    this.getAssistantService = opts.getAssistantService;
    this.getSubagentStore = opts.getSubagentStore;
    this.getSubagentRuntime = opts.getSubagentRuntime;
    this.getAppUpdater = opts.getAppUpdater;
    this.mediaTicketTtlMs = opts.mediaTicketTtlMs ?? 5 * 60_000;
    this.allowFileOrigin = opts.allowFileOrigin ?? Boolean(process.env.CALCITE_DESKTOP_BUILD);
    this.buildStamp = resolveBuildStamp(opts.buildStamp);
    this.onWebhook = opts.onWebhook;
    this.lockFile = join(this.workspace, ".calcite", "daemon.lock");
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => {
        try {
          if (!res.headersSent) {
            this.sendJson(res, 500, { error: "internal_error" });
          } else if (!res.destroyed) {
            res.destroy();
          }
        } catch (sendErr) {
          try {
            if (!res.destroyed) res.destroy();
          } catch (destroyErr) {
            console.debug("[daemon-server] destroy response on error fallback failed:", sendErr, destroyErr);
          }
        }
      });
    });
  }

  /** 启动监听并写 daemon.lock。 */
  async start(): Promise<{ host: string; port: number; token: string }> {
    if (this.started) throw new Error("守护进程已启动");
    return new Promise((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      this.server.once("error", onError);
      this.server.listen(this.port, this.host, () => {
        this.server.off("error", onError);
        const addr = this.server.address();
        if (addr === null || typeof addr === "string") {
          reject(new Error("无法获取监听地址"));
          return;
        }
        this.port = addr.port;
        this.writeLockFile();
        this.started = true;
        // 定期清理过期未使用的 SSE ticket，防内存增长。
        this.ticketTimer = setInterval(() => this.pruneTickets(), 30_000);
        this.ticketTimer.unref?.();
        resolve({ host: this.host, port: addr.port, token: this.token });
      });
    });
  }

  get address(): { host: string; port: number; token: string } {
    return { host: this.host, port: this.port, token: this.token };
  }

  /** 优雅停机。 */
  async close(reason = "shutdown"): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.ticketTimer !== undefined) {
      clearInterval(this.ticketTimer);
      this.ticketTimer = undefined;
    }

    // 1. 暂停活跃运行（5s 超时护栏）。
    for (const runId of this.activeRunIds()) {
      if (!this.onPauseRun) break;
      await Promise.race([
        Promise.resolve(this.onPauseRun(runId)),
        new Promise<void>((resolve) => setTimeout(resolve, 5000)),
      ]);
    }

    // 2. 关闭全部 SSE 连接（含活跃 Webhook SSE 响应）。
    for (const client of this.clients) {
      clearInterval(client.heartbeat);
      try {
        client.res.end();
      } catch (err) {
        console.debug("[daemon-server] close SSE response skipped:", err);
      }
    }
    this.clients.clear();
    for (const closeWebhookSse of [...this.webhookSseCleanups]) {
      try {
        closeWebhookSse();
      } catch (err) {
        console.debug("[daemon-server] close webhook SSE skipped:", err);
      }
    }
    this.webhookSseCleanups.clear();

    // 3. 关闭 HTTP server 与扩展后台资源（LSP 语义服务等）。
    disposeDaemonHttpExtensions();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      setTimeout(resolve, 1000).unref();
    });

    // 4. 删除 daemon.lock。
    try {
      rmSync(this.lockFile, { force: true });
    } catch (err) {
      console.debug("[daemon-server] remove daemon.lock failed:", err);
    }
    void reason;
  }

  // ── 内部 ──
  private writeLockFile(): void {
    mkdirSync(join(this.workspace, ".calcite"), { recursive: true });
    const payload = {
      pid: process.pid,
      host: this.host,
      port: this.port,
      token: this.token,
      startedAt: Date.now(),
    };
    writeFileSync(this.lockFile, JSON.stringify(payload, null, 2), { mode: 0o600 });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 统一 CORS 注入：白名单 origin 严格回显（绝不用 *）。
    this.applyCorsHeaders(res, req);
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    } catch {
      this.sendJson(res, 400, { error: "invalid_url" });
      return;
    }
    const path = url.pathname;

    // CORS 预检：所有路径统一 204；非法 Origin 403。HTML 沙箱预览端点额外放行不透明 null Origin。
    if (req.method === "OPTIONS") {
      const origin = req.headers.origin;
      const isMountPreview = /^\/api\/mounts\/[^/]+\/preview\//.test(path);
      if (isMountPreview && (origin === undefined || origin === "null" || isAllowedOrigin(origin, this.allowFileOrigin))) {
        res.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, HEAD, OPTIONS",
          "access-control-allow-headers": "Content-Type, Range",
        });
        res.end();
        return;
      }
      if (origin !== undefined && !isAllowedOrigin(origin, this.allowFileOrigin)) {
        res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "forbidden_origin" }));
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET" && path === "/health") {
      this.sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        version: this.version,
        buildStamp: this.buildStamp,
      });
      return;
    }
    if (req.method === "POST" && path === "/auth/bootstrap") {
      await this.handleBootstrap(req, res);
      return;
    }
    if (req.method === "POST" && path === "/rpc") {
      await this.handleRpc(req, res);
      return;
    }
    if (req.method === "POST" && (path === "/sse-ticket" || path === "/events/ticket")) {
      await this.handleTicket(req, res);
      return;
    }
    if (req.method === "GET" && path === "/events/stream") {
      this.handleStream(req, res, url);
      return;
    }
    // W7-2：媒体 ticket（Bearer 鉴权签发本机只读 ticket；`?scope=preview` 为 HTML 预览签发 30 分钟票据）。
    if (req.method === "POST" && path === "/api/media/ticket") {
      await this.handleMediaTicket(req, res, url);
      return;
    }
    // 编辑器 HTML 沙箱预览（只读路径内联票据 + 未保存草稿缓存）。
    if ((req.method === "GET" || req.method === "HEAD") && /^\/api\/mounts\/[^/]+\/preview\//.test(path)) {
      await this.handleMountPreview(req, res, url);
      return;
    }
    if (req.method === "POST" && /^\/api\/mounts\/[^/]+\/preview-draft$/.test(path)) {
      await this.handleMountPreviewDraft(req, res, url);
      return;
    }
    // W7-2 / W10-2：挂载原始文件读写（GET 流式 Range 206；PUT 新建/保存文本或二进制图片）。
    if (req.method === "GET" && path.startsWith("/api/mounts/")) {
      await this.handleMountRaw(req, res, url);
      return;
    }
    if (req.method === "PUT" && path.startsWith("/api/mounts/")) {
      await this.handleMountWrite(req, res, url);
      return;
    }
    // W7-2：图谱素材资产流（支持 Range 206）。
    if (req.method === "GET" && path.startsWith("/api/assets/")) {
      await this.handleAssetRaw(req, res, url);
      return;
    }
    // W28：本地 HTTP Webhook 触发器入口（独立密钥/HMAC 校验，支持 POST / PUT）。
    if ((req.method === "POST" || req.method === "PUT") && path.startsWith("/api/webhooks/")) {
      await this.handleWebhook(req, res, url);
      return;
    }
    // Kernel v2 扩展端点（/api/apps*、/api/mcp/import-config、/api/plugins*、/api/workspace/*、/api/ide/*、/api/lsp/*）。
    if (
      await tryHandleDaemonHttpExtension(req, res, url, {
        checkOrigin: () => this.checkOrigin(req),
        checkBearer: () => this.checkBearer(req),
        sendJson: (status, body) => this.sendJson(res, status, body),
        getWorkspaceDir: () => this.getWorkspaceDir?.() ?? this.workspace,
        dispatchRpc: (method, params) => this.router.dispatch({ id: "plugin-http", method, params }),
        ...(this.getAssistantService ? { getAssistantService: this.getAssistantService } : {}),
        ...(this.getSubagentStore ? { getSubagentStore: this.getSubagentStore } : {}),
        ...(this.getSubagentRuntime ? { getSubagentRuntime: this.getSubagentRuntime } : {}),
        ...(this.getAppUpdater ? { getAppUpdater: this.getAppUpdater } : {}),
      })
    ) {
      return;
    }
    // API 路由优先；其后才考虑静态托管。
    if (this.uiDistDir !== undefined && req.method === "GET") {
      await this.serveStatic(req, res, path);
      return;
    }
    this.sendJson(res, 404, { error: "not_found", path });
  }

  /** W4-1：签发一次性引导码（32 字节 hex，默认 60s 有效，消费即删）。 */
  issueBootstrapNonce(): string {
    const nonce = randomBytes(32).toString("hex");
    this.bootstrapNonces.set(nonce, Date.now() + this.bootstrapNonceTtlMs);
    return nonce;
  }

  private pruneBootstrapNonces(): void {
    const now = Date.now();
    for (const [nonce, exp] of this.bootstrapNonces) {
      if (exp <= now) this.bootstrapNonces.delete(nonce);
    }
  }

  /** 一次性引导码换 Token；无效/过期/复用一律 401。 */
  private async handleBootstrap(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.checkOrigin(req)) return this.sendJson(res, 403, { error: "forbidden_origin" });
    let parsed: unknown;
    try {
      const body = await readBody(req);
      if (!body.ok) return this.sendJson(res, body.reason === "too_large" ? 413 : 400, { error: body.reason === "too_large" ? "payload_too_large" : "body_error" });
      parsed = JSON.parse(body.text);
    } catch { return this.sendJson(res, 400, { error: "bad_json" }); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return this.sendJson(res, 400, { error: "bad_json" });
    const payload = parsed as { nonce?: string };
    const nonce = payload.nonce;
    if (typeof nonce !== "string") return this.sendJson(res, 401, { error: "invalid_bootstrap_nonce" });
    this.pruneBootstrapNonces();
    if (this.bootstrapNonces.get(nonce) === undefined) return this.sendJson(res, 401, { error: "invalid_bootstrap_nonce" });
    this.bootstrapNonces.delete(nonce); // 仅消费一次
    this.sendJson(res, 200, { token: this.token, baseUrl: `http://${this.host}:${this.port}` });
  }

  private buildStaticSecurityHeaders(ext: string): Record<string, string> {
    const securityHeaders: Record<string, string> = {
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
    };
    if (ext === ".html") {
      securityHeaders["x-frame-options"] = "DENY";
      securityHeaders["permissions-policy"] = "unload=(self)";
      securityHeaders["content-security-policy"] = [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: http: https:",
        "media-src 'self' data: blob: http: https:",
        "font-src 'self' data:",
        "connect-src 'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:* https:",
        "worker-src 'self' blob:",
        "frame-src 'self' blob: data: http: https:",
        "object-src 'none'",
        "base-uri 'self'",
        "frame-ancestors 'none'",
      ].join("; ");
    }
    return securityHeaders;
  }

  /** 同源静态托管：委托 `server-file-serving.ts` 执行逐段解码、realpath 防逃逸与流式发送。 */
  private async serveStatic(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    await serveStaticAsset({
      req,
      res,
      path,
      uiDistDir: this.uiDistDir as string,
      buildSecurityHeaders: (ext) => this.buildStaticSecurityHeaders(ext),
      sendJson: (r, status, body) => this.sendJson(r, status, body),
    });
  }

  private checkBearer(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
    const provided = Buffer.from(header.slice("Bearer ".length));
    const expected = Buffer.from(this.token);
    if (provided.length !== expected.length) return false;
    return timingSafeEqual(provided, expected);
  }

  private checkOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    return isAllowedOrigin(origin, this.allowFileOrigin);
  }

  /** 清理已过期的未使用 SSE ticket。 */
  private pruneTickets(): void {
    const now = Date.now();
    for (const [ticket, t] of this.tickets) {
      if (t.expiresAt <= now) this.tickets.delete(ticket);
    }
    this.pruneMediaTickets();
  }

  private async handleWebhook(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!this.onWebhook) {
      return this.sendJson(res, 404, { ok: false, error: "webhooks_not_configured" });
    }
    const segs = decodePathSegments(url.pathname);
    if (!segs || segs.length !== 3 || segs[0] !== "api" || segs[1] !== "webhooks" || !segs[2]) {
      return this.sendJson(res, 404, { ok: false, error: "webhook_not_found" });
    }
    const triggerId = segs[2];
    const raw = await readRawBuffer(req, 1_048_576 + 1);
    if (!raw.ok) {
      return this.sendJson(
        res,
        raw.reason === "too_large" ? 413 : 400,
        { ok: false, error: raw.reason === "too_large" ? "payload_too_large" : "body_error" },
      );
    }
    const query: Record<string, string> = {};
    for (const [k, v] of url.searchParams.entries()) {
      query[k] = v;
    }
    const abortController = new AbortController();
    const onClose = (): void => abortController.abort();
    req.once("close", onClose);
    res.once("close", onClose);
    let sseStarted = false;
    const webhookSseWriter = createSseBackpressureWriter(res, () => abortController.abort());
    const shutdownWebhookSse = (): void => {
      abortController.abort();
      webhookSseWriter.dispose();
      try {
        if (!res.writableEnded) res.end();
      } catch (err) {
        console.debug("[daemon-server] end webhook SSE response skipped:", err);
      }
    };
    const sse = {
      writeHeader: () => {
        if (sseStarted || res.headersSent) return;
        sseStarted = true;
        this.webhookSseCleanups.add(shutdownWebhookSse);
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
      },
      writeEvent: (event: string, data: unknown, id?: string | number) => {
        if (!sseStarted || res.writableEnded) return;
        webhookSseWriter.writeFrame(data, { event, ...(id !== undefined ? { id } : {}) });
      },
      writePing: () => {
        if (!sseStarted || res.writableEnded) return;
        webhookSseWriter.writePing();
      },
      end: () => {
        if (!res.writableEnded) res.end();
      },
    };
    try {
      const outcome = await this.onWebhook(triggerId, {
        method: req.method ?? "POST",
        headers: req.headers,
        query,
        rawBody: raw.data,
        signal: abortController.signal,
        sse,
      });
      if (outcome.streamed || sseStarted) {
        if (!res.writableEnded) res.end();
        return;
      }
      return this.sendJson(res, outcome.statusCode, outcome.body);
    } catch (err) {
      if (sseStarted) {
        if (!res.writableEnded) {
          sse.writeEvent("error", {
            ok: false,
            error: "webhook_internal_error",
            message: err instanceof Error ? err.message : String(err),
          });
          res.end();
        }
        return;
      }
      return this.sendJson(res, 500, {
        ok: false,
        error: "webhook_internal_error",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.webhookSseCleanups.delete(shutdownWebhookSse);
      webhookSseWriter.dispose();
      req.removeListener("close", onClose);
      res.removeListener("close", onClose);
    }
  }

  private async handleRpc(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.checkBearer(req)) return this.sendJson(res, 401, { error: "unauthorized" });
    if (!this.checkOrigin(req)) return this.sendJson(res, 403, { error: "forbidden_origin" });

    let parsed: unknown;
    try {
      const body = await readBody(req);
      if (!body.ok) return this.sendJson(res, body.reason === "too_large" ? 413 : 400, { error: body.reason === "too_large" ? "payload_too_large" : "body_error" });
      parsed = JSON.parse(body.text);
    } catch { return this.sendJson(res, 400, { error: "bad_json" }); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return this.sendJson(res, 400, { error: "bad_json" });
    const payload = parsed as { id?: string | number; method?: string; params?: unknown };
    if (typeof payload.method !== "string") return this.sendJson(res, 400, { error: "method_required" });
    const rpcRes = await this.router.dispatch({ id: payload.id, method: payload.method, params: payload.params });
    return this.sendJson(res, "error" in rpcRes ? rpcRes.error.httpStatus : 200, rpcRes);
  }

  private async handleTicket(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.checkBearer(req)) return this.sendJson(res, 401, { error: "unauthorized" });
    if (!this.checkOrigin(req)) return this.sendJson(res, 403, { error: "forbidden_origin" });

    let parsed: unknown;
    try {
      const body = await readBody(req);
      if (!body.ok) {
        return this.sendJson(
          res,
          body.reason === "too_large" ? 413 : 400,
          { error: body.reason === "too_large" ? "payload_too_large" : "body_error" },
        );
      }
      parsed = JSON.parse(body.text);
    } catch {
      return this.sendJson(res, 400, { error: "bad_json" });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return this.sendJson(res, 400, { error: "bad_json" });
    }
    const payload = parsed as { kind?: string; id?: string; threadId?: string };
    const ticketId =
      typeof payload.id === "string"
        ? payload.id
        : typeof payload.threadId === "string"
          ? payload.threadId
          : null;
    if (
      (payload.kind !== "run" && payload.kind !== "graph" && payload.kind !== "assistant" && payload.kind !== "terminal") ||
      ticketId === null
    ) {
      return this.sendJson(res, 400, { error: "invalid_ticket_request" });
    }
    this.pruneTickets();
    const ticket = randomBytes(32).toString("hex");
    const expiresAt = Date.now() + this.sseTicketTtlMs;
    this.tickets.set(ticket, { kind: payload.kind, id: ticketId, expiresAt });
    return this.sendJson(res, 200, { ticket, expiresAt, kind: payload.kind, id: ticketId });
  }

  /** W7-2：签发媒体短期 ticket（需 Bearer 主 Token；ticket 可重复用于 <img>/<video> 与 HTML 沙箱预览）。 */
  private async handleMediaTicket(req: IncomingMessage, res: ServerResponse, url?: URL): Promise<void> {
    if (!this.checkBearer(req)) return this.sendJson(res, 401, { error: "unauthorized" });
    if (!this.checkOrigin(req)) return this.sendJson(res, 403, { error: "forbidden_origin" });
    this.pruneMediaTickets();
    const ticket = randomBytes(32).toString("hex");
    const ttlMs =
      url?.searchParams.get("scope") === "preview"
        ? Math.max(this.mediaTicketTtlMs, 30 * 60_000)
        : this.mediaTicketTtlMs;
    const expiresAt = Date.now() + ttlMs;
    this.mediaTickets.set(ticket, expiresAt);
    return this.sendJson(res, 200, { ticket, expiresAt, ttlMs });
  }

  /** 校验媒体只读票据（供 `/raw/*?ticket=` 与 `/preview/:ticket/*` 共用）。 */
  private validateMediaTicket(ticket: string): boolean {
    const exp = this.mediaTickets.get(ticket);
    if (exp === undefined) return false;
    if (exp <= Date.now()) {
      this.mediaTickets.delete(ticket);
      return false;
    }
    return true;
  }

  /** 媒体端点鉴权：Bearer 主 Token 或有效 ?ticket=。 */
  private mediaTicketAuthed(req: IncomingMessage, url: URL): boolean {
    const ticket = url.searchParams.get("ticket");
    if (ticket !== null) {
      return this.validateMediaTicket(ticket);
    }
    return this.checkBearer(req);
  }

  private pruneMediaTickets(): void {
    const now = Date.now();
    for (const [ticket, exp] of this.mediaTickets) {
      if (exp <= now) this.mediaTickets.delete(ticket);
    }
    for (const [draftId, entry] of this.previewDrafts) {
      if (entry.expiresAt <= now) this.previewDrafts.delete(draftId);
    }
  }

  private fileServingCtx(): FileServingContext {
    return {
      checkOrigin: (req) => this.checkOrigin(req),
      checkBearer: (req) => this.checkBearer(req),
      mediaTicketAuthed: (req, url) => this.mediaTicketAuthed(req, url),
      validateMediaTicket: (ticket) => this.validateMediaTicket(ticket),
      previewDrafts: this.previewDrafts,
      getMountRegistry: this.getMountRegistry,
      getWorkspaceDir: () => this.getWorkspaceDir?.() ?? this.workspace,
      sendJson: (res, status, body) => this.sendJson(res, status, body),
    };
  }

  /** GET / HEAD /api/mounts/:alias/preview/:ticket/*：路径票据只读预览（支持相对 JS/CSS/WASM/图片资源）。 */
  private async handleMountPreview(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    await handleMountPreviewRequest(this.fileServingCtx(), req, res, url);
  }

  /** POST /api/mounts/:alias/preview-draft：保存编辑器未落盘 HTML 草稿供沙箱预览实时渲染。 */
  private async handleMountPreviewDraft(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    await handleMountPreviewDraftRequest(this.fileServingCtx(), req, res, url);
  }

  /** GET /api/mounts/:alias/raw/*：经 Origin 白名单 + MountResolver(read) 四层放行后流式返回，支持 Range。 */
  private async handleMountRaw(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    await handleMountRawRequest(this.fileServingCtx(), req, res, url);
  }

  /** PUT /api/mounts/:alias/raw/*：Bearer 鉴权 + 4 层路径防线原子写入/新建文件（文本或二进制）。 */
  private async handleMountWrite(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    await handleMountWriteRequest(this.fileServingCtx(), req, res, url);
  }

  /** GET /api/assets/:graphId/*：经 Origin 白名单读取 .calcite/graphs/<graphId>/*，严格根内 + realpath 防逃逸。 */
  private async handleAssetRaw(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    await handleAssetRawRequest(this.fileServingCtx(), req, res, url);
  }

  private handleStream(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (!this.checkOrigin(req)) {
      this.sendJson(res, 403, { error: "forbidden_origin" });
      return;
    }

    const runId = url.searchParams.get("runId");
    const graphId = url.searchParams.get("graphId");
    const assistantThreadId = url.searchParams.get("assistantThreadId");
    const terminalSessionId = url.searchParams.get("terminalSessionId");
    const channelCount = [runId, graphId, assistantThreadId, terminalSessionId].filter((v) => v !== null).length;
    if (channelCount !== 1) {
      this.sendJson(res, 400, { error: "runId_xor_graphId_xor_assistantThreadId_xor_terminalSessionId" });
      return;
    }

    const requestedKind: SseTicket["kind"] =
      runId !== null
        ? "run"
        : graphId !== null
          ? "graph"
          : assistantThreadId !== null
            ? "assistant"
            : "terminal";

    const ticket = url.searchParams.get("ticket");
    let authed = false;
    if (ticket !== null) {
      const t = this.tickets.get(ticket);
      if (t === undefined || t.expiresAt < Date.now()) {
        this.sendJson(res, 403, { error: "invalid_ticket" });
        return;
      }
      this.tickets.delete(ticket); // 一次性
      if (t.kind !== requestedKind) {
        this.sendJson(res, 403, { error: "ticket_kind_mismatch" });
        return;
      }
      const requestedId = runId ?? graphId ?? assistantThreadId ?? terminalSessionId;
      if (t.id !== requestedId) {
        this.sendJson(res, 403, { error: "ticket_id_mismatch" });
        return;
      }
      authed = true;
    } else if (this.checkBearer(req)) {
      authed = true;
    }
    if (!authed) {
      this.sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");

    let cleaned = false;
    let closeSub: (() => void) | undefined;
    let client: SseClient | undefined;
    let sseWriter: ReturnType<typeof createSseBackpressureWriter> | undefined;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      sseWriter?.dispose();
      if (client) {
        clearInterval(client.heartbeat);
        this.clients.delete(client);
      }
      closeSub?.();
      closeSub = undefined;
    };

    sseWriter = createSseBackpressureWriter(res, cleanup);
    client = {
      res,
      heartbeat: setInterval(() => {
        sseWriter?.writePing();
      }, this.heartbeatMs),
    };
    this.clients.add(client);

    const writeFrame = (ev: RuntimeEvent): void => {
      sseWriter?.writeFrame(ev);
    };
    const writeAnyFrame = (frame: Record<string, unknown>): void => {
      sseWriter?.writeFrame(frame);
    };

    try {
      if (runId !== null) {
        const afterSeqRaw = url.searchParams.get("afterSeq");
        const afterSeq = afterSeqRaw === null ? 0 : Number(afterSeqRaw);
        sseWriter.beginReplay();
        try {
          closeSub = this.hub.subscribeRun(
            runId,
            Number.isFinite(afterSeq) ? afterSeq : 0,
            (after) => this.eventsAfter(runId, after),
            writeFrame,
          );
        } finally {
          sseWriter.endReplay();
        }
      } else if (graphId !== null) {
        closeSub = this.hub.subscribeGraph(graphId, writeFrame);
      } else if (assistantThreadId !== null) {
        closeSub = this.hub.subscribeAssistant(assistantThreadId, writeAnyFrame);
      } else if (terminalSessionId === "*") {
        closeSub = this.hub.subscribeAllTerminals(writeAnyFrame);
      } else if (terminalSessionId !== null) {
        const replay = this.terminalReplay?.(terminalSessionId);
        if (replay && replay.rawBuffer.length > 0 && !res.destroyed) {
          sseWriter.writeFrame({
            type: "replay",
            sessionId: terminalSessionId,
            seq: replay.rawSeq,
            data: replay.rawBuffer,
            timestamp: Date.now(),
          });
        }
        closeSub = this.hub.subscribeTerminal(terminalSessionId, writeAnyFrame);
      }
    } catch (err) {
      console.debug("[daemon-server] SSE stream setup failed:", err);
      cleanup();
      try {
        if (!res.destroyed) res.end();
      } catch (endErr) {
        console.debug("[daemon-server] end SSE response after stream error skipped:", endErr);
      }
      return;
    }

    if (cleaned) {
      closeSub?.();
      closeSub = undefined;
      return;
    }

    req.on("close", cleanup);
    res.on("close", cleanup);
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const data = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(data);
  }

  /** 注入白名单 CORS 头（严格回显 origin + Vary）。 */
  private applyCorsHeaders(res: ServerResponse, req: IncomingMessage): void {
    const origin = req.headers.origin;
    if (origin === undefined || !isAllowedOrigin(origin, this.allowFileOrigin)) return;
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  }

  /** 测试辅助：lock 文件是否存在。 */
  get lockFileExists(): boolean {
    return existsSync(this.lockFile);
  }

  /** daemon.lock 路径。 */
  get lockFilePath(): string {
    return this.lockFile;
  }
}
