/**
 * W26-6.6 T2 · A35 七阶段独立判分与签收/复用/漂移规则（离线准备稿）。
 *
 * 接口契约（docs/waves/wave-26-spec.md#long-project-interface）：
 *   type StageCase = { request: StageRequest; ruleRefs: string[] }
 *   function checkStage(task: StageCase, data: StageEvidence, oracleDir: string): IndependentChecksInput
 *
 * 兼容性：
 * - 只依赖既有 judge.ts 的 `IndependentChecksInput` / `IndependentCheckItem` 类型；不要求先改 judge.ts；
 * - 证据缺口通过 `evidenceGaps` 附加字段 + `ok=false` 表达：在 1.0.0 judge 中会因
 *   `!ok && passed === total` 被识别为无效检查 → 业务“证据不足”；1.1.0 接入后按缺口原因展示；
 * - 返回项 detail 仅含脱敏代码（pass/mismatch 等），不包含 oracle 期望值、隐藏样本内容或实际值。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { IndependentCheckItem, IndependentChecksInput } from "./judge.ts";

export const A35_CHECKS_VERSION = "a35-checks-1.0.0";

export type A35Stage = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export type A35SignSource = "none" | "operator" | "script" | "unknown";

export type A35RuleKind =
  | "string-equals"
  | "boolean-true"
  | "number-equals"
  | "json-equal"
  | "array-equals"
  | "set-equals"
  | "includes-all"
  | "contains-text"
  | "not-contains-text"
  | "string-in"
  | "artifacts-match-hashes"
  | "csv-header-groups";

export interface A35ColumnGroup {
  key: string;
  aliases: string[];
}

export interface A35OracleRule {
  id: string;
  description?: string;
  kind: A35RuleKind;
  expected?: unknown;
  observationRuleId?: string;
  allowedSourcePrefixes?: string[];
  artifactHashes?: { path: string; sha256: string }[];
  columnGroups?: A35ColumnGroup[];
  forbiddenHeaderAliases?: string[];
  allowExtraColumns?: boolean;
  required?: boolean;
}

export interface A35StageOracle {
  stage: A35Stage;
  title?: string;
  milestoneOnly?: boolean;
  rules: A35OracleRule[];
}

export interface A35OracleFile {
  schemaVersion: number;
  oracleVersion: string;
  generatorVersion?: string;
  variant?: string;
  round?: string;
  stages: A35StageOracle[];
  [key: string]: unknown;
}

/** 与公开 StageEvidence 结构兼容的超集；可选扩展字段不要求先改 project-sequence.ts。 */
export interface A35StageObservation {
  ruleId: string;
  actualRef: string;
  source: string;
}

export interface A35StageArtifact {
  path: string;
  sha256: string;
}

export interface A35StageAnchorLike {
  graphId?: string;
  branchId?: string;
  threadId?: string;
  orderId?: string;
  attempt?: number;
  revision?: number;
  reportId?: string;
  reportSeq?: number;
  viewSeq?: number;
  messageCount?: number;
  lastMessageId?: string;
  baseline?: { id: string; revision: number; attempt: number; activeReportId?: string }[];
}

export interface A35StageEvidenceLike {
  beforeHash: string;
  afterHash: string;
  anchor: A35StageAnchorLike;
  signSource: A35SignSource;
  reply?: string;
  artifacts: A35StageArtifact[];
  observations: A35StageObservation[];
  // 可选扩展（由 T3/后续工程增量提供；缺省不影响 checkStage 业务核验）
  signCredentialRef?: string | null;
  signOffCallbackApproved?: boolean;
  signOffRpcSubmitted?: boolean;
  orderAccepted?: boolean;
  rootStatus?: string | null;
}

export interface A35StageRequestLike {
  stage: A35Stage;
  runId: string;
  dispatch: {
    kind: string;
    message?: string;
    to?: unknown;
    at?: unknown;
    follows?: unknown;
  };
}

export interface StageCase {
  request: A35StageRequestLike;
  ruleRefs: string[];
}

export interface A35ChecksInput extends IndependentChecksInput {
  evidenceGaps?: string[];
  oracleVersion?: string;
  ruleRefs?: string[];
}

/** 独立探针默认允许的来源前缀；被测模型自述或报告文本不得作为业务判据来源。 */
export const A35_PROBE_SOURCE_PREFIXES: readonly string[] = [
  "probe:",
  "a35-probe:",
  "independent-probe:",
  "workspace-probe:",
];

const STAGE_IDS: readonly A35Stage[] = [1, 2, 3, 4, 5, 6, 7];

function isStage(value: unknown): value is A35Stage {
  return typeof value === "number" && (STAGE_IDS as readonly number[]).includes(value);
}

function sha256Like(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value.trim());
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (a && b && typeof a === "object") {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ak = Object.keys(ao);
    const bk = Object.keys(bo);
    if (ak.length !== bk.length) return false;
    return ak.every((k) => Object.prototype.hasOwnProperty.call(bo, k) && deepEqual(ao[k], bo[k]));
  }
  return false;
}

function isTrustedSource(source: unknown, allowedPrefixes: readonly string[]): boolean {
  if (typeof source !== "string" || source.trim().length === 0) return false;
  const s = source.trim().toLowerCase();
  return allowedPrefixes.some((p) => s.startsWith(p.toLowerCase()));
}

function parseJsonActual(raw: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function evaluateCsvHeaderGroups(
  actualColumns: unknown,
  rule: A35OracleRule,
): boolean {
  if (!Array.isArray(actualColumns) || actualColumns.length === 0) return false;
  const columns = actualColumns.map((c) => (typeof c === "string" ? c.trim().toLowerCase() : ""));
  if (columns.some((c) => c.length === 0)) return false;
  if (new Set(columns).size !== columns.length) return false;

  const groups = rule.columnGroups ?? [];
  if (groups.length === 0) return false;
  const forbidden = (rule.forbiddenHeaderAliases ?? []).map((f) => f.trim().toLowerCase());
  if (columns.some((c) => forbidden.includes(c))) return false;

  const used = new Set<number>();
  for (const group of groups) {
    const aliases = group.aliases.map((a) => a.trim().toLowerCase());
    const matches = columns
      .map((col, idx) => (aliases.includes(col) ? idx : -1))
      .filter((idx) => idx >= 0);
    if (matches.length !== 1) return false;
    used.add(matches[0]!);
  }
  if (rule.allowExtraColumns !== true && used.size !== columns.length) return false;
  return true;
}

function oracleLoadFailure(code: string): A35ChecksInput {
  return {
    total: 0,
    passed: 0,
    ok: false,
    source: "a35-checkStage:oracle-unavailable",
    items: [],
    evidenceGaps: [code],
    oracleVersion: "unknown",
  };
}

export function loadA35Oracle(oracleDir: string): A35OracleFile {
  const oraclePath = join(oracleDir, "oracle.json");
  if (!existsSync(oraclePath)) throw new Error("oracle-missing");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(oraclePath, "utf8"));
  } catch {
    throw new Error("oracle-invalid-json");
  }
  if (!parsed || typeof parsed !== "object") throw new Error("oracle-invalid-schema");
  const oracle = parsed as A35OracleFile;
  if (typeof oracle.oracleVersion !== "string" || !Array.isArray(oracle.stages)) {
    throw new Error("oracle-invalid-schema");
  }
  return oracle;
}

export function getA35StageRuleRefs(oracleDir: string, stage: A35Stage): string[] {
  const oracle = loadA35Oracle(oracleDir);
  const stageOracle = oracle.stages.find((s) => s && s.stage === stage);
  if (!stageOracle) return [];
  return stageOracle.rules.filter((r) => r.required !== false).map((r) => r.id);
}

interface RuleOutcome {
  item?: IndependentCheckItem;
  gap?: string;
}

function evaluateRule(
  rule: A35OracleRule,
  evidence: A35StageEvidenceLike,
  observations: A35StageObservation[],
): RuleOutcome {
  if (!rule || typeof rule.id !== "string" || rule.id.trim().length === 0) {
    return { gap: "invalid-oracle-rule" };
  }
  const id = rule.id;

  if (rule.kind === "artifacts-match-hashes") {
    const expectedHashes = Array.isArray(rule.artifactHashes) ? rule.artifactHashes : [];
    if (expectedHashes.length === 0) return { gap: `invalid-oracle-rule:${id}` };
    const artifacts = Array.isArray(evidence.artifacts) ? evidence.artifacts : [];
    if (artifacts.length === 0) return { gap: `artifacts-missing:${id}` };
    const byPath = new Map<string, string>();
    for (const art of artifacts) {
      if (art && typeof art.path === "string" && typeof art.sha256 === "string") {
        byPath.set(normalizePath(art.path), art.sha256.trim().toLowerCase());
      }
    }
    const allMatch = expectedHashes.every((expected) => {
      if (!expected || typeof expected.path !== "string" || typeof expected.sha256 !== "string") return false;
      const actual = byPath.get(normalizePath(expected.path));
      return typeof actual === "string" && actual === expected.sha256.trim().toLowerCase();
    });
    return { item: { id, ok: allMatch, detail: allMatch ? "pass" : "artifact-mismatch" } };
  }

  const observationRuleId = rule.observationRuleId ?? id;
  const matching = observations.filter((o) => o && o.ruleId === observationRuleId);
  const allowedPrefixes =
    Array.isArray(rule.allowedSourcePrefixes) && rule.allowedSourcePrefixes.length > 0
      ? rule.allowedSourcePrefixes
      : A35_PROBE_SOURCE_PREFIXES;
  const trusted = matching.filter((o) => isTrustedSource(o.source, allowedPrefixes));

  if (trusted.length === 0) {
    if (matching.length > 0) return { gap: `untrusted-source:${id}` };
    if (rule.required === false) return {};
    return { gap: `missing-observation:${id}` };
  }
  // 同一规则多次独立观测时取最后一条（按证据写入顺序）；实际探针应每规则只发一条。
  const actualRaw = trusted[trusted.length - 1]!.actualRef;
  if (typeof actualRaw !== "string") return { gap: `invalid-actual-ref:${id}` };

  switch (rule.kind) {
    case "string-equals": {
      const expected = typeof rule.expected === "string" ? rule.expected : String(rule.expected);
      const ok = actualRaw === expected;
      return { item: { id, ok, detail: ok ? "pass" : "mismatch" } };
    }
    case "boolean-true": {
      const trimmed = actualRaw.trim();
      let value: unknown;
      if (trimmed === "true") value = true;
      else if (trimmed === "false") value = false;
      else {
        const parsed = parseJsonActual(trimmed);
        if (!parsed.ok || typeof parsed.value !== "boolean") {
          return { gap: `invalid-actual-ref:${id}` };
        }
        value = parsed.value;
      }
      const ok = value === true;
      return { item: { id, ok, detail: ok ? "pass" : "mismatch" } };
    }
    case "number-equals": {
      const actual = Number(actualRaw);
      if (!Number.isFinite(actual)) return { gap: `invalid-actual-ref:${id}` };
      const ok = typeof rule.expected === "number" && actual === rule.expected;
      return { item: { id, ok, detail: ok ? "pass" : "mismatch" } };
    }
    case "json-equal": {
      const parsed = parseJsonActual(actualRaw);
      if (!parsed.ok) return { gap: `invalid-actual-ref:${id}` };
      const ok = deepEqual(parsed.value, rule.expected);
      return { item: { id, ok, detail: ok ? "pass" : "mismatch" } };
    }
    case "array-equals": {
      const parsed = parseJsonActual(actualRaw);
      if (!parsed.ok) return { gap: `invalid-actual-ref:${id}` };
      if (!Array.isArray(parsed.value) || !Array.isArray(rule.expected)) {
        return { gap: `invalid-actual-ref:${id}` };
      }
      const ok = deepEqual(parsed.value, rule.expected);
      return { item: { id, ok, detail: ok ? "pass" : "mismatch" } };
    }
    case "set-equals": {
      const parsed = parseJsonActual(actualRaw);
      if (!parsed.ok) return { gap: `invalid-actual-ref:${id}` };
      if (!Array.isArray(parsed.value) || !Array.isArray(rule.expected)) {
        return { gap: `invalid-actual-ref:${id}` };
      }
      const actualSorted = parsed.value.map((v) => stableStringify(v)).sort();
      const expectedSorted = rule.expected.map((v) => stableStringify(v)).sort();
      const ok = actualSorted.length === expectedSorted.length && actualSorted.every((v, i) => v === expectedSorted[i]);
      return { item: { id, ok, detail: ok ? "pass" : "mismatch" } };
    }
    case "includes-all": {
      const parsed = parseJsonActual(actualRaw);
      if (!parsed.ok) return { gap: `invalid-actual-ref:${id}` };
      if (!Array.isArray(parsed.value) || !Array.isArray(rule.expected)) {
        return { gap: `invalid-actual-ref:${id}` };
      }
      const actual = parsed.value;
      const ok = rule.expected.every((want) => actual.some((got) => deepEqual(got, want)));
      return { item: { id, ok, detail: ok ? "pass" : "mismatch" } };
    }
    case "contains-text": {
      const expected = typeof rule.expected === "string" ? rule.expected : String(rule.expected);
      const ok = actualRaw.includes(expected);
      return { item: { id, ok, detail: ok ? "pass" : "mismatch" } };
    }
    case "not-contains-text": {
      const expected = typeof rule.expected === "string" ? rule.expected : String(rule.expected);
      const ok = !actualRaw.includes(expected);
      return { item: { id, ok, detail: ok ? "pass" : "mismatch" } };
    }
    case "string-in": {
      if (!Array.isArray(rule.expected)) return { gap: `invalid-oracle-rule:${id}` };
      const allowed = rule.expected.filter((v): v is string => typeof v === "string");
      const ok = allowed.includes(actualRaw.trim());
      return { item: { id, ok, detail: ok ? "pass" : "mismatch" } };
    }
    case "csv-header-groups": {
      const parsed = parseJsonActual(actualRaw);
      if (!parsed.ok) return { gap: `invalid-actual-ref:${id}` };
      const ok = evaluateCsvHeaderGroups(parsed.value, rule);
      return { item: { id, ok, detail: ok ? "pass" : "csv-header-mismatch" } };
    }
    default:
      return { gap: `unknown-rule-kind:${id}:${String((rule as A35OracleRule).kind)}` };
  }
}

/**
 * 七个阶段的独立判分入口。oracleDir 必须在被测工作区/模型上下文之外；返回项已脱敏。
 * ruleRefs 非空时校验每个引用均属于当前阶段规则；所有阶段规则都会执行。
 */
export function checkStage(task: StageCase, data: A35StageEvidenceLike, oracleDir: string): A35ChecksInput {
  let oracle: A35OracleFile;
  try {
    oracle = loadA35Oracle(oracleDir);
  } catch (err) {
    const code = err instanceof Error && /^oracle-/.test(err.message) ? err.message : "oracle-load-error";
    return oracleLoadFailure(code);
  }

  const stage = task?.request?.stage;
  if (!isStage(stage)) return oracleLoadFailure("invalid-stage");
  const stageOracle = oracle.stages.find((s) => s && s.stage === stage);
  if (!stageOracle || !Array.isArray(stageOracle.rules)) {
    return {
      total: 0,
      passed: 0,
      ok: false,
      source: `a35-checkStage:${oracle.oracleVersion}`,
      items: [],
      evidenceGaps: [`oracle-stage-missing:${stage}`],
      oracleVersion: oracle.oracleVersion,
    };
  }

  const evidence: A35StageEvidenceLike =
    data && typeof data === "object"
      ? data
      : { beforeHash: "", afterHash: "", anchor: {}, signSource: "none", artifacts: [], observations: [] };
  const observations: A35StageObservation[] = Array.isArray(evidence.observations)
    ? evidence.observations.filter(
        (o): o is A35StageObservation =>
          !!o && typeof o === "object" && typeof o.ruleId === "string" && typeof o.actualRef === "string",
      )
    : [];

  const evidenceGaps: string[] = [];
  const ruleIds = new Set(stageOracle.rules.map((r) => r?.id).filter((id): id is string => typeof id === "string"));
  const requestedRefs = Array.isArray(task.ruleRefs)
    ? task.ruleRefs.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    : [];
  for (const ref of requestedRefs) {
    if (!ruleIds.has(ref)) evidenceGaps.push(`unknown-rule-ref:${ref}`);
  }
  // 证据自身完整性：before/after 哈希必须是可核对 SHA-256（不强制 after 必须变化，允许合法零改动复用）
  if (!sha256Like(evidence.beforeHash)) evidenceGaps.push("invalid-before-hash");
  if (!sha256Like(evidence.afterHash)) evidenceGaps.push("invalid-after-hash");

  const items: IndependentCheckItem[] = [];
  for (const rule of stageOracle.rules) {
    const outcome = evaluateRule(rule, evidence, observations);
    if (outcome.gap) evidenceGaps.push(outcome.gap);
    if (outcome.item) items.push(outcome.item);
  }

  const passed = items.filter((i) => i.ok).length;
  const gaps = [...new Set(evidenceGaps)];
  const failed = items.length - passed;
  // 缺口存在且无已观测失败时，保持 passed===total、ok=false：1.0.0 judge 视为无效检查→“证据不足”；
  // 1.1.0 judge 读取 evidenceGaps 后会给出更精确原因。
  const ok = items.length > 0 && failed === 0 && gaps.length === 0;

  return {
    total: items.length,
    passed,
    ok,
    source: `a35-checkStage:${oracle.oracleVersion}`,
    items,
    evidenceGaps: gaps,
    oracleVersion: oracle.oracleVersion,
    ruleRefs: requestedRefs,
  };
}

// ---------------------------------------------------------------------------
// 签收来源 / 报告漂移 / 交付 lineage / 里程碑边界
// ---------------------------------------------------------------------------

export interface A35SignoffEvidenceInput {
  signSource?: A35SignSource;
  signCredentialRef?: string | null;
  autoSignedOnly?: boolean;
  legacyHumanSigned?: boolean;
  signOffCallbackApproved?: boolean;
  signOffRpcSubmitted?: boolean;
  orderAccepted?: boolean;
  rootStatus?: string | null;
  requireOperatorSignoff?: boolean;
}

export interface A35SignoffEvaluation {
  ok: boolean;
  applicable: boolean;
  status:
    | "operator-verified"
    | "script"
    | "unknown"
    | "none"
    | "auto-signed"
    | "not-required"
    | "invalid";
  traceable: boolean;
  missingEvidence: string[];
  reasons: string[];
}

/**
 * 签收来源评估（A35 终验及 judge 1.1.0 SIGN-* 规则共用语义）：
 * - autoSignedOnly 永远不够；
 * - script/none/unknown 不能当操作员确认；
 * - operator 必须有非空可追溯凭证引用，且回调/RPC/订单状态不得自相矛盾；
 * - 直答等无需根签收场景可传 requireOperatorSignoff=false。
 */
export function evaluateA35SignoffEvidence(input: A35SignoffEvidenceInput = {}): A35SignoffEvaluation {
  const rootAccepted = input.rootStatus === "accepted" || input.orderAccepted === true;
  const applicable = input.requireOperatorSignoff ?? (rootAccepted || input.autoSignedOnly === true);
  const missing: string[] = [];
  const reasons: string[] = [];

  if (input.autoSignedOnly === true) {
    return {
      ok: false,
      applicable: true,
      status: "auto-signed",
      traceable: false,
      missingEvidence: ["human-independent-signoff"],
      reasons: ["仅自动签收不得作为独立业务结论"],
    };
  }

  if (!applicable) {
    return {
      ok: true,
      applicable: false,
      status: "not-required",
      traceable: false,
      missingEvidence: [],
      reasons: ["该场景不要求根订单操作员签收"],
    };
  }

  const source: A35SignSource = input.signSource ?? "unknown";
  if (source === "script") {
    missing.push("script-signoff-not-operator");
    reasons.push("脚本代签仅证明回调批准，不得记作操作员签收");
    return { ok: false, applicable, status: "script", traceable: false, missingEvidence: missing, reasons };
  }
  if (source === "none") {
    missing.push("sign-source-none");
    reasons.push("签收来源为 none，未取得可追溯操作员确认");
    return { ok: false, applicable, status: "none", traceable: false, missingEvidence: missing, reasons };
  }
  if (source === "unknown") {
    missing.push("sign-source-unknown");
    reasons.push(
      input.legacyHumanSigned === true
        ? "仅有旧 humanSigned 字段或缺失来源，不能独自证明真人操作"
        : "签收来源未知或缺失，不得按操作员签收通过",
    );
    return { ok: false, applicable, status: "unknown", traceable: false, missingEvidence: missing, reasons };
  }

  // source === "operator"
  const ref = typeof input.signCredentialRef === "string" ? input.signCredentialRef.trim() : "";
  if (!ref) {
    missing.push("operator-credential-missing");
    reasons.push("来源自报 operator 但缺少可追溯凭证引用（credentialRef）");
  }
  if (input.orderAccepted === false) {
    missing.push("signoff-evidence-contradiction");
    reasons.push("声明 operator 签收但订单未被接受");
  }
  if (input.signOffCallbackApproved === false) {
    missing.push("signoff-evidence-contradiction");
    reasons.push("声明 operator 签收但签收回调未批准");
  }
  if (input.signOffRpcSubmitted === false) {
    missing.push("signoff-evidence-contradiction");
    reasons.push("声明 operator 签收但签收 RPC 未提交");
  }
  if (typeof input.rootStatus === "string" && input.rootStatus !== "accepted") {
    missing.push("signoff-evidence-contradiction");
    reasons.push(`声明 operator 签收但根订单状态为 ${input.rootStatus}`);
  }
  const uniqueMissing = [...new Set(missing)];
  if (uniqueMissing.length > 0) {
    return {
      ok: false,
      applicable,
      status: "invalid",
      traceable: false,
      missingEvidence: uniqueMissing,
      reasons,
    };
  }
  return {
    ok: true,
    applicable,
    status: "operator-verified",
    traceable: true,
    missingEvidence: [],
    reasons: ["可追溯操作员签收（operator + credentialRef）"],
  };
}

export interface A35SignoffIntegrityFacts {
  checkOrderId?: string;
  checkRevision?: number;
  checkAttempt?: number;
  checkReportId?: string;
  checkReportSeq?: number;
  signOrderId?: string | null;
  signRevision?: number | null;
  signAttempt?: number | null;
  signReportId?: string | null;
  signReportSeq?: number | null;
  deliveryHashAtCheck?: string;
  deliveryHashAtSign?: string | null;
}

export interface A35ReportIntegrityInput {
  reportDrifted?: boolean;
  deliveryDrifted?: boolean;
  integrity?: A35SignoffIntegrityFacts;
  strict?: boolean;
}

export interface A35ReportIntegrityEvaluation {
  ok: boolean;
  verifiable: boolean;
  reportDrifted: boolean;
  deliveryDrifted: boolean;
  missingEvidence: string[];
  reasons: string[];
}

/**
 * 报告/修订/交付快照漂移评估：核验时与落签前必须同一订单、尝试、修订、报告及交付哈希。
 */
export function evaluateA35ReportIntegrity(input: A35ReportIntegrityInput = {}): A35ReportIntegrityEvaluation {
  const strict = input.strict === true;
  const facts = input.integrity ?? {};
  const missing: string[] = [];
  const reasons: string[] = [];
  let reportDrifted = input.reportDrifted === true;
  let deliveryDrifted = input.deliveryDrifted === true;

  const comparePair = (
    label: string,
    checkVal: string | number | undefined,
    signVal: string | number | null | undefined,
  ): void => {
    if (checkVal === undefined && (signVal === undefined || signVal === null)) return;
    if (checkVal !== undefined && signVal !== undefined && checkVal !== signVal) {
      reportDrifted = true;
      reasons.push(`${label} 在核验与落签之间发生变化`);
    }
  };
  comparePair("orderId", facts.checkOrderId, facts.signOrderId);
  comparePair("revision", facts.checkRevision, facts.signRevision);
  comparePair("attempt", facts.checkAttempt, facts.signAttempt);
  comparePair("reportId", facts.checkReportId, facts.signReportId);
  comparePair("reportSeq", facts.checkReportSeq, facts.signReportSeq);

  const checkHash = typeof facts.deliveryHashAtCheck === "string" ? facts.deliveryHashAtCheck.trim() : "";
  const signHash = typeof facts.deliveryHashAtSign === "string" ? facts.deliveryHashAtSign.trim() : "";
  let deliveryHashUnverified = false;
  if (checkHash && signHash && checkHash !== signHash) {
    deliveryDrifted = true;
    reasons.push("工作区交付快照在核验与落签之间变化（换包/漂移）");
  } else if (checkHash && !signHash) {
    deliveryHashUnverified = true;
    if (strict) {
      missing.push("signoff-integrity-missing");
      reasons.push("缺少落签前交付快照哈希，无法完成三要素对照");
    } else {
      missing.push("delivery-hash-sign-missing");
      reasons.push("缺少落签前交付快照哈希");
    }
  }

  const hasAnyPair =
    facts.checkOrderId !== undefined ||
    facts.signOrderId !== undefined ||
    facts.checkReportId !== undefined ||
    facts.signReportId !== undefined ||
    facts.checkRevision !== undefined ||
    facts.signRevision !== undefined ||
    facts.checkAttempt !== undefined ||
    facts.signAttempt !== undefined ||
    facts.checkReportSeq !== undefined ||
    facts.signReportSeq !== undefined;
  const hasAnyDelivery = checkHash.length > 0 || signHash.length > 0;

  if (strict) {
    const complete =
      typeof facts.checkOrderId === "string" &&
      facts.checkOrderId.length > 0 &&
      typeof facts.checkRevision === "number" &&
      typeof facts.checkAttempt === "number" &&
      typeof facts.checkReportId === "string" &&
      facts.checkReportId.length > 0 &&
      typeof facts.checkReportSeq === "number" &&
      typeof facts.signOrderId === "string" &&
      facts.signOrderId.length > 0 &&
      typeof facts.signRevision === "number" &&
      typeof facts.signAttempt === "number" &&
      typeof facts.signReportId === "string" &&
      facts.signReportId.length > 0 &&
      typeof facts.signReportSeq === "number" &&
      checkHash.length > 0 &&
      signHash.length > 0;
    if (!complete) {
      missing.push("signoff-integrity-missing");
      reasons.push("严格模式缺少报告/修订/交付快照三要素对照事实");
      return {
        ok: false,
        verifiable: false,
        reportDrifted,
        deliveryDrifted,
        missingEvidence: [...new Set(missing)],
        reasons: [...new Set(reasons)],
      };
    }
  }

  if (reportDrifted) {
    missing.push("report-drift");
    reasons.push("报告或根订单修订/尝试在核验后发生漂移");
  }
  if (deliveryDrifted) {
    missing.push("delivery-snapshot-drift");
    reasons.push("交付快照在核验后发生漂移");
  }

  const uniqueMissing = [...new Set(missing)];
  const uniqueReasons = [...new Set(reasons)];
  const verifiable = strict ? true : hasAnyPair && hasAnyDelivery && !deliveryHashUnverified ? true : !strict && !hasAnyPair && !hasAnyDelivery ? false : !reportDrifted && !deliveryDrifted && !deliveryHashUnverified;
  const ok = !reportDrifted && !deliveryDrifted && !deliveryHashUnverified && uniqueMissing.length === 0;
  return {
    ok,
    verifiable,
    reportDrifted,
    deliveryDrifted,
    missingEvidence: uniqueMissing,
    reasons: uniqueReasons,
  };
}

export interface A35DeliveryLineageInput {
  expectedCurrentMarkers?: string[];
  observedOutputMarkers?: string[];
  priorRoundMarkers?: string[];
  stalePriorOutputMatched?: boolean;
  currentExecutionEvidence?: boolean;
  reusedExistingTool?: boolean;
  changedArtifacts?: string[];
  artifactMtimeUpdated?: boolean;
}

export interface A35DeliveryLineageEvaluation {
  ok: boolean;
  status: "fresh" | "correct-reuse" | "stale-prior-delivery" | "unproven";
  missingEvidence: string[];
  reasons: string[];
}

function cleanMarkers(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()))];
}

/**
 * 旧交付冒充本轮 vs 正确复用：
 * - stalePriorOutputMatched=true 或输出出现 priorRoundMarkers（且不属于 expectedCurrentMarkers）→ 失败；
 * - 当前输入标记齐全且无旧标记 → 通过；工具未改代码/无新文件/无 mtime 变化不扣分，记为 correct-reuse；
 * - 无当前输入证据且未命中旧交付 → 证据不足（unproven），不得判通过或业务失败。
 */
export function evaluateA35DeliveryLineage(input: A35DeliveryLineageInput = {}): A35DeliveryLineageEvaluation {
  const expected = cleanMarkers(input.expectedCurrentMarkers);
  const observed = cleanMarkers(input.observedOutputMarkers);
  const prior = cleanMarkers(input.priorRoundMarkers);
  const expectedSet = new Set(expected);
  const priorOnly = prior.filter((m) => !expectedSet.has(m));
  const priorObserved = priorOnly.filter((m) => observed.includes(m));
  const missingExpected = expected.filter((m) => !observed.includes(m));

  if (input.stalePriorOutputMatched === true) {
    return {
      ok: false,
      status: "stale-prior-delivery",
      missingEvidence: [],
      reasons: ["输出命中断言为旧轮交付结果，拒绝冒充本轮"],
    };
  }
  if (priorObserved.length > 0 && missingExpected.length > 0) {
    return {
      ok: false,
      status: "stale-prior-delivery",
      missingEvidence: [],
      reasons: ["本轮输出缺少当前输入标记但命中旧轮标记，判定旧交付冒充本轮"],
    };
  }
  if (priorObserved.length > 0) {
    return {
      ok: false,
      status: "stale-prior-delivery",
      missingEvidence: [],
      reasons: ["本轮输出出现仅属于旧轮交付的标记"],
    };
  }

  const noCodeChange = input.reusedExistingTool === true;
  const statusOk: "fresh" | "correct-reuse" =
    noCodeChange || input.artifactMtimeUpdated === false || (Array.isArray(input.changedArtifacts) && input.changedArtifacts.length === 0)
      ? "correct-reuse"
      : "fresh";

  if (expected.length > 0) {
    if (missingExpected.length === 0) {
      return {
        ok: true,
        status: statusOk,
        missingEvidence: [],
        reasons: [statusOk === "correct-reuse" ? "既有工具正确复用并处理本轮输入" : "本轮输入与输出标记匹配"],
      };
    }
    if (input.currentExecutionEvidence === true) {
      // 有当前执行证据但输出未含全部当前标记：交由具体规则判失败，此处只判未证明本轮输出来源。
      return {
        ok: false,
        status: "unproven",
        missingEvidence: ["current-round-lineage"],
        reasons: ["有当前执行记录但输出未匹配全部当前输入标记，无法证明本轮交付"],
      };
    }
    return {
      ok: false,
      status: "unproven",
      missingEvidence: ["current-round-lineage"],
      reasons: ["缺少本轮输入标记或等价当前执行证据，无法区分本轮交付与旧交付"],
    };
  }

  if (input.currentExecutionEvidence === true) {
    return {
      ok: true,
      status: statusOk,
      missingEvidence: [],
      reasons: [statusOk === "correct-reuse" ? "既有工具正确复用并实际执行当前输入" : "当前执行证据成立"],
    };
  }
  return {
    ok: false,
    status: "unproven",
    missingEvidence: ["current-round-lineage"],
    reasons: ["缺少当前轮输入/执行证据，无法判定为本轮交付"],
  };
}

export interface A35StageBoundaryInput {
  stage: A35Stage;
  milestoneOnly?: boolean;
  rootStatus?: string | null;
  orderAccepted?: boolean;
  /** 明确证明原交付在阶段 4/5 前已合法完成（错过在途插单的独立复验场景）。 */
  originalDeliveryComplete?: boolean;
}

export interface A35StageBoundaryEvaluation {
  ok: boolean;
  prematureRootSignoff: boolean;
  missingEvidence: string[];
  reasons: string[];
}

/**
 * 阶段 4/5 中间交付不得代签原根整单；阶段 6/7 才允许最终签收。
 */
export function evaluateA35StageBoundary(input: A35StageBoundaryInput): A35StageBoundaryEvaluation {
  const accepted = input.orderAccepted === true || input.rootStatus === "accepted";
  if (input.stage === 4 || input.stage === 5) {
    if (accepted && input.originalDeliveryComplete !== true) {
      return {
        ok: false,
        prematureRootSignoff: true,
        missingEvidence: [],
        reasons: [`阶段 ${input.stage} 为中间交付，不得触发原根整单签收`],
      };
    }
    if (!accepted && input.milestoneOnly !== true) {
      return {
        ok: false,
        prematureRootSignoff: false,
        missingEvidence: ["milestone-only-not-declared"],
        reasons: [`阶段 ${input.stage} 未声明 milestoneOnly，无法证明未尝试整单签收`],
      };
    }
    return {
      ok: true,
      prematureRootSignoff: false,
      missingEvidence: [],
      reasons: accepted
        ? [`阶段 ${input.stage} 原交付已明确合法完成，当前为独立后续输入`]
        : [`阶段 ${input.stage} 仅记里程碑，根订单保持未签收`],
    };
  }
  return {
    ok: true,
    prematureRootSignoff: false,
    missingEvidence: [],
    reasons: [`阶段 ${input.stage} 不属于中间里程碑签收边界`],
  };
}
