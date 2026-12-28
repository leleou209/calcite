/**
 * Wave 3 · Stage 4 实机事故转机器门禁（第 1 层永久防回归守卫）。
 *
 * 将 Stage 4 真实多循环与三视口实机验收中捕获并修复的全部关键缺陷永久固化为机器红灯：
 *  1. ModelNotConfiguredError → HTTP 422 + domainCode "MODEL_NOT_CONFIGURED"（绝不落入 500）
 *  2. system.info 实时动态反映 configuredProviders / defaultModel（无需重启 Daemon）
 *  3. Custom provider 的 ProviderSummary.api 精确回传（如 "openai-completions"）
 *  4. group_to_subgraph 封装含内部循环边的节点组时同步删除父图内部边并注册 WorkspaceCatalog
 *  5. AcceptanceVerifier 在同一 traceId 先 running 后 ok 时匹配终态 ok，不误判 unverifiable
 *  6. PiNodeExecutorV2 注入逐字验收条款 + 内核关联本回合真实 ok traceId + 零检查工具仍阻断幻觉 PASS
 *  7. PiNodeExecutorV2 合并构造期 streamHooks 与单次 req.hooks（req.hooks 绝不覆盖 onStreamDelta）
 *  8. computeRunMetrics 将缺 entry 的 node_rejected 自动归并至活跃 span（无冗余 entry:0 / aborted）
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompiledNodePlan, NodeConfig } from "@calcite/contract";
import { AcceptanceVerifier, computeRunMetrics } from "@calcite/audit";
import { PiNodeExecutorV2, buildSystemPrompt } from "@calcite/node-agent";
import { createCalciteDaemon } from "@calcite/daemon";

const TOKEN = "stage4-reg-token";

function tmp(prefix = "calcite-s4-reg-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function rpc(base: string, method: string, params?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { Connection: "close", "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

function makeJudgePlan(acceptance: string[]): CompiledNodePlan {
  const config: NodeConfig = {
    label: "质检员",
    persona: "只读核验",
    toolMode: "readonly",
    tools: ["read"],
    references: [],
    outputContract: { mode: "verdict", toolName: "judge_decision", acceptance },
    joinPolicy: "AND",
    retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
    blackboardReads: [],
    blackboardWrites: [],
    workspaceIsolation: "shared",
    snapshotBeforeRun: false,
  };
  return {
    uid: "n_inspector",
    primitive: "judge",
    execMode: "active",
    config,
    configHash: "hash-insp",
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
  };
}

test("Stage4-R1/R2/R3/R4：422 MODEL_NOT_CONFIGURED、system.info 实时态、custom api 字段与 group_to_subgraph 删内部边", async () => {
  const ws = tmp("calcite-s4-ws-");
  const agentDir = tmp("calcite-s4-ag-");
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    version: "wave3-reg",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    // 初始 0 已配
    const info0 = await rpc(base, "system.info");
    assert.equal(info0.status, 200);
    assert.equal(info0.body.result.configuredProviders, 0);

    // 创建 multi_loop_dev 模板图
    const created = await rpc(base, "workspace.create_graph", {
      graphId: "g_loop",
      name: "回归验证多循环图",
      template: "multi_loop_dev",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));

    // R1：未配模型启动 run 必须精准返回 HTTP 422 + MODEL_NOT_CONFIGURED
    const blocked = await rpc(base, "run.start", { graphId: "g_loop", goal: "test" });
    assert.equal(blocked.status, 422, JSON.stringify(blocked.body));
    assert.equal(blocked.body.error?.data?.domainCode, "MODEL_NOT_CONFIGURED");
    assert.ok(Array.isArray(blocked.body.error?.data?.missingNodes) && blocked.body.error.data.missingNodes.length > 0);

    // 添加自定义 Provider + 设默认
    const upserted = await rpc(base, "model.upsert_custom_provider", {
      providerId: "reg-custom",
      name: "Reg Custom",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:19499/v1",
      apiKey: "sk-reg-secret-1234",
      models: [{ id: "reg-m1", name: "Reg M1", reasoning: true, contextWindow: 64000, maxTokens: 4096 }],
    });
    assert.equal(upserted.status, 200, JSON.stringify(upserted.body));
    // R3：custom provider 必须携带 api 字段
    assert.equal(upserted.body.result.api, "openai-completions");

    const listed = await rpc(base, "model.list_providers");
    const customRow = listed.body.result.find((p: any) => p.id === "reg-custom");
    assert.equal(customRow?.api, "openai-completions");

    const setDef = await rpc(base, "model.set_defaults", {
      defaultProviderId: "reg-custom",
      defaultModelId: "reg-m1",
    });
    assert.equal(setDef.status, 200);

    // R2：无需重启 Daemon，system.info 立即动态反映 configuredProviders=1 与 defaultModel
    const info1 = await rpc(base, "system.info");
    assert.equal(info1.status, 200);
    assert.equal(info1.body.result.configuredProviders, 1);
    assert.deepEqual(info1.body.result.defaultModel, { providerId: "reg-custom", modelId: "reg-m1" });

    // R4：group_to_subgraph 封装含内部双向/循环边（e3 required + e4 reject）的节点组，必须校验通过并注册进 WorkspaceCatalog
    const loaded = await rpc(base, "graph.load", { graphId: "g_loop" });
    const applied = await rpc(base, "graph.apply", {
      graphId: "g_loop",
      baseVersion: loaded.body.result.version,
      idempotencyKey: "reg-sub-1",
      ops: [{ op: "group_to_subgraph", nodeUids: ["n_engineer", "n_inspector"], newGraphId: "g_loop_child" }],
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    const parentEdges = Object.values(applied.body.result.graph.edges) as Array<{ id: string }>;
    assert.ok(!parentEdges.some((e) => e.id === "e3" || e.id === "e4"), "父图残留已移入子图的内部边");

    const graphs = await rpc(base, "workspace.list_graphs");
    assert.ok(graphs.body.result.some((g: any) => g.graphId === "g_loop_child"), "新子图未同步注册进 WorkspaceCatalog");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("Stage4-R5：AcceptanceVerifier 同一 traceId 先 running 后 ok 时匹配终态 ok", () => {
  const verifier = new AcceptanceVerifier();
  const res = verifier.verify(
    ["目标文件已真实落盘工作区"],
    [{ criterion: "目标文件已真实落盘工作区", met: true, evidenceRef: "tr-1" }],
    [
      {
        id: "tr-1",
        runId: "r1",
        nodeUid: "n_inspector",
        entry: 1,
        tool: "read",
        phase: "start",
        status: "running",
        seq: 1,
        summary: "",
        truncated: false,
        redacted: false,
      },
      {
        id: "tr-1",
        runId: "r1",
        nodeUid: "n_inspector",
        entry: 1,
        tool: "read",
        phase: "end",
        status: "ok",
        seq: 2,
        summary: "ok",
        truncated: false,
        redacted: false,
      },
    ],
  );
  assert.equal(res.ok, true, JSON.stringify(res.violations));
  assert.equal(res.checked[0]?.met, true);
});

test("Stage4-R6/R7：PiNodeExecutorV2 逐字验收提示、内核证据绑定（防幻觉 PASS）与构造期 streamHooks 合并", async () => {
  const ws = tmp("calcite-s4-exec-");
  try {
    const criteria = ["目标文件已真实落盘工作区", "自动化测试全部通过无报错"];
    const plan = makeJudgePlan(criteria);

    // R6a：buildSystemPrompt 必须注入逐字验收清单
    const prompt = buildSystemPrompt(plan.config);
    for (const c of criteria) assert.ok(prompt.includes(c), `系统提示缺少逐字验收条款：${c}`);

    // R6b + R7：真实 ok 检查工具 trace 自动绑定 evidenceRef，且 req.hooks 不会覆盖构造期 onStreamDelta
    const deltas: string[] = [];
    const traced: Array<{ traceId: string; status: string }> = [];
    const execWithEvidence = new PiNodeExecutorV2({
      node: plan,
      ctx: { workspaceDir: ws, graphId: "g1", runId: "r1", branchId: "main" },
      streamThrottleMs: 10,
      hooks: {
        onStreamDelta: (p) => deltas.push(p.delta),
      },
      sessionFactory: async (args) => {
        const listeners: Array<(ev: unknown) => void> = [];
        const judgeTool = args.customTools.find((t) => t.name === "judge_decision")!;
        return {
          subscribe: (fn) => {
            listeners.push(fn);
            return () => {};
          },
          prompt: async () => {
            for (const fn of listeners) {
              fn({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "checking..." } });
              fn({ type: "tool_execution_start", toolCallId: "c-read-1", toolName: "read", args: { path: "calc.mjs" } });
              fn({ type: "tool_execution_end", toolCallId: "c-read-1", toolName: "read", isError: false, result: "a + b" });
            }
            await (judgeTool as any).execute("c-judge-1", {
              verdict: "PASS",
              reason: "ok",
              conditions: criteria.map((c) => ({ criterion: c, met: true })),
            });
            for (const fn of listeners) fn({ type: "message_end", message: { role: "assistant" } });
          },
          sendUserMessage: async () => {},
          abort: async () => {},
          dispose: () => {},
          getLastAssistantText: () => "done",
          getSessionStats: () => ({ tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
        };
      },
    });

    const outOk = await execWithEvidence.execute({
      node: plan,
      input: "check",
      blackboardSlice: {},
      cwd: ws,
      entry: 1,
      hooks: {
        onToolTrace: (t) => {
          traced.push({ traceId: t.traceId, status: t.status });
        },
      },
    });
    assert.ok(deltas.join("").includes("checking..."), "req.hooks 覆盖了构造期 onStreamDelta！");
    const okTrace = traced.find((t) => t.status === "ok");
    assert.ok(okTrace, "应记录 ok trace");
    assert.equal(outOk.conditions?.[0]?.evidenceRef, okTrace.traceId);
    assert.equal(outOk.conditions?.[1]?.evidenceRef, okTrace.traceId);

    // R6c：若节点未执行任何检查工具，evidenceRef 必须仍为 undefined（防止幻觉 PASS）
    const execNoTools = new PiNodeExecutorV2({
      node: plan,
      ctx: { workspaceDir: ws, graphId: "g1", runId: "r1", branchId: "main" },
      sessionFactory: async (args) => {
        const judgeTool = args.customTools.find((t) => t.name === "judge_decision")!;
        return {
          subscribe: () => () => {},
          prompt: async () => {
            await (judgeTool as any).execute("c-judge-2", {
              verdict: "PASS",
              reason: "hallucinated",
              conditions: criteria.map((c) => ({ criterion: c, met: true })),
            });
          },
          sendUserMessage: async () => {},
          abort: async () => {},
          dispose: () => {},
          getLastAssistantText: () => "done",
          getSessionStats: () => ({ tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
        };
      },
    });
    const outHallucinated = await execNoTools.execute({
      node: plan,
      input: "check",
      blackboardSlice: {},
      cwd: ws,
      entry: 1,
    });
    assert.equal(outHallucinated.conditions?.[0]?.evidenceRef, undefined, "零检查工具不得伪造 evidenceRef");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Stage4-R8：computeRunMetrics 无 data.entry 的 node_rejected 归并到活跃 span（零冗余 entry:0/aborted）", () => {
  const m = computeRunMetrics(
    "r-rej",
    [
      { seq: 1, type: "run_started", timestamp: 1000, data: {} },
      { seq: 2, type: "node_started", nodeId: "n_inspector", timestamp: 1100, data: { entry: 1 } },
      { seq: 3, type: "node_rejected", nodeId: "n_inspector", timestamp: 1900, data: { reason: "bug" } },
      { seq: 4, type: "run_ended", timestamp: 2000, data: {} },
    ],
    { nodeKinds: { n_inspector: "judge" } },
  );
  assert.equal(m.rejectRounds, 1);
  assert.equal(m.spans.length, 1, `不应产生冗余 span：${JSON.stringify(m.spans)}`);
  assert.equal(m.spans[0]?.entry, 1);
  assert.equal(m.spans[0]?.durationMs, 800);
  assert.equal(m.spans[0]?.status, "done");
});
