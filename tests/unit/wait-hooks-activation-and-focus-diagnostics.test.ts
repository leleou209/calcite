/**
 * 回归套件：
 * 1. `wait_hooks` 等延迟工具组经真实 Pi `createAgentSession` 在回合内通过 `activate_tool_group`
 *    真实注册并立刻可调用（彻底杜绝「返回 ok:true + 描述，但下一跳报 Tool wait_for_hooks not found」）；
 *    同时验证当工具确实未注册/不可用时 `activate_tool_group` 必须诚实报错而不伪造 ok:true。
 * 2. `focusNodeUid` 小范围试跑因必选上游未命中缓存而被裁剪跳过时，Runtime / RunView /
 *    `run_and_diagnose` / `start_run(waitForCompletion)` / `inspect_run_bundle` 全链路透出
 *    精确的缺失上游节点、入边与可操作 `nextHint`（不再误导去盲目修图重跑）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SlotArchiveStore } from "@calcite/archive";
import {
  AssistantService,
  PiSessionRunner,
  buildAssistantTools,
  InMemoryProposalSink,
  type CopilotSession,
  type CreateCopilotSessionDeps,
  type SessionRunner,
} from "@calcite/copilot";
import { GraphPackageStore } from "@calcite/graph";
import { CalciteModelService, ModelRuntime } from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { createCalciteDaemon } from "../../apps/daemon/src/index.ts";
import { createRunAndAcceptancePorts } from "../../apps/daemon/src/modules/assistant/run-port.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function seedSimpleGraph(store: GraphPackageStore, graphId: string): void {
  store.commitVersion({
    schemaVersion: 2,
    id: graphId,
    name: graphId,
    version: 1,
    profileTags: [],
    nodes: {},
    edges: {},
    blackboard: {},
    maxLoopCount: 5,
  });
}

function writeOpenAiSse(
  res: ServerResponse,
  chunks: Array<Record<string, unknown>>,
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "close",
  });
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

function makeToolCallSse(
  id: string,
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
): Array<Record<string, unknown>> {
  return [
    {
      id,
      object: "chat.completion.chunk",
      created: 1700000000,
      model: "mock-model",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: calls.map((c, idx) => ({
              index: idx,
              id: c.id,
              type: "function",
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          },
          finish_reason: null,
        },
      ],
    },
    {
      id,
      object: "chat.completion.chunk",
      created: 1700000000,
      model: "mock-model",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
    },
  ];
}

function makeTextSse(id: string, content: string): Array<Record<string, unknown>> {
  return [
    {
      id,
      object: "chat.completion.chunk",
      created: 1700000000,
      model: "mock-model",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    },
    {
      id,
      object: "chat.completion.chunk",
      created: 1700000000,
      model: "mock-model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
  ];
}

test("真实 PiSessionRunner：activate_tool_group(['wait_hooks']) 在同回合内真实解锁且可调用全部 4 个工具", async () => {
  const ws = makeTempDir("calcite-waithooks-ws-");
  const agentDir = makeTempDir("calcite-waithooks-agent-");
  writeFileSync(join(ws, "ready.txt"), "BUILD_DONE\n", "utf8");

  const capturedRequests: Array<{
    step: number;
    toolNames: string[];
    toolResults: Array<{ name?: string; content: string }>;
  }> = [];

  let step = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const bodyChunks: Buffer[] = [];
    req.on("data", (c: Buffer) => bodyChunks.push(c));
    req.on("end", () => {
      step += 1;
      const payload = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as {
        tools?: Array<{ function?: { name?: string } }>;
        messages?: Array<{ role?: string; name?: string; content?: unknown }>;
      };
      const toolNames = (payload.tools ?? [])
        .map((t) => t.function?.name)
        .filter((n): n is string => typeof n === "string");
      const toolResults = (payload.messages ?? [])
        .filter((m) => m.role === "tool")
        .map((m) => ({
          ...(typeof m.name === "string" ? { name: m.name } : {}),
          content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
        }));
      capturedRequests.push({ step, toolNames, toolResults });

      if (step === 1) {
        writeOpenAiSse(
          res,
          makeToolCallSse("c1", [
            { id: "call_act_1", name: "activate_tool_group", args: { groups: ["wait_hooks"] } },
          ]),
        );
        return;
      }
      if (step === 2) {
        writeOpenAiSse(
          res,
          makeToolCallSse("c2", [
            {
              id: "call_reg_1",
              name: "register_wait_hook",
              args: {
                kind: "file_change",
                label: "ready-file",
                path: "ready.txt",
                contains: "BUILD_DONE",
              },
            },
          ]),
        );
        return;
      }
      if (step === 3) {
        writeOpenAiSse(
          res,
          makeToolCallSse("c3", [
            { id: "call_list_1", name: "list_wait_hooks", args: {} },
            { id: "call_wait_1", name: "wait_for_hooks", args: { timeoutSeconds: 2, mode: "any" } },
          ]),
        );
        return;
      }
      writeOpenAiSse(res, makeTextSse("c4", "WAIT_HOOKS_VERIFIED_OK"));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  try {
    const modelSvc = await CalciteModelService.create({ agentDir });
    await modelSvc.upsertCustomProvider({
      providerId: "mock-openai",
      name: "Mock OpenAI",
      api: "openai-completions",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-test-mock-key",
      models: [{ id: "mock-model", name: "Mock Model" }],
    });
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
    });
    const model = modelRuntime.getModel("mock-openai", "mock-model");
    assert.ok(model, "必须解析到 mock-model");

    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    seedSimpleGraph(store, "g_wh");

    const runner = new PiSessionRunner({
      cwd: ws,
      agentDir,
      model,
      modelRuntime,
      timeoutMs: 20_000,
    });
    const svc = new AssistantService({
      workspaceDir: ws,
      store,
      prefabs,
      sessionRunner: runner,
      toolGroupMode: "progressive",
    });

    const thread = svc.createThread("g_wh", "wait-hooks 实测");
    // 刻意不含 wait/hook 关键词，确保 wait_hooks 初始处于 deferred 状态，必须通过 activate_tool_group 解锁
    const res = await svc.sendMessage("g_wh", thread.threadId, "请检查当前产线进度", {
      permissionTier: "copilot",
    });
    assert.equal(res.message?.content.includes("WAIT_HOOKS_VERIFIED_OK"), true);

    assert.equal(capturedRequests.length, 4, `应经历 4 次模型请求，实际 ${capturedRequests.length}`);

    // Step 1：初始活动工具必须精简（不含 wait_hooks，也不含 Pi 内置 bash/read/write/edit）
    const step1Tools = new Set(capturedRequests[0]!.toolNames);
    assert.equal(step1Tools.has("activate_tool_group"), true);
    assert.equal(step1Tools.has("wait_for_hooks"), false, "初始不应提前暴露 wait_for_hooks");
    assert.equal(step1Tools.has("register_wait_hook"), false);
    assert.equal(step1Tools.has("bash"), false, "绝不能放行 Pi 内置 bash 工具");
    assert.equal(step1Tools.has("write"), false, "绝不能放行 Pi 内置 write 工具");

    // Step 2：调用 activate_tool_group(["wait_hooks"]) 后，同回合下一跳必须立刻出现全部 4 个工具
    const step2Tools = new Set(capturedRequests[1]!.toolNames);
    for (const toolName of ["register_wait_hook", "wait_for_hooks", "list_wait_hooks", "cancel_wait_hook"]) {
      assert.equal(step2Tools.has(toolName), true, `激活 wait_hooks 后同回合必须暴露 ${toolName}`);
    }

    // Step 4：校验所有工具执行结果均无 "not found" 错误，且 wait_for_hooks 命中 ready.txt
    const finalToolResults = capturedRequests[3]!.toolResults;
    for (const tr of finalToolResults) {
      assert.doesNotMatch(tr.content, /not found/i, `工具执行不得报 not found：${tr.content}`);
    }
    const waitResText = finalToolResults.find((tr) => tr.content.includes("triggeredHooks") || tr.content.includes("ready-file"));
    assert.ok(waitResText, "wait_for_hooks 必须真实执行并返回命中结果");
    assert.match(waitResText.content, /BUILD_DONE|ready-file|triggered/i);
  } finally {
    server.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("activate_tool_group 诚实校验：底层会话未能激活目标工具时必须返回 error，绝不伪造 ok:true", async () => {
  const ws = makeTempDir("calcite-act-honest-");
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    seedSimpleGraph(store, "g_honest");

    let actOutcome: { isError?: boolean; text: string } | undefined;
    const brokenRunner: SessionRunner = {
      async createSession(deps: CreateCopilotSessionDeps): Promise<CopilotSession> {
        const active = deps.tools.map((t) => t.name);
        return {
          // 模拟底层注册表缺失该工具（setActiveToolsByName 静默忽略）
          activateTools() {
            return [...active];
          },
          async run() {
            const actTool = deps.tools.find((t) => t.name === "activate_tool_group")!;
            const raw = await actTool.execute("c1", { groups: ["wait_hooks"] }, undefined, undefined, {} as never);
            const rec = raw as { isError?: boolean; content: Array<{ text?: string }> };
            actOutcome = {
              ...(rec.isError !== undefined ? { isError: rec.isError } : {}),
              text: rec.content.map((c) => c.text ?? "").join(""),
            };
          },
          getActiveToolNames: () => [...active],
          getLastAssistantText: () => "checked",
          async dispose() {},
        };
      },
    };

    const svc = new AssistantService({
      workspaceDir: ws,
      store,
      prefabs,
      sessionRunner: brokenRunner,
      toolGroupMode: "progressive",
    });
    const thread = svc.createThread("g_honest", "honest");
    await svc.sendMessage("g_honest", thread.threadId, "检查节点", { permissionTier: "copilot" });

    assert.ok(actOutcome, "必须执行了 activate_tool_group");
    assert.equal(actOutcome.text.startsWith("ERROR:"), true, `底层未能注册激活任何工具时必须返回 ERROR:，实际：${actOutcome.text}`);
    assert.match(actOutcome.text, /wait_hooks|未注册|无法激活/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("focusNodeUid 小范围试跑遇未缓存必选上游：全链路明确指明缺失上游与精准 nextHint", async () => {
  const ws = makeTempDir("calcite-focus-block-ws-");
  const agentDir = makeTempDir("calcite-focus-block-agent-");
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: "test-focus-token",
  });
  try {
    daemon.controller.createGraph({ graphId: "g_phaser_focus", name: "Phaser Focus Test" });
    const store = new GraphPackageStore(ws);
    const topo = store.loadTopology("g_phaser_focus")!;
    store.commitVersion({
      ...topo,
      version: topo.version + 1,
      nodes: {
        forge: {
          uid: "forge",
          primitive: "script",
          prefabId: "builtin:script-js",
          overrides: {
            label: "玩法工程师 · Phaser 原型",
            script: { runtime: "js", command: "", code: "return { content: 'ok' };", timeoutMs: 5000 },
          },
          lifecycle: "active",
          execMode: "active",
        },
        verify: {
          uid: "verify",
          primitive: "script",
          prefabId: "builtin:work-browser",
          overrides: {
            label: "浏览器试玩校验",
            workBrowser: {
              displayMode: "headless",
              sourceMode: "file_bundle",
              lifecycleMode: "oneshot_inspect",
              entryPath: "game/index.html",
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        gamesink: {
          uid: "gamesink",
          primitive: "sink",
          prefabId: "builtin:sink-preview",
          overrides: { label: "可玩包交付" },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: {
          id: "e1",
          from: "forge",
          to: "verify",
          toPort: "reload",
          kind: "required",
          enabled: true,
        },
        e2: {
          id: "e2",
          from: "verify",
          to: "gamesink",
          fromPort: "snapshot",
          kind: "required",
          enabled: true,
        },
      },
    });

    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const runPorts = createRunAndAcceptancePorts(daemon.controller, prefabs, false, ws);
    const tools = buildAssistantTools({
      graphId: "g_phaser_focus",
      workspaceDir: ws,
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      inspect: runPorts as never,
      permissionTier: "autonomous",
      includeBatchGraphTools: true,
    });
    const runAndDiagnose = tools.find((t) => t.name === "run_and_diagnose")!;
    const startRun = tools.find((t) => t.name === "start_run")!;

    // 1. 直接用 focusNodeUid: "verify" 试跑（forge 从未执行，无槽位缓存）
    const raw = await runAndDiagnose.execute(
      "rd-focus",
      { focusNodeUid: "verify", budgetUsd: 1, timeoutMs: 10_000 },
      undefined,
      undefined,
      {} as never,
    );
    const parsed = JSON.parse((raw as { content: Array<{ text: string }> }).content[0]!.text) as {
      ok: boolean;
      runId: string;
      status: string;
      error?: string;
      nextHint?: string;
      focusBlockDiagnosis?: {
        focusNodeUid: string;
        missingUpstreams: string[];
        missingEdges: Array<{ from: string; to: string; toPort?: string }>;
      };
      bundle?: {
        finalReason?: string;
        lastError?: string;
        hints?: string[];
      };
    };

    assert.equal(parsed.ok, false);
    assert.equal(parsed.status, "blocked");
    assert.match(parsed.error ?? "", /blocked_no_sink_output/);
    assert.match(parsed.error ?? "", /verify/);
    assert.match(parsed.error ?? "", /forge/);
    assert.match(parsed.error ?? "", /reload/);
    assert.match(parsed.nextHint ?? "", /forge/);
    assert.match(parsed.nextHint ?? "", /聚焦试跑|focusNodeUid/);
    assert.match(parsed.nextHint ?? "", /触发源|整体运行|缓存/);
    assert.doesNotMatch(parsed.nextHint ?? "", /max 2 self-heal iterations/i, "不得再盲目建议自修复修图重跑");

    assert.equal(parsed.focusBlockDiagnosis?.focusNodeUid, "verify");
    assert.deepEqual(parsed.focusBlockDiagnosis?.missingUpstreams, ["forge"]);
    assert.equal(parsed.focusBlockDiagnosis?.missingEdges?.[0]?.toPort, "reload");

    // 2. 验证底层 events 与 RunView 同样记录精准原因
    const events = daemon.controller.events(parsed.runId);
    const verifySkip = events.find((e) => e.type === "node_skipped" && e.nodeId === "verify");
    assert.equal(verifySkip?.data?.reason, "upstream_pruned_by_partial_plan");
    assert.deepEqual(verifySkip?.data?.missingUpstreams, ["forge"]);

    const view = await daemon.controller.view(parsed.runId);
    assert.equal(view.finalReason, "blocked_no_sink_output");
    assert.match(view.lastError ?? "", /verify/);
    assert.match(view.lastError ?? "", /forge/);

    // 3. 验证 inspect_run_bundle 与 start_run(waitForCompletion) 同样透出精准提示
    assert.equal(parsed.bundle?.finalReason, "blocked_no_sink_output");
    assert.ok((parsed.bundle?.hints ?? []).some((h) => h.includes("forge") && h.includes("verify")));

    const srRaw = await startRun.execute(
      "sr-focus",
      { focusNodeUid: "verify", budgetUsd: 1, waitForCompletion: true, timeoutMs: 10_000 },
      undefined,
      undefined,
      {} as never,
    );
    const srParsed = JSON.parse((srRaw as { content: Array<{ text: string }> }).content[0]!.text) as {
      status: string;
      error?: string;
      nextHint?: string;
      focusBlockDiagnosis?: { missingUpstreams: string[] };
    };
    assert.equal(srParsed.status, "blocked");
    assert.match(srParsed.error ?? "", /forge/);
    assert.match(srParsed.nextHint ?? "", /verify/);
    assert.deepEqual(srParsed.focusBlockDiagnosis?.missingUpstreams, ["forge"]);

    // 4. 顺带确认 archive 中未残留假槽位
    assert.equal(new SlotArchiveStore({ workspaceDir: ws }).listEntries("g_phaser_focus", "main", "verify").length, 0);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
