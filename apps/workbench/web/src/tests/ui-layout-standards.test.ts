import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readBottomConsoleUnitSources,
  readCanvasUnitSources,
  readEditorsAndTerminalUnitSources,
  readInspectorUnitSources,
  readNodeUnitSources,
  readWorkbenchPagesSources,
  readWorkbenchShellSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webSrc = resolve(__dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

test("UI 规范门禁 1：.field input / .nested-grid input 必须排除 checkbox 与 radio，严禁漂浮居中", () => {
  const css = readWorkbenchStylesBundle();
  // 禁止出现不带 :not([type="checkbox"]) 的 `.field input` 或 `.nested-grid input`
  assert.doesNotMatch(
    css,
    /\.field\s+input(?!:not\(\[type="checkbox"\]\))/,
    ".field input 必须带 :not([type=\"checkbox\"]):not([type=\"radio\"])，防止复选框被 width:100% 拉成居中漂浮",
  );
  assert.doesNotMatch(
    css,
    /\.nested-grid\s+input(?!:not\(\[type="checkbox"\]\))/,
    ".nested-grid input 必须带 :not([type=\"checkbox\"]):not([type=\"radio\"])",
  );
  assert.match(css, /input\[type="checkbox"\],\s*input\[type="radio"\]\s*\{[\s\S]*?width:\s*15px;/);
  assert.match(css, /\.field-bool-row\s*\{[\s\S]*?display:\s*flex;/);
});

test("UI 规范门禁 2：全局 .calcite-select-trigger 不得写死 220px，表单容器内必须 width:100%", () => {
  const css = readWorkbenchStylesBundle();
  const baseBlock = css.match(/\.calcite-select-trigger\s*\{[^}]*\}/)?.[0] ?? "";
  assert.ok(baseBlock.length > 0, "必须存在 .calcite-select-trigger 基类");
  assert.doesNotMatch(
    baseBlock,
    /max-width:\s*220px/,
    "全局 .calcite-select-trigger 严禁写死 max-width: 220px，应仅作用于 .topbar/.project-picker/.branch-picker",
  );
  assert.match(css, /\.field\s+\.calcite-select-trigger:not\(\.compact\)[\s\S]*?width:\s*100%;/);
  assert.match(css, /\.io-port-grid-2\s+\.calcite-select-trigger[\s\S]*?width:\s*100%;/);
});

test("UI 规范门禁 3：满高滚动容器严禁裸用内联 display: grid 造成行与胶囊纵向拉伸", () => {
  const css = readWorkbenchStylesBundle();
  assert.match(css, /\.insp-pane,\s*\.modal-body,\s*\.focus-col-body\s*\{\s*align-content:\s*start;\s*\}/);

  for (const [label, src] of [
    ["components/NodeIoPane.tsx", readEditorsAndTerminalUnitSources()],
    ["components/Inspector.tsx", readInspectorUnitSources()],
    ["components/ProjectModal.tsx", read("components/ProjectModal.tsx")],
    ["components/QuickStartGuide.tsx", read("components/QuickStartGuide.tsx")],
  ] as const) {
    assert.doesNotMatch(
      src,
      /className="[^"]*(?:insp-pane|modal-body)[^"]*"[^>]*style=\{\{\s*display:\s*"grid"/,
      `${label} 严禁在满高滚动容器上直接裸写 style={{ display: "grid" }}`,
    );
  }
});

test("UI 规范门禁 4：NodeIoPane 使用统一语义类与模板中文名回退（防胶囊变形与裸露 UID）", () => {
  const ioSrc = read("components/NodeIoPane.tsx");
  assert.match(ioSrc, /className="insp-pane io-pane"/);
  assert.match(ioSrc, /className="io-port-grid-2"/);
  assert.match(ioSrc, /className="io-wired-pill"/);
  assert.match(ioSrc, /prefabs\?:\s*Prefab\[\]/);
  assert.match(ioSrc, /targetPrefab\?\.defaults\?\.label/);

  const inspSrc = readInspectorUnitSources();
  assert.match(inspSrc, /field-bool-row/);
  assert.match(inspSrc, /prefabs=\{props\.prefabs\}/);
});


test("UI 规范门禁 5：全局 Markdown 渲染与编辑态原文 / 失焦渲染原语完整接线", () => {
  const mdSrc = read("components/MarkdownField.tsx");
  assert.match(mdSrc, /export const MarkdownView = memo/);
  assert.match(mdSrc, /export function MarkdownField/);
  assert.match(mdSrc, /data-md-mode="editing"/);
  assert.match(mdSrc, /data-md-mode="rendered"/);
  assert.match(mdSrc, /composingRef/);
  assert.match(mdSrc, /setEditing\(false\)/);

  const flowNodeSrc = readNodeUnitSources();
  for (const [label, src] of [
    ["units/node (CalciteFlowNode)", flowNodeSrc],
    ["units/inspector (Inspector)", readInspectorUnitSources()],
    ["features/editors (NodeFocusStudio)", readEditorsAndTerminalUnitSources()],
    ["components/BottomConsole.tsx", readBottomConsoleUnitSources()],
    ["components/HitlOverlayCard.tsx", read("components/HitlOverlayCard.tsx")],
    ["shell (Modals)", readWorkbenchShellSources()],
    ["features/graphs+runs (Pages)", readWorkbenchPagesSources()],
  ] as const) {
    assert.match(src, /MarkdownField|MarkdownView/, `${label} 必须接入全局 Markdown 原语`);
  }

  assert.match(flowNodeSrc, /<MarkdownField[\s\S]*?inlineCanvas/);
  assert.match(flowNodeSrc, /<MarkdownView/);

  const pagesSrc = readWorkbenchPagesSources();
  assert.doesNotMatch(pagesSrc, /ARTIFACT_MD_CSS/, "Pages.tsx 不得重复内联独立 Markdown CSS，必须统一使用全局 .calcite-md");
});

test("UI 规范门禁 6：全局统一暖纸细滑轮规范（禁用 Windows 粗黑滚动条与上下箭头）", () => {
  const css = readWorkbenchStylesBundle();
  assert.match(css, /:root\s*\{[\s\S]*?color-scheme:\s*light;/);
  assert.match(css, /\*::-webkit-scrollbar\s*\{[\s\S]*?width:\s*5px;/);
  assert.match(css, /\*::-webkit-scrollbar-button\s*\{[\s\S]*?display:\s*none;/);
  assert.match(css, /\.calcite-md-field\s*\{/);
  assert.match(css, /\.calcite-md-editor-wrap\s*\{/);
});


test("UI 规范门禁 7：双阶段 GPU 缩放管线（零整树重渲染、缩放期 GPU 合成、停手高清重光栅化、Electron GPU 加速）", () => {
  const canvasSrc = readCanvasUnitSources();
  assert.doesNotMatch(
    canvasSrc,
    /onMove=\{\([^)]*\)\s*=>\s*setZoom/,
    "严禁在 ReactFlow.onMove 中每帧调用 setZoom 导致整棵 FlowCanvas 重渲染卡顿",
  );
  assert.match(canvasSrc, /const CanvasGpuZoomController = memo\(/);
  assert.match(canvasSrc, /dataset\.interacting\s*=\s*"true"/);
  assert.match(canvasSrc, /delete el\.dataset\.interacting/);
  assert.match(canvasSrc, /const ZoomPercentButton = memo\(/);
  assert.match(canvasSrc, /const CalciteGroupNode = memo\(/);
  assert.match(canvasSrc, /const RejectLoopEdge = memo\(/);

  const nodeSrc = readNodeUnitSources();
  assert.match(nodeSrc, /export const CalciteFlowNode = memo\(/);

  const css = readWorkbenchStylesBundle();
  // 严禁无条件在 .react-flow__viewport 上常驻 will-change: transform（必须限定在 [data-interacting="true"] 下）
  assert.doesNotMatch(
    css,
    /(?:^|\n)\.react-flow__viewport\s*\{[^}]*will-change:\s*transform/,
    "will-change: transform 必须限定在 [data-interacting=\"true\"] 缩放期，禁止常驻导致停手后 Markdown 位图发糊",
  );
  assert.match(
    css,
    /\.calcite-flow-canvas\[data-interacting="true"\]\s+\.react-flow__viewport\s*\{[\s\S]*?will-change:\s*transform;/,
  );
  assert.match(
    css,
    /\.calcite-flow-canvas\[data-interacting="true"\]\s+\.react-flow__node\s*\{[\s\S]*?pointer-events:\s*none;/,
  );
  assert.match(css, /\.calcite-flow-node-card\s*\{\s*contain:\s*layout style;\s*\}/);

  const desktopMain = readFileSync(resolve(webSrc, "../../../desktop/src/main.ts"), "utf8");
  assert.match(desktopMain, /enable-gpu-rasterization/);
  assert.match(desktopMain, /enable-zero-copy/);
});


test("UI 规范门禁 8：晴空淡蓝默认主题 + 自定义颜色与点阵解析 + 设置页主题面板接线", async () => {
  const { DEFAULT_THEME_PRESET_ID, THEME_PRESETS, resolveTheme } = await import("../lib/theme-prefs.ts");
  assert.equal(DEFAULT_THEME_PRESET_ID, "sky-blue");
  assert.equal(THEME_PRESETS.length, 7);

  const defTheme = resolveTheme({ presetId: "sky-blue" });
  assert.equal(defTheme.canvasBg, "#EAF2FB");
  assert.ok(defTheme.dotSize >= 1.8, "点状纹个头应清晰可见");

  const custom = resolveTheme({
    presetId: "sky-blue",
    customCanvasBg: "#DCEBFA",
    customDotColor: "#7A9BC0",
    customDotSize: 2.4,
    customAccentColor: "#D97706",
  });
  assert.equal(custom.canvasBg, "#DCEBFA");
  assert.equal(custom.dotColor, "#7A9BC0");
  assert.equal(custom.dotSize, 2.4);
  assert.equal(custom.accentColor, "#D97706");

  // 非法 hex 与超界点阵自动安全兜底
  const clamped = resolveTheme({ presetId: "warm-paper", customCanvasBg: "not-a-color", customDotSize: 99 });
  assert.equal(clamped.canvasBg, "#F2EFE6");
  assert.equal(clamped.dotSize, 3.2);

  const pagesSrc = readWorkbenchPagesSources();
  assert.match(pagesSrc, /<AppearanceSettingsWorkspace/);
  const themeSectionSrc = read("components/settings/ThemePaletteSection.tsx");
  assert.match(themeSectionSrc, /data-testid="settings-theme-section"/);
  assert.match(themeSectionSrc, /data-testid="theme-custom-bg"/);
  assert.match(themeSectionSrc, /data-testid="theme-custom-dot-size"/);
});

test("UI 规范门禁 9：纯图标悬浮条、琥珀金运行环、滚动虚线动画、自绘三系统按钮与长拉框选解耦", () => {
  const nodeSrc = readNodeUnitSources();
  assert.match(nodeSrc, /calcite-quickbar-icon-btn/);
  assert.match(nodeSrc, /QuickbarIcon/);

  const menuSrc = read("components/CanvasContextMenu.tsx");
  assert.match(menuSrc, /data-testid="ctx-rotate-ports"/);

  const canvasSrc = readCanvasUnitSources();
  assert.match(canvasSrc, /EMPTY_SELECTED_UIDS/);
  assert.match(canvasSrc, /marqueeDraggingRef/);
  assert.match(canvasSrc, /onSelectionStart/);
  assert.match(canvasSrc, /onSelectionEnd/);

  const css = readWorkbenchStylesBundle();
  assert.match(css, /@keyframes calcite-edge-march/);
  assert.match(css, /\.react-flow__edge\.edge-flow-flowing\s+\.react-flow__edge-path[\s\S]*?stroke-dasharray:\s*8 6/);
  assert.match(css, /\.react-flow__node\.run-running\s+\.calcite-flow-node-card[\s\S]*?#D97706/);
  assert.match(css, /\.desktop-win-btn\.close:hover[\s\S]*?#E81123/);
  assert.match(css, /\[data-color-scheme="dark"\]\s+\.desktop-win-btn\.close:hover[\s\S]*?#E81123/);
  assert.match(css, /html\[data-desktop="true"\]\s+\.tb-right[\s\S]*?align-self:\s*stretch[\s\S]*?height:\s*100%/);
  assert.match(css, /\.desktop-win-controls\s*\{[^}]*align-self:\s*stretch[^}]*height:\s*100%/);
  assert.match(css, /\.desktop-win-btn\s*\{[^}]*min-height:\s*36px/);

  const shellSrc = read("components/Shell.tsx");
  assert.match(shellSrc, /data-testid="desktop-window-controls"/);
  assert.match(shellSrc, /data-testid="win-btn-minimize"/);
  assert.match(shellSrc, /data-testid="win-btn-maximize"/);
  assert.match(shellSrc, /data-testid="win-btn-close"/);
});
