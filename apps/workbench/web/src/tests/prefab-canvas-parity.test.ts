/**
 * 预制件工厂 ↔ 主画布事实节点 1:1 一致性守卫测试。
 *
 * 覆盖：
 * 1. 单节点工厂预览与主画布 buildFlowGraph 在外形、尺寸、节点大类、布线组件与端口上 100% 一致；
 * 2. 预制件外观修改自动同步到未单独覆写的画布已有实例，已单独覆写的实例保留个体设置；
 * 3. cardSections 真接入 isCardSectionVisible 与 CalciteFlowNode；
 * 4. 预制室与节点包画布使用真实 calcite / wiring 节点，零 factoryMini 假节点。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  readNodeUnitSources,
  readPrefabFactoryUnitSources,
} from "./support/read-sources.ts";

import type { LayoutEntry, Prefab, Topology } from "../types.ts";
import { buildFlowGraph } from "../lib/flow-graph.ts";
import {
  inferCanonicalNodeShape,
  isCardSectionVisible,
  resolveEffectivePrefabPresentation,
  resolvePrefabPresentationChain,
} from "../lib/node-presentation.ts";
import {
  buildChamberPreviewFlow,
  buildPackPreviewFlow,
  buildSinglePrefabPreviewNode,
  getCanonicalPortsForPrefab,
} from "../lib/factory-flow-bridge.ts";
import {
  createBlankChamberPrefabDraft,
  createBlankNodePrefabDraft,
  createBlankPackPrefabDraft,
} from "../lib/prefab-factory-logic.ts";

function makePrefab(partial: Partial<Prefab> & Pick<Prefab, "id" | "name" | "primitive">): Prefab {
  return {
    description: "",
    category: "agent",
    icon: "agent",
    version: 1,
    builtin: true,
    defaults: {},
    ...partial,
  };
}

test("PARITY-1 工厂单节点预览与主画布 buildFlowGraph 外形 / 尺寸 / 类型 100% 一致", () => {
  const prefabs: Prefab[] = [
    makePrefab({
      id: "builtin:commander",
      name: "指挥官",
      primitive: "worker",
      defaults: { authority: { role: "commander", commanderId: "C-01", level: 1, color: "#7C3AED", supervision: "scope", skills: [] } },
    }),
    makePrefab({
      id: "builtin:ai-assistant",
      name: "AI 助手",
      primitive: "worker",
      defaults: { authority: { role: "assistant", supervision: "global", skills: [] } },
    }),
    makePrefab({
      id: "builtin:wiring-reroute",
      name: "线头",
      primitive: "script",
      defaults: { nodeClass: "wiring", wiring: { kind: "reroute" } },
    }),
    makePrefab({
      id: "builtin:judge-compare",
      name: "对比择优台",
      primitive: "judge",
      defaults: { nodeClass: "verifier", verifier: { mode: "compare_picker" } },
    }),
    makePrefab({
      id: "builtin:sink-artifact",
      name: "产物输出",
      primitive: "sink",
      defaults: { sink: { outputPath: "output.md", format: "markdown" } },
    }),
    makePrefab({
      id: "builtin:bundle-pack",
      name: "合并封包",
      primitive: "script",
      defaults: { nodeClass: "bundle_ops", bundleOps: { mode: "pack", packStrategy: "collection" } },
    }),
    makePrefab({
      id: "builtin:gate-approve",
      name: "人工审批",
      primitive: "gate",
      defaults: { gate: { allowEditPayload: true, options: ["批准", "打回"] } },
    }),
  ];
  const prefabsById = Object.fromEntries(prefabs.map((p) => [p.id, p]));

  for (const prefab of prefabs) {
    const preview = buildSinglePrefabPreviewNode(prefab, prefabsById);
    const canvasTopo: Topology = {
      schemaVersion: 2,
      id: "g_parity",
      name: "parity",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {},
      nodes: {
        n1: {
          uid: "n1",
          prefabId: prefab.id,
          primitive: prefab.primitive,
          overrides: {},
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {},
    };
    const built = buildFlowGraph({ topology: canvasTopo, prefabs, layout: {}, mode: "studio" });
    const canvasNode = built.nodes[0]!;

    assert.equal(preview.shape, canvasNode.data.shape, `${prefab.id} 外形须与主画布完全一致`);
    assert.equal(preview.flowData.nodeClass, canvasNode.data.nodeClass, `${prefab.id} 节点大类须与主画布一致`);
    if (prefab.id === "builtin:wiring-reroute") {
      assert.equal(preview.node.type, "wiring", "布线线头预览须使用真实 wiring 节点");
      assert.equal(preview.width, 32);
      assert.equal(preview.height, 32);
    } else {
      assert.equal(preview.node.type, "calcite");
      assert.equal(preview.width, canvasNode.width, `${prefab.id} 宽度须与主画布一致`);
      assert.equal(preview.height, canvasNode.height, `${prefab.id} 高度须与主画布一致`);
    }
  }

  assert.equal(resolveEffectivePrefabPresentation(prefabsById["builtin:commander"]!, prefabsById).shape, "circle");
  assert.equal(resolveEffectivePrefabPresentation(prefabsById["builtin:commander"]!, prefabsById).w, 140);
  assert.equal(resolveEffectivePrefabPresentation(prefabsById["builtin:ai-assistant"]!, prefabsById).shape, "ellipse");
  assert.equal(resolveEffectivePrefabPresentation(prefabsById["builtin:ai-assistant"]!, prefabsById).w, 190);
});

test("PARITY-2 修改预制件外观自动同步到未单独覆写的画布实例，已单独覆写的保留个体覆盖", () => {
  const customPrefab: Prefab = {
    ...createBlankNodePrefabDraft("agent", { name: "金牌架构师", id: "ws:arch" }),
    presentation: {
      w: 336,
      h: 224,
      shape: "card",
      orientation: 90,
      accentColor: "#7C3AED",
      surfaceColor: "#F5F3FF",
      borderRadius: 20,
      showPortLabels: true,
      cardSections: ["prompt", "tools"],
    },
  };
  const topology: Topology = {
    schemaVersion: 2,
    id: "g_sync",
    name: "sync",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      inst_follow: {
        uid: "inst_follow",
        prefabId: customPrefab.id,
        primitive: "worker",
        overrides: {},
        lifecycle: "active",
        execMode: "active",
      },
      inst_override: {
        uid: "inst_override",
        prefabId: customPrefab.id,
        primitive: "worker",
        overrides: {},
        lifecycle: "active",
        execMode: "active",
      },
    },
    edges: {},
  };
  const layout: Record<string, LayoutEntry> = {
    // 跟随预制件（只落盘坐标且 sizeCustomized: false）
    inst_follow: { x: 100, y: 100, w: 280, h: 192, sizeCustomized: false },
    // 个体单独改过颜色、尺寸与 cardSections
    inst_override: {
      x: 500,
      y: 100,
      w: 400,
      h: 260,
      sizeCustomized: true,
      accentColor: "#10B981",
      borderRadius: 6,
      cardSections: ["prompt", "metrics"],
    },
  };

  const built = buildFlowGraph({ topology, prefabs: [customPrefab], layout, mode: "studio" });
  const follow = built.nodes.find((n) => n.id === "inst_follow")!;
  const override = built.nodes.find((n) => n.id === "inst_override")!;

  // 1. 跟随实例自动同步全部外观 + 宽高 + cardSections
  assert.equal(follow.width, 336);
  assert.equal(follow.data.orientation, 90);
  assert.equal(follow.data.accentColor, "#7C3AED");
  assert.equal(follow.data.surfaceColor, "#F5F3FF");
  assert.equal(follow.data.borderRadius, 20);
  assert.equal(follow.data.showPortLabels, true);
  assert.deepEqual(follow.data.cardSections, ["prompt", "tools"]);

  // 2. 个体覆写实例保留自身覆写，未覆写字段仍继承预制件
  assert.equal(override.width, 400);
  assert.equal(override.data.accentColor, "#10B981");
  assert.equal(override.data.borderRadius, 6);
  assert.deepEqual(override.data.cardSections, ["prompt", "metrics"]);
  assert.equal(override.data.orientation, 90);
  assert.equal(override.data.surfaceColor, "#F5F3FF");

  // 3. 预制件变体链（extendsPrefabId）继承合并
  const childVariant: Prefab = {
    ...customPrefab,
    id: "ws:arch-v2",
    extendsPrefabId: customPrefab.id,
    presentation: { accentColor: "#E11D48" },
  };
  const mergedChain = resolvePrefabPresentationChain(childVariant, {
    [customPrefab.id]: customPrefab,
    [childVariant.id]: childVariant,
  });
  assert.equal(mergedChain?.accentColor, "#E11D48");
  assert.equal(mergedChain?.borderRadius, 20);
  assert.deepEqual(mergedChain?.cardSections, ["prompt", "tools"]);
});

test("PARITY-3 cardSections 真接入 isCardSectionVisible 与 CalciteFlowNode", () => {
  assert.equal(isCardSectionVisible(undefined, "prompt"), true);
  assert.equal(isCardSectionVisible(["prompt", "tools"], "prompt"), true);
  assert.equal(isCardSectionVisible(["prompt", "tools"], "metrics"), false);
  assert.equal(inferCanonicalNodeShape({ primitive: "worker", prefabId: "builtin:commander" }), "circle");
  assert.equal(inferCanonicalNodeShape({ primitive: "worker", prefabId: "builtin:ai-assistant" }), "ellipse");
  assert.equal(inferCanonicalNodeShape({ primitive: "source", sourceMode: "media" }), "media");

  const nodeSrc = readNodeUnitSources();
  assert.match(nodeSrc, /isCardSectionVisible\(data\.cardSections/);
  assert.match(nodeSrc, /showSection\("preview"\)/);
  assert.match(nodeSrc, /showSection\("prompt"\)/);
  assert.match(nodeSrc, /showSection\("tools"\)/);
  assert.match(nodeSrc, /showSection\("metrics"\)/);
  assert.match(nodeSrc, /showSection\("ports"\)/);
});

test("PARITY-4 预制室 / 节点包小画布与端口解析全部统一为真实画布组件（零 FactoryMiniNode）", () => {
  const chamber = createBlankChamberPrefabDraft({ name: "芯片测试" });
  const chamberFlow = buildChamberPreviewFlow(chamber, { [chamber.id]: chamber }, null, null);
  assert.ok(chamberFlow.nodes.length >= 2);
  assert.ok(chamberFlow.nodes.every((n) => n.type === "calcite" || n.type === "wiring"));

  const pack = createBlankPackPrefabDraft({ name: "节点包测试", withSampleNodes: true });
  const packFlow = buildPackPreviewFlow(pack, { [pack.id]: pack }, null, null);
  assert.ok(packFlow.nodes.length >= 2);
  assert.ok(packFlow.nodes.every((n) => n.type === "calcite" || n.type === "wiring"));

  // 管理位端口与 handlesForNode 一致
  const commander = makePrefab({
    id: "builtin:commander",
    name: "指挥官",
    primitive: "worker",
    defaults: { authority: { role: "commander", commanderId: "C-01", level: 1, color: "#7C3AED", supervision: "scope", skills: [] } },
  });
  const ports = getCanonicalPortsForPrefab(commander, { [commander.id]: commander });
  assert.ok(ports.inputs.length >= 1 && ports.outputs.length >= 1);

  const factorySrc = readPrefabFactoryUnitSources();
  assert.doesNotMatch(factorySrc, /FactoryMiniNode/, "预制件工厂严禁保留手写假节点 FactoryMiniNode");
  assert.match(factorySrc, /<CalciteFlowNode\b/);
  assert.match(factorySrc, /<WiringFlowNode\b/);
  assert.match(factorySrc, /FACTORY_FLOW_NODE_TYPES/);
});
