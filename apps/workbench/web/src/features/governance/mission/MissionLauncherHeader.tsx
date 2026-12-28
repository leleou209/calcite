import { useCallback } from "react";
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale, useLocale } from "../../../lib/i18n.ts";
import type { ModelCatalogItem, ModelDefaultsConfig } from "../../../types.ts";
import { MissionFormationBar } from "./MissionFormationBar.tsx";
import { PrefabTagPicker } from "./PrefabTagPicker.tsx";
import type {
  MissionFormationPreset,
  MissionFormationPresetId,
} from "./mission-presets.ts";

export interface MissionLauncherHeaderProps {
  domainBound: boolean;
  domainSummary: string;
  goal: string;
  teamMode: "auto" | "canvas";
  humanFinalReview: boolean;
  hasActiveRootMission: boolean;
  allowConcurrent: boolean;
  criteriaText: string;
  deadlineMinutes: string;
  allowedPrefabs: string;
  activePresetId: MissionFormationPresetId | null;
  modelDefaults: ModelDefaultsConfig;
  models: readonly ModelCatalogItem[];
  loading: boolean;
  mutating: boolean;
  onGoalChange: (value: string) => void;
  onTeamModeChange: (mode: "auto" | "canvas") => void;
  onHumanFinalReviewChange: (value: boolean) => void;
  onAllowConcurrentChange: (value: boolean) => void;
  onCriteriaTextChange: (value: string) => void;
  onDeadlineMinutesChange: (value: string) => void;
  onAllowedPrefabsChange: (value: string) => void;
  onSelectPreset: (preset: MissionFormationPreset) => void;
  onLaunch: () => void;
  onRefresh: () => void;
  onToggleMobileInspector: () => void;
  onOpenSettings?: () => void;
}

export function MissionLauncherHeader({
  domainBound,
  domainSummary,
  goal,
  teamMode,
  humanFinalReview,
  hasActiveRootMission,
  allowConcurrent,
  criteriaText,
  deadlineMinutes,
  allowedPrefabs,
  activePresetId,
  modelDefaults,
  models,
  loading,
  mutating,
  onGoalChange,
  onTeamModeChange,
  onHumanFinalReviewChange,
  onAllowConcurrentChange,
  onCriteriaTextChange,
  onDeadlineMinutesChange,
  onAllowedPrefabsChange,
  onSelectPreset,
  onLaunch,
  onRefresh,
  onToggleMobileInspector,
  onOpenSettings,
}: MissionLauncherHeaderProps) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);

  return (
    <header className="mr-launcher" data-testid="mission-quick-launcher">
      <div className="mr-launcher-row">
        <span className="mr-domain-pill" title={domainSummary}>
          <UiIcon name="layers" size={11} />
          <span>{domainSummary}</span>
        </span>
        <input
          className="mr-launcher-input"
          data-testid="mission-launcher-goal-input"
          value={goal}
          placeholder={L(
            "输入任务目标，自动编排多 Agent 并发执行…",
            "Enter mission goal to launch parallel multi-agent team...",
          )}
          onChange={(e) => onGoalChange(e.target.value)}
          onKeyDown={(e) => {
            if (!e.nativeEvent.isComposing && e.keyCode !== 229 && e.key === "Enter") {
              e.preventDefault();
              onLaunch();
            }
          }}
        />
        <div className="mr-launcher-controls">
          <div className="mr-segmented" role="group" aria-label={L("组队模式", "Team Mode")}>
            <button
              type="button"
              className={`mr-seg-btn${teamMode === "auto" ? " active" : ""}`}
              data-testid="mission-mode-auto"
              onClick={() => onTeamModeChange("auto")}
            >
              {L("自动组队", "Auto Team")}
            </button>
            <button
              type="button"
              className={`mr-seg-btn${teamMode === "canvas" ? " active" : ""}`}
              data-testid="mission-mode-canvas"
              onClick={() => onTeamModeChange("canvas")}
            >
              {L("当前画布团队", "Canvas Team")}
            </button>
          </div>
          <label className="mr-toggle-pill">
            <input
              type="checkbox"
              data-testid="mission-launcher-final-review"
              checked={humanFinalReview}
              onChange={(e) => onHumanFinalReviewChange(e.target.checked)}
            />
            <span>{L("终审", "Final Review")}</span>
          </label>
          {hasActiveRootMission ? (
            <label
              className="mr-toggle-pill"
              title={L("允许与当前运行中的主任务并发启动", "Launch alongside active root missions")}
            >
              <input
                type="checkbox"
                data-testid="mission-launcher-concurrent"
                checked={allowConcurrent}
                onChange={(e) => onAllowConcurrentChange(e.target.checked)}
              />
              <span>{L("并发新任务", "Parallel Mission")}</span>
            </label>
          ) : null}
          <button
            type="button"
            className="mr-btn primary"
            data-testid="mission-launch-btn"
            disabled={mutating || !domainBound || !goal.trim()}
            onClick={onLaunch}
          >
            <UiIcon name="rocket" size={12} />
            <span>{mutating ? L("提交中…", "Launching…") : L("发起任务", "Launch Mission")}</span>
          </button>
          <button
            type="button"
            className="mr-icon-btn"
            data-testid="mission-refresh-btn"
            title={L("刷新", "Refresh")}
            aria-label={L("刷新", "Refresh")}
            disabled={loading || !domainBound}
            onClick={onRefresh}
          >
            <UiIcon name="refresh" size={12} />
          </button>
          <button
            type="button"
            className="mr-btn compact mr-inspector-toggle"
            data-testid="mission-inspector-toggle-btn"
            onClick={onToggleMobileInspector}
          >
            <UiIcon name="shield-check" size={12} />
            <span>{L("验收", "Inspect")}</span>
          </button>
        </div>
      </div>

      <MissionFormationBar
        activePresetId={activePresetId}
        onSelectPreset={onSelectPreset}
        modelDefaults={modelDefaults}
        models={models}
        onOpenSettings={onOpenSettings}
      />

      <details className="mr-advanced" data-testid="mission-launcher-advanced">
        <summary className="mr-advanced-summary">
          <UiIcon name="sliders" size={11} />
          <span>{L("高级授权", "Advanced Authorization")}</span>
        </summary>
        <div className="mr-advanced-grid">
          <label className="mr-field">
            <span>{L("验收标准（每行一条）", "Acceptance criteria (one per line)")}</span>
            <textarea
              className="mr-textarea"
              data-testid="mission-launcher-criteria"
              value={criteriaText}
              onChange={(e) => onCriteriaTextChange(e.target.value)}
            />
          </label>
          <label className="mr-field">
            <span>{L("硬截止（分钟，留空=不限）", "Deadline (minutes, optional)")}</span>
            <input
              className="mr-input"
              data-testid="mission-launcher-deadline"
              inputMode="numeric"
              placeholder={L("不限", "None")}
              value={deadlineMinutes}
              onChange={(e) => onDeadlineMinutesChange(e.target.value)}
            />
          </label>
          <div className="mr-field">
            <span>{L("允许能力预制件（点选芯片）", "Allowed Prefabs (Toggle Chips)")}</span>
            <PrefabTagPicker
              value={allowedPrefabs}
              locale={locale}
              onChange={onAllowedPrefabsChange}
            />
          </div>
        </div>
      </details>
    </header>
  );
}
