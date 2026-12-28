/**
 * 实时微缩画布预览 + 自定义皮肤快速保存与 JSON 导入导出。
 * 修改任意配色、背格或软特效，无需离开设置页即可实时检验效果，同时验证“节点语义色锁定”。
 */
import React, { useMemo, useRef, useState } from "react";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { NODE_KIND_REGISTRY } from "../../lib/node-kind-registry.ts";
import {
  contrastInkForHex,
  exportAppearanceJson,
  getBackdropSpec,
  hexToRgba,
  importAppearanceJson,
  isDarkTheme,
  localizeBackdropSpec,
  localizeUiStyle,
  saveCurrentAppearanceProfile,
  type ResolvedTheme,
} from "../../lib/appearance/index.ts";
import { BackdropPatternSvg } from "../canvas/CanvasBackdrop.tsx";
import { CalciteMark, UiIcon } from "../icons.tsx";

export interface LiveAppearancePreviewProps {
  theme: ResolvedTheme;
  locale: LocaleId;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  /** 紧凑模式（用于定制/风格仓库页的中列上下文实时预览，隐藏冗余工具栏）。 */
  compact?: boolean;
  /** 可选：保存皮肤后跳转到风格仓库的回调。 */
  onOpenVault?: () => void;
}

const PREVIEW_VIEWPORT = { x: 14, y: 12, zoom: 0.78 } as const;

export const LiveAppearancePreview: React.FC<LiveAppearancePreviewProps> = ({
  theme,
  locale,
  onNotify,
  compact = false,
  onOpenVault,
}) => {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const dark = isDarkTheme(theme);
  const [savingOpen, setSavingOpen] = useState(false);
  const [skinName, setSkinName] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const backdropLoc = localizeBackdropSpec(getBackdropSpec(theme.backdrop.pattern), locale);
  const uiStyleLoc = localizeUiStyle(theme.uiStyle, locale);

  const previewRadius =
    theme.fx.radiusScale === "sharp" ? 4 : theme.fx.radiusScale === "medium" ? 8 : 11;
  const previewBlur = theme.fx.glassBlurPx > 0 ? `blur(${Math.min(14, theme.fx.glassBlurPx)}px)` : "none";
  const topbarBg =
    theme.fx.glassBlurPx > 0
      ? hexToRgba(theme.topbarBg, theme.fx.glassAlpha)
      : theme.topbarBg;
  const cardBg =
    theme.fx.glassBlurPx > 0
      ? hexToRgba(theme.surfaceBg, Math.min(0.96, theme.fx.glassAlpha + 0.12))
      : theme.surfaceBg;

  const shadowInk = hexToRgba(theme.textPrimary, dark ? 0.42 : 0.1);
  const cardShadow =
    theme.fx.shadowDepth === "none"
      ? "none"
      : theme.fx.shadowDepth === "elevated"
        ? `0 8px 20px ${shadowInk}`
        : `0 3px 10px ${hexToRgba(theme.textPrimary, dark ? 0.3 : 0.07)}`;

  const runBtnBg = theme.primaryBg ?? (dark ? theme.accentColor : theme.textPrimary);
  const runBtnFg = theme.primaryFg ?? contrastInkForHex(runBtnBg);

  const previewBackdrop = useMemo(
    () => ({
      ...theme.backdrop,
      opacity: theme.backdrop.pattern === "dots" ? Math.min(1, theme.backdrop.opacity) : theme.backdrop.opacity,
    }),
    [theme.backdrop],
  );

  const handleSaveSkin = (): void => {
    const label = skinName.trim() || L("我的自定义风格", "My Custom Style");
    const { profile } = saveCurrentAppearanceProfile(label);
    setSkinName("");
    setSavingOpen(false);
    onNotify(L(`已存入风格仓库：${profile.name}`, `Saved to Style Vault: ${profile.name}`), "success");
  };

  const handleExport = (): void => {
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

  return (
    <section
      className={`paper-panel appearance-live-section ${compact ? "appearance-live-compact" : ""}`}
      data-testid="appearance-live-preview"
      style={{ display: "grid", gap: 12, minWidth: 0 }}
    >
      <div className="appearance-section-head">
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className="eyebrow" style={{ margin: 0 }}>
              {compact
                ? L("实时微缩画布预览", "Live Canvas Preview")
                : L("实时画布与工作台预览", "Live Canvas & Chrome Preview")}
            </span>
            <span className="tag" style={{ fontSize: 10.5 }}>{backdropLoc.name}</span>
            <span className="tag" style={{ fontSize: 10.5 }}>{uiStyleLoc.name}</span>
          </div>
          {!compact && (
            <p className="hint" style={{ margin: "4px 0 0" }}>
              {L(
                "所有配色、底格与表面材质即时生效，同时严格保持节点语义基色锁定不变。",
                "Every color tone, backdrop, and surface tweak renders live while node semantic hues stay locked.",
              )}
            </p>
          )}
        </div>

        {!compact && (
          <div className="appearance-preview-actions">
            <button
              type="button"
              className="btn tiny"
              data-testid="appearance-save-profile-toggle"
              onClick={() => setSavingOpen((v) => !v)}
            >
              <UiIcon name="bookmark" size={12} />
              <span>{L("存入风格仓库", "Save to Vault")}</span>
            </button>
            <button
              type="button"
              className="btn tiny ghost"
              data-testid="appearance-export-btn"
              onClick={handleExport}
            >
              <UiIcon name="download" size={12} />
              <span>{L("导出 JSON", "Export JSON")}</span>
            </button>
            <button
              type="button"
              className="btn tiny ghost"
              data-testid="appearance-import-btn"
              onClick={() => fileInputRef.current?.click()}
            >
              <UiIcon name="upload" size={12} />
              <span>{L("导入 JSON", "Import JSON")}</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              style={{ display: "none" }}
              onChange={(e) => void handleImportFile(e)}
            />
          </div>
        )}
      </div>

      {!compact && savingOpen && (
        <div className="appearance-save-bar">
          <input
            type="text"
            className="appearance-text-input"
            data-testid="appearance-profile-name-input"
            placeholder={L("输入风格名称，例如：深夜数学本 / 极客蓝图", "Style name, e.g. Midnight Blueprint")}
            value={skinName}
            maxLength={32}
            onChange={(e) => setSkinName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                handleSaveSkin();
              }
            }}
          />
          <button
            type="button"
            className="btn small primary"
            data-testid="appearance-profile-save-confirm"
            onClick={handleSaveSkin}
          >
            {L("保存当前组合", "Save")}
          </button>
          <button type="button" className="btn small ghost" onClick={() => setSavingOpen(false)}>
            {L("取消", "Cancel")}
          </button>
        </div>
      )}

      {/* 实机微缩画布预览窗 */}
      <div
        className="appearance-preview-stage"
        style={{
          backgroundColor: theme.canvasBg,
          borderColor: theme.borderColor,
          borderRadius: previewRadius,
        }}
      >
        <BackdropPatternSvg backdrop={previewBackdrop} viewport={PREVIEW_VIEWPORT} />
        {theme.fx.paperGrainOpacity > 0.001 && (
          <div
            className="appearance-preview-grain"
            style={{ opacity: theme.fx.paperGrainOpacity }}
            aria-hidden="true"
          />
        )}
        {theme.fx.canvasVignette > 0.005 && (
          <div
            className="appearance-preview-vignette"
            aria-hidden="true"
            style={{
              background: `radial-gradient(ellipse at center, transparent 52%, ${hexToRgba(
                theme.textPrimary,
                dark
                  ? Math.min(0.45, theme.fx.canvasVignette * 1.1)
                  : Math.min(0.24, theme.fx.canvasVignette * 0.55),
              )} 100%)`,
            }}
          />
        )}

        {/* 微缩顶栏 */}
        <div
          className="appearance-preview-topbar"
          style={{
            background: topbarBg,
            borderBottomColor: theme.borderColor,
            color: theme.textPrimary,
            backdropFilter: previewBlur,
            WebkitBackdropFilter: previewBlur,
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
            <CalciteMark size={16} decorative />
            <span>{L("方解石 · 预览画布", "Calcite · Preview")}</span>
          </span>
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: "2px 8px",
              borderRadius: theme.fx.radiusScale === "sharp" ? 3 : 6,
              background: runBtnBg,
              color: runBtnFg,
              fontSize: 10,
              fontWeight: 600,
            }}
          >
            <UiIcon name="play" size={9} />
            <span>{L("运行", "Run")}</span>
          </span>
        </div>

        {/* 微缩节点与流光连线 */}
        <div className="appearance-preview-nodes" aria-hidden="true">
          <svg className="appearance-preview-edges" viewBox="0 0 480 96" preserveAspectRatio="none">
            <path
              d="M 142 48 C 176 48, 176 48, 212 48"
              fill="none"
              stroke={theme.accentColor}
              strokeWidth={2}
              className={theme.fx.edgeFlowAnimation ? "appearance-preview-edge-flow" : undefined}
            />
            <path
              d="M 346 48 C 370 48, 370 48, 392 48"
              fill="none"
              stroke={theme.edgeColor}
              strokeWidth={1.75}
            />
          </svg>

          <div
            className="appearance-preview-node"
            style={{
              background: cardBg,
              borderColor: theme.borderColor,
              color: theme.textPrimary,
              borderRadius: previewRadius,
              boxShadow: cardShadow,
            }}
          >
            <span
              className="appearance-preview-node-bar"
              style={{ background: NODE_KIND_REGISTRY.source.color }}
            />
            <div className="appearance-preview-node-body">
              <strong>{L("任务输入", "Source")}</strong>
              <span style={{ color: theme.textMuted }}>{L("语义色锁定", "Fixed role hue")}</span>
            </div>
          </div>

          <div
            className="appearance-preview-node-wrap"
            style={{ "--preview-accent": theme.accentColor } as React.CSSProperties}
          >
            <div className="appearance-preview-selection-ring" aria-hidden="true">
              <svg width="100%" height="100%">
                <rect
                  className="appearance-preview-selection-ring-dash"
                  x="0"
                  y="0"
                  width="100%"
                  height="100%"
                  rx={previewRadius + 6}
                  ry={previewRadius + 6}
                  style={{
                    animation:
                      theme.fx.runHaloPulse && theme.fx.motionLevel !== "reduced"
                        ? undefined
                        : "none",
                    opacity: theme.fx.selectionGlow ? 1 : 0.72,
                  }}
                />
              </svg>
            </div>
            <div
              className={`appearance-preview-node selected${theme.fx.runHaloPulse ? " has-halo" : ""}`}
              style={{
                position: "relative",
                zIndex: 1,
                background: cardBg,
                borderColor: hexToRgba(theme.accentColor, 0.5),
                color: theme.textPrimary,
                borderRadius: previewRadius,
                boxShadow:
                  [
                    theme.fx.selectionGlow ? `0 0 0 1px ${hexToRgba(theme.accentColor, 0.16)}` : "",
                    cardShadow !== "none" ? cardShadow : "",
                  ]
                    .filter(Boolean)
                    .join(", ") || "none",
              }}
            >
              <span
                className="appearance-preview-node-bar"
                style={{ background: NODE_KIND_REGISTRY.worker.color }}
              />
              <div className="appearance-preview-node-body">
                <strong>{L("代码工程师", "Engineer")}</strong>
                <span style={{ color: theme.textMuted }}>{L("选中虚线环 & 运行态", "Dashed ring & run halo")}</span>
              </div>
            </div>
          </div>

          <div
            className="appearance-preview-node"
            style={{
              background: cardBg,
              borderColor: theme.borderColor,
              color: theme.textPrimary,
              borderRadius: previewRadius,
              boxShadow: cardShadow,
            }}
          >
            <span
              className="appearance-preview-node-bar"
              style={{ background: NODE_KIND_REGISTRY.sink.color }}
            />
            <div className="appearance-preview-node-body">
              <strong>{L("产物输出", "Artifact")}</strong>
              <span style={{ color: theme.textMuted }}>output.md</span>
            </div>
          </div>
        </div>
      </div>

      {!compact && theme.savedProfiles.length > 0 && onOpenVault && (
        <div className="appearance-saved-strip" data-testid="appearance-saved-profiles">
          <span className="appearance-saved-label">
            {L(`风格仓库已收藏 ${theme.savedProfiles.length} 套方案`, `${theme.savedProfiles.length} styles in Style Vault`)}
          </span>
          <button type="button" className="btn tiny ghost" onClick={onOpenVault}>
            <span>{L("前往风格仓库管理", "Open Style Vault")}</span>
            <UiIcon name="chevron-right" size={11} />
          </button>
        </div>
      )}
    </section>
  );
};
