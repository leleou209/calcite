/**
 * 隔离 Daemon 沙箱引擎（Stage 0B / D-29 · Cycle 1 T03 强化版）。
 *
 * 硬约束：
 * - 每次启动在 `os.tmpdir()` 下创建全新 `--workspace` 与 `--agent-dir`，
 *   绝对禁止读取、修改或触碰宿主机 `~/.calcite/agent/*`；
 * - 剥离宿主机全部代理与第三方 LLM 密钥/BaseURL 环境变量，杜绝宿主机凭据/代理渗漏；
 * - 实时收集子进程 `stderr` 行，提供 `getStderr()` 并在 `stop()` 清理完毕后断言零
 *   `UnhandledPromiseRejection` / `uncaughtException`；
 * - `stop()` 清理整个进程树并递归删除临时目录，杜绝 `%TEMP%` 膨胀与残留进程。
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_UI_DIST_DIR, REPO_ROOT } from "../playwright.config.ts";

/** 严禁从宿主机透传给隔离 Daemon 的代理与模型凭据环境变量（除非调用方通过 `opts.env` 显式注入）。 */
export const STRIPPED_HOST_ENV_KEYS: readonly string[] = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENCODE_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENAI_BASE_URL",
  "ANTHROPIC_BASE_URL",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CALCITE_VAULT_DIR",
  "CALCITE_GLOBAL_KNOWLEDGE_DIR",
  "PI_AGENT_DIR",
];

/** 模式化剥离规则：拦截宿主机任意第三方密钥/BaseURL/令牌/Ollama/OpenCode/隔离目录环境变量。 */
export const STRIPPED_HOST_ENV_PATTERNS: readonly RegExp[] = [
  /^(?:HTTP|HTTPS|ALL|NO)_PROXY$/i,
  /_(API_KEY|BASE_URL|AUTH_TOKEN|OAUTH_TOKEN|SECRET_KEY)$/i,
  /^OLLAMA_/i,
  /^OPENCODE_/i,
  /^GOOGLE_APPLICATION_CREDENTIALS$/i,
  /^CALCITE_VAULT_DIR$/i,
  /^CALCITE_GLOBAL_KNOWLEDGE_DIR$/i,
  /^PI_AGENT_DIR$/i,
];

export function shouldStripHostEnvKey(key: string): boolean {
  return STRIPPED_HOST_ENV_KEYS.includes(key) || STRIPPED_HOST_ENV_PATTERNS.some((re) => re.test(key));
}

const FATAL_STDERR_PATTERNS: readonly RegExp[] = [
  /\bUnhandledPromiseRejection\b/i,
  /\bERR_UNHANDLED_REJECTION\b/,
  /\bUnhandled\s+promise\s+rejection\b/i,
  /\buncaughtException\b/i,
  /\bUncaught\s+Exception\b/i,
];

export interface DaemonStartupInfo {
  url: string;
  uiUrl?: string;
  port: number;
  token: string;
  lockFile?: string;
  agentDir?: string;
  bootstrapNonce?: string;
}

export interface IsolatedDaemonOptions {
  /** 覆盖仓库根目录（默认自动定位）。 */
  repoRoot?: string;
  /** 覆盖工作台静态产物目录（默认 `apps/workbench/dist`）。 */
  uiDistDir?: string;
  /** 设为 true 时传 `--no-ui`。 */
  noUi?: boolean;
  /** 自定义已创建的 workspace 目录（此时 stop 默认仍删除，除非 preserveDirs=true）。 */
  workspaceDir?: string;
  /** 自定义已创建的 agentDir（必须位于临时隔离目录）。 */
  agentDir?: string;
  /** 监听端口，默认 0（随机空闲端口）。 */
  port?: number;
  /** 额外环境变量（如指向本地故障桩）。 */
  env?: Record<string, string | undefined>;
  /** 启动健康检查超时时间，默认 20_000ms。 */
  startupTimeoutMs?: number;
  /** 仅用于调试排障：保留临时目录。 */
  preserveDirs?: boolean;
  /** 自定义临时目录前缀。 */
  tempPrefix?: string;
  /** 若设为 true，stop() 时不因 stderr 致命异常抛错（仅限明确测试崩溃的场景）。 */
  allowStderrFatal?: boolean;
}

export interface IsolatedDaemonHandle {
  readonly baseUrl: string;
  readonly uiUrl: string;
  readonly port: number;
  readonly token: string;
  readonly bootstrapNonce: string | undefined;
  readonly workspaceDir: string;
  readonly agentDir: string;
  readonly pid: number;
  readonly startupLogs: string;
  readonly stderrLines: readonly string[];
  getStderr(): string;
  assertNoFatalStderr(): void;
  rpc<T = unknown>(method: string, params?: unknown): Promise<T>;
  health(): Promise<{ ok: boolean; pid?: number; version?: string; buildStamp?: Record<string, unknown> }>;
  stop(): Promise<void>;
}

export function findCalciteRepoRoot(): string {
  return REPO_ROOT;
}

function assertNotHostCalciteAgentDir(dir: string): void {
  const normalized = resolve(dir).toLowerCase().replace(/\\/g, "/");
  const home = (process.env.HOME ?? process.env.USERPROFILE ?? "").toLowerCase().replace(/\\/g, "/");
  if (home && normalized.startsWith(`${home}/.calcite/agent`)) {
    throw new Error(`安全拒绝：测试床严禁触碰宿主机真实配置目录 ${dir}`);
  }
}

function killProcessTree(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      /* 进程可能已退出 */
    }
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* 进程可能已退出 */
    }
  }
}

async function removeDirWithRetry(dir: string, attempts = 8): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    try {
      if (!existsSync(dir)) return;
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (i === attempts - 1) {
        process.stderr.write(
          `[testbed] 警告：临时目录清理失败 ${dir}：${err instanceof Error ? err.message : String(err)}\n`,
        );
        return;
      }
      await new Promise((r) => setTimeout(r, 150 * (i + 1)));
    }
  }
}

function extractStartupJson(text: string): DaemonStartupInfo | undefined {
  const trimmed = text.trim();
  const start = trimmed.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        const candidate = trimmed.slice(start, i + 1);
        try {
          const parsed = JSON.parse(candidate) as Partial<DaemonStartupInfo>;
          if (typeof parsed.url === "string" && typeof parsed.port === "number" && typeof parsed.token === "string") {
            return parsed as DaemonStartupInfo;
          }
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

async function waitForHealth(
  baseUrl: string,
  timeoutMs: number,
  child: ChildProcess,
): Promise<{ ok: boolean; pid?: number; version?: string; buildStamp?: Record<string, unknown> }> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Daemon 提前退出（exitCode=${child.exitCode}）`);
    }
    try {
      const res = await fetch(`${baseUrl}/health`, { method: "GET" });
      if (res.ok) {
        const body = (await res.json()) as {
          ok: boolean;
          pid?: number;
          version?: string;
          buildStamp?: Record<string, unknown>;
        };
        if (body.ok) return body;
      }
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Daemon /health 等待超时（${timeoutMs}ms）：${String(lastErr ?? "unknown")}`);
}

export async function startIsolatedDaemon(opts: IsolatedDaemonOptions = {}): Promise<IsolatedDaemonHandle> {
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const uiDistDir = opts.uiDistDir ?? DEFAULT_UI_DIST_DIR;
  const prefix = opts.tempPrefix ?? "calcite-tb-";
  const ownsWorkspace = opts.workspaceDir === undefined;
  const ownsAgentDir = opts.agentDir === undefined;

  const workspaceDir = opts.workspaceDir ?? mkdtempSync(join(tmpdir(), `${prefix}ws-`));
  const agentDir = opts.agentDir ?? mkdtempSync(join(tmpdir(), `${prefix}agent-`));
  assertNotHostCalciteAgentDir(agentDir);
  assertNotHostCalciteAgentDir(workspaceDir);

  const cliPath = join(repoRoot, "apps/daemon/src/cli.ts");
  if (!existsSync(cliPath)) {
    if (!opts.preserveDirs) {
      if (ownsWorkspace) await removeDirWithRetry(workspaceDir);
      if (ownsAgentDir) await removeDirWithRetry(agentDir);
    }
    throw new Error(`未找到 Daemon CLI 入口：${cliPath}`);
  }

  const args = [
    cliPath,
    "up",
    "--workspace",
    workspaceDir,
    "--agent-dir",
    agentDir,
    "--port",
    String(opts.port ?? 0),
    "--host",
    "127.0.0.1",
    "--ephemeral-token",
  ];
  if (opts.noUi) {
    args.push("--no-ui");
  } else {
    args.push("--ui-dist", uiDistDir);
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
  };
  // 先彻底清理宿主机可能污染测试床的代理/凭据/BaseURL/隔离目录环境变量，再叠加隔离 agentDir 与调用方显式注入。
  for (const key of Object.keys(childEnv)) {
    if (shouldStripHostEnvKey(key)) {
      delete childEnv[key];
    }
  }
  childEnv.CALCITE_AGENT_DIR = agentDir;
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete childEnv[k];
      else childEnv[k] = v;
    }
  }

  const child = spawn(process.execPath, args, {
    cwd: repoRoot,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });

  let stdout = "";
  let stderr = "";
  let stderrRemainder = "";
  const stderrLines: string[] = [];
  let startupInfo: DaemonStartupInfo | undefined;
  let resolveInfo: ((info: DaemonStartupInfo) => void) | undefined;
  let rejectInfo: ((err: Error) => void) | undefined;
  const infoPromise = new Promise<DaemonStartupInfo>((res, rej) => {
    resolveInfo = res;
    rejectInfo = rej;
  });

  const startupTimeoutMs = opts.startupTimeoutMs ?? 20_000;
  const timer = setTimeout(() => {
    rejectInfo?.(new Error(`Daemon 启动超时（${startupTimeoutMs}ms）\nstdout:\n${stdout}\nstderr:\n${stderr}`));
  }, startupTimeoutMs);

  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
    if (!startupInfo) {
      const parsed = extractStartupJson(stdout);
      if (parsed) {
        startupInfo = parsed;
        clearTimeout(timer);
        resolveInfo?.(parsed);
      }
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    stderr += text;
    stderrRemainder += text;
    const parts = stderrRemainder.split(/\r?\n/);
    stderrRemainder = parts.pop() ?? "";
    for (const line of parts) {
      stderrLines.push(line);
    }
  });
  child.once("error", (err) => {
    clearTimeout(timer);
    rejectInfo?.(err);
  });
  child.once("exit", (code, signal) => {
    if (stderrRemainder.length > 0) {
      stderrLines.push(stderrRemainder);
      stderrRemainder = "";
    }
    if (!startupInfo) {
      clearTimeout(timer);
      rejectInfo?.(
        new Error(`Daemon 在输出启动信息前退出（code=${code}, signal=${signal}）\nstdout:\n${stdout}\nstderr:\n${stderr}`),
      );
    }
  });

  const assertNoFatalStderr = (): void => {
    const full = stderr;
    const matched = FATAL_STDERR_PATTERNS.filter((re) => re.test(full));
    if (matched.length > 0) {
      const relevant = stderrLines
        .filter((line) => FATAL_STDERR_PATTERNS.some((re) => re.test(line)))
        .slice(0, 10)
        .join("\n");
      throw new Error(
        `Daemon stderr 检测到致命未捕获异常（${matched.map((r) => r.source).join(", ")}）：\n${relevant || full.slice(0, 800)}`,
      );
    }
  };

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    try {
      killProcessTree(child.pid);
      if (child.exitCode === null) {
        await new Promise<void>((res) => {
          const done = (): void => res();
          child.once("exit", done);
          setTimeout(done, 3_000).unref?.();
        });
      }
      if (stderrRemainder.length > 0) {
        stderrLines.push(stderrRemainder);
        stderrRemainder = "";
      }
    } finally {
      if (!opts.preserveDirs) {
        if (ownsWorkspace) await removeDirWithRetry(workspaceDir);
        if (ownsAgentDir) await removeDirWithRetry(agentDir);
      }
    }
    if (!opts.allowStderrFatal) {
      assertNoFatalStderr();
    }
  };

  let info: DaemonStartupInfo;
  try {
    info = await infoPromise;
    await waitForHealth(info.url, startupTimeoutMs, child);
  } catch (err) {
    await stop().catch(() => {});
    throw err;
  }

  let rpcCounter = 1;
  const baseUrl = info.url.replace(/\/+$/, "");
  const uiUrl = info.uiUrl ?? (info.bootstrapNonce ? `${baseUrl}/?bootstrap=${info.bootstrapNonce}` : baseUrl);

  const rpc = async <T = unknown>(method: string, params: unknown = {}): Promise<T> => {
    const id = rpcCounter++;
    const res = await fetch(`${baseUrl}/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${info.token}`,
      },
      body: JSON.stringify({ id, method, params }),
    });
    const text = await res.text();
    let json: { result?: T; error?: { code?: number; message?: string; data?: unknown } };
    try {
      json = JSON.parse(text) as typeof json;
    } catch {
      throw new Error(`RPC ${method} 返回非 JSON（HTTP ${res.status}）：${text.slice(0, 300)}`);
    }
    if (!res.ok || json.error) {
      const msg = json.error?.message ?? `HTTP ${res.status}`;
      const err = new Error(`RPC ${method} 失败（${msg}）`) as Error & {
        httpStatus?: number;
        rpcError?: unknown;
      };
      err.httpStatus = res.status;
      err.rpcError = json.error;
      throw err;
    }
    return json.result as T;
  };

  const health = async (): Promise<{
    ok: boolean;
    pid?: number;
    version?: string;
    buildStamp?: Record<string, unknown>;
  }> => {
    const res = await fetch(`${baseUrl}/health`);
    return (await res.json()) as { ok: boolean; pid?: number; version?: string; buildStamp?: Record<string, unknown> };
  };

  return {
    baseUrl,
    uiUrl,
    port: info.port,
    token: info.token,
    bootstrapNonce: info.bootstrapNonce,
    workspaceDir,
    agentDir,
    pid: child.pid ?? 0,
    get startupLogs() {
      return `stdout:\n${stdout}\nstderr:\n${stderr}`;
    },
    get stderrLines() {
      return [...stderrLines];
    },
    getStderr() {
      return stderr;
    },
    assertNoFatalStderr,
    rpc,
    health,
    stop,
  };
}
