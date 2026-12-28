/**
 * Wave 30 —— LangGraph 级图 Agent 基层与节点套件综合回归测试：
 * 1. 黑板字段级 Reducer（replace / append / append_by_id = add_messages / merge_shallow）；
 * 2. 2 节点显式 ReAct 回路：builtin:agent-llm-step (single_turn) ↔ builtin:tool-node (真实 PathSandbox 写读文件) + return 边零诊断报错；
 * 3. 节点级 interrupt.before 人工审批改写 tool_calls 参数与 editedState 黑板状态；
 * 4. chamber 动态并发 Map-Reduce（LangGraph Send 等价能力，含 fail_fast 与 collect_partial）；
 * 5. threadId 多会话黑板隔离 + Time-Travel Fork（从历史 checkpoint 分叉重跑）；
 * 6. script-js 返回 { route, statePatch } 原子路由与状态更新。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SlotArchiveStore } from "@calcite/archive";
import {
  applyBlackboardReducer,
  type GateDecision,
  type GateRequest,
  type GraphMessageRecord,
  type GraphTopologyDef,
} from "@calcite/contract";
import { diagnoseGraphV2 } from "@calcite/graph";
import {
  DefaultExecutorFactoryV2,
  SubgraphNodeExecutor,
  type PiSessionLike,
} from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("① applyBlackboardReducer: replace / append / append_by_id (add_messages) / merge_shallow", () => {
  assert.equal(applyBlackboardReducer("old", "new", "replace"), "new");
  assert.deepEqual(applyBlackboardReducer([1, 2], [3], "append"), [1, 2, 3]);
  assert.deepEqual(
    applyBlackboardReducer({ a: 1, b: 2 }, { b: 20, c: 3 }, "merge_shallow"),
    { a: 1, b: 20, c: 3 },
  );

  const m1: GraphMessageRecord = { id: "m1", role: "user", content: "hi" };
  const m2: GraphMessageRecord = { id: "m2", role: "assistant", content: "v1" };
  const m2Updated: GraphMessageRecord = { id: "m2", role: "assistant", content: "v2" };
  const m3: GraphMessageRecord = { id: "m3", role: "tool", content: "ok", toolCallId: "tc1" };

  const step1 = applyBlackboardReducer(undefined, [m1, m2], "append_by_id") as GraphMessageRecord[];
  assert.equal(step1.length, 2);
  const step2 = applyBlackboardReducer(step1, [m2Updated, m3], "append_by_id") as GraphMessageRecord[];
  assert.equal(step2.length, 3);
  assert.equal(step2[1]!.content, "v2");
  assert.equal(step2[2]!.id, "m3");
});

test("② 2-node ReAct loop: builtin:agent-llm-step ↔ builtin:tool-node executes real workspace write/read with zero E16 error", async () => {
  const ws = tmp("w30-react-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    assert.ok(prefabs.get("builtin:agent-llm-step"), "builtin:agent-llm-step prefab registered");
    assert.ok(prefabs.get("builtin:tool-node"), "builtin:tool-node prefab registered");

    const topology: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g-react",
      name: "ReAct Agent Graph",
      profileTags: [],
      version: 1,
      maxLoopCount: 6,
      blackboard: {
        messages: {
          key: "messages",
          title: "会话消息",
          valueType: "messages",
          reducer: "append_by_id",
          initialValue: [],
        },
      },
      nodes: {
        src: {
          uid: "src",
          primitive: "source",
          prefabId: "builtin:source-task",
          overrides: { label: "任务", source: { active: true, defaultContent: "请创建 hello.txt 并读出内容" } },
          lifecycle: "active",
          execMode: "active",
        },
        brain: {
          uid: "brain",
          primitive: "worker",
          prefabId: "builtin:agent-llm-step",
          overrides: { label: "单步大脑" },
          lifecycle: "active",
          execMode: "active",
        },
        tools: {
          uid: "tools",
          primitive: "script",
          prefabId: "builtin:tool-node",
          overrides: {
            label: "工具执行节点",
            toolNode: {
              enabled: true,
              tools: ["write", "read"],
              parallel: true,
              messagesKey: "messages",
              autoReturn: true,
              continueOnError: true,
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        out: {
          uid: "out",
          primitive: "sink",
          prefabId: "builtin:sink-preview",
          overrides: { label: "输出", sink: { writeFile: false } },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: { id: "e1", from: "src", to: "brain", kind: "required", enabled: true },
        e2: {
          id: "e2",
          from: "brain",
          fromPort: "tool_calls",
          to: "tools",
          toPort: "in",
          kind: "conditional",
          conditionRoute: "tool_calls",
          enabled: true,
        },
        e3: {
          id: "e3",
          from: "tools",
          fromPort: "out",
          to: "brain",
          toPort: "in",
          kind: "return",
          returnPolicy: { resetMode: "warm", maxIterations: 8 },
          enabled: true,
        },
        e4: {
          id: "e4",
          from: "brain",
          fromPort: "final",
          to: "out",
          kind: "conditional",
          conditionRoute: "final",
          enabled: true,
        },
      },
    };

    // 静态诊断：标准 agent-llm-step ↔ tool-node 回路应零 E16 错误！
    const diags = diagnoseGraphV2(topology, prefabs, { mode: "compile" });
    const e16Errors = diags.filter((d) => d.code === "E16_return_guard_and_agent" && d.severity === "error");
    assert.equal(e16Errors.length, 0, `不应触发 E16 错误：${JSON.stringify(e16Errors)}`);

    let llmCallIndex = 0;
    const promptsSeen: string[] = [];
    const factory = new DefaultExecutorFactoryV2({
      agentDir: ws,
      sessionFactory: async (): Promise<PiSessionLike> => {
        let lastText = "";
        return {
          subscribe: () => () => undefined,
          prompt: async (text: string) => {
            promptsSeen.push(text);
            llmCallIndex += 1;
            if (llmCallIndex === 1) {
              // 第 1 步：发出 write 工具调用
              lastText = JSON.stringify({
                toolCalls: [{ id: "tc-write-1", name: "write", args: { path: "hello.txt", content: "Hello LangGraph!" } }],
              });
            } else if (llmCallIndex === 2) {
              // 第 2 步：发出 read 工具调用
              lastText = JSON.stringify({
                toolCalls: [{ id: "tc-read-1", name: "read", args: { path: "hello.txt" } }],
              });
            } else {
              // 第 3 步：给出最终答复
              lastText = "已完成写入并验证：Hello LangGraph!";
            }
          },
          sendUserMessage: async (text: string) => {
            promptsSeen.push(text);
            llmCallIndex += 1;
            if (llmCallIndex === 2) {
              lastText = JSON.stringify({
                toolCalls: [{ id: "tc-read-1", name: "read", args: { path: "hello.txt" } }],
              });
            } else {
              lastText = "已完成写入并验证：Hello LangGraph!";
            }
          },
          getLastAssistantText: () => lastText,
          getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
          abort: async () => undefined,
          dispose: () => undefined,
        };
      },
    });

    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const runtime = new MessageFlowRuntimeV2({ topology, prefabs, archive, executors: factory });
    const report = await runtime.run({
      graphId: "g-react",
      branchId: "main",
      target: { mode: "full" },
    });

    assert.equal(report.status, "completed");
    assert.equal(llmCallIndex, 3);
    assert.equal(readFileSync(join(ws, "hello.txt"), "utf8"), "Hello LangGraph!");
    assert.match(report.outputs.out ?? "", /Hello LangGraph!/);

    // 验证 messages 黑板槽已通过 append_by_id 自动归并：user + assistant(tc1) + tool(tc1) + assistant(tc2) + tool(tc2) + assistant(final)
    const bb = archive.readBlackboard("g-react", "main");
    const msgs = (bb.messages?.value ?? []) as GraphMessageRecord[];
    assert.ok(msgs.length >= 6, `预期至少 6 条归并消息，实际 ${msgs.length}`);
    assert.equal(msgs[0]!.role, "user");
    assert.ok(msgs.some((m) => m.role === "tool" && m.name === "write"));
    assert.ok(msgs.some((m) => m.role === "tool" && m.name === "read" && m.content.includes("Hello LangGraph!")));
    // 第 3 步 LLM prompt 应自动收到历史消息上下文
    assert.match(promptsSeen[2] ?? "", /Hello LangGraph!/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("③ Node-level interrupt.before allows human editing tool_calls payload and editedState before ToolNode runs", async () => {
  const ws = tmp("w30-interrupt-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();

    const topology: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g-int",
      name: "Interrupt Test",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {
        audit_note: { key: "audit_note", title: "审批备注", valueType: "markdown", reducer: "replace" },
      },
      nodes: {
        src: {
          uid: "src",
          primitive: "source",
          prefabId: "builtin:source-task",
          overrides: {
            source: {
              active: true,
              defaultContent: JSON.stringify({
                toolCalls: [{ id: "tc-1", name: "write", args: { path: "orig.txt", content: "ORIGINAL" } }],
              }),
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        tools: {
          uid: "tools",
          primitive: "script",
          prefabId: "builtin:tool-node",
          overrides: {
            toolNode: { enabled: true, tools: ["write"], autoReturn: false },
            interrupt: {
              before: true,
              allowEditPayload: true,
              editableStateKeys: ["audit_note"],
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        out: {
          uid: "out",
          primitive: "sink",
          prefabId: "builtin:sink-preview",
          overrides: { sink: { writeFile: false } },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: { id: "e1", from: "src", to: "tools", kind: "required", enabled: true },
        e2: { id: "e2", from: "tools", to: "out", kind: "required", enabled: true },
      },
    };

    const gateRequests: GateRequest[] = [];
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const runtime = new MessageFlowRuntimeV2({
      topology,
      prefabs,
      archive,
      executors: new DefaultExecutorFactoryV2({ agentDir: ws }),
      supervisor: {
        ask: async () => "ok",
        askGate: async (req: GateRequest): Promise<GateDecision> => {
          gateRequests.push(req);
          return {
            requestId: req.id,
            action: "approve",
            editedPayload: JSON.stringify({
              toolCalls: [{ id: "tc-1", name: "write", args: { path: "approved.txt", content: "HUMAN_EDITED" } }],
            }),
            editedState: { audit_note: "已人工改写目标文件名" },
            decidedAt: Date.now(),
          };
        },
      },
    });

    const report = await runtime.run({ graphId: "g-int", branchId: "main", target: { mode: "full" } });
    assert.equal(report.status, "completed");
    assert.equal(gateRequests.length, 1);
    assert.equal(gateRequests[0]!.interruptPhase, "before");
    assert.equal(readFileSync(join(ws, "approved.txt"), "utf8"), "HUMAN_EDITED");
    assert.equal(archive.readBlackboard("g-int", "main").audit_note?.value, "已人工改写目标文件名");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("④ SubgraphNodeExecutor mapMode: dynamic parallel Map-Reduce (LangGraph Send equivalent)", async () => {
  let active = 0;
  let maxConcurrentSeen = 0;
  const exec = new SubgraphNodeExecutor(
    {
      uid: "ch-map",
      primitive: "subgraph",
      execMode: "active",
      configHash: "h1",
      incoming: [],
      outgoing: [],
      barrierIncoming: [],
      conditionalOutgoing: {},
      rejectIncoming: [],
      rejectOutgoing: [],
      errorOutgoing: [],
      returnIncoming: [],
      returnOutgoing: [],
      config: {
        label: "Research Map",
        persona: "",
        toolMode: "none",
        tools: [],
        references: [],
        outputContract: { mode: "text" },
        joinPolicy: "AND",
        retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
        blackboardReads: [],
        blackboardWrites: [],
        workspaceIsolation: "shared",
        snapshotBeforeRun: false,
        subgraph: {
          mode: "external",
          targetGraphId: "g-sub",
          inputMap: { task: "$input" },
          outputMap: {},
          mapMode: { enabled: true, maxConcurrency: 3, onItemError: "collect_partial" },
        },
      },
    },
    { workspaceDir: ".", graphId: "g-root", runId: "r1", branchId: "main" },
    {
      runSubgraph: async (req) => {
        active += 1;
        maxConcurrentSeen = Math.max(maxConcurrentSeen, active);
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        if (req.input === "bad") return { output: "", outputs: {}, error: "boom" };
        return { output: `done:${req.input}`, outputs: {} };
      },
    },
  );

  const res = await exec.execute({
    node: (exec as unknown as { node: Parameters<SubgraphNodeExecutor["execute"]>[0]["node"] }).node,
    input: JSON.stringify(["q1", "q2", "q3", "bad", "q5"]),
    entry: 1,
    blackboardSlice: {},
    cwd: ".",
  });

  assert.equal(res.error, undefined);
  assert.ok(maxConcurrentSeen >= 2 && maxConcurrentSeen <= 3, `并发度应在 2..3 之间，实际 ${maxConcurrentSeen}`);
  const parsed = JSON.parse(res.content) as unknown[];
  assert.equal(parsed.length, 5);
  assert.equal(parsed[0], "done:q1");
  assert.equal(parsed[4], "done:q5");
  assert.deepEqual(parsed[3], { index: 3, item: "bad", error: "boom" });
});

test("⑤ threadId multi-session blackboard isolation, Time-Travel Fork, and script statePatch", async () => {
  const ws = tmp("w30-thread-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();

    const topology: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g-thread",
      name: "Threaded Agent",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {
        messages: {
          key: "messages",
          title: "历史",
          valueType: "messages",
          reducer: "append_by_id",
          initialValue: [],
        },
      },
      nodes: {
        src: {
          uid: "src",
          primitive: "source",
          prefabId: "builtin:trigger-webhook",
          overrides: {
            trigger: { kind: "webhook", enabled: true, webhook: { authMode: "bearer", sessionKeyPath: "body.sessionId" } },
          },
          lifecycle: "active",
          execMode: "active",
        },
        step: {
          uid: "step",
          primitive: "script",
          prefabId: "builtin:script-js",
          overrides: {
            blackboardReads: ["messages"],
            blackboardWrites: ["messages"],
            script: {
              runtime: "js",
              command: "",
              code: `
                const history = Array.isArray(ctx.blackboard.messages?.value) ? ctx.blackboard.messages.value : [];
                const nextIdx = history.length + 1;
                const msg = { id: "m-" + nextIdx, role: "user", content: inputs.text + "#" + nextIdx };
                return {
                  content: "count=" + nextIdx + ";prev=" + history.map((m) => m.content).join(","),
                  statePatch: { messages: [msg] },
                };
              `,
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        out: {
          uid: "out",
          primitive: "sink",
          prefabId: "builtin:sink-preview",
          overrides: { sink: { writeFile: false } },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: { id: "e1", from: "src", to: "step", kind: "required", enabled: true },
        e2: { id: "e2", from: "step", to: "out", kind: "required", enabled: true },
      },
    };

    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const factory = new DefaultExecutorFactoryV2({ agentDir: ws });

    // 用户 A 第 1 轮
    const rA1 = await new MessageFlowRuntimeV2({ topology, prefabs, archive, executors: factory }).run({
      graphId: "g-thread",
      branchId: "main",
      target: { mode: "full" },
      triggerContext: {
        triggerId: "t-wh",
        triggerName: "Chat Webhook",
        kind: "webhook",
        fireId: "f-a1",
        reason: "webhook",
        meta: {},
        entryNodeUid: "src",
        payload: "Alice-turn1",
        threadId: "thread-alice",
        firedAt: Date.now(),
      },
    });
    assert.equal(rA1.outputs.out, "count=1;prev=");

    // 用户 B 第 1 轮（必须与 Alice 完全隔离，计数仍为 1！）
    const rB1 = await new MessageFlowRuntimeV2({ topology, prefabs, archive, executors: factory }).run({
      graphId: "g-thread",
      branchId: "main",
      target: { mode: "full" },
      triggerContext: {
        triggerId: "t-wh",
        triggerName: "Chat Webhook",
        kind: "webhook",
        fireId: "f-b1",
        reason: "webhook",
        meta: {},
        entryNodeUid: "src",
        payload: "Bob-turn1",
        threadId: "thread-bob",
        firedAt: Date.now(),
      },
    });
    assert.equal(rB1.outputs.out, "count=1;prev=");

    // 用户 A 第 2 轮（续接 Alice 第 1 轮历史，计数应为 2！）
    const rA2 = await new MessageFlowRuntimeV2({ topology, prefabs, archive, executors: factory }).run({
      graphId: "g-thread",
      branchId: "main",
      target: { mode: "full" },
      triggerContext: {
        triggerId: "t-wh",
        triggerName: "Chat Webhook",
        kind: "webhook",
        fireId: "f-a2",
        reason: "webhook",
        meta: {},
        entryNodeUid: "src",
        payload: "Alice-turn2",
        threadId: "thread-alice",
        firedAt: Date.now(),
      },
    });
    assert.equal(rA2.outputs.out, "count=2;prev=Alice-turn1#1");

    // Time-Travel Fork：回到 Alice 第 1 轮检查点分叉重跑，prev 仍是 turn1（不会带入 turn2）！
    const rAFork = await new MessageFlowRuntimeV2({ topology, prefabs, archive, executors: factory }).run({
      graphId: "g-thread",
      branchId: "main",
      target: { mode: "full" },
      threadId: "thread-alice",
      forkFromCheckpointId: rA1.runId,
      triggerContext: {
        triggerId: "t-wh",
        triggerName: "Chat Webhook",
        kind: "webhook",
        fireId: "f-afork",
        reason: "webhook",
        meta: {},
        entryNodeUid: "src",
        payload: "Alice-fork",
        firedAt: Date.now(),
      },
    });
    assert.equal(rAFork.outputs.out, "count=2;prev=Alice-turn1#1");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
