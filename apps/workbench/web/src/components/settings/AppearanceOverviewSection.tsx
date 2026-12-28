/**
 * 外观设置分区 1：总览（Overview）。
 * 包含当前风格/色调身份头卡、自适应矢量方解石徽标、晴日/昼夜/跟随系统直切、
 * 实时画布预览、快捷跳转以及中列色板令牌摘要与节点语义色锁定说明。
 */
import React, { useMemo, type ReactNode } from "react";
import { pickLocale, t, type LocaleId } from "../../lib/i18n.ts";
import { NODE_KIND_REGISTRY } from "../../lib/node-kind-registry.ts";
import {
  COLOR_TONES,
  buildPrefsFromColorTone,
  buildPrefsFromCuratedStyle,
  getBackdropSpec,
  getColorTone,
  getCuratedStyle,
  isDarkTheme,
  localizeBackdropSpec,
  localizeColorTone,
  localizeCuratedStyle,
  localizeDensity,
  localizeUiStyle,
  writeThemePrefs,
  type ResolvedTheme,
} from "../../lib/appearance/index.ts";
import { CalciteMark, UiIcon } from "../icons.tsx";
import { LiveAppearancePreview } from "./LiveAppearancePreview.tsx";
import { hasCustomPaletteOverride } from "./ThemePaletteSection.tsx";

export type AppearanceSectionTarget = "overview" | "customize" | "vault";

export interface AppearanceOverviewSectionProps {
  theme: ResolvedTheme;
  locale: LocaleId;
  schemeToggle: ReactNode;
  onNavigateSection: (section: AppearanceSectionTarget) => void;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

export const AppearanceOverviewSection: React.FC<AppearanceOverviewSectionProps> = ({
  theme,
  locale,
  schemeToggle,
  onNavigateSection,
  onNotify,
}) => {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const dark = isDarkTheme(theme);

  const curated = getCuratedStyle(theme.curatedStyleId);
  const tone = getColorTone(theme.toneId);
  const identityLoc = curated
    ? {
        title: localizeCuratedStyle(curated, locale).name,
        subtitle: localizeCuratedStyle(curated, locale).tagline,
        kindLabel: L("成型风格", "Curated Style"),
      }
    : {
        title: localizeColorTone(tone, locale).name,
        subtitle: localizeColorTone(tone, locale).description,
        kindLabel: L("双模色调", "Color Tone"),
      };

  const backdropLoc = localizeBackdropSpec(getBackdropSpec(theme.backdrop.pattern), locale);
  const uiStyleLoc = localizeUiStyle(theme.uiStyle, locale);
  const densityLoc = localizeDensity(theme.density, locale);

  const hasCustomOverride = hasCustomPaletteOverride(theme);

  const isCustomThemeActive = useMemo(() => {
    if (!hasCustomOverride) return false;
    if (curated) return true;
    const matchesAnyTone = COLOR_TONES.some((item) => {
      const slot = dark ? item.dark : item.light;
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
    curated,
    dark,
    hasCustomOverride,
    theme.accentColor,
    theme.canvasBg,
    theme.dotColor,
    theme.surfaceBg,
    theme.topbarBg,
  ]);

  const handleReset = (): void => {
    if (curated) {
      writeThemePrefs(
        buildPrefsFromCuratedStyle(theme.prefs, curated.id, {
          linkBackdrop: true,
          applyRecommendedScheme: false,
        }),
      );
      onNotify(
        L(`已恢复「${identityLoc.title}」默认配色与材质`, `Reset "${identityLoc.title}" to defaults`),
        "info",
      );
      return;
    }
    const basePrefs = buildPrefsFromColorTone(
      {
        version: 2,
        presetId: theme.prefs.presetId,
        schemePreference: theme.schemePreference,
        linkBackdropOnPreset: theme.linkBackdropOnPreset,
        uiStyle: theme.uiStyle,
        density: theme.density,
        savedProfiles: theme.savedProfiles,
      },
      tone.id,
    );
    writeThemePrefs(basePrefs);
    onNotify(
      L(`已恢复「${identityLoc.title}」默认配色`, `Reset "${identityLoc.title}" to default colors`),
      "info",
    );
  };

  return (
    <div style={{ display: "grid", gap: 14, minWidth: 0 }} data-testid="appearance-overview-section">
      {/* 身份头卡 + 晴日/夜晚/跟随系统直切 */}
      <section className="paper-panel appearance-identity-card">
        <div className="appearance-identity-row">
          <div className="appearance-identity-brand">
            <CalciteMark size={38} />
            <div className="appearance-identity-text">
              <div className="appearance-identity-title-row">
                <h3 className="appearance-identity-title">{identityLoc.title}</h3>
                <span className="tag" style={{ fontSize: 10 }}>{identityLoc.kindLabel}</span>
                {isCustomThemeActive && (
                  <span
                    className="tag yellow"
                    data-testid="theme-custom-badge"
                    style={{ fontSize: 10.5, fontWeight: 600 }}
                  >
                    {locale === "zh-CN" ? "当前：自定义配色" : t("settings.customBadge", locale)}
                  </span>
                )}
              </div>
              <p className="appearance-identity-desc">{identityLoc.subtitle}</p>
            </div>
          </div>

          <div className="appearance-identity-controls">
            {schemeToggle}
            {(hasCustomOverride || isCustomThemeActive) && (
              <button
                type="button"
                className="btn tiny ghost"
                data-testid="theme-reset-btn"
                onClick={handleReset}
              >
                <UiIcon name="rotate-ccw" size={12} />
                <span>{t("settings.resetPreset", locale)}</span>
              </button>
            )}
          </div>
        </div>

        <div className="appearance-identity-badges">
          <span className="tag" style={{ fontSize: 10.5 }}>
            <UiIcon name={dark ? "moon" : "sun"} size={11} />{" "}
            {theme.schemePreference === "system"
              ? L(`跟随系统（${dark ? "夜间" : "晴日"}）`, `System (${dark ? "Dark" : "Light"})`)
              : dark
                ? L("夜间模式", "Dark Mode")
                : L("晴日模式", "Light Mode")}
          </span>
          <span className="tag" style={{ fontSize: 10.5 }}>
            <UiIcon name="grid" size={11} /> {backdropLoc.name}
          </span>
          <span className="tag" style={{ fontSize: 10.5 }}>
            <UiIcon name="layers" size={11} /> {uiStyleLoc.name}
          </span>
          <span className="tag" style={{ fontSize: 10.5 }}>
            <UiIcon name="layout" size={11} /> {densityLoc.name}
          </span>
        </div>
      </section>

      {/* 实时微缩画布与顶栏预览 */}
      <LiveAppearancePreview
        theme={theme}
        locale={locale}
        onNotify={onNotify}
        onOpenVault={() => onNavigateSection("vault")}
      />

      {/* 快捷跳转卡片 */}
      <div className="appearance-quick-jumps">
        <button
          type="button"
          className="appearance-jump-card"
          data-testid="appearance-jump-customize"
          onClick={() => onNavigateSection("customize")}
        >
          <span className="appearance-jump-main">
            <span className="appearance-jump-icon" aria-hidden="true">
              <UiIcon name="palette" size={15} />
            </span>
            <span className="appearance-jump-text">
              <strong>{L("定制色调、画布底格与组件风格", "Customize Tone, Backdrop & Style")}</strong>
              <span>{L("8 套双模色格 · 10 种底格 · 5 套组件风格", "8 dual-mode swatches · 10 backdrops · 5 styles")}</span>
            </span>
          </span>
          <UiIcon name="chevron-right" size={14} />
        </button>

        <button
          type="button"
          className="appearance-jump-card"
          data-testid="appearance-jump-vault"
          onClick={() => onNavigateSection("vault")}
        >
          <span className="appearance-jump-main">
            <span className="appearance-jump-icon" aria-hidden="true">
              <UiIcon name="sparkles" size={15} />
            </span>
            <span className="appearance-jump-text">
              <strong>{L("风格仓库与成型 UI 风格", "Style Vault & Curated Styles")}</strong>
              <span>
                {L(
                  `8 套成型风格 · 已收藏 ${theme.savedProfiles.length} 套`,
                  `8 curated styles · ${theme.savedProfiles.length} saved`,
                )}
              </span>
            </span>
          </span>
          <UiIcon name="chevron-right" size={14} />
        </button>
      </div>
    </div>
  );
};

export interface AppearanceOverviewSubProps {
  theme: ResolvedTheme;
  locale: LocaleId;
}

export const AppearanceOverviewSubTop: React.FC<AppearanceOverviewSubProps> = ({ theme, locale }) => {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const tokens = [
    { label: L("画布底色", "Canvas"), hex: theme.canvasBg },
    { label: L("顶栏底色", "Topbar"), hex: theme.topbarBg },
    { label: L("卡片表面", "Surface"), hex: theme.surfaceBg },
    { label: L("强调色", "Accent"), hex: theme.accentColor },
    { label: L("底格纹路", "Backdrop"), hex: theme.backdrop.color },
    { label: L("默认连线", "Edge"), hex: theme.edgeColor },
  ];

  return (
    <section className="paper-panel" style={{ display: "grid", gap: 10, minWidth: 0 }}>
      <span className="eyebrow" style={{ margin: 0 }}>
        {L("当前生效色板令牌", "Active Palette Tokens")}
      </span>
      <p className="hint" style={{ margin: 0 }}>
        {L(
          "切换晴日或夜间模式时，系统自动解析当前色调或成型风格对应的双模色槽，不会丢失你的定制选项。",
          "Switching Light/Dark resolves the paired palette for your active tone or curated style without discarding custom choices.",
        )}
      </p>
      <div className="appearance-token-strip">
        {tokens.map((item) => (
          <div key={item.label} className="appearance-token-chip">
            <span
              className="appearance-token-swatch"
              style={{ backgroundColor: item.hex }}
              aria-hidden="true"
            />
            <span className="appearance-token-meta">
              <span>{item.label}</span>
              <code>{item.hex.toUpperCase()}</code>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
};

export const AppearanceOverviewSubBottom: React.FC<AppearanceOverviewSubProps> = ({ theme, locale }) => {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const lockedRoles = [
    { label: L("任务输入", "Source"), color: NODE_KIND_REGISTRY.source.color },
    { label: L("AI 角色", "Agent"), color: NODE_KIND_REGISTRY.worker.color },
    { label: L("评审分支", "Judge"), color: NODE_KIND_REGISTRY.judge.color },
    { label: L("脚本工具", "Script"), color: NODE_KIND_REGISTRY.script.color },
    { label: L("产物交付", "Delivery"), color: NODE_KIND_REGISTRY.sink.color },
  ];

  return (
    <section className="paper-panel" style={{ display: "grid", gap: 10, minWidth: 0 }}>
      <span className="eyebrow" style={{ margin: 0 }}>
        {L("节点语义色锁定保证", "Locked Node Semantic Hues")}
      </span>
      <p className="hint" style={{ margin: 0 }}>
        {L(
          "无论切换任何成型风格、色调或暗黑模式，画布上各类工作流节点的语义色条始终保持锁定，确保跨风格识别一致。",
          "Across every theme, tone, and dark mode, workflow node role hues stay strictly locked for instant visual recognition.",
        )}
      </p>
      <div className="appearance-semantic-lock-row">
        {lockedRoles.map((role) => (
          <span key={role.label} className="appearance-semantic-pill">
            <span
              className="appearance-semantic-dot"
              style={{ backgroundColor: role.color }}
              aria-hidden="true"
            />
            <span>{role.label}</span>
          </span>
        ))}
      </div>
      <div className="appearance-sidebar-summary" style={{ borderTop: "1px dashed var(--border)", paddingTop: 8 }}>
        <div className="appearance-sidebar-row">
          <span>{L("视觉性能总档", "FX Profile")}</span>
          <strong>{theme.fx.profile}</strong>
        </div>
        <div className="appearance-sidebar-row">
          <span>{L("毛玻璃模糊", "Glass Blur")}</span>
          <strong>{theme.fx.glassBlurPx}px</strong>
        </div>
        <div className="appearance-sidebar-row">
          <span>{L("网格吸附", "Grid Snap")}</span>
          <strong>{theme.backdrop.snapToBackdropGrid ? L("已开启", "On") : L("关闭", "Off")}</strong>
        </div>
      </div>
    </section>
  );
};
