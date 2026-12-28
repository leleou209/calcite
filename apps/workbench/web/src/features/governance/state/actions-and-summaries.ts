/**
 * G19 · 治理按钮可用性、锁定、二次确认及预演/预算摘要。
 */
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import {
  governanceActionLabel,
  isTerminalOrderStatus,
  type ClientRequestKind,
  type GovernanceActionId,
  type GovernanceActionView,
  type GovernanceBalance,
  type GovernanceDecision,
  type GovernanceRequestRecord,
  type GovernanceResolution,
  type GovernanceReviewTarget,
  type GovernanceView,
} from "./labels.ts";
import { checkReviewTarget } from "./filter-and-workspace.ts";

export interface GovernanceActionButton {
  id: GovernanceActionId;
  label: string;
  enabled: boolean;
  locked: boolean;
  reason?: string;
  danger?: boolean;
  requiresConfirm?: boolean;
}

export interface GovernanceRequestDraft {
  kind?: ClientRequestKind;
  reason?: string;
  additionalMicros?: number;
  question?: string;
  requestedPrefabIds?: string[];
}

export interface GovernancePolicyDraftInput {
  expectedRevision: number;
  allowedPrefabIds: string[];
  allowCreation: boolean;
  allowDelegation: boolean;
  humanFinalReview: boolean;
}

export interface GovernanceActionInput {
  view: GovernanceView | null;
  orderId?: string | null;
  reviewTarget?: GovernanceReviewTarget | null;
  decision?: GovernanceDecision | null;
  selectedRequestId?: string | null;
  resolution?: Pick<GovernanceResolution, "digest" | "expectedRequestRevision" | "outcome"> | null;
  requestDraft?: GovernanceRequestDraft | null;
  policyDraft?: GovernancePolicyDraftInput | null;
  budgetAvailable?: boolean;
  inFlight?: readonly GovernanceActionId[];
  takenOver?: boolean;
  lastActionState?: GovernanceActionView["state"] | null;
  locale?: LocaleId;
}

export function computeGovernanceActions(input: GovernanceActionInput): GovernanceActionButton[] {
  const view = input.view;
  const L = (zh: string, en: string): string => pickLocale(input.locale, zh, en);
  const order = view && input.orderId ? view.orders.find((item) => item.id === input.orderId) : undefined;
  const policy = order && view ? view.policies[order.id] : undefined;
  const inFlight = new Set(input.inFlight ?? []);
  const controlBusy = ["pause", "resume", "stop", "takeover"].some((id) => inFlight.has(id as GovernanceActionId));
  const reviewBusy = ["review.accept", "review.supplement", "review.rework"].some((id) => inFlight.has(id as GovernanceActionId));
  const resolveBusy = ["resolve.approve", "resolve.reject", "resolve.answer"].some((id) => inFlight.has(id as GovernanceActionId));
  const terminal = order ? isTerminalOrderStatus(order.status) : false;
  const reviewCheck = checkReviewTarget(view, input.reviewTarget ?? null, input.locale);
  const request = input.selectedRequestId && view
    ? view.requests.find((item) => item.id === input.selectedRequestId)
    : undefined;
  const requestPending = request?.state === "pending";
  const resolutionMatches =
    Boolean(request) &&
    Boolean(input.resolution) &&
    input.resolution!.digest === request!.digest &&
    input.resolution!.expectedRequestRevision === request!.revision;
  const decision = input.decision ?? null;
  const rejectReady =
    decision !== null &&
    (decision.kind === "supplement" || decision.kind === "rework") &&
    decision.reason.trim().length > 0 &&
    decision.criterionIds.length > 0;
  const draft = input.requestDraft ?? null;
  const budgetReady =
    draft?.kind === "budget" &&
    Number.isInteger(draft.additionalMicros) &&
    (draft.additionalMicros ?? 0) > 0 &&
    Boolean(draft.reason?.trim());
  const supportReady =
    draft?.kind === "support" &&
    Boolean(draft.question?.trim()) &&
    Boolean(draft.reason?.trim());
  const permissionReady =
    draft?.kind === "permission" &&
    (draft.requestedPrefabIds?.length ?? 0) > 0 &&
    Boolean(draft.reason?.trim());

  const disabled = (id: GovernanceActionId, reason: string): GovernanceActionButton => ({
    id, label: governanceActionLabel(id, input.locale), enabled: false, locked: false, reason,
  });
  const locked = (id: GovernanceActionId, reason: string): GovernanceActionButton => ({
    id, label: governanceActionLabel(id, input.locale), enabled: false, locked: true, reason,
  });
  const enabled = (id: GovernanceActionId, extra: Partial<GovernanceActionButton> = {}): GovernanceActionButton => ({
    id, label: governanceActionLabel(id, input.locale), enabled: true, locked: false, ...extra,
  });

  const buttons: GovernanceActionButton[] = [];
  const pushControl = (id: "pause" | "resume" | "stop" | "takeover", baseReason: string, extra: Partial<GovernanceActionButton> = {}): void => {
    if (!order) { buttons.push(disabled(id, L("请先选择一个任务。", "Select a task first."))); return; }
    if (terminal) { buttons.push({ ...disabled(id, L("任务已结束，不能再控制。", "This task has ended and can no longer be controlled.")), ...extra }); return; }
    if (controlBusy) { buttons.push(locked(id, L("另一项控制指令正在提交，请等待回执。", "Another control command is being submitted. Wait for the receipt."))); return; }
    if (inFlight.has(id)) { buttons.push(locked(id, L("正在提交，请勿重复点击。", "Submitting. Do not click again."))); return; }
    if (baseReason) { buttons.push(disabled(id, baseReason)); return; }
    buttons.push(enabled(id, extra));
  };
  pushControl("pause", order?.hold === "paused" ? L("任务已经暂停。", "The task is already paused.") : "", {});
  const deadlineBlocked = order != null && (
    order.blockedByDeadlineMs !== undefined ||
    (order.deadlineMs !== undefined && order.deadlineMs <= Date.now())
  );
  pushControl(
    "resume",
    deadlineBlocked
      ? L("任务已到硬截止时间，请先调整或解除截止时间并勾选续办。", "The task reached its hard deadline; extend or clear the deadline with resume enabled.")
      : order && order.hold !== "paused"
        ? L("任务当前未暂停。", "The task is not paused.")
        : "",
    {},
  );
  pushControl("stop", "", { danger: true, requiresConfirm: true });
  pushControl("takeover", input.takenOver ? L("你已经接管该任务。", "You have already taken over this task.") : "", { requiresConfirm: true });

  const pushReview = (id: "review.accept" | "review.supplement" | "review.rework"): void => {
    if (!order) { buttons.push(disabled(id, L("请先选择一个任务。", "Select a task first."))); return; }
    if (reviewBusy) { buttons.push(locked(id, L("验收决定正在提交，请等待回执。", "A review decision is being submitted. Wait for the receipt."))); return; }
    if (inFlight.has(id)) { buttons.push(locked(id, L("正在提交，请勿重复点击。", "Submitting. Do not click again."))); return; }
    if (order.status !== "awaiting_review") {
      buttons.push(disabled(
        id,
        order.status === "accepted"
          ? L("任务已验收，不能重复验收。", "The task is already accepted and cannot be reviewed again.")
          : isTerminalOrderStatus(order.status)
            ? L("任务已结束，不能验收。", "The task has ended and cannot be reviewed.")
            : L("任务当前不在待验收状态。", "The task is not awaiting review."),
      ));
      return;
    }
    if (!input.reviewTarget) {
      buttons.push(disabled(id, L(
        "任务还没有当前待验收报告，请等待报告提交或刷新。",
        "This task has no current report awaiting review yet. Wait for the report or refresh.",
      )));
      return;
    }
    if (reviewCheck.status !== "valid") { buttons.push(disabled(id, reviewCheck.message)); return; }
    if (!policy?.humanFinalReview && !input.takenOver) {
      buttons.push(disabled(id, L("当前策略未授权人工终审；请先接管任务或调整策略。", "The current policy does not allow human final review; take over the task or update the policy first.")));
      return;
    }
    if (id === "review.accept") { buttons.push(enabled(id, { danger: false })); return; }
    if (!rejectReady) {
      buttons.push(disabled(id, L("请选择至少一条验收标准并填写退回原因。", "Select at least one acceptance criterion and provide a reason.")));
      return;
    }
    buttons.push(enabled(id));
  };
  pushReview("review.accept");
  pushReview("review.supplement");
  pushReview("review.rework");

  const pushRequest = (id: "request.budget" | "request.support" | "request.permission", ready: boolean, reason: string): void => {
    if (!order) { buttons.push(disabled(id, L("请先选择一个任务。", "Select a task first."))); return; }
    if (terminal) { buttons.push(disabled(id, L("任务已结束，不能再发起申请。", "This task has ended; no new requests can be submitted."))); return; }
    if (inFlight.has(id)) { buttons.push(locked(id, L("正在提交申请，请勿重复点击。", "Submitting the request. Do not click again."))); return; }
    if (!ready) { buttons.push(disabled(id, reason)); return; }
    buttons.push(enabled(id));
  };
  if (input.budgetAvailable !== false) {
    pushRequest("request.budget", budgetReady, L("填写大于 0 的追加额度与申请原因。", "Enter an additional amount greater than 0 and a reason."));
  }
  pushRequest("request.support", supportReady, L("填写求助问题与原因。", "Enter the question and reason."));
  pushRequest("request.permission", permissionReady, L("至少填写一个能力 ID 与原因。", "Enter at least one capability ID and a reason."));

  const pushResolve = (id: "resolve.approve" | "resolve.reject" | "resolve.answer"): void => {
    if (!order) { buttons.push(disabled(id, L("请先选择一个任务。", "Select a task first."))); return; }
    if (!request) { buttons.push(disabled(id, L("请先选择一份申请。", "Select a request first."))); return; }
    if (resolveBusy) { buttons.push(locked(id, L("决定正在提交，请等待回执。", "The decision is being submitted. Wait for the receipt."))); return; }
    if (inFlight.has(id)) { buttons.push(locked(id, L("正在提交，请勿重复点击。", "Submitting. Do not click again."))); return; }
    if (!requestPending) { buttons.push(disabled(id, L("该申请已经处理，不能重复决定。", "This request has already been handled and cannot be decided again."))); return; }
    if (!resolutionMatches) { buttons.push(disabled(id, L("申请摘要或修订已变化，请重新核对后再决定。", "The request digest or revision changed. Re-check it before deciding."))); return; }
    const isSupport = request.input.kind === "support";
    if (id === "resolve.answer" && !isSupport) { buttons.push(disabled(id, L("只有求助申请可以回答。", "Only support requests can be answered."))); return; }
    if (id === "resolve.approve" && isSupport) { buttons.push(disabled(id, L("求助申请只能回答或拒绝。", "Support requests can only be answered or rejected."))); return; }
    if (id === "resolve.reject" && !input.resolution?.outcome) { buttons.push(disabled(id, L("请填写拒绝原因。", "Provide a reason for rejection."))); return; }
    buttons.push(enabled(id, id === "resolve.reject" ? { danger: true } : {}));
  };
  pushResolve("resolve.approve");
  pushResolve("resolve.reject");
  pushResolve("resolve.answer");

  if (!order) {
    buttons.push(disabled("policy.save", L("请先选择一个任务。", "Select a task first.")));
  } else if (!input.policyDraft) {
    buttons.push(disabled("policy.save", L("策略尚未修改。", "The policy has not been modified.")));
  } else if (!policy) {
    buttons.push(disabled("policy.save", L("当前任务还没有策略，请刷新后再试。", "This task has no policy yet. Refresh and try again.")));
  } else if (input.policyDraft.expectedRevision !== policy.revision) {
    buttons.push(disabled("policy.save", L("策略版本已更新，请重新加载后再保存。", "The policy version changed. Reload before saving.")));
  } else if (inFlight.has("policy.save")) {
    buttons.push(locked("policy.save", L("正在保存策略，请勿重复点击。", "Saving the policy. Do not click again.")));
  } else {
    buttons.push(enabled("policy.save"));
  }

  if (input.lastActionState === "unknown") {
    buttons.push(enabled("action.recheck"));
  } else {
    buttons.push(disabled("action.recheck", L("仅在上一次动作结果未知时可核对。", "Re-check is only available when the previous action result is unknown.")));
  }
  return buttons;
}

export function formatMicros(micros: number): string {
  if (!Number.isFinite(micros)) return "$0.00";
  const sign = micros < 0 ? "-" : "";
  const totalCents = Math.round(Math.abs(Math.round(micros)) / 10_000);
  const dollars = Math.floor(totalCents / 100);
  const cents = totalCents % 100;
  return `${sign}$${dollars.toLocaleString("en-US")}.${String(cents).padStart(2, "0")}`;
}

export interface GovernancePreviewSummary {
  previewRef: string;
  exists: boolean;
  digest: string;
  changes: string[];
  changeCount: number;
  estimatedMicros: number;
  estimatedUsd: string;
  recovery: string;
  stale: boolean;
  staleReason?: string;
}

export function summarizeGovernancePreview(
  view: GovernanceView | null,
  previewRef: string | null | undefined,
  expectedDigest?: string,
  locale?: LocaleId,
): GovernancePreviewSummary | null {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  if (!view || !previewRef) return null;
  const preview = view.previews[previewRef];
  if (!preview) {
    return {
      previewRef, exists: false, digest: "", changes: [], changeCount: 0,
      estimatedMicros: 0, estimatedUsd: formatMicros(0),
      recovery: L("预演已不在当前域快照中，请让助手重新预演。", "The preview is no longer in the current domain snapshot. Ask the assistant to run it again."),
      stale: true,
      staleReason: L("预演已过期或不属于当前域", "Preview expired or belongs to another domain"),
    };
  }
  const digestMismatch = Boolean(expectedDigest && expectedDigest !== preview.digest);
  return {
    previewRef, exists: true, digest: preview.digest, changes: [...preview.changes],
    changeCount: preview.changes.length, estimatedMicros: preview.estimatedMicros,
    estimatedUsd: formatMicros(preview.estimatedMicros), recovery: preview.recovery, stale: digestMismatch,
    ...(digestMismatch
      ? { staleReason: L("预演摘要与申请时的摘要不一致，原授权已失效", "The preview digest differs from the one submitted with the request; the original authorization is void") }
      : {}),
  };
}

export function summarizeRequestPreview(
  view: GovernanceView | null,
  request: GovernanceRequestRecord | null | undefined,
  locale?: LocaleId,
): GovernancePreviewSummary | null {
  if (!view || !request || request.input.kind !== "graph") return null;
  return summarizeGovernancePreview(view, request.input.previewRef, request.input.expected.hash, locale);
}

export interface GovernanceBudgetSummary {
  authorizedMicros: number;
  spentMicros: number;
  reservedMicros: number;
  availableMicros: number;
  authorizedUsd: string;
  spentUsd: string;
  reservedUsd: string;
  availableUsd: string;
  exhausted: boolean;
  utilization: number;
}

export function summarizeBalance(balance: GovernanceBalance | null | undefined): GovernanceBudgetSummary | null {
  if (!balance) return null;
  const used = Math.max(0, balance.spent) + Math.max(0, balance.reserved);
  const utilization = balance.authorized > 0 ? Math.min(1, used / balance.authorized) : 0;
  return {
    authorizedMicros: balance.authorized,
    spentMicros: balance.spent,
    reservedMicros: balance.reserved,
    availableMicros: balance.available,
    authorizedUsd: formatMicros(balance.authorized),
    spentUsd: formatMicros(balance.spent),
    reservedUsd: formatMicros(balance.reserved),
    availableUsd: formatMicros(balance.available),
    exhausted: balance.available <= 0 || used >= balance.authorized,
    utilization,
  };
}
