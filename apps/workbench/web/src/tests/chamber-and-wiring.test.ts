/**
 * Batch B2 · Workbench 前端强类型端口引擎、投递策略、Collection/Packet 打包、
 * 任意深度室节点（Chamber）树读写与画布视觉元数据自动化测试。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  readAssistantUnitSources,
  readCanvasUnitSources,
  readEditorsAndTerminalUnitSources,
  readInspectorUnitSources,
  readNodeUnitSources,
  readWorkbenchDirSources,
  readWorkbenchShellSources,
} from "./support/read-sources.ts";
import type { EdgeDef, Layout, NodeInstance, Topology } from "../types.ts";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  PORT_TYPE_LABELS,
  checkPortCompatibility,
  createEmptyChamber,
  defaultDeliveryForType,
  getChamberAtPath,
  getChamberBusPinUsage,
  inferOutputDataType,
  isChamberBusUid,
  isChamberNode,
  planDisconnectCleanup,
  planWireConnection,
  syncChamberPorts,
  updateChamberAtPath,
  wrapSelectionIntoChamber,
} from "../lib/port-wiring.ts";
import { buildFlowGraph, handlesForNode, quickbarActionsForNode } from "../lib/flow-graph.ts";

const webSrc = resolve(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

function makeNode(uid: string, primitive: NodeInstance["primitive"], overrides: NodeInstance["overrides"] = {}): NodeInstance {
  return {
    uid,
    primitive,
    overrides,
    lifecycle: "active",
    execMode: "active",
  };
}

function makeTopology(id: string, nodes: Record<string, NodeInstance>, edges: Record<string, EdgeDef> = {}): Topology {
  return {
    schemaVersion: 2,
    id,
    name: id,
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes,
    edges,
  };
}

test("B2-1 defaultDeliveryForType 与 PORT_TYPE_LABELS：视频/文档/文件默认按需，绝不内联视频", () => {
  assert.equal(defaultDeliveryForType("video"), "on_demand");
  assert.equal(defaultDeliveryForType("document"), "on_demand");
  assert.equal(defaultDeliveryForType("file"), "on_demand");

  assert.equal(defaultDeliveryForType("text"), "inline");
  assert.equal(defaultDeliveryForType("image"), "inline");
  assert.equal(defaultDeliveryForType("audio"), "inline");
  assert.equal(defaultDeliveryForType("json"), "inline");
  assert.equal(defaultDeliveryForType("bundle"), "inline");
  assert.equal(defaultDeliveryForType("any"), "inline");

  assert.deepEqual(PORT_TYPE_LABELS, {
    text: "文本",
    image: "图片",
    video: "视频",
    audio: "音频",
    document: "文档",
    file: "文件",
    json: "数据",
    bundle: "封包",
    any: "通用",
  });
});

test("B2-2 inferOutputDataType：按显式端口、附件、画板、source.mode 与 outputContract 推导模态", () => {
  const explicitNode = makeNode("n1", "worker", {
    ports: { outputs: [{ id: "out_v", label: "视频", dataType: "video" }] },
  });
  assert.equal(inferOutputDataType(explicitNode, explicitNode.overrides, "out_v"), "video");

  const imgSrc = makeNode("n_img", "source", {
    source: {
      mode: "media",
      attachments: [{ id: "a1", kind: "image", uri: "assets/1.png", mimeType: "image/png" }],
    },
  });
  assert.equal(inferOutputDataType(imgSrc, imgSrc.overrides), "image");

  const mixedSrc = makeNode("n_mix", "source", {
    source: {
      mode: "media",
      attachments: [
        { id: "a1", kind: "image", uri: "assets/1.png", mimeType: "image/png" },
        { id: "a2", kind: "video", uri: "assets/2.mp4", mimeType: "video/mp4" },
      ],
    },
  });
  assert.equal(inferOutputDataType(mixedSrc, mixedSrc.overrides), "bundle");

  const boardSrc: NodeInstance = {
    ...makeNode("n_board", "source"),
    prefabId: "builtin:source-board",
  };
  assert.equal(inferOutputDataType(boardSrc, boardSrc.overrides), "image");

  const filesSrc = makeNode("n_files", "source", { source: { mode: "files" } });
  assert.equal(inferOutputDataType(filesSrc, filesSrc.overrides), "document");

  const planner = makeNode("n_plan", "worker", { outputContract: { mode: "plan_json" } });
  assert.equal(inferOutputDataType(planner, planner.overrides), "json");

  const worker = makeNode("n_w", "worker");
  assert.equal(inferOutputDataType(worker, worker.overrides), "text");

  const script = makeNode("n_s", "script");
  assert.equal(inferOutputDataType(script, script.overrides), "any");
});

test("B2-3 checkPortCompatibility：精确匹配、软兼容与跨模态拦截", () => {
  assert.equal(checkPortCompatibility("image", "image").level, "exact");
  assert.equal(checkPortCompatibility("video", "any").level, "exact");
  assert.equal(checkPortCompatibility("video", "bundle").level, "exact");
  assert.equal(checkPortCompatibility("audio", "text", "packet").level, "exact");

  assert.equal(checkPortCompatibility("document", "text").level, "compatible");
  assert.equal(checkPortCompatibility("text", "document").level, "compatible");
  assert.equal(checkPortCompatibility("video", "file").level, "compatible");
  assert.equal(checkPortCompatibility("file", "document").level, "compatible");
  assert.equal(checkPortCompatibility("json", "text").level, "compatible");
  assert.equal(checkPortCompatibility("bundle", "text").level, "compatible");

  assert.equal(checkPortCompatibility("text", "image").level, "incompatible");
  assert.equal(checkPortCompatibility("video", "image").level, "incompatible");
  assert.equal(checkPortCompatibility("image", "video").level, "incompatible");
  assert.equal(checkPortCompatibility("audio", "image").level, "incompatible");
  assert.equal(checkPortCompatibility("text", "video").level, "incompatible");
});

test("B2-4 planWireConnection（普通节点）：特化默认 in、同类合并 collection、跨模态演化、异构封包 packet", () => {
  const worker = makeNode("n_w", "worker");
  const defaultIn = [{ id: "in", label: "主输入", dataType: "any" as const, role: "required" as const, multiple: true }];

  // 1. 首条视频入边落到默认 in → 特化演化为 video + on_demand
  const p1 = planWireConnection({
    sourceUid: "src_vid_1",
    sourceLabel: "视频素材 1",
    sourceType: "video",
    targetNode: worker,
    targetConfig: {},
    targetExistingInputs: defaultIn,
    targetExistingIncomingEdges: [],
  });
  assert.equal(p1.ok, true);
  assert.equal(p1.action, "specialize_default");
  assert.equal(p1.targetPortId, "in");
  assert.equal(p1.targetPort?.dataType, "video");
  assert.equal(p1.targetPort?.delivery, "on_demand");
  assert.equal(p1.targetPort?.origin, "inferred");

  // 2. 第二条视频入边落到节点体 → 同类合并为 collection（multiple: true）
  const p2 = planWireConnection({
    sourceUid: "src_vid_2",
    sourceLabel: "视频素材 2",
    sourceType: "video",
    targetNode: worker,
    targetConfig: { ports: { inputs: p1.nextInputs } },
    targetExistingInputs: p1.nextInputs!,
    targetExistingIncomingEdges: [
      { id: "e1", from: "src_vid_1", to: "n_w", toPort: "in", kind: "required", enabled: true },
    ],
  });
  assert.equal(p2.ok, true);
  assert.equal(p2.action, "promote_collection");
  assert.equal(p2.targetPortId, "in");
  assert.equal(p2.targetPort?.bundleMode, "collection");
  assert.equal(p2.targetPort?.multiple, true);

  // 3. 第三条图片入边落到节点体 → 异模态新建具名 inferred 端口（inline）
  const p3 = planWireConnection({
    sourceUid: "src_img_1",
    sourceLabel: "参考封面图",
    sourceType: "image",
    targetNode: worker,
    targetConfig: { ports: { inputs: p2.nextInputs } },
    targetExistingInputs: p2.nextInputs!,
    targetExistingIncomingEdges: [
      { id: "e1", from: "src_vid_1", to: "n_w", toPort: "in", kind: "required", enabled: true },
      { id: "e2", from: "src_vid_2", to: "n_w", toPort: "in", kind: "required", enabled: true },
    ],
  });
  assert.equal(p3.ok, true);
  assert.equal(p3.action, "create_inferred");
  assert.equal(p3.targetPort?.dataType, "image");
  assert.equal(p3.targetPort?.delivery, "inline");
  assert.equal(p3.nextInputs?.length, 2);

  // 4. packAsPacket: true → 创建异构封包端口，再连入则 append_packet
  const p4 = planWireConnection({
    sourceUid: "src_audio",
    sourceLabel: "旁白音轨",
    sourceType: "audio",
    targetNode: worker,
    targetConfig: { ports: { inputs: p3.nextInputs } },
    targetExistingInputs: p3.nextInputs!,
    targetExistingIncomingEdges: [],
    packAsPacket: true,
  });
  assert.equal(p4.ok, true);
  assert.equal(p4.action, "create_packet");
  assert.equal(p4.targetPort?.dataType, "bundle");
  assert.equal(p4.targetPort?.bundleMode, "packet");
  assert.equal(p4.targetPort?.multiple, true);

  const p5 = planWireConnection({
    sourceUid: "src_doc",
    sourceLabel: "脚本文档",
    sourceType: "document",
    targetNode: worker,
    targetConfig: { ports: { inputs: p4.nextInputs } },
    targetExistingInputs: p4.nextInputs!,
    targetExistingIncomingEdges: [
      { id: "e4", from: "src_audio", to: "n_w", toPort: p4.targetPortId, kind: "required", enabled: true },
    ],
    packAsPacket: true,
  });
  assert.equal(p5.ok, true);
  assert.equal(p5.action, "append_packet");
  assert.equal(p5.targetPortId, p4.targetPortId);

  // 5. 显式连接不兼容端口 → 拒绝
  const bad = planWireConnection({
    sourceUid: "src_txt",
    sourceLabel: "文本",
    sourceType: "text",
    targetNode: worker,
    targetConfig: { ports: { inputs: p3.nextInputs } },
    targetExistingInputs: p3.nextInputs!,
    targetExistingIncomingEdges: [],
    explicitTargetPortId: p3.targetPortId,
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.compatibility?.level, "incompatible");
});

test("B2-5 planWireConnection & planDisconnectCleanup（室节点 vs 普通节点差异化规则）", () => {
  const chamber = makeNode("c_chip", "subgraph", {
    subgraph: { mode: "chamber", targetGraphId: "", inputMap: {}, outputMap: {} },
    ports: {
      inputs: [{ id: "pin_img", label: "主图引脚", dataType: "image", role: "required", origin: "declared", delivery: "bus_only" }],
      outputs: [{ id: "out", label: "输出", dataType: "text", role: "normal" }],
    },
  });

  // 1. 室节点空闲 declared 精确同型引脚 → 直接吸附
  const snap = planWireConnection({
    sourceUid: "s1",
    sourceLabel: "海报1",
    sourceType: "image",
    targetNode: chamber,
    targetConfig: chamber.overrides,
    targetExistingInputs: chamber.overrides.ports!.inputs!,
    targetExistingIncomingEdges: [],
    isChamber: true,
  });
  assert.equal(snap.ok, true);
  assert.equal(snap.action, "snap_existing");
  assert.equal(snap.targetPortId, "pin_img");

  // 2. 第二张图片接入室节点 → 绝不合并为 collection，而是新建独立 bus_only 引脚！
  const pin2 = planWireConnection({
    sourceUid: "s2",
    sourceLabel: "海报2",
    sourceType: "image",
    targetNode: chamber,
    targetConfig: chamber.overrides,
    targetExistingInputs: chamber.overrides.ports!.inputs!,
    targetExistingIncomingEdges: [
      { id: "e_in1", from: "s1", to: "c_chip", toPort: "pin_img", kind: "required", enabled: true },
    ],
    isChamber: true,
  });
  assert.equal(pin2.ok, true);
  assert.equal(pin2.action, "create_chamber_pin");
  assert.equal(pin2.targetPort?.delivery, "bus_only");
  assert.equal(pin2.targetPort?.origin, "inferred");
  assert.equal(pin2.nextInputs?.length, 2);

  // 3. 室节点断线回收：内部仍有引线（usage > 0）→ 严禁删除，晋升为 declared
  const protectedCleanup = planDisconnectCleanup({
    targetConfig: { ports: { inputs: pin2.nextInputs } },
    disconnectedPortId: pin2.targetPortId!,
    remainingEdgesOnPort: 0,
    isChamber: true,
    chamberInternalUsageCount: 1,
  });
  assert.equal(protectedCleanup.shouldRemovePort, false);
  assert.equal(protectedCleanup.promotedToDeclared, true);
  assert.equal(
    protectedCleanup.nextInputs?.find((p) => p.id === pin2.targetPortId)?.origin,
    "declared",
  );

  // 4. 室节点断线回收：内部无引线（usage === 0）→ 移除该 inferred 引脚
  const removedChamberPin = planDisconnectCleanup({
    targetConfig: { ports: { inputs: pin2.nextInputs } },
    disconnectedPortId: pin2.targetPortId!,
    remainingEdgesOnPort: 0,
    isChamber: true,
    chamberInternalUsageCount: 0,
  });
  assert.equal(removedChamberPin.shouldRemovePort, true);
  assert.equal(removedChamberPin.nextInputs?.length, 1);

  // 5. 普通节点断线回收：最后一个 inferred 口断开 → nextInputs: undefined 恢复默认 in
  const regularCleanup = planDisconnectCleanup({
    targetConfig: {
      ports: {
        inputs: [{ id: "in", label: "视频", dataType: "video", origin: "inferred", delivery: "on_demand" }],
      },
    },
    disconnectedPortId: "in",
    remainingEdgesOnPort: 0,
  });
  assert.equal(regularCleanup.shouldRemovePort, true);
  assert.equal(regularCleanup.nextInputs, undefined);
});

test("B2-6 wrapSelectionIntoChamber：圈选节点封装为室节点并完整重连边界边与归一化布局", () => {
  const topo = makeTopology(
    "g_root",
    {
      n_src: makeNode("n_src", "source", {
        label: "原始图片",
        ports: { inputs: [], outputs: [{ id: "required", label: "图像", dataType: "image", role: "normal" }] },
      }),
      n_a: makeNode("n_a", "worker", {
        label: "分析器",
        ports: {
          inputs: [{ id: "img_in", label: "输入图", dataType: "image", role: "required" }],
          outputs: [{ id: "required", label: "草稿", dataType: "text", role: "normal" }],
        },
      }),
      n_b: makeNode("n_b", "worker", { label: "润色器" }),
      n_sink: makeNode("n_sink", "sink", { label: "交付" }),
    },
    {
      e1: { id: "e1", from: "n_src", to: "n_a", fromPort: "required", toPort: "img_in", kind: "required", enabled: true },
      e2: { id: "e2", from: "n_a", to: "n_b", fromPort: "required", toPort: "in", kind: "required", enabled: true },
      e3: { id: "e3", from: "n_b", to: "n_sink", fromPort: "required", toPort: "in", kind: "required", enabled: true },
    },
  );
  const layout: Layout = {
    schemaVersion: 1,
    graphId: "g_root",
    nodes: {
      n_src: { x: 40, y: 120, w: 220, h: 140 },
      n_a: { x: 340, y: 100, w: 260, h: 150 },
      n_b: { x: 660, y: 100, w: 260, h: 150 },
      n_sink: { x: 980, y: 120, w: 220, h: 120 },
    },
  };

  const wrapped = wrapSelectionIntoChamber({
    topology: topo,
    layout,
    selectedUids: ["n_a", "n_b"],
    chamberUid: "c_pipeline",
    chamberLabel: "视觉精修室",
  });

  // 原输入不被原地修改
  assert.ok(topo.nodes.n_a && topo.nodes.n_b);
  assert.equal(wrapped.topology.nodes.n_a, undefined);
  assert.equal(wrapped.topology.nodes.n_b, undefined);

  const chamber = wrapped.topology.nodes.c_pipeline!;
  assert.equal(isChamberNode(chamber), true);
  assert.equal(wrapped.createdInputPins.length, 1);
  assert.equal(wrapped.createdInputPins[0]?.dataType, "image");
  assert.equal(wrapped.createdOutputPins.length, 1);

  // 边界边重连到室节点外壳
  assert.equal(wrapped.topology.edges.e1?.to, "c_pipeline");
  assert.equal(wrapped.topology.edges.e1?.toPort, wrapped.createdInputPins[0]?.id);
  assert.equal(wrapped.topology.edges.e3?.from, "c_pipeline");
  assert.equal(wrapped.topology.edges.e3?.fromPort, wrapped.createdOutputPins[0]?.id);
  assert.equal(wrapped.topology.edges.e2, undefined);

  // 室内部包含左右总排 + n_a / n_b + e2 + 2 条总线边
  const inner = chamber.overrides.subgraph!.inlineGraph!;
  assert.ok(inner.nodes[CHAMBER_INPUT_BUS_UID]);
  assert.ok(inner.nodes[CHAMBER_OUTPUT_BUS_UID]);
  assert.ok(inner.nodes.n_a && inner.nodes.n_b);
  assert.ok(inner.edges.e2);
  assert.equal(Object.keys(inner.edges).length, 3);
  assert.ok(wrapped.layout?.nodes.c_pipeline);
  assert.equal(wrapped.layout?.nodes.n_a, undefined);
});

test("B2-7 5 层深度嵌套 getChamberAtPath 与 updateChamberAtPath（零深度上限、不可变同步）", () => {
  // 从第 5 层逐层包到第 1 层
  const makeChamberAt = (uid: string, innerChild?: NodeInstance): NodeInstance => {
    const bundle = createEmptyChamber({
      id: `${uid}_inline`,
      name: `室 ${uid}`,
      inputs: [{ id: "in", label: "输入", dataType: "text", role: "required", delivery: "bus_only" }],
      outputs: [{ id: "out", label: "输出", dataType: "text", role: "normal" }],
    });
    if (innerChild) {
      bundle.inlineGraph.nodes[innerChild.uid] = innerChild;
    } else {
      bundle.inlineGraph.nodes.leaf_worker = makeNode("leaf_worker", "worker", { label: "最深执行节点" });
    }
    return syncChamberPorts(
      makeNode(uid, "subgraph", {
        label: `室 ${uid}`,
        ports: bundle.ports,
        subgraph: {
          mode: "chamber",
          targetGraphId: "",
          inputMap: {},
          outputMap: {},
          inlineGraph: bundle.inlineGraph,
          inlineLayout: bundle.inlineLayout,
        },
      }),
      "outer_to_inner",
    );
  };

  const c5 = makeChamberAt("c5");
  const c4 = makeChamberAt("c4", c5);
  const c3 = makeChamberAt("c3", c4);
  const c2 = makeChamberAt("c2", c3);
  const c1 = makeChamberAt("c1", c2);
  const root = makeTopology("root_5deep", { c1 });

  const path = ["c1", "c2", "c3", "c4", "c5"];
  const hit = getChamberAtPath(root, path);
  assert.ok(hit, "应能无上限穿透 5 层嵌套室节点");
  assert.equal(hit.node.uid, "c5");
  assert.ok(hit.graph.nodes.leaf_worker);

  // 在第 5 层左总排新增一个视频引脚，验证不可变更新与自动 inner_to_outer 同步
  const updatedRoot = updateChamberAtPath(root, path, ({ graph, layout }) => {
    const inBus = graph.nodes[CHAMBER_INPUT_BUS_UID]!;
    inBus.overrides.ports = {
      inputs: [],
      outputs: [
        ...(inBus.overrides.ports?.outputs ?? []),
        { id: "vid_pin", label: "深层视频", dataType: "video", role: "normal", delivery: "bus_only" },
      ],
    };
    return { graph, layout };
  });

  // 原 root 不可变未被污染
  assert.equal(getChamberAtPath(root, path)?.node.overrides.ports?.inputs?.length, 1);
  // 新树第 5 层外壳自动同步出 vid_pin
  const updatedC5 = getChamberAtPath(updatedRoot, path);
  assert.equal(updatedC5?.node.overrides.ports?.inputs?.length, 2);
  assert.equal(updatedC5?.node.overrides.ports?.inputs?.[1]?.id, "vid_pin");
  assert.equal(updatedC5?.node.overrides.ports?.inputs?.[1]?.dataType, "video");
});

test("B2-8 buildFlowGraph 与 handlesForNode 对室节点、总排节点及未引线统计的渲染支持", () => {
  const bundle = createEmptyChamber({
    id: "chip_inline",
    name: "视频室",
    inputs: [
      { id: "in_wired", label: "主文案", dataType: "text", role: "required", delivery: "bus_only" },
      { id: "in_idle", label: "备用视频", dataType: "video", role: "optional", delivery: "bus_only" },
    ],
    outputs: [
      { id: "out_main", label: "成片", dataType: "video", role: "normal" },
    ],
  });
  bundle.inlineGraph.nodes.n_w1 = makeNode("n_w1", "worker", {
    label: "分镜师",
    ports: {
      inputs: [{ id: "in_txt", label: "脚本文本", dataType: "text", origin: "inferred", delivery: "on_demand", bundleMode: "collection", multiple: true }],
      outputs: [{ id: "required", label: "分镜", dataType: "video", role: "normal" }],
    },
  });
  bundle.inlineGraph.nodes.n_archived = {
    ...makeNode("n_archived", "worker", { label: "归档节点" }),
    lifecycle: "archived",
  };
  bundle.inlineGraph.edges.e_in = {
    id: "e_in",
    from: CHAMBER_INPUT_BUS_UID,
    to: "n_w1",
    fromPort: "in_wired",
    toPort: "in_txt",
    kind: "required",
    enabled: true,
  };
  bundle.inlineGraph.edges.e_out = {
    id: "e_out",
    from: "n_w1",
    to: CHAMBER_OUTPUT_BUS_UID,
    fromPort: "required",
    toPort: "out_main",
    kind: "required",
    enabled: true,
  };

  // 1. 外层图：室节点识别与活跃非总排内部节点计数（排除 bus 与 archived）
  const chipNode = makeNode("c_video", "subgraph", {
    label: "视频生成芯片",
    ports: bundle.ports,
    subgraph: {
      mode: "chamber",
      targetGraphId: "",
      inputMap: {},
      outputMap: {},
      inlineGraph: bundle.inlineGraph,
      inlineLayout: bundle.inlineLayout,
    },
  });
  const outerBuilt = buildFlowGraph({ topology: makeTopology("outer", { c_video: chipNode }) });
  const outerChip = outerBuilt.nodes.find((n) => n.id === "c_video");
  assert.equal(outerChip?.data.isChamber, true);
  assert.equal(outerChip?.data.chamberInnerCount, 1);

  const chipQuickbar = quickbarActionsForNode({ primitive: "subgraph", shape: "card", isChamber: true });
  assert.equal(chipQuickbar[0]?.id, "enter");

  // 2. 内层图：输入/输出总排识别、未引线计数与手柄元数据透传
  const usage = getChamberBusPinUsage(bundle.inlineGraph);
  assert.deepEqual(usage.inputPinUsage, { in_wired: 1, in_idle: 0 });
  assert.deepEqual(usage.outputPinUsage, { out_main: 1 });
  assert.equal(isChamberBusUid(CHAMBER_INPUT_BUS_UID), true);
  assert.equal(isChamberBusUid("n_w1"), false);

  const innerBuilt = buildFlowGraph({ topology: bundle.inlineGraph, layout: bundle.inlineLayout.nodes });
  const inBusFlow = innerBuilt.nodes.find((n) => n.id === CHAMBER_INPUT_BUS_UID);
  const outBusFlow = innerBuilt.nodes.find((n) => n.id === CHAMBER_OUTPUT_BUS_UID);
  const workerFlow = innerBuilt.nodes.find((n) => n.id === "n_w1");

  assert.equal(inBusFlow?.data.isChamberBus, "in");
  assert.equal(outBusFlow?.data.isChamberBus, "out");
  assert.deepEqual(inBusFlow?.data.busPinUsage, { in_wired: 1, in_idle: 0 });

  const inBusHandles = handlesForNode(bundle.inlineGraph.nodes[CHAMBER_INPUT_BUS_UID]!, "source", inBusFlow?.data.ports, {
    isChamberBus: "in",
    busPinUsage: inBusFlow?.data.busPinUsage,
  });
  assert.equal(inBusHandles.sources.find((h) => h.id === "in_wired")?.busUsageCount, 1);
  assert.equal(inBusHandles.sources.find((h) => h.id === "in_idle")?.busUsageCount, 0);

  const workerHandles = handlesForNode(bundle.inlineGraph.nodes.n_w1!, "worker", workerFlow?.data.ports);
  assert.equal(workerHandles.targets[0]?.origin, "inferred");
  assert.equal(workerHandles.targets[0]?.delivery, "on_demand");
  assert.equal(workerHandles.targets[0]?.bundleMode, "collection");
});

test("B2-9 静态接线守卫：CalciteFlowNode / NodeDesignPanel / Inspector 零原生 <select> 且完整接线", () => {
  const nodeSrc = readNodeUnitSources();
  assert.match(nodeSrc, /<UiIcon name="cpu" size=\{9\} \/>/);
  assert.match(nodeSrc, /子流程 · /);
  assert.match(nodeSrc, /进入内部/);
  assert.match(nodeSrc, /子流程入口/);
  assert.match(nodeSrc, /子流程出口/);
  assert.match(nodeSrc, /未连线/);
  assert.match(nodeSrc, /按需/);
  assert.match(nodeSrc, /合并/);
  assert.match(nodeSrc, /打包/);

  const designSrc = readNodeUnitSources();
  assert.match(designSrc, /value:\s*"bundle",\s*label:\s*"组合包"/);
  assert.match(designSrc, /node-design-port-delivery-/);
  assert.match(designSrc, /node-design-port-bundle-/);
  assert.doesNotMatch(designSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1"), /<select\b/);

  const inspSrc = readInspectorUnitSources();
  assert.match(inspSrc, /输入接收方式/);
  assert.match(inspSrc, /inspector-input-delivery-section/);
  assert.match(inspSrc, /inspector-port-delivery-/);
  assert.match(inspSrc, /inspector-port-bundle-/);
  assert.doesNotMatch(inspSrc, /<select\b/);

  const wiringSrc = readCanvasUnitSources();
  assert.doesNotMatch(wiringSrc, /from\s+["']node:/, "port-wiring 单元必须 100% 浏览器安全，严禁 Node 内置模块");
  assert.doesNotMatch(wiringSrc, /from\s+["']@calcite\//, "port-wiring 单元严禁反向导入后端包");
});

test("B2-10 回归：输入/输出总排随引脚数量自动撑高并支持收缩，且具备行内删除与右键菜单适配", () => {
  const fourPins = [
    { id: "in", label: "主输入", dataType: "any" as const, role: "required" as const },
    { id: "in_2", label: "输入 2", dataType: "image" as const, role: "required" as const },
    { id: "in_3", label: "输入 3", dataType: "text" as const, role: "optional" as const },
    { id: "in_4", label: "输入 4", dataType: "file" as const, role: "context" as const },
  ];
  const bundle = createEmptyChamber({ id: "c_bus_fit", name: "总排自适应", inputs: fourPins });
  const built4 = buildFlowGraph({ topology: bundle.inlineGraph, layout: bundle.inlineLayout.nodes });
  const inBus4 = built4.nodes.find((n) => n.id === CHAMBER_INPUT_BUS_UID)!;
  assert.ok(inBus4.height >= 194, `4 引脚输入总排高度应至少 194px（实得 ${inBus4.height}），绝不溢出滚动`);
  assert.ok(inBus4.width >= 236, `总排宽度应至少 236px（实得 ${inBus4.width}）`);

  // 移除 3 个引脚后总排高度应自动回缩
  const chip = makeNode("c_bus_fit", "subgraph", {
    label: "总排自适应",
    ports: bundle.ports,
    subgraph: {
      mode: "chamber",
      targetGraphId: "",
      inputMap: {},
      outputMap: {},
      inlineGraph: {
        ...bundle.inlineGraph,
        nodes: {
          ...bundle.inlineGraph.nodes,
          [CHAMBER_INPUT_BUS_UID]: {
            ...bundle.inlineGraph.nodes[CHAMBER_INPUT_BUS_UID]!,
            overrides: {
              ...bundle.inlineGraph.nodes[CHAMBER_INPUT_BUS_UID]!.overrides,
              ports: { inputs: [], outputs: [fourPins[0]!] },
            },
          },
        },
      },
      inlineLayout: bundle.inlineLayout,
    },
  });
  const synced = syncChamberPorts(chip, "inner_to_outer");
  assert.equal(synced.overrides.ports?.inputs?.length, 1);
  assert.equal(synced.overrides.subgraph?.inlineLayout?.nodes[CHAMBER_INPUT_BUS_UID]?.h, 104);

  const nodeCardSrc = `${read("components/CalciteFlowNode.tsx")}\n${readWorkbenchDirSources("units/node", [".ts", ".tsx"])}`;
  assert.match(nodeCardSrc, /chamber-bus-remove-pin-/);
  assert.match(nodeCardSrc, /chamber-bus-add-pin-/);
  assert.doesNotMatch(nodeCardSrc, /overflowY:\s*"auto"/, "总排卡片不应出现内部垂直滚动条溢出");

  const menuSrc = read("components/CanvasContextMenu.tsx");
  assert.match(menuSrc, /ctx-bus-add-pin/);
  assert.match(menuSrc, /ctx-bus-prune-pins/);
});

test("B2-11 回归：Inspector 仅失焦/离散提交保存、隔离中文 IME 拼写、禁用按键定时回写与 Space 抢占", () => {
  const inspSrc = readInspectorUnitSources();
  assert.match(inspSrc, /onCompositionStartCapture/);
  assert.match(inspSrc, /onCompositionEndCapture/);
  assert.match(inspSrc, /onFocusCapture/);
  assert.match(inspSrc, /onBlurCapture/);
  assert.match(inspSrc, /saveInFlightRef/);
  assert.match(inspSrc, /rawListFields/);
  assert.doesNotMatch(inspSrc, /saveTimerRef/, "Inspector 文本框不得再使用按键防抖定时器打断输入");

  const canvasSrc = readCanvasUnitSources();
  assert.match(canvasSrc, /panActivationKeyCode=\{null\}/, "必须关闭 ReactFlow 默认 Space 拦截，避免抢占侧边栏空格输入");
});

test("B2-12 回归：室节点内部可正常打开右侧 Inspector 并经 updateChamberAtPath 保存修改", () => {
  const appSrc = readWorkbenchShellSources();
  assert.match(appSrc, /const \[chamberPath, setChamberPath\] = useState<string\[\]>\(\[\]\)/);
  assert.match(appSrc, /getChamberAtPath\(server\.topology, chamberPath(?:,\s*server\.prefabs)?\)/);
  assert.match(appSrc, /activeTopology\.nodes\[inspectorNodeUid\]/);

  const canvasSrc = readCanvasUnitSources();
  assert.doesNotMatch(canvasSrc, /if \(!inChamber\)\s*\{\s*propsRef\.current\.onOpenInspector/, "双击室节点内部节点不得再跳过 Inspector");

  const inspSrc = readInspectorUnitSources();
  assert.match(inspSrc, /updateChamberAtPath/);
});

test("B2-13 回归：Workbench 全部常规 graph.apply 均走 commitMode: \"draft\"，且同哈希 SSE 回声去重防闪现", () => {
  const units: Array<[string, string]> = [
    ["canvas", readCanvasUnitSources()],
    ["inspector", readInspectorUnitSources()],
    ["editors", readEditorsAndTerminalUnitSources()],
    ["shell", readWorkbenchShellSources()],
    ["assistant", readAssistantUnitSources()],
  ];
  for (const [label, src] of units) {
    const matches = [...src.matchAll(/rpc(?:<[^>]*>)?\(\s*"graph\.apply"\s*,\s*\{([\s\S]{0,420}?)\}\s*\)/g)];
    assert.ok(matches.length > 0, `${label} 单元应包含 graph.apply 调用`);
    for (const m of matches) {
      assert.match(m[1]!, /commitMode:\s*"draft"/, `${label} 单元存在漏传 commitMode: "draft" 的 graph.apply 调用`);
    }
  }
  const appSrc = readWorkbenchShellSources();
  assert.match(appSrc, /lastAppliedGraphHashRef/);
  assert.match(appSrc, /handleTopologyApplied/);
});

test("B2-14 回归：室节点内连续添加 3 个节点后全部持久保留，FlowCanvas 串行队列且无旧闭包", () => {
  const bundle = createEmptyChamber({ id: "c_seq", name: "连续添加测试" });
  let root = makeTopology("root_seq", {
    c_seq: makeNode("c_seq", "subgraph", {
      label: "连续添加测试",
      ports: bundle.ports,
      subgraph: {
        mode: "chamber",
        targetGraphId: "",
        inputMap: {},
        outputMap: {},
        inlineGraph: bundle.inlineGraph,
        inlineLayout: bundle.inlineLayout,
      },
    }),
  });

  for (const uid of ["n_a", "n_b", "n_c"]) {
    root = updateChamberAtPath(root, ["c_seq"], (ctx) => ({
      graph: {
        ...ctx.graph,
        nodes: { ...ctx.graph.nodes, [uid]: makeNode(uid, "worker", { label: uid }) },
      },
      layout: {
        schemaVersion: 1,
        graphId: ctx.graph.id,
        nodes: { ...(ctx.layout?.nodes ?? {}), [uid]: { x: 260, y: 120, w: 268, h: 152 } },
      },
    }));
  }

  const target = getChamberAtPath(root, ["c_seq"]);
  assert.ok(target?.graph.nodes.n_a, "第 1 个节点 n_a 必须保留");
  assert.ok(target?.graph.nodes.n_b, "第 2 个节点 n_b 必须保留");
  assert.ok(target?.graph.nodes.n_c, "第 3 个节点 n_c 必须保留");

  const canvasSrc = readCanvasUnitSources();
  assert.match(canvasSrc, /chamberMutationQueueRef/);
  assert.match(canvasSrc, /\[mode, inChamber, mutateActiveChamber, applyOps, layoutStore, interactionStore\]/);
});

test("B2-15 UX-2C 回归：子流程下钻面包屑仅在室内展示、支持项目/产线/子流程树路径与防碰撞省略约束", () => {
  const mainContent = read("shell/WorkbenchMainContent.tsx");
  assert.match(mainContent, /projectName=\{activeProjectName\}/);

  const canvasTypes = read("units/canvas/view/canvas-types.ts");
  assert.match(canvasTypes, /projectName\?:\s*string;/);

  const headerSrc = read("units/canvas/view/CanvasChamberHeader.tsx");
  assert.match(headerSrc, /\{inChamber && \(/);
  assert.match(headerSrc, /"返回产线"/);
  assert.match(headerSrc, /"Back to Pipeline"/);
  assert.doesNotMatch(headerSrc, /"返回主画布"/);
  assert.match(headerSrc, /data-testid="chamber-breadcrumb-project"/);
  assert.match(headerSrc, /maxWidth:\s*"calc\(100% - 24px\)"/);
  assert.match(headerSrc, /maxWidth:\s*96/);
  assert.match(headerSrc, /maxWidth:\s*128/);
  assert.match(headerSrc, /<strong[\s\S]*?<UiIcon name="cpu" size=\{11\}/);
  assert.doesNotMatch(headerSrc, /<UiIcon name="cpu" size=\{11\} \/> \{pickLocale\(locale, "子流程", "Chamber"\)\}/);

  const stateSrc = read("units/canvas/view/useCanvasChamberState.ts");
  assert.match(stateSrc, /pickLocale\(locale,\s*"产线",\s*"Pipeline"\)/);
  assert.doesNotMatch(stateSrc, /"主图"/);
});
