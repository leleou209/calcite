import { useCallback, useState, useSyncExternalStore } from "react";
import type { Governance } from "@calcite/contract";
import { CalciteSelect } from "../../../components/CalciteUi.tsx";
import { parseOptionalDeadlineMinutes } from "../../../lib/governance-view.ts";
import { pickLocale, useLocale } from "../../../lib/i18n.ts";
import { serverTruth } from "../../../store/index.ts";
import type { ModelCatalogItem, ModelDefaultsConfig } from "../../../types.ts";
import { MissionFormationBar } from "../mission/MissionFormationBar.tsx";
import type {
  ExtendedModelDefaults,
  MissionFormationPreset,
  MissionFormationPresetId,
} from "../mission/mission-presets.ts";
import { formatDeadline } from "./GovernancePanelHelpers.ts";

export interface OrderStartFormProps {
  effectiveDomain: Governance.Domain | null;
  startObjective: string;
  startCriteriaText: string;
  startThreadId: string;
  startDeadlineMinutes: string;
  startMode: "proposal" | "bounded";
  startAllowedPrefabs: string;
  startAllowCreation: boolean;
  startAllowDelegation: boolean;
  startHumanFinalReview: boolean;
  startBusy: boolean;
  modelDefaults?: ModelDefaultsConfig | ExtendedModelDefaults | null;
  models?: readonly ModelCatalogItem[];
  onObjective: (value: string) => void;
  onCriteriaText: (value: string) => void;
  onThreadId: (value: string) => void;
  onDeadlineMinutes: (value: string) => void;
  onMode: (mode: "proposal" | "bounded") => void;
  onAllowedPrefabs: (value: string) => void;
  onAllowCreation: (value: boolean) => void;
  onAllowDelegation: (value: boolean) => void;
  onHumanFinalReview: (value: boolean) => void;
  onPresetLimits?: (limits: Governance.Limits | null) => void;
  onOpenAssistant?: () => void;
  onOpenSettings?: () => void;
  onSubmit: () => void;
}

export function OrderStartForm({
  effectiveDomain,
  startObjective,
  startCriteriaText,
  startThreadId,
  startDeadlineMinutes,
  startMode,
  startAllowedPrefabs,
  startAllowCreation,
  startAllowDelegation,
  startHumanFinalReview,
  startBusy,
  modelDefaults,
  models,
  onObjective,
  onCriteriaText,
  onThreadId,
  onDeadlineMinutes,
  onMode,
  onAllowedPrefabs,
  onAllowCreation,
  onAllowDelegation,
  onHumanFinalReview,
  onPresetLimits,
  onOpenAssistant,
  onOpenSettings,
  onSubmit,
}: OrderStartFormProps) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const [activePresetId, setActivePresetId] = useState<MissionFormationPresetId | null>(null);
  const storeSnap = useSyncExternalStore(
    serverTruth.subscribe,
    serverTruth.getSnapshot,
    serverTruth.getSnapshot,
  );
  const effectiveDefaults = modelDefaults ?? storeSnap.modelDefaults;
  const effectiveModels = models ?? storeSnap.models;

  const deadlineCheck = parseOptionalDeadlineMinutes(startDeadlineMinutes, Date.now(), locale);
  const hasMissingThread = !startThreadId.trim();

  const handleSelectPreset = (preset: MissionFormationPreset): void => {
    setActivePresetId(preset.id);
    onAllowCreation(preset.allowCreation);
    onAllowDelegation(preset.allowDelegation);
    onHumanFinalReview(preset.humanFinalReview);
    onAllowedPrefabs(preset.allowedPrefabs);
    onCriteriaText(preset.criteriaText);
    onPresetLimits?.(preset.limits);
  };

  return (
    <div>
      <section className="gov-section">
        <MissionFormationBar
          compact
          activePresetId={activePresetId}
          onSelectPreset={handleSelectPreset}
          modelDefaults={effectiveDefaults}
          models={effectiveModels}
          onOpenSettings={onOpenSettings}
        />

        <h4 className="gov-section-title" style={{ marginTop: 8 }}>
          {L("交付目标", "Delivery Goal")}
        </h4>
        <label className="gov-field">
          <span>{L("目标", "Goal")}</span>
          <textarea
            className="gov-textarea"
            value={startObjective}
            placeholder={L(
              "例如：在端口校验模块补齐非法输入用例，并交质检逐条验收",
              "e.g. Add invalid-input cases to the port validation module and have QA verify each criterion.",
            )}
            onChange={(event) => onObjective(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
                event.preventDefault();
                onSubmit();
              }
            }}
          />
          <small>{L("Ctrl/⌘ + Enter 提交；输入法合成期间不会触发。", "Ctrl/⌘ + Enter submits; IME composition never triggers it.")}</small>
        </label>

        <div className="gov-inline" style={{ justifyContent: "space-between", marginTop: 6 }}>
          <div className="mr-segmented" role="group" aria-label={L("团队协作模式", "Team Mode")}>
            <button
              type="button"
              className={`mr-seg-btn${startAllowCreation ? " active" : ""}`}
              onClick={() => onAllowCreation(true)}
            >
              {L("自动组队", "Auto Team")}
            </button>
            <button
              type="button"
              className={`mr-seg-btn${!startAllowCreation ? " active" : ""}`}
              onClick={() => onAllowCreation(false)}
            >
              {L("当前画布团队", "Canvas Team")}
            </button>
          </div>
          <div className="gov-inline">
            {hasMissingThread && onOpenAssistant ? (
              <button
                type="button"
                className="gov-action"
                data-testid="governance-open-assistant"
                onClick={onOpenAssistant}
              >
                {L("打开 AI 助手新建会话", "Open AI Assistant to Create a Session")}
              </button>
            ) : null}
            <button
              type="button"
              className="gov-action primary"
              onClick={onSubmit}
              disabled={startBusy || !effectiveDomain || hasMissingThread}
              title={hasMissingThread
                ? L("请先绑定真实 AI 会话再开单", "Bind a real AI session before creating an order")
                : L("冻结标准并开单", "Freeze criteria and create order")}
            >
              {startBusy ? L("提交中…", "Submitting…") : L("冻结标准并开单", "Freeze Criteria & Create Order")}
            </button>
          </div>
        </div>
      </section>

      <details
        className="gov-advanced-disclosure"
        data-testid="gov-order-start-advanced"
        open={hasMissingThread || undefined}
      >
        <summary>{L("高级授权", "Advanced Authorization")}</summary>
        <div className="gov-advanced-disclosure-body">
          <label className="gov-field">
            <span>{L("验收标准（每行一条）", "Acceptance criteria (one per line)")}</span>
            <textarea
              className="gov-textarea"
              value={startCriteriaText}
              onChange={(event) => onCriteriaText(event.target.value)}
            />
          </label>
          <div className="gov-grid-2">
            <label className="gov-field">
              <span>{L("根会话 ID（来自 AI 助手侧栏）", "Root session ID (from the AI Assistant panel)")}</span>
              <input
                className="gov-input"
                value={startThreadId}
                placeholder={L("先在 AI 助手新建或选择会话", "Create or select a session in the AI Assistant first")}
                onChange={(event) => onThreadId(event.target.value)}
              />
              <small className="gov-field-hint">
                {startThreadId.trim()
                  ? L(
                      `分支：${effectiveDomain?.branchId ?? "main"} · 该会话将作为根任务负责人`,
                      `Branch: ${effectiveDomain?.branchId ?? "main"} · this session will own the root task`,
                    )
                  : L(
                      "没有可用会话：开单会被拒绝，请先打开 AI 助手新建会话。",
                      "No session available: order creation will be rejected. Open AI Assistant and create a session first.",
                    )}
              </small>
            </label>
            <label className="gov-field">
              <span>{L("模式", "Mode")}</span>
              <CalciteSelect
                compact
                ariaLabel={L("治理模式", "Governance mode")}
                value={startMode}
                onValueChange={(value) => onMode(value as "proposal" | "bounded")}
                options={[
                  { value: "bounded", label: L("bounded · 授权内自动执行", "bounded · auto-execute within authorization") },
                  { value: "proposal", label: L("proposal · 仅提案", "proposal · propose only") },
                ]}
              />
            </label>
          </div>

          <label className="gov-field">
            <span>{L("硬截止时限（正整数分钟，留空=不限）", "Hard deadline (positive whole minutes; empty = none)")}</span>
            <input
              className="gov-input"
              inputMode="numeric"
              placeholder={L("未设截止时间", "No deadline set")}
              value={startDeadlineMinutes}
              onChange={(event) => onDeadlineMinutes(event.target.value)}
            />
          </label>
          {!deadlineCheck.ok ? (
            <p className="gov-hint" role="alert">{deadlineCheck.error}</p>
          ) : deadlineCheck.deadlineMs !== undefined ? (
            <p className="gov-hint">
              {L(
                `用户硬截止：${formatDeadline(deadlineCheck.deadlineMs, locale)}`,
                `Hard deadline: ${formatDeadline(deadlineCheck.deadlineMs, locale)}`,
              )}
            </p>
          ) : null}

          <label className="gov-field">
            <span>{L("允许的能力 ID（逗号分隔）", "Allowed capability IDs (comma separated)")}</span>
            <input
              className="gov-input"
              value={startAllowedPrefabs}
              onChange={(event) => onAllowedPrefabs(event.target.value)}
            />
          </label>
          <div className="gov-check-group">
            <label className="gov-check">
              <input
                type="checkbox"
                checked={startAllowCreation}
                onChange={(event) => onAllowCreation(event.target.checked)}
              />
              {L("允许创建新成员", "Allow creating new members")}
            </label>
            <label className="gov-check">
              <input
                type="checkbox"
                checked={startAllowDelegation}
                onChange={(event) => onAllowDelegation(event.target.checked)}
              />
              {L("允许委派下级", "Allow delegating to subordinates")}
            </label>
            <label className="gov-check">
              <input
                type="checkbox"
                checked={startHumanFinalReview}
                onChange={(event) => onHumanFinalReview(event.target.checked)}
              />
              {L("最终验收必须由人工确认", "Final review requires human confirmation")}
            </label>
          </div>
        </div>
      </details>
    </div>
  );
}
