/**
 * @calcite/node-agent —— Wave 29 `WorkTerminalExecutor`（有序命令编排 + 常驻进程看护 + 五态信号）。
 *
 * 严格遵守工程红线：
 * - cwd 必须受 `resolveWithin` 限制在工作区内，拒绝越界路径；
 * - 强杀进程树：Windows 走 `taskkill /pid <pid> /T /F`，POSIX 走 `process.kill(-pid, "SIGKILL")`；
 * - `http_ok` 就绪探针仅允许本机 `127.0.0.1 / localhost / ::1`（防 SSRF）；
 * - `stopService()` 与 `dispose()` 幂等清零后台子进程与看门狗定时器，不留孤儿进程。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import {
  resolveWithin,
  type CompiledNodePlan,
  type NodeExecutorV2,
  type NodeHooksV2,
  type NodeRequestV2,
  type NodeResultV2,
  type WorkTerminalCommandStep,
  type WorkTerminalNodeConfig,
  type WorkTerminalReadinessProbe,
} from "@calcite/contract";
import { getActiveSubprocessProxyEnv } from "./network-proxy.ts";
import { getProcessSupervisor, killProcessTree } from "./process-supervisor.ts";

export { killProcessTree };

const MAX_LOG_CHARS = 64 * 1024;
const DEFAULT_SYNC_STEP_TIMEOUT_MS = 120_000;
const DEFAULT_READY_TIMEOUT_MS = 60_000;
const DEFAULT_STABLE_MS = 400;

function trimLog(prev: string, chunk: string): string {
  const next = prev + chunk;
  return next.length > MAX_LOG_CHARS ? next.slice(next.length - MAX_LOG_CHARS) : next;
}

function buildMinimalEnv(
  baseEnv: NodeJS.ProcessEnv,
  allowList?: readonly string[],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const baselineKeys =
    process.platform === "win32"
      ? [
          "PATH",
          "Path",
          "PATHEXT",
          "SYSTEMROOT",
          "SystemRoot",
          "COMSPEC",
          "ComSpec",
          "TEMP",
          "TMP",
          "USERPROFILE",
          "APPDATA",
          "LOCALAPPDATA",
          "HOMEDRIVE",
          "HOMEPATH",
          "OS",
          "NUMBER_OF_PROCESSORS",
          "PROCESSOR_ARCHITECTURE",
        ]
      : ["PATH", "HOME", "USER", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TERM"];
  for (const key of baselineKeys) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key];
  }
  for (const key of allowList ?? []) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key];
  }
  const proxyEnv = getActiveSubprocessProxyEnv("terminal");
  for (const [k, v] of Object.entries(proxyEnv)) {
    if (v !== undefined) env[k] = v;
  }
  return env;
}

function spawnShellCommand(
  command: string,
  shell: WorkTerminalNodeConfig["shell"],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcess {
  if (process.platform === "win32") {
    if (shell === "cmd") {
      return spawn("cmd.exe", ["/d", "/s", "/c", command], {
        cwd,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
    if (shell === "bash") {
      return spawn("bash", ["-lc", command], {
        cwd,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
    const psCommand = `${command}; if ($LASTEXITCODE -ne $null -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`;
    return spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psCommand], {
      cwd,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  const bin = shell === "bash" ? "bash" : "/bin/sh";
  const args = shell === "bash" ? ["-lc", command] : ["-c", command];
  return spawn(bin, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function isLocalhostProbeUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

function checkTcpPortOpen(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((done) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      done(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

async function checkHttpOk(url: string, timeoutMs = 800): Promise<boolean> {
  if (!isLocalhostProbeUrl(url)) return false;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: "GET", signal: ac.signal, redirect: "manual" });
    return res.status >= 200 && res.status < 400;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function extractUrlAndPort(text: string, probe?: WorkTerminalReadinessProbe): {
  port?: number;
  url?: string;
} {
  let port = probe?.port;
  let url = probe?.url;
  const urlMatch = text.match(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)[^\s"'`]*/i);
  if (urlMatch) {
    url = url ?? urlMatch[0];
    const parsedPort = Number(urlMatch[1]);
    if (!port && Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
      port = parsedPort;
    }
  }
  if (!port) {
    const portMatch = text.match(/(?:port|listening on|127\.0\.0\.1:|localhost:)\s*:?\s*(\d{2,5})/i);
    if (portMatch) {
      const parsedPort = Number(portMatch[1]);
      if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
        port = parsedPort;
      }
    }
  }
  if (!url && port) {
    url = `http://127.0.0.1:${port}`;
  }
  return {
    ...(port !== undefined ? { port } : {}),
    ...(url !== undefined ? { url } : {}),
  };
}

export interface WorkTerminalExecutorOptions {
  baseEnv?: NodeJS.ProcessEnv;
}

export class WorkTerminalExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly plan: CompiledNodePlan;
  private readonly baseEnv: NodeJS.ProcessEnv;

  private activeChild: ChildProcess | null = null;
  private activePid: number | undefined;
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  private abortCleanup: (() => void) | null = null;
  private stopInFlight: Promise<void> | null = null;
  private stopping = false;

  constructor(plan: CompiledNodePlan, opts: WorkTerminalExecutorOptions = {}) {
    this.plan = plan;
    this.nodeUid = plan.uid;
    this.baseEnv = opts.baseEnv ?? process.env;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    const cfg = this.plan.config.workTerminal;
    if (!cfg || !Array.isArray(cfg.steps) || cfg.steps.length === 0) {
      return {
        content: "",
        error: `工作终端节点 ${this.nodeUid} 未配置任何可执行命令步骤（workTerminal.steps 为空）。`,
      };
    }

    // 若先前有残留常驻进程，先干净回收
    await this.stopService();
    this.stopping = false;

    let execCwd = req.cwd;
    if (cfg.cwd && cfg.cwd.trim().length > 0) {
      try {
        execCwd = resolveWithin(req.cwd, resolve(req.cwd, cfg.cwd.trim()));
      } catch (err) {
        return {
          content: "",
          error: `工作终端节点 ${this.nodeUid} 的工作目录越界：${(err as Error).message}`,
        };
      }
    }

    const env = buildMinimalEnv(this.baseEnv, cfg.envAllowList);
    const logs: string[] = [];

    for (let i = 0; i < cfg.steps.length; i++) {
      const step = cfg.steps[i]!;
      const isLast = i === cfg.steps.length - 1;
      const command = step.command.replace(/\{\{\s*input\s*\}\}/g, req.input ?? "").trim();
      if (!command) {
        return {
          content: logs.join("\n"),
          error: `工作终端节点 ${this.nodeUid} 第 ${i + 1} 步命令为空。`,
        };
      }

      if (step.longRunning === true && isLast) {
        return this.startLongRunningStep(step, command, cfg, execCwd, env, req, logs);
      }

      const stepRes = await this.runSyncStep(step, command, cfg.shell, execCwd, env, req.signal);
      if (stepRes.output) {
        logs.push(`[step ${i + 1}: ${step.label || step.id}]\n${stepRes.output}`);
      }
      if (!stepRes.ok) {
        const content = logs.join("\n\n").slice(-MAX_LOG_CHARS);
        return {
          content,
          exitCode: stepRes.exitCode,
          error: stepRes.error,
          portOutputs: {
            error: { content: stepRes.error ?? content },
            output: { content },
          },
          signalMeta: { state: "error", stepId: step.id, exitCode: stepRes.exitCode },
        };
      }
    }

    const allOut = logs.join("\n\n").slice(-MAX_LOG_CHARS);
    return {
      content: allOut,
      exitCode: 0,
      route: "exited",
      portOutputs: {
        output: { content: allOut },
        exited: {
          content: JSON.stringify({
            state: "exited",
            exitCode: 0,
            stepsCompleted: cfg.steps.length,
          }),
        },
      },
      signalMeta: { state: "exited", exitCode: 0, stepsCompleted: cfg.steps.length },
    };
  }

  private async runSyncStep(
    step: WorkTerminalCommandStep,
    command: string,
    shell: WorkTerminalNodeConfig["shell"],
    cwd: string,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; exitCode: number; output: string; error?: string }> {
    if (signal?.aborted) {
      return { ok: false, exitCode: -1, output: "", error: "运行已取消，终止命令步骤执行。" };
    }
    const timeoutMs =
      step.timeoutMs !== undefined && step.timeoutMs > 0
        ? step.timeoutMs
        : DEFAULT_SYNC_STEP_TIMEOUT_MS;

    return new Promise((done) => {
      const child = spawnShellCommand(command, shell, cwd, env);
      const unregisterChild = getProcessSupervisor().register(child, {
        kind: "work-terminal-step",
        label: step.label || step.id,
        owner: this.nodeUid,
        cwd,
      });
      this.activeChild = child;
      this.activePid = child.pid;
      let output = "";
      let settled = false;
      let timedOut = false;

      const finish = (res: { ok: boolean; exitCode: number; output: string; error?: string }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        unregisterChild();
        if (this.activeChild === child) {
          this.activeChild = null;
          this.activePid = undefined;
        }
        done(res);
      };

      const onAbort = (): void => {
        void getProcessSupervisor().kill(child.pid).finally(() =>
          finish({ ok: false, exitCode: -1, output, error: "命令执行被取消。" }),
        );
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        void getProcessSupervisor().kill(child.pid).finally(() =>
          finish({
            ok: false,
            exitCode: -1,
            output,
            error: `工作终端步骤「${step.label || step.id}」执行超时（>${timeoutMs}ms）。`,
          }),
        );
      }, timeoutMs);
      timer.unref?.();

      child.stdout?.on("data", (buf: Buffer) => {
        output = trimLog(output, buf.toString("utf8"));
      });
      child.stderr?.on("data", (buf: Buffer) => {
        output = trimLog(output, buf.toString("utf8"));
      });
      child.once("error", (err) => {
        finish({
          ok: false,
          exitCode: -1,
          output,
          error: `无法启动工作终端命令（${step.label || step.id}）：${err.message}`,
        });
      });
      child.once("close", (code) => {
        if (timedOut) return;
        const exitCode = typeof code === "number" ? code : -1;
        if (exitCode === 0) {
          finish({ ok: true, exitCode: 0, output: output.trim() });
        } else {
          const tail = output.trim().slice(-600);
          finish({
            ok: false,
            exitCode,
            output: output.trim(),
            error: `工作终端步骤「${step.label || step.id}」失败（退出码 ${exitCode}）${tail ? `：${tail}` : ""}`,
          });
        }
      });
    });
  }

  private async startLongRunningStep(
    step: WorkTerminalCommandStep,
    command: string,
    cfg: WorkTerminalNodeConfig,
    cwd: string,
    env: NodeJS.ProcessEnv,
    req: NodeRequestV2,
    priorLogs: string[],
  ): Promise<NodeResultV2> {
    if (req.signal?.aborted) {
      return { content: "", error: "运行已取消，未启动常驻工作终端进程。" };
    }

    const probe = cfg.readiness ?? { kind: "stable_ms" as const, stableMs: DEFAULT_STABLE_MS };
    let stdoutRegex: RegExp | null = null;
    let errorRegex: RegExp | null = null;
    try {
      stdoutRegex = probe.kind === "stdout_regex" && probe.pattern ? new RegExp(probe.pattern) : null;
      errorRegex = cfg.errorPattern ? new RegExp(cfg.errorPattern) : null;
    } catch (err) {
      return {
        content: priorLogs.join("\n\n").slice(-MAX_LOG_CHARS),
        error: `工作终端正则表达式无效：${err instanceof Error ? err.message : String(err)}`,
        portOutputs: { error: { content: err instanceof Error ? err.message : String(err) } },
        signalMeta: { state: "error" },
      };
    }

    const child = spawnShellCommand(command, cfg.shell, cwd, env);
    getProcessSupervisor().register(child, {
      kind: "work-terminal-service",
      label: step.label || step.id,
      owner: this.nodeUid,
      cwd,
      attachImmediately: true,
    });
    this.activeChild = child;
    this.activePid = child.pid;

    let liveLog = "";
    let lastActivityAt = Date.now();
    let stalledEmitted = false;
    let exitedEarly: { code: number; error?: string } | null = null;
    let readySettled = false;
    let readyResolve: (() => void) | null = null;
    let readyReject: ((err: Error) => void) | null = null;

    const hooks: NodeHooksV2 | undefined = req.hooks;

    const onAbort = (): void => {
      void this.stopService();
      if (!readySettled) {
        readySettled = true;
        readyReject?.(new Error("运行已取消，已停止常驻工作终端进程。"));
      }
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });
    this.abortCleanup = () => req.signal?.removeEventListener("abort", onAbort);

    const handleChunk = (text: string): void => {
      liveLog = trimLog(liveLog, text);
      lastActivityAt = Date.now();
      stalledEmitted = false;

      if (!readySettled && stdoutRegex && stdoutRegex.test(liveLog)) {
        readySettled = true;
        readyResolve?.();
      }
      if (readySettled && !this.stopping && errorRegex && errorRegex.test(text)) {
        hooks?.emitSignal?.({
          nodeUid: this.nodeUid,
          kind: "error",
          route: "error",
          content: text.trim().slice(-600),
          portOutputs: { error: { content: text.trim().slice(-600) } },
          meta: { pid: child.pid, state: "error", matchedErrorPattern: cfg.errorPattern },
        });
      }
    };

    child.stdout?.on("data", (buf: Buffer) => handleChunk(buf.toString("utf8")));
    child.stderr?.on("data", (buf: Buffer) => handleChunk(buf.toString("utf8")));

    child.once("error", (err) => {
      exitedEarly = { code: -1, error: err.message };
      if (!readySettled) {
        readySettled = true;
        readyReject?.(new Error(`常驻工作终端进程启动失败：${err.message}`));
      } else if (!this.stopping) {
        hooks?.emitSignal?.({
          nodeUid: this.nodeUid,
          kind: "error",
          route: "error",
          content: `常驻工作终端进程异常：${err.message}`,
          portOutputs: { error: { content: err.message } },
          meta: { pid: child.pid, state: "error" },
        });
      }
    });

    child.once("close", (code) => {
      const exitCode = typeof code === "number" ? code : -1;
      if (this.activeChild === child) {
        this.activeChild = null;
        this.activePid = undefined;
      }
      this.clearStallTimer();
      exitedEarly = { code: exitCode };

      if (!readySettled) {
        readySettled = true;
        const tail = liveLog.trim().slice(-600);
        readyReject?.(
          new Error(
            `常驻工作终端进程在就绪前提前退出（退出码 ${exitCode}）${tail ? `：${tail}` : ""}`,
          ),
        );
        return;
      }
      if (this.stopping) return;

      const tail = liveLog.trim().slice(-600);
      if (exitCode === 0) {
        const payload = JSON.stringify({ state: "exited", exitCode: 0, pid: child.pid });
        hooks?.emitSignal?.({
          nodeUid: this.nodeUid,
          kind: "exited",
          route: "exited",
          content: tail || payload,
          portOutputs: { exited: { content: payload }, output: { content: tail } },
          meta: { pid: child.pid, exitCode: 0, state: "exited" },
        });
      } else {
        const errMsg = `常驻工作终端进程异常退出（退出码 ${exitCode}）${tail ? `：${tail}` : ""}`;
        hooks?.emitSignal?.({
          nodeUid: this.nodeUid,
          kind: "error",
          route: "error",
          content: errMsg,
          portOutputs: { error: { content: errMsg }, output: { content: tail } },
          meta: { pid: child.pid, exitCode, state: "error" },
        });
      }
    });

    // 等待就绪探针满足
    const readyTimeoutMs =
      step.timeoutMs !== undefined && step.timeoutMs > 0
        ? step.timeoutMs
        : DEFAULT_READY_TIMEOUT_MS;

    try {
      await new Promise<void>((res, rej) => {
        readyResolve = res;
        readyReject = rej;

        if (exitedEarly) {
          readySettled = true;
          rej(new Error(`常驻进程启动即退出（退出码 ${exitedEarly.code}）。`));
          return;
        }
        if (stdoutRegex && stdoutRegex.test(liveLog)) {
          readySettled = true;
          res();
          return;
        }

        const deadlineTimer = setTimeout(() => {
          if (readySettled) return;
          readySettled = true;
          rej(
            new Error(
              `工作终端常驻进程等待就绪超时（>${readyTimeoutMs}ms，探针：${probe.kind}）。`,
            ),
          );
        }, readyTimeoutMs);
        deadlineTimer.unref?.();

        let pollTimer: ReturnType<typeof setInterval> | null = null;
        let stableTimer: ReturnType<typeof setTimeout> | null = null;
        const cleanup = (): void => {
          clearTimeout(deadlineTimer);
          if (pollTimer) clearInterval(pollTimer);
          if (stableTimer) clearTimeout(stableTimer);
        };
        const origRes = res;
        const origRej = rej;
        readyResolve = () => {
          cleanup();
          origRes();
        };
        readyReject = (e) => {
          cleanup();
          origRej(e);
        };

        if (probe.kind === "stable_ms") {
          const waitMs = Math.max(50, probe.stableMs ?? DEFAULT_STABLE_MS);
          stableTimer = setTimeout(() => {
            if (readySettled) return;
            readySettled = true;
            readyResolve?.();
          }, waitMs);
          stableTimer.unref?.();
        } else if (probe.kind === "tcp_port" && probe.port) {
          const targetPort = probe.port;
          const tick = async (): Promise<void> => {
            if (readySettled) return;
            const ok = await checkTcpPortOpen(targetPort);
            if (ok && !readySettled) {
              readySettled = true;
              readyResolve?.();
            }
          };
          void tick();
          pollTimer = setInterval(() => void tick(), 120);
          pollTimer.unref?.();
        } else if (probe.kind === "http_ok" && probe.url) {
          const targetUrl = probe.url;
          const tick = async (): Promise<void> => {
            if (readySettled) return;
            const ok = await checkHttpOk(targetUrl);
            if (ok && !readySettled) {
              readySettled = true;
              readyResolve?.();
            }
          };
          void tick();
          pollTimer = setInterval(() => void tick(), 150);
          pollTimer.unref?.();
        }
      });
    } catch (err) {
      await this.stopService();
      const msg = (err as Error).message;
      return {
        content: [...priorLogs, liveLog].filter(Boolean).join("\n\n").slice(-MAX_LOG_CHARS),
        error: msg,
        portOutputs: { error: { content: msg } },
        signalMeta: { state: "error" },
      };
    }

    // 启动停滞看门狗（stallTimeoutMs >= 1000 时生效）
    if (cfg.stallTimeoutMs && cfg.stallTimeoutMs >= 1000) {
      const stallMs = cfg.stallTimeoutMs;
      const checkInterval = Math.max(200, Math.min(1000, Math.floor(stallMs / 3)));
      this.stallTimer = setInterval(() => {
        if (this.stopping || !this.activeChild) return;
        const idleMs = Date.now() - lastActivityAt;
        if (idleMs >= stallMs && !stalledEmitted) {
          stalledEmitted = true;
          const msg = `工作终端常驻进程已静默 ${idleMs}ms（阈值 ${stallMs}ms），判定进入停滞态。`;
          hooks?.emitSignal?.({
            nodeUid: this.nodeUid,
            kind: "stalled",
            route: "stalled",
            content: msg,
            portOutputs: { stalled: { content: msg } },
            meta: { pid: child.pid, idleMs, thresholdMs: stallMs, state: "stalled" },
          });
        }
      }, checkInterval);
    }

    const extracted = extractUrlAndPort(liveLog, probe);
    const sustainedMeta: Record<string, unknown> = {
      state: "sustained",
      pid: child.pid,
      ...(extracted.port !== undefined ? { port: extracted.port } : {}),
      ...(extracted.url !== undefined ? { url: extracted.url } : {}),
    };
    const sustainedJson = JSON.stringify(sustainedMeta);
    const combinedOutput = [...priorLogs, liveLog].filter(Boolean).join("\n\n").slice(-MAX_LOG_CHARS);

    return {
      content: extracted.url ?? sustainedJson,
      sustained: true,
      portOutputs: {
        sustained: { content: sustainedJson },
        output: { content: combinedOutput },
      },
      signalMeta: sustainedMeta,
    };
  }

  private clearStallTimer(): void {
    if (this.stallTimer) {
      clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
  }

  async stopService(): Promise<void> {
    if (this.stopInFlight) {
      await this.stopInFlight;
      return;
    }
    this.stopping = true;
    this.clearStallTimer();
    this.abortCleanup?.();
    this.abortCleanup = null;
    const child = this.activeChild;
    const pid = this.activePid ?? child?.pid;
    this.activeChild = null;
    this.activePid = undefined;
    if (!pid && !child) return;

    const runStop = async (): Promise<void> => {
      const waitChildClose =
        child && child.exitCode === null && child.signalCode === null
          ? new Promise<void>((done) => {
              let settled = false;
              const finish = (): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                child.off("close", finish);
                child.off("exit", finish);
                done();
              };
              const timer = setTimeout(finish, 2_000);
              timer.unref?.();
              child.once("close", finish);
              child.once("exit", finish);
            })
          : Promise.resolve();
      if (pid) {
        await getProcessSupervisor().kill(pid);
      }
      await waitChildClose;
    };

    const p = runStop().finally(() => {
      if (this.stopInFlight === p) this.stopInFlight = null;
    });
    this.stopInFlight = p;
    await p;
  }

  async reset(): Promise<void> {
    await this.stopService();
  }

  refresh(): void {}

  dispose(): void {
    void this.stopService();
  }
}
