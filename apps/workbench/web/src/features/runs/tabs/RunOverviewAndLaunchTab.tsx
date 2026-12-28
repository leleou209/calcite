/**
 * U05 run launch form & RunRoomHub shell views.
 * Extracted from legacy `components/Pages.tsx` (Stage 4C).
 */
import { useEffect, useState } from "react";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { EnvironmentMonitorPanel } from "../../../components/EnvironmentMonitorPanel.tsx";
import { IconClose, IconRun } from "../../../components/icons.tsx";
import { MarkdownField } from "../../../components/MarkdownField.tsx";
import { pickLocale, readLocale, t, useLocale } from "../../../lib/i18n.ts";
import type { RunView } from "../../../types.ts";
import { localizeBranchName, type PageProps } from "../run-labels.ts";
import { Supervise } from "./RunApprovalsTab.tsx";
import { Artifacts } from "./RunArtifactsTab.tsx";
import { RunAndBranchCompare } from "./RunDiffTab.tsx";
import { RunHistory } from "./RunHistoryTab.tsx";

export function RunLaunch(props: PageProps & { embedded?: boolean; onStarted?: () => void }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const isLive = props.server.connection.mode === "live";
  const [goal, setGoal] = useState(
    isLive ? "" : pickLocale(readLocale(), "为 portcheck 补齐非法端口用例并跑通全部测试", "Add invalid port test cases for portcheck and pass all tests"),
  );
  const [budget, setBudget] = useState("");
  const [maxDurationSec, setMaxDurationSec] = useState("");
  const [startMode, setStartMode] = useState<"full" | "dirty_only" | "replay_from_node">("full");
  const [goalError, setGoalError] = useState<string | null>(null);
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [durationError, setDurationError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const start = async (): Promise<void> => {
    if (busy) return;
    const trimmedGoal = goal.trim();
    if (isLive && !trimmedGoal) {
      const msg = L("启动前请先填写运行目标", "Enter a run goal before launching");
      setGoalError(msg);
      props.interactionStore.notify(msg, "warn");
      return;
    }
    setGoalError(null);
    const trimmedBudget = budget.trim();
    let maxUsd = 0;
    if (trimmedBudget !== "") {
      const parsed = Number(trimmedBudget);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        const msg = L("预算上限必须是大于 0 的数字，或留空表示不限", "Budget limit must be greater than 0, or leave blank for unlimited");
        setBudgetError(msg);
        props.interactionStore.notify(msg, "warn");
        return;
      }
      maxUsd = parsed;
    }
    setBudgetError(null);
    const trimmedDuration = maxDurationSec.trim();
    let maxDurationMs: number | undefined;
    if (trimmedDuration !== "") {
      const parsedSec = Number(trimmedDuration);
      if (!Number.isFinite(parsedSec) || parsedSec <= 0) {
        const msg = L("时长上限必须是大于 0 的秒数，或留空表示不限", "Duration limit must be greater than 0 seconds, or leave blank for unlimited");
        setDurationError(msg);
        props.interactionStore.notify(msg, "warn");
        return;
      }
      maxDurationMs = Math.round(parsedSec * 1000);
    }
    setDurationError(null);
    setBusy(true);
    try {
      const selectedNodeUid = props.interactionStore.getSnapshot().selectedNodeUid;
      const target =
        startMode === "replay_from_node" && selectedNodeUid
          ? { mode: "replay_from_node", nodeUid: selectedNodeUid }
          : { mode: startMode === "replay_from_node" ? "full" : startMode };
      const res = await props.transport.rpc<{ runId: string }>("run.start", {
        graphId: props.server.activeGraphId,
        branchId: props.server.activeBranchId ?? "main",
        target,
        goal: { text: trimmedGoal, source: "user_supplied" },
        budget: { maxUsd, ...(maxDurationMs ? { maxDurationMs } : {}) },
      });
      const run = await props.transport.rpc<RunView>("run.view", { runId: res.runId });
      props.onRunStarted?.(run);
      props.onStarted?.();
      props.interactionStore.setSection("run", "live");
      props.interactionStore.notify(L(`运行已启动：${res.runId}`, `Run started: ${res.runId}`), "success");
    } catch (err) {
      props.interactionStore.notify((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  const activeBranchObj = props.server.branches.find((b) => b.id === props.server.activeBranchId);
  const activeBranchLabel = activeBranchObj ? localizeBranchName(activeBranchObj.name, activeBranchObj.id, locale) : props.server.activeBranchId;
  return (
    <div className={props.embedded ? "hub-body" : "page"}>
      {!props.embedded && (
        <header className="page-head hub-page-head">
          <div>
            <h1>{L("定制运行", "Custom Run")}</h1>
            <p>{L("选定产线与分支后启动；超出预算时会自动暂停等待确认。", "Launch on the active pipeline and branch; automatically pauses for approval if budget is exceeded.")}</p>
          </div>
        </header>
      )}
      <div className="launch-layout">
        <section className="paper-panel">
          <div className="field">
            <span>{L("目标", "Goal")}</span>
            <MarkdownField
              rows={4}
              testId="launch-goal-input"
              value={goal}
              onChange={(next) => {
                setGoal(next);
                if (goalError) setGoalError(null);
              }}
              placeholder={
                isLive
                  ? L("描述本次运行目标（必填）", "Describe the goal for this run (required)")
                  : L("例如：为 portcheck 补齐非法端口用例并跑通全部测试", "e.g., Add invalid port test cases for portcheck and pass all tests")
              }
            />
            {goalError && (
              <span role="alert" data-testid="launch-goal-error" style={{ color: "var(--red, #b3403a)", fontSize: 11, marginTop: 4 }}>
                {goalError}
              </span>
            )}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 10 }}>
            <label className="field" style={{ margin: 0 }}>
              <span>{L("预算上限（USD）", "Budget Limit (USD)")}</span>
              <input
                data-testid="launch-budget-input"
                value={budget}
                onChange={(e) => {
                  setBudget(e.target.value);
                  if (budgetError) setBudgetError(null);
                }}
                placeholder={L("留空表示不限预算", "Blank for unlimited")}
              />
              {budgetError && (
                <span role="alert" data-testid="launch-budget-error" style={{ color: "var(--red, #b3403a)", fontSize: 11, marginTop: 4 }}>
                  {budgetError}
                </span>
              )}
            </label>
            <label className="field" style={{ margin: 0 }}>
              <span>{L("时长上限（秒，可选）", "Duration Limit (sec, optional)")}</span>
              <input
                data-testid="launch-duration-input"
                value={maxDurationSec}
                onChange={(e) => {
                  setMaxDurationSec(e.target.value);
                  if (durationError) setDurationError(null);
                }}
                placeholder={L("留空表示不限时长，如 600", "Blank for unlimited, e.g. 600")}
              />
              {durationError && (
                <span role="alert" data-testid="launch-duration-error" style={{ color: "var(--red, #b3403a)", fontSize: 11, marginTop: 4 }}>
                  {durationError}
                </span>
              )}
            </label>
            <label className="field" style={{ margin: 0 }}>
              <span>{L("启动模式", "Launch Mode")}</span>
              <CalciteSelect
                testId="launch-mode-select"
                value={startMode}
                ariaLabel={L("选择启动模式", "Select launch mode")}
                onValueChange={(next) => setStartMode(next as "full" | "dirty_only" | "replay_from_node")}
                options={[
                  { value: "full", label: L("全量运行", "Full Run") },
                  { value: "dirty_only", label: L("仅重跑改动步骤", "Dirty Steps Only") },
                  { value: "replay_from_node", label: L("从选中步骤重跑下游", "Replay Downstream from Selected") },
                ]}
              />
            </label>
          </div>
          <div className="launch-meta">
            <span>
              {L("产线", "Pipeline")} <b>{props.server.topology?.name ?? props.server.activeGraphId}</b>
            </span>
            <span>
              {L("分支", "Branch")} <b>{activeBranchLabel}</b>
            </span>
            <span>
              {L("步骤数", "Steps")} <b>{props.server.topology ? Object.keys(props.server.topology.nodes).length : 0}</b>
            </span>
          </div>
          <button className="btn primary" data-testid="launch-start-btn" disabled={busy} onClick={() => void start()}>
            <IconRun size={13} /> {busy ? L("启动中…", "Starting…") : L("启动运行", "Start Run")}
          </button>
        </section>
        <section className="paper-panel muted-panel">
          <span className="eyebrow">{L("运行说明", "How Runs Work")}</span>
          <ul className="checklist">
            <li>{L("检查产线 → 识别改动步骤 → 生成局部运行计划", "Validates pipeline → detects dirty steps → builds execution plan")}</li>
            <li>{L("可写入文件的步骤在运行前自动备份工作区", "Auto-snapshots workspace before any write-capable step executes")}</li>
            <li>{L("验收打回时自动回流重做，不中断整次运行", "Reject verdicts automatically loop back for revision without aborting")}</li>
            <li>{L("遇到人工确认或超出预算时暂停，等待你的决定", "Pauses for your decision on human gates or budget caps")}</li>
          </ul>
        </section>
      </div>
    </div>
  );
}

/**
 * 「底部控制台」统一中心（Settings 风格子页签）：
 * 运行记录 ｜ 产物与证据 ｜ 运行对比 ｜ 人工审批
 * 右上角常驻「定制运行（目标/预算）」抽屉，让定制运行 100% 可达且不占独立顶栏位。
 */
export function RunRoomHub(props: PageProps & { activeSection: string; activeSubpage: string }) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const activeTab: "history" | "artifacts" | "diff" | "approvals" | "environments" =
    props.activeSection === "artifacts"
      ? "artifacts"
      : props.activeSection === "supervise"
        ? "approvals"
        : props.activeSection === "run" && props.activeSubpage === "diff"
          ? "diff"
          : props.activeSection === "run" && props.activeSubpage === "environments"
            ? "environments"
            : "history";

  const [customLaunchOpen, setCustomLaunchOpen] = useState<boolean>(
    () => props.activeSection === "run" && props.activeSubpage === "launch",
  );
  const [selectedArtifactRunId, setSelectedArtifactRunId] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (props.activeSection === "run" && props.activeSubpage === "launch") {
      setCustomLaunchOpen(true);
    }
  }, [props.activeSection, props.activeSubpage]);

  useEffect(() => {
    if (!customLaunchOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        setCustomLaunchOpen(false);
        if (props.activeSection === "run" && props.activeSubpage === "launch") {
          props.interactionStore.setSection("run", "history");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [customLaunchOpen, props.activeSection, props.activeSubpage, props.interactionStore]);

  const pendingCount = props.server.pendingGates.length;

  return (
    <div className="page" data-testid="run-room-hub">
      <header className="page-head hub-page-head">
        <div className="hub-head-top">
          <div>
            <h1>{L("底部控制台", "Bottom Console")}</h1>
            <p>{t("runRoom.hubDesc", locale)}</p>
          </div>
        </div>
        <div className="hub-head-bar">
          <div className="seg seg-control hub-tabs" role="tablist" aria-label={L("底部控制台分区", "Bottom Console Sections")}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "history"}
              data-testid="runroom-tab-history"
              className={`seg-btn ${activeTab === "history" ? "active" : ""}`}
              onClick={() => props.interactionStore.setSection("run", "history")}
            >
              {t("runRoom.tabHistory", locale)}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "artifacts"}
              data-testid="runroom-tab-artifacts"
              className={`seg-btn ${activeTab === "artifacts" ? "active" : ""}`}
              onClick={() => props.interactionStore.setSection("artifacts", "library")}
            >
              {t("runRoom.tabArtifacts", locale)}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "diff"}
              data-testid="runroom-tab-diff"
              className={`seg-btn ${activeTab === "diff" ? "active" : ""}`}
              onClick={() => props.interactionStore.setSection("run", "diff")}
            >
              {t("runRoom.tabDiff", locale)}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "approvals"}
              data-testid="runroom-tab-approvals"
              className={`seg-btn ${activeTab === "approvals" ? "active" : ""}`}
              onClick={() => props.interactionStore.setSection("supervise", "gates")}
            >
              <span>{t("runRoom.tabApprovals", locale)}</span>
              {pendingCount > 0 && (
                <b className="nav-badge" data-testid="runroom-approvals-badge">
                  {pendingCount}
                </b>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "environments"}
              data-testid="runroom-tab-environments"
              className={`seg-btn ${activeTab === "environments" ? "active" : ""}`}
              onClick={() => props.interactionStore.setSection("run", "environments")}
            >
              {pickLocale(locale, "执行环境", "Environments")}
            </button>
          </div>
          <div className="hub-head-actions">
            <button
              type="button"
              className="btn primary"
              data-testid="runroom-custom-launch-btn"
              onClick={() => setCustomLaunchOpen(true)}
            >
              <IconRun size={13} /> {L("定制运行（目标/预算）", "Custom Run (Goal / Budget)")}
            </button>
          </div>
        </div>
      </header>

      {activeTab === "history" && (
        <RunHistory
          {...props}
          embedded
          onOpenCustomLaunch={() => setCustomLaunchOpen(true)}
          onOpenArtifactsForRun={(runId) => {
            setSelectedArtifactRunId(runId);
            props.interactionStore.setSection("artifacts", "library");
          }}
        />
      )}
      {activeTab === "artifacts" && <Artifacts {...props} embedded preferredRunId={selectedArtifactRunId} />}
      {activeTab === "diff" && <RunAndBranchCompare {...props} embedded />}
      {activeTab === "approvals" && <Supervise {...props} embedded />}
      {activeTab === "environments" && (
        <EnvironmentMonitorPanel transport={props.transport} interactionStore={props.interactionStore} embedded />
      )}

      {customLaunchOpen && (
        <div
          className="modal-layer"
          data-testid="runroom-custom-launch-modal"
          role="dialog"
          aria-modal="true"
          aria-label={L("定制运行（目标与预算）", "Custom Run (Goal & Budget)")}
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setCustomLaunchOpen(false);
              if (props.activeSection === "run" && props.activeSubpage === "launch") {
                props.interactionStore.setSection("run", "history");
              }
            }
          }}
        >
          <div className="modal hub-launch-modal">
            <div className="modal-head">
              <div>
                <span className="eyebrow">CUSTOM RUN</span>
                <h2>{L("定制运行（目标 / 预算）", "Custom Run (Goal / Budget)")}</h2>
                <p>{L("指定运行目标、预算上限、时长上限与启动模式后立即启动。", "Configure goal, budget cap, duration limit, and launch mode before starting.")}</p>
              </div>
              <button
                type="button"
                className="icon-btn lite"
                data-testid="runroom-custom-launch-close"
                aria-label={L("关闭定制运行", "Close Custom Run")}
                onClick={() => {
                  setCustomLaunchOpen(false);
                  if (props.activeSection === "run" && props.activeSubpage === "launch") {
                    props.interactionStore.setSection("run", "history");
                  }
                }}
              >
                <IconClose size={15} />
              </button>
            </div>
            <div className="modal-body">
              <RunLaunch {...props} embedded onStarted={() => setCustomLaunchOpen(false)} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
