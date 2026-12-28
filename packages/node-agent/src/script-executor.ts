/**
 * @calcite/node-agent v2 —— ScriptNodeExecutor（零 LLM 确定性脚本执行）。
 *
 * 红队审计吸收：
 * - P1-20：pytest / jest / vitest / go / cargo 各自用专用解析器，绝不一个正则打天下。
 * - P1-21：脚本环境只注入 Windows/POSIX 最小基础变量，`envAllowList` 只做“额外允许”，
 *   不阻断 node/npm/pytest 启动。
 * - 超时 / AbortSignal 强杀进程组：Windows `taskkill /T /F`，POSIX `process.kill(-pid)`。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { Script as VmScript } from "node:vm";
import { Worker } from "node:worker_threads";
import {
  resolveWithin,
  type CompiledNodePlan,
  type MediaAttachment,
  type NodeExecutorV2,
  type NodeMountGrant,
  type NodeRequestV2,
  type NodeResultV2,
  type StatePatchOpDef,
  type SystemOpName,
  type TestFrameworkName,
} from "@calcite/contract";
import { detectOfficeKind, parseCsvText, parseOfficeFile } from "./office-parser.ts";
import { getActiveSubprocessProxyEnv } from "./network-proxy.ts";
import { getProcessSupervisor, killProcessTreeSync } from "./process-supervisor.ts";
import {
  PathSandbox,
  SandboxAccessError,
  collectWiredAttachmentReadPaths,
  type SandboxMount,
} from "./path-sandbox.ts";
import {
  executeWorkspaceJsModule,
  resolveWorkspacePythonBin,
} from "./workspace-module-runner.ts";

const OUTPUT_CAP_BYTES = 2 * 1024 * 1024;
/** 默认脚本超时 5 分钟（300_000ms），显式设置 `timeoutMs: 0` 仍可开启常驻/无限时执行。 */
const DEFAULT_TIMEOUT_MS = 300_000;
const WORKER_RPC_SAB_BYTES = 2 * 1024 * 1024;
const PYTHON_OUTPUT_SENTINEL = "__CALCITE_OUTPUTS_JSON__:";
const MAX_HTTP_REDIRECTS = 5;

export interface ScriptNodeExecutorOptions {
  runId: string;
  branchId?: string;
  /** 覆盖进程基础环境（测试/嵌入方使用；默认 process.env）。 */
  baseEnv?: NodeJS.ProcessEnv;
  /** W23-4/P1-9：解析 mount:// URI 为宿主机真实路径（支持按 read/write 模式区分）。 */
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined;
  /** W23-1/W23-2：解析节点挂载授权为 SandboxMount 列表。 */
  resolveMountGrants?(grants: readonly (NodeMountGrant | string)[] | undefined): SandboxMount[];
  /** 可选显式封禁 agentDir。 */
  agentDir?: string;
  /** 是否允许 http_request 访问回环/内网地址（仅信任嵌入方显式配置，默认 false；绝不信任节点 params）。 */
  allowPrivateNetwork?: boolean;
}

function isBlockedIpv4Tuple(a: number, b: number, _c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved / broadcast
  return false;
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function expandIpv6Words(rawIp: string): number[] | null {
  const ip = rawIp.split("%")[0]!.toLowerCase();
  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const words: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4(tok);
        if (!v4) return null;
        words.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        words.push(parseInt(tok, 16));
      }
    }
    return words;
  };

  if (doubleColonParts.length === 1) {
    const words = parseSide(doubleColonParts[0]!);
    return words && words.length === 8 ? words : null;
  }
  const left = parseSide(doubleColonParts[0]!);
  const right = parseSide(doubleColonParts[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, "").trim();
  const ver = isIP(ip);
  if (ver === 4) {
    const v4 = parseIpv4(ip);
    return v4 ? isBlockedIpv4Tuple(v4[0], v4[1], v4[2], v4[3]) : true;
  }
  if (ver === 6) {
    const words = expandIpv6Words(ip);
    if (!words) return true;
    const allZeroPrefix = words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0;
    // ::/96（涵盖 ::、::1 及已废弃 IPv4-compatible IPv6 如 ::127.0.0.1 / ::7f00:1 / ::0.0.0.0）
    if (allZeroPrefix && words[5] === 0) {
      return true;
    }
    // ::ffff:0:0/96（IPv4-mapped IPv6，含点分 ::ffff:127.0.0.1 与十六进制 ::ffff:7f00:1）
    if (allZeroPrefix && words[5] === 0xffff) {
      return isBlockedIpv4Tuple(words[6]! >> 8, words[6]! & 0xff, words[7]! >> 8, words[7]! & 0xff);
    }
    // ::ffff:0:0:0/96（IPv4-translated IPv6）
    if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0xffff && words[5] === 0) {
      return isBlockedIpv4Tuple(words[6]! >> 8, words[6]! & 0xff, words[7]! >> 8, words[7]! & 0xff);
    }
    // 64:ff9b::/96（NAT64 Well-Known Prefix）与 64:ff9b:1::/48（NAT64 Local-Use Prefix）
    if (
      words[0] === 0x0064 &&
      words[1] === 0xff9b &&
      ((words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) || words[2] === 0x0001)
    ) {
      return true;
    }
    // 2002::/16（6to4 隧道，阻断内嵌私有/回环 IPv4 绕过）
    if (words[0] === 0x2002) return true;
    // 100::/64（Discard-Only Prefix RFC 6666）
    if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) return true;
    // 2001::/32（Teredo 隧道）
    if (words[0] === 0x2001 && words[1] === 0) return true;
    // fc00::/7 (ULA)
    if ((words[0]! & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local) & fec0::/10 (deprecated site-local)
    if ((words[0]! & 0xffc0) === 0xfe80 || (words[0]! & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (multicast)
    if ((words[0]! & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

/**
 * W23-2：出站 HTTP URL SSRF 安全校验。
 * 强制限制 `http:`/`https:`，并经 DNS 解析检查全部 IP，拦截 loopback / RFC1918 / link-local / ULA / 0.0.0.0。
 */
export async function assertSafeOutboundUrl(
  rawUrl: string,
  opts?: { allowPrivateNetwork?: boolean },
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`ssrf_blocked: 无效 URL：${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`ssrf_blocked: 仅允许 http:// 或 https:// 协议（实际：${parsed.protocol}）`);
  }
  if (opts?.allowPrivateNetwork === true) {
    return parsed;
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!hostname) {
    throw new Error("ssrf_blocked: URL 缺少主机名");
  }
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new Error(`ssrf_blocked: 禁止访问本机或内网主机（${hostname}）`);
  }
  if (isIP(hostname) !== 0) {
    if (isBlockedIpAddress(hostname)) {
      throw new Error(`ssrf_blocked: 禁止访问回环/私有/链路本地 IP（${hostname}）`);
    }
    return parsed;
  }
  let records: Array<{ address: string }>;
  try {
    records = await dnsLookup(hostname, { all: true, verbatim: true });
  } catch (err) {
    throw new Error(`ssrf_blocked: 主机名解析失败（${hostname}）：${(err as Error).message}`);
  }
  if (!records || records.length === 0) {
    throw new Error(`ssrf_blocked: 主机名未解析到任何 IP（${hostname}）`);
  }
  for (const rec of records) {
    if (isBlockedIpAddress(rec.address)) {
      throw new Error(`ssrf_blocked: 禁止访问解析至内网/回环 IP 的主机（${hostname} -> ${rec.address}）`);
    }
  }
  return parsed;
}

function normalizePortOutputsRecord(
  rawPorts: Record<string, unknown>,
): Record<string, { content: string; attachments?: MediaAttachment[] }> {
  const portOutputs: Record<string, { content: string; attachments?: MediaAttachment[] }> = {};
  for (const [key, val] of Object.entries(rawPorts)) {
    if (typeof val === "string") {
      portOutputs[key] = { content: val };
    } else if (val && typeof val === "object" && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      const content = typeof rec.content === "string" ? rec.content : JSON.stringify(rec.content ?? val);
      const atts = Array.isArray(rec.attachments) ? (rec.attachments as MediaAttachment[]) : undefined;
      portOutputs[key] = { content, ...(atts ? { attachments: atts } : {}) };
    } else {
      portOutputs[key] = { content: JSON.stringify(val) };
    }
  }
  return portOutputs;
}

function extractPythonSentinelOutputs(stdout: string): {
  matched: boolean;
  content: string;
  portOutputs?: Record<string, { content: string; attachments?: MediaAttachment[] }>;
  verdict?: "PASS" | "REJECT";
  route?: string;
  reason?: string;
  statePatch?: Record<string, unknown>;
} {
  const lines = stdout.split(/\r?\n/);
  let lastSentinelIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]!.startsWith(PYTHON_OUTPUT_SENTINEL)) lastSentinelIdx = i;
  }
  if (lastSentinelIdx < 0) {
    return { matched: false, content: stdout };
  }
  const rawPayload = lines[lastSentinelIdx]!.slice(PYTHON_OUTPUT_SENTINEL.length).trim();
  const cleanStdout = lines
    .filter((line) => !line.startsWith(PYTHON_OUTPUT_SENTINEL))
    .join("\n")
    .replace(/\n+$/, "");
  try {
    const parsed = JSON.parse(rawPayload) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { matched: true, content: cleanStdout };
    }
    const rawPorts = (parsed.portOutputs ?? parsed.outputs) as Record<string, unknown> | undefined;
    const portOutputs =
      rawPorts && typeof rawPorts === "object" && !Array.isArray(rawPorts)
        ? normalizePortOutputsRecord(rawPorts)
        : undefined;
    const content =
      typeof parsed.content === "string"
        ? parsed.content
        : cleanStdout.trim()
          ? cleanStdout
          : portOutputs
            ? Object.values(portOutputs).map((p) => p.content).filter(Boolean).join("\n\n")
            : "";
    const rawStatePatch = parsed.statePatch ?? parsed.state_patch;
    const statePatch =
      rawStatePatch && typeof rawStatePatch === "object" && !Array.isArray(rawStatePatch)
        ? (rawStatePatch as Record<string, unknown>)
        : undefined;
    return {
      matched: true,
      content,
      ...(portOutputs && Object.keys(portOutputs).length > 0 ? { portOutputs } : {}),
      ...(parsed.verdict === "PASS" || parsed.verdict === "REJECT" ? { verdict: parsed.verdict } : {}),
      ...(typeof parsed.route === "string" ? { route: parsed.route } : {}),
      ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
      ...(statePatch ? { statePatch } : {}),
    };
  } catch {
    return { matched: false, content: stdout };
  }
}

/**
 * W23-2：独立 Worker 线程自包含纯 JS 沙箱源码（通过 `eval: true` 注入，esbuild 单文件打包零路径依赖）。
 * - 宿主代码在 Worker 线程内运行，用户代码在隔离 `vm.createContext` 内执行（无 process/require/module/Buffer）；
 * - `codeGeneration: { strings: false, wasm: false }` 阻断 guest 内 `eval`/`new Function` 逃逸；
 * - 文件辅助（`readFile`/`writeFile`/`parseOffice`）经 `SharedArrayBuffer` + `Atomics.wait` 同步 RPC 回主线程，
 *   由主线程 `PathSandbox` 校验真实路径后执行，同时兼容同步调用与 `await` 调用；
 * - 超时或取消时主线程直接 `worker.terminate()`，死循环脚本 0 阻塞主事件循环。
 */
const INLINE_JS_WORKER_SOURCE = `
"use strict";
const vm = require("node:vm");
const { parentPort, workerData } = require("node:worker_threads");

const ctrl = new Int32Array(workerData.sab, 0, 2);
const dataView = new Uint8Array(workerData.sab, 8);
const decoder = new TextDecoder("utf-8");

function safeSyncRpc(op, argsJson) {
  try {
    const opStr = typeof op === "string" ? op : String(op);
    const argsStr = typeof argsJson === "string" ? argsJson : String(argsJson);
    Atomics.store(ctrl, 0, 0);
    parentPort.postMessage({ type: "rpc", op: opStr, argsJson: argsStr });
    while (Atomics.load(ctrl, 0) === 0) {
      Atomics.wait(ctrl, 0, 0, 50);
    }
    const status = Atomics.load(ctrl, 0);
    const len = Atomics.load(ctrl, 1);
    const copy = new Uint8Array(len);
    copy.set(dataView.subarray(0, len));
    const payload = decoder.decode(copy);
    if (status === 2) {
      return JSON.stringify({ ok: false, errorMessage: payload || "script_rpc_error" });
    }
    return JSON.stringify({ ok: true, valueJson: payload });
  } catch (err) {
    const msg = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
    return JSON.stringify({ ok: false, errorMessage: msg || "script_rpc_error" });
  }
}

let nextTimerId = 1;
const activeTimers = new Map();

// 严禁在 sandboxGlobal 上挂载任何宿主 realm 对象/函数（console 等一律在 VM 内部构造）。
const sandboxGlobal = Object.create(null);
const vmCtx = vm.createContext(sandboxGlobal, {
  codeGeneration: { strings: false, wasm: false },
});

const bootstrapScript = new vm.Script(\`
  "use strict";
  (function __calcite_bootstrap__(rpcBridge, scheduleTimer, cancelTimer, inputsJson, ctxMetaJson, textJson, inputJson, inputIsInputs) {
    const _JSONParse = JSON.parse;
    const _JSONStringify = JSON.stringify;
    const _PromiseResolve = Promise.resolve.bind(Promise);
    const _PromiseThen = Promise.prototype.then;
    const _Error = Error;
    const _TypeError = TypeError;

    globalThis.console = Object.freeze({
      log() {},
      info() {},
      warn() {},
      error() {},
      debug() {},
    });
    globalThis.setTimeout = function setTimeout(fn, delay) {
      if (typeof fn !== "function") throw new _TypeError("setTimeout requires a function");
      const raw = scheduleTimer(fn, Number(delay) || 0);
      const parsed = _JSONParse(String(raw));
      if (!parsed.ok) throw new _Error(parsed.errorMessage || "setTimeout_failed");
      return _JSONParse(parsed.valueJson);
    };
    globalThis.clearTimeout = function clearTimeout(id) {
      const raw = cancelTimer(Number(id) || 0);
      const parsed = _JSONParse(String(raw));
      if (!parsed.ok) throw new _Error(parsed.errorMessage || "clearTimeout_failed");
    };

    const callRpc = (op, args) => {
      const wire = rpcBridge(String(op), _JSONStringify(args));
      const parsed = _JSONParse(String(wire));
      if (!parsed.ok) {
        throw new _Error(parsed.errorMessage || "script_rpc_error");
      }
      return parsed.valueJson ? _JSONParse(parsed.valueJson) : undefined;
    };

    const inputs = _JSONParse(inputsJson);
    const ctxMeta = _JSONParse(ctxMetaJson);
    const text = String(_JSONParse(textJson) ?? "");
    const input = inputIsInputs ? inputs : _JSONParse(inputJson);
    const ctx = Object.assign(ctxMeta, {
      readFile(relPath) {
        return callRpc("readFile", [String(relPath ?? "")]);
      },
      writeFile(relPath, content) {
        return callRpc("writeFile", [String(relPath ?? ""), String(content ?? "")]);
      },
      listDir(relPath, opts) {
        const withTypes = Boolean(opts && typeof opts === "object" && opts.withFileTypes);
        return callRpc("listDir", [String(relPath ?? "."), withTypes]);
      },
      exists(relPath) {
        return Boolean(callRpc("exists", [String(relPath ?? "")]));
      },
      stat(relPath) {
        return callRpc("stat", [String(relPath ?? "")]);
      },
      mkdir(relPath) {
        return callRpc("mkdir", [String(relPath ?? "")]);
      },
      deleteFile(relPath, opts) {
        const recursive = Boolean(opts && typeof opts === "object" && opts.recursive);
        return callRpc("deleteFile", [String(relPath ?? ""), recursive]);
      },
      parseOffice(relPath) {
        return callRpc("parseOffice", [String(relPath ?? "")]);
      },
    });

    // 纯 VM 内置受沙箱保护的 path 与 fs 兼容层：全部 I/O 经主线程 PathSandbox RPC，绝不泄露宿主 realm/require。
    const _BS = String.fromCharCode(92);
    const _toSlash = (raw) => String(raw ?? "").split(_BS).join("/");
    const _trimTrailingSlash = (raw) => {
      let s = _toSlash(raw);
      while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
      return s;
    };
    const _normalizePosix = (raw) => {
      const s = _toSlash(raw);
      const isAbs = s.startsWith("/");
      const parts = s.split("/");
      const stack = [];
      for (let i = 0; i < parts.length; i += 1) {
        const p = parts[i];
        if (!p || p === ".") continue;
        if (p === "..") {
          if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop();
          else if (!isAbs) stack.push("..");
        } else {
          stack.push(p);
        }
      }
      const joined = (isAbs ? "/" : "") + stack.join("/");
      return joined || (isAbs ? "/" : ".");
    };
    const _joinPath = (...segs) => {
      const valid = [];
      for (let i = 0; i < segs.length; i += 1) {
        const s = segs[i];
        if (typeof s === "string" && s.length > 0) valid.push(s);
      }
      if (valid.length === 0) return ".";
      return _normalizePosix(valid.join("/"));
    };
    const _isWinAbs = (p) => {
      const s = _toSlash(p);
      return s.length >= 3 && /^[A-Za-z]:/.test(s) && s[2] === "/";
    };
    const _resolvePath = (...segs) => {
      let acc = "";
      for (let i = segs.length - 1; i >= 0; i -= 1) {
        const s = _toSlash(segs[i]);
        if (!s) continue;
        acc = acc ? s + "/" + acc : s;
        if (s.startsWith("/") || _isWinAbs(s)) break;
      }
      if (!acc) return String(ctxMeta.cwd || ".");
      if (!acc.startsWith("/") && !_isWinAbs(acc)) {
        const base = _trimTrailingSlash(ctxMeta.cwd || "");
        acc = base ? base + "/" + acc : acc;
      }
      if (_isWinAbs(acc)) {
        const drive = acc.slice(0, 2);
        const rest = _normalizePosix(acc.slice(2));
        return drive + (rest.startsWith("/") ? rest : "/" + rest);
      }
      return _normalizePosix(acc);
    };
    const _dirname = (raw) => {
      const s = _trimTrailingSlash(raw);
      if (!s) return ".";
      const idx = s.lastIndexOf("/");
      if (idx < 0) return ".";
      if (idx === 0) return "/";
      return s.slice(0, idx);
    };
    const _basename = (raw, ext) => {
      const s = _trimTrailingSlash(raw);
      const idx = s.lastIndexOf("/");
      const base = idx >= 0 ? s.slice(idx + 1) : s;
      if (ext && base.endsWith(ext)) return base.slice(0, base.length - ext.length);
      return base;
    };
    const _extname = (raw) => {
      const base = _basename(raw);
      const idx = base.lastIndexOf(".");
      return idx > 0 ? base.slice(idx) : "";
    };
    const _relative = (fromRaw, toRaw) => {
      const f = _trimTrailingSlash(_resolvePath(fromRaw)).split("/").filter(Boolean);
      const t = _trimTrailingSlash(_resolvePath(toRaw)).split("/").filter(Boolean);
      let common = 0;
      while (common < f.length && common < t.length && f[common].toLowerCase() === t[common].toLowerCase()) {
        common += 1;
      }
      const ups = [];
      for (let i = common; i < f.length; i += 1) ups.push("..");
      return ups.concat(t.slice(common)).join("/") || ".";
    };
    const sandboxPath = Object.freeze({
      sep: "/",
      delimiter: ":",
      normalize: _normalizePosix,
      join: _joinPath,
      resolve: _resolvePath,
      dirname: _dirname,
      basename: _basename,
      extname: _extname,
      relative: _relative,
      isAbsolute: (p) => String(p ?? "").startsWith("/") || _isWinAbs(p),
    });

    const _wrapStat = (info) =>
      Object.freeze({
        size: Number(info.size || 0),
        mtimeMs: Number(info.mtimeMs || 0),
        mtime: new Date(Number(info.mtimeMs || 0)),
        isFile: () => Boolean(info.isFile),
        isDirectory: () => Boolean(info.isDirectory),
        isSymbolicLink: () => false,
      });
    const _wrapDirents = (rows) =>
      rows.map((r) =>
        Object.freeze({
          name: String(r.name),
          isFile: () => Boolean(r.isFile),
          isDirectory: () => Boolean(r.isDirectory),
          isSymbolicLink: () => false,
        }),
      );
    const _fsReadFileSync = (p) => callRpc("readFile", [String(p ?? "")]);
    const _fsWriteFileSync = (p, data) => {
      callRpc("writeFile", [String(p ?? ""), String(data ?? "")]);
    };
    const _fsAppendFileSync = (p, data) => {
      const pathStr = String(p ?? "");
      const prev = callRpc("exists", [pathStr]) ? String(callRpc("readFile", [pathStr]) ?? "") : "";
      callRpc("writeFile", [pathStr, prev + String(data ?? "")]);
    };
    const _fsReaddirSync = (p, opts) => {
      const withTypes = Boolean(opts && typeof opts === "object" && opts.withFileTypes);
      const rows = callRpc("listDir", [String(p ?? "."), withTypes]);
      return withTypes ? _wrapDirents(rows) : rows;
    };
    const _fsExistsSync = (p) => Boolean(callRpc("exists", [String(p ?? "")]));
    const _fsStatSync = (p) => _wrapStat(callRpc("stat", [String(p ?? "")]));
    const _fsMkdirSync = (p) => {
      callRpc("mkdir", [String(p ?? "")]);
    };
    const _fsRmSync = (p, opts) => {
      callRpc("deleteFile", [String(p ?? ""), Boolean(opts && typeof opts === "object" && opts.recursive)]);
    };
    const sandboxFsPromises = Object.freeze({
      readFile: async (p) => _fsReadFileSync(p),
      writeFile: async (p, data) => _fsWriteFileSync(p, data),
      appendFile: async (p, data) => _fsAppendFileSync(p, data),
      readdir: async (p, opts) => _fsReaddirSync(p, opts),
      stat: async (p) => _fsStatSync(p),
      lstat: async (p) => _fsStatSync(p),
      mkdir: async (p) => _fsMkdirSync(p),
      unlink: async (p) => _fsRmSync(p, { recursive: false }),
      rm: async (p, opts) => _fsRmSync(p, opts),
      access: async (p) => {
        if (!_fsExistsSync(p)) throw new _Error("ENOENT: no such file or directory: " + String(p ?? ""));
      },
    });
    const sandboxFs = Object.freeze({
      readFileSync: _fsReadFileSync,
      writeFileSync: _fsWriteFileSync,
      appendFileSync: _fsAppendFileSync,
      readdirSync: _fsReaddirSync,
      existsSync: _fsExistsSync,
      statSync: _fsStatSync,
      lstatSync: _fsStatSync,
      mkdirSync: _fsMkdirSync,
      unlinkSync: (p) => _fsRmSync(p, { recursive: false }),
      rmSync: _fsRmSync,
      promises: sandboxFsPromises,
    });
    globalThis.require = function require(spec) {
      const name = String(spec ?? "").trim();
      if (name === "fs" || name === "node:fs") return sandboxFs;
      if (name === "fs/promises" || name === "node:fs/promises") return sandboxFsPromises;
      if (name === "path" || name === "node:path" || name === "path/posix" || name === "node:path/posix") {
        return sandboxPath;
      }
      throw new _Error(
        'sandbox_require_blocked: 模块 "' +
          name +
          '" 不在 JS 脚本沙箱白名单内（仅支持受沙箱保护的 fs / fs/promises / path，或直接使用 ctx.readFile / ctx.writeFile / ctx.listDir）',
      );
    };

    return function __calcite_run__(userFn, finishBridge) {
      const reportOk = (raw) => {
        try {
          if (raw === undefined) {
            finishBridge(_JSONStringify({ ok: true, hasValue: false, valueJson: "null" }));
            return;
          }
          const serialized = _JSONStringify(raw);
          if (serialized === undefined) {
            finishBridge(_JSONStringify({ ok: true, hasValue: false, valueJson: "null" }));
            return;
          }
          finishBridge(_JSONStringify({ ok: true, hasValue: true, valueJson: serialized }));
        } catch (serErr) {
          const msg = serErr && typeof serErr === "object" && "message" in serErr ? String(serErr.message) : String(serErr);
          finishBridge(_JSONStringify({ ok: false, error: msg, isSyntaxError: false }));
        }
      };
      const reportErr = (err) => {
        const msg = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
        const isSyntaxError = Boolean(err && typeof err === "object" && err.name === "SyntaxError");
        finishBridge(_JSONStringify({ ok: false, error: msg, isSyntaxError }));
      };
      try {
        const promise = _PromiseResolve(userFn(inputs, ctx, text, input));
        _PromiseThen.call(promise, reportOk, reportErr);
      } catch (err) {
        reportErr(err);
      }
    };
  })
\`);

const userScript = new vm.Script(
  '"use strict";\\n(async function __calcite_script__(inputs, ctx, text, input) {\\n' + workerData.code + '\\n})'
);

(() => {
  let finished = false;
  const cleanupTimers = () => {
    for (const handle of activeTimers.values()) clearTimeout(handle);
    activeTimers.clear();
  };
  const safeFinish = (payloadJson) => {
    if (finished) return "";
    finished = true;
    cleanupTimers();
    try {
      const parsed = JSON.parse(String(payloadJson));
      if (parsed.ok) {
        const value = parsed.hasValue ? JSON.parse(parsed.valueJson) : null;
        parentPort.postMessage({ type: "result", ok: true, hasValue: Boolean(parsed.hasValue), value });
      } else {
        parentPort.postMessage({
          type: "result",
          ok: false,
          error: String(parsed.error || "script_runtime_error"),
          isSyntaxError: Boolean(parsed.isSyntaxError),
        });
      }
    } catch (err) {
      const message = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
      parentPort.postMessage({ type: "result", ok: false, error: message, isSyntaxError: false });
    }
    return "";
  };

  try {
    const bootstrap = bootstrapScript.runInContext(vmCtx);
    const safeScheduleTimer = (fn, delay) => {
      try {
        if (typeof fn !== "function") {
          return JSON.stringify({ ok: false, errorMessage: "setTimeout requires a function" });
        }
        const numericDelay = typeof delay === "number" && Number.isFinite(delay) ? delay : 0;
        const id = nextTimerId++;
        const handle = setTimeout(() => {
          activeTimers.delete(id);
          try {
            fn();
          } catch {
            /* 忽略未捕获定时器异常 */
          }
        }, Math.max(0, Math.min(numericDelay, 60000)));
        activeTimers.set(id, handle);
        return JSON.stringify({ ok: true, valueJson: JSON.stringify(id) });
      } catch (err) {
        const msg = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
        return JSON.stringify({ ok: false, errorMessage: msg || "timer_error" });
      }
    };
    const safeCancelTimer = (id) => {
      try {
        const numId = typeof id === "number" ? id : 0;
        const handle = activeTimers.get(numId);
        if (handle) {
          clearTimeout(handle);
          activeTimers.delete(numId);
        }
        return JSON.stringify({ ok: true, valueJson: "null" });
      } catch (err) {
        const msg = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
        return JSON.stringify({ ok: false, errorMessage: msg || "timer_error" });
      }
    };
    const runUser = bootstrap(
      safeSyncRpc,
      safeScheduleTimer,
      safeCancelTimer,
      workerData.inputsJson,
      workerData.ctxMetaJson,
      workerData.textJson,
      workerData.inputJson,
      Boolean(workerData.inputIsInputs),
    );
    const fn = userScript.runInContext(vmCtx);
    runUser(fn, safeFinish);
  } catch (err) {
    cleanupTimers();
    if (!finished) {
      finished = true;
      const message = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
      const isSyntaxError = Boolean(err && typeof err === "object" && err.name === "SyntaxError");
      parentPort.postMessage({ type: "result", ok: false, error: message, isSyntaxError });
    }
  }
})();
`;

export interface TestCounts {
  passed: number;
  failed: number;
  skipped: number;
}

/** Windows/POSIX 最小基础环境；`envAllowList` 只追加，不替代。 */
export function buildScriptEnv(
  envAllowList: string[] | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const baseKeys =
    process.platform === "win32"
      ? ["SystemRoot", "ComSpec", "PATH", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "WINDIR", "HOMEDRIVE", "HOMEPATH"]
      : ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "SHELL"];
  for (const key of baseKeys) {
    const value = baseEnv[key];
    if (value !== undefined) out[key] = value;
  }
  // Windows 下 ComSpec 缺失时用 SystemRoot 推导，保证 shell:true 能启动。
  if (process.platform === "win32" && !out.ComSpec && out.SystemRoot) {
    out.ComSpec = `${out.SystemRoot}\\System32\\cmd.exe`;
  }
  for (const key of envAllowList ?? []) {
    const value = baseEnv[key];
    if (value !== undefined) out[key] = value;
  }
  const scopedProxyEnv = getActiveSubprocessProxyEnv("scripts");
  for (const [k, v] of Object.entries(scopedProxyEnv)) {
    if (out[k] === undefined) out[k] = v;
  }
  return out;
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

/** 具名测试框架专用解析器；未指定 / npm_test / make_test 返回 undefined（只认退出码）。 */
export function parseTestFrameworkOutput(
  framework: TestFrameworkName | undefined,
  output: string,
): TestCounts | undefined {
  const text = stripAnsi(output);
  const num = (re: RegExp): number => {
    const m = text.match(re);
    return m ? Number(m[1]) : 0;
  };

  switch (framework) {
    case "pytest": {
      // pytest 的失败数可能打印在 passed 之前，必须独立抓三组，不能依赖顺序。
      return {
        passed: num(/\b(\d+)\s+passed\b/),
        failed: num(/\b(\d+)\s+failed\b/),
        skipped: num(/\b(\d+)\s+skipped\b/),
      };
    }
    case "jest": {
      const line = text.split(/\r?\n/).find((l) => /Tests:/.test(l)) ?? "";
      const passed = line.match(/(\d+)\s+passed/);
      const failed = line.match(/(\d+)\s+failed/);
      const skipped = line.match(/(\d+)\s+skipped/);
      return {
        passed: passed ? Number(passed[1]) : 0,
        failed: failed ? Number(failed[1]) : 0,
        skipped: skipped ? Number(skipped[1]) : 0,
      };
    }
    case "vitest": {
      const line = text.split(/\r?\n/).find((l) => /^Tests\s/.test(l) || /Tests\s+.*\|/.test(l)) ?? "";
      const passed = line.match(/(\d+)\s+passed/);
      const failed = line.match(/(\d+)\s+failed/);
      const skipped = line.match(/(\d+)\s+skipped/);
      return {
        passed: passed ? Number(passed[1]) : 0,
        failed: failed ? Number(failed[1]) : 0,
        skipped: skipped ? Number(skipped[1]) : 0,
      };
    }
    case "go_test": {
      // 只数顶层 --- PASS/FAIL/SKIP；缩进的子测试（"    --- PASS:"）不计。
      let passed = 0;
      let failed = 0;
      let skipped = 0;
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith("--- PASS:")) passed++;
        else if (line.startsWith("--- FAIL:")) failed++;
        else if (line.startsWith("--- SKIP:")) skipped++;
      }
      return { passed, failed, skipped };
    }
    case "cargo_test": {
      const m = text.match(/test result: \w+\.\s+(\d+) passed;\s+(\d+) failed;\s+(\d+) ignored/);
      return m
        ? { passed: Number(m[1]), failed: Number(m[2]), skipped: Number(m[3]) }
        : { passed: 0, failed: 0, skipped: 0 };
    }
    case "npm_test":
    case "make_test":
    case undefined:
      return undefined;
    default:
      return undefined;
  }
}

/** 进程组强杀（统一委托 ProcessSupervisor：Windows `taskkill /T /F`；POSIX 负 pid 进程组）。 */
function killTree(child: ChildProcess): void {
  killProcessTreeSync(child, "SIGKILL");
}

function appendCapped(current: Buffer[], chunk: Buffer, state: { bytes: number }): void {
  if (state.bytes >= OUTPUT_CAP_BYTES) return;
  const remaining = OUTPUT_CAP_BYTES - state.bytes;
  const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
  current.push(slice);
  state.bytes += slice.length;
}

function tail(text: string, max = 4000): string {
  return text.length <= max ? text : text.slice(text.length - max);
}

function normalizeJsScriptOutput(raw: unknown): NodeResultV2 {
  if (typeof raw === "string") return { content: raw, exitCode: 0, verdict: "PASS", route: "pass" };
  if (raw === null || raw === undefined) return { content: "", exitCode: 0, verdict: "PASS", route: "pass" };
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const rawPorts = (obj.portOutputs ?? obj.outputs) as Record<string, unknown> | undefined;
    let portOutputs: Record<string, { content: string; attachments?: MediaAttachment[] }> | undefined;
    if (rawPorts && typeof rawPorts === "object" && !Array.isArray(rawPorts)) {
      portOutputs = {};
      for (const [key, val] of Object.entries(rawPorts)) {
        if (typeof val === "string") {
          portOutputs[key] = { content: val };
        } else if (val && typeof val === "object" && !Array.isArray(val)) {
          const rec = val as Record<string, unknown>;
          const content = typeof rec.content === "string" ? rec.content : JSON.stringify(rec.content ?? val);
          const atts = Array.isArray(rec.attachments) ? (rec.attachments as MediaAttachment[]) : undefined;
          portOutputs[key] = { content, ...(atts ? { attachments: atts } : {}) };
        } else {
          portOutputs[key] = { content: JSON.stringify(val) };
        }
      }
    }
    const content =
      typeof obj.content === "string"
        ? obj.content
        : portOutputs
          ? Object.values(portOutputs).map((p) => p.content).filter(Boolean).join("\n\n")
          : JSON.stringify(obj, null, 2);
    const route = typeof obj.route === "string" ? obj.route : "pass";
    const verdict = obj.verdict === "REJECT" ? "REJECT" : "PASS";
    const attachments = Array.isArray(obj.attachments) ? (obj.attachments as MediaAttachment[]) : undefined;
    const rawStatePatch = obj.statePatch;
    const statePatch =
      rawStatePatch && typeof rawStatePatch === "object" && !Array.isArray(rawStatePatch)
        ? (rawStatePatch as Record<string, unknown>)
        : undefined;
    return {
      content,
      exitCode: 0,
      verdict,
      route,
      ...(typeof obj.reason === "string" ? { reason: obj.reason } : {}),
      ...(attachments ? { attachments } : {}),
      ...(portOutputs && Object.keys(portOutputs).length > 0 ? { portOutputs } : {}),
      ...(statePatch ? { statePatch } : {}),
    };
  }
  return { content: JSON.stringify(raw, null, 2), exitCode: 0, verdict: "PASS", route: "pass" };
}

export class ScriptNodeExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;
  private readonly opts: ScriptNodeExecutorOptions;

  constructor(node: CompiledNodePlan, opts: ScriptNodeExecutorOptions) {
    this.node = node;
    this.nodeUid = node.uid;
    this.opts = opts;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    const cfg = this.node.config.script;
    if (!cfg) return { content: "", error: "script_command_missing" };
    if (req.signal?.aborted) return { content: "", error: "aborted" };

    let cwd = req.cwd;
    if (cfg.cwd) {
      try {
        cwd = resolveWithin(req.cwd, cfg.cwd);
      } catch (err) {
        return { content: "", error: `script_cwd_invalid: ${(err as Error).message}` };
      }
    }

    // W14：零代码确定性系统功能格（文档解析 / 表格处理 / 模板聚合 / 规则路由 / HTTP 请求 / 文件导出）。
    if (cfg.runtime === "system" && cfg.systemOp) {
      return this.executeSystemOp(req, cwd, cfg.systemOp, cfg.systemParams ?? {}, cfg.timeoutMs && cfg.timeoutMs > 0 ? cfg.timeoutMs : 30_000);
    }

    // W8-1/W14 + 文件背书代码模块：
    // - 配置了 `entryFile` 时，走 Node 24 工作区真实模块运行器（支持 TS/JS 互调兄弟文件与 node_modules 库）；
    // - 否则走内联 Worker + VM 安全沙箱。
    if (cfg.runtime === "js") {
      const jsTimeoutMs = cfg.timeoutMs && cfg.timeoutMs > 0 ? cfg.timeoutMs : 30_000;
      const entryFile = typeof cfg.entryFile === "string" ? cfg.entryFile.trim() : "";
      if (entryFile) {
        const sandbox = this.createSandbox(cwd, req);
        const modEnv = buildScriptEnv(cfg.envAllowList, this.opts.baseEnv ?? process.env);
        return executeWorkspaceJsModule({
          node: this.node,
          nodeUid: this.nodeUid,
          req,
          cwd,
          entryFile,
          ...(cfg.exportName?.trim() ? { exportName: cfg.exportName.trim() } : {}),
          timeoutMs: jsTimeoutMs,
          sandbox,
          env: modEnv,
          ...(this.opts.agentDir ? { agentDir: this.opts.agentDir } : {}),
          normalizeOutput: normalizeJsScriptOutput,
        });
      }
      return this.executeInlineJs(req, cwd, cfg.code ?? "", jsTimeoutMs);
    }

    // W8-1/W14/QA-2：Python 内联脚本模式：
    // - 通过 0600 临时文件 CALCITE_INPUT_FILE 无损传递任意体积输入（彻底修复 >16KB 环境变量截断）；
    // - 通过 _calcite_runner.py 预装不可移除的 PEP 578 sys.addaudithook，阻断对 agentDir / ~/.calcite/agent / .git / .calcite 的访问。
    let tempPyDir: string | undefined;
    let pyInputFile: string | undefined;
    let commandToRun = cfg.command ?? "";
    let directPythonSpawn: { bin: string; args: string[] } | undefined;
    const portTexts: Record<string, string[]> = {};
    for (const [portId, items] of Object.entries(req.portInputs ?? {})) {
      portTexts[portId] = items.map((item) => item.content);
    }

    const cleanupTempPyDir = (): void => {
      if (!tempPyDir) return;
      const dirToClean = tempPyDir;
      tempPyDir = undefined;
      try {
        rmSync(dirToClean, { recursive: true, force: true });
      } catch {
        /* 忽略清理错误 */
      }
    };

    const pyEntryFile = cfg.runtime === "python" && typeof cfg.entryFile === "string" ? cfg.entryFile.trim() : "";
    let pyEntryDir: string | undefined;
    if (
      cfg.runtime === "python" &&
      (pyEntryFile !== "" || (typeof cfg.code === "string" && cfg.code.trim() !== ""))
    ) {
      let pyFile: string;
      if (pyEntryFile !== "") {
        const sandbox = this.createSandbox(cwd, req);
        try {
          pyFile = sandbox.assertPath(resolveWithin(cwd, pyEntryFile), "read");
        } catch (err) {
          const msg = err instanceof SandboxAccessError ? `${err.code}: ${err.message}` : (err as Error).message;
          return { content: "", error: `script_entry_file_denied: ${msg}` };
        }
        if (!existsSync(pyFile) || !statSync(pyFile).isFile()) {
          return { content: "", error: `script_entry_file_not_found: ${pyEntryFile}` };
        }
        pyEntryDir = dirname(pyFile);
      } else {
        pyFile = "";
      }

      tempPyDir = mkdtempSync(join(tmpdir(), "calcite-py-"));
      pyInputFile = join(tempPyDir, "inputs.json");
      writeFileSync(
        pyInputFile,
        JSON.stringify({
          text: req.input,
          ports: portTexts,
          attachments: req.attachments ?? [],
          blackboard: Object.fromEntries(
            Object.entries(req.blackboardSlice ?? {}).map(([k, v]) => [k, v.value]),
          ),
        }),
        { encoding: "utf8", mode: 0o600 },
      );

      const helperFile = join(tempPyDir, "calcite_io.py");
      writeFileSync(
        helperFile,
        [
          "import json, os",
          "def read_inputs():",
          "    input_file = os.environ.get('CALCITE_INPUT_FILE', '')",
          "    if input_file and os.path.isfile(input_file):",
          "        try:",
          "            with open(input_file, 'r', encoding='utf-8') as f:",
          "                raw = json.load(f)",
          "            text = raw.get('text', '') if isinstance(raw, dict) else ''",
          "            ports = raw.get('ports', {}) if isinstance(raw, dict) else {}",
          "            if not isinstance(ports, dict):",
          "                ports = {}",
          "            data = {",
          "                'text': text,",
          "                'ports': ports,",
          "                'attachments': raw.get('attachments', []) if isinstance(raw, dict) else [],",
          "                'blackboard': raw.get('blackboard', {}) if isinstance(raw, dict) else {},",
          "            }",
          "            for k, v in ports.items():",
          "                if k not in data:",
          "                    data[k] = v[0] if isinstance(v, list) and len(v) == 1 else v",
          "            return data",
          "        except Exception:",
          "            pass",
          "    text = os.environ.get('CALCITE_INPUT_TEXT', '')",
          "    try:",
          "        ports = json.loads(os.environ.get('CALCITE_PORT_INPUTS_JSON', '{}'))",
          "    except Exception:",
          "        ports = {}",
          "    data = {'text': text, 'ports': ports}",
          "    for k, v in ports.items():",
          "        data[k] = v[0] if isinstance(v, list) and len(v) == 1 else v",
          "    return data",
          "def write_outputs(outputs=None, content=None, route=None, state_patch=None, verdict=None):",
          "    payload = {}",
          "    if outputs is not None:",
          "        payload['outputs'] = outputs",
          "    if content is not None:",
          "        payload['content'] = content",
          "    if route is not None:",
          "        payload['route'] = route",
          "    if state_patch is not None:",
          "        payload['statePatch'] = state_patch",
          "    if verdict is not None:",
          "        payload['verdict'] = verdict",
          "    print('__CALCITE_OUTPUTS_JSON__:' + json.dumps(payload, ensure_ascii=False))",
        ].join("\n"),
        "utf8",
      );

      const mounts = this.opts.resolveMountGrants?.(req.mountGrants) ?? [];
      const allowedReadMounts = mounts.map((m) => resolve(m.rootDir));
      const allowedWriteMounts = mounts
        .filter((m) => m.access === "readwrite")
        .map((m) => resolve(m.rootDir));
      const blockedDirs = [
        resolve(join(homedir(), ".calcite", "agent")),
        ...(this.opts.agentDir ? [resolve(this.opts.agentDir)] : []),
        resolve(cwd, ".git"),
        resolve(cwd, ".calcite"),
      ];
      if (!pyFile) {
        pyFile = join(tempPyDir, "script.py");
        writeFileSync(pyFile, cfg.code ?? "", "utf8");
      }

      const pyExportName = pyEntryFile !== "" && typeof cfg.exportName === "string" ? cfg.exportName.trim() : "";
      const runnerTailLines = pyExportName
        ? [
            `import calcite_io as _calcite_io, json as _json`,
            `_ns = runpy.run_path(${JSON.stringify(pyFile)}, run_name='__calcite_mod__')`,
            `_fn = _ns.get(${JSON.stringify(pyExportName)})`,
            `if not callable(_fn):`,
            `    raise RuntimeError('module_export_not_found: 未在 Python 模块中找到函数 ' + ${JSON.stringify(pyExportName)})`,
            `_ret = _fn(_calcite_io.read_inputs())`,
            `if isinstance(_ret, dict):`,
            `    _calcite_io.write_outputs(outputs=_ret.get('outputs') or _ret.get('portOutputs'), content=_ret.get('content'), route=_ret.get('route'), state_patch=_ret.get('statePatch') or _ret.get('state_patch'), verdict=_ret.get('verdict'))`,
            `elif _ret is not None:`,
            `    _calcite_io.write_outputs(content=str(_ret) if not isinstance(_ret, (list, dict)) else _json.dumps(_ret, ensure_ascii=False))`,
          ]
        : [`runpy.run_path(${JSON.stringify(pyFile)}, run_name='__main__')`];

      const runnerFile = join(tempPyDir, "_calcite_runner.py");
      writeFileSync(
        runnerFile,
        [
          "import os, runpy, sys, threading",
          `_IS_WIN = (os.name == 'nt')`,
          `_RAW_BLOCKED = ${JSON.stringify(blockedDirs)}`,
          `_RAW_WRITE_ROOTS = ${JSON.stringify([resolve(cwd), resolve(tempPyDir), ...allowedWriteMounts])}`,
          `_RAW_MOUNT_READ_ROOTS = ${JSON.stringify(allowedReadMounts)}`,
          "def _norm(p):",
          "    rp = os.path.realpath(os.path.abspath(p))",
          "    return rp.lower() if _IS_WIN else rp",
          "def _under(path_norm, roots):",
          "    sep = os.sep",
          "    for r in roots:",
          "        if not r:",
          "            continue",
          "        if path_norm == r or path_norm.startswith(r + sep):",
          "            return True",
          "    return False",
          "_BLOCKED_DIRS = [_norm(d) for d in _RAW_BLOCKED if d]",
          "_WRITE_ROOTS = [_norm(d) for d in _RAW_WRITE_ROOTS if d]",
          "_STDLIB_CANDIDATES = [",
          "    getattr(sys, 'prefix', ''),",
          "    getattr(sys, 'base_prefix', ''),",
          "    getattr(sys, 'exec_prefix', ''),",
          "    getattr(sys, 'base_exec_prefix', ''),",
          "    os.path.dirname(getattr(os, '__file__', '') or ''),",
          "    os.path.dirname(getattr(sys, 'executable', '') or ''),",
          "]",
          "for _sp in list(sys.path):",
          "    if isinstance(_sp, str) and _sp and _sp not in ('.', ''):",
          "        _STDLIB_CANDIDATES.append(_sp)",
          "_READ_ROOTS = []",
          "for _r in _RAW_WRITE_ROOTS + _RAW_MOUNT_READ_ROOTS + _STDLIB_CANDIDATES:",
          "    if not _r:",
          "        continue",
          "    try:",
          "        _nr = _norm(_r)",
          "        if _nr and _nr not in _READ_ROOTS:",
          "            _READ_ROOTS.append(_nr)",
          "    except Exception:",
          "        pass",
          "_DEVNULL_NORM = _norm(os.devnull) if getattr(os, 'devnull', None) else ''",
          "def _extract_path_str(raw):",
          "    if raw is None or isinstance(raw, int):",
          "        return None",
          "    try:",
          "        p = os.fspath(raw)",
          "    except TypeError:",
          "        return None",
          "    if isinstance(p, bytes):",
          "        try:",
          "            p = p.decode('utf-8', 'ignore')",
          "        except Exception:",
          "            return None",
          "    if not isinstance(p, str) or not p:",
          "        return None",
          "    return p",
          "def _has_forbidden_segment(p):",
          "    for seg in p.replace('\\\\', '/').split('/'):",
          "        if not seg:",
          "            continue",
          "        low = seg.rstrip('. ').lower()",
          "        if low in ('.git', '.calcite'):",
          "            return True",
          "    return False",
          "def _is_blocked_path(p, n):",
          "    if '\\x00' in p:",
          "        return True",
          "    if _has_forbidden_segment(p) or _has_forbidden_segment(n):",
          "        return True",
          "    if _under(n, _BLOCKED_DIRS):",
          "        return True",
          "    fwd = n.replace('\\\\', '/')",
          "    if '/.calcite/agent/' in fwd or fwd.endswith('/.calcite/agent') or fwd.endswith('/.calcite/agent/auth.json'):",
          "        return True",
          "    return False",
          "def _check_path(raw, write=False):",
          "    p = _extract_path_str(raw)",
          "    if p is None:",
          "        return",
          "    n = _norm(p)",
          "    if _DEVNULL_NORM and n == _DEVNULL_NORM:",
          "        return",
          "    if _is_blocked_path(p, n):",
          "        raise PermissionError(f'SANDBOX_PATH_DENIED: Python 沙箱拦截受保护路径访问 ({p})')",
          "    allowed = _WRITE_ROOTS if write else _READ_ROOTS",
          "    if not _under(n, allowed):",
          "        raise PermissionError(f'SANDBOX_PATH_DENIED: Python 沙箱拦截越界路径访问 ({p})')",
          "_READ_PATH_EVENTS = frozenset({",
          "    'os.listdir', 'os.scandir', 'glob.glob', 'pathlib.Path.glob',",
          "})",
          "_WRITE_PATH_EVENTS = frozenset({",
          "    'os.remove', 'os.unlink', 'os.rmdir', 'os.mkdir', 'os.chmod', 'os.chdir',",
          "})",
          "_DUAL_WRITE_EVENTS = frozenset({'os.rename', 'os.replace', 'shutil.copyfile'})",
          "_BLOCKED_PROC_EVENTS = frozenset({",
          "    'subprocess.Popen', 'os.system', 'os.popen', 'os.spawn', 'os.exec',",
          "    'os.posix_spawn', 'os.fork', 'os.forkpty',",
          "})",
          "_WRITE_FLAGS = 0",
          "for _fn in ('O_WRONLY', 'O_RDWR', 'O_CREAT', 'O_APPEND', 'O_TRUNC'):",
          "    _WRITE_FLAGS |= getattr(os, _fn, 0)",
          "_audit_tls = threading.local()",
          "def _calcite_audit(event, args):",
          "    if getattr(_audit_tls, 'active', False):",
          "        return",
          "    _audit_tls.active = True",
          "    try:",
          "        if event in _BLOCKED_PROC_EVENTS:",
          "            raise PermissionError(f'SANDBOX_PATH_DENIED: Python 沙箱禁止派生子进程 ({event})')",
          "        if event == 'open' and len(args) >= 1:",
          "            mode = args[1] if len(args) >= 2 else None",
          "            flags = args[2] if len(args) >= 3 else 0",
          "            is_write = (isinstance(mode, str) and any(c in mode for c in 'wax+')) or (isinstance(flags, int) and bool(flags & _WRITE_FLAGS))",
          "            _check_path(args[0], write=is_write)",
          "        elif event == 'sqlite3.connect' and len(args) >= 1:",
          "            db = _extract_path_str(args[0])",
          "            if db is not None and db not in ('', ':memory:'):",
          "                target_db = db[5:].split('?', 1)[0] if db.startswith('file:') else db",
          "                if target_db not in ('', ':memory:'):",
          "                    _check_path(target_db, write=True)",
          "        elif event in _READ_PATH_EVENTS and len(args) >= 1:",
          "            _check_path(args[0], write=False)",
          "        elif event in _WRITE_PATH_EVENTS and len(args) >= 1:",
          "            _check_path(args[0], write=True)",
          "        elif event in _DUAL_WRITE_EVENTS and len(args) >= 2:",
          "            _check_path(args[0], write=True)",
          "            _check_path(args[1], write=True)",
          "        elif event == 'os.stat' and len(args) >= 1:",
          "            p = _extract_path_str(args[0])",
          "            if p is not None:",
          "                n = _norm(p)",
          "                if _is_blocked_path(p, n):",
          "                    raise PermissionError(f'SANDBOX_PATH_DENIED: Python 沙箱拦截受保护路径探测 ({p})')",
          "    finally:",
          "        _audit_tls.active = False",
          "sys.addaudithook(_calcite_audit)",
          ...runnerTailLines,
        ].join("\n"),
        "utf8",
      );

      const pyBin = resolveWorkspacePythonBin(cwd);
      const quotedBin = pyBin.includes(" ") ? `"${pyBin}"` : pyBin;
      commandToRun = `${quotedBin} -B "${runnerFile}"`;
      directPythonSpawn = { bin: pyBin, args: ["-B", runnerFile] };
    }

    if (typeof commandToRun !== "string" || commandToRun.trim() === "") {
      cleanupTempPyDir();
      return { content: "", error: "script_command_missing" };
    }

    const env = buildScriptEnv(cfg.envAllowList, this.opts.baseEnv ?? process.env);
    delete env.CALCITE_AGENT_DIR;
    delete env.PI_AGENT_DIR;
    delete env.PI_CODING_AGENT_DIR;
    if (tempPyDir) {
      const sep = process.platform === "win32" ? ";" : ":";
      const pyPaths = [
        tempPyDir,
        ...(pyEntryDir && pyEntryDir !== cwd ? [pyEntryDir] : []),
        cwd,
        ...(env.PYTHONPATH ? [env.PYTHONPATH] : []),
      ];
      env.PYTHONPATH = pyPaths.join(sep);
      env.PYTHONIOENCODING = "utf-8";
      env.PYTHONNOUSERSITE = "1";
      env.PYTHONDONTWRITEBYTECODE = "1";
      if (pyInputFile) env.CALCITE_INPUT_FILE = pyInputFile;
      // 隔离 Python 用户主目录变量，防止未授信脚本借 USERPROFILE/HOME/APPDATA 探测宿主凭据目录
      env.USERPROFILE = tempPyDir;
      env.HOME = tempPyDir;
      delete env.APPDATA;
      delete env.LOCALAPPDATA;
    }
    env.CALCITE_INPUT_TEXT = req.input.slice(0, 16_384);
    env.CALCITE_PORT_INPUTS_JSON = JSON.stringify(portTexts).slice(0, 16_384);
    const startedAt = Date.now();
    const traceId = randomUUID();
    const timeoutMs =
      cfg.timeoutMs === 0
        ? 0
        : cfg.timeoutMs !== undefined && cfg.timeoutMs > 0
          ? cfg.timeoutMs
          : DEFAULT_TIMEOUT_MS;

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutState = { bytes: 0 };
    const stderrState = { bytes: 0 };
    let timedOut = false;
    let aborted = false;

    let child: ChildProcess;
    try {
      child = directPythonSpawn
        ? spawn(directPythonSpawn.bin, directPythonSpawn.args, {
            cwd,
            shell: false,
            windowsHide: true,
            detached: process.platform !== "win32",
            env,
            stdio: ["ignore", "pipe", "pipe"],
          })
        : spawn(commandToRun, {
            cwd,
            shell: true,
            windowsHide: true,
            detached: process.platform !== "win32",
            env,
            stdio: ["ignore", "pipe", "pipe"],
          });
    } catch (err) {
      cleanupTempPyDir();
      return { content: "", error: `script_spawn_failed: ${(err as Error).message}` };
    }
    const unregisterChild = getProcessSupervisor().register(child, {
      kind: cfg.runtime === "python" ? "script-python" : "script-shell",
      label: cfg.testFramework ?? cfg.runtime ?? "shell",
      owner: this.nodeUid,
      cwd,
    });

    const finished = new Promise<NodeResultV2>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const onAbort = (): void => {
        aborted = true;
        killTree(child);
      };
      if (req.signal) req.signal.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          killTree(child);
        }, timeoutMs);
        timer.unref?.();
      }

      child.stdout?.on("data", (chunk: Buffer) => appendCapped(stdoutChunks, chunk, stdoutState));
      child.stderr?.on("data", (chunk: Buffer) => appendCapped(stderrChunks, chunk, stderrState));

      child.on("error", (err) => {
        if (timer) clearTimeout(timer);
        req.signal?.removeEventListener("abort", onAbort);
        unregisterChild();
        cleanupTempPyDir();
        resolve({ content: "", error: `script_spawn_failed: ${err.message}` });
      });

      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        req.signal?.removeEventListener("abort", onAbort);
        unregisterChild();
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        const exitCode = code ?? -1;
        const testCounts = parseTestFrameworkOutput(cfg.testFramework, `${stdout}\n${stderr}`);
        const durationMs = Date.now() - startedAt;

        const result: NodeResultV2 = {
          content: stdout,
          exitCode,
          ...(testCounts ? { testCounts } : {}),
        };
        if (aborted) {
          result.error = "aborted";
        } else if (timedOut) {
          result.error = `script_timeout: ${timeoutMs}ms`;
        } else if (exitCode !== 0) {
          const stderrTail = tail(stderr).trim();
          const stdoutTail = tail(stdout).trim();
          const detail = stderrTail || stdoutTail;
          const crispReason = detail ? `exit code ${exitCode}: ${detail}` : `exit code ${exitCode}`;
          result.verdict = "REJECT";
          result.route = "fail";
          result.reason = crispReason;
          // 仅当脚本节点配置了 reject 出边（如测试验证器回流循环）时才作为可回流 REJECT 路由；
          // 线性图 / 独立试跑无 reject 出边时直接暴露真实退出码与 stderr，禁止被误吞为“缺少可用的 reject 边”。
          if ((this.node.rejectOutgoing?.length ?? 0) === 0) {
            result.error = `SCRIPT_EXIT_NONZERO (${crispReason})`;
          }
        } else {
          result.verdict = "PASS";
          result.route = "pass";
          // W23-2：解析 Python calcite_io.write_outputs() 输出的 __CALCITE_OUTPUTS_JSON__: 哨兵行
          const pyOut = extractPythonSentinelOutputs(stdout);
          if (pyOut.matched) {
            result.content = pyOut.content;
            if (pyOut.portOutputs) result.portOutputs = pyOut.portOutputs;
            if (pyOut.verdict) result.verdict = pyOut.verdict;
            if (pyOut.route) result.route = pyOut.route;
            if (pyOut.reason) result.reason = pyOut.reason;
            if (pyOut.statePatch) result.statePatch = pyOut.statePatch;
          }
        }

        const trace = {
          traceId,
          runId: this.opts.runId,
          ...(this.opts.branchId ? { branchId: this.opts.branchId } : {}),
          nodeUid: this.nodeUid,
          entry: req.entry,
          toolName: "script",
          callId: traceId,
          startedAt,
          endedAt: Date.now(),
          durationMs,
          args: { command: cfg.command, cwd, testFramework: cfg.testFramework },
          result: {
            exitCode,
            stdoutTail: tail(stdout),
            stderrTail: tail(stderr),
            ...(testCounts ? { testCounts } : {}),
            timedOut,
            aborted,
          },
          exitCode,
          status: result.error ? ("error" as const) : ("ok" as const),
          ...(result.error ? { error: result.error } : {}),
        };
        void Promise.resolve(req.hooks?.onToolTrace?.(trace))
          .catch(() => undefined)
          .finally(() => {
            cleanupTempPyDir();
            resolve(result);
          });
      });
    });

    return finished;
  }

  private createSandbox(cwd: string, req: NodeRequestV2): PathSandbox {
    const grants = req.mountGrants ?? this.node.config.mountGrants;
    const mounts = this.opts.resolveMountGrants?.(grants) ?? [];
    const allowedReadFiles = collectWiredAttachmentReadPaths(req, this.opts.resolveMountUri);
    return new PathSandbox({
      cwd,
      mounts,
      ...(allowedReadFiles.length > 0 ? { allowedReadFiles } : {}),
      allowWrite: true,
      ...(this.opts.agentDir ? { agentDir: this.opts.agentDir } : {}),
    });
  }

  private resolveSandboxedPath(
    rawPath: string,
    mode: "read" | "write",
    sandbox: PathSandbox,
  ): string {
    const trimmed = String(rawPath ?? "").trim();
    if (trimmed.startsWith("mount://")) {
      const resolved = this.opts.resolveMountUri?.(trimmed, mode);
      if (!resolved) {
        throw new SandboxAccessError(
          "SANDBOX_OUTSIDE_ROOT",
          trimmed,
          `安全围栏拦截：无法解析挂载路径（${trimmed}）`,
        );
      }
      return sandbox.assertPath(resolved, mode);
    }
    return sandbox.assertPath(trimmed, mode);
  }

  /** W8-1 + W23-2：独立 worker_threads + vm 沙箱执行内联 JS，超时/取消硬杀 Worker 零阻塞主线程。 */
  private async executeInlineJs(
    req: NodeRequestV2,
    cwd: string,
    code: string,
    timeoutMs: number,
  ): Promise<NodeResultV2> {
    if (!code.trim()) return { content: "", error: "script_code_missing" };
    if (/\bimport\s*\(/.test(code)) {
      return { content: "", error: "script_sandbox_forbidden: 禁止动态 import() 加载宿主模块" };
    }
    try {
      // 前置语法校验，确保语法错误立即可观测且与历史契约一致。
      new VmScript(`"use strict";\n(async function __calcite_check__(inputs, ctx, text, input) {\n${code}\n})`);
    } catch (err) {
      return { content: "", error: `script_syntax_error: ${(err as Error).message}` };
    }

    const startedAt = Date.now();
    const traceId = randomUUID();
    const sandbox = this.createSandbox(cwd, req);
    const portTexts: Record<string, string[]> = {};
    for (const [portId, items] of Object.entries(req.portInputs ?? {})) {
      portTexts[portId] = items.map((item) => item.content);
    }
    let parsedJson: unknown;
    try {
      let trimmed = req.input.trim();
      const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
      if (fenced) trimmed = fenced[1]!.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) parsedJson = JSON.parse(trimmed);
    } catch {
      parsedJson = undefined;
    }
    const inputs: Record<string, unknown> = {
      text: req.input,
      json: parsedJson,
      ports: portTexts,
      portItems: req.portInputs ?? {},
      attachments: req.attachments ?? [],
    };
    // W14 规范：每个入参端口 ID 直接平铺在 inputs.<portId> 上（单值直接给字符串，多路自动给数组）
    const flattenedPorts: Record<string, unknown> = {};
    for (const [portId, arr] of Object.entries(portTexts)) {
      const val = arr.length === 1 ? arr[0] : arr;
      flattenedPorts[portId] = val;
      if (!(portId in inputs)) {
        inputs[portId] = val;
      }
    }
    const portKeys = Object.keys(flattenedPorts);
    const inputIsInputs =
      flattenedPorts.in === undefined &&
      flattenedPorts.input === undefined &&
      flattenedPorts.default === undefined &&
      portKeys.length > 1;
    const primaryInput: unknown = inputIsInputs
      ? inputs
      : flattenedPorts.in !== undefined
        ? flattenedPorts.in
        : flattenedPorts.input !== undefined
          ? flattenedPorts.input
          : flattenedPorts.default !== undefined
            ? flattenedPorts.default
            : portKeys.length === 1
              ? flattenedPorts[portKeys[0]!]
              : req.input;

    const sab = new SharedArrayBuffer(WORKER_RPC_SAB_BYTES);
    const ctrl = new Int32Array(sab, 0, 2);
    const dataView = new Uint8Array(sab, 8);
    const maxRpcBytes = dataView.length;

    const writeRpcReply = (ok: boolean, text: string): void => {
      const buf = Buffer.from(text, "utf8");
      if (buf.length > maxRpcBytes) {
        const errBuf = Buffer.from("script_rpc_payload_too_large", "utf8");
        dataView.set(errBuf, 0);
        Atomics.store(ctrl, 1, errBuf.length);
        Atomics.store(ctrl, 0, 2);
      } else {
        dataView.set(buf, 0);
        Atomics.store(ctrl, 1, buf.length);
        Atomics.store(ctrl, 0, ok ? 1 : 2);
      }
      Atomics.notify(ctrl, 0, 1);
    };

    const result = await new Promise<NodeResultV2>((resolveRun) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let worker: Worker;

      const finish = (res: NodeResultV2, shouldTerminate: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        req.signal?.removeEventListener("abort", onAbort);
        if (shouldTerminate && worker) {
          void worker.terminate().catch(() => undefined);
        }
        resolveRun(res);
      };

      const onAbort = (): void => {
        finish({ content: "", error: "aborted" }, true);
      };

      try {
        worker = new Worker(INLINE_JS_WORKER_SOURCE, {
          eval: true,
          env: {},
          workerData: {
            code,
            inputsJson: JSON.stringify(inputs),
            ctxMetaJson: JSON.stringify({
              cwd,
              workspaceDir: cwd,
              nodeUid: this.nodeUid,
              entry: req.entry,
              blackboard: req.blackboardSlice,
              mountGrants: req.mountGrants ?? [],
            }),
            textJson: JSON.stringify(req.input),
            inputJson: inputIsInputs ? "null" : JSON.stringify(primaryInput ?? null),
            inputIsInputs,
            sab,
          },
          resourceLimits: { maxOldGenerationSizeMb: 128 },
        });
      } catch (err) {
        finish({ content: "", error: `script_worker_failed: ${(err as Error).message}` }, false);
        return;
      }

      if (req.signal) {
        if (req.signal.aborted) {
          onAbort();
          return;
        }
        req.signal.addEventListener("abort", onAbort, { once: true });
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          finish({ content: "", error: `script_timeout: ${timeoutMs}ms` }, true);
        }, timeoutMs);
        timer.unref?.();
      }

      worker.on("message", (msg: unknown) => {
        if (settled || !msg || typeof msg !== "object") return;
        const rec = msg as Record<string, unknown>;
        if (rec.type === "rpc") {
          try {
            const op = String(rec.op ?? "");
            const args = JSON.parse(String(rec.argsJson ?? "[]")) as unknown[];
            if (op === "readFile") {
              const abs = this.resolveSandboxedPath(String(args[0] ?? ""), "read", sandbox);
              const content = readFileSync(abs, "utf8");
              writeRpcReply(true, JSON.stringify(content));
            } else if (op === "writeFile") {
              const relPath = String(args[0] ?? "");
              const content = String(args[1] ?? "");
              const abs = this.resolveSandboxedPath(relPath, "write", sandbox);
              mkdirSync(dirname(abs), { recursive: true });
              writeFileSync(abs, content, "utf8");
              writeRpcReply(true, JSON.stringify(relPath));
            } else if (op === "listDir") {
              const relPath = String(args[0] ?? ".") || ".";
              const withFileTypes = Boolean(args[1]);
              const abs = this.resolveSandboxedPath(relPath, "read", sandbox);
              const entries = readdirSync(abs, { withFileTypes: true }).filter(
                (ent) => ent.name !== ".git" && ent.name !== ".calcite",
              );
              const out = withFileTypes
                ? entries.map((ent) => ({
                    name: ent.name,
                    isFile: ent.isFile(),
                    isDirectory: ent.isDirectory(),
                  }))
                : entries.map((ent) => ent.name);
              writeRpcReply(true, JSON.stringify(out));
            } else if (op === "exists") {
              const relPath = String(args[0] ?? "");
              try {
                const abs = this.resolveSandboxedPath(relPath, "read", sandbox);
                writeRpcReply(true, JSON.stringify(existsSync(abs)));
              } catch {
                writeRpcReply(true, "false");
              }
            } else if (op === "stat") {
              const relPath = String(args[0] ?? "");
              const abs = this.resolveSandboxedPath(relPath, "read", sandbox);
              const st = statSync(abs);
              writeRpcReply(
                true,
                JSON.stringify({
                  size: st.size,
                  mtimeMs: st.mtimeMs,
                  isFile: st.isFile(),
                  isDirectory: st.isDirectory(),
                }),
              );
            } else if (op === "mkdir") {
              const relPath = String(args[0] ?? "");
              const abs = this.resolveSandboxedPath(relPath, "write", sandbox);
              mkdirSync(abs, { recursive: true });
              writeRpcReply(true, JSON.stringify(relPath));
            } else if (op === "deleteFile") {
              const relPath = String(args[0] ?? "");
              const recursive = Boolean(args[1]);
              const abs = this.resolveSandboxedPath(relPath, "write", sandbox);
              if (abs === cwd) {
                throw new Error("sandbox_delete_root_blocked: 禁止删除工作区根目录");
              }
              rmSync(abs, { recursive, force: true });
              writeRpcReply(true, "true");
            } else if (op === "parseOffice") {
              const abs = this.resolveSandboxedPath(String(args[0] ?? ""), "read", sandbox);
              const parsed = parseOfficeFile(abs);
              writeRpcReply(true, JSON.stringify(parsed));
            } else {
              writeRpcReply(false, `unknown_script_rpc_op: ${op}`);
            }
          } catch (err) {
            writeRpcReply(false, err instanceof Error ? err.message : String(err));
          }
          return;
        }
        if (rec.type === "result") {
          if (rec.ok === true) {
            const val = rec.hasValue === false ? undefined : rec.value;
            finish(normalizeJsScriptOutput(val), false);
          } else {
            const msgText = typeof rec.error === "string" ? rec.error : "script_runtime_error";
            const errText = rec.isSyntaxError === true ? `script_syntax_error: ${msgText}` : msgText;
            finish({ content: "", error: errText }, false);
          }
        }
      });

      worker.on("error", (err) => {
        finish({ content: "", error: err instanceof Error ? err.message : String(err) }, false);
      });

      worker.on("exit", (exitCode) => {
        if (!settled) {
          finish({ content: "", error: `script_worker_exited: code=${exitCode}` }, false);
        }
      });
    });

    const trace = {
      traceId,
      runId: this.opts.runId,
      ...(this.opts.branchId ? { branchId: this.opts.branchId } : {}),
      nodeUid: this.nodeUid,
      entry: req.entry,
      toolName: "script_js",
      callId: traceId,
      startedAt,
      endedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      args: { runtime: "js", cwd, codeLength: code.length },
      result: {
        contentPreview: tail(result.content, 1000),
        portOutputKeys: Object.keys(result.portOutputs ?? {}),
        ...(result.route ? { route: result.route } : {}),
      },
      exitCode: result.error ? 1 : 0,
      status: result.error ? ("error" as const) : ("ok" as const),
      ...(result.error ? { error: result.error } : {}),
    };
    await Promise.resolve(req.hooks?.onToolTrace?.(trace)).catch(() => undefined);
    return result;
  }

  /** W14：内化 6 类零代码确定性系统功能格执行器。 */
  private async executeSystemOp(
    req: NodeRequestV2,
    cwd: string,
    op: SystemOpName,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<NodeResultV2> {
    const startedAt = Date.now();
    const traceId = randomUUID();
    const sandbox = this.createSandbox(cwd, req);
    const portTexts: Record<string, string[]> = {};
    for (const [portId, items] of Object.entries(req.portInputs ?? {})) {
      portTexts[portId] = items.map((i) => i.content);
    }

    let result: NodeResultV2;
    try {
      switch (op) {
        case "doc_parse": {
          const candidates: Array<{ path: string; explicit: boolean }> = [];
          const explicitPath = typeof params.relativePath === "string" ? params.relativePath.trim() : "";
          if (explicitPath) candidates.push({ path: explicitPath, explicit: true });
          for (const att of req.attachments ?? []) {
            if (att.uri) candidates.push({ path: att.uri, explicit: false });
          }
          if (candidates.length === 0 && req.input.trim() && detectOfficeKind(req.input.trim())) {
            candidates.push({ path: req.input.trim(), explicit: false });
          }
          const docs = [];
          for (const item of candidates) {
            if (item.path.startsWith("mount://") && !this.opts.resolveMountUri) {
              if (item.explicit) {
                throw new SandboxAccessError("SANDBOX_OUTSIDE_ROOT", item.path, `未配置挂载解析器，无法读取 ${item.path}`);
              }
              continue;
            }
            const abs = this.resolveSandboxedPath(item.path, "read", sandbox);
            if (existsSync(abs) && detectOfficeKind(abs)) {
              docs.push(parseOfficeFile(abs));
            }
          }
          if (docs.length === 0) {
            const fallbackMd = req.input.trim() || "（未检测到可解析的 PDF / Word / PPT / Excel / CSV 文件）";
            result = normalizeJsScriptOutput({ content: fallbackMd, outputs: { markdown: fallbackMd, json: JSON.stringify({ docs: [] }) } });
          } else {
            const markdown = docs.map((d) => d.markdown).join("\n\n---\n\n");
            const jsonText = JSON.stringify(docs.length === 1 ? docs[0] : docs, null, 2);
            result = normalizeJsScriptOutput({ content: markdown, outputs: { markdown, json: jsonText } });
          }
          break;
        }
        case "table_ops": {
          let headers: string[] = [];
          let rows: string[][] = [];
          const rawInput = req.input.trim();
          const explicitPath = typeof params.relativePath === "string" ? params.relativePath.trim() : "";
          const tableAttachment = !explicitPath
            ? (req.attachments ?? []).find((att) => {
                const uriExt = extname(att.uri ?? "").toLowerCase();
                const nameExt = extname(att.name ?? "").toLowerCase();
                return [".csv", ".tsv", ".xlsx"].includes(uriExt) || [".csv", ".tsv", ".xlsx"].includes(nameExt);
              })
            : undefined;
          const filePathToParse = explicitPath || tableAttachment?.uri || "";
          if (filePathToParse) {
            const abs = this.resolveSandboxedPath(filePathToParse, "read", sandbox);
            const parsed = parseOfficeFile(abs);
            const sheet = parsed.sheets?.[0];
            if (sheet) {
              headers = sheet.headers;
              rows = sheet.rows;
            }
          } else if (rawInput.startsWith("[") || rawInput.startsWith("{")) {
            let parsedJson: unknown;
            try {
              parsedJson = JSON.parse(rawInput) as unknown;
            } catch {
              parsedJson = undefined;
            }
            if (parsedJson !== undefined) {
              const arr = Array.isArray(parsedJson)
                ? parsedJson
                : Array.isArray((parsedJson as { rows?: unknown }).rows)
                  ? (parsedJson as { rows: unknown[] }).rows
                  : Array.isArray((parsedJson as { sheets?: Array<{ headers: string[]; rows: string[][] }> }).sheets?.[0]?.rows)
                    ? (() => {
                        const s = (parsedJson as { sheets: Array<{ headers: string[]; rows: string[][] }> }).sheets[0]!;
                        headers = s.headers;
                        return s.rows;
                      })()
                    : [];
              if (headers.length === 0 && arr.length > 0 && typeof arr[0] === "object" && arr[0] !== null && !Array.isArray(arr[0])) {
                headers = Object.keys(arr[0] as Record<string, unknown>);
                rows = arr.map((obj) => headers.map((h) => String((obj as Record<string, unknown>)[h] ?? "")));
              } else if (arr.length > 0 && Array.isArray(arr[0])) {
                rows = (arr as unknown[][]).map((r) => r.map((c) => String(c ?? "")));
              }
            }
          } else if (rawInput) {
            const parsed = parseCsvText(rawInput);
            headers = parsed[0] ?? [];
            rows = parsed.slice(1);
          }

          const filterCol = typeof params.filterColumn === "string" ? params.filterColumn.trim() : "";
          const filterContains = typeof params.filterContains === "string" ? params.filterContains.trim() : "";
          if (filterCol && filterContains) {
            const colIdx = headers.findIndex((h) => h.trim() === filterCol);
            if (colIdx >= 0) {
              rows = rows.filter((r) => String(r[colIdx] ?? "").toLowerCase().includes(filterContains.toLowerCase()));
            }
          }
          const dedupeCol = typeof params.dedupeBy === "string" ? params.dedupeBy.trim() : "";
          if (dedupeCol) {
            const colIdx = headers.findIndex((h) => h.trim() === dedupeCol);
            if (colIdx >= 0) {
              const seen = new Set<string>();
              rows = rows.filter((r) => {
                const key = String(r[colIdx] ?? "");
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
              });
            }
          }
          const pickRaw = typeof params.pickColumns === "string" ? params.pickColumns.trim() : "";
          if (pickRaw) {
            const wanted = pickRaw.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
            const idxs = wanted.map((w) => headers.findIndex((h) => h.trim() === w)).filter((i) => i >= 0);
            if (idxs.length > 0) {
              headers = idxs.map((i) => headers[i]!);
              rows = rows.map((r) => idxs.map((i) => r[i] ?? ""));
            }
          }

          const objects = rows.map((r) => Object.fromEntries(headers.map((h, i) => [h || `col_${i + 1}`, r[i] ?? ""])));
          const csvEsc = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, "\"\"")}"` : v);
          const csvText = [headers.map(csvEsc).join(","), ...rows.map((r) => r.map(csvEsc).join(","))].join("\n");
          const mdLines =
            headers.length > 0
              ? [
                  `| ${headers.join(" | ")} |`,
                  `| ${headers.map(() => "---").join(" | ")} |`,
                  ...rows.slice(0, 50).map((r) => `| ${headers.map((_, i) => String(r[i] ?? "").replace(/\|/g, "\\|")).join(" | ")} |`),
                ].join("\n")
              : "（空表格）";
          result = normalizeJsScriptOutput({
            content: mdLines,
            outputs: {
              json: JSON.stringify(objects, null, 2),
              csv: csvText,
              markdown: mdLines,
            },
          });
          break;
        }
        case "template_merge": {
          const tpl = typeof params.template === "string" && params.template.trim()
            ? params.template
            : "{{in_1}}\n\n---\n\n{{in_2}}";
          const rendered = tpl.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_, key: string) => {
            if (key === "text" || key === "input") return req.input;
            const list = portTexts[key];
            if (list && list.length > 0) return list.join("\n");
            return "";
          });
          result = normalizeJsScriptOutput({ content: rendered, outputs: { text: rendered } });
          break;
        }
        case "rule_router": {
          const mode = String(params.mode ?? "contains");
          const pattern = String(params.pattern ?? "");
          const sourceText = req.input ?? "";
          let matched = false;
          if (mode === "not_empty") {
            matched = sourceText.trim().length > 0;
          } else if (mode === "regex") {
            if (pattern) {
              try {
                matched = new RegExp(pattern, "i").test(sourceText);
              } catch (err) {
                throw new Error(
                  `规则路由正则无效（${pattern}）：${err instanceof Error ? err.message : String(err)}`,
                );
              }
            } else {
              matched = false;
            }
          } else if (mode === "json_equals") {
            const field = String(params.jsonField ?? "");
            try {
              const obj = JSON.parse(sourceText) as Record<string, unknown>;
              matched = String(obj?.[field] ?? "") === pattern;
            } catch {
              matched = false;
            }
          } else {
            matched = pattern ? sourceText.toLowerCase().includes(pattern.toLowerCase()) : sourceText.trim().length > 0;
          }
          result = normalizeJsScriptOutput({
            content: sourceText,
            verdict: matched ? "PASS" : "REJECT",
            route: matched ? "pass" : "reject",
            reason: matched ? "规则匹配通过" : `未命中规则（${mode}: ${pattern}）`,
            outputs: { [matched ? "pass" : "reject"]: sourceText },
          });
          break;
        }
        case "http_request": {
          const url = String(params.url ?? "").trim();
          const allowPrivateNetwork = this.opts.allowPrivateNetwork === true;
          let currentUrl = await assertSafeOutboundUrl(url, { allowPrivateNetwork });
          const method = String(params.method ?? "GET").toUpperCase();
          const headers: Record<string, string> = {};
          if (typeof params.headersJson === "string" && params.headersJson.trim()) {
            const parsed = JSON.parse(params.headersJson) as Record<string, unknown>;
            for (const [k, v] of Object.entries(parsed)) headers[k] = String(v);
          }
          const bodyTpl = typeof params.body === "string" ? params.body : "";
          const body = bodyTpl ? bodyTpl.replace(/\{\{\s*text\s*\}\}/g, req.input) : undefined;
          const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
          if (req.signal) signals.push(req.signal);
          const combinedSignal = AbortSignal.any(signals);

          let resp: Response | undefined;
          let currentMethod = method;
          let currentBody = body;
          for (let hop = 0; hop <= MAX_HTTP_REDIRECTS; hop += 1) {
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
              if (hop === MAX_HTTP_REDIRECTS) {
                throw new Error(`ssrf_blocked: 重定向次数超过上限（${MAX_HTTP_REDIRECTS}）`);
              }
              const nextRaw = new URL(loc, currentUrl).toString();
              const nextUrl = await assertSafeOutboundUrl(nextRaw, { allowPrivateNetwork });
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
          const text = await finalResp.text();
          const allowHttpError = params.allowHttpError === true;
          const httpOutputs = {
            text,
            status: String(finalResp.status),
            json:
              text.trim().startsWith("{") || text.trim().startsWith("[")
                ? text
                : JSON.stringify({ status: finalResp.status, text }),
          };
          if (!finalResp.ok && !allowHttpError) {
            result = {
              content: text,
              error: `HTTP ${finalResp.status}: ${text.slice(0, 260) || finalResp.statusText || "request_failed"}`,
              verdict: "REJECT",
              portOutputs: {
                text: { content: httpOutputs.text, dataType: "text" },
                status: { content: httpOutputs.status, dataType: "text" },
                json: { content: httpOutputs.json, dataType: "json" },
              },
            };
          } else {
            result = normalizeJsScriptOutput({
              content: text,
              outputs: httpOutputs,
            });
          }
          break;
        }
        case "file_export": {
          const now = new Date();
          const dateStr = now.toISOString().slice(0, 10);
          const tsStr = String(now.getTime());
          const rawPath = String(params.relativePath ?? "outputs/export-{{date}}.md").trim();
          const relPath = rawPath.replace(/\{\{\s*date\s*\}\}/g, dateStr).replace(/\{\{\s*timestamp\s*\}\}/g, tsStr);
          const abs = this.resolveSandboxedPath(relPath, "write", sandbox);
          mkdirSync(dirname(abs), { recursive: true });
          const body = req.input ?? "";
          writeFileSync(abs, body, "utf8");
          result = normalizeJsScriptOutput({
            content: `已导出至 ${relPath}（${Buffer.byteLength(body, "utf8")} 字节）`,
            outputs: { path: relPath, text: body },
          });
          break;
        }
        case "state_patch": {
          const rawOps = Array.isArray(params.stateOps) ? (params.stateOps as StatePatchOpDef[]) : [];
          let parsedInputJson: unknown;
          try {
            const trimmed = (req.input ?? "").trim();
            if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
              parsedInputJson = JSON.parse(trimmed);
            }
          } catch {
            parsedInputJson = undefined;
          }
          const readPath = (root: unknown, dotPath: string): unknown => {
            if (!dotPath) return root;
            let cur: unknown = root;
            for (const seg of dotPath.split(".").filter(Boolean)) {
              if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
              cur = Array.isArray(cur) ? cur[Number(seg)] : (cur as Record<string, unknown>)[seg];
            }
            return cur;
          };
          const workingState = new Map<string, unknown>();
          for (const [k, entry] of Object.entries(req.blackboardSlice ?? {})) {
            workingState.set(k, entry?.value);
          }

          const resolveExpr = (rawVal: unknown): unknown => {
            if (typeof rawVal !== "string") return rawVal;
            const trimmed = rawVal.trim();
            if (trimmed === "$input") return req.input ?? "";
            if (trimmed === "$json") return parsedInputJson;
            if (trimmed.startsWith("$json.")) {
              return readPath(parsedInputJson, trimmed.slice("$json.".length));
            }
            if (trimmed.startsWith("$blackboard.")) {
              const tailPath = trimmed.slice("$blackboard.".length);
              const [bbKey, ...rest] = tailPath.split(".");
              const baseVal = bbKey
                ? workingState.has(bbKey)
                  ? workingState.get(bbKey)
                  : req.blackboardSlice?.[bbKey]?.value
                : undefined;
              return rest.length > 0 ? readPath(baseVal, rest.join(".")) : baseVal;
            }
            return rawVal;
          };

          const statePatch: Record<string, unknown> = {};
          const summary: Record<string, unknown> = {};

          for (const item of rawOps) {
            if (!item || typeof item.key !== "string" || !item.key.trim()) continue;
            const key = item.key.trim();
            const prev = workingState.get(key);
            const resolved = item.value === undefined ? (req.input ?? "") : resolveExpr(item.value);
            let nextVal: unknown;
            switch (item.op) {
              case "increment": {
                const delta = typeof item.delta === "number" && Number.isFinite(item.delta) ? item.delta : 1;
                const baseNum = typeof prev === "number" && Number.isFinite(prev) ? prev : Number(prev ?? 0) || 0;
                nextVal = baseNum + delta;
                break;
              }
              case "append": {
                const baseArr = Array.isArray(prev) ? [...prev] : prev === undefined ? [] : [prev];
                const additions = Array.isArray(resolved) ? resolved : [resolved];
                let combined = [...baseArr, ...additions];
                if (typeof item.maxItems === "number" && item.maxItems > 0 && combined.length > item.maxItems) {
                  combined = combined.slice(-Math.floor(item.maxItems));
                }
                nextVal = combined;
                break;
              }
              case "merge": {
                const prevObj =
                  prev !== null && typeof prev === "object" && !Array.isArray(prev)
                    ? (prev as Record<string, unknown>)
                    : {};
                let nextObj: Record<string, unknown> = {};
                if (resolved !== null && typeof resolved === "object" && !Array.isArray(resolved)) {
                  nextObj = resolved as Record<string, unknown>;
                } else if (typeof resolved === "string" && resolved.trim().startsWith("{")) {
                  try {
                    const p = JSON.parse(resolved);
                    if (p && typeof p === "object" && !Array.isArray(p)) nextObj = p as Record<string, unknown>;
                  } catch {
                    /* ignore */
                  }
                }
                nextVal = { ...prevObj, ...nextObj };
                break;
              }
              case "trim_messages": {
                const baseArr = Array.isArray(prev) ? [...prev] : [];
                const cap = typeof item.maxItems === "number" && item.maxItems > 0 ? Math.floor(item.maxItems) : 20;
                nextVal = baseArr.length > cap ? baseArr.slice(-cap) : baseArr;
                break;
              }
              case "set":
              default:
                nextVal = resolved;
                break;
            }
            workingState.set(key, nextVal);
            summary[key] = nextVal;
            statePatch[key] = { __calciteStateOp: "replace", value: nextVal };
          }
          const outJson = JSON.stringify(summary, null, 2);
          result = normalizeJsScriptOutput({
            content: outJson,
            outputs: { out: outJson },
            statePatch,
          });
          break;
        }
        default:
          result = { content: "", error: `unknown_system_op: ${String(op)}` };
      }
    } catch (err) {
      result = { content: "", error: `system_op_failed(${op}): ${(err as Error).message}` };
    }

    const trace = {
      traceId,
      runId: this.opts.runId,
      ...(this.opts.branchId ? { branchId: this.opts.branchId } : {}),
      nodeUid: this.nodeUid,
      entry: req.entry,
      toolName: `system_${op}`,
      callId: traceId,
      startedAt,
      endedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      args: { runtime: "system", systemOp: op, cwd },
      result: {
        contentPreview: tail(result.content, 1000),
        portOutputKeys: Object.keys(result.portOutputs ?? {}),
        ...(result.route ? { route: result.route } : {}),
      },
      exitCode: result.error ? 1 : 0,
      status: result.error ? ("error" as const) : ("ok" as const),
      ...(result.error ? { error: result.error } : {}),
    };
    await Promise.resolve(req.hooks?.onToolTrace?.(trace)).catch(() => undefined);
    return result;
  }

  async reset(): Promise<void> {
    /* 无状态 */
  }

  refresh(): void {
    /* 无状态 */
  }

  dispose(): void {
    /* 无状态 */
  }
}

export interface ScriptDryRunInput {
  runtime: "js" | "python" | "command" | "system";
  code?: string;
  command?: string;
  systemOp?: SystemOpName;
  systemParams?: Record<string, unknown>;
  sampleInputText?: string;
  samplePorts?: Record<string, string>;
  cwd: string;
  timeoutMs?: number;
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined;
  resolveMountGrants?(grants: readonly (NodeMountGrant | string)[] | undefined): SandboxMount[];
  agentDir?: string;
  allowPrivateNetwork?: boolean;
}

export interface ScriptDryRunResult {
  ok: boolean;
  durationMs: number;
  content: string;
  portOutputs?: Record<string, { content: string }>;
  verdict?: "PASS" | "REJECT";
  route?: string;
  error?: string;
}

/** W14：代码编辑器与系统功能格的独立沙箱试跑（喂假数据即刻验证输入/输出范式，无需启动整张图）。 */
export async function dryRunScript(input: ScriptDryRunInput): Promise<ScriptDryRunResult> {
  const started = Date.now();
  const plan: CompiledNodePlan = {
    uid: "__dry_run__",
    primitive: "script",
    config: {
      label: "Dry-Run",
      persona: "",
      toolMode: "none",
      tools: [],
      references: [],
      outputContract: { mode: "text" },
      joinPolicy: "AND",
      retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
      blackboardReads: [],
      blackboardWrites: [],
      workspaceIsolation: "shared",
      snapshotBeforeRun: false,
      script: {
        runtime: input.runtime,
        command: input.command ?? "",
        ...(input.code !== undefined ? { code: input.code } : {}),
        ...(input.systemOp ? { systemOp: input.systemOp } : {}),
        ...(input.systemParams ? { systemParams: input.systemParams } : {}),
        timeoutMs: input.timeoutMs ?? 15_000,
      },
    },
    configHash: "dry-run",
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
    execMode: "active",
  };
  const portInputs: Record<string, Array<{ fromNodeUid: string; content: string }>> = {};
  for (const [k, v] of Object.entries(input.samplePorts ?? {})) {
    portInputs[k] = [{ fromNodeUid: "mock", content: String(v ?? "") }];
  }
  const exec = new ScriptNodeExecutor(plan, {
    runId: "dry-run",
    ...(input.resolveMountUri ? { resolveMountUri: input.resolveMountUri } : {}),
    ...(input.resolveMountGrants ? { resolveMountGrants: input.resolveMountGrants } : {}),
    ...(input.agentDir ? { agentDir: input.agentDir } : {}),
    ...(input.allowPrivateNetwork !== undefined ? { allowPrivateNetwork: input.allowPrivateNetwork } : {}),
  });
  const res = await exec.execute({
    node: plan,
    entry: 1,
    input: input.sampleInputText ?? "",
    portInputs,
    cwd: input.cwd,
    blackboardSlice: {},
  });
  return {
    ok: !res.error,
    durationMs: Date.now() - started,
    content: res.content,
    ...(res.portOutputs ? { portOutputs: res.portOutputs } : {}),
    ...(res.verdict ? { verdict: res.verdict } : {}),
    ...(res.route ? { route: res.route } : {}),
    ...(res.error ? { error: res.error } : {}),
  };
}
