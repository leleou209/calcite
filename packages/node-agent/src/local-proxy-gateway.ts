/**
 * @calcite/node-agent —— 方解石应用级本地回环代理网关（127.0.0.1:0）。
 *
 * 设计目标：
 * 1. 严格仅绑定 `127.0.0.1` 动态空闲端口，绝不暴露到局域网，绝不修改操作系统代理或创建 TUN；
 * 2. 支持标准 HTTP 代理与 HTTPS `CONNECT` 透明四层隧道（天然兼容 HTTPS / SSE / WebSocket / HTTP2，无 MITM）；
 * 3. 每条连接实时调用路由决策函数，热切换上游出口（内置订阅隧道 / 系统代理 / 自定义代理 / 直连）时
 *    本地网关端口保持不变，已打开的内置终端与内置浏览器无需重启即可生效；
 * 4. 内置防环路拦截（禁止访问网关自身端口或上游代理自身端口），本机/内网地址直连放行。
 */
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import type { LocalProxyGatewaySnapshot } from "@calcite/contract";
import {
  buildProxyAuthHeader,
  openHttpConnectTunnel,
  openSocks5Tunnel,
  sanitizeProxyUrl,
  type RouteDecision,
} from "./network-proxy.ts";

export interface LocalLoopbackProxyGatewayOptions {
  /** 为目标 URL 实时给出直连或上游代理决策。 */
  resolveRoute: (targetUrl: string) => RouteDecision;
  /** 返回当前上游代理地址（用于防环路校验）。 */
  getUpstreamProxyUrl?: () => string | undefined;
  /** 监听端口（默认 0，由操作系统自动分配空闲端口）。 */
  port?: number;
  /** CONNECT 上游建连超时（毫秒，默认 15_000）。 */
  connectTimeoutMs?: number;
  /** CONNECT 隧道空闲超时（毫秒，默认 120_000）。 */
  idleTimeoutMs?: number;
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function isLoopbackHost(host: string): boolean {
  const h = stripBrackets(host.trim().toLowerCase());
  return (
    h === "localhost" ||
    h === "::1" ||
    h === "0.0.0.0" ||
    /^127(?:\.\d{1,3}){1,3}$/.test(h) ||
    /^::ffff:127(?:\.\d{1,3}){1,3}$/.test(h) ||
    /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(h)
  );
}

function parseAuthority(authority: string): { host: string; port: number } | null {
  const raw = authority.trim();
  if (!raw) return null;
  if (raw.startsWith("[")) {
    const closeIdx = raw.indexOf("]");
    if (closeIdx === -1) return null;
    const host = raw.slice(1, closeIdx);
    const portPart = raw.slice(closeIdx + 1);
    const port = portPart.startsWith(":") ? Number(portPart.slice(1)) : 443;
    if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
    return { host, port };
  }
  const lastColon = raw.lastIndexOf(":");
  if (lastColon === -1) {
    return { host: raw, port: 443 };
  }
  const host = raw.slice(0, lastColon);
  const port = Number(raw.slice(lastColon + 1));
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

function stripHopByHopHeaders(headers: http.IncomingHttpHeaders): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (
      lower === "proxy-connection" ||
      lower === "proxy-authorization" ||
      lower === "connection" ||
      lower === "keep-alive" ||
      lower === "te" ||
      lower === "trailer" ||
      lower === "upgrade"
    ) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

/** 生成注入内置终端 / 脚本 / 本地 MCP 子进程的代理环境变量（大小写齐全 + NODE_USE_ENV_PROXY）。 */
export function buildSubprocessProxyEnv(
  gatewayUrl: string,
  bypassHosts: readonly string[],
): Record<string, string> {
  const mergedNoProxy = [
    ...new Set([
      "localhost",
      "127.0.0.1",
      "::1",
      "0.0.0.0",
      "*.local",
      ...bypassHosts.map((s) => s.trim()).filter((s) => s && s !== "<local>"),
    ]),
  ].join(",");
  return {
    HTTP_PROXY: gatewayUrl,
    HTTPS_PROXY: gatewayUrl,
    ALL_PROXY: gatewayUrl,
    http_proxy: gatewayUrl,
    https_proxy: gatewayUrl,
    all_proxy: gatewayUrl,
    NO_PROXY: mergedNoProxy,
    no_proxy: mergedNoProxy,
    NODE_USE_ENV_PROXY: "1",
  };
}

/** 构造 Electron `session.setProxy` 所需的 `proxyBypassRules` 字符串。 */
export function buildElectronBypassRules(bypassHosts: readonly string[]): string {
  return [
    ...new Set([
      "<local>",
      "localhost",
      "127.0.0.1",
      "[::1]",
      "*.local",
      ...bypassHosts.map((s) => s.trim()).filter(Boolean),
    ]),
  ].join(";");
}

export class LocalLoopbackProxyGateway {
  private readonly opts: LocalLoopbackProxyGatewayOptions;
  private server: http.Server | null = null;
  private port: number | undefined;
  private lastError: string | undefined;
  private readonly sockets = new Set<net.Socket>();
  private startPromise: Promise<LocalProxyGatewaySnapshot> | null = null;

  constructor(opts: LocalLoopbackProxyGatewayOptions) {
    this.opts = opts;
  }

  getPort(): number | undefined {
    return this.port;
  }

  getProxyUrl(): string | undefined {
    return this.port ? `http://127.0.0.1:${this.port}` : undefined;
  }

  getSnapshot(): LocalProxyGatewaySnapshot {
    const running = Boolean(this.server && this.server.listening && this.port);
    return {
      running,
      ...(running && this.port ? { port: this.port, url: `http://127.0.0.1:${this.port}` } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  async start(): Promise<LocalProxyGatewaySnapshot> {
    if (this.server?.listening && this.port) return this.getSnapshot();
    if (this.startPromise) return this.startPromise;

    this.startPromise = new Promise<LocalProxyGatewaySnapshot>((resolveStart) => {
      const server = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });

      server.on("connection", (socket) => {
        this.sockets.add(socket);
        socket.once("close", () => this.sockets.delete(socket));
      });

      server.on("connect", (req, clientSocket, head) => {
        void this.handleConnect(req, clientSocket as net.Socket, head);
      });

      server.on("error", (err) => {
        this.lastError = err.message;
        if (!server.listening) {
          this.server = null;
          this.port = undefined;
          resolveStart(this.getSnapshot());
        }
      });

      server.listen(this.opts.port ?? 0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr === "object") {
          this.server = server;
          this.port = addr.port;
          this.lastError = undefined;
        }
        resolveStart(this.getSnapshot());
      });
    }).finally(() => {
      this.startPromise = null;
    });

    return this.startPromise;
  }

  async close(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.port = undefined;
    for (const sock of this.sockets) {
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
    }
    this.sockets.clear();
    if (!srv) return;
    await new Promise<void>((resolveClose) => {
      try {
        srv.close(() => resolveClose());
      } catch {
        resolveClose();
      }
    });
  }

  private isSelfOrUpstreamLoop(targetHost: string, targetPort: number): boolean {
    if (!isLoopbackHost(targetHost)) return false;
    if (this.port && targetPort === this.port) return true;
    const upstreamRaw = this.opts.getUpstreamProxyUrl?.();
    if (upstreamRaw) {
      try {
        const u = new URL(sanitizeProxyUrl(upstreamRaw));
        const uPort = Number(u.port) || (u.protocol === "https:" ? 443 : u.protocol.startsWith("socks") ? 1080 : 80);
        if (isLoopbackHost(u.hostname) && uPort === targetPort) return true;
      } catch {
        /* ignore */
      }
    }
    return false;
  }

  private async handleConnect(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
  ): Promise<void> {
    const parsed = parseAuthority(req.url ?? "");
    if (!parsed) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }

    if (this.isSelfOrUpstreamLoop(parsed.host, parsed.port)) {
      clientSocket.end("HTTP/1.1 403 Forbidden\r\nX-Calcite-Proxy: loop-blocked\r\nConnection: close\r\n\r\n");
      return;
    }

    const decision = this.opts.resolveRoute(`https://${parsed.host}:${parsed.port}`);
    const connectTimeoutMs = Math.max(500, this.opts.connectTimeoutMs ?? 15_000);
    const idleTimeoutMs = Math.max(1_000, this.opts.idleTimeoutMs ?? 120_000);
    const connectAbort = new AbortController();
    const onClientAbort = (): void => {
      if (!connectAbort.signal.aborted) connectAbort.abort(new Error("Client closed before CONNECT established"));
    };
    clientSocket.once("close", onClientAbort);
    const connectTimer = setTimeout(() => {
      if (!connectAbort.signal.aborted) connectAbort.abort(new Error(`CONNECT upstream timeout (${connectTimeoutMs}ms)`));
    }, connectTimeoutMs);
    connectTimer.unref?.();

    let upstreamSocket: net.Socket | undefined;
    try {
      if (decision.route === "proxy" && decision.proxyUrl) {
        const proxyUrl = new URL(sanitizeProxyUrl(decision.proxyUrl));
        if (proxyUrl.protocol.startsWith("socks")) {
          upstreamSocket = await openSocks5Tunnel(proxyUrl, parsed.host, parsed.port, connectAbort.signal);
        } else {
          upstreamSocket = await openHttpConnectTunnel(proxyUrl, parsed.host, parsed.port, connectAbort.signal);
        }
      } else {
        upstreamSocket = await new Promise<net.Socket>((resolveConn, rejectConn) => {
          if (connectAbort.signal.aborted) {
            rejectConn(
              connectAbort.signal.reason instanceof Error
                ? connectAbort.signal.reason
                : new Error("CONNECT aborted"),
            );
            return;
          }
          const sock = net.connect({ host: parsed.host, port: parsed.port });
          const onAbort = (): void => {
            const reason =
              connectAbort.signal.reason instanceof Error
                ? connectAbort.signal.reason
                : new Error("CONNECT aborted");
            sock.destroy(reason);
            rejectConn(reason);
          };
          connectAbort.signal.addEventListener("abort", onAbort, { once: true });
          sock.once("connect", () => {
            connectAbort.signal.removeEventListener("abort", onAbort);
            resolveConn(sock);
          });
          sock.once("error", (err) => {
            connectAbort.signal.removeEventListener("abort", onAbort);
            rejectConn(err);
          });
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!clientSocket.destroyed) {
        clientSocket.end(`HTTP/1.1 502 Bad Gateway\r\nX-Calcite-Proxy-Error: ${msg.replace(/[\r\n]+/g, " ").slice(0, 160)}\r\nConnection: close\r\n\r\n`);
      }
      return;
    } finally {
      clearTimeout(connectTimer);
      clientSocket.off("close", onClientAbort);
    }

    if (clientSocket.destroyed) {
      upstreamSocket.destroy();
      return;
    }

    this.sockets.add(upstreamSocket);
    upstreamSocket.once("close", () => this.sockets.delete(upstreamSocket!));

    clientSocket.write("HTTP/1.1 200 Connection Established\r\nConnection: keep-alive\r\n\r\n");
    if (head && head.length > 0) {
      upstreamSocket.write(head);
    }

    const destroyBoth = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket!.destroyed) upstreamSocket!.destroy();
    };
    clientSocket.setTimeout(idleTimeoutMs, destroyBoth);
    upstreamSocket.setTimeout(idleTimeoutMs, destroyBoth);
    clientSocket.on("error", destroyBoth);
    upstreamSocket.on("error", destroyBoth);
    clientSocket.once("close", () => {
      if (!upstreamSocket!.destroyed) upstreamSocket!.destroy();
    });
    upstreamSocket.once("close", (hadError: boolean) => {
      if (clientSocket.destroyed) return;
      if (hadError || clientSocket.writableLength === 0) {
        clientSocket.destroy();
      } else {
        clientSocket.end();
        clientSocket.once("finish", () => {
          if (!clientSocket.destroyed) clientSocket.destroy();
        });
      }
    });

    upstreamSocket.pipe(clientSocket);
    clientSocket.pipe(upstreamSocket);
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    let targetUrl: URL;
    try {
      const rawUrl = req.url ?? "";
      if (/^https?:\/\//i.test(rawUrl)) {
        targetUrl = new URL(rawUrl);
      } else {
        const hostHeader = req.headers.host;
        if (!hostHeader) {
          res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
          res.end("Calcite local proxy gateway expects an absolute proxy URL.");
          return;
        }
        targetUrl = new URL(rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`, `http://${hostHeader}`);
      }
    } catch {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Invalid proxy target URL.");
      return;
    }

    const targetHost = stripBrackets(targetUrl.hostname);
    const targetPort = Number(targetUrl.port) || (targetUrl.protocol === "https:" ? 443 : 80);

    if (this.isSelfOrUpstreamLoop(targetHost, targetPort)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "x-calcite-proxy": "loop-blocked" });
      res.end("Blocked loopback proxy loop.");
      return;
    }

    const decision = this.opts.resolveRoute(targetUrl.toString());
    const forwardHeaders = stripHopByHopHeaders(req.headers);
    forwardHeaders["host"] = targetUrl.host;

    const attachUpstreamCleanup = (upReq: http.ClientRequest): void => {
      res.on("close", () => {
        if (!res.writableEnded && !upReq.destroyed) {
          upReq.destroy();
        }
      });
    };

    try {
      if (decision.route === "proxy" && decision.proxyUrl) {
        const proxyUrl = new URL(sanitizeProxyUrl(decision.proxyUrl));
        if (proxyUrl.protocol.startsWith("socks")) {
          const tunnel = await openSocks5Tunnel(proxyUrl, targetHost, targetPort);
          if (res.destroyed || res.writableEnded) {
            tunnel.destroy();
            return;
          }
          const customAgent = new http.Agent({ keepAlive: false });
          (customAgent as unknown as { createConnection: () => net.Socket }).createConnection = () => tunnel;
          const upReq = http.request(
            {
              agent: customAgent,
              method: req.method,
              host: targetHost,
              port: targetPort,
              path: `${targetUrl.pathname}${targetUrl.search}`,
              headers: { ...forwardHeaders, connection: "close" },
            },
            (upRes) => {
              res.writeHead(upRes.statusCode ?? 502, upRes.headers);
              upRes.pipe(res);
            },
          );
          attachUpstreamCleanup(upReq);
          upReq.on("error", (err) => {
            if (!res.headersSent) {
              res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
            }
            if (!res.destroyed && !res.writableEnded) {
              res.end(`SOCKS5 upstream error: ${err.message}`);
            }
          });
          req.pipe(upReq);
          return;
        }

        const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === "https:" ? 443 : 80);
        const auth = buildProxyAuthHeader(proxyUrl);
        if (auth) forwardHeaders["proxy-authorization"] = auth;
        const lib = proxyUrl.protocol === "https:" ? https : http;
        const upReq = lib.request(
          {
            method: req.method,
            host: stripBrackets(proxyUrl.hostname),
            port: proxyPort,
            path: targetUrl.toString(),
            headers: { ...forwardHeaders, connection: "close" },
          },
          (upRes) => {
            res.writeHead(upRes.statusCode ?? 502, upRes.headers);
            upRes.pipe(res);
          },
        );
        attachUpstreamCleanup(upReq);
        upReq.on("error", (err) => {
          if (!res.headersSent) {
            res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
          }
          if (!res.destroyed && !res.writableEnded) {
            res.end(`Upstream proxy error: ${err.message}`);
          }
        });
        req.pipe(upReq);
        return;
      }

      const lib = targetUrl.protocol === "https:" ? https : http;
      const upReq = lib.request(
        {
          method: req.method,
          host: targetHost,
          port: targetPort,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: { ...forwardHeaders, connection: "close" },
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      attachUpstreamCleanup(upReq);
      upReq.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        }
        if (!res.destroyed && !res.writableEnded) {
          res.end(`Direct upstream error: ${err.message}`);
        }
      });
      req.pipe(upReq);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      }
      res.end(`Proxy gateway error: ${msg}`);
    }
  }
}
