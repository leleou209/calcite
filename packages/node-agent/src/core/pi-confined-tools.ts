/**
 * @calcite/node-agent v2 —— 受 PathSandbox 强制围栏保护的 Pi 内置工具定义集（拆自 pi-executor-v2.ts）。
 */
import {
  constants as fsConstants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import {
  access as fsAccess,
  mkdir as fsMkdir,
  open as fsOpen,
  readdir as fsReaddir,
  readFile as fsReadFile,
  stat as fsStat,
  writeFile as fsWriteFile,
} from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { Type } from "typebox";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createLocalBashOperations,
  createLocalPowerShellOperations,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  detectSupportedImageMimeTypeFromFile,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  resolveEffectiveToolAiPrompt,
  type ToolMetadataOverride,
} from "@calcite/contract";
import { getActiveSubprocessProxyEnv } from "../network-proxy.ts";
import { PathSandbox, SandboxAccessError } from "../path-sandbox.ts";
import { stripHumanNoteFromToolDescription } from "../tools-pipeline/guardrails.ts";

async function* readSafeFileChunks(safePath: string, signal?: AbortSignal): AsyncIterable<Uint8Array> {
  const handle = await fsOpen(safePath, "r");
  try {
    const stats = await handle.stat();
    const end = stats.isFile() && stats.size > 0 ? stats.size - 1 : undefined;
    for await (const chunk of handle.createReadStream({ end, autoClose: false })) {
      if (signal?.aborted) break;
      yield chunk as Uint8Array;
    }
  } finally {
    await handle.close();
  }
}

function globToRegExp(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  let re = "^";
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i]!;
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += "$";
  const ignoreCase = norm === norm.toLowerCase();
  return new RegExp(re, ignoreCase ? "i" : undefined);
}

function isForbiddenDirName(name: string): boolean {
  const low = name.replace(/[. ]+$/, "").toLowerCase();
  return low === ".calcite" || low === ".git";
}

const CONFINED_GREP_DEFAULT_LIMIT = 100;
const CONFINED_GREP_MAX_BYTES = 50 * 1024;
const CONFINED_GREP_MAX_LINE_LENGTH = 500;
const CONFINED_GREP_MAX_FILE_BYTES = 5 * 1024 * 1024;

function truncateGrepLine(line: string): { text: string; truncated: boolean } {
  if (line.length <= CONFINED_GREP_MAX_LINE_LENGTH) return { text: line, truncated: false };
  return { text: `${line.slice(0, CONFINED_GREP_MAX_LINE_LENGTH)}... [truncated]`, truncated: true };
}

function buildGlobFilter(glob: string | undefined): ((relPosix: string, fileName: string) => boolean) | null {
  if (!glob || !glob.trim()) return null;
  let raw = glob.trim();
  let negated = false;
  if (raw.startsWith("!")) {
    negated = true;
    raw = raw.slice(1);
  }
  const normalized = raw.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!normalized) return null;
  const hasSlash = normalized.includes("/");
  const re = globToRegExp(normalized);
  return (relPosix: string, fileName: string) => {
    const matched = re.test(hasSlash ? relPosix : fileName);
    return negated ? !matched : matched;
  };
}

function createConfinedGrepToolDefinition(
  cwd: string,
  sandbox: PathSandbox,
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined,
): ToolDefinition {
  const grepSchema = Type.Object({
    pattern: Type.String({ description: "Search pattern (regex or literal string)" }),
    path: Type.Optional(Type.String({ description: "Directory or file to search (default: current directory)" })),
    glob: Type.Optional(
      Type.String({
        description:
          "Filter files by glob pattern relative to path, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth",
      }),
    ),
    ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default: false)" })),
    literal: Type.Optional(Type.Boolean({ description: "Treat pattern as literal string instead of regex (default: false)" })),
    context: Type.Optional(Type.Number({ description: "Number of lines to show before and after each match (default: 0)" })),
    limit: Type.Optional(Type.Number({ description: "Maximum number of matches to return (default: 100)" })),
  });

  return defineTool({
    name: "grep",
    label: "grep",
    description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers. Output is truncated to ${CONFINED_GREP_DEFAULT_LIMIT} matches or ${CONFINED_GREP_MAX_BYTES / 1024}KB (whichever is hit first). Long lines are truncated to ${CONFINED_GREP_MAX_LINE_LENGTH} chars.`,
    promptSnippet: "Search file contents for patterns",
    parameters: grepSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) throw new Error("Operation aborted");
      const rawDir = (params.path || ".").trim();
      let searchPath: string;
      if (rawDir.startsWith("mount://")) {
        const resolved = resolveMountUri?.(rawDir, "read");
        if (!resolved) {
          throw new SandboxAccessError("SANDBOX_OUTSIDE_ROOT", rawDir, `安全围栏拦截：无法解析挂载路径（${rawDir}）`);
        }
        searchPath = resolved;
      } else {
        searchPath = resolve(ctx?.cwd || cwd, rawDir);
      }
      const safeSearch = sandbox.assertPath(searchPath, "read");

      let rootStat: ReturnType<typeof statSync>;
      try {
        rootStat = statSync(safeSearch);
      } catch {
        throw new Error(`Path not found: ${safeSearch}`);
      }

      const ignoreCase = params.ignoreCase === true;
      const literal = params.literal === true;
      const contextValue =
        typeof params.context === "number" && Number.isFinite(params.context) && params.context > 0
          ? Math.min(Math.floor(params.context), 50)
          : 0;
      const effectiveLimit =
        typeof params.limit === "number" && Number.isFinite(params.limit) && params.limit > 0
          ? Math.max(1, Math.floor(params.limit))
          : CONFINED_GREP_DEFAULT_LIMIT;

      let lineMatches: (line: string) => boolean;
      if (literal) {
        const needle = ignoreCase ? params.pattern.toLowerCase() : params.pattern;
        lineMatches = ignoreCase
          ? (line) => line.toLowerCase().includes(needle)
          : (line) => line.includes(needle);
      } else {
        let re: RegExp;
        try {
          re = new RegExp(params.pattern, ignoreCase ? "i" : "");
        } catch (err) {
          throw new Error(`Invalid regex pattern: ${(err as Error).message}`);
        }
        lineMatches = (line) => re.test(line);
      }

      const globFilter = buildGlobFilter(params.glob);
      const isDir = rootStat.isDirectory();

      let matchCount = 0;
      let matchLimitReached = false;
      let linesTruncated = false;
      let bytesTruncated = false;
      let outputBytes = 0;
      const outputLines: string[] = [];

      const searchFile = (safeFile: string, displayPath: string): void => {
        if (signal?.aborted) throw new Error("Operation aborted");
        if (matchLimitReached) return;

        let st: ReturnType<typeof statSync>;
        try {
          st = statSync(safeFile);
        } catch {
          return;
        }
        if (!st.isFile() || st.size > CONFINED_GREP_MAX_FILE_BYTES) return;

        let buf: Buffer;
        try {
          buf = readFileSync(safeFile);
        } catch {
          return;
        }
        // 跳过含 NUL 字节的二进制文件
        const probeLen = Math.min(buf.length, 8192);
        for (let i = 0; i < probeLen; i += 1) {
          if (buf[i] === 0) return;
        }

        const lines = buf.toString("utf8").split("\n");
        const matchedSet = new Set<number>();
        for (let idx = 0; idx < lines.length; idx += 1) {
          const rawLine = lines[idx]!.replace(/\r$/, "");
          if (!lineMatches(rawLine)) continue;
          if (matchCount < effectiveLimit) {
            matchedSet.add(idx);
            matchCount += 1;
          } else {
            matchLimitReached = true;
            break;
          }
        }
        if (matchedSet.size === 0) return;

        const emitSet = new Set<number>();
        for (const m of matchedSet) {
          const start = Math.max(0, m - contextValue);
          const end = Math.min(lines.length - 1, m + contextValue);
          for (let j = start; j <= end; j += 1) emitSet.add(j);
        }
        const sortedIdxs = [...emitSet].sort((a, b) => a - b);
        for (const idx of sortedIdxs) {
          const rawLine = lines[idx]!.replace(/\r$/, "");
          const { text: truncatedText, truncated } = truncateGrepLine(rawLine);
          if (truncated) linesTruncated = true;
          const formatted = matchedSet.has(idx)
            ? `${displayPath}:${idx + 1}: ${truncatedText}`
            : `${displayPath}-${idx + 1}- ${truncatedText}`;
          const lineBytes = Buffer.byteLength(formatted, "utf8") + (outputLines.length > 0 ? 1 : 0);
          if (outputBytes + lineBytes <= CONFINED_GREP_MAX_BYTES) {
            outputLines.push(formatted);
            outputBytes += lineBytes;
          } else {
            bytesTruncated = true;
          }
        }
      };

      if (!isDir) {
        const fileName = basename(safeSearch);
        if (!globFilter || globFilter(fileName, fileName)) {
          searchFile(safeSearch, fileName);
        }
      } else {
        const visitedDirs = new Set<string>([safeSearch.toLowerCase()]);
        const walk = (dir: string, relPrefix: string): void => {
          if (signal?.aborted) throw new Error("Operation aborted");
          if (matchLimitReached) return;
          let entries: string[];
          try {
            entries = readdirSync(dir);
          } catch {
            return;
          }
          entries.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
          for (const entry of entries) {
            if (signal?.aborted) throw new Error("Operation aborted");
            if (matchLimitReached) return;
            if (isForbiddenDirName(entry) || entry === "node_modules") continue;
            const fullPath = join(dir, entry);
            let safeEntry: string;
            try {
              safeEntry = sandbox.assertPath(fullPath, "read");
            } catch {
              continue;
            }
            let lst: ReturnType<typeof lstatSync>;
            try {
              lst = lstatSync(fullPath);
            } catch {
              continue;
            }
            let targetStat: ReturnType<typeof statSync>;
            if (lst.isSymbolicLink()) {
              try {
                targetStat = statSync(safeEntry);
              } catch {
                continue;
              }
            } else {
              targetStat = lst;
            }
            const relPosix = relPrefix ? `${relPrefix}/${entry}` : entry;
            if (targetStat.isDirectory()) {
              const key = safeEntry.toLowerCase();
              if (!visitedDirs.has(key)) {
                visitedDirs.add(key);
                walk(safeEntry, relPosix);
              }
            } else if (targetStat.isFile()) {
              if (!globFilter || globFilter(relPosix, entry)) {
                searchFile(safeEntry, relPosix);
              }
            }
          }
        };
        walk(safeSearch, "");
      }

      if (matchCount === 0) {
        return { content: [{ type: "text", text: "No matches found" }], details: undefined };
      }

      let output = outputLines.join("\n");
      const notices: string[] = [];
      const details: Record<string, unknown> = {};
      if (matchLimitReached) {
        notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
        details.matchLimitReached = effectiveLimit;
      }
      if (bytesTruncated) {
        notices.push(`${CONFINED_GREP_MAX_BYTES / 1024}KB limit reached`);
      }
      if (linesTruncated) {
        notices.push(`Some lines truncated to ${CONFINED_GREP_MAX_LINE_LENGTH} chars`);
        details.linesTruncated = true;
      }
      if (notices.length > 0) {
        output += `\n\n[${notices.join(". ")}]`;
      }
      return {
        content: [{ type: "text", text: output }],
        details: Object.keys(details).length > 0 ? details : undefined,
      };
    },
  });
}

export interface ConfinedPiToolsOptions {
  /** 解析 `mount://<alias>/<relPath>` URI 为宿主机真实路径（随后仍经 PathSandbox 严格校验）。 */
  resolveMountUri?: (uri: string, mode?: "read" | "write") => string | undefined;
  /** 全局工具仓库双通道覆写（仅注入 aiPrompt）。 */
  globalToolOverrides?: Record<string, ToolMetadataOverride>;
  /** 节点级 AI 工具提示词覆写。 */
  nodeToolOverrides?: Record<string, string>;
}

/**
 * W23-1：构造受 PathSandbox 强制围栏保护的 Pi 内置工具定义集。
 * 供 `PiNodeExecutorV2`（配合 `noTools: "builtin"`）与安全单元测试直接复用。
 */
export function createConfinedPiTools(
  cwd: string,
  toolNames: readonly string[],
  sandbox: PathSandbox,
  opts?: ConfinedPiToolsOptions,
): ToolDefinition[] {
  const wanted = new Set(toolNames);
  const defs: ToolDefinition[] = [];
  const resolveMountUri = opts?.resolveMountUri;

  const rewriteMountParam = <T extends Record<string, unknown>>(
    params: T,
    mode: "read" | "write",
  ): T => {
    const raw = typeof params?.path === "string" ? params.path.trim() : "";
    if (!raw.startsWith("mount://")) return params;
    const resolved = resolveMountUri?.(raw, mode);
    if (!resolved) {
      throw new SandboxAccessError("SANDBOX_OUTSIDE_ROOT", raw, `安全围栏拦截：无法解析挂载路径（${raw}）`);
    }
    const safe = sandbox.assertPath(resolved, mode);
    return { ...params, path: safe };
  };

  if (wanted.has("read")) {
    const baseRead = createReadToolDefinition(cwd, {
      operations: {
        access: async (absolutePath) => {
          const safe = sandbox.assertPath(absolutePath, "read");
          await fsAccess(safe, fsConstants.R_OK);
        },
        readFile: async (absolutePath) => {
          const safe = sandbox.assertPath(absolutePath, "read");
          return fsReadFile(safe);
        },
        detectImageMimeType: async (absolutePath) => {
          const safe = sandbox.assertPath(absolutePath, "read");
          return detectSupportedImageMimeTypeFromFile(safe);
        },
        createReadStream: (absolutePath, options) => {
          const safe = sandbox.assertPath(absolutePath, "read");
          return readSafeFileChunks(safe, options?.signal);
        },
      },
    });
    const wrappedReadExecute: typeof baseRead.execute = async (toolCallId, params, signal, onUpdate, ctx) => {
      const rewritten = rewriteMountParam(params as unknown as Record<string, unknown>, "read");
      return baseRead.execute(toolCallId, rewritten as unknown as typeof params, signal, onUpdate, ctx);
    };
    defs.push({
      ...baseRead,
      execute: wrappedReadExecute,
    } as unknown as ToolDefinition);
  }

  if (wanted.has("write")) {
    const baseWrite = createWriteToolDefinition(cwd, {
      operations: {
        mkdir: async (dir) => {
          const safeDir = sandbox.assertPath(dir, "write");
          await fsMkdir(safeDir, { recursive: true });
        },
        writeFile: async (absolutePath, content) => {
          const safe = sandbox.assertPath(absolutePath, "write");
          await fsWriteFile(safe, content, "utf8");
        },
      },
    });
    const wrappedWriteExecute: typeof baseWrite.execute = async (toolCallId, params, signal, onUpdate, ctx) => {
      const rewritten = rewriteMountParam(params as unknown as Record<string, unknown>, "write");
      return baseWrite.execute(toolCallId, rewritten as unknown as typeof params, signal, onUpdate, ctx);
    };
    defs.push({
      ...baseWrite,
      execute: wrappedWriteExecute,
    } as unknown as ToolDefinition);
  }

  if (wanted.has("edit")) {
    const baseEdit = createEditToolDefinition(cwd, {
      operations: {
        access: async (absolutePath) => {
          const safeRead = sandbox.assertPath(absolutePath, "read");
          const safeWrite = sandbox.assertPath(safeRead, "write");
          await fsAccess(safeWrite, fsConstants.R_OK | fsConstants.W_OK);
        },
        readFile: async (absolutePath) => {
          const safe = sandbox.assertPath(absolutePath, "read");
          return fsReadFile(safe);
        },
        writeFile: async (absolutePath, content) => {
          const safe = sandbox.assertPath(absolutePath, "write");
          await fsWriteFile(safe, content, "utf8");
        },
      },
    });
    const wrappedEditExecute: typeof baseEdit.execute = async (toolCallId, params, signal, onUpdate, ctx) => {
      const rewritten = rewriteMountParam(params as unknown as Record<string, unknown>, "write");
      const target = typeof rewritten?.path === "string" ? rewritten.path : "";
      if (target) {
        const candidate = resolve(ctx?.cwd || cwd, target);
        sandbox.assertPath(candidate, "read");
        sandbox.assertPath(candidate, "write");
      }
      return baseEdit.execute(toolCallId, rewritten as unknown as typeof params, signal, onUpdate, ctx);
    };
    defs.push({
      ...baseEdit,
      execute: wrappedEditExecute,
    } as unknown as ToolDefinition);
  }

  if (wanted.has("ls")) {
    const baseLs = createLsToolDefinition(cwd, {
      operations: {
        exists: async (absolutePath) => {
          const safe = sandbox.assertPath(absolutePath, "read");
          return existsSync(safe);
        },
        stat: async (absolutePath) => {
          const safe = sandbox.assertPath(absolutePath, "read");
          return fsStat(safe);
        },
        readdir: async (absolutePath) => {
          const safe = sandbox.assertPath(absolutePath, "read");
          const entries = await fsReaddir(safe);
          return entries.filter((entry) => {
            if (isForbiddenDirName(entry)) return false;
            try {
              sandbox.assertPath(join(safe, entry), "read");
              return true;
            } catch {
              return false;
            }
          });
        },
      },
    });
    const wrappedLsExecute: typeof baseLs.execute = async (toolCallId, params, signal, onUpdate, ctx) => {
      const rewritten = rewriteMountParam(params as unknown as Record<string, unknown>, "read");
      return baseLs.execute(toolCallId, rewritten as unknown as typeof params, signal, onUpdate, ctx);
    };
    defs.push({
      ...baseLs,
      execute: wrappedLsExecute,
    } as unknown as ToolDefinition);
  }

  if (wanted.has("find")) {
    const baseFind = createFindToolDefinition(cwd, {
      operations: {
        exists: async (absolutePath) => {
          const safe = sandbox.assertPath(absolutePath, "read");
          return existsSync(safe);
        },
        glob: async (pattern, searchCwd, options) => {
          const safeRoot = sandbox.assertPath(searchCwd, "read");
          const matcher = globToRegExp(pattern);
          const hasSlash = pattern.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").includes("/");
          const ignoreNodeModules = options.ignore.some((ig) => ig.includes("node_modules"));
          const visitedDirs = new Set<string>([safeRoot.toLowerCase()]);
          const results: string[] = [];

          const walk = async (dir: string): Promise<void> => {
            if (results.length >= options.limit) return;
            let entries: import("node:fs").Dirent[];
            try {
              entries = await fsReaddir(dir, { withFileTypes: true });
            } catch {
              return;
            }
            entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
            for (const dirent of entries) {
              if (results.length >= options.limit) return;
              const entry = dirent.name;
              if (isForbiddenDirName(entry)) continue;
              if (ignoreNodeModules && entry === "node_modules") continue;
              const fullPath = join(dir, entry);
              if (dirent.isSymbolicLink()) {
                try {
                  sandbox.assertPath(fullPath, "read");
                } catch {
                  continue;
                }
              }
              const isDir = dirent.isDirectory();
              const relPosix = relative(safeRoot, fullPath).replace(/\\/g, "/");
              const targetToMatch = hasSlash ? relPosix : entry;
              if (matcher.test(targetToMatch)) {
                results.push(isDir ? `${relPosix}/` : relPosix);
              }
              if (isDir) {
                const key = fullPath.toLowerCase();
                if (!visitedDirs.has(key)) {
                  visitedDirs.add(key);
                  await walk(fullPath);
                }
              }
            }
          };

          await walk(safeRoot);
          return results;
        },
      },
    });
    const wrappedFindExecute: typeof baseFind.execute = async (toolCallId, params, signal, onUpdate, ctx) => {
      const rewritten = rewriteMountParam(params as unknown as Record<string, unknown>, "read");
      return baseFind.execute(toolCallId, rewritten as unknown as typeof params, signal, onUpdate, ctx);
    };
    defs.push({
      ...baseFind,
      execute: wrappedFindExecute,
    } as unknown as ToolDefinition);
  }

  if (wanted.has("grep")) {
    defs.push(createConfinedGrepToolDefinition(cwd, sandbox, resolveMountUri));
  }

  if (wanted.has("bash")) {
    const localBash = createLocalBashOperations();
    defs.push(
      createBashToolDefinition(cwd, {
        operations: {
          exec: async (command, execCwd, opts) => {
            const safeCwd = sandbox.assertBashCommand(command, execCwd);
            return localBash.exec(command, safeCwd, {
              ...opts,
              env: {
                ...sandbox.sanitizedEnv(opts.env ?? process.env),
                ...getActiveSubprocessProxyEnv("scripts"),
              },
            });
          },
        },
      }) as unknown as ToolDefinition,
    );
  }

  if (wanted.has("powershell")) {
    const localPs = createLocalPowerShellOperations();
    defs.push(
      createPowerShellToolDefinition(cwd, {
        operations: {
          exec: async (command, execCwd, opts) => {
            const safeCwd = sandbox.assertBashCommand(command, execCwd);
            return localPs.exec(command, safeCwd, {
              ...opts,
              env: {
                ...sandbox.sanitizedEnv(opts.env ?? process.env),
                ...getActiveSubprocessProxyEnv("scripts"),
              },
            });
          },
        },
      }) as unknown as ToolDefinition,
    );
  }

  return defs.map((def) => {
    const effective = resolveEffectiveToolAiPrompt({
      toolKey: def.name,
      defaultPrompt: def.description,
      globalOverrides: opts?.globalToolOverrides,
      nodeOverrides: opts?.nodeToolOverrides,
    });
    const humanNote = opts?.globalToolOverrides?.[def.name]?.humanNote;
    return {
      ...def,
      description: stripHumanNoteFromToolDescription(effective, humanNote),
    };
  });
}
