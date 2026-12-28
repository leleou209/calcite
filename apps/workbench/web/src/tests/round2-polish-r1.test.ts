/**
 * Track R1 · Round-2 Live QA Polish 单元测试与防回归门禁：
 * 1) Fix #1 (P0): WorkbenchEditorModal 暗色模式零硬编码浅色背景 / 暗色单向文字色 + styles.css 语义变量覆盖；
 * 2) Fix #5: ProviderMenu 弹窗视口折叠导航（← 返回厂商列表）、宽 API Key 输入框、parseModelIdsInput 自动拆分去重（+ 按钮与保存双触发）；
 * 3) Fix #6a: Pages.tsx 图库存在图包时 OnboardingChecklist 默认折叠 1 行、显式刷新按钮与挂载自动刷新；
 * 4) 零原生 <select> 门禁。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  readModelsAndProxyUnitSources,
  readWorkbenchPagesSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import { resolve } from "node:path";
import ts from "typescript";

const webRoot = resolve(import.meta.dirname, "..");
const readWeb = (relPath: string): string => readFileSync(resolve(webRoot, relPath), "utf8");

function transpileSlice<T>(source: string, startMarker: string, endMarker: string): T {
  const startIdx = source.indexOf(startMarker);
  const endIdx = source.indexOf(endMarker, startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, `无法定位代码段: ${startMarker} .. ${endMarker}`);
  const slice = source.slice(startIdx, endIdx);
  const transpiled = ts.transpileModule(slice, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      strict: true,
    },
  });
  const exportsObj: Record<string, unknown> = {};
  const fn = new Function("exports", transpiled.outputText);
  fn(exportsObj);
  return exportsObj as unknown as T;
}

const editorModalSource = [
  readWeb("components/WorkbenchEditorModal.tsx"),
  ...readdirSync(resolve(webRoot, "features/editors"))
    .filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"))
    .sort()
    .map((name) => readWeb(`features/editors/${name}`)),
].join("\n");
const providerMenuSource = readModelsAndProxyUnitSources();
const pagesSource = readWorkbenchPagesSources();
const stylesSource = readWorkbenchStylesBundle();

const { parseModelIdsInput } = transpileSlice<{
  parseModelIdsInput: (raw: string) => string[];
}>(
  providerMenuSource,
  "export function parseModelIdsInput(",
  "function localizeProtocolDisplay(",
);

// ── 1. parseModelIdsInput 单元测试 ────────────────────────────────────────────

test("R1-5 parseModelIdsInput：逗号/中文逗号/分号/换行/空白自动拆分并去重", () => {
  assert.deepEqual(
    parseModelIdsInput("deepseek-chat, flux-1-dev，gpt-image-1\nveo-2"),
    ["deepseek-chat", "flux-1-dev", "gpt-image-1", "veo-2"],
  );
  assert.deepEqual(
    parseModelIdsInput("  deepseek-chat ; flux-1-dev；deepseek-chat\r\n\tdeepseek-ai/DeepSeek-V3  qwen2.5-coder:14b , , "),
    ["deepseek-chat", "flux-1-dev", "deepseek-ai/DeepSeek-V3", "qwen2.5-coder:14b"],
  );
  assert.deepEqual(parseModelIdsInput("   , ， ; ； \n\t "), []);
});

// ── 2. Fix #1 (P0): WorkbenchEditorModal 暗色模式语义化门禁 ───────────────────

test("R1-1 WorkbenchEditorModal.tsx 零硬编码浅色背景与暗色单向文本色", () => {
  const forbiddenLightBg = /#(?:ffffff|fff\b|fafaf8|faf8f3|faf8f2|fffdf8|f8fafc|f5f5f4|f0fdf7|fef2f2|fef7d9)/i;
  assert.doesNotMatch(
    editorModalSource,
    forbiddenLightBg,
    "WorkbenchEditorModal.tsx 不得残留硬编码浅色背景色",
  );
  assert.doesNotMatch(
    editorModalSource,
    /rgba\(\s*255\s*,\s*255\s*,\s*255/i,
    "WorkbenchEditorModal.tsx 不得残留硬编码白色 rgba 背景",
  );
  const forbiddenDarkOnlyText = /#(?:17171a|18181b|27272a|3f3f46|575247)/i;
  assert.doesNotMatch(
    editorModalSource,
    forbiddenDarkOnlyText,
    "WorkbenchEditorModal.tsx 不得残留暗色模式下不可见的深色文字色",
  );
  assert.match(editorModalSource, /backgroundColor:\s*"var\(--surface-1\)"/);
  assert.match(editorModalSource, /color:\s*"var\(--text-1\)"/);
});

test("R1-1 styles.css：editor-modal-* 与 editor-new-card 使用语义变量且具备暗色模式覆盖", () => {
  const shellMatch = stylesSource.match(/\.editor-modal-shell\s*\{[^}]+\}/);
  assert.ok(shellMatch, "styles.css 应定义 .editor-modal-shell");
  assert.match(shellMatch[0], /background:\s*var\(--surface-1\)/);
  assert.doesNotMatch(shellMatch[0], /#ffffff/i);

  const newCardMatch = stylesSource.match(/\.editor-new-card\s*\{[^}]+\}/);
  assert.ok(newCardMatch, "styles.css 应定义 .editor-new-card");
  assert.match(newCardMatch[0], /background:\s*var\(--surface-1\)/);
  assert.doesNotMatch(newCardMatch[0], /#ffffff/i);

  const newPanelMatch = stylesSource.match(/\.editor-new-file-panel\s*\{[^}]+\}/);
  assert.ok(newPanelMatch, "styles.css 应定义 .editor-new-file-panel");
  assert.match(newPanelMatch[0], /background:\s*var\(--surface-2\)/);

  assert.match(stylesSource, /\[data-color-scheme="dark"\]\s+\.editor-modal-shell/);
  assert.match(stylesSource, /\[data-color-scheme="dark"\]\s+\.editor-new-card/);
});

// ── 3. Fix #5: ProviderMenu 弹窗折叠返回 + 宽 Key 输入 + 批量模型 ID ──────────

test("R1-5 ProviderMenu：表单激活时隐藏厂商目录并提供返回按钮、宽 API Key 与自动拆分保存", () => {
  assert.match(providerMenuSource, /data-testid="provider-back-to-list-btn"/);
  assert.match(providerMenuSource, /<UiIcon name="chevron-left" size=\{10\} \/>/);
  assert.match(providerMenuSource, /"返回厂商列表", "Back to Providers"/);
  assert.match(providerMenuSource, /<UiIcon name="chevron-left" size=\{10\} \/>/);
  assert.match(providerMenuSource, /\{!(?:props\.)?showCustomForm\s*\?\s*\(/);
  assert.match(providerMenuSource, /minWidth:\s*280/);
  assert.match(providerMenuSource, /export function parseModelIdsInput\(/);
  assert.match(providerMenuSource, /mergeModelRowsWithInput\(form\.rows,\s*manualModelInput\)/);
  assert.match(providerMenuSource, /data-testid="manual-model-id-input"/);
  assert.match(providerMenuSource, /data-testid="add-manual-model-btn"/);
});

// ── 4. Fix #6a: Pages.tsx 图库引导自动折叠 + 显式刷新 + 挂载自动刷新 ─────────

test("R1-6a Pages.tsx：OnboardingChecklist 默认按图数量折叠，图库具备显式刷新与挂载自动刷新", () => {
  assert.match(pagesSource, /data-testid="onboarding-expand-toggle"/);
  assert.match(pagesSource, /新手 3 步上手 · 展开/);
  assert.match(pagesSource, /3-Step Quick Guide · Expand/);
  assert.match(pagesSource, /hasGraphs\s*=\s*server\.workspaceGraphs\.length\s*>\s*0/);

  assert.match(pagesSource, /onRefreshGraphs\?:\s*\(\)\s*=>\s*Promise<void>\s*\|\s*void/);
  assert.match(pagesSource, /data-testid="graphs-refresh-btn"/);
  assert.match(pagesSource, /workspace\.list_graphs/);

  const hubBlock = readWeb("features/graphs/GraphManagementHub.tsx");
  assert.match(hubBlock, /data-testid="graphs-refresh-btn"/);
  assert.match(hubBlock, /useEffect\(/);
  assert.match(hubBlock, /props\.onRefreshGraphs/);

  const galleryFile = readWeb("features/graphs/StudioGalleryPage.tsx");
  const galleryBlock = galleryFile.slice(
    galleryFile.indexOf("export function StudioGallery"),
    galleryFile.indexOf("export function PrefabLibrary"),
  );
  assert.match(galleryBlock, /data-testid="graphs-refresh-btn"/);
  assert.match(galleryBlock, /useEffect\(/);
  assert.match(galleryBlock, /props\.onRefreshGraphs/);
});

// ── 5. 零原生 <select> 门禁 ───────────────────────────────────────────────────

test("R1 全量目标组件零原生 <select>", () => {
  for (const [name, src] of [
    ["WorkbenchEditorModal.tsx", editorModalSource],
    ["ProviderMenu.tsx", providerMenuSource],
    ["Pages.tsx", pagesSource],
  ] as const) {
    assert.doesNotMatch(src, /<select[\s>]/i, `${name} 不得包含原生 <select>`);
  }
});
