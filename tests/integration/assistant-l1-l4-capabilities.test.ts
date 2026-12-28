/**
 * L1–L4 渐进式 AI 助手后端工具、运行期权限分层与 Daemon/RPC 接线全量集成测试。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutorFactoryV2, GraphTopologyDef, NodeRequestV2, NodeResultV2 } from "@calcite/contract";
import {
  ASSISTANT_TOOL_NAMES,
  ASSISTANT_WRITE_OR_EXEC_TOOLS,
  COPILOT_TOOL_NAMES,
  assertAssistantToolAllowlist,
  buildAssistantTools,
  InMemoryProposalSink,
  summarizeToolResult,
  type AssistantInspectPorts,
  type AssistantPermissionTier,
  type SessionRunner,
} from "@calcite/copilot";
import { createEmptyChamber, GraphPackageStore } from "@calcite/graph";
import { LAYOUT_DELIVERY_MEDIA_RESERVE_H, PrefabRegistry } from "@calcite/prefab";
import { createAssistantInspectPorts, createCalciteDaemon, createWorkspaceFileReaders, MountRegistry } from "@calcite/daemon";

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function parseToolOutput(raw: unknown): { isError: boolean; text: string; json?: Record<string, unknown> } {
  const res = raw as { content: Array<{ type: string; text: string }> };
  const text = res.content[0]?.text ?? "";
  if (text.startsWith("ERROR:")) {
    return { isError: true, text };
  }
  return { isError: false, text, json: JSON.parse(text) as Record<string, unknown> };
}

/** 构造合法的 2x3 最小 PNG 二进制用于测试多模态尺寸探测与 base64 预览。 */
function makeMinimalPng(width = 2, height = 3): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  const crc = Buffer.alloc(4);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc]);
}

async function waitForRunTerminal(
  controller: { view(runId: string): Promise<{ status: string }> },
  runId: string,
  timeoutMs = 5000,
): Promise<{ status: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await controller.view(runId);
    if (["completed", "failed", "blocked", "cancelled"].includes(v.status)) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  return controller.view(runId);
}

async function waitForPendingGate(
  controller: { pendingGates(): Array<{ id: string; graphId: string; runId: string; nodeUid: string }> },
  graphId: string,
  timeoutMs = 5000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = controller.pendingGates().find((g) => g.graphId === graphId);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 25));
  }
  return undefined;
}

// ═══════════════════════════════════════════════════════════
// 1. 白名单红线 + 权限分层硬拦截（readonly / copilot / autonomous）
// ═══════════════════════════════════════════════════════════

test("白名单红线：COPILOT_TOOL_NAMES=4、ASSISTANT_TOOL_NAMES=34，拒绝越权工具", () => {
  assert.equal(COPILOT_TOOL_NAMES.length, 4);
  assert.equal(ASSISTANT_TOOL_NAMES.length, 34);
  assertAssistantToolAllowlist([...ASSISTANT_TOOL_NAMES]);
  for (const forbidden of ["bash", "write", "edit", "read", "mcp__demo__tool"]) {
    assert.throws(
      () => assertAssistantToolAllowlist([...ASSISTANT_TOOL_NAMES, forbidden]),
      /越权工具/,
      `必须拒绝越权工具：${forbidden}`,
    );
  }
  assert.ok(ASSISTANT_WRITE_OR_EXEC_TOOLS.has("apply_proposal"));
  assert.ok(ASSISTANT_WRITE_OR_EXEC_TOOLS.has("edit_chamber"));
  assert.ok(ASSISTANT_WRITE_OR_EXEC_TOOLS.has("manage_pending_gates"));
  assert.equal(ASSISTANT_WRITE_OR_EXEC_TOOLS.has("inspect_media_asset"), false);
  assert.equal(ASSISTANT_WRITE_OR_EXEC_TOOLS.has("list_tools_and_mcp"), false);
});

test("权限分层硬执行：readonly 零触发写端口；copilot 需 confirm；autonomous 允许试跑/草稿但闸门与快照仍需 confirm", async () => {
  const ws = tmpDir("calcite-tier-");
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();

    let portCalls = 0;
    const spy = <T>(val: T) => {
      return () => {
        portCalls += 1;
        return val;
      };
    };

    const inspect: AssistantInspectPorts = {
      listRuns: () => [],
      runView: () => ({}),
      runTools: () => [],
      listEntries: () => [],
      readBlackboard: () => ({}),
      listConfiguredModels: () => [],
      startRun: spy({ runId: "r_trial" }),
      stopRun: spy({ stopped: true }),
      applyProposal: spy({ ok: true, version: 1, minor: true }),
      editChamber: spy({ ok: true, chamberPath: ["ch1"], innerNodeCount: 1 }),
      wrapIntoChamber: spy({ ok: true, chamberUid: "ch_new", wrappedCount: 1 }),
      arrangeLayout: spy({ ok: true, action: "auto_layout", updatedNodeCount: 2 }),
      controlNodeState: spy({ ok: true, action: "reset_session", nodeUid: "n1" }),
      startChamberTest: spy({ runId: "r_ch", chamberGraphId: "g1__ch_ch1" }),
      inspectMediaAsset: () => ({ uri: "a.png", exists: true, kind: "image", mimeType: "image/png", sizeBytes: 12 }),
      compareRuns: () => ({ runIdA: "r1", runIdB: "r2", costDeltaUsd: 0.01, changedNodeCount: 1 }),
      inspectRunMetrics: () => ({ runId: "r1", totalDurationMs: 120, hints: [] }),
      updateKnowledge: spy({ ok: true, target: "environment_md" }),
      manageWorkbenchAssets: (inp) => {
        if (inp.action === "diff_versions") {
          return { action: "diff_versions", addedNodes: [], removedNodes: [], modifiedNodes: [] };
        }
        portCalls += 1;
        return { action: inp.action, ok: true, version: 2 };
      },
      listToolsAndMcp: () => ({ mcpServers: [], builtinTools: [] }),
      managePendingGates: (inp) => {
        if (inp.action === "list") return { graphId: inp.graphId, count: 0, gates: [] };
        portCalls += 1;
        return { ok: true, action: inp.action, gateId: inp.gateId };
      },
    };

    const makeMap = (tier: AssistantPermissionTier) =>
      new Map(
        buildAssistantTools({
          graphId: "g1",
          store,
          prefabs,
          sink: new InMemoryProposalSink(),
          inspect,
          permissionTier: tier,
        }).map((t) => [t.name, t]),
      );

    const exec = async (map: Map<string, any>, name: string, params: Record<string, unknown>) =>
      parseToolOutput(await map.get(name)!.execute("c1", params, undefined, undefined, {}));

    // A. readonly：全部写/运行操作在触及任何端口之前即硬拦截
    const ro = makeMap("readonly");
    const roWriteCases: Array<[string, Record<string, unknown>]> = [
      ["apply_proposal", { proposal: { ops: [] }, confirm: true }],
      ["start_run", { budgetUsd: 1 }],
      ["stop_run", { runId: "r1" }],
      ["edit_chamber", { chamberPath: ["ch1"], ops: [{ op: "update_graph_meta", patch: { name: "x" } }], confirm: true }],
      ["wrap_into_chamber", { nodeUids: ["n1"], chamberUid: "ch2", confirm: true }],
      ["arrange_layout", { action: "auto_layout" }],
      ["control_node_state", { action: "reset_session", nodeUid: "n1" }],
      ["start_chamber_test", { chamberPath: ["ch1"], budgetUsd: 1 }],
      ["update_knowledge", { target: "environment_md", title: "t", content: "c", confirm: true }],
      ["manage_workbench_assets", { action: "create_snapshot", confirm: true }],
      ["manage_pending_gates", { action: "approve", gateId: "g1", confirm: true }],
    ];
    for (const [toolName, args] of roWriteCases) {
      const out = await exec(ro, toolName, args);
      assert.equal(out.isError, true, `readonly 必须拒绝 ${toolName}`);
      assert.match(out.text, /只读顾问/);
    }
    assert.equal(portCalls, 0, "readonly 模式下严禁触达任何写/运行端口");

    // readonly 下只读子动作与只读工具保持放行
    assert.equal((await exec(ro, "manage_workbench_assets", { action: "diff_versions" })).isError, false);
    assert.equal((await exec(ro, "manage_pending_gates", { action: "list" })).isError, false);
    assert.equal((await exec(ro, "inspect_media_asset", { uri: "a.png" })).isError, false);
    assert.equal((await exec(ro, "compare_runs", { runIdA: "r1", runIdB: "r2" })).isError, false);
    assert.equal((await exec(ro, "inspect_run_metrics", {})).isError, false);
    assert.equal((await exec(ro, "list_tools_and_mcp", {})).isError, false);

    // B. copilot：写操作须 confirm=true；纯视觉 arrange_layout 与试跑放行
    const cp = makeMap("copilot");
    assert.equal((await exec(cp, "apply_proposal", { proposal: { ops: [] }, confirm: false })).isError, true);
    assert.equal((await exec(cp, "edit_chamber", { chamberPath: ["ch1"], ops: [{ op: "update_graph_meta", patch: { name: "x" } }] })).isError, true);
    assert.equal((await exec(cp, "wrap_into_chamber", { nodeUids: ["n1"], chamberUid: "ch2" })).isError, true);
    assert.equal((await exec(cp, "update_knowledge", { target: "environment_md", title: "t", content: "c" })).isError, true);
    assert.equal((await exec(cp, "manage_workbench_assets", { action: "create_snapshot" })).isError, true);
    assert.equal((await exec(cp, "manage_pending_gates", { action: "approve", gateId: "gate1" })).isError, true);
    // 纯视觉排版无需 confirm
    assert.equal((await exec(cp, "arrange_layout", { action: "auto_layout" })).isError, false);
    // 传 confirm=true 后写操作放行
    assert.equal((await exec(cp, "apply_proposal", { proposal: { ops: [] }, confirm: true })).isError, false);

    // C. autonomous：试跑（budget<=5）和草稿编辑免 confirm，但闸门审批与快照/克隆/建图/预制件仍必须 confirm=true
    const auto = makeMap("autonomous");
    assert.equal((await exec(auto, "start_run", { budgetUsd: 2 })).isError, false);
    assert.equal((await exec(auto, "start_run", { budgetUsd: 10 })).isError, true, "autonomous 下 budgetUsd>5 仍须拦截");
    assert.equal((await exec(auto, "start_chamber_test", { chamberPath: ["ch1"], budgetUsd: 2 })).isError, false);
    assert.equal((await exec(auto, "start_chamber_test", { chamberPath: ["ch1"], budgetUsd: 6 })).isError, true);
    assert.equal((await exec(auto, "apply_proposal", { proposal: { ops: [] } })).isError, false);
    assert.equal((await exec(auto, "edit_chamber", { chamberPath: ["ch1"], ops: [{ op: "update_graph_meta", patch: { name: "x" } }] })).isError, false);
    assert.equal((await exec(auto, "wrap_into_chamber", { nodeUids: ["n1"], chamberUid: "ch2" })).isError, false);
    assert.equal((await exec(auto, "update_knowledge", { target: "environment_md", title: "t", content: "c" })).isError, false);
    // 闸门与高影响资产操作在 autonomous 下依然需要 confirm=true
    assert.equal((await exec(auto, "manage_pending_gates", { action: "approve", gateId: "gate1" })).isError, true);
    assert.equal((await exec(auto, "manage_pending_gates", { action: "approve", gateId: "gate1", confirm: true })).isError, false);
    assert.equal((await exec(auto, "manage_workbench_assets", { action: "create_snapshot" })).isError, true);
    assert.equal((await exec(auto, "manage_workbench_assets", { action: "create_snapshot", confirm: true })).isError, false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// 2. 真实 Daemon 端到端：L1 / L2 / L3 全部 12 工具 + RPC 透传
// ═══════════════════════════════════════════════════════════

test("端到端真实 Daemon：L1–L3 全部 12 个受控工具 + RPC permissionTier/attachments 透传", async () => {
  const ws = tmpDir("calcite-l1l4-e2e-");
  let runSeq = 0;
  let capturedPrompt = "";
  let capturedReadonlyApplyError = "";

  const mockRunner: SessionRunner = {
    async createSession(deps) {
      capturedPrompt = deps.systemPrompt;
      const tools = deps.tools as Array<{ name: string; execute: (...args: any[]) => Promise<unknown> }>;
      return {
        getActiveToolNames: () => [...ASSISTANT_TOOL_NAMES],
        getLastAssistantText: () => "ok",
        async run() {
          const applyTool = tools.find((t) => t.name === "apply_proposal")!;
          const out = parseToolOutput(
            await applyTool.execute("c-ro", { proposal: { ops: [] }, confirm: true }, undefined, undefined, {}),
          );
          capturedReadonlyApplyError = out.text;
        },
        async dispose() {},
      };
    },
  };

  const executorFactory: ExecutorFactoryV2 = {
    async create(node, createCtx) {
      return {
        nodeUid: node.uid,
        async execute(req: NodeRequestV2): Promise<NodeResultV2> {
          if (node.primitive === "source") {
            return { content: node.config.source?.defaultContent ?? "initial input" };
          }
          if (node.primitive === "worker") {
            const cost = runSeq === 1 ? 0.01 : 0.03;
            return {
              content: `worker(${node.uid})#${runSeq}: ${req.input}`,
              cost: {
                inputTokens: 100 * runSeq,
                outputTokens: 50 * runSeq,
                cacheReadTokens: 10,
                estimatedUsd: cost,
                durationMs: 25 * runSeq,
                model: "mock-model",
              },
            };
          }
          if (node.primitive === "gate") {
            const decision = await req.hooks!.askGate!({
              id: `gate-${node.uid}-${req.entry}`,
              graphId: createCtx.graphId,
              runId: createCtx.runId,
              branchId: createCtx.branchId,
              nodeUid: node.uid,
              entry: req.entry,
              prompt: "请审批",
              currentPayload: req.input,
              options: ["approve", "reject"],
              allowEditPayload: true,
              requestedAt: Date.now(),
            });
            return {
              content: decision.editedPayload ?? `gate:${decision.action}`,
              verdict: decision.action === "reject" ? "REJECT" : "PASS",
              reason: decision.reason,
            };
          }
          return { content: req.input };
        },
        async reset() {},
        refresh() {},
        dispose() {},
      };
    },
  };

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    modelService: null,
    executorFactory,
    copilotRunner: mockRunner,
  });

  try {
    // ── 校验 RPC 方法数不受影响 + assistant.send_message 透传 permissionTier & attachments ──
    const methodsRes = await daemon.router.dispatch({ id: 1, method: "system.list_methods", params: {} });
    assert.ok("result" in methodsRes);
    const methods = methodsRes.result as string[];
    assert.ok(methods.includes("assistant.send_message"));
    assert.equal(methods.includes("assistant.set_permission_tier"), false, "不得新增多余 RPC 方法");

    // 准备主图 g_main（含 source -> w1 -> w2 -> sink + knowledge_1 + chamber_1）
    const emptyChamber = createEmptyChamber({
      id: "ch1_inline",
      name: "子室1",
      inputs: [{ id: "in", label: "主输入", dataType: "text", role: "required" }],
      outputs: [{ id: "out", label: "主输出", dataType: "text", role: "normal" }],
    });
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();

    const mainTopo: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g_main",
      name: "主图",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {},
      nodes: {
        src_1: {
          uid: "src_1",
          primitive: "source",
          overrides: { label: "源", source: { active: true, supply: "infinite", defaultContent: "hello" } },
          lifecycle: "active",
          execMode: "active",
        },
        w1: {
          uid: "w1",
          prefabId: "builtin:agent",
          primitive: "worker",
          overrides: { label: "写手1", persona: "写初稿" },
          lifecycle: "active",
          execMode: "active",
        },
        w2: {
          uid: "w2",
          prefabId: "builtin:agent",
          primitive: "worker",
          overrides: { label: "写手2", persona: "润色" },
          lifecycle: "active",
          execMode: "active",
        },
        sink_1: {
          uid: "sink_1",
          primitive: "sink",
          overrides: { label: "交付", sink: { writeFile: false, outputPath: "", format: "raw" } },
          lifecycle: "active",
          execMode: "active",
        },
        kb_1: {
          uid: "kb_1",
          prefabId: "builtin:knowledge-rag",
          primitive: "script",
          overrides: {
            label: "错题本",
            knowledge: { storeKind: "mistake_book", entries: [] },
          },
          lifecycle: "active",
          execMode: "active",
        },
        ch1: {
          uid: "ch1",
          prefabId: "builtin:chamber",
          primitive: "subgraph",
          overrides: {
            label: "初始室",
            ports: emptyChamber.ports,
            subgraph: {
              targetGraphId: "",
              inputMap: {},
              outputMap: {},
              mode: "chamber",
              inlineGraph: emptyChamber.inlineGraph,
              inlineLayout: emptyChamber.inlineLayout,
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: { id: "e1", from: "src_1", to: "w1", kind: "required", enabled: true },
        e2: { id: "e2", from: "w1", to: "w2", kind: "required", enabled: true },
        e3: { id: "e3", from: "w2", to: "sink_1", kind: "required", enabled: true },
      },
    };
    daemon.controller.createGraph({ graphId: "g_main", name: "主图" });
    store.commitVersion(mainTopo, { message: "init" });

    // RPC 透传 permissionTier="readonly" 与 attachments
    const thRes = await daemon.router.dispatch({
      id: 2,
      method: "assistant.create_thread",
      params: { graphId: "g_main", title: "测试线程" },
    });
    assert.ok("result" in thRes);
    const threadId = (thRes.result as { threadId: string }).threadId;

    const sendRes = await daemon.router.dispatch({
      id: 3,
      method: "assistant.send_message",
      params: {
        graphId: "g_main",
        threadId,
        content: "帮我检查这张图",
        permissionTier: "readonly",
        attachments: [{ uri: "images/ref.png", mimeType: "image/png", name: "参考图.png" }],
      },
    });
    assert.ok("result" in sendRes, `assistant.send_message 失败: ${JSON.stringify(sendRes)}`);
    assert.match(capturedPrompt, /只读顾问/);
    assert.match(capturedPrompt, /参考图\.png/);
    // 渐进披露：排版/校验作为按需工具入口，固定动作教程不再重复进入 system prompt。
    assert.match(capturedPrompt, /arrange_layout/);
    assert.match(capturedPrompt, /validate_ops/);
    assert.doesNotMatch(capturedPrompt, /提交前必须先调用 arrange_layout/);
    assert.doesNotMatch(capturedPrompt, /不得在未说明的情况下提交散乱布局/);
    assert.match(capturedReadonlyApplyError, /只读顾问/);

    // 非法 permissionTier 返回 400 错误
    const badTierRes = await daemon.router.dispatch({
      id: 4,
      method: "assistant.send_message",
      params: { graphId: "g_main", threadId, content: "hi", permissionTier: "godmode" },
    });
    assert.ok("error" in badTierRes);

    // 构造真实 inspect ports（接入 daemon controller / mounts / prefabs / toolsRegistry）
    // 通过 RPC 注册含敏感 env/headers 的 MCP 服务，验证 list_tools_and_mcp 零泄露
    const mcpUpsert1 = await daemon.router.dispatch({
      id: 5,
      method: "tools.upsert_mcp",
      params: {
        id: "demo-stdio",
        name: "Demo Stdio",
        transport: "stdio",
        command: "node",
        args: ["-e", "1"],
        env: { SECRET_API_KEY: "super-secret-stdio-token" },
        enabled: true,
      },
    });
    assert.ok("result" in mcpUpsert1);
    const mcpUpsert2 = await daemon.router.dispatch({
      id: 6,
      method: "tools.upsert_mcp",
      params: {
        id: "demo-http",
        name: "Demo HTTP",
        transport: "http",
        url: "http://127.0.0.1:9999/mcp",
        headers: { Authorization: "Bearer super-secret-http-bearer" },
        enabled: true,
      },
    });
    assert.ok("result" in mcpUpsert2);

    // 直接使用真实 daemon 内的 createAssistantInspectPorts（接入同目录 toolsRegistry）
    const { ToolsMcpRegistry } = await import("../../apps/daemon/src/tools-mcp-registry.ts");
    const mounts = new MountRegistry(ws);
    const readers = createWorkspaceFileReaders({ mounts });
    const toolsRegistry = new ToolsMcpRegistry(join(ws, ".calcite", "agent"));
    const realPorts = createAssistantInspectPorts({
      workspaceDir: ws,
      controller: daemon.controller,
      mounts,
      prefabs,
      modelServiceEnabled: false,
      readers,
      toolsRegistry,
    });

    const toolsMap = new Map(
      buildAssistantTools({
        graphId: "g_main",
        store,
        prefabs,
        sink: new InMemoryProposalSink(),
        inspect: realPorts,
        permissionTier: "copilot",
      }).map((t) => [t.name, t]),
    );

    const call = async (name: string, params: Record<string, unknown>) =>
      parseToolOutput(await toolsMap.get(name)!.execute("call", params as never, undefined, undefined, {} as never));

    // ── L1.1 edit_chamber ──
    const bumpedEvents: unknown[] = [];
    const unsubGraph = daemon.eventHub.subscribeGraph("g_main", (ev) => bumpedEvents.push(ev));
    const editChRes = await call("edit_chamber", {
      chamberPath: ["ch1"],
      ops: [
        { op: "instantiate_prefab", uid: "ch_w1", prefabId: "builtin:agent", overrides: { label: "室内工人" } },
        { op: "add_edge", edge: { id: "ce1", from: "__chamber_in__", to: "ch_w1", fromPort: "in", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "ce2", from: "ch_w1", to: "__chamber_out__", toPort: "out", kind: "required", enabled: true } },
      ],
      confirm: true,
    });
    unsubGraph();
    assert.equal(editChRes.isError, false, editChRes.text);
    assert.equal(editChRes.json?.innerNodeCount, 1);
    assert.equal(editChRes.json?.version, 1, "edit_chamber 应为草稿模式，不递增正式版本号");
    assert.ok(bumpedEvents.length >= 1, "edit_chamber 必须发布 graph_version_bumped 事件");

    // ── L1.5 start_chamber_test ──
    runSeq = 1;
    const chTestRes = await call("start_chamber_test", {
      chamberPath: ["ch1"],
      chamberInputs: { in: "测试室输入" },
      budgetUsd: 1,
    });
    assert.equal(chTestRes.isError, false, chTestRes.text);
    const chRunId = String(chTestRes.json?.runId);
    assert.ok(chRunId.startsWith("run-"));
    const chView = await waitForRunTerminal(daemon.controller, chRunId);
    assert.equal(chView.status, "completed");

    // ── L1.2 wrap_into_chamber ──
    const wrapRes = await call("wrap_into_chamber", {
      nodeUids: ["w1", "w2"],
      chamberUid: "ch_wrapped",
      chamberLabel: "写作室",
      confirm: true,
    });
    assert.equal(wrapRes.isError, false, wrapRes.text);
    assert.equal(wrapRes.json?.chamberUid, "ch_wrapped");
    const afterWrap = daemon.controller.graphLoad("g_main");
    assert.ok(afterWrap.nodes["ch_wrapped"], "新室节点必须存在于主图");
    assert.equal(afterWrap.nodes["w1"], undefined, "原节点应迁入室内部");
    assert.equal(afterWrap.version, 1, "wrap_into_chamber 应保持草稿版本");

    // ── L1.3 arrange_layout（auto_layout + set_node_presentation + upsert_group + collapse_nodes）──
    const layoutAuto = await call("arrange_layout", { action: "auto_layout" });
    assert.equal(layoutAuto.isError, false, layoutAuto.text);
    const layoutPres = await call("arrange_layout", {
      action: "set_node_presentation",
      nodeUid: "src_1",
      orientation: 90,
    });
    assert.equal(layoutPres.isError, false, layoutPres.text);
    const layoutGroup = await call("arrange_layout", {
      action: "upsert_group",
      groupId: "grp_core",
      groupLabel: "主流程",
      groupColor: "#3b82f6",
      nodeUids: ["src_1", "ch_wrapped", "sink_1"],
    });
    assert.equal(layoutGroup.isError, false, layoutGroup.text);
    const layoutCollapse = await call("arrange_layout", {
      action: "collapse_nodes",
      nodeUids: ["kb_1"],
      collapsed: true,
    });
    assert.equal(layoutCollapse.isError, false, layoutCollapse.text);
    const savedLayout = daemon.controller.graphLoadLayout("g_main");
    assert.equal(savedLayout?.nodes["src_1"]?.orientation, 90);
    assert.equal(savedLayout?.nodes["kb_1"]?.collapsed, true);
    assert.equal(savedLayout?.groups?.["grp_core"]?.label, "主流程");
    assert.equal(daemon.controller.graphLoad("g_main").version, 1, "arrange_layout 绝不推进逻辑版本号");

    // ── L1.6 inspect_media_asset + 安全拦截 ──
    mkdirSync(join(ws, "media"), { recursive: true });
    writeFileSync(join(ws, "media", "sample.png"), makeMinimalPng(16, 24));
    mkdirSync(join(ws, ".git"), { recursive: true });
    writeFileSync(join(ws, ".git", "config"), "[core]\n");
    writeFileSync(join(ws, ".env"), "SECRET=123\n");

    const mediaOk = await call("inspect_media_asset", {
      uri: "media/sample.png",
      includeBase64Preview: true,
    });
    assert.equal(mediaOk.isError, false, mediaOk.text);
    assert.equal(mediaOk.json?.exists, true);
    assert.equal(mediaOk.json?.kind, "image");
    assert.equal(mediaOk.json?.mimeType, "image/png");
    assert.equal(mediaOk.json?.width, 16);
    assert.equal(mediaOk.json?.height, 24);
    assert.ok(typeof mediaOk.json?.previewBase64 === "string" && (mediaOk.json.previewBase64 as string).length > 0);

    const mediaMissing = await call("inspect_media_asset", { uri: "media/not-found.png" });
    assert.equal(mediaMissing.isError, false);
    assert.equal(mediaMissing.json?.exists, false);

    for (const dangerous of ["../outside.png", ".git/config", ".calcite/agent/tools-mcp.json", ".env"]) {
      const blocked = await call("inspect_media_asset", { uri: dangerous });
      assert.equal(blocked.isError, true, `必须拦截危险路径：${dangerous}`);
    }

    // ── L1.4 control_node_state（attach_asset + 运行后 pin_output / unpin_output / reset_session）──
    const attachRes = await call("control_node_state", {
      action: "attach_asset",
      nodeUid: "src_1",
      assetUri: "media/sample.png",
      assetName: "主视觉参考",
    });
    assert.equal(attachRes.isError, false, attachRes.text);
    const afterAttach = daemon.controller.graphLoad("g_main");
    assert.equal(afterAttach.nodes["src_1"]?.overrides.source?.attachments?.length, 1);
    assert.equal(afterAttach.nodes["src_1"]?.overrides.source?.attachments?.[0]?.name, "主视觉参考");

    // 跑两次主图用于 pin_output / compare_runs / inspect_run_metrics
    runSeq = 1;
    const runA = await daemon.controller.start({ graphId: "g_main" });
    assert.equal((await waitForRunTerminal(daemon.controller, runA.runId)).status, "completed");

    const pinRes = await call("control_node_state", { action: "pin_output", nodeUid: "src_1" });
    assert.equal(pinRes.isError, false, pinRes.text);
    const unpinRes = await call("control_node_state", { action: "unpin_output", nodeUid: "src_1" });
    assert.equal(unpinRes.isError, false, unpinRes.text);
    const resetRes = await call("control_node_state", { action: "reset_session", nodeUid: "src_1" });
    assert.equal(resetRes.isError, false, resetRes.text);

    runSeq = 2;
    const runB = await daemon.controller.start({ graphId: "g_main" });
    assert.equal((await waitForRunTerminal(daemon.controller, runB.runId)).status, "completed");

    // ── L2.7 compare_runs ──
    const cmpRes = await call("compare_runs", { runIdA: runA.runId, runIdB: runB.runId });
    assert.equal(cmpRes.isError, false, cmpRes.text);
    assert.equal(cmpRes.json?.runIdA, runA.runId);
    assert.equal(cmpRes.json?.runIdB, runB.runId);
    assert.ok(Array.isArray(cmpRes.json?.nodes) && (cmpRes.json.nodes as unknown[]).length > 0);
    assert.equal(typeof cmpRes.json?.costDeltaUsd, "number");
    assert.equal(typeof cmpRes.json?.durationDeltaMs, "number");
    assert.equal(typeof cmpRes.json?.artifactCountDelta, "number");

    // ── L2.8 inspect_run_metrics ──
    const metRes = await call("inspect_run_metrics", { runId: runB.runId });
    assert.equal(metRes.isError, false, metRes.text);
    assert.equal(metRes.json?.runId, runB.runId);
    assert.ok(Array.isArray(metRes.json?.topSlowestNodes));
    assert.ok(Array.isArray(metRes.json?.hints));

    // ── L2.9 update_knowledge（knowledge_node + environment_md）──
    const kbNodeRes = await call("update_knowledge", {
      target: "knowledge_node",
      nodeUid: "kb_1",
      title: "不要漏写验收条款",
      content: "所有交付节点必须检查产物非空",
      avoidRule: "严禁跳过质检直连交付",
      tags: ["qa", "delivery"],
      confirm: true,
    });
    assert.equal(kbNodeRes.isError, false, kbNodeRes.text);
    const afterKb = daemon.controller.graphLoad("g_main");
    const kbEntries = afterKb.nodes["kb_1"]?.overrides.knowledge?.entries ?? [];
    assert.equal(kbEntries.length, 1);
    assert.equal(kbEntries[0]?.avoidRule, "严禁跳过质检直连交付");

    const envRes = await call("update_knowledge", {
      target: "environment_md",
      title: "构建环境说明",
      content: "使用 pnpm run typecheck 做全局类型校验",
      avoidRule: "不要在 Windows 下使用 &&",
      tags: ["env"],
      confirm: true,
    });
    assert.equal(envRes.isError, false, envRes.text);
    const envPath = join(ws, ".calcite", "environment.md");
    assert.equal(existsSync(envPath), true);
    const envText = readFileSync(envPath, "utf8");
    assert.match(envText, /构建环境说明/);
    assert.match(envText, /不要在 Windows 下使用 &&/);

    // ── L3.10 manage_workbench_assets（diff_versions + create_snapshot + save_prefab_from_node + clone_graph + create_graph）──
    const diffRes = await call("manage_workbench_assets", { action: "diff_versions", versionA: 1 });
    assert.equal(diffRes.isError, false, diffRes.text);
    assert.equal(diffRes.json?.hasChanges, true);
    assert.ok((diffRes.json?.addedNodes as string[]).includes("ch_wrapped"));

    const snapRes = await call("manage_workbench_assets", {
      action: "create_snapshot",
      message: "归档室封装版本",
      confirm: true,
    });
    assert.equal(snapRes.isError, false, snapRes.text);
    assert.equal(snapRes.json?.version, 2);

    const prefabRes = await call("manage_workbench_assets", {
      action: "save_prefab_from_node",
      nodeUid: "kb_1",
      prefabId: "ws:team-mistakes",
      name: "团队错题本模板",
      confirm: true,
    });
    assert.equal(prefabRes.isError, false, prefabRes.text);
    assert.equal(prefabRes.json?.id, "ws:team-mistakes");
    assert.equal(daemon.controller.prefabGet("ws:team-mistakes").id, "ws:team-mistakes");

    const cloneRes = await call("manage_workbench_assets", {
      action: "clone_graph",
      targetGraphId: "g_clone",
      name: "克隆图",
      confirm: true,
    });
    assert.equal(cloneRes.isError, false, cloneRes.text);
    assert.equal(cloneRes.json?.graphId, "g_clone");

    const createGraphRes = await call("manage_workbench_assets", {
      action: "create_graph",
      targetGraphId: "g_fresh",
      name: "新空白图",
      confirm: true,
    });
    assert.equal(createGraphRes.isError, false, createGraphRes.text);
    assert.equal(createGraphRes.json?.graphId, "g_fresh");

    // ── L3.11 list_tools_and_mcp（零凭据泄露硬断言）──
    const mcpListRes = await call("list_tools_and_mcp", {});
    assert.equal(mcpListRes.isError, false, mcpListRes.text);
    assert.equal(mcpListRes.text.includes("super-secret-stdio-token"), false, "严禁泄露 stdio MCP env 凭据");
    assert.equal(mcpListRes.text.includes("super-secret-http-bearer"), false, "严禁泄露 http MCP headers 凭据");
    assert.equal(mcpListRes.text.includes("SECRET_API_KEY"), false);
    assert.equal(mcpListRes.text.includes("Authorization"), false);
    const mcpServers = mcpListRes.json?.mcpServers as Array<Record<string, unknown>>;
    assert.equal(mcpServers.length, 2);
    assert.equal("env" in mcpServers[0]!, false);
    assert.equal("headers" in mcpServers[1]!, false);
    assert.ok(Array.isArray(mcpListRes.json?.builtinTools) && (mcpListRes.json.builtinTools as unknown[]).length > 0);

    // ── L3.12 manage_pending_gates（list + approve with confirm）──
    const gateTopo: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g_gate",
      name: "闸门图",
      profileTags: [],
      version: 1,
      maxLoopCount: 2,
      blackboard: {},
      nodes: {
        s: {
          uid: "s",
          primitive: "source",
          overrides: { label: "源", source: { active: true, supply: "infinite", defaultContent: "待审内容" } },
          lifecycle: "active",
          execMode: "active",
        },
        g: {
          uid: "g",
          primitive: "gate",
          overrides: { label: "人工闸门", gate: { promptTemplate: "请审批", allowEditPayload: true } },
          lifecycle: "active",
          execMode: "active",
        },
        k: {
          uid: "k",
          primitive: "sink",
          overrides: { label: "交付", sink: { writeFile: false, outputPath: "", format: "raw" } },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: { id: "e1", from: "s", to: "g", kind: "required", enabled: true },
        e2: { id: "e2", from: "g", to: "k", kind: "required", enabled: true },
      },
    };
    store.commitVersion(gateTopo, { message: "gate init" });
    const gateTools = new Map(
      buildAssistantTools({
        graphId: "g_gate",
        store,
        prefabs,
        sink: new InMemoryProposalSink(),
        inspect: realPorts,
        permissionTier: "copilot",
      }).map((t) => [t.name, t]),
    );
    const callGate = async (params: Record<string, unknown>) =>
      parseToolOutput(await gateTools.get("manage_pending_gates")!.execute("g-call", params as never, undefined, undefined, {} as never));

    const gateRun = await daemon.controller.start({ graphId: "g_gate" });
    const pendingGate = await waitForPendingGate(daemon.controller, "g_gate");
    assert.ok(pendingGate, "闸门节点必须挂起等待审批");

    const listGates = await callGate({ action: "list" });
    assert.equal(listGates.isError, false);
    assert.equal(listGates.json?.count, 1);

    // 跨图隔离：g_main 下 list 不应看到 g_gate 的闸门
    const mainGates = await call("manage_pending_gates", { action: "list" });
    assert.equal(mainGates.json?.count, 0);

    // 未确认审批被拒绝
    const unconfirmedApprove = await callGate({ action: "approve", gateId: pendingGate.id });
    assert.equal(unconfirmedApprove.isError, true);

    // 确认审批放行并完成运行
    const approved = await callGate({
      action: "approve",
      gateId: pendingGate.id,
      reason: "人工确认通过",
      confirm: true,
    });
    assert.equal(approved.isError, false, approved.text);
    const gateFinal = await waitForRunTerminal(daemon.controller, gateRun.runId);
    assert.equal(gateFinal.status, "completed");

    // ── summarizeToolResult 覆盖全部 12 新工具 ──
    assert.match(summarizeToolResult("edit_chamber", { chamberPath: ["ch1"], innerNodeCount: 1 }), /已编辑子流程/);
    assert.match(summarizeToolResult("wrap_into_chamber", { chamberUid: "ch_w", wrappedCount: 2 }), /已封装子流程/);
    assert.match(summarizeToolResult("arrange_layout", { action: "auto_layout", updatedNodeCount: 3 }), /已更新画布布局/);
    assert.match(summarizeToolResult("control_node_state", { action: "pin_output", nodeUid: "w1" }), /pin_output/);
    assert.match(summarizeToolResult("start_chamber_test", { runId: "run-1" }), /已启动子流程试跑/);
    assert.match(summarizeToolResult("inspect_media_asset", { exists: true, kind: "image", width: 16, height: 24, sizeBytes: 100 }), /16×24/);
    assert.match(summarizeToolResult("compare_runs", { changedNodeCount: 1, costDeltaUsd: 0.02 }), /运行对比/);
    assert.match(summarizeToolResult("inspect_run_metrics", { totalDurationMs: 50, hints: ["a"] }), /效率指标/);
    assert.match(summarizeToolResult("update_knowledge", { target: "environment_md" }), /environment\.md/);
    assert.match(summarizeToolResult("manage_workbench_assets", { action: "diff_versions", addedNodes: ["a"], removedNodes: [], modifiedNodes: [] }), /版本对比/);
    assert.match(summarizeToolResult("list_tools_and_mcp", { mcpServers: [{}], builtinTools: [{}, {}] }), /1 个 MCP/);
    assert.match(summarizeToolResult("manage_pending_gates", { gates: [{}] }), /1 个待处理闸门/);
  } finally {
    await daemon.close("test_done");
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// 4. P1 建图排版：submit_proposal 代码层强制自动分层（不依赖模型自觉）
// ═══════════════════════════════════════════════════════════

test("P1 建图排版：submit_proposal 自动为新增节点补分层坐标，幂等且保留手动布局", async () => {
  const ws = tmpDir("calcite-autolayout-");
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    modelService: null,
  });
  const rectsOverlap = (
    a: { x: number; y: number; w: number; h: number },
    b: { x: number; y: number; w: number; h: number },
  ): boolean => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const { ToolsMcpRegistry } = await import("../../apps/daemon/src/tools-mcp-registry.ts");
    const mounts = new MountRegistry(ws);
    const readers = createWorkspaceFileReaders({ mounts });
    const toolsRegistry = new ToolsMcpRegistry(join(ws, ".calcite", "agent"));
    const ports = createAssistantInspectPorts({
      workspaceDir: ws,
      controller: daemon.controller,
      mounts,
      prefabs,
      modelServiceEnabled: false,
      readers,
      toolsRegistry,
    });

    // ── A. 全新空图：3 节点 2 连线 → 提交前自动按执行顺序从左到右分层 ──
    daemon.controller.createGraph({ graphId: "g_layout", name: "建图排版" });
    const tools = buildAssistantTools({
      graphId: "g_layout",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      inspect: ports,
      permissionTier: "copilot",
    });
    const submit = tools.find((t) => t.name === "submit_proposal")!;
    assert.match(submit.description, /提交前必须先调用 arrange_layout/, "工具描述必须包含排版硬规则");
    assert.match(submit.description, /从左到右分层/);

    const pipelineOps = [
      { op: "instantiate_prefab", uid: "lay_src", prefabId: "builtin:source-task" },
      { op: "instantiate_prefab", uid: "lay_eng", prefabId: "builtin:engineer" },
      { op: "instantiate_prefab", uid: "lay_sink", prefabId: "builtin:sink-artifact" },
      { op: "add_edge", edge: { id: "lay_e1", from: "lay_src", to: "lay_eng", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "lay_e2", from: "lay_eng", to: "lay_sink", kind: "required", enabled: true } },
    ];
    const first = parseToolOutput(
      await submit.execute("call-layout-1", { summary: "建三节点流水线", ops: pipelineOps }, undefined, undefined, {} as never),
    );
    assert.equal(first.isError, false, first.text);
    assert.equal(first.json?.layoutApplied, true, "submit_proposal 必须实际调用排版端口");
    assert.equal(first.json?.layoutUpdatedNodeCount, 3);
    assert.deepEqual(first.json?.layoutNodeUids, ["lay_src", "lay_eng", "lay_sink"]);

    const saved = daemon.controller.graphLoadLayout("g_layout");
    const src = saved?.nodes["lay_src"];
    const eng = saved?.nodes["lay_eng"];
    const sink = saved?.nodes["lay_sink"];
    assert.ok(src && eng && sink, "新增节点必须在 layout.json 里获得分层坐标");
    assert.ok(src.x < eng.x && eng.x < sink.x, `节点必须按执行顺序从左到右分层：${src.x},${eng.x},${sink.x}`);
    assert.equal(rectsOverlap(src, eng), false, "同层/相邻层节点不得重叠");
    assert.equal(rectsOverlap(eng, sink), false, "同层/相邻层节点不得重叠");
    assert.equal(rectsOverlap(src, sink), false, "同层/相邻层节点不得重叠");

    // ── B. 幂等：重复提交同一提案不得二次移动已落位节点 ──
    const second = parseToolOutput(
      await submit.execute("call-layout-2", { summary: "重复提交", ops: pipelineOps }, undefined, undefined, {} as never),
    );
    assert.equal(second.isError, false, second.text);
    assert.equal(second.json?.layoutUpdatedNodeCount, 0, "重复提交必须幂等（仅补缺失节点）");
    const savedAgain = daemon.controller.graphLoadLayout("g_layout");
    assert.deepEqual(savedAgain?.nodes["lay_src"], src);
    assert.deepEqual(savedAgain?.nodes["lay_eng"], eng);
    assert.deepEqual(savedAgain?.nodes["lay_sink"], sink);

    // ── C. 已有用户手动布局：只补新增节点，绝不覆盖既有坐标 ──
    const manualTopo: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g_manual",
      name: "手动布局图",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {},
      nodes: {
        manual_keep: {
          uid: "manual_keep",
          prefabId: "builtin:source-task",
          primitive: "source",
          overrides: { label: "用户手动摆放的源" },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {},
    };
    store.commitVersion(manualTopo, { timestamp: 1, message: "manual init" });
    daemon.controller.graphSaveLayout("g_manual", {
      schemaVersion: 1,
      graphId: "g_manual",
      nodes: { manual_keep: { x: 777, y: 555, w: 240, h: 120 } },
    });
    const manualTools = buildAssistantTools({
      graphId: "g_manual",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      inspect: ports,
      permissionTier: "copilot",
    });
    const manualSubmit = manualTools.find((t) => t.name === "submit_proposal")!;
    const manualRes = parseToolOutput(
      await manualSubmit.execute(
        "call-layout-manual",
        {
          summary: "追加下游节点",
          ops: [
            { op: "instantiate_prefab", uid: "manual_new", prefabId: "builtin:engineer" },
            { op: "add_edge", edge: { id: "manual_e1", from: "manual_keep", to: "manual_new", kind: "required", enabled: true } },
          ],
        },
        undefined,
        undefined,
        {} as never,
      ),
    );
    assert.equal(manualRes.isError, false, manualRes.text);
    const manualSaved = daemon.controller.graphLoadLayout("g_manual");
    assert.deepEqual(manualSaved?.nodes["manual_keep"], { x: 777, y: 555, w: 240, h: 120 }, "不得破坏用户手动调整的布局");
    const manualNew = manualSaved?.nodes["manual_new"];
    assert.ok(manualNew, "新增节点必须获得分层坐标");
    assert.ok(manualNew.x > 777, "新增下游节点必须排在既有上游节点右侧");
    assert.equal(
      rectsOverlap(manualNew, manualSaved!.nodes["manual_keep"]!),
      false,
      "新增节点不得与用户手动摆放的节点重叠",
    );
  } finally {
    await daemon.close("test_done");
    rmSync(ws, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// 5. P2 排版尺寸：使用有效节点尺寸 + pane 底部安全区
// ═══════════════════════════════════════════════════════════

test("P2 arrange_layout：使用有效尺寸分层，高 sink 完整落在可视区且两次排版坐标不变", async () => {
  const ws = tmpDir("calcite-layout-size-");
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    modelService: null,
  });
  // G2 实机 pane 预算：1280×648，底部控制台 40 flow，四周安全边距 24 / 顶部 16。
  const viewport = { width: 1280, height: 648, margin: 24, bottomInset: 40, topMargin: 16 };
  const usableBottom = viewport.height - viewport.bottomInset - viewport.margin;

  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const { ToolsMcpRegistry } = await import("../../apps/daemon/src/tools-mcp-registry.ts");
    const mounts = new MountRegistry(ws);
    const readers = createWorkspaceFileReaders({ mounts });
    const toolsRegistry = new ToolsMcpRegistry(join(ws, ".calcite", "agent"));
    const ports = createAssistantInspectPorts({
      workspaceDir: ws,
      controller: daemon.controller,
      mounts,
      prefabs,
      modelServiceEnabled: false,
      readers,
      toolsRegistry,
    });

    const topologyOf = (sinkLayout?: { w: number; h: number }): GraphTopologyDef => ({
      schemaVersion: 2,
      id: "g_sizes",
      name: "尺寸排版图",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {},
      nodes: {
        src: {
          uid: "src",
          prefabId: "builtin:source-task",
          primitive: "source",
          overrides: { label: "任务源" },
          lifecycle: "active",
          execMode: "active",
        },
        draw: {
          uid: "draw",
          prefabId: "builtin:media-image",
          primitive: "worker",
          overrides: { label: "绘图", mediaGen: { kind: "image", prompt: "海报", aspectRatio: "1:1" } },
          lifecycle: "active",
          execMode: "active",
        },
        sink: {
          uid: "sink",
          prefabId: "builtin:sink-artifact",
          primitive: "sink",
          overrides: { label: "交付" },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: { id: "e1", from: "src", to: "draw", kind: "required", enabled: true },
        e2: { id: "e2", from: "draw", to: "sink", kind: "required", enabled: true },
      },
    });
    store.commitVersion(topologyOf(), { timestamp: 1, message: "init" });
    // 旧版 arrange_layout 的固定占位尺寸 + 用户/画布实测的高 sink（520 flow）。
    daemon.controller.graphSaveLayout("g_sizes", {
      schemaVersion: 1,
      graphId: "g_sizes",
      nodes: {
        src: { x: 80, y: 80, w: 240, h: 120 },
        draw: { x: 420, y: 80, w: 240, h: 120 },
        sink: { x: 760, y: 80, w: 360, h: 520 },
      },
    });

    const buildTools = () =>
      new Map(
        buildAssistantTools({
          graphId: "g_sizes",
          store,
          prefabs,
          sink: new InMemoryProposalSink(),
          inspect: ports,
          permissionTier: "copilot",
        }).map((t) => [t.name, t]),
      );
    const arrange = buildTools().get("arrange_layout")!;
    const runArrange = async () =>
      parseToolOutput(
        await arrange.execute("layout-call", { action: "auto_layout", viewport }, undefined, undefined, {} as never),
      );

    const first = await runArrange();
    assert.equal(first.isError, false, first.text);
    assert.equal(first.json?.updatedNodeCount, 3);
    const saved = daemon.controller.graphLoadLayout("g_sizes");
    const src = saved?.nodes["src"];
    const draw = saved?.nodes["draw"];
    const sink = saved?.nodes["sink"];
    assert.ok(src && draw && sink);
    // 旧 240×120 占位必须升级为语义有效尺寸；用户实测的 520 高 sink 必须保留。
    assert.equal(src.w, 256);
    assert.equal(src.h, 164);
    assert.equal(draw.w, 296);
    assert.equal(draw.h, 316);
    assert.equal(sink.h, 520);
    assert.ok(src.x < draw.x && draw.x < sink.x, "三层必须从左到右排列");
    assert.ok(
      sink.y + sink.h <= usableBottom,
      `高 sink 必须完整落在 pane 可用区内（bottom ${sink.y + sink.h} > ${usableBottom}）`,
    );
    assert.ok(
      viewport.height - viewport.bottomInset - (sink.y + sink.h) >= 24,
      "底部必须保留 ≥24 flow 安全边距",
    );

    // 同图两次排版：坐标/尺寸完全一致（确定性 + 幂等）。
    const snapshot = structuredClone(saved!.nodes);
    const second = await runArrange();
    assert.equal(second.isError, false, second.text);
    assert.deepEqual(daemon.controller.graphLoadLayout("g_sizes")?.nodes, snapshot);

    // ── 无手工 sink 尺寸时：带媒体上游的 delivery 只做 560 flow 行高预留，不把 layout.h 拉高。 ──
    daemon.controller.graphSaveLayout("g_sizes", { schemaVersion: 1, graphId: "g_sizes", nodes: {} });
    const reserved = await runArrange();
    assert.equal(reserved.isError, false, reserved.text);
    const reservedSaved = daemon.controller.graphLoadLayout("g_sizes");
    const reservedSink = reservedSaved?.nodes["sink"];
    assert.ok(reservedSink);
    assert.equal(reservedSink.h, 288, "layout.h 不得写成 560，空 sink 不应被强制拉高");
    assert.ok(
      reservedSink.y + LAYOUT_DELIVERY_MEDIA_RESERVE_H <= usableBottom,
      `媒体交付节点的内容预留必须落在 pane 内（${reservedSink.y} + ${LAYOUT_DELIVERY_MEDIA_RESERVE_H} > ${usableBottom}）`,
    );
    // 预留场景同样必须幂等：第二遍不能把上一轮写入的默认 h 误判为用户自定义而丢失预留。
    const reservedSnapshot = structuredClone(reservedSaved!.nodes);
    const reservedAgain = await runArrange();
    assert.equal(reservedAgain.isError, false, reservedAgain.text);
    assert.deepEqual(daemon.controller.graphLoadLayout("g_sizes")?.nodes, reservedSnapshot);
  } finally {
    await daemon.close("test_done");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("P2 子集排版：nodeUids 子集重排不得覆盖非目标 active 节点", async () => {
  const ws = tmpDir("calcite-layout-subset-");
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    modelService: null,
  });
  const viewport = { width: 1280, height: 648, margin: 24, bottomInset: 40, topMargin: 16 };
  const usableBottom = viewport.height - viewport.bottomInset - viewport.margin;
  const rectsOverlap = (
    a: { x: number; y: number; w: number; h: number },
    b: { x: number; y: number; w: number; h: number },
  ): boolean => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const { ToolsMcpRegistry } = await import("../../apps/daemon/src/tools-mcp-registry.ts");
    const mounts = new MountRegistry(ws);
    const readers = createWorkspaceFileReaders({ mounts });
    const toolsRegistry = new ToolsMcpRegistry(join(ws, ".calcite", "agent"));
    const ports = createAssistantInspectPorts({
      workspaceDir: ws,
      controller: daemon.controller,
      mounts,
      prefabs,
      modelServiceEnabled: false,
      readers,
      toolsRegistry,
    });

    const topo: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g_subset",
      name: "子集排版图",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {},
      nodes: {
        A: {
          uid: "A",
          prefabId: "builtin:source-task",
          primitive: "source",
          overrides: { label: "固定源" },
          lifecycle: "active",
          execMode: "active",
        },
        B: {
          uid: "B",
          prefabId: "builtin:engineer",
          primitive: "worker",
          overrides: { label: "目标工程师" },
          lifecycle: "active",
          execMode: "active",
        },
        C: {
          uid: "C",
          prefabId: "builtin:sink-artifact",
          primitive: "sink",
          overrides: { label: "目标交付" },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: { id: "e1", from: "A", to: "B", kind: "required", enabled: true },
        e2: { id: "e2", from: "B", to: "C", kind: "required", enabled: true },
      },
    };
    store.commitVersion(topo, { timestamp: 1, message: "subset init" });
    // B 故意与 A 重叠，验证子集排版会避开非目标 A 而不是直接覆盖。
    const originalA = { x: 24, y: 24, w: 256, h: 164 };
    daemon.controller.graphSaveLayout("g_subset", {
      schemaVersion: 1,
      graphId: "g_subset",
      nodes: {
        A: { ...originalA },
        B: { x: 24, y: 24, w: 240, h: 120 },
        C: { x: 728, y: 16, w: 240, h: 120 },
      },
    });

    const tools = new Map(
      buildAssistantTools({
        graphId: "g_subset",
        store,
        prefabs,
        sink: new InMemoryProposalSink(),
        inspect: ports,
        permissionTier: "copilot",
      }).map((t) => [t.name, t]),
    );
    const arrange = tools.get("arrange_layout")!;
    const runArrange = async (params: Record<string, unknown>) =>
      parseToolOutput(
        await arrange.execute("layout-subset", { action: "auto_layout", viewport, ...params }, undefined, undefined, {} as never),
      );

    const subset = await runArrange({ nodeUids: ["B", "C"] });
    assert.equal(subset.isError, false, subset.text);
    assert.equal(subset.json?.updatedNodeCount, 2, "只应重排 B/C 两个目标节点");
    const saved = daemon.controller.graphLoadLayout("g_subset");
    const a = saved?.nodes["A"];
    const b = saved?.nodes["B"];
    const c = saved?.nodes["C"];
    assert.ok(a && b && c);
    assert.deepEqual(a, originalA, "非目标 A 的坐标/尺寸必须原样保留");
    assert.equal(rectsOverlap(b, a), false, "目标 B 不得覆盖非目标 A");
    assert.equal(rectsOverlap(c, a), false, "目标 C 不得覆盖非目标 A");
    assert.equal(rectsOverlap(b, c), false, "目标 B/C 之间不得互相重叠");
    assert.equal(b.w, 280, "目标节点必须使用有效尺寸而非旧 240 占位");
    assert.equal(b.h, 192);
    assert.equal(c.w, 360);
    assert.equal(c.h, 288);

    // 全图排版仍走完整分支：真实尺寸 + 底部安全区。
    const all = await runArrange({});
    assert.equal(all.isError, false, all.text);
    assert.equal(all.json?.updatedNodeCount, 3);
    const allSaved = daemon.controller.graphLoadLayout("g_subset");
    const allNodes = [allSaved?.nodes["A"]!, allSaved?.nodes["B"]!, allSaved?.nodes["C"]!];
    assert.deepEqual(
      allNodes.map((n) => `${n.w}x${n.h}`),
      ["256x164", "280x192", "360x288"],
      "全图排版必须使用真实有效尺寸",
    );
    for (const entry of allNodes) {
      assert.ok(
        entry.y + entry.h <= usableBottom,
        `全图排版节点 ${entry.w}x${entry.h} 必须落在 pane 底部安全区内`,
      );
    }
  } finally {
    await daemon.close("test_done");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("B3 新图提案 11 节点/13 边：apply 后按 rank 分列不重叠、闸门可见", async () => {
  const ws = tmpDir("calcite-g1-proposal-");
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    modelService: null,
  });
  const usableRight = 1280 - 24;

  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const { ToolsMcpRegistry } = await import("../../apps/daemon/src/tools-mcp-registry.ts");
    const mounts = new MountRegistry(ws);
    const readers = createWorkspaceFileReaders({ mounts });
    const toolsRegistry = new ToolsMcpRegistry(join(ws, ".calcite", "agent"));
    const ports = createAssistantInspectPorts({
      workspaceDir: ws,
      controller: daemon.controller,
      mounts,
      prefabs,
      modelServiceEnabled: false,
      readers,
      toolsRegistry,
    });

    daemon.controller.createGraph({ graphId: "g_g1_proposal", name: "G1 提案图" });

    // G1 复刻：3 源 → 1 工程 → f2/c1/j1 → 闸门 → p1/d1 → sink，共 11 节点 / 13 边。
    const nodes = [
      ["s1", "builtin:source-task"],
      ["s2", "builtin:source-task"],
      ["s3", "builtin:source-task"],
      ["f1", "builtin:engineer"],
      ["f2", "builtin:engineer"],
      ["c1", "builtin:agent"],
      ["j1", "builtin:agent"],
      ["gate", "builtin:gate-approve"],
      ["p1", "builtin:agent"],
      ["d1", "builtin:agent"],
      ["sink", "builtin:sink-artifact"],
    ] as const;
    const edges = [
      ["e1", "s1", "f1"],
      ["e2", "s2", "f1"],
      ["e3", "s3", "f1"],
      ["e4", "f1", "f2"],
      ["e5", "f1", "c1"],
      ["e6", "f1", "j1"],
      ["e7", "f2", "gate"],
      ["e8", "c1", "gate"],
      ["e9", "j1", "gate"],
      ["e10", "gate", "p1"],
      ["e11", "gate", "d1"],
      ["e12", "p1", "sink"],
      ["e13", "d1", "sink"],
    ] as const;
    const ops = [
      ...nodes.map(([uid, prefabId]) => ({ op: "instantiate_prefab", uid, prefabId })),
      ...edges.map(([id, from, to]) => ({
        op: "add_edge",
        edge: { id, from, to, kind: "required", enabled: true },
      })),
    ];

    const tools = new Map(
      buildAssistantTools({
        graphId: "g_g1_proposal",
        store,
        prefabs,
        sink: new InMemoryProposalSink(),
        inspect: ports,
        permissionTier: "copilot",
      }).map((t) => [t.name, t]),
    );
    const arrange = tools.get("arrange_layout")!;
    const submit = tools.get("submit_proposal")!;

    // 1) 对未落盘节点直接 arrange_layout：必须明确提示「需先应用」，不能静默 updatedNodeCount:0。
    const premature = parseToolOutput(
      await arrange.execute(
        "premature-layout",
        { action: "auto_layout", nodeUids: nodes.map(([uid]) => uid) },
        undefined,
        undefined,
        {} as never,
      ),
    );
    assert.equal(premature.isError, true);
    assert.match(premature.text, /尚未落盘|先应用/);

    // 2) submit_proposal 必须用模拟拓扑为 11 个新节点写入完整分层 layout。
    const submitted = parseToolOutput(
      await submit.execute(
        "g1-submit",
        { summary: "建 G1 十一节点流水线", ops },
        undefined,
        undefined,
        {} as never,
      ),
    );
    assert.equal(submitted.isError, false, submitted.text);
    assert.equal(submitted.json?.layoutApplied, true);
    assert.equal(submitted.json?.layoutUpdatedNodeCount, 11);
    const layoutNodeUids = submitted.json?.layoutNodeUids as string[];
    assert.equal(layoutNodeUids.length, 11);

    const proposedLayout = daemon.controller.graphLoadLayout("g_g1_proposal");
    assert.equal(Object.keys(proposedLayout?.nodes ?? {}).length, 11, "11 个新节点都必须有 layout 条目");
    const rects = nodes.map(([uid]) => {
      const entry = proposedLayout?.nodes[uid];
      assert.ok(entry, `${uid} 缺少 layout 条目`);
      return { uid, x: entry.x, y: entry.y, w: entry.w, h: entry.h };
    });
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i]!;
        const b = rects[j]!;
        const overlap = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
        assert.equal(overlap, false, `提案节点不得重叠：${a.uid} 与 ${b.uid}（x=${a.x}/${b.x}, y=${a.y}/${b.y}）`);
      }
    }
    // rank 分列：s* < f1 < {f2,c1,j1} < gate；闸门必须完整落在 pane 右侧安全区内。
    const pos = (uid: string) => {
      const entry = proposedLayout!.nodes[uid]!;
      return entry;
    };
    assert.ok(pos("s1").x < pos("f1").x, "源必须位于工程师左侧");
    assert.ok(pos("f1").x < pos("f2").x, "工程师必须位于第二层左侧");
    assert.ok(pos("f2").x < pos("gate").x, "闸门必须在第二层右侧");
    assert.equal(pos("f2").x, pos("c1").x, "同 rank 节点必须同列");
    assert.equal(pos("c1").x, pos("j1").x, "同 rank 节点必须同列");
    assert.ok(
      pos("gate").x + pos("gate").w <= usableRight,
      `闸门必须可见（right ${pos("gate").x + pos("gate").w} > ${usableRight}）`,
    );
    assert.ok(pos("gate").y + pos("gate").h <= 648 - 40 - 24, "闸门必须落在 pane 底部安全区内");
    // 列坐标不能全部塌缩到同一个 x。
    const distinctXs = new Set(rects.map((r) => r.x));
    assert.ok(distinctXs.size >= 5, `11 节点必须至少 5 个 rank 列，实际 x=${[...distinctXs].join(",")}`);
    assert.ok(rects.every((r) => r.x >= 0), "列坐标不得为负");

    // 3) graph.apply 后 layout 必须原样保留（不得被 canvas-mapping 兜底覆盖成 x=4 粗列）。
    const applied = await daemon.controller.graphApply({
      graphId: "g_g1_proposal",
      baseVersion: 1,
      idempotencyKey: "b3-g1-apply",
      ops,
      mode: "minor",
      commitMode: "draft",
    });
    assert.ok(applied && typeof applied === "object" && (applied as { ok?: boolean }).ok === true, "graph.apply 必须成功");
    assert.equal(Object.keys(daemon.controller.graphLoad("g_g1_proposal").nodes).length, 11);
    assert.deepEqual(
      daemon.controller.graphLoadLayout("g_g1_proposal")?.nodes,
      proposedLayout?.nodes,
      "apply 后 layout 不得被兜底覆盖",
    );
  } finally {
    await daemon.close("test_done");
    rmSync(ws, { recursive: true, force: true });
  }
});
