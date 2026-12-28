/**
 * 定制区 (b)：画布背格系统（方解石原生点阵 + 4 种作业本 + 5 种工程/几何/纯净背格 + 动态参数与联动开关）。
 */
import React from "react";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import {
  BACKDROP_CATALOG,
  getBackdropSpec,
  isDarkTheme,
  localizeBackdropSpec,
  patchThemePrefs,
  type BackdropPatternId,
  type ResolvedTheme,
} from "../../lib/appearance/index.ts";
import { BackdropPatternSvg } from "../canvas/CanvasBackdrop.tsx";
import { UiIcon } from "../icons.tsx";

export interface CanvasBackdropSectionProps {
  theme: ResolvedTheme;
  locale: LocaleId;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

const THUMB_VP = { x: 0, y: 0, zoom: 1 } as const;
const QUICK_GAPS = [16, 22, 28, 36] as const;

export const CanvasBackdropSection: React.FC<CanvasBackdropSectionProps> = ({ theme, locale, onNotify }) => {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const dark = isDarkTheme(theme);
  const activeSpec = getBackdropSpec(theme.backdrop.pattern);
  const activeLoc = localizeBackdropSpec(activeSpec, locale);

  const handleSelectPattern = (patternId: BackdropPatternId): void => {
    const spec = getBackdropSpec(patternId);
    const loc = localizeBackdropSpec(spec, locale);
    const defaultOpacity = dark ? spec.defaultOpacityDark : spec.defaultOpacityLight;
    patchThemePrefs({
      activePersonalityId: undefined,
      backdrop: {
        pattern: patternId,
        gap: spec.defaultGap,
        weight: spec.defaultWeight,
        opacity: patternId === "blank" ? 0.4 : defaultOpacity,
      },
      ...(patternId === "dots" ? { customDotSize: spec.defaultWeight } : {}),
    });
    onNotify(L(`已切换画布背格：${loc.name}`, `Canvas backdrop switched: ${loc.name}`), "info");
  };

  return (
    <section
      className="paper-panel"
      data-testid="settings-backdrop-section"
      style={{ display: "grid", gap: 14, minWidth: 0 }}
    >
      <div className="appearance-section-head">
        <div>
          <span className="eyebrow" style={{ margin: 0 }}>
            {L("画布底格（作业本 / 工程制图 / 点阵）", "Canvas Backdrop System")}
          </span>
          <p className="hint" style={{ margin: "4px 0 0" }}>
            {L(
              "点阵沿用方解石原生渲染；作业本与工程网格默认柔和淡化，支持点径/线宽、浓淡与步进联动。",
              "Native Calcite dot grid plus softened notebook and engineering patterns with live zoom LOD.",
            )}
          </p>
        </div>
        <span className="tag" style={{ fontSize: 10.5 }}>{activeLoc.name}</span>
      </div>

      {/* 10 种背格卡片网格 */}
      <div
        className="backdrop-pattern-grid"
        role="group"
        aria-label={L("画布背格模式", "Canvas Backdrop Pattern")}
      >
        {BACKDROP_CATALOG.map((spec) => {
          const selected = theme.backdrop.pattern === spec.id;
          const loc = localizeBackdropSpec(spec, locale);
          const thumbBackdrop = {
            ...theme.backdrop,
            pattern: spec.id,
            gap: Math.max(9, Math.round(spec.defaultGap * 0.44)),
            weight: spec.defaultWeight,
            opacity:
              spec.id === "dots"
                ? 0.85
                : Math.min(0.75, (dark ? spec.defaultOpacityDark : spec.defaultOpacityLight) + 0.18),
            showMarginLine: false,
            showMajorLines: true,
          };
          return (
            <button
              key={spec.id}
              type="button"
              className={`backdrop-pattern-card ${selected ? "active" : ""}`}
              data-testid={`backdrop-pattern-${spec.id}`}
              aria-pressed={selected}
              onClick={() => handleSelectPattern(spec.id)}
            >
              <div
                className="backdrop-pattern-swatch"
                style={{ backgroundColor: theme.canvasBg, borderColor: theme.borderColor }}
              >
                <BackdropPatternSvg backdrop={thumbBackdrop} viewport={THUMB_VP} isThumbnail />
              </div>
              <div className="backdrop-pattern-meta">
                <span className="backdrop-pattern-name">
                  <span>{loc.name}</span>
                  {selected && (
                    <span style={{ color: theme.accentColor, display: "inline-flex", alignItems: "center" }}>
                      <UiIcon name="check" size={11} />
                    </span>
                  )}
                </span>
                <span className="backdrop-pattern-desc">{loc.description}</span>
              </div>
            </button>
          );
        })}
      </div>

      {/* 背格精细参数（纯净无格时仅留辅助开关） */}
      {theme.backdrop.pattern !== "blank" && (
        <div className="appearance-controls-grid">
          <div className="theme-color-item">
            <label htmlFor="calcite-backdrop-weight">
              <span>{L("点径 / 线宽", "Dot / Line Weight")}</span>
              <span className="theme-color-hex">{theme.backdrop.weight.toFixed(1)}px</span>
            </label>
            <div className="theme-color-control">
              <input
                id="calcite-backdrop-weight"
                type="range"
                data-testid="backdrop-weight-slider"
                min="0.6"
                max="3.2"
                step="0.1"
                value={theme.backdrop.weight}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  patchThemePrefs({ customDotSize: v, backdrop: { weight: v } });
                }}
              />
            </div>
          </div>

          <div className="theme-color-item">
            <label htmlFor="calcite-backdrop-opacity">
              <span>{L("背格浓淡（不透明度）", "Pattern Opacity")}</span>
              <span className="theme-color-hex">{Math.round(theme.backdrop.opacity * 100)}%</span>
            </label>
            <div className="theme-color-control">
              <input
                id="calcite-backdrop-opacity"
                type="range"
                data-testid="backdrop-opacity-slider"
                min="0.12"
                max="1.0"
                step="0.02"
                value={theme.backdrop.opacity}
                onChange={(e) => patchThemePrefs({ backdrop: { opacity: Number(e.target.value) } })}
              />
            </div>
          </div>

          <div className="theme-color-item">
            <label htmlFor="calcite-backdrop-gap">
              <span>{L("行距 / 网格步进", "Grid / Rule Spacing")}</span>
              <span className="theme-color-hex">{theme.backdrop.gap}px</span>
            </label>
            <div className="theme-color-control" style={{ gap: 6 }}>
              <input
                id="calcite-backdrop-gap"
                type="range"
                data-testid="backdrop-gap-slider"
                min="14"
                max="48"
                step="2"
                value={theme.backdrop.gap}
                onChange={(e) => patchThemePrefs({ backdrop: { gap: Number(e.target.value) } })}
              />
            </div>
            <div className="appearance-quick-pills">
              {QUICK_GAPS.map((g) => (
                <button
                  key={g}
                  type="button"
                  className={`appearance-mini-pill ${theme.backdrop.gap === g ? "active" : ""}`}
                  onClick={() => patchThemePrefs({ backdrop: { gap: g } })}
                >
                  {g}px
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 行为与联动开关行 */}
      <div className="appearance-switch-grid">
        {activeSpec.hasMajor && (
          <label className="appearance-switch-item">
            <input
              type="checkbox"
              data-testid="backdrop-major-toggle"
              checked={theme.backdrop.showMajorLines}
              onChange={(e) => patchThemePrefs({ backdrop: { showMajorLines: e.target.checked } })}
            />
            <span>{L("每 5 格强调主网格线", "Emphasize every 5th major grid line")}</span>
          </label>
        )}

        <label className="appearance-switch-item">
          <input
            type="checkbox"
            data-testid="backdrop-lod-toggle"
            checked={theme.backdrop.adaptiveZoomFade}
            onChange={(e) => patchThemePrefs({ backdrop: { adaptiveZoomFade: e.target.checked } })}
          />
          <span>{L("缩小视图自动淡化次级细纹（LOD）", "Auto-fade minor lines when zoomed out")}</span>
        </label>

        <label className="appearance-switch-item">
          <input
            type="checkbox"
            data-testid="backdrop-sync-subcanvas-toggle"
            checked={theme.backdrop.syncSubCanvas}
            onChange={(e) => patchThemePrefs({ backdrop: { syncSubCanvas: e.target.checked } })}
          />
          <span>{L("同步背格至预制件工厂子画布", "Sync backdrop to Prefab Factory canvas")}</span>
        </label>

        <label className="appearance-switch-item">
          <input
            type="checkbox"
            data-testid="backdrop-snap-grid-toggle"
            checked={theme.backdrop.snapToBackdropGrid}
            onChange={(e) => patchThemePrefs({ backdrop: { snapToBackdropGrid: e.target.checked } })}
          />
          <span>{L("拖动节点时按当前背格步进吸附", "Snap dragged nodes to backdrop spacing")}</span>
        </label>
      </div>
    </section>
  );
};
