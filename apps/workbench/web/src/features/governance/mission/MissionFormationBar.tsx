import { useCallback, useMemo, useState } from "react";
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale, useLocale } from "../../../lib/i18n.ts";
import type { ModelCatalogItem, ModelDefaultsConfig } from "../../../types.ts";
import {
  getMissionFormationPresets,
  openModelSettingsPage,
  resolveRoleModelGuidance,
  type ExtendedModelDefaults,
  type MissionFormationPreset,
  type MissionFormationPresetId,
} from "./mission-presets.ts";
import "../../../styles/05-features/mission-room.css";

export interface MissionFormationBarProps {
  activePresetId: MissionFormationPresetId | null;
  onSelectPreset: (preset: MissionFormationPreset) => void;
  modelDefaults?: ModelDefaultsConfig | ExtendedModelDefaults | null;
  models?: readonly ModelCatalogItem[];
  onOpenSettings?: () => void;
  compact?: boolean;
}

export function MissionFormationBar({
  activePresetId,
  onSelectPreset,
  modelDefaults,
  models = [],
  onOpenSettings,
  compact = false,
}: MissionFormationBarProps) {
  const [locale] = useLocale();
  const L = useCallback((zh: string, en: string): string => pickLocale(locale, zh, en), [locale]);
  const [guidanceOpen, setGuidanceOpen] = useState(false);

  const presets = useMemo(() => getMissionFormationPresets(locale), [locale]);
  const activePreset = useMemo(
    () => presets.find((p) => p.id === activePresetId) ?? null,
    [presets, activePresetId],
  );
  const roleGuidance = useMemo(
    () => resolveRoleModelGuidance(modelDefaults, models, locale),
    [modelDefaults, models, locale],
  );

  return (
    <div className={`mr-formation-bar${compact ? " is-compact" : ""}`} data-testid="mission-formation-bar">
      <div className="mr-formation-row">
        <div className="mr-preset-group" role="group" aria-label={L("编队预设", "Formation Presets")} data-testid="mission-preset-pills">
          <span className="mr-preset-label">{L("编队预设", "Presets")}</span>
          {presets.map((preset) => {
            const selected = preset.id === activePresetId;
            return (
              <button
                key={preset.id}
                type="button"
                className={`mr-preset-pill${selected ? " active" : ""}`}
                data-testid={`mission-preset-${preset.id}`}
                aria-pressed={selected}
                title={preset.tagline}
                onClick={() => onSelectPreset(preset)}
              >
                <UiIcon name={preset.icon} size={11} />
                <span>{preset.label}</span>
              </button>
            );
          })}
        </div>

        <div className="mr-role-model-strip" data-testid="mission-role-model-guidance">
          <button
            type="button"
            className={`mr-role-guide-toggle${roleGuidance.commanderDefaultUnset ? " is-warn" : ""}`}
            data-testid="mission-role-guide-toggle"
            aria-expanded={guidanceOpen}
            onClick={() => setGuidanceOpen((prev) => !prev)}
          >
            <UiIcon name="brain" size={11} />
            <span>{L("角色模型配比", "Role-Model Mix")}</span>
            <span className="mr-role-inline-summary">
              {roleGuidance.slots.map((slot) => `${slot.roleLabel}: ${slot.resolvedLabel}`).join(" · ")}
            </span>
            <UiIcon name={guidanceOpen ? "chevron-down" : "chevron-right"} size={11} />
          </button>

          {roleGuidance.commanderDefaultUnset ? (
            <button
              type="button"
              className="mr-settings-nudge"
              data-testid="mission-open-model-settings-btn"
              title={L(
                "尚未单独指定指挥官默认模型，建议在设置中配置推理稳健型模型",
                "Commander default model is not set; configure a strong reasoning model in Settings",
              )}
              onClick={() => openModelSettingsPage(onOpenSettings)}
            >
              <UiIcon name="settings" size={11} />
              <span>{L("配置指挥官模型", "Set Commander Model")}</span>
            </button>
          ) : null}
        </div>
      </div>

      {activePreset ? (
        <div className="mr-formation-hint" data-testid="mission-formation-hint">
          <UiIcon name="info" size={11} />
          <span>{activePreset.guidanceHint}</span>
        </div>
      ) : null}

      {guidanceOpen ? (
        <div className="mr-role-guide-popover" data-testid="mission-role-guide-popover">
          <div className="mr-role-guide-grid">
            {roleGuidance.slots.map((slot) => (
              <div key={slot.role} className="mr-role-slot-card" data-testid={`mission-role-slot-${slot.role}`}>
                <div className="mr-role-slot-head">
                  <span className="mr-role-slot-title">{slot.roleLabel}</span>
                  <span className={`mr-chip${slot.isUnset ? " tone-warn" : " tone-info"}`}>
                    {slot.sourceLabel}
                  </span>
                </div>
                <div className="mr-role-slot-model mono">{slot.resolvedLabel}</div>
                <div className="mr-role-slot-tip">{slot.tierGuidance}</div>
              </div>
            ))}
          </div>
          {roleGuidance.commanderDefaultUnset ? (
            <div className="mr-commander-unset-banner" data-testid="mission-commander-default-hint">
              <UiIcon name="alert-circle" size={12} />
              <span>
                {L(
                  "未设置指挥官专属默认模型（当前将回退至全局默认）。推荐：推理稳健型当指挥官、高速编码型当工程师、低成本只读型当核查员。",
                  "Commander default model is unset (falling back to global default). Recommended: reasoning-strong for Commander, fast coding for Engineer, low-cost read-only for Verifier.",
                )}
              </span>
              <button
                type="button"
                className="mr-btn compact"
                data-testid="mission-popover-settings-btn"
                onClick={() => openModelSettingsPage(onOpenSettings)}
              >
                <UiIcon name="settings" size={11} />
                <span>{L("前往设置", "Open Settings")}</span>
              </button>
            </div>
          ) : (
            <div className="mr-role-guide-foot">
              <span>
                {L(
                  "推荐阶梯：推理稳健型当指挥官 · 高速编码型当工程师 · 低成本只读型当核查员",
                  "Recommended tiers: reasoning-strong Commander · fast coding Engineer · low-cost read-only Verifier",
                )}
              </span>
              <button
                type="button"
                className="mr-link-btn"
                onClick={() => openModelSettingsPage(onOpenSettings)}
              >
                <UiIcon name="settings" size={10} />
                <span>{L("调整配比", "Tune Models")}</span>
              </button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
