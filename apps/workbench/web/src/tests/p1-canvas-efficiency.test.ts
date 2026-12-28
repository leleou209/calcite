/**
 * Track P1-A · 画布高频交互（Ctrl+K 命令面板 / 双击空画布创建 / 拖线放空地兼容推荐 / Ctrl+B 旁路切换）
 * 单元测试与静态规范门禁（Node 原生 node:test + node:assert/strict）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readCanvasUnitSources,
  readEnvBrowserSpecialistsUnitSources,
  readKnowledgeAndResourcesUnitSources,
  readNodeUnitSources,
  readToolsUnitSources,
  readWorkbenchShellSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import { resolve } from "node:path";
import ts from "typescript";
import type { PortDataType, Prefab } from "../types.ts";
import type { LocaleId } from "../lib/i18n.ts";
import type {
  CanvasCommandItem,
  CommandPaletteFilteredResult,
  CommandPaletteNodeSummary,
} from "../components/CanvasCommandPalette.tsx";
import type { RecommendPrefabsForWireDropParams } from "../components/WireDropQuickMenu.tsx";

const webRoot = resolve(import.meta.dirname, "..");
const readWeb = (rel: string): string => readFileSync(resolve(webRoot, rel), "utf8");

function transpileSlice<T>(source: string, startMarker: string, endMarker: string): T {
  const startIdx = source.indexOf(startMarker);
  const endIdx = source.indexOf(endMarker, startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, `无法定位纯逻辑切片: ${startMarker} .. ${endMarker}`);
  const slice = source.slice(startIdx, endIdx);
  const transpiled = ts.transpileModule(slice, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      strict: true,
    },
  });
  const exportsObj: Record<string, unknown> = {};
  const fn = new Function("exports", transpiled.outputText);
  fn(exportsObj);
  return exportsObj as unknown as T;
}

const cmdPaletteSrc = readWeb("components/CanvasCommandPalette.tsx");
const wireDropSrc = readWeb("components/WireDropQuickMenu.tsx");
const flowCanvasSrc = readCanvasUnitSources();
const flowNodeSrc = readNodeUnitSources();
const flowGraphSrc = readCanvasUnitSources();
const appSrc = readWorkbenchShellSources();
const browserDockSrc = readEnvBrowserSpecialistsUnitSources();
const resourceDrawerSrc = readKnowledgeAndResourcesUnitSources();
const toolsMcpSrc = readToolsUnitSources();
const p1CssSrc = readWeb("styles/p1-canvas-efficiency.css");
const mainSrc = readWeb("main.tsx");

const cmdHelpers = transpileSlice<{
  DEFAULT_CANVAS_COMMANDS: readonly CanvasCommandItem[];
  POPULAR_PREFAB_ORDER: readonly string[];
  getPrefabQuickPriority: (prefabId: string) => number;
  filterCommandPaletteItems: (
    query: string,
    prefabs: readonly Prefab[],
    nodes: readonly CommandPaletteNodeSummary[],
    commands: readonly CanvasCommandItem[],
    locale?: LocaleId,
  ) => CommandPaletteFilteredResult;
}>(
  cmdPaletteSrc,
  "// ── Pure Command Palette Filter Helper ──",
  "// ── End Pure Command Palette Filter Helper ──",
);

const wireHelpers = transpileSlice<{
  recommendPrefabsForWireDrop: (params: RecommendPrefabsForWireDropParams) => Prefab[];
}>(
  wireDropSrc,
  "// ── Pure Wire-Drop Recommendation Helper ──",
  "// ── End Pure Wire-Drop Recommendation Helper ──",
);

function makePrefab(partial: Partial<Prefab> & Pick<Prefab, "id" | "name" | "primitive">): Prefab {
  return {
    description: "",
    category: "general",
    icon: "box",
    version: 1,
    defaults: {},
    ...partial,
  };
}

const SAMPLE_PREFABS: Prefab[] = [
  makePrefab({
    id: "builtin:source-text",
    name: "文本片段",
    description: "提供纯文本或代码片段输入",
    primitive: "source",
    canonical: { nameEn: "Text Snippet", descriptionEn: "Read-only text input" },
    annotation: { tags: ["text", "input"] },
  }),
  makePrefab({
    id: "builtin:source-web",
    name: "网页素材",
    description: "抓取实时网页正文与截图",
    primitive: "source",
    icon: "globe",
    defaults: { source: { mode: "web", web: { url: "" } } },
    canonical: { nameEn: "Web Source", descriptionEn: "Fetch live web page" },
    annotation: { tags: ["web", "browser", "url"] },
  }),
  makePrefab({
    id: "builtin:source-media",
    name: "图片 / 媒体输入",
    description: "引入参考图片素材",
    primitive: "source",
    defaults: { source: { mode: "media" } },
    canonical: { nameEn: "Image / Media Input", descriptionEn: "Inject image media" },
  }),
  makePrefab({
    id: "builtin:source-document",
    name: "文档 / 数据文件",
    description: "引入结构化文档",
    primitive: "source",
    canonical: { nameEn: "Document / Data File", descriptionEn: "Structured doc file" },
  }),
  makePrefab({
    id: "builtin:agent",
    name: "通用 AI 角色",
    description: "可执行读写任务的通用助手",
    primitive: "worker",
    canonical: { nameEn: "General Agent", descriptionEn: "General-purpose AI agent" },
    annotation: { tags: ["llm", "assistant"] },
  }),
  makePrefab({
    id: "builtin:engineer",
    name: "代码工程师",
    description: "负责编写与修复代码",
    primitive: "worker",
    canonical: { nameEn: "Code Engineer", descriptionEn: "Writes and tests code" },
    annotation: { tags: ["code", "dev"] },
  }),
  makePrefab({
    id: "builtin:planner",
    name: "任务规划师",
    description: "拆解需求与计划",
    primitive: "worker",
    canonical: { nameEn: "Planner", descriptionEn: "Breaks goals into plans" },
  }),
  makePrefab({
    id: "builtin:media-image",
    name: "AI 绘图节点",
    description: "参数化生成图像",
    primitive: "worker",
    defaults: { nodeClass: "media_image", mediaGen: { kind: "image" } },
    canonical: { nameEn: "Image Generator", descriptionEn: "Generate images from prompt" },
    annotation: { tags: ["draw", "poster"] },
  }),
  makePrefab({
    id: "builtin:judge-compare",
    name: "对比择优台",
    description: "多图并排对比选优",
    primitive: "judge",
    defaults: { nodeClass: "verifier", verifier: { mode: "compare_picker" } },
    canonical: { nameEn: "Compare & Pick Verifier", descriptionEn: "Side-by-side image picker" },
  }),
  makePrefab({
    id: "builtin:inspector",
    name: "质检验收员",
    description: "结构化验收并判定 PASS/REJECT",
    primitive: "judge",
    defaults: { nodeClass: "verifier" },
    canonical: { nameEn: "Inspector", descriptionEn: "Structured verifier" },
  }),
  makePrefab({
    id: "builtin:script-js",
    name: "JavaScript 脚本",
    description: "运行自定义 JS/TS 转换函数",
    primitive: "script",
    canonical: { nameEn: "JavaScript Script", descriptionEn: "Run JS/TS functions" },
  }),
  makePrefab({
    id: "builtin:knowledge-rag",
    name: "RAG 知识库",
    description: "文档向量与关键词检索",
    primitive: "worker",
    defaults: { nodeClass: "knowledge", knowledge: { storeKind: "rag" } },
    canonical: { nameEn: "RAG Knowledge Base", descriptionEn: "Retrieve top-K chunks" },
  }),
  makePrefab({
    id: "builtin:bundle-pack",
    name: "封包打包器",
    description: "将多路输入打包为集合",
    primitive: "script",
    defaults: { nodeClass: "bundle_ops", bundleOps: { mode: "pack" } },
    canonical: { nameEn: "Bundle Packer", descriptionEn: "Combine inputs into bundles" },
  }),
  makePrefab({
    id: "builtin:sink-preview",
    name: "画布预览卡",
    description: "在画布内即时预览图片与 Markdown",
    primitive: "sink",
    canonical: { nameEn: "Canvas Preview", descriptionEn: "Preview output on canvas" },
  }),
  makePrefab({
    id: "builtin:sink-artifact",
    name: "产物落盘",
    description: "原子写入工作区文件",
    primitive: "sink",
    canonical: { nameEn: "Artifact Output", descriptionEn: "Write versioned workspace files" },
  }),
  makePrefab({
    id: "builtin:wiring-reroute",
    name: "线头过线点",
    description: "布线拐点与 1 进 N 出扇出",
    primitive: "script",
    defaults: { nodeClass: "wiring", wiring: { kind: "reroute" } },
    canonical: { nameEn: "Reroute Dot", descriptionEn: "Pure wiring bend and fan-out" },
  }),
  makePrefab({
    id: "builtin:wiring-relay-in",
    name: "无线收线盒",
    description: "将多路信号无线发送至同组出线盒",
    primitive: "script",
    defaults: { nodeClass: "wiring", wiring: { kind: "relay_in" } },
    canonical: { nameEn: "Relay Receiver", descriptionEn: "Wireless relay input box" },
  }),
  makePrefab({
    id: "builtin:wiring-relay-out",
    name: "无线出线盒",
    description: "从同组收线盒引出无线信号",
    primitive: "script",
    defaults: { nodeClass: "wiring", wiring: { kind: "relay_out" } },
    canonical: { nameEn: "Relay Sender", descriptionEn: "Wireless relay output box" },
  }),
  makePrefab({
    id: "ws:archived-old",
    name: "已归档旧节点",
    description: "不应出现在推荐中",
    primitive: "worker",
    archived: true,
    canonical: { nameEn: "Archived Node", descriptionEn: "Should not appear" },
  }),
  makePrefab({
    id: "ws:sample-pack",
    name: "多节点模板包",
    description: "组合包",
    primitive: "worker",
    assetKind: "pack",
    canonical: { nameEn: "Sample Pack", descriptionEn: "Multi-node template pack" },
  }),
];

const SAMPLE_NODES: CommandPaletteNodeSummary[] = [
  { uid: "n_writer_1", label: "主文案撰稿", nodeClass: "agent", execMode: "active" },
  { uid: "n_img_2", label: "海报生图", nodeClass: "media_image", execMode: "bypass" },
  { uid: "n_check_3", label: "最终验收", nodeClass: "verifier", execMode: "active" },
];

// ── 1. filterCommandPaletteItems unit tests ────────────────────────────────

test("P1-A filterCommandPaletteItems：支持中文名称、英文 canonical.nameEn、标签与归档过滤", () => {
  const emptyRes = cmdHelpers.filterCommandPaletteItems(
    "",
    SAMPLE_PREFABS,
    SAMPLE_NODES,
    cmdHelpers.DEFAULT_CANVAS_COMMANDS,
    "zh-CN",
  );
  assert.ok(emptyRes.prefabs.every((p) => !p.archived), "必须过滤 archived 预制件");
  assert.equal(emptyRes.nodes.length, 3);
  assert.ok(emptyRes.commands.length >= 6, "应包含基础与 UX V2 快捷命令");

  // 中文搜索
  const zhRes = cmdHelpers.filterCommandPaletteItems(
    "代码工程师",
    SAMPLE_PREFABS,
    SAMPLE_NODES,
    cmdHelpers.DEFAULT_CANVAS_COMMANDS,
    "zh-CN",
  );
  assert.equal(zhRes.prefabs[0]?.id, "builtin:engineer");

  // 英文 canonical.nameEn 搜索（即便当前界面为中文也应精准命中）
  const enRes = cmdHelpers.filterCommandPaletteItems(
    "Image Generator",
    SAMPLE_PREFABS,
    SAMPLE_NODES,
    cmdHelpers.DEFAULT_CANVAS_COMMANDS,
    "zh-CN",
  );
  assert.equal(enRes.prefabs[0]?.id, "builtin:media-image");

  // 英文界面下按标签与 ID 搜索
  const tagRes = cmdHelpers.filterCommandPaletteItems(
    "browser",
    SAMPLE_PREFABS,
    SAMPLE_NODES,
    cmdHelpers.DEFAULT_CANVAS_COMMANDS,
    "en-US",
  );
  assert.ok(tagRes.prefabs.some((p) => p.id === "builtin:source-web"), "应通过 tags 命中 Web Source");
  assert.ok(tagRes.commands.some((c) => c.id === "toggle_browser"), "应同时命中 toggle_browser 快捷命令");
});

test("P1-A filterCommandPaletteItems：支持画布节点跳转（含旁路状态）与双语快捷命令检索", () => {
  const nodeRes = cmdHelpers.filterCommandPaletteItems(
    "海报",
    SAMPLE_PREFABS,
    SAMPLE_NODES,
    cmdHelpers.DEFAULT_CANVAS_COMMANDS,
    "zh-CN",
  );
  assert.equal(nodeRes.nodes.length, 1);
  assert.equal(nodeRes.nodes[0]?.uid, "n_img_2");

  const bypassRes = cmdHelpers.filterCommandPaletteItems(
    "bypass",
    SAMPLE_PREFABS,
    SAMPLE_NODES,
    cmdHelpers.DEFAULT_CANVAS_COMMANDS,
    "en-US",
  );
  assert.equal(bypassRes.nodes.length, 1);
  assert.equal(bypassRes.nodes[0]?.uid, "n_img_2");

  const cmdZh = cmdHelpers.filterCommandPaletteItems(
    "一键自动排版",
    SAMPLE_PREFABS,
    SAMPLE_NODES,
    cmdHelpers.DEFAULT_CANVAS_COMMANDS,
    "zh-CN",
  );
  assert.equal(cmdZh.commands[0]?.id, "auto_layout");

  const cmdEn = cmdHelpers.filterCommandPaletteItems(
    "snapshot",
    SAMPLE_PREFABS,
    SAMPLE_NODES,
    cmdHelpers.DEFAULT_CANVAS_COMMANDS,
    "en-US",
  );
  assert.equal(cmdEn.commands[0]?.id, "save_snapshot");
});

// ── 2. recommendPrefabsForWireDrop unit tests ──────────────────────────────

test("P1-A recommendPrefabsForWireDrop：图片输出口拖出优先推荐生图/对比/预览/线头/收线盒并排除纯输入源", () => {
  const recs = wireHelpers.recommendPrefabsForWireDrop({
    fromHandleType: "source",
    portDataType: "image",
    prefabs: SAMPLE_PREFABS,
    locale: "zh-CN",
  });
  const topIds = recs.slice(0, 10).map((p) => p.id);
  assert.equal(topIds[0], "builtin:media-image", "image 输出首选应包含绘图节点");
  assert.ok(topIds.includes("builtin:judge-compare"), "image 输出应推荐对比择优台");
  assert.ok(topIds.includes("builtin:sink-preview"), "image 输出应推荐画布预览卡");
  assert.ok(topIds.includes("builtin:wiring-reroute"), "image 输出应推荐线头过线点");
  assert.ok(topIds.includes("builtin:wiring-relay-in"), "image 输出应推荐无线收线盒");
  assert.ok(!recs.some((p) => p.id === "builtin:source-text"), "输出拖出无搜索词时不应推荐纯输入源");
  assert.ok(!recs.some((p) => p.id === "builtin:wiring-relay-out"), "输出拖出不应推荐无输入端的无线出线盒");
  assert.ok(!recs.some((p) => p.assetKind === "pack"), "拖线菜单不应返回多节点包");
  assert.ok(!recs.some((p) => p.archived), "拖线菜单不应返回已归档预制件");
});

test("P1-A recommendPrefabsForWireDrop：文本输出口拖出优先推荐 Agent/脚本/预览/布线", () => {
  const recs = wireHelpers.recommendPrefabsForWireDrop({
    fromHandleType: "source",
    portDataType: "text",
    prefabs: SAMPLE_PREFABS,
    locale: "en-US",
  });
  const topIds = recs.slice(0, 10).map((p) => p.id);
  assert.equal(topIds[0], "builtin:agent");
  assert.ok(topIds.includes("builtin:engineer"));
  assert.ok(topIds.includes("builtin:script-js"));
  assert.ok(topIds.includes("builtin:wiring-reroute"));
  assert.ok(topIds.includes("builtin:wiring-relay-in"));
  assert.ok(topIds.includes("builtin:knowledge-rag"));
});

test("P1-A recommendPrefabsForWireDrop：输入口拖出优先推荐上游素材源（含 source-web）与无线出线盒", () => {
  const recs = wireHelpers.recommendPrefabsForWireDrop({
    fromHandleType: "target",
    portDataType: "text" as PortDataType,
    prefabs: SAMPLE_PREFABS,
    locale: "zh-CN",
  });
  const topIds = recs.slice(0, 8).map((p) => p.id);
  assert.ok(topIds.includes("builtin:source-text"), "输入口拖出应推荐文本输入");
  assert.ok(topIds.includes("builtin:source-web"), "输入口拖出应推荐网页素材 source-web");
  assert.ok(topIds.includes("builtin:source-media"), "输入口拖出应推荐媒体素材");
  assert.ok(topIds.includes("builtin:wiring-relay-out"), "输入口拖出应推荐无线出线盒 relay-out");
  assert.ok(topIds.includes("builtin:wiring-reroute"), "输入口拖出应推荐线头");
  assert.ok(!recs.some((p) => p.id === "builtin:sink-artifact"), "输入口拖出无搜索词时不应推荐纯交付落盘节点");
  assert.ok(!recs.some((p) => p.id === "builtin:wiring-relay-in"), "输入口拖出不应推荐无输出端的收线盒");
});

test("P1-A recommendPrefabsForWireDrop：支持中英文实时搜索过滤", () => {
  const webRes = wireHelpers.recommendPrefabsForWireDrop({
    fromHandleType: "target",
    portDataType: "any",
    prefabs: SAMPLE_PREFABS,
    query: "web",
    locale: "en-US",
  });
  assert.equal(webRes[0]?.id, "builtin:source-web");

  const relayRes = wireHelpers.recommendPrefabsForWireDrop({
    fromHandleType: "source",
    portDataType: "image",
    prefabs: SAMPLE_PREFABS,
    query: "收线盒",
    locale: "zh-CN",
  });
  assert.equal(relayRes[0]?.id, "builtin:wiring-relay-in");
});

// ── 3. Static gates ────────────────────────────────────────────────────────

test("P1-A 静态门禁：零原生 <select>、IME 安全、双语本地化、独立样式挂载与零硬编码纯白", () => {
  for (const [name, src] of [
    ["CanvasCommandPalette.tsx", cmdPaletteSrc],
    ["WireDropQuickMenu.tsx", wireDropSrc],
    ["FlowCanvas.tsx", flowCanvasSrc],
  ] as const) {
    assert.doesNotMatch(src, /<select[\s>]/i, `${name} 严禁出现原生 <select>`);
  }

  // CommandPalette & WireDropQuickMenu 必要契约与 IME 防误触
  assert.match(cmdPaletteSrc, /data-testid="canvas-command-palette"/);
  assert.match(cmdPaletteSrc, /isComposing/);
  assert.match(cmdPaletteSrc, /useLocale\(/);
  assert.match(cmdPaletteSrc, /pickLocale\(/);
  assert.match(cmdPaletteSrc, /localizePrefab\(/);

  assert.match(wireDropSrc, /data-testid="wire-drop-quick-menu"/);
  assert.match(wireDropSrc, /isComposing/);
  assert.match(wireDropSrc, /useLocale\(/);
  assert.match(wireDropSrc, /pickLocale\(/);
  assert.match(wireDropSrc, /localizePrefab\(/);

  // FlowCanvas 完整接线校验
  assert.match(flowCanvasSrc, /import\s*\{[\s\S]*CanvasCommandPalette[\s\S]*\}\s*from\s*"(?:\.\/|\.\.\/\.\.\/\.\.\/components\/)CanvasCommandPalette\.tsx"/);
  assert.match(flowCanvasSrc, /import\s*\{[\s\S]*WireDropQuickMenu[\s\S]*\}\s*from\s*"(?:\.\/|\.\.\/\.\.\/\.\.\/components\/)WireDropQuickMenu\.tsx"/);
  assert.match(flowCanvasSrc, /matchesShortcut\(event,\s*"global\.commandPalette"\)/, "FlowCanvas 必须通过 shortcuts-registry 接入 Ctrl+K / Cmd+K");
  assert.match(flowCanvasSrc, /matchesShortcut\(event,\s*"node\.toggleBypass"\)/, "FlowCanvas 必须通过 shortcuts-registry 接入 Ctrl+B 旁路快捷键");
  assert.match(flowCanvasSrc, /op:\s*"set_node_exec_mode"/, "Ctrl+B 必须通过 set_node_exec_mode 切换节点旁路态");
  assert.match(flowCanvasSrc, /event\.detail === 2/, "FlowCanvas 必须支持双击空白画布打开命令面板");
  assert.match(flowCanvasSrc, /<CanvasCommandPalette/);
  assert.match(flowCanvasSrc, /<WireDropQuickMenu/);
  assert.match(flowCanvasSrc, /pickLocale\(locale,\s*"添加节点",\s*"Add Node"\)/);
  assert.match(flowCanvasSrc, /pickLocale\(locale,\s*"一键排版",\s*"Auto Layout"\)/);

  // main.tsx 必须导入独立样式表
  assert.match(mainSrc, /import\s+"\.\/styles\/p1-canvas-efficiency\.css";/);

  // 独立 CSS 严禁硬编码白底/黑底，必须使用语义 Token 并覆盖暗色/极客/玻璃态
  assert.doesNotMatch(p1CssSrc, /#(?:fff|ffffff|f8fafc|000|000000|111|111111)\b/i, "p1-canvas-efficiency.css 严禁硬编码纯白/纯黑");
  assert.match(p1CssSrc, /var\(--surface-1\)/);
  assert.match(p1CssSrc, /var\(--surface-2\)/);
  assert.match(p1CssSrc, /var\(--text-1\)/);
  assert.match(p1CssSrc, /var\(--border/);
  assert.match(p1CssSrc, /\[data-color-scheme="dark"\]/);
  assert.match(p1CssSrc, /\[data-ui-style="sharp"\]/);
  assert.match(p1CssSrc, /\[data-ui-style="glass"\]/);
});

test("P1-A 回归防线：空画布双击、节点旁路持久化视觉、Ctrl+B 零选中切浏览器与 QA 体验收口", () => {
  // U1-1：双击空画布打开快速创建面板（禁用 ReactFlow 双击缩放 + onPaneClick detail===2 + onDoubleClick 兜底且排除节点）
  assert.match(flowCanvasSrc, /zoomOnDoubleClick=\{false\}/, "FlowCanvas 必须禁用 ReactFlow 默认双击缩放");
  assert.match(flowCanvasSrc, /onPaneClick=\{\(event\)/, "FlowCanvas 必须监听 onPaneClick");
  assert.match(flowCanvasSrc, /event\.detail === 2/, "onPaneClick 必须检测 event.detail === 2");
  assert.match(flowCanvasSrc, /onDoubleClick=\{\(event\)/, "FlowCanvas 必须具备空画布 onDoubleClick 兜底");
  assert.match(flowCanvasSrc, /!targetEl\.closest\([\s\S]*\.react-flow__node/, "双击空画布不得误触发已有节点");

  // U1-2：旁路节点（Ctrl+B）持久可视化（is-bypassed + data-bypassed + node-bypass-badge + 虚线淡化样式）
  assert.match(flowGraphSrc, /execMode\?:\s*ExecMode/, "FlowNodeData 必须声明 execMode");
  assert.match(flowGraphSrc, /execMode === "bypass" \? "is-bypassed" : ""/, "buildFlowGraph 必须传递 is-bypassed 类名");
  assert.match(flowNodeSrc, /isBypassed\s*\?\s*"is-bypassed"\s*:\s*""/, "CalciteFlowNode 必须附加 is-bypassed 类名");
  assert.match(flowNodeSrc, /data-bypassed=\{isBypassed \? "true" : undefined\}/, "CalciteFlowNode 必须设置 data-bypassed 属性");
  assert.match(flowNodeSrc, /data-testid="node-bypass-badge"/, "CalciteFlowNode 必须渲染持久旁路徽章");
  assert.match(flowNodeSrc, /pickLocale\(locale,\s*"已旁路",\s*"Bypassed"\)/, "旁路徽章必须支持中英双语");
  assert.match(p1CssSrc, /\.is-bypassed[\s\S]*opacity:\s*0\.58/, "p1-canvas-efficiency.css 必须降低旁路节点不透明度");
  assert.match(p1CssSrc, /\.is-bypassed[\s\S]*border-style:\s*dashed\s*!important/, "p1-canvas-efficiency.css 必须为旁路节点设置虚线边框");
  assert.match(p1CssSrc, /\.calcite-node-bypass-badge/, "p1-canvas-efficiency.css 必须定义旁路徽章样式");

  // U1-3：命令面板仍支持切换 BrowserDock；画布 Ctrl+B 无选中节点时放行给全局左栏收放（Wave UX-3）
  assert.match(flowCanvasSrc, /calcite:toggle-browser-dock/, "命令面板仍须支持派发 calcite:toggle-browser-dock");
  assert.match(appSrc, /addEventListener\("calcite:toggle-browser-dock"/, "App.tsx 必须监听 calcite:toggle-browser-dock 切换浏览器侧栏");

  // U2-1..U2-6：输入焦点保护、节点跳转选中、浏览器错误人性化、资源抽屉按钮不折行、底栏钳位留白、命令面板防悬停劫持
  assert.match(flowCanvasSrc, /\.cmd-palette-input/, "Ctrl+K 必须放行普通输入框，仅允许 .cmd-palette-input 内收起");
  assert.match(flowCanvasSrc, /const focusNodeInViewport[\s\S]*interactionStore\.selectNode\(uid\)[\s\S]*setNodes\(/, "Ctrl+K 跳转节点时必须同步选中画布节点");
  assert.match(browserDockSrc, /export function humanizePreviewError/, "BrowserDock 必须导出错误人性化函数");
  assert.match(browserDockSrc, /无法连接到目标地址（连接被拒绝或网络不可达）/, "BrowserDock 必须包含中文断连提示");
  assert.match(browserDockSrc, /Could not connect to target URL \(connection refused or unreachable\)/, "BrowserDock 必须包含英文断连提示");
  const allCssSrc = readWorkbenchStylesBundle();
  assert.match(resourceDrawerSrc.includes(".resource-toolbar .seg-btn") ? resourceDrawerSrc : allCssSrc, /resource-toolbar \.seg-btn[\s\S]*white-space:\s*nowrap[\s\S]*flex-shrink:\s*0/, "ResourceDrawer 视图切换按钮必须禁止换行压缩");
  assert.match(wireDropSrc, /BOTTOM_CLEARANCE\s*=\s*56/, "WireDropQuickMenu 底部钳位必须保留 56px 避开状态栏");
  assert.doesNotMatch(cmdPaletteSrc, /onMouseEnter=\{\(\) => setActiveIndex/, "CanvasCommandPalette 不得用 onMouseEnter 在打开瞬间被静止光标劫持高亮");
  assert.match(cmdPaletteSrc, /onMouseMove=\{\(event\) => handleItemMouseMove/, "CanvasCommandPalette 必须仅在真实指针移动时更新高亮项");

  // Pi-QA-2 U2-3：桌面操控安全护栏急停徽章、恢复按钮与顶栏状态同步
  assert.match(toolsMcpSrc, /已急停 · 已拦截全部键鼠/, "ToolsMcpMenu 急停态必须展示内联红色状态徽章");
  assert.match(toolsMcpSrc, /恢复桌面操控/, "ToolsMcpMenu 急停态必须切换为恢复桌面操控按钮");
  assert.match(toolsMcpSrc, /Resume Desktop Control/, "ToolsMcpMenu 恢复按钮必须包含英文文案");
  assert.match(toolsMcpSrc, /calcite:desktop-status-changed/, "ToolsMcpMenu 必须监听并派发 calcite:desktop-status-changed 与顶栏同步");
  assert.match(appSrc, /calcite:desktop-status-changed/, "App.tsx 必须双向同步 calcite:desktop-status-changed");
});

// ── 4. Track S2 First-Impression UX regressions ───────────────────────────

test("Track S2 NewGraphModal：名称优先自动聚焦、中文自动生成合法 graphId、高级标识默认折叠", () => {
  const modalsSrc = readWeb("shell/modals/NewGraphModal.tsx");
  const newGraphBlock = modalsSrc.slice(modalsSrc.indexOf("export const GRAPH_ID_REGEX"));
  assert.ok(newGraphBlock.length > 200);

  const idGen = transpileSlice<{
    GRAPH_ID_REGEX: RegExp;
    generateGraphIdFromName: (name: string, shortSuffix?: string) => string;
  }>(modalsSrc, "export const GRAPH_ID_REGEX", "export function NewGraphModal");

  const zhId = idGen.generateGraphIdFromName("客户调研与报告生成", "abc123");
  assert.equal(idGen.GRAPH_ID_REGEX.test(zhId), true, `中文名称生成的 ID 必须合法: ${zhId}`);
  assert.equal(zhId, "g-abc123");

  const enId = idGen.generateGraphIdFromName("Weekly Report Pipeline!", "xyz9");
  assert.equal(idGen.GRAPH_ID_REGEX.test(enId), true, `英文名称生成的 ID 必须合法: ${enId}`);
  assert.equal(enId, "g-weekly-report-pipeline-xyz9");

  const longId = idGen.generateGraphIdFromName("a".repeat(120), "9999");
  assert.equal(idGen.GRAPH_ID_REGEX.test(longId), true);
  assert.ok(longId.length <= 64);

  assert.match(newGraphBlock, /useState\(false\)/, "高级标识默认必须折叠");
  assert.match(newGraphBlock, /"产线名称",\s*"Pipeline Name"/);
  assert.match(newGraphBlock, /"高级标识（可选）",\s*"Advanced ID \(Optional\)"/);
  assert.match(newGraphBlock, /data-testid="new-graph-name-input"[\s\S]*?autoFocus/);
  const nameIdx = newGraphBlock.indexOf('data-testid="new-graph-name-input"');
  const toggleIdx = newGraphBlock.indexOf('data-testid="new-graph-advanced-id-toggle"');
  const idIdx = newGraphBlock.indexOf('data-testid="new-graph-id-input"');
  assert.ok(nameIdx > 0 && toggleIdx > nameIdx && idIdx > toggleIdx, "名称输入框必须排在折叠高级标识之前");
});

test("Track S2 / Wave UX-3 QuickStartGuide 2.0：三页签使用说明+结构+速查、静默就绪尾栏且暗色语义 Token 安全", () => {
  const guideSrc = readWeb("components/QuickStartGuide.tsx");
  const guideContentSrc = readWeb("components/quick-start-guide-content.ts");
  const guideCss = readWeb("styles/05-features/quick-start-guide.css");
  assert.match(guideSrc, /data-testid="guide-tab-manual"/);
  assert.match(guideSrc, /data-testid="guide-tab-architecture"/);
  assert.match(guideSrc, /data-testid="guide-tab-shortcuts"/);
  assert.match(guideSrc, /data-testid="guide-readiness-footer"/);
  assert.doesNotMatch(guideSrc, /不再自动弹出/, "QuickStartGuide 2.0 严格按需打开，不再渲染不再自动弹出复选框");
  assert.doesNotMatch(guideSrc, /#[0-9a-fA-F]{3,8}\b/, "QuickStartGuide.tsx 必须零硬编码色值，全部走语义 CSS Token");
  assert.doesNotMatch(guideContentSrc, /#[0-9a-fA-F]{3,8}\b/, "quick-start-guide-content.ts 必须零硬编码色值");
  assert.doesNotMatch(guideCss, /#[0-9a-fA-F]{3,8}\b/, "quick-start-guide.css 必须全部使用语义 CSS Token");
});

test("Track S2 FlowCanvas：快速运行一键直跑、定制启动入口、节点库 Esc 关闭与包围盒错峰防重叠", () => {
  assert.match(
    flowCanvasSrc,
    /data-testid="studio-quick-run-btn"[\s\S]*?onClick=\{\(\) => void submitQuickRun\(\{ instant: true \}\)\}/,
    "点击 ▶ 快速运行必须一键立即运行，不得先弹阻塞弹窗",
  );
  assert.match(flowCanvasSrc, /data-testid="studio-custom-launch-btn"/, "必须保留定制启动次级入口");
  assert.match(flowCanvasSrc, /pickLocale\(locale,\s*"定制启动",\s*"Custom Launch"\)/);
  assert.match(
    flowCanvasSrc,
    /(?:if \(!libraryOpen && !quickRunOpen\) return;[\s\S]*?e\.key === "Escape"|if \(key === "escape"\)[\s\S]*?setLibraryOpen\(false\)\s*;\s*setQuickRunOpen\(false\))/,
    "打开节点库或定制启动浮层时按 Esc 必须立即关闭",
  );
  assert.match(
    flowCanvasSrc,
    /testId="flow-node-library-search"/,
    "节点库搜索框仍须保留原 testId",
  );

  // 包围盒防重叠错峰单测
  const staggerHelpers = transpileSlice<{
    findNonOverlappingPoint: (
      basePoint: { x: number; y: number },
      occupiedRects: Iterable<{ x: number; y: number; w?: number; h?: number }>,
      step?: number,
    ) => { x: number; y: number };
  }>(
    flowCanvasSrc,
    "export interface OccupiedRectLike",
    "/** 沿 `extendsPrefabId` 继承链合并预制件展示默认参数",
  );
  const existing = [{ x: 0, y: 100, w: 320, h: 220 }];
  const shifted = staggerHelpers.findNonOverlappingPoint({ x: 120, y: 108 }, existing);
  assert.ok(
    shifted.y >= 136 || shifted.x >= 320,
    `新节点落点 (${shifted.x}, ${shifted.y}) 应避开已有 320×220 节点标题区`,
  );
});

test("Track S2 RunFailureBanner：主操作栏露出「✦ 让 AI 诊断」且保留技术详情浮层", () => {
  const bannerSrc = readWeb("components/RunFailureBanner.tsx");
  assert.match(bannerSrc, /data-testid="run-banner-ask-ai-main-btn"/);
  assert.match(bannerSrc, /<UiIcon name="sparkles" size=\{10\} \/>/);
  assert.match(bannerSrc, /"让 AI 诊断", "Diagnose with AI"/);
  const mainBtnIdx = bannerSrc.indexOf('data-testid="run-banner-ask-ai-main-btn"');
  const popoverIdx = bannerSrc.indexOf('data-testid="run-failure-detail-popover"');
  assert.ok(mainBtnIdx > 0 && popoverIdx > mainBtnIdx, "AI 诊断主按钮必须位于主横幅栏（详情浮层之前）");
  assert.match(bannerSrc, /data-testid="run-banner-ask-ai-btn"/, "详情浮层内 AI 诊断按钮保持向后兼容");
});

test("Track S2 App 与 styles.css：422 模型引导卡顶栏正下方居中、去重可读节点名且抑制底层新手卡片叠放", () => {
  const cssSrc = readWorkbenchStylesBundle();
  const calloutRule = cssSrc.slice(
    cssSrc.indexOf(".model-config-callout {"),
    cssSrc.indexOf(".model-config-copy b"),
  );
  assert.match(calloutRule, /top:\s*calc\(var\(--top,\s*52px\)\s*\+\s*12px\)/, "422 引导卡必须定位在顶栏下方");
  assert.match(calloutRule, /left:\s*50%/);
  assert.match(calloutRule, /bottom:\s*auto/);
  assert.match(calloutRule, /transform:\s*translateX\(-50%\)/);
  assert.match(cssSrc, /\.suppress-background-onboarding\s+\[data-testid="onboarding-checklist"\]\s*\{[\s\S]*?display:\s*none\s*!important;/);

  assert.match(appSrc, /guideOpen \? "suppress-background-onboarding" : ""/);
  assert.match(appSrc, /data-testid="model-config-callout"/);
  assert.match(appSrc, /formatMissingModelNodes\((?:props\.)?modelNotice\.missingNodes/);

  // 纯逻辑单测：去重、剥离内部 UID、仅重名时消歧
  const globalModalsSrc = readWeb("shell/GlobalModalsHost.tsx");
  const slice = globalModalsSrc.slice(
    globalModalsSrc.indexOf("export function formatMissingModelNodes("),
    globalModalsSrc.indexOf("const WorkbenchEditorModal = lazy("),
  );
  const transpiled = ts.transpileModule(slice, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, strict: true },
  });
  const exportsObj: Record<string, unknown> = {};
  const fn = new Function("exports", "resolveNodeDisplayName", transpiled.outputText);
  fn(exportsObj, (uid: string, topo?: { nodes?: Record<string, { overrides?: { label?: string } }> }) =>
    topo?.nodes?.[uid]?.overrides?.label ?? uid,
  );
  const formatMissing = exportsObj.formatMissingModelNodes as (
    missing: Array<{ nodeUid?: string; label?: string }>,
    topo?: unknown,
    prefabs?: unknown,
  ) => string;

  assert.equal(
    formatMissing([
      { nodeUid: "builtin_script_js_1f2f7d68", label: "脚本处理 (builtin_script_js_1f2f7d68)" },
      { nodeUid: "builtin_script_js_1f2f7d68", label: "脚本处理" },
      { nodeUid: "n_judge", label: "质检验收员" },
    ]),
    "脚本处理 / 质检验收员",
  );
  assert.equal(
    formatMissing([
      { nodeUid: "n_eng_1", label: "代码工程师" },
      { nodeUid: "n_eng_2", label: "代码工程师" },
    ]),
    "代码工程师 (n_eng_1) / 代码工程师 (n_eng_2)",
  );
  assert.equal(
    formatMissing(
      [{ nodeUid: "n_custom_9" }],
      { nodes: { n_custom_9: { overrides: { label: "架构师" } } } },
    ),
    "架构师",
  );
});

// ── 5. Track R2 Canvas & Script Card QA Fixes ─────────────────────────────

test("Track R2 Fix #4：空查询按日常高频顺序置顶核心节点并将封包/布线原语沉底（搜索仍 100% 命中）", () => {
  const r2Prefabs: Prefab[] = [
    // 刻意把高级原语排在最前面，验证空查询排序会将其沉底
    makePrefab({
      id: "builtin:bundle-pack",
      name: "封包打包器",
      description: "将多路输入打包",
      primitive: "script",
      defaults: { nodeClass: "bundle_ops", bundleOps: { mode: "pack" } },
      canonical: { nameEn: "Bundle Packer", descriptionEn: "Combine inputs into bundles" },
    }),
    makePrefab({
      id: "builtin:wiring-hub",
      name: "集线总线盒",
      description: "多通道布线总线",
      primitive: "script",
      defaults: { nodeClass: "wiring", wiring: { kind: "hub" } },
      canonical: { nameEn: "Cable Hub", descriptionEn: "Multi-channel wired bus" },
    }),
    makePrefab({
      id: "builtin:sink-artifact",
      name: "交付产物",
      description: "原子写入工作区文件",
      primitive: "sink",
      canonical: { nameEn: "Artifact Output", descriptionEn: "Write versioned workspace files" },
    }),
    makePrefab({
      id: "builtin:media-image",
      name: "绘图节点",
      description: "参数化生成图像",
      primitive: "worker",
      defaults: { nodeClass: "media_image", mediaGen: { kind: "image" } },
      canonical: { nameEn: "Image Generator", descriptionEn: "Generate images from prompt" },
    }),
    makePrefab({
      id: "builtin:script-js",
      name: "自定义 JS 脚本",
      description: "运行自定义 JS/TS 转换函数",
      primitive: "script",
      canonical: { nameEn: "JavaScript Script", descriptionEn: "Run JS/TS transform script" },
    }),
    makePrefab({
      id: "builtin:engineer",
      name: "代码工程师",
      description: "编写与修复代码",
      primitive: "worker",
      canonical: { nameEn: "Code Engineer", descriptionEn: "Write and fix code" },
    }),
    makePrefab({
      id: "builtin:source-task",
      name: "任务输入",
      description: "流程目标与任务输入",
      primitive: "source",
      canonical: { nameEn: "Task Input", descriptionEn: "Workflow goal and task input" },
    }),
  ];

  const empty = cmdHelpers.filterCommandPaletteItems(
    "",
    r2Prefabs,
    SAMPLE_NODES,
    cmdHelpers.DEFAULT_CANVAS_COMMANDS,
    "zh-CN",
  );
  const ids = empty.prefabs.map((p) => p.id);
  assert.deepEqual(ids.slice(0, 5), [
    "builtin:source-task",
    "builtin:engineer",
    "builtin:script-js",
    "builtin:media-image",
    "builtin:sink-artifact",
  ]);
  assert.ok(
    ids.indexOf("builtin:sink-artifact") < ids.indexOf("builtin:bundle-pack"),
    "builtin:bundle-pack 必须排在核心高频节点之后",
  );
  assert.ok(
    ids.indexOf("builtin:sink-artifact") < ids.indexOf("builtin:wiring-hub"),
    "builtin:wiring-hub 必须排在核心高频节点之后",
  );
  assert.ok(
    cmdHelpers.getPrefabQuickPriority("builtin:source-task") <
      cmdHelpers.getPrefabQuickPriority("builtin:wiring-hub"),
  );

  // 搜索时高级原语依然 100% 精准命中
  const searchBundle = cmdHelpers.filterCommandPaletteItems(
    "封包",
    r2Prefabs,
    SAMPLE_NODES,
    cmdHelpers.DEFAULT_CANVAS_COMMANDS,
    "zh-CN",
  );
  assert.equal(searchBundle.prefabs[0]?.id, "builtin:bundle-pack");
  const searchHub = cmdHelpers.filterCommandPaletteItems(
    "hub",
    r2Prefabs,
    SAMPLE_NODES,
    cmdHelpers.DEFAULT_CANVAS_COMMANDS,
    "en-US",
  );
  assert.equal(searchHub.prefabs[0]?.id, "builtin:wiring-hub");
});

test("Track R2 Fix #4：CanvasCommandPalette 单一全局扁平高亮（彻底杜绝双蓝高亮）", () => {
  assert.match(
    cmdPaletteSrc,
    /const safeActiveIndex\s*=\s*flatEntries\.length > 0/,
    "CanvasCommandPalette 必须使用全局唯一 safeActiveIndex",
  );
  assert.match(
    cmdPaletteSrc,
    /const active = flatIdx === safeActiveIndex;/,
    "所有分组项必须统一与全局 safeActiveIndex 比较",
  );
  assert.doesNotMatch(
    p1CssSrc,
    /\.cmd-palette-item:hover\s*,[\s\S]*?\.cmd-palette-item\.is-active/,
    "p1-canvas-efficiency.css 不得对 .cmd-palette-item:hover 施加与 .is-active 相同的蓝底高亮，避免双蓝高亮",
  );
  assert.doesNotMatch(
    p1CssSrc,
    /\.wire-drop-menu-item:hover\s*,[\s\S]*?\.wire-drop-menu-item\.is-active/,
    "p1-canvas-efficiency.css 不得对 .wire-drop-menu-item:hover 施加与 .is-active 相同的蓝底高亮",
  );
});

test("Track R2 Fix #2 & #6b：首行节点快捷条自动下翻防顶栏裁切 + 脚本失败卡保留代码预览", () => {
  // Fix #2：FitView 顶部安全留白提升至 0.24 + CalciteFlowNode 自动视口顶部碰撞翻转
  assert.match(
    flowCanvasSrc,
    /const FIT_VIEW_PADDING = \{ top: 0\.24,/,
    "FlowCanvas FIT_VIEW_PADDING.top 必须提升至 0.24 避免首行节点贴近顶栏",
  );
  assert.match(
    flowNodeSrc,
    /const QUICKBAR_TOP_FLIP_THRESHOLD = 108;/,
    "CalciteFlowNode 必须定义 108px 视口顶部碰撞翻转阈值",
  );
  assert.match(
    flowNodeSrc,
    /cardRef\.current\?\.getBoundingClientRect\(\)/,
    "CalciteFlowNode 必须在 quickbarVisible 时通过 cardRef 检测距视口顶部距离",
  );
  assert.match(
    flowNodeSrc,
    /quickbar-flipped-bottom/,
    "CalciteFlowNode 必须支持 quickbar-flipped-bottom 翻转类名",
  );
  assert.match(
    flowNodeSrc,
    /data-quickbar-placement=\{quickbarFlippedBottom \? "bottom" : "top"\}/,
    "CalciteFlowNode 必须输出 data-quickbar-placement 语义属性",
  );
  assert.match(
    p1CssSrc,
    /\.flow-node-quickbar\.quickbar-flipped-bottom\s*\{[\s\S]*?top:\s*100%[\s\S]*?padding-top:\s*10px/,
    "p1-canvas-efficiency.css 必须为 quickbar-flipped-bottom 提供 top: 100% 与 10px 悬停桥",
  );

  // Fix #6b：脚本失败卡保留代码预览并在其下方渲染错误提示与详情块
  assert.match(
    flowCanvasSrc,
    /scriptCodePreview/,
    "FlowCanvas 必须向 CalciteFlowNodeData 传递 scriptCodePreview",
  );
  assert.match(
    flowNodeSrc,
    /scriptCodePreview\?:\s*string;/,
    "CalciteFlowNodeData 必须声明 scriptCodePreview",
  );
  const terminalIdx = flowNodeSrc.indexOf('data-testid={nodeClass === "script" ? "script-terminal-body"');
  const scriptErrorIdx = flowNodeSrc.indexOf('data-testid={`flow-node-script-error-${data.uid}`}');
  assert.ok(
    terminalIdx > 0 && scriptErrorIdx > terminalIdx,
    "脚本节点的错误区必须渲染在 script-terminal-body 代码预览框下方，不得覆盖代码预览",
  );
  assert.match(
    flowNodeSrc,
    /data-testid=\{`flow-node-script-error-detail-\$\{data\.uid\}`\}/,
    "脚本失败卡必须提供独立紧凑错误详情块",
  );
});
