import { useEffect, useMemo, useRef, useState } from "react";
import type { Governance } from "@calcite/contract";
import {
  computeGovernanceActions,
  type ClientRequestKind,
  type GovernanceActionButton,
  type GovernanceActionId,
  type GovernanceRequestDraft,
  type GovernanceReviewTarget,
} from "../../../lib/governance-view.ts";
import type { LocaleId } from "../../../lib/i18n.ts";
import { defaultStartCriteria, usdToMicros } from "./GovernancePanelHelpers.ts";

export interface UseGovernancePanelDraftsInput {
  locale: LocaleId;
  activeThreadId: string | null;
  view: Governance.View | null;
  selectedOrder: Governance.Order | null;
  selectedOrderId: string | null;
  selectedPolicy: Governance.Policy | undefined;
  selectedRequest: Governance.RequestRecord | null;
  budgetProtocolAvailable: boolean;
  availableRequestKinds: readonly ClientRequestKind[];
  reviewTarget: GovernanceReviewTarget | null;
  inFlight: readonly GovernanceActionId[];
  takenOverOrderIds: ReadonlySet<string>;
  lastActionState: Governance.ActionView["state"] | null;
}

export function useGovernancePanelDrafts(input: UseGovernancePanelDraftsInput) {
  const {
    locale,
    activeThreadId,
    view,
    selectedOrder,
    selectedOrderId,
    selectedPolicy,
    selectedRequest,
    budgetProtocolAvailable,
    availableRequestKinds,
    reviewTarget,
    inFlight,
    takenOverOrderIds,
    lastActionState,
  } = input;

  const [controlReason, setControlReason] = useState("");
  const [reviewKind, setReviewKind] = useState<"accept" | "supplement" | "rework">("accept");
  const [reviewReason, setReviewReason] = useState("");
  const [reviewCriteria, setReviewCriteria] = useState<Set<string>>(() => new Set());
  const [requestKind, setRequestKind] = useState<ClientRequestKind>("budget");
  const [requestReason, setRequestReason] = useState("");
  const [requestAmountUsd, setRequestAmountUsd] = useState("0.60");
  const [requestQuestion, setRequestQuestion] = useState("");
  const [requestPrefabs, setRequestPrefabs] = useState("builtin:script-test");
  const [resolutionOutcome, setResolutionOutcome] = useState<Governance.Resolution["outcome"] | null>(null);
  const [resolutionReason, setResolutionReason] = useState("");
  const [policyDraft, setPolicyDraft] = useState<{
    expectedRevision: number;
    allowedPrefabIds: string[];
    allowCreation: boolean;
    allowDelegation: boolean;
    humanFinalReview: boolean;
  } | null>(null);
  const [policyPrefabsText, setPolicyPrefabsText] = useState("");
  const [policyDirty, setPolicyDirty] = useState(false);

  const [startObjective, setStartObjective] = useState("");
  const [startCriteriaText, setStartCriteriaText] = useState(() => defaultStartCriteria(locale));
  const [startThreadId, setStartThreadId] = useState(activeThreadId ?? "");
  const [startDeadlineMinutes, setStartDeadlineMinutes] = useState("");
  const [startMode, setStartMode] = useState<"proposal" | "bounded">("bounded");
  const [startAllowedPrefabs, setStartAllowedPrefabs] = useState(
    "builtin:commander, builtin:engineer, builtin:inspector, builtin:reader",
  );
  const [startAllowCreation, setStartAllowCreation] = useState(true);
  const [startAllowDelegation, setStartAllowDelegation] = useState(true);
  const [startHumanFinalReview, setStartHumanFinalReview] = useState(true);
  const [startBusy, setStartBusy] = useState(false);
  const previousLocaleRef = useRef(locale);

  useEffect(() => {
    const previous = previousLocaleRef.current;
    if (previous === locale) return;
    previousLocaleRef.current = locale;
    setStartCriteriaText((current) =>
      current === defaultStartCriteria(previous) ? defaultStartCriteria(locale) : current,
    );
  }, [locale]);

  useEffect(() => {
    setStartThreadId(activeThreadId ?? "");
  }, [activeThreadId]);

  useEffect(() => {
    setControlReason("");
    setReviewKind("accept");
    setReviewReason("");
    setReviewCriteria(new Set());
    setRequestReason("");
    setRequestQuestion("");
    setResolutionReason("");
  }, [selectedOrderId]);

  useEffect(() => {
    if (!budgetProtocolAvailable && requestKind === "budget") setRequestKind("support");
  }, [budgetProtocolAvailable, requestKind]);

  useEffect(() => {
    if (!selectedRequest) {
      setResolutionOutcome(null);
      return;
    }
    setResolutionOutcome(selectedRequest.input.kind === "support" ? "answer" : "approve");
    setResolutionReason("");
  }, [selectedRequest?.id]);

  useEffect(() => {
    if (!selectedPolicy) {
      setPolicyDraft(null);
      setPolicyPrefabsText("");
      setPolicyDirty(false);
      return;
    }
    setPolicyDraft({
      expectedRevision: selectedPolicy.revision,
      allowedPrefabIds: [...selectedPolicy.allowedPrefabIds],
      allowCreation: selectedPolicy.allowCreation,
      allowDelegation: selectedPolicy.allowDelegation,
      humanFinalReview: selectedPolicy.humanFinalReview,
    });
    setPolicyPrefabsText(selectedPolicy.allowedPrefabIds.join(", "));
    setPolicyDirty(false);
  }, [selectedPolicy?.revision, selectedOrderId]);

  const activeRequestKind: ClientRequestKind = availableRequestKinds.includes(requestKind)
    ? requestKind
    : availableRequestKinds[0] ?? "support";

  const requestDraft: GovernanceRequestDraft | null = selectedOrder
    ? {
        kind: activeRequestKind,
        reason: requestReason,
        ...(activeRequestKind === "budget" ? { additionalMicros: usdToMicros(requestAmountUsd) } : {}),
        ...(activeRequestKind === "support" ? { question: requestQuestion } : {}),
        ...(activeRequestKind === "permission"
          ? { requestedPrefabIds: requestPrefabs.split(",").map((i) => i.trim()).filter(Boolean) }
          : {}),
      }
    : null;

  const reviewDecision: Governance.Decision | null = reviewKind === "accept"
    ? { kind: "accept" }
    : { kind: reviewKind, reason: reviewReason, criterionIds: [...reviewCriteria] };

  const resolutionDraft = selectedRequest && resolutionOutcome
    ? { digest: selectedRequest.digest, expectedRequestRevision: selectedRequest.revision, outcome: resolutionOutcome }
    : null;

  const actions = useMemo(
    () =>
      computeGovernanceActions({
        view,
        orderId: selectedOrderId,
        reviewTarget,
        decision: reviewDecision,
        selectedRequestId: selectedRequest?.id ?? null,
        resolution: resolutionDraft,
        requestDraft,
        policyDraft,
        budgetAvailable: budgetProtocolAvailable,
        inFlight,
        takenOver: Boolean(selectedOrderId && takenOverOrderIds.has(selectedOrderId)),
        lastActionState,
        locale,
      }),
    [
      view,
      selectedOrderId,
      reviewTarget,
      reviewDecision,
      selectedRequest?.id,
      resolutionDraft,
      requestDraft,
      policyDraft,
      budgetProtocolAvailable,
      inFlight,
      takenOverOrderIds,
      lastActionState,
      locale,
    ],
  );

  const actionById = useMemo(() => {
    const map = new Map<GovernanceActionId, GovernanceActionButton>();
    for (const action of actions) map.set(action.id, action);
    return map;
  }, [actions]);

  return {
    controlReason, setControlReason,
    reviewKind, setReviewKind,
    reviewReason, setReviewReason,
    reviewCriteria, setReviewCriteria,
    requestKind, setRequestKind,
    activeRequestKind,
    requestReason, setRequestReason,
    requestAmountUsd, setRequestAmountUsd,
    requestQuestion, setRequestQuestion,
    requestPrefabs, setRequestPrefabs,
    resolutionOutcome, setResolutionOutcome,
    resolutionReason, setResolutionReason,
    policyDraft, setPolicyDraft,
    policyPrefabsText, setPolicyPrefabsText,
    policyDirty, setPolicyDirty,
    startObjective, setStartObjective,
    startCriteriaText, setStartCriteriaText,
    startThreadId, setStartThreadId,
    startDeadlineMinutes, setStartDeadlineMinutes,
    startMode, setStartMode,
    startAllowedPrefabs, setStartAllowedPrefabs,
    startAllowCreation, setStartAllowCreation,
    startAllowDelegation, setStartAllowDelegation,
    startHumanFinalReview, setStartHumanFinalReview,
    startBusy, setStartBusy,
    actionById,
  };
}
