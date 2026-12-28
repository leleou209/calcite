/**
 * P1-C Global Bilingual Closure verification test & static gates:
 * 1. Unit contract for `pickLocale` across zh-CN / en-US / undefined;
 * 2. Static gate verifying all major workbench components import and invoke `useLocale`;
 * 3. Static gate verifying zero native `<select>` tags and zero hardcoded light/white backgrounds
 *    across ResourceDrawer, AssistantDrawer, BottomConsole, Modals, and ProjectModal.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  readAssistantUnitSources,
  readBottomConsoleUnitSources,
  readCanvasUnitSources,
  readEnvBrowserSpecialistsUnitSources,
  readInspectorUnitSources,
  readKnowledgeAndResourcesUnitSources,
  readPrefabFactoryUnitSources,
  readToolsUnitSources,
  readWorkbenchPagesSources,
  readWorkbenchShellSources,
} from "./support/read-sources.ts";
import { pickLocale } from "../lib/i18n.ts";

const webSrcRoot = resolve(import.meta.dirname, "..");
const COMPONENT_SOURCE_LOADERS: Readonly<Record<string, () => string>> = {
  "Shell.tsx": readWorkbenchShellSources,
  "Pages.tsx": readWorkbenchPagesSources,
  "FlowCanvas.tsx": readCanvasUnitSources,
  "Inspector.tsx": readInspectorUnitSources,
  "PrefabFactory.tsx": readPrefabFactoryUnitSources,
  "ToolsMcpMenu.tsx": readToolsUnitSources,
  "BrowserDock.tsx": readEnvBrowserSpecialistsUnitSources,
  "ResourceDrawer.tsx": readKnowledgeAndResourcesUnitSources,
  "AssistantDrawer.tsx": readAssistantUnitSources,
  "BottomConsole.tsx": readBottomConsoleUnitSources,
  "Modals.tsx": readWorkbenchShellSources,
};
const readComponent = (name: string): string =>
  COMPONENT_SOURCE_LOADERS[name]?.() ?? readFileSync(resolve(webSrcRoot, "components", name), "utf8");

const ALL_WORKBENCH_COMPONENTS = [
  "Shell.tsx",
  "Pages.tsx",
  "FlowCanvas.tsx",
  "Inspector.tsx",
  "PrefabFactory.tsx",
  "ToolsMcpMenu.tsx",
  "BrowserDock.tsx",
  "ResourceDrawer.tsx",
  "AssistantDrawer.tsx",
  "BottomConsole.tsx",
  "Modals.tsx",
  "ProjectModal.tsx",
] as const;

const P1C_OWNED_COMPONENTS = [
  "ResourceDrawer.tsx",
  "AssistantDrawer.tsx",
  "BottomConsole.tsx",
  "Modals.tsx",
  "ProjectModal.tsx",
] as const;

test("pickLocale returns zh-CN by default and en-US when en-US is active", () => {
  assert.equal(pickLocale("zh-CN", "画布", "Canvas"), "画布");
  assert.equal(pickLocale("en-US", "画布", "Canvas"), "Canvas");
  assert.equal(pickLocale(undefined, "资源", "Resources"), "资源");
});

test("static gate: all major workbench components import and call useLocale", () => {
  for (const filename of ALL_WORKBENCH_COMPONENTS) {
    const src = readComponent(filename);
    assert.match(
      src,
      /import\s*\{[^}]*\buseLocale\b[^}]*\}\s*from\s*["'](?:\.\.\/)+lib\/i18n\.ts["']/,
      `${filename} must import useLocale from lib/i18n.ts`,
    );
    assert.match(
      src,
      /\buseLocale\(\)/,
      `${filename} must call useLocale()`,
    );
  }
});

test("static gate: zero native <select> tags and zero hardcoded white/light backgrounds in P1-C components", () => {
  const forbiddenLightBg = /background(?:-color)?\s*:\s*["']?\s*#(?:fff(?:fff)?|fbf9f3|fffdf8|f8fafc|f5f2e9|fef2f2|fffbeb|ecfdf5)\b/i;

  for (const filename of P1C_OWNED_COMPONENTS) {
    const src = readComponent(filename);
    assert.doesNotMatch(src, /<select[\s>]/i, `${filename} must not contain native <select> elements`);
    assert.doesNotMatch(src, forbiddenLightBg, `${filename} must not hardcode white/light background hex colors`);
    assert.match(src, /\bpickLocale\(/, `${filename} must wire pickLocale() for bilingual labels`);
  }
});

test("static gate: P1-C components expose key bilingual pairs without breaking zh-CN labels", () => {
  const resource = readComponent("ResourceDrawer.tsx");
  assert.match(resource, /"资源",\s*"Resources"/);
  assert.match(resource, /"文件树",\s*"Tree"/);
  assert.match(resource, /"媒体网格",\s*"Media Grid"/);
  assert.match(resource, /L\("含子目录", "Include Subdirs"\)/);
  assert.match(resource, /<UiIcon name="check-circle" size=\{10\} \/>/);
  assert.match(resource, /L\("引入外部资源", "Mount Folder"\)/);

  const assistant = readComponent("AssistantDrawer.tsx");
  assert.match(assistant, /"AI 助手",\s*"AI Assistant"/);
  // 权限档位双语名已收敛到 assistant-hud-logic.ts（已拆至 features/assistant/hud-helpers.ts）的单源表；Drawer 只允许经 L(label, labelEn) 渲染。
  const assistantHudLogic = assistant;
  assert.match(assistantHudLogic, /label:\s*"只读",\s*\r?\n\s*labelEn:\s*"Read-only"/);
  assert.match(assistantHudLogic, /label:\s*"副驾驶",\s*\r?\n\s*labelEn:\s*"Copilot"/);
  assert.match(assistantHudLogic, /label:\s*"自主",\s*\r?\n\s*labelEn:\s*"Autonomous"/);
  assert.match(assistant, /ASSISTANT_PERMISSION_TIERS/);
  assert.match(assistant, /L\(currentTierMeta\.label,\s*currentTierMeta\.labelEn\)/);
  assert.match(assistant, /"发送",\s*"Send"/);

  const bottomConsole = readComponent("BottomConsole.tsx");
  assert.match(bottomConsole, /vars:\s*\{\s*zh:\s*"步骤输出",\s*en:\s*"Step Outputs"\s*\}/);
  assert.match(bottomConsole, /live:\s*\{\s*zh:\s*"实时过程",\s*en:\s*"Live Stream"\s*\}/);
  assert.match(bottomConsole, /waterfall:\s*\{\s*zh:\s*"耗时与费用",\s*en:\s*"Timing & Cost"\s*\}/);
  assert.match(bottomConsole, /"无待处理",\s*"No Pending"/);

  const modals = readComponent("Modals.tsx");
  assert.match(modals, /"新建产线",\s*"New Pipeline"/);
  assert.match(modals, /"连接本地服务",\s*"Connection"/);
  assert.match(modals, /"版本冲突",\s*"Version Conflict"/);

  const projectModal = readComponent("ProjectModal.tsx");
  assert.match(projectModal, /"项目",\s*"Projects"/);
  assert.match(projectModal, /"打开已有目录",\s*"Open Folder"/);
  assert.match(projectModal, /"项目环境 · environment\.md",\s*"Environment Doc · environment\.md"/);
});
