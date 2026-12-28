/**
 * @calcite/prefab —— 后端权威节点单元共享规格注册表（SHARED_NODE_SPECS）。
 *
 * 严格约束：
 * - 纯数据与纯函数，零 React / DOM / Node fs 依赖，Runner / CLI / Daemon / Workbench 直接复用；
 * - 覆盖 `@calcite/contract` 全部 `NodeClassId`（15 个大类），几何尺寸直接复用 `./layout-size.ts`；
 * - 所有 `match` 互斥且完备（任意上下文有且仅有一个 `SharedNodeSpec` 命中）；
 * - `meta.accentToken` 仅使用语义 CSS 变量（`var(--...)`），禁止硬编码 hex/rgb 色值。
 */
import {
  resolveNodeClass,
  type NodeClassId,
  type NodePrimitive,
  type PortDataType,
} from "../../contract/src/v2-types.ts";
import type {
  PortSpec,
  SharedNodeCapabilities,
  SharedNodeMatchContext,
  SharedNodeSpec,
} from "../../contract/src/node-unit-spec.ts";
import { defaultNodeSize } from "./layout-size.ts";

const ALL_DROP_TYPES: readonly PortDataType[] = Object.freeze([
  "text",
  "image",
  "video",
  "audio",
  "document",
  "file",
  "json",
  "bundle",
  "any",
]);

const TEXT_DOC_DROP_TYPES: readonly PortDataType[] = Object.freeze([
  "text",
  "document",
  "file",
  "json",
  "any",
]);

const MEDIA_IMAGE_DROP_TYPES: readonly PortDataType[] = Object.freeze([
  "text",
  "image",
  "document",
  "file",
  "bundle",
  "any",
]);

const MEDIA_VIDEO_DROP_TYPES: readonly PortDataType[] = Object.freeze([
  "text",
  "image",
  "video",
  "audio",
  "bundle",
  "any",
]);

const NO_DROP_TYPES: readonly PortDataType[] = Object.freeze([]);

/**
 * 解析匹配上下文对应的唯一 `NodeClassId`（保证 15 个规格互斥且完备）。
 * 当显式配置存在时严格遵循 `@calcite/contract` 的 `resolveNodeClass`；
 * 仅在配置缺失时才使用 `prefabId` 前缀辅助识别专属类型。
 */
function inferKindId(ctx: SharedNodeMatchContext): NodeClassId {
  const cfg = ctx.config;
  const hasExplicitClassSignal = Boolean(
    cfg?.nodeClass ||
      cfg?.wiring ||
      cfg?.trigger ||
      cfg?.workTerminal ||
      cfg?.workBrowser ||
      cfg?.flowLoop ||
      cfg?.collection ||
      cfg?.mediaGen ||
      cfg?.bundleOps ||
      cfg?.knowledge ||
      cfg?.subgraph?.mode === "chamber",
  );
  if (hasExplicitClassSignal) {
    return resolveNodeClass(ctx.primitive, cfg);
  }
  const prefabId = ctx.prefabId ?? "";
  if (prefabId.startsWith("builtin:wiring-")) return "wiring";
  if (prefabId.startsWith("builtin:trigger-")) return "trigger";
  if (prefabId === "builtin:work-terminal") return "work_terminal";
  if (prefabId === "builtin:work-browser") return "work_browser";
  if (prefabId.startsWith("builtin:loop-")) return "flow_loop";
  if (prefabId === "builtin:chamber") return "chamber";
  if (prefabId === "builtin:media-image") return "media_image";
  if (prefabId === "builtin:media-video") return "media_video";
  if (prefabId.startsWith("builtin:bundle-")) return "bundle_ops";
  if (prefabId.startsWith("builtin:knowledge-")) return "knowledge";
  return resolveNodeClass(ctx.primitive, cfg);
}

function sizeGeometry(
  primitive: NodePrimitive,
  kindId: NodeClassId,
  shape: SharedNodeSpec["geometry"]["shape"],
  defaultPorts: readonly PortSpec[],
  compatibleDropTypes: readonly PortDataType[],
): SharedNodeSpec["geometry"] {
  const size = defaultNodeSize({ primitive, nodeClass: kindId });
  return Object.freeze({
    defaultSize: Object.freeze({ width: size.width, height: size.height }),
    minSize: Object.freeze({ width: size.minWidth, height: size.minHeight }),
    shape,
    defaultPorts: Object.freeze(defaultPorts.map((p) => Object.freeze({ ...p }))),
    compatibleDropTypes,
  });
}

function makeSpec(
  spec: Omit<SharedNodeSpec, "match" | "geometry"> & {
    shape: SharedNodeSpec["geometry"]["shape"];
    defaultPorts: readonly PortSpec[];
    compatibleDropTypes: readonly PortDataType[];
  },
): SharedNodeSpec {
  const { shape, defaultPorts, compatibleDropTypes, ...rest } = spec;
  const kindId = rest.kindId;
  return Object.freeze({
    ...rest,
    match: (ctx: SharedNodeMatchContext) => inferKindId(ctx) === kindId,
    meta: Object.freeze({
      ...rest.meta,
      keywords: Object.freeze([...rest.meta.keywords]),
    }),
    geometry: sizeGeometry(
      rest.primitive,
      kindId,
      shape,
      defaultPorts,
      compatibleDropTypes,
    ),
    capabilities: Object.freeze({ ...rest.capabilities }),
  });
}

const NO_AI_CAPS: SharedNodeCapabilities = {
  usesModel: false,
  usesTools: false,
  usesKnowledgeAccess: false,
  usesCliToolKits: false,
  usesMountGrants: false,
  supportsBypass: true,
  supportsInlineRun: true,
};

/**
 * 权威 `SharedNodeSpec` 注册表（覆盖全部 15 个 `NodeClassId`）。
 * 前端 `NODE_UNIT_REGISTRY` / `canvas-constants.ts` 应以此作为唯一纯数据真相源。
 */
export const SHARED_NODE_SPECS: readonly SharedNodeSpec[] = Object.freeze([
  makeSpec({
    kindId: "resource",
    primitive: "source",
    meta: {
      groupKey: "inputs",
      labelKey: "node.kind.resource.label",
      descriptionKey: "node.kind.resource.desc",
      icon: "resource",
      accentToken: "var(--node-accent-resource)",
      keywords: ["source", "input", "resource", "media", "text", "web", "输入", "素材", "资源"],
    },
    shape: "card",
    defaultPorts: [
      { id: "out", label: "输出", dataType: "any", role: "normal" },
    ],
    compatibleDropTypes: NO_DROP_TYPES,
    capabilities: { ...NO_AI_CAPS, supportsBypass: false },
    defaultConfigPatch: () => ({
      nodeClass: "resource",
      toolMode: "none",
      tools: [],
      source: { active: true, supply: "infinite", mode: "goal" },
    }),
  }),
  makeSpec({
    kindId: "trigger",
    primitive: "source",
    meta: {
      groupKey: "triggers",
      labelKey: "node.kind.trigger.label",
      descriptionKey: "node.kind.trigger.desc",
      icon: "trigger",
      accentToken: "var(--node-accent-trigger)",
      keywords: ["trigger", "schedule", "cron", "webhook", "watch", "触发", "定时", "监听"],
    },
    shape: "pill",
    defaultPorts: [
      { id: "payload", label: "触发载荷", dataType: "json", role: "normal" },
    ],
    compatibleDropTypes: NO_DROP_TYPES,
    capabilities: { ...NO_AI_CAPS },
    defaultConfigPatch: () => ({
      nodeClass: "trigger",
      toolMode: "none",
      tools: [],
      source: { active: true, supply: "infinite" },
    }),
  }),
  makeSpec({
    kindId: "collection",
    primitive: "source",
    meta: {
      groupKey: "inputs",
      labelKey: "node.kind.collection.label",
      descriptionKey: "node.kind.collection.desc",
      icon: "folder",
      accentToken: "var(--node-accent-collection)",
      keywords: ["collection", "folder", "album", "basket", "shelf", "集合", "文件夹", "相册", "篮"],
    },
    shape: "folder",
    defaultPorts: [
      { id: "in", label: "收集输入", dataType: "any", role: "optional", optional: true, multiple: true },
      { id: "out", label: "引用集合", dataType: "bundle", role: "normal" },
    ],
    compatibleDropTypes: ALL_DROP_TYPES,
    capabilities: { ...NO_AI_CAPS },
    defaultConfigPatch: () => ({
      nodeClass: "collection",
      toolMode: "none",
      tools: [],
    }),
  }),
  makeSpec({
    kindId: "delivery",
    primitive: "sink",
    meta: {
      groupKey: "outputs",
      labelKey: "node.kind.delivery.label",
      descriptionKey: "node.kind.delivery.desc",
      icon: "delivery",
      accentToken: "var(--node-accent-delivery)",
      keywords: ["sink", "output", "delivery", "preview", "artifact", "输出", "交付", "预览", "产物"],
    },
    shape: "card",
    defaultPorts: [
      { id: "in", label: "输入", dataType: "any", role: "required", multiple: true },
    ],
    compatibleDropTypes: ALL_DROP_TYPES,
    capabilities: { ...NO_AI_CAPS },
    defaultConfigPatch: () => ({
      nodeClass: "delivery",
      toolMode: "none",
      tools: [],
      sink: { outputPath: "output.md", format: "markdown", writeFile: true },
    }),
  }),
  makeSpec({
    kindId: "agent",
    primitive: "worker",
    meta: {
      groupKey: "agents",
      labelKey: "node.kind.agent.label",
      descriptionKey: "node.kind.agent.desc",
      icon: "agent",
      accentToken: "var(--node-accent-agent)",
      keywords: ["agent", "worker", "engineer", "planner", "reader", "ai", "角色", "工位", "助手"],
    },
    shape: "card",
    defaultPorts: [
      { id: "in", label: "输入", dataType: "any", role: "required", multiple: true },
      { id: "out", label: "输出", dataType: "text", role: "normal" },
    ],
    compatibleDropTypes: ALL_DROP_TYPES,
    capabilities: {
      usesModel: true,
      usesTools: true,
      usesKnowledgeAccess: true,
      usesCliToolKits: true,
      usesMountGrants: true,
      supportsBypass: true,
      supportsInlineRun: true,
    },
    defaultConfigPatch: () => ({
      nodeClass: "agent",
      toolMode: "readwrite",
    }),
  }),
  makeSpec({
    kindId: "verifier",
    primitive: "judge",
    meta: {
      groupKey: "judges",
      labelKey: "node.kind.verifier.label",
      descriptionKey: "node.kind.verifier.desc",
      icon: "verifier",
      accentToken: "var(--node-accent-verifier)",
      keywords: ["judge", "verifier", "inspector", "router", "compare", "验收", "评审", "质检", "对比", "路由"],
    },
    shape: "gate",
    defaultPorts: [
      { id: "in", label: "待检产出", dataType: "any", role: "required", multiple: true },
      { id: "pass", label: "通过", dataType: "any", role: "normal" },
      { id: "reject", label: "打回", dataType: "text", role: "reject" },
    ],
    compatibleDropTypes: ALL_DROP_TYPES,
    capabilities: {
      usesModel: true,
      usesTools: true,
      usesKnowledgeAccess: false,
      usesCliToolKits: false,
      usesMountGrants: true,
      supportsBypass: true,
      supportsInlineRun: true,
    },
    defaultConfigPatch: () => ({
      nodeClass: "verifier",
      toolMode: "readonly",
      outputContract: { mode: "verdict", toolName: "judge_decision" },
    }),
  }),
  makeSpec({
    kindId: "media_image",
    primitive: "worker",
    meta: {
      groupKey: "agents",
      labelKey: "node.kind.media_image.label",
      descriptionKey: "node.kind.media_image.desc",
      icon: "media-image",
      accentToken: "var(--node-accent-media-image)",
      keywords: ["image", "draw", "paint", "media", "gen", "绘图", "生图", "图像", "图片"],
    },
    shape: "film",
    defaultPorts: [
      { id: "prompt", label: "画面描述", dataType: "text", role: "required" },
      { id: "ref", label: "参考图", dataType: "image", role: "optional", optional: true, multiple: true },
      { id: "image", label: "成图", dataType: "image", role: "normal" },
    ],
    compatibleDropTypes: MEDIA_IMAGE_DROP_TYPES,
    capabilities: {
      usesModel: true,
      usesTools: false,
      usesKnowledgeAccess: false,
      usesCliToolKits: false,
      usesMountGrants: false,
      supportsBypass: true,
      supportsInlineRun: true,
    },
    defaultConfigPatch: () => ({
      nodeClass: "media_image",
      toolMode: "none",
      tools: [],
      mediaGen: { kind: "image", aspectRatio: "1:1", count: 1 },
    }),
  }),
  makeSpec({
    kindId: "media_video",
    primitive: "worker",
    meta: {
      groupKey: "agents",
      labelKey: "node.kind.media_video.label",
      descriptionKey: "node.kind.media_video.desc",
      icon: "media-video",
      accentToken: "var(--node-accent-media-video)",
      keywords: ["video", "film", "clip", "media", "gen", "视频", "成片", "动画"],
    },
    shape: "film",
    defaultPorts: [
      { id: "prompt", label: "视频描述", dataType: "text", role: "required" },
      { id: "first_frame", label: "首帧", dataType: "image", role: "optional", optional: true },
      { id: "video", label: "成片", dataType: "video", role: "normal" },
    ],
    compatibleDropTypes: MEDIA_VIDEO_DROP_TYPES,
    capabilities: {
      usesModel: true,
      usesTools: false,
      usesKnowledgeAccess: false,
      usesCliToolKits: false,
      usesMountGrants: false,
      supportsBypass: true,
      supportsInlineRun: true,
    },
    defaultConfigPatch: () => ({
      nodeClass: "media_video",
      toolMode: "none",
      tools: [],
      mediaGen: { kind: "video", aspectRatio: "16:9", durationSec: 5 },
    }),
  }),
  makeSpec({
    kindId: "bundle_ops",
    primitive: "script",
    meta: {
      groupKey: "control",
      labelKey: "node.kind.bundle_ops.label",
      descriptionKey: "node.kind.bundle_ops.desc",
      icon: "package",
      accentToken: "var(--node-accent-bundle)",
      keywords: ["bundle", "pack", "unpack", "switch", "split", "封包", "打包", "拆包", "分流"],
    },
    shape: "pill",
    defaultPorts: [
      { id: "in", label: "输入", dataType: "any", role: "required", multiple: true },
      { id: "out", label: "封包输出", dataType: "bundle", role: "normal" },
    ],
    compatibleDropTypes: ALL_DROP_TYPES,
    capabilities: { ...NO_AI_CAPS },
    defaultConfigPatch: () => ({
      nodeClass: "bundle_ops",
      toolMode: "none",
      tools: [],
      bundleOps: { mode: "pack" },
    }),
  }),
  makeSpec({
    kindId: "knowledge",
    primitive: "script",
    meta: {
      groupKey: "knowledge",
      labelKey: "node.kind.knowledge.label",
      descriptionKey: "node.kind.knowledge.desc",
      icon: "knowledge",
      accentToken: "var(--node-accent-knowledge)",
      keywords: ["knowledge", "rag", "memory", "vault", "cabinet", "library", "知识库", "记忆", "文件柜", "检索"],
    },
    shape: "folder",
    defaultPorts: [
      { id: "query", label: "查询（可选）", dataType: "text", role: "optional", optional: true },
      { id: "context", label: "资料索引与摘要", dataType: "text", role: "normal" },
    ],
    compatibleDropTypes: TEXT_DOC_DROP_TYPES,
    capabilities: { ...NO_AI_CAPS },
    defaultConfigPatch: () => ({
      nodeClass: "knowledge",
      toolMode: "none",
      tools: [],
      knowledge: { storeKind: "library", topK: 8 },
    }),
  }),
  makeSpec({
    kindId: "script",
    primitive: "script",
    meta: {
      groupKey: "scripts",
      labelKey: "node.kind.script.label",
      descriptionKey: "node.kind.script.desc",
      icon: "script",
      accentToken: "var(--node-accent-script)",
      keywords: ["script", "tool", "shell", "python", "js", "test", "http", "脚本", "工具", "命令", "测试"],
    },
    shape: "card",
    defaultPorts: [
      { id: "in", label: "输入", dataType: "any", role: "optional", optional: true },
      { id: "out", label: "输出", dataType: "text", role: "normal" },
    ],
    compatibleDropTypes: ALL_DROP_TYPES,
    capabilities: { ...NO_AI_CAPS },
    defaultConfigPatch: () => ({
      nodeClass: "script",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "verdict" },
      script: { command: "npm test", testFramework: "npm_test", timeoutMs: 600_000 },
    }),
  }),
  makeSpec({
    kindId: "gate",
    primitive: "gate",
    meta: {
      groupKey: "control",
      labelKey: "node.kind.gate.label",
      descriptionKey: "node.kind.gate.desc",
      icon: "gate",
      accentToken: "var(--node-accent-gate)",
      keywords: ["gate", "approve", "human", "hitl", "闸门", "审批", "人工", "确认"],
    },
    shape: "gate",
    defaultPorts: [
      { id: "in", label: "待审内容", dataType: "any", role: "required" },
      { id: "approve", label: "批准", dataType: "any", role: "normal" },
      { id: "reject", label: "打回", dataType: "text", role: "reject" },
    ],
    compatibleDropTypes: ALL_DROP_TYPES,
    capabilities: { ...NO_AI_CAPS },
    defaultConfigPatch: () => ({
      nodeClass: "gate",
      toolMode: "none",
      tools: [],
      outputContract: { mode: "verdict" },
      gate: { allowEditPayload: true, options: ["approve", "reject"] },
    }),
  }),
  makeSpec({
    kindId: "chamber",
    primitive: "subgraph",
    meta: {
      groupKey: "control",
      labelKey: "node.kind.chamber.label",
      descriptionKey: "node.kind.chamber.desc",
      icon: "chamber",
      accentToken: "var(--node-accent-chamber)",
      keywords: ["chamber", "chip", "group", "nested", "室", "芯片", "子流程", "组合"],
    },
    shape: "chamber",
    defaultPorts: [
      { id: "in", label: "输入", dataType: "any", role: "optional", optional: true, multiple: true },
      { id: "out", label: "输出", dataType: "any", role: "normal" },
    ],
    compatibleDropTypes: ALL_DROP_TYPES,
    capabilities: { ...NO_AI_CAPS },
    defaultConfigPatch: () => ({
      nodeClass: "chamber",
      toolMode: "none",
      tools: [],
      subgraph: { targetGraphId: "", inputMap: {}, outputMap: {}, mode: "chamber" },
    }),
  }),
  makeSpec({
    kindId: "subgraph",
    primitive: "subgraph",
    meta: {
      groupKey: "control",
      labelKey: "node.kind.subgraph.label",
      descriptionKey: "node.kind.subgraph.desc",
      icon: "subgraph",
      accentToken: "var(--node-accent-subgraph)",
      keywords: ["subgraph", "ref", "subflow", "子图", "引用", "复用"],
    },
    shape: "chamber",
    defaultPorts: [
      { id: "in", label: "输入", dataType: "any", role: "optional", optional: true, multiple: true },
      { id: "out", label: "输出", dataType: "any", role: "normal" },
    ],
    compatibleDropTypes: ALL_DROP_TYPES,
    capabilities: { ...NO_AI_CAPS },
    defaultConfigPatch: () => ({
      nodeClass: "subgraph",
      toolMode: "none",
      tools: [],
      subgraph: { targetGraphId: "", inputMap: {}, outputMap: {} },
    }),
  }),
  makeSpec({
    kindId: "wiring",
    primitive: "script",
    meta: {
      groupKey: "control",
      labelKey: "node.kind.wiring.label",
      descriptionKey: "node.kind.wiring.desc",
      icon: "wiring",
      accentToken: "var(--node-accent-wiring)",
      keywords: ["wiring", "reroute", "hub", "relay", "布线", "线头", "集线器", "传线盒"],
    },
    shape: "wiring",
    defaultPorts: [
      { id: "in", label: "入线", dataType: "any", role: "optional", optional: true },
      { id: "out", label: "出线", dataType: "any", role: "normal" },
    ],
    compatibleDropTypes: ALL_DROP_TYPES,
    capabilities: {
      usesModel: false,
      usesTools: false,
      usesKnowledgeAccess: false,
      usesCliToolKits: false,
      usesMountGrants: false,
      supportsBypass: false,
      supportsInlineRun: false,
    },
    defaultConfigPatch: () => ({
      nodeClass: "wiring",
      toolMode: "none",
      tools: [],
      wiring: { kind: "reroute" },
    }),
  }),
  makeSpec({
    kindId: "work_terminal",
    primitive: "script",
    meta: {
      groupKey: "scripts",
      labelKey: "node.kind.work_terminal.label",
      descriptionKey: "node.kind.work_terminal.desc",
      icon: "terminal",
      accentToken: "var(--node-accent-script)",
      keywords: ["terminal", "process", "daemon", "shell", "server", "工作终端", "进程", "服务", "信号"],
    },
    shape: "card",
    defaultPorts: [
      { id: "in", label: "启动参数", dataType: "any", role: "optional", optional: true, multiple: true },
      { id: "sustained", label: "就绪/维持", dataType: "json", role: "normal" },
      { id: "error", label: "报错信号", dataType: "text", role: "error" },
    ],
    compatibleDropTypes: TEXT_DOC_DROP_TYPES,
    capabilities: { ...NO_AI_CAPS },
    defaultConfigPatch: () => ({
      nodeClass: "work_terminal",
      toolMode: "none",
      tools: [],
      workTerminal: {
        steps: [{ id: "step_1", label: "启动命令", command: "echo ready", longRunning: false }],
        attachToTerminalDock: true,
        stallTimeoutMs: 0,
      },
    }),
  }),
  makeSpec({
    kindId: "work_browser",
    primitive: "script",
    meta: {
      groupKey: "outputs",
      labelKey: "node.kind.work_browser.label",
      descriptionKey: "node.kind.work_browser.desc",
      icon: "globe",
      accentToken: "var(--node-accent-delivery)",
      keywords: ["browser", "webview", "host", "preview", "port", "工作浏览器", "网页", "端口监听", "应用窗"],
    },
    shape: "card",
    defaultPorts: [
      { id: "files", label: "网页文件", dataType: "file", role: "optional", optional: true, multiple: true },
      { id: "url", label: "地址/端口", dataType: "any", role: "optional", optional: true },
      { id: "ready", label: "就绪状态", dataType: "json", role: "normal" },
      { id: "console_errors", label: "控制台报错", dataType: "text", role: "error" },
    ],
    compatibleDropTypes: ALL_DROP_TYPES,
    capabilities: { ...NO_AI_CAPS },
    defaultConfigPatch: () => ({
      nodeClass: "work_browser",
      toolMode: "none",
      tools: [],
      workBrowser: {
        displayMode: "dock_tab",
        sourceMode: "port_watch",
        lifecycleMode: "live_host",
        watchPort: 3000,
        watchPath: "/",
        autoReload: true,
        cookiePolicy: "session",
        enableAppBridge: false,
      },
    }),
  }),
  makeSpec({
    kindId: "flow_loop",
    primitive: "script",
    meta: {
      groupKey: "control",
      labelKey: "node.kind.flow_loop.label",
      descriptionKey: "node.kind.flow_loop.desc",
      icon: "repeat",
      accentToken: "var(--node-accent-gate)",
      keywords: ["loop", "return", "goback", "iterate", "循环", "回环", "迭代", "控制流"],
    },
    shape: "card",
    defaultPorts: [
      { id: "in", label: "输入", dataType: "any", role: "required" },
      { id: "body", label: "循环体", dataType: "any", role: "route", routeKey: "body" },
      { id: "done", label: "循环结束", dataType: "any", role: "route", routeKey: "done" },
    ],
    compatibleDropTypes: ALL_DROP_TYPES,
    capabilities: { ...NO_AI_CAPS },
    defaultConfigPatch: () => ({
      nodeClass: "flow_loop",
      toolMode: "none",
      tools: [],
      flowLoop: {
        role: "driver",
        mode: "count",
        count: 3,
        maxIterations: 100,
        cooldownMs: 0,
        collectMode: "array_json",
      },
    }),
  }),
]);

const SHARED_NODE_SPEC_MAP = new Map<NodeClassId, SharedNodeSpec>(
  SHARED_NODE_SPECS.map((spec) => [spec.kindId, spec]),
);

/** 按 `NodeClassId` 读取唯一共享规格。 */
export function getSharedNodeSpec(kindId: NodeClassId): SharedNodeSpec {
  const spec = SHARED_NODE_SPEC_MAP.get(kindId);
  if (!spec) {
    throw new Error(`Unknown NodeClassId in SHARED_NODE_SPECS: ${String(kindId)}`);
  }
  return spec;
}

/**
 * 按上下文匹配唯一 `SharedNodeSpec`（发现多重命中立即 fail-loud 抛错）。
 */
export function matchSharedNodeSpec(ctx: SharedNodeMatchContext): SharedNodeSpec {
  const matches = SHARED_NODE_SPECS.filter((spec) => spec.match(ctx));
  if (matches.length === 0) {
    throw new Error(
      `No SharedNodeSpec matched context (primitive=${ctx.primitive}, prefabId=${ctx.prefabId ?? ""})`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Multiple SharedNodeSpecs matched context (primitive=${ctx.primitive}, prefabId=${ctx.prefabId ?? ""}): ${matches.map((m) => m.kindId).join(", ")}`,
    );
  }
  return matches[0]!;
}
