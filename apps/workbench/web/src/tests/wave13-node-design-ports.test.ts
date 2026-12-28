/** Wave 13 · 右键「编辑节点（外观 / 大小 / 端口）」专属编辑模式与自定义输入/输出点测试。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  readCanvasUnitSources,
  readNodeUnitSources,
  readWorkbenchShellSources,
} from "./support/read-sources.ts";
import { LayoutStore } from "../store/layout-store.ts";
import { buildFlowGraph, handlesForNode } from "../lib/flow-graph.ts";
import type { Topology } from "../types.ts";

const webRoot = resolve(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

test("W13-1 LayoutStore 与 buildFlowGraph 持久化并透传节点自定义外观字段（主题色 / 底色 / 圆角 / 端口标签）", () => {
  const store = new LayoutStore();
  store.applyLayout({
    schemaVersion: 1,
    graphId: "g_w13",
    nodes: {
      n1: { x: 100, y: 120, w: 272, h: 160 },
    },
  });
  store.setNodePresentation(
    "n1",
    {
      shape: "diamond",
      accentColor: "#7C3AED",
      surfaceColor: "#F5F3FF",
      borderRadius: 24,
      showPortLabels: true,
      orientation: 90,
    },
    { persist: false },
  );
  const entry = store.getSnapshot().nodes.n1!;
  assert.equal(entry.accentColor, "#7C3AED");
  assert.equal(entry.surfaceColor, "#F5F3FF");
  assert.equal(entry.borderRadius, 24);
  assert.equal(entry.showPortLabels, true);

  const topo: Topology = {
    schemaVersion: 2,
    id: "g_w13",
    name: "W13",
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      n1: {
        uid: "n1",
        primitive: "worker",
        lifecycle: "active",
        execMode: "active",
        overrides: {
          label: "多输入节点",
          ports: {
            inputs: [
              { id: "in", label: "主输入", dataType: "text" },
              { id: "ref_img", label: "参考图", dataType: "image", multiple: true },
            ],
            outputs: [{ id: "out_1", label: "主输出", dataType: "json" }],
          },
        },
      },
    },
    edges: {},
  };

  const built = buildFlowGraph({ topology: topo, layout: store.getSnapshot().nodes });
  const node = built.nodes[0]!;
  assert.equal(node.data.accentColor, "#7C3AED");
  assert.equal(node.data.surfaceColor, "#F5F3FF");
  assert.equal(node.data.borderRadius, 24);
  assert.equal(node.data.showPortLabels, true);

  const handles = handlesForNode(topo.nodes.n1!, "worker", node.data.ports);
  assert.equal(handles.targets.length, 2);
  assert.equal(handles.targets[1]!.id, "ref_img");
  assert.equal(handles.targets[1]!.dataType, "image");
  assert.equal(handles.sources.length, 1);
});

test("W13-2 静态接线：<NodeResizer> 在 studio 选中或编辑外观时激活，支持 NodeDesignPanel 与增减输入点", () => {
  const nodeSrc = readNodeUnitSources();
  assert.match(nodeSrc, /const showResizer = Boolean\(data\.resizable !== false && \(editingAppearance \|\| isSelected\) && data\.mode === "studio"/);
  assert.match(nodeSrc, /data-editing-appearance=/);
  assert.match(nodeSrc, /flow-node-edit-banner-/);

  const ctxSrc = read("components/CanvasContextMenu.tsx");
  assert.match(ctxSrc, /data-testid="ctx-edit-node-design"/);
  assert.match(ctxSrc, /调整外观与接口/);

  const canvasSrc = readCanvasUnitSources();
  assert.match(canvasSrc, /editingDesignNodeUid/);
  assert.match(canvasSrc, /<NodeDesignPanel/);
  assert.match(canvasSrc, /op: "patch_node_overrides"/);

  const panelSrc = readNodeUnitSources();
  assert.match(panelSrc, /data-testid="node-design-panel"/);
  assert.match(panelSrc, /data-testid="node-design-add-input-btn"/);
  assert.match(panelSrc, /data-testid="node-design-save-ports-btn"/);
  const panelCodeOnly = panelSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(panelCodeOnly, /<select\b/, "遵循 W7-5 零原生 <select> 约束");
});

test("W13-3 回归守卫：移除非活跃项目绝不触发新手引导、桌面 titleBarOverlay 透明化、AI 助手全量 17 工具激活", () => {
  const modalSrc = read("components/ProjectModal.tsx");
  assert.match(modalSrc, /onProjectListRefresh/);

  const appSrc = readWorkbenchShellSources();
  // Wave UX-3 已彻底移除启动/切项目自动弹脸逻辑，手册仅支持用户主动点击唤起（比旧 guard 更严格）
  assert.doesNotMatch(appSrc, /shouldAutoOpenGuide\(/);
  assert.match(appSrc, /onProjectListRefresh=\{(?:props\.|ws\.)?refreshProjectListOnly\}/);

  const desktopMain = readFileSync(resolve(webRoot, "../../..", "desktop/src/main.ts"), "utf8");
  assert.match(desktopMain, /titleBarStyle:\s*"hidden"/);
  assert.match(desktopMain, /calcite:windowMinimize/);
  assert.match(desktopMain, /calcite:windowToggleMaximize/);
  assert.match(desktopMain, /calcite:windowClose/);

  const copilotService = readFileSync(resolve(webRoot, "../../../..", "packages/copilot/src/service.ts"), "utf8");
  assert.match(copilotService, /const requestedToolNames = deps\.tools\.map\(\(t\) => t\.name\)/);
  assert.match(copilotService, /tools:\s*allAllowedToolNames/);
  assert.match(copilotService, /session\.setActiveToolsByName\(requestedToolNames\)/);
  // 治理会话按 `governance_` 前缀放行（精确集合由 AssistantService 再校验），白名单硬断言必须带此契约。
  assert.match(copilotService, /assertAssistantToolAllowlist\(session\.getActiveToolNames\(\), \{ allowGovernanceTools: true \}\)/);
});
