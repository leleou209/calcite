/**
 * CLI 应用工具套件运行时桥接与探测引擎（cli-tool-bridge.ts）。
 *
 * 与 mcp-bridge.ts 平级，将「设置 → 工具仓库 → CLI」中的应用 CLI 套件编译为标准 Pi ToolDefinition：
 * - 统一使用 `execFile`（严禁 shell 字符串拼接），天然支持多节点真并发（每次调用独立子进程、零全局键鼠锁）；
 * - 支持禁参黑名单（forbiddenArgs）、只读模式过滤（readonly 仅保留 readOnly 子命令与 help）、超时强杀与输出截断；
 * - 支持真实 CLI 探测（`--version` + `--help` 抽取版本号与子命令清单），供手动建档与 AI 助手协作闭环共用。
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { CliToolCommandSpec, CliToolKitConfig, ToolMetadataOverride } from "@calcite/contract";

const MAX_OUTPUT_CHARS = 16_000;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 300_000;

export interface CliKitProbeResult {
  ok: boolean;
  version?: string;
  helpExcerpt?: string;
  discoveredCommands: CliToolCommandSpec[];
  error?: string;
}

export interface BuildCliKitToolsOptions {
  cwd: string;
  baseEnv?: NodeJS.ProcessEnv;
  readOnlyOnly?: boolean;
  signal?: AbortSignal;
  globalToolOverrides?: Record<string, ToolMetadataOverride>;
  nodeToolOverrides?: Record<string, string>;
}

function sanitizeToolToken(raw: string): string {
  const cleaned = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return cleaned || "cmd";
}

function execFileCaptured(
  command: string,
  args: readonly string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }> {
  return new Promise((resolvePromise) => {
    const child = execFile(
      command,
      [...args],
      {
        cwd: opts.cwd && existsSync(opts.cwd) ? opts.cwd : undefined,
        env: opts.env,
        timeout: opts.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        signal: opts.signal,
      },
      (err, stdout, stderr) => {
        const out = String(stdout ?? "");
        const errOut = String(stderr ?? "");
        if (!err) {
          resolvePromise({ ok: true, exitCode: 0, stdout: out, stderr: errOut });
          return;
        }
        const codeRaw = (err as { code?: unknown }).code;
        const exitCode = typeof codeRaw === "number" ? codeRaw : null;
        resolvePromise({
          ok: false,
          exitCode,
          stdout: out,
          stderr: errOut,
          error: err.message,
        });
      },
    );
    child.stdin?.end();
  });
}

/** 从 `--help` 输出启发式抽取子命令清单（兼容 Click / CLI-Anything / Cobra / Clap / argparse）。 */
export function extractCommandsFromHelpText(helpText: string): CliToolCommandSpec[] {
  const lines = String(helpText ?? "").split(/\r?\n/);
  const found: CliToolCommandSpec[] = [];
  const seen = new Set<string>();
  let inCommandsSection = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^(commands|subcommands|available commands|management commands|positional arguments)\s*:?$/i.test(trimmed)) {
      inCommandsSection = true;
      continue;
    }
    if (/^(options|flags|global options|global flags|examples|usage|arguments)\s*:?$/i.test(trimmed)) {
      inCommandsSection = false;
      continue;
    }
    if (!inCommandsSection) continue;
    // 典型格式：  "  render   Render a Blender scene to image"
    const m = /^\s{1,8}([a-z][a-z0-9:_-]{1,31})\s{2,}(.+)$/i.exec(rawLine);
    if (!m) continue;
    const name = m[1]!.trim();
    const desc = m[2]!.trim();
    if (!name || name.startsWith("-") || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const readOnly = /^(list|ls|get|show|info|status|inspect|version|help|search|find|check|validate|diff|preview|describe)$/i.test(
      name,
    );
    found.push({
      name,
      description: desc.slice(0, 180),
      subcommandArgs: [name],
      readOnly,
    });
    if (found.length >= 24) break;
  }
  return found;
}

/** 真实探测本机 CLI 可执行程序：采集版本、`--help` 摘要与子命令清单。 */
export async function probeCliToolKit(
  kit: Pick<CliToolKitConfig, "command" | "baseArgs" | "cwd" | "env">,
  timeoutMs = 10_000,
): Promise<CliKitProbeResult> {
  const cmd = String(kit.command ?? "").trim();
  if (!cmd) {
    return { ok: false, discoveredCommands: [], error: "CLI 启动命令不能为空" };
  }
  const baseArgs = Array.isArray(kit.baseArgs) ? kit.baseArgs.filter((a) => typeof a === "string") : [];
  const env = kit.env ? { ...process.env, ...kit.env } : process.env;
  const boundedTimeout = Math.max(2_000, Math.min(30_000, timeoutMs));

  const [verRes, helpRes] = await Promise.all([
    execFileCaptured(cmd, [...baseArgs, "--version"], {
      cwd: kit.cwd,
      env,
      timeoutMs: boundedTimeout,
    }),
    execFileCaptured(cmd, [...baseArgs, "--help"], {
      cwd: kit.cwd,
      env,
      timeoutMs: boundedTimeout,
    }),
  ]);

  const versionText = (verRes.stdout || verRes.stderr).trim();
  const helpText = (helpRes.stdout || helpRes.stderr).trim();

  // 某些工具（如 ffmpeg）用 -version / -h 而不认 --version；如果两者都失败且是 ENOENT 则明确报错。
  const isMissingBinary =
    /ENOENT|not found|not recognized/i.test(verRes.error ?? "") &&
    /ENOENT|not found|not recognized/i.test(helpRes.error ?? "");
  if (isMissingBinary) {
    return {
      ok: false,
      discoveredCommands: [],
      error: `未在本机 PATH 或指定路径找到可执行程序 "${cmd}"（${verRes.error || helpRes.error}）`,
    };
  }

  let effectiveVersion = verRes.ok ? versionText.split(/\r?\n/)[0]?.trim() : undefined;
  let effectiveHelp = helpText;

  if (!verRes.ok && !helpRes.ok) {
    const fallback = await execFileCaptured(cmd, [...baseArgs, "-version"], {
      cwd: kit.cwd,
      env,
      timeoutMs: boundedTimeout,
    });
    const fbOut = (fallback.stdout || fallback.stderr).trim();
    if (fallback.ok || fbOut.length > 0) {
      effectiveVersion = fbOut.split(/\r?\n/)[0]?.trim();
      if (!effectiveHelp) effectiveHelp = fbOut;
    } else {
      return {
        ok: false,
        discoveredCommands: [],
        error: helpRes.error || verRes.error || `CLI 探测失败（exitCode=${helpRes.exitCode}）`,
      };
    }
  }

  const discoveredCommands = extractCommandsFromHelpText(effectiveHelp);
  return {
    ok: true,
    ...(effectiveVersion ? { version: effectiveVersion.slice(0, 180) } : {}),
    ...(effectiveHelp ? { helpExcerpt: effectiveHelp.slice(0, 3200) } : {}),
    discoveredCommands,
  };
}

function checkForbiddenArgs(args: readonly string[], forbiddenArgs?: readonly string[]): string | null {
  if (!forbiddenArgs || forbiddenArgs.length === 0) return null;
  const joined = args.join(" ").toLowerCase();
  for (const rawRule of forbiddenArgs) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (args.some((a) => a.toLowerCase() === rule) || joined.includes(rule)) {
      return rule;
    }
  }
  return null;
}

function resolveEffectiveCliPrompt(
  toolKey: string,
  defaultPrompt: string,
  kit: CliToolKitConfig,
  cmdName: string,
  opts: BuildCliKitToolsOptions,
): string {
  const nodeOv = opts.nodeToolOverrides?.[toolKey]?.trim();
  if (nodeOv) return nodeOv;
  const globalOv = opts.globalToolOverrides?.[toolKey]?.aiPrompt?.trim();
  if (globalOv) return globalOv;
  const kitOv = kit.toolOverrides?.[cmdName]?.aiPrompt?.trim();
  if (kitOv) return kitOv;
  return defaultPrompt;
}

function formatExecOutput(
  kit: CliToolKitConfig,
  fullArgs: readonly string[],
  res: { ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string },
): string {
  const stdoutTrim = res.stdout.trim();
  const stderrTrim = res.stderr.trim();
  let parsedJson: unknown = undefined;
  if (stdoutTrim.startsWith("{") || stdoutTrim.startsWith("[")) {
    try {
      parsedJson = JSON.parse(stdoutTrim);
    } catch {
      parsedJson = undefined;
    }
  }
  const payload: Record<string, unknown> = {
    ok: res.ok,
    kit: kit.id,
    command: kit.command,
    args: fullArgs,
    exitCode: res.exitCode,
    ...(parsedJson !== undefined
      ? { json: parsedJson }
      : {
          stdout:
            stdoutTrim.length > MAX_OUTPUT_CHARS
              ? `${stdoutTrim.slice(0, MAX_OUTPUT_CHARS)}\n...(truncated ${stdoutTrim.length - MAX_OUTPUT_CHARS} chars)`
              : stdoutTrim,
        }),
    ...(stderrTrim
      ? {
          stderr:
            stderrTrim.length > 4_000
              ? `${stderrTrim.slice(0, 4_000)}\n...(truncated)`
              : stderrTrim,
        }
      : {}),
    ...(res.error && !res.ok ? { error: res.error } : {}),
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * 将已启用的 CLI 应用套件列表编译为可被节点并发调用的 Pi ToolDefinition[]。
 */
export function buildCliKitTools(
  kits: readonly CliToolKitConfig[],
  opts: BuildCliKitToolsOptions,
): ToolDefinition[] {
  const out: ToolDefinition[] = [];
  const usedNames = new Set<string>();

  for (const kit of kits) {
    if (!kit || kit.enabled === false || !kit.command?.trim()) continue;
    const kitSlug = sanitizeToolToken(kit.id);
    const baseArgs = Array.isArray(kit.baseArgs) ? kit.baseArgs.filter((a) => typeof a === "string") : [];
    const defaultTimeout = Math.max(2_000, Math.min(MAX_TIMEOUT_MS, kit.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    const mergedEnv = {
      ...(opts.baseEnv ?? process.env),
      ...(kit.env ?? {}),
    };
    const defaultCwd = kit.cwd?.trim() ? kit.cwd.trim() : opts.cwd;

    const runArgs = async (
      extraArgs: string[],
      reqOpts?: { cwd?: string; timeoutMs?: number; appendJsonFlag?: boolean; signal?: AbortSignal },
    ): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }> => {
      const blocked = checkForbiddenArgs(extraArgs, kit.forbiddenArgs);
      if (blocked) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                ok: false,
                error: "forbidden_arg_blocked",
                detail: `CLI 套件「${kit.name}」拦截了高危禁用参数：${blocked}`,
              }),
            },
          ],
          details: { ok: false, blocked },
        };
      }
      const finalArgs = [...baseArgs, ...extraArgs];
      if (reqOpts?.appendJsonFlag && kit.jsonFlag?.trim() && !finalArgs.includes(kit.jsonFlag.trim())) {
        finalArgs.push(kit.jsonFlag.trim());
      }
      const timeoutMs = Math.max(
        2_000,
        Math.min(MAX_TIMEOUT_MS, reqOpts?.timeoutMs ?? defaultTimeout),
      );
      const execCwd = reqOpts?.cwd?.trim() ? reqOpts.cwd.trim() : defaultCwd;
      const res = await execFileCaptured(kit.command, finalArgs, {
        cwd: execCwd,
        env: mergedEnv,
        timeoutMs,
        signal: reqOpts?.signal ?? opts.signal,
      });
      return {
        content: [{ type: "text" as const, text: formatExecOutput(kit, finalArgs, res) }],
        details: { ok: res.ok, exitCode: res.exitCode, kitId: kit.id },
      };
    };

    // 1. 声明/探测出的具名子命令工具
    for (const cmdSpec of kit.commands ?? []) {
      if (!cmdSpec?.name?.trim()) continue;
      if (opts.readOnlyOnly && !cmdSpec.readOnly) continue;
      const cmdSlug = sanitizeToolToken(cmdSpec.name);
      const toolName = `cli__${kitSlug}__${cmdSlug}`;
      if (usedNames.has(toolName)) continue;
      usedNames.add(toolName);

      const prefixArgs =
        Array.isArray(cmdSpec.subcommandArgs) && cmdSpec.subcommandArgs.length > 0
          ? cmdSpec.subcommandArgs
          : [cmdSpec.name];
      const defaultPrompt = [
        `Invoke "${kit.name}" CLI subcommand "${cmdSpec.name}" (${kit.command} ${[...baseArgs, ...prefixArgs].join(" ")}).`,
        cmdSpec.description ? cmdSpec.description : "",
        cmdSpec.usage ? `Usage: ${cmdSpec.usage}` : "",
        kit.jsonFlag ? `Supports ${kit.jsonFlag} structured JSON output.` : "",
      ]
        .filter(Boolean)
        .join(" ");

      const effectivePrompt = resolveEffectiveCliPrompt(toolName, defaultPrompt, kit, cmdSpec.name, opts);

      out.push(
        defineTool({
          name: toolName,
          label: `${kit.name} · ${cmdSpec.name}`,
          description: effectivePrompt,
          parameters: Type.Object({
            args: Type.Optional(
              Type.Array(Type.String(), {
                description: "Additional arguments passed after the subcommand (array form, no shell quoting needed).",
              }),
            ),
            cwd: Type.Optional(Type.String({ description: "Optional working directory override." })),
            timeoutMs: Type.Optional(Type.Number({ description: "Optional timeout in ms (2000-300000)." })),
          }),
          async execute(_id, params, toolSignal) {
            const extra = Array.isArray(params.args) ? params.args.map((a) => String(a)) : [];
            return runArgs([...prefixArgs, ...extra], {
              cwd: typeof params.cwd === "string" ? params.cwd : undefined,
              timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
              appendJsonFlag: Boolean(kit.jsonFlag),
              signal: toolSignal,
            });
          },
        }),
      );
    }

    // 2. 受控通用子命令执行器 cli__<id>__run（非只读模式且 allowFreeArgs !== false）
    if (!opts.readOnlyOnly && kit.allowFreeArgs !== false) {
      const runToolName = `cli__${kitSlug}__run`;
      if (!usedNames.has(runToolName)) {
        usedNames.add(runToolName);
        const cmdSummary =
          kit.commands && kit.commands.length > 0
            ? `Known subcommands: ${kit.commands.map((c) => c.name).slice(0, 16).join(", ")}.`
            : "";
        const defaultRunPrompt = [
          `Run "${kit.name}" CLI (${kit.command}${baseArgs.length ? ` ${baseArgs.join(" ")}` : ""}) concurrently via argv array (no shell).`,
          kit.skillPrompt ? `Guide: ${kit.skillPrompt.slice(0, 600)}` : kit.description ?? "",
          cmdSummary,
          kit.jsonFlag ? `Prefer passing ${kit.jsonFlag} for machine-readable output.` : "",
        ]
          .filter(Boolean)
          .join(" ");

        const effectiveRunPrompt = resolveEffectiveCliPrompt(runToolName, defaultRunPrompt, kit, "run", opts);

        out.push(
          defineTool({
            name: runToolName,
            label: `${kit.name} · 执行 CLI`,
            description: effectiveRunPrompt,
            parameters: Type.Object({
              args: Type.Array(Type.String(), {
                description: "Exact argv tokens to pass to the CLI executable (no shell interpolation).",
              }),
              cwd: Type.Optional(Type.String({ description: "Optional working directory override." })),
              timeoutMs: Type.Optional(Type.Number({ description: "Optional timeout in ms (2000-300000)." })),
              useJsonFlag: Type.Optional(
                Type.Boolean({ description: "Auto-append the kit's configured JSON flag if present." }),
              ),
            }),
            async execute(_id, params, toolSignal) {
              const args = Array.isArray(params.args) ? params.args.map((a) => String(a)) : [];
              return runArgs(args, {
                cwd: typeof params.cwd === "string" ? params.cwd : undefined,
                timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
                appendJsonFlag: params.useJsonFlag === true,
                signal: toolSignal,
              });
            },
          }),
        );
      }
    }

    // 3. 只读帮助工具 cli__<id>__help（始终允许，便于模型按需查子命令参数而不占常驻上下文）
    const helpToolName = `cli__${kitSlug}__help`;
    if (!usedNames.has(helpToolName)) {
      usedNames.add(helpToolName);
      out.push(
        defineTool({
          name: helpToolName,
          label: `${kit.name} · 查看帮助`,
          description: `Inspect --help usage of "${kit.name}" CLI or a specific subcommand (read-only).`,
          parameters: Type.Object({
            subcommand: Type.Optional(
              Type.Array(Type.String(), {
                description: "Optional subcommand path tokens before --help, e.g. ['render'].",
              }),
            ),
          }),
          async execute(_id, params, toolSignal) {
            const sub = Array.isArray(params.subcommand) ? params.subcommand.map((s) => String(s)) : [];
            return runArgs([...sub, "--help"], {
              timeoutMs: 12_000,
              signal: toolSignal,
            });
          },
        }),
      );
    }
  }

  return out;
}
