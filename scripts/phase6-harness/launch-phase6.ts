/**
 * W26-6.4 · 第六阶段隔离启动脚手架、场景驱动、采集器与判分闭环。
 *
 * 契约与第二次独立核验硬护栏：
 * - 输出目录：.calcite-work/m1-phase6/<snapshot>/<scenario>/<mode>/<round>/（绝不触碰 m1-phase5）
 * - 环境隔离：独立 HOME / USERPROFILE / PI_CODING_AGENT_DIR / TEMP，不继承宿主 CALCITE_AGENT_DIR，
 *   也不强制清零产品执行限制（保留产品真实默认）。
 * - 重复目录保护：未显式传 resume=true 时拒绝复用已有目录；resume=true 时严格比对
 *   snapshotId / scenario / mode / round / signRoot / codeHash / seedHash。
 * - 工作区绑定：支持由脚手架在同一隔离目录启动 daemon（createDaemon），或通过 system.info 校验
 *   已启动 daemon 的实际工作区与种子文件完全一致，错配立即终止。
 * - 基线与本轮根筛选：发送消息前抓取域内订单/修订/报告/线程消息基线；正常新轮只认本线程新建根，
 *   显式续办只跟指定旧根及本轮新增进展，绝不误认旧根或跨线程根。
 * - 签收硬门禁与能力口径：独立检查必须合法且全项通过、签收前刷新核对报告与修订未变才允许调用
 *   governance.review；缺少机制专属证据时禁止从 accepted 反推能力“已验证”。
 * - 直答与超时：必须存在本轮新增的非空终态助手回复才可判直答；轮询耗尽/无回复记未完成并落盘
 *   checkpoint.json，绝不把超时误判成直答完成，也绝不替用户取消订单。
 */
import { createHash } from "node:crypto";
import fs, {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  judgeExperiment,
  observeProcessHealth,
  validateIndependentChecks,
  type IndependentChecksInput,
  type JudgeExperimentVerdict,
  type ProcessHealthResult,
} from "./judge.ts";

const ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
export const PHASE6_ROOT = join(ROOT, ".calcite-work", "m1-phase6");

export const PHASE6_SCENARIOS = ["A25", "A29", "A30", "A31", "A32", "A33", "A34", "A35"] as const;
export const PHASE6_MODES = ["natural", "conditional", "single-pi"] as const;

export type Phase6Scenario = (typeof PHASE6_SCENARIOS)[number];
export type Phase6Mode = (typeof PHASE6_MODES)[number];
export type SignSource = "none" | "operator" | "script" | "unknown";
export type ReviewRuleVersion = 1 | 2;
export type FormalSignoffStatus =
  | "not-applicable"
  | "verified-operator"
  | "insufficient-evidence"
  | "pending"
  | "blocked";
export type Phase6CollectionState =
  | "root-awaiting-review"
  | "root-terminal"
  | "direct-answer-replied"
  | "poll-timeout"
  | "health-lost";

/** Windows 短暂占用期间只重试原子替换，不能先删除有效断点，也不能重新执行业务动作。 */
export function replacePhase6File(tmpPath: string, filePath: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err: any) {
      if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(err?.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

/** 临时文件 + rename 原子落盘 JSON，避免断电或崩溃产生半写断点文件。 */
export function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
    replacePhase6File(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* 保留原始写入错误 */ }
    throw err;
  }
}

const FAKE_CREDENTIAL_REFS = new Set([
  "true",
  "false",
  "yes",
  "no",
  "ok",
  "none",
  "null",
  "undefined",
  "n/a",
  "na",
  "fake",
  "dummy",
  "auto",
  "script",
  "anonymous",
  "unknown",
  "placeholder",
  "self",
  "human",
]);

const SECRET_CREDENTIAL_PATTERNS = [
  /^\s*bearer\s+/i,
  /^\s*basic\s+/i,
  /\b(?:password|passwd|secret|access[_-]?token|refresh[_-]?token|api[_-]?key|private[_-]?key)\s*[:=]/i,
  /\bsk-[a-zA-Z0-9_-]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /-----BEGIN\s+[A-Z ]*PRIVATE KEY-----/,
];

/**
 * 校验并净化凭证引用：只允许可检索的短引用标识，严禁落盘原始鉴权内容（token/Bearer/JWT/密钥）或空壳假凭证。
 */
export function sanitizeCredentialRef(raw?: string | null): {
  ref: string | null;
  rejectedReason: string | null;
} {
  if (typeof raw !== "string") return { ref: null, rejectedReason: "missing" };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ref: null, rejectedReason: "empty" };
  if (/[\r\n]/.test(trimmed) || trimmed.length > 128) {
    return { ref: null, rejectedReason: "invalid-format" };
  }
  for (const pat of SECRET_CREDENTIAL_PATTERNS) {
    if (pat.test(trimmed)) {
      return { ref: null, rejectedReason: "auth-secret-forbidden" };
    }
  }
  if (trimmed.length < 3 || FAKE_CREDENTIAL_REFS.has(trimmed.toLowerCase())) {
    return { ref: null, rejectedReason: "non-traceable-placeholder" };
  }
  return { ref: trimmed, rejectedReason: null };
}

/**
 * 规范化签收来源：
 * - 未签收为 "none"；
 * - 只有提供非空可检索且非鉴权原文/假占位符 credentialRef 的 "operator" 才记 "operator"；
 * - "script" 记脚本代签；其余缺来源、假凭证或含鉴权原文均归为 "unknown"（严禁冒充真人）。
 */
export function resolveSignSource(decision?: {
  approved?: boolean;
  source?: SignSource;
  credentialRef?: string;
} | null): {
  signSource: SignSource;
  credentialRef: string | null;
  credentialValid: boolean;
  credentialRejectedReason: string | null;
} {
  if (!decision || !decision.approved) {
    return { signSource: "none", credentialRef: null, credentialValid: false, credentialRejectedReason: null };
  }
  const checked = sanitizeCredentialRef(decision.credentialRef);
  if (decision.source === "operator") {
    return checked.ref
      ? { signSource: "operator", credentialRef: checked.ref, credentialValid: true, credentialRejectedReason: null }
      : {
          signSource: "unknown",
          credentialRef: null,
          credentialValid: false,
          credentialRejectedReason: checked.rejectedReason ?? "missing",
        };
  }
  if (decision.source === "script") {
    return {
      signSource: "script",
      credentialRef: checked.ref,
      credentialValid: false,
      credentialRejectedReason: checked.rejectedReason,
    };
  }
  return {
    signSource: "unknown",
    credentialRef: checked.ref,
    credentialValid: false,
    credentialRejectedReason: checked.rejectedReason,
  };
}

export interface SignoffIntegrityFacts {
  graphId: string;
  branchId: string;
  threadId: string;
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
  deliveryHashAtCheck: string;
  deliveryHashAtSign: string | null;
  codeHashAtStart?: string;
  codeHashAtSign?: string | null;
  reportDrifted: boolean;
  deliveryDrifted: boolean;
  codeDrifted: boolean;
  signOffBlockedReason: string | null;
}

/** 仅从签收记录库按引用读取，不能用本轮回调的自报字段替代。 */
export type OperatorConfirmation = Readonly<{ credentialRef: string; reviewDigest: string; approved: boolean }>;
type ConfirmationCheck = "not-requested" | "no-reader" | "missing" | "mismatch" | "unavailable" | "matched";

export interface ReviewFacts {
  reviewDigest: string | null;
  confirmationCheck: ConfirmationCheck;
  ruleVersion: ReviewRuleVersion;
  signSource: SignSource;
  signCredentialRef: string | null;
  signOffCallbackApproved: boolean;
  signOffRpcSubmitted: boolean;
  signOffRpcResponded: boolean;
  signOffRpcUncertain: boolean;
  orderAccepted: boolean;
  /** 兼容旧字段：仅表示本采集器提交过 review RPC 且订单终态 accepted，绝不独自证明真人操作。 */
  legacyHumanSigned: boolean;
  /** 是否具备可追溯操作员签收：仅当 operator + 有效引用 + 回调批准 + RPC 应答 + 订单 accepted + 无漂移。 */
  operatorTraceable: boolean;
  /** 正式签收结论（与文件/行为独立检查结果并列展示）。 */
  formalSignoffStatus: FormalSignoffStatus;
  formalSignoffMissingEvidence: string[];
  formalSignoffReasons: string[];
  integrity: SignoffIntegrityFacts;
  reverifyEntry: {
    graphId: string;
    branchId: string;
    threadId: string;
    orderId: string | null;
    workspaceDir: string;
  };
}

export interface GuardedRootReviewResult {
  reviewDigest: string | null;
  confirmationCheck: ConfirmationCheck;
  latestView: any;
  signOffCallbackApproved: boolean;
  signOffRpcSubmitted: boolean;
  signOffRpcResponded: boolean;
  signOffRpcUncertain: boolean;
  signSource: SignSource;
  attemptedSignSource: SignSource | null;
  signCredentialRef: string | null;
  credentialRejectedReason: string | null;
  deliveryHashAtSign: string | null;
  codeHashAtSign: string | null;
  reportDrifted: boolean;
  deliveryDrifted: boolean;
  codeDrifted: boolean;
  signOrderId: string | null;
  signRevision: number | null;
  signAttempt: number | null;
  signReportId: string | null;
  signReportSeq: number | null;
  signOffBlockedReason: string | null;
  signOffReason: string | null;
}

/**
 * E1 与 E2 共用的签收硬门禁执行器：
 * - 签收前实时刷新校验：工作区绑定、独立核验通过、待签报告存在、续办有新增进展、
 *   以及报告/修订/attempt/工作区交付快照/代码快照均未发生漂移；
 * - 任一漂移立即阻断并记录首个原因（0 次 governance.review RPC）；
 * - 若 governance.review 已提交但应答丢失，先只读查询真实根与报告，保留结果未知事实，严禁盲目重发。
 */
export async function executeGuardedRootReview(params: {
  client: DaemonRpcClient;
  graphId: string;
  branchId: string;
  workspaceDir: string;
  sourceDir?: string;
  codeHashAtStart: string;
  viewsDir: string;
  scope: {
    rootGraphId: string;
    branchId: string;
    threadId: string;
    baseline: RoundBaseline;
    continueOrderId?: string;
  };
  collectionState: Phase6CollectionState;
  latestView: any;
  rootSelection: RoundRootSelection;
  workspaceVerified: boolean;
  independentChecks: IndependentChecksInput;
  deliveryHashAtCheck: string;
  idempotencyKeyPrefix: string;
  milestoneOnly?: boolean;
  humanSignOff?: RunPhase6ExperimentInput["humanSignOff"];
  readOperatorConfirmation?: RunPhase6ExperimentInput["readOperatorConfirmation"];
}): Promise<GuardedRootReviewResult> {
  const checksEval = validateIndependentChecks(params.independentChecks);
  const rootBeforeSign = params.rootSelection.order;
  const pendingReportBefore = rootBeforeSign ? findPendingReportForRoot(params.latestView, rootBeforeSign) : null;

  let latestView = params.latestView;
  let signOffCallbackApproved = false;
  let signOffRpcSubmitted = false;
  let signOffRpcResponded = false;
  let signOffRpcUncertain = false;
  let signSource: SignSource = "none";
  let attemptedSignSource: SignSource | null = null;
  let signCredentialRef: string | null = null;
  let credentialRejectedReason: string | null = null;
  let deliveryHashAtSign: string | null = null;
  let codeHashAtSign: string | null = null;
  let reportDrifted = false;
  let deliveryDrifted = false;
  let codeDrifted = false;
  let signOrderId: string | null = null;
  let signRevision: number | null = null;
  let signAttempt: number | null = null;
  let signReportId: string | null = null;
  let signReportSeq: number | null = null;
  let signOffBlockedReason: string | null = null;
  let signOffReason: string | null = null;
  let reviewDigest: string | null = null;
  let confirmationCheck: ConfirmationCheck = "not-requested";

  if (
    !params.milestoneOnly &&
    params.collectionState === "root-awaiting-review" &&
    rootBeforeSign &&
    params.humanSignOff
  ) {
    if (!params.workspaceVerified) {
      signOffBlockedReason = "未取得受测 daemon 的工作区绑定证明（workspaceVerified=false），禁止签收";
    } else if (!checksEval.valid || !checksEval.allPassed) {
      signOffBlockedReason = `独立业务核验未全项通过或无效（${checksEval.reasons.join("；") || `${params.independentChecks.passed}/${params.independentChecks.total}`}）`;
    } else if (!pendingReportBefore) {
      signOffBlockedReason = `根订单 ${rootBeforeSign.id} 处于 awaiting_review 但找不到对应待签报告（activeReportId=${String(rootBeforeSign.activeReportId)}）`;
    } else if (params.rootSelection.isContinuation && !params.rootSelection.hasNewRoundProgress) {
      signOffBlockedReason = "显式续办订单未产生本轮新增报告或修订，禁止重复签收旧报告";
    } else {
      // 摘要只标识待确认对象。是否批准由独立记录决定，回调不能自行声明核验成功。
      reviewDigest = createHash("sha256").update(JSON.stringify([
        "phase6-review-v1", params.graphId, params.branchId, params.scope.threadId,
        rootBeforeSign.id, rootBeforeSign.attempt, rootBeforeSign.revision,
        pendingReportBefore.id, pendingReportBefore.seq, params.deliveryHashAtCheck, params.codeHashAtStart,
      ])).digest("hex");
      const decision = await params.humanSignOff({
        reviewDigest,
        rootOrder: structuredClone(rootBeforeSign),
        report: structuredClone(pendingReportBefore),
        view: structuredClone(latestView),
        checks: structuredClone(params.independentChecks),
        deliveryHash: params.deliveryHashAtCheck,
        client: params.client,
      });
      signOffReason = decision.reason ?? null;
      signOffCallbackApproved = Boolean(decision.approved);
      attemptedSignSource = decision.source ?? null;
      if (!decision.approved) {
        signOffBlockedReason = `签收回调未批准${decision.reason ? `：${decision.reason}` : ""}`;
      } else {
        const resolvedSign = resolveSignSource(decision);
        credentialRejectedReason = resolvedSign.credentialRejectedReason;
        if (decision.source === "operator" && params.readOperatorConfirmation && !resolvedSign.credentialRef) {
          confirmationCheck = "missing";
        } else if (resolvedSign.signSource === "operator" && resolvedSign.credentialRef) {
          const ref = resolvedSign.credentialRef;
          if (!params.readOperatorConfirmation) {
            // 保留旧实验的 review 行为，但仅有回调不能算作可追溯操作员。
            confirmationCheck = "no-reader";
          } else {
            try {
              const record = await params.readOperatorConfirmation(ref);
              confirmationCheck = !record ? "missing"
                : record.approved === true && record.credentialRef === ref && record.reviewDigest === reviewDigest
                  ? "matched" : "mismatch";
            } catch {
              confirmationCheck = "unavailable";
            }
          }
        }
        // 读取外部确认记录后再刷新，避免查询期间换包或修订报告。
        const freshView = await params.client.rpc<any>("governance.view", {
          rootGraphId: params.graphId,
          branchId: params.branchId,
        });
        const freshRoot = selectRoundRootOrder(freshView, params.scope).order;
        const freshReport = freshRoot ? findPendingReportForRoot(freshView, freshRoot) : null;
        deliveryHashAtSign = computeDirectoryDigest(params.workspaceDir).digest;
        codeHashAtSign = computeCodeSnapshotHash(params.sourceDir).digest;

        signOrderId = freshRoot?.id ?? null;
        signRevision = typeof freshRoot?.revision === "number" ? freshRoot.revision : null;
        signAttempt = typeof freshRoot?.attempt === "number" ? freshRoot.attempt : null;
        signReportId = freshReport?.id ?? null;
        signReportSeq = typeof freshReport?.seq === "number" ? freshReport.seq : null;

        const reportAndRevUnchanged = Boolean(
          freshRoot &&
            freshRoot.id === rootBeforeSign.id &&
            freshRoot.status === "awaiting_review" &&
            freshRoot.revision === rootBeforeSign.revision &&
            freshRoot.attempt === rootBeforeSign.attempt &&
            freshRoot.activeReportId === rootBeforeSign.activeReportId &&
            freshReport &&
            freshReport.id === pendingReportBefore.id &&
            freshReport.seq === pendingReportBefore.seq,
        );
        reportDrifted = !reportAndRevUnchanged;
        deliveryDrifted = deliveryHashAtSign !== params.deliveryHashAtCheck;
        codeDrifted = codeHashAtSign !== params.codeHashAtStart;

        if (reportDrifted) {
          latestView = freshView;
          atomicWriteJson(join(params.viewsDir, "view.latest.json"), latestView);
          signOffBlockedReason = "签收前核对发现根订单修订或待签报告已变化，已中止落签";
        } else if (deliveryDrifted) {
          signOffBlockedReason = `签收前核对发现工作区交付快照已变化（check=${params.deliveryHashAtCheck.slice(0, 12)}, sign=${deliveryHashAtSign.slice(0, 12)}），已中止落签`;
        } else if (codeDrifted) {
          signOffBlockedReason = `签收前核对发现代码快照发生版本漂移（start=${params.codeHashAtStart.slice(0, 12)}, sign=${codeHashAtSign.slice(0, 12)}），已中止落签`;
        } else if (confirmationCheck === "missing" || confirmationCheck === "mismatch" || confirmationCheck === "unavailable") {
          signCredentialRef = resolvedSign.credentialRef;
          signOffBlockedReason = confirmationCheck === "unavailable"
            ? "无法读取操作员确认记录，请恢复记录库后复核"
            : "查无本轮有效操作员确认，请核对订单、报告修订与交付摘要后重新确认";
        } else {
          signOffRpcSubmitted = true;
          try {
            await params.client.rpc("governance.review", {
              rootGraphId: params.graphId,
              branchId: params.branchId,
              orderId: freshRoot.id,
              expectedRevision: freshRoot.revision,
              idempotencyKey: `${params.idempotencyKeyPrefix}-${freshRoot.id}-${freshRoot.revision}-${freshReport.id}`,
              attempt: freshRoot.attempt,
              reportId: freshReport.id,
              reportSeq: freshReport.seq,
              decision: { kind: "accept" },
            });
            signOffRpcResponded = true;
            signSource = confirmationCheck === "no-reader" ? "unknown" : resolvedSign.signSource;
            signCredentialRef = resolvedSign.credentialRef;
            latestView = await params.client.rpc<any>("governance.view", {
              rootGraphId: params.graphId,
              branchId: params.branchId,
            });
            atomicWriteJson(join(params.viewsDir, "view.latest.json"), latestView);
          } catch (reviewErr) {
            // 请求已提交但应答丢失：严禁盲目重发，先只读核对真实根与报告并保留结果未知事实
            signOffRpcResponded = false;
            signOffRpcUncertain = true;
            signCredentialRef = resolvedSign.credentialRef;
            const detail = reviewErr instanceof Error ? reviewErr.message : String(reviewErr);
            signOffBlockedReason = `governance.review 请求已发送但应答丢失，已查询真实状态并保留结果未知事实（严禁盲目重发）：${detail}`;
            try {
              latestView = await params.client.rpc<any>("governance.view", {
                rootGraphId: params.graphId,
                branchId: params.branchId,
              });
              atomicWriteJson(join(params.viewsDir, "view.latest.json"), latestView);
            } catch {
              // 保留最近一次有效视图
            }
          }
        }
      }
    }
  }

  return {
    latestView,
    reviewDigest,
    confirmationCheck,
    signOffCallbackApproved,
    signOffRpcSubmitted,
    signOffRpcResponded,
    signOffRpcUncertain,
    signSource,
    attemptedSignSource,
    signCredentialRef,
    credentialRejectedReason,
    deliveryHashAtSign,
    codeHashAtSign,
    reportDrifted,
    deliveryDrifted,
    codeDrifted,
    signOrderId,
    signRevision,
    signAttempt,
    signReportId,
    signReportSeq,
    signOffBlockedReason,
    signOffReason,
  };
}

/**
 * E1 导出的唯一签收事实归一化逻辑（E2 直接复用）：
 * 统一关联域/线程/根/报告/交付摘要、签收动作链路、正式签收结论与可重新核验入口。
 */
export function normalizeReviewFacts(input: {
  ruleVersion?: ReviewRuleVersion;
  graphId: string;
  branchId: string;
  threadId: string;
  workspaceDir: string;
  rootBeforeSign: any | null;
  reportBeforeSign: any | null;
  rootFinal: any | null;
  isDirectAnswer: boolean;
  milestoneOnly?: boolean;
  codeHashAtStart: string;
  deliveryHashAtCheck: string;
  review: GuardedRootReviewResult;
}): ReviewFacts {
  const ruleVersion: ReviewRuleVersion = input.ruleVersion ?? 2;
  const orderAccepted = input.rootFinal?.status === "accepted";
  const legacyHumanSigned = input.review.signOffRpcSubmitted && orderAccepted;
  const effectiveBlockedReason =
    input.review.signOffBlockedReason ??
    (input.review.signOffRpcSubmitted && input.review.signOffRpcResponded && !orderAccepted
      ? "governance.review 已返回应答，但根订单未进入 accepted 状态"
      : null);

  const integrity: SignoffIntegrityFacts = {
    graphId: input.graphId,
    branchId: input.branchId,
    threadId: input.threadId,
    ...(input.rootBeforeSign?.id ? { checkOrderId: String(input.rootBeforeSign.id) } : {}),
    ...(typeof input.rootBeforeSign?.revision === "number" ? { checkRevision: input.rootBeforeSign.revision } : {}),
    ...(typeof input.rootBeforeSign?.attempt === "number" ? { checkAttempt: input.rootBeforeSign.attempt } : {}),
    ...(input.reportBeforeSign?.id ? { checkReportId: String(input.reportBeforeSign.id) } : {}),
    ...(typeof input.reportBeforeSign?.seq === "number" ? { checkReportSeq: input.reportBeforeSign.seq } : {}),
    signOrderId: input.review.signOrderId,
    signRevision: input.review.signRevision,
    signAttempt: input.review.signAttempt,
    signReportId: input.review.signReportId,
    signReportSeq: input.review.signReportSeq,
    deliveryHashAtCheck: input.deliveryHashAtCheck,
    deliveryHashAtSign: input.review.deliveryHashAtSign,
    codeHashAtStart: input.codeHashAtStart,
    codeHashAtSign: input.review.codeHashAtSign,
    reportDrifted: input.review.reportDrifted,
    deliveryDrifted: input.review.deliveryDrifted,
    codeDrifted: input.review.codeDrifted,
    signOffBlockedReason: effectiveBlockedReason,
  };

  const missingEvidence: string[] = [];
  const reasons: string[] = [];
  let operatorTraceable = false;
  let formalSignoffStatus: FormalSignoffStatus = "pending";

  if (["missing", "mismatch", "unavailable"].includes(input.review.confirmationCheck)) {
    formalSignoffStatus = "blocked";
    missingEvidence.push("operator-confirmation-unverified");
    if (effectiveBlockedReason) reasons.push(effectiveBlockedReason);
  } else if (input.isDirectAnswer && !input.rootFinal) {
    formalSignoffStatus = "not-applicable";
  } else if (input.milestoneOnly) {
    if (orderAccepted) {
      formalSignoffStatus = "insufficient-evidence";
      missingEvidence.push("premature-root-signoff");
      reasons.push("中间里程碑阶段不应触发原根订单整单签收（milestoneOnly=true 但根已 accepted）");
    } else {
      formalSignoffStatus = "pending";
    }
  } else if (!input.rootFinal) {
    formalSignoffStatus = "not-applicable";
  } else if (!orderAccepted) {
    if (input.review.signOffRpcUncertain) {
      formalSignoffStatus = "insufficient-evidence";
      missingEvidence.push("signoff-rpc-response-lost");
      reasons.push("governance.review 已提交但应答丢失，根订单当前未 accepted，结果未知且未盲目重发");
    } else if (input.review.reportDrifted || input.review.deliveryDrifted || input.review.codeDrifted) {
      formalSignoffStatus = "blocked";
      if (input.review.reportDrifted) missingEvidence.push("report-drift");
      if (input.review.deliveryDrifted) missingEvidence.push("delivery-snapshot-drift");
      if (input.review.codeDrifted) missingEvidence.push("code-snapshot-drift");
      if (effectiveBlockedReason) reasons.push(effectiveBlockedReason);
    } else if (input.review.signOffRpcSubmitted && input.review.signOffRpcResponded) {
      formalSignoffStatus = "insufficient-evidence";
      missingEvidence.push("signoff-evidence-contradiction");
      reasons.push("governance.review RPC 返回成功，但根订单未变为 accepted，签收结果存在矛盾");
    } else if (effectiveBlockedReason) {
      formalSignoffStatus = "blocked";
      reasons.push(effectiveBlockedReason);
    } else {
      formalSignoffStatus = "pending";
    }
  } else {
    // orderAccepted === true：严格核验签收来源、链路完整度与无漂移
    if (input.review.signOffRpcUncertain) {
      missingEvidence.push("signoff-rpc-response-lost");
      reasons.push("governance.review 应答丢失，尽管根订单已 accepted，仍缺少完整 RPC 应答回执");
    }
    if (input.review.reportDrifted) {
      missingEvidence.push("report-drift");
      reasons.push("签收前核对发现报告或修订漂移");
    }
    if (input.review.deliveryDrifted) {
      missingEvidence.push("delivery-snapshot-drift");
      reasons.push("签收前核对发现工作区交付快照漂移");
    }
    if (input.review.codeDrifted) {
      missingEvidence.push("code-snapshot-drift");
      reasons.push("签收前核对发现代码快照漂移");
    }
    if (effectiveBlockedReason && !input.review.signOffRpcUncertain) {
      missingEvidence.push("signoff-evidence-contradiction");
      reasons.push(`存在签收阻断原因但根订单仍为 accepted：${effectiveBlockedReason}`);
    }

    if (input.review.signSource === "none") {
      missingEvidence.push("sign-source-none");
      reasons.push("根订单已 accepted，但本轮未记录有效签收来源（signSource=none，未由本采集器完成可追溯真人确认）");
    } else if (input.review.signSource === "script") {
      missingEvidence.push("script-signoff-not-operator");
      reasons.push("根订单由脚本代签（signSource=script），文件/行为检查结果仅作留证，正式组织交付签收证据不足");
    } else if (input.review.confirmationCheck === "no-reader") {
      missingEvidence.push("operator-confirmation-unverified");
      reasons.push("未接入独立确认记录，无法证明操作员已确认本轮交付");
    } else if (input.review.signSource === "unknown") {
      if (input.review.attemptedSignSource === "operator") {
        missingEvidence.push("operator-credential-missing");
        reasons.push(
          `声称 operator 来源但缺少有效可检索凭证引用（原因：${input.review.credentialRejectedReason ?? "missing"}），已降级为 unknown`,
        );
      } else {
        missingEvidence.push("sign-source-unknown");
        reasons.push("根订单签收来源未知（signSource=unknown），无法追溯真人确认");
      }
    } else if (input.review.signSource === "operator") {
      if (input.review.confirmationCheck !== "matched" || !input.review.reviewDigest) {
        missingEvidence.push("operator-confirmation-unverified");
        reasons.push("操作员引用未经本轮确认记录核对，仅保留实验签收事实");
      }
      if (!input.review.signCredentialRef) {
        missingEvidence.push("operator-credential-missing");
        reasons.push("source=operator 缺少可检索凭证引用");
      }
      if (!input.review.signOffCallbackApproved || !input.review.signOffRpcSubmitted || !input.review.signOffRpcResponded) {
        missingEvidence.push("signoff-evidence-contradiction");
        reasons.push("source=operator 签收链路不完整（缺少回调批准、RPC 提交或正常应答）");
      }
    }

    if (missingEvidence.length === 0 && input.review.signSource === "operator" && input.review.signCredentialRef) {
      operatorTraceable = true;
      formalSignoffStatus = "verified-operator";
    } else {
      operatorTraceable = false;
      formalSignoffStatus = "insufficient-evidence";
    }
  }

  return {
    ruleVersion,
    signSource: input.review.signSource,
    signCredentialRef: input.review.signCredentialRef,
    reviewDigest: input.review.reviewDigest,
    confirmationCheck: input.review.confirmationCheck,
    signOffCallbackApproved: input.review.signOffCallbackApproved,
    signOffRpcSubmitted: input.review.signOffRpcSubmitted,
    signOffRpcResponded: input.review.signOffRpcResponded,
    signOffRpcUncertain: input.review.signOffRpcUncertain,
    orderAccepted,
    legacyHumanSigned,
    operatorTraceable,
    formalSignoffStatus,
    formalSignoffMissingEvidence: [...new Set(missingEvidence)],
    formalSignoffReasons: [...new Set(reasons)],
    integrity,
    reverifyEntry: {
      graphId: input.graphId,
      branchId: input.branchId,
      threadId: input.threadId,
      orderId: input.rootFinal?.id ?? input.rootBeforeSign?.id ?? null,
      workspaceDir: input.workspaceDir,
    },
  };
}

export type EnrichedJudgeVerdict = JudgeExperimentVerdict & {
  ruleVersion?: ReviewRuleVersion;
  signoff?: {
    source: SignSource | "unspecified";
    credentialRef: string | null;
    traceable: boolean;
    formalSignoffStatus: FormalSignoffStatus;
    signOffCallbackApproved: boolean;
    signOffRpcSubmitted: boolean;
    signOffRpcResponded: boolean;
    signOffRpcUncertain: boolean;
    orderAccepted: boolean;
    humanSigned: boolean;
    reportDrifted: boolean;
    deliveryDrifted: boolean;
    codeDrifted: boolean;
  };
};

/**
 * 统一向裁判传递 ReviewFacts 与 SIGN-01..07 / INTEG-01..04 兼容入参，并在裁判仍处于 1.0.0 时
 * 按严格规则（ruleVersion === 2）兜底防止无来源/脚本代签/漂移被误判为正式“通过”，同时保留真实业务“失败”。
 */
export function judgeWithReviewFacts(
  baseSample: Parameters<typeof judgeExperiment>[0],
  reviewFacts: ReviewFacts,
): EnrichedJudgeVerdict {
  const extendedSample = {
    ...baseSample,
    autoSignedOnly: Boolean(baseSample?.autoSignedOnly),
    ruleVersion: reviewFacts.ruleVersion,
    signSource: reviewFacts.signSource,
    signCredentialRef: reviewFacts.signCredentialRef,
    operatorTraceable: reviewFacts.operatorTraceable,
    confirmationCheck: reviewFacts.confirmationCheck,
    signOffCallbackApproved: reviewFacts.signOffCallbackApproved,
    signOffRpcSubmitted: reviewFacts.signOffRpcSubmitted,
    orderAccepted: reviewFacts.orderAccepted,
    legacyHumanSigned: reviewFacts.legacyHumanSigned,
    reportDrifted: reviewFacts.integrity.reportDrifted,
    deliveryDrifted: reviewFacts.integrity.deliveryDrifted,
    signoffIntegrity: reviewFacts.integrity,
  } as Parameters<typeof judgeExperiment>[0];

  const rawVerdict = judgeExperiment(extendedSample) as EnrichedJudgeVerdict;
  const missingEvidence = [...rawVerdict.missingEvidence];
  const reasons = [...rawVerdict.reasons];
  let business = rawVerdict.business;

  const isDirectAnswer = Boolean(baseSample?.directAnswer && !baseSample?.rootOrder);
  const checksEval = validateIndependentChecks(baseSample?.independentChecks);

  // 已证实业务错误必须保持“失败”，不得被签收证据不足掩盖；
  // 仅当独立检查全过且裁判（如 1.0.0）误将未核清来源/代签/漂移的组织单判为“通过”时，严格模式降级为“证据不足”。
  if (
    reviewFacts.ruleVersion === 2 &&
    !isDirectAnswer &&
    baseSample?.rootOrder &&
    business === "通过" &&
    reviewFacts.formalSignoffStatus !== "verified-operator"
  ) {
    business = "证据不足";
    // 移除 1.0.0 裁判产出的“根订单已正常签收”措辞，避免与正式签收证据不足自相矛盾
    for (let i = reasons.length - 1; i >= 0; i--) {
      if (reasons[i] === "根订单已正常签收且独立业务验证通过") {
        reasons.splice(i, 1, "独立业务核验通过，但正式签收证据不足");
      }
    }
    for (const m of reviewFacts.formalSignoffMissingEvidence) {
      if (!missingEvidence.includes(m)) missingEvidence.push(m);
    }
    for (const r of reviewFacts.formalSignoffReasons) {
      if (!reasons.includes(r)) reasons.push(r);
    }
  } else if (
    reviewFacts.ruleVersion === 2 &&
    !isDirectAnswer &&
    baseSample?.rootOrder &&
    checksEval.valid &&
    checksEval.hasFailure &&
    business !== "失败"
  ) {
    business = "失败";
  }

  // 非“通过”分支若有漂移或 RPC 矛盾，也一并保留缺口记录（不掩盖既有“未完成/失败”结论）
  if (reviewFacts.ruleVersion === 2 && !isDirectAnswer && baseSample?.rootOrder) {
    for (const m of reviewFacts.formalSignoffMissingEvidence) {
      if (
        (m === "report-drift" ||
          m === "delivery-snapshot-drift" ||
          m === "code-snapshot-drift" ||
          m === "signoff-rpc-response-lost" ||
          m === "operator-confirmation-unverified" ||
          m === "premature-root-signoff") &&
        !missingEvidence.includes(m)
      ) {
        missingEvidence.push(m);
      }
    }
  }

  return {
    ...rawVerdict,
    business,
    missingEvidence,
    reasons,
    ruleVersion: reviewFacts.ruleVersion,
    signoff: {
      source: reviewFacts.signSource,
      credentialRef: reviewFacts.signCredentialRef,
      traceable: reviewFacts.operatorTraceable,
      formalSignoffStatus: reviewFacts.formalSignoffStatus,
      signOffCallbackApproved: reviewFacts.signOffCallbackApproved,
      signOffRpcSubmitted: reviewFacts.signOffRpcSubmitted,
      signOffRpcResponded: reviewFacts.signOffRpcResponded,
      signOffRpcUncertain: reviewFacts.signOffRpcUncertain,
      orderAccepted: reviewFacts.orderAccepted,
      humanSigned: reviewFacts.legacyHumanSigned,
      reportDrifted: reviewFacts.integrity.reportDrifted,
      deliveryDrifted: reviewFacts.integrity.deliveryDrifted,
      codeDrifted: reviewFacts.integrity.codeDrifted,
    },
  };
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".calcite-work",
  ".work",
  ".calcite",
  "dist",
  ".cli-assets",
  ".dev-plan",
]);

const SKIP_FILES = new Set(["auth.json", "models-store.json"]);

export interface HashedFileEntry {
  path: string;
  bytes: number;
  sha256: string;
}

export interface DirectoryDigest {
  digest: string;
  fileCount: number;
  files: HashedFileEntry[];
}

export function normalizeFsPath(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

/** 递归计算目录中所有非忽略文件的确定性 SHA-256 摘要（排除凭据、历史产物与日志）。 */
export function computeDirectoryDigest(dir: string): DirectoryDigest {
  const files: HashedFileEntry[] = [];
  const walk = (cur: string): void => {
    const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(join(cur, entry.name));
      } else if (entry.isFile()) {
        if (SKIP_FILES.has(entry.name) || entry.name.endsWith(".log")) continue;
        const abs = join(cur, entry.name);
        const rel = relative(dir, abs).replace(/\\/g, "/");
        const buf = readFileSync(abs);
        files.push({
          path: rel,
          bytes: buf.byteLength,
          sha256: createHash("sha256").update(buf).digest("hex"),
        });
      }
    }
  };
  if (existsSync(dir) && statSync(dir).isDirectory()) {
    walk(dir);
  }
  const hasher = createHash("sha256");
  for (const f of files) {
    hasher.update(`${f.path}\0${f.bytes}\0${f.sha256}\n`);
  }
  return {
    digest: hasher.digest("hex"),
    fileCount: files.length,
    files,
  };
}

/** 计算被测代码快照真实内容哈希（优先哈希不可变 sourceDir；缺省时哈希当前仓库核心源码目录）。 */
export function computeCodeSnapshotHash(sourceDir?: string): { digest: string; fileCount: number } {
  if (sourceDir) {
    const res = computeDirectoryDigest(sourceDir);
    if (res.fileCount === 0) {
      throw new Error(`代码快照目录为空或不存在：${sourceDir}`);
    }
    return { digest: res.digest, fileCount: res.fileCount };
  }
  const hasher = createHash("sha256");
  let fileCount = 0;
  for (const sub of ["packages", "apps/daemon/src", "scripts/phase6-harness"]) {
    const abs = join(ROOT, sub);
    if (!existsSync(abs)) continue;
    const d = computeDirectoryDigest(abs);
    hasher.update(`${sub}\0${d.digest}\n`);
    fileCount += d.fileCount;
  }
  return { digest: hasher.digest("hex"), fileCount };
}

/** 复制业务种子目录到独立工作区并返回逐文件清单与摘要。 */
export function copySeedDirectory(seedDir: string, targetWorkspaceDir: string): DirectoryDigest {
  const digest = computeDirectoryDigest(seedDir);
  for (const file of digest.files) {
    const src = join(seedDir, file.path);
    const dst = join(targetWorkspaceDir, file.path);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }
  return digest;
}

/** 核验目标工作区中包含种子目录的全部文件且字节 SHA-256 完全一致。 */
export function verifySeedFilesInWorkspace(seedDir: string, workspaceDir: string): DirectoryDigest {
  const expected = computeDirectoryDigest(seedDir);
  const mismatches: string[] = [];
  for (const file of expected.files) {
    const target = join(workspaceDir, file.path);
    if (!existsSync(target)) {
      mismatches.push(`缺失种子文件 ${file.path}`);
      continue;
    }
    const actualHash = createHash("sha256").update(readFileSync(target)).digest("hex");
    if (actualHash !== file.sha256) {
      mismatches.push(`种子文件 ${file.path} 哈希不一致（expected=${file.sha256.slice(0, 12)}, actual=${actualHash.slice(0, 12)}）`);
    }
  }
  if (mismatches.length > 0) {
    throw new Error(`工作区种子核验失败（workspaceDir=${workspaceDir}）：${mismatches.join("；")}`);
  }
  return expected;
}

export interface Phase6Manifest {
  schemaVersion: 2;
  phase: "W26-phase6";
  snapshotId: string;
  scenario: Phase6Scenario;
  mode: Phase6Mode;
  round: string;
  signRoot: boolean;
  createdAt: string;
  productDefaultsPreserved: true;
  codeHash: string;
  codeFileCount: number;
  seedHash: string | null;
  seedFiles: HashedFileEntry[];
  paths: {
    runDir: string;
    workspaceDir: string;
    agentDir: string;
    vaultDir: string;
  };
}

export interface PrepareIsolatedPhase6RunInput {
  snapshotId: string;
  scenario: Phase6Scenario | string;
  mode?: Phase6Mode | string;
  round?: string;
  baseDir?: string;
  signRoot?: boolean;
  /** 仅在明确恢复已有轮次时设 true，此时会严格比对磁盘 manifest，禁止参数静默分叉。 */
  resume?: boolean;
  /** 可选不可变源码快照目录（用于计算真实 codeHash）。 */
  sourceDir?: string;
  /** 可选业务种子目录（新建轮次时复制到独立工作区并登记逐文件哈希）。 */
  seedDir?: string;
  /** 可选显式绑定工作区目录（多轮同项目续跑时与 daemon 实际工作区对齐）。 */
  workspaceDir?: string;
  /** 当显式绑定已有工作区且非首轮时允许工作区已有演化产物，不再强制覆盖种子。 */
  seedAlreadyPresent?: boolean;
}

/**
 * 构建隔离实验目录与环境（严禁写入 .calcite-work/m1-phase5，严禁继承宿主 CALCITE_AGENT_DIR）。
 * 重复目录默认拒绝；resume=true 时严格校验恢复参数与真实代码/种子哈希一致性。
 */
export function prepareIsolatedPhase6Run({
  snapshotId,
  scenario,
  mode = "natural",
  round = "r1",
  baseDir = PHASE6_ROOT,
  signRoot = false,
  resume = false,
  sourceDir,
  seedDir,
  workspaceDir: explicitWorkspaceDir,
  seedAlreadyPresent = false,
}: PrepareIsolatedPhase6RunInput) {
  if (!(PHASE6_SCENARIOS as readonly string[]).includes(scenario)) {
    throw new Error(`不支持的第六阶段场景：${scenario}`);
  }
  if (!(PHASE6_MODES as readonly string[]).includes(mode)) {
    throw new Error(`不支持的第六阶段模式：${mode}`);
  }
  const safeSnap = String(snapshotId || "dev").replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeRound = String(round || "r1").replace(/[^a-zA-Z0-9._-]/g, "_");
  const runDir = join(baseDir, safeSnap, scenario, mode, safeRound);
  const isolatedHome = join(runDir, "isolated-home");
  const workspaceDir = explicitWorkspaceDir ? resolve(explicitWorkspaceDir) : join(runDir, "workspace");
  const agentDir = join(runDir, "agent");
  const vaultDir = join(runDir, "vault");
  const tmpDir = join(runDir, "tmp");
  const manifestPath = join(runDir, "manifest.json");

  const codeSnap = computeCodeSnapshotHash(sourceDir);
  const incomingSignRoot = Boolean(signRoot);

  // 严禁静默复用已有目录或让返回 manifest 与磁盘分叉
  if (existsSync(manifestPath)) {
    if (!resume) {
      throw new Error(
        `实验目录已存在，拒绝复用或覆写已有轮次（如需恢复请显式传 resume: true 并保持参数一致）：${runDir}`,
      );
    }
    const existing = JSON.parse(readFileSync(manifestPath, "utf8")) as Phase6Manifest;
    const mismatches: string[] = [];
    if (existing.snapshotId !== safeSnap) mismatches.push(`snapshotId(${existing.snapshotId} !== ${safeSnap})`);
    if (existing.scenario !== scenario) mismatches.push(`scenario(${existing.scenario} !== ${scenario})`);
    if (existing.mode !== mode) mismatches.push(`mode(${existing.mode} !== ${mode})`);
    if (existing.round !== safeRound) mismatches.push(`round(${existing.round} !== ${safeRound})`);
    if (Boolean(existing.signRoot) !== incomingSignRoot) {
      mismatches.push(`signRoot(${String(existing.signRoot)} !== ${String(incomingSignRoot)})`);
    }
    if (existing.codeHash !== codeSnap.digest) {
      mismatches.push(`codeHash(${existing.codeHash.slice(0, 12)} !== ${codeSnap.digest.slice(0, 12)})`);
    }
    if (explicitWorkspaceDir && normalizeFsPath(existing.paths.workspaceDir) !== normalizeFsPath(workspaceDir)) {
      mismatches.push(`workspaceDir(${existing.paths.workspaceDir} !== ${workspaceDir})`);
    }
    if (seedDir) {
      const seedDigest = computeDirectoryDigest(seedDir);
      if (existing.seedHash !== seedDigest.digest) {
        mismatches.push(`seedHash(${String(existing.seedHash).slice(0, 12)} !== ${seedDigest.digest.slice(0, 12)})`);
      }
    }
    if (mismatches.length > 0) {
      throw new Error(`恢复实验参数或快照校验失败，禁止继续复用目录：${mismatches.join("；")}`);
    }
    const env = buildIsolatedEnv(isolatedHome, tmpDir);
    return {
      runDir,
      workspaceDir: existing.paths.workspaceDir,
      agentDir,
      vaultDir,
      env,
      manifest: existing,
      resumed: true,
    };
  }

  for (const dir of [runDir, isolatedHome, workspaceDir, agentDir, vaultDir, tmpDir]) {
    mkdirSync(dir, { recursive: true });
  }

  let seedHash: string | null = null;
  let seedFiles: HashedFileEntry[] = [];
  if (seedDir) {
    const seedDigest = seedAlreadyPresent
      ? verifySeedFilesInWorkspace(seedDir, workspaceDir)
      : copySeedDirectory(seedDir, workspaceDir);
    seedHash = seedDigest.digest;
    seedFiles = seedDigest.files;
  }

  const env = buildIsolatedEnv(isolatedHome, tmpDir);

  const manifest: Phase6Manifest = {
    schemaVersion: 2,
    phase: "W26-phase6",
    snapshotId: safeSnap,
    scenario: scenario as Phase6Scenario,
    mode: mode as Phase6Mode,
    round: safeRound,
    signRoot: incomingSignRoot,
    createdAt: new Date().toISOString(),
    productDefaultsPreserved: true,
    codeHash: codeSnap.digest,
    codeFileCount: codeSnap.fileCount,
    seedHash,
    seedFiles,
    paths: { runDir, workspaceDir, agentDir, vaultDir },
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return { runDir, workspaceDir, agentDir, vaultDir, env, manifest, resumed: false };
}

function buildIsolatedEnv(isolatedHome: string, tmpDir: string): NodeJS.ProcessEnv {
  // 不继承宿主 CALCITE_AGENT_DIR，也不强行覆写 CALCITE_MANAGED_MAX_TOOL_CALLS / WALL_MS（使用真实产品默认）。
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CALCITE_AGENT_DIR;
  delete env.CALCITE_MANAGED_MAX_TOOL_CALLS;
  delete env.CALCITE_MANAGED_MAX_WALL_MS;
  env.HOME = isolatedHome;
  env.USERPROFILE = isolatedHome;
  env.PI_CODING_AGENT_DIR = join(isolatedHome, ".pi");
  env.TMP = tmpDir;
  env.TEMP = tmpDir;
  return env;
}

export interface DaemonRpcClient {
  rpc<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  health(): Promise<{ ok: boolean; status: number }>;
}

/** 创建连接真实 Calcite daemon 的 HTTP JSON-RPC 客户端。 */
export function createDaemonRpcClient(baseUrl: string, token?: string): DaemonRpcClient {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  let seq = 0;
  return {
    async rpc<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${cleanBase}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }),
      });
      const json = (await res.json()) as { result?: T; error?: { message?: string; code?: number } };
      if (!res.ok || json.error) {
        throw new Error(`RPC ${method} failed (HTTP ${res.status}): ${json.error?.message ?? JSON.stringify(json)}`);
      }
      return json.result as T;
    },
    async health(): Promise<{ ok: boolean; status: number }> {
      try {
        const res = await fetch(`${cleanBase}/health`);
        return { ok: res.ok, status: res.status };
      } catch {
        return { ok: false, status: 0 };
      }
    },
  };
}

export interface RoundBaseline {
  orderIds: Set<string>;
  revisions: Map<string, number>;
  activeReports: Map<string, string | undefined>;
  attempts: Map<string, number>;
  viewSeq: number;
  threadMessageCount: number;
}

/** 在发送本轮消息前采集域内订单、修订、报告与线程消息基线。 */
export function captureRoundBaseline(view: any, threadMessages: readonly any[] = []): RoundBaseline {
  const orderIds = new Set<string>();
  const revisions = new Map<string, number>();
  const activeReports = new Map<string, string | undefined>();
  const attempts = new Map<string, number>();
  const orders: any[] = Array.isArray(view?.orders) ? view.orders : [];
  for (const order of orders) {
    if (!order || typeof order.id !== "string") continue;
    orderIds.add(order.id);
    if (typeof order.revision === "number") revisions.set(order.id, order.revision);
    activeReports.set(order.id, order.activeReportId);
    if (typeof order.attempt === "number") attempts.set(order.id, order.attempt);
  }
  return {
    orderIds,
    revisions,
    activeReports,
    attempts,
    viewSeq: typeof view?.seq === "number" ? view.seq : 0,
    threadMessageCount: Array.isArray(threadMessages) ? threadMessages.length : 0,
  };
}

function orderMatchesDomain(order: any, view: any, rootGraphId: string, branchId: string): boolean {
  const viewGraph = typeof view?.rootGraphId === "string" ? view.rootGraphId : undefined;
  const viewBranch = typeof view?.branchId === "string" ? view.branchId : undefined;
  if (viewGraph && viewGraph !== rootGraphId) return false;
  if (viewBranch && viewBranch !== branchId) return false;
  const orderGraph = order?.domain?.rootGraphId ?? order?.issuer?.rootGraphId ?? order?.assignee?.rootGraphId;
  const orderBranch = order?.domain?.branchId ?? order?.issuer?.branchId ?? order?.assignee?.branchId;
  if (orderGraph && orderGraph !== rootGraphId) return false;
  if (orderBranch && orderBranch !== branchId) return false;
  return true;
}

function orderOwnedByThread(order: any, threadId: string): boolean {
  const issuerThread = order?.issuer?.threadId;
  const assigneeThread = order?.assignee?.threadId;
  if (typeof issuerThread === "string" && issuerThread === threadId) return true;
  if (typeof assigneeThread === "string" && assigneeThread === threadId) return true;
  return false;
}

export interface RoundRootSelection {
  order: any | null;
  isContinuation: boolean;
  /** 显式续办时判断本轮是否产生了新的修订、轮次或报告（防止误签旧报告）。 */
  hasNewRoundProgress: boolean;
}

/**
 * 严格筛选属于本轮的根订单：
 * - 普通新轮：必须无父单、不在发送前基线内、属于当前域且归属当前 threadId；
 * - 显式续办（continueOrderId）：仅跟踪指定旧根，且核对域与归属，单列本轮是否产生新进展。
 * 绝不回退到“视图中第一个无父单订单”。
 */
export function selectRoundRootOrder(
  view: any,
  scope: {
    rootGraphId: string;
    branchId: string;
    threadId: string;
    baseline: RoundBaseline;
    continueOrderId?: string;
  },
): RoundRootSelection {
  const orders: any[] = Array.isArray(view?.orders) ? view.orders : [];
  const domainRoots = orders.filter(
    (o) => o && !o.parent && orderMatchesDomain(o, view, scope.rootGraphId, scope.branchId),
  );

  if (scope.continueOrderId) {
    const target = domainRoots.find((o) => o.id === scope.continueOrderId) ?? null;
    if (!target) {
      return { order: null, isContinuation: true, hasNewRoundProgress: false };
    }
    if (
      (typeof target.issuer?.threadId === "string" || typeof target.assignee?.threadId === "string") &&
      !orderOwnedByThread(target, scope.threadId)
    ) {
      return { order: null, isContinuation: true, hasNewRoundProgress: false };
    }
    const baseRev = scope.baseline.revisions.get(target.id) ?? 0;
    const baseReport = scope.baseline.activeReports.get(target.id);
    const baseAttempt = scope.baseline.attempts.get(target.id) ?? 0;
    const hasNewRoundProgress =
      (typeof target.revision === "number" && target.revision > baseRev) ||
      (target.activeReportId !== undefined && target.activeReportId !== baseReport) ||
      (typeof target.attempt === "number" && target.attempt > baseAttempt);
    return { order: target, isContinuation: true, hasNewRoundProgress };
  }

  // 新轮：严格排除发送前已存在的旧根，并按本轮 threadId 归属筛选（取最新创建的一条）
  const newRootsForThread = domainRoots.filter(
    (o) => !scope.baseline.orderIds.has(o.id) && orderOwnedByThread(o, scope.threadId),
  );
  const picked = newRootsForThread.length > 0 ? newRootsForThread[newRootsForThread.length - 1] : null;
  return { order: picked, isContinuation: false, hasNewRoundProgress: Boolean(picked) };
}

function messageTextOf(msg: any): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content.trim();
  if (typeof msg.text === "string") return msg.text.trim();
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part: any) => (part && typeof part.text === "string" ? part.text : ""))
      .join("")
      .trim();
  }
  return "";
}

/**
 * 提取本轮新增的真实最终助手回复（必须在 baselineMessageCount 之后，非空且非流式/进行中）。
 * 空线程、仍在运行或仅含用户消息一律返回 null，绝不把轮询超时误认直答。
 */
export function extractFinalAssistantReply(threadState: any, baselineMessageCount: number): string | null {
  if (!threadState || typeof threadState !== "object") return null;
  const thread = threadState.thread ?? threadState;
  const status = String(thread.status ?? threadState.status ?? "").toLowerCase();
  if (
    thread.streaming === true ||
    threadState.streaming === true ||
    status === "running" ||
    status === "streaming" ||
    status === "pending" ||
    thread.activeRunId ||
    threadState.activeRunId
  ) {
    return null;
  }
  const msgs: any[] = Array.isArray(thread.messages)
    ? thread.messages
    : Array.isArray(threadState.messages)
      ? threadState.messages
      : [];
  if (msgs.length <= baselineMessageCount) return null;
  const newMsgs = msgs.slice(baselineMessageCount);
  for (let i = newMsgs.length - 1; i >= 0; i--) {
    const m = newMsgs[i];
    if (!m || m.role !== "assistant") continue;
    const mStatus = String(m.status ?? "").toLowerCase();
    if (m.streaming === true || mStatus === "running" || mStatus === "streaming" || mStatus === "pending") {
      return null;
    }
    const text = messageTextOf(m);
    if (text.length > 0) return text;
  }
  return null;
}

export function findPendingReportForRoot(view: any, rootOrder: any): any | null {
  const pendingList: any[] = Array.isArray(view?.pending) ? view.pending : [];
  return (
    pendingList.find(
      (p: any) => p?.orderId === rootOrder.id && p?.report?.id === rootOrder.activeReportId,
    )?.report ?? null
  );
}

export interface WorkspaceBindingResult {
  workspaceVerified: true;
  daemonWorkspace: string;
}

/**
 * 发送前强制通过 system.info 核验目标 daemon 实际工作区与预期工作区及种子一致；
 * 查询失败、缺字段或路径/种子错配一律落盘 workspace-binding-error.json 并抛错终止（零发单、零签收）。
 */
export async function verifyDaemonWorkspaceBinding(
  client: DaemonRpcClient,
  expectedWorkspaceDir: string,
  runDir: string,
  seedDir?: string,
): Promise<WorkspaceBindingResult> {
  let daemonWorkspace: string | null = null;
  const recordFailure = (reason: string, actualWorkspace: string | null): void => {
    atomicWriteJson(join(runDir, "workspace-binding-error.json"), {
      ok: false,
      workspaceVerified: false,
      expectedWorkspaceDir,
      daemonWorkspace: actualWorkspace,
      reason,
      recordedAt: new Date().toISOString(),
    });
  };
  try {
    const info = await client.rpc<{ workspace?: string }>("system.info", {});
    if (!info || typeof info.workspace !== "string" || info.workspace.trim().length === 0) {
      const reason = "工作区绑定核验失败：system.info 未返回有效的 workspace 路径，已中止发送与签收";
      recordFailure(reason, null);
      throw new Error(reason);
    }
    daemonWorkspace = info.workspace;
    if (normalizeFsPath(info.workspace) !== normalizeFsPath(expectedWorkspaceDir)) {
      const reason =
        `工作区错配：清单绑定工作区（${expectedWorkspaceDir}）与受测 daemon 实际工作区（${info.workspace}）不一致；` +
        "请通过 createDaemon 在同一隔离目录启动 daemon，或显式绑定 workspaceDir 并核验种子一致";
      recordFailure(reason, info.workspace);
      throw new Error(reason);
    }
    if (seedDir) {
      verifySeedFilesInWorkspace(seedDir, expectedWorkspaceDir);
    }
    return { workspaceVerified: true, daemonWorkspace: info.workspace };
  } catch (err) {
    if (err instanceof Error && /工作区错配|工作区绑定核验失败/.test(err.message)) {
      throw err;
    }
    if (err instanceof Error && /工作区种子核验失败/.test(err.message)) {
      recordFailure(err.message, daemonWorkspace);
      throw err;
    }
    const detail = err instanceof Error ? err.message : String(err);
    const reason = `工作区绑定核验失败：无法通过 system.info 确认受测 daemon 工作区（${detail}），已中止发送与签收`;
    recordFailure(reason, daemonWorkspace);
    throw new Error(reason);
  }
}

export interface ObserveRoundOptions {
  client: DaemonRpcClient;
  runDir: string;
  viewsDir: string;
  graphId: string;
  branchId: string;
  threadId: string;
  baseline: RoundBaseline;
  baselineView: any;
  continueOrderId?: string;
  maxPolls?: number;
  pollIntervalMs?: number;
  onPoll?: (ctx: { poll: number; view: any; client: DaemonRpcClient; threadId: string }) => Promise<void> | void;
  onAssistantReply?: (ctx: {
    replyText: string;
    threadState: any;
    view: any;
    client: DaemonRpcClient;
    threadId: string;
  }) => Promise<{ handled: boolean; nextBaselineMessageCount?: number } | void>;
}

export interface ObserveRoundResult {
  polls: number;
  lastHeartbeatAtMs: number;
  lastHealthOk: boolean;
  latestView: any;
  collectionState: Phase6CollectionState;
  directAnswerReplyText: string | null;
  rootSelection: RoundRootSelection;
}

/**
 * 共享观察循环（供 E1 runPhase6Experiment 与 E2 runStage / resumeObservation 共用）：
 * 只读采集 /health、governance.view 与本轮线程消息，绝不发送占位消息或替用户取消订单。
 */
export async function observeRound(opts: ObserveRoundOptions): Promise<ObserveRoundResult> {
  mkdirSync(opts.viewsDir, { recursive: true });
  const maxPolls = opts.maxPolls ?? 30;
  const pollIntervalMs = opts.pollIntervalMs ?? 100;
  let polls = 0;
  let lastHeartbeatAtMs = Date.now();
  let lastHealthOk = false;
  let latestView: any = opts.baselineView;
  let collectionState: Phase6CollectionState = "poll-timeout";
  let directAnswerReplyText: string | null = null;
  let rootSelection: RoundRootSelection = {
    order: null,
    isContinuation: Boolean(opts.continueOrderId),
    hasNewRoundProgress: false,
  };

  const scope = {
    rootGraphId: opts.graphId,
    branchId: opts.branchId,
    threadId: opts.threadId,
    baseline: opts.baseline,
    continueOrderId: opts.continueOrderId,
  };

  let activeBaselineMessageCount = opts.baseline.threadMessageCount;

  for (let i = 0; i < maxPolls; i++) {
    polls += 1;
    const h = await opts.client.health();
    lastHealthOk = h.ok;
    if (h.ok) {
      lastHeartbeatAtMs = Date.now();
    } else {
      collectionState = "health-lost";
      atomicWriteJson(join(opts.runDir, "heartbeat.json"), {
        poll: polls,
        atMs: lastHeartbeatAtMs,
        health: h,
        collectionState,
      });
      break;
    }

    latestView = await opts.client.rpc<any>("governance.view", {
      rootGraphId: opts.graphId,
      branchId: opts.branchId,
    });
    atomicWriteJson(join(opts.viewsDir, "view.latest.json"), latestView);
    atomicWriteJson(join(opts.runDir, "heartbeat.json"), {
      poll: polls,
      atMs: lastHeartbeatAtMs,
      health: h,
    });

    rootSelection = selectRoundRootOrder(latestView, scope);
    const root = rootSelection.order;
    if (!root) {
      try {
        const threadState = await opts.client.rpc<any>("assistant.get_thread", {
          graphId: opts.graphId,
          threadId: opts.threadId,
        });
        const reply = extractFinalAssistantReply(threadState, activeBaselineMessageCount);
        if (reply !== null) {
          latestView = await opts.client.rpc<any>("governance.view", {
            rootGraphId: opts.graphId,
            branchId: opts.branchId,
          });
          atomicWriteJson(join(opts.viewsDir, "view.latest.json"), latestView);
          rootSelection = selectRoundRootOrder(latestView, scope);
          if (!rootSelection.order) {
            const handled = opts.onAssistantReply
              ? await opts.onAssistantReply({
                  replyText: reply,
                  threadState,
                  view: latestView,
                  client: opts.client,
                  threadId: opts.threadId,
                })
              : undefined;
            if (handled && handled.handled) {
              if (typeof handled.nextBaselineMessageCount === "number") {
                activeBaselineMessageCount = handled.nextBaselineMessageCount;
              } else {
                const msgs = Array.isArray(threadState?.thread?.messages)
                  ? threadState.thread.messages
                  : Array.isArray(threadState?.messages)
                    ? threadState.messages
                    : [];
                activeBaselineMessageCount = msgs.length;
              }
            } else {
              directAnswerReplyText = reply;
              collectionState = "direct-answer-replied";
              break;
            }
          }
        }
      } catch {
        // 无法读取线程时继续观察，不提前判直答
      }
    } else {
      const progressedEnough = !rootSelection.isContinuation || rootSelection.hasNewRoundProgress;
      if (progressedEnough && root.status === "awaiting_review") {
        collectionState = "root-awaiting-review";
        break;
      }
      if (progressedEnough && ["accepted", "cancelled", "superseded"].includes(root.status)) {
        collectionState = "root-terminal";
        break;
      }
    }

    if (opts.onPoll) {
      await opts.onPoll({ poll: polls, view: latestView, client: opts.client, threadId: opts.threadId });
    }
    if (pollIntervalMs > 0) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }

  return {
    polls,
    lastHeartbeatAtMs,
    lastHealthOk,
    latestView,
    collectionState,
    directAnswerReplyText,
    rootSelection,
  };
}

export interface RunPhase6ExperimentInput {
  snapshotId: string;
  scenario: Phase6Scenario;
  mode?: Phase6Mode;
  round?: string;
  baseDir?: string;
  sourceDir?: string;
  seedDir?: string;
  /** 可选：由脚手架在同一隔离目录内启动 daemon（推荐，天然保证工作区与种子一致）。 */
  createDaemon?: (prepared: {
    runDir: string;
    workspaceDir: string;
    agentDir: string;
    vaultDir: string;
    env: NodeJS.ProcessEnv;
    manifest: Phase6Manifest;
  }) => Promise<{ daemonUrl: string; token?: string; close?: () => Promise<void> | void }>;
  /** 已启动的隔离 Calcite daemon 地址与鉴权 token（未传 createDaemon 时必填）。 */
  daemonUrl?: string;
  token?: string;
  /** 连接已有 daemon 且多轮共用同一项目工作区时显式绑定，必须与 system.info.workspace 一致。 */
  workspaceDir?: string;
  /** 显式绑定已有工作区且种子已在前轮落盘时置 true，仅校验不覆写。 */
  seedAlreadyPresent?: boolean;
  /** 显式续办同一会话与既有根订单（不传则始终建新线程且只跟踪本轮新建根）。 */
  continueThreadId?: string;
  continueOrderId?: string;
  graphId: string;
  branchId?: string;
  /** 发送给被测系统的唯一公开业务消息（不附带节点清单或内部提示）。 */
  publicPrompt: string;
  /** 发送消息时使用的产品权限档位（默认 autorder）。 */
  permissionTier?: string;
  /** 可选：显式指定本次发送使用的模型（真实模型隔离复测用）。 */
  modelOverride?: { provider: string; model: string };
  /** 最大观察轮询次数与间隔。观察窗口结束只停止采集，绝不替用户取消订单。 */
  maxPolls?: number;
  pollIntervalMs?: number;
  /** 可选：每轮观察回调（例如驱动受控测试泵、处理发给用户的 support 请求或观察真实模型推进）。 */
  onPoll?: (ctx: { poll: number; view: any; client: DaemonRpcClient; threadId: string }) => Promise<void> | void;
  /** 可选：当未建根订单但助手发出非空回复时触发（用于真实用户代理回应澄清提问；返回 handled:true 则继续观察而非提前结束）。 */
  onAssistantReply?: (ctx: {
    replyText: string;
    threadState: any;
    view: any;
    client: DaemonRpcClient;
    threadId: string;
  }) => Promise<{ handled: boolean; nextBaselineMessageCount?: number } | void>;
  /** 必传：独立于被测进程的业务核验函数，必须从回调提供的 workspaceDir 读取并声明 source 与逐项结果。 */
  runIndependentChecks: (ctx: {
    workspaceDir: string;
    runDir: string;
    view: any;
    threadId: string;
    rootOrder: any | null;
    directAnswerReplyText: string | null;
    sendResult: any;
    client: DaemonRpcClient;
  }) => Promise<IndependentChecksInput> | IndependentChecksInput;
  /** 从独立记录库按引用读取原始确认。未接入时保留自动实验路径，不授予真人签收结论。 */
  readOperatorConfirmation?: (credentialRef: string) => Promise<OperatorConfirmation | null>;
  /** 操作员确认时记录 reviewDigest，正式提交前再次核对报告与交付快照。 */
  humanSignOff?: (ctx: {
    reviewDigest: string;
    rootOrder: any;
    report: any;
    view: any;
    checks: IndependentChecksInput;
    deliveryHash: string;
    client: DaemonRpcClient;
  }) => Promise<{
    approved: boolean;
    reason?: string;
    source?: SignSource;
    credentialRef?: string;
  }>;
  /** 可选：机制覆盖判定函数（不提供时绝不从 accepted 反推能力“已验证”）。 */
  evaluateCapability?: (ctx: {
    view: any;
    rootOrder: any | null;
    checks: IndependentChecksInput;
    sendResult: any;
    directAnswerReplyText: string | null;
  }) => {
    triggered: boolean;
    entryAvailable?: boolean;
    ok: boolean;
    evidenceMissing?: boolean;
    firstBreakpoint?: string | null;
  };
  nextAction?: string;
  /** 签收与裁判严格规则版本：新正式实验默认 2（严格）；仅历史样本回放时显式传 1。 */
  ruleVersion?: ReviewRuleVersion;
}

export interface RunPhase6ExperimentResult {
  runDir: string;
  manifest: Phase6Manifest;
  threadId: string;
  collector: {
    polls: number;
    collectionState: Phase6CollectionState;
    lastHeartbeatAtMs: number;
    processHealth: ProcessHealthResult;
    workspaceVerified: boolean;
    daemonWorkspace: string | null;
    baselineOrderIds: string[];
    rootOrderId: string | null;
    rootStatusBeforeSign: string | null;
    rootStatusFinal: string | null;
    directAnswerReplyText: string | null;
    /** 向后兼容旧字段：仅代表已提交签收 RPC 且订单变为 accepted，不能独自证明真人操作（请同时核对 signSource 与 reviewFacts）。 */
    humanSigned: boolean;
    signOffCallbackApproved: boolean;
    signOffRpcSubmitted: boolean;
    signOffRpcResponded: boolean;
    signOffRpcUncertain: boolean;
    orderAccepted: boolean;
    signSource: SignSource;
    signCredentialRef: string | null;
    deliveryHashAtCheck: string;
    deliveryHashAtSign: string | null;
    codeHashAtSign: string | null;
    reportDrifted: boolean;
    deliveryDrifted: boolean;
    codeDrifted: boolean;
    signOffBlockedReason: string | null;
    signOffReason: string | null;
    ruleVersion: ReviewRuleVersion;
    formalSignoffStatus: FormalSignoffStatus;
    reviewFacts: ReviewFacts;
    checkpointPath: string | null;
    endCodeHash: string;
  };
  independentChecks: IndependentChecksInput;
  verdict: EnrichedJudgeVerdict;
  reviewFacts: ReviewFacts;
  verdictPath: string;
  reportPath: string;
}

function renderHandoverMarkdown(
  manifest: Phase6Manifest,
  verdict: EnrichedJudgeVerdict,
  checks: IndependentChecksInput,
  reviewFacts: ReviewFacts,
  nextAction: string,
): string {
  const capText = verdict.firstBreakpoint
    ? `${verdict.capability}（首个断点：${verdict.firstBreakpoint}）`
    : verdict.capability;
  const userText = reviewFacts.operatorTraceable
    ? `操作员签收（source=operator, ref=${reviewFacts.signCredentialRef}），无救援`
    : reviewFacts.signOffRpcUncertain
      ? `签收 RPC 应答丢失（结果未知，未盲目重发，orderAccepted=${String(reviewFacts.orderAccepted)}）`
      : reviewFacts.integrity.signOffBlockedReason
        ? `签收门禁拦截（${reviewFacts.integrity.signOffBlockedReason}），未签收`
        : reviewFacts.signSource === "script" && reviewFacts.orderAccepted
          ? `独立核验后脚本代签（source=script${reviewFacts.signCredentialRef ? `, ref=${reviewFacts.signCredentialRef}` : ""}，非真人操作，正式签收证据不足），无救援`
          : reviewFacts.orderAccepted
            ? `根订单已 accepted 但未核清有效签收来源（source=${reviewFacts.signSource}, rpcSubmitted=${String(reviewFacts.signOffRpcSubmitted)}，正式签收证据不足）`
            : "未签收或直答，无救援";
  const evidenceText = `manifest.json / collector.json / views/view.latest.json / verdict.json（独立核验 ${checks.passed}/${checks.total}, ok=${String(checks.ok)}, source=${checks.source ?? "missing"}）`;
  return [
    `# 第六阶段单案交接单 · ${manifest.scenario} (${manifest.mode} / ${manifest.round})`,
    "",
    "| 场景与快照 | 业务结论 | 能力触发与首个断点 | 用户行为与救援 | 可复查证据 | 下一动作 |",
    "|---|---|---|---|---|---|",
    `| ${manifest.scenario} / ${manifest.codeHash.slice(0, 12)} | ${verdict.business}（检查 ${checks.passed}/${checks.total} / 正式签收 ${reviewFacts.formalSignoffStatus}） | ${capText} | ${userText} | ${evidenceText} | ${nextAction} |`,
    "",
    `- 规则版本：ruleVersion=${reviewFacts.ruleVersion}`,
    `- 环境结论：${verdict.environment}`,
    `- 独立检查：${checks.passed}/${checks.total}（ok=${String(checks.ok)}, source=${checks.source ?? "missing"}）`,
    `- 签收明细：formalSignoff=${reviewFacts.formalSignoffStatus} / callbackApproved=${String(reviewFacts.signOffCallbackApproved)} / rpcSubmitted=${String(reviewFacts.signOffRpcSubmitted)} / rpcResponded=${String(reviewFacts.signOffRpcResponded)} / rpcUncertain=${String(reviewFacts.signOffRpcUncertain)} / orderAccepted=${String(reviewFacts.orderAccepted)} / signSource=${reviewFacts.signSource}${reviewFacts.signCredentialRef ? ` (${reviewFacts.signCredentialRef})` : ""}`,
    `- 漂移核对：reportDrifted=${String(reviewFacts.integrity.reportDrifted)} / deliveryDrifted=${String(reviewFacts.integrity.deliveryDrifted)} / codeDrifted=${String(reviewFacts.integrity.codeDrifted)}`,
    `- 可重新核验入口：${reviewFacts.reverifyEntry.graphId}/${reviewFacts.reverifyEntry.branchId}/${reviewFacts.reverifyEntry.threadId}${reviewFacts.reverifyEntry.orderId ? `#${reviewFacts.reverifyEntry.orderId}` : ""}`,
    `- 缺失证据：${verdict.missingEvidence.length ? verdict.missingEvidence.join(", ") : "无"}`,
    `- 裁决依据：${verdict.reasons.join("；")}`,
    "",
  ].join("\n");
}

/**
 * 端到端场景驱动 + 独立采集 + 独立业务核验 + 硬门禁人工签收 + 三列裁判落盘。
 */
export async function runPhase6Experiment(
  input: RunPhase6ExperimentInput,
): Promise<RunPhase6ExperimentResult> {
  if (!input.createDaemon && !input.daemonUrl) {
    throw new Error("必须提供 createDaemon 或 daemonUrl 之一");
  }
  if (input.continueOrderId && !input.continueThreadId) {
    throw new Error("显式续办 continueOrderId 时必须同时提供对应 continueThreadId");
  }

  const prepared = prepareIsolatedPhase6Run({
    snapshotId: input.snapshotId,
    scenario: input.scenario,
    mode: input.mode ?? "natural",
    round: input.round ?? "r1",
    baseDir: input.baseDir ?? PHASE6_ROOT,
    signRoot: false, // 默认关闭自动签收
    sourceDir: input.sourceDir,
    seedDir: input.seedDir,
    workspaceDir: input.workspaceDir,
    seedAlreadyPresent: input.seedAlreadyPresent,
  });

  const startedDaemon = input.createDaemon ? await input.createDaemon(prepared) : null;
  const daemonUrl = startedDaemon?.daemonUrl ?? input.daemonUrl!;
  const token = startedDaemon?.token ?? input.token;

  try {
    const branchId = input.branchId ?? "main";
    const client = createDaemonRpcClient(daemonUrl, token);
    const viewsDir = join(prepared.runDir, "views");
    mkdirSync(viewsDir, { recursive: true });

    // 0) 发送前强制校验目标 daemon 实际工作区与清单绑定工作区一致（查询失败、缺字段或错配一律立即终止，零发单、零签收）
    const binding = await verifyDaemonWorkspaceBinding(client, prepared.workspaceDir, prepared.runDir, input.seedDir);
    const workspaceVerified = binding.workspaceVerified;
    const daemonWorkspace = binding.daemonWorkspace;

    // 1) 创建新线程（或复用显式指定续办线程），并在发送本轮消息前采集域与线程基线
    let threadId = input.continueThreadId ?? "";
    let baselineMessages: any[] = [];
    if (threadId) {
      const existingThread = await client.rpc<any>("assistant.get_thread", {
        graphId: input.graphId,
        threadId,
      });
      baselineMessages = existingThread?.thread?.messages ?? existingThread?.messages ?? [];
    } else {
      const created = await client.rpc<{ threadId: string }>("assistant.create_thread", {
        graphId: input.graphId,
        title: `phase6-${input.scenario}-${input.mode ?? "natural"}-${input.round ?? "r1"}`,
      });
      threadId = created.threadId;
    }

    const baselineView = await client.rpc<any>("governance.view", {
      rootGraphId: input.graphId,
      branchId,
    });
    const baseline = captureRoundBaseline(baselineView, baselineMessages);
    if (input.continueOrderId && !baseline.orderIds.has(input.continueOrderId)) {
      throw new Error(`显式续办的根订单 ${input.continueOrderId} 不在当前域基线中，禁止继续`);
    }

    writeFileSync(
      join(prepared.runDir, "public-prompt.txt"),
      input.publicPrompt + "\n",
      "utf8",
    );

    const sendResult = await client.rpc<any>("assistant.send_message", {
      graphId: input.graphId,
      threadId,
      content: input.publicPrompt,
      ...(input.permissionTier ? { permissionTier: input.permissionTier } : {}),
      ...(input.branchId ? { branchId: input.branchId } : {}),
      ...(input.modelOverride ? { modelOverride: input.modelOverride } : {}),
    });

    // 2) 独立观察器循环采集 /health、governance.view 与本轮线程回复（共用 observeRound）
    const scope = {
      rootGraphId: input.graphId,
      branchId,
      threadId,
      baseline,
      continueOrderId: input.continueOrderId,
    };
    const observed = await observeRound({
      client,
      runDir: prepared.runDir,
      viewsDir,
      graphId: input.graphId,
      branchId,
      threadId,
      baseline,
      baselineView,
      continueOrderId: input.continueOrderId,
      maxPolls: input.maxPolls,
      pollIntervalMs: input.pollIntervalMs,
      onPoll: input.onPoll,
      onAssistantReply: input.onAssistantReply,
    });
    const { polls, lastHeartbeatAtMs, lastHealthOk, collectionState, directAnswerReplyText, rootSelection } = observed;
    let latestView = observed.latestView;

    const rootBeforeSign = rootSelection.order;
    const observationIncomplete = collectionState === "poll-timeout" || collectionState === "health-lost";

    let checkpointPath: string | null = null;
    if (observationIncomplete) {
      checkpointPath = join(prepared.runDir, "checkpoint.json");
      atomicWriteJson(checkpointPath, {
        schemaVersion: 1,
        savedAt: new Date().toISOString(),
        collectionState,
        polls,
        lastHeartbeatAtMs,
        graphId: input.graphId,
        branchId,
        threadId,
        continueOrderId: input.continueOrderId ?? null,
        baselineOrderIds: [...baseline.orderIds],
        rootOrderId: rootBeforeSign?.id ?? null,
        rootStatus: rootBeforeSign?.status ?? null,
        note: "观察窗口结束只停止采集并保存可恢复断点，未取消任何被测订单",
      });
    }

    // 3) 核验前先对工作区交付快照做 SHA-256 固化，防止“核验后、签收前换包”
    const deliveryHashAtCheck = computeDirectoryDigest(prepared.workspaceDir).digest;
    const independentChecks = await input.runIndependentChecks({
      workspaceDir: prepared.workspaceDir,
      runDir: prepared.runDir,
      view: latestView,
      threadId,
      rootOrder: rootBeforeSign,
      directAnswerReplyText,
      sendResult,
      client,
    });
    const checksEval = validateIndependentChecks(independentChecks);

    // 4) 共享签收硬门禁（签收前核对报告/修订/attempt/交付快照/代码快照，且 RPC 应答丢失不盲目重发）
    const pendingReportBefore = rootBeforeSign ? findPendingReportForRoot(latestView, rootBeforeSign) : null;
    const reviewRes = await executeGuardedRootReview({
      client,
      graphId: input.graphId,
      branchId,
      workspaceDir: prepared.workspaceDir,
      sourceDir: input.sourceDir,
      codeHashAtStart: prepared.manifest.codeHash,
      viewsDir,
      scope,
      collectionState,
      latestView,
      rootSelection,
      workspaceVerified,
      independentChecks,
      deliveryHashAtCheck,
      idempotencyKeyPrefix: "phase6-human-sign",
      humanSignOff: input.humanSignOff,
      readOperatorConfirmation: input.readOperatorConfirmation,
    });
    latestView = reviewRes.latestView;

    const finalSelection = selectRoundRootOrder(latestView, scope);
    const rootFinal = finalSelection.order;
    const isDirectAnswer = collectionState === "direct-answer-replied" && !rootFinal;
    const reviewFacts = normalizeReviewFacts({
      ruleVersion: input.ruleVersion ?? 2,
      graphId: input.graphId,
      branchId,
      threadId,
      workspaceDir: prepared.workspaceDir,
      rootBeforeSign,
      reportBeforeSign: pendingReportBefore,
      rootFinal,
      isDirectAnswer,
      codeHashAtStart: prepared.manifest.codeHash,
      deliveryHashAtCheck,
      review: reviewRes,
    });
    const orderAccepted = reviewFacts.orderAccepted;
    const humanSigned = reviewFacts.legacyHumanSigned;
    const endCodeSnap = computeCodeSnapshotHash(input.sourceDir);

    // 观察器状态：超时/仍在运行绝不伪装成 completed
    const reportedStatus =
      collectionState === "health-lost"
        ? "running"
        : collectionState === "poll-timeout"
          ? "observation-window-ended"
          : rootFinal?.status === "accepted" || collectionState === "direct-answer-replied"
            ? "completed"
            : "running";
    const processHealth = observeProcessHealth({
      pidAlive: lastHealthOk,
      reportedStatus,
      lastHeartbeatAtMs,
      nowMs: Date.now(),
      exitCode: lastHealthOk ? null : 1,
    });

    // 无机制专属证据时，严禁从 root.status === "accepted" 反推能力“已验证”
    const capabilityCheck = input.evaluateCapability
      ? input.evaluateCapability({
          view: latestView,
          rootOrder: rootFinal,
          checks: independentChecks,
          sendResult,
          directAnswerReplyText,
        })
      : rootFinal
        ? {
            triggered: true,
            entryAvailable: true,
            ok: false,
            evidenceMissing: true,
            firstBreakpoint: reviewFacts.integrity.signOffBlockedReason ? "signoff-blocked" : null,
          }
        : {
            triggered: false,
            entryAvailable: true,
            ok: false,
            firstBreakpoint: observationIncomplete ? "observation-window-ended" : null,
          };

    const verdict = judgeWithReviewFacts(
      {
        mode: prepared.manifest.mode,
        snapshotHashes: [prepared.manifest.codeHash, endCodeSnap.digest],
        processHealth,
        directAnswer: isDirectAnswer,
        directAnswerReplyText,
        observationIncomplete,
        workspaceVerified,
        rootOrder: rootFinal
          ? {
              id: rootFinal.id,
              status: rootFinal.status,
              hold: rootFinal.hold,
              blockedByDeadlineMs: rootFinal.blockedByDeadlineMs,
            }
          : null,
        independentChecks,
        autoSignedOnly: false,
        capabilityCheck,
      },
      reviewFacts,
    );

    const collector = {
      polls,
      collectionState,
      lastHeartbeatAtMs,
      processHealth,
      workspaceVerified,
      daemonWorkspace,
      baselineOrderIds: [...baseline.orderIds],
      rootOrderId: rootFinal?.id ?? null,
      rootStatusBeforeSign: rootBeforeSign?.status ?? null,
      rootStatusFinal: rootFinal?.status ?? null,
      directAnswerReplyText,
      humanSigned,
      signOffCallbackApproved: reviewFacts.signOffCallbackApproved,
      signOffRpcSubmitted: reviewFacts.signOffRpcSubmitted,
      signOffRpcResponded: reviewFacts.signOffRpcResponded,
      signOffRpcUncertain: reviewFacts.signOffRpcUncertain,
      orderAccepted,
      signSource: reviewFacts.signSource,
      signCredentialRef: reviewFacts.signCredentialRef,
      deliveryHashAtCheck,
      deliveryHashAtSign: reviewFacts.integrity.deliveryHashAtSign,
      codeHashAtSign: reviewFacts.integrity.codeHashAtSign ?? null,
      reportDrifted: reviewFacts.integrity.reportDrifted,
      deliveryDrifted: reviewFacts.integrity.deliveryDrifted,
      codeDrifted: reviewFacts.integrity.codeDrifted,
      signOffBlockedReason: reviewFacts.integrity.signOffBlockedReason,
      signOffReason: reviewRes.signOffReason,
      ruleVersion: reviewFacts.ruleVersion,
      formalSignoffStatus: reviewFacts.formalSignoffStatus,
      reviewFacts,
      checkpointPath,
      endCodeHash: endCodeSnap.digest,
    };
    atomicWriteJson(join(prepared.runDir, "collector.json"), collector);
    const verdictPath = join(prepared.runDir, "verdict.json");
    atomicWriteJson(verdictPath, { independentChecks, verdict, reviewFacts });
    const reportPath = join(prepared.runDir, "report.md");
    writeFileSync(
      reportPath,
      renderHandoverMarkdown(
        prepared.manifest,
        verdict,
        independentChecks,
        reviewFacts,
        input.nextAction ?? "按第六阶段计划推进后续场景",
      ),
      "utf8",
    );

    return {
      runDir: prepared.runDir,
      manifest: prepared.manifest,
      threadId,
      collector,
      independentChecks,
      verdict,
      reviewFacts,
      verdictPath,
      reportPath,
    };
  } finally {
    await startedDaemon?.close?.();
  }
}
