/**
 * Wave 15 前端单测：连线热区磁吸、统一 I/O 端口角色映射、Excalidraw 矢量缩略图与三页签侧边栏。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  readCanvasUnitSources,
  readEditorsAndTerminalUnitSources,
  readInspectorUnitSources,
  readNodeUnitSources,
} from "./support/read-sources.ts";
import {
  checkPortTypeCompatibility,
  defaultPortsForNode,
  edgeKindForOutputPort,
  handlesForNode,
} from "../lib/flow-graph.ts";
import { computeExcalidrawMiniSvg } from "../lib/excalidraw-codec.ts";
import type { NodeInstance } from "../types.ts";

test("W15-1 handlesForNode 与统一输出端口角色推导", () => {
  const judgeNode: NodeInstance = {
    uid: "n_judge",
    primitive: "judge",
    overrides: {},
    lifecycle: "active",
    execMode: "active",
  };
  const defHandles = handlesForNode(judgeNode, "judge");
  assert.equal(defHandles.targets.length, 1);
  assert.equal(defHandles.sources.length, 3);
  const rejectH = defHandles.sources.find((h) => h.id === "reject");
  assert.equal(rejectH?.role, "reject");
  assert.equal(edgeKindForOutputPort(rejectH), "reject");

  // 自定义带 role 的输出端口与输入端口
  const custom = handlesForNode(judgeNode, "judge", {
    inputs: [
      { id: "doc", label: "合同PDF", dataType: "document", role: "required" },
      { id: "ref", label: "标注图", dataType: "image", role: "context" },
    ],
    outputs: [
      { id: "ok", label: "审定稿", dataType: "text", role: "normal" },
      { id: "rej_custom", label: "法务驳回", dataType: "text", role: "reject" },
      { id: "vip", label: "加急通道", dataType: "text", role: "route", routeKey: "vip_lane" },
    ],
  });
  assert.equal(custom.targets.length, 2);
  assert.equal(custom.targets[1]?.role, "context");
  assert.equal(custom.sources.length, 3);
  assert.equal(edgeKindForOutputPort(custom.sources[1]), "reject");
  assert.equal(edgeKindForOutputPort(custom.sources[2]), "conditional");
  assert.equal(defaultPortsForNode("source", "source", { isBoard: true }).outputs[0]?.dataType, "image");
  assert.match(checkPortTypeCompatibility("image", "text").softConvert ?? "", /跨类型/);
});

test("W15-2 ExcalidrawMiniPreview 零依赖矢量 SVG 计算（支持标准 JSON 与 Obsidian Markdown）", () => {
  const sampleBoard = JSON.stringify({
    type: "excalidraw",
    version: 2,
    elements: [
      { id: "r1", type: "rectangle", x: 10, y: 20, width: 160, height: 80, strokeColor: "#17171A", backgroundColor: "#FEF3C7" },
      { id: "t1", type: "text", x: 30, y: 45, width: 120, height: 24, text: "核心架构流程", strokeColor: "#17171A" },
      { id: "a1", type: "arrow", x: 170, y: 60, width: 60, height: 0, points: [[0, 0], [60, 0]] },
      { id: "del", type: "ellipse", x: 0, y: 0, width: 40, height: 40, isDeleted: true },
    ],
    appState: { viewBackgroundColor: "#FAF8F3" },
  });
  const svg = computeExcalidrawMiniSvg(sampleBoard);
  assert.ok(svg, "应解析出矢量预览数据");
  assert.equal(svg.shapeCount, 2);
  assert.equal(svg.textCount, 1);
  assert.deepEqual(svg.previewTexts, ["核心架构流程"]);
  assert.equal(svg.background, "#FAF8F3");
  assert.match(svg.viewBox, /^-?\d+ -?\d+ \d+ \d+$/);
});

test("P1 端口连线命中：target/source 均渲染真实 36px 热区，studio 才开启命中，视觉仍 13px", () => {
  const nodeCard = readNodeUnitSources();
  const hitCount = (nodeCard.match(/className="calcite-port-hit"/g) ?? []).length;
  assert.ok(
    hitCount >= 3,
    "普通 target/source 与管理位动态接触点都必须有真实命中热区",
  );
  const targetBlock = nodeCard.match(/type="target"[\s\S]*?<\/Handle>/)?.[0] ?? "";
  const sourceBlock = nodeCard.match(/type="source"[\s\S]*?<\/Handle>/)?.[0] ?? "";
  assert.match(targetBlock, /aria-hidden="true" className="calcite-port-hit"/);
  assert.match(sourceBlock, /aria-hidden="true" className="calcite-port-hit"/);
  assert.ok(
    (nodeCard.match(/width:\s*13,\s*\r?\n\s*height:\s*13,/g) ?? []).length >= 2,
    "视觉圆点尺寸必须仍为 13x13",
  );

  const canvas = readCanvasUnitSources();
  assert.match(
    canvas,
    /\.calcite-flow-canvas\[data-mode="studio"\] \.calcite-port-handle \{[\s\S]*?pointer-events: all;/,
  );
  assert.match(
    canvas,
    /\.calcite-flow-canvas \.calcite-port-handle \.calcite-port-hit \{[\s\S]*?width: 36px;[\s\S]*?height: 36px;[\s\S]*?margin: -18px 0 0 -18px;/,
  );
  assert.match(
    canvas,
    /\.calcite-flow-canvas\[data-mode="studio"\] \.calcite-port-handle \.calcite-port-hit \{[\s\S]*?pointer-events: auto;/,
  );
  assert.doesNotMatch(canvas, /\[data-mode="run"\] \.calcite-port-handle/);
});

test("W15-3 静态接线：30px 连线热区/34px 磁吸 + 画板内容展示 + 侧边栏三页签零原生 <select>", () => {
  const canvas = readCanvasUnitSources();
  assert.match(canvas, /inset:\s*-9px/);
  assert.match(canvas, /connectionRadius=\{(34|40)\}/);
  assert.match(canvas, /connecting-active/);
  assert.match(canvas, /edgeKindForOutputPort/);

  const nodeCard = readNodeUnitSources();
  assert.match(nodeCard, /ExcalidrawMiniPreview/);
  assert.match(nodeCard, /data-port-role=/);
  assert.match(nodeCard, /calcite-port-handle/);

  const inspector = readInspectorUnitSources();
  assert.match(inspector, /data-testid=\{`inspector-tab-\$\{id\}`\}/);
  assert.match(inspector, /\["io",/);
  assert.match(inspector, /性质与内容/);
  assert.match(inspector, /输入输出/);
  assert.match(inspector, /<NodeIoPane/);

  const ioPane = readEditorsAndTerminalUnitSources();
  assert.match(ioPane, /data-testid="inspector-io-pane"/);
  assert.match(ioPane, /io-add-reject-output-btn/);
  assert.doesNotMatch(ioPane, /<select[\s>]/i, "NodeIoPane 严禁使用原生 <select>");
});

test("W15-5 动态端口落点同步门禁：CalciteFlowNode 与 WiringFlowNodes 端口变化时必须触发 useUpdateNodeInternals", () => {
  const flowNode = readNodeUnitSources();
  assert.match(flowNode, /useUpdateNodeInternals/);
  assert.match(flowNode, /const handleLayoutKey = useMemo\(/);
  assert.match(flowNode, /updateNodeInternals\(nodeInternalId\)/);

  const wiringNodes = readCanvasUnitSources();
  assert.match(wiringNodes, /useUpdateNodeInternals/);
  assert.match(wiringNodes, /useSyncWiringHandles\(/);
});
