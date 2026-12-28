/**
 * 方解石按需手册 · 五大功能大类 × 17 章完整使用说明统一出口（双语 · 严格遵守规范术语 · 零旧词回流）。
 */
import { CORE_MANUAL_CHAPTERS } from "./guide/chapters-core.ts";
import { COLLAB_MANUAL_CHAPTERS } from "./guide/chapters-collab.ts";
import { TOOLS_MANUAL_CHAPTERS } from "./guide/chapters-tools.ts";
import {
  BUILTIN_TOOLS,
  GUIDE_MANUAL_CATEGORIES,
  OPS_MANUAL_CHAPTERS,
  SCREEN_SHEETS,
  resolveGuideScreenSection,
  resolveInitialManualChapter,
} from "./guide/chapters-ops.ts";
import type { GuideManualChapter } from "./guide/types.ts";

export * from "./guide/types.ts";
export {
  BUILTIN_TOOLS,
  GUIDE_MANUAL_CATEGORIES,
  SCREEN_SHEETS,
  resolveGuideScreenSection,
  resolveInitialManualChapter,
};

export const GUIDE_MANUAL_CHAPTERS: readonly GuideManualChapter[] = [
  ...CORE_MANUAL_CHAPTERS,
  ...COLLAB_MANUAL_CHAPTERS,
  ...TOOLS_MANUAL_CHAPTERS,
  ...OPS_MANUAL_CHAPTERS,
];
