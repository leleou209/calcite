/**
 * Wave 22 自动化回归套件（W22-1 ～ W22-7）：
 * - W22-1：source/sink/gate 真实原语端口、删空自定义端口不复活、gate reject 边映射
 * - W22-2：resolveEdgeTargetHandle 具名输入端回落、planAutoInputPortOnConnect 自动建口与被动 source 转换
 * - W22-3：暂停态浮动控制条、TopBar 完整状态、SSE 白名单、ServerTruthStore pausingState 复位、状态灯样式
 * - W22-4：minor 轻同步、拆分定时器、mediaRevision 缓存刷新
 * - W22-5：resolveMediaUrl（mount:// / assets/ / ticket / cacheKey）、卡片态画板预览与节点摘要、Web 401/graph.apply 修正
 * - W22-6：Inspector 原子批量 setDraftPaths、AssistantDrawer 安全撤销与按提案预览、FlowCanvas applyOps/unpin
 * - W22-7：DemoDaemon 10 个补齐 RPC + run.pause/resume/cancel + mark_proposal_applied + subscribeGraph
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  readAssistantUnitSources,
  readEditorsAndTerminalUnitSources,
  readInspectorUnitSources,
  readNodeUnitSources,
  readWorkbenchShellSources,
  readWorkbenchStylesBundle,
} from "./support/read-sources.ts";
import {
  buildFlowGraph,
  handlesForNode,
  planAutoInputPortOnConnect,
  resolveEdgeTargetHandle,
  sourceHandleForEdge,
} from "../lib/flow-graph.ts";
import { appendCacheBuster, parseMountUri, resolveMediaUrl } from "../lib/media-url.ts";
import { ServerTruthStore } from "../store/server-truth.ts";
import { DemoDaemon } from "../api/demo-daemon.ts";
import type { NodeInstance, Topology } from "../types.ts";

test("W22-1 原语真实端口（source 0 入 1 出 / sink 1 入 0 出 / gate 含 reject）与显式删空自定义端口", () => {
  const srcNode: NodeInstance = {
    uid: "n_src",
    primitive: "source",
    overrides: {},
    lifecycle: "active",
    execMode: "active",
  };
  const srcHandles = handlesForNode(srcNode, "source", undefined, { isBoard: true });
  assert.equal(srcHandles.targets.length, 0, "source 默认必须 0 个左侧输入点");
  assert.equal(srcHandles.sources.length, 1, "source 默认必须只有 1 个输出点（无 ERROR 点）");
  assert.equal(srcHandles.sources[0]?.dataType, "image");

  const sinkNode: NodeInstance = {
    uid: "n_sink",
    primitive: "sink",
    overrides: {},
    lifecycle: "active",
    execMode: "active",
  };
  const sinkHandles = handlesForNode(sinkNode, "sink");
  assert.equal(sinkHandles.targets.length, 1);
  assert.equal(sinkHandles.sources.length, 0, "sink 默认必须 0 个右侧输出点");

  const gateNode: NodeInstance = {
    uid: "n_gate",
    primitive: "gate",
    overrides: {},
    lifecycle: "active",
    execMode: "active",
  };
  const gateHandles = handlesForNode(gateNode, "gate");
  assert.equal(gateHandles.sources.some((s) => s.id === "reject"), true, "gate 必须渲染 reject 输出口");
  assert.equal(sourceHandleForEdge({ kind: "reject" }, "gate"), "reject", "gate 的 reject 边必须挂在 reject 口");

  // 显式清空自定义端口数组（[]）不得回退复活默认端口
  const workerNode: NodeInstance = {
    uid: "n_w",
    primitive: "worker",
    overrides: {},
    lifecycle: "active",
    execMode: "active",
  };
  const emptied = handlesForNode(workerNode, "worker", { inputs: [], outputs: [] });
  assert.equal(emptied.targets.length, 0, "显式 inputs: [] 必须保留 0 输入口");
  assert.equal(emptied.sources.length, 0, "显式 outputs: [] 必须保留 0 输出口");
});

test("W22-2 resolveEdgeTargetHandle 具名回落 & planAutoInputPortOnConnect 自动建口 + 被动 source 合法化", () => {
  const customWorker: NodeInstance = {
    uid: "n_json",
    primitive: "worker",
    overrides: {
      ports: {
        inputs: [{ id: "json_in", label: "JSON 数据", dataType: "json" }],
      },
    },
    lifecycle: "active",
    execMode: "active",
  };
  assert.equal(
    resolveEdgeTargetHandle(customWorker, "worker", customWorker.overrides.ports, undefined),
    "json_in",
    "未指定 toPort 时应回落到目标节点首个真实输入端口 json_in 而非硬编码 in",
  );

  // 目标是 0 输入端口的 source 节点 → 自动新建输入口并标记 convertPassiveSource
  const srcNode: NodeInstance = {
    uid: "n_src",
    primitive: "source",
    overrides: { source: { mode: "text", active: true } },
    lifecycle: "active",
    execMode: "active",
  };
  const planForSource = planAutoInputPortOnConnect({
    targetNode: srcNode,
    targetCategory: "source",
    targetSourceConfig: srcNode.overrides.source,
    srcSpec: { id: "required", label: "上游文案", dataType: "text" },
  });
  assert.equal(planForSource.mode, "auto_created");
  assert.equal(planForSource.targetPortId, "in");
  assert.equal(planForSource.convertPassiveSource, true);
  assert.equal(planForSource.nextPorts?.inputs?.length, 1);
  assert.equal(planForSource.nextPorts?.inputs?.[0]?.dataType, "text");

  // 目标单入端口（multiple: false）已被占满 → 自动追加 in_2
  const singlePortNode: NodeInstance = {
    uid: "n_single",
    primitive: "worker",
    overrides: {
      ports: {
        inputs: [{ id: "in", label: "单入", dataType: "text", multiple: false }],
      },
    },
    lifecycle: "active",
    execMode: "active",
  };
  const planOccupied = planAutoInputPortOnConnect({
    targetNode: singlePortNode,
    targetCategory: "worker",
    targetPorts: singlePortNode.overrides.ports,
    srcSpec: { id: "out", label: "图像", dataType: "image" },
    existingIncomingEdges: [
      { id: "e_old", from: "n_other", to: "n_single", kind: "required", enabled: true },
    ],
  });
  assert.equal(planOccupied.mode, "auto_created");
  assert.equal(planOccupied.nextPorts?.inputs?.length, 2);
  assert.notEqual(planOccupied.targetPortId, "in");
  // 目标为已有自定义输入口的 active source → 依然必须标记 convertPassiveSource 防止 E06
  const srcWithCustomIn: NodeInstance = {
    uid: "n_src_in",
    primitive: "source",
    overrides: {
      source: { mode: "text", active: true },
      ports: { inputs: [{ id: "in", label: "上游输入", dataType: "text", multiple: true }] },
    },
    lifecycle: "active",
    execMode: "active",
  };
  const planExistingSource = planAutoInputPortOnConnect({
    targetNode: srcWithCustomIn,
    targetCategory: "source",
    targetPorts: srcWithCustomIn.overrides.ports,
    targetSourceConfig: srcWithCustomIn.overrides.source,
    srcSpec: { id: "required", label: "文本", dataType: "text" },
  });
  assert.equal(planExistingSource.mode, "existing");
  assert.equal(planExistingSource.convertPassiveSource, true, "已有自定义输入口的 active source 连入时仍须转为 passive");
});

test("W22-5 resolveMediaUrl & buildFlowGraph 对 script/gate/sink 摘要与具名边目标补齐", () => {
  assert.deepEqual(parseMountUri("mount://workspace/boards/a.png"), {
    alias: "workspace",
    relativePath: "boards/a.png",
  });
  assert.deepEqual(parseMountUri("assets/pic.png"), {
    alias: "workspace",
    relativePath: "assets/pic.png",
  });
  assert.equal(parseMountUri("../etc/passwd"), null);
  assert.equal(parseMountUri("C:\\secret.txt"), null);

  // W22-R4 P1-1：图内 assets.import_local 产物（assets/...）在提供 graphId 时必须走 /api/assets/:graphId/...
  const graphAssetUrl = resolveMediaUrl("assets/abc123-demo.png", {
    baseUrl: "http://127.0.0.1:19421",
    graphId: "g-demo",
    ticket: "tk-999",
    cacheKey: "2-4",
  });
  assert.ok(graphAssetUrl);
  assert.match(graphAssetUrl, /\/api\/assets\/g-demo\/assets\/abc123-demo\.png\?/);
  assert.match(graphAssetUrl, /ticket=tk-999/);
  assert.match(graphAssetUrl, /v=2-4/);

  const webUrl = resolveMediaUrl("mount://docs/spec/diagram.png", {
    baseUrl: "http://127.0.0.1:19421",
    ticket: "tk-123",
    cacheKey: "3-5",
  });
  assert.ok(webUrl);
  assert.match(webUrl, /\/api\/mounts\/docs\/raw\/spec\/diagram\.png\?/);
  assert.match(webUrl, /ticket=tk-123/);
  assert.match(webUrl, /v=3-5/);
  assert.equal(appendCacheBuster("data:image/png;base64,AAA", "1-2"), "data:image/png;base64,AAA");

  const topo: Topology = {
    schemaVersion: 2,
    id: "g_summary",
    name: "Summary Graph",
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      n_script: {
        uid: "n_script",
        primitive: "script",
        overrides: { script: { runtime: "js", command: "", code: "return { content: 'hi' };" }, ports: { inputs: [{ id: "payload", label: "载荷", dataType: "json" }] } },
        lifecycle: "active",
        execMode: "active",
      },
      n_gate: {
        uid: "n_gate",
        primitive: "gate",
        overrides: { gate: { promptTemplate: "请核对上线清单" } },
        lifecycle: "active",
        execMode: "active",
      },
      n_sink: {
        uid: "n_sink",
        primitive: "sink",
        overrides: { sink: { outputPath: "dist/report.md" } },
        lifecycle: "active",
        execMode: "active",
      },
    },
    edges: {
      e1: { id: "e1", from: "n_gate", to: "n_script", kind: "reject", enabled: true },
    },
  };
  const built = buildFlowGraph({ topology: topo, prefabs: [], layout: {}, mode: "studio" });
  const scriptNode = built.nodes.find((n) => n.id === "n_script");
  const gateNode = built.nodes.find((n) => n.id === "n_gate");
  const sinkNode = built.nodes.find((n) => n.id === "n_sink");
  assert.match(scriptNode?.data.summary ?? "", /return \{ content: 'hi' \};/);
  assert.doesNotMatch(scriptNode?.data.summary ?? "", /\[js\]/);
  assert.match(gateNode?.data.summary ?? "", /请核对上线清单/);
  assert.equal(sinkNode?.data.classCard?.outputPath, "dist/report.md");
  const edge = built.edges.find((e) => e.id === "e1");
  assert.equal(edge?.sourceHandle, "reject");
  assert.equal(edge?.targetHandle, "payload");
});

test("W22-3/4 ServerTruthStore 切 Run/终态重置 pausingState 且支持 mediaRevision 递增", () => {
  const store = new ServerTruthStore();
  store.setPausingState("pausing");
  assert.equal(store.getSnapshot().pausingState, "pausing");
  const makeRunView = (runId: string, status: "completed" | "running") => ({
    derived: true as const,
    runId,
    asOfSeq: 1,
    graphId: "g-1",
    branchId: "main",
    goal: { text: "g", source: "user_supplied" as const },
    status,
    inputs: [],
    nodes: [],
    decisions: [],
    acceptance: { declared: [], checked: [], unverifiable: [] },
    assurance: "recorded",
    artifacts: [],
    costSummary: { totalUsd: 0, totalTokens: 0, byNode: {} },
  });
  store.setRunView(makeRunView("r-1", "completed"));
  assert.equal(store.getSnapshot().pausingState, "idle", "进入终态必须重置 pausingState");

  store.setPausingState("paused");
  store.setRunView(makeRunView("r-2", "running"));
  assert.equal(store.getSnapshot().pausingState, "idle", "切换到新 Run 必须重置 pausingState");

  const rev0 = store.getSnapshot().mediaRevision;
  store.bumpMediaRevision();
  assert.equal(store.getSnapshot().mediaRevision, rev0 + 1);
});

test("W22-7 DemoDaemon 对齐：10 个活跃 RPC + run.pause/resume/cancel + proposalApplied + subscribeGraph", async () => {
  const demo = new DemoDaemon();

  // 1. tools.* 全套
  const listed = await demo.rpc<{ builtinTools: unknown[]; mcpServers: Array<{ id: string; enabled: boolean }> }>("tools.list", {});
  assert.ok(listed.builtinTools.length >= 10);
  const upserted = await demo.rpc<{ id: string }>("tools.upsert_mcp", {
    id: "custom-mcp",
    name: "Custom MCP",
    transport: "http",
    url: "https://example.test/mcp",
  });
  assert.equal(upserted.id, "custom-mcp");
  const toggled = await demo.rpc<{ id: string; enabled: boolean }>("tools.toggle_mcp", { id: "custom-mcp", enabled: false });
  assert.equal(toggled.enabled, false);
  const tested = await demo.rpc<{ ok: boolean }>("tools.test_mcp", { id: "custom-mcp" });
  assert.equal(tested.ok, true);
  const imported = await demo.rpc<{ imported: unknown[] }>("tools.import_mcp_json", {
    rawJson: JSON.stringify({ mcpServers: { docs: { command: "npx", args: ["-y", "docs-mcp"] } } }),
  });
  assert.equal(imported.imported.length, 1);
  const removed = await demo.rpc<{ ok: boolean }>("tools.remove_mcp", { id: "custom-mcp" });
  assert.equal(removed.ok, true);

  // 2. script.dry_run / mounts.mkdir / mounts.parse_office / project.prune
  const dry = await demo.rpc<{ ok: boolean; content: string }>("script.dry_run", {
    runtime: "js",
    code: "return { content: 'demo' };",
    sampleInput: "hello",
  });
  assert.equal(dry.ok, true);
  const mk = await demo.rpc<{ ok: boolean; uri: string }>("mounts.mkdir", { alias: "workspace", relativePath: "notes/sub" });
  assert.equal(mk.ok, true);
  const parsed = await demo.rpc<{ markdown: string }>("mounts.parse_office", { alias: "workspace", relativePath: "report.pdf" });
  assert.ok(parsed.markdown.length > 0);
  const pruned = await demo.rpc<{ ok: boolean; removed: number }>("project.prune", {});
  assert.equal(pruned.ok, true);

  // 3. subscribeGraph 推送真实 graph_version_bumped（含 minor）
  const graphs = await demo.rpc<Array<{ graphId: string }>>("workspace.list_graphs", {});
  const gid = graphs[0]!.graphId;
  const loaded = await demo.rpc<{ version?: number; graph?: { version: number }; topology?: { version: number } }>("graph.load", { graphId: gid });
  const baseVersion = loaded.graph?.version ?? loaded.topology?.version ?? loaded.version ?? 1;
  const graphEvents: Array<{ type: string; seq: number; data?: Record<string, unknown> }> = [];
  const sub = demo.subscribeGraph(gid, (ev) => {
    graphEvents.push({ type: ev.type, seq: ev.seq, data: ev.data as Record<string, unknown> | undefined });
  });
  await demo.rpc("graph.apply", {
    graphId: gid,
    baseVersion,
    mode: "minor",
    idempotencyKey: "w22-demo-minor-1",
    ops: [{ op: "update_graph_meta", patch: { description: "minor test" } }],
  });
  sub.close();
  assert.ok(graphEvents.some((e) => e.type === "graph_version_bumped" && e.data?.minor === true));

  // 4. run.pause / run.resume / run.cancel 真实改态并推送事件
  const started = await demo.rpc<{ runId: string }>("run.start", { graphId: gid, goal: "demo pause test" });
  const runEvs: string[] = [];
  const rsub = demo.subscribeRun(started.runId, (ev) => runEvs.push(ev.type), { afterSeq: 0 });
  await demo.rpc("run.pause", { runId: started.runId });
  const viewPaused = await demo.rpc<{ status: string }>("run.view", { runId: started.runId });
  assert.equal(viewPaused.status, "paused");
  await demo.rpc("run.resume", { runId: started.runId });
  await demo.rpc("run.cancel", { runId: started.runId });
  const viewCancelled = await demo.rpc<{ status: string }>("run.view", { runId: started.runId });
  assert.equal(viewCancelled.status, "cancelled");
  rsub.close();
  assert.ok(runEvs.includes("run_paused"));
  assert.ok(runEvs.includes("run_resumed"));
  assert.ok(runEvs.includes("run_cancelled"));
});

test("W22 静态结构防回归：CalciteFlowNode 真原语 / Inspector 原子多路径 / AssistantDrawer 安全撤销 / 唯一 splitter", () => {
  const nodeCard = readNodeUnitSources();
  assert.doesNotMatch(nodeCard, /primitive:\s*"worker"\s+as\s+const/, "严禁退回硬编码 worker");
  assert.match(nodeCard, /data-node-uid=\{data\.uid\}/);

  const inspector = readInspectorUnitSources();
  assert.match(inspector, /setDraftPaths\(/);
  assert.match(inspector, /topologyRef\.current/);
  assert.match(inspector, /resolveMediaUrl/);
  assert.match(inspector, /canLoadLocalMedia/);
  assert.match(inspector, /graphId:\s*topology\.id/);

  const drawer = readAssistantUnitSources();
  assert.match(drawer, /previewingProposalId/);
  assert.match(drawer, /已有后续版本/);

  const app = readWorkbenchShellSources();
  assert.match(app, /data-testid="splitter-right-drawer"/);
  assert.match(app, /data-testid="splitter-assistant-drawer"/);
  assert.match(app, /refreshTopologyLight/);
  assert.match(app, /pendingMajorTopologyRefreshRef/);
  assert.match(app, /"run_paused"/);
  assert.match(app, /"node_started"/);

  const editor = readEditorsAndTerminalUnitSources();
  assert.doesNotMatch(editor, /\breason:\s*`编辑器更新/, "graph.apply 严禁使用非法 reason 字段");
  assert.match(editor, /idempotencyKey:/);

  const css = readWorkbenchStylesBundle();
  assert.match(css, /\.status-dot\.paused/);
  assert.match(css, /\.status-dot\.interrupted/);
  assert.match(css, /\.status-dot\.cancelled/);
});
