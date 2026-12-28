/**
 * @calcite/copilot/subagents —— 子智能体专用受控工作区文件与命令工具（绝对不挂载给前台 AI 助手本体）。
 *
 * 安全红线：
 * - 所有读写路径经 `resolveWithin(workspaceReal, target)` + 符号链接真路径核验；
 * - 硬拦截 `.git/`、`.calcite/`（保护图谱、配置与锁文件）、`auth.json`、`models-store.json`；
 * - `readonly` 档位仅暴露只读检索工具；`builder` / `all` 档位开放精准编辑、写文件与超时受限命令执行；
 * - 实时追踪 `changedFiles` 集合以便前端气泡直观审计并支持一键跳转编辑器查看。
 */
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { assertSafeRelativePath, resolveWithin } from "@calcite/contract";
import type { AssistantSubagentToolProfile } from "./assistant-agent-store.ts";

const MAX_READ_BYTES = 128 * 1024;
const MAX_WRITE_BYTES = 512 * 1024;
const MAX_SEARCH_MATCHES = 60;
const MAX_CMD_OUTPUT_BYTES = 32 * 1024;
const MAX_CMD_TIMEOUT_MS = 60_000;

const SKIP_DIRS = new Set([".git", "node_modules", ".calcite-work", "dist", "release", "coverage"]);
const FORBIDDEN_WRITE_RE = /(?:^|\/)(?:\.git|\.calcite|auth\.json|models-store\.json|daemon\.lock)(?:\/|$)/i;
const FORBIDDEN_READ_RE = /(?:^|\/)(?:\.git|auth\.json|models-store\.json|\.env(?:\.[^/]*)?)(?:\/|$)/i;
const FORBIDDEN_CMD_RE =
  /\bgit\s+push\b|\brm\s+-rf\s+\/|\bformat\s+[a-z]:|\bshutdown\b|\.calcite[\\/](?:agent|graphs)|(?:^|[\s"'/\\])(?:\.env(?:\.|$)|auth\.json|models-store\.json|\.git[\\/]config)/i;

function textOut(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], details: {} };
}

function errOut(message: string) {
  return { content: [{ type: "text" as const, text: `ERROR: ${message}` }], details: {} };
}

function resolveWorkspaceTarget(
  workspaceDir: string,
  rawRelPath: string,
  mode: "read" | "write",
): { ok: true; absPath: string; relPath: string } | { ok: false; error: string } {
  const norm = rawRelPath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm || norm === ".") {
    if (mode === "read") return { ok: true, absPath: resolve(workspaceDir), relPath: "" };
    return { ok: false, error: "路径不能为空" };
  }
  try {
    assertSafeRelativePath(norm, "path");
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (mode === "write" && FORBIDDEN_WRITE_RE.test(norm)) {
    return {
      ok: false,
      error: `安全拦截：子智能体禁止写入受保护目录或敏感文件（${norm}）。图谱与 .calcite/ 内部元数据请交由主助手提案或图流管理。`,
    };
  }
  if (mode === "read" && FORBIDDEN_READ_RE.test(norm)) {
    return { ok: false, error: `安全拦截：禁止读取敏感凭据或 .git 内部文件（${norm}）` };
  }
  const rootReal = existsSync(workspaceDir) ? realpathSync(workspaceDir) : resolve(workspaceDir);
  let candidate: string;
  try {
    candidate = resolveWithin(rootReal, norm);
  } catch {
    return { ok: false, error: `路径越界：${norm} 超出工作区根目录` };
  }
  // 验证最近存在的祖先目录真路径，防御符号链接逃逸
  let probe = candidate;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const realProbe = realpathSync(probe);
    if (realProbe !== rootReal) resolveWithin(rootReal, realProbe);
  } catch {
    return { ok: false, error: `符号链接越界：${norm} 指向工作区外部` };
  }
  return { ok: true, absPath: candidate, relPath: norm };
}

function walkFilesForSearch(
  rootDir: string,
  startDir: string,
  queryLower: string,
  matches: Array<{ path: string; line: number; text: string }>,
): void {
  if (matches.length >= MAX_SEARCH_MATCHES) return;
  let entries;
  try {
    entries = readdirSync(startDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (matches.length >= MAX_SEARCH_MATCHES) return;
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      walkFilesForSearch(rootDir, join(startDir, ent.name), queryLower, matches);
      continue;
    }
    if (!ent.isFile()) continue;
    const abs = join(startDir, ent.name);
    const rel = relative(rootDir, abs).replace(/\\/g, "/");
    if (FORBIDDEN_READ_RE.test(rel)) continue;
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (st.size > 256 * 1024) continue;
    let buf: Buffer;
    try {
      buf = readFileSync(abs);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    const lines = buf.toString("utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i]!.toLowerCase().includes(queryLower)) {
        matches.push({ path: rel, line: i + 1, text: lines[i]!.trim().slice(0, 200) });
        if (matches.length >= MAX_SEARCH_MATCHES) return;
      }
    }
  }
}

export interface SubagentWorkspaceToolKit {
  tools: ToolDefinition[];
  changedFiles: Set<string>;
}

/** 根据子智能体工具档位构造严格受限的工作区工具集。 */
export function buildSubagentWorkspaceTools(opts: {
  workspaceDir: string;
  toolProfile: AssistantSubagentToolProfile;
  signal?: AbortSignal;
  onBeforeWrite?: (relPath: string, absPath: string) => void;
}): SubagentWorkspaceToolKit {
  const { workspaceDir, toolProfile, signal, onBeforeWrite } = opts;
  const changedFiles = new Set<string>();

  const listDir = defineTool({
    name: "subagent_list_dir",
    label: "浏览工作区目录",
    description: "列出工作区相对目录下的子目录与文件（只读，最多返回 120 项）。",
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: "相对工作区路径，省略表示根目录" })),
    }),
    async execute(_id, params) {
      const target = resolveWorkspaceTarget(workspaceDir, params.path ?? "", "read");
      if (!target.ok) return errOut(target.error);
      if (!existsSync(target.absPath)) return errOut(`目录不存在：${target.relPath || "."}`);
      try {
        const entries = readdirSync(target.absPath, { withFileTypes: true })
          .filter((e) => !SKIP_DIRS.has(e.name))
          .slice(0, 120)
          .map((e) => ({ name: e.name, type: e.isDirectory() ? "dir" : "file" }));
        return textOut({ path: target.relPath || ".", entries });
      } catch (err) {
        return errOut(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const readFile = defineTool({
    name: "subagent_read_file",
    label: "读取工作区文件",
    description: "读取工作区内的文本文件（支持按行区间 startLine..endLine 分段读取，单次上限 128KB）。",
    parameters: Type.Object({
      path: Type.String({ description: "工作区相对文件路径" }),
      startLine: Type.Optional(Type.Integer({ minimum: 1 })),
      endLine: Type.Optional(Type.Integer({ minimum: 1 })),
    }),
    async execute(_id, params) {
      const target = resolveWorkspaceTarget(workspaceDir, params.path, "read");
      if (!target.ok) return errOut(target.error);
      if (!existsSync(target.absPath)) return errOut(`文件不存在：${target.relPath}`);
      try {
        const st = statSync(target.absPath);
        if (!st.isFile()) return errOut(`目标不是文件：${target.relPath}`);
        const raw = readFileSync(target.absPath);
        if (raw.includes(0)) return errOut(`检测到二进制文件，请使用文档解析工具或检查扩展名：${target.relPath}`);
        const text = raw.subarray(0, MAX_READ_BYTES).toString("utf8");
        const lines = text.split(/\r?\n/);
        const start = Math.max(1, params.startLine ?? 1);
        const end = Math.min(lines.length, params.endLine ?? lines.length);
        const slice = lines.slice(start - 1, end).join("\n");
        return textOut({
          path: target.relPath,
          totalLines: lines.length,
          startLine: start,
          endLine: end,
          truncated: raw.length > MAX_READ_BYTES,
          content: slice,
        });
      } catch (err) {
        return errOut(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const searchFiles = defineTool({
    name: "subagent_search_files",
    label: "检索工作区文本",
    description: "在工作区文本文件中按关键字检索匹配行（忽略大小写，最多返回 60 条）。",
    parameters: Type.Object({
      query: Type.String({ minLength: 1, description: "搜索关键词" }),
      subpath: Type.Optional(Type.String({ description: "限定相对子目录，可选" })),
    }),
    async execute(_id, params) {
      const q = params.query.trim();
      if (!q) return errOut("query 不能为空");
      const target = resolveWorkspaceTarget(workspaceDir, params.subpath ?? "", "read");
      if (!target.ok) return errOut(target.error);
      if (!existsSync(target.absPath)) return errOut(`目录不存在：${target.relPath || "."}`);
      const matches: Array<{ path: string; line: number; text: string }> = [];
      walkFilesForSearch(resolve(workspaceDir), target.absPath, q.toLowerCase(), matches);
      return textOut({ query: q, count: matches.length, truncated: matches.length >= MAX_SEARCH_MATCHES, matches });
    },
  });

  const fileStat = defineTool({
    name: "subagent_file_stat",
    label: "查看文件元信息",
    description: "检查工作区路径是否存在、类型、字节大小与修改时间。",
    parameters: Type.Object({
      path: Type.String({ description: "工作区相对路径" }),
    }),
    async execute(_id, params) {
      const target = resolveWorkspaceTarget(workspaceDir, params.path, "read");
      if (!target.ok) return errOut(target.error);
      if (!existsSync(target.absPath)) return textOut({ path: target.relPath, exists: false });
      const st = statSync(target.absPath);
      return textOut({
        path: target.relPath,
        exists: true,
        kind: st.isDirectory() ? "dir" : "file",
        sizeBytes: st.size,
        mtimeMs: Math.round(st.mtimeMs),
      });
    },
  });

  const tools: ToolDefinition[] = [listDir, readFile, searchFiles, fileStat];

  if (toolProfile === "readonly") {
    return { tools, changedFiles };
  }

  // ── 仅 builder / all 档位子智能体开放以下受控写入与验证命令工具 ──
  const writeFile = defineTool({
    name: "subagent_write_file",
    label: "创建或覆写工作区文件",
    description: "在工作区沙箱内创建新文件或原子覆写文件内容（严禁写入 .calcite/ 或 .git/）。",
    parameters: Type.Object({
      path: Type.String({ description: "工作区相对文件路径" }),
      content: Type.String({ description: "完整 UTF-8 文本内容" }),
    }),
    async execute(_id, params) {
      const target = resolveWorkspaceTarget(workspaceDir, params.path, "write");
      if (!target.ok) return errOut(target.error);
      const bytes = Buffer.byteLength(params.content, "utf8");
      if (bytes > MAX_WRITE_BYTES) return errOut(`写入体积超限（${bytes}B > ${MAX_WRITE_BYTES}B）`);
      try {
        onBeforeWrite?.(target.relPath, target.absPath);
        mkdirSync(dirname(target.absPath), { recursive: true });
        const tmp = `${target.absPath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
        writeFileSync(tmp, params.content, "utf8");
        renameSync(tmp, target.absPath);
        changedFiles.add(target.relPath);
        return textOut({ ok: true, path: target.relPath, bytes });
      } catch (err) {
        try {
          rmSync(`${target.absPath}.tmp`, { force: true });
        } catch {
          /* ignore */
        }
        return errOut(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const editFile = defineTool({
    name: "subagent_edit_file",
    label: "精准替换工作区文件片段",
    description: "按精确文本匹配替换工作区文件中的指定片段（优先于整文件覆写）。",
    parameters: Type.Object({
      path: Type.String({ description: "工作区相对文件路径" }),
      target: Type.String({ minLength: 1, description: "待替换的精确原文片段" }),
      replacement: Type.String({ description: "替换后的新文本" }),
      replaceAll: Type.Optional(Type.Boolean({ description: "是否替换全部匹配，默认 false（要求唯一匹配）" })),
    }),
    async execute(_id, params) {
      const resolved = resolveWorkspaceTarget(workspaceDir, params.path, "write");
      if (!resolved.ok) return errOut(resolved.error);
      if (!existsSync(resolved.absPath)) return errOut(`文件不存在：${resolved.relPath}`);
      try {
        const current = readFileSync(resolved.absPath, "utf8");
        const firstIdx = current.indexOf(params.target);
        if (firstIdx < 0) return errOut(`未找到待替换片段（path=${resolved.relPath}）`);
        if (!params.replaceAll && current.indexOf(params.target, firstIdx + params.target.length) >= 0) {
          return errOut("匹配到多处相同文本，请提供更多上下文行或传入 replaceAll=true");
        }
        const next = params.replaceAll
          ? current.split(params.target).join(params.replacement)
          : current.slice(0, firstIdx) + params.replacement + current.slice(firstIdx + params.target.length);
        onBeforeWrite?.(resolved.relPath, resolved.absPath);
        const tmp = `${resolved.absPath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
        writeFileSync(tmp, next, "utf8");
        renameSync(tmp, resolved.absPath);
        changedFiles.add(resolved.relPath);
        return textOut({ ok: true, path: resolved.relPath, bytes: Buffer.byteLength(next, "utf8") });
      } catch (err) {
        return errOut(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const runCommand = defineTool({
    name: "subagent_run_command",
    label: "在工作区执行受控验证命令",
    description: "在工作区根目录执行轻量构建、测试或只读检查命令（上限 60s，严禁 git push 或高危破坏指令）。",
    parameters: Type.Object({
      command: Type.String({ minLength: 1, description: "要执行的命令行" }),
      timeoutMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: MAX_CMD_TIMEOUT_MS })),
    }),
    async execute(_id, params) {
      const cmd = params.command.trim();
      if (!cmd) return errOut("command 不能为空");
      if (FORBIDDEN_CMD_RE.test(cmd)) {
        return errOut("安全拦截：禁止在子智能体中执行 git push、系统破坏或访问 .calcite/agent 的命令");
      }
      const timeout = Math.min(MAX_CMD_TIMEOUT_MS, Math.max(1_000, params.timeoutMs ?? 20_000));
      const isWin = process.platform === "win32";
      const shellBin = isWin ? "powershell.exe" : "/bin/sh";
      const shellArgs = isWin ? ["-NoProfile", "-Command", cmd] : ["-c", cmd];
      return new Promise<ReturnType<typeof textOut>>((resolveRes) => {
        execFile(
          shellBin,
          shellArgs,
          { cwd: workspaceDir, timeout, maxBuffer: 2 * 1024 * 1024, signal, windowsHide: true },
          (err, stdout, stderr) => {
            const out = (stdout ?? "").slice(0, MAX_CMD_OUTPUT_BYTES);
            const errText = (stderr ?? "").slice(0, MAX_CMD_OUTPUT_BYTES);
            const exitCode = err && typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : err ? 1 : 0;
            resolveRes(textOut({ ok: !err, exitCode, stdout: out, stderr: errText }));
          },
        );
      });
    },
  });

  tools.push(writeFile, editFile, runCommand);
  return { tools, changedFiles };
}
