/**
 * 方解石完整使用手册 · 数据模型与类型定义（严格遵守规范术语 · 零旧词回流）。
 */
import type { UiIconName } from "../icons.tsx";

export type GuideCategoryId =
  | "onboarding"
  | "pipelines"
  | "automation"
  | "workbench-tools"
  | "runtime-settings";

export type GuideManualChapterId =
  | "overview"
  | "quickstart"
  | "navigation"
  | "project-resources"
  | "canvas-inspector"
  | "versions-branches"
  | "prefab-factory"
  | "missions"
  | "ai-assistant"
  | "triggers"
  | "tool-editor"
  | "tool-knowledge"
  | "tool-terminal"
  | "tool-browser"
  | "tool-specialists"
  | "tool-desktop"
  | "bottom-console"
  | "settings-troubleshooting";

export type GuideConcreteChapterId = Exclude<GuideManualChapterId, "overview">;

export type GuideScreenSection =
  | "canvas"
  | "missions"
  | "factory"
  | "versions"
  | "triggers"
  | "editor-knowledge"
  | "terminal-browser"
  | "specialists-desktop"
  | "tools";

export type GuideJumpTarget =
  | "project"
  | "settings"
  | "canvas"
  | "versions"
  | "factory"
  | "missions"
  | "triggers"
  | "console"
  | "tool:editor"
  | "tool:collab-table"
  | "tool:terminal"
  | "tool:browser"
  | "tool:app-specialists"
  | "tool:desktop";

export interface GuideManualStep {
  titleZh: string;
  titleEn: string;
  detailZh: string;
  detailEn: string;
}

export interface GuideManualCategory {
  id: GuideCategoryId;
  code: string;
  icon: UiIconName;
  titleZh: string;
  titleEn: string;
  summaryZh: string;
  summaryEn: string;
}

export interface GuideManualChapter {
  id: GuideConcreteChapterId;
  categoryId: GuideCategoryId;
  icon: UiIconName;
  navZh: string;
  navEn: string;
  entryZh: string;
  entryEn: string;
  titleZh: string;
  titleEn: string;
  summaryZh: string;
  summaryEn: string;
  steps: readonly GuideManualStep[];
  tipsZh?: readonly string[];
  tipsEn?: readonly string[];
  actions: readonly {
    target: GuideJumpTarget;
    labelZh: string;
    labelEn: string;
    primary?: boolean;
  }[];
}

export interface ShortcutItem {
  keys: readonly string[];
  zh: string;
  en: string;
}

export interface ScreenCheatSheetDef {
  id: GuideScreenSection;
  labelZh: string;
  labelEn: string;
  anchors: readonly { zh: string; en: string }[];
  shortcuts: readonly ShortcutItem[];
}
