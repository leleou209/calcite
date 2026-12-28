import type { Governance } from "@calcite/contract";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import type { ClientRequestKind, GovernanceActionId } from "../../../lib/governance-view.ts";

export type DetailTab = "overview" | "discussion" | "review" | "requests" | "policy" | "start";

export const CONTROL_ACTION_IDS: GovernanceActionId[] = ["pause", "resume", "stop", "takeover"];

export const ORDER_STATUS_IDS: Array<Governance.Order["status"]> = [
  "issued",
  "running",
  "awaiting_review",
  "accepted",
  "cancelled",
  "superseded",
];

export const REVIEW_ACTION_IDS: GovernanceActionId[] = [
  "review.accept",
  "review.supplement",
  "review.rework",
];

export const REQUEST_ACTION_IDS: GovernanceActionId[] = [
  "request.budget",
  "request.support",
  "request.permission",
];

export const RESOLVE_ACTION_IDS: GovernanceActionId[] = [
  "resolve.approve",
  "resolve.reject",
  "resolve.answer",
];

export type GovernanceParticipant =
  | Governance.Endpoint
  | "user"
  | (Governance.NodeKey & { kind: "worker"; incarnation: string });

export function endpointLabel(participant: GovernanceParticipant, locale?: LocaleId): string {
  if (participant === "user") return pickLocale(locale, "用户", "User");
  if (participant.kind === "assistant") {
    return pickLocale(locale, `助手会话 ${participant.threadId}`, `Assistant session ${participant.threadId}`);
  }
  if (participant.kind === "worker") {
    return pickLocale(locale, `${participant.nodeUid} · 督工`, `${participant.nodeUid} · Supervisor`);
  }
  return pickLocale(locale, `${participant.nodeUid} · 指挥官`, `${participant.nodeUid} · Commander`);
}

export function deadlineSourceLabel(source: Governance.DeadlineSource | undefined, locale?: LocaleId): string {
  if (source === "user") return pickLocale(locale, "用户设置", "User");
  if (source === "inherited") return pickLocale(locale, "继承根任务", "Inherited");
  if (source === "legacy") return pickLocale(locale, "旧记录", "Legacy");
  return pickLocale(locale, "未标注", "Unspecified");
}

export function formatDeadline(deadlineMs: number | undefined, locale?: LocaleId): string {
  if (deadlineMs === undefined || !Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    return pickLocale(locale, "未设截止时间", "No deadline set");
  }
  try {
    return new Date(deadlineMs).toLocaleString(locale === "en-US" ? "en-US" : "zh-CN", { hour12: false });
  } catch {
    return String(deadlineMs);
  }
}

export function defaultStartCriteria(locale?: LocaleId): string {
  return pickLocale(
    locale,
    "测试全部通过\n无未处理 TODO\n文件 Diff 已复核",
    "All tests pass\nNo unresolved TODOs\nFile diff reviewed",
  );
}

export function usdToMicros(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.round(parsed * 1_000_000);
}

export function newGovernanceActionKey(prefix: string): string {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
  return `${prefix}:${Date.now().toString(36)}:${random}`;
}

export function defaultControlReason(
  action: "pause" | "resume" | "stop" | "takeover",
  locale?: LocaleId,
): string {
  switch (action) {
    case "pause":
      return pickLocale(locale, "用户从治理面板暂停", "User paused from the governance panel");
    case "resume":
      return pickLocale(locale, "用户确认后恢复", "User resumed after confirmation");
    case "stop":
      return pickLocale(locale, "用户急停", "User emergency stop");
    default:
      return pickLocale(locale, "用户接管", "User takeover");
  }
}

export function defaultResolutionReason(
  outcome: Governance.Resolution["outcome"],
  locale?: LocaleId,
): string {
  if (outcome === "approve") return pickLocale(locale, "用户批准", "User approved");
  if (outcome === "reject") return pickLocale(locale, "用户拒绝", "User rejected");
  return pickLocale(locale, "用户回答", "User answered");
}

export function buildRequestInput(
  kind: ClientRequestKind,
  draft: { reason: string; amountUsd: string; question: string; prefabs: string },
): Governance.RequestInput | null {
  const reason = draft.reason.trim();
  if (!reason) return null;
  if (kind === "budget") {
    const additionalMicros = usdToMicros(draft.amountUsd);
    if (additionalMicros <= 0) return null;
    return { kind: "budget", reason, additionalMicros };
  }
  if (kind === "support") {
    const question = draft.question.trim();
    if (!question) return null;
    return { kind: "support", reason, question };
  }
  const requestedPrefabIds = draft.prefabs
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (requestedPrefabIds.length === 0) return null;
  return { kind: "permission", reason, requestedPrefabIds };
}

/** Optional read-only delegation audit metadata attached to an order view (U13#delegation-model). */
export interface OrderDelegationAuditDisplay {
  ownerNodeUid?: string;
  effectiveProvider?: string | null;
  effectiveModel?: string | null;
  modelSource?: string | null;
  modelIsExpectedOnly?: boolean;
  originalBriefText?: string | null;
  materialVersions?: ReadonlyArray<{ ref: string; version: string; purpose?: string }>;
  reviewOutcome?: string | null;
  reworkReason?: string | null;
}
