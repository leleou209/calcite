/**
 * 定制区 (a)：UI 色调正方形双模色格 + 4 槽快速配色微调 + 可折叠高级壳层色槽。
 * 彻底消除浅色/深色重复长条列表，所有 8 套独立色调均原生支持晴日/昼夜双模。
 */
import React, { useMemo, useState, type CSSProperties } from "react";
import { pickLocale, t, type LocaleId } from "../../lib/i18n.ts";
import {
  COLOR_TONES,
  buildPrefsFromColorTone,
  isDarkTheme,
  localizeColorTone,
  patchThemePrefs,
  writeThemePrefs,
  type BorderContrastId,
  type ColorToneSpec,
  type ResolvedTheme,
} from "../../lib/appearance/index.ts";
import { UiIcon } from "../icons.tsx";

export interface ThemePaletteSectionProps {
  theme: ResolvedTheme;
  locale: LocaleId;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

interface SwatchVars extends CSSProperties {
  "--swatch-light-bg"?: string;
  "--swatch-dark-bg"?: string;
  "--swatch-ring"?: string;
}

export function hasCustomPaletteOverride(theme: ResolvedTheme): boolean {
  return Boolean(
    theme.prefs.customCanvasBg ||
      theme.prefs.customDotColor ||
      theme.prefs.customDotSize !== undefined ||
      theme.prefs.customAccentColor ||
      theme.prefs.palette?.canvasBg ||
      theme.prefs.palette?.topbarBg ||
      theme.prefs.palette?.surfaceBg ||
      theme.prefs.palette?.accentColor ||
      theme.prefs.palette?.edgeColor ||
      theme.prefs.palette?.borderContrast,
  );
}

export const ThemePaletteSection: React.FC<ThemePaletteSectionProps> = ({ theme, locale, onNotify }) => {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const dark = isDarkTheme(theme);

  const hasCustomOverride = hasCustomPaletteOverride(theme);

  const isCustomThemeActive = useMemo(() => {
    if (!hasCustomOverride) return false;
    const matchesAnyTone = COLOR_TONES.some((tone) => {
      const slot = dark ? tone.dark : tone.light;
      return (
        slot.canvasBg.toLowerCase() === theme.canvasBg.toLowerCase() &&
        slot.dotColor.toLowerCase() === theme.dotColor.toLowerCase() &&
        slot.accentColor.toLowerCase() === theme.accentColor.toLowerCase() &&
        slot.topbarBg.toLowerCase() === theme.topbarBg.toLowerCase() &&
        slot.surfaceBg.toLowerCase() === theme.surfaceBg.toLowerCase()
      );
    });
    return !matchesAnyTone;
  }, [
    dark,
    hasCustomOverride,
    theme.accentColor,
    theme.canvasBg,
    theme.dotColor,
    theme.surfaceBg,
    theme.topbarBg,
  ]);

  const applyColorTone = (tone: ColorToneSpec): void => {
    const loc = localizeColorTone(tone, locale);
    writeThemePrefs(buildPrefsFromColorTone(theme.prefs, tone.id));
    onNotify(L(`已切换 UI 色调：${loc.name}`, `Switched UI color tone: ${loc.name}`), "info");
  };

  return (
    <section
      className="paper-panel"
      data-testid="settings-theme-section"
      style={{ display: "grid", gap: 14, minWidth: 0 }}
    >
      {/* 头部：UI 色调标题 + 自定义状态徽章 */}
      <div className="appearance-section-head">
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className="eyebrow" style={{ margin: 0 }}>
              {L("UI 色调（8 套双模正方形色格）", "UI Color Tones (8 Dual-Mode Swatches)")}
            </span>
            {isCustomThemeActive && (
              <span
                className="tag yellow"
                data-testid="theme-custom-badge"
                style={{ fontSize: 11, fontWeight: 600 }}
              >
                {locale === "zh-CN" ? "当前：自定义配色" : t("settings.customBadge", locale)}
              </span>
            )}
          </div>
          <p className="hint" style={{ margin: "4px 0 0" }}>
            {L(
              "每格内置晴日与夜晚双套色板，切换明暗模式自动无损适配；节点语义基色始终保持锁定。",
              "Every swatch carries tuned light & dark palettes that adapt seamlessly when switching modes.",
            )}
          </p>
        </div>
        <span className="tag" style={{ fontSize: 10.5 }}>
          {dark ? L("当前预览：夜间", "Active: Dark") : L("当前预览：晴日", "Active: Light")}
        </span>
      </div>

      {/* 8 套双模正方形色格网格（严禁长条列表） */}
      <div
        className="tone-swatch-grid"
        role="group"
        aria-label={L("双模 UI 色调色格", "Dual-Mode UI Color Tone Swatches")}
        data-testid="tone-swatch-grid"
      >
        {COLOR_TONES.map((tone) => {
          const isActive = !isCustomThemeActive && theme.toneId === tone.id;
          const loc = localizeColorTone(tone, locale);
          const accentDot = dark ? tone.dark.accentColor : tone.light.accentColor;
          const ringColor = dark ? tone.dark.surfaceBg : tone.light.surfaceBg;
          const swatchVars: SwatchVars = {
            "--swatch-light-bg": tone.light.canvasBg,
            "--swatch-dark-bg": tone.dark.canvasBg,
            "--swatch-ring": ringColor,
          };

          return (
            <button
              key={tone.id}
              type="button"
              className={`tone-swatch-tile ${isActive ? "active" : ""}`}
              data-testid={`tone-swatch-${tone.id}`}
              aria-pressed={isActive}
              title={`${loc.name} — ${loc.description}`}
              onClick={() => applyColorTone(tone)}
            >
              <span className="tone-swatch-split" style={swatchVars}>
                <span
                  className="tone-swatch-accent"
                  style={{ backgroundColor: accentDot }}
                  aria-hidden="true"
                />
                {isActive && (
                  <span className="tone-swatch-check" aria-hidden="true">
                    <UiIcon name="check" size={10} />
                  </span>
                )}
              </span>
              <span className="tone-swatch-label">{loc.name}</span>
            </button>
          );
        })}
      </div>

      {/* 4 槽快速配色微调 */}
      <div className="theme-custom-grid">
        <div className="theme-color-item">
          <label htmlFor="calcite-theme-custom-bg">{L("画布背景色", "Canvas Background")}</label>
          <div className="theme-color-control">
            <input
              id="calcite-theme-custom-bg"
              type="color"
              data-testid="theme-custom-bg"
              aria-label={L("画布背景色", "Canvas Background")}
              value={theme.canvasBg}
              onChange={(event) =>
                patchThemePrefs({
                  curatedStyleId: null,
                  activePersonalityId: undefined,
                  customCanvasBg: event.target.value,
                  palette: { canvasBg: event.target.value },
                })
              }
            />
            <span className="theme-color-hex">{theme.canvasBg.toUpperCase()}</span>
          </div>
        </div>

        <div className="theme-color-item">
          <label htmlFor="calcite-theme-custom-dot">{L("背格 / 点阵颜色", "Backdrop / Dot Color")}</label>
          <div className="theme-color-control">
            <input
              id="calcite-theme-custom-dot"
              type="color"
              data-testid="theme-custom-dot"
              aria-label={L("背格 / 点阵颜色", "Backdrop / Dot Color")}
              value={theme.backdrop.color}
              onChange={(event) =>
                patchThemePrefs({
                  curatedStyleId: null,
                  activePersonalityId: undefined,
                  customDotColor: event.target.value,
                  backdrop: { color: event.target.value },
                })
              }
            />
            <span className="theme-color-hex">{theme.backdrop.color.toUpperCase()}</span>
          </div>
        </div>

        <div className="theme-color-item">
          <label htmlFor="calcite-theme-custom-dot-size">
            <span>{L("点径 / 线宽", "Dot / Line Weight")}</span>
            <span className="theme-color-hex">{theme.backdrop.weight.toFixed(1)}px</span>
          </label>
          <div className="theme-color-control">
            <input
              id="calcite-theme-custom-dot-size"
              type="range"
              data-testid="theme-custom-dot-size"
              aria-label={L("点径 / 线宽", "Dot / Line Weight")}
              min="0.6"
              max="3.0"
              step="0.1"
              value={theme.backdrop.weight}
              onChange={(event) => {
                const v = Number(event.target.value);
                patchThemePrefs({
                  customDotSize: v,
                  backdrop: { weight: v },
                });
              }}
            />
          </div>
        </div>

        <div className="theme-color-item">
          <label htmlFor="calcite-theme-custom-accent">{L("主题强调色", "Accent Color")}</label>
          <div className="theme-color-control">
            <input
              id="calcite-theme-custom-accent"
              type="color"
              data-testid="theme-custom-accent"
              aria-label={L("主题强调色", "Accent Color")}
              value={theme.accentColor}
              onChange={(event) =>
                patchThemePrefs({
                  curatedStyleId: null,
                  activePersonalityId: undefined,
                  customAccentColor: event.target.value,
                  palette: { accentColor: event.target.value },
                })
              }
            />
            <span className="theme-color-hex">{theme.accentColor.toUpperCase()}</span>
          </div>
        </div>
      </div>

      {/* 可折叠高级壳层色槽 */}
      <div className="appearance-advanced-box">
        <button
          type="button"
          className="appearance-advanced-toggle"
          data-testid="theme-advanced-palette-toggle"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((v) => !v)}
        >
          <span>
            {L(
              "高级壳层色槽（顶栏、面板表面、连线色、边框对比度）",
              "Advanced Shell Slots (Topbar, Surface, Edges, Borders)",
            )}
          </span>
          <UiIcon name={advancedOpen ? "chevron-up" : "chevron-down"} size={12} />
        </button>

        {advancedOpen && (
          <div className="theme-custom-grid" style={{ marginTop: 10 }}>
            <div className="theme-color-item">
              <label htmlFor="calcite-theme-topbar-bg">{L("顶栏 / 侧栏底色", "Chrome / Topbar Bg")}</label>
              <div className="theme-color-control">
                <input
                  id="calcite-theme-topbar-bg"
                  type="color"
                  data-testid="theme-custom-topbar"
                  value={theme.topbarBg}
                  onChange={(e) => patchThemePrefs({ curatedStyleId: null, palette: { topbarBg: e.target.value } })}
                />
                <span className="theme-color-hex">{theme.topbarBg.toUpperCase()}</span>
              </div>
            </div>

            <div className="theme-color-item">
              <label htmlFor="calcite-theme-surface-bg">{L("面板 / 卡片表面色", "Surface / Card Bg")}</label>
              <div className="theme-color-control">
                <input
                  id="calcite-theme-surface-bg"
                  type="color"
                  data-testid="theme-custom-surface"
                  value={theme.surfaceBg}
                  onChange={(e) => patchThemePrefs({ curatedStyleId: null, palette: { surfaceBg: e.target.value } })}
                />
                <span className="theme-color-hex">{theme.surfaceBg.toUpperCase()}</span>
              </div>
            </div>

            <div className="theme-color-item">
              <label htmlFor="calcite-theme-edge-color">{L("默认连线颜色", "Default Edge Color")}</label>
              <div className="theme-color-control">
                <input
                  id="calcite-theme-edge-color"
                  type="color"
                  data-testid="theme-custom-edge"
                  value={theme.edgeColor}
                  onChange={(e) => patchThemePrefs({ curatedStyleId: null, palette: { edgeColor: e.target.value } })}
                />
                <span className="theme-color-hex">{theme.edgeColor.toUpperCase()}</span>
              </div>
            </div>

            <div className="theme-color-item">
              <label>{L("边框对比度", "Border Contrast")}</label>
              <div className="appearance-seg-row">
                {(
                  [
                    ["soft", L("柔和", "Soft")],
                    ["normal", L("标准", "Normal")],
                    ["strong", L("锐利", "Strong")],
                  ] as Array<[BorderContrastId, string]>
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`appearance-seg-btn ${theme.borderContrast === id ? "active" : ""}`}
                    onClick={() => patchThemePrefs({ palette: { borderContrast: id } })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
