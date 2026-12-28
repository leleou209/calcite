/**
 * Wave E · 三级行为分解条（Goal → Plan 计划书/多组表 → Step）+ `wait / hook` 多头监听等待态视图。
 */
import { useEffect, useState } from "react";
import { UiIcon } from "../../components/icons.tsx";
import type { AssistantGoalView, AssistantWaitHookKindView } from "./assistant-agents-api.ts";

export interface AssistantGoalStripProps {
  goal: AssistantGoalView;
  hasActiveGraph: boolean;
  streaming: boolean;
  L: (zh: string, en: string) => string;
  onControl: (action: "pause" | "resume" | "stop" | "clear" | "approve" | "wake") => void;
  onContinueGoal: (goal: AssistantGoalView) => void;
  onApprovePlan?: (goal: AssistantGoalView) => void;
  onRevisePlan?: (goal: AssistantGoalView) => void;
  onEscalateToMission?: (goal: AssistantGoalView) => void;
}

function formatHookKindLabel(kind: AssistantWaitHookKindView, L: (zh: string, en: string) => string): string {
  switch (kind) {
    case "file_change":
      return L("文件", "File");
    case "run_status":
      return L("产线", "Run");
    case "subagent_done":
      return L("子智能体", "Subagent");
    case "terminal_output":
      return L("终端", "Terminal");
    case "trigger_fired":
      return L("触发器", "Trigger");
    case "http_health":
      return L("本机端口", "HTTP");
  }
}

export function AssistantGoalStrip(props: AssistantGoalStripProps) {
  const { goal, hasActiveGraph, streaming, L } = props;
  const [expanded, setExpanded] = useState(true);
  const [planDocOpen, setPlanDocOpen] = useState(false);
  const [toggledPlanIds, setToggledPlanIds] = useState<Record<string, boolean>>({});
  const [nowTs, setNowTs] = useState(() => Date.now());
  const isWaiting = goal.status === "waiting" || Boolean(goal.waiting);

  useEffect(() => {
    if (!isWaiting || !goal.waiting) return;
    setNowTs(Date.now());
    const timer = window.setInterval(() => setNowTs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isWaiting, goal.waiting?.deadlineAt]);

  const isReadonlyPlan =
    (goal.kind ?? "goal") === "plan" || goal.status === "planning" || goal.status === "awaiting_approval";
  const plans = goal.plans ?? [];
  const allSteps = plans.length > 0 ? plans.flatMap((p) => p.steps) : goal.steps;
  const doneSteps = allSteps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const totalSteps = allSteps.length;
  const donePlans = plans.filter((p) => p.status === "done" || p.status === "skipped").length;
  const totalPlans = plans.length;
  const pct = isReadonlyPlan
    ? 0
    : totalSteps > 0
      ? Math.round((doneSteps / totalSteps) * 100)
      : goal.status === "completed"
        ? 100
        : 0;

  const remainingSec = goal.waiting ? Math.max(0, Math.ceil((goal.waiting.deadlineAt - nowTs) / 1000)) : 0;

  const statusText = isReadonlyPlan
    ? goal.status === "planning"
      ? L("计划书编写中", "Planning")
      : L("计划书待确认", "Plan Ready")
    : goal.status === "waiting"
      ? L(`监听等待 ${remainingSec}s`, `Waiting ${remainingSec}s`)
      : goal.status === "running"
        ? L("推进中", "Running")
        : goal.status === "completed"
          ? L("已达标完成", "Completed")
          : goal.status === "paused"
            ? L("已暂停待续", "Paused")
            : goal.status === "stopped"
              ? L("已停止", "Stopped")
              : L("执行异常", "Failed");

  const isPlanOpen = (planId: string, status: string): boolean => {
    if (planId in toggledPlanIds) return Boolean(toggledPlanIds[planId]);
    if (totalSteps <= 8) return true;
    return status === "in_progress" || status === "failed" || isReadonlyPlan;
  };

  const togglePlan = (planId: string, currentlyOpen: boolean): void => {
    setToggledPlanIds((prev) => ({ ...prev, [planId]: !currentlyOpen }));
  };

  return (
    <section
      className={`assistant-goal-strip is-${goal.status}${isReadonlyPlan ? " is-plan" : " is-goal"}`}
      data-testid="assistant-goal-strip"
      data-goal-kind={isReadonlyPlan ? "plan" : "goal"}
    >
      <div className="assistant-goal-head">
        <button
          type="button"
          className="assistant-goal-toggle"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
        >
          <UiIcon name={isReadonlyPlan ? "clipboard-list" : "target"} size={12} />
          <span className={`assistant-goal-kind-tag ${isReadonlyPlan ? "is-plan" : "is-goal"}`}>
            {isReadonlyPlan ? L("计划书", "Plan") : "Goal"}
          </span>
          <strong className="assistant-goal-title" title={goal.objective}>
            {goal.objective}
          </strong>
          <span className={`assistant-goal-badge is-${goal.status}`}>{statusText}</span>
          {!isReadonlyPlan && goal.maxRounds > 1 && (
            <span className="assistant-goal-round mono">
              {L(`第 ${goal.round}/${goal.maxRounds} 轮`, `R${goal.round}/${goal.maxRounds}`)}
            </span>
          )}
          {totalPlans > 0 ? (
            <span className="assistant-goal-count mono">
              {`P${donePlans}/${totalPlans} · S${doneSteps}/${totalSteps}`}
            </span>
          ) : (
            totalSteps > 0 && (
              <span className="assistant-goal-count mono">
                {isReadonlyPlan ? L(`${totalSteps} 步`, `${totalSteps} steps`) : `${doneSteps}/${totalSteps}`}
              </span>
            )
          )}
          <UiIcon name={expanded ? "chevron-up" : "chevron-down"} size={11} />
        </button>

        <div className="assistant-goal-actions">
          {goal.planDoc && (
            <button
              type="button"
              className={`btn tiny${planDocOpen ? " active" : ""}`}
              data-testid="goal-plan-doc-toggle"
              onClick={() => setPlanDocOpen((v) => !v)}
            >
              {planDocOpen ? L("收起计划书", "Hide Doc") : L("计划书", "Plan Doc")}
            </button>
          )}
          {isReadonlyPlan ? (
            <>
              <button
                type="button"
                className="btn tiny primary"
                data-testid="plan-approve-btn"
                disabled={streaming || goal.status === "planning"}
                onClick={() => (props.onApprovePlan ? props.onApprovePlan(goal) : props.onControl("approve"))}
              >
                {L("按计划开始推进", "Start Plan")}
              </button>
              {props.onRevisePlan && (
                <button
                  type="button"
                  className="btn tiny"
                  data-testid="plan-revise-btn"
                  disabled={streaming}
                  onClick={() => props.onRevisePlan?.(goal)}
                >
                  {L("修订", "Revise")}
                </button>
              )}
            </>
          ) : (
            <>
              {isWaiting && (
                <button
                  type="button"
                  className="btn tiny primary"
                  data-testid="goal-wake-btn"
                  title={L("提前结束定时/Hook 等待，立即唤醒 AI 助手继续推进", "Wake AI immediately without aborting turn")}
                  onClick={() => props.onControl("wake")}
                >
                  {L("立即唤醒", "Wake Now")}
                </button>
              )}
              {(goal.status === "running" || goal.status === "waiting") && (
                <>
                  <button
                    type="button"
                    className="btn tiny"
                    data-testid="goal-pause-btn"
                    onClick={() => props.onControl("pause")}
                  >
                    {L("暂停", "Pause")}
                  </button>
                  <button
                    type="button"
                    className="btn tiny danger"
                    data-testid="goal-stop-btn"
                    onClick={() => props.onControl("stop")}
                  >
                    {L("停止", "Stop")}
                  </button>
                </>
              )}
              {(goal.status === "paused" || goal.status === "stopped" || goal.status === "failed") && (
                <button
                  type="button"
                  className="btn tiny primary"
                  data-testid="goal-resume-btn"
                  disabled={streaming}
                  onClick={() => props.onContinueGoal(goal)}
                >
                  {L("继续推进", "Resume")}
                </button>
              )}
              {hasActiveGraph && props.onEscalateToMission && goal.status !== "completed" && (
                <button
                  type="button"
                  className="btn tiny"
                  data-testid="goal-escalate-mission-btn"
                  title={L("升格为指挥部多步治理单（带 Worktree 隔离）", "Escalate to Mission Room order")}
                  onClick={() => props.onEscalateToMission?.(goal)}
                >
                  <UiIcon name="workflow" size={11} />
                  <span>{L("升格指挥部", "Mission")}</span>
                </button>
              )}
            </>
          )}
          <button
            type="button"
            className="icon-btn lite"
            data-testid="goal-clear-btn"
            aria-label={L("关闭目标条", "Dismiss goal")}
            onClick={() => props.onControl("clear")}
          >
            <UiIcon name="close" size={11} />
          </button>
        </div>
      </div>

      {!isReadonlyPlan && (
        <div className="assistant-goal-progress-track" aria-hidden="true">
          <div className="assistant-goal-progress-fill" style={{ width: `${pct}%` }} />
        </div>
      )}

      {expanded && goal.waiting && (
        <div className="assistant-goal-waiting-banner" data-testid="goal-waiting-banner">
          <div className="assistant-goal-waiting-head">
            <span className="assistant-goal-dot is-in_progress" aria-hidden="true" />
            <span className="assistant-goal-waiting-reason">{goal.waiting.reason}</span>
            <span className="assistant-goal-waiting-meta mono">
              {L(
                `${goal.waiting.mode === "any" ? "任一命中唤醒" : "全部命中唤醒"} · 剩 ${remainingSec}s`,
                `${goal.waiting.mode === "any" ? "Wake on any" : "Wake on all"} · ${remainingSec}s`,
              )}
            </span>
          </div>
          {goal.waiting.hooks.length > 0 && (
            <div className="assistant-goal-hook-chips">
              {goal.waiting.hooks.map((hk) => (
                <span key={hk.hookId} className={`assistant-goal-hook-chip is-${hk.status}`} title={hk.detail || hk.target}>
                  <span className={`assistant-goal-dot is-${hk.status === "triggered" ? "done" : "in_progress"}`} aria-hidden="true" />
                  <span className="mono">{formatHookKindLabel(hk.kind, L)}</span>
                  <span>{hk.label}</span>
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {expanded && planDocOpen && goal.planDoc && (
        <div className="assistant-goal-plandoc" data-testid="goal-plan-doc-body">
          <div className="assistant-goal-plandoc-label">{L("计划书与需求解析说明", "Plan Book & Requirement Analysis")}</div>
          <pre className="assistant-goal-plandoc-pre">{goal.planDoc}</pre>
        </div>
      )}

      {expanded && totalPlans > 0 && (
        <div className="assistant-goal-plans" data-testid="assistant-goal-plans">
          {plans.map((plan, pIdx) => {
            const pDone = plan.steps.filter((s) => s.status === "done" || s.status === "skipped").length;
            const open = isPlanOpen(plan.id, plan.status);
            return (
              <div key={plan.id} className={`assistant-goal-plan-group is-${plan.status}`} data-testid={`assistant-goal-plan-${plan.id}`}>
                <button
                  type="button"
                  className="assistant-goal-plan-head"
                  aria-expanded={open}
                  onClick={() => togglePlan(plan.id, open)}
                >
                  <UiIcon name={open ? "chevron-down" : "chevron-right"} size={10} />
                  <span className={`assistant-goal-dot is-${plan.status}`} aria-hidden="true" />
                  <span className="assistant-goal-plan-tag mono">{`P${pIdx + 1}`}</span>
                  <span className="assistant-goal-plan-title" title={plan.outcome || plan.title}>
                    {plan.title}
                  </span>
                  <span className="assistant-goal-plan-count mono">{`${pDone}/${plan.steps.length}`}</span>
                </button>
                {open && plan.steps.length > 0 && (
                  <div className="assistant-goal-plan-steps" data-testid="assistant-goal-steps">
                    {plan.steps.map((st) => (
                      <div key={st.id} className={`assistant-goal-step is-${st.status}`}>
                        <span className={`assistant-goal-dot is-${st.status}`} aria-hidden="true" />
                        <span className="assistant-goal-step-title">{st.title}</span>
                        {st.note && <span className="assistant-goal-step-note">{st.note}</span>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {expanded && totalPlans === 0 && goal.steps.length > 0 && (
        <div className="assistant-goal-steps" data-testid="assistant-goal-steps">
          {goal.steps.map((st, idx) => (
            <div key={st.id} className={`assistant-goal-step is-${st.status}`}>
              <span className={`assistant-goal-dot is-${st.status}`} aria-hidden="true" />
              <span className="assistant-goal-step-title">
                {isReadonlyPlan ? `${idx + 1}. ${st.title}` : st.title}
              </span>
              {st.note && <span className="assistant-goal-step-note">{st.note}</span>}
            </div>
          ))}
        </div>
      )}
      {expanded && !goal.waiting && goal.lastWakeup && (
        <div className="assistant-goal-summary">{goal.lastWakeup.summary}</div>
      )}
      {expanded && goal.summary && <div className="assistant-goal-summary">{goal.summary}</div>}
    </section>
  );
}
