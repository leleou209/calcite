/**
 * @calcite/node-agent —— ExternalAgentExecutor（Route B Stage 1）。
 *
 * 将外部 CLI 智能体（Codex JSONL / Claude stream-json / ACP stdio / Generic JSONL）
 * 封装为一等 `NodeExecutorV2`：
 * - 全程纳入 `getProcessSupervisor()`（Windows Job Object + 超时/取消整树回收）；
 * - 环境变量支持 `secret://<id>` 宿主运行期安全解析，并自动注册进 `SecretRedactor`；
 * - 流式解析 JSONL 事件实时透传至 `NodeHooksV2`（`onStreamDelta` / `onToolStart` / `onToolFinish` / `onToolTrace`）；
 * - 提供 `probeExternalAgent(command, probeArgs?)` 检测本机 CLI 可用性与版本；
 * - 缺失可执行文件或非零退出严格 fail-loud（`external_agent_not_found` / `external_agent_failed`）。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  redactSecrets,
  registerRuntimeSecret,
  type CompiledNodePlan,
  type CostMetrics,
  type ExecutorCreateContextV2,
  type ExternalAgentProbeResult,
  type NodeExecutorV2,
  type NodeHooksV2,
  type NodeRequestV2,
  type NodeResultV2,
  type ToolTraceRecord,
} from "@calcite/contract";
import {
  buildExternalAgentArgs,
  parseExternalAgentEventLine,
  type ParsedExternalAgentEvent,
} from "./external-agent-parsers.ts";
import { buildWindowsCmdShimSpawn, getGlobalMcpSecretResolver } from "./mcp-bridge.ts";
import { PluginNotTrustedError, type CalcitePluginRegistry } from "./plugin-registry.ts";
import { getProcessSupervisor } from "./process-supervisor.ts";

export { buildExternalAgentArgs, parseExternalAgentEventLine, type ParsedExternalAgentEvent };

const DEFAULT_EXTERNAL_AGENT_TIMEOUT_MS = 300_000;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const MAX_STDERR_BYTES = 64 * 1024;

export interface ExternalAgentExecutorOptions {
  hooks?: NodeHooksV2;
  pluginRegistry?: CalcitePluginRegistry;
  /** 宿主运行期 `secret://<id>` 解析器（缺省回退全局 MCP secret resolver）。 */
  resolveSecretString?: (raw: string) => string;
  extraEnv?: Record<string, string>;
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** 纯 JS 扫描 PATH / PATHEXT 解析 Windows 可执行文件（零 `where.exe` 同步阻塞子进程开销）。 */
function scanWindowsPathBinary(command: string): string[] {
  const rawPath = process.env.PATH ?? process.env.Path ?? "";
  const seenDirs = new Set<string>();
  const dirs: string[] = [];
  for (const part of rawPath.split(delimiter)) {
    const cleaned = part.trim().replace(/^"(.*)"$/, "$1");
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    dirs.push(cleaned);
  }
  const exts = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .map((e) => (e.startsWith(".") ? e : `.${e}`));
  const effectiveExts = exts.length > 0 ? exts : [".com", ".exe", ".bat", ".cmd"];
  const lowerCmd = command.toLowerCase();
  const hasKnownExt = effectiveExts.some((ext) => lowerCmd.endsWith(ext));
  const matches: string[] = [];
  for (const dir of dirs) {
    if (hasKnownExt) {
      const candidate = join(dir, command);
      if (isRegularFile(candidate)) matches.push(candidate);
    } else {
      for (const ext of effectiveExts) {
        const candidate = join(dir, `${command}${ext}`);
        if (isRegularFile(candidate)) matches.push(candidate);
      }
    }
  }
  return matches;
}

function resolveSpawnTarget(command: string): {
  found: boolean;
  executable: string;
  useCmdShim: boolean;
} {
  if (process.platform !== "win32") {
    return { found: true, executable: command, useCmdShim: false };
  }
  const low = command.toLowerCase();
  if (/[\\/]/.test(command)) {
    if (!isRegularFile(command)) {
      return { found: false, executable: command, useCmdShim: /\.(cmd|bat)$/i.test(low) };
    }
    return { found: true, executable: command, useCmdShim: /\.(cmd|bat)$/i.test(low) };
  }
  if (/\.(exe|com)$/i.test(low) || low === "node" || low === "python" || low === "python3") {
    return { found: true, executable: command, useCmdShim: false };
  }
  const candidates = scanWindowsPathBinary(command);
  if (candidates.length === 0) {
    return { found: false, executable: command, useCmdShim: false };
  }
  const exeMatch = candidates.find((p) => /\.(exe|com)$/i.test(p));
  if (exeMatch) return { found: true, executable: exeMatch, useCmdShim: false };
  const cmdMatch = candidates.find((p) => /\.(cmd|bat)$/i.test(p));
  if (cmdMatch) return { found: true, executable: cmdMatch, useCmdShim: true };
  return { found: true, executable: candidates[0]!, useCmdShim: /\.(cmd|bat)$/i.test(candidates[0]!) };
}

function isCommandNotFoundExit(exitCode: number | null, stderr: string): boolean {
  if (exitCode === 127 || exitCode === 9009) return true;
  return /not recognized as an internal or external command|不是内部或外部命令|command not found|no such file or directory/i.test(
    stderr,
  );
}

/** 探测本机外部 CLI 智能体可执行文件是否存在及版本信息（受 ProcessSupervisor 与短超时保护）。 */
export async function probeExternalAgent(
  command: string,
  probeArgs: readonly string[] = ["--version"],
  opts: { timeoutMs?: number; cwd?: string } = {},
): Promise<ExternalAgentProbeResult> {
  const trimmed = command.trim();
  if (!trimmed) {
    return { available: false, command, error: "external_agent_not_found: empty command" };
  }
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;

  const target = resolveSpawnTarget(trimmed);
  if (!target.found) {
    return {
      available: false,
      command: trimmed,
      error: `external_agent_not_found: "${trimmed}" not found in PATH`,
    };
  }

  return new Promise<ExternalAgentProbeResult>((resolveResult) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let child: ChildProcess;

    const finish = (res: ExternalAgentProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(res);
    };

    try {
      const spawnSpec =
        target.useCmdShim && process.platform === "win32"
          ? buildWindowsCmdShimSpawn(target.executable, probeArgs)
          : { command: target.executable, args: [...probeArgs], windowsVerbatimArguments: false as const };
      child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: opts.cwd,
        windowsHide: true,
        shell: false,
        ...(spawnSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      return resolveResult({
        available: false,
        command: trimmed,
        error: `external_agent_not_found: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    getProcessSupervisor().register(child, { kind: "external_agent_probe", label: trimmed, cwd: opts.cwd });
    const timer = setTimeout(() => {
      void getProcessSupervisor().kill(child, { signal: "SIGTERM", graceMs: 200 });
      finish({ available: false, command: trimmed, error: `probe_timeout (${timeoutMs}ms)` });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 4096) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      finish({
        available: false,
        command: trimmed,
        error:
          code === "ENOENT"
            ? `external_agent_not_found: "${trimmed}" not found in PATH`
            : err.message,
      });
    });
    child.on("close", (code) => {
      const combined = (stdout || stderr).trim();
      const firstLine = combined.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim();
      if (code === 0) {
        finish({
          available: true,
          command: trimmed,
          ...(target.executable && target.executable !== trimmed ? { resolvedPath: target.executable } : {}),
          ...(firstLine ? { version: firstLine.slice(0, 120) } : {}),
        });
      } else {
        finish({
          available: false,
          command: trimmed,
          ...(target.executable && target.executable !== trimmed ? { resolvedPath: target.executable } : {}),
          error: firstLine
            ? `exit=${String(code)}: ${firstLine.slice(0, 160)}`
            : `external_agent_not_found (exit=${String(code)})`,
        });
      }
    });
  });
}

function resolveChildEnv(
  cfgEnv: Record<string, string> | undefined,
  extraEnv: Record<string, string> | undefined,
  resolveSecretFn: ((raw: string) => string) | undefined,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env, ...(extraEnv ?? {}) };
  if (!cfgEnv) return merged;
  for (const [k, rawVal] of Object.entries(cfgEnv)) {
    if (typeof rawVal !== "string") continue;
    let resolved = rawVal;
    if (rawVal.includes("secret://")) {
      if (!resolveSecretFn) {
        throw new Error(`secret_resolver_unavailable: cannot resolve "${k}" secret:// reference`);
      }
      resolved = resolveSecretFn(rawVal);
      if (resolved && resolved !== rawVal) {
        registerRuntimeSecret(resolved, `external_agent_env:${k}`);
      }
    }
    merged[k] = resolved;
  }
  return merged;
}

export class ExternalAgentExecutor implements NodeExecutorV2 {
  readonly nodeUid: string;
  private readonly node: CompiledNodePlan;
  private readonly ctx: ExecutorCreateContextV2;
  private readonly opts: ExternalAgentExecutorOptions;
  private activeChild: ChildProcess | null = null;

  constructor(
    node: CompiledNodePlan,
    ctx: ExecutorCreateContextV2,
    opts: ExternalAgentExecutorOptions = {},
  ) {
    this.node = node;
    this.nodeUid = node.uid;
    this.ctx = ctx;
    this.opts = opts;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    if (req.signal?.aborted) return { content: "", error: "aborted" };
    const cfg = req.node.config.externalAgent ?? this.node.config.externalAgent;
    if (!cfg?.enabled) return { content: "", error: "external_agent_not_enabled" };

    const commandOverride =
      this.opts.pluginRegistry && cfg.runtimeId
        ? this.opts.pluginRegistry.getCommandOverride(cfg.runtimeId)
        : undefined;
    const command = (
      commandOverride && (!cfg.command?.trim() || cfg.command.trim() === cfg.runtimeId)
        ? commandOverride
        : cfg.command?.trim()
    ) || "";
    if (!command) return { content: "", error: "external_agent_not_found: command is empty" };

    if (this.opts.pluginRegistry && cfg.pluginId) {
      try {
        this.opts.pluginRegistry.assertTrusted(cfg.pluginId);
      } catch (err) {
        if (err instanceof PluginNotTrustedError) return { content: "", error: err.message };
        throw err;
      }
    }

    const taskInput = req.portInputs?.task?.map((p) => p.content).filter(Boolean).join("\n\n") || req.input;
    const contextParts = req.portInputs?.context?.map((p) => p.content).filter(Boolean) ?? [];
    const persona = req.node.config.persona?.trim();
    const prompt = [
      persona ? `[Instructions]\n${persona}` : "",
      taskInput,
      contextParts.length > 0 ? `[Context]\n${contextParts.join("\n\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const cwd = req.cwd || this.ctx.workspaceDir;
    const hookTargets: NodeHooksV2[] = [];
    if (req.hooks) hookTargets.push(req.hooks);
    if (this.opts.hooks && this.opts.hooks !== req.hooks) hookTargets.push(this.opts.hooks);

    const timeoutMs =
      typeof cfg.timeoutMs === "number" && cfg.timeoutMs > 0
        ? cfg.timeoutMs
        : DEFAULT_EXTERNAL_AGENT_TIMEOUT_MS;

    let env: NodeJS.ProcessEnv;
    try {
      env = resolveChildEnv(
        cfg.env,
        this.opts.extraEnv,
        this.opts.resolveSecretString ?? getGlobalMcpSecretResolver(),
      );
    } catch (err) {
      return { content: "", error: redactSecrets(err instanceof Error ? err.message : String(err)) };
    }

    const target = resolveSpawnTarget(command);
    if (!target.found) {
      return {
        content: "",
        error: `external_agent_not_found: command "${command}" not found in PATH`,
      };
    }

    const { args, passPromptViaStdin } = buildExternalAgentArgs(cfg, prompt, cwd);
    const startedAt = Date.now();

    return new Promise<NodeResultV2>((resolveResult) => {
      let settled = false;
      let stdoutRemainder = "";
      let stderrText = "";
      let timedOut = false;
      let aborted = false;
      let lastErrorMessage: string | undefined;
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;

      const deltaChunks: string[] = [];
      const assistantMessages: string[] = [];
      const fallbackPlainLines: string[] = [];
      const changedFiles = new Set<string>();
      const diffParts: string[] = [];
      let capturedSessionId: string | undefined;
      const openTools = new Map<string, { toolName: string; args: Record<string, unknown>; startedAt: number }>();

      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let estimatedUsd = 0;

      const finish = (result: NodeResultV2): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (req.signal && onAbort) req.signal.removeEventListener("abort", onAbort);
        this.activeChild = null;
        resolveResult(result);
      };

      const processLine = (rawLine: string): void => {
        const parsed = parseExternalAgentEventLine(rawLine, cfg.protocol);
        if (!parsed) {
          const clean = rawLine.trim();
          if (clean) fallbackPlainLines.push(clean);
          return;
        }
        if (parsed.textDelta) {
          const safe = redactSecrets(parsed.textDelta);
          deltaChunks.push(safe);
          const payload = {
            nodeUid: this.nodeUid,
            entry: req.entry,
            channel: "text" as const,
            delta: safe,
            elapsedMs: Date.now() - startedAt,
          };
          for (const h of hookTargets) h.onStreamDelta?.(payload);
        }
        if (parsed.assistantMessage) {
          const msg = redactSecrets(parsed.assistantMessage);
          const alreadyHasSummary =
            parsed.isResultSummary === true &&
            assistantMessages.length > 0 &&
            (assistantMessages[assistantMessages.length - 1]!.trim() === msg.trim() ||
              assistantMessages.join("\n\n").includes(msg.trim()));
          if (!alreadyHasSummary) {
            assistantMessages.push(msg);
          }
        }
        if (parsed.toolStart) {
          const now = Date.now();
          openTools.set(parsed.toolStart.id, {
            toolName: parsed.toolStart.toolName,
            args: parsed.toolStart.args,
            startedAt: now,
          });
          const argsSummary = redactSecrets(JSON.stringify(parsed.toolStart.args)).slice(0, 200);
          const payload = {
            nodeUid: this.nodeUid,
            entry: req.entry,
            traceId: parsed.toolStart.id,
            toolName: parsed.toolStart.toolName,
            argsSummary,
            startedAt: now,
          };
          for (const h of hookTargets) h.onToolStart?.(payload);
        }
        if (parsed.toolFinish) {
          const started = openTools.get(parsed.toolFinish.id);
          openTools.delete(parsed.toolFinish.id);
          const endedAt = Date.now();
          const toolStartedAt = started?.startedAt ?? endedAt;
          const durationMs = Math.max(0, endedAt - toolStartedAt);
          const toolName = started?.toolName ?? parsed.toolFinish.toolName;
          const safeOut = redactSecrets(parsed.toolFinish.output);
          const finishPayload = {
            nodeUid: this.nodeUid,
            entry: req.entry,
            traceId: parsed.toolFinish.id,
            toolName,
            isError: !parsed.toolFinish.ok,
            durationMs,
            resultPreview: safeOut.slice(0, 300),
          };
          const trace: ToolTraceRecord = {
            traceId: parsed.toolFinish.id,
            runId: this.ctx.runId,
            branchId: this.ctx.branchId,
            nodeUid: this.nodeUid,
            entry: req.entry,
            toolName,
            callId: parsed.toolFinish.id,
            startedAt: toolStartedAt,
            endedAt,
            durationMs,
            args: started?.args ?? {},
            result: safeOut.slice(0, 600),
            ...(parsed.toolFinish.exitCode !== undefined ? { exitCode: parsed.toolFinish.exitCode } : {}),
            status: parsed.toolFinish.ok ? "ok" : "error",
            ...(!parsed.toolFinish.ok ? { error: safeOut.slice(0, 300) } : {}),
          };
          for (const h of hookTargets) {
            h.onToolFinish?.(finishPayload);
            void h.onToolTrace?.(trace);
          }
        }
        if (parsed.changedFiles) {
          for (const f of parsed.changedFiles) changedFiles.add(f);
        }
        if (parsed.sessionId) capturedSessionId = parsed.sessionId;
        if (parsed.diffText) diffParts.push(redactSecrets(parsed.diffText));
        if (parsed.usage) {
          inputTokens += parsed.usage.inputTokens ?? 0;
          outputTokens += parsed.usage.outputTokens ?? 0;
          cacheReadTokens += parsed.usage.cacheReadTokens ?? 0;
          estimatedUsd += parsed.usage.estimatedUsd ?? 0;
        }
        if (parsed.errorMessage) lastErrorMessage = redactSecrets(parsed.errorMessage);
      };

      let child: ChildProcess;
      try {
        const spawnSpec =
          target.useCmdShim && process.platform === "win32"
            ? buildWindowsCmdShimSpawn(target.executable, args)
            : { command: target.executable, args, windowsVerbatimArguments: false as const };
        child = spawn(spawnSpec.command, spawnSpec.args, {
          cwd,
          env,
          windowsHide: true,
          shell: false,
          ...(spawnSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (err) {
        return finish({
          content: "",
          error: `external_agent_not_found: ${err instanceof Error ? err.message : String(err)}`,
        });
      }

      this.activeChild = child;
      getProcessSupervisor().register(child, {
        kind: "external_agent",
        label: `${this.nodeUid}:${cfg.protocol}`,
        owner: this.ctx.runId,
        cwd,
      });

      onAbort = (): void => {
        aborted = true;
        void getProcessSupervisor().kill(child, { signal: "SIGTERM", graceMs: 300 });
      };
      if (req.signal) {
        if (req.signal.aborted) onAbort();
        else req.signal.addEventListener("abort", onAbort, { once: true });
      }

      timer = setTimeout(() => {
        timedOut = true;
        void getProcessSupervisor().kill(child, { signal: "SIGTERM", graceMs: 400 });
      }, timeoutMs);
      timer.unref?.();

      if (passPromptViaStdin && prompt.length > 0) {
        try {
          child.stdin?.write(prompt + "\n");
        } catch {
          /* ignore broken pipe */
        }
      }
      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutRemainder += chunk.toString("utf8");
        let nl = stdoutRemainder.indexOf("\n");
        while (nl !== -1) {
          processLine(stdoutRemainder.slice(0, nl));
          stdoutRemainder = stdoutRemainder.slice(nl + 1);
          nl = stdoutRemainder.indexOf("\n");
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrText.length < MAX_STDERR_BYTES) {
          stderrText += chunk.toString("utf8").slice(0, MAX_STDERR_BYTES - stderrText.length);
        }
      });

      child.on("error", (err) => {
        const code = (err as NodeJS.ErrnoException).code;
        finish({
          content: "",
          error:
            code === "ENOENT"
              ? `external_agent_not_found: command "${command}" not found in PATH`
              : `external_agent_failed: ${redactSecrets(err.message)}`,
        });
      });

      child.on("close", (exitCode) => {
        if (stdoutRemainder.trim()) {
          processLine(stdoutRemainder);
          stdoutRemainder = "";
        }

        const primaryText = (
          assistantMessages.length > 0
            ? assistantMessages.join("\n\n")
            : deltaChunks.length > 0
              ? deltaChunks.join("")
              : fallbackPlainLines.join("\n")
        ).trim();
        const diffSummary =
          diffParts.length > 0
            ? diffParts.join("\n")
            : changedFiles.size > 0
              ? [...changedFiles].map((p) => `changed: ${p}`).join("\n")
              : "";

        const cost: CostMetrics = {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          estimatedUsd,
          durationMs: Math.max(1, Date.now() - startedAt),
          model: cfg.model?.trim() || `${cfg.protocol}:${command}`,
        };

        if (aborted) return finish({ content: primaryText, exitCode: exitCode ?? 1, error: "aborted", cost });
        if (timedOut) {
          return finish({
            content: primaryText,
            exitCode: exitCode ?? 124,
            error: `external_agent_failed: timed out after ${timeoutMs}ms`,
            cost,
          });
        }
        if ((exitCode ?? 0) !== 0 || lastErrorMessage) {
          const safeStderr = redactSecrets(stderrText.trim());
          if (!lastErrorMessage && isCommandNotFoundExit(exitCode, safeStderr)) {
            return finish({
              content: primaryText,
              exitCode: exitCode ?? 127,
              error: `external_agent_not_found: command "${command}" not found (${safeStderr.slice(0, 200)})`,
              cost,
            });
          }
          const reason = lastErrorMessage || safeStderr.slice(0, 400) || `process exited with code ${String(exitCode)}`;
          return finish({ content: primaryText, exitCode: exitCode ?? 1, error: `external_agent_failed: ${reason}`, cost });
        }

        return finish({
          content: primaryText,
          verdict: "PASS",
          route: "pass",
          exitCode: 0,
          portOutputs: {
            result: { content: primaryText, dataType: "text" },
            diff: { content: diffSummary, dataType: "text" },
            ...(capturedSessionId ? { sessionId: { content: capturedSessionId, dataType: "text" } } : {}),
          },
          cost,
        });
      });
    });
  }

  async reset(): Promise<void> {
    this.dispose();
  }

  refresh(): void {}

  dispose(): void {
    if (this.activeChild) {
      const child = this.activeChild;
      this.activeChild = null;
      void getProcessSupervisor().kill(child, { signal: "SIGTERM", graceMs: 300 });
    }
  }
}
