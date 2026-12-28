/**
 * F-05 · Governance pre-arranged plan dispatch guard (pure domain module).
 *
 * Invariants:
 * 1. Plain plan text or graph edges alone NEVER constitute authorization.
 * 2. Only arrangements explicitly confirmed by the responsible authority whose
 *    `planRevision`, `attemptId`, `permissionDigest`, and optional `goalDigest`
 *    remain valid can unlock once all `needsStepIds` are in `completedStepIds`.
 * 3. Order cancellation / superseding, rework attempt bump, goal change, or
 *    permission drift immediately invalidates affected stale arrangements.
 * 4. Future reports can NEVER be pre-signed by a pre-arranged dispatch.
 */

export type PrearrangedBlockReason =
  | "order_cancelled_or_superseded"
  | "missing_approval"
  | "attempt_mismatch"
  | "permission_drift"
  | "goal_changed"
  | "plan_revision_stale"
  | "pre_sign_forbidden"
  | "already_dispatched";

export interface PrearrangedDispatch {
  id: string;
  stepId: string;
  targetRef: string;
  needsStepIds: readonly string[];
  /** Responsible authority identifier confirming this cross-step dispatch. */
  approvedBy?: string;
  /** Explicit confirmation timestamp/marker (ISO string or epoch ms). */
  approvedAt?: string | number;
  /** Effective revision of the plan item at approval time. */
  planRevision: number;
  /** Optional current effective revision of this specific plan item. */
  currentPlanRevision?: number;
  /** Attempt id bound when the arrangement was approved. */
  attemptId: number | string;
  /** Digest of the authorized permission policy when approved. */
  permissionDigest: string;
  /** Optional digest of the order/step goal when approved. */
  goalDigest?: string;
  /** Optional dispatch parameters passed when unlocked. */
  params?: Readonly<Record<string, unknown>>;
  /** Whether this arrangement has already been dispatched. */
  alreadyDispatched?: boolean;
  /** Explicitly rejected if true: pre-arranged plans may never pre-sign future reports. */
  preSignReport?: boolean;
}

export interface EvaluatePrearrangedInput {
  orderRevision: number;
  activeAttemptId: number | string;
  approvedArrangements: readonly PrearrangedDispatch[];
  completedStepIds: readonly string[];
  cancelledOrSuperseded?: boolean;
  permissionDigest: string;
  currentGoalDigest?: string;
  /**
   * Non-authoritative informational context (plain plan notes or graph edges).
   * Intentionally never promoted into executable dispatches.
   */
  plainPlanTexts?: readonly string[];
  graphEdges?: readonly { from: string; to: string }[];
}

export interface EvaluatedPrearrangedDispatch {
  id: string;
  stepId: string;
  targetRef: string;
  needsStepIds: readonly string[];
  missingStepIds: readonly string[];
  approvedBy: string;
  planRevision: number;
  attemptId: number | string;
  permissionDigest: string;
  params?: Readonly<Record<string, unknown>>;
  /** Always false: pre-arranged dispatch never pre-signs future reports. */
  preSignReport: false;
}

export interface BlockedPrearrangedDispatch {
  id: string;
  stepId: string;
  targetRef: string;
  reason: PrearrangedBlockReason;
  invalidated: boolean;
}

export interface PrearrangedEvaluationResult {
  unlocked: EvaluatedPrearrangedDispatch[];
  waiting: EvaluatedPrearrangedDispatch[];
  blocked: BlockedPrearrangedDispatch[];
  invalidatedIds: string[];
  /** Number of plain-text/edge items ignored because they are not explicit approvals. */
  ignoredNonAuthorizationsCount: number;
  /** Hard invariant: pre-arranged plans never pre-sign future reports. */
  canPreSignReports: false;
}

function hasExplicitApproval(item: PrearrangedDispatch): item is PrearrangedDispatch & { approvedBy: string } {
  const by = typeof item.approvedBy === "string" ? item.approvedBy.trim() : "";
  if (!by) return false;
  if (item.approvedAt === undefined) return false;
  if (typeof item.approvedAt === "number") return Number.isFinite(item.approvedAt) && item.approvedAt > 0;
  return typeof item.approvedAt === "string" && item.approvedAt.trim().length > 0;
}

function isValidRevision(rev: unknown): rev is number {
  return typeof rev === "number" && Number.isSafeInteger(rev) && rev >= 1;
}

/**
 * Pure F-05 evaluator deciding which pre-arranged dispatches are safe to unlock,
 * which must continue waiting on prerequisites, and which are blocked or invalidated.
 */
export function evaluatePrearrangedDispatches(
  input: EvaluatePrearrangedInput,
): PrearrangedEvaluationResult {
  const completed = new Set(input.completedStepIds);
  const currentPermission = input.permissionDigest.trim();
  const currentGoal = input.currentGoalDigest?.trim();
  const cancelled = input.cancelledOrSuperseded === true;
  const ignoredNonAuthorizationsCount =
    (input.plainPlanTexts?.length ?? 0) + (input.graphEdges?.length ?? 0);

  const unlocked: EvaluatedPrearrangedDispatch[] = [];
  const waiting: EvaluatedPrearrangedDispatch[] = [];
  const blocked: BlockedPrearrangedDispatch[] = [];
  const invalidatedIds: string[] = [];

  for (const item of input.approvedArrangements) {
    const pushBlocked = (reason: PrearrangedBlockReason, invalidated: boolean): void => {
      blocked.push({
        id: item.id,
        stepId: item.stepId,
        targetRef: item.targetRef,
        reason,
        invalidated,
      });
      if (invalidated) invalidatedIds.push(item.id);
    };

    if (cancelled) {
      pushBlocked("order_cancelled_or_superseded", true);
      continue;
    }

    if (item.preSignReport === true) {
      pushBlocked("pre_sign_forbidden", true);
      continue;
    }

    if (!hasExplicitApproval(item)) {
      pushBlocked("missing_approval", false);
      continue;
    }

    if (!isValidRevision(item.planRevision) || item.planRevision > input.orderRevision) {
      pushBlocked("plan_revision_stale", true);
      continue;
    }

    if (item.currentPlanRevision !== undefined && item.currentPlanRevision !== item.planRevision) {
      pushBlocked("plan_revision_stale", true);
      continue;
    }

    if (item.attemptId !== input.activeAttemptId) {
      pushBlocked("attempt_mismatch", true);
      continue;
    }

    if (!currentPermission || item.permissionDigest.trim() !== currentPermission) {
      pushBlocked("permission_drift", true);
      continue;
    }

    if (
      (currentGoal !== undefined && item.goalDigest !== undefined && item.goalDigest.trim() !== currentGoal) ||
      (currentGoal !== undefined && item.goalDigest === undefined)
    ) {
      pushBlocked("goal_changed", true);
      continue;
    }

    if (item.alreadyDispatched === true) {
      pushBlocked("already_dispatched", false);
      continue;
    }

    const missingStepIds = item.needsStepIds.filter((stepId) => !completed.has(stepId));
    const entry: EvaluatedPrearrangedDispatch = {
      id: item.id,
      stepId: item.stepId,
      targetRef: item.targetRef,
      needsStepIds: [...item.needsStepIds],
      missingStepIds,
      approvedBy: item.approvedBy.trim(),
      planRevision: item.planRevision,
      attemptId: item.attemptId,
      permissionDigest: item.permissionDigest.trim(),
      ...(item.params ? { params: { ...item.params } } : {}),
      preSignReport: false,
    };

    if (missingStepIds.length === 0) {
      unlocked.push(entry);
    } else {
      waiting.push(entry);
    }
  }

  return {
    unlocked,
    waiting,
    blocked,
    invalidatedIds,
    ignoredNonAuthorizationsCount,
    canPreSignReports: false,
  };
}
