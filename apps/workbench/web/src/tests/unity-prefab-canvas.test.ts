import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readCanvasUnitSources,
  readInspectorUnitSources,
} from "./support/read-sources.ts";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  createEmptyChamber,
  getChamberAtPath,
  syncChamberPorts,
  updateChamberAtPath,
} from "../lib/port-wiring.ts";
import type { Prefab, Topology } from "../types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webSrc = resolve(__dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

function makeRootTopology(nodes: Topology["nodes"]): Topology {
  return {
    schemaVersion: 2,
    id: "g_unity_prefab",
    name: "Unity Prefab Canvas Test",
    description: "",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes,
    edges: {},
  };
}

function makeFactoryChamberPrefab(): Prefab {
  const empty = createEmptyChamber({
    id: "ch_review_inline",
    name: "双审预制室",
    inputs: [{ id: "draft", label: "草稿输入", dataType: "text", role: "required", delivery: "bus_only" }],
    outputs: [{ id: "approved", label: "审定稿", dataType: "text", role: "normal" }],
  });
  empty.inlineGraph.nodes.n_reviewer = {
    uid: "n_reviewer",
    primitive: "judge",
    overrides: { label: "质检员" },
    lifecycle: "active",
    execMode: "active",
  };
  empty.inlineLayout.nodes.n_reviewer = { x: 420, y: 180, w: 240, h: 120 };
  return {
    id: "custom:review_chamber",
    name: "双审预制室",
    description: "工厂内置质检室",
    category: "custom",
    icon: "chamber",
    primitive: "subgraph",
    version: 2,
    builtin: false,
    assetKind: "chamber",
    defaults: {
      label: "双审预制室",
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
  };
}

test("getChamberAtPath 为关联 Chamber Prefab Instance 自动继承 prefab.defaults.subgraph（含变体继承链与无参向后兼容）", () => {
  const chamberPrefab = makeFactoryChamberPrefab();
  const variantChamber: Prefab = {
    id: "custom:review_chamber_strict",
    name: "严格双审预制室",
    description: "继承双审预制室的变体",
    category: "custom",
    icon: "chamber",
    primitive: "subgraph",
    extendsPrefabId: chamberPrefab.id,
    version: 1,
    builtin: false,
    assetKind: "chamber",
    defaults: {
      label: "严格双审预制室",
    },
  };
  const prefabsById: Record<string, Prefab> = {
    [chamberPrefab.id]: chamberPrefab,
    [variantChamber.id]: variantChamber,
  };

  const topology = makeRootTopology({
    ch_inst: {
      uid: "ch_inst",
      prefabId: chamberPrefab.id,
      syncedPrefabVersion: 2,
      primitive: "subgraph",
      overrides: {},
      lifecycle: "active",
      execMode: "active",
    },
    ch_variant: {
      uid: "ch_variant",
      prefabId: variantChamber.id,
      syncedPrefabVersion: 1,
      primitive: "subgraph",
      overrides: {},
      lifecycle: "active",
      execMode: "active",
    },
  });

  // 不传 prefabsById 时保持向后兼容（未覆写 overrides.subgraph 的实例返回 undefined，不会抛异常）
  assert.equal(getChamberAtPath(topology, ["ch_inst"]), undefined);

  // 传入 prefabsById 时，直接解析工厂预制件的 inlineGraph 与 inlineLayout
  const target = getChamberAtPath(topology, ["ch_inst"], prefabsById);
  assert.ok(target, "应解析关联预制室实例的继承子图");
  assert.equal(target.node.uid, "ch_inst");
  assert.ok(target.graph.nodes.n_reviewer, "应保留工厂预制室内部节点 n_reviewer");
  assert.ok(target.graph.nodes[CHAMBER_INPUT_BUS_UID], "应包含输入总排");
  assert.ok(target.graph.nodes[CHAMBER_OUTPUT_BUS_UID], "应包含输出总排");
  assert.deepEqual(target.layout?.nodes.n_reviewer, { x: 420, y: 180, w: 240, h: 120 });

  // 变体预制室（extendsPrefabId）同样无缝继承父预制室子图
  const variantTarget = getChamberAtPath(topology, ["ch_variant"], prefabsById);
  assert.ok(variantTarget, "变体预制室应沿 extendsPrefabId 继承父级 inlineGraph");
  assert.ok(variantTarget.graph.nodes.n_reviewer);
});

test("updateChamberAtPath 与 syncChamberPorts 编辑关联 Chamber Prefab Instance 时生成实例覆盖且不破坏原预制件", () => {
  const chamberPrefab = makeFactoryChamberPrefab();
  const prefabsById: Record<string, Prefab> = { [chamberPrefab.id]: chamberPrefab };
  const topology = makeRootTopology({
    ch_inst: {
      uid: "ch_inst",
      prefabId: chamberPrefab.id,
      syncedPrefabVersion: 2,
      primitive: "subgraph",
      overrides: {},
      lifecycle: "active",
      execMode: "active",
    },
  });

  // 1. 在关联预制室内部新增节点，应把修改后的 inlineGraph/inlineLayout 写入 overrides.subgraph
  const nextRoot = updateChamberAtPath(
    topology,
    ["ch_inst"],
    (ctx) => ({
      graph: {
        ...ctx.graph,
        nodes: {
          ...ctx.graph.nodes,
          n_polish: {
            uid: "n_polish",
            primitive: "worker",
            overrides: { label: "润色员" },
            lifecycle: "active",
            execMode: "active",
          },
        },
      },
      layout: ctx.layout
        ? {
            ...ctx.layout,
            nodes: { ...ctx.layout.nodes, n_polish: { x: 560, y: 180, w: 220, h: 110 } },
          }
        : undefined,
    }),
    prefabsById,
  );

  const updatedChamber = nextRoot.nodes.ch_inst!;
  assert.equal(updatedChamber.prefabId, chamberPrefab.id, "编辑后仍保持 Unity Prefab 关联");
  assert.ok(updatedChamber.overrides.subgraph?.inlineGraph?.nodes.n_reviewer, "原有工厂内部节点应保留");
  assert.ok(updatedChamber.overrides.subgraph?.inlineGraph?.nodes.n_polish, "新增内部节点应写入实例覆盖");
  assert.equal(
    chamberPrefab.defaults.subgraph?.inlineGraph?.nodes.n_polish,
    undefined,
    "不可原地污染原预制件定义",
  );

  // 2. syncChamberPorts 同步外部新增端口时，不把未覆写 inlineGraph 的关联预制室覆盖成空室
  const outerPortAdded = syncChamberPorts(
    {
      ...topology.nodes.ch_inst!,
      overrides: {
        ports: {
          inputs: [
            { id: "draft", label: "草稿输入", dataType: "text", role: "required", delivery: "bus_only" },
            { id: "ref_img", label: "参考图", dataType: "image", role: "optional", delivery: "bus_only" },
          ],
          outputs: [{ id: "approved", label: "审定稿", dataType: "text", role: "normal" }],
        },
      },
    },
    "outer_to_inner",
    prefabsById,
  );
  assert.ok(
    outerPortAdded.overrides.subgraph?.inlineGraph?.nodes.n_reviewer,
    "syncChamberPorts 必须保留预制室原有的内部节点",
  );
  const inBusOuts =
    outerPortAdded.overrides.subgraph?.inlineGraph?.nodes[CHAMBER_INPUT_BUS_UID]?.overrides.ports?.outputs ?? [];
  assert.ok(
    inBusOuts.some((p) => p.id === "ref_img"),
    "新加外部输入引脚应同步到内部输入总排",
  );
});

test("FlowCanvas.tsx：支持节点包原子展开、工厂外观默认参数写入、预制室链接实例化与调色板资产徽标", () => {
  const flowCanvas = readCanvasUnitSources();

  // 1. 可选 onOpenInFactory 回调，兼容旧调用方
  assert.match(flowCanvas, /onOpenInFactory\?:\s*\(prefabId:\s*string\)\s*=>\s*void/);

  // 2. 工厂 presentation 继承链解析与完整外观字段落盘
  assert.match(flowCanvas, /function resolvePrefabPresentation/);
  assert.match(flowCanvas, /function extractPresentationPatch/);
  for (const field of [
    "shape",
    "orientation",
    "accentColor",
    "surfaceColor",
    "borderRadius",
    "showPortLabels",
    "aspectRatio",
  ]) {
    assert.match(flowCanvas, new RegExp(`\\b${field}\\b`), `presentation 字段 ${field} 应被应用`);
  }
  assert.match(flowCanvas, /layoutStore\.setNodePresentation\(/);

  // 3. 节点包（assetKind === "pack"）原子展开：居中偏移 + instantiate_prefab/add_custom_node + add_edge(enabled: true)
  assert.match(flowCanvas, /prefab\.assetKind === "pack" && prefab\.pack && prefab\.pack\.nodes\.length > 0/);
  assert.match(flowCanvas, /op:\s*"instantiate_prefab"/);
  assert.match(flowCanvas, /op:\s*"add_custom_node"/);
  assert.match(flowCanvas, /op:\s*"add_edge"/);
  assert.match(flowCanvas, /enabled:\s*true/);
  assert.match(flowCanvas, /layoutStore\.setNodesPositions\(layoutPatch,\s*\{\s*persist:\s*true\s*\}\)/);
  assert.match(flowCanvas, /展开节点包/);
  assert.match(flowCanvas, /子流程内展开节点包/);

  // 4. 子流程不覆盖工厂 defaults.subgraph.inlineGraph，且下钻/编辑透传 prefabsById
  assert.match(flowCanvas, /hasFactoryInlineGraph/);
  assert.match(flowCanvas, /!overrides\?\.subgraph\?\.inlineGraph && !hasFactoryInlineGraph/);
  assert.match(flowCanvas, /getChamberAtPath\(topology,\s*chamberPath,\s*prefabsById\)/);
  assert.match(flowCanvas, /updateChamberAtPath\(latestRoot,\s*path,\s*updater,\s*prefabsByIdRef\.current\)/);

  // 5. 调色板区分 节点包 / 子流程 / 变体 微徽标
  assert.match(flowCanvas, /data-testid="palette-badge-pack"[\s\S]*?节点包/);
  assert.match(flowCanvas, /data-testid="palette-badge-chamber"[\s\S]*?子流程/);
  assert.match(flowCanvas, /data-testid="palette-badge-variant"[\s\S]*?变体/);
});

test("Inspector.tsx：单行继承副标题、字段覆写蓝点、2 行父子树与预制件关联操作（彻底退场 Unity 同步）", () => {
  const inspector = readInspectorUnitSources();

  // 1. 可选 onOpenInFactory 回调，兼容旧调用方
  assert.match(inspector, /onOpenInFactory\?:\s*\(prefabId:\s*string\)\s*=>\s*void/);

  // 2. 顶部 1 行继承副标题 + 核心字段覆写微点
  assert.match(inspector, /data-testid="inspector-inheritance-subtitle"/);
  assert.match(inspector, /本产线节点 · 源自「/);
  assert.match(inspector, /本产线独立节点 · 未关联预制件/);
  assert.match(inspector, /data-testid="inspector-inheritance-status-pill"/);
  assert.match(inspector, /跟随预制件/);
  assert.match(inspector, /data-testid="inspector-header-factory-link"/);
  assert.match(inspector, /inspector-field-override-dot/);
  assert.match(inspector, /仅覆写当前节点，不影响项目预制件/);

  // 3. 预制件关联标题、状态徽标与 2 行父子树（零 Unity 同步残留）
  assert.match(inspector, /data-testid="inspector-unity-prefab-section"/);
  assert.match(inspector, /预制件关联 · 仅覆写当前节点/);
  assert.doesNotMatch(inspector, /Unity 同步/);
  assert.match(inspector, /预制件已更新至 v/);
  assert.match(inspector, /已同步/);
  assert.match(inspector, /已覆写 \$\{overrideFields\.length\} 项/);
  assert.match(inspector, /data-testid="inspector-prefab-tree"/);
  assert.match(inspector, /项目预制件：/);
  assert.match(inspector, /本节点个性覆写（\$\{overrideFields\.length\} 项）/);
  assert.match(inspector, /当前与预制件完全同步/);

  // 4. 预制件关联操作按钮（保留全量 data-testid）+ 独立节点另存为新预制件
  assert.match(inspector, /data-testid="inspector-sync-prefab-version-btn"/);
  assert.match(inspector, /同步版本标记/);
  assert.match(inspector, /data-testid="inspector-apply-prefab-btn"/);
  assert.match(inspector, /将本节点的修改同步回项目预制件/);
  assert.match(inspector, /推回预制件/);
  assert.match(inspector, /openModal\("prefab-apply"/);
  assert.match(inspector, /data-testid="inspector-revert-prefab-btn"/);
  assert.match(inspector, /清除本节点覆写，恢复为预制件默认值/);
  assert.match(inspector, /恢复默认/);
  assert.match(inspector, /data-testid="inspector-unpack-prefab-btn"/);
  assert.match(inspector, /断开与预制件的关联，转为本产线独立节点/);
  assert.match(inspector, /断开关联/);
  assert.match(inspector, /op:\s*"rebind_node_prefab",\s*uid:\s*selectedNode\.uid\s*\}/);
  assert.match(inspector, /data-testid="inspector-open-in-factory-btn"/);
  assert.match(inspector, /在工厂中编辑/);
  assert.match(inspector, /props\.onOpenInFactory\(selectedNode\.prefabId\)/);
  assert.match(inspector, /data-testid="inspector-save-variant-btn"/);
  assert.match(inspector, /data-testid="inspector-save-as-prefab-btn"/);
  assert.match(inspector, /另存为新预制件/);

  // 5. PrefabModals.tsx 术语统一为预制件 / 节点（零「模板」「步骤」残留）
  const prefabModals = read("shell/modals/PrefabModals.tsx");
  assert.match(prefabModals, /同步修改到预制件/);
  assert.match(prefabModals, /另存为新预制件/);
  assert.match(prefabModals, /将影响当前项目中 \$\{impact\.length\} 个关联节点/);
  assert.doesNotMatch(prefabModals, /模板/);
  assert.doesNotMatch(prefabModals, /步骤/);
});
