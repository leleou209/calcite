/** Wave 10 · 前端单测：顶栏统一编辑器入口、AI 独立侧抽屉与按需 2-Tab 节点属性栏解耦、多格式文件与媒体编辑器。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  readCanvasUnitSources,
  readEditorsAndTerminalUnitSources,
  readInspectorUnitSources,
  readWorkbenchShellSources,
} from "./support/read-sources.ts";

const webRoot = resolve(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

test("W10-1 编辑器升格至左侧主活动栏 + 画布内删掉孤立按钮 + 彻底移除重复 drawer-switcher", () => {
  const shell = read("components/Shell.tsx");
  const sidebar = read("components/LeftWorkspaceSidebar.tsx");
  assert.match(sidebar, /data-testid="left-rail-editor"/);
  assert.doesNotMatch(shell, /testId:\s*"topbar-editor-btn"/, "编辑器已升格为左侧主支柱，不应重复出现在顶栏工作台工具菜单中");
  assert.match(shell, /data-testid="topbar-ai-btn"/);

  const canvas = readCanvasUnitSources();
  assert.doesNotMatch(canvas, /data-testid="canvas-open-editor-btn"/, "画布内孤立编辑器浮标应已收敛至顶栏");

  const app = readWorkbenchShellSources();
  assert.doesNotMatch(app, /className="drawer-switcher"/, "不得保留重复的 AI 助手/节点配置切换栏");
  assert.match(app, /data-testid="ai-assistant-drawer"/);
  assert.match(app, /onOpenFile=\{openEditorFile\}/);
  // Regression guard for Round 1 QA: keep editor mounted across close/reopen so multi-tabs persist
  assert.match(app, /\{(?:props\.)?editorMounted && \(/);

  // Regression guard for Round 1 QA: initial canvas must have no pre-selected node so canvas opens 100% full width
  const inter = read("store/interaction-store.ts");
  assert.match(inter, /selectedNodeUid:\s*null,\s*selectedNodeUids:\s*\[\]/);
});

test("W10-3 极简 2-Tab 按需节点属性栏（仅留 设置 | 输出 + 3 档工具权限预设）", () => {
  const insp = readInspectorUnitSources();
  assert.match(insp, /data-testid="inspector-node-title"/);
  assert.match(insp, /data-testid="inspector-tool-preset"/);
  assert.match(insp, /仅对话/);
  assert.match(insp, /只读核查/);
  assert.match(insp, /读写执行/);
  assert.match(insp, /\["config", "(?:性质与内容|设置)"\]/);
  assert.match(insp, /\["slots", "(?:运行|输出)"\]/);
  assert.doesNotMatch(insp, /inspector-markdown-tab/, "Markdown 页签已统一归口至大窗文件编辑器");
  assert.doesNotMatch(insp, /inspector-focus-btn/, "冗余聚焦按钮已收口");
});

test("W10-2 统一多标签文件与媒体编辑器（新建文件 / CodeMirror 6 / 图片缩放旋转裁剪存盘 / 音视频播放）", () => {
  const editor = readEditorsAndTerminalUnitSources();
  assert.match(editor, /data-testid="editor-new-file-btn"/);
  assert.match(editor, /data-testid="editor-new-file-panel"/);
  assert.match(editor, /data-testid="editor-create-file-btn"/);
  assert.match(editor, /data-testid="editor-image-pane"/);
  assert.match(editor, /data-testid="editor-image-crop-btn"/);
  assert.match(editor, /data-testid="editor-image-save-workspace"/);
  assert.match(editor, /data-testid="editor-av-pane"/);
  assert.match(editor, /writeMountFile/);
});
