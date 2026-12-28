/**
 * G19 · 监督治理客户端类型、常量与双语标签。
 */
import type { Governance } from "@calcite/contract";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";

export type GovernanceDomain = Governance.Domain;
export type GovernanceView = Governance.View;
export type GovernanceOrder = Governance.Order;
export type GovernancePolicy = Governance.Policy;
export type GovernanceBalance = Governance.Balance;
export type GovernanceRequestRecord = Governance.RequestRecord;
export type GovernanceRequestInput = Governance.RequestInput;
export type GovernanceReviewTarget = Governance.ReviewTarget;
export type GovernanceReport = Governance.Report;
export type GovernanceReportKind = Governance.ReportKind;
export type GovernanceDiscussionThread = Governance.DiscussionThread;
export type GovernanceDecision = Governance.Decision;
export type GovernanceActionView = Governance.ActionView;
export type GovernanceReceipt = Governance.Receipt;
export type GovernanceResolution = Governance.Resolution;

export const GOVERNANCE_PAGE_DEFAULT = 50;
export const GOVERNANCE_PAGE_MAX = 100;
export const GOVERNANCE_MICROS_PER_USD = 1_000_000;

export const TERMINAL_ORDER_STATUSES: ReadonlySet<GovernanceOrder["status"]> = new Set([
  "accepted",
  "cancelled",
  "superseded",
]);

export const ORDER_STATUS_LABELS: Record<GovernanceOrder["status"], string> = {
  issued: "已开单",
  running: "执行中",
  awaiting_review: "待验收",
  accepted: "已验收",
  cancelled: "已终止",
  superseded: "已被替代",
};

export const ORDER_HOLD_LABELS: Record<NonNullable<GovernanceOrder["hold"]>, string> = {
  paused: "已暂停",
  budget: "预算不足",
  blocked: "受阻",
  waiting: "等待下属",
};

export const REQUEST_STATE_LABELS: Record<GovernanceRequestRecord["state"], string> = {
  pending: "待决定",
  approved: "已批准（待执行）",
  rejected: "已拒绝",
  expired: "已过期",
  applied: "已生效",
  failed: "执行失败",
};

export const REQUEST_KIND_LABELS: Record<GovernanceRequestInput["kind"] | "graph", string> = {
  budget: "追加预算",
  support: "求助",
  permission: "权限申请",
  retire: "停用成员",
  share: "共享成员",
  experience: "经验提升",
  graph: "图变更提案",
};

export const ORDER_STATUS_LABELS_EN: Record<GovernanceOrder["status"], string> = {
  issued: "Issued",
  running: "Running",
  awaiting_review: "Awaiting review",
  accepted: "Accepted",
  cancelled: "Cancelled",
  superseded: "Superseded",
};

export const ORDER_HOLD_LABELS_EN: Record<NonNullable<GovernanceOrder["hold"]>, string> = {
  paused: "Paused",
  budget: "Insufficient budget",
  blocked: "Blocked",
  waiting: "Waiting for reports",
};

export const REQUEST_STATE_LABELS_EN: Record<GovernanceRequestRecord["state"], string> = {
  pending: "Pending",
  approved: "Approved (pending apply)",
  rejected: "Rejected",
  expired: "Expired",
  applied: "Applied",
  failed: "Failed",
};

export const REQUEST_KIND_LABELS_EN: Record<GovernanceRequestInput["kind"] | "graph", string> = {
  budget: "Budget increase",
  support: "Support",
  permission: "Permission",
  retire: "Retire member",
  share: "Share member",
  experience: "Experience upgrade",
  graph: "Graph change proposal",
};

export type GovernanceActionId =
  | "pause"
  | "resume"
  | "stop"
  | "takeover"
  | "review.accept"
  | "review.supplement"
  | "review.rework"
  | "request.budget"
  | "request.support"
  | "request.permission"
  | "resolve.approve"
  | "resolve.reject"
  | "resolve.answer"
  | "policy.save"
  | "action.recheck";

export const ACTION_LABELS: Record<GovernanceActionId, string> = {
  pause: "暂停",
  resume: "恢复",
  stop: "急停",
  takeover: "接管",
  "review.accept": "接受成果",
  "review.supplement": "要求补证",
  "review.rework": "指定返工",
  "request.budget": "申请追加额度",
  "request.support": "发起求助",
  "request.permission": "申请能力权限",
  "resolve.approve": "批准",
  "resolve.reject": "拒绝",
  "resolve.answer": "回答",
  "policy.save": "保存策略",
  "action.recheck": "核对动作状态",
};

export const GOVERNANCE_ACTION_LABELS_EN: Record<GovernanceActionId, string> = {
  pause: "Pause",
  resume: "Resume",
  stop: "Emergency Stop",
  takeover: "Take Over",
  "review.accept": "Accept",
  "review.supplement": "Request Evidence",
  "review.rework": "Request Rework",
  "request.budget": "Request More Budget",
  "request.support": "Ask for Help",
  "request.permission": "Request Capability Access",
  "resolve.approve": "Approve",
  "resolve.reject": "Reject",
  "resolve.answer": "Answer",
  "policy.save": "Save Policy",
  "action.recheck": "Re-check Action",
};

export const REPORT_KIND_LABELS: Record<GovernanceReportKind, string> = {
  progress: "进度汇报",
  proposal: "方案请示",
  help: "问题求助",
  milestone: "阶段性交付",
  final: "最终交付",
};

export const REPORT_KIND_LABELS_EN: Record<GovernanceReportKind, string> = {
  progress: "Progress Update",
  proposal: "Proposal Review",
  help: "Help Request",
  milestone: "Milestone Delivery",
  final: "Final Delivery",
};

export function orderStatusLabel(status: GovernanceOrder["status"], locale?: LocaleId): string {
  return pickLocale(locale, ORDER_STATUS_LABELS[status], ORDER_STATUS_LABELS_EN[status]);
}

export function orderHoldLabel(
  hold: NonNullable<GovernanceOrder["hold"]>,
  locale?: LocaleId,
): string {
  return pickLocale(locale, ORDER_HOLD_LABELS[hold], ORDER_HOLD_LABELS_EN[hold]);
}

export function requestStateLabel(
  state: GovernanceRequestRecord["state"],
  locale?: LocaleId,
): string {
  return pickLocale(locale, REQUEST_STATE_LABELS[state], REQUEST_STATE_LABELS_EN[state]);
}

export function requestKindLabel(
  kind: GovernanceRequestInput["kind"] | "graph",
  locale?: LocaleId,
): string {
  return pickLocale(locale, REQUEST_KIND_LABELS[kind] ?? kind, REQUEST_KIND_LABELS_EN[kind] ?? kind);
}

export function governanceActionLabel(id: GovernanceActionId, locale?: LocaleId): string {
  return pickLocale(locale, ACTION_LABELS[id], GOVERNANCE_ACTION_LABELS_EN[id]);
}

export function reportKindLabel(kind: GovernanceReportKind, locale?: LocaleId): string {
  return locale === "en-US" ? REPORT_KIND_LABELS_EN[kind] : REPORT_KIND_LABELS[kind];
}

export const M1_REQUEST_KINDS = ["budget", "support", "permission", "graph"] as const;
export type M1RequestKind = (typeof M1_REQUEST_KINDS)[number];

/** 客户端可以自行填写的申请类型；graph 只能由服务端预演生成，客户端只审批。 */
export const CLIENT_REQUEST_KINDS = ["budget", "support", "permission"] as const;
export type ClientRequestKind = (typeof CLIENT_REQUEST_KINDS)[number];

/** 无预算账本时隐藏借款/追加预算入口，仅保留求助与权限申请。 */
export function governanceClientRequestKinds(
  budgetAvailable: boolean,
): readonly ClientRequestKind[] {
  return budgetAvailable
    ? CLIENT_REQUEST_KINDS
    : CLIENT_REQUEST_KINDS.filter((kind) => kind !== "budget");
}

export function isTerminalOrderStatus(status: GovernanceOrder["status"]): boolean {
  return TERMINAL_ORDER_STATUSES.has(status);
}
