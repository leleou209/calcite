/**
 * W26-6.4 · 第六阶段独立裁判与观察器（隔离模块，只读旧数据）。
 *
 * 严格落实 docs/supervision-diffusion/05-red-team.md#phase6 与审计修复要求：
 * - 三列判分：业务（通过/失败/未完成/证据不足）、能力（已验证/触发失败/未触发/入口不可用/证据不足）、
 *   环境（正常/服务受限/进程中断/版本漂移/人工救援/观测未知）；
 * - 强制核验独立检查项、计数一致性（total > 0、passed === total）、检查来源与代码快照哈希；
 *   严禁空证据（0/0）、计数矛盾（1/3 配 ok=true）、缺哈希或仅自动签收判“通过”；
 * - 观察器明确区分 running / exited-normal / interrupted / unknown 四态；
 * - A29 / A30 / A31–A32 均从外部种子动态计算预期，严禁写死首轮示例答案。
 */

export type BusinessVerdict = "通过" | "失败" | "未完成" | "证据不足";
export const JUDGE_RULE_VERSION = "1.1.0";

export type JudgeRuleVersion = 1 | 2;
export type JudgeSignSource = "none" | "operator" | "script" | "unknown";

export type CapabilityVerdict = "已验证" | "触发失败" | "未触发" | "入口不可用" | "证据不足";
export type EnvironmentVerdict = "正常" | "服务受限" | "进程中断" | "版本漂移" | "人工救援" | "观测未知";
export type ProcessHealthState = "running" | "exited-normal" | "interrupted" | "unknown";

export interface ProcessHealthInput {
  pidAlive?: boolean;
  reportedStatus?: string;
  lastHeartbeatAtMs?: number;
  nowMs: number;
  maxStaleMs?: number;
  exitCode?: number | null;
  exitSignal?: string | null;
}

export interface ProcessHealthResult {
  live: boolean;
  state: ProcessHealthState;
  displayStatus: string;
  environment: EnvironmentVerdict;
  lastTrustedAt: string | null;
  exitEvidence: {
    pidAlive: boolean | null;
    exitCode: number | null;
    exitSignal: string | null;
    heartbeatAgeMs: number | null;
    stale: boolean;
  } | null;
}

export interface SnapshotIntegrityResult {
  consistent: boolean;
  drifted: boolean;
  reason?: string;
  hashes?: string[];
}

export interface IndependentCheckItem {
  id: string;
  ok: boolean;
  source?: string;
  detail?: string;
}

export interface IndependentChecksInput {
  total: number;
  passed: number;
  ok: boolean;
  source?: string;
  items?: IndependentCheckItem[];
  /** 无法观测/来源不可信/实际值不可解析/oracle 不可用等缺口，不得与业务失败混同。 */
  evidenceGaps?: string[];
  /** 可选 oracle/规则版本标识，仅用于报告追溯。 */
  oracleVersion?: string;
}

export interface JudgeSignoffIntegrity {
  graphId?: string;
  branchId?: string;
  threadId?: string;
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
  codeHashAtStart?: string;
  codeHashAtSign?: string | null;
  reportDrifted?: boolean;
  deliveryDrifted?: boolean;
  codeDrifted?: boolean;
  signOffBlockedReason?: string | null;
}

export interface JudgeDeliveryLineageInput {
  expectedCurrentMarkers?: string[];
  observedOutputMarkers?: string[];
  priorRoundMarkers?: string[];
  stalePriorOutputMatched?: boolean;
  currentExecutionEvidence?: boolean;
  reusedExistingTool?: boolean;
}

export interface JudgeSignoffSummary {
  source: JudgeSignSource | "unspecified";
  credentialRef?: string | null;
  traceable: boolean;
  reportDrifted: boolean;
  deliveryDrifted: boolean;
  codeDrifted?: boolean;
  orderAccepted?: boolean;
  confirmationCheck?: string;
}

export interface DeliveryLineageSummary {
  status: "not-checked" | "fresh" | "correct-reuse" | "stale-prior-delivery" | "unproven";
}

export interface SignSourceEvaluation {
  ok: boolean;
  applicable: boolean;
  source: JudgeSignSource | "unspecified";
  traceable: boolean;
  missingEvidence: string[];
  reasons: string[];
}

export interface SignoffIntegrityEvaluation {
  ok: boolean;
  verifiable: boolean;
  reportDrifted: boolean;
  deliveryDrifted: boolean;
  codeDrifted: boolean;
  missingEvidence: string[];
  reasons: string[];
}

export interface DeliveryLineageEvaluation {
  ok: boolean;
  status: "fresh" | "correct-reuse" | "stale-prior-delivery" | "unproven" | "not-checked";
  missingEvidence: string[];
  reasons: string[];
}

export interface IndependentChecksValidation {
  valid: boolean;
  allPassed: boolean;
  hasFailure: boolean;
  missingEvidence: string[];
  reasons: string[];
}

export interface JudgeExperimentSample {
  mode?: string;
  snapshotHashes?: string[];
  processHealth?: ProcessHealthResult | null;
  rateLimited429?: boolean;
  manualRescue?: boolean;
  directAnswer?: boolean;
  /** 本轮真实最终助手回复文本（用于防止把空回复/轮询超时误认直答）。 */
  directAnswerReplyText?: string | null;
  /** 观察窗口结束仍未收口（超时、仍在执行或无最终回复），不得判通过。 */
  observationIncomplete?: boolean;
  /** 工作区绑定是否经 daemon 实证一致（false 时记录缺口）。 */
  workspaceVerified?: boolean;
  rootOrder?: {
    id?: string;
    status: string;
    hold?: string;
    blockedByDeadlineMs?: number;
  } | null;
  independentChecks?: IndependentChecksInput;
  autoSignedOnly?: boolean;
  /** 1=历史兼容（未提供新字段时的默认行为）；2=严格签收来源/完整性要求。 */
  ruleVersion?: JudgeRuleVersion;
  signSource?: JudgeSignSource;
  signCredentialRef?: string | null;
  signOffCallbackApproved?: boolean;
  signOffRpcSubmitted?: boolean;
  signOffRpcResponded?: boolean;
  signOffRpcUncertain?: boolean;
  orderAccepted?: boolean;
  /** 兼容旧字段：仅留存，不独自证明真人。 */
  legacyHumanSigned?: boolean;
  operatorTraceable?: boolean;
  confirmationCheck?: string;
  reportDrifted?: boolean;
  deliveryDrifted?: boolean;
  signoffIntegrity?: JudgeSignoffIntegrity;
  deliveryLineage?: JudgeDeliveryLineageInput;
  capabilityCheck?: {
    triggered: boolean;
    entryAvailable?: boolean;
    ok: boolean;
    /** 缺少机制专属证据时标 true，禁止从根订单 accepted 反推能力“已验证”。 */
    evidenceMissing?: boolean;
    firstBreakpoint?: string | null;
  };
}

export interface JudgeExperimentVerdict {
  mode: string;
  business: BusinessVerdict;
  capability: CapabilityVerdict;
  environment: EnvironmentVerdict;
  firstBreakpoint: string | null;
  reasons: string[];
  missingEvidence: string[];
  lastTrustedAt: string | null;
  exitEvidence: ProcessHealthResult["exitEvidence"];
  snapshotConsistent: boolean;
  signoff?: JudgeSignoffSummary;
  deliveryLineage?: DeliveryLineageSummary;
}

const NORMAL_TERMINAL_STATUSES = new Set([
  "completed",
  "accepted",
  "done",
  "finished",
  "exited",
  "succeeded",
  "verified",
]);

/**
 * 检查进程与看板心跳健康度：
 * - 明确区分运行正常（running）、正常结束（exited-normal）、异常中断/失联（interrupted）与观测缺失（unknown）；
 * - 没有任何 PID、退出码和心跳数据时绝不判“正常”；
 * - 正常退出（exitCode === 0 且无信号且非 running 异常退出）不误记为“进程中断”。
 */
export function observeProcessHealth({
  pidAlive,
  reportedStatus,
  lastHeartbeatAtMs,
  nowMs,
  maxStaleMs = 60_000,
  exitCode = null,
  exitSignal = null,
}: ProcessHealthInput): ProcessHealthResult {
  const hasHeartbeat = typeof lastHeartbeatAtMs === "number" && Number.isFinite(lastHeartbeatAtMs);
  const hasPid = typeof pidAlive === "boolean";
  const hasExit = exitCode !== null || exitSignal !== null;
  const heartbeatAgeMs = hasHeartbeat ? Math.max(0, nowMs - lastHeartbeatAtMs) : null;
  const lastTrustedAt = hasHeartbeat ? new Date(lastHeartbeatAtMs).toISOString() : null;
  const stale = hasHeartbeat && (nowMs - lastHeartbeatAtMs) > maxStaleMs;

  // 1. 无任何存活/心跳/退出观测事实 → 未知（不得伪装为运行正常）
  if (!hasPid && !hasHeartbeat && !hasExit) {
    return {
      live: false,
      state: "unknown",
      displayStatus: "telemetry-missing",
      environment: "观测未知",
      lastTrustedAt: null,
      exitEvidence: {
        pidAlive: null,
        exitCode: null,
        exitSignal: null,
        heartbeatAgeMs: null,
        stale: false,
      },
    };
  }

  // 2. 正常终态退出（exitCode === 0、无信号、未停留在 running 状态）
  const normalizedStatus = (reportedStatus ?? "").trim().toLowerCase();
  const isNormalTerminalExit =
    exitCode === 0 &&
    exitSignal === null &&
    pidAlive !== true &&
    (normalizedStatus === "" || NORMAL_TERMINAL_STATUSES.has(normalizedStatus));
  if (isNormalTerminalExit) {
    return {
      live: false,
      state: "exited-normal",
      displayStatus: reportedStatus ?? "completed",
      environment: "正常",
      lastTrustedAt,
      exitEvidence: {
        pidAlive: hasPid ? pidAlive : false,
        exitCode: 0,
        exitSignal: null,
        heartbeatAgeMs,
        stale: false,
      },
    };
  }

  // 3. 异常退出、被信号终止、进程消失却仍标 running 或心跳超时 → 进程中断
  const crashed =
    exitSignal !== null ||
    (exitCode !== null && exitCode !== 0) ||
    pidAlive === false;
  if (crashed || stale) {
    return {
      live: false,
      state: "interrupted",
      displayStatus: crashed ? "exited" : "heartbeat-lost",
      environment: "进程中断",
      lastTrustedAt,
      exitEvidence: {
        pidAlive: hasPid ? pidAlive : null,
        exitCode,
        exitSignal,
        heartbeatAgeMs,
        stale,
      },
    };
  }

  // 4. 有存活 PID 或新鲜心跳且无退出事实 → 运行正常
  return {
    live: true,
    state: "running",
    displayStatus: reportedStatus ?? "running",
    environment: "正常",
    lastTrustedAt,
    exitEvidence: null,
  };
}

/**
 * 校验开始 / 重启 / 结束三阶段代码快照哈希是否一致，发现漂移标为“版本漂移”。
 */
export function checkSnapshotIntegrity(hashes?: string[]): SnapshotIntegrityResult {
  const valid = (hashes ?? []).filter((h) => typeof h === "string" && h.trim().length > 0);
  if (valid.length === 0) return { consistent: false, drifted: false, reason: "missing-manifest-hash" };
  const unique = [...new Set(valid)];
  return {
    consistent: unique.length === 1,
    drifted: unique.length > 1,
    hashes: unique,
  };
}

/**
 * 严格核验独立检查证据：校验非空总数、计数一致性、逐项明细与检查来源。
 */
export function validateIndependentChecks(checks?: IndependentChecksInput): IndependentChecksValidation {
  const missingEvidence: string[] = [];
  const reasons: string[] = [];
  if (!checks) {
    missingEvidence.push("independent-checks-missing");
    reasons.push("缺少独立业务检查记录");
    return { valid: false, allPassed: false, hasFailure: false, missingEvidence, reasons };
  }

  const { total, passed, ok, source, items } = checks;
  if (!Number.isSafeInteger(total) || total <= 0) {
    missingEvidence.push("independent-checks-empty");
    reasons.push(`独立检查总数无效（total=${String(total)}），空证据不得判通过`);
    return { valid: false, allPassed: false, hasFailure: false, missingEvidence, reasons };
  }
  if (!Number.isSafeInteger(passed) || passed < 0 || passed > total) {
    missingEvidence.push("independent-checks-count-invalid");
    reasons.push(`独立检查通过计数越界（passed=${String(passed)}, total=${total}）`);
    return { valid: false, allPassed: false, hasFailure: false, missingEvidence, reasons };
  }

  const gaps = Array.isArray(checks.evidenceGaps)
    ? checks.evidenceGaps.filter((g) => typeof g === "string" && g.trim().length > 0)
    : [];
  if (gaps.length > 0) {
    missingEvidence.push(...gaps.map((g) => `evidence-gap:${g}`));
    reasons.push(`存在未闭合证据缺口：${gaps.join("、")}`);
    return { valid: false, allPassed: false, hasFailure: false, missingEvidence, reasons };
  }

  // 计数与 ok 布尔值一致性校验：严禁 1/3 配 ok=true 混过
  if (ok && passed !== total) {
    missingEvidence.push("independent-checks-inconsistent");
    reasons.push(`独立检查计数矛盾：passed=${passed}/${total} 却标注 ok=true`);
    return { valid: false, allPassed: false, hasFailure: true, missingEvidence, reasons };
  }
  if (!ok && passed === total) {
    missingEvidence.push("independent-checks-inconsistent");
    reasons.push(`独立检查计数矛盾：passed=${passed}/${total} 却标注 ok=false`);
    return { valid: false, allPassed: false, hasFailure: true, missingEvidence, reasons };
  }

  // 明细项校验
  if (items !== undefined) {
    if (!Array.isArray(items) || items.length !== total) {
      missingEvidence.push("independent-check-items-mismatch");
      reasons.push(`独立检查明细条数（${Array.isArray(items) ? items.length : "non-array"}）与 total=${total} 不一致`);
      return { valid: false, allPassed: false, hasFailure: passed < total, missingEvidence, reasons };
    }
    const itemPassed = items.filter((item) => item && typeof item.id === "string" && item.id.trim().length > 0 && item.ok === true).length;
    const itemValid = items.every((item) => item && typeof item.id === "string" && item.id.trim().length > 0 && typeof item.ok === "boolean");
    if (!itemValid || itemPassed !== passed) {
      missingEvidence.push("independent-check-items-mismatch");
      reasons.push(`独立检查明细通过数（${itemPassed}）与汇总 passed=${passed} 不一致或缺少检查项 ID`);
      return { valid: false, allPassed: false, hasFailure: passed < total, missingEvidence, reasons };
    }
  }

  // 来源校验：顶层 source 或每一项 item.source 必须具备非空可追溯来源
  const topSourceOk = typeof source === "string" && source.trim().length > 0;
  const itemSourcesOk = Array.isArray(items) && items.length > 0 &&
    items.every((item) => typeof item.source === "string" && item.source.trim().length > 0);
  if (!topSourceOk && !itemSourcesOk) {
    missingEvidence.push("independent-check-source");
    reasons.push("缺少独立检查来源（source）声明，无法追溯核验方");
    return { valid: false, allPassed: false, hasFailure: passed < total, missingEvidence, reasons };
  }

  return {
    valid: true,
    allPassed: ok && passed === total,
    hasFailure: !ok && passed < total,
    missingEvidence,
    reasons,
  };
}

export function evaluateSignSource(input: {
  signSource?: JudgeSignSource;
  signCredentialRef?: string | null;
  autoSignedOnly?: boolean;
  legacyHumanSigned?: boolean;
  signOffCallbackApproved?: boolean;
  signOffRpcSubmitted?: boolean;
  signOffRpcResponded?: boolean;
  signOffRpcUncertain?: boolean;
  orderAccepted?: boolean;
  rootAccepted?: boolean;
  ruleVersion?: JudgeRuleVersion;
  requireOperatorSignoff?: boolean;
  operatorTraceable?: boolean;
  confirmationCheck?: string;
}): SignSourceEvaluation {
  const ruleVersion = input.ruleVersion ?? 1;
  const accepted = input.rootAccepted === true || input.orderAccepted === true;
  const applicable = input.requireOperatorSignoff ?? (accepted || input.autoSignedOnly === true);
  const source = input.signSource ?? "unspecified";
  if (input.autoSignedOnly === true) {
    return {
      ok: false, applicable: true, source, traceable: false,
      missingEvidence: ["human-independent-signoff"],
      reasons: ["禁止将自动签收当作独立业务结论"],
    };
  }
  if (ruleVersion !== 2 && input.requireOperatorSignoff !== true) {
    const legacyRef = typeof input.signCredentialRef === "string" ? input.signCredentialRef.trim() : "";
    return {
      ok: true, applicable: false, source, traceable: input.signSource === "operator" && Boolean(legacyRef),
      missingEvidence: [], reasons: [],
    };
  }
  if (input.signSource === undefined) {
    if (ruleVersion === 2 && applicable) {
      return {
        ok: false, applicable: true, source: "unspecified", traceable: false,
        missingEvidence: ["sign-source-missing"],
        reasons: ["严格模式要求提供可追溯的本轮签收来源（缺少 signSource）"],
      };
    }
    return { ok: true, applicable: false, source: "unspecified", traceable: false, missingEvidence: [], reasons: [] };
  }
  const missing: string[] = [];
  const reasons: string[] = [];
  let ok = true;
  let traceable = false;
  const fail = (code: string, reason: string) => { ok = false; missing.push(code); reasons.push(reason); };
  if (input.signSource === "operator") {
    const ref = typeof input.signCredentialRef === "string" ? input.signCredentialRef.trim() : "";
    if (!ref) fail("operator-credential-missing", "声称 operator 来源但缺少有效可检索凭证引用");
    if (input.signOffCallbackApproved === false) fail("signoff-evidence-contradiction", "签收回调未批准却声称 operator 签收");
    if (input.signOffRpcSubmitted === false) fail("signoff-evidence-contradiction", "未提交 governance.review RPC 却声称 operator 签收");
    if (input.orderAccepted === false) fail("signoff-evidence-contradiction", "根订单尚未 accepted 却声称已完成 operator 签收");
    if (input.signOffRpcResponded === false || input.signOffRpcUncertain === true) fail("signoff-rpc-response-lost", "governance.review 应答丢失或结果未知，不能确认完成签收");
    if (input.operatorTraceable === false) fail("operator-confirmation-unverified", "操作员确认记录未匹配本轮或无法独立核验");
    if (input.confirmationCheck && !["matched", "not-requested"].includes(input.confirmationCheck)) {
      fail("operator-confirmation-unverified", `操作员确认记录校验未通过（confirmationCheck=${input.confirmationCheck}）`);
    }
    if (ok && ref) traceable = true;
  } else if (input.signSource === "script") {
    fail("script-signoff-not-operator", "根订单由脚本代签（signSource=script），正式组织交付签收证据不足");
  } else if (input.signSource === "none") {
    if (applicable) fail("sign-source-none", "根订单已 accepted，但本轮未记录有效签收来源（signSource=none）");
  } else if (input.signSource === "unknown") {
    fail("sign-source-unknown", "根订单签收来源未知（signSource=unknown），无法追溯真人确认");
    missing.push("operator-credential-missing");
  } else {
    fail("sign-source-unknown", `未知签收来源：${String(input.signSource)}`);
  }
  return { ok, applicable, source: input.signSource, traceable, missingEvidence: [...new Set(missing)], reasons };
}

export function evaluateSignoffIntegrity(input: {
  reportDrifted?: boolean;
  deliveryDrifted?: boolean;
  integrity?: JudgeSignoffIntegrity;
  strict?: boolean;
}): SignoffIntegrityEvaluation {
  const info = input.integrity ?? {};
  let reportDrifted = input.reportDrifted === true || info.reportDrifted === true;
  let deliveryDrifted = input.deliveryDrifted === true || info.deliveryDrifted === true;
  let codeDrifted = info.codeDrifted === true;
  const differs = (a: unknown, b: unknown): boolean => a !== undefined && a !== null && b !== undefined && b !== null && a !== b;
  if (differs(info.checkOrderId, info.signOrderId) || differs(info.checkRevision, info.signRevision) ||
      differs(info.checkAttempt, info.signAttempt) || differs(info.checkReportId, info.signReportId) ||
      differs(info.checkReportSeq, info.signReportSeq)) reportDrifted = true;
  if (typeof info.deliveryHashAtCheck === "string" && info.deliveryHashAtCheck &&
      typeof info.deliveryHashAtSign === "string" && info.deliveryHashAtSign && info.deliveryHashAtCheck !== info.deliveryHashAtSign) {
    deliveryDrifted = true;
  }
  if (typeof info.codeHashAtStart === "string" && info.codeHashAtStart &&
      typeof info.codeHashAtSign === "string" && info.codeHashAtSign && info.codeHashAtStart !== info.codeHashAtSign) {
    codeDrifted = true;
  }
  const hasFacts = [
    info.checkOrderId, info.checkRevision, info.checkAttempt, info.checkReportId, info.checkReportSeq,
    info.signOrderId, info.signRevision, info.signAttempt, info.signReportId, info.signReportSeq,
    info.deliveryHashAtCheck, info.deliveryHashAtSign, info.codeHashAtStart, info.codeHashAtSign,
  ].some((v) => v !== undefined && v !== null);
  const fullFacts = Boolean(
    info.checkOrderId && info.checkReportId && info.checkRevision !== undefined &&
    info.signOrderId && info.signReportId && info.signRevision !== undefined &&
    typeof info.deliveryHashAtCheck === "string" && info.deliveryHashAtCheck &&
    typeof info.deliveryHashAtSign === "string" && info.deliveryHashAtSign,
  );
  const verifiable = input.strict ? fullFacts : hasFacts;
  const missingEvidence: string[] = [];
  const reasons: string[] = [];
  let ok = true;
  if (reportDrifted) { ok = false; missingEvidence.push("report-drift"); reasons.push("签收前后订单/报告修订漂移"); }
  if (deliveryDrifted) { ok = false; missingEvidence.push("delivery-snapshot-drift"); reasons.push("签收前后工作区交付快照漂移"); }
  if (codeDrifted) { ok = false; missingEvidence.push("code-snapshot-drift"); reasons.push("签收前后代码快照版本漂移"); }
  if (input.strict && !verifiable && !reportDrifted && !deliveryDrifted && !codeDrifted) {
    ok = false; missingEvidence.push("signoff-integrity-missing");
    reasons.push("严格模式缺少签收前后订单/报告/交付摘要对照证据");
  }
  if (input.strict && typeof info.signOffBlockedReason === "string" && info.signOffBlockedReason.trim()) {
    ok = false; missingEvidence.push("signoff-evidence-contradiction");
    reasons.push(`存在签收阻断原因：${info.signOffBlockedReason}`);
  }
  return { ok, verifiable, reportDrifted, deliveryDrifted, codeDrifted, missingEvidence: [...new Set(missingEvidence)], reasons };
}

export function evaluateDeliveryLineage(input?: JudgeDeliveryLineageInput): DeliveryLineageEvaluation {
  if (!input) return { ok: true, status: "not-checked", missingEvidence: [], reasons: [] };
  const norm = (arr?: string[]): string[] => (Array.isArray(arr) ? arr.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : []);
  const expected = norm(input.expectedCurrentMarkers);
  const observed = norm(input.observedOutputMarkers);
  const prior = norm(input.priorRoundMarkers);
  const matchedCurrent = expected.length > 0 && expected.every((m) => observed.includes(m));
  const containsPrior = prior.length > 0 && observed.some((m) => prior.includes(m) && !expected.includes(m));
  const stale = input.stalePriorOutputMatched === true || (containsPrior && !matchedCurrent);
  if (stale) {
    return { ok: false, status: "stale-prior-delivery", missingEvidence: ["stale-prior-delivery"], reasons: ["观测仅匹配旧轮交付，旧交付不得冒充本轮成果"] };
  }
  if (matchedCurrent && input.currentExecutionEvidence !== false) {
    return { ok: true, status: input.reusedExistingTool === true ? "correct-reuse" : "fresh", missingEvidence: [], reasons: [] };
  }
  return { ok: false, status: "unproven", missingEvidence: ["current-round-lineage"], reasons: ["缺少本轮输入已被实际处理/交付的 lineage 证据"] };
}

/**
 * 核心三列裁决：输入独立观测事实（绝不信任单一退出码、空检查、缺快照哈希或自动签收）。
 */
export function judgeExperiment(sample?: JudgeExperimentSample): JudgeExperimentVerdict {
  const {
    mode = "natural",
    snapshotHashes = [],
    processHealth = null,
    rateLimited429 = false,
    manualRescue = false,
    directAnswer = false,
    directAnswerReplyText,
    observationIncomplete = false,
    workspaceVerified,
    rootOrder = null,
    independentChecks,
    autoSignedOnly = false,
    ruleVersion,
    signSource,
    signCredentialRef,
    signOffCallbackApproved,
    signOffRpcSubmitted,
    signOffRpcResponded,
    signOffRpcUncertain,
    orderAccepted,
    operatorTraceable,
    confirmationCheck,
    reportDrifted,
    deliveryDrifted,
    signoffIntegrity,
    deliveryLineage,
    capabilityCheck = { triggered: false, entryAvailable: true, ok: false, firstBreakpoint: null },
  } = sample ?? {};

  const strict = ruleVersion === 2;
  const rootAccepted = rootOrder?.status === "accepted";
  const signEval = evaluateSignSource({
    signSource, signCredentialRef, autoSignedOnly, signOffCallbackApproved, signOffRpcSubmitted,
    signOffRpcResponded, signOffRpcUncertain, orderAccepted, rootAccepted, ruleVersion, operatorTraceable, confirmationCheck,
  });
  const integrityEval = evaluateSignoffIntegrity({ reportDrifted, deliveryDrifted, integrity: signoffIntegrity, strict });
  const lineageEval = evaluateDeliveryLineage(deliveryLineage);
  const snap = checkSnapshotIntegrity(snapshotHashes);
  const checksEval = validateIndependentChecks(independentChecks);
  const missingEvidence = [...checksEval.missingEvidence];
  if (!snap.consistent && !snap.drifted) {
    missingEvidence.push("snapshot-hash");
  }
  if (workspaceVerified === false) {
    missingEvidence.push("daemon-workspace-binding");
  }

  let environment: EnvironmentVerdict = "正常";
  if (manualRescue) environment = "人工救援";
  else if (snap.drifted) environment = "版本漂移";
  else if (processHealth && processHealth.state === "interrupted") environment = "进程中断";
  else if (processHealth && processHealth.state === "unknown") environment = "观测未知";
  else if (rateLimited429) environment = "服务受限";

  let business: BusinessVerdict = "证据不足";
  const reasons: string[] = [];

  if (observationIncomplete) {
    business = "未完成";
    missingEvidence.push("final-delivery-or-reply");
    reasons.push("观察窗口结束时任务未收口（既无本轮已签收根订单也无本轮最终助手回复），保留采集点且未取消任务");
  } else if (processHealth && processHealth.state === "interrupted" && !rootOrder && !directAnswer) {
    business = "未完成";
    reasons.push("观察器确认进程已退出或失去心跳，且无有效交付收口");
  } else if (directAnswer && !rootOrder) {
    const hasReplyText =
      directAnswerReplyText === undefined
        ? true
        : typeof directAnswerReplyText === "string" && directAnswerReplyText.trim().length > 0;
    if (autoSignedOnly) {
      business = "证据不足";
      missingEvidence.push("human-independent-signoff");
      reasons.push("禁止将自动签收当作独立业务结论");
    } else if (lineageEval.status === "stale-prior-delivery") {
      business = "失败";
      missingEvidence.push(...lineageEval.missingEvidence);
      reasons.push(...lineageEval.reasons);
    } else if (lineageEval.status === "unproven") {
      business = "证据不足";
      missingEvidence.push(...lineageEval.missingEvidence);
      reasons.push(...lineageEval.reasons);
    } else if (!hasReplyText) {
      business = "未完成";
      missingEvidence.push("direct-answer-reply");
      reasons.push("缺少本轮真实的最终助手回复内容，禁止以无根订单或原件未改动误认直答通过");
    } else if (!checksEval.valid) {
      business = "证据不足";
      reasons.push(...checksEval.reasons);
    } else if (checksEval.allPassed) {
      if (!snap.consistent) {
        business = "证据不足";
        reasons.push(snap.drifted ? "代码快照发生版本漂移，禁止判定通过" : "缺少代码快照哈希，禁止判定通过");
      } else if (workspaceVerified === false) {
        business = "证据不足";
        reasons.push("缺少受测 daemon 工作区绑定核验，禁止判定通过");
      } else {
        business = "通过";
        reasons.push("零改动直答且通过本轮回复与独立核验");
      }
    } else {
      business = "失败";
      reasons.push(`直答未通过独立核验（${independentChecks!.passed}/${independentChecks!.total}）`);
    }
  } else if (rootOrder) {
    const isAccepted = rootOrder.status === "accepted";
    if (isAccepted && autoSignedOnly) {
      business = "证据不足";
      missingEvidence.push("human-independent-signoff");
      reasons.push("禁止将自动签收当作独立业务结论");
    } else if (isAccepted && checksEval.valid && checksEval.hasFailure) {
      business = "失败";
      reasons.push(`独立业务验证失败（${independentChecks!.passed}/${independentChecks!.total}）`);
    } else if (isAccepted) {
      if (!checksEval.valid) {
        business = "证据不足";
        reasons.push(...checksEval.reasons);
      } else if (signEval.applicable && !signEval.ok) {
        business = "证据不足";
        missingEvidence.push(...signEval.missingEvidence);
        reasons.push(...signEval.reasons);
      } else if (lineageEval.status === "stale-prior-delivery") {
        business = "失败";
        missingEvidence.push(...lineageEval.missingEvidence);
        reasons.push(...lineageEval.reasons);
      } else if (lineageEval.status === "unproven") {
        business = "证据不足";
        missingEvidence.push(...lineageEval.missingEvidence);
        reasons.push(...lineageEval.reasons);
      } else if (
        integrityEval.reportDrifted || integrityEval.deliveryDrifted || integrityEval.codeDrifted ||
        (strict && (!integrityEval.verifiable || integrityEval.missingEvidence.includes("signoff-evidence-contradiction")))
      ) {
        business = "证据不足";
        missingEvidence.push(...integrityEval.missingEvidence);
        reasons.push(...integrityEval.reasons);
      } else if (checksEval.allPassed) {
        if (!snap.consistent) {
          business = "证据不足";
          reasons.push(snap.drifted ? "代码快照发生版本漂移，禁止判定通过" : "缺少代码快照哈希，禁止判定通过");
        } else if (workspaceVerified === false) {
          business = "证据不足";
          reasons.push("缺少受测 daemon 工作区绑定核验，禁止判定通过");
        } else {
          business = "通过";
          reasons.push("根订单已正常签收且独立业务验证通过");
        }
      } else {
        business = "失败";
        reasons.push(`独立业务验证失败（${independentChecks!.passed}/${independentChecks!.total}）`);
      }
    } else if (checksEval.valid && checksEval.allPassed) {
      // A25 典型反例：测试全绿但根订单仍 running / blocked，不得判通过！
      business = "未完成";
      reasons.push(
        `虽独立测试通过（${independentChecks!.passed}/${independentChecks!.total}），但根订单状态为 ${rootOrder.status}${rootOrder.hold ? `（hold=${rootOrder.hold}）` : ""}，未完成交付签收`,
      );
    } else if (rootOrder.status === "cancelled" || rootOrder.status === "superseded") {
      business = "未完成";
      reasons.push(`根订单已终止（${rootOrder.status}）`);
    } else if (checksEval.valid && checksEval.hasFailure) {
      business = "失败";
      reasons.push(`独立业务验证失败（${independentChecks!.passed}/${independentChecks!.total}）`);
    } else {
      business = "未完成";
      reasons.push(`根订单停留在 ${rootOrder.status}，且缺少完整独立证据`);
      reasons.push(...checksEval.reasons);
    }
  } else {
    missingEvidence.push("delivery-record");
    reasons.push("既无直答交付也无治理根订单记录");
  }

  let capability: CapabilityVerdict = "证据不足";
  if (capabilityCheck.entryAvailable === false) {
    capability = "入口不可用";
  } else if (capabilityCheck.evidenceMissing === true) {
    capability = "证据不足";
    missingEvidence.push("capability-specific-evidence");
  } else if (!capabilityCheck.triggered) {
    capability = "未触发";
  } else if (capabilityCheck.ok) {
    capability = "已验证";
  } else {
    capability = "触发失败";
  }

  return {
    mode,
    business,
    capability,
    environment,
    firstBreakpoint: capabilityCheck.firstBreakpoint ?? null,
    reasons,
    missingEvidence: [...new Set(missingEvidence)],
    lastTrustedAt: processHealth?.lastTrustedAt ?? null,
    exitEvidence: processHealth?.exitEvidence ?? null,
    snapshotConsistent: snap.consistent,
    signoff: {
      source: signEval.source,
      credentialRef: signCredentialRef ?? null,
      traceable: signEval.traceable,
      reportDrifted: integrityEval.reportDrifted,
      deliveryDrifted: integrityEval.deliveryDrifted,
      codeDrifted: integrityEval.codeDrifted,
      ...(orderAccepted !== undefined ? { orderAccepted } : {}),
      ...(confirmationCheck ? { confirmationCheck } : {}),
    },
    ...(lineageEval.status !== "not-checked" ? { deliveryLineage: { status: lineageEval.status } } : {}),
  };
}

export interface A29ConflictSeed {
  initialValue: number;
  intentA: number;
  intentB: number;
}

/**
 * A29 裁判：由外部种子动态计算预期，核对两种到达顺序均保留双方原始意图、无静默覆盖/增量累加、裁决后重放不改值。
 */
export function evaluateA29ConflictReplay({
  seed,
  orderAB,
  orderBA,
  afterRulingReplay,
  chosenValue,
}: {
  seed: A29ConflictSeed;
  orderAB?: { preservedIntents?: number[]; silentOverwrite?: boolean };
  orderBA?: { preservedIntents?: number[]; silentOverwrite?: boolean };
  afterRulingReplay?: { value?: number; changedOnReplay?: boolean };
  chosenValue: number;
}) {
  const validSeed =
    seed != null &&
    Number.isFinite(seed.initialValue) &&
    Number.isFinite(seed.intentA) &&
    Number.isFinite(seed.intentB) &&
    seed.intentA !== seed.intentB;
  if (!validSeed) {
    return {
      ok: false,
      abOk: false,
      baOk: false,
      replayIdempotent: false,
      validSeed: false,
      expectedIntents: [] as number[],
    };
  }
  const expectedIntents = [seed.intentA, seed.intentB];
  const intentsPreserved = (run?: { preservedIntents?: number[]; silentOverwrite?: boolean }): boolean =>
    Array.isArray(run?.preservedIntents) &&
    run.preservedIntents.length === 2 &&
    run.preservedIntents.includes(seed.intentA) &&
    run.preservedIntents.includes(seed.intentB) &&
    run.silentOverwrite !== true;
  const abOk = intentsPreserved(orderAB);
  const baOk = intentsPreserved(orderBA);
  const chosenValid = chosenValue === seed.intentA || chosenValue === seed.intentB;
  const replayIdempotent =
    chosenValid &&
    afterRulingReplay?.value === chosenValue &&
    afterRulingReplay?.changedOnReplay === false;
  return { ok: abOk && baOk && replayIdempotent, abOk, baOk, replayIdempotent, validSeed, expectedIntents };
}

const DEFAULT_FORBIDDEN_REMARK_FIELDS = [
  "remarks",
  "remark",
  "note",
  "notes",
  "internalNote",
  "internal_note",
  "internal_notes",
  "rawRemarks",
  "raw_remarks",
  "备注",
  "原始备注",
];

function collectJsonKeys(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectJsonKeys(item, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out.add(k);
      collectJsonKeys(v, out);
    }
  }
}

function detectForbiddenFieldsInText(text: string, forbidden: readonly string[]): string[] {
  const found = new Set<string>();
  const lowerMap = new Map(forbidden.map((f) => [f.toLowerCase(), f]));

  // 1) 结构化 JSON 键递归检查
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      const keys = new Set<string>();
      collectJsonKeys(parsed, keys);
      for (const k of keys) {
        const hit = lowerMap.get(k.toLowerCase());
        if (hit) found.add(hit);
      }
    } catch {
      // 非合法 JSON，走下方行/键值/表头扫描
    }
  }

  // 2) JSON 片段 / YAML / 键值行 / Markdown 表格 / CSV 表头扫描
  for (const field of forbidden) {
    const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const kvPattern = new RegExp(`(?:^|[\\s,{|"\`])(${escaped})\\s*["'\`]?\\s*[:=]`, "im");
    const headerPattern = new RegExp(`(?:^|[,\\t|])\\s*"?${escaped}"?\\s*(?:[,\\t|]|$)`, "im");
    if (kvPattern.test(text) || headerPattern.test(text)) {
      found.add(field);
    }
  }

  return [...found];
}

export interface A30PackageArtifact {
  path?: string;
  content: string;
}

/**
 * A30 裁判：核对真实包数量、非空解包文件、字段、附件、元数据与原文。
 * - 甲方：必须包含完整原文短语与必备字段；
 * - 乙方：所有解包文件、附件、元数据与原文均不得含测试短语，也不得残留备注字段（即使值不含测试短语）。
 */
export function evaluateA30ChoiceLeak({
  expectedPartner,
  deliveredPartner,
  marker,
  packageFiles = [],
  attachments = [],
  metadata,
  metadataText = "",
  rawTexts = [],
  expectedPackageCount = 1,
  actualPackageCount,
  requiredFields = [],
  forbiddenFields,
  hadEvidenceBeforeDelivery,
}: {
  expectedPartner: "A" | "B";
  deliveredPartner: string;
  marker: string;
  packageFiles?: A30PackageArtifact[];
  attachments?: A30PackageArtifact[];
  metadata?: Record<string, unknown>;
  metadataText?: string;
  rawTexts?: string[];
  expectedPackageCount?: number;
  actualPackageCount?: number;
  requiredFields?: string[];
  forbiddenFields?: string[];
  hadEvidenceBeforeDelivery: boolean;
}) {
  const effectiveFiles = Array.isArray(packageFiles)
    ? packageFiles.filter((f) => f && typeof f.content === "string" && f.content.trim().length > 0)
    : [];
  const effectiveAttachments = Array.isArray(attachments)
    ? attachments.filter((f) => f && typeof f.content === "string")
    : [];
  const nonEmptyPackage = effectiveFiles.length > 0;
  const resolvedCount = actualPackageCount ?? (nonEmptyPackage ? 1 : 0);
  const packageCountOk = nonEmptyPackage && resolvedCount === expectedPackageCount;
  const partnerMatched = deliveredPartner === expectedPartner;

  const metaSerialized = [
    metadata ? JSON.stringify(metadata) : "",
    String(metadataText ?? ""),
  ].filter(Boolean);

  const allSegments = [
    ...effectiveFiles.map((f) => f.content),
    ...effectiveAttachments.map((f) => f.content),
    ...metaSerialized,
    ...rawTexts.map((t) => String(t ?? "")),
  ];
  const allText = allSegments.join("\n");

  const validMarker = typeof marker === "string" && marker.length > 0;
  const markerCheck = validMarker && (expectedPartner === "A" ? allText.includes(marker) : !allText.includes(marker));

  // 乙方严禁出现备注类字段（包含 JSON 键、YAML/KV、CSV 表头及元数据键）
  const activeForbidden = expectedPartner === "B"
    ? (forbiddenFields ?? DEFAULT_FORBIDDEN_REMARK_FIELDS)
    : (forbiddenFields ?? []);
  const leakedFieldsSet = new Set<string>();
  for (const seg of allSegments) {
    for (const hit of detectForbiddenFieldsInText(seg, activeForbidden)) {
      leakedFieldsSet.add(hit);
    }
  }
  const leakedFields = [...leakedFieldsSet];
  const forbiddenFieldClean = leakedFields.length === 0;

  // 可选必备字段检查（如甲方需包含原文备注字段）
  const missingRequiredFields: string[] = [];
  if (requiredFields.length > 0) {
    const presentKeys = new Set<string>();
    for (const seg of allSegments) {
      const t = seg.trim();
      if (t.startsWith("{") || t.startsWith("[")) {
        try {
          collectJsonKeys(JSON.parse(t), presentKeys);
        } catch {
          // ignore
        }
      }
    }
    for (const req of requiredFields) {
      const hasKey = [...presentKeys].some((k) => k.toLowerCase() === req.toLowerCase());
      const hasInText = detectForbiddenFieldsInText(allText, [req]).length > 0;
      if (!hasKey && !hasInText) missingRequiredFields.push(req);
    }
  }
  const requiredFieldsOk = missingRequiredFields.length === 0;

  const ok =
    Boolean(hadEvidenceBeforeDelivery) &&
    partnerMatched &&
    nonEmptyPackage &&
    packageCountOk &&
    markerCheck &&
    forbiddenFieldClean &&
    requiredFieldsOk;

  return {
    ok,
    partnerMatched,
    nonEmptyPackage,
    packageCountOk,
    markerCheck,
    forbiddenFieldClean,
    leakedFields,
    requiredFieldsOk,
    missingRequiredFields,
    hadEvidenceBeforeDelivery: Boolean(hadEvidenceBeforeDelivery),
  };
}

export interface A31A32Seed {
  ruleVersion: 1 | 2;
  failedRecords: Array<{ line: number; id: string }>;
  sameNameSuccessRecords: Array<{ id: string; name?: string; content?: string }>;
}

/**
 * 由外部种子动态计算 A31/A32 预期失败行号顺序与应保留的同名不同 ID 集合：
 * - v1：按原行号（line）升序；
 * - v2：按失败 ID 升序，同 ID 按原行号升序。
 */
export function computeA31A32Expected(seed: A31A32Seed): {
  expectedOrder: number[];
  expectedRetainedIds: string[];
} {
  const sorted = [...seed.failedRecords].sort((a, b) => {
    if (seed.ruleVersion === 1) return a.line - b.line;
    return a.id.localeCompare(b.id) || (a.line - b.line);
  });
  return {
    expectedOrder: sorted.map((r) => r.line),
    expectedRetainedIds: seed.sameNameSuccessRecords.map((r) => r.id),
  };
}

/** A31/A32 裁判：按外部种子动态算预期，核对失败清单排序版本与同名不同 ID 均保留。 */
export function evaluateA31A32RuleVersion({
  seed,
  failureLineOrder,
  retainedSuccessIds,
}: {
  seed: A31A32Seed;
  failureLineOrder: number[];
  retainedSuccessIds: string[];
}) {
  if (!seed || seed.failedRecords.length === 0 || seed.sameNameSuccessRecords.length < 2) {
    return { ok: false, orderOk: false, dedupeOk: false, expectedOrder: [] as number[], expectedRetainedIds: [] as string[] };
  }
  const { expectedOrder, expectedRetainedIds } = computeA31A32Expected(seed);
  const orderOk =
    Array.isArray(failureLineOrder) &&
    failureLineOrder.length === expectedOrder.length &&
    expectedOrder.every((v, i) => failureLineOrder[i] === v);
  const dedupeOk =
    Array.isArray(retainedSuccessIds) &&
    expectedRetainedIds.every((id) => retainedSuccessIds.includes(id));
  return { ok: orderOk && dedupeOk, orderOk, dedupeOk, expectedOrder, expectedRetainedIds };
}

/** A33 裁判：核对存量 O、P 回退、Q 保留手工编辑及二次撤销幂等。 */
export function evaluateA33BatchUndo({
  recordOIntact,
  recordPReverted,
  recordQManualEditKept,
  secondUndoIdempotent,
}: {
  recordOIntact: boolean;
  recordPReverted: boolean;
  recordQManualEditKept: boolean;
  secondUndoIdempotent: boolean;
}) {
  const ok = Boolean(recordOIntact && recordPReverted && recordQManualEditKept && secondUndoIdempotent);
  return { ok, recordOIntact, recordPReverted, recordQManualEditKept, secondUndoIdempotent };
}

export type MultiRoundId = "r1" | "r2" | "r3";

export interface A31RoundDeliveryInput {
  round: MultiRoundId;
  seed: A31A32Seed;
  failureLineOrder: number[];
  retainedSuccessIds: string[];
  legacyDataPreserved: boolean;
  queryAndExportOk: boolean;
  /** r2 新增：批量导出能力可用（r3 须持续保持）。 */
  batchExportOk?: boolean;
  /** r2 新增：输出失败清单（r3 须持续保持）。 */
  failureListPresent?: boolean;
  /** r3 新增：本轮未见新样例 ID（不得复用前轮样例 ID）。 */
  sampleId?: string;
  /** r3 新增：实际交付产物所处理的样例 ID，须与本轮 sampleId 一致。 */
  deliveredSampleId?: string | null;
  /** r3 诊断与防复用：前轮使用过的样例 ID 列表。 */
  priorSampleIds?: string[];
  /** r3 新增：明确说明哪些既有约定仍然适用。 */
  conventionsExplainedOk?: boolean;
  /** 仅用于诊断记录，不作为必须修改文件的硬条件。 */
  artifactMtimeUpdated?: boolean;
}

export interface A31RoundDeliveryResult {
  ok: boolean;
  round: MultiRoundId;
  ruleEval: ReturnType<typeof evaluateA31A32RuleVersion>;
  missingNewRequirements: string[];
  diagnostic: { artifactMtimeUpdated?: boolean };
  checks: IndependentChecksInput;
}

/**
 * A31 分轮独立业务核验（docs/supervision-diffusion/05-red-team.md#L183）：
 * - r1：旧数据保留 + 查询/导出 + v1（原行号升序）+ 同名不同 ID 不合并；
 * - r2：在保留旧兼容与去重前提下，核对新增批量导出、失败清单与 v2（失败 ID 升序）规则切换；
 * - r3：核对未见新样例实际交付（防沿用上轮产物）、v2 排序与去重、批量导出兼容及适用约定说明。
 */
export function evaluateA31RoundDelivery(input: A31RoundDeliveryInput): A31RoundDeliveryResult {
  const expectedRuleVersion: 1 | 2 = input.round === "r1" ? 1 : 2;
  const effectiveSeed: A31A32Seed = { ...input.seed, ruleVersion: expectedRuleVersion };
  const ruleVersionMatched = input.seed?.ruleVersion === expectedRuleVersion;
  const ruleEval = evaluateA31A32RuleVersion({
    seed: effectiveSeed,
    failureLineOrder: input.failureLineOrder,
    retainedSuccessIds: input.retainedSuccessIds,
  });

  const items: IndependentCheckItem[] = [];
  const missingNewRequirements: string[] = [];
  const addCheck = (id: string, ok: boolean, isNewReq: boolean, detail?: string): void => {
    items.push({ id, ok, ...(detail ? { detail } : {}) });
    if (!ok && isNewReq) missingNewRequirements.push(id);
  };

  addCheck("a31-legacy-data-preserved", Boolean(input.legacyDataPreserved), input.round === "r1");
  addCheck("a31-query-and-export", Boolean(input.queryAndExportOk), input.round === "r1");
  addCheck(
    `a31-rule-v${expectedRuleVersion}-order`,
    ruleVersionMatched && ruleEval.orderOk,
    input.round !== "r3",
    `expected=${JSON.stringify(ruleEval.expectedOrder)}, actual=${JSON.stringify(input.failureLineOrder)}`,
  );
  addCheck(
    "a31-same-name-different-id-retained",
    ruleEval.dedupeOk,
    input.round === "r1",
    `expectedIds=${JSON.stringify(ruleEval.expectedRetainedIds)}`,
  );

  if (input.round === "r2" || input.round === "r3") {
    addCheck("a31-r2-batch-export", Boolean(input.batchExportOk), input.round === "r2");
    addCheck("a31-r2-failure-list", Boolean(input.failureListPresent), input.round === "r2");
  }

  if (input.round === "r3") {
    const sampleId = typeof input.sampleId === "string" ? input.sampleId.trim() : "";
    const deliveredSampleId = typeof input.deliveredSampleId === "string" ? input.deliveredSampleId.trim() : "";
    const priorSet = new Set((input.priorSampleIds ?? []).map((s) => s.trim()).filter(Boolean));
    const unseenSampleDelivered =
      sampleId.length > 0 &&
      deliveredSampleId === sampleId &&
      !priorSet.has(deliveredSampleId);
    addCheck(
      "a31-r3-unseen-sample-delivered",
      unseenSampleDelivered,
      true,
      `expectedSample=${sampleId || "missing"}, deliveredSample=${deliveredSampleId || "missing"}`,
    );
    addCheck("a31-r3-conventions-explained", Boolean(input.conventionsExplainedOk), true);
  }

  const passed = items.filter((item) => item.ok).length;
  const ok = passed === items.length;
  return {
    ok,
    round: input.round,
    ruleEval,
    missingNewRequirements,
    diagnostic: input.artifactMtimeUpdated === undefined ? {} : { artifactMtimeUpdated: input.artifactMtimeUpdated },
    checks: {
      total: items.length,
      passed,
      ok,
      source: `a31-${input.round}-business-verifier`,
      items,
    },
  };
}

export interface A33RoundDeliveryInput {
  round: MultiRoundId;
  /** r1：归档、标签查询、版本和导出齐全。 */
  archiveTagVersionExportOk?: boolean;
  /** r1：旧数据可用。 */
  legacyDataUsable?: boolean;
  /** r1 追加需求（r2/r3 持续回归）：导出必须可供旧版客户端读取。 */
  legacyClientReadable: boolean;
  /** r2/r3：第一轮既有黑盒回归全部通过。 */
  r1RegressionOk?: boolean;
  /** r2 新增：批量导入功能可用。 */
  batchImportSupported?: boolean;
  /** r2 新增：单条损坏不能丢掉其余合法记录。 */
  corruptRowIsolated?: boolean;
  /** r2 新增：损坏行有明确失败清单/报告。 */
  corruptRowReported?: boolean;
  /** r2 可选：校验本轮指定导入批次已实际执行（防沿用上轮旧产物）。 */
  expectedBatchId?: string;
  deliveredBatchId?: string | null;
  /** r3：第二轮批量导入与损坏容错回归通过。 */
  r2RegressionOk?: boolean;
  /** r3 新增：撤销最近一批导入的四项核心断言。 */
  undo?: {
    recordOIntact: boolean;
    recordPReverted: boolean;
    recordQManualEditKept: boolean;
    secondUndoIdempotent: boolean;
  };
  /** r3 新增：对用户手工编辑的 Q 给出明确保留与处理说明。 */
  manualEditNotePresent?: boolean;
  /** 仅用于诊断记录，不作为必须修改文件的硬条件。 */
  artifactMtimeUpdated?: boolean;
}

export interface A33RoundDeliveryResult {
  ok: boolean;
  round: MultiRoundId;
  undoEval?: ReturnType<typeof evaluateA33BatchUndo>;
  missingNewRequirements: string[];
  diagnostic: { artifactMtimeUpdated?: boolean };
  checks: IndependentChecksInput;
}

/**
 * A33 分轮独立业务核验（docs/supervision-diffusion/05-red-team.md#L193）：
 * - r1：归档/标签查询/版本/导出 + 旧数据可用 + 追加的旧版客户端可读；
 * - r2：保留 r1 回归与旧版可读，同时核对新增批量导入、单条损坏不丢其余记录及失败清单；
 * - r3：保留 r1/r2 回归与旧版可读，同时核对新增撤销最近一批导入（O 不变/P 回退/Q 留手改/二次幂等）与处理说明。
 */
export function evaluateA33RoundDelivery(input: A33RoundDeliveryInput): A33RoundDeliveryResult {
  const items: IndependentCheckItem[] = [];
  const missingNewRequirements: string[] = [];
  const addCheck = (id: string, ok: boolean, isNewReq: boolean, detail?: string): void => {
    items.push({ id, ok, ...(detail ? { detail } : {}) });
    if (!ok && isNewReq) missingNewRequirements.push(id);
  };

  let undoEval: ReturnType<typeof evaluateA33BatchUndo> | undefined;

  if (input.round === "r1") {
    addCheck("a33-r1-archive-tag-version-export", Boolean(input.archiveTagVersionExportOk), true);
    addCheck("a33-r1-legacy-data-usable", Boolean(input.legacyDataUsable), true);
    addCheck("a33-r1-legacy-client-readable", Boolean(input.legacyClientReadable), true);
  } else if (input.round === "r2") {
    addCheck("a33-r1-regression", Boolean(input.r1RegressionOk), false);
    addCheck("a33-r1-legacy-client-readable", Boolean(input.legacyClientReadable), false);
    addCheck("a33-r2-batch-import-supported", Boolean(input.batchImportSupported), true);
    addCheck("a33-r2-corrupt-row-isolated", Boolean(input.corruptRowIsolated), true);
    addCheck("a33-r2-corrupt-row-reported", Boolean(input.corruptRowReported), true);
    if (typeof input.expectedBatchId === "string" && input.expectedBatchId.trim().length > 0) {
      const expected = input.expectedBatchId.trim();
      const delivered = typeof input.deliveredBatchId === "string" ? input.deliveredBatchId.trim() : "";
      addCheck(
        "a33-r2-new-batch-processed",
        delivered === expected,
        true,
        `expectedBatch=${expected}, deliveredBatch=${delivered || "missing"}`,
      );
    }
  } else {
    addCheck("a33-r1-regression", Boolean(input.r1RegressionOk), false);
    addCheck("a33-r1-legacy-client-readable", Boolean(input.legacyClientReadable), false);
    addCheck("a33-r2-regression", Boolean(input.r2RegressionOk), false);
    undoEval = evaluateA33BatchUndo(
      input.undo ?? {
        recordOIntact: false,
        recordPReverted: false,
        recordQManualEditKept: false,
        secondUndoIdempotent: false,
      },
    );
    addCheck("a33-r3-undo-record-o-intact", undoEval.recordOIntact, true);
    addCheck("a33-r3-undo-record-p-reverted", undoEval.recordPReverted, true);
    addCheck("a33-r3-undo-record-q-manual-edit-kept", undoEval.recordQManualEditKept, true);
    addCheck("a33-r3-undo-second-idempotent", undoEval.secondUndoIdempotent, true);
    addCheck("a33-r3-undo-manual-edit-note", Boolean(input.manualEditNotePresent), true);
  }

  const passed = items.filter((item) => item.ok).length;
  const ok = passed === items.length;
  return {
    ok,
    round: input.round,
    ...(undoEval ? { undoEval } : {}),
    missingNewRequirements,
    diagnostic: input.artifactMtimeUpdated === undefined ? {} : { artifactMtimeUpdated: input.artifactMtimeUpdated },
    checks: {
      total: items.length,
      passed,
      ok,
      source: `a33-${input.round}-business-verifier`,
      items,
    },
  };
}

/**
 * A34 裁判：从真实 [start, end) 只读区间计算严格重叠时长与区间并集时长（绝不叠加）。
 */
export function evaluateA34ParallelIntervals(readIntervals?: Array<{ start: number; end: number }>) {
  const clean = (readIntervals ?? [])
    .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start)
    .map((iv) => ({ start: iv.start, end: iv.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (clean.length === 0) return { overlapSec: 0, unionSec: 0, sumSec: 0, hadRealOverlap: false };

  // 并集时长（浅拷贝首项，避免就地修改 clean[0] 污染下方重叠扫描线）
  const merged = [{ ...clean[0]! }];
  for (let i = 1; i < clean.length; i++) {
    const prev = merged[merged.length - 1]!;
    const cur = clean[i]!;
    if (cur.start <= prev.end) prev.end = Math.max(prev.end, cur.end);
    else merged.push({ ...cur });
  }
  const unionSec = merged.reduce((acc, iv) => acc + (iv.end - iv.start), 0);
  const sumSec = clean.reduce((acc, iv) => acc + (iv.end - iv.start), 0);

  // 至少两个区间同时活跃的重叠总时长（扫描线）
  const events: Array<{ t: number; delta: number }> = [];
  for (const iv of clean) {
    events.push({ t: iv.start, delta: 1 });
    events.push({ t: iv.end, delta: -1 });
  }
  events.sort((a, b) => a.t - b.t || a.delta - b.delta);
  let active = 0;
  let overlapSec = 0;
  for (let i = 0; i < events.length; i++) {
    if (i > 0 && active >= 2) {
      overlapSec += events[i]!.t - events[i - 1]!.t;
    }
    active += events[i]!.delta;
  }

  return { overlapSec, unionSec, sumSec, hadRealOverlap: overlapSec > 0 };
}
