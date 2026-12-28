/**
 * @calcite/node-agent —— Stage K3 Open-Standard LSP Semantic Engine (`WorkspaceLspManager`).
 *
 * 100% 开放标准、零 VS Code 依赖：
 * - 内置零安装语义分析器（TypeScript / JavaScript via `ts.LanguageService`、JSON、Markdown）；
 * - 标准 Stdio JSON-RPC 2.0 LSP 桥（`Content-Length: N\r\n\r\n` 分帧，`StdioLspClient`）；
 * - 全部外部子进程纳入 `ProcessSupervisor` 托管，`dispose()` 保证零孤儿进程。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type * as ts from "typescript";
import { getProcessSupervisor } from "./process-supervisor.ts";

export type LspSeverity = "error" | "warn" | "info";
export interface LspDiagnostic {
  line: number; column: number; endLine: number; endColumn: number;
  severity: LspSeverity; code?: string | number; message: string; source: string;
}
export interface LspHoverResult {
  contents: string;
  range?: { line: number; column: number; endLine: number; endColumn: number };
}
export interface LspLocation { path: string; line: number; column: number }
export interface LspDocumentSymbol {
  name: string;
  kind: string;
  line: number;
  column: number;
  endLine: number;
  containerName?: string;
}
export interface LspReferenceLocation {
  path: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  preview?: string;
}
export interface LspTextEdit {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  newText: string;
}
export interface LspFileRenameEdit {
  path: string;
  edits: LspTextEdit[];
}
export interface LspCompletionItem { label: string; kind: string; detail?: string; insertText?: string }
export interface ExternalLspServerSpec { id: string; languages: string[]; command: string; args: string[] }
export interface ExternalLspServerStatus {
  id: string; languages: string[]; command: string; available: boolean; running: boolean;
}
export interface LspStatusReport {
  workspaceDir: string; builtinProviders: string[]; externalServers: ExternalLspServerStatus[];
}

export const BUILTIN_LSP_PROVIDERS = ["typescript", "json", "markdown"] as const;
export const EXTERNAL_LSP_CATALOG: readonly ExternalLspServerSpec[] = [
  { id: "pyright", languages: ["python"], command: "pyright-langserver", args: ["--stdio"] },
  { id: "ruff", languages: ["python"], command: "ruff", args: ["server"] },
  { id: "rust-analyzer", languages: ["rust"], command: "rust-analyzer", args: [] },
  { id: "gopls", languages: ["go"], command: "gopls", args: [] },
  { id: "clangd", languages: ["c", "cpp"], command: "clangd", args: [] },
  { id: "typescript-language-server", languages: ["typescript", "javascript"], command: "typescript-language-server", args: ["--stdio"] },
];

const TS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const JSON_EXTS = new Set([".json"]);
const MD_EXTS = new Set([".md", ".markdown"]);
const EXT_TO_EXTERNAL_LSP: Readonly<Record<string, { langId: string; candidates: readonly string[] }>> = {
  ".py": { langId: "python", candidates: ["pyright", "ruff"] },
  ".pyi": { langId: "python", candidates: ["pyright", "ruff"] },
  ".rs": { langId: "rust", candidates: ["rust-analyzer"] },
  ".go": { langId: "go", candidates: ["gopls"] },
  ".c": { langId: "c", candidates: ["clangd"] },
  ".h": { langId: "c", candidates: ["clangd"] },
  ".cpp": { langId: "cpp", candidates: ["clangd"] },
  ".cc": { langId: "cpp", candidates: ["clangd"] },
  ".cxx": { langId: "cpp", candidates: ["clangd"] },
  ".hpp": { langId: "cpp", candidates: ["clangd"] },
};
const MAX_OVERLAYS = 64;
const MAX_DIAGNOSTICS = 100;
const MAX_COMPLETIONS = 40;
const MAX_TS_SCAN_FILES = 400;
const MAX_TS_SCAN_DIRS = 2_000;
const MAX_TS_SCAN_FILE_BYTES = 512 * 1024;
const TS_CONFIG_REFRESH_TTL_MS = 2_000;
const TS_MINIFIED_RE = /\.min\.[cm]?js$/i;
const TS_SCAN_SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".calcite",
  ".next", ".turbo", ".cache", "coverage", "test-results", ".venv", "__pycache__",
]);
export const MAX_LSP_MESSAGE_BYTES = 16 * 1024 * 1024;
export const MAX_LSP_STDERR_BYTES = 16 * 1024;

type TsModule = typeof ts;
let cachedTsPromise: Promise<TsModule | null> | undefined;

export function resolveBundledTypeScriptPath(resourcesPath?: string): string | null {
  const base = resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof base !== "string" || base.trim().length === 0) return null;
  const candidate = join(base, "typescript", "lib", "typescript.js");
  return existsSync(candidate) ? candidate : null;
}

async function loadTypeScript(): Promise<TsModule | null> {
  if (!cachedTsPromise) {
    cachedTsPromise = (async () => {
      const tryImport = async (specifier: string): Promise<TsModule | null> => {
        try {
          const mod = (await import(/* @vite-ignore */ specifier)) as { default?: TsModule } & Partial<TsModule>;
          const resolved = (mod.default ?? mod) as TsModule;
          return typeof resolved?.createLanguageService === "function" ? resolved : null;
        } catch {
          return null;
        }
      };
      const direct = await tryImport("typescript");
      if (direct) return direct;
      const bundled = resolveBundledTypeScriptPath();
      if (bundled) {
        return await tryImport(pathToFileURL(bundled).href);
      }
      return null;
    })();
  }
  return cachedTsPromise;
}

const toPosix = (p: string): string => p.split("\\").join("/");
const normKey = (p: string): string => (process.platform === "win32" ? toPosix(resolve(p)).toLowerCase() : toPosix(resolve(p)));
type LspZeroRange = { start?: { line?: number; character?: number }; end?: { line?: number; character?: number } };
const toLspPosition = (line: number, column: number): { line: number; character: number } => ({
  line: Math.max(0, Math.floor(line) - 1),
  character: Math.max(0, Math.floor(column) - 1),
});
const fromLspRange = (range?: LspZeroRange): { line: number; column: number; endLine: number; endColumn: number } => {
  const sl = range?.start?.line ?? 0, sc = range?.start?.character ?? 0;
  return { line: sl + 1, column: sc + 1, endLine: (range?.end?.line ?? sl) + 1, endColumn: (range?.end?.character ?? sc) + 1 };
};

function isWithinDir(baseReal: string, candReal: string): boolean {
  const ci = process.platform === "win32" || process.platform === "darwin";
  const rel = relative(ci ? resolve(baseReal).toLowerCase() : resolve(baseReal), ci ? resolve(candReal).toLowerCase() : resolve(candReal));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function lineColToOffset(text: string, line1: number, col1: number): number {
  const starts = lineStarts(text);
  const idx = Math.max(0, Math.min(starts.length - 1, Math.floor(line1) - 1));
  const start = starts[idx]!;
  let end = idx + 1 < starts.length ? starts[idx + 1]! : text.length;
  if (end > start && text.charCodeAt(end - 1) === 10) end -= 1;
  if (end > start && text.charCodeAt(end - 1) === 13) end -= 1;
  return Math.min(start + Math.max(0, Math.floor(col1) - 1), end);
}

function offsetToLineCol(text: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(text.length, offset));
  const starts = lineStarts(text);
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= clamped) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: clamped - starts[lo]! + 1 };
}

function commandExistsOnPath(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (/[\\/]/.test(trimmed)) return existsSync(trimmed);
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  if (!pathEnv) return false;
  const dirs = pathEnv.split(process.platform === "win32" ? ";" : ":").filter(Boolean);
  const exts = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").map((e) => e.trim().toLowerCase()).filter(Boolean)
    : [""];
  const hasExt = process.platform === "win32" && /\.[a-z0-9]+$/i.test(trimmed);
  for (const dir of dirs) {
    const cands = hasExt || process.platform !== "win32" ? [join(dir, trimmed)] : exts.map((ext) => join(dir, `${trimmed}${ext}`));
    for (const c of cands) {
      try { if (existsSync(c) && statSync(c).isFile()) return true; } catch { /* ignore */ }
    }
  }
  return false;
}

export function probeAvailableLspServers(runningIds: ReadonlySet<string> = new Set()): ExternalLspServerStatus[] {
  return EXTERNAL_LSP_CATALOG.map((s) => ({
    id: s.id, languages: [...s.languages], command: s.command, available: commandExistsOnPath(s.command), running: runningIds.has(s.id),
  }));
}

// ── Stdio JSON-RPC 2.0 LSP Framing & Client ───────────────────────

export function encodeLspMessage(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, "ascii"), body]);
}

export class LspMessageParser {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private readonly onMessage: (msg: Record<string, unknown>) => void;
  private readonly maxBufferBytes: number;
  constructor(onMessage: (msg: Record<string, unknown>) => void, maxBufferBytes = MAX_LSP_MESSAGE_BYTES) {
    this.onMessage = onMessage;
    this.maxBufferBytes = Math.max(1024, Math.floor(maxBufferBytes));
  }

  push(chunk: Buffer | Uint8Array): void {
    const inc = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this.buffer.byteLength + inc.byteLength > this.maxBufferBytes) {
      this.buffer = Buffer.alloc(0);
      throw new Error(`LSP message buffer exceeded limit (${this.maxBufferBytes} bytes)`);
    }
    this.buffer = this.buffer.length === 0 ? inc : Buffer.concat([this.buffer, inc]);
    while (true) {
      const sep = this.buffer.indexOf("\r\n\r\n");
      if (sep === -1) return;
      const m = /content-length:\s*(\d+)/i.exec(this.buffer.subarray(0, sep).toString("ascii"));
      if (!m) { this.buffer = this.buffer.subarray(sep + 4); continue; }
      const len = Number.parseInt(m[1]!, 10), start = sep + 4;
      if (!Number.isFinite(len) || len < 0) {
        this.buffer = this.buffer.subarray(start);
        continue;
      }
      if (len > this.maxBufferBytes) {
        this.buffer = Buffer.alloc(0);
        throw new Error(`LSP Content-Length (${len}) exceeded limit (${this.maxBufferBytes} bytes)`);
      }
      if (this.buffer.byteLength < start + len) return;
      const body = this.buffer.subarray(start, start + len);
      this.buffer = this.buffer.subarray(start + len);
      try {
        const parsed = JSON.parse(body.toString("utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) this.onMessage(parsed as Record<string, unknown>);
      } catch { /* skip malformed frame */ }
    }
  }
}

export interface StdioLspClientOptions {
  command: string; args?: readonly string[]; cwd: string;
  env?: NodeJS.ProcessEnv; onNotification?: (method: string, params: unknown) => void;
}

export class StdioLspClient {
  private readonly opts: StdioLspClientOptions;
  private proc: ChildProcess | null = null;
  private exitPromise: Promise<void> = Promise.resolve();
  private nextId = 1;
  private disposed = false;
  private readonly stderrChunks: Buffer[] = [];
  private stderrBytes = 0;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  constructor(opts: StdioLspClientOptions) { this.opts = opts; }
  get running(): boolean { return this.proc !== null && !this.proc.killed && this.proc.exitCode === null; }
  getStderrTail(): string { return this.stderrChunks.length > 0 ? Buffer.concat(this.stderrChunks).toString("utf8") : ""; }

  private appendStderr(chunk: Buffer): void {
    if (chunk.byteLength === 0) return;
    const slice =
      chunk.byteLength > MAX_LSP_STDERR_BYTES
        ? chunk.subarray(chunk.byteLength - MAX_LSP_STDERR_BYTES)
        : chunk;
    this.stderrChunks.push(slice);
    this.stderrBytes += slice.byteLength;
    while (this.stderrBytes > MAX_LSP_STDERR_BYTES && this.stderrChunks.length > 0) {
      const excess = this.stderrBytes - MAX_LSP_STDERR_BYTES;
      const head = this.stderrChunks[0]!;
      if (head.byteLength <= excess) {
        this.stderrChunks.shift();
        this.stderrBytes -= head.byteLength;
      } else {
        this.stderrChunks[0] = head.subarray(excess);
        this.stderrBytes -= excess;
      }
    }
  }

  start(): void {
    if (this.disposed) throw new Error("StdioLspClient already disposed");
    if (this.running) return;
    const child = spawn(this.opts.command, [...(this.opts.args ?? [])], {
      cwd: this.opts.cwd, env: { ...process.env, ...(this.opts.env ?? {}) }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    this.proc = child;
    getProcessSupervisor().register(child, { kind: "lsp", label: `lsp:${this.opts.command}`, cwd: this.opts.cwd });
    const parser = new LspMessageParser((msg) => this.handleIncoming(msg));
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stderr?.on("data", (chunk: Buffer) => this.appendStderr(chunk));
    child.stdout?.on("data", (chunk: Buffer) => {
      try {
        parser.push(chunk);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.rejectAll(error);
        this.dispose();
      }
    });
    child.on("error", (err) => this.rejectAll(err instanceof Error ? err : new Error(String(err))));
    this.exitPromise = new Promise<void>((res) => {
      child.once("close", () => {
        if (this.proc === child) this.proc = null;
        this.rejectAll(new Error(`LSP process exited: ${this.opts.command}`));
        res();
      });
    });
  }

  private handleIncoming(msg: Record<string, unknown>): void {
    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const e = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(e.timer);
      if (msg.error && typeof msg.error === "object") {
        const err = msg.error as { message?: unknown; code?: unknown };
        e.reject(new Error(`LSP error ${String(err.code ?? "")}: ${String(err.message ?? "unknown")}`));
      } else e.resolve(msg.result);
    } else if (typeof msg.method === "string") {
      this.opts.onNotification?.(msg.method, msg.params);
    }
  }

  private rejectAll(err: Error): void {
    for (const [id, e] of this.pending) { clearTimeout(e.timer); e.reject(err); this.pending.delete(id); }
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 8_000): Promise<T> {
    if (!this.running || !this.proc?.stdin) return Promise.reject(new Error(`LSP server not running: ${this.opts.command}`));
    const id = this.nextId++;
    return new Promise<T>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => { this.pending.delete(id); rejectReq(new Error(`LSP timeout (${timeoutMs}ms): ${method}`)); }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolveReq as (v: unknown) => void, reject: rejectReq, timer });
      this.proc!.stdin!.write(encodeLspMessage({ jsonrpc: "2.0", id, method, params }));
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.running && this.proc?.stdin) this.proc.stdin.write(encodeLspMessage({ jsonrpc: "2.0", method, params }));
  }

  waitForExit(timeoutMs = 2_000): Promise<void> {
    return Promise.race([this.exitPromise, new Promise<void>((r) => { const t = setTimeout(r, timeoutMs); t.unref?.(); })]);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.proc;
    this.proc = null;
    this.rejectAll(new Error("LSP client disposed"));
    if (!child) return;
    try { child.stdin?.write(encodeLspMessage({ jsonrpc: "2.0", method: "exit" })); } catch { /* ignore */ }
    try { child.stdin?.end(); } catch { /* ignore */ }
    void getProcessSupervisor().kill(child).catch(() => {});
  }
}

// ── Built-in JSON & Markdown Analyzers ────────────────────────────

function locateJsonErrorOffset(text: string): number {
  let i = 0;
  const n = text.length;
  const ws = (): void => { while (i < n && " \t\r\n".includes(text[i]!)) i += 1; };
  const str = (): boolean => {
    if (text[i] !== '"') return false;
    for (i += 1; i < n; ) {
      const c = text[i]!;
      if (c === '"') { i += 1; return true; }
      if (c === "\\") { i += 2; continue; }
      if (c.charCodeAt(0) < 0x20) return false;
      i += 1;
    }
    return false;
  };
  const val = (): boolean => {
    ws();
    if (i >= n) return false;
    const c = text[i]!;
    if (c === '"') return str();
    if (c === "{" || c === "[") {
      const isObj = c === "{", close = isObj ? "}" : "]";
      i += 1; ws();
      if (text[i] === close) { i += 1; return true; }
      while (i < n) {
        if (isObj) { ws(); if (!str()) return false; ws(); if (text[i] !== ":") return false; i += 1; }
        if (!val()) return false;
        ws();
        if (text[i] === ",") { i += 1; continue; }
        if (text[i] === close) { i += 1; return true; }
        return false;
      }
      return false;
    }
    const lit = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i));
    if (lit) { i += lit[0].length; return true; }
    return false;
  };
  val(); ws();
  return i;
}

function analyzeJsonDiagnostics(text: string): LspDiagnostic[] {
  try {
    JSON.parse(text);
    return [];
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const lcm = /line\s+(\d+)\s+column\s+(\d+)/i.exec(message);
    const pm = /position\s+(\d+)/i.exec(message);
    const lc = lcm
      ? { line: Math.max(1, Number.parseInt(lcm[1]!, 10)), column: Math.max(1, Number.parseInt(lcm[2]!, 10)) }
      : offsetToLineCol(text, pm ? Number.parseInt(pm[1]!, 10) : locateJsonErrorOffset(text));
    return [{ line: lc.line, column: lc.column, endLine: lc.line, endColumn: lc.column + 1, severity: "error", code: "JSON_PARSE_ERROR", message, source: "json" }];
  }
}

interface MdHeading { level: number; text: string; slug: string; line: number }
interface MdLink { text: string; target: string; line: number; column: number; endColumn: number }
const slugify = (s: string): string => s.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, "-").replace(/-+/g, "-");

function parseMarkdown(text: string): { headings: MdHeading[]; links: MdLink[] } {
  const headings: MdHeading[] = [], links: MdLink[] = [], lines = text.split(/\r?\n/);
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    if (/^\s*```/.test(raw)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const hm = /^(#{1,6})\s+(.+?)\s*#*$/.exec(raw);
    if (hm) headings.push({ level: hm[1]!.length, text: hm[2]!.trim(), slug: slugify(hm[2]!), line: i + 1 });
    const re = /(!?)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    for (let m = re.exec(raw); m !== null; m = re.exec(raw)) {
      links.push({ text: m[2]!, target: m[3]!, line: i + 1, column: m.index + 1, endColumn: m.index + 1 + m[0].length });
    }
  }
  return { headings, links };
}

function analyzeMarkdownDiagnostics(absPath: string, wsReal: string, text: string): LspDiagnostic[] {
  const dir = dirname(absPath), out: LspDiagnostic[] = [];
  for (const link of parseMarkdown(text).links) {
    const raw = link.target.trim();
    if (!raw || /^(?:https?:|mailto:|tel:|data:|#)/i.test(raw)) continue;
    const clean = raw.split("#")[0]?.split("?")[0] ?? "";
    if (!clean) continue;
    const resolved = resolve(dir, clean);
    if (!isWithinDir(wsReal, resolved) || !existsSync(resolved)) {
      out.push({ line: link.line, column: link.column, endLine: link.line, endColumn: link.endColumn, severity: "warn", code: "MD_BROKEN_LINK", message: `Broken local link: ${raw}`, source: "markdown" });
    }
  }
  return out;
}

function shouldOfferMarkdownHeadingCompletions(text: string, line: number, column: number): boolean {
  const lines = text.split(/\r?\n/);
  const lineTextBefore = (lines[Math.max(0, Math.floor(line) - 1)] ?? "").slice(0, Math.max(0, Math.floor(column) - 1));
  if (lineTextBefore.length === 0) return true;
  return /\[[^\]]*\]\(#[^)]*$/.test(lineTextBefore) || /(?:^|\s)#[\p{L}\p{N}_-]*$/u.test(lineTextBefore);
}

// ── Workspace-Scoped TypeScript LanguageService ───────────────────

class TsWorkspaceAnalyzer {
  private readonly tsMod: TsModule;
  private readonly wsReal: string;
  private readonly service: ts.LanguageService;
  private readonly overlays = new Map<string, { content: string; version: number; absPath: string }>();
  private readonly knownDiskFiles = new Map<string, string>();
  private readonly fileVersions = new Map<string, number>();
  private compilerOptions: ts.CompilerOptions;
  private configFiles: string[];
  private lastConfigRefreshMs = 0;

  constructor(tsMod: TsModule, wsReal: string) {
    this.tsMod = tsMod;
    this.wsReal = wsReal;
    const loaded = this.loadCompilerConfig();
    this.compilerOptions = loaded.options;
    this.configFiles = loaded.fileNames;
    this.lastConfigRefreshMs = Date.now();
    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => {
        const seen = new Set<string>(), out: string[] = [];
        const add = (f: string): void => {
          const k = normKey(f);
          if (!seen.has(k)) { seen.add(k); out.push(f); }
        };
        for (const e of this.overlays.values()) add(toPosix(e.absPath));
        for (const f of this.knownDiskFiles.values()) if (existsSync(f)) add(f);
        for (const f of this.configFiles) add(f);
        return out;
      },
      getScriptVersion: (f) => {
        const key = normKey(f);
        const ov = this.overlays.get(key);
        if (ov) return `ov:${ov.version}`;
        const bump = this.fileVersions.get(key) ?? 0;
        try {
          const st = statSync(f);
          return `fs:${st.mtimeMs}:${st.size}:${bump}`;
        } catch {
          return `missing:${bump}`;
        }
      },
      getScriptSnapshot: (f) => {
        const ov = this.overlays.get(normKey(f));
        if (ov) return this.tsMod.ScriptSnapshot.fromString(ov.content);
        try { return existsSync(f) ? this.tsMod.ScriptSnapshot.fromString(readFileSync(f, "utf8")) : undefined; } catch { return undefined; }
      },
      getCurrentDirectory: () => this.wsReal,
      getCompilationSettings: () => this.compilerOptions,
      getDefaultLibFileName: (o) => this.tsMod.getDefaultLibFilePath(o),
      fileExists: (f) => this.overlays.has(normKey(f)) || this.tsMod.sys.fileExists(f),
      readFile: (f) => this.overlays.get(normKey(f))?.content ?? this.tsMod.sys.readFile(f),
      directoryExists: this.tsMod.sys.directoryExists,
      getDirectories: this.tsMod.sys.getDirectories,
    };
    this.service = this.tsMod.createLanguageService(host, this.tsMod.createDocumentRegistry());
  }

  private isEligibleWorkspaceTsFile(absPath: string): boolean {
    if (TS_MINIFIED_RE.test(absPath)) return false;
    try {
      const st = statSync(absPath);
      return st.isFile() && st.size <= MAX_TS_SCAN_FILE_BYTES;
    } catch {
      return false;
    }
  }

  private scanWorkspaceTsFiles(): string[] {
    const out: string[] = [];
    let visitedDirs = 0;
    const walk = (absDir: string): void => {
      if (out.length >= MAX_TS_SCAN_FILES || visitedDirs >= MAX_TS_SCAN_DIRS) return;
      visitedDirs += 1;
      let entries;
      try { entries = readdirSync(absDir, { withFileTypes: true }); } catch { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (out.length >= MAX_TS_SCAN_FILES) return;
        if (entry.isSymbolicLink()) continue;
        const abs = join(absDir, entry.name);
        if (entry.isDirectory()) {
          if (!TS_SCAN_SKIP_DIRS.has(entry.name)) walk(abs);
          continue;
        }
        if (entry.isFile() && TS_EXTS.has(extname(entry.name).toLowerCase()) && this.isEligibleWorkspaceTsFile(abs)) {
          out.push(toPosix(abs));
        }
      }
    };
    walk(this.wsReal);
    return out;
  }

  private loadCompilerConfig(): { options: ts.CompilerOptions; fileNames: string[] } {
    const defaults: ts.CompilerOptions = {
      target: this.tsMod.ScriptTarget.ES2022, module: this.tsMod.ModuleKind.ESNext,
      moduleResolution: this.tsMod.ModuleResolutionKind.Bundler, jsx: this.tsMod.JsxEmit.ReactJSX,
      strict: true, allowJs: true, noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true, esModuleInterop: true,
    };
    const cfgPath = join(this.wsReal, "tsconfig.json");
    if (!existsSync(cfgPath)) return { options: defaults, fileNames: this.scanWorkspaceTsFiles() };
    try {
      const read = this.tsMod.readConfigFile(cfgPath, this.tsMod.sys.readFile);
      if (read.error || !read.config) return { options: defaults, fileNames: this.scanWorkspaceTsFiles() };
      const parsed = this.tsMod.parseJsonConfigFileContent(read.config, this.tsMod.sys, this.wsReal, undefined, cfgPath);
      const options: ts.CompilerOptions = { ...defaults, ...parsed.options, noEmit: true, skipLibCheck: true };
      if (options.moduleResolution === this.tsMod.ModuleResolutionKind.Node10) delete options.allowImportingTsExtensions;
      const eligibleParsed = parsed.fileNames.filter((f) => this.isEligibleWorkspaceTsFile(f));
      const fileNames = eligibleParsed.length > 0
        ? eligibleParsed.slice(0, MAX_TS_SCAN_FILES).map(toPosix)
        : this.scanWorkspaceTsFiles();
      return { options, fileNames };
    } catch { return { options: defaults, fileNames: this.scanWorkspaceTsFiles() }; }
  }

  private refreshConfigFiles(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastConfigRefreshMs < TS_CONFIG_REFRESH_TTL_MS) return;
    const loaded = this.loadCompilerConfig();
    this.compilerOptions = loaded.options;
    this.configFiles = loaded.fileNames;
    this.lastConfigRefreshMs = now;
  }

  private bumpFileVersion(key: string): number {
    const next = (this.fileVersions.get(key) ?? 0) + 1;
    this.fileVersions.set(key, next);
    return next;
  }

  private toWorkspaceRelPath(fileName: string): string | null {
    let target = resolve(fileName);
    try { if (existsSync(target)) target = realpathSync(target); } catch { /* keep unresolved path */ }
    return isWithinDir(this.wsReal, target) ? toPosix(relative(this.wsReal, target)) : null;
  }

  private syncFile(absPath: string, content?: string): string {
    const posixPath = toPosix(absPath), key = normKey(posixPath);
    if (content !== undefined) {
      const prev = this.overlays.get(key);
      if (!prev || prev.content !== content) {
        if (!prev && this.overlays.size >= MAX_OVERLAYS) {
          const oldest = this.overlays.keys().next().value;
          if (oldest !== undefined) {
            this.overlays.delete(oldest);
            this.bumpFileVersion(oldest);
          }
        }
        this.overlays.set(key, { content, version: this.bumpFileVersion(key), absPath: posixPath });
      }
    } else {
      if (this.overlays.delete(key)) this.bumpFileVersion(key);
      if (existsSync(absPath)) this.knownDiskFiles.set(key, posixPath);
      else this.knownDiskFiles.delete(key);
    }
    return posixPath;
  }

  private preparePosition(
    absPath: string,
    line: number,
    column: number,
    content: string | undefined,
    forceRefresh: boolean,
  ): { file: string; sf: ts.SourceFile; off: number } | null {
    this.refreshConfigFiles(forceRefresh);
    const file = this.syncFile(absPath, content);
    const sf = this.service.getProgram()?.getSourceFile(file);
    return sf ? { file, sf, off: lineColToOffset(sf.text, line, column) } : null;
  }

  private getSpanRange(sf: ts.SourceFile, span: ts.TextSpan): { line: number; column: number; endLine: number; endColumn: number } {
    const s = sf.getLineAndCharacterOfPosition(span.start);
    const e = sf.getLineAndCharacterOfPosition(span.start + span.length);
    return { line: s.line + 1, column: s.character + 1, endLine: e.line + 1, endColumn: e.character + 1 };
  }

  getOverlayContent(absPath: string): string | undefined {
    return this.overlays.get(normKey(absPath))?.content;
  }

  onDiskFileWritten(absPath: string): void {
    const posixPath = toPosix(absPath), key = normKey(posixPath);
    this.overlays.delete(key);
    this.bumpFileVersion(key);
    if (existsSync(absPath)) this.knownDiskFiles.set(key, posixPath);
    else this.knownDiskFiles.delete(key);
  }

  getDiagnostics(absPath: string, content?: string): LspDiagnostic[] {
    this.refreshConfigFiles(false);
    const file = this.syncFile(absPath, content);
    return [...this.service.getSyntacticDiagnostics(file), ...this.service.getSemanticDiagnostics(file)]
      .slice(0, MAX_DIAGNOSTICS)
      .map((d) => {
        const sf = d.file;
        const s = sf && d.start !== undefined ? sf.getLineAndCharacterOfPosition(d.start) : { line: 0, character: 0 };
        const e = sf && d.start !== undefined ? sf.getLineAndCharacterOfPosition(d.start + (d.length ?? 0)) : s;
        const severity: LspSeverity = d.category === this.tsMod.DiagnosticCategory.Error ? "error" : d.category === this.tsMod.DiagnosticCategory.Warning ? "warn" : "info";
        return {
          line: s.line + 1, column: s.character + 1, endLine: e.line + 1, endColumn: Math.max(s.character + 2, e.character + 1),
          severity, code: d.code, message: this.tsMod.flattenDiagnosticMessageText(d.messageText, "\n"), source: "typescript",
        };
      });
  }

  getHover(absPath: string, line: number, column: number, content?: string): LspHoverResult | null {
    const ctx = this.preparePosition(absPath, line, column, content, false);
    if (!ctx) return null;
    const info = this.service.getQuickInfoAtPosition(ctx.file, ctx.off);
    if (!info) return null;
    const disp = this.tsMod.displayPartsToString(info.displayParts ?? []).trim();
    const docs = this.tsMod.displayPartsToString(info.documentation ?? []).trim();
    const parts = [...(disp ? [`\`\`\`ts\n${disp}\n\`\`\``] : []), ...(docs ? [docs] : [])];
    return parts.length > 0 ? { contents: parts.join("\n\n"), range: this.getSpanRange(ctx.sf, info.textSpan) } : null;
  }

  getDefinition(absPath: string, line: number, column: number, content?: string): LspLocation[] {
    const ctx = this.preparePosition(absPath, line, column, content, true);
    if (!ctx) return [];
    const defs = this.service.getDefinitionAndBoundSpan(ctx.file, ctx.off)?.definitions ?? this.service.getDefinitionAtPosition(ctx.file, ctx.off) ?? [];
    const seen = new Set<string>(), out: LspLocation[] = [];
    for (const def of defs) {
      const rel = this.toWorkspaceRelPath(def.fileName);
      if (!rel) continue;
      const tsf = this.service.getProgram()?.getSourceFile(def.fileName);
      const lc = tsf ? tsf.getLineAndCharacterOfPosition(def.textSpan.start) : { line: 0, character: 0 };
      const key = `${rel}:${lc.line + 1}:${lc.character + 1}`;
      if (!seen.has(key)) { seen.add(key); out.push({ path: rel, line: lc.line + 1, column: lc.character + 1 }); }
    }
    return out;
  }

  getCompletions(absPath: string, line: number, column: number, content?: string): LspCompletionItem[] {
    const ctx = this.preparePosition(absPath, line, column, content, false);
    if (!ctx) return [];
    const info = this.service.getCompletionsAtPosition(ctx.file, ctx.off, { includeCompletionsForModuleExports: false, includeCompletionsWithInsertText: true });
    if (!info || info.entries.length === 0) return [];
    return [...info.entries]
      .sort((a, b) => a.sortText.localeCompare(b.sortText) || a.name.localeCompare(b.name))
      .slice(0, MAX_COMPLETIONS)
      .map((entry, idx) => {
        const det = idx < 16 ? this.service.getCompletionEntryDetails(ctx.file, ctx.off, entry.name, undefined, entry.source, undefined, entry.data) : undefined;
        const detail = det ? this.tsMod.displayPartsToString(det.displayParts).trim() || undefined : undefined;
        return { label: entry.name, kind: String(entry.kind), ...(detail ? { detail } : {}), ...(entry.insertText ? { insertText: entry.insertText } : {}) };
      });
  }

  getDocumentSymbols(absPath: string, content?: string): LspDocumentSymbol[] {
    this.refreshConfigFiles(false);
    const file = this.syncFile(absPath, content);
    const sf = this.service.getProgram()?.getSourceFile(file);
    if (!sf) return [];
    const out: LspDocumentSymbol[] = [];
    const walk = (node: ts.NavigationTree, container?: string): void => {
      if (out.length >= 200) return;
      const isRoot = node.kind === this.tsMod.ScriptElementKind.scriptElement || node.text === "<global>";
      if (!isRoot && node.text && node.spans.length > 0) {
        const r = this.getSpanRange(sf, node.spans[0]!);
        out.push({ name: node.text, kind: String(node.kind), line: r.line, column: r.column, endLine: r.endLine, ...(container ? { containerName: container } : {}) });
      }
      const nextContainer = isRoot ? container : node.text || container;
      for (const child of node.childItems ?? []) walk(child, nextContainer);
    };
    walk(this.service.getNavigationTree(file));
    return out;
  }

  getReferences(absPath: string, line: number, column: number, content?: string): LspReferenceLocation[] {
    const ctx = this.preparePosition(absPath, line, column, content, true);
    if (!ctx) return [];
    const seen = new Set<string>(), out: LspReferenceLocation[] = [];
    for (const grp of this.service.findReferences(ctx.file, ctx.off) ?? []) {
      for (const ref of grp.references) {
        if (out.length >= 120) return out;
        const rel = this.toWorkspaceRelPath(ref.fileName);
        const tsf = rel ? this.service.getProgram()?.getSourceFile(ref.fileName) : undefined;
        if (!rel || !tsf) continue;
        const r = this.getSpanRange(tsf, ref.textSpan);
        const key = `${rel}:${r.line}:${r.column}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const preview = tsf.text.split(/\r?\n/)[r.line - 1]?.trim().slice(0, 140);
        out.push({ path: rel, ...r, ...(preview ? { preview } : {}) });
      }
    }
    return out;
  }

  getRenameEdits(absPath: string, line: number, column: number, newName: string, content?: string): LspFileRenameEdit[] {
    const cleanNew = newName.trim();
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(cleanNew)) throw new Error(`非法标识符名称：${newName}`);
    const ctx = this.preparePosition(absPath, line, column, content, true);
    if (!ctx) return [];
    const info = this.service.getRenameInfo(ctx.file, ctx.off, { allowRenameOfImportPath: false });
    if (!info.canRename) throw new Error(info.localizedErrorMessage || "当前符号不可重命名");
    const byFile = new Map<string, LspTextEdit[]>();
    for (const loc of this.service.findRenameLocations(ctx.file, ctx.off, false, false) ?? []) {
      const rel = this.toWorkspaceRelPath(loc.fileName);
      const tsf = rel ? this.service.getProgram()?.getSourceFile(loc.fileName) : undefined;
      if (!rel || !tsf) continue;
      const list = byFile.get(rel) ?? [];
      list.push({ ...this.getSpanRange(tsf, loc.textSpan), newText: cleanNew });
      byFile.set(rel, list);
    }
    return [...byFile.entries()].map(([path, edits]) => ({ path, edits }));
  }

  dispose(): void {
    this.overlays.clear();
    this.knownDiskFiles.clear();
    this.fileVersions.clear();
    this.service.dispose();
  }
}

// ── WorkspaceLspManager ───────────────────────────────────────────

export class WorkspaceLspManager {
  readonly workspaceDir: string;
  private readonly wsReal: string;
  private tsAnalyzer: TsWorkspaceAnalyzer | null = null;
  private readonly externalClients = new Map<string, StdioLspClient>();
  private readonly externalInitPromises = new Map<string, Promise<StdioLspClient | null>>();
  private readonly externalDiagnostics = new Map<string, LspDiagnostic[]>();
  private readonly externalDocVersions = new Map<string, number>();

  constructor(workspaceDir: string) {
    this.workspaceDir = resolve(workspaceDir);
    this.wsReal = existsSync(this.workspaceDir) ? realpathSync(this.workspaceDir) : this.workspaceDir;
  }

  private async ensureExternalClient(ext: string): Promise<{ id: string; langId: string; client: StdioLspClient } | null> {
    const mapping = EXT_TO_EXTERNAL_LSP[ext];
    if (!mapping) return null;
    const probed = probeAvailableLspServers();
    for (const id of mapping.candidates) {
      const existing = this.externalClients.get(id);
      if (existing?.running) return { id, langId: mapping.langId, client: existing };
      const spec = EXTERNAL_LSP_CATALOG.find((s) => s.id === id);
      const status = probed.find((s) => s.id === id);
      if (!spec || !status?.available) continue;
      let initPromise = this.externalInitPromises.get(id);
      if (!initPromise) {
        initPromise = (async (): Promise<StdioLspClient | null> => {
          const client = new StdioLspClient({
            command: spec.command,
            args: spec.args,
            cwd: this.wsReal,
            onNotification: (method, params) => {
              if (method !== "textDocument/publishDiagnostics" || !params || typeof params !== "object") return;
              const p = params as { uri?: string; diagnostics?: Array<Record<string, unknown>> };
              if (typeof p.uri !== "string" || !Array.isArray(p.diagnostics)) return;
              const mapped: LspDiagnostic[] = p.diagnostics.slice(0, MAX_DIAGNOSTICS).map((d) => {
                const sevNum = typeof d.severity === "number" ? d.severity : 1;
                return {
                  ...fromLspRange(d.range as LspZeroRange | undefined),
                  severity: sevNum === 1 ? "error" : sevNum === 2 ? "warn" : "info",
                  ...(d.code !== undefined ? { code: String(d.code) } : {}),
                  message: String(d.message ?? ""),
                  source: id,
                };
              });
              this.externalDiagnostics.set(p.uri, mapped);
            },
          });
          try {
            client.start();
            await client.request("initialize", {
              processId: process.pid,
              rootUri: pathToFileURL(this.wsReal).href,
              capabilities: { textDocument: { hover: {}, definition: {}, completion: {}, publishDiagnostics: {} } },
            }, 6_000);
            client.notify("initialized", {});
            this.externalClients.set(id, client);
            return client;
          } catch {
            client.dispose();
            return null;
          } finally {
            this.externalInitPromises.delete(id);
          }
        })();
        this.externalInitPromises.set(id, initPromise);
      }
      const started = await initPromise;
      if (started?.running) return { id, langId: mapping.langId, client: started };
    }
    return null;
  }

  private syncExternalDoc(client: StdioLspClient, id: string, langId: string, absPath: string, text: string): string {
    const uri = pathToFileURL(absPath).href;
    const key = `${id}::${uri}`;
    const prevVer = this.externalDocVersions.get(key) ?? 0;
    const nextVer = prevVer + 1;
    this.externalDocVersions.set(key, nextVer);
    if (prevVer === 0) {
      client.notify("textDocument/didOpen", { textDocument: { uri, languageId: langId, version: nextVer, text } });
    } else {
      client.notify("textDocument/didChange", { textDocument: { uri, version: nextVer }, contentChanges: [{ text }] });
    }
    return uri;
  }

  private resolveExternalUriToRel(uri: string | undefined): string | null {
    if (!uri?.startsWith("file://")) return null;
    try {
      let targetAbs = fileURLToPath(uri);
      try { if (existsSync(targetAbs)) targetAbs = realpathSync(targetAbs); } catch { /* keep resolved path */ }
      return isWithinDir(this.wsReal, targetAbs) ? toPosix(relative(this.wsReal, targetAbs)) : null;
    } catch {
      return null;
    }
  }

  private async withExternalDoc<T>(
    ext: string,
    absPath: string,
    content: string | undefined,
    fallback: T,
    fn: (client: StdioLspClient, uri: string, id: string) => Promise<T> | T,
    rethrow = false,
  ): Promise<T> {
    const extClient = await this.ensureExternalClient(ext);
    if (!extClient) return fallback;
    try {
      const uri = this.syncExternalDoc(extClient.client, extClient.id, extClient.langId, absPath, this.readContent(absPath, content));
      return await fn(extClient.client, uri, extClient.id);
    } catch (err) {
      if (rethrow) throw err;
      return fallback;
    }
  }

  private resolveTarget(p: string): { absPath: string; ext: string } {
    const absPath = isAbsolute(p) ? resolve(p) : resolve(this.wsReal, p);
    if (!isWithinDir(this.wsReal, absPath)) throw new Error(`LSP path outside workspace: ${p}`);
    return { absPath, ext: extname(absPath).toLowerCase() };
  }

  private readContent(absPath: string, content?: string): string {
    return content !== undefined ? content : existsSync(absPath) ? readFileSync(absPath, "utf8") : "";
  }

  private async ensureTs(): Promise<TsWorkspaceAnalyzer | null> {
    if (this.tsAnalyzer) return this.tsAnalyzer;
    const tsMod = await loadTypeScript();
    if (!tsMod) return null;
    this.tsAnalyzer = new TsWorkspaceAnalyzer(tsMod, this.wsReal);
    return this.tsAnalyzer;
  }

  getStatus(): LspStatusReport {
    const runningIds = new Set<string>();
    for (const [id, client] of this.externalClients) if (client.running) runningIds.add(id);
    return { workspaceDir: this.workspaceDir, builtinProviders: [...BUILTIN_LSP_PROVIDERS], externalServers: probeAvailableLspServers(runningIds) };
  }

  async getDiagnostics(path: string, content?: string): Promise<{ provider: string; diagnostics: LspDiagnostic[] }> {
    const { absPath, ext } = this.resolveTarget(path);
    if (TS_EXTS.has(ext)) return { provider: "typescript", diagnostics: (await this.ensureTs())?.getDiagnostics(absPath, content) ?? [] };
    if (JSON_EXTS.has(ext)) return { provider: "json", diagnostics: analyzeJsonDiagnostics(this.readContent(absPath, content)) };
    if (MD_EXTS.has(ext)) return { provider: "markdown", diagnostics: analyzeMarkdownDiagnostics(absPath, this.wsReal, this.readContent(absPath, content)) };
    return this.withExternalDoc(ext, absPath, content, { provider: "none", diagnostics: [] }, (_client, uri, id) => ({
      provider: id,
      diagnostics: this.externalDiagnostics.get(uri) ?? [],
    }));
  }

  async getHover(path: string, line: number, column: number, content?: string): Promise<LspHoverResult | null> {
    const { absPath, ext } = this.resolveTarget(path);
    if (TS_EXTS.has(ext)) return (await this.ensureTs())?.getHover(absPath, line, column, content) ?? null;
    if (MD_EXTS.has(ext)) {
      const parsed = parseMarkdown(this.readContent(absPath, content));
      const h = parsed.headings.find((x) => x.line === Math.floor(line));
      if (h) return { contents: `Markdown Heading (H${h.level}): \`#${h.slug}\`` };
      const l = parsed.links.find((x) => x.line === Math.floor(line) && column >= x.column && column <= x.endColumn);
      if (l) return { contents: `Link target: \`${l.target}\`` };
    }
    return this.withExternalDoc<LspHoverResult | null>(ext, absPath, content, null, async (client, uri) => {
      const res = await client.request<{ contents?: unknown } | null>("textDocument/hover", {
        textDocument: { uri },
        position: toLspPosition(line, column),
      }, 4_000);
      const raw = res?.contents;
      const text = typeof raw === "string" ? raw : raw && typeof raw === "object" && "value" in raw ? String((raw as { value: unknown }).value) : "";
      return text.trim() ? { contents: text.trim() } : null;
    });
  }

  async getDefinition(path: string, line: number, column: number, content?: string): Promise<LspLocation[]> {
    const { absPath, ext } = this.resolveTarget(path);
    if (TS_EXTS.has(ext)) return (await this.ensureTs())?.getDefinition(absPath, line, column, content) ?? [];
    if (MD_EXTS.has(ext)) {
      const parsed = parseMarkdown(this.readContent(absPath, content));
      const link = parsed.links.find((l) => l.line === Math.floor(line) && column >= l.column && column <= l.endColumn);
      if (!link) return [];
      const raw = link.target.trim();
      if (raw.startsWith("#")) {
        const hit = parsed.headings.find((h) => h.slug === raw.slice(1).toLowerCase());
        return hit ? [{ path: toPosix(relative(this.wsReal, absPath)), line: hit.line, column: 1 }] : [];
      }
      if (/^(?:https?:|mailto:|tel:|data:)/i.test(raw)) return [];
      const clean = raw.split("#")[0]?.split("?")[0] ?? "";
      const resolved = clean ? resolve(dirname(absPath), clean) : "";
      if (resolved && isWithinDir(this.wsReal, resolved) && existsSync(resolved)) {
        return [{ path: toPosix(relative(this.wsReal, resolved)), line: 1, column: 1 }];
      }
    }
    return this.withExternalDoc<LspLocation[]>(ext, absPath, content, [], async (client, uri) => {
      const res = await client.request<unknown>("textDocument/definition", {
        textDocument: { uri },
        position: toLspPosition(line, column),
      }, 4_000);
      const locs: LspLocation[] = [];
      for (const item of Array.isArray(res) ? res : res ? [res] : []) {
        if (!item || typeof item !== "object") continue;
        const loc = item as { uri?: string; targetUri?: string; range?: LspZeroRange; targetRange?: LspZeroRange };
        const rel = this.resolveExternalUriToRel(loc.uri ?? loc.targetUri);
        if (!rel) continue;
        const r = fromLspRange(loc.range ?? loc.targetRange);
        locs.push({ path: rel, line: r.line, column: r.column });
      }
      return locs;
    });
  }

  async getCompletions(path: string, line: number, column: number, content?: string): Promise<LspCompletionItem[]> {
    const { absPath, ext } = this.resolveTarget(path);
    if (TS_EXTS.has(ext)) return (await this.ensureTs())?.getCompletions(absPath, line, column, content) ?? [];
    if (MD_EXTS.has(ext)) {
      const text = this.readContent(absPath, content);
      if (!shouldOfferMarkdownHeadingCompletions(text, line, column)) return [];
      return parseMarkdown(text).headings.slice(0, MAX_COMPLETIONS).map((h) => ({
        label: `#${h.slug}`, kind: "heading", detail: `${"#".repeat(h.level)} ${h.text}`, insertText: `#${h.slug}`,
      }));
    }
    return this.withExternalDoc<LspCompletionItem[]>(ext, absPath, content, [], async (client, uri) => {
      const res = await client.request<{ items?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>>("textDocument/completion", {
        textDocument: { uri },
        position: toLspPosition(line, column),
      }, 4_000);
      const items = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
      return items.slice(0, MAX_COMPLETIONS).map((it) => ({
        label: String(it.label ?? ""),
        kind: typeof it.kind === "number" ? String(it.kind) : "text",
        ...(typeof it.detail === "string" ? { detail: it.detail } : {}),
        ...(typeof it.insertText === "string" ? { insertText: it.insertText } : {}),
      })).filter((it) => it.label.length > 0);
    });
  }

  async getDocumentSymbols(path: string, content?: string): Promise<LspDocumentSymbol[]> {
    const { absPath, ext } = this.resolveTarget(path);
    if (TS_EXTS.has(ext)) return (await this.ensureTs())?.getDocumentSymbols(absPath, content) ?? [];
    if (MD_EXTS.has(ext)) {
      return parseMarkdown(this.readContent(absPath, content)).headings.map((h) => ({
        name: h.text,
        kind: `h${h.level}`,
        line: h.line,
        column: 1,
        endLine: h.line,
      }));
    }
    if (JSON_EXTS.has(ext)) {
      const out: LspDocumentSymbol[] = [];
      const lines = this.readContent(absPath, content).split(/\r?\n/);
      for (let i = 0; i < lines.length && out.length < 120; i += 1) {
        const m = /^\s{0,4}"([^"]+)"\s*:/.exec(lines[i]!);
        if (m) out.push({ name: m[1]!, kind: "property", line: i + 1, column: 1, endLine: i + 1 });
      }
      return out;
    }
    return this.withExternalDoc<LspDocumentSymbol[]>(ext, absPath, content, [], async (client, uri) => {
      const res = await client.request<unknown>("textDocument/documentSymbol", { textDocument: { uri } }, 4_000);
      const out: LspDocumentSymbol[] = [];
      const collect = (items: unknown[], container?: string): void => {
        for (const raw of items) {
          if (out.length >= 200 || !raw || typeof raw !== "object") continue;
          const item = raw as { name?: unknown; kind?: unknown; range?: LspZeroRange; location?: { range?: LspZeroRange }; children?: unknown[] };
          const name = typeof item.name === "string" ? item.name.trim() : "";
          const rawRange = item.range ?? item.location?.range;
          if (name && rawRange?.start) {
            const r = fromLspRange(rawRange);
            out.push({ name, kind: String(item.kind ?? "symbol"), line: r.line, column: r.column, endLine: r.endLine, ...(container ? { containerName: container } : {}) });
          }
          if (Array.isArray(item.children)) collect(item.children, name || container);
        }
      };
      collect(Array.isArray(res) ? res : []);
      return out;
    });
  }

  async getReferences(path: string, line: number, column: number, content?: string): Promise<LspReferenceLocation[]> {
    const { absPath, ext } = this.resolveTarget(path);
    if (TS_EXTS.has(ext)) return (await this.ensureTs())?.getReferences(absPath, line, column, content) ?? [];
    return this.withExternalDoc<LspReferenceLocation[]>(ext, absPath, content, [], async (client, uri) => {
      const res = await client.request<unknown>("textDocument/references", {
        textDocument: { uri },
        position: toLspPosition(line, column),
        context: { includeDeclaration: true },
      }, 4_000);
      const out: LspReferenceLocation[] = [];
      for (const item of Array.isArray(res) ? res : []) {
        if (out.length >= 120 || !item || typeof item !== "object") continue;
        const loc = item as { uri?: string; range?: LspZeroRange };
        const rel = this.resolveExternalUriToRel(loc.uri);
        if (rel) out.push({ path: rel, ...fromLspRange(loc.range) });
      }
      return out;
    });
  }

  async renameSymbol(
    path: string,
    line: number,
    column: number,
    newName: string,
    content?: string,
    apply = false,
  ): Promise<{ edits: LspFileRenameEdit[]; appliedFiles: string[] }> {
    const { absPath, ext } = this.resolveTarget(path);
    const edits: LspFileRenameEdit[] = TS_EXTS.has(ext)
      ? (await this.ensureTs())?.getRenameEdits(absPath, line, column, newName, content) ?? []
      : await this.withExternalDoc<LspFileRenameEdit[]>(ext, absPath, content, [], async (client, uri) => {
          const res = await client.request<{ changes?: Record<string, Array<{ range: LspZeroRange; newText: string }>> } | null>(
            "textDocument/rename",
            { textDocument: { uri }, position: toLspPosition(line, column), newName: newName.trim() },
            5_000,
          );
          const out: LspFileRenameEdit[] = [];
          for (const [docUri, docEdits] of Object.entries(res?.changes ?? {})) {
            const rel = this.resolveExternalUriToRel(docUri);
            if (!rel) continue;
            out.push({ path: rel, edits: docEdits.map((e) => ({ ...fromLspRange(e.range), newText: e.newText })) });
          }
          return out;
        }, true);

    const appliedFiles: string[] = [];
    if (apply && edits.length > 0) {
      const activeReal = existsSync(absPath) ? realpathSync(absPath) : absPath;
      const activeKey = normKey(activeReal);
      for (const fileEdit of edits) {
        const target = resolve(this.wsReal, fileEdit.path);
        if (!isWithinDir(this.wsReal, target) || !existsSync(target)) continue;
        const targetReal = realpathSync(target);
        const original =
          content !== undefined && normKey(targetReal) === activeKey
            ? content
            : this.tsAnalyzer?.getOverlayContent(targetReal) ?? readFileSync(targetReal, "utf8");
        const ranges = fileEdit.edits
          .map((e) => ({
            start: lineColToOffset(original, e.line, e.column),
            end: lineColToOffset(original, e.endLine, e.endColumn),
            newText: e.newText,
          }))
          .sort((a, b) => b.start - a.start || b.end - a.end);
        let updated = original;
        for (const r of ranges) {
          updated = updated.slice(0, r.start) + r.newText + updated.slice(r.end);
        }
        const tmp = `${targetReal}.${process.pid}.rename.tmp`;
        writeFileSync(tmp, updated, "utf8");
        try {
          renameSync(tmp, targetReal);
        } catch (err) {
          try { rmSync(tmp, { force: true }); } catch { /* ignore tmp cleanup error */ }
          throw err;
        }
        this.tsAnalyzer?.onDiskFileWritten(targetReal);
        appliedFiles.push(fileEdit.path);
      }
    }
    return { edits, appliedFiles };
  }

  dispose(): void {
    this.tsAnalyzer?.dispose();
    this.tsAnalyzer = null;
    for (const c of this.externalClients.values()) { try { c.dispose(); } catch { /* ignore */ } }
    this.externalClients.clear();
  }
}
