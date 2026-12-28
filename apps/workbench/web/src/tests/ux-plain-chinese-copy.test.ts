import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { WORKBENCH_SRC_DIR, listWorkbenchFiles } from "./support/read-sources.ts";

import {
  RUN_KIND_META,
  formatArtifactFileName,
  formatAssurance,
  formatConfigFieldName,
  formatConfigValue,
  formatDuration,
  formatExecMode,
  formatFileStatus,
  formatNodeRoundArtifact,
  formatOutputContractMode,
  formatRoundLabel,
  formatRunDisplayName,
  formatRunStatus,
  formatThinkingLevel,
  formatToolAction,
  formatToolMode,
  formatToolName,
  formatUpstreamArtifact,
  formatVerdict,
  formatVersionMessage,
  resolveNodeDisplayName,
} from "../lib/ui-labels.ts";
import { STALE_REASON_LABELS } from "../lib/stale-trace.ts";
import { getNodeClassSpec } from "../lib/node-kind-registry.ts";
import { buildFlowGraph } from "../lib/flow-graph.ts";
import type { Topology } from "../types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webSrc = resolve(__dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

test("UX 字典：工具名、状态、枚举、字段名与时长全部输出自然中文", () => {
  assert.equal(formatToolName("read"), "读取文件");
  assert.equal(formatToolName("bash"), "运行命令");
  assert.equal(formatToolName("judge_decision"), "提交评审结论");
  assert.equal(formatToolAction("grep"), "正在搜索文件内容…");

  assert.equal(formatRunStatus("completed"), "已完成");
  assert.equal(formatRunStatus("waiting_human"), "等待你确认");
  assert.equal(formatRunStatus("stale"), "需要重跑");
  assert.equal(formatAssurance("attested"), "已验证");
  assert.equal(formatVerdict("REJECT"), "打回修改");
  assert.equal(formatExecMode("bypass"), "跳过直通");
  assert.equal(formatToolMode("readwrite"), "可查看与修改");
  assert.equal(formatOutputContractMode("plan_json"), "步骤计划");
  assert.equal(formatThinkingLevel("high"), "深度思考");
  assert.equal(formatFileStatus("modified"), "已修改");
  assert.equal(formatConfigFieldName("outputContract"), "输出与验收要求");
  assert.equal(formatConfigFieldName("workspaceIsolation"), "文件隔离方式");
  assert.equal(formatDuration(420), "420ms");
  assert.equal(formatDuration(2450), "2.5 秒");
  assert.equal(formatConfigValue([]), "无");
  assert.equal(formatConfigValue(true), "开启");
  assert.equal(formatConfigValue("readwrite"), "可查看与修改");

  // 自然语言产物与上游溯源命名
  assert.equal(formatRoundLabel(1), "第 1 轮");
  assert.equal(formatRoundLabel(2, { withProduct: true }), "第 2 轮产物");
  assert.equal(formatRoundLabel(undefined), "尚未产出");
  assert.equal(formatNodeRoundArtifact("写作助手", 2), "「写作助手」的第 2 轮产物");
  assert.equal(formatUpstreamArtifact("写作助手", 1), "来自「写作助手」的第 1 轮产物");
  assert.equal(formatArtifactFileName("artifacts/delivery.md"), "delivery.md");
  assert.equal(formatRunDisplayName(3, { status: "completed", goal: "生成海报文案" }), "第 3 次运行（已完成） · 生成海报文案");
  assert.equal(
    resolveNodeDisplayName(
      "n_kb_migrate",
      { nodes: { n_kb_migrate: { overrides: {}, prefabId: "builtin:knowledge-notebook" } } },
      [{ id: "builtin:knowledge-notebook", name: "错题避坑本", defaults: { label: "项目错题本" } }],
    ),
    "项目错题本",
  );
  assert.equal(resolveNodeDisplayName("__chamber_in__"), "子流程入口");
});

test("UX 去重：Agent 高级设置不再重复暴露 provider 与 toolMode，普通连线不贴噪音标签", () => {
  const agentSpec = getNodeClassSpec("agent");
  assert.equal(agentSpec.allowedAdvancedFields.includes("provider"), false);
  assert.equal(agentSpec.allowedAdvancedFields.includes("toolMode"), false);

  const topo: Topology = {
    schemaVersion: 2,
    id: "g_ux",
    name: "UX 测试图",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      n1: { uid: "n1", primitive: "source", lifecycle: "active", execMode: "active", overrides: { label: "素材" } },
      n2: { uid: "n2", primitive: "worker", lifecycle: "active", execMode: "active", overrides: { label: "写作" } },
    },
    edges: {
      e1: { id: "e1", from: "n1", to: "n2", kind: "required", enabled: true },
    },
  };
  const built = buildFlowGraph({ topology: topo, prefabs: [], layout: {}, mode: "studio" });
  const e1 = built.edges.find((e) => e.id === "e1");
  assert.equal(e1?.label, undefined, "普通 required 连线静息态不贴重复的「必需」标签");
});

test("UX 静态防回归：严禁裸露底层方法名、调试底栏、CodeMirror 6 与无意义英文眉标", () => {
  const flowNode = read("components/CalciteFlowNode.tsx");
  assert.doesNotMatch(flowNode, /入:\s*\{handles\.targets/);
  assert.doesNotMatch(flowNode, /Input Bus|Output Bus/);

  const flowGraph = read("lib/flow-graph.ts");
  assert.doesNotMatch(flowGraph, /CodeMirror 6/);

  const focusStudio = read("components/NodeFocusStudio.tsx");
  assert.doesNotMatch(focusStudio, /vcs\.diff_snapshots\(/);

  const modals = read("components/Modals.tsx");
  assert.doesNotMatch(modals, /CALCITE \/ DIALOG/);

  const flowCanvas = read("components/FlowCanvas.tsx");
  assert.doesNotMatch(flowCanvas, /预算上限 maxUsd/);
  assert.doesNotMatch(flowCanvas, /尚不支持 node\.reset_session/);
  assert.doesNotMatch(flowCanvas, /尚不支持 assets\.import_local/);

  const inspector = read("components/Inspector.tsx");
  assert.doesNotMatch(inspector, /尚不支持 node\.reset_session/);
});

test("UX-2C 规范词表防回归：子流程/引用产线、去图谱化、执行文案与工作台工具命名统一", () => {
  // 1. 字典与节点类型单一真相
  assert.equal(formatVersionMessage("create_graph"), "初始化创建产线");
  assert.deepEqual(RUN_KIND_META.chamber_test, { label: "子流程试跑", short: "子试跑", tone: "chamber" });
  assert.equal(STALE_REASON_LABELS.never_executed, "尚无输出");
  assert.equal(getNodeClassSpec("chamber").label, "子流程");
  assert.equal(getNodeClassSpec("chamber").shortTag, "子流程");
  assert.equal(getNodeClassSpec("subgraph").label, "引用产线");
  assert.equal(getNodeClassSpec("subgraph").shortTag, "引用产线");

  // 2. 知识库与触发器彻底去「图谱」化（仅保留「知识图谱」例外）
  for (const rel of [
    "components/VaultRelations.tsx",
    "components/VaultCatalog.tsx",
    "components/DataKnowledgeHub.tsx",
    "features/triggers/TriggerTargetAndPolicyCards.tsx",
    "features/triggers/TriggerFolderTreePane.tsx",
  ]) {
    const cleaned = read(rel).replace(/知识图谱/g, "");
    assert.doesNotMatch(cleaned, /图谱/, `${rel} 不得再使用「图谱」指代产线`);
  }

  // 3. 执行与审批文案收口
  const proposalCard = read("features/assistant/AssistantProposalCard.tsx");
  assert.match(proposalCard, /变更提案/);
  assert.doesNotMatch(proposalCard, /拓扑变更/);

  const cmdPalette = read("components/CanvasCommandPalette.tsx");
  assert.match(cmdPalette, /快速运行当前产线/);
  assert.doesNotMatch(cmdPalette, /快速运行当前流程/);

  const floatingControls = read("units/canvas/view/CanvasFloatingControls.tsx");
  assert.match(floatingControls, /保存产线版本/);
  assert.match(floatingControls, /已产出的结果与证据会保留/);
  assert.doesNotMatch(floatingControls, /打新快照|保存版本存档|已产出的快照与证据会保留/);

  const groupModal = read("shell/modals/GroupToSubgraphModal.tsx");
  assert.match(groupModal, /封装为引用产线/);
  assert.doesNotMatch(groupModal, /子图/);

  const modals = read("components/Modals.tsx");
  assert.match(modals, /已封装为引用产线/);
  assert.doesNotMatch(modals, /封装子图|已封装为子图/);

  // 4. 工作台工具与设置页命名对齐
  const builtinSettings = read("components/BuiltinComponentsWorkspace.tsx");
  assert.match(builtinSettings, /工作台工具/);
  assert.match(builtinSettings, /快捷书签栏/);
  assert.doesNotMatch(builtinSettings, /书签芯片|内置组件/);

  const tabRegistry = read("shell/tab-page-registry.ts");
  for (const shortName of ["编辑器", "浏览器", "终端", "数据知识库", "应用专员", "桌面操控"]) {
    assert.match(tabRegistry, new RegExp(shortName));
  }
  assert.doesNotMatch(tabRegistry, /内置组件/);

  const settingsPage = read("features/graphs/SettingsWorkspacePages.tsx");
  assert.match(settingsPage, /工作台工具/);
  assert.match(settingsPage, /扩展与 MCP/);
  assert.doesNotMatch(settingsPage, /内置组件/);

  const extPanels = read("features/environment/EditorAndExtensionsPanels.tsx");
  assert.match(extPanels, /前往扩展与 MCP/);
  assert.doesNotMatch(extPanels, /工具与 MCP 仓库|内置组件/);
});

const UX3_FORBIDDEN_RETIRED_TERMS = [
  "图包",
  "系统原件",
  "插件市场",
  "Unity 同步",
  "Unity Prefab Instance",
  "室节点",
  "模板库",
] as const;

const UX3_FORBIDDEN_RE = new RegExp(
  UX3_FORBIDDEN_RETIRED_TERMS.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
  "g",
);

function stripTsCommentsPreserveLines(filePath: string, raw: string): string {
  const sf = ts.createSourceFile(
    filePath,
    raw,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const ranges: Array<{ pos: number; end: number }> = [];
  const seen = new Set<string>();
  const addRanges = (list: ts.CommentRange[] | undefined): void => {
    if (!list) return;
    for (const r of list) {
      const key = `${r.pos}:${r.end}`;
      if (!seen.has(key)) {
        seen.add(key);
        ranges.push({ pos: r.pos, end: r.end });
      }
    }
  };
  const visit = (node: ts.Node): void => {
    addRanges(ts.getLeadingCommentRanges(raw, node.pos));
    addRanges(ts.getTrailingCommentRanges(raw, node.end));
    for (const child of node.getChildren(sf)) {
      visit(child);
    }
  };
  visit(sf);

  if (ranges.length === 0) return raw;
  ranges.sort((a, b) => a.pos - b.pos);
  let out = "";
  let cursor = 0;
  for (const r of ranges) {
    if (r.pos < cursor) continue;
    out += raw.slice(cursor, r.pos);
    out += raw.slice(r.pos, r.end).replace(/[^\r\n]/g, " ");
    cursor = r.end;
  }
  out += raw.slice(cursor);
  return out;
}

function findForbiddenTermHits(relPath: string, raw: string): string[] {
  const stripped = stripTsCommentsPreserveLines(relPath, raw);
  const strippedLines = stripped.split(/\r?\n/);
  const rawLines = raw.split(/\r?\n/);
  const hits: string[] = [];
  for (let i = 0; i < strippedLines.length; i += 1) {
    const matches = strippedLines[i]!.match(UX3_FORBIDDEN_RE);
    if (matches && matches.length > 0) {
      const unique = [...new Set(matches)].join(", ");
      hits.push(`${relPath}:${i + 1}: [${unique}] ${rawLines[i]!.trim()}`);
    }
  }
  return hits;
}

test("UX-3 静态禁词防回归门禁：全前端非注释代码零残留已退场术语", () => {
  // 自检：注释内的退场词允许忽略，非注释字符串与 JSX 文案必须命中
  const synthetic = [
    "// 图包 室节点 模板库",
    "/* 系统原件 插件市场 Unity 同步 */",
    "export const ok = <div>{/* Unity Prefab Instance */}产线</div>;",
    'export const bad = "新建图包";',
  ].join("\n");
  assert.deepEqual(findForbiddenTermHits("synthetic.tsx", synthetic), [
    'synthetic.tsx:4: [图包] export const bad = "新建图包";',
  ]);

  const allFiles = listWorkbenchFiles("", [".ts", ".tsx"]);
  assert.ok(allFiles.length >= 400, `Expected >= 400 frontend source files, got ${allFiles.length}`);

  const offenders: string[] = [];
  for (const rel of allFiles) {
    const raw = readFileSync(resolve(WORKBENCH_SRC_DIR, rel), "utf8");
    offenders.push(...findForbiddenTermHits(rel, raw));
  }

  assert.deepEqual(
    offenders,
    [],
    `[UX-3] 检测到已退场术语回流（非注释代码应严格为 0 处）：\n${offenders.map((line) => `  - ${line}`).join("\n")}`,
  );
});
