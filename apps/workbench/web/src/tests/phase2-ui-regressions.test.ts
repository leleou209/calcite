import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readInspectorUnitSources,
  readWorkbenchShellSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildFlowGraph,
  edgeFlowStateFor,
  resolveEdgeSourceHandle,
} from "../lib/flow-graph.ts";
import { applyThemeToDocument, resolveTheme } from "../lib/theme-prefs.ts";
import type { CopilotProposal, Prefab, RunView, Topology } from "../types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webSrc = resolve(__dirname, "..");
const read = (rel: string): string => readFileSync(resolve(webSrc, rel), "utf8");

function makeTopology(nodes: Topology["nodes"], edges: Topology["edges"]): Topology {
  return {
    schemaVersion: 2,
    id: "g_phase2",
    name: "Phase 2 Regression",
    description: "",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes,
    edges,
  };
}

function makeRunView(status: RunView["status"], nodes: RunView["nodes"], runId = "run_sandbox"): RunView {
  return {
    derived: true,
    runId,
    asOfSeq: 10,
    graphId: "g_phase2",
    branchId: "main",
    goal: { text: "Phase 2 sandbox test", source: "user_supplied" },
    status,
    inputs: [],
    nodes,
    decisions: [],
    acceptance: { declared: [], checked: [], unverifiable: [] },
    assurance: "recorded",
    costSummary: { totalUsd: 0, totalTokens: 0, byNode: {} },
    artifacts: [],
  };
}

test("Track 2 #1：自定义端口节点（如 builtin:script-js 仅声明 out）上的 error/reject 边永不消失", () => {
  const scriptPrefab: Prefab = {
    id: "builtin:script-js",
    name: "自定义脚本",
    description: "",
    category: "script",
    icon: "script",
    version: 1,
    primitive: "script",
    defaults: {
      label: "脚本",
      ports: {
        inputs: [{ id: "in", label: "输入", dataType: "any", role: "required", multiple: true }],
        outputs: [{ id: "out", label: "脚本输出", dataType: "any", role: "normal" }],
      },
    },
  };
  const customErrPrefab: Prefab = {
    id: "custom:split-err",
    name: "双出口节点",
    description: "",
    category: "worker",
    icon: "worker",
    version: 1,
    primitive: "worker",
    defaults: {
      label: "双出口",
      ports: {
        inputs: [{ id: "in", label: "输入", dataType: "any", role: "required" }],
        outputs: [
          { id: "ok", label: "成功", dataType: "text", role: "normal" },
          { id: "err_branch", label: "异常分流", dataType: "text", role: "error" },
        ],
      },
    },
  };

  const topology = makeTopology(
    {
      n_script: {
        uid: "n_script",
        prefabId: "builtin:script-js",
        primitive: "script",
        overrides: {},
        lifecycle: "active",
        execMode: "active",
      },
      n_split: {
        uid: "n_split",
        prefabId: "custom:split-err",
        primitive: "worker",
        overrides: {},
        lifecycle: "active",
        execMode: "active",
      },
      n_fallback: {
        uid: "n_fallback",
        primitive: "worker",
        overrides: { label: "兜底处理" },
        lifecycle: "active",
        execMode: "active",
      },
    },
    {
      e_err_script: {
        id: "e_err_script",
        from: "n_script",
        to: "n_fallback",
        kind: "error",
        enabled: true,
      },
      e_err_split: {
        id: "e_err_split",
        from: "n_split",
        to: "n_fallback",
        kind: "error",
        enabled: true,
      },
    },
  );

  const built = buildFlowGraph({ topology, prefabs: [scriptPrefab, customErrPrefab] });
  const scriptErrEdge = built.edges.find((e) => e.id === "e_err_script");
  const splitErrEdge = built.edges.find((e) => e.id === "e_err_split");

  assert.ok(scriptErrEdge, "script-js 的 error 边必须存在");
  assert.equal(
    scriptErrEdge.sourceHandle,
    "out",
    "script-js 仅声明 out 端口，error 边应回落到已挂载的 out 而非不存在的 error",
  );
  assert.equal(scriptErrEdge.data.error, true);

  assert.ok(splitErrEdge, "双出口节点的 error 边必须存在");
  assert.equal(
    splitErrEdge.sourceHandle,
    "err_branch",
    "存在 role=error 的自定义输出口时应精确匹配到 err_branch",
  );

  // 直接单元测试：当节点有自定义输出口且显式 fromPort 失效时也安全回落
  const staleFallback = resolveEdgeSourceHandle(
    { from: "n_script", fromPort: "deleted_port", kind: "error" },
    topology.nodes.n_script,
    "script",
    scriptPrefab.defaults.ports,
  );
  assert.equal(staleFallback, "out");
});

test("Track 2 #2：室沙箱独立试跑时，__chamber_in__ / __chamber_out__ 边通过虚拟引脚节点正确着色", () => {
  const completedRun = makeRunView(
    "completed",
    [
      { nodeUid: "__chamber_pin_in_prompt", status: "complete" },
      { nodeUid: "n_inner", status: "complete" },
      { nodeUid: "__chamber_pin_out_result", status: "complete" },
    ],
    "run_sandbox_1",
  );

  assert.equal(
    edgeFlowStateFor(
      { from: "__chamber_in__", to: "n_inner", fromPort: "prompt" },
      completedRun,
    ),
    "traversed",
    "精确匹配 __chamber_pin_in_<fromPort> 后入口总线边应为 traversed",
  );
  assert.equal(
    edgeFlowStateFor(
      { from: "n_inner", to: "__chamber_out__", toPort: "result" },
      completedRun,
    ),
    "traversed",
    "精确匹配 __chamber_pin_out_<toPort> 后出口总线边应为 traversed",
  );
  // 未提供 fromPort / toPort 时也应回落命中 __chamber_pin_in_* / __chamber_pin_out_*
  assert.equal(
    edgeFlowStateFor({ from: "__chamber_in__", to: "n_inner" }, completedRun),
    "traversed",
  );
  assert.equal(
    edgeFlowStateFor({ from: "n_inner", to: "__chamber_out__" }, completedRun),
    "traversed",
  );

  const runningRun = makeRunView(
    "running",
    [
      { nodeUid: "__chamber_pin_in_in", status: "complete" },
      { nodeUid: "n_inner", status: "running" },
      { nodeUid: "__chamber_pin_out_out", status: "idle" },
    ],
    "run_sandbox_2",
  );
  assert.equal(
    edgeFlowStateFor({ from: "__chamber_in__", to: "n_inner", fromPort: "in" }, runningRun),
    "flowing",
    "运行中内部节点来自 __chamber_in__ 的供料边应为 flowing",
  );
});

test("Track 2 #3：Diff Preview 幽灵节点与 emptyLayout 对大尺寸节点类保持 >= 40px 间距零重叠", () => {
  const topology = makeTopology(
    {
      n_img_a: {
        uid: "n_img_a",
        primitive: "worker",
        overrides: {
          label: "生图 A",
          nodeClass: "media_image",
          mediaGen: { kind: "image", aspectRatio: "9:16" },
        },
        lifecycle: "active",
        execMode: "active",
      },
      n_img_b: {
        uid: "n_img_b",
        primitive: "worker",
        overrides: {
          label: "生图 B",
          nodeClass: "media_image",
          mediaGen: { kind: "image", aspectRatio: "9:16" },
        },
        lifecycle: "active",
        execMode: "active",
      },
      n_cmp: {
        uid: "n_cmp",
        primitive: "judge",
        overrides: {
          label: "对比择优",
          nodeClass: "verifier",
          verifier: { mode: "compare_picker" },
        },
        lifecycle: "active",
        execMode: "active",
      },
    },
    {
      e1: { id: "e1", from: "n_img_a", to: "n_cmp", kind: "required", enabled: true },
      e2: { id: "e2", from: "n_img_b", to: "n_cmp", kind: "required", enabled: true },
    },
  );

  const preview: CopilotProposal = {
    id: "prop_diff_spacing",
    summary: "新增两个大尺寸幽灵节点",
    ops: [
      {
        op: "add_custom_node",
        uid: "ghost_img",
        config: { label: "提案生图", nodeClass: "media_image", mediaGen: { aspectRatio: "1:1" } },
      },
      {
        op: "add_custom_node",
        uid: "ghost_cmp",
        config: { label: "提案对比台", nodeClass: "verifier", verifier: { mode: "compare_picker" } },
      },
    ],
    diagnostics: [],
  };

  const built = buildFlowGraph({ topology, preview });
  const imgA = built.nodes.find((n) => n.id === "n_img_a")!;
  const imgB = built.nodes.find((n) => n.id === "n_img_b")!;
  const cmp = built.nodes.find((n) => n.id === "n_cmp")!;
  const ghostImg = built.nodes.find((n) => n.id === "ghost_img")!;
  const ghostCmp = built.nodes.find((n) => n.id === "ghost_cmp")!;

  // 同列两个 9:16 media_image 纵向间距 >= 40px
  const topNode = imgA.position.y <= imgB.position.y ? imgA : imgB;
  const botNode = imgA.position.y <= imgB.position.y ? imgB : imgA;
  assert.ok(
    botNode.position.y >= topNode.position.y + topNode.height + 40,
    `同列大节点纵向不得重叠: top.bottom=${topNode.position.y + topNode.height}, bot.y=${botNode.position.y}`,
  );

  // 右侧列与左侧列横向间距 >= 40px
  assert.ok(
    cmp.position.x >= Math.max(imgA.position.x + imgA.width, imgB.position.x + imgB.width) + 40,
    "相邻列大宽度节点横向不得重叠",
  );

  // 幽灵节点使用真实类尺寸且水平/垂直间距 >= 40px
  assert.ok(ghostImg.height >= 300, `media_image 幽灵节点应使用真实高度，实际 ${ghostImg.height}`);
  assert.ok(ghostCmp.width >= 350, `compare_picker 幽灵节点应使用真实宽度，实际 ${ghostCmp.width}`);
  assert.ok(
    ghostImg.position.x >= cmp.position.x + cmp.width + 40,
    "幽灵节点不得压在右侧现有宽节点上",
  );
  assert.ok(
    ghostCmp.position.y >= ghostImg.position.y + ghostImg.height + 40,
    `多个幽灵节点纵向间距应 >= 40px，实际 gap=${ghostCmp.position.y - (ghostImg.position.y + ghostImg.height)}`,
  );
});

test("Track 2 #5：applyThemeToDocument 同步 --canvas-bg 与 --canvas-dot", () => {
  const props = new Map<string, string>();
  const fakeDoc = {
    documentElement: {
      dataset: {} as Record<string, string>,
      style: {
        setProperty: (k: string, v: string) => props.set(k, v),
      },
    },
  };
  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = fakeDoc;
  try {
    const theme = resolveTheme({ presetId: "mist-green" });
    applyThemeToDocument(theme);
    assert.equal(props.get("--calcite-canvas-bg"), theme.canvasBg);
    assert.equal(props.get("--calcite-dot-color"), theme.dotColor);
    assert.equal(props.get("--calcite-canvas-dot"), theme.dotColor);
    assert.equal(props.get("--canvas-bg"), theme.canvasBg);
    assert.equal(props.get("--canvas-dot"), theme.dotColor);
  } finally {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
  }
});

test("Track 2 #4/#5/#6/#7：顶栏防遮挡 + 主题色板全宽 4 列 + 右键菜单防裁切与聚焦项 + 助手工具卡/op-tag/2列分段样式", () => {
  const css = readWorkbenchStylesBundle();
  const shell = readWorkbenchShellSources();
  const ctxMenu = read("components/CanvasContextMenu.tsx");

  // #4 Topbar: 1440px 保留 .ver-pill，branch-picker 不截断，5 空间顶栏在 1480px 全显且彻底取消 ⋯ 进阶工具
  const mq1580 = css.match(/@media \(max-width:\s*1580px\)\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(mq1580.length > 0);
  assert.doesNotMatch(mq1580, /\.ver-pill\s*\{\s*display:\s*none/, "1440px 视口不得隐藏 .ver-pill");
  assert.match(css, /\.branch-picker\s*\{[^}]*min-width:\s*82px/);
  const mq1480 = css.match(/@media \(max-width:\s*1480px\)\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(mq1480.length > 0);
  assert.doesNotMatch(mq1480, /display:\s*none/, "5 空间顶栏在 1480px 不得隐藏任何导航 Tab");
  assert.doesNotMatch(shell, /topbar-more-btn/);

  // #5 Theme swatches & 4-col grid
  assert.match(css, /\.theme-preset-grid\s*\{[^}]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(css, /@media \(max-width:\s*860px\)\s*\{[\s\S]*?\.theme-preset-grid\s*\{[^}]*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(css, /\.theme-preset-swatch\s*\{[^}]*width:\s*100%;[^}]*align-self:\s*stretch;/);

  // #6 ContextMenu viewport clamp + focus node item
  assert.match(ctxMenu, /useLayoutEffect/);
  assert.match(ctxMenu, /maxHeight:\s*"calc\(100vh - 16px\)"/);
  assert.match(ctxMenu, /overflowY:\s*"auto"/);
  assert.match(ctxMenu, /data-testid="ctx-focus-node"/);
  assert.match(ctxMenu, /聚焦大窗编辑/);
  assert.match(ctxMenu, /data-testid="ctx-open-editor"/);

  // #7 Assistant interleaved tool cards + op-tag nowrap + 2-col seg-control
  assert.match(css, /\.assistant-tools\s+\.tool-call,\s*\n?\.msg-assistant\s+\.tool-call\s*\{/);
  assert.match(css, /\.assistant-tools\s+\.tool-call\.err,\s*\n?\.msg-assistant\s+\.tool-call\.err\s*\{/);
  assert.match(css, /\.prop-op-list\s+\.op-tag\s*\{[^}]*white-space:\s*nowrap;[^}]*flex-shrink:\s*0;/);
  assert.match(css, /\.seg-control\.cols-2\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
});

test("Phase3-MCP UI 回归：splitMcpArgs 引号参数解析、错误内联展示与 Inspector 热刷新监听", () => {
  const mcpMenu = readFileSync(new URL("../components/ToolsMcpMenu.tsx", import.meta.url), "utf8");
  const inspector = readInspectorUnitSources();
  assert.match(mcpMenu, /export function splitMcpArgs/);
  assert.match(mcpMenu, /CALCITE_MCP_CHANGED_EVENT\s*=\s*"calcite:mcp-changed"/);
  assert.match(mcpMenu, /data-testid=\{`mcp-card-error-\$\{srv\.id\}`\}/);
  assert.match(inspector, /addEventListener\("calcite:mcp-changed"/);
  assert.match(inspector, /draft\.toolMode !== "none" && mcpCatalog/);
});
