/** 节点与预制件工厂（PrefabFactory）纯逻辑单元测试与组件契约守卫。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  readPrefabFactoryUnitSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import type { Layout, NodeClassId, Prefab, Topology } from "../types.ts";
import { CHAMBER_INPUT_BUS_UID, CHAMBER_OUTPUT_BUS_UID } from "../lib/port-wiring.ts";
import { CANVAS_ZOOM_BOUNDS } from "../lib/canvas-prefs.ts";
import { localizePrefab } from "../lib/i18n.ts";
import { BUILTIN_PREFABS } from "@calcite/prefab";
import {
  FACTORY_CAPABILITY_MODULES,
  addInternalNodeToChamberPrefab,
  addNodeToPackPrefab,
  applyCapabilityToggle,
  autoArrangePackNodes,
  buildChamberPrefabFromSelection,
  buildPackFromSelection,
  buildPackInstantiationOps,
  clonePrefabAsStandalone,
  createBlankChamberPrefabDraft,
  createBlankNodePrefabDraft,
  createBlankPackPrefabDraft,
  createVariantDraftFromPrefab,
  detectActiveCapabilities,
  findPrefabInstancesInTopology,
  getChamberInnerNodeExposableParams,
  getCleanPrefabDisplayName,
  getNodeAppearanceSpec,
  getPrefabIconName,
  getPrefabExposedControls,
  getPresetExposedControlsForClass,
  getRelevantCapabilitiesForClass,
  makeUniqueWorkspacePrefabId,
  renderPrefabIcon,
  resolveAssetKind,
  sanitizeControlKey,
  sanitizeWorkspacePrefabId,
  setPrefabExposedControls,
  syncChamberPrefabPorts,
  toggleCapabilityModule,
  validatePrefabDraftForSave,
  type CapabilityModuleId,
} from "../lib/prefab-factory-logic.ts";

test("PF-1 resolveAssetKind：精准区分单节点、预制室（显式与隐式）及节点包", () => {
  const baseNode: Prefab = createBlankNodePrefabDraft("agent", { id: "ws:test-agent" });
  assert.equal(resolveAssetKind(baseNode), "node");

  const explicitChamber: Prefab = createBlankChamberPrefabDraft({ id: "ws:test-chamber" });
  assert.equal(resolveAssetKind(explicitChamber), "chamber");

  const implicitChamber: Prefab = {
    id: "ws:legacy-chamber",
    name: "旧版室预制件",
    description: "",
    category: "custom",
    icon: "⬡",
    primitive: "subgraph",
    version: 1,
    defaults: {
      subgraph: { mode: "chamber", targetGraphId: "", inputMap: {}, outputMap: {} },
    },
  };
  assert.equal(resolveAssetKind(implicitChamber), "chamber");

  const externalSubgraph: Prefab = createBlankNodePrefabDraft("subgraph", { id: "ws:ext-sub" });
  assert.equal(resolveAssetKind(externalSubgraph), "node");

  const explicitPack: Prefab = createBlankPackPrefabDraft({ id: "ws:test-pack" });
  assert.equal(resolveAssetKind(explicitPack), "pack");

  const implicitPack: Prefab = {
    id: "ws:implicit-pack",
    name: "无显式 assetKind 的节点包",
    description: "",
    category: "custom",
    icon: "📦",
    primitive: "worker",
    version: 1,
    defaults: {},
    pack: { nodes: [], edges: [] },
  };
  assert.equal(resolveAssetKind(implicitPack), "pack");
});

test("PF-2 getNodeAppearanceSpec：按节点大类精准定制形态、画幅比例与卡片展示模块", () => {
  const imgSpec = getNodeAppearanceSpec("media_image");
  assert.equal(imgSpec.defaultShape, "media");
  assert.deepEqual(imgSpec.allowedShapes, ["media", "card"]);
  assert.equal(imgSpec.supportsAspectRatio, true);
  assert.deepEqual(imgSpec.aspectRatioOptions, ["1:1", "16:9", "9:16", "4:3", "3:2"]);
  assert.deepEqual(
    imgSpec.cardSections.map((s) => s.id),
    ["preview", "prompt", "metrics", "ports"],
  );

  const vidSpec = getNodeAppearanceSpec("media_video");
  assert.equal(vidSpec.defaultShape, "media");
  assert.equal(vidSpec.supportsAspectRatio, true);
  assert.equal(vidSpec.defaultAspectRatio, "16:9");

  const gateSpec = getNodeAppearanceSpec("gate");
  assert.equal(gateSpec.defaultShape, "diamond");
  assert.deepEqual(gateSpec.allowedShapes, ["diamond", "card", "compact"]);
  assert.equal(gateSpec.supportsAspectRatio, false);
  assert.deepEqual(
    gateSpec.cardSections.map((s) => s.id),
    ["approval", "ports"],
  );

  const chamberSpec = getNodeAppearanceSpec("chamber");
  assert.equal(chamberSpec.defaultShape, "card");
  assert.deepEqual(
    chamberSpec.cardSections.map((s) => s.id),
    ["pinSummary", "innerCount", "metrics", "ports"],
  );

  const bundleSpec = getNodeAppearanceSpec("bundle_ops");
  assert.equal(bundleSpec.defaultShape, "compact");
  assert.deepEqual(bundleSpec.allowedShapes, ["compact", "card"]);
  assert.deepEqual(
    bundleSpec.cardSections.map((s) => s.id),
    ["mode", "rules", "ports"],
  );

  const verifierSpec = getNodeAppearanceSpec("verifier");
  assert.deepEqual(verifierSpec.allowedShapes, ["card", "diamond", "compact"]);
  assert.deepEqual(
    verifierSpec.cardSections.map((s) => s.id),
    ["criteria", "verdict", "quota", "metrics", "ports"],
  );

  const agentSpec = getNodeAppearanceSpec("agent");
  assert.equal(agentSpec.supportsAspectRatio, false);
  assert.deepEqual(
    agentSpec.cardSections.map((s) => s.id),
    ["prompt", "output", "tools", "metrics", "ports"],
  );

  const resourceSpec = getNodeAppearanceSpec("resource");
  assert.equal(resourceSpec.supportsAspectRatio, true);
  assert.deepEqual(
    resourceSpec.cardSections.map((s) => s.id),
    ["preview", "attachments", "ports"],
  );

  const allClasses: NodeClassId[] = [
    "resource",
    "delivery",
    "agent",
    "verifier",
    "media_image",
    "media_video",
    "bundle_ops",
    "knowledge",
    "script",
    "gate",
    "chamber",
    "subgraph",
  ];
  for (const cls of allClasses) {
    const spec = getNodeAppearanceSpec(cls);
    assert.equal(spec.nodeClass, cls);
    assert.ok(spec.allowedShapes.includes(spec.defaultShape), `${cls} 默认形态必须在其 allowedShapes 内`);
    assert.ok(spec.cardSections.length >= 2, `${cls} 至少有 2 个卡片展示模块`);
    assert.ok(spec.recommendedAccents.length >= 3, `${cls} 至少有 3 个推荐强调色`);
    assert.ok(spec.defaultWidth >= spec.minWidth && spec.defaultHeight >= spec.minHeight);
  }
});

test("PF-3 detectActiveCapabilities / applyCapabilityToggle / getRelevantCapabilitiesForClass", () => {
  assert.equal(FACTORY_CAPABILITY_MODULES.length, 10);
  assert.equal(toggleCapabilityModule, applyCapabilityToggle);

  const allModuleIds: CapabilityModuleId[] = [
    "prompt_model",
    "tools_mcp",
    "media_gen",
    "verifier_quota",
    "knowledge_mount",
    "bundle_ops",
    "collection_items",
    "script_exec",
    "delivery_sink",
    "custom_ports",
  ];

  const initial = Object.freeze({ label: "空节点" });
  assert.deepEqual(detectActiveCapabilities("worker", initial), []);

  for (const modId of allModuleIds) {
    const enabledDefaults = applyCapabilityToggle(initial, modId, true);
    const detectedOn = detectActiveCapabilities("worker", enabledDefaults);
    assert.ok(detectedOn.includes(modId), `开启 ${modId} 后应被 detectActiveCapabilities 检测到`);

    const disabledDefaults = applyCapabilityToggle(enabledDefaults, modId, false);
    const detectedOff = detectActiveCapabilities("worker", disabledDefaults);
    assert.ok(!detectedOff.includes(modId), `关闭 ${modId} 后不应再被检测到`);
  }

  // 按节点大类精准过滤能力模块，严禁在 AI 角色上展示脚本执行/落盘交付等无关模块
  const agentMods = getRelevantCapabilitiesForClass("agent").map((m) => m.id);
  assert.ok(agentMods.includes("prompt_model"));
  assert.ok(agentMods.includes("tools_mcp"));
  assert.ok(agentMods.includes("knowledge_mount"));
  assert.ok(!agentMods.includes("script_exec"), "AI 角色不应展示无关的脚本执行模块");
  assert.ok(!agentMods.includes("delivery_sink"), "AI 角色不应展示无关的落盘交付模块");

  const imgMods = getRelevantCapabilitiesForClass("media_image").map((m) => m.id);
  assert.ok(imgMods.includes("media_gen"));
  assert.ok(!imgMods.includes("verifier_quota"));

  const verifierMods = getRelevantCapabilitiesForClass("verifier").map((m) => m.id);
  assert.ok(verifierMods.includes("verifier_quota"));
  assert.ok(verifierMods.includes("prompt_model"));
  assert.ok(!verifierMods.includes("delivery_sink"));
});

test("PF-4 buildPackInstantiationOps：无冲突 UID、enabled:true 连线、居中相对几何与布局属性完整保留", () => {
  const packPrefab: Prefab = {
    id: "ws:review-pack",
    name: "双人创作评审包",
    description: "测试包",
    category: "custom",
    icon: "📦",
    primitive: "worker",
    version: 1,
    assetKind: "pack",
    defaults: { label: "双人创作评审包" },
    pack: {
      nodes: [
        {
          localId: "writer",
          prefabId: "builtin:engineer",
          primitive: "worker",
          overrides: { label: "撰稿人", persona: "输出草稿" },
          layout: { x: 100, y: 100, w: 280, h: 180, shape: "card", accentColor: "#2563EB", borderRadius: 16 },
        },
        {
          localId: "reviewer",
          primitive: "judge",
          overrides: { label: "质检员", persona: "严格审核" },
          layout: { x: 460, y: 180, w: 300, h: 200, shape: "diamond", surfaceColor: "#FFF1F2" },
        },
      ],
      edges: [
        {
          fromLocalId: "writer",
          toLocalId: "reviewer",
          fromPort: "out",
          toPort: "in",
          kind: "required",
          label: "送审",
        },
      ],
    },
  };

  const existingNodes = {
    review_pack_writer: { uid: "review_pack_writer" },
  };
  const dropPoint = { x: 800, y: 500 };

  const res = buildPackInstantiationOps(packPrefab, dropPoint, existingNodes);

  assert.equal(res.createdUids.length, 2);
  const writerUid = res.localToUid.writer!;
  const reviewerUid = res.localToUid.reviewer!;
  assert.notEqual(writerUid, "review_pack_writer", "必须避开已存在的同名 UID");
  assert.equal(writerUid, "review_pack_writer_2");
  assert.equal(reviewerUid, "review_pack_reviewer");

  assert.equal(res.ops.length, 3);
  assert.equal(res.ops[0]!.op, "instantiate_prefab");
  assert.equal(res.ops[1]!.op, "add_custom_node");
  assert.equal(res.ops[2]!.op, "add_edge");
  if (res.ops[2]!.op === "add_edge") {
    assert.equal(res.ops[2]!.edge.from, writerUid);
    assert.equal(res.ops[2]!.edge.to, reviewerUid);
    assert.equal(res.ops[2]!.edge.enabled, true, "包内连线必须显式 enabled: true");
    assert.equal(res.ops[2]!.edge.fromPort, "out");
    assert.equal(res.ops[2]!.edge.toPort, "in");
  }

  const wLayout = res.layoutPatch[writerUid]!;
  const rLayout = res.layoutPatch[reviewerUid]!;
  assert.equal(rLayout.x - wLayout.x, 360, "必须精确保留 X 相对间距");
  assert.equal(rLayout.y - wLayout.y, 80, "必须精确保留 Y 相对间距");
  assert.equal(wLayout.accentColor, "#2563EB");
  assert.equal(wLayout.borderRadius, 16);
  assert.equal(rLayout.shape, "diamond");
  assert.equal(rLayout.surfaceColor, "#FFF1F2");

  const bboxCenterX = (Math.min(wLayout.x, rLayout.x) + Math.max(wLayout.x + wLayout.w, rLayout.x + rLayout.w)) / 2;
  const bboxCenterY = (Math.min(wLayout.y, rLayout.y) + Math.max(wLayout.y + wLayout.h, rLayout.y + rLayout.h)) / 2;
  assert.ok(Math.abs(bboxCenterX - dropPoint.x) <= 8);
  assert.ok(Math.abs(bboxCenterY - dropPoint.y) <= 8);
});

test("PF-5 三类空白脚手架、ID 清洗、拖放落点、室端口同步与自定义版/克隆/实例扫描", () => {
  const cnId = sanitizeWorkspacePrefabId("我的海报绘图节点", "media");
  assert.match(cnId, /^ws:media-[a-z0-9]+$/);
  assert.equal(sanitizeWorkspacePrefabId("ws:My Custom_Node!"), "ws:my-custom_node");
  assert.equal(makeUniqueWorkspacePrefabId("ws:demo", ["ws:demo", "ws:demo-2"]), "ws:demo-3");

  const imgDraft = createBlankNodePrefabDraft("media_image", { name: "电商主图器" });
  assert.equal(resolveAssetKind(imgDraft), "node");
  assert.equal(imgDraft.presentation?.shape, "media");
  assert.equal(imgDraft.defaults.mediaGen?.kind, "image");
  assert.equal(validatePrefabDraftForSave(imgDraft), null);

  const chamberDraft = createBlankChamberPrefabDraft({ name: "多轮精修芯片" });
  assert.equal(resolveAssetKind(chamberDraft), "chamber");
  assert.ok(chamberDraft.defaults.subgraph?.inlineGraph?.nodes[CHAMBER_INPUT_BUS_UID]);
  assert.ok(chamberDraft.defaults.subgraph?.inlineGraph?.nodes[CHAMBER_OUTPUT_BUS_UID]);
  assert.equal(chamberDraft.defaults.ports?.inputs?.length, 1);
  assert.equal(validatePrefabDraftForSave(chamberDraft), null);

  const withExtraPin: Prefab = {
    ...chamberDraft,
    defaults: {
      ...chamberDraft.defaults,
      ports: {
        inputs: [
          ...(chamberDraft.defaults.ports?.inputs ?? []),
          { id: "ref_img", label: "参考图", dataType: "image", role: "context", delivery: "bus_only" },
        ],
        outputs: chamberDraft.defaults.ports?.outputs ?? [],
      },
    },
  };
  const syncedChamber = syncChamberPrefabPorts(withExtraPin, "outer_to_inner");
  const inBusOutputs =
    syncedChamber.defaults.subgraph?.inlineGraph?.nodes[CHAMBER_INPUT_BUS_UID]?.overrides.ports?.outputs ?? [];
  assert.equal(inBusOutputs.length, 2, "新增外部输入端口必须同步至 __chamber_in__ 总排");
  assert.equal(inBusOutputs[1]!.id, "ref_img");

  // 支持传入拖放坐标
  const addedInChamber = addInternalNodeToChamberPrefab(syncedChamber, imgDraft, { x: 423, y: 151 });
  assert.ok(addedInChamber.prefab.defaults.subgraph?.inlineGraph?.nodes[addedInChamber.addedUid]);
  const droppedChamberPos = addedInChamber.prefab.defaults.subgraph?.inlineLayout?.nodes[addedInChamber.addedUid];
  assert.ok(droppedChamberPos && droppedChamberPos.x % 8 === 0 && Math.abs(droppedChamberPos.x - 423) <= 8);

  const packDraft = createBlankPackPrefabDraft({ name: "创作闭环包" });
  assert.equal(resolveAssetKind(packDraft), "pack");
  assert.equal(packDraft.pack?.nodes.length, 2);
  assert.equal(packDraft.pack?.edges.length, 1);
  const addedInPack = addNodeToPackPrefab(packDraft, imgDraft, { x: 510, y: 262 });
  assert.equal(addedInPack.prefab.pack?.nodes.length, 3);
  const droppedPackNode = addedInPack.prefab.pack?.nodes.find((n) => n.localId === addedInPack.addedLocalId);
  assert.ok(droppedPackNode && Math.abs(droppedPackNode.layout.x - 510) <= 8);
  const arranged = autoArrangePackNodes(addedInPack.prefab.pack!);
  assert.equal(arranged.nodes.length, 3);

  const builtinSource: Prefab = {
    id: "builtin:engineer",
    name: "工程师",
    description: "内置开发角色",
    category: "agent",
    icon: "wrench",
    primitive: "worker",
    version: 2,
    builtin: true,
    defaults: { label: "工程师", persona: "写高质量代码", tools: ["read", "edit"] },
  };
  assert.notEqual(validatePrefabDraftForSave(builtinSource), null, "系统原件不得直接保存");

  const variant = createVariantDraftFromPrefab(builtinSource, [builtinSource.id]);
  assert.equal(variant.extendsPrefabId, "builtin:engineer");
  assert.equal(variant.builtin, false);
  assert.ok(variant.id.startsWith("ws:"));
  assert.equal(validatePrefabDraftForSave(variant), null);
  assert.equal(variant.icon, "tool", "派生自定义版应自动将英文 icon 转为稳定 ASCII 图标名");
  assert.doesNotMatch(variant.icon, /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u);

  const standalone = clonePrefabAsStandalone(variant, [builtinSource.id, variant.id], {
    [builtinSource.id]: builtinSource,
    [variant.id]: variant,
  });
  assert.equal(standalone.extendsPrefabId, undefined);
  assert.equal(standalone.defaults.persona, "写高质量代码");

  const topo: Topology = {
    schemaVersion: 2,
    id: "g_inst",
    name: "测试图",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      n1: {
        uid: "n1",
        prefabId: variant.id,
        primitive: "worker",
        overrides: { model: "claude-sonnet-4-5" },
        lifecycle: "active",
        execMode: "active",
        syncedPrefabVersion: 1,
      },
      n2: {
        uid: "n2",
        prefabId: variant.id,
        primitive: "worker",
        overrides: {},
        lifecycle: "archived",
        execMode: "active",
      },
    },
    edges: {},
  };
  const usages = findPrefabInstancesInTopology({ ...variant, version: 2 }, topo);
  assert.equal(usages.length, 1, "仅统计活跃实例");
  assert.equal(usages[0]!.uid, "n1");
  assert.equal(usages[0]!.isOutdated, true);
  assert.equal(usages[0]!.hasOverrides, true);
  assert.deepEqual(usages[0]!.overrideKeys, ["model"]);
});

test("PF-6 干净图标映射：所有原始英文图标标识符均转为 Emoji，绝不泄漏原始英文词", () => {
  const rawNames = [
    "globe",
    "download",
    "file-text",
    "table",
    "git-branch",
    "layers",
    "image",
    "terminal",
    "bot",
    "shield",
    "sparkles",
    "box",
    "cpu",
    "wrench",
    "book-open",
    "folder",
    "unknown-lucide-xyz",
  ];
  for (const name of rawNames) {
    const iconName = getPrefabIconName(name, "agent", "node");
    assert.ok(/^[a-z0-9-]+$/.test(iconName), `图标 ${name} 必须解析为稳定 ASCII 图标名，实际返回：${iconName}`);
    assert.doesNotMatch(iconName, /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u, `图标 ${name} 不应返回 emoji`);
  }

  assert.equal(getPrefabIconName("globe", "script", "node"), "web");
  assert.equal(getPrefabIconName("🎨", "media_image", "node"), "media-image");
  assert.equal(getCleanPrefabDisplayName("🌐 HTTP 请求格"), "HTTP 请求格");
  assert.equal(getCleanPrefabDisplayName("代码工程师"), "代码工程师");

  const p: Prefab = {
    id: "builtin:sys-http-request",
    name: "🌐 HTTP 请求格",
    description: "",
    category: "control",
    icon: "globe",
    primitive: "script",
    version: 1,
    builtin: true,
    defaults: {},
  };
  assert.equal(renderPrefabIcon(p), "web");
  assert.equal(localizePrefab(p, "zh-CN").name, "HTTP 请求格");
  for (const builtin of BUILTIN_PREFABS) {
    assert.doesNotMatch(
      builtin.name,
      /^[\p{Extended_Pictographic}\u2600-\u27BF]\uFE0F?\s+/u,
      `内置预制件 ${builtin.id} 的 name 不应带前导重复 Emoji：${builtin.name}`,
    );
  }
});

test("PF-7 调值菜单预设、读写与预制室内部节点参数一键暴露", () => {
  const allClasses: NodeClassId[] = [
    "resource",
    "delivery",
    "agent",
    "verifier",
    "media_image",
    "media_video",
    "bundle_ops",
    "knowledge",
    "script",
    "gate",
    "chamber",
    "subgraph",
  ];
  for (const cls of allClasses) {
    const presets = getPresetExposedControlsForClass(cls);
    assert.ok(presets.length >= 2, `${cls} 至少应提供 2 个开箱即用调值预设`);
    for (const c of presets) {
      assert.ok(c.key.length > 0 && c.label.length > 0);
      assert.equal(c.showOnCard, true);
    }
  }

  // 验证重点大类的精细预设
  const imgPresets = getPresetExposedControlsForClass("media_image");
  assert.ok(imgPresets.some((c) => c.bindPath === "mediaGen.prompt" && c.type === "textarea"));
  assert.ok(
    imgPresets.some((c) => c.bindPath === "mediaGen.aspectRatio" && c.type === "select" && c.options?.some((o) => o.value === "16:9")),
  );
  assert.ok(imgPresets.some((c) => c.bindPath === "mediaGen.count" && c.type === "slider" && c.min === 1 && c.max === 4));
  assert.ok(
    imgPresets.some((c) => c.bindPath === "mediaGen.resolution" && c.type === "select" && c.options?.some((o) => o.value === "4K")),
  );
  assert.ok(imgPresets.some((c) => c.type === "seed"));

  const vidPresets = getPresetExposedControlsForClass("media_video");
  assert.ok(vidPresets.some((c) => c.key === "duration" && c.type === "slider" && c.unit === "s"));

  const verPresets = getPresetExposedControlsForClass("verifier");
  assert.ok(verPresets.some((c) => c.bindPath === "verifier.quotaLoop.targetCount" && c.type === "number"));
  assert.ok(verPresets.some((c) => c.bindPath === "verifier.quotaLoop.maxAttempts" && c.type === "slider"));

  // 读写往返
  const imgDraft = createBlankNodePrefabDraft("media_image", { name: "海报器" });
  const savedDraft = setPrefabExposedControls(imgDraft, imgPresets.slice(0, 3));
  assert.equal(getPrefabExposedControls(savedDraft).length, 3);
  assert.equal(sanitizeControlKey("画面比例", ["aspect_ratio"]), sanitizeControlKey("画面比例", ["aspect_ratio"]));

  // 预制室内部节点参数发现（bindPath = chamber:<innerUid>:<fieldPath>）
  const chamber = createBlankChamberPrefabDraft({ name: "文生图精修室" });
  const withImg = addInternalNodeToChamberPrefab(chamber, imgDraft);
  const exposable = getChamberInnerNodeExposableParams(withImg.prefab);
  assert.equal(exposable.length, 1);
  assert.equal(exposable[0]!.innerUid, withImg.addedUid);
  assert.ok(
    exposable[0]!.candidates.some((c) => c.bindPath === `chamber:${withImg.addedUid}:mediaGen.prompt`),
    "预制室应生成 chamber:<innerUid>:mediaGen.prompt 绑定路径",
  );
});

test("PF-8 buildPackFromSelection & buildChamberPrefabFromSelection：画布选区一键沉淀到工厂", () => {
  const topo: Topology = {
    schemaVersion: 2,
    id: "g_sel",
    name: "选区测试图",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      src: { uid: "src", primitive: "source", overrides: { label: "任务起点" }, lifecycle: "active", execMode: "active" },
      writer: { uid: "writer", prefabId: "builtin:engineer", primitive: "worker", overrides: { label: "撰稿", persona: "写初稿" }, lifecycle: "active", execMode: "active" },
      checker: { uid: "checker", prefabId: "builtin:inspector", primitive: "judge", overrides: { label: "审稿", persona: "审稿" }, lifecycle: "active", execMode: "active" },
      sink: { uid: "sink", primitive: "sink", overrides: { label: "最终交付" }, lifecycle: "active", execMode: "active" },
    },
    edges: {
      e_in: { id: "e_in", from: "src", to: "writer", fromPort: "out", toPort: "in", kind: "required", enabled: true },
      e_mid: { id: "e_mid", from: "writer", to: "checker", fromPort: "out", toPort: "in", kind: "required", enabled: true },
      e_out: { id: "e_out", from: "checker", to: "sink", fromPort: "pass", toPort: "in", kind: "required", enabled: true },
    },
  };
  const layout: Layout = {
    schemaVersion: 1,
    graphId: "g_sel",
    nodes: {
      src: { x: 40, y: 120, w: 220, h: 140 },
      writer: { x: 320, y: 100, w: 280, h: 180, accentColor: "#2563EB" },
      checker: { x: 680, y: 140, w: 296, h: 200 },
      sink: { x: 1040, y: 120, w: 260, h: 160 },
    },
  };

  // 1. 打包为节点包
  const pack = buildPackFromSelection({
    name: "写审组合包",
    selectedUids: ["writer", "checker"],
    topology: topo,
    layout,
    existingPrefabIds: [],
  });
  assert.equal(resolveAssetKind(pack), "pack");
  assert.equal(validatePrefabDraftForSave(pack), null);
  assert.equal(pack.pack?.nodes.length, 2);
  assert.equal(pack.pack?.edges.length, 1, "只包含选区内部连线");
  const pw = pack.pack!.nodes.find((n) => n.overrides.label === "撰稿")!;
  const pc = pack.pack!.nodes.find((n) => n.overrides.label === "审稿")!;
  assert.equal(pc.layout.x - pw.layout.x, 360, "保留相对 X 距离");
  assert.equal(pc.layout.y - pw.layout.y, 40, "保留相对 Y 距离");
  assert.equal(pw.layout.accentColor, "#2563EB");

  // 2. 封装为预制室芯片（自动识别外部入边/出边并接线到总排）
  const chamber = buildChamberPrefabFromSelection({
    name: "写审黑盒芯片",
    selectedUids: ["writer", "checker"],
    topology: topo,
    layout,
    existingPrefabIds: [pack.id],
  });
  assert.equal(resolveAssetKind(chamber), "chamber");
  assert.equal(validatePrefabDraftForSave(chamber), null);
  const innerGraph = chamber.defaults.subgraph!.inlineGraph!;
  assert.ok(innerGraph.nodes[CHAMBER_INPUT_BUS_UID]);
  assert.ok(innerGraph.nodes[CHAMBER_OUTPUT_BUS_UID]);
  assert.ok(innerGraph.nodes.writer);
  assert.ok(innerGraph.nodes.checker);
  assert.ok(!innerGraph.nodes.src, "外部节点不应进入预制室内部");
  assert.ok(!innerGraph.nodes.sink);
  const innerEdges = Object.values(innerGraph.edges);
  assert.ok(innerEdges.some((e) => e.from === CHAMBER_INPUT_BUS_UID && e.to === "writer"), "外部入边应自动接入输入总排");
  assert.ok(innerEdges.some((e) => e.from === "writer" && e.to === "checker"), "内部连线应完整保留");
  assert.ok(innerEdges.some((e) => e.from === "checker" && e.to === CHAMBER_OUTPUT_BUS_UID), "外部出边应自动接出到输出总排");
});

test("PF-9 PrefabFactory.tsx 静态契约：统一 + 新建 ▾ 下拉、零技术黑话、调值菜单、左栏直拖、一键放入画布与零原生 <select>", () => {
  const src = readPrefabFactoryUnitSources();

  // 顶层与统一「+ 新建 ▾」下拉菜单（禁止 3 个重复新建按钮）
  assert.match(src, /export interface PrefabFactoryProps/);
  assert.match(src, /export function PrefabFactory/);
  assert.match(src, /data-testid="prefab-factory"/);
  assert.match(src, /data-testid="pf-new-menu-btn"/);
  assert.match(src, /testId="pf-new-menu"/);
  assert.match(src, /pf-new-node-item/);
  assert.match(src, /pf-new-chamber-item/);
  assert.match(src, /pf-new-pack-item/);
  assert.doesNotMatch(src, /pf-new-node-btn/, "已统一为单个「+ 新建 ▾」下拉菜单，不应再保留 3 个重复按钮");

  // 一键放入画布 + 保存 + 创建自定义版 + 归档
  assert.match(src, /onPlaceOnCanvas\?:/);
  assert.match(src, /data-testid="pf-place-on-canvas-btn"/);
  assert.match(src, /放入当前画布/);
  assert.match(src, /data-testid="pf-create-variant-btn"/);
  assert.match(src, /data-testid="pf-save-btn"/);
  assert.match(src, /data-testid="pf-archive-btn"/);
  assert.match(src, /"prefab\.save"/);
  assert.match(src, /archived:\s*true/);
  assert.match(src, /useConfirmDialog/);

  // 零开发者黑话守卫
  assert.doesNotMatch(src, /Unity Prefab/, "严禁展示 Unity Prefab 技术黑话");
  assert.doesNotMatch(src, /Option 1A/, "严禁展示 Option 1A 内部代号");
  assert.doesNotMatch(src, /ws:\s*开头/, "严禁在主界面直接要求用户理解 ws: 前缀");
  assert.doesNotMatch(src, /systemPrompt\s*\/\s*persona|persona\s*\/\s*systemPrompt/, "严禁展示 persona / systemPrompt 字段名");
  assert.doesNotMatch(src, /炸裂展开/, "使用自然中文「自动展开」而非「炸裂展开」");

  // 左侧两段式资产库 + 拖拽直放进 Chamber / Pack 画布
  assert.match(src, /data-testid="pf-my-prefabs-section"/);
  assert.match(src, /data-testid="pf-builtin-prefabs-section"/);
  assert.match(src, /application\/calcite-factory-item/);
  assert.match(src, /screenToFlowPosition/);
  assert.match(src, /ElementIcon/);

  // 三画布模式 + 调值菜单实时交互预览 + 预制室内部参数一键暴露
  assert.match(src, /data-testid="pf-node-canvas"/);
  assert.match(src, /data-testid="pf-chamber-canvas"/);
  assert.match(src, /data-testid="pf-pack-canvas"/);
  assert.match(src, /<ReactFlowProvider>/);
  assert.match(src, /data-testid="pf-resize-handle"/);
  assert.match(src, /data-testid="pf-controls-panel"/);
  assert.match(src, /data-testid="pf-live-controls"/);
  assert.match(src, /data-testid="pf-chamber-inner-expose"/);
  assert.match(src, /getRelevantCapabilitiesForClass/);
  assert.match(src, /getPresetExposedControlsForClass/);

  // 严禁原生 <select>
  assert.doesNotMatch(src, /<select\b/, "PrefabFactory.tsx 严禁使用原生 <select>，须统一使用 CalciteSelect 或胶囊控件");
});

test("PF-10 P1-1 连续添加预制室与节点包节点：自动避让已有节点包围盒，绝不堆叠重叠", () => {
  const agentDraft = createBlankNodePrefabDraft("agent", { name: "通用执行节点" });
  const videoDraft = createBlankNodePrefabDraft("media_video", { name: "宽幅视频节点" });

  // 1. 预制室连续添加 4 个节点（不传坐标）
  let chamber = createBlankChamberPrefabDraft({ name: "防重叠预制室" });
  const chamberAdded: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const res = addInternalNodeToChamberPrefab(chamber, i === 1 ? videoDraft : agentDraft);
    chamber = res.prefab;
    chamberAdded.push(res.addedUid);
  }
  const chamberLayout = chamber.defaults.subgraph!.inlineLayout!.nodes;
  const chamberEntries = Object.entries(chamberLayout).map(([uid, box]) => ({ uid, ...box }));
  // 检查任意两个活跃节点（含左右总排）均无包围盒重叠，且所有新增节点坐标网格对齐
  for (const uid of chamberAdded) {
    const pos = chamberLayout[uid]!;
    assert.equal(pos.x % 8, 0, "新增预制室节点 X 须对齐 8px 网格");
    assert.equal(pos.y % 8, 0, "新增预制室节点 Y 须对齐 8px 网格");
  }
  for (let i = 0; i < chamberEntries.length; i += 1) {
    for (let j = i + 1; j < chamberEntries.length; j += 1) {
      const a = chamberEntries[i]!;
      const b = chamberEntries[j]!;
      const overlaps =
        a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      assert.equal(
        overlaps,
        false,
        `预制室节点 ${a.uid}(${a.x},${a.y},${a.w}x${a.h}) 不应与 ${b.uid}(${b.x},${b.y},${b.w}x${b.h}) 重叠`,
      );
    }
  }

  // 删除第 1 个新增节点后再添加，仍不得与剩余节点重叠
  const deletedUid = chamberAdded[0]!;
  const chamberAfterDelete = structuredClone(chamber);
  delete chamberAfterDelete.defaults.subgraph!.inlineGraph!.nodes[deletedUid];
  delete chamberAfterDelete.defaults.subgraph!.inlineLayout!.nodes[deletedUid];
  const reAdded = addInternalNodeToChamberPrefab(chamberAfterDelete, agentDraft);
  const reAddedBox = reAdded.prefab.defaults.subgraph!.inlineLayout!.nodes[reAdded.addedUid]!;
  for (const [uid, other] of Object.entries(reAdded.prefab.defaults.subgraph!.inlineLayout!.nodes)) {
    if (uid === reAdded.addedUid) continue;
    const overlaps =
      reAddedBox.x < other.x + other.w &&
      reAddedBox.x + reAddedBox.w > other.x &&
      reAddedBox.y < other.y + other.h &&
      reAddedBox.y + reAddedBox.h > other.y;
    assert.equal(overlaps, false, `删除后再次添加的预制室节点不应与 ${uid} 重叠`);
  }

  // 2. 节点包连续添加 5 个节点（默认包内已有 2 个示例节点）
  let pack = createBlankPackPrefabDraft({ name: "防重叠节点包", withSampleNodes: true });
  for (let i = 0; i < 5; i += 1) {
    pack = addNodeToPackPrefab(pack, i === 2 ? videoDraft : agentDraft).prefab;
  }
  const packNodes = pack.pack!.nodes;
  assert.equal(packNodes.length, 7);
  for (let i = 0; i < packNodes.length; i += 1) {
    const a = packNodes[i]!.layout;
    assert.equal(a.x % 8, 0, "节点包节点 X 须对齐 8px 网格");
    assert.equal(a.y % 8, 0, "节点包节点 Y 须对齐 8px 网格");
    for (let j = i + 1; j < packNodes.length; j += 1) {
      const b = packNodes[j]!.layout;
      const aw = a.w ?? 268;
      const ah = a.h ?? 168;
      const bw = b.w ?? 268;
      const bh = b.h ?? 168;
      const overlaps =
        a.x < b.x + bw && a.x + aw > b.x && a.y < b.y + bh && a.y + ah > b.y;
      assert.equal(
        overlaps,
        false,
        `节点包节点 ${packNodes[i]!.localId} 不应与 ${packNodes[j]!.localId} 重叠`,
      );
    }
  }
});

test("PF-11 P1-13 / P1-14 / P2-1 / P2-5 工厂画布解耦缩放、统一交互契约、自动 fitView 与移除文案守卫", () => {
  assert.deepEqual(CANVAS_ZOOM_BOUNDS, { minZoom: 0.22, maxZoom: 1.7 });

  const src = readPrefabFactoryUnitSources();

  // P1-13：彻底移除随卡片宽高自动缩小整卡的 previewScale，改为独立舞台视口 + 三向独立手柄
  assert.doesNotMatch(src, /previewScale/, "严禁保留按卡片尺寸自动缩放的 previewScale，避免拉长卡片时宽度收窄");
  assert.doesNotMatch(src, /h\s*>\s*360\s*\?/, "严禁在高度超过 360 时自动缩小预览卡片");
  assert.match(src, /stageZoom/);
  assert.match(src, /stagePan/);
  assert.match(src, /data-testid="pf-stage-zoom-pill"/);
  assert.match(src, /data-testid="pf-resize-handle-e"/);
  assert.match(src, /data-testid="pf-resize-handle-s"/);
  assert.match(src, /data-testid="pf-resize-handle"/);
  const css = readWorkbenchStylesBundle();
  const cursorSource = `${src}\n${css}`;
  assert.match(cursorSource, /cursor:\s*ew-resize/);
  assert.match(cursorSource, /cursor:\s*ns-resize/);
  assert.match(cursorSource, /cursor:\s*nwse-resize/);

  // P1-14：统一缩放区间、滚轮偏好、左键框选 / 中键或 Space+左键平移、自定义右键菜单与 Delete 删除
  assert.match(src, /CANVAS_ZOOM_BOUNDS\.minZoom/);
  assert.match(src, /CANVAS_ZOOM_BOUNDS\.maxZoom/);
  assert.match(src, /readCanvasWheelMode/);
  assert.match(src, /CALCITE_PREFS_CHANGED_EVENT/);
  assert.match(src, /zoomOnScroll=\{wheelMode === "zoom"\}/);
  assert.match(src, /panOnScroll=\{wheelMode === "pan"\}/);
  assert.match(src, /zoomOnDoubleClick=\{false\}/);
  assert.match(src, /panOnDrag=\{spacePanning \? \[0, 1\] : \[1\]\}/);
  assert.match(src, /selectionOnDrag=\{!spacePanning\}/);
  assert.match(src, /panActivationKeyCode=\{null\}/);
  assert.match(src, /data-testid="pf-canvas-context-menu"/);
  assert.match(src, /onPaneContextMenu/);
  assert.match(src, /onNodeContextMenu/);
  assert.match(src, /onEdgeContextMenu/);
  assert.match(src, /event\.key === "Delete" \|\| event\.key === "Backspace"/);

  // P2-1：节点包自动排列后触发 fitViewNonce 适配视口
  assert.match(src, /fitViewNonce/);
  assert.match(src, /rf\.fitView\(\{\s*padding:\s*0\.24,\s*maxZoom:\s*1\.08,\s*duration:\s*220\s*\}\)/);

  // P2-5：移除自定义预制件确认文案对齐
  assert.match(src, /title:\s*"移除自定义预制件"/);
  assert.doesNotMatch(src, /删除 \/ 归档自定义预制件/);
});
