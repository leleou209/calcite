/**
 * U06 assistant —— 会话区右上角伸展 HUD 概览条（会话指标 / Goal·Plan 历史 / 请求与变更记录）。
 */
import { UiIcon } from "../../components/icons.tsx";
import type { LocaleId } from "../../lib/i18n.ts";
import { formatAssistantToolName } from "./assistant-formatters.ts";
import type {
  AssistantChangeHistory,
  AssistantGoalHistory,
  AssistantSessionMetrics,
} from "./hud-helpers.ts";

export interface AssistantHudStripProps {
  locale: LocaleId;
  L: (zh: string, en: string) => string;
  hudOpen: boolean;
  hudExpanded: { metrics: boolean; goals: boolean; changes: boolean };
  sessionMetrics: AssistantSessionMetrics;
  goalHistory: AssistantGoalHistory;
  changeHistory: AssistantChangeHistory;
  onToggleOpen: () => void;
  onToggleSection: (section: "metrics" | "goals" | "changes") => void;
  onQuickSlash?: (prefix: string) => void;
}

export function AssistantHudStrip(props: AssistantHudStripProps) {
  const { locale, L, hudOpen, hudExpanded, sessionMetrics, goalHistory, changeHistory } = props;
  return (
    <>
      <button
        type="button"
        className={`assistant-hud-trigger ${hudOpen ? "open" : ""}`}
        data-testid="assistant-hud-toggle-btn"
        title={L("伸展菜单：会话指标 / 目标计划 / 变更记录", "Expand HUD: Metrics / Goals / Changes")}
        aria-expanded={hudOpen}
        onClick={props.onToggleOpen}
      >
        <UiIcon name={hudOpen ? "close" : "panel-right"} size={11} />
        <span>{hudOpen ? L("收起", "Close") : L("概览", "HUD")}</span>
      </button>

      {hudOpen && (
        <aside className="assistant-hud-panel" data-testid="assistant-hud-panel" aria-label={L("会话伸展菜单", "Assistant Session HUD")}>
          <div className="assistant-hud-section" data-testid="assistant-hud-metrics">
            <button
              type="button"
              className="assistant-hud-section-head"
              aria-expanded={hudExpanded.metrics}
              onClick={() => props.onToggleSection("metrics")}
            >
              <UiIcon name="gauge" size={12} />
              <span style={{ flex: 1 }}>{L("会话指标与上下文", "Session Metrics")}</span>
              <span className="mono subtle" style={{ fontSize: 9.5 }}>
                {L(`${sessionMetrics.messageCount} 条`, `${sessionMetrics.messageCount} msgs`)}
              </span>
              <UiIcon name={hudExpanded.metrics ? "chevron-up" : "chevron-down"} size={10} />
            </button>
            {!hudExpanded.metrics ? (
              <div className="assistant-hud-section-preview mono">
                {L(
                  `${sessionMetrics.messageCount} 条 · ~${sessionMetrics.estimatedContextTokens} tok${sessionMetrics.cacheHitRate !== null ? ` · 缓存 ${Math.round(sessionMetrics.cacheHitRate * 100)}%` : ""}`,
                  `${sessionMetrics.messageCount} msgs · ~${sessionMetrics.estimatedContextTokens} tok${sessionMetrics.cacheHitRate !== null ? ` · Cache ${Math.round(sessionMetrics.cacheHitRate * 100)}%` : ""}`,
                )}
              </div>
            ) : (
              <div className="assistant-hud-section-body">
                <div className="assistant-hud-metrics-grid">
                  <div className="assistant-hud-metric-cell">
                    <span>{L("会话消息数", "Messages")}</span>
                    <strong>{sessionMetrics.messageCount} ({sessionMetrics.userMessageCount}/{sessionMetrics.assistantMessageCount})</strong>
                  </div>
                  <div className="assistant-hud-metric-cell">
                    <span>{L("估算上下文", "Context Est.")}</span>
                    <strong>~{sessionMetrics.estimatedContextTokens} tok</strong>
                  </div>
                  <div className="assistant-hud-metric-cell">
                    <span>{L("缓存命中率", "Cache Hit Rate")}</span>
                    <strong>
                      {sessionMetrics.cacheHitRate !== null
                        ? `${Math.round(sessionMetrics.cacheHitRate * 100)}%`
                        : L("暂无运行统计", "N/A")}
                    </strong>
                  </div>
                  <div className="assistant-hud-metric-cell">
                    <span>{L("会话开始时间", "Started At")}</span>
                    <strong>
                      {sessionMetrics.startedAt
                        ? new Date(sessionMetrics.startedAt).toLocaleTimeString(locale === "en-US" ? "en-US" : "zh-CN", { hour: "2-digit", minute: "2-digit" })
                        : "—"}
                    </strong>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="assistant-hud-section" data-testid="assistant-hud-goals">
            <button
              type="button"
              className="assistant-hud-section-head"
              aria-expanded={hudExpanded.goals}
              onClick={() => props.onToggleSection("goals")}
            >
              <UiIcon name="target" size={12} />
              <span style={{ flex: 1 }}>{L("Goal / Plan / Step 进度", "Goal / Plan / Step")}</span>
              <span className="mono subtle" style={{ fontSize: 9.5 }}>
                {goalHistory.activeSummary && goalHistory.activeSummary.planTotalCount > 0
                  ? `P${goalHistory.activeSummary.planDoneCount}/${goalHistory.activeSummary.planTotalCount} · S${goalHistory.activeSummary.doneCount}/${goalHistory.activeSummary.totalCount}`
                  : goalHistory.activeSummary && goalHistory.activeSummary.totalCount > 0
                    ? `${goalHistory.activeSummary.doneCount}/${goalHistory.activeSummary.totalCount}`
                    : `${goalHistory.doneCount}/${goalHistory.totalCount}`}
              </span>
              <UiIcon name={hudExpanded.goals ? "chevron-up" : "chevron-down"} size={10} />
            </button>
            {!hudExpanded.goals ? (
              <div className="assistant-hud-section-preview">
                {goalHistory.activeSummary
                  ? `${goalHistory.activeSummary.kind === "plan" ? L("预规划", "Plan") : "Goal"} · ${goalHistory.activeSummary.objective}`
                  : goalHistory.latest
                    ? `${goalHistory.latest.badge ? `[${goalHistory.latest.badge}] ` : ""}${goalHistory.latest.text}`
                    : L("普通对话 · 进入多步任务后自动建立 Goal → Plan → Step", "Chat only · 3-tier Goal → Plan → Step starts on multi-step tasks")}
              </div>
            ) : (
              <div className="assistant-hud-section-body">
                {goalHistory.activeSummary && (
                  <div className="assistant-hud-goal-tree" data-testid="assistant-hud-goal-tree">
                    <div className="assistant-hud-goal-active" data-testid="assistant-hud-goal-active">
                      <span className={`assistant-hud-kind-badge is-${goalHistory.activeSummary.kind}`}>
                        {goalHistory.activeSummary.kind === "plan" ? L("计划书", "Plan") : "Goal"}
                      </span>
                      <strong style={{ flex: 1, minWidth: 0, wordBreak: "break-word" }}>
                        {goalHistory.activeSummary.objective}
                      </strong>
                    </div>
                    {goalHistory.activeSummary.waitingReason && (
                      <div className="assistant-hud-waiting-note" data-testid="assistant-hud-waiting-note">
                        <span className="assistant-hud-dot active" aria-hidden="true" />
                        <span>
                          {L(
                            `监听等待中（${goalHistory.activeSummary.waitingHookCount ?? 0} 个 Hook）：${goalHistory.activeSummary.waitingReason}`,
                            `Waiting (${goalHistory.activeSummary.waitingHookCount ?? 0} hooks): ${goalHistory.activeSummary.waitingReason}`,
                          )}
                        </span>
                      </div>
                    )}
                    {goalHistory.activeSummary.planDoc && (
                      <div className="assistant-hud-plandoc-excerpt" data-testid="assistant-hud-plandoc-excerpt">
                        {goalHistory.activeSummary.planDoc.length > 160
                          ? `${goalHistory.activeSummary.planDoc.slice(0, 160)}…`
                          : goalHistory.activeSummary.planDoc}
                      </div>
                    )}
                    {goalHistory.activeSummary.plans.length > 0 ? (
                      <div className="assistant-hud-tree-plans">
                        {goalHistory.activeSummary.plans.map((plan, pIdx) => (
                          <div key={plan.id} className="assistant-hud-tree-plan" data-testid="assistant-hud-plan-node">
                            <div className="assistant-hud-tree-plan-head">
                              <span className={`assistant-hud-dot ${plan.status}`} aria-hidden="true" />
                              <span className="assistant-hud-kind-badge is-plan">{`P${pIdx + 1}`}</span>
                              <span className="assistant-hud-tree-plan-title">{plan.title}</span>
                              <span className="mono subtle" style={{ fontSize: 9 }}>
                                {`${plan.doneCount}/${plan.totalCount}`}
                              </span>
                            </div>
                            {plan.steps.length > 0 && (
                              <div className="assistant-hud-tree-steps">
                                {plan.steps.map((st) => (
                                  <div key={st.id} className="assistant-hud-tree-step" data-testid="assistant-hud-step-node">
                                    <span className={`assistant-hud-dot ${st.status}`} aria-hidden="true" />
                                    <span className={`assistant-hud-tree-step-title is-${st.status}`}>{st.title}</span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : (
                      goalHistory.activeSummary.flatSteps.length > 0 && (
                        <div className="assistant-hud-tree-steps">
                          {goalHistory.activeSummary.flatSteps.map((st) => (
                            <div key={st.id} className="assistant-hud-tree-step" data-testid="assistant-hud-step-node">
                              <span className={`assistant-hud-dot ${st.status}`} aria-hidden="true" />
                              <span className={`assistant-hud-tree-step-title is-${st.status}`}>{st.title}</span>
                            </div>
                          ))}
                        </div>
                      )
                    )}
                  </div>
                )}

                {goalHistory.historyItems.length > 0 && (
                  <>
                    {goalHistory.activeSummary && (
                      <div className="assistant-hud-subhead">{L("历史 Goal 与治理记录", "Past Goals & Orders")}</div>
                    )}
                    {[...goalHistory.historyItems].reverse().map((item) => (
                      <div key={item.id} className="assistant-hud-list-row">
                        <span className={`assistant-hud-dot ${item.status}`} aria-hidden="true" />
                        {item.badge && (
                          <span className={`assistant-hud-kind-badge is-${item.kind}`}>{item.badge}</span>
                        )}
                        <span style={{ flex: 1, minWidth: 0, wordBreak: "break-word" }}>{item.text}</span>
                      </div>
                    ))}
                  </>
                )}

                {!goalHistory.activeSummary && goalHistory.historyItems.length === 0 && (
                  <div className="assistant-hud-empty-goals">
                    <span className="hint" style={{ margin: 0 }}>
                      {L(
                        "仅展示结构化 Goal → Plan → Step 分解树与治理单，不把普通对话、追问或纠偏误算为目标。",
                        "Displays structured Goal → Plan → Step trees and governance orders only—never casual chat.",
                      )}
                    </span>
                    {props.onQuickSlash && (
                      <div className="assistant-hud-empty-actions">
                        <button
                          type="button"
                          className="btn tiny"
                          data-testid="hud-quick-plan-btn"
                          onClick={() => {
                            props.onQuickSlash?.("/plan ");
                            props.onToggleOpen();
                          }}
                        >
                          {L("+ 发起 /plan 预规划", "+ Start /plan")}
                        </button>
                        <button
                          type="button"
                          className="btn tiny"
                          data-testid="hud-quick-goal-btn"
                          onClick={() => {
                            props.onQuickSlash?.("/goal ");
                            props.onToggleOpen();
                          }}
                        >
                          {L("+ 发起 /goal 自治目标", "+ Start /goal")}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="assistant-hud-section" data-testid="assistant-hud-changes">
            <button
              type="button"
              className="assistant-hud-section-head"
              aria-expanded={hudExpanded.changes}
              onClick={() => props.onToggleSection("changes")}
            >
              <UiIcon name="clipboard-list" size={12} />
              <span style={{ flex: 1 }}>{L("请求与变更记录", "Requests & Changes")}</span>
              <span className="mono subtle" style={{ fontSize: 9.5 }}>
                {changeHistory.items.length}
              </span>
              <UiIcon name={hudExpanded.changes ? "chevron-up" : "chevron-down"} size={10} />
            </button>
            {!hudExpanded.changes ? (
              <div className="assistant-hud-section-preview">
                {changeHistory.latest
                  ? `${changeHistory.latest.kind === "proposal" ? changeHistory.latest.detail : `${formatAssistantToolName(changeHistory.latest.title)} · ${changeHistory.latest.detail}`}`
                  : L("暂无改图提案或变更记录", "No proposals or changes yet")}
              </div>
            ) : (
              <div className="assistant-hud-section-body">
                {changeHistory.items.length === 0 ? (
                  <span className="hint" style={{ margin: 0 }}>{L("本会话尚未产生画布变更或治理请求。", "No canvas mutations or governance requests yet.")}</span>
                ) : (
                  [...changeHistory.items].reverse().map((rec) => (
                    <div key={rec.id} className="assistant-hud-list-row">
                      <span className={`assistant-hud-dot ${rec.status}`} aria-hidden="true" />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 600 }}>
                          {rec.kind === "proposal" ? rec.title : formatAssistantToolName(rec.title)}
                        </div>
                        <div className="mono subtle" style={{ fontSize: 9 }}>{rec.detail}</div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </aside>
      )}
    </>
  );
}
