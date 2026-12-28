import { useCallback, useState } from "react";
import type { Governance } from "@calcite/contract";
import { UiIcon } from "../../../components/icons.tsx";
import {
  checkReviewTarget,
  formatMicros,
  requestKindLabel,
  requestStateLabel,
  summarizeRequestPreview,
  type ClientRequestKind,
  type GovernanceActionButton,
  type GovernanceActionId,
} from "../../../lib/governance-view.ts";
import { pickLocale, useLocale } from "../../../lib/i18n.ts";
import {
  endpointLabel,
  REQUEST_ACTION_IDS,
  RESOLVE_ACTION_IDS,
  REVIEW_ACTION_IDS,
} from "./GovernancePanelHelpers.ts";
import { ActionButton } from "./GovernancePanelPrimitives.tsx";

export function ReviewTab({
  order,
  report,
  check,
  reviewKind,
  reviewReason,
  reviewCriteria,
  actionById,
  onKind,
  onReason,
  onToggleCriterion,
  onReview,
  onOpenMissionRoom,
}: {
  order: Governance.Order;
  report?: Governance.Report;
  check: ReturnType<typeof checkReviewTarget>;
  reviewKind: "accept" | "supplement" | "rework";
  reviewReason: string;
  reviewCriteria: Set<string>;
  actionById: ReadonlyMap<GovernanceActionId, GovernanceActionButton>;
  onKind: (kind: "accept" | "supplement" | "rework") => void;
  onReason: (value: string) => void;
  onToggleCriterion: (criterionId: string) => void;
  onReview: (kind: "accept" | "supplement" | "rework") => void;
  onOpenMissionRoom?: () => void;
}) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const [inspectedCriterionId, setInspectedCriterionId] = useState<string | null>(null);
  const [copiedRef, setCopiedRef] = useState<string | null>(null);
  const copyProofRef = (refText: string): void => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(refText).then(
        () => {
          setCopiedRef(refText);
          window.setTimeout(() => setCopiedRef((cur) => (cur === refText ? null : cur)), 1500);
        },
        (err) => {
          void err;
        },
      );
    }
  };
  if (!report) {
    const emptyTitle =
      order.status === "accepted"
        ? L("任务已验收，没有待验收报告", "The task is accepted; no report awaits review")
        : order.status === "cancelled" || order.status === "superseded"
          ? L("任务已结束，没有待验收报告", "The task has ended; no report awaits review")
          : L("当前没有待验收报告", "No report awaiting review");
    return (
      <div className="gov-empty">
        <b>{emptyTitle}</b>
        {L(
          "任务进入待验收后，报告会带 attempt、reportSeq 与基于修订出现在这里。",
          "Once a task enters review, its report appears here with attempt, reportSeq, and the revision it is based on.",
        )}
      </div>
    );
  }
  const reviewActions = REVIEW_ACTION_IDS.map((id) => actionById.get(id)).filter(
    (action): action is GovernanceActionButton => Boolean(action),
  );
  const acceptAction = actionById.get("review.accept");
  const reviewBlocked = reviewActions.length > 0 && reviewActions.every((action) => !action.enabled);
  const bannerMessage = reviewBlocked ? acceptAction?.reason ?? check.message : check.message;
  const bannerDanger = check.status === "stale" || reviewBlocked;
  return (
    <div>
      <div className={`gov-warning${bannerDanger ? " danger" : ""}`}>
        {bannerMessage}
      </div>
      <section className="gov-section">
        <h4 className="gov-section-title">{L("报告事实", "Report Facts")}</h4>
        <dl className="gov-kv">
          <dt>{L("报告 ID", "Report ID")}</dt><dd className="gov-mono">{report.id}</dd>
          <dt>{L("尝试 / 版本", "Attempt / Version")}</dt><dd className="gov-mono">attempt {report.attempt} · seq {report.seq}</dd>
          <dt>{L("基于修订", "Based on revision")}</dt><dd className="gov-mono">{report.basedOnRevision}{L("（当前 ", " (current ")}{order.revision}{L("）", ")")}</dd>
          <dt>{L("最终版", "Final")}</dt><dd>{report.final ? L("是", "Yes") : L("否（补证中）", "No (evidence pending)")}</dd>
        </dl>
        <p style={{ margin: "6px 0 0", whiteSpace: "pre-wrap" }}>{report.summary}</p>
      </section>

      <section className="gov-section">
        <h4 className="gov-section-title">{L("逐条证据", "Per-Criterion Evidence")}</h4>
        <div className="gov-criteria">
          {order.criteria.map((criterion) => {
            const proof = report.proofs.find((item) => item.criterionId === criterion.id);
            return (
              <label className="gov-criterion" key={criterion.id}>
                <input
                  type="checkbox"
                  checked={reviewCriteria.has(criterion.id)}
                  onChange={() => onToggleCriterion(criterion.id)}
                />
                <span className="text">
                  <span className="gov-mono">{criterion.id}</span> · {criterion.text}
                  <br />
                  {proof ? (
                    <>
                      <button
                        type="button"
                        className="gov-ref-link"
                        data-testid={`gov-proof-ref-${criterion.id}`}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          setInspectedCriterionId((cur) => (cur === criterion.id ? null : criterion.id));
                        }}
                      >
                        <UiIcon name="file-text" size={11} />
                        <span>{proof.ref}</span>
                      </button>
                      {inspectedCriterionId === criterion.id ? (
                        <div className="gov-proof-card" data-testid={`gov-proof-preview-${criterion.id}`}>
                          <span className="gov-mono">{proof.ref}</span>
                          <span className="gov-mono">{proof.digest}</span>
                          {proof.runId ? <span className="gov-mono">{L("运行：", "Run: ")}{proof.runId}</span> : null}
                          <div className="gov-inline">
                            <button
                              type="button"
                              className="btn tiny"
                              onClick={(event) => {
                                event.preventDefault();
                                event.stopPropagation();
                                copyProofRef(proof.ref);
                              }}
                            >
                              <UiIcon name="copy" size={11} />{" "}
                              {copiedRef === proof.ref ? L("已复制", "Copied") : L("复制引用", "Copy Ref")}
                            </button>
                            {onOpenMissionRoom ? (
                              <button
                                type="button"
                                className="btn tiny"
                                onClick={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  onOpenMissionRoom();
                                }}
                              >
                                <UiIcon name="external-link" size={11} />{" "}
                                {L("在作战室查看", "Inspect in Missions")}
                              </button>
                            ) : null}
                          </div>
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <span className="missing">{L("缺证据", "Missing evidence")}</span>
                  )}
                </span>
              </label>
            );
          })}
        </div>
        <p className="gov-hint">
          {L(
            "退回时必须勾选至少一条标准并填写原因；接受不需要勾选。",
            "Returning a report requires selecting at least one criterion and providing a reason; acceptance needs neither.",
          )}
        </p>
      </section>

      <section className="gov-section">
        <h4 className="gov-section-title">{L("验收决定", "Review Decision")}</h4>
        <div className="gov-inline">
          {([
            ["accept", L("接受成果", "Accept")],
            ["supplement", L("要求补证", "Request Evidence")],
            ["rework", L("指定返工", "Request Rework")],
          ] as Array<["accept" | "supplement" | "rework", string]>).map(([kind, label]) => (
            <label className="gov-check" key={kind}>
              <input
                type="radio"
                name="governance-review-kind"
                checked={reviewKind === kind}
                onChange={() => onKind(kind)}
              />
              {label}
            </label>
          ))}
        </div>
        {reviewKind !== "accept" ? (
          <label className="gov-field" style={{ marginTop: 8 }}>
            <span>{L("退回原因", "Return reason")}</span>
            <textarea
              className="gov-textarea"
              value={reviewReason}
              placeholder={reviewKind === "supplement"
                ? L("说明缺哪项证据、补到哪里", "State which evidence is missing and where to add it")
                : L("说明返工范围与验收标准", "Describe the rework scope and acceptance criteria")}
              onChange={(event) => onReason(event.target.value)}
            />
          </label>
        ) : null}
        <div className="gov-action-grid">
          {reviewActions.map((action) => (
            <ActionButton
              key={action.id}
              button={action}
              onClick={() =>
                onReview(
                  action.id === "review.accept"
                    ? "accept"
                    : action.id === "review.supplement"
                      ? "supplement"
                      : "rework",
                )
              }
            />
          ))}
        </div>
      </section>
    </div>
  );
}

export function RequestsTab({
  requests,
  selectedRequestId,
  selectedRequest,
  previewSummary,
  resolutionOutcome,
  resolutionReason,
  actionById,
  onSelect,
  onOutcome,
  onReason,
  onResolve,
  requestKinds,
  requestKind,
  requestReason,
  requestAmountUsd,
  requestQuestion,
  requestPrefabs,
  onRequestKind,
  onRequestReason,
  onRequestAmount,
  onRequestQuestion,
  onRequestPrefabs,
  onRequest,
}: {
  requests: Governance.RequestRecord[];
  selectedRequestId: string | null;
  selectedRequest: Governance.RequestRecord | null;
  previewSummary: ReturnType<typeof summarizeRequestPreview>;
  resolutionOutcome: Governance.Resolution["outcome"] | null;
  resolutionReason: string;
  actionById: ReadonlyMap<GovernanceActionId, GovernanceActionButton>;
  onSelect: (request: Governance.RequestRecord) => void;
  onOutcome: (outcome: Governance.Resolution["outcome"]) => void;
  onReason: (value: string) => void;
  onResolve: (outcome: Governance.Resolution["outcome"]) => void;
  requestKinds: readonly ClientRequestKind[];
  requestKind: ClientRequestKind;
  requestReason: string;
  requestAmountUsd: string;
  requestQuestion: string;
  requestPrefabs: string;
  onRequestKind: (kind: ClientRequestKind) => void;
  onRequestReason: (value: string) => void;
  onRequestAmount: (value: string) => void;
  onRequestQuestion: (value: string) => void;
  onRequestPrefabs: (value: string) => void;
  onRequest: (kind: ClientRequestKind) => void;
}) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const resolveActions = RESOLVE_ACTION_IDS.map((id) => actionById.get(id)).filter(
    (action): action is GovernanceActionButton => Boolean(action),
  );
  const requestActions = REQUEST_ACTION_IDS.map((id) => actionById.get(id)).filter(
    (action): action is GovernanceActionButton => Boolean(action),
  );
  return (
    <div>
      <section className="gov-section">
        <h4 className="gov-section-title">
          {L("申请收件箱", "Request Inbox")}{" "}
          <b>{L(`${requests.filter((request) => request.state === "pending").length} 待决`, `${requests.filter((request) => request.state === "pending").length} pending`)}</b>
        </h4>
        {requests.length === 0 ? (
          <p className="gov-hint">
            {requestKinds.includes("budget")
              ? L(
                  "当前任务还没有申请。可在下方发起预算、求助或权限申请。",
                  "No requests for this task yet. You can submit a budget, support, or permission request below.",
                )
              : L(
                  "当前任务还没有申请。可在下方发起求助或权限申请；该任务没有预算账本，因此不显示借款入口。",
                  "No requests for this task yet. You can submit a support or permission request below; this task has no budget ledger, so the budget entry is hidden.",
                )}
          </p>
        ) : (
          <div className="gov-list">
            {requests.map((request) => (
              <button
                type="button"
                key={request.id}
                className={`gov-list-item clickable${request.id === selectedRequestId ? " selected" : ""}`}
                onClick={() => onSelect(request)}
              >
                <span className="gov-list-item-head">
                  <span className="gov-list-item-title">
                    {request.recipient === "user" && request.state === "pending" && L("待你决定 · ", "Your decision · ")}
                    {requestKindLabel(request.input.kind, locale)}
                  </span>
                  <span className="gov-chip">{requestStateLabel(request.state, locale)}</span>
                </span>
                <span className="gov-list-item-sub">{request.input.reason}</span>
                <span className="gov-list-item-meta">
                  <span className="gov-chip count">{request.id}</span>
                  <span className="gov-chip">{L(`修订 ${request.revision}`, `Revision ${request.revision}`)}</span>
                  <span className="gov-chip">{L(`尝试 ${request.attempt}`, `Attempt ${request.attempt}`)}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      {selectedRequest ? (
        <section className="gov-section">
          <h4 className="gov-section-title">{L("申请详情", "Request Details")}</h4>
          <dl className="gov-kv">
            <dt>{L("申请 ID", "Request ID")}</dt><dd className="gov-mono">{selectedRequest.id}</dd>
            <dt>{L("类型", "Type")}</dt><dd>{requestKindLabel(selectedRequest.input.kind, locale)}</dd>
            <dt>{L("状态", "State")}</dt><dd>{requestStateLabel(selectedRequest.state, locale)}</dd>
            <dt>{L("发起方", "Requester")}</dt><dd>{endpointLabel(selectedRequest.requester, locale)}</dd>
            <dt>{L("接收方", "Recipient")}</dt>
            <dd>{typeof selectedRequest.recipient === "string" ? L("用户", "User") : endpointLabel(selectedRequest.recipient, locale)}</dd>
            <dt>{L("摘要", "Digest")}</dt><dd className="gov-mono">{selectedRequest.digest}</dd>
          </dl>
          <p style={{ margin: "6px 0" }}>{selectedRequest.input.reason}</p>
          <RequestInputDetail request={selectedRequest} previewSummary={previewSummary} />
          <div className="gov-inline">
            <span className="gov-hint">
              {L("决定前请核对原申请、摘要、尝试与双修订。", "Before deciding, verify the request, digest, attempt, and both revisions.")}
            </span>
          </div>
        </section>
      ) : null}

      {selectedRequest && selectedRequest.state === "pending" ? (
        <section className="gov-section">
          <h4 className="gov-section-title">{L("决定", "Decision")}</h4>
          <div className="gov-inline">
            {(selectedRequest.input.kind === "support"
              ? ([["answer", L("回答", "Answer")], ["reject", L("拒绝", "Reject")]] as Array<[Governance.Resolution["outcome"], string]>)
              : ([["approve", L("批准", "Approve")], ["reject", L("拒绝", "Reject")]] as Array<[Governance.Resolution["outcome"], string]>)
            ).map(([outcome, label]) => (
              <label className="gov-check" key={outcome}>
                <input
                  type="radio"
                  name="governance-resolution-outcome"
                  checked={resolutionOutcome === outcome}
                  onChange={() => onOutcome(outcome)}
                />
                {label}
              </label>
            ))}
          </div>
          {selectedRequest.input.kind === "support" && !!selectedRequest.input.options?.length && (
            <div className="gov-inline" style={{ marginTop: 8 }}>
              {selectedRequest.input.options.map((option, index) => (
                <button
                  key={index}
                  type="button"
                  className="btn small"
                  onClick={() => { onOutcome("answer"); onReason(option); }}
                >
                  {L("填入方案 ", "Use option ")}{index + 1}
                </button>
              ))}
            </div>
          )}
          <label className="gov-field" style={{ marginTop: 8 }}>
            <span>{L("决定原因", "Decision reason")}</span>
            <textarea
              className="gov-textarea"
              value={resolutionReason}
              placeholder={L("记录批准、拒绝或回答的依据", "Record the basis for approval, rejection, or answer")}
              onChange={(event) => onReason(event.target.value)}
            />
          </label>
          <div className="gov-action-grid">
            {resolveActions.map((action) => (
              <ActionButton
                key={action.id}
                button={action}
                onClick={() =>
                  onResolve(
                    action.id === "resolve.approve"
                      ? "approve"
                      : action.id === "resolve.reject"
                        ? "reject"
                        : "answer",
                  )
                }
              />
            ))}
          </div>
        </section>
      ) : null}

      <section className="gov-section">
        <h4 className="gov-section-title">{L("发起申请", "New Request")}</h4>
        <div className="gov-inline" style={{ marginBottom: 8 }}>
          {requestKinds.map((kind) => (
            <label className="gov-check" key={kind}>
              <input
                type="radio"
                name="governance-request-kind"
                checked={requestKind === kind}
                onChange={() => onRequestKind(kind)}
              />
              {requestKindLabel(kind, locale)}
            </label>
          ))}
        </div>
        {requestKind === "budget" ? (
          <label className="gov-field">
            <span>{L("追加额度（美元）", "Additional amount (USD)")}</span>
            <input className="gov-input" inputMode="decimal" value={requestAmountUsd} onChange={(e) => onRequestAmount(e.target.value)} />
          </label>
        ) : null}
        {requestKind === "support" ? (
          <label className="gov-field">
            <span>{L("需要回答的问题", "Question to answer")}</span>
            <textarea className="gov-textarea" value={requestQuestion} onChange={(e) => onRequestQuestion(e.target.value)} />
          </label>
        ) : null}
        {requestKind === "permission" ? (
          <label className="gov-field">
            <span>{L("申请的能力 ID（逗号分隔）", "Requested capability IDs (comma separated)")}</span>
            <input className="gov-input" value={requestPrefabs} onChange={(e) => onRequestPrefabs(e.target.value)} />
          </label>
        ) : null}
        <label className="gov-field">
          <span>{L("申请原因", "Request reason")}</span>
          <textarea className="gov-textarea" value={requestReason} onChange={(e) => onRequestReason(e.target.value)} />
        </label>
        <div className="gov-action-grid">
          {requestActions.map((action) => (
            <ActionButton
              key={action.id}
              button={action}
              onClick={() =>
                onRequest(
                  action.id === "request.budget" ? "budget" : action.id === "request.support" ? "support" : "permission",
                )
              }
            />
          ))}
        </div>
        <p className="gov-hint">
          {L(
            "图变更申请只能由预演服务生成，客户端不能拼装；在收件箱中审批已生成的 graph 申请。",
            "Graph change requests can only be produced by the preview service and cannot be assembled by the client; approve generated graph requests in the inbox.",
          )}
        </p>
      </section>
    </div>
  );
}

function RequestInputDetail({
  request,
  previewSummary,
}: {
  request: Governance.RequestRecord;
  previewSummary: ReturnType<typeof summarizeRequestPreview>;
}) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const input = request.input;
  if (input.kind === "budget") {
    return (
      <dl className="gov-kv">
        <dt>{L("追加额度", "Additional amount")}</dt>
        <dd className="gov-mono">{formatMicros(input.additionalMicros)}{L(`（${input.additionalMicros} µ$）`, ` (${input.additionalMicros} µ$)`)}</dd>
        {input.stepId ? <><dt>{L("关联步骤", "Related step")}</dt><dd className="gov-mono">{input.stepId}</dd></> : null}
      </dl>
    );
  }
  if (input.kind === "support") {
    return (
      <dl className="gov-kv">
        <dt>{L("问题", "Question")}</dt><dd>{input.question}</dd>
        {!!input.options?.length && <><dt>{L("备选方案", "Options")}</dt><dd>{input.options.map((v, i) => <div key={i}>{i + 1}. {v}</div>)}</dd></>}
        {input.recommendation && <><dt>{L("建议", "Recommendation")}</dt><dd>{input.recommendation}</dd></>}
        {input.escalatedFrom && <><dt>{L("原问题", "Original question")}</dt>
          <dd>{[input.escalatedFrom.orderId, input.escalatedFrom.threadId, input.escalatedFrom.reportId ?? input.escalatedFrom.requestId].filter(Boolean).join(" / ")}</dd></>}
        {input.stepId ? <><dt>{L("关联步骤", "Related step")}</dt><dd className="gov-mono">{input.stepId}</dd></> : null}
      </dl>
    );
  }
  if (input.kind === "permission") {
    return (
      <dl className="gov-kv">
        <dt>{L("申请能力", "Requested capabilities")}</dt><dd className="gov-mono">{input.requestedPrefabIds.join(", ")}</dd>
        {input.stepId ? <><dt>{L("关联步骤", "Related step")}</dt><dd className="gov-mono">{input.stepId}</dd></> : null}
      </dl>
    );
  }
  if (input.kind === "graph") {
    return (
      <div>
        <dl className="gov-kv">
          <dt>{L("预演引用", "Preview reference")}</dt><dd className="gov-mono">{input.previewRef}</dd>
          <dt>{L("基线修订", "Base revision")}</dt><dd className="gov-mono">{input.expected.version}.{input.expected.minorSeq} · {input.expected.hash}</dd>
        </dl>
        {previewSummary ? (
          <div className={`gov-warning${previewSummary.stale ? " danger" : ""}`} style={{ marginTop: 8 }}>
            <div className="gov-section-title" style={{ marginBottom: 3 }}>
              <span>{L("预演摘要", "Preview Summary")}</span>
              <b>{previewSummary.estimatedUsd} · {L(`${previewSummary.changeCount} 项变更`, `${previewSummary.changeCount} change(s)`)}</b>
            </div>
            {previewSummary.stale ? <div>{L("注意：", "Note: ")}{previewSummary.staleReason}</div> : null}
            <ul className="gov-diff-list">
              {previewSummary.changes.map((change, index) => (
                <li key={`${index}-${change}`}>{change}</li>
              ))}
            </ul>
            <div className="gov-hint" style={{ marginTop: 5 }}>
              {L("摘要：", "Digest: ")}<span className="gov-mono">{previewSummary.digest}</span>
              <br />
              {L("恢复：", "Recovery: ")}{previewSummary.recovery}
            </div>
          </div>
        ) : null}
      </div>
    );
  }
  if (input.kind === "experience") {
    return (
      <dl className="gov-kv">
        <dt>{L("经验", "Experience")}</dt><dd>{input.lesson}</dd>
        <dt>{L("证据", "Evidence")}</dt><dd className="gov-mono">{input.evidenceRefs.join(", ")}</dd>
      </dl>
    );
  }
  if (input.kind === "retire" || input.kind === "share") {
    return (
      <dl className="gov-kv">
        <dt>{L("成员", "Member")}</dt><dd className="gov-mono">{input.memberRefs.join(", ")}</dd>
      </dl>
    );
  }
  return null;
}

export function PolicyTab({
  policy,
  policyDraft,
  policyPrefabsText,
  policyDirty,
  actionById,
  onPrefabs,
  onDirty,
  onToggle,
  onSave,
}: {
  policy?: Governance.Policy;
  policyDraft: {
    expectedRevision: number;
    allowedPrefabIds: string[];
    allowCreation: boolean;
    allowDelegation: boolean;
    humanFinalReview: boolean;
  } | null;
  policyPrefabsText: string;
  policyDirty: boolean;
  actionById: ReadonlyMap<GovernanceActionId, GovernanceActionButton>;
  onPrefabs: (value: string) => void;
  onDirty: () => void;
  onToggle: (field: "allowCreation" | "allowDelegation" | "humanFinalReview") => void;
  onSave: () => void;
}) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const saveAction = actionById.get("policy.save");
  if (!policy || !policyDraft) {
    return (
      <div className="gov-empty">
        <b>{L("当前任务没有策略", "No policy for this task")}</b>
        {L("策略由服务端随订单冻结；刷新后再试。", "The policy is frozen by the server with the order; refresh and try again.")}
      </div>
    );
  }
  return (
    <div>
      <div className="gov-warning info">
        {L("策略修订 ", "Policy revision ")}<span className="gov-mono">{policy.revision}</span>
        {L(
          "。保存后旧授权立即失效，列出的需重新预演项必须由助手重新提交。",
          ". Saving immediately voids the previous authorization; listed items that need a new preview must be resubmitted by the assistant.",
        )}
      </div>
      <label className="gov-field">
        <span>{L("允许的能力 ID（逗号分隔）", "Allowed capability IDs (comma separated)")}</span>
        <textarea className="gov-textarea" value={policyPrefabsText} onChange={(e) => { onPrefabs(e.target.value); onDirty(); }} />
      </label>
      <label className="gov-check">
        <input type="checkbox" checked={policyDraft.allowCreation} onChange={() => onToggle("allowCreation")} />
        {L("允许创建新成员", "Allow creating new members")}
      </label>
      <label className="gov-check">
        <input type="checkbox" checked={policyDraft.allowDelegation} onChange={() => onToggle("allowDelegation")} />
        {L("允许委派下级", "Allow delegating to subordinates")}
      </label>
      <label className="gov-check">
        <input type="checkbox" checked={policyDraft.humanFinalReview} onChange={() => onToggle("humanFinalReview")} />
        {L("最终验收必须由人工确认", "Final review requires human confirmation")}
      </label>
      {policyDraft.expectedRevision !== policy.revision ? (
        <div className="gov-warning danger">
          {L(
            `策略版本已从 ${policyDraft.expectedRevision} 更新到 ${policy.revision}；请刷新后重新编辑。`,
            `The policy version changed from ${policyDraft.expectedRevision} to ${policy.revision}; refresh and edit again.`,
          )}
        </div>
      ) : null}
      <div className="gov-inline end" style={{ marginTop: 8 }}>
        <button
          type="button"
          className="gov-action primary"
          disabled={!saveAction?.enabled || !policyDirty}
          title={saveAction?.reason}
          onClick={onSave}
        >
          {saveAction?.locked ? L("保存中…", "Saving…") : L("保存策略", "Save Policy")}
        </button>
      </div>
      {saveAction?.reason && !saveAction.enabled ? (
        <div className="gov-action-reason">{saveAction.reason}</div>
      ) : null}
    </div>
  );
}
