/**
 * 定制区 (c)：组件风格（5 套触感几何形态）、界面密度、性能总档与软特效材质微调。
 */
import React from "react";
import { pickLocale, t, type LocaleId } from "../../lib/i18n.ts";
import {
  FX_PROFILES,
  UI_DENSITY_OPTIONS,
  UI_STYLE_OPTIONS,
  defaultRadiusForStyle,
  defaultShadowForStyle,
  isDarkTheme,
  localizeDensity,
  localizeUiStyle,
  patchThemePrefs,
  type MotionLevelId,
  type RadiusScaleId,
  type ResolvedTheme,
  type ShadowDepthId,
} from "../../lib/appearance/index.ts";
import { UiIcon } from "../icons.tsx";

export interface SoftFxSectionProps {
  theme: ResolvedTheme;
  locale: LocaleId;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

export const SoftFxSection: React.FC<SoftFxSectionProps> = ({ theme, locale, onNotify }) => {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const dark = isDarkTheme(theme);

  return (
    <section
      className="paper-panel"
      data-testid="settings-ui-style-section"
      style={{ display: "grid", gap: 15, minWidth: 0 }}
    >
      {/* 头部 + 视觉性能总档 */}
      <div className="appearance-section-head">
        <div>
          <span className="eyebrow" style={{ margin: 0 }}>{t("settings.uiStyleSectionTitle", locale)}</span>
          <p className="hint" style={{ margin: "4px 0 0" }}>
            {L(
              "统一管理 5 套组件触感风格、界面密度、圆角阴影、毛玻璃模糊、纸张颗粒与动效微调。",
              "Control all 5 component styles, layout density, glass blur, paper grain, shadows, and motion.",
            )}
          </p>
        </div>
        <div className="theme-scheme-toggle" role="group" aria-label={L("软特效性能总档", "Soft FX Profile")}>
          {FX_PROFILES.map((prof) => {
            const active = theme.fx.profile === prof.id;
            return (
              <button
                key={prof.id}
                type="button"
                data-testid={`fx-profile-${prof.id}`}
                className={`theme-scheme-toggle-btn ${active ? "active" : ""}`}
                aria-pressed={active}
                title={locale === "en-US" ? prof.descriptionEn : prof.description}
                onClick={() => {
                  patchThemePrefs({ fx: prof.patch(dark, theme.uiStyle) });
                  onNotify(
                    L(`已切换软特效档位：${prof.name}`, `Soft FX profile: ${prof.nameEn}`),
                    "info",
                  );
                }}
              >
                {locale === "en-US" ? prof.nameEn : prof.name}
              </button>
            );
          })}
        </div>
      </div>

      {/* 一、5 套组件风格形态（studio / sharp / glass / editorial / brutalist） */}
      <div className="ui-style-grid-revamp" role="group" aria-label={L("组件风格形态", "Component Surface Style")}>
        {UI_STYLE_OPTIONS.map((opt) => {
          const selected = theme.uiStyle === opt.id;
          const loc = localizeUiStyle(opt, locale);
          return (
            <button
              key={opt.id}
              type="button"
              className={`ui-style-card ${selected ? "active" : ""}`}
              data-testid={`ui-style-${opt.id}`}
              aria-pressed={selected}
              onClick={() => {
                patchThemePrefs({
                  uiStyle: opt.id,
                  palette:
                    opt.id === "brutalist" || opt.id === "sharp"
                      ? { borderContrast: "strong" }
                      : opt.id === "editorial"
                        ? { borderContrast: "soft" }
                        : { borderContrast: "normal" },
                  fx: {
                    radiusScale: defaultRadiusForStyle(opt.id),
                    shadowDepth: defaultShadowForStyle(opt.id),
                    glassBlurPx: opt.id === "glass" ? 14 : 0,
                    glassAlpha: opt.id === "glass" ? (dark ? 0.74 : 0.76) : 0.96,
                    ...(opt.id === "editorial"
                      ? { paperGrainOpacity: dark ? 0.015 : 0.03 }
                      : opt.id === "brutalist"
                        ? { paperGrainOpacity: 0, canvasVignette: 0 }
                        : {}),
                  },
                });
                onNotify(L(`已切换组件风格：${loc.name}`, `Component style switched: ${loc.name}`), "info");
              }}
            >
              <div className={`ui-style-preview style-${opt.id}`} aria-hidden="true">
                <span className="ui-style-preview-accent" />
                <span className="ui-style-preview-pill" />
              </div>
              <span className="ui-style-card-title">
                <span>{loc.name}</span>
                {selected && (
                  <span style={{ color: theme.accentColor, display: "inline-flex", alignItems: "center" }}>
                    <UiIcon name="check" size={11} />
                  </span>
                )}
              </span>
              <span className="ui-style-card-desc">{loc.description}</span>
            </button>
          );
        })}
      </div>

      {/* 二、界面密度 */}
      <div style={{ display: "grid", gap: 8 }}>
        <span className="theme-preset-group-head">{t("settings.density", locale)}</span>
        <div className="ui-density-grid" role="group" aria-label={L("界面密度", "Layout Density")}>
          {UI_DENSITY_OPTIONS.map((opt) => {
            const selected = theme.density === opt.id;
            const loc = localizeDensity(opt, locale);
            return (
              <button
                key={opt.id}
                type="button"
                className={`ui-density-btn ${selected ? "active" : ""}`}
                data-testid={`ui-density-${opt.id}`}
                aria-pressed={selected}
                onClick={() => {
                  patchThemePrefs({ density: opt.id });
                  onNotify(L(`已切换界面密度：${loc.name}`, `Layout density switched: ${loc.name}`), "info");
                }}
              >
                <span className="ui-style-card-title">
                  <span>{loc.name}</span>
                  {selected && (
                    <span style={{ color: theme.accentColor, display: "inline-flex", alignItems: "center" }}>
                      <UiIcon name="check" size={11} />
                    </span>
                  )}
                </span>
                <span className="ui-style-card-desc">{loc.description}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 三、表面材质与氛围微调 */}
      <div className="appearance-controls-grid" data-testid="settings-soft-fx-controls">
        <div className="theme-color-item">
          <label>{L("圆角刻度", "Corner Radius")}</label>
          <div className="appearance-seg-row">
            {(
              [
                ["sharp", L("利落直角", "Sharp")],
                ["medium", L("适中", "Medium")],
                ["soft", L("圆润", "Soft")],
              ] as Array<[RadiusScaleId, string]>
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                data-testid={`fx-radius-${id}`}
                className={`appearance-seg-btn ${theme.fx.radiusScale === id ? "active" : ""}`}
                onClick={() => patchThemePrefs({ fx: { profile: "custom", radiusScale: id } })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="theme-color-item">
          <label>{L("阴影景深", "Shadow Depth")}</label>
          <div className="appearance-seg-row">
            {(
              [
                ["none", L("扁平", "Flat")],
                ["soft", L("轻柔", "Soft")],
                ["elevated", L("立体", "Elevated")],
              ] as Array<[ShadowDepthId, string]>
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                data-testid={`fx-shadow-${id}`}
                className={`appearance-seg-btn ${theme.fx.shadowDepth === id ? "active" : ""}`}
                onClick={() => patchThemePrefs({ fx: { profile: "custom", shadowDepth: id } })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="theme-color-item">
          <label htmlFor="calcite-fx-blur">
            <span>{L("毛玻璃模糊半径", "Glass Blur Radius")}</span>
            <span className="theme-color-hex">{theme.fx.glassBlurPx}px</span>
          </label>
          <div className="theme-color-control">
            <input
              id="calcite-fx-blur"
              type="range"
              data-testid="fx-blur-slider"
              min="0"
              max="22"
              step="2"
              value={theme.fx.glassBlurPx}
              onChange={(e) => {
                const blur = Number(e.target.value);
                patchThemePrefs({
                  fx: {
                    profile: "custom",
                    glassBlurPx: blur,
                    glassAlpha: blur > 0 ? (dark ? 0.76 : 0.78) : 0.96,
                  },
                });
              }}
            />
          </div>
        </div>

        <div className="theme-color-item">
          <label htmlFor="calcite-fx-grain">
            <span>{L("纸张微颗粒噪点", "Paper Grain Noise")}</span>
            <span className="theme-color-hex">{Math.round(theme.fx.paperGrainOpacity * 1000) / 10}%</span>
          </label>
          <div className="theme-color-control">
            <input
              id="calcite-fx-grain"
              type="range"
              data-testid="fx-grain-slider"
              min="0"
              max="0.08"
              step="0.005"
              value={theme.fx.paperGrainOpacity}
              onChange={(e) =>
                patchThemePrefs({ fx: { profile: "custom", paperGrainOpacity: Number(e.target.value) } })
              }
            />
          </div>
        </div>

        <div className="theme-color-item">
          <label htmlFor="calcite-fx-vignette">
            <span>{L("画布四周柔和暗角", "Canvas Soft Vignette")}</span>
            <span className="theme-color-hex">{Math.round(theme.fx.canvasVignette * 100)}%</span>
          </label>
          <div className="theme-color-control">
            <input
              id="calcite-fx-vignette"
              type="range"
              data-testid="fx-vignette-slider"
              min="0"
              max="0.35"
              step="0.01"
              value={theme.fx.canvasVignette}
              onChange={(e) =>
                patchThemePrefs({ fx: { profile: "custom", canvasVignette: Number(e.target.value) } })
              }
            />
          </div>
        </div>

        <div className="theme-color-item">
          <label>{L("界面过渡动效", "Transition Motion")}</label>
          <div className="appearance-seg-row">
            {(
              [
                ["full", L("标准", "Full")],
                ["snappy", L("敏捷", "Snappy")],
                ["reduced", L("减弱", "Reduced")],
              ] as Array<[MotionLevelId, string]>
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                data-testid={`fx-motion-${id}`}
                className={`appearance-seg-btn ${theme.fx.motionLevel === id ? "active" : ""}`}
                onClick={() => patchThemePrefs({ fx: { profile: "custom", motionLevel: id } })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 四、动态与高亮开关 */}
      <div className="appearance-switch-grid">
        <label className="appearance-switch-item">
          <input
            type="checkbox"
            data-testid="fx-glow-toggle"
            checked={theme.fx.selectionGlow}
            onChange={(e) => patchThemePrefs({ fx: { profile: "custom", selectionGlow: e.target.checked } })}
          />
          <span>{L("节点选中与聚焦外发光", "Selection & focus glow")}</span>
        </label>

        <label className="appearance-switch-item">
          <input
            type="checkbox"
            data-testid="fx-halo-toggle"
            checked={theme.fx.runHaloPulse}
            onChange={(e) => patchThemePrefs({ fx: { profile: "custom", runHaloPulse: e.target.checked } })}
          />
          <span>{L("运行中节点琥珀金呼吸光环", "Running node amber pulse halo")}</span>
        </label>

        <label className="appearance-switch-item">
          <input
            type="checkbox"
            data-testid="fx-edge-flow-toggle"
            checked={theme.fx.edgeFlowAnimation}
            onChange={(e) => patchThemePrefs({ fx: { profile: "custom", edgeFlowAnimation: e.target.checked } })}
          />
          <span>{L("活跃连线数据流光动画", "Active edge flow animation")}</span>
        </label>

        <label className="appearance-switch-item">
          <input
            type="checkbox"
            data-testid="fx-large-graph-degrade-toggle"
            checked={theme.fx.autoDegradeLargeGraph}
            onChange={(e) => patchThemePrefs({ fx: { autoDegradeLargeGraph: e.target.checked } })}
          />
          <span>{L("超大画布（> 50 节点）自动降级特效", "Auto-degrade effects on large graphs (>50 nodes)")}</span>
        </label>
      </div>
    </section>
  );
};
