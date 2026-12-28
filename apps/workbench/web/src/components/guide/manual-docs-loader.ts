/**
 * 说明书 Markdown 文档加载器、大纲解析器与全文搜索摘要器。
 *
 * 所有 17 章中英文说明书均以真实 `.md` 文件存放在 `docs/manual/{zh,en}/` 下，
 * 由 Vite 以 `?raw` 打包进按需懒加载的 `QuickStartGuide` 分包，不影响主启动体积。
 */
import type { LocaleId } from "../../lib/i18n.ts";
import type { GuideConcreteChapterId } from "./types.ts";

import zh01 from "../../docs/manual/zh/01-quickstart.md?raw";
import zh02 from "../../docs/manual/zh/02-navigation.md?raw";
import zh03 from "../../docs/manual/zh/03-project-resources.md?raw";
import zh04 from "../../docs/manual/zh/04-canvas-inspector.md?raw";
import zh05 from "../../docs/manual/zh/05-versions-branches.md?raw";
import zh06 from "../../docs/manual/zh/06-prefab-factory.md?raw";
import zh07 from "../../docs/manual/zh/07-missions.md?raw";
import zh08 from "../../docs/manual/zh/08-ai-assistant.md?raw";
import zh09 from "../../docs/manual/zh/09-triggers.md?raw";
import zh10 from "../../docs/manual/zh/10-tool-editor.md?raw";
import zh11 from "../../docs/manual/zh/11-tool-knowledge.md?raw";
import zh12 from "../../docs/manual/zh/12-tool-terminal.md?raw";
import zh13 from "../../docs/manual/zh/13-tool-browser.md?raw";
import zh14 from "../../docs/manual/zh/14-tool-specialists.md?raw";
import zh15 from "../../docs/manual/zh/15-tool-desktop.md?raw";
import zh16 from "../../docs/manual/zh/16-bottom-console.md?raw";
import zh17 from "../../docs/manual/zh/17-settings-troubleshooting.md?raw";

import en01 from "../../docs/manual/en/01-quickstart.md?raw";
import en02 from "../../docs/manual/en/02-navigation.md?raw";
import en03 from "../../docs/manual/en/03-project-resources.md?raw";
import en04 from "../../docs/manual/en/04-canvas-inspector.md?raw";
import en05 from "../../docs/manual/en/05-versions-branches.md?raw";
import en06 from "../../docs/manual/en/06-prefab-factory.md?raw";
import en07 from "../../docs/manual/en/07-missions.md?raw";
import en08 from "../../docs/manual/en/08-ai-assistant.md?raw";
import en09 from "../../docs/manual/en/09-triggers.md?raw";
import en10 from "../../docs/manual/en/10-tool-editor.md?raw";
import en11 from "../../docs/manual/en/11-tool-knowledge.md?raw";
import en12 from "../../docs/manual/en/12-tool-terminal.md?raw";
import en13 from "../../docs/manual/en/13-tool-browser.md?raw";
import en14 from "../../docs/manual/en/14-tool-specialists.md?raw";
import en15 from "../../docs/manual/en/15-tool-desktop.md?raw";
import en16 from "../../docs/manual/en/16-bottom-console.md?raw";
import en17 from "../../docs/manual/en/17-settings-troubleshooting.md?raw";

export interface ManualHeading {
  id: string;
  level: 2 | 3;
  text: string;
}

const MANUAL_DOCS_ZH: Readonly<Record<GuideConcreteChapterId, string>> = {
  quickstart: zh01,
  navigation: zh02,
  "project-resources": zh03,
  "canvas-inspector": zh04,
  "versions-branches": zh05,
  "prefab-factory": zh06,
  missions: zh07,
  "ai-assistant": zh08,
  triggers: zh09,
  "tool-editor": zh10,
  "tool-knowledge": zh11,
  "tool-terminal": zh12,
  "tool-browser": zh13,
  "tool-specialists": zh14,
  "tool-desktop": zh15,
  "bottom-console": zh16,
  "settings-troubleshooting": zh17,
};

const MANUAL_DOCS_EN: Readonly<Record<GuideConcreteChapterId, string>> = {
  quickstart: en01,
  navigation: en02,
  "project-resources": en03,
  "canvas-inspector": en04,
  "versions-branches": en05,
  "prefab-factory": en06,
  missions: en07,
  "ai-assistant": en08,
  triggers: en09,
  "tool-editor": en10,
  "tool-knowledge": en11,
  "tool-terminal": en12,
  "tool-browser": en13,
  "tool-specialists": en14,
  "tool-desktop": en15,
  "bottom-console": en16,
  "settings-troubleshooting": en17,
};

export function getManualMarkdown(chapterId: GuideConcreteChapterId, locale: LocaleId): string {
  return locale === "en-US" ? MANUAL_DOCS_EN[chapterId] : MANUAL_DOCS_ZH[chapterId];
}

export function getManualSearchHaystack(chapterId: GuideConcreteChapterId): string {
  return `${MANUAL_DOCS_ZH[chapterId]}\n${MANUAL_DOCS_EN[chapterId]}`.toLowerCase();
}

export function cleanHeadingText(raw: string): string {
  return raw
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
}

export function makeHeadingAnchorId(index: number): string {
  return `qsg-doc-sec-${index}`;
}

export function extractManualHeadings(markdown: string): ManualHeading[] {
  const headings: ManualHeading[] = [];
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  let seq = 0;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{2,3})\s+(.+?)\s*#*$/.exec(line);
    if (!match) continue;
    const level = match[1]!.length as 2 | 3;
    const text = cleanHeadingText(match[2]!);
    if (!text) continue;
    headings.push({
      id: makeHeadingAnchorId(seq),
      level,
      text,
    });
    seq += 1;
  }
  return headings;
}

export function extractSearchSnippet(markdown: string, queryLower: string): string | null {
  if (!queryLower) return null;
  const plain = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\|/g, " ")
    .replace(/[*`>_-]{2,}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const idx = plain.toLowerCase().indexOf(queryLower);
  if (idx < 0) return null;
  const start = Math.max(0, idx - 18);
  const end = Math.min(plain.length, idx + queryLower.length + 34);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < plain.length ? "…" : "";
  return `${prefix}${plain.slice(start, end).trim()}${suffix}`;
}
