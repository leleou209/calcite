/**
 * context-files —— W6-3 Markdown 上下文真源读写器。
 *
 * 严格文件名白名单 + `resolveWithin` 防路径穿越：
 * - `project`：仅 `environment.md`（读优先 `.calcite/environment.md`，根目录兜底；写统一落 `.calcite/`）；
 * - `graph`：仅 `goal.md | acceptance.md | constraints.md`；
 * - `node`：仅 `identity.md | instructions.md | memory.md`。
 *
 * 任何非法 scope / 非法文件名 / `..` / 空 graphId / 空 nodeUid 一律 fail-loud 400。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveWithin } from "@calcite/contract";
import { writeFileAtomic } from "@calcite/store";
import { RpcInvalidArgumentError } from "@calcite/rpc";

export type ContextScope = "project" | "graph" | "node";

export interface ContextReadInput {
  scope: ContextScope;
  graphId?: string;
  nodeUid?: string;
  file: string;
}

export interface ContextWriteInput extends ContextReadInput {
  content: string;
}

export interface ContextReadResult {
  /** 相对工作区根目录的展示路径（POSIX 形式）。 */
  path: string;
  exists: boolean;
  content: string;
  updatedAt: number | null;
  /** 不存在时列出实际尝试过的候选路径，避免调用方猜放置位置。 */
  searchedPaths?: string[];
}

export interface ContextWriteResult {
  ok: true;
  path: string;
  updatedAt: number;
}

const PROJECT_FILES = ["environment.md"] as const;
const GRAPH_FILES = ["goal.md", "acceptance.md", "constraints.md"] as const;
const NODE_FILES = ["identity.md", "instructions.md", "memory.md"] as const;

function assertScope(scope: unknown): ContextScope {
  if (scope !== "project" && scope !== "graph" && scope !== "node") {
    throw new RpcInvalidArgumentError(`非法上下文 scope：${String(scope)}（仅允许 project / graph / node）`);
  }
  return scope;
}

function assertFile(scope: ContextScope, file: unknown): string {
  const allowed = scope === "project" ? PROJECT_FILES : scope === "graph" ? GRAPH_FILES : NODE_FILES;
  if (typeof file !== "string" || !allowed.includes(file as never)) {
    throw new RpcInvalidArgumentError(
      `非法上下文文件名：${String(file)}（scope=${scope} 仅允许 ${allowed.join(" / ")}）`,
    );
  }
  return file;
}

function assertId(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new RpcInvalidArgumentError(`${label} 必须是非空字符串`);
  }
  if (value === "." || value === ".." || /[\\/]/.test(value)) {
    throw new RpcInvalidArgumentError(`非法${label}（禁止路径分隔符/穿越）：${JSON.stringify(value)}`);
  }
  return value;
}

interface ResolvedContextPath {
  abs: string;
  display: string;
}

function resolveContextPath(workspaceDir: string, input: ContextReadInput): ResolvedContextPath {
  const scope = assertScope(input.scope);
  const file = assertFile(scope, input.file);

  if (scope === "project") {
    return { abs: join(workspaceDir, ".calcite", "environment.md"), display: ".calcite/environment.md" };
  }

  const graphId = assertId(input.graphId, "graphId");
  if (scope === "graph") {
    const rel = [".calcite", "graphs", graphId, "context", file].join("/");
    try {
      return { abs: resolveWithin(workspaceDir, rel), display: rel };
    } catch {
      throw new RpcInvalidArgumentError(`非法上下文路径：${rel}`);
    }
  }

  const nodeUid = assertId(input.nodeUid, "nodeUid");
  const rel = [".calcite", "graphs", graphId, "nodes", nodeUid, file].join("/");
  try {
    return { abs: resolveWithin(workspaceDir, rel), display: rel };
  } catch {
    throw new RpcInvalidArgumentError(`非法上下文路径：${rel}`);
  }
}

/** 读上下文真源文件（不存在 → `exists:false`，不抛）。 */
export function readContextFile(workspaceDir: string, input: ContextReadInput): ContextReadResult {
  const scope = assertScope(input.scope);
  const file = assertFile(scope, input.file);

  if (scope === "project") {
    const primary = join(workspaceDir, ".calcite", "environment.md");
    const rootFallback = join(workspaceDir, "environment.md");
    const existsPrimary = existsSync(primary);
    const abs = existsPrimary ? primary : existsSync(rootFallback) ? rootFallback : primary;
    const display = abs === rootFallback ? "environment.md" : ".calcite/environment.md";
    if (!existsSync(abs)) {
      return {
        path: ".calcite/environment.md",
        exists: false,
        content: "",
        updatedAt: null,
        searchedPaths: [".calcite/environment.md", "environment.md"],
      };
    }
    return {
      path: display,
      exists: true,
      content: readFileSync(abs, "utf8"),
      updatedAt: statSync(abs).mtimeMs,
    };
  }

  const { abs, display } = resolveContextPath(workspaceDir, { ...input, scope, file });
  if (!existsSync(abs)) {
    return { path: display, exists: false, content: "", updatedAt: null };
  }
  return {
    path: display,
    exists: true,
    content: readFileSync(abs, "utf8"),
    updatedAt: statSync(abs).mtimeMs,
  };
}

/** 原子写上下文真源文件（统一落盘到 `.calcite/` 内，零污染用户仓库根目录）。 */
export function writeContextFile(workspaceDir: string, input: ContextWriteInput): ContextWriteResult {
  if (typeof input.content !== "string") {
    throw new RpcInvalidArgumentError("content 必须是字符串");
  }
  const scope = assertScope(input.scope);
  const file = assertFile(scope, input.file);
  const { abs, display } = resolveContextPath(workspaceDir, { ...input, scope, file });
  writeFileAtomic(abs, input.content);
  return { ok: true, path: display, updatedAt: statSync(abs).mtimeMs };
}

/** 供 run-controller 复用：读取项目环境说明（不存在 / 空白返回 null）。 */
export function readProjectEnvironment(workspaceDir: string): string | null {
  const result = readContextFile(workspaceDir, { scope: "project", file: "environment.md" });
  if (!result.exists) return null;
  const text = result.content.trim();
  return text.length > 0 ? text : null;
}
