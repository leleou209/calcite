/**
 * @calcite/node-agent —— Wave 29 基层基础设施 `LocalAppHostService`。
 *
 * 为 `work_browser` 节点（`file_bundle` 模式）提供只读本地静态 HTTP 服务与可选轻量 Bridge：
 * - 严格仅绑定 `127.0.0.1`（随机可用端口），彻底守住 Electron `<webview>` 禁 `file://` 红线；
 * - 所有静态文件读取强制经过 `PathSandbox.assertPath(..., "read")`，封死 `..`、符号链接逃逸、`.git`、`.calcite` 与 `agentDir`；
 * - 仅在 `enableAppBridge === true` 时开启 `/__calcite_bridge__/*`：
 *   1) 每实例独立 256-bit 随机 Token（`timingSafeEqual` 恒定时间比对）；
 *   2) Origin 仅放行同源 `http://127.0.0.1:<port>` / `http://localhost:<port>`；
 *   3) 黑板读写严格受 `bridgeBlackboardKeys` 白名单约束，越权一律 403；
 * - `close()` 立即释放所有连接与监听端口，零端口泄漏。
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { PathSandbox, SandboxAccessError, type SandboxMount } from "./path-sandbox.ts";

const MAX_BRIDGE_BODY_BYTES = 256 * 1024;

const MIME_MAP: Readonly<Record<string, string>> = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
});

export interface LocalAppBridgeStreamEvent {
  event: string;
  data: Record<string, unknown>;
  id?: string | number;
}

export interface LocalAppBridgeInvokeRequest {
  action?: string;
  input?: unknown;
  mode?: "sync" | "async";
  timeoutMs?: number;
  responseNodeUid?: string;
  responseBlackboardKey?: string;
}

export interface LocalAppBridgeInvokeResult {
  ok: boolean;
  mode: "sync" | "async";
  runId?: string;
  status?: string;
  output?: string;
  blackboardValue?: unknown;
  nodeOutputs?: Record<string, string>;
  error?: string;
}

export interface LocalAppHostOptions {
  /** 节点静态根（必须位于工作区沙箱内）。 */
  workspaceDir: string;
  /** 要托管的目录或入口文件（绝对或相对工作区路径）。 */
  rootDir: string;
  /** 入口 HTML 文件名（默认 "index.html"）。 */
  entryFile?: string;
  agentDir?: string;
  mounts?: readonly SandboxMount[];
  allowedReadFiles?: readonly string[];
  enableAppBridge?: boolean;
  bridgeBlackboardKeys?: readonly string[];
  onBridgeEvent?: (payload: { action: string; data: unknown }) => void;
  /** App Bridge v2：订阅当前运行的实时事件流（node_delta / node_completed / blackboard_written / run_ended）。 */
  subscribeStream?: (listener: (ev: LocalAppBridgeStreamEvent) => void) => () => void;
  /** App Bridge v2：同步或异步触发图谱一轮交互并等待响应。 */
  onBridgeInvoke?: (
    req: LocalAppBridgeInvokeRequest,
    ctx?: { signal?: AbortSignal },
  ) => Promise<LocalAppBridgeInvokeResult>;
  readBlackboard?: (key: string) => unknown;
  writeBlackboard?: (key: string, value: unknown) => Promise<{ version: number }> | { version: number };
}

export interface LocalAppHostHandle {
  readonly port: number;
  readonly origin: string;
  readonly entryUrl: string;
  readonly bridgeToken?: string;
  close(): Promise<void>;
}

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((res, rej) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        rej(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.once("end", () => res(Buffer.concat(chunks).toString("utf8")));
    req.once("error", rej);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(text);
}

function buildBridgeClientScript(bridgeToken: string): string {
  const tok = JSON.stringify(bridgeToken);
  return `(function(){
  if (window.calciteBridge && window.calciteBridge.version === 2) return;
  var TOKEN = ${tok};
  var BASE = "/__calcite_bridge__";
  function authHeaders(extra) {
    var h = Object.assign({ "X-Calcite-Bridge-Token": TOKEN }, extra || {});
    return h;
  }
  async function requestJson(path, init) {
    var res = await fetch(BASE + path, Object.assign({}, init || {}, {
      headers: authHeaders((init && init.headers) || {}),
      credentials: "same-origin"
    }));
    var data = await res.json().catch(function(){ return { ok: false, error: "invalid_json" }; });
    if (!res.ok) {
      var err = new Error((data && data.error) || ("HTTP " + res.status));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }
  window.calciteBridge = Object.freeze({
    version: 2,
    sendEvent: function(action, data) {
      return requestJson("/event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: action || "event", data: data === undefined ? {} : data })
      });
    },
    invoke: function(payload) {
      return requestJson("/invoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload || {})
      });
    },
    readBlackboard: function(key) {
      return requestJson("/blackboard/" + encodeURIComponent(String(key || "")), { method: "GET" });
    },
    writeBlackboard: function(key, value) {
      return requestJson("/blackboard/" + encodeURIComponent(String(key || "")), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: value })
      });
    },
    subscribeStream: function(onEvent, opts) {
      var url = BASE + "/stream?token=" + encodeURIComponent(TOKEN);
      var es = new EventSource(url);
      var eventNames = (opts && Array.isArray(opts.events) && opts.events.length > 0)
        ? opts.events
        : ["ready", "node_delta", "node_started", "node_completed", "node_failed", "node_sustained", "tool_call_started", "tool_call_finished", "blackboard_written", "run_ended", "bridge_event"];
      eventNames.forEach(function(name) {
        es.addEventListener(name, function(ev) {
          var parsed = null;
          try { parsed = JSON.parse(ev.data); } catch (_) { parsed = { raw: ev.data }; }
          if (typeof onEvent === "function") onEvent({ event: name, data: parsed, id: ev.lastEventId || undefined });
        });
      });
      if (opts && typeof opts.onError === "function") {
        es.onerror = opts.onError;
      }
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        var closeOnUnload = function() { try { es.close(); } catch (_) {} };
        window.addEventListener("pagehide", closeOnUnload, { once: true });
        window.addEventListener("beforeunload", closeOnUnload, { once: true });
      }
      return {
        source: es,
        close: function() { es.close(); }
      };
    }
  });
})();\n`;
}

export async function startLocalAppHost(opts: LocalAppHostOptions): Promise<LocalAppHostHandle> {
  // 校验托管根本身在工作区沙箱允许读范围内，再以托管根为二次沙箱根，防止静态服务越出 rootDir 读到工作区兄弟文件
  const workspaceSandbox = new PathSandbox({
    cwd: opts.workspaceDir,
    allowWrite: false,
    ...(opts.agentDir ? { agentDir: opts.agentDir } : {}),
    ...(opts.mounts ? { mounts: opts.mounts } : {}),
    ...(opts.allowedReadFiles ? { allowedReadFiles: opts.allowedReadFiles } : {}),
  });
  const safeRootDir = workspaceSandbox.assertPath(resolve(opts.workspaceDir, opts.rootDir), "read");
  const sandbox = new PathSandbox({
    cwd: safeRootDir,
    allowWrite: false,
    ...(opts.agentDir ? { agentDir: opts.agentDir } : {}),
    ...(opts.allowedReadFiles ? { allowedReadFiles: opts.allowedReadFiles } : {}),
  });
  const entryFile = (opts.entryFile ?? "index.html").replace(/^\/+/, "");
  const bridgeEnabled = opts.enableAppBridge === true;
  const bridgeToken = bridgeEnabled ? randomBytes(32).toString("hex") : undefined;
  const allowedKeys = new Set(opts.bridgeBlackboardKeys ?? []);

  let listenPort = 0;
  const activeSseClients = new Set<{ res: ServerResponse; cleanup: () => void }>();

  const isAllowedOrigin = (originHeader: string | undefined): boolean => {
    if (!originHeader) return true;
    return (
      originHeader === `http://127.0.0.1:${listenPort}` ||
      originHeader === `http://localhost:${listenPort}`
    );
  };

  const isSameOriginFetch = (req: IncomingMessage): boolean => {
    const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : "";
    if (!isAllowedOrigin(originHeader || undefined)) return false;
    const referer = typeof req.headers.referer === "string" ? req.headers.referer : "";
    let refererMatchesSelf = false;
    if (referer) {
      try {
        const refOrigin = new URL(referer).origin;
        if (!isAllowedOrigin(refOrigin)) return false;
        refererMatchesSelf = true;
      } catch {
        return false;
      }
    }
    const originMatchesSelf = Boolean(originHeader) && isAllowedOrigin(originHeader);
    const secFetchSite = typeof req.headers["sec-fetch-site"] === "string"
      ? req.headers["sec-fetch-site"].toLowerCase()
      : "";
    if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
      // 本机工作台（127.0.0.1:<workbenchPort>）通过 <iframe> 嵌入不同端口的本地应用时，
      // 仅当 Origin 或 Referer 明确指向本回环实例自身才放行 same-site，严防外站或其它端口跨站窃取。
      if (!(secFetchSite === "same-site" && (originMatchesSelf || refererMatchesSelf))) {
        return false;
      }
    }
    return true;
  };

  const checkBridgeAuth = (req: IncomingMessage, parsedUrl?: URL): boolean => {
    if (!bridgeEnabled || !bridgeToken) return false;
    if (!isSameOriginFetch(req)) return false;
    const auth = req.headers.authorization;
    const headerTok = typeof req.headers["x-calcite-bridge-token"] === "string"
      ? req.headers["x-calcite-bridge-token"]
      : undefined;
    const bearer =
      typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")
        ? auth.slice(7).trim()
        : undefined;
    const queryTok = parsedUrl?.searchParams.get("token")?.trim() || undefined;
    const supplied = bearer ?? headerTok ?? queryTok ?? "";
    return supplied.length > 0 && safeTokenEqual(supplied, bridgeToken);
  };

  const broadcastSse = (ev: LocalAppBridgeStreamEvent): void => {
    const idLine = ev.id !== undefined ? `id: ${String(ev.id)}\n` : "";
    const frame = `${idLine}event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`;
    for (const client of [...activeSseClients]) {
      try {
        client.res.write(frame);
      } catch {
        client.cleanup();
      }
    }
  };

  const server: Server = createServer(async (req, res) => {
    const rawUrl = req.url ?? "/";
    if (/(?:^|[\\/]|%2f|%5c)(?:\.|%2e){2}(?:[\\/]|%2f|%5c|$)/i.test(rawUrl)) {
      sendJson(res, 403, { error: "path_traversal_blocked" });
      return;
    }
    let parsedUrl: URL;
    let pathname: string;
    try {
      parsedUrl = new URL(rawUrl, "http://127.0.0.1");
      pathname = decodeURIComponent(parsedUrl.pathname);
    } catch {
      sendJson(res, 400, { error: "invalid_url" });
      return;
    }

    // ── 1. 可选轻量 App Bridge v2 路由 ──
    if (pathname.startsWith("/__calcite_bridge__/")) {
      if (!bridgeEnabled) {
        sendJson(res, 404, { error: "bridge_disabled" });
        return;
      }

      // 1a. 同源内置浏览器 SDK（无需前端手动拷贝 Token，严防跨站 <script> 窃取）
      if (pathname === "/__calcite_bridge__/client.js") {
        if (req.method !== "GET") {
          sendJson(res, 405, { error: "method_not_allowed" });
          return;
        }
        if (!isSameOriginFetch(req)) {
          sendJson(res, 403, { error: "forbidden_cross_origin_bridge_sdk" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-origin",
        });
        res.end(buildBridgeClientScript(bridgeToken!));
        return;
      }

      if (!checkBridgeAuth(req, parsedUrl)) {
        sendJson(res, 401, { error: "unauthorized_bridge" });
        return;
      }

      // 1b. SSE 实时流（推送 node_delta / node_completed / blackboard_written / run_ended / bridge_event）
      if (pathname === "/__calcite_bridge__/stream") {
        if (req.method !== "GET") {
          sendJson(res, 405, { error: "method_not_allowed" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          "Cross-Origin-Resource-Policy": "same-origin",
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, bridgeVersion: 2 })}\n\n`);

        let cleaned = false;
        let unsubExternal: (() => void) | undefined;
        const heartbeat = setInterval(() => {
          try {
            res.write(": ping\n\n");
          } catch {
            cleanup();
          }
        }, 20_000);
        heartbeat.unref?.();

        const clientEntry = {
          res,
          cleanup: () => cleanup(),
        };
        const cleanup = (): void => {
          if (cleaned) return;
          cleaned = true;
          clearInterval(heartbeat);
          activeSseClients.delete(clientEntry);
          try {
            unsubExternal?.();
          } catch {
            /* ignore */
          }
          try {
            if (!res.writableEnded) res.end();
          } catch {
            /* ignore */
          }
        };
        activeSseClients.add(clientEntry);
        if (opts.subscribeStream) {
          try {
            unsubExternal = opts.subscribeStream((ev) => {
              if (cleaned) return;
              const idLine = ev.id !== undefined ? `id: ${String(ev.id)}\n` : "";
              try {
                res.write(`${idLine}event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
              } catch {
                cleanup();
              }
            });
          } catch {
            cleanup();
          }
        }
        req.once("close", cleanup);
        res.once("close", cleanup);
        return;
      }

      // 1c. 同步/异步交互触发（页面发起一轮图谱对话或指令，支持 sync 阻塞回包 + 客户端断连即时中止）
      if (pathname === "/__calcite_bridge__/invoke" && req.method === "POST") {
        const invokeAbort = new AbortController();
        const onDisconnect = (): void => {
          if (!res.writableEnded) invokeAbort.abort();
        };
        req.once("aborted", onDisconnect);
        res.once("close", onDisconnect);
        try {
          const text = await readRequestBody(req, MAX_BRIDGE_BODY_BYTES);
          const parsed = text.trim() ? (JSON.parse(text) as LocalAppBridgeInvokeRequest) : {};
          const mode: "sync" | "async" = parsed.mode === "async" ? "async" : "sync";
          if (opts.onBridgeInvoke) {
            const result = await opts.onBridgeInvoke({ ...parsed, mode }, { signal: invokeAbort.signal });
            if (res.writableEnded || res.destroyed) return;
            const status = result.ok
              ? mode === "async"
                ? 202
                : 200
              : result.error === "sync_timeout"
                ? 504
                : result.error === "client_disconnected" || result.error === "service_stopped"
                  ? 499
                  : 500;
            sendJson(res, status, result);
            return;
          }
          // 独立模式兜底：退化为发送事件
          const action = typeof parsed.action === "string" && parsed.action.trim() ? parsed.action.trim() : "invoke";
          opts.onBridgeEvent?.({ action, data: parsed.input ?? parsed });
          broadcastSse({ event: "bridge_event", data: { action, data: parsed.input ?? parsed } });
          if (!res.writableEnded && !res.destroyed) {
            sendJson(res, 202, { ok: true, mode: "async", status: "accepted" } satisfies LocalAppBridgeInvokeResult);
          }
        } catch (err) {
          if (!res.writableEnded && !res.destroyed) {
            const msg = (err as Error).message;
            sendJson(res, msg === "BODY_TOO_LARGE" ? 413 : 400, { ok: false, error: msg });
          }
        } finally {
          req.off("aborted", onDisconnect);
          res.off("close", onDisconnect);
        }
        return;
      }

      if (pathname === "/__calcite_bridge__/event" && req.method === "POST") {
        try {
          const text = await readRequestBody(req, MAX_BRIDGE_BODY_BYTES);
          const parsed = text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
          const action = typeof parsed.action === "string" && parsed.action.trim()
            ? parsed.action.trim()
            : "event";
          const data = parsed.data ?? parsed;
          opts.onBridgeEvent?.({ action, data });
          broadcastSse({ event: "bridge_event", data: { action, data } });
          sendJson(res, 200, { ok: true, action });
        } catch (err) {
          const msg = (err as Error).message;
          sendJson(res, msg === "BODY_TOO_LARGE" ? 413 : 400, { error: msg });
        }
        return;
      }

      if (pathname.startsWith("/__calcite_bridge__/blackboard/")) {
        const key = pathname.slice("/__calcite_bridge__/blackboard/".length).trim();
        if (!key || !allowedKeys.has(key)) {
          sendJson(res, 403, { error: "blackboard_key_forbidden", key });
          return;
        }
        if (req.method === "GET") {
          const value = opts.readBlackboard?.(key);
          sendJson(res, 200, { ok: true, key, value });
          return;
        }
        if (req.method === "POST" || req.method === "PUT") {
          try {
            const text = await readRequestBody(req, MAX_BRIDGE_BODY_BYTES);
            const parsed = text.trim() ? (JSON.parse(text) as { value?: unknown }) : {};
            const written = await opts.writeBlackboard?.(key, parsed.value ?? parsed);
            sendJson(res, 200, { ok: true, key, ...(written ? { version: written.version } : {}) });
          } catch (err) {
            const msg = (err as Error).message;
            sendJson(res, msg === "BODY_TOO_LARGE" ? 413 : 400, { error: msg });
          }
          return;
        }
      }

      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    // ── 2. 只读静态文件托管（严守 PathSandbox）──
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "readonly_static_host" });
      return;
    }

    const rel = pathname === "/" ? entryFile : pathname.replace(/^\/+/, "");
    // 拦截原始路径穿越片段（在 URL 归一化前也防编码穿越）
    if (rel.includes("\0") || rel.split(/[\\/]+/).some((seg) => seg === "..")) {
      sendJson(res, 403, { error: "path_traversal_blocked" });
      return;
    }

    const candidateAbs = join(safeRootDir, rel);
    let safeAbs: string;
    try {
      safeAbs = sandbox.assertPath(candidateAbs, "read");
    } catch (err) {
      if (err instanceof SandboxAccessError) {
        sendJson(res, 403, { error: err.code });
        return;
      }
      sendJson(res, 403, { error: "sandbox_denied" });
      return;
    }

    // 目录自动回退到 index.html
    if (existsSync(safeAbs) && statSync(safeAbs).isDirectory()) {
      try {
        safeAbs = sandbox.assertPath(join(safeAbs, "index.html"), "read");
      } catch {
        sendJson(res, 403, { error: "sandbox_denied" });
        return;
      }
    }

    if (!existsSync(safeAbs) || !statSync(safeAbs).isFile()) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    const ext = extname(safeAbs).toLowerCase();
    const mime = MIME_MAP[ext] ?? "application/octet-stream";
    const isHtmlDoc = ext === ".html" || ext === ".htm";
    res.writeHead(200, {
      "Content-Type": mime,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...(isHtmlDoc
        ? {
            "Content-Security-Policy":
              "frame-ancestors 'self' http://127.0.0.1:* http://localhost:*",
          }
        : {}),
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(safeAbs);
    stream.once("error", () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    stream.pipe(res);
  });

  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", rej);
      res();
    });
  });

  const addr = server.address() as AddressInfo;
  listenPort = addr.port;
  const origin = `http://127.0.0.1:${listenPort}`;
  const entryUrl = `${origin}/${entryFile}`;

  let closed = false;
  return {
    port: listenPort,
    origin,
    entryUrl,
    ...(bridgeToken ? { bridgeToken } : {}),
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const client of [...activeSseClients]) {
        client.cleanup();
      }
      await new Promise<void>((done) => {
        try {
          (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
        } catch {
          /* ignore */
        }
        server.close(() => done());
      });
    },
  };
}
