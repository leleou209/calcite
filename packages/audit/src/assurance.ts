/**
 * @calcite/audit —— AssuranceEvaluator（内核独立四目裁定，specs/03 §4.2）
 *
 * ⚠️ attested ≈ SLSA L1，≠ 语义正确，≠ proof。
 *    它只回答「是否存在独立第三方（四目）用具名验证命令跑通并早于验证时间落盘的产物」，
 *    不对产物内容是否真正满足需求做任何判断。
 *
 * 三档：
 *  - recorded   ：本轮既无真实关联的 ok 工具留痕，也无被引用产物（纯模型自述）；
 *  - correlated ：有关联，但不同时满足四目 4 条充要条件；
 *  - attested   ：四目 + 具名验证命令白名单 + 真实 exitCode===0（测试框架另需 passed>0 && failed===0）
 *                 + 验证时间 >= 被验收产物最后写入时间。
 *
 * 铁律：`read` 工具绝不进入验证命令白名单；自己写产物自己验不构成四目。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AssuranceLevel, ArtifactRef } from "@calcite/contract";
import type { ToolTestResult, ToolTraceLine } from "./tool-trace.ts";

/** 产物索引：以路径为键，提供生产者与写入时间（内核事实，非模型自述）。 */
export interface ArtifactIndexEntry {
  path: string;
  version: number;
  producerNodeUid: string;
  writtenAt: number;
}

export type ArtifactIndex = Record<string, ArtifactIndexEntry>;

/** `evaluate` 的入口留档最小集合（结构上兼容 SlotEntryRecord 的对应字段）。 */
export interface AssuranceEntryInput {
  nodeUid: string;
  entry?: number;
  timestamp?: number;
  toolTraceIds?: string[];
  artifactRefs?: ArtifactRef[];
}

export interface AssuranceEvaluatorOptions {
  /** 可选的工作区级附加验证命令白名单（字符串按安全命令前缀匹配，或显式 RegExp；`read` 等非命令工具仍永不放行）。 */
  extraVerificationCommands?: ReadonlyArray<string | RegExp>;
  /** 可选工作区根目录：若存在 `.calcite/verification-allowlist.json` 自动加载额外命令白名单。 */
  workspaceDir?: string;
}

/**
 * 具名验证命令白名单（specs/03 §4.2 + GV-2 现代 Node/TS/Python/Rust/Go 扩展）。
 * 注意：`read` 不在白名单，且下方显式拒绝 `read` 工具与 `read ...` 命令。
 */
export const VERIFICATION_COMMAND_WHITELIST =
  /^(?:node\s+--test|(?:(?:npx|pnpm\s+exec)\s+)?(?:tsc|vitest|jest|eslint)|pnpm\s+(?:(?:--(?:filter|dir)\s+\S+\s+)?(?:test|typecheck)|run\s+(?:test|typecheck))|npm\s+(?:test|run\s+(?:test|typecheck))|pytest|python3?\s+-m\s+(?:pytest|unittest|ruff|mypy)|ruff(?:\s+check)?|mypy|go\s+(?:test|vet)|cargo\s+(?:test|check|clippy)|make\s+test|git\s+(?:status|diff|log))\b/;

/** 非命令型工具：即便参数里出现命令字样也不得作为验证命令。 */
const NON_COMMAND_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "grep",
  "find",
  "ls",
  "glob",
  "search",
  "view",
  "list",
]);

/** 具名测试框架（与 contract.TestFrameworkName 对齐；node --test / pnpm test 均需核验通过数）。 */
const TEST_FRAMEWORK_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: "node_test", re: /^node\s+--test\b/ },
  { name: "pytest", re: /^(?:pytest|python3?\s+-m\s+pytest)\b/ },
  { name: "unittest", re: /^python3?\s+-m\s+unittest\b/ },
  { name: "vitest", re: /^(?:(?:npx|pnpm\s+exec)\s+)?vitest\b/ },
  { name: "jest", re: /^(?:(?:npx|pnpm\s+exec)\s+)?jest\b/ },
  { name: "npm_test", re: /^npm\s+(?:test|run\s+test)\b/ },
  { name: "npm_test", re: /^pnpm\s+(?:(?:--(?:filter|dir)\s+\S+\s+)?test|run\s+test)\b/ },
  { name: "go_test", re: /^go\s+test\b/ },
  { name: "cargo_test", re: /^cargo\s+test\b/ },
  { name: "make_test", re: /^make\s+test\b/ },
];

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileExtraAllowlist(
  entries: ReadonlyArray<string | RegExp> | undefined,
): RegExp[] {
  if (!entries || entries.length === 0) return [];
  const compiled: RegExp[] = [];
  for (const item of entries) {
    if (item instanceof RegExp) {
      compiled.push(item);
      continue;
    }
    if (typeof item !== "string") continue;
    const prefix = item.trim();
    if (!prefix) continue;
    const head = prefix.split(/\s+/)[0]?.toLowerCase() ?? "";
    if (!head || NON_COMMAND_TOOLS.has(head)) continue;
    compiled.push(new RegExp(`^${escapeRegExp(prefix)}(?:\\s|$)`));
  }
  return compiled;
}

/** 从工作区 `.calcite/verification-allowlist.json` 读取可选自定义验证命令前缀列表（不存在或无效时安全返回 []）。 */
export function loadWorkspaceVerificationAllowlist(workspaceDir: string | undefined): string[] {
  if (!workspaceDir || !workspaceDir.trim()) return [];
  const file = join(workspaceDir, ".calcite", "verification-allowlist.json");
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === "object" && Array.isArray((raw as { commands?: unknown }).commands)
        ? (raw as { commands: unknown[] }).commands
        : [];
    return list
      .filter((v): v is string => typeof v === "string")
      .map((v) => v.trim())
      .filter((v) => {
        if (!v) return false;
        const head = v.split(/\s+/)[0]?.toLowerCase() ?? "";
        return head.length > 0 && !NON_COMMAND_TOOLS.has(head);
      });
  } catch {
    return [];
  }
}

function extractCommand(trace: ToolTraceLine): string {
  const args = trace.args;
  if (typeof args === "string") return args.trim();
  if (args !== null && typeof args === "object") {
    const rec = args as Record<string, unknown>;
    for (const key of ["command", "cmd", "script"]) {
      if (typeof rec[key] === "string") return (rec[key] as string).trim();
    }
  }
  return "";
}

function extractTraceOutputText(trace: ToolTraceLine): string {
  if (typeof trace.result === "string") return trace.result;
  if (trace.result !== null && typeof trace.result === "object") {
    const rec = trace.result as Record<string, unknown>;
    for (const key of ["stdout", "output", "content", "text"]) {
      if (typeof rec[key] === "string") return rec[key] as string;
    }
  }
  return typeof trace.summary === "string" ? trace.summary : "";
}

/** 判断命令文本是否命中默认或扩展验证白名单（`read` 等非命令工具永不命中）。 */
export function isVerificationCommandText(
  command: string,
  extraAllowlist?: ReadonlyArray<string | RegExp>,
): boolean {
  const trimmed = String(command ?? "").trim();
  if (!trimmed) return false;
  const head = trimmed.split(/\s+/)[0]?.toLowerCase() ?? "";
  if (NON_COMMAND_TOOLS.has(head)) return false;
  if (VERIFICATION_COMMAND_WHITELIST.test(trimmed)) return true;
  for (const re of compileExtraAllowlist(extraAllowlist)) {
    if (re.test(trimmed)) return true;
  }
  return false;
}

/** 是否为命中白名单的验证命令（`read` 永不命中）。 */
function isVerificationCommand(
  trace: ToolTraceLine,
  extraMatchers: readonly RegExp[],
): boolean {
  if (NON_COMMAND_TOOLS.has(trace.tool.toLowerCase())) return false;
  const command = extractCommand(trace);
  if (command === "") return false;
  const head = command.split(/\s+/)[0]?.toLowerCase() ?? "";
  if (NON_COMMAND_TOOLS.has(head)) return false;
  if (VERIFICATION_COMMAND_WHITELIST.test(command)) return true;
  return extraMatchers.some((re) => re.test(command));
}

function detectFramework(command: string): string | undefined {
  for (const fw of TEST_FRAMEWORK_PATTERNS) {
    if (fw.re.test(command)) return fw.name;
  }
  return undefined;
}

/**
 * 从测试运行器标准输出解析通过/失败计数（支持 `node --test` / TAP / vitest / jest / pytest / cargo / go）。
 * 无法可靠解析时返回 `undefined`（绝不凭空编造通过数）。
 */
export function parseVerificationTestCounts(
  command: string,
  output: string,
): ToolTestResult | undefined {
  const text = String(output ?? "");
  if (!text.trim()) return undefined;

  // Node native test runner (`ℹ pass 5` / `ℹ fail 0` or TAP `# pass 5` / `# fail 0`)
  const nodePass = text.match(/(?:ℹ|#)\s*pass\s+(\d+)/i);
  const nodeFail = text.match(/(?:ℹ|#)\s*fail\s+(\d+)/i);
  if (nodePass || nodeFail) {
    const nodeSkip = text.match(/(?:ℹ|#)\s*skipped\s+(\d+)/i);
    return {
      passed: nodePass ? Number(nodePass[1]) : 0,
      failed: nodeFail ? Number(nodeFail[1]) : 0,
      ...(nodeSkip ? { skipped: Number(nodeSkip[1]) } : {}),
    };
  }

  // cargo test (`test result: ok. 12 passed; 0 failed; 1 ignored`)
  const cargo = text.match(/test result:\s*(?:ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed/i);
  if (cargo) {
    return { passed: Number(cargo[1]), failed: Number(cargo[2]) };
  }

  // pytest (`5 passed, 1 failed` / `5 passed in 0.12s`)
  const pytestPass = text.match(/\b(\d+)\s+passed\b/i);
  const pytestFail = text.match(/\b(\d+)\s+failed\b/i);
  if (pytestPass || pytestFail) {
    const pytestSkip = text.match(/\b(\d+)\s+skipped\b/i);
    return {
      passed: pytestPass ? Number(pytestPass[1]) : 0,
      failed: pytestFail ? Number(pytestFail[1]) : 0,
      ...(pytestSkip ? { skipped: Number(pytestSkip[1]) } : {}),
    };
  }

  // go test (`--- PASS:` / `--- FAIL:` or `ok  pkg`)
  if (/^go\s+test\b/.test(command.trim())) {
    const passCount = (text.match(/---\s+PASS:/g) ?? []).length;
    const failCount = (text.match(/---\s+FAIL:/g) ?? []).length;
    const okPkgs = (text.match(/^ok\s+\S+/gm) ?? []).length;
    const failPkgs = (text.match(/^FAIL\s+\S+/gm) ?? []).length;
    if (passCount > 0 || failCount > 0 || okPkgs > 0 || failPkgs > 0) {
      return {
        passed: passCount > 0 ? passCount : okPkgs,
        failed: failCount + failPkgs,
      };
    }
  }

  return undefined;
}

/** 测试框架必须真实给出 passed>0 且 failed===0；非框架命令（如 tsc/typecheck/eslint/ruff/mypy）只认退出码。 */
function testCountsOk(trace: ToolTraceLine): boolean {
  const command = extractCommand(trace);
  const framework = detectFramework(command);
  if (framework === undefined) return true;
  const counts = trace.testResult ?? parseVerificationTestCounts(command, extractTraceOutputText(trace));
  if (!counts) return false;
  return counts.failed === 0 && (counts.passed ?? 0) > 0;
}

function verificationTime(trace: ToolTraceLine): number {
  return trace.endedAt ?? trace.startedAt ?? 0;
}

export class AssuranceEvaluator {
  private readonly extraMatchers: readonly RegExp[];

  constructor(options: AssuranceEvaluatorOptions = {}) {
    const diskAllowlist = loadWorkspaceVerificationAllowlist(options.workspaceDir);
    this.extraMatchers = compileExtraAllowlist([
      ...diskAllowlist,
      ...(options.extraVerificationCommands ?? []),
    ]);
  }

  static loadWorkspaceAllowlist(workspaceDir: string | undefined): string[] {
    return loadWorkspaceVerificationAllowlist(workspaceDir);
  }

  static isAllowedCommand(
    command: string,
    extraAllowlist?: ReadonlyArray<string | RegExp>,
  ): boolean {
    return isVerificationCommandText(command, extraAllowlist);
  }

  static parseTestCounts(command: string, output: string): ToolTestResult | undefined {
    return parseVerificationTestCounts(command, output);
  }

  evaluate(
    entry: AssuranceEntryInput,
    traces: ToolTraceLine[],
    artifactIndex: ArtifactIndex,
    options?: AssuranceEvaluatorOptions,
  ): AssuranceLevel {
    const currentNodeUid = entry.nodeUid;
    const referencedIds = new Set(entry.toolTraceIds ?? []);
    const activeExtraMatchers = options
      ? [
          ...this.extraMatchers,
          ...compileExtraAllowlist([
            ...loadWorkspaceVerificationAllowlist(options.workspaceDir),
            ...(options.extraVerificationCommands ?? []),
          ]),
        ]
      : this.extraMatchers;

    // ── 1. 有关联吗？真实存在且 status === "ok" 的 toolTraceId，或 artifactRefs。
    const linkedOkByIds = (entry.toolTraceIds ?? []).filter((id) => {
      const t = traces.find((x) => x.id === id);
      return t !== undefined && t.status === "ok";
    });
    const artifactRefs = entry.artifactRefs ?? [];
    if (linkedOkByIds.length === 0 && artifactRefs.length === 0) {
      return "recorded";
    }

    // 本节点本轮的留痕并集：被 toolTraceIds 显式引用的 + 同 nodeUid/entry 的。
    const nodeTraces = traces.filter(
      (t) =>
        referencedIds.has(t.id) ||
        (t.nodeUid === currentNodeUid && (entry.entry === undefined || t.entry === entry.entry)),
    );

    // ── 2. attested 的 4 条充要条件。
    // (a) 四目：所有被引用产物必须能在索引中核实，且生产者 ≠ 当前节点。
    const resolvedArtifacts = artifactRefs.map((ref) => artifactIndex[ref.path]);
    const fourEyes =
      artifactRefs.length > 0 &&
      resolvedArtifacts.every((a) => a !== undefined && a.producerNodeUid !== currentNodeUid);
    const lastWriteAt = resolvedArtifacts.reduce<number>(
      (max, a) => (a === undefined ? max : Math.max(max, a.writtenAt)),
      0,
    );

    // (b)(c)(d)：至少一条真实 ok 的具名验证命令，退出码 0（框架另核计数），时间不早于产物写入。
    const verification = nodeTraces
      .filter((t) => t.status === "ok")
      .filter((t) => isVerificationCommand(t, activeExtraMatchers))
      .filter((t) => t.exitCode === 0)
      .filter((t) => testCountsOk(t))
      .filter((t) => verificationTime(t) >= lastWriteAt)
      .sort((a, b) => a.seq - b.seq)[0];

    if (fourEyes && verification !== undefined) return "attested";
    return "correlated";
  }
}
