import { useCallback, useEffect, useState } from "react";
import type { Governance } from "@calcite/contract";
import { UiIcon } from "../../../components/icons.tsx";
import {
  checkReviewTarget,
  orderHoldLabel,
  orderStatusLabel,
  type GovernanceActionButton,
  type GovernanceActionId,
  type GovernanceOrderCard,
} from "../../../lib/governance-view.ts";
import { pickLocale, useLocale } from "../../../lib/i18n.ts";
import {
  endpointLabel,
  type OrderDelegationAuditDisplay,
} from "../panel/GovernancePanelHelpers.ts";
import { MissionKnowledgeRackPanel } from "./MissionKnowledgeRackPanel.tsx";
import { MissionWorktreeSection } from "./MissionWorktreeSection.tsx";
import type {
  MissionCabinetFile,
  MissionCabinetView,
  MissionConflictEntry,
  MissionOrderUsageSummary,
  MissionOrderWorktreeSummary,
  MissionWorktreeLease,
} from "./mission-types.ts";

export type { MissionOrderUsageSummary, MissionWorktreeLease };

export interface MissionProofSelection {
  ref: string;
  digest?: string;
  runId?: string;
  criterionId?: string;
  excerpt?: string;
}

export interface MissionEvidenceInspectorProps {
  open: boolean;
  order: Governance.Order | null;
  card: GovernanceOrderCard | null;
  activeReport?: Governance.Report;
  reviewCheck: ReturnType<typeof checkReviewTarget>;
  delegationAudit?: OrderDelegationAuditDisplay | null;
  worktreeLeases: readonly MissionWorktreeLease[];
  orderWorktreeSummary?: MissionOrderWorktreeSummary | null;
  landConflicts?: readonly MissionConflictEntry[];
  landError?: string | null;
  missionCabinet?: MissionCabinetView | null;
  usageSummary?: MissionOrderUsageSummary | null;
  proofExcerpts?: Readonly<Record<string, string>>;
  actionById: ReadonlyMap<GovernanceActionId, GovernanceActionButton>;
  busy: boolean;
  onReview: (kind: "accept" | "supplement" | "rework", reason: string, criterionIds: string[]) => void;
  onLandOrder?: (orderId: string, orderIds: string[]) => void;
  onLandWorktree?: (runId: string) => void;
  onDiscardWorktree?: (runId: string) => void;
  onReadRackFile?: (orderId: string, file: MissionCabinetFile) => Promise<string | null>;
  onSaveRackFile?: (orderId: string, file: MissionCabinetFile, content: string) => Promise<void>;
  onAppendRackConstraint?: (orderId: string, file: MissionCabinetFile, line: string) => Promise<string | null>;
  onSelectOrder: (orderId: string) => void;
  onLocateNode?: (nodeUid: string) => void;
  onCloseMobile?: () => void;
}

type InspectorTab = "evidence" | "rack";

export function MissionEvidenceInspector({
  open,
  order,
  card,
  activeReport,
  reviewCheck,
  delegationAudit,
  worktreeLeases,
  orderWorktreeSummary = null,
  landConflicts = [],
  landError = null,
  missionCabinet = null,
  usageSummary,
  proofExcerpts,
  actionById,
  busy,
  onReview,
  onLandOrder,
  onLandWorktree,
  onDiscardWorktree,
  onReadRackFile,
  onSaveRackFile,
  onAppendRackConstraint,
  onSelectOrder,
  onLocateNode,
  onCloseMobile,
}: MissionEvidenceInspectorProps) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const [activeTab, setActiveTab] = useState<InspectorTab>("evidence");
  const [selectedRackFile, setSelectedRackFile] = useState<string>("constraints.md");
  const [selectedProof, setSelectedProof] = useState<MissionProofSelection | null>(null);
  const [copiedText, setCopiedText] = useState<string | null>(null);
  const [reviewCriteria, setReviewCriteria] = useState<Set<string>>(() => new Set());
  const [reviewReason, setReviewReason] = useState("");

  useEffect(() => {
    setSelectedProof(null);
    setReviewCriteria(new Set());
    setReviewReason("");
  }, [order?.id]);

  const copyRef = (text: string): void => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(
        () => {
          setCopiedText(text);
          window.setTimeout(() => setCopiedText((cur) => (cur === text ? null : cur)), 1500);
        },
        (err) => {
          void err;
        },
      );
    }
  };

  const toggleCriterion = (id: string): void => {
    setReviewCriteria((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openRackFile = (fileName: string): void => {
    setSelectedRackFile(fileName);
    setActiveTab("rack");
  };

  const acceptBtn = actionById.get("review.accept");
  const canAccept = Boolean(activeReport && acceptBtn?.enabled && !busy);
  const canReturn = Boolean(
    activeReport &&
      reviewCheck.status === "valid" &&
      reviewCriteria.size > 0 &&
      reviewReason.trim().length > 0 &&
      !busy,
  );

  const commanderUid = order?.assignee.kind === "commander" ? order.assignee.nodeUid : null;
  const steps = card?.steps ?? [];
  const hasAudit = Boolean(
    delegationAudit &&
      (delegationAudit.effectiveModel ||
        delegationAudit.effectiveProvider ||
        delegationAudit.originalBriefText ||
        delegationAudit.reviewOutcome ||
        delegationAudit.reworkReason),
  );
  const rackCount = missionCabinet?.files.length ?? 0;

  return (
    <aside
      className={`mr-pane mr-inspector-pane${open ? " is-open" : ""}`}
      data-testid="mission-evidence-inspector"
      aria-label={L("证据与验收检查器", "Evidence & Diff Inspector")}
    >
      <header className="mr-pane-head">
        <div className="mr-inspector-tabs" role="tablist" aria-label={L("右侧检查器切换", "Inspector Tabs")}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "evidence"}
            className={`mr-inspector-tab${activeTab === "evidence" ? " active" : ""}`}
            data-testid="mission-inspector-tab-evidence"
            onClick={() => setActiveTab("evidence")}
          >
            <UiIcon name="shield-check" size={11} />
            <span>{L("证据与验收", "Evidence & Review")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "rack"}
            className={`mr-inspector-tab${activeTab === "rack" ? " active" : ""}`}
            data-testid="mission-inspector-tab-rack"
            onClick={() => setActiveTab("rack")}
          >
            <UiIcon name="book-open" size={11} />
            <span>{L("任务知识架", "Knowledge Rack")}</span>
            {rackCount > 0 ? <span className="mr-chip mono">{rackCount}</span> : null}
          </button>
        </div>

        <div className="mr-order-row-actions">
          {commanderUid && onLocateNode ? (
            <button
              type="button"
              className="mr-icon-btn"
              data-testid="mission-inspector-locate-btn"
              title={L("定位画布节点", "Locate on canvas")}
              aria-label={L("定位画布节点", "Locate on canvas")}
              onClick={() => onLocateNode(commanderUid)}
            >
              <UiIcon name="crosshair" size={12} />
            </button>
          ) : null}
          {onCloseMobile ? (
            <button
              type="button"
              className="mr-icon-btn mr-inspector-toggle"
              aria-label={L("关闭检查器", "Close inspector")}
              onClick={onCloseMobile}
            >
              <UiIcon name="close" size={12} />
            </button>
          ) : null}
        </div>
      </header>

      <div className="mr-pane-scroll">
        {!order ? (
          <div className="mr-empty" data-testid="mission-inspector-empty">
            {L(
              "选择左侧任务查看验收标准、证据引用、任务知识架、Worktree 差异与签收操作。",
              "Select a mission on the left to inspect criteria, evidence, Knowledge Rack, worktree diffs, and review actions.",
            )}
          </div>
        ) : activeTab === "rack" ? (
          <MissionKnowledgeRackPanel
            orderId={missionCabinet?.orderId || order.id}
            cabinet={missionCabinet}
            selectedFileName={selectedRackFile}
            onSelectFileName={setSelectedRackFile}
            onReadFile={onReadRackFile}
            onSaveFile={onSaveRackFile}
            onAppendConstraint={onAppendRackConstraint}
            busy={busy}
          />
        ) : (
          <>
            <section className="mr-inspector-section">
              <h3 className="mr-inspector-objective">{order.objective}</h3>
              <div className="mr-meta-row">
                <span className={`mr-chip ${order.status === "accepted" ? "tone-ok" : order.status === "running" ? "tone-info" : order.status === "awaiting_review" ? "tone-warn" : ""}`}>
                  {orderStatusLabel(order.status, locale)}
                </span>
                {order.hold ? <span className="mr-chip tone-err">{orderHoldLabel(order.hold, locale)}</span> : null}
                <span className="mr-chip mono">{order.id}</span>
                <span className="mr-chip mono">r{order.revision} · #{order.attempt}</span>
              </div>
              {usageSummary && (usageSummary.inputTokens > 0 || usageSummary.outputTokens > 0 || usageSummary.estimatedUsd > 0) ? (
                <div className="mr-meta-row" data-testid="mission-usage-readout">
                  <span className="mr-chip mono">
                    {L("用量", "Usage")}: {(usageSummary.inputTokens + usageSummary.outputTokens).toLocaleString("en-US")} tok
                  </span>
                  <span className="mr-chip mono">
                    ${usageSummary.estimatedUsd.toFixed(4)}
                  </span>
                </div>
              ) : null}
              {missionCabinet && missionCabinet.files.length > 0 ? (
                <div className="mr-rack-quick-strip" data-testid="mission-rack-quick-strip">
                  <span className="mr-rack-strip-label">
                    <UiIcon name="book-open" size={11} />
                    <span>{L("任务知识架", "Knowledge Rack")}</span>
                  </span>
                  <div className="mr-meta-row">
                    {missionCabinet.files.slice(0, 4).map((file) => (
                      <button
                        key={file.path || file.name}
                        type="button"
                        className="mr-link-btn"
                        data-testid={`mission-rack-quick-${file.name}`}
                        onClick={() => openRackFile(file.name)}
                      >
                        <UiIcon name="file-text" size={10} />
                        <span>{file.name}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </section>

            <MissionWorktreeSection
              orderId={order.id}
              summary={orderWorktreeSummary}
              leases={worktreeLeases}
              busy={busy}
              landConflicts={landConflicts}
              landError={landError}
              onLandOrder={onLandOrder}
              onLandWorktree={onLandWorktree}
              onDiscardWorktree={onDiscardWorktree}
            />

            <section className="mr-inspector-section">
              <div className="mr-section-label">
                <span>{L("验收标准与证据", "Criteria & Evidence")}</span>
                <span>{order.criteria.length}</span>
              </div>
              {order.criteria.map((criterion) => {
                const proof = activeReport?.proofs.find((p) => p.criterionId === criterion.id);
                return (
                  <div key={criterion.id} className="mr-criterion-item">
                    <input
                      type="checkbox"
                      checked={reviewCriteria.has(criterion.id)}
                      aria-label={criterion.text}
                      onChange={() => toggleCriterion(criterion.id)}
                    />
                    <div className="mr-criterion-body">
                      <span>
                        <span className="mono">{criterion.id}</span> · {criterion.text}
                      </span>
                      {proof ? (
                        <button
                          type="button"
                          className="mr-link-btn"
                          data-testid={`mission-proof-btn-${criterion.id}`}
                          onClick={() =>
                            setSelectedProof({
                              ref: proof.ref,
                              digest: proof.digest,
                              ...(proof.runId ? { runId: proof.runId } : {}),
                              criterionId: criterion.id,
                              ...(proofExcerpts?.[proof.ref] ? { excerpt: proofExcerpts[proof.ref] } : {}),
                            })
                          }
                        >
                          <UiIcon name="file-text" size={11} />
                          <span>{proof.ref}</span>
                        </button>
                      ) : (
                        <span className="mr-chip">{L("待附证据", "No proof yet")}</span>
                      )}
                    </div>
                  </div>
                );
              })}

              {selectedProof ? (
                <div className="mr-proof-preview" data-testid="mission-proof-preview">
                  <div className="mr-feed-head">
                    <span className="mr-feed-sender">
                      <UiIcon name="eye" size={12} />
                      <span>{selectedProof.criterionId ? `${selectedProof.criterionId} · ` : ""}{L("证据引用", "Proof Ref")}</span>
                    </span>
                    <div className="mr-order-row-actions">
                      <button
                        type="button"
                        className="mr-btn compact"
                        data-testid="mission-proof-copy-btn"
                        onClick={() => copyRef(selectedProof.ref)}
                      >
                        <UiIcon name="copy" size={11} />
                        <span>{copiedText === selectedProof.ref ? L("已复制", "Copied") : L("复制引用", "Copy")}</span>
                      </button>
                      <button
                        type="button"
                        className="mr-icon-btn"
                        aria-label={L("收起预览", "Close preview")}
                        onClick={() => setSelectedProof(null)}
                      >
                        <UiIcon name="close" size={11} />
                      </button>
                    </div>
                  </div>
                  <div className="mr-code-block">{selectedProof.ref}</div>
                  {selectedProof.digest ? <span className="mr-chip mono">{selectedProof.digest}</span> : null}
                  {selectedProof.runId ? (
                    <span className="mr-chip mono">{L("运行", "Run")}: {selectedProof.runId}</span>
                  ) : null}
                  {selectedProof.excerpt ? <pre className="mr-code-block">{selectedProof.excerpt}</pre> : null}
                </div>
              ) : null}
            </section>

            {steps.length > 0 ? (
              <section className="mr-inspector-section">
                <div className="mr-section-label">
                  <span>{L("执行步骤", "Execution Steps")}</span>
                  <span>{steps.length}</span>
                </div>
                {steps.map((step) => (
                  <div key={step.id} className="mr-worktree-card">
                    <div className="mr-feed-head">
                      <span className="mr-roster-name">{step.expected}</span>
                      <span className="mr-chip">{step.status}</span>
                    </div>
                    <div className="mr-meta-row">
                      <span className="mr-chip">{endpointLabel(step.assignee, locale)}</span>
                      {step.execution?.kind === "run" ? (
                        <button
                          type="button"
                          className="mr-link-btn"
                          data-testid={`mission-step-run-${step.execution.runId}`}
                          onClick={() =>
                            setSelectedProof({
                              ref: step.execution!.kind === "run" ? step.execution!.runId : "",
                              runId: step.execution!.kind === "run" ? step.execution!.runId : undefined,
                            })
                          }
                        >
                          <UiIcon name="activity" size={11} />
                          <span>{step.execution.runId}</span>
                        </button>
                      ) : step.execution?.kind === "child" ? (
                        <button
                          type="button"
                          className="mr-link-btn"
                          data-testid={`mission-step-child-${step.execution.orderId}`}
                          onClick={() => onSelectOrder(step.execution!.kind === "child" ? step.execution!.orderId : "")}
                        >
                          <UiIcon name="git-fork" size={11} />
                          <span>{step.execution.orderId}</span>
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </section>
            ) : null}

            {hasAudit && delegationAudit ? (
              <section className="mr-inspector-section" data-testid="mission-delegation-audit">
                <div className="mr-section-label">
                  <span>{L("派工与模型审计", "Delegation & Model Audit")}</span>
                </div>
                <div className="mr-meta-row">
                  {delegationAudit.effectiveProvider || delegationAudit.effectiveModel ? (
                    <span className="mr-chip mono">
                      {[delegationAudit.effectiveProvider, delegationAudit.effectiveModel].filter(Boolean).join(" / ")}
                    </span>
                  ) : null}
                  {delegationAudit.modelSource && delegationAudit.modelSource !== "unknown" ? (
                    <span className="mr-chip mono">
                      {delegationAudit.modelSource === "explicit"
                        ? L("显式指定", "Explicit")
                        : delegationAudit.modelSource === "commander_default"
                          ? L("指挥官默认", "Commander Default")
                          : delegationAudit.modelSource === "default"
                            ? L("全局默认", "Global Default")
                            : delegationAudit.modelSource}
                    </span>
                  ) : null}
                  {delegationAudit.reviewOutcome ? <span className="mr-chip">{delegationAudit.reviewOutcome}</span> : null}
                </div>
                {delegationAudit.reworkReason ? <div className="mr-feed-body">{delegationAudit.reworkReason}</div> : null}
                {delegationAudit.originalBriefText ? (
                  <details>
                    <summary className="mr-advanced-summary">
                      <UiIcon name="file-text" size={11} />
                      <span>{L("原始派工单", "Original Brief")}</span>
                    </summary>
                    <pre className="mr-code-block" style={{ marginTop: 5 }}>
                      {delegationAudit.originalBriefText}
                    </pre>
                  </details>
                ) : null}
              </section>
            ) : null}

            {activeReport ? (
              <section className="mr-inspector-section" data-testid="mission-verdict-controls">
                <div className="mr-section-label">
                  <span>{L("验收裁决", "Review Verdict")}</span>
                  <span>#{activeReport.seq}</span>
                </div>
                <div className="mr-feed-body">{activeReport.summary}</div>
                <textarea
                  className="mr-textarea"
                  data-testid="mission-verdict-reason"
                  value={reviewReason}
                  placeholder={L(
                    "补证或返工原因（接受成果无需填写）…",
                    "Reason for evidence request or rework (optional for accept)...",
                  )}
                  onChange={(event) => setReviewReason(event.target.value)}
                />
                <div className="mr-meta-row">
                  <button
                    type="button"
                    className="mr-btn compact ok"
                    data-testid="mission-verdict-accept"
                    disabled={!canAccept}
                    title={acceptBtn?.reason}
                    onClick={() => onReview("accept", "", [])}
                  >
                    <UiIcon name="check" size={11} />
                    <span>{L("接受成果", "Accept")}</span>
                  </button>
                  <button
                    type="button"
                    className="mr-btn compact"
                    data-testid="mission-verdict-supplement"
                    disabled={!canReturn}
                    onClick={() => onReview("supplement", reviewReason.trim(), [...reviewCriteria])}
                  >
                    <UiIcon name="alert-circle" size={11} />
                    <span>{L("要求补证", "Request Evidence")}</span>
                  </button>
                  <button
                    type="button"
                    className="mr-btn compact danger"
                    data-testid="mission-verdict-rework"
                    disabled={!canReturn}
                    onClick={() => onReview("rework", reviewReason.trim(), [...reviewCriteria])}
                  >
                    <UiIcon name="rotate-ccw" size={11} />
                    <span>{L("指定返工", "Request Rework")}</span>
                  </button>
                </div>
              </section>
            ) : null}
          </>
        )}
      </div>
    </aside>
  );
}
