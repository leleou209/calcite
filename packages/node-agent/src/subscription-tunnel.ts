/**
 * @calcite/node-agent —— 方解石应用级内置订阅隧道与外置核心（mihomo）托管器。
 *
 * 设计要点：
 * 1. 纯应用级隔离：生成的 mihomo 运行配置强制 `bind-address: 127.0.0.1`、`allow-lan: false`、
 *    `tun.enable: false`、`enhanced-mode: normal`（无 Fake-IP）与独立公共 DNS，绝不触碰宿主机代理或虚拟网卡；
 * 2. 订阅全兼容：原生保留 Clash YAML 的 `proxies:` 段落（100% 无损保留 Reality / Hysteria2 / TUIC / WS / gRPC 等字段），
 *    同时内置 Base64 / 明文节点链接解析器（`vless://`、`vmess://`、`trojan://`、`ss://`、`hysteria2://` / `hy2://`）；
 * 3. 外置组件轻量化：支持扫描本机已有核心（如 v2rayN `bin/mihomo/mihomo.exe`）、导入复制到私有目录、自定义路径，
 *    或一键从 MetaCubeX/mihomo 官方 Release 下载安装；
 * 4. 实时热切换与测速：通过 `127.0.0.1` 随机端口 + 随机 secret 的 REST 控制面毫秒级切节点与批量延迟测试；
 * 5. 安全与脱敏：订阅原文落盘 `~/.calcite/agent/proxy/`（`0600`），前端与日志永不暴露订阅 token 或节点密码。
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { atomicWriteFile } from "./models-and-network/atomic-file.ts";
import { redactErrorText } from "./models-and-network/index.ts";
import * as net from "node:net";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import type {
  BuiltinTunnelCoreStatus,
  BuiltinTunnelState,
  ProxySubscriptionSummary,
  ProxyTunnelNode,
} from "@calcite/contract";
import { getProcessSupervisor } from "./process-supervisor.ts";

const execFileAsync = promisify(execFile);

export interface StoredSubscription {
  id: string;
  name: string;
  url: string;
  format?: "clash_yaml" | "uri_list";
  updatedAt?: number;
  lastError?: string;
  rawProxiesYaml?: string;
  nodes: ProxyTunnelNode[];
}

interface StoredTunnelMeta {
  schemaVersion: 1;
  activeSubscriptionId?: string;
  activeNodeName?: string;
  selectionMode: "manual" | "auto_fastest";
  subscriptions: StoredSubscription[];
}

export interface ParsedSubscriptionPayload {
  format: "clash_yaml" | "uri_list";
  nodes: Array<{ name: string; type: string; server?: string; port?: number }>;
  rawProxiesYaml: string;
}

export interface SubscriptionTunnelManagerOptions {
  agentDir: string;
  now?: () => number;
  /** 可选自定义拉取函数（默认自动优先直连，失败回退系统代理）。 */
  fetchSubscription?: (url: string) => Promise<string>;
  /** 可选自定义原生 fetch（用于访问本地 mihomo REST 控制面，避免被全局代理拦截）。 */
  directFetch?: typeof globalThis.fetch;
  /** 可选覆盖自定义核心路径读取。 */
  getCustomCorePath?: () => string | undefined;
  /** 可选回调：核心路径变更时持久化到配置。 */
  onCustomCorePathChange?: (nextPath: string | undefined) => void;
  /** 可选回调：运行态代理地址变更时通知路由器。 */
  onRuntimeChange?: () => void;
}

/** 脱敏订阅 URL，保留域名与路径前缀，隐藏查询参数/token/用户信息。 */
export function maskSubscriptionUrl(raw: string): string {
  const trimmed = raw.trim();
  try {
    const u = new URL(trimmed);
    const maskedPath =
      u.pathname.length > 28
        ? `${u.pathname.slice(0, 14)}…${u.pathname.slice(-6)}`
        : u.pathname;
    const suffix = u.search ? "?***" : "";
    return `${u.protocol}//${u.host}${maskedPath}${suffix}`;
  } catch {
    return trimmed.length > 24 ? `${trimmed.slice(0, 14)}…***` : "***";
  }
}

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/''/g, "'");
  }
  return s;
}

function stripYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== "\\") inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

function extractInlineYamlField(inlineObj: string, key: string): string | undefined {
  // 匹配 { name: "xxx", type: vless, server: a.b.c, port: 443 }
  const re = new RegExp(`(?:^|[{,\\s])["']?${key}["']?\\s*:\\s*("(?:\\\\.|[^"])*"|'(?:''|[^'])*'|[^,}\\s]+)`, "i");
  const m = re.exec(inlineObj);
  return m?.[1] ? unquoteYamlScalar(m[1]) : undefined;
}

/**
 * 解析 Clash / Mihomo YAML 订阅中的 `proxies:` 段落：
 * - 无损保留原始 `proxies:` 块内容，确保 Reality/Hysteria2/TUIC/WS/gRPC 等所有字段 100% 保留；
 * - 同时提取每个节点的 `{ name, type, server, port }` 元数据用于 UI 展示与 `proxy-groups` 引用。
 */
export function parseClashYamlProxies(yamlText: string): ParsedSubscriptionPayload | null {
  const lines = yamlText.replace(/^\uFEFF/, "").split(/\r?\n/);
  const proxiesHeaderIdx = lines.findIndex((l) => /^proxies\s*:\s*(?:#.*)?$/.test(l.trimEnd()) && !/^\s/.test(l));
  if (proxiesHeaderIdx === -1) return null;

  const blockLines: string[] = [];
  for (let i = proxiesHeaderIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    // 遇到任何非缩进且非注释、非列表项（`-`）的行即结束 proxies 块（拦截带引号顶层 YAML 键如 "allow-lan": true 注入）
    if (line.trim().length > 0 && !/^\s/.test(line) && !line.startsWith("#") && !/^-(?:\s|$)/.test(line)) {
      break;
    }
    blockLines.push(line);
  }

  // 解析节点元数据
  const nodes: Array<{ name: string; type: string; server?: string; port?: number }> = [];
  let itemIndent = -1;
  let current: { name?: string; type?: string; server?: string; port?: number } | null = null;
  const flushCurrent = () => {
    if (current?.name) {
      nodes.push({
        name: current.name,
        type: current.type ?? "unknown",
        ...(current.server ? { server: current.server } : {}),
        ...(typeof current.port === "number" && Number.isFinite(current.port) ? { port: current.port } : {}),
      });
    }
    current = null;
  };

  for (const rawLine of blockLines) {
    const cleaned = stripYamlComment(rawLine);
    if (!cleaned.trim()) continue;
    const indentMatch = /^(\s*)/.exec(cleaned);
    const indent = indentMatch ? indentMatch[1]!.length : 0;
    const trimmed = cleaned.trim();

    if (trimmed.startsWith("-")) {
      if (itemIndent === -1) itemIndent = indent;
      if (indent === itemIndent) {
        flushCurrent();
        const afterDash = trimmed.slice(1).trim();
        if (afterDash.startsWith("{")) {
          const name = extractInlineYamlField(afterDash, "name");
          const type = extractInlineYamlField(afterDash, "type") ?? "unknown";
          const server = extractInlineYamlField(afterDash, "server");
          const portRaw = extractInlineYamlField(afterDash, "port");
          const port = portRaw ? Number(portRaw) : undefined;
          if (name) {
            nodes.push({
              name,
              type,
              ...(server ? { server } : {}),
              ...(typeof port === "number" && Number.isFinite(port) ? { port } : {}),
            });
          }
          continue;
        }
        current = {};
        if (afterDash) {
          const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(afterDash);
          if (kv) {
            const k = kv[1]!.toLowerCase();
            const v = unquoteYamlScalar(kv[2]!);
            if (k === "name") current.name = v;
            else if (k === "type") current.type = v;
            else if (k === "server") current.server = v;
            else if (k === "port") current.port = Number(v);
          }
        }
        continue;
      }
    }

    if (current && indent > itemIndent) {
      // 仅提取节点顶层字段（紧邻 itemIndent 下一级，避免嵌套 ws-opts/reality-opts 里的同名键覆盖）
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
      if (kv) {
        const k = kv[1]!.toLowerCase();
        const v = unquoteYamlScalar(kv[2]!);
        if (k === "name" && !current.name) current.name = v;
        else if (k === "type" && !current.type) current.type = v;
        else if (k === "server" && !current.server) current.server = v;
        else if (k === "port" && current.port === undefined) current.port = Number(v);
      }
    }
  }
  flushCurrent();

  if (nodes.length === 0) return null;

  // 去掉尾部空行
  while (blockLines.length > 0 && !blockLines[blockLines.length - 1]!.trim()) {
    blockLines.pop();
  }

  return {
    format: "clash_yaml",
    nodes,
    rawProxiesYaml: `proxies:\n${blockLines.join("\n")}`,
  };
}

function decodeBase64Flexible(input: string): string {
  const normalized = input.trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, "base64").toString("utf8");
}

function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** 将单条常见代理分享链接解析为 mihomo 兼容的代理对象。 */
export function parseProxyUri(rawUri: string): Record<string, unknown> | null {
  const line = rawUri.trim();
  if (!line || line.startsWith("#")) return null;

  // 1. vmess://<base64-json>
  if (/^vmess:\/\//i.test(line)) {
    try {
      const json = JSON.parse(decodeBase64Flexible(line.slice(8))) as Record<string, unknown>;
      const server = String(json.add ?? "").trim();
      const port = Number(json.port);
      const uuid = String(json.id ?? "").trim();
      if (!server || !Number.isFinite(port) || !uuid) return null;
      const name = String(json.ps ?? `${server}:${port}`).trim() || `${server}:${port}`;
      const netType = String(json.net ?? "tcp").toLowerCase();
      const tls = String(json.tls ?? "").toLowerCase() === "tls";
      const obj: Record<string, unknown> = {
        name,
        type: "vmess",
        server,
        port,
        uuid,
        alterId: Number(json.aid ?? 0) || 0,
        cipher: String(json.scy || "auto"),
        udp: true,
        ...(tls ? { tls: true } : {}),
        ...(json.sni ? { servername: String(json.sni) } : {}),
      };
      if (netType === "ws") {
        obj.network = "ws";
        obj["ws-opts"] = {
          path: String(json.path || "/"),
          ...(json.host ? { headers: { Host: String(json.host) } } : {}),
        };
      } else if (netType === "grpc") {
        obj.network = "grpc";
        obj["grpc-opts"] = { "grpc-service-name": String(json.path || "") };
      }
      return obj;
    } catch {
      return null;
    }
  }

  // 2. vless://
  if (/^vless:\/\//i.test(line)) {
    try {
      const u = new URL(line);
      const uuid = safeDecodeURIComponent(u.username);
      const server = u.hostname;
      const port = Number(u.port) || 443;
      if (!uuid || !server) return null;
      const name = safeDecodeURIComponent(u.hash.replace(/^#/, "")) || `${server}:${port}`;
      const q = u.searchParams;
      const security = (q.get("security") ?? "").toLowerCase();
      const type = (q.get("type") ?? "tcp").toLowerCase();
      const obj: Record<string, unknown> = {
        name,
        type: "vless",
        server,
        port,
        uuid,
        udp: true,
        tls: security === "tls" || security === "reality",
        ...(q.get("sni") ? { servername: q.get("sni") } : {}),
        ...(q.get("fp") ? { "client-fingerprint": q.get("fp") } : {}),
        ...(q.get("flow") ? { flow: q.get("flow") } : {}),
        ...(q.get("allowInsecure") === "1" || q.get("insecure") === "1" ? { "skip-cert-verify": true } : {}),
      };
      if (security === "reality") {
        obj["reality-opts"] = {
          "public-key": q.get("pbk") ?? "",
          ...(q.get("sid") ? { "short-id": q.get("sid") } : {}),
        };
      }
      if (type === "ws") {
        obj.network = "ws";
        obj["ws-opts"] = {
          path: q.get("path") || "/",
          ...(q.get("host") ? { headers: { Host: q.get("host") } } : {}),
        };
      } else if (type === "grpc") {
        obj.network = "grpc";
        obj["grpc-opts"] = { "grpc-service-name": q.get("serviceName") || q.get("path") || "" };
      }
      return obj;
    } catch {
      return null;
    }
  }

  // 3. trojan://
  if (/^trojan:\/\//i.test(line)) {
    try {
      const u = new URL(line);
      const password = safeDecodeURIComponent(u.username);
      const server = u.hostname;
      const port = Number(u.port) || 443;
      if (!password || !server) return null;
      const name = safeDecodeURIComponent(u.hash.replace(/^#/, "")) || `${server}:${port}`;
      const q = u.searchParams;
      const type = (q.get("type") ?? "tcp").toLowerCase();
      const obj: Record<string, unknown> = {
        name,
        type: "trojan",
        server,
        port,
        password,
        udp: true,
        ...(q.get("sni") ? { sni: q.get("sni") } : {}),
        ...(q.get("allowInsecure") === "1" || q.get("insecure") === "1" ? { "skip-cert-verify": true } : {}),
      };
      if (type === "ws") {
        obj.network = "ws";
        obj["ws-opts"] = {
          path: q.get("path") || "/",
          ...(q.get("host") ? { headers: { Host: q.get("host") } } : {}),
        };
      } else if (type === "grpc") {
        obj.network = "grpc";
        obj["grpc-opts"] = { "grpc-service-name": q.get("serviceName") || "" };
      }
      return obj;
    } catch {
      return null;
    }
  }

  // 4. ss://
  if (/^ss:\/\//i.test(line)) {
    try {
      const hashIdx = line.indexOf("#");
      const name = hashIdx >= 0 ? safeDecodeURIComponent(line.slice(hashIdx + 1)) : "";
      const mainPart = (hashIdx >= 0 ? line.slice(5, hashIdx) : line.slice(5)).split("?")[0]!;
      let cipher = "";
      let password = "";
      let server = "";
      let port = 0;

      if (mainPart.includes("@")) {
        const atIdx = mainPart.lastIndexOf("@");
        const userPart = mainPart.slice(0, atIdx);
        const hostPort = mainPart.slice(atIdx + 1);
        const decodedUser = userPart.includes(":") ? safeDecodeURIComponent(userPart) : decodeBase64Flexible(userPart);
        const colonIdx = decodedUser.indexOf(":");
        if (colonIdx === -1) return null;
        cipher = decodedUser.slice(0, colonIdx);
        password = decodedUser.slice(colonIdx + 1);
        const lastColon = hostPort.lastIndexOf(":");
        server = hostPort.slice(0, lastColon).replace(/^\[|\]$/g, "");
        port = Number(hostPort.slice(lastColon + 1));
      } else {
        const decoded = decodeBase64Flexible(mainPart);
        const atIdx = decoded.lastIndexOf("@");
        if (atIdx === -1) return null;
        const userPart = decoded.slice(0, atIdx);
        const hostPort = decoded.slice(atIdx + 1);
        const colonIdx = userPart.indexOf(":");
        if (colonIdx === -1) return null;
        cipher = userPart.slice(0, colonIdx);
        password = userPart.slice(colonIdx + 1);
        const lastColon = hostPort.lastIndexOf(":");
        server = hostPort.slice(0, lastColon).replace(/^\[|\]$/g, "");
        port = Number(hostPort.slice(lastColon + 1));
      }

      if (!cipher || !password || !server || !Number.isFinite(port) || port <= 0) return null;
      return {
        name: name || `${server}:${port}`,
        type: "ss",
        server,
        port,
        cipher,
        password,
        udp: true,
      };
    } catch {
      return null;
    }
  }

  // 5. hysteria2:// / hy2://
  if (/^(?:hysteria2|hy2):\/\//i.test(line)) {
    try {
      const normalized = line.replace(/^hy2:\/\//i, "hysteria2://");
      const u = new URL(normalized);
      const password = safeDecodeURIComponent(u.username);
      const server = u.hostname;
      const port = Number(u.port) || 443;
      if (!password || !server) return null;
      const name = safeDecodeURIComponent(u.hash.replace(/^#/, "")) || `${server}:${port}`;
      const q = u.searchParams;
      return {
        name,
        type: "hysteria2",
        server,
        port,
        password,
        ...(q.get("sni") ? { sni: q.get("sni") } : {}),
        ...(q.get("insecure") === "1" ? { "skip-cert-verify": true } : {}),
        ...(q.get("obfs") ? { obfs: q.get("obfs") } : {}),
        ...(q.get("obfs-password") ? { "obfs-password": q.get("obfs-password") } : {}),
      };
    } catch {
      return null;
    }
  }

  return null;
}

/** 解析 Base64 或明文代理 URI 列表订阅。 */
export function parseUriListSubscription(rawText: string): ParsedSubscriptionPayload | null {
  const trimmed = rawText.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return null;

  let textToScan = trimmed;
  if (!/^(?:vmess|vless|trojan|ss|hysteria2|hy2):\/\//im.test(trimmed)) {
    try {
      const decoded = decodeBase64Flexible(trimmed.replace(/\s+/g, ""));
      if (/(?:vmess|vless|trojan|ss|hysteria2|hy2):\/\//i.test(decoded)) {
        textToScan = decoded;
      }
    } catch {
      /* not base64 */
    }
  }

  const seenNames = new Map<string, number>();
  const proxyObjects: Array<Record<string, unknown>> = [];
  const nodes: Array<{ name: string; type: string; server?: string; port?: number }> = [];

  for (const line of textToScan.split(/\r?\n/)) {
    const parsed = parseProxyUri(line);
    if (!parsed) continue;
    let name = String(parsed.name || "Node").trim();
    const count = seenNames.get(name) ?? 0;
    seenNames.set(name, count + 1);
    if (count > 0) name = `${name} #${count + 1}`;
    parsed.name = name;
    proxyObjects.push(parsed);
    nodes.push({
      name,
      type: String(parsed.type ?? "unknown"),
      ...(typeof parsed.server === "string" ? { server: parsed.server } : {}),
      ...(typeof parsed.port === "number" ? { port: parsed.port } : {}),
    });
  }

  if (proxyObjects.length === 0) return null;

  const yamlLines = proxyObjects.map((obj) => `  - ${JSON.stringify(obj)}`);
  return {
    format: "uri_list",
    nodes,
    rawProxiesYaml: `proxies:\n${yamlLines.join("\n")}`,
  };
}

/** 自动识别并解析 Clash YAML 或 Base64/明文 URI 订阅内容。 */
export function parseSubscriptionPayload(rawText: string): ParsedSubscriptionPayload {
  const clash = parseClashYamlProxies(rawText);
  if (clash) return clash;
  const uriList = parseUriListSubscription(rawText);
  if (uriList) return uriList;
  throw new Error("未识别到有效订阅节点（支持 Clash YAML 订阅与 Base64/明文 vless/vmess/trojan/ss/hysteria2 订阅）");
}

/** 生成严格应用级隔离的 mihomo 运行配置（仅绑定 127.0.0.1，禁 TUN、禁 Fake-IP、独立公共 DNS）。 */
export function buildMihomoRuntimeConfig(input: {
  mixedPort: number;
  controllerPort: number;
  controllerSecret: string;
  rawProxiesYaml: string;
  nodeNames: readonly string[];
}): string {
  const uniqueNames = [...new Set(input.nodeNames.filter(Boolean))];
  const groupProxies = [...uniqueNames, "DIRECT"].map((n) => `      - ${JSON.stringify(n)}`).join("\n");

  return [
    "# Auto-generated by Calcite App-Scoped Proxy Gateway — DO NOT EDIT",
    `mixed-port: ${input.mixedPort}`,
    "allow-lan: false",
    "bind-address: 127.0.0.1",
    "mode: rule",
    "log-level: warning",
    "ipv6: false",
    `external-controller: 127.0.0.1:${input.controllerPort}`,
    `secret: ${JSON.stringify(input.controllerSecret)}`,
    "tun:",
    "  enable: false",
    "dns:",
    "  enable: true",
    "  enhanced-mode: normal",
    "  nameserver:",
    "    - 223.5.5.5",
    "    - 119.29.29.29",
    "  default-nameserver:",
    "    - 223.5.5.5",
    "    - 119.29.29.29",
    "",
    input.rawProxiesYaml,
    "",
    "proxy-groups:",
    "  - name: CALCITE",
    "    type: select",
    "    proxies:",
    groupProxies,
    "",
    "rules:",
    "  - MATCH,CALCITE",
    "",
  ].join("\n");
}

async function allocateFreeLoopbackPort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const srv = net.createServer();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => {
        if (port > 0) resolvePort(port);
        else rejectPort(new Error("无法分配空闲回环端口"));
      });
    });
  });
}

function managedCoreFilename(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "mihomo.exe" : "mihomo";
}

function scanCandidateMihomoPaths(): string[] {
  const candidates = new Set<string>();
  const isWin = process.platform === "win32";
  const exeNames = isWin
    ? ["mihomo.exe", "mihomo-windows-amd64.exe", "mihomo-windows-arm64.exe", "clash-meta.exe"]
    : ["mihomo", "clash-meta"];

  const scanDirShallow = (dir: string, depth: number) => {
    if (depth < 0 || !existsSync(dir)) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      const lower = entry.toLowerCase();
      if (exeNames.includes(lower)) {
        try {
          if (statSync(full).isFile()) candidates.add(full);
        } catch {
          /* ignore */
        }
        continue;
      }
      if (depth > 0 && /(?:v2rayn|mihomo|clash|bin|core|proxy)/i.test(lower)) {
        try {
          if (statSync(full).isDirectory()) scanDirShallow(full, depth - 1);
        } catch {
          /* ignore */
        }
      }
    }
  };

  // PATH 目录浅扫
  for (const part of (process.env.PATH ?? "").split(isWin ? ";" : ":")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    for (const exe of exeNames) {
      const full = join(trimmed, exe);
      try {
        if (existsSync(full) && statSync(full).isFile()) candidates.add(full);
      } catch {
        /* ignore */
      }
    }
  }

  // 常见 v2rayN / Clash / Mihomo 安装目录浅扫（深度 <= 3，毫秒级完成）
  const home = homedir();
  const roots = isWin
    ? [
        process.env.LOCALAPPDATA ?? "",
        process.env.APPDATA ?? "",
        join(home, "Desktop"),
        join(home, "Downloads"),
        "C:\\Tools",
        "D:\\Tools",
        "D:\\",
      ]
    : ["/usr/local/bin", "/opt/homebrew/bin", join(home, ".local", "bin"), join(home, "Applications")];

  for (const root of roots) {
    if (!root) continue;
    scanDirShallow(root, isWin ? 2 : 1);
  }

  return [...candidates].slice(0, 12);
}

async function readMihomoVersion(binaryPath: string): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ["-v"], {
      timeout: 2000,
      windowsHide: true,
    });
    const combined = `${stdout}\n${stderr}`.trim();
    const firstLine = combined.split(/\r?\n/).find((l) => l.trim().length > 0);
    return firstLine?.trim().slice(0, 120);
  } catch {
    return undefined;
  }
}

export class SubscriptionTunnelManager {
  private readonly agentDir: string;
  private readonly proxyDir: string;
  private readonly binDir: string;
  private readonly metaFile: string;
  private readonly runtimeDir: string;
  private readonly now: () => number;
  private readonly opts: SubscriptionTunnelManagerOptions;

  private meta: StoredTunnelMeta = {
    schemaVersion: 1,
    selectionMode: "manual",
    subscriptions: [],
  };

  private detectedBinaryPath: string | undefined;
  private detectedBinarySource: "managed" | "custom" | "detected" | undefined;
  private detectedBinaryVersion: string | undefined;
  private detectedCandidates: string[] = [];

  private child: ChildProcess | null = null;
  private mixedPort: number | undefined;
  private controllerPort: number | undefined;
  private controllerSecret: string | undefined;
  private yieldedByTun = false;
  private lastCoreError: string | undefined;
  private syncLock: Promise<void> = Promise.resolve();

  constructor(opts: SubscriptionTunnelManagerOptions) {
    this.opts = opts;
    this.agentDir = opts.agentDir;
    this.proxyDir = join(opts.agentDir, "proxy");
    this.binDir = join(opts.agentDir, "bin");
    this.metaFile = join(this.proxyDir, "subscriptions.json");
    this.runtimeDir = join(this.proxyDir, "runtime");
    this.now = opts.now ?? (() => Date.now());
    this.loadMeta();
  }

  private getManagedBinaryPath(): string {
    return join(this.binDir, managedCoreFilename());
  }

  private loadMeta(): void {
    if (!existsSync(this.metaFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.metaFile, "utf8")) as Partial<StoredTunnelMeta>;
      this.meta = {
        schemaVersion: 1,
        selectionMode: parsed.selectionMode === "auto_fastest" ? "auto_fastest" : "manual",
        ...(typeof parsed.activeSubscriptionId === "string" ? { activeSubscriptionId: parsed.activeSubscriptionId } : {}),
        ...(typeof parsed.activeNodeName === "string" ? { activeNodeName: parsed.activeNodeName } : {}),
        subscriptions: Array.isArray(parsed.subscriptions)
          ? parsed.subscriptions.filter((s): s is StoredSubscription => Boolean(s && typeof s.id === "string" && typeof s.url === "string"))
          : [],
      };
    } catch {
      this.meta = { schemaVersion: 1, selectionMode: "manual", subscriptions: [] };
    }
  }

  private persistMeta(): void {
    atomicWriteFile(this.metaFile, JSON.stringify(this.meta, null, 2), 0o600);
  }

  private getDirectFetch(): typeof globalThis.fetch {
    return this.opts.directFetch ?? globalThis.fetch.bind(globalThis);
  }

  getActiveProxyUrlRaw(): string | undefined {
    if (this.yieldedByTun) return undefined;
    if (this.child && this.child.exitCode === null && this.mixedPort) {
      return `http://127.0.0.1:${this.mixedPort}`;
    }
    return undefined;
  }

  getInternalPorts(): number[] {
    const out: number[] = [];
    if (this.mixedPort) out.push(this.mixedPort);
    if (this.controllerPort) out.push(this.controllerPort);
    return out;
  }

  /** 探测已安装的 mihomo 外置核心（优先自定义路径 → 托管目录 → 本机候选扫描）。 */
  async detectCore(scanHostCandidates = true): Promise<BuiltinTunnelCoreStatus> {
    const custom = this.opts.getCustomCorePath?.()?.trim();
    const managed = this.getManagedBinaryPath();

    if (scanHostCandidates) {
      this.detectedCandidates = scanCandidateMihomoPaths();
    }

    if (custom && existsSync(custom)) {
      this.detectedBinaryPath = custom;
      this.detectedBinarySource = "custom";
      this.detectedBinaryVersion = await readMihomoVersion(custom);
    } else if (existsSync(managed)) {
      this.detectedBinaryPath = managed;
      this.detectedBinarySource = "managed";
      this.detectedBinaryVersion = await readMihomoVersion(managed);
    } else {
      this.detectedBinaryPath = undefined;
      this.detectedBinarySource = undefined;
      this.detectedBinaryVersion = undefined;
    }

    return this.buildCoreStatus();
  }

  /** 导入本机已有核心（例如借用 v2rayN 的 `bin/mihomo/mihomo.exe`），默认安全复制到方解石私有目录。 */
  async importCore(input: { sourcePath: string; copyToManaged?: boolean }): Promise<BuiltinTunnelCoreStatus> {
    const src = resolve(input.sourcePath.trim());
    if (!existsSync(src) || !statSync(src).isFile()) {
      throw new Error(`找不到指定的代理核心文件：${src}`);
    }
    const copy = input.copyToManaged !== false;
    if (copy) {
      mkdirSync(this.binDir, { recursive: true });
      const dest = this.getManagedBinaryPath();
      copyFileSync(src, dest);
      if (process.platform !== "win32") {
        try {
          chmodSync(dest, 0o755);
        } catch {
          /* ignore */
        }
      }
      this.opts.onCustomCorePathChange?.(undefined);
    } else {
      this.opts.onCustomCorePathChange?.(src);
    }
    this.lastCoreError = undefined;
    return this.detectCore(false);
  }

  /** 从 MetaCubeX/mihomo 官方 Release 在线下载并安装到 `~/.calcite/agent/bin/`。 */
  async installOfficialCore(version?: string): Promise<BuiltinTunnelCoreStatus> {
    const releaseApi = version?.trim()
      ? `https://api.github.com/repos/MetaCubeX/mihomo/releases/tags/${encodeURIComponent(version.trim())}`
      : "https://api.github.com/repos/MetaCubeX/mihomo/releases/latest";

    const res = await fetch(releaseApi, {
      headers: { "User-Agent": "Calcite-Workbench", Accept: "application/vnd.github+json" },
    });
    if (!res.ok) {
      throw new Error(`拉取 mihomo 官方版本信息失败（HTTP ${res.status}），若当前直连 GitHub 受限请先开启系统代理或直接导入本机 v2rayN 核心`);
    }
    const release = (await res.json()) as {
      tag_name?: string;
      assets?: Array<{ name: string; browser_download_url: string }>;
    };
    const assets = release.assets ?? [];

    const osToken =
      process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
    const archToken =
      process.arch === "arm64" ? "arm64" : process.arch === "ia32" ? "386" : "amd64";
    const ext = process.platform === "win32" ? ".zip" : ".gz";

    // 优先选标准版（排除 v1/v2/v3/compatible/go120 等特殊变体，若无再放宽）
    const matched =
      assets.find(
        (a) =>
          a.name.toLowerCase().includes(`mihomo-${osToken}-${archToken}-v`) &&
          !a.name.toLowerCase().includes("compatible") &&
          !a.name.toLowerCase().includes("go1") &&
          a.name.toLowerCase().endsWith(ext),
      ) ??
      assets.find(
        (a) =>
          a.name.toLowerCase().includes(`mihomo-${osToken}-${archToken}`) &&
          a.name.toLowerCase().endsWith(ext),
      );

    if (!matched) {
      throw new Error(`未在官方 Release (${release.tag_name ?? "latest"}) 找到适配 ${osToken}/${archToken} 的 mihomo 安装包`);
    }

    const dl = await fetch(matched.browser_download_url, {
      headers: { "User-Agent": "Calcite-Workbench" },
    });
    if (!dl.ok) {
      throw new Error(`下载 mihomo 核心失败（HTTP ${dl.status}）`);
    }
    const archiveBuf = Buffer.from(await dl.arrayBuffer());
    mkdirSync(this.binDir, { recursive: true });
    const destPath = this.getManagedBinaryPath();

    if (ext === ".gz") {
      const binaryBuf = zlib.gunzipSync(archiveBuf);
      atomicWriteFile(destPath, binaryBuf, 0o755);
    } else {
      const tmpDir = join(this.binDir, `.install-${Date.now().toString(36)}`);
      const zipFile = join(tmpDir, matched.name);
      mkdirSync(tmpDir, { recursive: true });
      try {
        writeFileSync(zipFile, archiveBuf);
        await execFileAsync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `Expand-Archive -LiteralPath '${zipFile.replace(/'/g, "''")}' -DestinationPath '${tmpDir.replace(/'/g, "''")}' -Force`,
          ],
          { timeout: 30_000, windowsHide: true },
        );
        const extracted = readdirSync(tmpDir).find((f) => f.toLowerCase().endsWith(".exe"));
        if (!extracted) {
          throw new Error("解压安装包后未找到 mihomo 可执行文件");
        }
        copyFileSync(join(tmpDir, extracted), destPath);
      } finally {
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }

    this.opts.onCustomCorePathChange?.(undefined);
    this.lastCoreError = undefined;
    return this.detectCore(false);
  }

  /** 添加或更新订阅链接并（默认）立即拉取解析节点。 */
  async upsertSubscription(input: {
    id?: string;
    name?: string;
    url: string;
    refresh?: boolean;
  }): Promise<BuiltinTunnelState> {
    const url = input.url.trim();
    if (!/^https?:\/\//i.test(url)) {
      throw new Error("订阅链接必须以 http:// 或 https:// 开头");
    }
    const existing = input.id
      ? this.meta.subscriptions.find((s) => s.id === input.id)
      : this.meta.subscriptions.find((s) => s.url === url);

    let hostFallback = "订阅源";
    try {
      hostFallback = new URL(url).hostname;
    } catch {
      /* ignore */
    }

    const sub: StoredSubscription = existing ?? {
      id: input.id?.trim() || `sub_${randomUUID().slice(0, 8)}`,
      name: input.name?.trim() || hostFallback,
      url,
      nodes: [],
    };
    sub.url = url;
    if (input.name?.trim()) sub.name = input.name.trim();

    if (!existing) {
      this.meta.subscriptions.push(sub);
    }
    if (!this.meta.activeSubscriptionId) {
      this.meta.activeSubscriptionId = sub.id;
    }
    this.persistMeta();

    if (input.refresh !== false) {
      await this.refreshSubscription(sub.id);
    }
    return this.buildState();
  }

  /** 刷新单个或全部订阅（拉取失败保留上一份可用节点快照）。 */
  async refreshSubscription(id?: string): Promise<BuiltinTunnelState> {
    const targets = id
      ? this.meta.subscriptions.filter((s) => s.id === id)
      : this.meta.subscriptions;
    if (id && targets.length === 0) {
      throw new Error(`未找到订阅：${id}`);
    }

    for (const sub of targets) {
      try {
        const rawText = this.opts.fetchSubscription
          ? await this.opts.fetchSubscription(sub.url)
          : await this.defaultFetchSubscription(sub.url);
        const parsed = parseSubscriptionPayload(rawText);
        sub.format = parsed.format;
        sub.rawProxiesYaml = parsed.rawProxiesYaml;
        sub.nodes = parsed.nodes.map((n) => ({
          name: n.name,
          type: n.type,
          ...(n.server ? { server: n.server } : {}),
          ...(n.port ? { port: n.port } : {}),
          subscriptionId: sub.id,
        }));
        sub.updatedAt = this.now();
        delete sub.lastError;
      } catch (err) {
        sub.lastError = redactErrorText(err instanceof Error ? err.message : String(err));
      }
    }

    // 确保 activeNodeName 仍有效
    const allNodes = this.getAllNodes();
    if (allNodes.length > 0 && (!this.meta.activeNodeName || !allNodes.some((n) => n.name === this.meta.activeNodeName))) {
      this.meta.activeNodeName = allNodes[0]!.name;
    }
    this.persistMeta();

    // 若内置核心当前正在运行，平滑重载配置以应用最新节点
    if (this.child && this.child.exitCode === null) {
      await this.restartRunningCore();
    }
    return this.buildState();
  }

  private async defaultFetchSubscription(url: string): Promise<string> {
    const headers = {
      "User-Agent": "clash-verge/v2.0.0 mihomo/1.19",
      Accept: "*/*",
    };
    const res = await fetch(url, { headers });
    if (!res.ok) {
      throw new Error(`拉取订阅失败（HTTP ${res.status}）`);
    }
    return await res.text();
  }

  async removeSubscription(id: string): Promise<BuiltinTunnelState> {
    this.meta.subscriptions = this.meta.subscriptions.filter((s) => s.id !== id);
    if (this.meta.activeSubscriptionId === id) {
      this.meta.activeSubscriptionId = this.meta.subscriptions[0]?.id;
    }
    const allNodes = this.getAllNodes();
    if (!allNodes.some((n) => n.name === this.meta.activeNodeName)) {
      this.meta.activeNodeName = allNodes[0]?.name;
    }
    this.persistMeta();

    if (this.child && this.child.exitCode === null) {
      if (allNodes.length === 0) {
        await this.stop();
      } else {
        await this.restartRunningCore();
      }
    }
    return this.buildState();
  }

  /** 切换当前节点或选择模式（运行中直接走 REST API 热切，零重启）。 */
  async selectNode(input: {
    nodeName?: string;
    selectionMode?: "manual" | "auto_fastest";
  }): Promise<BuiltinTunnelState> {
    if (input.selectionMode === "manual" || input.selectionMode === "auto_fastest") {
      this.meta.selectionMode = input.selectionMode;
    }
    if (input.nodeName?.trim()) {
      const target = input.nodeName.trim();
      const exists = this.getAllNodes().some((n) => n.name === target);
      if (!exists) {
        throw new Error(`节点不存在：${target}`);
      }
      this.meta.activeNodeName = target;
    }
    this.persistMeta();

    if (this.meta.activeNodeName && this.controllerPort && this.controllerSecret && this.child?.exitCode === null) {
      await this.applyNodeSelectionOnController(this.meta.activeNodeName);
    }
    return this.buildState();
  }

  /** 批量测速节点延迟（核心运行时走 mihomo 原生 URL 测速，未运行时走 TCP 握手探测）。 */
  async probeNodes(input?: { nodeNames?: string[]; timeoutMs?: number }): Promise<BuiltinTunnelState> {
    const timeoutMs = Math.max(1000, Math.min(input?.timeoutMs ?? 5000, 10_000));
    const filterSet = input?.nodeNames?.length ? new Set(input.nodeNames) : null;
    const targets = this.getAllNodes().filter((n) => !filterSet || filterSet.has(n.name));
    const useController = Boolean(this.controllerPort && this.controllerSecret && this.child?.exitCode === null);

    const probeOne = async (node: ProxyTunnelNode): Promise<void> => {
      const testedAt = this.now();
      if (useController) {
        try {
          const url = `http://127.0.0.1:${this.controllerPort}/proxies/${encodeURIComponent(node.name)}/delay?timeout=${timeoutMs}&url=${encodeURIComponent("http://www.gstatic.com/generate_204")}`;
          const res = await this.getDirectFetch()(url, {
            headers: { Authorization: `Bearer ${this.controllerSecret}` },
          });
          if (res.ok) {
            const body = (await res.json()) as { delay?: number };
            if (typeof body.delay === "number" && body.delay > 0) {
              node.latencyMs = Math.round(body.delay);
              node.reachable = true;
              node.testedAt = testedAt;
              return;
            }
          }
          node.reachable = false;
          delete node.latencyMs;
          node.testedAt = testedAt;
          return;
        } catch {
          node.reachable = false;
          delete node.latencyMs;
          node.testedAt = testedAt;
          return;
        }
      }

      // 核心未启动时降级为节点 server:port TCP 握手测速
      if (!node.server || !node.port) {
        node.reachable = false;
        delete node.latencyMs;
        node.testedAt = testedAt;
        return;
      }
      const started = this.now();
      const ok = await new Promise<boolean>((resolveTcp) => {
        const sock = net.connect({ host: node.server!, port: node.port! });
        const timer = setTimeout(() => {
          sock.destroy();
          resolveTcp(false);
        }, timeoutMs);
        sock.once("connect", () => {
          clearTimeout(timer);
          sock.destroy();
          resolveTcp(true);
        });
        sock.once("error", () => {
          clearTimeout(timer);
          sock.destroy();
          resolveTcp(false);
        });
      });
      node.reachable = ok;
      if (ok) node.latencyMs = Math.max(1, this.now() - started);
      else delete node.latencyMs;
      node.testedAt = testedAt;
    };

    // 限制并发度 6，防止瞬时连接暴涨
    const queue = [...targets];
    const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
      while (queue.length > 0) {
        const next = queue.shift();
        if (next) await probeOne(next);
      }
    });
    await Promise.all(workers);

    if (this.meta.selectionMode === "auto_fastest") {
      const fastest = this.getAllNodes()
        .filter((n) => n.reachable && typeof n.latencyMs === "number")
        .sort((a, b) => (a.latencyMs ?? 99999) - (b.latencyMs ?? 99999))[0];
      if (fastest) {
        this.meta.activeNodeName = fastest.name;
        if (useController) {
          await this.applyNodeSelectionOnController(fastest.name).catch(() => {});
        }
      }
    }

    this.persistMeta();
    return this.buildState();
  }

  /** 根据模式与本机 TUN 退让状态同步内置核心启停。 */
  async syncRuntime(input: { shouldRun: boolean; yieldedByTun: boolean }): Promise<void> {
    const run = async () => {
      this.yieldedByTun = input.yieldedByTun;
      if (!input.shouldRun || input.yieldedByTun) {
        await this.stop();
        return;
      }
      await this.startIfReady();
    };
    this.syncLock = this.syncLock.then(run, run);
    return this.syncLock;
  }

  private async restartRunningCore(): Promise<void> {
    await this.stop();
    await this.startIfReady();
  }

  private async startIfReady(): Promise<void> {
    if (this.child && this.child.exitCode === null && this.mixedPort) {
      return;
    }

    await this.detectCore(false);
    if (!this.detectedBinaryPath) {
      this.lastCoreError = "尚未安装外置代理核心（mihomo），请先在线安装或导入本机 v2rayN 核心";
      this.opts.onRuntimeChange?.();
      return;
    }

    const activeSub = this.resolveActiveSubscriptionWithProxies();
    if (!activeSub || !activeSub.rawProxiesYaml || activeSub.nodes.length === 0) {
      this.lastCoreError = "尚未添加包含有效节点的订阅链接";
      this.opts.onRuntimeChange?.();
      return;
    }

    const mixedPort = await allocateFreeLoopbackPort();
    const controllerPort = await allocateFreeLoopbackPort();
    const controllerSecret = randomBytes(16).toString("hex");
    mkdirSync(this.runtimeDir, { recursive: true });
    const configPath = join(this.runtimeDir, "mihomo-runtime.yaml");
    const yaml = buildMihomoRuntimeConfig({
      mixedPort,
      controllerPort,
      controllerSecret,
      rawProxiesYaml: activeSub.rawProxiesYaml,
      nodeNames: activeSub.nodes.map((n) => n.name),
    });
    atomicWriteFile(configPath, yaml, 0o600);

    // 剥离所有代理环境变量，防止内置核心回环连到系统代理或方解石自身网关
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "NO_PROXY",
      "no_proxy",
    ]) {
      delete cleanEnv[key];
    }

    const proc = spawn(this.detectedBinaryPath, ["-d", this.runtimeDir, "-f", configPath], {
      cwd: this.runtimeDir,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: cleanEnv,
    });
    getProcessSupervisor().register(proc, {
      kind: "subscription-tunnel",
      label: "mihomo",
      cwd: this.runtimeDir,
      attachImmediately: true,
    });

    let stderrTail = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-400);
    });
    proc.stdout?.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-400);
    });

    this.child = proc;
    this.mixedPort = mixedPort;
    this.controllerPort = controllerPort;
    this.controllerSecret = controllerSecret;
    this.lastCoreError = undefined;

    proc.once("exit", (code) => {
      if (this.child === proc) {
        this.child = null;
        this.mixedPort = undefined;
        this.controllerPort = undefined;
        this.controllerSecret = undefined;
        if (code && code !== 0 && !this.yieldedByTun) {
          this.lastCoreError = `mihomo 异常退出（code ${code}）：${stderrTail.trim().slice(0, 140)}`;
        }
        this.opts.onRuntimeChange?.();
      }
    });

    // 等待控制面就绪（最多 5s）
    const ready = await this.waitForControllerReady(controllerPort, controllerSecret, proc, 5000);
    if (!ready) {
      await this.stop();
      this.lastCoreError = stderrTail.trim()
        ? `mihomo 启动失败：${stderrTail.trim().slice(0, 140)}`
        : "mihomo 控制面启动超时，请检查核心版本与订阅格式";
      this.opts.onRuntimeChange?.();
      return;
    }

    const desiredNode =
      this.meta.activeNodeName && activeSub.nodes.some((n) => n.name === this.meta.activeNodeName)
        ? this.meta.activeNodeName
        : activeSub.nodes[0]?.name;
    if (desiredNode) {
      this.meta.activeNodeName = desiredNode;
      await this.applyNodeSelectionOnController(desiredNode).catch(() => {});
    }

    this.opts.onRuntimeChange?.();
  }

  private async waitForControllerReady(
    port: number,
    secret: string,
    proc: ChildProcess,
    timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) return false;
      try {
        const res = await this.getDirectFetch()(`http://127.0.0.1:${port}/version`, {
          headers: { Authorization: `Bearer ${secret}` },
        });
        if (res.ok) return true;
      } catch {
        /* wait */
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  }

  private async applyNodeSelectionOnController(nodeName: string): Promise<void> {
    if (!this.controllerPort || !this.controllerSecret) return;
    const res = await this.getDirectFetch()(`http://127.0.0.1:${this.controllerPort}/proxies/CALCITE`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${this.controllerSecret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: nodeName }),
    });
    if (!res.ok) {
      throw new Error(`切换节点失败（HTTP ${res.status}）`);
    }
  }

  async stop(): Promise<void> {
    const proc = this.child;
    this.child = null;
    this.mixedPort = undefined;
    this.controllerPort = undefined;
    this.controllerSecret = undefined;
    getProcessSupervisor().killSync(proc, "SIGTERM");
    this.opts.onRuntimeChange?.();
  }

  close(): void {
    const proc = this.child;
    this.child = null;
    this.mixedPort = undefined;
    this.controllerPort = undefined;
    this.controllerSecret = undefined;
    getProcessSupervisor().killSync(proc, "SIGTERM");
  }

  private resolveActiveSubscriptionWithProxies(): StoredSubscription | undefined {
    if (this.meta.activeSubscriptionId) {
      const found = this.meta.subscriptions.find(
        (s) => s.id === this.meta.activeSubscriptionId && s.nodes.length > 0 && Boolean(s.rawProxiesYaml),
      );
      if (found) return found;
    }
    return this.meta.subscriptions.find((s) => s.nodes.length > 0 && Boolean(s.rawProxiesYaml));
  }

  private getAllNodes(): ProxyTunnelNode[] {
    const active = this.resolveActiveSubscriptionWithProxies();
    return active ? active.nodes : [];
  }

  private buildCoreStatus(): BuiltinTunnelCoreStatus {
    const running = Boolean(this.child && this.child.exitCode === null && this.mixedPort && !this.yieldedByTun);
    return {
      installed: Boolean(this.detectedBinaryPath),
      ...(this.detectedBinaryPath ? { binaryPath: this.detectedBinaryPath } : {}),
      ...(this.detectedBinarySource ? { source: this.detectedBinarySource } : {}),
      ...(this.detectedBinaryVersion ? { version: this.detectedBinaryVersion } : {}),
      running,
      ...(running && this.mixedPort ? { proxyUrl: `http://127.0.0.1:${this.mixedPort}` } : {}),
      yieldedByTun: this.yieldedByTun,
      ...(this.lastCoreError ? { error: this.lastCoreError } : {}),
      ...(this.detectedCandidates.length > 0 ? { detectedCandidates: [...this.detectedCandidates] } : {}),
    };
  }

  buildState(): BuiltinTunnelState {
    const subs: ProxySubscriptionSummary[] = this.meta.subscriptions.map((s) => ({
      id: s.id,
      name: s.name,
      urlMasked: maskSubscriptionUrl(s.url),
      nodeCount: s.nodes.length,
      ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}),
      ...(s.lastError ? { lastError: redactErrorText(s.lastError) } : {}),
      ...(s.format ? { format: s.format } : {}),
    }));

    return {
      core: this.buildCoreStatus(),
      subscriptions: subs,
      ...(this.meta.activeSubscriptionId ? { activeSubscriptionId: this.meta.activeSubscriptionId } : {}),
      nodes: this.getAllNodes().map((n) => ({ ...n })),
      ...(this.meta.activeNodeName ? { activeNodeName: this.meta.activeNodeName } : {}),
      selectionMode: this.meta.selectionMode,
    };
  }
}

export { basename };
