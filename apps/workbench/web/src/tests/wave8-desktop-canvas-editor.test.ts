/** Wave 8 · 前端单测：滚轮缩放默认、端口旋转/形态持久化、强类型多端口、右键菜单、CodeMirror 弹出编辑器、桌面去 Daemon 与新品牌图标。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
  readCanvasUnitSources,
  readEditorsAndTerminalUnitSources,
  readWorkbenchPagesSources,
  readWorkbenchShellSources,
} from "./support/read-sources.ts";
import {
  nextOrientation,
  parseScriptPortAnnotations,
  readCanvasWheelMode,
} from "../lib/canvas-prefs.ts";
import { PORT_TYPE_COLORS, buildFlowGraph, handlesForNode } from "../lib/flow-graph.ts";
import { LayoutStore } from "../store/layout-store.ts";
import type { Topology } from "../types.ts";

import { resolve } from "node:path";
const webRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(webRoot, "../../../..");
const read = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

test("W8-2 鼠标滚轮默认缩放模式 + 顺时针 90° 端口旋转循环", () => {
  assert.equal(readCanvasWheelMode(), "zoom");
  assert.equal(nextOrientation(0), 90);
  assert.equal(nextOrientation(90), 180);
  assert.equal(nextOrientation(180), 270);
  assert.equal(nextOrientation(270), 0);
});

test("W8-1/W8-3 脚本注释 @in/@out 自动解析强类型多端口", () => {
  const code = `
    // @in prompt:text 提示词
    // @in ref_img:image 参考图
    // @out frames:image 关键帧
    // @out meta:json 元数据
    return { content: inputs.text };
  `;
  const parsed = parseScriptPortAnnotations(code);
  assert.deepEqual(parsed.inputs, [
    { id: "prompt", label: "提示词", dataType: "text" },
    { id: "ref_img", label: "参考图", dataType: "image" },
  ]);
  assert.deepEqual(parsed.outputs, [
    { id: "frames", label: "关键帧", dataType: "image" },
    { id: "meta", label: "元数据", dataType: "json" },
  ]);
});

test("W8-3 handlesForNode 与 buildFlowGraph 支持强类型多端口、媒体画框自动推断与端口旋转", () => {
  const handles = handlesForNode(
    { uid: "n1", primitive: "script", overrides: {}, lifecycle: "active", execMode: "active" },
    "script",
    {
      inputs: [
        { id: "a", label: "A", dataType: "text" },
        { id: "b", label: "B", dataType: "image" },
      ],
      outputs: [
        { id: "out1", label: "输出1", dataType: "json" },
        { id: "out2", label: "输出2", dataType: "video" },
      ],
    },
  );
  assert.equal(handles.targets.length, 2);
  assert.equal(handles.targets[1]!.color, PORT_TYPE_COLORS.image);
  assert.equal(handles.sources.length, 2);
  assert.equal(handles.sources[0]!.color, PORT_TYPE_COLORS.json);

  const topology: Topology = {
    schemaVersion: 2,
    id: "g_w8",
    name: "W8",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      pic: {
        uid: "pic",
        primitive: "source",
        overrides: {
          label: "图",
          source: { active: true, mode: "media", attachments: [] },
          // B4：显式 fromPort 必须存在于真实 outputs；媒体 source 自定义 img 输出口。
          ports: { outputs: [{ id: "img", label: "图像", dataType: "image" }] },
        },
        lifecycle: "active",
        execMode: "active",
      },
      worker: {
        uid: "worker",
        primitive: "worker",
        overrides: {
          label: "工位",
          // B4：显式 toPort 必须存在于真实 inputs；工位声明 ref 参考图输入口。
          ports: { inputs: [{ id: "ref", label: "参考图", dataType: "image" }] },
        },
        lifecycle: "active",
        execMode: "active",
      },
    },
    edges: {
      e1: { id: "e1", from: "pic", to: "worker", fromPort: "img", toPort: "ref", kind: "required", enabled: true },
    },
  };
  const built = buildFlowGraph({
    topology,
    layout: {
      worker: { x: 400, y: 120, w: 268, h: 152, shape: "diamond", orientation: 180 },
    },
  });
  const picNode = built.nodes.find((n) => n.id === "pic")!;
  const workerNode = built.nodes.find((n) => n.id === "worker")!;
  assert.equal(picNode.data.shape, "media", "媒体源节点应自动推断为 media 画框");
  assert.equal(workerNode.data.shape, "diamond");
  assert.equal(workerNode.data.orientation, 180);
  assert.equal(built.edges[0]!.sourceHandle, "img");
  assert.equal(built.edges[0]!.targetHandle, "ref");
});

test("W8-3 LayoutStore.setNodePresentation 持久保留 shape / orientation 且坐标更新不丢失展示属性", () => {
  const store = new LayoutStore({ debounceMs: 5000 });
  store.applyLayout({ schemaVersion: 1, graphId: "g1", nodes: { n1: { x: 10, y: 20, w: 268, h: 152 } } });
  store.setNodePresentation("n1", { shape: "media", orientation: 90 });
  store.setNodePosition("n1", 100, 200);
  const entry = store.getSnapshot().nodes.n1!;
  assert.equal(entry.x, 100);
  assert.equal(entry.y, 200);
  assert.equal(entry.shape, "media");
  assert.equal(entry.orientation, 90);
});

test("W8-2/W8-5/W8-6/W8-7 静态接线：滚轮缩放 / 右键菜单 / 顶栏 CodeMirror 弹窗 / 去 Daemon / 全端新图标", () => {
  const canvas = readCanvasUnitSources();
  assert.match(canvas, /zoomOnScroll=\{wheelMode === "zoom"\}/);
  assert.match(canvas, /<CanvasContextMenu/);
  assert.match(canvas, /onPaneContextMenu/);
  assert.match(canvas, /onNodeContextMenu/);
  assert.match(canvas, /onEdgeContextMenu/);

  const editor = readEditorsAndTerminalUnitSources();
  assert.match(editor, /@codemirror\/view/);
  assert.match(editor, /data-testid="workbench-editor-modal"/);
  assert.match(editor, /data-testid="codemirror-host"/);
  assert.match(editor, /data-testid="editor-new-file-panel"/);
  assert.match(editor, /data-testid="editor-image-pane"/);

  const shell = readWorkbenchShellSources();
  assert.match(shell, /isDesktopApp\(\)/);
  assert.match(shell, /<CalciteMark size=\{2[02]\} \/>/);
  assert.match(read("components/LeftWorkspaceSidebar.tsx"), /left-rail-editor/);

  const pages = readWorkbenchPagesSources();
  assert.match(pages, /<AppearanceSettingsWorkspace/);
  const habitsSection = read("components/settings/HabitsLanguageSection.tsx");
  assert.match(habitsSection, /testId="settings-wheel-mode"/);
  assert.match(pages, /模型、工具与工作台设置|模型与工作台设置/);
  // Regression guard for Round 1 Electron QA P1: CONNECTION · LOCAL PERSISTENT Daemon block must be hidden in desktop mode
  assert.match(pages, /\{!desktop \? \([\s\S]{0,140}CONNECTION · LOCAL PERSISTENT/);

  assert.equal(existsSync(resolve(repoRoot, "apps/desktop/build/icon.ico")), true);
  assert.equal(existsSync(resolve(repoRoot, "apps/desktop/build/icon.png")), true);
  assert.equal(existsSync(resolve(repoRoot, "apps/desktop/build/tray-icon.png")), true);
  assert.equal(existsSync(resolve(repoRoot, "apps/workbench/web/public/calcite-icon.png")), true);
});
