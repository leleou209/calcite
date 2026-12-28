/**
 * UX-P2-2 · Interactive Empty Canvas Scenario Launcher.
 * Replaces the passive empty-canvas text with 1-click starter scenarios (DeepSeek-ready) + quick authoring actions.
 */
import { useState } from "react";
import { UiIcon } from "../../../components/icons.tsx";
import { SCENARIO_STARTERS, type ScenarioStarterId } from "../../../features/graphs/scenario-templates.ts";
import { dispatchOpenQuickConnect } from "../../../features/models/quick-connect-helpers.ts";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";

export interface EmptyCanvasLauncherProps {
  locale: LocaleId;
  inChamber: boolean;
  loadedModelCount?: number;
  onInsertScenario: (scenarioId: ScenarioStarterId) => Promise<void>;
  onOpenNodeLibrary: () => void;
  onOpenCommandPalette: () => void;
  onOpenAssistant?: () => void;
  onOpenQuickConnect?: () => void;
}

export function EmptyCanvasLauncher({
  locale,
  inChamber,
  loadedModelCount,
  onInsertScenario,
  onOpenNodeLibrary,
  onOpenCommandPalette,
  onOpenAssistant,
  onOpenQuickConnect,
}: EmptyCanvasLauncherProps) {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [busyId, setBusyId] = useState<ScenarioStarterId | null>(null);

  const handleLaunch = async (id: ScenarioStarterId): Promise<void> => {
    if (busyId) return;
    setBusyId(id);
    try {
      await onInsertScenario(id);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="ux2-empty-launcher-wrap" data-testid="empty-canvas-launcher">
      <section className="ux2-empty-launcher nodrag nopan" onMouseDown={(e) => e.stopPropagation()}>
        <div className="ux2-empty-head">
          <div>
            <h3>{inChamber ? L("子流程画布还是空的", "Subflow Canvas Is Empty") : L("从核心场景一键起跑，或自由搭建产线", "Launch a Core Scenario or Build Freeform")}</h3>
            <p>
              {inChamber
                ? L("从左侧入口总排拖线创建步骤，或按 Ctrl+K 快速搜索节点。", "Drag from the Input Bus to create steps, or press Ctrl+K to quick-add nodes.")
                : L("内置 DeepSeek（deepseek-v4-pro / deepseek-flash）就绪 · 点击卡片即刻在当前画布生成完整可运行拓扑。", "Built-in DeepSeek ready (deepseek-v4-pro / deepseek-flash) · Click a card to populate a runnable topology in 1 click.")}
            </p>
          </div>
        </div>

        {!inChamber && loadedModelCount === 0 && (
          <div className="ux2-empty-qc-strip" data-testid="empty-launcher-quick-connect-banner">
            <div className="ux2-empty-qc-copy">
              <UiIcon name="zap" size={13} />
              <span>
                {L(
                  "尚未配置对话模型：粘贴 1 个 DeepSeek Key，15 秒自动完成测试、载入并绑定默认与指挥官路由。",
                  "No LLM configured yet: paste 1 DeepSeek key to auto-test, load, and bind default + commander models in 15s.",
                )}
              </span>
            </div>
            <button
              type="button"
              className="btn tiny primary"
              data-testid="empty-launcher-quick-connect-btn"
              onClick={() => (onOpenQuickConnect ? onOpenQuickConnect() : dispatchOpenQuickConnect({ mode: "deepseek" }))}
            >
              <UiIcon name="sparkles" size={11} />
              <span>{L("15秒快速配置 DeepSeek", "15s Quick Connect DeepSeek")}</span>
            </button>
          </div>
        )}

        {!inChamber && (
          <div className="ux2-empty-grid" data-testid="empty-canvas-scenario-grid">
            {SCENARIO_STARTERS.map((spec) => {
              const badges = locale === "en-US" ? spec.badgesEn : spec.badgesZh;
              const isBusy = busyId === spec.id;
              return (
                <button
                  key={spec.id}
                  type="button"
                  className="ux2-scenario-card"
                  data-testid={`empty-launcher-scenario-${spec.id}`}
                  disabled={busyId !== null}
                  onClick={() => void handleLaunch(spec.id)}
                >
                  <div className="ux2-scenario-card-head">
                    <span className="ux2-scenario-card-icon">
                      <UiIcon name={spec.icon} size={13} />
                    </span>
                    <span>{isBusy ? L("正在构建…", "Building…") : L(spec.titleZh, spec.titleEn)}</span>
                  </div>
                  <p className="ux2-scenario-card-desc">{L(spec.summaryZh, spec.summaryEn)}</p>
                  <div className="ux2-scenario-card-tags">
                    {badges.map((badge) => (
                      <span key={badge} className="tag">{badge}</span>
                    ))}
                  </div>
                </button>
              );
            })}
          </div>
        )}

        <div className="ux2-empty-footer">
          <button
            type="button"
            className="btn small primary"
            data-testid="empty-launcher-add-node-btn"
            onClick={onOpenNodeLibrary}
          >
            <UiIcon name="plus" size={12} />
            <span>{L("打开节点库", "Node Library")}</span>
          </button>
          <button
            type="button"
            className="btn small"
            data-testid="empty-launcher-cmd-btn"
            onClick={onOpenCommandPalette}
          >
            <UiIcon name="search" size={12} />
            <span>{L("命令面板 (Ctrl+K)", "Command Palette (Ctrl+K)")}</span>
          </button>
          {onOpenAssistant && (
            <button
              type="button"
              className="btn small ghost"
              data-testid="empty-launcher-ai-btn"
              onClick={onOpenAssistant}
            >
              <UiIcon name="sparkles" size={12} />
              <span>{L("让 AI 助手帮我搭图", "Build with AI Assistant")}</span>
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
