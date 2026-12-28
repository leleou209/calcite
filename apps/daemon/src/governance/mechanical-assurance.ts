/**
 * GV-2 · Mechanical Verification Checks, Governance Assurance Evaluator & Live Evidence Extraction.
 *
 * Unifies:
 * 1. `evaluateMechanicalChecks()` (exitCode, verifierVerdict, specific file-edit claim vs real diffSummary,
 *    claimed-pass contradiction vs non-zero exit, missing required checks).
 * 2. `createEphemeralTraceCollector()` — captures real `ToolTraceRecord`s, `toolTraceIds`, `artifactRefs`,
 *    verification `command` / `exitCode`, and computes real `@calcite/audit` `AssuranceLevel`
 *    (`"recorded" | "correlated" | "attested"`) for ephemeral & governance worker runs.
 * 3. `extractVerificationEvidenceForRun()` + bounded `autoVerify` verdict cache — feeds live mechanical
 *    evidence from `SlotEntryRecord`, `GovernanceWorktreePool`, managed worktree receipts, and `auto-verify`
 *    into `host-queries.ts:evidenceSourceFor` and `auto-verify.ts`.
 */
import type {
  ArtifactRef,
  AssuranceLevel,
  SlotEntryRecord,
  ToolTraceRecord,
} from "@calcite/contract";
import {
  AssuranceEvaluator,
  type ArtifactIndex,
  type ArtifactIndexEntry,
  type ToolTraceLine,
} from "@calcite/audit";
import {
  getManagedWorktreeReceipt,
  readManagedWorktreeReceipt,
} from "../modules/runs/managed-run-bridge.ts";
import type { GovernanceWorktreePool } from "./worktree-pool.ts";

/** 工作区差异事实摘要（与 WorktreeDiffSummary 结构兼容）。 */
export interface VerificationDiffSummary {
  filesChanged: string[];
  insertions?: number;
  deletions?: number;
  summary?: string;
  hasChanges?: boolean;
}

/** 附着于运行或槽位留档的结构化机械验证证据（可选）。 */
export interface VerificationEvidence {
  /** 自动化命令/测试脚本的真实进程退出码（0 = 通过，非 0 = 失败）。 */
  exitCode?: number;
  /** 执行的验证命令文本（如 `pnpm typecheck` / `node --test`）。 */
  command?: string;
  /** 隔离工作区或运行快照采集到的真实文件改动摘要。 */
  diffSummary?: VerificationDiffSummary;
  /** 自动化裁判/验收器产出的结构化结论（如 PASS / REJECT）。 */
  verifierVerdict?: "PASS" | "REJECT" | string;
  /** 显式声明本步骤要求至少一项机械验证结果（exitCode 或 verifierVerdict）。 */
  requiredCheck?: boolean;
  /** 经 `@calcite/audit` AssuranceEvaluator 核定的真实保障等级。 */
  assurance?: AssuranceLevel;
  /** 关联的真实工具留痕 ID 数量。 */
  toolTraceCount?: number;
}

export type MechanicalCheckStatus = "pass" | "fail" | "warn" | "missing";

export interface MechanicalCheckFact {
  kind: "exit_code" | "diff_claim_mismatch" | "verifier_verdict" | "missing_required_check";
  status: MechanicalCheckStatus;
  summary: string;
  detail?: Record<string, unknown>;
}

export interface MechanicalCheckEvaluation {
  status: "pass" | "fail" | "warn" | "none";
  passed: boolean;
  facts: MechanicalCheckFact[];
  warnings: string[];
  exitCode?: number;
  command?: string;
  filesChangedCount?: number;
  verifierVerdict?: string;
  assurance?: AssuranceLevel;
}

export interface EvaluateMechanicalChecksInput {
  verificationEvidence?: VerificationEvidence;
  content?: string;
  criterionText?: string;
  requireCheck?: boolean;
}

export interface UpstreamArtifactSeed {
  path: string;
  version: number;
  producerNodeUid: string;
  writtenAt: number;
}

const CLAIMED_CODE_EDIT_NEGATION =
  /(?:no\s+files?\s+(?:were\s+)?(?:modified|changed|edited|written|created)|did\s+not\s+(?:modify|edit|change|write|create)|without\s+(?:modifying|editing|changing)|未修改|没有修改|无需修改|未改动|无代码改动|未创建|未写入)/i;
const CLAIMED_CODE_EDIT_EN =
  /\b(?:edited|modified|updated|created|added|wrote|written|implemented|patched|refactored|changed|fixed|deleted|removed)\b[^\n]{0,80}(?:\.[a-z0-9]{1,8}\b|\b(?:file|files|code|module|component|function|class|test|tests|script|endpoint|handler)\b|(?:src|apps|packages|tests|lib)\/)/i;
const CLAIMED_CODE_EDIT_ZH =
  /(?:已修改|修改了|已更新|更新了|已编辑|编辑了|已新增|新增了|已创建|创建了|已写入|写入了|已实现|实现了|已修复|修复了|已改动|改动了|已删除|删除了|已重构|重构了)[^\n]{0,60}(?:文件|代码|源码|模块|函数|组件|测试|脚本|\.[a-z0-9]{1,8}|\/)/u;
const CLAIMED_PASS_PATTERN =
  /(?:\b(?:all\s+)?(?:tests?|checks?|typecheck|build|lint|verification)\s+(?:have\s+)?(?:passed|succeeded|green)\b|\b0\s+fail(?:ed|ures?)?\b|(?:测试|类型检查|校验|构建|验证)(?:全部|均已?|已)?通过)/i;

const FILE_EXT_PATH_RE = /(?:^|[\s`'"(\[{，。；：、])((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|json|md|css|html|yml|yaml|sql|sh|ps1))\b/g;

function normalizeRelPosix(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function contentClaimsCodeEdits(content: string | undefined): boolean {
  if (!content || !content.trim()) return false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || CLAIMED_CODE_EDIT_NEGATION.test(line)) continue;
    if (CLAIMED_CODE_EDIT_EN.test(line) || CLAIMED_CODE_EDIT_ZH.test(line)) return true;
  }
  return false;
}

/** 从声称已修改代码的文本行中提取显式提及的文件路径（排除否定句与版本号）。 */
export function extractClaimedEditedPaths(content: string | undefined): string[] {
  if (!content || !content.trim()) return [];
  const found = new Set<string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || CLAIMED_CODE_EDIT_NEGATION.test(line)) continue;
    if (!CLAIMED_CODE_EDIT_EN.test(line) && !CLAIMED_CODE_EDIT_ZH.test(line)) continue;
    FILE_EXT_PATH_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = FILE_EXT_PATH_RE.exec(line)) !== null) {
      const p = normalizeRelPosix(match[1] ?? "");
      if (!p || p.startsWith(".") || /^[0-9.]+$/.test(p)) continue;
      found.add(p);
    }
  }
  return [...found];
}

function fileMatchesChangedList(claimed: string, changedNormalized: readonly string[]): boolean {
  const cLower = claimed.toLowerCase();
  for (const actual of changedNormalized) {
    const aLower = actual.toLowerCase();
    if (aLower === cLower) return true;
    if (!cLower.includes("/") && aLower.endsWith(`/${cLower}`)) return true;
    if (cLower.includes("/") && aLower.endsWith(`/${cLower}`)) return true;
  }
  return false;
}

/**
 * 评估附着于运行/槽位留档的机械验证证据：
 * - 区分 `exitCode === 0` 通过与非 0 失败（并检出声称测试通过但退出码非 0 的矛盾）；
 * - 校验真实 `diffSummary.filesChanged` 与产物中声称的代码修改（含具名文件）是否矛盾；
 * - 校验自动化 `verifierVerdict`（PASS / REJECT）；
 * - 缺少必需机械检查时发出显式 `missing_required_check` 告警（只呈事实，不替代人工/上级裁决）。
 */
export function evaluateMechanicalChecks(
  input: EvaluateMechanicalChecksInput,
): MechanicalCheckEvaluation {
  const ev = input.verificationEvidence;
  const facts: MechanicalCheckFact[] = [];
  const warnings: string[] = [];

  const command = typeof ev?.command === "string" && ev.command.trim() ? ev.command.trim() : undefined;
  const hasExitCode = typeof ev?.exitCode === "number" && Number.isFinite(ev.exitCode);
  const exitCode = hasExitCode ? ev!.exitCode! : undefined;
  const claimedPass = Boolean(input.content && CLAIMED_PASS_PATTERN.test(input.content));

  if (hasExitCode) {
    const cmdPart = command ? ` (${command})` : "";
    if (exitCode === 0) {
      facts.push({
        kind: "exit_code",
        status: "pass",
        summary: `机械检查通过：退出码 0${cmdPart}`,
        detail: { exitCode: 0, ...(command ? { command } : {}) },
      });
    } else {
      const contradiction = claimedPass ? "（与报告中声称通过矛盾）" : "";
      const msg = `机械检查失败：退出码 ${exitCode}${cmdPart}${contradiction}`;
      facts.push({
        kind: "exit_code",
        status: "fail",
        summary: msg,
        detail: {
          exitCode,
          ...(command ? { command } : {}),
          ...(claimedPass ? { claimedPassContradiction: true } : {}),
        },
      });
      warnings.push(msg);
    }
  }

  const verifierVerdict =
    typeof ev?.verifierVerdict === "string" && ev.verifierVerdict.trim()
      ? ev.verifierVerdict.trim()
      : undefined;
  if (verifierVerdict !== undefined) {
    const upper = verifierVerdict.toUpperCase();
    if (upper === "PASS" || upper === "PASSED" || upper === "OK") {
      facts.push({
        kind: "verifier_verdict",
        status: "pass",
        summary: `自动化验收通过：${verifierVerdict}`,
        detail: { verifierVerdict },
      });
    } else if (upper === "REJECT" || upper === "FAIL" || upper === "FAILED") {
      const msg = `自动化验收拒收：${verifierVerdict}`;
      facts.push({
        kind: "verifier_verdict",
        status: "fail",
        summary: msg,
        detail: { verifierVerdict, ...(claimedPass ? { claimedPassContradiction: true } : {}) },
      });
      warnings.push(msg);
    } else {
      const msg = `自动化验收返回非标准结论：${verifierVerdict}`;
      facts.push({
        kind: "verifier_verdict",
        status: "warn",
        summary: msg,
        detail: { verifierVerdict },
      });
      warnings.push(msg);
    }
  }

  let filesChangedCount: number | undefined;
  if (ev?.diffSummary !== undefined) {
    const filesChanged = Array.isArray(ev.diffSummary.filesChanged)
      ? ev.diffSummary.filesChanged
          .filter((f): f is string => typeof f === "string" && f.length > 0)
          .map(normalizeRelPosix)
      : [];
    filesChangedCount = filesChanged.length;
    const claimedEdits = contentClaimsCodeEdits(input.content);
    const claimedFiles = extractClaimedEditedPaths(input.content);
    const missingClaimedFiles = claimedFiles.filter((f) => !fileMatchesChangedList(f, filesChanged));

    if (filesChangedCount === 0 && claimedEdits) {
      const msg = "声称已完成代码/文件修改，但真实工作区 diff 的 filesChanged 为 0，请核查";
      facts.push({
        kind: "diff_claim_mismatch",
        status: "fail",
        summary: msg,
        detail: { filesChangedCount: 0, claimedEdits: true, ...(claimedFiles.length ? { missingClaimedFiles: claimedFiles } : {}) },
      });
      warnings.push(msg);
    } else if (missingClaimedFiles.length > 0) {
      const msg = `声称修改了 ${missingClaimedFiles.join(", ")}，但真实工作区 diff 中未包含这些文件（实际改动：${filesChanged.join(", ") || "无"}），请核查`;
      facts.push({
        kind: "diff_claim_mismatch",
        status: "fail",
        summary: msg,
        detail: { filesChangedCount, filesChanged, missingClaimedFiles },
      });
      warnings.push(msg);
    } else if (filesChangedCount > 0) {
      const preview = filesChanged.length <= 5 ? `（${filesChanged.join(", ")}）` : "";
      facts.push({
        kind: "diff_claim_mismatch",
        status: "pass",
        summary: `真实工作区改动 ${filesChangedCount} 个文件${preview}`,
        detail: {
          filesChangedCount,
          filesChanged,
          claimedEdits,
          ...(ev.diffSummary.insertions !== undefined ? { insertions: ev.diffSummary.insertions } : {}),
          ...(ev.diffSummary.deletions !== undefined ? { deletions: ev.diffSummary.deletions } : {}),
        },
      });
    }
  }

  const hasMechanicalOutcome = hasExitCode || verifierVerdict !== undefined;
  const checkRequired = input.requireCheck === true || ev?.requiredCheck === true;
  if ((checkRequired || command !== undefined) && !hasMechanicalOutcome) {
    const msg = command
      ? `记录了验证命令（${command}）但缺少真实退出码或验收结论，请核查`
      : "缺少必需的机械验证结果（无命令退出码或自动化验收结论），请核查";
    facts.push({
      kind: "missing_required_check",
      status: "missing",
      summary: msg,
      detail: { requiredCheck: checkRequired, ...(command ? { command } : {}) },
    });
    warnings.push(msg);
  }

  const hasFail = facts.some((f) => f.status === "fail");
  const hasWarn = facts.some((f) => f.status === "warn" || f.status === "missing");
  const hasPass = facts.some((f) => f.status === "pass");
  const status: MechanicalCheckEvaluation["status"] = hasFail
    ? "fail"
    : hasWarn
      ? "warn"
      : hasPass
        ? "pass"
        : "none";

  return {
    status,
    passed: !hasFail && !hasWarn && hasPass,
    facts,
    warnings,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(filesChangedCount !== undefined ? { filesChangedCount } : {}),
    ...(verifierVerdict !== undefined ? { verifierVerdict } : {}),
    ...(ev?.assurance !== undefined ? { assurance: ev.assurance } : {}),
  };
}

// ── Bounded AutoVerify Verdict Registry (in-memory LRU, max 512 entries) ──

interface RecordedAutoVerifyVerdict {
  verdict: "PASS" | "REJECT";
  verifierPrefabId: string;
  reason: string;
  at: number;
}

const MAX_AUTO_VERIFY_VERDICTS = 512;
const autoVerifyVerdictCache = new Map<string, RecordedAutoVerifyVerdict>();

export function recordAutoVerifyVerdict(
  runId: string,
  entry: RecordedAutoVerifyVerdict,
): void {
  if (!runId) return;
  autoVerifyVerdictCache.delete(runId);
  autoVerifyVerdictCache.set(runId, { ...entry });
  while (autoVerifyVerdictCache.size > MAX_AUTO_VERIFY_VERDICTS) {
    const oldest = autoVerifyVerdictCache.keys().next().value;
    if (oldest === undefined) break;
    autoVerifyVerdictCache.delete(oldest);
  }
}

export function getAutoVerifyVerdict(runId: string): RecordedAutoVerifyVerdict | undefined {
  return autoVerifyVerdictCache.get(runId);
}

// ── Ephemeral Trace Collector & Real Assurance Evaluation ──

function commandFromArgs(args: unknown): string {
  if (typeof args === "string") return args.trim();
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const rec = args as Record<string, unknown>;
    for (const key of ["command", "cmd", "script"]) {
      if (typeof rec[key] === "string") return (rec[key] as string).trim();
    }
  }
  return "";
}

function outputTextFromResult(result: unknown): string {
  if (typeof result === "string") return result;
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    for (const key of ["stdout", "output", "content", "text"]) {
      if (typeof rec[key] === "string") return rec[key] as string;
    }
  }
  return "";
}

export interface EphemeralAssuranceReport {
  toolTraceIds: string[];
  artifactRefs: ArtifactRef[];
  assurance: AssuranceLevel;
  verificationEvidence?: VerificationEvidence;
}

export function createEphemeralTraceCollector(params: {
  runId: string;
  nodeUid: string;
  now: () => number;
}) {
  const byId = new Map<string, ToolTraceLine>();
  const startedById = new Map<string, { toolName: string; argsSummary: string; startedAt: number }>();
  let seq = 0;

  function onToolTrace(trace: ToolTraceRecord): void {
    const id = trace.traceId || `${params.runId}-t${seq + 1}`;
    const cmd = commandFromArgs(trace.args);
    const outText = outputTextFromResult(trace.result);
    const parsedCounts = cmd ? AssuranceEvaluator.parseTestCounts(cmd, outText) : undefined;
    const exitCode = typeof trace.exitCode === "number"
      ? trace.exitCode
      : cmd && trace.status === "ok"
        ? 0
        : cmd && trace.status === "error"
          ? 1
          : undefined;
    const prev = byId.get(id);
    byId.set(id, {
      id,
      runId: trace.runId || params.runId,
      nodeUid: trace.nodeUid || params.nodeUid,
      entry: trace.entry || 1,
      tool: trace.toolName,
      phase: trace.status === "running" ? "start" : "end",
      status: trace.status,
      ...(exitCode !== undefined ? { exitCode } : {}),
      seq: prev ? prev.seq : ++seq,
      startedAt: trace.startedAt,
      endedAt: trace.endedAt ?? params.now(),
      ...(trace.durationMs !== undefined ? { durationMs: trace.durationMs } : {}),
      args: trace.args,
      result: trace.result,
      ...(trace.error !== undefined ? { error: trace.error } : {}),
      ...(parsedCounts ? { testResult: parsedCounts } : {}),
      summary: outText.slice(0, 500),
      truncated: outText.length > 500,
      redacted: false,
    });
  }

  function onToolStart(p: { traceId: string; toolName: string; argsSummary: string; startedAt: number }): void {
    startedById.set(p.traceId, { toolName: p.toolName, argsSummary: p.argsSummary, startedAt: p.startedAt });
  }

  function onToolFinish(p: {
    traceId: string;
    toolName: string;
    isError: boolean;
    durationMs: number;
    resultPreview: string;
  }): void {
    if (byId.has(p.traceId)) return;
    const start = startedById.get(p.traceId);
    const nowTs = params.now();
    const cmd = start?.argsSummary?.trim() ?? "";
    const parsedCounts = cmd ? AssuranceEvaluator.parseTestCounts(cmd, p.resultPreview) : undefined;
    byId.set(p.traceId, {
      id: p.traceId,
      runId: params.runId,
      nodeUid: params.nodeUid,
      entry: 1,
      tool: p.toolName,
      phase: "end",
      status: p.isError ? "error" : "ok",
      ...(cmd ? { exitCode: p.isError ? 1 : 0 } : {}),
      seq: ++seq,
      startedAt: start?.startedAt ?? Math.max(0, nowTs - p.durationMs),
      endedAt: nowTs,
      durationMs: p.durationMs,
      args: cmd ? { command: cmd } : undefined,
      result: p.resultPreview,
      ...(parsedCounts ? { testResult: parsedCounts } : {}),
      summary: p.resultPreview.slice(0, 500),
      truncated: p.resultPreview.length > 500,
      redacted: false,
    });
  }

  function finalize(input: {
    workspaceDir: string;
    diffSummary?: VerificationDiffSummary;
    upstreamArtifacts?: readonly UpstreamArtifactSeed[];
    resultVerdict?: "PASS" | "REJECT";
    resultExitCode?: number;
    nowTs: number;
  }): EphemeralAssuranceReport {
    const traces = [...byId.values()].sort((a, b) => a.seq - b.seq);
    const toolTraceIds = traces.map((t) => t.id);

    const artifactIndex: ArtifactIndex = {};
    const artifactRefs: ArtifactRef[] = [];
    const seenPaths = new Set<string>();

    // Upstream artifacts (produced by other nodes -> enables four-eyes `attested` evaluation!)
    for (const up of input.upstreamArtifacts ?? []) {
      const p = normalizeRelPosix(up.path);
      if (!p) continue;
      const entry: ArtifactIndexEntry = {
        path: p,
        version: up.version,
        producerNodeUid: up.producerNodeUid,
        writtenAt: up.writtenAt,
      };
      artifactIndex[p] = entry;
      if (!seenPaths.has(p)) {
        seenPaths.add(p);
        artifactRefs.push({ path: p, version: up.version, producerNodeUid: up.producerNodeUid });
      }
    }

    // Files modified by this worker in its worktree (producer = current nodeUid)
    for (const rawFile of input.diffSummary?.filesChanged ?? []) {
      const p = normalizeRelPosix(rawFile);
      if (!p) continue;
      artifactIndex[p] = {
        path: p,
        version: (artifactIndex[p]?.version ?? 0) + 1,
        producerNodeUid: params.nodeUid,
        writtenAt: input.nowTs,
      };
      if (!seenPaths.has(p)) {
        seenPaths.add(p);
        artifactRefs.push({ path: p, version: artifactIndex[p]!.version, producerNodeUid: params.nodeUid });
      }
    }

    const extraCommands = AssuranceEvaluator.loadWorkspaceAllowlist(input.workspaceDir);
    const evaluator = new AssuranceEvaluator({ extraVerificationCommands: extraCommands });
    const assurance = evaluator.evaluate(
      {
        nodeUid: params.nodeUid,
        entry: 1,
        timestamp: input.nowTs,
        toolTraceIds,
        artifactRefs,
      },
      traces,
      artifactIndex,
    );

    // Pick most informative verification command trace (prefer failed verification command, else latest passing)
    const cmdTraces = traces
      .map((t) => ({ trace: t, cmd: commandFromArgs(t.args) }))
      .filter((x) => x.cmd.length > 0 && AssuranceEvaluator.isAllowedCommand(x.cmd, extraCommands));
    const failedVerify = cmdTraces.findLast((x) => x.trace.status === "error" || (x.trace.exitCode !== undefined && x.trace.exitCode !== 0));
    const chosenVerify = failedVerify ?? cmdTraces.at(-1);

    const command = chosenVerify?.cmd;
    const exitCode = chosenVerify?.trace.exitCode ?? input.resultExitCode;
    const hasEvidence =
      command !== undefined ||
      exitCode !== undefined ||
      input.diffSummary !== undefined ||
      input.resultVerdict !== undefined;

    const verificationEvidence: VerificationEvidence | undefined = hasEvidence
      ? {
          ...(command !== undefined ? { command } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(input.diffSummary !== undefined ? { diffSummary: input.diffSummary } : {}),
          ...(input.resultVerdict !== undefined ? { verifierVerdict: input.resultVerdict } : {}),
          assurance,
          toolTraceCount: toolTraceIds.length,
        }
      : undefined;

    return {
      toolTraceIds,
      artifactRefs,
      assurance,
      ...(verificationEvidence !== undefined ? { verificationEvidence } : {}),
    };
  }

  return { onToolTrace, onToolStart, onToolFinish, finalize };
}

/** 从槽位留档、活跃 Worktree 租约、受管回执与 auto-verify 缓存汇聚实时 `VerificationEvidence`。 */
export function extractVerificationEvidenceForRun(input: {
  runId: string;
  entry: SlotEntryRecord;
  worktreePool?: GovernanceWorktreePool;
  runDir?: string;
}): VerificationEvidence | undefined {
  const { runId, entry, worktreePool, runDir } = input;
  const output = entry.output as unknown as Record<string, unknown> | undefined;
  const spec =
    output?.spec && typeof output.spec === "object" && !Array.isArray(output.spec)
      ? (output.spec as Record<string, unknown>)
      : undefined;
  const embedded =
    spec?.verificationEvidence && typeof spec.verificationEvidence === "object" && !Array.isArray(spec.verificationEvidence)
      ? (spec.verificationEvidence as VerificationEvidence)
      : undefined;

  const lease = worktreePool?.getLease(runId);
  const receipt = getManagedWorktreeReceipt(runId) ?? (runDir ? readManagedWorktreeReceipt(runDir) : undefined);

  let diffSummary: VerificationDiffSummary | undefined = embedded?.diffSummary;
  if (!diffSummary && lease && Array.isArray(lease.filesChanged)) {
    diffSummary = {
      filesChanged: [...lease.filesChanged],
      ...(lease.insertions !== undefined ? { insertions: lease.insertions } : {}),
      ...(lease.deletions !== undefined ? { deletions: lease.deletions } : {}),
      ...(lease.summary !== undefined ? { summary: lease.summary } : {}),
      hasChanges: lease.filesChanged.length > 0,
    };
  }
  if (!diffSummary && receipt?.diffSummary) {
    diffSummary = {
      filesChanged: [...receipt.diffSummary.filesChanged],
      insertions: receipt.diffSummary.insertions,
      deletions: receipt.diffSummary.deletions,
      summary: receipt.diffSummary.summary,
      hasChanges: receipt.diffSummary.hasChanges,
    };
  }

  const exitCode =
    typeof embedded?.exitCode === "number" && Number.isFinite(embedded.exitCode)
      ? embedded.exitCode
      : typeof entry.output?.exitCode === "number" && Number.isFinite(entry.output.exitCode)
        ? entry.output.exitCode
        : undefined;

  const command =
    typeof embedded?.command === "string" && embedded.command.trim()
      ? embedded.command.trim()
      : undefined;

  const autoVerdict = getAutoVerifyVerdict(runId);
  const verifierVerdict =
    autoVerdict?.verdict ??
    (typeof embedded?.verifierVerdict === "string" && embedded.verifierVerdict.trim()
      ? embedded.verifierVerdict.trim()
      : typeof entry.output?.verdict === "string" && entry.output.verdict.trim()
        ? entry.output.verdict.trim()
        : undefined);

  const requiredCheck = embedded?.requiredCheck;
  const assurance = embedded?.assurance ?? entry.assurance;
  const toolTraceCount =
    embedded?.toolTraceCount ?? (Array.isArray(entry.toolTraceIds) ? entry.toolTraceIds.length : 0);

  const hasAnySignal =
    exitCode !== undefined ||
    command !== undefined ||
    diffSummary !== undefined ||
    verifierVerdict !== undefined ||
    requiredCheck === true;

  if (!hasAnySignal) return undefined;

  return {
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(diffSummary !== undefined ? { diffSummary } : {}),
    ...(verifierVerdict !== undefined ? { verifierVerdict } : {}),
    ...(requiredCheck !== undefined ? { requiredCheck } : {}),
    ...(assurance !== undefined ? { assurance } : {}),
    toolTraceCount,
  };
}
