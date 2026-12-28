/**
 * @calcite/node-agent v2 —— 文件背书代码节点（JS/TS & Python 工作区模块）运行器。
 *
 * 定位：
 * - 让 `builtin:script-js`（`entryFile`）在隔离 Node 24 子进程中原生加载工作区 `.ts/.mts/.js/.mjs/.cjs` 模块，
 *   直接 `import` 兄弟节点文件与工作区 `node_modules` 第三方库，并保持统一 `{ input, inputs, text, ports, blackboard, ctx }` 契约；
 * - 让 `builtin:script-py` 自动探测工作区 `.venv` 解释器并把工作区模块目录纳入 `PYTHONPATH`（保留 PEP 578 审计护栏）。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  resolveWithin,
  type CompiledNodePlan,
  type MediaAttachment,
  type NodeRequestV2,
  type NodeResultV2,
} from "@calcite/contract";
import { PathSandbox, SandboxAccessError } from "./path-sandbox.ts";
import { getProcessSupervisor, killProcessTreeSync } from "./process-supervisor.ts";

const OUTPUT_CAP_BYTES = 2 * 1024 * 1024;

export interface WorkspaceJsModuleExecParams {
  node: CompiledNodePlan;
  nodeUid: string;
  req: NodeRequestV2;
  cwd: string;
  entryFile: string;
  exportName?: string;
  timeoutMs: number;
  sandbox: PathSandbox;
  env: NodeJS.ProcessEnv;
  agentDir?: string;
  normalizeOutput: (raw: unknown) => NodeResultV2;
}

/** 自动探测工作区虚拟环境 Python 解释器，找不到再回退系统 python/python3。 */
export function resolveWorkspacePythonBin(cwd: string): string {
  const candidates =
    process.platform === "win32"
      ? [
          join(cwd, ".venv", "Scripts", "python.exe"),
          join(cwd, "venv", "Scripts", "python.exe"),
          join(cwd, ".env", "Scripts", "python.exe"),
        ]
      : [
          join(cwd, ".venv", "bin", "python"),
          join(cwd, ".venv", "bin", "python3"),
          join(cwd, "venv", "bin", "python"),
          join(cwd, "venv", "bin", "python3"),
        ];
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      /* ignore stat error */
    }
  }
  return process.platform === "win32" ? "python" : "python3";
}

function appendCapped(chunks: Buffer[], chunk: Buffer, state: { bytes: number }): void {
  if (state.bytes >= OUTPUT_CAP_BYTES) return;
  const remain = OUTPUT_CAP_BYTES - state.bytes;
  if (chunk.length <= remain) {
    chunks.push(chunk);
    state.bytes += chunk.length;
  } else {
    chunks.push(chunk.subarray(0, remain));
    state.bytes = OUTPUT_CAP_BYTES;
  }
}

function buildInputPayload(req: NodeRequestV2, cwd: string, nodeUid: string): Record<string, unknown> {
  const ports: Record<string, string[]> = {};
  for (const [portId, items] of Object.entries(req.portInputs ?? {})) {
    ports[portId] = items.map((item) => item.content);
  }
  let parsedJson: unknown = null;
  try {
    parsedJson = req.input.trim() ? JSON.parse(req.input) : null;
  } catch {
    parsedJson = null;
  }
  const inputs: Record<string, unknown> = {
    text: req.input,
    json: parsedJson,
    ports,
    attachments: req.attachments ?? [],
  };
  for (const [portId, arr] of Object.entries(ports)) {
    if (!(portId in inputs)) {
      inputs[portId] = arr.length === 1 ? arr[0] : arr;
    }
  }
  const portKeys = Object.keys(ports);
  const primaryInput =
    portKeys.length === 1
      ? inputs[portKeys[0]!]
      : req.input;

  return {
    input: primaryInput,
    inputs,
    text: req.input,
    ports,
    attachments: req.attachments ?? [],
    blackboard: Object.fromEntries(
      Object.entries(req.blackboardSlice ?? {}).map(([k, v]) => [k, v.value]),
    ),
    cwd,
    workspaceDir: cwd,
    nodeUid,
    entry: req.entry,
  };
}

function buildNodeModuleRunnerSource(params: {
  entryUrl: string;
  exportName?: string;
  inputFile: string;
  outputFile: string;
  workspaceRoot: string;
  blockedDirs: string[];
}): string {
  return [
    'import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";',
    'import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";',
    `const ENTRY_URL = ${JSON.stringify(params.entryUrl)};`,
    `const EXPORT_NAME = ${JSON.stringify(params.exportName ?? "")};`,
    `const INPUT_FILE = ${JSON.stringify(params.inputFile)};`,
    `const OUTPUT_FILE = ${JSON.stringify(params.outputFile)};`,
    `const WS_ROOT = ${JSON.stringify(params.workspaceRoot)};`,
    `const BLOCKED = ${JSON.stringify(params.blockedDirs)};`,
    'const IS_WIN = process.platform === "win32";',
    'function resolveCanonical(target) {',
    '  const abs = resolve(target);',
    '  const missing = [];',
    '  let cur = abs;',
    '  while (true) {',
    '    let lst;',
    '    try { lst = lstatSync(cur); } catch (err) {',
    '      if (err && err.code === "ENOENT") {',
    '        const parent = dirname(cur);',
    '        if (parent === cur) break;',
    '        missing.unshift(basename(cur));',
    '        cur = parent;',
    '        continue;',
    '      }',
    '      throw err;',
    '    }',
    '    if (lst.isSymbolicLink()) {',
    '      try {',
    '        cur = realpathSync(cur);',
    '      } catch {',
    '        const linkTarget = readlinkSync(cur);',
    '        cur = isAbsolute(linkTarget) ? resolve(linkTarget) : resolve(dirname(cur), linkTarget);',
    '        cur = resolveCanonical(cur);',
    '      }',
    '      break;',
    '    }',
    '    cur = realpathSync(cur);',
    '    break;',
    '  }',
    '  return missing.length > 0 ? join(cur, ...missing) : cur;',
    '}',
    'function norm(p) {',
    '  const real = resolveCanonical(p);',
    '  return IS_WIN ? real.toLowerCase() : real;',
    '}',
    'function hasForbiddenSegment(p) {',
    '  for (const seg of String(p).replace(/\\\\/g, "/").split("/")) {',
    '    if (!seg) continue;',
    '    const stripped = seg.replace(/[. ]+$/, "").toLowerCase();',
    '    if (stripped === ".git" || stripped === ".calcite") return true;',
    '  }',
    '  return false;',
    '}',
    'const WS_REAL = resolveCanonical(WS_ROOT);',
    'const WS_NORM = IS_WIN ? WS_REAL.toLowerCase() : WS_REAL;',
    'const BLOCKED_NORM = BLOCKED.filter(Boolean).map(norm);',
    'function assertWorkspacePath(relPath) {',
    '  const raw = String(relPath ?? "").trim();',
    '  if (raw.includes("\\0")) throw new Error("SANDBOX_PATH_DENIED: 路径含 NUL 字节: " + raw);',
    '  const withoutDrive = IS_WIN ? raw.replace(/^[A-Za-z]:(?=[\\\\/])/, "") : raw;',
    '  if (withoutDrive.includes(":")) throw new Error("SANDBOX_PATH_DENIED: 路径含非法冒号/ADS: " + raw);',
    '  if (hasForbiddenSegment(raw)) throw new Error("SANDBOX_PATH_DENIED: 禁止访问受保护目录: " + raw);',
    '  const abs = resolve(WS_REAL, raw || ".");',
    '  const canonical = resolveCanonical(abs);',
    '  const n = IS_WIN ? canonical.toLowerCase() : canonical;',
    '  if (n !== WS_NORM && !n.startsWith(WS_NORM + sep)) {',
    '    throw new Error("SANDBOX_PATH_DENIED: 越出工作区范围: " + raw);',
    '  }',
    '  const relFromWs = relative(WS_REAL, canonical);',
    '  if (hasForbiddenSegment(relFromWs)) {',
    '    throw new Error("SANDBOX_PATH_DENIED: 禁止访问受保护目录: " + raw);',
    '  }',
    '  for (const b of BLOCKED_NORM) {',
    '    if (n === b || n.startsWith(b + sep)) {',
    '      throw new Error("SANDBOX_PATH_DENIED: 禁止访问受保护目录: " + raw);',
    '    }',
    '  }',
    '  return canonical;',
    '}',
    'function writeOutcome(obj) {',
    '  writeFileSync(OUTPUT_FILE, JSON.stringify(obj), { encoding: "utf8", mode: 0o600 });',
    '}',
    'async function main() {',
    '  const payload = JSON.parse(readFileSync(INPUT_FILE, "utf8"));',
    '  const ctx = Object.assign({}, payload, {',
    '    readFile(relPath) {',
    '      return readFileSync(assertWorkspacePath(relPath), "utf8");',
    '    },',
    '    writeFile(relPath, content) {',
    '      const abs = assertWorkspacePath(relPath);',
    '      mkdirSync(dirname(abs), { recursive: true });',
    '      writeFileSync(abs, String(content ?? ""), "utf8");',
    '      return true;',
    '    },',
    '    listDir(relPath = ".") {',
    '      return readdirSync(assertWorkspacePath(relPath));',
    '    },',
    '    exists(relPath) {',
    '      try { return existsSync(assertWorkspacePath(relPath)); } catch { return false; }',
    '    },',
    '    stat(relPath) {',
    '      const s = statSync(assertWorkspacePath(relPath));',
    '      return { isFile: s.isFile(), isDirectory: s.isDirectory(), size: s.size, mtimeMs: s.mtimeMs };',
    '    },',
    '    mkdir(relPath) {',
    '      mkdirSync(assertWorkspacePath(relPath), { recursive: true });',
    '      return true;',
    '    },',
    '    deleteFile(relPath, opts) {',
    '      rmSync(assertWorkspacePath(relPath), { recursive: Boolean(opts && opts.recursive), force: true });',
    '      return true;',
    '    },',
    '  });',
    '  const mod = await import(ENTRY_URL);',
    '  let fn;',
    '  if (EXPORT_NAME) {',
    '    fn = mod[EXPORT_NAME] ?? (mod.default && typeof mod.default === "object" ? mod.default[EXPORT_NAME] : undefined);',
    '    if (typeof fn !== "function") {',
    '      throw new Error("module_export_not_found: 未在模块中找到导出函数 " + EXPORT_NAME + "（可用导出：" + Object.keys(mod).join(", ") + "）");',
    '    }',
    '  } else {',
    '    fn = typeof mod.default === "function"',
    '      ? mod.default',
    '      : typeof mod.run === "function"',
    '        ? mod.run',
    '        : typeof mod.main === "function"',
    '          ? mod.main',
    '          : mod.default && typeof mod.default.run === "function"',
    '            ? mod.default.run',
    '            : undefined;',
    '    if (typeof fn !== "function") {',
    '      throw new Error("module_entry_not_callable: 模块必须导出 default / run / main 函数（可用导出：" + Object.keys(mod).join(", ") + "）");',
    '    }',
    '  }',
    '  const result = await fn(ctx, payload.inputs, payload.text, payload.input);',
    '  writeOutcome({ ok: true, hasValue: result !== undefined, value: result === undefined ? null : result });',
    '}',
    'main().catch((err) => {',
    '  const msg = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);',
    '  const stack = err && typeof err === "object" && "stack" in err ? String(err.stack) : "";',
    '  try { writeOutcome({ ok: false, error: msg, stack }); } catch {}',
    '  process.exitCode = 1;',
    '});',
  ].join("\n");
}

export async function executeWorkspaceJsModule(
  params: WorkspaceJsModuleExecParams,
): Promise<NodeResultV2> {
  const { nodeUid, req, cwd, entryFile, exportName, timeoutMs, sandbox, env, agentDir, normalizeOutput } = params;
  const cleanEntry = entryFile.trim();
  if (!cleanEntry) {
    return { content: "", error: "script_entry_file_missing" };
  }

  let entryAbs: string;
  try {
    const candidate = resolveWithin(cwd, cleanEntry);
    entryAbs = sandbox.assertPath(candidate, "read");
  } catch (err) {
    const msg = err instanceof SandboxAccessError ? `${err.code}: ${err.message}` : (err as Error).message;
    return { content: "", error: `script_entry_file_denied: ${msg}` };
  }
  if (!existsSync(entryAbs) || !statSync(entryAbs).isFile()) {
    return { content: "", error: `script_entry_file_not_found: ${cleanEntry}` };
  }

  const tempDir = mkdtempSync(join(tmpdir(), "calcite-jsmod-"));
  const inputFile = join(tempDir, "input.json");
  const outputFile = join(tempDir, "output.json");
  const runnerFile = join(tempDir, "runner.mjs");
  const cleanup = (): void => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };

  try {
    const payload = buildInputPayload(req, cwd, nodeUid);
    writeFileSync(inputFile, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });

    const blockedDirs = [
      resolve(join(homedir(), ".calcite", "agent")),
      ...(agentDir ? [resolve(agentDir)] : []),
      resolve(cwd, ".git"),
      resolve(cwd, ".calcite"),
    ];
    writeFileSync(
      runnerFile,
      buildNodeModuleRunnerSource({
        entryUrl: pathToFileURL(entryAbs).href,
        ...(exportName?.trim() ? { exportName: exportName.trim() } : {}),
        inputFile,
        outputFile,
        workspaceRoot: cwd,
        blockedDirs,
      }),
      { encoding: "utf8", mode: 0o600 },
    );

    const childEnv: NodeJS.ProcessEnv = { ...env };
    delete childEnv.CALCITE_AGENT_DIR;
    delete childEnv.PI_AGENT_DIR;
    delete childEnv.PI_CODING_AGENT_DIR;

    const startedAt = Date.now();
    const traceId = randomUUID();
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutState = { bytes: 0 };
    const stderrState = { bytes: 0 };
    let timedOut = false;
    let aborted = false;

    const child: ChildProcess = spawn(process.execPath, [runnerFile], {
      cwd,
      windowsHide: true,
      detached: process.platform !== "win32",
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const unregisterChild = getProcessSupervisor().register(child, {
      kind: "script-js-module",
      label: cleanEntry,
      owner: nodeUid,
      cwd,
    });

    const outcome = await new Promise<NodeResultV2>((resolveRun) => {
      let timer: NodeJS.Timeout | undefined;
      const onAbort = (): void => {
        aborted = true;
        if (child.pid !== undefined) killProcessTreeSync(child.pid);
        else {
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }
      };
      if (req.signal) req.signal.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          if (child.pid !== undefined) killProcessTreeSync(child.pid);
          else {
            try {
              child.kill("SIGKILL");
            } catch {
              /* ignore */
            }
          }
        }, timeoutMs);
        timer.unref?.();
      }

      child.stdout?.on("data", (chunk: Buffer) => appendCapped(stdoutChunks, chunk, stdoutState));
      child.stderr?.on("data", (chunk: Buffer) => appendCapped(stderrChunks, chunk, stderrState));

      const done = (code: number | null, errObj?: Error): void => {
        if (timer) clearTimeout(timer);
        if (req.signal) req.signal.removeEventListener("abort", onAbort);
        unregisterChild();

        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");

        if (aborted) {
          resolveRun({ content: stdout, exitCode: code ?? -1, error: "aborted" });
          return;
        }
        if (timedOut) {
          resolveRun({ content: stdout, exitCode: code ?? -1, error: `script_timeout: ${timeoutMs}ms` });
          return;
        }
        if (errObj) {
          resolveRun({ content: stdout, exitCode: -1, error: `script_spawn_failed: ${errObj.message}` });
          return;
        }

        if (existsSync(outputFile)) {
          try {
            const wire = JSON.parse(readFileSync(outputFile, "utf8")) as {
              ok?: boolean;
              hasValue?: boolean;
              value?: unknown;
              error?: string;
            };
            if (wire.ok) {
              if (!wire.hasValue) {
                resolveRun({ content: stdout.trim(), exitCode: 0, verdict: "PASS", route: "pass" });
                return;
              }
              resolveRun(normalizeOutput(wire.value));
              return;
            }
            resolveRun({
              content: stdout,
              exitCode: code ?? 1,
              error: `script_module_error: ${wire.error || stderr.trim() || "unknown"}`,
            });
            return;
          } catch (parseErr) {
            resolveRun({
              content: stdout,
              exitCode: code ?? 1,
              error: `script_module_output_invalid: ${(parseErr as Error).message}`,
            });
            return;
          }
        }

        if ((code ?? 1) !== 0) {
          const detail = stderr.trim() || stdout.trim() || `exit code ${String(code)}`;
          resolveRun({
            content: stdout,
            exitCode: code ?? 1,
            error: `script_module_failed: ${detail.slice(0, 2000)}`,
          });
          return;
        }
        resolveRun({ content: stdout.trim(), exitCode: 0, verdict: "PASS", route: "pass" });
      };

      child.once("error", (err) => done(-1, err));
      child.once("close", (code) => done(code));
    });

    await req.hooks?.onToolTrace?.({
      traceId,
      runId: "",
      branchId: "",
      nodeUid,
      entry: req.entry,
      toolName: "script_js_module",
      args: { entryFile: cleanEntry, ...(exportName ? { exportName } : {}), cwd },
      startedAt,
      endedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      status: outcome.error ? "error" : "ok",
      ...(outcome.error ? { error: outcome.error } : {}),
      result: { preview: (outcome.content || "").slice(0, 200), exitCode: outcome.exitCode },
    });

    return outcome;
  } finally {
    cleanup();
  }
}

export type { MediaAttachment };
