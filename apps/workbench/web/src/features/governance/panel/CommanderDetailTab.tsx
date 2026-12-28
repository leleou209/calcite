import { useCallback, useState, type ReactNode } from "react";
import type { Governance } from "@calcite/contract";
import { UiIcon } from "../../../components/icons.tsx";
import {
  governanceSignReceipt,
  projectGovernanceWorkspace,
  summarizeBalance,
  type GovernanceActionButton,
  type GovernanceActionId,
} from "../../../lib/governance-view.ts";
import { pickLocale, useLocale } from "../../../lib/i18n.ts";
import {
  CONTROL_ACTION_IDS,
  deadlineSourceLabel,
  endpointLabel,
  formatDeadline,
  type OrderDelegationAuditDisplay,
} from "./GovernancePanelHelpers.ts";
import { ActionButton, BudgetBar } from "./GovernancePanelPrimitives.tsx";

export interface CommanderDetailTabProps {
  order: Governance.Order;
  card: ReturnType<typeof projectGovernanceWorkspace>["orders"][number] | null;
  balanceSummary: ReturnType<typeof summarizeBalance>;
  usageSummary?: { inputTokens: number; outputTokens: number; estimatedUsd: number } | null;
  signReceipt: ReturnType<typeof governanceSignReceipt>;
  delegationAudit?: OrderDelegationAuditDisplay | null;
  actionById: ReadonlyMap<GovernanceActionId, GovernanceActionButton>;
  controlReason: string;
  onControlReason: (value: string) => void;
  onControl: (action: "pause" | "resume" | "stop" | "takeover") => void;
  deadlineAdjustMinutes: string;
  deadlineResumeAfter: boolean;
  deadlineBusy: boolean;
  legacyDeadlineConfirm: { clear: boolean; detail: string; children: Governance.Order[] } | null;
  onDeadlineAdjustMinutes: (value: string) => void;
  onDeadlineResumeAfter: (value: boolean) => void;
  onSetDeadline: (clear: boolean) => void;
  onConfirmLegacyDeadline?: () => void;
  onCancelLegacyDeadline?: () => void;
  deadlineSlot?: ReactNode;
  onSelectOrder?: (orderId: string) => void;
  onOpenMissionRoom?: () => void;
  onRefresh: () => void;
}

export function CommanderDetailTab({
  order,
  card,
  balanceSummary,
  usageSummary,
  signReceipt,
  delegationAudit,
  actionById,
  controlReason,
  onControlReason,
  onControl,
  deadlineAdjustMinutes,
  deadlineResumeAfter,
  deadlineBusy,
  legacyDeadlineConfirm,
  onDeadlineAdjustMinutes,
  onDeadlineResumeAfter,
  onSetDeadline,
  onConfirmLegacyDeadline,
  onCancelLegacyDeadline,
  deadlineSlot,
  onSelectOrder,
  onOpenMissionRoom,
  onRefresh,
}: CommanderDetailTabProps) {
  const controlActions = CONTROL_ACTION_IDS.map((id) => actionById.get(id)).filter(
    (action): action is GovernanceActionButton => Boolean(action),
  );
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const [inspectedRunId, setInspectedRunId] = useState<string | null>(null);
  const [copiedRunId, setCopiedRunId] = useState<string | null>(null);
  const copyRunId = (runId: string): void => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(runId).then(
        () => {
          setCopiedRunId(runId);
          window.setTimeout(() => setCopiedRunId((cur) => (cur === runId ? null : cur)), 1500);
        },
        (err) => {
          void err;
        },
      );
    }
  };
  const goals = card?.goals ?? [];
  const steps = card?.steps ?? [];

  const hasDelegationAudit = Boolean(
    delegationAudit &&
      (delegationAudit.effectiveModel ||
        delegationAudit.effectiveProvider ||
        delegationAudit.modelSource ||
        delegationAudit.originalBriefText ||
        (delegationAudit.materialVersions && delegationAudit.materialVersions.length > 0) ||
        delegationAudit.reviewOutcome ||
        delegationAudit.reworkReason),
  );

  return (
    <div>
      <section className="gov-section">
        <h4 className="gov-section-title">{L("任务事实", "Task Facts")}</h4>
        <dl className="gov-kv">
          <dt>{L("任务 ID", "Task ID")}</dt><dd className="gov-mono">{order.id}</dd>
          <dt>{L("发起方", "Issuer")}</dt><dd>{endpointLabel(order.issuer, locale)}</dd>
          <dt>{L("负责方", "Assignee")}</dt><dd>{endpointLabel(order.assignee, locale)}</dd>
          <dt>{L("模式", "Mode")}</dt><dd>{order.mode === "bounded" ? L("授权内自动执行", "Auto-execute within authorization") : L("仅提案", "Propose only")}</dd>
          <dt>{L("修订 / 策略", "Revision / Policy")}</dt><dd className="gov-mono">{order.revision} / {order.policyRevision}</dd>
          <dt>{L("截止时间", "Deadline")}</dt>
          <dd>
            {order.deadlineMs !== undefined
              ? `${formatDeadline(order.deadlineMs, locale)}（${deadlineSourceLabel(order.deadlineSource, locale)}）`
              : L("未设截止时间", "No deadline set")}
          </dd>
        </dl>
      </section>

      {hasDelegationAudit && delegationAudit ? (
        <section className="gov-section" data-testid="governance-delegation-audit">
          <h4 className="gov-section-title">{L("派工与实际模型记录", "Delegation & Effective Model Audit")}</h4>
          <dl className="gov-kv">
            {delegationAudit.ownerNodeUid ? (
              <>
                <dt>{L("负责节点", "Owner node")}</dt>
                <dd className="gov-mono">{delegationAudit.ownerNodeUid}</dd>
              </>
            ) : null}
            {delegationAudit.effectiveProvider || delegationAudit.effectiveModel ? (
              <>
                <dt>{L("实际模型", "Effective model")}</dt>
                <dd className="gov-mono">
                  {[delegationAudit.effectiveProvider, delegationAudit.effectiveModel].filter(Boolean).join(" / ")}
                  {delegationAudit.modelIsExpectedOnly
                    ? L("（预期配置）", " (expected config)")
                    : ""}
                </dd>
              </>
            ) : null}
            {delegationAudit.modelSource ? (
              <>
                <dt>{L("模型来源", "Model source")}</dt>
                <dd className="gov-mono">{delegationAudit.modelSource}</dd>
              </>
            ) : null}
            {delegationAudit.reviewOutcome ? (
              <>
                <dt>{L("验收结果", "Review outcome")}</dt>
                <dd>{delegationAudit.reviewOutcome}</dd>
              </>
            ) : null}
            {delegationAudit.reworkReason ? (
              <>
                <dt>{L("返工缺口", "Rework gap")}</dt>
                <dd>{delegationAudit.reworkReason}</dd>
              </>
            ) : null}
          </dl>
          {delegationAudit.originalBriefText ? (
            <div style={{ marginTop: 6 }}>
              <div className="gov-hint">{L("原始任务单：", "Original delegation brief:")}</div>
              <pre className="gov-mono" style={{ whiteSpace: "pre-wrap", margin: "4px 0 0" }}>
                {delegationAudit.originalBriefText}
              </pre>
            </div>
          ) : null}
          {delegationAudit.materialVersions && delegationAudit.materialVersions.length > 0 ? (
            <ul className="gov-list" style={{ marginTop: 6 }}>
              {delegationAudit.materialVersions.map((mat, idx) => (
                <li className="gov-list-item-sub gov-mono" key={`${mat.ref}-${idx}`}>
                  {mat.ref}@{mat.version}
                  {mat.purpose ? ` · ${mat.purpose}` : ""}
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}

      {order.blockedByDeadlineMs !== undefined ? (
        <section className="gov-section" data-testid="governance-deadline-blocked">
          <h4 className="gov-section-title">{L("用户硬截止已到", "Hard Deadline Reached")}</h4>
          <p className="gov-hint">
            {L(
              `已于 ${formatDeadline(order.blockedByDeadlineMs, locale)} 停止新增派发。已有成果仍可浏览；如需继续推进，请下方调整或解除截止时间并勾选“变更后续办”。`,
              `New dispatches stopped at ${formatDeadline(order.blockedByDeadlineMs, locale)}. Existing artifacts remain readable; extend or clear the deadline below with Resume enabled to continue.`,
            )}
          </p>
        </section>
      ) : null}

      {signReceipt ? (
        <section className="gov-section" data-testid="governance-sign-receipt">
          <h4 className="gov-section-title">
            {L("签收回执", "Sign-off Receipt")}{" "}
            <b>{order.status === "accepted" ? L("已签收", "Signed") : signReceipt.outcome}</b>
          </h4>
          <dl className="gov-kv">
            <dt>{L("动作 ID", "Action ID")}</dt>
            <dd className="gov-mono">{signReceipt.actionId}</dd>
            <dt>{L("任务修订", "Task revision")}</dt>
            <dd className="gov-mono">{signReceipt.revision}</dd>
            <dt>{L("回执结果", "Outcome")}</dt>
            <dd className="gov-mono">{signReceipt.outcome}</dd>
            {signReceipt.kind ? (
              <>
                <dt>{L("回执类型", "Receipt kind")}</dt>
                <dd className="gov-mono">{signReceipt.kind}</dd>
              </>
            ) : null}
            {signReceipt.ref ? (
              <>
                <dt>{L("引用", "Reference")}</dt>
                <dd className="gov-mono">{signReceipt.ref}</dd>
              </>
            ) : null}
            {signReceipt.appliedAt ? (
              <>
                <dt>{L("签收时间", "Signed at")}</dt>
                <dd className="gov-mono">{signReceipt.appliedAt}</dd>
              </>
            ) : null}
          </dl>
        </section>
      ) : null}

      <section className="gov-section">
        <h4 className="gov-section-title">{L("验收标准", "Acceptance Criteria")} <b>{order.criteria.length}</b></h4>
        <div className="gov-criteria">
          {order.criteria.map((criterion) => (
            <div className="gov-criterion" key={criterion.id}>
              <span className="text">
                <span className="gov-mono">{criterion.id}</span> · {criterion.text}
              </span>
            </div>
          ))}
        </div>
      </section>

      {usageSummary && (usageSummary.inputTokens > 0 || usageSummary.outputTokens > 0 || usageSummary.estimatedUsd > 0) ? (
        <section className="gov-section" data-testid="gov-live-usage-readout">
          <h4 className="gov-section-title">
            {L("实时模型消耗", "Live Model Usage")}
            <b>${usageSummary.estimatedUsd.toFixed(4)}</b>
          </h4>
          <div className="gov-inline">
            <span className="gov-chip count">
              {L("输入", "In")}: {usageSummary.inputTokens.toLocaleString("en-US")}
            </span>
            <span className="gov-chip count">
              {L("输出", "Out")}: {usageSummary.outputTokens.toLocaleString("en-US")}
            </span>
          </div>
        </section>
      ) : null}

      {balanceSummary ? (
        <section className="gov-section">
          <h4 className="gov-section-title">
            {L("预算（旧协议，可选）", "Budget (legacy, optional)")} <b>{balanceSummary.availableUsd}</b>
          </h4>
          <BudgetBar summary={balanceSummary} />
          <p className="gov-hint">
            {L(
              "仅当当前任务带有旧协议预算账本时显示。根任务增额只能由用户批准；子任务增额受直属上级可用余额约束。",
              "Shown only when the task carries a legacy budget ledger. Root-task increases require user approval; child-task increases are limited by the direct supervisor's available balance.",
            )}
          </p>
        </section>
      ) : null}

      <section className="gov-section">
        <h4 className="gov-section-title">{L("目标与计划", "Goals & Plan")}</h4>
        {goals.length === 0 ? (
          <p className="gov-hint">{L("暂无目标。", "No goals yet.")}</p>
        ) : (
          <div className="gov-list">
            {goals.map((goal) => (
              <div className="gov-list-item" key={goal.id}>
                <div className="gov-list-item-head">
                  <span className="gov-list-item-title">{goal.title}</span>
                  <span className="gov-chip">{goal.status}</span>
                </div>
                {goal.reason ? <div className="gov-list-item-sub">{goal.reason}</div> : null}
              </div>
            ))}
          </div>
        )}
        {steps.length > 0 ? (
          <div className="gov-list" style={{ marginTop: 6 }}>
            {steps.map((step) => (
              <div className="gov-list-item" key={step.id}>
                <div className="gov-list-item-head">
                  <span className="gov-list-item-title">{step.expected}</span>
                  <span className="gov-chip">{step.status}</span>
                </div>
                <div className="gov-list-item-sub">
                  {L("负责人：", "Owner: ")}{endpointLabel(step.assignee, locale)}
                  {step.execution ? (
                    <>
                      {" · "}
                      {step.execution.kind === "run" ? (
                        <button
                          type="button"
                          className="gov-ref-link"
                          data-testid={`gov-step-run-${step.execution.runId}`}
                          onClick={() =>
                            setInspectedRunId((cur) =>
                              cur === (step.execution?.kind === "run" ? step.execution.runId : null)
                                ? null
                                : (step.execution?.kind === "run" ? step.execution.runId : null),
                            )
                          }
                        >
                          <UiIcon name="activity" size={11} />
                          <span>{L(`运行 ${step.execution.runId}`, `Run ${step.execution.runId}`)}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="gov-ref-link"
                          data-testid={`gov-step-order-${step.execution.orderId}`}
                          onClick={() => {
                            if (step.execution?.kind === "child") onSelectOrder?.(step.execution.orderId);
                          }}
                        >
                          <UiIcon name="git-fork" size={11} />
                          <span>{L(`子任务 ${step.execution.orderId}`, `Subtask ${step.execution.orderId}`)}</span>
                        </button>
                      )}
                    </>
                  ) : null}
                </div>
                {step.execution?.kind === "run" && inspectedRunId === step.execution.runId ? (
                  <div className="gov-proof-card" data-testid={`gov-step-run-detail-${step.execution.runId}`}>
                    <span className="gov-mono">{step.execution.runId}</span>
                    <div className="gov-inline">
                      <button
                        type="button"
                        className="btn tiny"
                        onClick={() => {
                          if (step.execution?.kind === "run") copyRunId(step.execution.runId);
                        }}
                      >
                        <UiIcon name="copy" size={11} />{" "}
                        {copiedRunId === step.execution.runId ? L("已复制", "Copied") : L("复制运行 ID", "Copy Run ID")}
                      </button>
                      {onOpenMissionRoom ? (
                        <button type="button" className="btn tiny" onClick={onOpenMissionRoom}>
                          <UiIcon name="external-link" size={11} />{" "}
                          {L("在作战室查看", "Open Missions")}
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
      </section>

      <section className="gov-section">
        <h4 className="gov-section-title">{L("控制", "Controls")}</h4>
        <label className="gov-field">
          <span>{L("操作原因（急停/接管必填）", "Action reason (required for emergency stop / takeover)")}</span>
          <input
            className="gov-input"
            value={controlReason}
            placeholder={L("说明为什么暂停、恢复、急停或接管", "Explain why you are pausing, resuming, stopping, or taking over")}
            onChange={(event) => onControlReason(event.target.value)}
          />
        </label>
        <div className="gov-action-grid">
          {controlActions.map((action) => (
            <ActionButton
              key={action.id}
              button={action}
              onClick={() => onControl(action.id as "pause" | "resume" | "stop" | "takeover")}
            />
          ))}
        </div>
        <p className="gov-hint">
          {L(
            "暂停保留负责人；接管冻结自动决定并登记你为负责方；急停不可恢复。所有写操作使用幂等键。",
            "Pause keeps the assignee; takeover freezes automatic decisions and records you as the assignee; emergency stop cannot be undone. Every write uses an idempotency key.",
          )}
        </p>
        {deadlineSlot !== undefined ? (
          deadlineSlot
        ) : !order.parent && !["accepted", "cancelled", "superseded"].includes(order.status) ? (
          <div className="gov-section" style={{ marginTop: 8 }}>
            <h4 className="gov-section-title">{L("调整或解除硬截止", "Adjust or Clear Hard Deadline")}</h4>
            <label className="gov-field">
              <span>{L("新时限（从现在起的正整数分钟）", "New deadline (positive whole minutes from now)")}</span>
              <input
                className="gov-input"
                inputMode="numeric"
                disabled={deadlineBusy}
                placeholder={L("例如 120", "e.g. 120")}
                value={deadlineAdjustMinutes}
                onChange={(event) => onDeadlineAdjustMinutes(event.target.value)}
              />
            </label>
            <label className="gov-check">
              <input
                type="checkbox"
                disabled={deadlineBusy}
                checked={deadlineResumeAfter}
                onChange={(event) => onDeadlineResumeAfter(event.target.checked)}
              />
              {L("变更后解除到期阻塞并续办（不覆盖人工暂停）", "Resume after deadline change (preserves manual pause)")}
            </label>
            <div className="gov-inline" style={{ marginTop: 6 }}>
              <button
                type="button"
                className="gov-action"
                data-testid="gov-deadline-save"
                disabled={deadlineBusy}
                onClick={() => onSetDeadline(false)}
              >
                {deadlineBusy ? L("提交中…", "Submitting…") : L("保存新截止时间", "Set New Deadline")}
              </button>
              <button
                type="button"
                className="gov-action"
                data-testid="gov-deadline-clear"
                disabled={deadlineBusy}
                onClick={() => onSetDeadline(true)}
              >
                {deadlineBusy ? L("提交中…", "Submitting…") : L("解除截止时间", "Clear Deadline")}
              </button>
            </div>
            {legacyDeadlineConfirm ? (
              <div className="gov-banner warn" data-testid="governance-legacy-deadline-confirm" style={{ marginTop: 8 }}>
                <span className="gov-banner-title">
                  {L("发现独立旧子任务期限，请确认影响范围", "Independent Legacy Subtask Deadlines Detected")}
                </span>
                <span className="gov-banner-detail">{legacyDeadlineConfirm.detail}</span>
                {legacyDeadlineConfirm.children.length > 0 ? (
                  <ul className="gov-list" style={{ marginTop: 4 }}>
                    {legacyDeadlineConfirm.children.map((child) => (
                      <li className="gov-list-item-sub" key={child.id}>
                        <span className="gov-mono">{child.id}</span>
                        {" · "}
                        {child.deadlineMs !== undefined
                          ? formatDeadline(child.deadlineMs, locale)
                          : L("未设截止时间", "No deadline set")}
                        {`（${deadlineSourceLabel(child.deadlineSource, locale)}）`}
                      </li>
                    ))}
                  </ul>
                ) : null}
                <div className="gov-banner-actions">
                  <button
                    type="button"
                    className="btn small"
                    data-testid="gov-deadline-confirm-legacy"
                    disabled={deadlineBusy}
                    onClick={onConfirmLegacyDeadline}
                  >
                    {L("确认一并更新并重试", "Confirm & Retry Including Legacy Subtasks")}
                  </button>
                  <button
                    type="button"
                    className="btn small ghost"
                    disabled={deadlineBusy}
                    onClick={onCancelLegacyDeadline}
                  >
                    {L("取消", "Cancel")}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="gov-inline">
          <button type="button" className="gov-action" onClick={onRefresh}>
            {L("刷新服务端事实", "Refresh Server Facts")}
          </button>
        </div>
      </section>
    </div>
  );
}
