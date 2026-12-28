import { useCallback, type ReactNode } from "react";
import type { Governance } from "@calcite/contract";
import { IconClose, UiIcon } from "../../../components/icons.tsx";
import type { GovernanceFailure } from "../../../lib/governance-view.ts";
import { pickLocale, useLocale } from "../../../lib/i18n.ts";

export interface GovernancePanelHeaderProps {
  dockSwitcher?: ReactNode;
  domainLabel: string;
  domainTitle?: string;
  projectName?: string;
  pipelineName?: string | null;
  branchName?: string | null;
  effectiveDomain: Governance.Domain | null;
  loading: boolean;
  onRefresh: () => void;
  onOpenMissionRoom?: () => void;
  onClose?: () => void;
}

export function GovernancePanelHeader({
  dockSwitcher,
  domainLabel,
  domainTitle,
  projectName,
  pipelineName,
  branchName,
  effectiveDomain,
  loading,
  onRefresh,
  onOpenMissionRoom,
  onClose,
}: GovernancePanelHeaderProps) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const trimmedProject = projectName?.trim() || "";
  const resolvedPipeline = effectiveDomain
    ? (pipelineName || effectiveDomain.rootGraphId)
    : L("未绑定产线", "No pipeline bound");
  const resolvedBranch = effectiveDomain ? (branchName || effectiveDomain.branchId) : null;
  const scopeTitle = domainTitle || domainLabel;

  return (
    <>
      <header className={`gov-head ${dockSwitcher ? "gov-head-compact" : ""}`}>
        <div className="gov-head-main">
          {dockSwitcher ? (
            <div className="gov-head-dock-row">
              {dockSwitcher}
            </div>
          ) : (
            <>
              <div className="gov-eyebrow">SUPERVISION DIFFUSION / M1</div>
              <h2 className="gov-title">{L("监督治理", "Supervision Governance")}</h2>
            </>
          )}
        </div>
        <div className="gov-head-actions">
          {onOpenMissionRoom ? (
            <button
              type="button"
              className="btn small"
              data-testid="gov-open-mission-room-btn"
              title={L("在作战室展开", "Open in Missions Room")}
              onClick={onOpenMissionRoom}
            >
              <UiIcon name="external-link" size={11} />
              <span>{L("作战室", "Missions")}</span>
            </button>
          ) : null}
          <button type="button" className="btn small" onClick={onRefresh} disabled={!effectiveDomain || loading}>
            {loading ? L("刷新中…", "Refreshing…") : L("刷新", "Refresh")}
          </button>
          {onClose ? (
            dockSwitcher ? (
              <button
                type="button"
                className="icon-btn lite"
                title={L("关闭治理面板", "Close Governance Drawer")}
                aria-label={L("关闭治理面板", "Close Governance Drawer")}
                onClick={onClose}
              >
                <IconClose size={15} />
              </button>
            ) : (
              <button
                type="button"
                className="btn small ghost"
                aria-label={L("关闭治理面板", "Close Governance Drawer")}
                onClick={onClose}
              >
                {L("关闭", "Close")}
              </button>
            )
          ) : null}
        </div>
      </header>
      <div className="right-dock-scope-bar" data-testid="governance-scope-bar">
        <span className="right-dock-scope-path" title={scopeTitle}>
          <UiIcon name="folder" size={11} />
          {trimmedProject ? (
            <>
              <span className="right-dock-scope-project">{trimmedProject}</span>
              <span className="right-dock-scope-sep" aria-hidden="true">/</span>
            </>
          ) : null}
          <span className={`right-dock-scope-pipeline${effectiveDomain ? "" : " is-empty"}`}>
            {resolvedPipeline}
          </span>
          {resolvedBranch ? (
            <span className="right-dock-scope-branch">· {resolvedBranch}</span>
          ) : null}
        </span>
      </div>
    </>
  );
}

export interface GovernancePanelBannersProps {
  notice: { kind: "info" | "success" | "warn" | "error"; text: string } | null;
  phase: "idle" | "loading" | "ready" | "error" | "unsupported";
  failure: GovernanceFailure | null;
  hasLastActionKey: boolean;
  onDismissNotice: () => void;
  onRefresh: () => void;
  onRecheck: () => void;
  onBackToList: () => void;
}

export function GovernancePanelBanners({
  notice,
  phase,
  failure,
  hasLastActionKey,
  onDismissNotice,
  onRefresh,
  onRecheck,
  onBackToList,
}: GovernancePanelBannersProps) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  return (
    <>
      {notice ? (
        <div className={`gov-banner ${notice.kind}`} role="status">
          <span className="gov-banner-detail">{notice.text}</span>
          <div className="gov-banner-actions">
            <button type="button" className="btn tiny ghost" onClick={onDismissNotice}>
              {L("知道了", "Dismiss")}
            </button>
          </div>
        </div>
      ) : null}

      {phase === "unsupported" ? (
        <div className="gov-banner warn" data-testid="governance-unsupported">
          <span className="gov-banner-title">
            {L("当前 Daemon 版本能力不足", "This Daemon version lacks required capabilities")}
          </span>
          <span className="gov-banner-detail">
            {L(
              "缺少 governance.* 方法，治理面板不可用；普通画布、运行与助手工作流不受影响。",
              "The governance.* methods are missing, so this panel is unavailable; the canvas, runs, and assistant workflows are unaffected.",
            )}
          </span>
          <div className="gov-banner-actions">
            <button type="button" className="btn small" onClick={onRefresh}>
              {L("重新检测", "Check Again")}
            </button>
          </div>
        </div>
      ) : null}

      {failure ? (
        <div
          className={`gov-banner ${failure.kind === "offline" || failure.kind === "conflict" ? "warn" : "error"}`}
          data-testid="governance-failure"
        >
          <span className="gov-banner-title">{failure.title}</span>
          <span className="gov-banner-detail">{failure.detail}</span>
          <span className="gov-banner-recovery">{failure.recovery}</span>
          {failure.field ? (
            <span className="gov-mono">{L("字段：", "Field: ")}{failure.field}</span>
          ) : null}
          <div className="gov-banner-actions">
            <button type="button" className="btn small" onClick={onRefresh}>
              {L("重新加载", "Reload")}
            </button>
            {hasLastActionKey ? (
              <button type="button" className="btn small ghost" onClick={onRecheck}>
                {L("核对动作状态", "Re-check Action State")}
              </button>
            ) : null}
            {failure.kind === "not_found" ? (
              <button type="button" className="btn small ghost" onClick={onBackToList}>
                {L("回到任务列表", "Back to Task List")}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}
