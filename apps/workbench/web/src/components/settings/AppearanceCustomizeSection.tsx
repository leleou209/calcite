/**
 * 外观设置分区 2：定制（UI 色调 / 画布底格 / 组件风格与软特效）。
 * 左列承载 UI 色调正方形色格 + 画布底格系统；中列承载紧凑实时画布预览 + 5 套组件风格与软特效微调。
 */
import React from "react";
import type { LocaleId } from "../../lib/i18n.ts";
import type { ResolvedTheme } from "../../lib/appearance/index.ts";
import { CanvasBackdropSection } from "./CanvasBackdropSection.tsx";
import { LiveAppearancePreview } from "./LiveAppearancePreview.tsx";
import { SoftFxSection } from "./SoftFxSection.tsx";
import { ThemePaletteSection } from "./ThemePaletteSection.tsx";

export interface AppearanceCustomizeSectionProps {
  theme: ResolvedTheme;
  locale: LocaleId;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
}

/** 左列主内容：(a) UI 色调正方形色格 + (b) 画布底格系统。 */
export const AppearanceCustomizeSection: React.FC<AppearanceCustomizeSectionProps> = ({
  theme,
  locale,
  onNotify,
}) => (
  <div style={{ display: "grid", gap: 14, minWidth: 0 }} data-testid="appearance-customize-section">
    <ThemePaletteSection theme={theme} locale={locale} onNotify={onNotify} />
    <CanvasBackdropSection theme={theme} locale={locale} onNotify={onNotify} />
  </div>
);

/** 中列上部：上下文实时画布微缩预览。 */
export const AppearanceCustomizeSubTop: React.FC<AppearanceCustomizeSectionProps> = ({
  theme,
  locale,
  onNotify,
}) => <LiveAppearancePreview theme={theme} locale={locale} onNotify={onNotify} compact />;

/** 中列下部：(c) 组件风格（5 套）与软特效微调。 */
export const AppearanceCustomizeSubBottom: React.FC<AppearanceCustomizeSectionProps> = ({
  theme,
  locale,
  onNotify,
}) => <SoftFxSection theme={theme} locale={locale} onNotify={onNotify} />;
