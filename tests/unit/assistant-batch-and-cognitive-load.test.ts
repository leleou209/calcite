/**
 * Phase 2 单元测试：AI 助手批量感知、认知负荷与载荷瘦身、一步建图脚手架与 DeepSeek 兼容性门禁。
 *
 * 覆盖：
 * 1. 全量 70 工具载荷字节门禁（较基线 78,169 B 下降 >55%，严格 < 35,000 B）；
 * 2. L1 画布摘要 buildAssistantGraphDigest 自动注入 AssistantService 系统提示（治理回合不注入）；
 * 3. inspect_graph 单次全图拓扑+解析端口+去重配置+黑板+编译诊断与 fixHint；
 * 4. inspect_node 批量 uids[] + compact 去重（无 3x chamber inlineGraph 膨胀）+ list_prefabs 批量 prefabIds[] 与 compact 目录；
 * 5. get_scenario_recipe 4 大场景配方（全 DeepSeek，零 Google/Gemini）全部直接通过 build_graph_patch 零错误编译；
 * 6. build_graph_patch 一步编译+校验+自动分层排版+提交提案 & apply_proposal({ proposalId, confirm: true }) 免重发 ops[]（含跨回合回查）；
 * 7. validate_ops compileBlockers 与 actionable fixHint / validPorts；
 * 8. inspect_run_bundle 聚合诊断 + inspect_tool_traces 过滤 + inspect_blackboard(threadId) + list_configured_models(modality:'video')；
 * 9. DeepSeek 可选字段 null 归范（packages/copilot/src/governance/validators.ts），不放宽必填与身份防伪造红线；
 * 10. 安全红线：build_graph_patch 在治理绑定会话被硬拒绝，COPILOT_TOOL_NAMES=4 / ASSISTANT_TOOL_NAMES=34 严格不变。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ASSISTANT_EXTRA_TOOL_NAMES,
  ASSISTANT_GOVERNANCE_FORBIDDEN_TOOLS,
  ASSISTANT_TOOL_NAMES,
  AssistantService,
  COPILOT_TOOL_NAMES,
  InMemoryProposalSink,
  assertAssistantToolAllowlist,
  buildAssistantGovernanceTools,
  buildAssistantGraphDigest,
  buildAssistantTools,
  renderAssistantSystemPrompt,
  summarizeToolResult,
  type AssistantGovernanceHost,
  type AssistantInspectPorts,
  type CopilotSession,
  type CreateCopilotSessionDeps,
  type SessionRunner,
} from "@calcite/copilot";
import { SlotArchiveStore } from "@calcite/archive";
import { createEmptyChamber, GraphEditor, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { createRunAndAcceptancePorts } from "../../apps/daemon/src/modules/assistant/run-port.ts";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function parseOut(raw: unknown): { isError: boolean; text: string; json: Record<string, unknown> | null } {
  const res = raw as { content: Array<{ type: string; text?: string }> };
  const text = res.content[0]?.text ?? "";
  if (text.startsWith("ERROR:")) return { isError: true, text, json: null };
  try {
    return { isError: false, text, json: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { isError: false, text, json: null };
  }
}

async function makeWorkspace() {
  const dir = tmp("calcite-batch-cog-");
  const store = new GraphPackageStore(dir);
  const prefabs = new PrefabRegistry({ workspaceDir: dir });
  prefabs.loadAll();
  const editor = new GraphEditor({ store, prefabs, now: () => 1_700_000_000_000 });
  store.commitVersion({
    schemaVersion: 2,
    id: "g_batch",
    name: "批量工具测试图",
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: {},
    edges: {},
  });
  return { dir, store, prefabs, editor };
}

test("门禁：全量挂载全部扩展工具（含批量工具共 70 个）后，工具载荷严格 < 35 KB 且紧凑预制件目录 < 12 KB", async () => {
  const { dir, store, prefabs } = await makeWorkspace();
  try {
    assert.equal(COPILOT_TOOL_NAMES.length, 4);
    assert.equal(ASSISTANT_TOOL_NAMES.length, 34);
    for (const name of ["inspect_graph", "inspect_run_bundle", "get_scenario_recipe", "build_graph_patch"]) {
      assert.ok(ASSISTANT_EXTRA_TOOL_NAMES.has(name), `缺少扩展工具白名单登记：${name}`);
    }

    const fullInspect: AssistantInspectPorts = {
      listRuns: () => [],
      runView: () => ({}),
      runTools: () => [],
      listEntries: () => [],
      readBlackboard: () => ({}),
      listConfiguredModels: () => ({ models: [] }),
      inspectRunBundle: () => ({ hasRun: false }),
      vault: { listTree: () => ({ totalFiles: 0, formatCounts: {}, folders: [], allTags: [], files: [] }), search: () => [], outline: () => null, read: () => null, write: () => ({}), append: () => ({}), kvSet: () => ({ meta: {}, created: true, kv: { entries: {} } }) } as never,
      knowledgeLibrary: { listCatalog: () => [], openBook: () => null, search: () => [], readEntries: () => null, upsertBook: () => ({}), upsertEntry: () => ({}) } as never,
      collabTable: { list: () => [], get: () => ({}), create: () => ({}), upsertRow: () => ({}) },
      appSpecialists: { listSnapshots: () => [], dispatch: async () => ({}), getSnapshot: () => null } as never,
      manageCliToolKit: () => ({}),
      triggers: { list: () => ({}), get: () => ({}), create: () => ({}), update: () => ({}), delete: () => ({}), toggle: () => ({}), fireNow: () => ({}), history: () => [], previewCron: () => ({}) },
      environment: { capabilities: () => ({}), listEnvironments: () => ({}) },
      terminals: { list: () => [], read: () => ({}) },
      secretVault: { list: () => [], getSettings: () => ({ autoCaptureSecrets: true }), upsert: () => ({ created: true, entry: {} }), updateMeta: () => ({}), delete: () => ({ deleted: true }) } as never,
      assistantMemory: { list: () => [], search: () => [], save: () => ({ created: true, item: {} }), delete: () => ({ deleted: true }) } as never,
      webSearch: async () => "",
    };

    const tools = buildAssistantTools({
      graphId: "g_batch",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      inspect: fullInspect,
      permissionTier: "copilot",
      includeBatchGraphTools: true,
    });
    assertAssistantToolAllowlist(tools.map((t) => t.name));
    assert.equal(tools.length, 70);

    const totalToolBytes = tools.reduce(
      (sum, t) => sum + Buffer.byteLength(t.description ?? "", "utf8") + Buffer.byteLength(JSON.stringify(t.parameters ?? {}), "utf8"),
      0,
    );
    assert.ok(
      totalToolBytes < 35_000,
      `全量 70 工具载荷超预算：${totalToolBytes} B >= 35,000 B（Phase 1 基线为 78,169 B）`,
    );

    const sysPrompt = renderAssistantSystemPrompt({
      graphId: "g_batch",
      history: [],
      graphDigest: buildAssistantGraphDigest("g_batch", store, prefabs).summaryText,
      toolNames: tools.map((t) => t.name),
    });
    assert.ok(Buffer.byteLength(sysPrompt, "utf8") < 6_500, `系统提示过长：${Buffer.byteLength(sysPrompt, "utf8")} B`);

    const listPrefabs = tools.find((t) => t.name === "list_prefabs")!;
    const compactRes = parseOut(await listPrefabs.execute("lp-c", { compact: true }, undefined, undefined, {} as never));
    assert.equal(compactRes.isError, false);
    assert.ok(Buffer.byteLength(compactRes.text, "utf8") < 12_000, `compact 预制件目录应 < 12 KB，实际 ${Buffer.byteLength(compactRes.text, "utf8")} B`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L1 画布摘要自动注入 AssistantService 系统提示 + 批量 inspect_graph / inspect_node / list_prefabs 去重提速", async () => {
  const { dir, store, prefabs, editor } = await makeWorkspace();
  try {
    const ch = createEmptyChamber({
      id: "ch_inline",
      name: "子流",
      inputs: [{ id: "in", label: "输入", dataType: "text", role: "required" }],
      outputs: [{ id: "out", label: "输出", dataType: "text", role: "normal" }],
    });
    ch.inlineGraph.nodes["inner_1"] = {
      uid: "inner_1",
      prefabId: "builtin:engineer",
      primitive: "worker",
      overrides: { label: "内部工位" },
      lifecycle: "active",
      execMode: "active",
    };
    const applied = await editor.apply("g_batch", {
      baseVersion: 1,
      idempotencyKey: "seed-inspect",
      ops: [
        { op: "upsert_blackboard_slot", slot: { key: "messages", title: "消息流", valueType: "messages", reducer: "append_by_id", initialValue: [] } },
        { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task", overrides: { label: "任务源" } },
        { op: "instantiate_prefab", uid: "brain", prefabId: "builtin:agent-llm-step", overrides: { label: "单步大脑", model: "deepseek-v4-pro" } },
        {
          op: "instantiate_prefab",
          uid: "ch1",
          prefabId: "builtin:chamber",
          overrides: {
            label: "并行室",
            ports: ch.ports,
            subgraph: { mode: "chamber", targetGraphId: "", inputMap: {}, outputMap: {}, inlineGraph: ch.inlineGraph, inlineLayout: ch.inlineLayout },
          },
        },
        { op: "add_edge", edge: { id: "e1", from: "src", to: "brain", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e2", from: "brain", fromPort: "final", to: "ch1", toPort: "in", kind: "conditional", conditionRoute: "final", enabled: true } },
      ],
    });
    assert.equal(applied.ok, true);

    // 1. AssistantService 自动注入 L1 graphDigest（下沉至 turn_context 信封以保护 KV 前缀缓存）且自动开启批量工具
    let capturedPrompt = "";
    let capturedTurnInput = "";
    let capturedTools: string[] = [];
    const runner: SessionRunner = {
      async createSession(deps: CreateCopilotSessionDeps): Promise<CopilotSession> {
        capturedPrompt = deps.systemPrompt;
        capturedTools = deps.tools.map((t) => t.name);
        return {
          async run(input: string) {
            capturedTurnInput = input;
          },
          getActiveToolNames: () => capturedTools,
          getLastAssistantText: () => "ok",
          async dispose() {},
        };
      },
    };
    const svc = new AssistantService({ workspaceDir: dir, store, prefabs, sessionRunner: runner });
    const thread = svc.createThread("g_batch", "digest-check");
    await svc.sendMessage("g_batch", thread.threadId, "看一下当前图");
    assert.ok(!capturedPrompt.includes("当前画布摘要"), "AI-3: L1 graphDigest 不应污染静态 systemPrompt");
    assert.match(capturedTurnInput, /当前画布摘要/);
    assert.match(capturedTurnInput, /brain \[agent\|builtin:agent-llm-step\]/);
    assert.match(capturedTurnInput, /messages:messages\(append_by_id\)/);
    assert.ok(capturedTools.includes("inspect_graph"));
    assert.ok(capturedTools.includes("build_graph_patch"));
    assert.ok(capturedTools.includes("get_scenario_recipe"));

    // 2. inspect_graph 一次读全图 + 去重 chamber + 含边与诊断
    const tools = buildAssistantTools({
      graphId: "g_batch",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      includeBatchGraphTools: true,
    });
    const inspectGraph = tools.find((t) => t.name === "inspect_graph")!;
    const gRaw = await inspectGraph.execute("ig-1", { includeChambers: true }, undefined, undefined, {} as never);
    const gRes = parseOut(gRaw);
    assert.equal(gRes.isError, false);
    assert.equal(gRes.json?.nodeCount, 3);
    assert.equal((gRes.json?.edges as unknown[]).length, 2);
    assert.equal((gRes.json?.blackboard as unknown[]).length, 1);
    assert.ok(!gRes.text.includes('"inlineLayout"'), "inspect_graph 必须去重 chamber 原始 inlineLayout 防止膨胀");
    assert.match(summarizeToolResult("inspect_graph", gRaw), /3 节点 \/ 2 边/);

    // 3. inspect_node 批量 uids[] + compact 去重 + 返回 inEdges/outEdges
    const inspectNode = tools.find((t) => t.name === "inspect_node")!;
    const batchNodeRaw = await inspectNode.execute("in-b", { uids: ["src", "brain", "ch1", "nope"] }, undefined, undefined, {} as never);
    const batchNode = parseOut(batchNodeRaw);
    assert.equal(batchNode.isError, false);
    assert.equal(batchNode.json?.count, 3);
    assert.deepEqual(batchNode.json?.missing, ["nope"]);
    const chEntry = (batchNode.json?.nodes as Array<Record<string, unknown>>).find((n) => n.uid === "ch1")!;
    assert.equal((chEntry.inEdges as unknown[]).length, 1);
    assert.equal((chEntry.chamber as { innerNodeCount: number }).innerNodeCount, 1);
    assert.ok(!JSON.stringify(chEntry).includes('"inlineGraph"'), "compact 批量 inspect_node 不得重复序列化裸 inlineGraph");
    assert.match(summarizeToolResult("inspect_node", batchNodeRaw), /3 个节点/);

    // 4. list_prefabs 批量 prefabIds[] 一次返回多份完整手册
    const listPrefabs = tools.find((t) => t.name === "list_prefabs")!;
    const batchPrefabsRaw = await listPrefabs.execute(
      "lp-b",
      { prefabIds: ["builtin:agent-llm-step", "builtin:tool-node", "builtin:media-video-compose", "builtin:missing"] },
      undefined,
      undefined,
      {} as never,
    );
    const batchPrefabs = parseOut(batchPrefabsRaw);
    assert.equal(batchPrefabs.isError, false);
    assert.equal(batchPrefabs.json?.count, 3);
    assert.deepEqual(batchPrefabs.json?.missing, ["builtin:missing"]);
    assert.match(summarizeToolResult("list_prefabs", batchPrefabsRaw), /3 项/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("get_scenario_recipe 4 大场景配方（全 DeepSeek、零 Google）均可 1 步 build_graph_patch 零错误过审 + apply_proposal({ proposalId }) 免重发 ops[]", async () => {
  const { dir, store, prefabs, editor } = await makeWorkspace();
  try {
    let appliedPayload: unknown;
    const sink = new InMemoryProposalSink();
    const tools = buildAssistantTools({
      graphId: "g_batch",
      store,
      prefabs,
      sink,
      includeBatchGraphTools: true,
      permissionTier: "copilot",
      inspect: {
        listRuns: () => [],
        runView: () => ({}),
        runTools: () => [],
        listEntries: () => [],
        readBlackboard: () => ({}),
        listConfiguredModels: () => ({ models: [] }),
        arrangeLayout: () => ({ ok: true, action: "auto_layout", updatedNodeCount: 4 }),
        applyProposal: async (inp) => {
          appliedPayload = inp.proposal;
          const p = inp.proposal as { ops: unknown[] };
          const res = await editor.apply(inp.graphId, {
            baseVersion: store.loadTopology(inp.graphId)!.version,
            idempotencyKey: `apply-${Date.now()}-${Math.random()}`,
            commitMode: "draft",
            ops: p.ops as never,
          });
          assert.equal(res.ok, true, JSON.stringify(res));
          return { ok: true, version: store.loadTopology(inp.graphId)!.version, minor: true };
        },
      },
    });
    const getRecipe = tools.find((t) => t.name === "get_scenario_recipe")!;
    const buildPatch = tools.find((t) => t.name === "build_graph_patch")!;
    const applyProposal = tools.find((t) => t.name === "apply_proposal")!;

    const listOut = parseOut(await getRecipe.execute("r-list", { scenario: "list" }, undefined, undefined, {} as never));
    assert.equal(listOut.isError, false);
    assert.equal((listOut.json?.scenarios as unknown[]).length, 4);

    // 逐一验证 4 大场景配方在空画布上直接通过 build_graph_patch 编译校验（autoPropose: false）且绝不引用 Google/Gemini
    for (const scenario of ["langgraph_react", "langgraph_hitl_mapreduce", "copywriting_image_video", "supervised_diffusion"] as const) {
      const rOut = parseOut(await getRecipe.execute(`r-${scenario}`, { scenario }, undefined, undefined, {} as never));
      assert.equal(rOut.isError, false);
      assert.doesNotMatch(rOut.text, /gemini|google/i, `${scenario} 配方不得推荐 Google/Gemini`);
      const shorthand = rOut.json!.patchShorthand as Record<string, unknown>;
      const built = parseOut(
        await buildPatch.execute(`bp-${scenario}`, { ...shorthand, autoPropose: false, mode: "compile" }, undefined, undefined, {} as never),
      );
      assert.equal(built.isError, false, `${scenario} build_graph_patch 错误：${built.text}`);
      assert.equal(built.json?.ok, true, `${scenario} 配方编译校验失败：${JSON.stringify(built.json?.errors)}`);
    }

    // 实战闭环：1 次 build_graph_patch 提交 LangGraph ReAct 提案 → 1 次 apply_proposal({ proposalId, confirm: true }) 免重发 ops[]
    const reactRecipe = parseOut(await getRecipe.execute("r-react", { scenario: "langgraph_react" }, undefined, undefined, {} as never));
    const submittedRaw = await buildPatch.execute(
      "bp-submit",
      reactRecipe.json!.patchShorthand as Record<string, unknown>,
      undefined,
      undefined,
      {} as never,
    );
    const submitted = parseOut(submittedRaw);
    assert.equal(submitted.isError, false);
    assert.equal(submitted.json?.ok, true);
    assert.equal(submitted.json?.submitted, true);
    assert.equal(submitted.json?.layoutApplied, true);
    const proposalId = String(submitted.json?.proposalId ?? "");
    assert.ok(proposalId.length > 0);
    assert.match(summarizeToolResult("build_graph_patch", submittedRaw), /一步建图提案/);

    // 不带 confirm=true 在 copilot 下拦截
    const unconfirmed = parseOut(await applyProposal.execute("ap-0", { proposalId }, undefined, undefined, {} as never));
    assert.equal(unconfirmed.isError, true);

    // 仅传 proposalId + confirm:true 即可免重发 ops[] 成功落盘！
    const appliedRes = parseOut(
      await applyProposal.execute("ap-1", { proposalId, confirm: true }, undefined, undefined, {} as never),
    );
    assert.equal(appliedRes.isError, false, appliedRes.text);
    assert.equal(appliedRes.json?.proposalId, proposalId);
    assert.ok(Array.isArray((appliedPayload as { ops?: unknown[] })?.ops));
    const topo = store.loadTopology("g_batch")!;
    assert.ok(topo.nodes["brain"] && topo.nodes["tools"] && topo.blackboard["messages"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validate_ops 丰富修复建议（fixHint / validPorts / compileBlockers）+ inspect_run_bundle / traces 过滤 / video modality", async () => {
  const { dir, store, prefabs } = await makeWorkspace();
  try {
    let seenThreadId: string | undefined;
    let seenModality: string | undefined;
    const tools = buildAssistantTools({
      graphId: "g_batch",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      includeBatchGraphTools: true,
      inspect: {
        listRuns: () => [],
        runView: () => ({}),
        runTools: () => [
          { nodeUid: "brain", toolName: "read", status: "ok", durationMs: 10 },
          { nodeUid: "tools", toolName: "write", status: "error", error: "EACCES", durationMs: 20 },
        ],
        listEntries: () => [],
        readBlackboard: (_g, _b, threadId) => {
          seenThreadId = threadId;
          return { messages: { version: 2, value: [{ role: "user", content: "hi" }] } };
        },
        listConfiguredModels: (opts) => {
          seenModality = opts?.modality;
          return { models: [] };
        },
        inspectRunBundle: (inp) => ({
          hasRun: true,
          runId: inp.runId ?? "run-latest",
          status: "failed",
          failedNodes: ["tools"],
          nodes: [{ nodeUid: "tools", status: "failed", error: "EACCES" }],
        }),
      },
    });

    // 1. validate_ops 给出 fixHint & compileBlockers（孤立 judge 在 edit 降级为 warning，但 compileBlockers 明确预警！）
    const validateOps = tools.find((t) => t.name === "validate_ops")!;
    const badRes = parseOut(
      await validateOps.execute(
        "v-bad",
        {
          ops: [{ op: "add_edge", edge: { id: "e_bad", from: "ghost_a", to: "ghost_b", kind: "required", enabled: true } }],
        },
        undefined,
        undefined,
        {} as never,
      ),
    );
    assert.equal(badRes.json?.ok, false);
    const err0 = (badRes.json?.errors as Array<{ fixHint?: string }>)[0]!;
    assert.ok(err0.fixHint && err0.fixHint.length > 0, "错误诊断必须带 actionable fixHint");

    const judgeWarnRes = parseOut(
      await validateOps.execute(
        "v-judge",
        { ops: [{ op: "instantiate_prefab", uid: "j1", prefabId: "builtin:inspector" }] },
        undefined,
        undefined,
        {} as never,
      ),
    );
    assert.equal(judgeWarnRes.json?.ok, true);
    assert.ok(Array.isArray(judgeWarnRes.json?.compileBlockers) && (judgeWarnRes.json!.compileBlockers as unknown[]).length > 0);

    // 2. inspect_tool_traces 按 nodeUid + status 过滤
    const tracesTool = tools.find((t) => t.name === "inspect_tool_traces")!;
    const errTraces = parseOut(
      await tracesTool.execute("tr-1", { runId: "r1", nodeUid: "tools", status: "error" }, undefined, undefined, {} as never),
    );
    assert.equal((errTraces.json as unknown as unknown[]).length, 1);

    // 3. inspect_blackboard 透传 threadId
    const bbTool = tools.find((t) => t.name === "inspect_blackboard")!;
    await bbTool.execute("bb-1", { threadId: "session-42" }, undefined, undefined, {} as never);
    assert.equal(seenThreadId, "session-42");

    // 4. list_configured_models 支持 video 模态
    const modelsTool = tools.find((t) => t.name === "list_configured_models")!;
    await modelsTool.execute("m-1", { modality: "video" }, undefined, undefined, {} as never);
    assert.equal(seenModality, "video");

    // 5. inspect_run_bundle 1 次聚合诊断
    const bundleTool = tools.find((t) => t.name === "inspect_run_bundle")!;
    const bundleRaw = await bundleTool.execute("rb-1", { failedOnly: true }, undefined, undefined, {} as never);
    const bundleOut = parseOut(bundleRaw);
    assert.equal(bundleOut.isError, false);
    assert.deepEqual(bundleOut.json?.failedNodes, ["tools"]);
    assert.match(summarizeToolResult("inspect_run_bundle", bundleRaw), /run-latest · failed · 1 失败/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DeepSeek 兼容与安全红线：治理校验器归范可选 null 字段，同时继续硬阻断未知/身份字段及治理态 build_graph_patch", async () => {
  assert.ok(ASSISTANT_GOVERNANCE_FORBIDDEN_TOOLS.has("build_graph_patch"));

  const endpoint = { rootGraphId: "g_ds", branchId: "main", kind: "assistant" as const, threadId: "t_ds" };
  let startedInput: unknown;
  const host: AssistantGovernanceHost = {
    domain: { rootGraphId: "g_ds", branchId: "main" },
    endpoint,
    start: (inp) => {
      startedInput = inp;
      return { orderId: "ord-ds-1", revision: 1 };
    },
    view: () =>
      ({
        seq: 1,
        orders: [],
        goalsByOrder: {},
        stepsByOrder: {},
        pending: [],
        members: [],
        requests: [],
        balances: [],
        policies: {},
        previews: {},
      }) as never,
    dispatch: async () => ({ claimed: 0, handled: 0 }),
    reviewRoot: () => ({ ok: true }) as never,
    authorizeStart: () => undefined,
  };

  const govTools = buildAssistantGovernanceTools({ host, threadId: "t_ds", turnId: "turn-ds" });
  const startTool = govTools.find((t) => t.name === "governance_start")!;

  // DeepSeek 常对省略的可选字段输出 null：limits/policy/supersedeRoot/allowConcurrent 传 null 应归范放行
  const okNullRes = parseOut(
    await startTool.execute(
      "ds-1",
      {
        objective: "并行重构模块",
        criteria: [{ id: "c1", text: "全部单测通过" }],
        mode: "bounded",
        limits: null,
        policy: null,
        supersedeRoot: null,
        allowConcurrent: null,
      },
      undefined,
      undefined,
      {} as never,
    ),
  );
  assert.equal(okNullRes.isError, false, okNullRes.text);
  assert.ok(startedInput);

  // 必填字段为 null 仍必须报错
  const badReqRes = parseOut(
    await startTool.execute(
      "ds-2",
      { objective: null, criteria: [{ id: "c1", text: "x" }], mode: "bounded" },
      undefined,
      undefined,
      {} as never,
    ),
  );
  assert.equal(badReqRes.isError, true);

  // 伪造未知/身份字段仍必须硬拦截
  const badExtraRes = parseOut(
    await startTool.execute(
      "ds-3",
      { objective: "x", criteria: [{ id: "c1", text: "x" }], mode: "bounded", actor: { kind: "user" } },
      undefined,
      undefined,
      {} as never,
    ),
  );
  assert.equal(badExtraRes.isError, true);
});

test("跨回合 apply_proposal({ proposalId }) 回查持久化线程提案 + Daemon run-port inspectRunBundle / threadId 黑板实测", async () => {
  const { dir, store, prefabs } = await makeWorkspace();
  try {
    // 1. 跨回合 apply_proposal({ proposalId, confirm: true }) 通过 AssistantService 回查上一轮持久化提案
    let turnIndex = 0;
    let savedProposalId = "";
    let appliedOpsCount = 0;
    const runner: SessionRunner = {
      async createSession(deps: CreateCopilotSessionDeps): Promise<CopilotSession> {
        const names = deps.tools.map((t) => t.name);
        return {
          async run() {
            turnIndex += 1;
            if (turnIndex === 1) {
              const buildPatch = deps.tools.find((t) => t.name === "build_graph_patch")!;
              const out = parseOut(
                await buildPatch.execute(
                  "t1-bp",
                  {
                    summary: "跨回合提案",
                    nodes: [
                      { uid: "s1", prefabId: "builtin:source-task" },
                      { uid: "o1", prefabId: "builtin:sink-preview" },
                    ],
                    connect: ["s1 -> o1"],
                  },
                  undefined,
                  undefined,
                  {} as never,
                ),
              );
              assert.equal(out.isError, false, out.text);
              savedProposalId = String(out.json?.proposalId ?? "");
            } else {
              const applyTool = deps.tools.find((t) => t.name === "apply_proposal")!;
              const out = parseOut(
                await applyTool.execute("t2-ap", { proposalId: savedProposalId, confirm: true }, undefined, undefined, {} as never),
              );
              assert.equal(out.isError, false, out.text);
            }
          },
          getActiveToolNames: () => names,
          getLastAssistantText: () => "done",
          async dispose() {},
        };
      },
    };
    const svc = new AssistantService({
      workspaceDir: dir,
      store,
      prefabs,
      sessionRunner: runner,
      inspect: {
        listRuns: () => [],
        runView: () => ({}),
        runTools: () => [],
        listEntries: () => [],
        readBlackboard: () => ({}),
        listConfiguredModels: () => ({ models: [] }),
        applyProposal: (inp) => {
          const p = inp.proposal as { ops?: unknown[] };
          appliedOpsCount = Array.isArray(p.ops) ? p.ops.length : 0;
          return { ok: true, version: 1, minor: true };
        },
      },
    });
    const thread = svc.createThread("g_batch", "cross-turn");
    await svc.sendMessage("g_batch", thread.threadId, "先建图");
    assert.ok(savedProposalId.length > 0);
    await svc.sendMessage("g_batch", thread.threadId, "确认应用");
    assert.equal(appliedOpsCount, 3, "第 2 回合仅凭 proposalId 必须找回第 1 回合的 3 条 ops");

    // 2. Daemon run-port.ts 真实 inspectRunBundle + SlotArchiveStore threadId 黑板读取
    const archive = new SlotArchiveStore({ workspaceDir: dir });
    await archive.saveThreadBlackboard(
      "g_batch",
      "thr-langgraph",
      {
        messages: {
          version: 3,
          value: [
            { id: "m1", role: "user", content: "hello" },
            { id: "m2", role: "assistant", content: "world" },
          ],
          updatedBy: "brain",
          updatedAt: 1000,
        },
      },
      { checkpointId: "cp-1", runId: "run-99" },
    );

    const mockController = {
      runList: () => [{ runId: "run-99", graphId: "g_batch", createdAt: 1000, status: "failed" }],
      view: async () => ({
        runId: "run-99",
        graphId: "g_batch",
        status: "failed",
        costSummary: { totalUsd: 0.0123 },
        nodes: [
          { nodeUid: "brain", status: "complete", costUsd: 0.01 },
          { nodeUid: "tools", status: "failed", costUsd: 0.0023, lastVerdict: "REJECT" },
        ],
        acceptance: { declared: ["c1"], checked: [{ criterion: "c1", met: false }], unverifiable: [] },
      }),
      listRunOutputs: () => ({
        outputs: [
          { nodeUid: "brain", content: "ok" },
          { nodeUid: "tools", content: "x".repeat(2000), error: "tool_timeout" },
        ],
      }),
      tools: () => [
        { nodeUid: "tools", toolName: "write", status: "error", error: "tool_timeout", durationMs: 30000 },
      ],
      runMetrics: () => ({
        totalDurationMs: 31000,
        parallelSpeedup: 1,
        cacheReadRatio: 0.5,
        rejectRounds: 1,
        spans: [{ nodeUid: "tools", durationMs: 30000, status: "failed" }],
      }),
      blackboardRead: () => ({}),
    };
    const ports = createRunAndAcceptancePorts(mockController as never, prefabs, false, dir);
    const threadBb = ports.readBlackboard("g_batch", undefined, "thr-langgraph") as Record<string, { version: number }>;
    assert.equal(threadBb.messages?.version, 3);

    const bundle = (await ports.inspectRunBundle!({
      graphId: "g_batch",
      threadId: "thr-langgraph",
      failedOnly: true,
      maxOutputChars: 200,
    })) as Record<string, unknown>;
    assert.equal(bundle.hasRun, true);
    assert.equal(bundle.runId, "run-99");
    assert.deepEqual(bundle.failedNodes, ["tools"]);
    const nodes = bundle.nodes as Array<{ nodeUid: string; outputExcerpt?: string; failedTraces?: unknown[] }>;
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0]!.nodeUid, "tools");
    assert.ok((nodes[0]!.outputExcerpt?.length ?? 0) < 260, "输出摘录必须按 maxOutputChars 截断");
    assert.equal(nodes[0]!.failedTraces?.length, 1);
    assert.ok((bundle.blackboard as Record<string, unknown>)?.messages, "应读取到 threadId 隔离的黑板摘要");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
