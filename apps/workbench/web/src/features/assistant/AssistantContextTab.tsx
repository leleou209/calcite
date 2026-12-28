/**
 * 右侧栏「上下文与提示词」子页签：三层阶梯收纳视图（所有编辑/填写表单统一收口到 AssistantContextModals）。
 *
 * 视觉梯度：
 * - Tier 1 · 上下文概览（总 Token、占比进度条、分项芯片、一键压缩）
 * - Tier 2 · 提示词分层栈（L1 工作区主提示词 → L2 当前会话专属提示词 → 生效拼装预览弹窗）
 * - Tier 3 · 会话记忆与策略（滚动摘要卡片、钉选常驻列表、单行窗口策略）
 */
import { useState } from "react";
import { UiIcon } from "../../components/icons.tsx";
import type {
  AssistantContextOverviewView,
  AssistantPinnedContextView,
  MainAssistantPromptView,
} from "./assistant-agents-api.ts";
import { AssistantContextModals, type ContextModalKind } from "./AssistantContextModals.tsx";
import { estimateTextTokens } from "./hud-helpers.ts";

export interface AssistantContextTabProps {
  L: (zh: string, en: string) => string;
  activeGraphId: string | null;
  activeGraphName?: string | null;
  activeThreadId: string | null;
  loading: boolean;
  overview: AssistantContextOverviewView | null;
  mainPrompt: MainAssistantPromptView | null;
  busyKey: string | null;
  onSaveMainPrompt: (prompt: string | null) => Promise<boolean>;
  onSaveThreadPrompt: (prompt: string | null) => Promise<boolean>;
  onCompact: (opts?: { customSummary?: string; reset?: boolean }) => Promise<boolean>;
  onSaveSettings: (settings: { keepRecentMessages: number; autoCompactThreshold: number }) => Promise<boolean>;
  onAddPinned: (item: AssistantPinnedContextView) => Promise<boolean>;
  onRemovePinned: (id: string) => Promise<boolean>;
  onCopyText?: (text: string) => void;
}

export function AssistantContextTab(props: AssistantContextTabProps) {
  const { L, activeGraphId, activeGraphName, activeThreadId, loading, overview, mainPrompt, busyKey } = props;
  const [activeModal, setActiveModal] = useState<ContextModalKind>(null);
  const [mainDraft, setMainDraft] = useState("");
  const [threadDraft, setThreadDraft] = useState("");
  const [summaryDraft, setSummaryDraft] = useState("");
  const [pinLabelDraft, setPinLabelDraft] = useState("");
  const [pinValueDraft, setPinValueDraft] = useState("");
  const [keepRecentDraft, setKeepRecentDraft] = useState(12);
  const [compactThresholdDraft, setCompactThresholdDraft] = useState(20);

  const hasThread = Boolean(activeGraphId && activeThreadId);
  const mainPromptText = mainPrompt?.prompt ?? "";
  const threadPromptText = overview?.threadCustomPrompt ?? "";
  const summaryText = overview?.rollingSummary?.text ?? "";

  const openMainPromptModal = () => {
    setMainDraft(mainPromptText);
    setActiveModal("main-prompt");
  };

  const openThreadPromptModal = () => {
    setThreadDraft(threadPromptText);
    setActiveModal("thread-prompt");
  };

  const openSummaryModal = () => {
    setSummaryDraft(summaryText);
    setActiveModal("summary");
  };

  const openAddPinModal = () => {
    setPinLabelDraft("");
    setPinValueDraft("");
    setActiveModal("add-pin");
  };

  const openPolicyModal = () => {
    setKeepRecentDraft(overview?.contextSettings.keepRecentMessages ?? 12);
    setCompactThresholdDraft(overview?.contextSettings.autoCompactThreshold ?? 20);
    setActiveModal("policy");
  };

  const submitMainPrompt = async () => {
    if (await props.onSaveMainPrompt(mainDraft)) setActiveModal(null);
  };

  const resetMainPrompt = async () => {
    if (await props.onSaveMainPrompt(null)) setActiveModal(null);
  };

  const submitThreadPrompt = async () => {
    if (await props.onSaveThreadPrompt(threadDraft)) setActiveModal(null);
  };

  const clearThreadPrompt = async () => {
    if (await props.onSaveThreadPrompt(null)) setActiveModal(null);
  };

  const submitSummary = async () => {
    if (await props.onCompact({ customSummary: summaryDraft })) setActiveModal(null);
  };

  const submitPin = async () => {
    if (!pinLabelDraft.trim()) return;
    const ok = await props.onAddPinned({
      id: `note:${Date.now()}`,
      kind: "note",
      label: pinLabelDraft.trim(),
      ...(pinValueDraft.trim() ? { value: pinValueDraft.trim() } : {}),
    });
    if (ok) setActiveModal(null);
  };

  const submitPinCurrentGraph = async () => {
    if (!activeGraphId || !activeGraphName) return;
    const ok = await props.onAddPinned({
      id: `graph:${activeGraphId}`,
      kind: "graph",
      label: activeGraphName,
      value: L(`当前聚焦产线 ${activeGraphName} (${activeGraphId})`, `Active graph ${activeGraphName} (${activeGraphId})`),
    });
    if (ok) setActiveModal(null);
  };

  const submitPolicy = async () => {
    const ok = await props.onSaveSettings({
      keepRecentMessages: keepRecentDraft,
      autoCompactThreshold: compactThresholdDraft,
    });
    if (ok) setActiveModal(null);
  };

  const totalTok = Math.max(1, overview?.tokens.total ?? estimateTextTokens(mainPromptText));
  const promptTok = overview?.tokens.prompt ?? estimateTextTokens(mainPromptText);
  const summaryTok = overview?.tokens.summary ?? 0;
  const pinnedTok = overview?.tokens.pinned ?? 0;
  const recentTok = Math.max(0, totalTok - promptTok - summaryTok - pinnedTok);
  const pct = (n: number) => `${Math.max(0, Math.min(100, Math.round((n / totalTok) * 100)))}%`;

  return (
    <div className="ctx-studio" data-testid="assistant-context-studio">
      {/* Tier 1 · 上下文概览 */}
      <section className="ctx-tier" data-testid="ctx-overview-section">
        <div className="ctx-overview-card">
          <div className="ctx-overview-top">
            <div className="ctx-overview-metric">
              <strong className="mono">~{overview ? overview.tokens.total : promptTok}</strong>
              <span>{L("估算总 Token", "Est. Total Tokens")}</span>
            </div>
            {hasThread && overview && (
              <button
                type="button"
                className="btn tiny primary"
                data-testid="ctx-compact-now-btn"
                disabled={busyKey === "ctx-compact"}
                onClick={() => void props.onCompact()}
              >
                <UiIcon name="layers" size={11} />
                <span>{L("一键压缩", "Compact")}</span>
              </button>
            )}
          </div>

          <div className="ctx-meter-bar" aria-hidden="true">
            <span className="ctx-meter-seg is-prompt" style={{ width: pct(promptTok) }} />
            <span className="ctx-meter-seg is-summary" style={{ width: pct(summaryTok) }} />
            <span className="ctx-meter-seg is-pinned" style={{ width: pct(pinnedTok) }} />
            <span className="ctx-meter-seg is-recent" style={{ width: pct(recentTok) }} />
          </div>

          <div className="ctx-overview-chips">
            <span className="ctx-stat-chip mono">
              <span className="ctx-stat-dot is-prompt" />
              {L("提示词", "Prompt")} <b>~{promptTok}</b>
            </span>
            {overview && (
              <>
                <span className="ctx-stat-chip mono">
                  <span className="ctx-stat-dot is-summary" />
                  {L("摘要", "Summary")} <b>~{summaryTok}</b>
                </span>
                <span className="ctx-stat-chip mono">
                  <span className="ctx-stat-dot is-pinned" />
                  {L("钉选", "Pinned")} <b>~{pinnedTok}</b>
                </span>
                <span className="ctx-stat-chip mono">
                  {L("消息", "Msgs")} <b>{overview.messageCount}/{overview.uncompactedCount}</b>
                </span>
              </>
            )}
          </div>
        </div>
      </section>

      {/* Tier 2 · 系统提示词分层 */}
      <section className="ctx-tier" data-testid="ctx-main-prompt-section">
        <div className="ctx-tier-head">
          <span className="ctx-tier-title">
            <UiIcon name="sparkles" size={11} />
            {L("系统提示词分层", "Prompt Stack")}
          </span>
          <span className="mono subtle">{L("由全局逐级叠加", "Layered override")}</span>
        </div>

        <div className="ctx-group-card">
          <div className="ctx-item-row">
            <div className="ctx-item-head">
              <div className="ctx-item-title-wrap">
                <span className="ctx-layer-tag mono">L1</span>
                <strong>{L("工作区主提示词", "Workspace Main Prompt")}</strong>
                <span className={`subagent-pill ${mainPrompt?.customized ? "is-accent" : ""}`}>
                  {mainPrompt?.customized ? L("已自定义", "Custom") : L("默认", "Default")}
                </span>
              </div>
              <button
                type="button"
                className="btn tiny"
                data-testid="ctx-main-prompt-edit-btn"
                onClick={openMainPromptModal}
              >
                <UiIcon name="edit" size={11} />
                <span>{L("编辑", "Edit")}</span>
              </button>
            </div>
            <p className="ctx-item-snippet mono">
              {mainPromptText || L("使用内置主助手系统提示词", "Using built-in main assistant prompt")}
            </p>
          </div>

          <div className="ctx-item-row" data-testid="ctx-thread-prompt-section">
            <div className="ctx-item-head">
              <div className="ctx-item-title-wrap">
                <span className="ctx-layer-tag mono">L2</span>
                <strong>{L("当前会话专属补充", "Thread Custom Prompt")}</strong>
                <span className={`subagent-pill ${threadPromptText.trim() ? "is-accent" : ""}`}>
                  {threadPromptText.trim()
                    ? `~${estimateTextTokens(threadPromptText)} tok`
                    : L("未设置", "Empty")}
                </span>
              </div>
              <button
                type="button"
                className="btn tiny ghost"
                data-testid="ctx-thread-prompt-edit-btn"
                disabled={!hasThread || !overview}
                onClick={openThreadPromptModal}
              >
                <UiIcon name={threadPromptText.trim() ? "edit" : "plus"} size={11} />
                <span>{threadPromptText.trim() ? L("编辑", "Edit") : L("补充", "Add")}</span>
              </button>
            </div>
            <p className={`ctx-item-snippet ${!threadPromptText.trim() ? "is-empty" : "mono"}`}>
              {!hasThread
                ? L("进入任意产线会话后，可为当前对话叠加临时提示词。", "Open a thread to add per-conversation instructions.")
                : threadPromptText.trim() || L("留空沿用 L1 工作区主提示词，点击「补充」弹窗填写。", "Inherits L1 workspace prompt; click Add to customize.")}
            </p>
          </div>

          {overview?.effectivePromptPreview && (
            <button
              type="button"
              className="ctx-group-foot-btn"
              data-testid="ctx-effective-preview-btn"
              onClick={() => setActiveModal("effective-preview")}
            >
              <span>
                <UiIcon name="eye" size={12} />
                {L("查看当前生效提示词拼装预览", "Preview Effective Prompt Stack")}
              </span>
              <span className="mono subtle">~{estimateTextTokens(overview.effectivePromptPreview)} tok</span>
            </button>
          )}
        </div>
      </section>

      {/* Tier 3 · 会话记忆与策略 */}
      {!hasThread ? (
        <div className="subagent-empty-hint">
          {L(
            "打开任意产线并进入助手会话后，可在此管理滚动摘要、钉选常驻上下文与自动压缩策略。",
            "Open a pipeline thread to manage rolling summary, pinned context, and retention policy.",
          )}
        </div>
      ) : loading && !overview ? (
        <p className="hint">{L("正在读取当前会话上下文…", "Loading thread context…")}</p>
      ) : overview ? (
        <section className="ctx-tier" data-testid="ctx-memory-section">
          <div className="ctx-tier-head">
            <span className="ctx-tier-title">
              <UiIcon name="database" size={11} />
              {L("会话记忆与策略", "Memory & Retention")}
            </span>
          </div>

          <div className="ctx-group-card">
            <div className="ctx-item-row" data-testid="ctx-summary-section">
              <div className="ctx-item-head">
                <div className="ctx-item-title-wrap">
                  <strong>{L("滚动上下文摘要", "Rolling Summary")}</strong>
                  <span className={`subagent-pill mono ${overview.rollingSummary ? "is-accent" : ""}`}>
                    {overview.rollingSummary
                      ? L(`覆盖 ${overview.rollingSummary.compactedCount} 条`, `${overview.rollingSummary.compactedCount} msgs`)
                      : L("未压缩", "None")}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn tiny ghost"
                  data-testid="ctx-summary-edit-btn"
                  onClick={openSummaryModal}
                >
                  <UiIcon name="edit" size={11} />
                  <span>{L("编辑", "Edit")}</span>
                </button>
              </div>
              <p className={`ctx-item-snippet ${!summaryText.trim() ? "is-empty" : "mono"}`}>
                {summaryText.trim() || L("尚无摘要；可点击上方「一键压缩」自动生成，或点击「编辑」手动填写。", "No summary yet. Click Compact or Edit to add notes.")}
              </p>
            </div>

            <div className="ctx-item-row" data-testid="ctx-pinned-section">
              <div className="ctx-item-head">
                <div className="ctx-item-title-wrap">
                  <strong>{L("钉选常驻上下文", "Pinned Context")}</strong>
                  <span className="subagent-pill mono">{overview.pinnedContext.length}</span>
                </div>
                <button
                  type="button"
                  className="btn tiny ghost"
                  data-testid="ctx-pin-open-btn"
                  onClick={openAddPinModal}
                >
                  <UiIcon name="plus" size={11} />
                  <span>{L("添加", "Add")}</span>
                </button>
              </div>
              {overview.pinnedContext.length > 0 ? (
                <div className="ctx-pinned-list">
                  {overview.pinnedContext.map((item) => (
                    <div key={item.id} className="ctx-pinned-row">
                      <span className="subagent-pill mono">{item.kind}</span>
                      <div className="ctx-pinned-copy">
                        <strong>{item.label}</strong>
                        {item.value && <small>{item.value}</small>}
                      </div>
                      <button
                        type="button"
                        className="icon-btn lite"
                        aria-label={L("移除钉选", "Unpin")}
                        onClick={() => void props.onRemovePinned(item.id)}
                      >
                        <UiIcon name="close" size={11} />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="ctx-item-snippet is-empty">
                  {L("暂无钉选要点，点击「添加」通过弹窗录入常驻约束或产线焦点。", "No pinned notes yet. Click Add to pin persistent rules.")}
                </p>
              )}
            </div>
          </div>

          <div className="ctx-policy-row" data-testid="ctx-policy-section">
            <div className="ctx-policy-copy">
              <strong>{L("窗口与自动压缩策略", "Window & Auto-Compact")}</strong>
              <span className="mono">
                {L(
                  `保留最近 ${overview.contextSettings.keepRecentMessages} 条 · 满 ${overview.contextSettings.autoCompactThreshold} 条自动压缩`,
                  `Keep ${overview.contextSettings.keepRecentMessages} recent · Compact at ${overview.contextSettings.autoCompactThreshold}`,
                )}
              </span>
            </div>
            <button
              type="button"
              className="btn tiny ghost"
              data-testid="ctx-policy-edit-btn"
              onClick={openPolicyModal}
            >
              <UiIcon name="sliders" size={11} />
              <span>{L("调整", "Tune")}</span>
            </button>
          </div>
        </section>
      ) : null}

      <AssistantContextModals
        L={L}
        activeModal={activeModal}
        onClose={() => setActiveModal(null)}
        activeGraphName={activeGraphName}
        overview={overview}
        mainPrompt={mainPrompt}
        busyKey={busyKey}
        mainDraft={mainDraft}
        onChangeMainDraft={setMainDraft}
        onSubmitMainPrompt={() => void submitMainPrompt()}
        onResetMainPrompt={() => void resetMainPrompt()}
        threadDraft={threadDraft}
        onChangeThreadDraft={setThreadDraft}
        onSubmitThreadPrompt={() => void submitThreadPrompt()}
        onClearThreadPrompt={() => void clearThreadPrompt()}
        summaryDraft={summaryDraft}
        onChangeSummaryDraft={setSummaryDraft}
        onSubmitSummary={() => void submitSummary()}
        onAutoCompact={async () => {
          if (await props.onCompact()) setActiveModal(null);
        }}
        onResetSummary={async () => {
          if (await props.onCompact({ reset: true })) setActiveModal(null);
        }}
        pinLabelDraft={pinLabelDraft}
        onChangePinLabelDraft={setPinLabelDraft}
        pinValueDraft={pinValueDraft}
        onChangePinValueDraft={setPinValueDraft}
        onSubmitPin={() => void submitPin()}
        onSubmitPinCurrentGraph={() => void submitPinCurrentGraph()}
        keepRecentDraft={keepRecentDraft}
        onChangeKeepRecentDraft={setKeepRecentDraft}
        compactThresholdDraft={compactThresholdDraft}
        onChangeCompactThresholdDraft={setCompactThresholdDraft}
        onSubmitPolicy={() => void submitPolicy()}
        onCopyText={props.onCopyText}
      />
    </div>
  );
}
