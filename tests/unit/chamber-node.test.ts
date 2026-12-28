/** Stage 3 室节点（Chamber / 芯片内联子图引擎 + builtin:chamber）单元测试。 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EdgeDefV2,
  GraphLayoutDef,
  GraphTopologyDef,
  NodeInstanceDef,
  PortDef,
} from "@calcite/contract";
import { compileGraphV2 } from "@calcite/graph";
import { BUILTIN_PREFABS, PrefabRegistry } from "@calcite/prefab";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  CHAMBER_VIRTUAL_IN_PREFIX,
  CHAMBER_VIRTUAL_OUT_PREFIX,
  compileChamberForExecution,
  createEmptyChamber,
  getChamberAtPath,
  getChamberBusPinUsage,
  isChamberBusUid,
  isChamberNode,
  syncChamberPorts,
  updateChamberAtPath,
  wrapSelectionIntoChamber,
} from "../../packages/graph/src/chamber.ts";

const sharedWorkspace = mkdtempSync(join(tmpdir(), "calcite-chamber-test-"));
const prefabs = new PrefabRegistry({ workspaceDir: sharedWorkspace });
prefabs.loadAll();
after(() => rmSync(sharedWorkspace, { recursive: true, force: true }));

function makeTopology(
  id: string,
  nodes: Record<string, NodeInstanceDef>,
  edges: Record<string, EdgeDefV2> = {},
): GraphTopologyDef {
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

function makeChamberNode(
  uid: string,
  opts?: { label?: string; inputs?: PortDef[]; outputs?: PortDef[] },
): NodeInstanceDef {
  const empty = createEmptyChamber({
    id: `${uid}_inline`,
    name: opts?.label ?? uid,
    inputs: opts?.inputs,
    outputs: opts?.outputs,
  });
  return {
    uid,
    prefabId: "builtin:chamber",
    primitive: "subgraph",
    overrides: {
      label: opts?.label ?? uid,
      ports: empty.ports,
      subgraph: {
        mode: "chamber",
        targetGraphId: "",
        inputMap: {},
        outputMap: {},
        inlineGraph: empty.inlineGraph,
        inlineLayout: empty.inlineLayout,
      },
    },
    lifecycle: "active",
    execMode: "active",
  };
}

// ═══════════════════════════════════════════════════════════
// 1. builtin:chamber 预制件与基础判定
// ═══════════════════════════════════════════════════════════

test("builtin:chamber 预制件已注册冻结且可被 PrefabRegistry 正确解析", () => {
  const def = BUILTIN_PREFABS.find((p) => p.id === "builtin:chamber");
  assert.ok(def, "BUILTIN_PREFABS 必须包含 builtin:chamber");
  assert.equal(def.name, "室节点（芯片封装）");
  assert.equal(def.primitive, "subgraph");
  assert.equal(def.defaults.label, "室节点");
  assert.equal(def.defaults.subgraph?.mode, "chamber");
  assert.ok(Object.isFrozen(def));
  assert.ok(Object.isFrozen(def.defaults));

  const resolved = prefabs.resolveInstance({
    uid: "chip_1",
    prefabId: "builtin:chamber",
    primitive: "subgraph",
    overrides: {},
    lifecycle: "active",
    execMode: "active",
  });
  assert.equal(resolved.label, "室节点");
  assert.equal(resolved.subgraph?.mode, "chamber");
  assert.equal(isChamberNode({ primitive: "subgraph", config: resolved }), true);
});

test("isChamberNode 与 isChamberBusUid 准确区分室节点、外部子图与普通原语", () => {
  assert.equal(isChamberBusUid(CHAMBER_INPUT_BUS_UID), true);
  assert.equal(isChamberBusUid(CHAMBER_OUTPUT_BUS_UID), true);
  assert.equal(isChamberBusUid("worker_1"), false);

  assert.equal(
    isChamberNode({
      primitive: "subgraph",
      overrides: { subgraph: { mode: "chamber", targetGraphId: "", inputMap: {}, outputMap: {} } },
    }),
    true,
  );
  assert.equal(
    isChamberNode({
      primitive: "subgraph",
      overrides: { subgraph: { mode: "external", targetGraphId: "g2", inputMap: {}, outputMap: {} } },
    }),
    false,
  );
  assert.equal(
    isChamberNode({
      primitive: "worker",
      overrides: { subgraph: { mode: "chamber", targetGraphId: "", inputMap: {}, outputMap: {} } },
    }),
    false,
  );
  assert.equal(isChamberNode(null), false);
});

// ═══════════════════════════════════════════════════════════
// 2. createEmptyChamber & syncChamberPorts
// ═══════════════════════════════════════════════════════════

test("createEmptyChamber 创建左右总排与默认坐标，syncChamberPorts 支持双向与合并同步", () => {
  const bundle = createEmptyChamber({
    id: "chip_alpha_inline",
    name: "Alpha 室",
    inputs: [
      { id: "spec", label: "需求规格", dataType: "text" },
      { id: "ref_img", label: "参考图", dataType: "image" },
    ],
    outputs: [{ id: "code", label: "生成代码", dataType: "text" }],
  });

  const inBus = bundle.inlineGraph.nodes[CHAMBER_INPUT_BUS_UID];
  const outBus = bundle.inlineGraph.nodes[CHAMBER_OUTPUT_BUS_UID];
  assert.ok(inBus && inBus.primitive === "source");
  assert.ok(outBus && outBus.primitive === "sink");
  assert.equal(bundle.inlineLayout.nodes[CHAMBER_INPUT_BUS_UID]?.x, 80);
  assert.equal(bundle.inlineLayout.nodes[CHAMBER_INPUT_BUS_UID]?.y, 180);
  assert.equal(bundle.inlineLayout.nodes[CHAMBER_OUTPUT_BUS_UID]?.x, 760);
  assert.equal(bundle.inlineLayout.nodes[CHAMBER_OUTPUT_BUS_UID]?.y, 180);

  assert.deepEqual(
    inBus.overrides.ports?.outputs?.map((p) => p.id),
    ["spec", "ref_img"],
  );
  assert.deepEqual(
    outBus.overrides.ports?.inputs?.map((p) => p.id),
    ["code"],
  );

  // outer_to_inner：修改外壳引脚后，同步写入内部总排（且不修改原对象）
  const chamber = makeChamberNode("chip_a", {
    inputs: [{ id: "spec", label: "规格", dataType: "text" }],
    outputs: [{ id: "out", label: "结果", dataType: "text" }],
  });
  const editedOuter: NodeInstanceDef = structuredClone(chamber);
  editedOuter.overrides.ports = {
    inputs: [
      { id: "spec", label: "规格", dataType: "text" },
      { id: "extra", label: "补充材料", dataType: "document" },
    ],
    outputs: [
      { id: "out", label: "结果", dataType: "text" },
      { id: "metrics", label: "指标", dataType: "json" },
    ],
  };

  const syncedOuterToInner = syncChamberPorts(editedOuter, { direction: "outer_to_inner" });
  assert.deepEqual(
    syncedOuterToInner.overrides.subgraph?.inlineGraph?.nodes[CHAMBER_INPUT_BUS_UID]?.overrides
      .ports?.outputs?.map((p) => p.id),
    ["spec", "extra"],
  );
  assert.deepEqual(
    syncedOuterToInner.overrides.subgraph?.inlineGraph?.nodes[CHAMBER_OUTPUT_BUS_UID]?.overrides
      .ports?.inputs?.map((p) => p.id),
    ["out", "metrics"],
  );
  // 原对象内部总线未被原地篡改
  assert.deepEqual(
    editedOuter.overrides.subgraph?.inlineGraph?.nodes[CHAMBER_INPUT_BUS_UID]?.overrides.ports
      ?.outputs?.map((p) => p.id),
    ["spec"],
  );

  // inner_to_outer：修改内部总排引脚（增删改），同步回外壳引脚
  const editedInner = structuredClone(syncedOuterToInner);
  editedInner.overrides.subgraph!.inlineGraph!.nodes[CHAMBER_INPUT_BUS_UID]!.overrides.ports = {
    inputs: [],
    outputs: [{ id: "only_inner", label: "仅内排输入", dataType: "json" }],
  };
  editedInner.overrides.subgraph!.inlineGraph!.nodes[CHAMBER_OUTPUT_BUS_UID]!.overrides.ports = {
    inputs: [{ id: "final_artifact", label: "最终产物", dataType: "file" }],
    outputs: [],
  };

  const syncedInnerToOuter = syncChamberPorts(editedInner, { direction: "inner_to_outer" });
  assert.deepEqual(
    syncedInnerToOuter.overrides.ports?.inputs?.map((p) => ({ id: p.id, dataType: p.dataType })),
    [{ id: "only_inner", dataType: "json" }],
  );
  assert.deepEqual(
    syncedInnerToOuter.overrides.ports?.outputs?.map((p) => ({ id: p.id, dataType: p.dataType })),
    [{ id: "final_artifact", dataType: "file" }],
  );

  // merge：保留外壳引脚并补入内部新增引脚
  const forMerge = structuredClone(syncedOuterToInner);
  forMerge.overrides.subgraph!.inlineGraph!.nodes[CHAMBER_INPUT_BUS_UID]!.overrides.ports!.outputs!.push({
    id: "inner_added",
    label: "内部新增",
    dataType: "text",
  });
  const merged = syncChamberPorts(forMerge, { direction: "merge" });
  assert.deepEqual(
    merged.overrides.ports?.inputs?.map((p) => p.id),
    ["spec", "extra", "inner_added"],
  );
});

// ═══════════════════════════════════════════════════════════
// 3. getChamberBusPinUsage（已引线 vs 未引线）
// ═══════════════════════════════════════════════════════════

test("getChamberBusPinUsage 精确区分已引线引脚与未引线引脚，并忽略禁用边与归档节点", () => {
  const bundle = createEmptyChamber({
    inputs: [
      { id: "prompt", label: "提示词", dataType: "text" },
      { id: "unused_in", label: "未引线参考", dataType: "image" },
      { id: "disabled_in", label: "禁用边输入", dataType: "text" },
    ],
    outputs: [
      { id: "result", label: "结果", dataType: "text" },
      { id: "unused_out", label: "未连接输出", dataType: "json" },
    ],
  });

  bundle.inlineGraph.nodes.w1 = {
    uid: "w1",
    prefabId: "builtin:engineer",
    primitive: "worker",
    overrides: { label: "工程师 1" },
    lifecycle: "active",
    execMode: "active",
  };
  bundle.inlineGraph.nodes.w2 = {
    uid: "w2",
    prefabId: "builtin:reader",
    primitive: "worker",
    overrides: { label: "检索器 2" },
    lifecycle: "active",
    execMode: "active",
  };
  bundle.inlineGraph.nodes.archived_w = {
    uid: "archived_w",
    prefabId: "builtin:reader",
    primitive: "worker",
    overrides: { label: "已归档" },
    lifecycle: "archived",
    execMode: "active",
  };

  bundle.inlineGraph.edges = {
    e1: {
      id: "e1",
      from: CHAMBER_INPUT_BUS_UID,
      fromPort: "prompt",
      to: "w1",
      kind: "required",
      enabled: true,
    },
    e2: {
      id: "e2",
      from: CHAMBER_INPUT_BUS_UID,
      fromPort: "prompt",
      to: "w2",
      kind: "optional",
      enabled: true,
    },
    e3: {
      id: "e3",
      from: CHAMBER_INPUT_BUS_UID,
      fromPort: "disabled_in",
      to: "w1",
      kind: "required",
      enabled: false,
    },
    e4: {
      id: "e4",
      from: CHAMBER_INPUT_BUS_UID,
      fromPort: "unused_in",
      to: "archived_w",
      kind: "required",
      enabled: true,
    },
    e5: {
      id: "e5",
      from: "w1",
      to: CHAMBER_OUTPUT_BUS_UID,
      toPort: "result",
      kind: "required",
      enabled: true,
    },
  };

  const usage = getChamberBusPinUsage(bundle.inlineGraph);
  assert.deepEqual(usage.inputPinUsage, {
    prompt: 2,
    unused_in: 0,
    disabled_in: 0,
  });
  assert.deepEqual(usage.outputPinUsage, {
    result: 1,
    unused_out: 0,
  });
});

// ═══════════════════════════════════════════════════════════
// 4. 任意深度嵌套（6 层室中室，零机械深度上限）
// ═══════════════════════════════════════════════════════════

test("getChamberAtPath / updateChamberAtPath 支持 6 层深度嵌套且自动向上同步引脚", () => {
  // 从最深层 chip_6 逐级包裹到 chip_1（共 6 层）
  const levels = ["chip_1", "chip_2", "chip_3", "chip_4", "chip_5", "chip_6"];
  let innermost = makeChamberNode("chip_6", {
    label: "第 6 层芯片",
    inputs: [{ id: "leaf_in", label: "叶输入", dataType: "text" }],
    outputs: [{ id: "leaf_out", label: "叶输出", dataType: "text" }],
  });

  for (let i = levels.length - 2; i >= 0; i -= 1) {
    const uid = levels[i]!;
    const childUid = levels[i + 1]!;
    const parent = makeChamberNode(uid, {
      label: `第 ${i + 1} 层芯片`,
      inputs: [{ id: `in_l${i + 1}`, label: `输入 L${i + 1}`, dataType: "text" }],
      outputs: [{ id: `out_l${i + 1}`, label: `输出 L${i + 1}`, dataType: "text" }],
    });
    parent.overrides.subgraph!.inlineGraph!.nodes[childUid] = innermost;
    innermost = parent;
  }

  const root = makeTopology("root_6_levels", {
    chip_1: innermost,
  });

  // 验证 6 层深路径可精准读取
  const found6 = getChamberAtPath(root, levels);
  assert.ok(found6, "6 层嵌套室节点必须可定位，绝无机械深度上限");
  assert.equal(found6.node.uid, "chip_6");
  assert.equal(found6.graph.id, "chip_6_inline");
  assert.equal(getChamberAtPath(root, []), undefined);
  assert.equal(getChamberAtPath(root, ["chip_1", "missing"]), undefined);

  // 不可变更新第 6 层：新增内部节点 + 新增输入/输出总排引脚 + 更新布局
  const updatedRoot = updateChamberAtPath(root, levels, ({ graph, layout }) => {
    const nextGraph = structuredClone(graph);
    nextGraph.nodes.deep_worker = {
      uid: "deep_worker",
      prefabId: "builtin:engineer",
      primitive: "worker",
      overrides: { label: "深层工程师" },
      lifecycle: "active",
      execMode: "active",
    };
    nextGraph.nodes[CHAMBER_INPUT_BUS_UID]!.overrides.ports!.outputs!.push({
      id: "deep_extra_in",
      label: "深层新增输入",
      dataType: "json",
    });
    nextGraph.nodes[CHAMBER_OUTPUT_BUS_UID]!.overrides.ports!.inputs!.push({
      id: "deep_extra_out",
      label: "深层新增输出",
      dataType: "file",
    });
    const nextLayout: GraphLayoutDef = layout
      ? structuredClone(layout)
      : { schemaVersion: 1, graphId: nextGraph.id, nodes: {} };
    nextLayout.nodes.deep_worker = { x: 420, y: 180, w: 240, h: 120 };
    return { graph: nextGraph, layout: nextLayout };
  });

  // 原 root 必须保持完全不可变
  assert.equal(getChamberAtPath(root, levels)?.graph.nodes.deep_worker, undefined);
  assert.deepEqual(
    getChamberAtPath(root, levels)?.node.overrides.ports?.inputs?.map((p) => p.id),
    ["leaf_in"],
  );

  // 更新后的第 6 层：内部节点、布局、以及外壳引脚同步全部生效
  const updated6 = getChamberAtPath(updatedRoot, levels);
  assert.ok(updated6);
  assert.equal(updated6.graph.nodes.deep_worker?.overrides.label, "深层工程师");
  assert.equal(updated6.layout?.nodes.deep_worker?.x, 420);
  assert.deepEqual(
    updated6.node.overrides.ports?.inputs?.map((p) => p.id),
    ["leaf_in", "deep_extra_in"],
  );
  assert.deepEqual(
    updated6.node.overrides.ports?.outputs?.map((p) => p.id),
    ["leaf_out", "deep_extra_out"],
  );
  // 校验所有祖先节点仍然完整且端口一致
  const level3 = getChamberAtPath(updatedRoot, levels.slice(0, 3));
  assert.ok(level3);
  assert.deepEqual(
    level3.node.overrides.ports?.inputs?.map((p) => p.id),
    ["in_l3"],
  );
});

// ═══════════════════════════════════════════════════════════
// 5. wrapSelectionIntoChamber（多节点多跨边界封装）
// ═══════════════════════════════════════════════════════════

test("wrapSelectionIntoChamber 完整保留跨边界入/出边语义、端口、路由与布局归一化", () => {
  const topology = makeTopology(
    "g_wrap",
    {
      src_spec: {
        uid: "src_spec",
        prefabId: "builtin:source-text",
        primitive: "source",
        overrides: {
          label: "需求文本",
          ports: { outputs: [{ id: "spec_out", label: "规格", dataType: "text" }] },
        },
        lifecycle: "active",
        execMode: "active",
      },
      src_img: {
        uid: "src_img",
        prefabId: "builtin:source-media",
        primitive: "source",
        overrides: {
          label: "参考图",
          ports: { outputs: [{ id: "img_out", label: "图片", dataType: "image" }] },
        },
        lifecycle: "active",
        execMode: "active",
      },
      w1: {
        uid: "w1",
        prefabId: "builtin:engineer",
        primitive: "worker",
        overrides: {
          label: "实现工程师",
          ports: {
            inputs: [
              { id: "spec_in", label: "规格输入", dataType: "text" },
              { id: "ref_in", label: "参考输入", dataType: "image", optional: true },
            ],
            outputs: [{ id: "draft", label: "代码草稿", dataType: "text" }],
          },
        },
        lifecycle: "active",
        execMode: "active",
      },
      j1: {
        uid: "j1",
        prefabId: "builtin:router",
        primitive: "judge",
        overrides: {
          label: "质量路由",
          outputContract: { mode: "route", toolName: "judge_decision", routes: ["pass", "fast"] },
          ports: {
            inputs: [{ id: "in", label: "待审", dataType: "text" }],
            outputs: [
              { id: "pass", label: "通过", dataType: "text", role: "normal" },
              { id: "fast", label: "快通道", dataType: "text", role: "route", routeKey: "fast" },
            ],
          },
        },
        lifecycle: "active",
        execMode: "active",
      },
      snk_main: {
        uid: "snk_main",
        prefabId: "builtin:sink-preview",
        primitive: "sink",
        overrides: { label: "主预览" },
        lifecycle: "active",
        execMode: "active",
      },
      snk_fast: {
        uid: "snk_fast",
        prefabId: "builtin:sink-preview",
        primitive: "sink",
        overrides: { label: "快通道预览" },
        lifecycle: "active",
        execMode: "active",
      },
    },
    {
      e_in_1: {
        id: "e_in_1",
        from: "src_spec",
        fromPort: "spec_out",
        to: "w1",
        toPort: "spec_in",
        kind: "required",
        label: "主规格",
        enabled: true,
      },
      e_in_2: {
        id: "e_in_2",
        from: "src_img",
        fromPort: "img_out",
        to: "w1",
        toPort: "ref_in",
        kind: "optional",
        label: "视觉参考",
        enabled: true,
      },
      e_internal: {
        id: "e_internal",
        from: "w1",
        fromPort: "draft",
        to: "j1",
        toPort: "in",
        kind: "required",
        label: "送审",
        enabled: true,
      },
      e_out_1: {
        id: "e_out_1",
        from: "j1",
        fromPort: "pass",
        to: "snk_main",
        toPort: "in",
        kind: "required",
        label: "通过交付",
        enabled: true,
      },
      e_out_2: {
        id: "e_out_2",
        from: "j1",
        fromPort: "fast",
        to: "snk_fast",
        toPort: "in",
        kind: "conditional",
        conditionRoute: "fast",
        label: "快速分支",
        enabled: true,
      },
    },
  );

  const layout: GraphLayoutDef = {
    schemaVersion: 1,
    graphId: "g_wrap",
    nodes: {
      src_spec: { x: 40, y: 100, w: 200, h: 100 },
      src_img: { x: 40, y: 260, w: 200, h: 100 },
      w1: { x: 400, y: 120, w: 240, h: 120 },
      j1: { x: 740, y: 140, w: 240, h: 120 },
      snk_main: { x: 1100, y: 100, w: 200, h: 100 },
      snk_fast: { x: 1100, y: 260, w: 200, h: 100 },
    },
    edgePoints: {
      e_internal: [{ x: 680, y: 180 }],
    },
  };

  const wrapped = wrapSelectionIntoChamber({
    topology,
    layout,
    selectedUids: ["w1", "j1", CHAMBER_INPUT_BUS_UID], // 总排 UID 应被自动忽略
    chamberUid: "chip_dev_loop",
    chamberLabel: "研发与评审芯片",
  });

  // 1. 外层节点与边校验
  assert.equal(wrapped.topology.nodes.w1, undefined);
  assert.equal(wrapped.topology.nodes.j1, undefined);
  const chip = wrapped.topology.nodes.chip_dev_loop;
  assert.ok(chip && isChamberNode(chip));
  assert.equal(chip.overrides.label, "研发与评审芯片");
  assert.equal(wrapped.createdInputPins.length, 2);
  assert.equal(wrapped.createdOutputPins.length, 2);

  // 外部边原 ID 保留，端点改接室节点并完整保留 kind / fromPort / toPort / conditionRoute / label
  const extIn1 = wrapped.topology.edges.e_in_1!;
  assert.equal(extIn1.from, "src_spec");
  assert.equal(extIn1.fromPort, "spec_out");
  assert.equal(extIn1.to, "chip_dev_loop");
  assert.equal(extIn1.kind, "required");
  assert.equal(extIn1.label, "主规格");
  assert.ok(extIn1.toPort);

  const extIn2 = wrapped.topology.edges.e_in_2!;
  assert.equal(extIn2.from, "src_img");
  assert.equal(extIn2.fromPort, "img_out");
  assert.equal(extIn2.to, "chip_dev_loop");
  assert.equal(extIn2.kind, "optional");
  assert.equal(extIn2.label, "视觉参考");
  assert.ok(extIn2.toPort && extIn2.toPort !== extIn1.toPort);

  const extOut1 = wrapped.topology.edges.e_out_1!;
  assert.equal(extOut1.from, "chip_dev_loop");
  assert.equal(extOut1.to, "snk_main");
  assert.equal(extOut1.toPort, "in");
  assert.equal(extOut1.kind, "required");
  assert.equal(extOut1.label, "通过交付");

  const extOut2 = wrapped.topology.edges.e_out_2!;
  assert.equal(extOut2.from, "chip_dev_loop");
  assert.equal(extOut2.to, "snk_fast");
  assert.equal(extOut2.toPort, "in");
  assert.equal(extOut2.kind, "conditional");
  assert.equal(extOut2.conditionRoute, "fast");
  assert.equal(extOut2.label, "快速分支");

  // 内部边已从外层移除并完整迁入 inlineGraph
  assert.equal(wrapped.topology.edges.e_internal, undefined);
  const inlineGraph = chip.overrides.subgraph!.inlineGraph!;
  assert.ok(inlineGraph.nodes.w1 && inlineGraph.nodes.j1);
  assert.ok(inlineGraph.nodes[CHAMBER_INPUT_BUS_UID] && inlineGraph.nodes[CHAMBER_OUTPUT_BUS_UID]);
  assert.deepEqual(inlineGraph.edges.e_internal, topology.edges.e_internal);

  // 内部跨边界连线与外部引脚 100% 对应
  const intIn1 = Object.values(inlineGraph.edges).find(
    (e) => e.from === CHAMBER_INPUT_BUS_UID && e.fromPort === extIn1.toPort,
  );
  assert.ok(intIn1);
  assert.equal(intIn1.to, "w1");
  assert.equal(intIn1.toPort, "spec_in");
  assert.equal(intIn1.kind, "required");
  assert.equal(intIn1.label, "主规格");

  const intIn2 = Object.values(inlineGraph.edges).find(
    (e) => e.from === CHAMBER_INPUT_BUS_UID && e.fromPort === extIn2.toPort,
  );
  assert.ok(intIn2);
  assert.equal(intIn2.to, "w1");
  assert.equal(intIn2.toPort, "ref_in");
  assert.equal(intIn2.kind, "optional");

  const intOut2 = Object.values(inlineGraph.edges).find(
    (e) => e.to === CHAMBER_OUTPUT_BUS_UID && e.toPort === extOut2.fromPort,
  );
  assert.ok(intOut2);
  assert.equal(intOut2.from, "j1");
  assert.equal(intOut2.fromPort, "fast");
  assert.equal(intOut2.kind, "conditional");
  assert.equal(intOut2.conditionRoute, "fast");
  assert.equal(intOut2.label, "快速分支");

  // 2. 布局归一化校验
  const inlineLayout = chip.overrides.subgraph!.inlineLayout!;
  assert.equal(inlineLayout.nodes[CHAMBER_INPUT_BUS_UID]!.x, 80);
  assert.ok(inlineLayout.nodes.w1!.x >= 340);
  assert.ok(inlineLayout.nodes.j1!.x > inlineLayout.nodes.w1!.x);
  assert.ok(
    inlineLayout.nodes[CHAMBER_OUTPUT_BUS_UID]!.x >
      inlineLayout.nodes.j1!.x + inlineLayout.nodes.j1!.w,
  );
  assert.ok(wrapped.layout?.nodes.chip_dev_loop);
  assert.equal(wrapped.layout?.nodes.w1, undefined);
  assert.equal(wrapped.layout?.nodes.j1, undefined);
  assert.ok(inlineLayout.edgePoints?.e_internal?.length === 1);
  assert.equal(wrapped.layout?.edgePoints?.e_internal, undefined);

  // 3. 异常入参防御：仅选中总排应抛错
  assert.throws(() =>
    wrapSelectionIntoChamber({
      topology,
      selectedUids: [CHAMBER_INPUT_BUS_UID, CHAMBER_OUTPUT_BUS_UID],
      chamberUid: "chip_empty_sel",
    }),
  );
});

// ═══════════════════════════════════════════════════════════
// 6. compileChamberForExecution（未引线剪枝 + 虚拟源/汇 + 嵌套递归 + v2 编译通过）
// ═══════════════════════════════════════════════════════════

test("compileChamberForExecution 剪枝未引线输入引脚、映射虚拟源与输出汇，并兼容嵌套室节点与 compileGraphV2", () => {
  const innerNested = makeChamberNode("nested_chip", {
    label: "内部子芯片",
    inputs: [{ id: "sub_in", label: "子输入", dataType: "text" }],
    outputs: [{ id: "sub_out", label: "子输出", dataType: "text" }],
  });

  const bundle = createEmptyChamber({
    id: "outer_chip_inline",
    name: "外层芯片",
    inputs: [
      { id: "spec", label: "需求规格", dataType: "text" },
      { id: "unused_pin", label: "未引线参考", dataType: "text" },
      { id: "ref_img", label: "参考图", dataType: "image" },
      { id: "passthrough_pin", label: "直通引脚", dataType: "text" },
    ],
    outputs: [
      { id: "summary", label: "摘要", dataType: "text" },
      { id: "direct_echo", label: "直通输出", dataType: "text" },
      { id: "unwired_out", label: "未连接输出", dataType: "json" },
    ],
  });

  bundle.inlineGraph.nodes.worker_a = {
    uid: "worker_a",
    prefabId: "builtin:engineer",
    primitive: "worker",
    overrides: { label: "主工位" },
    lifecycle: "active",
    execMode: "active",
  };
  bundle.inlineGraph.nodes.nested_chip = innerNested;

  bundle.inlineGraph.edges = {
    e_spec: {
      id: "e_spec",
      from: CHAMBER_INPUT_BUS_UID,
      fromPort: "spec",
      to: "worker_a",
      toPort: "in",
      kind: "required",
      enabled: true,
    },
    e_img: {
      id: "e_img",
      from: CHAMBER_INPUT_BUS_UID,
      fromPort: "ref_img",
      to: "worker_a",
      toPort: "in",
      kind: "optional",
      enabled: true,
    },
    e_nested: {
      id: "e_nested",
      from: "worker_a",
      to: "nested_chip",
      toPort: "sub_in",
      kind: "required",
      enabled: true,
    },
    e_out_summary: {
      id: "e_out_summary",
      from: "nested_chip",
      fromPort: "sub_out",
      to: CHAMBER_OUTPUT_BUS_UID,
      toPort: "summary",
      kind: "required",
      enabled: true,
    },
    e_passthrough: {
      id: "e_passthrough",
      from: CHAMBER_INPUT_BUS_UID,
      fromPort: "passthrough_pin",
      to: CHAMBER_OUTPUT_BUS_UID,
      toPort: "direct_echo",
      kind: "required",
      enabled: true,
    },
  };

  const compiled = compileChamberForExecution({
    chamberUid: "outer_chip",
    inlineGraph: bundle.inlineGraph,
    outerPortInputs: {
      spec: { content: "实现登录模块", dataType: "text" },
      unused_pin: { content: "这段未引线内容不得进入执行拓扑", dataType: "text" },
      ref_img: {
        content: "参考视觉稿",
        dataType: "image",
        attachments: [
          {
            id: "att_1",
            kind: "image",
            uri: "assets/mock.png",
            mimeType: "image/png",
            name: "mock.png",
          },
        ],
      },
      passthrough_pin: {
        content: "",
        dataType: "bundle",
        bundleItems: [{ id: "b1", label: "条目 A", dataType: "text", content: "直通正文" }],
      },
      ghost_outer_pin: { content: "未声明且未引线的外部引脚", dataType: "text" },
    },
  });

  // 1. 活跃引脚 vs 未引线剪枝
  assert.deepEqual(compiled.activeInputPinIds, ["spec", "ref_img", "passthrough_pin"]);
  assert.deepEqual(compiled.skippedUnusedPinIds, ["unused_pin", "ghost_outer_pin"]);

  // 2. 总排节点已替换，且未引线引脚零虚拟节点
  assert.equal(compiled.topology.nodes[CHAMBER_INPUT_BUS_UID], undefined);
  assert.equal(compiled.topology.nodes[CHAMBER_OUTPUT_BUS_UID], undefined);
  assert.equal(compiled.topology.nodes[`${CHAMBER_VIRTUAL_IN_PREFIX}unused_pin`], undefined);
  assert.equal(compiled.topology.nodes[`${CHAMBER_VIRTUAL_IN_PREFIX}ghost_outer_pin`], undefined);

  const specSrc = compiled.topology.nodes[`${CHAMBER_VIRTUAL_IN_PREFIX}spec`];
  assert.ok(specSrc && specSrc.primitive === "source");
  assert.equal(specSrc.overrides.source?.defaultContent, "实现登录模块");

  const imgSrc = compiled.topology.nodes[`${CHAMBER_VIRTUAL_IN_PREFIX}ref_img`];
  assert.ok(imgSrc && imgSrc.primitive === "source");
  assert.equal(imgSrc.overrides.source?.attachments?.length, 1);
  assert.equal(imgSrc.overrides.source?.attachments?.[0]?.uri, "assets/mock.png");

  const passSrc = compiled.topology.nodes[`${CHAMBER_VIRTUAL_IN_PREFIX}passthrough_pin`];
  assert.ok(passSrc);
  assert.match(passSrc.overrides.source?.defaultContent ?? "", /直通正文/);

  // 3. 输出引脚映射与虚拟 sink（不落盘）
  assert.deepEqual(compiled.outputPinSourceMap.summary, [
    { fromNodeUid: "nested_chip", fromPort: "sub_out" },
  ]);
  assert.deepEqual(compiled.outputPinSourceMap.direct_echo, [
    { fromNodeUid: `${CHAMBER_VIRTUAL_IN_PREFIX}passthrough_pin`, fromPort: "passthrough_pin" },
  ]);
  assert.deepEqual(compiled.outputPinSourceMap.unwired_out, []);

  const summarySinkUid = compiled.outputPinSinkUids.summary;
  assert.equal(summarySinkUid, `${CHAMBER_VIRTUAL_OUT_PREFIX}summary`);
  const summarySink = compiled.topology.nodes[summarySinkUid!];
  assert.ok(summarySink && summarySink.primitive === "sink");
  assert.equal(summarySink.overrides.sink?.writeFile, false);
  assert.equal(summarySink.overrides.sink?.outputPath, "");

  // 4. 嵌套子室节点保持原样以便递归执行
  const keptNested = compiled.topology.nodes.nested_chip;
  assert.ok(keptNested && isChamberNode(keptNested));
  assert.equal(keptNested.overrides.subgraph?.mode, "chamber");

  // 5. 展开拓扑可直接通过 Calcite v2 严格编译（零 Error）
  const plan = compileGraphV2(compiled.topology, prefabs);
  assert.ok(plan.nodes[`${CHAMBER_VIRTUAL_IN_PREFIX}spec`]);
  assert.ok(plan.nodes.worker_a);
  assert.ok(plan.nodes.nested_chip);
  assert.ok(plan.nodes[summarySinkUid!]);
  assert.equal(plan.nodes[`${CHAMBER_VIRTUAL_IN_PREFIX}unused_pin`], undefined);
});
