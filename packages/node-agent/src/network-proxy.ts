/**
 * @calcite/node-agent —— 网络代理跟随系统、智能分流引擎、双路测速与纯 Node.js 代理传输层。
 *
 * 核心能力：
 * 1. 自动探测操作系统网络代理（Windows 注册表 Internet Settings / macOS scutil / 环境变量）；
 * 2. 支持 HTTP / HTTPS (CONNECT 隧道) / SOCKS5(h) 代理协议，返回标准流式 Web Response（SSE 零缓冲）；
 * 3. AsyncLocalStorage 请求上下文 + 域名反查，实现「模型级 > 渠道级 > 域名级 > 智能测速/地域画像 > 全局策略」五层分流；
 * 4. 并发双路测速（直连 vs 系统代理），自动区分直连最优渠道与代理必需渠道，支持手动规则随时覆写。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { atomicWriteFile } from "./models-and-network/atomic-file.ts";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { resolve } from "node:path";
import * as tls from "node:tls";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import type {
  BuiltinTunnelCoreStatus,
  BuiltinTunnelState,
  ChannelRouteMode,
  ChannelSpeedProbeResult,
  EffectiveChannelRoute,
  HostTunSnapshot,
  LocalProxyGatewaySnapshot,
  NetworkProxyConfig,
  NetworkProxyRule,
  NetworkProxyState,
  ProxyGlobalMode,
  ProxyScopeConfig,
  SpeedProbeRouteResult,
  SystemProxySnapshot,
} from "@calcite/contract";
import { detectHostTun } from "./host-network-detector.ts";
import {
  buildElectronBypassRules,
  buildSubprocessProxyEnv,
  LocalLoopbackProxyGateway,
} from "./local-proxy-gateway.ts";
import { SubscriptionTunnelManager } from "./subscription-tunnel.ts";

const execFileAsync = promisify(execFile);

const NATIVE_FETCH_SYM = Symbol.for("calcite.networkProxy.nativeFetch.v1");
const FETCH_PATCHED_SYM = Symbol.for("calcite.networkProxy.fetchPatched.v1");

export const DEFAULT_BYPASS_HOSTS: readonly string[] = [
  "localhost",
  "127.0.0.1",
  "::1",
  "0.0.0.0",
  "*.local",
];

export const DEFAULT_PROXY_SCOPES: Readonly<ProxyScopeConfig> = Object.freeze({
  models: true,
  browser: true,
  terminal: true,
  scripts: true,
});

export function normalizeProxyScopes(raw?: Partial<ProxyScopeConfig> | null): ProxyScopeConfig {
  return {
    models: raw?.models !== false,
    browser: raw?.browser !== false,
    terminal: raw?.terminal !== false,
    scripts: raw?.scripts !== false,
  };
}

export const DEFAULT_SMART_LATENCY_DELTA_MS = 120;

/** 已知国内直连渠道 ID（智能分流默认优先直连）。 */
export const DOMESTIC_DIRECT_PROVIDERS = new Set<string>([
  "deepseek",
  "siliconflow",
  "minimax-cn",
  "moonshotai-cn",
  "zai-coding-cn",
  "qwen-token-plan-cn",
  "qwen-token-plan-individual-cn",
  "xiaomi",
  "xiaomi-token-plan-cn",
  "ant-ling",
  "ollama-local",
  "cc-deep-seek",
  "cc-switch-longcat",
  "cc-switch-longcat2",
]);

/** 已知国内直连域名后缀。 */
const DOMESTIC_DIRECT_HOST_SUFFIXES = [
  "deepseek.com",
  "siliconflow.cn",
  "bigmodel.cn",
  "moonshot.cn",
  "minimaxi.com",
  "qianwenaiapi.com",
  "dashscope.aliyuncs.com",
  "aliyuncs.com",
  "baidubce.com",
  "volces.com",
  "tencentcloudapi.com",
  "xiaomimimo.com",
  "longcat.chat",
  "ant-ling.com",
  "hunyuan.cloud.tencent.com",
];

/** 已知海外主流模型与账号订阅渠道 ID（智能分流默认优先走系统代理）。 */
export const OVERSEAS_PROXY_PROVIDERS = new Set<string>([
  "openai",
  "openai-codex",
  "anthropic",
  "google",
  "google-ai-ultra",
  "google-gemini-cli",
  "google-vertex",
  "xai",
  "openrouter",
  "github-copilot",
  "groq",
  "cerebras",
  "fireworks",
  "together",
  "mistral",
  "huggingface",
  "meta",
  "vercel-ai-gateway",
  "minimax",
  "moonshotai",
  "zai",
  "kimi-coding",
  "baseten",
  "nvidia",
]);

/** 已知海外 API / OAuth 域名后缀。 */
const OVERSEAS_PROXY_HOST_SUFFIXES = [
  "openai.com",
  "chatgpt.com",
  "anthropic.com",
  "claude.ai",
  "googleapis.com",
  "google.com",
  "x.ai",
  "openrouter.ai",
  "githubcopilot.com",
  "github.com",
  "groq.com",
  "cerebras.ai",
  "fireworks.ai",
  "together.ai",
  "mistral.ai",
  "huggingface.co",
  "meta.ai",
  "vercel.sh",
  "minimax.io",
  "moonshot.ai",
  "z.ai",
  "kimi.com",
];

export interface RouteDecision {
  route: "direct" | "proxy";
  proxyUrl?: string;
  decisionSource: EffectiveChannelRoute["decisionSource"];
  reason: string;
}

export interface ProxyRequestContext {
  router?: CalciteNetworkProxyRouter;
  providerId?: string;
  modelId?: string;
  forceRoute?: "direct" | "proxy";
  forceProxyUrl?: string;
  onDecision?: (decision: RouteDecision) => void;
}

const requestContextStorage = new AsyncLocalStorage<ProxyRequestContext>();
let activeDefaultRouter: CalciteNetworkProxyRouter | null = null;

/** 读取当前活跃路由器的子进程代理环境变量（供内置终端 / 脚本节点 / 本地 MCP 复用，零耦合）。 */
export function getActiveSubprocessProxyEnv(scope: "terminal" | "scripts"): Record<string, string> {
  return activeDefaultRouter ? activeDefaultRouter.getSubprocessProxyEnv(scope) : {};
}

function getNativeFetch(): typeof globalThis.fetch {
  const g = globalThis as unknown as Record<symbol, unknown>;
  if (typeof g[NATIVE_FETCH_SYM] !== "function") {
    g[NATIVE_FETCH_SYM] = globalThis.fetch.bind(globalThis);
  }
  return g[NATIVE_FETCH_SYM] as typeof globalThis.fetch;
}

/** 校验并归一化代理地址，支持 http / https / socks5 / socks5h / socks。 */
export function sanitizeProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("代理地址不能为空");
  if (/[\r\n\u0000-\u001f]/.test(trimmed)) {
    throw new Error("代理地址不能包含控制字符");
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`非法代理地址：${raw}`);
  }
  const allowed = new Set(["http:", "https:", "socks5:", "socks5h:", "socks:"]);
  if (!allowed.has(parsed.protocol.toLowerCase())) {
    throw new Error(`不支持的代理协议：${parsed.protocol}（仅支持 http / https / socks5）`);
  }
  if (!parsed.hostname) {
    throw new Error(`代理地址缺少主机名：${raw}`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

/** 对代理地址中的用户名密码脱敏，避免泄露到前端或日志。 */
export function maskProxyUrl(raw?: string): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`);
    if (u.username || u.password) {
      u.username = u.username ? "***" : "";
      u.password = u.password ? "***" : "";
    }
    return u.toString().replace(/\/+$/, "");
  } catch {
    return raw.replace(/\/\/[^@/]+@/g, "//***@");
  }
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = stripBrackets(hostname.toLowerCase());
  if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0.0.0.0" || h.endsWith(".local") || h.endsWith(".localhost")) {
    return true;
  }
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (m172) {
    const oct = Number(m172[1]);
    if (oct >= 16 && oct <= 31) return true;
  }
  return false;
}

/** 判断 hostname 是否命中单个通配模式（如 `*.example.com` / `.example.com` / `127.*` / `example.com`）。 */
export function matchesHostPattern(hostname: string, rawPattern: string): boolean {
  const h = stripBrackets(hostname.toLowerCase().trim());
  const p = stripBrackets(rawPattern.toLowerCase().trim());
  if (!h || !p) return false;
  if (p === "*") return true;
  if (p === "<local>") return !h.includes(".") || isPrivateOrLoopbackHost(h);
  const patternNoPort = p.includes(":") && !p.includes("]") && p.split(":").length === 2 ? p.slice(0, p.lastIndexOf(":")) : p;
  if (patternNoPort.startsWith("*.")) {
    const suffix = patternNoPort.slice(2);
    return h === suffix || h.endsWith(`.${suffix}`);
  }
  if (patternNoPort.startsWith(".")) {
    const suffix = patternNoPort.slice(1);
    return h === suffix || h.endsWith(`.${suffix}`);
  }
  if (patternNoPort.includes("*")) {
    const escaped = patternNoPort.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`, "i").test(h);
  }
  return h === patternNoPort || h.endsWith(`.${patternNoPort}`);
}

export function isLocalOrBypassHost(hostname: string, bypassHosts: readonly string[]): boolean {
  if (!hostname) return true;
  if (isPrivateOrLoopbackHost(hostname)) return true;
  for (const entry of bypassHosts) {
    if (matchesHostPattern(hostname, entry)) return true;
  }
  return false;
}

export function classifyHostRegion(hostname?: string, providerId?: string): "domestic" | "overseas" | "unknown" {
  const pid = providerId?.trim().toLowerCase();
  if (pid) {
    if (DOMESTIC_DIRECT_PROVIDERS.has(pid)) return "domestic";
    if (OVERSEAS_PROXY_PROVIDERS.has(pid)) return "overseas";
  }
  const h = hostname ? stripBrackets(hostname.trim().toLowerCase()) : "";
  if (h) {
    if (DOMESTIC_DIRECT_HOST_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`))) return "domestic";
    if (OVERSEAS_PROXY_HOST_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`))) return "overseas";
    if (h.endsWith(".cn")) return "domestic";
  }
  return "unknown";
}

function normalizeProxyEntry(raw: string, defaultScheme = "http"): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `${defaultScheme}://${trimmed}`;
  try {
    return sanitizeProxyUrl(withScheme);
  } catch {
    return undefined;
  }
}

/** 解析 Windows `reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"` 输出。 */
export function parseWindowsInternetSettingsOutput(stdout: string, now = Date.now()): SystemProxySnapshot {
  const values = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_]+)\s+REG_[A-Z0-9_]+\s+(.*)$/.exec(line);
    if (m) values.set(m[1]!, (m[2] ?? "").trim());
  }
  const enableRaw = values.get("ProxyEnable") ?? "0x0";
  const enabled = enableRaw === "1" || /^0x0*[1-9a-f]/i.test(enableRaw);
  const serverRaw = (values.get("ProxyServer") ?? "").trim();
  const overrideRaw = (values.get("ProxyOverride") ?? "").trim();
  const pacUrl = (values.get("AutoConfigURL") ?? "").trim() || undefined;
  const bypassList = overrideRaw
    ? overrideRaw.split(/[;,\s]+/).map((s) => s.trim()).filter(Boolean)
    : [];

  let httpProxy: string | undefined;
  let httpsProxy: string | undefined;
  let socksProxy: string | undefined;

  if (serverRaw) {
    if (serverRaw.includes("=")) {
      for (const part of serverRaw.split(";")) {
        const idx = part.indexOf("=");
        if (idx === -1) continue;
        const proto = part.slice(0, idx).trim().toLowerCase();
        const addr = part.slice(idx + 1).trim();
        if (proto === "http") httpProxy = normalizeProxyEntry(addr, "http");
        else if (proto === "https") httpsProxy = normalizeProxyEntry(addr, "http");
        else if (proto === "socks" || proto === "socks5") socksProxy = normalizeProxyEntry(addr, "socks5");
      }
    } else {
      const normalized = normalizeProxyEntry(serverRaw, "http");
      httpProxy = normalized;
      httpsProxy = normalized;
    }
  }

  const proxyUrl = enabled ? (httpsProxy ?? httpProxy ?? socksProxy) : undefined;
  return {
    enabled: Boolean(enabled && proxyUrl),
    proxyUrl,
    httpProxy,
    httpsProxy,
    socksProxy,
    bypassList,
    pacUrl,
    source: enabled && proxyUrl ? "windows_registry" : "none",
    detectedAt: now,
  };
}

/** 解析 macOS `scutil --proxy` 输出。 */
export function parseMacOsScutilProxyOutput(stdout: string, now = Date.now()): SystemProxySnapshot {
  const map = new Map<string, string>();
  const bypassList: string[] = [];
  let inExceptions = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (/ExceptionsList\s*:\s*<array>/.test(line)) {
      inExceptions = true;
      continue;
    }
    if (inExceptions) {
      if (line.trim() === "}") {
        inExceptions = false;
        continue;
      }
      const em = /^\s*\d+\s*:\s*(.+)$/.exec(line);
      if (em) bypassList.push(em[1]!.trim());
      continue;
    }
    const m = /^\s*([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line);
    if (m) map.set(m[1]!, m[2]!.trim());
  }
  const httpsProxy = map.get("HTTPSEnable") === "1" && map.get("HTTPSProxy") && map.get("HTTPSPort")
    ? normalizeProxyEntry(`${map.get("HTTPSProxy")}:${map.get("HTTPSPort")}`, "http")
    : undefined;
  const httpProxy = map.get("HTTPEnable") === "1" && map.get("HTTPProxy") && map.get("HTTPPort")
    ? normalizeProxyEntry(`${map.get("HTTPProxy")}:${map.get("HTTPPort")}`, "http")
    : undefined;
  const socksProxy = map.get("SOCKSEnable") === "1" && map.get("SOCKSProxy") && map.get("SOCKSPort")
    ? normalizeProxyEntry(`${map.get("SOCKSProxy")}:${map.get("SOCKSPort")}`, "socks5")
    : undefined;
  const pacUrl = map.get("ProxyAutoConfigEnable") === "1" ? map.get("ProxyAutoConfigURLString") : undefined;
  const proxyUrl = httpsProxy ?? httpProxy ?? socksProxy;
  return {
    enabled: Boolean(proxyUrl),
    proxyUrl,
    httpProxy,
    httpsProxy,
    socksProxy,
    bypassList,
    pacUrl,
    source: proxyUrl ? "macos_scutil" : "none",
    detectedAt: now,
  };
}

export function detectEnvProxy(env: NodeJS.ProcessEnv = process.env, now = Date.now()): SystemProxySnapshot | undefined {
  const httpsRaw = env.HTTPS_PROXY || env.https_proxy;
  const httpRaw = env.HTTP_PROXY || env.http_proxy;
  const allRaw = env.ALL_PROXY || env.all_proxy;
  const noProxyRaw = env.NO_PROXY || env.no_proxy || "";
  const httpsProxy = httpsRaw ? normalizeProxyEntry(httpsRaw, "http") : undefined;
  const httpProxy = httpRaw ? normalizeProxyEntry(httpRaw, "http") : undefined;
  const allProxy = allRaw ? normalizeProxyEntry(allRaw, "http") : undefined;
  const proxyUrl = httpsProxy ?? httpProxy ?? allProxy;
  if (!proxyUrl) return undefined;
  return {
    enabled: true,
    proxyUrl,
    httpProxy: httpProxy ?? allProxy,
    httpsProxy: httpsProxy ?? allProxy,
    socksProxy: allProxy?.startsWith("socks") ? allProxy : undefined,
    bypassList: noProxyRaw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean),
    source: "env",
    detectedAt: now,
  };
}

export async function detectSystemProxy(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => number;
}): Promise<SystemProxySnapshot> {
  const now = options?.now?.() ?? Date.now();
  const envDetected = detectEnvProxy(options?.env ?? process.env, now);
  if (envDetected) return envDetected;

  const platform = options?.platform ?? process.platform;
  if (platform === "win32") {
    try {
      const { stdout } = await execFileAsync(
        "reg",
        ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
        { timeout: 1500, windowsHide: true },
      );
      return parseWindowsInternetSettingsOutput(stdout, now);
    } catch (err) {
      return {
        enabled: false,
        bypassList: [],
        source: "none",
        detectedAt: now,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  if (platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("scutil", ["--proxy"], { timeout: 1500 });
      return parseMacOsScutilProxyOutput(stdout, now);
    } catch (err) {
      return {
        enabled: false,
        bypassList: [],
        source: "none",
        detectedAt: now,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return {
    enabled: false,
    bypassList: [],
    source: "none",
    detectedAt: now,
  };
}

// ═══════════════════════════════════════════════════════════
// 纯 Node.js HTTP / HTTPS CONNECT / SOCKS5 流式 Proxy Fetch
// ═══════════════════════════════════════════════════════════

export function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
  return `Basic ${Buffer.from(creds, "utf8").toString("base64")}`;
}

export async function openHttpConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolveSocket, rejectSocket) => {
    if (signal?.aborted) {
      rejectSocket(new Error("Request aborted before proxy tunnel"));
      return;
    }
    const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === "https:" ? 443 : 80);
    const proxyHeaders: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
      "Proxy-Connection": "Keep-Alive",
    };
    const auth = buildProxyAuthHeader(proxyUrl);
    if (auth) proxyHeaders["Proxy-Authorization"] = auth;

    const reqLib = proxyUrl.protocol === "https:" ? https : http;
    const req = reqLib.request({
      host: stripBrackets(proxyUrl.hostname),
      port: proxyPort,
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers: proxyHeaders,
    });

    const onAbort = () => {
      req.destroy(new Error("Request aborted during proxy CONNECT"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.once("connect", (res, socket, head) => {
      signal?.removeEventListener("abort", onAbort);
      if (res.statusCode !== 200) {
        socket.destroy();
        rejectSocket(new Error(`HTTP 代理 CONNECT 隧道建立失败（HTTP ${res.statusCode ?? 0}）`));
        return;
      }
      if (head && head.length > 0) socket.unshift(head);
      resolveSocket(socket);
    });
    req.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      rejectSocket(err);
    });
    req.end();
  });
}

async function readExactBytes(socket: net.Socket, length: number, signal?: AbortSignal): Promise<Buffer> {
  return new Promise<Buffer>((resolveBuf, rejectBuf) => {
    const chunks: Buffer[] = [];
    let received = 0;

    const cleanup = () => {
      socket.off("readable", onReadable);
      socket.off("error", onError);
      socket.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      socket.destroy();
      rejectBuf(new Error("SOCKS5 handshake aborted"));
    };
    const onError = (err: Error) => {
      cleanup();
      rejectBuf(err);
    };
    const onClose = () => {
      cleanup();
      rejectBuf(new Error("SOCKS5 proxy closed connection unexpectedly"));
    };
    const onReadable = () => {
      while (received < length) {
        const remaining = length - received;
        const chunk = socket.read(remaining) as Buffer | null;
        if (!chunk) {
          const anyChunk = socket.read() as Buffer | null;
          if (!anyChunk) break;
          chunks.push(anyChunk);
          received += anyChunk.length;
        } else {
          chunks.push(chunk);
          received += chunk.length;
        }
      }
      if (received >= length) {
        cleanup();
        const combined = Buffer.concat(chunks);
        const result = combined.subarray(0, length);
        const leftover = combined.subarray(length);
        if (leftover.length > 0) socket.unshift(leftover);
        resolveBuf(result);
      }
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("readable", onReadable);
    socket.once("error", onError);
    socket.once("close", onClose);
    onReadable();
  });
}

export async function openSocks5Tunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  const proxyPort = Number(proxyUrl.port) || 1080;
  const socket = await new Promise<net.Socket>((resolveConn, rejectConn) => {
    if (signal?.aborted) {
      rejectConn(new Error("Request aborted before SOCKS5 connect"));
      return;
    }
    const s = net.connect({ host: stripBrackets(proxyUrl.hostname), port: proxyPort });
    const onAbort = () => {
      s.destroy();
      rejectConn(new Error("SOCKS5 connect aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    s.once("connect", () => {
      signal?.removeEventListener("abort", onAbort);
      resolveConn(s);
    });
    s.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      rejectConn(err);
    });
  });

  try {
    const hasAuth = Boolean(proxyUrl.username || proxyUrl.password);
    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const greet = await readExactBytes(socket, 2, signal);
    if (greet[0] !== 0x05) throw new Error(`SOCKS5 代理版本异常：${greet[0]}`);
    if (greet[1] === 0xff) throw new Error("SOCKS5 代理拒绝认证方式");

    if (greet[1] === 0x02) {
      const user = Buffer.from(decodeURIComponent(proxyUrl.username), "utf8");
      const pass = Buffer.from(decodeURIComponent(proxyUrl.password), "utf8");
      const authBuf = Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]);
      socket.write(authBuf);
      const authReply = await readExactBytes(socket, 2, signal);
      if (authReply[1] !== 0x00) throw new Error("SOCKS5 代理用户名/密码认证失败");
    }

    const hostBuf = Buffer.from(targetHost, "utf8");
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    const reqBuf = Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]);
    socket.write(reqBuf);

    const head = await readExactBytes(socket, 4, signal);
    if (head[0] !== 0x05 || head[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT 失败（错误码 0x${head[1]!.toString(16)}）`);
    }
    const atyp = head[3];
    if (atyp === 0x01) {
      await readExactBytes(socket, 6, signal);
    } else if (atyp === 0x03) {
      const lenBuf = await readExactBytes(socket, 1, signal);
      await readExactBytes(socket, lenBuf[0]! + 2, signal);
    } else if (atyp === 0x04) {
      await readExactBytes(socket, 18, signal);
    }
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

async function normalizeRequestBody(body: RequestInit["body"]): Promise<Buffer | undefined> {
  if (body == null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return Buffer.from(await body.arrayBuffer());
  }
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  return Buffer.from(String(body), "utf8");
}

function headersToRecord(input?: RequestInit["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  const h = new Headers(input);
  h.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/** 通过指定 HTTP / HTTPS / SOCKS5 代理执行标准流式 Web Fetch（SSE 原生流式）。 */
export async function fetchViaProxy(
  input: string | URL | Request,
  init: RequestInit | undefined,
  proxyUrlRaw: string,
  redirectDepth = 0,
): Promise<Response> {
  const proxyUrl = new URL(sanitizeProxyUrl(proxyUrlRaw));
  const reqObj = typeof Request !== "undefined" && input instanceof Request ? input : undefined;
  const targetUrlStr = reqObj ? reqObj.url : input instanceof URL ? input.toString() : String(input);
  const targetUrl = new URL(targetUrlStr);
  const method = (init?.method ?? reqObj?.method ?? "GET").toUpperCase();
  const signal = init?.signal ?? reqObj?.signal ?? undefined;
  const redirectMode = init?.redirect ?? reqObj?.redirect ?? "follow";

  const headers: Record<string, string> = {
    ...(reqObj ? headersToRecord(reqObj.headers) : {}),
    ...(init?.headers ? headersToRecord(init.headers) : {}),
  };
  if (!Object.keys(headers).some((k) => k.toLowerCase() === "host")) {
    headers["host"] = targetUrl.host;
  }

  let bodyBuf: Buffer | undefined;
  if (init?.body !== undefined) {
    bodyBuf = await normalizeRequestBody(init.body);
  } else if (reqObj && method !== "GET" && method !== "HEAD") {
    const cloned = reqObj.clone();
    const ab = await cloned.arrayBuffer();
    if (ab.byteLength > 0) bodyBuf = Buffer.from(ab);
  }
  if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
    headers["content-length"] = String(bodyBuf.byteLength);
  }

  const isHttpsTarget = targetUrl.protocol === "https:";
  const targetHost = stripBrackets(targetUrl.hostname);
  const targetPort = Number(targetUrl.port) || (isHttpsTarget ? 443 : 80);
  const isSocks = proxyUrl.protocol.startsWith("socks");

  const executeSingle = async (): Promise<http.IncomingMessage> => {
    if (isSocks) {
      const rawSocket = await openSocks5Tunnel(proxyUrl, targetHost, targetPort, signal);
      const streamSocket = isHttpsTarget
        ? tls.connect({ socket: rawSocket, servername: net.isIP(targetHost) ? undefined : targetHost })
        : rawSocket;
      const destroySockets = (): void => {
        if (streamSocket !== rawSocket && !streamSocket.destroyed) streamSocket.destroy();
        if (!rawSocket.destroyed) rawSocket.destroy();
      };
      const lib = isHttpsTarget ? https : http;
      const customAgent = new lib.Agent({ keepAlive: false });
      (customAgent as unknown as { createConnection: () => net.Socket }).createConnection = () => streamSocket;
      return new Promise<http.IncomingMessage>((resolveRes, rejectRes) => {
        let settled = false;
        const fail = (err: Error): void => {
          destroySockets();
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          rejectRes(err);
        };
        const onAbort = (): void => {
          const err = new Error("The operation was aborted.");
          req.destroy(err);
          fail(err);
        };
        rawSocket.on("error", fail);
        if (streamSocket !== rawSocket) {
          streamSocket.on("error", fail);
          streamSocket.once("close", () => {
            if (!rawSocket.destroyed) rawSocket.destroy();
          });
        }
        const req = lib.request(
          {
            agent: customAgent,
            method,
            host: targetHost,
            port: targetPort,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            headers: { connection: "close", ...headers },
          },
          (res) => {
            if (settled) {
              res.destroy();
              destroySockets();
              return;
            }
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            resolveRes(res);
          },
        );
        signal?.addEventListener("abort", onAbort, { once: true });
        req.once("error", fail);
        if (bodyBuf) req.write(bodyBuf);
        req.end();
      });
    }

    if (isHttpsTarget) {
      const tunnelSocket = await openHttpConnectTunnel(proxyUrl, targetHost, targetPort, signal);
      const tlsSocket = tls.connect({
        socket: tunnelSocket,
        servername: net.isIP(targetHost) ? undefined : targetHost,
      });
      const destroySockets = (): void => {
        if (!tlsSocket.destroyed) tlsSocket.destroy();
        if (!tunnelSocket.destroyed) tunnelSocket.destroy();
      };
      const customAgent = new https.Agent({ keepAlive: false });
      (customAgent as unknown as { createConnection: () => net.Socket }).createConnection = () => tlsSocket;
      return new Promise<http.IncomingMessage>((resolveRes, rejectRes) => {
        let settled = false;
        const fail = (err: Error): void => {
          destroySockets();
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          rejectRes(err);
        };
        const onAbort = (): void => {
          const err = new Error("The operation was aborted.");
          req.destroy(err);
          fail(err);
        };
        tunnelSocket.on("error", fail);
        tlsSocket.on("error", fail);
        tlsSocket.once("close", () => {
          if (!tunnelSocket.destroyed) tunnelSocket.destroy();
        });
        const req = https.request(
          {
            agent: customAgent,
            method,
            host: targetHost,
            port: targetPort,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            headers: { connection: "close", ...headers },
          },
          (res) => {
            if (settled) {
              res.destroy();
              destroySockets();
              return;
            }
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            resolveRes(res);
          },
        );
        signal?.addEventListener("abort", onAbort, { once: true });
        req.once("error", fail);
        if (bodyBuf) req.write(bodyBuf);
        req.end();
      });
    }

    // Plain HTTP over HTTP/HTTPS proxy: send full absolute URL as request path
    const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === "https:" ? 443 : 80);
    const reqHeaders = { ...headers };
    const auth = buildProxyAuthHeader(proxyUrl);
    if (auth) reqHeaders["proxy-authorization"] = auth;
    const lib = proxyUrl.protocol === "https:" ? https : http;
    return new Promise<http.IncomingMessage>((resolveRes, rejectRes) => {
      const req = lib.request(
        {
          agent: false,
          method,
          host: stripBrackets(proxyUrl.hostname),
          port: proxyPort,
          path: targetUrl.toString(),
          headers: { connection: "close", ...reqHeaders },
        },
        resolveRes,
      );
      const onAbort = () => req.destroy(new Error("The operation was aborted."));
      signal?.addEventListener("abort", onAbort, { once: true });
      req.once("response", () => signal?.removeEventListener("abort", onAbort));
      req.once("error", (err) => {
        signal?.removeEventListener("abort", onAbort);
        rejectRes(err);
      });
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  };

  const incoming = await executeSingle();
  const status = incoming.statusCode ?? 200;

  if (
    redirectMode === "follow" &&
    [301, 302, 303, 307, 308].includes(status) &&
    incoming.headers.location &&
    redirectDepth < 10
  ) {
    incoming.resume();
    const nextParsed = new URL(incoming.headers.location, targetUrl);
    const nextUrl = nextParsed.toString();
    const nextMethod = status === 303 || ((status === 301 || status === 302) && method === "POST") ? "GET" : method;
    const isCrossOrigin = nextParsed.origin !== targetUrl.origin;
    const crossOriginStrip = new Set([
      "authorization",
      "cookie",
      "proxy-authorization",
      "x-api-key",
      "host",
    ]);
    const nextHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      const lower = k.toLowerCase();
      if (lower === "host") continue;
      if (isCrossOrigin && crossOriginStrip.has(lower)) continue;
      if (nextMethod === "GET" && (lower === "content-length" || lower === "content-type")) continue;
      nextHeaders[k] = v;
    }
    return fetchViaProxy(
      nextUrl,
      {
        ...init,
        headers: nextHeaders,
        method: nextMethod,
        body: nextMethod === "GET" ? undefined : init?.body,
      },
      proxyUrlRaw,
      redirectDepth + 1,
    );
  }

  const resHeaders = new Headers();
  for (const [k, v] of Object.entries(incoming.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) resHeaders.append(k, item);
    } else {
      resHeaders.set(k, v);
    }
  }

  const nullBodyStatus = status === 204 || status === 205 || status === 304 || method === "HEAD";
  const encoding = (incoming.headers["content-encoding"] ?? "").toLowerCase().trim();
  let zlibStream: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | undefined;
  let bodyStreamNode: NodeJS.ReadableStream = incoming;
  if (!nullBodyStatus) {
    if (encoding === "gzip" || encoding === "x-gzip") {
      zlibStream = zlib.createGunzip();
      bodyStreamNode = incoming.pipe(zlibStream);
      resHeaders.delete("content-encoding");
      resHeaders.delete("content-length");
    } else if (encoding === "deflate") {
      zlibStream = zlib.createInflate();
      bodyStreamNode = incoming.pipe(zlibStream);
      resHeaders.delete("content-encoding");
      resHeaders.delete("content-length");
    } else if (encoding === "br") {
      zlibStream = zlib.createBrotliDecompress();
      bodyStreamNode = incoming.pipe(zlibStream);
      resHeaders.delete("content-encoding");
      resHeaders.delete("content-length");
    }
  }

  const destroyResponseStreams = (): void => {
    if (zlibStream && !zlibStream.destroyed) zlibStream.destroy();
    if (!incoming.destroyed) incoming.destroy();
    if (incoming.socket && !incoming.socket.destroyed) incoming.socket.destroy();
  };

  let webBody: ReadableStream<Uint8Array> | null = null;
  if (nullBodyStatus) {
    incoming.resume();
  } else {
    let onAbortRef: (() => void) | undefined;
    webBody = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const onData = (chunk: Buffer | string) => {
          if (closed) return;
          controller.enqueue(typeof chunk === "string" ? Buffer.from(chunk) : new Uint8Array(chunk));
        };
        const onEnd = () => {
          if (closed) return;
          closed = true;
          if (onAbortRef) signal?.removeEventListener("abort", onAbortRef);
          try { controller.close(); } catch { /* ignore */ }
        };
        const onError = (err: Error) => {
          if (closed) return;
          closed = true;
          if (onAbortRef) signal?.removeEventListener("abort", onAbortRef);
          destroyResponseStreams();
          try { controller.error(err); } catch { /* ignore */ }
        };
        onAbortRef = () => {
          if (closed) return;
          closed = true;
          destroyResponseStreams();
          try { controller.error(new Error("The operation was aborted.")); } catch { /* ignore */ }
        };
        bodyStreamNode.on("data", onData);
        bodyStreamNode.once("end", onEnd);
        bodyStreamNode.once("error", onError);
        if (zlibStream) {
          incoming.once("error", onError);
        }
        if (signal?.aborted) {
          onAbortRef();
        } else {
          signal?.addEventListener("abort", onAbortRef, { once: true });
        }
      },
      cancel() {
        if (onAbortRef) signal?.removeEventListener("abort", onAbortRef);
        destroyResponseStreams();
      },
    });
  }

  return new Response(webBody, {
    status,
    statusText: incoming.statusMessage ?? "",
    headers: resHeaders,
  });
}

// ═══════════════════════════════════════════════════════════
// CalciteNetworkProxyRouter
// ═══════════════════════════════════════════════════════════

export interface CalciteNetworkProxyRouterOptions {
  agentDir: string;
  /** 注入系统代理探测（测试用，避免依赖宿主注册表）。 */
  systemProxyDetector?: () => Promise<SystemProxySnapshot>;
  /** 注入宿主机 TUN 探测（测试用）。 */
  tunDetector?: () => HostTunSnapshot;
  /** 注入订阅拉取（测试用）。 */
  fetchSubscription?: (url: string) => Promise<string>;
  /** 注入时间源。 */
  now?: () => number;
  /** 是否注册为全局默认 fetch 拦截器（默认 true）。 */
  installGlobalFetch?: boolean;
}

export interface NetworkProxyConfigPatch {
  followSystemProxy?: boolean;
  mode?: ProxyGlobalMode;
  customProxyUrl?: string | null;
  bypassHosts?: string[];
  rules?: NetworkProxyRule[];
  smartLatencyDeltaMs?: number;
  clearProbeCache?: boolean;
  scopes?: Partial<ProxyScopeConfig>;
  autoYieldOnTun?: boolean;
  builtinSmartRouting?: boolean;
  builtinCorePath?: string | null;
}

export interface BrowserProxySyncTarget {
  /** `gateway`: 走方解石回环网关；`direct`: 强制直连（不开代理）；`system`: 放手由系统决定（取消勾选浏览器作用域）。 */
  mode: "gateway" | "direct" | "system";
  proxyRules?: string;
  proxyBypassRules?: string;
}

export function defaultNetworkProxyConfig(): NetworkProxyConfig {
  return {
    schemaVersion: 1,
    followSystemProxy: true,
    mode: "smart",
    bypassHosts: [...DEFAULT_BYPASS_HOSTS],
    rules: [],
    smartLatencyDeltaMs: DEFAULT_SMART_LATENCY_DELTA_MS,
    probeCache: {},
    scopes: { ...DEFAULT_PROXY_SCOPES },
    autoYieldOnTun: true,
    builtinSmartRouting: true,
  };
}

export class CalciteNetworkProxyRouter {
  private readonly configFile: string;
  private readonly detector: () => Promise<SystemProxySnapshot>;
  private readonly tunDetector: () => HostTunSnapshot;
  private readonly now: () => number;
  private config: NetworkProxyConfig = defaultNetworkProxyConfig();
  private systemProxy: SystemProxySnapshot = {
    enabled: false,
    bypassList: [],
    source: "none",
    detectedAt: 0,
  };
  private tunSnapshot: HostTunSnapshot = {
    active: false,
    interfaces: [],
    detectedAt: 0,
  };
  private systemProxyTtlMs = 15_000;
  /** host -> providerId 反查表（由 ModelService 同步已知 Provider baseUrl）。 */
  private hostToProvider = new Map<string, string>();
  private providerToEndpoint = new Map<string, string>();
  private previousDefaultRouter: CalciteNetworkProxyRouter | null = null;
  private installedAsGlobal = false;
  private readonly localGateway: LocalLoopbackProxyGateway;
  private readonly builtinTunnel: SubscriptionTunnelManager;
  private readonly listeners = new Set<() => void>();

  constructor(opts: CalciteNetworkProxyRouterOptions) {
    this.configFile = resolve(opts.agentDir, "network-proxy.json");
    this.detector = opts.systemProxyDetector ?? (() => detectSystemProxy());
    this.tunDetector = opts.tunDetector ?? (() => detectHostTun({ now: this.now }));
    this.now = opts.now ?? (() => Date.now());
    this.loadConfig();
    this.tunSnapshot = this.tunDetector();
    this.localGateway = new LocalLoopbackProxyGateway({
      resolveRoute: (targetUrl) => this.resolveRoute(targetUrl),
      getUpstreamProxyUrl: () => this.getActiveProxyUrlRaw(),
    });
    this.builtinTunnel = new SubscriptionTunnelManager({
      agentDir: opts.agentDir,
      now: this.now,
      directFetch: getNativeFetch(),
      getCustomCorePath: () => this.config.builtinCorePath,
      onCustomCorePathChange: (nextPath) => {
        if (nextPath) this.config.builtinCorePath = nextPath;
        else delete this.config.builtinCorePath;
        this.persistConfig();
      },
      onRuntimeChange: () => {
        this.emitChange();
      },
      fetchSubscription: opts.fetchSubscription ?? ((url) => this.fetchSubscriptionWithFallback(url)),
    });
    if (opts.installGlobalFetch !== false) {
      this.installGlobalFetchInterceptor();
    }
  }

  private emitChange(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        /* ignore listener errors */
      }
    }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private async fetchSubscriptionWithFallback(url: string): Promise<string> {
    const headers = {
      "User-Agent": "clash-verge/v2.0.0 mihomo/1.19",
      Accept: "*/*",
    };
    const nativeFetch = getNativeFetch();
    // 1. 优先尝试当前存活的内置隧道或系统代理（若国内直连被墙，先走可用代理更快）
    const activeBuiltin = this.builtinTunnel.getActiveProxyUrlRaw();
    const fallbackProxy = activeBuiltin ?? (this.systemProxy.enabled ? this.systemProxy.proxyUrl : undefined);
    try {
      const res = await nativeFetch(url, { headers, signal: AbortSignal.timeout(8_000) });
      if (res.ok) return await res.text();
      if (!fallbackProxy) throw new Error(`拉取订阅失败（HTTP ${res.status}）`);
    } catch (directErr) {
      if (!fallbackProxy) {
        throw directErr instanceof Error ? directErr : new Error(String(directErr));
      }
    }
    const viaProxy = await fetchViaProxy(url, { headers }, fallbackProxy!);
    if (!viaProxy.ok) {
      throw new Error(`通过代理拉取订阅失败（HTTP ${viaProxy.status}）`);
    }
    return await viaProxy.text();
  }

  private loadConfig(): void {
    if (!existsSync(this.configFile)) {
      this.config = defaultNetworkProxyConfig();
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.configFile, "utf8")) as Partial<NetworkProxyConfig>;
      const mode: ProxyGlobalMode =
        parsed.mode === "direct" ||
        parsed.mode === "system" ||
        parsed.mode === "custom" ||
        parsed.mode === "builtin" ||
        parsed.mode === "smart"
          ? parsed.mode
          : "smart";
      this.config = {
        schemaVersion: 1,
        followSystemProxy: parsed.followSystemProxy !== false,
        mode,
        ...(typeof parsed.customProxyUrl === "string" && parsed.customProxyUrl.trim()
          ? { customProxyUrl: sanitizeProxyUrl(parsed.customProxyUrl) }
          : {}),
        bypassHosts: Array.isArray(parsed.bypassHosts)
          ? parsed.bypassHosts.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          : [...DEFAULT_BYPASS_HOSTS],
        rules: Array.isArray(parsed.rules)
          ? parsed.rules
              .filter(
                (r): r is NetworkProxyRule =>
                  r !== null &&
                  typeof r === "object" &&
                  typeof r.target === "string" &&
                  r.target.trim().length > 0 &&
                  (r.scope === "provider" || r.scope === "model" || r.scope === "host") &&
                  (r.route === "auto" || r.route === "direct" || r.route === "proxy"),
              )
              .map((r) => ({
                target: r.target.trim(),
                scope: r.scope,
                route: r.route,
                ...(typeof r.note === "string" && r.note.trim() ? { note: r.note.trim() } : {}),
                updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : this.now(),
              }))
          : [],
        smartLatencyDeltaMs:
          typeof parsed.smartLatencyDeltaMs === "number" && parsed.smartLatencyDeltaMs >= 0
            ? parsed.smartLatencyDeltaMs
            : DEFAULT_SMART_LATENCY_DELTA_MS,
        probeCache:
          parsed.probeCache && typeof parsed.probeCache === "object" && !Array.isArray(parsed.probeCache)
            ? parsed.probeCache
            : {},
        scopes: normalizeProxyScopes(parsed.scopes),
        autoYieldOnTun: parsed.autoYieldOnTun !== false,
        builtinSmartRouting: parsed.builtinSmartRouting !== false,
        ...(typeof parsed.builtinCorePath === "string" && parsed.builtinCorePath.trim()
          ? { builtinCorePath: parsed.builtinCorePath.trim() }
          : {}),
      };
    } catch {
      this.config = defaultNetworkProxyConfig();
    }
  }

  private persistConfig(): void {
    atomicWriteFile(this.configFile, JSON.stringify(this.config, null, 2), 0o600);
  }

  /** 注册 Provider 端点映射（用于无 AsyncLocalStorage 上下文时从 URL 反查 providerId）。 */
  registerProviderEndpoints(entries: ReadonlyArray<{ id: string; baseUrl?: string }>): void {
    this.hostToProvider.clear();
    this.providerToEndpoint.clear();
    for (const entry of entries) {
      if (!entry.baseUrl) continue;
      this.providerToEndpoint.set(entry.id, entry.baseUrl);
      try {
        const host = stripBrackets(new URL(entry.baseUrl).hostname.toLowerCase());
        if (host && !this.hostToProvider.has(host)) {
          this.hostToProvider.set(host, entry.id);
        }
      } catch {
        /* ignore invalid url */
      }
    }
  }

  getConfig(): NetworkProxyConfig {
    return structuredClone(this.config);
  }

  getSystemProxySnapshot(): SystemProxySnapshot {
    return structuredClone(this.systemProxy);
  }

  getTunSnapshot(): HostTunSnapshot {
    return structuredClone(this.tunSnapshot);
  }

  getGatewaySnapshot(): LocalProxyGatewaySnapshot {
    return this.localGateway.getSnapshot();
  }

  getBuiltinTunnelManager(): SubscriptionTunnelManager {
    return this.builtinTunnel;
  }

  async startLocalGateway(): Promise<LocalProxyGatewaySnapshot> {
    const snap = await this.localGateway.start();
    this.emitChange();
    return snap;
  }

  isYieldedByTun(): boolean {
    return this.config.mode === "builtin" && this.config.autoYieldOnTun !== false && this.tunSnapshot.active;
  }

  async syncBuiltinTunnelRuntime(): Promise<void> {
    await this.builtinTunnel.syncRuntime({
      shouldRun: this.config.mode === "builtin",
      yieldedByTun: this.isYieldedByTun(),
    });
  }

  async detectBuiltinCore(scanHostCandidates = true): Promise<BuiltinTunnelCoreStatus> {
    return this.builtinTunnel.detectCore(scanHostCandidates);
  }

  async refreshSystemProxy(force = true): Promise<SystemProxySnapshot> {
    if (!force && this.systemProxy.detectedAt > 0 && this.now() - this.systemProxy.detectedAt < this.systemProxyTtlMs) {
      return this.getSystemProxySnapshot();
    }
    this.systemProxy = await this.detector();
    this.tunSnapshot = this.tunDetector();
    if (this.config.mode === "builtin") {
      await this.syncBuiltinTunnelRuntime();
    }
    this.emitChange();
    return this.getSystemProxySnapshot();
  }

  /** 为内置终端 / 脚本节点 / 本地 MCP 子进程构造应用级本地代理环境变量（始终指向固定回环网关端口）。 */
  getSubprocessProxyEnv(scope: "terminal" | "scripts"): Record<string, string> {
    const scopes = normalizeProxyScopes(this.config.scopes);
    if (!scopes[scope]) return {};
    if (this.config.mode === "direct") return {};
    const gatewayUrl = this.localGateway.getProxyUrl();
    if (!gatewayUrl) return {};
    const combinedBypass = [...this.config.bypassHosts, ...this.systemProxy.bypassList];
    return buildSubprocessProxyEnv(gatewayUrl, combinedBypass);
  }

  /** 为 Electron 内置浏览器独立分区 `persist:calcite-browser` 计算代理配置。 */
  getBrowserProxyConfig(): BrowserProxySyncTarget {
    const scopes = normalizeProxyScopes(this.config.scopes);
    if (!scopes.browser) {
      return { mode: "system" };
    }
    if (this.config.mode === "direct") {
      return { mode: "direct" };
    }
    const gatewayUrl = this.localGateway.getProxyUrl();
    if (!gatewayUrl) {
      return { mode: "system" };
    }
    const combinedBypass = [...this.config.bypassHosts, ...this.systemProxy.bypassList];
    return {
      mode: "gateway",
      proxyRules: gatewayUrl,
      proxyBypassRules: buildElectronBypassRules(combinedBypass),
    };
  }

  /** 获取当前可用的真实上游代理地址（不脱敏，仅供内部建立连接使用）。 */
  getActiveProxyUrlRaw(): string | undefined {
    if (this.config.mode === "direct") {
      return undefined;
    }
    if (this.config.mode === "builtin") {
      if (this.isYieldedByTun()) return undefined;
      return this.builtinTunnel.getActiveProxyUrlRaw();
    }
    if (this.config.mode === "custom") {
      return this.config.customProxyUrl;
    }
    if (this.config.followSystemProxy && this.systemProxy.enabled && this.systemProxy.proxyUrl) {
      return this.systemProxy.proxyUrl;
    }
    if (this.config.customProxyUrl) {
      return this.config.customProxyUrl;
    }
    return undefined;
  }

  updateConfig(patch: NetworkProxyConfigPatch): NetworkProxyConfig {
    if (typeof patch.followSystemProxy === "boolean") {
      this.config.followSystemProxy = patch.followSystemProxy;
    }
    if (patch.mode !== undefined) {
      if (!["smart", "system", "custom", "builtin", "direct"].includes(patch.mode)) {
        throw new Error(`非法代理模式：${String(patch.mode)}`);
      }
      this.config.mode = patch.mode;
    }
    if (patch.customProxyUrl !== undefined) {
      if (patch.customProxyUrl === null || patch.customProxyUrl.trim() === "") {
        delete this.config.customProxyUrl;
      } else {
        this.config.customProxyUrl = sanitizeProxyUrl(patch.customProxyUrl);
      }
    }
    if (patch.bypassHosts !== undefined) {
      if (!Array.isArray(patch.bypassHosts)) throw new Error("bypassHosts 必须是字符串数组");
      this.config.bypassHosts = [...new Set(patch.bypassHosts.map((s) => s.trim()).filter(Boolean))];
    }
    if (patch.scopes !== undefined && patch.scopes && typeof patch.scopes === "object") {
      this.config.scopes = normalizeProxyScopes({
        ...normalizeProxyScopes(this.config.scopes),
        ...patch.scopes,
      });
    }
    if (typeof patch.autoYieldOnTun === "boolean") {
      this.config.autoYieldOnTun = patch.autoYieldOnTun;
    }
    if (typeof patch.builtinSmartRouting === "boolean") {
      this.config.builtinSmartRouting = patch.builtinSmartRouting;
    }
    if (patch.builtinCorePath !== undefined) {
      if (patch.builtinCorePath === null || patch.builtinCorePath.trim() === "") {
        delete this.config.builtinCorePath;
      } else {
        this.config.builtinCorePath = patch.builtinCorePath.trim();
      }
    }
    if (patch.rules !== undefined) {
      if (!Array.isArray(patch.rules)) throw new Error("rules 必须是数组");
      const dedup = new Map<string, NetworkProxyRule>();
      for (const r of patch.rules) {
        if (!r || typeof r.target !== "string" || !r.target.trim()) continue;
        if (r.scope !== "provider" && r.scope !== "model" && r.scope !== "host") {
          throw new Error(`非法规则作用域：${String(r.scope)}`);
        }
        if (r.route !== "auto" && r.route !== "direct" && r.route !== "proxy") {
          throw new Error(`非法规则路由值：${String(r.route)}`);
        }
        const target = r.target.trim();
        const key = `${r.scope}::${target.toLowerCase()}`;
        if (r.route === "auto") {
          dedup.delete(key);
        } else {
          dedup.set(key, {
            target,
            scope: r.scope,
            route: r.route,
            ...(typeof r.note === "string" && r.note.trim() ? { note: r.note.trim() } : {}),
            updatedAt: this.now(),
          });
        }
      }
      this.config.rules = [...dedup.values()];
    }
    if (patch.smartLatencyDeltaMs !== undefined) {
      if (typeof patch.smartLatencyDeltaMs !== "number" || !Number.isFinite(patch.smartLatencyDeltaMs) || patch.smartLatencyDeltaMs < 0) {
        throw new Error("smartLatencyDeltaMs 必须为非负数字");
      }
      this.config.smartLatencyDeltaMs = Math.round(patch.smartLatencyDeltaMs);
    }
    if (patch.clearProbeCache) {
      this.config.probeCache = {};
    }
    this.persistConfig();
    this.emitChange();
    return this.getConfig();
  }

  /** 在 AsyncLocalStorage 上下文中执行回调，精确关联 providerId / modelId 到该链路的所有 fetch。 */
  runWithContext<T>(ctx: Omit<ProxyRequestContext, "router">, fn: () => T): T {
    const parent = requestContextStorage.getStore();
    return requestContextStorage.run({ ...(parent ?? {}), ...ctx, router: this }, fn);
  }

  /** 按五层优先级决策指定 URL / 渠道 / 模型的实际走法。 */
  resolveRoute(targetUrl: string, hint?: { providerId?: string; modelId?: string }): RouteDecision {
    let parsed: URL | undefined;
    try {
      parsed = new URL(targetUrl);
    } catch {
      return { route: "direct", decisionSource: "local_bypass", reason: "非 HTTP 地址默认直连" };
    }
    const hostname = stripBrackets(parsed.hostname.toLowerCase());
    const combinedBypass = [...this.config.bypassHosts, ...this.systemProxy.bypassList];
    if (isLocalOrBypassHost(hostname, combinedBypass)) {
      return { route: "direct", decisionSource: "local_bypass", reason: "本机/内网或绕过列表命中直连" };
    }

    const providerId = hint?.providerId ?? this.hostToProvider.get(hostname);
    const modelId = hint?.modelId;
    const activeProxy = this.getActiveProxyUrlRaw();

    const makeRoute = (
      desired: "direct" | "proxy",
      source: EffectiveChannelRoute["decisionSource"],
      reason: string,
    ): RouteDecision => {
      if (desired === "proxy") {
        if (!activeProxy) {
          return {
            route: "direct",
            decisionSource: "no_active_proxy",
            reason: `${reason}（但系统/自定义代理未启用，已回退直连）`,
          };
        }
        return { route: "proxy", proxyUrl: activeProxy, decisionSource: source, reason };
      }
      return { route: "direct", decisionSource: source, reason };
    };

    // 1. 模型级手动规则（最高优先级）
    if (providerId && modelId) {
      const modelKey = `${providerId}/${modelId}`.toLowerCase();
      const modelRule = this.config.rules.find(
        (r) => r.scope === "model" && r.target.toLowerCase() === modelKey && r.route !== "auto",
      );
      if (modelRule) {
        return makeRoute(
          modelRule.route as "direct" | "proxy",
          "manual_model_rule",
          modelRule.route === "proxy" ? `手动模型规则（${modelRule.target} → 代理）` : `手动模型规则（${modelRule.target} → 直连）`,
        );
      }
    }

    // 2. 提供商/渠道级手动规则
    if (providerId) {
      const providerRule = this.config.rules.find(
        (r) => r.scope === "provider" && r.target.toLowerCase() === providerId.toLowerCase() && r.route !== "auto",
      );
      if (providerRule) {
        return makeRoute(
          providerRule.route as "direct" | "proxy",
          "manual_provider_rule",
          providerRule.route === "proxy" ? `手动渠道规则（${providerId} → 代理）` : `手动渠道规则（${providerId} → 直连）`,
        );
      }
    }

    // 3. 域名级手动规则
    const hostRule = this.config.rules.find(
      (r) => r.scope === "host" && r.route !== "auto" && matchesHostPattern(hostname, r.target),
    );
    if (hostRule) {
      return makeRoute(
        hostRule.route as "direct" | "proxy",
        "manual_host_rule",
        hostRule.route === "proxy" ? `手动域名规则（${hostRule.target} → 代理）` : `手动域名规则（${hostRule.target} → 直连）`,
      );
    }

    // 4. 全局模式
    if (this.config.mode === "direct") {
      return { route: "direct", decisionSource: "global_direct", reason: "全局策略：不开代理（全部直连）" };
    }
    if (this.config.mode === "builtin") {
      if (this.isYieldedByTun()) {
        return {
          route: "direct",
          decisionSource: "tun_yield_direct",
          reason: "检测到本机 TUN，内置代理已自动退让（交由本机 TUN 转发，防双层套娃）",
        };
      }
      if (this.config.builtinSmartRouting === false) {
        return makeRoute("proxy", "global_proxy", "内置订阅代理：全部转发");
      }
      // 内置订阅代理 + 智能分流：国内渠道直连，海外渠道走内置订阅隧道
      const region = classifyHostRegion(hostname, providerId);
      if (region === "domestic") {
        return { route: "direct", decisionSource: "smart_domestic_direct", reason: "内置代理智能分流：国内渠道直连" };
      }
      return makeRoute("proxy", "global_proxy", "内置订阅代理：走内置订阅节点");
    }
    if (this.config.mode === "system" || this.config.mode === "custom") {
      const label = this.config.mode === "custom" ? "全局策略：自定义代理" : "全局策略：跟随系统代理";
      return makeRoute("proxy", "global_proxy", label);
    }

    // 5. 智能分流模式：优先用双路测速缓存，其次用内置国内外渠道画像
    const probe = providerId ? this.config.probeCache[providerId] : undefined;
    if (probe) {
      return makeRoute(probe.recommendedRoute, "smart_probe", `智能测速：${probe.reason}`);
    }

    const region = classifyHostRegion(hostname, providerId);
    if (region === "domestic") {
      return { route: "direct", decisionSource: "smart_domestic_direct", reason: "智能分流：国内渠道默认直连" };
    }
    if (region === "overseas") {
      return makeRoute("proxy", "smart_overseas_proxy", "智能分流：海外渠道优先走系统代理");
    }

    return { route: "direct", decisionSource: "smart_domestic_direct", reason: "智能分流：未知端点默认直连（可测速优化）" };
  }

  /** 计算每个提供商的实时生效分流状态（供前端展示）。 */
  buildState(
    providers: ReadonlyArray<{ id: string; name: string; baseUrl?: string; configured?: boolean; featured?: boolean }>,
  ): NetworkProxyState {
    const activeProxyRaw = this.getActiveProxyUrlRaw();
    const channels: EffectiveChannelRoute[] = providers.map((p) => {
      const endpointUrl = p.baseUrl ?? this.providerToEndpoint.get(p.id);
      let host: string | undefined;
      if (endpointUrl) {
        try {
          host = stripBrackets(new URL(endpointUrl).hostname.toLowerCase());
        } catch {
          /* ignore */
        }
      }
      const manualRule = this.config.rules.find(
        (r) => r.scope === "provider" && r.target.toLowerCase() === p.id.toLowerCase(),
      );
      const decision = endpointUrl
        ? this.resolveRoute(endpointUrl, { providerId: p.id })
        : this.resolveRoute(`https://${p.id}.invalid`, { providerId: p.id });
      return {
        providerId: p.id,
        providerName: p.name,
        endpointUrl,
        host,
        manualRoute: manualRule?.route ?? "auto",
        effectiveRoute: decision.route,
        ...(decision.route === "proxy" && decision.proxyUrl ? { proxyUrl: maskProxyUrl(decision.proxyUrl) } : {}),
        decisionSource: decision.decisionSource,
        reason: decision.reason,
        probe: this.config.probeCache[p.id],
      };
    });

    const sanitizedSystemProxy: SystemProxySnapshot = {
      ...this.systemProxy,
      proxyUrl: maskProxyUrl(this.systemProxy.proxyUrl),
      httpProxy: maskProxyUrl(this.systemProxy.httpProxy),
      httpsProxy: maskProxyUrl(this.systemProxy.httpsProxy),
      socksProxy: maskProxyUrl(this.systemProxy.socksProxy),
    };
    const sanitizedConfig: NetworkProxyConfig = {
      ...structuredClone(this.config),
      ...(this.config.customProxyUrl ? { customProxyUrl: maskProxyUrl(this.config.customProxyUrl) } : {}),
    };

    return {
      config: sanitizedConfig,
      systemProxy: sanitizedSystemProxy,
      activeProxyUrl: maskProxyUrl(activeProxyRaw),
      channels,
      tun: this.getTunSnapshot(),
      gateway: this.getGatewaySnapshot(),
      builtinTunnel: this.builtinTunnel.buildState(),
    };
  }

  /** 对单个渠道执行「直连 vs 代理」双路并发测速，并更新智能分流缓存。 */
  async probeChannel(input: {
    providerId: string;
    endpointUrl: string;
    modelId?: string;
    timeoutMs?: number;
  }): Promise<ChannelSpeedProbeResult> {
    await this.refreshSystemProxy(false);
    const timeoutMs = typeof input.timeoutMs === "number" && input.timeoutMs > 0 ? Math.min(input.timeoutMs, 15_000) : 5_000;
    const url = new URL(input.endpointUrl);
    const host = stripBrackets(url.hostname.toLowerCase());
    const activeProxy = this.getActiveProxyUrlRaw();
    const nativeFetch = getNativeFetch();

    const runSingleProbe = async (viaProxyUrl?: string): Promise<SpeedProbeRouteResult> => {
      const started = this.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = viaProxyUrl
          ? await fetchViaProxy(input.endpointUrl, { method: "HEAD", redirect: "manual", signal: controller.signal }, viaProxyUrl)
          : await nativeFetch(input.endpointUrl, { method: "HEAD", redirect: "manual", signal: controller.signal });
        try { await res.body?.cancel(); } catch { /* ignore */ }
        return {
          reachable: true,
          latencyMs: Math.max(1, this.now() - started),
          statusCode: res.status,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          reachable: false,
          latencyMs: Math.max(1, this.now() - started),
          error: controller.signal.aborted ? `连接超时（>${timeoutMs}ms）` : msg.slice(0, 160),
        };
      } finally {
        clearTimeout(timer);
      }
    };

    const isLocal = isLocalOrBypassHost(host, [...this.config.bypassHosts, ...this.systemProxy.bypassList]);
    const [direct, proxy] = await Promise.all([
      runSingleProbe(undefined),
      !isLocal && activeProxy ? runSingleProbe(activeProxy) : Promise.resolve(undefined),
    ]);

    const delta = this.config.smartLatencyDeltaMs ?? DEFAULT_SMART_LATENCY_DELTA_MS;
    let recommendedRoute: "direct" | "proxy" = "direct";
    let reason = "";

    if (isLocal) {
      recommendedRoute = "direct";
      reason = direct.reachable ? `本机端点直连 ${direct.latencyMs}ms` : `本机端点直连不可达（${direct.error ?? "失败"}）`;
    } else if (!proxy) {
      recommendedRoute = "direct";
      reason = direct.reachable
        ? `直连 ${direct.latencyMs}ms（未检测到可用系统代理）`
        : `直连不可达且未启用代理（${direct.error ?? "失败"}）`;
    } else if (direct.reachable && !proxy.reachable) {
      recommendedRoute = "direct";
      reason = `直连 ${direct.latencyMs}ms 可达，代理不可达`;
    } else if (!direct.reachable && proxy.reachable) {
      recommendedRoute = "proxy";
      reason = `直连不可达，代理 ${proxy.latencyMs}ms 可达`;
    } else if (direct.reachable && proxy.reachable) {
      const dMs = direct.latencyMs ?? 9999;
      const pMs = proxy.latencyMs ?? 9999;
      if (pMs + delta < dMs) {
        recommendedRoute = "proxy";
        reason = `代理 ${pMs}ms 显著快于直连 ${dMs}ms`;
      } else {
        recommendedRoute = "direct";
        reason = `直连 ${dMs}ms 优于或接近代理 ${pMs}ms`;
      }
    } else {
      const region = classifyHostRegion(host, input.providerId);
      recommendedRoute = region === "overseas" ? "proxy" : "direct";
      reason = `双路均暂不可达，按地域画像保持${recommendedRoute === "proxy" ? "代理" : "直连"}`;
    }

    const result: ChannelSpeedProbeResult = {
      providerId: input.providerId,
      ...(input.modelId ? { modelId: input.modelId } : {}),
      endpointUrl: input.endpointUrl,
      host,
      probedAt: this.now(),
      direct,
      ...(proxy ? { proxy } : {}),
      recommendedRoute,
      reason,
    };
    this.config.probeCache[input.providerId] = result;
    this.persistConfig();
    return result;
  }

  /** 安装全局 fetch 路由拦截器（幂等，自动隔离 AsyncLocalStorage 上下文与本地回环）。 */
  installGlobalFetchInterceptor(): void {
    const g = globalThis as unknown as Record<symbol, unknown>;
    const nativeFetch = getNativeFetch();
    this.previousDefaultRouter = activeDefaultRouter;
    activeDefaultRouter = this;
    this.installedAsGlobal = true;

    if (g[FETCH_PATCHED_SYM]) return;
    g[FETCH_PATCHED_SYM] = true;

    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const ctx = requestContextStorage.getStore();
      const router = ctx?.router ?? activeDefaultRouter;
      if (!router) return nativeFetch(input, init);

      const urlStr = typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

      if (ctx?.forceRoute === "direct") {
        ctx.onDecision?.({ route: "direct", decisionSource: "global_direct", reason: "强制直连探测" });
        return nativeFetch(input, init);
      }
      if (ctx?.forceRoute === "proxy") {
        const proxyUrl = ctx.forceProxyUrl ?? router.getActiveProxyUrlRaw();
        if (proxyUrl) {
          ctx.onDecision?.({ route: "proxy", proxyUrl, decisionSource: "global_proxy", reason: "强制代理探测" });
          return fetchViaProxy(input, init, proxyUrl);
        }
      }

      // 若用户关闭了「模型与 AI 请求」作用域开关，Daemon 内 fetch 直连放行
      if (router.config.scopes?.models === false) {
        return nativeFetch(input, init);
      }

      const decision = router.resolveRoute(urlStr, {
        providerId: ctx?.providerId,
        modelId: ctx?.modelId,
      });
      ctx?.onDecision?.(decision);

      if (decision.route === "proxy" && decision.proxyUrl) {
        return fetchViaProxy(input, init, decision.proxyUrl);
      }
      return nativeFetch(input, init);
    };
  }

  close(): void {
    this.builtinTunnel.close();
    void this.localGateway.close();
    this.listeners.clear();
    if (this.installedAsGlobal && activeDefaultRouter === this) {
      activeDefaultRouter = this.previousDefaultRouter;
    }
    this.installedAsGlobal = false;
  }
}
