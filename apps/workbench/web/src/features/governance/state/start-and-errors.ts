/**
 * G19 · 无预算开单载荷、失败诊断、事件序号与截止时间辅助。
 */
import type { Governance } from "@calcite/contract";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import { sameGovernanceDomain, type GovernanceViewState } from "./view-projector.ts";

export const GOVERNANCE_OPEN_LIMITS: Governance.Limits = Object.freeze({
  costMicros: 0,
  maxNodes: Number.MAX_SAFE_INTEGER,
  maxDepth: Number.MAX_SAFE_INTEGER,
  parallelism: Number.MAX_SAFE_INTEGER,
  maxAttempts: Number.MAX_SAFE_INTEGER,
  maxIdleTurns: Number.MAX_SAFE_INTEGER,
});

const GOVERNANCE_LIMIT_KEYS = [
  "costMicros",
  "maxNodes",
  "maxDepth",
  "parallelism",
  "maxAttempts",
  "maxIdleTurns",
] as const;

export function governanceStartLimits(
  overrides?: Partial<Governance.Limits> | null,
): Governance.Limits {
  const limits: Governance.Limits = { ...GOVERNANCE_OPEN_LIMITS };
  if (!overrides) return limits;
  for (const key of GOVERNANCE_LIMIT_KEYS) {
    const value = overrides[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      limits[key] = value;
    }
  }
  return limits;
}

export interface GovernanceStartDraft {
  threadId: string;
  objective: string;
  criteriaText: string;
  deadlineMinutes?: string;
  mode: "proposal" | "bounded";
  allowedPrefabsText: string;
  allowCreation: boolean;
  allowDelegation: boolean;
  humanFinalReview: boolean;
  allowConcurrent?: boolean;
  limits?: Partial<Governance.Limits>;
  nowMs?: number;
}

export interface GovernanceStartRequest {
  threadId: string;
  objective: string;
  criteria: Governance.Order["criteria"];
  limits: Governance.Limits;
  deadlineMs?: number;
  mode: "proposal" | "bounded";
  policy: Omit<Governance.Policy, "revision">;
  allowConcurrent?: boolean;
}

export function parseOptionalDeadlineMinutes(
  raw: string | undefined,
  nowMs: number = Date.now(),
  locale?: LocaleId,
): { ok: true; deadlineMs?: number } | { ok: false; error: string } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { ok: true };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0 || !Number.isInteger(parsed)) {
    return {
      ok: false,
      error: pickLocale(
        locale,
        "截止时限必须是正整数分钟，或留空表示不设截止时间。",
        "Deadline must be a positive whole number of minutes, or leave empty for no deadline.",
      ),
    };
  }
  const deadlineMs = nowMs + parsed * 60_000;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= nowMs) {
    return {
      ok: false,
      error: pickLocale(locale, "截止时间超出有效范围。", "Deadline is out of valid range."),
    };
  }
  return { ok: true, deadlineMs };
}

export function buildGovernanceStartRequest(
  draft: GovernanceStartDraft,
): GovernanceStartRequest | null {
  const threadId = draft.threadId.trim();
  const objective = draft.objective.trim();
  const criteria = draft.criteriaText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((text, index) => ({ id: `c${index + 1}`, text }));
  const allowedPrefabIds = draft.allowedPrefabsText
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (!threadId || !objective || criteria.length === 0 || allowedPrefabIds.length === 0) {
    return null;
  }
  const nowMs = draft.nowMs ?? Date.now();
  const parsedDeadline = parseOptionalDeadlineMinutes(draft.deadlineMinutes, nowMs);
  if (!parsedDeadline.ok) return null;
  return {
    threadId,
    objective,
    criteria,
    limits: governanceStartLimits(draft.limits),
    ...(parsedDeadline.deadlineMs !== undefined ? { deadlineMs: parsedDeadline.deadlineMs } : {}),
    mode: draft.mode,
    policy: {
      allowedPrefabIds,
      allowCreation: draft.allowCreation,
      allowDelegation: draft.allowDelegation,
      humanFinalReview: draft.humanFinalReview,
    },
    ...(draft.allowConcurrent === true ? { allowConcurrent: true } : {}),
  };
}

export type GovernanceFailureKind =
  | "invalid_input"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "budget"
  | "unprocessable"
  | "offline"
  | "unsupported"
  | "unknown";

export interface GovernanceFailure {
  kind: GovernanceFailureKind;
  title: string;
  detail: string;
  recovery: string;
  field?: string;
  retryable: boolean;
  keepIdempotencyKey: boolean;
}

interface GovernanceErrorLike {
  message?: unknown;
  code?: unknown;
  httpStatus?: unknown;
  domainCode?: unknown;
  data?: unknown;
}

export function classifyGovernanceError(error: unknown, locale?: LocaleId): GovernanceFailure {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const record = (error && typeof error === "object" ? error : {}) as GovernanceErrorLike;
  const message =
    typeof record.message === "string" && record.message
      ? record.message
      : L("治理请求失败", "Governance request failed");
  const code = typeof record.code === "number" ? record.code : undefined;
  const status = typeof record.httpStatus === "number" ? record.httpStatus : undefined;
  const domainCode = typeof record.domainCode === "string" ? record.domainCode : undefined;
  const data = record.data && typeof record.data === "object" ? (record.data as Record<string, unknown>) : undefined;
  const field = typeof data?.field === "string" ? data.field : undefined;

  if (code === -32601 || domainCode === "METHOD_NOT_FOUND") {
    return {
      kind: "unsupported",
      title: L("当前 Daemon 版本不支持监督治理接口", "This Daemon version does not support the governance API"),
      detail: message,
      recovery: L("普通产线仍可继续使用；升级 Daemon 后再打开治理面板。", "Normal pipelines remain available; upgrade the Daemon before opening Governance."),
      retryable: false,
      keepIdempotencyKey: false,
    };
  }
  if (status === 400 || code === -32602 || domainCode === "INVALID_PARAMS") {
    return {
      kind: "invalid_input",
      title: L("输入不完整或格式不正确", "Input is incomplete or malformed"),
      detail: message,
      recovery: L("已保留填写内容；请检查高亮字段后重新提交。", "Your input was preserved; check the highlighted field and submit again."),
      ...(field ? { field } : {}),
      retryable: true,
      keepIdempotencyKey: false,
    };
  }
  if (status === 401 || status === 403 || domainCode === "UNAUTHORIZED" || domainCode === "FORBIDDEN") {
    return {
      kind: "forbidden",
      title: L("当前身份无权执行该操作", "Your identity cannot perform this action"),
      detail: message,
      recovery: L("请说明权限来源，或通过助手发起协调申请；私有数据已隐藏。", "Explain your permission source or ask the assistant to coordinate; private data is hidden."),
      retryable: false,
      keepIdempotencyKey: false,
    };
  }
  if (status === 404 || code === -32004) {
    return {
      kind: "not_found",
      title: L("会话、任务或申请已失效", "The session, task, or request is no longer valid"),
      detail: message,
      recovery: L("已保留选择位置；请返回任务列表并重新绑定后再试。", "Your selection was preserved; return to the task list, re-bind, and try again."),
      retryable: true,
      keepIdempotencyKey: false,
    };
  }
  if (status === 402 || domainCode === "BUDGET_EXCEEDED") {
    return {
      kind: "budget",
      title: L("预算不足", "Insufficient budget"),
      detail: message,
      recovery: L("请缩小任务、追加额度或重新预演后再提交。", "Reduce the task, add budget, or re-run the preview before submitting."),
      retryable: true,
      keepIdempotencyKey: false,
    };
  }
  if (
    status === 409 ||
    code === -32009 ||
    domainCode === "GRAPH_VERSION_CONFLICT" ||
    domainCode === "GOVERNANCE_REVISION_CONFLICT" ||
    domainCode === "GOVERNANCE_REPORT_STALE" ||
    domainCode === "GOVERNANCE_CURSOR_EXPIRED" ||
    domainCode === "GOVERNANCE_POLICY_CONFLICT" ||
    domainCode === "GOVERNANCE_DIGEST_MISMATCH"
  ) {
    return {
      kind: "conflict",
      title: L("修订、报告或游标已过期", "Revision, report, or cursor expired"),
      detail: message,
      recovery: L("已保留你的选择；请查看新旧差异并重新加载，由你决定是否重试。", "Your selection was preserved; review the differences and reload, then decide whether to retry."),
      retryable: true,
      keepIdempotencyKey: false,
    };
  }
  if (status === 422 || code === -32022) {
    return {
      kind: "unprocessable",
      title: L("目标、依赖或预算当前不可执行", "The goal, dependencies, or budget cannot be executed now"),
      detail: message,
      recovery: L("请定位责任节点和原因，修正目标或发起申请。", "Locate the responsible node and reason, then fix the goal or submit a request."),
      retryable: false,
      keepIdempotencyKey: false,
    };
  }
  if (status === 0 || /无法连接|fetch failed|ENOTFOUND|ECONNREFUSED|timeout|timed out/i.test(message)) {
    return {
      kind: "offline",
      title: L("连接中断或结果未知", "Connection lost or result unknown"),
      detail: message,
      recovery: L("动作键已保留；重连后先核对动作状态，禁止换键重复执行。", "The action key was preserved; after reconnecting, verify the action state. Do not retry with a new key."),
      retryable: true,
      keepIdempotencyKey: true,
    };
  }
  return {
    kind: "unknown",
    title: L("治理请求失败", "Governance request failed"),
    detail: message,
    recovery: L("保留当前输入与动作键，重新加载后核对服务端事实。", "Keep the current input and action key; reload and verify server facts."),
    retryable: true,
    keepIdempotencyKey: true,
  };
}

export interface GovernanceChangedEvent {
  rootGraphId: string;
  branchId: string;
  seq: number;
  orderId?: string;
  revision?: number;
}

export type GovernanceEventDecision = "apply" | "drop_duplicate" | "drop_domain" | "resync";

export function classifyGovernanceChangedEvent(
  state: GovernanceViewState,
  event: GovernanceChangedEvent,
): GovernanceEventDecision {
  if (!state.domain) return "resync";
  if (!sameGovernanceDomain(state.domain, event)) return "drop_domain";
  if (!Number.isInteger(event.seq) || event.seq <= 0) return "resync";
  if (event.seq <= state.lastAcceptedSeq) return "drop_duplicate";
  if (event.seq > state.lastAcceptedSeq + 1) return "resync";
  return "apply";
}

export function findIndependentLegacyDescendants(
  orders: readonly Governance.Order[],
  rootOrder: Governance.Order,
): Governance.Order[] {
  if (rootOrder.parent) return [];
  const subtree = new Set<string>([rootOrder.id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const order of orders) {
      if (order.parent && subtree.has(order.parent.orderId) && !subtree.has(order.id)) {
        subtree.add(order.id);
        grew = true;
      }
    }
  }
  const affected: Governance.Order[] = [];
  for (const order of orders) {
    if (order.id === rootOrder.id || !subtree.has(order.id)) continue;
    if (["accepted", "cancelled", "superseded"].includes(order.status)) continue;
    const isIndependentLegacy =
      order.deadlineMs !== undefined &&
      order.deadlineSource !== "inherited" &&
      order.deadlineMs !== rootOrder.deadlineMs;
    if (isIndependentLegacy) affected.push(order);
  }
  return affected;
}

export function isLegacyChildrenConfirmError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /includeLegacyChildren|独立或来源不明的旧子任务期限/.test(message);
}

export interface PendingDeadlineOp {
  signature: string;
  key: string;
  expectedRevision: number;
}

export function resolveDeadlineSubmitKey(
  pending: PendingDeadlineOp | null,
  signature: string,
  currentRevision: number,
  mintKey: () => string,
): { key: string; expectedRevision: number; reused: boolean } {
  if (pending && pending.signature === signature && pending.expectedRevision === currentRevision) {
    return { key: pending.key, expectedRevision: pending.expectedRevision, reused: true };
  }
  return { key: mintKey(), expectedRevision: currentRevision, reused: false };
}
