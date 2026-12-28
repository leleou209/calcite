/**
 * G20 · 监督治理面板（域 → 任务 → 详情 三层工作空间）。
 * 子视图与草稿状态已拆至 `../features/governance/panel/`，本文件保留薄壳编排、到期提交锁与全部出口。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Governance } from "@calcite/contract";
import type { DaemonTransport } from "../api/transport.ts";
import { governanceApiFromTransport } from "../api/daemon-client.ts";
import { GovernanceDiscussions } from "./GovernanceDiscussions.tsx";
import {
  acceptGovernanceView,
  beginGovernanceRequest,
  buildGovernanceStartRequest,
  buildReviewTarget,
  checkReviewTarget,
  classifyGovernanceError,
  createGovernanceFilter,
  createGovernanceViewState,
  derivePendingGovernanceReviews,
  deriveUserPendingEscalations,
  failGovernanceRequest,
  findIndependentLegacyDescendants,
  governanceBalances,
  governanceClientRequestKinds,
  governanceDomainKey,
  governanceSignReceipt,
  hasGovernanceBudgetLedger,
  isLegacyChildrenConfirmError,
  locateGovernanceItem,
  orderHoldLabel,
  orderStatusLabel,
  parseOptionalDeadlineMinutes,
  projectGovernanceWorkspace,
  resolveDeadlineSubmitKey,
  summarizeBalance,
  summarizeRequestPreview,
  type ClientRequestKind,
  type GovernanceActionId,
  type GovernanceFilterState,
  type GovernanceViewState,
  type PendingDeadlineOp,
} from "../lib/governance-view.ts";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import {
  buildRequestInput,
  CommanderDetailTab,
  CONTROL_ACTION_IDS,
  deadlineSourceLabel,
  defaultControlReason,
  defaultResolutionReason,
  formatDeadline,
  GovernancePanelBanners,
  GovernancePanelHeader,
  newGovernanceActionKey,
  OrdersOverviewTab,
  OrderStartForm,
  PolicyTab,
  RequestsTab,
  REVIEW_ACTION_IDS,
  ReviewTab,
  useGovernancePanelDrafts,
  type DetailTab,
  type OrderDelegationAuditDisplay,
} from "../features/governance/panel/index.ts";
import "./governance.css";
import "../styles/05-features/mission-room.css";

function normalizeDelegationAuditEntry(entry: unknown): OrderDelegationAuditDisplay | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const rec = entry as Record<string, unknown>;
  const provenance =
    rec.modelProvenance && typeof rec.modelProvenance === "object" && !Array.isArray(rec.modelProvenance)
      ? (rec.modelProvenance as Record<string, unknown>)
      : null;
  const ownerNodeUid = typeof rec.ownerNodeUid === "string" ? rec.ownerNodeUid : undefined;
  const effectiveProvider = typeof rec.effectiveProvider === "string"
    ? rec.effectiveProvider
    : typeof provenance?.effectiveProvider === "string"
      ? provenance.effectiveProvider
      : null;
  const effectiveModel = typeof rec.effectiveModel === "string"
    ? rec.effectiveModel
    : typeof provenance?.effectiveModel === "string"
      ? provenance.effectiveModel
      : null;
  const modelSource = typeof rec.modelSource === "string"
    ? rec.modelSource
    : typeof provenance?.modelSource === "string"
      ? provenance.modelSource
      : null;
  const modelIsExpectedOnly = typeof rec.modelIsExpectedOnly === "boolean"
    ? rec.modelIsExpectedOnly
    : typeof provenance?.isExpectedOnly === "boolean"
      ? provenance.isExpectedOnly
      : undefined;
  const originalBriefText = typeof rec.originalBriefText === "string"
    ? rec.originalBriefText
    : typeof rec.guidanceText === "string"
      ? rec.guidanceText
      : null;
  const materialVersions = Array.isArray(rec.materialVersions)
    ? (rec.materialVersions as OrderDelegationAuditDisplay["materialVersions"])
    : undefined;
  const reviewOutcome = typeof rec.reviewOutcome === "string" ? rec.reviewOutcome : null;
  const reworkReason = typeof rec.reworkReason === "string" ? rec.reworkReason : null;
  return {
    ...(ownerNodeUid ? { ownerNodeUid } : {}),
    effectiveProvider,
    effectiveModel,
    modelSource,
    ...(modelIsExpectedOnly !== undefined ? { modelIsExpectedOnly } : {}),
    originalBriefText,
    ...(materialVersions ? { materialVersions } : {}),
    reviewOutcome,
    reworkReason,
  };
}

export interface GovernancePanelProps {
  transport: DaemonTransport;
  domain: Governance.Domain | null;
  refreshSignal?: number;
  activeThreadId?: string | null;
  onOpenAssistant?: () => void;
  onOpenMissionRoom?: () => void;
  dockSwitcher?: ReactNode;
  onClose?: () => void;
  onLocateNode?: (nodeUid: string) => void;
  initialView?: Governance.View | null;
  delegationAuditByOrder?: Readonly<Record<string, OrderDelegationAuditDisplay>>;
  projectName?: string;
  activeGraphName?: string | null;
  activeBranchName?: string | null;
  workspaceGraphs?: ReadonlyArray<{ graphId: string; name: string }>;
  branches?: ReadonlyArray<{ id: string; name: string }>;
}

export function GovernancePanel({
  transport,
  domain,
  refreshSignal = 0,
  activeThreadId = null,
  onOpenAssistant,
  onOpenMissionRoom,
  dockSwitcher,
  onClose,
  onLocateNode,
  initialView = null,
  delegationAuditByOrder,
  projectName,
  activeGraphName,
  activeBranchName,
  workspaceGraphs,
  branches,
}: GovernancePanelProps) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const api = useMemo(() => governanceApiFromTransport(transport), [transport]);
  const [state, setState] = useState<GovernanceViewState>(() => {
    const initialDomain = domain ?? (initialView
      ? { rootGraphId: initialView.rootGraphId, branchId: initialView.branchId }
      : null);
    const base = createGovernanceViewState(initialDomain);
    if (!initialView) return base;
    return {
      ...base,
      view: initialView,
      phase: "ready",
      lastAcceptedSeq: initialView.seq,
      pageCount: 1,
      nextCursor: initialView.nextCursor,
    };
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  const domainKey = domain ? governanceDomainKey(domain) : "";
  const previousDomainKey = useRef("");
  const [filter, setFilter] = useState<GovernanceFilterState>(() => createGovernanceFilter());
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(initialView?.orders[0]?.id ?? null);
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>("overview");
  const [inFlight, setInFlight] = useState<GovernanceActionId[]>([]);
  const [notice, setNotice] = useState<{ kind: "info" | "success" | "warn" | "error"; text: string } | null>(null);
  const [lastActionState, setLastActionState] = useState<Governance.ActionView["state"] | null>(null);
  const lastActionKeyRef = useRef<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<"stop" | "takeover" | null>(null);
  const [takenOverOrderIds, setTakenOverOrderIds] = useState<Set<string>>(() => new Set());
  const [deadlineAdjustMinutes, setDeadlineAdjustMinutes] = useState("");
  const [deadlineResumeAfter, setDeadlineResumeAfter] = useState(true);
  const [deadlineBusy, setDeadlineBusy] = useState(false);
  const [legacyDeadlineConfirm, setLegacyDeadlineConfirm] = useState<{
    clear: boolean;
    detail: string;
    children: Governance.Order[];
  } | null>(null);
  const deadlineSubmitLockRef = useRef(false);
  const pendingDeadlineOpRef = useRef<PendingDeadlineOp | null>(null);

  const effectiveDomain = useMemo<Governance.Domain | null>(() => {
    if (domain) return domain;
    if (state.view) return { rootGraphId: state.view.rootGraphId, branchId: state.view.branchId };
    return null;
  }, [domain, state.view]);

  const load = useCallback(
    async (targetDomain: Governance.Domain, purpose: "first" | "next" | "refresh", cursor?: string): Promise<void> => {
      const started = beginGovernanceRequest(stateRef.current, { domain: targetDomain, purpose, ...(cursor ? { cursor } : {}) });
      stateRef.current = started.state;
      setState(started.state);
      try {
        const view = await api.view({ ...targetDomain, limit: 50, ...(cursor ? { cursor } : {}) });
        const result = acceptGovernanceView(stateRef.current, started.token, view);
        stateRef.current = result.state;
        setState(result.state);
        if (result.accepted && result.seqGap) {
          setNotice({ kind: "warn", text: L("治理事件序号跳跃，已请求全量核对。请刷新后再操作。", "Governance event sequence jumped; a full re-check was requested. Refresh before acting.") });
        }
      } catch (error) {
        const next = failGovernanceRequest(stateRef.current, started.token, error, locale);
        stateRef.current = next;
        setState(next);
        setNotice({ kind: "error", text: classifyGovernanceError(error, locale).title });
      }
    },
    [api, locale, L],
  );

  useEffect(() => {
    if (!domain) {
      const empty = createGovernanceViewState(null);
      stateRef.current = empty;
      setState(empty);
      setSelectedOrderId(null);
      setSelectedRequestId(null);
      return;
    }
    const changed = previousDomainKey.current !== domainKey;
    previousDomainKey.current = domainKey;
    if (changed) {
      const reset = createGovernanceViewState(domain);
      stateRef.current = reset;
      setState(reset);
      setSelectedOrderId(null);
      setSelectedRequestId(null);
      setFilter(createGovernanceFilter());
      setDetailTab("overview");
      setLastActionState(null);
      lastActionKeyRef.current = null;
      setTakenOverOrderIds(new Set());
    }
    void load(domain, changed ? "first" : "refresh");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [domainKey, refreshSignal, load]);

  const workspace = useMemo(
    () => (state.view ? projectGovernanceWorkspace(state.view, filter, locale) : null),
    [state.view, filter, locale],
  );
  const selectedCard = workspace?.orders.find((card) => card.order.id === selectedOrderId) ?? null;
  const selectedOrder = selectedCard?.order ?? null;
  const selectedPolicy = selectedOrder && state.view ? state.view.policies[selectedOrder.id] : undefined;
  const selectedBalance = selectedOrder && state.view
    ? governanceBalances(state.view).find((balance) => balance.orderId === selectedOrder.id)
    : undefined;
  const budgetProtocolAvailable = selectedOrder ? hasGovernanceBudgetLedger(state.view, selectedOrder.id) : false;
  const availableRequestKinds = governanceClientRequestKinds(budgetProtocolAvailable);
  const pendingReport = selectedOrder && state.view
    ? derivePendingGovernanceReviews(state.view).find((item) => item.orderId === selectedOrder.id)?.report
    : undefined;
  const activeReport = selectedOrder && state.view && selectedOrder.activeReportId
    ? state.view.pending.find((item) => item.orderId === selectedOrder.id && item.report.id === selectedOrder.activeReportId)?.report
    : undefined;
  const reviewTarget = buildReviewTarget(state.view, selectedOrderId);
  const reviewCheck = checkReviewTarget(state.view, reviewTarget, locale);
  const signReceipt = governanceSignReceipt(state.view, selectedOrder?.id);
  const selectedRequest = selectedOrder && state.view
    ? state.view.requests.find((request) => request.id === selectedRequestId && request.orderId === selectedOrder.id) ?? null
    : null;
  const previewSummary = summarizeRequestPreview(state.view, selectedRequest, locale);
  const userQuestions = deriveUserPendingEscalations(state.view);
  const waitingForUser = new Set(userQuestions.map((r) => r.id));
  const budgetSummary = summarizeBalance(selectedBalance);

  const drafts = useGovernancePanelDrafts({
    locale,
    activeThreadId,
    view: state.view,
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
  });

  useEffect(() => {
    if (!state.view) return;
    const stillExists = selectedOrderId ? state.view.orders.some((order) => order.id === selectedOrderId) : false;
    if (!stillExists) {
      setSelectedOrderId(state.view.orders[0]?.id ?? null);
      setSelectedRequestId(null);
    }
  }, [state.view, selectedOrderId]);

  useEffect(() => {
    setConfirmAction(null);
    setLegacyDeadlineConfirm(null);
    pendingDeadlineOpRef.current = null;
  }, [selectedOrderId]);

  useEffect(() => {
    if (selectedOrder && pendingDeadlineOpRef.current && selectedOrder.revision !== pendingDeadlineOpRef.current.expectedRevision) {
      pendingDeadlineOpRef.current = null;
    }
  }, [selectedOrder?.revision]);

  const refresh = useCallback((): void => {
    if (effectiveDomain) void load(effectiveDomain, "refresh");
  }, [effectiveDomain, load]);

  const runMutation = useCallback(
    async (ids: GovernanceActionId[], run: () => Promise<Governance.Receipt>): Promise<Governance.Receipt | null> => {
      setInFlight((previous) => [...new Set([...previous, ...ids])]);
      setNotice(null);
      try {
        const receipt = await run();
        setLastActionState(receipt.outcome === "blocked" ? "unknown" : "applied");
        setNotice({
          kind: receipt.outcome === "applied" ? "success" : "warn",
          text: receipt.outcome === "applied"
            ? L(`已生效（任务修订 ${receipt.revision}）`, `Applied (task revision ${receipt.revision})`)
            : L(`已提交，当前回执：${receipt.outcome}`, `Submitted; current receipt: ${receipt.outcome}`),
        });
        if (effectiveDomain) await load(effectiveDomain, "refresh");
        return receipt;
      } catch (error) {
        const failure = classifyGovernanceError(error, locale);
        setLastActionState(failure.keepIdempotencyKey ? "unknown" : null);
        const next: GovernanceViewState = { ...stateRef.current, phase: failure.kind === "unsupported" ? "unsupported" : "error", failure };
        stateRef.current = next;
        setState(next);
        setNotice({ kind: "error", text: L(`${failure.title}：${failure.detail}`, `${failure.title}: ${failure.detail}`) });
        return null;
      } finally {
        setInFlight((previous) => previous.filter((id) => !ids.includes(id)));
      }
    },
    [effectiveDomain, load, locale, L],
  );

  const isControlBusy = deadlineBusy || CONTROL_ACTION_IDS.some((id) => inFlight.includes(id));

  const runSetDeadline = (clear: boolean, confirmLegacy = false): void => {
    if (!effectiveDomain || !selectedOrder || deadlineSubmitLockRef.current || isControlBusy) return;
    if (selectedOrder.parent) {
      setNotice({ kind: "warn", text: L("只能在根任务上调整或解除截止时间。", "Deadlines can only be changed on the root task.") });
      return;
    }
    let nextDeadlineMs: number | null = null;
    if (!clear) {
      const parsed = parseOptionalDeadlineMinutes(deadlineAdjustMinutes, Date.now(), locale);
      if (!parsed.ok || parsed.deadlineMs === undefined) {
        setNotice({
          kind: "warn",
          text: parsed.ok ? L("请输入要延期的正整数分钟数，或点击“解除截止时间”。", "Enter positive whole minutes to extend, or click Clear Deadline.") : parsed.error,
        });
        return;
      }
      nextDeadlineMs = parsed.deadlineMs;
    }
    const legacyChildren = findIndependentLegacyDescendants(state.view?.orders ?? [], selectedOrder);
    if (legacyChildren.length > 0 && !confirmLegacy) {
      setLegacyDeadlineConfirm({
        clear,
        detail: L(
          `检测到 ${legacyChildren.length} 个子任务带有独立或来源不明的旧期限，不会静默覆写。请确认影响范围后再继续：`,
          `Found ${legacyChildren.length} subtask(s) with independent or legacy deadlines. Review the impact scope before confirming:`,
        ),
        children: legacyChildren,
      });
      return;
    }
    const signature = JSON.stringify([effectiveDomain.rootGraphId, effectiveDomain.branchId, selectedOrder.id, clear ? "clear" : "set", clear ? null : deadlineAdjustMinutes.trim(), deadlineResumeAfter, confirmLegacy]);
    const { key, expectedRevision } = resolveDeadlineSubmitKey(pendingDeadlineOpRef.current, signature, selectedOrder.revision, () => newGovernanceActionKey("setDeadline"));
    pendingDeadlineOpRef.current = { signature, key, expectedRevision };
    lastActionKeyRef.current = key;
    const reason = drafts.controlReason.trim() || (clear ? L("用户明确解除硬截止时间", "User explicitly cleared the hard deadline") : L("用户调整硬截止时间", "User updated the hard deadline"));
    deadlineSubmitLockRef.current = true;
    setDeadlineBusy(true);
    setInFlight((previous) => [...new Set([...previous, ...CONTROL_ACTION_IDS])]);
    setNotice(null);
    void (async () => {
      try {
        const receipt = await api.control({ ...effectiveDomain, orderId: selectedOrder.id, expectedRevision, idempotencyKey: key, action: "setDeadline", deadlineMs: nextDeadlineMs, resumeAfterChange: deadlineResumeAfter, ...(confirmLegacy ? { includeLegacyChildren: true } : {}), reason });
        setLastActionState(receipt.outcome === "blocked" ? "unknown" : "applied");
        if (receipt.outcome === "applied") {
          pendingDeadlineOpRef.current = null;
          setLegacyDeadlineConfirm(null);
          setDeadlineAdjustMinutes("");
        }
        setNotice({
          kind: receipt.outcome === "applied" ? "success" : "warn",
          text: receipt.outcome === "applied"
            ? L(`已生效（任务修订 ${receipt.revision}）`, `Applied (task revision ${receipt.revision})`)
            : L(`已提交，当前回执：${receipt.outcome}（已保留原幂等键，请刷新核对修订）`, `Submitted; current receipt: ${receipt.outcome} (original idempotency key preserved; refresh to verify revision)`),
        });
        await load(effectiveDomain, "refresh");
      } catch (error) {
        if (isLegacyChildrenConfirmError(error) && !confirmLegacy) {
          pendingDeadlineOpRef.current = null;
          const serverMessage = error instanceof Error ? error.message : String(error);
          setLegacyDeadlineConfirm({ clear, detail: serverMessage, children: findIndependentLegacyDescendants(stateRef.current.view?.orders ?? [], selectedOrder) });
          setNotice({ kind: "warn", text: serverMessage });
          return;
        }
        const failure = classifyGovernanceError(error, locale);
        setLastActionState(failure.keepIdempotencyKey ? "unknown" : null);
        if (!failure.keepIdempotencyKey) pendingDeadlineOpRef.current = null;
        const next: GovernanceViewState = { ...stateRef.current, phase: failure.kind === "unsupported" ? "unsupported" : "error", failure };
        stateRef.current = next;
        setState(next);
        setNotice({ kind: "error", text: L(`${failure.title}：${failure.detail}`, `${failure.title}: ${failure.detail}`) });
        if (failure.keepIdempotencyKey || failure.kind === "conflict") void load(effectiveDomain, "refresh");
      } finally {
        deadlineSubmitLockRef.current = false;
        setDeadlineBusy(false);
        setInFlight((previous) => previous.filter((id) => !CONTROL_ACTION_IDS.includes(id)));
      }
    })();
  };

  const runControl = (action: "pause" | "resume" | "stop" | "takeover"): void => {
    if (!effectiveDomain || !selectedOrder) return;
    if ((action === "stop" || action === "takeover") && confirmAction !== action) {
      setConfirmAction(action);
      setNotice({ kind: "warn", text: action === "stop" ? L("再次点击确认急停；急停不可恢复。", "Click again to confirm emergency stop; this cannot be undone.") : L("再次点击确认接管；自动决定将冻结。", "Click again to confirm takeover; automatic decisions will freeze.") });
      return;
    }
    setConfirmAction(null);
    const key = newGovernanceActionKey(`control.${action}`);
    lastActionKeyRef.current = key;
    const targetOrderId = selectedOrder.id;
    void runMutation([action], () => api.control({ ...effectiveDomain, orderId: selectedOrder.id, expectedRevision: selectedOrder.revision, idempotencyKey: key, action, reason: drafts.controlReason.trim() || defaultControlReason(action, locale) })).then((receipt) => {
      if (receipt && action === "takeover") setTakenOverOrderIds((prev) => new Set([...prev, targetOrderId]));
    });
  };

  const runReview = (kind: "accept" | "supplement" | "rework"): void => {
    if (!effectiveDomain || !selectedOrder || !reviewTarget) return;
    const key = newGovernanceActionKey(`review.${kind}`);
    lastActionKeyRef.current = key;
    const decision: Governance.Decision = kind === "accept" ? { kind: "accept" } : { kind, reason: drafts.reviewReason.trim(), criterionIds: [...drafts.reviewCriteria] };
    void runMutation([`review.${kind}`], () => api.review({ ...effectiveDomain, orderId: selectedOrder.id, expectedRevision: selectedOrder.revision, idempotencyKey: key, attempt: reviewTarget.attempt, reportId: reviewTarget.reportId, reportSeq: reviewTarget.reportSeq, decision }));
  };

  const runRequest = (kind: ClientRequestKind): void => {
    if (!effectiveDomain || !selectedOrder) return;
    const input = buildRequestInput(kind, { reason: drafts.requestReason, amountUsd: drafts.requestAmountUsd, question: drafts.requestQuestion, prefabs: drafts.requestPrefabs });
    if (!input) { setNotice({ kind: "warn", text: L("请先补全申请内容。", "Complete the request fields first.") }); return; }
    const key = newGovernanceActionKey(`request.${kind}`);
    lastActionKeyRef.current = key;
    void runMutation([`request.${kind}`], () => api.request({ ...effectiveDomain, orderId: selectedOrder.id, expectedRevision: selectedOrder.revision, idempotencyKey: key, input }));
  };

  const runResolve = (outcome: Governance.Resolution["outcome"]): void => {
    if (!effectiveDomain || !selectedOrder || !selectedRequest) return;
    const key = newGovernanceActionKey(`resolve.${outcome}`);
    lastActionKeyRef.current = key;
    void runMutation([`resolve.${outcome}` as GovernanceActionId], () => api.resolve({ ...effectiveDomain, orderId: selectedOrder.id, expectedRevision: selectedOrder.revision, idempotencyKey: key, resolution: { requestId: selectedRequest.id, expectedRequestRevision: selectedRequest.revision, digest: selectedRequest.digest, outcome, reason: drafts.resolutionReason.trim() || defaultResolutionReason(outcome, locale) } }));
  };

  const runPolicySave = (): void => {
    if (!effectiveDomain || !selectedOrder || !drafts.policyDraft) return;
    const key = newGovernanceActionKey("policy.save");
    lastActionKeyRef.current = key;
    const allowedPrefabIds = drafts.policyPrefabsText.split(",").map((item) => item.trim()).filter(Boolean);
    void runMutation(["policy.save"], () => api.policy({ ...effectiveDomain, orderId: selectedOrder.id, expectedRevision: selectedOrder.revision, idempotencyKey: key, expectedPolicyRevision: drafts.policyDraft!.expectedRevision, policy: { allowedPrefabIds, allowCreation: drafts.policyDraft!.allowCreation, allowDelegation: drafts.policyDraft!.allowDelegation, humanFinalReview: drafts.policyDraft!.humanFinalReview } }));
  };

  const runRecheck = useCallback(async (): Promise<void> => {
    const key = lastActionKeyRef.current;
    if (!effectiveDomain || !key) return;
    setInFlight((previous) => [...new Set([...previous, "action.recheck" as GovernanceActionId])]);
    try {
      const view = await api.action({ ...effectiveDomain, idempotencyKey: key });
      setLastActionState(view.state);
      setNotice({
        kind: view.state === "applied" ? "success" : view.state === "failed" ? "error" : "warn",
        text: view.state === "applied"
          ? L(`动作已生效（任务修订 ${view.receipt.revision}）`, `Action applied (task revision ${view.receipt.revision})`)
          : view.state === "unknown"
            ? L(`动作仍未知：${view.diagnostic?.recovery ?? "请保持原动作键并重连核对"}`, `Action still unknown: ${view.diagnostic?.recovery ?? "keep the original action key and verify after reconnecting"}`)
            : L(`动作状态：${view.state}`, `Action state: ${view.state}`),
      });
    } catch (error) {
      setNotice({ kind: "error", text: classifyGovernanceError(error, locale).title });
    } finally {
      setInFlight((previous) => previous.filter((id) => id !== "action.recheck"));
    }
  }, [api, effectiveDomain, locale, L]);

  const runStart = useCallback(async (): Promise<void> => {
    if (!effectiveDomain) { setNotice({ kind: "warn", text: L("请先打开一条产线与分支。", "Select a pipeline and branch first.") }); return; }
    const objective = drafts.startObjective.trim();
    const criteria = drafts.startCriteriaText.split("\n").map((l) => l.trim()).filter(Boolean).map((text, index) => ({ id: `c${index + 1}`, text }));
    const threadId = drafts.startThreadId.trim();
    if (!threadId) { setNotice({ kind: "warn", text: L("请先在 AI 助手侧栏新建或选择会话；开单必须绑定真实会话，否则治理回合不会被领取。", "Create or select a session in the AI Assistant panel first; orders must bind to a real session or governance turns will not be claimed.") }); return; }
    if (!objective) { setNotice({ kind: "warn", text: L("请填写交付目标。", "Enter a delivery goal.") }); return; }
    if (criteria.length === 0) { setNotice({ kind: "warn", text: L("至少填写一条验收标准。", "Enter at least one acceptance criterion.") }); return; }
    const parsedDeadline = parseOptionalDeadlineMinutes(drafts.startDeadlineMinutes, Date.now(), locale);
    if (!parsedDeadline.ok) { setNotice({ kind: "warn", text: parsedDeadline.error }); return; }
    const request = buildGovernanceStartRequest({ threadId, objective, criteriaText: drafts.startCriteriaText, deadlineMinutes: drafts.startDeadlineMinutes, mode: drafts.startMode, allowedPrefabsText: drafts.startAllowedPrefabs, allowCreation: drafts.startAllowCreation, allowDelegation: drafts.startAllowDelegation, humanFinalReview: drafts.startHumanFinalReview });
    if (!request) { setNotice({ kind: "warn", text: L("请至少保留一个允许的能力 ID。", "Keep at least one allowed capability ID.") }); return; }
    const key = newGovernanceActionKey("start");
    lastActionKeyRef.current = key;
    drafts.setStartBusy(true);
    setNotice(null);
    try {
      const result = await api.start({ ...effectiveDomain, ...request, idempotencyKey: key });
      setSelectedOrderId(result.orderId);
      setDetailTab("overview");
      drafts.setStartObjective("");
      setNotice({ kind: "success", text: L(`已开单 ${result.orderId}（修订 ${result.revision}）`, `Order created: ${result.orderId} (revision ${result.revision})`) });
      await load(effectiveDomain, "refresh");
    } catch (error) {
      const failure = classifyGovernanceError(error, locale);
      setNotice({ kind: "error", text: L(`${failure.title}：${failure.detail}`, `${failure.title}: ${failure.detail}`) });
    } finally {
      drafts.setStartBusy(false);
    }
  }, [api, effectiveDomain, load, locale, L, drafts]);

  const handleLocate = (): void => {
    if (!state.view) return;
    const focus = locateGovernanceItem(state.view, filter.text);
    if (!focus) { setNotice({ kind: "warn", text: L("没有找到匹配的任务、申请、报告或成员。", "No matching task, request, report, or member found.") }); return; }
    if (focus.orderId) setSelectedOrderId(focus.orderId);
    else if (focus.kind === "order") setSelectedOrderId(focus.id);
    if (focus.kind === "request") setSelectedRequestId(focus.id);
    setDetailTab(focus.kind === "report" ? "review" : focus.kind === "request" ? "requests" : "overview");
    if (focus.nodeUid) {
      onLocateNode?.(focus.nodeUid);
    } else if (focus.kind === "order") {
      const locatedOrder = state.view.orders.find((order) => order.id === focus.id);
      if (locatedOrder?.assignee.kind === "commander") onLocateNode?.(locatedOrder.assignee.nodeUid);
    }
  };

  const readablePipelineName = useMemo(() => {
    if (!effectiveDomain) return null;
    const fromGraphs = workspaceGraphs?.find((g) => g.graphId === effectiveDomain.rootGraphId)?.name;
    if (fromGraphs) return fromGraphs;
    if (activeGraphName && (!domain || domain.rootGraphId === effectiveDomain.rootGraphId)) {
      return activeGraphName;
    }
    return effectiveDomain.rootGraphId;
  }, [effectiveDomain, workspaceGraphs, activeGraphName, domain]);

  const readableBranchName = useMemo(() => {
    if (!effectiveDomain) return null;
    const fromBranches = branches?.find((b) => b.id === effectiveDomain.branchId)?.name;
    if (fromBranches) return fromBranches;
    if (activeBranchName && (!domain || domain.branchId === effectiveDomain.branchId)) {
      return activeBranchName;
    }
    return effectiveDomain.branchId;
  }, [effectiveDomain, branches, activeBranchName, domain]);

  const unboundLabel = L("未绑定产线", "No pipeline bound");
  const domainLabel = effectiveDomain
    ? `${readablePipelineName ?? effectiveDomain.rootGraphId} · ${readableBranchName ?? effectiveDomain.branchId}`
    : unboundLabel;
  const domainTitle = effectiveDomain
    ? [
        projectName?.trim(),
        readablePipelineName && readablePipelineName !== effectiveDomain.rootGraphId
          ? `${readablePipelineName} (${effectiveDomain.rootGraphId})`
          : effectiveDomain.rootGraphId,
        readableBranchName && readableBranchName !== effectiveDomain.branchId
          ? `${readableBranchName} (${effectiveDomain.branchId})`
          : effectiveDomain.branchId,
      ]
        .filter(Boolean)
        .join(" / ")
    : [projectName?.trim(), unboundLabel].filter(Boolean).join(" / ");
  const currentActionReason = (id: GovernanceActionId): string | undefined => drafts.actionById.get(id)?.reason;
  const viewDelegationAuditByOrder = useMemo<Readonly<Record<string, OrderDelegationAuditDisplay>> | undefined>(() => {
    const raw = (state.view as { delegationAuditByOrder?: unknown } | null)?.delegationAuditByOrder;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const mapped: Record<string, OrderDelegationAuditDisplay> = {};
    for (const [orderId, entry] of Object.entries(raw as Record<string, unknown>)) {
      const normalized = normalizeDelegationAuditEntry(entry);
      if (normalized) mapped[orderId] = normalized;
    }
    return mapped;
  }, [state.view]);
  const effectiveDelegationAuditByOrder = delegationAuditByOrder ?? viewDelegationAuditByOrder;
  const selectedAudit =
    selectedOrder && effectiveDelegationAuditByOrder
      ? effectiveDelegationAuditByOrder[selectedOrder.id] ?? null
      : null;

  const selectedUsageSummary = useMemo(() => {
    if (!selectedOrder || !state.view) return null;
    const rawCalls = (state.view as {
      modelCalls?: Array<{
        accountId?: string;
        inputTokens?: number;
        outputTokens?: number;
        actualMicros?: number;
        estimatedMicros?: number;
      }>;
    }).modelCalls;
    if (!Array.isArray(rawCalls)) return null;
    let inputTokens = 0;
    let outputTokens = 0;
    let estimatedUsd = 0;
    for (const call of rawCalls) {
      if (call.accountId !== selectedOrder.id) continue;
      inputTokens += call.inputTokens ?? 0;
      outputTokens += call.outputTokens ?? 0;
      estimatedUsd += (call.actualMicros ?? call.estimatedMicros ?? 0) / 1_000_000;
    }
    if (inputTokens === 0 && outputTokens === 0 && estimatedUsd === 0) return null;
    return { inputTokens, outputTokens, estimatedUsd };
  }, [selectedOrder, state.view]);

  const deadlineSlot = selectedOrder && !selectedOrder.parent && !["accepted", "cancelled", "superseded"].includes(selectedOrder.status) ? (
    <div className="gov-section" style={{ marginTop: 8 }}>
      <h4 className="gov-section-title">{L("调整或解除硬截止", "Adjust or Clear Hard Deadline")}</h4>
      <label className="gov-field">
        <span>{L("新时限（从现在起的正整数分钟）", "New deadline (positive whole minutes from now)")}</span>
        <input className="gov-input" inputMode="numeric" disabled={isControlBusy} placeholder={L("例如 120", "e.g. 120")} value={deadlineAdjustMinutes} onChange={(e) => setDeadlineAdjustMinutes(e.target.value)} />
      </label>
      <label className="gov-check">
        <input type="checkbox" disabled={isControlBusy} checked={deadlineResumeAfter} onChange={(e) => setDeadlineResumeAfter(e.target.checked)} />
        {L("变更后解除到期阻塞并续办（不覆盖人工暂停）", "Resume after deadline change (preserves manual pause)")}
      </label>
      <div className="gov-inline" style={{ marginTop: 6 }}>
        <button type="button" className="gov-action" data-testid="gov-deadline-save" disabled={deadlineBusy} onClick={() => runSetDeadline(false)}>
          {isControlBusy ? L("提交中…", "Submitting…") : L("保存新截止时间", "Set New Deadline")}
        </button>
        <button type="button" className="gov-action" data-testid="gov-deadline-clear" disabled={deadlineBusy} onClick={() => runSetDeadline(true)}>
          {isControlBusy ? L("提交中…", "Submitting…") : L("解除截止时间", "Clear Deadline")}
        </button>
      </div>
      {legacyDeadlineConfirm ? (
        <div className="gov-banner warn" data-testid="governance-legacy-deadline-confirm" style={{ marginTop: 8 }}>
          <span className="gov-banner-title">{L("发现独立旧子任务期限，请确认影响范围", "Independent Legacy Subtask Deadlines Detected")}</span>
          <span className="gov-banner-detail">{legacyDeadlineConfirm.detail}</span>
          {legacyDeadlineConfirm.children.length > 0 ? (
            <ul className="gov-list" style={{ marginTop: 4 }}>
              {legacyDeadlineConfirm.children.map((child) => (
                <li className="gov-list-item-sub" key={child.id}>
                  <span className="gov-mono">{child.id}</span>{" · "}
                  {child.deadlineMs !== undefined ? formatDeadline(child.deadlineMs, locale) : L("未设截止时间", "No deadline set")}
                  {`（${deadlineSourceLabel(child.deadlineSource, locale)}）`}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="gov-banner-actions">
            <button type="button" className="btn small" data-testid="gov-deadline-confirm-legacy" disabled={isControlBusy} onClick={() => runSetDeadline(legacyDeadlineConfirm.clear, true)}>
              {L("确认一并更新并重试", "Confirm & Retry Including Legacy Subtasks")}
            </button>
            <button type="button" className="btn small ghost" disabled={isControlBusy} onClick={() => setLegacyDeadlineConfirm(null)}>
              {L("取消", "Cancel")}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  ) : null;

  return (
    <div className="gov-panel" data-testid="governance-panel">
      <GovernancePanelHeader
        dockSwitcher={dockSwitcher}
        domainLabel={domainLabel}
        domainTitle={domainTitle}
        projectName={projectName}
        pipelineName={readablePipelineName}
        branchName={readableBranchName}
        effectiveDomain={effectiveDomain}
        loading={state.phase === "loading"}
        onRefresh={refresh}
        onOpenMissionRoom={onOpenMissionRoom}
        onClose={onClose}
      />
      <GovernancePanelBanners notice={notice} phase={state.phase} failure={state.failure} hasLastActionKey={Boolean(lastActionKeyRef.current)} onDismissNotice={() => setNotice(null)} onRefresh={refresh} onRecheck={() => void runRecheck()} onBackToList={() => { setSelectedOrderId(null); setSelectedRequestId(null); setDetailTab("overview"); }} />

      <div className="gov-workspace">
        <OrdersOverviewTab effectiveDomain={effectiveDomain} state={state} workspace={workspace} filter={filter} selectedOrderId={selectedOrderId} onFilter={setFilter} onLocate={handleLocate} onNewTask={() => setDetailTab("start")} onSelectOrder={(orderId) => { setSelectedOrderId(orderId); setSelectedRequestId(null); setDetailTab("overview"); }} />

        <section className="gov-column gov-column-detail" aria-label={L("治理详情", "Governance details")}>
          <div className="gov-detail-head">
            <h3 className="gov-detail-title">
              {detailTab === "start" ? L("交付新任务", "New Delivery Task") : selectedOrder ? selectedOrder.objective : L("任务详情", "Task Details")}
            </h3>
            <div className="gov-detail-meta">
              {selectedOrder ? (
                <>
                  <span className={`gov-chip status-${selectedOrder.status}`}>{orderStatusLabel(selectedOrder.status, locale)}</span>
                  {selectedOrder.hold ? <span className="gov-chip hold">{orderHoldLabel(selectedOrder.hold, locale)}</span> : null}
                  <span className="gov-chip">{L(`尝试 ${selectedOrder.attempt}`, `Attempt ${selectedOrder.attempt}`)}</span>
                  <span className="gov-chip count">{selectedOrder.id}</span>
                </>
              ) : (
                <span className="gov-hint">{L("从任务列表选择一个任务，或创建新任务。", "Select a task from the task list, or create a new task.")}</span>
              )}
            </div>
          </div>
          <div className="gov-tabs" role="tablist">
            {([
              ["overview", L("概览", "Overview")],
              ["review", pendingReport ? L("验收 · 1", "Review · 1") : L("验收", "Review")],
              ["discussion", L("讨论", "Discussions")],
              ["requests", L("申请与决定", "Requests & Decisions") + (userQuestions.length ? " · " + userQuestions.length : "")],
              ["policy", L("策略", "Policy")],
              ["start", L("开单", "Create")],
            ] as Array<[DetailTab, string]>).map(([tab, label]) => (
              <button type="button" key={tab} role="tab" aria-selected={detailTab === tab} className={`gov-tab${detailTab === tab ? " active" : ""}`} onClick={() => setDetailTab(tab)}>
                {label}
              </button>
            ))}
          </div>
          <div className="gov-detail-body">
            {detailTab === "start" ? (
              <OrderStartForm
                effectiveDomain={effectiveDomain}
                startObjective={drafts.startObjective}
                startCriteriaText={drafts.startCriteriaText}
                startThreadId={drafts.startThreadId}
                startDeadlineMinutes={drafts.startDeadlineMinutes}
                startMode={drafts.startMode}
                startAllowedPrefabs={drafts.startAllowedPrefabs}
                startAllowCreation={drafts.startAllowCreation}
                startAllowDelegation={drafts.startAllowDelegation}
                startHumanFinalReview={drafts.startHumanFinalReview}
                startBusy={drafts.startBusy}
                onObjective={drafts.setStartObjective}
                onCriteriaText={drafts.setStartCriteriaText}
                onThreadId={drafts.setStartThreadId}
                onDeadlineMinutes={drafts.setStartDeadlineMinutes}
                onMode={drafts.setStartMode}
                onAllowedPrefabs={drafts.setStartAllowedPrefabs}
                onAllowCreation={drafts.setStartAllowCreation}
                onAllowDelegation={drafts.setStartAllowDelegation}
                onHumanFinalReview={drafts.setStartHumanFinalReview}
                onOpenAssistant={onOpenAssistant}
                onSubmit={() => void runStart()}
              />
            ) : !selectedOrder ? (
              <div className="gov-empty">
                <b>{L("尚未选择任务", "No task selected")}</b>
                {L("列表中的每条任务都对应一个域内订单；选择后查看目标、计划、验收与申请。", "Each task in the list maps to an in-domain order; select one to inspect goals, plans, reviews, and requests.")}
              </div>
            ) : detailTab === "overview" ? (
              <CommanderDetailTab order={selectedOrder} card={selectedCard} balanceSummary={budgetSummary} usageSummary={selectedUsageSummary} signReceipt={signReceipt} delegationAudit={selectedAudit} actionById={drafts.actionById} controlReason={drafts.controlReason} onControlReason={drafts.setControlReason} onControl={runControl} deadlineAdjustMinutes={deadlineAdjustMinutes} deadlineResumeAfter={deadlineResumeAfter} deadlineBusy={isControlBusy} legacyDeadlineConfirm={legacyDeadlineConfirm} onDeadlineAdjustMinutes={setDeadlineAdjustMinutes} onDeadlineResumeAfter={setDeadlineResumeAfter} onSetDeadline={(clear) => runSetDeadline(clear, false)} deadlineSlot={deadlineSlot} onSelectOrder={(oid) => { setSelectedOrderId(oid); setSelectedRequestId(null); setDetailTab("overview"); }} onOpenMissionRoom={onOpenMissionRoom} onRefresh={refresh} />
            ) : detailTab === "discussion" ? (
              <GovernanceDiscussions view={state.view} order={selectedOrder} busy={!effectiveDomain || inFlight.length > 0 || state.phase !== "ready"} onReply={(entry, decision) => { if (!effectiveDomain) return; const key = newGovernanceActionKey("discussion"); lastActionKeyRef.current = key; void runMutation(REVIEW_ACTION_IDS, () => api.review({ ...effectiveDomain, orderId: selectedOrder.id, attempt: selectedOrder.attempt, reportId: entry.id, reportSeq: entry.seq, expectedRevision: selectedOrder.revision, idempotencyKey: key, decision })); }} />
            ) : detailTab === "review" ? (
              <ReviewTab order={selectedOrder} report={activeReport} check={reviewCheck} reviewKind={drafts.reviewKind} reviewReason={drafts.reviewReason} reviewCriteria={drafts.reviewCriteria} actionById={drafts.actionById} onKind={drafts.setReviewKind} onReason={drafts.setReviewReason} onToggleCriterion={(id) => drafts.setReviewCriteria((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; })} onReview={runReview} onOpenMissionRoom={onOpenMissionRoom} />
            ) : detailTab === "requests" ? (
              <RequestsTab requests={[...userQuestions, ...(state.view?.requests ?? []).filter((r) => !waitingForUser.has(r.id))]} selectedRequestId={selectedRequestId} selectedRequest={selectedRequest} previewSummary={previewSummary} resolutionOutcome={drafts.resolutionOutcome} resolutionReason={drafts.resolutionReason} actionById={drafts.actionById} onSelect={(request) => { setSelectedOrderId(request.orderId); setSelectedRequestId(request.id); }} onOutcome={drafts.setResolutionOutcome} onReason={drafts.setResolutionReason} onResolve={runResolve} requestKinds={availableRequestKinds} requestKind={drafts.activeRequestKind} requestReason={drafts.requestReason} requestAmountUsd={drafts.requestAmountUsd} requestQuestion={drafts.requestQuestion} requestPrefabs={drafts.requestPrefabs} onRequestKind={drafts.setRequestKind} onRequestReason={drafts.setRequestReason} onRequestAmount={drafts.setRequestAmountUsd} onRequestQuestion={drafts.setRequestQuestion} onRequestPrefabs={drafts.setRequestPrefabs} onRequest={runRequest} />
            ) : (
              <PolicyTab policy={selectedPolicy} policyDraft={drafts.policyDraft} policyPrefabsText={drafts.policyPrefabsText} policyDirty={drafts.policyDirty} actionById={drafts.actionById} onPrefabs={drafts.setPolicyPrefabsText} onDirty={() => drafts.setPolicyDirty(true)} onToggle={(field) => { drafts.setPolicyDraft((prev) => prev ? { ...prev, [field]: !prev[field] } : prev); drafts.setPolicyDirty(true); }} onSave={runPolicySave} />
            )}
            {currentActionReason("action.recheck") && lastActionState === "unknown" ? (
              <div className="gov-inline" style={{ marginTop: 8 }}>
                <button type="button" className="gov-action" onClick={() => void runRecheck()}>{L("核对动作状态", "Re-check Action State")}</button>
              </div>
            ) : null}
          </div>
        </section>
      </div>
    </div>
  );
}
