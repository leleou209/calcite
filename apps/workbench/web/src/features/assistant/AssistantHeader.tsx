/**
 * U06 assistant —— 顶栏标题、待确认提案徽章、会话管理/新建/关闭操作按钮。
 */
import { IconClose, IconPlus, IconSpark, UiIcon } from "../../components/icons.tsx";
import { RightDockModeSlider, type RightDockMode } from "../../components/RightDockModeSlider.tsx";
import type { LocaleId } from "../../lib/i18n.ts";

export interface AssistantHeaderProps {
  locale: LocaleId;
  L: (zh: string, en: string) => string;
  dockMode?: RightDockMode;
  onSwitchDockMode?: (mode: RightDockMode) => void;
  legacyMode: boolean;
  pendingProposalCount: number;
  threadsPopoverOpen: boolean;
  vaultPanelOpen?: boolean;
  hasActiveGraph: boolean;
  projectName?: string;
  activeGraphName?: string | null;
  activeBranchName?: string | null;
  activeThreadTitle?: string | null;
  onToggleVault?: () => void;
  onToggleThreads: () => void;
  onNewThread: () => void;
  onClose?: () => void;
}

export function AssistantHeader(props: AssistantHeaderProps) {
  const {
    locale,
    L,
    legacyMode,
    pendingProposalCount,
    threadsPopoverOpen,
    hasActiveGraph,
    projectName,
    activeGraphName,
    activeBranchName,
    activeThreadTitle,
  } = props;
  const trimmedProject = projectName?.trim() || "";
  const pipelineLabel = hasActiveGraph && activeGraphName ? activeGraphName : L("未选产线", "No Pipeline");
  const branchLabel = hasActiveGraph && activeBranchName?.trim() ? activeBranchName.trim() : null;
  const scopeTitle = [
    trimmedProject,
    pipelineLabel,
    branchLabel,
  ].filter(Boolean).join(" / ");

  return (
    <>
      <header className="assistant-head assistant-head-compact">
        <div className="assistant-title">
          {props.onSwitchDockMode ? (
            <>
              {props.dockMode !== "governance" && (
                <RightDockModeSlider mode={props.dockMode ?? "assistant"} onChange={props.onSwitchDockMode} />
              )}
              {legacyMode && (
                <div style={{ minWidth: 0 }}>
                  <span className="mono assistant-head-subtitle">
                    {L("兼容模式 · copilot.propose", "Legacy · copilot.propose")}
                  </span>
                </div>
              )}
            </>
          ) : (
            <>
              <span className="ai-avatar"><IconSpark size={14} /></span>
              <div style={{ minWidth: 0 }}>
                <b>{L("AI 助手", "AI Assistant")}</b>
                {legacyMode && (
                  <span className="mono assistant-head-subtitle">
                    {L("兼容模式 · copilot.propose", "Legacy · copilot.propose")}
                  </span>
                )}
              </div>
            </>
          )}
          {pendingProposalCount > 0 && (
            <span className="assistant-pending-chip" data-testid="assistant-pending-proposals">
              {locale === "en-US" ? `Pending ${pendingProposalCount}` : <>待确认 {pendingProposalCount}</>}
            </span>
          )}
        </div>
        <div className="assistant-head-actions">
          {!legacyMode && props.onToggleVault && (
            <button
              type="button"
              className={`icon-btn lite ${props.vaultPanelOpen ? "active" : ""}`}
              data-testid="assistant-vault-popover-btn"
              title={L("助手记忆库与全局密钥库", "Assistant Memory & Global Secret Vault")}
              aria-label={L("助手记忆库与全局密钥库", "Assistant Memory & Global Secret Vault")}
              onClick={props.onToggleVault}
            >
              <UiIcon name="key" size={14} />
            </button>
          )}
          {!legacyMode && (
            <button
              type="button"
              className={`icon-btn lite ${threadsPopoverOpen ? "active" : ""}`}
              data-testid="assistant-threads-popover-btn"
              title={L("会话记录管理", "Manage Threads")}
              aria-label={L("会话记录管理", "Manage Threads")}
              onClick={props.onToggleThreads}
            >
              <UiIcon name="history" size={14} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn lite"
            title={L("新建会话", "New Thread")}
            onClick={props.onNewThread}
          >
            <IconPlus size={15} />
          </button>
          {props.onClose && (
            <button
              type="button"
              className="icon-btn lite"
              title={L("关闭 AI 助手抽屉", "Close AI Assistant Drawer")}
              aria-label={L("关闭 AI 助手抽屉", "Close AI Assistant Drawer")}
              onClick={props.onClose}
            >
              <IconClose size={15} />
            </button>
          )}
        </div>
      </header>
      <div className="right-dock-scope-bar" data-testid="assistant-scope-bar">
        <span className="right-dock-scope-path" title={scopeTitle}>
          <UiIcon name="folder" size={11} />
          {trimmedProject ? (
            <>
              <span className="right-dock-scope-project">{trimmedProject}</span>
              <span className="right-dock-scope-sep" aria-hidden="true">/</span>
            </>
          ) : null}
          <span className={`right-dock-scope-pipeline${hasActiveGraph && activeGraphName ? "" : " is-empty"}`}>
            {pipelineLabel}
          </span>
          {branchLabel ? (
            <span className="right-dock-scope-branch">· {branchLabel}</span>
          ) : null}
        </span>
        {!legacyMode && activeThreadTitle ? (
          <button
            type="button"
            className={`right-dock-scope-thread${threadsPopoverOpen ? " active" : ""}`}
            data-testid="assistant-scope-thread-btn"
            title={L(`切换会话：${activeThreadTitle}`, `Switch thread: ${activeThreadTitle}`)}
            onClick={props.onToggleThreads}
          >
            <span className="right-dock-scope-thread-label">{activeThreadTitle}</span>
          </button>
        ) : null}
      </div>
    </>
  );
}
