/**
 * Wave A (AI-2 / AI-3 / AI-4) 专项门禁测试：
 * 1. AI-3 KV 前缀缓存稳定性：同线程多轮对话间 systemPrompt 100% 字节一致，易变 graphDigest/contextRefs 下沉至 user turn envelope，历史以结构化多轮消息回放并附工具/提案面包屑；
 * 2. AI-3 滚动摘要压缩：超 10 轮自动触发确定性滚动摘要并持久化至 meta.json，重启恢复且按 epoch 稳定不每轮抖动；
 * 3. AI-3 thinkingLevel 透传：opts > thread > service > modelService.getDefaults().thinkingLevel 贯通至 PiSessionRunner；
 * 4. AI-2 闭环自修复后端：run_and_diagnose & start_run(waitForCompletion) 支持终态事件唤醒、失败诊断、闸门早退、超时护栏、AbortSignal 中止与 readonly/governance 阻断；
 * 5. AI-4 OpenUI 白名单对齐（DataTable / Markdown，零非法 Table/Text）+ 全量工具载荷严格 < 35 KB 门禁。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isKnownOpenUiComponent } from "@calcite/openui";
import { createRpcRouterV2, type AssistantPort } from "@calcite/rpc";
import { GraphEditor, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import {
  ASSISTANT_GOVERNANCE_FORBIDDEN_TOOLS,
  ASSISTANT_TOOL_NAMES,
  AssistantService,
  AssistantStore,
  COPILOT_TOOL_NAMES,
  InMemoryProposalSink,
  buildAssistantTools,
  previewSeededSessionMessages,
  renderAssistantSystemPrompt,
  summarizeToolResult,
  type CopilotHistoryMessage,
  type CopilotSession,
  type CopilotThinkingLevel,
  type CreateCopilotSessionDeps,
  type SessionRunner,
} from "@calcite/copilot";
import { createRunAndAcceptancePorts } from "../../apps/daemon/src/modules/assistant/run-port.ts";
import { createCopilotRunnerWithModelOverride } from "../../apps/daemon/src/kernel/executor-factory-assembler.ts";

function withTempWorkspace<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "calcite-wave-a-ai-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    });
}

function parseToolResult(raw: unknown): { text: string; json?: Record<string, unknown>; isError: boolean } {
  const content = (raw as { content?: Array<{ type: string; text?: string }> })?.content ?? [];
  const text = content.find((c) => c.type === "text")?.text ?? "";
  if (text.startsWith("ERROR:")) return { text, isError: true };
  try {
    return { text, json: JSON.parse(text) as Record<string, unknown>, isError: false };
  } catch {
    return { text, isError: false };
  }
}

function seedEmptyGraph(store: GraphPackageStore, graphId: string, name: string): void {
  store.commitVersion({
    schemaVersion: 2,
    id: graphId,
    name,
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: {},
    edges: {},
  });
}

test("AI-3：多轮对话 systemPrompt 100% 字节一致（DeepSeek KV 前缀缓存），易变态下沉至 turn_context 且历史结构化回放", async () => {
  await withTempWorkspace(async (dir) => {
    const store = new GraphPackageStore(dir);
    const prefabs = new PrefabRegistry({ workspaceDir: dir });
    prefabs.loadAll();
    seedEmptyGraph(store, "g_kv", "KV 缓存验证图");
    const editor = new GraphEditor({ store, prefabs });
    const initApplied = await editor.apply("g_kv", {
      baseVersion: 1,
      idempotencyKey: "init-kv",
      ops: [
        { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task", overrides: { label: "任务源" } },
        { op: "instantiate_prefab", uid: "brain", prefabId: "builtin:agent-llm-step", overrides: { label: "大脑" } },
        { op: "add_edge", edge: { id: "e1", from: "src", to: "brain", kind: "required", enabled: true } },
      ],
    });
    assert.equal(initApplied.ok, true);

    const calls: Array<{
      systemPrompt: string;
      historyMessages?: CopilotHistoryMessage[];
      thinkingLevel?: CopilotThinkingLevel;
      turnInput: string;
    }> = [];
    let turnIdx = 0;

    const runner: SessionRunner = {
      async createSession(deps: CreateCopilotSessionDeps): Promise<CopilotSession> {
        const myTurn = ++turnIdx;
        const tools = deps.tools;
        let lastReply = "";
        const record: (typeof calls)[number] = {
          systemPrompt: deps.systemPrompt,
          ...(deps.historyMessages ? { historyMessages: deps.historyMessages } : {}),
          ...(deps.thinkingLevel ? { thinkingLevel: deps.thinkingLevel } : {}),
          turnInput: "",
        };
        calls.push(record);
        return {
          async run(input: string) {
            record.turnInput = input;
            if (myTurn === 1) {
              const buildTool = tools.find((t) => t.name === "build_graph_patch")!;
              await buildTool.execute(
                "call-1",
                {
                  summary: "补充输出槽节点",
                  nodes: [{ uid: "out", prefabId: "builtin:sink-preview", label: "预览" }],
                  connect: ["brain -> out"],
                },
                undefined,
                undefined,
                {} as never,
              );
              lastReply = "第一轮已生成补充输出节点提案。";
            } else {
              lastReply = `第 ${myTurn} 轮已收到最新画布摘要并继续。`;
            }
          },
          getActiveToolNames: () => tools.map((t) => t.name),
          getLastAssistantText: () => lastReply,
          async dispose() {},
        };
      },
    };

    const svc = new AssistantService({
      workspaceDir: dir,
      store,
      prefabs,
      sessionRunner: runner,
      thinkingLevel: "medium",
    });
    const thread = svc.createThread("g_kv", "KV Cache Test");

    // Turn 1
    await svc.sendMessage("g_kv", thread.threadId, "先加一个输出节点", {
      contextRefs: [{ nodeUid: "brain" }],
    });

    // Mutate graph between Turn 1 and Turn 2 (simulating canvas edit)
    const rev = store.getRevisionInfo("g_kv")!;
    await editor.apply("g_kv", {
      baseVersion: rev.version,
      idempotencyKey: "add-out-kv",
      ops: [
        { op: "instantiate_prefab", uid: "out_new", prefabId: "builtin:sink-preview", overrides: { label: "新增预览" } },
        { op: "add_edge", edge: { id: "e2", from: "brain", to: "out_new", kind: "required", enabled: true } },
      ],
    });

    // Turn 2 with different contextRefs + mutated graph
    await svc.sendMessage("g_kv", thread.threadId, "检查新增节点连线", {
      contextRefs: [{ nodeUid: "out_new", runId: "run-42" }],
    });

    // Turn 3
    await svc.sendMessage("g_kv", thread.threadId, "总结当前结构");

    assert.equal(calls.length, 3);
    // 1. 连续 3 轮 systemPrompt 必须 100% 字节相同
    assert.equal(calls[0]!.systemPrompt, calls[1]!.systemPrompt, "Turn 1 与 Turn 2 systemPrompt 必须逐字节一致");
    assert.equal(calls[1]!.systemPrompt, calls[2]!.systemPrompt, "Turn 2 与 Turn 3 systemPrompt 必须逐字节一致");
    assert.ok(!calls[0]!.systemPrompt.includes("当前画布摘要"), "graphDigest 不应污染静态 systemPrompt");
    assert.ok(!calls[1]!.systemPrompt.includes("先加一个输出节点"), "对话历史不应拼进静态 systemPrompt");
    assert.ok(!calls[1]!.systemPrompt.includes("run-42"), "contextRefs 不应污染静态 systemPrompt");

    // 2. 动态状态准确进入每轮 turn_context 信封
    assert.match(calls[0]!.turnInput, /<turn_context>/);
    assert.match(calls[0]!.turnInput, /brain \[agent\|builtin:agent-llm-step\]/);
    assert.ok(!calls[0]!.turnInput.includes("out_new"));
    assert.match(calls[1]!.turnInput, /out_new \[delivery\|builtin:sink-preview\]/);
    assert.match(calls[1]!.turnInput, /run-42/);

    // 3. 历史以严格交替的结构化消息回放，并携带工具/提案面包屑
    assert.equal(calls[0]!.historyMessages, undefined);
    assert.equal(calls[1]!.historyMessages?.length, 2);
    assert.equal(calls[1]!.historyMessages![0]!.role, "user");
    assert.equal(calls[1]!.historyMessages![0]!.content, "先加一个输出节点");
    assert.equal(calls[1]!.historyMessages![1]!.role, "assistant");
    assert.match(calls[1]!.historyMessages![1]!.content, /提案 prop-.*补充输出槽节点/);
    assert.equal(calls[2]!.historyMessages?.length, 4);

    // 4. seedSessionManagerHistory 能真实灌入 Pi SessionManager 并正确还原会话上下文
    const seededMessages = previewSeededSessionMessages(dir, calls[2]!.historyMessages, {
      api: "openai-completions",
      provider: "deepseek",
      id: "deepseek-v4-pro",
    });
    assert.equal(seededMessages.length, 4);
    assert.equal(seededMessages[0]!.role, "user");
    assert.equal(seededMessages[1]!.role, "assistant");
    assert.equal(seededMessages[2]!.role, "user");
    assert.equal(seededMessages[3]!.role, "assistant");
  });
});

test("AI-3：超过 10 轮自动触发确定性滚动摘要、持久化至 meta.json 且按 epoch 稳定保持前缀缓存", async () => {
  await withTempWorkspace(async (dir) => {
    const store = new GraphPackageStore(dir);
    const prefabs = new PrefabRegistry({ workspaceDir: dir });
    prefabs.loadAll();
    seedEmptyGraph(store, "g_compact", "长对话压缩测试");

    const capturedHistories: Array<CopilotHistoryMessage[] | undefined> = [];
    const capturedSysPrompts: string[] = [];

    const runner: SessionRunner = {
      async createSession(deps: CreateCopilotSessionDeps): Promise<CopilotSession> {
        capturedSysPrompts.push(deps.systemPrompt);
        capturedHistories.push(deps.historyMessages);
        return {
          async run() {},
          getActiveToolNames: () => deps.tools.map((t) => t.name),
          getLastAssistantText: () => `已完成第 ${capturedSysPrompts.length} 轮任务处理。`,
          async dispose() {},
        };
      },
    };

    const svc = new AssistantService({
      workspaceDir: dir,
      store,
      prefabs,
      sessionRunner: runner,
    });
    const thread = svc.createThread("g_compact", "Long Session");

    // 连续发送 13 轮（26 条消息 > 默认 20 条 = 10 轮阈值）
    for (let i = 1; i <= 13; i += 1) {
      await svc.sendMessage("g_compact", thread.threadId, i === 1 ? "核心目标：构建图文转视频 DeepSeek 产线" : `第 ${i} 轮迭代微调参数 ${i}`);
    }

    // 全部 13 轮 systemPrompt 始终 100% 字节一致
    const baseSys = capturedSysPrompts[0]!;
    for (let i = 1; i < capturedSysPrompts.length; i += 1) {
      assert.equal(capturedSysPrompts[i], baseSys, `第 ${i + 1} 轮 systemPrompt 不得漂移`);
    }

    // 第 11 轮前未压缩（prior=20 <= 20），第 12 轮（prior=22 > 20）首次触发压缩
    const beforeCompact = new AssistantStore(dir).getThread("g_compact", thread.threadId);
    assert.ok(beforeCompact?.meta.rollingSummary, "超过 10 轮后必须持久化 rollingSummary 到 meta.json");
    assert.equal(beforeCompact!.meta.rollingSummary!.compactedCount, 10);
    assert.match(beforeCompact!.meta.rollingSummary!.text, /核心目标：构建图文转视频 DeepSeek 产线/);

    // 第 12 轮与第 13 轮：摘要前缀完全一致（epoch 稳定，避免每轮抖动失效 KV 缓存）
    const h12 = capturedHistories[11]!;
    const h13 = capturedHistories[12]!;
    assert.ok(h12.length <= 16, `压缩后历史消息应有界，实际 ${h12.length}`);
    assert.match(h12[0]!.content, /早期对话滚动摘要/);
    assert.equal(h12[0]!.content, h13[0]!.content, "第 13 轮不应重复改写滚动摘要前缀，保持 KV 缓存命中");

    // 模拟重启后新建 AssistantService 实例，仍可读取持久化滚动摘要
    let restartedHistory: CopilotHistoryMessage[] | undefined;
    const svc2 = new AssistantService({
      workspaceDir: dir,
      store,
      prefabs,
      sessionRunner: {
        async createSession(deps) {
          restartedHistory = deps.historyMessages;
          return {
            async run() {},
            getActiveToolNames: () => deps.tools.map((t) => t.name),
            getLastAssistantText: () => "重启恢复成功",
            async dispose() {},
          };
        },
      },
    });
    await svc2.sendMessage("g_compact", thread.threadId, "重启后继续");
    assert.ok(restartedHistory && restartedHistory.length > 0);
    assert.match(restartedHistory![0]!.content, /核心目标：构建图文转视频 DeepSeek 产线/);
  });
});

test("AI-3：thinkingLevel 优先级（per-turn > thread > service > modelService defaults）与 executor-factory-assembler 透传", async () => {
  await withTempWorkspace(async (dir) => {
    const store = new GraphPackageStore(dir);
    const prefabs = new PrefabRegistry({ workspaceDir: dir });
    prefabs.loadAll();
    seedEmptyGraph(store, "g_think", "Thinking Test");

    const seenLevels: Array<CopilotThinkingLevel | undefined> = [];
    const runner: SessionRunner = {
      async createSession(deps) {
        seenLevels.push(deps.thinkingLevel);
        return {
          async run() {},
          getActiveToolNames: () => deps.tools.map((t) => t.name),
          getLastAssistantText: () => "ok",
          async dispose() {},
        };
      },
    };

    const svc = new AssistantService({
      workspaceDir: dir,
      store,
      prefabs,
      sessionRunner: runner,
      thinkingLevel: "low",
    });
    const thread = svc.createThread("g_think", "Think");

    // 1. 回退到 service 默认 low
    await svc.sendMessage("g_think", thread.threadId, "r1");
    // 2. 线程级覆写 medium
    new AssistantStore(dir).updateThinkingLevel("g_think", thread.threadId, "medium");
    await svc.sendMessage("g_think", thread.threadId, "r2");
    // 3. 单轮显式覆写 high 最高优先
    await svc.sendMessage("g_think", thread.threadId, "r3", { thinkingLevel: "high" });

    assert.deepEqual(seenLevels, ["low", "medium", "high"]);

    // 4. 验证 createCopilotRunnerWithModelOverride 读取 modelService.getDefaults().thinkingLevel
    let capturedFromAssembler: CopilotThinkingLevel | undefined;
    let defaultsReadCount = 0;
    const mockModelService = {
      agentDir: dir,
      getRuntime: () => ({}),
      getDefaults: () => {
        defaultsReadCount += 1;
        return { thinkingLevel: "high" };
      },
      resolveModelForNode: () => ({ ok: false as const, reason: "stub_no_key" }),
    };
    const wrapped = createCopilotRunnerWithModelOverride({
      workspaceDir: dir,
      modelService: mockModelService as never,
      injectedRunner: {
        async createSession(deps) {
          capturedFromAssembler = deps.thinkingLevel;
          return {
            async run() {},
            getActiveToolNames: () => [],
            getLastAssistantText: () => "",
            async dispose() {},
          };
        },
      },
    });
    await wrapped.createSession({ tools: [], systemPrompt: "p", thinkingLevel: "medium" });
    assert.equal(capturedFromAssembler, "medium");

    const realBranch = createCopilotRunnerWithModelOverride({
      workspaceDir: dir,
      modelService: mockModelService as never,
      injectedRunner: undefined,
    });
    await assert.rejects(
      () => realBranch.createSession({ tools: [], systemPrompt: "p", modelOverride: { provider: "deepseek", model: "deepseek-v4-pro" } }),
      (err: unknown) => {
        assert.match((err as Error).message, /模型未配置/);
        return true;
      },
      "带 modelOverride 时应走 overrideRunner 并正确解析 modelService",
    );
    assert.ok(defaultsReadCount >= 1, "executor-factory-assembler 必须读取 modelService.getDefaults().thinkingLevel");
  });
});

test("AI-2：run_and_diagnose 与 start_run(waitForCompletion) 1 步闭环、闸门早退、超时护栏、AbortSignal 中止与安全红线", async () => {
  await withTempWorkspace(async (dir) => {
    const store = new GraphPackageStore(dir);
    const prefabs = new PrefabRegistry({ workspaceDir: dir });
    prefabs.loadAll();
    seedEmptyGraph(store, "g_heal", "自修复试跑图");

    type LifecycleListener = (info: { runId: string; graphId: string; status: string; error?: string }) => void;
    const listeners = new Set<LifecycleListener>();
    let runSeq = 0;
    const runStates = new Map<string, { status: string; error?: string; failedNode?: boolean }>();
    const cancelledRuns: string[] = [];

    const mockController = {
      subscribeRunLifecycle: (fn: LifecycleListener) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      start: async (input: Record<string, unknown>) => {
        const runId = `run-${++runSeq}`;
        const mode = String((input.statePatch as Record<string, unknown> | undefined)?.__testMode ?? "complete");
        runStates.set(runId, { status: "running" });
        if (mode === "complete") {
          setTimeout(() => {
            runStates.set(runId, { status: "completed" });
            for (const fn of listeners) fn({ runId, graphId: "g_heal", status: "completed" });
          }, 25);
        } else if (mode === "fail") {
          setTimeout(() => {
            runStates.set(runId, { status: "failed", error: "script_exit_1", failedNode: true });
            for (const fn of listeners) fn({ runId, graphId: "g_heal", status: "failed", error: "script_exit_1" });
          }, 25);
        } else if (mode === "gate") {
          setTimeout(() => {
            runStates.set(runId, { status: "waiting" });
            for (const fn of listeners) fn({ runId, graphId: "g_heal", status: "waiting" });
          }, 25);
        }
        // mode === "hang": stays running forever until timeout or abort
        return { runId };
      },
      cancel: async (runId: string) => {
        cancelledRuns.push(runId);
        runStates.set(runId, { status: "cancelled" });
      },
      runList: () =>
        [...runStates.entries()].map(([runId, st]) => ({
          runId,
          graphId: "g_heal",
          status: st.status,
          createdAt: 1000,
          ...(st.error ? { error: st.error } : {}),
        })),
      view: async (runId: string) => {
        const st = runStates.get(runId) ?? { status: "running" };
        return {
          runId,
          graphId: "g_heal",
          status: st.status,
          costSummary: { totalUsd: 0.005 },
          nodes: [
            { nodeUid: "step1", status: "complete", costUsd: 0.002 },
            {
              nodeUid: "step2",
              status: st.failedNode ? "failed" : st.status === "completed" ? "complete" : "running",
              costUsd: 0.003,
              ...(st.failedNode ? { lastVerdict: "REJECT" } : {}),
            },
          ],
        };
      },
      listRunOutputs: (_g: string, runId: string) => {
        const st = runStates.get(runId);
        return {
          outputs: [
            { nodeUid: "step1", content: "ok" },
            { nodeUid: "step2", content: st?.failedNode ? "boom" : "done", ...(st?.error ? { error: st.error } : {}) },
          ],
        };
      },
      tools: (runId: string) => {
        const st = runStates.get(runId);
        return st?.failedNode
          ? [{ nodeUid: "step2", toolName: "bash", status: "error", error: "script_exit_1", durationMs: 120 }]
          : [];
      },
      runMetrics: () => ({ totalDurationMs: 200, parallelSpeedup: 1, cacheReadRatio: 0.8, rejectRounds: 0, spans: [] }),
      blackboardRead: () => ({}),
    };

    const ports = createRunAndAcceptancePorts(mockController as never, prefabs, false, dir);
    const tools = buildAssistantTools({
      graphId: "g_heal",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      inspect: ports as never,
      permissionTier: "autonomous",
      includeBatchGraphTools: true,
    });
    const runAndDiagnoseTool = tools.find((t) => t.name === "run_and_diagnose")!;
    const startRunTool = tools.find((t) => t.name === "start_run")!;
    assert.ok(runAndDiagnoseTool, "run_and_diagnose 工具必须自动挂载");

    // 1. 正常 1 步跑通并返回完整 bundle
    const okRaw = await runAndDiagnoseTool.execute(
      "rd-1",
      { budgetUsd: 1, timeoutMs: 5000, statePatch: { __testMode: "complete" } },
      undefined,
      undefined,
      {} as never,
    );
    const okRes = parseToolResult(okRaw);
    assert.equal(okRes.isError, false);
    assert.equal(okRes.json?.ok, true);
    assert.equal(okRes.json?.status, "completed");
    assert.equal(okRes.json?.timedOut, false);
    assert.equal((okRes.json?.bundle as { hasRun: boolean })?.hasRun, true);
    assert.match(summarizeToolResult("run_and_diagnose", okRaw), /试跑诊断 run-1 · completed/);

    // 2. 失败运行直接带回 failedNodes 与自修复 nextHint
    const failRaw = await runAndDiagnoseTool.execute(
      "rd-2",
      { budgetUsd: 1, timeoutMs: 5000, failedOnly: true, statePatch: { __testMode: "fail" } },
      undefined,
      undefined,
      {} as never,
    );
    const failRes = parseToolResult(failRaw);
    assert.equal(failRes.json?.ok, false);
    assert.equal(failRes.json?.status, "failed");
    assert.deepEqual((failRes.json?.bundle as { failedNodes: string[] })?.failedNodes, ["step2"]);
    assert.match(String(failRes.json?.nextHint ?? ""), /patch/i);

    // 3. 遇到人工闸门立即早退（waitingForGate=true, timedOut=false）
    const gateRaw = await runAndDiagnoseTool.execute(
      "rd-3",
      { budgetUsd: 1, timeoutMs: 5000, statePatch: { __testMode: "gate" } },
      undefined,
      undefined,
      {} as never,
    );
    const gateRes = parseToolResult(gateRaw);
    assert.equal(gateRes.json?.waitingForGate, true);
    assert.equal(gateRes.json?.timedOut, false);
    assert.match(summarizeToolResult("run_and_diagnose", gateRaw), /待人工闸门/);

    // 4. 超时护栏（500ms 准时返回 timedOut=true，不卡死）
    const toRaw = await runAndDiagnoseTool.execute(
      "rd-4",
      { budgetUsd: 1, timeoutMs: 500, statePatch: { __testMode: "hang" } },
      undefined,
      undefined,
      {} as never,
    );
    const toRes = parseToolResult(toRaw);
    assert.equal(toRes.json?.timedOut, true);
    assert.equal(toRes.json?.ok, false);

    // 5. AbortSignal 立即中止等待并触发 controller.cancel
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 35);
    const abRaw = await runAndDiagnoseTool.execute(
      "rd-5",
      { budgetUsd: 1, timeoutMs: 10_000, statePatch: { __testMode: "hang" } },
      ac.signal,
      undefined,
      {} as never,
    );
    const abRes = parseToolResult(abRaw);
    assert.equal(abRes.json?.aborted, true);
    assert.equal(abRes.json?.timedOut, false);
    assert.ok(cancelledRuns.includes(String(abRes.json?.runId)), "AbortSignal 中止时应调用 controller.cancel");

    // 6. start_run({ waitForCompletion: true }) 支持同步等待
    const srRaw = await startRunTool.execute(
      "sr-1",
      { budgetUsd: 1, waitForCompletion: true, timeoutMs: 5000, statePatch: { __testMode: "complete" } },
      undefined,
      undefined,
      {} as never,
    );
    const srRes = parseToolResult(srRaw);
    assert.equal(srRes.json?.status, "completed");
    assert.equal(srRes.json?.timedOut, false);

    // 7. 安全与预算硬红线：readonly 阻断、预算 >5 / 超时 >120000 拒绝、治理禁用集包含 run_and_diagnose
    const roTools = buildAssistantTools({
      graphId: "g_heal",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      inspect: ports as never,
      permissionTier: "readonly",
      includeBatchGraphTools: true,
    });
    const roRun = roTools.find((t) => t.name === "run_and_diagnose")!;
    assert.equal(parseToolResult(await roRun.execute("ro-1", {}, undefined, undefined, {} as never)).isError, true);
    assert.equal(
      parseToolResult(await runAndDiagnoseTool.execute("bad-b", { budgetUsd: 9 }, undefined, undefined, {} as never)).isError,
      true,
    );
    assert.equal(
      parseToolResult(await runAndDiagnoseTool.execute("bad-t", { timeoutMs: 999_999 }, undefined, undefined, {} as never)).isError,
      true,
    );
    assert.ok(ASSISTANT_GOVERNANCE_FORBIDDEN_TOOLS.has("run_and_diagnose"));
  });
});

test("AI-4 1 行修复与总载荷门禁：OpenUI 提示词 100% 合法白名单组件且挂载工具总载荷仍严格 < 35 KB", async () => {
  await withTempWorkspace(async (dir) => {
    const store = new GraphPackageStore(dir);
    const prefabs = new PrefabRegistry({ workspaceDir: dir });
    prefabs.loadAll();
    seedEmptyGraph(store, "g_ui", "OpenUI 门禁图");

    const prompt = renderAssistantSystemPrompt({
      graphId: "g_ui",
      history: [],
      toolNames: [...ASSISTANT_TOOL_NAMES, "inspect_graph", "build_graph_patch", "run_and_diagnose"],
    });
    assert.ok(!prompt.includes("Metric/Table/Badge/Text"), "禁止推荐不存在的 Table / Text 组件");
    const match = prompt.match(/使用 ([A-Za-z/]+) 声明式语法/);
    assert.ok(match && match[1], "应包含 OpenUI 组件白名单指引");
    const names = match![1]!.split("/");
    for (const comp of names) {
      assert.equal(isKnownOpenUiComponent(comp), true, `提示词中的 OpenUI 组件 ${comp} 必须存在于白名单目录`);
    }
    assert.ok(names.includes("DataTable"));
    assert.ok(names.includes("Markdown"));

    // 白名单不变量 & 全量载荷 < 35 KB（含 run_and_diagnose）
    assert.equal(COPILOT_TOOL_NAMES.length, 4);
    assert.equal(ASSISTANT_TOOL_NAMES.length, 34);
    const noop = async () => ({});
    const fullInspect = {
      listRuns: noop, runView: noop, runTools: noop, listEntries: noop, readBlackboard: noop, listConfiguredModels: noop,
      inspectRunBundle: noop, runAndDiagnose: noop, startRun: noop, stopRun: noop, inspectAcceptance: noop, compareAcceptance: noop,
      startChamberTest: noop, compareRuns: noop, inspectRunMetrics: noop,
      listWorkspaceGraphs: noop, listMounts: noop, browseDirectory: noop, readWorkspaceFile: noop, searchWorkspaceFiles: noop, readProjectContext: noop,
      applyProposal: noop, editChamber: noop, wrapIntoChamber: noop, arrangeLayout: noop, controlNodeState: noop,
      inspectMediaAsset: noop, updateKnowledge: noop, manageWorkbenchAssets: noop, listToolsAndMcp: noop, managePendingGates: noop,
      vault: { listTree: noop, search: noop, outline: noop, read: noop, write: noop, append: noop, kvSet: noop },
      knowledgeLibrary: { listCatalog: noop, openBook: noop, search: noop, readEntries: noop, recordBook: noop, recordEntry: noop },
      collabTable: { list: noop, get: noop, create: noop, upsertRow: noop },
      appSpecialists: { list: noop, get: noop, invoke: noop },
      cliToolKits: { list: noop, probe: noop, register: noop, test: noop, remove: noop },
      webSearch: noop,
      triggers: { list: noop, get: noop, history: noop, previewCron: noop, create: noop, update: noop, toggle: noop, fireNow: noop, delete: noop },
      environment: { capabilities: noop, listEnvironments: noop },
      terminals: { list: noop, read: noop },
      assistantMemory: { list: () => [], search: () => [], save: () => ({}), update: () => ({}), delete: () => ({}), buildPromptDigest: () => "" },
      secretVault: { list: () => [], upsert: () => ({}), updateMeta: () => ({}), delete: () => ({}), getSettings: () => ({ autoCaptureSecrets: true }), buildPromptSummary: () => "" },
    };
    const tools = buildAssistantTools({
      graphId: "g_ui",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      inspect: fullInspect as never,
      includeBatchGraphTools: true,
    });
    const totalBytes = tools.reduce(
      (sum, t) => sum + Buffer.byteLength(t.description ?? "", "utf8") + Buffer.byteLength(JSON.stringify(t.parameters ?? {}), "utf8"),
      0,
    );
    assert.ok(tools.some((t) => t.name === "run_and_diagnose"));
    assert.ok(totalBytes < 35_000, `含 run_and_diagnose 全量挂载载荷 ${totalBytes} B 必须严格 < 35,000 B`);
  });
});

test("Route B Stage 1：ideEditorContext 注入 <turn_context>（含截断与脱敏）且 systemPrompt 跨回合 100% 字节一致", async () => {
  await withTempWorkspace(async (dir) => {
    const store = new GraphPackageStore(dir);
    const prefabs = new PrefabRegistry({ workspaceDir: dir });
    prefabs.loadAll();
    seedEmptyGraph(store, "g_ide", "IDE 上下文融合测试图");

    const captured: Array<{ systemPrompt: string; turnInput: string }> = [];
    const svc = new AssistantService({
      workspaceDir: dir,
      store,
      prefabs,
      sessionRunner: {
        async createSession(deps) {
          const rec = { systemPrompt: deps.systemPrompt, turnInput: "" };
          captured.push(rec);
          return {
            async run(input: string) {
              rec.turnInput = input;
            },
            getActiveToolNames: () => deps.tools.map((t) => t.name),
            getLastAssistantText: () => "已读取编辑器上下文并给出修改建议。",
            async dispose() {},
          };
        },
      },
    });
    const th = svc.createThread("g_ide", "IDE Fusion");

    // Turn 1：无 ideEditorContext
    await svc.sendMessage("g_ide", th.threadId, "先概览当前图");

    // Turn 2：携带超长选区（>3000 字符）、12 条诊断及疑似 API Key
    const fakeSecret = "sk-proj-IdeSelectionSecretNeverLeak1234567890";
    const hugeSelection = `const key = "${fakeSecret}";\n` + "a".repeat(3_500);
    const twelveDiags = Array.from({ length: 12 }, (_, idx) => ({
      message: `TS2322 error #${idx + 1}`,
      severity: "error",
      line: idx + 10,
    }));
    await svc.sendMessage("g_ide", th.threadId, "帮我修复这段代码的类型报错", {
      ideEditorContext: {
        filePath: "src/app.ts",
        languageId: "typescript",
        selectionText: hugeSelection,
        startLine: 10,
        endLine: 45,
        diagnostics: twelveDiags,
      },
    });

    assert.equal(captured.length, 2);
    // 1. systemPrompt 100% 字节一致（零 KV 缓存回归）
    assert.equal(
      captured[0]!.systemPrompt,
      captured[1]!.systemPrompt,
      "携带 ideEditorContext 前后 systemPrompt 必须逐字节一致",
    );
    assert.ok(!captured[1]!.systemPrompt.includes("src/app.ts"), "ideEditorContext 绝不可进入 systemPrompt");

    // 2. ideEditorContext 精准出现在 <turn_context> 中，且受截断与密钥脱敏保护
    const turn2In = captured[1]!.turnInput;
    assert.match(turn2In, /<turn_context>/);
    assert.match(turn2In, /IDE 活动编辑器上下文：src\/app\.ts · lang=typescript · L10-L45/);
    assert.match(turn2In, /已截断，原长/);
    assert.match(turn2In, /当前文件诊断（10 条（另省略 2 条））/);
    assert.ok(turn2In.includes("TS2322 error #10"));
    assert.ok(!turn2In.includes("TS2322 error #11"), "诊断条数应严格截断至 <= 10 条");
    assert.equal(turn2In.includes(fakeSecret), false, "选区代码中的明文密钥必须被脱敏");

    // 3. 验证 assistant.send_message RPC 完整透传可选 ideEditorContext（且向后兼容）
    let receivedByPort: Record<string, unknown> | undefined;
    const sendMessageStub: AssistantPort["sendMessage"] = async (_graphId, _threadId, _content, opts) => {
      receivedByPort = opts as unknown as Record<string, unknown>;
      return { turnId: "t-rpc-ide", threadId: th.threadId };
    };
    const router = createRpcRouterV2({
      workspaceDir: dir,
      assistant: {
        sendMessage: sendMessageStub,
      } as unknown as AssistantPort,
    });
    const rpcRes = await router.dispatch({
      id: "rpc-ide-1",
      method: "assistant.send_message",
      params: {
        graphId: "g_ide",
        threadId: th.threadId,
        content: "检查当前文件报错",
        ideEditorContext: {
          filePath: "packages/foo/bar.ts",
          languageId: "typescript",
          selectionText: "const x: number = 'bad';",
          startLine: 3,
          endLine: 3,
          diagnostics: [{ message: "TS2322", severity: "error", line: 3 }],
        },
      },
    });
    assert.equal("error" in rpcRes && Boolean(rpcRes.error), false, `assistant.send_message 应接受可选 ideEditorContext：${JSON.stringify(rpcRes)}`);
    assert.deepEqual(receivedByPort?.ideEditorContext, {
      filePath: "packages/foo/bar.ts",
      languageId: "typescript",
      selectionText: "const x: number = 'bad';",
      startLine: 3,
      endLine: 3,
      diagnostics: [{ message: "TS2322", severity: "error", line: 3 }],
    });
  });
});
