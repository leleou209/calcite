/**
 * @calcite/workbench —— 文件背书代码节点（JS/TS & Python 工作区模块）模板与类型存根。
 *
 * 用于从画布代码节点一键生成工作区模块文件，直接享受 Monaco + 后台 LSP（TS LanguageService / Pyright / Ruff）
 * 的完整类型提示、跨文件跳转定义与工作区依赖库（node_modules / .venv）补全。
 */

export const CALCITE_NODE_DTS_PATH = "nodes/_calcite-node.d.ts";

export const CALCITE_NODE_DTS_CONTENT = `/**
 * Calcite 文件背书代码节点（builtin:script-js）工作区类型声明。
 * 由方解石自动生成，供 Monaco + TypeScript LSP 提供跨文件补全与类型检查。
 */
export interface CalciteMediaAttachment {
  uri: string;
  mimeType?: string;
  name?: string;
  kind?: string;
}

export interface CalciteNodeOutput {
  content?: string;
  outputs?: Record<string, string | { content: string; attachments?: CalciteMediaAttachment[] }>;
  portOutputs?: Record<string, string | { content: string; attachments?: CalciteMediaAttachment[] }>;
  route?: string;
  verdict?: "PASS" | "REJECT";
  reason?: string;
  statePatch?: Record<string, unknown>;
  attachments?: CalciteMediaAttachment[];
}

export interface CalciteNodeContext {
  readonly input: unknown;
  readonly inputs: Record<string, unknown> & {
    text: string;
    json: unknown;
    ports: Record<string, string[]>;
    attachments: CalciteMediaAttachment[];
  };
  readonly text: string;
  readonly ports: Record<string, string[]>;
  readonly attachments: CalciteMediaAttachment[];
  readonly blackboard: Record<string, unknown>;
  readonly cwd: string;
  readonly workspaceDir: string;
  readonly nodeUid: string;
  readonly entry: number;
  readFile(relPath: string): string;
  writeFile(relPath: string, content: string): boolean;
  listDir(relPath?: string): string[];
  exists(relPath: string): boolean;
  stat(relPath: string): { isFile: boolean; isDirectory: boolean; size: number; mtimeMs: number };
  mkdir(relPath: string): boolean;
  deleteFile(relPath: string, opts?: { recursive?: boolean }): boolean;
}
`;

export function sanitizeNodeFileSlug(nodeUid: string | undefined): string {
  const raw = String(nodeUid ?? "node").trim().replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return raw || "node";
}

export function defaultEntryFileForScriptNode(
  nodeUid: string | undefined,
  runtime: "js" | "python",
): string {
  const slug = sanitizeNodeFileSlug(nodeUid);
  return runtime === "python" ? `nodes/${slug}.py` : `nodes/${slug}.ts`;
}

export function buildJsModuleStarter(nodeUid: string | undefined, existingCode?: string): string {
  const body = (existingCode ?? "").trim();
  const indented = body
    ? body
        .split(/\r?\n/)
        .map((line) => `  ${line}`)
        .join("\n")
    : [
        "  const raw = typeof ctx.input === \"string\" ? ctx.input : JSON.stringify(ctx.input ?? \"\");",
        "  return { content: raw, outputs: { out: raw } };",
      ].join("\n");

  return [
    `import type { CalciteNodeContext, CalciteNodeOutput } from "./_calcite-node.d.ts";`,
    "",
    `/**`,
    ` * 方解石代码节点模块：${nodeUid || "script"}`,
    ` * - 支持直接 import 同文件夹下的兄弟模块（如 import { helper } from "./shared.ts"）与工作区 node_modules 依赖库；`,
    ` * - 可同时 export 普通辅助函数供其它节点直接复用。`,
    ` */`,
    `export default async function run(ctx: CalciteNodeContext): Promise<CalciteNodeOutput | string | unknown> {`,
    ...(body ? ["  const { input, inputs, text } = ctx;"] : []),
    indented,
    `}`,
    "",
  ].join("\n");
}

export function buildPyModuleStarter(nodeUid: string | undefined, existingCode?: string): string {
  const trimmed = (existingCode ?? "").trim();
  if (trimmed) {
    return `${trimmed}\n`;
  }
  return [
    `"""方解石 Python 代码节点模块：${nodeUid || "script"}`,
    `支持直接 import 同文件夹兄弟 .py 模块与工作区 .venv 安装的第三方库。`,
    `"""`,
    `from calcite_io import read_inputs, write_outputs`,
    "",
    "",
    `def run(inputs: dict):`,
    `    text = str(inputs.get("text", ""))`,
    `    return {"content": text, "outputs": {"out": text}}`,
    "",
    "",
    `if __name__ == "__main__":`,
    `    res = run(read_inputs())`,
    `    write_outputs(res.get("outputs"), content=res.get("content"))`,
    "",
  ].join("\n");
}
