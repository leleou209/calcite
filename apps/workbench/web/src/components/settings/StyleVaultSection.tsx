/**
 * 外观设置分区 3：风格仓库与成型 UI 风格（Style Vault & Curated UI Styles）。
 * - Part A：8 套成型 UI 风格（正方形品牌/风格矢量方格，严禁长条卡片，原生支持晴日/夜间双模）；
 * - Part B：风格仓库（IME 安全新建/重命名、应用、导出单份/全量 JSON、导入 JSON、带 ConfirmDialog 删除）。
 */
import React, { useRef, useState, type CSSProperties } from "react";
import { clearActiveThemePack, type InstalledThemePack } from "../../lib/appearance-theme.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import {
  CURATED_UI_STYLES,
  MAX_SAVED_APPEARANCE_PROFILES,
  applyAppearanceProfile,
  buildPrefsFromCuratedStyle,
  contrastInkForHex,
  deleteAppearanceProfile,
  exportAppearanceJson,
  exportAppearanceProfileJson,
  getBackdropSpec,
  importAppearanceJson,
  localizeCuratedStyle,
  localizeUiStyle,
  patchThemePrefs,
  renameAppearanceProfile,
  resolveCuratedStyleBackdrop,
  resolveCuratedStylePalette,
  resolveTheme,
  saveCurrentAppearanceProfile,
  writeThemePrefs,
  type CuratedStyleSpec,
  type ResolvedTheme,
  type SavedAppearanceProfile,
} from "../../lib/appearance/index.ts";
import { BackdropPatternSvg } from "../canvas/CanvasBackdrop.tsx";
import { useConfirmDialog } from "../ConfirmAction.tsx";
import { UiIcon } from "../icons.tsx";
import { CuratedStyleLogo } from "./CuratedStyleLogos.tsx";
import { LiveAppearancePreview } from "./LiveAppearancePreview.tsx";

export interface InstalledThemePacksPanelProps {
  locale: LocaleId;
  packs: readonly InstalledThemePack[];
  activePack: InstalledThemePack | null;
  loading?: boolean;
  onApplyPack: (pack: InstalledThemePack) => void;
  onClearPack: () => void;
  onRefresh?: () => void;
}

export interface StyleVaultSectionProps {
  theme: ResolvedTheme;
  locale: LocaleId;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  themePacks?: InstalledThemePacksPanelProps;
}

interface CuratedStageVars extends CSSProperties {
  "--curated-stage-surface"?: string;
  "--curated-stage-border"?: string;
}

const THUMB_VP = { x: 0, y: 0, zoom: 1 } as const;

function formatSavedTime(ts: number, locale: LocaleId): string {
  try {
    return new Date(ts).toLocaleDateString(locale === "en-US" ? "en-US" : "zh-CN", {
      month: "short",
      day: "numeric",
    });
  } catch (err) {
    void err;
    return "";
  }
}

/** Part A（左列 main）：8 套成型 Agent UI 风格正方形方格。 */
export const CuratedStylesPanel: React.FC<StyleVaultSectionProps> = ({ theme, locale, onNotify }) => {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);

  const handleApplyCuratedStyle = (style: CuratedStyleSpec): void => {
    const loc = localizeCuratedStyle(style, locale);
    clearActiveThemePack({ skipBaseReapply: true });
    const next = buildPrefsFromCuratedStyle(theme.prefs, style.id, {
      linkBackdrop: theme.linkBackdropOnPreset,
      applyRecommendedScheme: true,
    });
    writeThemePrefs(next);
    onNotify(L(`已应用成型 UI 风格：${loc.name}`, `Applied curated UI style: ${loc.name}`), "info");
  };

  return (
    <section
      className="paper-panel"
      data-testid="appearance-curated-styles"
      style={{ display: "grid", gap: 14, minWidth: 0 }}
    >
      <div className="appearance-section-head">
        <div>
          <span className="eyebrow" style={{ margin: 0 }}>
            {L(`成型 UI 风格（${CURATED_UI_STYLES.length} 套双模方格）`, `Curated UI Styles (${CURATED_UI_STYLES.length})`)}
          </span>
          <p className="hint" style={{ margin: "4px 0 0" }}>
            {L(
              "每套风格整合色彩、底格与组件材质，点击即呈现标志性外观，并可在总览中随时自由切换晴日/夜晚。",
              "Each curated style pairs palette, backdrop, and component craft with full Light & Dark support.",
            )}
          </p>
        </div>

        <label className="appearance-inline-toggle">
          <input
            type="checkbox"
            data-testid="theme-link-backdrop-toggle"
            checked={theme.linkBackdropOnPreset}
            onChange={(e) => patchThemePrefs({ linkBackdropOnPreset: e.target.checked })}
          />
          <span>{L("切风格时联动背格", "Link backdrop on style switch")}</span>
        </label>
      </div>

      {/* 8 套正方形方格（aspect-ratio: 1 / 1，严禁长条） */}
      <div
        className="curated-style-grid"
        role="group"
        aria-label={L("成型 UI 风格", "Curated Agent UI Styles")}
      >
        {CURATED_UI_STYLES.map((style) => {
          const active = theme.curatedStyleId === style.id;
          const loc = localizeCuratedStyle(style, locale);
          const previewScheme = active ? theme.colorScheme : style.recommendedScheme;
          const previewDark = previewScheme === "dark";
          const stagePalette = resolveCuratedStylePalette(style.id, previewScheme);
          const lightPalette = resolveCuratedStylePalette(style.id, "light");
          const darkPalette = resolveCuratedStylePalette(style.id, "dark");
          const rawBackdrop = resolveCuratedStyleBackdrop(style.id, previewScheme);
          const spec = getBackdropSpec(rawBackdrop.pattern ?? "dots");
          const styleLabel = localizeUiStyle(style.uiStyle, locale).name;

          const thumbBackdrop = {
            pattern: rawBackdrop.pattern ?? "dots",
            color: rawBackdrop.color ?? stagePalette.dotColor,
            opacity: Math.min(
              0.78,
              (rawBackdrop.opacity ?? (previewDark ? spec.defaultOpacityDark : spec.defaultOpacityLight)) + 0.14,
            ),
            gap: Math.max(9, Math.round((rawBackdrop.gap ?? spec.defaultGap) * 0.44)),
            weight: rawBackdrop.weight ?? spec.defaultWeight,
            majorEvery: 5,
            showMajorLines: rawBackdrop.showMajorLines ?? true,
            showMarginLine: false,
            marginLineColor: "",
            marginAnchor: "viewport" as const,
            adaptiveZoomFade: false,
            syncSubCanvas: true,
            snapToBackdropGrid: false,
          };

          const stageStyle: CuratedStageVars = {
            backgroundColor: stagePalette.canvasBg,
            borderBottomColor: stagePalette.borderColor,
            "--curated-stage-surface": stagePalette.surfaceBg,
            "--curated-stage-border": stagePalette.borderStrong,
          };

          return (
            <button
              key={style.id}
              type="button"
              className={`curated-style-tile ${active ? "active" : ""}`}
              data-testid={`curated-style-${style.id}`}
              aria-pressed={active}
              title={`${loc.name} — ${loc.tagline}`}
              onClick={() => handleApplyCuratedStyle(style)}
            >
              <div className="curated-style-stage" style={stageStyle}>
                <BackdropPatternSvg backdrop={thumbBackdrop} viewport={THUMB_VP} isThumbnail />

                {/* 左上角双模指示点（晴日底色 + 夜间底色） */}
                <span
                  className="curated-dual-dots"
                  title={L("支持晴日与夜间双模", "Supports both Light & Dark modes")}
                  aria-hidden="true"
                >
                  <span
                    className="curated-dual-dot"
                    style={{ backgroundColor: lightPalette.canvasBg }}
                  />
                  <span
                    className="curated-dual-dot"
                    style={{ backgroundColor: darkPalette.canvasBg }}
                  />
                </span>

                {/* 右上角当前选中勾标 */}
                {active && (
                  <span
                    className="curated-active-badge"
                    style={{
                      backgroundColor: stagePalette.accentColor,
                      color: contrastInkForHex(stagePalette.accentColor),
                    }}
                    aria-hidden="true"
                  >
                    <UiIcon name="check" size={11} />
                  </span>
                )}

                {/* 居中 32x32 品牌/风格矢量徽章 */}
                <span
                  className="curated-style-emblem"
                  style={{
                    backgroundColor: stagePalette.surfaceBg,
                    borderColor: stagePalette.borderColor,
                  }}
                >
                  <CuratedStyleLogo
                    styleId={style.id}
                    size={32}
                    accentColor={stagePalette.accentColor}
                    inkColor={stagePalette.textPrimary}
                    canvasBg={stagePalette.canvasBg}
                    surfaceBg={stagePalette.surfaceBg}
                    dark={previewDark}
                  />
                </span>
              </div>

              <div className="curated-style-footer">
                <div className="curated-style-name-row">
                  <span className="curated-style-name">{loc.name}</span>
                  <span className="curated-style-tag">{styleLabel}</span>
                </div>
                <span className="curated-style-tagline">{loc.tagline}</span>
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
};

/** Spec v2 自制 / 外置主题包实时注入区（`/api/apps` `contributes.themes`）。 */
export const InstalledThemePacksPanel: React.FC<InstalledThemePacksPanelProps> = ({
  locale,
  packs,
  activePack,
  loading,
  onApplyPack,
  onClearPack,
  onRefresh,
}) => {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  return (
    <section
      className="paper-panel"
      data-testid="appearance-theme-packs-section"
      style={{ display: "grid", gap: 12, minWidth: 0 }}
    >
      <div className="appearance-section-head">
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className="eyebrow" style={{ margin: 0 }}>
              {L("已安装主题包 · SPEC V2", "Installed Theme Packs · Spec v2")}
            </span>
            <span className="tag mono" style={{ fontSize: 10 }}>
              {packs.length}
            </span>
          </div>
          <p className="hint" style={{ margin: "4px 0 0" }}>
            {L(
              "自动发现工作区或个人目录中安装的 Calcite Spec v2 主题包，点击即实时注入全站语义色槽并持久化。",
              "Auto-discovers installed Spec v2 theme packs and injects their semantic CSS tokens live with reload persistence.",
            )}
          </p>
        </div>
        <div className="appearance-preview-actions">
          {activePack ? (
            <button
              type="button"
              className="btn tiny warn"
              data-testid="theme-pack-clear-btn"
              onClick={onClearPack}
            >
              <UiIcon name="refresh" size={11} />
              <span>{L("恢复默认主题", "Clear Theme Pack")}</span>
            </button>
          ) : null}
          {onRefresh ? (
            <button
              type="button"
              className="btn tiny ghost"
              data-testid="theme-pack-refresh-btn"
              disabled={loading}
              onClick={onRefresh}
            >
              <UiIcon name="refresh" size={11} />
              <span>{loading ? L("扫描中…", "Scanning…") : L("刷新", "Refresh")}</span>
            </button>
          ) : null}
        </div>
      </div>

      {packs.length === 0 ? (
        <p className="hint" data-testid="theme-pack-empty" style={{ margin: 0 }}>
          {activePack
            ? L(
                `当前正应用已缓存主题包「${activePack.name}」。可在「应用与扩展」中创建更多 Spec v2 原生主题包。`,
                `Currently applying cached theme pack "${activePack.name}". Create more theme packs in Apps & Extensions.`,
              )
            : L(
                "尚未发现已安装的 Spec v2 主题包。前往「应用与扩展 → + 创建自制应用 → 原生主题包」即可创建。",
                "No Spec v2 theme packs installed yet. Create one under Apps & Extensions -> + New Custom App -> Theme Pack.",
              )}
        </p>
      ) : (
        <div className="style-vault-grid">
          {packs.map((pack) => {
            const isActive = activePack?.id === pack.id;
            const bgSwatch = pack.tokens["--canvas-bg"] || pack.tokens["--bg"] || "var(--surface-0)";
            const surfaceSwatch = pack.tokens["--surface"] || pack.tokens["--surface-1"] || "var(--surface-1)";
            const accentSwatch = pack.tokens["--accent"] || "var(--accent)";
            const borderSwatch = pack.tokens["--border"] || "var(--border)";
            const inkSwatch = pack.tokens["--ink"] || "var(--text-1)";
            return (
              <div
                key={pack.id}
                className="style-vault-card"
                data-testid={`theme-pack-card-${pack.id}`}
                data-app-id={pack.appId}
                data-active={isActive ? "true" : "false"}
              >
                <div
                  className="style-vault-swatch-bar"
                  style={{ backgroundColor: bgSwatch, borderBottomColor: borderSwatch }}
                >
                  <span className="style-vault-swatch-dots" aria-hidden="true">
                    <span
                      className="style-vault-swatch-dot"
                      style={{ backgroundColor: surfaceSwatch, borderColor: borderSwatch }}
                    />
                    <span
                      className="style-vault-swatch-dot"
                      style={{ backgroundColor: accentSwatch, borderColor: surfaceSwatch }}
                    />
                  </span>
                  <span
                    className="tag"
                    style={{
                      fontSize: 9,
                      padding: "1px 5px",
                      background: surfaceSwatch,
                      color: inkSwatch,
                      borderColor: borderSwatch,
                    }}
                  >
                    {pack.scheme === "dark" ? L("夜间", "Dark") : L("晴日", "Light")}
                  </span>
                </div>
                <div className="style-vault-body">
                  <span className="style-vault-name" title={pack.name}>
                    {pack.name}
                  </span>
                  <div className="style-vault-meta">
                    <span className="mono">{pack.appId}</span>
                    <span>v{pack.version}</span>
                  </div>
                </div>
                <div className="style-vault-actions">
                  <button
                    type="button"
                    className={`btn tiny ${isActive ? "primary" : ""}`}
                    data-testid={`theme-pack-apply-${pack.id}`}
                    aria-pressed={isActive}
                    onClick={() => onApplyPack(pack)}
                  >
                    {isActive ? L("已应用", "Applied") : L("应用主题包", "Apply Pack")}
                  </button>
                  <span className="tag mono" style={{ fontSize: 9 }}>
                    {Object.keys(pack.tokens).length} {L("色槽", "tokens")}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};

/** Part B（中列 subBottom）：风格仓库（保存、应用、重命名、导入/导出、安全删除）。 */
export const StyleVaultPanel: React.FC<StyleVaultSectionProps> = ({ theme, locale, onNotify, themePacks }) => {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const confirmDialog = useConfirmDialog();
  const [newName, setNewName] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleSaveCurrent = (): void => {
    const label = newName.trim() || L("我的自定义风格", "My Custom Style");
    const { profile } = saveCurrentAppearanceProfile(label);
    setNewName("");
    onNotify(L(`已存入风格仓库：${profile.name}`, `Saved to Style Vault: ${profile.name}`), "success");
  };

  const handleApplyProfile = (profile: SavedAppearanceProfile): void => {
    clearActiveThemePack({ skipBaseReapply: true });
    applyAppearanceProfile(profile.id);
    onNotify(L(`已应用风格方案：${profile.name}`, `Applied saved style: ${profile.name}`), "info");
  };

  const startRename = (profile: SavedAppearanceProfile): void => {
    setRenamingId(profile.id);
    setRenameDraft(profile.name);
  };

  const commitRename = (profileId: string): void => {
    const trimmed = renameDraft.trim();
    setRenamingId(null);
    if (!trimmed) return;
    renameAppearanceProfile(profileId, trimmed);
    onNotify(L(`已重命名为：${trimmed}`, `Renamed to: ${trimmed}`), "info");
  };

  const handleExportCurrent = (): void => {
    try {
      const json = exportAppearanceJson();
      const blob = new Blob([json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `calcite-style-${theme.curatedStyleId ?? theme.toneId}.json`;
      a.click();
      URL.revokeObjectURL(url);
      onNotify(L("已导出当前外观配置 JSON", "Exported appearance JSON"), "success");
    } catch (err) {
      onNotify(L(`导出失败：${(err as Error).message}`, `Export failed: ${(err as Error).message}`), "error");
    }
  };

  const handleExportProfile = (profile: SavedAppearanceProfile): void => {
    try {
      const json = exportAppearanceProfileJson(profile.id);
      if (!json) return;
      const blob = new Blob([json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `calcite-vault-${profile.id}.json`;
      a.click();
      URL.revokeObjectURL(url);
      onNotify(L(`已导出风格方案：${profile.name}`, `Exported style: ${profile.name}`), "success");
    } catch (err) {
      onNotify(L(`导出失败：${(err as Error).message}`, `Export failed: ${(err as Error).message}`), "error");
    }
  };

  const handleImportFile = async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      importAppearanceJson(text);
      onNotify(L(`已导入并应用外观配置：${file.name}`, `Imported appearance: ${file.name}`), "success");
    } catch (err) {
      onNotify(L(`导入失败：${(err as Error).message}`, `Import failed: ${(err as Error).message}`), "error");
    }
  };

  const requestDeleteProfile = (profile: SavedAppearanceProfile): void => {
    confirmDialog.ask({
      title: L("删除风格方案", "Delete Saved Style"),
      message: L(
        `确认从风格仓库永久删除「${profile.name}」吗？此操作无法撤销。`,
        `Permanently remove "${profile.name}" from your Style Vault?`,
      ),
      confirmLabel: L("确认删除", "Delete"),
      cancelLabel: L("取消", "Cancel"),
      tone: "danger",
      onConfirm: () => {
        deleteAppearanceProfile(profile.id);
        onNotify(L(`已删除风格方案：${profile.name}`, `Deleted style: ${profile.name}`), "info");
      },
    });
  };

  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      {themePacks ? <InstalledThemePacksPanel {...themePacks} /> : null}
      <section
        className="paper-panel"
        data-testid="appearance-style-vault"
        style={{ display: "grid", gap: 12, minWidth: 0 }}
      >
      <div className="appearance-section-head">
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className="eyebrow" style={{ margin: 0 }}>{L("风格仓库", "Style Vault")}</span>
            <span className="tag mono" style={{ fontSize: 10 }}>
              {theme.savedProfiles.length} / {MAX_SAVED_APPEARANCE_PROFILES}
            </span>
          </div>
          <p className="hint" style={{ margin: "4px 0 0" }}>
            {L(
              "收藏当前色调、底格与软特效组合，随时一键切换或导出 JSON 分享。",
              "Save custom combinations of tone, backdrop, and effects for instant switching or JSON sharing.",
            )}
          </p>
        </div>

        <div className="appearance-preview-actions">
          <button
            type="button"
            className="btn tiny ghost"
            data-testid="vault-import-btn"
            onClick={() => fileInputRef.current?.click()}
          >
            <UiIcon name="upload" size={12} />
            <span>{L("导入 JSON", "Import")}</span>
          </button>
          <button
            type="button"
            className="btn tiny ghost"
            data-testid="vault-export-btn"
            onClick={handleExportCurrent}
          >
            <UiIcon name="download" size={12} />
            <span>{L("导出当前", "Export")}</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            style={{ display: "none" }}
            onChange={(e) => void handleImportFile(e)}
          />
        </div>
      </div>

      {/* 内联新建方案输入栏（IME 安全） */}
      <div className="appearance-save-bar">
        <input
          type="text"
          className="appearance-text-input"
          data-testid="vault-save-name-input"
          placeholder={L("输入方案名，回车存入风格仓库…", "Style name, press Enter to save…")}
          value={newName}
          maxLength={32}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              handleSaveCurrent();
            }
          }}
        />
        <button
          type="button"
          className="btn small primary"
          data-testid="vault-save-btn"
          onClick={handleSaveCurrent}
        >
          <UiIcon name="bookmark" size={12} />
          <span>{L("存入仓库", "Save")}</span>
        </button>
      </div>

      {/* 已收藏风格卡片网格或空态 */}
      {theme.savedProfiles.length === 0 ? (
        <div className="style-vault-empty" data-testid="style-vault-empty">
          <UiIcon name="sparkles" size={18} />
          <strong style={{ fontSize: 12.5 }}>{L("仓库还是空的", "Your Style Vault is empty")}</strong>
          <p>
            {L(
              "在上方输入名称，或直接点击下方按钮，将当前外观方案一键收藏到仓库。",
              "Enter a name above or click below to save your current look into the vault.",
            )}
          </p>
          <button
            type="button"
            className="btn small primary"
            data-testid="vault-empty-save-btn"
            onClick={handleSaveCurrent}
          >
            <UiIcon name="bookmark" size={12} />
            <span>{L("将当前外观存入仓库", "Save Current Look")}</span>
          </button>
        </div>
      ) : (
        <div className="style-vault-grid">
          {theme.savedProfiles.map((skin) => {
            const snapTheme = resolveTheme(skin.snapshot);
            const isEditing = renamingId === skin.id;
            return (
              <div
                key={skin.id}
                className="style-vault-card"
                data-testid={`vault-card-${skin.id}`}
              >
                <div
                  className="style-vault-swatch-bar"
                  style={{
                    backgroundColor: snapTheme.canvasBg,
                    borderBottomColor: snapTheme.borderColor,
                  }}
                >
                  <span className="style-vault-swatch-dots" aria-hidden="true">
                    <span
                      className="style-vault-swatch-dot"
                      style={{ backgroundColor: snapTheme.surfaceBg, borderColor: snapTheme.borderStrong }}
                    />
                    <span
                      className="style-vault-swatch-dot"
                      style={{ backgroundColor: snapTheme.accentColor, borderColor: snapTheme.surfaceBg }}
                    />
                  </span>
                  <span
                    className="tag"
                    style={{
                      fontSize: 9,
                      padding: "1px 5px",
                      background: snapTheme.surfaceBg,
                      color: snapTheme.textPrimary,
                      borderColor: snapTheme.borderColor,
                    }}
                  >
                    {snapTheme.colorScheme === "dark" ? L("夜间", "Dark") : L("晴日", "Light")}
                  </span>
                </div>

                <div className="style-vault-body">
                  {isEditing ? (
                    <div className="style-vault-rename-row">
                      <input
                        type="text"
                        className="style-vault-rename-input"
                        data-testid={`vault-rename-input-${skin.id}`}
                        value={renameDraft}
                        maxLength={32}
                        autoFocus
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => commitRename(skin.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                            commitRename(skin.id);
                          } else if (e.key === "Escape") {
                            setRenamingId(null);
                          }
                        }}
                      />
                    </div>
                  ) : (
                    <span className="style-vault-name" title={skin.name}>
                      {skin.name}
                    </span>
                  )}

                  <div className="style-vault-meta">
                    <span>{localizeUiStyle(snapTheme.uiStyle, locale).name}</span>
                    <span>{formatSavedTime(skin.createdAt, locale)}</span>
                  </div>
                </div>

                <div className="style-vault-actions">
                  <button
                    type="button"
                    className="btn tiny"
                    data-testid={`vault-apply-${skin.id}`}
                    onClick={() => handleApplyProfile(skin)}
                  >
                    {L("应用", "Apply")}
                  </button>
                  <div className="style-vault-icon-actions">
                    <button
                      type="button"
                      className="icon-btn lite"
                      title={L("重命名", "Rename")}
                      aria-label={L(`重命名 ${skin.name}`, `Rename ${skin.name}`)}
                      data-testid={`vault-rename-btn-${skin.id}`}
                      onClick={() => startRename(skin)}
                    >
                      <UiIcon name="edit" size={12} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn lite"
                      title={L("导出 JSON", "Export JSON")}
                      aria-label={L(`导出 ${skin.name}`, `Export ${skin.name}`)}
                      data-testid={`vault-export-${skin.id}`}
                      onClick={() => handleExportProfile(skin)}
                    >
                      <UiIcon name="download" size={12} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn lite"
                      title={L("删除方案", "Delete")}
                      aria-label={L(`删除 ${skin.name}`, `Delete ${skin.name}`)}
                      data-testid={`vault-delete-${skin.id}`}
                      onClick={() => requestDeleteProfile(skin)}
                    >
                      <UiIcon name="trash" size={12} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {confirmDialog.dialog}
    </section>
    </div>
  );
};

/** 风格仓库区中列上部：上下文实时预览。 */
export const StyleVaultSubTop: React.FC<StyleVaultSectionProps> = ({ theme, locale, onNotify }) => (
  <LiveAppearancePreview theme={theme} locale={locale} onNotify={onNotify} compact />
);

/** 组合导出，方便独立挂载或测试。 */
export const StyleVaultSection: React.FC<StyleVaultSectionProps> = (props) => (
  <div style={{ display: "grid", gap: 14, minWidth: 0 }}>
    <CuratedStylesPanel {...props} />
    <StyleVaultPanel {...props} />
  </div>
);
