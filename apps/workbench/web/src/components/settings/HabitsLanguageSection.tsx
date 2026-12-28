/**
 * 界面语言与画布操作习惯分区（用于「设置 → 习惯与快捷键」主列）。
 * 严格仅包含真实接线的设置项：语言包、鼠标滚轮模式、拖动背格吸附、过渡动效等级。
 */
import React from "react";
import { LOCALE_OPTIONS, pickLocale, t, type LocaleId } from "../../lib/i18n.ts";
import { writeCanvasWheelMode, type CanvasWheelMode } from "../../lib/canvas-prefs.ts";
import { patchThemePrefs, useThemePrefs, type MotionLevelId } from "../../lib/theme-prefs.ts";
import { CalciteSelect } from "../CalciteUi.tsx";

export interface HabitsLanguageSectionProps {
  locale: LocaleId;
  onSetLocale: (next: LocaleId) => void;
  wheelMode: CanvasWheelMode;
  onSetWheelMode: (next: CanvasWheelMode) => void;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

const MOTION_LEVEL_OPTIONS: ReadonlyArray<{
  id: MotionLevelId;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}> = [
  {
    id: "full",
    labelZh: "完整动效",
    labelEn: "Full Motion",
    descZh: "完整过渡动画与柔和微交互",
    descEn: "Full transitions and smooth micro-interactions",
  },
  {
    id: "snappy",
    labelZh: "利落响应",
    labelEn: "Snappy",
    descZh: "缩短过渡时长，优先操控跟手",
    descEn: "Shorter transitions for faster response",
  },
  {
    id: "reduced",
    labelZh: "减弱动效",
    labelEn: "Reduced",
    descZh: "关闭大部分动画，降低视觉干扰",
    descEn: "Minimize motion and disable most animations",
  },
];

export const HabitsLanguageSection: React.FC<HabitsLanguageSectionProps> = ({
  locale,
  onSetLocale,
  wheelMode,
  onSetWheelMode,
  onNotify,
}) => {
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const theme = useThemePrefs();
  const snapToBackdropGrid = theme.backdrop.snapToBackdropGrid;
  const motionLevel = theme.fx.motionLevel;

  return (
    <div className="habits-main-stack">
      <section
        className="paper-panel habits-card"
        data-testid="settings-language-section"
      >
        <div>
          <span className="eyebrow" style={{ margin: 0 }}>{t("settings.languageSectionTitle", locale)}</span>
          <p className="hint" style={{ margin: "4px 0 0" }}>
            {t("settings.languageSectionDesc", locale)}
          </p>
        </div>
        <div className="habits-locale-grid" role="group" aria-label={L("界面语言", "Interface Language")}>
          {LOCALE_OPTIONS.map((opt) => {
            const selected = locale === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                className={`habits-locale-card ${selected ? "active" : ""}`}
                data-testid={`locale-btn-${opt.id}`}
                aria-pressed={selected}
                onClick={() => {
                  onSetLocale(opt.id);
                  onNotify(
                    opt.id === "en-US" ? "Switched UI language to English" : "已切换界面语言：简体中文",
                    "info",
                  );
                }}
              >
                <span className="habits-locale-card-head">
                  <span>{opt.nativeLabel}</span>
                  <span className="habits-locale-card-code">{opt.id}</span>
                </span>
                <span className="habits-locale-card-desc">
                  {opt.id === "zh-CN"
                    ? L(
                        opt.description,
                        "Simplified Chinese UI pack (canonical node docs stay concise English for AI token efficiency)",
                      )
                    : opt.description}
                </span>
              </button>
            );
          })}
        </div>
        <div className="habits-info-box" data-testid="locale-architecture-hint">
          {L(
            "说明：底层节点库与图元契约（Canonical Docs）始终采用精炼英文描述，以便 AI 助手与工作流编排以更低 Token 消耗精准读取；上方选项仅切换前端界面语言包，用户自定义节点与产线名称保持原样不受影响。",
            "Note: Canonical node specs and graph contracts always stay in concise English so AI agents and workflow compilers read them with minimal token overhead. Switching above only changes the UI language pack — your custom node and graph names remain untouched.",
          )}
        </div>
      </section>

      <section className="paper-panel habits-card" data-testid="settings-canvas-habits-section">
        <div>
          <span className="eyebrow" style={{ margin: 0 }}>{t("settings.canvasHabitsTitle", locale)}</span>
          <p className="hint" style={{ margin: "4px 0 0" }}>
            {L(
              "以下交互选项均直接接入画布引擎与全站主题系统，修改后即时生效并持久化到本地。",
              "All controls below are wired directly to the canvas engine and global theme tokens, persisting locally right away.",
            )}
          </p>
        </div>

        <label className="field" style={{ margin: 0 }}>
          <span>{t("settings.wheelBehavior", locale)}</span>
          <CalciteSelect
            testId="settings-wheel-mode"
            value={wheelMode}
            ariaLabel={L("鼠标滚轮行为", "Mouse wheel behavior")}
            options={[
              { value: "zoom", label: L("桌面鼠标模式：滚轮缩放（推荐）", "Desktop Mouse: Scroll to Zoom (Recommended)") },
              { value: "pan", label: L("触控板模式：滚轮平移", "Trackpad Mode: Scroll to Pan") },
            ]}
            onValueChange={(next) => {
              const mode = next === "pan" ? "pan" : "zoom";
              onSetWheelMode(mode);
              writeCanvasWheelMode(mode);
              onNotify(
                mode === "zoom"
                  ? L("已切为桌面鼠标模式（滚轮缩放）", "Switched to Desktop Mouse mode (scroll to zoom)")
                  : L("已切为触控板模式（滚轮平移）", "Switched to Trackpad mode (scroll to pan)"),
                "info",
              );
            }}
          />
        </label>
        <p className="hint" style={{ margin: 0 }}>
          {wheelMode === "zoom"
            ? L("当前：鼠标滚轮直接缩放画布，中键或按住 Space 拖拽平移。", "Active: Mouse wheel zooms the canvas; middle-drag or hold Space + drag to pan.")
            : L("当前：鼠标滚轮/双指平移画布，按住 Ctrl / Cmd + 滚轮缩放画布。", "Active: Wheel / two-finger scroll pans the canvas; hold Ctrl / Cmd + scroll to zoom.")}
        </p>

        <div className="habits-control-row">
          <label className="check-row" style={{ alignItems: "flex-start", margin: 0, flex: 1 }}>
            <input
              type="checkbox"
              data-testid="habits-snap-grid-toggle"
              checked={snapToBackdropGrid}
              onChange={(e) => {
                const checked = e.target.checked;
                patchThemePrefs({ backdrop: { snapToBackdropGrid: checked } });
                onNotify(
                  checked
                    ? L("已开启拖动节点按背格吸附", "Enabled snap-to-backdrop-grid when dragging nodes")
                    : L("已关闭拖动节点按背格吸附", "Disabled snap-to-backdrop-grid"),
                  "info",
                );
              }}
            />
            <span>
              <strong>{L("拖动节点按背格吸附", "Snap Nodes to Backdrop Grid")}</strong>
              <div className="hint" style={{ marginTop: 2 }}>
                {L(
                  "与外观设置中的画布背格间距保持同步，拖拽节点时自动对齐网格步进。",
                  "Synced with Appearance backdrop grid spacing so dragged nodes align cleanly to grid steps.",
                )}
              </div>
            </span>
          </label>
          <span className={`tag ${snapToBackdropGrid ? "green" : ""}`}>
            {snapToBackdropGrid ? L("已开启", "ON") : L("关闭", "OFF")}
          </span>
        </div>

        <div className="field" style={{ margin: 0 }}>
          <span>{L("界面过渡动效等级", "Interface Motion Level")}</span>
          <div className="habits-motion-group" role="group" aria-label={L("界面过渡动效等级", "Interface motion level")}>
            {MOTION_LEVEL_OPTIONS.map((opt) => {
              const active = motionLevel === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`habits-motion-${opt.id}`}
                  aria-pressed={active}
                  className={`habits-motion-btn ${active ? "active" : ""}`}
                  onClick={() => {
                    patchThemePrefs({ fx: { motionLevel: opt.id, profile: "custom" } });
                    onNotify(
                      L(`已切换动效等级：${opt.labelZh}`, `Switched motion level: ${opt.labelEn}`),
                      "info",
                    );
                  }}
                >
                  <span className="habits-motion-title">{L(opt.labelZh, opt.labelEn)}</span>
                  <span className="habits-motion-desc">{L(opt.descZh, opt.descEn)}</span>
                </button>
              );
            })}
          </div>
        </div>
      </section>
    </div>
  );
};
