/**
 * Per-Class Node Architecture 单元测试与静态视觉门禁：
 *
 * 覆盖：
 *  1) resolveNodeClass 对全部 12 个一等节点大类的精准映射（含旧图无 nodeClass 字段向后兼容）；
 *  2) NODE_CLASS_REGISTRY 严格隔离非 Agent 字段（禁止 Worktree/快照/参考资料/契约/黑板泄露到非 Agent 大类）；
 *  3) resource 无输入端口 & 无「运行」页签；delivery 无输出端口 & 「最新产出」置首；
 *  4) groupKeyForPrefab 将新内置模板精准归类到现有 6+1 分组；
 *  5) buildFlowGraph 为不同大类生成差异化尺寸、classTag、classCard 元数据；
 *  6) Inspector / NodeIoPane / CalciteFlowNode / CanvasContextMenu / styles.css 静态结构门禁。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readCanvasUnitSources,
  readEditorsAndTerminalUnitSources,
  readInspectorUnitSources,
  readNodeUnitSources,
  readWorkbenchShellSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import { resolve } from "node:path";
import type { NodeClassId, NodeConfig, NodeInstance, Prefab, Topology } from "../types.ts";
import {
  NODE_CLASS_REGISTRY,
  PALETTE_GROUPS,
  getNodeClassSpec,
  groupKeyForPrefab,
  resolveNodeClass,
} from "../lib/node-kind-registry.ts";
import { buildFlowGraph } from "../lib/flow-graph.ts";
import {
  SINGLE_TEXT_MAX_H_DEFAULT,
  SINGLE_TEXT_MAX_H_DELIVERY,
  defaultSizeForNode,
  estimateTextBlockHeight,
} from "../lib/canvas-constants.ts";

const read = (rel: string): string => readFileSync(resolve(import.meta.dirname, "..", rel), "utf8");

const ALL_CLASSES: NodeClassId[] = [
  "resource",
  "trigger",
  "delivery",
  "agent",
  "verifier",
  "media_image",
  "media_video",
  "bundle_ops",
  "knowledge",
  "collection",
  "script",
  "work_terminal",
  "work_browser",
  "flow_loop",
  "gate",
  "chamber",
  "subgraph",
  "wiring",
];

function makeNode(uid: string, primitive: NodeInstance["primitive"], overrides: Partial<NodeConfig> = {}): NodeInstance {
  return { uid, primitive, overrides, lifecycle: "active", execMode: "active" };
}

function makeTopology(nodes: NodeInstance[]): Topology {
  return {
    schemaVersion: 2,
    id: "g_classes",
    name: "Per-Class Test",
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((n) => [n.uid, n])),
    edges: {},
  };
}

test("resolveNodeClass：全部 12 个一等节点大类精准映射（含旧图无 nodeClass 兜底）", () => {
  // 1. 显式 nodeClass 优先
  for (const cls of ALL_CLASSES) {
    assert.equal(resolveNodeClass("worker", { nodeClass: cls }), cls);
  }
  // 2. 按专属配置字段推断（旧图/手动构造兼容）
  assert.equal(resolveNodeClass("worker", { mediaGen: { kind: "image" } }), "media_image");
  assert.equal(resolveNodeClass("worker", { mediaGen: { kind: "game_asset" } }), "media_image");
  assert.equal(resolveNodeClass("worker", { mediaGen: { kind: "video" } }), "media_video");
  assert.equal(resolveNodeClass("script", { bundleOps: { mode: "pack" } }), "bundle_ops");
  assert.equal(resolveNodeClass("script", { knowledge: { storeKind: "mistake_book" } }), "knowledge");
  assert.equal(resolveNodeClass("source", { trigger: { kind: "schedule", enabled: false } }), "trigger");
  // 3. 纯旧图无 nodeClass 时按 primitive / subgraph.mode 推断
  assert.equal(resolveNodeClass("source"), "resource");
  assert.equal(resolveNodeClass("sink"), "delivery");
  assert.equal(resolveNodeClass("worker"), "agent");
  assert.equal(resolveNodeClass("judge"), "verifier");
  assert.equal(resolveNodeClass("script"), "script");
  assert.equal(resolveNodeClass("gate"), "gate");
  assert.equal(resolveNodeClass("subgraph", { subgraph: { mode: "chamber", targetGraphId: "", inputMap: {}, outputMap: {} } }), "chamber");
  assert.equal(resolveNodeClass("subgraph", { subgraph: { targetGraphId: "g2", inputMap: {}, outputMap: {} } }), "subgraph");
});

test("NODE_CLASS_REGISTRY：12 类齐全，且严格禁止 Agent 字段泄露到非 Agent 大类", () => {
  assert.deepEqual(Object.keys(NODE_CLASS_REGISTRY).sort(), [...ALL_CLASSES].sort());

  const FORBIDDEN_AGENT_FIELDS = [
    "workspaceIsolation",
    "snapshotBeforeRun",
    "references",
    "outputContract.mode",
    "blackboardReads",
  ];
  const NON_AGENT_CLASSES: NodeClassId[] = [
    "resource",
    "trigger",
    "delivery",
    "media_image",
    "media_video",
    "bundle_ops",
    "knowledge",
    "gate",
    "chamber",
    "wiring",
  ];

  for (const cls of NON_AGENT_CLASSES) {
    const spec = getNodeClassSpec(cls);
    assert.ok(PALETTE_GROUPS.some((g) => g.key === spec.groupKey), `${cls} 分组必须合法`);
    for (const forbidden of FORBIDDEN_AGENT_FIELDS) {
      assert.equal(
        spec.allowedAdvancedFields.includes(forbidden),
        false,
        `${cls} 严禁允许高级字段 ${forbidden}`,
      );
    }
  }

  // agent 与 verifier 允许完整 Agent 高级字段
  for (const aiCls of ["agent", "verifier"] as const) {
    const spec = getNodeClassSpec(aiCls);
    for (const field of FORBIDDEN_AGENT_FIELDS) {
      assert.ok(spec.allowedAdvancedFields.includes(field), `${aiCls} 应允许高级字段 ${field}`);
    }
  }
});

test("NODE_CLASS_REGISTRY：resource 无输入口无运行页签；delivery 无输出口且最新产出置首", () => {
  const res = getNodeClassSpec("resource");
  assert.equal(res.allowInputPorts, false);
  assert.equal(res.allowOutputPorts, true);
  assert.equal(res.allowBranchOutputRoles, false);
  assert.deepEqual(res.tabs.map((t) => t.id), ["config", "io"]);
  assert.equal(res.tabs.some((t) => t.id === "slots"), false);

  const del = getNodeClassSpec("delivery");
  assert.equal(del.allowInputPorts, true);
  assert.equal(del.allowOutputPorts, false);
  assert.equal(del.allowBranchOutputRoles, false);
  assert.deepEqual(del.tabs.map((t) => t.id), ["slots", "config", "io"]);
  assert.equal(del.tabs[0]?.label, "最新产出");

  // 绘图 / 视频 / 知识库同样不开放 reject/route/error 分支输出角色
  for (const cls of ["media_image", "media_video", "knowledge"] as const) {
    assert.equal(getNodeClassSpec(cls).allowBranchOutputRoles, false);
    assert.equal(getNodeClassSpec(cls).showCodeEditorButton, false);
  }
  assert.equal(getNodeClassSpec("bundle_ops").allowBranchOutputRoles, true);
});

test("groupKeyForPrefab：新内置节点模板准确落入 6+1 既有分组", () => {
  const mk = (id: string, primitive: Prefab["primitive"], defaults: Partial<NodeConfig>): Prefab => ({
    id,
    name: id,
    description: id,
    category: primitive,
    icon: "box",
    primitive,
    version: 1,
    defaults,
    builtin: true,
  });
  assert.equal(groupKeyForPrefab(mk("builtin:media-image", "worker", { nodeClass: "media_image" })), "agents");
  assert.equal(groupKeyForPrefab(mk("builtin:media-video", "worker", { nodeClass: "media_video" })), "agents");
  assert.equal(groupKeyForPrefab(mk("builtin:bundle-pack", "script", { nodeClass: "bundle_ops" })), "control");
  assert.equal(groupKeyForPrefab(mk("builtin:knowledge-rag", "script", { nodeClass: "knowledge" })), "knowledge");
  assert.equal(groupKeyForPrefab(mk("builtin:judge-compare", "judge", { nodeClass: "verifier" })), "judges");
  assert.equal(groupKeyForPrefab(mk("builtin:ai-assistant", "worker", {})), "management");
  assert.equal(groupKeyForPrefab(mk("builtin:commander", "worker", {})), "management");
  assert.equal(groupKeyForPrefab(mk("builtin:assistant-listener", "worker", {})), "triggers");
});

test("buildFlowGraph & defaultSizeForNode：按节点大类生成差异化尺寸、徽标与视觉卡片元数据", () => {
  const topo = makeTopology([
    makeNode("n_img", "worker", {
      label: "海报绘图",
      nodeClass: "media_image",
      mediaGen: { kind: "image", aspectRatio: "16:9", resolution: "2048x2048", count: 4 },
    }),
    makeNode("n_vid", "worker", {
      label: "宣传片",
      nodeClass: "media_video",
      mediaGen: { kind: "video", aspectRatio: "16:9", resolution: "1080p", durationSec: 8, fps: 30 },
    }),
    makeNode("n_sw", "script", {
      label: "路由分流",
      nodeClass: "bundle_ops",
      bundleOps: {
        mode: "switch",
        defaultPortId: "default",
        rules: [{ id: "r1", label: "高优", portId: "fast", matchType: "contains", value: "P0" }],
      },
    }),
    makeNode("n_kn", "script", {
      label: "错题本",
      nodeClass: "knowledge",
      knowledge: {
        storeKind: "mistake_book",
        allowWriteBack: true,
        entries: [{ id: "e1", title: "禁止硬编码路径", content: "..." }],
      },
    }),
    makeNode("n_ver", "judge", {
      label: "对比配额台",
      nodeClass: "verifier",
      verifier: {
        mode: "compare_picker",
        compareView: "side_by_side",
        selectionMode: "single",
        quotaLoop: { enabled: true, targetCount: 5, maxRounds: 8 },
      },
    }),
    makeNode("n_sink", "sink", {
      label: "最终产物",
      sink: { writeFile: true, outputPath: "outputs/final.md", previewMode: "markdown" },
    }),
  ]);

  const built = buildFlowGraph({ topology: topo });
  const byId = Object.fromEntries(built.nodes.map((n) => [n.id, n]));

  assert.equal(byId.n_img!.data.nodeClass, "media_image");
  assert.equal(byId.n_img!.data.classTag, "绘图");
  assert.equal(byId.n_img!.data.showModel, false);
  assert.equal(byId.n_img!.data.classCard?.aspectRatio, "16:9");
  assert.equal(byId.n_img!.data.classCard?.count, 4);

  assert.equal(byId.n_vid!.data.nodeClass, "media_video");
  assert.equal(byId.n_vid!.data.classTag, "视频");
  assert.equal(byId.n_vid!.data.classCard?.durationSec, 8);
  assert.equal(byId.n_vid!.data.classCard?.fps, 30);

  assert.equal(byId.n_sw!.data.nodeClass, "bundle_ops");
  assert.equal(byId.n_sw!.data.classTag, "封包");
  assert.equal(byId.n_sw!.data.classCard?.bundleMode, "switch");
  assert.ok(byId.n_sw!.width < byId.n_vid!.width, "封包路由块应比视频卡更紧致");
  assert.equal(defaultSizeForNode({ primitive: "script", nodeClass: "bundle_ops", bundleMode: "pack" }).height, 100);
  // 异形比例验证：绘图节点按画幅自动拉宽或拉高，交付/对比台显著大于紧凑路由块
  const imgWide = defaultSizeForNode({ primitive: "worker", nodeClass: "media_image", aspectRatio: "16:9" });
  const imgTall = defaultSizeForNode({ primitive: "worker", nodeClass: "media_image", aspectRatio: "9:16" });
  assert.ok(imgWide.width > imgWide.height, "16:9 绘图节点应为横幅形态");
  assert.ok(imgTall.height > imgTall.width, "9:16 绘图节点应为竖屏形态");
  assert.ok(byId.n_sink!.width >= 340 && byId.n_sink!.height >= 260, "交付节点应有充足的完整预览画幅");
  assert.ok(byId.n_ver!.width >= 360, "对比择优台应为宽屏双栏对比桌");

  assert.equal(byId.n_kn!.data.nodeClass, "knowledge");
  assert.equal(byId.n_kn!.data.classTag, "知识库");
  assert.equal(byId.n_kn!.data.classCard?.allowWriteBack, true);
  assert.deepEqual(byId.n_kn!.data.classCard?.knowledgeItems, ["禁止硬编码路径"]);

  assert.equal(byId.n_ver!.data.classTag, "对比台");
  assert.equal(byId.n_ver!.data.showModel, false);
  assert.equal(byId.n_ver!.data.classCard?.quotaEnabled, true);
  assert.equal(byId.n_ver!.data.classCard?.quotaTarget, 5);
  assert.ok(byId.n_ver!.data.classMetaSummary?.includes("配额 5 份 / 最多 8 轮"));

  assert.equal(byId.n_sink!.data.nodeClass, "delivery");
  assert.equal(byId.n_sink!.data.classCard?.writeFile, true);
  assert.equal(byId.n_sink!.data.classCard?.outputPath, "outputs/final.md");
});

test("静态结构门禁：Inspector / NodeIoPane / CalciteFlowNode / CanvasContextMenu / styles.css 完整接入一等节点大类", () => {
  const inspector = readInspectorUnitSources();
  assert.match(inspector, /resolveNodeClass\(selectedNode(?:NonNull)?\.primitive,\s*draft\)/);
  assert.match(inspector, /data-testid="inspector-media-gen-editor"/);
  assert.match(inspector, /data-testid="inspector-bundle-ops-editor"/);
  assert.match(inspector, /data-testid="inspector-knowledge-editor"/);
  assert.match(inspector, /data-testid="inspector-verifier-mode"/);
  assert.match(inspector, /data-testid="inspector-quota-loop"/);
  assert.match(inspector, /data-testid="inspector-delivery-preview"/);
  // C-P2-01：模型单次图像张数上限（MOSS-Image=1）必须在 Inspector 显式提示，禁止静默保留 3。
  assert.match(inspector, /data-testid="media-image-count-cap-hint"/);
  assert.match(inspector, /maxImagesPerRequest/);
  assert.match(inspector, /该模型单次仅支持/);
  assert.match(inspector, /classSpec\.allowedAdvancedFields\.includes\(field\.path\)/);
  assert.doesNotMatch(inspector, /<select[\s>]/i, "Inspector 严禁引入原生 <select>");

  const ioPane = readEditorsAndTerminalUnitSources();
  assert.match(ioPane, /classSpec\.allowInputPorts/);
  assert.match(ioPane, /classSpec\.allowOutputPorts/);
  assert.match(ioPane, /classSpec\.allowBranchOutputRoles/);
  assert.doesNotMatch(ioPane, /<select[\s>]/i, "NodeIoPane 严禁引入原生 <select>");

  const flowNode = readNodeUnitSources();
  assert.match(flowNode, /data-node-class=\{nodeClass\}/);
  assert.match(flowNode, /data-testid="media-image-viewfinder"/);
  assert.match(flowNode, /data-testid="media-video-filmstrip"/);
  assert.match(flowNode, /data-testid="bundle-ops-circuit"/);
  assert.match(flowNode, /data-testid="knowledge-binder"/);
  assert.match(flowNode, /data-testid="verifier-compare-split"/);
  assert.match(flowNode, /data-testid="verifier-quota-pill"/);
  assert.match(flowNode, /data-testid="delivery-tray-footer"/);
  assert.match(flowNode, /calcite-gate-hazard-bar/);
  assert.match(flowNode, /calcite-film-sprockets/);

  const ctxMenu = read("components/CanvasContextMenu.tsx");
  assert.match(ctxMenu, /NON_CODE_EDITOR_CLASSES/);
  assert.match(ctxMenu, /target\.nodeClass !== "resource"/);

  const css = readWorkbenchStylesBundle();
  for (const cls of ["resource", "delivery", "agent", "verifier", "media_image", "media_video", "bundle_ops", "knowledge", "script", "gate", "chamber"]) {
    assert.match(
      css,
      new RegExp(`\\.calcite-node\\[data-node-class="${cls}"\\]`),
      `styles.css 缺少 .calcite-node[data-node-class="${cls}"] 差异化样式`,
    );
  }
});

test("外框包裹全部内容块 + 单纯文本块限高滚动（类似输入总排绝不裸露溢出）", () => {
  // 1. 单个纯文本块随行数增长，但严格封顶于单块上限
  const hShort = estimateTextBlockHeight("一行短文本", 240);
  const hMed = estimateTextBlockHeight("第一行\n第二行\n第三行\n第四行\n第五行\n第六行", 240);
  const hHuge = estimateTextBlockHeight("超长文本".repeat(600), 240);
  assert.ok(hMed > hShort, "中长文本块应随内容增高");
  assert.equal(hHuge, SINGLE_TEXT_MAX_H_DEFAULT, "单个纯文本块必须受限高上限约束");
  assert.equal(
    estimateTextBlockHeight("长报告".repeat(800), 320, { maxHeight: SINGLE_TEXT_MAX_H_DELIVERY }),
    SINGLE_TEXT_MAX_H_DELIVERY,
  );

  // 2. 文本增加 / 知识条目增加 / 交付多图+正文叠加时，节点外框总高随之撑开完整包裹
  const topo = makeTopology([
    makeNode("txt_short", "source", { label: "短文本", source: { mode: "text", defaultContent: "简短提示" } }),
    makeNode("txt_long", "source", {
      label: "长文本",
      source: { mode: "text", defaultContent: Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 段业务说明与上下文要求`).join("\n") },
    }),
    makeNode("kn_1", "script", {
      label: "单条知识",
      nodeClass: "knowledge",
      knowledge: { storeKind: "mistake_book", entries: [{ id: "1", title: "条目1", content: "详情" }] },
    }),
    makeNode("kn_6", "script", {
      label: "多条知识",
      nodeClass: "knowledge",
      knowledge: {
        storeKind: "mistake_book",
        entries: Array.from({ length: 6 }, (_, i) => ({ id: String(i), title: `错题 ${i + 1}`, content: "详细复盘", avoidRule: "禁止硬编码" })),
      },
    }),
    makeNode("sink_imgs", "sink", {
      label: "多图交付",
      sink: { writeFile: true, outputPath: "out.md", previewMode: "markdown" },
    }),
  ]);
  const built = buildFlowGraph({
    topology: topo,
    slotMetaMap: {
      sink_imgs: {
        nodeUid: "sink_imgs",
        entryCount: 1,
        latestEntry: 1,
        latestRecord: {
          entry: 1,
          status: "completed",
          timestamp: Date.now(),
          inputsByEdge: {},
          assurance: "recorded",
          toolTraceIds: [],
          output: {
            content: Array.from({ length: 14 }, (_, i) => `成果总结第 ${i + 1} 行`).join("\n"),
            attachments: [
              { id: "i1", kind: "image", uri: "https://example.com/1.png", mimeType: "image/png", name: "1.png" },
              { id: "i2", kind: "image", uri: "https://example.com/2.png", mimeType: "image/png", name: "2.png" },
              { id: "i3", kind: "image", uri: "https://example.com/3.png", mimeType: "image/png", name: "3.png" },
            ],
          },
        },
      },
    },
  });
  const byId = Object.fromEntries(built.nodes.map((n) => [n.id, n]));
  assert.ok(byId.txt_long!.height > byId.txt_short!.height, "长文本素材外框应随文本行数伸展");
  assert.ok(byId.kn_6!.height > byId.kn_1!.height + 120, "6 条错题本外框应完整包裹全部条目，显著高于 1 条");
  assert.ok(byId.sink_imgs!.height >= 500, "多图画廊 + 长正文交付卡外框总高必须完整囊括所有内部块");

  // 3. DOM 物理防裸露守卫：常规节点采用 minHeight + height: auto，绝不把内容锁死裁切在固定高外框外
  const flowCanvas = readCanvasUnitSources();
  assert.match(flowCanvas, /minHeight:\s*node\.height \+ outBusExtraH/);
  const flowNode = readNodeUnitSources();
  assert.match(flowNode, /height:\s*isManagementNode \|\|/);
  assert.match(flowNode, /maxHeight:\s*nodeClass === "delivery" \? SINGLE_TEXT_MAX_H_DELIVERY : SINGLE_TEXT_MAX_H_DEFAULT/);
});

test("原生视频解析：Source Inspector 暴露开关/间隔/帧数/帧宽，关闭时保持透传语义", () => {
  const inspector = readInspectorUnitSources();
  assert.match(inspector, /inspector-video-parse-config/);
  assert.match(inspector, /inspector-video-parse-enabled/);
  assert.match(inspector, /inspector-video-interval/);
  assert.match(inspector, /inspector-video-max-frames/);
  assert.match(inspector, /inspector-video-frame-width/);
  assert.match(inspector, /原生视频解析 · 内置 FFMPEG/);
  assert.match(inspector, /videoParseConfig\.enabled === true/);
});

test("画布抓手入口与 sink 产物路径提示（可发现性）", () => {
  const flowCanvas = readCanvasUnitSources();
  assert.match(flowCanvas, /data-testid="studio-pan-toggle"/);
  assert.match(flowCanvas, /aria-pressed=\{spacePanning\}/);
  assert.match(flowCanvas, /setSpacePanning\(\(value\) => !value\)/);
  const inspector = readInspectorUnitSources();
  assert.match(inspector, /data-testid="sink-artifact-path-hint"/);
  assert.match(inspector, /\.calcite\/artifacts\/<路径>/);
  const flowNode = readNodeUnitSources();
  assert.match(flowNode, /data-testid="video-poster-preview"/, "视频卡片必须用首帧 poster 铺满，避免内联 video 黑边");
  assert.match(flowNode, /openMediaLightbox\(/, "画布图片/产物必须可单击放大");
  assert.match(flowNode, /openMediaEditor\(/, "图片双击必须打开图片工作室，而不是空白的节点提示词编辑器");
  assert.match(inspector, /openMediaLightbox\(/, "Inspector 缩略图/产物必须可单击放大");
  const app = readWorkbenchShellSources();
  assert.match(app, /calcite:open-media/, "App 必须监听媒体编辑器请求并打开 image/video 标签");
  const lightbox = read("lib/media-preview.ts");
  assert.match(lightbox, /calcite-media-lightbox/);
  assert.match(lightbox, /calcite:open-media/);
  assert.match(lightbox, /Escape/);
  const player = read("components/CroppedVideoPlayer.tsx");
  assert.match(player, /data-testid="cropped-video-player"/);
  assert.match(player, /detectContentCrop/);
  assert.match(player, /mini 内容裁边|裁到内容区域|内容裁边/);
  const editorModal = readEditorsAndTerminalUnitSources();
  assert.match(editorModal, /<CroppedVideoPlayer/);
  assert.match(editorModal, /stage\.addEventListener\("wheel"/, "图片工作室必须支持滚轮缩放");
  assert.match(lightbox, /data-testid", "media-lightbox-stage"/, "放大层必须暴露滚轮交互舞台");
  assert.match(lightbox, /addEventListener\(\s*\n?\s*"wheel"/, "放大层必须支持滚轮缩放");
  assert.match(lightbox, /media-lightbox-zoom/, "放大层必须显示缩放比例并可复位");
  const excalidraw = read("components/ExcalidrawStudioPane.tsx");
  assert.match(excalidraw, /wrap\.addEventListener\("wheel"/, "Excalidraw 画板滚轮必须缩放，不滚动页面");
  assert.match(excalidraw, /zoom: \{ value: next as never \}/);
});

test("治理节点 v0：AI 助手/指挥官卡片徽标与 Inspector skills 配置", () => {
  const flowNode = readNodeUnitSources();
  assert.match(flowNode, /node-authority-badge-/);
  assert.match(
    flowNode,
    /className="calcite-node-header"\s+data-testid=\{isCollapsed \? `flow-node-collapsed-pill-\$\{data\.uid\}` : undefined\}/,
    "折叠态与展开态必须共用同一头部，天然继承治理徽标与会话按钮",
  );
  assert.ok(
    (flowNode.match(/node-authority-badge-/g) ?? []).length >= 1,
    "共用头部必须渲染治理徽标",
  );
  assert.ok(
    (flowNode.match(/assistant-open-thread-/g) ?? []).length >= 1,
    "共用头部必须渲染打开绑定会话按钮",
  );
  assert.match(flowNode, /data\.authorityRole/);
  assert.match(flowNode, /data\.authorityCommanderId/);
  assert.match(flowNode, /management-node-body-/, "管理位必须有独立紧凑卡身");
  assert.match(flowNode, /management-node-status-/, "管理位只展示工作状态");
  assert.match(flowNode, /management-commander-id-/, "指挥官卡必须在状态下方显示编号");
  assert.match(flowNode, /onSpawnChildCommander/, "指挥官快捷栏必须能生成下级指挥官");
  assert.match(flowNode, /onSpawnChildWorker/, "指挥官快捷栏必须能生成工作节点");
  assert.match(flowNode, /case "spawn_worker"/);
  assert.match(flowNode, /case "spawn_child"/);
  const flowGraph = readCanvasUnitSources();
  assert.match(flowGraph, /spawn_child/);
  assert.match(flowNode, /isManagementNode \? "none" : "flex"/, "管理位不得渲染生产正文与产物区块");
  assert.match(flowNode, /case "session"/, "管理位快捷栏必须能直达绑定会话");
  assert.match(flowGraph, /authorityRole === "assistant"/);
  assert.match(flowGraph, /authorityRole === "commander"/);
  assert.match(flowGraph, /管理位只显示身份与工作状态/, "管理位不得被正文/产物自动撑高");
  const markdown = read("components/MarkdownField.tsx");
  assert.match(markdown, /resolveImageSrc/, "Markdown 图片必须支持媒体 resolver");
  assert.match(markdown, /onImageClick/, "Markdown 图片必须支持点击放大");
  assert.match(markdown, /img:\s*\(\{\s*src/, "Markdown 必须自定义 img 渲染");
  assert.match(flowNode, /resolveMarkdownImageSrc/, "节点卡必须把工作区图片解析为带 ticket 的媒体 URL");
  assert.match(flowNode, /resolveWorkspaceMediaUrl/);
  const inspector = readInspectorUnitSources();
  assert.match(inspector, /inspector-authority-editor/);
  assert.match(inspector, /inspector-commander-id/);
  assert.match(inspector, /inspector-commander-level/);
  assert.match(inspector, /inspector-commander-parent/);
  assert.match(inspector, /inspector-commander-color/);
  assert.match(inspector, /inspector-commander-issues/, "指挥链异常必须在属性面板可见");
  assert.match(inspector, /inspector-authority-skill-/);
  assert.match(inspector, /inspector-assistant-thread-id/);
  assert.match(inspector, /inspector-assistant-open-thread/);
  assert.match(inspector, /inspector-assistant-proxy-thread-id/);
  assert.match(inspector, /inspector-assistant-proxy-open-thread/);
  assert.match(inspector, /draft\.authority\?\.role !== "assistant"/, "AI 助手节点必须隐藏提示词编辑器");
  assert.match(inspector, /共同上级（LCA）/);
});

test("集合节点 v1：卡片、Inspector、独立编辑器、拖拽合并与自动集合", () => {
  const flowNode = readNodeUnitSources();
  assert.match(flowNode, /collection-node-body-/);
  assert.match(flowNode, /collection-open-editor-/);
  assert.match(flowNode, /collectionItemDragPayload/);
  const inspector = readInspectorUnitSources();
  assert.match(inspector, /inspector-collection-editor/);
  assert.match(inspector, /inspector-collection-open-editor/);
  assert.match(inspector, /inspector-collection-folder-uri/);
  const editor = read("components/CollectionEditorModal.tsx");
  assert.match(editor, /collection-editor-sync-folder/);
  assert.match(editor, /collection-editor-add-path/);
  assert.match(editor, /collection-editor-extract-item/);
  assert.match(editor, /MOUNT_DRAG_MIME/);
  const canvas = readCanvasUnitSources();
  assert.match(canvas, /mergeNodeIntoCollection/);
  assert.match(canvas, /planCollectionMergeEdges/);
  assert.match(canvas, /archive_node/);
  assert.match(canvas, /collection_auto_/);
  assert.match(canvas, /autoFromProducerUid/);
  assert.match(canvas, /extractCollectionItem/);
});
