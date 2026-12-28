/**
 * @calcite/daemon —— 内置工作区多标签/网格终端会话管理器（真 ConPTY/PTY + 零依赖兜底双轨）。
 *
 * 特点：
 * - 真交互 PTY 模式（`interactive: true`）：基于 `@lydell/node-pty`（Windows ConPTY / macOS & Linux PTY），
 *   原生支持 `pi` / `claude` / `vim` / `python` REPL、完整 ANSI 真彩、Tab 补全、原始键盘序列、窗口 `resize` 与实时流推送；
 * - 批处理兼容模式（默认 `exec`）：保留工作流节点 `builtin:terminal-shell` 与自动化脚本的确定性退出码与 `cd` 持久化；
 * - 支持多会话网格、重命名、重启、广播群发与 256KB 环形重放缓冲（切页/重连秒恢复画面）。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getProcessSupervisor } from "@calcite/node-agent";

export type TerminalShellKind = "powershell" | "cmd" | "bash";
export type TerminalSessionMode = "pty" | "exec";

export interface TerminalOutputChunk {
  seq: number;
  stream: "input" | "stdout" | "stderr" | "system";
  text: string;
  timestamp: number;
}

export interface TerminalSessionSummary {
  id: string;
  title: string;
  shell: TerminalShellKind;
  mode: TerminalSessionMode;
  cwd: string;
  cols: number;
  rows: number;
  pid?: number;
  status: "idle" | "running" | "exited" | "closed";
  createdAt: number;
  updatedAt: number;
  lastExitCode?: number;
  runningCommand?: string;
  latestSeq: number;
  rawSeq: number;
  commandCount: number;
}

export interface TerminalStreamFrame {
  type: "replay" | "data" | "exit" | "status" | "clear";
  sessionId: string;
  seq: number;
  data?: string;
  exitCode?: number;
  status?: TerminalSessionSummary["status"];
  cwd?: string;
  timestamp: number;
}

interface PtyProcessLike {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  clear?(): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): { dispose(): void } | void;
  onExit(listener: (ev: { exitCode: number; signal?: number }) => void): { dispose(): void } | void;
}

interface NodePtyModuleLike {
  spawn(
    file: string,
    args: string[],
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string | undefined>;
      useConpty?: boolean;
      useConptyDll?: boolean;
    },
  ): PtyProcessLike;
}

interface InternalSession {
  summary: TerminalSessionSummary;
  chunks: TerminalOutputChunk[];
  nextSeq: number;
  rawBuffer: string;
  rawSeq: number;
  pty: PtyProcessLike | null;
  ptyDisposables: Array<{ dispose(): void }>;
  activeChild: ChildProcess | null;
  history: string[];
}

export interface TerminalSessionManagerOptions {
  getDefaultWorkspaceDir: () => string;
  /** 可选附加环境变量提供者（如方解石应用级本地代理网关变量，按作用域开关动态生效）。 */
  getExtraEnv?: () => Record<string, string | undefined>;
  maxChunksPerSession?: number;
  maxRawBufferChars?: number;
  maxExecOutputBytes?: number;
  maxSessions?: number;
  onPtyFrame?: (sessionId: string, frame: TerminalStreamFrame) => void;
}

const CWD_SENTINEL = "__CALCITE_TERM_CWD__=";
const MAX_DEFAULT_RAW_CHARS = 256 * 1024;
export const DEFAULT_MAX_EXEC_OUTPUT_BYTES = 4 * 1024 * 1024; // 4 MiB

let cachedNodePty: NodePtyModuleLike | null | undefined;

export function resolveNodePtyCandidates(opts?: {
  resourcesPath?: string;
  moduleUrl?: string;
  cwd?: string;
}): string[] {
  const candidates: string[] = [];
  const pushUnique = (spec: string): void => {
    if (spec && !candidates.includes(spec)) candidates.push(spec);
  };

  const resPath = opts?.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resPath === "string" && resPath.trim()) {
    pushUnique(resolve(resPath, "node_modules", "@lydell", "node-pty"));
    pushUnique(resolve(resPath, "app.asar.unpacked", "dist", "node_modules", "@lydell", "node-pty"));
  }

  let moduleDir: string | null = null;
  try {
    moduleDir = dirname(fileURLToPath(opts?.moduleUrl ?? import.meta.url));
  } catch {
    moduleDir = null;
  }

  if (moduleDir) {
    if (/app\.asar(?:[\\/]|$)/i.test(moduleDir) && !/app\.asar\.unpacked/i.test(moduleDir)) {
      const unpackedDir = moduleDir.replace(/app\.asar([\\/]|$)/i, "app.asar.unpacked$1");
      pushUnique(resolve(unpackedDir, "node_modules", "@lydell", "node-pty"));
      pushUnique(resolve(unpackedDir, "dist", "node_modules", "@lydell", "node-pty"));
    } else {
      pushUnique(resolve(moduleDir, "node_modules", "@lydell", "node-pty"));
    }
  }

  pushUnique("@lydell/node-pty");

  const cwd = opts?.cwd ?? process.cwd();
  pushUnique(resolve(cwd, "apps", "daemon", "node_modules", "@lydell", "node-pty"));
  pushUnique(resolve(cwd, "..", "daemon", "node_modules", "@lydell", "node-pty"));
  pushUnique(resolve(cwd, "apps", "desktop", "dist", "node_modules", "@lydell", "node-pty"));
  return candidates;
}

function loadNodePty(): NodePtyModuleLike | null {
  if (cachedNodePty !== undefined) return cachedNodePty;
  const req = createRequire(import.meta.url);
  const candidates = resolveNodePtyCandidates();
  for (const spec of candidates) {
    if (isAbsolute(spec) && !existsSync(spec)) continue;
    try {
      const mod = req(spec) as NodePtyModuleLike;
      if (mod && typeof mod.spawn === "function") {
        cachedNodePty = mod;
        return mod;
      }
    } catch (err) {
      console.debug("[terminal-session-manager] node-pty candidate load failed:", spec, err);
    }
  }
  cachedNodePty = null;
  return null;
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function normalizeShellKind(raw?: string): TerminalShellKind {
  if (raw === "cmd" || raw === "bash" || raw === "powershell") return raw;
  return process.platform === "win32" ? "powershell" : "bash";
}

function clampCols(cols?: number): number {
  const n = typeof cols === "number" && Number.isFinite(cols) ? Math.round(cols) : 100;
  return Math.max(20, Math.min(n, 400));
}

function clampRows(rows?: number): number {
  const n = typeof rows === "number" && Number.isFinite(rows) ? Math.round(rows) : 28;
  return Math.max(5, Math.min(n, 160));
}

function resolveInteractiveShell(shell: TerminalShellKind): { bin: string; args: string[] } {
  if (process.platform === "win32") {
    if (shell === "cmd") {
      return { bin: "cmd.exe", args: [] };
    }
    if (shell === "bash") {
      const gitBashCandidates = [
        "C:\\Program Files\\Git\\bin\\bash.exe",
        "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
      ];
      const found = gitBashCandidates.find((p) => existsSync(p));
      return { bin: found ?? "bash.exe", args: ["-l"] };
    }
    return { bin: "powershell.exe", args: ["-NoLogo"] };
  }
  if (shell === "powershell") {
    return { bin: "pwsh", args: ["-NoLogo"] };
  }
  return { bin: process.env.SHELL || "/bin/bash", args: ["-l"] };
}

function buildPtyEnv(extraEnv?: Record<string, string | undefined>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(extraEnv ?? {}),
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    FORCE_COLOR: "1",
    CALCITE_TERMINAL: "1",
    TERM_PROGRAM: process.env.TERM_PROGRAM || "calcite",
    PYTHONIOENCODING: process.env.PYTHONIOENCODING || "utf-8",
  };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function killProcessTree(child: ChildProcess): void {
  getProcessSupervisor().killSync(child, "SIGTERM");
}

export class TerminalSessionManager {
  private readonly opts: TerminalSessionManagerOptions;
  private readonly sessions = new Map<string, InternalSession>();
  private readonly maxChunks: number;
  private readonly maxRawChars: number;
  private readonly maxExecOutputBytes: number;
  private readonly maxSessions: number;
  private seqCounter = 0;

  constructor(opts: TerminalSessionManagerOptions) {
    this.opts = opts;
    this.maxChunks = Math.max(200, Math.min(opts.maxChunksPerSession ?? 2000, 10_000));
    this.maxRawChars = Math.max(32_768, Math.min(opts.maxRawBufferChars ?? MAX_DEFAULT_RAW_CHARS, 1024 * 1024));
    this.maxExecOutputBytes = Math.max(
      4096,
      Math.min(opts.maxExecOutputBytes ?? DEFAULT_MAX_EXEC_OUTPUT_BYTES, 16 * 1024 * 1024),
    );
    this.maxSessions = Math.max(2, Math.min(opts.maxSessions ?? 32, 64));
  }

  private resolveSafeCwd(requested?: string): string {
    const fallback = resolve(this.opts.getDefaultWorkspaceDir());
    if (!requested || !requested.trim()) return fallback;
    const candidate = resolve(fallback, requested.trim());
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch (err) {
      console.debug("[terminal-session-manager] resolveSafeCwd stat failed, using fallback:", err);
    }
    return fallback;
  }

  private emitPtyFrame(session: InternalSession, frame: Omit<TerminalStreamFrame, "sessionId" | "timestamp">): void {
    this.opts.onPtyFrame?.(session.summary.id, {
      ...frame,
      sessionId: session.summary.id,
      timestamp: Date.now(),
    });
  }

  private appendRaw(session: InternalSession, data: string): void {
    if (!data) return;
    session.rawSeq += 1;
    session.rawBuffer += data;
    if (session.rawBuffer.length > this.maxRawChars) {
      session.rawBuffer = session.rawBuffer.slice(session.rawBuffer.length - this.maxRawChars);
    }
    session.summary.rawSeq = session.rawSeq;
    session.summary.updatedAt = Date.now();
    this.emitPtyFrame(session, { type: "data", seq: session.rawSeq, data });
  }

  private pushChunk(session: InternalSession, stream: TerminalOutputChunk["stream"], text: string): void {
    if (!text) return;
    const chunk: TerminalOutputChunk = {
      seq: ++session.nextSeq,
      stream,
      text,
      timestamp: Date.now(),
    };
    session.chunks.push(chunk);
    while (session.chunks.length > this.maxChunks) {
      session.chunks.shift();
    }
    session.summary.latestSeq = chunk.seq;
    session.summary.updatedAt = chunk.timestamp;
  }

  private disposePty(session: InternalSession): void {
    for (const d of session.ptyDisposables) {
      try {
        d.dispose();
      } catch (err) {
        console.debug("[terminal-session-manager] dispose pty listener failed:", err);
      }
    }
    session.ptyDisposables = [];
    const p = session.pty;
    session.pty = null;
    if (p) {
      const ptyPid = p.pid;
      try {
        p.kill();
      } catch (err) {
        console.debug("[terminal-session-manager] kill pty process failed:", err);
      }
      if (ptyPid > 0) {
        getProcessSupervisor().killSync(ptyPid, "SIGTERM");
      }
    }
  }

  private spawnInteractivePty(session: InternalSession): boolean {
    const nodePty = loadNodePty();
    if (!nodePty) return false;
    this.disposePty(session);
    const { bin, args } = resolveInteractiveShell(session.summary.shell);
    try {
      const baseOpts = {
        name: "xterm-256color",
        cols: session.summary.cols,
        rows: session.summary.rows,
        cwd: session.summary.cwd,
        env: buildPtyEnv(this.opts.getExtraEnv?.()),
      };
      let proc: PtyProcessLike;
      let usingConptyDll = false;
      if (process.platform === "win32") {
        // 优先启用 @lydell/node-pty 内置新版 conpty.dll（支持透传 \x1b[?1000h / \x1b[?1006h SGR 鼠标滚轮与备用屏），
        // 若宿主环境异常无法加载打包 DLL，则自动回退系统内置 ConPTY。
        try {
          proc = nodePty.spawn(bin, args, { ...baseOpts, useConptyDll: true });
          usingConptyDll = true;
        } catch {
          proc = nodePty.spawn(bin, args, { ...baseOpts, useConptyDll: false });
        }
      } else {
        proc = nodePty.spawn(bin, args, baseOpts);
      }
      session.pty = proc;
      session.summary.mode = "pty";
      session.summary.pid = proc.pid;
      const unregisterPty =
        proc.pid > 0
          ? getProcessSupervisor().register(proc.pid, {
              kind: "terminal-pty",
              label: session.summary.id,
              cwd: session.summary.cwd,
            })
          : () => undefined;
      session.summary.status = "running";
      session.summary.lastExitCode = undefined;
      session.summary.updatedAt = Date.now();

      // conpty.dll 启动握手时会发出一次 DA1 查询（\x1b[c 或 \x1b[0c）等待终端应答；
      // 若交给前端 xterm 经异步 HTTP 回写或重放 rawBuffer 时重复应答，会把 "[?1;2c" 回显打进 PowerShell 命令行。
      // 在此处同步完成一次握手并剥离该启动查询，前端零回显、零阻塞。
      let conptyStartupDa1Handled = !usingConptyDll;
      const d1 = proc.onData((rawData: string) => {
        if (session.pty !== proc) return;
        if (proc.pid > 0 && session.summary.pid !== proc.pid) {
          session.summary.pid = proc.pid;
        }
        let data = rawData;
        if (!conptyStartupDa1Handled && /\x1b\[0?c/.test(data)) {
          conptyStartupDa1Handled = true;
          try {
            proc.write("\x1b[?1;2c");
          } catch (err) {
            console.debug("[terminal-session-manager] ConPTY DA1 handshake write skipped:", err);
          }
          data = data.replace(/\x1b\[0?c/g, "");
        }
        if (data) {
          this.appendRaw(session, data);
        }
      });
      const d2 = proc.onExit(({ exitCode }: { exitCode: number }) => {
        unregisterPty();
        if (session.pty !== proc) return;
        session.pty = null;
        session.summary.status = "exited";
        session.summary.lastExitCode = exitCode;
        session.summary.updatedAt = Date.now();
        const notice = `\r\n\x1b[90m[Process exited with code ${exitCode}]\x1b[0m\r\n`;
        this.appendRaw(session, notice);
        this.emitPtyFrame(session, {
          type: "exit",
          seq: session.rawSeq,
          exitCode,
          status: "exited",
        });
      });
      if (d1 && typeof d1.dispose === "function") session.ptyDisposables.push(d1);
      if (d2 && typeof d2.dispose === "function") session.ptyDisposables.push(d2);
      return true;
    } catch (err) {
      this.pushChunk(session, "stderr", `Failed to start PTY (${bin}): ${(err as Error).message}\n`);
      return false;
    }
  }

  create(input?: {
    title?: string;
    shell?: TerminalShellKind;
    cwd?: string;
    interactive?: boolean;
    cols?: number;
    rows?: number;
  }): TerminalSessionSummary {
    const activeCount = [...this.sessions.values()].filter((s) => s.summary.status !== "closed").length;
    if (activeCount >= this.maxSessions) {
      throw new Error(`Maximum concurrent terminal tabs reached (${activeCount}/${this.maxSessions}).`);
    }
    const id = `term_${Date.now().toString(36)}_${++this.seqCounter}`;
    const shell = normalizeShellKind(input?.shell);
    const cwd = this.resolveSafeCwd(input?.cwd);
    const cols = clampCols(input?.cols);
    const rows = clampRows(input?.rows);
    const now = Date.now();
    const title = input?.title?.trim() || `${shell.toUpperCase()} #${this.seqCounter}`;

    const session: InternalSession = {
      summary: {
        id,
        title,
        shell,
        mode: "exec",
        cwd,
        cols,
        rows,
        status: "idle",
        createdAt: now,
        updatedAt: now,
        latestSeq: 0,
        rawSeq: 0,
        commandCount: 0,
      },
      chunks: [],
      nextSeq: 0,
      rawBuffer: "",
      rawSeq: 0,
      pty: null,
      ptyDisposables: [],
      activeChild: null,
      history: [],
    };
    this.sessions.set(id, session);

    if (input?.interactive === true) {
      const ok = this.spawnInteractivePty(session);
      if (!ok) {
        this.pushChunk(session, "system", `Calcite Workspace Terminal (${shell} · fallback mode) · ${cwd}\n`);
      }
    } else {
      this.pushChunk(session, "system", `Calcite Workspace Terminal (${shell}) · ${cwd}\n`);
    }
    return { ...session.summary };
  }

  private snapshotSummary(session: InternalSession): TerminalSessionSummary {
    if (session.pty && session.pty.pid > 0) {
      session.summary.pid = session.pty.pid;
    }
    return { ...session.summary };
  }

  list(): TerminalSessionSummary[] {
    return [...this.sessions.values()]
      .filter((s) => s.summary.status !== "closed")
      .map((s) => this.snapshotSummary(s));
  }

  getReplay(sessionId: string): { session: TerminalSessionSummary; rawBuffer: string; rawSeq: number } | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.summary.status === "closed") return null;
    return {
      session: this.snapshotSummary(session),
      rawBuffer: session.rawBuffer,
      rawSeq: session.rawSeq,
    };
  }

  read(sessionId: string, afterSeq = 0): {
    session: TerminalSessionSummary;
    chunks: TerminalOutputChunk[];
    history: string[];
    rawBuffer: string;
    rawSeq: number;
  } {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Terminal session "${sessionId}" not found.`);
    const chunks = afterSeq > 0 ? session.chunks.filter((c) => c.seq > afterSeq) : [...session.chunks];
    return {
      session: this.snapshotSummary(session),
      chunks,
      history: session.history.slice(-50),
      rawBuffer: session.rawBuffer,
      rawSeq: session.rawSeq,
    };
  }

  write(sessionId: string, data: string): { ok: boolean } {
    const session = this.sessions.get(sessionId);
    if (!session || session.summary.status === "closed") {
      throw new Error(`Terminal session "${sessionId}" not found.`);
    }
    if (!session.pty) {
      // 若会话已退出，用户再次输入时可先提示或忽略；调用方可通过 restart 拉起。
      return { ok: false };
    }
    session.pty.write(data);
    session.summary.updatedAt = Date.now();
    return { ok: true };
  }

  broadcast(sessionIds: readonly string[], data: string): { ok: boolean; delivered: number } {
    let delivered = 0;
    for (const id of sessionIds) {
      const session = this.sessions.get(id);
      if (!session || session.summary.status === "closed") continue;
      if (session.pty) {
        session.pty.write(data);
        session.summary.updatedAt = Date.now();
        delivered += 1;
      }
    }
    return { ok: true, delivered };
  }

  resize(sessionId: string, cols: number, rows: number): { ok: boolean; cols: number; rows: number } {
    const session = this.sessions.get(sessionId);
    if (!session || session.summary.status === "closed") {
      throw new Error(`Terminal session "${sessionId}" not found.`);
    }
    const nextCols = clampCols(cols);
    const nextRows = clampRows(rows);
    session.summary.cols = nextCols;
    session.summary.rows = nextRows;
    if (session.pty) {
      try {
        session.pty.resize(nextCols, nextRows);
      } catch (err) {
        console.debug("[terminal-session-manager] pty resize skipped during exit:", err);
      }
    }
    return { ok: true, cols: nextCols, rows: nextRows };
  }

  rename(sessionId: string, title: string): TerminalSessionSummary {
    const session = this.sessions.get(sessionId);
    if (!session || session.summary.status === "closed") {
      throw new Error(`Terminal session "${sessionId}" not found.`);
    }
    const clean = title.trim().slice(0, 64);
    if (clean) {
      session.summary.title = clean;
      session.summary.updatedAt = Date.now();
    }
    return { ...session.summary };
  }

  restart(sessionId: string, opts?: { shell?: TerminalShellKind; cwd?: string }): TerminalSessionSummary {
    const session = this.sessions.get(sessionId);
    if (!session || session.summary.status === "closed") {
      throw new Error(`Terminal session "${sessionId}" not found.`);
    }
    if (opts?.shell) session.summary.shell = normalizeShellKind(opts.shell);
    // 重启终端时默认刷新到当前活跃工作区，避免切换项目后重启仍停留在旧目录或临时目录。
    session.summary.cwd = this.resolveSafeCwd(opts?.cwd);
    session.rawBuffer = "";
    session.rawSeq += 1;
    this.emitPtyFrame(session, { type: "clear", seq: session.rawSeq });
    const ok = this.spawnInteractivePty(session);
    if (!ok) {
      session.summary.mode = "exec";
      session.summary.status = "idle";
    }
    this.emitPtyFrame(session, {
      type: "status",
      seq: session.rawSeq,
      status: session.summary.status,
      cwd: session.summary.cwd,
    });
    return { ...session.summary };
  }

  clear(sessionId: string): { ok: boolean } {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Terminal session "${sessionId}" not found.`);
    session.chunks.length = 0;
    session.rawBuffer = "";
    session.rawSeq += 1;
    try {
      session.pty?.clear?.();
    } catch (err) {
      console.debug("[terminal-session-manager] pty clear skipped on exited process:", err);
    }
    this.emitPtyFrame(session, { type: "clear", seq: session.rawSeq });
    if (session.summary.mode !== "pty") {
      this.pushChunk(session, "system", `Cleared · ${session.summary.cwd}\n`);
    }
    return { ok: true };
  }

  interrupt(sessionId: string): { ok: boolean; interrupted: boolean } {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Terminal session "${sessionId}" not found.`);
    if (session.pty) {
      session.pty.write("\x03");
      return { ok: true, interrupted: true };
    }
    if (session.activeChild && session.activeChild.exitCode === null) {
      killProcessTree(session.activeChild);
      this.pushChunk(session, "system", "\n^C [Interrupted by operator]\n");
      return { ok: true, interrupted: true };
    }
    return { ok: true, interrupted: false };
  }

  close(sessionId: string): { ok: boolean } {
    const session = this.sessions.get(sessionId);
    if (!session) return { ok: false };
    this.disposePty(session);
    if (session.activeChild) {
      killProcessTree(session.activeChild);
      session.activeChild = null;
    }
    session.summary.status = "closed";
    session.summary.updatedAt = Date.now();
    this.sessions.delete(sessionId);
    return { ok: true };
  }

  disposeAll(): void {
    for (const id of [...this.sessions.keys()]) {
      this.close(id);
    }
  }

  /**
   * 在指定终端标签执行一条命令：
   * - 非 PTY 会话：保留单次命令执行 + 自动持久化 `cd` + 确定性退出码（供工作流节点与测试使用）；
   * - PTY 会话：直接将命令与回车写入交互式 Shell。
   */
  async exec(input: {
    sessionId: string;
    command: string;
    timeoutMs?: number;
  }): Promise<{
    ok: boolean;
    exitCode: number;
    cwd: string;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    session: TerminalSessionSummary;
  }> {
    const session = this.sessions.get(input.sessionId);
    if (!session || session.summary.status === "closed") {
      throw new Error(`Terminal session "${input.sessionId}" not found.`);
    }
    const rawCmd = (input.command ?? "").trim();
    if (!rawCmd) {
      return {
        ok: true,
        exitCode: 0,
        cwd: session.summary.cwd,
        stdout: "",
        stderr: "",
        timedOut: false,
        session: { ...session.summary },
      };
    }

    if (session.pty) {
      session.history.push(rawCmd);
      if (session.history.length > 100) session.history.shift();
      session.summary.commandCount += 1;
      session.summary.updatedAt = Date.now();
      session.pty.write(`${rawCmd}\r`);
      return {
        ok: true,
        exitCode: 0,
        cwd: session.summary.cwd,
        stdout: "",
        stderr: "",
        timedOut: false,
        session: { ...session.summary },
      };
    }

    if (session.summary.status === "running") {
      throw new Error(`Terminal session "${input.sessionId}" is currently running another command. Interrupt it first.`);
    }

    session.history.push(rawCmd);
    if (session.history.length > 100) session.history.shift();
    session.summary.commandCount += 1;
    session.summary.status = "running";
    session.summary.runningCommand = rawCmd;
    session.summary.updatedAt = Date.now();
    this.pushChunk(session, "input", `${session.summary.cwd}> ${rawCmd}\n`);

    const timeoutMs = Math.max(1000, Math.min(input.timeoutMs ?? 60_000, 300_000));
    const { bin, args } = this.buildShellInvocation(session.summary.shell, rawCmd);

    return new Promise((resolveExec) => {
      const child = spawn(bin, args, {
        cwd: session.summary.cwd,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          ...(this.opts.getExtraEnv?.() ?? {}),
          FORCE_COLOR: "0",
        },
      });
      const unregisterExec = getProcessSupervisor().register(child, {
        kind: "terminal-exec",
        label: session.summary.id,
        cwd: session.summary.cwd,
      });
      session.activeChild = child;

      let stdoutAll = "";
      let stdoutBytes = 0;
      let stdoutTruncated = false;
      let stderrAll = "";
      let stderrBytes = 0;
      let stderrTruncated = false;
      let timedOut = false;
      const outputLimit = this.maxExecOutputBytes;

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeoutMs);
      timer.unref?.();

      const appendBounded = (
        stream: "stdout" | "stderr",
        text: string,
      ): void => {
        if (!text) return;
        const isStdout = stream === "stdout";
        if (isStdout ? stdoutTruncated : stderrTruncated) return;
        const used = isStdout ? stdoutBytes : stderrBytes;
        const chunkBytes = Buffer.byteLength(text, "utf8");
        if (used + chunkBytes <= outputLimit) {
          if (isStdout) {
            stdoutAll += text;
            stdoutBytes += chunkBytes;
          } else {
            stderrAll += text;
            stderrBytes += chunkBytes;
          }
          this.pushChunk(session, stream, text);
          return;
        }
        const remaining = Math.max(0, outputLimit - used);
        const prefix = sliceUtf8Prefix(text, remaining);
        const notice = `\n[output truncated: exceeded ${outputLimit} bytes]\n`;
        const combined = `${prefix}${notice}`;
        if (isStdout) {
          stdoutAll += combined;
          stdoutBytes = outputLimit;
          stdoutTruncated = true;
        } else {
          stderrAll += combined;
          stderrBytes = outputLimit;
          stderrTruncated = true;
        }
        this.pushChunk(session, stream, combined);
      };

      const processStdoutText = (raw: string): void => {
        const lines = raw.split(/\r?\n/);
        const kept: string[] = [];
        for (const line of lines) {
          if (line.startsWith(CWD_SENTINEL)) {
            const nextDir = line.slice(CWD_SENTINEL.length).trim();
            if (nextDir && existsSync(nextDir)) {
              session.summary.cwd = nextDir;
            }
            continue;
          }
          kept.push(line);
        }
        const cleaned = kept.join("\n");
        if (cleaned) {
          appendBounded("stdout", cleaned);
        }
      };

      child.stdout?.on("data", (buf: Buffer) => {
        processStdoutText(buf.toString("utf8"));
      });
      child.stderr?.on("data", (buf: Buffer) => {
        appendBounded("stderr", buf.toString("utf8"));
      });

      const finish = (code: number | null): void => {
        clearTimeout(timer);
        unregisterExec();
        if (session.activeChild === child) {
          session.activeChild = null;
        }
        const exitCode = timedOut ? 124 : (code ?? 0);
        session.summary.status = "idle";
        session.summary.runningCommand = undefined;
        session.summary.lastExitCode = exitCode;
        session.summary.updatedAt = Date.now();
        if (timedOut) {
          this.pushChunk(session, "system", `\n[Command timed out after ${timeoutMs}ms]\n`);
        }
        resolveExec({
          ok: exitCode === 0 && !timedOut,
          exitCode,
          cwd: session.summary.cwd,
          stdout: stdoutAll,
          stderr: stderrAll,
          timedOut,
          session: { ...session.summary },
        });
      };

      child.on("error", (err) => {
        appendBounded("stderr", `${err.message}\n`);
        finish(1);
      });
      child.on("close", (code) => {
        finish(code);
      });
    });
  }

  private buildShellInvocation(shell: TerminalShellKind, command: string): { bin: string; args: string[] } {
    if (shell === "powershell") {
      const script = [
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
        "$__calciteCode = 0",
        "try {",
        command,
        "  if ($null -ne $LASTEXITCODE) { $__calciteCode = [int]$LASTEXITCODE }",
        "} catch {",
        "  [Console]::Error.WriteLine($_.Exception.Message)",
        "  $__calciteCode = 1",
        "}",
        `Write-Output ("${CWD_SENTINEL}" + (Get-Location).Path)`,
        "exit $__calciteCode",
      ].join("\n");
      return {
        bin: "powershell.exe",
        args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      };
    }
    if (shell === "cmd") {
      const wrapped = `chcp 65001>nul & (${command}) & set __ec=%errorlevel% & echo ${CWD_SENTINEL}%cd% & exit /b %__ec%`;
      return { bin: "cmd.exe", args: ["/d", "/s", "/c", wrapped] };
    }
    const wrapped = `${command}; __ec=$?; printf '\\n${CWD_SENTINEL}%s\\n' "$PWD"; exit $__ec`;
    return { bin: "bash", args: ["-lc", wrapped] };
  }
}
