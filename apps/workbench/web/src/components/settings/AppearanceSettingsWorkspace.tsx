/**
 * 设置页「外观」三分区独立工作区（严格遵循 Calcite 三栏 SettingsSubnavLayout 标准）。
 * 分区：
 *   1. overview  — 总览（身份头卡、晴日/夜晚/跟随系统直切、实时预览、快捷跳转）
 *   2. customize — 定制（8 套双模 UI 色调正方形色格、10 种画布底格、5 套组件风格与软特效）
 *   3. vault     — 风格仓库与成型 UI 风格（8 套品牌矢量方格 + 个人风格仓库管理）
 * 注：语言与交互习惯已完整独立迁至「习惯与快捷键」设置页。
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { getIdeHostConfig } from "../../api/ide-host-bridge.ts";
import { pickLocale, t, useLocale } from "../../lib/i18n.ts";
import {
  COLOR_TONES,
  CURATED_UI_STYLES,
  applyThemeToDocument,
  getBackdropSpec,
  getColorTone,
  getCuratedStyle,
  isDarkTheme,
  localizeBackdropSpec,
  localizeColorTone,
  localizeCuratedStyle,
  localizeUiStyle,
  patchThemePrefs,
  readThemePrefs,
  resolveTheme,
  useThemePrefs,
  type SchemePreference,
} from "../../lib/appearance/index.ts";
import {
  applyInstalledThemePack,
  clearActiveThemePack,
  fetchInstalledThemePacks,
  useActiveThemePack,
  type InstalledThemePack,
} from "../../lib/appearance-theme.ts";
import { loadSession } from "../../shell/useWorkbenchModalsAndHotkeys.ts";
import { serverTruth } from "../../store/index.ts";
import { SettingsSubnavLayout, type SettingsSubnavItem } from "../SettingsSubnavLayout.tsx";
import { UiIcon } from "../icons.tsx";
import {
  AppearanceCustomizeSection,
  AppearanceCustomizeSubBottom,
  AppearanceCustomizeSubTop,
} from "./AppearanceCustomizeSection.tsx";
import {
  AppearanceOverviewSection,
  AppearanceOverviewSubBottom,
  AppearanceOverviewSubTop,
  type AppearanceSectionTarget,
} from "./AppearanceOverviewSection.tsx";
import {
  CuratedStylesPanel,
  InstalledThemePacksPanel,
  StyleVaultPanel,
  StyleVaultSubTop,
  type InstalledThemePacksPanelProps,
} from "./StyleVaultSection.tsx";
import "../../styles/appearance-revamp.css";

export interface AppearanceSettingsWorkspaceProps {
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  baseUrl?: string;
  authToken?: string;
}

const SECTION_ORDER: readonly AppearanceSectionTarget[] = ["overview", "customize", "vault"];

export const AppearanceSettingsWorkspace: React.FC<AppearanceSettingsWorkspaceProps> = ({
  onNotify,
  baseUrl,
  authToken,
}) => {
  const theme = useThemePrefs();
  const activeThemePack = useActiveThemePack();
  const [installedThemePacks, setInstalledThemePacks] = useState<InstalledThemePack[]>([]);
  const [loadingThemePacks, setLoadingThemePacks] = useState(false);
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [activeSection, setActiveSection] = useState<AppearanceSectionTarget>("overview");
  const dark = isDarkTheme(theme);

  const loadThemePacks = useCallback(async (signal?: AbortSignal): Promise<void> => {
    const conn = serverTruth.getSnapshot().connection;
    const explicitBase = (baseUrl ?? "").trim();
    const resolvedBase = explicitBase || (conn.connected && conn.mode === "live" ? conn.baseUrl : "");
    if (!resolvedBase) {
      setInstalledThemePacks([]);
      return;
    }
    const resolvedToken = authToken ?? getIdeHostConfig()?.token ?? loadSession().connection?.token ?? "";
    setLoadingThemePacks(true);
    try {
      const packs = await fetchInstalledThemePacks(resolvedBase, resolvedToken, signal);
      if (!signal?.aborted) setInstalledThemePacks(packs);
    } catch (err) {
      if (!signal?.aborted) {
        console.debug("[AppearanceSettingsWorkspace] theme-pack hydration skipped:", err);
      }
    } finally {
      if (!signal?.aborted) setLoadingThemePacks(false);
    }
  }, [baseUrl, authToken]);

  useEffect(() => {
    const ctrl = new AbortController();
    void loadThemePacks(ctrl.signal);
    return () => ctrl.abort();
  }, [loadThemePacks]);

  const curated = getCuratedStyle(theme.curatedStyleId);
  const tone = getColorTone(theme.toneId);
  const activeIdentityName = activeThemePack
    ? activeThemePack.name
    : curated
      ? localizeCuratedStyle(curated, locale).name
      : localizeColorTone(tone, locale).name;
  const backdropName = localizeBackdropSpec(getBackdropSpec(theme.backdrop.pattern), locale).name;
  const uiStyleName = localizeUiStyle(theme.uiStyle, locale).name;

  const handleApplyThemePack = useCallback((pack: InstalledThemePack): void => {
    const applied = applyInstalledThemePack(pack);
    if (applied) {
      onNotify(
        pickLocale(locale, `已应用主题包「${applied.name}」`, `Applied theme pack "${applied.name}"`),
        "success",
      );
    }
  }, [locale, onNotify]);

  const handleClearThemePack = useCallback((): void => {
    clearActiveThemePack({
      restoreBase: () => applyThemeToDocument(resolveTheme(readThemePrefs())),
    });
    onNotify(
      pickLocale(locale, "已恢复基础外观主题", "Cleared theme pack and restored base theme"),
      "info",
    );
  }, [locale, onNotify]);

  const handleSelectScheme = (nextScheme: SchemePreference): void => {
    clearActiveThemePack({ skipBaseReapply: true });
    const preservedBorderContrast = theme.prefs.palette?.borderContrast;
    patchThemePrefs({
      schemePreference: nextScheme,
      customCanvasBg: undefined,
      customDotColor: undefined,
      palette: preservedBorderContrast ? { borderContrast: preservedBorderContrast } : undefined,
    });
    if (nextScheme === "light") {
      onNotify(
        L(`已切换晴日模式（保留「${activeIdentityName}」）`, `Switched to Light mode (${activeIdentityName})`),
        "info",
      );
    } else if (nextScheme === "dark") {
      onNotify(
        L(`已切换夜间模式（保留「${activeIdentityName}」）`, `Switched to Dark mode (${activeIdentityName})`),
        "info",
      );
    } else {
      onNotify(L("外观已切换为跟随系统明暗", "Appearance set to follow system scheme"), "info");
    }
  };

  const schemeToggleNode = (
    <div
      className="appearance-scheme-bar"
      role="group"
      aria-label={L("明暗模式快捷切换", "Color Scheme Toggle")}
    >
      <button
        type="button"
        className={`appearance-scheme-btn ${theme.schemePreference === "light" || (!dark && theme.schemePreference !== "system") ? "active" : ""}`}
        data-testid="theme-scheme-light"
        aria-pressed={theme.schemePreference !== "system" && !dark}
        onClick={() => handleSelectScheme("light")}
      >
        <UiIcon name="sun" size={12} />
        <span>{t("settings.schemeLight", locale)}</span>
      </button>
      <button
        type="button"
        className={`appearance-scheme-btn ${theme.schemePreference === "dark" || (dark && theme.schemePreference !== "system") ? "active" : ""}`}
        data-testid="theme-scheme-dark"
        aria-pressed={theme.schemePreference !== "system" && dark}
        onClick={() => handleSelectScheme("dark")}
      >
        <UiIcon name="moon" size={12} />
        <span>{t("settings.schemeDark", locale)}</span>
      </button>
      <button
        type="button"
        className={`appearance-scheme-btn ${theme.schemePreference === "system" ? "active" : ""}`}
        data-testid="theme-scheme-system"
        aria-pressed={theme.schemePreference === "system"}
        onClick={() => handleSelectScheme("system")}
      >
        <UiIcon name="monitor" size={12} />
        <span>{L("跟随系统", "System")}</span>
      </button>
    </div>
  );

  const navItems = useMemo<readonly SettingsSubnavItem<AppearanceSectionTarget>[]>(
    () => [
      {
        id: "overview",
        label: L("总览", "Overview"),
        description: L("昼夜切换、实时预览与快速操作", "Day/Night switch & live preview"),
        icon: "eye",
        badge: dark ? L("夜间", "Dark") : L("晴日", "Light"),
      },
      {
        id: "customize",
        label: L("定制", "Customize"),
        description: L("UI 色调色格、画布底格与组件风格", "Tone swatches, backdrop & style"),
        icon: "palette",
        badge: COLOR_TONES.length,
      },
      {
        id: "vault",
        label: L("风格仓库与成型风格", "Vault & Curated"),
        description: L("8 套成型 UI 风格与个人风格仓库", "8 curated styles & saved vault"),
        icon: "sparkles",
        badge: `${CURATED_UI_STYLES.length}+${theme.savedProfiles.length + installedThemePacks.length}`,
      },
    ],
    [dark, locale, theme.savedProfiles.length, installedThemePacks.length],
  );

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, currentIdx: number): void => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft" && event.key !== "Home" && event.key !== "End") {
      return;
    }
    event.preventDefault();
    const len = SECTION_ORDER.length;
    const nextIdx =
      event.key === "ArrowRight"
        ? (currentIdx + 1) % len
        : event.key === "ArrowLeft"
          ? (currentIdx - 1 + len) % len
          : event.key === "Home"
            ? 0
            : len - 1;
    const nextId = SECTION_ORDER[nextIdx]!;
    setActiveSection(nextId);
  };

  const themePacksPanelProps: InstalledThemePacksPanelProps = {
    locale,
    packs: installedThemePacks,
    activePack: activeThemePack,
    loading: loadingThemePacks,
    onApplyPack: handleApplyThemePack,
    onClearPack: handleClearThemePack,
    onRefresh: () => void loadThemePacks(),
  };

  let mainContent: React.ReactNode;
  let subTopContent: React.ReactNode;
  let subBottomContent: React.ReactNode;

  if (activeSection === "overview") {
    mainContent = (
      <div style={{ display: "grid", gap: 14, minWidth: 0 }}>
        <AppearanceOverviewSection
          theme={theme}
          locale={locale}
          schemeToggle={schemeToggleNode}
          onNavigateSection={setActiveSection}
          onNotify={onNotify}
        />
        {installedThemePacks.length > 0 || activeThemePack ? (
          <InstalledThemePacksPanel {...themePacksPanelProps} />
        ) : null}
      </div>
    );
    subTopContent = <AppearanceOverviewSubTop theme={theme} locale={locale} />;
    subBottomContent = <AppearanceOverviewSubBottom theme={theme} locale={locale} />;
  } else if (activeSection === "customize") {
    mainContent = <AppearanceCustomizeSection theme={theme} locale={locale} onNotify={onNotify} />;
    subTopContent = <AppearanceCustomizeSubTop theme={theme} locale={locale} onNotify={onNotify} />;
    subBottomContent = <AppearanceCustomizeSubBottom theme={theme} locale={locale} onNotify={onNotify} />;
  } else {
    mainContent = <CuratedStylesPanel theme={theme} locale={locale} onNotify={onNotify} />;
    subTopContent = <StyleVaultSubTop theme={theme} locale={locale} onNotify={onNotify} />;
    subBottomContent = (
      <StyleVaultPanel
        theme={theme}
        locale={locale}
        onNotify={onNotify}
        themePacks={themePacksPanelProps}
      />
    );
  }

  const sidebarFooter = (
    <div className="appearance-sidebar-summary">
      <div className="appearance-sidebar-row">
        <span>{L("当前外观", "Active")}</span>
        <strong title={activeIdentityName}>{activeIdentityName}</strong>
      </div>
      <div className="appearance-sidebar-row">
        <span>{L("底格", "Backdrop")}</span>
        <strong>{backdropName}</strong>
      </div>
      <div className="appearance-sidebar-row">
        <span>{L("组件风格", "Style")}</span>
        <strong>{uiStyleName}</strong>
      </div>
    </div>
  );

  return (
    <div className="settings-appearance-layout" data-testid="settings-appearance-panel">
      {/* 顶部零抖动三分区导航（支持方向键切换与强制高对比模式） */}
      <div className="appearance-subtabs-bar">
        <div
          className="appearance-subtabs-list"
          role="tablist"
          aria-label={L("外观设置分区", "Appearance Sections")}
        >
          {navItems.map((item, idx) => {
            const selected = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                className="appearance-subtab-btn"
                data-testid={`appearance-tab-${item.id}`}
                onClick={() => setActiveSection(item.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
              >
                <UiIcon name={item.icon} size={13} />
                <span>{item.label}</span>
                {item.badge !== undefined && (
                  <span className="appearance-subtab-count">{item.badge}</span>
                )}
              </button>
            );
          })}
        </div>

        <div className="appearance-subtabs-status">
          <span
            className="appearance-status-dot"
            style={{ backgroundColor: theme.accentColor }}
            aria-hidden="true"
          />
          <span>{activeIdentityName}</span>
          <span>/</span>
          <span>{dark ? L("夜间", "Dark") : L("晴日", "Light")}</span>
        </div>
      </div>

      {/* Calcite 标准三栏子导航工作区 */}
      <SettingsSubnavLayout
        navTitle={L("外观分区", "Appearance")}
        navAriaLabel={L("外观设置侧边导航", "Appearance Sub-navigation")}
        items={navItems}
        activeId={activeSection}
        onSelect={setActiveSection}
        main={mainContent}
        subTop={subTopContent}
        subBottom={subBottomContent}
        sidebarFooter={sidebarFooter}
        testId="settings-appearance-subnav"
      />
    </div>
  );
};
