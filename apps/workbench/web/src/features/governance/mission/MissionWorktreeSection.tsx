import { useCallback, useState } from "react";
import { ideOpenDiff, isIdeHostMode } from "../../../api/ide-host-bridge.ts";
import { dispatchOpenWorkspaceFile } from "../../editor-kernels/editor-ai-events.ts";
import { useConfirmDialog } from "../../../components/ConfirmAction.tsx";
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale, useLocale } from "../../../lib/i18n.ts";
import {
  normalizeConflictEntries,
  type MissionConflictEntry,
  type MissionOrderWorktreeSummary,
  type MissionWorktreeLease,
} from "./mission-types.ts";

export interface MissionWorktreeSectionProps {
  orderId: string;
  summary: MissionOrderWorktreeSummary | null;
  leases: readonly MissionWorktreeLease[];
  busy: boolean;
  landConflicts?: readonly MissionConflictEntry[];
  landError?: string | null;
  onLandOrder?: (orderId: string, orderIds: string[]) => void;
  onLandWorktree?: (runId: string) => void;
  onDiscardWorktree?: (runId: string) => void;
}

export function MissionWorktreeSection({
  orderId,
  summary,
  leases,
  busy,
  landConflicts = [],
  landError,
  onLandOrder,
  onLandWorktree,
  onDiscardWorktree,
}: MissionWorktreeSectionProps) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const confirmDialog = useConfirmDialog();
  const [expandedRunIds, setExpandedRunIds] = useState<Set<string>>(() => new Set());

  if (leases.length === 0) return <>{confirmDialog.dialog}</>;

  const toggleExpand = (runId: string): void => {
    setExpandedRunIds((prev) => {
      const next = new Set(prev);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });
  };

  const mergedConflicts: MissionConflictEntry[] = [
    ...normalizeConflictEntries(summary?.conflicts),
    ...landConflicts,
  ];
  const hasConflicts = Boolean(
    summary?.hasConflicts ||
      summary?.canLandCleanly === false ||
      mergedConflicts.length > 0 ||
      landError,
  );
  const scopeOrderIds = summary?.orderIds && summary.orderIds.length > 0
    ? summary.orderIds
    : [...new Set(leases.map((l) => l.orderId))];

  return (
    <section className="mr-inspector-section" data-testid="mission-worktree-section">
      {confirmDialog.dialog}
      <div className="mr-section-label">
        <span>{L("隔离 Worktree 变更", "Isolated Worktrees")}</span>
        <span>{leases.length}</span>
      </div>

      {summary ? (
        <div
          className={`mr-order-summary-card${hasConflicts ? " has-conflict" : ""}`}
          data-testid="mission-order-worktree-summary"
        >
          <div className="mr-feed-head">
            <span className="mr-feed-sender">
              <UiIcon name="git-merge" size={12} />
              <span>{L("整单变更汇总", "Order Diff Summary")}</span>
            </span>
            <span className="mr-chip mono">
              {L(`${summary.leaseCount} 个工作区`, `${summary.leaseCount} lease(s)`)}
            </span>
          </div>

          <div className="mr-meta-row">
            <span className="mr-chip mono" data-testid="mission-order-summary-files">
              {L(`${summary.filesChanged.length} 个文件`, `${summary.filesChanged.length} file(s)`)}
            </span>
            <span className="mr-chip mono tone-ok" data-testid="mission-order-summary-insertions">
              +{summary.insertions}
            </span>
            <span className="mr-chip mono tone-err" data-testid="mission-order-summary-deletions">
              -{summary.deletions}
            </span>
            {hasConflicts ? (
              <span className="mr-chip tone-err">
                <UiIcon name="alert" size={10} />
                <span>{L("检测到冲突", "Conflict detected")}</span>
              </span>
            ) : null}
          </div>

          {summary.filesChanged.length > 0 ? (
            <ul className="mr-file-list mr-summary-file-list">
              {summary.filesChanged.slice(0, 6).map((file) => (
                <li key={file}>
                  <button
                    type="button"
                    className="link mono"
                    data-testid="mission-summary-file-open"
                    title={L(`在编辑器对比 Diff：${file}`, `Open Diff in Editor: ${file}`)}
                    onClick={() => dispatchOpenWorkspaceFile({ path: file, diff: true })}
                  >
                    {file}
                  </button>
                </li>
              ))}
              {summary.filesChanged.length > 6 ? (
                <li className="mr-file-more">
                  {L(
                    `另有 ${summary.filesChanged.length - 6} 个文件…`,
                    `+${summary.filesChanged.length - 6} more file(s)...`,
                  )}
                </li>
              ) : null}
            </ul>
          ) : null}

          {hasConflicts ? (
            <div className="mr-conflict-box" role="alert" data-testid="mission-worktree-conflict-box">
              <div className="mr-conflict-head">
                <UiIcon name="alert-circle" size={12} />
                <span>
                  {landError ||
                    L(
                      "部分工作区存在合并冲突，主工作区未受污染，请逐项检查或单独处理。",
                      "Merge conflicts detected; main workspace remains clean. Inspect leases below.",
                    )}
                </span>
              </div>
              {mergedConflicts.length > 0 ? (
                <ul className="mr-file-list">
                  {mergedConflicts.map((item, idx) => (
                    <li key={`${item.runId ?? ""}-${item.file ?? idx}`}>
                      {[item.stepId, item.runId, item.file, item.reason].filter(Boolean).join(" · ")}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {onLandOrder ? (
            <button
              type="button"
              className="mr-btn primary mr-land-all-btn"
              data-testid="mission-land-order-btn"
              disabled={busy}
              onClick={() => onLandOrder(orderId, scopeOrderIds)}
            >
              <UiIcon name="git-merge" size={12} />
              <span>
                {busy
                  ? L("合入中…", "Landing…")
                  : L("一键合入整单", "Land Entire Order")}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="mr-lease-list">
        {leases.map((lease) => {
          const expanded = leases.length === 1 || expandedRunIds.has(lease.runId);
          return (
            <div key={lease.runId} className="mr-worktree-card" data-testid={`mission-worktree-card-${lease.runId}`}>
              <div className="mr-feed-head">
                <button
                  type="button"
                  className="mr-lease-toggle"
                  data-testid={`mission-worktree-toggle-${lease.runId}`}
                  aria-expanded={expanded}
                  onClick={() => toggleExpand(lease.runId)}
                >
                  <UiIcon name={expanded ? "chevron-down" : "chevron-right"} size={11} />
                  <span className="mr-chip mono">{lease.stepId} · {lease.runId}</span>
                </button>
                {typeof lease.insertions === "number" || typeof lease.deletions === "number" ? (
                  <span className="mr-chip mono">
                    +{lease.insertions ?? 0} / -{lease.deletions ?? 0}
                  </span>
                ) : null}
              </div>

              {lease.upstreamRunIds && lease.upstreamRunIds.length > 0 ? (
                <div className="mr-meta-row">
                  <span className="mr-chip tone-info mono">
                    <UiIcon name="git-branch" size={10} />
                    <span>
                      {L("叠加上游", "Stacked on")}: {lease.upstreamRunIds.join(", ")}
                    </span>
                  </span>
                </div>
              ) : null}

              {expanded ? (
                <>
                  {lease.filesChanged && lease.filesChanged.length > 0 ? (
                    <ul className="mr-file-list">
                      {lease.filesChanged.slice(0, 8).map((file) => (
                        <li key={file}>
                          <button
                            type="button"
                            className="link mono"
                            data-testid={`mission-worktree-file-${lease.runId}`}
                            onClick={() => dispatchOpenWorkspaceFile({ path: file, diff: true })}
                          >
                            {file}
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {lease.summary ? <pre className="mr-code-block">{lease.summary}</pre> : null}
                </>
              ) : null}

              <div className="mr-meta-row">
                {(isIdeHostMode() || (lease.filesChanged && lease.filesChanged.length > 0)) ? (
                  <button
                    type="button"
                    className="mr-btn compact"
                    data-testid={`mission-ide-diff-${lease.runId}`}
                    onClick={() => {
                      if (isIdeHostMode()) {
                        ideOpenDiff({
                          title: `Worktree ${lease.stepId} (${lease.runId})`,
                          orderId,
                          runId: lease.runId,
                          ...(lease.filesChanged?.[0] ? { rightPath: lease.filesChanged[0] } : {}),
                          ...(lease.summary ? { rightContent: lease.summary } : {}),
                        });
                      } else if (lease.filesChanged?.[0]) {
                        dispatchOpenWorkspaceFile({ path: lease.filesChanged[0], diff: true });
                      }
                    }}
                  >
                    <UiIcon name="external-link" size={11} />
                    <span>{isIdeHostMode() ? L("在 IDE 中对比 Diff", "Open Diff in IDE") : L("在编辑器对比 Diff", "Open Diff in Editor")}</span>
                  </button>
                ) : null}
                {onLandWorktree ? (
                  <button
                    type="button"
                    className="mr-btn compact ok"
                    data-testid={`mission-land-worktree-${lease.runId}`}
                    disabled={busy}
                    onClick={() => onLandWorktree(lease.runId)}
                  >
                    <UiIcon name="git-merge" size={11} />
                    <span>{L("合入工作区", "Land Worktree")}</span>
                  </button>
                ) : null}
                {onDiscardWorktree ? (
                  <button
                    type="button"
                    className="mr-btn compact danger"
                    data-testid={`mission-discard-worktree-${lease.runId}`}
                    disabled={busy}
                    onClick={() =>
                      confirmDialog.ask({
                        title: L("确认丢弃隔离工作区副本？", "Discard Isolated Worktree?"),
                        message: L(
                          `将永久丢弃「${lease.stepId} (${lease.runId})」的未合入变更，此操作无法撤销。`,
                          `Unlanded changes in "${lease.stepId} (${lease.runId})" will be permanently discarded.`,
                        ),
                        confirmLabel: L("确认丢弃", "Discard"),
                        cancelLabel: L("取消", "Cancel"),
                        tone: "danger",
                        onConfirm: () => onDiscardWorktree(lease.runId),
                      })
                    }
                  >
                    <UiIcon name="trash" size={11} />
                    <span>{L("丢弃副本", "Discard")}</span>
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
